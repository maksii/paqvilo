// @test-kind contract: a project's `platform` values reach every reader on both hosts, below an administration override and above the organization row
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSimulator } from '../server.mjs';
import { DataError } from '../lib/data-error.mjs';
import { lookupViewContains, nativeFormActionApplies } from '../lib/native-form-actions.mjs';
import { recordPluginTrace } from '../lib/plugin-trace.mjs';
import { inventoryWebApi } from '../webapi-inventory.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { accessToken, inventedSecret } from './support/signed-in-dataverse.mjs';

const id = (kind, n) => `${String(kind).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const APP = id(90, 1);
const SECRET = `PAQ_PROJECT_PLATFORM_SECRET_${process.pid}`;
const ROWS = 20;
const text = { dataverseType: 'nvarchar' };
const table = (name) => ({
  entitySet: `${name}s`,
  idColumn: `${name}id`,
  nameColumn: 'x_name',
  dataverseMetadata: { IsAuditEnabled: { Value: true } },
  fields: { x_name: text, x_customerid: { dataverseType: 'uniqueidentifier' } },
});
const rowsOf = (name, kind) =>
  Array.from({ length: ROWS }, (_, n) => ({ [`${name}id`]: id(kind, n), x_name: `${n}`, x_customerid: id(1, 1) }));
const globalRead = (entity) => ({ id: entity, entity, scope: 'global', roles: ['Reader'], operations: ['read'] });
const JOINED =
  '<fetch><entity name="x_order"><attribute name="x_orderid"/>' +
  '<link-entity name="x_note" from="x_customerid" to="x_customerid" alias="note"><attribute name="x_noteid"/></link-entity>' +
  '</entity></fetch>';
/** A query with `count` joins of a table to itself, one more than the 15 a query may have by default. */
const links = (entity, key, count = 16, filter = '') =>
  `<fetch><entity name="${entity}"><attribute name="${key}"/>${filter}` +
  Array.from(
    { length: count },
    (_, n) => `<link-entity name="${entity}" from="${key}" to="${key}" alias="l${n}"/>`,
  ).join('') +
  '</entity></fetch>';

async function start(t, { platform, standalone = true, organization = {} } = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'project-platform-'));
  const owned = ownedFixture(t);
  owned.remove(() => fs.rm(root, { recursive: true, force: true }));
  inventedSecret(t, SECRET);
  const sourceDir = path.join(root, 'site');
  await fs.mkdir(sourceDir);
  const setting = (name, value) => `- adx_name: ${name}\n  adx_value: "${value}"`;
  const files = {
    'website.yml': `adx_websiteid: ${id(9, 1)}\nadx_name: Contoso`,
    'sitesetting.yml': ['x_order', 'x_note']
      .flatMap((name) => [
        setting(`Webapi/${name}/enabled`, 'true'),
        setting(`Webapi/${name}/fields`, `${name}id,x_name,x_customerid`),
      ])
      .join('\n'),
  };
  for (const [file, content] of Object.entries(files)) await fs.writeFile(path.join(sourceDir, file), content);
  const app = await createSimulator({
    ...(standalone ? { runtime: { kind: 'dataverse-api' } } : { sourceDir }),
    watch: false,
    port: 0,
    projectRoot: root,
    platform: { evidence: 'Invented fixture', ...platform },
    dataverse: {
      enabled: true,
      port: 0,
      tls: false,
      tds: { enabled: false },
      applications: [
        { appId: APP, displayName: 'Contoso', secretEnvironmentVariable: SECRET, roles: ['System Administrator'] },
      ],
    },
    initial: {
      version: 1,
      mappings: { x_order: table('x_order'), x_note: table('x_note') },
      tables: { x_order: rowsOf('x_order', 2), x_note: rowsOf('x_note', 3) },
      permissions: ['x_order', 'x_note'].map(globalRead),
      settings: { permissionMode: 'enforce' },
      simulator: { permissionSource: 'configured' },
    },
  });
  owned.add(() => app.close());
  await app.store.transact(() => Object.assign(app.store.state.tables.organization[0], organization));
  const { origin, authority } = app.dataverse;
  const authorization = `Bearer ${await accessToken({ origin, authority }, APP, SECRET)}`;
  const answer = async (url, { body, ...options } = {}) => {
    const response = await fetch(url, {
      ...options,
      ...(body
        ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...options.headers } }
        : {}),
    });
    const received = await response.text();
    return { status: response.status, body: received ? JSON.parse(received) : null };
  };
  const { csrf } = (await answer(`${app.url}/_sim/api/status`)).body;
  return {
    app,
    api: (route, options = {}) =>
      answer(`${origin}/api/data/v9.2/${route}`, { ...options, headers: { authorization } }),
    portal: (route) =>
      answer(`${app.url}/_api/${route}`, { headers: signInHeaders(app, id(8, 1), { roles: ['Reader'] }) }),
    admin: (route, options) => answer(`${app.url}/_sim/api/${route}`, { ...options, headers: { 'x-sim-csrf': csrf } }),
  };
}

const fetched = (xml) => `x_orders?fetchXml=${encodeURIComponent(xml)}`;

for (const standalone of [true, false])
  test(`${standalone ? 'a Dataverse-only runtime' : 'a portal'} reads the project's join limit, an override wins and clearing it returns to the project`, async (t) => {
    const site = await start(t, { standalone, platform: { FetchJoinRowLimit: 100 } });
    const reads = standalone ? [site.api] : [site.api, site.portal];
    const expect = async (status) => {
      for (const read of reads) {
        const answer = await read(fetched(JOINED));
        assert.equal(answer.status, status);
        if (status === 200) assert.equal(answer.body.value.length, ROWS * ROWS);
      }
    };
    await expect(400);
    const raised = await site.admin('platform-settings', { method: 'PATCH', body: { FetchJoinRowLimit: ROWS * ROWS } });
    assert.equal(raised.status, 200);
    await expect(200);
    assert.equal((await site.admin('platform-settings/FetchJoinRowLimit', { method: 'DELETE' })).status, 200);
    await expect(400);
  });

test('messages that check a query apply the link limit of the project', async (t) => {
  const site = await start(t, { platform: { QueryLinkEntityLimit: 20 } });
  assert.equal((await site.api(fetched(links('x_order', 'x_orderid')))).status, 200);
  const validate = (count) =>
    site.api('savedqueries/Microsoft.Dynamics.CRM.ValidateSavedQuery', {
      method: 'POST',
      body: { FetchXml: links('x_order', 'x_orderid', count), QueryType: 0 },
    });
  assert.equal((await validate(16)).status, 204);
  assert.equal((await validate(21)).status, 400);
  const shares = links('principalobjectaccess', 'principalobjectaccessid');
  const reset = await site.api(`ResetInheritedAccess(FetchXml=@p1)?@p1='${encodeURIComponent(shares)}'`);
  assert.equal(reset.status, 200, JSON.stringify(reset.body));
});

test('form actions and lookup views leave the link limit to the read', async () => {
  const xml = links('x_order', 'x_orderid');
  const row = { x_orderid: id(2, 1) };
  const scope = {
    entity: 'x_order',
    idColumn: 'x_orderid',
    recordId: row.x_orderid,
    identity: {},
    context: {},
    readProvider: { fetchXml: async () => ({ entities: [row] }) },
  };
  assert.equal(await nativeFormActionApplies({ Type: 'ActivateAction', FilterCriteria: xml }, scope), true);
  assert.equal(await lookupViewContains({ fetchXml: xml }, scope), true);
  // A read above the limit refuses the action, as any criterion that cannot be evaluated.
  const readProvider = {
    fetchXml: async () => {
      throw new DataError('Number of link entities in query exceeded maximum limit.', 400, 'UnsupportedQuery');
    },
  };
  await assert.rejects(
    nativeFormActionApplies({ Type: 'ActivateAction', FilterCriteria: xml }, { ...scope, readProvider }),
    { status: 403, code: 'FormActionFilterUnsupported' },
  );
});

test('the Web API inventory counts links against the limit of the project', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'project-inventory-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'website.yml'), `adx_websiteid: ${id(9, 1)}\nadx_name: Contoso`);
  await fs.writeFile(path.join(root, 'a.webtemplate.yml'), 'adx_webtemplateid: a\nadx_name: A');
  await fs.writeFile(
    path.join(root, 'a.webtemplate.source.html'),
    `{% fetchxml q %}${links('x_order', 'x_orderid')}{% endfetchxml %}`,
  );
  const failures = async (platform) => (await inventoryWebApi(root, { platform })).syntaxFailures.total;
  assert.equal(await failures(), 1);
  assert.equal(await failures(null), 1);
  assert.equal(await failures({ QueryLinkEntityLimit: 20 }), 0);
  // A project file can still hold the text; the runtime reports it and leaves it out.
  assert.equal(await failures({ QueryLinkEntityLimit: 20, evidence: 'Invented note.' }), 0);
});

test('auditing, trace logs and search follow the project before the organization row', async (t) => {
  const site = await start(t, {
    platform: { IsAuditEnabled: true, PluginTraceLogSetting: 2, IsExternalSearchIndexEnabled: false },
    organization: { isauditenabled: false, plugintracelogsetting: 0, isexternalsearchindexenabled: true },
  });
  const { store } = site.app;
  const count = (name) => (store.state.tables[name] ?? []).length;
  const settle = async () => {
    await store.flushCommittedEvents();
    await store.queue;
  };
  const audited = async (name) => {
    const before = count('audit');
    assert.equal((await site.api('x_orders', { method: 'POST', body: { x_name: name } })).status, 204);
    await settle();
    return count('audit') - before;
  };
  const traced = () => {
    const before = count('plugintracelog');
    recordPluginTrace(store, {
      typeName: 'Contoso.Step',
      messageName: 'Create',
      entity: 'x_order',
      depth: 1,
      traces: [],
    });
    return count('plugintracelog') - before;
  };
  const search = async () =>
    (await site.api('searchquery', { method: 'POST', body: { search: 'Contoso', entities: null } })).status;
  assert.equal(await audited('project'), 1);
  assert.equal(traced(), 1);
  const off = await search();
  assert.notEqual(off, 200);

  await site.admin('platform-settings', {
    method: 'PATCH',
    body: { IsAuditEnabled: false, PluginTraceLogSetting: 0, IsExternalSearchIndexEnabled: true },
  });
  assert.equal(await audited('override'), 0);
  assert.equal(traced(), 0);
  assert.equal(await search(), 200);

  // The environment page writes the organization row; where a platform value is given, its choice becomes the override.
  const environment = async (auditing) =>
    (await site.admin('dataverse/environment', { method: 'PATCH', body: { auditing } })).body.auditing;
  assert.equal(await environment(true), true);
  assert.equal(await audited('page on'), 1);
  site.app.store.state.simulator.activeExperiment = { id: 'x_preset' };
  assert.equal(await environment(false), false);
  assert.equal(site.app.store.state.simulator.activeExperiment, undefined, 'the preset no longer describes the values');
  assert.equal(await audited('page off'), 0);

  for (const key of ['IsAuditEnabled', 'PluginTraceLogSetting', 'IsExternalSearchIndexEnabled'])
    assert.equal((await site.admin(`platform-settings/${key}`, { method: 'DELETE' })).status, 200);
  assert.equal(await audited('cleared'), 1);
  assert.equal(traced(), 1);
  assert.equal(await search(), off);
});
