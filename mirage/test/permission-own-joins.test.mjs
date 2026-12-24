// @test-kind observation: recorded live 2026-12-23 and 2026-12-24, two runs: joins that the reader writes beside Parent permissions of one step, web roles and parents without Read, and permissions on a joined table
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compact,
  contact,
  failedCheck,
  grant,
  id,
  openPathSite,
  ref,
  refused,
} from './support/permission-path-site.mjs';

const relation = (entity, from, to, many) => ({ entity, from, to, many });
const PARENT = relation('x_parent', 'x_parent', 'x_parentid', false);
const INVOCATION = 'Liquid error: Exception has been thrown by the target of an invocation.';
const JOIN = (alias) =>
  `<link-entity name="x_parent" from="x_parentid" to="x_parent" alias="${alias}" link-type="outer"><attribute name="x_name"/></link-entity>`;
const joined = (count) =>
  `<fetch><entity name="x_child"><attribute name="x_name"/><order attribute="x_name"/>${Array.from({ length: count }, (_, index) => JOIN(`o${index + 1}`)).join('')}</entity></fetch>`;
const REFERENCE =
  '<fetch><entity name="x_line"><attribute name="x_name"/><link-entity name="x_child" from="x_childid" to="x_child" alias="c" link-type="inner"/></entity></fetch>';
const byFetch = (set, xml) => `${set}?fetchXml=${encodeURIComponent(xml)}`;
const printed = (xml) =>
  `{% fetchxml q %}${xml}{% endfetchxml %}[{% for row in q.results.entities %}{{ row.x_name }}:{{ row['o1.x_name'] }}:{{ row['o2.x_name'] }};{% endfor %}]`;
const LIST = 'x_children?$select=x_name&$orderby=x_name';
const own = `x_children(${id('b1')})?$select=x_name`;
const foreign = `x_children(${id('bf')})?$select=x_name`;
const names = ({ body }) => body.value.map((row) => row.x_name);

/** A and B are children of the visitor's parents P1 and P2, X is not; `count` Parent permissions, changed by `edit`. */
function openSite(t, count, { edit = () => {}, liquid = {}, roles, observed } = {}) {
  const numbers = Array.from({ length: count }, (_, index) => index + 1);
  const table = (entitySet, idColumn, relationships = {}) => ({
    entitySet,
    idColumn,
    nameColumn: 'x_name',
    relationships,
  });
  const mine = Object.fromEntries(numbers.map((number) => [`x_c${number}`, ref('0c', 'contact')]));
  const state = {
    mappings: {
      contact: { entitySet: 'contacts', idColumn: 'contactid' },
      x_parent: table('x_parents', 'x_parentid'),
      x_child: table('x_children', 'x_childid', {
        x_parent: PARENT,
        x_team: relation('x_team', 'x_team', 'x_teamid', false),
      }),
      x_team: table('x_teams', 'x_teamid'),
      x_line: table('x_lines', 'x_lineid', { x_child: relation('x_child', 'x_child', 'x_childid', false) }),
    },
    tables: {
      contact: [{ contactid: contact.id }],
      x_parent: [
        { x_parentid: id('a1'), x_name: 'P1', ...mine },
        { x_parentid: id('a2'), x_name: 'P2', ...mine },
        { x_parentid: id('af'), x_name: 'PX' },
      ],
      x_child: [
        { x_childid: id('b1'), x_name: 'A', x_parent: ref('a1', 'x_parent'), x_team: ref('f1', 'x_team') },
        { x_childid: id('b2'), x_name: 'B', x_parent: ref('a2', 'x_parent'), x_team: ref('f1', 'x_team') },
        { x_childid: id('bf'), x_name: 'X', x_parent: ref('af', 'x_parent'), x_team: ref('f1', 'x_team') },
      ],
      x_team: [{ x_teamid: id('f1'), x_name: 'T' }],
      x_line: [{ x_lineid: id('d1'), x_name: 'L', x_child: ref('b1', 'x_child') }],
    },
    permissions: [
      grant('teams', 'x_team', 'global'),
      grant('lines', 'x_line', 'global'),
      ...numbers.flatMap((number) => [
        grant(`parent-${number}`, 'x_parent', 'contact', { field: `x_c${number}` }),
        grant(`child-${number}`, 'x_child', 'parent', {
          parentPermissionId: `parent-${number}`,
          relationship: PARENT,
        }),
      ]),
    ],
  };
  edit(state);
  const columns = { x_parent: 'x_parentid,x_name', x_child: 'x_childid,x_name', x_line: 'x_lineid,x_name' };
  return openPathSite(t, state, { columns, liquid, listed: 'x_child', roles, observed });
}

test('own joins to the parent table count with their permission filters beside thirteen and fourteen permissions', async (t) => {
  const liquid = { none: printed(joined(0)), one: printed(joined(1)), two: printed(joined(2)) };
  const thirteen = await openSite(t, 13, { liquid });
  // 14 joins and 13 filters, then 15 and 26.
  assert.deepEqual(names(await thirteen.api(byFetch('x_children', joined(1)))), ['A', 'B']);
  assert.equal(await thirteen.text('/one/'), '[A:P1:;B:P2:;]');
  assert.deepEqual(await thirteen.api(byFetch('x_children', joined(2))), refused);
  assert.equal(await thirteen.text('/two/'), `[${INVOCATION}]`);
  const fourteen = await openSite(t, 14, { liquid });
  assert.deepEqual(names(await fourteen.api(byFetch('x_children', joined(0)))), ['A', 'B']);
  assert.equal(await fourteen.text('/none/'), '[A::;B::;]');
  // 15 joins and 14 filters.
  assert.deepEqual(await fourteen.api(byFetch('x_children', joined(1))), refused);
  assert.equal(await fourteen.text('/one/'), `[${INVOCATION}]`);
});

const role = (number) => `Role ${number}`;
const variants = {
  'with a web role each': (state) => {
    for (const permission of state.permissions) {
      const [, number] = permission.id.split('-');
      if (number) permission.roles = [role(number)];
    }
  },
  'half of them below a parent without Read': (state) => {
    for (const permission of state.permissions)
      if (permission.entity === 'x_parent' && Number(permission.id.split('-')[1]) % 2)
        permission.operations = ['update'];
  },
};
for (const [name, edit] of Object.entries(variants))
  test(`sixteen permissions, ${name}, answer every read as sixteen plain ones`, async (t) => {
    const roles = ['Member', ...Array.from({ length: 16 }, (_, index) => role(index + 1))];
    const { api, text, list } = await openSite(t, 16, { edit, liquid: { rows: printed(joined(0)) }, roles });
    assert.deepEqual(names(await api(LIST)), ['A', 'B']);
    for (const route of [own, foreign]) assert.deepEqual(await api(route), failedCheck);
    assert.deepEqual(await api(byFetch('x_children', joined(0))), refused);
    assert.equal(await text('/rows/'), `[${INVOCATION}]`);
    assert.deepEqual((await list()).body, {
      InternalServerError: 500,
      Message: 'Number of link entity: 16 exceed limit 15. isReport=False.',
    });
  });

// @test-kind contract: mirage/docs/sim-administration.md: the finding of reads by ID names no row, and all rows are one entry
test('the reads by ID that fail for every row are one finding without the ID of a row', async (t) => {
  const { api, findings } = await openSite(t, 16);
  for (const route of [own, foreign, own]) assert.deepEqual(await api(route), failedCheck);
  const listed = await findings('PERMISSION_LINK_BUDGET_EXCEEDED');
  assert.deepEqual(
    listed.map(({ path, count }) => [path, count]),
    [['/_api/x_children(<id>)', 3]],
  );
  for (const tail of ['b1', 'bf']) assert.ok(!JSON.stringify(listed).includes(id(tail)), tail);
});

test('sixteen permissions on a joined table refuse the query', async (t) => {
  const { api, text } = await openSite(t, 16, { liquid: { lines: printed(REFERENCE) } });
  assert.deepEqual(await api(byFetch('x_lines', REFERENCE)), refused);
  assert.equal(await text('/lines/'), `[${INVOCATION}]`);
});

// @test-kind observation: recorded live 2026-12-24, two runs: two Parent permissions and one or two own joins to the parent table, in Liquid with the query it sends
test('one and two own joins beside two permissions show the joined parent of each row', async (t) => {
  const xml = `{% fetchxml q %}${joined(1)}{% endfetchxml %}{% if q.results %}{{ q.xml }}{% endif %}`;
  const liquid = { one: printed(joined(1)), two: printed(joined(2)), xml };
  const { api, text } = await openSite(t, 2, { liquid });
  assert.equal(await text('/one/'), '[A:P1:;B:P2:;]');
  assert.equal(await text('/two/'), '[A:P1:P1;B:P2:P2;]');
  for (const count of [1, 2]) assert.deepEqual(names(await api(byFetch('x_children', joined(count)))), ['A', 'B']);
  const conditions = [1, 2].map(
    (number) =>
      `<condition entityname="generated_alias_x_parent_${number}" attribute="x_c${number}" operator="eq" value="${contact.id}" />`,
  );
  const links = [1, 2].map(
    (number) =>
      `<link-entity name="contact" from="contactid" to="x_c${number}" link-type="any"><filter>` +
      `<condition attribute="contactid" operator="eq" value="${contact.id}" /></filter></link-entity>`,
  );
  const joins = [1, 2].map(
    (number) =>
      `<link-entity name="x_parent" from="x_parentid" to="x_parent" alias="generated_alias_x_parent_${number}" link-type="outer" />`,
  );
  assert.equal(
    compact(await text('/xml/')),
    '<fetch mapping="logical" count="5000" page="1" distinct="true"><entity name="x_child"><attribute name="x_name" />' +
      `<order attribute="x_name" /><filter type="and"><filter type="or" hint="union">${conditions.join('')}</filter></filter>` +
      '<link-entity name="x_parent" from="x_parentid" to="x_parent" alias="o1" link-type="outer"><attribute name="x_name" />' +
      `<filter type="and"><filter type="or">${links.join('')}</filter></filter></link-entity>${joins.join('')}</entity></fetch>`,
  );
});

// @test-kind observation: recorded live 2026-12-24, two runs: five Parent permissions and 12, 13, 22 and 23 own link filters in Liquid
test('own link filters count together with the joins of five permissions', async (t) => {
  const link = '<link-entity name="x_team" from="x_teamid" to="x_team" link-type="any"/>';
  const filtered = (count) =>
    printed(joined(0).replace('</entity>', `<filter type="and">${link.repeat(count)}</filter></entity>`));
  const counts = [12, 13, 22, 23];
  const liquid = Object.fromEntries(counts.map((count) => [`any${count}`, filtered(count)]));
  const { text } = await openSite(t, 5, { liquid });
  for (const count of [12, 13, 22]) assert.equal(await text(`/any${count}/`), '[A::;B::;]', String(count));
  assert.equal(await text('/any23/'), `[${INVOCATION}]`);
});

// @test-kind observation: recorded live 2026-12-24, two runs: two Parent permissions without a web role, each below an active Contact permission that has one
test('Parent permissions without a web role of their own answer as with the role of their parent', async (t) => {
  const edit = (state) => {
    for (const permission of state.permissions) if (permission.entity === 'x_child') permission.roles = [];
  };
  const { api, text, list } = await openSite(t, 2, { edit, liquid: { rows: printed(joined(0)) } });
  assert.deepEqual(names(await api(LIST)), ['A', 'B']);
  assert.equal((await api(own)).body.x_name, 'A');
  assert.equal((await api(foreign)).status, 403);
  assert.deepEqual(names(await api(byFetch('x_children', joined(0)))), ['A', 'B']);
  assert.equal(await text('/rows/'), '[A::;B::;]');
  assert.equal((await list()).body.ItemCount, 2);
});

const filters = (count) =>
  count
    ? `<filter type="and">${'<link-entity name="x_team" from="x_teamid" to="x_team" link-type="any"/>'.repeat(count)}</filter>`
    : '';
const teams = (count) => '<link-entity name="x_team" from="x_teamid" to="x_team" link-type="outer"/>'.repeat(count);

// @test-kind observation: recorded live 2026-12-24, two runs: own joins and own link filters of a fetchXml query beside fourteen Parent permissions
for (const pipeline of [undefined, 'native-classic'])
  test(`a query that passes a limit by itself fails otherwise than one with its permissions (${pipeline ?? 'default'})`, async (t) => {
    const observed = pipeline && { tablePermissionQueryPipeline: pipeline };
    const { api, findings } = await openSite(t, 14, { observed });
    const ask = (parents, more) => api(byFetch('x_children', joined(parents).replace('</entity>', `${more}</entity>`)));
    for (const more of [filters(13), teams(1)]) assert.deepEqual(names(await ask(0, more)), ['A', 'B']);
    for (const count of [14, 27]) assert.deepEqual(await ask(0, filters(count)), refused, `${count} filters`);
    for (const count of [2, 14, 15]) assert.deepEqual(await ask(0, teams(count)), refused, `${count} joins`);
    assert.deepEqual(await ask(0, teams(10) + filters(17)), refused);
    for (const more of [teams(14), filters(22)]) assert.deepEqual(await ask(1, more), refused);
    assert.deepEqual(await findings('PortalQueryAdmissionFailure'), []);
    for (const count of [28, 29]) assert.deepEqual(await ask(0, filters(count)), failedCheck, `${count} filters`);
    assert.deepEqual(await ask(0, teams(10) + filters(18)), failedCheck);
    for (const count of [16, 20, 24, 26]) assert.deepEqual(await ask(0, teams(count)), failedCheck, `${count} joins`);
    for (const count of [15, 16, 18, 20]) assert.deepEqual(await ask(1, teams(count)), failedCheck, `${count} and 1`);
    const [{ message }] = await findings('PortalQueryAdmissionFailure');
    assert.match(message, /^The joins and filter links of the query itself pass a limit/);
  });

// @test-kind observation: recorded live 2026-12-24, two runs: the same limits on a table that a Global permission opens, where no permission adds a join or filter
test('the limits of a query itself hold without any permission path', async (t) => {
  const { api } = await openSite(t, 1, {
    edit: ({ permissions }) => permissions.push(grant('all', 'x_child', 'global')),
  });
  const ask = (more) => api(byFetch('x_children', joined(0).replace('</entity>', `${more}</entity>`)));
  for (const more of [teams(15), filters(27), teams(10) + filters(17)])
    assert.deepEqual(names(await ask(more)), ['A', 'B', 'X']);
  for (const more of [teams(16), filters(28)]) assert.deepEqual(await ask(more), failedCheck);
});

const ERROR = 'Liquid error: Exception has been thrown by the target of an invocation.';
// Own joins and own `any` filters; then whether the Global table and the table of the paths still answer.
const SHAPES = [
  [0, 0, true, true],
  [15, 0, true, false],
  [16, 0, false, false],
  [0, 27, true, false],
  [0, 28, false, false],
  [10, 17, true, false],
  [10, 18, false, false],
];
const results = (table, aggregate, joins, anys) => {
  const links = (teams(joins) + filters(anys)).replaceAll(
    'to="x_team"',
    `to="${table === 'x_team' ? 'x_teamid' : 'x_team'}"`,
  );
  const select = aggregate
    ? `<attribute name="${table}id" alias="n" aggregate="count"/>`
    : '<attribute name="x_name"/><order attribute="x_name"/>';
  return (
    `{% fetchxml q %}<fetch${aggregate ? ' aggregate="true"' : ''}><entity name="${table}">${select}${links}</entity></fetch>{% endfetchxml %}` +
    '{% if q.xml contains "<fetch" %}xml{% endif %}[{{ q.results.entities.size }}]' +
    '{% if q.results.entities.size > 0 %}yes{% else %}no{% endif %}|{{ q.results.more_records }}|' +
    `{% for row in q.results.entities %}{{ row.${aggregate ? 'n' : 'x_name'} }}{% endfor %}|{{ 1 | plus: 1 }}`
  );
};

// @test-kind observation: recorded live 2026-12-24, two runs: {% fetchxml %} over a limit of links, rows and aggregate, on a table that a Global permission opens and beside fourteen Parent permissions
test('a query over a limit of links prints nothing in Liquid and fails at every use of its results', async (t) => {
  const pages = SHAPES.flatMap(([joins, anys, global, paths]) =>
    ['x_team', 'x_child'].flatMap((table) =>
      [false, true].map((aggregate) => ({
        name: `${table.slice(2)}-${joins}-${anys}${aggregate ? '-count' : ''}`,
        source: results(table, aggregate, joins, anys),
        answers: table === 'x_team' ? global : paths,
        rows: { x_team: ['1', 'T'], x_child: ['2', 'AB'] }[table],
        aggregate,
      })),
    ),
  );
  const { text } = await openSite(t, 14, { liquid: Object.fromEntries(pages.map((page) => [page.name, page.source])) });
  for (const { name, answers, rows, aggregate } of pages) {
    const [count, names] = rows;
    const answered = aggregate ? `xml[1]yes|false|${count}|2` : `xml[${count}]yes|false|${names}|2`;
    assert.equal(
      (await text(`/${name}/`)).trim(),
      answers ? answered : `xml[${ERROR}]${ERROR}|${ERROR}|${ERROR}|2`,
      name,
    );
  }
});

// @test-kind contract: the finding that keeps the reason, which the page of a query over a limit by itself does not show
test('a query over a limit by itself leaves a finding with the reason', async (t) => {
  const { text, findings } = await openSite(t, 1, { liquid: { own: results('x_team', false, 16, 0) } });
  await text('/own/');
  const [finding] = await findings('PortalQueryAdmissionFailure');
  assert.equal(finding.path, '/own/');
  assert.match(finding.message, /^The joins and filter links of the query itself pass a limit.*maximum limit\.$/);
  assert.deepEqual(await findings('liquid-fetchxml-error'), [], 'one finding for one failure');
});
