// @test-kind contract: standard elastic tables keep their query limits when a data pack supplies its own mapping.
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { contractModuleFixture } from './contract-module-fixture.mjs';

const flowrun = { entitySet: 'flowruns', idColumn: 'flowrunid', nameColumn: 'name' };
const fixture = (t, mappings, tables) =>
  contractModuleFixture(t, { mappings, tables, extension: { name: 'elastic-queries', install() {} } });

test('an elastic table with a partial mapping paginates and refuses collection joins', async (t) => {
  const { request, json, store } = await fixture(
    t,
    { flowrun },
    {
      flowrun: Array.from({ length: 501 }, (_, i) => ({ flowrunid: randomUUID(), name: String(i) })),
    },
  );
  const definition = await json(
    await request('GET', "/EntityDefinitions(LogicalName='flowrun')?$select=TableType"),
    200,
  );
  assert.equal(definition.TableType, 'Elastic');
  const page = await json(
    await request('GET', '/flowruns?$select=name', null, { Prefer: 'odata.maxpagesize=900' }),
    200,
  );
  assert.equal(page.value.length, 500);
  const next = new URL(page['@odata.nextLink']);
  const tail = await json(await request('GET', '/flowruns' + next.search), 200);
  assert.equal(tail.value.length, 1);
  assert.equal(new Set([...page.value, ...tail.value].map((row) => row.flowrunid)).size, 501);
  assert.equal(
    store.relationshipsFor(store.resolveMapping('flowrun'), { dataverse: {} }).owninguser.entity,
    'systemuser',
  );
  const linked =
    '<fetch><entity name="flowrun"><attribute name="name"/><link-entity name="systemuser" from="systemuserid" to="owninguser"/></entity></fetch>';
  for (const query of ['$expand=owninguser($select=fullname)', 'fetchXml=' + encodeURIComponent(linked)]) {
    const { error } = await json(await request('GET', '/flowruns?' + query), 400);
    assert.equal(error.code, '0x80048d0b');
    assert.equal(error.message, 'Link entities are not supported');
  }
});

test('the explicit table type of a mapping takes precedence', async (t) => {
  const { request, json } = await fixture(t, { flowrun: { ...flowrun, tableType: 'Standard' } }, { flowrun: [] });
  await json(await request('GET', '/flowruns?$orderby=createdon desc,name'), 200);
  const definition = await json(
    await request('GET', "/EntityDefinitions(LogicalName='flowrun')?$select=TableType"),
    200,
  );
  assert.equal(definition.TableType, 'Standard');
});

test('a preset replacing an active mapping inherits the partition key and keeps its declared navigations', async (t) => {
  const { store } = await fixture(t);
  const own = { entity: 'team', from: 'x_team', to: 'teamid', many: false };
  const mapped = { ...flowrun, alternateKeys: [], relationships: { x_team: own } };
  await store.applyPreset('minimal', {
    generatedPresets: { minimal: { mappings: { flowrun: mapped } } },
    returnSnapshot: false,
  });
  const mapping = store.resolveMapping('flowrun');
  assert.equal(mapping.tableType, 'Elastic');
  assert.deepEqual(mapping.alternateKeys[0].attributes, ['flowrunid', 'partitionid']);
  const relationships = store.relationshipsFor(mapping, { dataverse: {} });
  assert.equal(relationships.owninguser.entity, 'systemuser');
  assert.deepEqual(relationships.x_team, own);
  assert.deepEqual(mapping.relationships, { x_team: own });
});

// @test-kind observation: hosted Dataverse GET flowruns ordered by modifiedon desc,flowrunid on 2026-12-27 returned this refusal.
test('a composite order on an elastic table reports the missing index even on an empty page', async (t) => {
  const { request, json } = await fixture(t);
  const { error } = await json(
    await request('GET', '/flowruns?$select=flowrunid&$orderby=modifiedon desc,flowrunid'),
    400,
  );
  assert.equal(error.code, '0x80048d0b');
  assert.equal(
    error.message,
    'The order by query does not have a corresponding composite index that it can be served from.',
  );
});

// @test-kind compatibility: Microsoft Learn, create-edit-elastic-tables, unsupported composite indexes and lookup orders.
// The same refusal for lookup and FetchXML orders is a local model. Only the composite OData answer was recorded.
test('elastic query ordering checks the user columns of OData and FetchXML only', async (t) => {
  const { request, json } = await fixture(t, { flowrun }, { flowrun: [] });
  const xml = (orders) =>
    'fetchXml=' +
    encodeURIComponent(`<fetch><entity name="flowrun"><attribute name="name"/>${orders}</entity></fetch>`);
  for (const option of [
    '$orderby=createdon desc,name',
    '$orderby=_owninguser_value',
    xml('<order attribute="modifiedon"/><order attribute="flowrunid"/>'),
    xml('<order attribute="owninguser"/>'),
    'fetchXml=' +
      encodeURIComponent(
        '<fetch aggregate="true"><entity name="flowrun"><attribute name="owninguser" alias="groupowner" groupby="true"/><order alias="groupowner"/></entity></fetch>',
      ),
    xml('<order attribute="name"/>') + '&$orderby=createdon',
  ]) {
    const { error } = await json(await request('GET', '/flowruns?' + option), 400);
    assert.equal(error.code, '0x80048d0b', option);
  }
  await json(await request('GET', '/flowruns?$orderby=createdon desc'), 200);
  await json(await request('GET', '/flowruns?' + xml('<order attribute="name"/>')), 200);
  await json(await request('GET', '/accounts?$orderby=createdon desc,name'), 200);
});
