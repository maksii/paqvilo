// @test-kind security: a local table permission that a person switched off grants nothing until a person switches it on
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { importedPermissions } from '../lib/bootstrap.mjs';
import { importPortal } from '../lib/importer.mjs';
import { buildPermissionModel } from '../lib/permissions.mjs';
import { applySolutionData } from '../lib/solution-data.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { readStateFile } from '../lib/state-storage.mjs';

const id = (tail) => `30000000-0000-4000-8000-0000000000${tail}`;
const [ME, ACCOUNT, MEMBER, ORDER] = [id('0c'), id('0a'), id('70'), id('61')];
const yaml = (values) =>
  Object.entries(values)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}\n`)
    .join('');
const permission = (tail, table, scope, extra = {}) => ({
  adx_entitypermissionid: id(tail),
  adx_entityname: table,
  adx_entitylogicalname: table,
  adx_scope: scope,
  adx_read: true,
  adx_entitypermission_webrole: [MEMBER],
  ...extra,
});
/** One permission of each scope. The lines have no web role of their own: they take the one of the orders. */
const SCOPES = {
  Global: { tail: '40', set: 'x_notes' },
  Contact: { tail: '41', set: 'x_tasks' },
  Account: { tail: '42', set: 'x_orders' },
  Parent: { tail: '43', set: 'x_lines' },
  Self: { tail: '44', set: 'contacts' },
};
const PERMISSIONS = [
  permission('40', 'x_note', 756150000),
  permission('41', 'x_task', 756150001, { adx_contactrelationship: 'x_contact_task' }),
  permission('42', 'x_order', 756150002, { adx_accountrelationship: 'x_account_order' }),
  permission('43', 'x_line', 756150003, {
    adx_parententitypermission: id('42'),
    adx_parentrelationship: 'x_order_line',
    adx_entitypermission_webrole: [],
  }),
  permission('44', 'contact', 756150004),
];
const oneToMany = (name, from, to, column) =>
  `<EntityRelationship Name="${name}"><EntityRelationshipType>OneToMany</EntityRelationshipType><ReferencingEntityName>${from}</ReferencingEntityName><ReferencedEntityName>${to}</ReferencedEntityName><ReferencingAttributeName>${column}</ReferencingAttributeName></EntityRelationship>`;
const RELATIONSHIPS = [
  oneToMany('x_contact_task', 'x_task', 'contact', 'x_contact'),
  oneToMany('x_account_order', 'x_order', 'account', 'x_account'),
  oneToMany('x_order_line', 'x_line', 'x_order', 'x_order'),
].join('');
const role = (active) =>
  `- adx_webroleid: ${MEMBER}\n  adx_name: Member\n  statecode: ${active ? 0 : 1}\n- adx_webroleid: ${id('71')}\n  adx_name: Other\n`;

const lookup = (target) => ({ dataverseType: 'lookup', targets: [target] });
const mapping = (name, fields = {}) => ({
  logicalName: name,
  entitySet: `${name}s`,
  idColumn: `${name}id`,
  nameColumn: 'x_name',
  fields: { x_name: { dataverseType: 'nvarchar' }, ...fields },
});
const ref = (tail, logical) => ({ id: id(tail), logical_name: logical });
const TABLES = {
  contact: [{ contactid: ME, x_name: 'me', parentcustomerid: { id: ACCOUNT, logical_name: 'account' } }],
  account: [{ accountid: ACCOUNT, x_name: 'mine' }],
  x_note: [{ x_noteid: id('60'), x_name: 'note' }],
  x_task: [{ x_taskid: id('62'), x_name: 'task', x_contact: ref('0c', 'contact') }],
  x_order: [{ x_orderid: ORDER, x_name: 'order', x_account: ref('0a', 'account') }],
  x_line: [{ x_lineid: id('63'), x_name: 'line', x_order: ref('61', 'x_order') }],
};

async function fixture(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-switched-off-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const write = async (name, content) => {
    const file = path.join(directory, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  };
  const relationships = (content) =>
    write('solution/Other/Relationships.xml', `<EntityRelationships>${content}</EntityRelationships>`);
  await write(
    'solution/Other/Solution.xml',
    '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  );
  await write(
    'solution/environmentvariabledefinitions/x_Flag/environmentvariabledefinition.xml',
    '<environmentvariabledefinition schemaname="x_Flag"><displayname default="Flag" /><type>100000000</type></environmentvariabledefinition>',
  );
  await relationships(RELATIONSHIPS);
  await write('portal/website.yml', yaml({ adx_websiteid: id('01'), adx_name: 'Contoso' }));
  await write('portal/webrole.yml', role(true));
  await write(
    'portal/sitesetting.yml',
    ['contact', 'x_note', 'x_task', 'x_order', 'x_line']
      .map(
        (table) =>
          `- adx_name: Webapi/${table}/enabled\n  adx_value: "true"\n- adx_name: Webapi/${table}/fields\n  adx_value: "${table}id,x_name"\n`,
      )
      .join(''),
  );
  for (const record of PERMISSIONS)
    await write(`portal/table-permissions/${record.adx_entityname}.tablepermission.yml`, yaml(record));
  const initial = {
    version: 1,
    settings: { permissionMode: 'enforce' },
    permissions: importedPermissions(await importPortal(path.join(directory, 'portal'))),
    simulator: {
      mode: 'local',
      pageMode: 'local',
      identity: { roles: [] },
      endpoints: [],
      contactRoles: [{ contactId: ME, roleId: MEMBER }],
    },
    mappings: {
      contact: mapping('contact', { parentcustomerid: lookup('account') }),
      account: mapping('account'),
      x_note: mapping('x_note'),
      x_task: mapping('x_task', { x_contact: lookup('contact') }),
      x_order: mapping('x_order', { x_account: lookup('account') }),
      x_line: mapping('x_line', { x_order: lookup('x_order') }),
    },
    tables: TABLES,
  };
  const start = async (simulator = {}, options = {}) => {
    const app = await createSimulator({
      sourceDir: path.join(directory, 'portal'),
      solutionRoots: [path.join(directory, 'solution')],
      port: 0,
      watch: false,
      stateFile: path.join(directory, 'state', 'state.json'),
      initial: { ...structuredClone(initial), simulator: { ...initial.simulator, ...simulator } },
      ...options,
    });
    ownedFixture(t).add(() => app.close());
    const admin = async (method, route, body) => {
      const response = await fetch(`${app.url}/_sim/api${route}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
        ...(body && { body: JSON.stringify(body) }),
      });
      const answer = await response.text();
      assert.equal(response.ok, true, `${method} ${route}: ${answer}`);
      return answer && JSON.parse(answer);
    };
    /** The scopes whose rows the visitor reads through the portal Web API. */
    const open = async () => {
      const { cookieHeader: cookie } = app.signIn(ME);
      const found = [];
      for (const [scope, { set }] of Object.entries(SCOPES)) {
        const response = await fetch(`${app.url}/_api/${set}?$select=x_name`, { headers: { cookie } });
        const { value, error } = await response.json();
        if (response.status === 200 && value.length === 1) found.push(scope);
        // A Parent permission below one that gives no Read lists no row, and the table itself is not refused.
        else if (scope === 'Parent' && response.status === 200) assert.deepEqual(value, [], scope);
        else assert.deepEqual([response.status, error?.code], [403, '90040120'], scope);
      }
      return found;
    };
    return { app, admin, open };
  };
  return { directory, start, relationships, roles: (active) => write('portal/webrole.yml', role(active)) };
}

const ALL = Object.keys(SCOPES);
const route = (scope) => `/permissions/${id(SCOPES[scope].tail)}`;
const PATHS = {
  'a change of a variable': ({ admin }) => admin('PUT', '/environment/variables/x_Flag', { value: 'yes' }),
  'a reload of the sources': ({ admin }) => admin('POST', '/reload'),
  'a preset': ({ admin }) => admin('POST', '/presets/strict-permissions/apply', {}),
  'an import of its own export': async ({ admin }) =>
    admin('POST', '/state/import', await admin('GET', '/state/export')),
};

for (const scope of ALL)
  test(`a ${scope} permission that is switched off stays off, and opens when it is switched on`, async (t) => {
    const { start } = await fixture(t);
    let runtime = await start();
    assert.deepEqual(await runtime.open(), ALL);
    // The lines have no other way than through the orders.
    const rest = ALL.filter((name) => name !== scope && !(scope === 'Account' && name === 'Parent'));
    await runtime.admin('PATCH', route(scope), { enabled: false });
    assert.deepEqual(await runtime.open(), rest, 'the change itself');
    for (const [name, run] of Object.entries(PATHS)) {
      await run(runtime);
      assert.deepEqual(await runtime.open(), rest, name);
    }
    for (const name of ['a restart', 'a second restart']) {
      await runtime.app.close();
      runtime = await start();
      assert.deepEqual(await runtime.open(), rest, name);
    }
    await runtime.admin('PATCH', route(scope), { enabled: true });
    assert.deepEqual(await runtime.open(), ALL, 'switched on again');
  });

// @test-kind contract: a permission that Mirage closed for a reason opens again when the reason is gone
test('a permission that Mirage closed opens again when the reason is gone', async (t) => {
  const { start, relationships, roles } = await fixture(t);
  let runtime = await start();
  const restart = async () => {
    await runtime.app.close();
    runtime = await start();
  };
  const reload = () => runtime.admin('POST', '/reload');
  for (const next of [reload, restart]) {
    await relationships('');
    await next();
    assert.deepEqual(await runtime.open(), ['Global', 'Self'], 'no relationship');
    await relationships(RELATIONSHIPS);
    await next();
    assert.deepEqual(await runtime.open(), ALL);
    await roles(false);
    await next();
    // A second save must not lose the web role that the permission had.
    await reload();
    assert.deepEqual(await runtime.open(), [], 'no active web role');
    await roles(true);
    await next();
    assert.deepEqual(await runtime.open(), ALL);
  }
});

test('a permission that a person switches off while Mirage keeps it closed stays off', async (t) => {
  const { start, relationships } = await fixture(t);
  const runtime = await start();
  await relationships('');
  await runtime.admin('POST', '/reload');
  await runtime.admin('PATCH', route('Contact'), { enabled: false });
  await relationships(RELATIONSHIPS);
  await runtime.admin('POST', '/reload');
  assert.deepEqual(await runtime.open(), ['Global', 'Account', 'Parent', 'Self']);
});

test('a closed permission that a person switches off with an own reason stays off', async (t) => {
  const reason = 'Not needed before the launch';
  // The API with the reason alone, and the editor that sends the whole definition with another reason.
  for (const definition of [() => ({}), (runtime) => importedCopy(runtime.app, 'Contact')]) {
    const { start, relationships } = await fixture(t);
    let runtime = await start();
    await relationships('');
    await runtime.admin('POST', '/reload');
    await runtime.admin('PATCH', route('Contact'), {
      ...definition(runtime),
      enabled: false,
      disabledReason: reason,
    });
    await relationships(RELATIONSHIPS);
    await runtime.admin('POST', '/reload');
    const rest = ['Global', 'Account', 'Parent', 'Self'];
    assert.deepEqual(await runtime.open(), rest);
    await runtime.app.close();
    runtime = await start();
    assert.deepEqual(await runtime.open(), rest, 'a restart');
    assert.equal(importedCopy(runtime.app, 'Contact').disabledReason, reason);
    await runtime.admin('PATCH', route('Contact'), { enabled: true });
    assert.deepEqual(await runtime.open(), ALL);
  }
});

// @test-kind contract: the editor of /_sim/ sends the whole definition of a permission, with the reason of Mirage
test('an edit of a closed permission is no decision to switch it off', async (t) => {
  const { start, relationships } = await fixture(t);
  const runtime = await start();
  await relationships('');
  await runtime.admin('POST', '/reload');
  const account = importedCopy(runtime.app, 'Account');
  assert.equal(account.enabled, false);
  await runtime.admin('PATCH', route('Account'), { ...account, name: 'Orders' });
  await relationships(RELATIONSHIPS);
  await runtime.admin('POST', '/reload');
  assert.deepEqual(await runtime.open(), ALL);
  assert.equal(importedCopy(runtime.app, 'Account').name, 'Orders');
});
const importedCopy = (app, scope) => app.store.state.permissions.find((rule) => rule.id === id(SCOPES[scope].tail));

test('a permission can be switched off after its relationship was missing once, also in an imported state', async (t) => {
  const { start, relationships } = await fixture(t);
  const runtime = await start();
  await relationships('');
  await runtime.admin('POST', '/reload');
  await relationships(RELATIONSHIPS);
  await runtime.admin('POST', '/reload');
  assert.deepEqual(await runtime.open(), ALL);
  const exported = await runtime.admin('GET', '/state/export');
  for (const rule of (exported.state ?? exported).permissions)
    if ([SCOPES.Contact.tail, SCOPES.Parent.tail].some((tail) => rule.id === id(tail))) rule.enabled = false;
  await runtime.admin('POST', '/state/import', exported);
  assert.deepEqual(await runtime.open(), ['Global', 'Account', 'Self']);
});

test('an edit that removes "enabled" switches a permission of each scope on again', async (t) => {
  const { start } = await fixture(t);
  const runtime = await start();
  for (const scope of ALL) {
    await runtime.admin('PATCH', route(scope), { enabled: false });
    assert.equal((await runtime.open()).includes(scope), false, scope);
    await runtime.admin('PATCH', route(scope), { $remove: ['enabled'] });
    assert.deepEqual(await runtime.open(), ALL, scope);
  }
});

test('an open permission of each scope can be switched off with a reason of the person', async (t) => {
  const { start } = await fixture(t);
  const runtime = await start();
  for (const scope of ALL) {
    await runtime.admin('PATCH', route(scope), { enabled: false, disabledReason: 'Not needed before the launch' });
    await runtime.admin('POST', '/reload');
    assert.equal((await runtime.open()).includes(scope), false, scope);
    assert.equal(importedCopy(runtime.app, scope).disabledReason, 'Not needed before the launch', scope);
    // The text of a person is no finding of Mirage.
    assert.equal(
      runtime.app.state().diagnostics.some(({ message }) => message === 'Not needed before the launch'),
      false,
      scope,
    );
    await runtime.admin('PATCH', route(scope), { enabled: true });
    assert.deepEqual(await runtime.open(), ALL, scope);
    assert.equal(importedCopy(runtime.app, scope).disabledReason, undefined, scope);
  }
});

// @test-kind contract: a permission keeps the links to its web roles while they are inactive
test('every web role that leaves and returns counts again', () => {
  const [first, second, third] = ['r1', 'r2', 'r3'];
  const top = { id: 'top', entity: 'x_order', scope: 'global', roleIds: [first, second, third] };
  const child = {
    id: 'child',
    entity: 'x_line',
    scope: 'parent',
    roleIds: [first, second],
    parentPermissionId: 'top',
    relationshipName: 'x_order_line',
    relationship: { entity: 'x_order', from: 'x_order', to: 'x_orderid' },
  };
  const compile = (state, active, childPermissionRoles) => {
    const roles = [first, second, third].map((name) => ({
      kind: 'webrole',
      id: name,
      name,
      statecode: active.includes(name) ? 0 : 1,
    }));
    const exported = [top, child].map(({ id: name, entity, scope, roleIds }) => ({
      kind: 'tablepermission',
      id: name,
      adx_entitylogicalname: entity,
      adx_scope: scope === 'parent' ? 756150003 : 756150000,
      adx_read: true,
      adx_entitypermission_webrole: roleIds,
    }));
    const records = [...roles, ...exported];
    state.settings = { childPermissionRoles };
    state.permissions = buildPermissionModel({ website: {}, records }, state, {}).permissions;
    return Object.fromEntries(state.permissions.map((rule) => [rule.id, rule.enabled === false ? [] : rule.roleIds]));
  };
  for (const mode of ['inherit', 'intersect']) {
    const base = { operations: ['read'], enabled: true, imported: true };
    const state = {
      tables: {},
      mappings: {},
      simulator: {},
      permissions: [
        { ...base, ...top },
        { ...base, ...child },
      ],
    };
    const all = {
      top: [first, second, third],
      child: mode === 'intersect' ? [first, second] : [first, second, third],
    };
    const sorted = (roles) => Object.fromEntries(Object.entries(roles).map(([name, ids]) => [name, [...ids].sort()]));
    assert.deepEqual(sorted(compile(state, [first, second, third], mode)), all, mode);
    assert.deepEqual(sorted(compile(state, [first], mode)), { top: [first], child: [first] }, mode);
    compile(state, [], mode);
    assert.deepEqual(sorted(compile(state, [second], mode)), { top: [second], child: [second] }, mode);
    assert.deepEqual(sorted(compile(state, [first, second, third], mode)), all, mode);
  }
});

// @test-kind security: a child permission never opens for a web role that neither the export nor a person gave it
test('with "intersect" a child permission whose web roles are all missing opens for no other role', () => {
  const [first, second, third, foreign] = ['r1', 'r2', 'r3', 'r4'];
  const relationships = {
    x_order_line: {
      type: 'one-to-many',
      schemaName: 'x_order_line',
      referencingEntity: 'x_line',
      referencedEntity: 'x_order',
      referencingAttribute: 'x_order',
      referencedAttribute: 'x_orderid',
      source: 'Relationships.xml',
    },
  };
  const base = { operations: ['read'], enabled: true, imported: true };
  const parent = { ...base, id: 'top', entity: 'x_order', scope: 'global', roleIds: [first, second, third] };
  const childOf = (roleIds) => ({
    ...base,
    id: 'child',
    entity: 'x_line',
    scope: 'parent',
    roleIds,
    parentPermissionId: 'top',
    relationshipName: 'x_order_line',
  });
  const portalWith = (active, inactive, childRoles) => ({
    website: {},
    records: [
      ...[...active, ...inactive].map((name) => ({
        kind: 'webrole',
        id: name,
        name,
        statecode: active.includes(name) ? 0 : 1,
      })),
      ...[parent, childOf(childRoles)].map((rule) => ({
        kind: 'tablepermission',
        id: rule.id,
        adx_entitylogicalname: rule.entity,
        adx_scope: rule.scope === 'parent' ? 756150003 : 756150000,
        adx_read: true,
        adx_entitypermission_webrole: rule.roleIds,
        ...(rule.scope === 'parent' && {
          adx_parententitypermission: 'top',
          adx_parentrelationship: 'x_order_line',
        }),
      })),
    ],
  });
  const all = [first, second, third];
  // What the child opens for, with the web roles that are active, inactive and gone from the export.
  const cases = [
    { name: 'inactive', exported: [first, second], active: [third], inactive: [first, second], open: [] },
    { name: 'deleted', exported: [first, second], active: [third], inactive: [], open: [] },
    { name: 'of another website', exported: [foreign], active: all, inactive: [], open: [] },
    { name: 'one is left', exported: [first, second], active: [first, third], inactive: [second], open: [first] },
    { name: 'none in the export', exported: [], active: all, inactive: [], open: all },
    { name: 'an empty value in the export', exported: '', active: all, inactive: [], open: all },
    // The person gave the child a role that its export does not name.
    { name: 'edited', exported: [first], edited: [second], active: [first, third], inactive: [second], open: [] },
  ];
  for (const source of ['configured', 'exported'])
    for (const { name, exported, edited, active, inactive, open } of cases) {
      if (edited && source === 'exported') continue;
      const state = {
        tables: {},
        mappings: {},
        settings: { childPermissionRoles: 'intersect' },
        simulator: { permissionSource: source },
        permissions: structuredClone([parent, childOf(edited ?? [exported].flat())]),
      };
      const compile = (activeRoles, inactiveRoles) => {
        const portal = portalWith(activeRoles, inactiveRoles, exported);
        state.permissions = buildPermissionModel(portal, state, { relationships }).permissions;
        const child = state.permissions.find((rule) => rule.id === 'child');
        return child.enabled === false ? [] : [...child.roleIds].sort();
      };
      // A second compilation must not forget the missing web roles.
      for (const run of [1, 2]) assert.deepEqual(compile(active, inactive), open, `${source}, ${name}, run ${run}`);
      const back = (edited ?? [exported].flat()).filter((role) => all.includes(role));
      const expected = back.length || open.length === 0 ? back : all;
      assert.deepEqual(compile(all, []), expected, `${source}, ${name}, all roles active`);
      state.settings.childPermissionRoles = 'inherit';
      assert.deepEqual(compile([third], [first, second]), [third], `${source}, ${name}, inherit`);
    }
});

// @test-kind contract: a new list of web roles from the administration replaces the earlier one
test('an edit of the web roles replaces the ones that are missing', async (t) => {
  const { start, roles } = await fixture(t);
  const runtime = await start();
  await roles(false);
  await runtime.admin('POST', '/reload');
  assert.deepEqual(importedCopy(runtime.app, 'Global').unresolvedRoleIds, [MEMBER]);
  await runtime.admin('PATCH', route('Global'), { roleIds: [id('71')] });
  await roles(true);
  await runtime.admin('POST', '/reload');
  assert.deepEqual(importedCopy(runtime.app, 'Global').roleIds, [id('71')]);
  assert.deepEqual(
    await runtime.open(),
    ALL.filter((scope) => scope !== 'Global'),
  );
});

test('the model and the Solution import keep a permission that a state holds as switched off', () => {
  const relationship = {
    type: 'one-to-many',
    schemaName: 'x_account_order',
    referencingEntity: 'x_order',
    referencedEntity: 'account',
    referencingAttribute: 'x_account',
    referencedAttribute: 'accountid',
    source: 'Relationships.xml',
  };
  const relationships = { x_account_order: relationship };
  const metadata = { mappings: {}, relationships, diagnostics: [], roots: [], schema: { tables: {} } };
  const base = { entity: 'x_order', operations: ['read'], roles: ['Member'] };
  const state = {
    mappings: {},
    tables: {},
    presets: {},
    simulator: {},
    permissions: [
      // As a state from an earlier release or a preset holds it, without the mark of the administration.
      {
        ...base,
        id: 'account',
        scope: 'account',
        relationshipName: 'x_account_order',
        imported: true,
        enabled: false,
        metadataSource: 'x',
        field: 'x_account',
      },
      { ...base, id: 'global', scope: 'global', imported: true, enabled: false },
      { ...base, id: 'local', scope: 'global', enabled: false, disabledReason: 'Not needed here' },
    ],
  };
  const applied = applySolutionData(state, metadata);
  const reasons = (permissions) => permissions.map((rule) => [rule.id, rule.enabled, rule.disabledReason]);
  const kept = [
    ['account', false, undefined],
    ['global', false, undefined],
    ['local', false, 'Not needed here'],
  ];
  assert.deepEqual(reasons(applied.permissions), kept);
  // The web role is missing here. That is another reason to close them, and must not replace the decision.
  const portal = { website: {}, records: [] };
  for (let run = 0; run < 2; run++) {
    applied.permissions = buildPermissionModel(portal, applied, { relationships }).permissions;
    assert.deepEqual(reasons(applied.permissions), kept);
  }
});

test('a local permission without a relationship for its scope stays closed, with those below it', () => {
  const portal = {
    website: {},
    records: [{ entity: 'adx_webrole', id: MEMBER, fields: { adx_name: 'Member' } }],
  };
  const base = { operations: ['read'], roles: ['Member'] };
  const step = { from: 'x_order', to: 'x_orderid', entity: 'x_order' };
  const state = {
    mappings: {},
    tables: {},
    simulator: {},
    permissions: ['contact', 'account'].flatMap((scope) => [
      {
        ...base,
        id: scope,
        entity: 'x_order',
        scope,
        enabled: false,
        disabledCode: 'PERMISSION_RELATIONSHIP_UNRESOLVED',
        disabledReason: 'The exported permission has no relationship name for its scope.',
      },
      {
        ...base,
        id: `below-${scope}`,
        entity: 'x_line',
        scope: 'parent',
        parentPermissionId: scope,
        relationship: step,
      },
    ]),
  };
  for (let run = 0; run < 2; run++) {
    state.permissions = buildPermissionModel(portal, state).permissions;
    assert.deepEqual(
      state.permissions.map((rule) => [rule.id, rule.enabled, rule.disabledCode]),
      ['contact', 'account'].flatMap((scope) => [
        [scope, false, 'PERMISSION_RELATIONSHIP_UNRESOLVED'],
        [`below-${scope}`, false, 'PERMISSION_PARENT_DISABLED'],
      ]),
    );
  }
});

test('several portals of one organization keep a permission switched off', async (t) => {
  const { directory, start } = await fixture(t);
  const second = path.join(directory, 'second');
  await fs.mkdir(second);
  await fs.writeFile(path.join(second, 'website.yml'), yaml({ adx_websiteid: id('02'), adx_name: 'Fabrikam' }));
  const open = () => start({ permissionSource: 'configured' }, { additionalPortals: [{ sourceDir: second, port: 0 }] });
  let runtime = await open();
  assert.deepEqual(await runtime.open(), ALL);
  for (const scope of ['Contact', 'Self']) await runtime.admin('PATCH', route(scope), { enabled: false });
  const rest = ['Global', 'Account', 'Parent'];
  assert.deepEqual(await runtime.open(), rest);
  await runtime.admin('POST', '/reload');
  assert.deepEqual(await runtime.open(), rest);
  await runtime.app.close();
  runtime = await open();
  assert.deepEqual(await runtime.open(), rest);
  for (const scope of ['Contact', 'Self']) await runtime.admin('PATCH', route(scope), { enabled: true });
  assert.deepEqual(await runtime.open(), ALL);
});

const choose = ({ admin }, permissionSource) => admin('PATCH', '/config', { permissionSource });
const LOCAL = { entity: 'x_note', scope: 'global', operations: ['read'], roles: ['Other'] };
const localRule = (app, name) => app.store.state.permissions.find((rule) => rule.id === name);
/** Switches one copy off, takes the operations of another away, deletes a third and adds a local rule. */
async function decide({ admin }) {
  await admin('PATCH', route('Global'), { enabled: false });
  await admin('PATCH', route('Account'), { operations: [] });
  await admin('DELETE', route('Self'));
  await admin('POST', '/permissions', { id: 'my-local-rule', ...LOCAL });
}
// The Account permission above the Parent one loses its rights, so the Parent one shows nothing either.
const DECIDED = ['Contact'];
function assertDecisions(app, label) {
  assert.equal(importedCopy(app, 'Global').enabled, false, label);
  assert.deepEqual(importedCopy(app, 'Account').operations, [], label);
  assert.equal(importedCopy(app, 'Self'), undefined, label);
  assert.deepEqual(localRule(app, 'my-local-rule')?.operations, ['read'], label);
}

test('every decision about the local permissions stays while another grant source counts', async (t) => {
  const { start } = await fixture(t);
  let runtime = await start();
  const steps = {
    'the change itself': () => {},
    'a reload': () => runtime.admin('POST', '/reload'),
    'a restart': async () => {
      await runtime.app.close();
      runtime = await start();
    },
    'an import of its own export': () => PATHS['an import of its own export'](runtime),
    'a preset without permissions': () => PATHS['a preset'](runtime),
  };
  await decide(runtime);
  assert.deepEqual(await runtime.open(), DECIDED);
  for (const source of ['exported', 'configured', 'combined', 'exported', 'combined', 'configured']) {
    await choose(runtime, source);
    for (const [name, step] of Object.entries(steps)) {
      await step();
      const label = `${source}, ${name}`;
      assert.deepEqual(await runtime.open(), source === 'configured' ? DECIDED : ALL, label);
      assert.equal(Boolean(localRule(runtime.app, 'my-local-rule')), source !== 'exported', label);
      if (source === 'configured') assertDecisions(runtime.app, label);
    }
  }
  // Nothing is left beside the permissions that count.
  assert.equal(runtime.app.store.state.configuredPermissions, undefined);
  await runtime.admin('PATCH', route('Global'), { enabled: true });
  assert.deepEqual(await runtime.open(), ['Global', ...DECIDED]);
});

test('an edit made while another grant source counts stays when the source changes', async (t) => {
  const { start } = await fixture(t);
  const runtime = await start();
  await decide(runtime);
  await runtime.admin('POST', '/permissions', { id: 'second', ...LOCAL });
  await choose(runtime, 'combined');
  await runtime.admin('PATCH', '/permissions/my-local-rule', { enabled: false, disabledReason: 'Not now' });
  await runtime.admin('DELETE', '/permissions/second');
  await runtime.admin('POST', '/permissions', { id: 'third', ...LOCAL });
  for (const source of ['exported', 'combined', 'configured']) {
    await choose(runtime, source);
    // The copies of the export are read-only here, and with `exported` every permission is.
    const refused = await fetch(`${runtime.app.url}/_sim/api${route('Global')}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': runtime.app.csrf },
      body: JSON.stringify({ name: 'x_note' }),
    });
    assert.equal(refused.status, source === 'configured' ? 200 : 409, source);
    if (source === 'exported') continue;
    const { enabled, disabledReason } = localRule(runtime.app, 'my-local-rule');
    assert.deepEqual([enabled, disabledReason], [false, 'Not now'], source);
    assert.equal(localRule(runtime.app, 'second'), undefined, source);
    assert.equal(localRule(runtime.app, 'third').enabled ?? true, true, source);
  }
  assert.deepEqual(await runtime.open(), DECIDED);
});

test('a permission that Mirage closed opens again after another grant source, one switched off does not', async (t) => {
  const { start, relationships, roles } = await fixture(t);
  const runtime = await start();
  await relationships('');
  await runtime.admin('POST', '/reload');
  await runtime.admin('PATCH', route('Contact'), { enabled: false });
  await choose(runtime, 'exported');
  assert.deepEqual(await runtime.open(), ['Global', 'Self']);
  await roles(false);
  await runtime.admin('POST', '/reload');
  assert.deepEqual(await runtime.open(), []);
  await relationships(RELATIONSHIPS);
  await roles(true);
  await runtime.admin('POST', '/reload');
  assert.deepEqual(await runtime.open(), ALL);
  await choose(runtime, 'configured');
  assert.deepEqual(await runtime.open(), ['Global', 'Account', 'Parent', 'Self']);
});

// @test-kind contract: a preset with permissions and a reset replace the local permissions, whichever grant source counts
test('a preset with permissions and a reset replace the decisions behind another grant source', async (t) => {
  const { start } = await fixture(t);
  const runtime = await start();
  const permissions = structuredClone(runtime.app.store.state.permissions);
  await decide(runtime);
  const decided = structuredClone(runtime.app.store.state.permissions);
  await choose(runtime, 'exported');
  await runtime.admin('POST', '/presets', { id: 'all-open', name: 'All open', permissions });
  await runtime.admin('POST', '/presets/all-open/apply', {});
  await choose(runtime, 'configured');
  assert.deepEqual(await runtime.open(), ALL);
  // The rules of a preset that also chooses the source are kept behind it.
  await runtime.admin('POST', '/presets', {
    id: 'decided',
    name: 'Decided',
    permissions: decided,
    permissionSource: 'exported',
  });
  await runtime.admin('POST', '/presets/decided/apply', {});
  assert.deepEqual(await runtime.open(), ALL);
  await choose(runtime, 'configured');
  assert.deepEqual(await runtime.open(), DECIDED);
  await choose(runtime, 'exported');
  await runtime.admin('POST', '/reset', {});
  await choose(runtime, 'configured');
  assert.deepEqual(await runtime.open(), ALL);
});

// @test-kind compatibility: earlier releases stored only the compiled permissions with the source `exported`
test('a state of an earlier release without the kept rules opens as before', async (t) => {
  const { directory, start } = await fixture(t);
  let runtime = await start({ permissionSource: 'exported' });
  await runtime.app.close();
  const file = path.join(directory, 'state', 'state.json');
  const { configuredPermissions, ...earlier } = await readStateFile(file);
  assert.equal(configuredPermissions.length, PERMISSIONS.length);
  await fs.writeFile(file, JSON.stringify(earlier));
  runtime = await start();
  assert.deepEqual(await runtime.open(), ALL);
  await choose(runtime, 'configured');
  assert.deepEqual(await runtime.open(), ALL);
  await runtime.admin('PATCH', route('Global'), { enabled: false });
  assert.deepEqual(
    await runtime.open(),
    ALL.filter((scope) => scope !== 'Global'),
  );
});

test('an import with a malformed kept rule is refused', async (t) => {
  const { start } = await fixture(t);
  const runtime = await start({ permissionSource: 'exported' });
  const exported = await runtime.admin('GET', '/state/export');
  for (const configuredPermissions of [{}, [null], [{ id: 'x' }], [{ ...LOCAL, operations: ['everything'] }]]) {
    const response = await fetch(`${runtime.app.url}/_sim/api/state/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': runtime.app.csrf },
      body: JSON.stringify({ ...exported, configuredPermissions }),
    });
    assert.equal(response.status, 400, `${JSON.stringify(configuredPermissions)}: ${await response.text()}`);
  }
  assert.deepEqual(await runtime.open(), ALL);
});

test('several portals keep every decision, also when the second one changes the grant source', async (t) => {
  const { directory, start } = await fixture(t);
  const second = path.join(directory, 'second');
  await fs.mkdir(second);
  await fs.writeFile(path.join(second, 'website.yml'), yaml({ adx_websiteid: id('02'), adx_name: 'Fabrikam' }));
  const open = () => start({ permissionSource: 'configured' }, { additionalPortals: [{ sourceDir: second, port: 0 }] });
  let runtime = await open();
  await decide(runtime);
  for (const site of ['first', 'second'])
    for (const source of ['exported', 'combined', 'configured']) {
      const app = site === 'first' ? runtime.app : runtime.app.additionalPortals[0];
      const response = await fetch(`${app.url}/_sim/api/config`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
        body: JSON.stringify({ permissionSource: source }),
      });
      assert.equal(response.status, 200, await response.text());
      const expected = source === 'configured' ? DECIDED : ALL;
      assert.deepEqual(await runtime.open(), expected, `${site}, ${source}`);
      await runtime.admin('POST', '/reload');
      assert.deepEqual(await runtime.open(), expected, `${site}, ${source}, reload`);
      await runtime.app.close();
      runtime = await open();
      assert.deepEqual(await runtime.open(), expected, `${site}, ${source}, restart`);
      if (source === 'configured') assertDecisions(runtime.app, site);
    }
  // The names are web roles of the website whose export has the permission, whichever site gets the edit.
  const { url, csrf } = runtime.app.additionalPortals[0];
  const response = await fetch(`${url}/_sim/api${route('Contact')}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-sim-csrf': csrf },
    body: JSON.stringify({ roles: ['Other'] }),
  });
  assert.equal(response.status, 200, await response.text());
  assert.deepEqual(importedCopy(runtime.app, 'Contact').roleIds, [id('71')]);
  assert.deepEqual(await runtime.open(), []);
});

test('an edit of the web roles by name applies to the copy of an exported permission', async (t) => {
  const { start, roles } = await fixture(t);
  let runtime = await start();
  const rest = ALL.filter((scope) => scope !== 'Global');
  const other = id('71');
  const rolesOf = () => {
    const copy = importedCopy(runtime.app, 'Global');
    return [copy.roles, copy.roleIds];
  };
  const edit = (body) => runtime.admin('PATCH', route('Global'), body);
  await edit({ roles: ['Other'] });
  assert.deepEqual(rolesOf(), [['Other'], [other]]);
  assert.deepEqual(await runtime.open(), rest);
  await runtime.admin('POST', '/reload');
  assert.deepEqual(await runtime.open(), rest, 'a reload');
  await runtime.app.close();
  runtime = await start();
  assert.deepEqual(await runtime.open(), rest, 'a restart');
  // The editor sends the whole definition: the list that changed counts.
  await edit({ ...importedCopy(runtime.app, 'Global'), roles: ['Member', 'Other'] });
  assert.deepEqual(rolesOf(), [
    ['Member', 'Other'],
    [MEMBER, other],
  ]);
  assert.deepEqual(await runtime.open(), ALL);
  await edit({ ...importedCopy(runtime.app, 'Global'), roleIds: [other] });
  assert.deepEqual(rolesOf(), [['Other'], [other]]);
  await edit({ roles: [MEMBER] });
  assert.deepEqual(rolesOf(), [['Member'], [MEMBER]], 'an ID in the place of a name');
  await edit({ roles: ['Other'], roleIds: [other] });
  assert.deepEqual(rolesOf(), [['Other'], [other]], 'both alike');
  await edit({ roles: ['Member'] });
  // A role that the person took away while it was inactive does not come back.
  await roles(false);
  await runtime.admin('POST', '/reload');
  await edit({ ...importedCopy(runtime.app, 'Global'), roles: ['Other'] });
  await roles(true);
  await runtime.admin('POST', '/reload');
  assert.deepEqual(rolesOf(), [['Other'], [other]], 'an inactive role');
  await edit({ roles: ['Member'] });
  assert.deepEqual(await runtime.open(), ALL);
  for (const body of [{ roles: [] }, { $remove: ['roles'] }, { $remove: ['roles', 'roleIds'] }]) {
    await edit({ roles: ['Member'] });
    await edit(body);
    assert.deepEqual(await runtime.open(), rest, JSON.stringify(body));
  }
  await edit({ roles: ['Member'] });
  await edit({ $remove: ['roleIds'] });
  assert.deepEqual(rolesOf(), [['Member'], [MEMBER]], 'the names stay');
});

test('an edit of the web roles that cannot apply is refused and changes nothing', async (t) => {
  const { start } = await fixture(t);
  const runtime = await start();
  const send = async (method, path, body) => {
    const response = await fetch(`${runtime.app.url}/_sim/api${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-sim-csrf': runtime.app.csrf },
      body: JSON.stringify(body),
    });
    return [response.status, (await response.json()).error];
  };
  const other = id('71');
  const refused = [
    [{ roles: ['Nobody'] }, /no active web role "Nobody".*Member, Other/],
    [{ roles: ['Other', 'other'] }, /no active web role "other"/],
    [{ roles: 'Other' }, /roles must be a list/],
    [{ roles: [null] }, /roles must be a list/],
    [{ roleIds: other }, /roleIds must be a list/],
    [{ roles: ['Other'], roleIds: [] }, /name different web roles/],
  ];
  const before = structuredClone(importedCopy(runtime.app, 'Global'));
  for (const [body, message] of refused) {
    const [status, error] = await send('PATCH', route('Global'), body);
    assert.equal(status, 400, JSON.stringify(body));
    assert.match(error.message, message);
    assert.equal(error.parameter, Object.keys(body).find((name) => message.source.includes(name + ' must')) ?? 'roles');
  }
  assert.deepEqual(importedCopy(runtime.app, 'Global'), before);
  // A copy that was deleted can be created again, with names or IDs.
  await runtime.admin('DELETE', route('Global'));
  const { roles, roleIds, ...copy } = before;
  assert.equal((await send('POST', '/permissions', { ...copy, roles: ['Nobody'] }))[0], 400);
  assert.equal((await send('POST', '/permissions', { ...copy, roles, roleIds: [other] }))[0], 400);
  assert.equal(importedCopy(runtime.app, 'Global'), undefined);
  for (const list of [{ roles: ['Other'] }, { roleIds: [other] }]) {
    assert.equal((await send('POST', '/permissions', { ...copy, ...list }))[0], 201);
    assert.deepEqual(importedCopy(runtime.app, 'Global').roles, ['Other']);
    assert.deepEqual(importedCopy(runtime.app, 'Global').roleIds, [other]);
    await runtime.admin('DELETE', route('Global'));
  }
  // A local rule without IDs can name any web role, one with IDs is kept in step.
  await runtime.admin('POST', '/permissions', { id: 'names', ...LOCAL, roles: ['Nobody'] });
  await runtime.admin('PATCH', '/permissions/names', { roles: ['Somebody'] });
  assert.deepEqual(localRule(runtime.app, 'names').roles, ['Somebody']);
  await runtime.admin('POST', '/permissions', { id: 'ids', ...LOCAL, roles: ['Member'], roleIds: [MEMBER] });
  assert.deepEqual(await runtime.open(), ALL);
  assert.equal((await send('PATCH', '/permissions/ids', { roles: [] }))[0], 400);
  await runtime.admin('PATCH', '/permissions/ids', { roles: ['Other'] });
  assert.deepEqual(localRule(runtime.app, 'ids').roleIds, [other]);
  assert.deepEqual(
    await runtime.open(),
    ALL.filter((scope) => scope !== 'Global'),
  );
});

test('a local rule keeps its two lists of web roles in step', async (t) => {
  const { start } = await fixture(t);
  const runtime = await start();
  await runtime.admin('DELETE', route('Global'));
  const other = id('71');
  const send = async (method, path, body) => {
    const response = await fetch(`${runtime.app.url}/_sim/api${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-sim-csrf': runtime.app.csrf },
      body: JSON.stringify(body),
    });
    const { error } = await response.json();
    return [response.status, error?.parameter];
  };
  const lists = () => {
    const { roles, roleIds } = localRule(runtime.app, 'rule');
    return [roles, roleIds];
  };
  const { roles: _, ...rule } = { id: 'rule', ...LOCAL };
  // Lists that differ: which one counts would depend on how the visitor got the web roles.
  for (const [body, parameter] of [
    [{ roles: ['Other'], roleIds: [MEMBER] }, 'roles'],
    [{ roles: ['Nobody'], roleIds: [MEMBER] }, 'roles'],
    [{ roleIds: [id('79')] }, 'roleIds'],
    [{ roles: ['Member'], roleIds: [id('79')] }, 'roleIds'],
  ])
    assert.deepEqual(await send('POST', '/permissions', { ...rule, ...body }), [400, parameter], JSON.stringify(body));
  assert.equal(localRule(runtime.app, 'rule'), undefined);
  // A rule that has only IDs would be open to every visitor whose web roles are chosen by name.
  await runtime.admin('POST', '/permissions', { ...rule, roleIds: [other] });
  assert.deepEqual(lists(), [['Other'], [other]]);
  const patch = (body) => runtime.admin('PATCH', '/permissions/rule', body);
  await patch({ roleIds: [MEMBER] });
  assert.deepEqual(lists(), [['Member'], [MEMBER]], 'an edit of the IDs');
  assert.deepEqual(await runtime.open(), ALL);
  await patch({ ...localRule(runtime.app, 'rule'), roles: ['Other'] });
  assert.deepEqual(lists(), [['Other'], [other]], 'a whole definition with other names');
  await patch({ ...localRule(runtime.app, 'rule'), roleIds: [MEMBER, other] });
  assert.deepEqual(
    lists(),
    [
      ['Member', 'Other'],
      [MEMBER, other],
    ],
    'a whole definition with other IDs',
  );
  const before = lists();
  for (const [body, parameter] of [
    [{ roleIds: [] }, 'roleIds'],
    [{ roles: [] }, 'roles'],
    [{ $remove: ['roles'] }, 'roles'],
    [{ roles: ['Other'], roleIds: [MEMBER] }, 'roles'],
    [{ roleIds: [id('79')] }, 'roleIds'],
  ]) {
    assert.deepEqual(await send('PATCH', '/permissions/rule', body), [400, parameter], JSON.stringify(body));
    assert.deepEqual(lists(), before);
  }
  await patch({ $remove: ['roleIds'] });
  assert.deepEqual(lists(), before, 'the names stay');
  // Two empty lists say it: the rule is open to every visitor.
  await patch({ roles: [], roleIds: [] });
  assert.deepEqual(lists(), [[], []]);
});
