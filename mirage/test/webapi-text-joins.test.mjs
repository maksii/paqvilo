// @test-kind observation: two equal live runs on one site, 2026-12-24 (paqvilo-developer list-z-fetch RESULTS.md): portal Web API FetchXML joins on two text columns to a table that is not enabled for the Web API, for a signed-in contact with Global Read on every table; each row below is one recorded cell; invented schema
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { startPortalSite } from './portal-webapi-site-fixture.mjs';

const G = (n) => `0dec2400-0000-4000-8000-${String(n).padStart(12, '0')}`;
const text = { dataverseType: 'nvarchar', maxLength: 100 };
const TARGETS = {
  x_item: { x_kindref: 'x_kind' },
  x_part: { x_graderef: 'x_grade', x_grade2ref: 'x_grade', x_kindref: 'x_kind' },
  x_line: { x_itemref: 'x_item' },
  x_grade: { x_kindref: 'x_kind' },
  x_kind: {},
};
const TABLES = Object.keys(TARGETS);
const mapping = (name) => {
  const lookups = Object.entries(TARGETS[name]);
  return {
    entitySet: `${name}s`,
    idColumn: `${name}id`,
    nameColumn: 'x_name',
    fields: {
      x_name: text,
      x_code: text,
      x_num: { dataverseType: 'int' },
      ...Object.fromEntries(
        lookups.map(([column, entity]) => [column, { dataverseType: 'lookup', targets: [entity] }]),
      ),
    },
    relationships: Object.fromEntries(
      lookups.map(([from, entity]) => [from, { entity, from, to: `${entity}id`, many: false }]),
    ),
  };
};
const ENABLED = {
  x_item: 'x_itemid,x_name,x_code,x_num,x_kindref',
  x_line: 'x_name,x_code,x_itemref',
  x_grade: 'x_name,x_code',
};
const SETTINGS = Object.fromEntries(
  Object.entries(ENABLED).flatMap(([table, fields]) => [
    [`Webapi/${table}/enabled`, 'true'],
    [`Webapi/${table}/fields`, fields],
  ]),
);
const row = (table, n, x_name, x_code, rest = {}) => ({ [`${table}id`]: G(n), x_name, x_code, ...rest });
const item = (n, name, code, rest) => row('x_item', n, name, code, { x_num: n - 30, ...rest });
const ROWS = {
  x_kind: [row('x_kind', 1, 'K1', 'k1')],
  x_grade: [row('x_grade', 11, 'G1', 'alpha', { x_kindref: G(1) }), row('x_grade', 12, 'G2', 'beta')],
  x_part: [
    row('x_part', 21, 'P1', 'alpha', { x_num: 1, x_graderef: G(11), x_grade2ref: G(12), x_kindref: G(1) }),
    row('x_part', 22, 'P2', 'alpha', { x_num: 2, x_kindref: G(1) }),
    row('x_part', 23, 'P3', 'beta', { x_num: 1, x_graderef: G(12) }),
    row('x_part', 24, 'P4', 'zeta', { x_num: 4 }),
  ],
  x_item: [
    item(31, 'I1', 'alpha', { x_kindref: G(1) }),
    item(32, 'I2', 'beta'),
    item(33, 'I3', 'gamma'),
    item(34, 'I4', null),
  ],
  x_line: [
    row('x_line', 41, 'L1', 'alpha', { x_itemref: G(31) }),
    row('x_line', 42, 'L2', 'gamma', { x_itemref: G(32) }),
    row('x_line', 43, 'L3', 'beta', { x_itemref: G(33) }),
  ],
};
const VISITOR = G(99);
const permission = (entity, rest) => ({
  id: entity,
  entity,
  scope: 'global',
  roles: ['Member'],
  operations: ['read'],
  ...rest,
});

async function site(t, { permissions = {}, identity = { id: VISITOR, contactId: VISITOR, roles: ['Member'] } } = {}) {
  const call = await startPortalSite(t, {
    name: 'text-joins',
    settings: SETTINGS,
    initial: {
      mappings: Object.fromEntries(TABLES.map((name) => [name, mapping(name)])),
      tables: structuredClone(ROWS),
      permissions: TABLES.filter((name) => permissions[name] !== null).map((name) =>
        permission(name, permissions[name]),
      ),
      settings: { permissionMode: 'enforce' },
      simulator: {
        mode: 'local',
        pageMode: 'local',
        identityScope: 'configured',
        identity,
        live: {},
        endpoints: [],
      },
    },
  });
  return async (xml) => {
    const { status, json } = await call(`/_api/x_items?fetchXml=${encodeURIComponent(xml)}`);
    if (status === 200) return json.value;
    const { code, message, cdscode } = json.error;
    return cdscode ? [status, code, message, cdscode] : [status, code, message];
  };
}

// The tests that start no site of their own only read, as one signed-in visitor: they share this site, which is
// started for the file and closed after it.
const closers = [];
let shared;
before(async () => {
  shared = await site({ after: (close) => closers.push(close) });
});
after(async () => {
  for (const close of closers) await close();
});

const NAMES = '<attribute name="x_name"/><order attribute="x_name"/>';
const COUNT = '<attribute name="x_itemid" alias="n" aggregate="count"/>';
const fetchItems = (content, head = NAMES, attributes = '') =>
  `<fetch${attributes}><entity name="x_item">${head}${content}</entity></fetch>`;
const count = (content, head = COUNT) => fetchItems(content, head, ' aggregate="true"');
const textJoin = (type, content = '', table = 'x_part') =>
  `<link-entity name="${table}" from="x_code" to="x_code" link-type="${type}" alias="p">${content}</link-entity>`;
const line = (content, type = 'inner') =>
  `<link-entity name="x_line" from="x_itemref" to="x_itemid" link-type="${type}" alias="l"><attribute name="x_name"/>${content}</link-entity>`;
const inFilter = (content) => `<filter>${content}</filter>`;
const link = (table, to, content = '', type = 'inner') =>
  `<link-entity name="${table}" from="${table}id" to="${to}" link-type="${type}">${content}</link-entity>`;
const grade = (content, type) => link('x_grade', 'x_graderef', content, type);
const outer = (content) => fetchItems(textJoin('outer', content));
const condition = (column, value) => `<condition attribute="${column}" operator="eq" value="${value}"/>`;

const closed = (column, table = 'x_part') => [
  403,
  '90040101',
  `Attribute ${column} in table ${table} is not enabled for Web Api.`,
];
const unreadable = [500, '9004010A', 'An unexpected error occurred while processing the request'];
const linkType = [400, '9004010D', 'Common Data Service error occurred.', '0x8004111c'];
const names = (rows) => (typeof rows[0] === 'number' ? rows : rows.map((entry) => entry.x_name));
const pairs = (rows) =>
  typeof rows[0] === 'number' ? rows : rows.map((entry) => [entry.x_name, entry['l.x_name'] ?? null].join());
const LIKE_INNER = ['inner', 'exists', 'in', 'matchfirstrowusingcrossapply'];
const JOINED = ['I1', 'I1', 'I2'];
const ALL = ['I1', 'I1', 'I2', 'I3', 'I4'];

test('a text join to a table that is not enabled answers its rows for every link type', async () => {
  const read = shared;
  for (const type of LIKE_INNER) {
    assert.deepEqual(names(await read(fetchItems(textJoin(type)))), JOINED, type);
    assert.deepEqual(pairs(await read(fetchItems(line(textJoin(type))))), ['I1,L1', 'I1,L1', 'I3,L3'], type);
  }
  assert.deepEqual(names(await read(fetchItems(textJoin('outer')))), ALL);
  const below = ['I1,L1', 'I1,L1', 'I2,L2', 'I3,L3'];
  assert.deepEqual(pairs(await read(fetchItems(line(textJoin('outer'))))), below);
  assert.deepEqual(pairs(await read(fetchItems(line(textJoin('outer'), 'outer')))), [...below, 'I4,']);
});

test('a text join inside a filter answers for any and fails as recorded for the other link types', async () => {
  const read = shared;
  assert.deepEqual(names(await read(fetchItems(inFilter(textJoin('any'))))), ['I1', 'I2']);
  assert.deepEqual(pairs(await read(fetchItems(line(inFilter(textJoin('any')))))), ['I1,L1', 'I3,L3']);
  for (const type of ['not any', 'all', 'not all'])
    for (const place of [(content) => content, line])
      assert.deepEqual(await read(fetchItems(place(inFilter(textJoin(type))))), linkType, type);
  for (const type of [...LIKE_INNER, 'outer'])
    assert.deepEqual(await read(fetchItems(inFilter(textJoin(type)))), unreadable, type);
});

test('the same joins along a relationship and to an enabled table are the recorded controls', async () => {
  const read = shared;
  const kind = (type) => link('x_kind', 'x_kindref', '', type);
  for (const type of LIKE_INNER) {
    assert.deepEqual(names(await read(fetchItems(kind(type)))), ['I1'], type);
    assert.deepEqual(names(await read(fetchItems(textJoin(type, '', 'x_grade')))), ['I1', 'I2'], type);
  }
  assert.deepEqual(names(await read(fetchItems(kind('outer')))), ['I1', 'I2', 'I3', 'I4']);
  assert.deepEqual(names(await read(fetchItems(textJoin('outer', '', 'x_grade')))), ['I1', 'I2', 'I3', 'I4']);
  assert.deepEqual(names(await read(fetchItems(inFilter(kind('any'))))), ['I1']);
  assert.deepEqual(names(await read(fetchItems(inFilter(textJoin('any', '', 'x_grade'))))), ['I1', 'I2']);
  assert.deepEqual(pairs(await read(fetchItems(line(textJoin('inner', '', 'x_grade'))))), ['I1,L1', 'I3,L3']);
});

// @test-kind security+observation: the same two runs: a column of the table that is not enabled stays refused by its name in each of these joins
test('a column of the joined table stays refused by its name', async () => {
  const read = shared;
  assert.deepEqual(await read(fetchItems(textJoin('inner', '<attribute name="x_name"/>'))), closed('x_name'));
  for (const [content, column] of [
    [inFilter(condition('x_num', 1)), 'x_num'],
    [inFilter('<condition attribute="x_code" operator="not-null"/>'), 'x_code'],
    ['<order attribute="x_num"/>', 'x_num'],
    ['<order attribute="x_code"/>', 'x_code'],
  ])
    assert.deepEqual(await read(outer(content)), closed(column), content);
});

test('an outer text join answers with each recorded content', async () => {
  const read = shared;
  for (const [content, expected] of [
    ['', ALL],
    ['<filter/>', ALL],
    [grade(), ['I1', 'I2']],
    [link('x_kind', 'x_kindref'), ['I1', 'I1']],
    [grade() + link('x_grade', 'x_grade2ref'), ['I1']],
    [grade() + link('x_kind', 'x_kindref'), ['I1']],
    [grade(link('x_kind', 'x_kindref')), ['I1']],
    [grade(inFilter(condition('x_code', 'alpha'))), ['I1']],
    [grade('<order attribute="x_name"/>'), ['I1', 'I2']],
    [grade('', 'outer'), ALL],
    ...['exists', 'in', 'matchfirstrowusingcrossapply'].map((type) => [grade('', type), ['I1', 'I2']]),
    [inFilter(grade('', 'any')), ['I1', 'I2', 'I3', 'I4']],
  ])
    assert.deepEqual(names(await read(outer(content))), expected, content);
});

test('an aggregate over a text join counts as recorded', async () => {
  const read = shared;
  const counted = async (query) => {
    const rows = await read(query);
    return typeof rows[0] === 'number' ? rows : rows.map((entry) => entry.n);
  };
  assert.deepEqual(await counted(count(textJoin('outer'))), [5]);
  const byName = '<attribute name="x_name" alias="n" aggregate="countcolumn"/>';
  assert.deepEqual(await counted(count(textJoin('outer'), byName)), [5]);
  const grouped = `${COUNT}<attribute name="x_code" alias="g" groupby="true"/><order alias="g"/>`;
  const groups = await read(count(textJoin('outer'), grouped));
  assert.deepEqual(typeof groups[0] === 'number' ? groups : groups.map((entry) => [entry.g ?? null, entry.n]), [
    [null, 1],
    ['alpha', 2],
    ['beta', 1],
    ['gamma', 1],
  ]);
  assert.deepEqual(await counted(count(textJoin('outer', grade()))), [2]);
  assert.deepEqual(await counted(count(textJoin('inner'))), [3]);
  assert.deepEqual(await counted(count(textJoin('exists'))), [3], 'the portal sends an inner join');
  assert.deepEqual(await counted(count('')), [4]);
  assert.deepEqual(await counted(count(link('x_kind', 'x_kindref'))), [1]);
});

// @test-kind security: a text join tells whether a value is stored in a table that is not enabled, so what the two runs did not cover stays refused: another scope or no permission, a visitor without a sign-in, a second text join, other contents and other aggregates
test('a text join outside the recorded cases stays refused', async () => {
  const read = shared;
  const second = textJoin('inner').replace('alias="p"', 'alias="s"');
  const named = '<filter><condition entityname="q" attribute="x_name" operator="eq" value="G1"/></filter>';
  const aliased = grade().replace('<link-entity ', '<link-entity alias="q" ');
  const kind = (type, content) => link('x_kind', 'x_kindref', content, type);
  for (const [name, query] of [
    ['two text joins', fetchItems(textJoin('inner') + second)],
    ['a text join below two links', fetchItems(line(link('x_item', 'x_itemref', textJoin('inner'))))],
    ['an inner text join below an outer link', fetchItems(line(textJoin('inner'), 'outer'))],
    ['a text join beside a condition in one filter', fetchItems(inFilter(condition('x_num', 1) + textJoin('any')))],
    ['a link in an inner text join', fetchItems(textJoin('inner', grade()))],
    ['a link in an outer text join below a link', fetchItems(line(textJoin('outer', grade())))],
    ['a text join in a text join', outer(textJoin('inner', '', 'x_grade').replace('alias="p"', 'alias="s"'))],
    ['two inner links to closed tables', outer(kind() + kind())],
    ['three inner links', outer(grade() + link('x_grade', 'x_grade2ref') + kind())],
    ['an outer link to a closed table', outer(kind('outer'))],
    ['an exists link to a closed table', outer(kind('exists'))],
    ['a link with a condition named from the root', fetchItems(textJoin('outer', aliased) + named)],
    ...['not any', 'all', 'not all'].map((type) => [`${type} in the join`, outer(inFilter(grade('', type)))]),
    ['a count over two inner links', count(textJoin('outer', grade() + kind()))],
    ['a count over an in join', count(textJoin('in'))],
    ['a sum', count(textJoin('outer'), '<attribute name="x_num" alias="n" aggregate="sum"/>')],
    [
      'a distinct count',
      count(textJoin('outer'), COUNT.replace('/>', ' distinct="true"/>').replace('"count"', '"countcolumn"')),
    ],
    [
      'a grouping over an inner join',
      count(textJoin('inner'), `${COUNT}<attribute name="x_code" alias="g" groupby="true"/>`),
    ],
  ])
    assert.deepEqual((await read(query)).slice(0, 2), [403, '90040101'], name);
  const closedColumns = [
    kind('inner', inFilter(condition('x_name', 'K1'))),
    kind('inner', '<order attribute="x_name"/>'),
  ];
  for (const content of closedColumns)
    assert.deepEqual((await read(outer(content))).slice(0, 2), [403, '90040101'], content);
});

// @test-kind security: the recorded visitor is a signed-in contact with Global Read on every table; another scope of one permission, no permission or no sign-in opens none of the new joins
test('a text join needs Global Read on every table of the query and a signed-in contact', async (t) => {
  const opened = [
    fetchItems(textJoin('inner')),
    fetchItems(line(textJoin('outer'))),
    fetchItems(inFilter(textJoin('any'))),
    fetchItems(inFilter(textJoin('not any'))),
    outer(grade('', 'outer')),
    outer(grade('<order attribute="x_name"/>')),
    count(textJoin('inner')),
  ];
  const parent = {
    parentPermissionId: 'x_grade',
    relationship: { entity: 'x_grade', from: 'x_graderef', to: 'x_gradeid' },
  };
  for (const scope of ['contact', 'account', 'parent']) {
    const read = await site(t, { permissions: { x_part: { scope, ...(scope === 'parent' ? parent : {}) } } });
    for (const query of opened)
      assert.deepEqual((await read(query)).slice(0, 2), [403, '90040101'], `${scope} ${query}`);
  }
  const link = await site(t, { permissions: { x_grade: { scope: 'contact' } } });
  assert.deepEqual(
    (await link(outer(grade('', 'outer')))).slice(0, 2),
    [403, '90040101'],
    'the scope of the inner table',
  );
  const none = await site(t, { permissions: { x_part: null } });
  for (const query of opened) assert.equal((await none(query))[0], 403, `no permission ${query}`);
  const everyone = Object.fromEntries(TABLES.map((name) => [name, { roles: ['Anonymous Users'] }]));
  const anonymous = await site(t, { permissions: everyone, identity: { roles: ['Anonymous Users'] } });
  assert.deepEqual(names(await anonymous(fetchItems(''))), ['I1', 'I2', 'I3', 'I4']);
  for (const query of opened)
    assert.deepEqual((await anonymous(query)).slice(0, 2), [403, '90040101'], `anonymous ${query}`);
});
