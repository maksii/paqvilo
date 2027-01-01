// @test-kind contract: portal and standalone runtimes close the providers and resources they compose, including after startup failure.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { createPackRegistries, expressionOperator, runWithPackRegistries } from '../lib/extensions.mjs';
import { ownedClose, ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

// A pack whose storage provider owns a resource; each close is recorded (or fails, when failClose is set).
function storagePack(calls, { failClose = false } = {}) {
  return {
    id: 'fx-pack',
    name: 'Invented',
    description: 'Invented startup cleanup pack',
    matches: () => true,
    presets: () => ({}),
    storageProviders: {
      blob: ({ id, own }) => {
        own({
          close: () => {
            calls.push('owned resource closed');
          },
        });
        return {
          descriptor: { id, kind: 'pack:fx-pack/blob', level: 'contract', operations: [] },
          put: async () => ({}),
          get: async () => null,
          delete: async () => {},
          list: async () => [],
          close: () => {
            calls.push('provider closed');
            if (failClose) throw new Error('Invented provider close failed.');
          },
        };
      },
    },
  };
}

// The message of an error and of every error an aggregate error holds.
const messagesOf = (error) => [error.message, ...(error.errors ?? []).flatMap(messagesOf)];

// A runtime over a website with one home page, whose startup selects a preset that does not exist (fails after composition).
async function failingStartup(t, options) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'host-startup-cleanup-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'website.yml'), 'adx_websiteid: site\nadx_name: Invented');
  await fs.writeFile(
    path.join(dir, 'Home.webpage.yml'),
    'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
  );
  return createSimulator({
    sourceDir: dir,
    port: 0,
    watch: false,
    providers: { storage: { s1: { kind: 'pack:fx-pack/blob' } }, routes: { annotations: 's1' } },
    preset: 'no-such-preset',
    presetConfiguration: 'apply',
    ...options,
  });
}

test('a startup that fails after host composition closes the composed providers and owned resources', async (t) => {
  const calls = [];
  await assert.rejects(failingStartup(t, { packs: [storagePack(calls)] }), {
    message: `Preset 'no-such-preset' not found. Available presets: empty-local, open-sandbox, strict-permissions, contact-demo.`,
  });
  assert.deepEqual(
    calls.toSorted((a, b) => a.localeCompare(b)),
    ['owned resource closed', 'provider closed'],
  );
});

test('a failure while closing after a failed startup keeps the startup error and lists the close failure', async (t) => {
  const calls = [];
  const failure = await failingStartup(t, { packs: [storagePack(calls, { failClose: true })] }).catch((error) => error);
  assert.equal(
    failure.message,
    `Preset 'no-such-preset' not found. Available presets: empty-local, open-sandbox, strict-permissions, contact-demo.`,
  );
  // The host reports its failed close steps as an aggregate; the provider's own message is in it.
  assert.ok(failure.cleanupErrors.length > 0);
  assert.ok(failure.cleanupErrors.flatMap(messagesOf).includes('Invented provider close failed.'));
  assert.ok(calls.includes('owned resource closed'));
});

// The storage pack with every operation declared, so the startup reads the provider's listing.
function listingStoragePack(calls) {
  const pack = storagePack(calls);
  const blob = pack.storageProviders.blob;
  pack.storageProviders.blob = (context) => {
    const provider = blob(context);
    return {
      ...provider,
      descriptor: { ...provider.descriptor, operations: ['put', 'get', 'delete', 'list'] },
      list: async () => ({ items: [] }),
    };
  };
  return pack;
}

async function standaloneOptions(t, pack) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'host-standalone-cleanup-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'Other'));
  await fs.writeFile(
    path.join(root, 'Other', 'Solution.xml'),
    '<ImportExportXml><SolutionManifest><UniqueName>Invented</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  );
  return {
    projectRoot: root,
    solutionRoots: [root],
    runtime: { kind: 'dataverse-api' },
    simulation: { level: 'dry-run' },
    dataverse: { enabled: true, tls: false, tds: { enabled: false } },
    port: 0,
    watch: false,
    providers: { storage: { s1: { kind: 'pack:fx-pack/blob' } }, routes: { annotations: 's1' } },
    packs: [pack],
  };
}

test('invalid Code Apps settings do not strand a standalone provider before state restore', async (t) => {
  const calls = [];
  const pack = listingStoragePack(calls);
  const blob = pack.storageProviders.blob;
  pack.storageProviders.blob = (context) => {
    calls.push('created');
    return blob(context);
  };
  const options = await standaloneOptions(t, pack);
  await assert.rejects(createSimulator({ ...options, codeApps: {} }), /codeApps must be an array/);
  assert.deepEqual(calls, [], 'settings are checked before opening providers');
  const sim = await createSimulator(options);
  ownedFixture(t).add(() => sim.close());
  await sim.close();
  assert.deepEqual(calls, ['created', 'provider closed', 'owned resource closed']);
});

test('concurrent standalone closes share one attempt and a retry closes only the failed resource', async (t) => {
  const calls = [];
  const pack = listingStoragePack(calls);
  const blob = pack.storageProviders.blob;
  pack.storageProviders.blob = (context) => {
    const provider = blob(context);
    let first = true;
    return {
      ...provider,
      close() {
        provider.close();
        if (first) {
          first = false;
          throw new Error('Invented transient close failure');
        }
      },
    };
  };
  const sim = await createSimulator(await standaloneOptions(t, pack));
  ownedFixture(t).add(() => sim.close());
  const first = sim.close();
  assert.equal(sim.close(), first);
  await assert.rejects(first, (error) => messagesOf(error).includes('Invented transient close failure'));
  assert.deepEqual(calls, ['provider closed', 'owned resource closed']);
  await Promise.all([sim.close(), sim.close()]);
  await sim.close();
  assert.deepEqual(calls, ['provider closed', 'owned resource closed', 'provider closed']);
});

test('a startup that fails after the listener opens closes the listener and the composed providers', async (t) => {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'host-startup-cleanup-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'website.yml'), 'adx_websiteid: site\nadx_name: Invented');
  await fs.writeFile(
    path.join(dir, 'Home.webpage.yml'),
    'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
  );
  const calls = [];
  let listener = null;
  // The source watcher starts after the listener is open; its factory is the sourceWatcher test seam, which receives
  // the bound HTTP server in its context and records it.
  await assert.rejects(
    createSimulator({
      sourceDir: dir,
      port: 0,
      providers: { storage: { s1: { kind: 'pack:fx-pack/blob' } }, routes: { annotations: 's1' } },
      packs: [listingStoragePack(calls)],
      sourceWatcher: (roots, options, context) => {
        listener = context?.server;
        throw new Error('Invented watcher failed.');
      },
    }),
    { message: 'Invented watcher failed.' },
  );
  assert.ok(calls.includes('provider closed'));
  assert.equal(listener?.listening, false);
});

// A started runtime over a website with one home page, closed and cleaned up when the test ends.
async function startHomeSimulator(t, options = {}) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'host-startup-cleanup-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'website.yml'), 'adx_websiteid: site\nadx_name: Invented');
  await fs.writeFile(
    path.join(dir, 'Home.webpage.yml'),
    'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
  );
  const sim = await createSimulator({ sourceDir: dir, port: 0, watch: false, ...options });
  ownedFixture(t).add(() => sim.close());
  return sim;
}

for (const host of ['portal', 'standalone', 'failed portal startup']) {
  test(host + ' runs provider checks and cleanup in their own pack scope', async (t) => {
    const caller = createPackRegistries([{ id: 'caller', expressionOperators: { cleanupScope: () => 'caller' } }]);
    const pack = listingStoragePack([]);
    pack.expressionOperators = { cleanupScope: () => 'host' };
    const seen = [],
      checks = [];
    let refuseSettle = false;
    const close = () => {
      seen.push(expressionOperator('cleanupScope')());
    };
    const blob = pack.storageProviders.blob;
    pack.storageProviders.blob = (context) => {
      context.own({ close });
      return {
        ...blob(context),
        preflight() {
          checks.push(['preflight', expressionOperator('cleanupScope')()]);
          return { ready: true };
        },
        async settle() {
          await Promise.resolve();
          checks.push(['settle', expressionOperator('cleanupScope')()]);
          if (refuseSettle) throw new Error('Invented settle refusal');
        },
        close,
      };
    };
    await runWithPackRegistries(caller, async () => {
      if (host === 'failed portal startup') {
        await assert.rejects(failingStartup(t, { packs: [pack] }), /no-such-preset/);
      } else {
        const sim =
          host === 'portal'
            ? await startHomeSimulator(t, {
                providers: { storage: { s1: { kind: 'pack:fx-pack/blob' } }, routes: { annotations: 's1' } },
                packs: [pack],
              })
            : ownedClose(t, await createSimulator(await standaloneOptions(t, pack)));
        await assert.rejects(sim.preflight({ typo: true }), /typo/);
        await sim.preflight();
        refuseSettle = true;
        await assert.rejects(sim.settle(), { code: 'PROVIDER_SETTLE_FAILED', message: /Invented settle refusal/ });
        refuseSettle = false;
        await sim.settle();
        assert.equal(expressionOperator('cleanupScope')(), 'caller');
        await sim.close();
        assert.deepEqual(checks, [
          ['preflight', 'host'],
          ['settle', 'host'],
          ['settle', 'host'],
          ['settle', 'host'],
        ]);
      }
      assert.equal(expressionOperator('cleanupScope')(), 'caller');
    });
    assert.deepEqual(seen, ['host', 'host']);
  });
}

test('a listener error after start-up is recorded as a diagnostic and does not end the runtime', async (t) => {
  const sim = await startHomeSimulator(t);
  // An accept failure under file-descriptor exhaustion arrives as an error event on the started portal listener.
  sim.server.emit('error', Object.assign(new Error('Invented accept failure'), { code: 'EMFILE' }));
  const response = await fetch(`${sim.adminOrigin}/__sim/api/diagnostics`);
  assert.equal(response.status, 200);
  const { diagnostics } = await response.json();
  const found = diagnostics.find((item) => item.code === 'LISTENER_ERROR');
  assert.equal(found?.listener, 'portal');
  assert.equal(found?.message, 'Invented accept failure');
  // A persistent accept failure reports again on every loop turn; the repeat is not recorded again.
  sim.server.emit('error', Object.assign(new Error('Invented accept failure'), { code: 'EMFILE' }));
  const repeated = await (await fetch(`${sim.adminOrigin}/__sim/api/diagnostics`)).json();
  assert.equal(repeated.diagnostics.filter((item) => item.code === 'LISTENER_ERROR').length, 1);
  assert.equal(sim.server.listening, true);
});

test('an error on the administration or apps listener is recorded once and does not end the process', async (t) => {
  const sim = await startHomeSimulator(t);
  for (const listener of [sim.adminServer, sim.appsServer]) {
    listener.emit('error', Object.assign(new Error('Invented accept failure'), { code: 'EMFILE' }));
    listener.emit('error', Object.assign(new Error('Invented accept failure'), { code: 'EMFILE' }));
  }
  const { diagnostics } = await (await fetch(`${sim.adminOrigin}/__sim/api/diagnostics`)).json();
  const found = diagnostics.filter((item) => item.code === 'LISTENER_ERROR');
  assert.deepEqual(
    found.map((item) => item.listener),
    ['admin', 'apps'],
  );
  assert.ok(found.every((item) => item.message === 'Invented accept failure'));
  assert.equal(sim.adminServer.listening, true);
  assert.equal(sim.appsServer.listening, true);
});
