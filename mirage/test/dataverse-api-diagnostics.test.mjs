// @test-kind contract: the Dataverse API's DATAVERSE_API diagnostics carry the details it logs (the refused client id and its hint, a failed request's path, status and reason), never a token or secret, so a client's failure can be traced from /_sim/api/diagnostics.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { standalonePreflight as preflight } from '../lib/preflight.mjs';
import { StateStorage } from '../lib/state-storage.mjs';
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

const APPS = {
  unset: '22222222-2222-4222-8222-222222222222',
  set: '33333333-3333-4333-8333-333333333333',
  open: '44444444-4444-4444-8444-444444444444',
  federated: '55555555-5555-4555-8555-555555555555',
};
const unsetVariable = 'MIRAGE_TEST_UNSET_SECRET';
const emptyVariable = 'MIRAGE_TEST_EMPTY_SECRET';
const application = (appId, displayName, more) => ({ appId, displayName, roles: ['System Administrator'], ...more });
const secretSettings = {
  enabled: true,
  tls: false,
  tds: { enabled: false },
  applications: [
    application(APPS.unset, 'Contoso client', { secretEnvironmentVariable: unsetVariable }),
    application(APPS.set, 'Ready client', { secretEnvironmentVariable: 'MIRAGE_TEST_SET_SECRET' }),
    application(APPS.open, 'Public client', { secretEnvironmentVariable: unsetVariable, publicClient: true }),
    application(APPS.federated, 'Federated client', {
      secretEnvironmentVariable: emptyVariable,
      federatedCredentials: [{ issuer: 'https://issuer.invalid', subject: 'x', audiences: ['api://x'] }],
    }),
  ],
};
const UNSET = 'DATAVERSE_APPLICATION_SECRET_UNSET';
const message = `Dataverse application 'Contoso client' (${APPS.unset}) has no client secret: the environment variable ${unsetVariable} is not set. Set it before the start, or its token requests are refused.`;

async function secretFixture(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-dataverse-secret-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  delete process.env[unsetVariable];
  process.env[emptyVariable] = '';
  process.env.MIRAGE_TEST_SET_SECRET = SECRET;
  t.after(() => {
    delete process.env[emptyVariable];
    delete process.env.MIRAGE_TEST_SET_SECRET;
  });
  return root;
}

for (const kind of ['dataverse-api', 'power-pages'])
  test(`an application whose secret variable is not set is reported once by the ${kind} runtime`, async (t) => {
    const root = await secretFixture(t);
    const source = path.join(root, 'portal');
    await fs.mkdir(path.join(source, 'web-pages', 'home'), { recursive: true });
    await fs.writeFile(
      path.join(source, 'website.yml'),
      'adx_name: Contoso\nadx_websiteid: 66666666-6666-4666-8666-666666666666\n',
    );
    await fs.writeFile(
      path.join(source, 'web-pages', 'home', 'Home.webpage.yml'),
      'adx_isroot: true\nadx_name: Home\nadx_partialurl: /\nadx_webpageid: 77777777-7777-4777-8777-777777777777\n',
    );
    const options = {
      runtime: { kind },
      ...(kind === 'power-pages' ? { sourceDir: source } : {}),
      projectRoot: root,
      stateFile: path.join(root, 'state.json'),
      watch: false,
      dataverse: secretSettings,
    };
    const sim = await createSimulator(options);
    ownedFixture(t).add(() => sim.close());
    const admin = sim.adminOrigin ?? sim.url;
    const read = async (route) => (await fetch(`${admin}/_sim/api/${route}`)).json();
    const found = async () => (await read('diagnostics')).diagnostics.filter(({ code }) => code === UNSET);
    const [entry, ...others] = await found();
    assert.deepEqual(others, []);
    assert.equal(entry.severity, 'warning');
    assert.equal(entry.message, message);
    assert.deepEqual((await read('status')).running.warnings, [message]);
    assert.deepEqual(
      (await read('preflight')).diagnostics.filter(({ code }) => code === UNSET).map((item) => item.message),
      [message],
    );

    const { origin, tenantId, csrf } = { ...(await read('status')).dataverse, csrf: (await read('status')).csrf };
    const token = (clientId, secret) =>
      fetch(`${origin}/${tenantId}/oauth2/v2.0/token`, {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: clientId,
          client_secret: secret,
          scope: `${origin}/.default`,
        }),
      });
    assert.equal((await token(APPS.set, SECRET)).status, 200);
    const refused = await token(APPS.unset, 'invented-guess');
    assert.equal(refused.status, 401);
    assert.match((await refused.json()).error_description, /^AADSTS7000215: Invalid client secret provided\./);
    assert.equal((await token(APPS.set, 'invented-guess')).status, 401);
    const log = (await read('diagnostics')).diagnostics.filter((item) => item.message === 'dataverse token refused');
    assert.deepEqual(
      log.map(({ clientId, grant, error, hint }) => ({ clientId, grant, error, hint })),
      [
        { clientId: APPS.unset, grant: 'client_credentials', error: 'AADSTS7000215', hint: message },
        { clientId: APPS.set, grant: 'client_credentials', error: 'AADSTS7000215', hint: undefined },
      ],
    );
    assert.ok(!JSON.stringify(log).includes('invented-guess'), 'no client secret is reported');

    // A secret generated in the administration ends the warning, for the running host and for preflight of its state.
    const generated = await fetch(`${admin}/_sim/api/dataverse/applications/${APPS.unset}/secrets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': csrf, origin: admin },
      body: '{}',
    });
    assert.ok(generated.ok, await generated.text());
    assert.equal((await read('status')).running.warnings, undefined);
    await sim.close();
    const { runtime, dataverse, projectRoot, stateFile } = options;
    const checked = async (more) =>
      (
        await preflight({
          runtime,
          dataverse,
          projectRoot,
          ...(kind === 'power-pages' ? { sourceDir: source } : {}),
          ...more,
        })
      ).diagnostics
        .filter(({ code }) => code === UNSET)
        .map((item) => item.message);
    const load = t.mock.method(StateStorage.prototype, 'load');
    assert.deepEqual(await checked({ stateFile }), []);
    const reads = load.mock.calls.filter(({ this: storage }) => storage.file === stateFile);
    load.mock.restore();
    assert.equal(reads.length, 1, 'pack and application diagnostics use the same saved revision');
    assert.ok(reads[0].arguments[0].sections.includes('dataverse'));
    assert.ok(!reads[0].arguments[0].sections.includes('tables'));
    assert.deepEqual(await checked({ stateFile: path.join(root, 'fresh.json') }), [message]);
    if (kind === 'power-pages') assert.deepEqual(await checked({ dataverse: { ...dataverse, enabled: false } }), []);
  });
