// The JSON Schema shape of every setting of a catalogue and of a Mirage project file. Which settings exist, where they
// may stand and what they are for comes from the settings table (mirage/lib/config-keys.mjs); this file adds what their
// values look like. test/config-schemas.test.mjs compares every shape with the parser of its setting.
import { ANALYSIS_LIMITS, ANALYSIS_LIMIT_MAXIMUMS } from '../lense/analysis/limits.mjs';
import { ATTACH_CHANNELS, BROWSER_CHANNELS } from '../lense/browser-settings.mjs';
import { settingsCatalogue } from '../lense/setup/settings-catalogue.mjs';
import { MIRAGE_SETTINGS, catalogueKeys, portalKeys, projectKeys } from '../mirage/lib/config-keys.mjs';
import { CORRECTION_SWITCH } from '../mirage/lib/corrections-settings.mjs';
import { MAX_ROWS, RECORD_KINDS } from '../mirage/lib/startup-profiles.mjs';
import { FAULT_OPERATIONS, GRANT_TYPES } from '../mirage/lib/dataverse-settings.mjs';
import {
  FAULT_ANSWERS,
  FAULT_METHODS,
  MAX_FAULT_DELAY_MS,
  MAX_FAULT_RULES,
  SIMULATION_LEVELS,
} from '../mirage/lib/simulation-settings.mjs';
import { PLATFORM_SETTINGS } from '../mirage/lib/platform-setting-definitions.mjs';
import { OBSERVED_CHOICES } from '../mirage/lib/observed-choices.mjs';
import { RUNTIME_KINDS } from '../mirage/lib/runtime-config.mjs';
import { STORAGE_ROUTES } from '../mirage/lib/storage-settings.mjs';

const text = { type: 'string' };
const flag = { type: 'boolean' };
const scalar = { type: ['string', 'number', 'boolean'] };
const identifier = { type: ['string', 'number'] };
const anything = {};
const pattern = (source) => ({ type: 'string', pattern: source });
const integer = (minimum, maximum) => ({ type: 'integer', minimum, ...(maximum === undefined ? {} : { maximum }) });
const choice = (...values) => ({ enum: values });
const either = (...shapes) => ({ anyOf: shapes });
const list = (items, limits = {}) => ({ type: 'array', items, ...limits });
const map = (additionalProperties) => ({ type: 'object', additionalProperties });
/** A mapping whose keys match the pattern of `name`. */
const named = (name, additionalProperties) => ({
  ...map(additionalProperties),
  propertyNames: { pattern: name.pattern },
});
const ref = (name) => ({ $ref: `#/definitions/${name}` });
const described = (description, shape) => ({ description, ...shape });
/** The text that earlier versions required beside some settings. Any value is accepted, and none has an effect. */
const unusedEvidence = described('No effect. Delete it, or keep it as a YAML comment.', { deprecated: true });

/** The mark of a shape that null does not clear. A symbol, so it is not written to the schema. */
const NEVER_NULL = Symbol('never null');

/** The shape with null allowed: null clears the value of a shared file in a personal one. */
function nullable(shape) {
  if (shape[NEVER_NULL]) return shape;
  if (shape.enum) return shape.enum.includes(null) ? shape : { ...shape, enum: [...shape.enum, null] };
  if (shape.anyOf)
    return shape.anyOf.some(({ type }) => type === 'null')
      ? shape
      : { ...shape, anyOf: [...shape.anyOf, { type: 'null' }] };
  if (shape.type) return { ...shape, type: [...new Set([shape.type, 'null'].flat())] };
  return shape;
}

/** A mapping with these keys only. `required` keys are for entries of a list: a personal file merges other mappings. */
const closed = (properties, required = []) => ({
  type: 'object',
  properties: Object.fromEntries(Object.entries(properties).map(([key, shape]) => [key, nullable(shape)])),
  additionalProperties: false,
  ...(required.length ? { required } : {}),
});
/** The shape with null allowed for each entry of its mappings too, but not in a list: null removes what lies below. */
function removable(shape) {
  if (shape.anyOf) return nullable({ ...shape, anyOf: shape.anyOf.map((item) => removable(item)) });
  const { properties, additionalProperties: entries } = shape;
  return nullable({
    ...shape,
    ...(properties && {
      properties: Object.fromEntries(Object.entries(properties).map(([key, item]) => [key, removable(item)])),
    }),
    ...(entries && typeof entries === 'object' && { additionalProperties: removable(entries) }),
  });
}
const same = (names, shape) => Object.fromEntries(names.map((name) => [name, shape]));
const anyCaseLetter = (letter) => `[${letter.toUpperCase()}${letter.toLowerCase()}]`;
/** One of `values` in any letter case; the editor offers the documented spelling. */
const anyCase = (values) => {
  const spellings = values.map((value) => value.replace(/[a-z]/gi, anyCaseLetter)).join('|');
  return either({ enum: values }, pattern(`^(?:${spellings})$`));
};

// prettier-ignore
const CLUSTER_CATEGORIES = [
  'dev', 'test', 'preprod', 'gov', 'high', 'dod', 'mooncake', 'local', 'exp', 'prv', 'firstrelease', 'prod', 'ex', 'rx',
];
// prettier-ignore
const CONNECTION_PROVIDERS = [
  'dataverse', 'http', 'fixture', 'memory-queue', 'azure-blob', 'azure-queues', 'azure-tables', 'approvals', 'outbox',
];
// prettier-ignore
const MATCH_VARIABLES = [
  'RemoteAddr', 'SocketAddr', 'RequestMethod', 'RequestUri', 'QueryString', 'RequestHeader', 'Cookies', 'PostArgs',
  'RequestBody',
];
// prettier-ignore
const COMPAT_ADAPTERS = [
  'footerSpacing', 'dateFormat', 'dateTimePicker', 'jqueryReadyBeforeLoad', 'bootstrapPlugins', 'jqueryUiDialog',
  'jqueryUiWidgets', 'blockUi', 'entityGrid', 'platformApp', 'webForms',
];

const port = integer(0, 65535);
const guid = pattern(String.raw`^\{?[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\}?$`);
const plainGuid = pattern('^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$');
const environmentReference = pattern(String.raw`^env:[A-Za-z_]\w*$`);
const command = list(pattern(String.raw`^[^\u0000\r\n]*$`), { minItems: 1 });
const environment = named(pattern(String.raw`^[^=\u0000]+$`), pattern(String.raw`^[^\u0000]*$`));

// The names of profiles, presets, personas and groups, and of the providers of `providers`.
const id = pattern('^[A-Za-z0-9][A-Za-z0-9._-]*$');
const providerId = pattern('^[a-z][a-z0-9-]{0,63}$');
const definitionValues = named(pattern(String.raw`^[A-Za-z][\w.]*$`), scalar);
// The names that `passEnv` refuses (mirage/lib/startup-profiles.mjs), in any letter case.
const RESERVED_PREFIXES = ['PAQVILO', 'MIRAGE', 'LD', 'DYLD', 'COMPLUS', 'DOTNET_STARTUP', 'NODE'];
// prettier-ignore
const RESERVED_VARIABLES = [
  'PORT', '__proto__', 'constructor', 'prototype', 'ENV', 'BASH_ENV', 'PYTHONPATH', 'RUBYOPT', 'PERL5OPT',
  'JAVA_TOOL_OPTIONS', 'PATH', 'PATHEXT', 'COMSPEC', 'SYSTEMROOT',
];
const anyCaseOf = (names) => `(?:${names.join('|').replace(/[a-z]/gi, anyCaseLetter)})`;
const passedVariable = pattern(
  `^(?!${anyCaseOf(RESERVED_PREFIXES)}_)(?!${anyCaseOf(RESERVED_VARIABLES)}$)[A-Za-z_][A-Za-z0-9_]*$`,
);

// Folders, files and commands.
const checkoutPath = either(text, closed({ sourceRoot: text }, ['sourceRoot']));
const pluginFolders = either(checkoutPath, list(checkoutPath, { minItems: 1 }));
// A file of corrections or of accepted findings.
const correctionsFile = pattern(String.raw`[^/\\]\.([yY][aA]?[mM][lL]|[jJ][sS][oO][nN])$`);
const correctionsFiles = either(correctionsFile, list(correctionsFile, { minItems: 1 }));
const profileFile = either(text, closed({ source: text }, ['source']), closed({ sourceRoot: text }, ['sourceRoot']));
const profileSections = ['pages', 'environmentVariables', 'connectionReferences'];

// No query, fragment or backslash.
const urlPrefix = pattern(String.raw`^[^?#\\]+$`);
const rewrites = list(closed({ from: urlPrefix, to: urlPrefix }, ['from', 'to']));
const localHead = closed(same(['stylesheets', 'scripts'], list(text)));

// The kind of an operation decides its modes, and only a cloud flow has an activation and steps.
const operation = (modes, settings = {}) =>
  closed({ mode: choice(...modes), ...settings, status: integer(200, 599), body: anything });
const STEP_MODES = ['placeholder', 'mock', 'handler', 'disabled', 'clr'];
const caseColumns = list(pattern(String.raw`^[a-z]\w*$`), { minItems: 1, maxItems: 100 });
// That a case has a condition is left to the parser, as the schema does not say it of other mappings.
const stepCase = closed(
  {
    when: { type: 'string', maxLength: 4000, pattern: String.raw`\S` },
    targetHas: caseColumns,
    targetLacks: caseColumns,
    message: pattern(`^${anyCaseOf(['create', 'update', 'delete', 'createmultiple', 'updatemultiple'])}$`),
    stage: choice(10, 20, 40),
    mode: choice(...STEP_MODES),
    status: integer(200, 599),
    body: anything,
  },
  ['mode'],
);
const EXPORTED_MODES = ['placeholder', 'mock', 'exported', 'handler', 'disabled'];
const operationMap = {
  type: 'object',
  propertyNames: { pattern: String.raw`^(?:server-logic|cloud-flow|plugin-step):\S{1,250}$` },
  patternProperties: {
    '^plugin-step:': operation(STEP_MODES, { cases: list(stepCase, { minItems: 1, maxItems: 50 }) }),
    '^server-logic:': operation(EXPORTED_MODES),
    '^cloud-flow:': operation(EXPORTED_MODES, {
      activation: choice('local-enabled'),
      steps: map(
        closed({
          mode: choice('exported', 'mock', 'disabled'),
          status: choice('Succeeded', 'Failed', 'Skipped', 'TimedOut'),
          outputs: anything,
        }),
      ),
    }),
  },
};
// A relative path whose parts are plain names; only the last one ends in .log.
const logFile = pattern(String.raw`^(?:(?!\.+[\\/])[\w. -]+[\\/])*[\w. -]+\.[Ll][Oo][Gg]$`);

// The `sourceRoot` of a preStart input: relative, after an optional `!`, and without .. after a pattern.
const checkoutInputPath = {
  ...pattern(String.raw`^(?!!?(?:[\\/]|[A-Za-z]:|\s*$))(?!.*[*?].*[\\/]\.\.(?:[\\/]|$))[^\u0000\r\n]*$`),
  [NEVER_NULL]: true,
};

const preStartStep = closed(
  {
    command,
    inputs: list(either(text, closed({ sourceRoot: checkoutInputPath }, ['sourceRoot'])), { minItems: 1 }),
    outputs: list(text, { minItems: 1 }),
    passEnv: list(passedVariable),
    plainEnv: list(text),
  },
  ['command'],
);

// A relative path without `..` (pathBelow in mirage/lib/launch-settings.mjs).
const BELOW = String.raw`(?![\\/]|[A-Za-z]:|\s*$)(?!(?:.*[\\/])?\.\.(?:[\\/]|$))`;
const pathBelow = pattern(String.raw`^${BELOW}[^\u0000\r\n]*$`);
const buildWord = pattern(String.raw`^\w[\w.-]*$`);
const buildFolder = pattern(String.raw`^(?![\\/]|[A-Za-z]:|\s*$)[^\u0000\r\n]*$`);
const buildVariable = pattern('^[A-Za-z_][A-Za-z0-9_]*$');
const dotnetBuild = closed(
  {
    project: pattern(String.raw`^${BELOW}[^\u0000\r\n]*\.(?:\w+[pP][rR][oO][jJ]|[sS][lL][nN][xX]?)$`),
    root: either(
      text,
      closed({ sourceRoot: buildFolder, variable: buildVariable }, ['sourceRoot']),
      closed({ variable: buildVariable }, ['variable']),
    ),
    configuration: buildWord,
    framework: buildWord,
    output: pathBelow,
    inputs: list(pathBelow, { minItems: 1 }),
  },
  ['project'],
);

const companionService = closed(
  {
    name: pattern('^[A-Za-z0-9][A-Za-z0-9-]{0,63}$'),
    command,
    cwd: text,
    env: environment,
    passEnv: list(passedVariable),
    plainEnv: list(text),
    captureStderr: flag,
    stdin: choice('ignore', 'pipe'),
    outbound: choice('loopback-only'),
    logFile: either(flag, logFile),
    timeoutMs: integer(1000, 300_000),
    port: choice(0),
    readinessPath: pattern('^/'),
    readinessUrl: text,
    rewriteFrom: list(urlPrefix),
    pluginOutbound: closed({ rewrites }),
    entraAuthority: choice('local'),
    clientId: id,
    managedIdentity: either(flag, plainGuid),
    serviceClient: flag,
    admin: flag,
    browserAccess: flag,
    operations: ref('operations'),
    operationGroups: list(id),
    pluginRules: map(flag),
    environmentVariables: definitionValues,
    builds: list(id),
  },
  ['name', 'command'],
);

const branchPatterns = either(text, list(text, { minItems: 1 }));
const expectedBranch = described(
  'Branch that the source checkouts should be on, by checkout folder name or for all of them.',
  either(branchPatterns, map(branchPatterns)),
);
const worktreeSources = described(
  'In a linked Git worktree: use the sources of the main checkout for configured folders that do not exist.',
  choice('own', 'main-checkout'),
);

/** The profile that another one extends: leave it out instead of null, which the loader refuses. */
const parentProfile = { ...id, [NEVER_NULL]: true };

const logicalName = pattern('^[A-Za-z][A-Za-z0-9_]*$');

/** An entry of deploymentProfiles.differs; with `orMissing` a profile may also lack the variable. */
const differingKey = either(text, closed({ key: { ...text, [NEVER_NULL]: true }, orMissing: flag }, ['key']));

const startupProfile = closed({
  extends: parentProfile,
  preset: id,
  datasets: list(
    either(
      id,
      closed(
        {
          id,
          pack: id,
          file: pattern(String.raw`[^/\\]\.[jJ][sS][oO][nN]$`),
          profile: id,
          seed: { type: ['integer', 'string'] },
          counts: map(integer(0)),
          patchRows: flag,
          groupMetadata: choice('existing', 'slice'),
          additivePermissions: flag,
          temporary: flag,
        },
        ['id'],
      ),
    ),
  ),
  defaultPersona: id,
  startPath: pattern(String.raw`^/(?!/)[^\\\u0000-\u001f\u007f]*$`),
  personaGroups: list(id),
  deploymentProfile: id,
  corrections: choice(...CORRECTION_SWITCH),
  environmentVariables: definitionValues,
  operations: ref('operations'),
  operationGroups: list(id),
  pluginRules: map(flag),
  dataverse: closed({ enabled: flag, port }),
  providers: ref('providers'),
  companionServices: ref('companionServices'),
  timeSituation: pattern('^[a-z0-9][a-z0-9._-]*$'),
  startupTimeout: ref('startupTimeout'),
  preStart: ref('preStart'),
  nodeHeapMb: ref('nodeHeapMb'),
});

const calledOrigin = described(
  'Exact origin that Mirage may call: http or https, lower case, without a path, wildcard or default port.',
  pattern(String.raw`^https?://(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d+)?$`),
);
const exactOrigin = described(
  'Exact origin: https, or http on a loopback name, without a path, wildcard or default port.',
  pattern(
    String.raw`^(?:https://(?:[a-z0-9.-]+|\[[0-9a-f:]+\])|http://(?:localhost|127\.\d+\.\d+\.\d+|\[::1\]))(?::\d+)?$`,
  ),
);
const dataverse = closed({
  enabled: flag,
  port,
  tls: flag,
  tlsPort: port,
  tenantId: guid,
  organizationId: guid,
  uniqueName: text,
  friendlyName: text,
  organizationUniqueName: text,
  environmentId: text,
  datacenterId: guid,
  geo: text,
  clusterCategory: choice(...CLUSTER_CATEGORIES),
  version: pattern(String.raw`^\d+\.\d+\.\d+\.\d+$`),
  applications: list(
    closed(
      {
        appId: guid,
        displayName: text,
        secretEnvironmentVariable: described(
          'Name of the environment variable that holds the client secret, never the secret itself.',
          pattern('^[A-Z_][A-Z0-9_]*$'),
        ),
        roles: list(text),
        publicClient: flag,
        redirectUris: list(text),
        spaRedirectUris: list(text),
        allowedGrants: list(choice(...new Set(Object.entries(GRANT_TYPES).flat()))),
        federatedCredentials: list(
          closed({ issuer: text, subject: text, audiences: list(text, { minItems: 1, maxItems: 1 }) }, [
            'issuer',
            'subject',
          ]),
        ),
      },
      ['appId', 'displayName'],
    ),
  ),
  users: list(
    closed({ domainname: text, fullname: text, objectId: guid, roles: list(text) }, ['domainname', 'fullname']),
  ),
  serviceProtection: closed(
    same(['requestsPer300s', 'executionMsPer300s', 'executionTimeMsPer300s', 'concurrentRequests'], integer(1)),
  ),
  faults: list(
    closed({
      table: text,
      operation: anyCase(FAULT_OPERATIONS),
      method: anyCase(FAULT_METHODS),
      path: pattern('^/'),
      share: { type: 'number', minimum: 0, maximum: 1 },
      seed: integer(0),
      delayMs: either(
        integer(0, MAX_FAULT_DELAY_MS),
        list(integer(0, MAX_FAULT_DELAY_MS), { minItems: 2, maxItems: 2 }),
      ),
      answer: choice(...FAULT_ANSWERS),
      retryAfter: integer(0, 86400),
      times: integer(1),
    }),
    { maxItems: MAX_FAULT_RULES },
  ),
  managedIdentity: closed({ mode: choice('appservice', 'imds', 'arc'), resourceAliases: list(text) }),
  managedIdentities: list(
    closed({ clientId: guid, principalId: guid, resourceId: text, displayName: text, roles: list(text) }, [
      'clientId',
      'displayName',
    ]),
  ),
  // The members of a JSON Web Key depend on its type.
  federatedIssuers: list(
    closed({ issuer: text, jwks: closed({ keys: list({ type: 'object' }) }, ['keys']) }, ['issuer', 'jwks']),
  ),
  publicOrigins: list(exactOrigin),
  publicAuthority: exactOrigin,
  authorityFor: closed({ organizations: list(exactOrigin), keysFile: text }, ['organizations']),
  trustedAuthority: closed({ issuers: list(exactOrigin, { minItems: 1 }), keysUrl: text, keysFile: text }, ['issuers']),
  auditing: flag,
  duplicateDetection: flag,
  pluginTimeoutSeconds: integer(1, 3600),
  asyncStartDelayMs: integer(0, 600_000),
  readCache: flag,
  readWorkers: integer(0, 8),
  requestLogSize: integer(100, 50_000),
  currencyCode: pattern('^[A-Z]{3}$'),
  currencySymbol: text,
  localeId: integer(1, 65535),
  languagePacks: list(integer(1, 65535)),
  tds: closed({ enabled: flag, port }),
  gitRemoteDirectory: text,
  maxUploadSessions: integer(1, 4096),
  maxUploadBytes: integer(1, 8 * 1024 ** 3),
  graphUsers: flag,
});

const connection = closed({
  connector: text,
  provider: either(choice(...CONNECTION_PROVIDERS), pattern(String.raw`^(?:pack|custom-connector):[\w.-]+$`)),
  principal: either(text, closed({ pack: text, identity: text }), closed({ objectId: guid })),
  evidence: unusedEvidence,
  settings: closed({
    rewrites: map(text),
    auth: described(
      'Credential references env:NAME or variable:NAME, never the credentials themselves.',
      closed(
        same(
          ['apiKey', 'username', 'password', 'token', 'clientId', 'clientSecret'],
          pattern(String.raw`^(?:env|variable):[A-Za-z_][\w.-]*$`),
        ),
      ),
    ),
    parameters: map(scalar),
  }),
});

const secret = closed({
  source: choice('environment', 'protected'),
  variable: text,
  protectedValue: text,
  versions: closed({ current: text }),
  expiresOn: identifier,
  allow: list(guid),
  disabled: flag,
  description: scalar,
});

const service = { probe: text, required: flag, description: scalar };
const localService = either(
  closed({ kind: choice('http'), baseUrl: text, browserAccess: flag, ...service }),
  closed({ kind: choice('azure-storage'), blob: text, ...service }),
  closed({ kind: choice('service-bus'), connectionStringVariable: text, required: flag, description: scalar }),
);

const retry = closed({
  maxAttempts: integer(1, 100),
  backoffMs: list(integer(0, 86_400_000), { maxItems: 32 }),
  deadLetter: flag,
});
const lockDurationMs = integer(1000, 300_000);
const receivePolicy = {
  maxDeliveryCount: integer(1, 2000),
  lockDurationMs,
  deadLetterOnExpiration: flag,
  requiresSession: flag,
};
// A queue, a topic or a subscription, and what a service endpoint maps to: <provider>/<entity path>.
const entityName = pattern('^[A-Za-z0-9][A-Za-z0-9._~-]{0,259}$');
const endpointTarget = pattern(
  '^[a-z][a-z0-9-]{0,63}/[A-Za-z0-9][A-Za-z0-9._~-]{0,259}(?:/[A-Za-z0-9._~-]{1,260}){0,2}$',
);
const messageFilter = closed({
  ...same(
    ['to', 'label', 'correlationId', 'messageId', 'replyTo', 'contentType', 'sessionId', 'replyToSessionId'],
    text,
  ),
  properties: map(scalar),
});
const topic = closed({
  duplicateDetection: flag,
  subscriptions: named(
    entityName,
    nullable(closed({ ...receivePolicy, filters: list(messageFilter, { minItems: 1, maxItems: 100 }) })),
  ),
});
const messagingProvider = either(
  closed({
    kind: choice('local-queue'),
    retry,
    lockDurationMs,
    queues: named(entityName, nullable(closed({ ...receivePolicy, duplicateDetection: flag }))),
    topics: named(entityName, nullable(topic)),
  }),
  closed({
    kind: choice('servicebus-emulator'),
    connectionString: environmentReference,
    amqpPort: integer(1, 65535),
  }),
  closed({
    kind: pattern('^pack:[A-Za-z0-9@._-]+/[A-Za-z0-9._-]+$'),
    retry,
    connectionString: environmentReference,
  }),
);
const container = pattern('^(?=.{3,63}$)[a-z0-9]+(?:-[a-z0-9]+)*$');
const storageProvider = either(
  closed({ kind: choice('local-disk'), root: text }),
  closed({
    kind: choice('azurite'),
    connectionString: environmentReference,
    container,
    start: choice('external'),
    timeoutMs: integer(100, 600_000),
  }),
  closed({
    kind: pattern('^pack:[a-z0-9][a-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*$'),
    connectionString: environmentReference,
    container,
    options: { type: 'object' },
  }),
);

const permissionOrder = closed({ normalizedGraphHash: text, tables: map(list(list(guid))) });
const availability = choice(0, 1, 2);
const address = either(text, { type: 'object', properties: { ipAddress: text, IpAddress: text } });
const observedSettings = {
  ...Object.fromEntries(Object.entries(OBSERVED_CHOICES).map(([key, values]) => [key, choice(...values)])),
  loginPath: text,
  portalApplicationUser: scalar,
  portalApplicationUserId: guid,
  headers: closed(same(['page', 'webFile', 'webApi', 'webApiValue'], map(scalar))),
  azureAdAuthority: text,
  codeComponents: map(text),
  canvasDisplay: map(
    closed({
      ...same(['designWidth', 'designHeight'], integer(1, 8192)),
      ...same(['scaleToFit', 'lockAspectRatio', 'lockOrientation'], flag),
      orientation: choice('Portrait', 'Landscape'),
    }),
  ),
  sdkMessages: map(
    closed({ name: text, evidence: unusedEvidence, availability, filterAvailability: map(availability) }),
  ),
  businessLogicOwnership: map(
    closed({ kind: choice('system', 'microsoft', 'custom', 'unknown'), evidence: unusedEvidence }),
  ),
  pluginSources: map(closed({ path: text, evidence: unusedEvidence, root: text })),
  formSubmissionErrorMessage: text,
  fetchPreOperationSerialization: map(choice('compact')),
  webApiGlobalMetadataVersion: pattern(String.raw`^\d{1,20}$`),
  webApiWildcardExpiresAt: text,
  tablePermissionGrantOrder: permissionOrder,
  odataPermissionGrantOrder: permissionOrder,
  webApiTwoDigitYearMax: integer(99, 9999),
  recordFilterDelaySeconds: integer(0, 86400),
  enhancedReadGrants: list(
    {
      type: 'object',
      properties: {
        webRoleId: plainGuid,
        privilege: pattern('^[Pp][Rr][Vv][Rr][Ee][Aa][Dd][A-Za-z_][A-Za-z0-9_]{0,127}$'),
        state: choice('granted', 'missing', 'invalid-filter'),
      },
      required: ['webRoleId', 'privilege', 'state'],
      additionalProperties: false,
    },
    { maxItems: 5000 },
  ),
  webApiFetchXmlTransport: closed({
    encoding: choice('double-rfc3986'),
    ...same(['maxHeaderXmlBytes', 'maxUrlXmlBytes', 'maxConstructedXmlBytes'], integer(1, 4_000_000)),
  }),
  webApiReadCache: closed({ seconds: integer(195, 414), externalUpdates: choice('stale') }),
  webApiSelfNnPermissionErrors: map(choice('native-classic')),
  serverLogicTimeout: closed({ seconds: integer(1, 240), flowPayloadBytes: integer(1) }),
  serverLogicParentODataError: list(text),
  serverLogicCollectionActionErrors: list(text),
  dataverseAttributeErrorContexts: map(closed({ organizationIndex: integer(0, 2_147_483_647), metadataId: guid })),
  strictTransportSecurity: text,
  ipRestrictions: either(list(address), closed({ allowed: list(address), withheld: integer(0, 1000) })),
  firewall: closed({
    mode: anyCase(['Prevention', 'Detection']),
    customRules: list(
      closed(
        {
          name: text,
          priority: integer(0),
          enabledState: anyCase(['Enabled', 'Disabled']),
          action: anyCase(['Allow', 'Block', 'Log']),
          ruleType: anyCase(['MatchRule', 'RateLimitRule']),
          rateLimitThreshold: integer(1),
          rateLimitDurationInMinutes: integer(1, 5),
          matchConditions: list(
            closed(
              {
                matchVariable: anyCase(MATCH_VARIABLES),
                operator: anyCase(['Contains', 'EndsWith', 'Equals', 'GeoMatch', 'StartsWith']),
                negateCondition: flag,
                selector: text,
                transforms: list(anyCase(['Lowercase', 'Uppercase', 'Trim', 'UrlDecode', 'UrlEncode', 'RemoveNulls'])),
                values: list(text),
                matchValue: list(text),
                // A count that Lense reports beside withheld values.
                valueCount: anything,
              },
              ['matchVariable', 'operator'],
            ),
            { minItems: 1, maxItems: 10 },
          ),
        },
        ['name', 'priority', 'action', 'matchConditions'],
      ),
      { maxItems: 100 },
    ),
    addressFacts: list(
      closed(same(['socketAddr', 'remoteAddr', 'socketCountry', 'remoteCountry'], text), ['socketAddr']),
    ),
  }),
  corsPages: list(text, { minItems: 1, maxItems: 50 }),
  portalQueryTimeZone: text,
  portalId: guid,
};
const observed = closed({
  ...observedSettings,
  profiles: described(
    'Observed settings per deployment profile ID. The values of the active profile lie over those of the site; null removes a value of the site.',
    map(removable(closed({ ...observedSettings, evidence: unusedEvidence }))),
  ),
  evidence: unusedEvidence,
});

const PLATFORM_TYPES = {
  integer: ({ min, max }) => integer(min, max),
  boolean: () => flag,
  string: () => ({ type: 'string', maxLength: 8192 }),
};
const platformPurpose = ({ description, defaultValue }) =>
  defaultValue === null || defaultValue === '' ? description : `${description} Default: ${defaultValue}.`;
const platform = closed({
  ...Object.fromEntries(
    PLATFORM_SETTINGS.map((setting) => [
      setting.key,
      described(platformPurpose(setting), PLATFORM_TYPES[setting.type](setting)),
    ]),
  ),
  evidence: unusedEvidence,
});

const browser = closed({
  channel: choice(...BROWSER_CHANNELS),
  headless: flag,
  profileDir: text,
  profile: text,
  userDataDir: text,
  profileDirectory: text,
  cdpUrl: either(choice(...ATTACH_CHANNELS), text),
  debugPort: port,
  bypassCSP: flag,
});

// The setting `time` (mirage/lib/simulation-settings.mjs timeSettings). The parser reads the texts of times and durations.
const situationName = pattern('^[a-z0-9][a-z0-9._-]*$');
const tableName = pattern(String.raw`^[A-Za-z_]\w*$`);
const columnName = pattern(String.raw`^(?:[A-Za-z_]\w*\.)?[A-Za-z_]\w*$`);
const serverTime = either(text, closed({ at: text, frozen: flag }));
const landing = { column: tableName, ago: text, at: text };
const recordMove = closed({
  tables: list(tableName, { minItems: 1 }),
  ids: list(plainGuid, { minItems: 1 }),
  filter: text,
  columns: list(columnName, { minItems: 1 }),
  exclude: list(columnName, { minItems: 1 }),
  history: either(flag, list(tableName, { minItems: 1 })),
  shift: text,
  newest: closed(landing, ['column']),
  at: closed({ ...landing, keep: flag }, ['column']),
  spread: closed({
    last: text,
    from: text,
    to: text,
    column: tableName,
    mode: choice('even', 'scale'),
    seed: either(text, { type: 'integer' }),
  }),
});
const time = closed({
  server: serverTime,
  zone: text,
  tokens: choice('server', 'real'),
  pages: choice('real', 'server'),
  asOf: either(text, closed({ date: text, apply: choice('start', 'seed', 'never') })),
  exclude: list(columnName),
  situations: named(situationName, closed({ server: serverTime, records: list(recordMove, { minItems: 1 }) })),
  situation: situationName,
});

/** The value of each row of MIRAGE_SETTINGS. */
export const SETTING_SHAPES = {
  project: text,
  solutionRoots: list(checkoutPath),
  solutionOrder: choice('derived', 'explicit'),
  dataPacks: list(either(text, closed({ id: identifier, module: text }, ['module']))),
  connectorScripts: list(closed({ connector: text, sha256: pattern('^[0-9a-fA-F]{64}$') }, ['connector', 'sha256'])),
  port,
  stateFile: text,
  browser,
  startupTimeout: integer(1000, 600_000),
  preStart: list(either(command, preStartStep)),
  nodeHeapMb: integer(256, 1_048_576),
  dotnetBuilds: named(id, dotnetBuild),
  companionServices: list(companionService),
  profiles: named(id, startupProfile),
  operations: operationMap,
  operationGroups: named(id, closed({ operations: ref('operations'), pluginRules: map(flag) })),
  preset: pattern(String.raw`^[\w.-]+$`),
  presetMode: choice('always', 'bootstrap'),
  presetConfiguration: choice('data-only', 'apply'),
  confinePortalPages: flag,
  externalAssets: flag,
  externalFrameOrigins: list(text, { maxItems: 20 }),
  localResources: list(
    either(
      closed({ url: text, file: text, contentType: pattern(String.raw`^[\w.+-]+/[\w.+-]+(?:; ?charset=[\w-]+)?$`) }, [
        'url',
        'file',
      ]),
      closed({ standIn: choice('telemetry', 'report-embed', 'none') }, ['standIn']),
    ),
    { maxItems: 200 },
  ),
  observed,
  dataModel: choice('standard', 'enhanced'),
  authorizationModel: choice('standard', 'enhanced'),
  bootstrapVersion: choice(3, 5),
  compat: closed(same(COMPAT_ADAPTERS, flag)),
  head: localHead,
  render: closed({ timeLimitMs: integer(1, 3_600_000) }),
  trace: closed({
    level: choice('off', 'summary', 'full'),
    traces: integer(10, 10_000),
    spansPerTrace: integer(50, 20_000),
    payloadBytes: integer(256, 1_048_576),
    persist: flag,
  }),
  time,
  logs: closed({ retain: integer(0, 50_000) }),
  sourceMaps: flag,
  personaContexts: closed({ maxInstances: integer(0, 32) }),
  identityProvider: closed({
    newUser: choice('auto', 'always', 'never'),
    presentation: choice('page', 'dialog'),
    title: { type: 'string', maxLength: 500 },
    description: { type: 'string', maxLength: 500 },
    accentColor: pattern('^#[0-9a-fA-F]{6}$'),
    head: localHead,
    privateSiteContactIds: list(text),
    localAccounts: flag,
    pairedBrowserTokens: flag,
  }),
  deploymentProfiles: closed({
    default: text,
    required: list(choice(...profileSections)),
    enabled: closed(same(profileSections, flag)),
    // A site's list extends that of the defaults; { replace: [...] } stands alone.
    differs: either(list(differingKey), closed({ replace: list(differingKey) })),
    profiles: map(
      closed({
        extends: parentProfile,
        expectedBranch,
        ...same(profileSections, either(profileFile, list(profileFile, { minItems: 1 }))),
      }),
    ),
  }),
  corrections: either(
    correctionsFiles,
    closed(
      {
        replace: described('Only these files: those of the levels above are left out.', {
          ...correctionsFiles,
          [NEVER_NULL]: true,
        }),
      },
      ['replace'],
    ),
  ),
  acceptedFindings: correctionsFiles,
  plainValues: list({ type: 'string', pattern: String.raw`^[^*\s](?:[^*]*[^*\s])?$` }),
  hostedData: named(
    id,
    closed({
      file: pattern(String.raw`[^/\\]\.[jJ][sS][oO][nN]$`),
      atStart: flag,
      tables: named(
        logicalName,
        closed(
          {
            columns: list(logicalName, { minItems: 1 }),
            reviewedColumns: described(
              'Columns whose names mark a secret, and whose values a person reviewed: they hold none.',
              list(logicalName),
            ),
            plainColumns: described(
              'Columns whose values are plain text, whatever the row, the table or the column is called. A value with the form of a credential is still left out.',
              list(logicalName),
            ),
            filter: text,
            limit: integer(1, MAX_ROWS),
            personalData: described('States that rows about people are meant.', flag),
          },
          ['columns'],
        ),
      ),
      records: closed(same(RECORD_KINDS, list(pattern(String.raw`^(?:[^*]*[^*\s]\*?|\*)$`), { minItems: 1 }))),
    }),
  ),
  platform,
  pluginOutbound: closed({
    allow: choice('loopback'),
    mode: choice('loopback'),
    rewrites,
    entraAuthority: choice('local'),
  }),
  publicOrigins: list(exactOrigin),
  webhookOrigins: list(calledOrigin),
  uploadedAssemblies: choice('clr', 'placeholder'),
  pluginAssemblyBuilds: text,
  pluginAssemblySources: either(
    pluginFolders,
    closed({ folders: pluginFolders, exclude: pluginFolders, compare: choice('time', 'content') }),
  ),
  pluginSandboxAssemblies: text,
  dataverse: either(flag, dataverse),
  runtime: closed({
    kind: choice(...RUNTIME_KINDS),
    defaultApp: pattern(String.raw`^[^\s\u0000-\u001f\u007f-\u009f]+$`),
  }),
  simulation: closed({ level: choice(...SIMULATION_LEVELS) }),
  modelDriven: closed({
    enabled: flag,
    trustedExtensions: flag,
    clientSources: list(text, { maxItems: 128 }),
    targets: list(closed({ reference: text, startPath: text, resourceMap: text, caution: flag }, ['reference']), {
      minItems: 1,
      maxItems: 32,
    }),
  }),
  environmentVariables: definitionValues,
  implicitGrant: closed({
    signingKeys: list(closed({ privateKeyFile: text, thumbprint: text }, ['privateKeyFile']), { minItems: 1 }),
  }),
  connections: map(connection),
  secrets: map(secret),
  localServices: map(localService),
  providers: closed({
    storage: named(providerId, storageProvider),
    routes: closed(same(STORAGE_ROUTES, providerId)),
    messaging: { ...named(providerId, messagingProvider), properties: { endpoints: map(endpointTarget) } },
    outbox: closed({
      kind: either(choice('local'), pattern('^pack:[a-z0-9][a-z0-9._-]*$')),
      retention: integer(1, 1_000_000),
    }),
    azureEndpoints: either(
      flag,
      closed({
        key: choice('generated', 'development'),
        storage: either(
          flag,
          closed({
            account: pattern('^[a-z0-9]{3,24}$'),
            provider: providerId,
            blobPort: port,
            queuePort: port,
            tablePort: port,
          }),
        ),
        serviceBus: either(flag, closed({ port })),
      }),
    ),
  }),
  canvas: closed({ enabled: flag, sources: list(text), codeComponents: flag }),
  pcf: closed({
    sources: list(closed({ path: text, publisherPrefix: text, solution: text }, ['path']), { maxItems: 64 }),
    maxResourceBytes: integer(1, 128 * 1024 * 1024),
    platformLibraries: list(text, { maxItems: 16 }),
    liquidDatasetBinding: choice('none', 'view'),
  }),
  codeApps: list(
    closed(
      {
        name: text,
        dir: text,
        localAppUrl: text,
        config: text,
        devServer: closed({ command, cwd: text, env: map(text), timeoutMs: integer(1000, 300_000) }, ['command']),
      },
      ['name', 'dir'],
    ),
  ),
};

const scope = choice('all', 'changed');
const checkout = closed({ repo: text, worktree: text, branch: text });
/** The keys of a site, and of `defaults` without those that name its sources and environments. */
const SITE_SHAPES = {
  source: text,
  sourceProfile: described('Source profile of the site: a name in sourceProfiles.', text),
  sourceProfiles: described(
    'Other checkouts of the portal, its Solutions or its plug-ins, by profile name.',
    map(closed({ portal: checkout, solutions: checkout, plugins: checkout })),
  ),
  defaultEnv: text,
  environments: map(
    either(
      text,
      closed({
        url: described('Origin of the live site.', text),
        baseline: described('Git ref that stands for what is deployed there.', text),
        scope,
        startPath: text,
        caution: described('Marks an environment with real data.', flag),
        deploymentProfile: described('Deployment profile of the export that this environment uses.', text),
        sourceProfile: described('Source profile for this environment.', text),
        expectedBranch,
      }),
    ),
  ),
  startPath: text,
  webFiles: closed({ enabled: flag, exclude: list(text) }),
  inline: closed({
    enabled: flag,
    kinds: list(choice('page-js', 'page-css', 'basic-form-js', 'advanced-form-step-js', 'list-js')),
    minSimilarity: { type: 'number', minimum: 0, maximum: 1 },
    injectMissingPageBlocks: flag,
  }),
  markup: closed({
    enabled: flag,
    kinds: list(choice('web-template', 'content-snippet', 'page-copy', 'page-summary', 'metadata-markup')),
    baseline: text,
  }),
  scope,
  routes: list(closed({ url: text, file: text, dir: text, passthrough: flag }, ['url'])),
  mirage: described('Settings of the local Mirage runtime of the site.', ref('mirage')),
  analysis: described(
    'Limits of the static analysis, and the rules that always fail it.',
    closed({
      failOnRules: described(
        'The analysis rules whose findings fail analyze and doctor, whatever --fail-on is.',
        list({ type: 'string', pattern: String.raw`^[\w.-]{1,64}$` }),
      ),
      limits: closed(
        Object.fromEntries(Object.keys(ANALYSIS_LIMITS).map((key) => [key, integer(1, ANALYSIS_LIMIT_MAXIMUMS[key])])),
      ),
    }),
  ),
};
const SOURCE_KEYS = new Set(['source', 'sourceProfile', 'sourceProfiles', 'defaultEnv', 'environments']);

const settingReferences = (keys) => Object.fromEntries(keys.map((key) => [key, ref(key)]));

/** `shapes` with the purpose the settings catalogue gives each key; a shape that describes itself keeps its text. */
function withPurpose(shapes, kind, scopes, prefix = '') {
  const purposes = new Map(
    settingsCatalogue(kind)
      .filter((entry) => scopes.includes(entry.scope))
      .map((entry) => [entry.key, entry.doc]),
  );
  return Object.fromEntries(
    Object.entries(shapes).map(([key, shape]) => {
      const description = shape.description ?? purposes.get(prefix + key);
      if (!description) throw new Error(`The setting ${prefix}${key} has no description.`);
      return [key, described(description, shape)];
    }),
  );
}

const purposeOf = ({ doc, contract }) => (contract ? `${doc} See ${contract}.` : doc);
/** One definition for each setting of these scopes, with its purpose from the settings table. */
const settingDefinitions = (keys) =>
  Object.fromEntries(
    keys.map((key) => [key, described(purposeOf(MIRAGE_SETTINGS[key]), nullable(SETTING_SHAPES[key]))]),
  );

const document = (title, description, body, definitions) => ({
  $schema: 'http://json-schema.org/draft-07/schema#',
  title,
  description,
  ...body,
  definitions,
});

/** The schema of paqvilo.config.yml and paqvilo.config.local.yml. */
export function catalogueSchema() {
  const site = withPurpose(SITE_SHAPES, 'catalogue', ['site']);
  const defaults = Object.fromEntries(Object.entries(site).filter(([key]) => !SOURCE_KEYS.has(key)));
  const root = withPurpose(
    {
      defaultSite: text,
      sourceRoot: text,
      worktreeSources,
      portals: choice('selected', 'all'),
      includeCaution: flag,
      sites: map(ref('site')),
      organizations: described(
        'Power Pages sites that share one local organization, with its Mirage settings.',
        map(
          closed({
            portals: described('IDs of the sites that share the organization.', list(text, { minItems: 1 })),
            stateFile: described('State file of the organization.', text),
            // The sites keep their own project files and ports.
            ...settingReferences(catalogueKeys().filter((key) => !['project', 'port'].includes(key))),
          }),
        ),
      ),
      tenants: described(
        'Sites with an organization each, whose users sign in at the authority of one of them.',
        map(
          closed(
            {
              sites: described(
                'IDs of the sites; each keeps its own rows and data packs.',
                list(text, { minItems: 1 }),
              ),
              authority: described('The site that signs the users in; the first one by default.', text),
              tenantId: described(
                'Tenant ID of all organizations; derived from the name of the tenant by default.',
                guid,
              ),
              publicAuthority: exactOrigin,
              users: described('The people of the tenant, known to every organization.', dataverse.properties.users),
              applications: described('The applications of the tenant.', dataverse.properties.applications),
            },
            ['sites'],
          ),
        ),
      ),
      defaults: closed(defaults),
      browser: described(
        'Browser that Lense and mirage dev open.',
        closed(withPurpose(browser.properties, 'catalogue', ['catalogue'], 'browser.')),
      ),
      agent: described(
        'Local agent API of Lense.',
        closed({ enabled: described('Expose the bounded Lense agent API.', flag) }),
      ),
      liveReload: flag,
      panel: flag,
      editor: text,
      sourceMaps: flag,
    },
    'catalogue',
    ['catalogue'],
  );
  return document('Paqvilo catalogue', 'Settings of paqvilo.config.yml and paqvilo.config.local.yml.', closed(root), {
    mirage: nullable(closed(settingReferences(catalogueKeys()))),
    site: closed(site),
    ...settingDefinitions(catalogueKeys()),
  });
}

/** The schema of a Mirage project file and of its `<name>.local.yml`. */
export function projectSchema() {
  const portal = closed({
    id: identifier,
    path: described('Folder of the portal export, relative to the project file.', text),
    source: described('Other name of path.', text),
    sourceDir: described('Other name of path.', text),
    origin: described('HTTPS origin of the live site.', text),
    solutions: described('IDs of the Solutions this portal uses; all of them without it.', list(scalar)),
    reference: described('ID of the reference of this portal.', identifier),
    deploymentProfile: described('Deployment profile of the export.', text),
    deployment_profile: described('Other name of deploymentProfile.', text),
    ...settingReferences(portalKeys()),
  });
  const reference = closed(
    {
      id: identifier,
      origin: described('HTTPS origin of the live site.', text),
      name: scalar,
      environment: scalar,
      default: described('Used by portals that name no reference.', flag),
    },
    ['origin'],
  );
  const solution = closed({
    id: identifier,
    path: described('Folder of the Solution export, relative to the project file.', text),
    source: described('Other name of path.', text),
    root: described('Other name of path.', text),
  });
  const root = withPurpose(
    {
      version: choice(2, 1),
      extends: described(
        'Catalogue whose site gives a standalone project its settings, relative to the project file.',
        text,
      ),
      site: described('Site of the catalogue.', text),
      defaultPortal: text,
      default_portal: described('Other name of defaultPortal.', text),
      portals: list(either(text, portal)),
      solutions: list(either(text, solution)),
      references: list(reference),
      referenceEnvironments: described('Other name of references.', list(reference)),
      presets: SETTING_SHAPES.dataPacks,
      lcid: integer(1),
      watch: flag,
      worktreeSources,
      stateDirectory: text,
      state_directory: described('Other name of stateDirectory.', text),
    },
    'project',
    ['project'],
  );
  return document(
    'Mirage project',
    'Settings of a Mirage project file and of the personal <name>.local.yml beside it.',
    closed({ ...root, ...settingReferences(projectKeys()) }),
    settingDefinitions(
      Object.keys(MIRAGE_SETTINGS).filter((key) => projectKeys().includes(key) || portalKeys().includes(key)),
    ),
  );
}
