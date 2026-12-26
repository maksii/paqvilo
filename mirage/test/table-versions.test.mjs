// @test-kind contract: a runtime holds the newest version of a table only, whatever a transaction started: a waiting flow run, a timer, a worker or a kept answer
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DataStore } from '../lib/data.mjs';
import { createSimulator } from '../server.mjs';
import {
  createCommittedMetadata,
  createMappedTables,
  createSolutionMetadataOverlay,
} from '../lib/dataverse-solution-metadata.mjs';
import { createVisibleCounter } from '../lib/visible-counts.mjs';
import { createSourcePublication } from '../lib/source-publication.mjs';
import { closeSyncIoBridge, syncIo } from '../lib/sync-io-bridge.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';
import { clrSolution } from './support/clr-solution.mjs';
import { makeFixtureDirectory, writeFixtureFiles } from './support/origin-requests.mjs';
import { clientCredentialsCall, clientCredentialsToken } from './support/web-api.mjs';
import { collected, objectsHeld, tableVersions } from './support/table-versions.mjs';

const FLOW = '44444444-4444-4444-8444-444444444401',
  RUNNER = '99999999-9999-4999-8999-999999999501',
  APP = '22222222-2222-4222-8222-222222222229',
  SECRET = 'invented-table-versions-secret',
  HOUR = 60 * 60 * 1000;
const part = (n) => `50000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const invented = () => ({
  mappings: {
    x_part: {
      logicalName: 'x_part',
      entitySet: 'x_parts',
      idColumn: 'x_partid',
      nameColumn: 'x_name',
      fields: { x_name: { dataverseType: 'nvarchar' } },
    },
  },
  tables: { x_part: Array.from({ length: 50 }, (_, n) => ({ x_partid: part(n), x_name: `Part ${n}` })) },
});

// An account that is created starts the flow, which waits for `interval` and then ends.
const waitingFlow = (interval) => ({
  properties: {
    definition: {
      triggers: {
        row: {
          type: 'OpenApiConnectionWebhook',
          inputs: {
            host: {
              apiId: '/providers/Microsoft.PowerApps/apis/shared_commondataserviceforapps',
              operationId: 'SubscribeWebhookTrigger',
              connectionName: 'shared_commondataserviceforapps',
            },
            parameters: {
              'subscriptionRequest/message': 1,
              'subscriptionRequest/entityname': 'account',
              'subscriptionRequest/scope': 4,
            },
          },
        },
      },
      actions: {
        Later: { type: 'Wait', runAfter: {}, inputs: { interval } },
        Then: { type: 'Compose', runAfter: { Later: ['Succeeded'] }, inputs: 'done' },
      },
    },
  },
});
const pack = {
  id: 'contoso',
  name: 'Contoso',
  description: 'Invented',
  matches: () => true,
  presets: () => ({}),
  operationDefaults: { [`cloud-flow:${FLOW}`]: { mode: 'exported', activation: 'local-enabled' } },
  flowIdentities: { [FLOW]: { objectId: RUNNER } },
};

/** A project with the flow. `start(options)` starts a portal or, without `portal`, an API runtime on one state file. */
async function flowProject(t, interval) {
  const dir = await makeFixtureDirectory(t, 'paqvilo-table-versions-');
  await writeFixtureFiles(dir, {
    'portal/website.yml': 'adx_name: Contoso\nadx_websiteid: 11111111-1111-4111-8111-111111111111\n',
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    'portal/Home.webpage.copy.html':
      '{% fetchxml parts %}<fetch><entity name="x_part"><attribute name="x_name"/></entity></fetch>{% endfetchxml %}<p>{{ parts.results.entities.size }} parts</p>',
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    'solution/Workflows/Later.json': JSON.stringify(waitingFlow(interval)),
    'solution/Workflows/Later.json.data.xml': `<Workflow WorkflowId="{${FLOW}}" Name="Later"><JsonFileName>/Workflows/Later.json</JsonFileName><Type>1</Type><Category>5</Category><StateCode>1</StateCode><StatusCode>2</StatusCode></Workflow>`,
  });
  process.env.PAQ_TABLE_VERSIONS_SECRET = SECRET;
  const user = { fullname: 'Runner', domainname: 'runner@contoso.invalid', roles: ['System Administrator'] };
  return async ({ portal = false, ...options } = {}) => {
    const app = await createSimulator({
      ...(portal ? { sourceDir: path.join(dir, 'portal'), port: 0 } : { runtime: { kind: 'dataverse-api' } }),
      watch: false,
      solutionRoots: [path.join(dir, 'solution')],
      stateFile: path.join(dir, 'state.json'),
      initial: { version: 1, settings: { permissionMode: 'permissive' }, permissions: [], ...invented() },
      packs: [pack],
      dataverse: {
        enabled: true,
        port: 0,
        users: [{ objectId: RUNNER, ...user }],
        applications: [
          {
            appId: APP,
            displayName: 'Contoso caller',
            secretEnvironmentVariable: 'PAQ_TABLE_VERSIONS_SECRET',
            roles: ['System Administrator'],
          },
        ],
      },
      ...options,
    });
    ownedFixture(t).add(() => app.close());
    return app;
  };
}

const runsOf = (app) => app.store.snapshot({ tables: ['flowrun'] }).tables.flowrun ?? [];
async function runsReach(app, status, count) {
  // No limit of its own on a slow machine: the test runner ends a test that never gets there.
  while (runsOf(app).filter((run) => run.status === status).length < count) await delay(20);
  return runsOf(app);
}
/** Signs in and answers `changeset(n, headers)`: one that changes part `n` and creates an account, which starts a run. */
async function changesets(app) {
  const token = await clientCredentialsToken(app.dataverse, APP, SECRET);
  const request = (id, method, url, body) =>
    `--c\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\nContent-ID: ${id}\r\n\r\n${method} /api/data/v9.2/${url} HTTP/1.1\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(body)}\r\n`;
  return async (n, headers = {}) => {
    const change = request(1, 'PATCH', `x_parts(${part(n)})`, { x_name: `changed ${n}` }),
      create = request(2, 'POST', 'accounts', { name: `Account ${n}` });
    const response = await fetch(`${app.dataverse.origin}/api/data/v9.2/$batch`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'multipart/mixed; boundary=b', ...headers },
      body: `--b\r\nContent-Type: multipart/mixed; boundary=c\r\n\r\n${change}${create}--c--\r\n--b--\r\n`,
    });
    const text = await response.text();
    assert.equal(response.status, 200);
    assert.doesNotMatch(text, /HTTP\/1\.1 [45]/);
  };
}

test('six waiting flow runs keep one version of a table, and end after a restart when their time has come', async (t) => {
  const start = await flowProject(t, { count: 30, unit: 'Minute' });
  const app = await start();
  const changeset = await changesets(app),
    versions = tableVersions(app.store, 'x_part');
  for (let n = 0; n < 6; n++) {
    await changeset(n);
    versions.note();
    // One after another: runs that start together share the context of the first commit.
    await runsReach(app, 'Waiting', n + 1);
  }
  assert.equal(versions.seen, 7);
  assert.equal(await versions.held(), 1);
  assert.equal(runsOf(app).filter((run) => run.status === 'Waiting').length, 6);
  await app.close();

  const later = await start({ clock: { now: () => Date.now() + HOUR } });
  const runs = await runsReach(later, 'Succeeded', 6);
  assert.equal(runs.length, 6);
  for (const run of runs) assert.ok(Date.parse(run.endtime) - Date.parse(run.starttime) >= HOUR / 2);
});

test('a waiting flow run wakes at its time, in the trace and with the correlation of the request that started it', async (t) => {
  const start = await flowProject(t, { count: 1, unit: 'Second' });
  const app = await start();
  const changeset = await changesets(app);
  await changeset(1, { 'x-ms-correlation-request-id': 'contoso-request-1' });
  const [run] = await runsReach(app, 'Succeeded', 1);
  assert.ok(Date.parse(run.endtime) - Date.parse(run.starttime) >= 1000);
  assert.equal(run.correlationid, 'contoso-request-1');
  const { traces } = app.store;
  const { spans } = traces.tree(traces.recall(`flow-run:${run.flowrunid}`).traceId);
  const named = (kind) => spans.filter((span) => span.kind === kind).map((span) => span.name);
  assert.ok(named('changeset').length, 'the trace of the request');
  assert.ok(named('flow-action').includes('Then'), 'the action after the wait');
});

test('a portal that answered its administration, a page and metadata holds one version', async (t) => {
  const start = await flowProject(t, { count: 30, unit: 'Minute' });
  const app = await start({ portal: true });
  const call = await clientCredentialsCall(app.dataverse, APP, SECRET),
    changeset = await changesets(app),
    versions = tableVersions(app.store, 'x_part');
  const readAll = async () => {
    const answers = [
      await fetch(`${app.url}/_sim/api/state`, { headers: { 'x-sim-csrf': app.csrf } }),
      await call('GET', 'EntityDefinitions?$select=LogicalName'),
      await fetch(app.url),
    ];
    const texts = await Promise.all(answers.map((answer) => answer.text()));
    assert.deepEqual(
      answers.map((answer) => answer.status),
      [200, 200, 200],
    );
    assert.match(texts.at(-1), /50 parts/);
  };
  for (let n = 0; n < 3; n++) {
    await readAll();
    await changeset(n);
    assert.equal(await versions.held(), 1, `after changeset ${n + 1}`);
  }
  assert.equal(versions.seen, 4);
});

test('work that a transaction starts holds neither its tables nor its rollback copy', async (t) => {
  const store = await new DataStore({ state: invented() }).init(),
    timers = [];
  ownedFixture(t).add(async () => {
    timers.forEach(clearTimeout);
    await closeSyncIoBridge();
  });
  const versions = tableVersions(store, 'x_part');
  const timer = () => timers.push(setTimeout(() => {}, HOUR));
  const starts = {
    timer,
    'a worker': () => {
      assert.throws(() => syncIo('invented-operation', {}));
    },
    'a timer of an operation of its own': () => store.withOperationContext(timer, { fresh: true }),
  };
  const kinds = {
    isolated: { isolated: true },
    plain: {},
    tracked: { tracked: true },
    incremental: { incremental: true },
  };
  for (const [work, begin] of Object.entries(starts))
    for (const [kind, options] of Object.entries(kinds))
      for (const fails of [false, true]) {
        let copy;
        const run = store.transact(() => {
          store.mutateRow('x_part', store.state.tables.x_part, 0, { x_name: `${work} ${kind} ${fails}` });
          const { backup } = store.pluginRollbackBoundary;
          if (kind !== 'isolated') copy = backup && new WeakRef(backup);
          begin();
          if (fails) throw new Error('refused');
        }, options);
        await (fails ? assert.rejects(run, /refused/) : run);
        const name = `${work}, ${kind}, ${fails ? 'failed' : 'committed'}`;
        assert.equal(await versions.held(), 1, name);
        if (copy) assert.ok(await collected(() => !copy.deref()), name);
      }
});

test('a finished call of a plug-in leaves no rollback copy in the transaction that goes on', async () => {
  const store = await new DataStore({ state: invented() }).init(),
    open = [];
  await store.transact(
    async () => {
      for (let n = 0; n < 6; n++) {
        const call = store.sdkMutationAsync(
          async () => {
            // As a C# step does before it runs: the call gets a rollback point of its own.
            store.isolatePluginTransaction();
            store.mutateRow('x_part', store.state.tables.x_part, n, { x_name: `Changed ${n}` });
            if (n % 2) throw new Error('refused');
          },
          { joined: true },
        );
        await (n % 2 ? assert.rejects(call, /refused/) : call);
        open.push(store.stateTracker.tracked.get('tables').parts.size);
      }
    },
    { tracked: true },
  );
  assert.ok(open[0] > 0, 'the transaction keeps its own rollback point');
  assert.deepEqual(
    open,
    open.map(() => open[0]),
  );
  assert.deepEqual(
    store.state.tables.x_part.slice(0, 6).map((row) => row.x_name),
    ['Changed 0', 'Part 1', 'Changed 2', 'Part 3', 'Changed 4', 'Part 5'],
  );
});

test('a plug-in host that starts inside a transaction holds one version', { skip: CLR_SKIP }, async (t) => {
  const { app, call } = await clrSolution(t, {
    source: `public class Stamp : Step { protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
        ((Entity)ctx.InputParameters["Target"])["description"] = "stamped"; } }`,
    types: ['Stamp'],
    steps: [{ n: 20, type: 'Stamp', entity: 'account', stage: 20 }],
  });
  const versions = tableVersions(app.store, 'account');
  for (let n = 1; n <= 2; n++) {
    const body = { name: `Account ${n}` },
      create = { id: '1', atomicityGroup: 'g', method: 'POST', url: 'accounts', body };
    const headers = { 'content-type': 'application/json' };
    const answer = await call('POST', '$batch', { requests: [{ ...create, headers }] });
    assert.match(await answer.text(), /HTTP\/1\.1 204/);
    versions.note();
  }
  assert.deepEqual(
    app.store.state.tables.account.map((row) => row.description),
    ['stamped', 'stamped'],
  );
  assert.ok(versions.seen >= 3);
  assert.equal(await versions.held(), 1);
});

test('an answer kept for the next question holds no replaced version', async (t) => {
  const dir = await makeFixtureDirectory(t, 'paqvilo-table-versions-');
  const store = new DataStore({
    state: { ...invented(), settings: {}, permissions: [] },
    file: path.join(dir, 'state.json'),
    persistence: { journalThresholdBytes: 0 },
  });
  await store.init();
  const versions = tableVersions(store, 'x_part');
  const rename = (n, options) =>
    store.transact(() => store.mutateRow('x_part', store.state.tables.x_part, n, { x_name: `changed ${n}` }), options);
  let timer;
  ownedFixture(t).add(() => clearTimeout(timer));
  const metadata = { entities: {} },
    mapped = createMappedTables(),
    committed = createCommittedMetadata({ store, read: () => ({}) }),
    count = createVisibleCounter(store);
  const overlay = createSolutionMetadataOverlay();
  const answers = {
    'the metadata a request read before it started work': () =>
      overlay.withReadEpoch(() => {
        overlay(metadata, store.state);
        timer = setTimeout(() => {}, HOUR);
      }),
    'the revision of some tables': () => store.tablesRevision(['x_part']),
    'the metadata with the mapped tables': () => mapped(metadata, store.state),
    'the committed metadata': () => committed.current(metadata),
    'the rows a visitor reads': () => count(['x_part'], {}, []),
    'the section copies of a journaled write': async () => {
      await rename(1, { incremental: true });
      assert.ok(store.sectionSnapshot);
    },
  };
  for (const [name, answer] of Object.entries(answers)) {
    await answer();
    versions.note();
    const { seen } = versions;
    await rename(0, { isolated: true });
    versions.note();
    assert.equal(versions.seen, seen + 1, name);
    assert.equal(await versions.held(), 1, name);
  }
});

test('work that a source reload starts does not keep the sources of that reload', async (t) => {
  const publication = createSourcePublication({ name: 'live' });
  let timer;
  ownedFixture(t).add(() => clearTimeout(timer));
  const work = () => {
    assert.equal(publication.sources().name, 'candidate');
    timer = setTimeout(() => {}, HOUR);
  };
  const reload = async () => {
    const candidate = { name: 'candidate' };
    await publication.prepare(candidate, work);
    return new WeakRef(candidate);
  };
  const candidate = await reload();
  assert.ok(await collected(() => !candidate.deref()));
  assert.equal(publication.sources().name, 'live');
});

test('a timer that arms the next one inside its transaction adds nothing to the memory', async (t) => {
  const store = await new DataStore({ state: invented() }).init();
  const timers = [];
  ownedFixture(t).add(() => timers.forEach(clearTimeout));
  // The timer of each round starts the next one, as in a flow that polls. The last timer waits, and keeps its context.
  const rounds = (count) =>
    new Promise((resolve, reject) => {
      const round = (left) => {
        const arm = () => {
          if (left > 1) setImmediate(round, left - 1);
          else timers.push(setTimeout(() => {}, HOUR));
        };
        store.transact(arm, { incremental: true }).then(() => left > 1 || resolve(), reject);
      };
      round(count);
    });
  await rounds(100);
  const before = await objectsHeld();
  await rounds(20000);
  const grown = (await objectsHeld()) - before;
  assert.ok(grown < 5000, `${grown} more objects`);
});
