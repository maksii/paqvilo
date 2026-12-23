// @test-kind observation: the expected values are the answers of the Dataverse Web API to a caller without read on the column, recorded 2026-12-23, two runs
// A column hidden by column security in any, all, $apply, FetchXML aggregates and the order of an expansion, for a caller
// without a column security profile, one whose profile reads the column, and an administrator. Invented schema and values,
// loopback only.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { APPS, startSecuredOrganization } from './support/secured-reads.mjs';

const id = (n) => `77777777-7777-4777-8777-0000000000${n}`;
const text = { dataverseType: 'nvarchar' };
const lookup = (target) => ({ dataverseType: 'lookup', targets: [target] });
const apps = {
  admin: APPS.admin,
  none: { appId: '88888888-8888-4888-8888-888888888880', role: 'System Customizer' },
  reader: { appId: '88888888-8888-4888-8888-888888888881', role: 'System Customizer' },
  shared: { appId: '88888888-8888-4888-8888-888888888882', role: 'System Customizer' },
};
const mappings = {
  x_item: {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    fields: { x_name: text },
    relationships: { x_parts: { entity: 'x_part', from: 'x_itemid', to: 'x_item', many: true } },
  },
  x_part: {
    logicalName: 'x_part',
    entitySet: 'x_parts',
    idColumn: 'x_partid',
    nameColumn: 'x_name',
    fields: {
      x_name: text,
      x_note: text,
      x_item: lookup('x_item'),
      x_secret: { ...text, columnMetadata: { isSecured: true } },
    },
    relationships: { x_item: { entity: 'x_item', from: 'x_item', to: 'x_itemid', many: false } },
  },
};
const ITEMS = ['I1', 'I2', 'I3', 'I4'].map((x_name, index) => ({ x_itemid: id(10 + index), x_name }));
const part = (n, x_name, item, x_secret) => ({
  x_partid: id(n),
  x_name,
  x_item: { id: id(item), logical_name: 'x_item' },
  x_note: null,
  x_secret,
});
const PARTS = [
  part(30, 'K1', 10, 'Alpha'),
  part(31, 'K2', 10, null),
  part(32, 'K3', 11, null),
  part(33, 'K4', 12, 'Beta'),
];

let organization;
const userOf = (name) =>
  organization.store.state.tables.systemuser.find(
    (row) => String(row.applicationid ?? '').toLowerCase() === apps[name].appId,
  ).systemuserid;
before(async () => {
  organization = await startSecuredOrganization({ envPrefix: 'PAQ_HIDDEN_RECORDED', apps, mappings });
  const { store } = organization;
  await store.transact(() => {
    store.state.tables.x_item = structuredClone(ITEMS);
    store.state.tables.x_part = structuredClone(PARTS);
    store.state.tables.fieldsecurityprofile.push({ fieldsecurityprofileid: id('a1'), name: 'Invented profile' });
    store.state.tables.systemuserprofiles.push({
      systemuserprofileid: id('a2'),
      systemuserid: { id: userOf('reader') },
      fieldsecurityprofileid: { id: id('a1') },
    });
    store.state.tables.fieldpermission.push({
      fieldpermissionid: id('a3'),
      fieldsecurityprofileid: { id: id('a1') },
      entityname: 'x_part',
      attributelogicalname: 'x_secret',
      cancreate: 0,
      canread: 4,
      canupdate: 0,
      canreadunmasked: 0,
    });
  });
});
after(() => organization?.close());

const q = encodeURIComponent;
async function read(who, route) {
  const { status, body } = await organization.call(who, 'GET', route);
  assert.equal(status, 200, `${who} ${route}: ${JSON.stringify(body)}`);
  return body;
}
const plain = (rows) =>
  rows.map((row) => Object.fromEntries(Object.entries(row).filter(([name]) => !name.includes('@'))));
const namesOf = (rows) => rows.map((row) => row.x_name);
const itemsWhere = async (who, filter) =>
  namesOf((await read(who, `x_items?$select=x_name&$filter=${q(filter)}`)).value);
const applied = async (who, apply) => plain((await read(who, `x_parts?$apply=${q(apply)}`)).value);
const aggregated = async (who, attributes) =>
  plain(
    (
      await read(
        who,
        `x_parts?fetchXml=${q(`<fetch aggregate="true"><entity name="x_part">${attributes}</entity></fetch>`)}`,
      )
    ).value,
  );
const childrenOf = async (who, options) =>
  (await read(who, `x_items?$select=x_name&$expand=${q(`x_parts(${options})`)}`)).value;

const CONDITIONS = ["eq 'Alpha'", "ne 'Alpha'", 'eq null', 'ne null'];

test('any over a hidden column finds no row and its negation finds every row', async () => {
  for (const condition of CONDITIONS)
    assert.deepEqual(await itemsWhere('none', `x_parts/any(p:p/x_secret ${condition})`), [], condition);
  assert.deepEqual(await itemsWhere('none', "x_parts/any(p:contains(p/x_secret,'a'))"), []);
  assert.deepEqual(await itemsWhere('none', "not x_parts/any(p:p/x_secret eq 'Alpha')"), ['I1', 'I2', 'I3', 'I4']);
});

test('all over a hidden column finds every row that has related rows', async () => {
  for (const condition of CONDITIONS)
    assert.deepEqual(await itemsWhere('none', `x_parts/all(p:p/x_secret ${condition})`), ['I1', 'I2', 'I3'], condition);
  assert.deepEqual(await itemsWhere('none', "x_parts/all(p:p/x_name eq 'K4')"), ['I3']);
});

test('$apply groups and counts a hidden column as one group without a value', async () => {
  assert.deepEqual(await applied('none', 'groupby((x_secret))'), [{}]);
  assert.deepEqual(await applied('none', 'groupby((x_secret),aggregate($count as n))'), [{ n: 4 }]);
  assert.deepEqual(await applied('none', "filter(x_secret eq 'Alpha')/aggregate($count as n)"), [{ n: 0 }]);
  assert.deepEqual(await applied('none', 'aggregate(x_secret with countdistinct as n)'), [{ n: 0 }]);
});

test('FetchXML groups and counts a hidden column as one group without a value', async () => {
  const group = '<attribute name="x_secret" alias="s" groupby="true"/>';
  const count = '<attribute name="x_partid" alias="n" aggregate="count"/>';
  assert.deepEqual(await aggregated('none', group + count), [{ n: 4 }]);
  assert.deepEqual(await aggregated('none', '<attribute name="x_secret" alias="n" aggregate="countcolumn"/>'), [
    { n: 0 },
  ]);
});

test('the children of a collection read keep the stored order of a hidden column and show no value', async () => {
  const first = async (options) => plain((await childrenOf('none', options))[0].x_parts);
  assert.deepEqual(namesOf(await first('$select=x_name;$orderby=x_secret')), ['K2', 'K1']);
  assert.deepEqual(namesOf(await first('$select=x_name;$orderby=x_secret desc')), ['K1', 'K2']);
  assert.deepEqual(namesOf(await first('$select=x_name;$orderby=x_secret;$top=1')), ['K2']);
  assert.deepEqual(
    (await first('$select=x_name,x_secret;$orderby=x_secret')).map((row) => [row.x_name, row.x_secret]),
    [
      ['K2', null],
      ['K1', null],
    ],
  );
  const answer = JSON.stringify(await childrenOf('none', '$orderby=x_secret'));
  assert.doesNotMatch(answer, /Alpha|Beta/);
});

test('an unselected order column is a property of the children only for a caller who can read it', async () => {
  const seen = async (who) =>
    (await childrenOf(who, '$select=x_name;$orderby=x_secret desc'))[0].x_parts.map((row) => [
      row.x_name,
      row.x_secret,
    ]);
  assert.deepEqual(await seen('none'), [
    ['K1', undefined],
    ['K2', undefined],
  ]);
  for (const who of ['reader', 'admin'])
    assert.deepEqual(
      await seen(who),
      [
        ['K1', 'Alpha'],
        ['K2', null],
      ],
      who,
    );
});

test('a filter on a hidden column empties each expanded collection and keeps its next link', async () => {
  for (const condition of CONDITIONS)
    for (const row of await childrenOf('none', `$select=x_name;$filter=x_secret ${condition}`)) {
      assert.deepEqual(row.x_parts, [], condition);
      assert.equal(typeof row['x_parts@odata.nextLink'], 'string', condition);
    }
});

test('every other order on a hidden column is ignored', async () => {
  for (const direction of ['asc', 'desc']) {
    const root = await read('none', `x_parts?$select=x_name&$orderby=${q(`x_secret ${direction}`)}`);
    assert.deepEqual(namesOf(root.value), ['K1', 'K2', 'K3', 'K4']);
    const expand = q(`x_parts($select=x_name;$orderby=x_secret ${direction})`);
    const single = await read('none', `x_items(${id(10)})?$select=x_name&$expand=${expand}`);
    assert.deepEqual(namesOf(single.x_parts), ['K1', 'K2']);
    const related = await read(
      'none',
      `x_items(${id(10)})/x_parts?$select=x_name&$orderby=${q(`x_secret ${direction}`)}`,
    );
    assert.deepEqual(namesOf(related.value), ['K1', 'K2']);
    const order = `<order attribute="x_secret" descending="${direction === 'desc'}"/>`;
    const link = `<fetch><entity name="x_item"><attribute name="x_name"/><link-entity name="x_part" from="x_item" to="x_itemid" alias="p"><attribute name="x_name"/>${order}</link-entity></entity></fetch>`;
    const linked = await read('none', `x_items?fetchXml=${q(link)}`);
    assert.deepEqual(
      linked.value.map((row) => row['p.x_name']),
      ['K1', 'K2', 'K3', 'K4'],
    );
  }
});

test('a caller whose profile reads the column gets the answers of an administrator', async () => {
  for (const who of ['reader', 'admin']) {
    assert.deepEqual(await itemsWhere(who, "not x_parts/any(p:p/x_secret eq 'Alpha')"), ['I2', 'I3', 'I4'], who);
    assert.deepEqual(await itemsWhere(who, "x_parts/all(p:p/x_secret ne 'Alpha')"), ['I2', 'I3'], who);
    assert.deepEqual(
      await applied(who, 'groupby((x_secret),aggregate($count as n))'),
      [{ n: 2 }, { x_secret: 'Alpha', n: 1 }, { x_secret: 'Beta', n: 1 }],
      who,
    );
    assert.deepEqual(await applied(who, 'aggregate(x_secret with countdistinct as n)'), [{ n: 2 }], who);
    const rows = await childrenOf(who, '$select=x_name,x_secret;$orderby=x_secret desc');
    assert.deepEqual(
      rows[0].x_parts.map((row) => [row.x_name, row.x_secret]),
      [
        ['K1', 'Alpha'],
        ['K2', null],
      ],
      who,
    );
  }
});

// @test-kind contract: Learn, "Aggregate data by using FetchXML": count is the number of rows, a distinct countcolumn the unique values with data
test('FetchXML count and distinct countcolumn over a hidden column follow their definitions', async () => {
  const of = (attributes) => aggregated('none', `<attribute name="x_secret" alias="n" ${attributes}/>`);
  assert.deepEqual(await of('aggregate="count"'), [{ n: 4 }]);
  assert.deepEqual(await of('aggregate="countcolumn" distinct="true"'), [{ n: 0 }]);
});

// @test-kind unproven: a null in a column that is not hidden is not recorded inside any and all and keeps the local answer
test('a stored null in a readable column leaves any and all unknown', async () => {
  assert.deepEqual(await itemsWhere('none', "not x_parts/any(p:p/x_note gt 'A')"), ['I4']);
  assert.deepEqual(await itemsWhere('none', "x_parts/all(p:p/x_note gt 'A')"), []);
});

// @test-kind security: an aggregate that no recording answers stays refused over a hidden column, also for a caller who reads some of its rows through a field share
test('the other aggregates over a hidden column stay refused', async () => {
  const refused = async (who, route) => {
    const { status, body } = await organization.call(who, 'GET', route);
    assert.equal(status, 403, `${who} ${route}: ${JSON.stringify(body)}`);
    assert.equal(body.error.code, '0x8004f508', route);
  };
  for (const method of ['min', 'max'])
    await refused('none', `x_parts?$apply=${q(`aggregate(x_secret with ${method} as n)`)}`);
  await refused('none', `x_parts?$apply=${q('groupby((x_secret))')}&$orderby=x_secret`);
  await refused(
    'none',
    `x_parts?fetchXml=${q('<fetch aggregate="true"><entity name="x_part"><attribute name="x_secret" alias="n" aggregate="max"/></entity></fetch>')}`,
  );
  const { store } = organization;
  const [profile] = plain(
    (
      await read(
        'admin',
        `systemusers(${userOf('reader')})/Microsoft.Dynamics.CRM.RetrievePrincipalAttributePrivileges()`,
      )
    ).AttributePrivileges,
  );
  await store.transact(() => {
    store.state.tables.principalobjectattributeaccess.push({
      principalobjectattributeaccessid: id('a4'),
      objectid: { id: id(30), logical_name: 'x_part' },
      attributeid: profile.AttributeId,
      principalid: { id: userOf('shared'), logical_name: 'systemuser' },
      readaccess: true,
      updateaccess: false,
    });
  });
  const own = await read('shared', 'x_parts?$select=x_name,x_secret');
  assert.deepEqual(
    own.value.map((row) => row.x_secret),
    ['Alpha', null, null, null],
  );
  await refused('shared', `x_parts?$apply=${q('groupby((x_secret))')}`);
});
