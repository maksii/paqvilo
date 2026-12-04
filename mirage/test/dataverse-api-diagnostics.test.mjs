// @test-kind contract: the Dataverse API's DATAVERSE_API diagnostics carry the details it logs (the refused client id and its hint, a failed request's path, status and reason), never a token or secret, so a client's failure can be traced from /_sim/api/diagnostics.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const SECRET = 'invented-diagnostic-secret';

test('a refused token and a failed request are reported with their details and without credentials', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-dataverse-diagnostics-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const sim = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    projectRoot: root,
    stateFile: path.join(root, 'must-not-be-written.json'),
    watch: false,
    simulation: { level: 'dry-run' },
    dataverse: { enabled: true, tls: false, tds: { enabled: false } },
  });
  ownedFixture(t).add(() => sim.close());
  const status = await (await fetch(`${sim.url}/_sim/api/status`)).json();
  const { origin, tenantId } = status.dataverse;

  const unknownClient = '99999999-9999-4999-8999-999999999999';
  const refused = await fetch(`${origin}/${tenantId}/oauth2/v2.0/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: unknownClient,
      client_secret: SECRET,
      scope: `${origin}/.default`,
    }),
  });
  assert.equal(refused.status, 400);
  const failed = await fetch(`${origin}/api/data/v9.2/invented_rows?$select=name`, {
    headers: { authorization: 'Bearer not-a-token' },
  });
  assert.equal(failed.status, 401);

  const listed = await (await fetch(`${sim.url}/_sim/api/diagnostics`)).json();
  const diagnostics = (listed.diagnostics ?? listed).filter((item) => item.code === 'DATAVERSE_API');
  const token = diagnostics.find((item) => item.message === 'dataverse token refused: unknown application');
  assert.equal(token.clientId, unknownClient);
  assert.equal(token.grant, 'client_credentials');
  assert.match(token.hint, /No application registration has this client id/);
  const request = diagnostics.find((item) => item.message === 'dataverse request failed');
  assert.equal(request.requestPath, '/api/data/v9.2/invented_rows');
  assert.equal(request.path, undefined, 'path names a portal page in the administration UI');
  assert.equal(request.status, 401);
  assert.equal(typeof request.reason, 'string');
  assert.match(request.requestId, /^[0-9a-f-]{36}$/i);

  const text = JSON.stringify(diagnostics);
  assert.ok(!text.includes(SECRET), 'no client secret is reported');
  assert.ok(!text.includes('not-a-token'), 'no bearer token is reported');
  assert.ok(!text.includes('$select'), 'no query string is reported');
});
