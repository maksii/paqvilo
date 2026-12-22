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
  if (typeof item === 'string') item = { id: item };
  map(item, at, ['id', 'pack', 'profile', 'seed', 'counts', 'patchRows', 'groupMetadata', 'additivePermissions']);
  if (!id(item.id) || (item.pack !== undefined && !id(item.pack)) || (item.profile !== undefined && !id(item.profile)))
    throw new Error(at + ' requires a slice ID and valid pack and profile IDs when specified.');
  for (const key of ['patchRows', 'additivePermissions'])
    if (item[key] !== undefined && typeof item[key] !== 'boolean')
      throw new Error(at + '.' + key + ' must be boolean.');
  if (item.groupMetadata !== undefined && !['existing', 'slice'].includes(item.groupMetadata))
    throw new Error(at + '.groupMetadata must be existing or slice.');
  if (item.seed !== undefined && !Number.isSafeInteger(item.seed) && typeof item.seed !== 'string')
    throw new Error(at + '.seed must be an integer or string.');
  map(item.counts ?? {}, at + '.counts');
  if (Object.values(item.counts ?? {}).some((n) => !Number.isSafeInteger(n) || n < 0))
    throw new Error(at + '.counts must contain non-negative integers.');
  return { profile: item.id, counts: {}, ...item };
}

export function profileDatasets(items = [], label = 'startupProfile.datasets') {
  const datasets = list(items, label).map((item, index) => dataset(item, label + '[' + index + ']'));
  if (new Set(datasets.map((item) => item.id)).size !== datasets.length)
    throw new Error(label + ' requires distinct slice IDs.');
  return datasets;
}

function readiness(entry, field) {
  const { port, readinessPath, readinessUrl } = entry;
  if (port === undefined) {
    if (readinessPath !== undefined || typeof readinessUrl !== 'string' || !URL.canParse(readinessUrl))
      throw new Error(field + '.readinessUrl must be a loopback URL, or set port: 0 with readinessPath.');
    return readinessUrl;
  }
  if (port !== 0) throw new Error(field + '.port must be 0 for dynamic allocation.');
  if (
    readinessPath !== undefined &&
    (readinessUrl !== undefined || typeof readinessPath !== 'string' || !readinessPath.startsWith('/'))
  )
    throw new Error(field + '.readinessPath must be an absolute path in place of readinessUrl.');
  const origin = 'http://127.0.0.1:0';
  if (readinessUrl !== undefined && typeof readinessUrl !== 'string')
    throw new Error(field + '.readinessUrl must be a loopback URL.');
  const url = URL.parse(readinessUrl?.replace('${origin}', origin) ?? readinessPath ?? '/', origin);
  if (url?.origin !== origin || url.username || url.password || url.hash)
    throw new Error(field + ' requires a loopback readiness path on ' + origin);
  return url.href;
}

// Compare ignoring case on every platform so the same profile also works on Windows.
const reservedPrefix = /^(?:PAQVILO|MIRAGE|LD|DYLD|COMPLUS|DOTNET_STARTUP|NODE)_/i;
const reservedName =
  /^(?:PORT|__proto__|constructor|prototype|ENV|BASH_ENV|PYTHONPATH|RUBYOPT|PERL5OPT|JAVA_TOOL_OPTIONS|PATH|PATHEXT|COMSPEC|SYSTEMROOT)$/i;

export function companionProcessOptions({ passEnv = [], captureStderr = false, env }, field) {
  if (typeof captureStderr !== 'boolean') throw new Error(field + '.captureStderr must be boolean.');
  const taken = new Set(Object.keys(env ?? {}).map((key) => key.toUpperCase()));
  for (const key of list(passEnv, field + '.passEnv')) {
    if (
      typeof key !== 'string' ||
      !/^[a-z_][a-z0-9_]*$/i.test(key) ||
      reservedPrefix.test(key) ||
      reservedName.test(key)
    )
      throw new Error(field + '.passEnv requires valid, non-reserved environment names.');
    if (taken.has(key.toUpperCase()))
      throw new Error(field + '.passEnv names must be distinct and cannot also be declared in env.');
    taken.add(key.toUpperCase());
  }
  return { passEnv: [...passEnv], captureStderr };
}

function serviceOverrides(entry, field, outbound) {
  const {
    pluginRules = {},
    admin = true,
    operations = {},
    environmentVariables = {},
    entraAuthority,
    clientId,
    rewriteFrom = [],
    pluginOutbound = {},
  } = entry;
  if (entraAuthority !== undefined && entraAuthority !== 'local')
    throw new Error(field + '.entraAuthority must be local.');
  if (clientId !== undefined && (entraAuthority !== 'local' || !id(clientId)))
    throw new Error(field + '.clientId requires a seeded app ID and entraAuthority: local.');
  if (typeof admin !== 'boolean') throw new Error(field + '.admin must be boolean.');
  map(operations, field + '.operations');
  map(pluginRules, field + '.pluginRules');
  if (Object.values(pluginRules).some((flag) => typeof flag !== 'boolean'))
    throw new Error(field + '.pluginRules must map rule IDs to booleans.');
  map(pluginOutbound, field + '.pluginOutbound', ['rewrites']);
  const rewrites = [
    ...list(rewriteFrom, field + '.rewriteFrom').map((from) => ({ from, to: '${origin}/' })),
    ...list(pluginOutbound.rewrites ?? [], field + '.pluginOutbound.rewrites'),
  ];
  // Validate prefixes before launching any command. The concrete targets are checked again after binding.
  outbound(
    {
      rewrites: rewrites.map((rule) => ({
        ...rule,
        to:
          typeof rule?.to === 'string'
            ? rule.to.replace(/\$\{(?:[\w-]+\.)?origin\}/g, 'http://127.0.0.1:0')
            : undefined,
      })),
    },
    field,
  );
  return {
    ...companionProcessOptions(entry, field),
    entraAuthority,
    clientId,
    admin,
    operations,
    pluginRules,
    rewrites,
    environmentVariables: launchEnvironment(environmentVariables, field + '.environmentVariables'),
  };
}

// Share the command, cwd and environment validation and pinned loopback probes with Code App dev servers.
export function companions(services, at, base, outbound) {
  const apps = list(services, at).map((entry, index) => {
    const field = at + '[' + index + ']';
    map(entry, field, [
      'name',
      'command',
      'cwd',
      'env',
      'passEnv',
      'captureStderr',
      'timeoutMs',
      'readinessUrl',
      'readinessPath',
      'port',
      'rewriteFrom',
      'pluginOutbound',
      'entraAuthority',
      'clientId',
      'admin',
      'operations',
      'pluginRules',
      'environmentVariables',
    ]);
    const { name, command, cwd, env, timeoutMs } = entry;
    return { name, dir: '.', localAppUrl: readiness(entry, field), devServer: { command, cwd, env, timeoutMs } };
  });
  return codeAppSettings(apps, at).map((app, index) => ({
    ...app,
    dir: path.resolve(base ?? '.'),
    dynamic: services[index].port === 0,
    ...serviceOverrides(services[index], at + '[' + index + ']', outbound),
  }));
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

// Settings a profile adds to by name; its other settings replace those of the profile it extends.
const MERGED_SETTINGS = ['environmentVariables', 'operations', 'dataverse'];
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** One declared profile with the settings of the profiles it `extends`. */
export function inheritProfile(profiles, name, label, chain = [name]) {
  const at = label + '.' + name;
  map(profiles[name], at);
  const { extends: parent, ...own } = profiles[name];
  if (parent === undefined) return own;
  if (!id(parent)) throw new Error(at + '.extends must be the ID of another profile.');
  if (!Object.hasOwn(profiles, parent))
    throw new Error(
      `${at}.extends names the unknown profile '${parent}'. Profiles: ${Object.keys(profiles).join(', ')}.`,
    );
  if (chain.includes(parent)) throw new Error(`${at}.extends forms a cycle: ${[...chain, parent].join(' -> ')}.`);
  const inherited = inheritProfile(profiles, parent, label, [...chain, parent]);
  const merged = { ...inherited, ...own };
  for (const key of MERGED_SETTINGS)
    if (isMap(inherited[key]) && isMap(own[key])) merged[key] = { ...inherited[key], ...own[key] };
  return merged;
}

export function startupProfiles(value, label, base, outbound) {
  map(value, label);
  return Object.fromEntries(
    Object.keys(value).map((name) => {
      const at = label + '.' + name;
      if (!id(name)) throw new Error(label + ' requires profile IDs.');
      const profile = inheritProfile(value, name, label);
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
      const datasets = profileDatasets(profile.datasets ?? [], at + '.datasets');
      if (profile.dataverse !== undefined) validateDataverse(profile.dataverse, at + '.dataverse');
      if (profile.operations !== undefined) map(profile.operations, at + '.operations');
      const environmentVariables =
        profile.environmentVariables === undefined
          ? undefined
          : launchEnvironment(profile.environmentVariables, at + '.environmentVariables');
      const services = companions(profile.companionServices ?? [], at + '.companionServices', base, outbound);
      return [name, { ...profile, name, datasets, environmentVariables, companionServices: services }];
    }),
  );
}

/**
 * The two catalogues of a profile with `personaGroups`: `focused` for picker lists, and `full` for looking up keys and
 * scenarios and for a picker that shows all groups. `groupFilter` tells a picker what the profile hides.
 */
export function personaViews(catalog, profile) {
  if (!profile?.personaGroups) return { focused: catalog, full: catalog };
  const focused = focusPersonas(catalog, profile);
  const hidden = catalog.enabled ? catalog.total - focused.total : 0;
  return {
    focused: { ...focused, groupFilter: { showingAll: false, hidden } },
    full: { ...catalog, groupFilter: { showingAll: true, hidden } },
  };
}

function focusPersonas(catalog, profile) {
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
