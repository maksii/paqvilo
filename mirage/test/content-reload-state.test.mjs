// @test-kind contract: Paqvilo's own state rule, documented in mirage/docs/bootstrap-and-sources.md: a content reload publishes rows derived from the export in memory, and no later write or restart loses or misplaces a row
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { copyState, readStateFile } from '../api.mjs';
import { editAndSettle, writeSite } from './support/content-reload-site.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

const guarded = { timeout: SCENARIO_HANG_GUARD_MS };
const ADMIN = { admin: true };
const TABLE = 'adx_contentsnippet';
const id = (name) => `6666000${{ greeting: 1, first: 2, middle: 3, last: 4 }[name]}-1111-4111-8111-111111111111`;
const file = (name) => `portal/content-snippets/${name}/${name}.en-US.contentsnippet.yml`;
const snippet = (name, value) => `adx_name: ${name}\nadx_contentsnippetid: ${id(name)}\nadx_value: ${value}\n`;
const values = (rows) => Object.fromEntries(rows.map((row) => [row.adx_contentsnippetid, row.adx_value]));
const rowsOf = (app) => values(app.store.state.tables[TABLE]);
const stateFile = (site, name) => path.join(site.dir, name, 'state.json');
const storedRows = async (site, name) => values((await readStateFile(stateFile(site, name))).tables[TABLE]);
const bytes = (site) => fs.readFile(stateFile(site, 'state'));

/** The state as a process that ended without a word leaves it. */
async function killedCopy(site, name) {
  await fs.mkdir(path.join(site.dir, name));
  await fs.copyFile(stateFile(site, 'state'), stateFile(site, name));
}
const visitorEdit = (app, name, value) => app.store.update(TABLE, id(name), { adx_value: value }, ADMIN);
const visitorRow = (app) => app.store.create('x_task', { x_name: 'Visitor task' }, ADMIN);

// A journal addresses rows by position; without it a write saves the whole file.
const JOURNAL = { persistence: { journalThresholdBytes: 0 } };
async function started(t, options) {
  const site = await writeSite(t, {
    [file('first')]: snippet('first', 'one'),
    [file('last')]: snippet('last', 'nine'),
  });
  const app = await site.start('state', { watch: true, ...options });
  return { site, app };
}
// Between the two others, so every later row takes another position; then the first one goes.
const addMiddle = (site) => site.write(file('middle'), snippet('middle', 'five'));
const removeFirst = (site) => fs.rm(path.join(site.dir, file('first')));

test(
  'added and removed records are published without a state write, and a restart derives them',
  guarded,
  async (t) => {
    const { site, app } = await started(t, JOURNAL);
    const before = await bytes(site);
    for (const edit of [addMiddle, removeFirst]) {
      assert.equal((await editAndSettle(app, () => edit(site))).scope, 'portal-content');
      assert.ok(before.equals(await bytes(site)), 'the reload writes nothing');
    }
    const shown = rowsOf(app);
    assert.equal(shown[id('middle')], 'five');
    assert.equal(shown[id('first')], undefined);
    assert.deepEqual(Object.keys(await storedRows(site, 'state')).length, 3, 'the file still has the earlier rows');
    await killedCopy(site, 'killed');
    assert.deepEqual(rowsOf(await site.start('killed')), shown);
  },
);

for (const [name, options] of Object.entries({ 'a plain file': {}, 'a journal': JOURNAL }))
  test(
    `the next write to ${name} saves the rows at their new positions, whatever it writes itself`,
    guarded,
    async (t) => {
      const { site, app } = await started(t, options);
      await editAndSettle(app, () => addMiddle(site));
      // A row of the same table at a position the file does not have yet, then rows of another table.
      await visitorEdit(app, 'last', 'visitor');
      assert.deepEqual(await storedRows(site, 'state'), rowsOf(app));
      await editAndSettle(app, () => removeFirst(site));
      await visitorRow(app);
      assert.deepEqual(await storedRows(site, 'state'), rowsOf(app));
      // An isolated transaction and one that copies the state compare it with memory, not with the file.
      await editAndSettle(app, () => site.write(file('first'), snippet('first', 'two')));
      await app.store.transact(() => visitorRow(app), { isolated: true });
      assert.deepEqual(await storedRows(site, 'state'), rowsOf(app));
      await editAndSettle(app, () => removeFirst(site));
      await app.store.transact(() => app.store.tableRows('x_task').pop());
      assert.deepEqual(await storedRows(site, 'state'), rowsOf(app));
      await killedCopy(site, 'killed');
      const restarted = await site.start('killed');
      assert.deepEqual(rowsOf(restarted), rowsOf(app));
      assert.equal(rowsOf(restarted)[id('last')], 'visitor');
      assert.equal(restarted.store.state.tables.x_task.length, app.store.state.tables.x_task.length);
    },
  );

test(
  'a row that a visitor changed stays stored through reloads, a copy and a start on other sources',
  guarded,
  async (t) => {
    const { site, app } = await started(t);
    await visitorEdit(app, 'last', 'visitor');
    await editAndSettle(app, () => addMiddle(site));
    assert.equal(rowsOf(app)[id('last')], 'visitor');
    await app.close();
    await copyState(stateFile(site, 'state'), stateFile(site, 'copied'));
    // The copy starts where the added file is not: its rows are those of the sources it is started with.
    await fs.rm(path.join(site.dir, file('middle')));
    const rows = rowsOf(await site.start('copied'));
    assert.equal(rows[id('last')], 'visitor');
    assert.deepEqual(Object.keys(rows).sort(), [id('greeting'), id('first'), id('last')].sort());
  },
);
