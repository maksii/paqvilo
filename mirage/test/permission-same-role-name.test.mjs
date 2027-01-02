// @test-kind contract: a table permission counts for a contact who holds its web role, by the ID of the role; a second web role of the same name changes nothing
import test from 'node:test';
import assert from 'node:assert/strict';
import { compilePermissionFetchXml, liquidJoinPermissions } from '../lib/permission-query.mjs';
import { ROLE, VISITOR, id, join, joinedViewSite } from './support/joined-view-site.mjs';

const MODELS = ['standard', 'enhanced'];
const SECOND_ROLE = id('97');
const SCOPES = { global: 756150000, contact: 756150001, self: 756150004 };
const ruleId = (number) => id(`a${number}`);
const exported = ([number, table, scope, role]) => ({
  [`portal/p${number}.tablepermission.yml`]: [
    `adx_entitypermissionid: ${ruleId(number)}`,
    `adx_entityname: Rule ${number}`,
    `adx_entitylogicalname: ${table}`,
    `adx_scope: ${SCOPES[scope]}`,
    'adx_read: true',
    `adx_entitypermission_webrole:\n- ${role}`,
    '',
  ].join('\n'),
});
// The second web role has Contact permissions without their relationship.
const PERMISSIONS = [
  [0, 'x_item', 'global', ROLE],
  [1, 'contact', 'self', ROLE],
  [2, 'x_ref', 'global', ROLE],
  [6, 'contact', 'contact', SECOND_ROLE],
  [7, 'x_case', 'contact', SECOND_ROLE],
];
const fetchOf = (table, name, body = '') =>
  `<fetch><entity name="${table}"><attribute name="${name}"/><order attribute="${name}"/>${body}</entity></fetch>`;
const page = (xml, name) =>
  `{% fetchxml q %}${xml}{% endfetchxml %}{% for r in q.results.entities %}{{ r.${name} }};{% endfor %}`;
const REF = { root: 'x_ref', columns: ['x_name', 'j.x_name'] };
const view = { ...REF, fetchXml: fetchOf('x_ref', 'x_name', `<attribute name="x_refid"/>${join('x_case')}`) };

/** What a contact sees who holds the first web role, and with `both` the second one, named `secondName`, too. */
async function seen(t, dataModel, secondName, both = false) {
  const site = await joinedViewSite(t, {
    dataModel,
    views: { joined: view },
    liquid: {
      contacts: page(fetchOf('contact', 'fullname'), 'fullname'),
      cases: page(fetchOf('x_case', 'x_name'), 'x_name'),
      joined: page(fetchOf('x_ref', 'x_name', join('x_case', 'inner')), 'x_name'),
      roles: `{% assign held = user.adx_webrole_contact | default: user.powerpagecomponent_mspp_webrole_contact %}{% for role in held %}{{ role.id }};{% endfor %}`,
    },
    files: Object.assign(
      {
        'portal/webrole.yml': `- adx_webroleid: ${ROLE}\n  adx_name: Member\n- adx_webroleid: ${SECOND_ROLE}\n  adx_name: ${secondName}`,
        'portal/sitesetting.yml': ['x_ref', 'contact', 'x_case']
          .flatMap((table) => [
            `- adx_name: Webapi/${table}/enabled\n  adx_value: 'true'`,
            `- adx_name: Webapi/${table}/fields\n  adx_value: '${table}id,x_name,fullname'`,
          ])
          .join('\n'),
      },
      ...PERMISSIONS.map(exported),
    ),
    edit(state) {
      state.permissions = [];
      state.simulator.permissionSource = 'exported';
      if (both) state.simulator.contactRoles.push({ contactId: VISITOR, roleId: SECOND_ROLE });
    },
  });
  // The web roles come from the memberships of the contact.
  const headers = { cookie: site.app.signIn(VISITOR).cookieHeader };
  const text = async (route) => (await (await fetch(site.app.url + route, { headers })).text()).trim();
  const api = async (route) => {
    const answer = await fetch(`${site.app.url}/_api/${route}`, { headers });
    const body = await answer.json();
    return `${answer.status} ${body.error?.code ?? body.value.map((row) => row.fullname ?? row.x_name).join(';')}`;
  };
  return {
    contacts: await text('/contacts/'),
    cases: await text('/cases/'),
    joined: await text('/joined/'),
    roles: await text('/roles/'),
    view: await text('/joined-view/'),
    apiContacts: await api('contacts?$select=fullname'),
    apiCases: await api('x_cases?$select=x_name'),
  };
}
const broken = (number) =>
  `Liquid error: Entity Permission Rule ${number} ${ruleId(number)} Contact Relationship Name field is null.`;

for (const dataModel of MODELS) {
  test(`${dataModel}: a web role that the contact does not hold changes nothing, also with the name of a held one`, async (t) => {
    const other = await seen(t, dataModel, 'Other');
    assert.equal(other.contacts, 'Ada;');
    assert.equal(other.apiContacts, '200 Ada');
    assert.equal(other.apiCases, '403 90040120');
    assert.equal(other.roles, `${ROLE};`);
    assert.doesNotMatch(Object.values(other).join(' '), /Liquid error/);
    assert.deepEqual(await seen(t, dataModel, 'Member'), other);
  });

  test(`${dataModel}: a held web role keeps the error of its broken permission, also with the name of another one`, async (t) => {
    const other = await seen(t, dataModel, 'Other', true);
    assert.ok(other.contacts.startsWith(broken(6)), other.contacts);
    assert.ok(other.cases.startsWith(broken(7)), other.cases);
    assert.equal(other.apiCases, '500 9004010A');
    assert.deepEqual(other.roles.split(';').toSorted(), ['', SECOND_ROLE, ROLE]);
    assert.deepEqual(await seen(t, dataModel, 'Member', true), other);
  });
}

test('the query compiler refuses a broken permission only for a contact who holds its web role', () => {
  const mappings = {
    contact: { entitySet: 'contacts', idColumn: 'contactid' },
    x_ref: { entitySet: 'x_refs', idColumn: 'x_refid' },
  };
  const grant = { entity: 'x_ref', scope: 'contact', roles: ['Member'], operations: ['read'] };
  const linked = { ...grant, id: 'linked', field: 'x_visitor', roleIds: [ROLE] };
  const compile = (roleIds, secondName) => {
    const unlinked = {
      ...grant,
      id: 'unlinked',
      enabled: false,
      disabledCode: 'PERMISSION_RELATIONSHIP_UNRESOLVED',
      roles: [secondName],
      roleIds: [SECOND_ROLE],
    };
    return compilePermissionFetchXml(fetchOf('x_ref', 'x_refid'), {
      permissions: [linked, unlinked],
      identity: { id: VISITOR, contactId: VISITOR, roles: ['Member'], roleIds, roleSource: 'memberships' },
      mappings,
      liquidTag: true,
    });
  };
  for (const secondName of ['Member', 'Other']) {
    assert.deepEqual(compile([ROLE], secondName).grantIds, ['linked'], secondName);
    assert.throws(() => compile([ROLE, SECOND_ROLE], secondName), { code: 'ScopeRelationshipMissing' }, secondName);
  }
});

test('a join below a switched-off permission opens by the web role of that permission, not by its name', () => {
  const grant = { entity: 'x_type', scope: 'global', roles: ['Editors'], operations: ['read'] };
  const above = { ...grant, id: 'above', enabled: false, roleIds: [ROLE] };
  const below = (roleIds) => ({
    ...grant,
    id: 'below',
    entity: 'x_case',
    scope: 'parent',
    parentPermissionId: 'above',
    roleIds,
  });
  const counted = (roleIds) => liquidJoinPermissions([above, below(roleIds)], {}).map((rule) => rule.id);
  assert.deepEqual(counted([ROLE]), []);
  assert.deepEqual(counted([SECOND_ROLE]), ['below']);
});
