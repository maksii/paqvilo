// @test-kind contract: a startup profile sets `providers` over those of its site (mirage/docs/data-packs.md)
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadCatalogue, resolveMirageConfig } from '../lense/config.mjs';
import { createSimulator, preflight } from '../mirage/api.mjs';
import { runtimeIdentity, runtimeOptions, withProfileProviders } from '../mirage/lib/config-keys.mjs';
import { createServiceBusEmulatorBus } from '../mirage/lib/message-bus.mjs';
import { sharedStartupSettings } from '../mirage/lib/shared-organization.mjs';
import { parts, restClients } from '../mirage/test/support/azure-endpoints.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../mirage/testing/owned-fixture.mjs';

const queue = (name) => ({ kind: 'local-queue', queues: { [name]: {} } });
const worker = {
  name: 'worker',
  command: [process.execPath, 'service.mjs'],
  port: 0,
  env: { STORAGE: '${storageConnectionString}', BUS: '${serviceBusConnectionString}' },
};
const service = `
import fs from 'node:fs';
import http from 'node:http';
const { STORAGE, BUS, PORT } = process.env;
fs.writeFileSync('service.json', JSON.stringify([STORAGE, BUS].map((text) => text.split('=')[0])));
http.createServer((request, response) => response.end('ok')).listen(Number(PORT), '127.0.0.1');
`;

/** A catalogue with the site `contoso`; `start(profile, options)` starts its runtime. */
async function workspace(t, mirage, defaults) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'profile-providers-'));
  const owned = ownedFixture(t);
  owned.remove(() => removeFixtureDirectory(root));
  await fs.mkdir(path.join(root, 'portal/web-pages/home'), { recursive: true });
  await fs.writeFile(path.join(root, 'portal/website.yml'), 'adx_websiteid: site\nadx_name: Contoso\n');
  await fs.writeFile(
    path.join(root, 'portal/web-pages/home/Home.webpage.yml'),
    'adx_isroot: true\nadx_name: Home\nadx_partialurl: /\nadx_webpageid: 44444444-4444-4444-8444-444444444444\n',
  );
  await fs.writeFile(path.join(root, 'service.mjs'), service);
  const config = path.join(root, 'paqvilo.config.yml');
  const environments = { local: 'http://127.0.0.1:8787' };
  const sites = { contoso: { source: 'portal', defaultEnv: 'local', environments, mirage } };
  await fs.writeFile(config, JSON.stringify({ sites, ...(defaults && { defaults: { mirage: defaults } }) }));
  // Its project folder is the workspace: the folder a test runs from (a checkout, with the developer's .env) is not read.
  const start = async (profile, options = {}) => {
    const simulator = await createSimulator({
      config,
      site: 'contoso',
      profile,
      watch: false,
      projectRoot: root,
      ...options,
    });
    owned.add(() => simulator.close());
    return simulator;
  };
  return { root, config, start };
}
const status = async ({ url }) => (await (await fetch(`${url}/_sim/api/status`)).json()).providers.azureEndpoints;

/** The options of a start with `profile`. */
async function optionsOf(t, mirage, profile, defaults) {
  const { config } = await workspace(t, mirage, defaults);
  const catalogue = loadCatalogue({ config }, {});
  const settings = resolveMirageConfig(catalogue.sites.contoso.mirage, {
    configDir: catalogue.configDir,
    sourceRoot: catalogue.sourceRoot,
  });
  return runtimeOptions({ catalogue: settings, args: { profile } });
}

test('only the profile that asks for the Azure endpoints starts them, for its companion too', async (t) => {
  const { root, start } = await workspace(t, {
    profiles: { pages: {}, functions: { providers: { azureEndpoints: true }, companionServices: [worker] } },
  });
  const functions = await start('functions');
  const { listening, storage, serviceBus } = await status(functions);
  assert.equal(listening, true);
  assert.ok(storage.blob && storage.queue && storage.table && serviceBus.endpoint);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'service.json'), 'utf8')), [
    'DefaultEndpointsProtocol',
    'Endpoint',
  ]);
  await functions.close();
  assert.equal(await status(await start('pages')), null);
});

test('embedded starts isolate site and profile Azure ports while explicit API ports still bind', async (t) => {
  const dev = await (await workspace(t, {})).start();
  const port = Number(new URL(dev.url).port);
  const storage = { blobPort: port, queuePort: port, tablePort: port };
  const serviceBus = { port };
  const { start } = await workspace(t, {
    providers: { azureEndpoints: { storage, key: 'development' } },
    profiles: { team: { providers: { azureEndpoints: { serviceBus } } } },
  });
  const azure = await status(await start('team'));
  assert.equal(azure.listening, true);
  assert.equal(azure.key, 'development');
  assert.ok(azure.storage.blob && azure.storage.queue && azure.storage.table && azure.serviceBus.endpoint);
  await assert.rejects(start('team', { providers: { azureEndpoints: { storage } } }), /port .*in use/);
});

test('a profile switches endpoints of its site off, all of them or one part', async (t) => {
  const { start } = await workspace(t, {
    providers: { azureEndpoints: { key: 'development' } },
    profiles: {
      site: {},
      none: { providers: { azureEndpoints: false } },
      storage: { providers: { azureEndpoints: { serviceBus: false } } },
    },
  });
  const seen = {};
  for (const profile of ['site', 'none', 'storage']) {
    const simulator = await start(profile);
    const azure = await status(simulator);
    seen[profile] = azure && [azure.key, Boolean(azure.storage), Boolean(azure.serviceBus)];
    await simulator.close();
  }
  assert.deepEqual(seen, { site: ['development', true, true], none: null, storage: ['development', true, false] });
});

test('a profile that switches the Azure endpoints on keeps what its site configures for them', async (t) => {
  const site = {
    key: 'development',
    storage: { account: 'contosofiles', provider: 'files', blobPort: 10100 },
    serviceBus: false,
  };
  const open = {
    key: 'generated',
    storage: { provider: 'local', blobPort: 0, queuePort: 0, tablePort: 0 },
    serviceBus: { port: 0 },
  };
  const own = { key: 'development', storage: { ...site.storage, queuePort: 0, tablePort: 0 }, serviceBus: null };
  const queuePort = { ...own, storage: { ...own.storage, queuePort: 10101 } };
  // The setting of the site, that of the profile, the result. A list is a profile and the one that extends it.
  const cases = [
    [site, true, own],
    [site, { storage: true }, own],
    [site, { storage: { queuePort: 10101 } }, queuePort],
    [site, { serviceBus: true }, { ...own, serviceBus: { port: 0 } }],
    [site, { storage: false }, { ...own, storage: null }],
    [site, false, null],
    [{ serviceBus: { port: 10102 } }, { serviceBus: true }, { ...open, serviceBus: { port: 10102 } }],
    [true, { key: 'development', serviceBus: false }, { ...open, key: 'development', serviceBus: null }],
    [true, { storage: { account: 'team' } }, { ...open, storage: { account: 'team', ...open.storage } }],
    [false, true, open],
    [undefined, true, open],
    [site, [{ storage: { queuePort: 10101 } }, true], queuePort],
    [site, [false, true], own],
    [site, [{ serviceBus: true }, false], null],
  ];
  for (const [configured, profile, expected] of cases) {
    const [parent, child] = [profile].flat().map((azureEndpoints) => ({ providers: { azureEndpoints } }));
    const mirage = {
      providers: { storage: { files: { kind: 'local-disk' } }, azureEndpoints: configured },
      profiles: { parent, team: child ? { extends: 'parent', ...child } : parent },
    };
    const options = await optionsOf(t, mirage, 'team');
    const about = JSON.stringify([configured, profile]);
    assert.deepEqual(options.providers.azureEndpoints, expected, about);
    assert.deepEqual(withProfileProviders(options).providers, options.providers, `applied again: ${about}`);
  }
});

test('providers merge by name over the site, and a profile over the one it extends', async (t) => {
  const { providers } = await optionsOf(
    t,
    {
      providers: {
        storage: { files: { kind: 'local-disk', root: 'files' }, notes: { kind: 'local-disk', root: 'notes' } },
        routes: { annotations: 'notes', dataverseFiles: 'files' },
        messaging: { local: queue('orders'), bus: queue('bus-orders'), endpoints: { one: 'local/orders' } },
        outbox: { retention: 5 },
      },
      profiles: {
        base: {
          providers: {
            storage: { notes: { kind: 'local-disk', root: 'other' } },
            messaging: { endpoints: { two: 'bus/bus-orders' } },
            azureEndpoints: { key: 'development', storage: false },
          },
        },
        functions: {
          extends: 'base',
          providers: {
            // `files` is declared by the site alone.
            routes: { annotations: 'files' },
            messaging: { local: queue('invoices'), endpoints: { one: 'local/invoices' } },
            azureEndpoints: { storage: { provider: 'files' } },
          },
        },
      },
    },
    'functions',
  );
  assert.deepEqual([providers.storage.files.root, providers.storage.notes.root], ['files', 'other']);
  assert.deepEqual([providers.routes.annotations, providers.routes.dataverseFiles], ['files', 'files']);
  assert.deepEqual(
    Object.keys(providers.messaging.local.queues),
    ['invoices'],
    'an entry replaces the one of its name',
  );
  assert.deepEqual(Object.keys(providers.messaging.bus.queues), ['bus-orders']);
  assert.deepEqual(providers.messaging.endpoints, { one: 'local/invoices', two: 'bus/bus-orders' });
  assert.equal(providers.outbox.retention, 5);
  assert.equal(providers.azureEndpoints.key, 'development');
  assert.equal(providers.azureEndpoints.storage.provider, 'files');
  assert.ok(providers.azureEndpoints.serviceBus);
});

test('reading the catalogue refuses invalid providers of any profile by name', async (t) => {
  const refused = async (providers, message) => {
    const { config } = await workspace(t, { profiles: { pages: {}, team: { providers } } });
    assert.throws(() => loadCatalogue({ config }, {}), message);
  };
  const at = String.raw`sites\.contoso\.mirage\.profiles\.team\.providers`;
  await refused({ storages: {} }, new RegExp(`${at}\\.storages`));
  await refused(true, new RegExp(`${at} must be a mapping`));
  await refused(
    { azureEndpoints: { serviceBus: { port: -1 } } },
    new RegExp(`${at}\\.azureEndpoints\\.serviceBus\\.port`),
  );
  await refused(
    { routes: { annotations: 'files' } },
    new RegExp(`${at}\\.routes\\.annotations names unknown storage id`),
  );
  // Declared in defaults.mirage, used by the profile of the site.
  const { config } = await workspace(
    t,
    { profiles: { team: { providers: { routes: { annotations: 'files' } } } } },
    { providers: { storage: { files: { kind: 'local-disk' } } } },
  );
  loadCatalogue({ config }, {});
});

test('the endpoints of a profile decide whether a running runtime is reused', async (t) => {
  const mirage = (serviceBus) => ({
    profiles: { pages: {}, functions: { providers: { azureEndpoints: { serviceBus } } } },
  });
  const identity = async (profile, serviceBus) => runtimeIdentity(await optionsOf(t, mirage(serviceBus), profile));
  assert.deepEqual(await identity('functions', true), await identity('functions', true));
  assert.notDeepEqual((await identity('functions', true)).providers, (await identity('pages', true)).providers);
  assert.notDeepEqual(await identity('functions', true), await identity('functions', false));
});

test('a resolved startupProfile applies its providers, and providers passed beside a profile win', async (t) => {
  const { root, config, start } = await workspace(t, {
    profiles: { functions: { providers: { azureEndpoints: true } } },
  });
  const direct = { sourceDir: path.join(root, 'portal'), port: 0, watch: false, projectRoot: root };
  const body = { name: 'functions', providers: { azureEndpoints: { storage: false } } };
  const simulator = await createSimulator({ ...direct, startupProfile: body });
  ownedFixture(t).add(() => simulator.close());
  const azure = await status(simulator);
  assert.equal(azure.storage, null);
  assert.ok(azure.serviceBus.endpoint);
  await fs.mkdir(path.join(root, 'second'));
  await fs.writeFile(path.join(root, 'second/website.yml'), 'adx_websiteid: second\nadx_name: Second\n');
  const group = (providers) =>
    createSimulator({
      ...direct,
      additionalPortals: [{ sourceDir: path.join(root, 'second'), startupProfile: { name: 'functions', providers } }],
    });
  const shared = await group({ azureEndpoints: true });
  ownedFixture(t).add(() => shared.close());
  assert.equal((await status(shared)).listening, true, 'a sibling site opens the endpoints of the organization');
  await assert.rejects(group({ storages: {} }), /additionalPortals\[0\]\.startupProfile\.providers key 'storages'/);
  assert.equal(await status(await start('functions', { providers: { azureEndpoints: false } })), null);
  await assert.rejects(
    createSimulator({ ...direct, startupProfile: { name: 'a', providers: { storages: {} } } }),
    /Unknown startupProfile\.providers key 'storages'/,
  );
  await assert.rejects(
    preflight({ config, site: 'contoso', startupProfile: { name: 'a', providers: { routes: { annotations: 'x' } } } }),
    /startupProfile\.providers\.routes\.annotations names unknown storage id 'x'/,
  );
});

test('the profiles of a shared organization set one group of providers and refuse a conflict', () => {
  const site = (providers) => ({ startupProfile: { providers } });
  const shared = (...profiles) => {
    const [primary, ...siblings] = profiles.map(site);
    return sharedStartupSettings({ ...primary, providers: { outbox: { retention: 5 } } }, siblings).providers;
  };
  const files = { files: { kind: 'local-disk' } };
  assert.deepEqual(shared(undefined, { azureEndpoints: true }, { azureEndpoints: true, storage: files }), {
    outbox: { retention: 5 },
    azureEndpoints: true,
    storage: files,
  });
  const closed = { azureEndpoints: { serviceBus: false } };
  for (const profiles of [
    [{ azureEndpoints: true }, closed],
    [closed, { azureEndpoints: true }],
  ])
    assert.deepEqual(
      shared(...profiles).azureEndpoints,
      closed.azureEndpoints,
      'the order of the sites does not matter',
    );
  assert.equal(shared(undefined, undefined), undefined);
  assert.throws(
    () => shared({ azureEndpoints: true }, { azureEndpoints: false }),
    /Conflicting shared startup profile setting providers\.azureEndpoints\./,
  );
});

test('a start with another profile keeps the data of the endpoints, and a reset clears it with the endpoints off', async (t) => {
  const { root, start } = await workspace(t, {
    profiles: {
      pages: {},
      functions: { providers: { azureEndpoints: true, messaging: { local: queue('orders') } } },
    },
  });
  const stateFile = path.join(root, 'state/state.json');
  const restart = async (profile, use) => {
    const simulator = await start(profile, { stateFile });
    try {
      return await use(simulator);
    } finally {
      await simulator.close();
    }
  };
  const blob = { headers: { 'x-ms-blob-type': 'BlockBlob', 'content-type': 'text/plain' }, body: 'kept' };
  const clients = (simulator) => restClients(simulator.azureEndpoints.connectionStrings().storage);
  const onBus = async (simulator, use) => {
    const { serviceBus } = simulator.azureEndpoints.connectionStrings();
    const bus = createServiceBusEmulatorBus({
      settings: { connectionString: 'env:CONTOSO_BUS', amqpPort: Number(new URL(parts(serviceBus).Endpoint).port) },
      env: { CONTOSO_BUS: serviceBus },
    });
    try {
      return await use(bus);
    } finally {
      await bus.close();
    }
  };
  const keyOf = (simulator) => parts(simulator.azureEndpoints.connectionStrings().storage).AccountKey;
  const read = async (simulator) => {
    const { status: code, text } = await clients(simulator).blob('GET', '/orders/a.txt');
    const messages = await clients(simulator).queue('GET', '/orders/messages?peekonly=true');
    return [code === 200 && text, /<MessageText>(.*?)</.exec(messages.text)?.[1] ?? false];
  };
  const key = await restart('functions', async (simulator) => {
    const rest = clients(simulator);
    await rest.blob('PUT', '/orders?restype=container');
    await rest.blob('PUT', '/orders/a.txt', blob);
    await rest.queue('PUT', '/orders');
    await rest.queue('POST', '/orders/messages', {
      body: '<QueueMessage><MessageText>kept</MessageText></QueueMessage>',
    });
    assert.deepEqual(await read(simulator), ['kept', 'kept']);
    await onBus(simulator, (bus) => bus.send('orders', { text: 'kept' }));
    return keyOf(simulator);
  });
  await restart('pages', async (simulator) => assert.equal(await status(simulator), null));
  await restart('functions', async (simulator) => {
    assert.deepEqual(await read(simulator), ['kept', 'kept']);
    assert.equal(keyOf(simulator), key);
    const [message] = await onBus(simulator, (bus) => bus.receive('orders', { waitMs: 5000 }));
    assert.deepEqual(message?.body, { text: 'kept' });
  });
  await restart('pages', async ({ url, csrf }) => {
    const reset = await fetch(`${url}/_sim/api/reset`, { method: 'POST', headers: { 'x-sim-csrf': csrf } });
    assert.equal(reset.status, 200);
  });
  await restart('functions', async (simulator) => {
    assert.deepEqual(await read(simulator), [false, false]);
    await clients(simulator).blob('PUT', '/orders?restype=container');
    assert.deepEqual(await read(simulator), [false, false], 'a new container starts empty');
  });
});
