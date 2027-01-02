// @test-kind observation: recorded 2027-01-01 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site, two runs each, equal in all four: the rows and the text box of each of the 25 cases, on a list with a FetchXML filter (a typed condition and an option, joined by "or" and by "and") and on one with a plain text filter; the names are invented
import test from 'node:test';
import assert from 'node:assert/strict';
import { ticketSite, rowId } from './support/ticket-forms-site.mjs';
import { LIST_FILTER_CASES, LIST_FILTER_ROWS, listFilterFiles } from './support/list-filter-cases.mjs';

const nameOf = ({ Attributes: cells }) => cells.find(({ Name: name }) => name === 'x_name').DisplayValue;

async function listSite(t, settings = {}) {
  const site = await ticketSite(t, {
    settings,
    liquid: `{% include 'entity_list' key: request.params.list %}`,
    files: listFilterFiles,
    mutate: (initial) => {
      initial.tables.x_ticket = LIST_FILTER_ROWS.map((x_name, index) => ({
        x_ticketid: rowId('d', index + 1),
        x_name,
      }));
    },
  });
  const page = (list, mf = '') => site.page(`/?list=${list}${mf && `&mf=${encodeURIComponent(mf)}`}`);
  const read = async ([layout], metaFilter) => {
    const { json } = await site.api('/_services/entity-grid-data.json/site', 'POST', {
      base64SecureConfiguration: layout.Base64SecureConfiguration,
      sortExpression: 'x_name ASC',
      search: '',
      page: 1,
      pageSize: 50,
      filter: null,
      metaFilter,
    });
    return json.Records.map(nameOf);
  };
  const classicLayouts = (html) =>
    JSON.parse(Buffer.from(/data-view-layouts="([^"]+)"/.exec(html)[1], 'base64').toString('utf8'));
  return { site, page, read, classicLayouts };
}

test('the filters of a classic list find the recorded rows', async (t) => {
  const { page, read, classicLayouts } = await listSite(t);
  assert.equal(LIST_FILTER_CASES.length, 25);
  for (const { list, name, address, metaFilter, rows } of LIST_FILTER_CASES)
    await t.test(`${list}: ${name}`, async () => {
      const html = await page(list, address);
      if (address) assert.match(html, /<input [^>]*type="text" name="0" value="Con" id="0"/);
      assert.deepEqual(await read(classicLayouts(html), metaFilter), rows);
    });
});

// @test-kind unproven: how a hosted modern list reads typed text is not recorded; it keeps the local rule, "contains" for a plain text filter and no spaces around a text
test('the filters of a modern list do not follow the recorded rule of a classic one', async (t) => {
  const { site, read } = await listSite(t);
  const layoutsOf = async (index) =>
    (await site.api(`/_services/portal/GetListViewConfiguration/${rowId('f', index)}`, 'GET')).json.layouts;
  const or = await layoutsOf(1);
  const text = await layoutsOf(3);
  const starts = ['Con x', 'Cone', 'Conrad lamp', 'Contoso first'];
  const contains = ['1 Contoso pen', 'Beacon light', ...starts, 'Old Contoso desk'];
  assert.deepEqual(await read(text, '0=Con'), contains);
  assert.deepEqual(await read(text, '0=Con+'), contains);
  assert.deepEqual(await read(or, '0=Con+'), starts);
});

// @test-kind unproven: a space in front of a text and a text of spaces only are not recorded; they keep the local rule
test('a space in front of a typed text does not count, and spaces alone filter nothing', async (t) => {
  const { page, read, classicLayouts } = await listSite(t);
  for (const list of ['or', 'text']) {
    const layouts = classicLayouts(await page(list));
    assert.deepEqual(await read(layouts, '0=%20Cone'), ['Cone'], list);
    assert.deepEqual(await read(layouts, '0=%20%20'), LIST_FILTER_ROWS, list);
  }
});

const squeezed = (html) => html.replaceAll(/\s+/g, ' ').replaceAll(/ ?([<>]) ?/g, '$1');
const PANELS = {
  'Bootstrap 3': {
    settings: {},
    panel: 'content-panel panel panel-default entitylist-filter',
    body: 'panel-body',
    group: 'entitylist-filter-option-group',
    icon: 'input-group-addon',
    apply: 'pull-right',
  },
  'Bootstrap 5': {
    settings: { 'Site/BootstrapV5Enabled': 'true' },
    panel: 'content-panel card entitylist-filter',
    body: 'card-body',
    group: 'entitylist-filter-option-group list-inline-item',
    icon: 'input-group-text',
    apply: 'float-end',
  },
};
for (const [version, { settings, panel, body, group, icon, apply }] of Object.entries(PANELS))
  test(`the filter panel of a ${version} list has the recorded markup, with the text of the address in its box`, async (t) => {
    const { page } = await listSite(t, settings);
    for (const [list, id, option] of [
      [
        'or',
        `EntityList${rowId('f', 1)}`,
        '<li class="entitylist-filter-option" role="presentation"><div class="checkbox"><label><input type="checkbox" name="0" value="1" />Contoso only</label></div></li>',
      ],
      ['text', `EntityList${rowId('f', 3)}`, ''],
    ]) {
      const html = squeezed(await page(list, '0=Con'));
      assert.ok(
        html.includes(
          `<div id="${id}" class="${panel}"><div class="${body}"><ul id="entitylist-filters" class=" list-inline ">` +
            `<li class="${group}"><label class="entitylist-filter-option-group-label h4" data-filter-id="0" for="0">Ticket name</label>` +
            '<ul class="list-unstyled" role="presentation"><div class="entitylist-filter-option-group-box-overflow">' +
            '<li class="entitylist-filter-option" role="presentation"><div class="input-group entitylist-filter-option-text">' +
            `<span class="${icon}"><span class="fa fa-filter" aria-hidden="true"></span></span>` +
            '<input class="form-control has-tooltip" type="text" name="0" value="Con" id="0" title="To search on partial text, use the asterisk (*) wildcard character. "></div></li>' +
            `${option}</div></ul></li></ul><div class="${apply}">` +
            `<button class="btn btn-default btn-entitylist-filter-submit" data-serialized-query="mf" data-target="#${id}">Apply</button></div></div></div>`,
        ),
        html.slice(html.indexOf('<div id="EntityList'), html.indexOf('class="entity-grid')),
      );
    }
  });
