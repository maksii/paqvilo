// The optional parameters a caller leaves out of a custom API, as its registered steps and its handler receive them: every
// declared parameter is in InputParameters, with the default of its type or null.
// @test-kind observation: recorded 2026-12-22, two runs: InputParameters of a custom API called without its optional parameters, the same through the Web API and SOAP; Entity, EntityCollection and a Web API call that sends every parameter as null, and the refusal of a collection without rows, were recorded 2026-12-23, two runs; the EntityName of a collection over SOAP was recorded 2026-12-24, two runs; an invented custom API
import test from 'node:test';
import assert from 'node:assert/strict';
import { contractModuleFixture } from './contract-module-fixture.mjs';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';
import { clrSolution } from './support/clr-solution.mjs';
import { execute, pair, valueEl } from './support/soap-requests.mjs';
import { faultText } from './support/soap-session.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { install as installCustomApis } from '../lib/dataverse-customapi.mjs';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { pluginCatalogue } from '../lib/exported-plugins.mjs';
import { handleSoap } from '../lib/dataverse-soap.mjs';

const NAME = 'x_Report';
const id = (n) => `d8220000-0000-4000-8000-${String(n).padStart(12, '0')}`;
// Parameter name: its type code, what a JavaScript step or handler reads, and what a .NET plug-in does.
const EMPTY = '00000000-0000-0000-0000-000000000000';
const PARAMETERS = {
  Flag: [0, false, 'Boolean False'],
  Stamp: [1, '0001-01-01T00:00:00.0000000', 'DateTime 0001-01-01T00:00:00 Unspecified'],
  Amount: [2, 0, 'Decimal 0'],
  Row: [3, null, 'null'],
  Rows: [4, null, 'null'],
  Reference: [5, null, 'null'],
  Ratio: [6, 0, 'Double 0'],
  Count: [7, 0, 'Int32 0'],
  Cost: [8, null, 'null'],
  Choice: [9, null, 'null'],
  Text: [10, null, 'null'],
  Strings: [11, null, 'null'],
  Key: [12, EMPTY, `Guid ${EMPTY}`],
};
const NAMES = Object.keys(PARAMETERS);
const NULLS = Object.fromEntries(NAMES.map((name) => [name, null]));
const picked = (values) =>
  Object.fromEntries(NAMES.filter((name) => Object.hasOwn(values, name)).map((name) => [name, values[name]]));

test('a JavaScript step and a handler receive every optional parameter a caller leaves out', async (t) => {
  const seen = [];
  const f = await contractModuleFixture(t, {
    tables: {
      customapi: [
        { customapiid: id(1), uniquename: NAME, bindingtype: 0, isfunction: false, allowedcustomprocessingsteptype: 2 },
      ],
      customapirequestparameter: NAMES.map((uniquename, index) => ({
        customapirequestparameterid: id(10 + index),
        customapiid: id(1),
        uniquename,
        type: PARAMETERS[uniquename][0],
        isoptional: true,
      })),
      customapiresponseproperty: [],
    },
    extension: {
      name: 'customapi',
      install: (api) =>
        installCustomApis(
          { ...api, change: (fn) => fn() },
          {
            handlers: new Map([
              [
                NAME.toLowerCase(),
                {
                  handler: ({ inputs }) => {
                    seen.push(['handler', picked(inputs)]);
                    return {};
                  },
                },
              ],
            ]),
          },
        ).ready,
    },
  });
  const typeName = 'Contoso.Recorder';
  const handlers = new Map([
    [typeName, ({ context }) => void seen.push(['step', picked(structuredClone(context.InputParameters))])],
  ]);
  const steps = [
    {
      ...{ id: id(30), name: 'Record the inputs', enabled: true, message: NAME, stage: 20, rank: 1, mode: 0 },
      ...{ supportedDeployment: 0, filteringAttributes: [], images: [], typeName, assemblyId: 'contoso' },
      customApi: { name: NAME, bindingType: 0, allowedCustomProcessingStepType: 2 },
    },
  ];
  const items = pluginCatalogue({ plugins: { steps }, handlers });
  const backend = await createOrganizationBackend({ store: f.store, items: () => items, handlers });
  ownedFixture(t).add(() => backend.close());

  const defaults = Object.fromEntries(NAMES.map((name) => [name, PARAMETERS[name][1]]));
  const expected = [
    ['step', defaults],
    ['handler', defaults],
  ];
  const web = await f.request('POST', `/${NAME}`, {});
  assert.ok(web.status < 300, await web.text());
  assert.deepEqual(seen.splice(0), expected, 'Web API');
  const nulls = await f.request('POST', `/${NAME}`, NULLS);
  assert.ok(nulls.status < 300, await nulls.text());
  assert.deepEqual(seen.splice(0), expected, 'Web API with nulls');
  const empty = await f.request('POST', `/${NAME}`, { Rows: [] });
  const { error } = await empty.json();
  assert.deepEqual(
    [empty.status, error.code, error.message, seen.splice(0)],
    [400, '0x80040216', 'Custom state is not set for entity type crmbaseentity.', []],
    'a collection without rows',
  );

  const caller = f.store.tableRows('systemuser').find((user) => user.applicationid);
  const soap = await handleSoap(
    {
      ...{ method: 'POST', headers: {}, user: caller, caller, origin: f.server.origin, version: 'v9.2' },
      identity: { admin: true, id: caller.systemuserid, systemUserId: caller.systemuserid },
      bodyText: execute('OrganizationRequest', NAME),
    },
    f.api,
  );
  assert.equal(soap.status, 200, soap.body);
  assert.deepEqual(seen.splice(0), expected, 'SOAP');
});

const definition = (names) => ({
  [`solution/customapis/${NAME}/customapi.xml`]: `<customapi uniquename="${NAME}"><bindingtype>0</bindingtype><isfunction>0</isfunction><allowedcustomprocessingsteptype>2</allowedcustomprocessingsteptype><name>${NAME}</name></customapi>`,
  ...Object.fromEntries(
    names.map((name) => [
      `solution/customapis/${NAME}/customapirequestparameters/${name}/customapirequestparameter.xml`,
      `<customapirequestparameter uniquename="${name}"><name>${name}</name><type>${PARAMETERS[name][0]}</type><isoptional>1</isoptional></customapirequestparameter>`,
    ]),
  ),
});

test('a .NET step receives the default of each value type and null for the others', { skip: CLR_SKIP }, async (t) => {
  const { call, soap } = await clrSolution(t, {
    source: `
  public class Report : Step { protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
    Func<object, string> text = value => value == null ? "null" : value is DateTime ? "DateTime " + ((DateTime)value).ToString("s") + " " + ((DateTime)value).Kind : value.GetType().Name + " " + value;
    throw new InvalidPluginExecutionException(string.Join(";", new[] { ${NAMES.map((name) => `"${name}"`).join(', ')} }.Select(name => name + "=" + (ctx.InputParameters.Contains(name) ? text(ctx.InputParameters[name]) : "absent"))));
  } }`,
    types: ['Report'],
    steps: [{ n: 50, type: 'Report', message: NAME, stage: 20 }],
    files: definition(NAMES),
  });
  const expected = NAMES.map((name) => `${name}=${PARAMETERS[name][2]}`).join(';');
  const web = await call('POST', NAME, {});
  assert.equal((await web.json()).error.message, expected, 'Web API');
  const nulls = await call('POST', NAME, NULLS);
  assert.equal((await nulls.json()).error.message, expected, 'Web API with nulls');
  const answer = await soap('Execute', execute('OrganizationRequest', NAME));
  assert.equal(faultText(await answer.text()), expected, 'SOAP');
});

test('a .NET step reads the EntityName of a collection that a SOAP request sends', { skip: CLR_SKIP }, async (t) => {
  const { soap } = await clrSolution(t, {
    source: `
  public class Report : Step { protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
    var rows = ctx.InputParameters["Rows"] as EntityCollection;
    throw new InvalidPluginExecutionException(rows == null ? "null" : rows.EntityName + " " + rows.Entities.Count);
  } }`,
    types: ['Report'],
    steps: [{ n: 50, type: 'Report', message: NAME, stage: 20 }],
    files: definition(['Rows']),
  });
  const NIL = '<a:EntityName i:nil="true"/>';
  const row = `<a:Entity><a:Attributes/><a:Id>${EMPTY}</a:Id><a:LogicalName>account</a:LogicalName></a:Entity>`;
  const sent = async (value) => {
    const answer = await soap('Execute', execute('OrganizationRequest', NAME, value ? [pair('Rows', value)] : []));
    const text = await answer.text();
    return [answer.status, faultText(text), /ErrorCode>(-?\d+)/.exec(text)?.[1]];
  };
  const rows = (entities, name) => valueEl('a:EntityCollection', `<a:Entities>${entities}</a:Entities>${name}`);
  const ANSWERED = String(0x80040265 | 0);
  const named = '<a:EntityName>account</a:EntityName>';
  assert.deepEqual(await sent(rows('', named)), [500, 'account 0', ANSWERED], 'no row, a name');
  assert.deepEqual(await sent(rows(row, named)), [500, 'account 1', ANSWERED], 'a row and a name');
  assert.deepEqual(await sent(rows(row, NIL)), [500, 'account 1', ANSWERED], 'a row, no name');
  assert.deepEqual(await sent('<b:value i:nil="true"/>'), [500, 'null', ANSWERED], 'null');
  assert.deepEqual(await sent(), [500, 'null', ANSWERED], 'left out');
  assert.deepEqual(
    await sent(rows('', NIL)),
    [500, "Required member 'EntityName' missing for field 'Rows'", String(0x80040203 | 0)],
    'neither a row nor a name',
  );
});
