// Local session discovery and status for CLI commands, Setup previews and runtime clients.
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { loadCatalogue } from './config.mjs';
import { samePath } from './command-answers.mjs';
import {
  DEFAULT_PATHS,
  ownedSessions,
  processStartTimeMs,
  recordedPidReused,
  startedLater,
} from './mirage-ownership.mjs';
import { isAlive, isForeignHost, lockHost, recordedIdentityNow, startTokenOf } from './process-identity.mjs';

/**
 * The identity of the process that holds a recorded PID now, for comparison with the identity `recorded` for it
 * (recordedIdentityNow): a start token costs a pipe listing, an operating-system start time a read of the process.
 * The default `identityOf` of start, stop and status; a caller that injects its own reader gets the same arguments.
 */
const recordedIdentity = (pid, { signal, recorded } = {}) => recordedIdentityNow(pid, recorded, { signal });

// Fallback only: a record without the runtime-reported admin URL (the runtime itself reports `adminUrl`).
const adminUrlOf = (url) => {
  try {
    return new URL('/_sim/', url).href;
  } catch {
    return null;
  }
};
/** Mirage binds only to loopback; never send runtime probes or shutdowns anywhere else. */
const loopbackUrl = (url) => {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'http:' &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
};

/**
 * Whether a runtime record (an ownership entry or a discovery file) was written on another host than `here`, as a
 * lock is: its PID names a process in another process namespace (Windows and WSL, or several runners sharing one
 * checkout), so it is never judged, pruned, removed or signalled here. A record without `host` counts as local.
 */
const foreignRecord = (record, here) => typeof record?.host === 'string' && isForeignHost(record.host, here);

/** Whether a runtime that has ended left this discovery file: it is older than the process that has its PID now. */
async function leftByEarlierRuntime(file, pid, options) {
  const written = await fs.stat(file).catch(() => null);
  return Boolean(written) && recordedPidReused(pid, written.mtimeMs, options);
}

// ---- discovery records
async function discoveryRecords(paths, { signal } = {}) {
  signal?.throwIfAborted();
  let names;
  try {
    names = await fs.readdir(paths.discoveryRoot);
  } catch {
    signal?.throwIfAborted();
    return [];
  }
  signal?.throwIfAborted();
  const records = [];
  for (const name of names.filter((item) => /^session-\d+\.json$/.test(item)).sort()) {
    signal?.throwIfAborted();
    const file = path.join(paths.discoveryRoot, name);
    try {
      const record = JSON.parse(await fs.readFile(file, { encoding: 'utf8', signal }));
      if (!Number.isInteger(record.pid) || (!record.url && !Array.isArray(record.portals))) continue;
      records.push({ record, file });
    } catch {
      signal?.throwIfAborted(); /* incomplete discovery file */
    }
  }
  return records;
}

/**
 * What a status probe showed. 'answered': the runtime described itself. 'refused': it answered that it is not ready
 * (an error status or an unreadable body). 'no-answer': nothing came back, within the probe's limit or at all — the
 * runtime may be busy, so this says nothing about its state. 'not-probed': no loopback address to ask.
 */
const PROBE_ANSWERED = 'answered',
  PROBE_REFUSED = 'refused',
  PROBE_NO_ANSWER = 'no-answer',
  PROBE_NOT_PROBED = 'not-probed';

function companionStopped(runtime) {
  const receipt = runtime?.startupPreset;
  return receipt?.companionServices === 'stopped' || receipt?.organizationCompanions === 'stopped';
}

// timeout null leaves the wait to the caller's signal: for a caller that has observed the runtime ready.
async function readRuntime(url, fallbackSite = null, options = {}) {
  const { runtime } = await probeRuntime(url, fallbackSite, options);
  if (companionStopped(runtime))
    throw new Error(
      'A companion service stopped unexpectedly; COMPANION_SERVICE_EXITED in /_sim/api/diagnostics names it. ' +
        'Stop Mirage before restarting the profile.',
    );
  return runtime;
}

/** The fields of an answered status document that a probe keeps; `data` is the parsed body of the status read. */
function answeredRuntime(data, fallbackSite) {
  const status = data?.status ?? data ?? {};
  return {
    site: status.site ?? fallbackSite,
    pageCount: status.pageCount ?? 0,
    sourceFingerprint: status.sourceFingerprint ?? null,
    revision: status.revision ?? null,
    // "disabled" unless the runtime was started with --allow-live-writes; then "off" or "enabled".
    liveWrites: typeof status.liveWrites === 'string' ? status.liveWrites : null,
    platformStyles: status.platformStyles ?? { mode: 'placeholder' },
    startupPreset: status.startupPreset ?? null,
    observed: status.observed ?? null,
    runtime: status.runtime ?? { kind: 'power-pages' },
    capabilities: status.capabilities ?? null,
    links: status.links ?? null,
    simulation: status.simulation ?? null,
    // The runtime's instance (mirage/lib/runtime-identity.mjs): its id, name and container; null from older runtimes.
    instance: data?.instance ?? status.instance ?? null,
    // What it runs (mirage/lib/running-summary.mjs): profile, persona, plug-in mode, companions; null from older runtimes.
    running: data?.running ?? null,
  };
}

/**
 * What a session runs: the answer of its runtime, else what its discovery record said at start (a runtime that does not
 * answer), with the uptime counted from there and the configuration not checked.
 */
function sessionRunning(live, recorded) {
  if (live) return live;
  if (!recorded) return null;
  const started = Date.parse(recorded.startedAt);
  const uptimeSeconds = Number.isFinite(started) ? Math.max(0, Math.round((Date.now() - started) / 1000)) : null;
  return { ...recorded, uptimeSeconds, configuration: null };
}

/** A probe's runtime without the summary a session carries itself. */
function withoutRunning(runtime) {
  if (!runtime) return runtime;
  const { running, ...rest } = runtime; // NOSONAR: the summary is left out
  return rest;
}

// One portal of an organization record, without the facts each listed session carries itself.
const listedPortal = ({ running, ...portal }) => portal; // NOSONAR: the summary is left out

/** The signal that ends the status reads of one probe: the caller's, and the probe's own limit unless `timeout` is null. */
function probeSignal(signal, timeout) {
  const limits = [signal, timeout == null ? null : AbortSignal.timeout(timeout)].filter(Boolean);
  return limits.length ? AbortSignal.any(limits) : undefined;
}

/** The error codes a portal runtime answers every request with while it closes. */
const CLOSING_CODES = new Set(['SimulatorClosing', 'SIMULATOR_CLOSING']);
/** Whether an answer of a runtime says that it is shutting down. */
async function saysClosing(response) {
  if (response.status !== 503) return false;
  try {
    return CLOSING_CODES.has((await response.json())?.error?.code);
  } catch {
    return false;
  }
}

async function probeRuntime(url, fallbackSite = null, { signal, timeout = 2500 } = {}) {
  signal?.throwIfAborted();
  const outcome = (probe, runtime = null) => ({ probe, runtime });
  if (!url || !loopbackUrl(url)) return outcome(PROBE_NOT_PROBED);
  const readSignal = probeSignal(signal, timeout);
  // The light status endpoint first; older runtimes answer 404 there and expose the state summary.
  for (const pathname of ['/_sim/api/status', '/_sim/api/state?summary=1', '/__sim/api/state?summary=1']) {
    let response;
    try {
      response = await fetch(new URL(pathname, url), { signal: readSignal });
    } catch {
      signal?.throwIfAborted();
      return outcome(PROBE_NO_ANSWER);
    }
    if (response.status === 404) continue;
    if (!response.ok) return { ...outcome(PROBE_REFUSED), stopping: await saysClosing(response) };
    try {
      return outcome(PROBE_ANSWERED, answeredRuntime(await response.json(), fallbackSite));
    } catch (error) {
      signal?.throwIfAborted();
      // A body that did not arrive in time is no answer; one that is not a status document is a refusal.
      return outcome(error?.name === 'SyntaxError' ? PROBE_REFUSED : PROBE_NO_ANSWER);
    }
  }
  return outcome(PROBE_REFUSED);
}

const platformOf = (host) => String(host).split('/', 1)[0];
export const recordKey = (entry) => `${entry.pid} ${entry.processIdentity}`;

/**
 * Which ownership records are another host's: `(entry) => boolean`. A record stamped with this platform under another
 * machine name is this machine's own, written before its name changed (macOS renames itself with the network), when
 * its process is alive here with its full recorded identity: on Windows a start token (128 random bits, held by the
 * live runtime and shown on its command line before any signal), on macOS its start time to the second. Linux records
 * are never taken over: containers on one kernel share PID numbers and start ticks, so an identity there does not tell
 * hosts apart. Every other record stamped with another host stays foreign.
 */
async function foreignJudge(entries, { hostName, alive = isAlive, identityOf = recordedIdentity, signal }) {
  const here = platformOf(hostName);
  const adopted = new Set();
  for (const entry of entries) {
    if (!foreignRecord(entry, hostName) || platformOf(entry.host) !== here || !entry.processIdentity) continue;
    if (here !== 'darwin' && !startTokenOf(entry.processIdentity)) continue;
    if (!alive(entry.pid)) continue;
    if ((await identityOf(entry.pid, { signal, recorded: entry.processIdentity })) === entry.processIdentity)
      adopted.add(recordKey(entry));
  }
  return (entry) => foreignRecord(entry, hostName) && !adopted.has(recordKey(entry));
}

/**
 * Whether a discovery record belongs to another host than `hostName`. A runtime stamps its discovery file with its
 * host, which decides, unless a record this machine took over under its earlier name (`isForeign`) names that file
 * with that host. A file without a host (an older runtime's) is foreign when a foreign ownership record names it and
 * no local record does. Unreadable ownership records name none: the commands that need them read and report them.
 */
async function foreignDiscoveries(paths, hostName, isForeign, alive = isAlive) {
  const owned = paths.ownershipFile ? await ownedSessions(paths).catch(() => []) : [];
  const foreign = isForeign ?? (await foreignJudge(owned, { hostName, alive }));
  const named = (wanted) =>
    new Set(
      owned
        .filter((entry) => entry.discovery && foreign(entry) === wanted)
        .map((entry) => path.resolve(entry.discovery)),
    );
  // Hosts with one PID number name the same file: a local record of it keeps an unstamped file local.
  const local = named(false),
    elsewhere = named(true);
  const renamed = new Map(
    owned
      .filter((entry) => entry.discovery && foreignRecord(entry, hostName) && !foreign(entry))
      .map((entry) => [path.resolve(entry.discovery), entry.host]),
  );
  return (record, file) =>
    typeof record?.host === 'string'
      ? foreignRecord(record, hostName) && renamed.get(path.resolve(file)) !== record.host
      : elsewhere.has(path.resolve(file)) && !local.has(path.resolve(file));
}

/** The portals of a discovery record, each with the facts of its runtime. */
function recordedPortals(record) {
  // The machine name stays in the record: the sessions a status or start reports do not publish it.
  const { portals, host: ignoredHost, ...base } = record; // NOSONAR: binding is excluded from the rest object
  if (!Array.isArray(portals)) return [base];
  const listed = base.organization ? { portals: portals.map(listedPortal) } : {};
  return portals.map((portal) => ({ ...base, ...portal, id: portal.id, ...listed }));
}

/**
 * Whether something listens at the loopback `url`. A busy runtime does: the system accepts its connections. An address
 * that neither accepts nor refuses in a second counts as in use.
 */
function listens(url) {
  const { hostname, port } = new URL(url);
  return new Promise((resolve) => {
    const socket = net.connect({ host: hostname.replace(/^\[|\]$/g, ''), port: Number(port || 80) });
    const settle = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(1000, () => settle(true));
    socket.once('connect', () => settle(true));
    socket.once('error', () => settle(false));
  });
}

/**
 * Whether a discovery file was left behind by a runtime that is gone, while another program now has its PID: nothing
 * listens at its addresses, and the process with that PID started later than the runtime (startedLater). Reading the
 * start of a process can start a helper, so a record whose address accepts a connection is never judged; one whose
 * start cannot be read is kept.
 */
async function leftBehind(record, file, options) {
  const urls = [record.url, ...(record.portals ?? []).map((portal) => portal?.url)].filter((url) => loopbackUrl(url));
  for (const url of urls) if (await listens(url)) return false;
  const running = record.running ?? record.portals?.find((portal) => portal?.running)?.running;
  try {
    const written = (await fs.stat(file)).mtimeMs;
    const started = Date.parse(running?.startedAt);
    const reused = await startedLater(record.pid, Number.isFinite(started) ? started : written, options);
    // A runtime that took over the PID and the file meanwhile wrote it anew.
    return reused && (await fs.stat(file)).mtimeMs === written;
  } catch {
    return false;
  }
}

/** The sessions one discovery record lists; `probe` asks the runtime at each of their addresses. */
async function recordSessions(record, file, { probe, signal, probeTimeout }) {
  const listed = [];
  for (const entry of recordedPortals(record)) {
    signal?.throwIfAborted();
    const asked = probe
      ? await probeRuntime(entry.url, entry.id ?? null, { signal, timeout: probeTimeout })
      : { probe: PROBE_NOT_PROBED, runtime: null };
    listed.push({
      ...entry,
      discovery: file,
      processAlive: true,
      ready: Boolean(asked.runtime) && !companionStopped(asked.runtime),
      probe: asked.probe,
      // The runtime said so, or marked its record when its shutdown began (mirage/lib/runtime-shutdown.mjs).
      ...(asked.stopping || entry.stopping ? { ready: false, stopping: true } : {}),
      runtime: withoutRunning(asked.runtime),
      running: sessionRunning(asked.runtime?.running, entry.running),
    });
  }
  return listed;
}

/**
 * Discovered Mirage portals; `probe` asks each live process whether its runtime answers. `ready` is true for a runtime
 * that answered; `probe` says what the question showed (see probeRuntime), so a caller can tell a runtime that gave
 * no answer in time from one that is not ready. The file of a runtime that is gone is removed, also when another
 * program has its PID now (leftBehind); `owned(record, file)` says that the recorded process is known to run.
 */
export async function discoveries(
  paths = DEFAULT_PATHS,
  {
    probe = true,
    signal,
    probeTimeout,
    alive = isAlive,
    hostName = lockHost(),
    isForeign,
    owned = async () => false,
    // A caller that supplies its own liveness answers for the process: the system's table is not asked about it.
    startTimeOf = alive === isAlive ? processStartTimeMs : async () => null,
    platform = process.platform,
  } = {},
) {
  const sessions = [];
  const foreign = await foreignDiscoveries(paths, hostName, isForeign, alive);
  for (const { record, file } of await discoveryRecords(paths, { signal })) {
    signal?.throwIfAborted();
    // Another host's runtime: its PID says nothing here, so it is neither listed nor removed.
    if (foreign(record, file)) continue;
    const forget = () => fs.rm(file, { force: true }).catch(() => {});
    if (!alive(record.pid)) {
      await forget();
      continue;
    }
    const listed = await recordSessions(record, file, { probe, signal, probeTimeout });
    const silent = listed.every((session) => [PROBE_NO_ANSWER, PROBE_NOT_PROBED].includes(session.probe));
    const left = async () =>
      !(await owned(record, file)) && (await leftBehind(record, file, { startTimeOf, platform, signal }));
    if (silent && (await left())) await forget();
    else sessions.push(...listed);
  }
  return sessions.sort((a, b) => a.pid - b.pid);
}

/** The catalogue sites whose mirage.project is the given project file. */
function sitesMappingProject(catalogue, projectFile) {
  return Object.entries(catalogue.sites)
    .filter(
      ([, site]) =>
        site.mirage?.project && samePath(path.resolve(catalogue.configDir, site.mirage.project), projectFile),
    )
    .map(([name]) => name);
}

/** The site a catalogue selects without --site. */
const defaultSiteName = ({ settings, root, sites }) =>
  settings.values.PAQVILO_SITE ?? root.defaultSite ?? Object.keys(sites)[0];

/**
 * Whether the start of a project runtime named no site: without --site it is recorded for the catalogue's default site,
 * or for none. A record of an earlier version does not say whether --site was given; one that names the default counts
 * as not given.
 */
function startedWithoutSite({ identity }, catalogue) {
  if (identity.scope === null) return true;
  if (identity.scope?.version !== 1 || !samePath(identity.scope.configFile, catalogue.configFile)) return false;
  const named = identity.selected?.site;
  return named === undefined ? identity.scope.catalogueSite === defaultSiteName(catalogue) : named === null;
}

/**
 * The sites of the catalogue `configFile` that map the project of a runtime whose start named no site
 * (mirage.project). Empty for any other runtime, and without that catalogue on disk: an in-memory configuration maps
 * no project.
 */
function mappingSites(entry, configFile, repo) {
  if (!entry.project || !entry.identity || !configFile || !fsSync.existsSync(configFile)) return [];
  const catalogue = loadCatalogue({ config: configFile, repo });
  if (entry.identity.selected?.configFile && !samePath(entry.identity.selected.configFile, catalogue.configFile))
    return [];
  return startedWithoutSite(entry, catalogue) ? sitesMappingProject(catalogue, entry.project) : [];
}

/**
 * The catalogue site that owns a project runtime whose start named no site, in place of the default site its record
 * holds: the one site that maps its project; of several, the recorded one when it maps the project too (the runtime
 * took its settings), else none (`site: null`). Such a runtime also belongs to its project file. Null for every other
 * runtime, which belongs to what its record says.
 */
function linkedOwner(entry, configFile, repo) {
  const mapped = mappingSites(entry, configFile, repo);
  if (!mapped.length) return null;
  if (mapped.length === 1) return { site: mapped[0] };
  const recorded = entry.identity.scope?.catalogueSite;
  return { site: mapped.includes(recorded) ? recorded : null };
}

/**
 * The record's catalogue scope with its owner in place of the recorded default site (linkedOwner), for a reader of one
 * catalogue such as the setup workspace; `catalogueSite: null` when no site owns it. A catalogue that cannot be read
 * now leaves the record as it is.
 */
export function ownerScope(entry, configFile) {
  const scope = entry.identity?.scope;
  let owner = null;
  try {
    owner = scope ? linkedOwner(entry, configFile) : null;
  } catch {
    // The record stands.
  }
  return owner ? { ...scope, siteName: owner.site, catalogueSite: owner.site } : scope;
}

/** Sessions with ownership, project and portal information merged from both record kinds. */
export async function mirageStatus(
  paths = DEFAULT_PATHS,
  {
    identityOf = recordedIdentity,
    alive = isAlive,
    signal,
    probeTimeout,
    hostName = lockHost(),
    catalogueFile,
    forSetup = false,
    owners,
  } = {},
) {
  // Another host's records name processes this one cannot see: they are its status to list.
  const recorded = await ownedSessions(paths);
  const isForeign = await foreignJudge(recorded, { hostName, alive, identityOf, signal });
  const owned = recorded.filter((entry) => !isForeign(entry));
  // Each record's PID is read once, against the identity that record names.
  const reads = new Map();
  const ours = (entry) => {
    const key = recordKey(entry);
    if (!reads.has(key))
      reads.set(
        key,
        Promise.resolve(identityOf(entry.pid, { signal, recorded: entry.processIdentity })).then(
          (current) => current === entry.processIdentity,
        ),
      );
    return reads.get(key);
  };
  const ownerOf = (pid, file) => owned.find((item) => item.pid === pid && samePath(item.discovery, file));
  const found = await discoveries(paths, {
    signal,
    probeTimeout,
    alive,
    hostName,
    isForeign,
    owned: async (record, file) => {
      const owner = ownerOf(record.pid, file);
      return Boolean(owner?.processIdentity && (await ours(owner)));
    },
  });
  const sessions = [];
  const outsideCatalogue = (owner) => {
    const file = owner?.identity?.scope?.configFile;
    if (!catalogueFile) return false;
    if (owner?.project && owner.identity?.scope === null) return true;
    return file && !samePath(file, catalogueFile);
  };
  for (const session of found) {
    const owner = ownerOf(session.pid, session.discovery);
    if (outsideCatalogue(owner)) continue;
    const isOwned = Boolean(owner && session.processAlive && owner.processIdentity && (await ours(owner)));
    // Keep the verified record for command selection and labelling, never in the public session.
    const verified = isOwned ? owner : undefined;
    const listed = {
      ...session,
      ...recordedSources(verified, catalogueFile, forSetup),
      // A runtime this toolkit recorded as ready, whose process still has the recorded identity, stays ready when a
      // probe got no answer in time: a busy runtime answers late. Only an answer (or the process ending, which
      // removes the session) changes what is known about it.
      ready:
        session.ready ||
        (session.probe === PROBE_NO_ANSWER && isOwned && owner.ready === true && session.stopping !== true),
      adminUrl: session.adminUrl ?? (session.url ? adminUrlOf(session.url) : null),
      owned: isOwned,
      simulation: session.runtime?.simulation ?? owner?.identity?.simulation ?? null,
      project: session.project ?? owner?.project ?? null,
      portal: session.id ?? owner?.portal ?? null,
    };
    owners?.set(listed, verified);
    sessions.push(listed);
  }
  for (const entry of owned) {
    if (
      outsideCatalogue(entry) ||
      found.some((session) => session.pid === entry.pid) ||
      !alive(entry.pid) ||
      !entry.processIdentity ||
      !(await ours(entry))
    )
      continue;
    const listed = {
      pid: entry.pid,
      url: entry.url ?? null,
      adminUrl: entry.adminUrl ?? (entry.url ? adminUrlOf(entry.url) : null),
      appsUrl: entry.appsUrl,
      sourceDir: entry.sourceDir ?? null,
      ...recordedSources(entry, catalogueFile, forSetup),
      stateFile: entry.stateFile ?? null,
      simulation: entry.identity?.simulation ?? null,
      project: entry.project ?? null,
      portal: entry.portal ?? null,
      discovery: entry.discovery ?? null,
      processAlive: true,
      ready: false,
      probe: PROBE_NOT_PROBED,
      starting: true,
      owned: true,
      runtime: null,
    };
    owners?.set(listed, entry);
    sessions.push(listed);
  }
  return sessions.sort((a, b) => a.pid - b.pid);
}

function recordedSources(entry, catalogueFile, forSetup) {
  const identity = entry?.identity;
  const owned = entry && catalogueFile ? ownerScope(entry, catalogueFile) : identity?.scope;
  const scope = {
    ...(catalogueFile && { catalogueScope: owned }),
    ...(forSetup && { setupLaunchFlags: entry?.setupLaunchFlags }),
  };
  if (!identity?.sourceSelection)
    return identity?.env ? { ...scope, site: owned?.catalogueSite, env: identity.env } : scope;
  return {
    ...scope,
    site: owned?.catalogueSite,
    env: identity.env,
    sourceSelection: identity.sourceSelection,
    solutionRoots: identity.solutionRoots,
  };
}

export {
  adminUrlOf,
  companionStopped,
  discoveryRecords,
  foreignDiscoveries,
  foreignJudge,
  foreignRecord,
  leftByEarlierRuntime,
  linkedOwner,
  listedPortal,
  loopbackUrl,
  mappingSites,
  PROBE_NO_ANSWER,
  probeRuntime,
  readRuntime,
  recordedIdentity,
  saysClosing,
  sitesMappingProject,
};
