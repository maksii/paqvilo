// @test-kind contract: the environment settings change every service protection limit of a running API.
// The 429 codes, messages and Retry-After of the limits themselves are dataverse-limits.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { simulatorAdmin } from './support/simulator-admin.mjs';

const APP_ID = '44444444-4444-4444-8444-444444444444';
const SECRET_VAR = 'PAQVILO_LIMIT_SETTINGS_TEST_SECRET';
const LIMITS = ['requestsPer300s', 'executionMsPer300s', 'concurrentRequests'];
const OFF = Object.fromEntries(LIMITS.map((name) => [name, null]));

async function workspace(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-dataverse-limits-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.writeFile(path.join(directory, 'website.yml'), 'adx_websiteid: site\nadx_name: Contoso\n');
  return directory;
}

// `runtime` null is the Power Pages host; 'dataverse-api' the standalone one.
async function start(t, directory, runtime = null, initial) {
  process.env[SECRET_VAR] = 'limit-settings-test-secret';
  const app = await createSimulator({
    ...(runtime ? { runtime: { kind: runtime }, projectRoot: directory } : { sourceDir: directory }),
    stateFile: path.join(directory, '.paqvilo', 'state.json'),
    initial,
    watch: false,
    dataverse: {
      enabled: true,
      applications: [
        {
          appId: APP_ID,
          displayName: 'Contoso client',
          secretEnvironmentVariable: SECRET_VAR,
          roles: ['System Administrator'],
        },
      ],
    },
  });
  ownedFixture(t).add(() => app.close());
  const admin = simulatorAdmin(app);
  const issued = await fetch(`${app.dataverse.authority}/oauth2/v2.0/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: APP_ID,
      client_secret: process.env[SECRET_VAR],
      scope: `${app.dataverse.origin}/.default`,
    }),
  });
  const authorization = `Bearer ${(await issued.json()).access_token}`;
  const api = `${app.dataverse.origin}/api/data/v9.2/`;
  const who = () => fetch(`${api}WhoAmI`, { headers: { authorization } });
  const create = () =>
    fetch(`${api}accounts`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: '{"name":"Contoso"}',
    });
  // A create whose body is still open: it holds its concurrency slot until finish(). The listener admits it before it
  // answers 100 Continue.
  const held = async () => {
    const request = http.request(`${api}accounts`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json', expect: '100-continue' },
    });
    const answered = once(request, 'response');
    await once(request, 'continue');
    return async () => {
      request.end('{"name":"Contoso"}');
      const [response] = await answered;
      response.resume();
      return response.statusCode;
    };
  };
  const set = (body) => admin('/dataverse/environment', { method: 'PATCH', body });
  const limits = async () => {
    const { environment } = (await admin('/dataverse')).body;
    return Object.fromEntries(LIMITS.map((name) => [name, environment[name]]));
  };
  return { app, set, limits, who, create, held };
}

async function assertLimited(response, code, message) {
  assert.equal(response.status, 429);
  assert.ok(Number(response.headers.get('retry-after')) >= 1, `Retry-After ${response.headers.get('retry-after')}`);
  const { error } = await response.json();
  assert.equal(error.code, code);
  assert.match(error.message, message);
}

// An old or imported state can bypass the positive-integer checks of settings and the admin PATCH.
for (const [limit, code] of [
  ['requestsPer300s', '0x80072322'],
  ['executionMsPer300s', '0x80072321'],
])
  test(`an imported zero ${limit} refuses the first request with a full retry window`, async (t) => {
    const { who, set } = await start(t, await workspace(t), null, {
      version: 1,
      dataverse: { environment: { [limit]: 0 } },
    });
    const refused = await who();
    assert.equal(refused.status, 429);
    assert.equal(refused.headers.get('retry-after'), '300');
    assert.equal((await refused.json()).error.code, code);
    assert.equal((await set({ [limit]: 0 })).status, 400);
    assert.equal((await set({ [limit]: null })).status, 200);
    assert.equal((await who()).status, 200);
  });

for (const runtime of [null, 'dataverse-api']) {
  const host = runtime ?? 'power-pages';

  test(`${host}: the request limit is set and turned off while the API runs`, async (t) => {
    const { set, who } = await start(t, await workspace(t), runtime);
    assert.equal((await set({ requestsPer300s: 1 })).status, 200);
    assert.equal((await who()).status, 200);
    await assertLimited(await who(), '0x80072322', /exceeded the limit of 1 over time window of 300 seconds/);
    assert.equal((await set({ requestsPer300s: null })).status, 200);
    assert.equal((await who()).status, 200);
  });

  test(`${host}: the execution time limit is set and turned off while the API runs`, async (t) => {
    const { set, create } = await start(t, await workspace(t), runtime);
    assert.equal((await set({ executionMsPer300s: 1 })).status, 200);
    let refused = await create();
    for (let tries = 0; refused.status === 204 && tries < 20; tries++) refused = await create();
    await assertLimited(refused, '0x80072321', /execution time of incoming requests exceeded limit of 1 /);
    assert.equal((await set({ executionMsPer300s: null })).status, 200);
    assert.equal((await create()).status, 204);
  });

  test(`${host}: the concurrency limit is set and turned off while the API runs`, async (t) => {
    const { set, who, held } = await start(t, await workspace(t), runtime);
    assert.equal((await set({ concurrentRequests: 1 })).status, 200);
    let finish = await held();
    await assertLimited(await who(), '0x80072326', /concurrent requests exceeded the limit of 1/);
    assert.equal(await finish(), 204);
    assert.equal((await who()).status, 200);
    assert.equal((await set({ concurrentRequests: null })).status, 200);
    finish = await held();
    assert.equal((await who()).status, 200);
    assert.equal(await finish(), 204);
  });
}

test('each limit is checked before anything is written and is kept with the state', async (t) => {
  const directory = await workspace(t);
  const first = await start(t, directory);
  assert.deepEqual(await first.limits(), OFF);
  for (const name of LIMITS)
    for (const value of [0, -1, 1.5, '5']) {
      const refused = await first.set({ [name]: value });
      assert.equal(refused.status, 400, `${name}: ${value}`);
      assert.match(refused.body.error.message, new RegExp(`^${name} must be a positive integer, or null to turn `));
    }
  // One wrong value writes none of the others.
  assert.equal((await first.set({ requestsPer300s: 9, concurrentRequests: 0 })).status, 400);
  assert.deepEqual(await first.limits(), OFF);
  const set = { requestsPer300s: 600, executionMsPer300s: 120000, concurrentRequests: 5 };
  assert.equal((await first.set(set)).status, 200);
  assert.deepEqual(await first.limits(), set);
  await first.app.close();
  const again = await start(t, directory);
  assert.deepEqual(await again.limits(), set);
});
