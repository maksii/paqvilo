// Which C# sources a local plug-in build comes from, and whether they changed since. A build belongs to the project whose
// assembly name it has, with the projects that one references. Without such a project every configured folder counts as one
// build unit. Files are only read: no project is evaluated and no code runs.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseSetting } from './config-keys.mjs';
import { assemblyDebugInfo, readPortablePdb } from './portable-pdb.mjs';
import { readBounded, readPluginProject } from './plugin-project-items.mjs';

const MAX_ENTRIES = 100_000;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const listOf = (value) => (Array.isArray(value) ? value : [value]);
const inside = (folder, file) =>
  file === folder || file.startsWith(folder.endsWith(path.sep) ? folder : folder + path.sep);
const slashes = (text) => text.replaceAll('\\', '/');
const newestOf = (files) =>
  files.reduce((newest, file) => (!newest || file.mtimeMs > newest.mtimeMs ? file : newest), null);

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

/** Loads projects on demand: `project(file)`, or null with a diagnostic when the file cannot be read. */
function projectReader(diagnostics) {
  const projects = new Map();
  return (file) => {
    if (!projects.has(file)) {
      let project = null;
      try {
        project = readPluginProject(file);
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

/**
 * The project files and every project they reference, or null when one of them cannot be followed. `maybe` marks a project
 * that only a conditional reference reaches.
 */
function projectClosure(files, project) {
  const found = new Map(),
    pending = files.map((file) => ({ file, maybe: false }));
  while (pending.length) {
    const { file, maybe } = pending.pop();
    if (found.has(file) && (maybe || !found.get(file).maybe)) continue;
    const next = project(file);
    if (!next?.complete) return null;
    found.set(file, { ...next, maybe });
    pending.push(...next.references.map((reference) => ({ file: reference.file, maybe: maybe || reference.maybe })));
  }
  return [...found.values()];
}

// A nested folder with its own project belongs to that project. `unsure` marks a file that only a build can tell about.
function projectSources({ folder, links, shared, state, maybe }, tree, excluded) {
  const { sources, projects } = tree(folder);
  const nested = projects.map((file) => path.dirname(file)).filter((other) => other !== folder);
  const own = sources.filter(({ file }) => !nested.some((other) => inside(other, file)));
  const outside = (at) => !inside(folder, at) && !excluded(at);
  const linked = links.filter(outside).flatMap((link) => {
    const stat = fs.statSync(link, { throwIfNoEntry: false });
    if (stat?.isDirectory()) return tree(link).sources;
    return stat && /\.cs$/i.test(link) ? [{ file: link, mtimeMs: stat.mtimeMs, sourceRoot: path.dirname(link) }] : [];
  });
  const compiled = (sources, stateOf) =>
    sources
      .map((source) => ({ ...source, state: stateOf(source.file) }))
      .filter((source) => source.state !== 'no')
      .map(({ state: answer, ...source }) => ({ ...source, ...((maybe || answer === 'maybe') && { unsure: true }) }));
  const beside = shared
    .filter((item) => outside(item.folder))
    .flatMap((item) => compiled(tree(item.folder).sources, () => (item.maybe ? 'maybe' : 'yes')));
  return [...compiled(own, (file) => state(file, true)), ...compiled(linked, (file) => state(file, false)), ...beside];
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

const uncertainBuild = (assembly, build, { file, sourceRoot }, project) => ({
  code: 'PLUGIN_ASSEMBLY_BUILD_UNCERTAIN',
  severity: 'info',
  assemblyId: assembly.id,
  sourceRoot,
  sourceFile: file,
  file: build.file,
  project: project.file,
  message: `Plug-in source ${file} is newer than ${build.file}, but a condition or an MSBuild value decides whether the project compiles it. Rebuild the assembly if it does.`,
});

const hashesUnavailable = (assembly, build, reason) => ({
  code: 'PLUGIN_ASSEMBLY_SOURCE_HASHES_UNAVAILABLE',
  severity: 'warning',
  assemblyId: assembly.id,
  file: build.file,
  message: `Cannot compare the sources of ${build.file} by content: ${reason}. Mirage compares timestamps instead.`,
});

/**
 * Compares every project of a build by content; the files it cannot compare are left for the timestamps. `missing` names
 * the projects without a matching PDB.
 */
function compareContent(build, projects, sourcesOf) {
  const unknown = [],
    missing = [];
  for (const project of projects) {
    const sources = sourcesOf(project);
    const documents = project.names.map((name) => buildDocuments(path.dirname(build.file), name)).find(Boolean);
    const result = contentChange(project.folder, sources, documents);
    if (result.change) return { change: result.change, unknown: [], missing: [] };
    if (!result.compared && sources.length) missing.push(project.names[0]);
    unknown.push(...result.unknown);
  }
  return { change: null, unknown, missing };
}

/**
 * `check(assembly, build)` reports a build that is older than its sources, or was built from other ones. Without
 * `compare` the content decides where a matching PDB allows it, else the timestamps; only `compare: content` reports that
 * the hashes are missing.
 */
export function pluginBuildSourceCheck(setting, diagnostics) {
  const parsed = parseSetting('pluginAssemblySources', setting);
  const { folders, exclude = [], compare } = parsed?.folders ? parsed : { folders: parsed };
  const exclusions = listOf(exclude).map((folder) => path.resolve(folder));
  const excluded = (file) => exclusions.some((folder) => inside(folder, path.resolve(file)));
  const tree = sourceTrees(excluded, diagnostics),
    project = projectReader(diagnostics);
  const roots = [...new Set(listOf(folders))].map(tree);
  const everything = roots.flatMap(({ sources }) => sources);
  // A conditional AssemblyName gives a project several names.
  const byName = new Map();
  for (const file of new Set(roots.flatMap(({ projects }) => projects)))
    for (const name of new Set(project(file)?.names.map((item) => item.toLowerCase())))
      byName.set(name, [...(byName.get(name) ?? []), file]);
  const sourcesOf = (item) => projectSources(item, tree, excluded);
  return (assembly, build) => {
    const mtimeMs = fs.statSync(build.file, { throwIfNoEntry: false })?.mtimeMs;
    const files = byName.get(assembly.name.trim().toLowerCase());
    const projects = files && projectClosure(files, project);
    let candidates = projects ? projects.flatMap(sourcesOf) : everything;
    let change = null,
      missing = [];
    if (compare !== 'time' && projects)
      ({ change, unknown: candidates, missing } = compareContent(build, projects, sourcesOf));
    if (compare === 'content' && !projects)
      diagnostics.push(hashesUnavailable(assembly, build, `no project builds ${assembly.name}`));
    else if (compare === 'content' && missing.length)
      diagnostics.push(hashesUnavailable(assembly, build, `no matching portable PDB for ${missing.join(', ')}`));
    const newest = newestOf(candidates.filter(({ unsure }) => !unsure)),
      unsure = newestOf(candidates.filter((source) => source.unsure));
    if (!change && newest?.mtimeMs > mtimeMs) change = { ...newest, reason: 'newer' };
    if (change) diagnostics.push(staleBuild(assembly, build, change, projects && project(files[0])));
    else if (unsure?.mtimeMs > mtimeMs) diagnostics.push(uncertainBuild(assembly, build, unsure, project(files[0])));
  };
}
