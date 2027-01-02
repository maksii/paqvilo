// Validate configuration before it can become a browser URL, path, or routing rule.
import { nameChoices } from '../mirage/lib/close-matches.mjs';
import { catalogueKeys, parseSetting, solutionRootPath } from '../mirage/lib/config-keys.mjs';
import { GRAPH_ORIGIN, dataverseSettings } from '../mirage/lib/dataverse-settings.mjs';
import { resolveDeploymentProfiles } from '../mirage/lib/deployment-profiles.mjs';
import { expectedBranches } from '../mirage/lib/expected-branches.mjs';
import { ownProfiles } from '../mirage/lib/startup-profiles.mjs';
import { uuidV5 } from '../mirage/lib/uuid-v5.mjs';
import { parseAnalysisLimits, parseFailOnRules } from './analysis/limits.mjs';
import { worktreeSources } from './source-worktree.mjs';
import { boolean, httpUrl, keys, object, string, validateBrowser } from './browser-settings.mjs';
export {
  ATTACH_CHANNELS,
  browserProfile,
  browserProfileDirectory,
  browserUserDataDir,
  debugPort,
  httpUrl,
  validateCdpUrl,
} from './browser-settings.mjs';

const BLOCK_KINDS = ['page-js', 'page-css', 'basic-form-js', 'advanced-form-step-js', 'list-js'];
const MARKUP_KINDS = ['web-template', 'content-snippet', 'page-copy', 'page-summary', 'metadata-markup'];
const chooseLazily = (condition, yes, no) => {
  if (condition()) return yes();
  return no();
};
const SITE_KEYS = [
  'source',
  'sourceProfile',
  'sourceProfiles',
  'defaultEnv',
  'environments',
  'startPath',
  'webFiles',
  'inline',
  'markup',
  'scope',
  'routes',
  'mirage',
  'analysis',
];
// Every catalogue mirage key is a row of mirage/lib/config-keys.mjs (the one registration point).
const MIRAGE_KEYS = catalogueKeys();

export function identifier(value, name) {
  if (
    typeof value !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value) ||
    /^(?:constructor|prototype|__proto__)$/i.test(value)
  ) {
    throw new Error(
      `${name} must contain only letters, numbers, underscores or hyphens, starting with a letter or number`,
    );
  }
}

export function startPath(value, name = 'startPath') {
  string(value, name);
  if (!value.startsWith('/') || value.startsWith('//') || /[\\\r\n]/.test(value))
    throw new Error(`${name} must be a same-origin path starting with a single /`);
}

function array(value, name, allowed) {
  if (!Array.isArray(value) || value.some((x) => typeof x !== 'string' || (allowed && !allowed.includes(x)))) {
    throw new Error(`${name} must be an array of ${allowed ? allowed.join(', ') : 'strings'}`);
  }
}

/**
 * Local Mirage runtime settings of a site (or of `defaults`). Paths stay strings here; config.mjs
 * resolves `project` and `dataPacks` modules from the catalogue folder and `solutionRoots` from the
 * portal checkout root. `null` clears an inherited project, port or preset in a personal override.
 * Each key is validated by its row in mirage/lib/config-keys.mjs; observed values are validated in full
 * by the Mirage's observedConfig (mirage/lib/project-config.mjs). What a profile `extends` is looked up once the parts of
 * the catalogue are merged (catalogueRoot in config.mjs).
 */
export function mirageSettings(value, name) {
  keys(value, MIRAGE_KEYS, name);
  for (const key of MIRAGE_KEYS) {
    if (value[key] === undefined) continue;
    const label = `${name}.${key}`;
    if (key === 'deploymentProfiles') resolveDeploymentProfiles(value[key], undefined, { parents: false });
    else parseSetting(key, key === 'profiles' ? ownProfiles(value.profiles, label) : value[key], { label });
  }
}

function siteSettings(site, name) {
  if (site.startPath !== undefined) startPath(site.startPath, `${name}.startPath`);
  if (site.analysis !== undefined) {
    keys(site.analysis, ['limits', 'failOnRules'], `${name}.analysis`);
    if (site.analysis.limits !== undefined) parseAnalysisLimits(site.analysis.limits, `${name}.analysis.limits`);
    if (site.analysis.failOnRules !== undefined)
      parseFailOnRules(site.analysis.failOnRules, `${name}.analysis.failOnRules`);
  }
  if (site.mirage != null) mirageSettings(site.mirage, `${name}.mirage`);
  if (site.scope !== undefined && !['all', 'changed'].includes(site.scope))
    throw new Error(`${name}.scope must be 'all' or 'changed'`);
  for (const field of ['webFiles', 'inline', 'markup']) {
    if (site[field] === undefined) continue;
    const allowed = chooseLazily(
      () => field === 'webFiles',
      () => ['enabled', 'exclude'],
      () =>
        chooseLazily(
          () => field === 'inline',
          () => ['enabled', 'kinds', 'minSimilarity', 'injectMissingPageBlocks'],
          () => ['enabled', 'kinds', 'baseline'],
        ),
    );
    keys(site[field], allowed, `${name}.${field}`);
    if (site[field].enabled !== undefined) boolean(site[field].enabled, `${name}.${field}.enabled`);
  }
  validateSiteOptions(site, name);
  if (site.routes !== undefined) validateRoutes(site, name);
}

function validateSiteOptions(site, name) {
  if (site.webFiles?.exclude !== undefined) array(site.webFiles.exclude, `${name}.webFiles.exclude`);
  if (site.inline?.kinds !== undefined) array(site.inline.kinds, `${name}.inline.kinds`, BLOCK_KINDS);
  if (site.markup?.kinds !== undefined) array(site.markup.kinds, `${name}.markup.kinds`, MARKUP_KINDS);
  if (
    site.inline?.minSimilarity !== undefined &&
    (typeof site.inline.minSimilarity !== 'number' ||
      !Number.isFinite(site.inline.minSimilarity) ||
      site.inline.minSimilarity < 0 ||
      site.inline.minSimilarity > 1)
  )
    throw new Error(`${name}.inline.minSimilarity must be between 0 and 1`);
  if (site.inline?.injectMissingPageBlocks !== undefined)
    boolean(site.inline.injectMissingPageBlocks, `${name}.inline.injectMissingPageBlocks`);
  if (site.markup?.baseline !== undefined) string(site.markup.baseline, `${name}.markup.baseline`);
}

function validateRoutes(site, name) {
  if (!Array.isArray(site.routes)) throw new Error(`${name}.routes must be an array`);
  for (const [i, rule] of site.routes.entries()) validateRoute(rule, `${name}.routes[${i}]`);
}

function validateRoute(rule, at) {
  keys(rule, ['url', 'file', 'dir', 'passthrough'], at);
  string(rule.url, `${at}.url`);
  if (!rule.url.startsWith('/') || rule.url.startsWith('//') || rule.url.includes('\\'))
    throw new Error(`${at}.url must be a URL path starting with a single /`);
  if (rule.passthrough !== undefined) boolean(rule.passthrough, `${at}.passthrough`);
  if (Number(rule.file !== undefined) + Number(rule.dir !== undefined) + Number(rule.passthrough === true) !== 1)
    throw new Error(`${at} must select exactly one of file, dir or passthrough: true`);
  for (const field of ['file', 'dir']) if (rule[field] !== undefined) string(rule[field], `${at}.${field}`);
}

// An environment takes no observed behaviour: the values that differ belong to its deployment profile.
function refuseEnvironmentObserved(env, at) {
  let under = null;
  if (env?.observed !== undefined) under = 'observed';
  else if (env?.mirage?.observed !== undefined) under = 'mirage.observed';
  if (!under) return;
  const site = at.slice(0, at.lastIndexOf('.environments.'));
  const profile = typeof env.deploymentProfile === 'string' ? env.deploymentProfile : '<deployment profile>';
  const select = env.deploymentProfile ? '' : ` and name that profile in ${at}.deploymentProfile`;
  throw new Error(
    `Unknown setting ${at}.${under}: write the values as ${site}.mirage.observed.profiles.${profile}${select}`,
  );
}

function validateEnvironment(env, at) {
  refuseEnvironmentObserved(env, at);
  keys(
    env,
    ['url', 'baseline', 'scope', 'startPath', 'caution', 'deploymentProfile', 'sourceProfile', 'expectedBranch'],
    at,
  );
  if (env.expectedBranch !== undefined) expectedBranches(env.expectedBranch, `${at}.expectedBranch`);
  if (env.sourceProfile !== undefined) identifier(env.sourceProfile, `${at}.sourceProfile`);
  httpUrl(env.url, `${at}.url`);
  if (env.caution !== undefined) boolean(env.caution, `${at}.caution`);
  if (env.deploymentProfile !== undefined) {
    string(env.deploymentProfile, `${at}.deploymentProfile`);
    if (!/^[\w.-]+$/.test(env.deploymentProfile))
      throw new Error(`${at}.deploymentProfile must name a deployment profile of the export (letters, digits, . _ -)`);
  }
  if (env.baseline !== undefined) string(env.baseline, `${at}.baseline`);
  siteSettings({ scope: env.scope, startPath: env.startPath }, at);
}

function validateSourceProfiles(profiles, at) {
  object(profiles, at);
  for (const [id, profile] of Object.entries(profiles)) {
    identifier(id, 'source profile name');
    if (id.toLowerCase() === 'default') throw new Error(`${at}: default is reserved for the original paths`);
    const label = `${at}.${id}`;
    keys(profile, ['portal', 'solutions', 'plugins'], label);
    if (!Object.keys(profile).length) throw new Error(`${label} requires a portal, solutions or plugins selection`);
    for (const [component, spec] of Object.entries(profile)) {
      const part = `${label}.${component}`;
      keys(spec, ['repo', 'worktree', 'branch'], part);
      if (!Object.keys(spec).length) throw new Error(`${part} requires repo, worktree or branch`);
      for (const [field, value] of Object.entries(spec)) string(value, `${part}.${field}`);
    }
  }
}

function validateSites(sites) {
  object(sites ?? {}, 'sites');
  for (const [name, site] of Object.entries(sites ?? {})) {
    identifier(name, 'site name');
    keys(site, SITE_KEYS, `sites.${name}`);
    siteSettings(site, `sites.${name}`);
    if (site.source !== undefined) string(site.source, `sites.${name}.source`);
    if (site.sourceProfile !== undefined) identifier(site.sourceProfile, `sites.${name}.sourceProfile`);
    if (site.sourceProfiles !== undefined) validateSourceProfiles(site.sourceProfiles, `sites.${name}.sourceProfiles`);
    if (site.defaultEnv !== undefined) identifier(site.defaultEnv, `sites.${name}.defaultEnv`);
    object(site.environments ?? {}, `sites.${name}.environments`);
    for (const [envName, env] of Object.entries(site.environments ?? {})) {
      identifier(envName, 'environment name');
      validateEnvironment(env, `sites.${name}.environments.${envName}`);
    }
  }
}

function validateOrganizationSite(root, site, label, assigned) {
  identifier(site, label + '.portals');
  if (!Object.hasOwn(root.sites ?? {}, site))
    throw new Error(
      `${label} names unknown site ${site}. ${nameChoices(site, Object.keys(root.sites ?? {}), 'sites')}`,
    );
  if (assigned.has(site)) throw new Error('Site ' + site + ' already belongs to a shared organization');
  assigned.add(site);
  const local = root.sites[site].mirage ?? {};
  if (
    (local.project ?? root.defaults?.mirage?.project) ||
    (local.runtime?.kind ?? root.defaults?.mirage?.runtime?.kind ?? 'power-pages') !== 'power-pages'
  )
    throw new Error(label + ' requires a catalogue Power Pages source for ' + site);
  for (const key of [
    'solutionRoots',
    'solutionOrder',
    'dataPacks',
    'platform',
    'uploadedAssemblies',
    'pluginAssemblyBuilds',
    'pluginAssemblySources',
    'pluginSandboxAssemblies',
    'pluginOutbound',
    'webhookOrigins',
    'dataverse',
    'modelDriven',
    'connections',
    'providers',
    'simulation',
    'secrets',
    'localServices',
    'connectorScripts',
    'environmentVariables',
  ])
    if (Object.hasOwn(local, key))
      throw new Error('Move sites.' + site + '.mirage.' + key + ' to ' + label + ' or defaults.mirage');
}

// An organization owns the Dataverse settings. Site-specific settings still describe each portal export.
function validateOrganizations(root) {
  if (root.organizations === undefined) return;
  object(root.organizations, 'organizations');
  const assigned = new Set();
  for (const [name, definition] of Object.entries(root.organizations)) {
    identifier(name, 'organization name');
    const label = 'organizations.' + name;
    object(definition, label);
    const { portals, stateFile, ...settings } = definition;
    array(portals, label + '.portals');
    if (!portals.length) throw new Error(label + '.portals requires at least one site');
    if (stateFile !== undefined) string(stateFile, label + '.stateFile');
    mirageSettings(settings, label);
    if (
      settings.project ||
      settings.port != null ||
      (settings.runtime?.kind && settings.runtime.kind !== 'power-pages')
    )
      throw new Error(label + ' uses Power Pages sites with their own ports and sources');
    for (const site of portals) validateOrganizationSite(root, site, label, assigned);
  }
}

const TENANT_KEYS = ['sites', 'authority', 'tenantId', 'publicAuthority', 'users', 'applications'];
const TENANT_NAMESPACE = uuidV5('6ba7b811-9dad-11d1-80b4-00c04fd430c8', 'paqvilo-tenant');

// The lists of people and applications that a tenant shares: the setting, what identifies an entry, and its name in a text.
const TENANT_LISTS = [
  ['users', (user) => user.domainname.toLowerCase(), 'user'],
  ['applications', (application) => application.appId.toLowerCase(), 'application'],
];

// Each site belongs to one tenant at most, and shares its rows with no other site.
function assignTenantSites(root, label, sites, assigned) {
  array(sites, `${label}.sites`);
  if (!sites.length) throw new Error(`${label}.sites requires at least one site`);
  const shared = new Set(Object.values(root.organizations ?? {}).flatMap(({ portals }) => portals));
  for (const site of sites) {
    if (!Object.hasOwn(root.sites ?? {}, site))
      throw new Error(
        `${label} names unknown site ${site}. ${nameChoices(site, Object.keys(root.sites ?? {}), 'sites')}`,
      );
    if (assigned.has(site)) throw new Error(`Site ${site} is listed more than once in tenants`);
    if (shared.has(site))
      throw new Error(
        `Site ${site} shares the rows of an organization in organizations; an organization of ${label} has rows of its own`,
      );
    assigned.add(site);
  }
}

/** The tenants of a catalogue: sites with an organization each, whose users sign in at the authority of one of them. */
function validateTenants(root) {
  if (root.tenants === undefined) return;
  object(root.tenants, 'tenants');
  const assigned = new Set();
  for (const [name, tenant] of Object.entries(root.tenants)) {
    identifier(name, 'tenant name');
    const label = `tenants.${name}`;
    keys(tenant, TENANT_KEYS, label);
    const { sites, authority, ...settings } = tenant;
    assignTenantSites(root, label, sites, assigned);
    if (authority !== undefined && !sites.includes(authority))
      throw new Error(`${label}.authority must be one of ${label}.sites`);
    const parsed = dataverseSettings(settings, label);
    for (const [key, identityOf, title] of TENANT_LISTS) {
      const names = parsed[key].map(identityOf);
      const repeated = names.find((item, index) => names.indexOf(item) !== index);
      if (repeated) throw new Error(`${label}.${key} lists the ${title} ${repeated} twice`);
    }
  }
}

/** One site of a tenant: its own Dataverse settings and the addresses that they give it on this computer. */
function tenantMember(label, name, mirage) {
  const at = `sites.${name}.mirage`;
  const dataverse = mirage?.dataverse === true ? {} : (mirage?.dataverse ?? {});
  if (dataverse === false || dataverse.enabled === false)
    throw new Error(`${label} needs the Dataverse API of site ${name}: remove enabled: false of ${at}.dataverse`);
  if (mirage?.project)
    throw new Error(
      `${label} cannot extend the project file of site ${name}. Set dataverse.authorityFor or dataverse.trustedAuthority in that project, or move its settings to ${at}`,
    );
  for (const key of ['tenantId', 'publicAuthority', 'authorityFor', 'trustedAuthority'])
    if (dataverse[key] != null) throw new Error(`${at}.dataverse.${key} comes from ${label}: remove it from the site`);
  for (const [profile, { dataverse: changed } = {}] of Object.entries(mirage?.profiles ?? {}))
    if (changed?.port !== undefined || changed?.enabled === false)
      throw new Error(`${at}.profiles.${profile}.dataverse cannot change the port or the API of a site of ${label}`);
  const listeners = [['http', 'port'], ...(dataverse.tls ? [['https', 'tlsPort']] : [])];
  const loopback = listeners.flatMap(([scheme, key]) => {
    if (!dataverse[key])
      throw new Error(
        `${label} needs a fixed ${at}.dataverse.${key}: the other organizations and the authority know this address before the start`,
      );
    return ['127.0.0.1', 'localhost'].map((host) => new URL(`${scheme}://${host}:${dataverse[key]}`).origin);
  });
  const uniqueName = dataverse.uniqueName ?? name.toLowerCase().replaceAll(/[^a-z0-9]/g, '');
  if (!/^[a-z][a-z0-9]{1,23}$/.test(uniqueName))
    throw new Error(`Set ${at}.dataverse.uniqueName: the site name ${name} gives no name for its organization`);
  // Microsoft Graph's name is a service of the authority, not an address of an organization.
  const publicOrigins = [dataverse.publicOrigins ?? []].flat().filter((origin) => origin !== GRAPH_ORIGIN);
  return { name, at, dataverse, uniqueName, loopback, publicOrigins };
}

/** The tenant's entries, each with what the site says about the same one; a site cannot add an identity of its own. */
function tenantEntries(label, { at, dataverse }, tenant, [key, identityOf, title]) {
  const shared = tenant[key] ?? [];
  const own = new Map((dataverse[key] ?? []).map((entry) => [identityOf(entry), entry]));
  const entries = shared.map((entry) => {
    const changes = own.get(identityOf(entry));
    own.delete(identityOf(entry));
    if (changes?.objectId && changes.objectId !== entry.objectId)
      throw new Error(`${at}.dataverse.${key} gives ${identityOf(entry)} another objectId than ${label}.${key}`);
    return { ...entry, ...changes };
  });
  const [unknown] = own.keys();
  if (unknown !== undefined)
    throw new Error(
      `${at}.dataverse.${key} names the ${title} ${unknown}, which the authority of ${label} does not know: add it to ${label}.${key}`,
    );
  return entries;
}

function refuseAuthorityHost(label, { publicAuthority }, members) {
  if (!publicAuthority) return;
  const { host } = new URL(publicAuthority);
  const member = members.find(({ publicOrigins }) => publicOrigins.some((origin) => new URL(origin).host === host));
  if (member)
    throw new Error(
      `${member.at}.dataverse.publicOrigins lists the host of ${label}.publicAuthority, which only signs users in`,
    );
}

/** A merged site with what its tenant gives it. `mirageOf(site)` answers the merged Mirage settings of another member. */
export function tenantSite(name, site, root, mirageOf) {
  const [id, tenant] = Object.entries(root.tenants ?? {}).find(([, { sites }]) => sites.includes(name)) ?? [];
  if (!id) return site;
  const label = `tenants.${id}`;
  const members = tenant.sites.map((member) =>
    tenantMember(label, member, member === name ? site.mirage : mirageOf(member)),
  );
  refuseAuthorityHost(label, tenant, members);
  const owners = new Map();
  for (const { name: member, uniqueName, loopback, publicOrigins } of members)
    for (const item of [
      `the uniqueName ${uniqueName}`,
      ...[...loopback, ...publicOrigins].map((url) => `the address ${url}`),
    ]) {
      if (owners.has(item) && owners.get(item) !== member)
        throw new Error(`Sites ${owners.get(item)} and ${member} of ${label} both have ${item}`);
      owners.set(item, member);
    }
  const tenantId = tenant.tenantId ?? uuidV5(TENANT_NAMESPACE, id);
  const own = members.find((member) => member.name === name);
  const authority = members.find((member) => member.name === (tenant.authority ?? tenant.sites[0]));
  const isAuthority = own === authority;
  const addresses = (member) => [...member.loopback, ...member.publicOrigins];
  const others = members.filter((member) => member !== own).flatMap(addresses);
  const issuers = tenant.publicAuthority ? [...authority.loopback, tenant.publicAuthority] : addresses(authority);
  const dataverse = {
    ...own.dataverse,
    enabled: true,
    tenantId,
    uniqueName: own.uniqueName,
    ...Object.fromEntries(TENANT_LISTS.map((list) => [list[0], tenantEntries(label, own, tenant, list)])),
    ...(isAuthority && tenant.publicAuthority && { publicAuthority: tenant.publicAuthority }),
    ...(isAuthority && others.length && { authorityFor: { organizations: others } }),
    ...(!isAuthority && {
      trustedAuthority: { issuers, keysUrl: `${authority.loopback[0]}/${tenantId}/discovery/v2.0/keys` },
    }),
  };
  // Only one site can have the default port of a preview, the first tenant's authority; the others take a free one unless
  // they name theirs.
  const keepsDefault = isAuthority && Object.keys(root.tenants)[0] === id;
  const port = site.mirage.port ?? (keepsDefault ? undefined : 0);
  return {
    ...site,
    tenant: { id, sites: tenant.sites, authority: authority.name },
    mirage: { ...site.mirage, dataverse, ...(port !== undefined && { port }) },
  };
}

export function validateCatalogue(root) {
  keys(
    root,
    [
      'defaultSite',
      'sourceRoot',
      'worktreeSources',
      'portals',
      'includeCaution',
      'sites',
      'organizations',
      'tenants',
      'defaults',
      'browser',
      'agent',
      'liveReload',
      'panel',
      'editor',
      'sourceMaps',
    ],
    'config',
  );
  if (root.includeCaution !== undefined) boolean(root.includeCaution, 'includeCaution');
  if (!['selected', 'all'].includes(root.portals)) throw new Error("portals must be 'selected' or 'all'");
  if (root.sourceRoot !== undefined) string(root.sourceRoot, 'sourceRoot');
  if (root.worktreeSources !== undefined) worktreeSources(root.worktreeSources);
  keys(root.agent, ['enabled'], 'agent');
  boolean(root.agent.enabled, 'agent.enabled');
  if (root.defaultSite !== undefined) identifier(root.defaultSite, 'defaultSite');
  for (const field of ['liveReload', 'panel', 'sourceMaps']) boolean(root[field], field);
  string(root.editor, 'editor');
  validateBrowser(root.browser);
  if (root.defaults !== undefined) {
    keys(
      root.defaults,
      SITE_KEYS.filter((x) => !['source', 'sourceProfile', 'sourceProfiles', 'defaultEnv', 'environments'].includes(x)),
      'defaults',
    );
    siteSettings(root.defaults, 'defaults');
  }
  validateSites(root.sites);
  validateOrganizations(root);
  validateTenants(root);
}

// `{ sourceRoot: <path> }`, the spelling of pluginAssemblySources, says of a Solution root what its string form means too.
function plainSolutionRoots(mirage) {
  if (Array.isArray(mirage?.solutionRoots)) mirage.solutionRoots = mirage.solutionRoots.map(solutionRootPath);
}

// Normalize shorthand before merging, so a personal baseline override retains the shared URL.
export function normalizeCatalogue(value, name) {
  object(value, name);
  const out = structuredClone(value);
  const sites = Object.values({ ...out.sites }).map((site) => site?.mirage);
  for (const mirage of [out.defaults?.mirage, ...Object.values({ ...out.organizations }), ...sites])
    plainSolutionRoots(mirage);
  if (out.sites && typeof out.sites === 'object') {
    for (const site of Object.values(out.sites)) {
      if (!site?.environments || typeof site.environments !== 'object') continue;
      for (const [env, settings] of Object.entries(site.environments)) {
        if (typeof settings === 'string') site.environments[env] = { url: settings };
      }
    }
  }
  return out;
}
