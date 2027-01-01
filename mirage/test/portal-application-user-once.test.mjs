// @test-kind contract: Paqvilo's runtime creates the site's local application user in one transaction however many portal writes find it missing at once, and writes nothing for it once it exists; the journal records are Paqvilo's own design.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSimulator } from '../api.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { writeFixtureFiles } from './support/pcf-fixture-files.mjs';

async function site(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'portal-app-user-once-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const files = {
    'portal/website.yml': 'adx_websiteid: invented-site\nadx_name: Invented widgets',
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    'portal/Home.webpage.copy.html': '<p>Invented widgets</p>',
  };
  await writeFixtureFiles(dir, files);
  const stateFile = path.join(dir, 'state.json');
  const app = await createSimulator({
    sourceDir: path.join(dir, 'portal'),
    projectRoot: dir,
    stateFile,
    watch: false,
    // Every commit is appended to the state file as one begin and commit pair.
    persistence: { journalThresholdBytes: 0 },
    initial: {
      version: 1,
      mappings: { fx_widget: { entitySet: 'fx_widgets', idColumn: 'fx_widgetid', nameColumn: 'fx_title' } },
      tables: { fx_widget: [] },
      simulator: { mode: 'local', pageMode: 'local', identity: { roles: [] }, live: {}, endpoints: [] },
    },
  });
  ownedFixture(t).add(() => app.close());
  return { app, stateFile };
}

const applicationUsers = (app) =>
  (app.store.snapshot().tables.systemuser ?? []).filter((row) => String(row.fullname ?? '').startsWith('# Portals-'));
// A portal write that the Web API refuses (the table is not enabled for it): the request itself commits nothing.
const refusedWrite = (app) =>
  fetch(`${app.url}/_api/fx_widgets`, {
    method: 'POST',
    headers: { __RequestVerificationToken: app.csrf, 'content-type': 'application/json' },
    body: JSON.stringify({ fx_title: 'Refused' }),
  }).then(async (response) => {
    await response.arrayBuffer();
    return response.status;
  });
// The transactions appended to the state file since `before`, which the file still starts with.
async function appended(stateFile, before) {
  const now = await fs.readFile(stateFile);
  assert.equal(now.subarray(0, before.length).equals(before), true, 'the state file was appended to, not rewritten');
  const lines = now.subarray(before.length).toString('utf8').split('\n').filter(Boolean);
  return { bytes: now.length - before.length, transactions: lines.filter((line) => line === '{"op":"begin"}').length };
}

test('portal writes that find the application user in place append nothing to the state file', async (t) => {
  const { app, stateFile } = await site(t);
  assert.equal(applicationUsers(app).length, 1, 'the application user exists with the site from start');
  const before = await fs.readFile(stateFile),
    revision = app.store.revision;
  const statuses = await Promise.all([refusedWrite(app), refusedWrite(app), refusedWrite(app)]);
  assert.equal(await refusedWrite(app), statuses[0]);
  assert.ok(
    statuses.every((status) => status >= 400 && status < 500),
    `refused: ${statuses}`,
  );
  assert.deepEqual(await appended(stateFile, before), { bytes: 0, transactions: 0 });
  assert.equal(app.store.revision, revision);
  assert.equal(applicationUsers(app).length, 1);
});

// The state loses the application user while the runtime runs, as a state that is restored without it does.
const dropApplicationUser = (app, id) =>
  app.store.transact(
    () => {
      const { tables } = app.store.state;
      tables.systemuser = tables.systemuser.filter((row) => row.systemuserid !== id);
      tables.systemuserroles = (tables.systemuserroles ?? []).filter(
        (row) => String(row.systemuserid).toLowerCase() !== id,
      );
    },
    { tracked: true },
  );

test('portal writes that find no application user at the same time create it in one transaction', async (t) => {
  const { app, stateFile } = await site(t);
  const { store } = app;
  const [existing] = applicationUsers(app);
  const present = () => applicationUsers(app).map((row) => row.systemuserid);

  // What one write that finds no application user appends.
  await dropApplicationUser(app, existing.systemuserid);
  assert.deepEqual(present(), []);
  let before = await fs.readFile(stateFile);
  const status = await refusedWrite(app);
  const alone = await appended(stateFile, before);
  assert.equal(alone.transactions, 1);
  assert.deepEqual(present(), [existing.systemuserid]);

  // Four writes look for the user while another transaction holds the store: none of their transactions has started.
  await dropApplicationUser(app, existing.systemuserid);
  const WRITES = 4;
  let looked = 0;
  // The store is held until every write has looked for the user. A write that goes another way ends the wait as well,
  // with what it did: it asks the store for a transaction before any write has looked, or it is answered while the store
  // is held.
  const EVERY_WRITE_LOOKED = 'every write looked for the user outside a transaction';
  const waited = Promise.withResolvers(),
    held = Promise.withResolvers();
  const tableRows = store.tableRows;
  store.tableRows = function (table, ...rest) {
    if (table === 'systemuser' && !this.inTransaction() && ++looked === WRITES) waited.resolve(EVERY_WRITE_LOOKED);
    return tableRows.call(this, table, ...rest);
  };
  t.after(() => delete store.tableRows);
  const holding = store.transact(() => held.promise, { skipSaveIfUnchanged: true });
  const transact = store.transact;
  store.transact = function (...args) {
    if (!this.inTransaction() && looked === 0)
      waited.resolve('a transaction was asked of the store before any write had looked for the user');
    return transact.apply(this, args);
  };
  t.after(() => delete store.transact);
  before = await fs.readFile(stateFile);
  const revision = store.revision;
  const writes = Array.from({ length: WRITES }, () => refusedWrite(app));
  const answered = () => waited.resolve('a write was answered while the store was held');
  for (const write of writes) write.then(answered, answered);
  const ended = await waited.promise;
  held.resolve();
  await holding;
  delete store.transact;
  assert.equal(ended, EVERY_WRITE_LOOKED);
  assert.deepEqual(await Promise.all(writes), Array(WRITES).fill(status));
  delete store.tableRows;
  assert.equal(looked, WRITES, 'each write looked for the user once, outside a transaction');
  assert.deepEqual(await appended(stateFile, before), alone, 'the writes append what one write appends');
  assert.equal(store.revision, revision + 1, 'one commit');
  assert.deepEqual(present(), [existing.systemuserid]);
});
