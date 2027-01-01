// FetchXML column validation, bounded joins with early limits, and the inventory's
// capability table derived from the evaluator.
// @test-kind contract: FetchXML engine limits and LIKE matcher behaviour are Paqvilo's designed runtime contract
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import {
  executeFetch,
  FETCH_UNSUPPORTED_ATTRIBUTES,
  parseXmlDocument,
  planFetch,
  xmlEscapeAttribute,
} from '../lib/fetchxml-engine.mjs';
import { likeMatcher } from '../lib/dataverse-values.mjs';
import { supportOf } from '../webapi-inventory.mjs';
import { readFixture } from './read-projection-fixture.mjs';

const G = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
function store({ complete = true, accounts = 2, contactsPerAccount = 2, settings = {} } = {}) {
  const tables = { account: [], contact: [] };
  for (let a = 0; a < accounts; a++) {
    tables.account.push({ accountid: G(a + 1), name: `Account ${String(a).padStart(4, '0')}` });
    for (let c = 0; c < contactsPerAccount; c++)
      tables.contact.push({
        contactid: G(100000 + a * contactsPerAccount + c),
        fullname: `Contact ${a}-${c}`,
        parentcustomerid: { id: G(a + 1), logical_name: 'account', name: '' },
      });
  }
  return new DataStore({
    state: {
      mappings: {
        account: {
          entitySet: 'accounts',
          idColumn: 'accountid',
          nameColumn: 'name',
          ...(complete
            ? {
                schemaComplete: true,
                fieldMetadata: {
                  accountid: { dataverseType: 'uniqueidentifier' },
                  name: { dataverseType: 'nvarchar' },
                  statecode: { dataverseType: 'state', options: [{ value: 0, label: 'Active' }] },
                },
              }
            : {}),
          relationships: {
            contact_customer_accounts: { entity: 'contact', from: 'accountid', to: 'parentcustomerid', many: true },
          },
        },
        contact: {
          entitySet: 'contacts',
          idColumn: 'contactid',
          nameColumn: 'fullname',
          ...(complete
            ? {
                schemaComplete: true,
                fieldMetadata: {
                  contactid: { dataverseType: 'uniqueidentifier' },
                  fullname: { dataverseType: 'nvarchar' },
                  parentcustomerid: { dataverseType: 'lookup' },
                },
              }
            : {}),
          relationships: {
            parentcustomerid: { entity: 'account', from: 'parentcustomerid', to: 'accountid', many: false },
          },
        },
      },
      tables,
      settings: { permissionMode: 'permissive', ...settings },
    },
  });
}
const linked = (inner) => `<fetch><entity name="account"><attribute name="name"/>${inner}</entity></fetch>`;

test('strict column validation rejects columns complete metadata lacks, in every position', () => {
  const complete = store({ settings: { fetchColumnValidation: 'strict' } });
  const queries = [
    ['<fetch><entity name="account"><attribute name="nosuch"/></entity></fetch>', 'attribute'],
    [linked('<filter><condition attribute="nosuch" operator="eq" value="x"/></filter>'), 'condition'],
    [linked('<order attribute="nosuch"/>'), 'order'],
    [
      linked('<link-entity name="contact" from="nosuch" to="accountid"><attribute name="fullname"/></link-entity>'),
      'join',
    ],
    [
      linked(
        '<link-entity name="contact" from="parentcustomerid" to="nosuch"><attribute name="fullname"/></link-entity>',
      ),
      'join',
    ],
  ];
  for (const [xml, use] of queries)
    assert.throws(
      () => complete.fetchXml(xml, { admin: true }),
      (error) =>
        error.status === 400 &&
        error.details.innerCode === '0x80041103' &&
        error.details.use === use &&
        error.details.attribute === 'nosuch',
      use,
    );
  // Known columns run normally.
  const ok = complete.fetchXml(
    linked(
      '<link-entity name="contact" from="parentcustomerid" to="accountid" alias="c"><attribute name="fullname"/></link-entity>',
    ),
    { admin: true },
  );
  assert.equal(ok.entities.length, 4);
});

test('by default unknown columns of complete metadata are diagnostics; virtual name columns are known', () => {
  // Regression: live pages select statecodename, lookup name columns and environment
  // columns that no exported Solution defines.
  const complete = store();
  const unknown = complete.fetchXml(
    '<fetch><entity name="account"><attribute name="name"/><attribute name="environmentonly"/></entity></fetch>',
    { admin: true },
  );
  assert.equal(unknown.entities.length, 2);
  assert.deepEqual(
    unknown.diagnostics.map(({ code, attribute }) => [code, attribute]),
    [['FETCHXML_COLUMN_UNKNOWN', 'environmentonly']],
  );
  const strict = store({ settings: { fetchColumnValidation: 'strict' } });
  const virtual = strict.fetchXml(
    '<fetch><entity name="contact"><attribute name="fullname"/><attribute name="parentcustomeridname"/><link-entity name="account" from="accountid" to="parentcustomerid" alias="a"><attribute name="statecodename"/></link-entity></entity></fetch>',
    { admin: true },
  );
  assert.equal(virtual.entities.length, 4);
  assert.deepEqual(virtual.diagnostics, []);
});

test("FetchXML records unverified columns of tables whose metadata isn't complete", () => {
  const partial = store({ complete: false });
  const result = partial.fetchXml(linked('<filter><condition attribute="nosuch" operator="null"/></filter>'), {
    admin: true,
  });
  assert.equal(result.entities.length, 2, 'the query runs');
  assert.deepEqual(
    result.diagnostics.map(({ code, entity, attribute, use }) => ({ code, entity, attribute, use })),
    [{ code: 'FETCHXML_COLUMN_UNVERIFIED', entity: 'account', attribute: 'nosuch', use: 'condition' }],
  );
  // A column a stored row has is known.
  assert.deepEqual(partial.fetchXml(linked(''), { admin: true }).diagnostics, []);
});

test('rowaggregate: the inventory reports what the evaluator rejects, from the same table', () => {
  const reason = FETCH_UNSUPPORTED_ATTRIBUTES.attribute.rowaggregate;
  assert.deepEqual(supportOf('fetchxml.attribute.attribute@rowaggregate'), { supported: false, note: reason });
  assert.throws(
    () =>
      planFetch(
        parseXmlDocument(
          '<fetch><entity name="account"><attribute name="name" rowaggregate="CountChildren"/></entity></fetch>',
          { root: 'fetch' },
        ),
      ),
    (error) => error.message === reason,
  );
  assert.equal(supportOf('fetchxml.attribute.attribute@alias').supported, true);
});

const JOIN =
  '<link-entity name="contact" from="parentcustomerid" to="accountid" alias="c"><attribute name="fullname"/></link-entity>';

test('joins stop early when the order allows it; the work stays bounded (performance)', () => {
  // 2,000 accounts with 50 contacts each: a full join is 100,000 rows.
  const big = store({ complete: false, accounts: 2000, contactsPerAccount: 50 });
  // The bound is the work done (stats.joinedRows), not a wall-clock budget that depends on the machine.
  const top = big.fetchXml(
    `<fetch top="5"><entity name="account"><attribute name="name"/><order attribute="name"/>${JOIN}</entity></fetch>`,
    { admin: true },
  );
  assert.deepEqual(
    top.entities.map((row) => [row.name, row['c.fullname']]),
    [0, 1, 2, 3, 4].map((c) => ['Account 0000', `Contact 0-${c}`]),
  );
  assert.equal(top.stats.earlyLimit, 5);
  assert.equal(top.stats.joinedRows, 50, 'only the first account was joined');
  // A later page needs the rows up to its end plus one to know whether more exist
  // (Liquid requests the total by default; this query declines it).
  const page = big.fetchXml(
    `<fetch count="10" page="3" returntotalrecordcount="false"><entity name="account"><attribute name="name"/><order attribute="name" descending="true"/>${JOIN}</entity></fetch>`,
    { admin: true },
  );
  assert.equal(page.entities.length, 10);
  assert.equal(page.entities[0].name, 'Account 1999');
  assert.equal(page.more_records, true);
  assert.equal(page.stats.joinedRows, 50);
  // The Web API profile requests no total unless asked.
  const api = big.fetchXml(
    `<fetch count="10" page="3"><entity name="account"><attribute name="name"/><order attribute="name"/>${JOIN}</entity></fetch>`,
    { admin: true },
    { profile: 'webapi' },
  );
  assert.equal(api.stats.joinedRows, 50);
  // A requested total joins only up to the 5,000-row count limit plus one.
  const counted = big.fetchXml(
    `<fetch count="10" returntotalrecordcount="true"><entity name="account"><attribute name="name"/>${JOIN}</entity></fetch>`,
    { admin: true },
  );
  assert.equal(counted.total_record_count, 5000);
  assert.equal(counted.total_record_count_limit_exceeded, true);
  assert.ok(counted.stats.joinedRows <= 5050, `joined ${counted.stats.joinedRows} rows`);
});

test('a limited fetch discovers root joins once regardless of how many candidates it must visit', () => {
  const account = Array.from({ length: 200 }, (_, i) => ({ accountid: G(i + 1) }));
  const contact = [{ contactid: G(999), parentcustomerid: G(200), fullname: 'Last' }];
  const plan = planFetch(
    parseXmlDocument(`<fetch top="1"><entity name="account"><attribute name="accountid"/>${JOIN}</entity></fetch>`),
  );
  const children = plan.root.children;
  let reads = 0;
  Object.defineProperty(plan.root, 'children', {
    get() {
      reads++;
      return children;
    },
  });
  const run = (accounts) =>
    executeFetch(plan, {
      mapping: (name) => ({ logicalName: name, idColumn: name + 'id' }),
      readableRows: (name) => (name === 'account' ? accounts : contact),
    });
  const expected = run(account.slice(-1));
  assert.equal(expected.entities[0].accountid, G(200));
  const oneRowReads = reads;
  reads = 0;
  assert.deepEqual(run(account).entities, expected.entities);
  assert.equal(reads, oneRowReads);
});

test('a root-only order reads each key once even when the first matching account fills the page', () => {
  let reads = 0;
  const account = [1, 2].map((id) => ({
    accountid: G(id),
    get rank() {
      reads++;
      return id;
    },
  }));
  const contact = Array.from({ length: 100 }, (_, i) => ({
    contactid: G(200 - i),
    parentcustomerid: G(2),
    fullname: String(200 - i),
  }));
  const plan = planFetch(
    parseXmlDocument(
      `<fetch top="2"><entity name="account"><attribute name="accountid"/><order attribute="rank" descending="true"/>${JOIN}</entity></fetch>`,
    ),
  );
  const ctx = {
    mapping: (name) => ({ logicalName: name, idColumn: name + 'id' }),
    readableRows: (name) => ({ account, contact })[name],
  };
  const result = executeFetch(plan, ctx);
  assert.deepEqual(
    result.entities,
    [101, 102].map((id) => ({ accountid: G(2), 'c.fullname': String(id) })),
  );
  assert.equal(reads, account.length);
  assert.equal(result.stats.joinedRows, contact.length);
  assert.throws(
    () => executeFetch(plan, { ...ctx, settings: { fetchJoinRowLimit: 99 } }),
    (error) => error.code === 'UnsupportedQuery' && error.details.joinRows === contact.length,
  );
});

test('a page limit never discards candidates that still need to pass a linked filter', () => {
  const small = store({ complete: false, accounts: 2, contactsPerAccount: 10 });
  const result = small.fetchXml(
    `<fetch top="1"><entity name="account"><attribute name="name"/>${JOIN}
      <filter><condition entityname="c" attribute="fullname" operator="eq" value="Contact 0-9"/></filter>
    </entity></fetch>`,
    { admin: true },
  );
  assert.deepEqual(
    result.entities.map((row) => row['c.fullname']),
    ['Contact 0-9'],
  );
});

test('early limits return the same rows as a full join', () => {
  const small = store({ complete: false, accounts: 30, contactsPerAccount: 3 });
  const early = small.fetchXml(
    `<fetch count="7" page="4"><entity name="account"><attribute name="name"/><order attribute="name"/>${JOIN}</entity></fetch>`,
    { admin: true },
  );
  // Ordering by a linked column needs every joined row first (no early limit).
  const full = small.fetchXml(
    `<fetch><entity name="account"><attribute name="name"/><order attribute="name"/><link-entity name="contact" from="parentcustomerid" to="accountid" alias="c"><attribute name="fullname"/><order attribute="contactid"/></link-entity></entity></fetch>`,
    { admin: true },
  );
  assert.equal(full.stats.earlyLimit, null);
  const byPage = full.entities.slice(21, 28).map((row) => [row.name, row['c.fullname']]);
  assert.deepEqual(
    early.entities.map((row) => [row.name, row['c.fullname']]),
    byPage,
  );
  assert.equal(early.more_records, true);
});

test('a join that would materialise more rows than the local bound fails instead of exhausting memory', () => {
  const bounded = store({
    complete: false,
    accounts: 100,
    contactsPerAccount: 20,
    settings: { fetchJoinRowLimit: 1000 },
  });
  const xml = `<fetch><entity name="account"><attribute name="name"/><link-entity name="contact" from="parentcustomerid" to="accountid" alias="c"><attribute name="fullname"/><order attribute="fullname"/></link-entity></entity></fetch>`;
  assert.throws(
    () => bounded.fetchXml(xml, { admin: true }),
    (error) => error.code === 'UnsupportedQuery' && error.details.limit === 1000,
  );
});

test('one high-fanout root respects the join budget without exceeding JavaScript argument limits', () => {
  const highFanout = store({ complete: false, accounts: 1, contactsPerAccount: 150000 });
  const distinct =
    '<fetch distinct="true"><entity name="account"><attribute name="accountid"/><link-entity name="contact" from="parentcustomerid" to="accountid"/></entity></fetch>';
  assert.deepEqual(highFanout.fetchXml(distinct, { admin: true }).entities, [{ accountid: G(1) }]);
  const early = highFanout.fetchXml(
    `<fetch top="1"><entity name="account"><attribute name="name"/>${JOIN}</entity></fetch>`,
    { admin: true },
  );
  assert.equal(early.entities.length, 1);
  assert.equal(early.entities[0].name, 'Account 0000');
  assert.equal(early.stats.joinedRows, 150000);
  highFanout.state.settings.fetchJoinRowLimit = 1000;
  assert.throws(
    () => highFanout.fetchXml(distinct, { admin: true }),
    (error) => error.code === 'UnsupportedQuery' && error.details.limit === 1000,
  );
});

// @test-kind security: a LIKE pattern from a request must not pin the event loop with backtracking
test('LIKE patterns with repeated wildcards and a final mismatch return without backtracking', () => {
  assert.equal(likeMatcher('%'.repeat(200) + 'b')('a'.repeat(1000)), false);
  assert.equal(likeMatcher('%a'.repeat(60) + 'b')('a'.repeat(2000)), false);
});

const LIKE_VALUES = [
  '',
  'a',
  'abc',
  'ax',
  'a-c',
  'ABC',
  'bx',
  'cx',
  'dx',
  'xbc',
  'aXbXc',
  'abbc',
  'a%c',
  'x[',
  '[',
  '[]x',
  '%]',
  'a',
  'b\\x',
  '-',
];
// One digit per LIKE_VALUES entry: 1 when the pattern matches. Recorded from the regex translation before the matcher changed.
const LIKE_EXPECTED = [
  ['%', '11111111111111111111'],
  ['a%', '01111100001110000100'],
  ['%a', '01000000000000000100'],
  ['%a%', '01111100001110000100'],
  ['a_c', '00101100000010000000'],
  ['_', '01000000000000100101'],
  ['[abc]x', '00010011000000000000'],
  ['[a-c]x', '00010011000000000000'],
  ['[^a-c]x', '00000000100000000000'],
  ['a%b%c', '00100100001100000000'],
  ['%%a', '01000000000000000100'],
  ['', '10000000000000000000'],
  ['abc', '00100100000000000000'],
  ['ABC', '00100100000000000000'],
  ['[]x', '00000000000000000000'],
  ['[^]x', '00000000000000000000'],
  // An unclosed '[' is a set that ends with the pattern: the recorded native contains '[' (LIKE '%[%') finds the text
  // with a percent sign, and begins-with '[' no text that begins with '['.
  ['x[', '00000000000000000000'],
  ['[ab', '01000000000000000100'],
  ['[\\-]x', '00000000000000000000'],
  ['%[%]%', '00000000000010001000'],
  ['%[^]]%', '00000000000000000000'],
];

test('LIKE sets with a backwards range match no character and no pattern text throws', () => {
  assert.equal(likeMatcher('[z-a]x')('bx'), false);
  assert.equal(likeMatcher('[^z-a]x')('bx'), true);
  for (const pattern of ['[z-a]', '[z-ab]x', '[ςa-[-z]', '[]', '[^]', '[a-]', '[a-]x', 'a!', '%[]%']) {
    assert.doesNotThrow(() => likeMatcher(pattern), JSON.stringify(pattern));
  }
});

// @test-kind observation: the expected rows follow the earlier regex translation, except an unclosed '[', which follows the recorded native begins-with '['
test('LIKE matcher keeps the translation semantics for wildcards, sets, folding and empty patterns', () => {
  for (const [pattern, expected] of LIKE_EXPECTED) {
    const match = likeMatcher(pattern);
    assert.equal(
      LIKE_VALUES.map((value) => (match(value) ? '1' : '0')).join(''),
      expected,
      `LIKE ${JSON.stringify(pattern)}`,
    );
  }
});

const charReferenceFilter = (reference) =>
  `<fetch><entity name="account"><attribute name="name"/><filter><condition attribute="name" operator="eq"><value>${reference}</value></condition></filter></entity></fetch>`;

test('FetchXML character references outside the XML character range are a 400 InvalidRequest', () => {
  for (const reference of ['&#x110000;', '&#99999999999;', '&#0;', '&#xD800;']) {
    assert.throws(
      () => parseXmlDocument(`<fetch a="${reference}"/>`, { root: 'fetch' }),
      (error) => error.status === 400 && error.code === 'InvalidRequest',
      `attribute ${reference}`,
    );
    assert.throws(
      () => parseXmlDocument(charReferenceFilter(reference), { root: 'fetch' }),
      (error) => error.status === 400 && error.code === 'InvalidRequest',
      `text ${reference}`,
    );
  }
});

test('valid XML character references and named entities decode to their characters', () => {
  const element = parseXmlDocument('<fetch a="&#65;&#x1F600;&amp;&#x9;&#xD7FF;"/>', { root: 'fetch' });
  assert.equal(element.attrs.a, 'A\u{1F600}&\t\u{D7FF}');
  const filter = parseXmlDocument(charReferenceFilter('&#66;&#x10FFFF;&lt;')).children[0].children[1];
  assert.equal(filter.children[0].children[0].text, 'B\u{10FFFF}<');
});

const charReferenceMappings = {
  x_item: {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    fields: { x_name: { dataverseType: 'nvarchar' } },
  },
};

test('a Web API GET with an out-of-range character reference in FetchXML answers 400', async (t) => {
  const f = await readFixture(t, {
    mappings: charReferenceMappings,
    tables: { x_item: [{ x_itemid: G(1), x_name: 'a', statecode: 0, statuscode: 1 }] },
  });
  const attribute = `<fetch><entity name="x_item"><attribute name="x_name"/><filter><condition attribute="x_name" operator="eq" value="&#x110000;"/></filter></entity></fetch>`;
  const text = `<fetch><entity name="x_item"><attribute name="x_name"/><filter><condition attribute="x_name" operator="in"><value>&#99999999999;</value></condition></filter></entity></fetch>`;
  for (const xml of [attribute, text]) {
    const response = await f.request('GET', `/x_items?fetchXml=${encodeURIComponent(xml)}`);
    assert.equal(response.status, 400);
  }
});

test('count returns the page length and returntotalrecordcount reports the total apart from the page', () => {
  const three = store({ accounts: 3, contactsPerAccount: 0 });
  const page = three.fetchXml(
    '<fetch count="1" returntotalrecordcount="true"><entity name="account"><attribute name="name"/></entity></fetch>',
    { admin: true },
  );
  assert.equal(page.entities.length, 1);
  assert.equal(page.total_record_count, 3);
  assert.equal(page.total_record_count_limit_exceeded, false);
  assert.equal(page.more_records, true);
});

// @test-kind compatibility+contract: Microsoft Learn's FetchXML simple-paging cap, with a local terminal-page representation.
test('FetchXML linked sorting bounds simple paging without limiting cookie continuation', () => {
  const fixture = store({ accounts: 1, contactsPerAccount: 50_002 });
  const visitor = { admin: true };
  const options = { profile: 'webapi', portalRequest: true };
  const linkedPage = (page) =>
    fixture.fetchXml(
      '<fetch count="4096" page="' +
        page +
        '" returntotalrecordcount="true">' +
        '<entity name="account"><attribute name="name"/>' +
        '<link-entity name="contact" from="parentcustomerid" to="accountid">' +
        '<attribute name="fullname"/><order attribute="fullname"/></link-entity></entity></fetch>',
      visitor,
      options,
    );
  const last = linkedPage(13);
  assert.equal(last.entities.length, 848);
  assert.equal(last.more_records, false);
  assert.equal(last.paging_cookie, null);
  assert.equal(last.total_record_count, 5000);
  assert.equal(last.total_record_count_limit_exceeded, true);
  assert.deepEqual(linkedPage(14).entities, []);

  const cookiePage = (page, cookie = null) =>
    fixture.fetchXml(
      '<fetch count="5000" page="' +
        page +
        '"' +
        (cookie ? ' paging-cookie="' + xmlEscapeAttribute(cookie) + '"' : '') +
        '><entity name="contact"><attribute name="contactid"/><order attribute="contactid"/></entity></fetch>',
      visitor,
      options,
    );
  const before = cookiePage(10);
  assert.equal(before.entities.length, 5000);
  assert.equal(before.more_records, true);
  assert.ok(before.paging_cookie);
  const continued = cookiePage(11, before.paging_cookie);
  assert.equal(continued.entities.length, 2);
  assert.equal(continued.more_records, false);
});

test('a distinct paging cookie uses the selected primary key to resume inside equal names', () => {
  const fixture = store({ accounts: 4, contactsPerAccount: 0 });
  const [first, second, third] = fixture.tableRows('account');
  for (const row of [first, second, third]) row.name = 'Same name';
  const fetchPage = ({ count, page = 1, cookie, selectKey = true }) =>
    fixture.fetchXml(
      `<fetch distinct="true" count="${count}" page="${page}"${cookie ? ` paging-cookie="${xmlEscapeAttribute(cookie)}"` : ''}>` +
        '<entity name="account"><attribute name="name"/>' +
        (selectKey ? '<attribute name="accountid"/>' : '') +
        '<order attribute="name" descending="true"/></entity></fetch>',
      { admin: true },
    );
  const start = fetchPage({ count: 2 });
  assert.deepEqual(
    start.entities.map((row) => row.accountid),
    [G(1), G(2)],
  );
  assert.ok(start.paging_cookie);
  const resumed = fetchPage({ count: 1, page: 2, cookie: start.paging_cookie });
  assert.deepEqual(
    resumed.entities.map((row) => row.accountid),
    [G(3)],
  );
  assert.equal(resumed.more_records, true);

  // The key stays usable if the last record of the preceding page disappears.
  fixture.state.tables.account.splice(1, 1);
  const afterRemoval = fetchPage({ count: 1, page: 2, cookie: start.paging_cookie });
  assert.deepEqual(
    afterRemoval.entities.map((row) => row.accountid),
    [G(3)],
  );

  const withoutKey = fetchPage({ count: 1, selectKey: false });
  assert.equal(withoutKey.paging_cookie, null);
  assert.equal(withoutKey.more_records, true);
  const offset = fetchPage({ count: 1, page: 2, cookie: start.paging_cookie, selectKey: false });
  assert.deepEqual(offset.entities, [{ name: 'Account 0003' }]);
  assert.equal(offset.more_records, false);
});

test('a distinct paging cookie resumes from a record sorted by choice label', () => {
  const fixture = store({ accounts: 4, contactsPerAccount: 0 });
  fixture.state.mappings.account.fieldMetadata.statecode.options = [
    { value: 0, label: 'Second' },
    { value: 1, label: 'First' },
  ];
  for (const [index, row] of fixture.tableRows('account').entries()) row.statecode = index % 2;
  const fetchPage = (count, cookie) =>
    fixture.fetchXml(
      `<fetch distinct="true" count="${count}"${cookie ? ` page="2" paging-cookie="${xmlEscapeAttribute(cookie)}"` : ''}>` +
        '<entity name="account"><attribute name="accountid"/><order attribute="statecode"/></entity></fetch>',
      { admin: true },
    );
  const first = fetchPage(2);
  assert.deepEqual(
    first.entities.map((row) => row.accountid),
    [G(2), G(4)],
  );
  assert.ok(first.paging_cookie);
  assert.deepEqual(
    fetchPage(1, first.paging_cookie).entities.map((row) => row.accountid),
    [G(1)],
  );
});

test('distinct joined rows sharing the last primary key use simple paging', () => {
  const fixture = store({ accounts: 2, contactsPerAccount: 2 });
  const fetchPage = (page) =>
    fixture.fetchXml(
      `<fetch distinct="true" count="1" page="${page}"><entity name="account"><attribute name="accountid"/>` +
        '<link-entity name="contact" from="parentcustomerid" to="accountid" alias="c"><attribute name="contactid"/>' +
        '</link-entity></entity></fetch>',
      { admin: true },
    );
  const first = fetchPage(1);
  const second = fetchPage(2);
  assert.deepEqual(first.entities, [{ accountid: G(1), 'c.contactid': G(100000) }]);
  assert.deepEqual(second.entities, [{ accountid: G(1), 'c.contactid': G(100001) }]);
  assert.equal(first.paging_cookie, null);
  assert.equal(second.paging_cookie, null);
  assert.equal(second.more_records, true);
});

test('distinct elastic rows sharing a primary id across nonadjacent partitions use simple paging', () => {
  const [first, middle, last] = [
    { eventid: G(1), name: 'Alpha', partitionid: 'first' },
    { eventid: G(2), name: 'Beta', partitionid: 'first' },
    { eventid: G(1), name: 'Gamma', partitionid: 'second' },
  ];
  const fixture = new DataStore({
    state: {
      mappings: { event: { idColumn: 'eventid', nameColumn: 'name', tableType: 'Elastic' } },
      tables: { event: [first, middle, last] },
      settings: { permissionMode: 'permissive' },
    },
  });
  const fetchPage = (page) =>
    fixture.fetchXml(
      `<fetch distinct="true" count="1" page="${page}"><entity name="event"><attribute name="eventid"/>` +
        '<attribute name="name"/><attribute name="partitionid"/><order attribute="name"/></entity></fetch>',
      { admin: true },
    );
  const pages = [fetchPage(1), fetchPage(2), fetchPage(3)];
  assert.deepEqual(
    pages.map((result) => result.entities),
    [[first], [middle], [last]],
  );
  assert.deepEqual(
    pages.map((result) => result.more_records),
    [true, true, false],
  );
  assert.deepEqual(
    pages.map((result) => result.paging_cookie),
    [null, null, null],
  );
});

test('distinct paging with legacy or missing primary ids only issues a cookie for unique usable ids', () => {
  const fixture = store({ accounts: 4, contactsPerAccount: 0 });
  const rows = fixture.tableRows('account');
  for (const [index, row] of rows.entries()) row.accountid = ['first', 'second', 'outer', 'FOURTH'][index];
  const fetchPage = (page, cookie) =>
    fixture.fetchXml(
      `<fetch distinct="true" count="1" page="${page}"${cookie ? ` paging-cookie="${xmlEscapeAttribute(cookie)}"` : ''}>` +
        '<entity name="account"><attribute name="accountid"/><order attribute="name"/></entity></fetch>',
      { admin: true },
    );
  const first = fetchPage(1);
  assert.ok(first.paging_cookie);
  assert.deepEqual(fetchPage(2, first.paging_cookie).entities, [{ accountid: 'second' }]);

  rows[2].accountid = 'FIRST';
  assert.equal(fetchPage(1).paging_cookie, null);
  delete rows[2].accountid;
  assert.equal(fetchPage(1).paging_cookie, null);
});

test('FetchXML count and page must be positive integers: 0, negative, fractional and non-numeric values are a 400', () => {
  for (const attribute of ['count="0"', 'count="-1"', 'count="1.5"', 'count="abc"', 'count=""', 'page="0"']) {
    assert.throws(
      () =>
        planFetch(
          parseXmlDocument(`<fetch ${attribute}><entity name="account"><attribute name="name"/></entity></fetch>`, {
            root: 'fetch',
          }),
        ),
      (error) => error.status === 400 && error.code === 'InvalidFetchXml',
      attribute,
    );
  }
});
