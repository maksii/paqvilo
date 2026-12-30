// @test-kind contract+security: standalone scenes require the admin token and use ordinary staff rights on the local Dataverse HTTP API.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { uuidV5 } from '../lib/dataverse-security.mjs';
import { makeFixtureDirectory, send, startDryRunSimulator, writeFixtureFiles } from './support/origin-requests.mjs';
import { ITEM_ENTITY } from './support/simulation-pack-fixture.mjs';

const api = '/api/data/v9.2/';
const route = '/_sim/api/scenes';

async function fixture(t, kind, preset) {
  const root = await makeFixtureDirectory(t, 'standalone-scenes-');
  await writeFixtureFiles(path.join(root, 'solution'), { 'Entities/x_item/Entity.xml': ITEM_ENTITY });
  const entered = Promise.withResolvers();
  const walk = {
    run(context) {
      entered.resolve(context);
      return new Promise((resolve) => context.signal.addEventListener('abort', resolve, { once: true }));
    },
  };
  const sim = await startDryRunSimulator(t, root, {
    runtime: { kind },
    preset,
    dataverse: {
      tls: false,
      tds: { enabled: false },
      users: [
        { domainname: 'worker@example.test', fullname: 'Worker', roles: [] },
        { domainname: 'lead@example.test', fullname: 'Lead', roles: ['System Administrator'] },
      ],
    },
    packs: [{ id: 'demo', name: 'Demo', description: 'Invented', matches: () => true, scenes: { walk } }],
  });
  return { sim, entered: entered.promise };
}

for (const [preset, mode] of [
  ['strict-permissions', 'enforce'],
  ['open-sandbox', 'permissive'],
]) {
  test(`scene actors use their own Dataverse staff privileges with ${preset}`, async (t) => {
    const { sim, entered } = await fixture(t, 'dataverse-api', preset);
    assert.equal(sim.store.state.settings.permissionMode, mode);
    const { scene } = sim.scenes.start('walk');
    const { actor, signal } = await entered;
    const { organizationId, principals } = sim.organization;
    for (const id of [undefined, 'unknown', uuidV5(organizationId, 'systemuser:SYSTEM')])
      assert.throws(() => actor(id), { code: 'StaffPrincipalUnavailable' });
    const worker = principals.byDomainName('worker@example.test').systemuserid;
    const lead = principals.byDomainName('lead@example.test').systemuserid;
    const limited = actor(worker);
    const writer = actor(lead);
    assert.equal((await (await limited.get(api + 'WhoAmI')).json()).UserId, worker);
    assert.equal((await (await writer.get(api + 'WhoAmI')).json()).UserId, lead);
    await assert.rejects(limited.post(api + 'x_items', { x_name: 'refused' }), { status: 403 });
    assert.equal((await writer.post(api + 'x_items', { x_name: 'accepted' })).status, 204);
    assert.deepEqual(
      sim.store.tableRows('x_item').map((row) => row.x_name),
      ['accepted'],
    );
    assert.deepEqual(
      sim.dataverse.requests().map(({ userId, status }) => [userId, status]),
      [
        [worker, 200],
        [lead, 200],
        [worker, 403],
        [lead, 204],
      ],
    );
    sim.scenes.stop('walk', scene.run.runId);
    assert.ok(signal.aborted);
    await assert.rejects(writer.get(api + 'WhoAmI'), { name: 'AbortError' });
  });
}

test('standalone admin controls share the scene handle and never fall back to a local administrator without the Web API', async (t) => {
  const { sim, entered } = await fixture(t, 'model-driven');
  assert.deepEqual(Object.keys(sim.scenes).sort(), ['list', 'start', 'stop']);
  const { json: status } = await send(sim.adminOrigin, { target: '/_sim/api/status' });
  assert.equal(status.sceneCount, 1);
  assert.ok(status.routes.includes('/scenes'));
  const change = (action, body, token) =>
    send(sim.adminOrigin, {
      target: route + '/walk/' + action,
      method: 'POST',
      body,
      headers: { 'x-sim-csrf': token },
    });
  assert.equal((await change('start', {}, sim.appsToken)).status, 403);
  assert.equal(sim.scenes.list().scenes[0].run, null);
  const start = await change('start', {}, sim.csrf);
  assert.equal(start.status, 200);
  const { actor, signal } = await entered;
  const { runId } = start.json.scene.run;
  assert.equal(sim.scenes.list().scenes[0].run.runId, runId);
  assert.deepEqual((await send(sim.adminOrigin, { target: route })).json, sim.scenes.list());
  assert.throws(() => actor(sim.organization.principals.byDomainName('worker@example.test').systemuserid), {
    code: 'DataverseApiDisabled',
  });
  assert.equal((await change('stop', { runId }, sim.appsToken)).status, 403);
  assert.equal(signal.aborted, false);
  assert.equal((await change('stop', { runId }, sim.csrf)).status, 200);
  assert.ok(signal.aborted);
});

test('closing the standalone runtime stops active scenes and rejects new runs', async (t) => {
  const { sim, entered } = await fixture(t, 'model-driven');
  sim.scenes.start('walk');
  const { signal } = await entered;
  assert.equal(sim.pendingWork().scenes, 1);
  await sim.close();
  assert.equal(sim.pendingWork().scenes, 0);
  assert.ok(signal.aborted);
  assert.equal(sim.scenes.list().scenes[0].run.status, 'stopped');
  assert.throws(() => sim.scenes.start('walk'), { code: 'ScenesClosed' });
});
