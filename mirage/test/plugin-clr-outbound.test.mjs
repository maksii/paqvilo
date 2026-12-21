// @test-kind security: CLR plug-ins may use ordinary HTTP clients only against loopback, including configured rewrites.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { parseSetting, resolveCatalogueSettings, runtimeIdentity, runtimeOptions } from '../lib/config-keys.mjs';
import { createSimulator } from '../server.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { CLR_SKIP, clrSdk, compileClr } from './fixtures/clr-sdk.mjs';
import { clientCredentialsCall } from './support/web-api.mjs';
import { assemblyXml, disableSteps, pluginFixture, pluginId, stepXml } from './plugin-fixture.mjs';

const from = 'https://identity.invalid/';
const policy = (to) => ({ allow: 'loopback', rewrites: [{ from, to }] });
test('pluginOutbound validates the catalogue and project, and changes runtime identity', () => {
  const pluginOutbound = policy('http://127.0.0.1:8080/');
  const catalogue = resolveCatalogueSettings({ pluginOutbound }, {});
  const project = { pluginOutbound: parseSetting('pluginOutbound', policy('http://[::1]:8090/')) };
  assert.deepEqual(runtimeIdentity(runtimeOptions({ catalogue })).pluginOutbound, pluginOutbound);
  assert.deepEqual(runtimeOptions({ catalogue, project }).pluginOutbound, project.pluginOutbound);
  for (const value of [
    { allow: 'all' },
    { mode: 'all' },
    { entraAuthority: 'remote' },
    { rewrites: [{ from: 'http://localhost/', to: 'http://127.0.0.1/' }] },
    { rewrites: {} },
    { rewrite: [] },
    policy('https://elsewhere.invalid/'),
    policy('http://127.0.0.1.elsewhere.invalid/'),
    policy('http://127.0.0.1@elsewhere.invalid/'),
    policy('http://user@127.0.0.1/'),
    policy('http://127.0.0.1/?value=sensitive'),
    policy('file:///tmp/'),
  ]) {
    assert.throws(() => parseSetting('pluginOutbound', value), /pluginOutbound/);
    assert.throws(() => resolveCatalogueSettings({ pluginOutbound: value }, {}), /pluginOutbound/);
  }
});

// A separate event loop answers immediately. The plug-in's Node thread is serving synchronous SDK calls.
async function service(t, workerData) {
  const worker = new Worker(new URL('./fixtures/clr-outbound-service.mjs', import.meta.url), { workerData });
  ownedFixture(t).add(() => worker.terminate());
  const [port] = await once(worker, 'message');
  return { origin: 'http://127.0.0.1:' + port + '/', worker };
}

const source = `using System;
using System.Net;
using System.Net.Http;
using Microsoft.Xrm.Sdk;
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
namespace Invented.WidgetRules {
#if PAQVILO_CORECLR
 // Modern .NET emits these events before name resolution and socket connect, including failed attempts.
 sealed class NetworkProbe : System.Diagnostics.Tracing.EventListener {
  public volatile bool Started;
  protected override void OnEventSourceCreated(System.Diagnostics.Tracing.EventSource source) {
   if (source.Name == "System.Net.NameResolution" || source.Name == "System.Net.Sockets")
    EnableEvents(source, System.Diagnostics.Tracing.EventLevel.Informational);
  }
  protected override void OnEventWritten(System.Diagnostics.Tracing.EventWrittenEventArgs entry) {
   if (entry.EventName == "ResolutionStart" || entry.EventName == "ConnectStart") Started = true;
  }
 }
#endif
 public sealed class Validate : IPlugin {
  public void Execute(IServiceProvider services) {
   var context = (IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext));
   var target = (Entity)context.InputParameters["Target"];
   var parts = ((string)target["fx_title"]).Split(' ');
   var url = parts[1];
#if PAQVILO_CORECLR
   using (var probe = new NetworkProbe()) {
#endif
    try { Send(target, context, parts[0], url); }
    catch (InvalidOperationException) {
     if (url.StartsWith("http://example.invalid/")) {
#if PAQVILO_CORECLR
      if (probe.Started) throw new Exception("A blocked request attempted DNS or a connection");
#endif
      ((ITracingService)services.GetService(typeof(ITracingService))).Trace("Caught InvalidOperationException");
     }
     throw;
    }
#if PAQVILO_CORECLR
    // Positive control. A fresh HttpClient making an allowed loopback POST must open a socket.
    if (parts[0] == "client" && !probe.Started) throw new Exception("No connection event on a successful POST");
   }
#endif
  }
  static void Send(Entity target, IPluginExecutionContext context, string kind, string url) {
   var body = "grant_type=client_credentials&client_id=fixture";
   var post = url.Contains("/token");
   if (kind == "callback") {
    using (var client = new HttpClient()) {
     var result = client.PostAsync(url, new StringContent(context.PrimaryEntityId.ToString())).GetAwaiter().GetResult();
     if(result.StatusCode!=HttpStatusCode.Accepted) throw new Exception("Expected a queued callback");
    }
   } else if (kind == "client" || kind == "pid") {
    using (var client = new HttpClient()) {
     var response = post ? client.PostAsync(url, new StringContent(body, System.Text.Encoding.UTF8, "application/x-www-form-urlencoded")) : client.GetAsync(url);
     target["fx_note"] = response.GetAwaiter().GetResult().Content.ReadAsStringAsync().GetAwaiter().GetResult();
     if (kind == "pid") target["fx_note"] += " " + System.Diagnostics.Process.GetCurrentProcess().Id;
    }
   } else {
    var request = (HttpWebRequest)WebRequest.Create(url);
    if (post) {
     request.Method = "POST";
     request.ContentType = "application/x-www-form-urlencoded";
     using (var writer = new System.IO.StreamWriter(request.GetRequestStream())) writer.Write(body);
    }
    using (var response = request.GetResponse())
    using (var reader = new System.IO.StreamReader(response.GetResponseStream())) target["fx_note"] = reader.ReadToEnd();
   }
  }
 }
}`;

async function uploadedPlugin(t) {
  const fixture = await pluginFixture(t);
  const initial = fixture.app.store.snapshot();
  await fixture.app.close();
  await disableSteps(fixture.solution, 4, 11);
  const folder = path.join(fixture.solution, 'PluginAssemblies/Invented.WidgetRules');
  const dll = 'Invented.WidgetRules.dll';
  const file = path.join(fixture.dir, 'Outbound.cs');
  await fs.writeFile(file, source);
  await fs.writeFile(
    path.join(folder, 'Invented.WidgetRules.xml'),
    assemblyXml.replace(
      '<PluginTypes>',
      `<FileName>/PluginAssemblies/Invented.WidgetRules/${dll}</FileName><PluginTypes>`,
    ),
  );
  compileClr(file, path.join(folder, dll), { references: [clrSdk(), 'System.Net.Http.dll'] });
  return { sourceDir: fixture.portal, solutionRoots: [fixture.solution], initial, watch: false };
}

test(
  'uploaded HttpClient and HttpWebRequest refuse external URLs and forward forms to loopback',
  { skip: CLR_SKIP },
  async (t) => {
    const fixture = await uploadedPlugin(t);
    const { origin, worker } = await service(t);
    for (const pluginOutbound of [undefined, policy(origin)]) {
      const app = await createSimulator({
        ...fixture,
        pluginOutbound,
      });
      ownedFixture(t).add(() => app.close());
      let denied = 0,
        caught = 0;
      for (const kind of ['client', 'web']) {
        const post = (url) =>
          fetch(app.url + '/_api/fx_widgets', {
            method: 'POST',
            headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
            body: JSON.stringify({ fx_title: kind + ' ' + url }),
          });
        for (const url of ['http://example.invalid/x?secret=hidden', origin + 'redirect']) {
          const response = await post(url);
          const text = await response.text();
          assert.equal(response.status, 400, text);
          assert.match(text, /0x80040224/);
          const notes = app.state().diagnostics.filter((note) => note.code === 'PLUGIN_CLR_OUTBOUND_DENIED');
          assert.equal(notes.length, ++denied);
          assert.equal(notes.at(-1).stepId, pluginId(3));
          assert.match(notes.at(-1).message, /Widget step 3: .*loopback/);
          assert.match(notes.at(-1).message, /http:\/\/example\.invalid\/x/);
          const rejected = app
            .state()
            .diagnostics.filter((note) => note.code === 'PLUGIN_STEP_REJECTED')
            .at(-1);
          if (url.includes('example.invalid')) {
            assert.match(rejected.message, /loopback/);
            const traces = app
              .state()
              .diagnostics.filter(
                (note) => note.code === 'PLUGIN_CLR_TRACE' && note.message === 'Caught InvalidOperationException',
              );
            assert.equal(traces.length, ++caught);
          }
          assert.doesNotMatch(JSON.stringify([text, notes, rejected]), /hidden/);
        }
        const received = once(worker, 'message', { signal: t.signal });
        const response = await post((pluginOutbound ? from : origin) + 'tenant/oauth2/v2.0/token?mode=local');
        assert.equal(response.status, 204, await response.text());
        assert.equal(app.store.snapshot().tables.fx_widget.at(-1).fx_note, 'Form received');
        const [request] = await received;
        assert.deepEqual(request, {
          method: 'POST',
          url: '/tenant/oauth2/v2.0/token?mode=local',
          body: 'grant_type=client_credentials&client_id=fixture',
        });
      }
      await app.close();
    }
  },
);

// @test-kind contract: a separate service acknowledges the CLR step before it needs the simulator's HTTP listeners.
test(
  'a service can acknowledge sync and async creates, then read and update the same table',
  { skip: CLR_SKIP },
  async (t) => {
    const fixture = await uploadedPlugin(t);
    const registration = path.join(fixture.solutionRoots[0], 'SdkMessageProcessingSteps', pluginId(3) + '.xml');
    for (const mode of [0, 1]) {
      await fs.writeFile(registration, stepXml(3, { stage: 40, mode }));
      const app = await createSimulator({ ...fixture, dataverse: { enabled: true, port: 0, asyncStartDelayMs: 0 } });
      ownedFixture(t).add(() => app.close());
      const appId = pluginId(100);
      const created = await fetch(app.url + '/_sim/api/dataverse/applications', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
        body: JSON.stringify({ appId, displayName: 'Callback fixture', roles: ['System Administrator'] }),
      });
      assert.equal(created.status, 201);
      const { secret, systemuserid } = await created.json();
      const { origin, tenantId } = app.dataverse;
      const serviceApp = await service(t, { api: { origin, tenantId }, appId, secret });
      const call = await clientCredentialsCall(app.dataverse, appId, secret);
      const done = once(serviceApp.worker, 'message', { signal: t.signal });
      const results = await Promise.all(
        [1, 2].map((i) => call('POST', 'fx_widgets', { fx_title: 'callback ' + serviceApp.origin + 'work/' + i })),
      );
      for (const response of results) assert.equal(response.status, 204, await response.text());
      const [outcomes] = await done;
      assert.deepEqual(outcomes, [204, 204]);
      const rows = app.store.snapshot().tables.fx_widget;
      assert.deepEqual(
        rows.map((row) => row.fx_note),
        [systemuserid, systemuserid],
      );
      await app.close();
    }
  },
);

async function configureOutbound(app, pluginOutbound, status = 200) {
  const response = await fetch(app.url + '/_sim/api/config', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
    body: JSON.stringify({ pluginOutbound }),
  });
  const result = await response.json();
  assert.equal(response.status, status, JSON.stringify(result.error));
  return result.config?.pluginOutbound;
}

test(
  'live rewrites switch loopback ports in a warmed CLR host and reset without opening external HTTP',
  { skip: CLR_SKIP },
  async (t) => {
    const fixture = await uploadedPlugin(t);
    const app = await createSimulator({ ...fixture, dataverse: { enabled: true, port: 0, tls: false } });
    ownedFixture(t).add(() => app.close());
    const post = (url) =>
      fetch(app.url + '/_api/fx_widgets', {
        method: 'POST',
        headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
        body: JSON.stringify({ fx_title: 'pid ' + url }),
      });
    const login = 'https://login.microsoftonline.com/';
    const path = '00000000-0000-0000-0000-000000000000/oauth2/v2.0/token';
    const warm = await service(t);
    const send = async (url, target) => {
      const received = once(target.worker, 'message', { signal: t.signal });
      const response = await post(url);
      assert.equal(response.status, 204, await response.text());
      assert.equal((await received)[0].url, '/' + path);
      return app.store.snapshot().tables.fx_widget.at(-1).fx_note;
    };
    const expected = await send(warm.origin + path, warm);
    assert.match(expected, /^Form received \d+$/);
    for (const target of [warm, await service(t)]) {
      const rewrites = [{ from: login, to: target.origin }];
      assert.deepEqual(await configureOutbound(app, { mode: 'loopback', rewrites }), { allow: 'loopback', rewrites });
      await configureOutbound(app, policy('https://outside.invalid/'), 400);
      await configureOutbound(app, { mode: 'all' }, 400);
      assert.equal(await send(login + path, target), expected);
    }
    // The local authority answers the unregistered fixture client itself while Execute waits.
    await configureOutbound(app, { entraAuthority: 'local' });
    const answer = await post(login + app.dataverse.tenantId + '/oauth2/v2.0/token');
    assert.equal(answer.status, 204, await answer.text());
    const detail = app.store.snapshot().tables.fx_widget.at(-1).fx_note;
    assert.match(detail, /AADSTS700016/);
    assert.ok(detail.includes(app.dataverse.tenantId));
    assert.deepEqual(await configureOutbound(app, { rewrites: [] }), { allow: 'loopback', rewrites: [] });
    const blocked = await post(login + path);
    assert.equal(blocked.status, 400, await blocked.text());
    assert.ok(app.state().diagnostics.some(({ code }) => code === 'PLUGIN_CLR_OUTBOUND_DENIED'));
  },
);

test('the local Entra rewrite requires a listening authority', async (t) => {
  const fixture = await pluginFixture(t);
  await configureOutbound(fixture.app, { entraAuthority: 'local' }, 400);
  const initial = fixture.app.store.snapshot();
  await fixture.app.close();
  await assert.rejects(
    createSimulator({
      sourceDir: fixture.portal,
      solutionRoots: [fixture.solution],
      initial,
      watch: false,
      pluginOutbound: { entraAuthority: 'local' },
    }),
    /requires the local Dataverse API listener/,
  );
});

test('standalone config exposes and restores the local Entra rewrite with the listener port assigned at startup', async (t) => {
  const fixture = await pluginFixture(t, { simulator: false });
  const app = await createSimulator({
    solutionRoots: [fixture.solution],
    runtime: { kind: 'dataverse-api' },
    watch: false,
    dataverse: { port: 0, tls: false, tds: { enabled: false } },
    pluginOutbound: { entraAuthority: 'local' },
  });
  ownedFixture(t).add(() => app.close());
  const current = async () => (await (await fetch(app.url + '/_sim/api/config')).json()).pluginOutbound;
  const before = await current();
  assert.equal(before.entraAuthority, 'local');
  assert.deepEqual(app.store.pluginOutbound.rewrites, [
    { from: 'https://login.microsoftonline.com/', to: app.dataverse.origin + '/' },
  ]);
  await configureOutbound(app, { rewrites: [] });
  assert.deepEqual(app.store.pluginOutbound.rewrites, []);
  await configureOutbound(app, policy('https://outside.invalid/'), 400);
  assert.deepEqual((await current()).rewrites, []);
  assert.deepEqual(await configureOutbound(app, null), before);
  await configureOutbound(app, { rewrites: [] });
  assert.deepEqual(await configureOutbound(app, before), before);
  assert.equal(app.store.pluginOutbound.rewrites[0].to, app.dataverse.origin + '/');
});

// @test-kind contract: a selected startup profile owns its companion, which answers real CLR HTTP through the rewrite.
test(
  'a startup profile routes the selected CLR step to a supervised local companion',
  { skip: CLR_SKIP },
  async (t) => {
    const { freePort } = await import('../../lense/setup/preview.mjs');
    const fixture = await uploadedPlugin(t);
    const configDir = path.dirname(fixture.sourceDir);
    const port = await freePort(0);
    const origin = 'http://127.0.0.1:' + port;
    const key = 'plugin-step:' + pluginId(3);
    const serviceDir = path.join(configDir, 'companion');
    await fs.mkdir(serviceDir);
    await fs.writeFile(
      path.join(serviceDir, 'server.mjs'),
      `
    import http from 'node:http';
    const { MIRAGE_DATAVERSE_ORIGIN, MIRAGE_AUTHORITY_URL, MIRAGE_PORTAL_ORIGIN, PORT } = process.env;
    http.createServer((request,response) => {
      if (request.url === '/ready') return response.end();
      response.end(JSON.stringify([MIRAGE_DATAVERSE_ORIGIN, MIRAGE_AUTHORITY_URL, MIRAGE_PORTAL_ORIGIN, request.url]));
    }).listen(Number(PORT), '127.0.0.1');
  `,
    );
    const catalogue = resolveCatalogueSettings(
      {
        profiles: {
          disabled: { operations: { [key]: { mode: 'disabled' } } },
          dynamic: {
            dataverse: { enabled: true, port: 0 },
            operations: { [key]: { mode: 'disabled' } },
            companionServices: [
              {
                name: 'dynamic-companion',
                operations: { [key]: { mode: 'clr' } },
                cwd: 'companion',
                command: [process.execPath, 'server.mjs'],
                port: 0,
                readinessPath: '/ready',
                pluginOutbound: { rewrites: [{ from, to: '${origin}/api/' }] },
              },
            ],
          },
          enabled: {
            dataverse: { enabled: true, port: 0 },
            operations: { [key]: { mode: 'clr' } },
            companionServices: [
              {
                name: 'test-companion',
                cwd: 'companion',
                command: [process.execPath, 'server.mjs'],
                readinessUrl: origin + '/ready',
                rewriteFrom: [from],
                env: { PORT: String(port) },
              },
            ],
          },
        },
      },
      { configDir },
    );
    for (const profile of ['disabled', 'enabled', 'dynamic']) {
      const app = await createSimulator({ ...fixture, ...runtimeOptions({ catalogue, args: { profile } }) });
      ownedFixture(t).add(() => app.close());
      const operations = (await (await fetch(app.url + '/_sim/api/operations')).json()).items;
      assert.equal(operations.find((item) => item.key === key).mode, profile === 'disabled' ? 'disabled' : 'clr');
      if (profile !== 'disabled') {
        const response = await fetch(app.url + '/_api/fx_widgets', {
          method: 'POST',
          headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
          body: JSON.stringify({ fx_title: 'client ' + from + 'work' }),
        });
        assert.equal(response.status, 204, await response.text());
        assert.deepEqual(JSON.parse(app.store.snapshot().tables.fx_widget.at(-1).fx_note), [
          app.dataverse.origin,
          app.dataverse.authority,
          app.url,
          profile === 'dynamic' ? '/api/work' : '/work',
        ]);
      }
      await app.close();
    }
    await assert.rejects(fetch(origin + '/ready'), /fetch failed/);
  },
);
