// @test-kind contract: Prism follows Mirage runtimes it discovers in watched folders across restarts on new ports (docs/design/prism.md#mirage-targets)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { lockHost } from '../lense/process-identity.mjs';
import { ConnectionStore } from '../prism/connections.mjs';
import { connectionService } from '../prism/connection-service.mjs';
import { SecretVault } from '../prism/token-broker.mjs';
import { prismPaths } from '../prism/state.mjs';
import { issueMirageSecret, registerMirageApplication } from '../prism/mirage-targets.mjs';

const TENANT = '0e1ee9bd-e8df-5175-83f1-85d3a33efc4d';

/** A stand-in Mirage administration listener: state summary with Dataverse coordinates and application secrets. */
async function fakeMirage(dataverseOrigin) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    calls.push(`${req.method} ${req.url}`);
    const send = (status, value) => (
      res.writeHead(status, { 'content-type': 'application/json' }),
      res.end(JSON.stringify(value))
    );
    if (req.url === '/_sim/api/state?summary=1')
      return send(200, {
        csrf: 'token',
        dataverse: { enabled: true, origin: dataverseOrigin, tenantId: TENANT, uniqueName: 'orgsim' },
      });
    if (req.headers['x-sim-csrf'] !== 'token') return send(403, { error: { message: 'csrf' } });
    if (req.method === 'POST' && req.url === '/_sim/api/dataverse/applications')
      return send(201, { appId: '33333333-3333-3333-3333-333333333333', secret: 'first-secret' });
    if (req.method === 'PATCH') return send(200, { secrets: [{ id: 'secret-1' }] });
    if (req.method === 'POST' && req.url.endsWith('/secrets'))
      return send(201, { id: 'secret-2', secret: 'second-secret' });
    send(404, { error: { message: 'not found' } });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    adminUrl: `http://127.0.0.1:${server.address().port}/_sim/`,
    calls,
    close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))),
  };
}

function fakeRefract() {
  const profiles = new Map();
  return {
    profiles,
    connections: {
      create: async (profile) => {
        const id = crypto.randomUUID();
        profiles.set(id, profile);
        return { id, ...profile };
      },
      update: async (id, profile) => (profiles.set(id, profile), profile),
      remove: async (id) => profiles.delete(id),
      test: async () => ({ userId: 'u', organizationId: 'o' }),
    },
  };
}

async function announce(folder, record) {
  const discovery = path.join(folder, '.paqvilo', 'simulator', `session-${process.pid}.json`);
  await fs.mkdir(path.dirname(discovery), { recursive: true });
  await fs.writeFile(
    discovery,
    JSON.stringify({ pid: process.pid, host: lockHost(), runtime: 'dataverse-api', discovery, ...record }),
  );
}

test('a Mirage connection follows its runtime to new ports and gets a fresh secret', async (t) => {
  const fixture = ownedFixture(t);
  const folder = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-prism-discovery-'));
  fixture.add(() => fs.rm(folder, { recursive: true, force: true }));
  const first = await fakeMirage('http://127.0.0.1:41001');
  fixture.add(first.close);
  const stateFile = path.join(folder, '.paqvilo', 'simulator', 'projects', 'x', 'organization', 'state.json');
  await announce(folder, { url: 'http://127.0.0.1:8787', adminUrl: first.adminUrl, stateFile });

  const paths = prismPaths({ state: path.join(folder, 'prism') });
  const store = new ConnectionStore(paths.connections);
  const vault = new SecretVault();
  const refract = fakeRefract();
  const service = connectionService({
    store,
    vault,
    client: refract,
    brokerOrigin: 'http://127.0.0.1:1',
    paths,
    directories: [folder],
  });
  fixture.add(() => service.stop());

  const [target] = await service.targets();
  assert.equal(target.dataverse.origin, 'http://127.0.0.1:41001');
  assert.equal(target.connectionId, null);
  const connected = await service.connectMirage({ adminUrl: target.adminUrl });
  assert.equal(service.view(connected).health.state, 'ready');
  assert.equal(vault.get(connected.id).secretId, 'secret-1', 'the registration secret is known, so stop can revoke it');
  assert.equal(
    (await service.connectMirage({ adminUrl: target.adminUrl })).id,
    connected.id,
    'connecting again reuses it',
  );
  assert.equal((await service.targets())[0].connectionId, connected.id);

  // The runtime restarts on new ports: same state file, new administration and Dataverse origins.
  const second = await fakeMirage('http://127.0.0.1:41002');
  fixture.add(second.close);
  await announce(folder, { url: 'http://127.0.0.1:8787', adminUrl: second.adminUrl, stateFile });
  await service.targets();
  const moved = await store.get(connected.id);
  assert.equal(moved.url, 'http://127.0.0.1:41002');
  assert.equal(moved.mirage.adminUrl, second.adminUrl);
  assert.equal(vault.get(connected.id).secret, 'second-secret');
  assert.equal(refract.profiles.get(moved.refract.connectionId).organizationUrl, 'http://127.0.0.1:41002');
  assert.equal((await store.list()).length, 1, 'no duplicate connection');

  // The runtime stops (its announcement and its listener go): the connection says so instead of claiming to be ready.
  await fs.rm(path.join(folder, '.paqvilo', 'simulator', `session-${process.pid}.json`));
  await service.targets();
  assert.equal(service.view(moved).health.state, 'ready', 'a runtime that still answers at its address is not offline');
  await second.close();
  await service.targets();
  assert.equal(service.view(moved).health.state, 'offline');
});

test('watched folders are kept, validated and include connected projects', async (t) => {
  const folder = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-prism-folders-'));
  ownedFixture(t).add(() => fs.rm(folder, { recursive: true, force: true }));
  const paths = prismPaths({ state: path.join(folder, 'prism') });
  const store = new ConnectionStore(paths.connections);
  const service = connectionService({
    store,
    vault: new SecretVault(),
    client: fakeRefract(),
    brokerOrigin: 'http://127.0.0.1:1',
    paths,
    directories: [],
  });
  assert.deepEqual(await service.addFolder(folder), [folder]);
  await assert.rejects(service.addFolder(path.join(folder, 'missing')), { code: 'invalid_folder' });
  assert.deepEqual(await service.removeFolder(folder), []);
  const project = path.join(folder, 'project');
  await store.create({
    name: 'Connected runtime',
    kind: 'mirage',
    url: 'http://127.0.0.1:41003',
    auth: { type: 'mirage-application', tenantId: TENANT, clientId: '33333333-3333-3333-3333-333333333333' },
    mirage: {
      adminUrl: 'http://127.0.0.1:41004/_sim/',
      stateFile: path.join(project, '.paqvilo', 'simulator', 'state.json'),
    },
  });
  assert.deepEqual(await service.folders(), [project], 'the project of a connected runtime is always watched');
});

test('failures are explained in words a person can act on', async (t) => {
  const folder = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-prism-explain-'));
  ownedFixture(t).add(() => fs.rm(folder, { recursive: true, force: true }));
  const paths = prismPaths({ state: path.join(folder, 'prism') });
  const store = new ConnectionStore(paths.connections);
  const refract = fakeRefract();
  let failure = null;
  refract.connections.test = async () => {
    throw failure;
  };
  const service = connectionService({
    store,
    vault: new SecretVault(),
    client: refract,
    brokerOrigin: 'http://127.0.0.1:1',
    paths,
    env: {},
  });
  const online = await store.create({
    name: 'Contoso',
    kind: 'dataverse',
    url: 'https://contoso.crm4.dynamics.com',
    auth: {
      type: 'client-secret',
      tenantId: TENANT,
      clientId: '33333333-3333-3333-3333-333333333333',
      secretEnvironmentVariable: 'CONTOSO_SECRET',
    },
  });
  await service.prepare(online);
  assert.match(
    service.view(online).health.message,
    /CONTOSO_SECRET is not set/,
    'an unset variable is named before any request',
  );
  const withSecret = connectionService({
    store,
    vault: new SecretVault(),
    client: refract,
    brokerOrigin: 'http://127.0.0.1:1',
    paths,
    env: { CONTOSO_SECRET: 'x' },
  });
  failure = Object.assign(new Error('fetch failed'), { code: 'network_error' });
  await withSecret.prepare(online);
  assert.match(withSecret.view(online).health.message, /Nothing answered at contoso\.crm4\.dynamics\.com/);
  failure = Object.assign(new Error('As Refract said.'), { code: 'something_new' });
  await withSecret.check(await store.get(online.id));
  assert.equal(withSecret.view(online).health.message, 'As Refract said.');
});

// @test-kind security: an application secret is only requested from a Mirage administration on this computer
test('Prism refuses to register or issue secrets at a non-loopback administration', async () => {
  for (const adminUrl of ['https://simulator.example/_sim/', 'http://192.0.2.1/_sim/', 'not a url']) {
    await assert.rejects(registerMirageApplication(adminUrl), { code: 'mirage_admin_not_loopback' }, adminUrl);
    await assert.rejects(issueMirageSecret(adminUrl, 'app'), { code: 'mirage_admin_not_loopback' }, adminUrl);
  }
});
