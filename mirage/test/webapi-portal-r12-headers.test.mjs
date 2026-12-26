// @test-kind observation: paqvilo-developer webapi-contract-parity dec17-portal response headers on the three hosted sites, each answer cited at its test (r12-spare-query-forms-a-1797704164279, column-permission-all-roles-ab-1797474152362, probe-fields-more-ab-1797630461873, r2-probe-window-ab-1797640660728, spare-more-a-1797629188507, spare-more-b-1797629366534, demo-a-1797475165064, demo-b-1797475483347); invented schema and data, not a replay case
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { ownedFixture, ownedClose, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const R = (n) => `0dec1913-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CRATE = R(1);
const VISITOR = R(9);
const HSTS = 'max-age=31536000; includeSubDomains; preload';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const OBSERVED = {
  webApiReadResponse: 'jsonnet-indented',
  webApiWriteResponse: 'portal-empty-204',
  webApiFileDownload: 'portal-range',
  defaultContentSecurityPolicy: 'platform',
  strictTransportSecurity: HSTS,
  evidence: 'Invented loopback fixture for the dec17-portal response headers.',
};

function settingsYaml() {
  return [
    ['Webapi/x_crate/enabled', 'true'],
    ['Webapi/x_crate/fields', 'x_label,x_weight,x_sheet,x_photo'],
  ]
    .map(([name, value], index) => `- adx_sitesettingid: ${R(200 + index)}\n  adx_name: ${name}\n  adx_value: ${value}`)
    .join('\n');
}

// A JSON.NET portal with one enabled table (a text, a number, a file and an image column) the visitor may change.
async function crateSite(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-r12h-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'website.yml'), `adx_websiteid: ${R(100)}\nadx_name: Crates`);
  await fs.writeFile(path.join(dir, 'sitesetting.yml'), settingsYaml());
  const app = ownedClose(
    t,
    await createSimulator({
      sourceDir: dir,
      stateFile: path.join(dir, 'state.json'),
      watch: false,
      observed: OBSERVED,
      initial: {
        version: 1,
        mappings: {
          x_crate: {
            entitySet: 'x_crates',
            idColumn: 'x_crateid',
            nameColumn: 'x_label',
            fields: {
              x_label: { dataverseType: 'nvarchar' },
              x_weight: { dataverseType: 'int' },
              x_sheet: { dataverseType: 'file' },
              x_photo: { dataverseType: 'image' },
            },
          },
        },
        tables: {
          x_crate: [{ x_crateid: CRATE, x_label: 'First crate', x_weight: 4 }],
          contact: [{ contactid: VISITOR, fullname: 'Invented Visitor' }],
        },
        permissions: [
          {
            id: 'x_crate',
            entity: 'x_crate',
            scope: 'global',
            roles: ['Member'],
            operations: ['read', 'create', 'update', 'delete'],
          },
        ],
        settings: { permissionMode: 'enforce' },
        simulator: { mode: 'local', pageMode: 'local', live: { origin: null }, endpoints: [] },
      },
    }),
  );
  const { cookie } = signInHeaders(app, VISITOR, { roles: ['Member'] });
  const call = async (route, { method = 'GET', body, bytes, headers = {} } = {}) => {
    const json = body === undefined ? {} : { 'content-type': 'application/json' };
    const response = await fetch(app.url + route, {
      method,
      headers: { cookie, Accept: 'application/json', __RequestVerificationToken: app.csrf, ...json, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(bytes === undefined ? {} : { body: bytes }),
    });
    await response.arrayBuffer();
    return { status: response.status, headers: response.headers };
  };
  const upload = (column, name, bytes) =>
    call(`/_api/x_crates(${CRATE})/${column}`, {
      method: 'PUT',
      bytes,
      headers: { 'content-type': 'application/octet-stream', 'x-ms-file-name': name },
    });
  return { app, call, upload };
}

const ID = /\(([0-9a-f-]{36})\)$/;

test('a create and an entity update answer 204 with Location, the record URL on the portal origin', async (t) => {
  // 327 creates and 188 updates on the three sites carry Location <portal origin>/_api/<entity set>(<id>): the record
  // of OData-EntityId with the /_api path instead of /api/data/v9.1 (r12-spare-query-forms-a-1797704164279 setup:plus,
  // column-permission-all-roles-ab-1797474152362).
  const { app, call } = await crateSite(t);
  const created = await call('/_api/x_crates', { method: 'POST', body: { x_label: 'New crate' } });
  assert.equal(created.status, 204);
  const location = created.headers.get('location');
  assert.match(location, ID);
  assert.equal(location, `${app.url}/_api/x_crates(${ID.exec(location)[1]})`);
  // OData-EntityId keeps the Dataverse form (/api/data/v9.1/<set>(<id>)) on the same answers.
  assert.equal(created.headers.get('odata-entityid'), `${app.url}/api/data/v9.1/x_crates(${ID.exec(location)[1]})`);
  const updated = await call(`/_api/x_crates(${CRATE})`, { method: 'PATCH', body: { x_weight: 5 } });
  assert.equal(updated.status, 204);
  assert.equal(updated.headers.get('location'), `${app.url}/_api/x_crates(${CRATE})`);
  // The portal sends no Content-Type on any 204 (974 native 204s on the three sites, among them every create, update and
  // delete above), nor Location on a delete.
  for (const answer of [created, updated]) assert.equal(answer.headers.get('content-type'), null);
  const removed = await call(location.slice(app.url.length), { method: 'DELETE' });
  assert.equal(removed.status, 204);
  assert.equal(removed.headers.get('content-type'), null);
  assert.equal(removed.headers.get('location'), null);
});

test('JSON answers carry the platform policy with a fresh nonce and the front end HSTS, and no X-Content-Type-Options', async (t) => {
  // Every recorded answer of the three sites (74 runs) carries the platform default policy with its own nonce and the
  // front end's Strict-Transport-Security, and none carries X-Content-Type-Options (r12-spare-query-forms-a-1797704164279).
  const { call } = await crateSite(t);
  const nonces = new Set();
  for (const route of [`/_api/x_crates(${CRATE})?$select=x_label`, '/_api/x_crates?$select=x_label']) {
    const read = await call(route);
    assert.equal(read.status, 200, route);
    const policy = read.headers.get('content-security-policy');
    assert.match(policy, /^script-src 'self' .*'nonce-[A-Za-z0-9+/=]+'/, route);
    nonces.add(/'nonce-([^']+)'/.exec(policy)[1]);
    assert.equal(read.headers.get('strict-transport-security'), HSTS, route);
    assert.equal(read.headers.get('x-content-type-options'), null, route);
  }
  assert.equal(nonces.size, 2);
});

test('HEAD and OPTIONS answer 406 with the request id and the response code timing', async (t) => {
  // method-head-entity (demo-a-1797475165064, demo-b-1797475483347) and method-options (spare-more-a-1797629188507,
  // spare-more-b-1797629366534): 406, x-ms-request-id and server-timing "response-code; desc=406".
  const { call } = await crateSite(t);
  for (const method of ['HEAD', 'OPTIONS']) {
    const answer = await call(`/_api/x_crates(${CRATE})`, { method });
    assert.equal(answer.status, 406, method);
    assert.match(answer.headers.get('x-ms-request-id'), /^[0-9a-f-]{36}$/, method);
    assert.equal(answer.headers.get('server-timing'), 'response-code; desc=406', method);
  }
});

test('a $value read answers Allow OPTIONS,GET,HEAD,POST, a file and an image download too', async (t) => {
  // probe-fields-more-ab-1797630461873 and r2-probe-window-ab-1797640660728: the 200 and 206 answers of file, image and
  // number $value reads carry Allow OPTIONS,GET,HEAD,POST and x-ms-request-id.
  const { call, upload } = await crateSite(t);
  const number = await call(`/_api/x_crates(${CRATE})/x_weight/$value`, { headers: { Accept: '*/*' } });
  assert.equal(number.status, 200);
  assert.equal(number.headers.get('allow'), 'OPTIONS,GET,HEAD,POST');
  assert.equal((await upload('x_sheet', 'sheet.txt', Buffer.from('Invented sheet body'))).status, 204);
  assert.equal((await upload('x_photo', 'photo.png', Buffer.from(PNG, 'base64'))).status, 204);
  for (const column of ['x_sheet', 'x_photo']) {
    const read = await call(`/_api/x_crates(${CRATE})/${column}/$value`, { headers: { Accept: '*/*' } });
    assert.equal(read.status, 200, column);
    assert.equal(read.headers.get('allow'), 'OPTIONS,GET,HEAD,POST', column);
    assert.match(read.headers.get('x-ms-request-id'), /^[0-9a-f-]{36}$/, column);
    // The portal-range download sends no Accept-Ranges (probe-fields-more-ab-1797630461873 image-thumbnail-size:full,
    // after.a and after.b).
    assert.equal(read.headers.get('accept-ranges'), null, column);
  }
  // The gateway's 206 carries no x-ms-chunk-size (probe-fields-more-ab-1797630461873 file-range-partial:partial, after.a
  // and after.b).
  const partial = await call(`/_api/x_crates(${CRATE})/x_sheet/$value`, {
    headers: { Accept: '*/*', Range: 'bytes=0-3' },
  });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('allow'), 'OPTIONS,GET,HEAD,POST');
  assert.equal(partial.headers.get('x-ms-chunk-size'), null);
});

test('the front end refuses an unparseable range without the portal headers', async (t) => {
  // probe-fields-more-ab-1797630461873 file-range-partial:unparseable (after.a and after.b): the front end's own 400
  // text/html answer, with neither the policy nor Strict-Transport-Security.
  const { call, upload } = await crateSite(t);
  assert.equal((await upload('x_sheet', 'sheet.txt', Buffer.from('Invented sheet body'))).status, 204);
  const refused = await call(`/_api/x_crates(${CRATE})/x_sheet/$value`, {
    headers: { Accept: '*/*', Range: 'bytes=abc' },
  });
  assert.equal(refused.status, 400);
  assert.match(refused.headers.get('content-type'), /^text\/html/);
  assert.equal(refused.headers.get('strict-transport-security'), null);
  assert.equal(refused.headers.get('content-security-policy'), null);
});

test('a refused ranged file download carries no Server-Timing, the refusal without Range does', async (t) => {
  // r7-spare-config-ab-1797662242300 pages-client-upload-sizes:five-mb-value (Range bytes=0-15) and the 403, 416 and
  // 500 to a GET with Range in probe-fields-more-ab-1797630461873 (runs a and b): Cache-Control no-cache and no
  // Server-Timing; file-column-delete-ab-1797471273137 file-column-delete:value-after (no Range): Server-Timing.
  const { call } = await crateSite(t);
  const route = `/_api/x_crates(${CRATE})/x_sheet/$value`;
  const ranged = await call(route, { headers: { Accept: '*/*', Range: 'bytes=0-3' } });
  const plain = await call(route, { headers: { Accept: '*/*' } });
  assert.equal(ranged.status, 404);
  assert.equal(plain.status, 404);
  assert.equal(ranged.headers.get('server-timing'), null);
  assert.equal(ranged.headers.get('cache-control'), 'no-cache');
  assert.match(ranged.headers.get('x-ms-request-id'), /^[0-9a-f-]{36}$/);
  assert.match(plain.headers.get('server-timing'), /^response-code; desc=404, correlationId; desc=[0-9a-f-]{36}$/);
});
