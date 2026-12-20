// @test-kind observation: an @odata.nextLink of the direct Dataverse Web API followed with another Prefer or with options changed beside its $skiptoken, over loopback HTTP, checked against the live answers recorded on 2026-12-20 (dec18 run cov13-odata-query/1797729108151, steps paging.collection.*, paging.apply.*); invented schema, not replay cases
// The follow-up's own Prefer sets the page size; the cookie resumes after its row in the order, also under a changed $filter
// that no longer holds that row; a $top beside a link read without a page size limits that page alone; an $apply link
// writes its colons as they are.
import test from 'node:test';
import assert from 'node:assert/strict';
import { WIDGET, keyRulesApi } from './support/dataverse-key-rules.mjs';

function configure(s) {
  s.tables.widget = Array.from({ length: 6 }, (_, i) => ({
    widgetid: WIDGET(i + 1),
    name: `k:${i + 1}`,
    code: `c-${i + 1}`,
    note: null,
    qty: i + 1,
  }));
}
const ORDER = '$select=name,qty&$orderby=name,widgetid';
const PAGE = (size) => ({ headers: { prefer: `odata.maxpagesize=${size}` } });
const names = (answer) => answer.json.value.map((row) => row.name);
const relative = (link) => link.slice(link.indexOf('/api/data/v9.2/') + '/api/data/v9.2/'.length);
const tokenOf = (link) => /[?&]\$skiptoken=([^&]*)/.exec(link)[1];

async function firstPage(t) {
  const { send } = await keyRulesApi(t, { configure });
  const first = await send('GET', `widgets?${ORDER}`, PAGE(2));
  assert.deepEqual(names(first), ['k:1', 'k:2']);
  return { send, link: relative(first.json['@odata.nextLink']) };
}

test('the follow-up Prefer sets the page size of a followed link', async (t) => {
  const { send, link } = await firstPage(t);
  // collection.same, .none, .size1, .annotations; collection.twice
  assert.deepEqual(names(await send('GET', link, PAGE(2))), ['k:3', 'k:4']);
  assert.deepEqual(names(await send('GET', link, PAGE(2))), ['k:3', 'k:4']);
  assert.deepEqual(names(await send('GET', link)), ['k:3', 'k:4', 'k:5', 'k:6']);
  assert.deepEqual(names(await send('GET', link, PAGE(1))), ['k:3']);
  const annotated = await send('GET', link, { headers: { prefer: 'odata.include-annotations="*"' } });
  assert.deepEqual(names(annotated), ['k:3', 'k:4', 'k:5', 'k:6']);
  assert.equal(annotated.json['@odata.nextLink'], undefined);
});

test('a changed $filter beside the cookie resumes after the cookie row in the order', async (t) => {
  const { send, link } = await firstPage(t);
  // collection.changed.filter: the cookie's row k:2 is outside the new filter; the page starts after it, at k:4.
  const changed = `widgets?$select=name,qty&$filter=qty gt 3&$orderby=name,widgetid&$skiptoken=${tokenOf(link)}`;
  const page = await send('GET', changed.replaceAll(' ', '%20'), PAGE(2));
  assert.deepEqual(names(page), ['k:4', 'k:5']);
  // collection.changed.filter.rest.follow1
  const rest = await send('GET', relative(page.json['@odata.nextLink']), PAGE(2));
  assert.deepEqual(names(rest), ['k:6']);
});

test('a $top beside a link followed without a page size limits that page alone', async (t) => {
  const { send, link } = await firstPage(t);
  // collection.appended.topNoPrefer: three rows after the cookie's; collection.appended.top: one of three is left.
  const alone = await send('GET', `${link}&$top=3`);
  assert.deepEqual(names(alone), ['k:3', 'k:4', 'k:5']);
  assert.equal(alone.json['@odata.nextLink'], undefined);
  assert.deepEqual(names(await send('GET', `${link}&$top=3`, PAGE(2))), ['k:3']);
});

test('an $apply link writes its colons as the request did', async (t) => {
  const { send } = await keyRulesApi(t, { configure });
  // apply.same.page1
  const page = await send('GET', "widgets?$apply=filter(startswith(name,'k:'))/groupby((name))", PAGE(2));
  assert.deepEqual(names(page), ['k:1', 'k:2']);
  assert.match(
    page.json['@odata.nextLink'],
    /\$apply=filter\(startswith\(name,'k:'\)\)\/groupby\(\(name\)\)&\$skiptoken=/,
  );
});
