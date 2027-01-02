// The steps that every build of a .NET project by the toolkit shares: what a build reads, whether that changed since the
// last one, the lock between processes, and the run of the local SDK. Plug-in assemblies (plugin-assembly-build.mjs) and the
// projects that companion services need (dotnet-project-build.mjs) are built with them.
//
// Whether a build is current is decided by the content of its inputs, not by MSBuild. MSBuild compares timestamps, and a
// branch switch or a restored file can leave a changed source older than the last output.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readIfPresent } from '../../lense/local-file.mjs';
import { takeBuildLock } from './build-lock.mjs';
import { NO_DOTNET_SDK } from './clr-toolchain.mjs';
import { inside, OUTSIDE_ROOT } from './plugin-project-items.mjs';
import { releaseWriterLock } from './transactional-files.mjs';

const RECORD_VERSION = 1;
const MAX_INPUTS = 100_000;
const MAX_OUTPUT = 64 * 1024;
// MSBuild, NuGet and the SDK read these from the project folder or the nearest folder above it.
const FILES_ABOVE =
  /^(?:Directory\.(?:Build|Packages)\.(?:props|targets|rsp)|global\.json|nuget\.config|\.editorconfig|\.globalconfig)$/i;

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const fileHash = (file) => {
  const bytes = readIfPresent(file);
  return bytes && sha256(bytes);
};
export const slashes = (text) => text.replaceAll('\\', '/');
export const xml = (text) =>
  String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

// The command line of MSBuild splits a property value at these characters.
export const property = (text) => text.replaceAll(/[%;,]/g, (character) => `%${character.codePointAt(0).toString(16)}`);

// ---- Inputs -------------------------------------------------------------------------------------------------------------

export const realPath = (file) => (fs.existsSync(file) ? fs.realpathSync.native(file) : null);

/**
 * How much of a folder a build of `project` can read: `all` files, those the project compiles or names (`compiled`), or
 * only those a pattern of the project names (`named`).
 */
function folderScope(file, scope, project, besideProject) {
  const name = path.basename(file);
  if (scope === 'named' || project.leavesOut.folder(file)) return 'named';
  // Another project's output and installed packages change without this project; only its sources in them count.
  return scope === 'compiled' || /^node_modules$/i.test(name) || (besideProject && /^(?:bin|obj)$/i.test(name))
    ? 'compiled'
    : 'all';
}

/**
 * Queues a folder of the walk for the files that a build can read in it; false when it is a link that hides files.
 */
function addSubfolder(file, linked, scope, { patterns, realBuilds, pending, confine }) {
  // A pattern can only reach a folder that is above or below the folder it starts from.
  const reached = () => patterns.some((pattern) => inside(pattern.folder, file) || inside(file, pattern.folder));
  // The configured path of the builds folder can lead there through a link.
  if ((scope === 'named' && !reached()) || realPath(file) === realBuilds) return true;
  if (linked) {
    if (scope === 'all') confine(file);
    return scope !== 'all';
  }
  pending.push({ current: file, scope });
  return true;
}

/** Adds the files of one folder of the walk to `found` and queues its folders; false when a linked folder hides files. */
function addFolder({ current, scope }, found, walk) {
  const { folder, project, reads, confine } = walk;
  const entries = fs.readdirSync(current, { withFileTypes: true });
  const besideProject = current !== project.folder && entries.some(({ name }) => /\.\w+proj$/i.test(name));
  let certain = true;
  for (const entry of entries) {
    const file = path.join(current, entry.name);
    const linked = entry.isSymbolicLink();
    const kind = linked ? fs.statSync(file, { throwIfNoEntry: false }) : entry;
    if (kind?.isDirectory())
      certain = addSubfolder(file, linked, folderScope(file, scope, project, besideProject), walk) && certain;
    else if (kind?.isFile() && reads[scope](file)) {
      if (linked) confine(file);
      found.add(file);
    }
    if (found.size > MAX_INPUTS) throw new Error(`${folder} has more than ${MAX_INPUTS} files`);
  }
  return certain;
}

/** Adds the files below `folder` that a build of `project` can read to `found`; false when a linked folder hides files. */
function addTree(folder, found, { project, patterns, realBuilds, confine }) {
  const named = (file) => patterns.some(({ matches }) => matches(file));
  const reads = {
    all: () => true,
    compiled: (file) =>
      /\.resx$/i.test(file) || (/\.cs$/i.test(file) && project.state(file, true) !== 'no') || named(file),
    named,
  };
  const pending = [{ current: folder, scope: 'all' }];
  const walk = { folder, project, patterns, realBuilds, reads, pending, confine };
  let certain = true;
  while (pending.length) certain = addFolder(pending.pop(), found, walk) && certain;
  return certain;
}

function addFilesAbove(folder, found, root) {
  for (let current = folder; ; current = path.dirname(current)) {
    try {
      for (const name of fs.readdirSync(current)) if (FILES_ABOVE.test(name)) found.add(path.join(current, name));
    } catch {
      // A folder above that cannot be listed is not readable for the build either.
    }
    if (path.dirname(current) === current || current === root) return;
  }
}

/**
 * `(file) => void` that refuses a path outside `root`, also one that a link below it leads to. `root` is a real path. Without
 * a root every path is taken.
 */
export function confinedTo(root) {
  if (!root) return () => {};
  return (file) => {
    if (inside(root, realPath(file) ?? path.resolve(file))) return;
    throw Object.assign(
      new Error(`${file} is outside the root folder ${root}. Name a root that holds both, or remove the path.`),
      { code: OUTSIDE_ROOT },
    );
  };
}

/**
 * `{ files, certain }`: every file the projects are built from. Not `certain`: only a build can tell what it reads. `builds`
 * is the output folder, which is no input. With a `root` (a real path) nothing outside it is read. `above: false` leaves the
 * settings files above a project out.
 */
export function inputFiles(projects, builds, { root, above = true } = {}) {
  const found = new Set(),
    realBuilds = realPath(builds),
    confine = confinedTo(root);
  let certain = true;
  for (const project of projects) {
    const inputs = project.inputs();
    certain &&= inputs.certain;
    const add = (item) => {
      confine(item);
      const stat = fs.statSync(item, { throwIfNoEntry: false });
      if (stat?.isDirectory())
        certain = addTree(item, found, { project, patterns: inputs.patterns, realBuilds, confine }) && certain;
      else if (stat?.isFile()) found.add(item);
    };
    for (const item of [project.folder, ...inputs.files, ...project.links]) add(item);
    for (const { folder } of project.shared) add(folder);
    if (above) addFilesAbove(project.folder, found, root);
  }
  return { files: [...found], certain };
}

export function inputHash(file, files, configuration) {
  const root = path.dirname(file);
  const names = files.map((item) => [slashes(path.relative(root, item)), item]);
  names.sort(([left], [right]) => (left < right ? -1 : 1));
  const hash = createHash('sha256').update(`${configuration}\n`);
  for (const [name, item] of names) hash.update(`${name}\0${fileHash(item)}\n`);
  return hash.digest('hex');
}

// ---- The record of the last build -----------------------------------------------------------------------------------------

export function readRecord(file) {
  try {
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (record?.version === RECORD_VERSION && record.builds && typeof record.builds === 'object') return record;
  } catch {
    // No record, or a damaged one: every project counts as not built.
  }
  return { version: RECORD_VERSION, builds: {} };
}

export function replaceFile(file, bytes) {
  const staged = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(staged, bytes);
    fs.renameSync(staged, file);
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

// ---- The build ------------------------------------------------------------------------------------------------------------

function buildEnvironment(env) {
  // A startup hook of the runtime must not run in the SDK. Proxy settings stay: a restore may need them.
  const kept = Object.entries(env).filter(([key]) => !/^DOTNET_STARTUP_HOOKS$/i.test(key));
  return {
    ...Object.fromEntries(kept),
    DOTNET_CLI_TELEMETRY_OPTOUT: '1',
    DOTNET_NOLOGO: '1',
    DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1',
  };
}

/** Runs dotnet to its end: `{ ok, output }`, with the last MAX_OUTPUT characters of what it printed. */
function runDotnet(dotnet, args, { cwd, env }) {
  return new Promise((resolve) => {
    const child = spawn(dotnet, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const stream of [child.stdout, child.stderr])
      stream.setEncoding('utf8').on('data', (text) => (output = (output + text).slice(-MAX_OUTPUT)));
    child.once('error', (error) => resolve({ ok: false, output: `${dotnet} could not start: ${error.message}` }));
    child.once('close', (code, signal) =>
      resolve({ ok: code === 0, output: output.trim() || (code === 0 ? '' : `dotnet ended with ${signal ?? code}.`) }),
    );
  });
}

/**
 * Writes the MSBuild file that keeps intermediate files out of the checkout, where an editor's own build uses obj and bin at
 * the same time, and returns the argument that applies it.
 */
export function intermediateFolder(work) {
  const before = path.join(work, 'before.props');
  fs.writeFileSync(
    before,
    `<Project><PropertyGroup><BaseIntermediateOutputPath>${xml(path.join(work, 'obj'))}/$(MSBuildProjectName)/</BaseIntermediateOutputPath>` +
      `<DefaultItemExcludes>$(DefaultItemExcludes);obj/**</DefaultItemExcludes></PropertyGroup></Project>\n`,
  );
  return `-p:CustomBeforeDirectoryBuildProps=${property(before)}`;
}

/** The arguments of every build: one that compiles, prints errors only and leaves no server running. */
export const buildArguments = (file, configuration) => [
  'build',
  file,
  '-c',
  configuration,
  '--no-incremental',
  '--disable-build-servers',
  '-nologo',
  '-v',
  'q',
  '-clp:ErrorsOnly',
];

/**
 * Builds the items of `plan()` whose status is `stale`, one process at a time for one `recordFile`, and resolves with all
 * items; with `check` it builds nothing. `plan` is asked again under the lock: another process may have built, or a file
 * may have changed, during a wait. `buildOne(item, run)` resolves with the item's result, where `run(args, cwd)` is the SDK.
 */
export async function buildStale({
  plan,
  buildOne,
  recordFile,
  work,
  toolchain,
  check = false,
  env = process.env,
  execute = runDotnet,
  onProgress = () => {},
}) {
  let items = plan();
  if (check || !items.some(({ status }) => status === 'stale')) return items;
  if (!toolchain) throw new Error(NO_DOTNET_SDK);
  const run = (args, cwd) => execute(toolchain.dotnet, args, { cwd, env: buildEnvironment(env) });
  fs.mkdirSync(path.dirname(recordFile), { recursive: true });
  const lock = await takeBuildLock(recordFile, { onWait: (pid) => onProgress({ status: 'waiting', pid }) });
  try {
    items = plan();
    for (const [index, item] of items.entries()) {
      if (item.status !== 'stale') continue;
      const started = performance.now();
      onProgress({ name: item.name, status: 'building', reason: item.reason });
      const result = await buildOne(item, run);
      items[index] = { ...item, ...result, durationMs: Math.round(performance.now() - started) };
    }
    return items;
  } finally {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 });
    await releaseWriterLock(recordFile, lock);
  }
}
