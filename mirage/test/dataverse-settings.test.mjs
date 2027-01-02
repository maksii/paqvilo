// @test-kind contract: Paqvilo simulator Dataverse settings: defaults, normalization and refusals
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GRANT_TYPES,
  dataverseNameFindings,
  readWorkerFindings,
  dataverseSettings,
  dataverseStatus,
  grantAllowed,
} from '../lib/dataverse-settings.mjs';
import { uuidV5 } from '../lib/dataverse-security.mjs';
const APP = '22222222-2222-2222-2222-222222222222';
const USER_OBJECT = '33333333-3333-3333-3333-333333333333';

test('enabled project settings normalize idempotently across JSON and runtime boundaries', () => {
  const cases = [
    true,
    { enabled: true, tls: false, tds: { enabled: false } },
    { enabled: false },
    {
      enabled: true,
      applications: [{ appId: APP, displayName: 'No configured secret' }],
      managedIdentities: [{ clientId: USER_OBJECT, displayName: 'Default principal' }],
      serviceProtection: {},
    },
    { enabled: true, serviceProtection: { executionTimeMsPer300s: 7000 } },
    {
      enabled: true,
      port: 12345,
      tls: true,
      tlsPort: 12346,
      tenantId: APP.toUpperCase(),
      organizationId: USER_OBJECT.toUpperCase(),
      uniqueName: 'configured',
      friendlyName: 'Configured organization',
      version: '9.2.1.2',
      gitRemoteDirectory: 'C:/invented/git',
      applications: [
        {
          appId: APP,
          displayName: 'Configured application',
          secretEnvironmentVariable: 'INVENTED_CLIENT_SECRET',
          roles: ['System Administrator'],
          publicClient: true,
          redirectUris: ['http://127.0.0.1/callback'],
          allowedGrants: ['device_code', 'client_credentials'],
          federatedCredentials: [{ issuer: 'https://issuer.example.test', subject: 'invented-subject' }],
        },
      ],
      users: [{ domainname: 'staff@example.test', fullname: 'Staff' }],
      managedIdentities: [{ clientId: APP, principalId: USER_OBJECT, displayName: 'Configured identity', roles: [] }],
      federatedIssuers: [
        {
          issuer: 'https://issuer.example.test',
          jwks: { keys: [{ kty: 'RSA', kid: 'invented', n: 'AQAB', e: 'AQAB' }] },
        },
      ],
      serviceProtection: { requestsPer300s: 100, concurrentRequests: 3 },
      auditing: true,
      duplicateDetection: false,
      pluginTimeoutSeconds: 15,
      currencyCode: 'EUR',
      currencySymbol: '€',
      localeId: 1036,
      tds: { enabled: false, port: 15432 },
    },
  ];
  for (const raw of cases) {
    const normalized = dataverseSettings(raw),
      original = structuredClone(normalized);
    assert.deepEqual(dataverseSettings(normalized), normalized);
    assert.deepEqual(dataverseSettings(JSON.parse(JSON.stringify(normalized))), normalized);
    assert.deepEqual(normalized, original, 'A later normalization must not mutate the previous settings.');
  }
});

test('nullable optional defaults do not weaken required values or invalid-type validation', () => {
  const nullable = dataverseSettings({
    gitRemoteDirectory: null,
    applications: [{ appId: APP, displayName: 'Optional secret', secretEnvironmentVariable: null }],
    serviceProtection: { requestsPer300s: null, executionMsPer300s: null, concurrentRequests: null },
  });
  assert.equal(nullable.gitRemoteDirectory, null);
  assert.equal(nullable.applications[0].secretEnvironmentVariable, null);
  assert.deepEqual(nullable.serviceProtection, {
    requestsPer300s: null,
    executionMsPer300s: null,
    concurrentRequests: null,
  });
  for (const [raw, message] of [
    [{ gitRemoteDirectory: '' }, /dataverse\.gitRemoteDirectory must be non-empty text$/],
    [{ gitRemoteDirectory: false }, /dataverse\.gitRemoteDirectory must be non-empty text$/],
    [{ friendlyName: null }, /dataverse\.friendlyName must be non-empty text$/],
    [{ localeId: null }, /dataverse\.localeId must be an integer from 1 to 65535$/],
    [
      { applications: [{ appId: null, displayName: 'Missing app ID' }] },
      /dataverse\.applications\[0\]\.appId is required$/,
    ],
    [
      { managedIdentities: [{ clientId: null, displayName: 'Missing client ID' }] },
      /dataverse\.managedIdentities\[0\]\.clientId is required$/,
    ],
    [{ applications: [{ appId: APP, displayName: null }] }, /dataverse\.applications\[0\]\.displayName is required$/],
    [
      { applications: [{ appId: APP, displayName: 'Invalid', secretEnvironmentVariable: 12 }] },
      /dataverse\.applications\[0\]\.secretEnvironmentVariable must be non-empty text$/,
    ],
    [
      { serviceProtection: { concurrentRequests: '' } },
      /dataverse\.serviceProtection\.concurrentRequests must be an integer from 1/,
    ],
  ])
    assert.throws(() => dataverseSettings(raw), message, JSON.stringify(raw));
});

test('absent and false disable the simulator; true enables defaults', () => {
  assert.deepEqual(dataverseSettings(undefined), { enabled: false });
  assert.deepEqual(dataverseSettings(false), { enabled: false });
  assert.deepEqual(dataverseSettings(true), {
    enabled: true,
    port: 0,
    tls: false,
    tlsPort: 0,
    tenantId: null,
    organizationId: null,
    uniqueName: 'orgsim',
    friendlyName: 'Simulated environment',
    organizationUniqueName: null,
    environmentId: null,
    datacenterId: null,
    geo: null,
    clusterCategory: null,
    version: '9.2.25041.00000',
    applications: [],
    users: [],
    serviceProtection: null,
    managedIdentities: [],
    federatedIssuers: [],
    auditing: false,
    duplicateDetection: true,
    pluginTimeoutSeconds: 120,
    // The native floor of the asynchronous start latency (dataverse-settings.mjs ASYNC_START_DELAY_MS).
    asyncStartDelayMs: 1000,
    readCache: false,
    readWorkers: 0,
    requestLogSize: 5000,
    currencyCode: 'USD',
    currencySymbol: '$',
    localeId: 1033,
    tds: { enabled: true, port: 0 },
    gitRemoteDirectory: null,
  });
  assert.deepEqual(dataverseSettings({}), dataverseSettings(true));
});

test('normalizes GUIDs to lowercase and fills application and user defaults', () => {
  const settings = dataverseSettings({
    tenantId: 'AAAAAAAA-1111-2222-3333-BBBBBBBBBBBB',
    applications: [
      {
        appId: APP.toUpperCase(),
        displayName: 'Integration client',
        secretEnvironmentVariable: 'PAQVILO_SIM_CLIENT_SECRET',
      },
    ],
    users: [{ domainname: 'maker@example.test', fullname: 'Maker User', objectId: USER_OBJECT.toUpperCase() }],
  });
  assert.equal(settings.tenantId, 'aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb');
  assert.equal(settings.applications[0].appId, APP);
  assert.deepEqual(settings.applications[0].roles, []);
  assert.equal(settings.applications[0].publicClient, false);
  assert.deepEqual(settings.applications[0].allowedGrants, [
    'client_credentials',
    'authorization_code',
    'device_code',
    'refresh_token',
    'password',
    'on_behalf_of',
  ]);
  assert.deepEqual(settings.users[0].roles, ['Basic User']);
  assert.equal(settings.users[0].objectId, USER_OBJECT);
});

test('an application keeps only the roles it declares; by default it has none', () => {
  const declared = dataverseSettings({
    applications: [{ appId: APP, displayName: 'x', roles: ['System Administrator'] }],
  }).applications[0];
  assert.deepEqual(declared.roles, ['System Administrator']);
  assert.deepEqual(
    dataverseSettings({ applications: [{ appId: APP, displayName: 'x', roles: [] }] }).applications[0].roles,
    [],
  );
});

test('rejects invalid values with precise messages', () => {
  const cases = [
    [{ port: 70000 }, /dataverse\.port must be an integer from 0 to 65535/],
    [{ tlsPort: 1.5 }, /dataverse\.tlsPort must be an integer/],
    [{ tls: 'yes' }, /dataverse\.tls must be true or false/],
    [{ tenantId: 'not-a-guid' }, /dataverse\.tenantId must be a GUID/],
    [{ organizationId: 5 }, /dataverse\.organizationId must be a GUID/],
    [{ uniqueName: 'Bad-Name' }, /dataverse\.uniqueName must match/],
    [{ friendlyName: '  ' }, /dataverse\.friendlyName must be non-empty text/],
    [{ version: '9.2' }, /dataverse\.version must match/],
    [{ applications: {} }, /dataverse\.applications must be an array/],
    [{ applications: [{ displayName: 'x' }] }, /dataverse\.applications\[0\]\.appId is required/],
    [{ applications: [{ appId: APP }] }, /dataverse\.applications\[0\]\.displayName is required/],
    [
      { applications: [{ appId: APP, displayName: 'x', secretEnvironmentVariable: 'lower' }] },
      /dataverse\.applications\[0\]\.secretEnvironmentVariable must match/,
    ],
    [
      { applications: [{ appId: APP, displayName: 'x', roles: [''] }] },
      /dataverse\.applications\[0\]\.roles must be an array of non-empty text/,
    ],
    [
      { applications: [{ appId: APP, displayName: 'x', redirectUris: ['ftp://example.test'] }] },
      /dataverse\.applications\[0\]\.redirectUris\[0\] must be an http\(s\) URL/,
    ],
    [
      { applications: [{ appId: APP, displayName: 'x', allowedGrants: ['implicit'] }] },
      /dataverse\.applications\[0\]\.allowedGrants must be a subset/,
    ],
    [{ users: [{ domainname: 'no-at-sign', fullname: 'x' }] }, /dataverse\.users\[0\]\.domainname must match/],
    [{ users: [{ domainname: 'a@example.test' }] }, /dataverse\.users\[0\]\.fullname is required/],
    [
      { serviceProtection: { requestsPer300s: 0 } },
      /dataverse\.serviceProtection\.requestsPer300s must be an integer from 1/,
    ],
    [{ serviceProtection: { requestsPer300s: 10, extra: 1 } }, /Unknown dataverse\.serviceProtection key 'extra'/],
  ];
  for (const [value, pattern] of cases) assert.throws(() => dataverseSettings(value), pattern, JSON.stringify(value));
});

test('unknown top-level keys are rejected', () => {
  assert.throws(() => dataverseSettings({ portt: 80 }), /Unknown dataverse key 'portt'/);
  assert.throws(() => dataverseSettings({ portt: 80 }, 'mirage.dataverse'), /Unknown mirage\.dataverse key 'portt'/);
});

test('application secrets are never accepted from configuration', () => {
  assert.throws(
    () => dataverseSettings({ applications: [{ appId: APP, displayName: 'x', secret: 'abc' }] }),
    /dataverse\.applications\[0\]\.secret: secrets must come from secretEnvironmentVariable, never from configuration$/,
  );
  assert.throws(
    () => dataverseSettings({ applications: [{ appId: APP, displayName: 'x', clientSecret: 'abc' }] }),
    /secrets must come from secretEnvironmentVariable/,
  );
});

test('a user without objectId gets a deterministic UUID v5 from its lowercased domain name', () => {
  const upper = dataverseSettings({ users: [{ domainname: 'Maker@Example.test', fullname: 'Maker' }] }).users[0]
    .objectId;
  const lower = dataverseSettings({ users: [{ domainname: 'maker@example.test', fullname: 'Renamed' }] }).users[0]
    .objectId;
  assert.equal(upper, lower);
  assert.equal(upper, uuidV5('6ba7b811-9dad-11d1-80b4-00c04fd430c8', 'paqvilo-dataverse-user:maker@example.test'));
  assert.match(upper, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const [first, second] = dataverseSettings({
    users: [
      { domainname: 'a@example.test', fullname: 'A' },
      { domainname: 'b@example.test', fullname: 'B' },
    ],
  }).users;
  assert.notEqual(first.objectId, second.objectId);
  assert.equal(
    dataverseSettings({ users: [{ domainname: 'a@example.test', fullname: 'A', objectId: USER_OBJECT }] }).users[0]
      .objectId,
    USER_OBJECT,
  );
});

test('allowedGrants accept names and URN forms and normalise to names, without duplicates', () => {
  const settings = dataverseSettings({
    applications: [
      {
        appId: APP,
        displayName: 'x',
        allowedGrants: [
          'client_credentials',
          'urn:ietf:params:oauth:grant-type:device_code',
          'urn:ietf:params:oauth:grant-type:jwt-bearer',
          'device_code',
          'refresh_token',
        ],
      },
    ],
  });
  assert.deepEqual(settings.applications[0].allowedGrants, [
    'client_credentials',
    'device_code',
    'on_behalf_of',
    'refresh_token',
  ]);
  assert.throws(
    () =>
      dataverseSettings({
        applications: [
          { appId: APP, displayName: 'x', allowedGrants: ['urn:ietf:params:oauth:grant-type:saml2-bearer'] },
        ],
      }),
    /allowedGrants must be a subset of client_credentials, authorization_code, device_code, refresh_token, password, on_behalf_of/,
  );
});

test('GRANT_TYPES maps setting names to their token endpoint forms', () => {
  assert.deepEqual(GRANT_TYPES, {
    client_credentials: 'client_credentials',
    authorization_code: 'authorization_code',
    device_code: 'urn:ietf:params:oauth:grant-type:device_code',
    refresh_token: 'refresh_token',
    password: 'password',
    on_behalf_of: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
  });
});

test('grantAllowed matches names and URN forms; a missing list allows every grant and an empty one none', () => {
  const app = dataverseSettings({
    applications: [{ appId: APP, displayName: 'x', allowedGrants: ['device_code', 'on_behalf_of'] }],
  }).applications[0];
  assert.equal(grantAllowed(app, GRANT_TYPES.device_code), true);
  assert.equal(grantAllowed(app, 'device_code'), true);
  assert.equal(grantAllowed(app, GRANT_TYPES.on_behalf_of), true);
  assert.equal(grantAllowed(app, 'password'), false);
  assert.equal(grantAllowed(app, 'urn:ietf:params:oauth:grant-type:unknown'), false);
  assert.equal(grantAllowed({ allowedGrants: [GRANT_TYPES.device_code] }, 'device_code'), true);
  assert.equal(grantAllowed({}, 'password'), true);
  assert.equal(grantAllowed({ allowedGrants: [] }, 'client_credentials'), false);
});

test('status exposes runtime and derived identity without secrets', () => {
  const settings = dataverseSettings({ enabled: true, uniqueName: 'sim01' });
  assert.deepEqual(dataverseStatus(settings), {
    enabled: true,
    origin: null,
    tlsOrigin: null,
    authority: null,
    tenantId: null,
    organizationId: null,
    uniqueName: 'sim01',
    version: '9.2.25041.00000',
    tdsPort: null,
  });
  assert.equal(
    dataverseStatus(dataverseSettings(undefined), { origin: 'http://127.0.0.1:1' }).origin,
    'http://127.0.0.1:1',
  );
});

const MI_CLIENT = '44444444-4444-4444-4444-444444444444';
const ISSUER = 'https://issuer.example.test';

test("serviceProtection keeps the limiter's key names; executionTimeMsPer300s is an alias", () => {
  const limits = dataverseSettings({
    serviceProtection: { requestsPer300s: 100, executionTimeMsPer300s: 60000, concurrentRequests: 4 },
  }).serviceProtection;
  assert.deepEqual(limits, { requestsPer300s: 100, executionMsPer300s: 60000, concurrentRequests: 4 });
  assert.deepEqual(dataverseSettings({ serviceProtection: { executionMsPer300s: 5 } }).serviceProtection, {
    requestsPer300s: null,
    executionMsPer300s: 5,
    concurrentRequests: null,
  });
  assert.deepEqual(
    dataverseSettings({ serviceProtection: { executionMsPer300s: 5, executionTimeMsPer300s: 5 } }).serviceProtection
      .executionMsPer300s,
    5,
  );
  assert.throws(
    () => dataverseSettings({ serviceProtection: { executionMsPer300s: 5, executionTimeMsPer300s: 6 } }),
    /executionTimeMsPer300s must equal executionMsPer300s/,
  );
  assert.throws(
    () => dataverseSettings({ serviceProtection: { executionTimeMsPer300s: 0 } }),
    /dataverse\.serviceProtection\.executionTimeMsPer300s must be an integer from 1/,
  );
  assert.throws(
    () => dataverseSettings({ serviceProtection: { concurrentRequests: 1.5 } }),
    /dataverse\.serviceProtection\.concurrentRequests must be an integer/,
  );
});

test('federatedCredentials default to the token-exchange audience and need exactly one audience', () => {
  const app = dataverseSettings({
    applications: [
      { appId: APP, displayName: 'x', federatedCredentials: [{ issuer: ISSUER, subject: 'repo:invented' }] },
    ],
  }).applications[0];
  assert.deepEqual(app.federatedCredentials, [
    { issuer: ISSUER, subject: 'repo:invented', audiences: ['api://AzureADTokenExchange'] },
  ]);
  assert.deepEqual(
    dataverseSettings({ applications: [{ appId: APP, displayName: 'x' }] }).applications[0].federatedCredentials,
    [],
  );
  const bad = (federatedCredentials) =>
    dataverseSettings({ applications: [{ appId: APP, displayName: 'x', federatedCredentials }] });
  assert.throws(
    () => bad([{ issuer: ISSUER, subject: 's', audiences: ['a', 'b'] }]),
    /federatedCredentials\[0\]\.audiences must contain exactly one audience/,
  );
  assert.throws(
    () => bad([{ issuer: 'not a url', subject: 's' }]),
    /federatedCredentials\[0\]\.issuer must be an http\(s\) URL/,
  );
  assert.throws(() => bad([{ issuer: ISSUER, subject: 's', extra: 1 }]), /federatedCredentials\[0\] key 'extra'/);
  assert.throws(() => bad({}), /federatedCredentials must be an array/);
});

test('managedIdentities normalise the client id and default principalId to null', () => {
  const [mi] = dataverseSettings({
    managedIdentities: [{ clientId: MI_CLIENT.toUpperCase(), displayName: 'Integration identity' }],
  }).managedIdentities;
  assert.deepEqual(mi, {
    clientId: MI_CLIENT,
    principalId: null,
    displayName: 'Integration identity',
    roles: ['Basic User'],
  });
  assert.throws(
    () => dataverseSettings({ managedIdentities: [{ displayName: 'x' }] }),
    /managedIdentities\[0\]\.clientId is required/,
  );
  assert.throws(
    () => dataverseSettings({ managedIdentities: [{ clientId: MI_CLIENT, displayName: 'x', principalId: 'nope' }] }),
    /managedIdentities\[0\]\.principalId must be a GUID/,
  );
});

test('federatedIssuers hold public JWKS only; auditing and tds validate', () => {
  const settings = dataverseSettings({
    federatedIssuers: [{ issuer: ISSUER, jwks: { keys: [{ kty: 'RSA', kid: 'k1', n: 'AQAB', e: 'AQAB' }] } }],
    auditing: true,
    tds: { enabled: true, port: 15432 },
  });
  assert.deepEqual(settings.federatedIssuers, [
    { issuer: ISSUER, jwks: { keys: [{ kty: 'RSA', kid: 'k1', n: 'AQAB', e: 'AQAB' }] } },
  ]);
  assert.equal(settings.auditing, true);
  assert.deepEqual(settings.tds, { enabled: true, port: 15432 });
  assert.throws(
    () => dataverseSettings({ federatedIssuers: [{ issuer: ISSUER, jwks: { keys: [{ kty: 'RSA', d: 'secret' }] } }] }),
    /must hold public keys only/,
  );
  assert.throws(
    () => dataverseSettings({ federatedIssuers: [{ issuer: ISSUER, jwks: { keys: 'x' } }] }),
    /jwks\.keys must be an array of JSON Web Keys/,
  );
  assert.throws(() => dataverseSettings({ auditing: 'yes' }), /dataverse\.auditing must be true or false/);
  assert.throws(
    () => dataverseSettings({ tds: { port: 70000 } }),
    /dataverse\.tds\.port must be an integer from 0 to 65535/,
  );
  assert.throws(() => dataverseSettings({ tds: { enabled: true, host: 'x' } }), /Unknown dataverse\.tds key 'host'/);
});

test('pluginTimeoutSeconds defaults to the 2-minute sandbox limit and accepts whole seconds from 1 to 3600', () => {
  assert.equal(dataverseSettings({}).pluginTimeoutSeconds, 120);
  assert.equal(dataverseSettings({ pluginTimeoutSeconds: 30 }).pluginTimeoutSeconds, 30);
  assert.throws(
    () => dataverseSettings({ pluginTimeoutSeconds: 0 }),
    /dataverse\.pluginTimeoutSeconds must be an integer from 1 to 3600/,
  );
  assert.throws(
    () => dataverseSettings({ pluginTimeoutSeconds: 1.5 }),
    /dataverse\.pluginTimeoutSeconds must be an integer/,
  );
});

test('managed identity endpoint modes are validated and survive configuration normalization', () => {
  for (const mode of ['appservice', 'imds', 'arc']) {
    const settings = dataverseSettings({ managedIdentity: { mode } });
    assert.deepEqual(dataverseSettings(settings).managedIdentity, { mode });
  }
  for (const [managedIdentity, message] of [
    [null, /dataverse\.managedIdentity must be an object$/],
    [true, /dataverse\.managedIdentity must be an object$/],
    [[], /dataverse\.managedIdentity must be an object$/],
    [{ mode: 'remote' }, /dataverse\.managedIdentity\.mode must be appservice, imds or arc$/],
    [{ unknown: true }, /Unknown dataverse\.managedIdentity key 'unknown'; expected mode, resourceAliases$/],
  ])
    assert.throws(() => dataverseSettings({ managedIdentity }), message);
});

test('spaRedirectUris default to none and survive normalization for a public client', () => {
  const app = { appId: APP, displayName: 'Invented single-page', publicClient: true };
  assert.deepEqual(dataverseSettings({ applications: [app] }).applications[0].spaRedirectUris, []);
  const settings = dataverseSettings({
    applications: [{ ...app, spaRedirectUris: ['http://localhost:2/callback'] }],
  });
  assert.deepEqual(settings.applications[0].spaRedirectUris, ['http://localhost:2/callback']);
  assert.deepEqual(dataverseSettings(JSON.parse(JSON.stringify(settings))), settings);
});

test('spaRedirectUris are http(s) URLs without a fragment or a wildcard, and need a public client', () => {
  const app = (fields) => ({ applications: [{ appId: APP, displayName: 'x', publicClient: true, ...fields }] });
  const cases = [
    [
      { spaRedirectUris: 'http://localhost:2/callback' },
      /dataverse\.applications\[0\]\.spaRedirectUris must be an array/,
    ],
    [
      { spaRedirectUris: ['ftp://localhost:2/callback'] },
      /dataverse\.applications\[0\]\.spaRedirectUris\[0\] must be an http\(s\) URL/,
    ],
    [
      { spaRedirectUris: ['http://localhost:2/callback#token'] },
      /dataverse\.applications\[0\]\.spaRedirectUris\[0\] must not contain a fragment/,
    ],
    [
      { spaRedirectUris: ['http://*.localhost:2/callback'] },
      /dataverse\.applications\[0\]\.spaRedirectUris\[0\] must not contain a wildcard/,
    ],
  ];
  for (const [fields, pattern] of cases)
    assert.throws(() => dataverseSettings(app(fields)), pattern, JSON.stringify(fields));
  assert.throws(
    () =>
      dataverseSettings({
        applications: [{ appId: APP, displayName: 'x', spaRedirectUris: ['http://localhost:2/callback'] }],
      }),
    /dataverse\.applications\[0\]\.spaRedirectUris requires publicClient: true/,
  );
});

const TENANT = '44444444-4444-4444-4444-444444444444';
const LOGIN = 'https://login.microsoftonline.com';
const ORG = 'https://org.crm.example.com';
const GRAPH = 'https://graph.microsoft.com';
const KEYS_URL = `http://127.0.0.1:9010/${TENANT}/discovery/v2.0/keys`;

test('public names and linked authorities are absent by default and survive normalization', () => {
  const names = ['publicOrigins', 'publicAuthority', 'authorityFor', 'trustedAuthority'];
  const plain = dataverseSettings(true);
  assert.deepEqual(
    names.filter((name) => name in plain || name in dataverseStatus(plain)),
    [],
  );
  assert.deepEqual(dataverseSettings({ publicOrigins: [], publicAuthority: null }), plain);
  for (const input of [
    { publicOrigins: [ORG, 'https://org.crm.example.com:8443', 'http://localhost:9000'], publicAuthority: LOGIN },
    { publicOrigins: [ORG, GRAPH], graphUsers: true },
    { tenantId: TENANT, authorityFor: { organizations: ['http://127.0.0.1:9002', ORG], keysFile: './keys.json' } },
    { tenantId: TENANT, trustedAuthority: { issuers: ['http://127.0.0.1:9001', LOGIN], keysUrl: KEYS_URL } },
    { tenantId: TENANT, trustedAuthority: { issuers: [LOGIN], keysFile: './keys.json' } },
  ]) {
    const settings = dataverseSettings(input);
    assert.deepEqual(dataverseSettings(JSON.parse(JSON.stringify(settings))), settings);
    for (const [name, value] of Object.entries(input)) assert.deepEqual(settings[name], fullValue(name, value), name);
  }
});
const fullValue = (name, value) =>
  ({
    authorityFor: () => ({ keysFile: null, ...value }),
    trustedAuthority: () => ({ keysUrl: null, keysFile: null, ...value }),
  })[name]?.() ?? value;

test('a public origin is exact: no wildcard, path, query, credentials, default port or plain http', () => {
  for (const origin of [
    'https://*.crm.example.com',
    `${ORG}/`,
    `${ORG}/path`,
    `${ORG}?x=1`,
    `${ORG}#x`,
    'https://user@org.crm.example.com',
    'https://ORG.crm.example.com',
    `${ORG}:443`,
    'http://org.crm.example.com',
    'ftp://org.crm.example.com',
    'org.crm.example.com',
    'null',
    '',
    null,
    7,
  ]) {
    const exact = /must be an exact origin such as https:\/\/org\.crm\.example\.com/;
    assert.throws(() => dataverseSettings({ publicOrigins: [origin] }), exact, String(origin));
    if (origin !== null) assert.throws(() => dataverseSettings({ publicAuthority: origin }), exact, String(origin));
  }
});

test('public names and linked authorities refuse what cannot work, and say what to change', () => {
  const linked = (value) => ({ tenantId: TENANT, ...value });
  const trusted = (value) => linked({ trustedAuthority: { issuers: [LOGIN], ...value } });
  const cases = [
    [{ publicOrigins: ORG }, /publicOrigins must be an array of origins/],
    [{ publicOrigins: [ORG, ORG] }, /publicOrigins\[1\] repeats the host org\.crm\.example\.com/],
    [{ publicOrigins: [ORG], publicAuthority: ORG }, /publicAuthority must have a host of its own/],
    [{ publicOrigins: [GRAPH] }, /needs dataverse\.graphUsers: true/],
    [
      linked({ publicOrigins: [GRAPH], graphUsers: true, trustedAuthority: { issuers: [LOGIN], keysUrl: KEYS_URL } }),
      /at the runtime that is the authority/,
    ],
    [linked({ authorityFor: {} }), /authorityFor\.organizations/],
    [linked({ authorityFor: { organizations: [ORG], other: 1 } }), /Unknown dataverse\.authorityFor key 'other'/],
    [linked({ authorityFor: { organizations: [GRAPH] } }), /is not an organization/],
    [{ authorityFor: { organizations: [ORG] } }, /tenantId/],
    [trusted({}), /exactly one of keysUrl and keysFile/],
    [trusted({ keysUrl: KEYS_URL, keysFile: './keys.json' }), /exactly one of keysUrl and keysFile/],
    [trusted({ issuers: [], keysUrl: KEYS_URL }), /issuers must name at least one origin/],
    [trusted({ keysUrl: `${LOGIN}/keys` }), /keysUrl must be an http URL on a loopback name/],
    [trusted({ keysUrl: 'http://keys.example.com/keys' }), /keysUrl must be an http URL on a loopback name/],
    [trusted({ keysUrl: KEYS_URL, jwks: {} }), /Unknown dataverse\.trustedAuthority key 'jwks'/],
    [{ trustedAuthority: { issuers: [LOGIN], keysUrl: KEYS_URL } }, /tenantId/],
    [
      linked({ authorityFor: { organizations: [ORG] }, trustedAuthority: { issuers: [LOGIN], keysUrl: KEYS_URL } }),
      /authorityFor.*trustedAuthority|trustedAuthority.*authorityFor/,
    ],
    [linked({ publicAuthority: LOGIN, trustedAuthority: { issuers: [LOGIN], keysUrl: KEYS_URL } }), /publicAuthority/],
  ];
  for (const [input, pattern] of cases) assert.throws(() => dataverseSettings(input), pattern, JSON.stringify(input));
});

test('a preflight names the opened origins and the authority, and nothing for a loopback runtime', () => {
  const codes = (input) => dataverseNameFindings(dataverseSettings(input)).map(({ code }) => code);
  assert.deepEqual(codes(true), []);
  assert.deepEqual(codes({ enabled: false, publicOrigins: [ORG] }), []);
  assert.deepEqual(codes({ publicOrigins: [ORG, GRAPH], graphUsers: true, publicAuthority: LOGIN }), [
    'DATAVERSE_PUBLIC_ORIGINS',
    'DATAVERSE_PUBLIC_GRAPH',
    'DATAVERSE_PUBLIC_AUTHORITY',
  ]);
  assert.deepEqual(codes({ tenantId: TENANT, authorityFor: { organizations: [ORG] } }), ['DATAVERSE_AUTHORITY_FOR']);
  assert.deepEqual(codes({ tenantId: TENANT, trustedAuthority: { issuers: [LOGIN], keysUrl: KEYS_URL } }), [
    'DATAVERSE_TRUSTED_AUTHORITY',
  ]);
});

test('dataverse.readWorkers is a number from 0 to 8, and a preflight names the workers', () => {
  assert.equal(dataverseSettings({ readWorkers: 8 }).readWorkers, 8);
  for (const readWorkers of [-1, 9, 1.5, '2', true])
    assert.throws(() => dataverseSettings({ readWorkers }), /dataverse\.readWorkers/, String(readWorkers));
  assert.deepEqual(readWorkerFindings(dataverseSettings(true)), []);
  assert.deepEqual(readWorkerFindings({ enabled: false, readWorkers: 2 }), []);
  const message = (status) => readWorkerFindings({ readWorkers: 2 }, status)[0].message;
  assert.match(message(null), /^2 worker threads answer record reads\. Each one holds a copy/);
  assert.match(message({ workers: 2, ready: 1, memoryBytes: 3 * 1024 * 1024 }), /1 of them are ready and use 3 MB/);
  assert.match(message({ workers: 2, stopped: 'a reason' }), /a reason\. The main thread answers all record reads/);
});

test('the size of the request log is an integer from 100 to 50000', () => {
  assert.equal(dataverseSettings({ requestLogSize: 100 }).requestLogSize, 100);
  assert.equal(dataverseSettings({ requestLogSize: 50000 }).requestLogSize, 50000);
  for (const requestLogSize of [99, 50001, 1.5, '500'])
    assert.throws(() => dataverseSettings({ requestLogSize }), /requestLogSize/);
});
