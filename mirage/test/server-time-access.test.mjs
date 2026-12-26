// @test-kind security: the server time changes only through the administration on loopback with its token, never under a public name.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createSimulator } from '../api.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { byteGateway } from './support/byte-gateway.mjs';

const ORG = 'https://contoso.crm.example.com';
const LOGIN = 'https://login.microsoftonline.com';
const SET = { action: 'set', at: '2031-01-01T00:00:00Z' };

test('a public name, a missing token and a page of another site cannot move the server time', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'time-access-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const sim = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    dataverse: { enabled: true, tls: false, tds: { enabled: false }, publicOrigins: [ORG] },
    projectRoot: root,
    solutionRoots: [],
    stateFile: path.join(root, 'state.json'),
    port: 0,
    watch: false,
  });
  ownedFixture(t).add(() => sim.close());
  const api = Number(new URL(sim.dataverse.origin).port);
  const admin = Number(new URL(sim.url).port);
  const headers = { 'x-sim-csrf': sim.csrf, 'content-type': 'application/json' };

  for (const port of [api, admin]) {
    const { send } = await byteGateway(t, { [new URL(ORG).hostname]: port, [new URL(LOGIN).hostname]: port });
    for (const origin of [ORG, LOGIN])
      for (const route of ['/_sim/api/time', '/__sim/api/time']) {
        const answer = await send('POST', `${origin}${route}`, { headers, body: SET });
        assert.ok(answer.status >= 400 && answer.status < 500, `${origin}${route} on ${port}: ${answer.status}`);
        assert.equal(sim.time.status().offset, '0s');
      }
  }
  const post = (extra) =>
    fetch(`${sim.url}/_sim/api/time`, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(SET) });
  assert.equal((await post({ 'x-sim-csrf': 'wrong' })).status, 403);
  assert.equal((await post({ origin: 'https://other.example.com', 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal(sim.time.status().offset, '0s');
  assert.equal((await post({})).status, 200);
  assert.equal(sim.time.status().server.slice(0, 13), '2031-01-01T00');
});
