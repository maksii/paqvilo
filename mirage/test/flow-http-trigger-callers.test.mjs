// @test-kind contract: who may call an HTTP Request trigger and how long its caller waits (Microsoft Learn, "Add OAuth authentication for HTTP request triggers" and "Receive and respond to inbound HTTPS calls"), on one invented flow.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { hashSecret } from '../lib/dataverse-auth.mjs';
import { createSimulator } from '../server.mjs';
import { createFlowRoutes } from '../lib/sim-flow-routes.mjs';
import { createHostFlowRuns } from '../lib/flow-runs.mjs';
import { flowCallbackUrl } from '../lib/flow-triggers.mjs';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { inspectFlowTrigger } from '../lib/flow-runtime.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createScheduler, fixedClock, sequentialIds, storeScheduler } from '../lib/runtime-clock.mjs';
import { makeTemporaryDirectory, removeFixtureDirectory } from '../testing/owned-fixture.mjs';
import { serveFlowRoutes } from './support/flow-fixtures.mjs';

const FLOW = 'aaaaaaaa-1111-4111-8111-000000000001',
  APP = 'aaaaaaaa-1111-4111-8111-000000000002',
  PERSON = 'aaaaaaaa-1111-4111-8111-000000000003',
  CHILD = 'aaaaaaaa-1111-4111-8111-000000000004',
  FLOW_SERVICE = 'https://service.flow.microsoft.com/';
const reply = (runAfter = {}) => ({
  type: 'Response',
  kind: 'Http',
  runAfter,
  inputs: { statusCode: 200, body: 'ran' },
});
const request = (inputs = {}) => ({ manual: { type: 'Request', kind: 'Http', inputs: { schema: {}, ...inputs } } });

let app,
  directory,
  secret,
  answer = null;
const save = async (inputs, actions = { Reply: reply() }) => {
  const definition = { parameters: {}, triggers: request(inputs), actions };
  await fs.writeFile(
    path.join(directory, 'Workflows/flow.json'),
    JSON.stringify({ properties: { definition, connectionReferences: {} } }),
  );
  await app?.reload();
};
// Not a PAQVILO_ name: it is set for the whole file, and the toolkit refuses unknown PAQVILO_ settings in a spawned CLI.
const SECRET = `PAQ_TEST_FLOW_CALLERS_${process.pid}`;
before(async () => {
  directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-flow-callers-'));
  await fs.mkdir(path.join(directory, 'Workflows'), { recursive: true });
  await fs.writeFile(
    path.join(directory, 'Workflows/flow.json.data.xml'),
    `<Workflow WorkflowId="${FLOW}" Name="Invented flow"><StateCode>1</StateCode></Workflow>`,
  );
  secret = process.env[SECRET] = randomUUID();
  await save({});
  app = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    solutionRoots: [directory],
    projectRoot: directory,
    port: 0,
    watch: false,
    initial: { version: 1, simulator: { operations: { [`cloud-flow:${FLOW}`]: { mode: 'exported' } } } },
    dataverse: {
      enabled: true,
      tls: false,
      tds: { enabled: false },
      applications: [
        {
          appId: APP,
          displayName: 'Invented caller',
          roles: ['System Administrator'],
          secretEnvironmentVariable: SECRET,
        },
      ],
      users: [
        { domainname: 'ada.long@contoso.example', fullname: 'Ada', objectId: PERSON, roles: ['System Administrator'] },
      ],
    },
  });
});
after(async () => {
  delete process.env[SECRET];
  await app?.close();
  await removeFixtureDirectory(directory);
});

async function token(scope, grant = { grant_type: 'client_credentials' }) {
  const { origin, tenantId } = app.dataverse;
  const response = await fetch(`${origin}/${tenantId}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...grant, client_id: APP, client_secret: secret, scope }),
  });
  return (await response.json()).access_token;
}
async function callbackUrl() {
  const issued = await fetch(`${app.url}/_sim/api/flow-triggers/${FLOW}/callback-url`, {
    method: 'POST',
    headers: { 'x-sim-csrf': app.csrf },
  });
  return new URL((await issued.json()).url);
}
// `sig` replaces the signature of the URL; null removes it.
async function call(authorization, { sig } = {}) {
  const url = await callbackUrl();
  if (sig) url.searchParams.set('sig', sig);
  else if (sig === null) url.searchParams.delete('sig');
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
    body: '{}',
  });
  const text = await response.text();
  answer = text;
  if (response.status === 200) return text;
  return `${response.status} ${text.startsWith('{') ? JSON.parse(text).error.code : text}`;
}

test('a trigger open to anyone runs for its URL, one for the tenant takes a token for the flow service', async () => {
  for (const triggerAuthenticationType of [undefined, 'All']) {
    await save({ triggerAuthenticationType });
    assert.equal(await call(), 'ran');
  }
  const caller = `Bearer ${await token(FLOW_SERVICE + '/.default')}`,
    otherAudience = `Bearer ${await token(app.dataverse.origin + '/.default')}`;
  await save({ triggerAuthenticationType: 'Tenant' });
  assert.equal(await call(), '401 DirectApiAuthorizationRequired');
  assert.equal(await call('Bearer a.b.c'), '401 MISE unauthorized.');
  assert.equal(await call(otherAudience), '403 MisMatchingOAuthClaims');
  assert.equal(await call(caller), 'ran', answer);
});

// @test-kind observation: recorded on hosted flows, 2026-12-23, two runs: the query of the callback URL for each kind of caller, and a sig that a Tenant or User trigger ignores
test('the URL of a trigger for named callers has no signature, and the token alone decides', async () => {
  const caller = `Bearer ${await token(FLOW_SERVICE + '/.default')}`;
  for (const [inputs, names] of [
    [{ triggerAuthenticationType: 'All' }, ['api-version', 'sp', 'sv', 'sig']],
    [{ triggerAuthenticationType: 'Tenant' }, ['api-version']],
    [{ triggerAuthenticationType: 'User' }, ['api-version']],
  ]) {
    await save(inputs);
    assert.deepEqual([...(await callbackUrl()).searchParams.keys()], names);
    if (names.length > 1) continue;
    for (const sig of [null, 'invented']) {
      assert.equal(await call(caller, { sig }), 'ran', answer);
      assert.equal(await call(null, { sig }), '401 DirectApiAuthorizationRequired');
    }
  }
});

// @test-kind observation: recorded on hosted flows, 2026-12-23, two runs: the refusals of a callback URL by token and signature, for each kind of caller
test('a refused call gets the status, code and text of the service', async () => {
  const bearer = `Bearer ${await token(FLOW_SERVICE + '/.default')}`,
    other = `Bearer ${await token(app.dataverse.origin + '/.default')}`,
    resigned = (value) => value.replace(/[^.]+$/, (signature) => signature.split('').reverse().join('')),
    refused = (status, code, message) => ({ status, error: { code, message } }),
    MISE = '401 MISE unauthorized.',
    CLAIMS = refused(
      403,
      'MisMatchingOAuthClaims',
      'One or more claims either missing or does not match with the open authentication access control policy.',
    ),
    MISSING = refused(
      401,
      'DirectApiAuthorizationRequired',
      'The OAuth authorization scheme is required. Please add authentication scheme and try again.',
    ),
    TWO = refused(
      401,
      'DirectApiRequestHasMoreThanOneAuthorization',
      "The request has SAS authentication scheme, 'Bearer' authorization scheme or internal token scheme. Only one scheme should be used.",
    );
  const check = async (authorization, sig, expected) => {
    const summary = await call(authorization, { sig });
    if (typeof expected === 'string') assert.equal(summary, expected);
    else
      assert.deepEqual(
        { status: Number(summary.slice(0, 3)), error: JSON.parse(answer).error },
        { status: expected.status, error: expected.error },
      );
  };
  for (const inputs of [
    { triggerAuthenticationType: 'Tenant' },
    { triggerAuthenticationType: 'User', triggerAllowedUsers: PERSON },
  ]) {
    await save(inputs);
    for (const sig of [undefined, null, 'invented']) {
      await check(null, sig, MISSING);
      await check(bearer, sig, inputs.triggerAllowedUsers ? CLAIMS : 'ran');
      await check(other, sig, CLAIMS);
      await check('Bearer abc', sig, MISE);
      await check(resigned(bearer), sig, MISE);
    }
  }
  await save({ triggerAuthenticationType: 'All' });
  await check(null, undefined, 'ran');
  await check(bearer, undefined, TWO);
  await check(bearer, 'invented', TWO);
  await check(null, 'invented', refused(401, 'AuthorizationFailed', 'The authentication credentials are not valid.'));
  await check(
    null,
    null,
    refused(401, 'DirectApiAuthorizationRequired', 'The request must be authenticated only by Shared Access scheme.'),
  );
  await check(
    bearer,
    null,
    refused(
      401,
      'OAuthAccessPolicyNotFound',
      "'Authorization' header is not allowed, The OAuth authentication policy is not enabled for the workflow.",
    ),
  );
  await check('Bearer abc', undefined, MISE);
});

test('a trigger for specific users takes those users only, and the whole tenant without a list', async () => {
  const bearer = await token(FLOW_SERVICE + '/.default'),
    { oid } = JSON.parse(Buffer.from(bearer.split('.')[1], 'base64url').toString('utf8'));
  for (const [triggerAllowedUsers, expected] of [
    [`someone@contoso.example;${oid.toUpperCase()}`, 'ran'],
    [[oid], 'ran'],
    ['', 'ran'],
    [undefined, 'ran'],
    ['someone@contoso.example', '403 MisMatchingOAuthClaims'],
    [PERSON, '403 MisMatchingOAuthClaims'],
  ]) {
    await save({ triggerAuthenticationType: 'User', triggerAllowedUsers });
    assert.equal(await call('Bearer ' + bearer), expected, String(triggerAllowedUsers));
  }
  await save({ triggerAuthenticationType: 'User' });
  assert.equal(await call(), '401 DirectApiAuthorizationRequired');
});

test('the list of allowed users takes the sign-in name, the e-mail address or the object id of a person', async () => {
  await app.store.transact(() => {
    const person = app.store.tableRows('systemuser').find((row) => row.azureactivedirectoryobjectid === PERSON);
    person.internalemailaddress = 'ada@contoso.example';
    (app.store.state.dataverse.passwords ??= {})[person.systemuserid] = hashSecret(secret);
  });
  const signIn = { grant_type: 'password', username: 'ada.long@contoso.example', password: secret },
    person = 'Bearer ' + (await token(FLOW_SERVICE + '/.default', signIn));
  for (const [triggerAllowedUsers, expected] of [
    ['bo@contoso.example; Ada@contoso.example', 'ran'],
    ['ada.long@contoso.example', 'ran'],
    [PERSON, 'ran'],
    ['bo@contoso.example', '403 MisMatchingOAuthClaims'],
  ]) {
    await save({ triggerAuthenticationType: 'User', triggerAllowedUsers });
    assert.equal(await call(person), expected, triggerAllowedUsers);
  }
});

test('the caller choice never makes a trigger unsupported', () => {
  for (const inputs of [
    { triggerAuthenticationType: 'All' },
    { triggerAuthenticationType: 'Tenant' },
    { triggerAuthenticationType: 'User', triggerAllowedUsers: PERSON },
  ])
    assert.deepEqual(inspectFlowTrigger({ triggers: request(inputs) }).errors, []);
  assert.match(inspectFlowTrigger({ triggers: request({ x_other: 1 }) }).errors.join(), /input: x_other/);
});

test('closing the runtime ends the request of a caller that waits for its Response', { timeout: 60_000 }, async () => {
  await save({}, { Pause: pause(3600), Reply: reply({ Pause: ['Succeeded'] }) });
  const response = call(),
    waiting = async () => (await (await fetch(`${app.url}/_sim/api/flow-waits`)).json()).length;
  while (!(await waiting())) await new Promise(setImmediate);
  const [answered] = await Promise.all([response, app.close()]);
  assert.equal(answered, '503 FlowResponseHostClosed');
});

// ---- The time a caller waits, on a manual clock
async function waitingHost(t, actions, triggerInputs, childActions = {}) {
  const clock = fixedClock(),
    notes = [],
    store = await new DataStore({ state: emptyState(), clock, ids: sequentialIds() }).init(),
    scheduler = createScheduler({ clock, manual: true });
  storeScheduler(store, scheduler);
  t.after(() => scheduler.close());
  const connectors = createConnectorRuntime({ store, scheduler, clock }),
    definition = { triggers: request(triggerInputs), actions },
    child = { triggers: { manual: { type: 'Request', kind: 'Button' } }, actions: childActions };
  const runs = createHostFlowRuns({
    store,
    clock,
    scheduler,
    flowOf: (id) => ({ definition: id === CHILD ? child : definition, mode: 'exported', connectors }),
  });
  const api = { store, providers: { connectors }, diagnostic: (note) => notes.push(note) };
  runs.attach(api);
  t.after(() => runs.close());
  const csrf = 'invented-csrf',
    origin = await serveFlowRoutes(t, createFlowRoutes({ api, csrf: () => csrf }));
  const { url } = await flowCallbackUrl({ store, vault: runs.vault, processId: FLOW, triggerName: 'manual', origin });
  const send = (target, headers = {}) =>
    fetch(target, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });
  const waiting = async () => {
    while (!runs.list().some((run) => run.status === 'Waiting')) await new Promise(setImmediate);
  };
  const read = async (response) => ({ status: response.status, text: await response.text() });
  return {
    clock,
    scheduler,
    runs,
    notes,
    waiting,
    childFirst(ms) {
      const suspend = runs.suspend;
      t.mock.method(runs, 'suspend', async (runId, wait) => {
        if (wait.wait.kind === 'child') await scheduler.advance(ms);
        return suspend(runId, wait);
      });
    },
    callback: () => send(url).then(read),
    administer: () => send(`${origin}/_sim/api/flow-triggers/${FLOW}`, { 'x-sim-csrf': csrf }).then(read),
  };
}
const pause = (count) => ({ type: 'Wait', runAfter: {}, inputs: { interval: { count, unit: 'Second' } } });

// @test-kind observation: recorded on hosted flows, 2026-12-22, two runs: the caller of a flow that waits 40 seconds before its Response got that Response
test('the caller of a flow that waits before its Response gets the Response', async (t) => {
  for (const by of ['callback', 'administer']) {
    const host = await waitingHost(t, { Pause: pause(40), Reply: reply({ Pause: ['Succeeded'] }) });
    const response = host[by]();
    await host.waiting();
    await host.scheduler.advance(40_000);
    assert.deepEqual(await response, { status: 200, text: 'ran' }, by);
    assert.equal(host.runs.list()[0].status, 'Succeeded');
  }
});

test('the caller gets the Response of a flow whose child flow ended before the flow waited for it', async (t) => {
  const host = await waitingHost(
    t,
    {
      Child: { type: 'Workflow', inputs: { host: { workflowReferenceName: CHILD }, body: {} } },
      Reply: reply({ Child: ['Succeeded'] }),
    },
    {},
    { Pause: pause(1), Reply: { ...reply({ Pause: ['Succeeded'] }), inputs: { statusCode: 200, body: {} } } },
  );
  // The child runs to its end between the flow's call of it and the write that records the flow's wait.
  host.childFirst(1000);
  assert.deepEqual(await host.callback(), { status: 200, text: 'ran' });
  assert.deepEqual(
    host.runs.list().map((run) => run.status),
    ['Succeeded', 'Succeeded'],
  );
});

test('a caller waits 120 seconds, then gets 504 while the run goes on and its Response fails', async (t) => {
  const host = await waitingHost(t, { Pause: pause(121), Reply: reply({ Pause: ['Succeeded'] }) });
  const response = host.callback();
  await host.waiting();
  await host.scheduler.advance(120_000);
  const { status, text } = await response,
    { error, runId } = JSON.parse(text);
  assert.deepEqual([status, error.code], [504, 'ResponseTimeout']);
  assert.equal(host.runs.get(runId).status, 'Waiting');
  await host.scheduler.advance(1000);
  assert.equal(host.runs.get(runId).status, 'Failed');
});

test('a flow without a Response answers 202 at once, and one that ends without its Response when it ends', async (t) => {
  const plain = await waitingHost(t, { Pause: pause(40) });
  const accepted = await plain.callback();
  assert.deepEqual([accepted.status, JSON.parse(accepted.text).status], [202, 'Waiting']);
  const skipping = await waitingHost(t, {
    Pause: pause(40),
    Never: { type: 'If', runAfter: { Pause: ['Succeeded'] }, expression: '@equals(1, 2)', actions: { Reply: reply() } },
  });
  const response = skipping.callback();
  await skipping.waiting();
  await skipping.scheduler.advance(40_000);
  const ended = await response;
  assert.deepEqual([ended.status, JSON.parse(ended.text).status], [202, 'Succeeded']);
});

test('a runtime that issues no tokens runs the flow and says that it did not check the caller', async (t) => {
  const host = await waitingHost(t, { Reply: reply() }, { triggerAuthenticationType: 'Tenant' });
  assert.deepEqual(await host.callback(), { status: 200, text: 'ran' });
  assert.deepEqual(
    host.notes.map((note) => note.code).filter((code) => code.startsWith('FLOW_TRIGGER')),
    ['FLOW_TRIGGER_CALLER_UNCHECKED'],
  );
});
