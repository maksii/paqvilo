// @test-kind observation: recorded live 2026-12-24, two runs: several $expands and an $expand inside another one, with one-step Parent permissions on the expanded table
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  braced,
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
const TEAMS = {
  ...relation('x_team', 'x_childid', 'x_teamid', true),
  intersect: { entity: 'x_child_team', from: 'x_childid', to: 'x_teamid' },
};
const column = (index) => `x_c${String(index + 1).padStart(2, '0')}`;
const key = {
  p1: id('a1'),
  p2: id('a2'),
  p3: id('a3'),
  c1: id('b1'),
  c2: id('b2'),
  cx: id('bf'),
  l1: id('d1'),
  t1: id('f1'),
};

/**
 * P1 and P2 belong to the visitor, P3 does not. The visitor reads every parent, line and team, and through `count` paths the
 * children of the own parents: C1 and C2 of P1, not CX of P3.
 */
function openNestedSite(t, count, edit = () => {}) {
  const table = (entitySet, idColumn, relationships = {}) => ({
    entitySet,
    idColumn,
    nameColumn: 'x_name',
    relationships,
  });
  const paths = Array.from({ length: count }, (_, index) => column(index));
  const mine = Object.fromEntries(paths.map((name) => [name, ref('0c', 'contact')]));
  const state = {
    mappings: {
      contact: { entitySet: 'contacts', idColumn: 'contactid' },
      x_parent: table('x_parents', 'x_parentid', {
        x_down: relation('x_child', 'x_down', 'x_childid', false),
        x_up: relation('x_parent', 'x_up', 'x_parentid', false),
        x_parent_x_child: relation('x_child', 'x_parentid', 'x_parent', true),
      }),
      x_child: table('x_children', 'x_childid', {
        x_parent: PARENT,
        x_team: relation('x_team', 'x_team', 'x_teamid', false),
        x_child_x_line: relation('x_line', 'x_childid', 'x_child', true),
        x_child_team: TEAMS,
      }),
      x_line: table('x_lines', 'x_lineid', { x_child: relation('x_child', 'x_child', 'x_childid', false) }),
      x_team: table('x_teams', 'x_teamid'),
      x_child_team: { entitySet: 'x_child_teams', idColumn: 'x_child_teamid', isIntersect: true },
    },
    tables: {
      contact: [{ contactid: contact.id }],
      x_parent: [
        { x_parentid: key.p1, x_name: 'P1', ...mine, x_up: ref('a2', 'x_parent'), x_down: ref('b1', 'x_child') },
        { x_parentid: key.p2, x_name: 'P2', ...mine, x_up: ref('a1', 'x_parent'), x_down: ref('bf', 'x_child') },
        { x_parentid: key.p3, x_name: 'P3' },
      ],
      x_child: [
        { x_childid: key.c1, x_name: 'C1', x_parent: ref('a1', 'x_parent'), x_team: ref('f1', 'x_team') },
        { x_childid: key.c2, x_name: 'C2', x_parent: ref('a1', 'x_parent') },
        { x_childid: key.cx, x_name: 'CX', x_parent: ref('a3', 'x_parent') },
      ],
      x_line: [{ x_lineid: key.l1, x_name: 'L1', x_child: ref('b1', 'x_child') }],
      x_team: [{ x_teamid: key.t1, x_name: 'T1' }],
      x_child_team: [{ x_child_teamid: id('21'), x_childid: key.c1, x_teamid: key.t1 }],
    },
    permissions: [
      ...['x_parent', 'x_line', 'x_team'].map((name) => grant(`all-${name}`, name, 'global')),
      ...paths.flatMap((field) => [
        grant(`own-${field}`, 'x_parent', 'contact', { field }),
        grant(`path-${field}`, 'x_child', 'parent', { parentPermissionId: `own-${field}`, relationship: PARENT }),
      ]),
    ],
  };
  edit(state);
  const columns = Object.fromEntries(
    ['x_parent', 'x_child', 'x_line', 'x_team'].map((name) => [name, `${name}id,x_name`]),
  );
  return openPathSite(t, state, { columns });
}

const NAME = '$select=x_name';
const inside = (name, expand) => `${name}(${NAME}${expand ? `;$expand=${expand}` : ''})`;
const DOWN = inside('x_down');
const CHILDREN = inside('x_parent_x_child');
const SIDE_BY_SIDE = `${DOWN},${CHILDREN}`;
const UP_DOWN = inside('x_up', DOWN);
const UP_CHILDREN = inside('x_up', CHILDREN);
const CHILDREN_LINES = inside('x_parent_x_child', inside('x_child_x_line'));
const TWICE = `${DOWN},${UP_DOWN}`;
const THREE_TIMES = `${DOWN},${inside('x_up', TWICE)}`;
const OWN_AND_LOOKUP = inside('x_parent', DOWN);
const OWN_AND_CHILDREN = inside('x_parent', CHILDREN);
const read = (address, expand) => `${address}?${NAME}&$expand=${expand}`;
const list = (expand, set = 'x_parents') => read(set, expand);
const one = (expand, address = `x_parents(${key.p1})`) => read(address, expand);
const child = (expand) => one(expand, `x_children(${key.c1})`);

// Each read with the numbers of paths that were recorded: those that answer, then those that are refused.
const LIMITS = [
  [list(SIDE_BY_SIDE), [26], [27]],
  [list(UP_DOWN), [25], [26]],
  [list(UP_CHILDREN), [25], [26]],
  [list(CHILDREN_LINES), [25], [26]],
  [list(inside('x_parent_x_child', inside('x_team'))), [25], [26]],
  [list(inside('x_child', inside('x_parent')), 'x_lines'), [25], [26]],
  [list(inside('x_child', inside('x_child_x_line')), 'x_lines'), [25], [26]],
  [list(TWICE), [2, 6], [7]],
  [list(THREE_TIMES), [2], [6]],
  [list(OWN_AND_LOOKUP, 'x_children'), [7], [13]],
  [list(OWN_AND_CHILDREN, 'x_children'), [7], [13]],
  [one(SIDE_BY_SIDE), [27], []],
  [one(UP_DOWN), [26], [27]],
  [one(UP_CHILDREN), [27], []],
  [one(CHILDREN_LINES), [27], []],
  [one(TWICE), [13], [14]],
  [one(THREE_TIMES), [2], [6]],
  [child(OWN_AND_LOOKUP), [14], []],
  [child(OWN_AND_CHILDREN), [14], []],
];

for (const count of [2, 6, 7, 13, 14, 25, 26, 27])
  test(`${count} paths of the expanded table answer or refuse several and nested $expands as recorded`, async (t) => {
    const { api, findings } = await openNestedSite(t, count);
    for (const [route, works, fails] of LIMITS) {
      if (works.includes(count)) assert.equal((await api(route)).status, 200, route);
      if (fails.includes(count)) assert.deepEqual(await api(route), refused, route);
    }
    // The check of the row itself has a join for each path.
    if (count === 25)
      for (const expand of [OWN_AND_LOOKUP, OWN_AND_CHILDREN]) assert.deepEqual(await api(child(expand)), failedCheck);
    assert.deepEqual(await findings('PERMISSION_LIST_LIMIT_UNCHECKED'), []);
  });

// @test-kind observation: recorded live 2026-12-24, two runs: beside two paths, a list with x_down and x_up in $expand, x_up holding the same again, k deep
test('a chain of nested $expands answers three deep and passes the link limit from four', async (t) => {
  const { api } = await openNestedSite(t, 2);
  const chain = (depth) => (depth === 1 ? DOWN : `${DOWN},${inside('x_up', chain(depth - 1))}`);
  assert.equal((await api(list(chain(3)))).status, 200);
  for (const depth of [4, 10]) assert.deepEqual(await api(list(chain(depth))), refused, `${depth} deep`);
});

const COUNT = '@Microsoft.Dynamics.CRM.totalrecordcount';
const NEXT = 'x_parent_x_child@odata.nextLink';
const row = ({ body }, name) => body.value.find((item) => item.x_name === name);

test('a list with nested $expands shows joined rows without a version, a next link and a total', async (t) => {
  const { api } = await openNestedSite(t, 2);
  const nested = await api(list(UP_CHILDREN));
  assert.equal(nested.body[COUNT], 0);
  assert.deepEqual(row(nested, 'P2').x_up, {
    x_name: 'P1',
    x_parentid: key.p1,
    x_parent_x_child: [
      { x_name: 'C1', x_childid: key.c1 },
      { x_name: 'C2', x_childid: key.c2 },
    ],
  });
  const lines = await api(list(CHILDREN_LINES));
  assert.equal(lines.body[COUNT], 0);
  assert.deepEqual(row(lines, 'P1').x_parent_x_child[0], {
    x_name: 'C1',
    x_childid: key.c1,
    x_child_x_line: [{ x_name: 'L1', x_lineid: key.l1 }],
  });
  // CX has no path: it is missing here and null in a lookup.
  assert.deepEqual(row(lines, 'P3').x_parent_x_child, []);
  assert.equal(NEXT in row(lines, 'P1'), false);
  const lookups = await api(list(UP_DOWN));
  assert.equal(lookups.body[COUNT], -1);
  assert.equal(row(lookups, 'P1').x_up.x_down, null);
  assert.deepEqual(row(lookups, 'P2').x_up.x_down, { x_name: 'C1', x_childid: key.c1 });
});

test('a one-to-many $expand beside a lookup keeps its own query, with versions and a next link', async (t) => {
  const { api } = await openNestedSite(t, 2);
  const answer = await api(list(SIDE_BY_SIDE));
  assert.equal(answer.body[COUNT], -1);
  const { x_down: down, x_parent_x_child: children, [NEXT]: next } = row(answer, 'P1');
  assert.deepEqual(down, { x_name: 'C1', x_childid: key.c1 });
  assert.ok(children.every((item) => item['@odata.etag']));
  assert.ok(next);
});

test('a read by ID answers a nested one-to-many $expand empty, and a finding names the list that shows its rows', async (t) => {
  const { api, findings } = await openNestedSite(t, 2);
  const lines = one(CHILDREN_LINES);
  const { body } = await api(lines);
  assert.deepEqual(
    body.x_parent_x_child.map((item) => [item.x_name, item.x_child_x_line]),
    [
      ['C1', []],
      ['C2', []],
    ],
  );
  await api(lines);
  const [finding, ...others] = await findings('WEBAPI_NESTED_EXPAND_EMPTY');
  assert.deepEqual(others, []);
  assert.deepEqual([finding.table, finding.expand, finding.count], ['x_parent', 'x_parent_x_child/x_child_x_line', 2]);
  assert.match(finding.message, /does not ask for x_child_x_line inside \$expand=x_parent_x_child/);
  assert.match(
    finding.message,
    /The list shows them: \/_api\/x_parents\?\$filter=x_parentid eq <id>&\$expand=x_parent_x_child\(\$select=\.\.\.;\$expand=x_child_x_line/,
  );
  assert.deepEqual((await api(one(UP_CHILDREN, `x_parents(${key.p2})`))).body.x_up.x_parent_x_child, []);
  assert.deepEqual((await api(child(inside('x_parent', CHILDREN)))).body.x_parent.x_parent_x_child, []);
  assert.equal((await findings('WEBAPI_NESTED_EXPAND_EMPTY')).length, 3);
  // A nested lookup is asked for.
  assert.equal((await api(one(UP_DOWN, `x_parents(${key.p2})`))).body.x_up.x_down.x_name, 'C1');
  assert.equal((await findings('WEBAPI_NESTED_EXPAND_EMPTY')).length, 3);
});

const path = (name) =>
  '<filter type="and"><condition attribute="x_parent" operator="not-null" /><filter type="and">' +
  '<link-entity name="x_parent" to="x_parent" from="x_parentid" link-type="any"><filter type="and">' +
  `<condition attribute="${name}" operator="eq" value="${braced}" /></filter></link-entity></filter></filter>`;
const PERM = `<filter type="or">${path('x_c01')}${path('x_c02')}</filter>`;
const BOTH = `<filter type="and">${PERM}${PERM}</filter>`;
const read2 = (name) => `<attribute name="x_name" /><attribute name="${name}" />`;
const join = (number, table, to, from, content) =>
  `<link-entity name="${table}" to="${to}" from="${from}" link-type="outer" alias="_LinkEntityAliasPrefix_${number}">${read2(`${table}id`)}${content}</link-entity>`;
const sentList = (joins) =>
  '<fetch distinct="false" useraworderby="true" no-lock="false" mapping="logical" page="1" count="5000"><entity name="x_parent">' +
  `<attribute name="x_name" /><order attribute="x_name" descending="false" />${joins}</entity></fetch>`;
const sentRow = (table, content) =>
  '<fetch distinct="false" useraworderby="false" no-lock="false" mapping="logical" page="1" count="5000">' +
  `<entity name="${table}"><attribute name="x_name" />${content}</entity></fetch>`;
const down = (number, filters) => join(number, 'x_child', 'x_down', 'x_childid', filters);
const up = (number, content) => join(number, 'x_parent', 'x_up', 'x_parentid', content);

test('a list with $expands sends the recorded query to a plug-in step', async (t) => {
  const { api, observe } = await openNestedSite(t, 2);
  const sent = observe('x_parent');
  const expected = {
    [UP_DOWN]: up(1, down(2, PERM)),
    [CHILDREN_LINES]: join(
      1,
      'x_child',
      'x_parentid',
      'x_parent',
      PERM + join(2, 'x_line', 'x_childid', 'x_child', ''),
    ),
    [TWICE]: down(1, BOTH) + up(2, down(3, BOTH)),
    [SIDE_BY_SIDE]: down(1, PERM),
  };
  for (const [expand, joins] of Object.entries(expected)) {
    sent.length = 0;
    assert.equal((await api(`${list(expand)}&$orderby=x_name`)).status, 200, expand);
    assert.deepEqual(sent, [sentList(joins)], expand);
  }
});

test('a read by ID with $expands sends one query for each of them in its Retrieve', async (t) => {
  const { app, api } = await openNestedSite(t, 2);
  const sent = [];
  app.store.setPluginPipeline(
    ({ stage, holder }) => {
      if (stage !== 10) return;
      for (const { relationship, query } of holder.relatedEntitiesQuery.values)
        sent.push([`${relationship.schemaName}.${relationship.primaryEntityRole}`, compact(query.query)]);
    },
    ({ operation, entity }) => operation === 'retrieve' && entity === 'x_parent',
  );
  const expected = {
    [UP_DOWN]: [['x_up.Referencing', sentRow('x_parent', down(1, PERM))]],
    [UP_CHILDREN]: [['x_up.Referencing', sentRow('x_parent', '')]],
    [CHILDREN_LINES]: [['x_parent_x_child.Referenced', sentRow('x_child', PERM)]],
    [TWICE]: [
      ['x_down.Referencing', sentRow('x_child', BOTH)],
      ['x_up.Referencing', sentRow('x_parent', down(1, BOTH))],
    ],
  };
  for (const [expand, queries] of Object.entries(expected)) {
    sent.length = 0;
    assert.equal((await api(one(expand))).status, 200, expand);
    assert.deepEqual(sent, queries, expand);
  }
});

// @test-kind contract: a plug-in step edits the query of a list with $expand
test('a plug-in step can narrow a list with $expand, and cannot take out its joins', async (t) => {
  const { app, api } = await openNestedSite(t, 2);
  let edit;
  app.store.setPluginPipeline(
    ({ stage, query }) => {
      if (stage === 20) query.query = edit(query.query);
    },
    ({ operation, entity }) => operation === 'retrievemultiple' && entity === 'x_parent',
  );
  const names = async (options = '') => {
    const { status, body } = await api(`${list(UP_DOWN)}${options}`);
    return [status, body.value?.map((item) => [item.x_name, item.x_up?.x_down?.x_name ?? null])];
  };
  const only = '<filter type="and"><condition attribute="x_name" operator="eq" value="P2" /></filter></entity>';
  edit = (xml) => xml.replace('</entity>', only);
  assert.deepEqual(await names(), [200, [['P2', 'C1']]]);
  edit = (xml) => xml.replace('value="P1"', 'value="P2"');
  assert.deepEqual(await names("&$filter=x_name eq 'P1'"), [200, [['P2', 'C1']]]);
  edit = (xml) => xml.replace(/<link-entity.*<\/link-entity>/, '');
  assert.equal((await names())[0], 501);
});

// @test-kind contract: a plug-in step edits the query of a list whose own table has permission filters
test('a plug-in step can narrow a list with $expand under the permissions of the listed table', async (t) => {
  const { app, api } = await openNestedSite(t, 2);
  let edit;
  app.store.setPluginPipeline(
    ({ stage, query }) => {
      if (stage === 20) query.query = edit(query.query);
    },
    ({ operation, entity }) => operation === 'retrievemultiple' && entity === 'x_child',
  );
  const names = async (options = '') => {
    const { status, body } = await api(`x_children?${NAME}&$expand=${inside('x_parent')}${options}`);
    return [status, body.value?.map((item) => [item.x_name, item.x_parent.x_name])];
  };
  edit = (xml) => xml.replace('</entity>', '<order attribute="x_name" descending="true" /></entity>');
  assert.deepEqual(await names(), [200, ['C2', 'C1'].map((name) => [name, 'P1'])]);
  edit = (xml) => xml.replace('value="C1"', 'value="C2"');
  assert.deepEqual(await names("&$filter=x_name eq 'C1'"), [200, [['C2', 'P1']]]);
  edit = (xml) => xml.replace(PERM, '');
  assert.equal((await names())[0], 501);
});

// @test-kind contract: what is not recorded is named and refuses nothing
test('a many-to-many $expand inside another $expand is reported as not counted', async (t) => {
  const { api, findings } = await openNestedSite(t, 2, (state) => {
    state.permissions = state.permissions.filter((permission) => permission.id !== 'all-x_team');
    for (let index = 0; index < 28; index += 1) {
      state.permissions.push(
        grant(`team-${index}`, 'x_team', 'parent', {
          parentPermissionId: 'own-x_c01',
          relationship: PARENT,
        }),
      );
    }
  });
  const { status } = await api(list(inside('x_down', inside('x_child_team'))));
  assert.equal(status, 200);
  const [finding] = await findings('PERMISSION_LIST_LIMIT_UNCHECKED');
  assert.equal(finding.table, 'x_team');
  assert.match(finding.uncounted[0].reason, /with a many-to-many \$expand/);
});

// @test-kind observation: recorded live 2026-12-24, two runs: beside paths on x_child and x_line, a list with three levels of $expand counts x_child once at each place
test('a list with three levels of $expand counts a table once for each place that another navigation reaches', async (t) => {
  const three = list(inside('x_parent_x_child', inside('x_child_x_line', inside('x_child'))));
  // 3 joins and n filters at both places of x_child: 3 + 2n here, where x_line has a Global permission.
  const { api } = await openNestedSite(t, 12);
  assert.equal((await api(three)).status, 200);
  const past = await openNestedSite(t, 13);
  assert.deepEqual(await past.api(three), refused);
});

// @test-kind observation: recorded live 2026-12-24, two runs: a read by ID refuses three levels of $expand that begin with a one-to-many, also with two paths
test('a read by ID refuses three levels of $expand that begin with a one-to-many', async (t) => {
  const { api } = await openNestedSite(t, 2);
  const three = one(inside('x_parent_x_child', inside('x_child_x_line', inside('x_child'))));
  assert.deepEqual(await api(three), {
    status: 400,
    body: { error: { ...refused.body.error, cdscode: '0x80060888' } },
  });
  assert.equal((await api(list(inside('x_parent_x_child', inside('x_child_x_line', inside('x_child')))))).status, 200);
  // Three levels of lookups answer.
  assert.equal((await api(one(inside('x_up', inside('x_up', inside('x_down')))))).status, 200);
});
