// @test-kind security: a caller learns nothing about a secured column it cannot read or reads masked, on any query path
// Column security on every query path: a navigation, lambda, $expand option, $apply step or FetchXML link-entity/root
// condition, order or aggregate over a secured column must not tell a right guess from a wrong one. Hidden columns (no read
// permission) evaluate as null; a condition written on a masked column (read with a masking rule, no unmask) is refused with
// 400 0x80041155 (CannotFilterOnMaskedAttribute). A masked reader does learn stored values where Dataverse lets them: a
// condition through a lookup or any(), an order, a group and distinct rows (recorded 2026-12-24, two runs:
// dataverse-masked-queries-recorded.test.mjs). The answers show the masks there too. The lookups here
// are not secured, so joins still work (a secured one: dataverse-hidden-lookups-recorded.test.mjs). CUST is a System
// Customizer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, CUST, readFixture } from './read-projection-fixture.mjs';
import { localOrganizationService } from '../lib/local-organization-service.mjs';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';

const ITEM = '77777777-7777-4777-8777-000000000001',
  ITEM2 = '77777777-7777-4777-8777-000000000003';
const CHILD = '77777777-7777-4777-8777-000000000002',
  CHILD2 = '77777777-7777-4777-8777-000000000004';
const SECRET = 'TOP-SECRET-123',
  CSECRET = 'CHILD-SECRET-9',
  WRONG = 'WRONG-GUESS-00';
const mappings = {
  x_item: {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    relationships: { x_item_children: { entity: 'x_child', from: 'x_itemid', to: 'x_itemid', many: true } },
    fields: {
      x_name: { dataverseType: 'nvarchar' },
      x_secret: { dataverseType: 'nvarchar', columnMetadata: { isSecured: true } },
    },
  },
  x_child: {
    logicalName: 'x_child',
    entitySet: 'x_children',
    idColumn: 'x_childid',
    nameColumn: 'x_name',
    relationships: { x_itemid: { entity: 'x_item', from: 'x_itemid', to: 'x_itemid', many: false } },
    fields: {
      x_name: { dataverseType: 'nvarchar' },
      x_itemid: { dataverseType: 'lookup' },
      x_csecret: { dataverseType: 'nvarchar', columnMetadata: { isSecured: true } },
    },
  },
};
const tables = {
  x_item: [
    { x_itemid: ITEM, x_name: 'A', x_secret: SECRET, statecode: 0, statuscode: 1 },
    { x_itemid: ITEM2, x_name: 'B', x_secret: 'AAA-LOW', statecode: 0, statuscode: 1 },
  ],
  x_child: [
    {
      x_childid: CHILD,
      x_name: 'C1',
      x_itemid: { id: ITEM, logical_name: 'x_item' },
      x_csecret: CSECRET,
      statecode: 0,
      statuscode: 1,
    },
    {
      x_childid: CHILD2,
      x_name: 'C2',
      x_itemid: { id: ITEM2, logical_name: 'x_item' },
      x_csecret: 'ZZZ',
      statecode: 0,
      statuscode: 1,
    },
  ],
};

// masked: CUST reads both secrets (canread 4, canreadunmasked 0) and a rule masks every character; hidden: no profile.
async function setup(t, mode) {
  const f = await readFixture(t, { mappings, tables });
  if (mode === 'masked') {
    const { store } = f;
    const user = store.state.tables.systemuser.find((row) => String(row.applicationid ?? '').toLowerCase() === CUST);
    const PROFILE = '77777777-7777-4777-8777-0000000000a1',
      RULE = '77777777-7777-4777-8777-0000000000b1';
    await store.transact(() => {
      store.state.tables.fieldsecurityprofile.push({ fieldsecurityprofileid: PROFILE, name: 'Invented profile' });
      store.state.tables.systemuserprofiles.push({
        systemuserprofileid: '77777777-7777-4777-8777-0000000000a2',
        systemuserid: { id: user.systemuserid },
        fieldsecurityprofileid: { id: PROFILE },
      });
      for (const [entity, column, n] of [
        ['x_item', 'x_secret', 'a3'],
        ['x_child', 'x_csecret', 'a4'],
      ])
        store.state.tables.fieldpermission.push({
          fieldpermissionid: `77777777-7777-4777-8777-0000000000${n}`,
          fieldsecurityprofileid: { id: PROFILE },
          entityname: entity,
          attributelogicalname: column,
          cancreate: 0,
          canread: 4,
          canupdate: 0,
          canreadunmasked: 0,
        });
      (store.state.tables.maskingrule ??= []).push({
        maskingruleid: RULE,
        name: 'x_InventedAll',
        regularexpression: '.',
        maskedcharacter: '*',
      });
      (store.state.tables.attributemaskingrule ??= []).push(
        {
          attributemaskingruleid: '77777777-7777-4777-8777-0000000000b2',
          entityname: 'x_item',
          attributelogicalname: 'x_secret',
          maskingruleid: { id: RULE, logical_name: 'maskingrule' },
        },
        {
          attributemaskingruleid: '77777777-7777-4777-8777-0000000000b3',
          entityname: 'x_child',
          attributelogicalname: 'x_csecret',
          maskingruleid: { id: RULE, logical_name: 'maskingrule' },
        },
      );
    });
  }
  // The answer as status and body, with the guess itself (echoed in next links) blanked out.
  const answer = async (path, guess = '') => {
    const response = await f.request('GET', path, undefined, {}, CUST);
    const text = await response.text();
    return {
      status: response.status,
      body: guess ? text.replaceAll(encodeURIComponent(guess), '?').replaceAll(guess, '?') : text,
    };
  };
  return { ...f, answer };
}

const q = encodeURIComponent;
const fx = (set, xml) => `/${set}?fetchXml=${q(xml)}`;
// [name, guess the right value is, build(guess)]
const GUESSES = [
  ['$filter navigation', SECRET, (g) => `/x_children?$select=x_name&$filter=${q(`x_itemid/x_secret eq '${g}'`)}`],
  [
    '$filter lambda any',
    CSECRET,
    (g) => `/x_items?$select=x_name&$filter=${q(`x_item_children/any(c:c/x_csecret eq '${g}')`)}`,
  ],
  [
    '$filter lambda all',
    CSECRET,
    (g) => `/x_items?$select=x_name&$filter=${q(`x_item_children/all(c:c/x_csecret ne '${g}')`)}`,
  ],
  [
    '$expand $filter',
    CSECRET,
    (g) => `/x_items?$select=x_name&$expand=${q(`x_item_children($select=x_name;$filter=x_csecret eq '${g}')`)}`,
  ],
  [
    '$expand then navigation $filter',
    SECRET,
    (g) =>
      `/x_children?$select=x_name&$expand=${q('x_itemid($select=x_name)')}&$filter=${q(`x_itemid/x_secret eq '${g}'`)}`,
  ],
  [
    '$apply navigation filter',
    SECRET,
    (g) => `/x_children?$apply=${q(`filter(x_itemid/x_secret eq '${g}')/aggregate($count as n)`)}`,
  ],
  ['$filter root', SECRET, (g) => `/x_items?$select=x_name&$filter=${q(`x_secret eq '${g}'`)}`],
  [
    'FetchXML root condition',
    SECRET,
    (g) =>
      fx(
        'x_items',
        `<fetch><entity name="x_item"><attribute name="x_name"/><filter><condition attribute="x_secret" operator="eq" value="${g}"/></filter></entity></fetch>`,
      ),
  ],
  [
    'FetchXML link-entity condition',
    SECRET,
    (g) =>
      fx(
        'x_children',
        `<fetch><entity name="x_child"><attribute name="x_name"/><link-entity name="x_item" from="x_itemid" to="x_itemid" alias="p"><filter><condition attribute="x_secret" operator="eq" value="${g}"/></filter></link-entity></entity></fetch>`,
      ),
  ],
  [
    'FetchXML entityname condition',
    SECRET,
    (g) =>
      fx(
        'x_children',
        `<fetch><entity name="x_child"><attribute name="x_name"/><link-entity name="x_item" from="x_itemid" to="x_itemid" alias="p"/><filter><condition entityname="p" attribute="x_secret" operator="eq" value="${g}"/></filter></entity></fetch>`,
      ),
  ],
];
const linkOrder = (descending) =>
  fx(
    'x_children',
    `<fetch><entity name="x_child"><attribute name="x_name"/><link-entity name="x_item" from="x_itemid" to="x_itemid" alias="p"><order attribute="x_secret" descending="${descending}"/></link-entity></entity></fetch>`,
  );

test('a hidden column on a navigation, lambda, $expand, $apply or FetchXML path cannot tell a right guess from a wrong one', async (t) => {
  const f = await setup(t, 'hidden');
  for (const [name, right, build] of GUESSES) {
    const a = await f.answer(build(right), right),
      b = await f.answer(build(WRONG), WRONG);
    assert.equal(a.status, 200, `${name}: ${a.body}`);
    assert.deepEqual(a, b, name);
    assert.doesNotMatch(a.body, /TOP-SECRET|CHILD-SECRET|AAA-LOW/, name);
  }
  assert.deepEqual(await f.answer(linkOrder(false)), await f.answer(linkOrder(true)), 'FetchXML link-entity order');
  // The lookup is not secured: the child still reaches its parent.
  const joined = JSON.parse(
    (await f.answer(`/x_children?$select=x_name&$expand=${q('x_itemid($select=x_name)')}&$orderby=x_name`)).body,
  );
  assert.deepEqual(
    joined.value.map((row) => [row.x_name, row.x_itemid?.x_name]),
    [
      ['C1', 'A'],
      ['C2', 'B'],
    ],
  );
});

// @test-kind security: a group of a hidden column of a lookup is one group without a value (Dataverse Web API, recorded 2026-12-23, two runs); an extreme of it, in $apply and in a FetchXML link-entity, has the refusal of every caller (recorded 2026-12-24, two runs with different hidden values)
test('a navigation groupby over a hidden column shows no value and an aggregate answers the refusal of every caller', async (t) => {
  const f = await setup(t, 'hidden');
  const grouped = await f.answer(`/x_children?$apply=${q('groupby((x_itemid/x_secret))')}`);
  assert.equal(grouped.status, 200, grouped.body);
  assert.deepEqual(JSON.parse(grouped.body).value, [{}]);
  for (const [path, code] of [
    [`/x_children?$apply=${q('groupby((x_name),aggregate(x_itemid/x_secret with max as m))')}`, '0x80041103'],
    [
      fx(
        'x_children',
        '<fetch aggregate="true"><entity name="x_child"><link-entity name="x_item" from="x_itemid" to="x_itemid" alias="p"><attribute name="x_secret" aggregate="max" alias="m"/></link-entity></entity></fetch>',
      ),
      '0x8004112f',
    ],
  ]) {
    const { status, body } = await f.answer(path);
    assert.equal(status, 400, `${path}: ${body}`);
    assert.equal(JSON.parse(body).error.code, code);
    assert.doesNotMatch(body, /TOP-SECRET|AAA-LOW/);
  }
});

// The guesses that Dataverse answers with the rows that hold the value (recorded 2026-12-24, two runs).
const ANSWERED_GUESSES = new Set(['$filter navigation', '$filter lambda any', '$expand then navigation $filter']);

test('a masked column answers 400 0x80041155 for any guess in a condition, and its mask everywhere else', async (t) => {
  const f = await setup(t, 'masked');
  const refused = async (path, guess, code = '0x80041155') => {
    const { status, body } = await f.answer(path, guess);
    assert.equal(status, 400, `${path}: ${body}`);
    assert.equal(JSON.parse(body).error.code, code, path);
    return body;
  };
  const answered = async (path, guess) => {
    const { status, body } = await f.answer(path, guess);
    assert.equal(status, 200, `${path}: ${body}`);
    assert.doesNotMatch(body, /TOP-SECRET|CHILD-SECRET|AAA-LOW|ZZZ/, path);
    return JSON.parse(body).value;
  };
  for (const [name, right, build] of GUESSES)
    if (ANSWERED_GUESSES.has(name)) {
      assert.equal((await answered(build(right), right)).length, 1, name);
      assert.equal((await answered(build(WRONG), WRONG)).length, 0, name);
    } else assert.equal(await refused(build(right), right), await refused(build(WRONG), WRONG), name);
  assert.deepEqual(
    (await answered(linkOrder(false))).map((row) => row.x_name),
    ['C2', 'C1'],
  );
  // The minimum and maximum of a text are refused for its type, whoever asks.
  for (const apply of [
    'aggregate(x_secret with max as m)',
    'aggregate(x_secret with min as m)',
    'groupby((x_name),aggregate(x_secret with max as m))',
  ])
    await refused(`/x_items?$apply=${q(apply)}`, '', '0x8004112f');
  await refused(
    fx(
      'x_items',
      '<fetch aggregate="true"><entity name="x_item"><attribute name="x_secret" aggregate="max" alias="m"/></entity></fetch>',
    ),
    '',
    '0x8004112f',
  );
  const masks = (rows, key) => rows.map((row) => row[key]).sort();
  const both = ['*'.repeat('AAA-LOW'.length), '*'.repeat(SECRET.length)];
  assert.deepEqual(masks(await answered(`/x_items?$apply=${q('groupby((x_secret))')}`), 'x_secret'), both);
  assert.deepEqual(
    masks(await answered(`/x_children?$apply=${q('groupby((x_itemid/x_secret))')}`), 'x_item_x_secret'),
    both,
  );
  await answered(`/x_items?$select=x_name&$expand=${q('x_item_children($select=x_name;$orderby=x_csecret)')}`);
  const grouped = await answered(
    fx(
      'x_items',
      '<fetch aggregate="true"><entity name="x_item"><attribute name="x_secret" groupby="true" alias="g"/><attribute name="x_itemid" aggregate="count" alias="n"/></entity></fetch>',
    ),
  );
  assert.deepEqual(masks(grouped, 'g'), both);
});

test('a FetchXML presence count over a masked column answers the mask of the count', async (t) => {
  const f = await setup(t, 'masked');
  const counted = await f.answer(
    fx(
      'x_items',
      '<fetch aggregate="true"><entity name="x_item"><attribute name="x_secret" aggregate="countcolumn" alias="n"/></entity></fetch>',
    ),
  );
  assert.equal(JSON.parse(counted.body).value[0].n, '*');
});

test('FetchXML distinct over a masked column answers a masked row per stored value', async (t) => {
  const f = await setup(t, 'masked');
  for (const inner of ['<attribute name="x_secret"/>', '<all-attributes/>']) {
    const { status, body } = await f.answer(
      fx('x_items', `<fetch distinct="true"><entity name="x_item">${inner}</entity></fetch>`),
    );
    assert.equal(status, 200, body);
    assert.doesNotMatch(body, /TOP-SECRET|AAA-LOW/);
    assert.deepEqual(
      JSON.parse(body)
        .value.map((row) => row.x_secret.length)
        .sort((a, b) => a - b),
      ['AAA-LOW'.length, SECRET.length],
    );
  }
  assert.equal(
    (
      await f.answer(
        fx('x_items', '<fetch distinct="true"><entity name="x_item"><attribute name="x_name"/></entity></fetch>'),
      )
    ).status,
    200,
  );
});

test('the SDK service applies the same rules: masked conditions answer 0x80041155, hidden ones cannot tell a guess', async (t) => {
  const service = (f) => {
    const user = f.store.state.tables.systemuser.find((row) => String(row.applicationid ?? '').toLowerCase() === CUST);
    return localOrganizationService(f.store, {
      userId: user.systemuserid,
      evidence: 'invented FLS test',
      grants: [
        { entity: 'x_item', operations: ['read'] },
        { entity: 'x_child', operations: ['read'] },
      ],
    });
  };
  const condition = (g) =>
    `<fetch><entity name="x_child"><attribute name="x_name"/><link-entity name="x_item" from="x_itemid" to="x_itemid" alias="p"><filter><condition attribute="x_secret" operator="eq" value="${g}"/></filter></link-entity></entity></fetch>`;
  const masked = service(await setup(t, 'masked'));
  const refused = (run) => assert.throws(run, (e) => e.status === 400 && e.details?.innerCode === '0x80041155');
  for (const g of [SECRET, WRONG]) {
    refused(() => masked.fetch(condition(g)));
    refused(() => masked.query('x_item', { $select: 'x_name', $filter: `x_secret eq '${g}'` }));
  }
  // As on the Web API, an order and distinct rows run on the stored values, and a maximum of a text is refused for its type.
  const secrets = (rows) => rows.map((row) => row.x_secret);
  const both = ['*'.repeat('AAA-LOW'.length), '*'.repeat(SECRET.length)];
  assert.deepEqual(secrets(masked.query('x_item', { $select: 'x_name,x_secret', $orderby: 'x_secret' }).value), both);
  assert.throws(
    () =>
      masked.fetch(
        '<fetch aggregate="true"><entity name="x_item"><attribute name="x_secret" aggregate="max" alias="m"/></entity></fetch>',
      ),
    (e) => e.status === 400 && e.details?.innerCode === '0x8004112f',
  );
  const distinct = masked.fetch(
    '<fetch distinct="true"><entity name="x_item"><attribute name="x_secret"/></entity></fetch>',
  );
  assert.deepEqual(secrets(distinct.entities).sort(), both);
  const hidden = service(await setup(t, 'hidden'));
  const names = (answer) => JSON.stringify((answer.entities ?? answer.value).map((row) => row.x_name));
  assert.equal(names(hidden.fetch(condition(SECRET))), names(hidden.fetch(condition(WRONG))));
  assert.equal(
    names(hidden.query('x_item', { $select: 'x_name', $filter: `x_secret eq '${SECRET}'` })),
    names(hidden.query('x_item', { $select: 'x_name', $filter: `x_secret eq '${WRONG}'` })),
  );
});

// One FetchXML reader: the column-security rule reads the same decoded document the engine runs, so character references,
// attribute order and whitespace cannot spell a masked column past it. CDATA is not FetchXML the engine accepts; both
// guesses still answer alike.
const SPELLINGS = [
  (g) => `<condition attribute="x&#95;secret" operator="eq" value="${g}"/>`,
  (g) => `<condition attribute="x&#x5F;secret" operator="eq" value="${g}"/>`,
  (g) => `<condition attribute="x_secr&#101;t" operator="eq" value="${g}"/>`,
  (g) => `<condition operator="eq" value="${g}" attribute="x_secret"/>`,
  (g) => `<condition\n  attribute = 'x_secret'\toperator='eq'  value='${g}' />`,
  (g) => `<condition attribute="x_secret" operator="eq"><value><![CDATA[${g}]]></value></condition>`,
  (g) => `<condition attribute="x_secret" operator="in"><value>${g}</value><value>&#65;</value></condition>`,
];
const spelled = (inner) =>
  `<fetch><entity name="x_item"><attribute name="x_name"/><filter>${inner}</filter></entity></fetch>`;
const ENCODED_AGGREGATES = [
  '<fetch aggregate="true"><entity name="x_item"><attribute name="x&#95;secret" aggregate="max" alias="m"/></entity></fetch>',
  '<fetch aggregate="true"><entity name="x_item"><attribute alias="g" groupby="true" name="x&#x5f;secret"/><attribute name="x_name" aggregate="count" alias="n"/></entity></fetch>',
];
const custUser = (f) =>
  f.store.state.tables.systemuser.find((row) => String(row.applicationid ?? '').toLowerCase() === CUST);

test('an entity-encoded or respelled FetchXML condition on a masked column is refused on the Web API, the SDK and List rows', async (t) => {
  const f = await setup(t, 'masked');
  const principal = {
    userId: custUser(f).systemuserid,
    evidence: 'invented FLS test',
    grants: [{ entity: 'x_item', operations: ['read'] }],
  };
  const sdk = localOrganizationService(f.store, principal);
  const connectors = createConnectorRuntime({ store: f.store });
  const outcome = async (run) => {
    try {
      return { ok: JSON.stringify(await run()) };
    } catch (error) {
      return { status: error.status, code: error.details?.innerCode ?? error.code };
    }
  };
  for (const spell of SPELLINGS) {
    const answers = [];
    for (const g of [SECRET, WRONG]) {
      const xml = spelled(spell(g));
      answers.push([
        await f.answer(fx('x_items', xml), g),
        await outcome(() => sdk.fetch(xml)),
        await outcome(() =>
          connectors.invoke({
            connectorId: 'shared_commondataserviceforapps',
            operationId: 'ListRecords',
            parameters: { entityName: 'x_items', fetchXml: xml },
            context: { principal },
          }),
        ),
      ]);
    }
    assert.deepEqual(answers[0], answers[1], spell('?'));
    const [web, viaSdk, viaList] = answers[0];
    assert.notEqual(web.status, 200, `${spell('?')}: ${web.body}`);
    assert.equal(viaSdk.ok, undefined, spell('?'));
    assert.equal(viaList.ok, undefined, spell('?'));
    if (!/CDATA/.test(spell('?')))
      assert.deepEqual(
        [JSON.parse(web.body).error.code, viaSdk.code, viaList.code],
        ['0x80041155', '0x80041155', '0x80041155'],
        spell('?'),
      );
  }
  const [extreme, group] = ENCODED_AGGREGATES;
  assert.equal(JSON.parse((await f.answer(fx('x_items', extreme))).body).error.code, '0x8004112f');
  assert.equal((await outcome(() => sdk.fetch(extreme))).code, '0x8004112f');
  for (const xml of [
    group,
    '<fetch distinct="true"><entity name="x_item"><attribute name="x&#95;secret"/></entity></fetch>',
  ])
    for (const text of [(await f.answer(fx('x_items', xml))).body, (await outcome(() => sdk.fetch(xml))).ok]) {
      assert.match(text, /"\*{14}"/, xml);
      assert.doesNotMatch(text, /TOP-SECRET|AAA-LOW/, xml);
    }
});

// @test-kind security: the Web API answers a group of a hidden column as one group without a value (recorded 2026-12-23, two runs) and refuses the maximum of a text by its type for every caller (recorded 2026-12-23, two runs); a plug-in gets the same answers (recorded 2026-12-24, two runs)
test('an entity-encoded FetchXML aggregate on a hidden column answers the same as the plain spelling', async (t) => {
  const f = await setup(t, 'hidden');
  const sdk = localOrganizationService(f.store, {
    userId: custUser(f).systemuserid,
    evidence: 'invented FLS test',
    grants: [{ entity: 'x_item', operations: ['read'] }],
  });
  for (const xml of ENCODED_AGGREGATES) {
    const web = await f.answer(fx('x_items', xml));
    if (xml.includes('groupby')) {
      assert.equal(web.status, 200, web.body);
      assert.deepEqual(JSON.parse(web.body).value, [{ n: 2 }]);
      assert.deepEqual(sdk.fetch(xml).entities, [{ n: 2 }]);
    } else {
      assert.equal(web.status, 400, web.body);
      assert.equal(JSON.parse(web.body).error.code, '0x8004112f');
      assert.throws(
        () => sdk.fetch(xml),
        (e) => e.status === 400 && e.details?.innerCode === '0x8004112f',
      );
    }
  }
});

test('InitializeFrom and ExportRetainedData answer masked values and refuse a masked FetchXML operand', async (t) => {
  const f = await setup(t, 'masked');
  const MAP = '77777777-7777-4777-8777-0000000000c1';
  await f.store.transact(() => {
    (f.store.state.tables.entitymap ??= []).push({
      entitymapid: MAP,
      sourceentityname: 'x_item',
      targetentityname: 'x_child',
    });
    (f.store.state.tables.attributemap ??= []).push({
      attributemapid: '77777777-7777-4777-8777-0000000000c2',
      entitymapid: { id: MAP },
      sourceattributename: 'x_secret',
      targetattributename: 'x_csecret',
    });
    f.store.state.dataverse = {
      ...(f.store.state.dataverse ?? {}),
      retained: { x_item: [{ x_itemid: ITEM, x_name: 'Archived', x_secret: SECRET }] },
    };
  });
  const moniker = q(JSON.stringify({ '@odata.id': `x_items(${ITEM})` }));
  const initialized = await f.answer(
    `/InitializeFrom(EntityMoniker=@p0,TargetEntityName=@p1,TargetFieldType=@p2)?@p0=${moniker}&@p1='x_child'&@p2='All'`,
  );
  assert.equal(initialized.status, 200, initialized.body);
  assert.equal(JSON.parse(initialized.body).x_csecret, '*'.repeat(SECRET.length));
  const exportOf = async (xml) => {
    const response = await f.request('POST', '/ExportRetainedData', { FetchXml: xml, LayoutXml: '' }, {}, CUST);
    return { status: response.status, body: await response.text() };
  };
  const exported = await exportOf(
    '<fetch datasource="retained"><entity name="x_item"><attribute name="x_name"/><attribute name="x_secret"/></entity></fetch>',
  );
  assert.equal(exported.status, 200, exported.body);
  const id = JSON.parse(exported.body).ExportedExcelId;
  const held = f.store.state.tables.retaineddataexcel.find((row) => row.retaineddataexcelid === id).excelcontent;
  const workbook = Buffer.from(f.store.state.dataverse.files[held].data, 'base64').toString();
  assert.match(workbook, /Archived/);
  assert.doesNotMatch(workbook, /TOP-SECRET/);
  const filtered = (guess) =>
    spelled(`<condition attribute="x&#95;secret" operator="eq" value="${guess}"/>`).replace(
      '<fetch>',
      '<fetch datasource="retained">',
    );
  const right = await exportOf(filtered(SECRET));
  const wrong = await exportOf(filtered(WRONG));
  assert.equal(right.status, 400, right.body);
  assert.equal(JSON.parse(right.body).error.code, '0x80041155');
  assert.deepEqual(right, wrong);
});

test('ExecuteCosmosSqlQuery refuses every query of a table with a secured column, whoever asks', async (t) => {
  const elastic = {
    x_el: {
      logicalName: 'x_el',
      entitySet: 'x_els',
      idColumn: 'x_elid',
      nameColumn: 'x_name',
      tableType: 'Elastic',
      fields: {
        x_name: { dataverseType: 'nvarchar' },
        partitionid: { dataverseType: 'nvarchar' },
        x_secret: { dataverseType: 'nvarchar', columnMetadata: { isSecured: true } },
      },
    },
  };
  const f = await readFixture(t, {
    mappings: elastic,
    tables: { x_el: [{ x_elid: ITEM, x_name: 'A', partitionid: 'p', x_secret: SECRET, statecode: 0, statuscode: 1 }] },
  });
  const PROFILE = '77777777-7777-4777-8777-0000000000a1',
    RULE = '77777777-7777-4777-8777-0000000000b1';
  await f.store.transact(() => {
    f.store.state.tables.fieldsecurityprofile.push({ fieldsecurityprofileid: PROFILE, name: 'Invented profile' });
    f.store.state.tables.systemuserprofiles.push({
      systemuserprofileid: '77777777-7777-4777-8777-0000000000a2',
      systemuserid: { id: custUser(f).systemuserid },
      fieldsecurityprofileid: { id: PROFILE },
    });
    f.store.state.tables.fieldpermission.push({
      fieldpermissionid: '77777777-7777-4777-8777-0000000000a3',
      fieldsecurityprofileid: { id: PROFILE },
      entityname: 'x_el',
      attributelogicalname: 'x_secret',
      cancreate: 0,
      canread: 4,
      canupdate: 0,
      canreadunmasked: 0,
    });
    (f.store.state.tables.maskingrule ??= []).push({
      maskingruleid: RULE,
      name: 'x_InventedAll',
      regularexpression: '.',
      maskedcharacter: '*',
    });
    (f.store.state.tables.attributemaskingrule ??= []).push({
      attributemaskingruleid: '77777777-7777-4777-8777-0000000000b2',
      entityname: 'x_el',
      attributelogicalname: 'x_secret',
      maskingruleid: { id: RULE, logical_name: 'maskingrule' },
    });
  });
  const cosmos = async (sql, caller = CUST) => {
    const query = new URLSearchParams({ '@p0': `'${sql.replaceAll("'", "''")}'`, '@p1': "'x_el'" });
    const response = await f.request(
      'GET',
      `/ExecuteCosmosSqlQuery(QueryText=@p0,EntityLogicalName=@p1)?${query}`,
      undefined,
      {},
      caller,
    );
    return { status: response.status, body: await response.text() };
  };
  // Recorded 2026-12-24 in two runs, for the masked reader and the System Administrator: a masked column in the list or as an
  // operand, a query of an unsecured column alone and count(1) have one refusal, before the text of the query is read.
  const queries = [
    'SELECT c.props.x_name, c.props.x_secret FROM c',
    'SELECT c.props.x_name FROM c',
    'SELECT * FROM c',
    'SELECT COUNT(1) FROM c',
    'SELECT c.props.x_name FROM c ORDER BY c.props.x_secret DESC',
    `SELECT c.props.x_name FROM c WHERE c.props.x_secret = '${SECRET}'`,
    `SELECT c.props.x_name FROM c WHERE c.props.x_secret = '${WRONG}'`,
  ];
  const assertRefused = async () => {
    for (const caller of [CUST, ADMIN])
      for (const sql of queries) {
        const { status, body } = await cosmos(sql, caller);
        assert.equal(status, 400, body);
        const { error } = JSON.parse(body);
        assert.equal(error.code, '0x8009724b', sql);
        assert.equal(error.message, 'ExecuteCosmosSqlQuery is not supported for entities with secured attributes.');
      }
  };
  await assertRefused();
  // The rule does not matter: the column stays secured without it.
  await f.store.transact(() => {
    f.store.state.tables.attributemaskingrule = [];
  });
  await assertRefused();
  // Without a secured column both callers get the documents. A column no read returns stays null in them.
  await f.store.transact(() => {
    f.store.state.mappings.x_el.fields.x_secret = { dataverseType: 'nvarchar' };
    f.store.state.mappings.x_el.fields.x_name = { dataverseType: 'nvarchar', validForRead: false };
  });
  for (const caller of [CUST, ADMIN]) {
    const { status, body } = await cosmos('SELECT c.props.x_name, c.props.x_secret FROM c', caller);
    assert.equal(status, 200, body);
    assert.deepEqual(JSON.parse(JSON.parse(body).Result), [{ x_name: null, x_secret: SECRET }]);
    assert.equal((await cosmos("SELECT c.props.x_secret FROM c WHERE c.props.x_name = 'A'", caller)).status, 400);
  }
});
