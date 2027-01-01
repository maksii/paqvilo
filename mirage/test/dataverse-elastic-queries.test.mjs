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

test('an elastic collection caps groups, counts and applied page sizes at 500', async (t) => {
  const view = randomUUID();
  const { request, json } = await fixture(
    t,
    { flowrun },
    {
      flowrun: Array.from({ length: 501 }, (_, i) => ({ flowrunid: randomUUID(), name: 'Group ' + i })),
      savedquery: [
        {
          savedqueryid: view,
          returnedtypecode: 'flowrun',
          fetchxml:
            '<fetch count="25" page="3" returntotalrecordcount="false"><entity name="flowrun"><attribute name="name"/></entity></fetch>',
        },
      ],
    },
  );
  const headers = { Prefer: 'odata.maxpagesize=900' };
  const fetchXml = '<fetch count="900"><entity name="flowrun"><attribute name="name"/></entity></fetch>';
  for (const query of [
    '$apply=groupby((name))&$count=true',
    '$apply=groupby((name))&$count=true&$top=501',
    '$select=name&$count=true',
    `savedQuery=${view}&$count=true`,
    'fetchXml=' + encodeURIComponent(fetchXml),
  ]) {
    const response = await request('GET', '/flowruns?' + query, null, headers);
    const page = await json(response, 200);
    assert.equal(page.value.length, 500, query);
    assert.equal(response.headers.get('Preference-Applied'), 'odata.maxpagesize=500');
    if (query.startsWith('fetchXml')) continue;
    assert.equal(page['@odata.count'], 500);
    const next = new URL(page['@odata.nextLink']);
    const tail = await json(await request('GET', '/flowruns' + next.search, null, headers), 200);
    assert.equal(tail.value.length, 1);
    assert.equal(new Set([...page.value, ...tail.value].map((row) => row.name)).size, 501);
  }
});

test('a partial custom elastic mapping has its system fields and addresses each partition of one key', async (t) => {
  const x_part = {
    tableType: 'Elastic',
    entitySet: 'x_parts',
    idColumn: 'x_partid',
    nameColumn: 'name',
    fields: { name: { dataverseType: 'nvarchar' } },
  };
  const id = randomUUID();
  const rows = ['West', 'west'].map((partitionid, i) => ({ x_partid: id, partitionid, name: 'row' + i }));
  const { request, json } = await fixture(t, { x_part }, { x_part: rows });
  const page = await json(await request('GET', '/x_parts?$select=name,partitionid,ttlinseconds'), 200);
  assert.deepEqual(
    page.value.map(({ partitionid }) => partitionid),
    ['West', 'west'],
  );
  for (const { partitionid, name } of rows) {
    const key = `x_partid=${id},partitionid='${partitionid}'`;
    const item = await json(await request('GET', `/x_parts(${key})?$select=name,partitionid`), 200);
    assert.equal(item.partitionid, partitionid);
    assert.equal(item.name, name);
  }
});

test('elastic offset pages keep the original size across next links for several partitions of a single key', async (t) => {
  const view = randomUUID();
  const id = randomUUID();
  const rows = ['East', 'east', 'West', 'west', 'South', 'south', 'North'].map((partitionid, i) => ({
    flowrunid: id,
    name: 'row' + i,
    partitionid,
  }));
  const { request, json } = await fixture(
    t,
    { flowrun },
    {
      flowrun: rows,
      savedquery: [
        {
          savedqueryid: view,
          returnedtypecode: 'flowrun',
          fetchxml: '<fetch><entity name="flowrun"><attribute name="name"/><order attribute="name"/></entity></fetch>',
        },
      ],
    },
  );
  for (const query of [
    '$select=name,partitionid',
    '$orderby=name&$select=name,partitionid',
    '$orderby=name&$select=name,partitionid&$top=5',
    '$apply=groupby((name))',
    '$apply=groupby((name))&$top=5',
    'sql=' + encodeURIComponent('SELECT name FROM flowrun ORDER BY name'),
    `savedQuery=${view}`,
    `savedQuery=${view}&$top=5`,
  ]) {
    for (const laterSize of [undefined, 2, 4]) {
      const names = [];
      let path = '/flowruns?' + query;
      while (path) {
        const size = names.length ? laterSize : 3;
        const headers = size ? { Prefer: 'odata.maxpagesize=' + size } : {};
        const response = await request('GET', path, null, headers);
        const page = await json(response, 200);
        if (size) assert.equal(response.headers.get('Preference-Applied'), 'odata.maxpagesize=3', query);
        names.push(...page.value.map((row) => row.name));
        const next = page['@odata.nextLink'];
        if (next) assert.ok(names.length < rows.length && page.value.length > 0, query);
        path = next && '/flowruns' + new URL(next).search;
      }
      const expected = query.includes('$top=5') ? rows.slice(0, 5) : rows;
      assert.deepEqual(
        names,
        expected.map((row) => row.name),
        `${query} with later size ${laterSize}`,
      );
    }
  }
});

test('SQL page links survive annotation filtering and keep TOP as the page size', async (t) => {
  const { request, json } = await fixture(
    t,
    { flowrun },
    {
      flowrun: ['a', 'b', 'c'].map((name) => ({ flowrunid: randomUUID(), name })),
    },
  );
  const headers = {
    Prefer: 'odata.maxpagesize=3,odata.include-annotations="OData.Community.Display.V1.FormattedValue"',
  };
  const first = await json(
    await request(
      'GET',
      '/flowruns?sql=' + encodeURIComponent('SELECT TOP 2 name FROM flowrun ORDER BY name'),
      null,
      headers,
    ),
    200,
  );
  assert.deepEqual(
    first.value.map((row) => row.name),
    ['a', 'b'],
  );
  assert.equal(first['@Microsoft.Dynamics.CRM.fetchxmlpagingcookie'], undefined);
  assert.ok(first['@odata.nextLink']);
  const tail = await json(await request('GET', '/flowruns' + new URL(first['@odata.nextLink']).search), 200);
  assert.deepEqual(
    tail.value.map((row) => row.name),
    ['c'],
  );
  assert.equal(tail['@odata.nextLink'], undefined);
});

test('elastic saved and personal views link beyond the default page even without a preference', async (t) => {
  const view = randomUUID();
  const definition = {
    returnedtypecode: 'flowrun',
    fetchxml: '<fetch><entity name="flowrun"><attribute name="name"/><order attribute="name"/></entity></fetch>',
  };
  const { request, json } = await fixture(
    t,
    { flowrun },
    {
      flowrun: Array.from({ length: 501 }, (_, i) => ({ flowrunid: randomUUID(), name: 'Group ' + i })),
      savedquery: [{ savedqueryid: view, ...definition }],
      userquery: [{ userqueryid: view, ...definition }],
    },
  );
  const formatted = { Prefer: 'odata.include-annotations="OData.Community.Display.V1.FormattedValue"' };
  const moreOnly = { Prefer: 'odata.include-annotations="Microsoft.Dynamics.CRM.morerecords"' };
  const cookie = '@Microsoft.Dynamics.CRM.fetchxmlpagingcookie';
  const more = '@Microsoft.Dynamics.CRM.morerecords';
  const direct = await json(
    await request('GET', '/flowruns?fetchXml=' + encodeURIComponent(definition.fetchxml), null, formatted),
    200,
  );
  assert.equal(direct[cookie], undefined);
  assert.equal(direct[more], undefined);
  for (const kind of ['savedQuery', 'userQuery']) {
    const limited = await json(
      await request('GET', `/flowruns?${kind}=${view}&$top=7`, null, { Prefer: 'odata.maxpagesize=900' }),
      200,
    );
    assert.equal(limited.value.length, 7);
    assert.equal(limited['@odata.nextLink'], undefined);
    // Filtering public FetchXML annotations must not remove the view's internal continuation.
    for (const { suffix = '', headers, later = {}, expectMore } of [
      { headers: {} },
      { headers: { Prefer: 'odata.maxpagesize=900' } },
      { headers: formatted, suffix: '&$top=501', later: formatted },
      { headers: moreOnly, later: moreOnly, expectMore: true },
    ]) {
      const first = await json(await request('GET', `/flowruns?${kind}=${view}${suffix}`, null, headers), 200);
      assert.equal(first.value.length, 500);
      assert.equal(first[cookie], undefined);
      assert.equal(first[more], expectMore);
      assert.ok(first['@odata.nextLink'], kind);
      const next = new URL(first['@odata.nextLink']);
      const tail = await json(await request('GET', '/flowruns' + next.search, null, later), 200);
      assert.equal(tail.value.length, 1);
      assert.equal(tail['@odata.nextLink'], undefined);
      assert.equal(new Set([...first.value, ...tail.value].map((row) => row.name)).size, 501);
    }
  }
});
