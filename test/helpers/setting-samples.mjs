// @test-kind contract: invented values for every setting, which together use every closed mapping of the JSON Schemas once with
// all of its keys. test/config-schemas.test.mjs compares the schema with the parser at each of them.
import { BROWSER_DEFAULTS } from '../../lense/browser-settings.mjs';
import { ANALYSIS_LIMITS } from '../../lense/analysis/limits.mjs';
import { PLATFORM_SETTINGS } from '../../mirage/lib/platform-setting-definitions.mjs';

const GUID = '11111111-1111-4111-8111-111111111111';
const HASH = 'a'.repeat(64);
const every = (names, value) => Object.fromEntries(names.map((name) => [name, value]));
const rewrites = [{ from: 'https://relay.example.test/', to: 'http://127.0.0.1:8181/' }];
const retry = { maxAttempts: 2, backoffMs: [10], deadLetter: true };
const receive = { maxDeliveryCount: 5, lockDurationMs: 5000, deadLetterOnExpiration: true, requiresSession: true };

const companionServices = [
  {
    name: 'worker',
    command: ['node', 'worker.mjs'],
    cwd: 'services/worker',
    env: { SAMPLE_MODE: 'local' },
    passEnv: ['SAMPLE_REGION'],
    plainEnv: ['SAMPLE_MODE', 'SAMPLE_REGION'],
    captureStderr: true,
    browserAccess: true,
    stdin: 'ignore',
    outbound: 'loopback-only',
    logFile: 'worker.log',
    timeoutMs: 5000,
    port: 0,
    readinessPath: '/ready',
    rewriteFrom: ['https://worker.example.test/'],
    pluginOutbound: { rewrites: [{ from: 'https://relay.example.test/', to: '${origin}/api/' }] },
    entraAuthority: 'local',
    clientId: 'sample-app',
    managedIdentity: GUID,
    serviceClient: true,
    admin: false,
    operations: {},
    operationGroups: ['quiet'],
    pluginRules: { 'sample-rule': false },
    environmentVariables: { x_Url: '${origin}' },
    builds: ['orders'],
  },
  { name: 'fixed', command: ['node', 'fixed.mjs'], readinessUrl: 'http://127.0.0.1:41234/ready', logFile: true },
];

const observed = {
  evidence: 'Invented capture',
  loginPath: '/SignIn',
  portalApplicationUser: 'Portal application',
  portalApplicationUserId: GUID,
  headers: every(['page', 'webFile', 'webApi', 'webApiValue'], { 'X-Sample': 'one' }),
  azureAdAuthority: `https://login.windows.net/${GUID}/`,
  codeComponents: { [GUID]: 'x_Sample.Control' },
  canvasDisplay: {
    Sample: {
      designWidth: 1366,
      designHeight: 768,
      scaleToFit: true,
      lockAspectRatio: true,
      lockOrientation: false,
      orientation: 'Landscape',
    },
  },
  sdkMessages: {
    [GUID]: { name: 'Create', evidence: 'Invented', availability: 0, filterAvailability: { account: 2 } },
  },
  businessLogicOwnership: { [GUID]: { kind: 'custom', evidence: 'Invented' } },
  pluginSources: { 'Sample.Plugin': { path: 'plugins/Sample.cs', evidence: 'Invented', root: '../plugins' } },
  formSubmissionErrorMessage: 'The form was refused.',
  fetchPreOperationSerialization: { account: 'compact' },
  webApiGlobalMetadataVersion: '12345',
  webApiWildcard: 'exempt',
  webApiWildcardExpiresAt: '2027-01-01T00:00:00Z',
  tablePermissionGrantOrder: { normalizedGraphHash: HASH, tables: { account: [[GUID]] } },
  odataPermissionGrantOrder: { normalizedGraphHash: HASH, tables: { account: [[GUID]] } },
  webApiTwoDigitYearMax: 2049,
  recordFilterDelaySeconds: 300,
  enhancedReadGrants: [{ webRoleId: GUID, privilege: 'prvReadAccount', state: 'granted' }],
  webApiFetchXmlTransport: {
    encoding: 'double-rfc3986',
    maxHeaderXmlBytes: 1000,
    maxUrlXmlBytes: 2000,
    maxConstructedXmlBytes: 3000,
  },
  webApiReadCache: { seconds: 200, externalUpdates: 'stale' },
  webApiSelfNnPermissionErrors: { x_account_account: 'native-classic' },
  serverLogicTimeout: { seconds: 30, flowPayloadBytes: 1000 },
  serverLogicParentODataError: ['x_order'],
  serverLogicCollectionActionErrors: ['x_order'],
  dataverseAttributeErrorContexts: { account: { organizationIndex: 0, metadataId: GUID } },
  strictTransportSecurity: 'max-age=31536000; includeSubDomains',
  ipRestrictions: { allowed: ['203.0.113.7/32', { ipAddress: '203.0.113.8' }], withheld: 0 },
  firewall: {
    mode: 'Prevention',
    customRules: [
      {
        name: 'SampleRule',
        priority: 10,
        enabledState: 'Enabled',
        action: 'Block',
        ruleType: 'RateLimitRule',
        rateLimitThreshold: 100,
        rateLimitDurationInMinutes: 1,
        matchConditions: [
          {
            matchVariable: 'RequestHeader',
            operator: 'Contains',
            negateCondition: false,
            selector: 'User-Agent',
            transforms: ['Lowercase'],
            values: ['sample'],
            matchValue: ['sample'],
            valueCount: 1,
          },
        ],
      },
    ],
    addressFacts: [{ socketAddr: '127.0.0.1', socketCountry: 'GB', remoteAddr: '192.0.2.4', remoteCountry: 'US' }],
  },
  siteVisibility: 'public',
  corsPages: ['/sample-layout/'],
  portalQueryTimeZone: 'runtime',
  portalId: GUID,
};

const dataverse = {
  enabled: true,
  port: 0,
  tls: true,
  tlsPort: 0,
  tenantId: GUID,
  organizationId: GUID,
  uniqueName: 'orgsample',
  friendlyName: 'Sample',
  organizationUniqueName: 'sample',
  environmentId: 'Default-sample',
  datacenterId: GUID,
  geo: 'EMEA',
  clusterCategory: 'prod',
  version: '9.2.25041.00000',
  applications: [
    {
      appId: GUID,
      displayName: 'Sample client',
      secretEnvironmentVariable: 'SAMPLE_CLIENT_SECRET',
      roles: ['System Administrator'],
      publicClient: true,
      redirectUris: ['http://localhost:3000/'],
      spaRedirectUris: ['http://localhost:3000/'],
      allowedGrants: ['client_credentials', 'urn:ietf:params:oauth:grant-type:device_code'],
      federatedCredentials: [
        { issuer: 'https://issuer.example.test/', subject: 'sample', audiences: ['api://AzureADTokenExchange'] },
      ],
    },
  ],
  users: [{ domainname: 'maker@example.test', fullname: 'Maker', objectId: GUID, roles: ['System Customizer'] }],
  serviceProtection: {
    requestsPer300s: 10,
    executionMsPer300s: 1000,
    executionTimeMsPer300s: 1000,
    concurrentRequests: 5,
  },
  faults: [
    {
      table: 'x_sample',
      operation: 'create',
      method: 'POST',
      path: '/api/data/',
      share: 0.5,
      seed: 7,
      delayMs: [10, 20],
      answer: 503,
      retryAfter: 5,
      times: 3,
    },
  ],
  managedIdentity: { mode: 'appservice', resourceAliases: ['https://alias.example.test'] },
  managedIdentities: [
    {
      clientId: GUID,
      principalId: GUID,
      resourceId: `/subscriptions/${GUID}/resourceGroups/sample/providers/Microsoft.ManagedIdentity/userAssignedIdentities/sample`,
      displayName: 'Sample identity',
      roles: ['Basic User'],
    },
  ],
  federatedIssuers: [{ issuer: 'https://issuer.example.test/', jwks: { keys: [{ kty: 'RSA' }] } }],
  publicOrigins: ['https://org.example.test'],
  publicAuthority: 'https://login.example.test',
  authorityFor: { organizations: ['https://other.example.test'], keysFile: './keys.json' },
  auditing: true,
  duplicateDetection: false,
  pluginTimeoutSeconds: 120,
  asyncStartDelayMs: 1000,
  readCache: true,
  readWorkers: 2,
  currencyCode: 'EUR',
  currencySymbol: '€',
  localeId: 1033,
  languagePacks: [1036],
  tds: { enabled: true, port: 0 },
  gitRemoteDirectory: './remote',
  maxUploadSessions: 32,
  maxUploadBytes: 1024,
  graphUsers: true,
};

const connections = {
  x_api: {
    connector: 'shared_sample',
    provider: 'http',
    principal: { pack: 'sample', identity: 'service' },
    evidence: 'Invented',
    settings: {
      rewrites: { 'https://api.example.test/': 'http://localhost:7071/' },
      auth: every(['apiKey', 'username', 'password', 'token', 'clientId', 'clientSecret'], 'env:SAMPLE_VALUE'),
      parameters: { region: 'north' },
    },
  },
  x_dataverse: { provider: 'dataverse', principal: { objectId: GUID } },
  x_pack: { provider: 'pack:sample', principal: 'service' },
};

const providers = {
  storage: {
    local: { kind: 'local-disk', root: 'blobs' },
    emulator: {
      kind: 'azurite',
      connectionString: 'env:SAMPLE_CONNECTION',
      container: 'attachments',
      start: 'external',
      timeoutMs: 1000,
    },
    custom: {
      kind: 'pack:sample/store',
      connectionString: 'env:SAMPLE_CONNECTION',
      container: 'attachments',
      options: { region: 'north' },
    },
  },
  routes: {
    ...every(['dataverseFiles', 'annotations', 'sharepointDocuments'], 'local'),
    portalWebFiles: 'export',
    portalCloudAttachments: 'emulator',
  },
  messaging: {
    endpoints: { orders: 'local/orders' },
    local: {
      kind: 'local-queue',
      retry,
      lockDurationMs: 5000,
      queues: { orders: { ...receive, duplicateDetection: true }, plain: null },
      topics: {
        events: {
          duplicateDetection: true,
          subscriptions: {
            audit: {
              ...receive,
              filters: [
                {
                  ...every(
                    [
                      'to',
                      'label',
                      'correlationId',
                      'messageId',
                      'replyTo',
                      'contentType',
                      'sessionId',
                      'replyToSessionId',
                    ],
                    'sample',
                  ),
                  properties: { region: 'north' },
                },
              ],
            },
          },
        },
      },
    },
    bus: { kind: 'servicebus-emulator', connectionString: 'env:SAMPLE_BUS', amqpPort: 5672 },
    custom: { kind: 'pack:sample/bus', retry, connectionString: 'env:SAMPLE_BUS' },
  },
  outbox: { kind: 'local', retention: 100 },
  azureEndpoints: {
    key: 'generated',
    storage: { account: 'samplefiles', provider: 'local', blobPort: 0, queuePort: 0, tablePort: 0 },
    serviceBus: { port: 0 },
  },
};

// An integer setting takes its smallest value.
const PLATFORM_VALUES = { boolean: true, string: 'sample' };
const cloudFlow = `cloud-flow:${GUID}`;

/** Values of every row of MIRAGE_SETTINGS that its parser accepts. */
export const SETTING_SAMPLES = {
  project: ['./site.project.yml'],
  solutionRoots: [['core'], [{ sourceRoot: '../solutions/core' }], []],
  solutionOrder: ['derived', 'explicit'],
  dataPacks: [['./pack.mjs', { id: 'sample', module: './pack.mjs' }]],
  connectorScripts: [[{ connector: 'x_api', sha256: HASH }]],
  port: [0, 8787],
  stateFile: ['.paqvilo/state.json'],
  browser: [
    {
      channel: 'chrome',
      headless: true,
      profileDir: 'profiles',
      profile: 'sample',
      userDataDir: 'data',
      profileDirectory: 'Default',
      cdpUrl: 'msedge',
      debugPort: 9333,
      bypassCSP: true,
    },
    { cdpUrl: 'http://127.0.0.1:9333' },
  ],
  startupTimeout: [120_000],
  preStart: [
    [
      ['node', 'build.mjs'],
      {
        command: ['node', 'build.mjs'],
        inputs: ['src', '!src/**/*.md', { sourceRoot: 'plugins/**/*.cs' }, { sourceRoot: '!plugins/obj' }],
        outputs: ['dist'],
        passEnv: ['FEED_TOKEN', 'BUILD_MODE'],
        plainEnv: ['BUILD_MODE'],
      },
    ],
  ],
  nodeHeapMb: [4096],
  dotnetBuilds: [
    {
      orders: {
        project: 'Contoso.Orders.Functions/Contoso.Orders.Functions.csproj',
        root: { sourceRoot: '../services', variable: 'CONTOSO_SERVICES' },
        configuration: 'Debug',
        framework: 'net10.0',
        output: 'build/orders',
        inputs: ['schemas/**/*.json'],
      },
      stock: { project: 'Contoso.Stock.slnx', root: { variable: 'CONTOSO_SERVICES' } },
      prices: { project: 'Contoso.Prices.csproj', root: './services' },
    },
  ],
  companionServices: [companionServices],
  profiles: [
    {
      base: { preset: 'core' },
      review: {
        extends: 'base',
        preset: 'core',
        datasets: [
          'common',
          {
            id: 'review',
            pack: 'sample',
            profile: 'reviewers',
            seed: 42,
            counts: { items: 2 },
            patchRows: true,
            groupMetadata: 'slice',
            additivePermissions: true,
          },
          { id: 'trial', pack: 'sample', temporary: true },
        ],
        defaultPersona: 'reviewer',
        startPath: '/review/',
        personaGroups: ['reviewers'],
        deploymentProfile: 'dev',
        environmentVariables: { x_Url: 'local' },
        operations: {},
        operationGroups: ['quiet'],
        pluginRules: { 'sample-rule': true },
        dataverse: { enabled: true, port: 0 },
        providers: { azureEndpoints: true },
        companionServices: [],
        startupTimeout: 5000,
        preStart: [],
        nodeHeapMb: 1024,
      },
    },
  ],
  operations: [
    {
      [cloudFlow]: {
        mode: 'exported',
        activation: 'local-enabled',
        status: 200,
        body: { sample: true },
        steps: { Compose: { mode: 'mock', status: 'Succeeded', outputs: {} } },
      },
      [`plugin-step:${GUID}`]: {
        mode: 'clr',
        status: 200,
        body: {},
        cases: [
          {
            when: 'x_kind eq 3',
            targetHas: ['x_kind'],
            targetLacks: ['x_note'],
            message: 'Create',
            stage: 20,
            mode: 'mock',
            status: 200,
            body: {},
          },
        ],
      },
      'server-logic:sample': { mode: 'exported', status: 200, body: {} },
    },
  ],
  operationGroups: [{ quiet: { operations: {}, pluginRules: { 'sample-rule': false } } }],
  preset: ['sample'],
  presetMode: ['always', 'bootstrap'],
  presetConfiguration: ['data-only', 'apply'],
  confinePortalPages: [true, false],
  externalAssets: [true, false],
  externalFrameOrigins: [['https://frames.example.test']],
  localResources: [
    [
      { url: 'https://cdn.example.test/library.js', file: './local/library.js', contentType: 'text/javascript' },
      { standIn: 'telemetry' },
    ],
  ],
  observed: [
    observed,
    {
      loginPath: '/SignIn',
      siteVisibility: 'public',
      ipRestrictions: ['203.0.113.7/32'],
      evidence: { loginPath: 'Invented', siteVisibility: 'Invented', ipRestrictions: 'Invented' },
    },
    // Every setting again as the values of a deployment profile, with one that removes a value of the site.
    {
      loginPath: '/SignIn',
      profiles: {
        dev: { ...observed, loginPath: '/Account/Login' },
        test: { loginPath: null, headers: { page: { 'x-site': null }, webFile: {}, webApi: {}, webApiValue: {} } },
      },
    },
  ],
  corrections: [
    'corrections/site.yml',
    ['corrections/site.yml', 'corrections/own.local.yml'],
    { replace: 'corrections/own.local.yml' },
  ],
  acceptedFindings: ['accepted-findings.yml', ['accepted-findings.yml', 'own.local.yml']],
  plainValues: [['Orders/Region', 'x_Region'], []],
  hostedData: [
    {
      switches: {
        file: 'data/switches.json',
        atStart: false,
        tables: {
          x_featureswitch: {
            columns: ['x_name', 'x_key', 'x_region'],
            reviewedColumns: ['x_key'],
            plainColumns: ['x_region'],
            filter: 'statecode eq 0',
            limit: 20,
          },
          contact: { columns: ['fullname'], personalData: true },
        },
        records: { contentsnippet: ['Orders/Title', 'Orders/Hint*'] },
      },
      texts: { records: { sitemarker: ['Home'], sitesetting: ['Orders/*'], webtemplate: ['*'] } },
    },
  ],
  dataModel: ['standard', 'enhanced'],
  authorizationModel: ['standard', 'enhanced'],
  bootstrapVersion: [3, 5],
  compat: [
    every(
      [
        'footerSpacing',
        'dateFormat',
        'dateTimePicker',
        'jqueryReadyBeforeLoad',
        'bootstrapPlugins',
        'jqueryUiDialog',
        'jqueryUiWidgets',
        'blockUi',
        'entityGrid',
        'platformApp',
        'webForms',
      ],
      true,
    ),
  ],
  head: [{ stylesheets: ['./local/sample.css'], scripts: ['./local/sample.js'] }],
  render: [{ timeLimitMs: 60_000 }],
  trace: [{ level: 'summary', traces: 500, spansPerTrace: 2000, payloadBytes: 16_384, persist: false }],
  logs: [{ retain: 10 }],
  time: [
    {
      server: { at: '2026-12-31T22:00:00Z', frozen: true },
      zone: 'Europe/Berlin',
      tokens: 'real',
      pages: 'server',
      asOf: { date: '2026-11-30', apply: 'seed' },
      exclude: ['birthdate', 'x_task.x_signedon'],
      situation: 'outage',
      situations: {
        outage: {
          server: { at: '+1d', frozen: false },
          records: [
            { tables: ['x_task'], ids: [GUID], columns: ['x_duedate'], shift: '+3d' },
            { tables: ['x_task'], newest: { column: 'createdon', ago: '10m' }, history: false },
            {
              tables: ['x_task'],
              filter: 'statecode eq 0',
              at: { column: 'x_duedate', ago: '1d', keep: true },
              exclude: ['createdon'],
            },
            { tables: ['x_task'], newest: { column: 'createdon', at: 'today' }, history: ['annotation'] },
            { tables: ['x_task'], at: { column: 'x_duedate', at: '-1d' } },
            { tables: ['x_task'], spread: { from: '-2d', to: 'now', column: 'x_duedate' } },
            { tables: ['x_task'], spread: { last: '24h', mode: 'even', seed: 'demo' } },
          ],
        },
      },
    },
  ],
  sourceMaps: [true],
  personaContexts: [{ maxInstances: 2 }],
  identityProvider: [
    {
      newUser: 'auto',
      presentation: 'dialog',
      title: 'Choose',
      description: 'Choose an operator',
      accentColor: '#315bd5',
      head: { stylesheets: ['./local/sample.css'], scripts: ['./local/sample.js'] },
      privateSiteContactIds: ['sample'],
      localAccounts: true,
      pairedBrowserTokens: true,
    },
  ],
  deploymentProfiles: [
    {
      default: 'dev',
      required: ['pages'],
      differs: { replace: ['shop_*Url', { key: 'shop_DebugUser', orMissing: true }] },
      enabled: { pages: true, environmentVariables: true, connectionReferences: false },
      profiles: {
        dev: {
          pages: 'dev.yml',
          environmentVariables: { source: 'dev.json' },
          connectionReferences: [{ sourceRoot: 'settings/dev.json' }],
          expectedBranch: { portal: ['main', 'release/*'], '*': 'main' },
        },
      },
    },
    { differs: ['shop_*Url', { key: 'shop_DebugUser', orMissing: true }] },
  ],
  platform: [
    {
      ...Object.fromEntries(PLATFORM_SETTINGS.map(({ key, type, min }) => [key, PLATFORM_VALUES[type] ?? min])),
      evidence: 'Invented',
    },
  ],
  pluginOutbound: [{ allow: 'loopback', mode: 'loopback', rewrites, entraAuthority: 'local' }],
  publicOrigins: [['https://portal.example.test', 'https://www.example.test:8443'], []],
  webhookOrigins: [['http://backend:8080', 'https://worker.contoso.test'], []],
  uploadedAssemblies: ['clr', 'placeholder'],
  pluginAssemblyBuilds: ['./build'],
  pluginAssemblySources: [
    './plugins',
    ['./plugins', { sourceRoot: '../shared' }],
    { folders: ['./plugins'], exclude: { sourceRoot: '../shared/samples' }, compare: 'content' },
  ],
  pluginSandboxAssemblies: ['./sandbox'],
  dataverse: [
    true,
    false,
    dataverse,
    {
      tenantId: GUID,
      trustedAuthority: {
        issuers: ['http://127.0.0.1:8790', 'https://login.example.test'],
        keysUrl: 'http://127.0.0.1:8790/keys',
      },
    },
  ],
  runtime: [{ kind: 'model-driven', defaultApp: GUID }, { kind: 'power-pages' }, { kind: 'dataverse-api' }],
  simulation: [{ level: 'dry-run' }],
  modelDriven: [
    {
      enabled: true,
      trustedExtensions: true,
      clientSources: ['./client'],
      targets: [{ reference: 'dev', startPath: '/main.aspx', resourceMap: './map.json', caution: true }],
    },
  ],
  environmentVariables: [{ x_Url: 'local', x_Count: 1, x_Enabled: true }],
  implicitGrant: [{ signingKeys: [{ privateKeyFile: '../keys/sample.pem', thumbprint: 'A'.repeat(40) }] }],
  connections: [connections],
  secrets: [
    {
      'sample-vault/api-key': {
        source: 'environment',
        variable: 'SAMPLE_KEY',
        versions: { current: 'v1' },
        expiresOn: '2027-01-01',
        allow: [GUID],
        disabled: false,
        description: 'Invented',
      },
      'sample-vault/blob': { source: 'protected', protectedValue: 'AQAA' },
    },
  ],
  localServices: [
    {
      functions: {
        kind: 'http',
        baseUrl: 'http://localhost:7071',
        probe: '/status',
        required: false,
        description: 'Invented',
        browserAccess: true,
      },
      files: {
        kind: 'azure-storage',
        blob: 'http://127.0.0.1:10000/sample',
        probe: '/status',
        required: false,
        description: 'Invented',
      },
      bus: {
        kind: 'service-bus',
        connectionStringVariable: 'SAMPLE_BUS',
        required: false,
        description: 'Invented',
      },
    },
  ],
  providers: [providers, { azureEndpoints: true }],
  canvas: [{ enabled: true, sources: ['./canvas'], codeComponents: true }],
  pcf: [
    {
      sources: [
        { path: './control', publisherPrefix: 'cts' },
        { path: './control', solution: './solution' },
      ],
      maxResourceBytes: 1024,
      platformLibraries: ['./platform/React@16.14.0.js'],
      liquidDatasetBinding: 'none',
    },
  ],
  codeApps: [
    [
      {
        name: 'alpha',
        dir: 'apps/alpha',
        localAppUrl: 'http://127.0.0.1:5199/',
        config: 'power.config.json',
        devServer: { command: ['node', 'dev.mjs'], cwd: 'web', env: { SAMPLE_MODE: 'local' }, timeoutMs: 5000 },
      },
    ],
  ],
};

const checkout = { repo: '../portal', worktree: 'stage', branch: 'stage' };
const siteOptions = {
  startPath: '/',
  webFiles: { enabled: true, exclude: ['*.map'] },
  inline: { enabled: true, kinds: ['page-js'], minSimilarity: 0.5, injectMissingPageBlocks: true },
  markup: { enabled: true, kinds: ['web-template'], baseline: 'HEAD' },
  scope: 'all',
  routes: [
    { url: '/a.js', file: 'a.js' },
    { url: '/b/', dir: 'b' },
    { url: '/c/', passthrough: true },
  ],
  mirage: { port: 8787 },
  analysis: { limits: { ...ANALYSIS_LIMITS }, failOnRules: ['DV-ENV-001'] },
};
const catalogue = {
  defaultSite: 'web',
  sourceRoot: '../portal',
  portals: 'selected',
  includeCaution: false,
  worktreeSources: 'main-checkout',
  defaults: siteOptions,
  browser: { ...BROWSER_DEFAULTS },
  agent: { enabled: false },
  liveReload: true,
  panel: true,
  editor: 'code',
  sourceMaps: true,
  sites: {
    web: {
      ...siteOptions,
      source: 'export',
      sourceProfile: 'stage',
      sourceProfiles: { stage: { portal: checkout, solutions: checkout, plugins: checkout } },
      defaultEnv: 'dev',
      environments: {
        dev: {
          url: 'https://web.example.test',
          baseline: 'HEAD',
          scope: 'all',
          startPath: '/',
          caution: true,
          deploymentProfile: 'dev',
          sourceProfile: 'stage',
          expectedBranch: ['main', 'release/*'],
        },
      },
    },
  },
};

/** Complete catalogues, as validateCatalogue reads them. A site of an organization keeps few settings of its own. */
export const CATALOGUE_SAMPLES = [
  catalogue,
  {
    ...catalogue,
    defaults: {},
    sites: { web: { source: 'export' } },
    organizations: { shared: { portals: ['web'], stateFile: '.paqvilo/shared/state.json', solutionRoots: ['core'] } },
  },
  {
    ...catalogue,
    defaults: {},
    sites: { sales: { mirage: {} }, service: { mirage: {} } },
    tenants: {
      contoso: {
        sites: ['sales', 'service'],
        authority: 'service',
        tenantId: GUID,
        publicAuthority: 'https://login.example.test',
        users: dataverse.users,
        applications: dataverse.applications,
      },
    },
  },
];
