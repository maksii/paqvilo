// @test-kind observation: recorded live 2026-12-22, four runs: an UpdateMultiple that names a row twice with the state column, through the Web API and through IOrganizationService in a synchronous PostOperation step on another table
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

test('Web API: a repeated row keeps the columns of its first entry and the state of its last', async (t) => {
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
test('IOrganizationService in a PostOperation step on another table: the same row is left', async (t) => {
  for (const [what, entries, expected] of RECORDED) {
    const f = await readFixture(t, site());
    const user = f.store.state.tables.systemuser.find((row) => String(row.applicationid ?? '').toLowerCase() === ADMIN);
    let ran = 0;
    const handlers = new Map([
      [
        STEP,
        () => {
          ran++;
          dispatchSdkCall({
            store: f.store,
            profile: {
              userId: user.systemuserid,
              evidence: 'Invented fixture',
              grants: [{ entity: 'x_item', operations: ['read', 'update'] }],
              bulkTables: [
                {
                  entity: 'x_item',
                  tableType: 'standard',
                  evidence: 'Invented fixture',
                  messages: ['UpdateMultiple'],
                },
              ],
            },
            message: {
              userId: user.systemuserid,
              method: 'UpdateMultiple',
              arguments: [{ $type: 'EntityCollection', entityName: 'x_item', entities: entries.map(sdkEntity) }],
            },
          });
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

// @test-kind contract: a SOAP UpdateMultiple runs the Web API message, so the recorded rule applies to it
test('SOAP: the same row is left', async (t) => {
  const option = (value) => valueEl('a:OptionSetValue', `<a:Value>${value}</a:Value>`);
  const entity = (entry) =>
    `<a:Entity><a:Attributes>${Object.entries(entry)
      .map(([name, value]) => pair(name, STATE[name] ? option(value) : str(value)))
      .join('')}</a:Attributes><a:Id>${ITEM}</a:Id><a:LogicalName>x_item</a:LogicalName></a:Entity>`;
  for (const [what, entries, expected] of RECORDED) {
    const client = await start(t);
    const targets = valueEl(
      'a:EntityCollection',
      `<a:Entities>${entries.map(entity).join('')}</a:Entities><a:EntityName>x_item</a:EntityName>`,
    );
    const answer = await client.soap(
      'Execute',
      execute('OrganizationRequest', 'UpdateMultiple', [pair('Targets', targets)]),
    );
    assert.equal(answer.status, 200, `${what}: ${answer.text}`);
    assert.deepEqual(stored(client.rows('x_item')), expected, what);
  }
});

// @test-kind unproven: entries that set different columns were not recorded; the first entry supplies every column but the state, the simplest rule that explains the recordings
test('a column only a later entry sets is not written, and a state only a middle entry sets is', async (t) => {
  const client = await start(t);
  const answer = await updateMultiple(client.organization, [
    { x_name: 'first' },
    { statecode: 1, statuscode: 2 },
    { x_note: 'third' },
  ]);
  assert.equal(answer.status, 204, answer.text);
  assert.deepEqual(stored(client.rows('x_item')), ['first', 1, 2]);
  assert.equal(client.rows('x_item').find((row) => row.x_itemid === ITEM).x_note, 'before');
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
    { of: 'x_item', severity: 'warning', rows: 1, repeatedTargets: 2, ignoredColumns: ['x_name', 'x_note'] },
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
