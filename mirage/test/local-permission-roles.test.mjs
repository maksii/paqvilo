// @test-kind security: a local permission whose two lists of web roles differ never grants more than the narrower one
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { contactId, contoso, packStateFixture } from './fixtures/pack-state.mjs';
import { applyLocalRoles, assertLocalRoles } from '../lib/local-permission-roles.mjs';
import { readStateFile } from '../lib/state-storage.mjs';

const roleId = (n) => `66666666-6666-4666-8666-${String(n).padStart(12, '0')}`;
/** Contact 1 has the web role Member, contact 2 Other and contact 3 Third. */
const ROLES = ['Member', 'Other', 'Third'];
const [MEMBER, OTHER, THIRD] = [1, 2, 3].map(roleId);
const UNKNOWN = roleId(9);
/** Of each table: the lists of its one permission, who may read it, and whether a finding names the permission. */
const STORED = {
  x_overlap: [{ roles: ['Member', 'Other'], roleIds: [OTHER, THIRD] }, 'Other', true],
  x_apart: [{ roles: ['Member'], roleIds: [OTHER] }, '', true],
  x_onlyids: [{ roleIds: [OTHER] }, 'Other', false],
  x_noname: [{ roles: [], roleIds: [OTHER, UNKNOWN] }, 'Other', false],
  x_gone: [{ roleIds: [UNKNOWN] }, '', true],
  x_nobody: [{ roles: ['Nobody'], roleIds: [MEMBER] }, '', true],
  x_everyone: [{ roles: ['Authenticated Users', 'Member'], roleIds: [MEMBER] }, 'Member', true],
  x_alike: [{ roles: ['Other', 'Member'], roleIds: [MEMBER, OTHER] }, 'Member Other', false],
  x_names: [{ roles: ['Member'] }, 'Member', false],
};
const TABLES = Object.keys(STORED);
const permission = (table) => ({
  id: table,
  name: table,
  entity: table,
  scope: 'global',
  operations: ['read'],
  ...STORED[table][0],
});
const RULES = TABLES.map(permission);
const byTable = (index) => Object.fromEntries(TABLES.map((table) => [table, STORED[table][index]]));
const NAMED = TABLES.filter((table) => STORED[table][2]).sort();

async function fixture(t) {
  const { root, start: begin, editState, stateFile } = await packStateFixture(t);
  await fs.writeFile(
    path.join(root, 'portal', 'webrole.yml'),
    ROLES.map((name, index) => `- adx_webroleid: ${roleId(index + 1)}\n  adx_name: ${name}\n`).join(''),
  );
  await fs.writeFile(
    path.join(root, 'portal', 'sitesetting.yml'),
    TABLES.map(
      (table) =>
        `- adx_name: Webapi/${table}/enabled\n  adx_value: "true"\n- adx_name: Webapi/${table}/fields\n  adx_value: "${table}id,x_name"\n`,
    ).join(''),
  );
  const start = async (pack = contoso(), options) => {
    const app = await begin(pack, options);
    /** Who reads each table: with the web roles of the contact, and with the same web roles chosen by name. */
    const readers = async () => {
      const found = [{}, {}];
      for (const [index, role] of ROLES.entries())
        for (const [reading, options] of [undefined, { roles: [role] }].entries()) {
          const { cookieHeader: cookie } = app.signIn(contactId(index + 1), options);
          for (const table of TABLES) {
            const response = await fetch(`${app.url}/_api/${table}s?$select=x_name`, { headers: { cookie } });
            await response.arrayBuffer();
            found[reading][table] ??= '';
            if (response.status === 200) found[reading][table] = `${found[reading][table]} ${role}`.trim();
            else assert.equal(response.status, 403, `${table}, ${role}`);
          }
        }
      assert.deepEqual(found[1], found[0], 'both ways to get a web role');
      return found[0];
    };
    const named = () =>
      app
        .state()
        .diagnostics.filter(({ code }) => code === 'PERMISSION_ROLES_CONTRADICT')
        .map(({ id }) => id)
        .sort();
    const set = async (route, method, body) => {
      const { status, value } = await app.call(route, method, body);
      assert.ok(status < 300, `${method} ${route}: ${JSON.stringify(value)}`);
      return value;
    };
    return Object.assign(app, { readers, named, set });
  };
  /** The lists of each permission in the state file, as they were written. */
  const written = async () => {
    const { permissions, configuredPermissions = [] } = await readStateFile(stateFile);
    const kept = new Map([...permissions, ...configuredPermissions].map((rule) => [rule.id, rule]));
    const lists = ({ roles, roleIds }) => ({ ...(roles && { roles }), ...(roleIds && { roleIds }) });
    return Object.fromEntries(TABLES.map((table) => [table, lists(kept.get(table))]));
  };
  /** A state with these permissions. */
  const store = async (permissions) => {
    await (await start()).close();
    await editState((state) => {
      state.settings = { ...state.settings, permissionMode: 'enforce' };
      state.simulator.contactRoles = ROLES.map((_, index) => ({
        contactId: contactId(index + 1),
        roleId: roleId(index + 1),
      }));
      state.tables.contact = ROLES.map((name, index) => ({ contactid: contactId(index + 1), fullname: name }));
      for (const table of TABLES) {
        state.mappings[table] = { logicalName: table, entitySet: `${table}s`, idColumn: `${table}id`, fields: {} };
        state.tables[table] = [{ [`${table}id`]: contactId(7), x_name: 'row' }];
      }
      state.permissions = permissions;
    });
  };
  return { root, start, store, written };
}

test('a stored permission grants only the web roles that both lists name, and stays as it was written', async (t) => {
  const { start, store, written } = await fixture(t);
  await store(RULES);
  let app = await start();
  for (const step of ['start', 'reload', 'combined', 'exported', 'configured', 'restart']) {
    if (step === 'reload') await app.set('/reload', 'POST');
    else if (step === 'restart') {
      await app.close();
      app = await start();
    } else if (step !== 'start') await app.set('/config', 'PATCH', { permissionSource: step });
    if (step === 'exported') continue;
    assert.deepEqual(await app.readers(), byTable(1), step);
    assert.deepEqual(app.named(), NAMED, step);
  }
  const { message } = app.state().diagnostics.find(({ id }) => id === 'x_apart');
  assert.match(
    message,
    /"x_apart": roles \(Member\) and roleIds \(.*\) name different web roles\. No visitor gets it\./,
  );
  assert.match(message, /Edit the permission in \/_sim\//);
  await app.close();
  assert.deepEqual(await written(), byTable(0));
});

test('a stored permission grants nobody once the export gives its web role another name', async (t) => {
  const { root, start, store } = await fixture(t);
  await store([]);
  let app = await start();
  const { roles, roleIds } = await app.set('/permissions', 'POST', { ...permission('x_gone'), roleIds: [THIRD] });
  assert.deepEqual([roles, roleIds], [['Third'], [THIRD]]);
  assert.deepEqual((await app.readers()).x_gone, 'Third');
  await app.close();
  const file = path.join(root, 'portal', 'webrole.yml');
  await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace('Third', 'Fourth'));
  app = await start();
  assert.deepEqual(app.named(), ['x_gone']);
  const { cookieHeader: cookie } = app.signIn(contactId(3));
  const { status } = await fetch(`${app.url}/_api/x_gones?$select=x_name`, { headers: { cookie } });
  assert.equal(status, 403);
});

/** The same ID as an export or a person can write it. */
const braced = (roleIds) => roleIds?.map((item) => `{${item.toUpperCase()}}`);
test('an ID with braces or capitals grants what the plain ID grants, and nothing more', async (t) => {
  const { start, store, written } = await fixture(t);
  await store(RULES.map((rule) => ({ ...rule, ...(rule.roleIds && { roleIds: braced(rule.roleIds) }) })));
  const app = await start();
  assert.deepEqual(await app.readers(), byTable(1));
  assert.deepEqual(app.named(), NAMED);
  for (const table of TABLES) {
    const response = await fetch(`${app.url}/_api/${table}s?$select=x_name`);
    assert.equal(response.status, 403, `${table} without a sign-in`);
  }
  await app.close();
  assert.deepEqual((await written()).x_overlap.roleIds, braced([OTHER, THIRD]), 'the state keeps what was written');

  // Every pair of lists, on a website with all the web roles and on ones with a part of them.
  const subsets = (items) => items.reduce((sets, item) => [...sets, ...sets.map((set) => [...set, item])], [[]]);
  const webRoles = [MEMBER, OTHER, THIRD].map((item, index) => ({ id: item, name: ROLES[index] }));
  const applied = (roles, roleIds, own) => {
    const rule = { id: 'x', name: 'x', entity: 'x', roles, roleIds };
    const disable = (target, disabledCode) => Object.assign(target, { enabled: false, disabledCode });
    applyLocalRoles([rule], { own, webRoles, disable, diagnostics: [] });
    return { enabled: rule.enabled, roles: rule.roles, roleIds: rule.enabled === false ? null : rule.roleIds };
  };
  for (const own of subsets(webRoles))
    for (const roles of subsets([...ROLES, 'Nobody']))
      for (const roleIds of subsets([MEMBER, OTHER, THIRD, UNKNOWN]).filter((ids) => ids.length))
        assert.deepEqual(applied(roles, braced(roleIds), own), applied(roles, roleIds, own));
});

test('an edit of a stored permission with lists that differ settles them', async (t) => {
  const { start, store, written } = await fixture(t);
  await store(RULES);
  const app = await start();
  // Another field: the lists stay as they were written.
  for (const table of ['x_overlap', 'x_apart', 'x_onlyids'])
    await app.set(`/permissions/${table}`, 'PATCH', { name: 'Renamed' });
  assert.deepEqual(await app.readers(), byTable(1));
  await app.set('/permissions/x_overlap', 'PATCH', { roles: ['Third'] });
  await app.set('/permissions/x_apart', 'PATCH', { roleIds: [MEMBER] });
  // The editor sends the whole definition, closed as Mirage shows it.
  const shown = (await app.call('/permissions/x_nobody')).value;
  assert.equal(shown.enabled, false);
  await app.set('/permissions/x_nobody', 'PATCH', { ...shown, roles: ['Other'], roleIds: [OTHER] });
  await app.set('/permissions/x_gone', 'DELETE');
  assert.deepEqual(await app.readers(), {
    ...byTable(1),
    x_overlap: 'Third',
    x_apart: 'Member',
    x_nobody: 'Other',
    x_gone: '',
  });
  assert.deepEqual(app.named(), ['x_everyone']);
  await app.set('/permissions', 'POST', { ...permission('x_gone'), roleIds: [THIRD] });
  await app.close();
  assert.deepEqual(await written(), {
    ...byTable(0),
    x_overlap: { roles: ['Third'], roleIds: [THIRD] },
    x_apart: { roles: ['Member'], roleIds: [MEMBER] },
    x_nobody: { roles: ['Other'], roleIds: [OTHER] },
    x_gone: { roles: ['Third'], roleIds: [THIRD] },
  });
});

test('an import, a preset and a dataset with lists that differ are refused before anything is written', async (t) => {
  const { start, store } = await fixture(t);
  await store([permission('x_names')]);
  const datasets = { items: () => ({ version, permissions }) };
  let version = '1';
  let permissions = [];
  const app = await start(contoso({ datasets }), { datasets: [{ id: 'items', pack: 'contoso' }] });
  const { value: exported } = await app.call('/state/export');
  const refused = async (...request) => {
    const before = structuredClone(app.store.state);
    const { status, value } = await app.call(...request);
    assert.deepEqual([status, value.error?.parameter], [400, 'roles'], JSON.stringify(value));
    assert.match(value.error.message, /roles and roleIds name different web roles \(permission "x_/);
    assert.deepEqual(app.store.state, before);
  };
  version = '2';
  for (const table of ['x_overlap', 'x_apart', 'x_nobody', 'x_everyone']) {
    permissions = [permission('x_alike'), permission(table)];
    await refused('/state/import', 'POST', { ...exported, permissions });
    await refused('/state/import', 'POST', { ...exported, configuredPermissions: permissions });
    await refused('/presets', 'POST', { id: 'own', permissions });
    await refused('/datasets/items/refresh', 'POST', {});
  }
  // A state that a person wrote can hold such a preset.
  await app.set('/state/import', 'POST', { ...exported, presets: { ...exported.presets, old: { permissions } } });
  await refused('/presets/old/apply', 'POST', {});
  permissions = [permission('x_alike'), permission('x_onlyids')];
  await app.set('/datasets/items/refresh', 'POST', {});
  const { x_alike, x_onlyids } = await app.readers();
  assert.deepEqual([x_alike, x_onlyids], ['Member Other', 'Other']);
});

test('while the other portals of a group start, an unknown ID can be a web role of theirs', () => {
  const webRoles = [{ id: MEMBER, name: 'Member' }];
  const check = (complete, lists) => () =>
    assertLocalRoles([{ ...permission('x_names'), ...lists }], webRoles, 'the preset', complete);
  const elsewhere = { roles: ['Member'], roleIds: [OTHER] };
  assert.doesNotThrow(check(false, elsewhere));
  assert.throws(check(true, elsewhere), { status: 400, parameter: 'roles' });
  assert.throws(check(false, { roles: ['Other'], roleIds: [MEMBER] }), { status: 400, parameter: 'roles' });
});
