// @test-kind security: corrections that give or take a role, a connection or the type of a plug-in step need changesAccess, change only the named member, and are taken back by a run without them (mirage/docs/corrections.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { createStandaloneRuntime } from '../lib/standalone-runtime.mjs';
import { resolveCorrections } from '../lib/corrections-settings.mjs';
import { correctionsSite, entry, ID, LAYOUTS, siteRecords } from './support/corrections-site.mjs';
import { correctedSolution } from './support/corrections-solution.mjs';

const guid = (digits) => `${digits}-3333-4333-8333-333333333333`;
const ROLE = { readers: guid('00000001'), editors: guid('00000002'), guests: guid('00000003') };
const CONTACT = guid('00000009');
const APP = guid('0000000a');
const role = (id, name) => ({ kind: 'webrole', id, name, fields: {}, texts: {} });
const roleRecords = [role(ROLE.readers, 'Readers'), role(ROLE.editors, 'Order Editors'), role(ROLE.guests, 'Guests')];

/** The site's records with these roles on its table permission; null leaves the field out. */
const recordsWith = (roles) => [
  ...siteRecords().map((record) => {
    if (record.id !== ID.permission) return record;
    const { entitypermission_webrole: _roles, ...fields } = record.fields;
    return { ...record, fields: { ...fields, ...(roles ? { entitypermission_webrole: roles } : {}) } };
  }),
  ...roleRecords,
];
const orders = (given) =>
  entry({
    id: 'orders',
    changesAccess: true,
    target: { tablepermission: 'Orders' },
    field: 'entitypermission_webrole',
    ...given,
  });
const rolesOf = (portal) => {
  const record = portal.records.find((item) => item.id === ID.permission);
  return record.entitypermission_webrole ?? record.adx_entitypermission_webrole;
};

for (const layout of Object.keys(LAYOUTS))
  test(`one role of several is removed and one is added, the others stay (${layout})`, async (t) => {
    const site = await correctionsSite(t, { layout, records: recordsWith([ROLE.readers, ROLE.editors]) });
    const removed = await site.load([orders({ exclude: ['Order Editors'] })]);
    assert.equal(removed.row('orders').status, 'applied');
    assert.deepEqual(rolesOf(removed.portal), [ROLE.readers]);
    assert.deepEqual(removed.row('orders').detail, { present: 'Readers, Order Editors', wanted: 'Readers' });
    const added = await site.load([orders({ include: [ROLE.guests] })]);
    assert.deepEqual(rolesOf(added.portal), [ROLE.readers, ROLE.editors, ROLE.guests]);
    assert.equal((await site.load([orders({ exclude: ['Guests'] })])).row('orders').status, 'not-needed');
    assert.equal((await site.load([orders({ include: ['Nobody'] })])).row('orders').status, 'source-changed');
    const both = await site.load([orders({ exclude: ['Readers'] }), orders({ id: 'more', include: ['Guests'] })]);
    assert.deepEqual(rolesOf(both.portal), [ROLE.editors, ROLE.guests]);
  });

test('a role is added to a record that links none, as a list', async (t) => {
  const site = await correctionsSite(t, { records: recordsWith(null) });
  const { portal } = await site.load([orders({ include: ['Order Editors'] })]);
  assert.deepEqual(rolesOf(portal), [ROLE.editors]);
});

test('a text change never turns a list of roles into text', async (t) => {
  const site = await correctionsSite(t, { records: recordsWith([ROLE.readers, ROLE.editors]) });
  const { portal, row } = await site.load([orders({ replace: [{ find: ROLE.editors, with: '' }] })]);
  assert.equal(row('orders').status, 'source-changed');
  assert.match(row('orders').message, /holds a list, not a text\. Use include or exclude/);
  assert.deepEqual(rolesOf(portal), [ROLE.readers, ROLE.editors]);
});

test('every kind that decides about access is refused without changesAccess', async (t) => {
  const { load } = await correctionsSite(t);
  const flow = { flow: 'Notify buyer' };
  const refused = [
    { target: { tablepermission: 'Orders' }, field: 'entitypermission_webrole', exclude: ['Readers'] },
    { target: { tablepermission: 'Orders' }, field: 'entitypermission_webrole', include: ['Readers'] },
    { target: { contact: 'Pat Example' }, include: ['Readers'] },
    { target: { applicationUser: APP }, exclude: ['System Administrator'] },
    { target: { connectionReference: 'x_Mail' }, expect: null, set: 'local' },
    { target: { pluginStep: 'Check orders' }, expect: null, set: 'Contoso.Rules.Check' },
    {
      target: flow,
      field: '/properties/connectionReferences/shared_mail/connection/connectionReferenceLogicalName',
      expect: 'x_Old',
      set: 'x_New',
    },
    { target: flow, field: '/properties', expect: null, set: { json: {} } },
    { target: flow, field: '/properties/x', expect: null, set: { json: { runtimeSource: 'invoker' } } },
  ];
  for (const given of refused)
    await assert.rejects(load([entry(given)]), /State changesAccess: true/, JSON.stringify(given));
});

test('a declared variable that an access setting reads is refused without changesAccess', async (t) => {
  const setting = role(guid('0000000c'), 'Webapi/x_order/enabled');
  const bound = { ...setting, kind: 'sitesetting', fields: { source: 1, envvar_schema: 'x_Open' } };
  const { load } = await correctionsSite(t, { records: [...siteRecords(), bound] });
  const open = { id: 'open', target: { environmentVariable: 'x_Open' }, create: { type: 'boolean', value: true } };
  await assert.rejects(load([entry(open)]), /the setting Webapi\/x_order\/enabled takes its value from this variable/);
  await assert.doesNotReject(load([entry({ ...open, changesAccess: true })]));
  await assert.doesNotReject(load([entry(open)], { apply: 'none' }));
});

async function portalRuntime(t, entries) {
  const site = await correctionsSite(t, { records: recordsWith([ROLE.readers]) });
  await site.writeCorrections(entries);
  const start = async (apply, given = {}) => {
    const app = await createSimulator({
      sourceDir: site.sourceDir,
      projectRoot: site.root,
      stateFile: path.join(site.root, 'state/state.json'),
      corrections: { ...resolveCorrections('corrections/site.yml', site.root), ...(apply ? { apply } : {}) },
      port: 0,
      watch: false,
      ...given,
    });
    site.onCleanup(() => app.close());
    return app;
  };
  return { ...site, start };
}
const heldRoles = (app) =>
  (app.store.state.simulator.contactRoles ?? [])
    .filter((row) => row.contactId === CONTACT)
    .map((row) => row.roleId)
    .toSorted();
const initial = {
  tables: { contact: [{ contactid: CONTACT, fullname: 'Pat Example', emailaddress1: 'pat@example.com' }] },
  simulator: { contactRoles: [{ contactId: CONTACT, roleId: ROLE.readers }] },
};
const statuses = (app) =>
  Object.fromEntries(app.state({ summary: true }).status.corrections.entries.map(({ id, status }) => [id, status]));

test('a contact gets and loses single roles, and a run without the corrections takes it back', async (t) => {
  const pat = (given) => entry({ changesAccess: true, target: { contact: 'pat@example.com' }, ...given });
  const { start } = await portalRuntime(t, [
    pat({ id: 'add', include: ['Order Editors'] }),
    pat({ id: 'take', exclude: ['Readers'] }),
    pat({ id: 'nobody', target: { contact: 'Nobody' }, include: ['Readers'] }),
  ]);
  const first = await start(undefined, { initial });
  assert.deepEqual(heldRoles(first), [ROLE.editors]);
  assert.deepEqual(statuses(first), { add: 'applied', take: 'applied', nobody: 'target-missing' });
  await first.close();
  const second = await start();
  assert.deepEqual(heldRoles(second), [ROLE.editors], 'a further start applies them once');
  assert.deepEqual(statuses(second), { add: 'applied', take: 'applied', nobody: 'target-missing' });
  await second.close();
  const without = await start('none');
  assert.deepEqual(heldRoles(without), [ROLE.readers]);
});

test('the local roles of an application follow the correction, live and without it', async (t) => {
  const site = await correctedSolution(t);
  const dataverse = {
    enabled: true,
    port: 0,
    applications: [{ appId: APP, displayName: 'Order functions', roles: ['System Administrator'] }],
  };
  const least = entry({
    id: 'least',
    changesAccess: true,
    target: { applicationUser: 'Order functions' },
    expect: ['System Administrator'],
    set: ['Basic User'],
  });
  await site.writeCorrections([least]);
  const start = async (apply) => {
    const app = await createStandaloneRuntime({
      runtime: { kind: 'dataverse-api' },
      projectRoot: site.root,
      stateFile: path.join(site.root, 'state/organization.json'),
      solutionRoots: site.roots,
      corrections: { ...resolveCorrections('corrections/site.yml', site.root), ...(apply ? { apply } : {}) },
      dataverse,
      port: 0,
      watch: false,
    });
    site.onCleanup(() => app.close());
    return app;
  };
  const roles = (app) => {
    const { tables } = app.store.state;
    const user = tables.systemuser.find((row) => row.applicationid === APP);
    return tables.systemuserroles
      .filter((row) => row.systemuserid.id === user.systemuserid)
      .map((row) => tables.role.find((item) => item.roleid === row.roleid.id).name);
  };
  const first = await start();
  assert.deepEqual(roles(first), ['Basic User']);
  await site.writeCorrections([{ ...least, set: ['Nobody'] }]);
  await first.reload();
  assert.deepEqual(roles(first), ['System Administrator'], 'an unknown role changes nothing');
  await site.writeCorrections([least]);
  await first.reload();
  assert.deepEqual(roles(first), ['Basic User']);
  await first.close();
  assert.deepEqual(roles(await start('none')), ['System Administrator']);
});
