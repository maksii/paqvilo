// @test-kind observation: $skiptoken spellings of the direct Dataverse Web API over loopback HTTP, checked against the live answers recorded on 2026-12-19 (dec18 run cov10-odata-query/1797693533370, steps paging.doublyEncodedCookieOnCollection.*, paging.validCookieOnKeyedRead.*, paging.doublyEncodedEmptyCookieOnCollection.* and their .batch.* steps); invented schema, not replay cases
// The query decoding is the only one: a $skiptoken must arrive as the cookie XML a nextLink carries. A cookie decoded once
// more, or encoded once or twice more, is malformed XML on a collection, on a navigation collection and on a keyed read,
// and in a $batch part. An empty cookie is read by its page number in its decoded and its nextLink spelling.
import test from 'node:test';
import assert from 'node:assert/strict';
import { WIDGET, PART, fault, keyRulesApi } from './support/dataverse-key-rules.mjs';

const MALFORMED = [400, '0x80040201', 'Malformed XML'];
const PAGE = { headers: { prefer: 'odata.maxpagesize=1' } };
const COLLECTION = 'widgets?$select=name&$orderby=name,widgetid';
// The parts name their widget by a column of their own, so the widget id column is not one of theirs.
const NAVIGATION = `widgets(${WIDGET(1)})/widget_parts?$select=name&$orderby=name,partid`;
const KEYED = `widgets(${WIDGET(1)})?$select=name`;
const EMPTY = '<cookie pagenumber="2" pagingcookie="" istracking="False" />';

function configure(s) {
  s.tables.widget.push({ widgetid: WIDGET(3), name: 'w3', code: 'c-3', note: null, qty: 3 });
  const { widgetid, ...fields } = s.mappings.part.fields;
  s.mappings.part.fields = { ...fields, parent: widgetid };
  s.mappings.part.relationships = { parent: { entity: 'widget', from: 'widgetid', to: 'parent', many: false } };
  s.mappings.widget.relationships.widget_parts = { entity: 'part', from: 'widgetid', to: 'parent', many: true };
  s.tables.part = [
    { partid: PART(1), name: 'p1', rank: 1, parent: WIDGET(1) },
    { partid: PART(2), name: 'p2', rank: 2, parent: WIDGET(1) },
  ];
}

// The $skiptoken value as the nextLink writes it, and its decoded, once- and twice-more-encoded spellings.
const rawToken = (answer) => /[?&]\$skiptoken=([^&]*)/.exec(answer.json['@odata.nextLink'])[1];
const spellings = (once) => ({
  decoded: decodeURIComponent(once).replaceAll(' ', '%20'),
  once,
  twice: encodeURIComponent(once),
  thrice: encodeURIComponent(encodeURIComponent(once)),
});
const EMPTY_SPELLINGS = {
  decoded: EMPTY.replaceAll(' ', '%20'),
  once: encodeURIComponent(EMPTY),
  twice: encodeURIComponent(encodeURIComponent(EMPTY)),
  thrice: encodeURIComponent(encodeURIComponent(encodeURIComponent(EMPTY))),
};
const at = (base, token) => `${base}&$skiptoken=${token}`;
const outcome = (answer) => (answer.status === 200 ? 200 : fault(answer));
const part = (url, paged) =>
  `--b\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\nGET ${url} HTTP/1.1\r\nAccept: application/json\r\n${paged ? 'Prefer: odata.maxpagesize=1\r\n' : ''}\r\n`;
const partStatuses = (answer) => [...answer.text.matchAll(/HTTP\/1\.1 (\d{3}) /g)].map((match) => Number(match[1]));

async function matrix(t) {
  const { send } = await keyRulesApi(t, { configure });
  const first = await send('GET', COLLECTION, PAGE);
  assert.equal(first.status, 200);
  const token = spellings(rawToken(first));
  const read = async (base, spelling, paged) => outcome(await send('GET', at(base, spelling), paged ? PAGE : {}));
  return { send, token, read };
}

test('a real cookie reads only in its nextLink spelling, on a collection and a keyed read', async (t) => {
  const { token, read } = await matrix(t);
  // paging.doublyEncodedCookieOnCollection.collection.*
  assert.deepEqual(await read(COLLECTION, token.decoded, true), MALFORMED);
  assert.equal(await read(COLLECTION, token.once, true), 200);
  assert.deepEqual(await read(COLLECTION, token.twice, true), MALFORMED);
  assert.deepEqual(await read(COLLECTION, token.thrice, true), MALFORMED);
  // paging.validCookieOnKeyedRead.keyed.*
  assert.deepEqual(await read(KEYED, token.decoded), MALFORMED);
  assert.equal(await read(KEYED, token.once), 200);
  assert.deepEqual(await read(KEYED, token.twice), MALFORMED);
  assert.deepEqual(await read(KEYED, token.thrice), MALFORMED);
});

test("a collection's cookie on a navigation of another table names a column that table lacks", async (t) => {
  const { token, read } = await matrix(t);
  // paging.doublyEncodedCookieOnCollection.navigation.*
  assert.deepEqual(await read(NAVIGATION, token.decoded, true), MALFORMED);
  assert.deepEqual(await read(NAVIGATION, token.once, true), [
    400,
    '0x80041103',
    "'part' entity doesn't contain attribute with Name = 'widgetid' and NameMapping = 'Platform' (look up attribute by name is case-sensitive).",
  ]);
  assert.deepEqual(await read(NAVIGATION, token.twice, true), MALFORMED);
  assert.deepEqual(await read(NAVIGATION, token.thrice, true), MALFORMED);
});

test('an empty cookie reads its page decoded and as written, and is malformed encoded once more', async (t) => {
  const { read } = await matrix(t);
  // paging.doublyEncodedEmptyCookieOnCollection.collection.* and .keyed.*
  for (const [base, paged] of [
    [COLLECTION, true],
    [KEYED, false],
  ]) {
    assert.equal(await read(base, EMPTY_SPELLINGS.decoded, paged), 200, base);
    assert.equal(await read(base, EMPTY_SPELLINGS.once, paged), 200, base);
    assert.deepEqual(await read(base, EMPTY_SPELLINGS.twice, paged), MALFORMED, base);
    assert.deepEqual(await read(base, EMPTY_SPELLINGS.thrice, paged), MALFORMED, base);
  }
});

test('a $batch part reads the same spellings and the batch stops at the first malformed part', async (t) => {
  const { send, token } = await matrix(t);
  const batch = async (base, spellingsOf, paged) => {
    const body = ['decoded', 'once', 'twice', 'thrice'].map((name) => part(at(base, spellingsOf[name]), paged));
    const answer = await send('POST', '$batch', {
      body: `${body.join('')}--b--\r\n`,
      headers: { 'content-type': 'multipart/mixed; boundary=b' },
    });
    assert.match(answer.text, /"message":"Malformed XML"/);
    return partStatuses(answer);
  };
  // paging.doublyEncodedCookieOnCollection.batch.collection, .batch.navigation, paging.validCookieOnKeyedRead.batch.keyed
  assert.deepEqual(await batch(COLLECTION, token, true), [400]);
  assert.deepEqual(await batch(NAVIGATION, token, true), [400]);
  assert.deepEqual(await batch(KEYED, token, false), [400]);
  // paging.doublyEncodedEmptyCookieOnCollection.batch.collection, .batch.keyed
  assert.deepEqual(await batch(COLLECTION, EMPTY_SPELLINGS, true), [200, 200, 400]);
  assert.deepEqual(await batch(KEYED, EMPTY_SPELLINGS, false), [200, 200, 400]);
});
