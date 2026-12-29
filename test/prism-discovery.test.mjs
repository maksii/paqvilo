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
import { ConnectionStore, upstreamTokenEndpoint } from '../prism/connections.mjs';
import { connectionService } from '../prism/connection-service.mjs';
import { SecretVault } from '../prism/token-broker.mjs';
import { prismPaths } from '../prism/state.mjs';
import { issueMirageSecret, registerMirageApplication } from '../prism/mirage-targets.mjs';

const TENANT = '0e1ee9bd-e8df-5175-83f1-85d3a33efc4d';

/** A stand-in Mirage administration listener: state summary with Dataverse coordinates and application secrets. */
async function fakeMirage(dataverseOrigin, { onRegister, secretId } = {}) {
  const calls = [];
  const status = {};
  const server = http.createServer(async (req, res) => {
    calls.push(`${req.method} ${req.url}`);
    const send = (status, value) => (
      res.writeHead(status, { 'content-type': 'application/json' }),
      res.end(JSON.stringify(value))
    );
    if (req.url === '/_sim/api/status' || req.url === '/_sim/api/state?summary=1')
      return send(200, {
        csrf: 'token',
        // The Power Pages host exposes stateFile on /status, but not on /state?summary=1.
        ...(req.url === '/_sim/api/status' ? { stateFile: status.stateFile } : {}),
        dataverse: {
          enabled: true,
          origin: dataverseOrigin,
          tenantId: TENANT,
          uniqueName: 'orgsim',
          trustedAuthority: status.trustedAuthority,
        },
      });
    if (req.headers['x-sim-csrf'] !== 'token') return send(403, { error: { message: 'csrf' } });
    if (req.method === 'POST' && req.url === '/_sim/api/dataverse/applications') {
      await onRegister?.();
      return send(201, { appId: '33333333-3333-3333-3333-333333333333', secret: 'first-secret', secretId });
    }
    if (req.method === 'PATCH') return send(200, { secrets: [{ id: 'secret-1' }] });
    if (req.method === 'POST' && req.url.endsWith('/secrets'))
      return send(201, { id: 'secret-2', secret: 'second-secret' });
    if (req.method === 'DELETE') return send(204, null);
    send(404, { error: { message: 'not found' } });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    adminUrl: `http://127.0.0.1:${server.address().port}/_sim/`,
    calls,
    status,
    close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))),
  };
}

async function discoveryFixture(t, options) {
  const fixture = ownedFixture(t);
  const folder = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-prism-service-'));
  fixture.remove(() => fs.rm(folder, { recursive: true, force: true }));
  const admin = await fakeMirage('http://127.0.0.1:41001', options);
  fixture.add(admin.close);
  const stateFile = path.join(folder, '.paqvilo', 'simulator', 'state.json');
  admin.status.stateFile = stateFile;
  await announce(folder, { adminUrl: admin.adminUrl, stateFile });
  const paths = prismPaths({ state: path.join(folder, 'prism') });
  const store = new ConnectionStore(paths.connections);
  const vault = new SecretVault();
  const client = fakeRefract();
  const service = connectionService({
    store,
    vault,
    client,
    brokerOrigin: 'http://127.0.0.1:1',
    paths,
    directories: [folder],
  });
  fixture.add(() => service.stop());
  return { ...admin, folder, store, client, vault, service };
}

test('a different runtime using the same port cannot take over a connection pinned to a state file', async (t) => {
  const { service, adminUrl, folder, calls } = await discoveryFixture(t);
  const current = await service.connectMirage({ adminUrl });
  await announce(folder, { adminUrl, stateFile: path.join(folder, 'other.json') });
  const [replacement] = await service.targets();
  assert.equal(replacement.connectionId, null);
  assert.equal(service.view(current).health.state, 'offline');
  await service.prepare(current);
  assert.equal(service.view(current).health.state, 'offline');
  assert.equal(calls.filter((call) => call.startsWith('POST')).length, 1);
});

test('a cached discovery cannot register credentials at a listener now serving another state file', async (t) => {
  const { service, adminUrl, folder, calls, status } = await discoveryFixture(t);
  const current = await service.connectMirage({ adminUrl });
  status.stateFile = path.join(folder, 'other.json');
  await service.reconnect(current.id);
  assert.notEqual(service.view(current).health.state, 'ready');
  assert.equal(calls.filter((call) => call.startsWith('POST')).length, 1);
  assert.equal(
    calls.some((call) => call.startsWith('DELETE')),
    false,
  );
});

test('simultaneous connects register only once and reconnect retires the previous run secret', async (t) => {
  const { service, adminUrl, calls, vault } = await discoveryFixture(t, { secretId: 'from-create' });
  const [first, second] = await Promise.all([service.connectMirage({ adminUrl }), service.connectMirage({ adminUrl })]);
  assert.equal(first.id, second.id);
  assert.equal(calls.filter((call) => call.startsWith('POST')).length, 1);
  assert.equal(
    calls.some((call) => call.startsWith('PATCH')),
    false,
  );
  await service.reconnect(first.id);
  assert.equal(vault.get(first.id).secretId, 'secret-2');
  assert.ok(calls.some((call) => call.startsWith('DELETE') && call.endsWith('/secrets/from-create')));
});

test('a refused connection cannot leave an active Mirage registration or a local definition', async (t) => {
  const { client, service, adminUrl, calls, vault, store } = await discoveryFixture(t);
  client.connections.create = async () => {
    throw new Error('Rejected profile');
  };
  await assert.rejects(service.connectMirage({ adminUrl }), /Rejected profile/);
  assert.deepEqual(await store.list(), []);
  assert.equal(vault.values().length, 0);
  assert.ok(calls.some((call) => call.startsWith('DELETE') && call.endsWith('/33333333-3333-3333-3333-333333333333')));
});

test('removal preserves the connection when Refract refuses and a late check cannot revive it', async (t) => {
  const { client, service, adminUrl, vault, store } = await discoveryFixture(t);
  const current = await service.connectMirage({ adminUrl });
  const remove = client.connections.remove;
  client.connections.remove = async () => {
    throw new Error('Rejected removal');
  };
  await assert.rejects(service.remove(current.id), /Rejected removal/);
  assert.ok(vault.get(current.id));
  assert.equal((await store.get(current.id)).name, current.name);
  client.connections.remove = remove;
  await service.remove(current.id);
  await assert.rejects(service.check(current), { code: 'connection_not_found' });
  assert.equal(service.view(current).health.state, 'unchecked');
  assert.equal(vault.get(current.id), null);
});

test('shutdown waits for a pending registration to be rolled back', async (t) => {
  const began = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const { service, calls, adminUrl, vault } = await discoveryFixture(t, {
    onRegister: () => {
      began.resolve();
      return finish.promise;
    },
  });
  const pending = service.connectMirage({ adminUrl });
  await began.promise;
  const stopping = service.stop();
  finish.resolve();
  await stopping;
  await assert.rejects(pending, { code: 'prism_stopping' });
  assert.equal(vault.values().length, 0);
  assert.ok(calls.some((call) => call.startsWith('DELETE')));
});

test('overlapping watch changes preserve each selected directory and identify required folders', async (t) => {
  const { service, folder } = await discoveryFixture(t);
  const others = ['one', 'two'].map((name) => path.join(folder, name));
  await Promise.all(others.map((dir) => fs.mkdir(dir)));
  await Promise.all(others.map((dir) => service.addFolder(dir)));
  assert.deepEqual((await service.folders()).sort(), [folder, ...others].sort());
  assert.deepEqual(await service.fixedFolders(), [folder]);
});

test('a project with a custom state file remains discoverable after Prism restarts without --mirage-dir', async (t) => {
  const { service, adminUrl, folder, store, client, vault, status } = await discoveryFixture(t);
  status.stateFile = path.join(folder, 'custom-state.json');
  await announce(folder, { adminUrl, stateFile: path.join(folder, 'custom-state.json') });
  const connected = await service.connectMirage({ adminUrl });
  await service.stop();
  const restarted = connectionService({
    store,
    client,
    vault,
    brokerOrigin: 'http://127.0.0.1:1',
    paths: prismPaths({ state: path.join(folder, 'prism') }),
  });
  ownedFixture(t).add(() => restarted.stop());
  assert.deepEqual(await restarted.fixedFolders(), [folder]);
  assert.equal((await restarted.targets())[0].connectionId, connected.id);
});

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
    JSON.stringify({
      pid: process.pid,
      host: lockHost(),
      url: 'http://127.0.0.1:8787',
      runtime: 'dataverse-api',
      discovery,
      ...record,
    }),
  );
}

test('a Mirage connection follows its runtime to new ports and gets a fresh secret', async (t) => {
  const fixture = ownedFixture(t);
  const folder = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-prism-discovery-'));
  fixture.add(() => fs.rm(folder, { recursive: true, force: true }));
  const first = await fakeMirage('http://127.0.0.1:41001');
  fixture.add(first.close);
  const stateFile = path.join(folder, '.paqvilo', 'simulator', 'projects', 'x', 'organization', 'state.json');
  first.status.stateFile = stateFile;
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
  second.status.stateFile = stateFile;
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
  for (const code of ['organization_unreachable', 'organization_timeout']) {
    failure = Object.assign(new Error('Organization did not answer.'), { code });
    await withSecret.check(online);
    assert.equal(withSecret.view(online).health.state, 'unreachable');
  }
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

test('an announced runtime must still identify its state file when the connection is registered', async (t) => {
  const { service, adminUrl, status, calls } = await discoveryFixture(t);
  for (const value of [undefined, null, 'state.json']) {
    status.stateFile = value;
    assert.equal((await service.targets())[0].dataverse, null);
    await assert.rejects(service.connectMirage({ adminUrl }));
  }
  assert.equal(
    calls.some((call) => call.startsWith('POST')),
    false,
  );
});

test('a stale card cannot register at a reused port or on a different site', async (t) => {
  const { service, folder, adminUrl, status, calls } = await discoveryFixture(t);
  const [selected] = await service.targets();
  await announce(folder, { adminUrl, stateFile: status.stateFile, id: 'different' });
  await assert.rejects(service.connectMirage(selected), { code: 'mirage_state_changed' });
  status.stateFile = path.join(folder, 'other.json');
  await announce(folder, { adminUrl, stateFile: status.stateFile });
  await assert.rejects(service.connectMirage(selected), { code: 'mirage_state_changed' });
  assert.equal(
    calls.some((call) => call.startsWith('POST')),
    false,
  );
});

test('a linked Mirage uses a shared registration at its current authority and issues no local credentials', async (t) => {
  const { service, status, calls, vault, store } = await discoveryFixture(t);
  const issuer = 'http://127.0.0.1:41234';
  status.trustedAuthority = ['https://public.example', issuer];
  const [selected] = await service.targets();
  assert.deepEqual(selected.dataverse.trustedAuthority, [issuer]);
  await assert.rejects(service.connectMirage(selected), { code: 'mirage_shared_registration_required' });
  const auth = {
    type: 'client-secret',
    clientId: '00000000-0000-4000-8000-000000000001',
    tenantId: TENANT,
    secretEnvironmentVariable: 'PRISM_TEST_SHARED_APP',
    authority: issuer + '/' + TENANT,
  };
  const request = { ...selected, auth };
  status.trustedAuthority = ['http://127.0.0.1:41235'];
  await assert.rejects(service.connectMirage(request), { code: 'mirage_shared_registration_required' });
  status.trustedAuthority = undefined;
  await assert.rejects(service.connectMirage(request), { code: 'mirage_shared_registration_required' });
  status.trustedAuthority = [issuer];
  const current = await service.connectMirage(request);
  assert.equal(current.url, selected.dataverse.origin);
  assert.equal(upstreamTokenEndpoint(current), auth.authority + '/oauth2/v2.0/token');
  assert.equal((await service.targets())[0].connectionId, current.id);
  status.trustedAuthority = ['http://127.0.0.1:41235'];
  await service.targets();
  assert.equal(service.view(current).health.code, 'mirage_shared_registration_required');
  await assert.rejects(service.update(current.id, { auth }), { code: 'mirage_shared_registration_required' });
  assert.equal((await store.get(current.id)).refract.connectionId, current.refract.connectionId);
  const renewed = await service.update(current.id, {
    auth: { ...auth, authority: status.trustedAuthority[0] + '/' + TENANT },
  });
  assert.notEqual(renewed.refract.connectionId, current.refract.connectionId);
  assert.equal(vault.get(current.id), null);
  assert.ok(calls.every((call) => call.startsWith('GET')));
});

async function linkedFixture(t) {
  const fixture = await discoveryFixture(t);
  const issuer = 'http://127.0.0.1:41234';
  fixture.status.trustedAuthority = [issuer];
  const auth = {
    type: 'client-secret',
    clientId: '00000000-0000-4000-8000-000000000001',
    tenantId: TENANT,
    secretEnvironmentVariable: 'PRISM_TEST_SHARED_APP',
    authority: issuer + '/' + TENANT,
  };
  const current = await fixture.service.connectMirage({ adminUrl: fixture.adminUrl, auth });
  return { ...fixture, current, edit: { auth: { ...auth, secretEnvironmentVariable: 'PRISM_TEST_OTHER_APP' } } };
}

test('a linked edit before the next poll checks the current issuer before retiring any profile', async (t) => {
  const { service, status, client, current, edit, store } = await linkedFixture(t);
  status.trustedAuthority = ['http://127.0.0.1:41235'];
  await assert.rejects(service.update(current.id, edit), { code: 'mirage_shared_registration_required' });
  assert.deepEqual(await store.get(current.id), current);
  assert.deepEqual([...client.profiles.keys()], [current.refract.connectionId]);
  status.trustedAuthority = ['http://127.0.0.1:41234'];
  status.stateFile += '.other';
  await assert.rejects(service.update(current.id, edit));
  assert.deepEqual(await store.get(current.id), current);
  assert.deepEqual([...client.profiles.keys()], [current.refract.connectionId]);
});

test('a standalone runtime no longer accepts a previously linked issuer', async (t) => {
  const { service, status, client, current, edit, store } = await linkedFixture(t);
  delete status.trustedAuthority;
  await assert.rejects(service.reconnect(current.id), { code: 'mirage_shared_registration_required' });
  assert.equal(service.view(current).health.code, 'mirage_shared_registration_required');
  await assert.rejects(service.update(current.id, edit), { code: 'mirage_shared_registration_required' });
  assert.deepEqual(await store.get(current.id), current);
  assert.deepEqual([...client.profiles.keys()], [current.refract.connectionId]);
});

test('a runtime change during an accepted edit reports the saved connection and its failed health check', async (t) => {
  const { service, status, client, current, edit, store } = await linkedFixture(t);
  const create = client.connections.create;
  client.connections.create = (profile) => {
    status.trustedAuthority = ['http://127.0.0.1:41235'];
    return create(profile);
  };
  const saved = await service.update(current.id, edit);
  assert.deepEqual(await store.get(saved.id), saved);
  assert.notEqual(saved.refract.connectionId, current.refract.connectionId);
  assert.equal(service.view(saved).health.code, 'mirage_shared_registration_required');
});

test('a failed connection file write discards the replacement and preserves the previous Refract profile', async (t) => {
  const { service, client, store } = await discoveryFixture(t);
  const current = await service.create({
    name: 'Organization',
    url: 'https://one.example',
    auth: { type: 'device-code' },
  });
  const original = [...client.profiles];
  const write = fs.writeFile;
  const failure = t.mock.method(fs, 'writeFile', async (file, ...args) => {
    if (String(file).startsWith(store.file + '.'))
      throw Object.assign(new Error('Cannot save connections'), { code: 'ENOSPC' });
    return write(file, ...args);
  });
  for (const patch of [{ environment: 'prod' }, { name: 'Renamed' }]) {
    await assert.rejects(service.update(current.id, patch), { code: 'ENOSPC' });
    assert.deepEqual(await store.get(current.id), current);
    assert.deepEqual([...client.profiles], original);
  }
  await assert.rejects(service.remove(current.id), { code: 'ENOSPC' });
  assert.deepEqual(await store.get(current.id), current);
  assert.deepEqual([...client.profiles], original);
  failure.mock.restore();
  const retried = await service.update(current.id, { environment: 'prod' });
  assert.notEqual(retried.refract.connectionId, current.refract.connectionId);
  assert.deepEqual([...client.profiles.keys()], [retried.refract.connectionId]);
});

test('a change of organization, credentials or environment retires the old profile before publishing the edit', async (t) => {
  const { service, client, store } = await discoveryFixture(t);
  let current = await service.create({
    name: 'Organization',
    url: 'https://one.example',
    auth: { type: 'device-code' },
  });
  const renamed = await service.update(current.id, { name: 'Renamed' });
  assert.equal(renamed.refract.connectionId, current.refract.connectionId);
  for (const patch of [{ environment: 'prod' }, { url: 'https://two.example' }, { auth: { type: 'browser' } }]) {
    const old = current.refract.connectionId;
    current = await service.update(current.id, patch);
    assert.notEqual(current.refract.connectionId, old);
    assert.equal(client.profiles.has(old), false);
    assert.equal(client.profiles.size, 1);
    assert.equal(service.view(current).health.state, 'signin');
  }
  const remove = client.connections.remove;
  client.connections.remove = async (id) => {
    if (id === current.refract.connectionId) {
      assert.deepEqual(
        await store.get(current.id),
        current,
        'readers still see the previous binding during retirement',
      );
      throw new Error('Rejected retirement');
    }
    return remove(id);
  };
  await assert.rejects(service.update(current.id, { environment: 'test' }), /Rejected retirement/);
  assert.deepEqual(await store.get(current.id), current);
  assert.deepEqual([...client.profiles.keys()], [current.refract.connectionId]);
});

test('Prism discovers, binds, renews and retires its application against the Power Pages Mirage host', async (t) => {
  const { createSimulator } = await import('../mirage/server.mjs');
  const owner = ownedFixture(t);
  const folder = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-prism-power-pages-'));
  owner.remove(() => fs.rm(folder, { recursive: true, force: true }));
  await fs.writeFile(path.join(folder, 'website.yml'), 'adx_websiteid: site\nadx_name: Invented site\n');
  const stateFile = path.join(folder, '.paqvilo', 'simulator', 'state.json');
  const sim = await createSimulator({
    sourceDir: folder,
    stateFile,
    watch: false,
    dataverse: { enabled: true, port: 0 },
  });
  owner.add(() => sim.close());
  const adminUrl = sim.adminUrl ?? sim.url + '/_sim/';
  await announce(folder, { url: sim.url, adminUrl, stateFile });
  const paths = prismPaths({ state: path.join(folder, 'prism') });
  const store = new ConnectionStore(paths.connections);
  const vault = new SecretVault();
  const client = fakeRefract();
  const service = connectionService({
    store,
    vault,
    client,
    brokerOrigin: 'http://127.0.0.1:1',
    paths,
    directories: [folder],
  });
  owner.add(() => service.stop());
  const [target] = await service.targets();
  assert.ok(target.dataverse?.origin);
  const current = await service.connectMirage(target);
  const registration = vault.get(current.id);
  assert.ok(registration.secretId);
  await service.reconnect(current.id);
  assert.notEqual(vault.get(current.id).secretId, registration.secretId);
  await service.remove(current.id);
  const status = await (
    await fetch(new URL('api/dataverse', adminUrl), { headers: { 'x-sim-csrf': sim.csrf } })
  ).json();
  assert.ok(status.managedIdentity.header, 'Prism left the one-time managed identity header to the administrator');
  assert.equal(status.applications.find((app) => app.appId === registration.appId).secrets.length, 0);
});
