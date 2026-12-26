// @test-kind observation: the reads and the publish of a new app as recorded 2026-12-24, two runs with the same answers
import assert from 'node:assert/strict';
import test from 'node:test';
import { id, organization, withSiteMap } from './support/solution-organization.mjs';

const ID = id('1');
const APP = { name: 'Contoso app', uniquename: 'xx_app', webresourceid: '7a000000-0000-4000-8000-000000000001' };
const NAMED = `$select=name,componentstate,publishedon&$filter=appmoduleid eq ${ID}`;
const FETCH = `<fetch><entity name="appmodule"><attribute name="name" /><attribute name="componentstate" /><attribute name="publishedon" /><filter><condition attribute="appmoduleid" operator="eq" value="${ID}" /></filter></entity></fetch>`;
const UNPUBLISHED = 'Microsoft.Dynamics.CRM.RetrieveUnpublished';
const PUBLISH = {
  ParameterXml: `<importexportxml><appmodules><appmodule>${ID}</appmodule></appmodules></importexportxml>`,
};

async function withApp(t) {
  const org = await organization(t);
  await org.call('POST', 'appmodules', { ...APP, appmoduleid: ID });
  const get = (path, status = 200) => org.call('GET', path, undefined, status);
  // What a read shows of the app: its state and whether it says when it was published ("missing": no such property).
  const shown = (row) => [row.componentstate, 'publishedon' in row ? typeof row.publishedon : 'missing'];
  const rows = async (path) => (await get(path)).value.map(shown);
  const plain = async () => [
    await rows(`appmodules?${NAMED}`),
    await rows(`appmodules?fetchXml=${encodeURIComponent(FETCH)}`),
  ];
  const unpublished = async () => [
    shown(await get(`appmodules(${ID})/${UNPUBLISHED}()?$select=name,componentstate,publishedon`)),
    ...(await rows(`appmodules/${UNPUBLISHED}Multiple()?${NAMED}`)),
  ];
  return { ...org, get, plain, unpublished };
}

test('a new app is in no plain read until it is published, and RetrieveUnpublished shows it', async (t) => {
  const app = await withApp(t);
  const isHidden = async () => {
    const { error } = await app.get(`appmodules(${ID})`, 404);
    assert.deepEqual(error, { code: '0x80040217', message: `Entity 'appmodule' With Id = ${ID} Does Not Exist` });
    assert.deepEqual(await app.plain(), [[], []]);
    assert.deepEqual(await app.unpublished(), Array(2).fill([1, 'missing']));
  };
  await isHidden();
  const refusal = await app.call('POST', 'PublishXml', PUBLISH, 400);
  assert.deepEqual(refusal.error, {
    code: '0x80050114',
    message: 'We can’t publish the app because it has validation errors.',
  });
  await isHidden();

  await withSiteMap(app, ID);
  await app.call('POST', 'PublishXml', PUBLISH);
  assert.equal((await app.get(`appmodules(${ID})`)).componentstate, 0);
  assert.deepEqual(await app.plain(), Array(2).fill([[0, 'string']]));
  assert.deepEqual(await app.unpublished(), Array(2).fill([0, 'string']));
});

// @test-kind unproven: the writes of an app that is not published and PublishAllXml of one without a site map are not recorded
test('an app that is not published takes writes, which answer with it, and PublishAllXml publishes it', async (t) => {
  const app = await withApp(t);
  const representation = { Prefer: 'return=representation' };
  const written = await app.call('PATCH', `appmodules(${ID})`, { name: 'Renamed' }, 200, representation);
  assert.equal(written.name, 'Renamed');
  assert.deepEqual(await app.plain(), [[], []]);
  await app.call('POST', 'PublishAllXml', {});
  assert.equal((await app.get(`appmodules(${ID})`)).name, 'Renamed');
});
