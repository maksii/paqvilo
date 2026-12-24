// @test-kind unproven: the recording has GET by id, RetrieveUnpublished and the publish only; the other ways to a changed row follow them here
import assert from 'node:assert/strict';
import test from 'node:test';
import { createSelfSignedCertificate } from '../lib/dataverse-tls.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { APPS, startSecuredOrganization } from './support/secured-reads.mjs';
import { IN_CONTOSO, TABLE, id, organization, withSiteMap, withSolution } from './support/solution-organization.mjs';
import { readTdsReply, tdsLogin, tdsQuery } from './support/tds-client.mjs';

const [APP, VIEW, FORM, OTHER] = [id('10'), id('11'), id('12'), id('13')];
const KINDS = [
  ['appmodule', `appmodules(${APP})`, APP],
  ['savedquery', `savedqueries(${VIEW})`, VIEW],
  ['systemform', `systemforms(${FORM})`, FORM],
];
const UNPUBLISHED = 'Microsoft.Dynamics.CRM.RetrieveUnpublished';
const FETCH = '<fetch><entity name="xx_box"><attribute name="xx_name" /></entity></fetch>';
const LAYOUT =
  '<grid name="resultset"><row name="result" id="xx_boxid"><cell name="xx_name" width="100" /></row></grid>';
const viewBody = (savedqueryid, name, returnedtypecode = 'xx_box') => ({
  ...{ savedqueryid, name, returnedtypecode, querytype: 0, layoutxml: LAYOUT },
  fetchxml: FETCH.replace('xx_box', returnedtypecode),
});

/** An organization with a published app, view and form in its Solution, each named "Old". */
async function published(t) {
  const org = await withSolution(t, []);
  const { call } = org;
  await call('POST', 'EntityDefinitions', TABLE);
  await call('POST', 'savedqueries', viewBody(VIEW, 'Old'), 204, IN_CONTOSO);
  const form = { formid: FORM, name: 'Old', objecttypecode: 'xx_box', type: 2, formxml: '<form><tabs /></form>' };
  await call('POST', 'systemforms', form, 204, IN_CONTOSO);
  const app = { appmoduleid: APP, name: 'Old', uniquename: 'xx_boxes', clienttype: 4 };
  await call('POST', 'appmodules', app, 204, IN_CONTOSO);
  await withSiteMap(org, APP);
  await call('POST', 'PublishAllXml', {});
  return org;
}
const pendingOf = (org) => org.sim.store.state.dataverse.unpublishedComponents ?? {};

// @test-kind contract: the administration of the simulator edits the published row, which is what its pages show
test('an edit in the administration shows at once and replaces only the waiting changes of its columns', async (t) => {
  const org = await published(t);
  const edit = async (method, table, key, body) => {
    const answer = await fetch(`${org.sim.url}/_sim/api/records/${table}/${key}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-sim-csrf': org.sim.csrf },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    assert.ok(answer.ok, `${method} ${table}: ${answer.status} ${await answer.text()}`);
  };
  for (const [table, route, key] of KINDS) {
    const read = async (suffix = '') => {
      const row = await org.call('GET', `${route}${suffix}?$select=name,description`, undefined, 200);
      return [row.name, row.description];
    };
    const both = async () => [await read(), await read(`/${UNPUBLISHED}()`)];
    await edit('PATCH', table, key, { description: 'First' });
    assert.deepEqual(
      await both(),
      [Array(2), Array(2)].map(() => ['Old', 'First']),
      table,
    );
    assert.deepEqual(pendingOf(org), {}, 'an edit leaves nothing to publish');

    await org.call('PATCH', route, { name: 'Waiting', description: 'Waiting' });
    await edit('PATCH', table, key, { name: 'Edited' });
    assert.deepEqual(await both(), [
      ['Edited', 'First'],
      ['Edited', 'Waiting'],
    ]);
    await org.call('POST', 'PublishAllXml', {});
    assert.deepEqual(await both(), [
      ['Edited', 'Waiting'],
      ['Edited', 'Waiting'],
    ]);

    await org.call('PATCH', route, { name: 'Waiting' });
    await edit('DELETE', table, key);
    assert.deepEqual(pendingOf(org), {}, 'a deleted row leaves nothing to publish');
  }
});

/** An organization whose System Customizer may not read the description of a view, and its two published views. */
async function securedViews(t) {
  const tls = createSelfSignedCertificate();
  const org = await startSecuredOrganization({ envPrefix: `PAQVILO_UNPUBLISHED_${process.pid}`, apps: APPS, tls });
  ownedFixture(t).add(() => org.close());
  const ok = async (who, method, route, body) => {
    const answer = await org.call(who, method, route, body);
    assert.ok(answer.status < 300, `${method} ${route}: ${answer.status} ${answer.text}`);
    return answer.body;
  };
  for (const [key, name] of [
    [VIEW, 'B'],
    [OTHER, 'C'],
  ])
    await ok('admin', 'POST', 'savedqueries', { ...viewBody(key, name, 'account'), description: `Text ${name}` });
  await ok('admin', 'POST', 'PublishAllXml', {});
  return { ...org, ok, tls };
}
const MINE = `(savedqueryid eq ${VIEW} or savedqueryid eq ${OTHER})`;

test('an order and a FetchXML order read the published value of a changed row', async (t) => {
  const org = await securedViews(t);
  await org.ok('admin', 'PATCH', `savedqueries(${VIEW})`, { name: 'Z' });
  const names = async (route) => (await org.ok('admin', 'GET', route)).value.map((row) => row.name);
  const ordered = `$select=name&$filter=${MINE}&$orderby=name desc`;
  assert.deepEqual(await names(`savedqueries?${ordered}`), ['C', 'B']);
  assert.deepEqual(await names(`savedqueries/${UNPUBLISHED}Multiple()?${ordered}`), ['Z', 'C']);
  const values = `<value>${VIEW}</value><value>${OTHER}</value>`;
  const fetch = `<fetch><entity name="savedquery"><attribute name="name" /><order attribute="name" descending="true" /><filter><condition attribute="savedqueryid" operator="in">${values}</condition></filter></entity></fetch>`;
  assert.deepEqual(await names(`savedqueries?fetchXml=${encodeURIComponent(fetch)}`), ['C', 'B']);
});

// @test-kind observation: a SELECT from savedquery before and after the publish, as recorded 2026-12-24, two runs with the same answers
test('SQL reads the published value of a changed row until the publish', async (t) => {
  const org = await securedViews(t);
  await org.ok('admin', 'PATCH', `savedqueries(${VIEW})`, { name: 'Z' });
  const { client } = await tdsLogin(org.transport.tdsPort, org.tokens.admin, org.tls.cert);
  try {
    const sql = async (where) => {
      const query = `SELECT name, componentstate FROM savedquery WHERE savedqueryid IN ('${VIEW}', '${OTHER}')${where} ORDER BY name DESC`;
      return readTdsReply(await tdsQuery(client, query))[0].rows;
    };
    const published = [
      ['C', 0],
      ['B', 0],
    ];
    assert.deepEqual([await sql(''), await sql(" AND name = 'Z'")], [published, []]);
    await org.ok('admin', 'POST', 'PublishAllXml', {});
    assert.deepEqual(await sql(" AND name = 'Z'"), [['Z', 0]]);
  } finally {
    client.close();
  }
});

// @test-kind security: a waiting value of a secured column is as hidden as the stored one
test('a caller who may not read a column does not get its waiting value', async (t) => {
  const org = await securedViews(t);
  const { fields } = org.store.state.mappings.savedquery;
  fields.description = { ...fields.description, columnMetadata: { isSecured: true } };
  await org.ok('admin', 'PATCH', `savedqueries(${VIEW})`, { description: 'Hidden' });
  const one = `savedqueries(${VIEW})/${UNPUBLISHED}()?$select=name,description`;
  assert.equal((await org.ok('admin', 'GET', one)).description, 'Hidden');

  const answers = [
    await org.call('customizer', 'GET', one),
    await org.call('customizer', 'GET', `savedqueries(${VIEW})?$select=name,description`),
    await org.call('customizer', 'PATCH', `savedqueries(${VIEW})`, { name: 'New' }),
    await org.call('customizer', 'GET', `savedqueries/${UNPUBLISHED}Multiple()?$filter=${MINE}`),
  ];
  for (const { status, text, body } of answers) {
    assert.equal(status, 200, text);
    assert.ok(!text.includes('Hidden') && !text.includes('Text '), text);
    assert.equal((body.value?.[0] ?? body).description ?? null, null, text); // the message leaves empty columns out
  }
  const filter = (value) => `savedqueries/${UNPUBLISHED}Multiple()?$filter=${MINE} and description eq '${value}'`;
  const found = async (value) => (await org.ok('customizer', 'GET', filter(value))).value;
  assert.deepEqual([await found('Hidden'), await found('Text B')], [[], []]);
  assert.equal((await org.ok('admin', 'GET', filter('Hidden'))).value.length, 1);
});

test('uninstalling the Solution of a changed view, form and app leaves none of their changes', async (t) => {
  const author = await published(t);
  const { ExportSolutionFile: CustomizationFile } = await author.call(
    ...['POST', 'ExportSolution', { SolutionName: 'Contoso', Managed: true }, 200],
  );
  const org = await organization(t);
  await org.call('POST', 'EntityDefinitions', TABLE);
  const install = (digits) => {
    const options = { PublishWorkflows: false, OverwriteUnmanagedCustomizations: false, ImportJobId: id(digits) };
    return org.call('POST', 'ImportSolution', { CustomizationFile, ...options });
  };
  await install('20');
  for (const [, route] of KINDS) await org.call('PATCH', route, { name: 'New' });
  assert.equal(Object.keys(pendingOf(org)).length, 3);
  const solutions = await org.call(
    ...['GET', "solutions?$select=solutionid&$filter=uniquename eq 'Contoso'", undefined, 200],
  );
  await org.call('DELETE', `solutions(${solutions.value[0].solutionid})`);
  for (const [, route] of KINDS) await org.call('GET', route, undefined, 404);
  assert.deepEqual(pendingOf(org), {});

  await org.call('POST', 'PublishAllXml', {});
  await install('21');
  for (const [, route] of KINDS) {
    const { name } = await org.call('GET', `${route}/${UNPUBLISHED}()?$select=name`, undefined, 200);
    assert.equal(name, 'Old');
  }
});
