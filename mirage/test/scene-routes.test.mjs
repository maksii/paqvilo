// @test-kind contract+security: the local portal advertises trusted scenes and only administration requests can start or stop a particular run.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { createSimulator } from '../api.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { sourceFixture } from './fixtures/source-site.mjs';
import { emptyLocalState, send } from './support/origin-requests.mjs';

const base = '/_sim/api/scenes';
const start = base + '/walk/start';
const stop = base + '/walk/stop';
const metadata = { id: 'walk', packId: 'invented', name: 'Walk', description: 'Walk through the park' };
const pack = `export default {
  id: 'invented', name: 'Invented', description: 'Local scenes', matches: () => true,
  scenes: {
    walk: {
      name: 'Walk', description: 'Walk through the park',
      async run({ signal, progress }) {
        progress(1, 2, 'At the bridge');
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      }
    }
  }
};`;

async function fixture(t) {
  const { root } = await sourceFixture(t, {
    prefix: 'scene-routes-',
    files: {
      'portal/website.yml': 'adx_websiteid: site\nadx_name: Invented',
      'pack.mjs': pack,
    },
  });
  const app = await createSimulator({
    sourceDir: path.join(root, 'portal'),
    projectRoot: root,
    dataPacks: [{ module: path.join(root, 'pack.mjs') }],
    port: 0,
    watch: false,
    initial: emptyLocalState(),
  });
  ownedFixture(t).add(() => app.close());
  const request = async (target, body, expected = 200) => {
    const method = body === undefined ? 'GET' : 'POST';
    const headers = { origin: app.adminOrigin, 'sec-fetch-site': 'same-origin', 'x-sim-csrf': app.csrf };
    const response = await send(app.adminOrigin, { target, method, headers, body });
    assert.equal(response.status, expected, `${method} ${target}`);
    return response.json;
  };
  return { app, request };
}

test('the portal advertises its scene route and lists only public metadata before the first run', async (t) => {
  const { app, request } = await fixture(t);
  const status = await request('/_sim/api/status');
  assert.equal(status.sceneCount, 1);
  assert.deepEqual(
    status.routes.filter((route) => route === '/scenes'),
    ['/scenes'],
  );
  assert.deepEqual(await request(base), { scenes: [{ ...metadata, run: null }] });
  const head = await send(app.adminOrigin, { target: base, method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
  assert.equal((await request(base + '/unknown/start', {}, 404)).error.code, 'SceneNotFound');
});

test('scene controls require the admin origin and token and cannot accept scripts or arguments', async (t) => {
  const { app, request } = await fixture(t);
  const refused = async (target, body) => {
    const method = body === undefined ? 'GET' : 'POST';
    const headers = { origin: app.url, 'sec-fetch-site': 'same-origin', 'x-sim-csrf': app.csrf };
    const portal = await send(app.url, { target, method, headers, body });
    assert.equal(portal.status, 403);
    assert.equal(portal.json.error.code, 'AdminOriginRequired');
    const foreign = await send(app.adminOrigin, { target, method, headers, body });
    assert.equal(foreign.status, 403);
    assert.equal(foreign.json.error.code, 'CrossOriginAdminRequest');
    if (method === 'GET') return;
    for (const token of [{}, { 'x-sim-csrf': app.portalToken }]) {
      const response = await send(app.adminOrigin, { target, method, headers: token, body });
      assert.equal(response.status, 403);
      assert.equal(response.json.error.code, 'Forbidden');
    }
    for (const extra of [{ script: 'untrusted' }, { args: ['untrusted'] }])
      await request(target, { ...body, ...extra }, 400);
    await request(target + '?args=untrusted', body, 400);
  };
  await refused(base);
  await refused(start, {});
  assert.deepEqual(await request(base), { scenes: [{ ...metadata, run: null }] });
  const { runId } = (await request(start, {})).scene.run;
  await refused(stop, { runId });
  await request(stop, {}, 400);
  const { run } = (await request(base)).scenes[0];
  assert.equal(run.runId, runId);
  assert.equal(run.status, 'running');
  await request(stop, { runId });
});

test('scene progress survives a stop and a delayed stop cannot cancel a later run', async (t) => {
  const { request } = await fixture(t);
  const { scene } = await request(start, {});
  const { runId, startedAt } = scene.run;
  assert.ok(runId);
  assert.equal(startedAt, new Date(startedAt).toISOString());
  assert.deepEqual(scene, {
    ...metadata,
    run: { runId, startedAt, finishedAt: null, status: 'running', completed: 0, total: 0, message: '' },
  });
  const progress = { ...scene.run, completed: 1, total: 2, message: 'At the bridge' };
  assert.deepEqual(await request(base), { scenes: [{ ...metadata, run: progress }] });
  assert.equal((await request(start, {}, 409)).error.code, 'SceneRunning');
  assert.deepEqual(await request(stop, { runId }), {
    scene: { ...metadata, run: { ...progress, status: 'stopping' } },
  });
  const stopped = (await request(base)).scenes[0].run;
  assert.deepEqual(stopped, {
    ...progress,
    status: 'stopped',
    finishedAt: new Date(stopped.finishedAt).toISOString(),
  });
  // A different client finished the first run after the page last saw an idle scene.
  assert.equal((await request(start, { expectedRunId: null }, 409)).error.code, 'SceneRunChanged');
  await request(start, { expectedRunId: { id: runId } }, 400);
  const next = (await request(start, { expectedRunId: runId })).scene.run;
  assert.notEqual(next.runId, runId);
  assert.equal((await request(stop, { runId }, 409)).error.code, 'SceneRunNotActive');
  const current = (await request(base)).scenes[0].run;
  assert.equal(current.runId, next.runId);
  assert.equal(current.status, 'running');
  await request(stop, { runId: next.runId });
});
