// @test-kind security: CLR plug-ins may use ordinary HTTP clients only against loopback, including configured rewrites.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Worker } from 'node:worker_threads';
import { parseSetting, resolveCatalogueSettings, runtimeIdentity, runtimeOptions } from '../lib/config-keys.mjs';
import { readStateFile } from '../lib/state-storage.mjs';
import { holdLoopbackPort } from '../lib/loopback-port.mjs';
import { createSimulator } from '../server.mjs';
import { isAlive } from '../../lense/process-identity.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { CLR_FRAMEWORK, CLR_SKIP, clrSdk, compileClr } from './fixtures/clr-sdk.mjs';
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

async function uploadedPlugin(t, code = source) {
  const fixture = await pluginFixture(t);
  const initial = fixture.app.store.snapshot();
  await fixture.app.close();
  await disableSteps(fixture.solution, 4, 11);
  const folder = path.join(fixture.solution, 'PluginAssemblies/Invented.WidgetRules');
  const dll = 'Invented.WidgetRules.dll';
  const file = path.join(fixture.dir, 'Outbound.cs');
  await fs.writeFile(file, code);
  await fs.writeFile(
    path.join(folder, 'Invented.WidgetRules.xml'),
    assemblyXml.replace(
      '<PluginTypes>',
      `<FileName>/PluginAssemblies/Invented.WidgetRules/${dll}</FileName><PluginTypes>`,
    ),
  );
  compileClr(file, path.join(folder, dll), {
    references: [clrSdk(), 'System.Net.Http.dll', 'System.Runtime.Serialization.dll'],
  });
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

// Requests that never ask the process's default proxy. The custom proxy is skipped for local addresses.
const ownProxySource = `using System;
using System.Net;
using System.Net.Http;
using Microsoft.Xrm.Sdk;
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
namespace Invented.WidgetRules {
 public sealed class Validate : IPlugin {
  public void Execute(IServiceProvider services) {
   var context = (IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext));
   var target = (Entity)context.InputParameters["Target"];
   var parts = ((string)target["fx_title"]).Split(' ');
   if (parts[0] == "shared") { target["fx_note"] = SendShared(new Uri(parts[1])); return; }
   // Changing the settings of a host sends nothing.
   ServicePointManager.FindServicePoint(new Uri("http://example.invalid/")).ConnectionLeaseTimeout = 60000;
   target["fx_note"] = Send(parts[0], parts[1] == "custom" ? new WebProxy("http://proxy.invalid:8080/", true) : null, parts[2]);
  }
  // The default proxy hook rewrites the Uri instance of its request, which the host's ServicePoint may hold as well.
  static string SendShared(Uri uri) {
   var text = uri.OriginalString;
   var point = ServicePointManager.FindServicePoint(uri);
   using (var response = WebRequest.Create(uri).GetResponse()) { }
   try { return Send("HttpWebRequest", null, text); }
   catch (InvalidOperationException) { return "refused"; }
   finally { GC.KeepAlive(point); }
  }
  static string Send(string transport, IWebProxy proxy, string url) {
   if (transport == "HttpClient") {
    using (var handler = new HttpClientHandler()) {
     if (proxy == null) handler.UseProxy = false; else handler.Proxy = proxy;
     using (var client = new HttpClient(handler)) return client.GetStringAsync(url).GetAwaiter().GetResult();
    }
   }
   if (transport == "WebClient") {
    using (var client = new WebClient()) { client.Proxy = proxy; return client.DownloadString(url); }
   }
   var request = (HttpWebRequest)WebRequest.Create(url);
   request.Proxy = proxy;
   using (var response = request.GetResponse())
   using (var reader = new System.IO.StreamReader(response.GetResponseStream())) return reader.ReadToEnd();
  }
 }
}`;

test('a plug-in that sets its own proxy or none still reaches loopback only', { skip: CLR_SKIP }, async (t) => {
  const fixture = await uploadedPlugin(t, ownProxySource);
  const { origin } = await service(t);
  const app = await createSimulator({ ...fixture, pluginOutbound: policy(origin) });
  ownedFixture(t).add(() => app.close());
  // Answers the status, the text the plug-in read and the refusals this request added.
  const send = async (...title) => {
    const denied = () => app.state().diagnostics.filter((note) => note.code === 'PLUGIN_CLR_OUTBOUND_DENIED');
    const before = denied().length;
    const response = await fetch(app.url + '/_api/fx_widgets', {
      method: 'POST',
      headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
      body: JSON.stringify({ fx_title: title.join(' ') }),
    });
    await response.text();
    const note = response.status === 204 ? app.store.snapshot().tables.fx_widget.at(-1).fx_note : null;
    return { status: response.status, note, denied: denied().slice(before) };
  };
  const received = { status: 204, note: 'Form received', denied: [] };
  for (const transport of ['HttpClient', 'HttpWebRequest', 'WebClient']) {
    for (const proxy of ['none', 'custom']) {
      const name = transport + ' ' + proxy;
      // .NET Framework sees the host of the connection, which is the proxy when there is one.
      let host = /http:\/\/example\.invalid\/x/;
      if (CLR_FRAMEWORK) host = proxy === 'custom' ? /http:\/\/proxy\.invalid:8080\// : /http:\/\/example\.invalid\//;
      assert.deepEqual(await send(transport, proxy, origin + 'local'), received, name);
      // The second request to a refused host is refused too.
      for (const url of ['http://example.invalid/x?secret=hidden', 'http://example.invalid/x', origin + 'redirect']) {
        const refused = await send(transport, proxy, url);
        assert.equal(refused.status, 400, name + ' ' + url);
        assert.ok(refused.denied.length > 0, name + ' ' + url + ' leaves a diagnostic');
        for (const { message, stepId } of refused.denied) {
          assert.equal(stepId, pluginId(3));
          assert.match(message, /permits loopback only/);
          assert.match(message, host);
          assert.doesNotMatch(message, /hidden/);
        }
      }
      assert.deepEqual(await send(transport, proxy, origin + 'local'), received, name + ' after the refusals');
    }
    // A rewrite needs the default proxy on .NET Framework. Without it the request must not leave the computer.
    const mapped = await send(transport, 'none', from + 'mapped');
    if (CLR_FRAMEWORK) {
      assert.equal(mapped.status, 400, transport);
      assert.match(mapped.denied.at(-1)?.message ?? '', /https:\/\/identity\.invalid\//);
    } else assert.deepEqual(mapped, received, transport);
  }
  const shared = await send('shared', from + 'shared');
  assert.equal(shared.status, 204);
  assert.equal(shared.note, CLR_FRAMEWORK ? 'refused' : 'Form received');
  assert.equal(shared.denied.length, CLR_FRAMEWORK ? 1 : 0);
});

// Takes its proxy from the variable, as the pipeline of the Azure SDK does.
const shellProxySource = `using System;
using System.Net;
using System.Net.Http;
using Microsoft.Xrm.Sdk;
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
namespace Invented.WidgetRules {
 public sealed class Validate : IPlugin {
  public void Execute(IServiceProvider services) {
   var context = (IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext));
   var target = (Entity)context.InputParameters["Target"];
   var proxy = Environment.GetEnvironmentVariable("HTTP_PROXY");
   using (var handler = new HttpClientHandler()) {
    if (proxy != null) handler.Proxy = new WebProxy(proxy);
    using (var client = new HttpClient(handler)) target["fx_note"] = client.GetStringAsync((string)target["fx_title"]).GetAwaiter().GetResult();
   }
  }
 }
}`;

// @test-kind security: a proxy of the shell that started Mirage does not carry a plug-in's request past the loopback check
test('a plug-in that reads the proxy of the shell still reaches loopback only', { skip: CLR_SKIP }, async (t) => {
  const fixture = await uploadedPlugin(t, shellProxySource);
  const { origin, worker } = await service(t);
  const received = [];
  worker.on('message', (request) => received.push(request.url));
  const before = process.env.HTTP_PROXY;
  process.env.HTTP_PROXY = origin;
  t.after(() => {
    if (before === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = before;
  });
  const app = await createSimulator(fixture);
  ownedFixture(t).add(() => app.close());
  const send = async (url) => {
    const response = await fetch(app.url + '/_api/fx_widgets', {
      method: 'POST',
      headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
      body: JSON.stringify({ fx_title: url }),
    });
    await response.text();
    return response.status;
  };
  assert.equal(await send('http://vault.contoso.invalid/secrets'), 400);
  assert.deepEqual(
    app
      .state()
      .diagnostics.filter((note) => note.code === 'PLUGIN_CLR_OUTBOUND_DENIED')
      .map((note) => note.message.replace(/^.*: /, '')),
    ['CLR plug-in HTTP permits loopback only. Refused http://vault.contoso.invalid/secrets'],
  );
  // The proxy answers this one; it is also the proof that nothing arrived before it.
  assert.equal(await send(origin + 'local'), 204);
  assert.equal(received.length, 1);
  assert.match(received[0], /\/local$/);
});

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
      const serviceApp = await service(t, { api: { origin, tenantId }, appId, secret, afterCommit: mode === 0 });
      const call = await clientCredentialsCall(app.dataverse, appId, secret);
      const done = once(serviceApp.worker, 'message', { signal: t.signal });
      const results = await Promise.all(
        [1, 2].map((i) => call('POST', 'fx_widgets', { fx_title: 'callback ' + serviceApp.origin + 'work/' + i })),
      );
      for (const response of results) assert.equal(response.status, 204, await response.text());
      if (mode === 0) serviceApp.worker.postMessage('committed');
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
  const response = await fetch(app.url + '/_sim/api/config?summary=1', {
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
    const fixture = await uploadedPlugin(t);
    const configDir = path.dirname(fixture.sourceDir);
    const reservation = await holdLoopbackPort();
    const { port } = reservation.address();
    await new Promise((resolve) => reservation.close(resolve));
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

const credentialPlugin = `using System;
using System.Collections.Generic;
using System.Net.Http;
using System.Runtime.Serialization.Json;
using Microsoft.Xrm.Sdk;
using Microsoft.Xrm.Sdk.Query;
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
namespace Invented.WidgetRules {
 public sealed class Token { public string access_token; }
 public sealed class Identity { public string UserId; }
 public sealed class Validate : IPlugin {
  static T Read<T>(HttpResponseMessage response) {
   response.EnsureSuccessStatusCode();
   using (var stream = response.Content.ReadAsStreamAsync().GetAwaiter().GetResult())
    return (T)new DataContractJsonSerializer(typeof(T)).ReadObject(stream);
  }
  public void Execute(IServiceProvider services) {
   var factory = (IOrganizationServiceFactory)services.GetService(typeof(IOrganizationServiceFactory));
   var service = factory.CreateOrganizationService(null);
   var query = new QueryExpression("environmentvariablevalue") { ColumnSet = new ColumnSet("schemaname", "value") };
   var settings = new Dictionary<string,string>();
   foreach (var row in service.RetrieveMultiple(query).Entities) {
    var schema = (string)row["schemaname"];
    settings[schema] = (string)row["value"];
    if (schema != "fx_ClientSecret") continue;
    var single = service.Retrieve(row.LogicalName, row.Id, new ColumnSet("value"));
    var request = new OrganizationRequest("RetrieveEnvironmentVariableValue");
    request["DefinitionSchemaName"] = schema;
    if (settings[schema] != (string)single["value"] || settings[schema] != (string)service.Execute(request).Results["Value"])
     throw new Exception("Different SDK values for the same variable");
   }
   var authority = settings["fx_Authority"];
   if (!authority.EndsWith("/" + settings["fx_TenantId"])) throw new Exception("Wrong local authority tenant");
   var origin = new Uri(authority).GetLeftPart(UriPartial.Authority);
   using (var client = new HttpClient()) {
    var form = new FormUrlEncodedContent(new Dictionary<string,string> {
     {"grant_type","client_credentials"}, {"scope",origin + "/.default"},
     {"client_id", settings["fx_ClientId"]}, {"client_secret", settings["fx_ClientSecret"]}
    });
    var response = client.PostAsync(authority + "/oauth2/v2.0/token", form).GetAwaiter().GetResult();
    var token = Read<Token>(response);
    client.DefaultRequestHeaders.Add("Authorization", "Bearer " + token.access_token);
    var context = (IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext));
    var target = (Entity)context.InputParameters["Target"];
    var who = client.GetAsync(origin + "/api/data/v9.2/WhoAmI").GetAwaiter().GetResult();
    target["fx_note"] = Read<Identity>(who).UserId;
    // Deliberately trace the synthetic value to exercise both redaction paths.
    ((ITracingService)services.GetService(typeof(ITracingService))).Trace(
      "bound=" + settings["fx_ClientSecret"] + " authority=" + authority + " relay=" + settings["fx_Relay"]);
   }
  }
 }
}`;

// Check the generated secret inside its owning process. Only booleans leave the service.
const credentialCompanion = `
import fs from 'node:fs/promises';
import http from 'node:http';
const { PORT, MIRAGE_ORIGIN, MIRAGE_CLIENT_SECRET: secret, MIRAGE_COMPANION_ORIGIN: origin,
  MIRAGE_AUTHORITY_URL: authority, MIRAGE_DATAVERSE_ORIGIN: api, MIRAGE_CLIENT_ID: id,
  MIRAGE_TENANT_ID: tenant, SECRET, AUTHORITY, CLIENT, TENANT } = process.env;
http.createServer(async (req, res) => {
  if(req.url === '/ready') return res.end();
  const saved = await fs.readFile('checkpoint.json', 'utf8');
  const logs = await (await fetch(MIRAGE_ORIGIN+'/_sim/api/logs')).json();
  const traces = await (await fetch(MIRAGE_ORIGIN+'/_sim/api/trace/export?format=json')).json();
  const exported = await (await fetch(MIRAGE_ORIGIN+'/_sim/api/state/export')).json();
  const clean = text => ![secret, origin, authority, api].some(value => text.includes(value));
  res.end(JSON.stringify({
    interpolated: Boolean(secret && SECRET === secret && AUTHORITY === authority && CLIENT === id && TENANT === tenant),
    checkpoint: clean(saved),
    logs: Boolean(logs.items?.length && clean(JSON.stringify(logs.items))),
    traces: Boolean(traces.traces?.length && !JSON.stringify(traces).includes(secret)),
    exported: Boolean(exported.tables && clean(JSON.stringify(exported))),
  }));
}).listen(Number(PORT),'127.0.0.1');`;

test(
  'a CLR step obtains a local token using ephemeral companion credentials from SDK environment variables',
  { skip: CLR_SKIP },
  async (t) => {
    const fixture = await uploadedPlugin(t, credentialPlugin);
    const dir = path.dirname(fixture.sourceDir);
    const stateFile = path.join(dir, 'checkpoint.json');
    const appId = pluginId(101);
    const environmentVariables = {
      fx_ClientId: '${clientId}',
      fx_ClientSecret: '${clientSecret}',
      fx_TenantId: '${tenantId}',
      fx_Authority: '${authorityUrl}',
      fx_Relay: '${origin}',
    };
    for (const name of Object.keys(environmentVariables)) {
      const folder = path.join(fixture.solutionRoots[0], 'environmentvariabledefinitions', name);
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(
        path.join(folder, 'environmentvariabledefinition.xml'),
        '<environmentvariabledefinition schemaname="' +
          name +
          '"><type>100000000</type></environmentvariabledefinition>',
      );
    }
    await fs.writeFile(path.join(dir, 'relay.mjs'), credentialCompanion);
    const relay = {
      name: 'relay',
      port: 0,
      command: [process.execPath, 'relay.mjs'],
      readinessPath: '/ready',
      entraAuthority: 'local',
      clientId: appId,
      environmentVariables,
      env: { SECRET: '${clientSecret}', AUTHORITY: '${authorityUrl}', CLIENT: '${clientId}', TENANT: '${tenantId}' },
    };
    const startupProfile = parseSetting('profiles', { team: { companionServices: [relay] } }, { base: dir }).team;
    const app = await createSimulator({
      ...fixture,
      stateFile,
      trace: { level: 'full' },
      persistence: { journalThresholdBytes: 0 },
      startupProfile,
      dataverse: {
        enabled: true,
        port: 0,
        tls: false,
        applications: [{ appId, displayName: 'Synthetic relay', roles: ['System Administrator'] }],
      },
    });
    ownedFixture(t).add(() => app.close());
    await app.store.transact(() => {
      app.store.tableRows('organization')[0].plugintracelogsetting = 2;
    });
    const response = await fetch(app.url + '/_api/fx_widgets', {
      method: 'POST',
      headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
      body: JSON.stringify({ fx_title: 'Local grant' }),
    });
    await response.arrayBuffer();
    assert.equal(response.status, 204);
    const marker = 'bound=[companion secret] authority=[companion value] relay=[companion value]';
    assert.ok(app.state().diagnostics.some((note) => note.code === 'PLUGIN_CLR_TRACE' && note.message === marker));
    const expected = app.store.state.tables.systemuser.find((user) => user.applicationid === appId).systemuserid;
    const port = Number(new URL(app.store.state.simulator.environmentVariables.fx_Relay).port);
    assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
    const origin = 'http://127.0.0.1:' + port;
    const check = async () => {
      const state = await readStateFile(stateFile);
      assert.equal((await fs.readFile(stateFile)).includes(origin), false);
      assert.equal(state.tables.fx_widget.at(-1).fx_note, expected);
      assert.ok(state.tables.plugintracelog.some((row) => row.messageblock === marker));
      assert.equal(
        state.tables.environmentvariablevalue.some((row) => Object.hasOwn(environmentVariables, row.schemaname)),
        false,
      );
      assert.deepEqual(Object.keys(state.simulator.environmentVariables ?? {}), []);
    };
    assert.deepEqual(await (await fetch(origin + '/check', { redirect: 'error' })).json(), {
      interpolated: true,
      checkpoint: true,
      logs: true,
      traces: true,
      exported: true,
    });
    await check();
    await app.close();
    await check();
  },
);

const chattyPlugin = `using System;
using Microsoft.Xrm.Sdk;
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
namespace Invented.WidgetRules {
 public sealed class Validate : IPlugin {
  public void Execute(IServiceProvider services) {
   var tracing = (ITracingService)services.GetService(typeof(ITracingService));
   for (var line = 0; line < 320; line++) tracing.Trace("ok " + line);
  }
 }
}`;

// @test-kind contract: Paqvilo's own diagnostics list and runtime log; no native behaviour is claimed.
test(
  'a chatty successful CLR trace logs no warning and leaves every earlier finding',
  { skip: CLR_SKIP },
  async (t) => {
    const app = await createSimulator({
      ...(await uploadedPlugin(t, chattyPlugin)),
      logs: { retain: 2000 },
      trace: { level: 'full' },
    });
    ownedFixture(t).add(() => app.close());
    const read = async (route) => (await fetch(app.url + '/_sim/api' + route)).json();
    // An earlier finding the plug-in output used to push out of the shared 300-entry buffer.
    assert.equal((await fetch(app.url + '/_api/undeclared_rows')).status >= 400, true);
    const findings = (list) => list.filter((item) => item.code !== 'PLUGIN_CLR_TRACE');
    const before = findings((await read('/diagnostics')).diagnostics);
    assert.ok(before.some((item) => item.path === '/_api/undeclared_rows'));
    const response = await fetch(app.url + '/_api/fx_widgets', {
      method: 'POST',
      headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
      body: JSON.stringify({ fx_title: 'Chatty' }),
    });
    assert.equal(response.status, 204, await response.text());
    const after = (await read('/diagnostics')).diagnostics;
    const traces = after.filter((item) => item.code === 'PLUGIN_CLR_TRACE');
    assert.equal(traces.length, 300, 'the output buffer has its own bound');
    assert.equal(traces.at(-1).message, 'ok 319', 'and keeps the latest lines');
    assert.ok(traces.every((item) => item.severity === 'info' && item.traceId));
    for (const finding of before)
      assert.ok(
        after.some((item) => isDeepStrictEqual(item, finding)),
        finding.code,
      );
    const lines = (await read('/logs?type=diagnostic&limit=1000')).items ?? [];
    const traceLines = lines.filter((line) => line.diagnostic?.code === 'PLUGIN_CLR_TRACE');
    assert.equal(traceLines.length, 320);
    assert.deepEqual([...new Set(traceLines.map((line) => line.level))], ['info']);
  },
);

// @test-kind contract: a CLR host never outlives its runtime, whether that was asked to stop or killed.
test(
  'a CLR host ends with a runtime that is hung up and with one that is killed',
  { skip: CLR_SKIP || (process.platform === 'win32' && 'Windows has no hang-up signal') },
  async (t) => {
    const fixture = await uploadedPlugin(t);
    const target = await service(t);
    const options = path.join(path.dirname(fixture.sourceDir), 'runtime-options.json');
    await fs.writeFile(options, JSON.stringify(fixture));
    for (const signal of ['SIGHUP', 'SIGKILL']) {
      const script = fileURLToPath(new URL('./fixtures/clr-runtime-process.mjs', import.meta.url));
      const child = spawn(process.execPath, [script, options, target.origin + 'token'], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      ownedFixture(t).add(() => child.kill('SIGKILL'));
      const closed = once(child, 'exit');
      const [note] = await once(child.stdout, 'data');
      const host = Number(/^Form received (\d+)/.exec(String(note))?.[1]);
      assert.ok(host > 1 && isAlive(host), String(note));
      child.kill(signal);
      assert.deepEqual(await closed, signal === 'SIGHUP' ? [0, null] : [null, 'SIGKILL']);
      while (isAlive(host)) await delay(50);
    }
  },
);
