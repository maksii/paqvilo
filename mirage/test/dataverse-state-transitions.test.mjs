// @test-kind unproven: local model of status transitions where a table lists none or a pack names them; the recorded answers are tagged below
import test from 'node:test';
import assert from 'node:assert/strict';
import { EXTENSION, validateTransitions } from '../lib/dataverse-state-transitions.mjs';
import { contractModuleFixture } from './contract-module-fixture.mjs';
import { NS } from '../lib/dataverse-soap-xml.mjs';

const TICKET = '55555555-5555-4555-8555-555555555555';
const PLAIN = '66666666-6666-4666-8666-666666666666';
const text = { dataverseType: 'nvarchar' };
const STATECODE = {
  dataverseType: 'int',
  options: [
    { value: 0, label: 'Active', invariantName: 'Active' },
    { value: 1, label: 'Inactive', invariantName: 'Inactive' },
  ],
};
// Status 1 allows 2 and 5; 2 allows 1 and 5; 5 lists no TransitionData (any target); 6 allows 1 only; 3 and 4 are inactive.
const STATUSCODE = {
  dataverseType: 'picklist',
  options: [
    { value: 1, label: 'New', state: 0, TransitionData: [2, 5] },
    { value: 2, label: 'Working', state: 0, TransitionData: [1, 5] },
    { value: 5, label: 'Waiting', state: 0 },
    { value: 6, label: 'Parked', state: 0, TransitionData: [1] },
    { value: 3, label: 'Done', state: 1, TransitionData: [] },
    { value: 4, label: 'Cancelled', state: 1, TransitionData: [] },
  ],
};
const mappings = {
  x_ticket: {
    logicalName: 'x_ticket',
    entitySet: 'x_tickets',
    idColumn: 'x_ticketid',
    nameColumn: 'x_name',
    dataverseMetadata: { EnforceStateTransitions: true },
    relationships: {},
    fields: { x_name: text, statecode: STATECODE, statuscode: STATUSCODE },
  },
  x_plain: {
    logicalName: 'x_plain',
    entitySet: 'x_plains',
    idColumn: 'x_plainid',
    nameColumn: 'x_name',
    relationships: {},
    fields: { x_name: text, statecode: STATECODE, statuscode: STATUSCODE },
  },
};
const seed = (status = 1) => ({
  x_ticket: [{ x_ticketid: TICKET, x_name: 'Invented ticket', statecode: 0, statuscode: status }],
  x_plain: [{ x_plainid: PLAIN, x_name: 'Invented plain', statecode: 0, statuscode: status }],
});

async function setup(t, { status = 1, options = {} } = {}) {
  const diagnostics = [];
  const tables = seed(status);
  const fixture = await contractModuleFixture(t, {
    mappings,
    tables,
    extension: EXTENSION,
    options: { diagnostic: (entry) => diagnostics.push(entry), ...options },
  });
  const rowOf = (table, id) => fixture.store.state.tables[table].find((row) => row[`${table}id`] === id);
  return { ...fixture, diagnostics, rowOf };
}

// A refused write answers 400 with the documented inner code; the envelope carries it as error.code.
async function refused(response, pattern) {
  const raw = await response.text();
  assert.equal(response.status, 400, raw);
  const body = JSON.parse(raw);
  assert.equal(String(body.error.code).toLowerCase(), '0x8004f00e');
  if (pattern) assert.match(body.error.message, pattern);
  return body;
}

const patch = (request, table, id, body) => request('PATCH', `/${table}s(${id})`, body);

test('an allowed status change on an enforced table is stored', async (t) => {
  const { request, json, rowOf } = await setup(t);
  await json(await patch(request, 'x_ticket', TICKET, { statecode: 0, statuscode: 2 }), 200);
  assert.equal(rowOf('x_ticket', TICKET).statuscode, 2);
});

test('a status change the current status does not allow is refused and stores nothing', async (t) => {
  const { request, rowOf } = await setup(t);
  await refused(await patch(request, 'x_ticket', TICKET, { statecode: 0, statuscode: 6 }));
  assert.equal(rowOf('x_ticket', TICKET).statuscode, 1);
});

test('a PATCH that changes the state to an allowed status in that state is stored', async (t) => {
  // Update (PATCH of statecode/statuscode) is the Web API way to change state; only the allowed-target list applies.
  const { request, json, rowOf } = await setup(t, { status: 5, options: { transitions: { x_ticket: { 5: [3] } } } });
  await json(await patch(request, 'x_ticket', TICKET, { statecode: 1, statuscode: 3 }), 200);
  assert.equal(rowOf('x_ticket', TICKET).statecode, 1);
  assert.equal(rowOf('x_ticket', TICKET).statuscode, 3);
});

test('a state change to a status that is not allowed is refused whichever state it belongs to', async (t) => {
  const { request, rowOf } = await setup(t, { status: 5, options: { transitions: { x_ticket: { 5: [3] } } } });
  await refused(
    await patch(request, 'x_ticket', TICKET, { statecode: 1, statuscode: 4 }),
    /^Entity: x_ticket does not have valid status code$/,
  );
  assert.equal(rowOf('x_ticket', TICKET).statuscode, 5);
  assert.equal(rowOf('x_ticket', TICKET).statecode, 0);
});

test('SOAP SetState on an enforced table changes the state through the same check', async (t) => {
  const { server, rowOf } = await setup(t, { status: 5, options: { transitions: { x_ticket: { 5: [3] } } } });
  // The fixture's application (contract-module-fixture.mjs APP_ID and secret) signs in for the SOAP endpoint.
  const token = await (
    await fetch(`${server.origin}/${server.tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: '77777777-7777-4777-8777-777777777777',
        client_secret: 'contract-module-secret',
        scope: `${server.origin}/.default`,
      }),
    })
  ).json();
  const DECL = Object.entries(NS)
    .map(([p, uri]) => `xmlns:${p}="${uri}"`)
    .join(' ');
  const option = (key, value) =>
    `<a:KeyValuePairOfstringanyType><b:key>${key}</b:key><b:value i:type="a:OptionSetValue"><a:Value>${value}</a:Value></b:value></a:KeyValuePairOfstringanyType>`;
  const setState = (status) =>
    fetch(`${server.origin}/XRMServices/2011/Organization.svc/web`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token.access_token}`, 'content-type': 'text/xml; charset=utf-8' },
      body:
        `<s:Envelope ${DECL}><s:Body><Execute xmlns="${NS.svc}"><request i:type="a:SetStateRequest"><a:Parameters>` +
        `<a:KeyValuePairOfstringanyType><b:key>EntityMoniker</b:key><b:value i:type="a:EntityReference"><a:Id>${TICKET}</a:Id><a:LogicalName>x_ticket</a:LogicalName><a:Name i:nil="true"/></b:value></a:KeyValuePairOfstringanyType>` +
        `${option('State', 1)}${option('Status', status)}</a:Parameters><a:RequestName>SetState</a:RequestName></request></Execute></s:Body></s:Envelope>`,
    });
  const refusedSoap = await setState(4);
  const fault = await refusedSoap.text();
  assert.equal(refusedSoap.status, 500, fault);
  assert.match(fault, /<ErrorCode>-2147160050<\/ErrorCode>/);
  assert.match(fault, /<Message>Entity: x_ticket does not have valid status code<\/Message>/);
  assert.equal(rowOf('x_ticket', TICKET).statuscode, 5);
  const accepted = await setState(3);
  const text = await accepted.text();
  assert.equal(accepted.status, 200, text);
  assert.match(text, /SetStateResponse/);
  assert.equal(rowOf('x_ticket', TICKET).statecode, 1);
  assert.equal(rowOf('x_ticket', TICKET).statuscode, 3);
});

test('a table without enforcement is untouched', async (t) => {
  const { request, json, rowOf, diagnostics } = await setup(t);
  await json(await patch(request, 'x_plain', PLAIN, { statuscode: 3, statecode: 1 }), 200);
  assert.equal(rowOf('x_plain', PLAIN).statuscode, 3);
  assert.equal(rowOf('x_plain', PLAIN).statecode, 1, 'a plain table takes the state change with the status');
  assert.equal(diagnostics.filter((entry) => entry.table === 'x_plain').length, 0);
});

test('a status without TransitionData allows any same-state change and reports it once', async (t) => {
  const { request, json, rowOf, diagnostics, store } = await setup(t, { status: 5 });
  await json(await patch(request, 'x_ticket', TICKET, { statecode: 0, statuscode: 2 }), 200);
  store.state.tables.x_ticket[0].statuscode = 5;
  await json(await patch(request, 'x_ticket', TICKET, { statecode: 0, statuscode: 1 }), 200);
  assert.equal(rowOf('x_ticket', TICKET).statuscode, 1);
  assert.equal(
    diagnostics.filter((entry) => entry.code === 'STATE_TRANSITIONS_UNCONFIGURED' && entry.status === 5).length,
    1,
  );
});

test('explicit transitions win over the metadata and enforce a table without the flag', async (t) => {
  const { request, json, rowOf } = await setup(t, { options: { transitions: { x_plain: { 1: [5] } } } });
  await refused(await patch(request, 'x_plain', PLAIN, { statecode: 0, statuscode: 2 }));
  assert.equal(rowOf('x_plain', PLAIN).statuscode, 1, 'the metadata lists 2 for status 1, the explicit map does not');
  await json(await patch(request, 'x_plain', PLAIN, { statecode: 0, statuscode: 5 }), 200);
  assert.equal(rowOf('x_plain', PLAIN).statuscode, 5);
});

const isValid = async ({ request, json }, entitySet, id, status, state) => {
  const entity = encodeURIComponent(JSON.stringify({ '@odata.id': `${entitySet}(${id})` }));
  const response = await request(
    'GET',
    `/IsValidStateTransition(Entity=@e,NewState='${state}',NewStatus=${status})?@e=${entity}`,
  );
  return (await json(response, 200))['IsValid'];
};

// @test-kind observation: a table that enforces its transitions answers IsValid null for an allowed target, a refused one,
// the current status and a status of the other state (recorded 2026-12-23, two runs); one that does not refuses the message
test('IsValidStateTransition holds no verdict on an enforced table, and a plain table refuses the message', async (t) => {
  const fixture = await setup(t);
  for (const [status, state] of [
    [2, '0'],
    [6, 'Active'],
    [1, 'Active'],
    [3, 'Active'],
  ])
    assert.equal(await isValid(fixture, 'x_tickets', TICKET, status, state), null, `${state} ${status}`);
  // A table that does not enforce transitions refuses the message (recorded native IsValidStateTransition.success).
  const plain = encodeURIComponent(JSON.stringify({ '@odata.id': `x_plains(${PLAIN})` }));
  const refused = await fixture.request(
    'GET',
    `/IsValidStateTransition(Entity=@e,NewState='1',NewStatus=3)?@e=${plain}`,
  );
  assert.equal(refused.status, 405);
});

test('IsValidStateTransition is answered for a table that explicit transitions enforce', async (t) => {
  const fixture = await setup(t, { options: { transitions: { x_plain: { 1: [5] } } } });
  assert.equal(await isValid(fixture, 'x_plains', PLAIN, 5, '0'), null);
});

const STAGE = '88888888-8888-4888-8888-888888888888';
// Active(1) to Checked or Inactive, Checked to Approved or Inactive, Approved to Inactive, Inactive to Active.
const stageMappings = {
  x_stage: {
    logicalName: 'x_stage',
    entitySet: 'x_stages',
    idColumn: 'x_stageid',
    nameColumn: 'x_name',
    dataverseMetadata: { EnforceStateTransitions: true, schemaName: 'x_stage' },
    stateStatusDefaults: { 0: 1, 1: 2 },
    relationships: {},
    fields: {
      x_name: text,
      statecode: { ...STATECODE, dataverseType: 'state' },
      statuscode: {
        dataverseType: 'status',
        options: [
          { value: 1, label: 'Active', state: 0, TransitionData: transitions(1, 3, 2) },
          { value: 3, label: 'Checked', state: 0, TransitionData: transitions(3, 4, 2) },
          { value: 4, label: 'Approved', state: 0, TransitionData: transitions(4, 2) },
          { value: 2, label: 'Inactive', state: 1, TransitionData: transitions(2, 1) },
        ],
      },
    },
  },
};
function transitions(from, ...targets) {
  const list = targets.map((to) => `<allowedtransition sourcestatusid="${from}" tostatusid="${to}" />`).join('');
  return `<allowedtransitions xmlns="http://schemas.microsoft.com/crm/2009/WebServices">${list}</allowedtransitions>`;
}

// @test-kind observation: writes of statuscode and statecode on a table with enforced transitions, a fresh row for each
// case (recorded 2026-12-23, two runs)
test('only a write that names the state and the status is checked against the transitions', async (t) => {
  const { request, store } = await contractModuleFixture(t, { mappings: stageMappings, extension: EXTENSION });
  const noStatus = ['0x8004f00e', 'Entity: x_stage does not have valid status code'];
  const otherState = (status) => [
    '0x80048408',
    `${status} is not a valid status code for state code x_stageState.Active on x_stage with Id ${STAGE}.`,
  ];
  // [status before, body, refusal or null, status after]
  const cases = [
    [1, { statuscode: 3 }, null, 3],
    [1, { statuscode: 4 }, null, 4],
    [1, { statuscode: 1 }, null, 1],
    [1, { statuscode: 2 }, otherState(2), 1],
    [4, { statuscode: 2 }, otherState(2), 4],
    [1, { statecode: 0, statuscode: 3 }, null, 3],
    [1, { statecode: 1, statuscode: 2 }, null, 2],
    [1, { statecode: 0, statuscode: 4 }, noStatus, 1],
    [1, { statecode: 0, statuscode: 1 }, noStatus, 1],
    [1, { statecode: 1 }, null, 2],
  ];
  for (const headers of [{ 'if-match': '*' }, {}])
    for (const [from, body, refusal, after] of cases) {
      const label = `${from} ${JSON.stringify(body)} ${JSON.stringify(headers)}`;
      store.state.tables.x_stage = [
        { x_stageid: STAGE, x_name: 'Invented stage', statecode: 0, statuscode: from, versionnumber: 1 },
      ];
      const response = await request('PATCH', `/x_stages(${STAGE})`, body, { prefer: '', ...headers });
      const raw = await response.text();
      assert.equal(response.status, refusal ? 400 : 204, `${label}: ${raw}`);
      if (refusal) {
        const { code, message } = JSON.parse(raw).error;
        assert.deepEqual([code, message], refusal, label);
      }
      const [row] = store.state.tables.x_stage;
      assert.equal(row.statuscode, after, label);
      assert.equal(row.statecode, after === 2 ? 1 : 0, label);
    }
});

// @test-kind observation: a create is stored with any status of its state (recorded 2026-12-23, two runs)
test('a create is not a transition', async (t) => {
  const { request, store } = await contractModuleFixture(t, { mappings: stageMappings, extension: EXTENSION });
  const response = await request('POST', '/x_stages', { x_name: 'Approved at once', statuscode: 4 }, { prefer: '' });
  assert.equal(response.status, 204, await response.text());
  assert.equal(store.state.tables.x_stage.find((row) => row.x_name === 'Approved at once').statuscode, 4);
});

// @test-kind contract: Paqvilo's transition map validation (configuration shape and refusal messages)
test('the validator accepts the documented shape and rejects bad shapes', () => {
  assert.deepEqual(validateTransitions(undefined), {});
  assert.deepEqual(validateTransitions({ X_Ticket: { 1: [2, 2, 5], 3: [] } }), { x_ticket: { 1: [2, 5], 3: [] } });
  assert.throws(() => validateTransitions([]), /map table names/);
  assert.throws(() => validateTransitions({ 'bad table': { 1: [2] } }), /table logical name/);
  assert.throws(() => validateTransitions({ x_ticket: [1] }), /map statuscodes/);
  assert.throws(() => validateTransitions({ x_ticket: { one: [2] } }), /whole number/);
  assert.throws(() => validateTransitions({ x_ticket: { 1: 2 } }), /array of statuscode integers/);
  assert.throws(() => validateTransitions({ x_ticket: { 1: ['2'] } }), /array of statuscode integers/);
  assert.throws(() => validateTransitions({ x_ticket: { 1: [-1] } }), /array of statuscode integers/);
  assert.throws(() => validateTransitions({ x_ticket: {}, X_TICKET: {} }), /repeats table/);
});

// @test-kind contract: the extension's capability record (Paqvilo design)
test('describe reports a behaviour level with the metadata requirement', () => {
  const record = EXTENSION.describe();
  assert.equal(record.level, 'behaviour');
  assert.deepEqual(record.requires, ['metadata:TransitionData']);
  assert.deepEqual(record.operations, ['StatusTransition', 'IsValidStateTransition']);
});
