// @test-kind observation: what a DELETE of a component takes with it, as recorded 2026-12-24, two runs with the same answers
import assert from 'node:assert/strict';
import test from 'node:test';
import { IN_CONTOSO, SOLUTION, TABLE, id, withSiteMap, withSolution } from './support/solution-organization.mjs';

const FORM_XML = '<form><tabs><tab id="{77777777-7777-4777-8777-0000000000a1}" /></tabs></form>';
const FETCH = '<fetch><entity name="xx_box"><attribute name="xx_name" /></entity></fetch>';
const script = (n) => ({
  ...{ webresourceid: id(`2${n}`), name: `xx_/run${n}.js`, displayname: 'Run', webresourcetype: 3 },
  content: Buffer.from('// invented').toString('base64'),
});
const OTHER = id('9');

/** The organization with the Solutions Contoso and Fabrikam, and `rowsOf(id)`: the solutions and types of that member. */
async function withParts(t) {
  const org = await withSolution(t);
  const { publisherid } = (await org.call('GET', "publishers?$filter=uniquename eq 'contoso'", undefined, 200))
    .value[0];
  await org.call('POST', 'solutions', {
    ...{ solutionid: OTHER, uniquename: 'Fabrikam', friendlyname: 'Fabrikam', version: '1.0.0.0' },
    'publisherid@odata.bind': `/publishers(${publisherid})`,
  });
  await org.call('POST', 'EntityDefinitions', TABLE);
  const add = (set, body) => org.call('POST', set, body, 204, IN_CONTOSO);
  const rowsOf = async (objectid) => {
    const solutions = (await org.call('GET', 'solutions?$select=uniquename', undefined, 200)).value;
    const nameOf = (solution) => solutions.find((row) => row.solutionid === solution)?.uniquename ?? solution;
    return (await org.call('GET', `solutioncomponents?$filter=objectid eq ${objectid}`, undefined, 200)).value
      .map((row) => `${nameOf(row._solutionid_value)} ${row.componenttype} ${row.rootcomponentbehavior}`)
      .sort();
  };
  const isGone = async (route, objectid) => {
    const { error } = await org.call('GET', route, undefined, 404);
    assert.equal(error.code, '0x80040217', route);
    assert.deepEqual(await rowsOf(objectid), [], route);
  };
  return { ...org, add, rowsOf, isGone };
}

test('a deleted component is gone from every Solution at once, with the parts that belong to it', async (t) => {
  const org = await withParts(t);
  await org.add('webresourceset', script(0));
  const view = { savedqueryid: id('30'), name: 'Boxes', returnedtypecode: 'xx_box', querytype: 0, fetchxml: FETCH };
  await org.add('savedqueries', { ...view, layoutxml: '<grid name="resultset"><row name="result" /></grid>' });
  await org.add('systemforms', {
    ...{ formid: id('31'), name: 'Box form', objecttypecode: 'xx_box', type: 2, formxml: FORM_XML },
  });
  await org.add('connectionreferences', {
    ...{ connectionreferenceid: id('32'), connectionreferencelogicalname: 'xx_mail' },
    ...{ connectionreferencedisplayname: 'Mail', connectorid: '/providers/Microsoft.PowerApps/apis/shared_office365' },
  });
  await org.add('environmentvariabledefinitions', {
    ...{ environmentvariabledefinitionid: id('33'), schemaname: 'xx_Limit', displayname: 'Limit', type: 100000000 },
  });
  await org.add('environmentvariablevalues', {
    ...{ environmentvariablevalueid: id('34'), value: '9' },
    'EnvironmentVariableDefinitionId@odata.bind': `/environmentvariabledefinitions(${id('33')})`,
  });
  const part = { name: 'xx_Do', displayname: 'Do it', description: 'Does it' };
  await org.add('customapis', {
    ...{ customapiid: id('35'), uniquename: 'xx_Do', ...part, bindingtype: 0, isfunction: false, isprivate: false },
    allowedcustomprocessingsteptype: 0,
  });
  await org.add('customapirequestparameters', {
    ...{ customapirequestparameterid: id('36'), uniquename: 'Note', ...part, type: 10, isoptional: true },
    'CustomAPIId@odata.bind': `/customapis(${id('35')})`,
  });
  const table = await org.call('GET', "EntityDefinitions(LogicalName='xx_box')?$select=MetadataId", undefined, 200);
  assert.ok((await org.members()).includes(`1 ${table.MetadataId}`));

  const { value } = await org.call('GET', 'solutioncomponentdefinitions', undefined, 200);
  const typeOf = (name) => value.find((row) => row.name === name).solutioncomponenttype;
  // A view and a form are members of Contoso only, the others of the Default Solution too.
  for (const { solutions = ['Contoso', 'Default'], behavior = 0, parts } of [
    { parts: [['webresourceset', '20', 61]] },
    { parts: [['savedqueries', '30', 26]], solutions: ['Contoso'] },
    { parts: [['systemforms', '31', 60]], solutions: ['Contoso'], behavior: null },
    { parts: [['connectionreferences', '32', typeOf('connectionreference')]] },
    {
      parts: [
        ['environmentvariabledefinitions', '33', 380],
        ['environmentvariablevalues', '34', 381],
      ],
    },
    {
      parts: [
        ['customapis', '35', typeOf('CustomAPI')],
        ['customapirequestparameters', '36', typeOf('CustomAPIRequestParameter')],
      ],
    },
  ]) {
    for (const [set, key, type] of parts)
      assert.deepEqual(
        await org.rowsOf(id(key)),
        solutions.map((name) => `${name} ${type} ${behavior}`),
        set,
      );
    await org.call('DELETE', `${parts[0][0]}(${id(parts[0][1])})`);
    for (const [set, key] of parts) await org.isGone(`${set}(${id(key)})`, id(key));
  }
  assert.deepEqual(await org.members(), [`1 ${table.MetadataId}`], 'the table that came with the view stays');
});

test('a deleted app takes its setting with it, and its site map stays', async (t) => {
  const org = await withParts(t);
  await org.add('appmodules', { appmoduleid: id('40'), name: 'Boxes', uniquename: 'xx_boxes', clienttype: 4 });
  const sitemap = await withSiteMap(org, id('40'), IN_CONTOSO);
  await org.call('POST', 'PublishXml', {
    ParameterXml: `<importexportxml><appmodules><appmodule>${id('40')}</appmodule></appmodules></importexportxml>`,
  });
  assert.equal((await org.members()).length, 3);
  await org.call('DELETE', `appmodules(${id('40')})`);
  await org.isGone(`appmodules(${id('40')})`, id('40'));
  assert.deepEqual(await org.members(), [`62 ${sitemap}`]);
  assert.equal((await org.call('GET', `sitemaps(${sitemap})`, undefined, 200)).sitemapid, sitemap);
});

test('a DELETE reads no Solution from its header, and adds nothing to the one that it names', async (t) => {
  const org = await withParts(t);
  for (const [n, name] of ['Contoso', 'Fabrikam', 'NoSuchSolution'].entries()) {
    const { webresourceid } = script(n);
    await org.add('webresourceset', script(n));
    await org.call('DELETE', `webresourceset(${webresourceid})`, undefined, 204, { 'MSCRM.SolutionUniqueName': name });
    await org.isGone(`webresourceset(${webresourceid})`, webresourceid);
  }
  assert.deepEqual([await org.members(SOLUTION), await org.members(OTHER)], [[], []]);
});
