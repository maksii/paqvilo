// @test-kind unproven: native error answers claimed in the header without a capture cited; native behaviour assumed, no capture cited
// Native error answers for bulk actions and If-Match / If-None-Match on PATCH: the status, the Dataverse code and the
// message the platform answers, with no write before the error.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { ensureSecurityModel, createPrincipals } from '../lib/dataverse-security.mjs';
import { dataverseError, parseDataverseRoute, parsePrefer } from '../lib/dataverse-odata.mjs';
import { createRecordHandlers } from '../lib/dataverse-records.mjs';
import { observedConfig } from '../lib/project-config.mjs';
import { contractModuleFixture } from './contract-module-fixture.mjs';
import { createChangeLog } from '../lib/dataverse-changes.mjs';

const ORIGIN = 'http://127.0.0.1:5556';
const VERSION = 'v9.2';
const ORG = '6f1d7c1e-2b3a-4c5d-8e9f-0a1b2c3d4e5f';
const ADMIN_OID = 'aaaaaaaa-0000-4000-8000-000000000001';
const MISSING = '00000000-0000-4000-8000-0000000000ff';
const SETTINGS = {
  organizationId: ORG,
  tenantId: 'tenant-test',
  uniqueName: 'testorg',
  friendlyName: 'Test Org',
  version: '9.2.25041.00000',
  users: [{ objectId: ADMIN_OID, upn: 'admin@example.test', displayName: 'Admin', roles: ['System Administrator'] }],
};
const text = { dataverseType: 'nvarchar' };

function fixtureState() {
  const state = emptyState();
  state.mappings.widget = {
    logicalName: 'widget',
    entitySet: 'widgets',
    idColumn: 'widgetid',
    nameColumn: 'name',
    fields: { name: text, code: text },
  };
  state.tables.widget = [];
  return state;
}

async function setup() {
  const store = new DataStore({ state: fixtureState() });
  await ensureSecurityModel(store, SETTINGS);
  const principals = createPrincipals(store, SETTINGS);
  const handlers = createRecordHandlers({
    store,
    change: (fn) => fn(),
    principals,
    metadataFields: () => undefined,
    changes: createChangeLog(store),
  });
  const admin = principals.byObjectId(ADMIN_OID);
  const send = (method, path, { body, headers = {} } = {}) => {
    const url = new URL(path, ORIGIN);
    return handlers.handle({
      method,
      route: parseDataverseRoute(url.pathname),
      url,
      origin: ORIGIN,
      version: VERSION,
      prefer: parsePrefer(undefined),
      headers,
      body,
      user: admin,
      caller: admin,
      identity: { admin: true, id: admin.systemuserid, systemUserId: admin.systemuserid },
      requestId: 'test',
    });
  };
  return { store, send, admin };
}

// The wire answer: the same envelope the router sends for a thrown error.
async function wire(promise) {
  try {
    const res = await promise;
    assert.fail(`expected an error, got ${res.status}`);
  } catch (error) {
    if (error?.code === 'ERR_ASSERTION') throw error;
    const envelope = dataverseError(error, {
      prefer: parsePrefer(undefined),
      requestId: 'test',
      origin: ORIGIN,
      tenantId: 'tenant-test',
    });
    return { status: envelope.status, code: envelope.body.error.code, message: envelope.body.error.message };
  }
}

const createMultiple = `/api/data/${VERSION}/widgets/Microsoft.Dynamics.CRM.CreateMultiple`;

test('CreateMultiple with an empty Targets array answers 400 0x80040216 and writes nothing', async () => {
  const t = await setup();
  assert.deepEqual(await wire(t.send('POST', createMultiple, { body: { Targets: [] } })), {
    status: 400,
    code: '0x80040216',
    message: 'Custom state is not set for entity type crmbaseentity.',
  });
  assert.equal(t.store.state.tables.widget.length, 0);
});

test('CreateMultiple with a target typed as another table answers 400 0x80040800 before any row is written', async () => {
  const t = await setup();
  const error = await wire(
    t.send('POST', createMultiple, {
      body: {
        Targets: [
          { '@odata.type': 'Microsoft.Dynamics.CRM.widget', name: 'valid' },
          { '@odata.type': 'Microsoft.Dynamics.CRM.gadget', name: 'wrong table' },
        ],
      },
    }),
  );
  assert.deepEqual(error, {
    status: 400,
    code: '0x80040800',
    message:
      "The 'CreateMultiple' method does not support entities of type 'none'. MessageProcessorCache returned MessageProcessor.Empty. ",
  });
  assert.equal(t.store.state.tables.widget.length, 0);
});

test('CreateMultiple accepts targets typed as its own table, with or without the # prefix', async () => {
  const t = await setup();
  const res = await t.send('POST', createMultiple, {
    body: {
      Targets: [
        { '@odata.type': '#Microsoft.Dynamics.CRM.widget', name: 'a' },
        { '@odata.type': 'Microsoft.Dynamics.CRM.widget', name: 'b' },
      ],
    },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.Ids.length, 2);
});

// @test-kind observation: Dataverse v9.2 standard table, December 2026. Empty and mixed collections, with readbacks after each mixed write.
for (const name of ['UpdateMultiple', 'UpsertMultiple']) {
  const action = `/api/data/${VERSION}/widgets/Microsoft.Dynamics.CRM.${name}`;
  const id = '00000000-0000-4000-8000-0000000000aa';

  test(`${name} with an empty Targets array answers 400 0x80040216 and writes nothing`, async () => {
    const t = await setup();
    assert.deepEqual(await wire(t.send('POST', action, { body: { Targets: [] } })), {
      status: 400,
      code: '0x80040216',
      message: 'Custom state is not set for entity type crmbaseentity.',
    });
  });

  test(`${name} with a target typed as another table answers 400 before any row is written`, async () => {
    const t = await setup();
    const created = await t.send('POST', `/api/data/${VERSION}/widgets`, { body: { name: 'Before' } });
    const row = /\(([^()]+)\)$/.exec(created.headers['OData-EntityId'])[1];
    const error = await wire(
      t.send('POST', action, {
        body: {
          Targets: [
            { '@odata.type': 'Microsoft.Dynamics.CRM.widget', widgetid: row, name: 'After' },
            { '@odata.type': 'Microsoft.Dynamics.CRM.gadget', widgetid: id, name: 'wrong table' },
          ],
        },
      }),
    );
    assert.deepEqual(error, {
      status: 400,
      code: name === 'UpsertMultiple' ? '0x80040216' : '0x80040800',
      message:
        name === 'UpsertMultiple'
          ? "System.ArgumentException: The value of the parameter 'Targets' cannot be null or empty."
          : `The '${name}' method does not support entities of type 'none'. MessageProcessorCache returned MessageProcessor.Empty. `,
    });
    assert.equal(t.store.state.tables.widget.length, 1);
    assert.equal(t.store.state.tables.widget[0].name, 'Before');
  });
}

test('PATCH with If-None-Match: * on an existing row answers 412 0x80040237 with the native message', async () => {
  const t = await setup();
  const created = await t.send('POST', `/api/data/${VERSION}/widgets`, { body: { name: 'Old' } });
  const id = /\(([^()]+)\)$/.exec(created.headers['OData-EntityId'])[1];
  const error = await wire(
    t.send('PATCH', `/api/data/${VERSION}/widgets(${id})`, {
      body: { name: 'New' },
      headers: { 'if-none-match': '*' },
    }),
  );
  assert.deepEqual(error, {
    status: 412,
    code: '0x80040237',
    message: 'A record with matching key values already exists.',
  });
  assert.equal(t.store.state.tables.widget[0].name, 'Old');
});

test('PATCH with If-Match: * on a missing row answers 404 0x80040217 worded for the table, and creates nothing', async () => {
  const t = await setup();
  const error = await wire(
    t.send('PATCH', `/api/data/${VERSION}/widgets(${MISSING})`, { body: { name: 'x' }, headers: { 'if-match': '*' } }),
  );
  assert.deepEqual(error, {
    status: 404,
    code: '0x80040217',
    message: `Entity 'widget' With Id = ${MISSING} Does Not Exist`,
  });
  assert.equal(t.store.state.tables.widget.length, 0);
});

// @test-kind observation: December 2026 Dataverse v9.2 standard-table requests with omitted and null Targets returned the same action-specific error.
test('bulk actions distinguish missing Targets from an empty collection', async () => {
  const { send, store } = await setup();
  for (const name of ['CreateMultiple', 'UpdateMultiple', 'UpsertMultiple', 'DeleteMultiple']) {
    const action = createMultiple.replace('CreateMultiple', name);
    for (const body of [{}, { Targets: null }])
      assert.deepEqual(await wire(send('POST', action, { body })), {
        status: 400,
        code: '0x80040203',
        message:
          name === 'UpsertMultiple'
            ? "'Targets' should be one of the parameters for UpsertMultiple."
            : "Required field 'Targets' is missing for RequestName='" + name + "'",
      });
  }
  assert.deepEqual(
    await wire(send('POST', createMultiple.replace('CreateMultiple', 'DeleteMultiple'), { body: { Targets: [] } })),
    {
      status: 400,
      code: '0x80040800',
      message:
        "The 'DeleteMultiple' method does not support entities of type 'none'. MessageProcessorCache returned MessageProcessor.Empty. ",
    },
  );
  assert.equal(store.state.tables.widget.length, 0);
});

// @test-kind observation: December 2026 Dataverse v9.2 standard-table reads after repeated primary IDs showed first update wins and duplicate new IDs fail atomically.
test('bulk upsert classifies repeated primary IDs before applying create or update semantics', async () => {
  const { send, store } = await setup();
  const existing = '10000000-0000-4000-8000-0000000000ab';
  const target = (widgetid, name) => ({ '@odata.type': 'Microsoft.Dynamics.CRM.widget', widgetid, name });
  const write = (name, Targets) => send('POST', createMultiple.replace('CreateMultiple', name), { body: { Targets } });
  assert.equal((await write('CreateMultiple', [target(existing, 'original')])).status, 200);
  assert.equal((await write('UpsertMultiple', [target(existing, 'first'), target(existing, 'last')])).status, 204);
  assert.equal(store.state.tables.widget[0].name, 'first');
  for (const prefix of ['', '/']) {
    const ref = { ...target(existing, 'ignored'), '@odata.id': prefix + `widgets(${existing})` };
    assert.deepEqual(await wire(write('UpsertMultiple', [ref])), {
      status: 400,
      code: '0x80060890',
      message: 'The specified key attributes are not a defined key for the widget entity',
    });
    assert.equal(store.state.tables.widget[0].name, 'first');
  }
  for (const [name, first] of [
    ['CreateMultiple', []],
    ['UpsertMultiple', []],
    ['UpsertMultiple', [target(existing, 'rolled back')]],
  ]) {
    assert.deepEqual(await wire(write(name, [...first, target(MISSING, 'new'), target(MISSING, 'duplicate')])), {
      status: 412,
      code: '0x80040237',
      message: 'A record with matching key values already exists.',
    });
    assert.equal(store.state.tables.widget.length, 1);
    assert.equal(store.state.tables.widget[0].name, 'first');
  }
});

// @test-kind contract: bulk target type overrides must include evidence.
test('bulk target typing is a scoped observation', () => {
  assert.throws(() => observedConfig({ dataverseBulkTargetType: 'required' }), /evidence/);
  assert.throws(
    () => observedConfig({ dataverseBulkTargetType: true, evidence: 'Invented' }),
    /dataverseBulkTargetType/,
  );
  assert.equal(
    observedConfig({ dataverseBulkTargetType: 'inferred', evidence: 'Invented' }).dataverseBulkTargetType,
    'inferred',
  );
});

// @test-kind observation: December 2026 Dataverse v9.2 standard-table bulk requests varying type spelling, position and presence, followed by GETs of each target.
test('required target types validate every item before any bulk write', async (t) => {
  const { mappings, tables } = fixtureState();
  const observed = observedConfig({ dataverseBulkTargetType: 'required', evidence: 'Invented standard table fixture' });
  const { store, request, json } = await contractModuleFixture(t, {
    mappings,
    tables,
    observed,
    extension: { name: 'invented-bulk', install() {} },
  });
  const write = (name, ...Targets) => request('POST', `/widgets/Microsoft.Dynamics.CRM.${name}`, { Targets });
  const type = 'Microsoft.Dynamics.CRM.widget';
  const first = { widgetid: MISSING, name: 'original', '@odata.type': type };
  await json(await write('CreateMultiple', first), 200);
  for (const action of ['CreateMultiple', 'UpdateMultiple', 'UpsertMultiple', 'DeleteMultiple']) {
    const raw = { name: 'blocked', widgetid: MISSING };
    const targets = action === 'UpdateMultiple' ? [{ ...first, name: 'blocked' }, raw] : [raw];
    const { error } = await json(await write(action, ...targets), 400);
    assert.equal(error.code, '0x80048d19');
    assert.match(
      error.message,
      /Entity :'widgets'.*Invalid property 'name' was found in entity 'Microsoft.Dynamics.CRM.crmbaseentity'/,
    );
  }
  const reference = await json(
    await write('UpsertMultiple', { '@odata.id': `widgets(${MISSING})`, widgetid: MISSING }),
    400,
  );
  assert.equal(reference.error.code, '0x80048d19');
  assert.match(reference.error.message, /edmProperty should be CrmEdmStructuralProperty/);
  for (const bad of [null, 'widget', 'CRM.widget', 'Microsoft.Dynamics.CRM.WIDGET']) {
    const { error } = await json(await write('UpdateMultiple', { ...first, name: 'ignored', '@odata.type': bad }), 400);
    assert.equal(error.code, '0x80048d19');
    assert.match(error.message, bad ? /could not be resolved by the model/ : /must be a non-empty string/);
  }
  assert.deepEqual(
    store.tableRows('widget').map((w) => w.name),
    ['original'],
  );
  await json(await write('UpdateMultiple', { '@odata.type': '#' + type, widgetid: MISSING, name: 'accepted' }), 204);
  assert.deepEqual(
    store.tableRows('widget').map((w) => w.name),
    ['accepted'],
  );
});

// @test-kind observation: Dataverse v9.2 December 2026 untyped create, update, upsert and delete, including an untyped second update, with individual GETs after each request.
test('standard HTTP bulk writes reject untyped targets by default and leave all rows unchanged', async (t) => {
  const { mappings, tables } = fixtureState();
  const existing = '10000000-0000-4000-8000-0000000000ab';
  const { request, json } = await contractModuleFixture(t, {
    mappings,
    tables,
    extension: { name: 'invented-bulk', install() {} },
  });
  const write = (name, ...Targets) => request('POST', `/widgets/Microsoft.Dynamics.CRM.${name}Multiple`, { Targets });
  const first = { '@odata.type': 'Microsoft.Dynamics.CRM.widget', widgetid: existing, name: 'original' };
  const second = { ...first, widgetid: MISSING, name: 'second' };
  const read = async () =>
    (await json(await request('GET', '/widgets?$select=widgetid,name&$orderby=name'), 200)).value;
  await json(await write('Create', first, second), 200);
  const before = await read();
  assert.deepEqual(
    before.map((row) => row.name),
    ['original', 'second'],
  );
  for (const [action, targets] of [
    ['Create', [{ name: 'new' }]],
    [
      'Update',
      [
        { ...first, name: 'partial' },
        { widgetid: MISSING, name: 'invalid' },
      ],
    ],
    ['Upsert', [{ widgetid: existing, name: 'changed' }]],
    ['Upsert', [{ name: 'new' }]],
    ['Delete', [{ widgetid: existing }]],
  ]) {
    const { error } = await json(await write(action, ...targets), 400);
    assert.equal(error.code, '0x80048d19');
    assert.deepEqual(await read(), before, action);
  }
});

// @test-kind contract: projects can explicitly keep the legacy untyped Web API target behaviour.
test('inferred mode accepts untyped standard HTTP bulk writes', async (t) => {
  const { mappings, tables } = fixtureState();
  const { request, json, store } = await contractModuleFixture(t, {
    mappings,
    tables,
    observed: observedConfig({ dataverseBulkTargetType: 'inferred', evidence: 'Invented legacy fixture' }),
    extension: { name: 'invented-bulk', install() {} },
  });
  await json(
    await request('POST', '/widgets/Microsoft.Dynamics.CRM.CreateMultiple', { Targets: [{ name: 'legacy' }] }),
    200,
  );
  assert.deepEqual(
    store.tableRows('widget').map((row) => row.name),
    ['legacy'],
  );
});

// @test-kind observation: December 16 2026 v9.2 standard table bulk actions, unknown parameter before and after Targets, selection of the affected record after each request.
test('unexpected bulk parameters fail before the operation and preserve the existing row', async (t) => {
  const { mappings, tables } = fixtureState();
  const { request, json } = await contractModuleFixture(t, {
    mappings,
    tables,
    extension: { name: 'invented-bulk', install() {} },
  });
  const post = (action, body) => request('POST', '/widgets/Microsoft.Dynamics.CRM.' + action, body);
  const target = { '@odata.type': 'Microsoft.Dynamics.CRM.widget', widgetid: MISSING, name: 'original' };
  await json(await post('CreateMultiple', { Targets: [target] }), 200);
  const read = async () => json(await request('GET', `/widgets(${MISSING})?$select=name`), 200);
  const before = await read();
  assert.equal(before.name, 'original');
  const Targets = [{ ...target, name: 'updated' }];
  for (const action of ['UpdateMultiple', 'UpsertMultiple', 'CreateMultiple', 'DeleteMultiple']) {
    for (const body of [
      { Targets, Other: true },
      { Other: true, Targets },
      { Targets, targets: Targets },
      { targets: Targets },
      { TARGETS: Targets },
    ]) {
      const name = Object.keys(body).find((key) => key !== 'Targets');
      const { error } = await json(await post(action, body), 400);
      assert.equal(error.code, '0x80048d19');
      assert.ok(
        error.message.includes(
          `The parameter '${name}' in the request payload is not a valid parameter for the operation '${action}'.`,
        ),
      );
      assert.deepEqual(await read(), before, action);
    }
  }
});

// @test-kind observation: December 16 2026 v9.2 malformed collection, resource and scalar controls on a standard table.
test('bulk payload reader reports malformed collections and items before message dispatch', async (t) => {
  const { mappings, tables } = fixtureState();
  mappings.widget.fields.quantity = { dataverseType: 'int' };
  const { request, json, store } = await contractModuleFixture(t, {
    mappings,
    tables,
    extension: { name: 'invented-bulk', install() {} },
  });
  const type = 'Microsoft.Dynamics.CRM.widget';
  const target = { '@odata.type': type, widgetid: MISSING, name: 'original', quantity: 1 };
  const post = (action, Targets) => request('POST', '/widgets/Microsoft.Dynamics.CRM.' + action, { Targets });
  await json(await post('CreateMultiple', [target]), 200);
  for (const action of ['CreateMultiple', 'UpdateMultiple', 'UpsertMultiple', 'DeleteMultiple']) {
    for (const [input, detail] of [
      [target, /StartObject.*StartArray/],
      ['one', /PrimitiveValue.*'one'/],
      [[{ ...target, '@odata.type': '' }], /type named '' could not be resolved/],
      [
        [{ ...target, '@odata.type': 'Collection(' + type + ')' }],
        /kind 'Collection' instead of the expected kind 'Entity'/,
      ],
      [[{ ...target, quantity: 'xyz' }], /Cannot convert the literal 'xyz' to the expected type 'Edm.Int32'/],
    ]) {
      const { error } = await json(await post(action, input), 400);
      assert.equal(error.code, '0x80048d19', action);
      assert.match(error.message, detail);
    }
  }
  for (const [item, code, detail] of [
    [null, '0x80048d19', /PrimitiveValue.*StartObject/],
    [[], '0x80048d19', /InvalidCastException/],
    [{}, '0x80040216', /Custom state is not set for entity type crmbaseentity/],
    [true, '0x80060888', /segment 'True'/],
    [1, '0x80060888', /segment '1'/],
    ['one', '0x80060888', /segment 'one'/],
  ]) {
    const { error } = await json(await post('UpdateMultiple', [item]), 400);
    assert.equal(error.code, code);
    assert.match(error.message, detail);
  }
  assert.deepEqual(
    store.tableRows('widget').map((row) => row.quantity),
    [1],
  );
});

// @test-kind observation: December 16 2026 v9.2 repeated and missing keys with invalid integers, choices, lengths, annotations and follow-up reads.
test('bulk reader validates every typed row before eliminating duplicates or looking up missing IDs', async (t) => {
  const { mappings, tables } = fixtureState();
  Object.assign(mappings.widget.fields, {
    quantity: { dataverseType: 'int', minValue: -100, maxValue: 100 },
    color: {
      dataverseType: 'picklist',
      options: [
        { value: 1, label: 'Red' },
        { value: 2, label: 'Blue' },
      ],
    },
    code: { dataverseType: 'nvarchar', maxLength: 4 },
  });
  const { request, json } = await contractModuleFixture(t, {
    mappings,
    tables,
    extension: { name: 'invented-bulk', install() {} },
  });
  const post = (action, Targets, extra) =>
    request('POST', '/widgets/Microsoft.Dynamics.CRM.' + action, { Targets, ...extra });
  const id = '10000000-0000-4000-8000-0000000000ab';
  const valid = { '@odata.type': 'Microsoft.Dynamics.CRM.widget', widgetid: id, quantity: 1 };
  await json(await post('CreateMultiple', [valid]), 200);
  const read = async () => json(await request('GET', '/widgets?$select=widgetid,quantity,code,color'), 200);
  const before = await read();
  const changed = { ...valid, quantity: 2 };
  for (const [values, code] of [
    [{ quantity: 'bad' }, '0x80048d19'],
    [{ quantity: 1.5 }, '0x80048d19'],
    [{ quantity: true }, '0x80048d19'],
    [{ quantity: 2147483648 }, '0x80048d19'],
    [{ quantity: 101 }, '0x8004432f'],
    [{ color: 123 }, '0x8004431a'],
    [{ code: 'abcde' }, '0x80044331'],
  ]) {
    const invalid = { ...valid, ...values };
    for (const action of ['UpdateMultiple', 'UpsertMultiple']) {
      for (const targets of [[changed, invalid], [{ ...invalid, widgetid: MISSING }]]) {
        const { error } = await json(await post(action, targets), 400);
        assert.equal(error.code, code, action);
        assert.deepEqual(await read(), before);
      }
    }
  }
  for (const action of ['CreateMultiple', 'DeleteMultiple', 'UpdateMultiple', 'UpsertMultiple']) {
    const { error } = await json(await post(action, [changed, { ...valid, quantity: 'bad' }]), 400);
    assert.equal(error.code, '0x80048d19');
    assert.match(error.message, /Cannot convert the literal 'bad'/);
    assert.deepEqual(await read(), before);
  }
  for (const annotation of ['Targets@odata.type', 'Other@odata.type']) {
    const { error } = await json(await post('UpdateMultiple', [changed], { [annotation]: 'String' }), 400);
    assert.equal(error.code, '0x80048d19');
    assert.match(error.message, /parameter payloads do not support OData property annotations/);
  }
  const badGuid = await json(await post('UpdateMultiple', [{ ...changed, widgetid: 'not-a-guid' }]), 400);
  assert.equal(badGuid.error.code, '0x80048d19');
  assert.match(badGuid.error.message, /Edm.Guid/);
  assert.deepEqual(await read(), before);
  await json(await post('UpdateMultiple', [changed, valid], { '@test.annotation': 'label' }), 204);
  assert.equal((await read()).value[0].quantity, 2);
});

// @test-kind observation: December 16 2026 v9.2 UpdateMultiple and UpsertMultiple with alternate GUID spellings, followed by reads of the canonical ID.
test('standard HTTP bulk actions resolve alternate GUID spellings to the same row', async (t) => {
  const { mappings, tables } = fixtureState();
  const { request, json, store } = await contractModuleFixture(t, {
    mappings,
    tables,
    extension: { name: 'invented-bulk', install() {} },
  });
  const id = 'aa123456-0123-4567-89ab-123456789abc';
  const post = (action, widgetid, name) =>
    request('POST', '/widgets/Microsoft.Dynamics.CRM.' + action, {
      Targets: [{ '@odata.type': 'Microsoft.Dynamics.CRM.widget', widgetid, name }],
    });
  await json(await post('CreateMultiple', id, 'first'), 200);
  let sequence = 0;
  for (const action of ['UpdateMultiple', 'UpsertMultiple']) {
    for (const key of [
      id,
      id.toUpperCase(),
      '{' + id + '}',
      '{' + id.toUpperCase() + '}',
      id.replaceAll('-', ''),
      ' ' + id + ' ',
      '(' + id + ')',
    ]) {
      const next = String(++sequence);
      await json(await post(action, key, next), 204);
      const read = await json(await request('GET', '/widgets(' + id + ')?$select=name'), 200);
      assert.equal(read.name, next);
      assert.equal(store.tableRows('widget').length, 1);
    }
  }
  for (const invalid of [1, true, [id], { id }, '', 'bad']) {
    const { error } = await json(await post('UpdateMultiple', invalid, 'changed'), 400);
    assert.equal(error.code, '0x80048d19');
  }
  assert.deepEqual(
    store.tableRows('widget').map((row) => row.name),
    [String(sequence)],
  );
});
