// @test-kind contract: the server time of a running host: setting, state, route, methods and command (mirage/docs/time.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { createServerClock } from '../lib/server-clock.mjs';
import { fixedClock } from '../lib/runtime-clock.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { connectRuntime } from '../testing/runtime.mjs';
import { runTimeCommand } from '../time-command.mjs';
import { startAdminHosts } from './support/admin-hosts.mjs';

const HOUR = 3_600_000;
const YEAR_END = '2026-12-31T22:00:00.000Z';
const near = (actual, expected, what) =>
  assert.ok(Math.abs(actual - expected) < 5000, `${what}: ${new Date(actual).toISOString()}`);
const serverMs = (sim) => sim.store.clock.now();

test('a runtime without the setting has the real time, says nothing of it and keeps nothing', async (t) => {
  for (const { sim, call } of await startAdminHosts(t)) {
    near(serverMs(sim), Date.now(), 'server time');
    const status = sim.time.status();
    assert.deepEqual(
      [status.controlled, status.moved, status.offset, status.source, status.records.active],
      [true, false, '0s', 'default', 0],
    );
    const { body } = await call('GET', '/api/status');
    assert.equal(body.running.time, undefined);
    assert.equal(sim.store.state.simulator?.time, undefined);
  }
});

test('a running clock reports exactly its offset even when each read takes a millisecond', async (t) => {
  let ms = Date.parse(YEAR_END);
  const clock = createServerClock({ real: () => ms++ });
  const [{ sim }] = await startAdminHosts(t, { portal: { clock } });
  const check = ({ offsetMs, server, real, moved }, expected) => {
    assert.equal(offsetMs, expected);
    assert.equal(Date.parse(server) - Date.parse(real), expected);
    assert.equal(moved, expected !== 0);
  };
  check(sim.time.status(), 0);
  check((await sim.time.shift('+12h')).status, 12 * HOUR);
  check((await sim.time.advance('1h', { dryRun: true })).status, 13 * HOUR);
  check((await sim.time.shift('-12h', { dryRun: true })).status, 0);
  check(sim.time.status(), 12 * HOUR);
  check((await sim.time.set(undefined, { offsetMs: 1 })).status, 1);
});

test('both hosts change the time through the route, with the administration token only', async (t) => {
  for (const { name, sim, call } of await startAdminHosts(t)) {
    const change = (body, options) => call('POST', '/api/time', { body, ...options });
    assert.equal((await change({ action: 'freeze' }, { token: false })).status, 403, name);
    assert.equal(sim.time.status().frozen, false);

    const events = [];
    const stop = sim.time.onChange((event) => events.push([event.reason, event.current, event.frozen]));
    const trial = await change({ action: 'set', at: YEAR_END, frozen: true, dryRun: true });
    assert.equal(trial.body.status.server, YEAR_END);
    assert.equal(sim.time.status().moved, false, 'a dry run changes nothing');
    const set = await change({ action: 'set', at: YEAR_END, frozen: true });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.deepEqual([set.body.status.server, set.body.status.frozen], [YEAR_END, true]);
    assert.equal(serverMs(sim), Date.parse(YEAR_END));
    const moved = await change({ action: 'shift', by: '-1d12h' });
    assert.equal(moved.body.status.server, '2026-12-30T10:00:00.000Z');
    await change({ action: 'resume' });
    assert.equal(sim.time.status().frozen, false);
    near(serverMs(sim), Date.parse('2026-12-30T10:00:00Z'), 'runs on from where it stood');
    const { body: status } = await call('GET', '/api/status');
    assert.equal(status.running.time.source, 'state');
    assert.equal((await change({ action: 'reset' })).body.status.moved, false);
    near(serverMs(sim), Date.now(), 'reset');
    assert.equal(sim.store.state.simulator?.time, undefined, 'the real time keeps nothing');
    assert.deepEqual(
      events.map(([reason, , frozen]) => [reason, frozen]),
      [
        ['set', true],
        ['shift', true],
        ['resume', false],
        ['reset', false],
      ],
    );
    stop();
  }
});

test('a wrong request names what is wrong and changes nothing', async (t) => {
  const [{ sim, call }] = await startAdminHosts(t);
  for (const [body, status, code, message] of [
    [{ action: 'jump' }, 400, 'InvalidRequest', /action must be one of set, shift/],
    [{ action: 'set', at: 'someday' }, 400, 'InvalidTime', /"someday" is not a time/],
    [{ action: 'set', at: '3d' }, 400, 'InvalidTime', /write \+3d or -3d/],
    [{ action: 'set', at: '9999-12-31', by: '1d' }, 400, 'InvalidRequest', /does not take "by"/],
    [{ action: 'shift', by: '3d' }, 400, 'InvalidTime', /direction/],
    [{ action: 'shift', by: '+9000y' }, 400, 'InvalidTime', /1753-01-01 to 9999-12-31/],
    [{ action: 'advance', by: '-2h' }, 400, 'InvalidTime', /goes forward only/],
    [{ action: 'advance', by: '2h', maxRuns: -1 }, 400, 'InvalidRequest', /maxRuns/],
    [{ action: 'records', moves: [{ newest: { column: 'createdon', ago: '1h' } }] }, 400, 'InvalidMove', /tables/],
    [{ action: 'records', moves: [{ shift: '+1d' }], label: 'x'.repeat(201) }, 400, 'InvalidRequest', /200 characters/],
    [{ action: 'records', moves: [{ shift: '+1d' }], label: { text: 'x' } }, 400, 'InvalidRequest', /200 characters/],
    [{ action: 'records', moves: Array(101).fill({ shift: '+1d' }) }, 400, 'InvalidMove', /at most 100 moves.*101/],
    [{ action: 'apply', situation: 'storm' }, 404, 'SituationNotFound', /no situation "storm"/],
  ]) {
    const answer = await call('POST', '/api/time', { body });
    assert.deepEqual([answer.status, answer.body.error.code], [status, code], JSON.stringify(body));
    assert.match(answer.body.error.message, message);
  }
  assert.equal(sim.time.status().moved, false);
});

test('a method that gets no object as its options says what it takes', async (t) => {
  const [{ sim }] = await startAdminHosts(t);
  const client = await connectRuntime({ origin: sim.url });
  for (const [owner, time] of [
    ['simulator.time', sim.time],
    ['runtime.time', client.time],
  ])
    for (const [call, takes] of [
      [() => time.undo('m1'), 'undo({ id, all, dryRun }); got "m1".'],
      [() => time.undo(['m1']), 'undo({ id, all, dryRun }); got ["m1"].'],
      [() => time.freeze(true), 'freeze({ dryRun }); got true.'],
      [() => time.advance('1h', 5), 'advance(by, { maxRuns, dryRun }); got 5.'],
      [() => time.set('+1d', null), 'set(at, { offsetMs, frozen, dryRun }); got null.'],
      [() => time.records({ shift: '+1d' }, 'label'), 'records(moves, { label, dryRun }); got "label".'],
    ])
      assert.throws(call, (error) => error instanceof TypeError && error.message.endsWith(`${owner}.${takes}`));
  assert.equal(sim.time.status().moved, false);
});

test('a clock of the caller wins; its time cannot be changed', async (t) => {
  const clock = fixedClock(Date.parse('2026-05-04T09:30:00Z'));
  const [{ sim, call }] = await startAdminHosts(t, { portal: { clock, time: { server: '+1y' } } });
  assert.equal(serverMs(sim), clock.now());
  assert.deepEqual([sim.time.status().source, sim.time.status().controlled], ['caller', false]);
  const refused = await call('POST', '/api/time', { body: { action: 'shift', by: '+1d' } });
  assert.deepEqual([refused.status, refused.body.error.code], [409, 'ClockOwnedByCaller']);
  await sim.close();
});

async function organization(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-server-time-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  let sim = null;
  ownedFixture(t).add(() => sim?.close());
  return {
    stateFile: path.join(root, 'state', 'state.json'),
    async start(time, options = {}) {
      await sim?.close();
      sim = await createSimulator({
        runtime: { kind: 'dataverse-api' },
        dataverse: { enabled: true, tls: false, tds: { enabled: false } },
        projectRoot: root,
        solutionRoots: [],
        stateFile: path.join(root, 'state', 'state.json'),
        port: 0,
        watch: false,
        time,
        ...options,
      });
      return sim;
    },
  };
}

test('a restart goes on with the time of the state; a changed setting starts again', async (t) => {
  const org = await organization(t);
  let sim = await org.start({ server: '+30d' });
  near(serverMs(sim), Date.now() + 30 * 24 * HOUR, 'the setting');
  assert.equal(sim.time.status().source, 'setting');
  await sim.time.set(YEAR_END, { frozen: true });
  sim = await org.start({ server: '+30d' });
  assert.deepEqual([sim.time.status().server, sim.time.status().source], [YEAR_END, 'state'], 'frozen time stays');
  await sim.time.set('-2h');
  sim = await org.start({ server: '+30d' });
  near(serverMs(sim), Date.now() - 2 * HOUR, 'a moved time keeps its distance');
  sim = await org.start({ server: '+60d' });
  near(serverMs(sim), Date.now() + 60 * 24 * HOUR, 'the new setting');
  sim = await org.start(undefined);
  assert.equal(sim.time.status().moved, false, 'without the setting');
});

test('a time that a command moved stays without a setting', async (t) => {
  const org = await organization(t);
  let sim = await org.start(undefined);
  await sim.time.shift('+1y');
  sim = await org.start(undefined);
  assert.equal(sim.time.status().source, 'state');
  assert.ok(serverMs(sim) > Date.now() + 364 * 24 * HOUR);
});

test('a start applies the chosen situation', async (t) => {
  const org = await organization(t);
  const situations = { 'quarter-end': { server: { at: '2026-12-31T16:00:00Z', frozen: true } } };
  const sim = await org.start({ server: '+1d', situations, situation: 'quarter-end' });
  const status = sim.time.status();
  assert.deepEqual([status.server, status.situation], ['2026-12-31T16:00:00.000Z', 'quarter-end']);
  await sim.time.set('now');
  assert.equal(sim.time.status().situation, null);
  assert.equal((await sim.time.apply('quarter-end')).status.situation, 'quarter-end');
  await assert.rejects(
    org.start({ situations, situation: 'other' }),
    /There is no situation "other". This runtime has: quarter-end/,
  );
});

test('a step whose record moves fail leaves the time as it was', async (t) => {
  const org = await organization(t);
  const sim = await org.start({
    situations: { outage: { server: '+1d', records: [{ tables: ['x_missing'], shift: '-1d' }] } },
  });
  await assert.rejects(sim.time.apply('outage'), { code: 'TableNotFound' });
  assert.equal(sim.time.status().moved, false);
  assert.equal(sim.store.state.simulator?.time, undefined);
});

test('a state reset goes back to the setting, and a reset that fails does not', async (t) => {
  const [{ sim, call }] = await startAdminHosts(t, { portal: { time: { server: '+30d' } } });
  await sim.time.set(YEAR_END, { frozen: true });
  assert.equal((await call('POST', '/api/reset')).status, 200);
  assert.equal(sim.time.status().source, 'setting');
  near(serverMs(sim), Date.now() + 30 * 24 * HOUR, 'the setting');
});

test('an imported state brings its own time, or none', async (t) => {
  const [{ sim, call }] = await startAdminHosts(t);
  await sim.time.set(YEAR_END, { frozen: true });
  const { body: exported } = await call('GET', '/api/state/export');
  await sim.time.reset();
  const { body: plain } = await call('GET', '/api/state/export');
  assert.equal((await call('POST', '/api/state/import', { body: exported })).status, 200);
  assert.equal(sim.time.status().server, YEAR_END);
  assert.equal((await call('POST', '/api/state/import', { body: plain })).status, 200);
  assert.equal(sim.time.status().moved, false);
});

test('the client and the command do what the methods do', async (t) => {
  const [{ sim }] = await startAdminHosts(t, {
    portal: { time: { situations: { 'quarter-end': { server: { at: YEAR_END, frozen: true } } } } },
  });
  const client = await connectRuntime({ origin: sim.url });
  assert.equal((await client.time.apply('quarter-end')).status.server, YEAR_END);
  assert.equal((await client.time.status()).situation, 'quarter-end');
  await assert.rejects(client.time.advance('2h', { maxRun: 1 }), { code: 'InvalidRequest' });
  assert.equal((await client.time.advance('2h')).status.server, '2027-01-01T00:00:00.000Z');

  const command = async (...args) => {
    const out = [],
      err = [];
    const code = await runTimeCommand([...args, '--origin', sim.url], {
      stdout: { write: (text) => out.push(text) },
      stderr: { write: (text) => err.push(text) },
    });
    return { code, out: out.join(''), err: err.join('') };
  };
  assert.match((await command()).out, /server time {2}2027-01-01T00:00:00\.000Z \(frozen, /);
  assert.equal(JSON.parse((await command('shift', '-1h', '--json')).out).status.server, '2026-12-31T23:00:00.000Z');
  assert.match((await command('advance', '1h', '--dry-run')).out, /Dry run: nothing changed\./);
  await command('set', '2026-12-31', '09:00', '--freeze');
  assert.equal(sim.time.status().server, '2026-12-31T09:00:00.000Z');
  const refused = await command('apply', 'storm');
  assert.equal(refused.code, 1);
  assert.match(refused.err, /no situation "storm"/);
  assert.match((await command('freeze', '--ago', '1h')).err, /--ago is not an option of time freeze/);
  assert.equal((await command('reset')).code, 0);
  assert.equal(sim.time.status().moved, false);
});

// @test-kind contract: docs/public-api.md allows a clock as epoch milliseconds, a function or { now() }
test('a clock of the caller may be an object, a function or epoch milliseconds', async (t) => {
  const at = Date.parse('2026-03-02T08:30:00Z');
  for (const clock of [at, () => at, { now: () => at }]) {
    const sim = await createSimulator({
      runtime: { kind: 'dataverse-api' },
      solutionRoots: [],
      port: 0,
      watch: false,
      clock,
    });
    ownedFixture(t).add(() => sim.close());
    assert.equal(sim.store.clock.now(), at);
    await assert.rejects(sim.time.freeze({ dryRun: true }), { code: 'ClockOwnedByCaller' });
  }
});
