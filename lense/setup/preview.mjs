// Quick setup support for /_setup/: find the exports in a project folder, list the running local previews of this
// configuration, and start, stop or restart them through the paqvilo CLI. Only local Mirage previews are started or
// stopped; Lense (live portals) is never launched from here. Nothing in this module runs pack code.
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { waitOutSharingHold } from '../../mirage/lib/record-file-lease.mjs';
import { miragePaths } from '../../mirage/lib/source-state.mjs';
import { detectSourceDialect } from '../../mirage/lib/source-dialect.mjs';
import { solutionTreeAt } from '../../mirage/lib/solution-schema.mjs';
import { replaceBytes } from '../../mirage/lib/start-writes.mjs';
import { recordedPidReused, releaseHeld } from '../mirage-ownership.mjs';
import { portalSourceDir } from '../portal-model.mjs';
import { isAlive, newStartIdentity, START_TOKEN_OPTION, startTokenOf } from '../process-identity.mjs';
import { assertProcessFolder } from '../local-file.mjs';
import { copiedPath } from './quick.mjs';
import { openSetupLock } from './store.mjs';

const SKIP = new Set(['node_modules', 'dist', 'coverage', 'bin', 'obj']);
const posix = (file) => file.split(path.sep).join('/');
const relative = (from, file, prefix = '') => {
  const result = path.relative(from, file);
  if (!result) return '.';
  if (result.startsWith('..') || path.isAbsolute(result)) return file;
  return `${prefix}${posix(result)}`;
};
const firstMatch = async (file, pattern) => {
  try {
    return (
      (await fs.readFile(file, 'utf8'))
        .slice(0, 8192)
        .match(pattern)?.[1]
        ?.trim()
        .replace(/^["']|["']$/g, '') || null
    );
  } catch {
    return null;
  }
};

// Deployment profile files of a website export: deployment-profiles/<name>.deployment.yml (pac pages download).
const PROFILE_FILE = /^(.+)\.deployment\.ya?ml$/i;
async function profilesOf(folder) {
  try {
    return (await fs.readdir(path.join(folder, 'deployment-profiles')))
      .map((name) => [name, PROFILE_FILE.exec(name)?.[1]])
      .filter(([, name]) => name)
      .map(([file, name]) => ({ name, file: `deployment-profiles/${file}` }));
  } catch {
    return [];
  }
}

/**
 * What a folder holds, or null: a website export ({ type: 'website', label, name, profiles }), an unpacked Solution
 * ({ type: 'solution', name, apps }), a canvas app source ({ type: 'canvas', name }: Src/*.pa.yaml or Src/*.fx.yaml), a code
 * app ({ type: 'codeApp', name }: power.config.json), deployment profiles ({ type: 'profiles', files }) or a sample data
 * module folder ({ type: 'pack' }: pack.mjs).
 */
async function folderKind(folder, entries = null) {
  let folderEntries;
  try {
    folderEntries = entries ?? (await fs.readdir(folder, { withFileTypes: true }));
  } catch {
    return null;
  }
  const names = new Set(folderEntries.map((entry) => entry.name));
  const dirs = new Map(folderEntries.filter((e) => e.isDirectory()).map((e) => [e.name.toLowerCase(), e.name]));
  const solution = dirs.has('other') || dirs.has('solutions') ? await solutionKind(folder, dirs) : null;
  if (['website.yml', 'website.yaml', 'powerpagecomponents', '.powerpages-site'].some((name) => names.has(name))) {
    const website = await websiteKind(folder, names);
    if (website) return solution ? { ...website, solution } : website;
  }
  if (solution) return solution;
  if (names.has('Src')) {
    const source = await fs.readdir(path.join(folder, 'Src')).catch(() => []);
    if (source.some((name) => /\.(?:pa|fx)\.yaml$/i.test(name))) return { type: 'canvas', name: path.basename(folder) };
  }
  if (names.has('power.config.json')) return { type: 'codeApp', name: path.basename(folder) };
  const profiles = folderEntries
    .filter((entry) => entry.isFile() && PROFILE_FILE.test(entry.name))
    .map((entry) => ({ name: PROFILE_FILE.exec(entry.name)[1], file: entry.name }));
  if (profiles.length) return { type: 'profiles', files: profiles };
  if (names.has('pack.mjs')) return { type: 'pack' };
  return null;
}

async function websiteKind(folder, names) {
  const layout = detectSourceDialect(folder);
  if (!layout.imported) return null;
  let website = null;
  if (names.has('website.yml')) website = 'website.yml';
  else if (names.has('website.yaml')) website = 'website.yaml';
  return {
    type: 'website',
    label: layout.label,
    name: website ? await firstMatch(path.join(folder, website), /^(?:adx_name|mspp_name|name):\s*(.+)$/m) : null, // NOSONAR: fixed line prefixes; after whitespace, any non-line-terminator succeeds at its line's end.
    profiles: await profilesOf(folder),
  };
}

async function hasAppModule(folder) {
  const list = (dir) => fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const isModule = (entry) => entry.isFile() && /\.xml$/i.test(entry.name);
  const entries = await list(folder);
  if (entries.some(isModule)) return true;
  for (const entry of entries)
    if (entry.isDirectory() && (await list(path.join(folder, entry.name))).some(isModule)) return true;
  return false;
}

async function solutionKind(folder, dirs) {
  const tree = await solutionTreeAt(folder);
  if (!tree) return null;
  const canvas = dirs.get('canvasapps');
  const modules = dirs.get('appmodules');
  const entries = async (name) => (name ? fs.readdir(path.join(folder, name)).catch(() => []) : []);
  const canvasFiles = await entries(canvas);
  return {
    type: 'solution',
    name:
      tree.solutions?.map((item) => item.name).join(', ') ??
      (await firstMatch(tree.manifest, /<UniqueName>([^<]+)<\/UniqueName>/)),
    apps: {
      modelDriven: Boolean(modules) && (await hasAppModule(path.join(folder, modules))),
      canvas: canvasFiles.some((name) => /\.(?:msapp|meta\.xml)$/i.test(name)),
    },
    canvasApps: canvasFiles.filter((name) => /\.meta\.xml$/i.test(name)).map((name) => name.slice(0, -9)),
  };
}

/**
 * Portal exports, unpacked Solutions and data pack modules (`pack.mjs`) below `root`, nearest first. Dot folders,
 * node_modules and build output are skipped; a found export is not searched inside.
 * The walk is breadth-first and bounded. A deeper export can be selected manually.
 */
async function scanExports(root, sourceRoot, { maxDepth = 4, maxFolders = 4000 } = {}) {
  const found = { portals: [], solutions: [], packs: [], canvas: [], codeApps: [] };
  const seen = new Set();
  const queue = [
    [path.resolve(root), 0],
    [path.resolve(sourceRoot), 0],
  ];
  for (let i = 0; i < queue.length && seen.size < maxFolders; i++) {
    const [folder, depth] = queue[i];
    if (seen.has(folder)) continue;
    seen.add(folder);
    const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => null);
    if (!entries) continue;
    const kind = await folderKind(folder, entries);
    const rel = path.relative(root, folder);
    const local = !rel.split(path.sep).includes('..') && !path.isAbsolute(rel);
    if (recordExport(found, folder, kind, local)) continue;
    if (local) recordPack(found, folder, entries);
    queueChildFolders(queue, folder, depth, entries, maxDepth);
  }
  return found;
}

function recordExport(found, folder, kind, local) {
  if (kind?.type === 'website')
    found.portals.push({ dir: folder, kind: kind.label, name: kind.name, profiles: kind.profiles });
  const solution = kind?.type === 'solution' ? kind : kind?.solution;
  if (solution)
    found.solutions.push({ dir: folder, name: solution.name, apps: solution.apps, canvasApps: solution.canvasApps });
  if (local && kind?.type === 'canvas') found.canvas.push({ dir: folder, name: kind.name });
  if (local && kind?.type === 'codeApp') found.codeApps.push({ dir: folder, name: kind.name });
  return ['website', 'solution', 'canvas', 'codeApp'].includes(kind?.type);
}

function recordPack(found, folder, entries) {
  if (entries.some((entry) => entry.name === 'pack.mjs')) found.packs.push({ file: path.join(folder, 'pack.mjs') });
}

function queueChildFolders(next, folder, depth, entries, maxDepth) {
  if (depth >= maxDepth) return;
  for (const entry of entries)
    if (entry.isDirectory() && !entry.name.startsWith('.') && !SKIP.has(entry.name))
      next.push([path.join(folder, entry.name), depth + 1]);
}

/** The scan with each path as the configuration writes it: sources and Solutions from the source root, packs from the configuration folder. */
export async function exportCandidates({ directory, sourceRoot = directory }) {
  const found = await scanExports(directory, sourceRoot);
  const shown = (dir) => relative(directory, dir, './');
  return {
    portals: found.portals.map((item) => ({ ...item, path: shown(item.dir), value: relative(sourceRoot, item.dir) })),
    solutions: found.solutions.map((item) => ({
      ...item,
      path: shown(item.dir),
      value: relative(sourceRoot, item.dir),
    })),
    packs: found.packs.map((item) => ({
      ...item,
      path: shown(item.file),
      value: relative(directory, item.file, './'),
    })),
    // Canvas app folders and code apps resolve from the configuration folder, as the runtime reads them.
    // A canvas folder whose app a found Solution already packs (fxw_fieldapp beside fxw_fieldapp_1a2b3) names that Solution.
    canvas: found.canvas.map((item) => ({
      ...item,
      path: shown(item.dir),
      value: relative(directory, item.dir, './'),
      inSolution:
        found.solutions.find((solution) =>
          (solution.canvasApps ?? []).some((app) => app === item.name || app.startsWith(`${item.name}_`)),
        )?.name ?? null,
    })),
    codeApps: found.codeApps.map((item) => ({
      ...item,
      path: shown(item.dir),
      value: relative(directory, item.dir, './'),
    })),
  };
}

// Files the picker offers: website changes files (.deployment.yml), and deployment settings files (pac solution
// create-settings): .json files that name EnvironmentVariables or ConnectionReferences in their first 64 KiB.
const FILE_TYPES = {
  profile: { name: /\.deployment\.ya?ml$/i },
  settings: { name: /\.json$/i, content: /"(?:EnvironmentVariables|ConnectionReferences)"\s*:/ },
};
const holds = async (file, pattern) => {
  const handle = await fs.open(file).catch(() => null);
  if (!handle) return false;
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(65536), 0, 65536, 0);
    return pattern.test(buffer.subarray(0, bytesRead).toString('utf8'));
  } finally {
    await handle.close();
  }
};
/**
 * One folder of the setup folder picker: its subfolders (dot folders and build output hidden, at most 500), each with what
 * it holds, and the folder written as the configuration writes it (`value`, from the source root). Read-only.
 */
export async function listFolders({
  directory,
  sourceRoot = directory,
  folder,
  files = null,
  platform = process.platform,
}) {
  const current = path.resolve(directory, (platform === 'win32' ? copiedPath(folder) : folder) || '.');
  let entries;
  try {
    entries = await fs.readdir(current, { withFileTypes: true });
  } catch (error) {
    throw Object.assign(new Error(`This folder cannot be opened (${error.code ?? error.message}).`), { status: 400 });
  }
  // A junction or a symbolic link to a folder is listed as a link; it opens like a folder.
  const opens = async (entry) =>
    entry.isDirectory() ||
    (entry.isSymbolicLink() &&
      (await fs.stat(path.join(current, entry.name)).then(
        (stat) => stat.isDirectory(),
        () => false,
      )));
  const shownEntries = entries.filter((entry) => !entry.name.startsWith('.') && !SKIP.has(entry.name));
  const openable = await Promise.all(shownEntries.map(opens));
  const names = shownEntries
    .filter((_, index) => openable[index])
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, 'en'))
    .slice(0, 500);
  const folders = await Promise.all(
    names.map(async (name) => ({
      name,
      path: path.join(current, name),
      kind: await folderKind(path.join(current, name)),
    })),
  );
  const parent = path.dirname(current);
  // Files of one type (deployment profile and deployment settings files), each written as the configuration writes it.
  const type = FILE_TYPES[files],
    named = type
      ? entries
          .filter((entry) => entry.isFile() && type.name.test(entry.name))
          .map((entry) => entry.name)
          .sort((a, b) => a.localeCompare(b, 'en'))
          .slice(0, 500)
      : [];
  const listed = (
    await Promise.all(
      named.map(async (name) => (!type.content || (await holds(path.join(current, name), type.content)) ? name : null)),
    )
  )
    .filter(Boolean)
    .map((name) => ({
      name,
      path: path.join(current, name),
      value: relative(directory, path.join(current, name), './'),
    }));
  return {
    path: current,
    shown: relative(directory, current, './'),
    value: relative(sourceRoot, current),
    config: relative(directory, current, './'),
    parent: parent === current ? null : parent,
    kind: await folderKind(current, entries),
    folders,
    files: listed,
  };
}

/** `preferred` when it is free on loopback, else a free port the system chooses. */
export async function freePort(preferred = 8787) {
  const { createServer } = await import('node:net');
  const attempt = (port) =>
    new Promise((resolve) => {
      const server = createServer()
        .once('error', () => resolve(null))
        .listen(port, '127.0.0.1', () => {
          const { port: bound } = server.address();
          server.close(() => resolve(bound));
        });
    });
  return (await attempt(preferred)) ?? attempt(0);
}

const samePath = (a, b) => Boolean(a && b) && path.relative(a, b) === '';
// What each live preview process answered when it was last seen ready: by configuration, then by process and address.
// A status read asks every live preview whether it answers, within a short limit. "Starting" is the phase before the
// first answer: a process that has answered and is still alive is running, also while one later read gets no answer
// in time (a busy computer, a long request); an answer that is not a status (refused) ends it. Each read keeps the
// entries of the processes it found alive, no others.
const seenReady = new Map();

function sessionSite(sites, session, kind) {
  // A runtime that no site owns (ownerScope) is no site's preview, also when a folder matches.
  if (kind !== 'project' && session.catalogueScope?.catalogueSite === null) return undefined;
  const recorded =
    kind === 'project' ? session.portal : (session.catalogueScope?.catalogueSite ?? session.catalogueScope?.siteName);
  if (recorded) return sites.find((item) => item.id === recorded);
  if (kind !== 'project' && session.sourceSelection && session.site)
    return sites.find((item) => item.id === session.site);
  const matches = sites.filter((item) => samePath(item.sourceDir, session.sourceDir));
  if (matches.length === 1) return matches[0];
  return sites.find((item) => session.stateFile && path.basename(path.dirname(session.stateFile)) === item.id);
}

function matchesProject(session, file) {
  return typeof session.project === 'string' && path.isAbsolute(session.project) && samePath(session.project, file);
}

function matchesCheckout(choice, session) {
  if (!choice) return !session.sourceSelection;
  if (choice.error) return false;
  if (choice.sourceDir && !samePath(portalSourceDir(choice.sourceDir), session.sourceDir)) return false;
  for (const key of ['portal', 'solutions', 'plugins']) {
    const expected = choice.sourceSelection?.[key];
    const actual = session.sourceSelection?.[key];
    if (expected?.root !== actual?.root || expected?.branch !== actual?.branch) return false;
  }
  if (!choice.solutions?.length || !session.solutionRoots) return true;
  return (
    choice.solutions.length === session.solutionRoots.length &&
    choice.solutions.every((root, index) => samePath(root, session.solutionRoots[index]))
  );
}

// A saved choice can change while both previews are running. Never let scan
// order select a different profile or an ambiguous process for the live views.
function matchProfiles(sessions, sites, live) {
  for (const site of sites) {
    const siblings = sessions.filter((item) => item.site === site.id);
    if (!site.choice && !siblings.some((item) => item.sourceProfile)) continue;
    const { current = 'default', environment } = site.choice ?? {};
    const matches = siblings.filter((item) => {
      if (!item.owned || item.profileMismatch) return false;
      if (live) return URL.parse(item.url)?.origin === live;
      return (item.sourceProfile ?? 'default') === current && (!environment || !item.env || environment === item.env);
    });
    for (const item of siblings) item.profileMismatch = matches.length !== 1 || matches[0] !== item;
  }
  return sessions;
}

// An older owned preview has no recorded flags. Its startup receipt still names the profile.
// A selected port is an explicit CLI override, never the transient port a listener bound.
function restartSettings(session) {
  if (!session.owned) return {};
  const recorded = session.setupLaunchFlags;
  const startupProfileName =
    recorded?.startupProfileName ?? session.runtime?.startupPreset?.profile ?? session.runtime?.running?.profile;
  if (!recorded && !startupProfileName) return {};
  return {
    setupLaunchFlags: {
      ...(startupProfileName && { startupProfileName }),
      ...(recorded?.launchPortals === 'selected' && { launchPortals: 'selected' }),
      ...(recorded?.dataverseEnabled && { dataverseEnabled: true }),
      ...(recorded?.dataversePort !== undefined && { dataversePort: recorded.dataversePort }),
    },
  };
}

/** A running profile can outlive its original checkout. Match its recorded site before falling back to folders. */
export async function previewSessions({ kind, file, sites = [], live }) {
  const { mirageStatus } = await import('../mirage-status.mjs');
  const paths = miragePaths(null, kind === 'project' ? { project: file } : { config: file });
  const sessions = (
    await mirageStatus(paths, { catalogueFile: kind === 'project' ? null : file, forSetup: true })
  ).filter((session) => session.processAlive && session.url && (kind !== 'project' || matchesProject(session, file)));
  const before = seenReady.get(file) ?? new Map();
  const now = new Map();
  seenReady.set(file, now);
  const previews = sessions.map((session) => {
    const site = sessionSite(sites, session, kind);
    const key = `${session.pid} ${session.url}`;
    let answered;
    // An owned preview recorded as ready stays ready on a read that got no answer; that read carries no links, so
    // the ones it reported before are kept.
    if (session.ready === true && session.runtime)
      answered = {
        links: session.runtime.links ?? null,
        kind: session.runtime.runtime?.kind ?? session.runtime.kind ?? null,
      };
    else if (session.probe === 'no-answer')
      answered = before.get(key) ?? (session.ready === true ? { links: null, kind: null } : undefined);
    if (answered) now.set(key, answered);
    return {
      site: site?.id ?? null,
      ...restartSettings(session),
      ...(!live && site?.choice && !matchesCheckout(site.choice, session) ? { profileMismatch: true } : {}),
      ...(session.env || session.sourceSelection
        ? { sourceProfile: session.sourceSelection?.name ?? 'default', env: session.env }
        : {}),
      url: session.url,
      adminUrl: session.adminUrl ?? null,
      ready: Boolean(answered),
      // 'no-answer': the status question got no answer in time, which says nothing about the preview's state.
      probe: session.probe ?? null,
      owned: session.owned === true,
      pid: session.pid,
      links: answered?.links ?? null,
      kind: answered?.kind ?? null,
    };
  });
  return kind === 'project' ? previews : matchProfiles(previews, sites, live);
}

const ACTIONS = new Set(['start', 'stop', 'restart']);
const operationFile = (file) => path.join(path.dirname(file), '.paqvilo', 'setup', 'preview-operation.json');
/** The record is only ever replaced whole. Windows can refuse to open it at the moment of the replacement. */
async function operationText(file, platform) {
  const target = operationFile(file);
  return waitOutSharingHold(target, () => fs.readFile(target, 'utf8'), platform);
}
const operationRecord = async (file, platform) => JSON.parse(await operationText(file, platform));
const savedAt = (file) =>
  fs.stat(file).then(
    (stat) => stat.mtimeMs,
    () => 0,
  );
/**
 * Whether the configuration has changed since an operation began: by the settings a preview loads (`settings`), else by
 * the files of all layers. A record without them, or a caller that gives none, compares the time of the main file.
 */
async function changedSince(value, file, configuration, settings) {
  if (settings && value.identity) {
    const identity = await configuration?.identity(value.site);
    if (identity) return identity !== value.identity;
  }
  const revision = value.revision && (await configuration?.revision());
  if (revision) return revision !== value.revision;
  return Date.parse(value.at) < (await savedAt(file));
}
/** Whether Windows refuses this user a signal to `pid`: the process belongs to another account. */
function signalRefused(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'EPERM';
  }
}
/** Whether the runner of a `running` record still runs. Windows can give the PID of an ended one to another program. */
async function runnerAlive({ pid, at }, { platform = process.platform, startTimeOf } = {}) {
  if (!isAlive(pid)) return false;
  if (platform !== 'win32') return true;
  // The runner belongs to this user, so a process that refuses the signal is another program.
  if (signalRefused(pid)) return false;
  return !(await recordedPidReused(pid, Date.parse(at), { platform, startTimeOf }));
}
/**
 * The last start, stop or restart: { action, site, state: running | done | failed, step, message, at, cancellable,
 * settingsChanged }. The configurations of a folder share one record: an operation of another one is shown only while
 * it runs, with the name of its file as `configuration`, and is never cancellable from here.
 * `configuration` answers the current `identity(site)` and `revision()` (SetupStore), or null. `system` replaces how
 * the process of the runner is read (platform, startTimeOf).
 */
export async function previewOperation(file, configuration = null, system = {}) {
  try {
    const text = await operationText(file, system.platform);
    const value = JSON.parse(text);
    // The page needs neither the digests nor the identity of the runner.
    const { process: runner, configuration: owner, ...shown } = value;
    for (const key of ['identity', 'revision', 'began']) delete shown[key];
    const own = owner === undefined || samePath(owner, path.basename(file));
    if (value.state === 'running' && (await runnerAlive(value, system)))
      return own
        ? { ...shown, cancellable: value.step === 'start' && Boolean(runner) }
        : { ...shown, configuration: owner, cancellable: false };
    if (!own) return null;
    if (value.state === 'running') {
      // A runner writes its last record and then ends. The record read above is older than the look at its process: a
      // runner that is gone may have written its last record in between, and the record as it is now says how it ended.
      if ((await operationText(file, system.platform)) !== text) return previewOperation(file, configuration, system);
      // A runner that died without a final record failed.
      shown.state = 'failed';
      shown.message ??= 'The preview operation stopped unexpectedly.';
    }
    // A failure older than the saved configuration no longer describes it.
    if (shown.state === 'failed') return (await changedSince(value, file, configuration)) ? null : shown;
    // Settings saved after a preview began to start here apply only once it restarts.
    return {
      ...shown,
      settingsChanged: value.action !== 'stop' && (await changedSince(value, file, configuration, true)),
    };
  } catch {
    return null;
  }
}

/** The runner of the start that a stop ends, as it recorded itself. */
async function runningStart(file) {
  const { pid, process: runner, began } = await operationRecord(file);
  return { pid, process: runner, began };
}

/** The operation files whose next operation this process is beginning. */
const beginning = new Set();
const BEGINNING = { state: 'Another preview operation is beginning.', work: 'preview operation', again: 'try again' };
const warn = (message) => console.error(message);
/** Removes what runners that were killed while they wrote the record `target` have left. No runner may be running. */
async function removeUnfinishedRecords(target) {
  const [folder, name] = [path.dirname(target), path.basename(target)];
  for (const entry of await fs.readdir(folder))
    if (entry.startsWith(`${name}.`) && entry.endsWith('.tmp'))
      await fs.rm(path.join(folder, entry), { force: true }).catch(() => {});
}
const operationRunning = () =>
  Object.assign(new Error('Another preview operation is still running; wait for it to finish.'), { status: 409 });

/**
 * Starts, stops or restarts the local preview of `site` in a detached runner, so a restart outlives the preview that
 * serves this page. One operation at a time; a stop ends the start of its own site that is still running.
 */
export async function runPreviewOperation({ kind, file, site = null, action, selection = null, configuration = null }) {
  if (!ACTIONS.has(action)) throw Object.assign(new Error('Choose start, stop or restart.'), { status: 400 });
  // The runner and its commands run in the folder of the settings file.
  try {
    assertProcessFolder(path.dirname(file));
  } catch (error) {
    throw Object.assign(error, { status: 400 });
  }
  const target = operationFile(file);
  // Two requests at once would both find no running operation.
  if (beginning.has(target)) throw operationRunning();
  beginning.add(target);
  try {
    await fs.mkdir(path.dirname(target), { recursive: true });
    // So would two setup processes. From here to its record, an operation is known by this lock.
    const lock = `${target}.lock`;
    await openSetupLock(lock, { warn, checkHolderAtOnce: true }, BEGINNING);
    try {
      return await beginOperation({ kind, file, site, action, selection, configuration, target });
    } finally {
      await releaseHeld(lock, warn);
    }
  } finally {
    beginning.delete(target);
  }
}

async function beginOperation({ kind, file, site, action, selection, configuration, target }) {
  const current = await previewOperation(file, configuration);
  const cancels = action === 'stop' && current?.cancellable && current.site === site;
  if (current?.state === 'running' && !cancels) throw operationRunning();
  // The start that this stop was meant for has just finished: its preview has to be chosen now.
  if (action === 'stop' && selection && !selection.stop && !cancels)
    throw Object.assign(new Error('The start has just finished. Refresh, then stop the preview.'), { status: 409 });
  if (!cancels) await removeUnfinishedRecords(target);
  // The state before the start: whether it reads what is saved while it runs is not known.
  const carried = {
    configuration: path.basename(file),
    identity: await configuration?.identity(site),
    revision: await configuration?.revision(),
  };
  const cancel = cancels ? await runningStart(file) : undefined;
  const runner = fileURLToPath(new URL('./preview-runner.mjs', import.meta.url));
  const token = startTokenOf(newStartIdentity());
  const child = spawn(
    process.execPath,
    [
      runner,
      target,
      action,
      kind === 'project' ? '--project' : '--config',
      file,
      site ?? '',
      JSON.stringify(selection),
      JSON.stringify({ ...carried, cancel }),
      ...(token ? [START_TOKEN_OPTION, token] : []),
    ],
    { cwd: path.dirname(file), detached: true, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true },
  );
  // A runner that has already ended is reported by its record.
  child.stdin?.on('error', () => {});
  // A failed launch must reject the operation before it replaces the previous record.
  await once(child, 'spawn');
  const record = {
    action,
    site,
    state: 'running',
    step: action === 'restart' ? 'stop' : action,
    pid: child.pid,
    at: new Date().toISOString(),
  };
  // The runner waits until this record is written and then replaces it with its own. A write after that would remove the
  // identity of the runner, and no stop could end the start.
  try {
    await replaceBytes(target, { bytes: JSON.stringify({ ...carried, ...record }) });
  } catch (error) {
    child.kill();
    throw error;
  }
  child.stdin?.end('\n');
  child.unref();
  return record;
}
