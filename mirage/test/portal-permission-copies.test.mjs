// @test-kind security: each portal of an organization keeps its own copies of the exported permissions, as they were decided
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { readStateFile } from '../lib/state-storage.mjs';

const id = (tail) => `50000000-0000-4000-8000-0000000000${tail}`;
const ME = id('0c');
const SITES = { contoso: 'a', fabrikam: 'b' };
const TABLES = ['x_a1', 'x_a2', 'x_b1', 'x_b2'];
/** The permission of a table: x_a1 and x_a2 belong to the first site, x_b1 and x_b2 to the second. */
const permissionId = (table) => id(table.slice(-2));
const route = (table) => `/permissions/${permissionId(table)}`;
const roleId = (letter) => id(`${letter}7`);
const otherRoleId = (letter) => id(`${letter}8`);
const yaml = (values) =>
  Object.entries(values)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}\n`)
    .join('');

async function fixture(t, simulator = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-portal-copies-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const write = async (name, content) => {
    const file = path.join(directory, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  };
  for (const [site, letter] of Object.entries(SITES)) {
    await write(`${site}/website.yml`, yaml({ adx_websiteid: id(`${letter}0`), adx_name: site }));
    await write(
      `${site}/webrole.yml`,
      `- adx_webroleid: ${roleId(letter)}\n  adx_name: Member\n- adx_webroleid: ${otherRoleId(letter)}\n  adx_name: Other\n`,
    );
    await write(
      `${site}/sitesetting.yml`,
      TABLES.map(
        (table) =>
          `- adx_name: Webapi/${table}/enabled\n  adx_value: "true"\n- adx_name: Webapi/${table}/fields\n  adx_value: "${table}id,x_name"\n`,
      ).join(''),
    );
    for (const table of TABLES.filter((name) => name[2] === letter))
      await write(
        `${site}/table-permissions/${table}.tablepermission.yml`,
        yaml({
          adx_entitypermissionid: permissionId(table),
          adx_entityname: table,
          adx_entitylogicalname: table,
          adx_scope: 756150000,
          adx_read: true,
          adx_entitypermission_webrole: [roleId(letter)],
        }),
      );
  }
  const initial = {
    version: 1,
    settings: { permissionMode: 'enforce' },
    simulator: {
      mode: 'local',
      pageMode: 'local',
      identity: { roles: [] },
      endpoints: [],
      permissionSource: 'configured',
      contactRoles: Object.values(SITES).map((letter) => ({ contactId: ME, roleId: roleId(letter) })),
      ...simulator,
    },
    mappings: Object.fromEntries(
      ['contact', ...TABLES].map((name) => [
        name,
        {
          logicalName: name,
          entitySet: `${name}s`,
          idColumn: `${name}id`,
          nameColumn: 'x_name',
          fields: { x_name: { dataverseType: 'nvarchar' } },
        },
      ]),
    ),
    tables: {
      contact: [{ contactid: ME, x_name: 'me' }],
      ...Object.fromEntries(TABLES.map((table) => [table, [{ [`${table}id`]: id('61'), x_name: table }]])),
    },
  };
  const { initialState } = await import('../lib/bootstrap.mjs');
  const { importPortal } = await import('../lib/importer.mjs');
  const stateFile = path.join(directory, 'state', 'state.json');
  /** Starts the sites in this order on the same state. */
  const start = async (...sites) => {
    const [first, ...rest] = sites;
    const portal = await importPortal(path.join(directory, first));
    const app = await createSimulator({
      sourceDir: path.join(directory, first),
      port: 0,
      watch: false,
      stateFile,
      initial: { ...structuredClone(initial), permissions: initialState(portal).permissions },
      ...(rest.length && {
        additionalPortals: rest.map((site) => ({ sourceDir: path.join(directory, site), port: 0 })),
      }),
    });
    ownedFixture(t).add(() => app.close());
    const apps = Object.fromEntries(sites.map((site, index) => [site, index ? app.additionalPortals[index - 1] : app]));
    const admin = async (site, method, path, body) => {
      const { url, csrf } = apps[site];
      const response = await fetch(`${url}/_sim/api${path}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-sim-csrf': csrf },
        ...(body && { body: JSON.stringify(body) }),
      });
      const answer = await response.text();
      assert.equal(response.ok, true, `${site} ${method} ${path}: ${answer}`);
      return answer && JSON.parse(answer);
    };
    /** The tables that the visitor reads on each site: { contoso: 'x_a1 x_a2', fabrikam: ... }. */
    const open = async () => {
      const found = {};
      for (const site of sites) {
        const { cookieHeader: cookie } = apps[site].signIn(ME);
        const tables = [];
        for (const table of TABLES) {
          const response = await fetch(`${apps[site].url}/_api/${table}s?$select=x_name`, { headers: { cookie } });
          const { error } = await response.json();
          if (response.status === 200) tables.push(table);
          else assert.deepEqual([response.status, error?.code], [403, '90040120'], `${site} ${table}`);
        }
        found[site] = tables.join(' ');
      }
      return found;
    };
    return { app, apps, admin, open };
  };
  return { start, stateFile };
}

const ALL = { contoso: 'x_a1 x_a2', fabrikam: 'x_b1 x_b2' };
const DECIDED = { contoso: 'x_a2', fabrikam: 'x_b2' };
/** The first site switches one copy off, the second deletes one. */
async function decide({ admin }) {
  await admin('contoso', 'PATCH', route('x_a1'), { enabled: false });
  await admin('fabrikam', 'DELETE', route('x_b1'));
}

// @test-kind contract: editing a simulator state report cannot change either portal's compiled configuration.
test('operation lists and permission details in a state report belong to the caller', async (t) => {
  const { start } = await fixture(t);
  const { apps, open } = await start('contoso', 'fabrikam');
  for (const app of Object.values(apps)) {
    const full = app.state();
    const original = structuredClone(full.config.operations);
    full.config.operations.push({ key: 'invented-operation', kind: 'cloud-flow' });
    assert.deepEqual(app.state().config.operations, original);
    for (const summary of [true, false]) {
      const { config, status } = app.state({ summary });
      const rules = structuredClone(config.permissions);
      const tree = structuredClone(status.permissionModel.tree);
      config.permissions[0].name = 'local edit';
      status.permissionModel.tree[0].roles.length = 0;
      status.permissionModel.tree.pop();
      const next = app.state({ summary: !summary });
      assert.deepEqual(next.config.permissions, rules);
      assert.deepEqual(next.status.permissionModel.tree, tree);
    }
  }
  assert.deepEqual(await open(), ALL);
});

test('each site has its copies, whichever site starts first', async (t) => {
  const { start } = await fixture(t);
  let runtime = await start('contoso', 'fabrikam');
  assert.deepEqual(await runtime.open(), ALL);
  await decide(runtime);
  assert.deepEqual(await runtime.open(), DECIDED);
  for (const order of [['fabrikam', 'contoso'], ['contoso'], ['fabrikam'], ['contoso', 'fabrikam']]) {
    await runtime.app.close();
    runtime = await start(...order);
    const expected = Object.fromEntries(order.map((site) => [site, DECIDED[site]]));
    assert.deepEqual(await runtime.open(), expected, order.join());
    await runtime.admin(order[0], 'POST', '/reload');
    assert.deepEqual(await runtime.open(), expected, `${order.join()}, reload`);
  }
});

test('an edit reaches the copy of the other site', async (t) => {
  const { start } = await fixture(t);
  let runtime = await start('contoso', 'fabrikam');
  for (const [site, table] of [
    ['contoso', 'x_b1'],
    ['fabrikam', 'x_a1'],
  ]) {
    const other = otherRoleId(table[2]);
    const edited = await runtime.admin(site, 'PATCH', route(table), { roles: ['Other'] });
    assert.deepEqual([edited.id, edited.roleIds], [permissionId(table), [other]], site);
  }
  assert.deepEqual(await runtime.open(), DECIDED);
  await runtime.app.close();
  runtime = await start('fabrikam', 'contoso');
  assert.deepEqual(await runtime.open(), DECIDED);
  const deleted = await runtime.admin('fabrikam', 'DELETE', route('x_a2'));
  assert.deepEqual(deleted, { deleted: permissionId('x_a2') });
  assert.deepEqual(await runtime.open(), { contoso: '', fabrikam: 'x_b2' });
});

test('the copies of each site stay with another grant source, an export and a start of one site', async (t) => {
  const { start } = await fixture(t);
  let runtime = await start('contoso', 'fabrikam');
  await decide(runtime);
  for (const site of Object.keys(SITES))
    for (const source of ['exported', 'combined']) {
      await runtime.admin(site, 'PATCH', '/config', { permissionSource: source });
      assert.deepEqual(await runtime.open(), ALL, source);
      await runtime.app.close();
      runtime = await start(site);
      assert.deepEqual(await runtime.open(), { [site]: ALL[site] }, `${source}, ${site} alone`);
      await runtime.admin(site, 'PATCH', '/config', { permissionSource: 'configured' });
      assert.deepEqual(await runtime.open(), { [site]: DECIDED[site] }, `${site} alone`);
      await runtime.app.close();
      runtime = await start('fabrikam', 'contoso');
      assert.deepEqual(await runtime.open(), DECIDED, `${source} and back`);
    }
  await runtime.admin('contoso', 'POST', '/state/import', await runtime.admin('fabrikam', 'GET', '/state/export'));
  assert.deepEqual(await runtime.open(), DECIDED, 'an import of its own export');
});

test('a reset copies the export of each site anew, a preset with permissions replaces every copy', async (t) => {
  const { start } = await fixture(t);
  let runtime = await start('contoso', 'fabrikam');
  await decide(runtime);
  await runtime.admin('fabrikam', 'POST', '/reset', {});
  assert.deepEqual(await runtime.open(), ALL);
  const rule = { id: 'local', entity: 'x_a1', operations: ['read'], scope: 'global', roles: ['Member'] };
  await runtime.admin('fabrikam', 'POST', '/presets', { id: 'own', permissions: [rule] });
  await runtime.admin('fabrikam', 'POST', '/presets/own/apply', {});
  assert.deepEqual(await runtime.open(), { contoso: 'x_a1', fabrikam: 'x_a1' });
  await runtime.app.close();
  runtime = await start('fabrikam', 'contoso');
  assert.deepEqual(await runtime.open(), { contoso: 'x_a1', fabrikam: 'x_a1' });
});

test('a preset of local rules under the exported grants leaves each site its copies', async (t) => {
  const { start } = await fixture(t);
  let runtime = await start('contoso');
  const rule = { id: 'local', entity: 'x_b1', operations: ['read'], scope: 'global', roles: ['Member'] };
  await runtime.admin('contoso', 'POST', '/presets', { id: 'own', permissionSource: 'exported', permissions: [rule] });
  await runtime.admin('contoso', 'POST', '/presets/own/apply', {});
  await runtime.app.close();
  // The second site starts after the preset.
  runtime = await start('contoso', 'fabrikam');
  await runtime.admin('contoso', 'PATCH', '/config', { permissionSource: 'configured' });
  assert.deepEqual(await runtime.open(), { contoso: 'x_a1 x_a2 x_b1', fabrikam: 'x_b1 x_b2' });
});

test('a site without copies in a state of an earlier release gets them once', async (t) => {
  const { start, stateFile } = await fixture(t);
  let runtime = await start('contoso');
  await runtime.admin('contoso', 'DELETE', route('x_a1'));
  await runtime.app.close();
  assert.equal((await readStateFile(stateFile)).simulator.permissionWebsites, undefined);
  runtime = await start('fabrikam', 'contoso');
  assert.deepEqual(await runtime.open(), { contoso: 'x_a2', fabrikam: 'x_b1 x_b2' });
  for (const table of ['x_b1', 'x_b2']) await runtime.admin('fabrikam', 'DELETE', route(table));
  await runtime.app.close();
  runtime = await start('contoso', 'fabrikam');
  assert.deepEqual(await runtime.open(), { contoso: 'x_a2', fabrikam: '' });
});

test('a name in a local rule stands for the web role of each site', async (t) => {
  const { start } = await fixture(t);
  const { admin, open } = await start('contoso', 'fabrikam');
  const rule = { id: 'local', entity: 'x_a1', operations: ['read'], scope: 'global' };
  const added = await admin('contoso', 'POST', '/permissions', { ...rule, roleIds: [otherRoleId('a')] });
  assert.deepEqual([added.roles, added.roleIds], [['Other'], [otherRoleId('a')]]);
  assert.deepEqual(await open(), ALL);
  const edited = await admin('contoso', 'PATCH', '/permissions/local', { roles: ['Member'] });
  assert.deepEqual([edited.roles, edited.roleIds], [['Member'], [roleId('a'), roleId('b')]]);
  assert.deepEqual(await open(), { contoso: 'x_a1 x_a2', fabrikam: 'x_a1 x_b1 x_b2' });
});

test('without a grant source of its own, a group uses the exported permissions and refuses an edit of them', async (t) => {
  const { start } = await fixture(t, { permissionSource: undefined });
  const { apps, open } = await start('contoso', 'fabrikam');
  for (const [site, table] of [
    ['contoso', 'x_a1'],
    ['fabrikam', 'x_b1'],
    ['fabrikam', 'x_a1'],
  ]) {
    const response = await fetch(`${apps[site].url}/_sim/api${route(table)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': apps[site].csrf },
      body: JSON.stringify({ enabled: false }),
    });
    const { error } = await response.json();
    assert.deepEqual([response.status, error?.code], [409, 'SourcePermissionReadOnly'], `${site} ${table}`);
  }
  assert.deepEqual(await open(), ALL);
});

test('a stored rule whose web roles differ counts on each site for the ones in both lists', async (t) => {
  const { start, stateFile } = await fixture(t);
  await (await start('contoso', 'fabrikam')).app.close();
  const stored = await readStateFile(stateFile);
  const rule = (name, table, lists) => ({ id: name, entity: table, operations: ['read'], scope: 'global', ...lists });
  const rules = [
    rule('second', 'x_a1', { roleIds: [roleId('b')] }),
    rule('apart', 'x_a2', { roles: ['Member'], roleIds: [otherRoleId('a'), otherRoleId('b')] }),
    rule('mixed', 'x_b2', { roles: ['Member', 'Other'], roleIds: [roleId('a')] }),
  ];
  // The copies are gone, so only these rules grant anything.
  stored.permissions = rules;
  delete stored.configuredPermissions;
  await fs.writeFile(stateFile, JSON.stringify(stored));
  for (const order of [
    ['contoso', 'fabrikam'],
    ['fabrikam', 'contoso'],
  ]) {
    const { app, apps, open } = await start(...order);
    assert.deepEqual(await open(), { contoso: 'x_b2', fabrikam: 'x_a1' }, order.join());
    // Web roles chosen by name open no more: the ID in "second" is no web role of the first site.
    for (const [site, table, status] of [
      ['contoso', 'x_a1', 403],
      ['fabrikam', 'x_a1', 200],
      ['contoso', 'x_a2', 403],
      ['fabrikam', 'x_b2', 403],
    ]) {
      const { cookieHeader: cookie } = apps[site].signIn(ME, { roles: ['Member'] });
      const response = await fetch(`${apps[site].url}/_api/${table}s?$select=x_name`, { headers: { cookie } });
      await response.arrayBuffer();
      assert.equal(response.status, status, `${order.join()}: ${site} ${table}`);
    }
    for (const site of order) {
      const named = apps[site].state().diagnostics.filter(({ code }) => code === 'PERMISSION_ROLES_CONTRADICT');
      assert.deepEqual(named.map(({ id: name }) => name).sort(), ['apart', 'mixed'], `${order.join()}: ${site}`);
    }
    await app.close();
    const saved = await readStateFile(stateFile);
    const kept = new Map(
      [...saved.permissions, ...(saved.configuredPermissions ?? [])].map((entry) => [entry.id, entry]),
    );
    for (const { id: name, roles, roleIds } of rules)
      assert.deepEqual([kept.get(name).roles, kept.get(name).roleIds], [roles, roleIds], name);
  }
});
