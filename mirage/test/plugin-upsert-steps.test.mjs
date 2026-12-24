// @test-kind observation: recorded on a hosted environment (2026-12-24, two runs without a difference; the plain POST and the PATCH with If-Match once): which steps run for a PATCH and for UpsertMultiple on an elastic and on a standard table, with their inputs and outputs; the tables and rows are invented
// An upsert runs Upsert and UpsertMultiple steps on an elastic table only; on a standard table those of Create and Update run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';
import { clrSolution } from './support/clr-solution.mjs';
import { registeredSteps } from './support/registered-steps.mjs';
import { tableBody } from './support/web-api.mjs';
import { builtInKey } from '../lib/dataverse-elastic.mjs';

const id = (n) => `64000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const table = (name, extra = {}) => ({
  ...{ logicalName: name, entitySet: `${name}s`, idColumn: `${name}id`, ...extra },
  fields: { x_name: { dataverseType: 'nvarchar' }, ...extra.fields },
});
const mappings = {
  x_reading: table('x_reading', {
    tableType: 'Elastic',
    alternateKeys: [builtInKey('x_readingid')],
    fields: { partitionid: { dataverseType: 'nvarchar' } },
  }),
  x_order: table('x_order'),
};
const STAGES = [
  [10, 0],
  [20, 0],
  [40, 0],
  [40, 1],
];
const SYNC = STAGES.slice(0, 3);
const WRITES = ['Create', 'Update', 'CreateMultiple', 'UpdateMultiple'];
const UPSERTS = ['Upsert', 'UpsertMultiple'];

const byName = (left, right) => left.localeCompare(right);
const names = (values) =>
  Object.keys(values ?? {})
    .toSorted(byName)
    .join(',');
const line = ({ MessageName, Stage, Mode, InputParameters, OutputParameters }) => {
  const outputs = names(OutputParameters);
  return `${MessageName} ${Mode ? 'async' : Stage} ${names(InputParameters)}${outputs && ` > ${outputs}`}`;
};

/** A table with a step for each message and stage; `events` answers what the steps have seen since the last call. */
async function stepsOn(t, name, registrations, run) {
  const f = await registeredSteps(t, { mappings, run });
  for (const { messages, filter = name, stages = STAGES } of registrations)
    for (const message of messages)
      for (const [stage, mode] of stages) await f.json(await f.step(message, filter, stage, mode), 201);
  const events = async () => {
    await f.backend.settle();
    const seen = f.events();
    for (const { Depth, PrimaryEntityName } of seen) assert.deepEqual([Depth, PrimaryEntityName], [1, name]);
    return seen;
  };
  return {
    ...f,
    events,
    seen: async () => (await events()).map(line),
    messages: async () => [...new Set((await events()).map(({ MessageName }) => MessageName))],
    patch: async (row, headers) => {
      const answer = await f.request('PATCH', `/${name}s(${row})`, { x_name: 'Sent' }, headers);
      assert.ok(answer.ok, await answer.text());
    },
    upsertMultiple: (...rows) =>
      f.request('POST', `/${name}s/Microsoft.Dynamics.CRM.UpsertMultiple`, {
        Targets: rows.map((row) => ({
          ...{ '@odata.type': `Microsoft.Dynamics.CRM.${name}`, [`${name}id`]: row, x_name: 'Sent' },
        })),
      }),
  };
}
const ONE_ROW = 'id,RecordCreated,Target,x-ms-session-token';
const sorted = (lines) => lines.toSorted(byName);

test('steps on Upsert and UpsertMultiple register without a table, and with an elastic table only', async (t) => {
  const f = await registeredSteps(t, { mappings });
  const rows = (name) => f.store.tableRows(name);
  for (const message of UPSERTS) {
    for (const [stage, mode] of STAGES)
      for (const filter of [null, 'x_reading'])
        assert.equal((await f.step(message, filter, stage, mode)).status, 201, `${message} ${filter} ${stage}/${mode}`);
    const { sdkmessageid } = rows('sdkmessage').find(({ name }) => name === message);
    const filters = rows('sdkmessagefilter').filter((row) => row.sdkmessageid === sdkmessageid);
    const tables = filters.map((row) => row.primaryobjecttypecode);
    assert.deepEqual([tables.includes('x_reading'), tables.includes('x_order')], [true, false]);
  }
});

for (const filter of ['x_reading', null])
  test(`a PATCH of an elastic table runs Upsert and UpsertMultiple steps ${filter ? 'with' : 'without'} a filter`, async (t) => {
    const f = await stepsOn(t, 'x_reading', [
      { messages: WRITES },
      { messages: UPSERTS, filter, stages: filter ? STAGES : SYNC },
    ]);
    const jobs = filter ? [`Upsert async Target > ${ONE_ROW}`, `UpsertMultiple async Targets > ${ONE_ROW}`] : [];
    for (const created of [true, false]) {
      await f.patch(id(1));
      const events = await f.events();
      const lines = events.map(line);
      assert.deepEqual(lines.slice(0, 6), [
        ...['Upsert 10 Target', 'UpsertMultiple 10 Targets', 'Upsert 20 Target', 'UpsertMultiple 20 Targets'],
        ...[`Upsert 40 Target > ${ONE_ROW}`, `UpsertMultiple 40 Targets > ${ONE_ROW}`],
      ]);
      assert.deepEqual(sorted(lines.slice(6)), jobs);
      for (const { IsInTransaction, ParentContext, OutputParameters } of events) {
        assert.equal(IsInTransaction, false);
        assert.equal(ParentContext ?? null, null);
        if (!OutputParameters.id) continue;
        assert.equal(OutputParameters.RecordCreated, created);
        assert.equal(OutputParameters.id, id(1));
        assert.equal(OutputParameters.Target.id, id(1));
        assert.equal(typeof OutputParameters['x-ms-session-token'], 'string');
      }
    }
    await f.patch(id(1), { 'If-Match': '*' });
    assert.deepEqual(await f.messages(), ['Update', 'UpdateMultiple']);
    await f.json(await f.request('POST', '/x_readings', { x_name: 'Posted' }), 201);
    assert.deepEqual(await f.messages(), ['Create', 'CreateMultiple']);
  });

test('UpsertMultiple of an elastic table runs its steps once and the Upsert steps for each row at every stage', async (t) => {
  const f = await stepsOn(t, 'x_reading', [{ messages: [...WRITES, ...UPSERTS] }]);
  await f.patch(id(1));
  await f.events();
  assert.equal((await f.upsertMultiple(id(2), id(1))).status, 204);
  const events = await f.events();
  const lines = events.map(line);
  const upserts = (stage) => [`Upsert ${stage} Target`, `Upsert ${stage} Target`];
  assert.deepEqual(lines.slice(0, 9), [
    ...['UpsertMultiple 10 Targets', ...upserts(10), 'UpsertMultiple 20 Targets', ...upserts(20)],
    ...['UpsertMultiple 40 Targets > Results', ...upserts(40)],
  ]);
  assert.deepEqual(sorted(lines.slice(9)), [...upserts('async'), 'UpsertMultiple async Targets > Results']);
  for (const { MessageName, Stage, IsInTransaction, ParentContext, InputParameters, OutputParameters } of events) {
    assert.equal(IsInTransaction, false);
    const parent = ParentContext && [ParentContext.MessageName, ParentContext.Stage];
    assert.deepEqual(parent ?? null, MessageName === 'Upsert' ? ['UpsertMultiple', Stage] : null);
    if (MessageName === 'UpsertMultiple') assert.equal(InputParameters.Targets.length, 2);
    if (OutputParameters.Results)
      assert.deepEqual(
        OutputParameters.Results.map(({ results }) => [results.RecordCreated, results.Target.id]),
        [
          [true, id(2)],
          [false, id(1)],
        ],
      );
  }
});

test('an upsert of a standard table runs the steps of Create and Update, never those of Upsert', async (t) => {
  const f = await stepsOn(t, 'x_order', [{ messages: WRITES }, { messages: UPSERTS, filter: null, stages: SYNC }]);
  const lines = async (count) => {
    const all = await f.seen();
    return [all.slice(0, count), sorted(all.slice(count))];
  };
  await f.patch(id(1));
  assert.deepEqual(await lines(6), [
    [
      ...['Create 10 Target', 'CreateMultiple 10 Targets', 'Create 20 Target', 'CreateMultiple 20 Targets'],
      ...['Create 40 Target > id', 'CreateMultiple 40 Targets > id'],
    ],
    ['Create async Target > id', 'CreateMultiple async Targets > id'],
  ]);
  const update = (stage) => [
    ...[`Update ${stage} ConcurrencyBehavior,Target`, `UpdateMultiple ${stage} ConcurrencyBehavior,Targets`],
  ];
  await f.patch(id(1));
  assert.deepEqual(await lines(6), [[...update(10), ...update(20), ...update(40)], update('async')]);
  assert.equal((await f.upsertMultiple(id(2), id(1))).status, 204);
  assert.deepEqual(await lines(12), [
    [
      ...['CreateMultiple 10 Targets', 'Create 10 Target', 'CreateMultiple 20 Targets', 'Create 20 Target'],
      ...['CreateMultiple 40 Targets > Ids', 'Create 40 Target > id'],
      ...[10, 20, 40].flatMap((stage) => [
        `UpdateMultiple ${stage} ConcurrencyBehavior,Targets`,
        `Update ${stage} Target`,
      ]),
    ],
    [
      ...['Create async Target > id', 'CreateMultiple async Targets > Ids', 'Update async Target'],
      'UpdateMultiple async ConcurrencyBehavior,Targets',
    ],
  ]);
});

// @test-kind unproven: what a step on Upsert or UpsertMultiple changes and refuses on an elastic table was not recorded; it follows the other bulk messages of these tables, where one row fails alone
test('steps of an elastic UpsertMultiple change the rows, and a refused row leaves the others', async (t) => {
  const note = (target, text) => (target.x_name += text);
  let changes = true;
  const f = await stepsOn(
    t,
    'x_reading',
    [{ messages: UPSERTS, stages: SYNC }],
    ({ MessageName, Stage, InputParameters }) => {
      if (Stage === 40 || !changes) return;
      if (MessageName === 'UpsertMultiple')
        for (const target of InputParameters.Targets) note(target.attributes ?? target, ` M${Stage}`);
      else if (InputParameters.Target.x_readingid === id(9)) throw new Error('Refused');
      else note(InputParameters.Target, ` U${Stage}`);
    },
  );
  const answer = await f.upsertMultiple(id(1), id(9), id(2));
  assert.equal(answer.status, 400);
  assert.match(await answer.text(), /Refused/);
  const rows = f.store.tableRows('x_reading').map((row) => [row.x_readingid, row.x_name]);
  const stored = 'Sent M10 U10 M20 U20';
  assert.deepEqual(rows, [
    [id(1), stored],
    [id(2), stored],
  ]);
  const results = async () =>
    (await f.events())
      .find(({ OutputParameters }) => OutputParameters.Results)
      .OutputParameters.Results.map((response) => [response.results.Target.id, response.results.RecordCreated]);
  assert.deepEqual(await results(), [
    [id(1), true],
    [id(2), true],
  ]);
  changes = false;
  assert.equal((await f.upsertMultiple(id(3), id(3))).status, 204);
  assert.deepEqual(await results(), [
    [id(3), true],
    [id(3), false],
  ]);
  assert.equal(f.store.tableRows('x_reading').length, 3, 'a row named twice is one row');
});

test(
  'a .NET step on Upsert or UpsertMultiple of an elastic table reads the typed outputs',
  { skip: CLR_SKIP },
  async (t) => {
    const { app, call } = await clrSolution(t, {
      source: `
  public class Rename : Step { protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
    foreach (var row in ((EntityCollection)ctx.InputParameters["Targets"]).Entities) row["fx_name"] = row.GetAttributeValue<string>("fx_name") + " renamed";
  } }
  public class Report : Step { protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
    throw new InvalidPluginExecutionException(ctx.MessageName + ": " + string.Join(", ", ctx.OutputParameters.OrderBy(item => item.Key).Select(item => item.Key + " " + item.Value.GetType().Name)));
  } }`,
      types: ['Rename', 'Report'],
      steps: [
        { n: 50, type: 'Rename', message: 'UpsertMultiple', entity: 'none', stage: 20 },
        { n: 51, type: 'Report', message: 'Upsert', entity: 'none' },
        { n: 52, type: 'Report', message: 'UpsertMultiple', entity: 'none' },
      ],
    });
    const table = await call('POST', 'EntityDefinitions', { ...tableBody('fx_Reading'), TableType: 'Elastic' });
    assert.equal(table.status, 204, await table.text());
    const message = async (answer) => (await answer.json()).error.message;
    assert.equal(
      await message(await call('PATCH', `fx_readings(${id(1)})`, { fx_name: 'One' })),
      'Upsert: id Guid, RecordCreated Boolean, Target EntityReference, x-ms-session-token String',
    );
    const Targets = [{ '@odata.type': 'Microsoft.Dynamics.CRM.fx_reading', fx_readingid: id(2), fx_name: 'Two' }];
    assert.equal(
      await message(await call('POST', 'fx_readings/Microsoft.Dynamics.CRM.UpsertMultiple', { Targets })),
      'UpsertMultiple: Results UpsertResponse[]',
    );
    // Recorded is that no transaction runs, not a step that fails: the rows are written before the last stage.
    assert.deepEqual(
      app.store
        .tableRows('fx_reading')
        .map((row) => row.fx_name)
        .toSorted(byName),
      ['One renamed', 'Two renamed'],
    );
  },
);
