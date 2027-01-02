// Builds the configured plug-in projects (pluginAssemblySources) into the folder a runtime reads (pluginAssemblyBuilds).
// Only the explicit command `paqvilo mirage plugins` uses this: no start, reload or report compiles anything.
// What it shares with other builds of .NET projects is in dotnet-build.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { readIfPresent } from '../../lense/local-file.mjs';
import { dotnetToolchain } from './clr-toolchain.mjs';
import {
  buildArguments,
  buildStale,
  fileHash,
  inputFiles,
  inputHash,
  intermediateFolder,
  property,
  readRecord,
  replaceFile,
  sha256,
  slashes,
  xml,
} from './dotnet-build.mjs';
import { pluginProjectsOf } from './plugin-build-sources.mjs';
import { inside } from './plugin-project-items.mjs';
import { assemblyBuildProblem, registeredAssemblies, typesMissingFromBuild } from './solution-metadata.mjs';

// The packages with the reference assemblies of the .NET Framework, for a project that does not use the .NET SDK format.
const REFERENCE_ASSEMBLIES = 'Microsoft.NETFramework.ReferenceAssemblies';
const REFERENCE_ASSEMBLIES_VERSION = '1.0.3';

const namesHashes = (beside) => Boolean(beside) && typeof beside === 'object' && !Array.isArray(beside);

/**
 * Why the files that a build copied beside its DLL are no longer those, or null. Two assemblies can share a project, and
 * the later build replaces the copy: one that another recorded build wrote is as good.
 */
function copyProblem({ beside }, { builds, entries }) {
  // Only hashes can tell a replaced file.
  if (!namesHashes(beside)) return 'the record does not say what its copied files were';
  const records = Object.values(entries).filter((entry) => namesHashes(entry?.beside));
  for (const name of Object.keys(beside)) {
    const hash = fileHash(path.join(builds, name));
    if (!hash) return `${name} is missing`;
    if (!records.some((entry) => entry.beside[name] === hash)) return `${name} was replaced`;
  }
  return null;
}

/** Why a project must be built, or null when its output is current. */
function reasonToBuild({ name, file, inputs, assembly }, entries, { builds, sdk }) {
  const entry = entries[name.toLowerCase()];
  const output = fileHash(path.join(builds, `${name}.dll`));
  if (!output) return 'no build yet';
  if (!inputs) return 'its project file names inputs that only a build can resolve';
  if (!entry) return 'the DLL was not built by this command';
  if (entry.inputs !== inputs || entry.project !== slashes(path.relative(builds, file)))
    return 'its sources or its configuration changed';
  // `check` also answers without an SDK.
  if (sdk && entry.sdk !== sdk) return `the .NET SDK changed from ${entry.sdk ?? 'an unknown version'} to ${sdk}`;
  if (entry.output !== output || entry.symbols !== fileHash(path.join(builds, `${name}.pdb`)))
    return 'its output was replaced';
  // The registration can change without a source: a runtime then refuses the DLL.
  return assemblyBuildProblem(builds, assembly) ?? copyProblem(entry, { builds, entries });
}

// ---- The build ------------------------------------------------------------------------------------------------------------

const frameworkFolder = (version) => `net${version.replace(/^v/i, '').replaceAll('.', '')}`;
const isFramework = (version) => /^v[234](?:\.\d+){1,2}$/i.test(version ?? '');

/**
 * The packages of packages.config that the project names a path into, with at least one of these folders missing:
 * `{ id, version, folders, places }`. `folders` are the folders in the package that a HintPath names. `places` are the
 * package folders the project expects, given only when something else than a HintPath needs one.
 */
function missingPackages(project) {
  const config = readIfPresent(path.join(project.folder, 'packages.config'));
  if (!config) return [];
  const declared = [...config.toString('utf8').matchAll(/<package\b[^>]*>/gi)].map(([tag]) => ({
    id: /\bid\s*=\s*"([\w.-]+)"/i.exec(tag)?.[1],
    version: /\bversion\s*=\s*"([\w.+-]+)"/i.exec(tag)?.[1],
  }));
  return declared
    .filter(({ id, version }) => id && version)
    .map(({ id, version }) => {
      const marker = `/${id}.${version}/`.toLowerCase();
      const folders = project.hints
        .filter((hint) => hint.toLowerCase().includes(marker))
        .filter((hint) => !fs.existsSync(path.resolve(project.folder, hint)))
        .map((hint) => path.posix.dirname(hint.slice(hint.toLowerCase().indexOf(marker) + marker.length)));
      const missing = project.packagePlaces(`${id}.${version}`).filter(({ folder }) => !fs.existsSync(folder));
      const places = missing.some(({ hint }) => !hint) ? missing.map(({ folder }) => folder) : [];
      return { id, version, folders: [...new Set(folders)], places: [...new Set(places)] };
    })
    .filter(({ folders, places }) => folders.length || places.length);
}

// NuGet names a package folder by the lower-case id and the version without a fourth zero.
function packageFolder(roots, id, version) {
  const [numbers, label] = version.toLowerCase().split('+')[0].split(/-(.*)/s);
  const parts = numbers.split('.').map(Number);
  while (parts.length < 3) parts.push(0);
  if (parts.length === 4 && parts[3] === 0) parts.pop();
  const normal = parts.join('.') + (label ? `-${label}` : '');
  return roots.map((root) => path.join(root, id.toLowerCase(), normal)).find((folder) => fs.existsSync(folder));
}

/**
 * What a project in the older format needs on a computer without Visual Studio: reference assemblies of the .NET Framework and
 * the packages of its packages.config. NuGet provides both through its own cache; the project's folders stay unchanged.
 * Resolves with `{ text, placed }`, the MSBuild lines and the package folders to put at the place the project expects
 * (`[{ from, to }]`), or with `{ failed }`, the output of the restore.
 */
async function olderFormat(projects, { work, run }) {
  const older = projects.filter(({ sdk }) => !sdk);
  const frameworks = [...new Set(older.map(({ framework }) => framework).filter(isFramework))];
  const packages = older.flatMap(missingPackages);
  if (!frameworks.length && !packages.length) return { text: '', placed: [] };
  const wanted = new Map(
    [
      ...frameworks.map((version) => ({
        id: `${REFERENCE_ASSEMBLIES}.${frameworkFolder(version)}`,
        version: REFERENCE_ASSEMBLIES_VERSION,
      })),
      ...packages,
    ].map(({ id, version }) => [`${id}/${version}`.toLowerCase(), { id, version }]),
  );
  const folder = path.join(work, 'packages');
  fs.mkdirSync(folder, { recursive: true });
  const probe = path.join(folder, 'packages.csproj');
  const downloads = [...wanted.values()].map(
    ({ id, version }) => `<PackageDownload Include="${xml(id)}" Version="[${xml(version)}]" />`,
  );
  fs.writeFileSync(
    probe,
    `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>netstandard2.0</TargetFramework>` +
      `<DisableImplicitFrameworkReferences>true</DisableImplicitFrameworkReferences>` +
      `<ImportDirectoryBuildProps>false</ImportDirectoryBuildProps>` +
      `<ImportDirectoryPackagesProps>false</ImportDirectoryPackagesProps>` +
      `<RestoreRootConfigDirectory>${xml(older[0].folder)}</RestoreRootConfigDirectory></PropertyGroup>` +
      `<ItemGroup>${downloads.join('')}</ItemGroup></Project>\n`,
  );
  for (const name of ['Directory.Build.props', 'Directory.Build.targets', 'Directory.Packages.props'])
    fs.writeFileSync(path.join(folder, name), '<Project />\n');
  const restored = await run(['restore', probe, '-nologo', '-v', 'q', '--disable-build-servers'], older[0].folder);
  if (!restored.ok) return { failed: restored.output };
  const { packageFolders } = JSON.parse(fs.readFileSync(path.join(folder, 'obj', 'project.assets.json'), 'utf8'));
  const roots = Object.keys(packageFolders);
  const restoredTo = packages.map((item) => ({ ...item, found: packageFolder(roots, item.id, item.version) }));
  const search = restoredTo.flatMap(({ found, folders }) =>
    found ? folders.map((item) => path.join(found, item)) : [],
  );
  const placed = restoredTo.flatMap(({ found, places }) => (found ? places.map((to) => ({ from: found, to })) : []));
  const rootPaths = frameworks.map((version) => {
    const found = packageFolder(
      roots,
      `${REFERENCE_ASSEMBLIES}.${frameworkFolder(version)}`,
      REFERENCE_ASSEMBLIES_VERSION,
    );
    return `<TargetFrameworkRootPath Condition="'$(TargetFrameworkVersion)' == '${version}'">${xml(path.join(found, 'build'))}/</TargetFrameworkRootPath>`;
  });
  return {
    placed,
    text:
      `<PropertyGroup Condition="'$(UsingMicrosoftNETSdk)' != 'true'">${rootPaths.join('')}` +
      `<ReferencePath>$(ReferencePath);${xml(search.join(';'))}</ReferencePath></PropertyGroup>`,
  };
}

// ---- A copy with the package folders ----------------------------------------------------------------------------------------

/** The deepest folder that holds all `paths`, or null when they are on different drives. */
function commonFolder(paths) {
  let folder = path.dirname(paths[0]);
  for (const file of paths)
    while (!inside(folder, file)) {
      if (path.dirname(folder) === folder) return null;
      folder = path.dirname(folder);
    }
  return folder;
}

/**
 * Copies the inputs of a build to `target` and puts the restored packages where the project expects them. A project of
 * Visual Studio names files of the `packages` folder in imports, analyzers, commands and in a target that stops the build
 * when they are missing; MSBuild has no property that redirects those. The checkout itself is never written.
 */
function copyWithPackages({ files, projects, placed, solution, target }) {
  // Settings of the folders above change no output, and could move the common folder up to the root of the disk.
  const needed = files.filter((file) => !/^(?:global\.json|nuget\.config|\.\w+config)$/i.test(path.basename(file)));
  const root = commonFolder([
    ...needed,
    ...projects.map(({ file }) => file),
    ...placed.map(({ to }) => to),
    ...(solution ? [path.join(solution, 'packages')] : []),
  ]);
  if (!root)
    throw new Error(
      'The project, its sources and its packages folder are on different drives. Restore its NuGet packages in the checkout, so that it can be built in place.',
    );
  const at = (file) => path.join(target, path.relative(root, file));
  fs.mkdirSync(target, { recursive: true });
  // MSBuild looks for these above the copy as well, where they belong to the builds folder.
  for (const name of ['Directory.Build.props', 'Directory.Build.targets', 'Directory.Packages.props'])
    fs.writeFileSync(path.join(target, name), '<Project />\n');
  for (const { from, to } of placed) fs.cpSync(from, at(to), { recursive: true });
  for (const file of files) {
    if (!inside(root, file)) continue;
    fs.mkdirSync(path.dirname(at(file)), { recursive: true });
    fs.writeFileSync(at(file), fs.readFileSync(file)); // A copy that keeps no read-only mark.
  }
  return { root, target, at };
}

// `/pathmap` separates with `,` and `=`, and takes a doubled one as the character.
const mapped = (folder) => folder.replaceAll(/[,=]/g, '$&$&');

// ---- Explaining a failure ---------------------------------------------------------------------------------------------------

// The codes and texts of MSBuild and the compiler, with what the reader can do about parts that only Visual Studio has.
const KNOWN_FAILURES = [
  [
    /\bMSB(?:4062|4803|4216)\b/,
    'The project uses a build task that runs only in the MSBuild of Visual Studio. Build the project there, and put the DLL into pluginAssemblyBuilds.',
  ],
  [
    /\bMSB4019\b/,
    `The project imports a file that is not here. For a part of Visual Studio that the plug-in does not need, give the Import a Condition="Exists('…')", with the path of its Project attribute.`,
  ],
  [/PFX signing/i, 'Only Visual Studio signs with a .pfx file. Sign with an .snk file that has the same key.'],
  [
    /NuGet package\(s\) that are missing/i,
    'The packages.config of the project does not name the package of that file. Add the package there, or restore the packages in the checkout.',
  ],
];

/** What the reader of a failed build can do, for the parts of older projects that a build without Visual Studio meets. */
function buildAdvice(output, projects, copied) {
  const facts = (projects ?? []).map((project) => ({ project, ...project.buildFacts() }));
  const keys = facts.map(({ keyFile }) => keyFile).filter(Boolean);
  const events = facts.flatMap(({ project, events: named }) =>
    named.map((event) => `${event} of ${path.basename(project.file)}`),
  );
  const hints = facts
    .flatMap((item) => item.hints)
    .filter((file) => !copied?.placed.some(({ to }) => inside(to, file)));
  const advice = KNOWN_FAILURES.filter(([pattern]) => pattern.test(output)).map(([, text]) => text);
  if (keys.length)
    advice.push(
      `The key file ${keys.join(', ')} is not in the checkout. Put it there: the registration names the public key token of its signature.`,
    );
  if (events.length && /\bMSB3073\b/.test(output))
    advice.push(
      `A command of the project failed (${events.join(', ')}). Visual Studio writes these commands for cmd.exe. If the DLL is good without them, give the element Condition="'$(OS)' == 'Windows_NT'" or a condition of your own.`,
    );
  if (hints.length && /\bCS(?:0246|0234|0012|0006|0103)\b/.test(output))
    advice.push(
      `The project names assemblies that are not there: ${hints.join(', ')}. Correct the HintPath or the version in packages.config, or restore the packages in the checkout.`,
    );
  if (copied)
    advice.push(
      'The packages folder of the project is missing, so a copy of the project was built. If the copy lacks a file, restore the packages in the checkout (Visual Studio, or nuget restore): then the project is built in place.',
    );
  return advice.map((line) => `\n${line}`).join('');
}

async function compile({ name, file, files, projects, assembly }, { work, configuration, run }) {
  fs.rmSync(work, { recursive: true, force: true });
  const out = path.join(work, 'out');
  fs.mkdirSync(out, { recursive: true });
  const intermediate = intermediateFolder(work),
    targets = path.join(work, 'before.targets');
  const older = projects ? await olderFormat(projects, { work, run }) : { text: '', placed: [] };
  if (older.failed) return { failed: older.failed };
  fs.writeFileSync(targets, `<Project>${older.text}</Project>\n`);
  // Visual Studio sets it, and the project uses it.
  const solution = projects?.map((project) => project.solutionFolder()).find(Boolean);
  const copy = older.placed.length
    ? copyWithPackages({ files, projects, solution, placed: older.placed, target: path.join(work, 'tree') })
    : null;
  const at = copy?.at ?? ((item) => item);
  const args = [...buildArguments(at(file), configuration), '-o', out, intermediate];
  if (solution) args.push(`-p:SolutionDir=${property(at(solution))}/`);
  // The targets of a .nuget folder would download packages into the checkout.
  if (projects?.some(({ sdk }) => !sdk)) args.push('-p:RestorePackages=false');
  // The PDB names the files of the checkout.
  if (copy) {
    const map = `${mapped(copy.target)}=${mapped(copy.root)}`;
    args.push(`-p:PathMap=${property(map)}`);
  }
  args.push(`-p:CustomBeforeMicrosoftCommonTargets=${property(targets)}`);
  const built = await run(args, path.dirname(file));
  const output = copy ? built.output.replaceAll(copy.target, copy.root) : built.output;
  if (!built.ok) return { failed: output + buildAdvice(output, projects, copy && older) };
  const problem = assemblyBuildProblem(out, assembly);
  return problem ? { failed: `The build succeeded, but ${problem}.`, output } : { out, name };
}

/** Copies a finished build: the assembly, its PDB and those of the projects it references that are no plug-in assembly here. */
function publish({ out, name }, { projects, builds, registered }) {
  const names = (projects ?? []).flatMap((project) => project.names);
  const beside = names.filter(
    (item) => !registered.has(item.toLowerCase()) && item.toLowerCase() !== name.toLowerCase(),
  );
  const copied = {};
  for (const item of new Set(beside))
    for (const extension of ['.pdb', '.dll']) {
      const bytes = readIfPresent(path.join(out, item + extension));
      if (!bytes) continue;
      replaceFile(path.join(builds, item + extension), bytes);
      copied[item + extension] = sha256(bytes);
    }
  const symbols = readIfPresent(path.join(out, `${name}.pdb`));
  // Symbols of the last build would not match the new DLL.
  if (symbols) replaceFile(path.join(builds, `${name}.pdb`), symbols);
  else fs.rmSync(path.join(builds, `${name}.pdb`), { force: true });
  replaceFile(path.join(builds, `${name}.dll`), fs.readFileSync(path.join(out, `${name}.dll`)));
  return copied;
}

// ---- The command ------------------------------------------------------------------------------------------------------------

function selectAssemblies(registered, names) {
  const byName = new Map(registered.map((assembly) => [assembly.name.trim().toLowerCase(), assembly]));
  if (!names?.length) return { byName, selected: [...byName.values()] };
  const selected = names.map((name) => {
    const assembly = byName.get(name.trim().toLowerCase());
    if (assembly) return assembly;
    const known = [...byName.values()].map((item) => item.name).join(', ');
    throw new Error(`No Solution registers a plug-in assembly ${name}. Registered: ${known || 'none'}.`);
  });
  return { byName, selected: [...new Set(selected)] };
}

/**
 * Builds the registered plug-in assemblies that have a project in `sources`, or only checks them (`check`). Resolves with
 * `{ builds, assemblies, diagnostics }`; an assembly is `{ name, status, project, file, sha256, reason, output, durationMs }`
 * with status `built`, `current`, `stale` (check only), `failed` or `no-project`.
 */
export async function buildPluginAssemblies({
  solutionRoots,
  order = 'explicit',
  builds,
  sources,
  names,
  force = false,
  check = false,
  configuration = 'Release',
  env = process.env,
  toolchain = () => dotnetToolchain({ env }),
  execute,
  onProgress,
}) {
  if (!builds) throw new Error('Set pluginAssemblyBuilds, the folder that Mirage reads the built DLLs from.');
  if (!sources) throw new Error('Set pluginAssemblySources, the folders with the plug-in projects.');
  if (!/^[\w.-]+$/.test(configuration)) throw new Error('--configuration takes a build configuration such as Release.');
  const { byName, selected } = selectAssemblies(await registeredAssemblies(solutionRoots, order), names);
  const diagnostics = [];
  const work = path.join(builds, '.paqvilo', 'work');
  const recordFile = path.join(builds, '.paqvilo', 'plugin-builds.json');
  const dotnet = toolchain();
  const sdk = dotnet?.sdkVersion ?? null;

  // Reads the sources again on each call.
  const plan = () => {
    diagnostics.length = 0;
    const projectsOf = pluginProjectsOf(sources, diagnostics);
    const { builds: entries } = readRecord(recordFile);
    return selected.map((assembly) => {
      const name = assembly.name.trim();
      const { files, projects } = projectsOf(name);
      const item = { assembly, name, projects, file: files[0] };
      if (!files.length) return { ...item, status: 'no-project' };
      if (files.length > 1)
        return { ...item, status: 'failed', output: `Several projects build it: ${files.join(', ')}` };
      try {
        const inputs = projects && inputFiles(projects, builds);
        item.files = inputs?.files;
        item.inputs = inputs?.certain ? inputHash(item.file, inputs.files, configuration) : null;
      } catch (error) {
        return { ...item, status: 'failed', output: `Cannot read its sources: ${error.message}` };
      }
      const reason = force ? 'asked for with --force' : reasonToBuild(item, entries, { builds, sdk });
      return { ...item, reason, status: reason ? 'stale' : 'current' };
    });
  };

  const buildOne = async (item, run) => {
    const result = await compile(item, { work, configuration, run });
    if (result.failed) return { status: 'failed', output: result.failed };
    const beside = publish(result, { projects: item.projects, builds, registered: byName });
    const record = readRecord(recordFile);
    // The hash is from before the build: a source edited meanwhile leaves the build out of date.
    record.builds[item.name.toLowerCase()] = {
      project: slashes(path.relative(builds, item.file)),
      configuration,
      sdk,
      inputs: item.inputs,
      output: fileHash(path.join(builds, `${item.name}.dll`)),
      symbols: fileHash(path.join(builds, `${item.name}.pdb`)),
      beside,
    };
    replaceFile(recordFile, JSON.stringify(record, null, 2) + '\n');
    return { status: 'built' };
  };

  const items = await buildStale({
    plan,
    buildOne,
    recordFile,
    work,
    toolchain: dotnet,
    check,
    env,
    execute,
    onProgress,
  });
  // No build of the same sources adds a type, so this is a finding and no reason to build.
  for (const { name, assembly, status } of items.filter((item) => ['built', 'current'].includes(item.status)))
    for (const type of typesMissingFromBuild(builds, assembly))
      diagnostics.push({
        code: 'PLUGIN_TYPE_NOT_IN_ASSEMBLY',
        severity: 'warning',
        assemblyId: assembly.id,
        file: path.join(builds, `${name}.dll`),
        message: `The Solutions register the type ${type}, which the ${status === 'built' ? 'new' : 'current'} build of ${name} does not define. Its steps cannot run from this build.`,
      });
  return {
    builds,
    diagnostics,
    assemblies: items.map(({ name, status, file, reason, output, durationMs }) => {
      const dll = path.join(builds, `${name}.dll`);
      return {
        name,
        status,
        project: file ?? null,
        file: dll,
        sha256: status === 'no-project' ? null : fileHash(dll),
        ...(reason && { reason }),
        ...(output && { output }),
        ...(durationMs !== undefined && { durationMs }),
      };
    }),
  };
}
