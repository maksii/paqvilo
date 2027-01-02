// Project settings, path resolution and validation for local readers and runtime startup.
import { assertKnownOptions } from './known-options.mjs';
import { validateCanvasDisplay } from './canvas-display.mjs';
import { validateDataverseAttributeErrorContexts } from './dataverse-attribute-context.mjs';
import { isTimeZoneName } from './portal-query-time-zone.mjs';
import { observedFirewall, observedIpRestrictions } from './edge-access.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { requiredArgument } from './required-argument.mjs';
import { contentPolicyDefaults } from './content-policy-defaults.mjs';
import { createHash } from 'node:crypto';
import YAML from '../../lense/yaml-lazy.mjs';
import { isSolutionRoot, SOLUTION_ROOT_KINDS } from '../solution-root-path.mjs';
import { OBSERVED_CHOICES, REMOVED_SETTINGS } from './observed-choices.mjs';
import { configEvidenceFindings } from './config-evidence.mjs';
import { isTenantAuthority } from './external-login.mjs';
import { resolveDeploymentProfiles } from './deployment-profiles.mjs';
import { resolveAcceptedFindings, resolveCorrectionFiles } from './corrections-settings.mjs';
import { observedLayers, overlayObserved, withObservedLayers, withPluginSourceRoots } from './observed-profiles.mjs';
import { parseSetting, projectKeys } from './config-keys.mjs';
import { declaredFacts, platformFact } from './platform-facts.mjs';
import {
  copyObserved,
  deepMerge,
  keepReplacing,
  mergedCorrections,
  mergedByName,
  withoutConfigEvidence,
  withoutEvidence,
} from './merge-settings.mjs';
import {
  chosenWorktreeSources,
  mainCheckoutFinding,
  mainCheckoutHint,
  sourceFinder,
} from '../../lense/source-worktree.mjs';
import { withoutReplacedBrowser } from '../../lense/browser-settings.mjs';
import { savedText } from '../../lense/local-file.mjs';
import { withCompanionBuilds } from './launch-settings.mjs';
import { expandOperationGroups } from './startup-profiles.mjs';
import { jsonErrorPosition, withoutContent } from './path-options.mjs';
import { nameChoices, expectedKeys } from './close-matches.mjs';
import { refuseRemovedProjectKeys } from './removed-project-keys.mjs';
import './settings-contracts.mjs';
import { codeComponentGuid } from './pcf-sources.mjs';
import { assertSigningKeyFiles } from './auth-token.mjs';

export { OBSERVED_CHOICES };

const VERSIONS = [1, 2];
const idPattern = /^[a-z0-9][a-z0-9._-]*$/i;
/** Structural project keys; every setting key is a row of config-keys.mjs (projectKeys()). */
export const PROJECT_ONLY_KEYS = [
  'version',
  'extends',
  'site',
  'defaultPortal',
  'default_portal',
  'portals',
  'solutions',
  'references',
  'referenceEnvironments',
  'presets',
  'lcid',
  'watch',
  'worktreeSources',
  'stateDirectory',
  'state_directory',
];
const KNOWN_KEYS = new Set([...PROJECT_ONLY_KEYS, ...projectKeys()]);
// Version 1 files keep loading unchanged: these settings came with version 2, so version 1 still ignores them.
const VERSION_2_KEYS = new Set(['port', 'stateFile', 'browser']);
const unknownKey = (key, version) => !KNOWN_KEYS.has(key) || (version < 2 && VERSION_2_KEYS.has(key));
const keysOfVersion = (version) => [...KNOWN_KEYS].filter((key) => !unknownKey(key, version));
// Setting rows resolved by dedicated code below (per portal, async or path-bearing); the loop parses the others.
const RESOLVED_SEPARATELY = new Set([
  'runtime',
  'solutionOrder',
  'dataPacks',
  'deploymentProfiles',
  'corrections',
  'confinePortalPages',
  'externalAssets',
  'externalFrameOrigins',
  'environmentVariables',
]);
// A resolved project carries a setting only when the file sets it, so a default (simulation, modelDriven, platform,
// dataverse) never masks a catalogue site's value in runtimeOptions(); readers take the default through defaultedSetting().
/** A project setting: the file's value, else the row's default. */
export const defaultedSetting = (project, key) => project?.[key] ?? parseSetting(key, undefined);

function list(value, label) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value;
}

function validateOrigin(value, label, allowLoopback = false) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    throw new Error(`${label} must be an HTTPS origin`);
  }
  if (
    !(
      url.protocol === 'https:' ||
      (allowLoopback && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    ) ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error(`${label} must be an HTTPS origin without credentials, path, query, or fragment`);
  return url.origin;
}

function applyObservedBasics(value, label, observed) {
  // portalId: the site's hosted portal id (the admin-center id, Microsoft.Dynamic365.Portal.id and a flow's siteId), which
  // differs from the website record id and is not in an export (hosted session F8 section 1).
  if (value.portalId != null) {
    if (typeof value.portalId !== 'string' || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(value.portalId))
      throw new Error(`${label}.portalId must be a GUID`);
    observed.portalId = value.portalId.toLowerCase();
  }
  if (value.canvasDisplay !== undefined)
    observed.canvasDisplay = validateCanvasDisplay(value.canvasDisplay, `${label}.canvasDisplay`);
  if (value.webApiFetchXmlTransport != null) {
    const transport = value.webApiFetchXmlTransport,
      limits = ['maxHeaderXmlBytes', 'maxUrlXmlBytes', 'maxConstructedXmlBytes'],
      fields = ['encoding', ...limits];
    if (
      !transport ||
      typeof transport !== 'object' ||
      Array.isArray(transport) ||
      transport.encoding !== 'double-rfc3986' ||
      Object.keys(transport).some((key) => !fields.includes(key)) ||
      limits.some((key) => !Number.isSafeInteger(transport[key]) || transport[key] < 1 || transport[key] > 4000000) ||
      transport.maxHeaderXmlBytes > transport.maxUrlXmlBytes ||
      transport.maxUrlXmlBytes > transport.maxConstructedXmlBytes
    )
      throw new Error(
        `${label}.webApiFetchXmlTransport requires double-rfc3986 encoding and ordered bounded integer XML byte budgets${expectedKeys(fields)}`,
      );
    observed.webApiFetchXmlTransport = { ...transport };
  }
  // A read cache the site was observed with (hosted session F1 follow-up: repeated identical reads were answered from a
  // cache for at least 195 s and under 415 s), so the lifetime must lie in that window.
  if (value.webApiReadCache != null) {
    const cache = value.webApiReadCache;
    if (
      !cache ||
      typeof cache !== 'object' ||
      Array.isArray(cache) ||
      Object.keys(cache).some((key) => key !== 'seconds' && key !== 'externalUpdates') ||
      (cache.externalUpdates !== undefined && cache.externalUpdates !== 'stale') ||
      !Number.isInteger(cache.seconds) ||
      cache.seconds < 195 ||
      cache.seconds > 414
    )
      throw new Error(
        `${label}.webApiReadCache must be { seconds } with an integer from 195 to 414 and optional externalUpdates: stale`,
      );
    observed.webApiReadCache = { ...cache };
  }
  if (value.webApiTwoDigitYearMax != null) {
    if (
      !Number.isInteger(value.webApiTwoDigitYearMax) ||
      value.webApiTwoDigitYearMax < 99 ||
      value.webApiTwoDigitYearMax > 9999
    )
      throw new Error(`${label}.webApiTwoDigitYearMax requires an integer from 99 through 9999`);
    observed.webApiTwoDigitYearMax = value.webApiTwoDigitYearMax;
  }
}

// How long a permission change takes to reach the generated roles of enhanced authorization (portal-authorization.mjs).
function applyRecordFilterDelay({ recordFilterDelaySeconds: seconds }, label, observed) {
  if (seconds == null) return;
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > 86400)
    throw new Error(`${label}.recordFilterDelaySeconds requires an integer from 0 through 86400`);
  observed.recordFilterDelaySeconds = seconds;
}

const observedObject = (item) => item && typeof item === 'object' && !Array.isArray(item);

function enhancedReadGrants(entries, label) {
  if (!Array.isArray(entries) || entries.length > 5000)
    throw new Error(`${label}.enhancedReadGrants requires a list of at most 5000 grants`);
  const seen = new Set();
  return entries.map((entry, index) => {
    const field = `${label}.enhancedReadGrants[${index}]`;
    if (!observedObject(entry) || Object.keys(entry).some((key) => !['webRoleId', 'privilege', 'state'].includes(key)))
      throw new Error(`${field} requires webRoleId, privilege and state only`);
    const { webRoleId, privilege, state } = entry;
    if (typeof webRoleId !== 'string' || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(webRoleId))
      throw new Error(`${field}.webRoleId must be a GUID`);
    if (typeof privilege !== 'string' || !/^prvRead[a-z_][a-z\d_]{0,127}$/i.test(privilege))
      throw new Error(`${field}.privilege must be a Read privilege name`);
    if (!['granted', 'missing', 'invalid-filter'].includes(state))
      throw new Error(`${field}.state must be granted, missing or invalid-filter`);
    const key = `${webRoleId}:${privilege}`.toLowerCase();
    if (seen.has(key)) throw new Error(`${field} repeats a web role and privilege`);
    seen.add(key);
    return { webRoleId: webRoleId.toLowerCase(), privilege, state };
  });
}

function normalizePermissionGroup(group, seen, counter, field, label) {
  if (!Array.isArray(group) || !group.length || group.length > 5000)
    throw new Error(`${label}.${field} requires nonempty bounded GUID groups`);
  return group.map((id) => {
    if (
      typeof id !== 'string' ||
      !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id) ||
      seen.has(id.toLowerCase()) ||
      ++counter.total > 5000
    )
      throw new Error(`${label}.${field} contains invalid, duplicate or excessive permission GUIDs`);
    seen.add(id.toLowerCase());
    return id.toLowerCase();
  });
}

function normalizePermissionTables(input, field, label) {
  const tables = {},
    counter = { total: 0 };
  for (const [table, groups] of Object.entries(input)) {
    const seen = new Set();
    if (!/^[_a-z][a-z\d_]{0,127}$/i.test(table) || !Array.isArray(groups) || groups.length > 5000)
      throw new Error(`${label}.${field} requires bounded ordered GUID groups for each logical table`);
    tables[table] = groups.map((group) => normalizePermissionGroup(group, seen, counter, field, label));
  }
  return tables;
}

function normalizePermissionOrder(order, field, label) {
  const fields = ['normalizedGraphHash', 'tables'];
  if (
    !observedObject(order) ||
    Object.keys(order).some((key) => !fields.includes(key)) ||
    typeof order.normalizedGraphHash !== 'string' ||
    !/^[a-f\d]{64}$/.test(order.normalizedGraphHash) ||
    !observedObject(order.tables) ||
    Object.keys(order.tables).length > 100
  )
    throw new Error(
      `${label}.${field} requires a normalized graph SHA256 and at most 100 logical tables${expectedKeys(fields)}`,
    );
  return {
    normalizedGraphHash: order.normalizedGraphHash,
    tables: normalizePermissionTables(order.tables, field, label),
  };
}

function applyObservedPermissionOrders(value, label, observed) {
  for (const field of ['tablePermissionGrantOrder', 'odataPermissionGrantOrder'])
    if (value[field] != null) observed[field] = normalizePermissionOrder(value[field], field, label);
}

function applyObservedFetchSettings(value, label, observed) {
  if (value.webApiGlobalMetadataVersion != null) {
    if (typeof value.webApiGlobalMetadataVersion !== 'string' || !/^\d{1,20}$/.test(value.webApiGlobalMetadataVersion))
      throw new Error(`${label}.webApiGlobalMetadataVersion must be a bounded numeric string`);
    observed.webApiGlobalMetadataVersion = value.webApiGlobalMetadataVersion;
  }
  if (value.fetchPreOperationSerialization != null) {
    const entries = value.fetchPreOperationSerialization;
    if (
      !entries ||
      typeof entries !== 'object' ||
      Array.isArray(entries) ||
      Object.keys(entries).length > 100 ||
      Object.entries(entries).some(([entity, mode]) => !/^[_a-z][a-z\d_]{0,127}$/i.test(entity) || mode !== 'compact')
    )
      throw new Error(`${label}.fetchPreOperationSerialization must map at most 100 exact logical tables to compact`);
    if (Object.keys(entries).length) observed.fetchPreOperationSerialization = { ...entries };
  }
  if (value.formSubmissionErrorMessage != null) {
    if (
      typeof value.formSubmissionErrorMessage !== 'string' ||
      !value.formSubmissionErrorMessage.trim() ||
      value.formSubmissionErrorMessage.length > 2000
    )
      throw new Error(`${label}.formSubmissionErrorMessage must be bounded plain text`);
    observed.formSubmissionErrorMessage = value.formSubmissionErrorMessage;
  }
}

function normalizeObservedPluginSource(name, source, label) {
  const fields = ['path', 'root'];
  const relative = typeof source?.path === 'string' ? source.path.replaceAll('\\', '/') : '';
  if (
    !/^[_a-z][\w.+`]{0,249}$/i.test(name) ||
    !source ||
    typeof source !== 'object' ||
    Array.isArray(source) ||
    Object.keys(source).some((key) => !fields.includes(key)) ||
    !relative.endsWith('.cs') ||
    path.isAbsolute(relative) ||
    // eslint-disable-next-line no-control-regex -- This parser intentionally recognizes control bytes in untrusted text.
    /[:\x00-\x1f]/.test(relative) ||
    relative
      .split('/')
      .some(
        (part) => !part || part === '.' || part === '..' || /^(?:\.git|\.paqvilo|node_modules|bin|obj)$/i.test(part),
      ) ||
    // A relative root is resolved against the folder of the file that declares it.
    (source.root !== undefined &&
      // eslint-disable-next-line no-control-regex -- This parser intentionally recognizes control bytes in untrusted text.
      (typeof source.root !== 'string' || !source.root.trim() || /[\x00-\x1f]/.test(source.root)))
  )
    throw new Error(
      `${label}.pluginSources requires exact type names, relative .cs paths and an optional trusted root${expectedKeys(fields)}`,
    );
  return {
    path: relative,
    ...(source.root ? { root: source.root } : {}),
  };
}

function applyObservedPluginSources(value, label, observed) {
  if (value.pluginSources == null) return;
  if (
    !value.pluginSources ||
    typeof value.pluginSources !== 'object' ||
    Array.isArray(value.pluginSources) ||
    Object.keys(value.pluginSources).length > 1000
  )
    throw new Error(`${label}.pluginSources must map at most 1000 exact plugin type names to source paths`);
  observed.pluginSources = {};
  for (const [name, source] of Object.entries(value.pluginSources)) {
    observed.pluginSources[name] = normalizeObservedPluginSource(name, withoutEvidence(source), label);
  }
}

function normalizeObservedSdkMessage(message, id, label, observed) {
  const fields = ['name', 'availability', 'filterAvailability'];
  if (
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id) ||
    !message ||
    typeof message !== 'object' ||
    Array.isArray(message) ||
    Object.keys(message).some((key) => !fields.includes(key)) ||
    typeof message.name !== 'string' ||
    !/^[a-z][a-z0-9_]{0,199}$/i.test(message.name)
  )
    throw new Error(`${label}.sdkMessages requires GUID keys and SDK names${expectedKeys(fields)}`);
  if (Object.hasOwn(observed.sdkMessages, id)) throw new Error(`${label}.sdkMessages has a duplicate SDK message GUID`);
  if (message.availability !== undefined && ![0, 1, 2].includes(message.availability))
    throw new Error(`${label}.sdkMessages availability must be 0 (server), 1 (client) or 2 (both)`);
  if (
    message.filterAvailability !== undefined &&
    (!message.filterAvailability ||
      typeof message.filterAvailability !== 'object' ||
      Array.isArray(message.filterAvailability) ||
      Object.keys(message.filterAvailability).length > 1000 ||
      Object.entries(message.filterAvailability).some(
        ([entity, availability]) => !/^[a-z][a-z0-9_]{0,199}$/i.test(entity) || ![0, 1, 2].includes(availability),
      ))
  )
    throw new Error(`${label}.sdkMessages filterAvailability must map logical table names to availability 0, 1 or 2`);
  if (
    message.filterAvailability &&
    new Set(Object.keys(message.filterAvailability).map((entity) => entity.toLowerCase())).size !==
      Object.keys(message.filterAvailability).length
  )
    throw new Error(`${label}.sdkMessages filterAvailability has a duplicate logical table name`);
  observed.sdkMessages[id] = {
    name: message.name,
    ...(message.availability !== undefined ? { availability: message.availability } : {}),
    ...(message.filterAvailability
      ? {
          filterAvailability: Object.fromEntries(
            Object.entries(message.filterAvailability).map(([entity, availability]) => [
              entity.toLowerCase(),
              availability,
            ]),
          ),
        }
      : {}),
  };
}

function applyObservedSdkMessages(value, label, observed) {
  if (value.sdkMessages == null) return;
  if (
    !value.sdkMessages ||
    typeof value.sdkMessages !== 'object' ||
    Array.isArray(value.sdkMessages) ||
    Object.keys(value.sdkMessages).length > 1000
  )
    throw new Error(`${label}.sdkMessages must map at most 1000 SDK message GUIDs to names`);
  observed.sdkMessages = {};
  for (const [raw, message] of Object.entries(value.sdkMessages)) {
    const id = raw.replace(/[{}]/g, '').toLowerCase();
    normalizeObservedSdkMessage(withoutEvidence(message), id, label, observed);
  }
}

function normalizeObservedOwnership(ownership, id, label, observed) {
  if (
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id) ||
    !ownership ||
    typeof ownership !== 'object' ||
    Array.isArray(ownership) ||
    Object.keys(ownership).some((key) => key !== 'kind') ||
    !['system', 'microsoft', 'custom', 'unknown'].includes(ownership.kind)
  )
    throw new Error(`${label}.businessLogicOwnership requires GUID keys and a system/microsoft/custom/unknown kind`);
  if (Object.hasOwn(observed.businessLogicOwnership, id))
    throw new Error(`${label}.businessLogicOwnership has a duplicate GUID`);
  observed.businessLogicOwnership[id] = { kind: ownership.kind };
}

function applyObservedBusinessLogicOwnership(value, label, observed) {
  if (value.businessLogicOwnership == null) return;
  if (
    !value.businessLogicOwnership ||
    typeof value.businessLogicOwnership !== 'object' ||
    Array.isArray(value.businessLogicOwnership) ||
    Object.keys(value.businessLogicOwnership).length > 1000
  )
    throw new Error(`${label}.businessLogicOwnership must map at most 1000 business logic GUIDs to an ownership kind`);
  observed.businessLogicOwnership = {};
  for (const [raw, ownership] of Object.entries(value.businessLogicOwnership)) {
    const id = raw.replace(/[{}]/g, '').toLowerCase();
    normalizeObservedOwnership(withoutEvidence(ownership), id, label, observed);
  }
}

function applyObservedCodeComponents(value, label, observed) {
  if (value.codeComponents == null) return;
  if (!value.codeComponents || typeof value.codeComponents !== 'object' || Array.isArray(value.codeComponents))
    throw new Error(`${label}.codeComponents must map GUIDs to control schema names`);
  observed.codeComponents = {};
  for (const [raw, schema] of Object.entries(value.codeComponents)) {
    const id = codeComponentGuid(raw);
    if (!id || typeof schema !== 'string' || !/^[\w.]+$/.test(schema))
      throw new Error(`${label}.codeComponents requires GUID keys and schema names`);
    if (Object.hasOwn(observed.codeComponents, id))
      throw new Error(`${label}.codeComponents has a duplicate component GUID`);
    observed.codeComponents[id] = schema;
  }
}

// The zone portal queries evaluate UserLocal date operators in (lib/portal-query-time-zone.mjs): an IANA zone name or
// "runtime" (the zone this local runtime is configured for).
function portalQueryTimeZone(raw, label) {
  const zone = typeof raw === 'string' ? raw.trim() : '';
  if (zone !== 'runtime' && !isTimeZoneName(zone))
    throw new Error(`${label}.portalQueryTimeZone must be an IANA time zone name or runtime`);
  return zone;
}

function applyObservedUserSettings(value, label, observed) {
  if (value.portalApplicationUser != null) {
    const name = String(value.portalApplicationUser).trim();
    if (!name || name.length > 200)
      throw new Error(`${label}.portalApplicationUser must be the application user's display name`);
    observed.portalApplicationUser = name;
  }
  if (value.portalApplicationUserId != null) {
    const id = String(value.portalApplicationUserId).trim().replace(/[{}]/g, '').toLowerCase();
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id))
      throw new Error(`${label}.portalApplicationUserId must be the application user's systemuser GUID`);
    observed.portalApplicationUserId = id;
  }
  if (value.portalQueryTimeZone != null)
    observed.portalQueryTimeZone = portalQueryTimeZone(value.portalQueryTimeZone, label);
  if (value.loginPath != null) {
    const loginPath = String(value.loginPath).trim();
    if (!/^\/(?!\/)[^?#\s]*$/.test(loginPath))
      throw new Error(`${label}.loginPath must be a site-relative path such as /SignIn`);
    observed.loginPath = loginPath;
  }
}

const OBSERVED_HEADER_KINDS = ['page', 'webFile', 'webApi', 'webApiValue'];
const OBSERVED_HEADER_KIND_TEXT = `${OBSERVED_HEADER_KINDS.slice(0, -1).join(', ')} or ${OBSERVED_HEADER_KINDS.at(-1)}`;

function applyObservedHeaders(value, label, observed) {
  if (value.headers == null) return;
  if (typeof value.headers !== 'object' || Array.isArray(value.headers))
    throw new Error(`${label}.headers must map ${OBSERVED_HEADER_KIND_TEXT} to headers`);
  const headers = {};
  for (const [kind, entries] of Object.entries(value.headers)) {
    if (!OBSERVED_HEADER_KINDS.includes(kind))
      throw new Error(`${label}.headers.${kind} must be ${OBSERVED_HEADER_KIND_TEXT}`);
    if (!entries || typeof entries !== 'object' || Array.isArray(entries))
      throw new Error(`${label}.headers.${kind} must map header names to values`);
    headers[kind] = {};
    for (const [name, raw] of Object.entries(entries)) {
      const header = String(raw ?? '').trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(name) || !header || /[\r\n]/.test(header))
        throw new Error(`${label}.headers.${kind}.${name} must be a header name with a one-line value`);
      headers[kind][name.toLowerCase()] = header;
    }
  }
  if (Object.values(headers).some((entries) => Object.keys(entries).length)) observed.headers = headers;
}

function applyObservedAuthority(value, label, observed) {
  if (value.azureAdAuthority == null) return;
  const authority = String(value.azureAdAuthority).trim();
  if (!isTenantAuthority(authority))
    throw new Error(
      `${label}.azureAdAuthority must be the observed Microsoft Entra authority of one tenant, https://login.windows.net/<tenant>/ with the tenant's directory ID or domain name (not a placeholder, common or organizations)`,
    );
  observed.azureAdAuthority = authority;
}

function applyObservedServerLogicNames(value, label, observed, key) {
  const list = value[key];
  if (list == null) return;
  const names = new Set();
  const message = `${label}.${key} must list 1 to 1000 unique logical names`;
  if (!Array.isArray(list) || !list.length || list.length > 1000) throw new Error(message);
  for (const name of list) {
    if (typeof name !== 'string' || !/^[a-z][a-z0-9_]{0,199}$/i.test(name) || names.has(name.toLowerCase()))
      throw new Error(message);
    names.add(name.toLowerCase());
  }
  observed[key] = [...names];
}

function applyObservedSelfNnErrors(value, label, observed) {
  if (value.webApiSelfNnPermissionErrors == null) return;
  const profiles = value.webApiSelfNnPermissionErrors;
  if (
    !profiles ||
    typeof profiles !== 'object' ||
    Array.isArray(profiles) ||
    !Object.keys(profiles).length ||
    Object.keys(profiles).length > 1000
  )
    throw new Error(
      `${label}.webApiSelfNnPermissionErrors must map qualified relationship schema names to native-classic`,
    );
  observed.webApiSelfNnPermissionErrors = Object.create(null);
  for (const [schema, mode] of Object.entries(profiles)) {
    if (
      !/^[a-z][a-z0-9_]{0,199}$/i.test(schema) ||
      mode !== 'native-classic' ||
      Object.hasOwn(observed.webApiSelfNnPermissionErrors, schema.toLowerCase())
    )
      throw new Error(
        `${label}.webApiSelfNnPermissionErrors requires unique relationship schema names and native-classic values`,
      );
    observed.webApiSelfNnPermissionErrors[schema.toLowerCase()] = mode;
  }
}

function applyObservedChoices(value, label, observed) {
  for (const [key, choices] of Object.entries(OBSERVED_CHOICES)) {
    if (value[key] == null) continue;
    if (!choices.includes(value[key])) throw new Error(`${label}.${key} must be ${choices.join(' or ')}`);
    observed[key] = value[key];
  }
}

// RFC 6797 section 6.1: one max-age with a delta-seconds value (optionally quoted), optional includeSubDomains;
// preload is the common preload-list token. Each directive at most once.
function applyObservedStrictTransportSecurity(value, label, observed) {
  if (value.strictTransportSecurity == null) return;
  const header = typeof value.strictTransportSecurity === 'string' ? value.strictTransportSecurity.trim() : '';
  const directives = header
    .split(';')
    .map((directive) => directive.trim())
    .filter(Boolean);
  const names = directives.map((directive) => directive.split('=')[0].trim().toLowerCase());
  const valid =
    header.length <= 256 &&
    !/[\r\n]/.test(header) &&
    new Set(names).size === names.length &&
    names.includes('max-age') &&
    directives.every((directive) =>
      /^(?:max-age\s*=\s*(?:\d{1,10}|"\d{1,10}")|includesubdomains|preload)$/i.test(directive),
    );
  if (!valid)
    throw new Error(
      `${label}.strictTransportSecurity must be the observed header value, such as max-age=31536000; includeSubDomains`,
    );
  observed.strictTransportSecurity = header;
}

// The hosted edge in front of the site: its IP allow list and WAF custom rules (lib/edge-access.mjs).
function applyObservedEdge(value, label, observed) {
  if (value.ipRestrictions != null)
    observed.ipRestrictions = observedIpRestrictions(value.ipRestrictions, `${label}.ipRestrictions`);
  if (value.firewall != null) observed.firewall = observedFirewall(value.firewall, `${label}.firewall`);
}

const CORS_PAGE_PATH = /^\/(?:[\w.~!$&'()*+,;=:@%-]+\/)+$/;
// Authored pages the site was observed sharing across origins (lib/page-cors.mjs): canonical page paths ending in "/".
function applyObservedCorsPages(value, label, observed) {
  if (value.corsPages == null) return;
  const paths = value.corsPages;
  if (!Array.isArray(paths) || !paths.length || paths.length > 50)
    throw new Error(`${label}.corsPages must list 1 to 50 exported page paths`);
  const seen = new Set();
  for (const path of paths) {
    if (
      typeof path !== 'string' ||
      !CORS_PAGE_PATH.test(path) ||
      path.split('/').some((segment) => segment === '.' || segment === '..')
    )
      throw new Error(`${label}.corsPages entries must be page paths such as /identity-layout/ (not the root)`);
    if (seen.has(path.toLowerCase())) throw new Error(`${label}.corsPages lists ${path} twice`);
    seen.add(path.toLowerCase());
  }
  observed.corsPages = [...paths];
}

const WILDCARD_EXPIRY = 'an exempt wildcard and an ISO UTC timestamp';

function applyObservedWildcardExpiry(value, label, observed) {
  if (!Object.hasOwn(value, 'webApiWildcardExpiresAt')) return;
  const expires = value.webApiWildcardExpiresAt;
  const instant = typeof expires === 'string' ? Date.parse(expires) : Number.NaN;
  if (!Number.isFinite(instant) || new Date(instant).toISOString() !== expires.replace(/(:\d\d)Z$/, '$1.000Z'))
    throw new Error(`${label}.webApiWildcardExpiresAt requires ${WILDCARD_EXPIRY}`);
  observed.webApiWildcardExpiresAt = expires;
}

function applyServerLogicTimeout(value, label, observed) {
  if (value === undefined) return;
  const { seconds, flowPayloadBytes } = value ?? {};
  if (
    !Number.isInteger(seconds) ||
    seconds < 1 ||
    seconds > 240 ||
    (flowPayloadBytes !== undefined && (!Number.isSafeInteger(flowPayloadBytes) || flowPayloadBytes < 1)) ||
    Object.keys(value).some((key) => !['seconds', 'flowPayloadBytes'].includes(key))
  )
    throw new Error(
      `${label}.serverLogicTimeout requires seconds (1 to 240) and optional positive integer flowPayloadBytes`,
    );
  observed.serverLogicTimeout = { ...value };
}

// The observed settings with a value of their own; OBSERVED_CHOICES names those that take one of a list.
export const OBSERVED_KEYS = [
  'loginPath',
  'portalApplicationUser',
  'portalApplicationUserId',
  'headers',
  'azureAdAuthority',
  'codeComponents',
  'canvasDisplay',
  'sdkMessages',
  'businessLogicOwnership',
  'pluginSources',
  'formSubmissionErrorMessage',
  'fetchPreOperationSerialization',
  'webApiGlobalMetadataVersion',
  'webApiWildcardExpiresAt',
  'tablePermissionGrantOrder',
  'odataPermissionGrantOrder',
  'webApiTwoDigitYearMax',
  'recordFilterDelaySeconds',
  'enhancedReadGrants',
  'webApiFetchXmlTransport',
  'webApiReadCache',
  'webApiSelfNnPermissionErrors',
  'serverLogicTimeout',
  'serverLogicParentODataError',
  'serverLogicCollectionActionErrors',
  'dataverseAttributeErrorContexts',
  'strictTransportSecurity',
  'ipRestrictions',
  'firewall',
  'corsPages',
  'portalQueryTimeZone',
  'portalId',
];

/**
 * Observed platform behaviour that the export cannot express, recorded per site:
 * `{ loginPath?, headers?, webApiInnerError?, anonymousDataAccess?, bootstrapStylesheet? }`.
 * loginPath is the sign-in path the platform redirects to when the export sets no
 * Authentication/ApplicationCookie/LoginPath (/SignIn on every recorded site);
 * webApiInnerError and anonymousDataAccess are read by the Web API and data layers. Keys
 * that are not given stay absent so each consumer applies its own default.
 * An `evidence` text of an earlier version is left out; lib/config-evidence.mjs reports it once.
 * `profiles` holds values of one deployment profile each, which lie over those of the site while that profile is active
 * (observedForProfile). They stay as written here, and each profile is validated together with the site's values.
 * With `deploymentProfiles`, a profile that is not configured there is refused. Without them it is unknown what a
 * profile inherits, so only its values that stand alone are checked; observedForProfile checks the merged settings.
 * `complete: false` checks a part of the configuration that others lie over: what one value requires can stand there.
 */
export function observedConfig(value, label = 'observed', { deploymentProfiles, complete = true } = {}) {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  // Without profiles the settings are read as given: a copy would run an accessor, which is refused below.
  const layered = Object.hasOwn(value, 'profiles');
  const { profiles, ...others } = layered ? value : {};
  const site = layered ? others : value;
  const known = [...OBSERVED_KEYS, ...Object.keys(OBSERVED_CHOICES)];
  assertObservedKeys(site, label, [...known, 'profiles']);
  const observed = observedValues(site, label, complete);
  if (profiles == null) return observed;
  if (!isPlainObject(profiles))
    throw new Error(`${label}.profiles must map deployment profile IDs to observed settings`);
  if (deploymentProfiles) assertObservedProfiles(Object.keys(profiles), deploymentProfiles, label);
  const own = {};
  for (const [id, values] of Object.entries(profiles)) {
    if (!isPlainObject(values)) throw new Error(`${label}.profiles.${id} must be an object`);
    assertObservedKeys(values, `${label}.profiles.${id}`, known);
    own[id] = copyObserved(withoutEvidence(values));
  }
  if (!Object.keys(own).length) return observed;
  const result = { ...observed, profiles: own };
  for (const [id, values] of Object.entries(own))
    if (deploymentProfiles) observedForProfile(result, deploymentProfiles, id, label);
    else checkLoneValues(values, `${label}.profiles.${id}`);
  return result;
}

/** Checks the values of a profile whose parents are unknown: a mapping can be completed by a parent, another value not. */
function checkLoneValues(values, label) {
  for (const [key, value] of Object.entries(values))
    if (value !== null && !isPlainObject(value)) readObserved({ [key]: value }, label);
}

function assertObservedKeys(value, label, known) {
  const removed = Object.keys(value).filter((key) => REMOVED_SETTINGS.has(key));
  const names = removed.map((key) => `${label}.${key}`).join(', ');
  if (removed.length)
    throw new Error(
      `Mirage no longer has ${names}: it always answers as the recorded sites do. Delete ${removed.length > 1 ? 'these lines' : 'the line'}.`,
    );
  for (const key of Object.keys(value))
    if (key !== 'evidence' && !known.includes(key))
      throw new Error(`Unknown ${label} key '${key}'${expectedKeys(known)}`);
}

function assertObservedProfiles(ids, deploymentProfiles, label) {
  const configured = Object.keys(deploymentProfiles.profiles ?? {});
  const unknown = ids.find((id) => !configured.includes(id));
  if (unknown === undefined) return;
  const choices = nameChoices(unknown, configured, 'deployment profiles');
  throw new Error(`${label}.profiles names the unknown deployment profile '${unknown}'. ${choices}`);
}

/**
 * The observed settings in force while deployment profile `profile` is active (null: none): those of the site, with the
 * values of the profiles it extends and then its own over them. `observed` is an observedConfig() result.
 */
export function observedForProfile(observed, deploymentProfiles, profile, label = 'observed') {
  if (!observed) return null;
  // Without values per profile the profiles still share those of the site, which a finding about a removal names.
  if (!observed.profiles && !Object.keys(deploymentProfiles?.profiles ?? {}).length) return observed;
  const { profiles, ...site } = observed; // NOSONAR: left out of the settings in force
  const layers = observedLayers(observed, deploymentProfiles, profile);
  const from = { site, layers, configured: observed, deploymentProfiles };
  if (!layers.length) return Object.keys(site).length ? withObservedLayers({ ...site }, from) : null;
  const applied = observedValues(overlayObserved(site, layers), `${label}.profiles.${layers.at(-1).profile}`);
  return withObservedLayers(applied, from);
}

/** The settings of the site alone, for a runtime that starts without the deployment profiles of its configuration. */
export const observedWithoutProfiles = (observed) => observedForProfile(observedConfig(observed), undefined, null);

/** What one setting requires of another. Only merged settings answer it: the site or a parent can hold the other one. */
function assertObservedTogether(observed, label) {
  // A cross-origin page answer bypasses no private-site gate: the observation must also record a public site.
  if (observed.corsPages && observed.siteVisibility !== 'public')
    throw new Error(`${label}.corsPages requires siteVisibility public; set both or neither`);
  if (observed.webApiWildcardExpiresAt !== undefined && observed.webApiWildcard !== 'exempt')
    throw new Error(`${label}.webApiWildcardExpiresAt requires ${WILDCARD_EXPIRY}`);
  // A denied native Liquid right answers an empty result only in the native table-permission pipeline, so the
  // observation is refused without it.
  if (observed.liquidFetchRights === 'native-classic' && observed.tablePermissionQueryPipeline !== 'native-classic')
    throw new Error(
      `${label}.liquidFetchRights native-classic requires tablePermissionQueryPipeline native-classic; set both or neither`,
    );
}

/** The checked settings of the site, or of a profile with everything it inherits. */
function observedValues(value, label, complete = true) {
  const observed = readObserved(value, label);
  if (!Object.keys(observed).length) return null;
  if (complete) assertObservedTogether(observed, label);
  return keepReplacing(observed, value);
}

function readObserved(value, label) {
  const observed = {};
  if (Object.hasOwn(value, 'dataverseAttributeErrorContexts')) {
    const property = Object.getOwnPropertyDescriptor(value, 'dataverseAttributeErrorContexts');
    if (!('value' in property)) throw new Error(`${label}.dataverseAttributeErrorContexts requires explicit data`);
    observed.dataverseAttributeErrorContexts = validateDataverseAttributeErrorContexts(
      property.value,
      `${label}.dataverseAttributeErrorContexts`,
    );
  }
  applyObservedBasics(value, label, observed);
  applyRecordFilterDelay(value, label, observed);
  if (value.enhancedReadGrants != null)
    observed.enhancedReadGrants = enhancedReadGrants(value.enhancedReadGrants, label);
  applyObservedPermissionOrders(value, label, observed);
  applyObservedFetchSettings(value, label, observed);
  applyObservedPluginSources(value, label, observed);
  applyObservedSdkMessages(value, label, observed);
  applyObservedBusinessLogicOwnership(value, label, observed);
  applyObservedCodeComponents(value, label, observed);
  applyObservedUserSettings(value, label, observed);
  // headers: { page?: { <name>: <value> }, webFile?: { <name>: <value> } }, the response
  // headers the platform sends on that kind of response although no exported site setting
  // defines them (lib/response-headers.mjs siteHeaders).
  applyObservedHeaders(value, label, observed);
  // azureAdAuthority: the authority the built-in Microsoft Entra provider posts on the site
  // when the export carries no Authentication/OpenIdConnect/AzureAD/Authority (lib/external-login.mjs).
  // An observation names one tenant: a placeholder is never recorded as observed.
  applyObservedAuthority(value, label, observed);
  applyObservedSelfNnErrors(value, label, observed);
  applyServerLogicTimeout(value.serverLogicTimeout, label, observed);
  applyObservedServerLogicNames(value, label, observed, 'serverLogicParentODataError');
  applyObservedServerLogicNames(value, label, observed, 'serverLogicCollectionActionErrors');
  applyObservedChoices(value, label, observed);
  applyObservedWildcardExpiry(value, label, observed);
  applyObservedCorsPages(value, label, observed);
  applyObservedStrictTransportSecurity(value, label, observed);
  applyObservedEdge(value, label, observed);
  return observed;
}

function normalizePortal(entry, index) {
  if (typeof entry === 'string') entry = { path: entry };
  if (!entry || typeof entry !== 'object' || Array.isArray(entry))
    throw new Error(`portals[${index}] must be a path or object`);
  const sourcePath = entry.path ?? entry.source ?? entry.sourceDir;
  if (typeof sourcePath !== 'string' || !sourcePath.trim()) throw new Error(`portals[${index}].path is required`);
  const id = String(entry.id ?? `portal-${index + 1}`);
  if (!idPattern.test(id)) throw new Error(`Invalid portal id '${id}'`);
  const solutions = entry.solutions == null ? null : list(entry.solutions, `portals[${index}].solutions`).map(String);
  return {
    id,
    sourcePath,
    origin: entry.origin == null ? null : validateOrigin(entry.origin, `portals[${index}].origin`),
    deploymentProfile: entry.deploymentProfile ?? entry.deployment_profile ?? null,
    deploymentProfiles: entry.deploymentProfiles,
    corrections: entry.corrections,
    ...(entry.acceptedFindings != null && { acceptedFindings: entry.acceptedFindings }),
    platform: entry.platform,
    // The public names of this portal; the setting's row checks them (config-keys.mjs publicOrigins).
    ...(entry.publicOrigins != null && { publicOrigins: entry.publicOrigins }),
    ...contentPolicyDefaults(entry),
    solutionIds: solutions,
    reference: entry.reference == null ? null : String(entry.reference),
    observed: observedConfig(entry.observed, `portals[${index}].observed`),
    // The site's data model when the source does not record it (lib/importer.mjs dataModel).
    dataModel: platformFact('dataModel', entry.dataModel, `portals[${index}].dataModel`),
    // The other facts that a source can leave out (platform-facts.mjs).
    ...declaredFacts({
      authorizationModel: platformFact(
        'authorizationModel',
        entry.authorizationModel,
        `portals[${index}].authorizationModel`,
      ),
      bootstrapVersion: platformFact('bootstrapVersion', entry.bootstrapVersion, `portals[${index}].bootstrapVersion`),
    }),
  };
}

function normalizeSolution(entry, index) {
  if (typeof entry === 'string') entry = { path: entry };
  if (!entry || typeof entry !== 'object' || Array.isArray(entry))
    throw new Error(`solutions[${index}] must be a path or object`);
  const sourcePath = entry.path ?? entry.source ?? entry.root;
  if (typeof sourcePath !== 'string' || !sourcePath.trim()) throw new Error(`solutions[${index}].path is required`);
  const id = String(entry.id ?? `solution-${index + 1}`);
  if (!idPattern.test(id)) throw new Error(`Invalid solution id '${id}'`);
  return { id, sourcePath };
}

function normalizeReference(ref, index, allowLoopback = false) {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) throw new Error(`references[${index}] must be an object`);
  const id = String(ref.id ?? `reference-${index + 1}`);
  if (!idPattern.test(id)) throw new Error(`Invalid reference id '${id}'`);
  if (typeof ref.origin !== 'string') throw new Error(`references[${index}].origin must be an HTTPS origin`);
  if (ref.default !== undefined && typeof ref.default !== 'boolean')
    throw new Error(`references[${index}].default must be a boolean`);
  return {
    id,
    origin: validateOrigin(ref.origin, `references[${index}].origin`, allowLoopback),
    ...(ref.name ? { name: String(ref.name) } : {}),
    ...(ref.environment ? { environment: String(ref.environment) } : {}),
    default: ref.default === true,
  };
}

function normalizeDataPack(entry, index) {
  if (typeof entry === 'string') entry = { module: entry };
  if (
    !entry ||
    typeof entry !== 'object' ||
    Array.isArray(entry) ||
    typeof entry.module !== 'string' ||
    !entry.module.trim()
  )
    throw new Error(`dataPacks[${index}] must be a module path or { id, module }`);
  const id = String(
    entry.id ??
      path
        .basename(entry.module)
        .replace(/\.[cm]?js$/i, '')
        .replace(/^index$/i, path.basename(path.dirname(entry.module))),
  );
  if (!idPattern.test(id)) throw new Error(`Invalid data pack id '${id}'`);
  return { id, modulePath: entry.module };
}

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** The document of a project file or of its local file. */
function parseProjectText(saved, file) {
  const json = /\.json$/i.test(file);
  const source = savedText(saved, file);
  try {
    return json ? JSON.parse(source) : YAML.parse(source, { merge: true });
  } catch (error) {
    // Parser messages quote file contents (a value may be a token): only the reason code and position are shown, in
    // the message and in the cause.
    const yamlAt = error.linePos?.[0];
    const yamlWhere = [error.code ?? 'YAMLParseError', yamlAt && `at line ${yamlAt.line}, column ${yamlAt.col}`];
    const where = json ? jsonErrorPosition(source, error) : yamlWhere.filter(Boolean).join(' ');
    withoutContent(error, where);
    throw new Error(`Project file ${file} is not valid ${json ? 'JSON' : 'YAML'} (${where}). Fix the file.`, {
      cause: error,
    });
  }
}

const readIfPresent = (file) =>
  fs.readFile(file, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });

/**
 * The personal settings beside a project file, `<name>.local.yml` (or .yaml, .json) for `<name>.yml`, as
 * `{ file, source }`; null without one. `read(file)` answers the text of a file, or null when it does not exist.
 */
export async function readProjectLocal(configFile, read = readIfPresent) {
  const { dir, name } = path.parse(configFile);
  const found = [];
  for (const extension of ['yml', 'yaml', 'json']) {
    const file = path.join(dir, `${name}.local.${extension}`);
    const source = await read(file);
    if (source !== null) found.push({ file, source });
  }
  if (found.length > 1)
    throw new Error(`Keep one of ${found.map(({ file }) => path.basename(file)).join(' and ')} beside ${configFile}`);
  return found[0] ?? null;
}

// Names that answer the same question: a local file that uses one of them replaces the shared answer.
const SAME_SETTING = [
  ['defaultPortal', 'default_portal'],
  ['stateFile', 'stateDirectory', 'state_directory'],
  ['references', 'referenceEnvironments'],
  ['dataPacks', 'presets'],
];

/** The document of a project's local file, checked on its own: an empty file changes nothing. */
function localProjectDocument({ file, source }, version) {
  const local = parseProjectText(source, file) ?? {};
  const name = path.basename(file);
  if (!isPlainObject(local)) throw new Error(`${name} must be a mapping of project settings`);
  refuseRemovedProjectKeys(local, name);
  const unknown = Object.keys(local).find((key) => !KNOWN_KEYS.has(key));
  if (unknown !== undefined)
    throw new Error(`Unknown project configuration key '${unknown}' in ${name}${expectedKeys(KNOWN_KEYS)}`);
  if (local.version !== undefined && local.version !== version)
    throw new Error(`${name} is for version ${local.version}, but the project file is version ${version}`);
  return local;
}

/** The project file without the answers that the local file gives under another name. */
function belowProjectLocal(raw, local) {
  const shared = { ...raw };
  for (const names of SAME_SETTING)
    if (names.some((key) => Object.hasOwn(local, key)))
      for (const key of names) if (!Object.hasOwn(local, key)) delete shared[key];
  if (shared.browser) shared.browser = withoutReplacedBrowser(shared.browser, local.browser);
  return shared;
}

const mergeProjectLocal = (raw, local) => deepMerge(belowProjectLocal(raw, local), local);

/**
 * Parse and validate a source-only Mirage project file (YAML or JSON).
 * Version 1 files keep loading unchanged; version 2 adds per-portal solution
 * selection, references with a default, data packs, lcid, watch, a state
 * directory override, solution order, local environment-variable values and the
 * personal settings of `<name>.local.yml` beside the file.
 * A file that `extends` a catalogue inherits that site's settings. Options: `checkSources: false` resolves paths
 * without reading them; `allowMissingSolutions: true` accepts missing Solution folders; `includeLocal: false` leaves
 * `<name>.local.yml` and the extended catalogue's personal file out.
 */
export async function loadProjectConfig(
  configFile = requiredArgument('loadProjectConfig(configFile)', 'a project file path'),
  options,
) {
  assertKnownOptions('loadProjectConfig(configFile, options)', options, [
    'checkSources',
    'allowMissingSolutions',
    'includeLocal',
  ]);
  if (options?.includeLocal !== undefined && typeof options.includeLocal !== 'boolean')
    throw new Error('loadProjectConfig(configFile, options).includeLocal must be true or false');
  const absoluteConfig = path.resolve(configFile instanceof URL ? fileURLToPath(configFile) : configFile);
  const raw = parseProjectText(await fs.readFile(absoluteConfig, 'utf8'), absoluteConfig);
  const local = options?.includeLocal === false ? null : await readProjectLocal(absoluteConfig);
  try {
    return await resolveProjectConfig(raw, absoluteConfig, { ...options, local });
  } catch (error) {
    // A message about the local file already begins with "Project file".
    if (!error.message.startsWith('Project file ') && !error.message.includes(absoluteConfig))
      error.message = `Project file ${absoluteConfig}: ${error.message}`;
    throw error;
  }
}

/**
 * A project file and its local file as they are written: where a setting stands, not what it resolves to. `personal` is
 * null without a `localFile`.
 */
export async function readProjectDocuments(configFile) {
  const shared = parseProjectText(await fs.readFile(configFile, 'utf8'), configFile);
  const local = shared?.version === 2 ? await readProjectLocal(configFile) : null;
  if (!local) return { shared, personal: null, localFile: null };
  return { shared, personal: localProjectDocument(local, shared.version), localFile: local.file };
}

/** These documents (readProjectDocuments) in the order in which they answer, without what another name replaces. */
export const projectLayers = ({ shared, personal }) =>
  personal ? [personal, belowProjectLocal(shared, personal)] : [shared];

/** Setup validates structure separately from source readiness, without importing packs. */
function checkProjectConfigKeys(raw, diagnostics) {
  refuseRemovedProjectKeys(raw);
  for (const key of Object.keys(raw)) {
    if (!unknownKey(key, raw.version)) continue;
    if (raw.version >= 2) throw new Error(`Unknown project configuration key '${key}'${expectedKeys(KNOWN_KEYS)}`);
    diagnostics.push({
      code: 'PROJECT_CONFIG_KEY_UNKNOWN',
      severity: 'warning',
      key,
      message: `Unknown project configuration key '${key}' is ignored${expectedKeys(keysOfVersion(raw.version))}.`,
    });
  }
}

function assertUniqueEntries(entries, kind) {
  const seen = new Set();
  for (const entry of entries) {
    if (seen.has(entry.id)) throw new Error(`Duplicate ${kind} id '${entry.id}'`);
    seen.add(entry.id);
  }
}

function assertRuntimeSettings(raw, portalEntries, runtime) {
  if (raw.companionServices !== undefined && (raw.version !== 2 || runtime.kind === 'power-pages'))
    throw new Error('companionServices requires a version 2 standalone project (dataverse-api or model-driven).');
  if (!portalEntries.length && runtime.kind === 'power-pages')
    throw new Error('At least one portal source is required');
}

async function resolveProjectSource(base, checkSources, finder, sourcePath, kind, id) {
  const resolved = finder.find(path.resolve(base, sourcePath));
  if (!checkSources) return resolved;
  let stat;
  try {
    stat = await fs.stat(resolved);
  } catch {
    throw new Error(
      `${kind} '${id}' source directory does not exist: ${resolved}${mainCheckoutHint(base, resolved, 'its path')}`,
    );
  }
  // Portal sources are folders; a Solution can also be the ZIP or metadata file that the loader reads.
  if (kind === 'Solution' && !isSolutionRoot(resolved))
    throw new Error(`Solution '${id}' source is not ${SOLUTION_ROOT_KINDS}: ${resolved}`);
  if (kind !== 'Solution' && !stat.isDirectory())
    throw new Error(`${kind} '${id}' source is not a directory: ${resolved}`);
  return fs.realpath(resolved);
}

async function resolveSolutionEntry(solution, resolveSource) {
  return { ...solution, root: await resolveSource(solution.sourcePath, 'Solution', solution.id) };
}

function referenceAllowsLoopback(ref, raw, runtime) {
  return (
    runtime.kind === 'model-driven' &&
    Array.isArray(raw.modelDriven?.targets) &&
    raw.modelDriven.targets.some((target) => target?.reference === ref?.id)
  );
}

async function resolveProjectPortal({
  solutionIds,
  portal,
  byId,
  references,
  solutions,
  raw,
  runtime,
  base,
  resolveSource,
}) {
  for (const solutionId of solutionIds ?? [])
    if (!byId.has(solutionId)) throw new Error(`Portal '${portal.id}' selects unknown solution '${solutionId}'`);
  if (portal.reference && !references.some((ref) => ref.id === portal.reference))
    throw new Error(`Portal '${portal.id}' selects unknown reference '${portal.reference}'`);
  const selected = (solutionIds ?? solutions.map((solution) => solution.id)).map((solutionId) => byId.get(solutionId));
  // Standalone profiles retain portal selections for later use, without
  // requiring that unused export to be present on this machine.
  const sourceDir =
    runtime.kind === 'power-pages'
      ? await resolveSource(portal.sourcePath, 'Portal', portal.id)
      : path.resolve(base, portal.sourcePath);
  const deploymentProfiles = resolveDeploymentProfiles(portal.deploymentProfiles ?? raw.deploymentProfiles, base, {
    sourceDir,
    sourceRoot: base,
  });
  return {
    ...portal,
    observed: portalObservations(portal, raw, runtime, base, deploymentProfiles),
    ...contentPolicyDefaults(raw),
    ...contentPolicyDefaults(portal),
    platform: withoutEvidence(
      parseSetting('platform', portal.platform ?? raw.platform, { label: `portals.${portal.id}.platform` }),
    ),
    deploymentProfiles,
    corrections: resolveCorrectionFiles(
      mergedCorrections(raw.corrections, portal.corrections),
      base,
      portal.corrections ? `portals.${portal.id}.corrections` : 'corrections',
    ),
    ...(portal.acceptedFindings && {
      acceptedFindings: resolveAcceptedFindings(portal.acceptedFindings, base, `portals.${portal.id}.acceptedFindings`),
    }),
    sourceDir,
    solutions: selected.map((solution) => solution.id),
    solutionRoots: selected.map((solution) => solution.root),
  };
}

// A portal without its own block reads the project's. Only plug-in mappings need a portal-specific copy:
// whether a path inherits a root depends on the profiles that this portal extends.
function portalObservations(portal, raw, runtime, base, deploymentProfiles) {
  if (portal.observed) {
    observedConfig(portal.observed, `portals.${portal.id}.observed`, { deploymentProfiles });
    return withPluginSourceRoots(portal.observed, base, deploymentProfiles);
  }
  if (runtime.kind !== 'power-pages') return null;
  const shared = observedConfig(raw.observed, 'observed', { deploymentProfiles });
  if (!shared?.pluginSources && !Object.values(shared?.profiles ?? {}).some((values) => values.pluginSources))
    return null;
  return withPluginSourceRoots(shared, base, deploymentProfiles);
}

async function resolveDataPack(pack, base, checkSources) {
  const module = path.resolve(base, pack.modulePath);
  if (!checkSources) return { id: pack.id, module };
  try {
    if (!(await fs.stat(module)).isFile()) throw new Error('Data pack module is not a file.');
  } catch {
    throw new Error(`Data pack '${pack.id}' module does not exist: ${module}`);
  }
  return { id: pack.id, module };
}

function resolveProjectSettings(raw, runtime, base, diagnostics, inherited) {
  const settings = {};
  const dataverse = raw.dataverse ?? (runtime.kind === 'dataverse-api' ? { enabled: true } : undefined);
  for (const key of projectKeys()) {
    if (RESOLVED_SEPARATELY.has(key) || unknownKey(key, raw.version)) continue;
    if (raw[key] === undefined && inherited[key] !== undefined) {
      settings[key] = inherited[key];
      continue;
    }
    const value = key === 'dataverse' ? dataverse : raw[key];
    if (value === undefined) continue;
    settings[key] = parseSetting(key, value, { base, diagnostics });
  }
  Object.assign(settings, withCompanionBuilds(expandOperationGroups(settings, 'project'), 'project'));
  if (runtime.kind !== 'power-pages') resolveStandaloneSettings(settings, raw, base, inherited);
  if (settings.observed) settings.observed = projectObserved(settings, raw, runtime, base);
  return withoutConfigEvidence(settings);
}

// Without portals the profiles are those of the project; a portal checks its own (resolveProjectPortal).
function projectObserved({ observed, deploymentProfiles }, raw, runtime, base) {
  if (runtime.kind === 'power-pages') return observedConfig(observed, 'observed', { deploymentProfiles: undefined });
  const checked = observedConfig(observed, 'observed', { deploymentProfiles: deploymentProfiles ?? {} });
  // Inherited catalogue mappings already resolve against the catalogue's sourceRoot.
  return raw.observed ? withPluginSourceRoots(checked, base, deploymentProfiles) : checked;
}

function resolveStandaloneSettings(settings, raw, base, inherited) {
  if (raw.deploymentProfiles !== undefined || inherited.deploymentProfiles)
    settings.deploymentProfiles =
      raw.deploymentProfiles === undefined
        ? inherited.deploymentProfiles
        : resolveDeploymentProfiles(raw.deploymentProfiles, base);
  const corrections =
    raw.corrections === undefined ? inherited.corrections : resolveCorrectionFiles(raw.corrections, base);
  if (corrections) settings.corrections = corrections;
  if (inherited.analysisLimits) settings.analysisLimits = inherited.analysisLimits;
}

function validateModelDrivenTargets(settings, references) {
  const targetOrigins = new Set();
  for (const target of settings.modelDriven?.targets ?? []) {
    const reference = references.find((ref) => ref.id === target.reference);
    if (!reference) throw new Error(`Model-driven target selects unknown reference '${target.reference}'`);
    if (targetOrigins.has(reference.origin)) throw new Error('Model-driven targets must have distinct origins');
    targetOrigins.add(reference.origin);
  }
}

// Catalogue paths (including personal settings and PAQVILO_REPO) resolve at the declaring file.
// Only project settings cross this boundary, never the site's own project link.
async function inheritedProjectSettings(raw, base, { processEnv, readText, includeLocal }) {
  if (raw.extends === undefined) {
    if (raw.site !== undefined) throw new Error('Project site requires extends');
    return {};
  }
  const { inheritedCatalogueSite, resolveMirageConfig } = await import('../../lense/config.mjs');
  const { catalogue, name, site, environment } = inheritedCatalogueSite(raw, base, {
    processEnv,
    readText,
    options: () => ({ includeLocal }),
  });
  if ((raw.runtime?.kind ?? site.mirage?.runtime?.kind ?? 'power-pages') === 'power-pages')
    throw new Error('Project catalogue inheritance requires a standalone runtime (dataverse-api or model-driven)');
  const { port, ...settings } = resolveMirageConfig(site.mirage, {
    configDir: catalogue.configDir,
    sourceRoot: catalogue.sourceRoot,
    sourceDir: site.sourceDir ?? catalogue.sourceRoot,
    analysis: site.analysis,
  });
  // Kept apart, so that the site that links the project still sets its own port (projectPort).
  const portSetting = port == null || unknownKey('port', raw.version) ? {} : { inheritedPort: port };
  return { ...settings, ofSite: { ...portSetting, inheritedSite: { name, environment, file: catalogue.configFile } } };
}

/**
 * `checkSources: false` resolves paths without reading them. `allowMissingSolutions` keeps that for the Solution folders
 * alone: a report lists a missing one as a finding instead of failing on the project file. `local` is the project's
 * local file as readProjectLocal answers it; its settings win over the project file's. `processEnv` is the environment
 * a catalogue that the project extends is read with.
 */
export async function resolveProjectConfig(raw, configFile, { local = null, ...options } = {}) {
  const absoluteConfig = path.resolve(configFile);
  if (!local) return resolveProject(raw, absoluteConfig, options);
  const localName = path.basename(local.file);
  if (raw?.version !== 2) {
    const project = await resolveProject(raw, absoluteConfig, options);
    project.diagnostics.push({
      code: 'PROJECT_LOCAL_FILE_IGNORED',
      severity: 'warning',
      file: local.file,
      message: `${localName} is ignored: only a version 2 project file takes a local file.`,
    });
    return project;
  }
  // The shared file must be valid on its own, as a catalogue must be: a local value cannot hide its errors.
  await resolveProject(raw, absoluteConfig, { ...options, checkSources: false });
  const personal = localProjectDocument(local, raw.version);
  const merged = mergeProjectLocal(raw, personal);
  const documents = [
    [raw, absoluteConfig],
    [personal, local.file],
  ];
  let project;
  try {
    project = await resolveProject(merged, absoluteConfig, { ...options, documents });
  } catch (error) {
    // The shared file alone is valid, so the reader looks into the local file first.
    error.message = `With ${localName}: ${error.message}`;
    throw error;
  }
  return { ...project, localFile: local.file };
}

/** One finding for each file with an `evidence` text: the project file, its local file and the catalogue it extends. */
function fileEvidenceFindings(raw, base, documents, inherited) {
  return [...documents, [inherited, raw.extends && path.resolve(base, raw.extends)]].flatMap(([document, file]) =>
    configEvidenceFindings(document, file),
  );
}

/**
 * `resolve(raw, local?)` of one project file: the document with the personal document over it, and what that resolves to
 * without reading sources. `localFile` is the path of the personal document. A catalogue that the document extends is
 * read once, with `readText` as for loadCatalogue.
 */
export function projectResolver(configFile, localFile, { processEnv = process.env, readText } = {}) {
  const absoluteConfig = path.resolve(configFile);
  const catalogues = new Map();
  const inheritedBy = (raw) => {
    const key = JSON.stringify([raw.extends, raw.site, raw.runtime, raw.version]);
    if (!catalogues.has(key))
      catalogues.set(key, inheritedProjectSettings(raw, path.dirname(absoluteConfig), { processEnv, readText }));
    return catalogues.get(key);
  };
  return async (raw, local) => {
    const merged = local ? mergeProjectLocal(raw, local) : raw;
    const inherited = await inheritedBy(merged);
    const documents = [
      [raw, absoluteConfig],
      [local, localFile],
    ];
    const resolved = await resolveProject(merged, absoluteConfig, { checkSources: false, documents, inherited });
    return { raw: merged, resolved };
  };
}

async function resolveProject(
  raw,
  absoluteConfig,
  {
    checkSources = true,
    allowMissingSolutions = false,
    processEnv = process.env,
    documents = [[raw, absoluteConfig]],
    inherited: given,
    includeLocal,
  },
) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Project configuration must be an object');
  if (!VERSIONS.includes(raw.version))
    throw new Error(`Project configuration version must be ${VERSIONS.join(' or ')}`);
  // Version 2 rejects unknown keys; version 1 stays lenient and reports them as diagnostics.
  const diagnostics = [];
  checkProjectConfigKeys(raw, diagnostics);
  const base = path.dirname(absoluteConfig);
  const inherited = given ?? (await inheritedProjectSettings(raw, base, { processEnv, includeLocal }));
  diagnostics.push(...fileEvidenceFindings(raw, base, documents, inherited));
  const portalEntries = list(raw.portals, 'portals').map((entry, index) => normalizePortal(entry, index));
  const runtime = parseSetting('runtime', raw.runtime ?? inherited.runtime);
  assertRuntimeSettings(raw, portalEntries, runtime);
  const solutionEntries = list(raw.solutions ?? inherited.solutionRoots, 'solutions').map((entry, index) =>
    normalizeSolution(entry, index),
  );
  assertUniqueEntries(portalEntries, 'portal');
  assertUniqueEntries(solutionEntries, 'solution');
  const finder = sourceFinder(base, chosenWorktreeSources(processEnv, raw.worktreeSources));
  const resolveSource = (sourcePath, kind, id) => {
    const checked = checkSources && !(allowMissingSolutions && kind === 'Solution');
    return resolveProjectSource(base, checked, finder, sourcePath, kind, id);
  };
  const solutions = await Promise.all(solutionEntries.map((solution) => resolveSolutionEntry(solution, resolveSource)));
  const byId = new Map(solutions.map((solution) => [solution.id, solution]));
  const references = list(raw.references ?? raw.referenceEnvironments, 'references').map((ref, index) =>
    normalizeReference(ref, index, referenceAllowsLoopback(ref, raw, runtime)),
  );
  assertUniqueEntries(references, 'reference');
  if (references.filter((ref) => ref.default).length > 1) throw new Error('Only one reference can be the default');
  const defaultReference = references.find((ref) => ref.default) ?? (references.length === 1 ? references[0] : null);
  const portals = await Promise.all(
    portalEntries.map(({ solutionIds, ...portal }) =>
      resolveProjectPortal({ solutionIds, portal, byId, references, solutions, raw, runtime, base, resolveSource }),
    ),
  );
  diagnostics.push(...finder.used.map((source) => mainCheckoutFinding(source)));
  const defaultPortal = raw.defaultPortal ?? raw.default_portal ?? portals[0]?.id ?? null;
  if (defaultPortal !== null && !portals.some((portal) => portal.id === defaultPortal))
    throw new Error(`defaultPortal '${defaultPortal}' is not configured`);
  // Catalogue entries without IDs use the pack's own ID at discovery, even when several are named pack.mjs.
  const declaredPacks = raw.dataPacks ?? raw.presets;
  const packs =
    declaredPacks == null
      ? (inherited.dataPacks ?? []).map(({ id, module }) => ({ id, modulePath: module }))
      : list(declaredPacks, 'dataPacks').map((entry, index) => normalizeDataPack(entry, index));
  const dataPacks = await Promise.all(packs.map((pack) => resolveDataPack(pack, base, checkSources)));
  assertUniqueEntries(
    dataPacks.filter((pack) => pack.id != null),
    'data pack',
  );
  const lcid = raw.lcid ?? (raw.dataverse ?? inherited.dataverse)?.localeId ?? 1033;
  if (!Number.isInteger(lcid) || lcid <= 0) throw new Error('lcid must be a positive integer');
  if (raw.watch !== undefined && typeof raw.watch !== 'boolean') throw new Error('watch must be a boolean');
  // Solution roots are layered in dependency order, then as listed; "explicit" keeps the listed order alone.
  const solutionOrder = raw.solutionOrder ?? inherited.solutionOrder ?? 'derived';
  if (!['explicit', 'derived'].includes(solutionOrder)) throw new Error('solutionOrder must be explicit or derived');
  const stateDirectoryValue = raw.stateDirectory ?? raw.state_directory;
  if (stateDirectoryValue !== undefined && (typeof stateDirectoryValue !== 'string' || !stateDirectoryValue.trim()))
    throw new Error('stateDirectory must be a path');
  const environmentVariables = mergedByName(
    inherited.environmentVariables,
    parseSetting('environmentVariables', raw.environmentVariables ?? {}),
  );
  const settings = resolveProjectSettings(raw, runtime, base, diagnostics, inherited);
  validateModelDrivenTargets(settings, references);
  if (checkSources)
    await assertSigningKeyFiles(settings.implicitGrant, [
      ...portals.map((portal) => portal.sourceDir),
      ...solutions.map((solution) => solution.root),
    ]);
  return {
    configFile: absoluteConfig,
    stateNamespace: createHash('sha256')
      .update(absoluteConfig)
      .update('\0')
      .update(portals.map((p) => p.sourceDir).join('\0'))
      .digest('hex')
      .slice(0, 16),
    version: raw.version,
    runtime,
    ...settings,
    ...inherited.ofSite,
    defaultPortal,
    lcid,
    watch: raw.watch ?? null,
    stateDirectory: stateDirectoryValue ? path.resolve(base, stateDirectoryValue) : null,
    solutionOrder,
    portals,
    solutions,
    solutionRoots: solutions.map((solution) => solution.root),
    references,
    defaultReference,
    dataPacks,
    environmentVariables,
    diagnostics,
  };
}

/**
 * The port of a project beside `sitePort`, the port of the catalogue site that links it: the project's own port, else
 * that site's, else the one of the site the project inherits its settings from.
 */
export const projectPort = (project, sitePort) => project?.port ?? sitePort ?? project?.inheritedPort;

/** Live origin for a portal: its own origin, else its selected or the default reference. */
export function projectOrigin(project, portal) {
  if (portal.origin) return portal.origin;
  const reference = portal.reference
    ? project.references.find((ref) => ref.id === portal.reference)
    : project.defaultReference;
  return reference?.origin ?? null;
}

/** State file for a project portal: the project's stateFile, else its state directory, else the project namespace. */
export function projectStateFile(project, portalId, defaultRoot) {
  if (project.stateFile) {
    // Several portals each keep their own file, as serve --state gives them.
    const several = project.runtime?.kind === 'power-pages' && project.portals.length > 1;
    const { dir, base } = path.parse(project.stateFile);
    return several ? path.join(dir, portalId, base) : project.stateFile;
  }
  return path.join(project.stateDirectory ?? path.join(defaultRoot, project.stateNamespace), portalId, 'state.json');
}

/** JSON-safe project summary exposed by the runtime status (status.project). */
export function projectSummary(project, portalId = null) {
  return {
    configFile: project.configFile,
    ...(project.localFile ? { localFile: project.localFile } : {}),
    version: project.version,
    runtime: project.runtime ?? { kind: 'power-pages' },
    simulation: defaultedSetting(project, 'simulation'),
    modelDriven: defaultedSetting(project, 'modelDriven'),
    platform: defaultedSetting(project, 'platform'),
    portal: portalId,
    defaultPortal: project.defaultPortal,
    lcid: project.lcid,
    watch: project.watch,
    solutionOrder: project.solutionOrder,
    stateDirectory: project.stateDirectory,
    portals: project.portals.map(
      ({
        id,
        sourceDir,
        origin,
        deploymentProfile,
        deploymentProfiles,
        corrections,
        platform,
        solutions,
        reference,
        observed,
        dataModel,
        authorizationModel,
        bootstrapVersion,
      }) => ({
        id,
        sourceDir,
        origin: origin ?? projectOrigin(project, { origin, reference }),
        deploymentProfile,
        deploymentProfiles,
        ...(corrections ? { corrections } : {}),
        solutions,
        reference,
        observed: observed ?? null,
        dataModel: dataModel ?? null,
        ...declaredFacts({ authorizationModel, bootstrapVersion }),
        ...(platform ? { platform } : {}),
      }),
    ),
    solutions: project.solutions.map(({ id, root }) => ({ id, root })),
    references: project.references,
    defaultReference: project.defaultReference?.id ?? null,
    dataPacks: project.dataPacks,
    environmentVariables: Object.keys(project.environmentVariables ?? {}),
    // Findings of the project file itself (PROJECT_CONFIG_KEY_UNKNOWN for a version-1 project's unknown key).
    diagnostics: project.diagnostics ?? [],
  };
}
