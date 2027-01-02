// @test-kind contract: a condition of a list's metadata filter with adx:uiinputtype="text" is typed by the visitor, in the list's panel, in the Liquid filter metafilters and in the grid query; the other values of the attribute keep their meaning
import test from 'node:test';
import assert from 'node:assert/strict';
import { textFilterSite } from './support/text-filter-site.mjs';
import { rowId } from './support/ticket-forms-site.mjs';

const panelOf = (html) => /<ul id="entitylist-filters"[\s\S]*?<button/.exec(html)[0];
const groupsOf = (html) => /<pre id="groups">([\s\S]*?)<\/pre>/.exec(html)[1].split('\n');
const filterOf = (query) => /<filter[\s\S]*<\/filter>/.exec(query)?.[0] ?? null;
const like = (column, value) => `<condition attribute="${column}" operator="like" value="${value}"/>`;

// @test-kind unproven: the text box and the check box are recorded (list-filter-rows.test.mjs); radio buttons beside a text box and a quotation mark in the address are not
test('a typed condition is drawn as the text filter is, beside the check box of a fixed one', async (t) => {
  const { page } = await textFilterSite(t);
  const bootstrap3 = panelOf(await page('Mixed', '0=Con"to'));
  assert.ok(
    bootstrap3.includes(
      '<li class="entitylist-filter-option" role="presentation"><div class="input-group entitylist-filter-option-text"><span class="input-group-addon"><span class="fa fa-filter" aria-hidden="true"></span></span><input class="form-control has-tooltip" type="text" name="0" value="Con&quot;to" id="0" title="To search on partial text, use the asterisk (*) wildcard character. "></div></li>' +
        '<li class="entitylist-filter-option" role="presentation"><div class="checkbox"><label><input type="checkbox" name="0" value="1" /> Only Contoso</label></div></li>',
    ),
    bootstrap3,
  );
  assert.match(bootstrap3, /<label [^>]*for="0">Ticket name<\/label>/);
  const radio = panelOf(await page('Single', '0=1'));
  assert.match(radio, /<input class="form-control" type="text" name="0"/);
  assert.match(radio, /<input type="radio" name="0" value="1" checked="checked" data-checked="true" \/> Only Contoso/);
  assert.equal(/%%/.test(bootstrap3 + radio), false, 'the value of the definition is no label');
});

// @test-kind observation: recorded 2027-01-01 on an enhanced Bootstrap 5 site, two runs: the text box and the check box stand in one box
test('a typed condition of a Bootstrap 5 list stands in the box of the other options', async (t) => {
  const { page } = await textFilterSite(t, { 'Site/BootstrapV5Enabled': 'true' });
  const panel = panelOf(await page('Mixed'));
  assert.equal(panel.split('entitylist-filter-option-group-box-overflow').length, 2, 'one box for the group');
  assert.match(
    panel,
    /input-group-text[\s\S]*<input class="form-control has-tooltip" type="text" name="0" value="" id="0"/,
  );
  assert.match(panel, /<input type="checkbox" name="0" value="1" \/> Only Contoso/);
});

test('typed text narrows the list, and a blank box does not', async (t) => {
  const { ask } = await textFilterSite(t);
  assert.deepEqual(await ask('Mixed', '0=Fabrikam'), ['Fabrikam hose', 'Fabrikam valve']);
  assert.deepEqual(await ask('Mixed', '0=*valve'), ['Fabrikam valve', 'Spare valve']);
  assert.equal((await ask('Mixed', '0=')).length, 4);
  assert.equal((await ask('Mixed', '0=%20')).length, 4);
  assert.deepEqual(await ask('Mixed', '0=&0=1'), ['Contoso pump'], 'the fixed option alone');
});

// @test-kind unproven: the hosted query is not recorded; the platform's public predecessor replaces "*" by "%", adds one "%" at the end and keeps the operator and the type of the filter
test('typed text is the value of its condition: "*" is the wildcard and one follows the text', async (t) => {
  const { ask, queries } = await textFilterSite(t);
  await ask('Mixed', '0=*val*e');
  assert.equal(filterOf(queries[0]), `<filter type="or">${like('x_name', '%val%e%')}</filter>`);
  assert.deepEqual(await ask('Every', '0=*a*'), ['Fabrikam hose'], 'both columns must match');
  assert.equal(filterOf(queries[0]), `<filter type="and">${like('x_name', '%a%%')}${like('x_note', '%a%%')}</filter>`);
});

test('a condition of a linked table is typed or fixed like one of the list table', async (t) => {
  const { page, ask } = await textFilterSite(t);
  assert.match(panelOf(await page('Linked')), /<input class="form-control" type="text" name="0"/);
  assert.deepEqual(await ask('Linked', '0=Fab'), ['Fabrikam hose', 'Fabrikam valve']);
  assert.match(panelOf(await page('LinkedFixed')), /<input type="checkbox" name="0" value="0" \/> Starts with F/);
  assert.deepEqual(await ask('LinkedFixed', '0=0'), ['Fabrikam hose', 'Fabrikam valve']);
});

// @test-kind contract: typed equality passes the literal text to FetchXML on either table. Hosted equality is unrecorded.
test('a typed equality filter matches the full name on the list table or a linked table', async (t) => {
  const { ask, queries } = await textFilterSite(t);
  assert.deepEqual(await ask('Exact', '0=Fabrikam%20hose'), ['Fabrikam hose']);
  assert.deepEqual(await ask('Exact', '0=Fabrikam'), []);
  assert.deepEqual(await ask('LinkedExact', '0=Fabrikam'), ['Fabrikam hose', 'Fabrikam valve']);
  assert.match(queries[0], /<condition attribute="x_name" operator="eq" value="Fabrikam"\/>/);
  assert.deepEqual(await ask('LinkedExact', '0=Fab*'), []);
});

// @test-kind contract: a typed date, number or unequal text must reach the FetchXML comparison as a literal.
test('typed comparisons preserve the value on the listed and linked tables', async (t) => {
  const { ask, queries } = await textFilterSite(t);
  assert.deepEqual(await ask('LinkedDay', '0=2027-01-02'), ['Fabrikam hose', 'Fabrikam valve']);
  assert.match(queries[0], /<condition attribute="x_day" operator="on" value="2027-01-02"\/>/);
  assert.deepEqual(await ask('Minimum', '0=3'), ['Fabrikam hose', 'Spare valve']);
  assert.deepEqual(await ask('Exclude', '0=Fabrikam%20hose'), ['Contoso pump', 'Fabrikam valve', 'Spare valve']);
});

test('ranges without a name show their two values, and a chosen range applies both', async (t) => {
  const { page, ask } = await textFilterSite(t);
  const panel = panelOf(await page('Ranges'));
  assert.match(panel, /value="0" \/> 1 - 2</);
  assert.match(panel, /value="1" \/> Three and more</);
  assert.deepEqual(await ask('Ranges', '0=0'), ['Contoso pump', 'Fabrikam valve']);
});

test('a dynamic condition lists the choices of its column and compares them with its own operator', async (t) => {
  const { page, ask } = await textFilterSite(t);
  assert.match(panelOf(await page('Dynamic')), /value="1" \/> Red<[\s\S]*value="2" \/> Blue</);
  assert.deepEqual(await ask('Dynamic', '0=1'), ['Fabrikam valve', 'Spare valve']);
});

test('the Liquid filter metafilters offers the same options as the panel', async (t) => {
  const { page } = await textFilterSite(t);
  assert.deepEqual(groupsOf(await page('Mixed', '0=Con')), [
    'Ticket name|Multiple',
    '0|text|%%|false|Con',
    '1|option|Only Contoso|false|',
  ]);
  assert.deepEqual(groupsOf(await page('Dynamic', '0=2')), [
    'Ticket name|Multiple',
    '1|dynamic|Red|false|',
    '2|dynamic|Blue|true|',
  ]);
  assert.deepEqual(groupsOf(await page('Customers')), [
    'Customer|Multiple',
    `{${rowId('a', 1)}}|dynamic|Contoso|false|`,
    `{${rowId('a', 2)}}|dynamic|Fabrikam|false|`,
  ]);
});
