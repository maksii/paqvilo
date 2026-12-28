// @test-kind observation: recorded live 2026-12-22, two equal runs each: an UpdateMultiple that names a row twice with the state column, through the Web API and through IOrganizationService in a synchronous PostOperation step on another table, and through the Web API with different columns, with a state in the first, the middle or the last entry only, with one of the two state columns, with a state and its reason before another reason, with one entry and with steps on both messages, and an UpsertMultiple that names an existing and a new row twice
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { pluginCatalogue } from '../lib/exported-plugins.mjs';
import { executeBulkRecords } from '../lib/plugin-bulk.mjs';
import { dispatchSdkCall } from '../lib/plugin-clr.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { startPortalAndDataverse } from './portal-dataverse-site-fixture.mjs';
import { ADMIN, readFixture } from './read-projection-fixture.mjs';
import { execute, pair, str, valueEl } from './support/soap-requests.mjs';

const id = (kind, n = 1) => `${kind}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [ITEM, OTHER, STEP] = [id(2), id(2, 2), id(3)];
const text = { dataverseType: 'nvarchar' };
const table = (name, fields = {}) => ({
  logicalName: name,
  entitySet: `${name}s`,
  idColumn: `${name}id`,
  nameColumn: 'x_name',
  fields: { x_name: text, ...fields },
  relationships: {},
});
const site = () => ({
  mappings: {
    x_item: table('x_item', {
      x_note: text,
      statecode: {
        dataverseType: 'state',
        options: [
          { value: 0, label: 'Active' },
          { value: 1, label: 'Inactive' },
        ],
      },
      statuscode: {
        dataverseType: 'status',
        options: [
          { value: 1, label: 'Active', state: 0 },
          { value: 2, label: 'Inactive', state: 1 },
          { value: 3, label: 'Waiting', state: 0 },
        ],
      },
    }),
    x_trigger: table('x_trigger'),
  },
  tables: {
    x_item: [ITEM, OTHER].map((key) => ({
      x_itemid: key,
      x_name: 'before',
      x_note: 'before',
      statecode: 0,
      statuscode: 1,
    })),
    x_trigger: [],
  },
});
const active = (name) => ({ x_name: name, statecode: 0, statuscode: 1 });
const inactive = (name) => ({ x_name: name, statecode: 1, statuscode: 2 });
// [what, the entries of one row, the row afterwards as [name, statecode, statuscode]]
const RECORDED = [
  ['two names', [{ x_name: 'first' }, { x_name: 'second' }], ['first', 0, 1]],
  ['inactive, then active', [inactive('first inactive'), active('second active')], ['first inactive', 0, 1]],
  ['active, then inactive', [active('first active'), inactive('second inactive')], ['first active', 1, 2]],
];
const stored = (rows) => {
  const row = rows.find((item) => item.x_itemid === ITEM);
  return [row.x_name, row.statecode, row.statuscode];
};

const updateMultiple = (send, entries) =>
  send('POST', 'x_items/Microsoft.Dynamics.CRM.UpdateMultiple', {
    Targets: entries.map((entry) => ({ '@odata.type': 'Microsoft.Dynamics.CRM.x_item', x_itemid: ITEM, ...entry })),
  });
const start = (t) => startPortalAndDataverse(t, { webApi: { x_item: 'x_name' }, initial: site() });

test('Web API: a repeated row keeps the first value of a column and the state of its last entry', async (t) => {
  for (const [what, entries, expected] of RECORDED) {
    const client = await start(t);
    const answer = await updateMultiple(client.organization, entries);
    assert.equal(answer.status, 204, `${what}: ${answer.text}`);
    assert.deepEqual(stored(client.rows('x_item')), expected, what);
  }
});

const STATE = { statecode: 'OptionSetValue', statuscode: 'OptionSetValue' };
const sdkEntity = (attributes) => ({
  $type: 'Entity',
  logicalName: 'x_item',
  id: ITEM,
  attributes: Object.fromEntries(
    Object.entries(attributes).map(([name, value]) => [name, STATE[name] ? { $type: STATE[name], value } : value]),
  ),
});
const sdkUpdateMultiple = (store, entries) => {
  const { systemuserid: userId } = store.state.tables.systemuser.find(
    (row) => String(row.applicationid ?? '').toLowerCase() === ADMIN,
  );
  return dispatchSdkCall({
    store,
    profile: {
      userId,
      evidence: 'Invented fixture',
      grants: [{ entity: 'x_item', operations: ['read', 'update'] }],
      bulkTables: [
        { entity: 'x_item', tableType: 'standard', evidence: 'Invented fixture', messages: ['UpdateMultiple'] },
      ],
    },
    message: {
      userId,
      method: 'UpdateMultiple',
      arguments: [{ $type: 'EntityCollection', entityName: 'x_item', entities: entries.map(sdkEntity) }],
    },
  });
};
test('IOrganizationService in a PostOperation step on another table: the same row is left', async (t) => {
  for (const [what, entries, expected] of RECORDED) {
    const f = await readFixture(t, site());
    let ran = 0;
    const handlers = new Map([
      [
        STEP,
        () => {
          ran++;
          sdkUpdateMultiple(f.store, entries);
        },
      ],
    ]);
    const steps = [
      {
        id: STEP,
        enabled: true,
        entity: 'x_trigger',
        message: 'Create',
        stage: 40,
        rank: 1,
        mode: 0,
        supportedDeployment: 0,
        filteringAttributes: [],
        images: [],
        typeName: 'Invented.RepeatedTargets',
        assemblyId: 'invented',
      },
    ];
    const items = pluginCatalogue({ plugins: { steps }, handlers, overrides: {}, runtimes: new Map() });
    const backend = await createOrganizationBackend({ store: f.store, items: () => items, handlers });
    ownedFixture(t).add(() => backend.close());
    const answer = await f.request('POST', '/x_triggers', { x_name: 'go' });
    assert.equal(answer.status, 201, `${what}: ${await answer.text()}`);
    assert.equal(ran, 1);
    assert.deepEqual(stored(f.store.state.tables.x_item), expected, what);
  }
});

const option = (value) => valueEl('a:OptionSetValue', `<a:Value>${value}</a:Value>`);
const soapEntity = (entry) =>
  `<a:Entity><a:Attributes>${Object.entries(entry)
    .map(([name, value]) => pair(name, STATE[name] ? option(value) : str(value)))
    .join('')}</a:Attributes><a:Id>${ITEM}</a:Id><a:LogicalName>x_item</a:LogicalName></a:Entity>`;
const soapUpdateMultiple = (client, entries) => {
  const targets = valueEl(
    'a:EntityCollection',
    `<a:Entities>${entries.map(soapEntity).join('')}</a:Entities><a:EntityName>x_item</a:EntityName>`,
  );
  return client.soap('Execute', execute('OrganizationRequest', 'UpdateMultiple', [pair('Targets', targets)]));
};

// @test-kind contract: a SOAP UpdateMultiple runs the Web API message, so the recorded rule applies to it
test('SOAP: the same row is left', async (t) => {
  for (const [what, entries, expected] of RECORDED) {
    const client = await start(t);
    const answer = await soapUpdateMultiple(client, entries);
    assert.equal(answer.status, 200, `${what}: ${answer.text}`);
    assert.deepEqual(stored(client.rows('x_item')), expected, what);
  }
});

test('the columns of all entries are merged, the first value stays and a state only a middle entry sets is dropped', async (t) => {
  const client = await start(t);
  const answer = await updateMultiple(client.organization, [
    { x_name: 'first' },
    { statecode: 1, statuscode: 2 },
    { x_note: 'third', x_name: 'third' },
  ]);
  assert.equal(answer.status, 204, answer.text);
  assert.deepEqual(stored(client.rows('x_item')), ['first', 0, 1]);
  assert.equal(client.rows('x_item').find((row) => row.x_itemid === ITEM).x_note, 'third');
});

test('a row named twice runs one UpdateMultiple step and two Update steps', async (t) => {
  const f = await readFixture(t, site());
  const ran = [];
  const step = (n, message) => ({
    id: id(5, n),
    enabled: true,
    entity: 'x_item',
    message,
    stage: 40,
    rank: 1,
    mode: 0,
    supportedDeployment: 0,
    filteringAttributes: [],
    images: [],
    typeName: `Invented.${message}`,
    assemblyId: 'invented',
  });
  const steps = [step(1, 'UpdateMultiple'), step(2, 'Update')];
  const handlers = new Map(steps.map((item) => [item.id, () => void ran.push(item.message)]));
  const items = pluginCatalogue({ plugins: { steps }, handlers, overrides: {}, runtimes: new Map() });
  const backend = await createOrganizationBackend({ store: f.store, items: () => items, handlers });
  ownedFixture(t).add(() => backend.close());
  const answer = await f.request('POST', '/x_items/Microsoft.Dynamics.CRM.UpdateMultiple', {
    Targets: [{ x_name: 'first' }, { x_note: 'second' }].map((entry) => ({
      '@odata.type': 'Microsoft.Dynamics.CRM.x_item',
      x_itemid: ITEM,
      ...entry,
    })),
  });
  assert.equal(answer.status, 204, await answer.text());
  assert.deepEqual(ran, ['UpdateMultiple', 'Update', 'Update']);
  const row = f.store.state.tables.x_item.find((item) => item.x_itemid === ITEM);
  assert.deepEqual([row.x_name, row.x_note], ['first', 'second']);
});

const noteOf = (rows) => rows.find((row) => row.x_itemid === ITEM).x_note;

test('a state only the first entry sets is dropped while its other columns are written', async (t) => {
  const client = await start(t);
  const answer = await updateMultiple(client.organization, [inactive('first'), { x_note: 'second' }]);
  assert.equal(answer.status, 204, answer.text);
  assert.deepEqual([...stored(client.rows('x_item')), noteOf(client.rows('x_item'))], ['first', 0, 1, 'second']);
});

test('a state only the last entry sets fails the request and writes nothing', async (t) => {
  for (const entries of [
    [{ x_name: 'first' }, { statecode: 1, statuscode: 2 }],
    [{ x_name: 'first' }, { x_note: 'second' }, inactive('third')],
  ]) {
    const client = await start(t);
    const other = { x_itemid: OTHER, x_name: 'other' };
    const answer = await updateMultiple(client.organization, [other, ...entries]);
    assert.deepEqual(failure(answer), NO_STATE);
    const rows = client.rows('x_item');
    assert.deepEqual([...stored(rows), noteOf(rows)], ['before', 0, 1, 'before']);
    assert.equal(rows.find((row) => row.x_itemid === OTHER).x_name, 'before');
  }
});

test('an UpdateMultiple with one entry deactivates its row', async (t) => {
  const client = await start(t);
  const answer = await updateMultiple(client.organization, [inactive('only')]);
  assert.equal(answer.status, 204, answer.text);
  assert.deepEqual(stored(client.rows('x_item')), ['only', 1, 2]);
});

const failure = ({ status, text: body }) => {
  const { code, message } = JSON.parse(body).error;
  return [status, code, message];
};
const NO_STATE = [400, '0x80048408', `-1 is not a valid state code on x_item with Id ${ITEM}.`];
const WRONG_STATUS = [
  400,
  '0x80048408',
  `2 is not a valid status code for state code x_itemState.Active on x_item with Id ${ITEM}.`,
];

test('a reason alone in the last entry has the first reason checked against the stored state, and a statecode fails', async (t) => {
  for (const [entries, expected] of [
    [[{ x_name: 'first' }, { statuscode: 2 }], WRONG_STATUS],
    [[{ statecode: 1, statuscode: 2 }, { statuscode: 2 }], WRONG_STATUS],
    [[{ statecode: 1, statuscode: 2 }, { statuscode: 1 }], WRONG_STATUS],
    [[{ statuscode: 2 }], WRONG_STATUS],
    [[{ x_name: 'first' }, { statecode: 1 }], NO_STATE],
    [
      [{ x_name: 'first' }, { statuscode: 1 }],
      ['first', 0, 1],
    ],
    [[{ statecode: 1 }], ['before', 1, 2]],
  ]) {
    const client = await start(t);
    const other = { x_itemid: OTHER, x_name: 'other' };
    const answer = await updateMultiple(client.organization, [other, ...entries]);
    const refused = expected[0] === 400;
    if (refused) assert.deepEqual(failure(answer), expected, JSON.stringify(entries));
    else assert.equal(answer.status, 204, answer.text);
    const rows = client.rows('x_item');
    assert.deepEqual(stored(rows), refused ? ['before', 0, 1] : expected, JSON.stringify(entries));
    assert.equal(rows.find((row) => row.x_itemid === OTHER).x_name, refused ? 'before' : 'other');
  }
});

const LATE_REASON = [{ statecode: 1, statuscode: 2 }, { statuscode: 1 }];

// @test-kind contract: IOrganizationService and SOAP run the Web API message, so the recorded refusal applies to them
test('IOrganizationService and SOAP refuse the first reason too', async (t) => {
  const f = await readFixture(t, site());
  assert.throws(() => sdkUpdateMultiple(f.store, LATE_REASON), { message: WRONG_STATUS[2] });
  assert.deepEqual(stored(f.store.state.tables.x_item), ['before', 0, 1]);

  const client = await start(t);
  const answer = await soapUpdateMultiple(client, LATE_REASON);
  assert.equal(answer.status, 500);
  assert.ok(answer.text.includes(WRONG_STATUS[2]), answer.text);
  assert.deepEqual(stored(client.rows('x_item')), ['before', 0, 1]);
});

// @test-kind contract: a table's reasons may be declared by its Solution metadata only
test('the first reason is checked where only the metadata declares the state columns', async (t) => {
  const { store } = await readFixture(t, site());
  const { statecode, statuscode, ...plain } = store.state.mappings.x_item.fields;
  store.state.mappings.x_item.fields = plain;
  const targets = LATE_REASON.map(sdkEntity);
  const metadata = () => ({ statecode, statuscode });
  const request = { store, entity: 'x_item', operation: 'updatemultiple', identity: { admin: true }, authorize() {} };
  assert.throws(() => executeBulkRecords({ ...request, targets, metadata }), {
    status: 400,
    message: WRONG_STATUS[2],
  });
});

// @test-kind unproven: these mixtures of one and two state columns were not recorded; they follow the rule that explains the recorded ones, by which a statecode in the last entry and an earlier one sets the state and any entry with a reason alone leaves the first reason, and the diagnostics list names what is dropped
test('the diagnostics list names the state columns that a mixture of entries drops', async (t) => {
  for (const [entries, expected, ignored] of [
    [[{ statecode: 1 }, { statuscode: 3 }], [0, 3], ['statecode']],
    [[{ statuscode: 3 }, { x_note: 'second' }], [0, 3], []],
    [[{ statuscode: 3 }, { statuscode: 1 }], [0, 3], ['statuscode']],
    [
      [{ statecode: 0, statuscode: 3 }, { statuscode: 1 }],
      [0, 3],
      ['statecode', 'statuscode'],
    ],
    [[{ statecode: 1 }, { statecode: 0, statuscode: 1 }], [0, 1], ['statecode']],
    [
      [{ statecode: 0, statuscode: 1 }, { statecode: 1 }],
      [1, 2],
      ['statecode', 'statuscode'],
    ],
  ]) {
    const client = await start(t);
    const answer = await updateMultiple(client.organization, entries);
    assert.equal(answer.status, 204, answer.text);
    assert.deepEqual(stored(client.rows('x_item')), ['before', ...expected], JSON.stringify(entries));
    const [finding] = await client.findings('UPDATE_MULTIPLE_TARGET_REPEATED');
    assert.deepEqual(finding.ignoredColumns, ignored, JSON.stringify(entries));
  }
});

// @test-kind contract: a state that a later entry replaces is a dropped value too
test('the diagnostics list names a state that the last entry replaces', async (t) => {
  const client = await start(t);
  await updateMultiple(client.organization, [inactive('same'), active('same')]);
  const [{ ignoredColumns }] = await client.findings('UPDATE_MULTIPLE_TARGET_REPEATED');
  assert.deepEqual(ignoredColumns, ['statecode', 'statuscode']);
});

const upsertMultiple = (send, key, entries) =>
  send('POST', 'x_items/Microsoft.Dynamics.CRM.UpsertMultiple', {
    Targets: entries.map((entry) => ({ '@odata.type': 'Microsoft.Dynamics.CRM.x_item', x_itemid: key, ...entry })),
  });

test('UpsertMultiple writes the columns of both entries of an existing row and refuses a new row named twice', async (t) => {
  const client = await start(t);
  const entries = [{ x_name: 'first' }, { x_note: 'second' }];
  const updated = await upsertMultiple(client.organization, ITEM, entries);
  assert.equal(updated.status, 204, updated.text);
  const rows = client.rows('x_item');
  assert.deepEqual([...stored(rows), noteOf(rows)], ['first', 0, 1, 'second']);
  const created = await upsertMultiple(client.organization, id(2, 3), entries);
  assert.deepEqual(failure(created), [412, '0x80040237', 'A record with matching key values already exists.']);
  assert.equal(client.rows('x_item').length, 2);
});

// @test-kind unproven: UpsertMultiple was recorded with different columns only; its main operation is an UpdateMultiple, so the same column and a state follow that message
test('UpsertMultiple keeps the first value of a column and takes a state as UpdateMultiple does', async (t) => {
  const client = await start(t);
  const answer = await upsertMultiple(client.organization, ITEM, [active('first'), inactive('second')]);
  assert.equal(answer.status, 204, answer.text);
  assert.deepEqual(stored(client.rows('x_item')), ['first', 1, 2]);
  const [{ message, ignoredColumns }] = await client.findings('UPDATE_MULTIPLE_TARGET_REPEATED');
  assert.match(message, /^UpsertMultiple/);
  assert.deepEqual(ignoredColumns, ['statecode', 'statuscode', 'x_name']);
  const late = await upsertMultiple(client.organization, ITEM, [{ x_note: 'third' }, active('third')]);
  assert.deepEqual(failure(late), NO_STATE);
});

// @test-kind contract: the runtime reports the values such a request drops, by column name and without the values
test('the diagnostics list names the table and the ignored columns once per request', async (t) => {
  const client = await start(t);
  const plain = await client.organization('POST', 'x_items/Microsoft.Dynamics.CRM.UpdateMultiple', {
    Targets: [ITEM, OTHER].map((key) => ({
      '@odata.type': 'Microsoft.Dynamics.CRM.x_item',
      x_itemid: key,
      x_name: 'one each',
    })),
  });
  assert.equal(plain.status, 204, plain.text);
  assert.deepEqual(await client.findings('UPDATE_MULTIPLE_TARGET_REPEATED'), []);
  await updateMultiple(client.organization, [
    { x_name: 'same', x_note: 'kept' },
    { x_name: 'same', x_note: 'secret-value', statecode: 1, statuscode: 2 },
    { x_name: 'secret-value' },
  ]);
  const findings = await client.findings('UPDATE_MULTIPLE_TARGET_REPEATED');
  assert.equal(findings.length, 1);
  const [{ table: of, severity, rows, repeatedTargets, ignoredColumns }] = findings;
  assert.deepEqual(
    { of, severity, rows, repeatedTargets, ignoredColumns },
    {
      of: 'x_item',
      severity: 'warning',
      rows: 1,
      repeatedTargets: 2,
      ignoredColumns: ['statecode', 'statuscode', 'x_name', 'x_note'],
    },
  );
  assert.doesNotMatch(JSON.stringify(findings), /secret-value/);
});

// @test-kind contract: the work of an UpdateMultiple grows with its targets, not with their square; counted as reads of the targets' IDs and as list searches
test('UpdateMultiple reads each target a fixed number of times, with and without a repeated row', async (t) => {
  const cost = async (count, repeated) => {
    const initial = site();
    const ids = Array.from({ length: count }, (_, n) => id(4, n + 1));
    initial.tables.x_item = ids.map((key) => ({ x_itemid: key, x_name: 'before', statecode: 0, statuscode: 1 }));
    const { store } = await readFixture(t, initial);
    const identity = { admin: true };
    let reads = 0;
    const entry = (key) => {
      let value = key;
      return {
        $type: 'Entity',
        logicalName: 'x_item',
        attributes: { x_name: 'after' },
        get id() {
          reads++;
          return value;
        },
        set id(next) {
          value = next;
        },
      };
    };
    const targets = (repeated ? [...ids.slice(count / 2), ...ids.slice(count / 2)] : ids).map(entry);
    const { includes } = Array.prototype;
    let long = 0;
    Array.prototype.includes = function (...args) {
      if (this.length >= count / 2) long++;
      return includes.apply(this, args);
    };
    try {
      executeBulkRecords({ store, entity: 'x_item', operation: 'updatemultiple', targets, identity, authorize() {} });
    } finally {
      Array.prototype.includes = includes;
    }
    return { perTarget: reads / count, long };
  };
  for (const repeated of [false, true]) {
    const small = await cost(20, repeated);
    const large = await cost(80, repeated);
    assert.ok(small.perTarget > 0);
    assert.deepEqual(large, { perTarget: small.perTarget, long: 0 }, repeated ? 'repeated' : 'plain');
  }
});
