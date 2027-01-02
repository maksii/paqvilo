// @test-kind security: a request or token answer that the sign-in listener of a connection cannot read ends neither the sign-in nor the runtime
// The loopback redirect listener of the OAuth authorization code flow (lib/connector-runtime.mjs), against a fake token
// endpoint. An unhandled rejection, which would end a runtime, fails these tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { inventoryEntry, mergeInventory } from '../lib/solution-inventory.mjs';
import { customConnectorsOf } from '../lib/custom-connector.mjs';
import { createConnectorRuntime, connectionSettings } from '../lib/connector-runtime.mjs';
import { flowVault } from '../lib/flow-vault.mjs';

const NAME = 'x_5fsigninapi';
const CONNECTION = 'conn-sign-in';
const DEFINITION = {
  swagger: '2.0',
  info: { title: 'Invented sign-in' },
  host: 'api.example.test',
  basePath: '/v1',
  schemes: ['https'],
  paths: { '/people': { get: { operationId: 'GetPeople', responses: { 200: { description: 'ok' } } } } },
  securityDefinitions: {
    o: {
      type: 'oauth2',
      flow: 'accessCode',
      authorizationUrl: 'https://login.example.test/authorize',
      tokenUrl: 'https://login.example.test/token',
      scopes: {},
    },
  },
};

// A connection whose token endpoint and service answer locally: `expiresIn` is what each token answer says next.
async function signInRuntime(t, { stateDirectory = null } = {}) {
  const owner = ownedFixture(t);
  const answers = { expiresIn: 3600, tokens: 0, authorizations: [] };
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url !== '/token') {
      answers.authorizations.push(req.headers.authorization);
      return res.end('{}');
    }
    answers.tokens++;
    res.end(
      JSON.stringify({
        access_token: `invented-access-${answers.tokens}`,
        refresh_token: 'invented-refresh',
        expires_in: answers.expiresIn,
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  owner.add(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}/`;
  const file = `Connectors/${NAME}/${NAME}_openapidefinition.json`;
  const list = customConnectorsOf(
    mergeInventory([
      inventoryEntry(file, {
        size: 100,
        text: JSON.stringify(DEFINITION),
        component: 'connector',
        componentName: NAME,
      })[0],
    ]),
  );
  process.env.X_SIGN_IN_CLIENT = 'invented-client';
  owner.add(() => delete process.env.X_SIGN_IN_CLIENT);
  const clock = { time: Date.parse('2026-01-01T00:00:00Z') };
  const store = await new DataStore({ state: emptyState() }).init();
  const connectors = createConnectorRuntime({
    store,
    stateDirectory,
    customConnectors: () => list,
    clock: { now: () => clock.time },
    connections: connectionSettings({
      [CONNECTION]: {
        connector: NAME,
        provider: `custom-connector:${NAME}`,
        settings: {
          auth: { clientId: 'env:X_SIGN_IN_CLIENT' },
          rewrites: { 'https://login.example.test/': origin, 'https://api.example.test/v1/': origin },
        },
      },
    }),
  });
  owner.add(() => connectors.close());
  const invoke = () =>
    connectors.invoke({
      connectorId: NAME,
      operationId: 'GetPeople',
      connection: connectors.resolve({ connectorId: NAME, connectionId: CONNECTION }),
      parameters: {},
    });
  return { connectors, answers, clock, invoke, store };
}

// The status line of a request with exactly this target; fetch would rewrite it.
const statusOf = (origin, target) =>
  new Promise((resolve, reject) => {
    const { port, host } = new URL(origin);
    let text = '';
    const socket = net.connect(Number(port), '127.0.0.1', () =>
      socket.write(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`),
    );
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      text += chunk;
    });
    socket.on('error', reject);
    socket.on('close', () => resolve(text.split('\r\n')[0]));
  });
const callback = ({ redirectUri, authorizeUrl }) =>
  `${redirectUri}?code=invented-code&state=${new URL(authorizeUrl).searchParams.get('state')}`;

test('a request target that is no URL answers 400 and the pending sign-in still completes', async (t) => {
  const { connectors } = await signInRuntime(t);
  const started = await connectors.oauth.authorize(CONNECTION);
  for (const target of ['//', 'http://[/'])
    assert.equal(await statusOf(started.redirectUri, target), 'HTTP/1.1 400 Bad Request', target);
  assert.equal(await statusOf(started.redirectUri, '/other'), 'HTTP/1.1 404 Not Found');
  assert.equal((await fetch(callback(started))).status, 200);
  assert.deepEqual(await started.completion, { connectionId: CONNECTION, expiresAt: '2026-01-01T01:00:00.000Z' });
});

test('closing the runtime after such a request ends the pending sign-in and its listener', async (t) => {
  const { connectors } = await signInRuntime(t);
  const started = await connectors.oauth.authorize(CONNECTION);
  const cancelled = assert.rejects(started.completion, { code: 'ConnectionAuthorizationCancelled' });
  await statusOf(started.redirectUri, '//');
  await connectors.close();
  await cancelled;
  assert.equal(started.listener.listening, false);
});

test('an expires_in that is no time leaves the token without a known expiry, at sign-in and at refresh', async (t) => {
  const { connectors, answers, clock, invoke } = await signInRuntime(t);
  for (const expiresIn of ['soon', 1e300]) {
    answers.expiresIn = expiresIn;
    const started = await connectors.oauth.authorize(CONNECTION);
    assert.equal((await fetch(callback(started))).status, 200);
    assert.deepEqual(await started.completion, { connectionId: CONNECTION, expiresAt: null });
    const { signedIn, expiresAt } = connectors.oauth.status(CONNECTION);
    assert.deepEqual([signedIn, expiresAt], [true, null]);
  }

  answers.expiresIn = 60;
  const started = await connectors.oauth.authorize(CONNECTION);
  assert.equal((await fetch(callback(started))).status, 200);
  await started.completion;
  clock.time += 61_000;
  answers.expiresIn = 'soon';
  await invoke();
  assert.equal(connectors.oauth.status(CONNECTION).expiresAt, null);
  clock.time += 86_400_000;
  await invoke();
  assert.deepEqual(answers.authorizations, ['Bearer invented-access-4', 'Bearer invented-access-4']);
});

// @test-kind contract: what a call does with a stored token whose expiry is no date
test('a stored token whose expiry is no date has expired, so the next call fetches another', async (t) => {
  const stateDirectory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'connector-sign-in-'));
  ownedFixture(t).remove(() => fs.rm(stateDirectory, { recursive: true, force: true }));
  for (const expiresAt of [1e300, 'soon']) {
    const { connectors, answers, invoke, store } = await signInRuntime(t, { stateDirectory });
    const token = { access_token: 'invented-old', refresh_token: 'invented-refresh', expiresAt };
    store.state.simulator = { connectionTokens: { [CONNECTION]: flowVault(stateDirectory).seal(token) } };
    assert.equal(connectors.oauth.status(CONNECTION).expiresAt, '1970-01-01T00:00:00.000Z');
    await invoke();
    assert.deepEqual(answers.authorizations, ['Bearer invented-access-1']);
    assert.equal(connectors.oauth.status(CONNECTION).expiresAt, '2026-01-01T01:00:00.000Z');
  }
});
