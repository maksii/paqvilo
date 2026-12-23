// @test-kind contract: the administration state keeps the row counts of a visitor until something they depend on changes; every answer must equal a count row by row, and rows are counted only when the counts are read.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DataStore } from '../lib/data.mjs';
import { createVisibleCounter } from '../lib/visible-counts.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { makeFixtureDirectory, startLocalSimulator, writeFixtureFiles } from './support/origin-requests.mjs';

const lookup = (from, entity, to) => ({ from, entity, to, many: false });
const grant = (id, entity, scope, roles, more = {}) => ({ id, entity, scope, roles, operations: ['read'], ...more });
const invented = () => ({
  mappings: {
    contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
    x_item: {
      entitySet: 'x_items',
      idColumn: 'x_itemid',
      relationships: { x_orderid: lookup('x_orderid', 'x_order', 'x_orderid') },
    },
    x_order: { entitySet: 'x_orders', idColumn: 'x_orderid' },
    x_note: { entitySet: 'x_notes', idColumn: 'x_noteid' },
  },
  tables: {
    contact: [{ contactid: 'ada' }, { contactid: 'bo' }],
    x_order: [
      { x_orderid: 'o1', x_contactid: 'ada', x_accountid: 'a1' },
      { x_orderid: 'o2', x_contactid: 'bo', x_accountid: 'a1' },
      { x_orderid: 'o3', x_contactid: 'bo', x_accountid: 'a2' },
    ],
    x_item: ['o1', 'o1', 'o2', 'o3', null].map((order, n) => ({ x_itemid: `i${n}`, x_orderid: order })),
    x_note: [{ x_noteid: 'n1' }, { x_noteid: 'n2' }],
  },
  permissions: [
    grant('own', 'x_order', 'contact', ['Member'], { field: 'x_contactid' }),
    grant('company', 'x_order', 'account', ['Manager'], { field: 'x_accountid' }),
    grant('items', 'x_item', 'parent', [], {
      parentPermissionId: 'own',
      relationship: { from: 'x_orderid', entity: 'x_order', to: 'x_orderid' },
    }),
    grant('notes', 'x_note', 'global', ['Anonymous Users']),
  ],
});

const VISITORS = [
  {},
  { id: 'ada', contactId: 'ada', roles: [] },
  { id: 'ada', contactId: 'ada', roles: ['Member'] },
  { id: 'bo', contactId: 'bo', roles: ['Member'] },
  { id: 'bo', contactId: 'bo', accountId: 'a1', roles: ['Manager'] },
  { id: 'bo', contactId: 'bo', accountId: 'a2', roles: ['Member', 'Manager'] },
];
const TABLES = ['contact', 'x_item', 'x_order', 'x_note'];

const rowByRow = (store, identity) =>
  Object.fromEntries(
    TABLES.map((table) => [
      table,
      store.tableRows(table).filter((row) => store.allowed(table, 'read', row, identity)).length,
    ]),
  );

/** A store whose counted tables are listed by `counted()`, and the counter over it. */
async function countedStore() {
  const store = await new DataStore({ state: invented() }).init();
  let tables = [];
  const { rowCount } = store;
  store.rowCount = function (table, ...rest) {
    tables.push(table);
    return rowCount.call(this, table, ...rest);
  };
  const counted = () => {
    const list = tables;
    tables = [];
    return list;
  };
  return { store, counted, count: createVisibleCounter(store) };
}

const changed = async (store, change) => {
  const state = store.snapshot();
  change(state);
  await store.replaceState(state);
};

const CHANGES = {
  'a created row': (store) => store.create('x_item', { x_itemid: 'i9', x_orderid: 'o2' }, { admin: true }),
  'a moved parent row': (store) => store.update('x_order', 'o3', { x_contactid: 'ada' }, { admin: true }),
  'a deleted row': (store) => store.remove('x_item', 'i0', { admin: true }),
  'a changed grant': (store) =>
    changed(store, (state) => {
      state.permissions.find((rule) => rule.id === 'own').scope = 'global';
    }),
  'a disabled grant': (store) =>
    changed(store, (state) => {
      state.permissions.find((rule) => rule.id === 'notes').enabled = false;
    }),
  'permissions switched off': (store) =>
    changed(store, (state) => {
      state.settings.permissionMode = 'permissive';
    }),
};

test('the counts equal a count row by row for every visitor, after every kind of change', async () => {
  const { store, count } = await countedStore();
  const seen = new Set();
  const compare = (label) => {
    for (const visitor of [...VISITORS, ...VISITORS]) {
      const counts = count(TABLES, visitor, []);
      assert.deepEqual(counts, rowByRow(store, visitor), `${label} ${JSON.stringify(visitor)}`);
      seen.add(JSON.stringify(counts));
    }
  };
  compare('initial');
  for (const [label, change] of Object.entries(CHANGES)) {
    const before = JSON.stringify(VISITORS.map((visitor) => rowByRow(store, visitor)));
    await change(store);
    assert.notEqual(JSON.stringify(VISITORS.map((visitor) => rowByRow(store, visitor))), before, label);
    compare(label);
  }
  assert.ok(seen.size > 5, `${seen.size} different answers`);
});

test('an unchanged store counts each table once per visitor', async () => {
  const { store, counted, count } = await countedStore();
  const portal = {};
  for (let round = 0; round < 3; round++) for (const visitor of VISITORS) count(TABLES, visitor, [portal]);
  assert.equal(counted().length, TABLES.length * VISITORS.length);
  // A loaded object that decides access was replaced.
  count(TABLES, VISITORS[2], [{}]);
  assert.deepEqual(counted(), TABLES);
  await store.create('x_note', { x_noteid: 'n3' }, { admin: true });
  count(TABLES, VISITORS[2], [portal]);
  assert.deepEqual(counted(), TABLES);
});

test('counts that may change by themselves are never kept', async () => {
  const { store, counted, count } = await countedStore();
  const twice = () => {
    counted();
    count(['x_note'], {}, []);
    count(['x_note'], {}, []);
    return counted().length;
  };
  assert.equal(twice(), 1);
  // A store with its own row check.
  store.allowed = () => false;
  assert.equal(twice(), 2);
  assert.deepEqual(count(['x_note'], {}, []), { x_note: 0 });
  delete store.allowed;
  // A mapping failure is kept in memory only.
  let failed = false;
  store.portalAuthorization = { mappingFailed: () => failed, filterRules: (rules) => (failed ? [] : rules) };
  assert.deepEqual(count(['x_note'], {}, []), { x_note: 2 });
  failed = true;
  assert.deepEqual(count(['x_note'], {}, []), { x_note: 0 });
  store.portalAuthorization = null;
  // A custom filter may compare with the current time.
  store.portalPermissions = [grant('recent', 'x_order', 'custom', ['Member'])];
  assert.equal(twice(), 2);
  // A table that cannot be counted says why, each time.
  assert.match(count(['x_absent'], {}, []).x_absent, /^Unavailable: /);
});

test('the administration state counts for the visitor, grants and rows as they are now', async (t) => {
  const dir = await makeFixtureDirectory(t, 'visible-counts-');
  await writeFixtureFiles(dir, {
    'website.yml': 'adx_websiteid: site\nadx_name: Contoso',
    'webrole.yml': '- adx_webroleid: member\n  adx_name: Member\n- adx_webroleid: manager\n  adx_name: Manager',
  });
  const sim = await startLocalSimulator(t, dir, {
    version: 1,
    ...invented(),
    simulator: {
      mode: 'local',
      pageMode: 'local',
      permissionSource: 'configured',
      identity: { roles: [] },
      endpoints: [],
      contactRoles: [{ contactId: 'ada', roleId: 'member' }],
    },
  });
  const read = async (cookie = '') => {
    const response = await fetch(`${sim.adminOrigin}/_sim/api/state?summary=1`, { headers: { cookie } });
    const { csrf, status } = await response.json();
    const { x_order: orders, x_item: items } = status.permissionModel.visibleCounts;
    return { csrf, counts: [orders, items] };
  };
  const { csrf } = await read();
  const admin = async (method, route, body) => {
    const response = await fetch(`${sim.adminOrigin}/_sim/api/${route}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-sim-csrf': csrf },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, await response.text());
  };
  const { cookieHeader: ada } = sim.signIn('ada');
  const both = async () => [(await read()).counts, (await read(ada)).counts];
  assert.deepEqual(await both(), [
    [0, 0],
    [1, 2],
  ]);
  await sim.store.update('x_order', 'o2', { x_contactid: 'ada' }, { admin: true });
  assert.deepEqual(await both(), [
    [0, 0],
    [2, 3],
  ]);
  await admin('PATCH', 'config', { contactRoles: [{ contactId: 'ada', roleId: 'manager' }] });
  assert.deepEqual(await both(), [
    [0, 0],
    [0, 0],
  ]);
  await admin('PATCH', 'config', { permissionMode: 'permissive' });
  assert.deepEqual(await both(), [
    [3, 5],
    [3, 5],
  ]);
});

// Loaded into the runtime process: one line in the log for every call of store.rowCount.
const countingHook = (log) => `
import fs from 'node:fs';
import { DataStore } from ${JSON.stringify(new URL('../lib/data.mjs', import.meta.url).href)};
const { rowCount } = DataStore.prototype;
DataStore.prototype.rowCount = function (...args) {
  fs.appendFileSync(${JSON.stringify(log)}, args[0] + '\\n');
  return rowCount.apply(this, args);
};
`;

test('a start counts no rows; the administration state counts them when it is read', async (t) => {
  const dir = await makeFixtureDirectory(t, 'start-counts-');
  const log = path.join(dir, 'rowcount.log');
  await writeFixtureFiles(dir, {
    'portal/website.yml': 'adx_websiteid: site\nadx_name: Contoso',
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /',
    'state.json': JSON.stringify({ version: 1, ...invented() }),
    'count.mjs': countingHook(log),
  });
  await fs.writeFile(log, '');
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  const serve = ['serve', '--source', 'portal', '--state', 'state.json', '--port', '0', '--no-watch', '--json'];
  const child = spawn(process.execPath, ['--import', pathToFileURL(path.join(dir, 'count.mjs')).href, cli, ...serve], {
    cwd: dir,
    signal: t.signal,
    killSignal: 'SIGKILL',
  });
  const closed = once(child, 'close');
  ownedFixture(t).add(async () => {
    child.stdin.end('stop\n');
    await closed;
  });
  let out = '',
    err = '';
  child.stderr.on('data', (data) => (err += data));
  const started = await new Promise((resolve, reject) => {
    child.stdout.on('data', (data) => {
      out += data;
      try {
        resolve(JSON.parse(out));
      } catch {
        /* Wait for the whole start report. */
      }
    });
    closed.then(() => reject(new Error('The runtime ended before its start report: ' + err)), reject);
  });
  const counted = async () => (await fs.readFile(log, 'utf8')).split('\n').filter(Boolean).length;
  assert.equal(await counted(), 0);
  for (const query of ['?summary=1', '']) {
    const { status } = await (await fetch(new URL('/_sim/api/state' + query, started.adminUrl))).json();
    assert.equal(status.permissionModel.visibleCounts.x_note, 2, query);
  }
  assert.ok((await counted()) > 0);
});
