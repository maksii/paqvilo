// The administration API of both hosts as data: every /_sim/api path with its methods, query parameters and bodies.
// The request gate (admin-api.mjs), the OpenAPI document (admin-openapi.mjs) and the route table of
// docs/sim-administration.md (scripts/admin-route-docs.mjs) are derived from it, so they cannot disagree.
// In a path, {name} is one segment and {name+} the rest of the path (a name that may contain slashes).

const POWER_PAGES = 'power-pages';
const STANDALONE = 'standalone';
const BOTH = [POWER_PAGES, STANDALONE];
const PORTAL = [POWER_PAGES];

// A query parameter is its name, or { name, type, description }.
const names = (list) => list.split(' ');
const number = (name, description) => ({ name, type: 'integer', description });
const flag = (name, description) => ({ name, type: 'boolean', description });
const text = (name, description) => ({ name, type: 'string', description });

// OData options and FetchXML of a record list, and the options of its paged form.
const RECORD_QUERY = [
  number('page', 'Page of the paged list, from 1; a page past the end answers the last one.'),
  number('pageSize', 'Rows per page of the paged list, 1 to 100 (default 25).'),
  text('search', 'Text the paged list searches in every value.'),
  text('focus', '`id`: answer the page that holds the record whose id is `search`; only together with `search`.'),
  text('partitionid', 'Partition of the row that `focus` finds in an elastic table; only together with `search`.'),
  text('sort', 'Column to sort by, in the paged and in the complete list; not together with an OData option.'),
  text('order', '`asc` (default) or `desc`; only together with `sort`.'),
  ...['$filter', '$select', '$expand', '$orderby', '$top', '$skip', '$count', '$apply'].map((name) =>
    text(name, 'OData query option; not together with an option of the list above.'),
  ),
  text('fetchXml', 'FetchXML query.'),
  text('fetchxml', 'FetchXML query.'),
];
const PARTITION = [text('partitionid', 'Partition of an elastic table row.')];
const AUDIT_QUERY = [
  ...names('kind provider outcome status method correlationId traceId visitorId sessionKey'),
  ...names('contactId path entity table search from to'),
  number('afterSequence', 'Exclusive lower sequence bound.'),
  number('throughSequence', 'Inclusive upper sequence bound.'),
  number('page', 'Page, from 1; a page past the end answers the last one.'),
  number('pageSize', 'Entries per page, 1 to 100 (default 25).'),
];
const TRACE_QUERY = [
  ...names('traceId result kind module operation entity table recordId status host'),
  ...names('actorKind actorId sessionKey visitorId portal auditId search from to'),
  ...names('parentSpanId order sort'),
  number('depth', 'Span depth below the root.'),
  number('minDurationMs', 'Shortest duration.'),
  flag('hasErrors', 'Only traces with (or without) an error.'),
  number('page', 'Page, from 1.'),
  number('pageSize', 'Items per page, 1 to 200.'),
  number('limit', 'Traces of an export.'),
  number('bucketMs', 'Width of a statistics bucket.'),
];
const TRACE_FORMAT = text('format', '`json`, `ndjson`, `otlp` or `appinsights`, where the route offers it.');
const FULL = [
  flag('full', 'Answer the complete state instead of a receipt.'),
  flag('summary', 'Answer the state summary instead of a receipt.'),
];
const PREFLIGHT = [flag('strict', 'Treat warnings as failures.'), 'scenario', 'requires'];

// An operation; writes need the administration token unless `token: false`, and take a JSON object when `body` is set.
// The gate reads the body of any other write to refuse one that is no JSON object, except with `readsBody`: its handler
// reads it itself (an optional `returnUrl`).
const op = (summary, options = {}) => ({ summary, ...options });
const body = (summary, options = {}) => op(summary, { body: true, ...options });
const created = (summary, options = {}) => body(summary, { status: 201, ...options });
const removed = (summary, options = {}) => op(summary, { status: 204, ...options });

const portalValue = (path, what) => [
  [path, PORTAL, { GET: op(`Effective ${what}`), POST: created(`Add a local value`), PATCH: body('Change by name') }],
  [
    `${path}/{name+}`,
    PORTAL,
    {
      GET: op('One value'),
      POST: created('Add a local value with this name'),
      PATCH: body('Override the value'),
      DELETE: op('Reset the local override'),
    },
  ],
];
const collection = (path, what, { patch = 'Change the entry `id` names' } = {}) => [
  [
    path,
    PORTAL,
    {
      GET: op(what),
      POST: created('Add an entry'),
      PATCH: body(patch),
    },
  ],
  [
    `${path}/{id}`,
    PORTAL,
    {
      GET: op('One entry'),
      POST: created('Add an entry with this id'),
      PATCH: body('Change the entry; `$remove` lists the properties to take away'),
      DELETE: op('Remove the entry'),
    },
  ],
];

const portalWrite = ([method, operation]) => [method, method === 'GET' ? operation : { ...operation, hosts: PORTAL }];

const ROUTES = [
  ['/openapi.json', BOTH, { GET: op('This API as an OpenAPI document') }],
  [
    '/status',
    BOTH,
    {
      GET: op('Runtime status, with the administration token (`csrf`)', {
        query: [flag('summary', 'Only the token, runtime kind, source folder and modes.')],
      }),
    },
  ],
  [
    '/state',
    BOTH,
    { GET: op('Runtime state', { query: [flag('summary', 'Counts instead of rows and long lists.')] }) },
  ],
  [
    '/state/export',
    PORTAL,
    { GET: op('The complete state with its file and note bytes as JSON, for `/state/import`') },
  ],
  ['/state/import', PORTAL, { POST: body('Replace the state with an exported one (at most 256 MiB)') }],
  [
    '/config',
    BOTH,
    {
      GET: op('Runtime configuration', { hosts: [STANDALONE] }),
      PATCH: body('Change the runtime configuration', { query: FULL }),
    },
  ],
  ['/simulation', BOTH, { GET: op('Simulation level report') }],
  ['/diagnostics', BOTH, { GET: op('Findings of the runtime and its sources', { query: ['traceId'] }) }],
  [
    '/activity/export',
    BOTH,
    { GET: op('Activity bundle (NDJSON)', { query: [...TRACE_QUERY, TRACE_FORMAT, 'traces'] }) },
  ],
  ['/platform-settings', BOTH, { GET: op('Platform rules'), PATCH: body('Override platform rules') }],
  ['/platform-settings/{key+}', BOTH, { DELETE: op('Reset one platform rule') }],
  ['/preflight', BOTH, { GET: op('Capabilities and preflight report', { query: PREFLIGHT }) }],
  ['/operations', BOTH, { GET: op('Backend operation inventory'), PATCH: body('Override several operations') }],
  [
    '/operations/{key}',
    BOTH,
    { PATCH: body('Override one operation'), DELETE: op('Reset the override of one operation') },
  ],
  ['/model-driven/offline', BOTH, { GET: op('Mobile offline summary of every staff session') }],
  ['/dashboard', BOTH, { GET: op('Health feed') }],
  ['/packs', BOTH, { GET: op('Data pack inventory') }],

  [
    '/records/{table}',
    BOTH,
    {
      GET: op('Rows of a table', { query: RECORD_QUERY, aliases: true }),
      POST: created('Create a row'),
    },
  ],
  [
    '/records/{table}/{id}',
    BOTH,
    {
      GET: op('One row', { query: PARTITION }),
      PATCH: body('Change a row', { query: PARTITION }),
      DELETE: removed('Delete a row', { query: PARTITION }),
    },
  ],

  ['/environment', BOTH, { GET: op('Environment variables and the deployment profile') }],
  ['/environment/profiles', BOTH, { PUT: body('Select the deployment profile') }],
  ['/environment/variables', BOTH, { PATCH: body('Override several environment variables') }],
  [
    '/environment/variables/{schemaName}',
    BOTH,
    { PUT: body('Override one environment variable'), DELETE: op('Reset one environment variable') },
  ],
  ['/environment/reference', PORTAL, { POST: body('Select the reference origin') }],

  [
    '/time',
    BOTH,
    {
      GET: op('The server time, its distance from the real time and the moves of record dates'),
      POST: body('Change the server time or the dates of records: `action` with its members'),
    },
  ],

  ['/dataverse', BOTH, { GET: op('Organization, applications, users and roles', { query: [flag('summary', '')] }) }],
  [
    '/dataverse/certificate',
    BOTH,
    { GET: op('CA certificate of the https listener (PEM)', { type: 'application/x-pem-file' }) },
  ],
  [
    '/dataverse/requests',
    BOTH,
    {
      GET: op('Newest requests of the Dataverse listener with their queries', {
        query: [
          text('since', 'Only requests that ended at or after this time: milliseconds since 1970, or ISO 8601.'),
          text('appId', 'Only requests of this application.'),
        ],
      }),
    },
  ],
  [
    '/dataverse/requests/groups',
    BOTH,
    {
      GET: op('Requests of the last 300 seconds by application and query', {
        query: [text('appId', 'Only requests of this application.')],
      }),
    },
  ],
  [
    '/dataverse/token',
    BOTH,
    { POST: op('Not available: create a secret and use the token endpoint', { status: 501 }) },
  ],
  [
    '/dataverse/session',
    BOTH,
    {
      GET: op('Staff principal of this browser'),
      POST: body('Select a staff principal'),
      DELETE: op('Return to the local administrator'),
    },
  ],
  ['/dataverse/applications', BOTH, { POST: created('Register an application') }],
  [
    '/dataverse/applications/{appId}',
    BOTH,
    { PATCH: body('Change an application'), DELETE: removed('Remove an application') },
  ],
  ['/dataverse/applications/{appId}/secrets', BOTH, { POST: op('Create a client secret', { status: 201 }) }],
  ['/dataverse/applications/{appId}/secrets/{id}', BOTH, { DELETE: removed('Remove a client secret') }],
  ['/dataverse/applications/{appId}/certificates', BOTH, { POST: created('Register a certificate') }],
  ['/dataverse/applications/{appId}/certificates/{thumbprint}', BOTH, { DELETE: removed('Remove a certificate') }],
  [
    '/dataverse/applications/{appId}/federated-credentials',
    BOTH,
    {
      POST: created('Add a federated credential'),
      DELETE: removed('Remove the federated credential the body names', { body: true }),
    },
  ],
  ['/dataverse/users', BOTH, { POST: created('Create a user') }],
  ['/dataverse/users/{id}', BOTH, { PATCH: body('Change a user') }],
  ['/dataverse/managed-identities', BOTH, { POST: created('Add a managed identity') }],
  ['/dataverse/managed-identities/{clientId}', BOTH, { DELETE: removed('Remove a managed identity') }],
  ['/dataverse/workflows/{id}', BOTH, { PATCH: body('Choose how a classic workflow runs') }],
  ['/dataverse/environment', BOTH, { PATCH: body('Change the environment settings') }],

  ['/messages', BOTH, { GET: op('Message queues, or the messages of one', { query: ['entity', number('max', '')] }) }],
  ['/messages/{entity+}', BOTH, { DELETE: op('Purge a queue') }],
  [
    '/outbox',
    BOTH,
    { GET: op('Captured outbound messages', { query: ['correlationId', 'channel', 'since', flag('summary', '')] }) },
  ],
  ['/outbox/{id}', BOTH, { GET: op('One captured message') }],
  [
    '/flow-runs',
    BOTH,
    { GET: op('Flow runs', { query: ['processId', 'status'] }), POST: created('Start a flow (`processId`, `input`)') },
  ],
  ['/flow-runs/{runId}', BOTH, { GET: op('One flow run') }],
  ['/flow-waits', BOTH, { GET: op('Waiting flow runs', { query: ['state'] }) }],
  ['/flow-waits/{waitId}', BOTH, { POST: body('Answer a wait', { status: 202 }) }],
  ['/flow-triggers', BOTH, { GET: op('Hosted flow triggers') }],
  [
    '/flow-triggers/{flowId}',
    BOTH,
    { POST: body('Call an HTTP Request trigger; the flow chooses the answer, waited for up to 120 seconds') },
  ],
  ['/flow-triggers/{flowId}/callback-url', BOTH, { POST: op('Create the callback URL of a trigger') }],
  [
    '/flow-triggers/{flowId}/triggers/{trigger}/paths/invoke',
    BOTH,
    // The signature of the URL or the bearer token of the caller authorises the call; its method and body are the trigger's.
    { '*': op('Callback URL of an HTTP Request trigger: signed, or with a bearer token', { token: false }) },
  ],
  ['/connections', BOTH, { GET: op('Connections that sign in with OAuth') }],
  ['/connections/{id}/authorize', BOTH, { POST: op('Start the sign-in of a connection', { status: 202 }) }],
  ['/connections/{id}/authorization', BOTH, { GET: op('Sign-in state of a connection') }],

  ['/trace', BOTH, { GET: op('Traces', { query: TRACE_QUERY }) }],
  ['/trace/spans', BOTH, { GET: op('Spans', { query: TRACE_QUERY }) }],
  ['/trace/stats', BOTH, { GET: op('Trace statistics', { query: TRACE_QUERY }) }],
  ['/trace/export', BOTH, { GET: op('Trace export', { query: [...TRACE_QUERY, TRACE_FORMAT] }) }],
  ['/trace/settings', BOTH, { GET: op('Trace settings'), PUT: body('Change them') }],
  ['/trace/clear', BOTH, { POST: op('Drop the retained traces') }],
  ['/trace/flush', BOTH, { POST: op('Write pending traces') }],
  ['/trace/span/{spanId}', BOTH, { GET: op('One span') }],
  ['/trace/id/{traceId}', BOTH, { GET: op('The span tree of one trace', { query: [TRACE_FORMAT] }) }],
  ['/trace/{traceId}', BOTH, { GET: op('The span tree of one trace', { query: [TRACE_FORMAT] }) }],

  ['/page-coverage', PORTAL, { GET: op('Pages and web templates answered since the start') }],
  ['/requests', PORTAL, { GET: op('Open portal requests and the last finished ones') }],
  ['/audit', PORTAL, { GET: op('Audit log', { query: AUDIT_QUERY }) }],
  ['/audit/export', PORTAL, { GET: op('Audit log as one JSON document', { query: AUDIT_QUERY }) }],
  ['/audit/clear', PORTAL, { POST: op('Clear the audit log') }],
  [
    '/logs',
    PORTAL,
    {
      GET: op('Runtime log lines', {
        query: [number('since', ''), number('before', ''), number('limit', '1 to 50000'), 'type', 'traceId'],
      }),
    },
  ],
  ['/render-sources', PORTAL, { GET: op('Source files of render steps', { query: ['refs'] }) }],

  ['/session', PORTAL, { GET: op('Session of this browser', { query: ['returnUrl', 'ReturnUrl'] }) }],
  ['/session/identities', PORTAL, { GET: op('Recorded external identities') }],
  ['/session/sign-in', PORTAL, { POST: body('Sign this browser in as a contact') }],
  ['/session/sign-out', PORTAL, { POST: op('Sign this browser out', { readsBody: true }) }],
  ['/session/roles', PORTAL, { POST: body('Override the web roles of this session') }],
  ['/session/portal-ticket', PORTAL, { POST: body('Create a sign-in link for the portal address') }],
  ['/session/preview', PORTAL, { GET: op('Publishing preview state'), POST: body('Switch the publishing preview') }],
  [
    '/personas',
    PORTAL,
    {
      GET: op('Personas', { query: [text('personaGroups', '`all`: include the groups the project hides.')] }),
      POST: created('Create a contact persona'),
    },
  ],
  ['/personas/launch', PORTAL, { POST: body('Open a persona in its context') }],
  ['/personas/select', PORTAL, { POST: body('Select the configured persona') }],
  [
    '/persona-catalog',
    PORTAL,
    {
      PUT: body('Replace the persona catalogue'),
      DELETE: op('Remove the local persona catalogue', { body: true }),
    },
  ],
  ['/persona-runtimes', PORTAL, { GET: op('Running persona contexts') }],
  ['/persona-runtimes/{id+}', PORTAL, { DELETE: op('Stop a persona context') }],
  ['/scenarios', PORTAL, { GET: op('Saved scenarios'), POST: created('Save a scenario') }],
  ['/scenarios/{id}', PORTAL, { PATCH: body('Change a scenario'), DELETE: op('Remove a scenario') }],
  ['/scenarios/{id}/apply', PORTAL, { POST: op('Apply a scenario') }],
  ['/scenes', BOTH, { GET: op('Registered scenes and the latest run of each') }],
  ['/scenes/{id}/start', BOTH, { POST: body('Start a registered scene, optionally checking expectedRunId') }],
  ['/scenes/{id}/stop', BOTH, { POST: body('Stop the selected scene run by runId') }],
  ['/experiments', PORTAL, { GET: op('Configuration presets'), POST: created('Save a configuration preset') }],
  ['/experiments/{id}', PORTAL, { GET: op('One configuration preset'), DELETE: op('Remove a configuration preset') }],
  ['/experiments/{id}/apply', PORTAL, { POST: op('Apply a configuration preset') }],
  ...portalValue('/portal-settings', 'site settings'),
  ...portalValue('/portal-snippets', 'content snippets'),
  ...portalValue('/portal-roles', 'web roles'),
  ...portalValue('/portal-access-rules', 'page access rules'),
  // The standalone host lists its mappings; only the Power Pages host edits them.
  ...collection('/mappings', 'Table mappings').map(([path, , methods]) =>
    path.includes('{')
      ? [path, PORTAL, methods]
      : [path, BOTH, Object.fromEntries(Object.entries(methods).map(portalWrite))],
  ),
  // The standalone host lists its rules and switches several; only the Power Pages host adds, edits and removes one.
  ...collection('/plugins', 'Declarative plug-in rules', {
    patch:
      'Switch several rules (`rules`), undo that (`undo`), or, on a Power Pages runtime, change the rule `id` names',
  }).map(([path, , methods]) => [
    path,
    BOTH,
    Object.fromEntries(
      Object.entries(methods).map((entry) =>
        entry[0] === 'PATCH' && !path.includes('{') ? entry : portalWrite(entry),
      ),
    ),
  ]),
  ...collection('/permissions', 'Table permissions'),
  ...collection('/endpoints', 'Local endpoints'),
  ['/datasets', BOTH, { GET: op('Startup datasets in the state, preset rules and open drift findings') }],
  ['/datasets/{id}/refresh', BOTH, { POST: op('Replace what differs from the current version of a dataset') }],
  ['/pack-rules', BOTH, { GET: op('Preset rules in the state and their drift findings') }],
  ['/pack-rules/refresh', BOTH, { POST: op('Replace the preset rules that differ from the loaded packs') }],
  ...collection('/presets', 'Data presets'),
  [
    '/presets/{id}/apply',
    PORTAL,
    {
      POST: body('Apply a data preset', {
        query: [...FULL, flag('receipt', 'With `summary`: answer the preset revision only.')],
      }),
    },
  ],

  [
    '/page-resources',
    PORTAL,
    { GET: op('Sources of a portal page', { query: ['path', text('view', '`summary` for the short report.')] }) },
  ],
  ['/page-provenance', PORTAL, { GET: op('Provenance of a rendered document', { query: ['proof'] }) }],
  ['/verification-witness', PORTAL, { GET: op('Verification witness of the named tables', { query: ['tables'] }) }],
  ['/reference/enrich', PORTAL, { POST: body('Copy reference rows into the local state') }],
  ['/reference/enrich/validate', PORTAL, { POST: body('Check an enrichment plan without a read') }],
  ['/local-resources', PORTAL, { GET: op('Local files for external URLs, and the external URLs confinement blocked') }],
  ['/assets/capture', PORTAL, { POST: body('Capture platform assets') }],
  ['/assets/capture-shell', PORTAL, { POST: body('Capture the page shell') }],
  ['/assets/capture-stylesheets', PORTAL, { POST: body('Capture observed stylesheets') }],
  ['/assets/capture-snippet-composition', PORTAL, { POST: body('Capture a snippet composition') }],
  ['/live/connect', PORTAL, { POST: body('Connect the live bridge') }],
  ['/live/disconnect', PORTAL, { POST: op('Disconnect the live bridge') }],
  [
    '/reset',
    PORTAL,
    {
      POST: op('Reset the state', {
        query: [...FULL, flag('keepCaptures', 'Keep the captured page shell, stylesheets and snippet compositions.')],
      }),
    },
  ],
  ['/reload', PORTAL, { POST: op('Reload the sources', { query: FULL }) }],
  ['/shutdown', BOTH, { POST: op('Stop the runtime', { status: 202 }) }],
];
// Mounted only when the runtime enables local accounts.
const LOCAL_ACCOUNTS = [
  '/local-accounts/messages',
  PORTAL,
  { GET: op('Mailbox of the local accounts (administration address and token only)', { token: true }) },
];

const PARAMETER = /\{(\w+)(\+?)\}/g;
const pathPattern = (path) =>
  new RegExp(`^${path.replace(PARAMETER, (_, name, rest) => (rest ? '(?:.+)' : '(?:[^/]+)'))}$`);
const own = (path, hosts, methods) =>
  Object.freeze({
    path,
    hosts,
    methods: Object.freeze(methods),
    pattern: path.includes('{') ? pathPattern(path) : null,
    parameters: [...path.matchAll(PARAMETER)].map(([, name]) => name),
  });

const ADMIN_ROUTES = Object.freeze([...ROUTES, LOCAL_ACCOUNTS].map((entry) => own(...entry)));

/** The routes one host serves, each with that host's methods; every route of both hosts when `host` is null. */
export function hostRoutes(host, { localAccounts = false } = {}) {
  return ADMIN_ROUTES.filter(
    (route) => (host === null || route.hosts.includes(host)) && (localAccounts || route.path !== LOCAL_ACCOUNTS[0]),
  ).map((route) => ({
    ...route,
    methods: Object.fromEntries(
      Object.entries(route.methods).filter(
        ([, operation]) => host === null || (operation.hosts?.includes(host) ?? true),
      ),
    ),
  }));
}

/** The route of a path below /_sim/api: an exact path wins over one with parameters. One trailing slash is ignored. */
export function matchRoute(routes, pathname) {
  const path = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  return routes.find((route) => route.path === path) ?? routes.find((route) => route.pattern?.test(path)) ?? null;
}

/** The Allow header of a route: HEAD goes with every GET. */
export const allowedMethods = (route) =>
  Object.keys(route.methods)
    .flatMap((method) => (method === 'GET' ? ['GET', 'HEAD'] : [method]))
    .join(', ');

/** Whether an operation needs the administration token: every write, unless it says otherwise. */
export const needsToken = (method, operation) => operation.token ?? method !== 'GET';
/** The names a client may send in the query of `GET <path>` (a path of the registry); an OData alias (`@name`) is not listed. */
export const queryNames = (path) =>
  queryParameters(ADMIN_ROUTES.find((route) => route.path === path).methods.GET).map(({ name }) => name);
/** The query parameters of an operation as { name, type, description }. */
export const queryParameters = (operation) =>
  (operation.query ?? []).map((entry) =>
    typeof entry === 'string' ? { name: entry, type: 'string', description: '' } : entry,
  );
