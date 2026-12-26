// @test-kind contract: single-valued lookup requests keep their HTTP result and persisted data inside a multipart batch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { observedConfig } from '../lib/project-config.mjs';
import { emptyState } from '../lib/data.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';
import { start, ITEM } from './dataverse-b3-fixture.mjs';

function inBatch(send, changeSet = true) {
  return async (method, path, body) => {
    const write = method !== 'GET';
    const atomic = write && changeSet;
    const part = [
      '--batch',
      ...(atomic ? ['Content-Type: multipart/mixed; boundary=changes', '', '--changes'] : []),
      'Content-Type: application/http',
      'Content-Transfer-Encoding: binary',
      ...(atomic ? ['Content-ID: 1'] : []),
      '',
      `${method} /api/data/v9.2/${path} HTTP/1.1`,
      'OData-Version: 4.0',
      ...(write ? ['Content-Type: application/json', '', JSON.stringify(body)] : ['', '']),
      ...(atomic ? ['--changes--'] : []),
      '--batch--',
      '',
    ].join('\r\n');
    const result = await send('POST', '$batch', part, { 'content-type': 'multipart/mixed; boundary=batch' });
    const status = Number(/HTTP\/1\.1 (\d+)/.exec(result.text)?.[1]);
    assert.equal(result.status, status >= 400 ? status : 200, result.text);
    if (status === 204) {
      const body = result.text.indexOf('\r\n\r\n', result.text.indexOf('HTTP/1.1 204'));
      assert.ok(body > 0);
      assert.ok(result.text.startsWith('\r\n--', body + 4), 'no payload before the next MIME boundary');
    }
    const json = result.text.split('\r\n').find((line) => line.startsWith('{'));
    const entityId = /^OData-EntityId: (.+)$/im.exec(result.text)?.[1];
    return { status, json: json && JSON.parse(json), entityId };
  };
}

test('a generated-key POST ignores an empty parent link without discarding its sibling fields', async (t) => {
  const { send } = await start(t);
  const payload = { x_name: 'Demo', 'x_parent@odata.bind': '' };
  const direct = await send('POST', 'x_items', payload);
  assert.equal(direct.status, 204);
  assert.equal(direct.text, '');
  const grouped = await inBatch(send)('POST', 'x_items', payload);
  assert.equal(grouped.status, 204);
  const urls = [direct.headers.get('odata-entityid'), grouped.entityId];
  assert.notEqual(urls[0], urls[1]);
  for (const url of urls) {
    const key = new URL(url).pathname.split('/').at(-1);
    assert.match(key, /^x_items\([0-9a-f-]{36}\)$/);
    const result = await send('GET', key + '?$select=x_name,_x_parentid_value');
    assert.equal(result.status, 200);
    assert.equal(result.json.x_name, payload.x_name);
    assert.equal(result.json._x_parentid_value, null);
  }
});

test('an empty bind still requires a declared navigation property', async (t) => {
  const { send } = await start(t);
  for (const request of [send, inBatch(send)]) {
    const result = await request('POST', 'x_items', { x_name: 'Demo', 'x_unknown@odata.bind': '' });
    assert.equal(result.status, 400);
    assert.equal(result.json.error.code, '0x80048d19');
  }
});

// @test-kind observation: Dataverse v9.2 PP developer captures, 2026-12-21, consumer-100 binds and verify. Readbacks checked independently.
test('empty lookup binds in a create and a subsequent update, with a malformed nonempty control', async (t) => {
  const { send } = await start(t);
  for (const request of [send, inBatch(send), inBatch(send, false)]) {
    const id = crypto.randomUUID();
    const path = `x_children(${id})`;
    const lookup = async () => {
      const result = await send('GET', path + '?$select=_x_itemid_value');
      assert.equal(result.status, 200);
      return result.json._x_itemid_value;
    };
    const bind = (link) => ({ 'x_item@odata.bind': link });
    const create = await request('POST', 'x_children', { x_childid: id, x_name: 'Sample', ...bind('') });
    assert.equal(create.status, 204);
    assert.equal(await lookup(), null);
    assert.equal((await send('PATCH', path, bind(`/x_items(${ITEM})`))).status, 204);
    assert.equal(await lookup(), ITEM);
    const patch = await request('PATCH', path, { x_name: 'Updated', ...bind('') });
    if (request === send) {
      assert.equal(patch.status, 400);
      assert.deepEqual(patch.json.error, {
        code: '0x80060888',
        message:
          'The supplied reference link --  -- is invalid. Expecting a reference link of the form /entityset(key).',
      });
    } else assert.equal(patch.status, 204);
    assert.equal(await lookup(), ITEM);
    const after = await send('GET', path + '?$select=x_name');
    assert.equal(after.json.x_name, request === send ? 'Sample' : 'Updated');
    const badId = crypto.randomUUID();
    const bad = await request('POST', 'x_children', { x_childid: badId, ...bind('/x_items(not-a-guid)') });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error.code, '0x80060888');
    assert.equal(bad.json.error.message, "')' or ',' expected at position 6 in '(not-a-guid)'.");
    assert.equal((await send('GET', `x_children(${badId})`)).status, 404);
  }
});

const terms = Array.from({ length: 16 }, (_, index) => 'term' + String(index + 1).padStart(2, '0'));

function catalog() {
  const state = emptyState();
  const add = (logicalName, lookups, rows) => {
    state.mappings[logicalName] = {
      logicalName,
      entitySet: logicalName + 's',
      idColumn: logicalName + 'id',
      nameColumn: 'name',
      fields: { name: { dataverseType: 'nvarchar' } },
      relationships: {},
    };
    const { fields, relationships } = state.mappings[logicalName];
    for (const [from, entity] of Object.entries(lookups)) {
      fields[from] = { dataverseType: 'lookup', targets: [entity] };
      relationships[from] = { entity, from, to: entity + 'id', many: false };
    }
    state.tables[logicalName] = rows;
  };
  const listid = crypto.randomUUID();
  add('category_list', {}, [{ category_listid: listid, name: 'Shared list' }]);
  const rows = terms.map((name) => ({ name, termid: crypto.randomUUID(), listid }));
  add('term', { listid: 'category_list' }, rows);
  add('widget', Object.fromEntries(terms.map((name) => [name, 'term'])), [
    {
      widgetid: crypto.randomUUID(),
      name: 'Sample',
      ...Object.fromEntries(rows.map(({ name, termid }) => [name, termid])),
    },
  ]);
  return state;
}

async function lookupRequests(t, state, observed) {
  return jsonRequests(
    await signedInDataverse(t, {
      app: '10000000-0000-4000-8000-0000000000d4',
      secret: 'PAQVILO_LOOKUP_REQUESTS_SECRET',
      state,
      observed,
    }),
  );
}

const query = 'widgets?$select=name&$expand=';
const withList = (name) => `${name}($select=name;$expand=listid($select=name))`;

test('multiple expanded lookups each return their nested list in one request', async (t) => {
  const send = await lookupRequests(t, catalog(), observedConfig({ dataverseExpandLimit: 'root' }));
  for (const request of [send, inBatch(send)]) {
    for (const count of [9, 13, 15]) {
      const names = terms.slice(0, count);
      const expanded = names.map(withList);
      const result = await request('GET', query + expanded.join(','));
      assert.equal(result.status, 200, JSON.stringify(result.json?.error));
      assert.equal(result.json.value.length, 1);
      const [row] = result.json.value;
      for (const name of names) {
        assert.equal(row[name].name, name);
        assert.equal(row[name].listid.name, 'Shared list');
      }
    }
    const refused = await request('GET', query + terms.join(','));
    assert.equal(refused.status, 400);
    assert.equal(refused.json.error.code, '0x80040203');
  }
});

// @test-kind contract: platform.QueryLinkEntityLimit also bounds the joins of $expand; a raised limit is not recorded
test('a raised join limit of the organization counts for $expand as for FetchXML', async (t) => {
  const state = catalog();
  state.simulator = { platformOverrides: { QueryLinkEntityLimit: 20, FetchLinkAndFilterLimit: 40 } };
  const send = await lookupRequests(t, state);
  const nested = terms.map(withList);
  for (const request of [send, inBatch(send)]) {
    const twenty = nested.slice(0, 10);
    assert.equal((await request('GET', query + twenty.join(','))).status, 200);
    for (const over of [[...twenty, terms[10]], nested]) {
      const result = await request('GET', query + over.join(','));
      assert.equal(result.status, 400);
      assert.deepEqual(result.json.error, {
        code: '0x8004430d',
        message: 'Number of link entity: 21 exceed limit 20. isReport=False.',
      });
    }
  }
});

// @test-kind observation: Dataverse v9.2 developer captures, 2026-12-21, consumer-100 shapes, shapes2 and same-target.
test('joined collection reads count nested links while a keyed read can project sixteen lookups', async (t) => {
  const state = catalog();
  const id = state.tables.widget[0].widgetid;
  assert.doesNotThrow(() => observedConfig({ dataverseExpandLimit: 'joined' }));
  const send = await lookupRequests(
    t,
    state,
    observedConfig({ dataverseExpandLimit: 'joined', evidence: 'Invented joined query fixture' }),
  );
  const nested = terms.map(withList);
  for (const request of [send, inBatch(send)]) {
    const fifteen = [...nested.slice(0, 7), terms[7]];
    assert.equal((await request('GET', query + fifteen.join(','))).status, 200);
    for (const over of [nested.slice(0, 8), nested.slice(0, 9), terms]) {
      const result = await request('GET', query + over.join(','));
      assert.equal(result.status, 400);
      assert.deepEqual(result.json.error, {
        code: '0x8004430d',
        message: 'Number of link entity: 16 exceed limit 15. isReport=False.',
      });
    }
    const keyed = await request('GET', `widgets(${id})?$select=name&$expand=` + nested.join(','));
    assert.equal(keyed.status, 200);
    assert.equal(keyed.json.term16.listid.name, 'Shared list');
  }
});
