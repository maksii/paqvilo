// @test-kind contract: simulator.applicationToken() answers a token that this runtime accepts for a registered confidential application, without showing or making a secret (docs/public-api.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimulator } from '../api.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { sourceFixture } from './fixtures/source-site.mjs';

const WORKER = '30000000-0000-4000-8000-000000000001';
const PUBLIC = '30000000-0000-4000-8000-000000000002';
const DELEGATED = '30000000-0000-4000-8000-000000000003';
const SECRET = 'invented-companion-secret-4f9c1a';
const applications = [
  {
    appId: WORKER,
    displayName: 'Contoso worker',
    roles: ['System Administrator'],
    secretEnvironmentVariable: 'PAQ_TEST_WORKER_SECRET',
  },
  { appId: PUBLIC, displayName: 'Contoso page', publicClient: true },
  { appId: DELEGATED, displayName: 'Contoso desk', allowedGrants: ['authorization_code'] },
];

async function runtime(t, dataverse = { applications }, options = {}) {
  const { root } = await sourceFixture(t, { prefix: 'paqvilo-app-token-', files: {} });
  process.env.PAQ_TEST_WORKER_SECRET = SECRET;
  t.after(() => delete process.env.PAQ_TEST_WORKER_SECRET);
  const sim = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    watch: false,
    projectRoot: root,
    stateDir: root,
    dataverse,
    ...options,
  });
  ownedFixture(t).add(() => sim.close());
  return sim;
}

const whoAmI = (sim, authorization) =>
  fetch(`${sim.dataverse.origin}/api/data/v9.2/WhoAmI`, { headers: { authorization } });
const claims = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));

test('the token signs in as the application, and no secret is read, stored or reported', async (t) => {
  const sim = await runtime(t);
  const secrets = () => JSON.stringify(sim.store.state.dataverse.applications.map((app) => app.secrets));
  const before = secrets();
  const answer = sim.applicationToken(WORKER.toUpperCase());
  assert.equal(answer.authorizationHeader, `Bearer ${answer.accessToken}`);
  assert.equal(answer.resource, sim.dataverse.origin);
  const { appid, idtyp, aud, exp } = claims(answer.accessToken);
  assert.deepEqual([appid, idtyp, aud], [WORKER, 'app', sim.dataverse.origin]);
  assert.equal(answer.expiresOn, new Date(exp * 1000).toISOString());
  const response = await whoAmI(sim, answer.authorizationHeader);
  assert.equal(response.status, 200);
  assert.match((await response.json()).UserId, /^[\da-f-]{36}$/);
  assert.equal(secrets(), before);

  const api = sim.applicationToken(WORKER, { resource: `api://${WORKER}` });
  assert.equal(claims(api.accessToken).aud, `api://${WORKER}`);

  const texts = [
    JSON.stringify(sim.status()),
    JSON.stringify(sim.store.state),
    JSON.stringify(sim.dataverse.requests()),
  ];
  for (const text of texts) {
    assert.doesNotMatch(text, new RegExp(SECRET));
    assert.ok(!text.includes(answer.accessToken));
  }
  const view = await fetch(`${sim.origin}/_sim/api/dataverse`, { headers: { 'x-sim-csrf': sim.csrf } });
  assert.equal(view.status, 200);
  assert.doesNotMatch(await view.text(), new RegExp(SECRET));
});

// @test-kind security: the bearer token of an application stays out of the traces, also when they record everything
test('no trace holds the token or the secret at level full', async (t) => {
  const sim = await runtime(t, { applications }, { trace: { level: 'full' } });
  const { accessToken, authorizationHeader } = sim.applicationToken(WORKER);
  assert.equal((await whoAmI(sim, authorizationHeader)).status, 200);
  const created = await fetch(`${sim.dataverse.origin}/api/data/v9.2/accounts`, {
    method: 'POST',
    headers: { authorization: authorizationHeader, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Traced account' }),
  });
  assert.equal(created.status, 204);
  const form = await fetch(`${sim.dataverse.origin}/${claims(accessToken).tid}/oauth2/v2.0/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: WORKER,
      client_secret: SECRET,
      scope: `${sim.dataverse.origin}/.default`,
    }),
  });
  assert.equal(form.status, 200);
  const issued = (await form.json()).access_token;
  const texts = [];
  for (const route of [
    'trace/export?format=json',
    'trace/export?format=ndjson',
    'trace/spans',
    'trace',
    'diagnostics',
  ]) {
    const answer = await fetch(`${sim.origin}/_sim/api/${route}`, { headers: { 'x-sim-csrf': sim.csrf } });
    assert.equal(answer.status, 200, route);
    texts.push(await answer.text());
  }
  assert.match(texts[0], /WhoAmI/, 'the requests are in the trace');
  assert.match(texts[0], /oauth2/);
  for (const text of texts)
    for (const hidden of [SECRET, accessToken, issued, ...[accessToken, issued].map((token) => token.split('.')[2])])
      assert.ok(!text.includes(hidden));
});

test('it refuses what the runtime does not have or the token endpoint would not give, without a secret in the text', async (t) => {
  const sim = await runtime(t);
  const refusals = [
    [['30000000-0000-4000-8000-0000000000ff'], 'DATAVERSE_APPLICATION_NOT_FOUND'],
    [[PUBLIC], 'DATAVERSE_APPLICATION_GRANT'],
    [[DELEGATED], 'DATAVERSE_APPLICATION_GRANT'],
    [[WORKER, { resource: 'https://contoso.example.invalid' }], 'DATAVERSE_RESOURCE_NOT_FOUND'],
  ];
  for (const [args, code] of refusals)
    assert.throws(
      () => sim.applicationToken(...args),
      (error) => error.code === code && !`${error.message}${error.stack}`.includes(SECRET),
    );
  assert.throws(() => sim.applicationToken(), /appId must be the client ID/);
  assert.throws(() => sim.applicationToken(WORKER, { resource: 5 }), /resource must be a string/);
  assert.throws(() => sim.applicationToken(WORKER, { scope: 'x' }), /does not know the option 'scope'/);
  await sim.close();
  assert.throws(() => sim.applicationToken(WORKER), { code: 'HostEnded' });
});

test('a runtime without the Dataverse API has no token to give', async (t) => {
  const { root } = await sourceFixture(t, {
    prefix: 'paqvilo-app-token-',
    files: { 'website.yml': 'adx_name: Contoso\nadx_websiteid: aaaaaaaa-1111-4111-8111-111111111111\n' },
  });
  const sim = await createSimulator({ sourceDir: root, watch: false, projectRoot: root, stateDir: `${root}/state` });
  ownedFixture(t).add(() => sim.close());
  assert.throws(() => sim.applicationToken(WORKER), { code: 'DATAVERSE_DISABLED' });
});
