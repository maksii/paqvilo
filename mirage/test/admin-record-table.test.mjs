// @test-kind contract: how the administration searches, sorts, identifies and edits records and definitions
import test from 'node:test';
import assert from 'node:assert/strict';
import { adminCaller, startAdminHosts } from './support/admin-hosts.mjs';
import {
  canonicalNumber,
  cloneJson,
  comparableNumber,
  compareNumbers,
  parseJson,
  stringifyJson,
} from '../admin/exact-json.mjs';
import { sortRows, valueContains } from '../admin/record-list.mjs';
import { recordBaseline, recordChanges } from '../admin/record-edit.mjs';
import { definitionPatch } from '../admin/definition-edit.mjs';
import { formatRoleNames, parseRoleNames } from '../admin/role-names.mjs';

const ExactNumber = parseJson('9007199254740993').constructor;
const ROWS = [
  '{"x_itemid":"n1","x_name":"one","x_big":9007199254740993,"x_amount":100.10,"x_path":"CONTOSO\\\\alex","ownerid":{"id":"zed","name":"Avery","logical_name":"systemuser"}}',
  '{"x_itemid":"n2","x_name":"say \\"hi\\"","x_big":5,"x_amount":9.5,"ownerid":{"id":"bob","name":"Blair","logical_name":"systemuser"}}',
  '{"x_itemid":"n3","x_name":"three","x_big":9007199254740992,"x_amount":1000}',
];
const initial = () => ({
  version: 1,
  mappings: {
    contact: { entitySet: 'contacts', idColumn: 'contactid' },
    x_item: {
      entitySet: 'x_items',
      idColumn: 'x_itemid',
      fields: {
        x_name: { type: 'string' },
        x_path: { type: 'string' },
        x_big: { type: 'bigint' },
        x_amount: { type: 'money' },
        ownerid: { type: 'owner' },
      },
    },
  },
  tables: { contact: [], x_item: [] },
  permissions: [
    { id: 'read', name: 'Read', entity: 'contact', roles: ['Member'], operations: ['read'], scope: 'global' },
  ],
  plugins: [
    { id: 'rule', entity: 'contact', operations: ['create'], validate: [{ field: 'lastname', required: true }] },
  ],
  presets: {
    unnamed: {
      name: 'Unnamed rows',
      tables: { x_item: [{ x_name: 'A' }, { x_itemid: ' ', x_name: 'B' }], x_unmapped: [{ x_name: 'U' }] },
    },
  },
  settings: {},
  simulator: {
    mode: 'local',
    pageMode: 'local',
    identity: { roles: [] },
    live: {},
    endpoints: [{ id: 'echo', path: '/echo', method: 'GET', status: 200, body: { ok: true } }],
  },
});
const hosts = (t, options) =>
  startAdminHosts(t, {
    portal: { initial: initial(), simulation: { level: 'dry-run' }, ...options },
    standalone: { initial: initial() },
  });

test('the record table is searched by the values a person sees and sorted by value on both hosts', async (t) => {
  for (const { name, call } of await hosts(t)) {
    for (const body of ROWS) assert.equal((await call('POST', '/api/records/x_item', { body })).status, 201, name);
    const ids = async (query) => {
      const answer = await call('GET', `/api/records/x_item?page=1&${new URLSearchParams(query)}`);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      return answer.body.items.map((row) => row.x_itemid).join();
    };
    for (const [search, expected] of [
      ['CONTOSO\\alex', 'n1'],
      ['say "hi"', 'n2'],
      ['9007199254740993', 'n1'],
      ['blair', 'n2'],
      ['x_amount', ''],
      ['DataverseNumeric', ''],
      ['', 'n1,n2,n3'],
    ])
      assert.equal(await ids({ search }), expected, `${name} search ${search}`);
    for (const [sort, order, expected] of [
      ['x_amount', 'asc', 'n2,n1,n3'],
      ['x_amount', 'desc', 'n3,n1,n2'],
      ['x_big', 'asc', 'n2,n3,n1'],
      ['x_big', 'desc', 'n1,n3,n2'],
      ['ownerid', 'asc', 'n1,n2,n3'],
      ['ownerid', 'desc', 'n2,n1,n3'],
      ['x_name', 'asc', 'n1,n2,n3'],
    ])
      assert.equal(await ids({ sort, order }), expected, `${name} sort ${sort} ${order}`);
  }
});

test('a record created with a blank ID gets a generated one on both hosts', async (t) => {
  for (const { name, call } of await hosts(t))
    for (const x_itemid of ['', '  ']) {
      const { status, body } = await call('POST', '/api/records/x_item', { body: { x_itemid, x_name: 'Blank' } });
      assert.equal(status, 201, name);
      assert.match(body.x_itemid, /^[\da-f-]{36}$/);
      assert.equal((await call('GET', `/api/records/x_item/${body.x_itemid}`)).body.x_name, 'Blank');
      assert.equal((await call('DELETE', `/api/records/x_item/${body.x_itemid}`)).status, 204);
    }
});

test('preset rows without an ID get the same one each time and can be changed', async (t) => {
  const [{ sim, call }] = await hosts(t);
  const apply = async () => {
    assert.equal((await call('POST', '/api/presets/unnamed/apply', { body: {} })).status, 200);
    return (await call('GET', '/api/records/x_item?page=1')).body.items;
  };
  const rows = await apply();
  assert.deepEqual(
    rows.map((row) => row.x_name),
    ['A', 'B'],
  );
  assert.equal(new Set(rows.map((row) => row.x_itemid)).size, 2);
  for (const row of rows) assert.match(row.x_itemid, /^[\da-f-]{36}$/);
  const route = `/api/records/x_item/${rows[1].x_itemid}`;
  assert.equal((await call('PATCH', route, { body: { x_name: 'C' } })).status, 200);
  const [unmapped] = (await call('GET', '/api/records/x_unmapped?page=1')).body.items;
  assert.equal((await call('DELETE', `/api/records/x_unmapped/${unmapped.x_unmappedid}`)).status, 204);
  const again = await apply();
  assert.deepEqual(
    again.map((row) => row.x_itemid),
    rows.map((row) => row.x_itemid),
  );
  await sim.store.applyPreset('unnamed');
  assert.deepEqual(
    sim.store.state.tables.x_item.map((row) => row.x_itemid),
    rows.map((row) => row.x_itemid),
  );
});

test('PATCH removes the properties $remove names and keeps the others it does not mention', async (t) => {
  const [{ sim }] = await hosts(t, { simulation: undefined }); // a simulation level confines mapping changes
  // Definitions change only on the administration's own address.
  const call = adminCaller({ url: new URL(sim.adminUrl).origin, csrf: sim.csrf });
  const listed = async (kind, id) => (await call('GET', `/api/${kind}`)).body.find((item) => item.id === id);
  const patch = (route, body) => call('PATCH', `/api/${route}`, { body });
  assert.equal((await patch('plugins/rule', { name: 'Named' })).status, 200);
  assert.ok((await listed('plugins', 'rule')).validate, 'a PATCH without $remove merges');
  assert.equal((await patch('plugins/rule', { $remove: ['validate', 'name'] })).status, 200);
  assert.deepEqual(await listed('plugins', 'rule'), { id: 'rule', entity: 'contact', operations: ['create'] });
  assert.equal((await patch('permissions/read', { $remove: ['roles'] })).status, 200);
  assert.equal((await listed('permissions', 'read')).roles, undefined);
  assert.equal((await patch('endpoints/echo', { $remove: ['body'] })).status, 200);
  assert.equal((await listed('endpoints', 'echo')).body, undefined);
  assert.equal((await patch('mappings/x_item', { $remove: ['fields'] })).status, 200);
  assert.equal((await call('GET', '/api/mappings')).body.find((item) => item.id === 'x_item').fields, undefined);
  assert.equal((await patch('presets/unnamed', { description: 'Kept', $remove: ['tables'] })).status, 200);
  const preset = (await call('GET', '/api/presets/unnamed')).body;
  assert.deepEqual([preset.description, preset.tables, preset.$remove], ['Kept', undefined, undefined]);

  for (const $remove of ['validate', [1], { validate: true }]) {
    const refused = await patch('plugins/rule', { $remove });
    assert.deepEqual([refused.status, refused.body.error.parameter], [400, '$remove']);
  }
  // A required property is still required, and a new entry has nothing to remove.
  assert.equal((await patch('plugins/rule', { $remove: ['entity'] })).status, 400);
  assert.equal((await patch('mappings/x_item', { $remove: ['idColumn'] })).status, 400);
  assert.equal(
    (
      await call('POST', '/api/plugins', {
        body: { id: 'n', entity: 'contact', operations: ['create'], $remove: ['x'] },
      })
    ).status,
    400,
  );
});

test('the editor sends what was removed and refuses another name or ID', () => {
  const rule = { id: 'rule', entity: 'contact', validate: [] };
  const context = { name: 'plugins', id: 'rule', original: rule };
  assert.deepEqual(definitionPatch(context, { entity: 'contact' }), { entity: 'contact', $remove: ['validate'] });
  assert.deepEqual(definitionPatch(context, { ...rule, name: 'New' }), { ...rule, name: 'New' });
  assert.throws(() => definitionPatch(context, { ...rule, id: 'other' }), /Keep the id unchanged/);
  const setting = { name: 'portal-settings', id: 'A/B', original: { name: 'A/B', value: 'on' } };
  assert.deepEqual(definitionPatch(setting, { name: 'A/B', value: 'off' }), { name: 'A/B', value: 'off' });
  assert.deepEqual(definitionPatch(setting, { value: null }), { value: null });
  assert.throws(() => definitionPatch(setting, { name: 'A/C', value: 'on' }), /To rename it, add a new one/);
  const role = { name: 'portal-roles', id: 'r', original: { id: 'r', name: 'Members', value: { name: 'Members' } } };
  const renamed = { id: 'r', name: 'Members', value: { name: 'Readers' } };
  assert.deepEqual(definitionPatch(role, renamed), renamed);
  assert.throws(() => definitionPatch(role, { ...renamed, name: 'Readers' }), /inside value/);
  const access = { name: 'portal-access-rules', id: 'ab-1', original: { id: 'ab-1', value: {} } };
  assert.deepEqual(definitionPatch(access, { id: '{AB-1}', value: {} }), { id: '{AB-1}', value: {} });
  assert.throws(() => definitionPatch(access, { id: 'ab-2', value: {} }), /Keep the id unchanged/);
});

for (const raw of [true, false])
  test(`numbers keep every digit ${raw ? 'with' : 'without'} raw JSON support`, (t) => {
    if (!raw) {
      // Put back as it was defined: an assignment would leave it enumerable for the files that share the process.
      const rawJSON = Object.getOwnPropertyDescriptor(JSON, 'rawJSON');
      t.after(() => Object.defineProperty(JSON, 'rawJSON', rawJSON));
      delete JSON.rawJSON;
    }
    const text =
      '{"a":9007199254740993,"b":[-12345678901234.123456789,1.5],"c":"9007199254740993","d":1e400,"e":"\\"1234567890123456789"}';
    const value = parseJson(text);
    assert.equal(stringifyJson(value), text);
    assert.ok(value.a instanceof ExactNumber && value.b[0] instanceof ExactNumber && value.d instanceof ExactNumber);
    assert.deepEqual([value.b[1], value.c, String(value.a)], [1.5, '9007199254740993', '9007199254740993']);
    assert.equal(typeof parseJson('9007199254740992'), 'number', 'a number JavaScript holds stays one');
    assert.equal(stringifyJson({ a: value.a }, 2), '{\n  "a": 9007199254740993\n}');
    assert.equal(stringifyJson(undefined), undefined);
    for (const invalid of ['{"a":01234567890123456789}', '{"a":1234567890123456789.}', '{"a":9007199254740993,}'])
      assert.throws(() => parseJson(invalid), SyntaxError);
    assert.equal(parseJson('{"__proto__":9007199254740993}').polluted, undefined);
    assert.equal(stringifyJson(cloneJson(value)), text, 'a copy keeps every digit');
    // A file in a record is one string of several megabytes; a quotation mark after two backslashes ends a string.
    const file = `{"n":9007199254740993,"file":"${'aB3/'.repeat(3e6)}\\\\\\"1234567890123456789\\\\","m":-9007199254740993}`;
    assert.ok(stringifyJson(parseJson(file)) === file);
    const mark = '{"n":9007199254740993,"text":"\\u0000exact-number:x"}';
    assert.equal(stringifyJson(parseJson(mark)), mark, 'a text that only looks like a kept number stays a text');
  });

test('a number has one value in all its forms', async () => {
  const stored = (value) => ({ $type: 'DataverseNumeric', numericType: 'Decimal', value });
  assert.equal(canonicalNumber(stored('100.10')), canonicalNumber(100.1));
  assert.equal(canonicalNumber(new ExactNumber('1.0010e2')), canonicalNumber(100.1));
  assert.equal(canonicalNumber(new ExactNumber('-0.00')), canonicalNumber(0));
  assert.notEqual(canonicalNumber(new ExactNumber('9007199254740993')), canonicalNumber(9007199254740992));
  for (const other of ['100.1', null, undefined, {}, [], Number.NaN]) assert.equal(canonicalNumber(other), null);
  const ordered = ['-9007199254740993', '-2', '0', '1e-400', '0.5', '9007199254740993', '1e400'];
  const comparable = (text) => comparableNumber(parseJson(text));
  for (const [index, text] of ordered.entries())
    for (const [other, right] of ordered.entries())
      assert.equal(Math.sign(compareNumbers(comparable(text), comparable(right))), Math.sign(index - other));
  const mapping = { idColumn: 'id' };
  const server = { id: 'a', big: stored('9007199254740993'), amount: stored('100.10') };
  const page = parseJson('{"id":"a","big":9007199254740993,"amount":100.10}');
  const baseline = (row) => recordBaseline(mapping, row, { big: 1, amount: 1 });
  assert.equal(await baseline(server), await baseline(page), 'the editor and the runtime agree on a record');
  assert.notEqual(await baseline(server), await baseline({ ...page, big: 9007199254740992 }));
  assert.deepEqual(recordChanges({ original: page, mapping }, { ...page, name: 'x' }), { name: 'x' });
});

test('mixed, empty and structured values sort and search predictably', () => {
  const rows = [{ v: 'b' }, { v: null }, { v: 10 }, { v: '' }, { v: 2 }, {}, { v: 'a' }];
  const values = (order) => sortRows(rows, 'v', order).map((row) => row.v);
  assert.deepEqual(values('asc'), [2, 10, 'a', 'b', null, '', undefined]);
  assert.deepEqual(values('desc'), ['b', 'a', 10, 2, null, '', undefined]);
  const lookups = [{ owner: { id: 'z' } }, { owner: { id: 'a', name: 'Zed' } }];
  assert.deepEqual(sortRows(lookups, '_owner_value', 'asc'), [lookups[1], lookups[0]]);
  assert.deepEqual(sortRows([{ v: { value: 2, label: 'B' } }, { v: { value: 1, label: 'C' } }], 'v', 'asc').length, 2);
  assert.equal(valueContains({ secretName: { deep: [null, true, 'Found'] } }, 'found'), true);
  assert.equal(valueContains({ secretName: 'x' }, 'secret'), false);
});

test('role names with commas and quotes survive the text field', () => {
  const known = ['Readers', 'Readers, external', 'Members'];
  assert.equal(formatRoleNames(['Members', 'Readers, external'], known), 'Members, "Readers, external"');
  for (const names of [['Readers', 'external'], ['Readers, external'], known, ['A "b"', ' c '], []])
    assert.deepEqual(parseRoleNames(formatRoleNames(names, known), known), names);
  assert.deepEqual(parseRoleNames('Members, Readers, external', known), ['Members', 'Readers, external']);
  assert.deepEqual(parseRoleNames(' One,, Two ,One,', known), ['One', 'Two']);
  assert.deepEqual(parseRoleNames('"open', known), ['"open']);
});
