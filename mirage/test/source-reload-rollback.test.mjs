// Source reload publication (server.mjs reload): the recompiled state and the re-registered Solution sources are one change.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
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
const FILES = {
  'portal/website.yml': 'adx_websiteid: fixture\nadx_name: Invented site',
  'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
  'portal/webrole.yml':
    '- adx_webroleid: 00100000-0000-4000-8000-000000000030\n  adx_name: Anonymous Users\n  adx_anonymoususersrole: true',
  'portal/sitesetting.yml':
    '- adx_name: Webapi/account/enabled\n  adx_value: "true"\n- adx_name: Webapi/account/fields\n  adx_value: "name,accountid"',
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
      tables: { account: [{ accountid: '00100000-0000-4000-8000-000000000005', name: 'Invented secret' }] },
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
