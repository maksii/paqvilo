// The .NET projects that companion services run (`dotnetBuilds`): whether each output is that of the sources as they are
// now, and the build. `mirage start` and `dev` build what is out of date before the runtime starts, because a service with
// `outbound: loopback-only` cannot download packages. The runtime itself only checks (assertBuilt).
import fs from 'node:fs';
import path from 'node:path';
import { dotnetToolchain } from './clr-toolchain.mjs';
import { forwardedValues } from './companion-environment.mjs';
import {
  buildArguments,
  buildStale,
  confinedTo,
  fileHash,
  inputFiles,
  inputHash,
  intermediateFolder,
  property,
  readRecord,
  realPath,
  sha256,
  slashes,
} from './dotnet-build.mjs';
import { buildCommand, buildRecordFile } from './launch-settings.mjs';
import { fixedPart, glob, inside, readPluginProject } from './plugin-project-items.mjs';
import { parseSolutionXml } from './solution-xml.mjs';

const isSolution = (file) => /\.slnx?$/i.test(file);

// ---- Inputs -------------------------------------------------------------------------------------------------------------

/** The real folder that a build may read. MSBuild fails when a linked checkout mixes both of its paths. */
function rootOf({ variable, folder, dir }) {
  const named = variable && forwardedValues([variable], dir)[variable]?.trim();
  if (variable && !named && !folder)
    throw new Error(
      `${variable} is not set. Set it to the source folder, in the environment or in the .env file in ${dir}`,
    );
  const root = named ? path.resolve(dir, named) : folder;
  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory())
    throw new Error(`The source folder ${root}${named ? ' (' + variable + ')' : ''} does not exist`);
  return realPath(root);
}

/** Refuses an output folder that a link puts outside the folder of the configuration, or that holds the project. */
function assertOutput({ output, dir }, file) {
  let existing = output;
  while (!fs.existsSync(existing)) existing = path.dirname(existing);
  if (inside(path.resolve(dir), existing) && !inside(realPath(dir), realPath(existing)))
    throw new Error(`The output folder ${output} is a link that leads outside ${dir}`);
  const real = path.join(realPath(existing), path.relative(existing, output));
  if (inside(real, file)) throw new Error(`The output folder ${output} holds the project ${file}`);
}

/** The project files that a solution file names. */
function solutionProjects(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const names = [];
  if (/\.slnx$/i.test(file)) {
    const pending = [parseSolutionXml(text, { recover: true })];
    while (pending.length) {
      const { name, attrs, children } = pending.pop();
      if (name === 'Project' && attrs.Path) names.push(attrs.Path);
      pending.push(...children);
    }
  } else for (const [, name] of text.matchAll(/^Project\("[^"]*"\)\s*=\s*"[^"]*",\s*"([^"]*)"/gm)) names.push(name);
  // Solution folders and projects of other kinds stand in the same list.
  return names
    .filter((name) => /\.\w+proj$/i.test(name))
    .map((name) => path.resolve(path.dirname(file), slashes(name)));
}

/** The projects of a build with every one they reference; not `certain` when a reference cannot be followed. */
function projectsOf(file, limits) {
  const found = new Map(),
    pending = isSolution(file) ? solutionProjects(file) : [file];
  let certain = true;
  while (pending.length) {
    const next = pending.pop();
    if (found.has(next)) continue;
    limits.confine(next);
    if (!fs.existsSync(next)) {
      certain = false;
      continue;
    }
    const project = readPluginProject(next, limits);
    found.set(next, project);
    certain &&= project.complete;
    pending.push(...project.references.map((reference) => reference.file));
  }
  return { projects: [...found.values()], certain };
}

/** The files of the declared `inputs`: files, folders with all they contain, and patterns. */
function declaredFiles(inputs, { root, output }) {
  const files = inputs.flatMap((item) => {
    const pattern = /[*?]/.test(item);
    const start = path.resolve(root, pattern ? fixedPart(slashes(item)) : item);
    // A folder is read as that of a project without items: its `bin`, `obj` and dot folders do not count.
    const leftOut = (name) => /^(?:bin|obj|\..*)$/i.test(path.basename(name));
    const folder = { folder: start, links: [], shared: [], leavesOut: { folder: leftOut }, state: () => 'no' };
    const read = { ...folder, inputs: () => ({ files: [], patterns: [], certain: true }) };
    const found = fs.existsSync(start) ? inputFiles([read], output, { root, above: false }).files : [];
    const matches = pattern ? glob(slashes(path.resolve(root, item))) : () => true;
    const wanted = found.filter(matches);
    // Without this, a misspelt path would hide every later change.
    if (!wanted.length) throw new Error(`inputs names ${item}, but no file is there in ${root}`);
    return wanted;
  });
  return files;
}

/** What a build reads now: `{ file, projects, files, inputs, certain }`. */
function sourcesOf(build) {
  const root = rootOf(build);
  const confine = confinedTo(root);
  const file = path.join(root, build.project);
  if (!fs.existsSync(file)) throw new Error(`The project ${file} does not exist`);
  confine(file);
  assertOutput(build, file);
  const { projects, certain } = projectsOf(file, { root, confine });
  const own = inputFiles(projects, build.output, { root });
  const declared = build.inputs ? declaredFiles(build.inputs, { root, output: build.output }) : [];
  const files = [...new Set([file, ...own.files, ...declared])];
  return {
    file,
    projects,
    inputs: inputHash(file, files, JSON.stringify([build.configuration, build.framework ?? null])),
    // Whoever declares inputs says what the project files leave open.
    certain: Boolean(build.inputs) || (certain && own.certain),
  };
}

// ---- State --------------------------------------------------------------------------------------------------------------

const BINARY = /\.(?:dll|exe|dylib|so(?:\.[\d.]+)?)$/i;

function reasonToBuild({ file, inputs }, { output }, entry, sdk) {
  if (!entry) return 'no finished build is recorded';
  if (entry.inputs !== inputs || entry.project !== slashes(path.relative(output, file)))
    return 'its sources or its configuration changed';
  // A check also answers without an SDK.
  if (sdk && entry.sdk !== sdk) return `the .NET SDK changed from ${entry.sdk ?? 'an unknown version'} to ${sdk}`;
  const missing = Object.keys(entry.files).find((name) => !fs.existsSync(path.join(output, name)));
  if (missing) return `${missing} is missing`;
  // A program may write settings or logs beside itself, but not its assemblies and native libraries.
  const replaced = Object.keys(entry.files).find(
    (name) => BINARY.test(name) && fileHash(path.join(output, name)) !== entry.files[name],
  );
  return replaced ? `${replaced} was replaced` : null;
}

/**
 * `{ name, status, project, folder, reason, output }` of one definition, without building: `current`, `stale` with the
 * `reason`, or `failed` with the `output` text when its sources cannot be read. `uncertain` marks a build whose project
 * files name inputs that only MSBuild can resolve: it counts as `stale` for a build (`building`), not for a check, which
 * nothing could satisfy.
 */
export function buildState(build, { force = false, building = false, sdk = dotnetToolchain()?.sdkVersion } = {}) {
  const item = { name: build.name, project: null, folder: build.output };
  try {
    const sources = sourcesOf(build);
    const entry = readRecord(buildRecordFile(build)).builds[build.name.toLowerCase()];
    const open = building && !sources.certain ? 'its project file names inputs that only a build can resolve' : null;
    const reason = force ? 'asked for with --force' : (reasonToBuild(sources, build, entry, sdk) ?? open);
    return {
      ...item,
      project: sources.file,
      sources,
      ...(sources.certain ? {} : { uncertain: true }),
      ...(reason ? { status: 'stale', reason } : { status: 'current' }),
    };
  } catch (error) {
    return { ...item, status: 'failed', output: `${error.message.replace(/\.$/, '')}.` };
  }
}

// ---- The build ------------------------------------------------------------------------------------------------------------

const filesBelow = (folder) =>
  fs
    .readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => slashes(path.relative(folder, path.join(entry.parentPath, entry.name))))
    .sort((a, b) => (a < b ? -1 : 1));

async function compile({ sources: { file, projects } }, { configuration, framework }, { work, run }) {
  fs.rmSync(work, { recursive: true, force: true });
  const out = path.join(work, 'out');
  fs.mkdirSync(out, { recursive: true });
  const args = buildArguments(file, configuration);
  if (isSolution(file)) {
    // One folder for all projects would mix their files: the SDK gives each its own (`bin/<project>/<configuration>`).
    args.push('--artifacts-path', work);
    const built = await run(args, path.dirname(file));
    return built.ok ? { out: path.join(work, 'bin') } : { failed: built.output };
  }
  const { frameworks } = projects.find((project) => project.file === file);
  if (!framework && frameworks?.includes(';'))
    return { failed: `${file} targets several frameworks (${frameworks}). Name one of them in framework.` };
  const solution = projects.map((project) => project.solutionFolder()).find(Boolean);
  args.push('-o', out, intermediateFolder(work));
  if (framework) args.push('-f', framework);
  if (solution) args.push(`-p:SolutionDir=${property(solution)}/`);
  const built = await run(args, path.dirname(file));
  return built.ok ? { out } : { failed: built.output };
}

/**
 * Moves a finished build into the output folder and returns the hash of each file. A file with the same content stays, and
 * one that only the last build had is removed; what somebody else put there is never touched.
 */
function publish(out, output, last) {
  const files = {};
  for (const name of filesBelow(out)) {
    const from = path.join(out, name),
      to = path.join(output, name);
    files[name] = fileHash(from);
    if (fs.existsSync(to) && fileHash(to) === files[name]) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to); // Atomic, and it keeps the mode of a program.
  }
  for (const name of Object.keys(last))
    if (!Object.hasOwn(files, name) && inside(output, path.resolve(output, name)))
      fs.rmSync(path.join(output, name), { force: true });
  return files;
}

async function buildOne(item, build, { work, run, sdk }) {
  const { output } = build,
    recordFile = buildRecordFile(build);
  const result = await compile(item, build, { work, run });
  if (result.failed) return { status: 'failed', output: result.failed };
  const last = readRecord(recordFile).builds[build.name.toLowerCase()]?.files ?? {};
  if (!fs.existsSync(result.out) || !filesBelow(result.out).length)
    return { status: 'failed', output: 'The build succeeded, but it wrote no file.' };
  // Without a record, an output that is replaced only in part never counts.
  fs.rmSync(recordFile, { force: true });
  let files;
  try {
    files = publish(result.out, output, last);
  } catch (error) {
    if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
    return {
      status: 'failed',
      output: `${error.message}. A running companion service can hold files in ${output}: stop its runtime and build again.`,
    };
  }
  const entry = {
    project: slashes(path.relative(output, item.sources.file)),
    configuration: build.configuration,
    sdk,
    // The hash is from before the build: a source edited meanwhile leaves the build out of date.
    inputs: item.sources.inputs,
    result: sha256(JSON.stringify(files)),
    files,
  };
  const staged = `${recordFile}.${process.pid}.tmp`;
  fs.writeFileSync(
    staged,
    JSON.stringify({ version: 1, builds: { [build.name.toLowerCase()]: entry } }, null, 2) + '\n',
  );
  fs.renameSync(staged, recordFile);
  return { status: 'built' };
}

const unknownInputs = ({ name, project }) => ({
  code: 'DOTNET_BUILD_INPUTS_UNKNOWN',
  severity: 'info',
  build: name,
  message: `${project} names inputs that only a build can resolve, so ${name} is built each time and a check can miss a change. List the files in inputs.`,
});

/**
 * Builds each definition whose output is not current, one after the other, or only checks them (`check`). Resolves with
 * `{ builds, diagnostics }`, where a build is that of buildState, with status `built` and `durationMs` after a build. A
 * failure does not stop the others.
 */
export async function buildDotnetDefinitions(
  definitions,
  { force = false, check = false, env = process.env, toolchain = dotnetToolchain({ env }), execute, onProgress } = {},
) {
  const builds = [],
    diagnostics = [];
  const sdk = toolchain?.sdkVersion ?? null;
  for (const build of definitions) {
    const work = path.join(build.output, '.paqvilo', 'work');
    const [item] = await buildStale({
      plan: () => [buildState(build, { force, sdk, building: !check })],
      buildOne: (stale, run) => buildOne(stale, build, { work, run, sdk }),
      recordFile: buildRecordFile(build),
      work,
      toolchain,
      check,
      env,
      execute,
      onProgress,
    });
    if (item.uncertain) diagnostics.push(unknownInputs(item));
    const { sources, uncertain, ...reported } = item; // NOSONAR: left out of the report
    builds.push(reported);
  }
  return { builds, diagnostics };
}

/** Refuses to start services whose declared builds are missing or out of date, before any of them is launched. */
export function assertBuilt(services) {
  const sdk = dotnetToolchain()?.sdkVersion;
  const states = new Map();
  const problems = services.flatMap(({ name, builds = [] }) =>
    builds.flatMap((build) => {
      const key = JSON.stringify(build);
      if (!states.has(key)) states.set(key, buildState(build, { sdk }));
      const { status, reason, output } = states.get(key);
      if (status === 'current') return [];
      const why = status === 'failed' ? output : `it is missing or out of date: ${reason}.`;
      return [{ build: build.name, text: `Companion service ${name} needs the .NET build ${build.name}: ${why}` }];
    }),
  );
  if (!problems.length) return;
  const names = [...new Set(problems.map(({ build }) => build))];
  throw Object.assign(
    new Error(
      `${problems.map(({ text }) => text).join(' ')} Run ${buildCommand(names).join(' ')} with the same --config and --site, or --project. mirage start and dev do this unless --no-pre-start is given.`,
    ),
    { code: 'COMPANION_BUILD_NOT_CURRENT', builds: names },
  );
}
