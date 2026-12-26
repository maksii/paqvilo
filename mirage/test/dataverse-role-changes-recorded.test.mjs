// @test-kind observation: giving and taking roles, and changing their privileges, as a caller with fewer privileges than the role (recorded 2026-12-23, two runs); invented rows, not replay cases
// Tables, people and roles are invented; loopback only.
import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CRM, startOrderPeople } from './support/order-access.mjs';

const parent = {
  logicalName: 'x_parent',
  entitySet: 'x_parents',
  idColumn: 'x_parentid',
  nameColumn: 'x_name',
  ownership: 'UserOwned',
  dataverseMetadata: { schemaName: 'x_parent' },
  fields: { x_name: { dataverseType: 'nvarchar' }, ownerid: { dataverseType: 'owner' } },
};
const RIGHTS = ['Read', 'Write', 'Append', 'AppendTo'].flatMap((right) =>
  ['Role', 'Team', 'User'].map((table) => `prv${right}${table}`),
);
const ROLE_START =
  'Assigning or Removing a role of User/Team requires the calling user to have all the privilege(s) of a role being ' +
  'assigned/removed. Refer to the following link for more details: https://go.microsoft.com/fwlink/?linkid=2248640. ';
const PRIVILEGE_START =
  'Add/Update/Removal of privilege(s) on a Role requires calling user to have the privilege(s) being modified. ';

describe('a caller with Global rights on roles, teams and users and Local Read on the orders', () => {
  let org, team, caller, solutions, assigner;
  const roles = {};
  const missing = {};
  const link = (set, id) => ({ '@odata.id': `${org.api.origin}/api/data/v9.2/${set}(${id})` });
  const as = (method, route, value) => org.call('limited', method, route, value);
  const privilege = (name) =>
    org.store.state.tables.privilege.find((row) => row.name.toLowerCase() === name.toLowerCase());
  const text = (start, action, { name, id, depth }) =>
    `${start}Calling user (systemuserid=${org.uid.limited}, UserBU=${org.root}) attempted action='${action}' doesn't have 1 ` +
    'privilege(s). Please add missing privilege(s) to user either by assigning a role with those privileges or by adding ' +
    'user to a team with the privileges for the action to succeed. First 1 missed role privilege(s) in format ' +
    `PrivilegeName(PrivilegeId)/Depth/BusinessUnitId are: ${name}(${id})/${depth}/${org.root} \r\n.`;
  const refused = (answer, code, message) =>
    assert.deepEqual([answer.status, answer.body?.error.code, answer.body?.error.message], [403, code, message]);
  const refusedRole = (answer, action, kind) => refused(answer, '0x80048d3b', text(ROLE_START, action, missing[kind]));
  const lacks = (answer, name) => {
    assert.deepEqual([answer.status, answer.body?.error.code], [403, '0x80040220'], JSON.stringify(answer.body));
    assert.ok(answer.body.error.message.includes(`is missing ${name} privilege (Id=`), answer.body.error.message);
  };
  const succeeded = (answer) => assert.ok(answer.status < 300, JSON.stringify(answer.body));
  const heldBy = (table, column, id) =>
    (org.store.state.tables[table] ?? [])
      .filter((row) => (row[column]?.id ?? row[column]) === id)
      .map((row) => row.roleid?.id ?? row.roleid);

  before(async () => {
    org = await startOrderPeople(['admin', 'limited'], { mappings: { x_parent: parent } });
    caller = `systemusers(${org.uid.limited})`;
    const rights = { rights: ['Read'], extra: RIGHTS };
    await org.assign('limited', await org.role('Limited', 'Local', rights));
    const none = { rights: [], extraDepth: 'Global' };
    assigner = await org.role('Assigner', 'Global', { ...none, extra: ['prvAssignRole'] });
    solutions = {};
    for (const name of ['prvReadSolution', 'prvWriteSolution'])
      solutions[name] = await org.role(name, 'Global', { ...none, extra: [name] });
    roles.same = await org.role('Same', 'Local', { rights: ['Read'] });
    roles.deeper = await org.role('Deeper', 'Global', { rights: ['Read'] });
    roles.other = await org.role('Other', 'Global', { ...none, extra: ['prvReadx_parent'] });
    for (const [kind, table] of [
      ['deeper', 'x_order'],
      ['other', 'x_parent'],
    ]) {
      const { name, privilegeid } = privilege(`prvRead${table}`);
      missing[kind] = { name, id: privilegeid, depth: 'Global' };
    }
    team = await org.team('T', []);
  });
  after(() => org?.close());

  test('needs prvAssignRole to give a role', async () => {
    lacks(await as('POST', `teams(${team})/teamroles_association/$ref`, link('roles', roles.same)), 'prvAssignRole');
    lacks(await as('POST', `${caller}/systemuserroles_association/$ref`, link('roles', roles.same)), 'prvAssignRole');
    assert.deepEqual(heldBy('teamroles', 'teamid', team), []);
    await org.assign('limited', assigner);
  });

  test('gives and takes a role of a team only when it holds the privileges of the role', async () => {
    const path = `teams(${team})/teamroles_association`;
    succeeded(await as('POST', `${path}/$ref`, link('roles', roles.same)));
    succeeded(await as('DELETE', `${path}(${roles.same})/$ref`));
    for (const kind of ['deeper', 'other']) {
      refusedRole(await as('POST', `${path}/$ref`, link('roles', roles[kind])), 'PreAssignTeamRoleChecks', kind);
      const fromRole = await as('POST', `roles(${roles[kind]})/teamroles_association/$ref`, link('teams', team));
      refusedRole(fromRole, 'PreAssignTeamRoleChecks', kind);
      assert.deepEqual(heldBy('teamroles', 'teamid', team), []);
      await org.must('POST', `${path}/$ref`, link('roles', roles[kind]));
      refusedRole(await as('DELETE', `${path}(${roles[kind]})/$ref`), 'PreRemoveTeamRoleChecks', kind);
      assert.deepEqual(heldBy('teamroles', 'teamid', team), [roles[kind]]);
      await org.must('DELETE', `${path}(${roles[kind]})/$ref`);
    }
  });

  test('gives itself no role with more than it holds', async () => {
    const path = `${caller}/systemuserroles_association`;
    succeeded(await as('POST', `${path}/$ref`, link('roles', roles.same)));
    for (const kind of ['deeper', 'other']) {
      refusedRole(await as('POST', `${path}/$ref`, link('roles', roles[kind])), 'PreAssignUserRoleChecks', kind);
      assert.ok(!heldBy('systemuserroles', 'systemuserid', org.uid.limited).includes(roles[kind]));
    }
    await org.must('DELETE', `${path}(${roles.same})/$ref`);
  });

  test('adds a member only to a team whose roles it holds', async () => {
    const Members = [{ '@odata.type': `${CRM}.systemuser`, systemuserid: org.uid.limited }];
    const path = `teams(${team})/teamroles_association`;
    await org.must('POST', `${path}/$ref`, link('roles', roles.same));
    for (const name of ['AddMembersTeam', 'RemoveMembersTeam'])
      succeeded(await as('POST', `teams(${team})/${CRM}.${name}`, { Members }));
    await org.must('POST', `${path}/$ref`, link('roles', roles.other));
    refusedRole(await as('POST', `teams(${team})/${CRM}.AddMembersTeam`, { Members }), 'PreAddMembersChecks', 'other');
    assert.deepEqual(
      org.store.state.tables.teammembership.filter((row) => (row.teamid?.id ?? row.teamid) === team),
      [],
    );
  });

  test('changes only privileges that it holds, and needs the solution privileges to add one', async () => {
    const add = (name, Depth) =>
      as('POST', `roles(${roles.same})/${CRM}.AddPrivilegesRole`, {
        Privileges: [{ PrivilegeId: privilege(name).privilegeid, Depth, BusinessUnitId: org.root }],
      });
    const grants = (role = roles.same) =>
      org.store.state.tables.roleprivileges
        .filter((row) => (row.roleid?.id ?? row.roleid) === role)
        .map((row) => {
          const held = row.privilegeid?.id ?? row.privilegeid;
          return `${org.store.state.tables.privilege.find((item) => item.privilegeid === held).name} ${row.privilegedepthmask}`;
        })
        .sort();
    const [same, other] = [grants(), grants(roles.other)];
    assert.ok(same.includes('prvReadx_order 2') && other.includes('prvReadx_parent 8'));
    const refusedChange = (answer, action, kind) =>
      refused(answer, '0x80048d3c', text(PRIVILEGE_START, action, missing[kind]));
    refusedChange(await add('prvReadx_order', 'Global'), 'AddPrivileges', 'deeper');
    refusedChange(await add('prvReadx_parent', 'Global'), 'AddPrivileges', 'other');
    assert.deepEqual(grants(), same);
    // The action of a removal was not recorded.
    const removal = await as('POST', `roles(${roles.other})/${CRM}.RemovePrivilegeRole`, {
      Privilege: { '@odata.type': `${CRM}.privilege`, privilegeid: missing.other.id },
    });
    refusedChange(removal, 'RemovePrivilege', 'other');
    assert.deepEqual(grants(roles.other), other);
    for (const name of ['prvReadSolution', 'prvWriteSolution']) {
      lacks(await add('prvReadTeam', 'Global'), name);
      assert.deepEqual(grants(), same);
      await org.assign('limited', solutions[name]);
    }
    succeeded(await add('prvReadTeam', 'Global'));
    assert.deepEqual(grants(), [...same, 'prvReadTeam 8'].sort());
  });
});
