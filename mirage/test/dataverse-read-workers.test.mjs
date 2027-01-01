// @test-kind contract: dataverse.readWorkers changes which thread runs a record read and nothing in its answer
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createReadWorkers } from '../lib/dataverse-read-workers.mjs';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';
import {
  APP,
  batchOf,
  comparable,
  HEADERS,
  random,
  readOf,
  rowId,
  TABLES,
  twoListeners,
  writeOf,
  writeSolution,
} from './support/two-listeners.mjs';
import { simulatorAdmin } from './support/simulator-admin.mjs';
import { inventedSecret } from './support/signed-in-dataverse.mjs';

// More steps: PAQVILO_READ_WORKERS_STEPS=6000 node --test mirage/test/dataverse-read-workers.test.mjs
const STEPS = Number(process.env.PAQVILO_READ_WORKERS_STEPS ?? 400);
const SEED = Number(process.env.PAQVILO_READ_WORKERS_SEED ?? 5);

// Every worker of this process, to end one and to see that none is left. Mirage has other workers, with other names.
const threads = new Set();
process.on('worker', (worker) => {
  if (worker.threadName !== 'dataverse-read') return;
  threads.add(worker);
  worker.once('exit', () => threads.delete(worker));
});

// The pool announces none of these states, so they are read until they show: the pause only paces the reads. A second
// argument names the state for the reader. A state that never comes is ended by the runner's --test-timeout, not by a
// limit of this test.
const until = async (check) => {
  while (!(await check())) await new Promise((resolve) => setTimeout(resolve, 10));
};
let asked = 0;
/**
 * Waits until every worker has the present state; a read asks for the copies. The wait itself sends no reads, because a
 * slow start would use up the request limit of a test.
 */
const ready = async ({ kept, call }) => {
  // A number of its own keeps this read from the kept answers.
  const read = () => call(kept, null, 'GET', `x_jobs?$select=x_name&$top=${++asked}`);
  await read();
  await until(() => kept.readWorkers.status().ready === kept.readWorkers.status().workers, 'the workers are ready');
  await until(async () => {
    const before = kept.readWorkers.status().answered;
    await read();
    return kept.readWorkers.status().answered > before;
  }, 'the workers answer');
};

const kinds = [
  ...['x_jobs/$count', 'x_sites/$count', `x_jobs(${rowId(1, 3)})/x_name`, `x_jobs(${rowId(1, 3)})/x_siteid`],
  ...[`x_sites(${rowId(0, 3)})/x_job_site`, `x_sites(${rowId(0, 3)})/x_job_site/$count`],
  ...[`x_jobs(${rowId(1, 3)})/x_name/$value`, `x_jobs(${rowId(1, 3)})/x_siteid/$ref`],
  ...[
    `x_jobs(${rowId(1, 3)})/x_siteid/x_name`,
    'x_jobs?$select=x_name&$format=json',
    'accounts?$top=1',
    'roles?$top=4',
  ],
  ...['businessunits', 'organizations', 'solutions?$select=uniquename', 'savedqueries?$select=name&$top=5'],
  ...["x_jobs?$filter=x_name eq 'nobody'", 'x_jobs?$count=true&$top=0', 'WhoAmI', 'principalobjectaccessset'],
  "EntityDefinitions(LogicalName='x_job')?$select=LogicalName",
];
let added = 0;
// Changes that a kept answer's test does not make.
const more = (r, { kept, people, call }) =>
  r.of([
    async () => {
      const answer = await call(kept, null, 'POST', `EntityDefinitions(LogicalName='${r.of(TABLES)}')/Attributes`, {
        body: {
          '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata',
          SchemaName: `new_Added${++added}`,
          MaxLength: 50,
          DisplayName: { LocalizedLabels: [{ Label: `Added ${added}`, LanguageCode: 1033 }] },
        },
      });
      assert.ok(answer.status < 300, answer.text);
    },
    () => call(kept, null, 'POST', 'teams', { body: { name: `Contoso ${r.below(99)}` } }),
    () =>
      call(kept, null, 'PATCH', `systemusers(${r.of(people).systemuserid})`, {
        body: { address1_line1: `Street ${r.below(99)}` },
      }),
    () => kept.reseed(),
  ])();

async function compare(organization, { user, url, headers }, note) {
  const { kept, plain, call } = organization;
  const [answer, expected] = [
    comparable(await call(kept, user, 'GET', url, { headers })),
    comparable(await call(plain, user, 'GET', url, { headers })),
  ];
  assert.deepEqual(answer, expected, `${note}: ${JSON.stringify({ user, url, headers })}`);
  return expected.status;
}
async function randomSteps(organization, r, steps, change) {
  const { kept, plain, people, call } = organization;
  const counts = { reads: 0, writes: 0 };
  for (let step = 0; step < steps; step++) {
    if (r.next() < 0.15) {
      counts.writes++;
      const [method, target, body] = writeOf(r, organization);
      if (r.next() < 0.1) await change(r, organization);
      else if (method === 'state') await target();
      else if (method === 'batch')
        await call(kept, null, 'POST', '$batch', {
          headers: { 'content-type': 'multipart/mixed; boundary=b' },
          body: batchOf(target, kept.origin),
        });
      else await call(r.of([kept, plain]), null, method, target, { body });
    }
    const user = r.next() < 0.1 ? null : r.below(6);
    const headers = {
      ...r.of(HEADERS),
      // Only the application may act for somebody else; the others are refused.
      ...(r.next() < 0.1 ? { mscrmcallerid: r.of(people).systemuserid } : {}),
    };
    counts.reads++;
    await compare(organization, { user, url: r.next() < 0.2 ? r.of(kinds) : readOf(r), headers }, `step ${step}`);
  }
  // At the end every row of every table, with all its columns.
  for (const { entitySet } of Object.values(organization.store.state.mappings))
    if (entitySet) await compare(organization, { user: null, url: entitySet, headers: HEADERS[1] }, 'end');
  return counts;
}

for (const [workers, readCache] of [
  [1, false],
  [3, false],
  [2, true],
])
  test(`${workers} read workers answer as the main thread${readCache ? ', also behind kept answers' : ''}`, async (t) => {
    const organization = await twoListeners(t, `WORKERS_${workers}`, { readWorkers: workers, readCache });
    const { kept, plain } = organization;
    await ready(organization);
    const counts = await randomSteps(organization, random(SEED + workers), STEPS, more);
    const status = kept.readWorkers.status();
    t.diagnostic(`${counts.reads} reads, ${counts.writes} writes, ${JSON.stringify(status)}`);
    assert.ok(status.answered > counts.reads / 4, JSON.stringify(status));
    assert.equal(status.stopped, undefined);
    assert.equal(status.restarts, 0);
    assert.equal(plain.readWorkers, null);
  });

test('the answers follow a reset, a preset and a reload of the sources', async (t) => {
  const secret = `PAQ_READS_SECRET_${process.pid}_ADMIN`;
  inventedSecret(t, secret);
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-reads-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(directory));
  await writeSolution(path.join(directory, 'solution'));
  await fs.mkdir(path.join(directory, 'site'));
  await fs.writeFile(path.join(directory, 'site', 'website.yml'), 'adx_websiteid: site\nadx_name: Contoso reads\n');
  const row = (n) => `{ x_siteid: '${rowId(0, n)}', x_name: 'Preset ${n}', x_kind: 1, statecode: 0, statuscode: 1 }`;
  const few = `{ few: { name: 'Few', description: 'Two', tables: { x_site: [${row(1)}, ${row(2)}] } } }`;
  const simulator = await createSimulator({
    sourceDir: path.join(directory, 'site'),
    solutionRoots: [path.join(directory, 'solution')],
    projectRoot: directory,
    watch: false,
    ...(await packOf(t, { presets: `() => (${few})` })),
    dataverse: {
      enabled: true,
      tds: { enabled: false },
      readWorkers: 2,
      users: [{ domainname: 'reader@contoso.example', fullname: 'Reader', roles: ['Reader 1', 'Basic User'] }],
      applications: [
        { appId: APP, displayName: 'Contoso', secretEnvironmentVariable: secret, roles: ['System Administrator'] },
      ],
    },
  });
  ownedFixture(t).add(() => simulator.close());
  const { origin, authority } = simulator.dataverse;
  const token = await fetch(`${authority}/oauth2/v2.0/token`, {
    method: 'POST',
    body: new URLSearchParams({
      ...{ grant_type: 'client_credentials', client_id: APP, client_secret: process.env[secret] },
      scope: `${origin}/.default`,
    }),
  });
  const headers = { authorization: `Bearer ${(await token.json()).access_token}` };
  const api = `${origin}/api/data/v9.2/`;
  const status = async () => (await (await fetch(`${simulator.url}/_sim/api/dataverse`)).json()).readWorkers;
  // A request inside $batch is answered by the main thread.
  const batched = async (url, more) => {
    const lines = Object.entries(more).map(([name, value]) => `${name}: ${value}\r\n`);
    const body = `--b\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\nGET ${api}${url} HTTP/1.1\r\nAccept: application/json\r\n${lines.join('')}\r\n--b--\r\n`;
    const answer = await fetch(`${api}$batch`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'multipart/mixed; boundary=b' },
      body,
    });
    const text = await answer.text();
    assert.match(text, /HTTP\/1\.1 200/);
    return text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
  };
  const seen = [];
  const same = async (note) => {
    const before = (await status()).answered;
    await until(async () => {
      await (await fetch(`${api}x_sites?$top=1`, { headers })).text();
      const { ready: count, answered } = await status();
      return count === 2 && answered > before;
    }, 'the workers answer');
    const reader = JSON.parse(await batched('systemusers?$filter=fullname eq %27Reader%27'.replaceAll(' ', '%20'), {}));
    const start = (await status()).answered;
    let reads = 0;
    for (const url of ['x_sites', 'x_jobs?$top=9', 'systemusers', 'roles', 'businessunits', 'organizations'])
      for (const more of [{}, { prefer: 'odata.include-annotations="*"' }]) {
        for (const caller of [{}, { mscrmcallerid: reader.value[0].systemuserid }]) {
          const answer = await fetch(api + url, { headers: { ...headers, ...more, ...caller } });
          const text = await answer.text();
          assert.equal(answer.status, 200, text);
          assert.equal(text, await batched(url, { ...more, ...caller }), `${note}: ${url}`);
          reads++;
        }
      }
    assert.equal((await status()).answered, start + reads, note);
    seen.push(JSON.parse(await batched('x_sites?$select=x_name', {})).value.length);
  };
  await same('start');
  await simulator.applyPreset('few');
  await same('preset');
  const created = async (body) => {
    const answer = await fetch(`${api}x_sites`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(answer.status, 204, await answer.text());
  };
  await created({ x_name: 'Between' });
  await same('a row');
  const reset = await fetch(`${simulator.url}/_sim/api/reset`, {
    method: 'POST',
    headers: { 'x-sim-csrf': simulator.csrf },
  });
  assert.equal(reset.status, 200, await reset.text());
  await same('reset');
  const entity = path.join(directory, 'solution', 'Entities/x_site/Entity.xml');
  const column = '<attribute PhysicalName="x_later"><Type>nvarchar</Type><Name>x_later</Name></attribute></attributes>';
  await fs.writeFile(entity, (await fs.readFile(entity, 'utf8')).replace('</attributes>', column));
  await simulator.reload();
  await created({ x_name: 'After', x_later: 'reload' });
  await same('reload');
  assert.match(await (await fetch(`${api}x_sites?$select=x_later`, { headers })).text(), /"x_later":"reload"/);
  assert.deepEqual(seen, [0, 2, 3, 0, 1]);

  assert.equal(threads.size, 2);
  const { diagnostics } = await simulator.preflight();
  const { message } = diagnostics.find(({ code }) => code === 'DATAVERSE_READ_WORKERS');
  assert.match(message, /^2 worker threads answer record reads; 2 of them are ready and use \d+ MB together\./);
  await simulator.close();
  assert.equal(threads.size, 0);
});

test('a worker names the address that was called', async (t) => {
  const publicOrigin = 'https://org.crm.example.com';
  const organization = await twoListeners(t, 'NAMES', { readWorkers: 1, publicOrigins: [publicOrigin] });
  const { kept, call, people } = organization;
  await ready(organization);
  const { answered } = kept.readWorkers.status();
  const token = kept.issueAccessToken({ origin: publicOrigin, appId: APP, audience: publicOrigin, user: people[0] });
  const publicly = { host: new URL(publicOrigin).host, authorization: `Bearer ${token}` };
  for (const [address, origin] of [
    [{}, kept.origin],
    [publicly, publicOrigin],
  ]) {
    const headers = { prefer: 'odata.maxpagesize=2', ...address };
    const { status, text } = await call(kept, 0, 'GET', 'x_jobs?$select=x_name', { headers });
    assert.equal(status, 200, text);
    const body = JSON.parse(text);
    for (const name of ['@odata.context', '@odata.nextLink']) assert.equal(new URL(body[name]).origin, origin);
  }
  assert.equal(kept.readWorkers.status().answered, answered + 2);
});

test('a client sees its confirmed write in its next read, whichever worker answers', async (t) => {
  const organization = await twoListeners(t, 'OWN_WRITE', { readWorkers: 3 });
  const { kept, call } = organization;
  await ready(organization);
  const before = kept.readWorkers.status().answered;
  await Promise.all(
    [0, 1, 2, 3].map(async (client) => {
      const row = `x_jobs(${rowId(1, client)})`;
      for (let n = 1; n <= 25; n++) {
        const { status, text } = await call(kept, null, 'PATCH', row, { body: { x_count: n } });
        assert.equal(status, 204, text);
        const reads = [row, `x_jobs?$filter=x_jobid eq ${rowId(1, client)}`, row].map((url) =>
          call(kept, null, 'GET', url),
        );
        for (const answer of await Promise.all(reads)) assert.match(answer.text, new RegExp(`"x_count":${n}[,}]`));
      }
    }),
  );
  assert.ok(kept.readWorkers.status().answered - before > 200, JSON.stringify(kept.readWorkers.status()));
  assert.equal(kept.readWorkers.status().copies, 1);
});

test('a change that no transaction made is not hidden by the next commit', async (t) => {
  const organization = await twoListeners(t, 'BESIDE', { readWorkers: 1 });
  const { kept, call, store } = organization;
  await ready(organization);
  const change = (n) => {
    store.state.tables.x_job[n].x_note = `Beside ${n}`;
    store.committed();
  };
  const read = async (n) => (await call(kept, null, 'GET', `x_jobs(${rowId(1, n)})?$select=x_note`)).text;
  change(1);
  const written = await call(kept, null, 'PATCH', `x_jobs(${rowId(1, 2)})`, { body: { x_note: 'Written' } });
  assert.equal(written.status, 204);
  assert.match(await read(1), /"x_note":"Beside 1"/);
  await ready(organization);
  assert.match(await read(1), /"x_note":"Beside 1"/);
  assert.match(await read(2), /"x_note":"Written"/);
  assert.equal(kept.readWorkers.status().copies, 2);
});

test('failure rules, sign-in, limits and kept answers come before a worker', async (t) => {
  const organization = await twoListeners(t, 'ORDER', {
    readWorkers: 1,
    readCache: true,
    faults: [{ table: 'x_site', answer: 503 }],
    serviceProtection: { requestsPer300s: 40 },
  });
  const { kept, call } = organization;
  await ready(organization);
  const answered = () => kept.readWorkers.status().answered;
  const start = answered();
  assert.equal((await call(kept, 1, 'GET', 'x_sites?$top=1')).status, 503);
  const unsigned = { authorization: 'Bearer none' };
  assert.equal((await call(kept, 1, 'GET', 'x_jobs?$top=1', { headers: unsigned })).status, 401);
  assert.equal(answered(), start);
  const remaining = [];
  for (let n = 0; n < 60; n++) {
    const { status, raw } = await call(kept, 1, 'GET', 'x_jobs?$top=1');
    if (status === 429) break;
    assert.equal(status, 200);
    remaining.push(Number(raw[raw.findIndex((name) => /burst-remaining/i.test(name)) + 1]));
  }
  assert.ok(remaining.length > 2 && remaining.length < 41, String(remaining.length));
  assert.deepEqual(
    remaining,
    remaining.map((_, n) => remaining[0] - n),
  );
  assert.equal(answered(), start + 1, 'the others were kept answers');
});

test('live fault changes override worker and cached reads without leaking retry headers', async (t) => {
  const org = await twoListeners(t, 'THROTTLE', { readWorkers: 1, readCache: true });
  const { kept, call, simulator } = org;
  const admin = simulatorAdmin(simulator);
  const configure = async (body) => {
    const changed = await admin('/dataverse/environment', { method: 'PATCH', body });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
  };
  const roles = 'roles?$select=name&$expand=roletemplateid($select=name)';
  const read = async (method = 'GET') => {
    const { status, raw, text } = await call(kept, null, method, roles, {
      headers: { origin: 'http://localhost:3000' },
    });
    const headers = new Headers();
    for (let i = 0; i < raw.length; i += 2) headers.append(raw[i], raw[i + 1]);
    return { status, text, headers };
  };
  await ready(org);
  const workers = kept.readWorkers.status().answered;
  const hits = kept.readCache.status().hits;
  const normal = await read();
  assert.equal(normal.status, 200);
  assert.equal(JSON.parse(normal.text).value.filter((row) => row.roletemplateid?.name === row.name).length, 3);
  assert.equal((await read()).text, normal.text);
  assert.equal(kept.readWorkers.status().answered, workers + 1);
  assert.equal(kept.readCache.status().hits, hits + 1);
  const rule = { table: 'role', operation: 'read', answer: 429, retryAfter: 0, times: 2, delayMs: 1 };
  await configure({ faults: [rule] });
  for (const method of ['GET', 'HEAD']) {
    const { status, text, headers } = await read(method);
    assert.equal(status, 429);
    assert.equal(headers.get('retry-after'), '0');
    assert.match(headers.get('access-control-expose-headers'), /Retry-After/);
    assert.equal(headers.get('x-sim-fault'), '1');
    if (method === 'HEAD') assert.equal(text, '');
    else assert.equal(JSON.parse(text).error.code, '0x80072322');
  }
  assert.equal(kept.readWorkers.status().answered, workers + 1);
  assert.equal(kept.readCache.status().hits, hits + 1);
  const recovered = await read();
  assert.equal(recovered.text, normal.text);
  assert.equal(recovered.headers.get('retry-after'), null);
  assert.equal(recovered.headers.get('x-sim-fault'), null);
  await configure({ faults: [rule], requestsPer300s: 1 });
  assert.equal((await read()).headers.get('retry-after'), '0');
  await configure({ faults: [] });
  const limited = await read();
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal(limited.headers.get('x-sim-fault'), null);
  await configure({ requestsPer300s: null });
  const cleared = await read();
  assert.equal(cleared.status, 200);
  assert.equal(cleared.headers.get('retry-after'), null);
  assert.equal(cleared.headers.get('x-ms-ratelimit-burst-remaining-xrm-requests'), null);
});

test("a worker's read leaves the spans, counters and times of a read here", async (t) => {
  const organization = await twoListeners(t, 'SPANS_OF_WORKER', { readWorkers: 1 });
  const { kept, plain, call, store } = organization;
  await ready(organization);
  const url = 'x_jobs?$select=x_name&$expand=x_siteid($select=x_name)&$top=3';
  const read = async (listener) => {
    const before = store.counters.snapshot();
    const answer = await call(listener, 0, 'GET', url);
    const id = answer.raw[answer.raw.findIndex((name) => /^x-trace-id$/i.test(name)) + 1];
    const { spans } = store.traces.tree(id);
    const counted = Object.entries(store.counters.snapshot()).map(([name, value]) => [
      name,
      value - (before[name] ?? 0),
    ]);
    return { spans, counted: Object.fromEntries(counted.filter(([, by]) => by)) };
  };
  await read(plain);
  const answered = kept.readWorkers.status().answered;
  const [there, here] = [await read(kept), await read(plain)];
  assert.equal(kept.readWorkers.status().answered, answered + 1);
  const shape = ({ spans }) => spans.map(({ kind, name, status }) => ({ kind, name, status }));
  assert.ok(shape(here).length > 1);
  assert.deepEqual(shape(there), shape(here));
  assert.deepEqual(there.counted, here.counted);
  const [root] = there.spans;
  const end = Date.parse(root.startedAt) + root.durationMs + 5;
  for (const span of there.spans) {
    const began = Date.parse(span.startedAt);
    assert.ok(began >= Date.parse(root.startedAt) - 5 && began + (span.durationMs ?? 0) <= end, JSON.stringify(span));
  }
});

test('a worker takes the time of a request from the main thread', async (t) => {
  const organization = await twoListeners(t, 'CLOCK', { readWorkers: 1 });
  const { kept, call, clock } = organization;
  await ready(organization);
  const answered = kept.readWorkers.status().answered;
  const recent = async () => {
    const filter = "Microsoft.Dynamics.CRM.LastXDays(PropertyName='x_when',PropertyValue=3)";
    const { status, text } = await call(kept, null, 'GET', `x_jobs?$select=x_when&$filter=${filter}`);
    assert.equal(status, 200, text);
    return JSON.parse(text).value.map(({ x_when }) => x_when.slice(0, 10));
  };
  for (const day of ['2026-01-10', '2026-01-20', '2026-01-10']) {
    clock.offset = Date.parse(`${day}T12:00:00Z`) - Date.now();
    const days = await recent();
    assert.ok(days.length > 1);
    assert.ok(
      days.every(
        (found) => found <= day && found > new Date(Date.parse(day) - 5 * 86_400_000).toISOString().slice(0, 10),
      ),
      days.join(' '),
    );
  }
  assert.equal(kept.readWorkers.status().answered, answered + 3);
});

test('a worker that ends is replaced and its reads are answered here', async (t) => {
  const organization = await twoListeners(t, 'ENDS', { readWorkers: 2 });
  const { simulator, kept, call } = organization;
  await ready(organization);
  const reads = Array.from({ length: 12 }, (_, n) => call(kept, null, 'GET', `x_jobs?$top=${n + 1}`));
  await until(() => kept.readWorkers.status().waiting > 0, 'a read waits');
  const [first] = threads;
  await first.terminate();
  for (const { status, text } of await Promise.all(reads)) assert.equal(status, 200, text);
  await ready(organization);
  assert.equal(threads.size, 2);
  assert.equal(kept.readWorkers.status().restarts, 1);
  assert.ok((await findingsOf(simulator)).includes('READ_WORKER_RESTARTED'));
});

for (const [what, limits, reason] of [
  ['out of memory', { heapMb: 8 }, /out of memory/],
  ['silent', { silentMs: 1 }, /no answer/],
])
  test(`workers that are ${what} again and again are given up`, async (t) => {
    const { kept } = await twoListeners(t, `LIMIT_${what.slice(0, 3).toUpperCase()}`, {});
    const { organization } = kept;
    const found = [];
    const api = new Proxy(organization.api, {
      get: (target, key) => (key === 'diagnostic' ? (entry) => found.push(entry) : Reflect.get(target, key)),
    });
    const pool = createReadWorkers({ organization: { ...organization, api }, count: 1, mostRestarts: 2, ...limits });
    t.after(() => pool.close());
    await until(() => pool.status().stopped, 'the pool gives up');
    assert.match(pool.status().stopped, reason);
    assert.equal(pool.status().restarts, 2);
    assert.deepEqual(
      found.map(({ code }) => code),
      ['READ_WORKER_RESTARTED', 'READ_WORKER_RESTARTED', 'READ_WORKERS_STOPPED'],
    );
    await until(() => threads.size === 0, 'no worker is left');
    assert.equal(await pool.read({ method: 'GET' }, () => 'here'), 'here');
  });

const STEP = 'd5100000-0000-4000-8000-000000000003';
const TYPE = 'd5100000-0000-4000-8000-000000000002';
const step = `<SdkMessageProcessingStep SdkMessageProcessingStepId="{${STEP}}"><Name>Sites are read</Name><PluginTypeId>${TYPE}</PluginTypeId><SdkMessageName>RetrieveMultiple</SdkMessageName><PrimaryEntity>x_site</PrimaryEntity><Stage>40</Stage><Rank>1</Rank><Mode>0</Mode><SupportedDeployment>0</SupportedDeployment><StateCode>0</StateCode></SdkMessageProcessingStep>`;
const assembly = `<PluginAssembly PluginAssemblyId="{d5100000-0000-4000-8000-000000000001}"><Name>Contoso.Reads</Name><Version>1.0.0.0</Version><IsolationMode>2</IsolationMode><SourceType>0</SourceType><PluginTypes><PluginType PluginTypeId="{${TYPE}}"><TypeName>Contoso.Reads.Sites</TypeName></PluginType></PluginTypes></PluginAssembly>`;
/** The option of a data pack `contoso` with more keys: the source text of each. */
async function packOf(t, keys) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-reads-pack-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(directory));
  const module = path.join(directory, 'pack.mjs');
  const all = {
    ...{
      id: "'contoso'",
      name: "'Contoso'",
      description: "'Invented rows'",
      matches: '() => true',
      presets: '() => ({})',
    },
    ...{ generators: '{}', personas: '[]', plugins: '[]', ...keys },
  };
  await fs.writeFile(
    module,
    `export default { ${Object.entries(all)
      .map((entry) => entry.join(': '))
      .join(', ')} };\n`,
  );
  return { dataPacks: [{ id: 'contoso', module }] };
}
const findingsOf = async (simulator) =>
  (await (await fetch(`${simulator.url}/_sim/api/diagnostics`)).json()).diagnostics.map(({ code }) => code);

test('a table with a plug-in step on reads is read by the main thread', async (t) => {
  const organization = await twoListeners(
    t,
    'CODE',
    { readWorkers: 1 },
    {
      files: {
        'PluginAssemblies/Contoso.Reads/Contoso.Reads.xml': assembly,
        [`SdkMessageProcessingSteps/${STEP}.xml`]: step,
      },
      ...(await packOf(t, {
        scenes: '{ office: { run() {} } }',
        pluginSteps: `{ '${STEP}': () => { globalThis.contosoStepRuns = (globalThis.contosoStepRuns ?? 0) + 1; } }`,
      })),
    },
  );
  const { kept, call } = organization;
  await ready(organization);
  const { answered, handedBack } = kept.readWorkers.status();
  const runs = () => globalThis.contosoStepRuns ?? 0;
  const before = runs();
  assert.equal((await call(kept, null, 'GET', 'x_sites?$top=2')).status, 200);
  assert.equal(runs(), before + 1, 'the step ran once, here');
  assert.equal(kept.readWorkers.status().handedBack, handedBack + 1);
  assert.equal((await call(kept, null, 'GET', 'x_jobs?$top=2')).status, 200);
  assert.equal(kept.readWorkers.status().answered, answered + 1);
});

// A table whose calculated column x_twice is one of the platform's, or of a data pack.
const calculated = {
  'Entities/x_sum/Entity.xml':
    '<Entity><Name>x_sum</Name><EntityInfo><entity Name="x_sum"><EntitySetName>x_sums</EntitySetName><PrimaryIdAttribute>x_sumid</PrimaryIdAttribute><PrimaryNameAttribute>x_name</PrimaryNameAttribute><OwnershipTypeMask>OrgOwned</OwnershipTypeMask><attributes><attribute PhysicalName="x_sumid"><Type>primarykey</Type><Name>x_sumid</Name></attribute><attribute PhysicalName="x_name"><Type>nvarchar</Type><Name>x_name</Name></attribute><attribute PhysicalName="x_twice"><Type>nvarchar</Type><Name>x_twice</Name><SourceType>1</SourceType></attribute></attributes></entity></EntityInfo></Entity>',
};

test('a table with a column that a data pack calculates is read by the main thread', async (t) => {
  const pack = await packOf(t, { calculatedColumns: "{ 'x_sum.x_twice': (row) => row.x_name + row.x_name }" });
  const organization = await twoListeners(t, 'CALCULATED', { readWorkers: 1 }, { files: calculated, ...pack });
  const { kept, call } = organization;
  await ready(organization);
  const created = await call(kept, null, 'POST', 'x_sums', { body: { x_name: 'ab' } });
  assert.equal(created.status, 204, created.text);
  const { answered, handedBack } = kept.readWorkers.status();
  assert.equal(JSON.parse((await call(kept, null, 'GET', 'x_sums')).text).value[0].x_twice, 'abab');
  assert.equal((await call(kept, null, 'GET', 'x_jobs?$top=2')).status, 200);
  const status = kept.readWorkers.status();
  assert.deepEqual([status.answered, status.handedBack], [answered + 1, handedBack + 1]);
});

test('a data pack with code that no copy can have leaves every read here, and a finding says so', async (t) => {
  const { simulator, kept, call } = await twoListeners(
    t,
    'PACK',
    { readWorkers: 1 },
    await packOf(t, { contosoReads: '() => null' }),
  );
  await until(() => kept.readWorkers.status().stopped, 'no copy is made');
  assert.equal((await call(kept, null, 'GET', 'x_jobs?$top=2')).status, 200);
  assert.equal(kept.readWorkers.status().answered, 0);
  assert.ok((await findingsOf(simulator)).includes('READ_WORKERS_STOPPED'));
});

test('a client that is gone frees its place, and close leaves no worker', async (t) => {
  const organization = await twoListeners(t, 'GONE', { readWorkers: 1 });
  const { simulator, kept } = organization;
  await ready(organization);
  const token = kept.issueAccessToken({ origin: kept.origin, appId: APP, audience: kept.origin, user: null });
  const { answered } = kept.readWorkers.status();
  const stop = new AbortController();
  const reads = Array.from({ length: 60 }, () =>
    fetch(`${kept.origin}/api/data/v9.2/x_jobs?$expand=x_siteid`, {
      headers: { authorization: `Bearer ${token}` },
      signal: stop.signal,
    }).then(
      () => 'answered',
      () => 'gone',
    ),
  );
  await until(() => kept.readWorkers.status().waiting > 5, 'reads wait');
  stop.abort();
  assert.ok((await Promise.all(reads)).includes('gone'));
  await until(() => kept.readWorkers.status().waiting === 0, 'no read waits');
  assert.ok(kept.readWorkers.status().answered - answered < reads.length, 'a read of a client that is gone is dropped');
  await ready(organization);
  await simulator.close();
  assert.equal(threads.size, 0);
});

test('there is no worker without the setting', async (t) => {
  const { kept, call } = await twoListeners(t, 'NONE', {});
  assert.equal((await call(kept, null, 'GET', 'x_jobs?$top=2')).status, 200);
  assert.equal(kept.readWorkers, null);
  assert.equal(threads.size, 0);
});

test('the answers follow a moved server time, an advance and moved record dates', async (t) => {
  const organization = await twoListeners(
    t,
    'WORKERS_TIME',
    { readWorkers: 2, readCache: true },
    { clock: undefined, time: { server: { at: '2026-12-10T12:00:00Z', frozen: true }, tokens: 'real' } },
  );
  const { simulator, kept, plain, store, call } = organization;
  const first = rowId(1, 3);
  await store.update('x_job', first, { x_when: '2026-12-10T11:30:00Z' }, { admin: true });
  const recent =
    "x_jobs?$select=x_name,x_when&$filter=Microsoft.Dynamics.CRM.LastXHours(PropertyName='x_when',PropertyValue=1)";
  const urls = [
    recent,
    `x_jobs(${first})?$select=x_when`,
    'x_jobs?$select=x_when,createdon,modifiedon&$orderby=x_when desc&$top=20',
    "x_jobs?$select=x_name&$count=true&$top=3&$filter=Microsoft.Dynamics.CRM.Today(PropertyName='x_when')",
  ];
  const check = async (note, wanted) => {
    await ready(organization);
    const before = kept.readWorkers.status().answered;
    for (const url of [...urls, ...urls]) await compare(organization, { user: null, url, headers: HEADERS[1] }, note);
    assert.ok(kept.readWorkers.status().answered > before, `${note}: a worker answered`);
    const { value } = JSON.parse((await call(kept, null, 'GET', recent)).text);
    assert.equal(
      value.some((row) => row.x_jobid === first),
      wanted,
      note,
    );
  };
  await check('at the start', true);
  await simulator.time.shift('+2h');
  await check('after a shift', false);
  await simulator.time.set('2026-12-10T12:00:00Z', { frozen: true });
  await check('after a step back', true);
  await simulator.time.advance('3h');
  await check('after an advance', false);
  await simulator.time.records({ tables: ['x_job'], ids: [first], columns: ['x_when'], shift: '+3h' });
  await check('after a move', true);
  await simulator.time.undo();
  await check('after the undo', false);

  // Reads that are under way while time and dates change: each is a whole answer of one moment.
  const reads = Array.from({ length: 60 }, (_, n) => call(n % 2 ? kept : plain, null, 'GET', urls[n % urls.length]));
  await simulator.time.records({ tables: ['x_job'], shift: '+1h' });
  await simulator.time.advance('1h');
  for (const { status, text } of await Promise.all(reads)) assert.equal(status, 200, text);
  await simulator.time.records({
    tables: ['x_job'],
    ids: [first],
    columns: ['x_when'],
    newest: { column: 'x_when', ago: '5m' },
  });
  await check('after reads in between', true);
  const { stopped, restarts } = kept.readWorkers.status();
  assert.deepEqual([stopped, restarts], [undefined, 0]);
});
