// @test-kind observation: the expected values are the answers of the Dataverse Web API to readers with each kind of permission on columns with a masking rule, recorded 2026-12-24, two runs
// Masked whole numbers and texts in $filter, $orderby, $apply, $expand and FetchXML. Invented schema, loopback only.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { startMaskedOrganization } from './support/masked-columns.mjs';

let organization;
before(async () => {
  organization = await startMaskedOrganization('PAQ_MASKED_QUERIES');
});
after(() => organization?.close());

const q = encodeURIComponent;
const REFUSED = [
  400,
  '0x80041155',
  'Filtering on masked attributes without the read unmasked column permission is not allowed.',
];
const TEXT_EXTREME = [400, '0x8004112f', 'Aggregate MAX or MIN is not supported for attribute of type nvarchar.'];
const TEXT_AMOUNT = [400, '0x8004112f', 'Aggregate AVG or SUM is not supported for attribute of type nvarchar.'];
const get = (route, who = 'reader') => organization.call(who, 'GET', route);
async function read(route, who) {
  const { status, text, body } = await get(route, who);
  assert.equal(status, 200, `${route}: ${text}`);
  return body;
}
async function refused(route, expected = REFUSED, who = undefined) {
  const { status, body } = await get(route, who);
  assert.deepEqual([status, body?.error?.code, body?.error?.message], expected, route);
}
const plain = (rows) =>
  rows.map((row) => Object.fromEntries(Object.entries(row).filter(([name]) => !name.includes('@'))));
const namesOf = (rows) => rows.map((row) => row.x_name).join(' ');
const UNMASK = '&UnMaskedData=true';
const applied = async (steps, more = '', who = undefined) =>
  plain((await read(`x_parts?$apply=${q(steps)}${more}`, who)).value);
const where = async (set, filter) =>
  namesOf((await read(`${set}?$select=x_name&$orderby=x_name&$filter=${q(filter)}`)).value);
const fetchRoute = (attributes, inner, more = '') =>
  `x_parts?fetchXml=${q(`<fetch ${attributes}><entity name="x_part">${inner}</entity></fetch>`)}${more}`;
const fetched = async (attributes, inner, who) =>
  plain((await read(fetchRoute(attributes, inner), who)).value).map(({ x_partid: _id, ...row }) => row);
const aggregate = (name, method, alias = 'v') => `<attribute name="${name}" alias="${alias}" aggregate="${method}"/>`;
const sorted = (rows) => rows.map((row) => JSON.stringify(Object.entries(row).sort())).sort();
const AMOUNTS = { min: '-**', max: '****', sum: '****', average: '***', countdistinct: '*' };

test('$apply computes on the stored values and masks the result as text', async () => {
  for (const kind of ['m', 'o', 'u']) {
    for (const [method, v] of Object.entries(AMOUNTS))
      assert.deepEqual(await applied(`aggregate(x_whole_${kind} with ${method} as v)`), [{ v }], `${kind} ${method}`);
    assert.deepEqual(await applied(`aggregate(x_text_${kind} with countdistinct as v)`), [{ v: '*' }]);
    assert.deepEqual(await applied(`aggregate(x_whole_${kind} with max as v,$count as n)`), [{ v: '****', n: 7 }]);
    assert.deepEqual(await applied(`groupby((x_group),aggregate(x_whole_${kind} with average as v))`), [
      { x_group: 'a', v: '***' },
      { x_group: 'b', v: 0 },
    ]);
    assert.deepEqual((await applied(`groupby((x_group),aggregate(x_whole_${kind} with sum as v))`))[1], {
      x_group: 'b',
      v: 0,
    });
    for (const method of ['min', 'max'])
      await refused(`x_parts?$apply=${q(`aggregate(x_text_${kind} with ${method} as v)`)}`, TEXT_EXTREME);
    await refused(`x_parts?$apply=${q(`aggregate(x_text_${kind} with sum as v)`)}`, TEXT_AMOUNT);
    const average = await get(`x_parts?$apply=${q(`aggregate(x_text_${kind} with average as v)`)}`);
    assert.deepEqual([average.status, average.body.error.code], [400, '0x80060888']);
  }
  const response = await fetch(
    `${organization.transport.origin}/api/data/v9.2/x_parts?$apply=${q('aggregate(x_whole_m with max as v)')}`,
    { headers: { authorization: `Bearer ${organization.tokens.reader}`, prefer: 'odata.include-annotations="*"' } },
  );
  assert.doesNotMatch(await response.text(), /FormattedValue/);
});

test('UnMaskedData clears an $apply result for CanReadUnmasked All Records only', async () => {
  const clear = { min: -12, max: 1234, sum: 1472, average: 245, countdistinct: 5 };
  for (const [method, v] of Object.entries(clear)) {
    const steps = (kind) => `aggregate(x_whole_${kind} with ${method} as v)`;
    assert.deepEqual(await applied(steps('u'), UNMASK), [{ v }]);
    assert.deepEqual(await applied(steps('m'), UNMASK, 'admin'), [{ v }]);
    for (const kind of ['m', 'o']) assert.deepEqual(await applied(steps(kind), UNMASK), [{ v: AMOUNTS[method] }]);
  }
});

test('only a condition written on a masked column of a queried table is refused', async () => {
  for (const kind of ['m', 'o', 'r']) {
    for (const more of ['', UNMASK]) await refused(`x_parts?$filter=${q(`x_whole_${kind} eq 99`)}${more}`);
    await refused(`x_parts?$apply=${q(`filter(x_whole_${kind} gt 50)/aggregate($count as n)`)}`);
  }
  assert.equal(await where('x_parts', 'x_whole_u eq 99'), 'P2 P6');
  assert.equal(await where('x_parts', 'x_whole_h eq 99'), '');
  for (const more of ['', UNMASK])
    assert.deepEqual(await applied('filter(x_whole_u gt 50)/aggregate($count as n)', more), [{ n: 3 }]);
});

test('a second filter() of $apply replaces the first, and a $filter beside it is ignored', async () => {
  const [a, b] = ["filter(x_group eq 'b')", "filter(x_name ne 'P4')"];
  const count = async (steps, more) => (await applied(`${steps}/aggregate($count as n)`, more))[0].n;
  assert.deepEqual([await count(a), await count(b)], [1, 6]);
  assert.deepEqual([await count(`${a}/${b}`), await count(`${b}/${a}`)], [6, 1]);
  assert.equal(await count(a, `&$filter=${q("x_name ne 'P4'")}`), 1);
});

test('a condition through a lookup or any() compares the stored value for a masked reader', async () => {
  const lookups = [
    ['x_box/x_whole_K eq 500', 'P1 P2 P7', ''],
    ['x_box/x_whole_K gt 25', 'P1 P2 P5 P7', ''],
    ['x_box/x_whole_K ne 500', 'P3 P4 P5 P6', 'P1 P2 P3 P4 P5 P6 P7'],
    ["x_box/x_text_K eq 'X-5'", 'P1 P2 P7', ''],
    ["x_box/x_text_K eq 'X-*'", '', ''],
    ["contains(x_box/x_text_K,'5')", 'P1 P2 P7', ''],
  ];
  const lambdas = [
    ['x_parts/any(p:p/x_whole_K eq 99)', 'B1 B2', ''],
    ['not x_parts/any(p:p/x_whole_K eq 99)', 'B3', 'B1 B2 B3'],
  ];
  for (const [set, cases] of [
    ['x_parts', lookups],
    ['x_boxes', lambdas],
  ])
    for (const [filter, masked, hidden] of cases)
      for (const kind of ['m', 'o', 'u', 'r', 'h'])
        assert.equal(
          await where(set, filter.replace('_K', `_${kind}`)),
          'rh'.includes(kind) ? hidden : masked,
          `${kind} ${filter}`,
        );
});

test('$orderby through a lookup sorts by the column of the table itself', async () => {
  for (const kind of ['m', 'u'])
    assert.equal(
      namesOf((await read(`x_parts?$select=x_name&$orderby=x_box/x_whole_${kind},x_name`)).value),
      'P4 P5 P3 P7 P2 P6 P1',
    );
  for (const kind of ['r', 'h'])
    assert.equal(
      namesOf((await read(`x_parts?$select=x_name&$orderby=x_box/x_whole_${kind},x_name`)).value),
      'P1 P2 P3 P4 P5 P6 P7',
    );
  for (const kind of ['m', 'u', 'r', 'h']) {
    const { status, body } = await get(`x_parts?$select=x_name&$orderby=x_box/x_rank_${kind}`);
    assert.deepEqual([status, body.error?.code], [400, '0x80041108'], kind);
  }
});

test('groupby through a lookup has a row per stored value under its mask', async () => {
  const steps = (kind) => `groupby((x_box/x_whole_${kind}),aggregate($count as n))`;
  const key = (kind) => `x_box_x_whole_${kind}`;
  for (const kind of ['m', 'u'])
    assert.deepEqual(
      sorted(await applied(steps(kind))),
      sorted([
        { [key(kind)]: '**', n: 3 },
        { [key(kind)]: '**', n: 1 },
        { [key(kind)]: '***', n: 3 },
      ]),
    );
  assert.deepEqual(
    sorted(await applied(steps('u'), UNMASK)),
    sorted([
      { x_box_x_whole_u: 20, n: 3 },
      { x_box_x_whole_u: 30, n: 1 },
      { x_box_x_whole_u: 500, n: 3 },
    ]),
  );
  for (const kind of ['r', 'h']) {
    assert.deepEqual(await applied(steps(kind)), [{ n: 7 }]);
    assert.deepEqual(await applied(`groupby((x_box/x_whole_${kind}))`), [{}]);
    assert.deepEqual(await applied(`aggregate(x_box/x_whole_${kind} with sum as v)`), [{ v: 0 }]);
  }
  for (const kind of ['m', 'u'])
    assert.deepEqual(await applied(`aggregate(x_box/x_whole_${kind} with sum as v)`), [{ v: '****' }]);
});

// @test-kind security: an aggregate through a lookup reads no masked column of the related table; the refusal of a missing column is recorded for hidden columns
test('an aggregate through a lookup of a column that only the parent has is refused', async () => {
  for (const kind of ['m', 'o', 'u', 'r', 'h'])
    for (const method of ['sum', 'max']) {
      const { status, body } = await get(`x_parts?$apply=${q(`aggregate(x_box/x_rank_${kind} with ${method} as v)`)}`);
      assert.deepEqual([status, body.error?.code], [400, '0x80041103'], kind);
    }
});

test('$orderby beside a group answers one refusal whoever asks', async () => {
  const KEY = [400, '0x80041134', 'An alias is required for an order clause for an aggregate Query.'];
  const COUNT = [501, '0x8006088a', 'The query node SingleValueOpenPropertyAccess is not supported'];
  for (const who of ['reader', 'admin'])
    for (const kind of ['m', 'u', 'r', 'h']) {
      const path = `x_box/x_whole_${kind}`;
      const counted = `groupby((${path}),aggregate($count as n))`;
      await refused(`x_parts?$apply=${q(`groupby((${path}))`)}&$orderby=${path}`, KEY, who);
      await refused(`x_parts?$apply=${q(counted)}&$orderby=${path}`, KEY, who);
      await refused(`x_parts?$apply=${q(`groupby((x_whole_${kind}))`)}&$orderby=x_whole_${kind}`, KEY, who);
      await refused(`x_parts?$apply=${q(counted)}&$orderby=n`, COUNT, who);
    }
});

test('$expand refuses a condition on a masked column and sorts by the stored values', async () => {
  const box = async (options, more = '') =>
    (await read(`x_boxes?$select=x_name&$orderby=x_name&$expand=${q(`x_parts(${options})`)}${more}`)).value;
  const one = 'x_boxes(77777777-7777-4777-8777-000000000101)';
  for (const kind of ['m', 'o', 'r'])
    for (const condition of [`x_whole_${kind} eq 99`, `x_text_${kind} eq 'B-45'`])
      for (const set of ['x_boxes', one])
        await refused(`${set}?$select=x_name&$expand=${q(`x_parts($select=x_name;$filter=${condition})`)}`);
  const children = (rows) => rows.map((row) => namesOf(row.x_parts));
  assert.deepEqual(children(await box('$select=x_name;$filter=x_whole_u eq 99')), ['P2', 'P6', '']);
  assert.deepEqual(children(await box('$select=x_name;$filter=x_whole_h eq 99')), ['', '', '']);
  for (const kind of ['m', 'u']) {
    const rows = await box(`$select=x_name,x_whole_${kind};$orderby=x_whole_${kind} desc`);
    assert.deepEqual(children(rows), ['P1 P2 P7', 'P6 P3 P4', 'P5']);
    assert.deepEqual(
      rows[0].x_parts.map((row) => row[`x_whole_${kind}`]),
      ['****', '**', '**'],
    );
    const single = await read(
      `${one}?$select=x_name&$expand=${q(`x_parts($select=x_name;$orderby=x_whole_${kind} desc;$top=1)`)}`,
    );
    assert.equal(namesOf(single.x_parts), 'P1');
  }
  for (const kind of ['r', 'h']) {
    const single = await read(
      `${one}?$select=x_name&$expand=${q(`x_parts($select=x_name;$orderby=x_whole_${kind} desc)`)}`,
    );
    assert.equal(namesOf(single.x_parts), 'P1 P2 P7');
  }
});

test('UnMaskedData clears the children of a one-row read and the parent of every read', async () => {
  const one = 'x_boxes(77777777-7777-4777-8777-000000000102)';
  const child = (body, kind) => body.x_parts.map((row) => row[`x_whole_${kind}`]).sort();
  const expand = (kind) => `$select=x_name&$expand=${q(`x_parts($select=x_whole_${kind})`)}${UNMASK}`;
  assert.deepEqual(child(await read(`${one}?${expand('u')}`), 'u'), [7, 99, null]);
  for (const kind of ['m', 'o']) assert.deepEqual(child(await read(`${one}?${expand(kind)}`), kind), ['*', '**', null]);
  for (const kind of ['m', 'o', 'u'])
    assert.deepEqual(child((await read(`x_boxes?$orderby=x_name&${expand(kind)}`)).value[1], kind), ['*', '**', null]);
  for (const [kind, value] of [
    ['u', 500],
    ['m', '***'],
    ['o', '***'],
    ['r', null],
    ['h', null],
  ]) {
    const { value: rows } = await read(
      `x_parts?$select=x_name&$orderby=x_name&$expand=${q(`x_box($select=x_whole_${kind})`)}${UNMASK}`,
    );
    assert.equal(rows[0].x_box[`x_whole_${kind}`], value, kind);
  }
});

const own = (kind, operator, value) =>
  `<attribute name="x_name"/><order attribute="x_name"/><filter><condition attribute="x_whole_${kind}" operator="${operator}"${value === undefined ? '' : ` value="${value}"`}/></filter>`;
const linked = (inner) => `<link-entity name="x_box" from="x_boxid" to="x_box" alias="b">${inner}</link-entity>`;

test('FetchXML refuses a condition on the own and on a linked masked column', async () => {
  for (const kind of ['m', 'o', 'r']) {
    for (const [operator, value] of [['eq', 99], ['ne', 99], ['gt', 50], ['null']])
      await refused(fetchRoute('', own(kind, operator, value)));
    for (const text of ['B-45', 'B-**'])
      await refused(
        fetchRoute(
          '',
          `<attribute name="x_name"/><filter><condition attribute="x_text_${kind}" operator="like" value="${text}"/></filter>`,
        ),
      );
    await refused(
      fetchRoute(
        '',
        `<attribute name="x_name"/>${linked(`<filter><condition attribute="x_whole_${kind}" operator="eq" value="500"/></filter>`)}`,
      ),
    );
  }
  const names = async (kind) => namesOf(await fetched('', own(kind, 'eq', 99)));
  assert.deepEqual([await names('u'), await names('h')], ['P2 P6', '']);
});

test('FetchXML orders, groups and distinct rows use the stored values', async () => {
  const order = async (kind, order) =>
    namesOf(
      await fetched('', `<attribute name="x_name"/><order attribute="${order}_${kind}"/><order attribute="x_name"/>`),
    );
  for (const kind of ['m', 'u']) assert.equal(await order(kind, 'x_whole'), 'P4 P5 P3 P7 P2 P6 P1');
  for (const kind of ['r', 'h']) assert.equal(await order(kind, 'x_whole'), 'P1 P2 P3 P4 P5 P6 P7');
  const group = (kind) =>
    `<attribute name="x_whole_${kind}" alias="g" groupby="true"/>${aggregate('x_partid', 'count', 'n')}<order alias="g"/>`;
  for (const kind of ['m', 'u'])
    assert.deepEqual(await fetched('aggregate="true"', group(kind)), [
      { n: 1 },
      { g: '-**', n: 1 },
      { g: '*', n: 1 },
      { g: '**', n: 1 },
      { g: '**', n: 2 },
      { g: '****', n: 1 },
    ]);
  for (const kind of ['r', 'h']) assert.deepEqual(await fetched('aggregate="true"', group(kind)), [{ n: 7 }]);
  const distinct = (kind) => fetched('distinct="true"', `<attribute name="x_whole_${kind}"/>`);
  for (const kind of ['m', 'u'])
    assert.equal((await distinct(kind)).filter((row) => row[`x_whole_${kind}`] === '**').length, 2);
  for (const kind of ['r', 'h']) assert.equal((await distinct(kind)).length, 1);
});

test('FetchXML masks amounts and counts', async () => {
  const one = async (kind, name, method, link = (inner) => inner) =>
    (await fetched('aggregate="true"', link(aggregate(`${name}_${kind}`, method))))[0].v;
  const distinct = async (kind) =>
    (
      await fetched('aggregate="true"', aggregate(`x_whole_${kind}`, 'countcolumn').replace('/>', ' distinct="true"/>'))
    )[0].v;
  const amounts = { min: '-**', max: '****', sum: '****', avg: '***' };
  for (const kind of ['m', 'o', 'u', 'r', 'h']) {
    const hidden = 'rh'.includes(kind);
    for (const [method, v] of Object.entries(amounts))
      assert.equal(await one(kind, 'x_whole', method), hidden ? 0 : v, `${kind} ${method}`);
    assert.equal(await one(kind, 'x_whole', 'count'), kind === 'h' ? 7 : '*');
    assert.equal(await one(kind, 'x_whole', 'countcolumn'), kind === 'h' ? 0 : '*');
    assert.equal(await one(kind, 'x_text', 'countcolumn'), kind === 'h' ? 0 : '*');
    assert.equal(await distinct(kind), kind === 'h' ? 0 : '*');
    assert.equal(await one(kind, 'x_whole', 'max', linked), hidden ? 0 : '***');
    assert.equal(await one(kind, 'x_whole', 'sum', linked), hidden ? 0 : '****');
    await refused(fetchRoute('aggregate="true"', aggregate(`x_text_${kind}`, 'max')), TEXT_EXTREME);
  }
});

test('UnMaskedData beside fetchXml is no query option', async () => {
  for (const who of ['reader', 'admin'])
    await refused(
      fetchRoute('', '<attribute name="x_whole_u"/>', UNMASK),
      [
        400,
        '0x80060888',
        'Only $select,$top,$orderby,$filter,$skiptoken,$expand,$count,api-version,partitionId,feedRangeId query options are supported when a SavedQuery, UserQuery, or FetchXml parameter is provided',
      ],
      who,
    );
});

test('a field share answers its row, masked where the column has a rule', async () => {
  const who = 'sharing';
  const values = { r: ['**', 'B-**'], h: [99, 'B-45'] };
  for (const [kind, [whole, text]] of Object.entries(values)) {
    const [number, name] = [`x_whole_${kind}`, `x_text_${kind}`];
    for (const more of ['', UNMASK]) {
      const { value } = await read(`x_parts?$select=x_name,${number},${name}&$orderby=x_name${more}`, who);
      assert.deepEqual(
        value.map((row) => [row[number], row[name]]),
        value.map((row) => (row.x_name === 'P2' ? [whole, text] : [null, null])),
      );
      assert.deepEqual(
        sorted(await applied(`groupby((${number}),aggregate($count as n))`, more, who)),
        sorted([{ n: 6 }, { [number]: whole, n: 1 }]),
      );
      for (const method of ['max', 'min', 'sum', 'average'])
        assert.deepEqual(await applied(`aggregate(${number} with ${method} as v)`, more, who), [{ v: whole }]);
      assert.deepEqual(await applied(`aggregate(${number} with countdistinct as v)`, more, who), [
        { v: kind === 'r' ? '*' : 1 },
      ]);
      assert.deepEqual(await applied(`aggregate($count as n,${number} with max as v)`, more, who), [
        { n: 7, v: whole },
      ]);
    }
    await refused(`x_parts?$apply=${q(`aggregate(${name} with max as v)`)}`, TEXT_EXTREME, who);
    const { value } = await read(`x_parts?$select=x_name&$orderby=${number} desc,x_name`, who);
    assert.equal(namesOf(value), 'P2 P1 P3 P4 P5 P6 P7');
  }
  await refused(`x_parts?$filter=${q('x_whole_r eq 99')}`, REFUSED, who);
  assert.equal(namesOf((await read(`x_parts?$select=x_name&$filter=${q('x_whole_h eq 99')}`, who)).value), 'P2');
});
