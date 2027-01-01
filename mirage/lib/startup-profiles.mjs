// Startup profiles select a view of one portal and additive data for the shared state.
// This parser runs when reading a catalogue. It never loads a pack or starts a process.
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { nameChoices, expectedKeys } from './close-matches.mjs';
import { codeAppSettings } from './code-app-settings.mjs';
import { companionLogFile } from './companion-log.mjs';
import { nodeHeapSetting, preStartSetting, startupTimeoutSetting } from './launch-settings.mjs';
import { personaStartPath } from './persona-path.mjs';
import { GUID_PATTERN } from './dataverse-settings.mjs';
import { operationKey, operationKeyProblem, operationModeProblem, shownOperationKey } from './operation-keys.mjs';

const DATAVERSE = 'Switch on dataverse.enabled for the site or the profile.';
const APPLICATION = 'Set clientId (a local confidential application) and entraAuthority: local on this service.';
const azureEndpoints = (part) =>
  `Switch on providers.azureEndpoints, with its ${part} endpoints, for the site or the profile.`;
// The identity values a setting can name, each with what to do when the runtime has none.
export const IDENTITY = new Map([
  ['clientId', APPLICATION],
  ['clientSecret', APPLICATION],
  ['tenantId', DATAVERSE],
  ['authorityUrl', DATAVERSE],
  ['dataverseOrigin', DATAVERSE],
  ['storageConnectionString', azureEndpoints('storage')],
  ['serviceBusConnectionString', azureEndpoints('Service Bus')],
]);
// ${name} or ${service.name}. A second $ before it, as in $${name}, writes the text ${name} itself.
export const PLACEHOLDER = /\$?\$\{(?:([\w-]+)\.)?([a-z_]\w*)\}/gi;
export const ESCAPE = '$${';

/** Refuses a placeholder of Mirage in a setting that is used as it is written. */
function refusePlaceholders(value, setting) {
  if (typeof value !== 'string') return;
  for (const [text, , field] of value.matchAll(PLACEHOLDER))
    if (!text.startsWith(ESCAPE) && (field === 'origin' || IDENTITY.has(field)))
      throw new Error(
        `${setting} takes no placeholder: ${text} would be used as it is written. Write the value itself.`,
      );
}

/** The members of the `providers` setting. */
export const PROVIDER_SETTINGS = Object.freeze(['storage', 'routes', 'messaging', 'outbox', 'azureEndpoints']);

const id = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]*$/i.test(value);
function map(value, at, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(at + ' must be a mapping.');
  if (fields)
    for (const key of Object.keys(value))
      if (!fields.includes(key)) throw new Error('Unknown setting ' + at + '.' + key + expectedKeys(fields));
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

/** The port of a companion service: Mirage chooses a free one, unless readinessUrl names the port of the program. */
const companionPort = ({ port, readinessUrl }) => (port === undefined && readinessUrl === undefined ? 0 : port);

function readiness(entry, field) {
  const { readinessPath, readinessUrl } = entry;
  const port = companionPort(entry);
  if (port === undefined) {
    if (typeof readinessUrl === 'string' && readinessUrl.includes('${origin}'))
      throw new Error(field + '.readinessUrl takes ${origin} only with port: 0.');
    if (readinessPath !== undefined)
      throw new Error(field + '.readinessPath belongs to a port that Mirage chooses: remove it or readinessUrl.');
    if (typeof readinessUrl !== 'string' || !URL.canParse(readinessUrl))
      throw new Error(field + '.readinessUrl must be a loopback URL, or leave it out and Mirage chooses a free port.');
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

export function companionProcessOptions(
  { passEnv = [], plainEnv = [], captureStderr = false, stdin = 'ignore', outbound, env },
  field,
) {
  if (typeof captureStderr !== 'boolean') throw new Error(field + '.captureStderr must be boolean.');
  if (!['ignore', 'pipe'].includes(stdin)) throw new Error(field + '.stdin must be ignore or pipe.');
  if (outbound !== undefined && outbound !== 'loopback-only')
    throw new Error(field + '.outbound must be loopback-only.');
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
  const declared = [...Object.keys(env ?? {}), ...passEnv];
  for (const key of list(plainEnv, field + '.plainEnv'))
    if (!declared.includes(key))
      throw new Error(
        `${field}.plainEnv names ${JSON.stringify(key)}, which this service does not declare. ` +
          nameChoices(key, declared, 'names in env and passEnv'),
      );
  return { passEnv: [...passEnv], plainEnv: [...plainEnv], captureStderr, stdin, outbound };
}

const identityVariables =
  /^(?:IDENTITY_ENDPOINT|IDENTITY_HEADER|IMDS_ENDPOINT|AZURE_POD_IDENTITY_AUTHORITY_HOST|AZURE_CLIENT_ID)$/i;
function assertManagedIdentity({ managedIdentity = false, env = {}, passEnv = [] }, field) {
  if (typeof managedIdentity !== 'boolean' && !GUID_PATTERN.test(managedIdentity))
    throw new Error(field + '.managedIdentity must be true or the client ID of a managed identity.');
  const declared = managedIdentity && [...Object.keys(env), ...passEnv].find((key) => identityVariables.test(key));
  if (declared) throw new Error(field + '.managedIdentity sets ' + declared + ': remove it from env and passEnv.');
}

// cwd, logFile and the prefix a rewrite takes are used as they are written.
function refuseWrittenPlaceholders({ cwd, logFile, rewriteFrom = [] }, field, rewrites) {
  refusePlaceholders(cwd, field + '.cwd');
  refusePlaceholders(logFile, field + '.logFile');
  for (const [index, rule] of rewrites.entries()) {
    const own = index - rewriteFrom.length;
    const setting = own < 0 ? `rewriteFrom[${index}]` : `pluginOutbound.rewrites[${own}].from`;
    refusePlaceholders(rule?.from, `${field}.${setting}`);
  }
}

function serviceOverrides(entry, field, outbound) {
  const {
    pluginRules = {},
    admin = true,
    operations = {},
    environmentVariables = {},
    entraAuthority,
    clientId,
    managedIdentity,
    rewriteFrom = [],
    pluginOutbound = {},
  } = entry;
  if (entraAuthority !== undefined && entraAuthority !== 'local')
    throw new Error(field + '.entraAuthority must be local.');
  if (clientId !== undefined && (entraAuthority !== 'local' || !id(clientId)))
    throw new Error(field + '.clientId requires a seeded app ID and entraAuthority: local.');
  assertManagedIdentity(entry, field);
  if (typeof admin !== 'boolean') throw new Error(field + '.admin must be boolean.');
  ruleSwitches(pluginRules, field + '.pluginRules');
  map(pluginOutbound, field + '.pluginOutbound', ['rewrites']);
  const rewrites = [
    ...list(rewriteFrom, field + '.rewriteFrom').map((from) => ({ from, to: '${origin}/' })),
    ...list(pluginOutbound.rewrites ?? [], field + '.pluginOutbound.rewrites'),
  ];
  refuseWrittenPlaceholders(entry, field, rewrites);
  // readinessPath or readinessUrl with a placeholder is replaced at launch, when the values are known.
  const readinessSetting = ['readinessPath', 'readinessUrl'].find((key) => entry[key]?.includes('${'));
  // Validate prefixes before launching any command. The concrete targets are checked again after binding.
  outbound(
    {
      rewrites: rewrites.map((rule) => ({
        ...rule,
        to:
          typeof rule?.to === 'string'
            ? rule.to.replace(/\$\{(?:(?:[\w-]+\.)?origin|dataverseOrigin)\}/g, 'http://127.0.0.1:0')
            : undefined,
      })),
    },
    field,
  );
  return {
    ...companionProcessOptions(entry, field),
    logFile: companionLogFile(entry.logFile, field + '.logFile'),
    entraAuthority,
    clientId,
    ...(managedIdentity && { managedIdentity }),
    admin,
    operations: operationMap(operations, field + '.operations'),
    pluginRules,
    ...(entry.operationGroups && { operationGroups: groupNames(entry.operationGroups, field + '.operationGroups') }),
    rewrites,
    ...(readinessSetting && { readinessTemplate: { setting: readinessSetting, text: entry[readinessSetting] } }),
    environmentVariables: launchEnvironment(environmentVariables, field + '.environmentVariables'),
  };
}

// Share the command, cwd and environment validation and pinned loopback probes with Code App dev servers. A refusal
// names the setting as a service writes it.
function serviceApps(apps, at) {
  try {
    return codeAppSettings(apps, at);
  } catch (error) {
    error.message = error.message
      .replace('].devServer.', '].')
      .replace('].localAppUrl ', '].readinessUrl ')
      .replace('the app directory', 'the default folder of the service');
    throw error;
  }
}

export function companions(services, at, base, outbound) {
  const apps = list(services, at).map((entry, index) => {
    const field = at + '[' + index + ']';
    map(entry, field, [
      'name',
      'command',
      'cwd',
      'env',
      'passEnv',
      'plainEnv',
      'captureStderr',
      'stdin',
      'outbound',
      'logFile',
      'timeoutMs',
      'readinessUrl',
      'readinessPath',
      'port',
      'rewriteFrom',
      'pluginOutbound',
      'entraAuthority',
      'clientId',
      'managedIdentity',
      'admin',
      'operations',
      'operationGroups',
      'pluginRules',
      'environmentVariables',
    ]);
    const { name, command, cwd, env, timeoutMs } = entry;
    return { name, dir: '.', localAppUrl: readiness(entry, field), devServer: { command, cwd, env, timeoutMs } };
  });
  return serviceApps(apps, at).map((app, index) => ({
    ...app,
    dir: path.resolve(base ?? '.'),
    dynamic: companionPort(services[index]) === 0,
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

/** A map of operation keys to local configurations. The runtime checks each configuration against its operation. */
export function operationMap(value, at) {
  map(value, at);
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => {
      const field = at + '.' + shownOperationKey(key);
      const problem = operationKeyProblem(key);
      if (problem) throw new Error(field + ' ' + problem);
      map(entry, field);
      if (typeof entry.mode !== 'string') throw new Error(field + '.mode is required.');
      const refused = operationModeProblem(key, entry.mode);
      if (refused) throw new Error(field + ': ' + refused);
      return [operationKey(key), entry];
    }),
  );
}

function ruleSwitches(value, at) {
  map(value, at);
  if (Object.values(value).some((flag) => typeof flag !== 'boolean'))
    throw new Error(at + ' must map rule IDs to booleans.');
  return value;
}

/** Named sets of operation modes and rule switches that profiles and companion services can share. */
export function operationGroups(value, at) {
  map(value, at);
  return Object.fromEntries(
    Object.entries(value).map(([name, group]) => {
      const label = at + '.' + name;
      if (!id(name)) throw new Error(at + ' requires group IDs.');
      map(group, label, ['operations', 'pluginRules']);
      return [
        name,
        {
          operations: operationMap(group.operations ?? {}, label + '.operations'),
          pluginRules: ruleSwitches(group.pluginRules ?? {}, label + '.pluginRules'),
        },
      ];
    }),
  );
}

function groupNames(value, at) {
  const names = list(value, at);
  if (!names.every(id) || new Set(names).size !== names.length) throw new Error(at + ' requires distinct group IDs.');
  return names;
}

function groupedEntries(names, field, { own, groups, at }) {
  const merged = {},
    from = {};
  for (const name of names)
    for (const [key, value] of Object.entries(groups[name][field])) {
      if (Object.hasOwn(own, key)) continue;
      if (Object.hasOwn(merged, key) && !isDeepStrictEqual(merged[key], value))
        throw new Error(
          `${at}.operationGroups: the groups '${from[key]}' and '${name}' set ${field} '${key}' differently. Set it in ${at}.${field}.`,
        );
      merged[key] = value;
      from[key] = name;
    }
  return { ...merged, ...own };
}

/** A profile or companion service with the entries of the operation groups it names; its own entries win. */
function withOperationGroups(entry, groups, at) {
  const { operationGroups: names, ...own } = entry;
  if (names === undefined) return entry;
  for (const name of names)
    if (!Object.hasOwn(groups, name))
      throw new Error(
        `${at}.operationGroups names the unknown group '${name}'. Groups: ${Object.keys(groups).join(', ') || 'none'}.`,
      );
  const grouped = (field) => groupedEntries(names, field, { own: own[field] ?? {}, groups, at });
  return { ...own, operations: grouped('operations'), pluginRules: grouped('pluginRules') };
}
const servicesWithGroups = (services, groups, at) =>
  services.map((service, index) => withOperationGroups(service, groups, `${at}.companionServices[${index}]`));

/**
 * Resolved settings with every group name replaced by the group's entries. `defaults.mirage` and a site are read apart,
 * so names can only be looked up once both are merged.
 */
export function expandOperationGroups(settings, label) {
  const groups = settings.operationGroups ?? {};
  if (settings.companionServices)
    settings.companionServices = servicesWithGroups(settings.companionServices, groups, label);
  for (const [name, profile] of Object.entries(settings.profiles ?? {})) {
    const at = label + '.profiles.' + name;
    settings.profiles[name] = {
      ...withOperationGroups(profile, groups, at),
      companionServices: profile.companionServices
        ? servicesWithGroups(profile.companionServices, groups, at)
        : (settings.companionServices ?? []),
    };
  }
  return settings;
}

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
/** A merge of two maps: a member of `over` replaces that of `base`, or joins it with the merge that `members` names. */
const mapMerge =
  (members = {}) =>
  (base, over) => {
    if (!isMap(base) || !isMap(over)) return over;
    const merged = Object.entries(over).map(([key, value]) => [
      key,
      Object.hasOwn(members, key) ? members[key](base[key], value) : value,
    ]);
    return { ...base, ...Object.fromEntries(merged) };
  };
const byName = mapMerge();
/** The merge of a setting that is a switch or a map: `true` switches on what `base` configures. */
const switchMerge = (merge) => (base, over) => (over === true && isMap(base) ? base : merge(base, over));

/**
 * The `providers` setting `over` on top of `base`. Storage and messaging providers, routes and service endpoints merge by
 * name, `outbox`, `azureEndpoints` and the parts of the endpoints by field. For the endpoints and their parts `false`
 * switches off and `true` keeps the settings of `base`. Anything but a map is returned for the parser to refuse.
 */
export const mergeProviders = mapMerge({
  storage: byName,
  routes: byName,
  messaging: mapMerge({ endpoints: byName }),
  outbox: byName,
  azureEndpoints: switchMerge(mapMerge({ storage: switchMerge(byName), serviceBus: switchMerge(byName) })),
});

// Settings a profile adds to by name; its other settings replace those of the profile it extends.
const MERGED_SETTINGS = {
  environmentVariables: byName,
  operations: byName,
  pluginRules: byName,
  dataverse: byName,
  providers: mergeProviders,
};

/** A declared profile as `{ parent, own }`: the profile it names in `extends`, and its other settings. */
function declaredProfile(profiles, name, label) {
  const at = label + '.' + name;
  map(profiles[name], at);
  const { extends: parent, ...own } = profiles[name];
  if (parent !== undefined && !id(parent)) throw new Error(at + '.extends must be the ID of another profile.');
  return { parent, own };
}

/**
 * The profiles of one part of a catalogue without their parents, to check that part alone. A parent may stand in another
 * part (`defaults.mirage`, an organization, the site), so it is looked up in the merged settings (checkProfileParents).
 */
export function ownProfiles(profiles, label) {
  map(profiles, label);
  return Object.fromEntries(Object.keys(profiles).map((name) => [name, declaredProfile(profiles, name, label).own]));
}

/** Refuses an unknown parent and a cycle in the profiles of merged settings. */
export function checkProfileParents(profiles, label) {
  for (const name of Object.keys(profiles ?? {})) inheritProfile(profiles, name, label);
}

/** One declared profile with the settings of the profiles it `extends`. */
export function inheritProfile(profiles, name, label, chain = [name]) {
  const at = label + '.' + name;
  const { parent, own } = declaredProfile(profiles, name, label);
  if (parent === undefined) return own;
  if (!Object.hasOwn(profiles, parent))
    throw new Error(
      `${at}.extends names the unknown profile '${parent}'. Profiles: ${Object.keys(profiles).join(', ')}.`,
    );
  if (chain.includes(parent)) throw new Error(`${at}.extends forms a cycle: ${[...chain, parent].join(' -> ')}.`);
  const inherited = inheritProfile(profiles, parent, label, [...chain, parent]);
  const merged = { ...inherited, ...own };
  for (const [key, merge] of Object.entries(MERGED_SETTINGS))
    if (isMap(inherited[key]) && isMap(own[key])) merged[key] = merge(inherited[key], own[key]);
  return merged;
}

const whenGiven = (value, at, parse) => (value === undefined ? undefined : parse(value, at));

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
        'operationGroups',
        'pluginRules',
        'dataverse',
        'providers',
        'companionServices',
        'timeSituation',
        'startupTimeout',
        'preStart',
        'nodeHeapMb',
      ]);
      startupTimeoutSetting(profile.startupTimeout, at + '.startupTimeout');
      nodeHeapSetting(profile.nodeHeapMb, at + '.nodeHeapMb');
      for (const key of ['preset', 'defaultPersona', 'deploymentProfile', 'timeSituation'])
        if (profile[key] !== undefined && !id(profile[key])) throw new Error(at + '.' + key + ' must be an ID.');
      if (profile.startPath !== undefined) personaStartPath(profile.startPath, at + '.startPath');
      if (profile.personaGroups !== undefined) {
        const groups = list(profile.personaGroups, at + '.personaGroups');
        if (!groups.every(id) || new Set(groups).size !== groups.length)
          throw new Error(at + '.personaGroups requires distinct group IDs.');
      }
      const datasets = profileDatasets(profile.datasets ?? [], at + '.datasets');
      if (profile.dataverse !== undefined) validateDataverse(profile.dataverse, at + '.dataverse');
      // The values are checked over the site's `providers`, whose names they may use (profileProviders, config-keys.mjs).
      if (profile.providers != null) map(profile.providers, at + '.providers', PROVIDER_SETTINGS);
      const operations = whenGiven(profile.operations, at + '.operations', operationMap);
      whenGiven(profile.operationGroups, at + '.operationGroups', groupNames);
      whenGiven(profile.pluginRules, at + '.pluginRules', ruleSwitches);
      const environmentVariables = whenGiven(
        profile.environmentVariables,
        at + '.environmentVariables',
        launchEnvironment,
      );
      const preStart = preStartSetting(profile.preStart, at + '.preStart', base);
      return [
        name,
        {
          ...profile,
          name,
          datasets,
          ...(operations && { operations }),
          environmentVariables,
          ...(profile.companionServices !== undefined && {
            companionServices: companions(profile.companionServices ?? [], at + '.companionServices', base, outbound),
          }),
          ...(preStart && { preStart }),
        },
      ];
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
