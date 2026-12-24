// @test-kind security: a row without a stored version answers an ETag that no guess of a hidden value can be checked against outside the runtime, and that still guards a write; Dataverse answers its row version, which holds no content (Learn, "Perform conditional operations using the Web API")
// The ETag of a row that has no versionnumber. Invented schema and values, loopback only.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createSelfSignedCertificate } from '../lib/dataverse-tls.mjs';
import { APPS, startSecuredOrganization } from './support/secured-reads.mjs';

const ITEM = '88888888-8888-4888-8888-888888888801';
const row = (x_secret) => ({ x_itemid: ITEM, x_name: 'Visible', x_secret });
const mappings = {
  x_item: {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    fields: {
      x_name: { dataverseType: 'nvarchar' },
      x_secret: { dataverseType: 'nvarchar', columnMetadata: { isSecured: true } },
    },
  },
};

let organization;
before(async () => {
  organization = await startSecuredOrganization({
    envPrefix: 'PAQ_ROW_VERSION',
    mappings,
    tls: createSelfSignedCertificate(),
    apps: { reader: APPS.customizer },
  });
});
after(() => organization?.close());

const store = (value) =>
  organization.store.transact(() => {
    organization.store.state.tables.x_item = [row(value)];
  });
async function request(method, headers = {}, body) {
  const response = await fetch(`${organization.transport.origin}/api/data/v9.2/x_items(${ITEM})`, {
    method,
    headers: { authorization: `Bearer ${organization.tokens.reader}`, 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}
const read = async () => (await request('GET')).body;

test('the ETag of a row with a hidden column cannot be computed from a guess of its value', async () => {
  await store('4711');
  const answer = await read();
  assert.equal(answer.x_secret, null);
  const etag = answer['@odata.etag'];
  assert.match(etag, /^W\/"\d+"$/);
  const digest = createHash('sha256')
    .update(JSON.stringify(row('4711')))
    .digest('hex');
  assert.notEqual(etag, `W/"${Number.parseInt(digest.slice(0, 13), 16)}"`);
  // The same row in another Mirage process has another ETag.
  const script = `import { DataStore, emptyState } from ${JSON.stringify(new URL('../lib/data.mjs', import.meta.url).href)};
process.stdout.write(new DataStore({ state: emptyState() }).etag(${JSON.stringify(row('4711'))}));`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script]);
  assert.match(stdout, /^W\/"\d+"$/);
  assert.notEqual(organization.store.etag(row('4711')), stdout);
});

test('the ETag of a row without a stored version still guards a write', async () => {
  await store('4711');
  const { '@odata.etag': etag } = await read();
  assert.equal((await read())['@odata.etag'], etag);
  await store('4712');
  const changed = (await read())['@odata.etag'];
  assert.notEqual(changed, etag);
  const stale = await request('PATCH', { 'if-match': etag }, { x_name: 'Stale' });
  assert.deepEqual([stale.status, stale.body.error.code], [412, '0x80060882']);
  assert.equal((await request('PATCH', { 'if-match': changed }, { x_name: 'Current' })).status, 204);
  assert.equal((await read()).x_name, 'Current');
});
