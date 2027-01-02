// @test-kind contract: createSimulator({ localOnly, enforcePermissions }) as docs/public-api.md describes them, on an invented export
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { assertLocalRuntime } from '../acceptance-api.mjs';
import { createSimulator } from '../api.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { simulatorAdmin } from './support/simulator-admin.mjs';

const LIVE_RULE = { id: 'orders', path: '/orders-feed', method: 'GET', mode: 'live' };

const started = async (t, options) => {
  const simulator = await createSimulator(options);
  ownedFixture(t).add(() => simulator.close());
  return simulator;
};

async function folder(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-runtime-intent-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'portal'));
  await fs.writeFile(path.join(root, 'portal/website.yml'), 'adx_websiteid: site\nadx_name: Orders\n');
  await fs.writeFile(
    path.join(root, 'portal/Home.webpage.yml'),
    'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\n',
  );
  const options = { sourceDir: path.join(root, 'portal'), watch: false, port: 0 };
  // A state that somebody left on the live site with table permissions off.
  const seedState = path.join(root, 'work/state.json');
  const work = await started(t, { ...options, origin: 'https://orders.example.test', stateFile: seedState });
  const changed = await simulatorAdmin(work)('/config', {
    method: 'PATCH',
    body: { mode: 'live', pageMode: 'live', permissionMode: 'permissive' },
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.body).slice(0, 500));
  const rule = await simulatorAdmin(work)('/endpoints', { method: 'POST', body: LIVE_RULE });
  assert.ok(rule.status < 300, JSON.stringify(rule.body).slice(0, 500));
  await work.close();
  return { options, seedState, stateFile: (name) => path.join(root, name, 'state.json') };
}

test('a copy of a live, permissive state starts local with permissions enforced, and stays so', async (t) => {
  const { options, seedState, stateFile } = await folder(t);
  const plain = await started(t, { ...options, seedState, stateFile: stateFile('plain') });
  assert.equal(plain.store.state.simulator.mode, 'live', 'without the options the copy keeps what the state says');
  assert.equal(plain.store.state.settings.permissionMode, 'permissive');

  const simulator = await started(t, {
    ...options,
    seedState,
    stateFile: stateFile('tests'),
    localOnly: true,
    enforcePermissions: true,
  });
  const { config } = (await simulatorAdmin(simulator)('/state')).body;
  assertLocalRuntime({ config }, simulator.url);
  assert.equal(simulator.store.state.settings.permissionMode, 'enforce');
  assert.deepEqual(config.endpoints, [{ ...LIVE_RULE, mode: 'local', enabled: false }]);

  await assert.rejects(simulator.live.connect('http://127.0.0.1:9'), { code: 'LOCAL_ONLY', status: 409 });
  await assert.rejects(simulator.live.request('/'), { code: 'LOCAL_ONLY' });
  await assert.rejects(simulator.applyPreset('open-sandbox'), { code: 'PERMISSIONS_ENFORCED', status: 409 });
  await assert.rejects(simulator.applyDataset({ settings: { permissionMode: 'permissive' } }, { replace: true }), {
    code: 'PERMISSIONS_ENFORCED',
  });
  // The administration spells every code in its answers this way.
  const admin = simulatorAdmin(simulator);
  for (const [body, code] of [
    [{ mode: 'live' }, 'LocalOnly'],
    [{ pageMode: 'live' }, 'LocalOnly'],
    [{ permissionMode: 'permissive' }, 'PermissionsEnforced'],
  ]) {
    const answer = await admin('/config', { method: 'PATCH', body });
    assert.deepEqual([answer.status, answer.body.error.code], [409, code]);
  }
  const rule = await admin('/endpoints', { method: 'POST', body: { ...LIVE_RULE, id: 'again', path: '/again' } });
  assert.deepEqual([rule.status, rule.body.error?.code], [409, 'LocalOnly']);
  assert.equal(simulator.store.state.simulator.mode, 'local');
  assert.equal(simulator.store.state.settings.permissionMode, 'enforce', 'a refused change leaves the state as it was');
  assert.equal((await admin('/config', { method: 'PATCH', body: { permissionMode: 'enforce' } })).status, 200);
  assert.equal((await admin('/reset', { method: 'POST', body: {} })).status, 200);
  assert.equal(simulator.store.state.settings.permissionMode, 'enforce');
});

test('contradicting options and a contradicting startup preset are refused', async (t) => {
  const { options } = await folder(t);
  const refused = [
    [{ localOnly: true, allowLiveWrites: true }, /allowLiveWrites cannot be true/],
    [{ localOnly: true, liveBridge: { request() {} } }, /liveBridge has no effect/],
    [{ localOnly: 'yes' }, /localOnly must be true or false/],
    [{ enforcePermissions: 1 }, /enforcePermissions must be true or false/],
    [{ sourceDir: undefined, runtime: { kind: 'dataverse-api' }, enforcePermissions: true }, /has no effect without/],
  ];
  for (const [extra, message] of refused)
    await assert.rejects(createSimulator({ ...options, ...extra }), (error) => {
      assert.ok(error instanceof TypeError, String(error));
      assert.match(error.message, message);
      return true;
    });
  await assert.rejects(createSimulator({ ...options, preset: 'open-sandbox', enforcePermissions: true }), {
    code: 'PERMISSIONS_ENFORCED',
  });
  const simulator = await started(t, { ...options, localOnly: false, enforcePermissions: false });
  await simulator.applyPreset('open-sandbox');
  assert.equal(simulator.store.state.settings.permissionMode, 'permissive', 'false states nothing');
});
