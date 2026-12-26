// @test-kind contract: one transactional store shared by Paqvilo's organization API, model-driven shell and source overlays
// The organization API and the model-driven shell must use one transactional store.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { flowRunsOf } from '../lib/flow-runs.mjs';
import { modelDrivenFixture } from './model-driven-fixture.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';

const APP_ID = '99999999-9999-4999-8999-999999999991';
const WEBSITE = '11111111-1111-4111-8111-111111111111';
const SNIPPET = '55555555-5555-4555-8555-555555555555';
const SETTING = '66666666-6666-4666-8666-666666666666';
const BASE = '/api/data/v9.2';

async function json(response, expected = 200) {
  const text = await response.text();
  assert.equal(response.status, expected, text);
  return text ? JSON.parse(text) : null;
}

async function connect(sim, t, existingSecret) {
  const csrf = sim.csrf;
  // Startup, queued writes and reads share the runner's bounded test deadline.
  // A separate ten-second fetch deadline mistakes a busy Windows runner for a
  // failed transaction and does not identify which operation was interrupted.
  const request = async (url, options = {}) => {
    const started = performance.now();
    try {
      return await fetch(url, { ...options, signal: t.signal });
    } catch (cause) {
      throw new Error(
        `${options.method ?? 'GET'} ${new URL(url).pathname} failed after ${Math.round(performance.now() - started)}ms`,
        { cause },
      );
    }
  };
  const secret =
    existingSecret ??
    (
      await json(
        await request(`${sim.url}/_sim/api/dataverse/applications`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-sim-csrf': csrf },
          body: JSON.stringify({
            appId: APP_ID,
            displayName: 'Invented model app client',
            roles: ['System Administrator'],
          }),
        }),
        201,
      )
    ).secret;
  const issued = await json(
    await request(`${sim.dataverse.authority}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: APP_ID,
        client_secret: secret,
        scope: `${sim.dataverse.origin}/.default`,
      }),
    }),
  );
  const org = (method, suffix, body, headers = {}) =>
    request(`${sim.dataverse.origin}${BASE}${suffix}`, {
      method,
      headers: {
        authorization: `Bearer ${issued.access_token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const ui = (method, entity, id, body, etag) =>
    request(`${sim.url}/_apps/api/tables/${entity}${id ? `/${id}` : ''}`, {
      method,
      headers: {
        'x-sim-csrf': csrf,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(etag ? { 'if-match': etag } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const entityPath = (entity, id) => `/${sim.store.resolveMapping(entity).entitySet}${id ? `(${id})` : ''}`;
  const webApi = (method, suffix, body) =>
    request(`${sim.url}/_apps/api/webapi`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': csrf },
      body: JSON.stringify({
        method,
        path: BASE + suffix,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    });
  const portal = async () => {
    const response = await request(sim.url + '/');
    assert.equal(response.status, 200);
    return response.text();
  };
  return { secret, org, ui, entityPath, portal, webApi };
}

async function sourceSnapshot(directory) {
  const files = {};
  const visit = async (relative) => {
    for (const entry of await fs.readdir(path.join(directory, relative), { withFileTypes: true })) {
      const name = path.join(relative, entry.name);
      if (entry.isDirectory()) await visit(name);
      else files[name] = await fs.readFile(path.join(directory, name), 'utf8');
    }
  };
  await visit('');
  return files;
}

test('organization and shell ordinary CRUD share rows, audit values and optimistic concurrency', async (t) => {
  const { sim } = await modelDrivenFixture(t, { dataverse: { enabled: true } });
  const { org, ui } = await connect(sim, t);
  const created = await json(
    await org('POST', '/x_items', { x_name: 'API item', x_quantity: 3 }, { prefer: 'return=representation' }),
    201,
  );
  const id = created.x_itemid;
  const first = await json(await ui('GET', 'x_item', id));
  assert.equal(first.row.x_quantity, 3);
  assert.equal(first.etag, created['@odata.etag']);
  const updated = await json(await ui('PATCH', 'x_item', id, { x_quantity: 5 }, first.etag));
  const afterUi = await json(await org('GET', `/x_items(${id})`));
  assert.equal(afterUi.x_quantity, 5);
  assert.equal(afterUi['@odata.etag'], updated.etag);
  const system = sim.store.state.tables.systemuser.find((row) => row.fullname === 'SYSTEM');
  assert.ok(system, 'the local administrative principal exists');
  assert.equal(afterUi._modifiedby_value, system.systemuserid);
  await json(await org('PATCH', `/x_items(${id})`, { x_quantity: 9 }, { 'if-match': first.etag }), 412);
  await json(await org('PATCH', `/x_items(${id})`, { x_quantity: 6 }, { 'if-match': updated.etag }), 204);
  await json(await ui('PATCH', 'x_item', id, { x_quantity: 7 }, updated.etag), 412);
  const latest = await json(await ui('GET', 'x_item', id));
  await json(await ui('DELETE', 'x_item', id, undefined, latest.etag));
  await json(await org('GET', `/x_items(${id})`), 404);
  const fromUi = await json(await ui('POST', 'x_item', null, { x_name: 'Shell item', x_quantity: 4 }), 201);
  const apiRead = await json(await org('GET', `/x_items(${fromUi.row.x_itemid})`));
  assert.equal(apiRead.x_name, 'Shell item');
  await json(await org('DELETE', `/x_items(${fromUi.row.x_itemid})`), 204);
  await json(await ui('GET', 'x_item', fromUi.row.x_itemid), 404);
});

test('enhanced source tables retain transactional management reads and writes with virtual metadata', async (t) => {
  const { sim } = await modelDrivenFixture(t, { dataModel: 'enhanced', dataverse: { enabled: true } });
  const { org, ui, entityPath, portal } = await connect(sim, t);
  const website = sim.store.resolveMapping('mspp_website');
  assert.equal(website.tableType, 'Virtual');
  assert.equal(website.modelDrivenSource, true);
  const grid = await json(await ui('GET', 'mspp_website'));
  assert.equal(grid.rows.length, 1);
  assert.equal(grid.rows[0].mspp_websiteid, WEBSITE);
  await json(await org('GET', entityPath('mspp_website', WEBSITE)));
  const snippet = await json(await ui('GET', 'mspp_contentsnippet', SNIPPET));
  await json(await ui('PATCH', 'mspp_contentsnippet', SNIPPET, { mspp_value: 'Enhanced source edit' }, snippet.etag));
  assert.match(await portal(), /Enhanced source edit/);
  const edited = await json(await org('GET', entityPath('mspp_contentsnippet', SNIPPET)));
  assert.equal(edited.mspp_value, 'Enhanced source edit');
  const created = await json(
    await org(
      'POST',
      entityPath('mspp_sitesetting'),
      { mspp_name: 'Invented/New', mspp_value: 'Value' },
      { prefer: 'return=representation' },
    ),
    201,
  );
  const id = created.mspp_sitesettingid;
  const setting = await json(await ui('GET', 'mspp_sitesetting', id));
  assert.equal(setting.row.mspp_value, 'Value');
  await json(await ui('DELETE', 'mspp_sitesetting', id, undefined, setting.etag));
  await json(await org('GET', entityPath('mspp_sitesetting', id)), 404);
  await json(await org('DELETE', entityPath('mspp_website', WEBSITE)), 501);
  // An ordinary virtual table still needs its declared provider.
  sim.store.state.mappings.x_item.tableType = 'Virtual';
  const missing = await json(await org('GET', '/x_items'), 501);
  assert.match(missing.error.message, /Virtual table 'x_item' has no data provider/);
});

test('source customization writes cross API, shell and rendered portal, persist on restart and never modify exports', async (t) => {
  const fixture = await modelDrivenFixture(t, { dataverse: { enabled: true } });
  const before = await sourceSnapshot(fixture.sourceDir);
  const client = await connect(fixture.sim, t);
  const snippet = client.entityPath('adx_contentsnippet', SNIPPET);
  await json(await client.org('PATCH', snippet, { adx_value: 'Organization customization' }), 204);
  const current = await json(await client.ui('GET', 'adx_contentsnippet', SNIPPET));
  assert.equal(current.row.adx_value, 'Organization customization');
  assert.match(await client.portal(), /Organization customization/);
  const orgRow = await json(await client.org('GET', snippet));
  assert.equal(orgRow['@odata.etag'], current.etag);
  const edited = await json(
    await client.ui('PATCH', 'adx_contentsnippet', SNIPPET, { adx_value: 'Shell customization' }, current.etag),
  );
  const latest = await json(await client.org('GET', snippet));
  assert.equal(latest.adx_value, 'Shell customization');
  assert.equal(latest['@odata.etag'], edited.etag);
  assert.match(await client.portal(), /Shell customization/);
  assert.deepEqual(await sourceSnapshot(fixture.sourceDir), before);
  await fixture.sim.close();
  const restarted = await fixture.start();
  ownedFixture(t).add(() => restarted.close());
  const again = await connect(restarted, t, client.secret);
  assert.equal(
    (await json(await again.org('GET', again.entityPath('adx_contentsnippet', SNIPPET)))).adx_value,
    'Shell customization',
  );
  assert.equal((await json(await again.ui('GET', 'adx_contentsnippet', SNIPPET))).row.adx_value, 'Shell customization');
  assert.match(await again.portal(), /Shell customization/);
  assert.deepEqual(await sourceSnapshot(fixture.sourceDir), before);
});

test('projected record creates and deletes are shared, with primary website protection on the organization API', async (t) => {
  const { sim } = await modelDrivenFixture(t, { dataverse: { enabled: true } });
  const { org, ui, entityPath } = await connect(sim, t);
  const made = await json(
    await org(
      'POST',
      entityPath('adx_sitesetting'),
      { adx_name: 'Example/Shared', adx_value: 'From API' },
      { prefer: 'return=representation' },
    ),
    201,
  );
  const id = made.adx_sitesettingid;
  const current = await json(await ui('GET', 'adx_sitesetting', id));
  assert.equal(current.row.adx_value, 'From API');
  assert.equal(current.row.adx_websiteid?.id ?? current.row.adx_websiteid, WEBSITE);
  await json(await ui('DELETE', 'adx_sitesetting', id, undefined, current.etag));
  await json(await org('GET', entityPath('adx_sitesetting', id)), 404);
  assert.equal(sim.store.state.simulator.modelDriven.records[`sitesetting/${id}`], null);
  const before = await json(await org('GET', entityPath('adx_website', WEBSITE)));
  await json(await org('DELETE', entityPath('adx_website', WEBSITE)), 501);
  const after = await json(await org('GET', entityPath('adx_website', WEBSITE)));
  assert.equal(after['@odata.etag'], before['@odata.etag']);
  assert.notEqual(sim.store.state.simulator.modelDriven.records[`website/${WEBSITE}`], null);
});

test('a failed organization changeset rolls back source rows, overlays, portal output and committed events', async (t) => {
  const { sim } = await modelDrivenFixture(t, { dataverse: { enabled: true } });
  const { org, ui, entityPath, portal } = await connect(sim, t);
  const original = await json(await ui('GET', 'adx_contentsnippet', SNIPPET));
  const overlay = structuredClone(sim.store.state.simulator.modelDriven?.records ?? {});
  const html = await portal();
  await sim.store.flushCommittedEvents();
  const events = [];
  const unsubscribe = sim.store.addCommittedEvents((batch) =>
    events.push(...batch.filter((event) => event.entity === 'adx_contentsnippet')),
  );
  t.after(unsubscribe);
  const response = await org('POST', '/$batch', {
    requests: [
      {
        id: 'change',
        atomicityGroup: 'source-change',
        headers: { 'Content-Type': 'application/json' },
        method: 'PATCH',
        url: BASE + entityPath('adx_contentsnippet', SNIPPET),
        body: { adx_value: 'Must roll back' },
      },
      {
        id: 'fail',
        atomicityGroup: 'source-change',
        headers: { 'Content-Type': 'application/json' },
        dependsOn: ['change'],
        method: 'POST',
        url: BASE + '/x_items',
        body: { nonexistentcolumn: 'invalid' },
      },
    ],
  });
  const responseText = await response.text();
  // Without continue-on-error, native batch propagation returns the failing changeset status on the envelope.
  assert.equal(response.status, 400, responseText);
  assert.match(responseText, /HTTP\/1\.1 400/);
  const after = await json(await ui('GET', 'adx_contentsnippet', SNIPPET));
  assert.equal(after.row.adx_value, original.row.adx_value);
  assert.equal(after.etag, original.etag);
  assert.deepEqual(sim.store.state.simulator.modelDriven?.records ?? {}, overlay);
  // Tracing and document readiness each assign fresh IDs per render. Compare the rest of the response verbatim.
  const withoutRequestIds = (markup) =>
    markup
      .replace(/const parentTrace="[^"]*";/g, 'const parentTrace="[request]";')
      .replace(/const rootTrace="[^"]*";/g, 'const rootTrace="[request]";')
      .replace(/"correlationId":"[^"]*"/g, '"correlationId":"[request]"')
      .replace(/\/__sim\/frame-ready\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/g, '/__sim/frame-ready/[request]');
  assert.equal(withoutRequestIds(await portal()), withoutRequestIds(html));
  await sim.store.flushCommittedEvents();
  assert.deepEqual(events, []);
});

test('concurrent source updates merge overlay siblings and remain visible across both clients', async (t) => {
  const { sim } = await modelDrivenFixture(t, { dataverse: { enabled: true } });
  const { org, ui, entityPath } = await connect(sim, t);
  const endpoint = entityPath('adx_sitesetting', SETTING);
  const responses = await Promise.all([
    org('PATCH', endpoint, { adx_name: 'Example/Concurrent' }),
    org('PATCH', endpoint, { adx_value: 'Concurrent value' }),
  ]);
  for (const response of responses) await json(response, 204);
  const shell = await json(await ui('GET', 'adx_sitesetting', SETTING));
  const api = await json(await org('GET', endpoint));
  assert.equal(shell.row.adx_name, 'Example/Concurrent');
  assert.equal(shell.row.adx_value, 'Concurrent value');
  assert.equal(api.adx_name, shell.row.adx_name);
  assert.equal(api.adx_value, shell.row.adx_value);
  assert.equal(api['@odata.etag'], shell.etag);
  const overlay = sim.store.state.simulator.modelDriven.records[`sitesetting/${SETTING}`];
  assert.equal(overlay.name, 'Example/Concurrent');
  assert.equal(overlay.value, 'Concurrent value');
});

test('a paused source commit queues shell readers and Web API writes until publication', async (t) => {
  const { sim } = await modelDrivenFixture(t, { dataverse: { enabled: true } });
  const { org, ui, entityPath, webApi } = await connect(sim, t);
  const endpoint = entityPath('adx_sitesetting', SETTING);
  const original = await json(await ui('GET', 'adx_sitesetting', SETTING));
  const firstWrite = Promise.withResolvers(),
    releaseWrite = Promise.withResolvers();
  const queuedUpdate = Promise.withResolvers(),
    queuedRead = Promise.withResolvers();
  const save = sim.store.save;
  let held = false,
    updateFinished = false,
    readFinished = false;
  const release = () => releaseWrite.resolve();
  t.signal.addEventListener('abort', release, { once: true });
  sim.store.save = async function () {
    if (!held && this.state.simulator.modelDriven?.records?.[`sitesetting/${SETTING}`]?.name === 'Example/Concurrent') {
      held = true;
      firstWrite.resolve();
      await releaseWrite.promise;
    }
    return save.call(this);
  };
  const onRequest = (req) => {
    if (req.method === 'POST' && req.url === '/_apps/api/webapi') queuedUpdate.resolve();
    if (req.method === 'GET' && req.url === `/_apps/api/tables/adx_sitesetting/${SETTING}`) queuedRead.resolve();
  };
  sim.server.on('request', onRequest);
  const entering = (request, gate, label) => {
    // A transport or routing failure must reject the gate immediately rather
    // than leave this regression waiting for a request that never arrives.
    request.then(() => gate.reject(new Error(`${label} completed before its queue boundary`)), gate.reject);
    return request;
  };
  let first, second, reader;
  try {
    // Hold the first commit until both the other client and a reader have
    // entered the host queue. No sleep or scheduler luck creates the overlap.
    first = entering(org('PATCH', endpoint, { adx_name: 'Example/Concurrent' }), firstWrite, 'First write');
    await firstWrite.promise;
    second = entering(
      webApi('PATCH', endpoint, { adx_value: 'Concurrent value' }).then((response) => {
        updateFinished = true;
        return response;
      }),
      queuedUpdate,
      'Second write',
    );
    await queuedUpdate.promise;
    reader = entering(
      ui('GET', 'adx_sitesetting', SETTING).then((response) => {
        readFinished = true;
        return response;
      }),
      queuedRead,
      'Reader',
    );
    await queuedRead.promise;
    assert.equal(updateFinished, false, 'the second client waits for the first commit');
    assert.equal(readFinished, false, 'the reader waits for source publication');
    release();
    const [firstResponse, secondResponse, readResponse] = await Promise.all([first, second, reader]);
    await json(firstResponse, 204);
    assert.equal((await json(secondResponse)).status, 204);
    const observed = await json(readResponse);
    assert.equal(observed.row.adx_name, 'Example/Concurrent');
  } finally {
    release();
    sim.store.save = save;
    sim.server.off('request', onRequest);
    t.signal.removeEventListener('abort', release);
    await Promise.allSettled([first, second, reader]);
  }
  const shell = await json(await ui('GET', 'adx_sitesetting', SETTING));
  const api = await json(await org('GET', endpoint));
  assert.equal(shell.row.adx_name, 'Example/Concurrent');
  assert.equal(shell.row.adx_value, 'Concurrent value');
  assert.equal(api.adx_name, shell.row.adx_name);
  assert.equal(api.adx_value, shell.row.adx_value);
  assert.equal(api['@odata.etag'], shell.etag);
  assert.notEqual(shell.etag, original.etag);
  await json(await ui('PATCH', 'adx_sitesetting', SETTING, { adx_value: 'Stale write' }, original.etag), 412);
  const overlay = sim.store.state.simulator.modelDriven.records[`sitesetting/${SETTING}`];
  assert.equal(overlay.name, 'Example/Concurrent');
  assert.equal(overlay.value, 'Concurrent value');
});

// @test-kind contract: mirage/docs/model-driven-apps.md: a source reload reapplies Site Manager overlays and keeps later source edits to untouched fields
test('a source reload reapplies a sparse overlay and keeps source edits to untouched fields', async (t) => {
  const fixture = await modelDrivenFixture(t, { dataverse: { enabled: true } });
  const client = await connect(fixture.sim, t);
  await json(
    await client.org('PATCH', client.entityPath('adx_sitesetting', SETTING), { adx_value: 'API override' }),
    204,
  );
  await fs.writeFile(
    path.join(fixture.sourceDir, 'site-settings/Mode.sitesetting.yml'),
    `adx_sitesettingid: ${SETTING}\nadx_name: Example/ReloadedSource\nadx_value: New export value`,
  );
  await fixture.sim.reload();
  const current = await json(await client.ui('GET', 'adx_sitesetting', SETTING));
  assert.equal(current.row.adx_name, 'Example/ReloadedSource');
  assert.equal(current.row.adx_value, 'API override');
});

test('an API sparse overlay preserves untouched sibling source changes after restart', async (t) => {
  const fixture = await modelDrivenFixture(t, { dataverse: { enabled: true } });
  const client = await connect(fixture.sim, t);
  await json(
    await client.org('PATCH', client.entityPath('adx_sitesetting', SETTING), { adx_value: 'API override' }),
    204,
  );
  const previous = await json(await client.ui('GET', 'adx_sitesetting', SETTING));
  await fixture.sim.close();
  await fs.writeFile(
    path.join(fixture.sourceDir, 'site-settings/Mode.sitesetting.yml'),
    `adx_sitesettingid: ${SETTING}\nadx_name: Example/ChangedInSource\nadx_value: New export value`,
  );
  const restarted = await fixture.start();
  ownedFixture(t).add(() => restarted.close());
  const again = await connect(restarted, t, client.secret);
  const current = await json(await again.ui('GET', 'adx_sitesetting', SETTING));
  assert.equal(current.row.adx_name, 'Example/ChangedInSource');
  assert.equal(current.row.adx_value, 'API override');
  assert.notEqual(current.etag, previous.etag, 'changed source content invalidates a stale form');
  await json(
    await again.org(
      'PATCH',
      again.entityPath('adx_sitesetting', SETTING),
      { adx_value: 'Stale write' },
      { 'if-match': previous.etag },
    ),
    412,
  );
});

test('two portals have separate permissions and sessions but one journal, API and plug-in pipeline', async (t) => {
  const { root, solutionDir, sourceDir, start, stateFile } = await modelDrivenFixture(t, { defer: true });
  const reader = path.join(root, 'reader');
  await fs.mkdir(reader);
  const write = async (directory, file, value) => {
    const target = path.join(directory, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, typeof value === 'string' ? value : JSON.stringify(value));
  };
  const id = (n) => 'be000000-0000-4000-8000-' + String(n).padStart(12, '0');
  await write(reader, 'website.yml', { adx_websiteid: id(1), adx_name: 'Reader site' });
  await write(reader, 'Home.webpage.yml', {
    adx_webpageid: id(2),
    adx_name: 'Home',
    adx_partialurl: '/',
    adx_isroot: true,
    adx_pagetemplateid: id(3),
  });
  await write(reader, 'Page.pagetemplate.yml', { adx_pagetemplateid: id(3), adx_webtemplateid: id(4) });
  await write(reader, 'Page.webtemplate.yml', { adx_webtemplateid: id(4), adx_name: 'Page' });
  await write(reader, 'Page.webtemplate.source.html', '<p>Reader site only</p>');
  for (const [dir, role, n] of [
    [sourceDir, 'Writer', 10],
    [reader, 'Reader', 20],
  ]) {
    await write(dir, 'webrole.yml', [{ adx_webroleid: id(n), adx_name: role }]);
    await write(dir, 'tablepermission.yml', [
      {
        adx_entitypermissionid: id(n + 1),
        adx_entityname: 'Items',
        adx_entitylogicalname: 'x_item',
        adx_scope: 756150000,
        adx_entitypermission_webrole: [id(n)],
        adx_read: true,
        adx_create: role === 'Writer',
      },
    ]);
    await write(dir, 'sitesetting.yml', [
      { adx_sitesettingid: id(n + 2), adx_name: 'Webapi/x_item/enabled', adx_value: 'true' },
      { adx_sitesettingid: id(n + 3), adx_name: 'Webapi/x_item/fields', adx_value: 'x_itemid,x_name,x_quantity' },
    ]);
  }
  const { assemblyXml, pluginId, stepXml } = await import('./plugin-fixture.mjs');
  await write(solutionDir, 'PluginAssemblies/Invented.WidgetRules/Invented.WidgetRules.xml', assemblyXml);
  await write(
    solutionDir,
    'SdkMessageProcessingSteps/' + pluginId(3) + '.xml',
    stepXml(3, { entity: 'x_item', stage: 20 }),
  );
  await write(
    solutionDir,
    'Workflows/Count.xaml.data.xml',
    `<Workflow WorkflowId="{${id(30)}}" Name="Count"><Type>1</Type><Category>0</Category><Mode>1</Mode><Scope>4</Scope><TriggerOnCreate>1</TriggerOnCreate><PrimaryEntity>x_item</PrimaryEntity><StateCode>1</StateCode></Workflow>`,
  );
  await write(
    solutionDir,
    'Workflows/Observe.json.data.xml',
    `<Workflow WorkflowId="${id(31)}" Name="Observe"><StateCode>1</StateCode></Workflow>`,
  );
  await write(solutionDir, 'Workflows/Observe.json', {
    properties: {
      definition: {
        triggers: {
          row: {
            type: 'OpenApiConnectionWebhook',
            inputs: {
              host: { apiId: '/apis/shared_commondataserviceforapps', operationId: 'SubscribeWebhookTrigger' },
              parameters: { message: 1, entityname: 'x_item', scope: 4, filteringattributes: '' },
            },
          },
        },
        actions: { observe: { type: 'Compose', inputs: "@triggerBody()?['x_name']" } },
      },
    },
  });
  const pack = path.join(root, 'pack.mjs');
  await fs.writeFile(
    pack,
    `import { appendFile } from 'node:fs/promises';
    export default {
    id: 'item-counter', name: 'Item counter', description: 'One increment per create',
    matches: () => true, presets: () => ({}),
    workflows: { '${id(30)}': async ({ target }) => {
      await appendFile(new URL('./counts.log', import.meta.url), target.row.x_name + '\\n');
      return { message: 'Counted' };
    } },
    flowIdentities: { '${id(31)}': { userId: '${id(32)}', evidence: 'Invented flow owner', grants: [{ entity: 'x_item', operations: ['read'] }] } },
    pluginSteps: { '${pluginId(3)}': ({ target }) => ({ target: { x_quantity: target.x_quantity + 1 } }) },
  };`,
  );
  await write(root, 'writer.yml', {
    adx_contentsnippet: [{ adx_contentsnippetid: SNIPPET, adx_value: 'Pinned writer' }],
  });
  await write(root, 'writer.json', {
    ConnectionReferences: [
      { LogicalName: 'x_itemservice', ConnectionId: 'item-service', ConnectorId: 'test-connector' },
    ],
  });
  const deploymentProfiles = {
    profiles: {
      writer: {
        pages: path.join(root, 'writer.yml'),
        connectionReferences: path.join(root, 'writer.json'),
      },
    },
  };
  const options = {
    deploymentProfiles,
    dataverse: { enabled: true, port: 0 },
    initial: undefined,
    dataPacks: [{ module: pack }],
    additionalPortals: [{ sourceDir: reader }],
    persistence: { journalThresholdBytes: 0 },
  };
  const a = await start(options);
  const [b] = a.additionalPortals;
  assert.equal(a.store, b.store);
  assert.equal(a.store.storage.journal, true);
  assert.equal(a.dataverse.origin, b.dataverse.origin);
  assert.notEqual(a.url, b.url);
  assert.match(await (await fetch(a.url)).text(), /Hello from the export/);
  assert.match(await (await fetch(b.url)).text(), /Reader site only/);
  const websites = a.store.tableRows('adx_website');
  assert.deepEqual(websites.map((row) => row.adx_websiteid).sort(), [WEBSITE, id(1)].sort());
  await a.store.transact(() => {
    a.store.state.tables.contact = [{ contactid: id(5), fullname: 'Shared contact' }];
  });
  const signIn = (sim, role) => sim.signIn(id(5), { roles: [role] }).cookieHeader;
  const writer = signIn(a, 'Writer'),
    viewer = signIn(b, 'Reader');
  const items = (sim, cookie, values) =>
    fetch(sim.url + '/_api/x_items?$select=x_name,x_quantity', {
      method: values ? 'POST' : 'GET',
      headers: { cookie, __RequestVerificationToken: sim.csrf, 'content-type': 'application/json' },
      body: JSON.stringify(values),
    });
  const [created, denied] = await Promise.all([
    items(a, writer, { x_name: 'Portal', x_quantity: 1 }),
    items(b, viewer, { x_name: 'Disallowed', x_quantity: 0 }),
  ]);
  assert.equal(created.status, 204, await created.text());
  assert.equal(denied.status, 403, await denied.text());
  assert.equal((await items(b, writer)).status, 403);
  const read = async (sim, cookie) =>
    (await json(await items(sim, cookie))).value.map((row) => [row.x_name, row.x_quantity]).sort();
  assert.deepEqual(await read(b, viewer), [['Portal', 2]]);
  const { org, ui } = await connect(a, t);
  await json(await org('POST', '/x_items', { x_name: 'API', x_quantity: 2 }), 204);
  await json(await ui('POST', 'x_item', null, { x_name: 'Shell', x_quantity: 3 }), 201);
  const all = [
    ['API', 3],
    ['Portal', 2],
    ['Shell', 4],
  ];
  assert.deepEqual(await read(b, viewer), all);
  const verifyTriggers = async (sim) => {
    await sim.settle();
    const counts = await fs.readFile(path.join(root, 'counts.log'), 'utf8');
    assert.deepEqual(counts.trim().split('\n').sort(), ['API', 'Portal', 'Shell']);
    assert.deepEqual(
      flowRunsOf(sim.store)
        .list({ processId: id(31) })
        .map((run) => run.status),
      ['Succeeded', 'Succeeded', 'Succeeded'],
    );
  };
  await verifyTriggers(b);
  const source = await json(await ui('GET', 'adx_webtemplate', id(4)));
  await json(await ui('PATCH', 'adx_webtemplate', id(4), { adx_source: '<p>Updated reader</p>' }, source.etag));
  assert.match(await (await fetch(b.url)).text(), /Updated reader/);
  assert.match(await (await fetch(a.url)).text(), /Hello from the export/);
  assert.equal(
    a.portal.records.some((record) => record.id === id(4)),
    false,
  );
  await json(
    await fetch(a.url + '/_sim/api/environment/profiles', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': a.csrf },
      body: JSON.stringify({ profile: 'writer' }),
    }),
  );
  assert.match(await (await fetch(a.url)).text(), /Pinned writer/);
  await b.reload();
  assert.equal(b.store.tableRows('connectionreference')[0].connectionid, 'item-service');
  await a.close();
  assert.equal(b.server.listening, false);
  // A different first tab does not transfer local profile pins or duplicate the shared checkpoint.
  const again = await start({
    ...options,
    sourceDir: reader,
    deploymentProfiles: undefined,
    additionalPortals: [{ sourceDir, deploymentProfiles }],
  });
  const [restarted] = again.additionalPortals;
  assert.match(await (await fetch(restarted.url)).text(), /Pinned writer/);
  assert.match(await (await fetch(again.url)).text(), /Updated reader/);
  assert.equal(again.store.file, stateFile);
  assert.equal(again.store.storage.journal, true);
  assert.deepEqual(await read(again, signIn(again, 'Reader')), all);
  await verifyTriggers(again);
});

test('a duplicate exported website rejects the group and releases its checkpoint', async (t) => {
  const { start, sourceDir, stateFile } = await modelDrivenFixture(t, { defer: true });
  await assert.rejects(
    start({ additionalPortals: [{ sourceDir }] }),
    /shared organization has duplicate adx_website id/,
  );
  const retry = await start();
  assert.equal(retry.store.file, stateFile);
  assert.match(await (await fetch(retry.url)).text(), /Hello from the export/);
});
