// @test-kind contract: $expand rules and expanded-collection links are the Paqvilo design of the simulated Dataverse Web API
// $expand rules and expanded-collection links for the simulated Dataverse Web API.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataError } from '../lib/data-error.mjs';
import { createExpandParser, parseExpand } from '../lib/odata-query.mjs';
import { decodeSkipToken, parseDataverseRoute, parsePrefer } from '../lib/dataverse-odata.mjs';
import { assertExpand, assertExpandText, childLinks } from '../lib/dataverse-expand.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { baseCurrencyId, createPrincipals, ensureSecurityModel } from '../lib/dataverse-security.mjs';
import { createChangeLog } from '../lib/dataverse-changes.mjs';
import { createRecordHandlers } from '../lib/dataverse-records.mjs';

const ORIGIN = 'http://127.0.0.1:5555';
const VERSION = 'v9.2';
const ID = '6f1d7c1e-2b3a-4c5d-8e9f-0a1b2c3d4e5f';
const ORG = '6f1d7c1e-2b3a-4c5d-8e9f-0a1b2c3d4e5f';
const ADMIN_OID = 'aaaaaaaa-0000-4000-8000-000000000001';
const EURO = '66666666-6666-4666-8666-666666666611';
const BASE_ROW = '77777777-7777-4777-8777-777777777701';
const EURO_ROW = '77777777-7777-4777-8777-777777777702';
const NONE_ROW = '77777777-7777-4777-8777-777777777703';
const PAGING =
  'Only $select and $filter clause can be provided while doing $expand on many-to-one relationship or nested one-to-many relationship.';

test('a request reuses only the syntax of the same $expand text in its own dialect', () => {
  const read = createExpandParser('dataverse');
  const text = 'widget_gadgets($orderby=name;$select=name;$expand=part($select=code))';
  const items = read(text);
  assert.strictEqual(read(text), items);
  assert.deepEqual(items[0].optionOrder, ['orderby', 'select', 'expand']);
  assert.equal(Object.keys(items[0]).includes('optionOrder'), false);
  assert.notStrictEqual(createExpandParser('dataverse')(text), items);
  assert.throws(() => read('widget_gadgets('));
  assert.strictEqual(read(text), items);
  assert.deepEqual(read(null), []);
  assert.equal(read('widget_gadgets($select=rank)')[0].select, 'rank');
  assert.equal(read('widget_gadgets/$ref')[0].ref, '$ref');
  assert.throws(() => createExpandParser()('widget_gadgets/$ref'));
});

// Schema: widget has gadgets (one-to-many), tags (N:N) and a lookup to gadget.
const gadget = { logicalName: 'gadget', entitySet: 'gadgets', relationships: {} };
const tag = { logicalName: 'tag', entitySet: 'tags', relationships: {} };
const widget = {
  logicalName: 'widget',
  entitySet: 'widgets',
  relationships: {
    widget_gadgets: { many: true, target: gadget },
    widget_tags: { many: true, intersect: { entity: 'widget_tag' }, target: tag },
    primarygadgetid: { many: false, target: gadget },
  },
};
gadget.relationships.owninguser = { many: false, target: tag };

const resolve = (mapping, navigation) => mapping.relationships?.[navigation] ?? null;

function expectError(fn, message, innerCode = '0x80060888') {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof DataError);
    assert.equal(error.status, 400);
    assert.equal(error.details?.innerCode, innerCode);
    assert.equal(error.message, message);
    return true;
  });
}

test('documented single-level and nested expands with $select and $filter pass', () => {
  const items = parseExpand(
    "widget_gadgets($select=name;$filter=name eq 'a';$orderby=name desc),primarygadgetid($select=name)",
  );
  assert.doesNotThrow(() => assertExpand(items, widget, resolve));
  const nested = parseExpand("widget_gadgets($select=name;$filter=name eq 'a';$expand=owninguser($select=name))");
  assert.doesNotThrow(() => assertExpand(nested, widget, resolve));
});

test('a nested lookup does not consume another root join, but a sixteenth root lookup is rejected', () => {
  const names = Array.from({ length: 16 }, (_, index) => 'gadget' + index);
  const lookups = Object.fromEntries(names.map((name) => [name, { many: false, target: gadget }]));
  const lookupMapping = { logicalName: 'w', relationships: lookups };
  const fifteen = names.slice(0, 15);
  assert.doesNotThrow(() => assertExpand(parseExpand(fifteen.join(',')), lookupMapping, resolve));
  const nested = fifteen.map((name) => name + '($expand=owninguser)').join(',');
  assert.doesNotThrow(() => assertExpand(parseExpand(nested), lookupMapping, resolve));
  expectError(
    () => assertExpand(parseExpand(names.join(',')), lookupMapping, resolve),
    'The number of root lookup expansions exceeded the limit of 15.',
    '0x80040203',
  );
});

test('$top or $orderby on a collection child is rejected only when the query nests', () => {
  assert.doesNotThrow(() => assertExpand(parseExpand('widget_gadgets($top=2;$orderby=name)'), widget, resolve));
  expectError(
    () => assertExpand(parseExpand('widget_gadgets($top=2),primarygadgetid($expand=owninguser)'), widget, resolve),
    PAGING,
  );
  expectError(
    () => assertExpand(parseExpand('widget_gadgets($orderby=name;$expand=owninguser)'), widget, resolve),
    PAGING,
  );
  expectError(
    () => assertExpand(parseExpand('primarygadgetid($expand=owninguser),widget_gadgets($top=1)'), widget, resolve),
    PAGING,
  );
});

// @test-kind observation: Dataverse v9.2 GET systemusers with a flat many-to-many expansion beside a nested lookup (200) and beside a nested one-to-many collection (400), both orders, captured 2026-12-22
test('a sibling N:N is refused only beside a nested collection, under the name nested below that collection', () => {
  const beside = (sibling) => [`widget_tags($select=name),${sibling}`, `${sibling},widget_tags($select=name)`];
  for (const text of beside('widget_gadgets($expand=owninguser)'))
    for (const limited of [false, true])
      expectError(
        () => assertExpand(parseExpand(text), widget, resolve, false, { limited }),
        "The navigation property 'owninguser' cannot be expanded. Only many-to-one relationships are supported for nested expansion.",
      );
  for (const sibling of ['primarygadgetid($select=name)', 'primarygadgetid($expand=owninguser($select=name))'])
    for (const text of beside(sibling))
      assert.doesNotThrow(() => assertExpand(parseExpand(text), widget, resolve, false, { limited: true }));
});

// @test-kind observation: Dataverse v9.2 GET keyed row and collection, lookup paging captures 2026-12-15.
test('$top and $orderby on a lookup depend on whether the root is a keyed row', () => {
  for (const option of ['$top=1', '$orderby=name']) {
    const items = parseExpand(`primarygadgetid(${option})`);
    expectError(() => assertExpand(items, widget, resolve), PAGING);
    assert.doesNotThrow(() => assertExpand(items, widget, resolve, true));
  }
});

test('expand option values are percent-encoded once in the nextLink, nested values included', () => {
  const [item] = parseExpand("widget_gadgets($filter=name eq 'A&B #1';$expand=owninguser($filter=name eq 'x&y'))");
  const link = childLinks(ORIGIN, VERSION, 'widgets', ID, 'widget_gadgets', item);
  const query = new URL(link.url).searchParams;
  assert.equal(query.get('$filter'), "name eq 'A&B #1'");
  assert.equal(query.get('$expand'), "owninguser($filter=name eq 'x&y')");
});

test('a semicolon-quote-count sequence inside a string literal is not an expand option', () => {
  assert.doesNotThrow(() => assertExpandText("widget_gadgets($filter=name eq ';$count=1')"));
});

test('a nested one-to-many child with $top is rejected even when its parent is single-valued', () => {
  const tree = { logicalName: 'root', relationships: { widget: { many: false, target: widget } } };
  expectError(() => assertExpand(parseExpand('widget($expand=widget_gadgets($top=1))'), tree, resolve), PAGING);
});

// @test-kind observation: Dataverse v9.2 GET systemusers with a lookup nested below a many-to-many expansion, captured 2026-12-22
test('nested expansion under an N:N navigation is rejected with the nested navigation name', () => {
  expectError(
    () => assertExpand(parseExpand('widget_tags($select=name;$expand=owninguser)'), widget, resolve),
    "The navigation property 'owninguser' cannot be expanded. Only many-to-one relationships are supported for nested expansion.",
  );
  assert.doesNotThrow(() => assertExpand(parseExpand('widget_tags($select=name)'), widget, resolve));
});

// @test-kind observation: Dataverse v9.2 self-referencing many-to-many with a nested child collection captured 2026-12-15
test('a collection read rejects a child collection nested under peers and names the child navigation', () => {
  const root = { ...widget, relationships: { ...widget.relationships } };
  root.relationships.peers = { many: true, intersect: { entity: 'peer' }, target: root };
  const items = parseExpand('peers($select=name;$expand=widget_gadgets($select=name))');
  assert.doesNotThrow(() => assertExpand(items, root, resolve, true));
  expectError(
    () => assertExpand(items, root, resolve),
    "The navigation property 'widget_gadgets' cannot be expanded. Only many-to-one relationships are supported for nested expansion.",
  );
});

test('$ref is accepted on a lookup and rejected on a collection', () => {
  const ref = (navigation) => ({ ...parseExpand(navigation)[0], ref: true });
  assert.doesNotThrow(() => assertExpand([ref('primarygadgetid')], widget, resolve));
  expectError(
    () => assertExpand([ref('widget_gadgets')], widget, resolve),
    'Expand with $ref is only supported on lookup type navigation property.',
  );
});

// @test-kind observation: Dataverse v9.2 keyed GET with nested options on lookup and collection captures 2026-12-15.
test('Dataverse checks nested option values and leaves portal option parsing separate', () => {
  const check = (option) =>
    assertExpand(parseExpand(`widget_gadgets(${option})`, 0, 'dataverse'), widget, resolve, true);
  expectError(() => assertExpandText('widget_gadgets($skip=1)'), 'Skip Clause is not supported in CRM');
  for (const option of ['$count=true', '$count=false', '$search=abc']) assert.doesNotThrow(() => check(option));
  expectError(
    () => check('$levels=1'),
    "The $level option on navigation property 'widget_gadgets' is not allowed, because the related entity type 'Microsoft.Dynamics.CRM.gadget' could not be cast to source entity type 'Microsoft.Dynamics.CRM.widget'.",
  );
  expectError(() => check('$count=garbage'), "Count option must be a boolean value, it is set to 'garbage' instead.");
  expectError(() => check('$top=0'), 'Invalid value for $top query option.');
  expectError(() => check('$top=wrong'), "Top option must be a non-negative integer, it is set to 'wrong' instead.");
  expectError(() => check('$foo=true'), "Term '($foo=true)' is not valid in a $select or $expand expression.");
  assert.doesNotThrow(() => assertExpandText('widget_gadgets($select=name;$top=2;$skiptoken=x)'));
});

// @test-kind contract: extending Dataverse expansion syntax must leave the portal dialect unchanged.
test('portal expansion grammar still rejects Dataverse-only options and reference paths', () => {
  for (const option of ['$count=true', '$search=abc', '$levels=2'])
    assert.throws(() => parseExpand(`widget_gadgets(${option})`), /Unsupported expand option/);
  assert.throws(() => parseExpand('primarygadgetid/$ref'), /Malformed expand/);
});

test('an unknown navigation property is rejected', () => {
  assert.throws(
    () => assertExpand(parseExpand('nosuch'), widget, resolve),
    (error) => {
      assert.ok(error instanceof DataError);
      assert.equal(error.code, 'InvalidAttribute');
      return error.message === "Could not find a navigation property named 'nosuch' on widget.";
    },
  );
});

test('collection child link without nesting carries the options and no $skiptoken', () => {
  const [item] = parseExpand("widget_gadgets($select=name;$filter=name eq 'a';$top=2)");
  const link = childLinks(ORIGIN, VERSION, 'widgets', ID, 'widget_gadgets', item, {
    nested: false,
    token: { pageNumber: 2, lastId: ID, firstId: ID, idColumn: 'gadgetid', countOfRecords: 2 },
  });
  assert.equal(link.key, 'widget_gadgets@odata.nextLink');
  assert.equal(
    link.url,
    `${ORIGIN}/api/data/v9.2/widgets(${ID})/widget_gadgets?$select=name&$filter=name%20eq%20'a'&$top=2`,
  );
});

test('nested child link with a token carries the $skiptoken and its countOfRecords', () => {
  const [item] = parseExpand('widget_gadgets($select=name;$expand=owninguser($select=name))');
  const token = { pageNumber: 2, lastId: ID, firstId: ID, idColumn: 'gadgetid', countOfRecords: 1 };
  const link = childLinks(ORIGIN, VERSION, 'widgets', ID, 'widget_gadgets', item, { nested: true, token });
  const prefix = `${ORIGIN}/api/data/v9.2/widgets(${ID})/widget_gadgets?$select=name&$expand=owninguser($select=name)&$skiptoken=`;
  assert.ok(link.url.startsWith(prefix), link.url);
  const skiptoken = new URL(link.url).searchParams.get('$skiptoken');
  assert.deepEqual(decodeSkipToken(skiptoken), {
    pageNumber: 2,
    lastId: ID,
    firstId: ID,
    idColumn: 'gadgetid',
    countOfRecords: 1,
  });
});

test('nested link without a token has no $skiptoken', () => {
  const [item] = parseExpand('widget_gadgets($expand=owninguser)');
  const link = childLinks(ORIGIN, VERSION, 'widgets', ID, 'widget_gadgets', item, { nested: true });
  assert.equal(link.url, `${ORIGIN}/api/data/v9.2/widgets(${ID})/widget_gadgets?$expand=owninguser`);
});

// A ledger row of an invented table whose transaction currency lookup is declared as a single-valued relationship.
async function currencyHarness() {
  const text = { dataverseType: 'nvarchar' };
  const state = emptyState();
  state.mappings.ledger = {
    logicalName: 'ledger',
    entitySet: 'ledgers',
    idColumn: 'ledgerid',
    nameColumn: 'name',
    relationships: {
      transactioncurrencyid: {
        entity: 'transactioncurrency',
        from: 'transactioncurrencyid',
        to: 'transactioncurrencyid',
        many: false,
      },
    },
    fields: { name: text, creditlimit: { dataverseType: 'money' }, transactioncurrencyid: { dataverseType: 'lookup' } },
  };
  state.tables.ledger = [];
  const settings = {
    organizationId: ORG,
    tenantId: 'tenant-test',
    uniqueName: 'testorg',
    friendlyName: 'Test Org',
    version: '9.2.25041.00000',
    users: [{ objectId: ADMIN_OID, upn: 'admin@example.test', displayName: 'Admin', roles: ['System Administrator'] }],
  };
  const store = await new DataStore({ state }).init();
  await ensureSecurityModel(store, settings);
  store.state.tables.transactioncurrency.push({
    transactioncurrencyid: EURO,
    currencyname: 'Invented euro',
    isocurrencycode: 'XEU',
    currencysymbol: 'E',
    currencyprecision: 3,
    exchangerate: 1.3,
  });
  store.state.tables.ledger.push(
    { ledgerid: BASE_ROW, name: 'Base row', creditlimit: 10, transactioncurrencyid: baseCurrencyId(ORG), statecode: 0 },
    { ledgerid: EURO_ROW, name: 'Euro row', creditlimit: 20, transactioncurrencyid: EURO, statecode: 0 },
    { ledgerid: NONE_ROW, name: 'No currency row', creditlimit: 30, statecode: 0 },
  );
  const principals = createPrincipals(store, settings);
  const handlers = createRecordHandlers({
    store,
    change: (fn) => fn(),
    principals,
    metadataFields: () => undefined,
    changes: createChangeLog(store),
  });
  const admin = principals.byObjectId(ADMIN_OID);
  const get = (path) => {
    const url = new URL(`/api/data/${VERSION}/${path}`, ORIGIN);
    return handlers.handle({
      method: 'GET',
      route: parseDataverseRoute(url.pathname),
      url,
      origin: ORIGIN,
      version: VERSION,
      prefer: parsePrefer(undefined),
      headers: {},
      user: admin,
      caller: admin,
      identity: { admin: true, id: admin.systemuserid, systemUserId: admin.systemuserid },
      requestId: 'test',
    });
  };
  return { store, get };
}

// @test-kind compatibility: Web API $expand of a single-valued navigation property returns the related row (Microsoft Learn, Web API query data, $expand)
test('a single-row read expands the transaction currency into the related row', async () => {
  const { get } = await currencyHarness();
  const res = await get(`ledgers(${EURO_ROW})?$select=name&$expand=transactioncurrencyid($select=currencyname)`);
  assert.equal(res.status, 200);
  assert.equal(typeof res.body.transactioncurrencyid, 'object', 'the expanded currency is returned, not dropped');
  assert.equal(res.body.transactioncurrencyid.currencyname, 'Invented euro');
});

// @test-kind compatibility: Web API $expand of a single-valued navigation property returns the related row on each row of a collection (Microsoft Learn, Web API query data, $expand)
test('a collection read expands the transaction currency on each row that holds one', async () => {
  const { store, get } = await currencyHarness();
  const res = await get('ledgers?$select=name&$expand=transactioncurrencyid($select=currencyname)');
  assert.equal(res.status, 200);
  const byName = Object.fromEntries(res.body.value.map((row) => [row.name, row]));
  assert.equal(byName['Euro row'].transactioncurrencyid.currencyname, 'Invented euro');
  assert.equal(
    byName['Base row'].transactioncurrencyid.currencyname,
    store.state.tables.transactioncurrency[0].currencyname,
  );
});
