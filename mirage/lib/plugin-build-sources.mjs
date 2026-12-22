// Which C# sources a local plug-in build comes from, and whether they changed since. A build belongs to the project whose
// assembly name it has, with the projects that one references. Without such a project every configured folder counts as one
// build unit. Files are only read: no project is evaluated and no code runs.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseSetting } from './config-keys.mjs';
import { assemblyDebugInfo, readPortablePdb } from './portable-pdb.mjs';
import { descendants, parseSolutionXml } from './solution-xml.mjs';

const MAX_ENTRIES = 100_000;
const MAX_PROJECT_BYTES = 4 * 1024 * 1024;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const listOf = (value) => (Array.isArray(value) ? value : [value]);
const inside = (folder, file) =>
  file === folder || file.startsWith(folder.endsWith(path.sep) ? folder : folder + path.sep);
const slashes = (text) => text.replaceAll('\\', '/');
const newestOf = (files) =>
  files.reduce((newest, file) => (!newest || file.mtimeMs > newest.mtimeMs ? file : newest), null);

function readBounded(file, limit) {
  if (fs.statSync(file).size > limit) throw new Error(`${file} is larger than ${limit} bytes`);
  return fs.readFileSync(file);
}

// Generated output and links are skipped even when the checkout is the source folder.
const sourceFolder = (entry) => entry.isDirectory() && !/^(?:bin|obj|node_modules|\..*)$/i.test(entry.name);
const sourceFile = (entry) => entry.isFile() && /\.cs(?:proj)?$/i.test(entry.name);
function* sourceEntries(folder, excluded) {
  const pending = [folder];
  let count = 0;
  while (pending.length) {
    const current = pending.pop();
    const entries = fs.readdirSync(current, { withFileTypes: true });
    count += entries.length;
    if (count > MAX_ENTRIES) throw new Error(`source tree exceeds ${MAX_ENTRIES} entries`);
    const kept = entries.filter((entry) => !excluded(path.join(current, entry.name)));
    pending.push(...kept.filter(sourceFolder).map((entry) => path.join(current, entry.name)));
    yield* kept.filter(sourceFile).map((entry) => path.join(current, entry.name));
  }
}

/** Reads each folder once: `{ sources: [{ file, mtimeMs, sourceRoot }], projects: [file] }`. A failure is a diagnostic. */
function sourceTrees(excluded, diagnostics) {
  const trees = new Map();
  return (folder) => {
    if (trees.has(folder)) return trees.get(folder);
    const tree = { sources: [], projects: [] };
    trees.set(folder, tree);
    try {
      for (const file of sourceEntries(folder, excluded)) {
        if (/\.csproj$/i.test(file)) tree.projects.push(file);
        else tree.sources.push({ file, mtimeMs: fs.lstatSync(file).mtimeMs, sourceRoot: folder });
      }
    } catch (error) {
      diagnostics.push({
        code: 'PLUGIN_ASSEMBLY_SOURCES_UNAVAILABLE',
        severity: 'warning',
        sourceRoot: folder,
        message: `Cannot check plug-in source timestamps in ${folder}: ${error.message}`,
      });
    }
    return tree;
  };
}

// The MSBuild properties a path in a project file commonly uses. Any other property leaves `$(` in the value.
function expander(file) {
  const values = {
    msbuildthisfiledirectory: path.dirname(file) + '/',
    msbuildprojectdirectory: path.dirname(file),
    msbuildprojectname: path.basename(file, path.extname(file)),
  };
  return (text) =>
    slashes(text)
      .replace(/\$\((\w+)\)/g, (token, name) => values[name.toLowerCase()] ?? token)
      .replace(/%([\da-f]{2})/gi, (_token, hex) => String.fromCodePoint(Number.parseInt(hex, 16)));
}

// `../Common/**/*.cs` compiles files below `../Common`.
function fixedPart(item) {
  const parts = item.split('/');
  const pattern = parts.findIndex((part) => /[*?]/.test(part));
  return pattern < 0 ? item : [...parts.slice(0, pattern), ''].join('/');
}

/** `{ file, folder, name, references, links, complete }`; `complete` is false when a path in it cannot be resolved. */
function readProject(file) {
  const xml = parseSolutionXml(
    readBounded(file, MAX_PROJECT_BYTES)
      .toString('utf8')
      .replace(/^\uFEFF/, ''),
    {
      recover: true,
    },
  );
  const expand = expander(file),
    folder = path.dirname(file);
  const paths = (element, attribute) =>
    descendants(xml, element)
      .flatMap((item) => String(item.attrs[attribute] ?? '').split(';'))
      .map((item) => expand(item.trim()))
      .filter(Boolean);
  const references = paths('ProjectReference', 'Include'),
    imports = paths('Import', 'Project').filter((item) => /\.projitems$/i.test(item)),
    links = paths('Compile', 'Include');
  const absolute = (item) => path.resolve(folder, item);
  return {
    file,
    folder,
    name: expand(descendants(xml, 'AssemblyName').at(-1)?.text.trim() || path.basename(file, path.extname(file))),
    references: references.map(absolute),
    // A shared project (.projitems) compiles the files beside it; a pattern compiles the files below its fixed part.
    links: [...imports.map((item) => path.dirname(item)), ...links.map(fixedPart)]
      .filter((item) => !item.includes('$('))
      .map(absolute),
    complete: ![...references, ...imports, ...links].some((item) => item.includes('$(')),
  };
}

/** Loads projects on demand: `project(file)`, or null with a diagnostic when the file cannot be read. */
function projectReader(diagnostics) {
  const projects = new Map();
  return (file) => {
    if (!projects.has(file)) {
      let project = null;
      try {
        project = readProject(file);
      } catch (error) {
        diagnostics.push({
          code: 'PLUGIN_ASSEMBLY_SOURCES_UNAVAILABLE',
          severity: 'warning',
          sourceRoot: path.dirname(file),
          message: `Cannot read the plug-in project ${file}: ${error.message}`,
        });
      }
      projects.set(file, project);
    }
    return projects.get(file);
  };
}

/** The project files and every project they reference, or null when one of them cannot be followed. */
function projectClosure(files, project) {
  const found = new Map(),
    pending = [...files];
  while (pending.length) {
    const file = pending.pop();
    if (found.has(file)) continue;
    const next = project(file);
    if (!next?.complete) return null;
    found.set(file, next);
    pending.push(...next.references);
  }
  return [...found.values()];
}

// A nested folder with its own project belongs to that project.
function projectSources({ folder, links }, tree, excluded) {
  const { sources, projects } = tree(folder);
  const nested = projects.map((file) => path.dirname(file)).filter((other) => other !== folder);
  const own = sources.filter(({ file }) => !nested.some((other) => inside(other, file)));
  const linked = links
    .filter((link) => !inside(folder, link) && !excluded(link))
    .flatMap((link) => {
      const stat = fs.statSync(link, { throwIfNoEntry: false });
      if (stat?.isDirectory()) return tree(link).sources;
      return stat && /\.cs$/i.test(link) ? [{ file: link, mtimeMs: stat.mtimeMs, sourceRoot: path.dirname(link) }] : [];
    });
  return [...own, ...linked];
}

// ---- Content comparison -------------------------------------------------------------------------------------------------

/** The documents of the portable PDB of `<folder>/<name>.dll`, embedded or beside it, or null. */
function buildDocuments(folder, name) {
  const read = (extension) => {
    const file = path.join(folder, name + extension);
    return fs.existsSync(file) ? readBounded(file, MAX_FILE_BYTES) : null;
  };
  try {
    const dll = read('.dll');
    if (!dll) return null;
    const { id, embedded } = assemblyDebugInfo(dll);
    const pdb = embedded ?? read('.pdb');
    const facts = pdb && readPortablePdb(pdb);
    // A PDB of another build says nothing about this DLL.
    return facts?.id === id ? facts.documents : null;
  } catch {
    return null; // A Windows PDB, or a damaged file: the caller compares timestamps and reports it.
  }
}

const relativeTo = (folder, file) => slashes(path.relative(folder, file));

// The compiler records absolute or mapped paths. The folder most documents agree on is the project folder of that build.
function documentRoot(documents, relatives) {
  const byName = Map.groupBy(relatives, (relative) => path.posix.basename(relative));
  const votes = new Map();
  for (const { name } of documents)
    for (const relative of byName.get(path.posix.basename(name)) ?? [])
      if (name.endsWith('/' + relative)) {
        const root = name.slice(0, -relative.length - 1);
        votes.set(root, (votes.get(root) ?? 0) + 1);
      }
  return [...votes].sort((left, right) => right[1] - left[1])[0]?.[0] ?? null;
}

// A checkout may convert line endings.
function hasHash(file, { algorithm, hash }) {
  const bytes = readBounded(file, MAX_FILE_BYTES);
  const matches = (content) => createHash(algorithm).update(content).digest('hex') === hash; // NOSONAR: the PDB names the algorithm
  if (matches(bytes)) return true;
  const unix = bytes.toString('latin1').replaceAll('\r\n', '\n');
  return matches(Buffer.from(unix, 'latin1')) || matches(Buffer.from(unix.replaceAll('\n', '\r\n'), 'latin1'));
}

const generated = (name) => /(?:^|\/)(?:bin|obj)\//i.test(name);

/** A document of the build that this checkout no longer has. */
function removedSource(documents, root, folder) {
  for (const { name } of documents) {
    if (!name.startsWith(root + '/')) continue;
    const relative = name.slice(root.length + 1);
    const file = path.join(folder, relative);
    if (!generated(relative) && !fs.existsSync(file)) return { file, sourceRoot: folder, reason: 'removed' };
  }
  return null;
}

/** Compares a project with the build's documents: `{ change, unknown }`; `unknown` files need their timestamps. */
function contentChange(folder, sources, documents) {
  const named = (documents ?? []).map((item) => ({ ...item, name: slashes(item.name) }));
  const relatives = sources
    .map(({ file }) => relativeTo(folder, file))
    .filter((relative) => !relative.startsWith('../'));
  const root = documentRoot(named, relatives);
  if (root === null) return { change: null, unknown: sources, compared: false };
  const byName = new Map(named.map((item) => [item.name, item]));
  const unknown = [];
  for (const source of sources) {
    const document = byName.get(path.posix.join(root, relativeTo(folder, source.file)));
    // A file without code (attributes only) has no document.
    if (!document?.algorithm) unknown.push(source);
    else if (!hasHash(source.file, document))
      return { change: { ...source, reason: 'changed' }, unknown, compared: true };
  }
  return { change: removedSource(named, root, folder), unknown, compared: true };
}

// ---- The check ----------------------------------------------------------------------------------------------------------

const MESSAGES = {
  newer: (source, build) => `Plug-in source ${source} is newer than ${build}.`,
  changed: (source, build) => `Plug-in source ${source} is not the version ${build} was built from.`,
  removed: (source, build) => `${build} was built from ${source}, which is not in this checkout.`,
};

function staleBuild(assembly, build, { file, sourceRoot, reason }, project) {
  return {
    code: 'PLUGIN_ASSEMBLY_BUILD_STALE',
    severity: 'warning',
    assemblyId: assembly.id,
    sourceRoot,
    sourceFile: file,
    file: build.file,
    reason,
    ...(project && { project: project.file }),
    message: `${MESSAGES[reason](file, build.file)} Rebuild the assembly and reload Mirage.`,
  };
}

const hashesUnavailable = (assembly, build, reason) => ({
  code: 'PLUGIN_ASSEMBLY_SOURCE_HASHES_UNAVAILABLE',
  severity: 'warning',
  assemblyId: assembly.id,
  file: build.file,
  message: `Cannot compare the sources of ${build.file} by content: ${reason}. Mirage compares timestamps instead.`,
});

/** Compares every project of a build by content; the files it cannot compare are left for the timestamps. */
function compareContent(assembly, build, projects, sourcesOf, diagnostics) {
  const unknown = [],
    missing = [];
  for (const project of projects) {
    const sources = sourcesOf(project);
    const documents = buildDocuments(path.dirname(build.file), project.name);
    const result = contentChange(project.folder, sources, documents);
    if (result.change) return { change: result.change, unknown: [] };
    if (!result.compared && sources.length) missing.push(project.name);
    unknown.push(...result.unknown);
  }
  if (missing.length)
    diagnostics.push(hashesUnavailable(assembly, build, `no matching portable PDB for ${missing.join(', ')}`));
  return { change: null, unknown };
}

/** `check(assembly, build)` reports a build that is older than its sources, or was built from other ones. */
export function pluginBuildSourceCheck(setting, diagnostics) {
  const parsed = parseSetting('pluginAssemblySources', setting);
  const { folders, exclude = [], compare = 'time' } = parsed?.folders ? parsed : { folders: parsed };
  const exclusions = listOf(exclude).map((folder) => path.resolve(folder));
  const excluded = (file) => exclusions.some((folder) => inside(folder, path.resolve(file)));
  const tree = sourceTrees(excluded, diagnostics),
    project = projectReader(diagnostics);
  const roots = [...new Set(listOf(folders))].map(tree);
  const everything = roots.flatMap(({ sources }) => sources);
  const byName = Map.groupBy(
    [...new Set(roots.flatMap(({ projects }) => projects))].filter((file) => project(file)),
    (file) => project(file).name.toLowerCase(),
  );
  const sourcesOf = (item) => projectSources(item, tree, excluded);
  return (assembly, build) => {
    const mtimeMs = fs.statSync(build.file, { throwIfNoEntry: false })?.mtimeMs;
    const files = byName.get(assembly.name.trim().toLowerCase());
    const projects = files && projectClosure(files, project);
    let candidates = projects ? projects.flatMap(sourcesOf) : everything;
    let change = null;
    if (compare === 'content' && projects)
      ({ change, unknown: candidates } = compareContent(assembly, build, projects, sourcesOf, diagnostics));
    else if (compare === 'content')
      diagnostics.push(hashesUnavailable(assembly, build, `no project builds ${assembly.name}`));
    const newest = newestOf(candidates);
    if (!change && newest?.mtimeMs > mtimeMs) change = { ...newest, reason: 'newer' };
    if (change) diagnostics.push(staleBuild(assembly, build, change, projects && project(files[0])));
  };
}
