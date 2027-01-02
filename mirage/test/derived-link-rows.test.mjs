// @test-kind contract: link rows of the local data replace the web role links of a standard export and a finding says so, at a start and at inspect (mirage/docs/dataverse-api.md); rows that a dataset merges into the web role memberships join the assigned ones
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createSimulator } from '../server.mjs';
import { mergeDataset } from '../lib/data-generation.mjs';
import { contactRoleAssignments } from '../lib/site-tables.mjs';
import { ownedClose } from '../testing/owned-fixture.mjs';
import { sourceFixture } from './fixtures/source-site.mjs';

const CLI = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const run = promisify(execFile);
const guid = (n) => `7a000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [SITE, READERS, ONE, TWO, OWN, ADA, BEA] = [1, 10, 20, 21, 30, 40, 41].map(guid);
const LINKS = 'adx_entitypermission_webrole';
const CODE = 'PERMISSION_ROLE_LINKS_REPLACED';
const permission = (id, name) =>
  `adx_entitypermissionid: ${id}\nadx_entityname: ${name}\nadx_entitylogicalname: account\nadx_scope: 756150000\nadx_read: true\n${LINKS}:\n- ${READERS}\n`;
const FILES = {
  'site/website.yml': `adx_websiteid: ${SITE}\nadx_name: Contoso\n`,
  'site/web-pages/home/Home.webpage.yml': `adx_webpageid: ${guid(2)}\nadx_name: Home\nadx_partialurl: /\n`,
  'site/webrole.yml': `- adx_webroleid: ${READERS}\n  adx_name: Readers\n`,
  'site/table-permissions/One.tablepermission.yml': permission(ONE, 'One'),
  'site/table-permissions/Two.tablepermission.yml': permission(TWO, 'Two'),
};
const ownLinks = [{ [`${LINKS}id`]: OWN, adx_entitypermissionid: ONE, adx_webroleid: READERS }];
const replaced = (diagnostics) => diagnostics.filter((entry) => entry.code === CODE);
// A data pack with a preset and a dataset that each supply one link row.
const PACK = `export default {
  id: 'contoso', name: 'Contoso', description: 'Invented', matches: () => true,
  presets: () => ({ support: { name: 'Support', description: 'Invented', tables: { ${LINKS}: ${JSON.stringify(ownLinks)} } } }),
  dataset: () => ({ tables: { ${LINKS}: ${JSON.stringify(ownLinks)} } }),
};
`;

async function fixture(t, files = {}) {
  const { root } = await sourceFixture(t, { prefix: 'mirage-link-rows-', files: { ...FILES, ...files } });
  return root;
}

test('a start names how many permissions lost their roles and who supplied the rows', async (t) => {
  const root = await fixture(t, { 'pack.mjs': PACK });
  const { default: pack } = await import(path.join(root, 'pack.mjs'));
  const start = async (options) =>
    ownedClose(
      t,
      await createSimulator({ sourceDir: path.join(root, 'site'), watch: false, port: 0, packs: [pack], ...options }),
    );

  assert.deepEqual(replaced((await start({})).state().diagnostics), []);
  for (const [options, supplier] of [
    [{ initial: { tables: { [LINKS]: ownLinks } } }, 'the local data'],
    [{ preset: 'support' }, "the preset 'support'"],
    [
      { startupProfile: { name: 'review', datasets: [{ id: 'extra', pack: 'contoso', profile: 'x', counts: {} }] } },
      "the dataset 'extra'",
    ],
  ]) {
    const [finding, ...others] = replaced((await start(options)).state().diagnostics);
    assert.deepEqual(others, []);
    assert.partialDeepStrictEqual(finding, { severity: 'warning', table: LINKS, count: 1, total: 2 });
    assert.ok(finding.message.includes(supplier), finding.message);
    assert.match(finding.message, /1 of 2 table permissions with web roles lost roles/);
  }
});

test('mirage inspect reports the same finding for the saved state, else for the rows a startup preset declares', async (t) => {
  const config = (mirage) =>
    JSON.stringify({
      sites: {
        contoso: {
          source: 'site',
          environments: { local: 'http://127.0.0.1:8787' },
          mirage: { port: 0, dataPacks: ['./pack.mjs'], ...mirage },
        },
      },
    });
  const inspect = async (root) => {
    const { stdout } = await run(
      process.execPath,
      [CLI, 'inspect', '--config', 'paqvilo.config.yml', '--site', 'contoso', '--json'],
      { cwd: root },
    );
    return replaced(JSON.parse(stdout).diagnostics).map((finding) => finding.suppliedBy);
  };
  const root = await fixture(t, { 'pack.mjs': PACK, 'paqvilo.config.yml': config({}) });
  assert.deepEqual(await inspect(root), []);
  const preset = await fixture(t, { 'pack.mjs': PACK, 'paqvilo.config.yml': config({ preset: 'support' }) });
  assert.deepEqual(await inspect(preset), [["the preset 'support'"]]);

  // A dataset builds its rows at a start: the state that the start saved names it.
  const { default: pack } = await import(path.join(root, 'pack.mjs'));
  const stateFile = path.join(root, '.paqvilo', 'simulator', 'contoso', 'state.json');
  const app = await createSimulator({
    sourceDir: path.join(root, 'site'),
    stateFile,
    watch: false,
    port: 0,
    packs: [pack],
    startupProfile: { name: 'review', datasets: [{ id: 'extra', pack: 'contoso', profile: 'x', counts: {} }] },
  });
  await app.close();
  assert.deepEqual(await inspect(root), [["the dataset 'extra'"]]);
});

test('rows that a dataset merges into the memberships join the assigned ones', () => {
  const TABLE = 'adx_webrole_contact';
  const portal = { format: 'standard', records: [{ kind: 'webrole', id: READERS, name: 'Readers' }] };
  const state = {
    mappings: {},
    tables: {},
    permissions: [],
    plugins: [],
    simulator: { contactRoles: [{ contactId: ADA, roleId: READERS }] },
  };
  const rows = [{ [`${TABLE}id`]: OWN, contactid: BEA, adx_webroleid: READERS }];
  const merged = mergeDataset(state, { tables: { [TABLE]: rows } }, { portal });
  assert.deepEqual(
    contactRoleAssignments(portal, merged.state).map((entry) => entry.contactId),
    [ADA, BEA],
  );
  assert.equal(merged.report.generated[TABLE].added, 1);
});

test('an unknown key of the state settings is named with the nearest key and its place', async (t) => {
  const root = await fixture(t);
  const app = await ownedClose(
    t,
    await createSimulator({
      sourceDir: path.join(root, 'site'),
      watch: false,
      port: 0,
      initial: {
        settings: {
          permissionSource: 'exported',
          loginPath: '/in',
          permisionMode: 'permissive',
          'Webapi/account/enabled': 'true',
          collation: 'CI_AS',
        },
      },
    }),
  );
  const messages = Object.fromEntries(
    app
      .state()
      .diagnostics.filter((entry) => entry.code === 'STATE_SETTING_UNKNOWN')
      .map((entry) => [entry.setting, entry.message]),
  );
  assert.deepEqual(Object.keys(messages).sort(), [
    'Webapi/account/enabled',
    'loginPath',
    'permisionMode',
    'permissionSource',
  ]);
  assert.match(messages.permissionSource, /simulator\.permissionSource/);
  assert.match(messages.loginPath, /under observed/);
  assert.match(messages.permisionMode, /nearest known key is permissionMode, in settings/);
  assert.match(messages['Webapi/account/enabled'], /simulator\.portalOverrides\.settings/);
});
