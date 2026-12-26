// @test-kind observation: a view with a pending change, a new view and form, and a copied form, as recorded 2026-12-24, two runs with the same answers
import assert from 'node:assert/strict';
import test from 'node:test';
import { IN_CONTOSO, TABLE, id, withSolution } from './support/solution-organization.mjs';

const [VIEW, FORM, OTHER, COPY] = [id('11'), id('12'), id('13'), id('14')];
const ROUTE = `savedqueries(${VIEW})`;
const UNPUBLISHED = 'Microsoft.Dynamics.CRM.RetrieveUnpublished';
const LAYOUT =
  '<grid name="resultset"><row name="result" id="xx_boxid"><cell name="xx_name" width="100" /></row></grid>';
/** The columns of the view in the version `letter`, whose filter finds the row of that letter. */
const version = (letter) => ({
  name: `View ${letter}`,
  fetchxml: `<fetch><entity name="xx_box"><attribute name="xx_name" /><filter><condition attribute="xx_name" operator="like" value="${letter}%" /></filter></entity></fetch>`,
});
const letterOf = (fetchxml) => /value="(.)%"/.exec(fetchxml)?.[1];
const formOf = (formid, name) => ({
  ...{ formid, name, objecttypecode: 'xx_box', type: 2 },
  formxml: `<form><tabs><tab name="${name}" id="{77777777-7777-4777-8777-0000000000a1}" /></tabs></form>`,
});
const ABSENT = { code: '0x80040217', message: `Entity 'savedquery' With Id = ${VIEW} Does Not Exist` };

/** An organization with a table and, in its Solution, a published view of the version A. */
async function withView(t) {
  const org = await withSolution(t, []);
  const { call } = org;
  await call('POST', 'EntityDefinitions', TABLE);
  const view = { savedqueryid: VIEW, returnedtypecode: 'xx_box', querytype: 0, layoutxml: LAYOUT, ...version('A') };
  await call('POST', 'savedqueries', view, 204, IN_CONTOSO);
  const table = '<importexportxml><entities><entity>xx_box</entity></entities></importexportxml>';
  const publish = () => call('POST', 'PublishXml', { ParameterXml: table });
  await publish();
  const patch = (body) => call('PATCH', ROUTE, body, 204, { 'If-Match': '*' });
  const read = (route) => call('GET', route, undefined, 200);
  /** The plain read of the view and the one of RetrieveUnpublished. */
  const rows = async () => [await read(ROUTE), await read(`${ROUTE}/${UNPUBLISHED}()`)];
  const shown = async () =>
    (await rows()).map((row) => [row.name, letterOf(row.fetchxml), row.componentstate, row.statecode, row.statuscode]);
  return { ...org, publish, patch, read, rows, shown };
}
const view = (letter, state, ...status) => [`View ${letter}`, letter, state, ...(status.length ? status : [0, 1])];

test('a change moves the version and time of the published view at once, and a publish the version only', async (t) => {
  const org = await withView(t);
  const stamps = async () => (await org.rows()).map((row) => [row.versionnumber, row.modifiedon]);
  org.sim.store.state.tables.savedquery.find((row) => row.savedqueryid === VIEW).modifiedon = '2026-01-02T03:04:05Z';
  const [published, same] = await stamps();
  assert.deepEqual(published, same);

  await org.patch(version('B'));
  assert.deepEqual(await org.shown(), [view('A', 0), view('B', 1)]);
  const [plain, waiting] = await stamps();
  assert.ok(plain[0] > published[0], 'a new version');
  assert.ok(plain[1] > published[1], 'a new time');
  assert.deepEqual(waiting, [plain[0] + 1, plain[1]]);
  const tags = (await org.rows()).map((row) => row['@odata.etag']);
  assert.deepEqual(tags, [`W/"${plain[0]}"`, `W/"${waiting[0]}"`]);

  await org.publish();
  assert.deepEqual(await org.shown(), [view('B', 0), view('B', 0)]);
  const [after, afterToo] = await stamps();
  assert.deepEqual(after, afterToo);
  assert.ok(after[0] > waiting[0], 'one more version');
  assert.equal(after[1], plain[1], 'the time of the change');
});

test('savedQuery and SOAP Retrieve take the published view until the publish', async (t) => {
  const org = await withView(t);
  for (const letter of ['A', 'B']) await org.call('POST', 'xx_boxes', { xx_name: `${letter} row` });
  const found = async () => (await org.read(`xx_boxes?savedQuery=${VIEW}`)).value.map((row) => row.xx_name);
  const retrieved = async () => {
    const answer = await org.soap('Retrieve', {
      Target: `<b:value i:type="a:EntityReference"><a:Id>${VIEW}</a:Id><a:LogicalName>savedquery</a:LogicalName></b:value>`,
      ColumnSet: '<b:value i:type="a:ColumnSet"><a:AllColumns>true</a:AllColumns><a:Columns /></b:value>',
    });
    const { versionnumber } = await org.read(ROUTE);
    assert.ok(answer.includes(`>${versionnumber}<`), 'the version of the plain read');
    return ['View A', 'View B'].filter((name) => answer.includes(`>${name}<`));
  };
  await org.patch(version('B'));
  assert.deepEqual([await found(), await retrieved()], [['A row'], ['View A']]);
  await org.publish();
  assert.deepEqual([await found(), await retrieved()], [['B row'], ['View B']]);
});

test('a change of the state counts at once and leaves nothing to publish', async (t) => {
  const org = await withView(t);
  await org.patch({ statecode: 1, statuscode: 2 });
  assert.deepEqual(await org.shown(), [view('A', 0, 1, 2), view('A', 0, 1, 2)]);
  const [plain, unpublished] = await org.rows();
  assert.equal(plain.versionnumber, unpublished.versionnumber);
  await org.publish();
  assert.equal((await org.read(ROUTE)).versionnumber, plain.versionnumber, 'a publish changes nothing');
});

test('the published values sent again wait for a publish too, and a DELETE takes the change with the view', async (t) => {
  const org = await withView(t);
  await org.patch(version('B'));
  await org.patch(version('A'));
  assert.deepEqual(await org.shown(), [view('A', 0), view('A', 1)]);
  await org.publish();
  assert.deepEqual(await org.shown(), [view('A', 0), view('A', 0)]);

  await org.patch(version('B'));
  await org.call('DELETE', ROUTE);
  for (const route of [ROUTE, `${ROUTE}/${UNPUBLISHED}()`])
    assert.deepEqual((await org.call('GET', route, undefined, 404)).error, ABSENT);
});

test('a new view and a new form are published from the start', async (t) => {
  const org = await withView(t);
  const fresh = { savedqueryid: OTHER, returnedtypecode: 'xx_box', querytype: 0, layoutxml: LAYOUT, ...version('N') };
  await org.call('POST', 'savedqueries', fresh, 204, IN_CONTOSO);
  await org.call('POST', 'systemforms', formOf(FORM, 'New form'), 204, IN_CONTOSO);
  for (const [set, column, key] of [
    ['savedqueries', 'savedqueryid', OTHER],
    ['systemforms', 'formid', FORM],
  ]) {
    const plain = await org.read(`${set}(${key})?$select=name,componentstate,versionnumber`);
    const unpublished = await org.read(`${set}(${key})/${UNPUBLISHED}()?$select=name,componentstate,versionnumber`);
    assert.deepEqual([plain.componentstate, unpublished.componentstate], [0, 0]);
    assert.equal(plain.versionnumber, unpublished.versionnumber);
    for (const filter of [`${column} eq ${key}`, `name eq '${plain.name}'`])
      assert.equal((await org.read(`${set}?$select=name&$filter=${filter}`)).value.length, 1);
  }
  const customizations = (await org.exported()).files['customizations.xml'].toString('utf8').toLowerCase();
  assert.ok(customizations.includes(OTHER) && customizations.includes(FORM));
});

test('CopySystemForm makes a new form, published at once, and refuses the id of a form that exists', async (t) => {
  const org = await withView(t);
  await org.call('POST', 'systemforms', formOf(FORM, 'A'));
  await org.call('POST', 'systemforms', formOf(OTHER, 'B'));
  const copy = (Target, status = 200) =>
    org.call('POST', `systemforms(${FORM})/Microsoft.Dynamics.CRM.CopySystemForm`, Target ? { Target } : {}, status);
  const type = { '@odata.type': 'Microsoft.Dynamics.CRM.systemform' };
  const { formxml } = await org.read(`systemforms(${FORM})`);
  const other = () => org.read(`systemforms(${OTHER})`);
  const before = await other();

  const refused = await copy({ ...type, formid: OTHER }, 412);
  assert.deepEqual(refused.error, {
    code: '0x80040237',
    message: 'A record with matching key values already exists.',
  });
  for (const target of [
    undefined,
    { ...type, '@odata.id': `${org.sim.dataverse.url}/api/data/v9.2/systemforms(${OTHER})` },
  ]) {
    const created = await copy(target);
    assert.ok(![FORM, OTHER].includes(created.formid));
    assert.deepEqual([created.name, created.formxml, created.componentstate], ['A1', formxml, 0]);
  }
  const named = await copy({ ...type, formid: COPY, name: 'Copy' });
  assert.deepEqual([named.formid, named.name, named.formxml], [COPY, 'Copy', formxml]);
  const plain = await org.read(`systemforms(${COPY})`);
  const unpublished = await org.read(`systemforms(${COPY})/${UNPUBLISHED}()`);
  assert.deepEqual([plain.name, plain.componentstate, unpublished.componentstate], ['Copy', 0, 0]);

  const source = `<b:value i:type="c:guid" xmlns:c="http://schemas.microsoft.com/2003/10/Serialization/">${FORM}</b:value>`;
  const entity = (formid) =>
    `<b:value i:type="a:Entity"><a:Attributes><a:KeyValuePairOfstringanyType><b:key>name</b:key><b:value i:type="x:string" xmlns:x="http://www.w3.org/2001/XMLSchema">SOAP copy</b:value></a:KeyValuePairOfstringanyType></a:Attributes><a:EntityState i:nil="true"/><a:FormattedValues/><a:Id>${formid}</a:Id><a:LogicalName>systemform</a:LogicalName><a:RelatedEntities/></b:value>`;
  const fault = await org.soap('CopySystemForm', { SourceId: source, Target: entity(OTHER) }, 500);
  assert.ok(fault.includes(`>${0x80040237 - 2 ** 32}<`), fault);
  const answer = await org.soap('CopySystemForm', { SourceId: source, Target: entity(id('15')) });
  assert.ok(answer.includes(id('15')));
  assert.equal((await org.read(`systemforms(${id('15')})`)).name, 'SOAP copy');
  assert.deepEqual(await other(), before, 'the other form is as it was');
});
