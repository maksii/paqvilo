// @test-kind unproven: local model of Dataverse TDS queries over the simulated store; no native capture cited
// TDS endpoint wired into the Dataverse API: login with an Entra token, SELECT through the real record handlers
// (so table security applies to the caller), refusals and unknown tables.
// The tedious checks run only when TDS_TEDIOUS_PATH names the tedious entry file.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { createSelfSignedCertificate } from '../lib/dataverse-tls.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { QUEUE_MESSAGE_TABLE } from '../lib/service-state.mjs';
import { OUTBOX_TABLE } from '../lib/organization-tables.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { hashSecret } from '../lib/dataverse-auth.mjs';
import { uuidV5 } from '../lib/dataverse-security.mjs';
import { queryLimitMs } from '../lib/dataverse-tds.mjs';
import { parsePrefer } from '../lib/dataverse-odata.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { tdsLogin, tdsQuery, utf16 } from './support/tds-client.mjs';

const ANNOTATIONS = 'odata.include-annotations="*"';
const ORG_ID = '0c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5';
const APP_ID = '22222222-2222-2222-2222-222222222222';
const PUBLIC_APP_ID = '44444444-4444-4444-4444-444444444444';
const BASIC_OID = '66666666-6666-6666-6666-666666666666';
const SECRET_VAR = 'PAQVILO_TDS_INTEGRATION_SECRET';
const PASSWORD = 'Pass!23';
const REDIRECT = 'http://localhost:1/cb';
const VERSION = 'v9.2';
const ERROR = 0xaa;
const DONE = 0xfd;
// Trust only this loopback fixture, including hostname verification.
const testCertificate = createSelfSignedCertificate();

const text = { dataverseType: 'nvarchar' };
// User-owned, so a Basic User can create rows and reads only the rows it owns.
const widgetMapping = () => ({
  logicalName: 'widget',
  entitySet: 'widgets',
  idColumn: 'widgetid',
  nameColumn: 'name',
  ownership: 'UserOwned',
  fields: { name: text, ownerid: { dataverseType: 'lookup' } },
});
// PRELOGIN, then LOGIN7 with the token, trusting only this suite's loopback certificate: the client and the login reply.
const login = (port, token) => tdsLogin(port, token, testCertificate.cert);
const query = tdsQuery;
const FEDAUTHINFO = 0xee;
const FEDAUTHINFO_NAMES = { 0x01: 'stsUrl', 0x02: 'spn' };

// POST of a form to the HTTPS origin, trusting only this suite's loopback certificate.
function httpsPost(url, form) {
  return new Promise((resolve, reject) => {
    const headers = { 'content-type': 'application/x-www-form-urlencoded' };
    const request = https.request(url, { method: 'POST', ca: testCertificate.cert, headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
    });
    request.on('error', reject);
    request.end(new URLSearchParams(form).toString());
  });
}

// FEDAUTHINFO (MS-TDS 2.2.7.10): a token, then a count and (id, length, offset) items; offsets count from the count.
function fedAuthInfoItems(reply) {
  const body = reply.subarray(5);
  const items = {};
  for (let i = 0; i < body.readUInt32LE(0); i += 1) {
    const at = 4 + i * 9;
    const offset = body.readUInt32LE(at + 5);
    items[FEDAUTHINFO_NAMES[body[at]]] = body.subarray(offset, offset + body.readUInt32LE(at + 1)).toString('utf16le');
  }
  return items;
}

describe('TDS endpoint wired into the Dataverse API', () => {
  let api;
  let origin;
  let tenantId;
  let appToken;
  let basicToken;

  before(async () => {
    process.env[SECRET_VAR] = 'tds-integration-secret';
    const state = emptyState();
    state.mappings.widget = widgetMapping();
    const store = await new DataStore({ state }).init();
    // tds is not given: the endpoint is on by default, on an ephemeral port.
    const settings = dataverseSettings({
      enabled: true,
      organizationId: ORG_ID,
      applications: [
        {
          appId: APP_ID,
          displayName: 'TDS test app',
          secretEnvironmentVariable: SECRET_VAR,
          roles: ['System Administrator'],
        },
        { appId: PUBLIC_APP_ID, displayName: 'Public app', publicClient: true, redirectUris: [REDIRECT] },
      ],
      users: [{ domainname: 'basic@example.test', fullname: 'Basic', objectId: BASIC_OID, roles: ['Basic User'] }],
    });
    api = await startDataverseApi({ store, settings, tls: testCertificate, log: () => {} });
    origin = api.origin;
    tenantId = api.tenantId;
    await store.transact(() => {
      store.state.dataverse.passwords ??= {};
      store.state.dataverse.passwords[uuidV5(api.organizationId, `systemuser:oid:${BASIC_OID}`)] = hashSecret(PASSWORD);
    });
    appToken = await token({
      grant_type: 'client_credentials',
      client_id: APP_ID,
      client_secret: process.env[SECRET_VAR],
    });
    basicToken = await token({
      grant_type: 'password',
      client_id: PUBLIC_APP_ID,
      username: 'basic@example.test',
      password: PASSWORD,
    });
    await createWidget(appToken, "Admin's");
    await createWidget(basicToken, "Basic's");
  });

  after(async () => {
    delete process.env[SECRET_VAR];
    await api?.close();
  });

  async function token(form) {
    const response = await fetch(`${origin}/${tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ scope: `${origin}/.default`, ...form }),
    });
    const body = await response.json();
    assert.ok(body.access_token, `token request failed: ${JSON.stringify(body)}`);
    return body.access_token;
  }

  async function createWidget(bearer, name) {
    const response = await fetch(`${origin}/api/data/${VERSION}/widgets`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    assert.ok(response.status < 300, `widget create answered ${response.status}`);
  }

  it('a valid application token logs in and SELECTs every row', async () => {
    const { client, reply } = await login(api.tdsPort, appToken);
    try {
      assert.equal(reply[0], 0xe3, 'login starts with ENVCHANGE');
      const payload = await query(client, 'SELECT name FROM widget');
      assert.ok(payload.indexOf(utf16("Admin's")) > 0, "the admin's widget is returned");
      assert.ok(payload.indexOf(utf16("Basic's")) > 0, "the basic user's widget is returned");
      assert.equal(payload[payload.length - 13], DONE, 'the batch ends with DONE');
    } finally {
      client.close();
    }
  });

  // @test-kind unproven+security: local model of row filtering by the token's security role
  it('a Basic User token SELECTs only the rows its security role may read', async () => {
    const { client } = await login(api.tdsPort, basicToken);
    try {
      const payload = await query(client, 'SELECT name FROM widget');
      assert.ok(payload.indexOf(utf16("Basic's")) > 0, "the caller's own widget is returned");
      assert.equal(payload.indexOf(utf16("Admin's")), -1, 'a row hidden by security is not returned');
    } finally {
      client.close();
    }
  });

  // @test-kind unproven+security: local model of refusing an invalid token at login
  it('an invalid token is refused at login', async () => {
    const { client, reply } = await login(api.tdsPort, 'not-a-token');
    try {
      assert.equal(reply[0], ERROR);
      assert.equal(reply.readUInt32LE(3), 18456, 'login failure number');
    } finally {
      client.close();
    }
  });

  // The HTTPS origin's token endpoint: the audience MSAL asks for when the endpoint is reached over TLS.
  async function tlsToken(form) {
    const body = await httpsPost(`${api.tlsOrigin}/${tenantId}/oauth2/v2.0/token`, {
      scope: `${api.tlsOrigin}/.default`,
      ...form,
    });
    assert.ok(body.access_token, `HTTPS token request failed: ${JSON.stringify(body)}`);
    return body.access_token;
  }

  // @test-kind security: with TLS on, the SQL login accepts a token for the HTTPS origin, which the documented MSAL setup asks for
  it('with TLS on, a token for the HTTPS origin logs in', async () => {
    const httpsAppToken = await tlsToken({
      grant_type: 'client_credentials',
      client_id: APP_ID,
      client_secret: process.env[SECRET_VAR],
    });
    const { client, reply } = await login(api.tdsPort, httpsAppToken);
    try {
      assert.equal(reply[0], 0xe3, 'login starts with ENVCHANGE');
    } finally {
      client.close();
    }
  });

  // @test-kind security: with TLS on, FEDAUTHINFO names the HTTPS origin, so the STS and the SPN are the same origin
  it('with TLS on, FEDAUTHINFO names the HTTPS origin as the STS and the SPN', async () => {
    const { client, reply } = await login(api.tdsPort, '');
    try {
      assert.equal(reply[0], FEDAUTHINFO, 'the login asks for a token');
      const items = fedAuthInfoItems(reply);
      assert.equal(items.stsUrl, `${api.tlsOrigin}/${tenantId}`, 'the STS is the HTTPS origin');
      assert.equal(items.spn, api.tlsOrigin, 'the SPN is the HTTPS origin');
    } finally {
      client.close();
    }
  });

  // @test-kind security: with TLS on, a token whose audience is another origin is refused, even with this issuer
  it('with TLS on, a token for a foreign audience is refused at login', async () => {
    const foreign = api.issueAccessToken({
      origin: api.tlsOrigin,
      appId: APP_ID,
      audience: 'https://foreign.invalid',
    });
    const { client, reply } = await login(api.tdsPort, foreign);
    try {
      assert.equal(reply[0], ERROR);
      assert.equal(reply.readUInt32LE(3), 18456, 'login failure number');
    } finally {
      client.close();
    }
  });

  it('SELECT on an unknown table answers 40000', async () => {
    const { client } = await login(api.tdsPort, appToken);
    try {
      const payload = await query(client, 'SELECT name FROM no_such_table');
      assert.equal(payload[0], ERROR);
      assert.equal(payload.readUInt32LE(3), 40000, 'a refusal');
      assert.ok(payload.indexOf(utf16('Invalid table name no_such_table. Line:1, Position:18')) > 0);
    } finally {
      client.close();
    }
  });

  // @test-kind contract+security: Paqvilo's private runtime storage is never reachable over TDS
  it('private runtime storage is an unknown SQL object even for an administrator', async () => {
    const { client } = await login(api.tdsPort, appToken);
    try {
      for (const logical of [QUEUE_MESSAGE_TABLE, OUTBOX_TABLE]) {
        const payload = await query(client, `SELECT * FROM ${logical}`);
        assert.equal(payload[0], ERROR);
        assert.equal(payload.readUInt32LE(3), 40000, logical);
        const text = utf16(`Invalid table name ${logical}.`);
        assert.ok(payload.indexOf(text) > 0, `${logical} is absent from the SQL catalogue`);
      }
      const normal = await query(client, 'SELECT name FROM widget');
      assert.ok(
        normal.indexOf(utf16("Admin's")) > 0,
        'the authenticated SQL session continues to read business records',
      );
    } finally {
      client.close();
    }
  });

  it('settings tds.enabled false keeps the listener and refuses every query', async () => {
    const state = emptyState();
    const store = await new DataStore({ state }).init();
    const settings = dataverseSettings({
      enabled: true,
      organizationId: ORG_ID,
      tds: { enabled: false },
      applications: [
        { appId: APP_ID, displayName: 'TDS test app', secretEnvironmentVariable: SECRET_VAR, roles: ['Basic User'] },
      ],
    });
    const off = await startDataverseApi({ store, settings, tls: testCertificate, log: () => {} });
    try {
      assert.ok(Number.isInteger(off.tdsPort) && off.tdsPort > 0, 'the endpoint stays reachable');
      const { access_token: token } = await httpsPost(`${off.tlsOrigin}/${off.tenantId}/oauth2/v2.0/token`, {
        grant_type: 'client_credentials',
        client_id: APP_ID,
        client_secret: process.env[SECRET_VAR],
        scope: `${off.tlsOrigin}/.default`,
      });
      const { client, reply } = await login(off.tdsPort, token);
      try {
        assert.notEqual(reply[0], ERROR, 'the login succeeds');
        const refused = await query(client, 'SELECT 1 AS a');
        assert.equal(refused[0], ERROR);
        assert.equal(refused.readUInt32LE(3), 40000);
        assert.ok(
          refused.indexOf(utf16('TDS protocol endpoint is disabled for this organization.')) > 0,
          'the refusal names the disabled endpoint',
        );
      } finally {
        client.close();
      }
    } finally {
      await off.close();
    }
  });
});

describe('TDS query time limit', () => {
  it('a string literal containing JOIN gets the 5-minute class', () => {
    assert.equal(queryLimitMs("SELECT 'JOIN' AS word FROM widget"), 5 * 60_000);
  });

  it('JOIN, APPLY, a nested FROM and SELECT * get the 2-minute class', () => {
    for (const sql of [
      'SELECT w.name FROM widget w JOIN widget v ON v.name = w.name',
      'SELECT w.name FROM widget w CROSS APPLY (SELECT 1 AS one) a',
      'SELECT x.name FROM (SELECT name FROM widget) x',
      'SELECT * FROM widget',
    ])
      assert.equal(queryLimitMs(sql), 2 * 60_000, sql);
  });
});

describe('TDS query paging and service protection', () => {
  const WIDGET_NAMES = ['paged-1', 'paged-2', 'paged-3', 'paged-4', 'paged-5'];

  // A fresh API with one application; serviceProtection is the settings block, or null. install(api) sees the api's
  // record handlers (the same object the TDS endpoint reads through), as an extension would.
  async function startApi(serviceProtection = null, install = () => {}) {
    process.env[SECRET_VAR] = 'tds-paging-secret';
    const state = emptyState();
    state.mappings.widget = widgetMapping();
    const store = await new DataStore({ state }).init();
    const settings = dataverseSettings({
      enabled: true,
      organizationId: ORG_ID,
      applications: [
        {
          appId: APP_ID,
          displayName: 'TDS test app',
          secretEnvironmentVariable: SECRET_VAR,
          roles: ['System Administrator'],
        },
      ],
      serviceProtection,
    });
    return startDataverseApi({
      store,
      settings,
      tls: testCertificate,
      log: () => {},
      extensions: [...EXTENSIONS, { install }],
    });
  }

  async function appTokenOf(api) {
    const response = await fetch(`${api.origin}/${api.tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: APP_ID,
        client_secret: process.env[SECRET_VAR],
        scope: `${api.origin}/.default`,
      }),
    });
    return (await response.json()).access_token;
  }

  async function createNamedWidget(api, bearer, name) {
    const response = await fetch(`${api.origin}/api/data/${VERSION}/widgets`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    assert.ok(response.status < 300, `widget create answered ${response.status}`);
  }

  it('scan follows @odata.nextLink to the last page', async () => {
    let records;
    const api = await startApi(null, (hooked) => {
      records = hooked.records;
    });
    try {
      const bearer = await appTokenOf(api);
      for (const name of WIDGET_NAMES) await createNamedWidget(api, bearer, name);
      // Two rows a page, forced on every scan request through Prefer odata.maxpagesize: five rows take three pages.
      const handle = records.handle;
      let pages = 0;
      records.handle = (request) => {
        pages += 1;
        const prefer = `${ANNOTATIONS}, odata.maxpagesize=2`;
        return handle.call(records, {
          ...request,
          prefer: parsePrefer(prefer),
          headers: { ...request.headers, prefer },
        });
      };
      const { client } = await login(api.tdsPort, bearer);
      try {
        const payload = await query(client, 'SELECT name FROM widget');
        for (const name of WIDGET_NAMES) assert.ok(payload.indexOf(utf16(name)) > 0, `${name} is returned`);
        assert.equal(pages, 3, 'the scan read every page');
      } finally {
        client.close();
      }
    } finally {
      await api.close();
      delete process.env[SECRET_VAR];
    }
  });

  it('a pushable WHERE and TOP reach the records request as $filter and $top', async () => {
    let records;
    const api = await startApi(null, (hooked) => {
      records = hooked.records;
    });
    try {
      const bearer = await appTokenOf(api);
      for (const name of WIDGET_NAMES) await createNamedWidget(api, bearer, name);
      const requests = [];
      const handle = records.handle;
      records.handle = (request) => {
        requests.push(request.url.searchParams);
        return handle.call(records, request);
      };
      const { client } = await login(api.tdsPort, bearer);
      try {
        const payload = await query(client, 'SELECT TOP 2 name FROM widget WHERE widgetid IS NOT NULL');
        assert.equal(
          WIDGET_NAMES.filter((name) => payload.indexOf(utf16(name)) > 0).length,
          2,
          'TOP 2 returns two rows',
        );
      } finally {
        client.close();
      }
      const params = requests.find((p) => p.has('$filter'));
      assert.ok(params, 'a records request carries $filter');
      assert.equal(params.get('$filter'), 'widgetid ne null');
      assert.equal(params.get('$top'), '2');
    } finally {
      await api.close();
      delete process.env[SECRET_VAR];
    }
  });

  it('service protection rejection answers 40501', async () => {
    const api = await startApi({ requestsPer300s: 1 });
    try {
      const { client } = await login(api.tdsPort, await appTokenOf(api));
      try {
        const admitted = await query(client, 'SELECT name FROM widget');
        assert.notEqual(admitted[0], ERROR, 'the first query is admitted');
        const refused = await query(client, 'SELECT name FROM widget');
        assert.equal(refused[0], ERROR);
        assert.equal(refused.readUInt32LE(3), 40501, 'service protection error');
      } finally {
        client.close();
      }
    } finally {
      await api.close();
      delete process.env[SECRET_VAR];
    }
  });
});

const gateTedious = fileURLToPath(new URL('../test-sdk/tds/node_modules/tedious/lib/tedious.js', import.meta.url));
const tediousPath = process.env.TDS_TEDIOUS_PATH || (existsSync(gateTedious) ? gateTedious : null);
const skip = tediousPath
  ? false
  : 'install mirage/test-sdk/tds (npm ci) or set TDS_TEDIOUS_PATH to run the tedious checks';
const loadedTedious = tediousPath ? await import(pathToFileURL(tediousPath).href) : null; // CommonJS: the exports sit on default
const tedious = loadedTedious?.default ?? loadedTedious;

describe('TDS endpoint with tedious', { skip }, () => {
  let api;
  let tenantId;
  let origin;

  before(async () => {
    process.env[SECRET_VAR] = 'tds-tedious-secret';
    const state = emptyState();
    state.mappings.widget = widgetMapping();
    const store = await new DataStore({ state }).init();
    const settings = dataverseSettings({
      enabled: true,
      organizationId: ORG_ID,
      applications: [
        {
          appId: APP_ID,
          displayName: 'TDS test app',
          secretEnvironmentVariable: SECRET_VAR,
          roles: ['System Administrator'],
        },
      ],
    });
    api = await startDataverseApi({ store, settings, tls: testCertificate, log: () => {} });
    origin = api.origin;
    tenantId = api.tenantId;
  });

  after(async () => {
    delete process.env[SECRET_VAR];
    await api?.close();
  });

  it('access-token login runs SELECT name FROM widget through tedious', async () => {
    const response = await fetch(`${origin}/${tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: APP_ID,
        client_secret: process.env[SECRET_VAR],
        scope: `${origin}/.default`,
      }),
    });
    const { access_token: token } = await response.json();
    const created = await fetch(`${origin}/api/data/${VERSION}/widgets`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Tedious' }),
    });
    assert.ok(created.status < 300, `widget create answered ${created.status}`);
    const connection = await new Promise((resolve, reject) => {
      const c = new tedious.Connection({
        server: '127.0.0.1',
        authentication: { type: 'azure-active-directory-access-token', options: { token } },
        options: {
          port: api.tdsPort,
          database: 'org',
          encrypt: true,
          trustServerCertificate: true,
          connectTimeout: 60_000,
          requestTimeout: 60_000,
        },
      });
      c.on('connect', (err) => (err ? reject(err) : resolve(c)));
      c.connect();
    });
    try {
      const rows = await new Promise((resolve, reject) => {
        const collected = [];
        const request = new tedious.Request('SELECT name FROM widget', (err) =>
          err ? reject(err) : resolve(collected),
        );
        request.on('row', (columns) => collected.push(columns.map((column) => column.value)));
        connection.execSql(request);
      });
      assert.deepEqual(rows, [['Tedious']]);
    } finally {
      connection.close();
    }
  });
});
