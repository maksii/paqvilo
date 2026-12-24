// @test-kind contract: Learn "Changes aren't effective after solution import": without Overwrite Customizations an unmanaged change stays over the new value of a managed Solution, with it the new value is effective. Recorded only for a plug-in step whose managed ZIP was imported again (2026-12-23)
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { IN_CONTOSO, SOLUTION, id, organization, withSolution } from './support/solution-organization.mjs';

const [VIEW, SCRIPT, FLOW, VARIABLE, VALUE] = ['30', '31', '32', '33', '34'].map(id);
const base64 = (text) => Buffer.from(text).toString('base64');
const PARTS = {
  view: [`savedqueries(${VIEW})`, (text) => ({ description: text })],
  script: [`webresourceset(${SCRIPT})`, (text) => ({ content: base64(text) })],
  flow: [`workflows(${FLOW})`, (text) => ({ description: text })],
  variable: ['environmentvariabledefinitions', (text) => ({ defaultvalue: text })],
  value: ['environmentvariablevalues', (text) => ({ value: text })],
};
const NAMES = Object.keys(PARTS);

/** The address of a part: a new definition gets an id of the organization. */
async function routeOf({ call }, name) {
  const [route] = PARTS[name];
  if (route.includes('(')) return route;
  const { value } = await call('GET', route, undefined, 200);
  return `${route}(${value[0][`${route.slice(0, -1)}id`]})`;
}
async function change(org, text, names = NAMES) {
  for (const name of names) await org.call('PATCH', await routeOf(org, name), PARTS[name][1](text));
}
const publish = ({ call }) => call('POST', 'PublishAllXml', {});
/** What each part says; null for one that is not there. */
async function textsOf({ call, sim }) {
  const rows = (table) => sim.store.tableRows(table);
  const script = rows('webresource').some((row) => row.webresourceid === SCRIPT)
    ? Buffer.from((await call('GET', `webresourceset(${SCRIPT})`, undefined, 200)).content, 'base64').toString()
    : null;
  return {
    view: rows('savedquery').find((row) => row.savedqueryid === VIEW)?.description ?? null,
    script,
    flow: rows('workflow').find((row) => row.workflowid === FLOW)?.description ?? null,
    variable: rows('environmentvariabledefinition')[0]?.defaultvalue ?? null,
    value: rows('environmentvariablevalue')[0]?.value ?? null,
  };
}
const all = (text) => Object.fromEntries(NAMES.map((name) => [name, text]));

/** The ZIPs of Contoso with the texts `first` and, as version 2, `second`; `Managed` as asked. */
async function zips(t, versions = [true, true]) {
  const org = await withSolution(t);
  const add = (route, body) => org.call('POST', route, body, 204, IN_CONTOSO);
  await add('savedqueries', {
    ...{ savedqueryid: VIEW, name: 'Accounts', returnedtypecode: 'account', querytype: 0, description: 'first' },
    fetchxml: '<fetch><entity name="account"><attribute name="name" /></entity></fetch>',
    layoutxml: '<grid name="resultset"><row name="result" /></grid>',
  });
  await add('webresourceset', {
    ...{ webresourceid: SCRIPT, name: 'xx_/run.js', webresourcetype: 3, content: base64('first') },
  });
  await add('workflows', {
    ...{ workflowid: FLOW, name: 'Flow', category: 5, type: 1, primaryentity: 'none', description: 'first' },
    clientdata: JSON.stringify({ properties: { definition: { triggers: {}, actions: {} } } }),
  });
  await add('environmentvariabledefinitions', {
    ...{ environmentvariabledefinitionid: VARIABLE, schemaname: 'xx_Limit', type: 100000000, defaultvalue: 'first' },
  });
  await add('environmentvariablevalues', {
    ...{ environmentvariablevalueid: VALUE, value: 'first' },
    'EnvironmentVariableDefinitionId@odata.bind': `/environmentvariabledefinitions(${VARIABLE})`,
  });
  const files = [];
  for (const [index, Managed] of versions.entries()) {
    if (index) {
      await change(org, 'second');
      await publish(org);
      await org.call('PATCH', `solutions(${SOLUTION})`, { version: '2.0.0.0' });
    }
    const answer = await org.call('POST', 'ExportSolution', { SolutionName: 'Contoso', Managed }, 200);
    files.push(answer.ExportSolutionFile);
  }
  return files;
}
const importing = (CustomizationFile, OverwriteUnmanagedCustomizations = false) => ({
  ...{ CustomizationFile, OverwriteUnmanagedCustomizations, PublishWorkflows: false, ImportJobId: randomUUID() },
});
const importZip = ({ call }, ...options) => call('POST', 'ImportSolution', importing(...options));

test('an update of a managed Solution leaves what was changed since, unless it overwrites', async (t) => {
  const [first, second] = await zips(t);
  const org = await organization(t);
  await importZip(org, first);
  assert.deepEqual(await textsOf(org), all('first'));
  await change(org, 'mine');
  await publish(org);
  await importZip(org, second);
  assert.deepEqual(await textsOf(org), all('mine'));
  await importZip(org, second);
  assert.deepEqual(await textsOf(org), all('mine'), 'the change stays over every update');
  await importZip(org, second, true);
  assert.deepEqual(await textsOf(org), all('second'));
  await importZip(org, first);
  assert.deepEqual(await textsOf(org), all('first'), 'nothing is on top any more');
});

test('an update replaces what nobody changed, and keeps a change that waits for its publish', async (t) => {
  const [first, second] = await zips(t);
  const org = await organization(t);
  await importZip(org, first);
  await change(org, 'mine', ['view', 'value']); // the change of the view is not published
  await org.call('PATCH', `workflows(${FLOW})`, { statecode: 1, statuscode: 2 }); // on or off is no definition
  await importZip(org, second);
  assert.deepEqual(await textsOf(org), { ...all('second'), view: 'first', value: 'mine' });
  await publish(org);
  assert.equal((await textsOf(org)).view, 'mine');
});
