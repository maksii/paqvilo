// @test-kind observation: the place, answer and annotations of a server business rule that shows an error, recorded 2026-12-24, two runs
// Two rules of one table limit a number. Steps before and after them change it or throw. Invented schema and values,
// loopback only.
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { pluginCatalogue } from '../lib/exported-plugins.mjs';
import { envelope, NS } from '../lib/dataverse-soap-xml.mjs';
import { createTraceStore } from '../lib/trace-store.mjs';
import { APPS, startSecuredOrganization } from './support/secured-reads.mjs';

const id = (n) => `99999999-9999-4999-8999-${String(n).padStart(12, '0')}`;
const [BOX, FIRST, SECOND] = [1, 11, 12].map(id);
const mappings = {
  x_box: {
    logicalName: 'x_box',
    entitySet: 'x_boxes',
    idColumn: 'x_boxid',
    nameColumn: 'x_name',
    fields: {
      x_name: { dataverseType: 'nvarchar' },
      x_number: { dataverseType: 'int' },
      x_note: { dataverseType: 'nvarchar' },
    },
  },
};
const limit = (workflowid, name, above, then) => ({
  workflowid,
  name,
  category: 2,
  type: 1,
  mode: 1,
  statecode: 1,
  statuscode: 2,
  primaryentity: 'x_box',
  processtriggerscope: 2,
  xaml: `<Activity><ConditionBranchStep><Condition Attribute="x_number" Operator="gt" Value="${above}"/><Then>${then}</Then></ConditionBranchStep></Activity>`,
});
const shows = (text) => `<SetMessageStep Attribute="x_number" Message="${text}"/>`;
const RULES = [
  limit(FIRST, 'Limit 700', 700, shows('At most 700.')),
  limit(SECOND, 'Limit 500', 500, shows('At most 500.')),
];
const STAGES = ['Create', 'Update'].flatMap((message) => [10, 20].map((stage) => ({ message, stage })));

let organization,
  backend,
  run = {};
before(async () => {
  organization = await startSecuredOrganization({
    envPrefix: 'PAQ_RULE_ORDER',
    mappings,
    apps: { admin: APPS.admin },
  });
  const steps = STAGES.map(({ message, stage }, n) => ({
    id: id(100 + n),
    name: `${message} ${stage}`,
    entity: 'x_box',
    message,
    stage,
    enabled: true,
    rank: 1,
    mode: 0,
    typeName: `Contoso.${message}${stage}`,
    assemblyId: 'contoso',
    supportedDeployment: 0,
    filteringAttributes: [],
    images: [],
  }));
  const handlers = new Map(
    steps.map(({ typeName, message, stage }) => [typeName, (context) => run[`${message} ${stage}`]?.(context)]),
  );
  const items = pluginCatalogue({ plugins: { steps }, handlers, overrides: {}, uploadedAssemblies: 'placeholder' });
  backend = await createOrganizationBackend({ store: organization.store, handlers, items: () => items });
});
after(async () => {
  await backend?.close();
  await organization?.close();
});
const useRules = (rules) =>
  organization.store.transact(() => {
    const { tables } = organization.store.state;
    tables.x_box = [{ x_boxid: BOX, x_name: 'stored', x_number: 1, versionnumber: 1 }];
    tables.workflow = structuredClone(rules);
  });
beforeEach(async () => {
  run = {};
  await useRules(RULES);
});

const send = async (method, route, body, headers = {}) => {
  const response = await fetch(`${organization.transport.origin}/api/data/v9.2/${route}`, {
    method,
    headers: {
      authorization: `Bearer ${organization.tokens.admin}`,
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, error: text ? JSON.parse(text).error : undefined };
};
const WRITES = {
  Create: (x_number, headers) => send('POST', 'x_boxes', { x_name: 'new', x_number }, headers),
  Update: (x_number, headers) => send('PATCH', `x_boxes(${BOX})`, { x_number }, { 'if-match': '*', ...headers }),
};
const refusal = (message) => ({ status: 400, error: { code: '0x80040265', message } });
const rows = () => organization.store.snapshot().tables.x_box;
const nothingWritten = (label) =>
  assert.deepEqual(
    rows().map((row) => [row.x_name, row.x_number]),
    [['stored', 1]],
    label,
  );

test('a rule answers with its text, and only the first of two that both hit', async () => {
  for (const [message, write] of Object.entries(WRITES)) {
    assert.deepEqual(await write(600), refusal('At most 500.'), message);
    assert.deepEqual(await write(800), refusal('At most 700.'), message);
    nothingWritten(message);
    assert.equal((await write(500)).status, 204, message);
    await useRules(RULES);
  }
});

test('the annotations name the workflow plug-in and the rules that ran', async () => {
  const annotations = { prefer: 'odata.include-annotations="*"' };
  for (const [message, write] of Object.entries(WRITES)) {
    const { error } = await write(600, annotations);
    const detail = (name) => error[`@Microsoft.PowerApps.CDS.ErrorDetails.${name}`];
    assert.equal(
      detail('ApiExceptionSourceKey'),
      'Plugin/Microsoft.Crm.ObjectModel.SyncWorkflowExecutionPlugin',
      message,
    );
    assert.equal(detail('ApiExceptionMessageName'), 'IsvAborted');
    assert.equal(detail('ApiExceptionHttpStatusCode'), '400');
    assert.equal(detail('OperationStatus'), '0');
    for (const trace of [detail('Plugin.PluginTrace'), error['@Microsoft.PowerApps.CDS.TraceText']]) {
      const lines = trace.split('\r\n');
      assert.equal(lines.length, 4);
      assert.ok(lines[0].startsWith(`Starting sync workflow 'Limit 700', Id: `));
      assert.ok(lines[1].endsWith('completed successfully'));
      assert.ok(lines[2].startsWith(`Starting sync workflow 'Limit 500', Id: `));
      assert.ok(lines[3].endsWith(`terminated with error 'At most 500.'`));
    }
    const both = await write(800, annotations);
    assert.doesNotMatch(both.error['@Microsoft.PowerApps.CDS.TraceText'], /Limit 500/);
  }
});

test('one row over the limit fails a whole CreateMultiple', async () => {
  const answer = await send('POST', 'x_boxes/Microsoft.Dynamics.CRM.CreateMultiple', {
    Targets: [1, 600].map((x_number) => ({ '@odata.type': 'Microsoft.Dynamics.CRM.x_box', x_name: 'new', x_number })),
  });
  assert.deepEqual(answer, refusal('At most 500.'));
  nothingWritten();
});

test('a SOAP Create answers 500 with the code and the text', async () => {
  const pair = `<a:KeyValuePairOfstringanyType><b:key>x_number</b:key><b:value i:type="c:int" xmlns:c="http://www.w3.org/2001/XMLSchema">600</b:value></a:KeyValuePairOfstringanyType>`;
  const { status, text } = await organization.soap(
    'admin',
    envelope(
      `<Create xmlns="${NS.svc}"><entity><a:Attributes>${pair}</a:Attributes><a:LogicalName>x_box</a:LogicalName></entity></Create>`,
    ),
  );
  assert.equal(status, 500, text);
  assert.match(text, /-2147220891/);
  assert.match(text, /At most 500\./);
});

test('the rules run after the stage 10 steps and before the stage 20 steps', async () => {
  const refuse = () => {
    throw new Error('Contoso refuses this write');
  };
  for (const [message, write] of Object.entries(WRITES)) {
    run = { [`${message} 10`]: refuse };
    assert.match((await write(600)).error.message, /Contoso refuses this write/, message);
    run = { [`${message} 10`]: () => ({ target: { x_number: 600 } }) };
    assert.deepEqual(await write(2), refusal('At most 500.'), message);
    run = { [`${message} 20`]: refuse };
    assert.deepEqual(await write(600), refusal('At most 500.'), message);
    nothingWritten(message);
    run = { [`${message} 20`]: () => ({ target: { x_number: 600 } }) };
    assert.equal((await write(2)).status, 204, message);
    assert.equal(rows().at(-1).x_number, 600, message);
    await useRules(RULES);
  }
});

// @test-kind unproven: a stage 10 step that lowers or removes the value follows from the recorded order; neither is recorded
test('a stage 10 step that lowers or removes the value lets the write pass', async () => {
  for (const [message, write] of Object.entries(WRITES)) {
    run = { [`${message} 10`]: () => ({ target: { x_number: 3 } }) };
    assert.equal((await write(600)).status, 204, message);
    assert.equal(rows().at(-1).x_number, 3, message);
    await useRules(RULES);
  }
});

// @test-kind unproven: rules that set a value are not recorded; Mirage keeps them before the stage 10 steps
test('a rule that sets a value runs before the stage 10 steps, which see the value', async () => {
  await useRules([limit(FIRST, 'Note', 100, '<SetAttributeValueStep Attribute="x_note" Value="&quot;high&quot;"/>')]);
  let seen;
  run = {
    'Create 10': ({ target }) => {
      seen = target.x_note;
    },
  };
  assert.equal((await WRITES.Create(200)).status, 204);
  assert.equal(seen, 'high');
  assert.equal(rows().at(-1).x_note, 'high');
});

const target = (row) => ({ '@odata.type': 'Microsoft.Dynamics.CRM.x_box', ...row });
/** The writes that take a new or changed row: single ones run the rules twice, a bulk one once. */
const ALIKE = {
  Create: (row) => send('POST', 'x_boxes', row),
  Update: (row) => send('PATCH', `x_boxes(${BOX})`, row, { 'if-match': '*' }),
  'Upsert of a stored row': (row) => send('PATCH', `x_boxes(${BOX})`, row),
  'Upsert of a new row': (row) => send('PATCH', `x_boxes(${id(2)})`, row),
  CreateMultiple: (row) => send('POST', 'x_boxes/Microsoft.Dynamics.CRM.CreateMultiple', { Targets: [target(row)] }),
};
const high = '<SetAttributeValueStep Attribute="x_number" Value="600"/>';
const setsHigh = limit(SECOND, 'High', 5, high);

// @test-kind contract: a rule sees what the rules before it set, not what a later one sets, in a single write as in a bulk one
test('a rule is not judged by the value that a later rule sets', async () => {
  for (const [message, write] of Object.entries(ALIKE)) {
    await useRules([limit(id(13), 'Limit 500', 500, shows('At most 500.')), setsHigh]);
    assert.ok((await write({ x_name: 'new', x_number: 10 })).status < 300, message);
    assert.equal(rows().find((row) => row.x_name === 'new').x_number, 600, message);
    // In the other order the limit sees the value.
    await useRules([setsHigh, limit(id(13), 'Limit 500', 500, shows('At most 500.'))]);
    assert.deepEqual(await write({ x_name: 'new', x_number: 10 }), refusal('At most 500.'), message);
    nothingWritten(message);
  }
});

// @test-kind contract: one business-rule event for each rule and write names the columns that the rule changed (mirage/docs/tracing.md)
test('the trace of a write has one event for each rule, with the columns it changed', async (t) => {
  const { store } = organization;
  const { traces } = store;
  t.after(() => (store.traces = traces));
  const note = limit(FIRST, 'Note', 5, '<SetAttributeValueStep Attribute="x_note" Value="&quot;high&quot;"/>');
  for (const [message, write] of Object.entries(ALIKE)) {
    await useRules([note, setsHigh, limit(id(13), 'Limit 700', 700, shows('At most 700.'))]);
    store.traces = createTraceStore({ settings: { level: 'summary' } });
    assert.ok((await write({ x_name: 'new', x_number: 10 })).status < 300, message);
    const events = store.traces
      .spans({})
      .items.flatMap((span) => span.events.filter(({ type }) => type === 'business-rule'))
      .map(({ attributes }) => [attributes.name, attributes.mode, attributes.changed]);
    const expected = [
      ['Note', 'evaluated', ['x_note']],
      ['High', 'evaluated', ['x_number']],
      ['Limit 700', 'evaluated', []],
    ];
    // A bulk span keeps the first event and counts the others.
    assert.deepEqual(events, message === 'CreateMultiple' ? expected.slice(0, 1) : expected, message);
  }
});
