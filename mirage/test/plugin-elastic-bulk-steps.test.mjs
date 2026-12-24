// @test-kind observation: recorded on a hosted environment (2026-12-24, two runs without a difference): the steps of the bulk messages of an elastic table with their order, inputs, outputs and parents, a row named twice, a step that refuses a row, and an UpsertRequest that a plug-in sends; the tables and rows are invented
import test from 'node:test';
import assert from 'node:assert/strict';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';
import { clrId, clrSolution } from './support/clr-solution.mjs';
import { registeredSteps } from './support/registered-steps.mjs';
import { tableBody } from './support/web-api.mjs';
import { builtInKey } from '../lib/dataverse-elastic.mjs';

const TABLE = 'x_event';
const id = (n) => `65000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const EMPTY = id(0).replace('65', '00').replace('-4000-8000-', '-0000-0000-');
const mappings = {
  [TABLE]: {
    ...{ logicalName: TABLE, entitySet: 'x_events', idColumn: 'x_eventid', tableType: 'Elastic' },
    alternateKeys: [builtInKey('x_eventid')],
    fields: { x_name: { dataverseType: 'nvarchar' }, partitionid: { dataverseType: 'nvarchar' } },
  },
};
const MESSAGES = ['Create', 'Update', 'Delete', 'Upsert'].flatMap((name) => [name, `${name}Multiple`]);
const STAGES = [
  [10, 0],
  [20, 0],
  [40, 0],
  [40, 1],
];
const byName = (left, right) => left.localeCompare(right);
const names = (values) => Object.keys(values ?? {}).toSorted(byName);

/** The elastic table with a step for every message at every stage. `refuse` answers the text a step throws with, if any. */
async function eventSteps(t, refuse = () => null) {
  const ids = [];
  const f = await registeredSteps(t, {
    mappings,
    run: (context) => {
      ids.push(context.PrimaryEntityId);
      const text = refuse(context);
      if (text) throw new Error(text);
    },
  });
  for (const message of MESSAGES)
    for (const [stage, mode] of STAGES) await f.json(await f.step(message, TABLE, stage, mode), 201);
  const bulk = (message, rows) =>
    f.request('POST', `/x_events/Microsoft.Dynamics.CRM.${message}`, {
      Targets: rows.map(([row, x_name]) => ({
        ...{ '@odata.type': `Microsoft.Dynamics.CRM.${TABLE}`, x_eventid: row },
        ...(x_name && { x_name }),
      })),
    });
  return {
    ...f,
    bulk,
    // What the steps have seen since the last call, the synchronous ones first and in their order.
    async seen() {
      await f.backend.settle();
      const primary = ids.splice(0);
      const all = f.events().map((event, index) => ({ ...event, PrimaryEntityId: primary[index] }));
      return { sync: all.filter(({ Mode }) => !Mode), jobs: all.filter(({ Mode }) => Mode) };
    },
    async fill(...rows) {
      const answer = await bulk('UpsertMultiple', rows);
      assert.equal(answer.status, 204, await answer.text());
      await this.seen();
    },
    rows: () => Object.fromEntries(f.store.tableRows(TABLE).map((row) => [row.x_eventid, row.x_name])),
  };
}
// The Target of an Update names its row from PreOperation on, as that of a single PATCH does.
const targetId = ({ InputParameters: { Target }, PrimaryEntityId }) => Target.x_eventid ?? Target.id ?? PrimaryEntityId;
const order = (events) =>
  events.map((event) =>
    event.MessageName.endsWith('Multiple')
      ? `${event.MessageName} ${event.Stage}`
      : `${event.MessageName} ${event.Stage} ${targetId(event)}`,
  );
const stagesOf = (single, targets, stages = [10, 20, 40]) =>
  stages.flatMap((stage) => [`${single}Multiple ${stage}`, ...targets.map((target) => `${single} ${stage} ${target}`)]);

const THREE = [id(1), id(2), id(3)];
const named = (text) => THREE.map((row) => [row, text]);
for (const { single, status, rows, bulkOut = [], singleOut = [] } of [
  { single: 'Create', status: 200, rows: named('New'), bulkOut: ['Ids'], singleOut: ['id'] },
  { single: 'Update', status: 204, rows: named('Changed') },
  { single: 'Delete', status: 204, rows: named() },
])
  test(`${single}Multiple of an elastic table runs its step once and the ${single} step for each row at every stage`, async (t) => {
    const f = await eventSteps(t);
    if (single !== 'Create') await f.fill(...named('Old'));
    const answer = await f.bulk(`${single}Multiple`, rows);
    const body = await answer.text();
    assert.equal(answer.status, status, body);
    if (single === 'Create') assert.deepEqual(JSON.parse(body).Ids, THREE);
    const { sync, jobs } = await f.seen();
    assert.deepEqual(order(sync), stagesOf(single, THREE));
    assert.deepEqual(order(jobs).toSorted(byName), stagesOf(single, THREE, [40]).toSorted(byName));
    for (const event of [...sync, ...jobs]) {
      const { MessageName, Stage, Mode, Depth, IsInTransaction, ParentContext } = event;
      const label = `${MessageName} ${Stage}/${Mode}`;
      const isBulk = MessageName !== single;
      assert.deepEqual([Depth, IsInTransaction], [1, false], label);
      if (!Mode) {
        const parent = ParentContext && [ParentContext.MessageName, ParentContext.Stage];
        assert.deepEqual(parent ?? null, isBulk ? null : [`${single}Multiple`, Stage], label);
      }
      const inputs = isBulk ? ['Targets'] : ['Target'];
      // The inputs of the asynchronous UpdateMultiple step were not listed on their own.
      if (MessageName === 'UpdateMultiple' && Stage === 40 && !Mode) inputs.unshift('NoSqlReadBeforeUpdate');
      assert.deepEqual(names(event.InputParameters), inputs, label);
      const outputs = isBulk ? bulkOut : singleOut;
      assert.deepEqual(names(event.OutputParameters), Stage === 40 ? outputs : [], label);
      assert.equal(event.PrimaryEntityId, isBulk ? EMPTY : targetId(event), label);
      if (isBulk) {
        const { Targets } = event.InputParameters;
        assert.equal((Array.isArray(Targets) ? Targets : Targets.values).length, 3, label);
        if (single === 'Delete') assert.equal(Targets.$type, 'EntityReferenceCollection', label);
      }
      if (event.OutputParameters.Ids) {
        const { $type, values } = event.OutputParameters.Ids;
        assert.deepEqual([$type, values.map(({ value }) => value)], ['GuidArray', THREE], label);
      }
    }
    assert.deepEqual(Object.values(f.rows()), single === 'Delete' ? [] : rows.map(([, text]) => text));
  });

test('UpsertMultiple with the same row twice keeps the last value and runs the Upsert steps for both targets', async (t) => {
  const f = await eventSteps(t);
  for (const { rows, stored } of [
    { rows: [[1, 'first'], [1, 'second']], stored: { [id(1)]: 'second' } }, // prettier-ignore
    { rows: [[1, 'third'], [1, 'fourth']], stored: { [id(1)]: 'fourth' } }, // prettier-ignore
    { rows: [[2, 'p'], [3, 'q'], [2, 'r']], stored: { [id(1)]: 'fourth', [id(2)]: 'r', [id(3)]: 'q' } }, // prettier-ignore
  ]) {
    const targets = rows.map(([row]) => id(row));
    const answer = await f.bulk(
      'UpsertMultiple',
      rows.map(([row, text]) => [id(row), text]),
    );
    assert.equal(answer.status, 204, await answer.text());
    const { sync, jobs } = await f.seen();
    assert.deepEqual(order(sync), stagesOf('Upsert', targets));
    assert.deepEqual(order(jobs).toSorted(byName), stagesOf('Upsert', targets, [40]).toSorted(byName));
    for (const { MessageName, InputParameters } of sync)
      if (MessageName === 'UpsertMultiple') assert.equal(InputParameters.Targets.length, rows.length);
    assert.deepEqual(f.rows(), stored);
  }
});

for (const { stage, existing } of [
  { stage: 20, existing: false },
  { stage: 20, existing: true },
  { stage: 40, existing: false },
])
  test(`a step on Upsert that refuses the second of three ${existing ? 'existing' : 'new'} rows at ${stage} ${stage === 20 ? 'writes no row' : 'leaves every row'}`, async (t) => {
    const refusal = `Refused at stage ${stage}`;
    let armed = false;
    const f = await eventSteps(t, (context) => {
      const { MessageName, Stage, Mode } = context;
      const hit = armed && MessageName === 'Upsert' && Stage === stage && !Mode && targetId(context) === id(2);
      return hit ? refusal : null;
    });
    if (existing) await f.fill(...named('Old'));
    armed = true;
    const answer = await f.bulk('UpsertMultiple', named('New'));
    const { error } = await answer.json();
    assert.deepEqual([answer.status, error.code, error.message], [400, '0x80040265', refusal]);
    assert.deepEqual(names(error), ['code', 'message'], 'no list of failed rows');
    const { sync, jobs } = await f.seen();
    const until = stagesOf('Upsert', THREE).indexOf(`Upsert ${stage} ${id(2)}`) + 1;
    assert.deepEqual(order(sync), stagesOf('Upsert', THREE).slice(0, until));
    const kept = stage === 40 ? stagesOf('Upsert', THREE.slice(0, 2), [40]) : [];
    assert.deepEqual(order(jobs).toSorted(byName), kept.toSorted(byName));
    const left = existing ? 'Old' : 'New';
    assert.deepEqual(f.rows(), stage === 40 || existing ? Object.fromEntries(named(left)) : {});
  });

test(
  'an UpsertRequest that a plug-in sends for an elastic row runs the Upsert steps',
  { skip: CLR_SKIP },
  async (t) => {
    const NAME = 'x_SendUpsert';
    const parameter = (kind, name, type) => ({
      [`solution/customapis/${NAME}/customapi${kind}/${name}/customapi${kind === 'requestparameters' ? 'requestparameter' : 'responseproperty'}.xml`]: `<customapi${kind === 'requestparameters' ? 'requestparameter' : 'responseproperty'} uniquename="${name}"><name>${name}</name><type>${type}</type>${kind === 'requestparameters' ? '<isoptional>1</isoptional>' : ''}</customapi${kind === 'requestparameters' ? 'requestparameter' : 'responseproperty'}>`,
    });
    const steps = [...MESSAGES.filter((name) => !name.startsWith('Delete'))].flatMap((message, index) =>
      STAGES.map(([stage, mode], at) => ({
        ...{ n: 200 + index * 10 + at, type: 'Recorder', message, entity: 'fx_event', stage, mode },
      })),
    );
    const { call, app } = await clrSolution(t, {
      source: `
  public static class Seen { public static readonly System.Collections.Generic.List<string> Lines = new System.Collections.Generic.List<string>(); }
  public static class Sender {
    public static bool Send(IOrganizationService svc, Guid id, string name) {
      var row = new Entity("fx_event", id); row["fx_name"] = name;
      var answer = (Microsoft.Xrm.Sdk.Messages.UpsertResponse)svc.Execute(new Microsoft.Xrm.Sdk.Messages.UpsertRequest { Target = row });
      if (answer.Target.Id != id) throw new InvalidPluginExecutionException("Another row: " + answer.Target.Id);
      return answer.RecordCreated;
    }
  }
  public class Recorder : Step { protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
    var parents = "";
    for (var parent = ctx.ParentContext; parent != null; parent = parent.ParentContext) parents += " < " + parent.MessageName + " " + parent.Stage;
    var ins = string.Join(",", ctx.InputParameters.Select(item => item.Key + ":" + item.Value.GetType().Name).OrderBy(item => item));
    var outs = string.Join(",", ctx.OutputParameters.Select(item => item.Key).OrderBy(item => item, StringComparer.OrdinalIgnoreCase));
    lock (Seen.Lines) Seen.Lines.Add(ctx.MessageName + " " + (ctx.Mode == 1 ? "async" : ctx.Stage.ToString()) + " d" + ctx.Depth + " " + (ctx.IsInTransaction ? "in" : "out") + " " + ins + " > " + outs + (ctx.Mode == 1 ? "" : parents));
  } }
  public class Send : Step { protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
    if (ctx.InputParameters.Contains("Id") && ctx.InputParameters["Id"] is Guid && (Guid)ctx.InputParameters["Id"] != Guid.Empty) ctx.OutputParameters["Created"] = Sender.Send(svc, (Guid)ctx.InputParameters["Id"], "Sent");
    else { lock (Seen.Lines) { ctx.OutputParameters["Lines"] = string.Join("\\n", Seen.Lines); Seen.Lines.Clear(); } }
  } }
  public class Relay : Step { protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
    if (!Sender.Send(svc, new Guid("${id(2)}"), "Relayed")) throw new InvalidPluginExecutionException("Not created");
  } }`,
      types: ['Recorder', 'Send', 'Relay'],
      steps: [...steps, { n: 300, type: 'Relay', message: 'Create', entity: 'fx_box' }],
      files: {
        [`solution/customapis/${NAME}/customapi.xml`]: `<customapi uniquename="${NAME}"><allowedcustomprocessingsteptype>0</allowedcustomprocessingsteptype><bindingtype>0</bindingtype><isfunction>0</isfunction><isprivate>0</isprivate><name>${NAME}</name><plugintypeid><plugintypeid>${clrId(11)}</plugintypeid></plugintypeid></customapi>`,
        ...parameter('requestparameters', 'Id', 12),
        ...parameter('responseproperties', 'Created', 0),
        ...parameter('responseproperties', 'Lines', 10),
      },
    });
    for (const [name, extra] of [
      ['fx_Event', { TableType: 'Elastic' }],
      ['fx_Box', {}],
    ]) {
      const made = await call('POST', 'EntityDefinitions', { ...tableBody(name), ...extra });
      assert.equal(made.status, 204, await made.text());
    }
    const send = async (body) => {
      const answer = await call('POST', NAME, body);
      const text = await answer.text();
      assert.equal(answer.status, 200, text);
      return JSON.parse(text);
    };
    // The steps of the last upsert: six synchronous ones in their order, then the two jobs.
    const seen = async () => {
      const lines = [];
      for (let read = 0; lines.length < 8 && read < 200; read++) {
        const { Lines } = await send({});
        if (Lines) lines.push(...Lines.split('\n'));
        else await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return [lines.slice(0, 6), lines.slice(6).toSorted(byName)];
    };
    const OUT = 'id,RecordCreated,Target,x-ms-session-token';
    const expected = (parents) => {
      const at = (stage, outputs = '') => [
        `Upsert ${stage} d2 in FromSandbox:Boolean,Target:Entity > ${outputs}${parents}`,
        `UpsertMultiple ${stage} d2 in FromSandbox:Boolean,Targets:EntityCollection > ${outputs}${parents}`,
      ];
      return [
        [...at(10), ...at(20), ...at(40, OUT)],
        [
          `Upsert async d2 out FromSandbox:Boolean,Target:Entity > ${OUT}`,
          `UpsertMultiple async d2 out FromSandbox:Boolean,Targets:EntityCollection > ${OUT}`,
        ],
      ];
    };
    for (const created of [true, false]) {
      assert.equal((await send({ Id: id(1) })).Created, created);
      assert.deepEqual(await seen(), expected(` < ${NAME} 30`));
    }
    const box = await call('POST', 'fx_boxes', { fx_name: 'Box' });
    assert.equal(box.status, 204, await box.text());
    assert.deepEqual(await seen(), expected(' < Create 40 < Create 30'));
    assert.deepEqual(Object.fromEntries(app.store.tableRows('fx_event').map((row) => [row.fx_eventid, row.fx_name])), {
      [id(1)]: 'Sent',
      [id(2)]: 'Relayed',
    });
  },
);
