// Startup profiles select a view of one portal and additive data for the shared state.
// This parser runs when reading a catalogue. It never loads a pack or starts a process.
import path from 'node:path';
import { codeAppSettings } from './code-app-settings.mjs';
import { personaStartPath } from './persona-path.mjs';

const id = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]*$/i.test(value);
function map(value, at, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(at + ' must be a mapping.');
  if (fields)
    for (const key of Object.keys(value))
      if (!fields.includes(key)) throw new Error('Unknown setting ' + at + '.' + key);
}
function list(value, at) {
  if (!Array.isArray(value)) throw new Error(at + ' must be a list.');
  return value;
}

function dataset(item, at) {
  map(item, at, ['id', 'pack', 'profile', 'seed', 'counts']);
  if (!id(item.id) || !id(item.pack) || (item.profile !== undefined && !id(item.profile)))
    throw new Error(at + ' requires id, pack and optionally a dataset profile.');
  if (item.seed !== undefined && !Number.isSafeInteger(item.seed) && typeof item.seed !== 'string')
    throw new Error(at + '.seed must be an integer or string.');
  map(item.counts ?? {}, at + '.counts');
  if (Object.values(item.counts ?? {}).some((n) => !Number.isSafeInteger(n) || n < 0))
    throw new Error(at + '.counts must contain non-negative integers.');
  return { profile: item.id, counts: {}, ...item };
}

// Share the command, cwd and environment validation and pinned loopback probes with Code App dev servers.
function companions(services, at, base, outbound) {
  const rewrites = [];
  const apps = list(services, at).map((entry, index) => {
    const field = at + '[' + index + ']';
    map(entry, field, ['name', 'command', 'cwd', 'env', 'timeoutMs', 'readinessUrl', 'rewriteFrom']);
    const { name, readinessUrl, rewriteFrom = [], ...devServer } = entry;
    if (typeof readinessUrl !== 'string' || !URL.canParse(readinessUrl))
      throw new Error(field + '.readinessUrl must be a loopback URL.');
    for (const from of list(rewriteFrom, field + '.rewriteFrom'))
      rewrites.push({ from, to: new URL(readinessUrl).origin + '/' });
    return { name, dir: '.', localAppUrl: readinessUrl, devServer };
  });
  return {
    companionServices: codeAppSettings(apps, at).map((app) => ({ ...app, dir: path.resolve(base ?? '.') })),
    rewrites: outbound({ rewrites }, at).rewrites,
  };
}

export function launchEnvironment(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(label + ' must map schema names to values');
  for (const [name, entry] of Object.entries(value))
    if (!/^[a-z][\w.]*$/i.test(name) || !['string', 'number', 'boolean'].includes(typeof entry))
      throw new Error(label + '.' + name + ' must be a string, number or boolean value');
  return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, String(entry)]));
}

function validateDataverse(value, at) {
  map(value, at, ['enabled', 'port']);
  const { enabled, port } = value;
  if (enabled !== undefined && typeof enabled !== 'boolean') throw new Error(at + '.enabled must be boolean.');
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535))
    throw new Error(at + '.port must be an integer from 0 to 65535.');
}

export function startupProfiles(value, label, base, outbound) {
  map(value, label);
  return Object.fromEntries(
    Object.entries(value).map(([name, profile]) => {
      const at = label + '.' + name;
      if (!id(name)) throw new Error(label + ' requires profile IDs.');
      map(profile, at, [
        'preset',
        'datasets',
        'defaultPersona',
        'startPath',
        'personaGroups',
        'deploymentProfile',
        'environmentVariables',
        'operations',
        'dataverse',
        'companionServices',
      ]);
      for (const key of ['preset', 'defaultPersona', 'deploymentProfile'])
        if (profile[key] !== undefined && !id(profile[key])) throw new Error(at + '.' + key + ' must be an ID.');
      if (profile.startPath !== undefined) personaStartPath(profile.startPath, at + '.startPath');
      if (profile.personaGroups !== undefined) {
        const groups = list(profile.personaGroups, at + '.personaGroups');
        if (!groups.every(id) || new Set(groups).size !== groups.length)
          throw new Error(at + '.personaGroups requires distinct group IDs.');
      }
      const datasets = list(profile.datasets ?? [], at + '.datasets').map((item, index) =>
        dataset(item, at + '.datasets[' + index + ']'),
      );
      if (new Set(datasets.map((item) => item.id)).size !== datasets.length)
        throw new Error(at + '.datasets requires distinct slice IDs.');
      if (profile.dataverse !== undefined) validateDataverse(profile.dataverse, at + '.dataverse');
      if (profile.operations !== undefined) map(profile.operations, at + '.operations');
      const environmentVariables =
        profile.environmentVariables === undefined
          ? undefined
          : launchEnvironment(profile.environmentVariables, at + '.environmentVariables');
      const services = companions(profile.companionServices ?? [], at + '.companionServices', base, outbound);
      return [name, { ...profile, name, datasets, environmentVariables, ...services }];
    }),
  );
}

export function focusPersonas(catalog, profile) {
  if (!profile?.personaGroups) return catalog;
  const order = new Map(profile.personaGroups.map((name, index) => [name, index]));
  const included = (item) => order.has(item.group);
  const personas = catalog.personas.filter(included);
  return {
    ...catalog,
    groups: catalog.groups.filter((group) => order.has(group.id)).sort((a, b) => order.get(a.id) - order.get(b.id)),
    personas,
    scenarios: catalog.scenarios
      .filter(included)
      .filter((scenario) => personas.some((p) => p.key === scenario.persona)),
    other: [],
    total: personas.length,
  };
}

// Keep the effective map stable between mutations. The host memoizes its operation catalogue on this identity.
export function profileOperations(defaults) {
  let previous, merged;
  return (overrides) => {
    if (!defaults) return overrides;
    if (!merged || previous !== overrides) {
      previous = overrides;
      merged = { ...defaults, ...overrides };
    }
    return merged;
  };
}

export async function startCompanions(services, { portal, dataverse, onFailure, handleSignals }) {
  const { startCodeAppDevServers } = await import('../../lense/code-app-dev-servers.mjs');
  const controller = new AbortController();
  const cancel = () => controller.abort();
  // The CLI's ordinary shutdown handlers are installed after the listeners and companions become ready.
  if (handleSignals) {
    process.once('SIGINT', cancel);
    process.once('SIGTERM', cancel);
  }
  try {
    const apps = services.map(({ devServer, ...app }) => ({
      ...app,
      devServer: {
        ...devServer,
        env: {
          ...devServer.env,
          MIRAGE_DATAVERSE_ORIGIN: dataverse?.origin ?? '',
          MIRAGE_AUTHORITY_URL: dataverse?.authority ?? '',
          MIRAGE_PORTAL_ORIGIN: portal,
        },
      },
    }));
    return await startCodeAppDevServers(apps, {
      reuse: false,
      signal: controller.signal,
      output: () => {},
      onFailure: () => {
        controller.abort();
        onFailure();
      },
    });
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}
