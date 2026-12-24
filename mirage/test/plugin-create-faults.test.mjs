// @test-kind observation: recorded 2026-12-24 over the Web API and SOAP (application user with full rights, two runs): what a request gets when a synchronous Create step throws, and when a custom API creates a row whose step throws
// The compiled plug-in, its namespace, the table and the messages are invented.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseError } from '../lib/dataverse-odata.mjs';
import { pluginCatalogue, pluginHandlers, runPluginPhase } from '../lib/exported-plugins.mjs';
import { pluginFailure } from '../lib/plugin-fault.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';
import { parseXml } from '../lib/dataverse-soap-xml.mjs';
import { CLR_SKIP, clrSdk, compileClr, strongNameKey } from './fixtures/clr-sdk.mjs';
import { id, organization, TABLE } from './support/solution-organization.mjs';

// The name of the row says at which stage the step throws what: '20 rule traced'.
const SOURCE = `using System; using Microsoft.Xrm.Sdk; using Microsoft.Xrm.Sdk.Query;
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
namespace Contoso.Deep.Space {
  public sealed class OwnException : Exception { public OwnException(string message, Exception inner) : base(message, inner) { } }
  public sealed class Thrower : IPlugin {
    public void Execute(IServiceProvider services) {
      var context = (IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext));
      var words = ((Entity)context.InputParameters["Target"]).GetAttributeValue<string>("xx_name").Split(' ');
      if (words[0] != context.Stage.ToString()) return;
      if (words.Length > 2) {
        var trace = (ITracingService)services.GetService(typeof(ITracingService));
        trace.Trace("line one"); if (words[2] == "twice") trace.Trace("line two");
      }
      switch (words[1]) {
        case "null": string none = null; none.Trim(); break;
        case "own": throw new OwnException("own message", new Exception("inner message"));
        case "rule": throw new InvalidPluginExecutionException("rule message");
        case "ruleinner": throw new InvalidPluginExecutionException("rule message", new Exception("inner message"));
        case "canceled": throw new InvalidPluginExecutionException(OperationStatus.Canceled, 12345, "canceled message");
        case "conflict": throw new InvalidPluginExecutionException("conflict message", PluginHttpStatusCode.Conflict);
        case "missing":
          var service = ((IOrganizationServiceFactory)services.GetService(typeof(IOrganizationServiceFactory))).CreateOrganizationService(context.UserId);
          service.Retrieve("xx_box", new Guid("${id('404')}"), new ColumnSet(true)); break;
      }
    }
  }
  public sealed class Outer : IPlugin {
    public void Execute(IServiceProvider services) {
      var context = (IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext));
      var service = ((IOrganizationServiceFactory)services.GetService(typeof(IOrganizationServiceFactory))).CreateOrganizationService(context.UserId);
      var row = new Entity("xx_box"); row["xx_name"] = context.InputParameters["Name"]; service.Create(row);
    }
  }
}`;
const STEPS = { 10: id('21'), 20: id('22'), 40: id('23') };

async function throwing(t) {
  const work = await makeTemporaryDirectory(path.join(os.tmpdir(), 'plugin-create-faults-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(work));
  const [file, dll] = ['Faults.cs', 'Contoso.Extra.dll'].map((name) => path.join(work, name));
  await fs.writeFile(file, SOURCE);
  compileClr(file, dll, { references: [clrSdk()], keyFile: strongNameKey(path.join(work, 'contoso.snk')) });
  const org = await organization(t);
  await org.call('POST', 'EntityDefinitions', TABLE);
  const read = async (route) => (await org.call('GET', route, undefined, 200)).value;
  const [assembly, thrower, outer] = [id('11'), id('12'), id('13')];
  await org.call('POST', 'pluginassemblies', {
    ...{ pluginassemblyid: assembly, name: 'Contoso.Extra', version: '1.0.0.0', culture: 'neutral' },
    ...{ publickeytoken: null, isolationmode: 2, sourcetype: 0, content: (await fs.readFile(dll)).toString('base64') },
  });
  for (const [plugintypeid, name] of [
    [thrower, 'Thrower'],
    [outer, 'Outer'],
  ])
    await org.call('POST', 'plugintypes', {
      ...{ plugintypeid, typename: `Contoso.Deep.Space.${name}`, name, friendlyname: name },
      'pluginassemblyid@odata.bind': `/pluginassemblies(${assembly})`,
    });
  const [{ sdkmessageid }] = await read("sdkmessages?$select=sdkmessageid&$filter=name eq 'Create'");
  const [{ sdkmessagefilterid }] = await read(
    `sdkmessagefilters?$select=sdkmessagefilterid&$filter=primaryobjecttypecode eq 'xx_box' and _sdkmessageid_value eq ${sdkmessageid}`,
  );
  for (const [stage, sdkmessageprocessingstepid] of Object.entries(STEPS))
    await org.call('POST', 'sdkmessageprocessingsteps', {
      ...{ sdkmessageprocessingstepid, name: `Throw at ${stage}`, stage: Number(stage), mode: 0, rank: 1 },
      ...{ supporteddeployment: 0, asyncautodelete: false },
      'plugintypeid@odata.bind': `/plugintypes(${thrower})`,
      'sdkmessageid@odata.bind': `/sdkmessages(${sdkmessageid})`,
      'sdkmessagefilterid@odata.bind': `/sdkmessagefilters(${sdkmessagefilterid})`,
    });
  const customapiid = id('31');
  await org.call('POST', 'customapis', {
    ...{ customapiid, uniquename: 'xx_Outer', name: 'xx_Outer', displayname: 'Outer', description: 'Invented' },
    ...{ bindingtype: 0, isfunction: false, allowedcustomprocessingsteptype: 0 },
    'PluginTypeId@odata.bind': `/plugintypes(${outer})`,
  });
  await org.call('POST', 'customapirequestparameters', {
    ...{ uniquename: 'Name', name: 'xx_Outer.Name', displayname: 'Name', description: 'Invented' },
    ...{ type: 10, isoptional: false, 'CustomAPIId@odata.bind': `/customapis(${customapiid})` },
  });
  return { org, read };
}

const CDS = '@Microsoft.PowerApps.CDS.';
const PREFER = { prefer: 'odata.include-annotations="*"' };
const THROWER = 'Contoso.Deep.Space.Thrower';
const text = (stage, lines = '') =>
  `\r\n[Contoso.Extra: ${THROWER}]\r\n[${STEPS[stage]}: Throw at ${stage}]\r\n\r\n${lines}`;
const traced = (...lines) => `\t\r\n\t${lines.join('\r\n\t')}\r\n\t\r\n`;
const helpLink = (code) =>
  `http://go.microsoft.com/fwlink/?LinkID=398563&error=Microsoft.Crm.CrmException%3a${code.slice(2)}&client=platform`;
const details = (over = {}) => ({
  OperationStatus: '0',
  SubErrorCode: '-2146233088',
  'Plugin.ExceptionFromPluginExecute': THROWER,
  'Plugin.ExceptionRetriable': 'False',
  'Plugin.ExceptionSource': 'PluginExecution',
  'Plugin.OriginalException': 'PluginExecution',
  'Plugin.PluginTrace': '',
  ...over,
});
const answer = ({ code, message, details: given = {}, trace }) => ({
  code,
  message,
  ...Object.fromEntries(Object.entries(given).map(([name, value]) => [`${CDS}ErrorDetails.${name}`, value])),
  [`${CDS}HelpLink`]: helpLink(code),
  [`${CDS}TraceText`]: trace,
  [`${CDS}InnerError.Message`]: message,
});
const [UNCAUGHT, REFUSED, CONFLICT, MISSING] = ['0x80040224', '0x80040265', '0x80048d08', '0x80040217'];
const NO_ROW = `Entity 'xx_box' With Id = ${id('404')} Does Not Exist`;
const refusal = (trace, over) => ({ code: REFUSED, message: 'rule message', details: details(over), trace });
const create = (org, name, status, headers = PREFER) =>
  org.call('POST', 'xx_boxes', { xx_name: name }, status, headers).then(({ error }) => error);

test(
  'a Create step that throws answers with the code and the trace text of its exception',
  { skip: CLR_SKIP },
  async (t) => {
    const { org, read } = await throwing(t);
    const NULL = 'Object reference not set to an instance of an object.';
    for (const [name, status, expected] of [
      ['10 null', 400, { code: UNCAUGHT, message: NULL, trace: text(10) }],
      ['20 own', 400, { code: UNCAUGHT, message: 'own message', trace: text(20) }],
      ['40 own', 400, { code: UNCAUGHT, message: 'own message', trace: text(40) }],
      [
        '20 own twice',
        400,
        { code: UNCAUGHT, message: 'own message', trace: text(20, traced('line one', 'line two')) },
      ],
      ['20 rule', 400, refusal(text(20))],
      ['20 ruleinner', 400, refusal(text(20))],
      [
        '20 rule twice',
        400,
        refusal(text(20, traced('line one', 'line two')), { 'Plugin.PluginTrace': 'line one\r\nline two' }),
      ],
      [
        '20 canceled',
        400,
        { ...refusal(text(20), { OperationStatus: '1', SubErrorCode: '12345' }), message: 'canceled message' },
      ],
      ['20 conflict', 409, { ...refusal(text(20)), code: CONFLICT, message: 'conflict message' }],
    ])
      assert.deepEqual(await create(org, name, status), answer(expected), name);
    // Without the Prefer header the error is its code and its message.
    assert.deepEqual(await create(org, '20 conflict', 409, {}), { code: CONFLICT, message: 'conflict message' });
    assert.deepEqual(await read('xx_boxes'), []);

    const setting = { plugintracelogsetting: 1 };
    const [{ organizationid }] = await read('organizations?$select=organizationid');
    await org.call('PATCH', `organizations(${organizationid})`, setting);
    for (const name of ['20 own twice', '20 conflict']) await create(org, name, name === '20 conflict' ? 409 : 400);
    await create(org, '20 missing', 404);
    const rows = await read('plugintracelogs?$select=messageblock,exceptiondetails');
    const fault = 'System.ServiceModel.FaultException`1[Microsoft.Xrm.Sdk.OrganizationServiceFault]: ';
    assert.deepEqual(rows.map((row) => [row.exceptiondetails.split('\r\n')[0], row.messageblock]).sort(), [
      [`${fault}${NO_ROW}`, null],
      [`${fault}conflict message`, null],
      [`${fault}own message`, 'line one\r\nline two'],
    ]);
  },
);

test(
  'the fault of a Retrieve that a Create step lets out is that of the missing row',
  { skip: CLR_SKIP },
  async (t) => {
    const { org } = await throwing(t);
    const error = await create(org, '20 missing', 404);
    const {
      [`${CDS}ErrorDetails.ApiStepKey`]: step,
      [`${CDS}ErrorDetails.ApiActivityIdKey`]: activity,
      ...rest
    } = error;
    assert.match(`${step} ${activity}`, /^[\da-f-]{36} [\da-f-]{36}$/);
    const platform = {
      ApiExceptionSourceKey: 'Plugin/Microsoft.Crm.ObjectModel.CustomBusinessEntityService',
      ApiDepthKey: '2',
      ApiPluginSolutionNameKey: 'System',
      ApiStepSolutionNameKey: 'System',
      ApiExceptionCategory: 'ClientError',
      ApiExceptionMessageName: 'ObjectDoesNotExist',
      ApiExceptionHttpStatusCode: '404',
    };
    assert.deepEqual(rest, answer({ code: MISSING, message: NO_ROW, details: platform, trace: text(20) }));
  },
);

test(
  'a custom API whose nested Create step throws names its own step in the trace text and the inner type',
  { skip: CLR_SKIP },
  async (t) => {
    const { org } = await throwing(t);
    const call = async (Name) => (await org.call('POST', 'xx_Outer', { Name }, 400, PREFER)).error;
    const outer = (error) => {
      const trace = error[`${CDS}TraceText`];
      assert.match(
        trace,
        /^\r\n\[Contoso\.Extra: Contoso\.Deep\.Space\.Outer\]\r\n\[[\da-f-]{36}: CustomApi 'xx_Outer' implementation\]\r\n\r\n$/,
      );
      return trace;
    };
    const refused = await call('20 rule');
    assert.deepEqual(refused, answer(refusal(outer(refused))));
    const uncaught = await call('20 own');
    assert.deepEqual(uncaught, answer({ code: UNCAUGHT, message: 'own message', trace: outer(uncaught) }));
  },
);

test(
  'the SOAP fault of a Create step that throws has the same code, details and trace text',
  { skip: CLR_SKIP },
  async (t) => {
    const { org } = await throwing(t);
    const fault = async (name) => {
      const target = `<b:value i:type="a:Entity"><a:Attributes><a:KeyValuePairOfstringanyType><b:key>xx_name</b:key><b:value i:type="c:string">${name}</b:value></a:KeyValuePairOfstringanyType></a:Attributes><a:EntityState i:nil="true"/><a:FormattedValues/><a:Id>${id('0')}</a:Id><a:LogicalName>xx_box</a:LogicalName><a:RelatedEntities/></b:value>`;
      const root = parseXml(await org.soap('Create', { Target: target }, 500));
      const node = (at, wanted) => at.children.find((child) => child.name === wanted);
      const found = ['Body', 'Fault', 'detail', 'OrganizationServiceFault'].reduce(node, root);
      return {
        code: Number(node(found, 'ErrorCode').text),
        message: node(found, 'Message').text,
        trace: node(found, 'TraceText').text,
        details: Object.fromEntries(
          node(found, 'ErrorDetails').children.map((pair) => {
            const value = node(pair, 'value');
            const type = value.attrs.find(({ name }) => name === 'type').value;
            return [node(pair, 'key').text, `${type.split(':')[1]} ${value.text}`];
          }),
        ),
      };
    };
    const typed = (over = {}) => ({
      OperationStatus: 'int 0',
      SubErrorCode: 'int -2146233088',
      'Plugin.ExceptionFromPluginExecute': `string ${THROWER}`,
      'Plugin.ExceptionRetriable': 'boolean false',
      'Plugin.ExceptionSource': 'string PluginExecution',
      'Plugin.OriginalException': 'string PluginExecution',
      'Plugin.PluginTrace': 'string ',
      ...over,
    });
    const signed = (code) => Number.parseInt(code, 16) - 2 ** 32;
    assert.deepEqual(await fault('20 own'), {
      ...{ code: signed(UNCAUGHT), message: 'own message', details: {}, trace: text(20) },
    });
    assert.deepEqual(await fault('20 rule once'), {
      ...{ code: signed(REFUSED), message: 'rule message', trace: text(20, traced('line one')) },
      details: typed({ 'Plugin.PluginTrace': 'string line one' }),
    });
    assert.deepEqual(await fault('20 conflict'), {
      ...{ code: signed(CONFLICT), message: 'conflict message', details: typed(), trace: text(20) },
    });
    const missing = await fault('20 missing');
    assert.deepEqual([missing.code, missing.message, missing.trace], [signed(MISSING), NO_ROW, text(20)]);
    assert.equal(missing.details.ApiDepthKey, 'string 2');
    assert.equal(missing.details.ApiExceptionMessageName, 'string ObjectDoesNotExist');
    assert.ok(!Object.keys(missing.details).some((name) => name.startsWith('Plugin.')));
  },
);

// @test-kind unproven: the status an exception names is recorded for a direct request; a portal, a job and a calling plug-in read the code of the exception, which stays that of any other one, and other statuses are not recorded
test('only the answer of the Web API and SOAP follows the status an exception names', () => {
  const plugin = { id: id('21'), type: THROWER, assembly: 'Contoso.Extra', traces: [], label: 'Throw' };
  const failure = (httpStatus) =>
    pluginFailure({ pluginFault: 'InvalidPluginExecutionException', message: 'refused', httpStatus }, plugin, 0);
  const conflict = failure(409);
  assert.deepEqual([conflict.status, conflict.details.innerCode], [400, REFUSED]);
  assert.equal(conflict.traceError.code, CONFLICT);
  assert.equal(dataverseError(conflict).status, 409);
  for (const other of [undefined, null, 0, 403]) {
    const { status, body } = dataverseError(failure(other));
    assert.deepEqual([status, body.error.code], [400, REFUSED]);
  }
});

// @test-kind contract: a JavaScript handler stands for the plug-in of its step: its exception has the same trace text, with the assembly of the registration and the lines the handler traced
test('the exception of a JavaScript handler names the assembly of its step and the lines it traced', async () => {
  const state = emptyState();
  state.mappings.xx_box = { logicalName: 'xx_box', entitySet: 'xx_boxes', idColumn: 'xx_boxid', fields: {} };
  state.tables.xx_box = [];
  const store = new DataStore({ state });
  const handler = ({ trace }) => {
    trace('line one');
    trace('line two');
    throw new Error('own message');
  };
  const handlers = pluginHandlers([{ id: 'invented', pluginSteps: { [STEPS[20]]: handler } }]);
  const step = {
    ...{ id: STEPS[20], enabled: true, name: 'Throw at 20', entity: 'xx_box', message: 'Create', stage: 20, mode: 0 },
    ...{ rank: 1, supportedDeployment: 0, filteringAttributes: [], images: [] },
    ...{ typeName: THROWER, assemblyId: id('11'), assemblyName: 'Contoso.Extra' },
  };
  const items = pluginCatalogue({ plugins: { steps: [step] }, handlers });
  store.setPluginPipeline((context) => runPluginPhase({ ...context, store, items, handlers }));
  await assert.rejects(store.create('xx_box', {}, { admin: true }), ({ details: { innerCode, traceText } }) => {
    assert.deepEqual([innerCode, traceText], [UNCAUGHT, text(20, traced('line one', 'line two'))]);
    return true;
  });
});
