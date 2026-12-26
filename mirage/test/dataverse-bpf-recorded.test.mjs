// @test-kind observation: recorded 2026-12-23 (two agreeing runs): the instance a new row gets, each move of it with its traversedpath, its refusals and its states, on a table with two flows; invented rows, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import { EXTENSION } from '../lib/dataverse-bpf.mjs';
import { contractModuleFixture } from './contract-module-fixture.mjs';

const id = (n) => `83000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const FLOW_P = id(1);
const FLOW_Q = id(2);
const [P1, P2, P3, Q1] = [11, 12, 13, 21].map(id);
const CRM = 'Microsoft.Dynamics.CRM';
const guid = { dataverseType: 'uniqueidentifier' };
const lookup = (table) => ({ dataverseType: 'lookup', targets: [table] });

const instanceTable = (name) => ({
  logicalName: name,
  entitySet: `${name}s`,
  idColumn: 'businessprocessflowinstanceid',
  fields: {
    businessprocessflowinstanceid: guid,
    processid: lookup('workflow'),
    activestageid: lookup('processstage'),
    bpf_x_orderid: lookup('x_order'),
    traversedpath: { dataverseType: 'nvarchar', maxLength: 1250 },
    completedon: { dataverseType: 'datetime' },
    statecode: { dataverseType: 'state' },
    statuscode: {
      dataverseType: 'status',
      statuses: [
        { value: 1, state: 0 },
        { value: 2, state: 1 },
        { value: 3, state: 1 },
      ],
    },
  },
  relationships: Object.fromEntries(
    [
      ['processid', 'workflow', 'workflowid'],
      ['activestageid', 'processstage', 'processstageid'],
      ['bpf_x_orderid', 'x_order', 'x_orderid'],
    ].map(([column, entity, to]) => [column, { entity, from: column, to, many: false }]),
  ),
});
const MAPPINGS = {
  x_order: {
    logicalName: 'x_order',
    entitySet: 'x_orders',
    idColumn: 'x_orderid',
    nameColumn: 'x_name',
    fields: { x_orderid: guid, x_name: { dataverseType: 'nvarchar' } },
  },
  x_flow: instanceTable('x_flow'),
  x_flowq: instanceTable('x_flowq'),
};
const flow = (workflowid, uniquename, processorder, stages) => ({
  workflowid,
  name: uniquename,
  uniquename,
  processorder,
  category: 4,
  type: 1,
  statecode: 1,
  statuscode: 2,
  primaryentity: 'x_order',
  clientdata: JSON.stringify({ stages: stages.map(([stageid, stagename]) => ({ stageid, stagename })) }),
});
const STAGES_P = [P1, P2, P3].map((stage, index) => [stage, `Stage ${index + 1}`]);
const STAGES_Q = [[Q1, 'Other 1']];
const stageRows = (processid, stages) =>
  stages.map(([processstageid, stagename]) => ({ processstageid, processid, stagename }));
const TABLES = {
  // The first flow in order is not the first one stored.
  workflow: [flow(FLOW_Q, 'x_flowq', 2, STAGES_Q), flow(FLOW_P, 'x_flow', 1, STAGES_P)],
  processstage: [...stageRows(FLOW_P, STAGES_P), ...stageRows(FLOW_Q, STAGES_Q)],
};

async function start(t) {
  const { store, request } = await contractModuleFixture(t, {
    mappings: MAPPINGS,
    tables: TABLES,
    extension: EXTENSION,
  });
  const send = async (method, path, body) => {
    const response = await request(method, path, body, { prefer: 'return=minimal' });
    const text = await response.text();
    const { error } = text ? JSON.parse(text) : {};
    return { status: response.status, id: response.headers.get('odata-entityid'), text, error };
  };
  const rows = (table = 'x_flow') => store.state.tables[table] ?? [];
  // The state of the instance: [stage, path, state, status].
  const seen = () => {
    const [row] = rows();
    return [row.activestageid.id ?? row.activestageid, row.traversedpath, row.statecode, row.statuscode];
  };
  const order = async (x_orderid = id(90)) => {
    assert.equal((await send('POST', '/x_orders', { x_orderid, x_name: 'Invented' })).status, 204);
    return x_orderid;
  };
  const patch = (body) => send('PATCH', `/x_flows(${rows()[0].businessprocessflowinstanceid})`, body);
  const move = (stage, more = {}) => patch({ 'activestageid@odata.bind': `/processstages(${stage})`, ...more });
  const post = (x_orderid, stage, more = {}) =>
    send('POST', '/x_flows', {
      'bpf_x_orderid@odata.bind': `/x_orders(${x_orderid})`,
      'activestageid@odata.bind': `/processstages(${stage})`,
      ...more,
    });
  return { store, send, rows, seen, order, patch, move, post };
}
const path = (...stages) => stages.join(',');
const refusal = ({ status, error }) => [status, error?.code, error?.message];
const notValid = (stage) => [
  400,
  '0x80060458',
  `Validation error: Stage ID ${stage} is not valid for Business Process. Valid stages are: Stage 1 (ID = ${P1}); Stage 2 (ID = ${P2}); Stage 3 (ID = ${P3}); `,
];

test('a new row gets an instance of the first flow, and each move keeps the path', async (t) => {
  const { rows, seen, order, move } = await start(t);
  await order();
  assert.deepEqual(seen(), [P1, P1, 0, 1]);
  assert.equal(rows('x_flowq').length, 0);
  for (const [stage, expected] of [
    [P2, path(P1, P2)],
    [P3, path(P1, P2, P3)],
    [P1, P1],
    [P3, path(P1, P2, P3)],
    [P2, path(P1, P2)],
    [P2, path(P1, P2)],
  ]) {
    const answer = await move(stage);
    assert.equal(answer.status, 204, answer.text);
    assert.deepEqual(seen(), [stage, expected, 0, 1]);
  }
  const sent = await move(P3, { traversedpath: path(P1, P3) });
  assert.equal(sent.status, 204, sent.text);
  assert.deepEqual(seen(), [P3, path(P1, P3), 0, 1], 'a sent path is kept');
});

test('a foreign stage and a wrong path are refused, and an empty stage changes nothing', async (t) => {
  const { seen, order, patch, move } = await start(t);
  await order();
  await move(P2);
  const before = seen();
  for (const stage of [Q1, id(99)]) assert.deepEqual(refusal(await move(stage)), notValid(stage));
  for (const [traversedpath, message] of [
    ['x', 'Last stage in the travesedpath must be a valid guid'],
    [
      path(P1, Q1),
      `Validation error: Stage ID ‘${Q1}’ is not present in Business Process. Please contact your system administrator.`,
    ],
    [
      path(P2, P1),
      `First Stage ID in traversed path ‘${P2}’ does not match first Stage ID in Business Process ‘${P1}’. Please contact your system administrator.`,
    ],
  ])
    assert.deepEqual(refusal(await patch({ traversedpath })), [400, '0x80040216', message]);
  assert.equal((await patch({ 'activestageid@odata.bind': null })).status, 204);
  assert.deepEqual(seen(), before);
});

test('an instance is finished at the last stage only, and is not moved until it is active again', async (t) => {
  const { rows, seen, order, patch, move } = await start(t);
  await order();
  assert.deepEqual(refusal(await patch({ statecode: 1, statuscode: 2 })), [
    400,
    '0x80092002',
    'Invalid change process status request. Current process status is 0, which cannot transition to Finished.',
  ]);
  await move(P3);
  for (const statuscode of [2, 3]) {
    assert.equal((await patch({ statecode: 1, statuscode })).status, 204);
    assert.ok(rows()[0].completedon);
    assert.deepEqual(refusal(await move(P1)), [
      400,
      '0x80060377',
      'Invalid stage transition. Stage transition is not allowed on inactive processes.',
    ]);
    assert.deepEqual(seen(), [P3, path(P1, P2, P3), 1, statuscode]);
    assert.equal((await patch({ statecode: 0, statuscode: 1 })).status, 204);
    assert.equal(rows()[0].completedon, null);
    assert.deepEqual(seen(), [P3, path(P1, P2, P3), 0, 1]);
  }
});

test('a record has one instance of a flow, and a new one may start at a later stage', async (t) => {
  const { send, rows, seen, order, post } = await start(t);
  const record = await order();
  const [{ businessprocessflowinstanceid: first }] = rows();
  const second = await post(record, P2);
  assert.equal(second.status, 204, second.text);
  assert.ok(second.id.endsWith(`x_flows(${first})`), second.id);
  assert.deepEqual([rows().length, ...seen()], [1, P1, P1, 0, 1]);
  for (const more of [{}, { traversedpath: path(P1, P2) }]) {
    assert.equal((await send('DELETE', `/x_flows(${rows()[0].businessprocessflowinstanceid})`)).status, 204);
    const made = await post(record, P2, more);
    assert.equal(made.status, 204, made.text);
    assert.deepEqual([rows().length, ...seen()], [1, P2, path(P1, P2), 0, 1]);
  }
  await send('DELETE', `/x_flows(${rows()[0].businessprocessflowinstanceid})`);
  assert.deepEqual(refusal(await post(record, Q1)), notValid(Q1));
  assert.equal(rows().length, 0);
});

test('SetProcess starts the other flow at its first stage and leaves the first instance', async (t) => {
  const { send, rows, seen, order, move } = await start(t);
  const record = await order();
  await move(P2);
  const set = (workflowid) =>
    send('POST', '/SetProcess', {
      Target: { '@odata.type': `${CRM}.x_order`, x_orderid: record },
      NewProcess: { '@odata.type': `${CRM}.workflow`, workflowid },
    });
  const answer = await set(FLOW_Q);
  assert.equal(answer.status, 204, answer.text);
  const [other] = rows('x_flowq');
  assert.deepEqual(
    [rows('x_flowq').length, other.activestageid.id ?? other.activestageid, other.traversedpath],
    [1, Q1, Q1],
  );
  assert.deepEqual(seen(), [P2, path(P1, P2), 0, 1]);
});

// @test-kind unproven: the order of a flow without a readable stage list, and paths no recording has
test('the stage rows give the stages of a flow without a readable list', async (t) => {
  const { store, order, seen, post, move } = await start(t);
  store.state.tables.workflow.find((row) => row.workflowid === FLOW_P).clientdata = null;
  const record = await order();
  assert.equal(store.state.tables.x_flow?.length ?? 0, 0, 'no instance is made without a known first stage');
  assert.equal((await post(record, P1)).status, 204);
  assert.equal((await move(P3, { traversedpath: path(P1, P3) })).status, 204);
  assert.equal((await move(P2)).status, 204);
  assert.deepEqual(seen(), [P2, path(P1, P2), 0, 1]);
});

// @test-kind unproven: the refusal is recorded for a record without an instance; with one, every kind of create gives it too
test('a stage of another flow is refused in every write that creates an instance', async (t) => {
  const { send, rows, seen, order, post } = await start(t);
  const record = await order();
  const columns = (stage) => ({
    'bpf_x_orderid@odata.bind': `/x_orders(${record})`,
    'activestageid@odata.bind': `/processstages(${stage})`,
  });
  const writes = {
    POST: (stage) => post(record, stage),
    PATCH: (stage) => send('PATCH', `/x_flows(${id(501)})`, columns(stage)),
  };
  for (const name of ['CreateMultiple', 'UpsertMultiple'])
    writes[name] = (stage) =>
      send('POST', `/x_flows/${CRM}.${name}`, {
        Targets: [{ '@odata.type': `${CRM}.x_flow`, businessprocessflowinstanceid: id(501), ...columns(stage) }],
      });
  for (const [name, write] of Object.entries(writes)) {
    assert.deepEqual(refusal(await write(Q1)), notValid(Q1), name);
    assert.deepEqual([rows().length, ...seen()], [1, P1, P1, 0, 1], name);
  }
  // Mirage stores the row of an upsert, with the path to its stage.
  assert.equal((await writes.PATCH(P2)).status, 204);
  assert.equal(rows().at(-1).traversedpath, path(P1, P2));
});

// @test-kind unproven: no recording has a flow whose stages cannot be read; it is finished, abandoned and reactivated, and a sent path is stored
test('an instance of a flow without readable stages can be finished', async (t) => {
  const { store, rows, patch, post, order } = await start(t);
  await order();
  for (const row of store.state.tables.workflow) row.clientdata = null;
  store.state.tables.processstage = [];
  assert.equal((await patch({ traversedpath: path(P1, P2) })).status, 204);
  assert.equal((await patch({ statecode: 1, statuscode: 2 })).status, 204);
  const [{ statecode, statuscode, completedon, traversedpath }] = rows();
  assert.deepEqual([statecode, statuscode, Boolean(completedon), traversedpath], [1, 2, true, path(P1, P2)]);
  assert.equal((await patch({ statecode: 0, statuscode: 1 })).status, 204);
  assert.equal((await patch({ statecode: 1, statuscode: 3 })).status, 204);
  store.state.tables.x_flow = [];
  const refused = await post(id(90), P1);
  assert.deepEqual([refused.status, refused.error.code], [400, '0x80060458'], 'no stage is known');
});

// @test-kind contract: the work of a create does not grow with the number of stored instances
test('a new row finds its instance and a free id without a pass over all instances', async (t) => {
  const { store, order } = await start(t);
  const count = 2000;
  let reads = 0;
  store.state.tables.x_flow = Array.from({ length: count }, (_, n) => {
    const row = { activestageid: P1, traversedpath: P1, statecode: 0, statuscode: 1 };
    const counted = (value) => ({ enumerable: true, configurable: true, get: () => ((reads += 1), value) });
    return Object.defineProperties(row, {
      businessprocessflowinstanceid: counted(id(100000 + n)),
      bpf_x_orderid: counted(id(200000 + n)),
    });
  });
  await order(id(91)); // builds the indexes
  assert.ok(reads >= count, `${reads} reads build the indexes`);
  const before = [reads, store.work.rowsVisited];
  await order(id(92));
  await order(id(93));
  assert.equal(store.state.tables.x_flow.length, count + 3);
  const [read, visited] = [reads - before[0], store.work.rowsVisited - before[1]];
  assert.ok(read < count && visited < count, `${read} reads, ${visited} rows visited`);
});
