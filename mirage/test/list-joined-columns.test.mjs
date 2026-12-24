// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: the associate dialog, the Excel download, the calendar and the OData feed of a list whose view joins another table; invented rows and names
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseXmlDocument } from '../lib/fetchxml-engine.mjs';
import { WEBSITE, contactGrant, id, join, joinedViewSite, view } from './support/joined-view-site.mjs';

const cases = view(join('x_case'));
const LIST = 'd0000000-0000-4000-8000-000000000001';
const INNER = 'd0000000-0000-4000-8000-000000000002';
const elements = (node, name) => [
  ...node.children.filter((child) => child.name === name),
  ...node.children.flatMap((child) => elements(child, name)),
];
const sentOf = (xml, name) => elements(parseXmlDocument(xml, { root: 'fetch' }), name);
const all = ['F1/X1', 'F2/X3', 'F3'];
const linksOf = (xml) => sentOf(xml, 'link-entity');
/** The table and the last part of the path of each finding, and how often it occurred. */
const reported = async ({ findings }) =>
  (await findings('PERMISSION_VIEW_JOIN_UNCHECKED')).map(({ table, path, count = 1 }) => [
    table,
    path.split('/')[2],
    count,
  ]);

test('the associate dialog searches the listed table, ignores a sort by a joined column and offers every row', async (t) => {
  const site = await joinedViewSite(t, {
    subgrids: { Linked: { view: cases, relationship: 'x_item_linked', associate: true } },
  });
  const ask = (request) => site.associateDialog('Linked', request);
  const listed = await ask();
  // Every row is associated already and is offered again. X3 is the name of a row that the visitor may not read.
  assert.deepEqual([listed.rows, listed.count], [all, 3]);
  // One read, one finding.
  assert.deepEqual(await reported(site), [['x_case', 'entity-subgrid-data.json', 1]]);
  // The query has no join to the parent row, and the join of the view no filter.
  const [link, ...others] = linksOf(listed.sent);
  assert.deepEqual([link.attrs.name, link.children.map(({ name }) => name), others], ['x_case', ['attribute'], []]);
  for (const search of ['X1', 'X3']) assert.deepEqual((await ask({ search })).rows, [], search);
  assert.deepEqual((await ask({ search: 'F1' })).rows, ['F1/X1']);
  const searched = await ask({ search: '*2' });
  assert.deepEqual(searched.rows, ['F2/X3']);
  assert.deepEqual(
    sentOf(searched.sent, 'condition').map(({ attrs }) => ({ ...attrs })),
    [{ attribute: 'x_name', operator: 'like', value: '%2%' }],
  );
  const sorted = await ask({ sortExpression: 'j.x_name DESC' });
  assert.deepEqual([sorted.rows, sentOf(sorted.sent, 'order')], [all, []]);
  const second = await ask({ page: 2, pageSize: 1 });
  assert.deepEqual([second.rows, second.count], [['F2/X3'], 3]);
  assert.deepEqual(await reported(site), [['x_case', 'entity-subgrid-data.json', 7]]);
});

test('an Excel download holds every row of the view and asks for 5000', async (t) => {
  const site = await joinedViewSite(t, { views: { cases } });
  const { body, sent, sheet } = await site.excel('cases');
  assert.deepEqual(Object.keys(body), ['success', 'sessionKey']);
  assert.equal(body.success, true);
  assert.equal(parseXmlDocument(sent, { root: 'fetch' }).attrs.count, '5000');
  const [link] = linksOf(sent);
  assert.deepEqual(
    link.children.map(({ name }) => name),
    ['attribute'],
  );
  const texts = [...sheet.matchAll(/>([^<>]+)<\/t>/g)].map(([, text]) => text);
  assert.deepEqual(texts, ['x_name', 'x_name (x_case)', 'F1', 'X1', 'F2', 'X3', 'F3']);
  assert.deepEqual(await reported(site), [['x_case', 'download-as-excel', 1]]);
});

/** A site whose lists LIST (outer join) and INNER show a calendar; `fields` names its columns by the part of the calendar, `starts` the start of each row. */
async function calendarSite(t, { fields = {}, edit, pairs, starts = [] } = {}) {
  const views = { cases, inner: view(pairs ?? join('x_case', 'inner')) };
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
      edit?.(state);
      for (const name of ['x_start', 'x_end']) state.mappings.x_ref.fields[name] = { dataverseType: 'datetime' };
      state.tables.x_ref.forEach((row, index) => {
        const x_start = starts[index] ?? '2026-11-03T09:00:00Z';
        Object.assign(row, { x_start, x_end: starts[index] ?? '2026-11-03T10:00:00Z' });
      });
    },
  });
  const base = (list) => `/EntityList/Calendar/${WEBSITE}/${list}/${viewIds[[LIST, INNER].indexOf(list)]}`;
  const range = '?from=2026-11-01T00:00:00Z&to=2026-12-01T00:00:00Z';
  return {
    ...site,
    feed: async (list) => JSON.parse((await site.get(base(list) + range)).body),
    download: (list) => site.open(`${base(list)}/icalendar`),
  };
}

/** The titles of the events of a list. */
const titles = async ({ feed }, list) => (await feed(list)).result.map(({ title }) => title).toSorted();

test('a calendar asks for each of its columns once and has its three date filters in one', async (t) => {
  const { feed, sent } = await calendarSite(t, { fields: { description: 'x_note', location: 'x_place' } });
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

test('a calendar over an inner join shows a row whose joined row the visitor may not read', async (t) => {
  const site = await calendarSite(t);
  assert.deepEqual(await titles(site, INNER), ['F1', 'F2']);
  const [link] = linksOf(site.sent.at(-1));
  assert.deepEqual(
    link.children.map(({ name }) => name),
    ['attribute'],
  );
  assert.deepEqual(await reported(site), [['x_case', 'Calendar', 1]]);
});

test('a calendar shows one event for each pair of an inner join', async (t) => {
  const pairs =
    '<link-entity name="x_case" from="x_item" to="x_item" alias="j" link-type="inner"><attribute name="x_name"/></link-entity>';
  // F1 to F3 belong to the item of X1, X2 and the foreign X3.
  assert.deepEqual(
    await titles(await calendarSite(t, { pairs }), INNER),
    ['F1', 'F2', 'F3'].flatMap((name) => [name, name, name]),
  );
});

// @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs: the iCalendar address sends no filter for a joined table, so a foreign joined row shows its event
test('the iCalendar address has the events of the feed, one for each pair, foreign ones included', async (t) => {
  const site = await calendarSite(t);
  const { status, type, body } = await site.download(INNER);
  assert.deepEqual([status, type], [200, 'text/calendar; charset=utf-8']);
  assert.deepEqual(body.match(/(?<=SUMMARY:)\S+/g).toSorted(), ['F1', 'F2']);
  const [link] = linksOf(site.sent.at(-1));
  assert.deepEqual(
    link.children.map(({ name }) => name),
    ['attribute'],
  );
  assert.deepEqual(await reported(site), [['x_case', 'Calendar', 1]]);
  const pairs =
    '<link-entity name="x_case" from="x_item" to="x_item" alias="j" link-type="inner"><attribute name="x_name"/></link-entity>';
  const uids = (await (await calendarSite(t, { pairs })).download(INNER)).body.match(/(?<=UID:)\S+/g);
  assert.deepEqual([uids.length, new Set(uids).size], [9, 3]);
});

test('the iCalendar address asks for ten years before to ten years after now', async (t) => {
  const years = (count) => new Date(new Date().setUTCFullYear(new Date().getUTCFullYear() + count));
  const site = await calendarSite(t, {
    starts: [years(-9), years(9), years(-11)].map((date) => date.toISOString()),
  });
  assert.deepEqual((await site.download(LIST)).body.match(/(?<=SUMMARY:)\S+/g).toSorted(), ['F1', 'F2']);
  const dates = sentOf(site.sent.at(-1), 'filter').find(({ attrs }) => attrs.type === 'or');
  assert.equal(dates.children.length, 3);
});

// @test-kind security+unproven: the rows of a CSV download are not recorded, so it keeps the permission of the joined table
test('a CSV download keeps the permission of the joined table', async (t) => {
  const csv = await joinedViewSite(t, { views: { cases } });
  const text = await csv.download('cases');
  assert.ok(text.includes('X1') && text.includes('F2') && !text.includes('X3'), text);
  assert.deepEqual(await reported(csv), []);
});

// @test-kind security+unproven: only the dialog of a many-to-many subgrid is recorded, so that of a one-to-many one keeps the permission of the joined table
test('the associate dialog of a one-to-many subgrid keeps the permission of the joined table', async (t) => {
  const site = await joinedViewSite(t, {
    subgrids: { Owned: { view: cases, relationship: 'x_item_refs', associate: true } },
  });
  assert.deepEqual((await site.associateDialog('Owned')).rows, ['F1/X1', 'F2', 'F3']);
  for (const search of ['X1', 'X3'])
    assert.deepEqual((await site.associateDialog('Owned', { search })).rows, [], search);
  assert.deepEqual(await reported(site), []);
});

// @test-kind security+observation: recorded 2026-12-24, two runs, for the grids of a list: the listed table's own permission holds
test('the permission of the listed table holds in the dialog, the workbook and the calendar', async (t) => {
  // F1 and F3 are the visitor's; F1 leads to the foreign X3.
  const edit = (state) => {
    state.permissions = [...state.permissions.filter(({ entity }) => entity !== 'x_ref'), contactGrant('ref', 'x_ref')];
    state.tables.x_ref[0].x_case = { id: id('23'), logical_name: 'x_case' };
  };
  const site = await joinedViewSite(t, {
    views: { cases },
    subgrids: { Linked: { view: cases, relationship: 'x_item_linked', associate: true } },
    edit,
  });
  assert.deepEqual((await site.associateDialog('Linked')).rows, ['F1/X3', 'F3']);
  const { sheet } = await site.excel('cases');
  assert.ok(sheet.includes('>X3</t>') && !sheet.includes('>F2</t>'));
  const calendar = await calendarSite(t, { edit });
  assert.deepEqual(await titles(calendar, LIST), ['F1', 'F3']);
  assert.deepEqual(await titles(calendar, INNER), ['F1']);
  assert.deepEqual((await calendar.download(INNER)).body.match(/(?<=SUMMARY:)\S+/g), ['F1']);
});

// @test-kind security+unproven: a join inside a join of these grids and enhanced authorization are not recorded, so both keep the permissions
test('nested joins and enhanced authorization stay checked in the dialog and the workbook', async (t) => {
  const nested = view(
    `<link-entity name="x_item" from="x_itemid" to="x_item" alias="p" link-type="outer"><link-entity name="x_none" from="x_item" to="x_itemid" alias="j" link-type="outer"><attribute name="x_name"/></link-entity></link-entity>`,
  );
  for (const [listed, enhanced] of [
    [nested, false],
    [cases, true],
  ]) {
    const site = await joinedViewSite(t, {
      views: { cases: listed },
      subgrids: { Linked: { view: listed, relationship: 'x_item_linked', associate: true } },
      enhanced,
    });
    const { rows } = await site.associateDialog('Linked');
    assert.deepEqual(rows, enhanced ? ['F1/X1', 'F2', 'F3'] : ['F1', 'F2', 'F3']);
    assert.doesNotMatch((await site.excel('cases')).sheet, />X3</);
    assert.ok(!(await reported(site)).some(([table]) => table !== 'x_item'));
  }
});

for (const field of ['summary', 'startdate'])
  test(`a calendar cannot show a column of a joined table (${field})`, async (t) => {
    const site = await calendarSite(t, { fields: { [field]: 'j.x_name' } });
    assert.deepEqual(await site.feed(LIST), {
      success: 0,
      error: 'There was a problem loading data for this calendar.',
    });
    const { status, type, body } = await site.download(LIST);
    assert.deepEqual([status, type], [500, 'text/html; charset=utf-8']);
    assert.match(body, /<title>We're sorry, but something went wrong \(500\)<\/title>/);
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
