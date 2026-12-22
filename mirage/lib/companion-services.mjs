// Startup-profile services are trusted local processes. Keep credentials out of configuration, output and state.
import { isDeepStrictEqual } from 'node:util';
import { companionEnvironment } from './companion-environment.mjs';
import { captureCompanionStderr } from './companion-stderr.mjs';
import { pluginOutboundSettings } from './config-keys.mjs';
import { companionCredentials, secretMarker } from './companion-credentials.mjs';
import os from 'node:os';
import path from 'node:path';
import { startCodeAppDevServers } from '../../lense/code-app-dev-servers.mjs';
import { takeWriterLock, releaseWriterLock } from './transactional-files.mjs';
import { holdLoopbackPort } from './loopback-port.mjs';

const inherited =
  /^(?:PATH|PATHEXT|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|SystemRoot|ComSpec|TMPDIR|TEMP|TMP|DOTNET_ROOT|LANG|TZ)$/i;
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
    /\$\{(?:([\w-]+)\.)?(origin|clientId|clientSecret|tenantId|authorityUrl|storageConnectionString|serviceBusConnectionString)\}/g,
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

function serviceApp(service, urls, owner, context, revocations, plan) {
  const { devServer, name } = service;
  const url = urls.get(name);
  const credentials = companionCredentials(service, context, revocations);
  const resolve = (value) => resolveTemplate(value, urls, name);
  const environment = (value) =>
    resolveTemplate(value, urls, name, {
      clientId: credentials.MIRAGE_CLIENT_ID,
      clientSecret: credentials.MIRAGE_CLIENT_SECRET,
      tenantId: context.dataverse?.tenantId,
      authorityUrl: context.dataverse?.authority,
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
  return { ...service, localAppUrl: url.href, devServer: { ...devServer, env } };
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

export async function startCompanions(services, context) {
  const reservations = new Set(),
    revocations = [];
  const controller = new AbortController();
  const cancel = () => controller.abort();
  let supervisor, detach, closing;
  const close = () =>
    (closing ??= (async () => {
      try {
        await supervisor?.close();
      } finally {
        for (const revoke of revocations) revoke();
        await detach?.();
      }
    })());
  const unexpectedExit = () => {
    if (controller.signal.aborted) return;
    cancel();
    context.onFailure();
    if (detach) void close().catch(context.onRestoreFailure);
  };
  if (context.handleSignals) {
    process.once('SIGINT', cancel);
    process.once('SIGTERM', cancel);
  }
  try {
    let plan;
    try {
      plan = await prepare(services, reservations, context, controller.signal, revocations);
      supervisor = await startCodeAppDevServers(plan.apps, {
        reuse: false,
        signal: controller.signal,
        inheritedEnv: Object.fromEntries(Object.entries(process.env).filter(([key]) => inherited.test(key))),
        releaseReservation: (app) => app.reservation?.launch(),
        output: null,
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
    return { close };
  } catch (error) {
    await close();
    throw error;
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}
