// Startup-profile services are trusted local processes. Keep credentials out of configuration, output and state.
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startCodeAppDevServers } from '../../lense/code-app-dev-servers.mjs';
import { takeWriterLock, releaseWriterLock } from './transactional-files.mjs';

const inherited =
  /^(?:PATH|PATHEXT|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|SystemRoot|ComSpec|TMPDIR|TEMP|TMP|DOTNET_ROOT|LANG|TZ)$/i;
const closeListener = (listener) => new Promise((resolve) => listener.close(resolve));

// Hold the TCP reservation until spawn. The per-port lock also covers the handoff from close() to the child's
// listen(), when another simultaneously starting profile could otherwise be assigned that same ephemeral port.
async function reserve(signal) {
  for (;;) {
    signal.throwIfAborted();
    const listener = net.createServer((socket) => socket.destroy());
    await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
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

function credentials(service, { dataverse, applications }) {
  if (service.entraAuthority && !dataverse)
    throw new Error('Companion entraAuthority requires the local Dataverse API listener.');
  if (!service.clientId) return {};
  const app = applications.find((candidate) => candidate.appId === service.clientId.toLowerCase());
  const secret = app?.secretEnvironmentVariable && process.env[app.secretEnvironmentVariable];
  if (!secret)
    throw new Error('Companion clientId requires a seeded local application with secretEnvironmentVariable set.');
  return { MIRAGE_CLIENT_ID: app.appId, MIRAGE_CLIENT_SECRET: secret };
}

function interpolate(value, urls, name) {
  return value.replace(/\$\{(?:([\w-]+)\.)?origin\}/g, (_, key) => {
    const url = urls.get(key ?? name);
    if (!url) throw new Error('Unknown companion origin in service ' + name + '.');
    return url.origin;
  });
}
function merge(target, entries) {
  for (const [key, value] of Object.entries(entries)) {
    if (Object.hasOwn(target, key) && target[key] !== value)
      throw new Error('Conflicting companion overrides for ' + key + '.');
    target[key] = value;
  }
}

function launchPlan(services, urls, context) {
  const values = Object.create(null),
    rules = Object.create(null),
    rewrites = [];
  const apps = services.map((service) => {
    const { devServer, name } = service;
    const url = urls.get(name);
    const expand = (text) => interpolate(text, urls, name);
    const resolve = (entries) =>
      Object.fromEntries(Object.entries(entries ?? {}).map(([key, value]) => [key, expand(value)]));
    merge(values, resolve(service.environmentVariables));
    merge(rules, service.pluginRules);
    for (const { from, to } of service.rewrites) rewrites.push({ from, to: expand(to) });
    const env = {
      ...resolve(devServer.env),
      ...(service.dynamic && { PORT: url.port }),
      MIRAGE_COMPANION_ORIGIN: url.origin,
      MIRAGE_ORIGIN: context.admin,
      MIRAGE_CSRF: context.csrf,
      MIRAGE_PORTAL_ORIGIN: context.portal,
      MIRAGE_DATAVERSE_ORIGIN: context.dataverse?.origin ?? '',
      MIRAGE_AUTHORITY_URL: context.dataverse?.authority ?? '',
      ...credentials(service, context),
    };
    return { ...service, localAppUrl: url.href, devServer: { ...devServer, env } };
  });
  return { apps, values, rules, rewrites, local: services.some((service) => service.entraAuthority) };
}

async function prepare(services, reservations, context, signal) {
  const urls = new Map();
  for (const service of services) {
    const url = new URL(service.localAppUrl);
    if (service.dynamic) {
      const reservation = await reserve(signal);
      reservations.set(service.name, reservation);
      url.port = reservation.port;
    }
    urls.set(service.name, url);
  }
  return launchPlan(services, urls, context);
}

export async function startCompanions(services, context) {
  const reservations = new Map();
  const controller = new AbortController();
  const cancel = () => controller.abort();
  let supervisor, detach, closing;
  const close = () =>
    (closing ??= (async () => {
      try {
        await supervisor?.close();
      } finally {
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
      plan = await prepare(services, reservations, context, controller.signal);
      supervisor = await startCodeAppDevServers(plan.apps, {
        reuse: false,
        signal: controller.signal,
        inheritedEnv: Object.fromEntries(Object.entries(process.env).filter(([key]) => inherited.test(key))),
        releaseReservation: (app) => reservations.get(app.name)?.launch(),
        output: null,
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
