// @test-kind observation: recorded on a hosted environment (2026-12-23, two runs; the answers of the registration calls once): the images of Create, Update and Upsert steps, and what the images of an upsert hold
// An upsert of a standard table is a Create or an Update: its steps and images are those of the message that runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registeredSteps } from './support/registered-steps.mjs';
import { entityValue, execute, pair, str } from './support/soap-requests.mjs';
import { importSolutionPlugins } from '../lib/solution-plugin-metadata.mjs';
import { parsePluginDocument } from '../lib/solution-plugin-document.mjs';

const ORDER = '61000000-0000-4000-8000-000000000001',
  NEW = '61000000-0000-4000-8000-000000000002';
const [PRE, POST, BOTH] = [0, 1, 2];
const mappings = {
  x_order: {
    logicalName: 'x_order',
    entitySet: 'x_orders',
    idColumn: 'x_orderid',
    fields: Object.fromEntries(['x_code', 'x_name', 'x_note'].map((name) => [name, { dataverseType: 'nvarchar' }])),
    alternateKeys: [{ name: 'x_codekey', attributes: ['x_code'] }],
  },
};
const idOf = async (f, response) => (await f.json(response, 201)).sdkmessageprocessingstepid;

test('an image is registered only where the message and the stage support it', async (t) => {
  const f = await registeredSteps(t, { mappings });
  const createType = ['0x8004416d', 'Message Create does not support this image type.'];
  const preEvent = ['0x8004416e', 'PreEvent step registration does not support Post Image.'];
  const cases = [
    ['Create', 20, 'Id', { [PRE]: createType, [POST]: preEvent, [BOTH]: createType }],
    ['Create', 40, 'Id', { [PRE]: createType, [POST]: null, [BOTH]: createType }],
    ['Update', 20, 'Target', { [PRE]: null, [POST]: preEvent, [BOTH]: preEvent }],
    ['Update', 40, 'Target', { [PRE]: null, [POST]: null, [BOTH]: null }],
  ];
  const check = async (step, type, property, expected, label) => {
    const answer = await f.image(step, type, property, 'x_name,x_note');
    const { error } = await answer.json();
    assert.deepEqual(
      [answer.status, error ? [error.code, error.message] : null],
      [expected ? 400 : 201, expected],
      label,
    );
  };
  for (const [message, stage, property, types] of cases) {
    const step = await idOf(f, await f.step(message, 'x_order', stage));
    for (const [type, expected] of Object.entries(types))
      await check(step, Number(type), property, expected, `${message} ${stage} type ${type}`);
  }
  assert.equal(
    f.store.tableRows('sdkmessagefilter').some((row) => {
      const message = f.store.tableRows('sdkmessage').find((item) => item.sdkmessageid === row.sdkmessageid);
      return ['Upsert', 'UpsertMultiple'].includes(message.name) && row.primaryobjecttypecode === 'x_order';
    }),
    false,
    'a standard table has no filter for the message',
  );
  const refused = ['0x80044189', "Message 'Upsert' does not support image registration."];
  for (const stage of [20, 40]) {
    const step = await idOf(f, await f.step('Upsert', null, stage));
    for (const type of [PRE, POST, BOTH])
      for (const property of ['Target', 'Id', 'Record'])
        await check(step, type, property, refused, `Upsert ${stage} type ${type} ${property}`);
  }
});

test('an upsert gives the images of the Update or Create that it runs', async (t) => {
  const f = await registeredSteps(t, { mappings });
  const columns = 'x_name,x_note';
  const register = async (message, stage, types, property) => {
    const step = await idOf(f, await f.step(message, 'x_order', stage));
    for (const type of types) await f.json(await f.image(step, type, property, columns), 201);
  };
  await register('Create', 20, [], 'Id');
  await register('Create', 40, [POST], 'Id');
  await register('Update', 20, [PRE], 'Target');
  await register('Update', 40, [PRE, POST, BOTH], 'Target');
  await f.step('Upsert', null, 20);
  await f.step('Upsert', null, 40);
  const notes = (images) =>
    Object.fromEntries(Object.entries(images ?? {}).map(([name, image]) => [name, image.x_note]));
  const events = () =>
    f
      .events()
      .map((context) => [
        `${context.MessageName} ${context.Stage}`,
        notes(context.PreEntityImages),
        notes(context.PostEntityImages),
      ]);
  const target = (id, note, code) =>
    execute('UpsertRequest', 'Upsert', [
      pair(
        'Target',
        entityValue(
          'x_order',
          [pair('x_note', str(note))],
          (id ? `<a:Id>${id}</a:Id>` : '') +
            (code
              ? `<a:KeyAttributes><a:KeyValuePairOfstringanyType><b:key>x_code</b:key>${str(code)}</a:KeyValuePairOfstringanyType></a:KeyAttributes>`
              : ''),
        ),
      ),
    ]);
  const created = async (answer) => /RecordCreated<\/b:key><b:value[^>]*>(\w+)/.exec((await answer).body)?.[1];
  const row = { x_name: 'Order', x_code: 'A' };
  const reset = async () => {
    await f.request('PATCH', `/x_orders(${ORDER})`, { ...row, x_note: 'n1' }, { 'If-Match': '*' });
    f.events();
  };
  await f.json(await f.request('POST', '/x_orders', { x_orderid: ORDER, ...row, x_note: 'n1' }), 201);
  const updated = [
    ['Update 20', { image0: 'n1' }, {}],
    ['Update 40', { image0: 'n1', image2: 'n1' }, { image1: 'n2', image2: 'n2' }],
  ];
  const patch = (key, headers) => f.request('PATCH', `/x_orders(${key})`, { x_note: 'n2' }, headers);
  for (const [name, run] of Object.entries({
    'plain update': () => patch(ORDER, { 'If-Match': '*' }),
    'PATCH by id': () => patch(ORDER),
    'PATCH by key': () => patch("x_code='A'"),
    'SOAP by id': async () => assert.equal(await created(f.soap(target(ORDER, 'n2'))), 'false'),
    'SOAP by key': async () => assert.equal(await created(f.soap(target(null, 'n2', 'A'))), 'false'),
  })) {
    await reset();
    await run();
    assert.deepEqual(events(), updated, name);
  }
  assert.equal(await created(f.soap(target(NEW, 'n3'))), 'true');
  assert.deepEqual(events(), [
    ['Create 20', {}, {}],
    ['Create 40', {}, { image1: 'n3' }],
  ]);
});

// @test-kind contract: Paqvilo names an exported step on Upsert, which it does not run
test('an exported step on Upsert is reported, a disabled one and one on Update are not', () => {
  const step = (n, message, state = 0) =>
    `<SdkMessageProcessingStep SdkMessageProcessingStepId="{62000000-0000-4000-8000-00000000000${n}}"><Name>Step ${n}</Name><SdkMessageName>${message}</SdkMessageName><PluginTypeId>{62000000-0000-4000-8000-0000000000a2}</PluginTypeId><PrimaryEntity>${message === 'Update' ? 'x_order' : 'none'}</PrimaryEntity><Stage>20</Stage><Rank>1</Rank><Mode>0</Mode><SupportedDeployment>0</SupportedDeployment><StateCode>${state}</StateCode></SdkMessageProcessingStep>`;
  const xml = `<ImportExportXml><PluginAssembly FullName="Contoso.Plugins, Version=1.0.0.0, Culture=neutral" PluginAssemblyId="{62000000-0000-4000-8000-0000000000a1}"><PluginTypes><PluginType Name="Contoso.Recorder" PluginTypeId="{62000000-0000-4000-8000-0000000000a2}"/></PluginTypes></PluginAssembly>${step(1, 'Upsert')}${step(2, 'UpsertMultiple')}${step(3, 'Upsert', 1)}${step(4, 'Update')}</ImportExportXml>`;
  const { diagnostics } = importSolutionPlugins([
    { documents: [{ file: '/invented/steps.xml', facts: { plugins: parsePluginDocument(xml) } }] },
  ]);
  assert.deepEqual(
    diagnostics.map((item) => [item.code, item.severity, item.stepId.slice(-1)]),
    [
      ['PLUGIN_STEP_UPSERT_NOT_RUN', 'warning', '1'],
      ['PLUGIN_STEP_UPSERT_NOT_RUN', 'warning', '2'],
    ],
  );
});
