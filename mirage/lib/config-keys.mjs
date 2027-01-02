// One registration point for Mirage settings. Every key that a catalogue site
// (`sites.<id>.mirage` / `defaults.mirage`), a project file or a project portal entry accepts has one
// row here. `MIRAGE_KEYS` (lense/config-schema.mjs) and `KNOWN_KEYS` (project-config.mjs) derive from
// it, and every createSimulator option assembly resolves the rows through `runtimeOptions()`.
import path from 'node:path';
import { createHash } from 'node:crypto';
import { companionEnvironment } from './companion-environment.mjs';
import {
  companions,
  startupProfiles,
  launchEnvironment,
  operationMap,
  operationGroups,
  expandOperationGroups,
  hostedDataSettings,
  hostedDatasets,
  inheritProfile,
  mergeProviders,
  PROVIDER_SETTINGS,
} from './startup-profiles.mjs';
import { unknownProfile, expectedKeys } from './close-matches.mjs';
import { runtimeSettings } from './runtime-config.mjs';
import { simulationSettings, timeSettings } from './simulation-settings.mjs';
import { dataverseSettings, originList } from './dataverse-settings.mjs';
import { modelDrivenSettings } from './model-driven-settings.mjs';
import { platformConfig } from './platform-config.mjs';
import { declaredFacts, platformFact } from './platform-facts.mjs';
import { copyObserved, mergedByName, withoutConfigEvidence } from './merge-settings.mjs';
import { withPluginSourceRoots } from './observed-profiles.mjs';
import { renderSettings } from './render-settings.mjs';
import { traceSettings } from './trace-settings.mjs';
import { personaContextSettings } from './persona-context-settings.mjs';
import { identityProviderSettings } from './identity-provider-settings.mjs';
import { resolveDeploymentProfiles } from './deployment-profiles.mjs';
import {
  correctionSwitch,
  plainValueNames,
  resolveAcceptedFindings,
  resolveCorrectionFiles,
  withCorrectionSwitch,
} from './corrections-settings.mjs';
import { contentPolicyDefaults } from './content-policy-defaults.mjs';
import { validateLocalOverrides } from './local-override-settings.mjs';
import { localResourceSettings } from './local-resource-settings.mjs';
import { pcfSettings } from './pcf-sources.mjs';
import { isForbiddenAddress, isLoopbackUrl } from './loopback-url.mjs';
import { destinationAtOrigin } from './runtime-origin.mjs';
import { implicitGrantSettings } from './implicit-grant-settings.mjs';
import {
  buildSteps,
  builtResult,
  dotnetBuildSettings,
  nodeHeapSetting,
  preStartSetting,
  startupTimeoutSetting,
  withCompanionBuilds,
} from './launch-settings.mjs';
import { projectBrowserSettings } from '../../lense/browser-settings.mjs';
import { settingParsers as parsers } from './setting-parser-registry.mjs';

const PACK_ID = /^[a-z0-9][a-z0-9._-]*$/;
const PRESET_ID = /^[\w.-]+$/;
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function text(value, label) {
  // eslint-disable-next-line no-control-regex -- This parser intentionally recognizes control bytes in untrusted text.
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f]/.test(value))
    throw new Error(`${label} must be a non-empty string without control characters`);
}
const pluginFolder = {
  parse(value, label, base) {
    if (value == null) return null;
    text(value, label);
    return base ? path.resolve(base, value) : value;
  },
  resolve: (value, { configDir }) => path.resolve(configDir, value),
};

function pluginSourceFolder(value, label, base, sourceRoot) {
  if (!isPlainObject(value)) {
    text(value, label);
    return base ? path.resolve(base, value) : value;
  }
  if (!Object.hasOwn(value, 'sourceRoot') || Object.keys(value).length !== 1)
    throw new Error(label + ' must contain only sourceRoot');
  const folder = value.sourceRoot;
  text(folder, label + '.sourceRoot');
  if (path.win32.isAbsolute(folder) || /^[a-z]:/i.test(folder))
    throw new Error(label + '.sourceRoot must be a relative path');
  return sourceRoot ? path.resolve(sourceRoot, folder) : folder;
}

function pluginSourceFolders(value, label, base, sourceRoot = base) {
  if (value == null) return null;
  if (!Array.isArray(value)) return pluginSourceFolder(value, label, base, sourceRoot);
  if (!value.length) throw new Error(label + ' must contain at least one source folder');
  return Array.from(value, (folder, index) => pluginSourceFolder(folder, label + '[' + index + ']', base, sourceRoot));
}

/** A folder, a list of folders, or `{ folders, exclude, compare }` with the same folder forms. */
function pluginSourceSettings(value, label, base, sourceRoot = base) {
  if (!isPlainObject(value) || Object.hasOwn(value, 'sourceRoot'))
    return pluginSourceFolders(value, label, base, sourceRoot);
  if (Object.keys(value).some((key) => !['folders', 'exclude', 'compare'].includes(key)))
    throw new Error(label + ' accepts only folders, exclude and compare, or only sourceRoot');
  if (value.folders == null) throw new Error(label + '.folders must name at least one source folder');
  if (value.compare !== undefined && !['time', 'content'].includes(value.compare))
    throw new Error(label + '.compare must be time or content');
  return {
    folders: pluginSourceFolders(value.folders, label + '.folders', base, sourceRoot),
    ...(value.exclude != null && {
      exclude: pluginSourceFolders(value.exclude, label + '.exclude', base, sourceRoot),
    }),
    ...(value.compare && { compare: value.compare }),
  };
}

function pluginPrefix(input, label, target) {
  text(input, label);
  const url = URL.parse(input);
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    /[?#\\]/.test(input) ||
    !url.pathname.endsWith('/')
  )
    throw new Error(label + ' must be an HTTP(S) URL prefix ending in / without credentials, query or fragment');
  if (!target && (isLoopbackUrl(url.href) || url.hostname === 'loopback'))
    throw new Error(label + ' must be an external URL prefix');
  if (target && (!isLoopbackUrl(url.href) || url.hostname.endsWith('.localhost')))
    throw new Error(label + ' must target loopback');
  return url.href;
}

// The origin of a runtime that does not listen yet: any loopback origin proves the rest of the prefix.
const UNBOUND_ORIGIN = 'http://127.0.0.1:0';

/** `${origin}/…` names the runtime's own origin. A configuration read before it listens keeps the text it checked. */
function outboundDestination(input, label, origin) {
  const url = pluginPrefix(destinationAtOrigin(input, origin ?? UNBOUND_ORIGIN), label, true);
  return origin || destinationAtOrigin(input, UNBOUND_ORIGIN) === input ? url : input;
}

/** Exact origins that registered web hooks may call besides loopback; undefined when none is listed. */
export function webhookOriginSettings(value, label = 'webhookOrigins') {
  if (value == null) return undefined;
  const origins = originList(value, label, { http: true });
  origins.forEach((origin, index) => {
    if (isLoopbackUrl(origin)) throw new Error(`${label}[${index}] is a loopback origin, which needs no entry`);
    if (isForbiddenAddress(new URL(origin).hostname))
      throw new Error(`${label}[${index}] is a link-local, cloud metadata or multicast address, which is never called`);
  });
  return origins.length ? origins : undefined;
}

/** What a preflight names about the public origins of a site. */
export const publicOriginFindings = (origins) =>
  origins?.length
    ? [
        {
          code: 'PORTAL_PUBLIC_ORIGINS',
          severity: 'info',
          message: `The site also answers under ${origins.join(', ')}. Your gateway has to forward these names to the loopback listener. The administration, the setup and the apps do not answer there.`,
        },
      ]
    : [];

/** What a preflight names about the origins that web hooks may call. */
export const webhookOriginFindings = (origins) =>
  origins?.length
    ? [
        {
          code: 'WEBHOOK_ORIGINS',
          severity: 'info',
          message: `Registered web hooks may also call ${origins.join(', ')}, with the record values and keys of their steps.`,
        },
      ]
    : [];

/** A rule replaces a complete origin and path prefix. The CLR host checks the resulting destination again. */
export function pluginOutboundSettings(value, label = 'pluginOutbound', { origin } = {}) {
  if (value == null) return undefined;
  if (
    !isPlainObject(value) ||
    Object.keys(value).some((key) => !['allow', 'mode', 'rewrites', 'entraAuthority'].includes(key))
  )
    throw new Error(label + ' accepts only allow, mode, rewrites and entraAuthority');
  if (value.allow !== undefined && value.allow !== 'loopback') throw new Error(label + '.allow must be loopback');
  if (value.mode !== undefined && value.mode !== 'loopback') throw new Error(label + '.mode must be loopback');
  if (value.entraAuthority !== undefined && value.entraAuthority !== 'local')
    throw new Error(label + '.entraAuthority must be local');
  const rules = value.rewrites ?? [];
  if (!Array.isArray(rules)) throw new Error(label + '.rewrites must be an array');
  const rewrites = rules.map((rule, index) => {
    const field = label + '.rewrites[' + index + ']';
    if (!isPlainObject(rule) || Object.keys(rule).some((key) => !['from', 'to'].includes(key)))
      throw new Error(field + ' accepts only from and to');
    return {
      from: pluginPrefix(rule.from, field + '.from', false),
      to: outboundDestination(rule.to, field + '.to', origin),
    };
  });
  return { allow: 'loopback', rewrites, ...(value.entraAuthority && { entraAuthority: value.entraAuthority }) };
}

/** The rewrites of a parsed policy, with Entra sent to the local Dataverse API at `origin` when the policy asks for it. */
/** `authorityOrigin`: where the organization's users sign in; another runtime's address when that is their authority. */
export const effectiveRewrites = ({ rewrites, entraAuthority }, authorityOrigin) =>
  entraAuthority && authorityOrigin
    ? [...rewrites, { from: 'https://login.microsoftonline.com/', to: authorityOrigin + '/' }]
    : rewrites;

function choice(choices, message) {
  return (value, label) => {
    if (value != null && !choices.includes(value)) throw new Error(`${label} ${message}`);
    return value;
  };
}
/** mirage.logs.retain when unset: the log lines the runtime keeps for GET /_sim/api/logs. */
export const LOG_RETAIN_DEFAULT = 2000;
const LOG_RETAIN_MAX = 50_000;
/** mirage.logs: { retain } (0..50000, default 2000; 0 keeps no history); unknown members are refused. */
export function logSettings(value, label = 'logs') {
  if (value == null) return { retain: LOG_RETAIN_DEFAULT };
  if (!isPlainObject(value)) throw new Error(`${label} must be an object`);
  for (const key of Object.keys(value))
    if (key !== 'retain') throw new Error(`Unknown ${label} key '${key}'${expectedKeys(['retain'])}`);
  const retain = value.retain ?? LOG_RETAIN_DEFAULT;
  if (!Number.isInteger(retain) || retain < 0 || retain > LOG_RETAIN_MAX)
    throw new Error(`${label}.retain must be an integer from 0 to ${LOG_RETAIN_MAX}`);
  return { retain };
}
const policyKey = (key) => (value) => contentPolicyDefaults({ [key]: value })[key];
const overrideKey = (key) => (value) => validateLocalOverrides({ [key]: value })[key];

// Parsers that other modules register when they load (registerSettingParser). A key without one is
// accepted as a plain object (or an array for array-valued keys) and reported as CONFIG_KEY_PARSER_PENDING.
// The map and its two functions live in setting-parser-registry.mjs, which imports nothing, so that a registering
// module does not load this table.
export { registerSettingParser, withoutSettingParser } from './setting-parser-registry.mjs';

function pendingParse(key, module, shape, value, label, diagnostics) {
  if (value == null) return value;
  if (shape === 'array' ? !Array.isArray(value) : !isPlainObject(value))
    throw new Error(`${label} must be ${shape === 'array' ? 'an array' : 'an object'}`);
  diagnostics?.push({
    code: 'CONFIG_KEY_PARSER_PENDING',
    severity: 'warning',
    key,
    module,
    message: `${label} is accepted as ${shape === 'array' ? 'an array' : 'an object'} without its contract validation: ${module} has not registered a parser.`,
  });
  return structuredClone(value);
}

function lazy(key, module, shape = 'object') {
  return (value, label, base, diagnostics) => {
    const parse = parsers.get(key);
    return parse ? parse(value, label, base) : pendingParse(key, module, shape, value, label, diagnostics);
  };
}

// true, false or an object: its parser refuses anything else, so no shape is checked while that parser is missing.
function azureEndpointsParse(value, label) {
  if (value === undefined) return {};
  return { azureEndpoints: (parsers.get('providers.azureEndpoints') ?? structuredClone)(value, label) };
}

// `providers` combines the storage router and the messaging/outbox contracts.
function providersParse(value, label, base, diagnostics) {
  if (value == null) return value;
  if (!isPlainObject(value)) throw new Error(`${label} must be an object`);
  for (const member of Object.keys(value))
    if (!PROVIDER_SETTINGS.includes(member))
      throw new Error(
        `Unknown ${label} key '${member}'; expected storage, routes, messaging, outbox or azureEndpoints`,
      );
  const { storage, routes, messaging, outbox, azureEndpoints } = value;
  const stored =
    storage === undefined && routes === undefined
      ? {}
      : lazy('providers.storage', 'storage-provider.mjs')(
          { ...(storage !== undefined ? { storage } : {}), ...(routes !== undefined ? { routes } : {}) },
          label,
          base,
          diagnostics,
        );
  return {
    ...(stored.storage !== undefined ? { storage: stored.storage } : {}),
    ...(stored.routes !== undefined ? { routes: stored.routes } : {}),
    ...(messaging !== undefined
      ? {
          messaging: lazy('providers.messaging', 'message-bus.mjs')(messaging, `${label}.messaging`, base, diagnostics),
        }
      : {}),
    ...(outbox !== undefined
      ? { outbox: lazy('providers.outbox', 'outbox.mjs')(outbox, `${label}.outbox`, base, diagnostics) }
      : {}),
    ...azureEndpointsParse(azureEndpoints, `${label}.azureEndpoints`),
  };
}

/** The path of a `solutionRoots` entry: a path, or `{ sourceRoot: <path> }` with the same meaning; else the entry itself. */
export const solutionRootPath = (entry) =>
  isPlainObject(entry) && Object.keys(entry).length === 1 && Object.hasOwn(entry, 'sourceRoot')
    ? entry.sourceRoot
    : entry;

/**
 * One row per setting.
 * - scopes: where it may appear: catalogue (site mirage mapping), project (top level), portal (project portal entry).
 * - parse(value, label, base?): the validator (throws; returns the normalised value).
 * - option: the createSimulator option it feeds (dotted for a member of an object option), or null.
 * - from: the precedence runtimeOptions applies (default portal > project > catalogue).
 * - resolve(value, where): catalogue resolution (paths, defaults) when it differs from parse; fallback when absent.
 * - identity: has a field of its own in runtimeIdentity(); redact: hashed there. A start compares the other rows with an
 *   option too, through portalSettings().
 * - doc: one line of purpose; contract: the document of a contract-level key.
 */
export const MIRAGE_SETTINGS = Object.freeze({
  project: {
    scopes: ['catalogue'],
    option: null,
    doc: 'Project file of this site, relative to the catalogue folder.',
    parse: (value, label) => {
      if (value != null) text(value, label);
      return value;
    },
    resolve: (value, { configDir }) => (value ? path.resolve(configDir, value) : null),
    fallback: null,
  },
  solutionRoots: {
    scopes: ['catalogue'],
    option: null,
    doc: 'Unpacked Solution folders and Solution ZIPs, relative to the portal checkout root.',
    parse: (value, label) => {
      if (!Array.isArray(value)) throw new Error(`${label} must be an array of folders`);
      value.forEach((root, index) => text(solutionRootPath(root), `${label}[${index}]`));
      return value;
    },
    resolve: (value, { sourceRoot }) => value.map((root) => path.resolve(sourceRoot, solutionRootPath(root))),
    fallback: [],
  },
  solutionOrder: {
    scopes: ['catalogue', 'project'],
    option: 'solutionOrder',
    doc: 'derived (Solution dependency order, independent Solutions as listed; default) or explicit (listed order).',
    parse: choice(
      ['derived', 'explicit'],
      'must be derived (Solution dependency order, the default) or explicit (the listed solutionRoots order)',
    ),
    resolve: (value) => (value === 'explicit' ? 'explicit' : 'derived'),
    fallback: 'derived',
  },
  dataPacks: {
    scopes: ['catalogue', 'project'],
    option: 'dataPacks',
    from: ['catalogue'],
    doc: 'Trusted pack modules ({ id, module } or a path). Project packs reach the runtime through the project summary.',
    parse: (value, label) => {
      if (!Array.isArray(value)) throw new Error(`${label} must be an array of module paths or {id, module} objects`);
      value.forEach((entry, index) => {
        const at = `${label}[${index}]`;
        if (typeof entry === 'string') return text(entry, at);
        if (!isPlainObject(entry)) throw new Error(`${at} must be a mapping`);
        for (const key of Object.keys(entry))
          if (!['id', 'module'].includes(key))
            throw new Error(`Unknown setting ${at}.${key}${expectedKeys(['id', 'module'])}`);
        text(entry.module, `${at}.module`);
        if (entry.id !== undefined && (typeof entry.id !== 'string' || !PACK_ID.test(entry.id)))
          throw new Error(`${at}.id must match ${PACK_ID}`);
      });
      return value;
    },
    resolve: (value, { configDir }) =>
      value.map((entry) =>
        typeof entry === 'string'
          ? { id: null, module: path.resolve(configDir, entry) }
          : { id: entry.id ?? null, module: path.resolve(configDir, entry.module) },
      ),
    fallback: [],
  },
  // Trusted project code, as dataPacks are: a custom connector's C# script runs only when this list names its connector
  // and the SHA-256 of its script.csx text (custom-connector-script.mjs scriptHash); any other script is refused.
  connectorScripts: {
    scopes: ['catalogue', 'project'],
    option: 'connectorScripts',
    identity: true,
    doc: 'Trusted custom connector C# scripts ({ connector, sha256 }); any other script.csx is refused.',
    parse: (value, label) => {
      if (value == null) return [];
      if (!Array.isArray(value)) throw new Error(`${label} must be an array of { connector, sha256 } entries`);
      return value.map((entry, index) => {
        const at = `${label}[${index}]`;
        if (!isPlainObject(entry)) throw new Error(`${at} must be a mapping`);
        for (const key of Object.keys(entry))
          if (!['connector', 'sha256'].includes(key))
            throw new Error(`Unknown setting ${at}.${key}${expectedKeys(['connector', 'sha256'])}`);
        text(entry.connector, `${at}.connector`);
        if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(entry.sha256))
          throw new Error(`${at}.sha256 must be the 64 hex digit SHA-256 of the script.csx text`);
        return { connector: entry.connector, sha256: entry.sha256.toLowerCase() };
      });
    },
  },
  port: {
    scopes: ['catalogue', 'project'],
    option: null,
    doc: 'Local port (0 chooses a free port). A project with several portals uses consecutive ports from this one.',
    parse: (value, label) => {
      if (value != null && (!Number.isInteger(value) || value < 0 || value > 65535))
        throw new Error(`${label} must be an integer from 0 to 65535 (0 chooses a free port)`);
      return value;
    },
    resolve: (value) => (Number.isInteger(value) ? value : null),
    fallback: null,
  },
  stateFile: {
    scopes: ['project'],
    option: null,
    doc: 'State file of the project, relative to the project file. Give it a folder of its own under .paqvilo/, because file bytes, caches and keys lie beside it. With several portals DIR/FILE becomes DIR/<portal>/FILE. It wins over stateDirectory.',
    parse(value, label, base) {
      if (value == null) return null;
      text(value, label);
      return base ? path.resolve(base, value) : value;
    },
  },
  browser: {
    scopes: ['project'],
    option: null,
    doc: 'Browser settings of mirage dev for this project, over the browser settings of the catalogue: channel, headless, profile, profileDir, userDataDir, profileDirectory, cdpUrl, debugPort and bypassCSP. Folders are relative to the project file.',
    parse: projectBrowserSettings,
  },
  // Read by the command that starts the runtime (launchChoices). They never decide whether a running one is reused,
  // except the heap, which the start command compares itself.
  startupTimeout: {
    scopes: ['catalogue', 'project'],
    option: null,
    doc: 'Longest start-up silence of mirage start and dev in milliseconds (1000 to 600000, default 120000).',
    parse: startupTimeoutSetting,
  },
  preStart: {
    scopes: ['catalogue', 'project'],
    option: null,
    doc: 'Trusted commands that mirage start and dev run first, each a list of arguments or an object with command, inputs, outputs, passEnv and plainEnv; an input { sourceRoot: path } follows the checkout; a failure stops the start.',
    parse: preStartSetting,
  },
  nodeHeapMb: {
    scopes: ['catalogue', 'project'],
    option: null,
    doc: "Heap limit of the runtime's Node process in MB (256 to 1048576).",
    parse: nodeHeapSetting,
  },
  dotnetBuilds: {
    scopes: ['catalogue', 'project'],
    option: null,
    contract: 'mirage/docs/companion-builds.md',
    doc: '.NET projects that companion services run ({ project, root, configuration, framework, output, inputs } by name). mirage start and dev build those that the services name in builds.',
    parse: (value, label, base) => dotnetBuildSettings(value, label, base),
    resolve: (value, { configDir, sourceRoot }) =>
      dotnetBuildSettings(value, 'mirage.dotnetBuilds', configDir, sourceRoot),
  },
  companionServices: {
    scopes: ['catalogue', 'project'],
    option: 'companionServices',
    identity: true,
    redact: true,
    doc: 'Trusted local companions of a catalogue site or standalone version 2 project.',
    parse: (value, label, base) => companions(value, label, base, pluginOutboundSettings),
  },
  profiles: {
    scopes: ['catalogue'],
    option: null,
    doc: 'Named startup profiles for a portal and its companion services.',
    parse: (value, label, base) => startupProfiles(value, label, base, pluginOutboundSettings),
  },
  operations: {
    scopes: ['catalogue', 'project'],
    option: 'operations',
    identity: true,
    contract: 'mirage/docs/operations.md',
    doc: 'Default local modes and flow activation by operation key; a startup profile or an administration choice wins.',
    parse: operationMap,
  },
  operationGroups: {
    scopes: ['catalogue', 'project'],
    option: null,
    contract: 'mirage/docs/operations.md',
    doc: 'Named sets of operations and pluginRules that startup profiles and companion services list in operationGroups.',
    parse: operationGroups,
  },
  preset: {
    scopes: ['catalogue', 'project'],
    option: null,
    doc: 'Startup data preset ID.',
    parse: (value, label) => {
      if (value != null && (typeof value !== 'string' || !PRESET_ID.test(value)))
        throw new Error(`${label} must be a preset ID (letters, numbers, underscores, dots or hyphens)`);
      return value;
    },
    resolve: (value) => value ?? null,
    fallback: null,
  },
  presetMode: {
    scopes: ['catalogue', 'project'],
    option: null,
    doc: 'always (default) or bootstrap.',
    parse: choice(['bootstrap', 'always'], 'must be bootstrap or always'),
    resolve: (value) => value || undefined,
  },
  presetConfiguration: {
    scopes: ['catalogue', 'project'],
    option: null,
    doc: 'data-only or apply.',
    parse: choice(['data-only', 'apply'], 'must be data-only or apply'),
    resolve: (value) => value || undefined,
  },
  confinePortalPages: {
    scopes: ['catalogue', 'project', 'portal'],
    option: 'contentPolicyDefaults.confinePortalPages',
    from: ['catalogue', 'portal', 'project'],
    doc: 'Confine portal pages with a content security policy.',
    parse: policyKey('confinePortalPages'),
  },
  externalAssets: {
    scopes: ['catalogue', 'project', 'portal'],
    option: 'contentPolicyDefaults.externalAssets',
    from: ['catalogue', 'portal', 'project'],
    doc: 'Allow external assets in confined pages.',
    parse: policyKey('externalAssets'),
  },
  externalFrameOrigins: {
    scopes: ['catalogue', 'project', 'portal'],
    option: 'contentPolicyDefaults.externalFrameOrigins',
    from: ['catalogue', 'portal', 'project'],
    doc: 'Origins confined pages may frame.',
    parse: policyKey('externalFrameOrigins'),
  },
  localResources: {
    scopes: ['catalogue', 'project'],
    option: 'localResources',
    identity: true,
    doc: 'Local files that pages load instead of external scripts, style sheets and frames, and quiet stand-ins.',
    parse: (value, label, base) => (value == null ? undefined : localResourceSettings(value, label, base)),
    resolve: (value, { configDir }) =>
      value == null ? undefined : localResourceSettings(value, 'mirage.localResources', configDir),
  },
  observed: {
    scopes: ['catalogue', 'portal', 'project'],
    option: 'observed',
    doc: 'Observed platform behaviour of the site (validated by observedConfig).',
    parse: (value, label) => {
      if (value != null && !isPlainObject(value))
        throw new Error(`${label} must be an object such as { loginPath: /SignIn }`);
      return value;
    },
    // resolveCatalogueSettings() adds the roots of the plug-in sources: they depend on the deployment profiles.
    resolve: (value) => (isPlainObject(value) ? copyObserved(value) : null),
    fallback: null,
  },
  dataModel: {
    scopes: ['catalogue', 'portal'],
    option: 'dataModel',
    doc: 'The Power Pages data model of the website export (standard or enhanced), only when the export does not record it. Unrelated to deployment profiles that share these names.',
    parse: (value, label) => platformFact('dataModel', value, label),
    resolve: (value) => value || undefined,
  },
  authorizationModel: {
    scopes: ['catalogue', 'portal'],
    option: 'authorizationModel',
    doc: 'How the site checks table permissions (standard, or enhanced for enhanced authorization), only when the export does not record it.',
    parse: (value, label) => platformFact('authorizationModel', value, label),
    resolve: (value) => value || undefined,
  },
  bootstrapVersion: {
    scopes: ['catalogue', 'portal'],
    option: 'bootstrapVersion',
    doc: 'The Bootstrap version of the site (3 or 5), only when the export has no site setting Site/BootstrapV5Enabled.',
    parse: (value, label) => platformFact('bootstrapVersion', value, label),
    resolve: (value) => value || undefined,
  },
  compat: {
    scopes: ['catalogue'],
    option: 'localOverrides',
    resolved: 'localOverrides',
    doc: 'Local compatibility adapters.',
    parse: overrideKey('compat'),
    resolve: null,
  },
  head: {
    scopes: ['catalogue'],
    option: 'localOverrides',
    resolved: 'localOverrides',
    doc: 'Local head stylesheets and scripts.',
    parse: overrideKey('head'),
    resolve: null,
  },
  render: {
    scopes: ['catalogue'],
    option: 'render',
    identity: true,
    doc: 'Liquid render limits.',
    parse: (value) => renderSettings(value),
  },
  trace: {
    scopes: ['catalogue', 'project'],
    option: 'trace',
    doc: 'Local request tracing: level (off, summary or full), retained traces, spans per trace, payload bytes, persist.',
    parse: (value, label) => traceSettings(value, label),
  },
  time: {
    scopes: ['catalogue', 'project'],
    option: 'time',
    doc: 'Server time and record dates: server (the time to start with), zone, tokens, pages, asOf, exclude, situations and the situation to start with.',
    parse: (value, label) => {
      timeSettings(value, label);
      return value;
    },
  },
  logs: {
    scopes: ['catalogue', 'project'],
    option: 'logs',
    doc: 'Runtime log stream history: retain (log lines kept for the _sim Activity log stream and GET /_sim/api/logs, default 2000; 0 keeps none).',
    parse: (value, label) => logSettings(value, label),
  },
  sourceMaps: {
    scopes: ['catalogue', 'project', 'portal'],
    option: 'sourceMaps',
    identity: true,
    doc: 'Append local file-backed debugger metadata to scripts and stylesheets (default true). Set false for original asset bytes.',
    parse: (value, label) => {
      if (value != null && typeof value !== 'boolean') throw new Error(`${label} must be true or false`);
      return value;
    },
  },
  personaContexts: {
    scopes: ['catalogue'],
    option: 'personaContexts',
    doc: 'Persona context runtimes.',
    parse: (value) => personaContextSettings(value),
  },
  identityProvider: {
    scopes: ['catalogue'],
    option: 'identityProvider',
    doc: 'Local external identity provider.',
    parse: (value) => identityProviderSettings(value),
  },
  deploymentProfiles: {
    scopes: ['catalogue', 'project', 'portal'],
    option: 'deploymentProfiles',
    from: ['catalogue', 'portal', 'project'],
    identity: true,
    doc: 'Deployment profile files.',
    parse: (value, label, base) => resolveDeploymentProfiles(value, base),
    resolve: (value, { configDir, sourceRoot, sourceDir }) =>
      resolveDeploymentProfiles(value, configDir, { sourceRoot, sourceDir }),
  },
  corrections: {
    scopes: ['catalogue', 'project', 'portal'],
    option: 'corrections',
    from: ['catalogue', 'portal', 'project'],
    identity: true,
    doc: 'Files with local corrections of the exported portal, applied in memory after the deployment profile.',
    parse: (value, label, base) => resolveCorrectionFiles(value, base, label),
    resolve: (value, { configDir }) => resolveCorrectionFiles(value, configDir, 'mirage.corrections'),
  },
  // Read by the checks (doctor, analyze, preflight, inspect); a runtime never uses it.
  acceptedFindings: {
    scopes: ['catalogue', 'project', 'portal'],
    option: null,
    doc: 'Files that list known findings of the checks, each with a reason. A listed finding does not fail a check.',
    parse: (value, label, base) => resolveAcceptedFindings(value, base, label),
    resolve: (value, { configDir }) => resolveAcceptedFindings(value, configDir),
  },
  // Read by capture-configuration, compare-hosted and doctor; a runtime never uses it.
  plainValues: {
    scopes: ['catalogue', 'project'],
    option: null,
    doc: 'Names of environment variables and site settings that a person reviewed: their values are no secrets, so a capture of the hosted site may keep them as text.',
    parse: plainValueNames,
  },
  // Read by capture-data and compare-data. A start sees only the files that exist, as datasets (withHostedDatasets).
  hostedData: {
    scopes: ['catalogue'],
    option: null,
    doc: 'Rows that capture-data may read from the hosted environment, by dataset: tables with their columns, and the file a start takes the rows from.',
    parse: hostedDataSettings,
  },
  platform: {
    scopes: ['catalogue', 'project', 'portal'],
    option: 'platform',
    from: ['catalogue', 'portal', 'project'],
    identity: true,
    doc: 'Platform settings of the organization.',
    parse: (value, label) => platformConfig(value, label),
  },
  pluginOutbound: {
    scopes: ['catalogue', 'project'],
    option: 'pluginOutbound',
    identity: true,
    doc: 'Loopback-only HTTP for CLR plug-ins and optional URL prefix rewrites to loopback.',
    parse: pluginOutboundSettings,
  },
  publicOrigins: {
    scopes: ['catalogue', 'portal', 'project'],
    option: 'publicOrigins',
    identity: true,
    doc: 'Exact origins besides loopback under which your own gateway reaches the pages of the site, never its administration.',
    parse: (value, label) => (value == null ? undefined : originList(value, label)),
  },
  webhookOrigins: {
    scopes: ['catalogue', 'project'],
    option: 'webhookOrigins',
    identity: true,
    doc: 'Exact origins that registered web hooks may call besides loopback, such as http://backend:8080 of a container.',
    parse: (value, label) => webhookOriginSettings(value, label),
  },
  uploadedAssemblies: {
    scopes: ['catalogue', 'project'],
    option: 'uploadedAssemblies',
    identity: true,
    doc: 'clr (default) or placeholder: the default mode of a plug-in step whose type is in an uploaded assembly.',
    parse: choice(['clr', 'placeholder'], 'must be clr or placeholder'),
  },
  // Trusted project content, as dataPacks are: a file <registered assembly name>.dll with the registered identity replaces
  // the exported Solution assembly bytes at source import (solution-metadata.mjs attachSolutionAssemblyContent).
  pluginAssemblyBuilds: {
    scopes: ['catalogue', 'project'],
    option: 'pluginAssemblyBuilds',
    identity: true,
    doc: 'Folder of locally built plug-in assemblies (<assembly name>.dll) that replace exported Solution assembly bytes.',
    ...pluginFolder,
  },
  pluginAssemblySources: {
    scopes: ['catalogue', 'project'],
    option: 'pluginAssemblySources',
    identity: true,
    doc: 'C# source folder, list of folders or { folders, exclude, compare } for stale build warnings. Use { sourceRoot: path } to follow a checkout.',
    parse: (value, label, base) => pluginSourceSettings(value, label, base),
    resolve: (value, { configDir, sourceRoot }) =>
      pluginSourceSettings(value, 'mirage.pluginAssemblySources', configDir, sourceRoot),
  },
  // Trusted project content, as dataPacks are: every top-level *.dll joins each uploaded-assembly CLR runtime as an
  // assembly the platform sandbox supplies (plugin-uploaded.mjs readSandboxAssemblies), read once per host start.
  pluginSandboxAssemblies: {
    scopes: ['catalogue', 'project'],
    option: 'pluginSandboxAssemblies',
    identity: true,
    doc: 'Folder of assemblies the platform sandbox supplies to uploaded plug-in assemblies (for example a JSON library).',
    ...pluginFolder,
  },
  dataverse: {
    scopes: ['catalogue', 'project'],
    option: 'dataverse',
    identity: true,
    doc: 'Simulated Dataverse API.',
    parse: (value, label) => dataverseSettings(value, label),
  },
  runtime: {
    scopes: ['catalogue', 'project'],
    option: 'runtime',
    identity: true,
    doc: 'power-pages, model-driven or dataverse-api.',
    parse: (value, label) => runtimeSettings(value, label),
  },
  simulation: {
    scopes: ['catalogue', 'project'],
    option: 'simulation',
    identity: true,
    doc: 'dry-run, simulation or deep.',
    parse: (value, label) => simulationSettings(value, label),
  },
  modelDriven: {
    scopes: ['catalogue', 'project'],
    option: 'modelDriven',
    identity: true,
    doc: 'Model-driven host settings.',
    parse: (value, label, base) => modelDrivenSettings(value, label, base),
  },
  environmentVariables: {
    scopes: ['catalogue', 'project'],
    option: 'environmentVariables',
    identity: true,
    redact: true,
    addsUp: true,
    doc: 'Local environment-variable values by schema name, over every value of a Solution, a deployment profile and a correction.',
    parse: launchEnvironment,
  },
  // Paths only: the key files are read where tokens are signed (auth-token.mjs), never copied into options or state.
  implicitGrant: {
    scopes: ['catalogue', 'project'],
    option: 'implicitGrant',
    identity: true,
    doc: 'Your own implicit grant token signing keys: signingKeys of { privateKeyFile, thumbprint } (PEM RSA files outside the export; a thumbprint applies when CustomCertificates/ImplicitGrantflow names it).',
    parse: (value, label, base) => implicitGrantSettings(value, label, base),
  },
  // Contract keys whose validators live in their owning modules (registered when those modules load).
  connections: {
    scopes: ['catalogue', 'project'],
    option: 'connections',
    identity: true,
    pending: 'connector-runtime.mjs',
    contract: 'mirage/docs/operations.md',
    doc: 'Local connections by connection id.',
    parse: lazy('connections', 'connector-runtime.mjs'),
  },
  secrets: {
    scopes: ['catalogue', 'project'],
    option: 'secrets',
    identity: true,
    redact: true,
    pending: 'secret-resolver.mjs',
    doc: 'Secrets by <vault>/<secret>: an environment variable or a DPAPI-protected value, never a literal.',
    parse: lazy('secrets', 'secret-resolver.mjs'),
  },
  localServices: {
    scopes: ['catalogue', 'project'],
    option: 'localServices',
    identity: true,
    pending: 'local-services.mjs',
    doc: 'Declared local services to probe. Set browserAccess on an HTTP service to allow portal connections to its loopback origin under confinement.',
    parse: lazy('localServices', 'local-services.mjs'),
  },
  providers: {
    scopes: ['catalogue', 'project'],
    option: 'providers',
    identity: true,
    pending: 'storage-provider.mjs, message-bus.mjs, outbox.mjs',
    contract:
      'mirage/docs/storage-providers.md, mirage/docs/messaging-and-outbox.md, mirage/docs/azure-sdk-endpoints.md',
    doc: 'Storage routes, messaging providers, the outbox and the Azure SDK endpoints.',
    parse: providersParse,
  },
  canvas: {
    scopes: ['catalogue', 'project'],
    option: 'canvas',
    identity: true,
    pending: 'canvas-source.mjs',
    contract: 'mirage/docs/canvas-apps.md',
    doc: 'Canvas surface switch (enabled) and project canvas app sources (sources).',
    parse: lazy('canvas', 'canvas-source.mjs'),
  },
  pcf: {
    scopes: ['catalogue', 'project'],
    option: 'pcf',
    identity: true,
    contract: 'mirage/docs/code-components.md',
    doc: 'Code component build outputs (sources), the per-resource byte cap (maxResourceBytes), local React/ReactDOM/Fluent UI files (platformLibraries) and the Liquid tag dataset binding (liquidDatasetBinding: none, the default as on Power Pages, or view, a local-only explicit view binding through the portal Web API).',
    parse: (value, label, base) => pcfSettings(value, label, base),
  },
  codeApps: {
    scopes: ['catalogue', 'project'],
    option: 'codeApps',
    identity: true,
    pending: 'code-apps-config.mjs',
    contract: 'mirage/docs/code-apps.md',
    doc: 'Code apps served under /_apps/code/.',
    parse: lazy('codeApps', 'code-apps-config.mjs', 'array'),
  },
});
for (const row of Object.values(MIRAGE_SETTINGS)) Object.freeze(row.scopes) && Object.freeze(row);

const inScope = (scope) => Object.keys(MIRAGE_SETTINGS).filter((key) => MIRAGE_SETTINGS[key].scopes.includes(scope));
/** Keys a catalogue site's `mirage` mapping (and `defaults.mirage`) accepts. */
export const catalogueKeys = () => inScope('catalogue');
/** Top-level project keys that are settings (structural project keys stay in project-config.mjs). */
export const projectKeys = () => inScope('project');
/** Keys a project portal entry may set. */
export const portalKeys = () => inScope('portal');
/** Contract keys whose owning module has not registered its parser yet. */
export const pendingSettingParsers = () =>
  Object.keys(MIRAGE_SETTINGS).filter(
    (key) =>
      MIRAGE_SETTINGS[key].pending &&
      !(key === 'providers'
        ? ['providers.storage', 'providers.messaging', 'providers.outbox'].every((part) => parsers.has(part))
        : parsers.has(key)),
  );

/** Validates one setting through its row; pending parsers append CONFIG_KEY_PARSER_PENDING to `diagnostics`. */
export function parseSetting(key, value, { label = key, base, diagnostics } = {}) {
  const row = MIRAGE_SETTINGS[key];
  if (!row) throw new Error(`Unknown Mirage setting ${label}`);
  return row.parse(value, label, base, diagnostics);
}

/**
 * Catalogue resolution of a site's mirage mapping: every row that is set resolves (paths against
 * the catalogue folder or the portal checkout), and rows with a fallback appear even when unset.
 * compat/head resolve together into localOverrides in lense/config.mjs.
 */
export function resolveCatalogueSettings(value, where) {
  const result = {};
  for (const [key, row] of Object.entries(MIRAGE_SETTINGS)) {
    if (!row.scopes.includes('catalogue') || row.resolve === null) continue;
    let resolved;
    if (value[key] === undefined || (row.resolve && value[key] === null)) resolved = row.fallback;
    else if (row.resolve) resolved = row.resolve(value[key], where);
    else resolved = row.parse(value[key], `mirage.${key}`, where.configDir);
    if (resolved !== undefined) result[key] = resolved;
  }
  // In catalogue settings a relative plug-in source root resolves against the catalogue's sourceRoot (the portal
  // checkout root, like `source`), not the catalogue folder; an absent root is sourceRoot. A project file resolves a
  // relative root against its own folder instead.
  result.observed = withPluginSourceRoots(result.observed, where.sourceRoot, result.deploymentProfiles);
  return withCompanionBuilds(withHostedDatasets(expandOperationGroups(result, 'mirage')), 'mirage');
}

/** Resolved settings whose startup profiles also have the datasets of `hostedData`. */
function withHostedDatasets(settings) {
  const { hostedData, profiles } = settings;
  if (!hostedData || !profiles) return settings;
  const filled = Object.entries(profiles).map(([name, profile]) => [
    name,
    { ...profile, datasets: hostedDatasets(hostedData, profile.datasets) },
  ]);
  return { ...settings, profiles: Object.fromEntries(filled) };
}

const lookup = (source, row, key) => source?.[row.resolved ?? key];
function assign(options, option, value) {
  const [name, member] = option.split('.');
  if (!member) options[name] = value;
  else options[name] = { ...options[name], [member]: value };
}

/**
 * createSimulator options of every registered key. Each argument is a resolved shape: `project` from
 * resolveProjectConfig, `portal` one of its `portals`, `catalogue` from resolveMirageConfig. The first
 * set value (not null/undefined) wins in the row's precedence, by default portal > project > catalogue. A row that
 * `addsUp` takes the environment variables of all of them, and the first one that has a variable decides about it.
 */
export function runtimeOptions({ project = null, portal = null, catalogue = null, args = {} } = {}) {
  const options = {};
  // The Solution inventory shares the site's analysis budget, outside the mirage mapping.
  const limits = project?.analysisLimits ?? catalogue?.analysisLimits;
  if (limits) options.analysisLimits = limits;
  const sources = { portal, project, catalogue };
  for (const [key, row] of Object.entries(MIRAGE_SETTINGS)) {
    if (!row.option) continue;
    const order = (row.from ?? ['portal', 'project', 'catalogue']).filter((scope) => row.scopes.includes(scope));
    const values = order.map((scope) => lookup(sources[scope], row, key)).filter((value) => value != null);
    if (values.length) assign(options, row.option, row.addsUp ? mergedByName(...values.toReversed()) : values[0]);
  }
  const profile = selectedProfile(args, catalogue);
  applyStartupOptions(options, args, profile);
  if (!profile && catalogue?.hostedData) assignHostedDatasets(options, args, catalogue.hostedData);
  return options;
}

/** A start without a profile applies the datasets of `hostedData` too. */
function assignHostedDatasets(options, args, hostedData) {
  const datasets = hostedDatasets(hostedData);
  const kind = args.runtime ?? options.runtime?.kind ?? 'power-pages';
  if (datasets.length && kind === 'power-pages') options.startupProfile = { ...options.startupProfile, datasets };
}

function assignPortalCompanions(options, args, profile) {
  // Portal services belong to their own listener, including siblings of a shared organization.
  // Named profiles already have their effective service list after catalogue resolution.
  const kind = args.runtime ?? options.runtime?.kind ?? 'power-pages';
  if (kind === 'power-pages' && options.companionServices) {
    if (!profile && options.companionServices.length)
      options.startupProfile = { companionServices: options.companionServices };
    delete options.companionServices;
  }
}

/** `providers` with those of a startup profile over them. `label` names the profile's setting in a refusal. */
const profileProviders = (providers, profile, label) =>
  profile?.providers == null ? providers : providersParse(mergeProviders(providers, profile.providers), label);

/** Refuses startup profiles whose `providers` are invalid together with those of the merged settings they stand in. */
export function checkProfileProviders(settings, label) {
  for (const name of Object.keys(settings?.profiles ?? {}))
    profileProviders(
      settings.providers,
      inheritProfile(settings.profiles, name, `${label}.profiles`),
      `${label}.profiles.${name}.providers`,
    );
}

/** Runtime options with the `providers` of their startup profile applied. Options that have them already stay the same. */
export function withProfileProviders(options) {
  const { startupProfile, additionalPortals } = options;
  if (Array.isArray(additionalPortals))
    for (const [index, portal] of additionalPortals.entries())
      profileProviders(
        options.providers,
        portal.startupProfile,
        `additionalPortals[${index}].startupProfile.providers`,
      );
  if (startupProfile?.providers == null) return options;
  return { ...options, providers: profileProviders(options.providers, startupProfile, 'startupProfile.providers') };
}

function applyProfile(options, profile) {
  options.startupProfile = profile;
  if (profile.providers != null)
    options.providers = profileProviders(options.providers, profile, `mirage.profiles.${profile.name}.providers`);
  if (profile.environmentVariables)
    options.environmentVariables = mergedByName(options.environmentVariables, profile.environmentVariables);
  if (profile.deploymentProfile)
    options.deploymentProfiles = { ...options.deploymentProfiles, default: profile.deploymentProfile };
  if (profile.corrections && options.corrections)
    options.corrections = { ...options.corrections, default: profile.corrections };
}

function applyStartupOptions(options, args, profile) {
  assignPortalCompanions(options, args, profile);
  if (profile) applyProfile(options, profile);
  if (args.corrections !== undefined)
    options.corrections = withCorrectionSwitch(
      options.corrections,
      correctionSwitch(args.corrections, '--corrections'),
    );
  const port = args['dataverse-port'];
  if (port !== undefined && (!/^\d+$/.test(port) || Number(port) > 65535))
    throw new Error('--dataverse-port must be an integer from 0 to 65535.');
  const explicit = args['dataverse-enabled'] || port !== undefined;
  if (profile?.dataverse || explicit) {
    const dataverse = {
      ...profile?.dataverse,
      ...(explicit ? { enabled: true } : {}),
      ...(port !== undefined ? { port: Number(port) } : {}),
    };
    options.dataverse = { ...options.dataverse, ...dataverse };
    // Shared profiles compare only the fields they request, after explicit command-line overrides.
    if (profile && explicit) options.startupProfile = { ...profile, dataverse };
  }
  return options;
}

function selectedProfile(args, catalogue) {
  if (args.profile === undefined) return null;
  if (!Object.hasOwn(catalogue?.profiles ?? {}, args.profile)) throw unknownProfile(args.profile, catalogue?.profiles);
  return catalogue.profiles[args.profile];
}

/**
 * Names of the registered settings authored in the given resolved sources (same shapes as runtimeOptions), sorted; values
 * are only compared with the row's fallback and with an empty list or map, which resolution fills in for an unset key. compat and head resolve together
 * into localOverrides, so each is found by its own member there.
 */
export function configuredSettingKeys({ project = null, portal = null, catalogue = null } = {}) {
  const sources = { portal, project, catalogue };
  const member = {
    compat: (value) => Object.keys(value?.compat ?? {}).length > 0,
    head: (value) => (value?.assets?.length ?? 0) > 0,
  };
  const present = (source, row, key) =>
    member[key]
      ? member[key](source?.[row.resolved])
      : source?.[key] != null &&
        ![JSON.stringify(row.fallback ?? null), '{}', '[]'].includes(JSON.stringify(source[key]));
  return Object.keys(MIRAGE_SETTINGS)
    .filter((key) => MIRAGE_SETTINGS[key].scopes.some((scope) => present(sources[scope], MIRAGE_SETTINGS[key], key)))
    .sort(/* NOSONAR: preserve default string coercion */);
}

/** The registered options found in an options object (for runtimes that forward their settings). */
export function settingOptions(options = {}, { exclude = [] } = {}) {
  const names = new Set(
    Object.values(MIRAGE_SETTINGS)
      .map((row) => row.option?.split('.')[0])
      .filter(Boolean),
  );
  return Object.fromEntries(
    Object.entries(options).filter(
      ([name, value]) => names.has(name) && !exclude.includes(name) && value !== undefined,
    ),
  );
}

/** `value` with the keys of every mapping in one order. */
export const stable = (value) => {
  if (Array.isArray(value)) return value.map(stable);
  if (isPlainObject(value))
    return Object.fromEntries(
      Object.keys(value)
        .sort(/* NOSONAR: preserve default string coercion */)
        .map((key) => [key, stable(value[key])]),
    );
  return value;
};

const servicesOf = (options) => [
  ...(options.companionServices ?? []),
  ...(options.startupProfile?.companionServices ?? []),
];

// A service keeps running the files it was started from, so another build needs a fresh process.
function companionBuildIdentity(options) {
  const builds = servicesOf(options).flatMap((service) => service.builds ?? []);
  if (!builds.length) return {};
  return { companionBuilds: Object.fromEntries(builds.map((build) => [build.output, builtResult(build)])) };
}

function companionEnvironmentIdentity(options) {
  const services = servicesOf(options);
  const selected = services.filter((service) => service.passEnv?.length);
  const clients = new Set(services.map((service) => service.clientId?.toLowerCase()));
  const applications = (options.dataverse?.applications ?? []).filter(
    (app) => app.secretEnvironmentVariable && clients.has(app.appId),
  );
  if (!selected.length && !applications.length) return {};
  // Changing a checkout path or rotating a local app credential requires a fresh child process.
  const values = {
    forwarded: selected.map((service) => companionEnvironment(service)),
    credentials: applications.map((app) => [app.appId, process.env[app.secretEnvironmentVariable]]),
  };
  return { companionEnvironment: 'sha256:' + createHash('sha256').update(JSON.stringify(values)).digest('hex') };
}

/**
 * The `identity` rows of the options; secret-bearing ones are hashed. Whether a running runtime can be reused also depends
 * on portalSettings(). Pass both the effectiveSettings() (effective-settings.mjs), so that inherited values count.
 */
export function runtimeIdentity(options = {}) {
  const identity = { ...companionEnvironmentIdentity(options), ...companionBuildIdentity(options) };
  // A running process keeps its original environment. An invalid choice is refused where the CLR host starts.
  identity.clrRuntime =
    process.platform === 'win32' && process.env.PAQVILO_CLR_RUNTIME !== 'dotnet' ? 'netfx' : 'dotnet';
  if (options.analysisLimits) identity.analysisLimits = stable(options.analysisLimits);
  // Record false too. Earlier portal runtimes always held load and recorded no setting.
  if ((options.runtime?.kind ?? 'power-pages') === 'power-pages')
    identity.jqueryReadyBeforeLoad = options.localOverrides?.compat?.jqueryReadyBeforeLoad === true;
  identity.platformFacts = declaredFacts(options);
  // An `evidence` text changes nothing, so it is no reason for a new process and stays out of the session record.
  const applied = withoutConfigEvidence(options);
  for (const [key, row] of Object.entries(MIRAGE_SETTINGS)) {
    if (!row.identity || !row.option) continue;
    const value = stable(applied[row.option] ?? null);
    identity[key] =
      row.redact && value !== null
        ? `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`
        : value;
  }
  // A changed companion command or a different dataset must never reuse the previous profile's process.
  if (options.startupProfile) {
    // The launch settings of a profile change how a runtime is started, not what it serves.
    const { startupTimeout, preStart, nodeHeapMb, ...profile } = options.startupProfile; // NOSONAR: left out of the hash
    identity.startupProfile = createHash('sha256')
      .update(JSON.stringify(stable(profile)))
      .digest('hex');
  }
  return identity;
}

const OUTSIDE_IDENTITY = Object.values(MIRAGE_SETTINGS)
  .filter((row) => row.option && !row.identity)
  .map((row) => row.option.split('.')[0]);
/**
 * The settings of one portal that runtimeIdentity() leaves out, such as `observed` and `compat`. A start compares them
 * too, in a shared organization for each of its portals.
 */
export function portalSettings(options) {
  const applied = withoutConfigEvidence(options);
  return stable(Object.fromEntries(OUTSIDE_IDENTITY.map((name) => [name, applied[name] ?? null])));
}

/** The companion services that a start with these settings launches (assignPortalCompanions). */
function launchedServices(args, { project, catalogue, profile }) {
  const kind = args.runtime ?? project?.runtime?.kind ?? catalogue?.runtime?.kind ?? 'power-pages';
  if (profile && kind === 'power-pages') return profile.companionServices;
  return project?.companionServices ?? catalogue?.companionServices;
}

/**
 * The launch settings of one site: the startup profile, else the project file, else the catalogue site. A command-line
 * option replaces them where the command reads it.
 */
export function launchChoices(args = {}, { project = null, catalogue = null } = {}) {
  const profiles = catalogue?.profiles ?? {};
  const profile = Object.hasOwn(profiles, args.profile ?? '') ? profiles[args.profile] : null;
  const choice = (key) => profile?.[key] ?? project?.[key] ?? catalogue?.[key] ?? null;
  return {
    startupTimeout: choice('startupTimeout'),
    nodeHeapMb: choice('nodeHeapMb'),
    preStart: [...(choice('preStart') ?? []), ...buildSteps(launchedServices(args, { project, catalogue, profile }))],
  };
}

/** Where the startup preset comes from: the command line, the project file, the catalogue site, or none. */
function presetSource(args, project, catalogue) {
  if (args.preset) return 'cli';
  if (project?.preset) return 'project';
  return catalogue?.preset ? 'catalogue' : null;
}

/**
 * The startup preset of a runtime started to serve (`mirage serve`, `mirage dev`): the command line, else the project
 * file, else the catalogue site. Other commands take commandLinePreset.
 */
export function startupPresetChoice(args = {}, { project = null, catalogue = null } = {}) {
  const profile = selectedProfile(args, catalogue);
  const preset = args.preset ?? profile?.preset ?? project?.preset ?? catalogue?.preset ?? null;
  const from = profile?.preset && !args.preset ? 'profile' : presetSource(args, project, catalogue);
  return {
    preset,
    from,
    presetMode:
      args['preset-mode'] ?? (profile ? 'bootstrap' : (project?.presetMode ?? catalogue?.presetMode ?? 'always')),
    presetConfiguration:
      args['apply-configuration'] === true
        ? 'apply'
        : (project?.presetConfiguration ?? catalogue?.presetConfiguration ?? 'data-only'),
  };
}

/**
 * A presetMode the configuration states and the selected startup profile replaces: with a profile the mode is bootstrap,
 * so that switching profiles keeps the data. Only --preset-mode chooses another one.
 */
export function replacedPresetMode(args = {}, sources = {}) {
  const stated = sources.project?.presetMode ?? sources.catalogue?.presetMode;
  if (stated === undefined || stated === null || !selectedProfile(args, sources.catalogue)) return [];
  const { preset, presetMode } = startupPresetChoice(args, sources);
  if (args['preset-mode'] || !preset || stated === presetMode) return [];
  return [
    {
      code: 'PRESET_MODE_REPLACED_BY_PROFILE',
      severity: 'info',
      setting: 'presetMode',
      message: `presetMode: ${stated} has no effect with the startup profile ${args.profile}: a profile starts with ${presetMode} and keeps the data of an existing state. Pass --preset-mode ${stated} to start with it.`,
    },
  ];
}

/** The preset choice of a command that does not serve: the command line alone, no project or catalogue default. */
export function commandLinePreset(args = {}) {
  return {
    preset: args.preset ?? null,
    presetMode: args['preset-mode'] ?? 'always',
    presetConfiguration: args['apply-configuration'] === true ? 'apply' : 'data-only',
  };
}
