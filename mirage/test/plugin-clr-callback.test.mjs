// @test-kind contract: a CLR step can wait for a local service that authenticates and reads committed organization data.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { createSimulator } from '../server.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createChangeLog, nextRowVersion } from '../lib/dataverse-changes.mjs';
import { runAtomic } from '../lib/dataverse-transaction-context.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { CLR_SKIP, clrSdk, compileClr } from './fixtures/clr-sdk.mjs';
import { clientCredentialsCall, signedInRequester } from './support/web-api.mjs';
import { assemblyXml, disableSteps, pluginFixture, pluginId, stepXml } from './plugin-fixture.mjs';

const source = `using System;
using System.Net.Http;
using Microsoft.Xrm.Sdk;
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
namespace Invented.WidgetRules {
 public sealed class Validate : IPlugin {
  public void Execute(IServiceProvider services) {
   var context = (IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext));
   var target = (Entity)context.InputParameters["Target"];
   var url = (string)target["fx_title"];
   var factory = (IOrganizationServiceFactory)services.GetService(typeof(IOrganizationServiceFactory));
   var service = factory.CreateOrganizationService(null);
   if (url.EndsWith("/conflict") || context.Stage == 20) {
    var tentative = new Entity("fx_widget", new Guid("${pluginId(88)}"));
    tentative["fx_note"] = "uncommitted";
    service.Update(tentative);
   }
   using (var client = new HttpClient()) {
    client.Timeout = TimeSpan.FromSeconds(10);
    var result = client.PostAsync(url, new StringContent(context.PrimaryEntityId.ToString())).GetAwaiter().GetResult();
    result.EnsureSuccessStatusCode();
    if (context.Stage == 20) throw new InvalidPluginExecutionException("Pre-operation refused");
    var update = new Entity("fx_widget", context.PrimaryEntityId);
    update["fx_note"] = result.Content.ReadAsStringAsync().GetAwaiter().GetResult();
    service.Update(update);
    if (url.EndsWith("/reject")) throw new InvalidPluginExecutionException("Roll back the widget");
   }
  }
 }
}`;

async function callbackFixture(t, mode, { overlap = false, timeoutMs, stage = 40 } = {}) {
  const fixture = await pluginFixture(t);
  const initial = fixture.app.store.snapshot();
  await fixture.app.close();
  initial.tables.fx_widget.push({ fx_widgetid: pluginId(88), fx_title: 'committed' });
  await disableSteps(fixture.solution, 4, 11);
  await fs.writeFile(
    path.join(fixture.solution, 'SdkMessageProcessingSteps', pluginId(3) + '.xml'),
    stepXml(3, { stage, mode }),
  );
  const folder = timeoutMs ? fixture.dir : path.join(fixture.solution, 'PluginAssemblies/Invented.WidgetRules');
  const dll = 'Invented.WidgetRules.dll';
  const file = path.join(fixture.dir, 'Callback.cs');
  await fs.writeFile(file, source);
  if (!timeoutMs)
    await fs.writeFile(
      path.join(folder, 'Invented.WidgetRules.xml'),
      assemblyXml.replace(
        '<PluginTypes>',
        `<FileName>/PluginAssemblies/Invented.WidgetRules/${dll}</FileName><PluginTypes>`,
      ),
    );
  compileClr(file, path.join(folder, dll), { references: [clrSdk(), 'System.Net.Http.dll'] });
  const packs = [];
  if (timeoutMs) {
    const sdk = clrSdk(),
      user = pluginId(101);
    const descriptor = {
      trust: 'execute-local-assembly',
      root: folder,
      assembly: dll,
      typeName: 'Invented.WidgetRules.Validate',
      sdkRoot: path.dirname(sdk),
      sdkAssembly: path.basename(sdk),
      cacheRoot: path.join(fixture.dir, 'cache'),
      timeoutMs,
      persistentHost: true,
      defaultMode: 'clr',
      context: { initiatingUserId: user, organizationId: user, businessUnitId: user },
      serviceProfile: {
        userId: user,
        evidence: 'Invented timeout fixture',
        grants: [{ entity: 'fx_widget', operations: ['read', 'update'] }],
      },
    };
    packs.push({
      id: 'timeout',
      name: 'Timeout',
      description: 'Invented CLR timeout',
      matches: () => true,
      presets: () => ({}),
      pluginRuntimes: { [pluginId(3)]: descriptor },
    });
  }
  const options = {
    ...(timeoutMs && {
      packs,
      stateFile: path.join(fixture.dir, 'callbacks.json'),
      persistence: { journalThresholdBytes: 0 },
    }),
    sourceDir: fixture.portal,
    solutionRoots: [fixture.solution],
    initial,
    watch: false,
    dataverse: { enabled: true, port: 0, asyncStartDelayMs: 0 },
  };
  const app = await createSimulator(options);
  ownedFixture(t).add(() => app.close());
  const appId = pluginId(100);
  const created = await fetch(app.url + '/_sim/api/dataverse/applications', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
    body: JSON.stringify({ appId, displayName: 'Callback client', roles: ['System Administrator'] }),
  });
  assert.equal(created.status, 201);
  const { secret, systemuserid } = await created.json();
  const observations = [];
  const first = Promise.withResolvers(),
    second = Promise.withResolvers();
  const service = http.createServer(async (req, res) => {
    try {
      let id = '';
      for await (const chunk of req) id += chunk;
      if (overlap && req.url === '/one') {
        first.resolve();
        await second.promise;
      }
      const call = await clientCredentialsCall(app.dataverse, appId, secret);
      const who = await call('GET', 'WhoAmI');
      const rows = await call('GET', 'fx_widgets?$select=fx_widgetid,fx_title,fx_note');
      const portal = await fetch(app.url);
      await portal.text();
      const { value } = await rows.json();
      observations.push({
        path: req.url,
        who: who.status,
        portal: portal.status,
        committed: value.some((row) => row.fx_title === 'committed' && row.fx_note !== 'uncommitted'),
        current: value.some((row) => row.fx_widgetid === id),
      });
      if ((overlap && req.url !== '/one') || ['/conflict', '/timeout'].includes(req.url)) {
        const response = await call('PATCH', 'fx_widgets(' + pluginId(88) + ')', { fx_note: req.url });
        assert.equal(response.status, 204, await response.text());
        const read = await call('GET', 'fx_widgets(' + pluginId(88) + ')?$select=fx_note');
        assert.equal((await read.json()).fx_note, req.url);
      }
      if (req.url === '/timeout') return; // Hold the response until the sandbox deadline kills its worker.
      res.end((await who.json()).UserId);
    } catch (error) {
      observations.push(error);
      res.writeHead(500).end();
    } finally {
      if (req.url === '/two') second.resolve();
    }
  });
  await new Promise((resolve) => service.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(
    () =>
      new Promise((resolve) => {
        service.close(resolve);
        service.closeAllConnections();
      }),
  );
  const call = await clientCredentialsCall(app.dataverse, appId, secret);
  const post = (name) =>
    call('POST', 'fx_widgets', { fx_title: 'http://127.0.0.1:' + service.address().port + '/' + name });
  const representation = async () => {
    const request = await signedInRequester(app.dataverse, appId, secret);
    const created = await request(
      'POST',
      '/fx_widgets',
      { fx_title: 'http://127.0.0.1:' + service.address().port + '/version' },
      { Prefer: 'return=representation' },
    );
    assert.equal(created.status, 201);
    const next = await request('GET', '/fx_widgets(' + created.json.fx_widgetid + ')');
    assert.equal(next.status, 200);
    assert.ok(next.json['@odata.etag']);
    assert.equal(next.json['@odata.etag'], created.json['@odata.etag']);
  };
  return { app, post, observations, systemuserid, first: first.promise, options, representation };
}

for (const mode of [0, 1]) {
  test(
    `two concurrent creates can call back before their ${mode ? 'async' : 'sync'} CLR steps return`,
    { skip: CLR_SKIP },
    async (t) => {
      const { app, post, observations, systemuserid } = await callbackFixture(t, mode);
      const responses = await Promise.all([post('one'), post('two')]);
      for (const response of responses) assert.equal(response.status, 204, await response.text());
      await app.settle();
      if (!mode) {
        const rejected = await post('reject');
        assert.equal(rejected.status, 400);
        assert.match(await rejected.text(), /Roll back the widget/);
      }
      const hosts = app.state().diagnostics.filter(({ code }) => code === 'PLUGIN_CLR_HOST_STARTED');
      assert.equal(hosts.length, 1);
      assert.equal(hosts[0].pooled, true);
      assert.ok(hosts[0].pid > 0);
      const paths = mode ? ['/one', '/two'] : ['/one', '/reject', '/two'];
      assert.deepEqual(
        observations.sort((a, b) => a.path.localeCompare(b.path)),
        paths.map((path) => ({ path, who: 200, portal: 200, committed: true, current: Boolean(mode) })),
      );
      assert.deepEqual(
        app.store.tableRows('fx_widget').map((row) => row.fx_note),
        [undefined, systemuserid, systemuserid],
      );
    },
  );
}

test(
  'a second CLR step completes during the first and callback writes survive both success and rollback',
  { skip: CLR_SKIP },
  async (t) => {
    const { app, post, systemuserid, first, observations, representation } = await callbackFixture(t, 0, {
      overlap: true,
    });
    const one = post('one');
    await Promise.race([first, one.then(() => assert.fail('The first CLR step ended before reaching the service.'))]);
    const two = await post('two');
    assert.equal(two.status, 204, await two.text());
    const done = await one;
    assert.equal(done.status, 204, await done.text());
    assert.deepEqual(
      app.store.tableRows('fx_widget').map((row) => row.fx_note),
      ['/two', systemuserid, systemuserid],
    );
    const rejected = await post('reject');
    assert.equal(rejected.status, 400);
    assert.match(await rejected.text(), /Roll back the widget/);
    assert.deepEqual(
      app.store.tableRows('fx_widget').map((row) => row.fx_note),
      ['/reject', systemuserid, systemuserid],
    );
    assert.deepEqual(
      observations.map((row) => row.current),
      [false, false, false],
    );
    await representation();
  },
);

test(
  'a conflicting Web API update wins over the suspended writer and its target rolls back',
  { skip: CLR_SKIP },
  async (t) => {
    const { app, post, observations } = await callbackFixture(t, 0);
    const response = await post('conflict');
    assert.equal(response.status, 409, await response.text());
    assert.equal(observations[0].committed, true);
    assert.deepEqual(
      app.store.tableRows('fx_widget').map((row) => row.fx_note),
      ['/conflict'],
    );
  },
);

test('a rejected PreOperation step keeps its SDK update private', { skip: CLR_SKIP }, async (t) => {
  const { app, post, observations } = await callbackFixture(t, 0, { stage: 20 });
  const response = await post('pre');
  assert.equal(response.status, 400);
  assert.match(await response.text(), /Pre-operation refused/);
  assert.equal(observations[0].committed, true);
  assert.deepEqual(
    app.store.tableRows('fx_widget').map((row) => row.fx_note),
    [undefined],
  );
});

test(
  'sandbox timeout while waiting on HTTP rolls the create back and releases the host',
  { skip: CLR_SKIP },
  async (t) => {
    const { app, post, observations, options } = await callbackFixture(t, 0, { timeoutMs: 5000 });
    const events = [];
    app.store.addCommittedEvents((batch) => events.push(...batch.filter((e) => e.entity === 'fx_widget')));
    const response = await post('timeout');
    assert.equal(response.status, 400);
    const { error } = await response.json();
    assert.equal(error.code, '0x80040224');
    assert.match(error.message, /System\.TimeoutException: .* within the 5-second limit/);
    assert.deepEqual(
      app.store.tableRows('fx_widget').map((row) => row.fx_title),
      ['committed'],
    );
    assert.ok(app.state().diagnostics.some((row) => row.code === 'PLUGIN_CLR_HOST_STOPPED' && row.absenceVerified));
    assert.equal(observations[0].current, false);
    await app.store.flushCommittedEvents();
    assert.deepEqual(
      events.map(({ operation, row }) => [operation, row.fx_note]),
      [['update', '/timeout']],
    );
    assert.equal(app.store.tableRows('fx_widget')[0].fx_note, '/timeout');
    assert.equal(app.store.lastSave.mode, 'journal');
    await app.close();
    const restart = await createSimulator(options);
    ownedFixture(t).add(() => restart.close());
    assert.deepEqual(
      restart.store.tableRows('fx_widget').map((row) => row.fx_note),
      ['/timeout'],
    );
  },
);

// @test-kind security: pending writes and operation capabilities stay private while a callback drains.
test('a returning step drains a slower callback before publishing and retains its row and indexes', async () => {
  const state = emptyState();
  state.mappings.widget = { entitySet: 'widgets', idColumn: 'widgetid' };
  state.tables.widget = [{ widgetid: pluginId(1), title: 'start' }];
  const store = new DataStore({ state });
  const waiting = Promise.withResolvers(),
    step = Promise.withResolvers(),
    callback = Promise.withResolvers();
  const mapping = store.resolveMapping('widget');
  const current = (id) => store.findByKey(mapping, pluginId(id))?.title;
  const outer = store.transact(
    async () => {
      store.pluginInTransaction = true;
      store.pluginSdkTag = 'private';
      store.insertRow('widget', store.tableRows('widget'), { widgetid: pluginId(2), title: 'outer' });
      store.isolatePluginTransaction();
      waiting.resolve();
      await step.promise;
    },
    { incremental: true },
  );
  await waiting.promise;
  assert.equal(current(2), undefined);
  const writer = store.tryPluginCallback(async () => {
    assert.equal(store.pluginSdkTag, undefined);
    assert.equal(store.pluginInTransaction, false);
    assert.equal(current(2), undefined);
    store.mutateRow('widget', store.tableRows('widget'), 0, { title: 'updated' });
    step.resolve();
    await callback.promise;
  });
  assert.ok(writer);
  await step.promise;
  assert.equal(current(1), 'start');
  assert.equal(current(2), undefined);
  callback.resolve();
  await Promise.all([outer, writer]);
  assert.equal(current(1), 'updated');
  assert.equal(current(2), 'outer');
  assert.equal(
    store.tryPluginCallback(() => assert.fail('callback lane still open')),
    undefined,
  );
  assert.equal(store.isolatedCount, 0);
});

test('two writers claiming the same sequence conflict and retain the independent commit', async () => {
  const store = new DataStore({ state: emptyState() });
  const waiting = Promise.withResolvers(),
    release = Promise.withResolvers();
  const outer = store.transact(async () => {
    store.state.settings.pluginSequences = { serial: 1 };
    store.isolatePluginTransaction();
    waiting.resolve();
    await release.promise;
  });
  await waiting.promise;
  await store.tryPluginCallback(() => {
    store.state.settings.pluginSequences = { serial: 1 };
  });
  release.resolve();
  await assert.rejects(outer, { code: 'StateConflict' });
  assert.deepEqual(store.state.settings.pluginSequences, { serial: 1 });
});

test('a change set rollback retains callback change tracking and excludes the aborted row', async () => {
  const state = emptyState();
  state.mappings.widget = { entitySet: 'widgets', idColumn: 'widgetid' };
  state.tables.widget = [];
  const store = new DataStore({ state });
  const changes = createChangeLog(store);
  const waiting = Promise.withResolvers(),
    release = Promise.withResolvers();
  const write = (id) => {
    const row = { widgetid: pluginId(id), versionnumber: nextRowVersion(store) };
    store.insertRow('widget', store.tableRows('widget'), row);
    store.recordCommittedEvent('widget', 'create', row, ['widgetid']);
  };
  const transaction = runAtomic({ store, changes }, async () => {
    write(1);
    store.isolatePluginTransaction();
    waiting.resolve();
    await release.promise;
    throw new Error('Cancel this change set');
  });
  await waiting.promise;
  await store.tryPluginCallback(() => write(2));
  release.resolve();
  await assert.rejects(transaction, /Cancel this change set/);
  assert.deepEqual(
    store.tableRows('widget').map((row) => row.widgetid),
    [pluginId(2)],
  );
  assert.deepEqual(await changes.since('widget', 0), { changed: [pluginId(2)], deleted: [] });
  changes.close();
});
