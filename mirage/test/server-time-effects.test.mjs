// @test-kind contract: what follows the server time of a running host, and what keeps the time of the computer (mirage/docs/time.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { storeScheduler } from '../lib/runtime-clock.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { adminCaller, startAdminHosts } from './support/admin-hosts.mjs';
import { accessToken, inventedSecret } from './support/signed-in-dataverse.mjs';

const HOUR = 3_600_000;
const START = '2026-03-02T08:30:00.000Z';
const FLOW = '77777777-7777-4777-8777-0000000000b7';
const APP = '10000000-0000-4000-8000-0000000000d1';
const SECRET = 'SIM_TIME_EFFECTS_SECRET';
const PERSON = 'c3000000-0000-4000-8000-000000000072';
const definition = {
  triggers: {
    hourly: { type: 'Recurrence', recurrence: { frequency: 'Hour', interval: 1, startTime: '2026-01-01T00:00:00Z' } },
  },
  actions: { Note: { type: 'Compose', runAfter: {}, inputs: "@utcNow('yyyy-MM-ddTHH:mm')" } },
};

const waiting = {
  triggers: {
    daily: { type: 'Recurrence', recurrence: { frequency: 'Day', interval: 1, startTime: '2026-01-01T10:00:00Z' } },
  },
  actions: { Pause: { type: 'Wait', runAfter: {}, inputs: { interval: { count: 3, unit: 'Hour' } } } },
};

/** An organization with one flow that runs each hour; `start(options)` starts it again on the same state. */
async function organization(t, flow = definition) {
  inventedSecret(t, SECRET);
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'time-effects-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries({
    'Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    'Workflows/hourly.json': JSON.stringify({ properties: { definition: flow } }),
    'Workflows/hourly.json.data.xml': `<Workflow WorkflowId="{${FLOW}}" Name="Hourly"><Category>5</Category><StateCode>1</StateCode></Workflow>`,
  })) {
    await fs.mkdir(path.dirname(path.join(root, 'solution', name)), { recursive: true });
    await fs.writeFile(path.join(root, 'solution', name), text);
  }
  let sim = null;
  ownedFixture(t).add(() => sim?.close());
  const settings = (options) => ({
    runtime: { kind: 'dataverse-api' },
    projectRoot: root,
    solutionRoots: [path.join(root, 'solution')],
    stateFile: path.join(root, 'state', 'state.json'),
    port: 0,
    watch: false,
    dataverse: {
      enabled: true,
      tls: false,
      tds: { enabled: false },
      applications: [
        { appId: APP, displayName: 'Client', secretEnvironmentVariable: SECRET, roles: ['System Administrator'] },
      ],
      ...options.dataverse,
    },
    ...(options.time ? { time: options.time } : {}),
  });
  return {
    root,
    settings,
    close: () => sim?.close(),
    async start(options = {}) {
      await sim?.close();
      sim = await createSimulator(settings(options));
      return { sim, call: adminCaller(sim) };
    },
  };
}
/** The hours at which the flow ran, the oldest first. */
async function ranAt(call) {
  const { body } = await call('GET', '/api/flow-runs');
  return body.map((run) => run.starttime.slice(0, 16)).sort();
}
const enable = (call) =>
  call('PATCH', '/api/config', {
    body: { operations: { [`cloud-flow:${FLOW}`]: { mode: 'exported', activation: 'local-enabled' } } },
  });

test('a recurring flow runs at its own times during an advance, and a year runs up to the bound', async (t) => {
  const org = await organization(t);
  const { sim, call } = await org.start({ time: { server: { at: START, frozen: true } } });
  assert.equal((await enable(call)).status, 200);
  const hours = await sim.time.advance('3h');
  assert.equal(hours.change.skipped.length, 0);
  assert.deepEqual(await ranAt(call), ['2026-03-02T09:00', '2026-03-02T10:00', '2026-03-02T11:00']);

  const days = await sim.time.advance('10d', { maxRuns: 4 });
  assert.deepEqual(days.change.skipped, ['Hourly', 'Mass Calculate Rollup Fields']);
  assert.deepEqual((await ranAt(call)).slice(3), [
    '2026-03-02T12:00',
    '2026-03-02T13:00',
    '2026-03-02T14:00',
    '2026-03-02T15:00',
    '2026-03-12T11:30',
  ]);
  const year = await sim.time.advance('1y', { maxRuns: 4 });
  assert.equal(year.status.server, '2027-03-12T11:30:00.000Z');
  assert.equal((await ranAt(call)).at(-1), '2027-03-12T11:30');

  // Back in time the next run waits for its hour again, and nothing runs twice for the same jump.
  await sim.time.set(START, { frozen: true });
  assert.equal((await ranAt(call)).length, 1, 'the 28 days of run history passed for the older runs, which are gone');
  await sim.time.advance('1h');
  assert.deepEqual(await ranAt(call), ['2026-03-02T09:00', '2027-03-12T11:30']);
});

test('a jump runs the waiting recurrence once, also when the runtime starts again after it', async (t) => {
  const org = await organization(t);
  let { sim, call } = await org.start({ time: { server: { at: START, frozen: true } } });
  await enable(call);
  await sim.time.shift('+1y');
  await sim.organization?.settle?.();
  for (let turn = 0; turn < 100 && !(await ranAt(call)).length; turn += 1)
    await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(await ranAt(call), ['2027-03-02T08:30'], 'one run, not 8,760');
  ({ sim, call } = await org.start({ time: { server: { at: START, frozen: true } } }));
  assert.equal(sim.time.status().server, '2027-03-02T08:30:00.000Z');
  assert.equal(sim.time.status().source, 'state');
  await sim.time.advance('1h');
  assert.equal((await ranAt(call)).at(-1), '2027-03-02T09:00');
});

test('a process killed during an advance keeps the runs it made, and the next start runs what is left once', async (t) => {
  const org = await organization(t);
  const options = { time: { server: { at: START, frozen: true } } };
  await enable((await org.start(options)).call);
  await org.close();
  const script = path.join(org.root, 'advance.mjs');
  const module = (file) => JSON.stringify(new URL(file, import.meta.url).href);
  await fs.writeFile(
    script,
    `import { createSimulator } from ${module('../api.mjs')};
const sim = await createSimulator(${JSON.stringify(org.settings(options))});
sim.store.scheduler.schedule(() => (process.stdout.write('reached'), new Promise(() => {})), ${2.75 * HOUR});
await sim.time.advance('10h');
`,
  );
  const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] });
  ownedFixture(t).add(() => child.kill('SIGKILL'));
  assert.equal(String((await once(child.stdout, 'data'))[0]), 'reached');
  child.kill('SIGKILL');
  await once(child, 'exit');

  const { sim, call } = await org.start(options);
  assert.equal(sim.time.status().server, '2026-03-02T18:30:00.000Z');
  await sim.time.advance('1h');
  assert.deepEqual(
    (await ranAt(call)).filter((hour) => hour < '2026-03-02T18'),
    ['2026-03-02T09:00', '2026-03-02T10:00', '2026-03-02T11:00'],
  );
  const later = (await ranAt(call)).slice(3);
  assert.equal(later.at(-1), '2026-03-02T19:00');
  assert.ok(later.length <= 2, `${later.join()}: at most one run for the hours that were left`);
});

test('tokens follow the server time, and time.tokens: real keeps them on the time of the computer', async (t) => {
  const org = await organization(t);
  const who = async (sim, token) =>
    (await fetch(`${sim.dataverse.origin}/api/data/v9.2/WhoAmI`, { headers: { authorization: `Bearer ${token}` } }))
      .status;
  const issuedAt = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).iat * 1000;
  let { sim } = await org.start();
  let token = await accessToken(sim.dataverse, APP, SECRET);
  assert.equal(await who(sim, token), 200);
  await sim.time.shift('+2h');
  assert.equal(await who(sim, token), 401, 'expired');
  token = await accessToken(sim.dataverse, APP, SECRET);
  assert.ok(Math.abs(issuedAt(token) - Date.now() - 2 * HOUR) < 5000);
  assert.equal(await who(sim, token), 200);
  await sim.time.shift('-1h');
  assert.equal(await who(sim, token), 401, 'not valid yet');

  ({ sim } = await org.start({ time: { server: '+30d', tokens: 'real' } }));
  token = await accessToken(sim.dataverse, APP, SECRET);
  assert.ok(Math.abs(issuedAt(token) - Date.now()) < 5000);
  assert.equal(await who(sim, token), 200);
});

test('an advance ends the wait of a flow and runs a postponed deletion, each at its time', async (t) => {
  const { sim, call } = await (await organization(t, waiting)).start({ time: { server: { at: START, frozen: true } } });
  await enable(call);
  const { origin } = sim.dataverse;
  const headers = {
    authorization: `Bearer ${await accessToken(sim.dataverse, APP, SECRET)}`,
    'content-type': 'application/json',
  };
  const post = (path, body) =>
    fetch(`${origin}/api/data/v9.2/${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal((await post('accounts', { name: 'Contoso' })).status, 204);
  const job = await post('BulkDelete', {
    QuerySet: [
      {
        EntityName: 'account',
        ColumnSet: { AllColumns: false, Columns: ['accountid'] },
        Criteria: {
          FilterOperator: 'And',
          Conditions: [
            {
              AttributeName: 'name',
              Operator: 'Equal',
              Values: [{ Value: 'Contoso', Type: 'System.String' }],
            },
          ],
        },
      },
    ],
    JobName: 'Clean up',
    SendEmailNotification: false,
    ToRecipients: [],
    CCRecipients: [],
    RecurrencePattern: '',
    StartDateTime: '2026-03-02T11:00:00Z',
  });
  assert.equal(job.status, 200, await job.text());
  const accounts = () => sim.store.tableRows('account').length;

  await sim.time.advance('2h');
  assert.equal(accounts(), 1, 'not due at 10:30');
  const run = async () => (await call('GET', '/api/flow-runs')).body[0];
  assert.deepEqual([(await run()).starttime.slice(0, 16), (await run()).endtime ?? null], ['2026-03-02T10:00', null]);
  await sim.time.advance('5h');
  assert.equal(accounts(), 0);
  const [{ completedon }] = sim.store.tableRows('asyncoperation').filter(({ name }) => name === 'Clean up');
  assert.equal(completedon.slice(0, 16), '2026-03-02T11:00');
  assert.equal((await run()).endtime.slice(0, 16), '2026-03-02T13:00');
});

test('a stop during an advance leaves the wait of a flow to the next start, which ends it once', async (t) => {
  const org = await organization(t, waiting);
  const options = { time: { server: { at: START, frozen: true } } };
  const { sim, call } = await org.start(options);
  await enable(call);
  let release, begun;
  const reached = new Promise((resolve) => (begun = resolve)),
    released = new Promise((resolve) => (release = resolve));
  // Between the start of the flow at 10:00 and the end of its wait at 13:00.
  storeScheduler(sim.store).schedule(() => (begun(), released), 2 * HOUR, { name: 'gate' });
  const advance = sim.time.advance('6h');
  await reached;
  const runs = async (ask) =>
    (await ask('GET', '/api/flow-runs')).body.map((run) => [run.starttime.slice(0, 16), run.endtime ?? null]);
  assert.deepEqual(await runs(call), [['2026-03-02T10:00', null]]);
  const closed = org.close();
  release();
  await closed;
  assert.equal((await advance).change.stopped, true);

  const again = await org.start(options);
  assert.equal(again.sim.time.status().server, '2026-03-02T14:30:00.000Z');
  for (let turn = 0; turn < 100 && !(await runs(again.call))[0][1]; turn += 1)
    await new Promise((done) => setTimeout(done, 20));
  const [[started, ended], ...others] = await runs(again.call);
  assert.deepEqual([started, ended?.slice(0, 16), others], ['2026-03-02T10:00', '2026-03-02T14:30', []]);
});

test('the kept answers of the Web API go when the time is moved', async (t) => {
  const dataverse = { readCache: true };
  const { sim } = await (await organization(t)).start({ dataverse, time: { server: { at: START, frozen: true } } });
  const { origin } = sim.dataverse;
  const bearer = await accessToken(sim.dataverse, APP, SECRET);
  const read = async () => {
    const answer = await fetch(`${origin}/api/data/v9.2/accounts?$select=name`, {
      headers: { authorization: `Bearer ${bearer}` },
    });
    await answer.arrayBuffer();
    return answer.status;
  };
  assert.deepEqual([await read(), await read()], [200, 200]);
  const { answers, hits } = sim.dataverse.readCache.status();
  assert.ok(answers > 0 && hits > 0, `${answers} answers, ${hits} hits`);
  await sim.time.advance('10m');
  assert.equal(await read(), 200);
  assert.equal(sim.dataverse.readCache.status().hits, hits, 'read again after the move');
  await sim.time.advance('2h');
  assert.equal(await read(), 401);
});

test('a service protection window passes in real time, also when the time is frozen or jumps', async (t) => {
  const org = await organization(t);
  const { sim } = await org.start({
    time: { tokens: 'real' },
    dataverse: { serviceProtection: { requestsPer300s: 3 } },
  });
  const token = await accessToken(sim.dataverse, APP, SECRET);
  const read = () =>
    fetch(`${sim.dataverse.origin}/api/data/v9.2/WhoAmI`, { headers: { authorization: `Bearer ${token}` } });
  for (let count = 0; count < 3; count += 1) assert.equal((await read()).status, 200);
  await sim.time.shift('+1d');
  const refused = await read();
  assert.equal(refused.status, 429, 'a client that waits its Retry-After waits in real time');
  assert.ok(Number(refused.headers.get('retry-after')) <= 300);
});

test('a moved time shows in the Date header, the log and the findings, and a time without a move nowhere', async (t) => {
  for (const { name, sim, call } of await startAdminHosts(t)) {
    const answer = async () => Date.parse((await fetch(sim.url)).headers.get('date'));
    const logs = async () => (await call('GET', '/api/logs')).body;
    const codes = async () => JSON.stringify((await call('GET', '/api/diagnostics')).body);
    assert.ok(Math.abs((await answer()) - Date.now()) < 5000, name);
    assert.doesNotMatch(JSON.stringify(await logs()), /serverTime/);
    assert.doesNotMatch(await codes(), /SERVER_TIME_MOVED/);
    await sim.time.set(START, { frozen: true });
    assert.equal(await answer(), Date.parse(START), name);
    assert.match(await codes(), /SERVER_TIME_MOVED/);
    await call('GET', '/api/none');
    await sim.time.reset();
    assert.ok(Math.abs((await answer()) - Date.now()) < 5000);
  }
});

test('a portal session ends when the server time passes its deadline', async (t) => {
  const [{ sim }] = await startAdminHosts(t, {
    portalFiles: {
      'Home.webpage.copy.html': '<p>{% if user %}Signed in{% else %}Nobody{% endif %}</p>',
      'sitesetting.yml':
        '- adx_sitesettingid: 5e000000-0000-4000-8000-000000000072\n  adx_name: Authentication/ApplicationCookie/ExpireTimeSpan\n  adx_value: "02:00:00"',
    },
    portal: {
      initial: {
        version: 1,
        mappings: { contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' } },
        tables: { contact: [{ contactid: PERSON, fullname: 'Ada Example', statecode: 0 }] },
        permissions: [],
      },
    },
  });
  const signedIn = await fetch(`${sim.url}/__sim/api/session/sign-in`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-sim-csrf': sim.csrf },
    body: JSON.stringify({ contactId: PERSON }),
  });
  assert.equal(signedIn.status, 200, await signedIn.text());
  const cookie = signedIn.headers
    .getSetCookie()
    .map((item) => item.split(';')[0])
    .join('; ');
  const page = async () => /Signed in/.test(await (await fetch(sim.url, { headers: { cookie } })).text());
  assert.equal(await page(), true);
  await sim.time.shift('+30m');
  assert.equal(await page(), true);
  await sim.time.shift('+1d');
  assert.equal(await page(), false);
});

test('a trace keeps the real time and names the server time only while it is moved', async (t) => {
  const { sim, call } = await (await organization(t)).start();
  const root = async () => {
    await call('GET', '/api/config');
    await fetch(`${sim.dataverse.origin}/api/data/v9.2/WhoAmI`);
    const [newest] = (await call('GET', '/api/trace?limit=1')).body.items;
    return (await call('GET', `/api/trace/id/${newest.traceId}`)).body;
  };
  assert.equal((await root()).root.attributes.serverTime, undefined);
  await sim.time.set('2031-01-01T00:00:00Z', { frozen: true });
  const moved = await root();
  assert.equal(moved.root.attributes.serverTime, '2031-01-01T00:00:00.000Z');
  assert.ok(Math.abs(Date.parse(moved.trace.startedAt) - Date.now()) < 60_000, moved.trace.startedAt);
});

test('without the setting the answers and the kept state are what they were', async (t) => {
  const org = await organization(t);
  const { sim, call } = await org.start();
  const { body: status } = await call('GET', '/api/status');
  assert.equal(status.running.time, undefined);
  await sim.time.freeze();
  await sim.time.reset();
  const { body: exported } = await call('GET', '/api/state/export');
  assert.equal(JSON.stringify(exported).includes('"time":{'), false);
  assert.equal(exported.recordDates, undefined);
});
