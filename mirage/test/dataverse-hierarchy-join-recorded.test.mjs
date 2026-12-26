// @test-kind observation: Dataverse Web API v9.2, 2026-12-25, two runs each of 110 FetchXML and OData queries around hierarchy conditions (list-bg-enhanced hierarchy, hierarchy2, hierarchy3, hierarchy4); the expected rows are the recorded ones
import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchXml, queryRulesApi } from './support/dataverse-query-rules.mjs';

const text = { dataverseType: 'nvarchar' };
const lookup = (target) => ({ dataverseType: 'lookup', targets: [target] });
const guid = (kind, n) => `${kind}0000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
// A over B and C, B over D; F over G; E alone. p1 in B, p2 in E, p3 in C, p4 in F, p5 in D; p1 and p2 are tagged.
const UNITS = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
const PARENTS = { B: 'A', C: 'A', D: 'B', G: 'F' };
const PEOPLE = { p1: ['B', 'hit'], p2: ['E', 'hit'], p3: ['C', 'miss'], p4: ['F', 'miss'], p5: ['D', 'miss'] };
const id = Object.fromEntries([
  ...UNITS.map((name, n) => [name, guid(4, n + 1)]),
  ...Object.keys(PEOPLE).map((name, n) => [name, guid(5, n + 1)]),
]);
const nameOf = Object.fromEntries(Object.entries(id).map(([name, value]) => [value, name]));

function configure(s) {
  s.mappings.x_unit = {
    logicalName: 'x_unit',
    entitySet: 'x_units',
    idColumn: 'x_unitid',
    nameColumn: 'x_name',
    schemaComplete: true,
    fields: { x_name: text, x_parent: lookup('x_unit') },
    relationships: {
      x_parent: { entity: 'x_unit', from: 'x_parent', to: 'x_unitid', many: false, hierarchical: true },
      x_unit_children: { entity: 'x_unit', from: 'x_unitid', to: 'x_parent', many: true },
      x_unit_people: { entity: 'x_person', from: 'x_unitid', to: 'x_unit', many: true },
    },
  };
  s.mappings.x_person = {
    logicalName: 'x_person',
    entitySet: 'x_persons',
    idColumn: 'x_personid',
    nameColumn: 'x_name',
    schemaComplete: true,
    fields: { x_name: text, x_tag: text, x_unit: lookup('x_unit') },
    relationships: { x_unit: { entity: 'x_unit', from: 'x_unit', to: 'x_unitid', many: false } },
  };
  s.tables.x_unit = UNITS.map((name) => ({
    x_unitid: id[name],
    x_name: `Unit ${name}`,
    x_parent: PARENTS[name] ? { id: id[PARENTS[name]], logical_name: 'x_unit' } : null,
  }));
  s.tables.x_person = Object.entries(PEOPLE).map(([name, [unit, tag]]) => ({
    x_personid: id[name],
    x_name: name,
    x_tag: tag,
    x_unit: { id: id[unit], logical_name: 'x_unit' },
  }));
}

const condition = (operator, value, attribute = 'x_unitid') =>
  `<condition attribute="${attribute}" operator="${operator}" value="${value}"/>`;
const filter = (type, parts) => `<filter type="${type}">${parts.join('')}</filter>`;
const or = (...parts) => filter('or', parts);
const and = (...parts) => filter('and', parts);
const H = condition('eq-or-under', id.A);
const H2 = condition('eq-or-under', id.F);
const NOT = condition('not-under', id.A);
const ABOVE = condition('eq-or-above', id.D);
const E = condition('eq', id.E);
const D = condition('eq', id.D);
const TAGGED = condition('eq', 'hit', 'x_tag');
const people = (type, body = '') =>
  `<link-entity name="x_person" from="x_unit" to="x_unitid" link-type="${type}">${body}</link-entity>`;
const unit = (type, body = '') =>
  `<link-entity name="x_unit" from="x_unitid" to="x_unit" link-type="${type}">${body}</link-entity>`;
const P = people('any', and(TAGGED));
const SQL = (number) => [
  500,
  '0x80044150',
  ` Sql error: Generic SQL error. CRM ErrorCode: -2147204784 Sql ErrorCode: -2146232060 Sql Number: ${number}`,
];

const UNIT_QUERIES = {
  // One hierarchy condition is joined to the table: every row meets it.
  'or(H,P)': [or(H, P), 'B'],
  'or(P,H)': [or(P, H), 'B'],
  'or(H,P,P)': [or(H, P, P), 'B'],
  'or(and(H),P)': [or(and(H), P), 'B'],
  'or(H,and(P))': [or(H, and(P)), 'B'],
  'or(H,P,empty)': [or(H, P, and()), 'B'],
  'or(or(H,P),E)': [or(or(H, P), E), 'B'],
  'or(and(H,D),P)': [or(and(H, D), P), 'BD'],
  'or(and(H,E),P)': [or(and(H, E), P), 'B'],
  'or(and(H),and(E))': [or(and(H), and(E)), ''],
  'or(and(H,D),E)': [or(and(H, D), E), 'D'],
  'or(H,or(E,D))': [or(H, or(E, D)), 'D'],
  'or(H,and(E),and(D))': [or(H, and(E), and(D)), 'D'],
  'or(and(H,P),E)': [or(and(H, P), E), 'B'],
  'and(or(H,P),or(D,E))': [and(or(H, P), or(D, E)), ''],
  'or(H,P) and a filter': [or(H, P) + and(D), ''],
  'or(H,not any)': [or(H, people('not any', and(TAGGED))), 'ACD'],
  'or(H,not all)': [or(H, people('not all', and(TAGGED))), 'B'],
  'or(H,all)': [or(H, people('all', and(TAGGED))), 'CD'],
  'or(under,P)': [or(condition('under', id.A), P), 'B'],
  'or(above,P)': [or(condition('above', id.D), P), 'B'],
  'or(eq-or-above,P)': [or(ABOVE, P), 'B'],
  // The condition stays in its filter.
  H: [and(H), 'ABCD'],
  'and(H,P)': [and(H, P), 'B'],
  'and(H,or(P,D))': [and(H, or(P, D)), 'BD'],
  'or(H,E)': [or(H, E), 'ABCDE'],
  'or(H,P,E)': [or(H, P, E), 'ABCDE'],
  'or(and(or(H,E)),P)': [or(and(or(H, E)), P), 'ABCDE'],
  'and(or(H,E),P)': [and(or(H, E), P), 'BE'],
  'or(H,no name)': [or(H, '<condition attribute="x_name" operator="null"/>'), 'ABCD'],
  'or(H,H,P)': [or(H, H, P), 'ABCDE'],
  'or(H,H2,P)': [or(H, H2, P), 'ABCDEFG'],
  'or(H,above,P)': [or(H, ABOVE, P), 'ABCDE'],
  'or(and(H),and(H2),P)': [or(and(H), and(H2), P), 'ABCDEFG'],
  'or(and(H,D),and(H2),P)': [or(and(H, D), and(H2), P), 'BDEFG'],
  'or(and(H,H),P)': [or(and(H, H), P), 'ABCDE'],
  'or(and(H,not-under),P)': [or(and(H, NOT), P), 'ABE'],
  'or(not-under,P)': [or(NOT, P), 'ABEFG'],
  'or(H,P) and an outer link': [or(H, P) + people('outer'), 'ABCDE'],
  'or(H,P) and an exists link': [or(H, P) + people('exists'), 'BCDE'],
};
const PERSON_QUERIES = {
  // Inside a link that only tests for rows the joined condition is no valid SQL.
  'any(H)': [or(unit('any', and(H))), SQL(156)],
  'any(or(H))': [or(unit('any', or(H))), SQL(156)],
  'any(and(H,D))': [or(unit('any', and(H, D))), SQL(156)],
  'any(and(E,or(H)))': [or(unit('any', and(E, or(H)))), SQL(156)],
  'any(or(H,P))': [or(unit('any', or(H, P))), SQL(156)],
  'any(under)': [or(unit('any', and(condition('under', id.A)))), SQL(156)],
  'any(eq-or-above)': [or(unit('any', and(ABOVE))), SQL(156)],
  'any(H), any(E)': [or(unit('any', and(H)), unit('any', and(E))), SQL(156)],
  'not any(H)': [and(unit('not any', and(H))), SQL(156)],
  'all(H)': [and(unit('all', and(H))), SQL(156)],
  'not all(H)': [and(unit('not all', and(H))), SQL(156)],
  'exists(H)': [unit('exists', and(H)), SQL(156)],
  'in(H)': [unit('in', and(H)), SQL(1033)],
  'crossapply(H)': [unit('matchfirstrowusingcrossapply', and(H)), SQL(156)],
  'any(H) beside an inner link': [or(unit('any', and(H))) + unit('inner'), SQL(156)],
  // It works there where it stays in its filter.
  'any(or(H,H2))': [or(unit('any', or(H, H2))), 'p1p3p4p5'],
  'any(and(H,H))': [or(unit('any', and(H, H))), 'p1p3p5'],
  'any(or(H,E))': [or(unit('any', or(H, E))), 'p1p2p3p5'],
  'any(or(H,E,P))': [or(unit('any', or(H, E, P))), 'p1p2p3p5'],
  'any(not-under)': [or(unit('any', and(NOT))), 'p2p4'],
  'any(and(H,not-under))': [or(unit('any', and(H, NOT))), ''],
  'any(H, inner link)': [or(unit('any', and(H) + people('inner', and(TAGGED)))), 'p1'],
  'any(H, outer link)': [or(unit('any', and(H) + people('outer'))), 'p1p3p5'],
  'exists(or(H,H2))': [unit('exists', or(H, H2)), 'p1p3p4p5'],
  'exists(H, inner link)': [unit('exists', and(H) + people('inner')), 'p1p3p5'],
  // In an ordinary link it stays as well.
  'inner(H)': [unit('inner', and(H)), 'p1p3p5'],
  'inner(or(H,P))': [unit('inner', or(H, P)), 'p1p2p3p5'],
  'inner(or(and(H,D),E))': [unit('inner', or(and(H, D), E)), 'p2p5'],
};

async function api(t) {
  const { api: runtime, get } = await queryRulesApi(t, { configure });
  const read = async (path) => {
    const { status, json } = await get(path);
    if (json.error) return [status, json.error.code, json.error.message];
    return json.value
      .map((row) => nameOf[row.x_unitid ?? row.x_personid])
      .sort()
      .join('');
  };
  return { runtime, get, read };
}
const fetchPath = (table, body, attributes = '') =>
  `${table}s?${fetchXml(`<attribute name="${table}id"/><order attribute="${table}id"/>${body}`, attributes, table)}`;

test('one hierarchy condition is joined to its table, whatever filter it stands in', async (t) => {
  const { read } = await api(t);
  for (const [table, queries] of [
    ['x_unit', UNIT_QUERIES],
    ['x_person', PERSON_QUERIES],
  ])
    for (const [name, [body, expected]] of Object.entries(queries))
      assert.deepEqual(await read(fetchPath(table, body)), expected, `${table} ${name}`);
  for (const attributes of [' distinct="true"', ' top="50"', ' count="50" page="1"', ' returntotalrecordcount="true"'])
    assert.equal(await read(fetchPath('x_unit', or(H, P), attributes)), 'B', attributes);
});

test('an aggregate over the same filter counts the rows the filter describes', async (t) => {
  const { get } = await api(t);
  const { json } = await get(
    `x_units?${fetchXml(`<attribute name="x_unitid" alias="n" aggregate="count"/>${or(H, P)}`, ' aggregate="true"', 'x_unit')}`,
  );
  assert.equal(json.value[0].n, 5);
});

test('an OData filter follows the same rule, grouped as it is written', async (t) => {
  const { read } = await api(t);
  const under = (value, owner = '') =>
    `${owner}Microsoft.Dynamics.CRM.UnderOrEqual(PropertyName='x_unitid',PropertyValue='${value}')`;
  const [h, h2] = [under(id.A), under(id.F)];
  const is = (name) => `x_unitid eq ${id[name]}`;
  const link = "x_unit_people/any(o:o/x_tag eq 'hit')";
  const queries = {
    [h]: 'ABCD',
    [`${h} or ${link}`]: 'B',
    [`${link} or ${h}`]: 'B',
    [`${h} or ${is('E')}`]: 'ABCDE',
    [`${h} or ${is('E')} or ${link}`]: 'ABCDE',
    [`${h} or ${is('E')} or ${is('F')}`]: 'ABCDEF',
    [`${is('E')} or ${is('F')} or ${h}`]: '',
    [`${h} or (${is('E')} or ${is('F')})`]: '',
    [`${link} or ${is('E')} or ${h}`]: 'B',
    [`${h} or ${link} or ${is('E')}`]: 'B',
    [`(${h} and ${is('D')}) or ${is('E')}`]: 'D',
    [`${is('E')} or ${h} and ${is('D')}`]: 'D',
    [`${h} or not (${is('E')})`]: 'ABCD',
    [`${h} or contains(x_name,'Unit E')`]: 'ABCDE',
    [`${h} or x_name eq null`]: 'ABCD',
    [`(${h} or ${link}) and (${is('D')} or ${is('E')})`]: '',
    [`${h} and (${link} or ${is('D')})`]: 'BD',
    [`${h} or x_parent/x_name eq 'Unit F'`]: '',
    [`${h} or ${is('E')} or x_parent/x_name eq 'Unit F'`]: 'ABCDEG',
    [`(${h} or ${is('E')}) or (${is('F')} or ${is('D')})`]: 'ABCDEF',
    [`${h} or ${h2} or ${link}`]: 'ABCDEFG',
    [`(${h} and ${is('D')}) or (${h2} and ${is('E')}) or ${link}`]: 'BDE',
    [`x_unit_children/any(o:${under(id.A, 'o/')})`]: SQL(156),
    [`x_unit_children/any(o:${under(id.A, 'o/')} or o/x_unitid eq ${id.E})`]: 'AB',
  };
  const list = (query, more = '') => read(`x_units?$select=x_unitid&$filter=${encodeURIComponent(query)}${more}`);
  for (const [query, expected] of Object.entries(queries)) assert.deepEqual(await list(query), expected, query);
  // The table of an expanded lookup is joined, so the condition stays in its filter; a collection is read on its own.
  assert.equal(await list(`${h} or ${link}`, '&$expand=x_parent($select=x_name)'), 'ABCDE');
  assert.equal(await list(`${h} or ${link}`, '&$expand=x_unit_people($select=x_name)'), 'B');
});

// @test-kind contract: the rows Dataverse leaves out without an error are named in one finding for each table
test('a query that loses rows to the join is reported once', async (t) => {
  const { runtime, read } = await api(t);
  const found = () =>
    runtime.organization.api.hierarchy.diagnostics().filter((entry) => entry.code === 'HIERARCHY_CONDITION_JOINED');
  await read(fetchPath('x_unit', and(H, P)));
  await read(fetchPath('x_unit', or(H, E)));
  assert.deepEqual(found(), []);
  await read(fetchPath('x_unit', or(H, P)));
  await read(fetchPath('x_unit', or(P, H)));
  assert.equal(found().length, 1);
  assert.match(found()[0].message, /eq-or-under on x_unitid/);
});
