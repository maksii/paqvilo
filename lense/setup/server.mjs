import http from '../../mirage/lib/node-builtins.mjs';
import fs from 'node:fs/promises';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { SetupStore, setupError, setupDocs, setupStages, setupVersion } from './store.mjs';
import { presetPacks, presetStatus } from './quick.mjs';
import { setupTemplates } from './templates.mjs';
import { settingsCatalogue } from './settings-catalogue.mjs';
import { plannedTopology } from './topology.mjs';
import {
  exportCandidates,
  freePort,
  listFolders,
  previewOperation,
  previewSessions,
  runPreviewOperation,
} from './preview.mjs';
import path from 'node:path';
import { paqviloCommand, paqviloPrefix } from '../command-hint.mjs';
import { keepIdleConnections } from '../../mirage/lib/idle-connections.mjs';
import { windowsRefusal } from '../../mirage/lib/loopback-port.mjs';
import { CONTENT_REQUEST_HEADER } from '../../mirage/lib/loopback-url.mjs';

/** `count` local ports from 8787 upward that are free on this computer and not in `taken`, so addresses stay readable. */
async function localPorts(count, taken = [], first = 8787) {
  const ports = [],
    used = new Set(taken.filter(Number.isInteger));
  for (let port = first; ports.length < count && port < first + 100; port++)
    if (!used.has(port) && (await freePort(port)) === port) ports.push(port);
  while (ports.length < count) {
    const port = await freePort(0);
    if (!port) throw new Error('Could not find a free local preview port.');
    if (!used.has(port) && !ports.includes(port)) ports.push(port);
  }
  return ports;
}
// Browser files of this folder by allowlist (a new server-side module is never served), plus the shared, import-free admin modules.
const BROWSER_FILES = {
  '/_setup/': 'index.html',
  '/_setup/index.html': 'index.html',
  '/_setup/favicon.svg': 'favicon.svg',
  '/_setup/app.mjs': 'app.mjs',
  '/_setup/quick.mjs': 'quick.mjs',
  '/_setup/style.css': 'style.css',
  '/_setup/ui-kit.mjs': '../../mirage/admin/ui-kit.mjs',
  '/_setup/ui-kit.css': '../../mirage/admin/ui-kit.css',
  '/_setup/shell.css': '../../mirage/admin/shell.css',
  '/_setup/help-content.mjs': '../../mirage/admin/help-content.mjs',
  '/_setup/dashboard-map.mjs': '../../mirage/admin/dashboard-map.mjs',
  '/_setup/dashboard-icons.mjs': '../../mirage/admin/dashboard-icons.mjs',
  '/_setup/dashboard.css': '../../mirage/admin/dashboard.css',
};
const TYPES = { mjs: 'text/javascript', css: 'text/css', html: 'text/html', svg: 'image/svg+xml' };
const asset = (pathname) => (Object.hasOwn(BROWSER_FILES, pathname) ? BROWSER_FILES[pathname] : null);
// Commands that start a preview this page can be mounted in (the restart command repeats the one that ran).
const COMMANDS = new Set(['mirage dev', 'mirage start', 'mirage serve', 'lense dev']);
const SITE = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
function defaultCommand(options) {
  if (options.runtime.product === 'Lense') return 'lense dev';
  return options.store.kind === 'project' ? 'mirage serve' : 'mirage dev';
}
/**
 * The running product, site and command: the host's runtime, then the setup options a host spreads in
 * (site, command), then MIRAGE_SETUP_RUNTIME, which `paqvilo mirage dev|start` sets for the Mirage child it spawns.
 */
function runningRuntime(options, env = process.env) {
  if (!options.runtime) return null;
  let launched;
  try {
    // Set for a Mirage child only: a Lense that inherits it keeps its own site and command.
    launched = options.runtime.product === 'Lense' ? {} : (JSON.parse(env.MIRAGE_SETUP_RUNTIME ?? '{}') ?? {});
  } catch {
    launched = {};
  }
  const site = [options.runtime.site, options.site, launched.site].find(
    (value) => typeof value === 'string' && SITE.test(value),
  );
  const command = [options.runtime.command, options.command, launched.command].find((value) => COMMANDS.has(value));
  const selection = {};
  for (const key of ['implicitSite', 'implicitEnv', 'customOrigin'])
    if ((options.runtime[key] ?? options[key] ?? launched[key]) === true) selection[key] = true;
  for (const key of ['env', 'sourceProfile', 'explicitSourceProfile']) {
    const value = options.runtime[key] ?? options[key] ?? launched[key];
    if (typeof value === 'string' && SITE.test(value)) selection[key] = value;
  }
  for (const key of ['explicitRepo', 'explicitSource']) {
    const value = options.runtime[key] ?? options[key] ?? launched[key];
    if (typeof value === 'string' && path.isAbsolute(value)) selection[key] = value;
  }
  return {
    ...options.runtime,
    ...selection,
    site,
    command: command ?? defaultCommand(options),
  };
}
/** The option of the site whose commands the page shows; none for a standalone project. */
function siteOption(runtime, store, value) {
  if (store.kind === 'project') return [];
  const ids = (value?.sites ?? []).map((site) => site.id);
  const site =
    runtime?.site && (!ids.length || ids.includes(runtime.site))
      ? runtime.site
      : value?.settings?.defaultSite || ids[0];
  return site ? ['--site', site] : [];
}
/** The commands of the guide for the served file, run from its folder. */
function guideCommands(runtime, store, value) {
  const run = (...words) => paqviloCommand(words, { cwd: store.directory });
  const project = store.kind === 'project';
  const file = [project ? '--project' : '--config', store.file.split(/[\\/]/).pop()];
  const selected = [...file, ...siteOption(runtime, store, value)];
  return {
    inspect: project ? run('mirage', 'inspect', ...file) : run('lense', 'doctor', ...file, '--all'),
    data: run('mirage', 'data', 'scaffold', '--profile', 'smoke', '--state', '.paqvilo/smoke-state.json', ...selected),
    preview: run('mirage', project ? 'serve' : 'dev', ...selected),
    ...(project ? {} : { project: run('mirage', 'init', ...selected), live: run('lense', 'dev', ...selected) }),
  };
}
/**
 * How the page writes commands for the folder this workspace serves (lense/command-hint.mjs): the words that start
 * a paqvilo command there, and the setup check (the project's npm script only when it defines that same command).
 */
function commandHints(store) {
  return {
    prefix: paqviloPrefix(store.directory).join(' '),
    setup: paqviloCommand(['doctor', '--setup'], {
      script: 'check:setup',
      config: store.kind === 'catalogue' ? store.file : undefined,
      cwd: store.directory,
    }),
  };
}
function mirageRestartFlags(product, { startupProfileName, dataverseEnabled, dataversePort, launchPortals }, profiles) {
  if (product !== 'Mirage') return [];
  const words = [];
  if (startupProfileName !== undefined) {
    // A removed startup profile could now select a browser profile and launch the site's default services.
    if (
      typeof startupProfileName !== 'string' ||
      !/^[a-z0-9][a-z0-9._-]*$/i.test(startupProfileName) ||
      !Object.hasOwn(profiles ?? {}, startupProfileName)
    )
      return null;
    words.push('--profile', startupProfileName);
  }
  if (dataverseEnabled) words.push('--dataverse-enabled');
  if (dataversePort !== undefined) {
    if (!/^\d+$/.test(dataversePort) || Number(dataversePort) > 65535) return null;
    words.push('--dataverse-port', String(dataversePort));
  }
  if (['all', 'selected'].includes(launchPortals)) words.push('--portals', launchPortals);
  return words;
}
// Validate the owned preview's original flags against the latest snapshot before stopping it.
// The preview controls always act on the selected site, even when the terminal opened several sites.
function previewRestartFlags(target, site) {
  // No owned preview runs: the restart is a start.
  if (!target) return null;
  if (!target.setupLaunchFlags)
    throw setupError(
      'This preview did not record the options it was started with, so a restart could lose some of them. Use Stop, then Start, once. If you started it with options on the command line, start it again there.',
      409,
    );
  const { startupProfileName, dataverseEnabled, dataversePort } = target.setupLaunchFlags;
  const launchFlags = mirageRestartFlags(
    'Mirage',
    { startupProfileName, dataverseEnabled, dataversePort },
    site?.profiles,
  );
  if (!launchFlags)
    throw setupError(
      'The startup profile or listener settings have changed. Check the preview before restarting it.',
      409,
    );
  return launchFlags.length || target.setupLaunchFlags.launchPortals === 'selected' ? { launchFlags } : null;
}
/** The folder options that the preview was started with, or null when a path cannot be written into a command. */
function folderOptions(runtime) {
  const words = [];
  for (const [option, file] of [
    ['repo', runtime.explicitRepo],
    ['source', runtime.explicitSource],
  ]) {
    if (!file) continue;
    // Do not generate a partial command or copy shell metacharacters from a path into one.
    if (!/^[\w./:\\ -]+$/.test(file)) return null;
    words.push('--' + option, file);
  }
  return words;
}
/** The command that restarts the running preview with the saved configuration, run from the configuration folder. */
function restartCommand(runtime, store, value, options) {
  if (runtime.customOrigin) return null;
  const words = [...runtime.command.split(' '), store.kind === 'project' ? '--project' : '--config', store.file];
  if (!runtime.implicitSite) words.push(...siteOption(runtime, store, value));
  const target = value?.sites?.find(({ id }) => id === runtime.site);
  // An environment that the start took by default is left to the configuration again.
  const env = runtime.implicitEnv ? undefined : runtime.env;
  if (env && env !== 'local' && !target?.environments?.[env]) return null;
  if (target?.environments?.[env] && SITE.test(env)) words.push('--env', env);
  const launch = mirageRestartFlags(runtime.product, options, target?.mirage?.profiles);
  if (!launch) return null;
  words.push(...launch);
  const profile = runtime.explicitSourceProfile;
  if (profile && SITE.test(profile)) words.push('--source-profile', profile);
  const folders = folderOptions(runtime);
  if (!folders) return null;
  words.push(...folders);
  return paqviloCommand(words, { cwd: store.directory });
}
// What the restart comparison covers, named in the banner.
const RESTART_SCOPE = {
  Mirage:
    'Mirage runtime settings, sources, Solutions, packs, reference origin, port and startup preset of the running target',
  Lense:
    'the site settings (environments, start page, scope, routes), browser and panel settings Lense loaded, plus the Mirage runtime settings',
};
const loopback = (name) => ['127.0.0.1', 'localhost', '[::1]'].includes(name);
// `mirage dev` serves setup on its own port: the page reads the preview's live views through these read-only GET routes.
// Only a Mirage preview on a loopback origin qualifies; a Lense portalUrl is a live portal and is never contacted.
const LIVE_VIEWS = new Set(['dashboard', 'status', 'packs', 'preflight']);
function liveOrigin(runtime) {
  if (runtime?.product !== 'Mirage' || typeof runtime.portalUrl !== 'string') return null;
  try {
    const url = new URL(runtime.portalUrl);
    return ['http:', 'https:'].includes(url.protocol) && loopback(url.hostname) && !url.username && !url.password
      ? url.origin
      : null;
  } catch {
    return null;
  }
}
function projectPresetView(name, body) {
  if (name === 'packs') return { packs: presetPacks(body) };
  const summary = presetStatus(body);
  if (typeof body?.presetRevision === 'string')
    summary.presetRevision = createHash('sha256').update(body.presetRevision).digest('hex');
  return summary;
}
async function liveView(res, origin, name, query, projectView) {
  if (!origin || !LIVE_VIEWS.has(name))
    return respond(res, 404, { error: { message: 'No running Mirage preview serves this view.' } });
  try {
    query.delete('site');
    query.delete('pid');
    const search = name === 'preflight' && query.size ? `?${query}` : '';
    const upstream = await fetch(`${origin}/_sim/api/${name}${search}`, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(name === 'preflight' ? 120_000 : 10_000),
    });
    if (upstream.status === 404)
      return respond(res, 404, { error: { message: 'This preview does not serve the requested view.' } });
    const body = await upstream.json();
    respond(res, upstream.status, projectView ? projectPresetView(name, body) : body);
  } catch (error) {
    respond(res, 502, {
      error: {
        message: `The running preview did not answer (${error.name === 'TimeoutError' ? 'timeout' : error.message}).`,
      },
    });
  }
}
const respond = (res, status, data) => {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(data));
};
function requestOrigin(req) {
  let origin;
  try {
    origin = new URL(`http://${req.headers.host}`);
  } catch {
    throw setupError('Invalid setup Host.', 403);
  }
  if (
    !loopback(origin.hostname) ||
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash ||
    origin.host !== req.headers.host
  )
    throw setupError('Setup accepts only loopback hosts.', 403);
  const address = req.socket.localAddress;
  /* NOSONAR */ if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address))
    throw setupError('Setup accepts only loopback connections.', 403);
  if (Number(origin.port || 80) !== req.socket.localPort) throw setupError('Incorrect setup port.', 403);
  if (req.headers.origin && req.headers.origin !== origin.origin)
    throw setupError('Cross-origin setup requests are refused.', 403);
  if (req.headers[CONTENT_REQUEST_HEADER] !== undefined)
    throw setupError('Setup requests from exported content are refused.', 403);
  const navigation =
    ['GET', 'HEAD'].includes(req.method) &&
    ['/\u005fsetup', '/\u005fsetup/'].includes(req.url?.split('?')[0]) &&
    req.headers['sec-fetch-mode'] === 'navigate' &&
    !req.headers.origin;
  if (!navigation && req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site']))
    throw setupError('Cross-site setup requests are refused.', 403);
  return origin.origin;
}
async function body(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? ''))
    throw setupError('Send application/json.', 415);
  if (Number(req.headers['content-length']) > 512 * 1024) throw setupError('Setup request exceeds 512 KiB.', 413);
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 512 * 1024) throw setupError('Setup request exceeds 512 KiB.', 413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw setupError('Invalid JSON request.');
  }
}

/** Mount before portal routing/audit/auth. Private fixed assets and same-origin configuration API. */
export async function createSetupHandler(options = {}) {
  const store = options.store ?? new SetupStore(options);
  const csrf = randomBytes(32).toString('hex');
  const runtime = runningRuntime({ ...options, store });
  // Restart drift compares what the preview loaded (store.runtimeIdentity), not the file revision.
  // An identity that cannot be computed makes the comparison unknown (null with a reason), never a silent false.
  const identity = () =>
    store
      .runtimeIdentity(runtime?.site, runtime?.product, {
        ...runtime,
        ...options.startedSelection,
        startupProfileName: options.startupProfileName,
      })
      .then(
        (value) => ({ value }),
        (error) => ({ error: error.message }),
      );
  const initialIdentity = runtime ? await identity() : null;
  const drift = async () => {
    const now = await identity(),
      failure = initialIdentity.error ?? now.error;
    return failure
      ? { restartRequired: null, restartReason: `identity unavailable: ${failure}` }
      : { restartRequired: now.value !== initialIdentity.value, restartReason: null };
  };
  const live = liveOrigin(runtime);
  const commands = commandHints(store);
  const running = (value, state) =>
    runtime
      ? {
          ...runtime,
          ...state,
          liveProxy: Boolean(live),
          restartScope: RESTART_SCOPE[runtime.product] ?? RESTART_SCOPE.Mirage,
          restartCommand: restartCommand(runtime, store, value, options),
        }
      : null;
  const templates = setupTemplates(store.kind),
    catalogue = settingsCatalogue(store.kind);
  // Sites of the last snapshot (id and resolved source folder): the preview list matches running sessions to them.
  let inspection = null;
  let sites = [],
    projectRevision = null,
    sourceRoot = null;
  const remember = (value) => {
    inspection = null;
    sites = (value.sites ?? []).map((site) => {
      const rows = site.sourceChoices?.rows;
      const attached = runtime?.product === 'Mirage' && runtime.site === site.id;
      const choice =
        rows?.find((row) => attached && runtime.env === row.environment) ?? rows?.find((row) => row.active);
      return { id: site.id, sourceDir: site.sourceStatus?.path ?? null, choice, profiles: site.mirage?.profiles };
    });
    sourceRoot = value.settings?.resolvedSourceRoot ?? null;
    projectRevision = store.kind === 'project' && value.settings?.runtime ? value.revision : null;
    return value;
  };
  // Status and Quick setup share an in-flight read. A preview action must inspect its own target.
  const inspect = async ({ forAction = false } = {}) => {
    if (inspection && !forAction) return inspection;
    const pending = store.snapshot();
    inspection = pending;
    try {
      const value = await pending;
      if (inspection === pending) remember(value);
      else if (forAction) throw setupError('The preview selection changed. Refresh before trying again.', 409);
      return value;
    } finally {
      if (inspection === pending) inspection = null;
    }
  };
  const sessions = async (origin) => {
    // Standalone projects have no sites. Check for external edits without inspecting every Solution on each poll.
    if (!sites.length && (!projectRevision || (await configuration.revision()) !== projectRevision))
      await inspect().catch(() => null);
    const serving = live ?? (runtime?.product === 'Mirage' ? origin : null);
    return previewSessions({ kind: store.kind, file: store.file, sites, live: serving });
  };
  // The relay follows the preview this server was started for, else the discovered preview of the requested site.
  const useProjectRelay = (name) => !live && store.kind === 'project' && ['status', 'packs'].includes(name);
  const liveFor = async (site, pid, name) => {
    if (live) return live;
    // A folder can contain several catalogues and profiles. Never choose a target by process order.
    if (!site && store.kind !== 'project') return null;
    const running = await sessions();
    if (!site && running.length !== 1) return null;
    const matches = running.filter((item) => item.site === (site || null) && !item.profileMismatch);
    if (matches.length !== 1) return null;
    const [selected] = matches;
    if (pid && String(selected.pid) !== pid) return null;
    if (useProjectRelay(name) && (runtime || !selected.owned || selected.probe !== 'answered')) return null;
    return liveOrigin({ product: 'Mirage', portalUrl: selected.url });
  };
  // What a preview operation is compared with. A configuration that cannot be read has no identity.
  const configuration = {
    identity: (site) => store.runtimeIdentity(site).catch(() => null),
    revision: () =>
      store.files().then(
        (files) => files.revision,
        () => null,
      ),
  };
  const previewSelection = async (site, action, pid, origin) => {
    if (store.kind === 'project') {
      if (action !== 'restart') return null;
      const project = (await sessions(origin)).find((item) => item.owned && (pid === undefined || item.pid === pid));
      return previewRestartFlags(project);
    }
    const currentSite = sites.find((item) => item.id === site);
    const choice = currentSite?.choice;
    const selected = choice ? { env: choice.environment, profile: choice.current ?? 'default' } : null;
    // A stop during a start ends that start; there is no preview of a source profile to choose yet.
    if (action === 'stop') {
      const current = await previewOperation(store.file, configuration);
      if (current?.cancellable && current.site === site) return selected;
    }
    if (action === 'start') return selected;
    const running = (await sessions(origin)).filter((item) => item.site === site);
    const target = running.find((item) => item.owned && !item.profileMismatch);
    const restart = action === 'restart' ? previewRestartFlags(target, currentSite) : null;
    if (!choice && pid === undefined && !running.some((item) => item.sourceProfile)) return restart;
    if (!target || pid !== target.pid)
      throw setupError('The selected preview changed or is ambiguous. Refresh before stopping it.', 409);
    return {
      ...selected,
      ...restart,
      stop: { pid: target.pid, env: target.env, profile: target.sourceProfile, port: new URL(target.url).port },
    };
  };
  const verified = (req, origin) => {
    const token = req.headers['x-paqvilo-setup-csrf'];
    if (
      req.headers.origin !== origin ||
      typeof token !== 'string' ||
      !/^[a-f0-9]{64}$/.test(token) ||
      !timingSafeEqual(Buffer.from(token), Buffer.from(csrf))
    )
      throw setupError('Reload setup before saving (invalid CSRF token/origin).', 403);
  };
  const snapshot = async (saved) => {
    try {
      const value = saved ? remember(saved) : await inspect();
      const current = running(value, runtime ? await drift() : {});
      return {
        ...value,
        canEdit: true,
        csrf,
        runtime: current,
        guide: guideCommands(runtime, store, value),
        commands,
        stages: setupStages(value, current),
        topology: plannedTopology(value),
        templates,
        settingsCatalogue: catalogue,
      };
    } catch (error) {
      const value = {
        schemaVersion: 1,
        kind: store.kind,
        directory: store.directory,
        version: setupVersion,
        docs: setupDocs,
        ready: false,
        canEdit: false,
        csrf,
        revision: null,
        layers: { shared: { file: store.file, exists: true, text: '' } },
        sites: [],
        settings: {},
        findings: [
          {
            code: 'configuration',
            section: '#advanced',
            message: `${error.message} Repair the selected file path outside setup, then refresh.`,
          },
        ],
      };
      value.runtime = running(value, {
        restartRequired: null,
        restartReason: `identity unavailable: ${error.message}`,
      });
      return {
        ...value,
        guide: guideCommands(runtime, store, value),
        commands,
        stages: setupStages(value, value.runtime),
        topology: plannedTopology(value),
        templates,
        settingsCatalogue: catalogue,
      };
    }
  };
  /* NOSONAR: Preserve synchronous error handling and the original request response ordering. */ return async (
    req,
    res,
  ) /* NOSONAR */ => {
    const pathname = req.url?.split('?')[0];
    if (!/^\/_setup(?:\/|$)/.test(pathname ?? '')) return false;
    try {
      const origin = requestOrigin(req);
      if (pathname === '/_setup' && ['GET', 'HEAD'].includes(req.method)) {
        res.writeHead(302, { Location: '/_setup/', 'Cache-Control': 'no-store' });
        res.end();
        return true;
      }
      const file = asset(pathname);
      const content =
        file && ['GET', 'HEAD'].includes(req.method)
          ? await fs.readFile(new URL(file, import.meta.url)).catch(() => null)
          : null;
      if (content) {
        const type = TYPES[file.split('.').pop()];
        res.writeHead(200, {
          'Content-Type': `${type}; charset=utf-8`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy':
            "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        });
        res.end(req.method === 'HEAD' ? undefined : content);
        return true;
      }
      if (pathname === '/_setup/api/status' && req.method === 'GET') respond(res, 200, await snapshot());
      else if (pathname.startsWith('/_setup/api/runtime/') && req.method === 'GET') {
        const query = new URLSearchParams(req.url.slice(pathname.length));
        const name = pathname.slice('/_setup/api/runtime/'.length);
        await liveView(
          res,
          await liveFor(query.get('site'), query.get('pid'), name),
          name,
          query,
          useProjectRelay(name),
        );
      } else if (pathname === '/_setup/api/quick' && req.method === 'GET') {
        // Quick setup: the exports found in the project folder, written as the configuration would write them.
        const value = await inspect();
        const candidates = await exportCandidates({
          directory: path.dirname(store.file),
          sourceRoot: value.settings?.resolvedSourceRoot ?? path.dirname(store.file),
        });
        // A new configuration gets one free local address per website found (8787, 8788, … when free), and the Web API its own.
        const ports = value.layers?.shared?.exists ? [] : await localPorts(Math.max(1, candidates.portals.length));
        respond(res, 200, {
          candidates,
          ...(value.layers?.shared?.exists
            ? { port: null }
            : { port: ports[0], ports, apiPort: (await localPorts(1, ports, 8790))[0] }),
        });
      } else if (pathname === '/_setup/api/port' && req.method === 'GET') {
        // A local port for another project: free on this computer and not already given to a project of this configuration.
        const value = await store.snapshot();
        respond(res, 200, {
          port: (
            await localPorts(
              1,
              (value.sites ?? []).flatMap((site) => [
                site.mirage?.port,
                site.projectPort,
                site.effectiveMirage?.dataverse?.port,
              ]),
            )
          )[0],
        });
      } else if (pathname === '/_setup/api/folders' && req.method === 'GET') {
        // Quick setup folder picker: folder names and what they hold, read-only; the page chooses, the configuration API saves.
        if (!sourceRoot && store.kind !== 'project') await inspect().catch(() => null);
        respond(
          res,
          200,
          await listFolders({
            directory: path.dirname(store.file),
            sourceRoot: sourceRoot ?? path.dirname(store.file),
            folder: new URLSearchParams(req.url.slice(pathname.length)).get('path'),
            files: new URLSearchParams(req.url.slice(pathname.length)).get('files'),
          }),
        );
      } else if (pathname === '/_setup/api/preview' && req.method === 'GET')
        respond(res, 200, {
          sessions: await sessions(origin),
          operation: await previewOperation(store.file, configuration),
        });
      else if (pathname === '/_setup/api/preview' && req.method === 'POST') {
        verified(req, origin);
        const { action, site = null, pid } = await body(req);
        await inspect({ forAction: true });
        if (store.kind !== 'project' && !sites.some((item) => item.id === site))
          throw setupError('Choose a configured target to run.');
        respond(res, 202, {
          operation: await runPreviewOperation({
            kind: store.kind,
            file: store.file,
            site: store.kind === 'project' ? null : site,
            selection: await previewSelection(site, action, pid, origin),
            configuration,
            action,
          }),
        });
      } else if (pathname === '/_setup/api/config' && req.method === 'POST') {
        verified(req, origin);
        const saved = await store.save(await body(req));
        respond(res, 200, await snapshot(saved));
      } else respond(res, 404, { error: { message: 'Unknown setup endpoint.' } });
    } catch (error) {
      respond(res, error.status ?? 400, { error: { message: error.message } });
    }
    return true;
  };
}

export async function startSetupServer({ port = 0, ...options } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw setupError('Setup port must be 0–65535.');
  const handler = await createSetupHandler(options);
  const server = keepIdleConnections(
    http.createServer((req, res) => {
      handler(req, res)
        .then((handled) => {
          if (!handled) respond(res, 404, { error: { message: 'Open /_setup/.' } });
        })
        .catch(() => {
          if (!res.headersSent) respond(res, 500, { error: { message: 'Setup request failed.' } });
        });
    }),
  );
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
  } catch (error) {
    server.close();
    const refused = windowsRefusal(port, error.code);
    if (refused) error.message = `${refused} Choose another --port; 0 picks a free one.`;
    throw error;
  }
  return {
    url: `http://127.0.0.1:${server.address().port}/_setup/`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}
