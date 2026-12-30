// @test-kind contract: startup, requests, scenes and shutdown use the initiating runtime's pack operators.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createSimulator } from '../api.mjs';
import { createPackRegistries, expressionOperator, runWithPackRegistries } from '../lib/extensions.mjs';
import { ownedClose } from '../testing/owned-fixture.mjs';
import { sourceFixture } from './fixtures/source-site.mjs';
import { makeFixtureDirectory, send, startDryRunSimulator, writeFixtureFiles } from './support/origin-requests.mjs';
import { ITEM_ENTITY } from './support/simulation-pack-fixture.mjs';

function pack(id, run, siteId) {
  return {
    id,
    name: id,
    description: 'Invented scene operators',
    matches: ({ portal }) => !siteId || portal.website.id === siteId,
    expressionOperators: { sceneScope: () => id },
    scenes: { walk: { run } },
  };
}

async function standalone(t, options) {
  const root = await makeFixtureDirectory(t, 'scene-scope-');
  await writeFixtureFiles(path.join(root, 'solution'), { 'Entities/x_item/Entity.xml': ITEM_ENTITY });
  return startDryRunSimulator(t, root, {
    runtime: { kind: 'dataverse-api' },
    dataverse: { tls: false, tds: { enabled: false } },
    ...options,
  });
}

const site = (t, id) =>
  sourceFixture(t, {
    prefix: 'scene-scope-',
    subdirectory: 'portal',
    files: { 'website.yml': 'adx_websiteid: ' + id + '\nadx_name: Invented' },
  });

async function portal(t, options = {}) {
  const { root, sourceDir } = await site(t, '11000000-0000-4000-8000-000000000004');
  return ownedClose(
    t,
    await createSimulator({ sourceDir, stateFile: path.join(root, 'state.json'), port: 0, watch: false, ...options }),
  );
}

const rule = { id: 'stale', entity: 'contact', operations: ['create'], set: { nickname: { op: 'sceneScope' } } };

test('concurrent and failed starts, preset switches and reloads preserve pack and caller scopes', async (t) => {
  const read = () => expressionOperator('sceneScope')?.();
  const observed = new Map();
  const observe = (id) => ({
    ...pack(id, () => {}),
    presets: () => {
      observed.set(id, read());
      return {
        example: {
          name: 'Example',
          description: 'Invented test data',
          createOwned: () => {
            observed.set('factory', read());
            return { tables: { contact: [] } };
          },
        },
      };
    },
  });
  const caller = createPackRegistries([pack('caller', () => {})]);
  await runWithPackRegistries(caller, async () => {
    const invalid = { packs: [], initial: { plugins: [rule] } };
    const unsupported = /Unsupported plugin expression sceneScope/;
    const [app] = await Promise.all([
      portal(t, { packs: [observe('portal')] }),
      standalone(t, { packs: [observe('standalone')] }),
      assert.rejects(portal(t, invalid), unsupported),
      assert.rejects(standalone(t, invalid), unsupported),
    ]);
    assert.equal(read(), 'caller');
    assert.equal(observed.get('portal'), 'portal');
    assert.equal(observed.get('standalone'), 'standalone');
    observed.clear();
    await app.applyPreset('example');
    const factory = observed.get('factory');
    observed.clear();
    await app.reload();
    assert.deepEqual([factory, observed.get('portal'), read()], ['portal', 'portal', 'caller']);
  });
});

test('a portal without packs rejects operators from a previously closed host', async (t) => {
  const previous = await standalone(t, { packs: [pack('previous', () => {})] });
  await previous.close();
  const app = await portal(t);
  const response = await send(app.adminOrigin, {
    method: 'POST',
    target: '/_sim/api/plugins',
    headers: { 'x-sim-csrf': app.csrf },
    body: rule,
  });
  assert.equal(response.status, 400);
  assert.match(response.text, /Unsupported plugin expression sceneScope/);
  assert.deepEqual(app.store.state.plugins, []);
});

async function portalGroup(t, run, includeUnmatched = false) {
  const first = '11000000-0000-4000-8000-000000000001';
  const second = '11000000-0000-4000-8000-000000000002';
  const { root, sourceDir } = await site(t, first);
  const portals = [{ sourceDir: (await site(t, second)).sourceDir }];
  if (includeUnmatched) portals.push({ sourceDir: (await site(t, '11000000-0000-4000-8000-000000000003')).sourceDir });
  const scope = {
    id: 'which-pack',
    pattern: /^\/__sim\/which-pack$/,
    methods: ['GET'],
    async handle({ res }) {
      await nextTurn();
      res.end(app.store.evaluate({ op: 'sceneScope', args: [] }, {}));
    },
  };
  const app = ownedClose(
    t,
    await createSimulator({
      sourceDir,
      stateFile: path.join(root, 'state.json'),
      port: 0,
      watch: false,
      packs: [pack('owner', run, first), pack('member', run, second)].map((entry) => ({
        ...entry,
        endpoints: [scope],
      })),
      additionalPortals: portals,
    }),
  );
  return app;
}

test('concurrent portal requests use only the matching pack of each listener', async (t) => {
  const app = await portalGroup(t, () => {}, true);
  const [member, unmatched] = app.additionalPortals;
  const read = async (site) => {
    const response = await fetch(site.url + '/__sim/which-pack');
    return [response.status, await response.text()];
  };
  assert.deepEqual(unmatched.scenes.list().scenes, []);
  assert.equal((await read(unmatched))[0], 404);
  assert.deepEqual(await Promise.all([read(app), read(member)]), [
    [200, 'owner'],
    [200, 'member'],
  ]);
});

test('closing a shared portal group immediately refuses new scenes and presets across listeners', async (t) => {
  const app = await portalGroup(t, () => {});
  const [member] = app.additionalPortals;
  const accepted = member.applyPreset('strict-permissions');
  const closing = member.close();
  assert.equal(app.close(), closing);
  const refused = [app, member].map(async (site) => {
    assert.throws(() => site.scenes.start('walk'), { code: 'ScenesClosed' });
    await assert.rejects(site.applyPreset('open-sandbox'), { code: 'HostEnded' });
  });
  await Promise.all([accepted, closing, ...refused]);
  assert.equal(app.store.state.settings.permissionMode, 'enforce');
});

for (const target of ['standalone', 'member']) {
  test(target + ' scene callbacks keep their pack through reload, stop, restart and shutdown', async (t) => {
    const observed = [];
    const run = async ({ progress, signal }) => {
      const read = () => app.store.evaluate({ op: 'sceneScope', args: [] }, {});
      await Promise.resolve();
      progress(1, 2, read());
      await new Promise((resolve) =>
        signal.addEventListener(
          'abort',
          () => {
            observed.push(read());
            resolve();
          },
          { once: true },
        ),
      );
    };
    if (target === 'standalone') await standalone(t, { packs: [pack('other', () => {})] });
    const app =
      target === 'standalone'
        ? await standalone(t, { packs: [pack(target, run)] })
        : (await portalGroup(t, run)).additionalPortals[0];
    const status = () => app.scenes.list().scenes[0].run;
    const first = app.scenes.start('walk').scene.run;
    await nextTurn();
    assert.equal(status().message, target);
    await app.reload();
    app.scenes.stop('walk', first.runId);
    await nextTurn();
    assert.equal(status().status, 'stopped');
    assert.deepEqual(observed, [target]);
    const response = await send(app.adminOrigin, {
      method: 'POST',
      target: '/_sim/api/scenes/walk/start',
      headers: { 'x-sim-csrf': app.csrf },
      body: { expectedRunId: first.runId },
    });
    assert.equal(response.status, 200);
    await nextTurn();
    assert.equal(status().message, target);
    await app.close();
    assert.equal(status().status, 'stopped');
    assert.deepEqual(observed, [target, target]);
  });
}

for (const host of ['standalone', 'portal']) {
  test(host + ' shutdown can be requested again by a scene abort listener without closing twice', async (t) => {
    let nested;
    const run = ({ signal }) =>
      new Promise((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            nested = app.close();
            resolve();
          },
          { once: true },
        );
      });
    const app =
      host === 'standalone' ? await standalone(t, { packs: [pack('closing', run)] }) : await portalGroup(t, run);
    const release = t.mock.method(app.store, 'closeRecordStorage');
    app.scenes.start('walk');
    await nextTurn();
    const original = app.close();
    await Promise.all([original, nested]);
    assert.equal(release.mock.callCount(), 1);
    assert.equal(nested, original);
    assert.equal(app.scenes.list().scenes[0].run.status, 'stopped');
  });
}
