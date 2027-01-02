// Toolkit wrapper around the bundled Mirage runtime: project bootstrap, lifecycle and readiness.
// It only stops loopback Mirage processes it started itself (recorded with their process start
// identity), and it never contacts a portal environment.
import fs from 'node:fs/promises';
import { adminServes, appsPath } from '../../mirage/lib/admin-origin.mjs';
import { unknownPortal, unknownProfile } from '../../mirage/lib/close-matches.mjs';
import { declaredProfile } from '../../mirage/lib/deployment-profiles.mjs';
import { renderSettings } from '../../mirage/lib/render-settings.mjs';
import fsSync from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import YAML from '../yaml-lazy.mjs';
import { installedSchemaComment } from '../config-schema-comment.mjs';
import {
  catalogueNotFound,
  catalogueOptions,
  firstAnswersOf,
  loadCatalogue,
  assertGivenPortalSource,
  launchedEnvironment,
  loadConfig,
  mirageOnlySite,
  readEnvSettings,
  sourceRootVariable,
  TOOL_ROOT,
  withCatalogueReads,
} from '../config.mjs';
import { applyProjectPort, loadDevTargets } from '../dev-targets.mjs';
import { fileProblem } from '../file-failure.mjs';
import { portalSourceDir } from '../portal-model.mjs';
import { sourceSelectionText } from '../source-reports.mjs';
import { withoutConfigEvidence, withoutEvidence } from '../../mirage/lib/merge-settings.mjs';
import { catalogueStateFile, miragePaths, sourceBinding } from '../../mirage/lib/source-state.mjs';
import {
  additionalPortalOptions,
  launchSettingsOf,
  sharedStartupSettings,
} from '../../mirage/lib/shared-organization.mjs';
import { nodeHeapOption, setupLaunchFlags, STARTUP_TIMEOUT_DEFAULT } from '../../mirage/lib/launch-settings.mjs';
import { PRE_START_INTERRUPTED, preStartRunner } from '../pre-start.mjs';
import { httpsOrigin } from '../../mirage/lib/runtime-origin.mjs';
import { DEFAULT_PORT, runtimePort } from '../../mirage/lib/runtime-port.mjs';
import { RUNTIME_KINDS } from '../../mirage/lib/runtime-config.mjs';
import { SOLUTION_ROOT_KINDS, solutionRootKind } from '../../mirage/solution-root-path.mjs';
import { waitOutSharingHold } from '../../mirage/lib/record-file-lease.mjs';
import { observedText, platformFactsText } from '../../mirage/admin/observed-text.mjs';
import { FACT_OPTIONS, declaredFacts, describesPortalSource } from '../../mirage/lib/platform-facts.mjs';
import { RUNTIME_ALIVE, RUNTIME_READY, runtimeStartupEvent } from '../startup-progress.mjs';
import { START_CHANNEL_ENV, START_FOLDER_ENV, openStartChannel } from '../start-channel.mjs';
import { ownedRuntimeEnvironment } from '../launcher-link.mjs';
import { announceWaiting, stopNotice } from '../stop-progress.mjs';
import { CODE_APP_STARTUP_CANCELLED } from '../code-app-dev-servers.mjs';
import { canonicalPath, samePath } from '../command-answers.mjs';
import {
  assertProcessFolder,
  isFile,
  isFolder,
  keepPermissions,
  publishExclusive,
  readLocalFile,
} from '../local-file.mjs';
export { samePath } from '../local-file.mjs';
import { mirageStopCommand, mirageCommandHint, listenerPort } from '../stop-command.mjs';
import { paqviloCommand, TOOLKIT_CLI } from '../command-hint.mjs';
import { inspectionErrors, stateReport } from '../cli-contract.mjs';
import { MIRAGE_ACTION_OPTIONS } from '../cli-options.mjs';
import { validateMirageArguments } from '../mirage-arguments.mjs';
export { validateMirageArguments };
export { validateMirageAction } from '../mirage-arguments.mjs';
import { persistCommandPayload, pruneCommandPayloads } from '../command-payload.mjs';
import { withMirageDebugOutput } from '../mirage-debug-output-scope.mjs';
import { guardShutdownSignals, onShutdownSignals } from '../signal-forwarding.mjs';
import { watchRuntimeGone } from '../runtime-liveness.mjs';
import { askWindowsRefusal } from '../../mirage/lib/loopback-port.mjs';
import { childGroupRecorder, endLeftoverGroups } from '../child-groups.mjs';
import { companionLogLines, describeMirage, identifyMirage, imageName } from '../mirage-identity.mjs';
import { printable } from '../printable.mjs';
import { programNodeOptions } from '../program-node-options.mjs';
import { runningLines } from '../running-report.mjs';
import { ownedSessions, ownershipFolder, updateOwnedSessions, withOwnershipLock } from '../mirage-ownership.mjs';
// Every identity read of a recorded PID is awaited, so a start keeps its heartbeat and cancellation responsive.
import { isAlive, lockHost, newStartIdentity, START_TOKEN_OPTION, startTokenOf } from '../process-identity.mjs';

import {
  adminUrlOf,
  companionStopped,
  discoveries,
  foreignJudge,
  foreignRecord,
  linkedOwner,
  listedPortal,
  mappingSites,
  mirageStatus,
  ownerScope,
  PROBE_NO_ANSWER,
  probeRuntime,
  readRuntime,
  recordedIdentity,
  recordKey,
  sitesMappingProject,
} from '../mirage-status.mjs';
import {
  configurationHintScope,
  derivedSolutionOrder,
  portAvailable,
  rootNames,
  sameOrder,
  solutionOrderOf,
} from '../mirage-readiness.mjs';
import { OUTSIDE_SELECTION, pruneStartupLogs, stopOwnedSessions } from '../mirage-stop.mjs';
import { runtimeLeftOnPort } from '../mirage-stop-port.mjs';

export { derivedSolutionOrder, portAvailable };
export { mirageReadiness } from '../mirage-readiness.mjs';
export { discoveries, mirageStatus, ownerScope, pruneStartupLogs, stopOwnedSessions };
export { isAlive };
export { processIdentity, processIdentityAsync } from '../process-identity.mjs';

/**
 * How the lifecycle commands reach the operating system's processes, as one object a caller may replace in part:
 * `spawnRuntime` starts a runtime, `identityOf` reads the identity of the process that holds a recorded PID,
 * `alive` says whether a PID is running, `kill` signals one, `openChannel` opens the endpoint a starting runtime
 * announces itself on, `portAvailable` says whether a loopback port can be bound, `portRefusal` why Windows refuses
 * one that no program uses, `commandHint` formats the commands a report advertises, and `probeTimeout` replaces the
 * limit a status gives each runtime to answer (`null`: none). The default export `mirage` takes it as its fourth
 * argument and hands it to every start, stop and status it performs, so the selection, reuse and hint logic of a
 * command runs unchanged against runtimes that are not operating-system processes.
 */
const hostOf = (host = {}) => {
  const processes = Object.fromEntries(
    ['identityOf', 'alive', 'kill'].filter((key) => host[key] !== undefined).map((key) => [key, host[key]]),
  );
  const launch = Object.fromEntries(
    ['spawnRuntime', 'openChannel', 'portAvailable', 'portRefusal']
      .filter((key) => host[key] !== undefined)
      .map((key) => [key, host[key]]),
  );
  return {
    alive: host.alive ?? isAlive,
    identityOf: host.identityOf ?? recordedIdentity,
    commandHint: host.commandHint ?? mirageCommandHint,
    start: (cfg, args, options) => start(cfg, args, { ...options, ...processes, ...launch }),
    stop: (options) => stopOwnedSessions({ ...options, ...processes }),
    status: (paths, options) => {
      const { kill: ignoredKill, ...read } = processes; // NOSONAR: binding is excluded from the rest object
      const probe = host.probeTimeout === undefined ? {} : { probeTimeout: host.probeTimeout };
      return mirageStatus(paths, { ...probe, ...options, ...read });
    },
  };
};
const SYSTEM_HOST = hostOf();

const MIRAGE_ROOT = path.join(TOOL_ROOT, 'mirage');
export { miragePaths, ownedSessions, updateOwnedSessions };

/*
 * Which runtimes a lifecycle selection names — ONE rule for `mirage status` and `mirage stop`:
 * - The selection is --project F (with --portal P): the runtimes started for F (and P). Otherwise it is the catalogue
 *   site that --config/--site select (default: the working directory's paqvilo.config.yml and its defaultSite, every
 *   site with portals: all): the runtimes started for that site and, when the site maps a project (mirage.project),
 *   the runtimes started for that project. A project runtime started without a catalogue site belongs to F and to
 *   the site that alone maps F, not to the default site its record holds; of several sites that map F, to the default
 *   one when it is among them; for a project no site maps, to F and as its record says (linkedOwner).
 *   A standalone runtime started with --runtime for a catalogue site belongs to that site; one started with --runtime
 *   without a catalogue site or project belongs to the selection without selectors (siteStandaloneRecords).
 * - stop with --port also selects the runtime recorded for the named site or project on that port when the files were
 *   edited since its start (recordedOnPort): a printed stop command keeps working.
 * - stop selects no runtime whose record contradicts or lacks a selector given (confirmsSelection), PAQVILO_REPO
 *   included.
 * - Records are read from the selection's ownership folder (.paqvilo beside the --config or --project file, else the
 *   working directory), from the working directory's, from the selected project file's, and from every folder a start
 *   in the working directory recorded there (rememberRecordFolder).
 * - stop stops exactly the toolkit-owned runtimes status lists for the same selectors. Both report every other
 *   toolkit-owned runtime found in those records as outside the selection, with the selectors that name it.
 */
const RECORD_FOLDERS = 'record-folders.json';
/** The folders of `list` without repeats (by canonical path), first spelling kept. */
const uniqueFolders = (list) => {
  const seen = new Set();
  return list.filter((folder) => {
    const key = canonicalPath(folder);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/** Every folder a note records, as written. */
async function notedFolders(stateDir) {
  let value;
  try {
    value = JSON.parse(await fs.readFile(path.join(stateDir, 'mirage', RECORD_FOLDERS), 'utf8'));
  } catch {
    return [];
  }
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && path.isAbsolute(item)) : [];
}

/**
 * The noted folders that exist now, each once: a missing folder (removed, or on a drive not mounted now) holds no
 * record to read. It is skipped on one cheap check and stays in the note for a later read. A command that keeps its
 * first answers (stop, status) reads a note once: only a start writes one.
 */
async function readRecordFolders(stateDir) {
  const kept = firstAnswersOf(RECORD_FOLDERS);
  const known = kept?.get(stateDir);
  if (known) return [...known];
  const folders = uniqueFolders((await notedFolders(stateDir)).filter((item) => isFolder(item)));
  kept?.set(stateDir, folders);
  return [...folders];
}

/**
 * Records, in the working directory's ownership folder, another folder a start there recorded its runtime in, so
 * status and stop run from this folder find it. Only a project folder (one with .paqvilo, a catalogue or a package)
 * gets the note; elsewhere nothing is written.
 */
async function rememberRecordFolder(paths, cwd = process.cwd()) {
  const local = path.join(cwd, '.paqvilo');
  const folder = ownershipFolder(paths);
  if (samePath(folder, local)) return;
  if (!['.paqvilo', 'paqvilo.config.yml', 'package.json'].some((name) => fsSync.existsSync(path.join(cwd, name))))
    return;
  // Every noted folder is kept, also one missing now: it may be on a drive that is mounted again later.
  const known = uniqueFolders(await notedFolders(local));
  if (known.some((item) => samePath(item, folder))) return;
  await fs.mkdir(path.join(local, 'mirage'), { recursive: true });
  // ponytail: last writer wins when two starts race; a lost note only hides a runtime from this folder's bare status.
  await fs.writeFile(path.join(local, 'mirage', RECORD_FOLDERS), `${JSON.stringify([...known, folder], null, 2)}\n`);
  // What this command wrote, it reads again.
  firstAnswersOf(RECORD_FOLDERS)?.clear();
}

/** The ownership folders the selection rule above reads, the selection's own first. */
export async function recordFolders(paths, projectFile = null) {
  const folders = [ownershipFolder(paths), path.join(process.cwd(), '.paqvilo')];
  if (projectFile) folders.push(path.join(path.dirname(path.resolve(projectFile)), '.paqvilo'));
  const noted = [];
  for (const folder of folders) noted.push(...(await readRecordFolders(folder)));
  folders.push(...noted);
  return [
    paths,
    ...uniqueFolders(folders)
      .slice(1)
      .map((stateDir) => miragePaths({ stateDir })),
  ];
}
// Start-up progress extends the silence bound, but never past this absolute cap.
export const STARTUP_ABSOLUTE_CAP = 600_000;
const PROJECT_ID = /^[a-z0-9][a-z0-9._-]*$/i;
const resolved = (value) => (value ? path.resolve(value) : null);
/** Refuses the roots of `roots` the Solution loader cannot read, telling a missing path from a file of another type. */
function assertSolutionRoots(roots, { label, remedy = '' }) {
  for (const [kind, one, many, problem] of [
    ['missing', 'does', 'do', 'not exist'],
    ['unsupported', 'is', 'are', `not ${SOLUTION_ROOT_KINDS}`],
  ]) {
    const refused = roots.filter((root) => solutionRootKind(root) === kind);
    if (!refused.length) continue;
    const verb = refused.length > 1 ? 's ' + many : ' ' + one;
    const advice = kind === 'missing' ? remedy : '';
    throw new Error(`${label}${verb} ${problem}: ${refused.join(', ')}${advice}`);
  }
}
/** Whether nothing is at the path. A folder, or a file that cannot be read, is there: its own refusal says what is wrong. */
const isMissing = (file) => {
  try {
    fsSync.statSync(file);
    return false;
  } catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes(error.code);
  }
};
const realpath = (target) => {
  try {
    return fsSync.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
};
// The app link of a runtime session: its apps origin when the runtime reports one, else the portal origin.
function appLinkOf(session, kind) {
  if (kind !== 'model-driven') return session.adminUrl ?? adminUrlOf(session.url);
  return `${(session.appsUrl ?? session.url).replace(/\/$/, '')}/main.aspx`;
}
/** The address a Mirage development start opens: app and administration paths use the origin the runtime reports. */
export function mirageStartUrl(session, startPath = '/') {
  return reportedOriginOf(session, startPath) + startPath;
}
/** The address a Code App's dev server is given: the one that serves the Code Apps surface and the Dataverse Web API. */
export function codeAppRuntimeOrigin(session) {
  return new URL(session.appsUrl ?? session.url).origin;
}
// The origin that serves a start path when the runtime reports one for it; the portal origin otherwise.
function reportedOriginOf(session, startPath) {
  const pathname = startPath.split(/[?#]/, 1)[0];
  if (appsPath(pathname) && session.appsUrl) return new URL(session.appsUrl).origin;
  if (adminServes(pathname) && session.adminUrl) return new URL(session.adminUrl).origin;
  return session.url;
}

/** The failure of a stop that left a selected runtime running (`remaining`) although it did not stop at --timeout. */
const stillRunning = (report) =>
  `Mirage process ${report.remaining.map((item) => item.pid).join(', ')} is still running: it could not be ended, or its start identity could not be read. Run the stop again, or end the process by its ID.`;

/** Fails a stop that left a runtime running for another reason than --timeout, which its report states. */
function assertEnded(report, message) {
  if (report.remaining.some((item) => !item.timedOut)) throw new Error(message ?? stillRunning(report));
}

// ---- configuration

function assertProjectFile(file) {
  if (isFolder(file)) throw new Error(`--project ${file} ${fileProblem('EISDIR')}.`);
  if (!isFile(file)) throw new Error(`--project file not found: ${path.resolve(file)}. Pass an existing file.`);
}

/**
 * The configuration `paqvilo mirage <action>` runs with for the options of its command line (lense/cli.mjs): a
 * standalone runtime's own configuration, else the catalogue site's. Status selects as stop does, so it reads the same
 * configuration without checking the source folder; without selectors, an unreadable working-directory catalogue
 * gives none (status then lists every recorded runtime). `pick` may complete the site and environment selection in
 * `values` before the catalogue site is loaded. A --project file that no longer exists is left to stop and status,
 * which still find the runtimes recorded for it. Inspect of a --source folder gets null when nothing selects a site
 * (inspectsSourceAlone), and inspect of given sources also when the catalogue cannot be used.
 */
export function mirageCommandConfiguration(values, action = 'status', options = {}) {
  return asOneMirageCommand(action, () => commandConfiguration(values, action, options));
}

// stop and status select runtimes by what is recorded and write no configuration: they keep the first answer about the
// catalogue, the paths they compare and the noted record folders (config.mjs withCatalogueReads). The records, the
// discovery files and the runtimes themselves, which stop changes and status reports, are read every time.
const FIRST_ANSWERS = new Set(['stop', 'status']);
/**
 * One Mirage command reads its catalogue from several places (the configuration, the sites that map a project, the
 * scope of a stop hint): its files are read once (config.mjs withCatalogueReads). `dev` runs for as long as its browser
 * and reads the catalogue anew every time.
 * @template T
 * @param {string} action
 * @param {() => Promise<T>} work
 * @returns {Promise<T>}
 */
export const asOneMirageCommand = (action, work) =>
  action === 'dev' ? work() : withCatalogueReads(work, { firstAnswers: FIRST_ANSWERS.has(action) });

async function commandConfiguration(values, action, { env = process.env, pick = null, checkSource = true }) {
  if (action === 'status') return statusConfiguration(values, env);
  if (action === 'whoami') return whoamiConfiguration(values, env);
  // A removed catalogue still names its ownership folder: stop selects there as status does (stopRemovedCatalogue).
  if (action === 'stop' && values.config && isMissing(values.config)) return null;
  if (action === 'stop' && (await removedSite(values, env))) return null;
  if (values.project && action !== 'stop') assertProjectFile(values.project);
  if (values.pick && !values.project) await pick?.(values);
  const own =
    (await standaloneConfiguration(values, action, env)) ?? (await bareFolderConfiguration(values, action, env));
  if (own) return own;
  if (checkedSourceAlone(values, action, env)) return null;
  // stop selects the runtimes recorded for the selection, so the selected sources need not exist (as for status).
  const cfg = await withProjectBrowser(values, action, (browser) =>
    loadConfig(catalogueOptions(values), env, {
      mirageLaunch: ['dev', 'start'].includes(action),
      checkSource: checkSource && !values.project && action !== 'stop',
      resolveSources: action !== 'stop',
      browser,
    }),
  ).catch((error) => {
    if (action === 'inspect' && givenSourcesSuffice(values, error)) return null;
    throw error;
  });
  if (!cfg) return null;
  // A source given in a folder without a catalogue runs the sample site with this folder's state (loadCatalogue).
  if (values.project && !values.config) {
    cfg.configDir = path.dirname(path.resolve(values.project));
    cfg.stateDir = path.join(cfg.configDir, '.paqvilo');
    cfg.portals = 'selected';
  }
  return cfg;
}

/**
 * True when inspect reports the --source folder alone, after checking that folder; the runtime then gets the given
 * options only. A missing path and a file are its to refuse.
 */
const checkedSourceAlone = (values, action, env) => {
  if (action !== 'inspect' || !inspectsSourceAlone(values, env)) return false;
  if (isFolder(values.source)) assertGivenPortalSource(values.source);
  return true;
};

/**
 * Whether inspect reports the --source folder alone: without an option or a variable that names a catalogue, one of its
 * sites or environments, the working directory's catalogue is not read.
 */
const inspectsSourceAlone = (values, env) =>
  values.source !== undefined &&
  !['site', 'config', 'env', 'source-profile'].some((option) => values[option] !== undefined) &&
  !['PAQVILO_SITE', 'PAQVILO_ENV'].some((name) => env[name]?.trim());

/**
 * Whether inspect can report the sources that its options name although the catalogue cannot be used: a file in this
 * folder that is broken, or whose default site has no portal environment, says nothing about them.
 */
const givenSourcesSuffice = (values, error) =>
  Boolean(values.project || values.source) &&
  !['site', 'env', 'source-profile'].some((option) => values[option] !== undefined) &&
  ['configuration_error', 'mirage_only_site'].includes(error.code ?? 'configuration_error');

/**
 * The configuration `select` answers. For a dev whose project file has browser settings it is selected again with them:
 * the catalogue may be what names the project file. The other actions open no browser.
 */
async function withProjectBrowser(values, action, select) {
  if (action !== 'dev') return select();
  let refused = null;
  const cfg = await select().catch((error) => {
    refused = error;
    // An option can clash with the catalogue's browser that the project replaces. With any profile of a project in place
    // the selection still names the project file.
    return select({ profile: 'project' }).catch(() => ({}));
  });
  const file = values.project ?? cfg.mirageConfig?.project;
  const browser = isFile(file) ? (await loadProject(file, { checkSources: false })).browser : null;
  if (browser) return select(browser);
  if (refused) throw refused;
  return cfg;
}

/** The configuration whoami asks about: the selected site's, with the port of its project file. */
const whoamiConfiguration = async (values, env) => applyProjectPort(await whoamiSelection(values, env));

/**
 * The catalogue site whoami asks about, or null: --url names the address itself, and without a selection or a
 * catalogue in this folder the address is Mirage's default port. The sources need not exist.
 */
async function whoamiSelection(values, env) {
  if (values.url) {
    if (values.config || values.site || values.env)
      throw new Error('--url names the address to ask; it cannot be combined with --config, --site or --env');
    return null;
  }
  if (!values.config && !values.site && !values.env && isMissing(path.resolve('paqvilo.config.yml'))) return null;
  const standalone = await standaloneConfiguration(values, 'whoami', env);
  try {
    if (!standalone)
      return await loadConfig(catalogueOptions(values), env, { checkSource: false, resolveSources: false });
  } catch (error) {
    if (error.code !== 'mirage_only_site') throw error;
  }
  if (values.env) throw new Error('--env selects a portal environment; this site is a Mirage site without a portal');
  if (standalone) return standalone;
  const catalogue = loadCatalogue(catalogueOptions(values), env);
  const { standaloneCatalogueConfiguration } = await import('../standalone-mirage.mjs');
  return standaloneCatalogueConfiguration(catalogue, values.site ?? catalogue.root.defaultSite, values);
}

/**
 * The address of --url, with `http://` before one typed without it (`localhost:8787`). An address that is none is
 * refused as it was typed.
 */
function givenAddress(value) {
  const address = value.includes('://') ? value : `http://${value}`;
  if (URL.canParse(address) && /^https?:$/.test(new URL(address).protocol)) return address;
  throw Object.assign(
    new Error(`--url ${value} is not an HTTP address. Pass one such as http://127.0.0.1:${DEFAULT_PORT}.`),
    { code: 'invalid_argument' },
  );
}

/** The address whoami asks: --url, the selected environment, else the site's Mirage port (DEFAULT_PORT without one). */
export function whoamiAddress(cfg, args) {
  if (args.url) return givenAddress(args.url);
  if (args.env && cfg?.origin) return cfg.origin;
  const port = runtimePort(cfg?.mirageConfig?.port ?? undefined);
  if (port === 0)
    throw new Error(
      `Site ${cfg.siteName} gives its Mirage a free port (port 0), so there is no address to ask: pass --url with the address ${paqviloCommand(['mirage', 'status'])} prints.`,
    );
  return `http://127.0.0.1:${port}`;
}

/** A warning when the Mirage that answered runs another site than the selected one; null otherwise. */
export function whoamiSiteWarning(cfg, args, identity) {
  const served = identity?.runtime?.site;
  if (args.url || !cfg?.siteName || !served || served === cfg.siteName) return null;
  return `The Mirage at this address runs site ${printable(served)}, not the selected site ${cfg.siteName}: another runtime holds the port.`;
}

// whoami asks one named address: a closed port refuses at once, so only a busy or silent server uses this time.
const WHOAMI_TIMEOUT_MS = 15_000;
const WHOAMI_ERRORS = {
  'not-mirage': 'NOT_MIRAGE',
  'no-answer': 'NO_ANSWER',
  'not-loopback': 'NOT_LOOPBACK',
};

/** The sentence that says what answered at the address, when it was not a Mirage. */
function whoamiFailure(answer) {
  if (answer.state === 'not-loopback')
    return `${answer.origin} is not a loopback address. Mirage answers only on 127.0.0.1: reach a container, VM or another machine through a port forward that keeps that address (docs/docker.md), then ask that address.`;
  if (answer.state === 'no-answer') return `Nothing answered at ${answer.origin} (${answer.detail}).`;
  return `${answer.origin} is not a Mirage (${answer.detail}).`;
}

const gitLine = (git) => (git?.commit ? `${git.branch ?? 'detached'} @ ${git.commit}` : 'not in Git');
const joined = (parts, separator = ', ') => parts.filter(Boolean).join(separator);

/** The detail lines of `mirage whoami`, after its one-line description. */
function whoamiDetails({ instance, runtime, sources, project }) {
  const name = instance.name ? ` "${instance.name}"` : '';
  const site = runtime.site ? `, site ${runtime.site}` : '';
  const website = runtime.website ? ` (${runtime.website}, ${runtime.pages} pages)` : '';
  const features = Object.keys(runtime.features ?? {}).filter((feature) => runtime.features[feature]);
  const settings = joined([
    runtime.simulation && `simulation ${runtime.simulation}`,
    runtime.preset && `preset ${runtime.preset}`,
  ]);
  const image = instance.container?.image;
  const built = image?.revision ? ` built from ${image.revision}` : '';
  const container =
    instance.container && joined([instance.container.engine, image && `image ${imageName(image)}${built}`]);
  const config = project?.config ? ` (${project.config})` : '';
  const addresses = Object.entries(runtime.origins ?? {})
    .filter(([, value]) => value)
    .map(([kind, value]) => kind + ' ' + value)
    .join(', ');
  return [
    `  instance   ${instance.id}${name}, started ${instance.startedAt} on ${instance.hostname} (pid ${instance.pid})`,
    `  runtime    ${runtime.kind}${site}${website}; this address is its ${runtime.listener} listener`,
    features.length && `  features   ${features.join(', ')}`,
    settings && `  settings   ${settings}`,
    sources && `  sources    ${sources.folder}: ${gitLine(sources.git)}`,
    project && `  project    ${project.folder}${config}: ${gitLine(project.git)}`,
    container && `  container  ${container}`,
    `  addresses  ${addresses}`,
  ].filter(Boolean);
}

function printWhoami(identity, origin, running) {
  console.log(`${origin} is ${describeMirage(identity)}`);
  for (const line of whoamiDetails(printable(identity))) console.log(line);
  if (!running) return;
  for (const line of runningLines(running)) console.log(`  running    ${line}`);
  console.log(`  state file ${running.stateFile ? printable(running.stateFile) : 'none: nothing is persisted'}`);
}

/**
 * What the Mirage that answered runs, from its status route: null when no listener of it says. The administration
 * origin of the identity can be another runtime's port on this machine (a published container), so the instance of the
 * answer must be the one identified.
 */
async function whoamiRunning({ origin, identity }, probe) {
  for (const url of new Set([origin, identity.runtime?.origins?.administration].filter(Boolean))) {
    const { runtime } = await probe(url, null, { timeout: WHOAMI_TIMEOUT_MS });
    if (runtime?.running && runtime.instance?.id === identity.instance?.id) return runtime.running;
  }
  return null;
}

/** `mirage whoami`: which Mirage serves an address. Exit status 0 when a Mirage answered, else 1. */
export async function whoami(cfg, args, { identify = identifyMirage, probe = probeRuntime } = {}) {
  const address = whoamiAddress(cfg, args);
  const answer = await identify(address, { timeout: WHOAMI_TIMEOUT_MS });
  const ok = answer.state === 'mirage';
  const running = ok ? await whoamiRunning(answer, probe) : null;
  const warning = ok ? whoamiSiteWarning(cfg, args, answer.identity) : null;
  if (args.json)
    console.log(
      JSON.stringify(
        {
          schemaVersion: 1,
          command: 'mirage',
          action: 'whoami',
          ok,
          errors: ok ? [] : [{ code: WHOAMI_ERRORS[answer.state], message: whoamiFailure(answer) }],
          address: answer.origin,
          state: answer.state,
          mirage: answer.identity ?? null,
          running,
          warnings: warning ? [{ code: 'OTHER_SITE', message: warning }] : [],
        },
        null,
        2,
      ),
    );
  else if (ok) {
    printWhoami(answer.identity, answer.origin, running);
    if (warning) console.log(`warning: ${warning}`);
  } else console.log(whoamiFailure(answer));
  return ok ? 0 : 1;
}

/**
 * Whether --site names a site that the catalogue no longer has (it was renamed or removed) and a runtime is recorded
 * for: stop and status then select by the record, so the commands printed for that runtime keep working.
 */
async function removedSite(values, env) {
  const config = path.resolve(values.config ?? 'paqvilo.config.yml');
  if (!values.site || !isFile(config)) return false;
  const { sites, configFile } = loadCatalogue(catalogueOptions(values), env);
  if (Object.hasOwn(sites, values.site)) return false;
  const recorded = await ownedSessionsIn(await recordFolders(miragePaths(null, values), values.project));
  return recorded.some((entry) => recordedForSite(entry, { configFile, siteName: values.site }));
}

/** The configuration status selects with: stop's, without the source check (mirageCommandConfiguration). */
async function statusConfiguration(values, env) {
  // A removed catalogue still names its ownership folder (miragePaths); every runtime recorded there is listed.
  if (values.config && isMissing(values.config)) return null;
  try {
    return await mirageCommandConfiguration(values, 'stop', { env, checkSource: false });
  } catch (error) {
    if (values.config || values.site || values.project) throw error;
    return null;
  }
}

/**
 * In a folder without a catalogue, and without --config, --project or a source, the toolkit's sample catalogue is not
 * the selection: stop and status select this folder's runtimes started without a catalogue site (siteName null), and
 * every other action is refused as a missing catalogue. Null when the selection names a catalogue or a source.
 */
async function bareFolderConfiguration(values, action, env) {
  const local = path.resolve('paqvilo.config.yml');
  if (values.config || values.project || values.source || !isMissing(local)) return null;
  if (action !== 'stop' || values.site)
    throw catalogueNotFound(local, { alternatives: '--config <catalogue>, --project <file> or --runtime <kind>' });
  const { standaloneMirageConfiguration } = await import('../standalone-mirage.mjs');
  return { ...standaloneMirageConfiguration(null, values, { env }), siteName: null };
}

/** The standalone project that --project names, with its browser settings for dev, the one action that opens a browser. */
async function selectedStandaloneProject(values, action) {
  if (!values.project || values.config || values.site) return null;
  // A preStart command may create the sources; start and dev check them after it.
  const loading = loadProject(values.project, { checkSources: !['start', 'dev'].includes(action) });
  // stop selects by the records, so it goes on without a project file that is gone or does not load.
  const project = await (action === 'stop' ? loading.catch(() => null) : loading);
  if (!project || project.runtime?.kind === 'power-pages') return null;
  return action === 'dev' ? project : { ...project, browser: null };
}

/** A standalone runtime's own configuration when the selection names one, else null. */
async function standaloneConfiguration(values, action, env) {
  const options = { resolveSources: action !== 'stop' && action !== 'whoami', env };
  const standaloneProject = await selectedStandaloneProject(values, action);
  // Without --config or --site it is the catalogue of this folder, unless an option names other sources or a runtime.
  const catalogued =
    values.config ||
    values.site ||
    (!standaloneProject &&
      !values.runtime &&
      !values.source &&
      !values.repo &&
      !isMissing(path.resolve('paqvilo.config.yml')));
  if (!values.project && catalogued) {
    const catalogue = loadCatalogue(catalogueOptions(values), env),
      name =
        values.site ??
        catalogue.settings.values.PAQVILO_SITE ??
        catalogue.root.defaultSite ??
        Object.keys(catalogue.sites)[0];
    if (catalogue.sites[name]?.mirage?.runtime?.kind && catalogue.sites[name].mirage.runtime.kind !== 'power-pages')
      return withProjectBrowser(values, action, async (browser) =>
        (await import('../standalone-mirage.mjs')).standaloneCatalogueConfiguration(catalogue, name, values, {
          ...options,
          browser,
        }),
      );
  }
  if (standaloneProject || (values.runtime && values.runtime !== 'power-pages'))
    return (await import('../standalone-mirage.mjs')).standaloneMirageConfiguration(standaloneProject, values, options);
  return null;
}

async function loadProject(file, options) {
  const { loadProjectConfig } = await import('../../mirage/lib/project-settings.mjs');
  return loadProjectConfig(path.resolve(file), options);
}

/** A Ctrl+C during Code App start-up is an interrupt: it prints one line and returns true. Other errors return false. */
export function codeAppStartupInterrupted(error, write = (line) => console.log(line)) {
  if (error?.code !== CODE_APP_STARTUP_CANCELLED) return false;
  write('mirage   Code App start-up was interrupted.');
  return true;
}

/**
 * The abort controller of a Code App dev session. Only the reasons its interrupt and its runtime's end abort with count.
 */
export function codeAppInterrupt() {
  const controller = new AbortController();
  const reason = new Error('Code App development stopped.');
  const ended = new Error('The Mirage runtime of this development session stopped.');
  return {
    controller,
    interrupt: () => controller.abort(reason),
    runtimeEnded: () => controller.abort(ended),
    interrupted: (error = controller.signal.reason) => error === reason || error === ended,
    runtimeStopped: () => controller.signal.reason === ended,
  };
}

/**
 * Ends a dev session when the runtime it started exits on its own, however it exits. `exit` holds the exit once it happened
 * (null before). `ending` is set when the dev session starts its own teardown: the runtime's exit is then expected.
 * `othersRun()` says whether the session has other runtimes left; it then goes on without this one, named `site`.
 */
export function endSessionOnRuntimeExit(
  session,
  controller,
  runtimeEnded,
  { watch = watchRuntimeGone, site, othersRun = () => false } = {},
) {
  const state = { exit: null, ending: false, stopWatching: () => {} };
  // A runtime this command reused is not its child and carries no exit: its end is observed at its listener. How it
  // ended is then unknown, so the session reports that it no longer runs and ends as after a failed runtime.
  let exited = session.exited;
  if (!exited && session.started === false && session.pid && session.url) {
    const watched = watch(session);
    state.stopWatching = watched.stop;
    exited = watched.gone.then(() => ({ code: null, signal: null, observed: false }));
  }
  exited?.then((exit) => {
    state.exit = exit;
    if (state.ending || controller.signal.aborted) return; // Ctrl+C, a failure or the teardown already ends the session.
    let how = exit.code === 0 ? 'stopped' : `exited (${exit.signal ?? 'code ' + exit.code})`;
    if (exit.observed === false) how = 'is no longer running';
    const goesOn = othersRun();
    const next = goesOn ? 'the other Mirages of this session keep running' : 'ending this development session';
    console.log(`mirage   ${site ? site + ' ' : ''}${session.url} (pid ${session.pid}) ${how}; ${next}`);
    if (exit.code !== 0) {
      if (session.log) console.log(`mirage   see the runtime log: ${session.log}`);
      process.exitCode ||= 1;
    }
    if (!goesOn) runtimeEnded();
  });
  return state;
}

/** endSessionOnRuntimeExit for a session with several runtimes: it ends with the last one. */
function endSessionOnLastRuntimeExit(portals, controller, runtimeEnded) {
  const runtimes = [];
  for (const { site, session } of portalProcesses(portals))
    runtimes.push(
      endSessionOnRuntimeExit(session, controller, runtimeEnded, {
        site,
        othersRun: () => runtimes.some((runtime) => !runtime.exit),
      }),
    );
  return runtimes;
}

async function declaredCodeApps(cfg, launch) {
  const project = launch.project ? await loadProject(launch.project) : null;
  const entries = project?.codeApps ?? cfg.mirageConfig?.codeApps ?? [];
  const root = project ? path.dirname(project.configFile) : cfg.configDir;
  const { loadCodeApps } = await import('../../mirage/lib/code-apps-config.mjs');
  return loadCodeApps(entries, root);
}

async function startCodeAppServers(apps, session, controller, paths) {
  const { startCodeAppDevServers } = await import('../code-app-dev-servers.mjs');
  return startCodeAppDevServers(apps, {
    signal: controller.signal,
    mirageUrl: codeAppRuntimeOrigin(session),
    groups: childGroupRecorder(ownershipFolder(paths)),
    onFailure: (error) => controller.abort(error),
  });
}

async function startProjectCodeApps(cfg, launch, session, controller, paths) {
  const apps = await declaredCodeApps(cfg, launch);
  return { apps, servers: await startCodeAppServers(apps, session, controller, paths) };
}

/**
 * Starts the Code App dev servers that the portals of a session declare and adds them to `started`. Portals of one
 * project file declare the same apps: they start once, for the runtime of the portal that comes first. An app that
 * portals of several files declare starts once too; two apps on one address are refused before any server starts.
 */
async function startPortalCodeApps(portals, controller, paths, started) {
  const projects = new Set();
  const declared = [];
  for (const { cfg, session } of portals) {
    const { project } = session.launch;
    if (project && projects.has(project)) continue;
    projects.add(project);
    declared.push({ session, apps: await declaredCodeApps(cfg, session.launch) });
  }
  const { refuseSharedListeners } = await import('../code-app-dev-servers.mjs');
  refuseSharedListeners(
    declared.flatMap(({ apps }) => apps),
    (first, app) => path.relative(first.dir, app.dir) === '',
  );
  for (const { session, apps } of declared) started.push(await startCodeAppServers(apps, session, controller, paths));
}

const closeCodeAppServers = (servers) =>
  announceWaiting(servers.close(), () => stopNotice([{ devServers: servers.owned }]));

/**
 * Applies catalogue Mirage settings (`cfg.mirageConfig`) to the command-line options: a
 * catalogued project, then catalogued Solution roots, port and preset. Explicit options always win.
 */
export function catalogueArgs(cfg, args = {}, { requireProject = true } = {}) {
  const configured = cfg?.mirageConfig ?? {};
  const effective = { ...args };
  if (effective.runtime === undefined && configured.runtime?.kind !== undefined)
    effective.runtime = configured.runtime.kind;
  if (effective.simulation === undefined && configured.simulation?.level !== undefined)
    effective.simulation = configured.simulation.level;
  applyConfiguredProject(effective, configured, cfg, args, requireProject);
  if (!effective.project && !effective['solution-root']?.length && configured.solutionRoots?.length)
    effective['solution-root'] = [...configured.solutionRoots];
  if (effective.port === undefined && Number.isInteger(configured.port)) effective.port = String(configured.port);
  applyConfiguredPreset(effective, configured);
  return effective;
}

/**
 * Whether inspect finds deployment profiles for a linked project: those of the catalogue site, which win, those of the
 * portals it reports (all or the named one), or those of the project itself for a standalone runtime.
 */
async function projectHasProfiles({ project: file, deploymentProfiles: catalogued } = {}, portalId) {
  if (!isFile(file)) return false;
  const project = await loadProject(file);
  const standalone = (project.runtime?.kind ?? 'power-pages') !== 'power-pages';
  const declaring = standalone
    ? [project]
    : project.portals.filter(({ id }) => portalId === undefined || id === portalId);
  return [catalogued, ...declaring.map(({ deploymentProfiles }) => deploymentProfiles)].some(
    (configured) => Object.keys(configured?.profiles ?? {}).length > 0,
  );
}

/**
 * Inspect reads a catalogued site's linked project, as start runs it. An option that names or shapes one portal source
 * describes that source instead, so the link is left out. A deployment profile is one that the project configures, if it
 * configures any, else one of the portal source.
 */
async function inspectedSite(cfg, args) {
  const isUnlinked = async () =>
    describesPortalSource(args) ||
    (args['deployment-profile'] !== undefined && !(await projectHasProfiles(cfg.mirageConfig, args.portal)));
  if (args.project !== undefined || !(await isUnlinked())) return cfg;
  return { ...cfg, mirageConfig: { ...cfg.mirageConfig, project: undefined } };
}

/**
 * The options inspect runs with, and the project it reports or null. A project that cannot be used is a configuration
 * error, whoever names its file.
 */
async function inspectedProject(cfg, args) {
  try {
    const effective = catalogueArgs(await inspectedSite(cfg, args), args);
    return { effective, project: effective.project ? await loadProject(effective.project) : null };
  } catch (error) {
    error.code ??= 'configuration_error';
    throw error;
  }
}

function applyConfiguredPreset(effective, configured) {
  if (effective['apply-configuration'] === undefined && configured.presetConfiguration === 'apply')
    effective['apply-configuration'] = true;
  if (effective.profile && Object.hasOwn(configured.profiles ?? {}, effective.profile)) return;
  // Browser profiles belong to the launcher. Only a selected startup profile is forwarded.
  delete effective.profile;
  if (effective.preset === undefined && configured.preset) effective.preset = configured.preset;
  if (effective['preset-mode'] === undefined && configured.presetMode) effective['preset-mode'] = configured.presetMode;
}

function applyConfiguredProject(effective, configured, cfg, args, requireProject) {
  if (effective.project !== undefined || !configured.project) return;
  if (isFile(configured.project)) {
    effective.project = configured.project;
    return;
  }
  if (!requireProject) return;
  throw new Error(
    `Site "${cfg.siteName}" selects the Mirage project ${configured.project}, which does not exist. Create it with: ${mirageCommandHint([['mirage', 'init', ...configurationHintScope(cfg, args)]], { cli: TOOLKIT_CLI })}, or remove mirage.project for this site.`,
  );
}

export function cliArgs(cfg, action, args, project = null) {
  const cli = path.join(MIRAGE_ROOT, 'cli.mjs');
  const common = commonCliArguments(cfg, action, args);
  if (project) return projectCliArgs(cli, cfg, action, args, project, common);
  if (cfg.runtime?.kind && cfg.runtime.kind !== 'power-pages')
    return standaloneCatalogueCliArgs(cli, cfg, action, args, common);
  return portalSourceCliArgs(cli, cfg, action, args, common);
}

function profileCliArguments(cfg, args) {
  // Re-resolve an active profile in the runtime. Passing its paths as if they were
  // --source or --solution-root would turn them into overrides and lose provenance.
  const profile = args['source-profile'] ?? cfg.sourceSelection?.name;
  return profile && !args.project ? ['--source-profile', profile] : [];
}

function commonCliArguments(cfg, action, args) {
  return [
    ...profileCliArguments(cfg, args),
    ...(action === 'inspect' ? [] : serveArguments(cfg, args)),
    ...(args.runtime ? ['--runtime', args.runtime] : []),
    ...(args.simulation ? ['--simulation', args.simulation] : []),
  ];
}

/**
 * What only this invocation's options say. The catalogue's own values are left to the runtime, which reads them itself
 * and reports where each came from. A source beside a project or a standalone runtime is passed on to be refused there.
 */
function inspectArguments(args, given) {
  const named = [
    'preset',
    'preset-mode',
    'corrections',
    'solution-order',
    ...FACT_OPTIONS,
    'deployment-profile',
    'fail-on',
  ]
    .filter((option) => args[option] !== undefined && !given.includes(`--${option}`))
    .flatMap((option) => [`--${option}`, args[option]]);
  for (const option of ['source', 'solution-root'])
    if (!given.includes(`--${option}`))
      named.push(...[args[option] ?? []].flat().flatMap((value) => [`--${option}`, path.resolve(value)]));
  return args['apply-configuration'] ? [...named, '--apply-configuration'] : named;
}

function serveArguments(cfg, args) {
  return [
    '--state-dir',
    path.dirname(miragePaths(cfg, args).discoveryRoot),
    ...(args.port !== undefined ? ['--port', String(runtimePort(args.port))] : []),
    ...(args.state ? ['--state', path.resolve(args.state)] : []),
    ...(args.profile ? ['--profile', args.profile] : []),
    ...(args['dataverse-enabled'] ? ['--dataverse-enabled'] : []),
    ...(args['dataverse-port'] !== undefined ? ['--dataverse-port', String(args['dataverse-port'])] : []),
    ...(args.preset ? ['--preset', args.preset] : []),
    ...(args['apply-configuration'] === true ? ['--apply-configuration'] : []),
    ...(args['preset-mode'] ? ['--preset-mode', args['preset-mode']] : []),
    ...(args.corrections ? ['--corrections', args.corrections] : []),
    ...(args['refresh-dataset'] ?? []).flatMap((id) => ['--refresh-dataset', id]),
    ...(args['refresh-rules'] ? ['--refresh-rules'] : []),
    ...(args['allow-live-writes'] === true ? ['--allow-live-writes'] : []),
  ];
}

function portalSourceCliArgs(cli, cfg, action, args, common) {
  const origin = httpsOrigin(cfg.origin);
  const values = [
    action,
    '--site',
    cfg.siteName,
    ...(cfg.customOrigin && action === 'inspect' ? [] : ['--env', cfg.envName]),
    ...(cfg.sourceSelection?.portal ? [] : ['--source', cfg.sourceDir]),
    ...(origin && action !== 'inspect' ? ['--origin', origin] : []),
    ...common,
  ];
  // The Mirage reads the site's mirage settings (such as observed behaviour) from the
  // catalogue: the same catalogue file and portal checkout the toolkit resolved.
  if (cfg.configFile || args.config) values.push('--config', cfg.configFile ?? path.resolve(args.config));
  if (args.repo) values.push('--repo', path.resolve(args.repo));
  if (!cfg.sourceSelection?.solutions && args['solution-root']?.length) {
    for (const root of args['solution-root']) values.push('--solution-root', path.resolve(root));
    values.push('--solution-order', args['solution-order'] ?? solutionOrderOf(cfg));
  }
  return { cli, values };
}

function projectCliArgs(cli, cfg, action, args, project, common) {
  const powerPages = (args.runtime ?? project.runtime?.kind ?? 'power-pages') === 'power-pages';
  // inspect refuses it itself, in the words of its direct form.
  if (!powerPages && args.portal && action !== 'inspect')
    throw new Error('A standalone runtime does not select a portal.');
  const portal = args.portal ?? (powerPages && action === 'serve' ? project.defaultPortal : null);
  const catalogueSite = projectCatalogueSite(cfg, args, project);
  return {
    cli,
    values: [
      action,
      '--project',
      project.configFile,
      ...(portal ? ['--portal', portal] : []),
      ...(catalogueSite
        ? ['--site', catalogueSite.site, ...(catalogueSite.env ? ['--env', catalogueSite.env] : [])]
        : []),
      ...((args.config || !args.project || catalogueSite) && cfg?.configFile ? ['--config', cfg.configFile] : []),
      ...common,
    ],
  };
}

/**
 * The catalogue site whose catalogue-only settings (personaContexts, identityProvider, deployment profiles) a project
 * runtime takes: the site an explicit --site selects, even when its mirage.project names another file (explicit options
 * win, as in catalogueArgs); else the selected site when its mirage.project is this project file; else the one other
 * site that maps it. --config alone selects no site.
 */
function projectCatalogueSite(cfg, args, project) {
  if (!cfg?.configFile) return null;
  const selected = { site: cfg.catalogueSite ?? cfg.siteName, env: cfg.envName };
  if (args.site || samePath(cfg.mirageConfig?.project, project.configFile)) return selected;
  // A catalogue that is not on disk (an in-memory configuration) maps no project.
  if (!fsSync.existsSync(cfg.configFile)) return null;
  const mapped = sitesMappingProject(
    loadCatalogue({ config: cfg.configFile, repo: cfg.sourceRoot }),
    project.configFile,
  );
  if (mapped.length > 1)
    throw Object.assign(
      new Error(`Sites ${mapped.join(', ')} all map the project ${project.configFile}; choose one with --site <id>.`),
      { code: 'invalid_argument' },
    );
  return mapped.length ? { site: mapped[0], env: args.env } : null;
}

/**
 * The catalogue site a start is about, for what names it: a --project start without --site takes its settings from the
 * site that maps the project (projectCatalogueSite), which need not be the default site.
 */
function startedSite(cfg, args) {
  const selected = cfg.catalogueSite ?? cfg.siteName;
  if (!args.project) return selected;
  try {
    return projectCatalogueSite(cfg, args, { configFile: path.resolve(args.project) })?.site ?? selected;
  } catch {
    // Several sites map the project: the start refuses that itself, further on.
    return selected;
  }
}

/** Whether a --project start belongs to its project file alone (projectOnlyLaunch), asked before the project is read. */
function startsWithoutSite(cfg, args) {
  try {
    return Boolean(args.project) && projectOnlyLaunch(cfg, args, { configFile: path.resolve(args.project) });
  } catch {
    // Several sites map the project: the start refuses that itself, further on.
    return false;
  }
}

/** What the progress lines call a start: its portal, its site, or the project file of a start that belongs to none. */
function startLabel(cfg, args) {
  // A portal of a project with several portals is named by its own id (catalogueSite then holds the site).
  if (cfg.catalogueSite) return cfg.siteName;
  return startsWithoutSite(cfg, args) ? path.basename(args.project) : startedSite(cfg, args);
}

/** How `mirage dev` names its browser target of one Mirage: the portal it serves, else what the start belongs to. */
export function devTargetNames(cfg, args, session) {
  const site = startedSite(cfg, args);
  const alone = startsWithoutSite(cfg, args);
  let from = site === cfg.siteName ? null : 'mirage.project';
  if (alone) from = '--project';
  return {
    siteName: `${session.id ?? (alone ? path.basename(args.project) : site)} Mirage`,
    mirageSite: site,
    ...(cfg.chosen && from ? { chosen: { ...cfg.chosen, site: from } } : {}),
  };
}

function standaloneCatalogueCliArgs(cli, cfg, action, args, common) {
  return {
    cli,
    values: [
      action,
      ...(args.runtime ? [] : ['--runtime', cfg.runtime.kind]),
      ...common,
      ...(cfg.configFile ? ['--config', cfg.configFile, '--site', cfg.siteName] : []),
      ...(args.repo ? ['--repo', path.resolve(args.repo)] : []),
      ...(cfg.sourceSelection && cfg.envName !== 'local' ? ['--env', cfg.envName] : []),
      ...(cfg.sourceSelection?.solutions
        ? []
        : (args['solution-root'] ?? []).flatMap((root) => ['--solution-root', path.resolve(root)])),
    ],
  };
}

/** Whether create, update and delete requests can reach the live environment from this runtime. */
function liveWritesText(value, kind = 'power-pages') {
  if (value === 'enabled') return 'enabled: create, update and delete requests reach the live environment';
  if (value === 'off') return 'allowed by --allow-live-writes; off until switched on in _sim';
  if (value === 'disabled') return 'disabled (start with --allow-live-writes to allow them)';
  // A standalone runtime (model-driven, dataverse-api) serves only simulated data: it has no live origin to write to.
  if (kind && kind !== 'power-pages') return `do not apply (a ${kind} runtime has no live environment)`;
  return 'not reported by this Mirage';
}

const catalogueOwnedState = (cfg) =>
  cfg.configFile && samePath(cfg.stateDir, path.join(path.dirname(cfg.configFile), '.paqvilo'));
const catalogueIdentity = (cfg) =>
  cfg.configFile ? { configFile: cfg.configFile, siteName: cfg.catalogueSite ?? cfg.siteName } : cfg.catalogueScope;

function sessionSelectors(entry, selection) {
  const roots = selection['solution-root']?.map((root) => path.resolve(root));
  const actualPort = listenerPort(entry.url);
  return (
    (!selection.state || samePath(entry.stateFile ?? entry.identity?.stateFile, path.resolve(selection.state))) &&
    selectedPortMatches(entry, selection.port, actualPort) &&
    selectedRootsMatch(entry, roots)
  );
}

function selectedPortMatches(entry, selectedPort, actualPort) {
  if (selectedPort === undefined) return true;
  if (String(selectedPort) === '0') return entry.identity?.requestedPort === '0';
  return actualPort === String(selectedPort) || (!actualPort && entry.identity?.requestedPort === String(selectedPort));
}

function selectedRootsMatch(entry, roots) {
  return (
    !roots ||
    (entry.identity?.solutionRoots?.length === roots.length &&
      roots.every((root) => entry.identity.solutionRoots.some((candidate) => samePath(root, candidate))))
  );
}

/**
 * The ownership records of every folder, the first one's errors reported, another's unreadable records skipped
 * (they belong to another selection, whose own command reports them).
 */
async function ownedSessionsIn(folders) {
  const entries = [];
  for (const [index, folder] of folders.entries()) {
    try {
      for (const entry of await ownedSessions(folder))
        if (!entries.some((item) => item.pid === entry.pid && item.processIdentity === entry.processIdentity))
          entries.push(entry);
    } catch (error) {
      if (index === 0) throw error;
    }
  }
  return entries;
}

/**
 * Stops the selected PIDs in the ownership folder that records each, as one report. The folders are stopped at the same
 * time under one guard: a runtime that does not answer holds up no other folder, and one Ctrl+C reaches all of them.
 */
async function stopSelected(host, paths, records, { cfg = null, projectFile = null, timeout } = {}) {
  const stops = [];
  const selected = new Set(records.map(recordKey));
  // Read before the stop removes the records.
  const sites = new Map();
  const known = [];
  for (const [index, folder] of (await recordFolders(paths, projectFile)).entries()) {
    const recorded = await ownedSessionsIn([folder]).catch(() => []);
    known.push(...recorded);
    // One runtime is asked once. A PID that another folder records for an earlier process is still visited there.
    const mine = recorded.filter((entry) => selected.delete(recordKey(entry)));
    for (const entry of mine) {
      const linked = linkedSiteName(entry, cfg);
      if (linked) sites.set(entry.pid, linked.site);
    }
    const recordKeys = new Set(mine.map((entry) => recordKey(entry)));
    // The selection's own folder is always visited, so its stale records are pruned as before.
    if (index === 0 || recordKeys.size) stops.push({ paths: folder, recordKeys });
  }
  const limit = timeout === undefined ? {} : { timeout: Number(timeout) * 1000 };
  const settled = await guardShutdownSignals((interrupt) =>
    Promise.allSettled(stops.map((stop) => host.stop({ ...stop, ...limit, interrupt }))),
  );
  const failed = settled.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
  const reports = settled.map((result) => result.value);
  const all = (key) => reports.flatMap((report) => report[key] ?? []);
  const named = (item) => {
    if (!sites.has(item.pid)) return item;
    const site = sites.get(item.pid);
    return { ...item, site, [LINKED_NAME]: site ?? item.project };
  };
  const runtimes = (key) => all(key).map(named);
  const some = (key) => (all(key).length ? { [key]: all(key) } : {});
  return {
    [RECORDED]: { entries: known, alive: host.alive },
    stopped: runtimes('stopped'),
    remaining: runtimes('remaining'),
    pruned: all('pruned'),
    unverified: runtimes('unverified'),
    ...some('endedServices'),
    ...some('keptServices'),
    removedDiscoveries: all('removedDiscoveries'),
    writesFiles: [...new Set(all('writesFiles'))],
  };
}

/**
 * How status, stop and the list of other runtimes name a project runtime whose start named no site, whatever default
 * its record holds: `site` is the one site that maps its project, or null when several do and the project file names
 * it. Null for every other runtime, whose recorded site stands. The catalogue is the recorded one, else the selected.
 */
function linkedSiteName(entry, cfg) {
  const configFile = entry.identity?.scope?.configFile ?? catalogueIdentity(cfg ?? {})?.configFile;
  let mapped;
  try {
    mapped = mappingSites(entry, configFile, cfg?.sourceRoot);
  } catch {
    // A recorded catalogue that cannot be read now names nothing.
    return null;
  }
  if (!mapped.length) return null;
  return { configFile, site: mapped.length === 1 ? mapped[0] : null };
}

/** The records and process check of a stop, for the look at its --port; JSON leaves symbol keys out. */
const RECORDED = Symbol('recorded runtimes');

/** What the text reports call a runtime that linkedSiteName names; JSON leaves symbol keys out. */
const LINKED_NAME = Symbol('linked name');

/** The record of a shared organization as its member `siteName` has it: that portal's own address and source. */
function memberRecord(entry, siteName) {
  const member = entry.identity?.organization && entry.portals?.find((portal) => portal.id === siteName);
  return member ? { ...entry, ...member } : entry;
}

/** The kinds and portals in one selection must match against the same local records. */
async function localRecords(paths, projectFile) {
  const recorded = await ownedSessionsIn(await recordFolders(paths, projectFile));
  const isForeign = await foreignJudge(recorded, { hostName: lockHost() });
  return recorded.filter((entry) => !isForeign(entry));
}

/** Intersect ownership scope, source/project identity and explicitly supplied selectors. */
function selectedSessions(recorded, cfg, kind, selectedProject = null, selection = {}, sourceDir = null) {
  const selectedCatalogue = catalogueIdentity(cfg);
  const scoped = Boolean(selectedCatalogue);
  const candidates = recorded.filter((entry) =>
    matchesSessionCandidate(memberRecord(entry, selectedCatalogue?.siteName), {
      kind,
      selection,
      sourceDir,
      selectedProject,
    }),
  );
  const siteName = selectedCatalogue?.siteName;
  const exactLegacyTarget =
    selection.state &&
    selection.port !== undefined &&
    String(selection.port) !== '0' &&
    candidates.filter(
      (entry) =>
        listenerPort(entry.url) === String(selection.port) &&
        (!entry.identity?.scope || samePath(entry.identity.scope.configFile, selectedCatalogue?.configFile)),
    ).length === 1;
  const scopeContext = {
    scoped,
    selectedProject,
    kind,
    sourceDir,
    selectedCatalogue,
    siteName,
    exactLegacyTarget,
    cfg,
    byProject: Boolean(selection.project) && !selection.site,
  };
  const owns = (entry) => {
    // A start that named no site: --project selects its runtime, a catalogue site only as its owner.
    const owner = linkedOwner(entry, selectedCatalogue?.configFile, cfg.sourceRoot);
    if (owner) return Boolean(selection.project) || owner.site === siteName;
    // A project runtime recorded without a catalogue scope (projectOnlyLaunch) belongs to its project file alone: a
    // project selection owns it, a catalogue selection does not.
    if (entry.project && entry.identity?.scope === null) return Boolean(selectedProject);
    return matchesCatalogueScope(entry, scopeContext);
  };
  return candidates.filter(owns);
}

function matchesSourceProfile(selection, env, args) {
  if (env && args.env && env !== args.env) return false;
  const name = args['source-profile'];
  return name === undefined || name === (selection?.name ?? 'default');
}

function matchesRecordedSource(entry, selection, sourceDir) {
  if (!matchesSourceProfile(entry.identity?.sourceSelection, entry.identity?.env, selection)) return false;
  // A profiled owner is recorded against a catalogue and site, even if the default changed or the worktree was
  // removed. An explicit source still constrains stop, and confirmsSelection compares the repository.
  const byProfile = entry.identity?.sourceSelection && entry.identity.scope?.version === 1 && !selection.source;
  return byProfile || !sourceDir || samePath(entry.sourceDir, sourceDir);
}

function matchesSessionCandidate(entry, { kind, selection, sourceDir, selectedProject }) {
  if (
    (entry.identity?.runtime?.kind ?? (entry.sourceDir ? 'power-pages' : null)) !== kind ||
    !sessionSelectors(entry, selection) ||
    !matchesRecordedSource(entry, selection, sourceDir)
  )
    return false;
  if (selectedProject) {
    if (!samePath(entry.project, selectedProject.configFile)) return false;
    if (selection.portal && entry.portal !== selection.portal) return false;
  } else if (entry.project && kind !== 'power-pages') return false;
  return true;
}

function matchesCatalogueScope(entry, context) {
  const { scoped, selectedProject, kind, sourceDir, selectedCatalogue, siteName, exactLegacyTarget, cfg } = context;
  if (!scoped) return selectedProject ? true : !entry.identity?.scope;
  // Older verified records may predate scoped identities. Their source and supplied state/port still constrain selection.
  const scope = entry.identity?.scope;
  if (!scope && !selectedProject) return kind === 'power-pages' && Boolean(sourceDir);
  if (scope && !samePath(scope.configFile, selectedCatalogue.configFile)) return false;
  if (scope?.version === 1)
    // --project names the runtimes itself: the catalogue's site narrows them only when --site names one.
    return (
      context.byProject || scope.catalogueSite === siteName || entry.identity?.organization?.portals.includes(siteName)
    );
  if (scope && (scope.version !== undefined || scope.catalogueSite !== undefined)) return false;
  if (scope && (!selectedProject || scope.siteName !== entry.portal)) return scope.siteName === siteName;
  if (exactLegacyTarget) return true;
  context.catalogue ??= loadCatalogue({ config: selectedCatalogue.configFile, repo: cfg.sourceRoot });
  if (legacyProjectScopeMatches(context.catalogue, scope, siteName, selectedProject)) return true;
  throw new Error(
    'Legacy Mirage project ownership is ambiguous; supply --state and the actual listening --port to stop one recorded runtime.',
  );
}

function legacyProjectScopeMatches(catalogue, scope, siteName, selectedProject) {
  const mapped = sitesMappingProject(catalogue, selectedProject.configFile);
  return (
    Object.keys(catalogue.sites).length === 1 &&
    mapped.length === 1 &&
    mapped[0] === siteName &&
    (!scope || !Object.hasOwn(catalogue.sites, scope.siteName) || scope.siteName === siteName)
  );
}

function stopSummary(report, scope, none) {
  const count = report.stopped.length,
    kept = report.unverified?.length ?? 0,
    late = timedOut(report).length;
  let verdict;
  if (count) verdict = `Stopped ${count} toolkit-owned Mirage session(s) for ${scope}.`;
  else {
    const stopped = kept || late ? 'was stopped ' : '';
    verdict = `No toolkit-owned Mirage session ${stopped}for ${none}.`;
  }
  if (late) verdict += ` ${late} session(s) did not stop within --timeout and were not ended.`;
  return kept ? `${verdict} ${kept} owned session(s) could not be verified and were kept.` : verdict;
}

/**
 * What a stop without a project selected: the catalogue site, and, for a selection without selectors, the runtimes
 * started in the folder without a catalogue site (siteStandaloneRecords); without a catalogue only those.
 */
function siteSelectionLabel(cfg, args) {
  const site = cfg.siteName ?? '';
  if (args.config || args.site || args.project) return site;
  const unscoped = `the runtimes started in ${process.cwd()} without a catalogue site`;
  return site ? `${site} and ${unscoped}` : unscoped;
}

/**
 * A selected session that could not be verified is still running, so the stop is not complete. The status is
 * returned rather than thrown: the report has already been printed, and a thrown error would append a second JSON document.
 */
export function stopExitStatus(report, pids) {
  return selectedUnverified(report, pids).length || timedOut(report).length ? 2 : 0;
}
/** The runtimes that `stop --timeout` gave up on. */
const timedOut = (report) => (report.remaining ?? []).filter((item) => item.timedOut);
const selectedUnverified = (report, pids) =>
  report.unverified.filter((item) => !item.foreignHost && !item[OUTSIDE_SELECTION] && pids.includes(item.pid));

/** What to report about a runtime that `stop --timeout` gave up on, with the next step. */
const timedOutMessage = (item, seconds) =>
  `Mirage pid ${item.pid}${tag(item[LINKED_NAME])} at ${item.url ?? '(no URL yet)'} did not stop within ${seconds} s (--timeout) and was not ended. Next: run the stop again without --timeout to wait for it (Ctrl+C then ends it without waiting), or end process ${item.pid} yourself; either way, what it had not saved can be lost.`;

/**
 * Prints the report of a stop and returns its exit status. The JSON names each selected runtime that was kept in
 * `errors`, so its `ok` agrees with that status.
 */
async function printStop(report, pids, { message, ...details }, { json, timeout, port }) {
  // A runtime that the report already names as kept is not named twice.
  const reported = [...timedOut(report), ...selectedUnverified(report, pids)];
  const left = reported.some((item) => listenerPort(item.url) === String(port))
    ? null
    : await runtimeLeftOnPort(port, {
        // A pruned record names a process that ended; a later program can have its PID.
        recorded: report[RECORDED].entries.filter(
          (entry) => !report.pruned.some((item) => item.pid === entry.pid && item.url === (entry.url ?? null)),
        ),
        alive: report[RECORDED].alive,
        stopCommand: (entry) => mirageStopCommand(recordedStopArguments(entry), { cli: TOOLKIT_CLI }),
      });
  const errors = [
    ...timedOut(report).map((item) => ({
      code: 'MIRAGE_STOP_TIMEOUT',
      message: timedOutMessage(item, Number(timeout)),
      pid: item.pid,
    })),
    ...selectedUnverified(report, pids).map((item) => ({
      code: 'MIRAGE_STOP_UNVERIFIED',
      message: `Mirage pid ${item.pid} was not stopped and may still be running: ${item.reason}.`,
      pid: item.pid,
    })),
    ...(left ? [{ code: 'MIRAGE_STOP_PORT_IN_USE', message: left }] : []),
  ];
  print({ action: 'stop', message: left ? `${message}\n${left}` : message, ...report, ...details, errors }, json);
  return left ? 2 : stopExitStatus(report, pids);
}

/** Solution roots in load order, as the Mirage CLI will apply them. */
async function launchSolutionRoots(sourceDir, args, projectInfo) {
  if (projectInfo?.runtime?.kind && projectInfo.runtime.kind !== 'power-pages') return projectInfo.solutionRoots;
  if (projectInfo)
    return (
      projectInfo.portals.find((portal) => portal.id === (args.portal ?? projectInfo.defaultPortal))?.solutionRoots ??
      []
    );
  if (args['solution-root']?.length) return args['solution-root'].map((root) => path.resolve(root));
  if (!sourceDir) return [];
  return (await import('../../mirage/lib/solution-roots.mjs')).discoverSolutionRoots(sourceDir);
}

/**
 * A Power Pages project runtime started with neither --config nor --site, whose project no catalogue site maps: it
 * is recorded without a catalogue scope and belongs to its project file alone, whichever catalogue the working
 * directory holds.
 */
function projectOnlyLaunch(cfg, args, projectInfo) {
  return Boolean(
    projectInfo &&
    (args.runtime ?? projectInfo.runtime?.kind ?? 'power-pages') === 'power-pages' &&
    cfg.configFile &&
    !args.config &&
    !args.site &&
    !projectCatalogueSite(cfg, args, projectInfo),
  );
}

function launchSourceIdentity(cfg, projectInfo, solutionRoots) {
  return {
    ...(cfg.site?.organization && !projectInfo ? { organization: cfg.site.organization } : {}),
    ...(cfg.site?.sourceProfiles ? { env: cfg.envName, sourceRoot: cfg.sourceRoot } : {}),
    ...(cfg.sourceSelection
      ? { sourceSelection: cfg.sourceSelection, sourceBinding: sourceBinding(cfg, solutionRoots) }
      : {}),
  };
}

/**
 * The repository a command line or PAQVILO_REPO (shell or .env) gives, or null: a start records it and a stop must find
 * it in the record. A source root of the catalogue file is not given; it is that catalogue's own.
 */
function givenRepository(cfg, args) {
  if (args.repo) return path.resolve(args.repo);
  const directory = cfg?.configDir ?? path.dirname(path.resolve(args.config ?? 'paqvilo.config.yml'));
  const settings = readEnvSettings(directory);
  const root = settings.values[sourceRootVariable(settings)];
  return root ? path.resolve(directory, root) : null;
}

/** What a start was given or resolved to, so that a stop can confirm its selectors. Never compared for a reuse. */
function launchSelection(cfg, args) {
  return {
    configFile: resolved(args.config),
    // Null without --site: the catalogue site of the record's scope was then not chosen (linkedProjectOwner).
    site: args.site ?? null,
    env: args.env ?? cfg.selectedEnv ?? cfg.envName ?? null,
    sourceRoot: givenRepository(cfg, args) ?? resolved(cfg.sourceRoot),
  };
}

/**
 * The environment of the catalogue site that a start belongs to, as `{ name, implicit }`; the name is null for a start
 * that has none. A start that names the environment which another one took by default is about the same environment.
 */
function environmentOfStart(cfg, args, projectInfo) {
  const own = cfg.environmentChoice ?? { name: null, implicit: false };
  if (!projectInfo) return own;
  const mapped = projectCatalogueSite(cfg, args, projectInfo)?.site;
  if (!mapped) return { name: null, implicit: false };
  if (mapped === (cfg.catalogueSite ?? cfg.siteName)) return own;
  const { sites, settings } = loadCatalogue({ config: cfg.configFile, repo: cfg.sourceRoot });
  return launchedEnvironment(mapped, sites[mapped], settings, { env: args.env });
}

/** What a runtime is given beside the registered settings: its reference origin and the rest of its project file. */
async function launchContext(cfg, projectInfo, portal) {
  if (!projectInfo) return { origin: httpsOrigin(cfg.origin) };
  const { projectOrigin, projectSummary } = await import('../../mirage/lib/project-settings.mjs');
  // The files are compared by name or by what they say, and `portals` also describes the portals that other runtimes serve.
  const { configFile, localFile, diagnostics, portals, ...project } = projectSummary(projectInfo, portal?.id); // NOSONAR: left out
  return {
    project: withoutConfigEvidence(project),
    origin: portal && projectOrigin(projectInfo, portal),
    deploymentProfile: portal?.deploymentProfile,
  };
}

const digestOf = (value) => createHash('sha256').update(spelled(value)).digest('hex');

async function launchSettings(
  cfg,
  args,
  options,
  { context, runtimeIdentity, runtimeOptions, portalSettings, stable },
) {
  const { effectiveSettings } = await import('../../mirage/lib/effective-settings.mjs');
  const effective = effectiveSettings(options);
  const identity = runtimeIdentity(effective);
  // A project runtime serves its own portal alone, also for a site of a shared organization.
  if (!cfg.site?.organization || context.project)
    return { ...identity, others: digestOf([portalSettings(effective), stable(context)]) };
  // A sibling's changed service command, slice, platform fact or observed setting invalidates the process too. Hash the
  // whole group in catalogue order so starting through another member can reuse its listener under the same settings.
  const members = await additionalPortalOptions(cfg, args);
  const others = (portal) => portalSettings(effectiveSettings(portal));
  const profiles = new Map(
    members.map((member) => [
      member.setup.site,
      {
        sourceDir: member.sourceDir,
        port: member.port,
        origin: member.origin,
        settings: runtimeIdentity({ ...effectiveSettings(member), runtime: options.runtime }),
        others: others(member),
      },
    ]),
  );
  profiles.set(cfg.siteName, {
    sourceDir: cfg.sourceDir,
    port: Number(args.port ?? DEFAULT_PORT),
    origin: /^https:\/\//i.test(cfg.origin) ? cfg.origin : null,
    settings: identity,
    // Without the options of this command line: started through another portal, they are not known.
    others: others(runtimeOptions({ catalogue: cfg.mirageConfig })),
  });
  const group = cfg.site.organization.portals.map((name) => [name, profiles.get(name)]);
  // Without a startup profile each portal has its own listener settings, so only a start through the same portal reuses.
  if (!options.startupProfile && !members.some((member) => member.startupProfile))
    return { ...identity, groupPortals: digestOf(group) };
  const { operations, ...settings } = sharedStartupSettings(options, members);
  const shared = runtimeIdentity({ ...effective, ...settings, startupProfile: { group, operations } });
  shared.groupStartupProfile = shared.startupProfile;
  delete shared.startupProfile;
  return shared;
}

async function launchIdentity(cfg, args, projectInfo = null) {
  const runtime = args.runtime
    ? { kind: args.runtime }
    : (projectInfo?.runtime ?? cfg.runtime ?? { kind: 'power-pages' });
  const standalone = runtime.kind !== 'power-pages';
  const portalId = standalone ? null : (args.portal ?? projectInfo?.defaultPortal ?? null);
  const sourceDir = projectInfo ? projectInfo.portals.find((item) => item.id === portalId)?.sourceDir : cfg.sourceDir;
  let stateFile;
  if (args.state) stateFile = resolved(args.state);
  else if (projectInfo)
    stateFile = (await import('../../mirage/lib/project-settings.mjs')).projectStateFile(
      projectInfo,
      standalone ? 'organization' : portalId,
      path.join(miragePaths(cfg, args).discoveryRoot, 'projects'),
    );
  const solutionRoots = (await launchSolutionRoots(sourceDir, args, projectInfo)).map((item) => resolved(item));
  stateFile ??= catalogueStateFile(miragePaths(cfg, args).discoveryRoot, cfg, solutionRoots);
  // The registered settings (mirage/lib/config-keys.mjs) as the Mirage CLI resolves them, then the command-line choices.
  const configKeys = await import('../../mirage/lib/config-keys.mjs');
  const { runtimeOptions, startupPresetChoice } = configKeys;
  const portal = projectInfo?.portals.find((item) => item.id === portalId) ?? null;
  const options = runtimeOptions({
    args,
    project: projectInfo,
    portal,
    catalogue: cfg.mirageConfig,
  });
  options.runtime = runtime;
  // The startup preset the child applies (the child is launched with --site, so the catalogue site is in scope too).
  const startup = startupPresetChoice(args, { project: projectInfo, catalogue: cfg.mirageConfig });
  if (args.simulation) options.simulation = { level: args.simulation };
  const scope = projectOnlyLaunch(cfg, args, projectInfo) ? null : catalogueIdentity(cfg);
  const settings = await launchSettings(cfg, args, options, {
    ...configKeys,
    context: await launchContext(cfg, projectInfo, portal),
  });
  return {
    identity: {
      sourceDir: resolved(sourceDir),
      ...launchSourceIdentity(cfg, projectInfo, solutionRoots),
      selected: launchSelection(cfg, args),
      environment: environmentOfStart(cfg, args, projectInfo),
      project: resolved(projectInfo?.configFile),
      portal: portalId,
      runtime,
      simulation: args.simulation ? { level: args.simulation } : (projectInfo?.simulation ?? null),
      modelDriven: projectInfo?.modelDriven ?? cfg.mirageConfig?.modelDriven ?? { trustedExtensions: false },
      dataverse: settings.dataverse ?? null,
      // Compared by identityMatches: every setting as it acts (secrets and the settings without an identity row hashed).
      settings,
      scope: scope
        ? {
            version: 1,
            configFile: resolved(scope.configFile),
            siteName: scope.siteName,
            catalogueSite: scope.siteName,
          }
        : null,
      stateFile: resolved(stateFile),
      preset: startup.preset,
      presetMode: startup.presetMode,
      presetConfiguration: startup.presetConfiguration,
      allowLiveWrites: args['allow-live-writes'] === true,
      // Explicit layer order affects imported metadata; it is part of the reusable runtime identity.
      solutionRoots: [...solutionRoots],
      solutionOrder: projectInfo?.solutionOrder ?? solutionOrderOf(cfg),
      requestedPort: String(args.port ?? DEFAULT_PORT),
      nodeHeapMb: nodeHeapOption(args['node-heap']) ?? null,
      render: renderSettings(cfg.mirageConfig?.render),
      personaContexts: cfg.mirageConfig?.personaContexts ?? { maxInstances: 4 },
      identityProvider: cfg.mirageConfig?.identityProvider ?? {},
      platform:
        withoutEvidence(cfg.mirageConfig?.platform) ??
        projectInfo?.portals.find((item) => item.id === portalId)?.platform ??
        projectInfo?.platform ??
        null,
      deploymentProfiles:
        cfg.mirageConfig?.deploymentProfiles && samePath(cfg.mirageConfig.project, projectInfo?.configFile)
          ? cfg.mirageConfig.deploymentProfiles
          : (projectInfo?.portals.find((item) => item.id === portalId)?.deploymentProfiles ??
            cfg.mirageConfig?.deploymentProfiles ??
            null),
      // The switch of a startup profile is part of that profile's own identity.
      corrections: options.corrections
        ? { files: options.corrections.files, apply: options.corrections.apply ?? null }
        : null,
    },
    solutionRoots,
  };
}

// A Windows path names the same file in any letter case (`c:\` from an editor, a folder typed in lower case), so the
// recorded and the asked drive paths are compared without it.
const spelled = (value) =>
  JSON.stringify(value, (_key, item) =>
    typeof item === 'string' && /^[a-z]:[\\/]/i.test(item) ? item.toLowerCase() : item,
  );

/** A record without the settings of its runtime does not say what runs there, so it matches no start. */
const settingsMatch = (left, right) =>
  Boolean(left.settings && right.settings) && spelled(left.settings) === spelled(right.settings);

/** Another website of a shared organization can have another default. A start that names no environment asks for none. */
function environmentsMatch(left, right) {
  const [one, other] = [left.environment?.name, right.environment?.name];
  return !one || !other || one === other || left.scope?.siteName !== right.scope?.siteName;
}

function sameLaunchSite(left, right) {
  // The group hash covers every source, profile, port and origin. Keep the catalogue and all the
  // organization-wide comparisons, including the selected site's base preset and source binding.
  if (left.settings?.groupStartupProfile && right.settings?.groupStartupProfile)
    return Boolean(
      left.scope?.configFile &&
      samePath(left.scope.configFile, right.scope?.configFile) &&
      left.scope.version === right.scope.version &&
      left.organization?.portals.includes(right.scope.siteName) &&
      right.organization?.portals.includes(left.scope.siteName) &&
      left.settings.groupStartupProfile === right.settings.groupStartupProfile,
    );
  return (
    (left.sourceDir || right.sourceDir ? samePath(left.sourceDir, right.sourceDir) : true) &&
    spelled(left.scope ?? null) === spelled(right.scope ?? null)
  );
}

function identityMatches(left, right) {
  return Boolean(
    left &&
    right &&
    sameLaunchSite(left, right) &&
    environmentsMatch(left, right) &&
    (left.sourceBinding ?? null) === (right.sourceBinding ?? null) &&
    JSON.stringify(left.organization) === JSON.stringify(right.organization) &&
    samePath(left.stateFile, right.stateFile) &&
    (left.project ?? null) === (right.project ?? null) &&
    (left.portal ?? null) === (right.portal ?? null) &&
    settingsMatch(left, right) &&
    (left.preset ?? null) === (right.preset ?? null) &&
    (left.presetConfiguration ?? 'data-only') === (right.presetConfiguration ?? 'data-only') &&
    (left.presetMode ?? 'always') === (right.presetMode ?? 'always') &&
    Boolean(left.allowLiveWrites) === Boolean(right.allowLiveWrites) &&
    left.solutionOrder === right.solutionOrder &&
    spelled(left.solutionRoots ?? []) === spelled(right.solutionRoots ?? []) &&
    String(left.requestedPort ?? '') === String(right.requestedPort ?? '') &&
    (left.nodeHeapMb ?? null) === (right.nodeHeapMb ?? null),
  );
}

// ---- start
const STARTUP_INTERRUPTED = 'Mirage startup was interrupted; the starting process was stopped.';

export async function start(
  cfg,
  args,
  {
    paths = miragePaths(cfg, args),
    command = 'mirage start',
    // The runtime ends with this command, however it ends (`mirage dev`); one of `mirage start` outlives it.
    attached = false,
    spawnRuntime = spawn,
    identityOf = recordedIdentity,
    sleep = (ms, options) => delay(ms, undefined, options),
    now = Date.now,
    alive = isAlive,
    kill = process.kill,
    openChannel = openStartChannel,
    portAvailable: available = portAvailable,
    portRefusal = askWindowsRefusal,
    // The host this start records its runtime on (lockHost); another host's records are foreign to it.
    hostName = lockHost(),
  } = {},
) {
  let interrupted = false,
    child,
    cleanup;
  const controller = new AbortController();
  const interrupt = () => {
    interrupted = true;
    controller.abort(new Error(STARTUP_INTERRUPTED));
    if (child?.exitCode === null && !child.killed) {
      try {
        child.kill('SIGTERM');
      } catch {
        /* already exited */
      }
    }
  };
  const releaseSignals = onShutdownSignals(interrupt);
  const check = () => {
    if (interrupted) throw new Error(STARTUP_INTERRUPTED);
  };
  try {
    return await startRuntime(cfg, args, paths, {
      command,
      attached,
      spawnRuntime,
      identityOf,
      // The launcher names the identity of the runtime it starts (a start token) where reading it from the operating
      // system is expensive. A caller that injects its own reader is asked for the identity instead.
      startIdentity: identityOf === recordedIdentity ? newStartIdentity() : null,
      sleep,
      now,
      alive,
      kill,
      openChannel,
      available,
      portRefusal,
      hostName,
      ownershipFile: paths.ownershipFile,
      check,
      signal: controller.signal,
      cancelled: () => interrupted,
      child: (value) => {
        child = value;
      },
      cleanup: (value) => {
        cleanup = value;
      },
    });
  } catch (error) {
    // The direct child handle is ours even if its OS start identity could not
    // yet be read. Do not leave a detached importer after early cancellation.
    if (child?.exitCode === null && !child.killed) {
      try {
        child.kill('SIGTERM');
      } catch {
        /* already exited */
      }
    }
    await cleanup?.();
    if (interrupted) throw Object.assign(new Error(STARTUP_INTERRUPTED), { writesFiles: error.writesFiles });
    throw error;
  } finally {
    releaseSignals();
  }
}

/* NOSONAR */ async function startRuntime(cfg, args, paths, startup) {
  // The preStart commands are not part of the start-up that the time limits bound.
  const started = startup.now() - (args.startup?.elapsedMs ?? 0) + (args.preStartMs ?? 0);
  const label = startLabel(cfg, args);
  args.startup?.phase('source discovery', label);
  const port = String(runtimePort(args.port));
  const timeout = args['startup-timeout'] === undefined ? STARTUP_TIMEOUT_DEFAULT : Number(args['startup-timeout']);
  if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 600_000)
    throw new Error(
      '--startup-timeout must be an integer from 1000 to 600000 milliseconds: the longest start-up silence allowed',
    );
  let projectInfo = null;
  if (args.project) {
    projectInfo = await loadProject(args.project);
    validateProjectLaunchArguments(projectInfo, args);
  } else {
    assertSolutionRoots(
      (args['solution-root'] ?? []).map((root) => path.resolve(root)),
      {
        label: 'Mirage Solution root',
        remedy:
          '. Restore that checkout, pass --solution-root explicitly, or set "solutionRoots: []" for this site in paqvilo.config.local.yml to use sibling discovery.',
      },
    );
    // Catalogue and command-line roots: the dependency order, then the listed one, applies unless the site
    // sets mirage.solutionOrder: explicit (the Mirage keeps the order it is given).
    if (args['solution-root']?.length > 1 && solutionOrderOf(cfg) !== 'explicit')
      args = {
        ...args,
        'solution-root': await derivedSolutionOrder(args['solution-root'], {
          cacheFile: path.join(paths.discoveryRoot, 'cache/solution-discovery.json'),
        }),
      };
  }
  const { identity, solutionRoots } = await launchIdentity(cfg, { ...args, port }, projectInfo);
  const launch = { ...identity, solutionRoots };
  startup.check();
  args.startup?.phase('existing runtime and ownership', label);
  // A killed runtime or dev command leaves its services running, on ports and files this start may need.
  await endLeftoverServices(paths, args.startup);
  startup.check();
  const owned = await ownedSessions(paths);
  // Another host's runtime is never reused: this host cannot reach or judge its process.
  startup.isForeign = await foreignJudge(owned, {
    hostName: startup.hostName,
    alive: startup.alive,
    identityOf: startup.identityOf,
    signal: startup.signal,
  });
  const local = owned.filter((item) => !startup.isForeign(item));
  // Listing local records is cheap. Probe only runtimes eligible for this
  // launch; unrelated listeners can each consume the full probe timeout.
  const candidates = (
    await discoveries(paths, {
      probe: false,
      signal: startup.signal,
      alive: startup.alive,
      hostName: startup.hostName,
      isForeign: startup.isForeign,
    })
  ).filter((session) => isReusableRuntimeCandidate(session, local, identity));
  startup.check();
  let existing;
  for (const session of candidates) {
    const owner = local.find(
      (item) =>
        item.pid === session.pid &&
        samePath(item.discovery, session.discovery) &&
        item.processIdentity &&
        identityMatches(item.identity, identity),
    );
    const currentIdentity =
      owner && (await startup.identityOf(session.pid, { signal: startup.signal, recorded: owner.processIdentity }));
    startup.check();
    if (owner && currentIdentity === owner.processIdentity) {
      const runtime = await ownedRuntime(session, owner, { started, timeout, startup });
      if (runtime) {
        existing = { ...session, log: owner.log, ready: true, runtime, processIdentity: owner.processIdentity };
        break;
      }
    }
  }
  if (existing) {
    // The running process read its packs when it started, so it cannot answer a refresh with their current content.
    if (args['refresh-dataset']?.length || args['refresh-rules'])
      throw new Error(
        `Mirage already runs at ${existing.url}. Stop it with paqvilo mirage stop, then start it again with --refresh-dataset or --refresh-rules.`,
      );
    // A live owner cannot make a missing or incompatible explicit replacement valid.
    if (cfg.mirageConfig?.selectedPluginRoot) {
      const { validateSelectedPluginBuilds } = await import('../../mirage/lib/solution-metadata.mjs');
      await validateSelectedPluginBuilds(solutionRoots, cfg.mirageConfig.pluginAssemblyBuilds, {
        order: identity.solutionOrder,
        root: cfg.mirageConfig.selectedPluginRoot,
      });
    }
    const { processIdentity, running: recorded, ...reused } = existing; // NOSONAR: runtime.running is the answer
    const result = {
      ...reused,
      ...(existing.runtime && !existing.runtime.simulation && identity.simulation
        ? { runtime: { ...existing.runtime, simulation: identity.simulation } }
        : {}),
      owned: true,
      started: false,
      launch,
      writesFiles: [],
    };
    // What a development session checks the reused process against; not part of the printed result.
    Object.defineProperty(result, 'processIdentity', { value: processIdentity, enumerable: false });
    return result;
  }
  await refuseStateFileOwner(owned, identity, startup);
  if (startup.now() >= started + timeout) throw preparationTooLong(startup.now() - started, timeout);
  if (port !== '0' && !(await startup.available(Number(port)))) {
    const refused = await startup.portRefusal(Number(port));
    if (refused) throw new Error(`${refused} Pass --port 0 (any free port) or another --port.`);
    throw new Error(
      `Port ${port} is already in use by another process or Mirage session with different settings. Pass --port 0 (any free port) or another --port, or stop that session first. paqvilo mirage whoami --url http://127.0.0.1:${port} shows whether a Mirage uses it.`,
    );
  }
  const { cli, values } = cliArgs(cfg, 'serve', { ...args, port, state: identity.stateFile }, projectInfo);
  // On the command line, so the operating system can show which process was started with it.
  if (startup.startIdentity) values.push(START_TOKEN_OPTION, startTokenOf(startup.startIdentity));
  let child, exited;
  args.startup?.phase('process launch', identity.runtime?.kind ?? 'power-pages');
  await pruneStartupLogs(paths, await ownedSessions(paths));
  await createStateFolder(paths.logRoot);
  const log = path.join(paths.logRoot, `startup-${Date.now()}-${Math.random().toString(16).slice(2)}.log`); // NOSONAR: pseudo-random value for simulation, not a secret
  const logHandle = await fs.open(log, 'a');
  // The runtime announces its start-up progress and its readiness to this command here (lense/start-channel.mjs).
  let channel;
  try {
    startup.check();
    channel = await startup.openChannel();
    // The /_setup/ page this child mounts names the command and catalogue site that started it (lense/setup/server.mjs).
    const setupRuntime = JSON.stringify({
      command: startup.command,
      portals: args.portals,
      ...(identity.environment.name
        ? { env: identity.environment.name, implicitEnv: identity.environment.implicit || undefined }
        : {}),
      ...(cfg.site?.sourceProfiles
        ? {
            env: cfg.envName,
            sourceProfile: cfg.sourceSelection?.name,
            sourceBinding: identity.sourceBinding,
            implicitSite: !args.site,
            customOrigin: Boolean(cfg.customOrigin),
            sourceOrigin: cfg.customOrigin ? cfg.origin : undefined,
            explicitRepo: args.repo && path.resolve(args.repo),
            explicitSource: args.source && path.resolve(args.source),
          }
        : {}),
      ...(args['source-profile'] ? { explicitSourceProfile: args['source-profile'] } : {}),
      ...(cfg.configFile && !startsWithoutSite(cfg, args) ? { site: cfg.catalogueSite ?? cfg.siteName } : {}),
    });
    assertProcessFolder(cfg.configDir ?? process.cwd());
    // On the command line, where it wins over NODE_OPTIONS.
    const heap = identity.nodeHeapMb ? [`--max-old-space-size=${identity.nodeHeapMb}`] : [];
    child = startup.spawnRuntime(process.execPath, [...heap, cli, ...values], {
      cwd: cfg.configDir ?? process.cwd(),
      detached: true,
      stdio: ['ignore', logHandle.fd, logHandle.fd],
      windowsHide: true,
      env: {
        ...process.env,
        MIRAGE_SETUP_RUNTIME: setupRuntime,
        [START_CHANNEL_ENV]: channel.address,
        [START_FOLDER_ENV]: process.cwd(),
        ...(startup.attached ? ownedRuntimeEnvironment(channel.address) : {}),
      },
    });
    // The exit of the runtime's process, as the event of this child; a handle that already shows its exit has it.
    exited = new Promise((resolve) => {
      if (child.exitCode != null || child.signalCode != null)
        resolve({ code: child.exitCode ?? null, signal: child.signalCode ?? null });
      else child.once?.('exit', (code, signal) => resolve({ code, signal }));
    });
    startup.child(child);
  } catch (error) {
    await logHandle.close();
    await channel?.close().catch(() => {});
    throw new Error(`Could not start Mirage: ${error.message}. Startup log: ${log}`, { cause: error });
  }
  await logHandle.close();
  child.unref();
  const discovery = path.join(paths.discoveryRoot, `session-${child.pid}.json`);
  // A later start can inherit the PID before this child's exit or readiness announcement is handled.
  let childIdentity;
  const localPid = (item) => item.pid === child.pid && !startup.isForeign(item);
  const childRecord = (item) => localPid(item) && item.processIdentity === childIdentity;
  // Only the stale records seen before launch can be displaced by the first publication.
  const previous = new Set(local.filter(localPid).map(recordKey));
  const newOwner = (item) => localPid(item) && !previous.has(recordKey(item));
  // Removes the child's discovery file, unless another host's runtime with this PID number wrote that file.
  const removeOwnDiscovery = async () => {
    try {
      if (foreignRecord(JSON.parse(await fs.readFile(discovery, 'utf8')), startup.hostName)) return;
    } catch {
      /* missing or incomplete: the child's own, or nothing */
    }
    await fs.rm(discovery, { force: true }).catch(() => {});
  };
  let registered = false;
  startup.cleanup(async () => {
    await channel.close().catch(() => {});
    // A cancelled start may never have published its placeholder. It can still have a discovery file.
    if (!registered) {
      const entries = await ownedSessions(paths).catch(() => null);
      if (entries && !entries.some(newOwner)) await removeOwnDiscovery();
      return;
    }
    // Check and remove both under the ownership lock. A contended lock must not hold a cancelled command open.
    await updateOwnedSessions(
      paths,
      async (sessions) => {
        const kept = sessions.filter((item) => !childRecord(item));
        if (kept.length < sessions.length && !kept.some(localPid)) await removeOwnDiscovery();
        return kept;
      },
      { signal: AbortSignal.timeout(1000) },
    ).catch(() => {});
  });
  args.startup?.phase('process ownership', label);
  childIdentity =
    startup.startIdentity ?? (await startup.identityOf(child.pid, { signal: startup.signal, recorded: null }));
  startup.check();
  if (!childIdentity) {
    const error = !startup.alive(child.pid)
      ? await exitedBeforeReady(log, paths.logRoot)
      : new Error(
          `Could not verify the starting Mirage process ownership; the child was stopped. See startup log: ${log}`,
        );
    error.writesFiles = [log];
    throw error;
  }
  const identities = await rivalIdentities(paths, { childPid: child.pid, identity, startup });
  // Recorded before readiness, so `mirage stop` can end a process that hangs while importing.
  await updateOwnedSessions(
    paths,
    (sessions) => {
      if (sessions.some(newOwner)) throw new Error('Mirage process ownership changed before startup completed.');
      return [
        ...otherSessionsForStart(sessions, identity, child.pid, {
          alive: startup.alive,
          identities,
          isForeign: startup.isForeign,
          ownershipFile: paths.ownershipFile,
        }),
        {
          pid: child.pid,
          processIdentity: childIdentity,
          host: startup.hostName,
          sourceDir: identity.sourceDir,
          project: identity.project,
          portal: identity.portal,
          discovery,
          url: null,
          stateFile: identity.stateFile,
          identity,
          setupLaunchFlags: setupLaunchFlags(args),
          log,
          ready: false,
          startedAt: new Date().toISOString(),
        },
      ];
    },
    { signal: startup.signal },
  );
  registered = true;
  startup.check();
  const abandon = async () => {
    startup.check();
    // This command holds the runtime as its own child: while that handle shows no exit, a signal through it reaches
    // the runtime and nothing else. A PID would have to be shown to still be the runtime's first (an identity read,
    // which a start token's pipe alone does not prove), so a PID is signalled only for a caller that supplies `kill`.
    if (startup.kill === process.kill && typeof child.kill === 'function') {
      if (child.exitCode == null && child.signalCode == null) {
        try {
          child.kill('SIGTERM');
        } catch {
          /* already exited */
        }
      }
    } else if (
      childIdentity &&
      startup.alive(child.pid) &&
      (await startup.identityOf(child.pid, { signal: startup.signal, recorded: childIdentity })) === childIdentity
    ) {
      try {
        startup.kill(child.pid, 'SIGTERM');
      } catch {
        /* already exited */
      }
    }
  };
  const capAt = started + STARTUP_ABSOLUTE_CAP;
  args.startup?.phase('import, state restore and presets', identity.runtime?.kind ?? 'power-pages');
  /**
   * The session of the runtime once it has published its discovery record and answers its status; null until then.
   * `limit` bounds the status question in milliseconds.
   */
  const readySession = async (limit) => {
    let record;
    try {
      record = JSON.parse(await fs.readFile(discovery, 'utf8'));
    } catch {
      startup.check(); /* the runtime has not written its discovery file yet */
      return null;
    }
    // Another host's runtime with this PID number wrote it: this child has not published its record yet.
    if (foreignRecord(record, startup.hostName)) return null;
    const portal = Array.isArray(record.portals)
      ? (record.portals.find((item) => item.id === (identity.portal ?? '')) ?? record.portals[0])
      : null;
    // The machine name stays in the records: a start report does not publish it. What the runtime runs is read from
    // its answer (runtime.running).
    const { portals: ignoredPortals, host: ignoredHost, running: ignoredRunning, ...base } = record; // NOSONAR: binding is excluded from the rest object or is a placeholder
    const facts = portal ? listedPortal(portal) : null;
    const session = { ...base, ...facts, id: portal?.id, discovery, processAlive: true, ready: false, runtime: null };
    if (base.organization) session.portals = record.portals.map(listedPortal);
    session.runtime = await readRuntime(session.url, session.id ?? cfg.siteName, {
      signal: startup.signal,
      timeout: limit,
    });
    startup.check();
    session.ready = Boolean(session.runtime);
    if (!session.ready) return null;
    await updateOwnedSessions(
      paths,
      (sessions) => {
        if (session.pid !== child.pid || !sessions.some(childRecord))
          throw new Error('Mirage process ownership changed before startup completed.');
        return [
          ...sessions.filter((item) => !childRecord(item)),
          {
            pid: session.pid,
            processIdentity: childIdentity,
            host: startup.hostName,
            sourceDir: session.sourceDir,
            ...(base.organization ? { portals: record.portals } : {}),
            project: identity.project,
            portal: session.id ?? identity.portal,
            discovery,
            url: session.url,
            appsUrl: session.appsUrl,
            stateFile: session.stateFile,
            identity,
            setupLaunchFlags: setupLaunchFlags(args),
            log,
            ready: true,
            startedAt: new Date(started).toISOString(),
          },
        ];
      },
      { signal: startup.signal },
    );
    startup.check();
    await channel.close({ keepConnections: startup.attached }).catch(() => {});
    // A note only: a folder that cannot take it still has the runtime recorded in its own ownership folder.
    await rememberRecordFolder(paths).catch(() => {});
    const result = {
      ...session,
      // The simulation level the runtime was started with, on every start path, when the runtime does not report one.
      ...(session.runtime && !session.runtime.simulation && identity.simulation
        ? { runtime: { ...session.runtime, simulation: identity.simulation } }
        : {}),
      owned: true,
      started: true,
      log,
      launch,
      writesFiles: [identity.stateFile, discovery, log, paths.ownershipFile].filter(
        (file) => file && fsSync.existsSync(file),
      ),
    };
    Object.defineProperties(result, {
      exited: { value: exited },
      processIdentity: { value: childIdentity },
    });
    return result;
  };
  // The start waits for what happens next, never for an interval: an announcement of the runtime (a phase, that its
  // event loop turns, that it is ready), the exit of its process, the caller's interrupt, or the end of the start-up
  // silence bound, which every announcement moves.
  let lastProgress = startup.now();
  const silenceEnd = () => Math.min(lastProgress + timeout, capAt);
  const runtimeExit = exited.then(() => ({ exit: true }));
  try {
    while (!startup.cancelled()) {
      const bound = silenceEnd() - startup.now();
      if (bound <= 0) {
        // An announcement can be lost (its channel is best effort); the record it would have announced is not.
        const late = await readySession();
        if (late) return late;
        break;
      }
      const waiting = new AbortController();
      const silent = () => ({ silent: true });
      const event = await Promise.race([
        channel.next(),
        runtimeExit,
        Promise.resolve(startup.sleep(bound, { signal: AbortSignal.any([startup.signal, waiting.signal]) })).then(
          silent,
          silent,
        ),
      ]);
      waiting.abort();
      startup.check();
      if (event.exit) {
        await abandon();
        throw await exitedBeforeReady(log, paths.logRoot);
      }
      if (!event.phase) continue;
      lastProgress = startup.now();
      if (event.phase === RUNTIME_READY) {
        // The CLI reports a fractional elapsed time; a fetch deadline is whole milliseconds.
        const session = await readySession(Math.max(1, Math.ceil(silenceEnd() - lastProgress)));
        if (session) return session;
      } else if (event.phase !== RUNTIME_ALIVE)
        args.startup?.phase(event.phase.replaceAll('-', ' '), `${label}; ${event.elapsedMs}ms runtime elapsed`);
    }
    await abandon();
    startup.check();
    const portMessage = port === '0' ? '' : ' on port ' + port;
    if (startup.now() >= capAt)
      throw new Error(
        `Mirage did not become ready within the ${STARTUP_ABSOLUTE_CAP} ms start-up cap${portMessage}. See startup log: ${log}`,
      );
    throw new Error(
      `Mirage reported no start-up progress for ${startup.now() - lastProgress} ms${portMessage} (--startup-timeout ${timeout} ms, or mirage.startupTimeout). See startup log: ${log}`,
    );
  } catch (error) {
    error.writesFiles = [log, paths.ownershipFile].filter((file) => fsSync.existsSync(file));
    throw error;
  }
}

/** The failure of a start whose own work, before it starts or asks a runtime, took the time the limit allows. */
const preparationTooLong = (elapsed, timeout) =>
  new Error(
    `Source discovery and ownership checks took ${Math.round(elapsed)} ms, longer than the start-up limit allows (--startup-timeout ${timeout} ms, or mirage.startupTimeout); no runtime was started. Raise the limit.`,
  );

const STATE_FOLDER_BLOCKED = new Set(['ENOTDIR', 'EEXIST']);
const STATE_FOLDER_READ_ONLY = new Set(['EACCES', 'EPERM', 'EROFS']);

/** The nearest existing path at or above `folder`: what blocks, or would hold, the folder that could not be made. */
function nearestExisting(folder) {
  for (let current = path.resolve(folder); ; current = path.dirname(current)) {
    let stats = null;
    try {
      stats = fsSync.statSync(current, { throwIfNoEntry: false }) ?? null;
    } catch {
      /* below a file, or unreadable: look further up */
    }
    if (stats || path.dirname(current) === current) return { path: current, stats };
  }
}

/**
 * Creates a folder of the local state (.paqvilo). A file in its place, or a place that cannot be written, is reported
 * with the folder, the cause and the next step; any other failure is passed on unchanged.
 */
export async function createStateFolder(folder, { mkdir = fs.mkdir } = {}) {
  try {
    await mkdir(folder, { recursive: true });
  } catch (error) {
    const blocked = STATE_FOLDER_BLOCKED.has(error?.code);
    if (!blocked && !STATE_FOLDER_READ_ONLY.has(error?.code)) throw error;
    const existing = nearestExisting(folder);
    const at = existing.stats ? existing.path : (error.path ?? folder);
    const reason = blocked
      ? `${at} exists but is not a folder (${error.code}). Remove or rename it`
      : `${at} is not writable (${error.code}). Allow writing there`;
    throw Object.assign(
      new Error(
        `Cannot create the local state folder ${folder}: ${reason}, or run from a project folder you can write to.`,
        { cause: error },
      ),
      { code: error.code },
    );
  }
}

const HEAP_EXHAUSTED = /heap out of memory|Reached heap limit/;
const HEAP_ADVICE =
  'It ran out of heap memory: raise the limit with --node-heap <MB> or mirage.nodeHeapMb (without them NODE_OPTIONS=--max-old-space-size=<MB> applies).';

async function exitedBeforeReady(log, logRoot) {
  const output = await readLocalFile(log, { root: logRoot, encoding: 'utf8' }).catch(() => '');
  // The runtime's start-up progress records stay in the log for progress consumers; the message keeps what it said.
  const said = output
    .split(/\r?\n/)
    .filter((line) => !runtimeStartupEvent(line.trim()))
    .join('\n')
    .trim();
  // A heap limit ends Node with a native stack that says nothing the advice does not; the log keeps it.
  const exhausted = HEAP_EXHAUSTED.test(output);
  const details = said && !exhausted ? '\n' + said.slice(-3000) : '';
  const heap = exhausted ? ` ${HEAP_ADVICE}` : '';
  return new Error(`Mirage exited before it became ready.${heap} See startup log: ${log}${details}`);
}

/**
 * The status of a runtime this toolkit started with the same settings. While its process lives with the recorded
 * identity it is this launch's runtime, however late it answers: the probe is repeated within the start-up silence
 * bound, and a runtime still silent then refuses the start instead of a second runtime sharing its state file.
 * Null once the process has exited, so the caller launches a new one.
 */
async function ownedRuntime(session, owner, { started, timeout, startup }) {
  // No time is left to ask: that is no answer of the runtime.
  if (startup.now() >= started + timeout) throw preparationTooLong(startup.now() - started, timeout);
  for (;;) {
    // The CLI reports a fractional elapsed time; a fetch deadline is whole milliseconds.
    const remaining = Math.ceil(started + timeout - startup.now());
    const runtime =
      remaining > 0
        ? await readRuntime(session.url, session.id ?? null, { signal: startup.signal, timeout: remaining })
        : null;
    startup.check();
    if (runtime) return runtime;
    if (
      !startup.alive(session.pid) ||
      (await startup.identityOf(session.pid, { signal: startup.signal, recorded: owner.processIdentity })) !==
        owner.processIdentity
    )
      return null;
    startup.check();
    if (startup.now() >= started + timeout) {
      const stop = mirageStopCommand(recordedStopArguments(owner), { cli: TOOLKIT_CLI });
      throw new Error(
        `Mirage pid ${session.pid} runs with these settings but its status at ${session.url} did not answer within ${timeout} ms (--startup-timeout); wait for it or stop it with ${stop}.`,
      );
    }
    await startup.sleep(150, { signal: startup.signal });
  }
}

function validateProjectLaunchArguments(projectInfo, args) {
  if (args['solution-root']?.length) throw new Error('--solution-root is supplied by the project configuration.');
  if (args.portal && !projectInfo.portals.some((item) => item.id === args.portal))
    throw unknownPortal(projectInfo, args.portal);
}

function isReusableRuntimeCandidate(session, owned, identity) {
  if (!session.processAlive) return false;
  if (identity.organization && session.id !== identity.scope?.siteName) return false;
  if (identity.sourceDir ? !samePath(session.sourceDir, identity.sourceDir) : Boolean(session.sourceDir)) return false;
  return owned.some(
    (item) =>
      item.pid === session.pid &&
      samePath(item.discovery, session.discovery) &&
      identityMatches(item.identity, identity),
  );
}

function sharesStateFile(entry, stateFile) {
  return samePath(entry.stateFile ?? entry.identity?.stateFile, stateFile);
}

/** The stop arguments of a recorded runtime: what it was started for, its kind and state file and, once it listens, its port. */
function recordedStopArguments(entry, { runtime = { kind: 'power-pages' }, stateFile = null } = {}) {
  const { scope } = entry.identity ?? {};
  const port = listenerPort(entry.url);
  return [
    ...(scope ? ['--config', scope.configFile, '--site', scope.catalogueSite ?? scope.siteName] : []),
    ...(entry.project ? ['--project', entry.project] : []),
    ...(entry.project && entry.portal ? ['--portal', entry.portal] : []),
    '--runtime',
    entry.identity?.runtime?.kind ?? runtime.kind,
    '--state',
    entry.identity?.stateFile ?? entry.stateFile ?? stateFile,
    ...(port ? ['--port', port] : []),
  ];
}

function stateFileConflict(entry, identity) {
  const stop = mirageStopCommand(recordedStopArguments(entry, identity), { cli: TOOLKIT_CLI });
  // The same settings: a start that is still running, or one made at the same moment, recorded this runtime.
  if (identityMatches(entry.identity, identity))
    return new Error(
      `Mirage pid ${entry.pid} is already starting (or running) for state file ${identity.stateFile} with the same settings; wait until it is ready and run the command again to reuse it, or stop it with ${stop}.`,
    );
  if (!entry.identity?.settings)
    return new Error(
      `Mirage pid ${entry.pid} uses state file ${identity.stateFile}, and its record does not say with which settings it runs; it cannot be reused. Stop it with ${stop}, then start again.`,
    );
  return new Error(
    `Mirage pid ${entry.pid} already uses state file ${identity.stateFile} with different settings; stop it with ${stop} or pass --state <other file>.`,
  );
}

/** A runtime recorded on another host on this state file: this host can neither judge nor stop its process. */
function foreignStateFileOwner(entry, identity, ownershipFile) {
  return new Error(
    `Mirage pid ${entry.pid} on ${entry.host} is recorded for state file ${identity.stateFile}; this host cannot see or stop that process. Stop it on ${entry.host} (which also clears its record) or pass --state <other file>. If it no longer runs on ${entry.host} (the host was renamed or removed), delete its entry from ${ownershipFile}.`,
  );
}

/**
 * A live runtime with a verified start identity owns this state file with other settings: its saves would be
 * overwritten. A runtime recorded on another host on this state file refuses any start here.
 */
async function refuseStateFileOwner(
  owned,
  identity,
  { signal, identityOf, alive = isAlive, isForeign, ownershipFile },
) {
  for (const entry of owned) {
    if (isForeign(entry)) {
      if (sharesStateFile(entry, identity.stateFile)) throw foreignStateFileOwner(entry, identity, ownershipFile);
      continue;
    }
    if (!entry.processIdentity || !alive(entry.pid) || !sharesStateFile(entry, identity.stateFile)) continue;
    if (identityMatches(entry.identity, identity)) continue;
    if ((await identityOf(entry.pid, { signal, recorded: entry.processIdentity })) === entry.processIdentity)
      throw stateFileConflict(entry, identity);
  }
}

/**
 * Identities of the live records on this state file, read before the ownership lock: a read of the operating system
 * can take far longer than a read-modify-write, and other commands would wait on the lock meanwhile.
 */
async function rivalIdentities(paths, { childPid, identity, startup }) {
  const identities = new Map();
  for (const item of await ownedSessions(paths)) {
    if (startup.isForeign(item)) continue;
    if (item.pid === childPid || !item.processIdentity || !startup.alive(item.pid)) continue;
    if (sharesStateFile(item, identity.stateFile))
      identities.set(item.pid, {
        recorded: item.processIdentity,
        current: await startup.identityOf(item.pid, { signal: startup.signal, recorded: item.processIdentity }),
      });
  }
  return identities;
}

/**
 * Runs under the ownership lock, where a concurrent start's record is visible: a live rival on this state file
 * refuses the start, whose child the caller then stops. A record whose process has exited, or whose PID no longer
 * carries its start identity, belongs to an exited runtime, so it is dropped instead. A record of a live process whose
 * identity cannot be read is kept. Another
 * host's record is always kept, and refuses the start when it is on this state file.
 * The identities come from `identities`, read before the lock, so this stays synchronous.
 */
function otherSessionsForStart(
  sessions,
  identity,
  startedPid,
  { alive = isAlive, identities = new Map(), isForeign, ownershipFile } = {},
) {
  const kept = [];
  for (const item of sessions) {
    if (isForeign(item)) {
      if (sharesStateFile(item, identity.stateFile)) throw foreignStateFileOwner(item, identity, ownershipFile);
      kept.push(item);
      continue;
    }
    if (item.pid === startedPid) continue;
    // A local record whose process has exited owns nothing any more. Without this, runtimes that were killed leave
    // one record each until the next `mirage stop`.
    if (!alive(item.pid)) continue;
    const state = rivalState(item, identity, { alive, identities });
    if (state === 'rival') throw stateFileConflict(item, identity);
    if (state !== 'stale') kept.push(item);
  }
  return kept;
}

/**
 * 'rival': a live runtime still has this record's start identity. 'stale': its PID now belongs to another process.
 * 'other': not a live record on this state file, or its current identity is unread. A record that was not read
 * before the lock, or that replaced the record read for its PID, was written by a start still running, so its
 * recorded identity stands as the current one.
 */
function rivalState(item, identity, { alive, identities }) {
  if (!item.processIdentity || !alive(item.pid) || !sharesStateFile(item, identity.stateFile)) return 'other';
  const read = identities.get(item.pid);
  const current = read?.recorded === item.processIdentity ? read.current : item.processIdentity;
  if (current == null) return 'other';
  return current === item.processIdentity ? 'rival' : 'stale';
}

// ---- init
const yamlPath = (from, target) => {
  const relative = path.relative(from, target);
  // Another drive, the folder itself or a distant folder keeps the absolute path.
  const distant = relative.split(/[\\/]/).filter((part) => part === '..').length > 4;
  return (!relative || path.isAbsolute(relative) || distant ? target : relative).replaceAll('\\', '/');
};
const projectId = (value, used) => {
  let id =
    String(value)
      .replace(/[^a-z0-9._-]+/gi, '-')
      .replace(/^[^a-z0-9]+/i, '') || 'solution';
  const base = id;
  for (let n = 2; used.has(id.toLowerCase()); n++) id = `${base}-${n}`; // NOSONAR: loop variable is advanced in the body on purpose
  used.add(id.toLowerCase());
  return id;
};

async function matchingPacks(cfg, dataPacks) {
  let registry;
  try {
    registry = await import('../../mirage/lib/preset-registry.mjs');
  } catch (error) {
    return {
      checked: false,
      reason:
        error.code === 'ERR_MODULE_NOT_FOUND'
          ? 'The Mirage preset registry is not available.'
          : error.message.split('\n')[0],
    };
  }
  if (typeof registry.discoverPacks !== 'function')
    return { checked: false, reason: 'The Mirage preset registry has no discoverPacks().' };
  try {
    const { importPortal } = await import('../../mirage/lib/importer.mjs');
    const portal = await importPortal(cfg.sourceDir);
    const packs = await registry.discoverPacks({
      portal,
      explicit: dataPacks.map(({ id, module }) => (id ? { id, module } : { module })),
    });
    return {
      checked: true,
      matching: packs.map((pack) => ({ id: pack.id, name: pack.name, description: pack.description })),
    };
  } catch (error) {
    return { checked: false, reason: error.message.split('\n')[0] };
  }
}

/** Writes a Mirage project file for the selected catalogue site and validates it by loading it. */
/* NOSONAR */ export async function initProject(cfg, args = {}) {
  const configured = cfg.mirageConfig ?? { solutionRoots: [], dataPacks: [] };
  // A standalone site is configured completely by its catalogue mapping; a project file only describes portals.
  if (cfg.runtime?.kind && cfg.runtime.kind !== 'power-pages' && !cfg.sourceDir)
    return {
      action: 'init',
      site: cfg.siteName,
      writesFiles: [],
      skipped: catalogueOwnedState(cfg)
        ? `Site "${cfg.siteName}" is a ${cfg.runtime.kind} Mirage site; its catalogue settings configure it and no project file is written.`
        : `This ${cfg.runtime.kind} Mirage runtime uses the selected command-line or project settings; no portal project file is written.`,
      next: mirageCommandHint(
        [['mirage', 'dev', ...hintScope(cfg, args), ...standaloneNextArguments(cfg, args)]],
        hintOptions(cfg),
      ),
    };
  const ownProject = path.join(
    path.dirname(miragePaths(cfg, args).discoveryRoot),
    'mirage',
    `${cfg.siteName}.project.yml`,
  );
  const file = path.resolve(args.out ?? configured.project ?? ownProject);
  const previous = await validateInitFile(file, args);
  if (previous) await assertInitReplaces(file, previous, cfg, [configured.project, ownProject]);
  if (!PROJECT_ID.test(cfg.siteName)) throw new Error(`Site "${cfg.siteName}" cannot be used as a Mirage portal ID`);
  // --solution-root replaces the catalogued roots in the written project, as it does for start and dev.
  let listed = args['solution-root']?.length
    ? args['solution-root'].map((root) => path.resolve(root))
    : configured.solutionRoots;
  if (!listed?.length)
    listed = await (await import('../../mirage/lib/solution-roots.mjs')).discoverSolutionRoots(cfg.sourceDir);
  assertSolutionRoots(listed, { label: 'Configured Solution root' });
  // The project records the order its solutions are layered in: the dependency order (written
  // in that order), or the catalogue's listed order when the site sets solutionOrder: explicit.
  const solutionOrder = solutionOrderOf(cfg);
  const derived = await derivedSolutionOrder(listed, {
    cacheFile: path.join(miragePaths(cfg, args).discoveryRoot, 'cache/solution-discovery.json'),
  });
  const roots = solutionOrder === 'explicit' ? listed : derived;
  const missingPacks = (configured.dataPacks ?? []).filter((pack) => !isFile(pack.module));
  validateInitDataPacks(missingPacks);
  const base = path.dirname(file);
  const notes = [];
  if (solutionOrder === 'explicit' && !sameOrder(listed, derived))
    notes.push(
      `solutionOrder: explicit keeps the listed order ${rootNames(listed)}; the dependency order is ${rootNames(derived)}.`,
    );
  const origin = httpsOrigin(cfg.origin);
  if (!origin) notes.push(`${cfg.origin} is not an HTTPS origin, so the portal has no reference origin.`);
  const references = initReferences(cfg, notes);
  // Platform behaviour observed on the site's environment (mirage.observed), validated as the
  // Mirage validates a project portal's observed block and recorded on the portal entry.
  const observed = configured.observed
    ? (await import('../../mirage/lib/project-config.mjs')).observedConfig(
        configured.observed,
        `sites.${cfg.siteName}.mirage.observed`,
      )
    : null;
  const usedIds = new Set();
  const document = makeInitDocument({
    cfg,
    configured,
    base,
    origin,
    observed,
    roots,
    solutionOrder,
    references,
    usedIds,
  });
  const schemaComment = installedSchemaComment('project', base);
  const header = [
    ...(schemaComment ? [`#${schemaComment}`] : []),
    `# Mirage project for the "${cfg.siteName}" portal, written by paqvilo mirage init (${cfg.siteName} @ ${cfg.envName}).`,
    '# Paths are relative to this file; the first reference is the selected environment. solutionOrder derived layers the',
    '# solutions in their dependency order (written in that order), and independent ones as listed; explicit keeps the',
    '# listed order.',
    '# Source import reads local files only; recording a reference origin does not connect to it.',
    '# Set preset: <id> to apply a data preset at each start; --preset overrides it.',
  ].join('\n');
  await fs.mkdir(base, { recursive: true });
  const text = () =>
    /\.json$/i.test(file) ? `${JSON.stringify(document, null, 2)}\n` : `${header}\n${YAML.stringify(document)}`;
  const loaded = await replaceProjectFile(file, previous, text, (required) => {
    if (required <= document.version) return false;
    document.version = required;
    return true;
  });
  const packs = await matchingPacks(cfg, configured.dataPacks ?? []);
  const catalogued = Boolean(configured.project && samePath(configured.project, file));
  return {
    action: 'init',
    file,
    writesFiles: [file],
    site: cfg.siteName,
    env: cfg.envName,
    version: loaded.version,
    portal: {
      id: cfg.siteName,
      sourceDir: loaded.portals[0].sourceDir,
      origin: loaded.portals[0].origin ?? null,
      observed: loaded.portals[0].observed ?? null,
      ...declaredFacts(loaded.portals[0]),
    },
    solutions: loaded.solutions.map((solution) => ({ id: solution.id, root: solution.root })),
    solutionOrder,
    references: loaded.references,
    dataPacks: document.dataPacks ?? [],
    packs,
    notes,
    catalogued,
    // A project file holds no runtime options: the dev command it prints carries them on, as for a standalone runtime.
    next: mirageCommandHint(
      [['mirage', 'dev', ...hintScope(cfg, args), '--project', file, ...runtimeNextArguments(args)]],
      hintOptions(cfg),
    ),
  };
}

const projectExists = (file) => new Error(`${file} already exists; pass --force to replace it`);

async function assertProjectUnchanged(file, expected) {
  if (!(await bytesOf(file))?.equals(expected))
    throw new Error(`${file} changed during mirage init. Review the file before trying again.`);
}

/** Create exclusively, or replace only the version we read, including on a sharing retry. */
async function writeWhole(file, content, expected) {
  const temporary = `${file}.${randomBytes(12).toString('hex')}.tmp`;
  const handle = await fs.open(temporary, 'wx', expected === null ? 0o666 : 0o600);
  try {
    await handle.writeFile(content).finally(() => handle.close());
    if (expected !== null && process.platform !== 'win32') {
      const existing = await fs.stat(file).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      await keepPermissions(temporary, existing, false);
    }
    await waitOutSharingHold(file, async () => {
      if (expected === null)
        return publishExclusive(temporary, file).catch((error) => {
          throw error.code === 'EEXIST' ? projectExists(file) : error;
        });
      await assertProjectUnchanged(file, expected);
      await fs.rename(temporary, file);
    });
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}

/** The bytes of a file, or null when it does not exist. */
async function bytesOf(file) {
  try {
    return await fs.readFile(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** The project version a load failure requires, or NaN. */
const requiredVersion = ({ message }) =>
  /version/i.test(message) ? Math.max(...(message.match(/\d+/g) ?? []).map(Number)) : Number.NaN;

/**
 * Writes the project file and returns what it loads as. It is loaded under its own name, beside its local file. When it
 * does not load, the file that was there before is put back, or the new file is removed when there was none. A newer
 * loader names the version it requires: `upgrade(version)` takes it over, as the fields written here are shared by all
 * versions, and the file is written once more.
 */
async function replaceProjectFile(file, previous, text, upgrade) {
  let published = Buffer.from(text());
  await writeWhole(file, published, previous);
  let loaded;
  try {
    // Init also matches packs. Load their provider validators within the same rollback boundary.
    const { loadProjectConfig } = await import('../../mirage/lib/project-config.mjs');
    loaded = await loadProjectConfig(file).catch(async (error) => {
      const required = requiredVersion(error);
      if (!Number.isInteger(required) || !upgrade(required)) throw error;
      const updated = Buffer.from(text());
      await writeWhole(file, updated, published);
      published = updated;
      return loadProjectConfig(file);
    });
  } catch (error) {
    if (previous) await writeWhole(file, previous, published);
    else {
      await assertProjectUnchanged(file, published);
      await fs.unlink(file);
    }
    const outcome = previous ? 'did not load, so the earlier file was kept' : 'did not load and was removed';
    throw new Error(`The generated project file ${outcome}: ${error.message}`, { cause: error });
  }
  await assertProjectUnchanged(file, published);
  return loaded;
}

/** The runtime options of an init command line (--state, --port, --preset, --preset-mode), for the dev it prints. */
function runtimeNextArguments(args, keys = ['port', 'preset', 'preset-mode']) {
  const parts = args.state ? ['--state', path.resolve(args.state)] : [];
  for (const key of keys) if (args[key] !== undefined) parts.push('--' + key, String(args[key]));
  return parts;
}

async function validateInitFile(file, args) {
  if (!/\.(?:ya?ml|json)$/i.test(file)) throw new Error('The Mirage project file must end in .yml, .yaml or .json');
  if (isFolder(file)) throw new Error(`${file} is a folder; name a project file`);
  if (args.force) return bytesOf(file);
  if (fsSync.existsSync(file)) throw projectExists(file);
  return null;
}

/** Whether these bytes are a project file with portals, as init writes one; its settings need not be valid. */
function isPortalProject(bytes) {
  try {
    const document = YAML.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
    return Number.isInteger(document?.version) && Array.isArray(document.portals);
  } catch {
    return false;
  }
}

/**
 * --force replaces an earlier project file, never another file that configures the site, nor a file of its sources.
 * What lies at one of `projects`, the places of the site's own project file, can be a project that needs repair.
 */
async function assertInitReplaces(file, previous, { configFile, mirageConfig, sourceDir }, projects) {
  const [{ assertKeepsInputs, assertReportOutput, wouldReplace }, { siteInputFiles }] = await Promise.all([
    import('../../mirage/lib/report-output.mjs'),
    import('../../mirage/lib/site-input-files.mjs'),
  ]);
  const named = await siteInputFiles({ configFile }, mirageConfig);
  await assertKeepsInputs(
    file,
    named.filter((name) => name !== mirageConfig?.project),
  );
  await assertReportOutput(file, { sourceRoots: [sourceDir, ...(mirageConfig?.solutionRoots ?? [])] });
  if (!projects.some((project) => project && samePath(project, file)) && !isPortalProject(previous))
    throw wouldReplace(file, 'a file that is no Mirage project');
}

function validateInitDataPacks(missingPacks) {
  if (missingPacks.length)
    throw new Error(
      `Configured data pack module${missingPacks.length > 1 ? 's do' : ' does'} not exist: ${missingPacks.map((pack) => pack.module).join(', ')}`,
    );
}

function initReferences(cfg, notes) {
  const environments = Object.entries(cfg.site?.environments ?? {});
  const ordered = [
    ...environments.filter(([name]) => name === cfg.envName),
    ...environments.filter(([name]) => name !== cfg.envName),
  ];
  if (cfg.envName === 'custom' && !environments.some(([name]) => name === 'custom'))
    ordered.unshift(['custom', { url: cfg.origin }]);
  const references = [];
  const seenOrigins = new Set();
  for (const [name, environment] of ordered) {
    const reference = httpsOrigin(environment.url);
    if (!reference) {
      notes.push(`Environment ${name} (${environment.url}) is not an HTTPS origin and is not listed as a reference.`);
      continue;
    }
    if (!PROJECT_ID.test(name) || seenOrigins.has(reference)) continue;
    seenOrigins.add(reference);
    references.push({ id: name, origin: reference, ...(environment.caution ? { name: `${name} (real data)` } : {}) });
  }
  return references;
}

function makeInitDocument({ cfg, configured, base, origin, observed, roots, solutionOrder, references, usedIds }) {
  return {
    version: 1,
    defaultPortal: cfg.siteName,
    // The facts that the catalogue site declares, for a source that does not record them (dataModel, ...).
    portals: [
      {
        id: cfg.siteName,
        path: yamlPath(base, cfg.sourceDir),
        ...(origin ? { origin } : {}),
        ...(observed ? { observed: portableObserved(observed, base, cfg.configDir) } : {}),
        ...declaredFacts(configured),
      },
    ],
    ...Object.fromEntries(
      ['confinePortalPages', 'externalAssets', 'externalFrameOrigins']
        .filter((key) => configured[key] !== undefined)
        .map((key) => [key, configured[key]]),
    ),
    ...(configured.platform ? { platform: withoutEvidence(configured.platform) } : {}),
    solutions: roots.map((root) => ({ id: projectId(path.basename(root), usedIds), path: yamlPath(base, root) })),
    solutionOrder,
    references,
    ...deploymentProfilesDocument(configured.deploymentProfiles, base),
    ...correctionsDocument(configured.corrections, base),
    ...(configured.environmentVariables ? { environmentVariables: configured.environmentVariables } : {}),
    ...dataPacksDocument(configured.dataPacks, base),
  };
}

/**
 * Observed behaviour with each plug-in source root written as portablePluginRoot writes it, so the project keeps
 * working when the folder moves or is shared.
 */
function portableObserved(observed, base, configDir) {
  if (!configDir) return observed;
  const portable = ({ root, ...source }) => {
    const written = root ? portablePluginRoot(root, base, configDir) : undefined;
    return written === undefined ? source : { ...source, root: written };
  };
  const written = (values) =>
    values.pluginSources
      ? {
          ...values,
          pluginSources: Object.fromEntries(
            Object.entries(values.pluginSources).map(([name, source]) => [name, portable(source)]),
          ),
        }
      : values;
  if (!observed.profiles) return written(observed);
  const profiles = Object.entries(observed.profiles).map(([id, values]) => [id, written(values)]);
  return { ...written(observed), profiles: Object.fromEntries(profiles) };
}

/**
 * The project-file value of a resolved (absolute) plug-in source root. The project file resolves a relative root
 * against its own folder `base` (mirage/lib/project-config.mjs), so the value always resolves back to `root`:
 * undefined when `root` is `base` (the reader's default), a `/`-separated path relative to `base` when `root` is
 * inside the catalogue folder `configDir`, else `root` unchanged (outside the catalogue folder or on another drive).
 * `paths` is the path module of the platform the paths belong to.
 */
export function portablePluginRoot(root, base, configDir, paths = path) {
  const fromCatalogue = paths.relative(configDir, root);
  if (paths.isAbsolute(fromCatalogue) || fromCatalogue.split(paths.sep)[0] === '..') return root;
  const fromProject = paths.relative(base, root);
  if (!fromProject) return undefined;
  return paths.isAbsolute(fromProject) ? root : fromProject.split(paths.sep).join('/');
}

function deploymentProfilesDocument(deploymentProfiles, base) {
  if (!deploymentProfiles) return {};
  const written = (source) => {
    if (source === null) return null;
    return Array.isArray(source) ? source.map((file) => yamlPath(base, file)) : yamlPath(base, source);
  };
  return {
    deploymentProfiles: {
      ...deploymentProfiles,
      profiles: Object.fromEntries(
        Object.keys(deploymentProfiles.profiles).map((id) => {
          const { extends: parent, expectedBranch, ...sources } = declaredProfile(deploymentProfiles, id);
          return [
            id,
            {
              ...(parent ? { extends: parent } : {}),
              ...(expectedBranch ? { expectedBranch } : {}),
              ...Object.fromEntries(Object.entries(sources).map(([section, source]) => [section, written(source)])),
            },
          ];
        }),
      ),
    },
  };
}

function correctionsDocument(corrections, base) {
  const files = (corrections?.files ?? []).map((file) => yamlPath(base, file));
  if (!files.length) return {};
  return { corrections: files.length === 1 ? files[0] : files };
}

function dataPacksDocument(dataPacks, base) {
  return dataPacks?.length
    ? {
        dataPacks: dataPacks.map(({ id, module }) => ({ ...(id ? { id } : {}), module: yamlPath(base, module) })),
      }
    : {};
}

// ---- several portals
// One Mirage per catalogue site (each with its own project or source, state, port, references
// and session cookie); `dev` switches between them, and the live targets, in one browser.
const PER_PORTAL_OPTIONS = [
  'project',
  'portal',
  'port',
  'state',
  'preset',
  'preset-mode',
  'refresh-dataset',
  'refresh-rules',
  'profile',
  'dataverse-enabled',
  'dataverse-port',
  'solution-root',
  'source-profile',
  'source',
  'url',
  'out',
];
/** With several portals, dev and start apply these options to the selected site's runtime only. */
const SELECTED_SITE_OPTIONS = [
  'profile',
  'dataverse-enabled',
  'dataverse-port',
  'port',
  'state',
  'preset',
  'preset-mode',
  'refresh-dataset',
  'refresh-rules',
  'solution-root',
  'source-profile',
];
const given = (args, option) => args[option] !== undefined && !(Array.isArray(args[option]) && !args[option].length);
const pick = (args, options) =>
  Object.fromEntries(options.filter((option) => given(args, option)).map((option) => [option, args[option]]));

/**
 * True when the command manages every catalogue site: `--portals all`, or the catalogue's
 * `portals: all` for dev and start (where --site picks the first portal); init and stop with an
 * explicit --site stay with that site, and stop --project with the runtimes of that project.
 */
export function severalPortals(cfg, args, action) {
  if (!['init', 'start', 'dev', 'stop'].includes(action)) return false;
  if (args.portals !== undefined) return args.portals === 'all';
  if (cfg.portals !== 'all') return false;
  if (['start', 'dev'].includes(action)) return true;
  return args.site === undefined && (action !== 'stop' || args.project === undefined);
}

/** Catalogue sites with their resolved portal source folders (for labelling sessions). */
function catalogueSiteFolders(args) {
  try {
    const catalogue = loadCatalogue(catalogueOptions(args));
    return Object.entries(catalogue.sites)
      .map(([site, entry]) => ({ site, sourceDir: entry.sourceDir }))
      .filter((item) => item.sourceDir);
  } catch {
    return [];
  }
}

/**
 * Every catalogue site's configuration; a site that cannot be resolved is reported, not fatal.
 * dev and start apply --port, --state, --preset and --solution-root to the selected site
 * (--site, else the default site); other per-runtime options name a single runtime.
 */
async function portalConfigs(cfg, args, action) {
  const selectedOnly = ['start', 'dev'].includes(action) ? SELECTED_SITE_OPTIONS : [];
  const conflicts = PER_PORTAL_OPTIONS.filter((option) => given(args, option) && !selectedOnly.includes(option));
  if (conflicts.length) {
    const conflictNames = conflicts.map((option) => '--' + option).join(', ');
    let selectedHint = '';
    if (selectedOnly.length) {
      const available = selectedOnly.filter((option) => option !== 'source-profile' || cfg.site?.sourceProfiles);
      selectedHint = ' (' + available.map((option) => '--' + option).join(', ') + ' apply to the selected site.)';
    }
    throw new Error(
      `--portals all manages one Mirage per catalogue site; ${conflictNames} applies to a single runtime.${selectedHint} Set it per site in the catalogue (sites.<id>.mirage) or use --portals selected.`,
    );
  }
  const catalogue = loadCatalogue(catalogueOptions(args));
  // The other sites resolve without the selected site's own options.
  const shared = Object.fromEntries(Object.entries(args).filter(([option]) => !PER_PORTAL_OPTIONS.includes(option)));
  const entries = [];
  for (const site of Object.keys(catalogue.sites)) {
    if (site === cfg.siteName) {
      entries.push({ site, cfg });
      continue;
    }
    try {
      // A Mirage-only site resolves as `mirage start --site <id>` resolves it (standalone runtime, no portal or environment).
      entries.push({
        site,
        cfg: mirageOnlySite(catalogue.sites[site])
          ? (await import('../standalone-mirage.mjs')).standaloneCatalogueConfiguration(
              catalogue,
              site,
              { ...shared, site, env: undefined },
              { resolveSources: action !== 'stop' },
            )
          : await loadConfig({ ...catalogueOptions(shared), site, env: undefined, portals: 'selected' }, process.env, {
              checkSource: action !== 'stop',
              resolveSources: action !== 'stop',
            }),
      });
    } catch (error) {
      entries.push({ site, error });
    }
  }
  return entries;
}

/** Sites configured on one port cannot all start (0 picks any free port). */
function portClashes(plans) {
  const sitesByPort = new Map();
  for (const plan of plans) {
    const port = String(runtimePort(plan.args.port));
    if (port !== '0') sitesByPort.set(port, [...(sitesByPort.get(port) ?? []), plan.site]);
  }
  return [...sitesByPort]
    .filter(([, sites]) => sites.length > 1)
    .map(([port, sites]) => `port ${port}: ${sites.join(', ')}`);
}

/** Per-site start plans from the catalogue: each site's own project or source, port and preset. */
export function catalogueStartPlans(entries, args, selected = null) {
  // Every runtime reads its site's mirage settings from the catalogue this command resolved,
  // and live writes are allowed for all of them or none.
  const shared = pick(args, [
    'startup-timeout',
    'node-heap',
    'no-pre-start',
    'config',
    'repo',
    'allow-live-writes',
    'startup',
  ]);
  // --port, --state, --preset and --solution-root belong to the selected site's runtime.
  const own = pick(args, SELECTED_SITE_OPTIONS);
  return entries.map((entry) => {
    if (entry.error) return { site: entry.site, error: entry.error };
    try {
      return {
        site: entry.site,
        cfg: entry.cfg,
        args: catalogueArgs(entry.cfg, entry.site === selected ? { ...shared, ...own } : shared),
        ...(entry.cfg.site?.organization
          ? { organization: entry.cfg.site.organization.id, selected: entry.site === selected }
          : {}),
      };
    } catch (error) {
      return { site: entry.site, cfg: entry.cfg, error };
    }
  });
}

/**
 * Per-portal start plans for a project with several portals: `serve --project --portal` for each,
 * on consecutive ports from the selected one (0: any free port), each with its project state.
 */
function projectStartPlans(cfg, effective, portals) {
  if (effective.state !== undefined)
    throw new Error(
      '--state names one runtime; a project with several portals keeps a state file per portal. Pass --portal to start one of them with --state.',
    );
  const base = runtimePort(effective.port);
  if (base && base + portals.length - 1 > 65535)
    throw new Error('The configured portal count exceeds the available port range.');
  return portals.map((portal, index) => ({
    site: portal.id,
    cfg: { ...cfg, catalogueSite: cfg.catalogueSite ?? cfg.siteName, siteName: portal.id, sourceDir: portal.sourceDir },
    args: { ...effective, portal: portal.id, port: String(base === 0 ? 0 : base + index) },
  }));
}

/**
 * Runs the preStart commands of a start and adds the configured launch settings to its options, where an option given
 * on the command line stays (`portGiven`: args.port is the command line's, not the catalogue's). The project is read
 * without its sources, which a command may create.
 */
async function prepareLaunch(cfg, args, runPreStart, portGiven) {
  const project = args.project ? await loadProject(args.project, { checkSources: false }) : null;
  if (!portGiven && project) {
    const { projectPort } = await import('../../mirage/lib/project-settings.mjs');
    const port = projectPort(project, args.port);
    if (port != null) args.port = String(port);
  }
  const settings = await launchSettingsOf(cfg, args, project);
  if (settings.startupTimeout !== null) args['startup-timeout'] ??= String(settings.startupTimeout);
  if (settings.nodeHeapMb !== null) args['node-heap'] ??= String(settings.nodeHeapMb);
  if (args['no-pre-start'] !== true && settings.preStart.length) args.preStartMs = await runPreStart(settings.preStart);
}

async function endLeftoverServices(paths, progress) {
  const { ended } = await endLeftoverGroups(ownershipFolder(paths));
  if (ended.length) progress?.phase('left-over services', `ended ${ended.map((item) => item.name).join(', ')}`);
}

function preStartOf(args, paths) {
  const run = preStartRunner({
    progress: args.startup,
    groups: childGroupRecorder(ownershipFolder(paths)),
    // Reported by the start: which commands ran, which were skipped, and why.
    onStep: (step) => {
      args.preStartSteps = [...(args.preStartSteps ?? []), step];
    },
    openLog: async () => {
      await createStateFolder(paths.logRoot);
      return path.join(paths.logRoot, `startup-${Date.now()}-${randomBytes(6).toString('hex')}.log`);
    },
  });
  return async (commands) => {
    // A build fails while a service of a killed runtime holds its output files or its port.
    await endLeftoverServices(paths, args.startup);
    return run(commands);
  };
}

/** Prepares each plan in turn; sites that share a command run it once. --port is the `selected` site's alone. */
async function preparePlans(plans, args, paths, selected) {
  const runPreStart = preStartOf(args, paths);
  for (const plan of plans) {
    if (plan.error) continue;
    try {
      await prepareLaunch(plan.cfg, plan.args, runPreStart, args.port !== undefined && plan.site === selected);
    } catch (error) {
      if (error.code === PRE_START_INTERRUPTED) throw error;
      plan.error = error;
    }
  }
  // The other sites waited for these commands too.
  const total = plans.reduce((sum, plan) => sum + (plan.args?.preStartMs ?? 0), 0);
  for (const plan of plans) if (plan.args) plan.args.preStartMs = total;
  return plans;
}

/** Starts (or reuses) every planned Mirage at once; a portal that fails does not stop the others. */
async function startPlans(plans, paths, { host = SYSTEM_HOST, attached = false } = {}) {
  const owners = new Map(),
    started = new Map();
  for (const plan of plans) {
    if (!plan.organization) continue;
    if (!owners.has(plan.organization) || plan.selected) owners.set(plan.organization, plan);
    plan.args.port ??= '0';
  }
  const startPlan = async (plan) => {
    if (plan.error) throw plan.error;
    const owner = owners.get(plan.organization) ?? plan;
    if (!started.has(owner)) started.set(owner, host.start(owner.cfg, owner.args, { paths, attached }));
    const session = await started.get(owner);
    if (owner === plan) return session;
    const member = session.portals.find((item) => item.id === plan.site);
    if (!member) throw new Error('The shared organization did not start ' + plan.site);
    const runtime = await readRuntime(member.url, plan.site);
    if (!runtime) throw new Error('The shared portal ' + plan.site + ' did not answer.');
    return { ...session, ...member, runtime };
  };
  const clashes = portClashes(plans.filter((plan) => !plan.error));
  if (clashes.length)
    throw new Error(
      `Each Mirage needs its own port (${clashes.join('; ')}). Set sites.<id>.mirage.port, or port in their project files, to distinct ports, or 0 for any free port.`,
    );
  const results = await Promise.allSettled(plans.map(startPlan));
  return plans.map((plan, index) => ({
    ...plan,
    session: results[index].status === 'fulfilled' ? results[index].value : null,
    error: results[index].status === 'rejected' ? results[index].reason : null,
  }));
}

/** The dev target of one running Mirage: a local origin served in Mirage mode. */
export function mirageTarget(siteCfg, session) {
  const sourceDir = session.sourceDir ?? session.launch?.sourceDir ?? siteCfg.sourceDir;
  const stateFile = session.stateFile ?? session.launch?.stateFile ?? null;
  return {
    ...siteCfg,
    catalogueEnv: siteCfg.envName,
    sourceDir,
    origin: session.url,
    envName: 'local',
    siteName: `${session.id ?? siteCfg.siteName} Mirage`,
    caution: false,
    mirage: true,
    mirageSite: siteCfg.siteName,
    mirageSourceRoots: [
      ...new Set([sourceDir, ...(session.launch?.solutionRoots ?? [])].filter(Boolean).map(realpath)),
    ],
    mirageSession: {
      url: session.url,
      adminUrl: session.adminUrl ?? adminUrlOf(session.url),
      appsUrl: session.appsUrl,
      stateFile,
      project: session.launch?.project ?? null,
      portal: session.launch?.portal ?? null,
      instanceId: session.runtime?.instance?.id,
      pid: session.pid,
      started: session.started,
    },
  };
}

/**
 * The dev selection for running Mirages: one local target per portal (cfg.siteName opens
 * first) plus the catalogue's live targets, all switchable without a restart.
 */
export async function portalSelection(cfg, args, running) {
  const targets = running.map((portal) =>
    // A project's portal carries the catalogue site of the start: the one that maps the project.
    mirageTarget(
      portal.cfg.catalogueSite
        ? { ...portal.cfg, catalogueSite: startedSite(portal.cfg, portal.args ?? args) }
        : portal.cfg,
      portal.session,
    ),
  );
  let live = [],
    note = null;
  try {
    live = (await loadDevTargets({ ...catalogueOptions(args), project: undefined, portals: 'all' })).targets;
  } catch (error) {
    note = error.message.split('\n')[0];
  }
  const initial = targets.find((target) => target.mirageSite === cfg.siteName) ?? targets[0];
  return { selection: { mode: 'all', initial, targets: [...targets, ...live] }, live: live.length, note };
}

/** What to do about a portal that did not stop: the command that stops it, or why there is none. */
async function stopRetryHint(portal, paths, host) {
  try {
    return `run: ${await sessionStopHint([portal], paths, { cleanupOnError: false, host })}`;
  } catch (error) {
    return `a retry command could not be prepared: ${error.message}`;
  }
}

// An organization has a listener per portal but one process to stop.
function portalProcesses(portals) {
  const processes = new Map();
  for (const portal of portals) {
    const pid = portal.session.pid;
    if (!processes.has(pid) || portal.selected) processes.set(pid, portal);
  }
  return [...processes.values()];
}

// A dev command can outlive the child it started. Keep its identity through every rollback and
// teardown, including when another start in the same folder has already taken over the PID.
function startedTargets(sessions) {
  const pids = sessions.map((session) => session.pid);
  return sessions.some((session) => session.processIdentity)
    ? { pids, recordKeys: new Set(sessions.map(recordKey)) }
    : { pids };
}

export async function stopStarted(
  portals,
  paths,
  stop = stopOwnedSessions,
  { source = process, alive = isAlive, host = SYSTEM_HOST, codeAppServers = [] } = {},
) {
  const started = portalProcesses(portals.filter((item) => item.session?.started));
  if (!started.length && !codeAppServers.length) return;
  await guardShutdownSignals(
    async (interrupt) => {
      const closed = codeAppServers.length ? await Promise.allSettled(codeAppServers.map(closeCodeAppServers)) : [];
      // One stop for all of them: a runtime that does not answer holds up no other.
      const outcome = await stop({
        paths,
        ...startedTargets(started.map((portal) => portal.session)),
        interrupt,
      }).catch((error) => ({ stopped: [], error }));
      for (const portal of started) {
        const own = (list) => list?.filter((item) => item.pid === portal.session.pid);
        const report = { ...outcome, stopped: own(outcome.stopped), remaining: own(outcome.remaining) };
        if (await stoppedOrGone(report, portal.session, alive)) {
          if (report.stopped?.length)
            console.log(`mirage   stopped ${portal.site} ${portal.session.url} (pid ${portal.session.pid})`);
          else console.log(`mirage   ${portal.site} ${portal.session.url} (pid ${portal.session.pid}) already stopped`);
        } else {
          const retry = await stopRetryHint(portal, paths, host);
          const errorMessage = report.error ? ': ' + report.error.message : '';
          console.error(`mirage   could not stop ${portal.site} pid ${portal.session.pid}${errorMessage}; ${retry}`);
          process.exitCode ||= 1;
        }
      }
      const failed = closed.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
    },
    undefined,
    { source },
  );
}

/** Starts the planned portals, then reports them (start) or opens them with the live targets (dev). */
async function runPortals({ cfg, args, action, plans, paths, initialSite, host = SYSTEM_HOST, selection }) {
  if (action === 'dev') return developPortals({ cfg, args, plans, paths, initialSite, host });
  const portals = await startPlans(plans, paths, { host });
  const running = portals.filter((portal) => portal.session);
  const stop = await sessionStopHint(running, paths, { host, selection });
  print({ action: 'start', portals: portals.map(portalStartSummary), ...preStartSteps(args), stop }, args.json);
  if (running.length === portals.length)
    args.startup?.complete('runtime listeners available; browser application readiness was not requested');
  else args.startup?.fail('one or more runtime listeners failed; inspect per-site diagnostics');
  return running.length === portals.length ? 0 : 1;
}

/** One development session over the planned portals, their Code App dev servers and the live targets. */
async function developPortals({ cfg, args, plans, paths, initialSite, host }) {
  // From before the first start until the teardown has its own handlers, so an interrupt is never one portal's failure.
  const { controller, interrupt, runtimeEnded, interrupted } = codeAppInterrupt();
  const releaseSignals = onShutdownSignals(interrupt);
  const codeAppServers = [];
  let portals = [],
    runtimes = [];
  try {
    portals = await startPlans(plans, paths, { host, attached: true });
    if (interrupted()) throw new Error(STARTUP_INTERRUPTED);
    const running = portals.filter((portal) => portal.session);
    runtimes = endSessionOnLastRuntimeExit(running, controller, runtimeEnded);
    portals.map(portalStartSummary).forEach(printPortalStartSummary);
    // Mirage-only sites (standalone runtimes) run beside the portals; only portals enter the Lense portal selector.
    const portalSessions = running.filter(
      (portal) => !(portal.cfg?.runtime?.kind && portal.cfg.runtime.kind !== 'power-pages'),
    );
    printStandalonePortalSessions(running, portalSessions);
    if (!portalSessions.length)
      throw new Error(
        `No Mirage portal could start; see the messages above. A Mirage-only site opens its own browser with "${paqviloCommand(['mirage', 'dev'], { config: cfg.configFile, extra: ['--site', '<id>'] })}".`,
      );
    const first = portalSessions.find((portal) => portal.site === initialSite) ?? portalSessions[0];
    await startPortalCodeApps(
      [first, ...running.filter((portal) => portal !== first)],
      controller,
      paths,
      codeAppServers,
    );
    const { selection, live, note } = await portalSelection({ ...cfg, siteName: initialSite }, args, portalSessions);
    if (note) console.log(`live        not offered: ${note}`);
    console.log(
      `switch      ${portalSessions.length} local Mirage portal(s) and ${live} live target(s) in the panel's portal selector`,
    );
    console.log('stop        Ctrl+C here or close the browser: the browser and the Mirages started here stop');
    const { default: runDev } = await import('./dev.mjs');
    const result = await withMirageDebugOutput(
      portalSessions.map((portal) => portal.session),
      () =>
        runDev(selection.initial, {
          ...args,
          ...pick(first.args, ['startup-timeout']),
          devSelection: selection,
          codeAppSignal: controller.signal,
        }),
    );
    if (controller.signal.aborted && !interrupted()) throw controller.signal.reason;
    return result;
  } catch (error) {
    if (codeAppStartupInterrupted(error)) return 0;
    throw error;
  } finally {
    for (const runtime of runtimes) {
      runtime.ending = true;
      runtime.stopWatching();
    }
    releaseSignals();
    await stopStarted(portals, paths, host.stop, { alive: host.alive, host, codeAppServers });
  }
}

const simulationLevel = (session) =>
  (session.runtime?.simulation ?? session.simulation ?? session.launch?.simulation)?.level;

/** The state file of a session as reports name it (stateReport). */
const sessionState = (session) => stateReport(session.stateFile ?? session.launch?.stateFile, simulationLevel(session));

/** The state of a session, or of its report, as text. */
const stateText = (item) =>
  item.stateKey || simulationLevel(item) === 'dry-run'
    ? 'not persisted (dry-run keeps state in memory)'
    : item.stateFile;

/** The addresses of an organization of a tenant, for the application that uses it and its gateway. */
function tenantAddresses({ cfg, session }) {
  const { dataverseApi, dataverseAuthority, dataversePublicOrigins } = session.runtime?.links ?? {};
  if (!(cfg?.tenant ?? cfg?.site?.tenant) || !dataverseApi) return {};
  return { dataverseApi, dataverseAuthority, ...(dataversePublicOrigins && { dataversePublicOrigins }) };
}

function portalStartSummary(portal) {
  if (portal.session)
    return {
      site: portal.site,
      url: portal.session.url,
      adminUrl: portal.session.adminUrl ?? adminUrlOf(portal.session.url),
      appsUrl: portal.session.appsUrl,
      ...sessionState(portal.session),
      sourceDir: portal.session.sourceDir,
      ...startedProfile(portal.session),
      ...(portal.session.runtime?.startupPreset?.profile
        ? { startupPreset: portal.session.runtime.startupPreset }
        : {}),
      running: portal.session.runtime?.running ?? null,
      pid: portal.session.pid,
      started: portal.session.started,
      writesFiles: portal.session.writesFiles ?? [],
      liveWrites: portal.session.runtime?.liveWrites ?? null,
      ...tenantAddresses(portal),
    };
  return {
    site: portal.site,
    error: portal.error?.message ?? String(portal.error),
    writesFiles: portal.error?.writesFiles ?? [],
  };
}

function printPortalStartSummary(item) {
  if (item.error) return console.log(`mirage   ${item.site.padEnd(8)} FAILED: ${item.error}`);
  if (item.sourceSelection) console.log(launchedSources(item));
  const status = item.started ? 'started' : 'already running';
  console.log(
    `mirage   ${item.site.padEnd(8)} ${item.url}  (${status}, pid ${item.pid})  admin ${item.adminUrl}  live writes ${item.liveWrites ?? 'not reported'}`,
  );
  for (const line of runningLines(item.running)) console.log(`running     ${line}`);
  for (const line of companionLogLines(item.startupPreset)) console.log(`service     ${line}`);
}

export function printStandalonePortalSessions(running, portalSessions) {
  for (const item of running.filter((portal) => !portalSessions.includes(portal)))
    console.log(
      `app         ${item.site.padEnd(8)} ${appLinkOf(item.session, item.cfg.runtime.kind)} (${item.cfg.runtime.kind}; open it beside the portals)`,
    );
}

/** The runtimes `mirage stop` selects for every catalogue site (portals: all). */
async function cataloguePortalRecords(entries, paths) {
  const records = [];
  for (const { cfg: site } of entries) {
    if (!site) continue;
    const effective = catalogueArgs(site, {}, { requireProject: false });
    const project = effective.project ? await selectedProjectOf(effective.project, paths) : null;
    records.push(
      ...selectedSessions(
        await localRecords(paths, project?.configFile),
        site,
        effective.runtime ?? project?.runtime?.kind ?? site.runtime?.kind ?? 'power-pages',
        project,
        {},
        project ? null : site.sourceDir,
      ),
    );
  }
  return records;
}

/** The runtimes `mirage stop` selects for a project with several Power Pages portals. */
async function projectPortalRecords(paths, cfg, project, args) {
  const own = await localRecords(paths, project.configFile);
  const base = args.port === undefined ? undefined : runtimePort(args.port);
  // A broad project stop includes recorded portals that were renamed or
  // removed since launch. A nonzero explicit base still selects the current
  // project's consecutive per-portal ports, matching projectStartPlans.
  if (base === undefined || base === 0) return selectedSessions(own, cfg, 'power-pages', project, args);
  const records = [];
  for (const [index, portal] of project.portals.entries())
    records.push(
      ...selectedSessions(own, cfg, 'power-pages', project, {
        ...args,
        portal: portal.id,
        port: String(base + index),
      }),
    );
  return records;
}

/**
 * A selected project file; one that no longer exists (`missing`) or does not load (`unreadable`: why) still selects the
 * runtimes recorded for it, with the runtime kind they were started with.
 */
async function selectedProjectOf(file, paths) {
  const configFile = path.resolve(file);
  const missing = isMissing(configFile);
  let unreadable = isFolder(configFile) ? 'it is a directory' : null;
  if (!missing && !unreadable)
    try {
      return await loadProject(configFile);
    } catch (error) {
      unreadable = error.message;
    }
  const recorded = (await ownedSessionsIn(await recordFolders(paths, configFile))).find((entry) =>
    samePath(entry.project, configFile),
  );
  return {
    configFile,
    portals: [],
    runtime: recorded?.identity?.runtime ?? { kind: 'power-pages' },
    missing,
    unreadable,
  };
}

/** Why only the records say what runs for the selected project; '' when its file does. */
function recordedProjectState({ configFile, missing, unreadable } = {}) {
  if (missing) return `The project file ${configFile} no longer exists`;
  return unreadable ? `The project file does not load (${unreadable})` : '';
}

/** The selection the catalogue and the project file describe now. */
async function configuredStopSelection(cfg, args, paths) {
  const effective = catalogueArgs(cfg, args, { requireProject: false });
  const project = effective.project ? await selectedProjectOf(effective.project, paths) : null;
  if (project && !effective.portal && !project.missing && hasSeveralPowerPagesPortals(effective, project))
    return {
      records: await projectPortalRecords(paths, cfg, project, args),
      project,
      kind: 'power-pages',
      portBase: true,
    };
  const kind = effective.runtime ?? project?.runtime?.kind ?? cfg.runtime?.kind ?? 'power-pages';
  const sourceDir = kind === 'power-pages' && !project ? cfg.sourceDir : null;
  const own = await localRecords(paths, project?.configFile);
  const records = selectedSessions(own, cfg, kind, project, args, sourceDir);
  if (!effective.runtime && !project) records.push(...siteStandaloneRecords(own, cfg, args, kind));
  return { records, project, kind };
}

/**
 * The runtime recorded for the named site or project on `--port`, whatever its files say now: the runtime kind, the
 * source or the project of a site can be edited after the start, and the stop command that start printed names its
 * runtime by site or project and port.
 */
async function recordedOnPort(paths, cfg, args) {
  const site = args.site || (args.config && !args.project) ? catalogueIdentity(cfg) : null;
  if (args.port === undefined || String(args.port) === '0' || !(site || args.project)) return [];
  const named = (entry) => {
    if (!site) return samePath(entry.project, path.resolve(args.project));
    // A start that named no site is its owner's, not that of the default site its record holds.
    const owner = linkedOwner(entry, site.configFile, cfg.sourceRoot);
    return owner ? owner.site === site.siteName : recordedForSite(entry, site);
  };
  const onPort = (entry) => selectedPortMatches(entry, args.port, listenerPort(entry.url));
  const recorded = await localRecords(paths, args.project);
  return recorded.filter((entry) => named(entry) && onPort(memberRecord(entry, site?.siteName)));
}

function recordedForSite({ identity }, site) {
  const scope = identity?.scope;
  if (scope?.version !== 1 || !samePath(scope.configFile, site.configFile)) return false;
  return scope.catalogueSite === site.siteName || Boolean(identity.organization?.portals.includes(site.siteName));
}

/**
 * Whether the record confirms the catalogue and site given. A record older than the scoped identities has none to
 * compare: matchesCatalogueScope asks for its source folder, or its exact state file and port, instead.
 */
function confirmsCatalogue({ identity }, { config, site }) {
  const scope = identity?.scope;
  if (scope === undefined || (scope && scope.version !== 1)) return true;
  if (config && !samePath(scope?.configFile ?? identity.selected?.configFile, path.resolve(config))) return false;
  return !site || Boolean(scope && recordedForSite({ identity }, { configFile: scope.configFile, siteName: site }));
}

/**
 * Whether the record confirms the repository given (givenRepository). A record of an earlier version has no repository:
 * its source folder has to be the one the site has in that repository.
 */
function confirmsRepository(entry, cfg, args) {
  const root = givenRepository(cfg, args);
  if (!root) return true;
  const recorded = entry.identity?.selected?.sourceRoot ?? entry.identity?.sourceRoot;
  if (recorded) return samePath(recorded, root);
  return Boolean(!entry.project && entry.sourceDir && samePath(entry.sourceDir, cfg?.sourceDir));
}

const confirmsProject = (entry, { project, portal, runtime }) =>
  (!project || samePath(entry.project, path.resolve(project))) &&
  (!portal || entry.portal === portal) &&
  (!runtime || (entry.identity?.runtime?.kind ?? 'power-pages') === runtime);

const confirmsSource = (entry, { source, env, 'source-profile': sourceProfile }) =>
  (!source || samePath(entry.sourceDir, portalSourceDir(path.resolve(source)))) &&
  (!env || (entry.identity?.selected?.env ?? entry.identity?.env) === env) &&
  (sourceProfile === undefined || sourceProfile === (entry.identity?.sourceSelection?.name ?? 'default'));

/**
 * Whether the record confirms the --config and --site given. A start that named no site is confirmed for --site by its
 * owner alone (linkedOwner); its record's default site is not one.
 */
function confirmsSite(record, cfg, args) {
  const configFile = catalogueIdentity(cfg ?? {})?.configFile ?? (args.config && path.resolve(args.config));
  const owner = linkedOwner(record, configFile, cfg?.sourceRoot);
  if (!owner) return confirmsCatalogue(record, args);
  if (args.site) return args.site === owner.site;
  return owner.site !== null || confirmsCatalogue(record, args);
}

/**
 * Whether the ownership record confirms every selector given, on the command line or as PAQVILO_REPO. What a record
 * does not say is not confirmed: a stop never ends a runtime on a selector it could not check.
 */
function confirmsSelection(entry, cfg, args) {
  const record = memberRecord(entry, args.site ?? catalogueIdentity(cfg ?? {})?.siteName);
  return (
    confirmsSite(record, cfg, args) &&
    confirmsRepository(record, cfg, args) &&
    confirmsProject(record, args) &&
    confirmsSource(record, args) &&
    sessionSelectors(record, args)
  );
}

/**
 * What `mirage stop` selects for these arguments under the selection rule above (miragePaths): the records, the selected
 * project and the runtime kind. status lists the same selection.
 */
async function stopSelection(cfg, args, paths) {
  if (severalPortals(cfg, args, 'stop')) {
    const records = await cataloguePortalRecords(await portalConfigs(cfg, args, 'stop'), paths);
    // --site names the first of all portals here, not the only one.
    return { ...confirmedSelection(records, cfg, { ...args, site: undefined }), project: null };
  }
  const { portBase, ...selection } = await configuredStopSelection(cfg, args, paths);
  const records = [...selection.records, ...(await recordedOnPort(paths, cfg, args))];
  // The portals of a project listen on consecutive ports from --port: projectPortalRecords compared each with its own.
  const given = portBase ? { ...args, port: undefined } : args;
  return { ...selection, ...confirmedSelection(records, cfg, given) };
}

/** Select and confirm the same record. Another record for an earlier process can have the same PID. */
function confirmedSelection(candidates, cfg, args) {
  const records = candidates.filter((entry) => confirmsSelection(entry, cfg, args));
  const pids = [...new Set(records.map((entry) => entry.pid))];
  return { records, pids };
}

/**
 * The standalone runtimes a catalogue site selection names besides those of its own kind: the ones started for that
 * site with --runtime, and, for a selection without selectors, the ones started in the folder without a catalogue site
 * or project (they belong to that folder).
 */
function siteStandaloneRecords(own, cfg, args, kind) {
  const records = [];
  const unscoped = { ...cfg, configFile: null, catalogueScope: null };
  const bare = !args.config && !args.site && !args.project;
  for (const other of RUNTIME_KINDS.filter((item) => item !== 'power-pages')) {
    if (other !== kind && catalogueIdentity(cfg)) records.push(...selectedSessions(own, cfg, other, null, args));
    if (bare) records.push(...selectedSessions(own, unscoped, other, null, args));
  }
  return records;
}

/** A brief of each toolkit-owned runtime that is outside the selection, with the status command that names it. */
function outsideSelection(entries, cfg) {
  return entries.map((entry) => {
    const scope = entry.identity?.scope;
    const recorded = scope ? (scope.catalogueSite ?? scope.siteName) : null;
    const linked = linkedSiteName(entry, cfg);
    let selectors = [];
    if (linked?.site) selectors = ['--config', linked.configFile, '--site', linked.site];
    else if (entry.project) selectors = ['--project', entry.project];
    else if (scope?.configFile) selectors = ['--config', scope.configFile, '--site', recorded];
    return {
      pid: entry.pid,
      url: entry.url ?? null,
      project: entry.project ?? null,
      site: linked ? linked.site : recorded,
      status: paqviloCommand(['mirage', 'status'], { extra: selectors }),
      ...(linked ? { [LINKED_NAME]: linked.site ?? entry.project } : {}),
    };
  });
}

/** The live toolkit-owned runtimes recorded in the folders the selection reads that it does not select. */
async function othersOf(host, paths, selection, cfg) {
  const folders = await recordFolders(paths, selection.project?.configFile);
  const recorded = await ownedSessionsIn(folders);
  const isForeign = await foreignJudge(recorded, { hostName: lockHost(), alive: host.alive });
  const selected = new Set(selection.records.map(recordKey));
  const byPid = Map.groupBy(recorded, (entry) => entry.pid);
  const entries = [];
  for (const entry of recorded) {
    if (isForeign(entry) || selected.has(recordKey(entry)) || !host.alive(entry.pid)) continue;
    // If two records share a PID, report only the current owner.
    if (
      byPid.get(entry.pid).length > 1 &&
      (!entry.processIdentity ||
        (await host.identityOf(entry.pid, { recorded: entry.processIdentity })) !== entry.processIdentity)
    )
      continue;
    entries.push(entry);
  }
  return outsideSelection(entries, cfg);
}

const othersNote = (others) =>
  others.length
    ? ` ${others.length} other toolkit-owned Mirage session(s) outside this selection are running; list each with: ${others.map((item) => item.status).join(' | ')}`
    : '';

/**
 * The runtimes status lists for the selection that no toolkit start owns, such as a foreground `mirage serve`: they
 * have no recorded start identity, so stop never signals them (stopOwnedSessions) and names them instead. A runtime
 * the stop's `report` lists as unverified was started in the background: no terminal can end it.
 */
async function foregroundSessions(cfg, args, paths, host, report) {
  const background = new Set(report.unverified.filter((item) => !item.foreignHost).map((item) => item.pid));
  try {
    const { sessions } = await selectedStatus(cfg, args, paths, host);
    return sessions
      .filter((session) => !session.owned && session.processAlive && !background.has(session.pid))
      .map(({ pid, url }) => ({ pid, url: url ?? null }));
  } catch {
    return [];
  }
}

const foregroundNote = (foreground) => {
  if (!foreground.length) return '';
  const one = foreground.length === 1;
  const names = foreground.map((item) => `${item.url ?? '(no URL yet)'} (pid ${item.pid})`).join(', ');
  return ` ${foreground.length} foreground ${one ? 'runtime is' : 'runtimes are'} not stopped by stop: ${names}; press Ctrl+C in ${one ? 'its terminal' : 'their terminals'}.`;
};

/* NOSONAR */ async function miragePortals(cfg, args, action, paths, host = SYSTEM_HOST) {
  const entries = await portalConfigs(cfg, args, action);
  if (action === 'init') {
    const projects = [];
    for (const entry of entries) {
      if (entry.error) {
        projects.push({ site: entry.site, error: entry.error.message });
        continue;
      }
      try {
        projects.push({ site: entry.site, ...(await initProject(entry.cfg, { force: args.force })) });
      } catch (error) {
        projects.push({ site: entry.site, error: error.message });
      }
    }
    print(
      {
        action: 'init',
        projects,
        next: host.commandHint([['mirage', 'dev', ...hintScope(cfg, args, true)]], { cli: TOOLKIT_CLI }),
      },
      args.json,
    );
    return projects.some((project) => project.error) ? 1 : 0;
  }
  if (action === 'stop') {
    const { pids, records } = await stopSelection(cfg, args, paths);
    const report = await stopSelected(host, paths, records, { cfg, timeout: args.timeout });
    assertEnded(report);
    const message = stopSummary(report, `${entries.length} catalogue portals`, 'the catalogue portals');
    return printStop(report, pids, { message }, args);
  }
  return runPortals({
    cfg,
    args,
    action,
    plans: await preparePlans(catalogueStartPlans(entries, args, cfg.siteName), args, paths, cfg.siteName),
    paths,
    initialSite: cfg.siteName,
    host,
    // `stop --portals all` selects every catalogue site's runtimes (severalPortals, cataloguePortalRecords).
    selection: catalogueOwnedState(cfg) && {
      args: () => hintScope(cfg, args, true),
      records: () => cataloguePortalRecords(entries, paths),
    },
  });
}

/** A project with several portals and no --portal: one runtime per portal of that project. */
async function mirageProjectPortals(cfg, args, effective, action, project, paths, host = SYSTEM_HOST) {
  if (action === 'stop') {
    const { pids, records } = await stopSelection(cfg, args, paths);
    const report = await stopSelected(host, paths, records, {
      cfg,
      projectFile: project.configFile,
      timeout: args.timeout,
    });
    assertEnded(report);
    const message = stopSummary(
      report,
      `the recorded portals of ${project.configFile}`,
      `the portals of ${project.configFile}`,
    );
    return printStop(report, pids, { message }, args);
  }
  return runPortals({
    cfg,
    args,
    action,
    plans: projectStartPlans(cfg, effective, project.portals),
    paths,
    initialSite: project.defaultPortal,
    host,
    // Each runtime's stop command up to its project file, without --portal, selects every portal of the project.
    selection: {
      args: ([first]) => {
        const parts = sessionStopArguments(first.cfg, first.args, first.session);
        const at = parts.indexOf('--project');
        return at < 0 ? null : parts.slice(0, at + 2);
      },
      records: () => projectPortalRecords(paths, cfg, project, { ...args, port: undefined, state: undefined }),
    },
  });
}

function hintScope(cfg, args, all = false) {
  const parts = [];
  if (catalogueOwnedState(cfg)) {
    parts.push('--config', cfg.configFile);
    if (cfg.sourceRoot) parts.push('--repo', cfg.sourceRoot);
    parts.push('--site', cfg.catalogueSite ?? cfg.siteName, '--portals', all ? 'all' : 'selected');
  } else {
    if (cfg.catalogueScope)
      parts.push('--config', cfg.catalogueScope.configFile, '--site', cfg.catalogueScope.siteName);
    else if (args.config) parts.push('--config', path.resolve(args.config));
    else if (cfg.configFile) parts.push('--site', cfg.catalogueSite ?? cfg.siteName);
    if (args.repo) parts.push('--repo', path.resolve(args.repo));
  }
  return parts;
}

function hintOptions(cfg) {
  return { cli: TOOLKIT_CLI, ...(!catalogueOwnedState(cfg) ? { cwd: process.cwd() } : {}) };
}

function standaloneNextArguments(cfg, args) {
  const parts = ['--runtime', cfg.runtime.kind];
  if (args.project) parts.push('--project', path.resolve(args.project));
  parts.push(...runtimeNextArguments(args, ['port', 'simulation', 'preset', 'preset-mode']));
  for (const root of args['solution-root'] ?? []) parts.push('--solution-root', path.resolve(root));
  return parts;
}

/**
 * The catalogue selection of a printed stop command. A start that named no site can have run for another site than the
 * default one (the site that maps its project), so the default is not named then: --project names the runtime.
 */
function stopHintScope(cfg, args, project) {
  const scope = hintScope(cfg, args);
  if (!project || args.site || !cfg.configFile || !fsSync.existsSync(cfg.configFile)) return scope;
  const mapped = sitesMappingProject(loadCatalogue({ config: cfg.configFile, repo: cfg.sourceRoot }), project);
  if (!mapped.length || mapped.includes(cfg.catalogueSite ?? cfg.siteName)) return scope;
  return withoutSelectors(scope, ['--site']);
}

function sessionStopArguments(cfg, args, session) {
  const launch = session.launch;
  // A project runtime recorded without a catalogue scope (projectOnlyLaunch) is selected by its project file alone.
  const projectOnly =
    launch.project && projectOnlyLaunch(cfg, args, { configFile: launch.project, runtime: launch.runtime });
  const parts = projectOnly
    ? [...(args.repo ? ['--repo', path.resolve(args.repo)] : [])]
    : stopHintScope(cfg, args, launch.project);
  if (launch.project) {
    parts.push('--project', launch.project);
    if (launch.portal) parts.push('--portal', launch.portal);
  } else if (launch.sourceDir) parts.push('--source', launch.sourceDir);
  parts.push(
    '--runtime',
    launch.runtime.kind,
    '--state',
    session.stateFile ?? launch.stateFile,
    '--port',
    listenerPort(session.url),
  );
  return parts;
}

// What a stop hint may leave out. --config, --project, --site, --portal and --port always stay: they name what was
// started, and a port belongs to one runtime.
const OPTIONAL_STOP_SELECTORS = ['--state', '--runtime', '--source', '--repo', '--portals'];

// The arguments of a stop hint are `--name value` pairs.
const withoutSelectors = (parts, names) => parts.filter((_part, index) => !names.includes(parts[index - (index % 2)]));

/** Whether PAQVILO_REPO is set for a stop with these arguments, in the shell or beside their catalogue or project. */
function repositoryVariable(parts) {
  const file = parts[parts.indexOf('--config') + 1 || parts.indexOf('--project') + 1];
  return givenRepository({ configDir: path.dirname(file) }, {}) !== null;
}

/** The PIDs of the live runtimes `paqvilo mirage stop` selects with these arguments; null when it refuses them. */
async function stopArgumentPids(parts, host) {
  const values = {};
  for (let index = 0; index < parts.length; index += 2) values[parts[index].slice(2)] = String(parts[index + 1]);
  try {
    const cfg = await mirageCommandConfiguration(values, 'stop', { checkSource: false });
    if (!cfg) return null;
    const { pids } = await stopSelection(cfg, values, miragePaths(cfg, values));
    return pids.filter((pid) => host.alive(pid));
  } catch {
    return null;
  }
}

/**
 * The shortest form of the stop arguments `parts` that selects exactly the runtimes `pids`, as `mirage stop` itself
 * selects: everything optional left out, else what can be left out one by one. `parts` stays when nothing can, and
 * when no --config or --project anchors the selection independently of the folder the hint is run in.
 */
async function shortestStopArguments(parts, pids, host) {
  if (!parts.includes('--config') && !parts.includes('--project')) return parts;
  // PAQVILO_REPO would take the place of a dropped --repo, also after it changed.
  const optional = OPTIONAL_STOP_SELECTORS.filter(
    (name) => parts.includes(name) && !(name === '--repo' && repositoryVariable(parts)),
  );
  const selectsThem = async (candidate) => {
    const selected = await stopArgumentPids(candidate, host);
    return selected?.length === pids.length && pids.every((pid) => selected.includes(pid));
  };
  const minimal = withoutSelectors(parts, optional);
  if (await selectsThem(minimal)) return minimal;
  let shortest = parts;
  for (const name of optional) {
    const candidate = withoutSelectors(shortest, [name]);
    if (await selectsThem(candidate)) shortest = candidate;
  }
  return shortest;
}

async function shortestStopCommands(commands, portals, host) {
  const short = [];
  for (const [index, command] of commands.entries()) {
    const [mirage, stop, ...parts] = command;
    short.push([mirage, stop, ...(await shortestStopArguments(parts, [portals[index].session.pid], host))]);
  }
  return short;
}

/* NOSONAR */ async function sessionStopHint(
  portals,
  paths,
  { cleanupOnError = true, host = SYSTEM_HOST, selection } = {},
) {
  portals = portalProcesses(portals);
  const own = stopCommands(portals);
  if (!own.length) return null;
  const options = { ...stopHintOptions(portals, own), lines: true };
  const shared = await sharedStopCommand(portals, selection, options.cwd ? null : host);
  // A hint that returns to another folder is an encoded batch: nothing to read there, and no check from here.
  const commands = shared ?? (options.cwd ? own : await shortestStopCommands(own, portals, host));
  // One command is the stop hint of its runtimes; several are one batch with each runtime's own selectors.
  const format = (storePayload) => host.commandHint(commands, { ...options, storePayload });
  const externalPayload = new Error('Owned command payload storage is required.');
  const files = [];
  try {
    // Ordinary hints must not rewrite ownership records on a reused start.
    try {
      return format(() => {
        throw externalPayload;
      });
    } catch (error) {
      if (error !== externalPayload) throw error;
    }
    let hint;
    await updateOwnedSessions(paths, (entries) => {
      hint = format((bytes) => {
        const file = persistCommandPayload(path.join(path.dirname(paths.ownershipFile), 'commands'), bytes);
        files.push(file);
        return file;
      });
      return entries.map((entry) => attachHintFiles(entry, portals, files));
    });
    for (const { session } of portals)
      session.writesFiles = [...new Set([...(session.writesFiles ?? []), paths.ownershipFile, ...files])];
    return hint;
  } catch (error) {
    const started = cleanupOnError ? portals.filter((item) => item.session.started).map((item) => item.session) : [];
    if (started.length) {
      const targets = startedTargets(started);
      let cleanup;
      try {
        cleanup = await guardShutdownSignals((interrupt) => host.stop({ paths, ...targets, interrupt }));
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          'The stop hint could not be prepared and owned cleanup failed.',
          { cause: cleanupError },
        );
      }
      if (cleanup.remaining.length || selectedUnverified(cleanup, targets.pids).length)
        throw new AggregateError(
          [error],
          'The stop hint could not be prepared and owned runtimes remain active or unverified.',
          { cause: error },
        );
    }
    if (files.length) {
      try {
        await withOwnershipLock(paths, async () => {
          pruneCommandPayloads(
            path.join(path.dirname(paths.ownershipFile), 'commands'),
            files,
            (await ownedSessions(paths)).flatMap((entry) => entry.hintFiles ?? []),
          );
        });
      } catch (pruneError) {
        throw new AggregateError(
          [error, pruneError],
          'The stop hint could not be prepared and command payload cleanup failed.',
          { cause: pruneError },
        );
      }
    }
    throw error;
  }
}

function attachHintFiles(entry, portals, files) {
  return portals.some((portal) => portal.session.pid === entry.pid && portal.session.url === entry.url)
    ? { ...entry, hintFiles: [...new Set([...(entry.hintFiles ?? []), ...files])] }
    : entry;
}

/**
 * The one stop selection that started runtimes share (`selection.args(portals)`), when the runtimes it selects
 * (`selection.records()`) are exactly the ones running: a readable hint instead of one command per runtime.
 */
async function sharedStopCommand(portals, selection, host) {
  if (!selection || portals.length < 2) return null;
  const args = selection.args(portals);
  const selected = args && new Set((await selection.records().catch(() => [])).map((entry) => entry.pid));
  if (!selected || selected.size !== portals.length || portals.some(({ session }) => !selected.has(session.pid)))
    return null;
  const parts = host ? await shortestStopArguments(args, [...selected], host) : args;
  return [['mirage', 'stop', ...parts]];
}

function stopCommands(portals) {
  return portals.map(({ cfg, args, session }) => ['mirage', 'stop', ...sessionStopArguments(cfg, args, session)]);
}

function stopHintOptions(portals, commands) {
  // A runtime inferred from a standalone project can originally use the
  // catalogue's store. The explicit runtime in its stop argv selects the
  // standalone dispatcher, whose store is relative to cwd instead.
  const catalogueStandaloneProject = portals.find(
    ({ cfg, session }) =>
      catalogueOwnedState(cfg) && session.launch.project && session.launch.runtime.kind !== 'power-pages',
  );
  // A plain absolute project reconstructs its ownership directory on replay.
  // Config/site selectors can dispatch differently, so retain cwd for those.
  const projectAnchored = portals.every(
    ({ cfg, session }, index) =>
      session.launch.project &&
      samePath(cfg.stateDir, path.join(path.dirname(session.launch.project), '.paqvilo')) &&
      !commands[index].includes('--config') &&
      !commands[index].includes('--site'),
  );
  let cwd;
  if (catalogueStandaloneProject) cwd = path.dirname(catalogueStandaloneProject.cfg.stateDir);
  else if (!projectAnchored && portals.some(({ cfg }) => !catalogueOwnedState(cfg))) cwd = process.cwd();
  return { cli: TOOLKIT_CLI, ...(cwd ? { cwd } : {}) };
}

/** A runtime that answered on stdout keeps stderr for its warnings; they reach the reader as from one process. */
function passedDiagnostics(result) {
  try {
    JSON.parse(result.stdout);
  } catch {
    return result;
  }
  process.stderr.write(result.stderr);
  return { ...result, stderr: '' };
}

/** A diagnostic inspection can legitimately return a report with exit status 1. */
export function inspectProcessResult(result) {
  if (result.error) throw result.error;
  let report;
  const failed = () => {
    const exit = result.signal ? 'was terminated by ' + result.signal : 'exited with ' + result.status;
    // With --json the runtime CLI reports its own failure on stdout ({ ok: false, error: { message } }).
    const reported = typeof report?.error?.message === 'string' ? report.error.message.trim() : '';
    const { code, suggestion } = report?.error ?? {};
    const error = new Error(String(result.stderr ?? '').trim() || reported || `Mirage inspect ${exit}`);
    if (typeof code === 'string') error.code = code;
    if (typeof suggestion === 'string') error.suggestion = suggestion;
    return error;
  };
  try {
    report = JSON.parse(result.stdout);
  } catch {
    throw result.status !== 0 ? failed() : new Error('Mirage inspect returned invalid JSON');
  }
  const valid =
    report &&
    typeof report === 'object' &&
    !Array.isArray(report) &&
    ((['model-driven', 'dataverse-api'].includes(report.runtime?.kind) &&
      Array.isArray(report.solutions) &&
      Array.isArray(report.entities) &&
      Array.isArray(report.diagnostics)) ||
      (Array.isArray(report.pages) && Array.isArray(report.diagnostics) && typeof report.sourceDir === 'string') ||
      (Array.isArray(report.portals) &&
        typeof report.configFile === 'string' &&
        report.portals.every((portal) => portal && Array.isArray(portal.pages) && Array.isArray(portal.diagnostics))));
  if (!valid) throw result.status !== 0 ? failed() : new Error('Mirage inspect returned an invalid inspection report');
  if (result.status !== 0 && result.status !== 1) throw failed();
  const diagnostics = report.diagnostics ?? report.portals.flatMap((portal) => portal.diagnostics);
  // The runtime names the findings that failed it; a project's own `diagnostics` do not hold those of its portals.
  const errors = result.status === 0 ? [] : (report.errors ?? inspectionErrors(diagnostics));
  // --fail-on fails a report that names no error of its own.
  if (result.status !== 0 && !errors.length && !report.failOn?.findings) throw failed();
  return { report, exitCode: result.status, errors };
}

/** The text of a status report: the selected sessions, then every other toolkit-owned one with how to list it. */
function printStatus(value) {
  const state = recordedProjectState({
    configFile: value.projectMissing,
    missing: Boolean(value.projectMissing),
    unreadable: value.projectUnreadable,
  });
  if (state) console.log(printable(`${state}; listing the runtimes recorded for it.`));
  const others = value.others ?? [];
  if (!value.sessions.length && others.length) console.log('No Mirage session in this selection.');
  else printSessions(value.sessions);
  if (!others.length) return;
  console.log(`${others.length} other toolkit-owned Mirage session(s) outside this selection:`);
  for (const other of others)
    console.log(`  ${other.pid} ${other.url ?? '(starting)'}${tag(other[LINKED_NAME])}  list it with: ${other.status}`);
}

/** Prints a lifecycle report: the JSON document with `json`, else its text form. */
export function print(value, json) {
  if (json) {
    printJson(value);
    return;
  }
  if (value.sessions) {
    printStatus(value);
    return;
  }
  if (value.action === 'init' && value.projects) {
    printInitProjects(value);
    return;
  }
  if (value.action === 'start' && value.portals) {
    printStartedPortals(
      value.organization
        ? {
            ...value,
            portals: value.portals.map((entry) => ({
              ...entry,
              site: entry.id,
              pid: value.pid,
              started: value.started,
              liveWrites: value.runtime?.liveWrites,
            })),
          }
        : value,
    );
    return;
  }
  if (value.action === 'init' && value.skipped) {
    printSkippedInit(value);
    return;
  }
  if (value.action === 'init') {
    printInitReport(value);
    return;
  }
  if (value.action === 'stop') {
    printStoppedSessions(value);
    return;
  }
  if (value.url) {
    printStartedSession(value);
    return;
  }
  console.log(value.message ?? JSON.stringify(value, null, 2));
}

function printJson(value) {
  const entries = value.projects ?? value.portals ?? [];
  // A stop names the runtimes it kept (printStop); the other reports have the failures of their portals.
  const errors =
    value.errors ??
    entries
      .filter((item) => item.error)
      .map((item) => ({ code: 'MIRAGE_PORTAL_FAILED', message: String(item.error), site: item.site }));
  const writesFiles = [...new Set(value.writesFiles ?? entries.flatMap((item) => item.writesFiles ?? []))];
  console.log(
    JSON.stringify(
      {
        schemaVersion: 1,
        command: 'mirage',
        ok: errors.length === 0,
        offline: ['init', 'inspect'].includes(value.action),
        errors,
        ...value,
        writesFiles,
        ...('started' in value || value.action === 'start' ? { runtimeWrites: value.started !== false } : {}),
      },
      null,
      2,
    ),
  );
}

/** A running runtime no toolkit start owns (foregroundSessions) is labelled foreground: stop does not stop it. */
const foregroundLabel = (session) => {
  if (session.owned) return ' · toolkit managed';
  return session.processAlive ? ' · foreground' : '';
};

/** An instance as status prints it: its name, else its short id, and the container it runs in. */
function instanceLabel(instance) {
  const name = instance.name ? `"${instance.name}"` : String(instance.id).slice(0, 8);
  return instance.container ? `${name} in ${instance.container.engine}` : name;
}

/** A runtime's name in brackets, as the text reports print it; nothing without one. */
const tag = (name) => (name ? '  [' + name + ']' : '');

function printSessions(sessions) {
  if (!sessions.length) console.log('No Mirage sessions found.');
  for (const session of sessions) printSession(session);
}

/* NOSONAR: single-pass routine, splitting it would change shared state */ function printSession(session) {
  let state;
  if (session.ready) state = 'ready';
  else if (session.stopping) state = 'stopping';
  else if (companionStopped(session.runtime)) state = 'companion stopped';
  // A runtime that was not known to be ready and gave no answer in time may be busy: that is not "starting".
  else if (session.processAlive) state = session.probe === PROBE_NO_ANSWER ? 'no answer yet' : 'starting';
  else state = 'stopped';
  const site = tag(session[LINKED_NAME] ?? session.site);
  const runtime = session.runtime?.site
    ? '  (' + session.runtime.site + ', ' + session.runtime.pageCount + ' pages)'
    : '';
  console.log(
    `${state}${foregroundLabel(session)}${site}  ${session.url ?? '(no URL yet)'}  ${session.sourceDir ?? ''}${runtime}`,
  );
  const details = [
    session.adminUrl && `admin ${session.adminUrl}`,
    session.identityProvider?.origin && `idp ${session.identityProvider.origin}`,
    // The organization URL of the simulated Dataverse API (mirage/docs/dataverse-api.md) and its token authority.
    session.runtime?.links?.dataverseApi && `dataverse api ${session.runtime.links.dataverseApi}`,
    session.runtime?.links?.dataverseAuthority && `authority ${session.runtime.links.dataverseAuthority}`,
    session.runtime?.links?.dataversePublicOrigins &&
      `public origins ${session.runtime.links.dataversePublicOrigins.join(', ')}`,
    session.runtime?.links?.publicOrigins && `pages also under ${session.runtime.links.publicOrigins.join(', ')}`,
    session.runtime?.links?.webhookOrigins && `web hooks also to ${session.runtime.links.webhookOrigins.join(', ')}`,
    session.runtime?.liveWrites && `live writes ${session.runtime.liveWrites}`,
    session.runtime?.instance && `instance ${instanceLabel(session.runtime.instance)}`,
    session.sourceSelection && launchedSources(session),
    session.project && `project ${session.project}`,
    session.portal && `portal ${session.portal}`,
    (session.stateFile || session.stateKey) && `state ${stateText(session)}`,
    `pid ${session.pid}`,
  ].filter(Boolean);
  console.log(`    ${details.join(' · ')}`);
  for (const line of runningLines(session.running)) console.log(`    ${line}`);
  // Ready on the evidence of its own record, without an answer now: what only the answer reports is unknown.
  if (session.ready && session.probe === PROBE_NO_ANSWER)
    console.log(
      '    the runtime did not answer this status in time, so its site, pages and preset are not shown; run the status again',
    );
  if (session.runtime?.startupPreset?.name)
    console.log(
      `    preset ${session.runtime.startupPreset.name}: ${session.runtime.startupPreset.applied ? 'applied at startup' : 'kept existing state'} (${session.runtime.startupPreset.mode})`,
    );
  printDrift(session.runtime, '    ');
  for (const line of companionLogLines(session.runtime?.startupPreset)) console.log(`    ${line}`);
  if (session.runtime?.platformStyles) printPlatformStyles(session.runtime.platformStyles);
}

/** What the kept state has not taken over from changed packs (mirage/lib/pack-state.mjs). */
function printDrift(runtime, indent = '') {
  const { drift = [], takenBackDatasets = [], otherDatasets = [] } = runtime?.startupPreset ?? {};
  for (const { message } of drift) console.log(`${indent}Warning: ${message}`);
  if (takenBackDatasets.length) console.log(`${indent}Temporary datasets taken back: ${takenBackDatasets.join(', ')}`);
  if (otherDatasets.length)
    console.log(`${indent}The state also holds datasets that this profile does not name: ${otherDatasets.join(', ')}`);
}

function printPlatformStyles(styles) {
  if (!styles) return;
  const description =
    styles.mode === 'captured'
      ? 'captured ' + styles.capturedAt + ' from ' + styles.origin
      : 'placeholder (local structural form rules)';
  console.log(`    platform stylesheets: ${description}`);
  if (styles.missingHeadStylesheets?.length)
    console.log(`    missing head stylesheets: ${styles.missingHeadStylesheets.join(', ')}`);
}

function printInitProjects(value) {
  for (const project of value.projects) {
    if (project.error) console.log(`${project.site}: NOT WRITTEN: ${project.error}`);
    else print({ ...project, action: 'init' }, false);
    console.log('');
  }
  console.log(`next: ${value.next}`);
}

function printStartedPortals(value) {
  for (const line of preStartLines(value.preStart)) console.log(`pre-start   ${line}`);
  for (const portal of value.portals) {
    console.log(startedPortalSummary(portal));
    if (portal.dataverseApi) {
      const { dataverseApi, dataverseAuthority, dataversePublicOrigins } = portal;
      const parts = [`dataverse api ${dataverseApi}`, `authority ${dataverseAuthority}`];
      if (dataversePublicOrigins) parts.push(`public origins ${dataversePublicOrigins.join(', ')}`);
      console.log(`    ${parts.join(' · ')}`);
    }
    if (portal.sourceSelection) console.log(launchedSources(portal));
    for (const line of runningLines(portal.running)) console.log(`    ${line}`);
    for (const line of companionLogLines(portal.startupPreset ?? portal.runtime?.startupPreset))
      console.log(`    ${line}`);
  }
  // A hint of one readable command per runtime continues under the first.
  if (value.stop) console.log(`Stop:      ${value.stop.replaceAll('\n', '\n           ')}`);
}

function startedPortalSummary(portal) {
  if (portal.error) return `${portal.site.padEnd(8)} FAILED: ${portal.error}`;
  const status = portal.started ? 'started' : 'already running';
  return `${portal.site.padEnd(8)} ${portal.url}  (${status}, pid ${portal.pid})  admin ${portal.adminUrl}  state ${stateText(portal)}  live writes ${portal.liveWrites ?? 'not reported'}`;
}

function printSkippedInit(value) {
  console.log(`No Mirage project written: ${value.skipped}\nnext: ${value.next}`);
}

function printInitReport(value) {
  const portalOrigin = value.portal.origin ? '  (' + value.portal.origin + ')' : '';
  console.log(`Mirage project written: ${value.file}`);
  console.log(`  portal     ${value.portal.id}  ${value.portal.sourceDir}${portalOrigin}`);
  const facts = declaredFacts(value.portal);
  if (Object.keys(facts).length) console.log(`  facts      ${platformFactsText(facts)}`);
  if (value.portal.observed) console.log(`  observed   ${observedText(value.portal.observed)}`);
  printInitSolutions(value);
  for (const reference of value.references) console.log(`  reference  ${reference.id}  ${reference.origin}`);
  for (const pack of value.dataPacks) {
    const id = pack.id ? pack.id + ' ' : '';
    console.log(`  data pack  ${id}${pack.module}`);
  }
  if (value.packs.checked)
    console.log(
      `  packs      ${value.packs.matching.length ? value.packs.matching.map((pack) => pack.id).join(', ') : 'no registered data pack matches this portal'}`,
    );
  for (const note of value.notes) console.log(`  note: ${note}`);
  console.log(`next: ${value.next}`);
}

function printInitSolutions(value) {
  for (const solution of value.solutions) console.log(`  solution   ${solution.id}  ${solution.root}`);
  if (value.solutions.length > 1)
    console.log(
      `  order      ${value.solutionOrder === 'explicit' ? 'explicit (listed order)' : 'derived (Solution dependency order, then the listed order)'}`,
    );
  if (!value.solutions.length) console.log('  solution   none configured or discovered');
}

function printStoppedSessions(value) {
  console.log(value.message);
  for (const item of value.stopped) {
    const target = item.url ?? 'pid ' + item.pid;
    const how = `${item.graceful ? '' : ' (forced)'}${item.wasReady ? '' : ' while starting'}`;
    console.log(`  stopped ${target}${tag(item[LINKED_NAME])}${how}`);
  }
  for (const item of value.errors ?? []) if (item.code === 'MIRAGE_STOP_TIMEOUT') console.log(`  ${item.message}`);
  for (const item of value.pruned) console.log(`  removed stale record: pid ${item.pid} (${item.reason})`);
  for (const item of value.unverified ?? [])
    console.log(
      `  not verified, kept: pid ${item.pid}${item.url ? ' ' + item.url : ''}${tag(item[LINKED_NAME])} (${item.reason})`,
    );
  for (const item of value.endedServices ?? [])
    console.log(
      `  ended left-over service ${printable(item.name)} (process group ${item.pid}); its runtime was killed`,
    );
  for (const item of value.keptServices ?? [])
    console.log(
      `  left-over service ${printable(item.name)} (process group ${item.pid}) was kept: it could not be identified or ended`,
    );
}

const preStartSteps = ({ preStartSteps: preStart }) => (preStart?.length ? { preStart } : {});

const preStartLines = (steps = []) =>
  steps.map(({ command, status, reason, durationMs }) => {
    const outcome = status === 'ran' ? `ran in ${(durationMs / 1000).toFixed(1)} s` : 'skipped';
    return printable(`${outcome}: ${command.join(' ')} (${reason})`);
  });

function startedProfile(session) {
  const { env, sourceSelection, solutionRoots, pluginBuilds } = session;
  return sourceSelection ? { env, sourceSelection, solutionRoots, pluginBuilds } : {};
}

function launchedSources(session) {
  const labels = [sourceSelectionText(session.sourceSelection, 'at launch')];
  for (const build of session.pluginBuilds ?? [])
    labels.push(printable(`DLL at launch ${build.name} ${build.version} ${build.file} SHA256 ${build.sha256}`));
  return labels.join(' · ');
}

/** The report of one started runtime. Its launch settings and the portals of its organization name the state file too. */
function startReport(session, details) {
  const { portals, launch } = session;
  const level = simulationLevel(session);
  return {
    action: 'start',
    ...session,
    ...(portals ? { portals: portals.map((portal) => ({ ...portal, ...stateReport(portal.stateFile, level) })) } : {}),
    launch: {
      ...launch,
      // The owner, not the recorded default site, as status and stop name the runtime.
      scope: ownerScope({ project: launch.project, identity: launch }, launch.scope?.configFile),
      ...stateReport(launch.stateFile, level),
    },
    ...sessionState(session),
    ...details,
  };
}

function printDataverseAddresses({ dataverseApi, dataverseAuthority, dataversePublicOrigins } = {}) {
  if (!dataverseApi) return;
  // A standalone runtime has no portal source; its organization API is what it serves.
  console.log(`Dataverse API: ${dataverseApi}`);
  // Named when the users of this organization sign in elsewhere: at the authority of another runtime.
  if (dataverseAuthority && !dataverseAuthority.startsWith(`${dataverseApi}/`))
    console.log(`Authority: ${dataverseAuthority}`);
  if (dataversePublicOrigins) console.log(`Public origins: ${dataversePublicOrigins.join(', ')}`);
}

function printStartedSession(value) {
  const kind = value.runtime?.runtime?.kind ?? value.launch?.runtime?.kind;
  console.log(`Mirage: ${value.url}${value.started === false ? '  (already running)' : ''}`);
  console.log(`Admin:     ${value.adminUrl}`);
  console.log(`State:     ${stateText(value)}`);
  if (value.sourceDir) console.log(`Source:    ${value.sourceDir}`);
  if (value.sourceSelection) console.log(launchedSources(value));
  console.log(`Live writes: ${liveWritesText(value.runtime?.liveWrites, kind)}`);
  // A session that was found running can have no links (null).
  printDataverseAddresses(value.runtime?.links ?? undefined);
  if (value.runtime?.startupPreset?.name)
    console.log(
      `Preset:    ${value.runtime.startupPreset.name} (${value.runtime.startupPreset.mode}; ${value.runtime.startupPreset.applied ? 'applied at startup' : 'kept existing state'})`,
    );
  for (const line of preStartLines(value.preStart)) console.log(`Pre-start: ${line}`);
  printDrift(value.runtime);
  for (const line of runningLines(value.runtime?.running)) console.log(`Running:   ${line}`);
  for (const line of companionLogLines(value.runtime?.startupPreset)) console.log(`Service:   ${line}`);
  if (value.launch?.project) {
    const portal = value.launch.portal ? ' (portal ' + value.launch.portal + ')' : '';
    console.log(`Project:   ${value.launch.project}${portal}`);
  }
  if (value.stop) console.log(`Stop:      ${value.stop}`);
}

/** The arguments of the runtime's own inspect. Without a configuration they are the options as they were given. */
async function inspectCommandLine(cfg, args) {
  if (!cfg) {
    const given = MIRAGE_ACTION_OPTIONS.inspect.filter((option) => option !== 'json' && args[option] !== undefined);
    const options = given.flatMap((option) =>
      args[option] === true ? [`--${option}`] : [args[option]].flat().map((value) => `--${option}=${value}`),
    );
    return [path.join(MIRAGE_ROOT, 'cli.mjs'), 'inspect', ...options];
  }
  const { effective, project } = await inspectedProject(cfg, args);
  // The Solution folders of the catalogue are left to the runtime, which reports them as its direct form does.
  const { cli, values } = cliArgs(cfg, 'inspect', { ...effective, 'solution-root': args['solution-root'] }, project);
  return [cli, ...values, ...inspectArguments(args, values)];
}

/**
 * `mirage inspect`: the report of the runtime's own command line for the selected sources. The runtime reads them in a
 * process of its own, where the modules of the project run (data packs, providers): whatever ends that process (a full
 * heap, a module that exits, throws later or prints while it loads) leaves this one to report the failure, as JSON
 * when that was asked for.
 */
async function inspectSources(cfg, args) {
  const runtime = [...programNodeOptions(), ...(await inspectCommandLine(cfg, args)), '--json'];
  const result = spawnSync(process.execPath, runtime, {
    ...(cfg?.customOrigin
      ? { env: { ...process.env, MIRAGE_SETUP_RUNTIME: JSON.stringify({ sourceOrigin: cfg.origin }) } }
      : {}),
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: Infinity,
  });
  const { exitCode } = inspectProcessResult(passedDiagnostics(result));
  // The runtime's report is the whole document, envelope first, with or without --json.
  console.log(result.stdout.trimEnd());
  return exitCode;
}

/**
 * `paqvilo mirage <action>`. `runtimeHost` replaces how the command reaches processes (see hostOf); the command line
 * passes none.
 */
export default function mirage(cfg, args, positionals = [], runtimeHost = undefined) {
  return asOneMirageCommand(positionals[0] ?? 'status', () => mirageAction(cfg, args, positionals, runtimeHost));
}

/* NOSONAR */ async function mirageAction(cfg, args, positionals, runtimeHost) {
  const action = positionals[0] ?? 'status';
  validateMirageArguments(args, action);
  if (action === 'whoami') return whoami(cfg, args);
  if (action === 'inspect') return inspectSources(cfg, args);
  const paths = miragePaths(cfg, args);
  const host = runtimeHost ? hostOf(runtimeHost) : SYSTEM_HOST;
  if (action === 'status') {
    const { sessions, others, project } = await selectedStatus(cfg, args, paths, host);
    print(
      {
        action: 'status',
        sessions: sessions.map((session) => ({ ...session, ...sessionState(session) })),
        ...(others.length ? { others } : {}),
        ...(project?.missing ? { projectMissing: project.configFile } : {}),
        ...(project?.unreadable ? { projectUnreadable: project.unreadable } : {}),
      },
      args.json,
    );
    return 0;
  }
  if (action === 'stop' && !cfg) return stopRemovedCatalogue(args, paths, host);
  if (
    args.profile &&
    (action === 'start' || cfg.mirageConfig?.profiles || args['browser-profile']) &&
    !Object.hasOwn(cfg.mirageConfig?.profiles ?? {}, args.profile)
  )
    throw unknownProfile(args.profile, cfg.mirageConfig?.profiles);
  if (severalPortals(cfg, args, action)) return miragePortals(cfg, args, action, paths, host);
  if (action === 'init') {
    print(await initProject(cfg, args), args.json);
    return 0;
  }
  const effective = catalogueArgs(cfg, args, { requireProject: action !== 'stop' });
  if (['start', 'dev'].includes(action))
    await prepareLaunch(cfg, effective, preStartOf(args, paths), args.port !== undefined);
  if (['start', 'dev', 'stop'].includes(action) && effective.project && !effective.portal) {
    const project =
      action === 'stop' ? await selectedProjectOf(effective.project, paths) : await loadProject(effective.project);
    if (!project.missing && hasSeveralPowerPagesPortals(effective, project))
      return mirageProjectPortals(cfg, args, effective, action, project, paths, host);
  }
  if (action === 'stop') {
    // Stop joins the recorded project/portal identity; current mappings can
    // legitimately point elsewhere or no longer contain the launched portal.
    const selection = await stopSelection(cfg, args, paths);
    const { pids, records, project, kind } = selection;
    const others = await othersOf(host, paths, selection, cfg);
    const report = await stopSelected(host, paths, records, {
      cfg,
      projectFile: project?.configFile,
      timeout: args.timeout,
    });
    assertEnded(report, kind === 'power-pages' ? undefined : 'An owned standalone Mirage session did not stop.');
    const label = kind === 'power-pages' && !project ? siteSelectionLabel(cfg, args) : (project?.configFile ?? kind);
    const state = recordedProjectState(project ?? undefined);
    const recordedOnly = state && ` ${state}; the runtimes recorded for it were selected.`;
    const foreground = await foregroundSessions(cfg, args, paths, host, report);
    return printStop(
      report,
      pids,
      {
        message: stopSummary(report, label, label) + recordedOnly + othersNote(others) + foregroundNote(foreground),
        ...(others.length ? { others } : {}),
        ...(foreground.length ? { foreground } : {}),
      },
      args,
    );
  }
  const session = await host.start(cfg, effective, {
    paths,
    command: `mirage ${action}`,
    attached: action === 'dev',
  });
  args.startup?.phase(
    'runtime listener',
    session.started ? 'listening; application readiness pending' : 'reused; application readiness pending',
  );
  const { launch } = session;
  const adminUrl = session.adminUrl ?? adminUrlOf(session.url);
  const stateFile = session.stateFile ?? launch.stateFile;
  const stop = await sessionStopHint([{ cfg, args: effective, session }], paths, { host });
  if (action === 'dev') {
    if (launch.runtime?.kind && launch.runtime.kind !== 'power-pages') {
      const { controller, interrupt, runtimeEnded, interrupted } = codeAppInterrupt();
      const releaseSignals = onShutdownSignals(interrupt);
      const codeAppRuntime = endSessionOnRuntimeExit(session, controller, runtimeEnded);
      let servers;
      try {
        const started = await startProjectCodeApps(cfg, launch, session, controller, paths);
        const { apps } = started;
        servers = started.servers;
        return await withMirageDebugOutput([session], async () =>
          (await import('../standalone-mirage.mjs')).developStandalone(
            { ...cfg, runtime: launch.runtime },
            { ...effective, path: effective.path ?? (apps.length ? '/_apps/code/' : undefined) },
            { ...session, adminUrl },
            { signal: controller.signal },
          ),
        );
      } catch (error) {
        // Only the interrupt's own reason is an interrupt: a failed Code App server aborts with its error.
        if (interrupted(error) || codeAppStartupInterrupted(error)) return 0;
        throw error;
      } finally {
        releaseSignals();
        await guardShutdownSignals((interrupt) =>
          stopDevelopmentSession(servers, session, paths, stop, {
            runtime: codeAppRuntime,
            stopSessions: host.stop,
            alive: host.alive,
            interrupt,
          }),
        );
      }
    }
    const { controller, interrupt, runtimeEnded, interrupted } = codeAppInterrupt();
    const releaseSignals = onShutdownSignals(interrupt);
    const runtime = endSessionOnRuntimeExit(session, controller, runtimeEnded);
    let codeAppServers;
    let codeApps;
    try {
      ({ apps: codeApps, servers: codeAppServers } = await startProjectCodeApps(
        cfg,
        launch,
        session,
        controller,
        paths,
      ));
    } catch (error) {
      releaseSignals();
      runtime.ending = true;
      if (session.started && !runtime.exit)
        await guardShutdownSignals((interrupt) => host.stop({ paths, ...startedTargets([session]), interrupt }));
      if (codeAppStartupInterrupted(error)) return 0;
      throw error;
    }
    const mirageSourceRoots = [
      ...new Set([session.sourceDir ?? launch.sourceDir, ...launch.solutionRoots].filter(Boolean).map(realpath)),
    ];
    const mirageSession = {
      url: session.url,
      adminUrl,
      appsUrl: session.appsUrl,
      stateFile,
      project: launch.project,
      portal: launch.portal,
      instanceId: session.runtime?.instance?.id,
      pid: session.pid,
      started: session.started,
    };
    console.log(`mirage   ${session.url}  (${session.started ? 'started' : 'already running'}, pid ${session.pid})`);
    console.log(`admin       ${adminUrl}`);
    console.log(`state       ${stateText({ ...session, stateFile })}`);
    console.log(`source      ${session.sourceDir}`);
    if (session.sourceSelection) console.log(launchedSources(session));
    console.log(`live writes ${liveWritesText(session.runtime?.liveWrites)}`);
    if (session.runtime?.startupPreset?.name)
      console.log(
        `preset      ${session.runtime.startupPreset.name} (${session.runtime.startupPreset.mode}; ${session.runtime.startupPreset.applied ? 'applied at startup' : 'kept existing state'})`,
      );
    printDrift(session.runtime);
    for (const line of preStartLines(args.preStartSteps)) console.log(`pre-start   ${line}`);
    for (const line of runningLines(session.runtime?.running)) console.log(`running     ${line}`);
    for (const line of companionLogLines(session.runtime?.startupPreset)) console.log(`service     ${line}`);
    if (launch.project) {
      const portal = launch.portal ? ' (portal ' + launch.portal + ')' : '';
      console.log(`project     ${launch.project}${portal}`);
    }
    console.log(
      `solutions   ${launch.solutionRoots.length ? launch.solutionRoots.join(', ') : 'none (no Solution roots configured or discovered)'}`,
    );
    console.log(
      `stop        ${session.started ? 'Ctrl+C here or close the browser: the browser and this Mirage stop' : 'Ctrl+C here or close the browser ends the browser session; the Mirage keeps running'}. Stop it any time with: ${stop}`,
    );
    const codeAppStart = codeApps.length > 0 && !effective.path && !effective.profile;
    const localCfg = {
      ...cfg,
      ...(codeAppStart ? { site: { ...cfg.site, startPath: '/_apps/code/' } } : {}),
      startUrl: mirageStartUrl(session, codeAppStart ? '/_apps/code/' : (cfg.site.startPath ?? '/')),
      sourceDir: session.sourceDir,
      catalogueEnv: cfg.envName,
      origin: session.url,
      envName: 'local',
      caution: false,
      mirage: true,
      ...devTargetNames(cfg, effective, session),
      mirageSourceRoots,
      mirageSession,
    };
    const { default: runDev } = await import('./dev.mjs');
    try {
      const result = await withMirageDebugOutput([session], () =>
        runDev(localCfg, { ...effective, mirageTarget: localCfg, codeAppSignal: controller.signal }),
      );
      if (controller.signal.aborted && !interrupted()) throw controller.signal.reason;
      return result;
    } finally {
      releaseSignals();
      await guardShutdownSignals((interrupt) =>
        stopDevelopmentSession(codeAppServers, session, paths, stop, {
          runtime,
          stopSessions: host.stop,
          alive: host.alive,
          interrupt,
        }),
      );
    }
  }
  print(startReport(session, { adminUrl, ...preStartSteps(args), stop }), args.json);
  args.startup?.complete('runtime listening; no browser application readiness was requested');
  return 0;
}

/** Whether this command was told that the runtime it started has exited. Its PID can name another program by then. */
const exitReported = (session) =>
  Boolean(session.exited) &&
  Promise.race([session.exited.then(() => true), new Promise((resolve) => setImmediate(resolve, false))]);

/** A stop that found nothing to stop because the process had already exited stopped it. */
async function stoppedOrGone(report, session, alive = isAlive) {
  if (report.stopped?.length) return true;
  if (report.error || report.remaining?.length) return false;
  return (await exitReported(session)) || !alive(session.pid);
}

export async function stopDevelopmentSession(
  codeAppServers,
  session,
  paths,
  stop,
  { stopSessions = stopOwnedSessions, report = console.error, alive = isAlive, runtime, interrupt } = {},
) {
  // The teardown starts here: the runtime's exit from now on is expected, so its listener stays silent.
  if (runtime) runtime.ending = true;
  runtime?.stopWatching?.();
  try {
    if (codeAppServers) await closeCodeAppServers(codeAppServers);
  } finally {
    if (session.started) {
      const outcome = await stopSessions({ paths, ...startedTargets([session]), interrupt }).catch((error) => ({
        stopped: [],
        remaining: [{ pid: session.pid }],
        error,
      }));
      if (await stoppedOrGone(outcome, session, alive)) {
        if (outcome.stopped.length) console.log(`mirage   stopped ${session.url} (pid ${session.pid})`);
        else console.log(`mirage   ${session.url} (pid ${session.pid}) already stopped`);
      } else {
        const errorMessage = outcome.error ? ': ' + outcome.error.message : '';
        report(`mirage   could not stop pid ${session.pid}${errorMessage}; run: ${stop}`);
        process.exitCode ||= 1;
      }
    }
  }
}

/**
 * The sessions `mirage status` lists under the selection rule above (miragePaths): the runtimes stop would select for
 * the same arguments, plus a runtime the toolkit does not own when it serves the selected project or site source
 * (or no selector was given), and the other toolkit-owned runtimes found in the same records (`others`).
 * Without a configuration (no selector and no readable catalogue) every recorded runtime is listed.
 */
/** The sessions of every ownership folder, once each; the first folder's errors are reported, another's skipped. */
async function listedSessions(folders, host, owners) {
  const byPid = new Map();
  for (const [index, folder] of folders.entries()) {
    const listed = await host.status(folder, { owners }).catch((error) => {
      if (index === 0) throw error;
      return [];
    });
    for (const session of listed) {
      const previous = byPid.get(session.pid);
      // An abandoned discovery can still answer at a reused address. Prefer the verified runtime, with all its portals.
      if (!previous || (session.owned && !previous[0].owned)) byPid.set(session.pid, [session]);
      else if (
        session.organization &&
        session.owned === previous[0].owned &&
        !previous.some((item) => item.url === session.url)
      )
        previous.push(session);
    }
  }
  return [...byPid.values()].flat().sort((a, b) => a.pid - b.pid);
}

/**
 * stop for a removed catalogue, or for a site it no longer has: the toolkit-owned runtimes status lists for it (selectedStatus without a
 * configuration), narrowed by the --state and nonzero --port a printed stop command carries.
 */
async function stopRemovedCatalogue(given, paths, host) {
  // Without --config, a removed site is one of the working directory's catalogue.
  const args = { ...given, config: path.resolve(given.config ?? 'paqvilo.config.yml') };
  const { sessions, owners } = await selectedStatus(null, args, paths, host);
  const port = args.port !== undefined && String(args.port) !== '0' ? String(args.port) : null;
  const records = sessions
    .filter(
      (session) =>
        session.owned &&
        matchesSourceProfile(session.sourceSelection, session.env, args) &&
        (!args.state || samePath(session.stateFile, path.resolve(args.state))) &&
        (!port || listenerPort(session.url) === port),
    )
    .map((session) => owners.get(session));
  const pids = records.map((entry) => entry.pid);
  const report = await stopSelected(host, paths, records, { timeout: args.timeout });
  assertEnded(report);
  const label = isFile(args.config)
    ? `the removed site ${args.site} of ${args.config}`
    : `the removed catalogue ${args.config}`;
  const foreground = await foregroundSessions(null, args, paths, host, report);
  return printStop(
    report,
    pids,
    {
      message: stopSummary(report, label, label) + foregroundNote(foreground),
      ...(foreground.length ? { foreground } : {}),
    },
    args,
  );
}

async function selectedStatus(cfg, args, paths, host) {
  let selection = null;
  if (cfg)
    try {
      selection = await stopSelection(cfg, args, paths);
    } catch (error) {
      // Status takes no --state or --port, so it lists an ambiguous legacy record instead of refusing.
      if (!String(error.message).startsWith('Legacy Mirage project ownership is ambiguous')) throw error;
    }
  const folders = await recordFolders(paths, selection?.project?.configFile);
  const owners = new WeakMap();
  const found = await listedSessions(folders, host, owners);
  const selectedKeys = new Set(selection?.records.map(recordKey));
  assignCatalogueSites(found, catalogueSiteFolders(args), owners);
  nameLinkedSites(found, owners, cfg);
  const explicit = Boolean(args.config || args.site || args.project);
  const serves = (session) => {
    if (selection.project) return samePath(session.project, selection.project.configFile);
    if (session.sourceSelection) return session.site === cfg.siteName;
    return Boolean(cfg.sourceDir && !session.project && samePath(session.sourceDir, cfg.sourceDir));
  };
  const selected = (session) => {
    if (!matchesSourceProfile(session.sourceSelection, session.env, args)) return false;
    if (!selection && session.owned) return confirmsSelection(owners.get(session), cfg, args);
    if (!selection) return !args.site || !session.sourceSelection || session.site === args.site;
    if (session.owned) return selectedKeys.has(recordKey(owners.get(session)));
    return !explicit || serves(session);
  };
  // Without --site, a status of a tenant's catalogue lists the whole set: the organizations that share its authority.
  const tenant = cfg?.tenant ?? cfg?.site?.tenant;
  const inTenant = (session) => {
    if (!tenant || args.site || !session.owned) return false;
    const scope = owners.get(session)?.identity?.scope;
    return samePath(scope?.configFile, cfg.configFile) && tenant.sites.includes(scope.catalogueSite);
  };
  const listed = (session) => selected(session) || inTenant(session);
  const outside = new Set();
  const sessions = [];
  for (const session of found) {
    if (listed(session)) sessions.push(session);
    else if (session.owned) outside.add(owners.get(session));
  }
  return {
    sessions,
    owners,
    others: outsideSelection([...outside], cfg),
    project: selection?.project ?? null,
  };
}

/**
 * The catalogue site of each session: the one recorded for a toolkit-owned runtime at its start (a current scope;
 * an older record's may name a portal), else the first site of the catalogue that serves its source folder (several
 * sites can share one folder).
 */
function assignCatalogueSites(sessions, sites, owners) {
  for (const session of sessions) {
    const scope = owners.get(session)?.identity?.scope;
    session.site =
      (session.organization ? session.id : null) ??
      (scope?.version === 1 ? scope.catalogueSite : null) ??
      (session.sourceSelection ? session.site : null) ??
      sites.find((item) => session.sourceDir && samePath(item.sourceDir, session.sourceDir))?.site ??
      null;
  }
}

/** Lists a project runtime whose start named no site under the site linkedSiteName gives. */
function nameLinkedSites(sessions, owners, cfg) {
  for (const session of sessions) {
    const entry = !session.organization && owners.get(session);
    const linked = entry && linkedSiteName(entry, cfg);
    if (!linked) continue;
    session.site = linked.site;
    session[LINKED_NAME] = linked.site ?? entry.project;
  }
}

function hasSeveralPowerPagesPortals(effective, project) {
  return (effective.runtime ?? project.runtime.kind) === 'power-pages' && project.portals.length > 1;
}
