// @test-kind contract: Mirage's loopback listeners and the setup server leave closing an idle connection to the client and to close(); a timed close resets the request a client writes on that pooled connection after a busy stretch. No native behaviour is claimed.
import test from 'node:test';
import { keepIdleConnections as publicKeepIdleConnections } from '../api.mjs';
import { keepIdleConnections } from '../lib/idle-connections.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { startSetupServer } from '../../lense/setup/server.mjs';
import { startIdentityProvider } from '../lib/identity-provider.mjs';
import { listenStorage, xmlError } from '../lib/azure-storage-http.mjs';
import { createSharePointFixtureServer } from '../lib/sharepoint-contract.mjs';
import { startAzuriteFake } from '../testing/azurite-fake.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { start as startFunctions } from './support/functions-host-fixture.mjs';
import {
  emptyLocalState,
  makeFixtureDirectory,
  startDryRunSimulator,
  startLocalSimulator,
  writeFixtureFiles,
} from './support/origin-requests.mjs';

// Node announces a timed idle close as `Keep-Alive: timeout=N` on every kept-alive answer; whatever the status, a
// listener that keeps its idle connections answers keep-alive without it.
async function assertKeepsIdleConnections(url) {
  const response = await fetch(url, { redirect: 'manual' });
  await response.arrayBuffer();
  assert.equal(response.headers.get('connection'), 'keep-alive', url);
  assert.equal(response.headers.get('keep-alive'), null, url);
}

test('the portal runtime keeps idle connections on its portal, administration and apps listeners', async (t) => {
  const dir = await makeFixtureDirectory(t, 'idle-connections-portal-');
  await writeFixtureFiles(dir, { 'website.yml': 'adx_websiteid: site\nadx_name: Idle\n' });
  const sim = await startLocalSimulator(t, dir, emptyLocalState());
  const origins = [sim.url, sim.adminOrigin, sim.appsOrigin];
  assert.equal(new Set(origins.map((origin) => new URL(origin).port)).size, 3);
  for (const origin of origins) await assertKeepsIdleConnections(`${origin}/`);
});

test('the standalone runtime keeps idle connections on its main and administration listeners', async (t) => {
  const root = await makeFixtureDirectory(t, 'idle-connections-standalone-');
  await writeFixtureFiles(path.join(root, 'solution'), {
    'Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>InventedIdle</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  });
  const sim = await startDryRunSimulator(t, root, { runtime: { kind: 'model-driven' } });
  assert.notEqual(new URL(sim.adminOrigin).port, new URL(sim.url).port);
  for (const origin of [sim.url, sim.adminOrigin]) await assertKeepsIdleConnections(`${origin}/_sim/`);
});

test('the setup server keeps idle connections, so a save is not sent on a connection it is closing', async (t) => {
  const directory = await makeFixtureDirectory(t, 'idle-connections-setup-');
  const setup = await startSetupServer({ directory, processEnv: {} });
  ownedFixture(t).add(() => setup.close());
  await assertKeepsIdleConnections(setup.url);
});

test('the identity provider, SharePoint fixture and Azurite fake listeners keep idle connections', async (t) => {
  const idp = await startIdentityProvider({ providers: () => [], users: () => [] });
  ownedFixture(t).add(() => idp.close());
  await assertKeepsIdleConnections(`${idp.origin}/`);
  const sharePoint = await createSharePointFixtureServer({ fixtures: { sites: {}, drives: {}, items: [] } });
  ownedFixture(t).add(() => sharePoint.close());
  await assertKeepsIdleConnections(`${sharePoint.url}/`);
  const azurite = await startAzuriteFake();
  ownedFixture(t).add(() => azurite.close());
  await assertKeepsIdleConnections(azurite.blobEndpoint);
});

test('the Azure Storage listeners keep idle connections and close() ends them', async (t) => {
  const storage = await listenStorage({
    service: 'blob',
    accounts: new Set(),
    key: '',
    clock: Date.now,
    port: 0,
    route: () => assert.fail('an unknown account reaches no route'),
    errorReply: xmlError,
    onError: (error) => assert.fail(error),
  });
  let closed = false;
  ownedFixture(t).add(() => closed || storage.close());
  const agent = new http.Agent({ keepAlive: true });
  ownedFixture(t).add(() => agent.destroy());
  const request = http.get({ host: '127.0.0.1', port: storage.port, path: '/invented/container', agent });
  const socket = once(request, 'socket');
  const [response] = await once(request, 'response');
  response.resume();
  await once(response, 'end');
  assert.equal(response.headers.connection, 'keep-alive');
  assert.equal(response.headers['keep-alive'], undefined);
  const [connection] = await socket;
  const ended = once(connection, 'close');
  await storage.close();
  closed = true;
  await ended;
});

test('a server of a project gets the setting of the listeners here, and a pooled client reuses its connection', async (t) => {
  assert.equal(publicKeepIdleConnections, keepIdleConnections);
  const created = http.createServer((request, response) => response.end('ok'));
  const server = publicKeepIdleConnections(created);
  assert.equal(server, created);
  assert.equal(server.keepAliveTimeout, 0);
  assert.throws(() => publicKeepIdleConnections(), /^TypeError: keepIdleConnections\(server\) requires/);
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${server.address().port}/`;
  await assertKeepsIdleConnections(url);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const post = async () => {
    const request = http.request(url, { method: 'POST', agent });
    request.end('invented');
    const [response] = await once(request, 'response');
    response.resume();
    await once(response, 'end');
    return request;
  };
  const first = await post();
  const second = await post();
  assert.equal(second.reusedSocket, true);
  assert.equal(second.socket, first.socket, 'both requests used one connection');
});

test('the local Functions host keeps idle connections and closes with one open', async (t) => {
  const { host } = await startFunctions(t);
  await assertKeepsIdleConnections(`${host.origin}/`);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const connected = async () => {
    const request = http.get(host.origin, { agent });
    const [response] = await once(request, 'response');
    response.resume();
    await once(response, 'end');
    return request;
  };
  const { socket } = await connected();
  const second = await connected();
  assert.equal(second.socket, socket, 'both requests used one connection');
  assert.equal(second.reusedSocket, true);
  const ended = once(socket, 'close');
  await host.close();
  await ended;
});
