// @test-kind observation: Direct HTTP probes of JSON Accept parameters and response bytes, using invented loopback rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { install } from '../lib/dataverse-customapi.mjs';
import { exactNumeric } from '../lib/exact-numeric.mjs';
import { contractModuleFixture } from './contract-module-fixture.mjs';
import { specimenApi, ID, API } from './support/specimen-api.mjs';

const key = 'specimens(' + ID + ')';
const none = { accept: 'application/json;odata.metadata=none' };
const full = { accept: 'application/json;odata.metadata=full' };

// @test-kind contract: keep exact money digits on the HTTP record and property paths alongside ordinary scaled numbers.
test('exact money retains its four-place representation when a Number would lose digits', async (t) => {
  const { request } = await specimenApi(t, {
    fields: { price: { dataverseType: 'money', precision: 4 } },
    rows: [{ specimenid: ID, name: 'Exact', price: exactNumeric('-123456789012345.6789', 'Money') }],
  });
  const row = await request(key + '?$select=price');
  assert.equal(row.status, 200);
  assert.match(await row.text(), /"price":-123456789012345\.6789[,}]/);
  const property = await request(key + '/price', { headers: none });
  assert.equal(property.status, 200);
  assert.equal(await property.text(), '{"value":-123456789012345.6789}');
});

// @test-kind contract: retain an exact decimal's original scale on property and row reads.
test('an exact decimal preserves significant digits without adding a trailing zero', async (t) => {
  const { request } = await specimenApi(t, {
    fields: { amount: { dataverseType: 'decimal', precision: 10 } },
    rows: [{ specimenid: ID, name: 'Computed', amount: exactNumeric('2469135780.246913578', 'Decimal') }],
  });
  const row = await request(key + '?$select=amount');
  assert.equal(row.status, 200);
  assert.match(await row.text(), /"amount":2469135780\.246913578[,}]/);
  const property = await request(key + '/amount', { headers: none });
  assert.equal(property.status, 200);
  assert.equal(await property.text(), '{"value":2469135780.246913578}');
});

test('metadata=none removes control fields recursively but preserves concurrency and selected annotations', async (t) => {
  const { request } = await specimenApi(t);
  const r = await request(key + '?$select=quantity&$expand=parts($select=name)', {
    headers: { ...none, prefer: 'odata.include-annotations="*"' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'application/json; odata.metadata=none');
  assert.ok(r.headers.get('etag'));
  const obj = await r.json();
  assert.equal(obj.quantity, 7);
  assert.equal(obj['quantity@OData.Community.Display.V1.FormattedValue'], '7');
  assert.equal(obj.parts[0].name, 'Part');
  assert.doesNotMatch(JSON.stringify(obj), /@odata\.(context|etag|type)"/);
  const list = await request('specimens?$select=quantity&$count=true', { headers: none });
  const result = await list.json();
  assert.equal(result['@odata.count'], 1);
  assert.equal(result['@odata.context'], undefined);
  assert.equal(result.value[0]['@odata.etag'], undefined);
  const err = await request(key + '?$select=inventedMissing', { headers: none });
  assert.equal(err.status, 400);
  assert.equal(err.headers.get('content-type'), 'application/json; odata.metadata=none');
  assert.equal((await err.json()).error.code, '0x80060888');
});

// @test-kind observation: December 2026 v9.2 GET probes with and without an annotation preference, using invented rows.
test('annotation preferences are echoed on successful JSON property and function reads', async (t) => {
  const { request } = await specimenApi(t, {
    fields: { amount: { dataverseType: 'decimal', precision: 4 } },
    rows: [{ specimenid: ID, name: 'Invented', amount: 1.25 }],
  });
  const prefer = 'odata.include-annotations="*"';
  for (const path of [key + '/amount', 'RetrieveVersion()']) {
    for (const headers of [none, full]) {
      const response = await request(path, { headers: { ...headers, prefer } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('preference-applied'), prefer, path);
    }
    const bare = await request(path);
    assert.equal(bare.status, 200);
    assert.equal(bare.headers.get('preference-applied'), null);
  }
  const error = await request(key + '?$select=inventedMissing', { headers: { prefer } });
  assert.equal(error.status, 400);
  assert.equal(error.headers.get('preference-applied'), null);
});

test('HTTP record, property and representation JSON preserve numeric tokens and UTF-16 escapes', async (t) => {
  const { request } = await specimenApi(t, {
    fields: { amount: { dataverseType: 'decimal', precision: 4 }, reading: { dataverseType: 'double' } },
    rows: [{ specimenid: ID, name: 'é 😁', amount: 1.25, price: 2.5, reading: 3 }],
  });
  const r = await request(key + '?$select=name,amount,price,reading');
  const wire = await r.text();
  assert.ok(wire.includes('"name":"\\u00e9 \\ud83d\\ude01"'));
  assert.ok(wire.includes('"amount":1.2500000000'));
  assert.ok(wire.includes('"price":2.5000000000'));
  assert.match(wire, /"reading":3\.0[,}]/);
  const prop = await request(key + '/amount', { headers: none });
  assert.equal(await prop.text(), '{"value":1.2500000000}');
  const change = await request(key + '?$select=amount', {
    method: 'PATCH',
    body: '{"amount":7.125}',
    headers: { ...none, 'content-type': 'application/json', prefer: 'return=representation' },
  });
  assert.equal(change.status, 200);
  const raw = await change.text();
  assert.ok(raw.includes('"amount":7.1250000000'));
  assert.doesNotMatch(raw, /@odata\.(context|etag)/);
  const rawValue = await request(key + '/name/$value', { headers: none });
  assert.equal(await rawValue.text(), 'é 😁');
});

test('full metadata supplies entity identity, EDM types, property types and operation result types', async (t) => {
  const { request, api } = await specimenApi(t);
  const result = await request(key + '?$select=name,amount', { headers: full });
  assert.equal(result.headers.get('content-type'), 'application/json; odata.metadata=full');
  const body = await result.json();
  assert.equal(body['@odata.type'], '#Microsoft.Dynamics.CRM.specimen');
  assert.equal(body['@odata.id'], api.origin + API + key);
  assert.equal(body['@odata.editLink'], key);
  assert.equal(body['specimenid@odata.type'], '#Guid');
  assert.equal(body['amount@odata.type'], '#Decimal');
  assert.equal(body['quantity@odata.type'], undefined);
  const property = await request(key + '/amount', { headers: full });
  assert.equal((await property.json())['@odata.type'], '#Decimal');
  const version = await request('RetrieveVersion()', { headers: full });
  assert.equal((await version.json())['@odata.type'], '#Microsoft.Dynamics.CRM.RetrieveVersionResponse');
});

// @test-kind observation: Dataverse v9.2 standard table collection GET with metadata=full, December 2026. The public collection action precedes the four base-type actions.
test('full metadata advertises collection actions with their concrete or base-type targets', async (t) => {
  const { request, server } = await contractModuleFixture(t, {
    extension: { name: 'customapi', install },
    mappings: {
      specimen: { entitySet: 'specimens', idColumn: 'specimenid', fields: { name: { dataverseType: 'nvarchar' } } },
    },
    tables: { specimen: [{ specimenid: ID, name: 'Invented' }] },
  });
  const ns = 'Microsoft.Dynamics.CRM.';
  for (const [name, bindingtype, entity, isprivate] of [
    ['new_Bulk', 2, 'specimen', false],
    ['new_Private', 2, 'specimen', true],
    ['new_Other', 2, 'account', false],
    ['new_One', 1, 'specimen', false],
  ]) {
    const created = await request('POST', '/customapis', {
      uniquename: name,
      name,
      description: 'Invented action',
      bindingtype,
      boundentitylogicalname: entity,
      isfunction: false,
      isprivate,
    });
    assert.equal(created.status, 201, await created.text());
  }
  const base = server.origin + API + 'specimens/';
  const path = '/specimens?$select=name';
  const page = await (
    await request('GET', path, undefined, { ...full, prefer: 'odata.include-annotations="*"' })
  ).json();
  const actions = (obj) => Object.keys(obj).filter((k) => k.startsWith('#'));
  const expected = ['new_Bulk', 'CreateMultiple', 'DeleteMultiple', 'UpdateMultiple', 'UpsertMultiple'];
  assert.deepEqual(
    actions(page),
    expected.map((name) => '#' + ns + name),
  );
  assert.deepEqual(Object.keys(page).slice(0, 6), ['@odata.context', ...actions(page)]);
  for (const name of expected) {
    const target = base + (name === 'new_Bulk' ? '' : ns + 'crmbaseentity/') + ns + name;
    assert.deepEqual(page['#' + ns + name], { title: name, target });
  }
  assert.deepEqual(actions(page.value[0]), []);
  for (const headers of [none, {}])
    assert.deepEqual(actions(await (await request('GET', path, undefined, headers)).json()), []);
});

// @test-kind contract: advertised bulk links must invoke their standard routes without accepting a base cast for arbitrary operations or keyed rows.
test('clients can follow the cast bulk action URL on the collection', async (t) => {
  const { request, api } = await specimenApi(t);
  const page = await (await request('specimens', { headers: full })).json();
  const ns = 'Microsoft.Dynamics.CRM.';
  const target = page['#' + ns + 'UpdateMultiple'].target;
  const options = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ Targets: [{ '@odata.type': ns + 'specimen', specimenid: ID, quantity: 23 }] }),
  };
  assert.equal((await request(target.slice((api.origin + API).length), options)).status, 204);
  assert.equal((await (await request(key + '?$select=quantity')).json()).quantity, 23);
  for (const path of [
    key + '/' + ns + 'crmbaseentity/' + ns + 'UpdateMultiple',
    'specimens/' + ns + 'crmbaseentity/' + ns + 'Other',
    'specimens/' + ns + 'other/' + ns + 'UpdateMultiple',
  ]) {
    assert.equal((await request(path, options)).status, 404);
  }
});

// @test-kind observation: Direct standard-table collection GETs with and without $count cap an applied page preference at 5000.
test('standard collection echoes its effective page size when the request exceeds the cap', async (t) => {
  const { request } = await specimenApi(t);
  for (const suffix of ['', '&$count=true'])
    for (const size of [0, 1, 5000, 5001, 9000, 10000, 2147483647, 2147483648]) {
      const result = await request('specimens?$select=quantity' + suffix, {
        headers: { Prefer: 'odata.maxpagesize=' + size },
      });
      assert.equal(result.status, size > 2147483647 ? 405 : 200);
      assert.equal(
        result.headers.get('preference-applied'),
        size > 2147483647 ? null : 'odata.maxpagesize=' + Math.min(size, 5000),
      );
      await result.arrayBuffer();
    }
});

// @test-kind observation: Two Dataverse v9.2 captures of a mixed-money collection in both orders, with explicit lookups, paging and a cleared money field.
test('a page takes its implicit money lookup from its first row, including a retained currency', async (t) => {
  const { request, api, store } = await specimenApi(t, {
    fields: { transactioncurrencyid: { dataverseType: 'lookup' } },
    rows: [],
  });
  const lookup = '_transactioncurrencyid_value';
  const formatted = lookup + '@OData.Community.Display.V1.FormattedValue';
  const post = { 'content-type': 'application/json' };
  for (const [i, price] of [null, 7.5, 1.25, null, 2.75].entries()) {
    const body = { name: String(i), ...(price === null ? {} : { price }) };
    const r = await request('specimens', { method: 'POST', headers: post, body: JSON.stringify(body) });
    assert.equal(r.status, 204, await r.text());
  }
  const currency = store.state.tables.transactioncurrency[0].transactioncurrencyid;
  const page = async (route, prefer = 'odata.include-annotations="*"') => {
    const res = await request(route, { headers: { prefer } });
    assert.equal(res.status, 200);
    return res.json();
  };
  const asc = 'specimens?$select=name,price&$orderby=name asc';
  const desc = 'specimens?$select=name,price&$orderby=name desc';
  const omitted = (row) =>
    assert.equal(
      Object.keys(row).some((k) => k.startsWith(lookup)),
      false,
    );
  const values = (p) => p.value.map((row) => row[lookup]);
  (await page(asc)).value.forEach(omitted);
  const reversed = await page(desc);
  const expected = [currency, null, currency, currency, null];
  assert.deepEqual(values(reversed), expected);
  assert.ok(reversed.value[0][formatted]);
  assert.equal(formatted in reversed.value[1], false);
  assert.deepEqual(
    values(await page('specimens?$select=price,' + lookup + '&$orderby=name asc')),
    expected.toReversed(),
  );
  assert.deepEqual(values(await page('specimens?$select=name&$orderby=price desc,name desc')), [
    currency,
    currency,
    currency,
    null,
    null,
  ]);
  const prefer = 'odata.maxpagesize=2';
  const first = await page(asc, prefer);
  first.value.forEach(omitted);
  const second = await page(first['@odata.nextLink'].slice((api.origin + API).length), prefer);
  assert.deepEqual(values(second), [currency, null]);
  const cleared = await request('specimens(' + reversed.value[0].specimenid + ')', {
    method: 'PATCH',
    headers: post,
    body: '{"price":null}',
  });
  assert.equal(cleared.status, 204, await cleared.text());
  const retained = await page(desc);
  assert.equal(retained.value[0].price, null);
  assert.deepEqual(values(retained), expected);
});
