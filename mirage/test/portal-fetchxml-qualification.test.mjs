// @test-kind contract: invented loopback fixtures exercise qualified portal FetchXML conditions and authored N:N joins
import assert from 'node:assert/strict';
import test from 'node:test';
import { executeBatch } from '../lib/dataverse-tds-sql-eval.mjs';
import { observedConfig } from '../lib/project-config.mjs';
import { simulatorFixture, sourceFixture } from './fixtures/source-site.mjs';
import { monitorPortal, monitorState } from './support/monitor-runtime.mjs';

const id = (n) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`;
const ownContact = id(1);
const foreignContact = id(2);
const noRoleContact = id(3);
const nativeClassic = {
  tablePermissionQueryPipeline: 'native-classic',
  evidence: 'Invented classic permission fixture',
};
const nullableText = {
  portalFetchTextInequality: 'include-explicit-null',
  evidence: 'Invented explicit-null text inequality fixture',
};

function readPage(queries, idColumn, labelColumn) {
  const cases = Object.entries(queries)
    .map(([variant, query]) => `{% when '${variant}' %}${query}`)
    .join('');
  const idOutput = `"{{ row.${idColumn} }}"`;
  const labelOutput = labelColumn ? `,"label":"{{ row['${labelColumn}'] }}"` : '';
  return (
    `{% fetchxml records %}{% case request.params.variant %}${cases}{% endcase %}{% endfetchxml %}` +
    `[{% for row in records.results.entities %}{"id":${idOutput}${labelOutput}}{% unless forloop.last %},{% endunless %}{% endfor %}]`
  );
}

async function startSite(t, { state, observed, source, extra, solution }) {
  const files = monitorPortal({
    name: 'Sample portal',
    source,
    fields: 'x_itemid,x_name,x_ownerid,x_count,x_othercount,x_flag,x_grade,x_notes,x_rate,x_cost,x_weight,x_total',
    extra,
  });
  files['Main.pagetemplate.yml'] += '\nadx_usewebsiteheaderandfooter: false';
  files['Main.webtemplate.yml'] += '\nadx_mimetype: application/json';
  files['webrole.yml'] += '\n- adx_webroleid: reader\n  adx_name: Reader';
  state.settings.permissionMode = 'enforce';
  state.tables.contact = [
    { contactid: ownContact, fullname: 'First reader', statecode: 0 },
    { contactid: foreignContact, fullname: 'Second reader', statecode: 0 },
    { contactid: noRoleContact, fullname: 'Guest', statecode: 0 },
  ];
  const sim = await simulatorFixture(t, {
    prefix: 'portal-fetchxml-qualification-',
    files,
    initial: state,
    port: 0,
    watch: false,
    observed,
    ...(solution ? { solutionRoots: [solution], solutionOrder: 'explicit' } : {}),
  });
  const signed = sim.signIn(ownContact, { roles: ['Reader'] });
  const request = (route, session = signed) =>
    fetch(sim.url + route, { headers: { cookie: session.cookieHeader, __RequestVerificationToken: sim.csrf } });
  return { sim, signed, request };
}

async function page(site, variant, session) {
  const response = await site.request('/?variant=' + variant, session);
  assert.equal(response.status, 200);
  return response.json();
}

function api(site, set, xml) {
  return site.request(`/_api/${set}?fetchXml=${encodeURIComponent(xml)}`);
}

const teamId = id(4);
const otherTeamId = id(5);
const teamFilter = '<filter><condition attribute="x_name" operator="eq" value="Sample team"/></filter>';
function teamQuery({
  edge = 'x_membership',
  from = 'contactid',
  projection = '',
  endpointFilter = teamFilter,
  edgeFilter = '',
  endpoint = true,
  rootFilter = '',
} = {}) {
  const target = endpoint
    ? `<link-entity name="x_team" from="x_teamid" to="x_teamid" alias="team">${projection}${endpointFilter}</link-entity>`
    : '<attribute name="x_teamid"/>';
  return (
    '<fetch><entity name="contact"><attribute name="contactid"/>' +
    `<link-entity name="${edge}" from="${from}" to="contactid" intersect="true" alias="membership">${target}${edgeFilter}</link-entity>` +
    `${rootFilter}</entity></fetch>`
  );
}

async function staffSite(t, observed, teamRead = false) {
  const queries = {
    self: teamQuery(),
    foreign: teamQuery({
      rootFilter: `<filter><condition attribute="contactid" operator="eq" value="${foreignContact}"/></filter>`,
    }),
    projection: teamQuery({ projection: '<attribute name="x_name"/>' }),
    filterMismatch: teamQuery({
      endpointFilter: teamFilter.replace('Sample team', 'Other team'),
      projection: '<attribute name="x_name"/>',
    }),
    unattributed: teamQuery({ endpoint: false }),
    invalid: teamQuery({ from: 'x_teamid' }),
    unrelated: teamQuery({ edge: 'x_unrelated', endpoint: false }),
  };
  const state = monitorState();
  state.mappings = {
    x_team: { entitySet: 'x_teams', idColumn: 'x_teamid', nameColumn: 'x_name' },
    x_unrelated: { entitySet: 'x_unrelateds', idColumn: 'x_unrelatedid' },
  };
  state.tables = {
    x_team: [
      { x_teamid: teamId, x_name: 'Sample team', x_ownerid: foreignContact },
      { x_teamid: otherTeamId, x_name: 'Other team' },
    ],
    x_membership: [
      { x_membershipid: id(6), contactid: ownContact, x_teamid: teamId, x_hidden: 'private' },
      { x_membershipid: id(7), contactid: foreignContact, x_teamid: teamId },
      { x_membershipid: id(8), contactid: foreignContact, x_teamid: otherTeamId },
      { x_membershipid: id(9), contactid: noRoleContact, x_teamid: teamId },
    ],
    x_unrelated: [{ x_unrelatedid: id(10), contactid: foreignContact, x_teamid: otherTeamId }],
  };
  state.permissions = [{ id: 'own', entity: 'contact', scope: 'self', operations: ['read'], roles: ['Reader'] }];
  if (teamRead)
    state.permissions.push({
      id: 'own-team',
      entity: 'x_team',
      scope: 'contact',
      field: 'x_ownerid',
      operations: ['read'],
      roles: ['Reader'],
    });
  const settings = [
    ['contact', 'contactid'],
    ['x_team', 'x_teamid,x_name'],
    ['x_membership', 'contactid,x_teamid'],
  ].flatMap(([table, fields]) => [
    { adx_name: `Webapi/${table}/enabled`, adx_value: 'true' },
    { adx_name: `Webapi/${table}/fields`, adx_value: fields },
  ]);
  const { sourceDir: solution } = await sourceFixture(t, {
    prefix: 'portal-fetchxml-relationship-',
    files: {
      'Other/Relationships.xml': `
        <EntityRelationships>
          <EntityRelationship Name="x_teams">
            <EntityRelationshipType>ManyToMany</EntityRelationshipType>
            <FirstEntityName>contact</FirstEntityName>
            <SecondEntityName>x_team</SecondEntityName>
            <IntersectEntityName>x_membership</IntersectEntityName>
            <Entity1IntersectAttribute>contactid</Entity1IntersectAttribute>
            <Entity2IntersectAttribute>x_teamid</Entity2IntersectAttribute>
          </EntityRelationship>
        </EntityRelationships>`,
    },
  });
  return startSite(t, {
    state,
    observed,
    solution,
    source: readPage(queries, 'contactid', 'team.x_name'),
    extra: { 'sitesetting.yml': JSON.stringify(settings) },
  });
}

test('classic authored Liquid can traverse the mapped N:N edge for its authorized root', async (t) => {
  const site = await staffSite(t, nativeClassic);
  assert.equal(site.sim.store.resolveMapping('contact').relationships.x_teams.schemaName, 'x_teams');
  assert.deepEqual(await page(site, 'self'), [{ id: ownContact, label: '' }]);
  assert.deepEqual(await page(site, 'projection'), [{ id: ownContact, label: 'Sample team' }]);
  for (const variant of ['foreign', 'filterMismatch', 'unattributed', 'invalid', 'unrelated'])
    assert.deepEqual(await page(site, variant), [], variant);
  const unrelatedFilter = teamQuery({ edgeFilter: comparison('x_hidden', 'ne', 'other') });
  assert.throws(
    () =>
      site.sim.store.fetchXml(unrelatedFilter, site.signed.identity, {
        portalRequest: true,
        liquidTag: true,
      }),
    { code: 'InvalidIntersectionQuery' },
  );
  const unprivileged = site.sim.signIn(noRoleContact, { roles: [] });
  assert.deepEqual(await page(site, 'self', unprivileged), []);
  const denied = await api(site, 'contacts', teamQuery());
  assert.equal(denied.status, 403, await denied.text());
});

// @test-kind observation: recorded 2026-12-23, two runs: Liquid does not filter a joined table that the visitor may not read, and the Web API refuses it
test('row-filtered Liquid joins an N:N endpoint without a read permission as classic Liquid does', async (t) => {
  const site = await staffSite(t);
  assert.deepEqual(await page(site, 'self'), [{ id: ownContact, label: '' }]);
  assert.deepEqual(await page(site, 'projection'), [{ id: ownContact, label: 'Sample team' }]);
  for (const variant of ['foreign', 'filterMismatch', 'unattributed'])
    assert.deepEqual(await page(site, variant), [], variant);
  const denied = await api(site, 'contacts', teamQuery());
  assert.equal(denied.status, 403, await denied.text());
});

test('classic Liquid and portal Web API check the row grant on the mapped N:N endpoint', async (t) => {
  const site = await staffSite(t, nativeClassic, true);
  assert.deepEqual(await page(site, 'projection'), []);
  const xml = teamQuery({ projection: '<attribute name="x_name"/>' });
  const filtered = await api(site, 'contacts', xml);
  assert.equal(filtered.status, 200);
  assert.deepEqual((await filtered.json()).value, []);
  await site.sim.store.transact(() => {
    site.sim.store.state.tables.x_team[0].x_ownerid = ownContact;
  });
  assert.deepEqual(await page(site, 'projection'), [{ id: ownContact, label: 'Sample team' }]);
  const allowed = await api(site, 'contacts', xml);
  assert.equal(allowed.status, 200);
  const [{ contactid, 'team.x_name': name }] = (await allowed.json()).value;
  assert.deepEqual({ contactid, name }, { contactid: ownContact, name: 'Sample team' });
});

const marker = '2030-01-01T00:00:00Z';
const nullTextId = id(11);
const distinctId = id(12);
const markerId = id(13);
const emptyId = id(14);
const missingId = id(15);
const foreignId = id(16);
const draftQuery = (condition = '') =>
  `<fetch><entity name="x_item"><attribute name="x_itemid"/><order attribute="x_itemid"/>${condition}</entity></fetch>`;
const comparison = (attribute, operator, value) =>
  `<filter><condition attribute="${attribute}" operator="${operator}"${value === undefined ? '' : ` value="${value}"`}/></filter>`;
const explicitNullKey = comparison('x_itemid', 'eq', nullTextId);
const comparedValues = { x_count: 1, x_flag: 1, x_grade: 1, x_notes: 'Sample' };
const numericTypes = { x_rate: 'decimal', x_cost: 'money', x_weight: 'float', x_total: 'number' };
const numericValues = (value) => Object.fromEntries(Object.keys(numericTypes).map((column) => [column, value]));
const literalComparisons = ['ne', 'neq', 'eq'];
const nullChecks = ['null', 'not-null'];
const draftQueries = {
  all: draftQuery(),
  text: draftQuery(comparison('x_name', 'ne', marker)),
  textAlias: draftQuery(comparison('x_name', 'neq', marker)),
  keyed: draftQuery(explicitNullKey),
  keyedText: draftQuery(explicitNullKey + comparison('x_name', 'ne', marker)),
  ...Object.fromEntries(
    Object.entries({ ...comparedValues, ...numericValues(1) }).flatMap(([column, value]) => [
      ...literalComparisons.map((operator) => [column + operator, draftQuery(comparison(column, operator, value))]),
      ...nullChecks.map((operator) => [column + operator, draftQuery(comparison(column, operator))]),
    ]),
  ),
  columnComparison: draftQuery(
    '<filter><condition attribute="x_count" operator="ne" valueof="x_othercount"/></filter>',
  ),
  notIn: draftQuery('<filter><condition attribute="x_count" operator="not-in"><value>1</value></condition></filter>'),
};

async function draftSite(t, observed, secured = false) {
  const state = monitorState({
    rows: [
      {
        x_itemid: nullTextId,
        x_name: null,
        x_ownerid: ownContact,
        x_count: null,
        x_othercount: 1,
        x_flag: null,
        x_grade: null,
        x_notes: null,
        ...numericValues(null),
      },
      {
        x_itemid: distinctId,
        x_name: 'A different title',
        x_ownerid: ownContact,
        x_count: 2,
        x_othercount: 1,
        x_flag: false,
        x_grade: 2,
        x_notes: 'Different notes',
        ...numericValues(2),
      },
      {
        x_itemid: markerId,
        x_name: marker,
        x_ownerid: ownContact,
        x_count: 1,
        x_othercount: 1,
        x_flag: true,
        x_grade: 1,
        x_notes: 'Sample',
        ...numericValues(1),
      },
      { x_itemid: emptyId, x_name: '', x_ownerid: ownContact },
      { x_itemid: missingId, x_ownerid: ownContact },
      { x_itemid: foreignId, x_name: null, x_ownerid: foreignContact, x_count: null },
    ],
  });
  state.mappings.x_item.fields = {
    x_name: { dataverseType: 'nvarchar', ...(secured ? { columnMetadata: { isSecured: true } } : {}) },
    x_ownerid: { dataverseType: 'lookup', target: 'contact' },
    x_count: { dataverseType: 'int' },
    x_othercount: { dataverseType: 'int' },
    x_flag: { dataverseType: 'bit' },
    x_grade: {
      dataverseType: 'picklist',
      options: [
        { value: 1, label: 'First' },
        { value: 2, label: 'Second' },
      ],
    },
    x_notes: { dataverseType: 'ntext' },
    ...Object.fromEntries(Object.entries(numericTypes).map(([column, dataverseType]) => [column, { dataverseType }])),
  };
  if (secured) {
    state.mappings.x_item.nameColumn = 'x_title';
    state.mappings.x_item.fields.x_title = { dataverseType: 'nvarchar' };
  }
  state.permissions = [
    {
      id: 'owned-drafts',
      entity: 'x_item',
      scope: 'contact',
      field: 'x_ownerid',
      operations: ['read'],
      roles: ['Reader'],
    },
  ];
  return startSite(t, {
    state,
    observed,
    source: readPage(draftQueries, 'x_itemid'),
    ...(secured
      ? { extra: { 'website.yml': 'adx_websiteid: site\nadx_name: Invented\nadx_enhancedauthorization: 3' } }
      : {}),
  });
}

async function verifyBoundaries(site, expectedText) {
  const direct = await site.request(`/_api/x_items(${nullTextId})?$select=x_name`);
  assert.equal(direct.status, 200);
  assert.equal((await direct.json()).x_name, null);
  const all = [nullTextId, distinctId, markerId, emptyId, missingId];
  for (const [variant, expected] of [
    ['all', all],
    ['text', expectedText],
    ['textAlias', expectedText],
    ['keyed', [nullTextId]],
    ['keyedText', expectedText.filter((id) => id === nullTextId)],
  ])
    await expectDraftIds(site, variant, expected);
}

async function expectDraftIds(site, variant, expected) {
  assert.deepEqual(
    (await page(site, variant)).map((row) => row.id),
    expected,
  );
  const response = await api(site, 'x_items', draftQueries[variant]);
  assert.equal(response.status, 200);
  assert.deepEqual(
    (await response.json()).value.map((row) => row.x_itemid),
    expected,
  );
}

// Dataverse has no unset state: a column a row never received is null, as one nulled explicitly (missingId).
// @test-kind observation: a Dataverse environment answered a FetchXML text ne through its Web API (one capture, 2026-12-05) and through its portal Web API (three captures, FetchXML and $filter) with the rows whose column is null as well as the rows holding another text
test('FetchXML text inequality includes an admitted null, stored or never set, and a different text', async (t) => {
  const site = await draftSite(t, nativeClassic);
  const matched = [nullTextId, distinctId, missingId];
  await verifyBoundaries(site, matched);
  const { store } = site.sim;
  const ids = (identity, options) =>
    store.fetchXml(draftQueries.text, identity, options).entities.map((row) => row.x_itemid);
  assert.deepEqual(ids(site.signed.identity), matched);
  assert.deepEqual(ids(site.signed.identity, { portalRequest: true }), matched);
  assert.deepEqual(ids({ admin: true }, { sdkResult: true }), [nullTextId, distinctId, missingId, foreignId]);
  const table = {
    logicalName: 'x_item',
    columns: [{ name: 'x_name', sqlType: 'nvarchar', nullable: true }],
  };
  const sql = await executeBatch(`SELECT x_name FROM x_item WHERE x_name <> '${marker}'`, {
    catalog: { tables: new Map([['x_item', table]]) },
    scan: () => [{ x_name: null }, { x_name: marker }, { x_name: 'A different title' }],
  });
  assert.deepEqual(sql.resultSets[0].rows, [['A different title']]);
});

async function expectComparisons(site, columns) {
  const matches = [nullTextId, distinctId, emptyId, missingId];
  const expected = {
    ne: matches,
    neq: matches,
    eq: [markerId],
    null: [nullTextId, emptyId, missingId],
    'not-null': [distinctId, markerId],
  };
  for (const column of columns) {
    for (const [operator, ids] of Object.entries(expected)) await expectDraftIds(site, column + operator, ids);
  }
}

// @test-kind observation: a read-only native Power Pages Web API FetchXML probe returned the same permitted null row for literal ne and null on integer, two-option, choice and memo columns. The exact same record query with not-null returned zero rows for each type. A recorded native Dataverse FetchXML not-in on an integer column keeps its null rows as well.
test('literal FetchXML inequality includes admitted nulls on integer, Boolean, choice and memo columns', async (t) => {
  const site = await draftSite(t, nativeClassic);
  await expectComparisons(site, Object.keys(comparedValues));
  await expectDraftIds(site, 'columnComparison', [distinctId]);
  await expectDraftIds(site, 'notIn', [nullTextId, distinctId, emptyId, missingId]);
});

test('a primary name in a sparse mapping supports a literal FetchXML cache buster', async (t) => {
  const state = monitorState({
    rows: [
      { x_itemid: nullTextId, x_name: null },
      { x_itemid: distinctId, x_name: 'Alpha' },
      { x_itemid: markerId, x_name: marker },
      { x_itemid: missingId },
    ],
  });
  state.permissions = [
    { id: 'read-items', entity: 'x_item', scope: 'global', operations: ['read'], roles: ['Reader'] },
  ];
  const site = await startSite(t, { state, source: readPage(draftQueries, 'x_itemid') });
  await expectDraftIds(site, 'text', [nullTextId, distinctId, missingId]);
});

// @test-kind observation+contract: direct Dataverse Web API FetchXML reads on 2026-12-14 returned the null and different rows for decimal, double and money ne. Mirage applies the same rule to generic number fields and preserves separate OData filtering.
test('numeric FetchXML inequalities include permitted nulls while OData filters exclude them', async (t) => {
  const columns = Object.keys(numericTypes);
  const site = await draftSite(t, nativeClassic);
  await expectComparisons(site, columns);
  const scalar = await draftSite(t, { ...nativeClassic, odataPermissionQueryPipeline: 'native-classic' });
  for (const column of columns) {
    const params = new URLSearchParams({ $select: 'x_itemid', $filter: `${column} ne 1` });
    for (const pipeline of [site, scalar]) {
      const response = await pipeline.request(`/_api/x_items?${params}`);
      assert.equal(response.status, 200);
      assert.deepEqual(
        (await response.json()).value.map((row) => row.x_itemid),
        [distinctId],
        column,
      );
    }
  }
});

test('a computed text null does not count as an explicit stored value for portal FetchXML', async (t) => {
  const site = await draftSite(t, nullableText);
  site.sim.store.setComputedColumns('calculated-name', {
    columnsOf: (logical) => (logical === 'x_item' ? ['x_name'] : []),
    compute: () => null,
  });
  const direct = await site.request(`/_api/x_items(${distinctId})?$select=x_name`);
  assert.equal(direct.status, 200);
  assert.equal((await direct.json()).x_name, null);
  await expectDraftIds(site, 'text', []);
});

test('the observed text inequality value still requires evidence and selects the same comparison', async (t) => {
  assert.throws(() => observedConfig({ portalFetchTextInequality: 'include-explicit-null' }), /evidence/);
  const site = await draftSite(t, { ...nativeClassic, ...nullableText });
  await verifyBoundaries(site, [nullTextId, distinctId, missingId]);
});

// @test-kind observation: a Dataverse environment answered a FetchXML text ne through its Web API (one capture, 2026-12-05) and through its portal Web API (three captures, FetchXML and $filter) with the rows whose column is null as well as the rows holding another text
for (const [pipeline, observed] of Object.entries({
  'row-filtered': nativeClassic,
  'native scalar': { ...nativeClassic, odataPermissionQueryPipeline: 'native-classic' },
}))
  test(`a portal Web API $filter text inequality includes an admitted null (${pipeline} OData)`, async (t) => {
    const site = await draftSite(t, observed);
    const params = new URLSearchParams({ $select: 'x_itemid', $filter: `x_name ne '${marker}'`, $orderby: 'x_itemid' });
    const response = await site.request(`/_api/x_items?${params}`);
    assert.equal(response.status, 200);
    const ids = (await response.json()).value.map((row) => row.x_itemid);
    // Dataverse stores no empty text; the OData comparison reads the invented empty value as null.
    assert.deepEqual(
      ids.filter((value) => value !== emptyId),
      [nullTextId, distinctId, missingId],
    );
    for (const filter of ['x_count ne 1', 'x_flag ne true', 'x_grade ne 1']) {
      const params = new URLSearchParams({ $select: 'x_itemid', $filter: filter });
      const filtered = await site.request(`/_api/x_items?${params}`);
      assert.equal(filtered.status, 200);
      assert.deepEqual(
        (await filtered.json()).value.map((row) => row.x_itemid),
        [distinctId],
        filter,
      );
    }
  });

// @test-kind security: a null introduced by Dataverse field security cannot qualify the observed text inequality
test('unreadable text columns do not match as explicit nulls in Liquid or the portal Web API', async (t) => {
  const site = await draftSite(t, nullableText, true);
  const unfiltered = await page(site, 'all');
  assert.deepEqual(
    unfiltered.map((row) => row.id),
    [nullTextId, distinctId, markerId, emptyId, missingId],
  );
  const direct = await site.request(`/_api/x_items(${distinctId})?$select=x_name`);
  assert.equal(direct.status, 200);
  assert.equal((await direct.json()).x_name, null);
  await expectDraftIds(site, 'text', []);
});

// @test-kind security: a null introduced by Dataverse field security cannot qualify a portal Web API $filter text inequality
test('unreadable text columns do not match as nulls in a portal Web API $filter inequality', async (t) => {
  const site = await draftSite(t, nullableText, true);
  const params = new URLSearchParams({ $select: 'x_itemid', $filter: `x_name ne '${marker}'` });
  const response = await site.request(`/_api/x_items?${params}`);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).value, []);
});
