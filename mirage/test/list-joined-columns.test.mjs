// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: the associate dialog, the Excel download, the calendar and the OData feed of a list whose view joins another table; invented rows and names
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseXmlDocument } from '../lib/fetchxml-engine.mjs';
import { WEBSITE, join, joinedViewSite, view } from './support/joined-view-site.mjs';

const cases = view(join('x_case'));
const LIST = 'd0000000-0000-4000-8000-000000000001';
const INNER = 'd0000000-0000-4000-8000-000000000002';
const elements = (node, name) => [
  ...node.children.filter((child) => child.name === name),
  ...node.children.flatMap((child) => elements(child, name)),
];
const sentOf = (xml, name) => elements(parseXmlDocument(xml, { root: 'fetch' }), name);
/** The names of the listed rows. */
const names = ({ rows }) => rows.map((row) => row.split('/')[0]);

test('the associate dialog searches the listed table, ignores a sort by a joined column and offers every row', async (t) => {
  const site = await joinedViewSite(t, {
    subgrids: { Linked: { view: cases, relationship: 'x_item_linked', associate: true } },
  });
  const ask = (request) => site.associateDialog('Linked', request);
  const listed = await ask();
  // Every row is associated already and is offered again; the query has no join to the parent row.
  assert.deepEqual([names(listed), listed.count], [['F1', 'F2', 'F3'], 3]);
  assert.deepEqual(
    sentOf(listed.sent, 'link-entity').map(({ attrs }) => attrs.name),
    ['x_case'],
  );
  // X1 is the joined value of a row that the visitor may read.
  for (const search of ['X1', 'X3']) assert.deepEqual(names(await ask({ search })), [], search);
  assert.deepEqual(names(await ask({ search: 'F1' })), ['F1']);
  const searched = await ask({ search: '*2' });
  assert.deepEqual(names(searched), ['F2']);
  assert.deepEqual(
    sentOf(searched.sent, 'condition').map(({ attrs }) => ({ ...attrs })),
    [{ attribute: 'x_name', operator: 'like', value: '%2%' }],
  );
  const sorted = await ask({ sortExpression: 'j.x_name DESC' });
  assert.deepEqual([names(sorted), sentOf(sorted.sent, 'order')], [['F1', 'F2', 'F3'], []]);
  const second = await ask({ page: 2, pageSize: 1 });
  assert.deepEqual([names(second), second.count], [['F2'], 3]);
});

test('an Excel download holds every row of the view and asks for 5000', async (t) => {
  const { excel } = await joinedViewSite(t, { views: { cases } });
  const { body, sent, sheet } = await excel('cases');
  assert.deepEqual(Object.keys(body), ['success', 'sessionKey']);
  assert.equal(body.success, true);
  assert.equal(parseXmlDocument(sent, { root: 'fetch' }).attrs.count, '5000');
  for (const text of ['x_name (x_case)', 'F1', 'X1', 'F2', 'F3']) assert.ok(sheet.includes(`>${text}</t>`), text);
});

/** A site whose lists LIST (outer join) and INNER show a calendar; `fields` names its columns by the part of the calendar. */
async function calendarSite(t, fields = {}) {
  const views = { cases, inner: view(join('x_case', 'inner')) };
  const shown = { startdate: 'x_start', enddate: 'x_end', summary: 'x_name', ...fields };
  const calendar = [
    'adx_entityname: x_ref',
    'adx_calendar_enabled: true',
    ...Object.entries(shown).map(([part, column]) => `adx_calendar_${part}fieldname: ${column}`),
  ].join('\n');
  const viewIds = [10, 11].map((tail) => `a0000000-0000-4000-8000-0000000000${tail}`);
  const site = await joinedViewSite(t, {
    views,
    files: Object.fromEntries(
      [LIST, INNER].map((list, index) => [
        `portal/${list}.list.yml`,
        `adx_entitylistid: ${list}\nadx_name: ${list}\nadx_view: ${viewIds[index]}\n${calendar}`,
      ]),
    ),
    edit: (state) => {
      for (const name of ['x_start', 'x_end']) state.mappings.x_ref.fields[name] = { dataverseType: 'datetime' };
      for (const row of state.tables.x_ref)
        Object.assign(row, { x_start: '2026-11-03T09:00:00Z', x_end: '2026-11-03T10:00:00Z' });
    },
  });
  const base = (list) => `/EntityList/Calendar/${WEBSITE}/${list}/${viewIds[[LIST, INNER].indexOf(list)]}`;
  const range = '?from=2026-11-01T00:00:00Z&to=2026-12-01T00:00:00Z';
  return {
    ...site,
    feed: async (list) => JSON.parse((await site.get(base(list) + range)).body),
    download: (list) => site.get(`${base(list)}/icalendar`),
  };
}

test('a calendar asks for each of its columns once and has its three date filters in one', async (t) => {
  const { feed, sent } = await calendarSite(t, { description: 'x_note', location: 'x_place' });
  const { success, result } = await feed(LIST);
  // An outer join lists every row of the table.
  assert.deepEqual([success, result.map(({ title }) => title).toSorted()], [1, ['F1', 'F2', 'F3']]);
  const [root] = sentOf(sent.at(-1), 'entity');
  const columns = root.children.filter(({ name }) => name === 'attribute').map(({ attrs }) => attrs.name);
  for (const name of ['x_start', 'x_end', 'x_name', 'x_note', 'x_place'])
    assert.equal(columns.filter((column) => column === name).length, 1, name);
  const dates = elements(root, 'filter').find(({ attrs }) => attrs.type === 'or');
  assert.equal(dates.children.length, 3);
});

test('a calendar over an inner join leaves out the rows without a joined row', async (t) => {
  const { feed } = await calendarSite(t);
  const titles = (await feed(INNER)).result.map(({ title }) => title);
  assert.ok(titles.includes('F1') && !titles.includes('F3'), titles.join());
});

for (const field of ['summary', 'startdate'])
  test(`a calendar cannot show a column of a joined table (${field})`, async (t) => {
    const site = await calendarSite(t, { [field]: 'j.x_name' });
    assert.deepEqual(await site.feed(LIST), {
      success: 0,
      error: 'There was a problem loading data for this calendar.',
    });
    assert.equal((await site.download(LIST)).status, 500);
    const [finding] = await site.findings('CALENDAR_JOINED_COLUMN');
    assert.match(finding.message, /"j\.x_name", a column of a joined table/);
  });

test('a list with an OData feed answers the Page Not Found page', async (t) => {
  const { get } = await joinedViewSite(t, {
    views: { cases },
    list: 'adx_odata_enabled: true\nadx_odata_entitysetname: Cases\nadx_odata_entitytypename: case',
    liquid: { missing: 'Page Not Found' },
    files: { 'portal/m.sitemarker.yml': '- adx_sitemarkerid: m\n  adx_name: Page Not Found\n  adx_pageid: missing' },
  });
  for (const route of ['/_odata', '/_odata/$metadata', '/_odata/Cases']) {
    const { status, body } = await get(route);
    assert.deepEqual([status, body.trim()], [404, 'Page Not Found'], route);
  }
});
