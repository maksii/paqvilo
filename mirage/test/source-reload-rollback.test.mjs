// Source reload publication (server.mjs reload): the recompiled state and the re-registered Solution sources are one change.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { parseCustomApiFiles } from '../lib/dataverse-customapi.mjs';
import { createOrganizationRuntime } from '../lib/dataverse-organization.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { sourceOrganizationExtensions } from '../lib/source-organization-extensions.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const CUSTOM_API =
  '<customapi uniquename="x_Echo"><bindingtype>0</bindingtype><isfunction>0</isfunction><name>x_Echo</name></customapi>';
const permission = (read) =>
  [
    'adx_entitypermissionid: 00100000-0000-4000-8000-000000000031',
    'adx_entityname: Invented accounts',
    'adx_entitylogicalname: account',
    'adx_scope: 756150000',
    `adx_read: ${read}`,
    'adx_entitypermission_webrole:',
    '- 00100000-0000-4000-8000-000000000030',
  ].join('\n');
const webApiFields = (fields) =>
  `- adx_name: Webapi/account/enabled\n  adx_value: "true"\n- adx_name: Webapi/account/fields\n  adx_value: "${fields}"`;
const FILES = {
  'portal/website.yml': 'adx_websiteid: fixture\nadx_name: Invented site',
  'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
  'portal/webrole.yml':
    '- adx_webroleid: 00100000-0000-4000-8000-000000000030\n  adx_name: Anonymous Users\n  adx_anonymoususersrole: true',
  'portal/sitesetting.yml': webApiFields('name,accountid'),
  'portal/table-permissions/Invented.tablepermission.yml': permission(false),
  'solution/Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>InventedReload</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  'solution/customapis/x_Echo/customapi.xml': CUSTOM_API,
};

async function start(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'source-reload-rollback-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const write = async (name, body) => {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), body);
  };
  for (const [name, body] of Object.entries(FILES)) await write(name, body);
  const app = await createSimulator({
    sourceDir: path.join(root, 'portal'),
    solutionRoots: [path.join(root, 'solution')],
    projectRoot: root,
    port: 0,
    watch: false,
    initial: {
      mappings: { account: { entitySet: 'accounts', idColumn: 'accountid', nameColumn: 'name' } },
      tables: {
        account: [
          { accountid: '00100000-0000-4000-8000-000000000005', name: 'Invented secret', telephone1: 'Invented number' },
        ],
      },
      settings: { permissionMode: 'enforce' },
      simulator: {
        mode: 'local',
        pageMode: 'local',
        permissionSource: 'exported',
        identity: { id: null, roles: [], roleSource: 'memberships' },
        endpoints: [],
      },
    },
  });
  ownedFixture(t).add(() => app.close());
  return { app, write };
}

// @test-kind security: a reload that fails publishes none of its table permissions; visitors keep the permissions of the last accepted sources
test('a reload that fails while re-registering Solution sources keeps the previous table permissions', async (t) => {
  const { app, write } = await start(t);
  const read = async () => (await fetch(`${app.url}/_api/accounts?$select=name`)).status;
  assert.equal(await read(), 403);
  await write('portal/table-permissions/Invented.tablepermission.yml', permission(true));
  await write('solution/customapis/x_Echo/customapi.xml', CUSTOM_API.slice(0, 40));
  await assert.rejects(app.reload(), /Malformed XML/);
  assert.equal(await read(), 403, 'the rejected sources grant nothing');
  assert.ok(!app.store.state.permissions.some((rule) => rule.operations?.includes('read')));
  await write('solution/customapis/x_Echo/customapi.xml', CUSTOM_API);
  await app.reload();
  assert.equal(await read(), 200, 'the accepted sources grant the read');
});

// @test-kind contract: an accepted reload keeps the findings it raised (bootstrap-and-sources.md), also when earlier findings fill the diagnostics list
test('a reload keeps its own findings when the diagnostics list is already full', async (t) => {
  const { app } = await start(t);
  const codes = () => app.state().diagnostics.map((entry) => entry.code);
  await app.reload();
  assert.ok(codes().includes('SOURCE_EXTENSIONS_REFRESHED'));
  for (let index = 0; index < 301; index++) await (await fetch(`${app.url}/missing-${index}/`)).arrayBuffer();
  await app.reload();
  assert.ok(codes().includes('SOURCE_EXTENSIONS_REFRESHED'));
  assert.ok(codes().includes('SOURCES_RELOADED'));
  assert.ok(!codes().includes('UNMAPPED_RESOURCE'), 'the findings of the previous revision are dropped');
});

// Refuses the next commit as a state file changed outside Mirage does.
const refuseNextCommit = (store, before = async () => {}) => {
  const save = store.save;
  store.save = async () => {
    store.save = save;
    await before();
    throw new Error('invented commit failure');
  };
};

// @test-kind contract: a rejected reload leaves the previous Solution source modules in force, also for a later reset (docs/bootstrap-and-sources.md)
test('a reset after a reload that could not commit does not install the rejected custom APIs', async (t) => {
  const { app, write } = await start(t);
  const names = () => app.store.state.tables.customapi.map((row) => row.uniquename);
  assert.deepEqual(names(), ['x_Echo']);
  await write('solution/customapis/x_Rejected/customapi.xml', CUSTOM_API.replaceAll('x_Echo', 'x_Rejected'));
  refuseNextCommit(app.store);
  await assert.rejects(app.reload(), /invented commit failure/);
  assert.deepEqual(names(), ['x_Echo']);
  const reset = await fetch(`${app.adminOrigin}/_sim/api/reset`, {
    method: 'POST',
    headers: { 'x-sim-csrf': app.csrf, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(reset.status, 200, await reset.text());
  assert.deepEqual(names(), ['x_Echo']);
});

// @test-kind contract: the administration reports the permission model that is in force, not one whose reload has not committed
test('a reload that has not committed does not change the reported permission model', async (t) => {
  const { app, write } = await start(t);
  const reported = async () => {
    const response = await fetch(`${app.adminOrigin}/_sim/api/state?summary=1`, {
      headers: { 'x-sim-csrf': app.csrf },
    });
    return (await response.json()).status.permissionModel.tree.map((rule) => rule.operations);
  };
  const before = await reported();
  assert.deepEqual(before, [[]]);
  await write('portal/table-permissions/Invented.tablepermission.yml', permission(true));
  let during;
  refuseNextCommit(app.store, async () => {
    during = await reported();
  });
  await assert.rejects(app.reload(), /invented commit failure/);
  assert.deepEqual(during, before);
  assert.deepEqual(await reported(), before);
  await app.reload();
  assert.deepEqual(await reported(), [['read']]);
});

// @test-kind contract: a rolled-back re-registration leaves the CLR main operation of a custom API callable as before
test('a custom API keeps its prepared CLR runtime when the sources that replace its registration are rolled back', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'source-refresh-runtime-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const type = '00100000-0000-4000-8000-000000000041';
  const file = path.join(root, 'solution/customapis/x_Echo/customapi.xml');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, CUSTOM_API);
  const [registered] = parseCustomApiFiles([{ path: 'x_Echo/customapi.xml', text: CUSTOM_API }]).customapi;
  const { customapiid } = registered;
  const descriptor = {
    typeName: 'Invented.Main',
    context: { mainOperationStepId: type, mainOperationStepEvidence: 'Invented witness' },
  };
  const state = emptyState();
  state.tables.plugintype = [{ plugintypeid: type, typename: descriptor.typeName }];
  state.tables.customapi = [{ ...registered, plugintypeid: { id: type, logical_name: 'plugintype' } }];
  const store = await new DataStore({ state }).init();
  let layers = [];
  const runtimes = new Map(),
    prepared = Promise.withResolvers();
  let preparations = 0;
  const extensions = await sourceOrganizationExtensions({
    layers: () => layers,
    pluginRuntimes: new Map([[customapiid, descriptor]]),
    pluginRuntimeCache: runtimes,
    prepareRuntime: async (original) => {
      const directory = path.join(root, `runtime-${++preparations}`);
      await fs.mkdir(directory);
      if (preparations === 2) setImmediate(prepared.resolve);
      return { descriptor: original, directory };
    },
  });
  const organization = await createOrganizationRuntime({ store, extensions, settings: dataverseSettings({}) });
  ownedFixture(t).add(() => organization.close());
  assert.ok(runtimes.has(customapiid));
  layers = [{ type: 'directory', dir: path.join(root, 'solution') }];
  await assert.rejects(
    store.transact(
      async () => {
        await extensions.refresh();
        assert.equal(runtimes.size, 0);
        throw new Error('invented failure');
      },
      { isolated: true },
    ),
    /invented failure/,
  );
  await prepared.promise;
  assert.ok(runtimes.has(customapiid));
});

// The status and error code of a Web API read of one column.
const readColumn = async (app, column) => {
  const response = await fetch(`${app.url}/_api/accounts?$select=${column}`);
  return [response.status, (await response.json()).error?.code ?? null];
};

// @test-kind security: a source set the reload refuses exposes no column, neither while it is read nor afterwards
test('a reload that is refused never answers a request from the refused site settings', async (t) => {
  const { app, write } = await start(t);
  await write('portal/table-permissions/Invented.tablepermission.yml', permission(true));
  await app.reload();
  const refused = await readColumn(app, 'telephone1');
  assert.equal(refused[0], 403);
  assert.deepEqual(await readColumn(app, 'name'), [200, null]);
  await write('portal/sitesetting.yml', webApiFields('name,accountid,telephone1'));
  await write('solution/customapis/x_Echo/customapi.xml', CUSTOM_API.slice(0, 40));
  // Two fixed moments of the pass: the Solution is read after the portal sources, and the publication comes last.
  const answers = [];
  const { readFile } = fs;
  t.mock.method(fs, 'readFile', async (file, ...options) => {
    if (!answers.length && String(file).endsWith('Solution.xml')) answers.push(await readColumn(app, 'telephone1'));
    return readFile.call(fs, file, ...options);
  });
  const { store } = app,
    { transact } = store;
  store.transact = async (work, options) => {
    if (options?.isolated) {
      store.transact = transact;
      answers.push(await readColumn(app, 'telephone1'));
    }
    return transact.call(store, work, options);
  };
  await assert.rejects(app.reload(), /Malformed XML/);
  store.transact = transact;
  assert.ok(answers.length, 'a request is answered while the reload reads the sources');
  for (const answer of [...answers, await readColumn(app, 'telephone1')]) assert.deepEqual(answer, refused);
  await write('solution/customapis/x_Echo/customapi.xml', CUSTOM_API);
  await app.reload();
  assert.deepEqual(await readColumn(app, 'telephone1'), [200, null]);
});

// @test-kind security: the old site settings never answer a request under the new table permissions
test('a request that waits while a reload commits reads no column that neither source version exposes', async (t) => {
  const { app, write } = await start(t);
  await write('portal/sitesetting.yml', webApiFields('name,accountid,telephone1'));
  await app.reload();
  assert.equal((await readColumn(app, 'telephone1'))[0], 403, 'the old table permissions refuse the read');
  await write('portal/sitesetting.yml', webApiFields('name,accountid'));
  await write('portal/table-permissions/Invented.tablepermission.yml', permission(true));
  const { store } = app,
    { save, readOperation } = store;
  let waiting;
  store.save = async function (...options) {
    store.save = save;
    // The read is queued behind the publishing transaction before that transaction commits.
    const queued = new Promise((resolve) => {
      store.readOperation = function (...work) {
        store.readOperation = readOperation;
        resolve();
        return readOperation.apply(this, work);
      };
    });
    waiting = readColumn(app, 'telephone1');
    await queued;
    return save.apply(this, options);
  };
  await app.reload();
  const answer = await waiting;
  assert.equal(answer[0], 403);
  assert.deepEqual(answer, await readColumn(app, 'telephone1'), 'the new site settings refuse the column');
  assert.deepEqual(await readColumn(app, 'name'), [200, null]);
});

// @test-kind contract: a configuration change saved while a reload reads the sources stays in force after it
test('a reload keeps the setting override saved while it read the sources', async (t) => {
  const { app, write } = await start(t);
  await write('portal/sitesetting.yml', webApiFields('name'));
  const { readFile } = fs;
  let saved = null;
  // The Solution is read after the portal sources: this pass has already applied the overrides it knows.
  t.mock.method(fs, 'readFile', async (file, ...options) => {
    if (!saved && String(file).endsWith('Solution.xml')) {
      saved = fetch(`${app.adminOrigin}/_sim/api/config`, {
        method: 'PATCH',
        headers: { 'x-sim-csrf': app.csrf, 'content-type': 'application/json' },
        body: JSON.stringify({ portalOverrides: { settings: { 'Invented/Override': 'kept' } } }),
      });
      assert.equal((await saved).status, 200);
    }
    return readFile.call(fs, file, ...options);
  });
  await app.reload();
  assert.ok(saved, 'the override is saved during the reload');
  assert.equal(app.portal.settings['Invented/Override'], 'kept');
  assert.equal(app.portal.settings['Webapi/account/fields'], 'name');
});
