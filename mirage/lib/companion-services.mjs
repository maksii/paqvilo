// Startup-profile services are trusted local processes. Keep credentials out of configuration, output and state.
import { isDeepStrictEqual } from 'node:util';
import { companionEnvironment } from './companion-environment.mjs';
import { captureCompanionStderr } from './companion-stderr.mjs';
import { looksSecret } from './companion-redaction.mjs';
import { nameChoices } from './close-matches.mjs';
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

const DATAVERSE = 'Switch on dataverse.enabled for the site or the profile.';
const APPLICATION = 'Set clientId (a local confidential application) and entraAuthority: local on this service.';
const azureEndpoints = (part) =>
  `Switch on providers.azureEndpoints, with its ${part} endpoints, for the site or the profile.`;
// The identity values a setting can name, each with what to do when the runtime has none.
const IDENTITY = new Map([
  ['clientId', APPLICATION],
  ['clientSecret', APPLICATION],
  ['tenantId', DATAVERSE],
  ['authorityUrl', DATAVERSE],
  ['dataverseOrigin', DATAVERSE],
  ['storageConnectionString', azureEndpoints('storage')],
  ['serviceBusConnectionString', azureEndpoints('Service Bus')],
]);
const SECRETS = new Set(['clientSecret', 'storageConnectionString', 'serviceBusConnectionString']);
// ${name} or ${service.name}. A second $ before it, as in $${name}, writes the text ${name} itself.
const PLACEHOLDER = /\$?\$\{(?:([\w-]+)\.)?([a-z_]\w*)\}/gi;
const ESCAPE = '$${';
// An environment variable, written for a shell or for the program that reads the setting.
const SHELL_NAME = /^[A-Z_][A-Z\d_]*$/;

/** The refusal of a placeholder that Mirage does not know; `scope` is described at resolveTemplate. */
function unknownPlaceholder(text, setting, { name, urls, secrets }) {
  const identity = Array.from(IDENTITY.keys()).filter((field) => secrets || !SECRETS.has(field));
  const known = ['origin', ...identity, ...Array.from(urls.keys(), (service) => service + '.origin')];
  const choices = nameChoices(text.slice(2, -1), known, 'placeholders');
  return new Error(
    `Unknown placeholder ${text} in ${setting} of companion service ${name}. ${choices} ` +
      `Write $${text} for the text ${text} itself.`,
  );
}

/** The value of the identity placeholder `text`, or the refusal that says what to do about it. */
function identityValue(text, { key, field }, setting, { name, identity, secrets }) {
  const at = `${setting} of companion service ${name}`;
  if (key)
    throw new Error(
      `Unknown placeholder ${text} in ${at}. Write \${${field}}: only origin takes the name of a service.`,
    );
  if (SECRETS.has(field) && !secrets)
    throw new Error(`${text} in ${at} is a secret. Only env and environmentVariables of a service take it.`);
  if (!identity[field]) throw new Error(`Unavailable companion identity ${text} in ${at}. ${IDENTITY.get(field)}`);
  return identity[field];
}

function interpolate(value, setting, scope) {
  const { name, urls, onKept } = scope;
  // Substitute once: neither a supplied credential nor an interpolated URL is itself a template.
  return value.replace(PLACEHOLDER, (text, key, field) => {
    if (text.startsWith(ESCAPE)) return text.slice(1);
    if (field === 'origin') {
      const url = urls.get(key ?? name);
      if (!url) throw unknownPlaceholder(text, setting, scope);
      return url.origin;
    }
    if (IDENTITY.has(field)) return identityValue(text, { key, field }, setting, scope);
    if (key || !SHELL_NAME.test(field)) throw unknownPlaceholder(text, setting, scope);
    onKept(text, setting);
    return text;
  });
}
function merge(target, entries) {
  for (const [key, value] of Object.entries(entries)) {
    if (Object.hasOwn(target, key) && !isDeepStrictEqual(target[key], value))
      throw new Error('Conflicting companion overrides for ' + key + '.');
    target[key] = value;
  }
}

/**
 * `value` with the placeholders of every text in it replaced. `setting` is its place in the service. `scope` has the
 * `name` of the service, the `urls` of the services by name, the `identity` values, `secrets` where the setting takes
 * those that are secret, and `onKept(text, setting)`, which hears of each ${VARIABLE} that stays as it is.
 */
function resolveTemplate(value, setting, scope) {
  if (typeof value === 'string') return interpolate(value, setting, scope);
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((entry, index) => resolveTemplate(entry, `${setting}[${index}]`, scope));
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, resolveTemplate(entry, `${setting}.${key}`, scope)]),
  );
}
// Whether resolveTemplate puts the value of `field` into this text.
const usesPlaceholder = (template, field) => template.replaceAll(ESCAPE, '').includes(`\${${field}}`);

function shellVariableKept(context, name) {
  return (text, setting) =>
    context.diagnostic?.({
      code: 'COMPANION_VARIABLE_NOT_REPLACED',
      message:
        `Companion service ${name} gets ${text} in ${setting} as it is written: Mirage does not replace environment ` +
        `variables. Write $${text} if that is intended, or forward the variable with passEnv.`,
    });
}

/** The user's word in `plainEnv` decides; a name in it that is a likely mistake is reported, never its value. */
function reportPlainSecrets({ name, plainEnv = [] }, env, context) {
  const secret = plainEnv.filter((key) => looksSecret(key, env[key]));
  if (secret.length)
    context.diagnostic?.({
      code: 'COMPANION_PLAIN_SECRET',
      message:
        `Companion service ${name}: plainEnv shows ${secret.join(', ')} in its log and error output, but the name or ` +
        'the value looks like a secret. Remove it from plainEnv unless it is none.',
    });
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
  const identity = {
    clientId: credentials.MIRAGE_CLIENT_ID,
    clientSecret: credentials.MIRAGE_CLIENT_SECRET,
    tenantId: context.dataverse?.tenantId,
    authorityUrl: context.dataverse?.authority,
    dataverseOrigin: context.dataverse?.origin,
    storageConnectionString: context.azure?.MIRAGE_AZURE_STORAGE_CONNECTION_STRING,
    serviceBusConnectionString: context.azure?.MIRAGE_SERVICEBUS_CONNECTION_STRING,
  };
  const scope = { name, urls, identity, onKept: shellVariableKept(context, name) };
  const resolve = (value, setting) => resolveTemplate(value, setting, scope);
  // Secrets go only into variables: those of the process and those of the organization.
  const environment = (value, setting) => resolveTemplate(value, setting, { ...scope, secrets: true });
  merge(plan.values, environment(service.environmentVariables, 'environmentVariables'));
  for (const [schema, template] of Object.entries(service.environmentVariables)) {
    const field = [...SECRETS].find((secret) => template && usesPlaceholder(template, secret));
    if (field) plan.secretBindings.set(schema, { secret: identity[field], value: plan.values[schema] });
  }
  merge(plan.rules, service.pluginRules);
  merge(plan.operations, resolve(service.operations, 'operations'));
  for (const { from, to } of service.rewrites) plan.rewrites.push({ from, to: resolve(to, 'the rewrite of ' + from) });
  const declared = { ...companionEnvironment(service), ...environment(devServer.env, 'env') };
  reportPlainSecrets(service, declared, context);
  const env = {
    ...declared,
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
  const logFileOf = (app) => path.resolve(context.stateDir, app.logPath);
  const nextStep = (app) => {
    if (app.logPath) return `Its output is in ${logFileOf(app)}.`;
    const lastLines = app.captureStderr
      ? ''
      : ', or captureStderr: true to see its last error lines when a start fails';
    return `Set logFile: true on the service to keep its output${lastLines}.`;
  };
  const unexpectedExit = (failure) => {
    if (controller.signal.aborted) return;
    cancel();
    context.onFailure(failure);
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
        nextStep,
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
          plan.apps.filter((app) => app.owner === owner && app.logPath).map((app) => [app.name, logFileOf(app)]),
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
