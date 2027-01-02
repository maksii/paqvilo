// @test-kind contract: a permission of another scope than Parent without a web role of its own takes the web roles of its parent chain, in both export formats; the recorded answers are in the replay suite portal-dataverse-query/upstream-inherited-roles
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { importedPermissions } from '../lib/bootstrap.mjs';
import { importPortal } from '../lib/importer.mjs';
import { applyRoleEdit } from '../lib/permission-role-edit.mjs';
import { buildPermissionModel } from '../lib/permissions.mjs';
import { makeTemporaryDirectory, removeFixtureDirectory } from '../testing/owned-fixture.mjs';
import { openUpstreamSite } from './parity/upstream-fixture-site.mjs';

const id = (n) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [READERS, EDITORS] = [id(1), id(2)];
const SCOPES = { global: 756150000, contact: 756150001, parent: 756150003 };
const ROLES = [
  [READERS, 'Readers'],
  [EDITORS, 'Editors'],
];
/** [number, table, scope, { roles, parent, relationship, inactive, rights }] of the exported permissions. */
const LOT = [11, 'x_lot', 'global', { roles: [READERS] }];
const PART = [12, 'x_part', 'global', { parent: 11, rights: ['read', 'create', 'appendto'] }];

const standardFormat = (rules) => ({
  'webrole.yml': ROLES.map(([role, name]) => `- adx_webroleid: ${role}\n  adx_name: ${name}\n`).join(''),
  ...Object.fromEntries(
    rules.map(([n, table, scope, { roles = [], parent, relationship, inactive, rights = ['read'] }]) => [
      `p${n}.tablepermission.yml`,
      [
        `adx_entitypermissionid: ${id(n)}`,
        `adx_entityname: Rule ${n}`,
        `adx_entitylogicalname: ${table}`,
        `adx_scope: ${SCOPES[scope]}`,
        ...rights.map((right) => `adx_${right}: true`),
        ...(parent ? [`adx_parententitypermission: ${id(parent)}`] : []),
        ...(relationship ? [`adx_${scope}relationship: ${relationship}`] : []),
        ...(inactive ? ['statecode: 1'] : []),
        ...(roles.length ? ['adx_entitypermission_webrole:', ...roles.map((role) => `- ${role}`)] : []),
        '',
      ].join('\n'),
    ]),
  ),
});
const componentFile = (key, name, type, content, state = 0) => ({
  [`powerpagecomponents/${key}/powerpagecomponent.xml`]: `<powerpagecomponent powerpagecomponentid="${key}"><content>${JSON.stringify(content).replaceAll('"', '&quot;')}</content><name>${name}</name><powerpagecomponenttype>${type}</powerpagecomponenttype><statecode>${state}</statecode></powerpagecomponent>`,
});
const enhancedFormat = (rules) =>
  Object.assign(
    {},
    ...ROLES.map(([role, name]) => componentFile(role, name, 11, {})),
    ...rules.map(([n, table, scope, { roles = [], parent, relationship, inactive, rights = ['read'] }]) =>
      componentFile(
        id(n),
        `Rule ${n}`,
        18,
        {
          entityname: `Rule ${n}`,
          entitylogicalname: table,
          scope: SCOPES[scope],
          ...Object.fromEntries(rights.map((right) => [right, true])),
          ...(parent ? { parententitypermission: id(parent) } : {}),
          ...(relationship ? { [`${scope}relationship`]: relationship } : {}),
          adx_entitypermission_webrole: roles,
        },
        inactive ? 1 : 0,
      ),
    ),
  );
const FORMATS = { standard: standardFormat, enhanced: enhancedFormat };

async function readExport(t, rules, format = standardFormat) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-parent-roles-'));
  t.after(() => removeFixtureDirectory(directory));
  for (const [file, source] of Object.entries(format(rules))) {
    await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true });
    await fs.writeFile(path.join(directory, file), source);
  }
  return importPortal(directory);
}
const mappings = Object.fromEntries(
  ['x_lot', 'x_part', 'x_site', 'contact'].map((name) => [
    name,
    { entitySet: `${name}s`, idColumn: `${name}id`, relationships: {} },
  ]),
);
const RELATIONSHIPS = {
  x_part_owner: {
    schemaName: 'x_part_owner',
    type: 'one-to-many',
    referencedEntity: 'contact',
    referencedAttribute: 'contactid',
    referencingEntity: 'x_part',
    referencingAttribute: 'x_owner',
  },
};
const compile = (portal, { source = 'exported', permissions = [] } = {}) =>
  buildPermissionModel(
    portal,
    { version: 1, mappings, tables: {}, permissions },
    { source, relationships: RELATIONSHIPS },
  );
const ruleOf = (model, n) => model.permissions.find((rule) => rule.id === id(n));

for (const [name, format] of Object.entries(FORMATS))
  test(`${name} export: a Global permission without a web role takes the one of its parent and keeps its rights`, async (t) => {
    const model = compile(await readExport(t, [LOT, PART], format));
    const part = ruleOf(model, 12);
    assert.deepEqual(
      [part.enabled !== false, part.scope, part.roleIds, part.roles, part.inheritedRoles, part.operations],
      [true, 'global', [READERS], ['Readers'], true, ['read', 'create', 'appendTo']],
    );
    assert.deepEqual(ruleOf(model, 11).operations, ['read'], 'the parent permission gets nothing from its child');
    assert.deepEqual(model.diagnostics, []);
    assert.equal(model.tree.find((row) => row.id === id(12)).parentId, id(11));
  });

test('the chain is followed to the first permission with a web role', async (t) => {
  const rules = [LOT, [13, 'x_site', 'global', { parent: 11 }], [12, 'x_part', 'global', { parent: 13 }]];
  const model = compile(await readExport(t, rules));
  assert.deepEqual(ruleOf(model, 12).roleIds, [READERS]);
  assert.deepEqual(model.diagnostics, []);
});

test('a Contact permission takes the web role of its parent and keeps its scope', async (t) => {
  const contact = [12, 'x_part', 'contact', { parent: 11, relationship: 'x_part_owner' }];
  const part = ruleOf(compile(await readExport(t, [LOT, contact])), 12);
  assert.deepEqual(
    [part.enabled !== false, part.scope, part.field, part.roleIds],
    [true, 'contact', 'x_owner', [READERS]],
  );
});

test('a web role of its own stays the only one', async (t) => {
  const own = [12, 'x_part', 'global', { parent: 11, roles: [EDITORS] }];
  const part = ruleOf(compile(await readExport(t, [LOT, own])), 12);
  assert.deepEqual([part.roleIds, part.inheritedRoles], [[EDITORS], undefined]);
});

test('without a web role in the chain the permission stays closed and the finding names the links', async (t) => {
  const reasonOf = async (rules) => {
    const model = compile(await readExport(t, rules));
    const part = ruleOf(model, 12);
    assert.deepEqual([part.enabled, part.disabledCode, part.roleIds], [false, 'PERMISSION_ROOT_ROLE_MISSING', []]);
    return model.diagnostics.find((finding) => finding.id === id(12)).message;
  };
  const rootless = [11, 'x_lot', 'global', {}];
  assert.match(await reasonOf([rootless, PART]), /and its parent permission 'Rule 11', has none either; Power Pages/);
  const between = [13, 'x_site', 'global', { parent: 11 }];
  assert.match(
    await reasonOf([rootless, between, [12, 'x_part', 'global', { parent: 13 }]]),
    /'Rule 13', below 'Rule 11', has none either/,
  );
  assert.match(await reasonOf([PART]), new RegExp(`'${id(11)}', is not in this portal export`));
  const inactive = [11, 'x_lot', 'global', { roles: [READERS], inactive: true }];
  assert.match(await reasonOf([inactive, PART]), /'Rule 11', is inactive or closed/);
  assert.match(
    await reasonOf([[12, 'x_part', 'global', {}]]),
    /^No web role is associated with this permission; Power Pages requires/,
  );
});

test('two permissions that name each other as parent stay closed', async (t) => {
  const model = compile(await readExport(t, [[11, 'x_lot', 'global', { parent: 12 }], PART]));
  for (const n of [11, 12]) assert.equal(ruleOf(model, n).enabled, false);
});

test('a local copy takes the web role too, on every start and again after its own one is removed', async (t) => {
  const portal = await readExport(t, [LOT, PART]);
  const webRoles = ROLES.map(([role, name]) => ({ id: role, name }));
  let permissions = importedPermissions(portal);
  assert.equal(permissions.find((rule) => rule.id === id(12)).enabled, false, 'closed until the web roles are known');
  const start = () => {
    ({ permissions } = compile(portal, { source: 'configured', permissions }));
    const part = permissions.find((rule) => rule.id === id(12));
    return [part.enabled !== false, part.roleIds, Boolean(part.inheritedRoles)];
  };
  const edit = (roles) => {
    const at = permissions.findIndex((rule) => rule.id === id(12));
    const value = { ...permissions[at], roles };
    applyRoleEdit(value, permissions[at], { roles }, webRoles);
    permissions[at] = value;
  };
  assert.deepEqual(start(), [true, [READERS], true]);
  assert.deepEqual(start(), [true, [READERS], true]);
  edit(['Editors']);
  assert.deepEqual(start(), [true, [EDITORS], false]);
  edit([]);
  assert.deepEqual(start(), [true, [READERS], true]);
});

// @test-kind security: a web role that a permission only had through its parent permission grants nothing once the link is gone
test('a saved copy loses the web role of its parent permission with the link, in every scope it then has', async (t) => {
  const contact = [13, 'x_part', 'contact', { parent: 11, relationship: 'x_part_owner' }];
  const child = [14, 'x_part', 'parent', { parent: 11, relationship: 'x_part_lot' }];
  const childWithOwn = [15, 'x_part', 'parent', { parent: 11, relationship: 'x_part_lot', roles: [EDITORS] }];
  const portal = await readExport(t, [LOT, PART, contact, child, childWithOwn]);
  const configured = (permissions) => compile(portal, { source: 'configured', permissions });
  const unlink = (rule) => ({ ...rule, parentPermissionId: null, ...(rule.scope === 'parent' && { scope: 'global' }) });
  const shown = ({ enabled, roleIds, roles, inheritedRoles, ownRoleIds, disabledCode }) => ({
    open: enabled !== false,
    roleIds,
    roles,
    inheritedRoles,
    ownRoleIds,
    disabledCode,
  });
  const linked = configured(importedPermissions(portal));
  for (const n of [12, 13]) assert.deepEqual(ruleOf(linked, n).roleIds, [READERS]);

  const saved = configured(linked.permissions.map((rule) => (rule.id === id(11) ? rule : unlink(rule))));
  const again = configured(saved.permissions);
  const fresh = configured(importedPermissions(portal).map((rule) => (rule.id === id(11) ? rule : unlink(rule))));
  const closed = { open: false, roleIds: [], roles: [], inheritedRoles: undefined, ownRoleIds: undefined };
  for (const model of [saved, again, fresh]) {
    for (const n of [12, 13, 14])
      assert.deepEqual(
        shown(ruleOf(model, n)),
        { ...closed, disabledCode: 'PERMISSION_ROOT_ROLE_MISSING' },
        `rule ${n}`,
      );
    assert.deepEqual([ruleOf(model, 15).roleIds, ruleOf(model, 15).roles], [[EDITORS], ['Editors']]);
    assert.equal(model.tree.find((row) => row.id === id(12)).parentId, null);
  }

  // The link decides again when it is back.
  const back = configured(
    again.permissions.map((rule) => (rule.id === id(12) ? { ...rule, parentPermissionId: id(11) } : rule)),
  );
  assert.deepEqual([ruleOf(back, 12).roleIds, ruleOf(back, 12).inheritedRoles], [[READERS], true]);
});

test('the page inspection names the parent permission that gives the web role', async (t) => {
  const site = await openUpstreamSite({ family: 'below-global' });
  t.after(() => site.close());
  const response = await fetch(`${site.app.url}/_sim/api/page-resources?path=/ctso-up-list-below/`, {
    headers: { cookie: site.cookie },
  });
  const { tables } = await response.json();
  const { read } = tables.find(({ logicalName }) => logicalName === 'ctso_upbpart').permissions.operations;
  assert.equal(
    read.reason,
    'Granted for all records by ctso up part (web roles of its parent permission ctso up root: ctso up persona).',
  );
  assert.equal(read.grants[0].rolesFrom.name, 'ctso up root');
});
