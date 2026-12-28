// @test-kind observation: recorded in the developer organization on 2026-12-24 (two runs): the answers of custom APIs whose plug-in fills Entity and EntityCollection outputs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';
import { CLR_SKIP, clrSdk, compileClr, strongNameKey } from './fixtures/clr-sdk.mjs';
import { id, organization } from './support/solution-organization.mjs';

const [ONE, TWO, MONEY] = [id('901'), id('902'), id('903')];
const SOURCE = `using System; using Microsoft.Xrm.Sdk;
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
namespace Contoso.Outputs {
  public sealed class Fill : IPlugin {
    static readonly DateTime When = new DateTime(2026, 1, 2, 3, 4, 5, 123, DateTimeKind.Utc);
    static Entity Full(string id, bool own) {
      var row = new Entity("task", new Guid(id));
      if (own) row["activityid"] = row.Id;
      row["subject"] = "item name"; row["description"] = "a text <&>"; row["actualdurationminutes"] = 1234567;
      row["exchangerate"] = 1.50m; row["scheduledend"] = When; row["isregularactivity"] = true;
      row["prioritycode"] = new OptionSetValue(2); row["category"] = null;
      row["transactioncurrencyid"] = new EntityReference("transactioncurrency", new Guid("${MONEY}")) { Name = "ref name" };
      return row;
    }
    static Entity Free() {
      var child = new Entity(); child["inner"] = "y";
      var rows = new EntityCollection(); rows.Entities.Add(child);
      var free = new Entity();
      free["anything"] = "x"; free["count"] = 2; free["total"] = 1.50m; free["ok"] = true; free["when"] = When;
      free["nothing"] = null; free["texts"] = new[] { "a", "b" }; free["choice"] = new OptionSetValue(2);
      free["money"] = new Money(12.5m); free["guid"] = new Guid("${ONE}"); free["child"] = child; free["rows"] = rows;
      return free;
    }
    static Entity Item(string mode) {
      switch (mode) {
        case "withid": return Full("${ONE}", true);
        case "idonly": return new Entity("task", new Guid("${ONE}"));
        case "unknowncolumn": var odd = new Entity("task"); odd["subject"] = "odd"; odd["xx_nothing"] = 1; return odd;
        case "bare": return new Entity();
        case "free": return Free();
        case "other": var other = new Entity("phonecall", new Guid("${MONEY}")); other["subject"] = "another table"; return other;
        default: return Full("${ONE}", false);
      }
    }
    static EntityCollection List(string mode) {
      var list = new EntityCollection();
      if (mode == "zerobare") return list;
      if (mode == "zero") { list.EntityName = "task"; return list; }
      if (mode == "two" || mode == "withid") {
        var second = new Entity("task", new Guid("${TWO}")); second["subject"] = "second";
        if (mode == "withid") second["activityid"] = second.Id;
        list.EntityName = "task"; list.Entities.Add(Full("${ONE}", mode == "withid")); list.Entities.Add(second); return list;
      }
      list.Entities.Add(Item(mode)); return list;
    }
    public void Execute(IServiceProvider services) {
      var context = (IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext));
      var mode = (string)context.InputParameters["Mode"]; var none = mode == "null"; var output = context.OutputParameters;
      if (mode == "unset") return;
      foreach (var name in ((string)context.InputParameters["Fill"]).Split(' ')) {
        if (name == "Item") output["Item"] = none ? null : Item(mode);
        if (name == "List") output["List"] = none ? null : List(mode);
        if (name == "Text") output["Text"] = none ? null : "a text";
        if (name == "Many") output["Many"] = none ? null : new string[] { "a", "b" };
      }
    }
  }
}`;
const TYPES = { Entity: 3, EntityCollection: 4, String: 10, StringArray: 11 };
const APIS = {
  xx_One: { Item: ['Entity', 'task'] },
  xx_OneAny: { Item: ['Entity'] },
  xx_List: { List: ['EntityCollection'] },
  xx_Mixed: { Text: ['String'], Item: ['Entity', 'task'], List: ['EntityCollection'] },
  xx_MixedAny: { Item: ['Entity'], List: ['EntityCollection'] },
  xx_Many: { Many: ['StringArray'] },
  xx_Text: { Text: ['String'] },
};

async function outputs(t) {
  const work = await makeTemporaryDirectory(path.join(os.tmpdir(), 'entity-outputs-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(work));
  const [file, dll] = ['Outputs.cs', 'Contoso.Outputs.dll'].map((name) => path.join(work, name));
  await fs.writeFile(file, SOURCE);
  compileClr(file, dll, { references: [clrSdk()], keyFile: strongNameKey(path.join(work, 'contoso.snk')) });
  const org = await organization(t);
  const [assembly, type] = [id('11'), id('12')];
  await org.call('POST', 'pluginassemblies', {
    ...{ pluginassemblyid: assembly, name: 'Contoso.Outputs', version: '1.0.0.0', culture: 'neutral' },
    ...{ publickeytoken: null, isolationmode: 2, sourcetype: 0, content: (await fs.readFile(dll)).toString('base64') },
  });
  await org.call('POST', 'plugintypes', {
    ...{ plugintypeid: type, typename: 'Contoso.Outputs.Fill', name: 'Fill', friendlyname: 'Fill' },
    'pluginassemblyid@odata.bind': `/pluginassemblies(${assembly})`,
  });
  for (const [index, [uniquename, answers]] of Object.entries(APIS).entries()) {
    const customapiid = id(`2${index}`);
    await org.call('POST', 'customapis', {
      ...{ customapiid, uniquename, name: uniquename, displayname: uniquename, description: 'Invented' },
      ...{ bindingtype: 0, isfunction: false, allowedcustomprocessingsteptype: 0 },
      'PluginTypeId@odata.bind': `/plugintypes(${type})`,
    });
    const owner = { 'CustomAPIId@odata.bind': `/customapis(${customapiid})` };
    for (const name of ['Mode', 'Fill'])
      await org.call('POST', 'customapirequestparameters', {
        ...{ uniquename: name, name: `${uniquename}.${name}`, displayname: name, description: 'Invented' },
        ...{ type: TYPES.String, isoptional: true, ...owner },
      });
    for (const [name, [kind, table]] of Object.entries(answers))
      await org.call('POST', 'customapiresponseproperties', {
        ...{ uniquename: name, name: `${uniquename}.${name}`, displayname: name, description: 'Invented' },
        ...{ type: TYPES[kind], ...(table ? { logicalentityname: table } : {}), ...owner },
      });
  }
  const ask = (name, mode, headers = {}, status = 200) =>
    org.call('POST', name, { Mode: mode, Fill: Object.keys(APIS[name]).join(' ') }, status, headers);
  return { org, ask };
}

const CRM = '#Microsoft.Dynamics.CRM.';
const FULL = {
  ...{ subject: 'item name', description: 'a text <&>', actualdurationminutes: 1234567, exchangerate: 1.5 },
  ...{ scheduledend: '2026-01-02T03:04:05.123Z', isregularactivity: true, prioritycode: 2, category: null },
  _transactioncurrencyid_value: MONEY,
};
const OWN = { activityid: ONE, ...FULL };
const FREE = {
  '@odata.type': `${CRM}expando`,
  ...{ anything: 'x', count: 2, 'total@odata.type': '#Decimal', total: 1.5, ok: true },
  ...{ 'when@odata.type': '#DateTimeOffset', when: '2026-01-02T03:04:05.123Z' },
  ...{ 'texts@odata.type': '#Collection(String)', texts: ['a', 'b'], choice: 2 },
  ...{ 'money@odata.type': '#Decimal', money: 12.5, 'guid@odata.type': '#Guid', guid: ONE },
  child: { '@odata.type': `${CRM}expando`, inner: 'y' },
  'rows@odata.type': '#Collection(Microsoft.Dynamics.CRM.crmbaseentity)',
  rows: [{ '@odata.type': `${CRM}expando`, inner: 'y' }],
};
const typed = (row, table = 'task') => ({ '@odata.type': `${CRM}${table}`, ...row });
const TWO_ROWS = [typed(FULL), typed({ subject: 'second' })];
const OTHER = typed({ subject: 'another table' }, 'phonecall');

/** Checks the body of each case; a case without a body answers 204. The order of the columns differs between two online calls. */
async function assertAnswers(ask, metadata, cases) {
  for (const [name, mode, context, body] of cases) {
    const expected = context
      ? { '@odata.context': `${metadata}#${context.replace('<own>', CRM.slice(1))}`, ...body }
      : null;
    assert.deepEqual(await ask(name, mode, {}, context ? 200 : 204), expected, `${name} ${mode}`);
  }
}

test('a plug-in answers rows as the Web API writes them', { skip: CLR_SKIP }, async (t) => {
  const { org, ask } = await outputs(t);
  const metadata = `${org.sim.dataverse.origin}/api/data/v9.2/$metadata`;

  await t.test('a lone entity is the row that the plug-in filled', () =>
    assertAnswers(ask, metadata, [
      ['xx_One', 'full', 'tasks/$entity', FULL],
      ['xx_OneAny', 'full', 'tasks/$entity', typed(FULL)],
      ['xx_One', 'withid', 'tasks/$entity', OWN],
      ['xx_One', 'idonly', 'tasks/$entity', {}],
      ['xx_OneAny', 'idonly', 'tasks/$entity', typed({})],
      ['xx_One', 'unknowncolumn', 'tasks/$entity', { subject: 'odd' }],
      ['xx_One', 'other', 'phonecalls/$entity', OTHER],
      ['xx_One', 'bare', 'expando/$entity', typed({}, 'expando')],
      ['xx_One', 'free', 'expando/$entity', FREE],
      ['xx_OneAny', 'free', 'expando/$entity', FREE],
      ['xx_One', 'null'],
      ['xx_OneAny', 'unset'],
    ]),
  );

  await t.test('a lone collection names the table of its rows', () =>
    assertAnswers(ask, metadata, [
      ['xx_List', 'two', 'tasks', { value: TWO_ROWS }],
      ['xx_List', 'idonly', 'tasks', { value: [typed({})] }],
      ['xx_List', 'zero', 'tasks', { value: [] }],
      ['xx_List', 'zerobare', 'expando', { value: [] }],
      ['xx_List', 'other', 'phonecalls', { value: [OTHER] }],
      ['xx_List', 'free', 'expando', { value: [FREE] }],
      ['xx_List', 'null'],
      ['xx_List', 'unset'],
    ]),
  );

  await t.test('rows stand beside other outputs, and a list without a value is empty', () =>
    assertAnswers(ask, metadata, [
      ['xx_Mixed', 'two', '<own>xx_MixedResponse', { Text: 'a text', Item: FULL, List: TWO_ROWS }],
      ['xx_MixedAny', 'two', '<own>xx_MixedAnyResponse', { Item: typed(FULL), List: TWO_ROWS }],
      ['xx_MixedAny', 'other', '<own>xx_MixedAnyResponse', { Item: OTHER, List: [OTHER] }],
      ['xx_MixedAny', 'free', '<own>xx_MixedAnyResponse', { Item: FREE, List: [FREE] }],
      ['xx_Mixed', 'null', '<own>xx_MixedResponse', { Text: null, Item: null, List: [] }],
      ['xx_Mixed', 'unset', '<own>xx_MixedResponse', { Text: null, Item: null, List: [] }],
      ['xx_Many', 'null', '<own>xx_ManyResponse', { Many: [] }],
      ['xx_Many', 'unset', '<own>xx_ManyResponse', { Many: [] }],
      ['xx_Many', 'full', '<own>xx_ManyResponse', { Many: ['a', 'b'] }],
    ]),
  );

  const refusal = async (name, mode, headers, status) => (await ask(name, mode, headers, status)).error;
  await t.test('a row of another table than the declared one is refused beside other outputs', async () => {
    for (const [mode, table] of [
      ['other', 'phonecall'],
      ['free', 'expando'],
    ]) {
      const { code, message } = await refusal('xx_Mixed', mode, {}, 400);
      assert.equal(code, '0x80060888');
      assert.equal(
        message,
        `The type 'Microsoft.Dynamics.CRM.${table}' of a resource in an expanded link is not compatible with the element type 'Microsoft.Dynamics.CRM.task' of the expanded link. Entries in an expanded link must have entity types that are assignable to the element type of the expanded link.`,
      );
    }
  });

  await t.test('full metadata states the address of a row, which needs its id column', async () => {
    const full = { accept: 'application/json;odata.metadata=full' };
    const addressed = (id, row) => ({
      ...{ '@odata.type': `${CRM}task`, '@odata.id': `tasks(${id})` },
      ...{ '@odata.editLink': `tasks(${id})/Microsoft.Dynamics.CRM.task`, 'activityid@odata.type': '#Guid' },
      ...{ activityid: id, ...row },
    });
    const first = addressed(ONE, {
      ...{ ...FULL, 'exchangerate@odata.type': '#Decimal', 'scheduledend@odata.type': '#DateTimeOffset' },
      '_transactioncurrencyid_value@odata.type': '#Guid',
    });
    for (const name of ['xx_One', 'xx_OneAny'])
      assert.deepEqual(await ask(name, 'withid', full), { '@odata.context': `${metadata}#tasks/$entity`, ...first });
    assert.deepEqual(await ask('xx_List', 'withid', full), {
      '@odata.context': `${metadata}#tasks`,
      value: [first, addressed(TWO, { subject: 'second' })],
    });
    for (const [name, mode] of [
      ['xx_One', 'full'],
      ['xx_List', 'two'],
    ]) {
      const { code, message } = await refusal(name, mode, full, 400);
      assert.equal(code, '0x80060888');
      assert.equal(
        message,
        "The entity instance value of type 'Microsoft.Dynamics.CRM.task' doesn't have a value for property 'activityid'. To compute an entity's metadata, its key and concurrency-token property values must be provided.",
      );
    }
    const free = await refusal('xx_One', 'free', full, 400);
    assert.equal(free.code, '0x80060888');
    assert.match(free.message, /^An ODataResource of type 'Microsoft\.Dynamics\.CRM\.expando' is found without key/);
    const nested = await refusal('xx_Mixed', 'two', full, 500);
    assert.equal(nested.code, '0x0');
    assert.match(nested.message, /^Unable to cast object of type '.*EdmUnknownEntitySet' to type/);
  });

  await t.test('full metadata states the type of a list beside other outputs', async () => {
    const full = { accept: 'application/json;odata.metadata=full' };
    assert.deepEqual(await ask('xx_Mixed', 'null', full), {
      '@odata.context': `${metadata}${CRM}xx_MixedResponse`,
      '@odata.type': `${CRM}xx_MixedResponse`,
      ...{ Text: null, Item: null, List: [] },
      'List@odata.type': '#Collection(Microsoft.Dynamics.CRM.crmbaseentity)',
    });
    const many = await ask('xx_Many', 'null', full);
    assert.deepEqual([many['Many@odata.type'], many.Many], ['#Collection(String)', []]);
  });

  await t.test('without metadata only the values are left', async () => {
    const none = { accept: 'application/json;odata.metadata=none' };
    assert.deepEqual(await ask('xx_One', 'withid', none), OWN);
    assert.deepEqual(await ask('xx_Mixed', 'two', none), {
      ...{ Text: 'a text', Item: FULL, List: [FULL, { subject: 'second' }] },
    });
    const { child, rows, ...values } = Object.fromEntries(Object.entries(FREE).filter(([name]) => !name.includes('@')));
    assert.deepEqual([child.inner, rows.length], ['y', 1]);
    assert.deepEqual(await ask('xx_One', 'free', none), { ...values, child: { inner: 'y' }, rows: [{ inner: 'y' }] });
  });

  await t.test('with annotations the columns carry those of a read, and a list its counts', async () => {
    const all = { prefer: 'odata.include-annotations="*"' };
    const row = await ask('xx_One', 'full', all);
    const text = (name) => row[`${name}@OData.Community.Display.V1.FormattedValue`];
    assert.deepEqual(
      ['actualdurationminutes', '_transactioncurrencyid_value', 'prioritycode', 'isregularactivity'].map(text),
      ['1,234,567', 'ref name', 'High', 'Yes'],
    );
    assert.equal(row['_transactioncurrencyid_value@Microsoft.Dynamics.CRM.lookuplogicalname'], 'transactioncurrency');
    const list = await ask('xx_List', 'two', all);
    assert.equal(list['@Microsoft.Dynamics.CRM.totalrecordcount'], 0);
    assert.equal(list['@Microsoft.Dynamics.CRM.totalrecordcountlimitexceeded'], false);
  });
});
