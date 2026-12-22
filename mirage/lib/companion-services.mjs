// Startup-profile services are trusted local processes. Keep credentials out of configuration, output and state.
import { isDeepStrictEqual } from 'node:util';
import { companionEnvironment } from './companion-environment.mjs';
import { captureCompanionStderr } from './companion-stderr.mjs';
import { companionLogs } from './companion-log.mjs';
import { effectiveRewrites, pluginOutboundSettings } from './config-keys.mjs';
import { outboundGuard, proxyVariables } from './outbound-guard.mjs';
import { companionCredentials, secretMarker } from './companion-credentials.mjs';
import os from 'node:os';
import path from 'node:path';
import { startCodeAppDevServers } from '../../lense/code-app-dev-servers.mjs';
import { childGroupRecorder, endLeftoverGroups } from '../../lense/child-groups.mjs';
import { onShutdownSignals } from '../../lense/signal-forwarding.mjs';
import { takeWriterLock, releaseWriterLock } from './transactional-files.mjs';
import { holdLoopbackPort } from './loopback-port.mjs';
import { keepFolder } from './start-writes.mjs';

// What a companion takes from the environment of its runtime; the case is ignored. Every other name stays out, since a
// shell can hold feed credentials, tokens and connection strings. On Windows, Node itself adds SystemDrive, windir and
// USERNAME to a child.
const INHERITED = new Set(
  [
    // Finding and running commands.
    ['PATH', 'PATHEXT', 'SystemRoot', 'ComSpec'],
    // The user's folders and the temporary folder.
    ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMPDIR', 'TEMP', 'TMP'],
    // Program folders: NuGet fails without them, PowerShell finds its modules there, and a 32-bit child derives its own.
    ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData'],
    // The machine: MSBuild takes the steps of another system without OS, and Python reads the processor here.
    ['OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS'],
    // Where .NET and the restored packages are.
    ['DOTNET_ROOT', 'NUGET_PACKAGES'],
    // Language and time zone.
    ['LANG', 'TZ'],
  ]
    .flat()
    .map((name) => name.toUpperCase()),
);
const closeListener = (listener) => new Promise((resolve) => listener.close(resolve));

// Hold the TCP reservation until spawn. The child binds the port only after close(): the port lies outside the range the
// system assigns to other sockets, and the per-port lock keeps it from another profile that starts at the same time.
async function reserve(signal) {
  for (;;) {
    signal.throwIfAborted();
    const listener = await holdLoopbackPort();
    const { port } = listener.address();
    const file = path.join(os.tmpdir(), 'paqvilo-companion-' + port);
    let lock;
    try {
      lock = await takeWriterLock(file);
      if (!lock.busy)
        return {
          port,
          async launch() {
            await closeListener(listener);
            return true;
          },
          async close() {
            if (listener.listening) await closeListener(listener);
            await releaseWriterLock(file, lock);
          },
        };
    } finally {
      if (!lock || lock.busy) await closeListener(listener);
    }
  }
}

function interpolate(value, urls, name, identity) {
  // Substitute once: neither a supplied credential nor an interpolated URL is itself a template.
  return value.replace(
    /\$\{(?:([\w-]+)\.)?(origin|clientId|clientSecret|tenantId|authorityUrl|dataverseOrigin|storageConnectionString|serviceBusConnectionString)\}/g,
    (_, key, field) => {
      if (field !== 'origin') {
        if (key || !identity?.[field])
          throw new Error('Unavailable companion identity in service ' + name + ': ' + field);
        return identity[field];
      }
      const url = urls.get(key ?? name);
      if (!url) throw new Error('Unknown companion origin in service ' + name + '.');
      return url.origin;
    },
  );
}
function merge(target, entries) {
  for (const [key, value] of Object.entries(entries)) {
    if (Object.hasOwn(target, key) && !isDeepStrictEqual(target[key], value))
      throw new Error('Conflicting companion overrides for ' + key + '.');
    target[key] = value;
  }
}

function resolveTemplate(value, urls, name, identity) {
  if (typeof value === 'string') return interpolate(value, urls, name, identity);
  if (!value || typeof value !== 'object') return value;
  const resolve = (entry) => resolveTemplate(entry, urls, name, identity);
  if (Array.isArray(value)) return value.map(resolve);
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, resolve(entry)]));
}

// Service names are unique within a site, so the default path names both.
function logPathOf({ name, logFile }, { site }) {
  if (logFile !== true) return logFile;
  const folder = site ? [site.replace(/[^\w.-]/g, '_')] : [];
  return path.join('mirage', 'companions', ...folder, name + '.log');
}

function serviceApp(service, urls, owner, context, revocations, plan) {
  const { devServer, name } = service;
  const url = urls.get(name);
  const credentials = companionCredentials(service, context, revocations);
  const dataverseOrigin = context.dataverse?.origin;
  const resolve = (value) => resolveTemplate(value, urls, name, { dataverseOrigin });
  const environment = (value) =>
    resolveTemplate(value, urls, name, {
      clientId: credentials.MIRAGE_CLIENT_ID,
      clientSecret: credentials.MIRAGE_CLIENT_SECRET,
      tenantId: context.dataverse?.tenantId,
      authorityUrl: context.dataverse?.authority,
      dataverseOrigin,
      storageConnectionString: context.azure?.MIRAGE_AZURE_STORAGE_CONNECTION_STRING,
      serviceBusConnectionString: context.azure?.MIRAGE_SERVICEBUS_CONNECTION_STRING,
    });
  merge(plan.values, environment(service.environmentVariables));
  for (const [schema, template] of Object.entries(service.environmentVariables)) {
    const secret = Object.entries({
      clientSecret: credentials.MIRAGE_CLIENT_SECRET,
      storageConnectionString: context.azure?.MIRAGE_AZURE_STORAGE_CONNECTION_STRING,
      serviceBusConnectionString: context.azure?.MIRAGE_SERVICEBUS_CONNECTION_STRING,
    }).find(([field]) => template?.includes(`\${${field}}`))?.[1];
    if (secret) plan.secretBindings.set(schema, { secret, value: plan.values[schema] });
  }
  merge(plan.rules, service.pluginRules);
  merge(plan.operations, resolve(service.operations));
  for (const { from, to } of service.rewrites) plan.rewrites.push({ from, to: resolve(to) });
  const env = {
    ...companionEnvironment(service),
    ...environment(devServer.env),
    ...(service.dynamic && { PORT: url.port }),
    MIRAGE_COMPANION_ORIGIN: url.origin,
    MIRAGE_ORIGIN: owner.admin,
    ...(service.admin && { MIRAGE_CSRF: owner.csrf }),
    MIRAGE_PORTAL_ORIGIN: owner.portal,
    MIRAGE_DATAVERSE_ORIGIN: context.dataverse?.origin ?? '',
    MIRAGE_AUTHORITY_URL: context.dataverse?.authority ?? '',
    MIRAGE_TENANT_ID: context.dataverse?.tenantId ?? '',
    ...context.azure,
    ...credentials,
  };
  return {
    ...service,
    owner,
    localAppUrl: url.href,
    devServer: { ...devServer, env },
    ...(service.logFile && { logPath: logPathOf(service, owner) }),
  };
}

// The organization has one ordered outbound policy. Resolve canonical URL prefixes before launching
// a child so neither an alias of the same URL nor a second portal can silently shadow another service.
function companionRewrites(rewrites) {
  const destinations = new Map();
  for (const { from, to } of pluginOutboundSettings({ rewrites }).rewrites) {
    if (destinations.has(from) && destinations.get(from) !== to)
      throw new Error('Conflicting companion rewrites for the same URL prefix.');
    destinations.set(from, to);
  }
  return Array.from(destinations, ([from, to]) => ({ from, to }));
}

async function prepare(services, reservations, context, signal, revocations) {
  const plan = {
    apps: [],
    secretBindings: new Map(),
    values: Object.create(null),
    rules: Object.create(null),
    operations: Object.create(null),
    rewrites: [],
    local: services.some((service) => service.entraAuthority),
  };
  // Each portal owns its service names and credentials. All portals share the organization overrides.
  for (const owner of context.portals ?? [{ ...context, services }]) {
    const urls = new Map(),
      scoped = [];
    for (const service of owner.services) {
      const url = new URL(service.localAppUrl);
      const reservation = service.dynamic ? await reserve(signal) : null;
      if (reservation) {
        reservations.add(reservation);
        url.port = reservation.port;
      }
      urls.set(service.name, url);
      scoped.push({ ...service, reservation });
    }
    for (const service of scoped) plan.apps.push(serviceApp(service, urls, owner, context, revocations, plan));
  }
  // Compare the resolved values for conflicts before replacing secret-bearing values with inert markers.
  for (const schema of plan.secretBindings.keys()) plan.values[schema] = secretMarker;
  plan.rewrites = companionRewrites(plan.rewrites);
  return plan;
}

/** Switches the guard on for the services that ask for it. Returns it, or undefined when none does. */
function guardOutbound(plan, context) {
  const guarded = plan.apps.filter((app) => app.outbound);
  if (!guarded.length) return undefined;
  const guard = outboundGuard(effectiveRewrites(context.outboundPolicy(plan), context.dataverse?.origin));
  for (const { name, devServer } of guarded) {
    const proxies = proxyVariables(devServer.env);
    if (proxies.length)
      context.diagnostic?.({
        code: 'COMPANION_PROXY_IGNORED',
        message:
          `Companion service ${name} does not get ${proxies.join(', ')}: outbound: loopback-only allows no proxy, ` +
          'because a proxy forwards requests to other hosts.',
      });
    devServer.env = guard.environment(devServer.env, devServer.command, (text) =>
      context.diagnostic?.({
        code: 'COMPANION_OUTBOUND_NOT_BLOCKED',
        message: `Companion service ${name}: outbound: loopback-only cannot block a part of it: ${text}.`,
      }),
    );
  }
  return guard;
}

// A start that fails takes the folder of the records away again.
function recordedGroups(stateDir) {
  const groups = childGroupRecorder(stateDir);
  if (groups.folder) keepFolder(groups.folder);
  return groups;
}

export async function startCompanions(services, context) {
  const reservations = new Set(),
    revocations = [];
  const controller = new AbortController();
  const cancel = () => controller.abort();
  // Whoever cancelled the start learns the reason it gave.
  const cancelled = () => controller.abort(context.signal.reason);
  let supervisor,
    detach,
    closing,
    logs,
    guard,
    running = 0;
  const close = () =>
    (closing ??= (async () => {
      try {
        await supervisor?.close();
        running = 0;
      } finally {
        for (const revoke of revocations) revoke();
        guard?.close();
        await detach?.();
      }
    })());
  const unexpectedExit = () => {
    if (controller.signal.aborted) return;
    cancel();
    context.onFailure();
    if (detach) void close().catch(context.onRestoreFailure);
  };
  const releaseSignals = context.handleSignals ? onShutdownSignals(cancel) : () => {};
  // The start was cancelled, or the runtime was closed during it; once the services run, only close() stops them.
  context.signal?.addEventListener('abort', cancelled, { once: true });
  if (context.signal?.aborted) cancelled();
  try {
    let plan;
    try {
      // Services of a killed runtime can still hold a fixed port of this group.
      if (context.stateDir) await endLeftoverGroups(context.stateDir);
      plan = await prepare(services, reservations, context, controller.signal, revocations);
      logs = companionLogs(plan.apps, context.portals ?? [context], context.stateDir);
      guard = guardOutbound(plan, context);
      supervisor = await startCodeAppDevServers(plan.apps, {
        reuse: false,
        kind: 'Companion service',
        signal: controller.signal,
        inheritedEnv: Object.fromEntries(
          Object.entries(process.env).filter(([key]) => INHERITED.has(key.toUpperCase())),
        ),
        releaseReservation: (app) => app.reservation?.launch(),
        output: null,
        captureOutput: logs.capture,
        groups: recordedGroups(context.stateDir),
        captureStderr: (app, stream) => captureCompanionStderr(app, stream, plan.apps, context.portals ?? [context]),
        onFailure: unexpectedExit,
      });
    } finally {
      // If releasing a reservation fails, the outer catch still owns and stops every launched process.
      await Promise.all([...reservations.values()].map((item) => item.close()));
    }
    controller.signal.throwIfAborted();
    detach = await context.attach(plan);
    controller.signal.throwIfAborted();
    running = plan.apps.length;
    return {
      close,
      /** The services that have not been stopped yet. */
      running: () => running,
      /** The log files of the services that belong to one portal, by service name. */
      logFiles: (owner) =>
        Object.fromEntries(
          plan.apps
            .filter((app) => app.owner === owner && app.logPath)
            .map((app) => [app.name, path.resolve(context.stateDir, app.logPath)]),
        ),
    };
  } catch (error) {
    await close();
    // Each child closes its own file; this releases the ones of services that never started.
    logs?.close();
    throw error;
  } finally {
    context.signal?.removeEventListener('abort', cancelled);
    releaseSignals();
  }
}
