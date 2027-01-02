// @test-kind contract: a CLR step can wait for a local service that authenticates and reads committed organization data.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { createSimulator } from '../server.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createChangeLog, nextRowVersion } from '../lib/dataverse-changes.mjs';
import { besideWaitingStep, runAtomic } from '../lib/dataverse-transaction-context.mjs';
import { createRequestContext, runWithRequest } from '../lib/request-context.mjs';
import { NS } from '../lib/dataverse-soap-xml.mjs';
import { stateTrackingChecks } from '../lib/state-tracking.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { CLR_SKIP, clrSdk, compileClr } from './fixtures/clr-sdk.mjs';
import { entityValue, execute, pair, refValue, str, valueEl } from './support/soap-requests.mjs';
import { clientCredentialsCall, signedInRequester } from './support/web-api.mjs';
import { assemblyXml, disableSteps, pluginFixture, pluginId, stepXml } from './plugin-fixture.mjs';

// Every copy a waiting step makes on first use is compared with a whole copy, and a difference fails the call.
test.before(() => {
  stateTrackingChecks.verify = true;
});
test.after(() => {
  stateTrackingChecks.verify = false;
});

const source = `using System;
using System.Net.Http;
using Microsoft.Xrm.Sdk;
using Microsoft.Xrm.Sdk.Messages;
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
namespace Invented.WidgetRules {
 public sealed class Validate : IPlugin {
  public void Execute(IServiceProvider services) {
   var context = (IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext));
   var factory = (IOrganizationServiceFactory)services.GetService(typeof(IOrganizationServiceFactory));
   var service = factory.CreateOrganizationService(null);
   if (context.MessageName == "Retrieve" && context.Stage == 20) {
    var before = new Entity("fx_widget", context.PrimaryEntityId);
    before["fx_note"] = "from pre-operation";
    service.Update(before);
    return;
   }
   if (context.MessageName == "Retrieve" || context.MessageName == "RetrieveMultiple") {
    if (context.Mode != 0 || context.Stage != 40) throw new Exception("Unexpected read step");
    using (var client = new HttpClient()) {
     client.Timeout = TimeSpan.FromSeconds(10);
     var path = "https://companion.invalid/reads/" + context.MessageName + "/" + context.Depth;
     client.PostAsync(path, new StringContent("${pluginId(88)}")).GetAwaiter().GetResult().EnsureSuccessStatusCode();
    }
    return;
   }
   if (context.PrimaryEntityName == "fx_job" && context.MessageName != "Create") {
    if (context.Mode != 0 || !context.IsInTransaction || context.Stage != 40) throw new Exception("Wrong state context");
    using (var stateClient = new HttpClient()) {
     stateClient.Timeout = TimeSpan.FromSeconds(10);
     var path = "https://companion.invalid/state/" + context.MessageName;
     stateClient.PostAsync(path, new StringContent(context.PrimaryEntityId.ToString())).GetAwaiter().GetResult().EnsureSuccessStatusCode();
    }
    return;
   }
   var target = (Entity)context.InputParameters["Target"];
   var url = (string)target["fx_title"];
   if (url.EndsWith("/read")) {
    var columns = new Microsoft.Xrm.Sdk.Query.ColumnSet("fx_title");
    var record = service.Retrieve("fx_widget", new Guid("${pluginId(88)}"), columns);
    var rows = service.RetrieveMultiple(new Microsoft.Xrm.Sdk.Query.QueryExpression("fx_widget") { ColumnSet = columns });
    if ((string)record["fx_title"] != "committed" || rows.Entities.Count != 2) throw new Exception("Missing read data");
    return;
   }
   if (url.EndsWith("/conflict") || context.Stage == 20) {
    var tentative = new Entity("fx_widget", new Guid("${pluginId(88)}"));
    tentative["fx_note"] = "uncommitted";
    service.Update(tentative);
   }
   using (var client = new HttpClient()) {
    client.Timeout = TimeSpan.FromSeconds(10);
    if (context.PrimaryEntityName == "fx_job") {
     var depth = url.EndsWith("/batch") ? 3 : (url.EndsWith("/transaction") || url.EndsWith("/upsert")) ? 1 : 2;
     if (context.Mode != 0 || !context.IsInTransaction || context.Depth != depth) throw new Exception("Wrong child context " + context.Depth);
     var child = client.PostAsync(url + "/nested", new StringContent(context.PrimaryEntityId.ToString())).GetAwaiter().GetResult();
     child.EnsureSuccessStatusCode();
     return;
    }
    if (url.Contains("/jobs/")) {
     if (context.IsInTransaction != (context.Mode == 0)) throw new Exception("Wrong transaction context");
     var job = new Entity("fx_job");
     job["fx_title"] = url;
     if (context.Stage == 40) job["fx_widgetid"] = target.ToEntityReference();
     Guid id;
     if (url.EndsWith("/batch")) {
      var batch = new ExecuteMultipleRequest {
       Requests = new OrganizationRequestCollection {new CreateRequest { Target = job }},
       Settings = new ExecuteMultipleSettings { ContinueOnError = false, ReturnResponses = true }
      };
      var response = (ExecuteMultipleResponse)service.Execute(batch);
      if (response.IsFaulted) throw new InvalidPluginExecutionException(response.Responses[0].Fault.Message);
      id = ((CreateResponse)response.Responses[0].Response).id;
     } else if (url.EndsWith("/transaction")) {
      var transaction = new ExecuteTransactionRequest {
       Requests = new OrganizationRequestCollection {new CreateRequest { Target = job }},
       ReturnResponses = true
      };
      id = ((CreateResponse)((ExecuteTransactionResponse)service.Execute(transaction)).Responses[0]).id;
     } else if (url.EndsWith("/upsert")) {
      job.Id = Guid.NewGuid();
      var response = (UpsertResponse)service.Execute(new UpsertRequest { Target = job });
      if (!response.RecordCreated || response.Target.Id != job.Id) throw new Exception("Wrong Upsert response");
      id = response.Target.Id;
     } else id = service.Create(job);
     if (url.EndsWith("/state")) {
      var request = new OrganizationRequest("SetState");
      request["EntityMoniker"] = new EntityReference("fx_job", id);
      request["State"] = new OptionSetValue(1);
      request["Status"] = new OptionSetValue(2);
      service.Execute(request);
      var restore = new Entity("fx_job", id);
      restore["statecode"] = new OptionSetValue(0);
      restore["statuscode"] = new OptionSetValue(1);
      service.Update(restore);
      return;
     }
     if (url.EndsWith("/throw")) throw new InvalidPluginExecutionException("Refused after create");
     if (url.EndsWith("/duplicate")) {
      var second = new Entity("fx_job");
      second["fx_title"] = "Discard this job";
      var lines = new EntityCollection();
      var key = new Guid("${pluginId(77)}");
      lines.Entities.Add(new Entity("fx_line", key));
      lines.Entities.Add(new Entity("fx_line", key));
      second.RelatedEntities.Add(new Relationship("fx_job_lines"), lines);
      service.Create(second);
      throw new Exception("Duplicate line was accepted");
     }
     var created = client.PostAsync(url + "/created", new StringContent(id.ToString())).GetAwaiter().GetResult();
     created.EnsureSuccessStatusCode();
     var change = new Entity("fx_job", id);
     change["fx_note"] = "updated";
     service.Update(change);
     var updated = client.PostAsync(url + "/updated", new StringContent(id.ToString())).GetAwaiter().GetResult();
     updated.EnsureSuccessStatusCode();
     if (url.EndsWith("/reject")) throw new InvalidPluginExecutionException("Refused after update");
     return;
    }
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

async function accessToken(api, appId, secret) {
  const response = await fetch(`${api.origin}/${api.tenantId}/oauth2/v2.0/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: appId,
      client_secret: secret,
      scope: `${api.origin}/.default`,
    }),
  });
  return (await response.json()).access_token;
}

/** A multipart $batch with one changeset of `parts` ([method, path, body]); answers the statuses of its parts. */
async function changeset(app, token, parts) {
  const lines = parts.flatMap(([method, path, body], index) => [
    '--change',
    'Content-Type: application/http',
    'Content-Transfer-Encoding: binary',
    `Content-ID: ${index + 1}`,
    '',
    `${method} ${app.dataverse.origin}/api/data/v9.2/${path} HTTP/1.1`,
    'Content-Type: application/json',
    '',
    JSON.stringify(body),
  ]);
  const response = await fetch(`${app.dataverse.origin}/api/data/v9.2/$batch`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'multipart/mixed;boundary=batch' },
    body: [
      '--batch',
      'Content-Type: multipart/mixed;boundary=change',
      '',
      ...lines,
      '--change--',
      '--batch--',
      '',
    ].join('\r\n'),
  });
  return [...(await response.text()).matchAll(/^HTTP\/1\.1 (\d+)/gm)].map(([, status]) => Number(status));
}

async function soapStatus(app, token, message, xml) {
  const response = await fetch(`${app.dataverse.origin}/XRMServices/2011/Organization.svc/web`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'text/xml; charset=utf-8',
      SOAPAction: `${NS.svc}/IOrganizationService/Execute`,
    },
    body: xml,
  });
  const text = await response.text();
  assert.equal(response.status, 200, `${message}: ${text}`);
  return [response.status];
}

async function callbackFixture(
  t,
  mode,
  { overlap = false, timeoutMs, stage = 40, jobs = false, nested = false, reads = false, answer = null } = {},
) {
  const fixture = await pluginFixture(t);
  const initial = fixture.app.store.snapshot();
  await fixture.app.close();
  initial.tables.fx_widget.push({ fx_widgetid: pluginId(88), fx_title: 'committed' });
  await disableSteps(fixture.solution, 4, 11);
  if (jobs) {
    initial.mappings.fx_job = {
      entitySet: 'fx_jobs',
      idColumn: 'fx_jobid',
      fields: {
        fx_widgetid: { dataverseType: 'lookup', targets: ['fx_widget'] },
        fx_title: { type: 'string' },
        fx_note: { type: 'string' },
      },
    };
    initial.mappings.fx_job.relationships = {
      lines: { schemaName: 'fx_job_lines', entity: 'fx_line', from: 'fx_jobid', to: 'fx_jobid', many: true },
    };
    initial.mappings.fx_line = {
      entitySet: 'fx_lines',
      idColumn: 'fx_lineid',
      fields: { fx_jobid: { dataverseType: 'lookup', targets: ['fx_job'] } },
    };
    initial.tables.fx_job = [];
    initial.tables.fx_line = [];
  }
  if (reads)
    for (const [index, [message, stage]] of [
      ['Retrieve', 20],
      ['Retrieve', 40],
      ['RetrieveMultiple', 40],
    ].entries())
      await fs.writeFile(
        path.join(fixture.solution, 'SdkMessageProcessingSteps', pluginId(index + 5) + '.xml'),
        stepXml(index + 5, { message, stage }),
      );
  if (nested)
    for (const [index, message] of ['Create', 'Update', 'SetStateDynamicEntity'].entries())
      await fs.writeFile(
        path.join(fixture.solution, 'SdkMessageProcessingSteps', pluginId(index + 4) + '.xml'),
        stepXml(index + 4, {
          entity: 'fx_job',
          stage: 40,
          message,
          attributes: message === 'Update' ? 'statecode' : '',
        }),
      );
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
    ...((timeoutMs || jobs) && {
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
      if (answer) {
        observations.push(
          await answer({ app, call, path: req.url, id, token: () => accessToken(app.dataverse, appId, secret) }),
        );
        res.end((await who.json()).UserId);
        return;
      }
      if (jobs) {
        const job = await call('GET', 'fx_jobs(' + id + ')?$select=fx_jobid,fx_note,_fx_widgetid_value');
        const row = await job.json();
        const pending = await call('GET', 'asyncoperations?$select=statuscode');
        assert.equal(pending.status, 200);
        observations.push({
          path: req.url,
          user: (await who.json()).UserId,
          status: job.status,
          id: row.fx_jobid,
          note: row.fx_note,
          parent: row._fx_widgetid_value,
          error: row.error?.code,
          jobs: (await pending.json()).value.map((entry) => entry.statuscode),
        });
        res.writeHead(mode ? 202 : 200).end();
        return;
      }
      const rows = await call('GET', 'fx_widgets?$select=fx_widgetid,fx_title,fx_note');
      if (req.url === '/reject') {
        const response = await fetch(app.url + '/_api/fx_widgets?$select=fx_widgetid');
        assert.equal(response.status, 200);
        const { value } = await response.json();
        assert.equal(
          value.some((row) => row.fx_widgetid === id),
          false,
        );
      }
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
  const origin = 'http://127.0.0.1:' + service.address().port + '/';
  const from = 'https://companion.invalid/';
  if (jobs) {
    await app.store.transact(() => {
      app.store.tableRows('organization')[0].plugintracelogsetting = 2;
    });
    const config = await fetch(app.url + '/_sim/api/config', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
      body: JSON.stringify({ pluginOutbound: { entraAuthority: 'local', rewrites: [{ from, to: origin }] } }),
    });
    assert.equal(config.status, 200, await config.text());
  }
  const post = (name) => call('POST', 'fx_widgets', { fx_title: (jobs ? from + 'jobs/' : origin) + name });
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
  return { app, call, post, observations, systemuserid, first: first.promise, options, representation };
}

test(
  'PostOperation read callbacks authenticate once per Web API, portal and nested CLR SDK read',
  { skip: CLR_SKIP },
  async (t) => {
    const { app, call, post, observations, systemuserid } = await callbackFixture(t, 1, { jobs: true, reads: true });
    const xml = '<fetch><entity name="fx_widget"><attribute name="fx_title" /></entity></fetch>';
    const list = 'fx_widgets?$select=fx_title';
    // During another transaction the read has its own private copy. Its PreOperation SDK write must be
    // visible to the main read after the CLR yields, while the other transaction still sees the original row.
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers();
    const writer = app.store.transact(
      () => {
        entered.resolve();
        return release.promise;
      },
      { isolated: true },
    );
    await entered.promise;
    try {
      const single = await call('GET', 'fx_widgets(' + pluginId(88) + ')?$select=fx_title,fx_note');
      assert.equal(single.status, 200);
      const row = await single.json();
      assert.equal(row.fx_title, 'committed');
      assert.equal(row.fx_note, 'from pre-operation');
      assert.equal(app.store.tableRows('fx_widget')[0].fx_note, undefined);
    } finally {
      release.resolve();
      await writer;
    }
    await app.store.settleReadLanes();
    assert.equal(app.store.tableRows('fx_widget')[0].fx_note, 'from pre-operation');
    for (const get of [
      () => call('GET', list),
      () => call('GET', 'fx_widgets?fetchXml=' + encodeURIComponent(xml)),
      () => fetch(app.url + '/_api/' + list),
    ]) {
      const response = await get();
      assert.equal(response.status, 200);
      assert.deepEqual(
        (await response.json()).value.map((row) => row.fx_title),
        ['committed'],
      );
    }
    const created = await post('read');
    assert.equal(created.status, 204, await created.text());
    await app.settle();
    const [job] = app.store.tableRows('asyncoperation');
    assert.equal(job.statuscode, 30, job.friendlymessage);
    assert.deepEqual(
      observations.map(({ path, user, jobs }) => [path, user, jobs]),
      [
        ['/reads/Retrieve/1', systemuserid, []],
        ...Array.from({ length: 3 }, () => ['/reads/RetrieveMultiple/1', systemuserid, []]),
        ['/reads/Retrieve/2', systemuserid, [20]],
        ['/reads/RetrieveMultiple/2', systemuserid, [20]],
      ],
    );
  },
);

for (const stage of [20, 40]) {
  test(
    `rewritten sync stage ${stage} callbacks can authenticate before the parent commits or rolls back`,
    { skip: CLR_SKIP },
    async (t) => {
      const { app, post, observations, systemuserid } = await callbackFixture(t, 0, { jobs: true, stage });
      const rejected = await post('reject');
      assert.equal(rejected.status, 400);
      assert.match(await rejected.text(), /Refused after update/);
      assert.equal(app.store.tableRows('fx_widget').length, 1);
      assert.deepEqual(app.store.tableRows('fx_job'), []);
      const accepted = await post('accept');
      assert.equal(accepted.status, 204, await accepted.text());
      assert.equal(app.store.tableRows('fx_widget').length, 2);
      assert.deepEqual(
        app.store.tableRows('fx_job').map((row) => row.fx_note),
        ['updated'],
      );
      assert.deepEqual(
        observations.map(({ path, user, status, error, jobs }) => [path, user, status, error, jobs]),
        ['reject/created', 'reject/updated', 'accept/created', 'accept/updated'].map((suffix) => [
          '/jobs/' + suffix,
          systemuserid,
          404,
          '0x80040217',
          [],
        ]),
      );
    },
  );
}

for (const nested of [false, true]) {
  test(
    `async CLR publishes each SDK write before the next callback and retains it on failure (nested sync step: ${nested})`,
    { skip: CLR_SKIP },
    async (t) => {
      const { app, post, observations, systemuserid, options } = await callbackFixture(t, 1, { jobs: true, nested });
      const response = await post('reject');
      assert.equal(response.status, 204, await response.text());
      await app.settle();
      const [job] = app.store.tableRows('asyncoperation');
      assert.equal(job.friendlymessage, 'Refused after update');
      assert.equal(job.statuscode, 31);
      const [created] = app.store.tableRows('fx_job');
      const parent = app.store.tableRows('fx_widget')[1].fx_widgetid;
      assert.deepEqual(
        observations.map(({ path, user, status, id, note, parent, jobs }) => [
          path,
          user,
          status,
          id,
          note ?? null,
          parent,
          jobs,
        ]),
        [
          ...(nested ? [['/jobs/reject/nested', systemuserid, 404, undefined, null, undefined, [20]]] : []),
          ['/jobs/reject/created', systemuserid, 200, created.fx_jobid, null, parent, [20]],
          ['/jobs/reject/updated', systemuserid, 200, created.fx_jobid, 'updated', parent, [20]],
        ],
      );
      const immediate = await post('throw');
      assert.equal(immediate.status, 204, await immediate.text());
      await app.settle();
      const success = await post('accept');
      assert.equal(success.status, 204, await success.text());
      await app.settle();
      const check = (store) => {
        assert.deepEqual(
          store.tableRows('asyncoperation').map((row) => row.statuscode),
          [31, 31, 30],
        );
        assert.equal(store.tableRows('asyncoperation')[1].friendlymessage, 'Refused after create');
        assert.deepEqual(
          store
            .tableRows('plugintracelog')
            .filter((row) => row.mode === 1)
            .map((row) => Boolean(row.exceptiondetails)),
          [true, true, false],
        );
        assert.deepEqual(
          store.tableRows('fx_job').map((row) => row.fx_note),
          ['updated', undefined, 'updated'],
        );
      };
      check(app.store);
      await app.close();
      const restart = await createSimulator(options);
      ownedFixture(t).add(() => restart.close());
      check(restart.store);
    },
  );
}

test(
  'a failed async SDK deep insert discards every row of that call and retains the prior call',
  { skip: CLR_SKIP },
  async (t) => {
    const { app, post } = await callbackFixture(t, 1, { jobs: true });
    const result = await post('duplicate');
    assert.equal(result.status, 204, await result.text());
    await app.settle();
    const [job] = app.store.tableRows('asyncoperation');
    assert.equal(job.statuscode, 31);
    assert.match(job.friendlymessage, /matching key values already exists/);
    assert.deepEqual(
      app.store.tableRows('fx_job').map((row) => row.fx_title),
      ['https://companion.invalid/jobs/duplicate'],
    );
    assert.deepEqual(app.store.tableRows('fx_line'), []);
  },
);

for (const mode of [0, 1]) {
  test(
    `nested SDK ExecuteMultiple, ExecuteTransaction, Upsert and SetState callbacks return in mode ${mode}`,
    { skip: CLR_SKIP },
    async (t) => {
      const { app, post, observations, systemuserid } = await callbackFixture(t, mode, { jobs: true, nested: true });
      for (const suffix of ['batch', 'transaction', 'upsert']) {
        const result = await post(suffix);
        assert.equal(result.status, 204, await result.text());
        await app.settle();
        if (mode) {
          const job = app.store.tableRows('asyncoperation').at(-1);
          assert.equal(job.statuscode, 30, job.friendlymessage);
        }
        assert.deepEqual(
          observations.splice(0).map(({ path, user, status }) => [path, user, status]),
          [
            ['/jobs/' + suffix + '/nested', systemuserid, 404],
            ['/jobs/' + suffix + '/created', systemuserid, mode ? 200 : 404],
            ['/jobs/' + suffix + '/updated', systemuserid, mode ? 200 : 404],
          ],
        );
      }
      assert.deepEqual(
        app.store.tableRows('fx_job').map((row) => row.fx_note),
        ['updated', 'updated', 'updated'],
      );
      const result = await post('state');
      assert.equal(result.status, 204, await result.text());
      await app.settle();
      if (mode) {
        const job = app.store.tableRows('asyncoperation').at(-1);
        assert.equal(job.statuscode, 30, job.friendlymessage);
      }
      const visibility = mode ? 200 : 404;
      assert.deepEqual(
        observations.map(({ path, user, status }) => [path, user, status]),
        [
          ['/jobs/state/nested', systemuserid, 404],
          ['/state/Update', systemuserid, visibility],
          ['/state/SetStateDynamicEntity', systemuserid, visibility],
          ['/state/SetStateDynamicEntity', systemuserid, visibility],
          ['/state/Update', systemuserid, visibility],
        ],
      );
      assert.equal(app.store.tableRows('fx_job').at(-1).statecode, 0);
    },
  );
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

/** Resolves once a request commits this note on the widget that the waiting step holds. */
function committedNote(store, note) {
  const { promise, resolve } = Promise.withResolvers();
  store.addCommittedEvents((batch) => {
    if (batch.some(({ entity, row }) => entity === 'fx_widget' && row.fx_note === note)) resolve();
  });
  return promise;
}

// As in Dataverse, where the transaction of the step holds the row until it ends: the service waits for the step and the
// step for the service, until the step's own HTTP client gives up.
test(
  'a Web API update of a row that the step holds waits until the step fails, and then commits',
  { skip: CLR_SKIP },
  async (t) => {
    const { app, post, observations } = await callbackFixture(t, 0);
    const written = committedNote(app.store, '/conflict');
    const response = await post('conflict');
    assert.equal(response.status, 400);
    assert.match(await response.text(), /HttpClient\.Timeout of 10 seconds|A task was canceled/);
    assert.equal(observations[0].committed, true);
    await written;
    assert.deepEqual(
      app.store.tableRows('fx_widget').map((row) => row.fx_note),
      ['/conflict'],
    );
  },
);

// What the service a waiting step calls writes, by request path; each answers the statuses it got.
const CONTACT = pluginId(300);
const created = (name) => entityValue('contact', [pair('lastname', str(name))]);
const serviceWrites = {
  changeset: async ({ app, token }) =>
    changeset(app, await token(), [
      ['POST', 'contacts', { lastname: 'changeset 1' }],
      ['POST', 'contacts', { lastname: 'changeset 2' }],
    ]),
  // Parts outside a changeset, then a group: each is a transaction of its own.
  'json-batch': async ({ call }) => {
    const part = (id, extra) => ({
      id,
      method: 'POST',
      url: 'contacts',
      headers: { 'content-type': 'application/json' },
      body: { lastname: `json-batch ${id}` },
      ...extra,
    });
    const response = await call('POST', '$batch', { requests: [part('1'), part('2', { atomicityGroup: 'g' })] });
    return [...(await response.text()).matchAll(/^HTTP\/1\.1 (\d+)/gm)].map(([, status]) => Number(status));
  },
  'bulk-message': async ({ call }) => {
    const Targets = ['bulk-message 1', 'bulk-message 2'].map((lastname) => ({
      '@odata.type': 'Microsoft.Dynamics.CRM.contact',
      lastname,
    }));
    return [(await call('POST', 'contacts/Microsoft.Dynamics.CRM.CreateMultiple', { Targets })).status];
  },
  'soap-transaction': async ({ app, token }) => {
    const requests = ['soap-transaction 1', 'soap-transaction 2'].map(
      (name) =>
        `<a:OrganizationRequest i:type="a:CreateRequest"><a:Parameters>${pair('Target', created(name))}</a:Parameters></a:OrganizationRequest>`,
    );
    const xml = execute('ExecuteTransactionRequest', 'ExecuteTransaction', [
      pair('Requests', valueEl('a:OrganizationRequestCollection', requests.join(''))),
      pair('ReturnResponses', valueEl('c:boolean', 'true')),
    ]);
    return soapStatus(app, await token(), 'ExecuteTransaction', xml);
  },
  'named-message': async ({ app, call, token }) => {
    const { UserId } = await (await call('GET', 'WhoAmI')).json();
    const xml = execute('AssignRequest', 'Assign', [
      pair('Target', refValue('contact', CONTACT)),
      pair('Assignee', refValue('systemuser', UserId)),
    ]);
    return soapStatus(app, await token(), 'Assign', xml);
  },
  'portal-write': async ({ app }) => {
    const response = await fetch(`${app.url}/_api/fx_widgets(${pluginId(88)})`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
      body: JSON.stringify({ fx_title: 'portal-write' }),
    });
    return [response.status];
  },
};
// The rows a service sees through the Web API while the step still waits for it.
const committedNames = async (call) => {
  const contacts = (await (await call('GET', 'contacts?$select=lastname')).json()).value.map((row) => row.lastname);
  const widgets = (await (await call('GET', 'fx_widgets?$select=fx_title')).json()).value.map((row) => row.fx_title);
  return [...contacts, ...widgets].sort((a, b) => String(a).localeCompare(String(b)));
};

test('atomic requests of a service commit while the CLR step that called it waits', { skip: CLR_SKIP }, async (t) => {
  const { app, call, post, observations } = await callbackFixture(t, 0, {
    answer: async (request) => {
      const name = request.path.slice(1);
      const statuses = await serviceWrites[name](request);
      return { name, statuses, seen: (await committedNames(request.call)).filter((row) => row?.startsWith(name)) };
    },
  });
  const contact = await call('POST', 'contacts', { contactid: CONTACT, lastname: 'Assigned' });
  assert.equal(contact.status, 204, await contact.text());
  // The step throws when its service does not answer within 10 seconds, so 204 proves that no request waited for it.
  for (const name of Object.keys(serviceWrites)) {
    const response = await post(name);
    assert.equal(response.status, 204, `${name}: ${await response.text()}`);
  }
  const two = (name) => [`${name} 1`, `${name} 2`];
  assert.deepEqual(observations, [
    { name: 'changeset', statuses: [204, 204], seen: two('changeset') },
    { name: 'json-batch', statuses: [204, 204], seen: two('json-batch') },
    { name: 'bulk-message', statuses: [200], seen: two('bulk-message') },
    { name: 'soap-transaction', statuses: [200], seen: two('soap-transaction') },
    { name: 'named-message', statuses: [200], seen: [] },
    { name: 'portal-write', statuses: [204], seen: ['portal-write'] },
  ]);
  assert.equal(app.store.isolatedCount, 0);
});

test(
  'a changeset of the called service survives the rejected step, and a failed one leaves the step its write',
  { skip: CLR_SKIP },
  async (t) => {
    const { app, post, observations } = await callbackFixture(t, 0, {
      answer: async ({ app, path, token }) =>
        changeset(app, await token(), [
          ['POST', 'contacts', { lastname: path }],
          ...(path === '/failed' ? [['PATCH', `fx_widgets(${pluginId(88)})`, { fx_unknown: 1 }]] : []),
        ]),
    });
    const rejected = await post('reject');
    assert.equal(rejected.status, 400);
    assert.match(await rejected.text(), /Roll back the widget/);
    const accepted = await post('failed');
    assert.equal(accepted.status, 204, await accepted.text());
    assert.deepEqual(observations, [[204], [400]]);
    assert.deepEqual(
      app.store
        .tableRows('contact')
        .map((row) => row.lastname)
        .filter((name) => name?.startsWith('/')),
      ['/reject'],
    );
    assert.deepEqual(
      app.store.tableRows('fx_widget').map((row) => new URL(row.fx_title, 'x:/').pathname),
      ['/committed', '/failed'],
    );
  },
);

test(
  'a changeset that writes a row of the waiting step waits until the step fails, and is kept',
  { skip: CLR_SKIP },
  async (t) => {
    const answered = Promise.withResolvers();
    const { app, post } = await callbackFixture(t, 0, {
      answer: async ({ app, token }) =>
        answered.resolve(
          await changeset(app, await token(), [
            ['PATCH', `fx_widgets(${pluginId(88)})`, { fx_note: 'from the batch' }],
          ]),
        ),
    });
    const response = await post('conflict');
    assert.equal(response.status, 400);
    assert.match(await response.text(), /HttpClient\.Timeout of 10 seconds|A task was canceled/);
    assert.deepEqual(await answered.promise, [204]);
    assert.deepEqual(
      app.store.tableRows('fx_widget').map((row) => row.fx_note),
      ['from the batch'],
    );
  },
);

test(
  'an update with the correlation id of the step that holds the row is answered at once and kept',
  { skip: CLR_SKIP },
  async (t) => {
    let correlationId = null;
    const { app, post, observations } = await callbackFixture(t, 0, {
      answer: async ({ call }) => {
        const headers = { 'x-ms-correlation-request-id': correlationId };
        const note = { fx_note: 'of the service' };
        return (await call('PATCH', `fx_widgets(${pluginId(88)})`, note, headers)).status;
      },
    });
    // What the plug-in has as CorrelationId in its context, and can give to the service.
    const { isolatePluginTransaction } = app.store;
    t.mock.method(app.store, 'isolatePluginTransaction', function (facts) {
      ({ correlationId } = facts);
      return isolatePluginTransaction.call(this, facts);
    });
    const response = await post('conflict');
    assert.equal(response.status, 409, await response.text());
    assert.deepEqual(observations, [204]);
    assert.deepEqual(
      app.store.tableRows('fx_widget').map((row) => row.fx_note),
      ['of the service'],
    );
  },
);

test(
  'a changeset that waits for a row of a CLR step keeps a write that was queued before the step ended',
  { skip: CLR_SKIP },
  async (t) => {
    let batch, queued;
    const { app, call, post } = await callbackFixture(t, 0, {
      answer: async ({ app, token }) => {
        const { store } = app,
          { claimRow } = store,
          waits = Promise.withResolvers();
        t.mock.method(store, 'claimRow', function (...row) {
          const held = claimRow.apply(this, row);
          if (held) waits.resolve();
          return held;
        });
        const contact = store.tableRows('contact').find((row) => row.contactid === CONTACT);
        assert.equal(contact.lastname, 'Assigned');
        // Background work: it has its turn once the transaction of the step has ended.
        queued = store.transact(
          () => store.updateRecordAsync('contact', CONTACT, { lastname: 'Queued' }, { admin: true }),
          { incremental: true },
        );
        batch = changeset(app, await token(), [
          ['PATCH', `contacts(${CONTACT})`, { firstname: 'Batch' }],
          ['PATCH', `fx_widgets(${pluginId(88)})`, { fx_note: 'from the batch' }],
        ]);
        await waits.promise;
      },
    });
    const contact = await call('POST', 'contacts', { contactid: CONTACT, lastname: 'Assigned' });
    assert.equal(contact.status, 204, await contact.text());
    const response = await post('conflict');
    assert.equal(response.status, 204, await response.text());
    assert.deepEqual(await batch, [204, 204]);
    await queued;
    const row = app.store.tableRows('contact').find((item) => item.contactid === CONTACT);
    assert.deepEqual([row.firstname, row.lastname], ['Batch', 'Queued']);
    assert.equal(app.store.tableRows('fx_widget')[0].fx_note, 'from the batch');
    assert.equal(app.store.isolatedCount, 0);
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

test('a request beside a waiting step keeps every transaction of its own, and queues normally once the step returned', async () => {
  const state = emptyState();
  state.mappings.widget = { entitySet: 'widgets', idColumn: 'widgetid' };
  state.tables.widget = [];
  const store = new DataStore({ state });
  const waiting = Promise.withResolvers(),
    release = Promise.withResolvers();
  const insert = (id) => store.insertRow('widget', store.tableRows('widget'), { widgetid: pluginId(id) });
  const ids = () => store.tableRows('widget').map((row) => row.widgetid);
  assert.equal(
    store.runPluginCallback(() => assert.fail('no step waits')),
    undefined,
  );
  const outer = store.transact(async () => {
    insert(1);
    store.isolatePluginTransaction();
    waiting.resolve();
    await release.promise;
    assert.equal(
      store.runPluginCallback(() => assert.fail("the step's own transaction is no callback")),
      undefined,
    );
  });
  await waiting.promise;
  // Background work keeps its turn: no request at all, or an asynchronous run.
  const refused = () => besideWaitingStep(store, () => assert.fail('background work runs beside the step'));
  assert.equal(refused(), undefined);
  assert.equal(runWithRequest(createRequestContext({ mode: 'async' }), refused), undefined);
  assert.equal(
    await runWithRequest(createRequestContext(), () => besideWaitingStep(store, () => 'request')),
    'request',
  );
  const transactional = [];
  await store.runPluginCallback(async () => {
    await store.transact(() => {
      transactional.push(store.pluginInTransaction);
      insert(2);
    });
    assert.deepEqual(ids(), [pluginId(2)]);
    await assert.rejects(
      store.transact(
        () => {
          transactional.push(store.pluginInTransaction);
          insert(3);
          throw new Error('Cancel this change set');
        },
        { isolated: true },
      ),
      /Cancel this change set/,
    );
    release.resolve();
    await outer;
    await store.transact(() => insert(4));
  });
  // A plain transaction stays invisible to IsInTransaction; a change set is visible.
  assert.deepEqual(transactional, [false, true]);
  assert.deepEqual(ids(), [pluginId(2), pluginId(1), pluginId(4)]);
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

// What a waiting transaction and an independent commit beside it make of one starting state, changed by each in turn.
async function besideWaiting(start, waitingChange, otherChange) {
  const store = new DataStore({ state: { ...emptyState(), dataverse: start } });
  const waiting = Promise.withResolvers(),
    release = Promise.withResolvers();
  const outer = store.transact(async () => {
    waitingChange(store.state.dataverse);
    store.isolatePluginTransaction();
    waiting.resolve();
    await release.promise;
  });
  await waiting.promise;
  await store.tryPluginCallback(() => {
    otherChange(store.state.dataverse);
  });
  release.resolve();
  await outer.catch((error) => assert.equal(error.code, 'StateConflict'));
  return { kept: store.state.dataverse, conflict: await outer.then(() => false).catch(() => true) };
}

test('two writers of one section keep entries apart, and one entry changed by both is a conflict', async () => {
  const start = () => ({ files: { a: { size: 1 }, b: { size: 1 }, c: { size: 1 } } });
  const apart = await besideWaiting(
    start(),
    (section) => {
      section.files.own = { size: 2 };
      delete section.files.a;
      section.auditDetails = { own: {} };
    },
    (section) => {
      section.files.other = { size: 3 };
      delete section.files.b;
      section.auditDetails = { other: {} };
    },
  );
  assert.deepEqual(apart, {
    conflict: false,
    kept: {
      files: { c: { size: 1 }, own: { size: 2 }, other: { size: 3 } },
      auditDetails: { own: {}, other: {} },
    },
  });
  for (const [own, other] of [
    [({ files }) => (files.a = { size: 2 }), ({ files }) => (files.a = { size: 3 })],
    [({ files }) => (files.a.size = 2), ({ files }) => (files.a.name = 'other')],
    [({ files }) => delete files.a, ({ files }) => (files.a = { size: 3 })],
    [({ files }) => (files.a = { size: 2 }), ({ files }) => delete files.a],
  ]) {
    const { kept, conflict } = await besideWaiting(start(), own, other),
      expected = start();
    other(expected);
    assert.equal(conflict, true);
    assert.deepEqual(kept, expected);
  }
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
