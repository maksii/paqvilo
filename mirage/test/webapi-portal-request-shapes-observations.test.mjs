// @test-kind observation: dec17-portal spare-more2-a-1797640261018 and spare-more2-b-1797640448536 (paqvilo-developer webapi-contract-parity), main phase of both runs: pcf-header-other-table 400 9004010A, maxpagesize-invalid 200, filter-parameter-alias 403 90040101 naming the alias text, filter-unknown-function 501 9004010D cdscode 0x8006088a, expand-unlisted-lookup-into-unreadable-table 403 90040120, expand-non-navigation:orderby-path 200, ref-post-* and method-matrix-405 answers, post-to-navigation-collection 204; r2-probe-window-ab-1797640660728 ref-post-relative-odata-id 500 9004010A; wildcard-fields-ab-1797643383611 after.a and after.b writes 204 under fields=*; invented schema and data, not a replay case
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPortalSite } from './portal-webapi-site-fixture.mjs';

const G = (n) => `0dec1902-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SETTINGS = {
  'Webapi/x_card/enabled': 'true',
  'Webapi/x_card/fields': 'x_name,x_rank',
  'Webapi/x_board/enabled': 'true',
  'Webapi/x_board/fields': 'x_name',
};
const text = { dataverseType: 'nvarchar', maxLength: 100 };
const state = () => ({
  mappings: {
    x_board: {
      entitySet: 'x_boards',
      idColumn: 'x_boardid',
      nameColumn: 'x_name',
      fields: { x_name: text },
      relationships: { x_board_cards: { entity: 'x_card', from: 'x_boardid', to: 'x_board', many: true } },
    },
    x_card: {
      entitySet: 'x_cards',
      idColumn: 'x_cardid',
      nameColumn: 'x_name',
      fields: {
        x_name: text,
        x_rank: { dataverseType: 'int' },
        x_board: { dataverseType: 'lookup', targets: ['x_board'] },
        x_author: { dataverseType: 'lookup', targets: ['x_writer'] },
      },
      relationships: { x_board: { entity: 'x_board', from: 'x_board', to: 'x_boardid', many: false } },
    },
    x_writer: { entitySet: 'x_writers', idColumn: 'x_writerid', nameColumn: 'x_name', fields: { x_name: text } },
  },
  tables: {
    x_board: [
      { x_boardid: G(11), x_name: 'Alpha board' },
      { x_boardid: G(12), x_name: 'Beta board' },
    ],
    x_card: [
      { x_cardid: G(1), x_name: 'Card one', x_rank: 1, x_board: G(12) },
      { x_cardid: G(2), x_name: 'Card two', x_rank: 2, x_board: G(11) },
      { x_cardid: G(3), x_name: 'Card three', x_rank: 3 },
    ],
    x_writer: [{ x_writerid: G(21), x_name: 'Writer' }],
  },
  permissions: ['x_card', 'x_board'].map((entity) => ({
    id: entity,
    entity,
    scope: 'global',
    roles: ['Member'],
    operations: ['read', 'create', 'update', 'delete', 'append', 'appendTo'],
  })),
  settings: { permissionMode: 'enforce' },
  simulator: {
    mode: 'local',
    pageMode: 'local',
    identityScope: 'configured',
    identity: { id: G(99), contactId: G(99), roles: ['Member'] },
    live: {},
    endpoints: [],
  },
});
const start = (t, settings = SETTINGS) => startPortalSite(t, { settings, initial: state(), name: 'request-shapes' });
const error = (answer) => answer.json?.error ?? {};

test('a logical segment whose PCF header names another table is no entity set', async (t) => {
  const call = await start(t);
  const other = await call('/_api/x_card?$select=x_name', { headers: { 'pcf-entity-logical-name': 'x_board' } });
  assert.equal(other.status, 400, JSON.stringify(other.json));
  assert.equal(error(other).code, '9004010A');
  const same = await call('/_api/x_card?$select=x_name', { headers: { 'pcf-entity-logical-name': 'x_card' } });
  assert.equal(same.status, 200, JSON.stringify(same.json));
});

test('odata.maxpagesize=0 reads as no page size', async (t) => {
  const call = await start(t);
  const read = await call("/_api/x_cards?$select=x_name&$filter=startswith(x_name,'Card')", {
    headers: { Prefer: 'odata.maxpagesize=0' },
  });
  assert.equal(read.status, 200, JSON.stringify(read.json));
  assert.equal(read.json.value.length, 3);
  assert.equal(read.json['@odata.nextLink'], undefined);
});

test('a $filter parameter alias text is checked as a column name', async (t) => {
  const call = await start(t);
  const aliased = await call("/_api/x_cards?$select=x_name&$filter=startswith(x_name,@p1)&@p1='Card'");
  assert.equal(aliased.status, 403, JSON.stringify(aliased.json));
  assert.equal(error(aliased).code, '90040101');
  assert.equal(error(aliased).message, 'Attribute Card in table x_card is not enabled for Web Api.');
  // An alias whose text names a listed column reads.
  const listed = await call("/_api/x_cards?$select=x_name&$filter=x_name ne @p1&@p1='x_name'");
  assert.equal(listed.status, 200, JSON.stringify(listed.json));
});

test('an extended $filter function is the service refusal 501 0x8006088a', async (t) => {
  const call = await start(t);
  const refused = await call("/_api/x_cards?$select=x_name&$filter=tolower(x_name) eq 'card one'");
  assert.equal(refused.status, 501, JSON.stringify(refused.json));
  assert.equal(error(refused).code, '9004010D');
  assert.equal(error(refused).cdscode, '0x8006088a');
});

test('expanding an unmapped lookup into a table the Web API does not enable is a read refusal of that table', async (t) => {
  const call = await start(t);
  const refused = await call(`/_api/x_cards(${G(1)})?$select=x_name&$expand=x_author($select=x_name)`);
  assert.equal(refused.status, 403, JSON.stringify(refused.json));
  assert.equal(error(refused).code, '90040120');
  assert.equal(error(refused).message, "You don't have permission to read the x_writer table.");
});

// @test-kind observation: the 200 is dec17-portal spare-more2 expand-non-navigation:orderby-path; the order is recorded 2026-12-23, two runs: with a column of the same name in both tables, the list sorts by its own
test('$orderby through a single-valued navigation the list does not name sorts by the own column', async (t) => {
  const call = await start(t);
  const ordered = await call('/_api/x_cards?$select=x_name&$filter=x_rank lt 3&$orderby=x_board/x_name desc');
  assert.equal(ordered.status, 200, JSON.stringify(ordered.json));
  assert.deepEqual(
    ordered.json.value.map((row) => row.x_name),
    ['Card two', 'Card one'],
  );
});

test('a $ref write reads its body before the target table: relative id, other members, navigation check', async (t) => {
  const call = await start(t);
  const ref = `/_api/x_boards(${G(11)})/x_board_cards/$ref`;
  const relative = await call(ref, { method: 'POST', body: { '@odata.id': `x_cards(${G(3)})` } });
  assert.equal(relative.status, 500, JSON.stringify(relative.json));
  assert.equal(error(relative).code, '9004010A');
  const member = await call(ref, { method: 'POST', body: { id: G(3) } });
  assert.equal(member.status, 403, JSON.stringify(member.json));
  assert.equal(error(member).message, 'Attribute id in table x_board is not enabled for Web Api.');
  const otherTable = await call(ref, { method: 'POST', body: { '@odata.id': `/_api/x_boards(${G(12)})` } });
  assert.equal(otherTable.status, 403, JSON.stringify(otherTable.json));
  assert.equal(error(otherTable).message, 'Attribute x_board_cards in table x_board is not enabled for Web Api.');
  const patched = await call(`/_api/x_cards(${G(1)})/x_board/$ref`, {
    method: 'PATCH',
    body: { '@odata.id': `/_api/x_boards(${G(11)})` },
  });
  assert.equal(patched.status, 403, JSON.stringify(patched.json));
  assert.equal(error(patched).message, 'Attribute x_board in table x_card is not enabled for Web Api.');
});

test('removing a single-valued reference accepts a $id', async (t) => {
  const call = await start(t);
  const removed = await call(
    `/_api/x_cards(${G(3)})/x_board/$ref?$id=${encodeURIComponent(`/_api/x_boards(${G(11)})`)}`,
    { method: 'DELETE' },
  );
  assert.equal(removed.status, 204, JSON.stringify(removed.json));
});

test('a POST to a collection-valued navigation creates the related row', async (t) => {
  const call = await start(t);
  const created = await call(`/_api/x_boards(${G(11)})/x_board_cards`, {
    method: 'POST',
    body: { x_name: 'Card four' },
  });
  assert.equal(created.status, 204, JSON.stringify(created.json));
  const row = call.rows('x_card').find((item) => item.x_name === 'Card four');
  assert.ok(row);
  assert.equal(row.x_board?.id ?? row.x_board, G(11));
});

test('property and $count/$value method refusals', async (t) => {
  const call = await start(t);
  const property = await call(`/_api/x_cards(${G(1)})/x_name`, { method: 'PATCH', body: { value: 'Renamed' } });
  assert.equal(property.status, 403, JSON.stringify(property.json));
  assert.equal(error(property).message, 'Attribute value in table x_card is not enabled for Web Api.');
  for (const route of ['/_api/x_cards/$count', `/_api/x_cards(${G(1)})/x_name/$value`]) {
    const posted = await call(route, { method: 'POST', body: {} });
    assert.equal(posted.status, 405, route + ' ' + JSON.stringify(posted.json));
    assert.equal(error(posted).code, '9004010D');
    assert.equal(error(posted).cdscode, '0x80060888');
  }
});

test('the deprecated wildcard list refuses reads but not row writes', async (t) => {
  const call = await start(t, { ...SETTINGS, 'Webapi/x_card/fields': '*' });
  const read = await call('/_api/x_cards?$select=x_name');
  assert.equal(read.status, 403);
  assert.equal(error(read).code, '90040122');
  const created = await call('/_api/x_cards', { method: 'POST', body: { x_name: 'Card four' } });
  assert.equal(created.status, 204, JSON.stringify(created.json));
  const updated = await call(`/_api/x_cards(${G(1)})`, { method: 'PATCH', body: { x_rank: 5 } });
  assert.equal(updated.status, 204, JSON.stringify(updated.json));
  const deleted = await call(`/_api/x_cards(${G(2)})`, { method: 'DELETE' });
  assert.equal(deleted.status, 204, JSON.stringify(deleted.json));
  assert.equal(call.rows('x_card').find((row) => row.x_cardid === G(1)).x_rank, 5);
});

// @test-kind observation: two hosted Power Pages sites, recorded 2026-12-23, two runs each: a list that is only * answers a read 403 90040122 after an unknown column (400 9004010A) and a missing row (404), refuses no write by its columns, and a star beside a column changes no answer of the list; invented schema and data, not a replay case
test('a star beside a column is ignored and a star alone refuses reads after the unknown columns', async (t) => {
  const row = `/_api/x_cards(${G(1)})`;
  const fetched = (column) =>
    '/_api/x_cards?fetchXml=' +
    encodeURIComponent(`<fetch><entity name="x_card"><attribute name="${column}"/></entity></fetch>`);
  const reads = [
    '/_api/x_cards?$select=x_name',
    '/_api/x_cards?$select=x_rank',
    '/_api/x_cards?$select=x_missing',
    '/_api/x_cards?$filter=x_rank eq 1&$select=x_name',
    '/_api/x_cards',
    '/_api/x_cards/$count',
    row,
    `${row}?$select=x_name`,
    `${row}?$select=x_rank`,
    `${row}/x_name`,
    `/_api/x_cards(${G(99)})?$select=x_name`,
    fetched('x_name'),
    fetched('x_rank'),
    '/_api/x_boards?$select=x_name&$expand=x_board_cards($select=x_name)',
    '/_api/x_boards?$select=x_name&$expand=x_board_cards($select=x_rank)',
  ];
  const answers = async (fields) => {
    const call = await start(t, { ...SETTINGS, 'Webapi/x_card/fields': fields });
    const result = [];
    for (const read of reads) {
      const answer = await call(read);
      const body = JSON.stringify(answer.json).replaceAll(/127\.0\.0\.1:\d+/g, 'host');
      result.push([read, answer.status, error(answer)?.code ?? body]);
    }
    return result;
  };
  const listed = await answers('x_name');
  assert.ok(listed.some(([, status]) => status === 200) && listed.some(([, , code]) => code === '90040101'));
  for (const fields of ['x_name,*', '*,x_name', 'x_name, *']) assert.deepEqual(await answers(fields), listed, fields);

  const call = await start(t, { ...SETTINGS, 'Webapi/x_card/fields': '*' });
  const refused = { '/_api/x_cards?$select=x_missing': [400, '9004010A'], [reads[10]]: [404, '9004010D'] };
  for (const read of reads.slice(0, 13)) {
    const answer = await call(read);
    assert.deepEqual([answer.status, error(answer)?.code], refused[read] ?? [403, '90040122'], read);
  }
  const put = await call(`${row}/x_name`, { method: 'PUT', body: { value: 'Renamed' } });
  assert.equal(put.status, 204, JSON.stringify(put.json));
  const bound = await call(row, { method: 'PATCH', body: { 'x_board@odata.bind': `/x_boards(${G(11)})` } });
  assert.equal(bound.status, 204, JSON.stringify(bound.json));
  const card = call.rows('x_card').find((item) => item.x_cardid === G(1));
  assert.deepEqual([card.x_name, card.x_board?.id], ['Renamed', G(11)]);

  // Only a table whose columns are all known can tell that one is missing.
  const initial = state();
  initial.mappings.x_card.schemaComplete = true;
  const complete = await startPortalSite(t, {
    settings: { ...SETTINGS, 'Webapi/x_card/fields': '*' },
    initial,
    name: 'star-unknown',
  });
  const unknown = await complete(row, { method: 'PATCH', body: { x_missing: 1 } });
  assert.deepEqual([unknown.status, error(unknown)?.code, error(unknown)?.cdscode], [400, '9004010D', '0x80048d19']);
  const property = await complete(`${row}/x_missing`, { method: 'PUT', body: { value: 1 } });
  assert.deepEqual([property.status, error(property)?.code], [400, '9004010A']);
});

// @test-kind observation: two hosted Power Pages sites, recorded 2026-12-23, two runs: with a list naming a lookup by its logical name alone, a read without $select names _<lookup>_value also when $filter, $orderby or the $filter of /$count reads another unlisted column; a FetchXML attribute naming a lookup is refused while the list names its _<lookup>_value alone; invented schema and data, not a replay case
test('a read without $select checks the listed columns first, and FetchXML needs the logical name of a lookup', async (t) => {
  const fetched = (attributes) =>
    `/_api/x_cards?fetchXml=${encodeURIComponent(`<fetch><entity name="x_card">${attributes}</entity></fetch>`)}`;
  const named = (answer) => [answer.status, /Attribute (.+) in table/.exec(error(answer)?.message ?? '')?.[1]];
  const logical = await start(t, { ...SETTINGS, 'Webapi/x_card/fields': 'x_name,x_board' });
  for (const read of ['?$filter=x_rank eq 1', '?$orderby=x_rank', '/$count?$filter=x_rank eq 1'])
    assert.deepEqual(named(await logical(`/_api/x_cards${read}`)), [403, '_x_board_value'], read);
  assert.deepEqual(named(await logical('/_api/x_cards?$select=x_name&$filter=x_rank eq 1')), [403, 'x_rank']);
  assert.equal((await logical(fetched('<attribute name="x_board"/>'))).status, 200);
  const wire = await start(t, { ...SETTINGS, 'Webapi/x_card/fields': 'x_name,_x_board_value' });
  assert.deepEqual(named(await wire(fetched('<attribute name="x_board"/>'))), [403, 'x_board']);
  assert.equal((await wire(fetched('<attribute name="x_name"/>'))).status, 200);
});

// @test-kind observation: two hosted Power Pages sites, recorded 2026-12-23, two runs: in "*," and "*,*" the star names no column, so reads answer 403 90040101 (without $select "Attribute All Columns") and writes are refused with the same code, while "*" with spaces around it is the wildcard; a table read through $expand keeps the wildcard of its own list; invented schema and data, not a replay case
test('a star is a wildcard as the whole value only, and in a table read through $expand', async (t) => {
  const row = `/_api/x_cards(${G(1)})`;
  for (const fields of ['*,', '*,*']) {
    const call = await start(t, { ...SETTINGS, 'Webapi/x_card/fields': fields });
    const answers = [
      await call('/_api/x_cards?$select=x_name'),
      await call('/_api/x_cards'),
      await call(row, { method: 'PATCH', body: { x_name: 'Renamed' } }),
    ];
    for (const answer of answers) assert.deepEqual([answer.status, error(answer)?.code], [403, '90040101'], fields);
    assert.equal(error(answers[1]).message, 'Attribute All Columns in table x_card is not enabled for Web Api.');
  }
  const spaced = await start(t, { ...SETTINGS, 'Webapi/x_card/fields': ' * ' });
  assert.equal(error(await spaced('/_api/x_cards?$select=x_name')).code, '90040122');
  for (const select of ['($select=x_cardid)', '($select=x_rank)', '']) {
    const read = await spaced(`/_api/x_boards(${G(12)})?$select=x_name&$expand=x_board_cards${select}`);
    assert.equal(read.status, 200, select + JSON.stringify(read.json));
    const [card] = read.json.x_board_cards;
    assert.deepEqual([card.x_cardid, card.x_rank], [G(1), select === '($select=x_cardid)' ? undefined : 1], select);
  }
});

// @test-kind observation: two hosted Power Pages sites, recorded 2026-12-23, two runs: without a table permission an unlisted column in $select (collection and row), $filter, $orderby, /$count, one property and FetchXML answer 403 90040120; only a column the table does not have (400 9004010A, in FetchXML 500) and then a missing row (404 9004010D) answer first; invented schema and data, not a replay case
test('a missing table permission is reported before the column list and after an unknown column', async (t) => {
  const row = `/_api/x_cards(${G(1)})`;
  const fetched = (column) =>
    '/_api/x_cards?fetchXml=' +
    encodeURIComponent(`<fetch><entity name="x_card"><attribute name="${column}"/></entity></fetch>`);
  const unlisted = [
    '/_api/x_cards?$select=x_rank',
    '/_api/x_cards?$select=x_name&$filter=x_rank eq 1',
    '/_api/x_cards?$select=x_name&$orderby=x_rank',
    '/_api/x_cards/$count?$filter=x_rank eq 1',
    `${row}?$select=x_rank`,
    `${row}/x_rank`,
    fetched('x_rank'),
  ];
  for (const fields of ['x_name', 'x_name,*', '*']) {
    const initial = state();
    initial.permissions = initial.permissions.filter(({ entity }) => entity !== 'x_card');
    const settings = { ...SETTINGS, 'Webapi/x_card/fields': fields };
    const call = await startPortalSite(t, { settings, initial, name: `order-${fields.length}` });
    const answered = async (route) => {
      const answer = await call(route);
      return [answer.status, error(answer)?.code];
    };
    for (const route of unlisted) assert.deepEqual(await answered(route), [403, '90040120'], `${fields} ${route}`);
    assert.deepEqual(await answered('/_api/x_cards?$select=x_missing'), [400, '9004010A'], fields);
    assert.deepEqual(await answered(fetched('x_missing')), [500, '9004010A'], fields);
    const missing = `/_api/x_cards(${G(99)})`;
    for (const query of ['', '?$select=x_cardid', '?$select=x_rank', '?$select=x_rank&$expand=x_board($select=x_name)'])
      assert.deepEqual(await answered(missing + query), [404, '9004010D'], `${fields} ${query}`);
    assert.deepEqual(await answered(`${missing}?$select=x_missing`), [400, '9004010A'], fields);
  }
});

test('a money value without a currency needs no Append on the currency the platform stamps', async (t) => {
  const initial = state();
  initial.mappings.x_card.fields.x_price = { dataverseType: 'money' };
  initial.mappings.x_card.relationships.transactioncurrencyid = {
    entity: 'transactioncurrency',
    from: 'transactioncurrencyid',
    to: 'transactioncurrencyid',
    many: false,
  };
  initial.settings.associationPermissions = 'enforce';
  const call = await startPortalSite(t, {
    settings: { ...SETTINGS, 'Webapi/x_card/fields': 'x_name,x_rank,x_price' },
    initial,
    name: 'money-stamp',
  });
  const created = await call('/_api/x_cards', { method: 'POST', body: { x_name: 'Priced', x_price: 12.5 } });
  assert.equal(created.status, 204, JSON.stringify(created.json));
  const row = call.rows('x_card').find((item) => item.x_name === 'Priced');
  assert.ok(row?.transactioncurrencyid, 'the platform stamped a currency');
});

// @test-kind observation: dec17-portal by-name listing on the site that observes it; without the setting recorded 2026-12-22, two runs: a written property is compared with Webapi/<table>/fields by the name as sent, else 403 90040101
test('a bind of a polymorphic target navigation needs its own name in the list, with and without the observed setting', async (t) => {
  const initial = () => {
    const value = state();
    value.mappings.x_card.fields.x_holder = { dataverseType: 'customer', targets: ['x_board'] };
    value.mappings.x_card.relationships.x_holder_x_board = {
      entity: 'x_board',
      from: 'x_holder',
      to: 'x_boardid',
      many: false,
    };
    return value;
  };
  const settings = { ...SETTINGS, 'Webapi/x_card/fields': 'x_name,x_holder' };
  const body = { x_name: 'Held', 'x_holder_x_board@odata.bind': `/x_boards(${G(11)})` };
  const byName = await startPortalSite(t, {
    settings,
    initial: initial(),
    observed: { webApiNavigationListing: 'by-name', evidence: 'invented site' },
    name: 'navigation-by-name',
  });
  const refused = await byName('/_api/x_cards', { method: 'POST', body });
  assert.equal(refused.status, 403, JSON.stringify(refused.json));
  assert.equal(error(refused).message, 'Attribute x_holder_x_board in table x_card is not enabled for Web Api.');
  const byColumn = await startPortalSite(t, { settings, initial: initial(), name: 'navigation-by-column' });
  const unlisted = await byColumn('/_api/x_cards', { method: 'POST', body });
  assert.equal(unlisted.status, 403, JSON.stringify(unlisted.json));
  assert.equal(error(unlisted).message, 'Attribute x_holder_x_board in table x_card is not enabled for Web Api.');
  assert.equal(
    byColumn.rows('x_card').some((row) => row.x_name === 'Held'),
    false,
  );
  const listed = await startPortalSite(t, {
    settings: { ...settings, 'Webapi/x_card/fields': 'x_name,x_holder_x_board' },
    initial: initial(),
    name: 'navigation-listed',
  });
  const created = await listed('/_api/x_cards', { method: 'POST', body });
  assert.equal(created.status, 204, JSON.stringify(created.json));
});

test('observed keyset paging links resume after the last row across a write and another $select', async (t) => {
  const paged = { headers: { Prefer: 'odata.maxpagesize=1' } };
  const route = "/_api/x_cards?$select=x_name&$filter=startswith(x_name,'Card')&$orderby=x_name";
  const keyset = await startPortalSite(t, {
    settings: SETTINGS,
    initial: state(),
    observed: { webApiPagingCursor: 'keyset', evidence: 'invented site' },
    name: 'paging-keyset',
  });
  const first = await keyset(route, paged);
  assert.deepEqual(
    first.json.value.map((row) => row.x_name),
    ['Card one'],
  );
  const next = new URL(first.json['@odata.nextLink']);
  // A row created before the first page's last row neither invalidates nor shifts the link.
  assert.equal((await keyset('/_api/x_cards', { method: 'POST', body: { x_name: 'Card a' } })).status, 204);
  const second = await keyset(next.pathname + next.search, paged);
  assert.equal(second.status, 200, JSON.stringify(second.json));
  assert.deepEqual(
    second.json.value.map((row) => row.x_name),
    ['Card three'],
  );
  // The same token read with another $select answers the same next row.
  const other = new URL(next);
  other.searchParams.set('$select', 'x_name,x_rank');
  const reused = await keyset(other.pathname + other.search, paged);
  assert.equal(reused.status, 200, JSON.stringify(reused.json));
  assert.deepEqual(
    reused.json.value.map((row) => [row.x_name, row.x_rank]),
    [['Card three', 3]],
  );
  // By default the link binds the data revision.
  const signed = await startPortalSite(t, { settings: SETTINGS, initial: state(), name: 'paging-signed' });
  const page = await signed(route, paged);
  const link = new URL(page.json['@odata.nextLink']);
  await signed('/_api/x_cards', { method: 'POST', body: { x_name: 'Card a' } });
  assert.equal((await signed(link.pathname + link.search, paged)).status, 400);
});
