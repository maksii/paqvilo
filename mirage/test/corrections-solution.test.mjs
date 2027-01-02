// @test-kind contract: corrections declare columns and environment variables, set connections, point plug-in steps at a type and change flow definitions, each guarded against a changed source and without writing a source file (mirage/docs/corrections.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { importOperationWorkflows } from '../lib/exported-operations.mjs';
import { readSolutionWorkflows } from '../lib/dataverse-workflows.mjs';
import { stepConstructorSettings } from '../lib/plugin-constructor-configuration.mjs';
import { entry } from './support/corrections-site.mjs';
import { correctedSolution, SOLUTION_ID } from './support/corrections-solution.mjs';

const column = (create, given) => entry({ id: 'column', target: { column: 'x_order.x_section' }, create, ...given });
const access = (given) => entry({ changesAccess: true, ...given });
const treeOf = async (root) => {
  const names = (await fs.readdir(root, { recursive: true, withFileTypes: true })).filter((item) => item.isFile());
  const files = names.map((item) => path.join(item.parentPath, item.name)).toSorted();
  return Promise.all(files.map(async (file) => [file, await fs.readFile(file, 'utf8')]));
};

test('a declared column is a column of the table for every reader, and is reported as declared', async (t) => {
  const { read, root } = await correctedSolution(t);
  const before = await treeOf(path.join(root, 'solution'));
  const lookup = { type: 'lookup', label: 'Section', schemaName: 'x_Section', targets: ['x_section'] };
  const { sources, row } = await read([
    column(lookup),
    entry({
      id: 'status',
      target: { column: 'x_order.x_state' },
      create: { type: 'choice', options: [{ value: 1, label: 'Open' }] },
    }),
  ]);
  assert.equal(row('column').status, 'applied');
  assert.equal(row('column').message, 'Declared by a correction, not in the export.');
  const { attributes } = sources.schema.tables.x_order;
  assert.equal(attributes.x_section.type, 'lookup');
  assert.match(attributes.x_section.source, /site\.yml#column$/);
  assert.deepEqual(sources.schema.targets['x_order/x_section'], ['x_section']);
  assert.equal(attributes.x_state.optionSet.options[0].labels[1033], 'Open');
  assert.equal(sources.metadata.entities.x_order.fields.x_section.type, 'lookup');
  assert.ok(sources.solutionData.mappings.x_order);
  assert.deepEqual(await treeOf(path.join(root, 'solution')), before, 'no source file is written');
});

test('a column that the export has is not needed, or a changed source with another type', async (t) => {
  const { read } = await correctedSolution(t);
  const cases = [
    [{ column: 'x_order.x_name' }, { type: 'string' }, 'not-needed'],
    [{ column: 'x_order.x_name' }, { type: 'integer' }, 'source-changed'],
    [{ column: 'x_none.x_name' }, { type: 'string' }, 'target-missing'],
    [{ column: 'x_order.x_other' }, { type: 'lookup', targets: ['x_none'] }, 'source-changed'],
    [{ column: 'x_order.x_kind' }, { type: 'choice', optionSet: 'x_none' }, 'source-changed'],
    [{ column: 'contact.x_level' }, { type: 'integer' }, 'applied'],
    [{ column: 'contact.fullname' }, { type: 'string' }, 'not-needed'],
  ];
  const entries = cases.map(([target, create], index) => entry({ id: `case-${index}`, target, create }));
  const { report } = await read(entries.filter((_, index) => index !== 1));
  assert.deepEqual(
    report.entries.map(({ status }) => status),
    cases.filter((_, index) => index !== 1).map(([, , status]) => status),
  );
  assert.equal((await read([entries[1]])).row('case-1').status, 'source-changed');
});

test('a variable that no Solution defines can be declared, and the values of the profile still win', async (t) => {
  const { read, write } = await correctedSolution(t);
  const declared = (create) =>
    entry({ id: 'limit', target: { environmentVariable: 'x_Limit' }, create: { type: 'number', ...create } });
  const valueOf = ({ sources }) =>
    sources.solutionData.environmentVariables.find((item) => item.schemaName === 'x_Limit')?.value;
  const run = await read([declared({ value: 5 })]);
  assert.equal(run.row('limit').status, 'applied');
  assert.equal(valueOf(run), '5');
  await write('profiles/dev.json', JSON.stringify({ EnvironmentVariables: [{ SchemaName: 'x_Limit', Value: '7' }] }));
  const profiled = await read([declared({})], { profile: 'dev' });
  assert.equal(profiled.active.environmentVariables.x_Limit, '7');
  assert.equal((await read([declared({ value: 5 })], { profile: 'dev' })).row('limit').status, 'source-changed');
  const existing = entry({ id: 'region', target: { environmentVariable: 'x_Region' }, create: { type: 'string' } });
  assert.equal((await read([existing])).row('region').status, 'not-needed');
});

test('a variable without any value gets one for the named profile only', async (t) => {
  const { read } = await correctedSolution(t);
  const region = entry({
    id: 'region',
    profiles: ['dev'],
    target: { environmentVariable: 'x_Region' },
    expect: null,
    set: 'north',
  });
  assert.equal((await read([region], { profile: 'dev' })).active.environmentVariables.x_Region, 'north');
  const other = await read([region], { profile: 'test' });
  assert.equal(other.row('region').status, 'not-selected');
  assert.equal(other.active.environmentVariables.x_Region, undefined);
});

test('a connection reference gets a connection, guarded by the one it has', async (t) => {
  const { read } = await correctedSolution(t);
  const mail = (given) =>
    access({ id: 'mail', target: { connectionReference: 'x_mail' }, expect: null, set: 'local-mail', ...given });
  const run = await read([mail()]);
  assert.equal(run.row('mail').status, 'applied');
  assert.deepEqual(run.active.connectionReferences, [
    {
      logicalName: 'x_Mail',
      connectionId: 'local-mail',
      connectorId: '/providers/Microsoft.PowerApps/apis/shared_office365',
    },
  ]);
  assert.equal((await read([mail({ expect: 'other' })])).row('mail').status, 'source-changed');
  assert.equal(
    (await read([mail({ target: { connectionReference: 'x_None' } })])).row('mail').status,
    'target-missing',
  );
  const create = { connectorId: '/providers/Microsoft.PowerApps/apis/shared_sql', connectionId: 'local-sql' };
  const declared = await read([access({ id: 'sql', target: { connectionReference: 'x_Sql' }, create })]);
  assert.equal(declared.active.connectionReferences[0].connectionId, 'local-sql');
});

test('a plug-in step without a type gets one, and keeps its configuration', async (t) => {
  const { read } = await correctedSolution(t);
  const steps = ({ sources }) => sources.metadata.plugins.steps;
  const point = (given) =>
    access({ id: 'step', target: { pluginStep: 'Check orders' }, expect: null, set: 'Contoso.Rules.Check', ...given });
  const run = await read([point()]);
  assert.equal(run.row('step').status, 'applied');
  const corrected = steps(run).find((item) => item.id === SOLUTION_ID.step);
  assert.equal(corrected.typeId, SOLUTION_ID.check);
  assert.equal(corrected.assemblyName, 'Contoso.Rules');
  assert.equal(stepConstructorSettings(corrected).unsecureConfiguration, 'kept');
  const wrong = point({ target: { pluginStep: SOLUTION_ID.good }, expect: 'Contoso.Rules.Audit' });
  assert.equal((await read([wrong])).row('step').status, 'applied');
  for (const [given, status] of [
    [{ target: { pluginStep: SOLUTION_ID.good } }, 'source-changed'],
    [{ target: { pluginStep: SOLUTION_ID.good }, set: 'Contoso.Rules.Audit' }, 'not-needed'],
    [{ target: { pluginStep: 'None' } }, 'target-missing'],
    [{ set: 'Contoso.Rules.Missing' }, 'source-changed'],
    [{ set: { type: 'Contoso.Rules.Missing', assembly: 'Contoso.Rules' } }, 'applied'],
    [{ set: { type: 'Contoso.Rules.Missing', assembly: 'Contoso.None' } }, 'source-changed'],
  ])
    assert.equal((await read([point(given)])).row('step').status, status, JSON.stringify(given));
});

test('a step can be declared with its filter and images', async (t) => {
  const { read } = await correctedSolution(t);
  const create = {
    message: 'Update',
    table: 'x_order',
    stage: 'PostOperation',
    mode: 'Asynchronous',
    type: 'Contoso.Rules.Audit',
    filteringAttributes: ['x_name'],
    images: [{ alias: 'before', type: 'PreImage', attributes: ['x_name'] }],
    configuration: 'local',
  };
  const { sources, row } = await read([access({ id: 'audit', target: { pluginStep: 'Audit later' }, create })]);
  assert.equal(row('audit').status, 'applied');
  const step = sources.metadata.plugins.steps.find((item) => item.name === 'Audit later');
  assert.deepEqual(
    [step.message, step.entity, step.stage, step.mode, step.typeName, step.filteringAttributes, step.images],
    [
      'Update',
      'x_order',
      40,
      1,
      'Contoso.Rules.Audit',
      ['x_name'],
      [{ name: 'before', alias: 'before', type: 0, attributes: ['x_name'] }],
    ],
  );
  const taken = access({ id: 'taken', target: { pluginStep: 'Audit orders' }, create });
  assert.equal((await read([taken])).row('taken').status, 'source-changed');
  const same = { message: 'Update', table: 'x_order', stage: 'PreOperation', type: 'Contoso.Rules.Audit' };
  assert.equal((await read([{ ...taken, create: same }])).row('taken').status, 'not-needed');
});

test('a value inside a flow changes in every reader, and other numbers keep their digits', async (t) => {
  const { read } = await correctedSolution(t);
  const pointer = '/properties/definition/triggers/manual/conditions';
  const flow = (given) => entry({ id: 'flow', target: { flow: 'Notify buyer' }, ...given });
  const run = await read([
    flow({ field: pointer, expect: { json: [{ expression: '@equals(1, 2)' }] }, set: null }),
    flow({
      id: 'to',
      field: '/properties/definition/actions/Compose/inputs/to',
      replace: [{ find: 'old@', with: 'new@' }],
    }),
  ]);
  assert.deepEqual(
    run.report.entries.map(({ status }) => status),
    ['applied', 'applied'],
  );
  const imported = run.sources.workflows.get(SOLUTION_ID.flow).definition.properties.definition;
  assert.equal(imported.triggers.manual.conditions, undefined);
  assert.equal(imported.actions.Compose.inputs.to, 'new@example.com');
  for (const layers of [run.sources.scan.layers, run.sources.metadata.layers ?? run.sources.schema.layers]) {
    const [workflow] = await readSolutionWorkflows(layers);
    assert.match(workflow.clientdata, /new@example\.com/);
    assert.match(workflow.clientdata, /9007199254740993/);
  }
  const plain = await importOperationWorkflows((await read([])).sources.scan.layers);
  assert.equal(
    plain.get(SOLUTION_ID.flow).definition.properties.definition.actions.Compose.inputs.to,
    'old@example.com',
  );
});

test('a flow correction is guarded by the value and by the place', async (t) => {
  const { read } = await correctedSolution(t);
  const base = '/properties/definition/actions/Reply/inputs';
  for (const [given, status] of [
    [{ field: `${base}/statusCode`, expect: 200, set: 202 }, 'applied'],
    [{ field: `${base}/statusCode`, expect: 201, set: 202 }, 'source-changed'],
    [{ field: `${base}/statusCode`, expect: 201, set: 200 }, 'not-needed'],
    [{ field: `${base}/headers`, expect: null, set: { json: { a: 'b' } } }, 'applied'],
    [{ field: `${base}/none/deeper`, expect: null, set: 'x' }, 'source-changed'],
    [{ field: `${base}/statusCode`, replace: [{ find: '2', with: '3' }] }, 'source-changed'],
    [{ target: { flow: 'None' }, field: base, expect: null, set: 'x' }, 'target-missing'],
  ]) {
    const { row } = await read([entry({ id: 'flow', target: { flow: SOLUTION_ID.flow }, ...given })]);
    assert.equal(row('flow').status, status, JSON.stringify(given));
  }
});

test('none and faithful leave the Solutions as exported', async (t) => {
  const { read } = await correctedSolution(t);
  const entries = [
    column({ type: 'string' }),
    column({ type: 'string' }, { id: 'local', target: { column: 'x_order.x_local' }, purpose: 'local-only' }),
  ];
  const columns = ({ sources }) =>
    ['x_section', 'x_local'].filter((name) => sources.schema.tables.x_order.attributes[name]);
  assert.deepEqual(columns(await read(entries)), ['x_section', 'x_local']);
  assert.deepEqual(columns(await read(entries, { apply: 'faithful' })), ['x_local']);
  assert.deepEqual(columns(await read(entries, { apply: 'none' })), []);
});
