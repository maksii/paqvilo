// Simulated Dataverse auditing: seeding, enablement, audit actions, impersonation, the
// history functions and their privileges.
// @test-kind unproven: local model of Dataverse auditing; the shapes follow the Audit table reference, no native capture is cited
import test from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataStore, emptyState } from '../lib/data.mjs';
import { AUDIT_ACTION, install, recordUserAccess, reset, writeAudit } from '../lib/dataverse-audit.mjs';
import { DataError } from '../lib/data-error.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { createOrganizationRuntime } from '../lib/dataverse-organization.mjs';
import { privilegeDeniedError, uuidV5 } from '../lib/dataverse-security.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const ORG = '6f1d7c1e-2b3a-4c5d-8e9f-0a1b2c3d4e5f';
const ORIGIN = 'http://127.0.0.1:5555';
const VERSION = 'v9.2';
const USER = 'aaaaaaaa-0000-4000-8000-000000000001';
const CALLER = 'aaaaaaaa-0000-4000-8000-000000000002';
const CLOCK = Date.UTC(2026, 9, 19, 9, 0, 0);
const IDENTITY = { admin: true, id: USER, systemUserId: USER };
const READ = ['prvReadRecordAuditHistory', 'prvReadAuditSummary'];
const ATTRIBUTE = '#Microsoft.Dynamics.CRM.AttributeAuditDetail';
const RELATIONSHIP = '#Microsoft.Dynamics.CRM.RelationshipAuditDetail';
const text = { dataverseType: 'nvarchar' };
const lookup = { dataverseType: 'lookup' };
const int = { dataverseType: 'int' };
const allowed = (...names) => ({ systemuserid: USER, organizationid: ORG, grants: new Map(names.map((n) => [n, 4])) });

function fixtureState({ org = true, table = true } = {}) {
  const state = emptyState();
  state.mappings.widget = {
    logicalName: 'widget',
    entitySet: 'widgets',
    idColumn: 'widgetid',
    nameColumn: 'name',
    dataverseMetadata: { IsAuditEnabled: { Value: table } },
    relationships: { widget_tags: { entity: 'tag', from: 'widgetid', to: 'tagid', many: true } },
    // Field order is the column order: name 1, code 2, statecode 3, ownerid 4.
    fields: { name: text, code: { ...text, IsAuditEnabled: { Value: false } }, statecode: int, ownerid: lookup },
  };
  state.tables.widget = [];
  state.tables.organization = [{ organizationid: ORG, name: 'Test Org', isauditenabled: org }];
  return state;
}

// The schema is keyed by logical name, as buildSolutionSchema returns it.
function apiFor(store, grants, schema = { tables: { widget: { logicalName: 'widget', isAuditEnabled: true } } }) {
  const ops = [],
    hooks = {};
  return {
    store,
    ops,
    hooks,
    schema,
    clock: () => CLOCK,
    change: (fn) => fn(),
    registry: { register: (op) => ops.push(op) },
    recordHooks: { add: (name, fn) => (hooks[name] = fn) },
    principals: { privileges: (user) => user.grants, authorize: () => 1, deniedError: privilegeDeniedError },
    grants,
  };
}

async function setup(options = {}, grants = allowed(...READ, 'prvDeleteRecordChangeHistory')) {
  const store = new DataStore({ state: fixtureState(options) });
  const api = apiFor(store, grants);
  install(api);
  return api;
}

const op = (api, name) => api.ops.find((o) => o.name === name);
const auditRows = (api) => api.store.state.tables.audit ?? [];
const widgetId = (api) => api.store.state.tables.widget.at(-1).widgetid;
// Audit rows are written by queued transactions after the committed events dispatch, so wait for the queue too.
const flush = async (api) => {
  await api.store.flushCommittedEvents();
  await api.store.queue;
};
const history = (api, id, params = {}) =>
  op(api, 'RetrieveRecordChangeHistory').handle({
    origin: ORIGIN,
    version: VERSION,
    user: allowed(...READ),
    params: { Target: { '@odata.id': `widgets(${id})` }, ...params },
  });

test('seeds the read-only audit mapping once and keeps an existing mapping', async () => {
  const api = await setup();
  const mapping = api.store.state.mappings.audit;
  assert.deepEqual(
    [mapping.entitySet, mapping.idColumn, mapping.userConfigured, mapping.dataverseOnly],
    ['audits', 'auditid', true, true],
  );
  const store = new DataStore({ state: fixtureState() });
  store.state.mappings.audit = { logicalName: 'audit', entitySet: 'custom', dataverseOnly: true, fields: {} };
  install(apiFor(store, allowed()));
  assert.equal(store.state.mappings.audit.entitySet, 'custom');
});

function organizationFixture(t) {
  const store = new DataStore({ state: fixtureState() });
  const settings = dataverseSettings({ enabled: false, organizationId: ORG });
  const extensions = EXTENSIONS.filter(({ name }) => ['dataverse-audit', 'dataverse-security-messages'].includes(name));
  const open = async (...extra) => {
    const runtime = await createOrganizationRuntime({
      store,
      settings,
      extensions: [...extensions, ...extra],
      resume: false,
    });
    t.after(() => runtime.close());
    return runtime;
  };
  return { store, open, extensions };
}

// @test-kind contract: retry and reopen on a caller-owned store must not duplicate committed writes
test('a failed organization start and a normal reopen each leave one audit per write', async (t) => {
  const { store, open, extensions } = organizationFixture(t);
  // A duplicate installer fails during operation registration, after subscribing to the store.
  for (const extension of extensions) await assert.rejects(open(extension), /already registered/);
  for (const name of ['retry', 'reopen']) {
    const runtime = await open();
    await store.create('widget', { name }, IDENTITY);
    await flush(runtime.api);
    assert.equal(auditRows(runtime.api).filter((row) => row.objectid.id === widgetId(runtime.api)).length, 1);
    await runtime.close();
    assert.equal(store.mutationObservers.size, 0);
    assert.equal(store.committedEventConsumers.size, 0);
  }
});

// @test-kind contract: a shared store has one audit log, while each API owns its own listeners
test('overlapping organizations audit each write once and keep the remaining listeners in either close order', async (t) => {
  for (const newestFirst of [true, false]) {
    const { store, open } = organizationFixture(t);
    const older = await open();
    const formerRoles = new Set(store.mutationObservers);
    const formerConsumers = new Set(store.committedEventConsumers);
    const newer = await open();
    const currentRoles = store.mutationObservers.difference(formerRoles);
    const currentConsumers = store.committedEventConsumers.difference(formerConsumers);
    assert.equal(currentRoles.size, 1);
    const firstChange = t.mock.method(older.api, 'change');
    const secondChange = t.mock.method(newer.api, 'change');
    await store.create('widget', { name: 'both' }, IDENTITY);
    await flush(newer.api);
    assert.equal(auditRows(newer.api).length, 1);
    assert.equal(firstChange.mock.callCount(), 0);
    assert.equal(secondChange.mock.callCount(), 1);

    const [leaving, remaining] = newestFirst ? [newer, older] : [older, newer];
    await leaving.close();
    assert.deepEqual(store.mutationObservers, newestFirst ? formerRoles : currentRoles);
    assert.deepEqual(store.committedEventConsumers, newestFirst ? formerConsumers : currentConsumers);
    await store.create('widget', { name: 'remaining' }, IDENTITY);
    await flush(remaining.api);
    assert.deepEqual(
      auditRows(remaining.api).map((row) => row.objectid.id),
      store.state.tables.widget.map((row) => row.widgetid),
    );
  }
});

test('audit rows need organization, table and column flags', async () => {
  const cases = [
    ['organization off', { org: false }, { name: 'B' }, 0],
    ['table off', { table: false }, { name: 'B' }, 0],
    ['organization and table on', {}, { name: 'B' }, 2],
    ['unaudited column only', {}, { code: 'y' }, 1],
  ];
  for (const [name, options, change, expected] of cases) {
    const api = await setup(options);
    await api.store.create('widget', { name: 'A', code: 'x' }, IDENTITY);
    await api.store.update('widget', widgetId(api), change, IDENTITY);
    await flush(api);
    assert.equal(auditRows(api).length, expected, name);
  }
});

test('create, update, assign, set state and delete audit with their operation and action', async () => {
  const api = await setup();
  await api.store.create('widget', { name: 'A', statecode: 0 }, IDENTITY);
  await flush(api);
  const id = widgetId(api);
  await api.store.update('widget', id, { name: 'B' }, IDENTITY);
  await api.store.update('widget', id, { ownerid: { id: CALLER, logical_name: 'systemuser', name: '' } }, IDENTITY);
  await api.store.update('widget', id, { statecode: 1 }, IDENTITY);
  await flush(api);
  await api.store.remove('widget', id, IDENTITY);
  await flush(api);
  const pairs = auditRows(api).map((r) => [r.operation, r.action, r.attributemask]);
  assert.deepEqual(pairs, [
    [1, 1, '1,3'],
    [2, 2, '1'],
    [2, 13, '4'],
    [2, 41, '3'],
    [3, 3, null],
  ]);
});

test('impersonated writes record the calling user, direct writes do not', async () => {
  const api = await setup();
  await api.store.create('widget', { name: 'A' }, { ...IDENTITY, dataverse: { callerId: CALLER } });
  await api.store.create('widget', { name: 'B' }, { ...IDENTITY, dataverse: { callerId: USER } });
  await flush(api);
  const [impersonated, direct] = auditRows(api);
  assert.equal(impersonated.userid.id, USER);
  assert.equal(impersonated.callinguserid.id, CALLER);
  assert.equal(direct.callinguserid, null);
});

test('N:N associate and disassociate audit through the afterWrite hook', async () => {
  const api = await setup();
  const widget = api.store.state.mappings.widget;
  await api.hooks.afterWrite({ identity: IDENTITY }, widget, {
    operation: 'associate',
    id: 'w1',
    relationship: 'widget_tags',
  });
  await api.hooks.afterWrite({ identity: IDENTITY }, widget, {
    operation: 'disassociate',
    id: 'w1',
    relationship: 'widget_tags',
  });
  assert.deepEqual(
    auditRows(api).map((r) => r.action),
    [33, 34],
  );
  const page = await history(api, 'w1');
  assert.equal(page.body.AuditDetailCollection.AuditDetails[0]['@odata.type'], RELATIONSHIP);
});

// @test-kind unproven: the Audit table reference lists Assign/Remove Role To User (55/56) and To Team (53/54); which table flag gates them is not documented, so organization auditing alone is modelled
test('a role assigned or removed from either side is audited on the user or team as a security role change', async () => {
  for (const org of [true, false]) {
    const api = await setup({ org });
    const mapping = (logicalName) => ({ logicalName });
    const write = (logical, operation, id, relationship, relatedId) =>
      api.hooks.afterWrite({ identity: IDENTITY }, mapping(logical), { operation, id, relationship, relatedId });
    await write('systemuser', 'associate', 'u1', 'systemuserroles_association', 'r1');
    await write('role', 'disassociate', 'r1', 'systemuserroles_association', 'u1');
    await write('team', 'associate', 't1', 'teamroles_association', 'r1');
    await write('role', 'disassociate', 'r1', 'teamroles_association', 't1');
    assert.deepEqual(
      auditRows(api).map((r) => [r.action, r.operation, r.objecttypecode, r.objectid.id]),
      org
        ? [
            [55, 2, 'systemuser', 'u1'],
            [56, 2, 'systemuser', 'u1'],
            [53, 2, 'team', 't1'],
            [54, 2, 'team', 't1'],
          ]
        : [],
      org ? 'organization auditing on' : 'organization auditing off',
    );
  }
});

test("the schema's object-keyed table flag drives auditing when the mapping says nothing, and an association never throws", async () => {
  for (const [isAuditEnabled, expected] of [
    [true, 1],
    [false, 0],
  ]) {
    const store = new DataStore({ state: fixtureState() });
    delete store.state.mappings.widget.dataverseMetadata;
    delete store.state.mappings.widget.logicalName;
    const api = apiFor(store, allowed(...READ), { tables: { widget: { logicalName: 'widget', isAuditEnabled } } });
    install(api);
    await store.create('widget', { name: 'A' }, IDENTITY);
    await flush(api);
    assert.equal(auditRows(api).length, expected, `isAuditEnabled ${isAuditEnabled}`);
    await assert.doesNotReject(
      api.hooks.afterWrite({ identity: IDENTITY }, store.resolveMapping('widget'), {
        operation: 'associate',
        id: 'w1',
        relationship: 'widget_tags',
      }),
    );
    assert.equal(auditRows(api).length, expected + (isAuditEnabled ? 1 : 0));
    await writeAudit(api, { entity: 'widget', id: 'w1', action: AUDIT_ACTION.share, identity: IDENTITY });
    assert.deepEqual(
      auditRows(api).map((row) => row.action),
      isAuditEnabled ? [1, 33, 14] : [],
    );
  }
});

test('one changeset shares an audit transaction id across record, association and share writes', async () => {
  const api = await setup();
  const { store } = api;
  await store.create('widget', { name: 'Before' }, IDENTITY);
  await flush(api);
  const id = widgetId(api);
  const write = () =>
    store.transact(
      async () => {
        await store.update('widget', id, { name: 'After' }, IDENTITY);
        await api.hooks.afterWrite({ identity: IDENTITY }, store.resolveMapping('widget'), {
          operation: 'associate',
          id,
          relationship: 'widget_tags',
        });
        await writeAudit(api, { entity: 'widget', id, action: AUDIT_ACTION.share, identity: IDENTITY });
      },
      { isolated: true },
    );
  await write();
  await flush(api);
  const [creation, ...changes] = auditRows(api);
  assert.deepEqual(
    changes.map((row) => row.action).sort((a, b) => a - b),
    [2, 14, 33],
  );
  assert.ok(changes.every((row) => row.transactionid && row.transactionid !== creation.transactionid));
  assert.equal(new Set(changes.map((row) => row.transactionid)).size, 1);
});

for (const path of ['failed transaction', 'failed read lane', 'successful read lane']) {
  test(`independent SDK writes retain a single audit transaction id after a ${path}`, async () => {
    const api = await setup();
    const { store } = api;
    await store.create('widget', { name: 'Before' }, IDENTITY);
    await flush(api);
    const id = widgetId(api);
    const write = async (name, action) => {
      store.updateRecord('widget', id, { name }, IDENTITY);
      await writeAudit(api, { entity: 'widget', id, action, identity: IDENTITY });
    };
    const independentWrites = async () => {
      await store.sdkMutationAsync(() => write('First', AUDIT_ACTION.share), { joined: false });
      await store.sdkMutationAsync(() => write('Second', AUDIT_ACTION.modifyShare), { joined: false });
    };
    if (path === 'failed transaction') {
      await assert.rejects(
        store.transact(
          async () => {
            await independentWrites();
            await write('Rolled back', AUDIT_ACTION.unshare);
            throw new Error('Rejected');
          },
          { tracked: true },
        ),
        /Rejected/,
      );
    } else {
      await store.withOperationContext(async () => {
        store.pluginReadOnly = true;
        store.openReadLane();
        await independentWrites();
        store.closeReadLane(null, path === 'failed read lane' ? new Error('Rejected') : null);
      });
      await store.settleReadLanes();
    }
    await flush(api);
    assert.equal(store.state.tables.widget[0].name, 'Second');
    const [creation, ...changes] = auditRows(api);
    assert.deepEqual(
      changes.map((row) => row.action).sort((a, b) => a - b),
      [2, 2, 14, 48],
    );
    assert.ok(changes.every((row) => row.transactionid && row.transactionid !== creation.transactionid));
    assert.equal(new Set(changes.map((row) => row.transactionid)).size, 1);
  });
}

test('an association audit joins the open write transaction and rolls back with it', async () => {
  const api = await setup();
  const widget = api.store.state.mappings.widget;
  await assert.rejects(
    api.store.transact(async () => {
      await api.hooks.afterWrite({ identity: IDENTITY }, widget, {
        operation: 'associate',
        id: 'w1',
        relationship: 'widget_tags',
      });
      assert.equal(auditRows(api).length, 1);
      throw new Error('write failed');
    }),
    /write failed/,
  );
  assert.equal(auditRows(api).length, 0);
});

test('a failing audit write is logged and does not fail the association', async () => {
  const api = await setup();
  const logged = [];
  api.log = (error) => logged.push(error);
  api.store.transact = () => {
    throw new Error('audit store unavailable');
  };
  await assert.doesNotReject(
    api.hooks.afterWrite({ identity: IDENTITY }, api.store.state.mappings.widget, {
      operation: 'associate',
      id: 'w1',
      relationship: 'widget_tags',
    }),
  );
  assert.equal(logged.length, 1);
});

test('a column whose columnMetadata says not audited is left out of the mask', async () => {
  const api = await setup();
  api.store.state.mappings.widget.fields.hidden = { ...text, columnMetadata: { isAuditEnabled: false } };
  await api.store.create('widget', { name: 'A', hidden: 'x' }, IDENTITY);
  await flush(api);
  await api.store.update('widget', widgetId(api), { hidden: 'y' }, IDENTITY);
  await flush(api);
  assert.deepEqual(
    auditRows(api).map((r) => r.attributemask),
    ['1'],
  );
});

test('audit rows survive a reload from the store file', async (t) => {
  const dir = await makeTemporaryDirectory(join(tmpdir(), 'audit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'state.json');
  const store = await new DataStore({ file, state: fixtureState() }).init();
  install(apiFor(store, allowed(...READ)));
  await store.create('widget', { name: 'A' }, IDENTITY);
  await store.flushCommittedEvents();
  await store.queue;
  const reloaded = await new DataStore({ file }).init();
  assert.equal(reloaded.state.tables.audit.length, 1);
});

test('an identity without a systemuser id is audited as the SYSTEM user', async () => {
  const api = await setup();
  await api.store.create('widget', { name: 'A' }, { admin: true, id: CALLER });
  await flush(api);
  assert.equal(auditRows(api)[0].userid.id, uuidV5(ORG, 'systemuser:SYSTEM'));
});

test('owner and customer columns read as lookups with the navigation of the referenced table', async () => {
  const api = await setup();
  const { mappings, tables } = api.store.state;
  Object.assign(mappings.widget.fields, {
    ownerid: { dataverseType: 'owner' },
    buyerid: { dataverseType: 'Customer' },
    secretid: { dataverseType: 'customer' },
  });
  for (const [logical, id] of [
    ['company', USER],
    ['person', CALLER],
  ]) {
    mappings[logical] = { logicalName: logical, entitySet: `${logical}s`, idColumn: `${logical}id`, fields: {} };
    tables[logical] = [{ [`${logical}id`]: id }];
    mappings.widget.relationships[`buyerid_${logical}`] = { entity: logical, from: 'buyerid', many: false };
  }
  api.fieldSecurity = { mask: (user, logical, row) => ({ ...row, secretid: undefined }) };
  const reference = (logical, id) => ({ id, logical_name: logical, name: '' });
  await api.store.create(
    'widget',
    { name: 'A', ownerid: reference('systemuser', USER), secretid: reference('company', USER) },
    IDENTITY,
  );
  const id = widgetId(api);
  for (const change of [
    { ownerid: reference('team', CALLER), buyerid: reference('company', USER) },
    { buyerid: reference('person', CALLER) },
    { buyerid: null },
  ]) {
    await api.store.update('widget', id, change, IDENTITY);
    await flush(api);
  }
  const annotated = (column, value, logical, navigation) =>
    value == null
      ? { [`_${column}_value`]: null }
      : {
          [`_${column}_value`]: value,
          [`_${column}_value@Microsoft.Dynamics.CRM.lookuplogicalname`]: logical,
          [`_${column}_value@Microsoft.Dynamics.CRM.associatednavigationproperty`]: navigation,
        };
  const type = { '@odata.type': '#Microsoft.Dynamics.CRM.widget' };
  const details = (page) => page.body.AuditDetailCollection.AuditDetails.map((d) => [d.OldValue, d.NewValue]);
  const [cleared, person, assigned, created] = details(await history(api, id));
  assert.deepEqual(cleared, [
    { ...type, ...annotated('buyerid', CALLER, 'person', 'buyerid_person') },
    { ...type, ...annotated('buyerid', null) },
  ]);
  assert.deepEqual(person, [
    { ...type, ...annotated('buyerid', USER, 'company', 'buyerid_company') },
    { ...type, ...annotated('buyerid', CALLER, 'person', 'buyerid_person') },
  ]);
  assert.deepEqual(assigned, [
    { ...type, ...annotated('ownerid', USER, 'systemuser', 'ownerid'), ...annotated('buyerid', null) },
    {
      ...type,
      ...annotated('ownerid', CALLER, 'team', 'ownerid'),
      ...annotated('buyerid', USER, 'company', 'buyerid_company'),
    },
  ]);
  assert.equal(created[1]._secretid_value, null);
  assert.equal(Object.hasOwn(created[1], 'secretid'), false);
  // A value stored as a plain id belongs to the table that holds the row.
  delete mappings.person.logicalName;
  const row = tables.audit.at(-2);
  api.store.state.dataverse.auditDetails[row.auditid].newValue.buyerid = CALLER;
  const attribute = await op(api, 'RetrieveAttributeChangeHistory').handle({
    origin: ORIGIN,
    version: VERSION,
    user: allowed(...READ),
    params: { Target: { '@odata.id': `widgets(${id})` }, AttributeLogicalName: 'buyerid' },
  });
  assert.deepEqual(details(attribute)[1][1], {
    ...type,
    ...annotated('buyerid', CALLER, 'person', 'buyerid_person'),
  });
  const single = await op(api, 'RetrieveAuditDetails').handle({
    origin: ORIGIN,
    version: VERSION,
    user: allowed(...READ),
    params: {},
    target: { id: row.auditid, row },
  });
  assert.equal(
    single.body.AuditDetail.NewValue['_buyerid_value@Microsoft.Dynamics.CRM.associatednavigationproperty'],
    'buyerid_person',
  );
});

test('secured columns read as null in change history, and the history carries its @odata.context', async () => {
  const api = await setup();
  api.store.state.mappings.widget.fields.secret = text;
  const masked = [];
  api.fieldSecurity = {
    mask: (user, logical, row) => {
      masked.push(logical);
      return { ...row, secret: undefined };
    },
  };
  await api.store.create('widget', { name: 'A', secret: 'S3CRET' }, IDENTITY);
  await flush(api);
  const page = await history(api, widgetId(api));
  const detail = page.body.AuditDetailCollection.AuditDetails[0];
  assert.deepEqual([detail.NewValue.name, detail.NewValue.secret], ['A', null]);
  assert.equal(
    page.body['@odata.context'],
    `${ORIGIN}/api/data/${VERSION}/$metadata#Microsoft.Dynamics.CRM.RetrieveRecordChangeHistoryResponse`,
  );
  assert.ok(masked.every((logical) => logical === 'widget') && masked.length > 0);
});

test('the audit table refuses writes with 405', async () => {
  const api = await setup();
  const mapping = api.store.state.mappings.audit;
  for (const method of ['POST', 'PATCH', 'DELETE']) {
    assert.throws(
      () => api.hooks.beforeWrite({ method }, mapping, { operation: 'update' }),
      (error) =>
        error.status === 405 &&
        error.message === `The requested resource does not support http method '${method}'.` &&
        error.details.innerCode === '',
    );
  }
});

test('record change history pages with a paging cookie and newest rows first', async () => {
  const api = await setup();
  await api.store.create('widget', { name: 'v0' }, IDENTITY);
  await flush(api);
  const id = widgetId(api);
  for (const name of ['v1', 'v2', 'v3']) await api.store.update('widget', id, { name }, IDENTITY);
  await flush(api);
  const first = await history(api, id, { PagingInfo: { Count: 2, ReturnTotalRecordCount: true } });
  const page1 = first.body.AuditDetailCollection;
  assert.deepEqual([page1.MoreRecords, page1.TotalRecordCount, page1.AuditDetails.length], [true, 4, 2]);
  const untotalled = (await history(api, id, { PagingInfo: { Count: 2 } })).body.AuditDetailCollection;
  assert.equal(untotalled.TotalRecordCount, -1);
  assert.equal(page1.AuditDetails[0].NewValue.name, 'v3');
  assert.equal(page1.AuditDetails[0]['@odata.type'], ATTRIBUTE);
  const second = await history(api, id, { PagingInfo: { Count: 2, PagingCookie: page1.PagingCookie } });
  const page2 = second.body.AuditDetailCollection;
  assert.deepEqual([page2.MoreRecords, page2.AuditDetails.length, page2.PagingCookie], [false, 2, '']);
  assert.equal(page2.AuditDetails[1].NewValue.name, 'v0');
});

// Lab night medium-20261119 (WSL runners): the wall clock stepped back about a second between a create and its update,
// so the update's row was stamped older and the history listed the create first. The history follows the write order, a
// small step is held (runtime-clock.mjs stampMs), and a deliberate set-back or a future-dated stored row stays honest.
test('a wall clock stepped back between two writes keeps the later audit row newest', async () => {
  const api = await setup();
  let now = CLOCK;
  // One organization clock: the store's record stamps and the audit stamps read the same time.
  api.clock = () => now;
  api.store.clock = { now: api.clock };
  // A stored row dated after the clock (an imported state) does not pin the stamps of new rows.
  api.store.state.tables.audit.push({
    auditid: 'imported',
    objecttypecode: 'other',
    createdon: '2099-01-01T00:00:00.000Z',
  });
  await api.store.create('widget', { name: 'A' }, IDENTITY);
  await flush(api);
  const id = widgetId(api);
  now -= 1000;
  await api.store.update('widget', id, { name: 'B' }, IDENTITY);
  await flush(api);
  now -= 3600000;
  await api.store.update('widget', id, { name: 'C' }, IDENTITY);
  await flush(api);
  const [, created, updated, setBack] = auditRows(api);
  assert.deepEqual(
    [created.createdon, updated.createdon, setBack.createdon],
    [new Date(CLOCK).toISOString(), new Date(CLOCK).toISOString(), new Date(CLOCK - 1000 - 3600000).toISOString()],
    'a 1 s step is held at the last stamp; a 1 h set-back is honoured',
  );
  const details = (await history(api, id)).body.AuditDetailCollection.AuditDetails;
  assert.deepEqual(
    details.map((detail) => [detail.OldValue?.name ?? null, detail.NewValue.name]),
    [
      ['B', 'C'],
      ['A', 'B'],
      [null, 'A'],
    ],
  );
});

test('attribute change history and audit details return only the matching column', async () => {
  const api = await setup();
  await api.store.create('widget', { name: 'A', statecode: 0 }, IDENTITY);
  await flush(api);
  const id = widgetId(api);
  await api.store.update('widget', id, { statecode: 1 }, IDENTITY);
  await api.store.update('widget', id, { name: 'B' }, IDENTITY);
  await flush(api);
  const statecode = await op(api, 'RetrieveAttributeChangeHistory').handle({
    user: allowed(...READ),
    params: { Target: { '@odata.id': `widgets(${id})` }, AttributeLogicalName: 'statecode' },
  });
  const details = statecode.body.AuditDetailCollection.AuditDetails;
  assert.deepEqual(
    details.map((d) => [d['@odata.type'], d.NewValue.statecode]),
    [
      [ATTRIBUTE, 1],
      [ATTRIBUTE, 0],
    ],
  );
  const latest = auditRows(api).find((r) => r.action === 2 && r.attributemask === '1');
  const bound = await op(api, 'RetrieveAuditDetails').handle({ user: allowed(...READ), target: { row: latest } });
  assert.deepEqual([bound.body.AuditDetail.NewValue.name, bound.body.AuditDetail.OldValue.name], ['B', 'A']);
});

test('history functions need both read privileges', async () => {
  const api = await setup();
  await api.store.create('widget', { name: 'A' }, IDENTITY);
  await flush(api);
  const id = widgetId(api);
  for (const grants of [allowed(), allowed('prvReadRecordAuditHistory')]) {
    await assert.rejects(
      op(api, 'RetrieveRecordChangeHistory').handle({
        user: grants,
        params: { Target: { '@odata.id': `widgets(${id})` } },
      }),
      (error) =>
        error.status === 403 &&
        error.details.innerCode === '0x80040220' &&
        /prvReadAuditSummary|prvReadRecordAuditHistory/.test(error.message),
    );
  }
});

test("delete record change history removes only that record's rows and needs its privilege", async () => {
  const api = await setup();
  await api.store.create('widget', { name: 'A' }, IDENTITY);
  await api.store.create('widget', { name: 'B' }, IDENTITY);
  await flush(api);
  const [first, second] = api.store.state.tables.widget;
  const deleteOp = op(api, 'DeleteRecordChangeHistory');
  await assert.rejects(
    deleteOp.handle({ user: allowed(...READ), body: { Target: { '@odata.id': `widgets(${first.widgetid})` } } }),
    (error) => error.status === 403,
  );
  const result = await deleteOp.handle({
    user: allowed('prvDeleteRecordChangeHistory'),
    body: JSON.stringify({ Target: { '@odata.id': `widgets(${first.widgetid})` } }),
  });
  assert.deepEqual(result, { status: 200, body: { DeletedEntriesCount: 1 } });
  assert.deepEqual(
    auditRows(api).map((r) => r.objectid.id),
    [second.widgetid],
  );
});

test('writeAudit records share and role changes by Action value, and skips an unaudited entity', async () => {
  const api = await setup();
  await api.store.create('widget', { name: 'A' }, IDENTITY);
  await flush(api);
  const id = widgetId(api);
  const before = auditRows(api).length;
  for (const action of [
    AUDIT_ACTION.share,
    AUDIT_ACTION.modifyShare,
    AUDIT_ACTION.unshare,
    AUDIT_ACTION.removePrivilegesFromRole,
  ]) {
    await writeAudit(api, { entity: 'widget', id, action, identity: IDENTITY });
  }
  await writeAudit(api, { entity: 'missing', id, action: AUDIT_ACTION.share, identity: IDENTITY });
  assert.deepEqual(
    auditRows(api)
      .slice(before)
      .map((r) => [r.operation, r.action, r.objectid.id]),
    [
      [2, 14, id],
      [2, 48, id],
      [2, 49, id],
      [2, 58, id],
    ],
  );
});

test('user access rows need the organization flags and are written once per interval and channel', async () => {
  const store = new DataStore({ state: fixtureState() });
  Object.assign(store.state.tables.organization[0], { isuseraccessauditenabled: true, useraccessauditinginterval: 4 });
  const api = apiFor(store, allowed());
  install(api);
  const who = { systemUserId: CALLER };
  assert.equal(await recordUserAccess(api, who, 'web'), true);
  assert.equal(await recordUserAccess(api, who, 'web'), false);
  assert.equal(await recordUserAccess(api, who, 'webServices'), true);
  api.clock = () => CLOCK + 4 * 3600000;
  assert.equal(await recordUserAccess(api, who, 'web'), true);
  assert.deepEqual(
    auditRows(api).map((r) => [r.operation, r.action, r.objectid.id]),
    [
      [4, 64, CALLER],
      [4, 65, CALLER],
      [4, 64, CALLER],
    ],
  );
  store.state.tables.organization[0].isuseraccessauditenabled = false;
  assert.equal(await recordUserAccess(api, who, 'web'), false);
});

// @test-kind contract: a project's platform values come before the organization row
test('user access auditing and its interval follow the platform values of the project', async () => {
  const api = await setup({ org: false });
  const platformDefaults = { IsAuditEnabled: true, IsUserAccessAuditEnabled: true, UserAccessAuditingInterval: 1 };
  api.store.state.simulator = { platformDefaults };
  const who = { systemUserId: CALLER };
  assert.equal(await recordUserAccess(api, who, 'web'), true);
  assert.equal(await recordUserAccess(api, who, 'web'), false);
  api.clock = () => CLOCK + 3600000;
  assert.equal(await recordUserAccess(api, who, 'web'), true);
  api.store.state.simulator.platformOverrides = { IsUserAccessAuditEnabled: false };
  assert.equal(await recordUserAccess(api, { systemUserId: USER }, 'web'), false);
});

test('change history checks read on the target row, and a denied row is refused', async () => {
  const api = await setup();
  await api.store.create('widget', { name: 'A', statecode: 0 }, IDENTITY);
  await flush(api);
  const id = widgetId(api);
  const checked = [];
  api.principals.authorize = (options) => {
    checked.push([options.entity, options.operation, options.row.widgetid]);
    if (options.row.widgetid === id) throw new DataError('Privilege denied', 403, 'AccessDenied');
    return 1;
  };
  await assert.rejects(history(api, id), (e) => e.status === 403);
  await assert.rejects(
    op(api, 'RetrieveAttributeChangeHistory').handle({
      user: allowed(...READ),
      params: { Target: { '@odata.id': `widgets(${id})` }, AttributeLogicalName: 'statecode' },
    }),
    (e) => e.status === 403,
  );
  assert.deepEqual(checked, [
    ['widget', 'read', id],
    ['widget', 'read', id],
  ]);
});

test('each audit operation carries CSDL, and each shared complex type is declared once', async () => {
  const api = await setup();
  assert.ok(api.ops.every((o) => typeof o.csdl === 'string' && o.csdl.length > 0));
  const declared = api.ops.flatMap((o) =>
    [...o.csdl.matchAll(/<(?:ComplexType|Function|Action) Name="([^"]+)"/g)].map((m) => m[1]),
  );
  assert.equal(new Set(declared).size, declared.length);
  assert.ok(declared.includes('PagingInfo') && declared.includes('AuditDetailCollection'));
  assert.ok(op(api, 'RetrieveAuditDetails').csdl.includes('<Function Name="RetrieveAuditDetails" IsBound="true">'));
  assert.ok(op(api, 'DeleteRecordChangeHistory').csdl.includes('<Action Name="DeleteRecordChangeHistory">'));
});

test('reset(api) re-seeds the audit table and mapping that a reset wipes', async () => {
  const api = await setup();
  delete api.store.state.tables.audit;
  delete api.store.state.mappings.audit;
  await reset(api);
  assert.deepEqual(api.store.state.tables.audit, []);
  assert.deepEqual(
    [api.store.state.mappings.audit.entitySet, api.store.state.mappings.audit.dataverseOnly],
    ['audits', true],
  );
});

// DeleteAuditData, GetAuditStorageDetails and RetrieveAuditPartitionList. Their privileges and response properties are
// not documented, so the simulator's choices are guesses.
test('DeleteAuditData deletes the audit rows older than EndDate, and a caller without the delete privilege is refused', async () => {
  const api = await setup();
  await api.store.create('widget', { name: 'A', statecode: 0 }, IDENTITY);
  await flush(api);
  const before = auditRows(api).length;
  assert.ok(before > 0);
  const del = op(api, 'DeleteAuditData');
  assert.ok(del.csdl.includes('<Parameter Name="EndDate" Type="Edm.DateTimeOffset" Nullable="false" />'));
  // The rows were written at CLOCK (2026-10-19T09:00Z): an earlier EndDate deletes nothing.
  const kept = await del.handle({
    origin: ORIGIN,
    version: VERSION,
    user: allowed('prvDeleteRecordChangeHistory'),
    body: { EndDate: '2026-10-18T00:00:00Z' },
  });
  assert.equal(kept.status, 200);
  assert.equal(auditRows(api).length, before);
  await assert.rejects(
    del.handle({ origin: ORIGIN, version: VERSION, user: allowed(...READ), body: { EndDate: '2026-10-20T00:00:00Z' } }),
    (e) => e.status === 403,
  );
  assert.equal(auditRows(api).length, before, 'a refused call leaves the rows');
  await assert.rejects(
    del.handle({ origin: ORIGIN, version: VERSION, user: allowed('prvDeleteRecordChangeHistory'), body: {} }),
    (e) => e.status === 400,
  );
  await del.handle({
    origin: ORIGIN,
    version: VERSION,
    user: allowed('prvDeleteRecordChangeHistory'),
    body: { EndDate: '2026-10-20T00:00:00Z' },
  });
  assert.equal(auditRows(api).length, 0);
});

// The first answer is recorded natively (operations-actions GetAuditStorageDetails.empty): Pending without details.
test('GetAuditStorageDetails answers Pending first, then Completed with the organization and each audited table, and needs the audit read privileges', async () => {
  const api = await setup();
  await api.store.create('widget', { name: 'A', statecode: 0 }, IDENTITY);
  await flush(api);
  const storage = op(api, 'GetAuditStorageDetails');
  const pending = await storage.handle({ origin: ORIGIN, version: VERSION, user: allowed(...READ) });
  assert.deepEqual(pending.body.Result, { Status: 'Pending', AuditStorageDetails: null });
  const res = await storage.handle({ origin: ORIGIN, version: VERSION, user: allowed(...READ) });
  assert.equal(res.body.Result.Status, 'Completed');
  const details = res.body.Result.AuditStorageDetails;
  assert.deepEqual(details.Keys, ['organization', 'widget']);
  assert.equal(details.Count, 2);
  assert.equal(details.Values.length, 2);
  assert.ok(details.Values[1].SizeInBytes > 0);
  await assert.rejects(storage.handle({ origin: ORIGIN, version: VERSION, user: allowed() }), (e) => e.status === 403);
});

// No partition without audit rows is recorded natively (operations-functions RetrieveAuditPartitionList.empty).
test('RetrieveAuditPartitionList lists no partition without audit rows, then one synthetic partition, and needs the audit read privileges', async () => {
  const api = await setup();
  const partitions = op(api, 'RetrieveAuditPartitionList');
  const none = await partitions.handle({ origin: ORIGIN, version: VERSION, user: allowed(...READ) });
  assert.deepEqual(none.body.AuditPartitionDetailCollection, []);
  await api.store.create('widget', { name: 'A', statecode: 0 }, IDENTITY);
  await flush(api);
  const res = await partitions.handle({ origin: ORIGIN, version: VERSION, user: allowed(...READ) });
  assert.equal(res.body.AuditPartitionDetailCollection.length, 1);
  assert.equal(res.body.AuditPartitionDetailCollection[0].PartitionNumber, 1);
  await assert.rejects(
    partitions.handle({ origin: ORIGIN, version: VERSION, user: allowed() }),
    (e) => e.status === 403,
  );
});

// @test-kind observation: RetrieveRecordChangeHistory of a row without history, recorded on the developer environment
test('an empty record history has an empty cookie and no total', async () => {
  const api = await setup();
  await api.store.create('widget', { name: 'A', statecode: 0 }, IDENTITY);
  api.store.state.tables.audit = [];
  const { body } = await history(api, widgetId(api));
  assert.deepEqual(body.AuditDetailCollection, {
    MoreRecords: false,
    PagingCookie: '',
    TotalRecordCount: -1,
    AuditDetails: [],
  });
});

// @test-kind observation: operations-functions RetrieveAttributeChangeHistory.absent and .success and
// RetrieveAuditDetails.audit.empty.absent of the developer environment
test('an empty attribute history has a null cookie and a total of 0; an unknown attribute and an absent audit row answer the recorded errors', async () => {
  const api = await setup();
  await api.store.create('widget', { name: 'A', statecode: 0 }, IDENTITY);
  await flush(api);
  const id = widgetId(api);
  const attribute = (AttributeLogicalName) =>
    op(api, 'RetrieveAttributeChangeHistory').handle({
      origin: ORIGIN,
      version: VERSION,
      user: allowed(...READ),
      params: {
        Target: { '@odata.id': `widgets(${id})` },
        AttributeLogicalName,
        PagingInfo: { PageNumber: 1, Count: 10 },
      },
    });
  const empty = (await attribute('code')).body.AuditDetailCollection;
  assert.deepEqual(empty, { MoreRecords: false, PagingCookie: null, TotalRecordCount: 0, AuditDetails: [] });
  await assert.rejects(
    attribute('contoso_absent'),
    (e) => e.status === 400 && e.details?.innerCode === '0x80041103' && e.message === 'Invalid Attribute Specified',
  );
  const details = op(api, 'RetrieveAuditDetails');
  assert.equal(details.acceptsTargetReference, true);
  const absent = '0d7c1e2b-3a4c-4d5e-8f9a-0b1c2d3e4f5a';
  await assert.rejects(
    details.handle({ user: allowed(...READ), target: { id: absent, row: null } }),
    (e) =>
      e.status === 404 &&
      e.details?.innerCode === '0x80048d02' &&
      e.message.startsWith(
        'The HTTP status code of the response was not expected (404).\n\nStatus: 404\nResponse: \n',
      ) &&
      JSON.parse(e.message.slice(e.message.indexOf('{'))).error.message === `Could not find item '${absent}'.`,
  );
});
