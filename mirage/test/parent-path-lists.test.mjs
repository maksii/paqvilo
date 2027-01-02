// @test-kind contract: the length of the Parent paths decides about a portal Web API list without any observed setting, and the findings name the permissions; the recorded answers are in the replay suite portal-dataverse-query/upstream-parent-path-lists
import test from 'node:test';
import assert from 'node:assert/strict';
import { longParentPaths } from '../lib/odata-permission-query.mjs';
import { openUpstreamSite } from './parity/upstream-fixture-site.mjs';

const LEVEL = '/_api/ctso_uplevel8s?$select=ctso_name&$orderby=ctso_name';
const NOTES = '/_api/annotations?$select=subject&$orderby=subject';
const ALL = ['ctso up L8 foreign', 'ctso up L8 own'];
const ALL_NOTES = ['ctso up note foreign', 'ctso up note own'];
const NESTED = '0x8006088a';

async function open(t, family, options = {}) {
  const site = await openUpstreamSite({ family, ...options });
  t.after(() => site.close());
  const read = async (path, anonymous = false) => {
    const { status, body } = await site.portal('GET', path, undefined, { anonymous });
    if (body.error) return [status, body.error.innererror?.code ?? body.error.code];
    return body.value.map((row) => row.ctso_name ?? row.subject);
  };
  const findings = async (code) => {
    const { diagnostics } = await (await fetch(`${site.app.url}/_sim/api/diagnostics`)).json();
    return diagnostics.filter((finding) => finding.code === code);
  };
  return { site, read, findings };
}

for (const pipeline of ['modeled', 'native-classic'])
  test(`${pipeline}: four lookups are refused and three to a Global permission give no row`, async (t) => {
    const observed = { odataPermissionQueryPipeline: pipeline, evidence: 'Invented site of this test' };
    const four = await open(t, 'levels-g4', { observed });
    assert.deepEqual(await four.read(LEVEL), [501, NESTED]);
    assert.deepEqual(await four.read(LEVEL, true), [501, NESTED]);
    const three = await open(t, 'levels-g5', { observed });
    assert.deepEqual(await three.read(LEVEL), []);
    const contact = await open(t, 'levels-c6', { observed });
    assert.deepEqual(await contact.read(LEVEL), ['ctso up L8 own']);
  });

test('the findings name the table and the permissions', async (t) => {
  const four = await open(t, 'levels-g4');
  await four.read(LEVEL);
  const [refused] = await four.findings('PERMISSION_LIST_PATH_TOO_LONG');
  assert.deepEqual([refused.table, refused.paths.map((path) => path.lookups)], ['ctso_uplevel8', [4]]);
  assert.match(refused.message, /Dataverse answers 501/);
  const three = await open(t, 'levels-g5');
  await three.read(LEVEL);
  const [empty] = await three.findings('PERMISSION_LIST_PATH_EMPTY');
  assert.deepEqual([empty.table, empty.alone, empty.paths[0].top], ['ctso_uplevel8', true, 'global']);
});

test('an empty list has no count and no further page', async (t) => {
  const { site } = await open(t, 'levels-g5');
  const { body } = await site.portal('GET', `${LEVEL}&$count=true`);
  assert.deepEqual([body.value, body['@odata.count'], body['@odata.nextLink']], [[], 0, undefined]);
});

test('a Global Read permission lifts the rule, except with the observed setting', async (t) => {
  const plain = await open(t, 'levels-g4+');
  assert.deepEqual(await plain.read(LEVEL), ALL);
  const observed = { odataGlobalGrantParentPaths: 'nested-lookup-error', evidence: 'Invented site of this test' };
  const kept = await open(t, 'levels-g4+', { observed });
  assert.deepEqual(await kept.read(LEVEL), [501, NESTED]);
  // Notes are one lookup further, so three lookups to a Global permission are four for them.
  const notes = await open(t, 'levels-g5', { observed });
  assert.deepEqual(await notes.read(NOTES), [501, NESTED]);
  assert.deepEqual(await notes.read(LEVEL), []);
});

// @test-kind unproven: no recording has an Account or a Self permission at the top, a path over a many-to-many relationship or another permission beside an empty path
test('the paths that no recording shows', () => {
  const lookups = (count, top) => {
    const rules = [{ id: 't0', entity: 'x_t0', scope: 'parent', parentPermissionId: 't1' }];
    for (let n = 1; n < count; n++)
      rules.push({ id: `t${n}`, entity: `x_t${n}`, scope: 'parent', parentPermissionId: `t${n + 1}` });
    for (const [n, rule] of rules.entries())
      rule.relationship = { entity: `x_t${n + 1}`, from: 'x_up', to: `x_t${n + 1}id` };
    return [...rules, { id: `t${count}`, entity: `x_t${count}`, ...top }];
  };
  const pathsOf = (permissions) => {
    const { refused, empty, alone } = longParentPaths('x_t0', {
      permissions: permissions.map((rule) => ({ roles: ['Readers'], operations: ['read'], ...rule })),
      identity: { contactId: 'c', roles: ['Readers'] },
    });
    return [refused.length, empty.length, alone];
  };
  const account = { scope: 'account', field: 'x_account' };
  assert.deepEqual(pathsOf(lookups(3, account)), [0, 0, false]);
  assert.deepEqual(pathsOf(lookups(5, account)), [0, 0, false]);
  assert.deepEqual(pathsOf(lookups(3, { scope: 'global' })), [0, 1, true]);
  const beside = [
    ...lookups(3, { scope: 'global' }),
    { id: 'own', entity: 'x_t0', scope: 'contact', field: 'x_owner' },
  ];
  assert.deepEqual(pathsOf(beside), [0, 1, false]);
  const pairs = lookups(5, { scope: 'global' });
  pairs[0].relationship.intersect = { entity: 'x_pairs', from: 'x_t0id', to: 'x_t1id' };
  assert.deepEqual(pathsOf(pairs), [0, 0, false]);
});

// @test-kind observation: online-behaviour-parity, recorded 2026-12-31 in one run: reads with ?fetchXml= over paths of three and more lookups
test('recorded in one run: FetchXML reads over long paths answer the permitted rows', async (t) => {
  const fetchOf = (table, column) =>
    `?fetchXml=${encodeURIComponent(`<fetch><entity name="${table}"><attribute name="${column}" /><order attribute="${column}" /></entity></fetch>`)}`;
  const level = `/_api/ctso_uplevel8s${fetchOf('ctso_uplevel8', 'ctso_name')}`;
  const notes = `/_api/annotations${fetchOf('annotation', 'subject')}`;
  // [family, rows signed in, rows signed out, notes signed out]
  for (const [family, signedIn, signedOut, notesOut] of [
    ['levels-g5', ALL, ALL, ALL_NOTES],
    ['levels-g4', ALL, ALL, ALL_NOTES],
    ['levels-c6', ['ctso up L8 own'], [], []],
    ['levels-c5', ['ctso up L8 own'], [], []],
    ['levels-c5+', ALL, [], []],
  ]) {
    const { read } = await open(t, family);
    assert.deepEqual(await read(level), signedIn, family);
    assert.deepEqual(await read(level, true), signedOut, family);
    assert.deepEqual(await read(notes, true), notesOut, family);
    assert.deepEqual(await read(notes), ALL_NOTES, family);
  }
});

// The columns that the lists with $expand below need beside those of the family.
const EXPANDABLE = {
  'Webapi/ctso_uplevel7/enabled': 'true',
  'Webapi/ctso_uplevel7/fields': 'ctso_uplevel7id,ctso_name',
  'Webapi/ctso_uplevel8/fields': 'ctso_uplevel8id,ctso_name,ctso_parent,_ctso_parent_value',
  'Webapi/annotation/fields': 'annotationid,subject,objectid,_objectid_value',
};

const EXPANDED_LEVEL = `${LEVEL}&$expand=ctso_parent($select=ctso_name)`;
async function assertSameWithExpand(t, families) {
  for (const [family, signedIn, signedOut] of families) {
    const { read } = await open(t, family, { settings: EXPANDABLE });
    for (const list of [LEVEL, EXPANDED_LEVEL]) {
      assert.deepEqual(await read(list), signedIn, `${family} ${list}`);
      assert.deepEqual(await read(list, true), signedOut, `${family} ${list}`);
    }
  }
}

// @test-kind observation: rec-k4-1-expand-parent-paths, recorded 2027-01-01 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site, two runs each, signed in and not signed in
test('a list with $expand follows the rule by the path of the listed table', (t) =>
  assertSameWithExpand(t, [
    ['levels-g4', [501, NESTED], [501, NESTED]],
    ['levels-g5', [], []],
  ]));

// @test-kind unproven: no recording has a list with $expand over a longer Contact path that is read through another permission, or a refused path beside a Global one; Mirage gives the list the answer it has without $expand
test('a list with $expand keeps the answer it has without one beside another permission', (t) =>
  assertSameWithExpand(t, [
    ['levels-c6', ['ctso up L8 own'], []],
    ['levels-g4+', ALL, [501, NESTED]],
  ]));

// @test-kind observation: rec-k4-2-expanded-rows, recorded 2027-01-01 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site, two runs each: an expanded table follows its own path although the listed table is read whole
test('the rows of an $expand follow the rule by the path of their own table', async (t) => {
  // The signed-in visitor reads every note through a Global permission, and the expanded rows over the long path only.
  const expanded = `${NOTES}&$expand=objectid($select=ctso_name)`;
  const refused = await open(t, 'levels-g4', { settings: EXPANDABLE });
  assert.deepEqual(await refused.read(expanded), [501, NESTED]);
  const empty = await open(t, 'levels-g5', { settings: EXPANDABLE });
  const { status, body } = await empty.site.portal('GET', expanded);
  assert.equal(status, 200);
  assert.deepEqual(
    body.value.map((note) => [note.subject, note.objectid]),
    [
      ['ctso up note foreign', null],
      ['ctso up note own', null],
    ],
  );
});

// @test-kind observation+contract: one signed-in collection GET, recorded 2026-12-31 (dataverse-parity.md, Long Parent paths in a Web API list), and local controls.
// Three lookups to Contact with every right except Read,
// alongside three to Global. No Global Read on the listed table. The service refused the filter before returning rows.
test('a contact lookup can make a list filter too deep even when the last permission lacks Read', () => {
  const identity = { contactId: 'c', roles: ['Readers'] };
  const path = (prefix, top) => [
    ...[0, 1, 2].map((n) => ({
      id: prefix + n,
      entity: 'x_t' + n,
      scope: 'parent',
      operations: ['read'],
      parentPermissionId: prefix + (n + 1),
      relationship: { entity: 'x_t' + (n + 1), from: 'x_up', to: 'x_id' },
    })),
    { id: prefix + 3, entity: 'x_t3', roles: ['Readers'], ...top },
  ];
  const contact = {
    scope: 'contact',
    field: 'x_owner',
    operations: ['create', 'append', 'appendTo', 'update', 'delete'],
  };
  const refused = (top, extra = []) =>
    longParentPaths('x_t0', {
      identity,
      globalGrantParentPaths: 'nested-lookup-error',
      permissions: [...path('c', top), ...path('g', { scope: 'global' }), ...extra],
    }).refused.map(({ grant }) => grant.id);
  assert.deepEqual(refused(contact), ['c0']);
  assert.deepEqual(refused({ ...contact, enabled: false }), []);
  assert.deepEqual(refused({ ...contact, roles: ['Others'] }), []);
  assert.deepEqual(refused({ ...contact, operations: ['create'] }), []);
  assert.deepEqual(refused(contact, [{ id: 'all', entity: 'x_t0', scope: 'global' }]), []);
});
