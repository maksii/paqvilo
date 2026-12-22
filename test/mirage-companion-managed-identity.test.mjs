// @test-kind contract: a companion that opts in to managedIdentity reaches the local identity endpoint through the variables Azure identity libraries read.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../mirage/api.mjs';
import { makeTemporaryDirectory, ownedClose, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { auditText } from '../mirage/lib/audit-log.mjs';
import { captureCompanionStderr } from '../mirage/lib/companion-stderr.mjs';
import { parseSetting } from '../mirage/lib/config-keys.mjs';
import { dataverseSettings } from '../mirage/lib/dataverse-settings.mjs';
import { redactPayload } from '../mirage/lib/trace-store.mjs';
import { PassThrough } from 'node:stream';
import { companionOrigin } from './mirage-stop-workspace.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';

const API_APP = '22222222-2222-4222-8222-222222222222';
const FIRST = '33333333-3333-4333-8333-333333333331';
const SECOND = '33333333-3333-4333-8333-333333333332';

// A second local API: it accepts only a token the local authority signed for its own resource.
const api = `
import fs from 'node:fs';
import http from 'node:http';
import { createPublicKey, verify } from 'node:crypto';
const { PORT, MIRAGE_AUTHORITY_URL, API_AUDIENCE } = process.env;
const part = (text) => JSON.parse(Buffer.from(text, 'base64url'));
http.createServer(async (request, response) => {
  const [head, body, signature] = String(request.headers.authorization ?? '').replace('Bearer ', '').split('.');
  if (!signature) return response.writeHead(request.url === '/' ? 200 : 401).end('{}');
  const { keys } = await (await fetch(MIRAGE_AUTHORITY_URL + '/discovery/v2.0/keys')).json();
  const jwk = keys.find((key) => key.kid === part(head).kid);
  const signed = verify('RSA-SHA256', Buffer.from(head + '.' + body), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(signature, 'base64url'));
  const { aud, appid } = part(body);
  response.writeHead(signed && aud === API_AUDIENCE ? 200 : 401);
  response.end(JSON.stringify({ aud, appid, identity: Object.keys(process.env).filter((key) => /^(IDENTITY_|IMDS_|AZURE_)/.test(key)) }));
}).listen(Number(PORT), '127.0.0.1', () => fs.writeFileSync('api.txt', PORT));`;

// The worker picks its source as DefaultAzureCredential does: App Service, then Azure Arc, then IMDS.
const worker = `
import fs from 'node:fs';
import http from 'node:http';
const { PORT, API_URL, API_AUDIENCE, MIRAGE_DATAVERSE_ORIGIN, IDENTITY_ENDPOINT, IDENTITY_HEADER, IMDS_ENDPOINT, AZURE_CLIENT_ID, AZURE_POD_IDENTITY_AUTHORITY_HOST } = process.env;
async function token(resource) {
  const ask = (endpoint, version, headers) => {
    const url = new URL(endpoint);
    url.searchParams.set('api-version', version);
    url.searchParams.set('resource', resource);
    if (AZURE_CLIENT_ID) url.searchParams.set('client_id', AZURE_CLIENT_ID);
    return fetch(url, { headers });
  };
  let answer;
  if (IDENTITY_ENDPOINT && IDENTITY_HEADER) answer = await ask(IDENTITY_ENDPOINT, '2019-08-01', { 'X-IDENTITY-HEADER': IDENTITY_HEADER });
  else if (IDENTITY_ENDPOINT && IMDS_ENDPOINT) {
    const challenge = await ask(IDENTITY_ENDPOINT, '2020-06-01', { Metadata: 'true' });
    const file = challenge.headers.get('www-authenticate').split('=')[1];
    answer = await ask(IDENTITY_ENDPOINT, '2020-06-01', { Metadata: 'true', Authorization: 'Basic ' + fs.readFileSync(file, 'utf8') });
  } else answer = await ask(AZURE_POD_IDENTITY_AUTHORITY_HOST + '/metadata/identity/oauth2/token', '2018-02-01', { Metadata: 'true' });
  return (await answer.json()).access_token;
}
const read = async (url, resource) => {
  const answer = await fetch(url, { headers: { authorization: 'Bearer ' + (await token(resource)) } });
  return { status: answer.status, body: await answer.json() };
};
http.createServer(async (request, response) => {
  if (request.url === '/') return response.end('{}');
  response.end(JSON.stringify({
    dataverse: await read(MIRAGE_DATAVERSE_ORIGIN + '/api/data/v9.2/WhoAmI', MIRAGE_DATAVERSE_ORIGIN),
    alias: await read(MIRAGE_DATAVERSE_ORIGIN + '/api/data/v9.2/WhoAmI', 'https://contoso.example.test/'),
    api: await read(API_URL + '/data', API_AUDIENCE),
    header: IDENTITY_HEADER,
    names: Object.keys(process.env).filter((key) => /^(IDENTITY_|IMDS_|AZURE_)/.test(key)).sort(),
  }));
}).listen(Number(PORT), '127.0.0.1', () => fs.writeFileSync('worker.txt', PORT));`;

const dataverse = (mode) => ({
  enabled: true,
  port: 0,
  tds: { enabled: false },
  managedIdentity: { mode, resourceAliases: ['https://contoso.example.test'] },
  managedIdentities: [
    { clientId: FIRST, displayName: 'First worker', roles: ['System Administrator'] },
    { clientId: SECOND, displayName: 'Second worker', roles: ['System Administrator'] },
  ],
  applications: [{ appId: API_APP, displayName: 'Contoso API' }],
});

async function launch(t, mode, managedIdentity, { settings = dataverse(mode) } = {}) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-identity-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  await fs.writeFile(path.join(dir, 'api.mjs'), api);
  await fs.writeFile(path.join(dir, 'worker.mjs'), worker);
  const env = { API_AUDIENCE: 'api://' + API_APP };
  const companionServices = parseSetting(
    'companionServices',
    [
      { name: 'api', command: [process.execPath, 'api.mjs'], port: 0, env },
      {
        name: 'worker',
        command: [process.execPath, 'worker.mjs'],
        port: 0,
        env: { ...env, API_URL: '${api.origin}' },
        managedIdentity,
      },
    ],
    { base: dir },
  );
  const app = ownedClose(
    t,
    await createSimulator({
      runtime: { kind: 'dataverse-api' },
      projectRoot: dir,
      watch: false,
      port: 0,
      stateFile: path.join(dir, 'state.json'),
      dataverse: settings,
      companionServices,
    }),
  );
  return { app, dir };
}

const NAMES = {
  appservice: ['IDENTITY_ENDPOINT', 'IDENTITY_HEADER'],
  imds: ['AZURE_POD_IDENTITY_AUTHORITY_HOST', 'IMDS_ENDPOINT'],
  arc: ['IDENTITY_ENDPOINT', 'IMDS_ENDPOINT'],
};

for (const [mode, selected] of [
  ['appservice', true],
  ['appservice', SECOND],
  ['imds', SECOND],
  ['arc', SECOND],
])
  test(
    `a companion gets ${mode} tokens for Dataverse and a second local API (${selected})`,
    { timeout: SCENARIO_HANG_GUARD_MS },
    async (t) => {
      const { app, dir } = await launch(t, mode, selected);
      const proof = await (await fetch((await companionOrigin(dir, 'worker')) + '/proof')).json();
      const appid = selected === true ? FIRST : selected;
      assert.deepEqual(proof.names, [...NAMES[mode], ...(selected === true ? [] : ['AZURE_CLIENT_ID'])].sort());
      assert.equal(proof.dataverse.status, 200);
      const user = app.store.state.tables.systemuser.find((row) => row.applicationid === appid);
      assert.equal(proof.dataverse.body.UserId, user.systemuserid);
      assert.deepEqual(proof.alias, proof.dataverse);
      // The sibling that did not opt in has no identity variable.
      assert.deepEqual(proof.api, { status: 200, body: { aud: 'api://' + API_APP, appid, identity: [] } });
      if (mode !== 'appservice') return;
      assert.match(proof.header, /^[0-9a-f]{48}$/);
      assert.equal(JSON.stringify(app.store.state).includes(proof.header), false);
      const { managedIdentity } = await (await fetch(app.url + '/_sim/api/state')).json().then((s) => s.dataverse);
      assert.equal(managedIdentity.header, null);
      for (const route of ['state', 'status', 'trace/export', 'dataverse?summary=1']) {
        const answer = await fetch(`${app.url}/_sim/api/${route}`);
        assert.equal(answer.status, 200, route);
        assert.equal((await answer.text()).includes(proof.header), false, route);
      }
    },
  );

test('managedIdentity needs a known identity and the local Dataverse listener', async (t) => {
  await assert.rejects(launch(t, 'appservice', API_APP), /requires an identity of dataverse\.managedIdentities/);
  await assert.rejects(
    launch(t, 'appservice', true, { settings: { ...dataverse('appservice'), managedIdentities: [] } }),
    /requires an identity of dataverse\.managedIdentities/,
  );
});

test('managedIdentity accepts true or a client ID and owns the variables it sets', () => {
  const parse = (options) =>
    parseSetting('profiles', {
      team: { companionServices: [{ name: 'worker', command: ['node'], port: 0, ...options }] },
    }).team.companionServices[0];
  assert.equal(parse({ managedIdentity: true }).managedIdentity, true);
  assert.equal(parse({ managedIdentity: FIRST }).managedIdentity, FIRST);
  for (const managedIdentity of [undefined, false])
    assert.equal(Object.hasOwn(parse({ managedIdentity }), 'managedIdentity'), false);
  for (const managedIdentity of ['worker', 1, null, {}])
    assert.throws(() => parse({ managedIdentity }), /managedIdentity must be true or the client ID/);
  assert.throws(
    () => parse({ managedIdentity: true, env: { azure_client_id: FIRST } }),
    /managedIdentity sets azure_client_id/,
  );
  assert.throws(
    () => parse({ managedIdentity: true, passEnv: ['IDENTITY_HEADER'] }),
    /managedIdentity sets IDENTITY_HEADER/,
  );
  assert.deepEqual(parse({ passEnv: ['AZURE_CLIENT_ID'] }).passEnv, ['AZURE_CLIENT_ID']);
});

test('resourceAliases takes distinct http(s) URLs', () => {
  const parse = (resourceAliases) => dataverseSettings({ managedIdentity: { resourceAliases } }).managedIdentity;
  assert.deepEqual(parse(['https://contoso.example.test/']), {
    mode: 'appservice',
    resourceAliases: ['https://contoso.example.test/'],
  });
  for (const value of ['https://a.example.test', [1], ['contoso'], ['api://contoso'], ['https://u:p@a.example.test']])
    assert.throws(() => parse(value), /resourceAliases/);
  for (const value of [['https://a.example.test?x=1'], ['https://a.example.test', 'https://A.example.test/']])
    assert.throws(() => parse(value), /resourceAliases/);
});

// @test-kind security: the identity header is a credential and stays out of companion diagnostics, logs and traces
test('the identity header is masked in companion stderr, log text and trace payloads', () => {
  const secret = 'ab'.repeat(24);
  const stream = new PassThrough();
  const app = { captureStderr: true, devServer: { env: { IDENTITY_HEADER: secret } } };
  const capture = captureCompanionStderr(app, stream, [app], []);
  stream.write(`failed with ${secret}\n`);
  assert.equal(capture.text(), 'failed with [redacted]');
  capture.detach();
  stream.end();
  for (const text of [`X-IDENTITY-HEADER: ${secret}`, `IDENTITY_HEADER=${secret}`])
    assert.equal(auditText(text).includes(secret), false, text);
  for (const name of ['X-IDENTITY-HEADER', 'x-identity-header', 'IDENTITY_HEADER'])
    assert.equal(JSON.stringify(redactPayload({ headers: { [name]: secret } })).includes(secret), false, name);
});
