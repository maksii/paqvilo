// @test-kind contract: what may happen while the server time advances, and what an advance tells (mirage/docs/time.md); a local feature without a hosted counterpart
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { storeScheduler } from '../lib/runtime-clock.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { contactId, contoso, mappings, packStateFixture } from './fixtures/pack-state.mjs';

const HOUR = 3_600_000;
const START = '2026-12-10T12:00:00.000Z';
const frozen = {
  server: { at: START, frozen: true },
  situations: { later: { server: { at: '2027-06-01T00:00:00Z', frozen: true } } },
};
const contacts = [{ contactid: contactId(1), fullname: 'Contact 1' }];
const pack = contoso({
  presets: () => ({
    base: { name: 'Base', description: 'Rows', mappings, tables: { contact: contacts } },
    timed: { name: 'Timed', description: 'Rows', mappings, tables: { contact: [] }, timeSituation: 'later' },
  }),
  datasets: { two: () => ({ tables: { account: [{ accountid: contactId(2), name: 'Contoso' }] } }) },
});
const datasets = [{ id: 'two', pack: 'contoso' }];

/** A due task that waits until `release()`; `reached` resolves when the advance came to it. */
function gate(app, delay) {
  let release, begun;
  const reached = new Promise((resolve) => (begun = resolve)),
    released = new Promise((resolve) => (release = resolve));
  storeScheduler(app.store).schedule(() => (begun(), released), delay, { name: 'gate', label: () => 'Contoso gate' });
  return { reached, release };
}
const kept = (app) => app.store.state.simulator?.time?.server;

test('nothing replaces the state while the time advances, and the time is kept', async (t) => {
  const { start } = await packStateFixture(t);
  const app = await start(pack, { time: frozen, datasets });
  const exported = (await app.call('/state/export')).value;
  const hold = gate(app, HOUR);
  const advance = app.time.advance('2h');
  await hold.reached;
  const names = () => app.store.tableRows('contact').map((row) => row.fullname);
  for (const [route, body] of [
    ['/reset', {}],
    ['/state/import', exported],
    ['/presets/timed/apply', {}],
    ['/datasets/two/refresh', {}],
    ['/pack-rules/refresh', {}],
  ]) {
    const { status, value } = await app.call(route, 'POST', body);
    assert.deepEqual([status, value.error?.code], [409, 'TimeAdvancing'], route);
  }
  await assert.rejects(app.applyPreset('timed'), { code: 'TimeAdvancing' });
  assert.deepEqual(names(), ['Contact 1'], 'a preset with a situation is not half applied');
  hold.release();
  await advance;
  assert.equal(app.time.status().server, '2026-12-10T14:00:00.000Z');
  assert.equal(kept(app).frozenAt, Date.parse(START) + 2 * HOUR);

  // Each of them works again.
  assert.equal((await app.call('/datasets/two/refresh', 'POST', {})).status, 200);
  assert.equal((await app.call('/presets/timed/apply', 'POST', {})).status, 200);
  assert.deepEqual([names(), app.time.status().server], [[], '2027-06-01T00:00:00.000Z']);
  assert.equal((await app.call('/reset', 'POST', {})).status, 200);
  assert.deepEqual([names(), app.time.status().server], [['Contact 1'], START]);
});

test('an advance that is asked for during a reset starts after it, and one that waits is not waited for', async (t) => {
  const { start } = await packStateFixture(t);
  const app = await start(pack, { time: frozen });
  await app.time.shift('+3d');
  const order = [];
  app.time.onChange(({ reason }) => order.push(reason));
  const reset = app.call('/reset', 'POST', {});
  while (!order.includes('reset')) await new Promise((resolve) => setImmediate(resolve));
  const advance = app.time.advance('1h');
  assert.equal((await reset).status, 200);
  await advance;
  assert.equal(order.lastIndexOf('reset') < order.indexOf('advance'), true, order.join());
  assert.equal(app.time.status().server, '2026-12-10T13:00:00.000Z');

  // A job of the advance needs the change slot that the preset holds: the preset must not wait for the advance.
  const passed = [app.time.freeze(), app.time.advance('1h')];
  await assert.rejects(app.applyPreset('base'), { code: 'TimeAdvancing' });
  await Promise.all(passed);
  await app.applyPreset('base');
});

test('a runtime that stops during an advance ends it, and what is left is due at the next start', async (t) => {
  const { start } = await packStateFixture(t);
  const app = await start(pack, { time: frozen });
  const hold = gate(app, HOUR);
  let late = 0;
  storeScheduler(app.store).schedule(() => (late += 1), 2 * HOUR);
  const answer = app.call('/time', 'POST', { action: 'advance', by: '1d' });
  await hold.reached;
  const closed = app.close();
  hold.release();
  await closed;
  const { status, value } = await answer;
  // The rollup job of that hour, and the gate.
  assert.deepEqual([status, value.change.stopped, value.change.ran, late], [200, true, 2, 0]);
  const again = await start(pack, { time: frozen });
  assert.equal(again.time.status().server, '2026-12-11T12:00:00.000Z');
});

test('what waits behind an advance that a stop ends is refused, and the kept target stays', async (t) => {
  const { start } = await packStateFixture(t);
  const app = await start(pack, { time: frozen });
  const hold = gate(app, HOUR);
  // All asked for at once: the first one begins, and the others wait for it.
  const advance = app.time.advance('1d');
  const queued = [
    app.time.shift('+1h'),
    app.time.advance('1d'),
    app.time.reset(),
    app.time.records({ tables: ['contact'], shift: '+1d' }, { dryRun: true }),
  ].map((answer) => assert.rejects(answer, { code: 'RuntimeClosing', status: 409 }));
  await hold.reached;
  const closed = app.close();
  hold.release();
  await closed;
  await Promise.all(queued);
  assert.equal((await advance).change.stopped, true);
  const again = await start(pack, { time: frozen });
  assert.equal(again.time.status().server, '2026-12-11T12:00:00.000Z');
});

test('a process that is killed during an advance starts again at the target', async (t) => {
  const { root, stateFile, start } = await packStateFixture(t);
  const script = path.join(root, 'advance.mjs');
  const module = (file) => JSON.stringify(pathToFileURL(fileURLToPath(new URL(file, import.meta.url))).href);
  await fs.writeFile(
    script,
    `import { createSimulator } from ${module('../api.mjs')};
import { storeScheduler } from ${module('../lib/runtime-clock.mjs')};
const app = await createSimulator({ sourceDir: ${JSON.stringify(path.join(root, 'portal'))}, stateFile: ${JSON.stringify(stateFile)}, port: 0, watch: false, time: ${JSON.stringify(frozen)} });
storeScheduler(app.store).schedule(() => (process.stdout.write('reached'), new Promise(() => {})), ${HOUR});
await app.time.advance('30d');
`,
  );
  const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] });
  ownedFixture(t).add(() => child.kill('SIGKILL'));
  const [text] = await once(child.stdout, 'data');
  assert.equal(String(text), 'reached');
  child.kill('SIGKILL');
  await once(child, 'exit');
  const app = await start(pack, { time: frozen });
  assert.deepEqual([app.time.status().server, app.time.status().source], ['2027-01-09T12:00:00.000Z', 'state']);
});

test('an advance names work as a person knows it, and leaves out what waits in real time', async (t) => {
  const { start } = await packStateFixture(t);
  const app = await start(pack, { time: frozen });
  const scheduler = storeScheduler(app.store);
  gate(app, HOUR).release();
  scheduler.schedule(() => {}, 1.5 * HOUR, { name: 'Pack task' });
  scheduler.schedule(() => {}, 1000, { name: 'connector-retry', real: true });
  const { change } = await app.time.advance('2h', { dryRun: true });
  // The rollup job is due each hour, and a dry run knows only its next time.
  const byName = change.due.toSorted((a, b) => (a.name < b.name ? -1 : 1));
  assert.deepEqual(byName, [
    { name: 'Contoso gate', at: '2026-12-10T13:00:00.000Z' },
    { name: 'Mass Calculate Rollup Fields', at: '2026-12-10T13:00:00.000Z' },
    { name: 'Pack task', at: '2026-12-10T13:30:00.000Z' },
  ]);
});
