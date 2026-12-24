// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs, unless a line says otherwise: the metadata filter of a list on a choices (multi-select) column, its panel, its query and its answers, on an invented table
import test from 'node:test';
import assert from 'node:assert/strict';
import { choicesFilterSite } from './support/choices-filter-site.mjs';

const names = ({ json }) =>
  json.Records.map((record) => record.Attributes.find((attribute) => attribute.Name === 'x_name').DisplayValue);
const PANEL = /<div id="EntityList[^"]*" class="[^"]*entitylist-filter"/;
const APPLY = /<button class="[^"]*btn-entitylist-filter-submit"/;
const boxes = (html) =>
  [...html.matchAll(/<input type="checkbox" name="(\d)" value="(\d+)" \/> (\w+)</g)].map(([, ...box]) => box.join(' '));
const equals = (column, ...values) =>
  `<filter type="or">${values.map((value) => `<condition attribute="${column}" operator="eq" value="${value}"/>`).join('')}</filter>`;
const filterOf = (query) => /<filter[\s\S]*<\/filter>/.exec(query)?.[0] ?? null;
const distinct = (query) => /^<fetch[^>]* distinct="true"/.test(query);

test('a dynamic filter on a choices column removes the whole filter panel, also beside one on a choice column', async (t) => {
  const { page } = await choicesFilterSite(t);
  const colours = (id) => [`${id} 771200001 Red`, `${id} 771200002 Green`, `${id} 771200003 Blue`];
  const one = await page('One');
  assert.equal(PANEL.test(one), true);
  assert.equal(APPLY.test(one), true);
  assert.deepEqual(boxes(one), colours(0));
  for (const list of ['Many', 'Both']) {
    const html = await page(list);
    assert.equal(html.includes('data-view-layouts="'), true, `${list} shows its grid`);
    assert.equal(PANEL.test(html), false, list);
    assert.equal(APPLY.test(html), false, list);
    assert.deepEqual(boxes(html), [], list);
  }
});

test('the grid request compares a choices column with eq, so only a row with exactly this choice is found', async (t) => {
  const { ask, queries } = await choicesFilterSite(t);
  const all = await ask('Many');
  assert.equal(all.status, 200);
  assert.equal(all.json.ItemCount, 4);
  assert.equal(filterOf(queries[0]), null);
  assert.equal(distinct(queries[0]), false, 'a query without a chosen filter is not distinct');

  const red = await ask('Many', '0=771200001');
  assert.equal(red.status, 200);
  assert.deepEqual(names(red), ['Holds red']);
  assert.equal(filterOf(queries[0]), equals('x_colours', 771200001));
  assert.equal(distinct(queries[0]), true);

  const choice = await ask('One', '0=771200001&0=771200003');
  assert.deepEqual(names(choice).sort(), ['Holds blue', 'Holds red']);
  assert.equal(filterOf(queries[0]), equals('x_colour', 771200001, 771200003));
  assert.equal(distinct(queries[0]), true);
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, one run: the same grid request with another value and with two values
test('a value that a row holds beside another finds nothing, and two values are two eq conditions', async (t) => {
  const { ask, queries } = await choicesFilterSite(t);
  assert.deepEqual(names(await ask('Many', '0=771200002')), [], 'Red and green is not equal to green');
  assert.equal(filterOf(queries[0]), equals('x_colours', 771200002));
  assert.deepEqual(names(await ask('Many', '0=771200001&0=771200002')), ['Holds red']);
  assert.equal(filterOf(queries[0]), equals('x_colours', 771200001, 771200002));
});

test('a fixed filter set on a choices column is drawn; eq compares and contain-values answers 500', async (t) => {
  const { page, ask } = await choicesFilterSite(t);
  const options = (id) => [`${id} 0 Red`, `${id} 1 Green`, `${id} 2 Blue`];
  assert.deepEqual(boxes(await page('Fixed')), [...options(0), ...options(1)]);
  assert.deepEqual(names(await ask('Fixed', '0=0')), ['Holds red']);
  const refused = await ask('Fixed', '1=0');
  assert.equal(refused.status, 500);
  const id = /Attribute Id: ([0-9a-f-]{36})"\}$/.exec(refused.text)?.[1];
  assert.equal(
    refused.text,
    `{"InternalServerError":500,"Message":"The value passed for ConditionOperator.ContainValues is empty. Attribute Name: x_colours, Attribute Id: ${id}"}`,
  );
});

test('a query is distinct only when the definition says so and a filter is chosen', async (t) => {
  const { ask, queries } = await choicesFilterSite(t);
  for (const [list, chosen] of [
    ['One', true],
    ['NotDistinct', false],
  ]) {
    await ask(list);
    assert.equal(distinct(queries[0]), false, `${list}, nothing chosen`);
    assert.deepEqual(names(await ask(list, '0=771200001')), ['Holds red']);
    assert.equal(distinct(queries[0]), chosen, `${list}, one option chosen`);
  }
});

test('a fixed filter set with not-contain-values is drawn, and one or two chosen options answer 500', async (t) => {
  const { page, ask } = await choicesFilterSite(t);
  assert.deepEqual(boxes(await page('Excluded')), ['0 0 Red', '0 1 Green', '0 2 Blue']);
  for (const chosen of ['0=0', '0=0&0=1']) {
    const refused = await ask('Excluded', chosen);
    assert.equal(refused.status, 500, chosen);
    assert.match(
      refused.text,
      /^\{"InternalServerError":500,"Message":"The value passed for ConditionOperator\.DoesNotContainValues is empty\. Attribute Name: x_colours, Attribute Id: [0-9a-f-]{36}"\}$/,
    );
  }
});

test('a dynamic filter on a choices column removes a text and a lookup group beside it', async (t) => {
  const { page } = await choicesFilterSite(t);
  const groups = (html) => [...html.matchAll(/data-filter-id="(\d)"/g)].map(([, id]) => id);
  const others = await page('Others');
  assert.deepEqual(groups(others), ['0', '1'], 'without the choices group both are drawn');
  assert.equal(APPLY.test(others), true);
  const beside = await page('Beside');
  assert.equal(beside.includes('data-view-layouts="'), true);
  assert.deepEqual(groups(beside), []);
  assert.equal(PANEL.test(beside), false);
  assert.equal(APPLY.test(beside), false);
});
