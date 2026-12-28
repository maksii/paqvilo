// @test-kind observation: hosted Power Pages capture (one signed-in session, 2026-12-05, four tables): a collection read without $select whose Webapi/<table>/fields list enables every listed column (lookups as _x_value) answers 200 projected to the listed columns, the context URL naming them; a list naming a lookup only by its logical name answers 403 90040101 naming its _x_value. Further hosted captures of the same day (each read captured two or more times): an empty result keeps the listed columns in its context URL; the keyed read answers #<set>(<listed columns>)/$entity; $select=* answers 403 90040101 "Attribute All Columns in table <table> is not enabled for Web Api."; $select=<column>,<lookup logical name> answers 200 without the lookup and the context (<column>,<lookup logical name>). Restated on the invented F1 replay site.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';
import { F1_CONTACT, F1_ROLE, writeHostedF1Site } from './parity/hosted-f1-fixture-site.mjs';

async function site(t, settings) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'webapi-select-less-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(directory));
  const app = await createSimulator(await writeHostedF1Site(directory, settings));
  ownedFixture(t).add(() => app.close());
  const { cookie } = signInHeaders(app, F1_CONTACT, { roles: [F1_ROLE] });
  return async (address) => {
    const response = await fetch(new URL(address, app.url), { headers: { accept: 'application/json', cookie } });
    return { status: response.status, body: await response.json() };
  };
}

const LISTED = ['pqf1_itemid', 'pqf1_name', 'pqf1_amount', '_pqf1_contact_value'];

test('a select-less collection read returns only the listed columns when the list enables each of them', async (t) => {
  const read = await site(t, {
    'Webapi/pqf1_item/fields': 'pqf1_itemid, pqf1_name,pqf1_amount,pqf1_contact,_pqf1_contact_value',
  });
  const answer = await read('/_api/pqf1_items?$top=3');
  assert.equal(answer.status, 200, JSON.stringify(answer.body.error));
  assert.match(answer.body['@odata.context'], new RegExp(`#pqf1_items\\(${LISTED.join(',')}\\)$`));
  assert.ok(answer.body.value.length > 0);
  for (const row of answer.body.value) {
    const properties = Object.keys(row).filter((key) => !key.includes('@'));
    assert.deepEqual(properties.sort(), [...LISTED].sort(), 'no unlisted column (system lookups included) leaves');
    for (const key of Object.keys(row).filter((name) => name.includes('@') && name !== '@odata.etag'))
      assert.ok(LISTED.includes(key.split('@')[0]), `annotation of a listed column only: ${key}`);
  }
  const filtered = await read('/_api/pqf1_items?$filter=pqf1_amount eq 10');
  assert.equal(filtered.status, 200);
  assert.deepEqual(
    Object.keys(filtered.body.value[0])
      .filter((key) => !key.includes('@'))
      .sort(),
    [...LISTED].sort(),
  );
  // An empty result keeps the listed columns in its context URL.
  const empty = await read('/_api/pqf1_items?$filter=pqf1_amount eq 123456');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.value, []);
  assert.equal(empty.body['@odata.context'], answer.body['@odata.context']);
  // The keyed read names the same columns before /$entity.
  const keyed = await read(`/_api/pqf1_items(${answer.body.value[0].pqf1_itemid})`);
  assert.equal(keyed.status, 200, JSON.stringify(keyed.body.error));
  assert.equal(keyed.body['@odata.context'], `${answer.body['@odata.context']}/$entity`);
  assert.deepEqual(
    Object.keys(keyed.body)
      .filter((key) => !key.includes('@'))
      .sort(),
    [...LISTED].sort(),
  );
  // An explicit selection of an unlisted column keeps its refusal.
  const unlisted = await read('/_api/pqf1_items?$select=pqf1_when');
  assert.equal(unlisted.status, 403);
  assert.equal(unlisted.body.error.code, '90040101');
});

test('$select=* is refused as All Columns and a lookup named beside a column stays in the context URL', async (t) => {
  const read = await site(t, { 'Webapi/pqf1_item/fields': 'pqf1_itemid,pqf1_name,pqf1_amount,pqf1_contact' });
  for (const address of ['/_api/pqf1_items?$select=*', '/_api/pqf1_items?$select=*&$top=1']) {
    const star = await read(address);
    assert.equal(star.status, 403, address);
    assert.deepEqual(star.body.error, {
      code: '90040101',
      message: 'Attribute All Columns in table pqf1_item is not enabled for Web Api.',
    });
  }
  const beside = await read('/_api/pqf1_items?$select=pqf1_name,pqf1_contact&$top=1');
  assert.equal(beside.status, 200, JSON.stringify(beside.body.error));
  assert.match(beside.body['@odata.context'], /#pqf1_items\(pqf1_name,pqf1_contact\)$/);
  assert.deepEqual(
    Object.keys(beside.body.value[0])
      .filter((key) => !key.includes('@'))
      .sort(),
    ['pqf1_itemid', 'pqf1_name'],
  );
  // A name that is no column stays a malformed query.
  const unknown = await read('/_api/pqf1_items?$select=pqf1_name,pqf1_nosuch');
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.error.code, '9004010A');
});

test('a select-less collection read is still refused at a lookup the list names only by its logical name', async (t) => {
  const read = await site(t, { 'Webapi/pqf1_item/fields': 'pqf1_itemid,pqf1_name,pqf1_contact' });
  const answer = await read('/_api/pqf1_items?$top=3');
  assert.equal(answer.status, 403);
  assert.deepEqual(answer.body.error, {
    code: '90040101',
    message: 'Attribute _pqf1_contact_value in table pqf1_item is not enabled for Web Api.',
  });
});
