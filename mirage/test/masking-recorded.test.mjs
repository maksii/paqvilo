// @test-kind observation: the expected values are the answers of Dataverse in a managed environment, recorded 2026-12-22, two runs
// Masked text and whole numbers on the Web API and TDS, the columns a masking rule can be linked to and the update of
// canreadunmasked. Invented schema and values, loopback only.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createSelfSignedCertificate } from '../lib/dataverse-tls.mjs';
import { readTdsReply, tdsLogin, tdsQuery } from './support/tds-client.mjs';
import { APPS, startSecuredOrganization } from './support/secured-reads.mjs';

const id = (n) => `77777777-7777-4777-8777-0000000000${n}`;
const secured = (dataverseType) => ({ dataverseType, columnMetadata: { isSecured: true } });
const FORMATTED = '@OData.Community.Display.V1.FormattedValue';
const ROWS = [
  { x_itemid: id('01'), x_name: 'A', x_qty: 1234, x_code: 'A-123', x_same: 1234, x_zero: 1234, x_plain: 1234 },
  { x_itemid: id('02'), x_name: 'B', x_qty: 94, x_code: 'B-456', x_same: 94, x_zero: 94, x_plain: 94 },
  { x_itemid: id('03'), x_name: 'C', x_qty: null, x_code: null, x_same: null, x_zero: null, x_plain: null },
];
const RULES = {
  x_qty: { regularexpression: String.raw`\d`, maskedcharacter: '*' },
  x_code: { regularexpression: String.raw`\d`, maskedcharacter: '*' },
  x_same: { regularexpression: '[a-z]', maskedcharacter: '*' },
  x_zero: { regularexpression: String.raw`\d`, maskedcharacter: '0' },
};
const COLUMNS = Object.keys(RULES);
// Each reader has its own application, all with the same role; the number is canreadunmasked.
const READERS = { none: 0, one: 1, all: 3 };
const EVERYONE = [...Object.keys(READERS), 'admin'];
const appId = (n) => `88888888-8888-4888-8888-88888888888${n}`;
const apps = {
  admin: APPS.admin,
  none: { appId: appId(0), role: 'System Customizer' },
  one: { appId: appId(1), role: 'System Customizer' },
  all: { appId: appId(3), role: 'System Customizer' },
};

let organization, certificate;
before(async () => {
  certificate = createSelfSignedCertificate();
  organization = await startSecuredOrganization({
    envPrefix: 'PAQ_MASKING_RECORDED',
    apps,
    tls: certificate,
    mappings: {
      x_item: {
        logicalName: 'x_item',
        entitySet: 'x_items',
        idColumn: 'x_itemid',
        nameColumn: 'x_name',
        fields: {
          x_name: { dataverseType: 'nvarchar' },
          x_plain: { dataverseType: 'int' },
          x_qty: secured('int'),
          x_code: secured('nvarchar'),
          x_same: secured('int'),
          x_zero: secured('int'),
          x_notes: secured('ntext'),
          x_amount: secured('money'),
          x_rate: secured('decimal'),
          x_ratio: secured('float'),
        },
      },
      x_part: {
        logicalName: 'x_part',
        entitySet: 'x_parts',
        idColumn: 'x_partid',
        nameColumn: 'x_name',
        relationships: { x_itemid: { entity: 'x_item', from: 'x_itemid', to: 'x_itemid', many: false } },
        fields: { x_name: { dataverseType: 'nvarchar' }, x_itemid: { dataverseType: 'lookup' } },
      },
    },
  });
  await organization.store.transact(() => {
    const { tables } = organization.store.state;
    tables.x_item = ROWS.map((row) => ({ ...row, statecode: 0, statuscode: 1 }));
    tables.x_part = [
      {
        x_partid: id('a1'),
        x_name: 'P',
        x_itemid: { id: id('01'), logical_name: 'x_item' },
        statecode: 0,
        statuscode: 1,
      },
    ];
    tables.maskingrule = COLUMNS.map((column, n) => ({
      maskingruleid: id(`b${n}`),
      name: `x_Rule${n}`,
      ...RULES[column],
    }));
    tables.attributemaskingrule = COLUMNS.map((attributelogicalname, n) => ({
      attributemaskingruleid: id(`c${n}`),
      entityname: 'x_item',
      attributelogicalname,
      maskingruleid: { id: id(`b${n}`), logical_name: 'maskingrule' },
    }));
    for (const [name, canreadunmasked] of Object.entries(READERS)) {
      const user = tables.systemuser.find((row) => String(row.applicationid ?? '').toLowerCase() === apps[name].appId);
      const profile = { id: id(`d${canreadunmasked}`) };
      tables.fieldsecurityprofile.push({ fieldsecurityprofileid: profile.id, name });
      tables.systemuserprofiles.push({
        systemuserprofileid: id(`e${canreadunmasked}`),
        systemuserid: { id: user.systemuserid },
        fieldsecurityprofileid: profile,
      });
      for (const [n, attributelogicalname] of COLUMNS.entries())
        tables.fieldpermission.push({
          fieldpermissionid: id(`${n + 1}${canreadunmasked}`),
          fieldsecurityprofileid: profile,
          entityname: 'x_item',
          attributelogicalname,
          canread: 4,
          cancreate: 0,
          canupdate: 0,
          canreadunmasked,
        });
    }
  });
});
after(() => organization.close());

async function get(who, path, prefer = 'odata.include-annotations="*"') {
  const response = await fetch(`${organization.transport.origin}/api/data/v9.2/${path}`, {
    headers: { authorization: `Bearer ${organization.tokens[who]}`, prefer },
  });
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) };
}
const answered = async (who, path) => {
  const { status, text, body } = await get(who, path);
  assert.equal(status, 200, `${who} ${path}: ${text}`);
  return body;
};
const shown = (row, column) => [row[column], row[column + FORMATTED]];
const SELECT = `$select=x_plain,${COLUMNS}`;
const MASKED = {
  x_qty: ['****', '****'],
  x_code: ['A-***', undefined],
  x_same: ['1234', '1234'],
  x_zero: ['0000', '0000'],
};

test('a masked whole number is text with the same formatted value, for every caller', async () => {
  for (const who of EVERYONE)
    for (const row of [
      await answered(who, `x_items(${id('01')})?${SELECT}`),
      (await answered(who, `x_items?${SELECT}`)).value[0],
    ]) {
      for (const column of COLUMNS) assert.deepEqual(shown(row, column), MASKED[column], `${who} ${column}`);
      assert.deepEqual(shown(row, 'x_plain'), [1234, '1,234'], who);
    }
});

test('a negative number keeps its sign and an empty value stays null', async () => {
  const row = organization.store.state.tables.x_item[1];
  await organization.store.transact(() => {
    row.x_qty = -12;
  });
  try {
    assert.deepEqual(shown(await answered('none', `x_items(${id('02')})?${SELECT}`), 'x_qty'), ['-**', '-**']);
  } finally {
    await organization.store.transact(() => {
      row.x_qty = 94;
    });
  }
  const empty = await answered('none', `x_items(${id('03')})?${SELECT}`);
  for (const column of COLUMNS) assert.deepEqual(shown(empty, column), [null, undefined], column);
});

test('UnMaskedData shows the values that the permission covers', async () => {
  const real = [1234, '1,234'];
  const { x_qty: masked } = MASKED;
  const unmasked = '&UnMaskedData=true';
  for (const [who, single, many] of [
    ['none', masked, masked],
    ['one', real, masked],
    ['all', real, real],
    ['admin', real, real],
  ]) {
    assert.deepEqual(shown(await answered(who, `x_items(${id('01')})?${SELECT}${unmasked}`), 'x_qty'), single, who);
    assert.deepEqual(shown((await answered(who, `x_items?${SELECT}${unmasked}`)).value[0], 'x_qty'), many, who);
    const [total] = (await answered(who, `x_items?$apply=aggregate(x_qty with sum as total)${unmasked}`)).value;
    assert.equal(total.total, many === real ? 1328 : '****', who);
  }
});

test('$filter needs the permission for all records, compares stored values and answers masked ones', async () => {
  for (const who of ['none', 'one'])
    for (const option of ['', '&UnMaskedData=true']) {
      const { status, body } = await get(who, `x_items?${SELECT}&$filter=x_qty eq 1234${option}`);
      assert.equal(status, 400, who);
      assert.equal(body.error.code, '0x80041155', who);
      assert.equal(
        body.error.message,
        'Filtering on masked attributes without the read unmasked column permission is not allowed.',
      );
    }
  for (const who of ['all', 'admin']) {
    const { value } = await answered(who, `x_items?${SELECT}&$filter=x_qty eq 1234`);
    assert.deepEqual(
      value.map((row) => shown(row, 'x_qty')),
      [MASKED.x_qty],
      who,
    );
  }
});

// @test-kind security: a paging token that a caller wrote is no way to compare a guess with a stored value; not recorded live
test('a paging token with a guess of a masked value answers alike for every guess', async () => {
  const { body } = await get('none', 'x_items?$select=x_name&$orderby=x_plain desc', 'odata.maxpagesize=1');
  const link = body['@odata.nextLink'].split('/v9.2/')[1];
  assert.match(link, /1234/);
  const pages = [];
  for (const guess of ['95', '1233', '1235']) {
    const written = link.replaceAll('x_plain', 'x_qty').replaceAll('1234', guess);
    const answer = await get('none', written, 'odata.maxpagesize=1');
    assert.equal(answer.status, 200, answer.text);
    pages.push(answer.body.value.map((row) => row.x_name));
  }
  assert.deepEqual(pages, [['B'], ['B'], ['B']]);
});

/** An answer without the port, the row versions and the metadata version, whose digits can match a stored value by chance. */
const withoutVaryingNumbers = (text) =>
  text
    .replaceAll(/(http:\/\/127\.0\.0\.1):\d+/g, '$1')
    .replaceAll(/"@odata\.etag":"W\/\\"\d+\\""/g, '"@odata.etag":""')
    .replace(/("@Microsoft\.Dynamics\.CRM\.globalmetadataversion":)"\d+"/, '$1""');

// @test-kind security: the paging cookie of FetchXML ordered by $orderby names no stored value; the live cookie is not recorded
test('the pages of FetchXML ordered by a masked column carry no stored value', async () => {
  for (const [column, order, names] of [
    ['x_qty', 'desc', ['A', 'B', 'C']],
    ['x_code', 'asc', ['C', 'A', 'B']],
  ]) {
    const seen = [];
    for (const page of [1, 2, 3]) {
      const xml = `<fetch count="1" page="${page}"><entity name="x_item"><attribute name="x_name"/></entity></fetch>`;
      const path = `x_items?fetchXml=${encodeURIComponent(xml)}&$orderby=${column} ${order}`;
      const { status, text, body } = await get('none', path);
      assert.equal(status, 200, text);
      const plain = decodeURIComponent(decodeURIComponent(withoutVaryingNumbers(text)));
      for (const row of ROWS) if (row[column] !== null) assert.equal(plain.includes(`"${row[column]}`), false, text);
      if (page < 3) assert.match(body['@Microsoft.Dynamics.CRM.fetchxmlpagingcookie'], /pagingcookie=""/);
      seen.push(...body.value.map((row) => row.x_name));
    }
    assert.deepEqual(seen, names, column);
  }
});

// @test-kind security: a filter beside FetchXML tells as much of a stored value as a $filter alone; its live answer is not recorded
test('a filter beside FetchXML on a masked column needs the same permission', async () => {
  const fetchXml = (table) =>
    encodeURIComponent(`<fetch><entity name="${table}"><attribute name="x_name"/></entity></fetch>`);
  for (const [who, status] of [
    ['none', 400],
    ['one', 400],
    ['all', 200],
    ['admin', 200],
  ])
    for (const guess of [1234, 77]) {
      for (const path of [
        `x_items?fetchXml=${fetchXml('x_item')}&$filter=x_qty eq ${guess}`,
        `x_parts?fetchXml=${fetchXml('x_part')}&$expand=x_itemid($select=x_name;$filter=x_qty eq ${guess})`,
      ]) {
        const answer = await get(who, path);
        assert.equal(answer.status, status, `${who} ${path}: ${answer.text}`);
        if (status === 400) assert.equal(answer.body.error.code, '0x80041155');
      }
    }
  const plain = await answered('none', `x_items?fetchXml=${fetchXml('x_item')}&$filter=x_plain eq 94`);
  assert.deepEqual(
    plain.value.map((row) => row.x_name),
    ['B'],
  );
});

test('$orderby sorts by stored values for every caller', async () => {
  for (const who of EVERYONE)
    for (const [order, names] of [
      ['x_qty desc', ['A', 'B', 'C']],
      ['x_qty', ['C', 'B', 'A']],
    ]) {
      const { value } = await answered(who, `x_items?$select=x_name,x_qty&$orderby=${order}`);
      assert.deepEqual(
        value.map((row) => row.x_name),
        names,
        `${who} ${order}`,
      );
      assert.equal(value.find((row) => row.x_name === 'A').x_qty, '****');
    }
});

// @test-kind security: the paging link of an order on a masked column names no stored value; the live cookie is not recorded
test('the pages of an order on a masked column carry no stored value', async () => {
  for (const [column, ordered] of [
    ['x_qty', '1234'],
    ['x_code', 'A-123'],
  ])
    for (const select of [`x_name,${column}`, 'x_name']) {
      const names = [];
      let path = `x_items?$select=${select}&$orderby=${column} desc`;
      while (path) {
        const { status, text, body } = await get('none', path, 'odata.maxpagesize=1,odata.include-annotations="*"');
        assert.equal(status, 200, text);
        assert.equal(
          decodeURIComponent(decodeURIComponent(withoutVaryingNumbers(text))).includes(ordered),
          false,
          text,
        );
        names.push(...body.value.map((row) => row.x_name));
        path = body['@odata.nextLink']?.split('/v9.2/')[1];
      }
      assert.deepEqual(names, column === 'x_qty' ? ['A', 'B', 'C'] : ['B', 'A', 'C'], `${column} ${select}`);
    }
});

test('$apply computes on stored values and answers masked text without a formatted value', async () => {
  for (const who of EVERYONE) {
    const [totals] = (await answered(who, 'x_items?$apply=aggregate(x_qty with sum as total,x_qty with max as top)'))
      .value;
    assert.deepEqual(
      [shown(totals, 'total'), shown(totals, 'top')],
      [
        ['****', undefined],
        ['****', undefined],
      ],
    );
    const groups = (await answered(who, 'x_items?$apply=groupby((x_qty),aggregate($count as n))')).value;
    assert.deepEqual(groups.map((row) => row.x_qty ?? null).sort(), ['**', '****', null], who);
    assert.deepEqual(
      groups.map((row) => row.n),
      [1, 1, 1],
      'each stored value is a group',
    );
    for (const row of groups) assert.equal(row[`x_qty${FORMATTED}`], undefined);
  }
});

// @test-kind observation: recorded over TDS on 2026-12-22 as a System Administrator, two runs of 60 single SELECT statements with equal answers
test('SQL answers an administrator with stored values', async () => {
  const { client } = await tdsLogin(organization.transport.tdsPort, organization.tokens.admin, certificate.cert);
  try {
    for (const [sql, rows] of [
      ["SELECT x_qty, x_code FROM x_item WHERE x_name = 'A'", [[1234, 'A-123']]],
      ['SELECT x_name FROM x_item WHERE x_qty = 1234', [['A']]],
      ['SELECT SUM(x_qty) AS total FROM x_item', [[1328]]],
    ])
      assert.deepEqual(readTdsReply(await tdsQuery(client, sql))[0].rows, rows, sql);
  } finally {
    client.close();
  }
});

const link = (attributelogicalname) => ({
  entityname: 'x_item',
  attributelogicalname,
  uniquename: `x_link_${attributelogicalname}`,
  'MaskingRuleId@odata.bind': `/maskingrules(${id('b0')})`,
});
test('a masking rule is linked to whole numbers and text, not to money, decimal and float columns', async () => {
  for (const [column, type] of [
    ['x_amount', 'money'],
    ['x_rate', 'decimal'],
    ['x_ratio', 'float'],
  ]) {
    const { status, body } = await organization.call('admin', 'POST', 'attributemaskingrules', link(column));
    assert.equal(status, 400, column + JSON.stringify(body));
    assert.equal(body.error.code, '0x80040203');
    assert.equal(
      body.error.message,
      `Attribute '${column}' of entity 'x_item' has type '${type}' and cannot be associated with masking rule`,
    );
  }
  const created = await organization.call('admin', 'POST', 'attributemaskingrules', link('x_notes'));
  assert.equal(created.status, 201, created.text);
  const moved = await organization.call(
    'admin',
    'PATCH',
    `attributemaskingrules(${created.body.attributemaskingruleid})`,
    { attributelogicalname: 'x_amount' },
  );
  assert.equal(moved.status, 400, moved.text);
});

// @test-kind unproven: the text of this diagnostic is Mirage's own; Dataverse holds no such link
test('a link to a money column that comes with data keeps the column masked and is reported', async () => {
  const { store } = organization;
  await store.transact(() => {
    store.state.tables.x_item[0].x_amount = 987;
    store.state.tables.attributemaskingrule.push({
      attributemaskingruleid: id('f1'),
      entityname: 'x_item',
      attributelogicalname: 'x_amount',
      maskingruleid: { id: id('b0'), logical_name: 'maskingrule' },
    });
  });
  assert.equal((await answered('admin', `x_items(${id('01')})?$select=x_amount`)).x_amount, '***');
  const [found] = organization.api.fieldSecurity
    .diagnostics()
    .filter((entry) => entry.code === 'MASKING_RULE_COLUMN_TYPE');
  assert.equal(found.column, 'x_amount');
  assert.match(found.message, /has type 'money' and cannot be associated with masking rule/);
});

test('canreadunmasked is set together with canread, on a column with a masking rule', async () => {
  const permission = `fieldpermissions(${id('10')})`;
  const alone = await organization.call('admin', 'PATCH', permission, { canreadunmasked: 1 });
  assert.equal(alone.status, 400, alone.text);
  const both = await organization.call('admin', 'PATCH', permission, { canread: 4, canreadunmasked: 1 });
  assert.equal(both.status, 200, both.text);
  const withdrawn = await organization.call('admin', 'PATCH', permission, { canreadunmasked: 0 });
  assert.equal(withdrawn.status, 200, withdrawn.text);
  const plain = await organization.call('admin', 'POST', 'fieldpermissions', {
    'fieldsecurityprofileid@odata.bind': `/fieldsecurityprofiles(${id('d0')})`,
    entityname: 'x_item',
    attributelogicalname: 'x_ratio',
    canread: 4,
  });
  assert.equal(plain.status, 201, plain.text);
  const unlinked = await organization.call('admin', 'PATCH', `fieldpermissions(${plain.body.fieldpermissionid})`, {
    canread: 4,
    canreadunmasked: 1,
  });
  assert.equal(unlinked.status, 404, unlinked.text);
  assert.equal(unlinked.body.error.code, '0x80040217');
});
