// @test-kind observation: the expected values are the answers of the Dataverse Web API to a caller without read on the lookup and to an administrator, recorded 2026-12-24, two runs with different parents of the same rows
// A lookup column hidden by column security: it reads as null in every join, condition, order, group and expansion, from the
// child and from the parent, although the parents are readable. Two organizations hold the same rows with different parents.
// Invented schema and values, loopback only.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createSelfSignedCertificate } from '../lib/dataverse-tls.mjs';
import { localOrganizationService } from '../lib/local-organization-service.mjs';
import { APPS, fetchExpression, retrieveMultiple, startSecuredOrganization } from './support/secured-reads.mjs';
import { tdsLogin, tdsQuery, utf16 } from './support/tds-client.mjs';

const id = (n) => `66666666-6666-4666-8666-000000000${n}`;
const READER_APP = '66666666-6666-4666-8666-666666666660';
const SECURED = { columnMetadata: { type: 'lookup', isCustomField: true, isSecured: true } };
const table = (logicalName, entitySet, fields, relationships) => ({
  logicalName,
  entitySet,
  idColumn: `${logicalName}id`,
  nameColumn: 'x_name',
  fields: { x_name: { dataverseType: 'nvarchar' }, ...fields },
  relationships,
});
const mappings = {
  x_box: table(
    'x_box',
    'x_boxes',
    { x_whole: { dataverseType: 'int' }, x_rank: { dataverseType: 'int' } },
    { x_parts: { entity: 'x_part', from: 'x_boxid', to: 'x_box', many: true } },
  ),
  x_part: table(
    'x_part',
    'x_parts',
    { x_box: { dataverseType: 'lookup', targets: ['x_box'], ...SECURED } },
    { x_box: { entity: 'x_box', from: 'x_box', to: 'x_boxid', many: false } },
  ),
};
mappings.x_deal = table(
  'x_deal',
  'x_deals',
  {
    x_cust: {
      dataverseType: 'customer',
      targets: ['account', 'contact'],
      columnMetadata: { type: 'customer', isCustomField: true, isSecured: true },
    },
  },
  {
    x_cust_account: { entity: 'account', from: 'x_cust', to: 'accountid', many: false, partner: 'x_deal_accounts' },
    x_cust_contact: { entity: 'contact', from: 'x_cust', to: 'contactid', many: false, partner: 'x_deal_contacts' },
  },
);
const customerTable = (logicalName, name) => ({
  logicalName,
  entitySet: `${logicalName}s`,
  idColumn: `${logicalName}id`,
  nameColumn: name,
  fields: { [name]: { dataverseType: 'nvarchar' } },
  relationships: {
    [`x_deal_${logicalName}s`]: { entity: 'x_deal', from: `${logicalName}id`, to: 'x_cust', many: true },
  },
});
Object.assign(mappings, { account: customerTable('account', 'name'), contact: customerTable('contact', 'lastname') });
// The parent of each child, K1 to K5, by its number: the two recorded assignments.
const PARENTS = { first: [2, 1, 3, null, 1], second: [3, 2, 1, 1, null] };
const [K1, R1] = [id(201), id(101)];
const rowsOf = (parents) => ({
  x_box: [1, 2, 3].map((n) => ({
    x_boxid: id(100 + n),
    versionnumber: n,
    x_name: `R${n}`,
    x_whole: n * 100,
    x_rank: [2, 3, 1][n - 1],
  })),
  x_part: parents.map((parent, index) => ({
    x_partid: id(201 + index),
    versionnumber: 10 + index,
    x_name: `K${index + 1}`,
    x_box: parent && { id: id(100 + parent), logical_name: 'x_box' },
  })),
});

const certificate = createSelfSignedCertificate();
const organizations = {};
before(async () => {
  for (const [name, parents] of Object.entries(PARENTS)) {
    const organization = await startSecuredOrganization({
      envPrefix: `PAQ_HIDDEN_LOOKUPS_${name.toUpperCase()}`,
      mappings,
      tls: certificate,
      apps: { admin: APPS.admin, reader: { appId: READER_APP, role: 'System Customizer' } },
    });
    organizations[name] = organization;
    await organization.store.transact(() => {
      Object.assign(organization.store.state.tables, structuredClone(rowsOf(parents)));
    });
  }
});
after(() => Promise.all(Object.values(organizations).map((organization) => organization.close())));

const q = encodeURIComponent;
const PARTS = 'x_parts?$select=x_name';
const filter = (set, condition) => `${set}?$select=x_name&$filter=${q(condition)}`;
const apply = (steps) => `x_parts?$apply=${q(steps)}`;
const fetchOf = (set, entity) => (inner, aggregate) =>
  `${set}?fetchXml=${q(`<fetch${aggregate ? ' aggregate="true"' : ''}><entity name="${entity}">${inner}</entity></fetch>`)}`;
const parts = fetchOf('x_parts', 'x_part');
const boxes = fetchOf('x_boxes', 'x_box');
const NAME = '<attribute name="x_name"/>';
const BY_NAME = '<order attribute="x_name"/>';
const GROUP = '<attribute name="x_name" alias="g" groupby="true"/>';
const link = (type, inner = '') =>
  `<link-entity name="x_box" from="x_boxid" to="x_box" alias="p" link-type="${type}">${inner}</link-entity>`;
const back = (type, inner = '') =>
  `<link-entity name="x_part" from="x_box" to="x_boxid" alias="c" link-type="${type}">${inner}</link-entity>`;
const count = (name) => `<attribute name="${name}" alias="n" aggregate="count"/>`;
const amount = (method) => `<attribute name="x_whole" alias="v" aggregate="${method}"/>`;
const condition = (operator, value) =>
  `<filter><condition attribute="x_box" operator="${operator}"${value ? ` value="${value}"` : ''}/></filter>`;
const R1_ONLY = '<filter><condition attribute="x_name" operator="eq" value="R1"/></filter>';

const plain = (row) =>
  Object.fromEntries(
    Object.entries(row)
      .filter(([name]) => !name.includes('@') && !['x_partid', 'x_boxid'].includes(name))
      .map(([name, value]) => [name, Array.isArray(value) ? value.map(plain) : value]),
  );
async function rows(who, route) {
  const { status, body } = await organizations.first.call(who, 'GET', route);
  assert.equal(status, 200, `${who} ${route}: ${JSON.stringify(body)}`);
  return body.value.map(plain);
}
const names = async (who, route) => (await rows(who, route)).map((row) => row.x_name).join();
const ALL = 'K1,K2,K3,K4,K5';
const CHILDREN = ALL.split(',');
const without = (extra) => CHILDREN.map((x_name) => ({ x_name, ...extra }));

// Route, the names the reader gets, the names the administrator gets.
const LISTS = [
  [`${PARTS}&$orderby=_x_box_value`, ALL, 'K4,K2,K5,K1,K3'],
  [`${PARTS}&$orderby=_x_box_value desc`, ALL, 'K3,K1,K2,K5,K4'],
  [`${PARTS},_x_box_value&$orderby=_x_box_value desc`, ALL, 'K3,K1,K2,K5,K4'],
  [`${PARTS}&$orderby=_x_box_value desc,x_name desc`, 'K5,K4,K3,K2,K1', 'K3,K1,K5,K2,K4'],
  [filter('x_parts', `_x_box_value eq ${R1}`), '', 'K2,K5'],
  [filter('x_parts', `_x_box_value ne ${R1}`), '', 'K1,K3,K4'],
  [filter('x_parts', '_x_box_value eq null'), '', 'K4'],
  [filter('x_parts', '_x_box_value ne null'), '', 'K1,K2,K3,K5'],
  [filter('x_parts', `x_box/x_boxid eq ${R1}`), '', 'K2,K5'],
  [filter('x_parts', "x_box/x_name eq 'R1'"), '', 'K2,K5'],
  [filter('x_parts', 'x_box/x_whole gt 150'), '', 'K1,K3'],
  [filter('x_parts', 'x_box/x_whole eq null'), '', ''],
  [filter('x_parts', "x_box/x_name ne 'R1'"), ALL, 'K1,K3,K4'],
  [filter('x_parts', "not (x_box/x_name eq 'R1')"), ALL, 'K1,K3,K4'],
  [filter('x_boxes', "x_parts/any(c:c/x_name eq 'K2')"), '', 'R1'],
  [filter('x_boxes', 'x_parts/any()'), '', 'R1,R2,R3'],
  [`x_boxes(${R1})/x_parts?$select=x_name`, '', 'K2,K5'],
  [parts(`${NAME}<order attribute="x_box" descending="true"/>${BY_NAME}`), ALL, 'K3,K1,K2,K5,K4'],
  [parts(NAME + BY_NAME + condition('eq', R1)), '', 'K2,K5'],
  [parts(NAME + BY_NAME + condition('null')), '', 'K4'],
  [parts(NAME + BY_NAME + condition('not-null')), '', 'K1,K2,K3,K5'],
  [parts(NAME + BY_NAME + link('inner', NAME)), '', 'K1,K2,K3,K5'],
  [parts(NAME + BY_NAME + link('inner', NAME + R1_ONLY)), '', 'K2,K5'],
  [parts(NAME + BY_NAME + link('outer', NAME + R1_ONLY)), ALL, ALL],
  [
    parts(
      `${NAME}${BY_NAME}${link('outer')}<filter><condition entityname="p" attribute="x_boxid" operator="null"/></filter>`,
    ),
    ALL,
    'K4',
  ],
  [boxes(NAME + BY_NAME + back('inner')), '', 'R1,R1,R2,R3'],
  [boxes(NAME + BY_NAME + back('outer')), 'R1,R2,R3', 'R1,R1,R2,R3'],
];
test('a condition on a hidden lookup meets no row, an order ignores it and a join over it finds no parent', async () => {
  for (const [route, reader, admin] of LISTS) {
    assert.equal(await names('reader', route), reader, decodeURIComponent(route));
    assert.equal(await names('admin', route), admin, decodeURIComponent(route));
  }
});

// Route, the rows the reader gets, the rows the administrator gets.
const AGGREGATES = [
  [apply(`filter(_x_box_value eq ${R1})/aggregate($count as n)`), [{ n: 0 }], [{ n: 2 }]],
  [
    apply('groupby((x_box/x_name),aggregate($count as n))'),
    [],
    [
      { x_box_x_name: 'R1', n: 2 },
      { x_box_x_name: 'R2', n: 1 },
      { x_box_x_name: 'R3', n: 1 },
    ],
  ],
  [parts(`${count('x_partid')}<attribute name="x_box" alias="g" groupby="true"/>`, true), [{ n: 5 }]],
  [parts('<attribute name="x_box" alias="v" aggregate="countcolumn"/>', true), [{ v: 0 }], [{ v: 4 }]],
  [parts(count('x_partid') + link('inner'), true), [{ n: 0 }], [{ n: 4 }]],
  [parts(count('x_partid') + link('outer'), true), [{ n: 5 }], [{ n: 5 }]],
  [parts(count('x_partid') + link('outer', GROUP), true), [{ n: 5 }]],
  [parts(link('inner', GROUP), true), [], [{ g: 'R1' }, { g: 'R2' }, { g: 'R3' }]],
  [parts(GROUP + link('inner', amount('max')), true), []],
  [parts(GROUP + link('outer', amount('max')), true), CHILDREN.map((g) => ({ g, v: 0 }))],
  ...['inner', 'outer'].flatMap((type) =>
    [
      ['max', 300],
      ['min', 100],
      ['sum', 700],
    ].map(([method, value]) => [parts(link(type, amount(method)), true), [{ v: 0 }], [{ v: value }]]),
  ),
  [
    boxes(GROUP + back('inner', '<attribute name="x_partid" alias="n" aggregate="countcolumn"/>'), true),
    [],
    [
      { g: 'R1', n: 2 },
      { g: 'R2', n: 1 },
      { g: 'R3', n: 1 },
    ],
  ],
  [
    boxes(GROUP + back('outer', '<attribute name="x_partid" alias="n" aggregate="countcolumn"/>'), true),
    ['R1', 'R2', 'R3'].map((g) => ({ g, n: 0 })),
  ],
];
test('groups and aggregates over a hidden lookup find no parent and no child', async () => {
  for (const [route, reader, admin] of AGGREGATES) {
    assert.deepEqual(await rows('reader', route), reader, decodeURIComponent(route));
    if (admin) assert.deepEqual(await rows('admin', route), admin, decodeURIComponent(route));
  }
});

test('a hidden lookup reads null without annotations, and its navigation and expansion are empty', async () => {
  const { call } = organizations.first;
  for (const route of [`${PARTS},_x_box_value`, `x_parts(${K1})?$select=x_name,_x_box_value`, `x_parts(${K1})`]) {
    const { body } = await call('reader', 'GET', route);
    const [row] = body.value ?? [body];
    assert.equal(row._x_box_value, null, route);
    assert.deepEqual(
      Object.keys(row).filter((name) => name.startsWith('_x_box_value@')),
      [],
    );
  }
  for (const path of ['_x_box_value', 'x_box?$select=x_name', 'x_box/$ref']) {
    assert.equal((await call('reader', 'GET', `x_parts(${K1})/${path}`)).status, 204, path);
    assert.equal((await call('admin', 'GET', `x_parts(${K1})/${path}`)).status, 200, path);
  }
  assert.deepEqual(await rows('reader', parts('<attribute name="x_box"/>' + NAME)), without({}));
  assert.deepEqual(await rows('reader', parts(NAME + BY_NAME + link('outer', NAME))), without({}));
  assert.deepEqual(await rows('reader', `${PARTS}&$expand=x_box($select=x_name)`), without({ x_box: null }));
  for (const direction of ['asc', 'desc'])
    assert.deepEqual(
      await rows('reader', `${PARTS}&$orderby=x_box/x_rank ${direction}&$expand=x_box($select=x_name,x_rank)`),
      without({ x_box: null }),
    );
  const one = await call('reader', 'GET', `x_parts(${K1})?$select=x_name&$expand=x_box($select=x_name)`);
  assert.equal(one.body.x_box, null);
  const expand = '$select=x_name&$expand=x_parts($select=x_name;$orderby=x_name)';
  assert.deepEqual((await call('reader', 'GET', `x_boxes(${R1})?${expand}`)).body.x_parts, []);
  assert.deepEqual(
    await rows('reader', `x_boxes?${expand}`),
    ['R1', 'R2', 'R3'].map((x_name) => ({ x_name, x_parts: [] })),
  );
  const [first] = await rows('admin', `x_boxes?${expand}`);
  assert.deepEqual(
    first.x_parts.map((row) => row.x_name),
    ['K2', 'K5'],
  );
});

const SHARED = [
  [`${PARTS}&$orderby=x_box/x_rank`, '0x80041108'],
  [apply('groupby((_x_box_value),aggregate($count as n))'), '0x80041103'],
  [apply('aggregate(_x_box_value with countdistinct as v)'), '0x80041103'],
];
test('the refusals beside a lookup are the same for every caller', async () => {
  for (const [route, code] of SHARED)
    for (const who of ['reader', 'admin']) {
      const { status, body } = await organizations.first.call(who, 'GET', route);
      assert.deepEqual([status, body.error.code], [400, code], `${who} ${route}`);
    }
});

test('a custom lookup and the recorded standard ones can be secured, the platform columns cannot', async () => {
  const flags = '$select=LogicalName,IsSecured,CanBeSecuredForRead,CanBeSecuredForCreate,CanBeSecuredForUpdate';
  const securable = async (logical) => {
    const { body } = await organizations.first.call(
      'admin',
      'GET',
      `EntityDefinitions(LogicalName='${logical}')/Attributes?${flags}`,
    );
    return new Map(
      body.value.map((column) => {
        const values = new Set([
          column.CanBeSecuredForRead,
          column.CanBeSecuredForCreate,
          column.CanBeSecuredForUpdate,
        ]);
        assert.equal(values.size, 1, column.LogicalName);
        return [column.LogicalName, column.CanBeSecuredForRead];
      }),
    );
  };
  for (const [logical, yes, no] of [
    ['x_deal', ['x_cust'], ['x_name']],
    ['x_part', ['x_box'], ['x_name', 'x_partid', 'createdby', 'modifiedby', 'createdonbehalfby']],
    [
      'account',
      ['primarycontactid', 'preferredsystemuserid', 'slaid'],
      ['parentaccountid', 'masterid', 'ownerid', 'owninguser', 'owningteam', 'owningbusinessunit', 'createdby'],
    ],
    [
      'contact',
      ['preferredsystemuserid'],
      ['parentcustomerid', 'accountid', 'parentcontactid', 'transactioncurrencyid'],
    ],
    ['task', ['regardingobjectid'], ['ownerid', 'statecode', 'statuscode', 'createdon']],
    ['email', ['to', 'from', 'cc', 'bcc'], ['ownerid']],
  ]) {
    const columns = await securable(logical);
    for (const name of yes) assert.equal(columns.get(name), true, `${logical}.${name}`);
    for (const name of no) assert.equal(columns.get(name), false, `${logical}.${name}`);
  }
});

// @test-kind observation: a relationship created with IsSecured true and a PUT of the whole column definition, as the Dataverse Web API answered on 2026-12-24 (the lookup seen once, the customer column in two runs)
test('creating a relationship ignores IsSecured, and a PUT of the whole definition of the column secures it', async () => {
  const { call, store } = organizations.first;
  const label = (text) => ({ LocalizedLabels: [{ Label: text, LanguageCode: 1033 }] });
  const text = '#Microsoft.Dynamics.CRM.StringAttributeMetadata';
  const lookup = 'Microsoft.Dynamics.CRM.LookupAttributeMetadata';
  const create = async (path, body) => {
    const answer = await call('admin', 'POST', path, body);
    assert.equal(answer.status, 204, answer.text);
  };
  for (const name of ['new_crate', 'new_piece'])
    await create('EntityDefinitions', {
      SchemaName: name,
      DisplayName: label(name),
      DisplayCollectionName: label(`${name}s`),
      OwnershipType: 'UserOwned',
      IsActivity: false,
      HasActivities: false,
      HasNotes: false,
      Attributes: [
        {
          '@odata.type': text,
          SchemaName: 'new_name',
          IsPrimaryName: true,
          MaxLength: 100,
          DisplayName: label('Name'),
        },
      ],
    });
  await create('RelationshipDefinitions', {
    '@odata.type': 'Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata',
    SchemaName: 'new_crate_piece',
    ReferencedEntity: 'new_crate',
    ReferencingEntity: 'new_piece',
    Lookup: { '@odata.type': lookup, SchemaName: 'new_parent', DisplayName: label('Crate'), IsSecured: true },
  });
  const customers = await call('admin', 'POST', 'CreateCustomerRelationships', {
    OneToManyRelationships: ['account', 'contact'].map((table) => ({
      SchemaName: `new_piece_${table}`,
      ReferencedEntity: table,
      ReferencingEntity: 'new_piece',
    })),
    Lookup: { SchemaName: 'new_buyer', DisplayName: label('Buyer') },
  });
  assert.equal(customers.status, 200, customers.text);
  for (const [column, type] of [
    ['new_parent', 'Lookup'],
    ['new_buyer', 'Customer'],
  ]) {
    const path = `EntityDefinitions(LogicalName='new_piece')/Attributes(LogicalName='${column}')`;
    const read = async () => {
      const { '@odata.context': _, ...definition } = (await call('admin', 'GET', `${path}/${lookup}`)).body;
      return definition;
    };
    const before = await read();
    assert.deepEqual([before.AttributeType, before.IsSecured, before.CanBeSecuredForRead], [type, false, true]);
    const put = await call('admin', 'PUT', path, { ...before, '@odata.type': lookup, IsSecured: true });
    assert.deepEqual([put.status, put.text], [204, ''], column);
    const after = await read();
    assert.deepEqual([after.AttributeType, after.IsSecured], [type, true]);
    for (const name of ['SchemaName', 'DisplayName', 'RequiredLevel', 'Targets', 'IsValidForForm', 'IsValidForGrid'])
      assert.deepEqual(after[name], before[name], `${column}.${name}`);
  }

  // The rule follows IsSecured of the column.
  const [crate, piece] = [id(301), id(302)];
  await store.transact(() => {
    store.state.tables.new_crate = [{ new_crateid: crate, new_name: 'C1' }];
    store.state.tables.new_piece = [
      { new_pieceid: piece, new_name: 'P1', new_parent: { id: crate, logical_name: 'new_crate' } },
    ];
  });
  const value = async (who) =>
    (await call(who, 'GET', `new_pieces(${piece})?$select=_new_parent_value`)).body._new_parent_value;
  assert.deepEqual([await value('admin'), await value('reader')], [crate, null]);
});

// A custom customer column over both of its tables, for each set of links: the rows D1 to D3 and what they point at.
const [ACCOUNT, OTHER_ACCOUNT, CONTACT, OTHER_CONTACT] = [401, 402, 403, 404].map(id);
const CUSTOMERS = {
  first: [['contact', CONTACT], ['account', ACCOUNT], null],
  second: [
    ['account', OTHER_ACCOUNT],
    ['contact', OTHER_CONTACT],
    ['contact', CONTACT],
  ],
};
const DEALS = 'x_deals?$select=x_name&$orderby=x_name';
const dealLink = (table, type, name) =>
  fetchOf(
    'x_deals',
    'x_deal',
  )(
    `${NAME}${BY_NAME}<link-entity name="${table}" from="${table}id" to="x_cust" alias="p" link-type="${type}"><attribute name="${name}"/></link-entity>`,
  );
// Route, the names the reader gets, the names the administrator gets.
const CUSTOMER_LISTS = [
  [`${DEALS}&$filter=${q(`_x_cust_value eq ${CONTACT}`)}`, '', 'D1'],
  [`${DEALS}&$filter=${q(`_x_cust_value eq ${ACCOUNT}`)}`, '', 'D2'],
  [`${DEALS}&$filter=${q('_x_cust_value eq null')}`, '', 'D3'],
  [`${DEALS}&$filter=${q("x_cust_contact/lastname eq 'Rey'")}`, '', 'D1'],
  [`${DEALS}&$filter=${q("x_cust_account/name eq 'Acme'")}`, '', 'D2'],
  ['x_deals?$select=x_name&$orderby=_x_cust_value desc', 'D1,D2,D3', null],
  [dealLink('contact', 'inner', 'lastname'), '', 'D1'],
  [dealLink('account', 'inner', 'name'), '', 'D2'],
  [dealLink('contact', 'outer', 'lastname'), 'D1,D2,D3', 'D1,D2,D3'],
  [dealLink('account', 'outer', 'name'), 'D1,D2,D3', 'D1,D2,D3'],
];
const EXPANDED = `${DEALS}&$expand=x_cust_contact($select=lastname),x_cust_account($select=name)`;
// @test-kind observation+security: the answers of the Dataverse Web API for a secured customer column, recorded 2026-12-24, two runs; two sets of links give the same answers. The account side of a filter and of a link, and the reads from the parent, follow the same rule and are not recorded
test('a hidden customer column is null for both of its tables', async () => {
  for (const [name, organization] of Object.entries(organizations))
    await organization.store.transact(() => {
      const { tables } = organization.store.state;
      // A System Customizer reads the accounts and contacts it owns.
      const ownerid = { id: readerId(organization), logical_name: 'systemuser' };
      tables.account = [
        { accountid: ACCOUNT, name: 'Acme', versionnumber: 31, ownerid },
        { accountid: OTHER_ACCOUNT, name: 'Other', versionnumber: 32, ownerid },
      ];
      tables.contact = [
        { contactid: CONTACT, lastname: 'Rey', versionnumber: 33, ownerid },
        { contactid: OTHER_CONTACT, lastname: 'Fox', versionnumber: 34, ownerid },
      ];
      tables.x_deal = CUSTOMERS[name].map((customer, index) => ({
        x_dealid: id(501 + index),
        x_name: `D${index + 1}`,
        versionnumber: 41 + index,
        x_cust: customer && { id: customer[1], logical_name: customer[0] },
      }));
    });
  for (const [route, reader, admin] of CUSTOMER_LISTS) {
    assert.equal(await names('reader', route), reader, decodeURIComponent(route));
    if (admin != null) assert.equal(await names('admin', route), admin, decodeURIComponent(route));
  }
  assert.deepEqual(
    (await rows('reader', 'contacts?$select=lastname&$orderby=lastname')).map((row) => row.lastname),
    ['Fox', 'Rey'],
    'the reader reads the contacts themselves',
  );
  const expanded = async (who) =>
    (await rows(who, EXPANDED)).map((row) => [row.x_cust_contact?.lastname, row.x_cust_account?.name]);
  assert.deepEqual(await expanded('admin'), [
    ['Rey', undefined],
    [undefined, 'Acme'],
    [undefined, undefined],
  ]);
  for (const row of await rows('reader', EXPANDED))
    assert.deepEqual([row.x_cust_contact, row.x_cust_account], [null, null]);
  const { body } = await organizations.first.call('reader', 'GET', `x_deals(${id(501)})`);
  assert.equal(body._x_cust_value, null);
  assert.deepEqual(
    Object.keys(body).filter((name) => /^_?x_cust(?:_value@|name|type|yomi)/.test(name) && body[name] != null),
    [],
  );
  for (const route of [
    ...CUSTOMER_LISTS.map(([list]) => list),
    EXPANDED,
    'x_deals',
    ...['x_cust_contact', 'x_cust_account'].flatMap((nav) => [
      `x_deals(${id(501)})/${nav}`,
      `x_deals(${id(501)})/${nav}/$ref`,
    ]),
    `contacts(${CONTACT})/x_deal_contacts`,
    `contacts?$select=lastname&$expand=x_deal_contacts($select=x_name)`,
    `accounts?$select=name&$expand=x_deal_accounts($select=x_name)`,
    ...['x_custname', 'x_custtype', 'x_custidtype'].map((name) =>
      fetchOf('x_deals', 'x_deal')(`${NAME}<attribute name="${name}"/>`),
    ),
    ...['x_custname', 'x_custtype', 'x_custidtype'].map((name) =>
      fetchOf('x_deals', 'x_deal')(`${NAME}<filter><condition attribute="${name}" operator="not-null"/></filter>`),
    ),
  ]) {
    const [one, two] = await Promise.all(
      Object.values(organizations).map(async ({ call, transport }) => {
        const { status, text } = await call('reader', 'GET', route);
        return [status, text.replaceAll(transport.origin, '')];
      }),
    );
    assert.deepEqual(one, two, decodeURIComponent(route));
  }
});

const readerId = ({ store }) =>
  store.state.tables.systemuser.find((row) => String(row.applicationid ?? '').toLowerCase() === READER_APP)
    .systemuserid;
const serviceOf = (organization) =>
  localOrganizationService(organization.store, {
    userId: readerId(organization),
    evidence: 'invented lookup security test',
    grants: ['x_box', 'x_part'].map((entity) => ({ entity, operations: ['read'] })),
  });
const xmlOf = (route) => decodeURIComponent(route.split('fetchXml=')[1]);

// @test-kind security: two assignments of parents give a caller without read on the lookup the same answers in every recorded request, and in the reads of the other clients (Dataverse Web API, recorded 2026-12-24, two runs with different parents; the SDK, SOAP and SQL reads follow the same rule and are not recorded)
test('no answer depends on a hidden lookup, on any read path', async (t) => {
  const { first, second } = organizations;
  const alike = async (what, read) => {
    const answer = await read(first);
    assert.deepEqual(answer, await read(second), what);
    return answer;
  };
  const routes = [...LISTS, ...AGGREGATES, ...SHARED].map(([route]) => route);
  for (const route of [
    ...routes,
    'x_parts',
    `x_parts(${K1})`,
    `x_parts(${K1})/x_box`,
    `${PARTS}&$expand=x_box`,
    `${PARTS}&$orderby=x_box/x_rank&$expand=x_box`,
    `${PARTS}&$orderby=x_box/x_boxid desc`,
    filter('x_parts', `x_box/x_boxid ne ${R1}`),
    'x_boxes?$expand=x_parts($orderby=_x_box_value desc)',
    `x_boxes(${R1})/x_parts/$ref`,
    `x_boxes(${R1})/x_parts/$count`,
    ...['null', 'not-null'].map((operator) =>
      parts(`${NAME}<filter><condition attribute="x_boxname" operator="${operator}"/></filter>`),
    ),
    parts(`${NAME}<attribute name="x_boxname"/>`),
  ])
    await alike(decodeURIComponent(route), async ({ call, transport }) => {
      const { status, text } = await call('reader', 'GET', route);
      return [status, text.replaceAll(transport.origin, '')];
    });
  await t.test('the next link of a page ordered by it', async () => {
    const [link] = await alike('next link', async ({ transport, tokens }) => {
      const response = await fetch(`${transport.origin}/api/data/v9.2/${PARTS}&$orderby=_x_box_value desc`, {
        headers: { authorization: `Bearer ${tokens.reader}`, prefer: 'odata.maxpagesize=2' },
      });
      return [(await response.json())['@odata.nextLink'].replaceAll(transport.origin, '')];
    });
    assert.ok(!decodeURIComponent(decodeURIComponent(link)).toLowerCase().includes(id(103)), link);
  });
  await t.test('the organization service', async () => {
    const fetched = LISTS.map(([route, reader]) => [route, reader]).filter(([route]) => route.includes('fetchXml'));
    for (const [route, reader] of fetched) {
      const answer = await alike(route, (organization) => serviceOf(organization).fetch(xmlOf(route)));
      assert.equal((answer.entities ?? answer.value).map((row) => row.x_name).join(), reader, xmlOf(route));
    }
    const query = await alike('query', (organization) =>
      serviceOf(organization).query('x_part', { $select: 'x_name', $filter: "x_box/x_name eq 'R1'" }),
    );
    assert.deepEqual(query.entities ?? query.value, []);
  });
  await t.test('SOAP', async () => {
    const answer = await alike('soap', async ({ soap }) => {
      const joined = xmlOf(parts(NAME + BY_NAME + link('outer', NAME)));
      const { status, text } = await soap('reader', retrieveMultiple(fetchExpression(joined)));
      return [status, text.replace(/<a:MinActiveRowVersion>.*?<\/a:MinActiveRowVersion>/g, '')];
    });
    assert.equal(answer[0], 200);
    assert.ok(answer[1].includes('K1') && !answer[1].includes('R1'));
  });
  await t.test('SQL', async () => {
    const run = async ({ transport, tokens }, who, sql) => {
      const login = await tdsLogin(transport.tdsPort, tokens[who], certificate.cert);
      try {
        return await tdsQuery(login.client, sql);
      } finally {
        login.client.close();
      }
    };
    const joined = 'SELECT p.x_name AS a, b.x_name AS b FROM x_part p JOIN x_box b ON p.x_box = b.x_boxid';
    assert.notEqual((await run(first, 'admin', joined)).indexOf(utf16('R1')), -1);
    for (const sql of [joined, 'SELECT x_name, x_box, x_boxname FROM x_part ORDER BY x_box'])
      assert.equal(
        (await alike(sql, async (organization) => (await run(organization, 'reader', sql)).toString('hex'))).includes(
          utf16('R1').toString('hex'),
        ),
        false,
        sql,
      );
  });
});
