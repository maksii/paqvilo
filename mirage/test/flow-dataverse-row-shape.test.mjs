// @test-kind contract: Paqvilo answers Dataverse connector rows in the Dataverse Web API row shape without a listening host; the hosted answers and trigger bodies are replayed from mirage/test/parity/cases/flow-definition/connector-rows.json
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { createFlowTriggerRunner } from '../lib/flow-triggers.mjs';
import { operationCatalogue } from '../lib/operation-catalogue.mjs';

const FLOW = '10000000-0000-0000-0000-000000000001',
  USER = '20000000-0000-0000-0000-000000000001',
  PARENT = '30000000-0000-0000-0000-000000000001',
  CHILD = '30000000-0000-0000-0000-000000000002';
const API = '/apis/shared_commondataserviceforapps';
const FORMATTED = '@OData.Community.Display.V1.FormattedValue',
  LOGICAL = '@Microsoft.Dynamics.CRM.lookuplogicalname',
  NAVIGATION = '@Microsoft.Dynamics.CRM.associatednavigationproperty';
const profile = {
  userId: USER,
  evidence: 'Invented explicit flow owner',
  grants: [
    { entity: 'x_parent', operations: ['read'] },
    { entity: 'x_child', operations: ['read', 'create', 'update'] },
    { entity: 'x_note', operations: ['read', 'create'] },
  ],
};
const store = (children = []) =>
  new DataStore({
    state: {
      version: 1,
      mappings: {
        x_parent: {
          entitySet: 'x_parents',
          idColumn: 'x_parentid',
          primaryNameColumn: 'x_name',
          fields: { x_name: { type: 'string' } },
        },
        x_child: {
          entitySet: 'x_children',
          idColumn: 'x_childid',
          fields: {
            x_name: { type: 'string' },
            x_parentid: { type: 'lookup', targets: ['x_parent'] },
            statuscode: {
              dataverseType: 'status',
              options: [
                { value: 1, label: 'Open' },
                { value: 2, label: 'Closed' },
              ],
            },
          },
          relationships: { x_parentid: { entity: 'x_parent', from: 'x_parentid', to: 'x_parentid', many: false } },
        },
        x_note: { entitySet: 'x_notes', idColumn: 'x_noteid' },
      },
      tables: { x_parent: [{ x_parentid: PARENT, x_name: 'Invented parent' }], x_child: children, x_note: [] },
      permissions: [],
      plugins: [],
      settings: { permissionMode: 'enforce' },
    },
  });
const lookup = (id, name) => ({
  [`_x_parentid_value${FORMATTED}`]: name,
  [`_x_parentid_value${NAVIGATION}`]: 'x_parentid',
  [`_x_parentid_value${LOGICAL}`]: 'x_parent',
  _x_parentid_value: id,
});
const withoutEtag = ({ '@odata.etag': etag, ...row }) => {
  assert.match(etag, /^W\/"\d+"$/);
  return row;
};

// @test-kind contract: generated row links and ETags identify the addressed local elastic partition.
test('elastic connector links and row versions retain case-sensitive partitions through select and expand', async () => {
  const items = ['East', 'east', 'East #1'].map((partitionid) => ({
    x_childid: CHILD,
    partitionid,
    x_name: 'Row ' + partitionid,
    x_parentid: PARENT,
  }));
  const data = store(items);
  const child = data.state.mappings.x_child;
  child.tableType = 'Elastic';
  child.fields.partitionid = { type: 'string' };
  child.relationships.fans = { entity: 'x_parent', from: 'x_childid', to: 'x_favorite', many: true };
  data.state.mappings.x_parent.relationships = {
    children: { entity: 'x_child', from: 'x_parentid', to: 'x_parentid', many: true },
    favorite: { entity: 'x_child', from: 'x_favorite', to: 'x_childid', many: false },
  };
  Object.assign(data.state.tables.x_parent[0], {
    x_favorite: { id: CHILD, logical_name: 'x_child', partitionid: 'east' },
    x_favoritepid: 'east',
  });
  const connectors = createConnectorRuntime({ store: data });
  const invoke = async (operationId, parameters) =>
    (
      await connectors.invoke({
        connectorId: 'shared_commondataserviceforapps',
        operationId,
        parameters,
        context: { principal: profile },
      })
    ).body;
  const check = (row, item, { etag = true, selected = true } = {}) => {
    const root = '/api/data/v9.1/';
    const partition = item.partitionid === 'East #1' ? 'East%20%231' : item.partitionid;
    const edit = `x_children(x_childid=${CHILD},partitionid='${partition}')`;
    assert.equal(row.x_name, item.x_name);
    assert.equal(row['@odata.editLink'], edit);
    assert.equal(row['@odata.id'], root + edit);
    // Selected columns link the navigations of the selected lookups only.
    assert.equal(row['x_parentid@odata.navigationLink'], selected ? undefined : `${root}${edit}/x_parentid`);
    if (etag) assert.equal(row['@odata.etag'], data.etag(item));
    assert.equal(Object.hasOwn(row, 'partitionid'), !selected);
  };
  const query = { entityName: 'x_children', $select: 'x_name' };
  const listed = await invoke('ListRecords', query);
  const linked = await invoke('ListRecords', { ...query, $expand: 'fans($select=x_name)' });
  assert.deepEqual(
    linked.value.map((row) => row.fans.length),
    [0, 1, 0],
  );
  const full = await invoke('ListRecords', { entityName: 'x_children' });
  const minimal = await invoke('ListRecords', { ...query, 'x-ms-odata-metadata-full': false });
  const {
    value: [parent],
  } = await invoke('ListRecords', {
    entityName: 'x_parents',
    $select: 'x_name',
    $expand: 'children($select=x_name),favorite($select=x_name)',
  });
  for (const [i, item] of items.entries()) {
    check(await invoke('GetItem', { ...query, recordId: CHILD, partitionId: item.partitionid }), item);
    check(listed.value[i], item);
    check(linked.value[i], item);
    check(full.value[i], item, { selected: false });
    check(parent.children[i], item);
    assert.deepEqual(minimal.value[i], { x_childid: CHILD, x_name: item.x_name, '@odata.etag': data.etag(item) });
  }
  check(parent.favorite, items[1], { etag: false });
});

test('ListRecords indexes merged site relationships once per answer and refreshes them for the next action', async () => {
  const data = store([1, 2, 3].map((n) => ({ x_childid: CHILD.slice(0, -1) + n, x_siteid: PARENT })));
  let navigation = 'related';
  let scans = 0;
  const relationship = {
    entity: 'x_parent',
    from: 'x_siteid',
    to: 'x_parentid',
    get many() {
      scans++;
      return false;
    },
  };
  data.setSiteTables(() => ({ tables: {}, relationships: { x_child: { [navigation]: relationship } } }));
  const connectors = createConnectorRuntime({ store: data });
  const list = async () => {
    const result = await connectors.invoke({
      connectorId: 'shared_commondataserviceforapps',
      operationId: 'ListRecords',
      parameters: { entityName: 'x_children' },
      context: { principal: profile },
    });
    assert.equal(result.statusCode, 200);
    return result.body.value.map((row) => row[`_x_siteid_value${NAVIGATION}`]);
  };
  assert.deepEqual(await list(), ['related', 'related', 'related']);
  assert.equal(scans, 1);
  navigation = 'renamed';
  assert.deepEqual(await list(), ['renamed', 'renamed', 'renamed']);
  assert.equal(scans, 2);
});

test('Dataverse connector answers GetItem, ListRecords, CreateRecord and UpdateOnlyRecord rows as Web API rows; $select accepts _<lookup>_value', async () => {
  const data = store([{ x_childid: CHILD, x_name: 'Invented child', x_parentid: PARENT, statuscode: 1 }]);
  const connectors = createConnectorRuntime({ store: data });
  const invoke = async (operationId, parameters) =>
    (
      await connectors.invoke({
        connectorId: 'shared_commondataserviceforapps',
        operationId,
        parameters,
        context: { principal: profile },
      })
    ).body;
  const child = {
    x_childid: CHILD,
    x_name: 'Invented child',
    ...lookup(PARENT, 'Invented parent'),
    [`statuscode${FORMATTED}`]: 'Open',
    statuscode: 1,
  };
  const metadata = 'x-ms-odata-metadata-full';
  assert.deepEqual(
    withoutEtag(await invoke('GetItem', { entityName: 'x_children', recordId: CHILD, [metadata]: false })),
    { '@odata.context': '/api/data/v9.1/$metadata#x_children/$entity', ...child },
  );
  assert.deepEqual(
    withoutEtag(
      await invoke('GetItem', {
        entityName: 'x_children',
        recordId: CHILD,
        $select: '_x_parentid_value,statuscode',
        [metadata]: false,
      }),
    ),
    {
      '@odata.context': '/api/data/v9.1/$metadata#x_children(_x_parentid_value,statuscode)/$entity',
      ...lookup(PARENT, 'Invented parent'),
      [`statuscode${FORMATTED}`]: 'Open',
      statuscode: 1,
      x_childid: CHILD,
    },
  );
  const listed = await invoke('ListRecords', { entityName: 'x_children', $select: '_x_parentid_value' });
  const edit = `x_children(${CHILD})`;
  const url = '/api/data/v9.1/' + edit;
  const read = { entityName: 'x_children', recordId: CHILD, $select: '_x_parentid_value' };
  const item = {
    '@odata.context': '/api/data/v9.1/$metadata#x_children(_x_parentid_value)/$entity',
    ...listed.value[0],
  };
  assert.deepEqual(await invoke('GetItem', read), item);
  assert.deepEqual(await invoke('GetItem', { ...read, [metadata]: true }), item);
  assert.deepEqual(listed.value.map(withoutEtag), [
    {
      ...lookup(PARENT, 'Invented parent'),
      x_childid: CHILD,
      '@odata.type': '#Microsoft.Dynamics.CRM.x_child',
      '@odata.id': url,
      '@odata.editLink': edit,
      'x_childid@odata.type': '#Guid',
      '_x_parentid_value@odata.type': '#Guid',
      'x_parentid@odata.associationLink': url + '/x_parentid/$ref',
      'x_parentid@odata.navigationLink': url + '/x_parentid',
    },
  ]);
  const fetched = await invoke('ListRecords', {
    entityName: 'x_children',
    fetchXml:
      '<fetch><entity name="x_child"><attribute name="x_parentid"/><attribute name="statuscode"/></entity></fetch>',
  });
  assert.deepEqual(fetched.value.map(withoutEtag), [
    { x_childid: CHILD, ...lookup(PARENT, 'Invented parent'), [`statuscode${FORMATTED}`]: 'Open', statuscode: 1 },
  ]);
  // Writes keep accepting @odata.bind and answer the written row in the same shape.
  const created = withoutEtag(
    await invoke('CreateRecord', {
      entityName: 'x_children',
      'item/x_name': 'Created child',
      'item/x_parentid@odata.bind': `x_parents(${PARENT})`,
      [metadata]: true,
    }),
  );
  assert.deepEqual(
    [created._x_parentid_value, created[`_x_parentid_value${LOGICAL}`], created[`_x_parentid_value${FORMATTED}`]],
    [PARENT, 'x_parent', 'Invented parent'],
  );
  assert.equal(Object.hasOwn(created, 'x_parentid'), false);
  assert.equal(created['@odata.editLink'], `x_children(${created.x_childid})`);
  const updated = withoutEtag(
    await invoke('UpdateOnlyRecord', {
      entityName: 'x_children',
      recordId: CHILD,
      'item/statuscode': 2,
      [metadata]: true,
    }),
  );
  assert.equal(updated['@odata.id'], '/api/data/v9.2/' + edit);
  const upsert = { entityName: 'x_children', recordId: CHILD, 'item/x_name': 'Upserted child' };
  assert.equal((await invoke('UpdateRecord', { ...upsert, [metadata]: true }))['@odata.id'], url);
  const minimal = await invoke('UpdateRecord', { ...upsert, [metadata]: false });
  assert.equal(Object.hasOwn(minimal, '@odata.id'), false);
  assert.equal(minimal[`statuscode${FORMATTED}`], 'Closed');
  await assert.rejects(invoke('CreateRecord', { entityName: 'x_children', [metadata]: 1 }), { status: 400 });
  assert.equal(data.tableRows('x_child').length, 2);
  assert.deepEqual(
    [updated.statuscode, updated[`statuscode${FORMATTED}`], updated._x_parentid_value],
    [2, 'Closed', PARENT],
  );
});

// @test-kind unproven: the recording of 2027-01-01 (mirage/test/parity/cases/flow-definition/connector-rows.json) has no change set and no host that does not listen; its rows are assumed to follow the same actions
test('the rows of a change set have the addresses of the actions in it', async () => {
  const data = store([{ x_childid: CHILD, x_name: 'Invented child', x_parentid: PARENT, statuscode: 1 }]);
  const connectors = createConnectorRuntime({ store: data });
  const set = { entityName: 'x_children' };
  const changeset = async (metadata = {}) =>
    (
      await connectors.invoke({
        connectorId: 'shared_commondataserviceforapps',
        operationId: 'ExecuteChangeset',
        parameters: {
          requests: [
            {
              name: 'Add',
              operationId: 'CreateRecord',
              parameters: { ...set, 'item/x_name': 'In a set', ...metadata },
            },
            {
              name: 'Change',
              operationId: 'UpdateOnlyRecord',
              parameters: { ...set, recordId: CHILD, 'item/x_name': 'In a set', ...metadata },
            },
          ],
        },
        context: { principal: profile },
      })
    ).body.responses.map(({ body }) => body);
  const rows = await changeset();
  assert.deepEqual(
    rows.map((row) => [row.x_name, row['@odata.context'], row['@odata.id'], row['@odata.editLink']]),
    ['v9.1', 'v9.2'].map((version, index) => {
      const edit = `x_children(${rows[index].x_childid})`;
      return ['In a set', `/api/data/${version}/$metadata#x_children/$entity`, `/api/data/${version}/${edit}`, edit];
    }),
  );
  for (const row of await changeset({ 'x-ms-odata-metadata-full': false }))
    assert.equal(Object.hasOwn(row, '@odata.id'), false);
});

// @test-kind observation: https://linnzawwin.blogspot.com/2025/07/dataverse-connectors-return-full.html compares full, omitted and minimal metadata on List rows.
test('List rows defaults to full metadata, keeps display annotations when disabled, and leaves FetchXML alone', async () => {
  const connectors = createConnectorRuntime({
    store: store([{ x_childid: CHILD, x_parentid: PARENT, statuscode: 1 }]),
  });
  const list = async (parameters) =>
    (
      await connectors.invoke({
        connectorId: 'shared_commondataserviceforapps',
        operationId: 'ListRecords',
        parameters: { entityName: 'x_children', ...parameters },
        context: { principal: profile },
      })
    ).body.value;
  const flag = 'x-ms-odata-metadata-full';
  const full = await list({});
  assert.deepEqual(await list({ [flag]: true }), full);
  assert.equal(full[0]['@odata.type'], '#Microsoft.Dynamics.CRM.x_child');
  const minimal = await list({ [flag]: false });
  assert.deepEqual(minimal.map(withoutEtag), [
    {
      ...lookup(PARENT, 'Invented parent'),
      x_childid: CHILD,
      statuscode: 1,
      [`statuscode${FORMATTED}`]: 'Open',
    },
  ]);
  const fetchXml = '<fetch><entity name="x_child"><attribute name="x_parentid"/></entity></fetch>';
  assert.deepEqual(await list({ fetchXml, [flag]: false }), await list({ fetchXml, [flag]: true }));
});

test('A row trigger body carries _<lookup>_value, choice integers, the id column and SdkMessage; GetItem reads the lookup id from it', async (t) => {
  const data = store();
  const action = (operationId, parameters, runAfter = {}) => ({
    type: 'OpenApiConnection',
    runAfter,
    inputs: { host: { apiId: API, operationId }, parameters },
  });
  const workflow = {
    file: '/invented/flow.json',
    active: true,
    activation: { sourceValue: 1 },
    definition: {
      properties: {
        definition: {
          triggers: {
            row: {
              type: 'OpenApiConnectionWebhook',
              inputs: {
                host: { apiId: API, operationId: 'SubscribeWebhookTrigger' },
                parameters: {
                  'subscriptionRequest/message': 1,
                  'subscriptionRequest/entityname': 'x_child',
                  'subscriptionRequest/scope': 4,
                },
              },
            },
          },
          actions: {
            parent: action('GetItem', {
              entityName: 'x_parents',
              recordId: "@triggerOutputs()?['body/_x_parentid_value']",
            }),
            note: action(
              'CreateRecord',
              {
                entityName: 'x_notes',
                'item/parentname': "@outputs('parent')?['body/x_name']",
                'item/childid': "@triggerOutputs()?['body/x_childid']",
                'item/status': "@add(triggerOutputs()?['body/statuscode'], 0)",
                'item/statuslabel': "@triggerOutputs()?['body/_statuscode_label']",
                'item/parenttable':
                  "@triggerOutputs()?['body/_x_parentid_value@Microsoft.Dynamics.CRM.lookuplogicalname']",
                'item/message': "@triggerOutputs()?['body/SdkMessage']",
                'item/storedshape': "@string(triggerOutputs()?['body/x_parentid'])",
              },
              { parent: ['Succeeded'] },
            ),
          },
        },
      },
    },
  };
  const workflows = new Map([[FLOW, workflow]]),
    identities = new Map([[FLOW, profile]]),
    notes = [];
  const runner = createFlowTriggerRunner({
    store: data,
    workflows: () => workflows,
    identities: () => identities,
    items: () => operationCatalogue({ portal: {}, workflows, handlers: { flowIdentities: identities }, overrides: {} }),
    diagnostic: (n) => notes.push(n),
  });
  t.after(() => runner.close());
  await data.create(
    'x_child',
    { x_childid: CHILD, x_name: 'Triggered', x_parentid: PARENT, statuscode: 2 },
    { admin: true },
  );
  await runner.drain();
  assert.deepEqual(
    notes.filter((n) => n.code === 'FLOW_TRIGGER_FAILED').map((n) => n.error?.message),
    [],
  );
  const [note] = data.snapshot().tables.x_note;
  assert.deepEqual(
    [
      note?.parentname,
      note?.childid,
      note?.status,
      note?.statuslabel,
      note?.parenttable,
      note?.message,
      note?.storedshape,
    ],
    ['Invented parent', CHILD, 2, 'Closed', 'x_parent', 'Create', ''],
  );
});
