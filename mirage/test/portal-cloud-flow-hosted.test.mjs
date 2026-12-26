// @test-kind observation: hosted session F8 (paqvilo-developer hosted-f8 evidence summary-F8.md, two agreeing runs a and b of synthetic "When Power Pages calls a flow" flows); each test names its capture group; the flows and site here are invented equivalents
// The Power Pages flow API end to end over an invented site and Solution: request shapes, the envelope, run outcomes, web
// roles and the workflow state, as the hosted captures answer them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { powerPagesFlowAnswer } from '../lib/exported-operations.mjs';
import { flowRunsOf } from '../lib/flow-runs.mjs';
import { workOf } from '../lib/work-counter.mjs';

const g = (n) => `f8000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SITE = 'F8000000-0000-4000-8000-0000000000AA';
const CONTACT = g(90);
const AUTHENTICATED = g(91);
const ANONYMOUS = g(92);
const GATED = g(93);
const CONSUMER = g(94);
const reply = (body, inputs = {}, runAfter = {}) => ({
  type: 'Response',
  kind: 'powerpages',
  runAfter,
  inputs: { statusCode: 200, body, ...inputs },
});
const broken = (runAfter = {}) => ({ type: 'Compose', inputs: "@int('invented-not-a-number')", runAfter });
// One Response for each `body` that a request can name, in the cases of a Switch.
const emptyAnswers = {
  noBody: {},
  noBodyWithHeaders: { headers: { 'x-invented': '1', 'Content-Type': 'text/plain' } },
  nullBody: { body: null },
  emptyText: { body: '' },
  emptyObject: { body: {} },
  emptyArray: { body: [] },
  number: { body: 5 },
  created: { statusCode: 201 },
  noContent: { statusCode: 204 },
  refused: { statusCode: 400 },
};
const FLOWS = {
  echo: { id: g(1), actions: { reply: reply({ kind: 'echo', body: '@triggerBody()' }) } },
  status: {
    id: g(2),
    actions: {
      reply: reply(
        { requested: "@triggerBody()?['status']" },
        { statusCode: "@int(triggerBody()?['status'])", headers: { 'x-invented-flow': 'status' } },
      ),
    },
  },
  failing: {
    id: g(3),
    actions: { broken: broken(), reply: reply({ kind: 'unreachable' }, {}, { broken: ['Succeeded'] }) },
  },
  terminate: {
    id: g(4),
    actions: {
      stop: {
        type: 'Terminate',
        inputs: { runStatus: "@triggerBody()?['runStatus']", runError: { code: 'Invented', message: 'invented stop' } },
      },
      reply: reply({ kind: 'unreachable' }, {}, { stop: ['Succeeded'] }),
    },
  },
  terminateOnly: {
    id: g(5),
    actions: {
      stop: { type: 'Terminate', inputs: { runStatus: 'Failed', runError: { code: 'Invented', message: 'invented' } } },
    },
  },
  silent: { id: g(6), actions: { done: { type: 'Compose', inputs: 'done' } } },
  text: { id: g(7), actions: { reply: reply("@concat('invented plain ', triggerBody()?['text'])") } },
  after: { id: g(8), actions: { reply: reply({ kind: 'answered' }), broken: broken({ reply: ['Succeeded'] }) } },
  gated: { id: g(9), roles: [GATED], actions: { reply: reply({ kind: 'gated' }) } },
  anonymous: { id: g(10), roles: [ANONYMOUS], actions: { reply: reply({ kind: 'anonymous' }) } },
  draft: { id: g(11), state: 0, actions: { reply: reply({ kind: 'draft' }) } },
  missing: { id: g(12), workflow: false },
  unlinked: { id: g(13), consumer: false, actions: { reply: reply({ kind: 'unlinked' }) } },
  anonymousEcho: { id: g(14), roles: [ANONYMOUS], actions: { reply: reply({ body: '@triggerBody()' }) } },
  delayedSilent: {
    id: g(15),
    actions: { wait: { type: 'Wait', inputs: { interval: { count: 5, unit: 'Minute' } } } },
  },
  openStatus: {
    id: g(17),
    roles: [AUTHENTICATED, ANONYMOUS],
    actions: { reply: reply('invented', { statusCode: "@int(triggerBody()?['status'])" }) },
  },
  openFailing: {
    id: g(18),
    roles: [AUTHENTICATED, ANONYMOUS],
    actions: { broken: broken(), reply: reply({ kind: 'unreachable' }, {}, { broken: ['Succeeded'] }) },
  },
  empties: {
    id: g(16),
    actions: {
      route: {
        type: 'Switch',
        expression: "@triggerBody()?['text']",
        runAfter: {},
        cases: Object.fromEntries(
          Object.entries(emptyAnswers).map(([name, inputs]) => [
            name,
            {
              case: name,
              actions: {
                ['reply_' + name]: {
                  type: 'Response',
                  kind: 'powerpages',
                  runAfter: {},
                  inputs: { statusCode: 200, ...inputs },
                },
              },
            },
          ]),
        ),
        default: { actions: {} },
      },
    },
  },
};

// The site records the hosted trigger-schema behaviour (observed.powerPagesFlowTriggerSchema not-enforced, hosted session F8
// envelope group) unless `triggerSchema` is null: Mirage's default is then the same.
async function hostedSite(t, { observed = null, triggerSchema = 'not-enforced', anonymousLogic = false } = {}) {
  const observations = {
    ...(triggerSchema ? { powerPagesFlowTriggerSchema: triggerSchema } : {}),
    ...observed,
  };
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'paqvilo-flow-f8-')));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const files = {
    'portal/website.yml': `adx_websiteid: ${SITE}\nadx_name: Invented flow site`,
    'portal/webrole.yml': [
      `- adx_webroleid: ${AUTHENTICATED}\n  adx_name: Authenticated Users\n  adx_authenticatedusersrole: true`,
      `- adx_webroleid: ${ANONYMOUS}\n  adx_name: Anonymous Users\n  adx_anonymoususersrole: true`,
      `- adx_webroleid: ${GATED}\n  adx_name: Invented gate`,
    ].join('\n'),
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    // Server logic that triggers a flow through Server.Connector.CloudFlow.TriggerAsync and returns the envelope.
    'portal/invented-trigger.serverlogic.yml': `adx_serverlogicid: invented-trigger\nadx_name: invented-trigger\nadx_serverlogic_adx_webrole:\n- ${anonymousLogic ? ANONYMOUS : AUTHENTICATED}`,
    'portal/invented-trigger.js':
      'async function post(){ const input = JSON.parse(Server.Context.Body); return await Server.Connector.CloudFlow.TriggerAsync(input.flowId, JSON.stringify(input.payload)); }',
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>InventedFlows</UniqueName><Version>1.0</Version></SolutionManifest></ImportExportXml>',
  };
  const trigger = {
    type: 'Request',
    kind: 'powerpages',
    inputs: {
      schema: { type: 'object', properties: { text: { type: 'string' }, num: { type: 'number' } }, required: ['text'] },
    },
  };
  for (const [name, flow] of Object.entries(FLOWS)) {
    const roles = flow.roles ?? [AUTHENTICATED];
    if (flow.consumer !== false)
      files[`portal/${name}.cloudflowconsumer.yml`] =
        `adx_cloudflowconsumerid: ${name}-consumer\nadx_name: ${name}\nadx_processid: ${flow.id}\nadx_flowapiurl: /_api/cloudflow/v1.0/trigger/${flow.id}\nadx_cloudflowconsumer_adx_webrole:\n${roles.map((role) => `- ${role}`).join('\n')}`;
    if (flow.workflow === false) continue;
    files[`solution/Workflows/${name}.json`] = JSON.stringify({
      properties: { definition: { triggers: { manual: trigger }, actions: flow.actions } },
    });
    files[`solution/Workflows/${name}.json.data.xml`] =
      `<Workflow WorkflowId="{${flow.id}}" Name="${name}"><StateCode>${flow.state ?? 1}</StateCode></Workflow>`;
  }
  // The consumer whose own id is CONSUMER (not a process id) points at the echo flow.
  files['portal/consumer-id.cloudflowconsumer.yml'] =
    `adx_cloudflowconsumerid: ${CONSUMER}\nadx_name: consumer-id\nadx_processid: ${FLOWS.echo.id}\nadx_flowapiurl: /_api/cloudflow/v1.0/trigger/${FLOWS.echo.id}\nadx_cloudflowconsumer_adx_webrole:\n- ${AUTHENTICATED}`;
  for (const [name, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), body);
  }
  const app = await createSimulator({
    sourceDir: path.join(dir, 'portal'),
    solutionRoots: [path.join(dir, 'solution')],
    port: 0,
    watch: false,
    ...(Object.keys(observations).length
      ? { observed: { evidence: 'Invented site: hosted session F8 envelope group', ...observations } }
      : {}),
    initial: {
      version: 1,
      tables: { contact: [{ contactid: CONTACT, fullname: 'Invented Visitor', statecode: 0 }] },
      mappings: { contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' } },
      permissions: [],
      settings: { permissionMode: 'enforce' },
      plugins: [],
      simulator: { mode: 'local', pageMode: 'local', endpoints: [] },
    },
  });
  ownedFixture(t).add(() => app.close());
  const signedIn = app.signIn(CONTACT).cookieHeader;
  const post = (
    id,
    body,
    {
      cookie = signedIn,
      token = app.csrf,
      ajax = true,
      type = 'application/json',
      method = 'POST',
      version = 'v1.0',
    } = {},
  ) =>
    fetch(`${app.url}/_api/cloudflow/${version}/trigger/${id}`, {
      method,
      headers: {
        'content-type': type,
        accept: '*/*',
        ...(cookie ? { cookie } : {}),
        ...(token ? { __RequestVerificationToken: token } : {}),
        ...(ajax ? { 'x-requested-with': 'XMLHttpRequest' } : {}),
      },
      ...(method === 'GET' ? {} : { body }),
    });
  const runs = (flow) =>
    app.store.tableRows('flowrun').filter((row) => String(row.workflowid).toLowerCase() === flow.id.toLowerCase());
  return { app, post, runs, signedIn };
}
const event = (value) => JSON.stringify({ eventData: JSON.stringify(value) });
const upstream = /^The server did not receive a response from an upstream server\. Request tracking id '([^']+)'\.$/;
async function flowError(response) {
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  return response.json();
}
async function upstreamRun(response, runs) {
  assert.equal(response.status, 400);
  const body = await flowError(response);
  assert.equal(body.ErrorCode, 'IncorrectPayload');
  const runId = upstream.exec(body.Message)?.[1];
  assert.ok(runId, body.Message);
  const run = runs.find((row) => row.flowrunid === runId);
  assert.ok(run, `the message names the run ${runId}`);
  return run;
}

// @test-kind observation: sl-dec21 flow-sizes, two signed-in demo runs with a short response and padded eventData
test('the flow JSON limit counts the entire decoded request, before looking up or dispatching the flow', async (t) => {
  const { post, runs } = await hostedSite(t);
  const flow = FLOWS.text;
  const padded = (size, character) =>
    event({ text: 'hello', padding: character.repeat(size - event({ text: 'hello', padding: '' }).length) });
  const limit = 2 ** 21;
  const large = padded(limit + 1, 'x');
  const refused = await post(flow.id, large);
  assert.equal(refused.status, 500);
  assert.equal(refused.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.match(await refused.text(), /<html/i);
  assert.equal(runs(flow).length, 0);
  const formBody = (padding) =>
    new URLSearchParams({ eventData: JSON.stringify({ text: 'hello', padding }) }).toString();
  const form = formBody('x'.repeat(20_000_000 - formBody('').length));
  for (const answer of [
    await post(flow.id, padded(limit, 'x')),
    await post(flow.id, padded(1100000, 'é')),
    await post(flow.id, form, { type: 'application/x-www-form-urlencoded' }),
  ])
    assert.deepEqual([answer.status, await answer.text()], [200, 'invented plain hello']);
  assert.equal(runs(flow).length, 3);
  assert.ok(
    runs(flow).every((run) => run.status === 'Succeeded'),
    'a short reply leaves no failed run',
  );
});

// F8 request and envelope groups: shell.ajaxSafePost's form body and a JSON eventData string; the flow receives siteId,
// siteUrl and userId first, the schema is not enforced, and a 200 Response passes through as text/html.
test('an eventData string runs the flow with siteId, siteUrl and userId, unvalidated, and its 200 body passes through', async (t) => {
  const { app, post } = await hostedSite(t);
  const identity = { siteId: SITE.toLowerCase(), siteUrl: new URL(app.url).origin, userId: CONTACT };
  const form = await post(
    FLOWS.echo.id,
    new URLSearchParams({ eventData: JSON.stringify({ text: 'invented form', num: 4 }) }).toString(),
    { type: 'application/x-www-form-urlencoded; charset=UTF-8' },
  );
  assert.equal(form.status, 200);
  assert.equal(form.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(form.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
  assert.equal(form.headers.get('pragma'), 'no-cache');
  assert.equal(form.headers.get('expires'), '-1');
  const text = await form.text();
  assert.deepEqual(JSON.parse(text), { kind: 'echo', body: { ...identity, text: 'invented form', num: 4 } });
  assert.deepEqual(Object.keys(JSON.parse(text).body), ['siteId', 'siteUrl', 'userId', 'text', 'num']);
  for (const sent of [{ num: 1 }, { text: 'invented type', num: 'abc' }, { text: 'invented extra', extra: true }, {}]) {
    const response = await post(FLOWS.echo.id, event(sent));
    assert.equal(response.status, 200, JSON.stringify(sent));
    assert.deepEqual(JSON.parse(await response.text()).body, { ...identity, ...sent });
  }
  // Injected values win over same-named event data.
  const spoofed = await post(FLOWS.echo.id, event({ text: 'invented', userId: 'invented-other' }));
  assert.equal(JSON.parse(await spoofed.text()).body.userId, CONTACT);
  // A string body is sent raw; the id matches in any case, with a trailing slash, under any version segment.
  const plain = await post(FLOWS.text.id, event({ text: 'x' }));
  assert.deepEqual([plain.status, await plain.text()], [200, 'invented plain x']);
  for (const [id, version] of [
    [FLOWS.echo.id.toUpperCase(), 'v1.0'],
    [`${FLOWS.echo.id}/`, 'v1.0'],
    [FLOWS.echo.id, 'v2.0'],
  ])
    assert.equal((await post(id, event({ text: 'invented' }), { version })).status, 200, `${version} ${id}`);
});

// @test-kind contract: Paqvilo's own cost of a flow run: it does not grow with the rows it does not touch. Counted, never timed.
test('a flow run started by the portal copies no state, and a failed one keeps its history', async (t) => {
  const { app, post, runs } = await hostedSite(t);
  assert.equal((await post(FLOWS.text.id, event({ text: 'first' }))).status, 200);
  await app.settle();
  const before = workOf(app.store).stateCopies;
  assert.equal((await post(FLOWS.text.id, event({ text: 'x' }))).status, 200);
  assert.equal((await post(FLOWS.failing.id, event({ text: 'x' }))).status, 400);
  await app.settle();
  assert.equal(workOf(app.store).stateCopies, before);
  assert.deepEqual(
    runs(FLOWS.failing).map((run) => run.status),
    ['Failed'],
  );
});

// @test-kind contract: the flow runs with what was sent, as recorded (the test above); Mirage tells the developer, once per flow and cause, what does not fit the trigger
test('a flow that runs with input its trigger schema refuses is reported once per cause', async (t) => {
  const { app, post, runs } = await hostedSite(t, { triggerSchema: null });
  for (const sent of [{ num: 1 }, { num: 1 }, { text: 'invented type', num: 'abc' }, { text: 'invented', num: 2 }])
    assert.equal((await post(FLOWS.echo.id, event(sent))).status, 200, JSON.stringify(sent));
  assert.equal(runs(FLOWS.echo).length, 4);
  const diagnostics = await (
    await fetch(`${app.url}/__sim/api/diagnostics`, { headers: { 'x-sim-csrf': app.csrf } })
  ).json();
  const entries = (Array.isArray(diagnostics) ? diagnostics : (diagnostics.diagnostics ?? [])).filter(
    (entry) => entry.code === 'FLOW_TRIGGER_SCHEMA_MISMATCH',
  );
  assert.deepEqual(
    entries.map(({ severity, count, message }) => [severity, count, /text|num/.exec(message)?.[0]]),
    [
      ['warning', 2, 'text'],
      ['warning', 1, 'num'],
    ],
  );
  for (const entry of entries) assert.ok(entry.flow, 'the finding names the flow');
});

// @test-kind contract: observed.powerPagesFlowTriggerSchema enforced refuses a Power Pages trigger input that its declared schema refuses and reports FLOW_TRIGGER_SCHEMA_ENFORCED, naming the hosted behaviour (the flow runs with what was sent) and the setting
test('with an enforced schema a Power Pages trigger input the declared schema refuses fails the run before any action and is reported', async (t) => {
  const { app, post, runs } = await hostedSite(t, { triggerSchema: 'enforced' });
  for (const sent of [{ num: 1 }, { text: 'invented type', num: 'abc' }, {}]) {
    const response = await post(FLOWS.echo.id, event(sent));
    assert.equal(response.status, 400, JSON.stringify(sent));
    assert.equal((await flowError(response)).ErrorCode, 'IncorrectPayload', JSON.stringify(sent));
  }
  // Each refused run fails before its first action (no Response answered it).
  assert.deepEqual(
    runs(FLOWS.echo).map((run) => [run.status, run.errorcode]),
    [
      ['Failed', 'InvalidRequest'],
      ['Failed', 'InvalidRequest'],
      ['Failed', 'InvalidRequest'],
    ],
  );
  const accepted = await post(FLOWS.echo.id, event({ text: 'invented', num: 2 }));
  assert.equal(accepted.status, 200);
  const diagnostics = await (
    await fetch(`${app.url}/__sim/api/diagnostics`, { headers: { 'x-sim-csrf': app.csrf } })
  ).json();
  const entries = (Array.isArray(diagnostics) ? diagnostics : (diagnostics.diagnostics ?? [])).filter(
    (entry) => entry.code === 'FLOW_TRIGGER_SCHEMA_ENFORCED',
  );
  assert.equal(entries.length, 3);
  for (const entry of entries) {
    assert.equal(entry.severity, 'warning');
    assert.match(entry.message, /observed\.powerPagesFlowTriggerSchema/);
  }
});

// F8 envelope group: raw JSON without eventData, eventData as an object and an empty body run the flow, whose Response
// action fails (run Failed); the caller gets 400 with the upstream message and the run id.
test('a body without an eventData string runs the flow, which fails at its Response', async (t) => {
  const { post, runs } = await hostedSite(t);
  for (const body of [JSON.stringify({ text: 'invented raw' }), JSON.stringify({ eventData: { text: 'x' } }), '']) {
    const run = await upstreamRun(await post(FLOWS.echo.id, body), runs(FLOWS.echo));
    assert.deepEqual([run.status, run.errorcode], ['Failed', 'ActionFailed'], body);
  }
  // A flow without a Response still answers 202 Default.
  const silent = await post(FLOWS.silent.id, '');
  assert.equal(silent.status, 202);
  assert.deepEqual(await flowError(silent), { ErrorCode: '0000000B', Message: 'Default' });
});

// @test-kind observation+security: hosted session F8 envelope group (two runs): the request filters refuse before any run, with the platform's 500 error page; an eventData string that is not JSON answers an empty 500; the refusal keeps the flow from running
test('requests without the anti-forgery token or X-Requested-With, or with a body that does not parse, do not run the flow', async (t) => {
  const { post, runs } = await hostedSite(t);
  const body = event({ text: 'invented refused' });
  for (const [label, response] of [
    ['no token', await post(FLOWS.echo.id, body, { token: null })],
    ['invalid token', await post(FLOWS.echo.id, body, { token: 'invented-token' })],
    ['no X-Requested-With', await post(FLOWS.echo.id, body, { ajax: false })],
    ['body not JSON', await post(FLOWS.echo.id, '{not json')],
  ]) {
    assert.equal(response.status, 500, label);
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8', label);
    assert.match(await response.text(), /<title>We're sorry, but something went wrong \(500\)<\/title>/, label);
  }
  const invalid = await post(FLOWS.echo.id, JSON.stringify({ eventData: '{not json' }));
  assert.deepEqual([invalid.status, invalid.headers.get('content-type'), await invalid.text()], [500, null, '']);
  assert.equal(runs(FLOWS.echo).length, 0, 'no refused request started a run');
  for (const method of ['GET', 'PUT']) {
    const other = await post(FLOWS.echo.id, body, { method });
    assert.deepEqual([other.status, await other.text()], [404, ''], method);
  }
});

// F8 envelope and roles groups: unknown, malformed, braced, consumer and other site's ids, and no id.
test('an id that is not a consumer process id of this site answers IncorrectFlowId; no id answers 9004010A', async (t) => {
  const { post } = await hostedSite(t);
  for (const id of [g(999), 'not-a-guid', `{${FLOWS.echo.id}}`, CONSUMER, FLOWS.unlinked.id]) {
    const response = await post(id, event({ text: 'invented' }));
    assert.equal(response.status, 404, id);
    assert.deepEqual(await flowError(response), { ErrorCode: '00000005', Message: 'IncorrectFlowId' }, id);
  }
  const none = await post('', event({ text: 'invented' }));
  assert.equal(none.status, 400);
  assert.deepEqual(await flowError(none), {
    error: { code: '9004010A', message: 'An unexpected error occurred while processing the request' },
  });
});

// @test-kind observation: hosted session F8 status group and a second recording of the Response statuses of 2026-12-24, two runs each: the Response status table; custom Response headers are dropped. A 205 answered "Content length mismatch" in two of its eight reads, and only after about two minutes.
test('a Response status maps to the flow API answer and its headers are dropped', async (t) => {
  const { post, runs } = await hostedSite(t);
  const ok = await post(FLOWS.status.id, event({ status: 200 }));
  assert.deepEqual(
    [ok.status, ok.headers.get('x-invented-flow'), JSON.parse(await ok.text())],
    [200, null, { requested: 200 }],
  );
  const same = (statuses, ErrorCode, Message) =>
      Object.fromEntries(statuses.map((status) => [status, [status, { ErrorCode, Message }]])),
    badGateway = [400, { ErrorCode: 'IncorrectPayload', Message: 'BadGateway' }];
  const expected = {
    ...same([201, 202, 203, 206, 207, 299], '0000000B', 'Default'),
    205: badGateway,
    ...same([400, 401, 405, 408, 409, 410, 418, 422, 429, 451, 499], '00000006', 'IncorrectPayload'),
    403: [403, { ErrorCode: '0000000A', Message: 'FlowAccessDenied' }],
    404: [404, { ErrorCode: '00000008', Message: 'FlowNotFound' }],
    500: badGateway,
    502: badGateway,
    503: badGateway,
    504: [400, { ErrorCode: 'IncorrectPayload', Message: 'Content length mismatch' }],
    ...same([501, 505, 599], '00000007', 'ServerError'),
  };
  for (const [status, [answered, body]] of Object.entries(expected)) {
    const response = await post(FLOWS.status.id, event({ status: Number(status) }));
    assert.equal(response.status, answered, status);
    assert.equal(response.headers.get('x-invented-flow'), null, status);
    assert.deepEqual(await flowError(response), body, status);
  }
  const empty = await post(FLOWS.status.id, event({ status: 204 }));
  assert.deepEqual([empty.status, await empty.text()], [204, '']);
  assert.ok(
    runs(FLOWS.status).every((run) => run.status === 'Succeeded'),
    'the change of status is made after the run',
  );
  // A computed 302 cannot answer: the Response action fails and the run with it.
  const redirect = await upstreamRun(await post(FLOWS.status.id, event({ status: 302 })), runs(FLOWS.status));
  assert.equal(redirect.status, 'Failed');
});

// @test-kind observation: cloud flows with a Response without a body, called by a signed-in visitor of a Power Pages site, recorded 2026-12-24, two runs
test('a Response without a body answers the page nothing, and no content type', async (t) => {
  const { post, runs } = await hostedSite(t);
  const answer = async (text) => {
    const response = await post(FLOWS.empties.id, event({ text }));
    assert.equal(response.headers.get('x-invented'), null, text);
    return [response.status, response.headers.get('content-type'), await response.text()];
  };
  for (const name of ['noBody', 'noBodyWithHeaders', 'nullBody', 'emptyText'])
    assert.deepEqual(await answer(name), [200, null, ''], name);
  const html = 'text/html; charset=utf-8';
  assert.deepEqual(await answer('emptyObject'), [200, html, '{}']);
  assert.deepEqual(await answer('emptyArray'), [200, html, '[]']);
  assert.deepEqual(await answer('number'), [200, html, '5']);
  const [status, , created] = await answer('created');
  assert.deepEqual([status, JSON.parse(created)], [201, { ErrorCode: '0000000B', Message: 'Default' }]);
  assert.deepEqual(await answer('noContent'), [204, null, '']);
  const refused = await post(FLOWS.empties.id, event({ text: 'refused' }));
  assert.equal(refused.status, 400);
  assert.deepEqual(await flowError(refused), {
    ErrorCode: 'IncorrectPayload',
    Message: 'The response is not in a JSON format.',
  });
  // No case of the Switch matches, so no Response runs.
  await upstreamRun(await post(FLOWS.empties.id, event({ text: 'other' })), runs(FLOWS.empties));
});

// F8 outcomes group, with the run statuses of flowruns-final.
test('a run that ends without answering its Response answers 400 with its run id; without a Response 202 Default', async (t) => {
  const { post, runs } = await hostedSite(t);
  const failed = await upstreamRun(await post(FLOWS.failing.id, event({ text: 'x' })), runs(FLOWS.failing));
  assert.equal(failed.status, 'Failed');
  for (const [runStatus, ended] of [
    ['Failed', 'Failed'],
    ['Succeeded', 'Succeeded'],
    ['Cancelled', 'Cancelled'],
  ]) {
    const run = await upstreamRun(await post(FLOWS.terminate.id, event({ runStatus })), runs(FLOWS.terminate));
    assert.equal(run.status, ended, runStatus);
  }
  for (const flow of [FLOWS.silent, FLOWS.terminateOnly]) {
    const response = await post(flow.id, event({ text: 'x' }));
    assert.equal(response.status, 202);
    assert.deepEqual(await flowError(response), { ErrorCode: '0000000B', Message: 'Default' });
  }
  assert.equal(runs(FLOWS.terminateOnly)[0].status, 'Failed');
  const after = await post(FLOWS.after.id, event({ text: 'x' }));
  assert.deepEqual([after.status, JSON.parse(await after.text())], [200, { kind: 'answered' }]);
  assert.equal(runs(FLOWS.after)[0].status, 'Failed', 'a failure after the Response still fails the run');
});

// F8 roles and anonymous groups: a signed-in visitor holds Authenticated Users but not Anonymous Users.
test('web roles: MissingPermissions for a role not held; Anonymous Users applies only to anonymous visitors', async (t) => {
  const { post } = await hostedSite(t);
  const missing = { ErrorCode: '00000003', Message: 'MissingPermissions' };
  for (const flow of [FLOWS.gated, FLOWS.anonymous]) {
    const response = await post(flow.id, event({ text: 'invented' }));
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
    assert.deepEqual(await flowError(response), missing);
  }
  for (const [flow, version] of [
    [FLOWS.echo, 'v1.0'],
    [FLOWS.gated, 'v1.0'],
    [FLOWS.echo, 'v2.0'],
  ]) {
    const response = await post(flow.id, event({ text: 'invented' }), { cookie: null, version });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('cache-control'), 'private');
    assert.deepEqual(await flowError(response), missing);
  }
  const anonymous = await post(FLOWS.anonymous.id, event({ text: 'invented' }), { cookie: null });
  assert.deepEqual([anonymous.status, JSON.parse(await anonymous.text())], [200, { kind: 'anonymous' }]);
  const unknown = await post(g(999), event({ text: 'invented' }), { cookie: null });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.headers.get('cache-control'), 'private');
});

// @test-kind observation+contract: hosted session F8 disabled-off and disabled-deleted groups (paqvilo-developer hosted-f8 summary-F8.md, both runs): an inactive workflow and a consumer whose workflow is gone; explicit local activation (Paqvilo design, mirage/docs/operations.md Activation) runs the Draft export
test('an inactive workflow answers FlowDisabled; a consumer without its workflow answers FlowNotFound', async (t) => {
  const { app, post, runs } = await hostedSite(t);
  const disabled = await post(FLOWS.draft.id, event({ text: 'invented' }));
  assert.equal(disabled.status, 400);
  assert.deepEqual(await flowError(disabled), { ErrorCode: '00000002', Message: 'FlowDisabled' });
  assert.equal(runs(FLOWS.draft).length, 0);
  const operation = (body) =>
    fetch(app.url + '/__sim/api/operations/' + encodeURIComponent('cloud-flow:draft-consumer'), {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
      body: JSON.stringify(body),
    });
  // A local mock answers for the flow without reading its definition: the export's Draft state does not apply.
  assert.equal((await operation({ mode: 'mock', status: 200, body: { kind: 'mocked' } })).status, 200);
  const mocked = await post(FLOWS.draft.id, event({ text: 'invented' }));
  assert.deepEqual([mocked.status, JSON.parse(await mocked.text())], [200, { kind: 'mocked' }]);
  const activated = await fetch(`${app.url}/__sim/api/operations/${encodeURIComponent('cloud-flow:draft-consumer')}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
    body: JSON.stringify({ mode: 'exported', activation: 'local-enabled' }),
  });
  assert.equal(activated.status, 200, await activated.text());
  const local = await post(FLOWS.draft.id, event({ text: 'invented' }));
  assert.deepEqual([local.status, JSON.parse(await local.text())], [200, { kind: 'draft' }]);
  const deleted = await post(FLOWS.missing.id, event({ text: 'invented' }));
  assert.equal(deleted.status, 404);
  assert.deepEqual(await flowError(deleted), { ErrorCode: '00000008', Message: 'FlowNotFound' });
});

// @test-kind observation+contract: hosted session F8 request group (paqvilo-developer hosted-f8 summary-F8.md, two runs): the flow's siteId is the site's portal id (Microsoft.Dynamic365.Portal.id, the admin-center id), not the website record id; a site records it as observed.portalId (mirage/docs/configuration.md), and without it Mirage uses the website id
test('observed.portalId is the page Portal.id and the flow siteId; without it both are the website id', async (t) => {
  const PORTAL = 'F8000000-0000-4000-8000-0000000000BB';
  const { app, post } = await hostedSite(t, {
    observed: { portalId: PORTAL, evidence: 'Invented site: hosted session F8 request group' },
  });
  const flow = await post(FLOWS.echo.id, event({ text: 'invented' }));
  assert.equal(JSON.parse(await flow.text()).body.siteId, PORTAL.toLowerCase());
  const page = await (await fetch(app.url + '/')).text();
  assert.ok(page.includes(`"id":"${PORTAL.toLowerCase()}"`), 'the page client object carries the observed portal id');
  const plain = await hostedSite(t);
  const home = await (await fetch(plain.app.url + '/')).text();
  assert.ok(home.includes(`"id":"${SITE.toLowerCase()}"`), 'without it, the website id');
  assert.equal(
    JSON.parse(await (await plain.post(FLOWS.echo.id, event({ text: 'x' }))).text()).body.siteId,
    SITE.toLowerCase(),
  );
});

// @test-kind contract: observed.portalId is validated as a GUID (mirage/lib/project-config.mjs, docs/configuration.md)
test('observed.portalId takes a GUID', async () => {
  const { observedConfig } = await import('../lib/project-config.mjs');
  assert.deepEqual(
    observedConfig({ portalId: 'F8000000-0000-4000-8000-0000000000BB', evidence: 'Invented evidence' }),
    {
      portalId: 'f8000000-0000-4000-8000-0000000000bb',
    },
  );
  for (const portalId of ['not-a-guid', '{f8000000-0000-4000-8000-0000000000bb}', 42])
    assert.throws(() => observedConfig({ portalId, evidence: 'Invented evidence' }), /portalId must be a GUID/);
  assert.doesNotThrow(() => observedConfig({ portalId: 'f8000000-0000-4000-8000-0000000000bb' }));
});

async function enableTrigger(app, cookie) {
  const exported = await fetch(
    app.url + '/__sim/api/operations/' + encodeURIComponent('server-logic:invented-trigger'),
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
      body: JSON.stringify({ mode: 'exported' }),
    },
  );
  assert.equal(exported.status, 200, await exported.text());
  return async (flowId, payload, raw = false) => {
    const response = await fetch(app.url + '/_api/serverlogics/invented-trigger', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cookie ? { cookie } : {}),
        __RequestVerificationToken: app.csrf,
      },
      body: JSON.stringify({ flowId, payload }),
    });
    if (raw) return response;
    // The answer hides the cause, as on the portal; the diagnostics name it.
    if (response.status !== 200) {
      const diagnostics = await fetch(app.url + '/__sim/api/diagnostics', { headers: { 'x-sim-csrf': app.csrf } });
      assert.fail(`${response.status} ${await response.text()}\n${(await diagnostics.text()).slice(0, 4000)}`);
    }
    const envelope = JSON.parse((await response.json()).data);
    return typeof envelope === 'string' ? JSON.parse(envelope) : envelope;
  };
}

// @test-kind observation: sl-dec21 payload, demo TriggerAsync with 2,200,000 and 2,500,000 characters of ASCII padding
test('a large TriggerAsync payload can finish the flow but time out the calling script', async (t) => {
  const padded = (n) => ({ text: 'example', padding: 'a'.repeat(n) });
  const large = padded(2500000);
  const { app, runs, signedIn } = await hostedSite(t, {
    observed: {
      serverLogicResponse: 'hosted',
      serverLogicTimeout: { seconds: 120, flowPayloadBytes: Buffer.byteLength(JSON.stringify(large)) },
    },
  });
  const trigger = await enableTrigger(app, signedIn);
  const flow = FLOWS.text;
  const normal = await trigger(flow.id, padded(2200000));
  assert.equal(normal.StatusCode, 200);
  const response = await trigger(flow.id, large, true);
  assert.equal(response.status, 400);
  const result = await response.json();
  assert.equal(result.error, 'Script execution timed out after 120 seconds');
  assert.equal(result.success, false);
  assert.equal(result.serverLogicName, 'invented-trigger');
  assert.deepEqual(
    runs(flow).map((row) => row.status),
    ['Succeeded', 'Succeeded'],
  );
});

// @test-kind observation+security: the run history of a flow that a visitor called from the page, recorded 2026-12-24, two runs: userId is the zero GUID. For TriggerAsync https://olashyn.dev/server-logic-cloud-flows/ reports the same; that path is not recorded. Caller data must never override the injected identity.
test('anonymous flow requests replace a supplied userId with the zero GUID on both paths', async (t) => {
  const { app, post, runs } = await hostedSite(t, { anonymousLogic: true });
  const trigger = await enableTrigger(app, null);
  const payload = { text: 'invented', userId: CONTACT, MixedCase: true, Count: 3 };
  const expected = {
    ...payload,
    userId: '00000000-0000-0000-0000-000000000000',
    siteId: SITE.toLowerCase(),
    siteUrl: new URL(app.url).origin,
  };
  const direct = await post(FLOWS.anonymousEcho.id, event(payload), { cookie: null });
  assert.equal(direct.status, 200);
  assert.deepEqual((await direct.json()).body, expected);
  const bridged = await trigger(FLOWS.anonymousEcho.id, payload);
  assert.equal(bridged.StatusCode, 200);
  assert.deepEqual(JSON.parse(bridged.Body).body, expected);
  const refused = await trigger(FLOWS.echo.id, payload);
  assert.equal(refused.StatusCode, 403);
  // The hosted envelope of a refusal has no body: the reason is its phrase.
  assert.deepEqual([refused.Body, refused.ReasonPhrase, refused.ServerError], [null, 'MissingPermissions', true]);
  assert.equal(runs(FLOWS.echo).length, 0);
});

// @test-kind compatibility: https://learn.microsoft.com/power-pages/configure/cloud-flow-integration describes 202 without a Response. https://olashyn.dev/server-logic-cloud-flows/ reports immediate acceptance via TriggerAsync.
test('a delayed flow without a Response answers 202 on both paths without registering a response waiter', async (t) => {
  const { app, post, signedIn, runs } = await hostedSite(t);
  const trigger = await enableTrigger(app, signedIn);
  const wait = t.mock.method(flowRunsOf(app.store), 'awaitResponse', async () => ({ status: 'TimedOut' }));
  const direct = await post(FLOWS.delayedSilent.id, event({ text: 'invented' }));
  assert.equal(direct.status, 202);
  assert.deepEqual(await flowError(direct), { ErrorCode: '0000000B', Message: 'Default' });
  const bridged = await trigger(FLOWS.delayedSilent.id, { text: 'invented' });
  assert.deepEqual([bridged.StatusCode, bridged.IsSuccessStatusCode, bridged.Body], [202, true, '']);
  assert.equal(wait.mock.callCount(), 0);
  assert.deepEqual(
    runs(FLOWS.delayedSilent).map((run) => run.status),
    ['Waiting', 'Waiting'],
  );
});

// @test-kind observation: hosted session F8 outcomes and envelope groups (paqvilo-developer hosted-f8 summary-F8.md, two runs) through Server.Connector.CloudFlow.TriggerAsync: the envelope carries the flow API's answer, so a Terminate Succeeded before the Response is a 400, not a success; the server-logic route and envelope are Paqvilo's local bridge
test('CloudFlow.TriggerAsync answers what the flow API answers, including a run that ended without its Response', async (t) => {
  const { app, signedIn } = await hostedSite(t);
  const trigger = await enableTrigger(app, signedIn);
  const unanswered = await trigger(FLOWS.terminate.id, { runStatus: 'Succeeded' });
  assert.deepEqual([unanswered.StatusCode, unanswered.IsSuccessStatusCode], [400, false]);
  assert.equal(JSON.parse(unanswered.Body).ErrorCode, 'IncorrectPayload');
  assert.match(JSON.parse(unanswered.Body).Message, upstream);
  const echoed = await trigger(FLOWS.echo.id, { text: 'invented bridge' });
  assert.equal(echoed.StatusCode, 200);
  assert.deepEqual(JSON.parse(echoed.Body).body, {
    siteId: SITE.toLowerCase(),
    siteUrl: new URL(app.url).origin,
    userId: CONTACT,
    text: 'invented bridge',
  });
  const silent = await trigger(FLOWS.silent.id, {});
  assert.deepEqual([silent.StatusCode, silent.IsSuccessStatusCode, silent.Body], [202, true, '']);
});

// @test-kind observation: a flow with the Anonymous Users role, called by a visitor who is not signed in and by a contact, recorded 2026-12-24, two runs
test('a visitor may keep an answer with an ErrorCode in a private cache; a contact may keep none', async (t) => {
  const { post } = await hostedSite(t);
  const cacheOf = async (flow, input, options) => {
    const response = await post(flow.id, event(input), options);
    return ['cache-control', 'pragma', 'expires'].map((name) => response.headers.get(name));
  };
  const never = ['no-cache, no-store, must-revalidate', 'no-cache', '-1'],
    visitor = { cookie: null };
  for (const status of [200, 204]) assert.deepEqual(await cacheOf(FLOWS.openStatus, { status }, visitor), never);
  for (const status of [201, 299, 400, 403, 404, 500, 501, 504]) {
    assert.deepEqual(await cacheOf(FLOWS.openStatus, { status }, visitor), ['private', null, null], String(status));
    assert.deepEqual(await cacheOf(FLOWS.openStatus, { status }), never, String(status));
  }
  assert.deepEqual(await cacheOf(FLOWS.openFailing, {}, visitor), ['private', null, null]);
  assert.deepEqual(await cacheOf(FLOWS.openFailing, {}), never);
});

// @test-kind unproven: inferred, not captured: a data pack's cloud-flow handler that does not answer within its 120 s is assumed to answer as a flow past the limit
test('a pack handler past its limit answers BadGateway', () => {
  assert.deepEqual(
    powerPagesFlowAnswer({ error: Object.assign(new Error('late'), { status: 504, code: 'PackHandlerTimeout' }) }),
    {
      status: 400,
      error: { ErrorCode: 'IncorrectPayload', Message: 'BadGateway' },
    },
  );
});
