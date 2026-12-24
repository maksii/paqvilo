// The Web API and the SOAP Organization service of a running Dataverse simulation, for callers below an administrator.
// Invented tables, applications and loopback only.
// @test-kind security: a caller changes only the users, teams and roles it can reach, gives away no privilege it does not hold, and reads no working shared link from a table
import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { withoutLinkTokens } from '../lib/dataverse-security-messages2.mjs';
import { faultText } from './support/soap-session.mjs';
import { execute, pair, valueEl as typed } from './support/soap-requests.mjs';

const SECRET_VAR = 'PAQVILO_ROLE_ESCALATION_SECRET';
const ACTION = 'Microsoft.Dynamics.CRM.';
const APPLICATIONS = { admin: ['System Administrator'], basic: ['Basic User'] };
const ref = (value) => value?.id ?? value;

async function start({ state = emptyState() } = {}) {
  const previous = process.env[SECRET_VAR];
  process.env[SECRET_VAR] = 'invented-role-escalation-secret';
  state.mappings.x_note = {
    logicalName: 'x_note',
    entitySet: 'x_notes',
    idColumn: 'x_noteid',
    nameColumn: 'x_name',
    ownership: 'UserOwned',
    fields: { x_name: { dataverseType: 'nvarchar' } },
  };
  state.tables.x_note ??= [];
  const store = await new DataStore({ state }).init();
  const applications = Object.entries(APPLICATIONS).map(([displayName, roles], n) => ({
    appId: `33333333-3333-4333-8333-33333333333${n}`,
    displayName,
    secretEnvironmentVariable: SECRET_VAR,
    roles,
  }));
  const settings = dataverseSettings({ enabled: true, applications });
  const api = await startDataverseApi({ store, settings, log: () => {}, extensions: EXTENSIONS });
  const tokens = {};
  for (const { appId, displayName } of applications) {
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: appId,
      client_secret: process.env[SECRET_VAR],
      scope: `${api.origin}/.default`,
    });
    const response = await fetch(`${api.origin}/${api.tenantId}/oauth2/v2.0/token`, { method: 'POST', body });
    tokens[displayName] = (await response.json()).access_token;
  }
  const url = (route) => `${api.origin}/api/data/v9.2/${route}`;
  const call = async (who, method, route, value) => {
    const response = await fetch(url(route), {
      method,
      headers: {
        authorization: `Bearer ${tokens[who]}`,
        prefer: 'return=representation',
        ...(value === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: value === undefined ? undefined : JSON.stringify(value),
    });
    const text = await response.text();
    const body = text ? JSON.parse(text) : null;
    return { status: response.status, body, code: body?.error?.code };
  };
  // A SOAP Execute; each parameter is the XML of its value.
  const soap = async (who, name, parameters) => {
    const response = await fetch(`${api.origin}/XRMServices/2011/Organization.svc/web`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokens[who]}`,
        'content-type': 'text/xml; charset=utf-8',
        soapaction: '"http://schemas.microsoft.com/xrm/2011/Contracts/Services/IOrganizationService/Execute"',
      },
      body: execute(
        `${name}Request`,
        name,
        Object.entries(parameters).map(([key, value]) => pair(key, value)),
      ),
    });
    return { status: response.status, fault: faultText(await response.text()) };
  };
  const must = async (...request) => {
    const answer = await call(...request);
    assert.ok(answer.status < 300, `${request[1]} ${request[2]}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const table = (name) => store.state.tables[name] ?? [];
  const userId = (name) => ref(table('systemuser').find((row) => row.fullname === name).systemuserid);
  const root = ref(table('businessunit').find((row) => !row.parentbusinessunitid).businessunitid);
  const close = async () => {
    await api.close();
    if (previous === undefined) delete process.env[SECRET_VAR];
    else process.env[SECRET_VAR] = previous;
  };
  const org = { store, api, url, call, soap, must, table, root, close, admin: userId('admin'), basic: userId('basic') };
  const privilege = (name) => table('privilege').find((row) => row.name === name)?.privilegeid;
  const unit = (id) => ({ 'businessunitid@odata.bind': `/businessunits(${id})` });
  return Object.assign(org, {
    privilege,
    unit,
    roleNamed: (name) => table('role').find((row) => row.name === name).roleid,
    /** A new role in the root business unit, or in `home`, with each named privilege at one depth. */
    async role(name, privileges, Depth, home = root) {
      const { roleid } = await must('admin', 'POST', 'roles', { name, ...unit(home) });
      if (privileges.length)
        await must('admin', 'POST', `roles(${roleid})/${ACTION}AddPrivilegesRole`, {
          Privileges: privileges.map((item) => ({ PrivilegeId: privilege(item), Depth })),
        });
      return roleid;
    },
    team: async (name, more = {}) =>
      (
        await must('admin', 'POST', 'teams', {
          name,
          teamtype: 0,
          ...unit(root),
          'administratorid@odata.bind': `/systemusers(${org.admin})`,
          ...more,
        })
      ).teamid,
    link: (who, set, id, navigation, target) =>
      call(who, 'POST', `${set}(${id})/${navigation}/$ref`, { '@odata.id': url(target) }),
    unlink: (who, set, id, navigation, target) => call(who, 'DELETE', `${set}(${id})/${navigation}(${target})/$ref`),
    message: (who, set, id, name, body = {}) => call(who, 'POST', `${set}(${id})/${ACTION}${name}`, body),
    member: (id) => ({ Members: [{ '@odata.type': `${ACTION}systemuser`, systemuserid: id }] }),
    rolesOf: (id) =>
      table('systemuserroles')
        .filter((row) => ref(row.systemuserid) === id)
        .map((row) => ref(row.roleid)),
    membersOf: (id) =>
      table('teammembership')
        .filter((row) => ref(row.teamid) === id)
        .map((row) => ref(row.systemuserid)),
  });
}
const MANAGER = [
  ...['prvDeleteTeam', 'prvDeleteRole', 'prvDeleteUser'],
  ...['Read', 'Write', 'Create', 'Append', 'AppendTo'].flatMap((right) => [`prv${right}Team`, `prv${right}Role`]),
  ...['Read', 'Write', 'Create', 'Append', 'AppendTo'].map((right) => `prv${right}User`),
  ...['prvReadBusinessUnit', 'prvAppendToBusinessUnit', 'prvAssignRole'],
];
const succeeded = (answer) => assert.ok(answer.status < 300, JSON.stringify(answer.body));
const denied = (answer, what) => assert.equal(answer.status, 403, `${what}: ${JSON.stringify(answer.body)}`);
const refusedRole = (answer, what) => {
  denied(answer, what);
  assert.equal(answer.code, '0x80048d3b', what);
  assert.match(answer.body.error.message, /requires the calling user to have all the privilege\(s\) of a role/);
};

describe('a manager of one business unit', () => {
  let org, child, team, plainRole, managerRole;
  before(async () => {
    org = await start();
    const body = { name: 'Child unit', 'parentbusinessunitid@odata.bind': `/businessunits(${org.root})` };
    child = (await org.must('admin', 'POST', 'businessunits', body)).businessunitid;
    managerRole = await org.role('Unit manager', MANAGER, 'Local', child);
    plainRole = await org.role('Root role', ['prvReadTeam'], 'Local');
    await org.message('admin', 'systemusers', org.basic, 'SetBusinessSystemUser', {
      BusinessUnit: { '@odata.id': `businessunits(${child})` },
      ReassignPrincipal: { '@odata.id': `systemusers(${org.basic})` },
    });
    succeeded(
      await org.link('admin', 'systemusers', org.basic, 'systemuserroles_association', `roles(${managerRole})`),
    );
    team = await org.team('Root team');
    await org.message('admin', 'teams', team, 'AddMembersTeam', org.member(org.admin));
  });
  after(() => org.close());

  test('changes no user, team or role of another business unit through a message', async () => {
    const childUnit = { '@odata.id': `businessunits(${child})` };
    const entra = await org.team('Entra team', {
      teamtype: 2,
      azureactivedirectoryobjectid: '44444444-4444-4444-8444-444444444444',
      membershiptype: 0,
    });
    denied(await org.call('basic', 'PATCH', `teams(${team})`, { name: 'x' }), 'the ordinary update');
    const requests = [
      ['teams', team, 'AddMembersTeam', org.member(org.basic)],
      ['teams', team, 'RemoveMembersTeam', org.member(org.admin)],
      ['teams', team, 'ConvertOwnerTeamToAccessTeam'],
      ['teams', team, 'SetParentTeam', { BusinessUnit: childUnit }],
      ['teams', entra, 'SyncGroupMembersToTeam'],
      [
        'systemusers',
        org.admin,
        'SetParentSystemUser',
        { Parent: { '@odata.id': `systemusers(${org.basic})` }, KeepChildUsers: true },
      ],
      [
        'systemusers',
        org.admin,
        'SetBusinessSystemUser',
        { BusinessUnit: childUnit, ReassignPrincipal: { '@odata.id': `systemusers(${org.admin})` } },
      ],
      [
        'roles',
        plainRole,
        'AddPrivilegesRole',
        { Privileges: [{ PrivilegeId: org.privilege('prvReadUser'), Depth: 'Local' }] },
      ],
      [
        'roles',
        plainRole,
        'RemovePrivilegeRole',
        { Privilege: { '@odata.id': `privileges(${org.privilege('prvReadTeam')})` } },
      ],
      ['roles', plainRole, 'ReplacePrivilegesRole', { Privileges: [] }],
    ];
    const before = structuredClone(org.store.state.tables);
    for (const [set, id, name, body] of requests) denied(await org.message('basic', set, id, name, body), name);
    for (const name of ['team', 'teammembership', 'systemuser', 'systemuserroles', 'roleprivileges'])
      assert.deepEqual(org.table(name), before[name], name);
  });

  test('changes no members of such a team through the SOAP service', async () => {
    const guids = (id) => typed('f:ArrayOfguid', `<f:guid>${id}</f:guid>`);
    const requests = [
      ['AddMembersTeam', { TeamId: typed('e:guid', team), MemberIds: guids(org.basic) }],
      ['RemoveMembersTeam', { TeamId: typed('e:guid', team), MemberIds: guids(org.admin) }],
    ];
    for (const [name, parameters] of requests) {
      const answer = await org.soap('basic', name, parameters);
      assert.equal(answer.status, 500, name);
      assert.match(answer.fault, /does not have WriteAccess right/, name);
    }
    assert.deepEqual(org.membersOf(team), [org.admin]);
    // The same request works for the administrator.
    const added = await org.soap('admin', 'AddMembersTeam', {
      TeamId: typed('e:guid', team),
      MemberIds: guids(org.basic),
    });
    assert.equal(added.status, 200, added.fault);
    await org.message('admin', 'teams', team, 'RemoveMembersTeam', org.member(org.basic));
  });

  test('changes no link row or privilege row of such a team or role either', async () => {
    const membership = org.table('teammembership').find((row) => ref(row.teamid) === team);
    const privilege = org.table('roleprivileges').find((row) => ref(row.roleid) === plainRole);
    const before = structuredClone(org.store.state.tables);
    for (const route of [
      `teammemberships(${membership.teammembershipid})`,
      `roleprivilegescollection(${privilege.roleprivilegeid})`,
    ])
      denied(await org.call('basic', 'DELETE', route), route);
    for (const name of ['teammembership', 'roleprivileges']) assert.deepEqual(org.table(name), before[name], name);
  });

  test('works on the teams of its own business unit', async () => {
    const own = await org.team('Child team', org.unit(child));
    succeeded(await org.message('basic', 'teams', own, 'AddMembersTeam', org.member(org.basic)));
    assert.deepEqual(org.membersOf(own), [org.basic]);
    succeeded(await org.message('basic', 'teams', own, 'RemoveMembersTeam', org.member(org.basic)));
  });
});

describe('a manager of every user, team and role', () => {
  let org, adminRole, managerRole, adminTeam, smallRole;
  before(async () => {
    org = await start();
    adminRole = org.roleNamed('System Administrator');
    managerRole = await org.role('Role manager', MANAGER, 'Global');
    smallRole = await org.role('Small role', ['prvReadTeam', 'prvReadUser'], 'Local');
    await org.link('admin', 'systemusers', org.basic, 'systemuserroles_association', `roles(${managerRole})`);
    adminTeam = await org.team('Admin team');
    succeeded(await org.link('admin', 'teams', adminTeam, 'teamroles_association', `roles(${adminRole})`));
  });
  after(() => org.close());

  test('gives and takes only roles whose privileges it holds, from either side of the link', async () => {
    const own = await org.team('Own team');
    const users = 'systemuserroles_association';
    const teams = 'teamroles_association';
    const attempts = [
      ['the user', org.link('basic', 'systemusers', org.basic, users, `roles(${adminRole})`)],
      ['the role', org.link('basic', 'roles', adminRole, users, `systemusers(${org.basic})`)],
      ['the team', org.link('basic', 'teams', own, teams, `roles(${adminRole})`)],
      ['the role of a team', org.link('basic', 'roles', adminRole, teams, `teams(${own})`)],
      ['taking it from a user', org.unlink('basic', 'systemusers', org.admin, users, adminRole)],
    ];
    for (const [what, attempt] of attempts) refusedRole(await attempt, what);
    assert.deepEqual(org.rolesOf(org.admin), [adminRole]);
    assert.ok(!org.rolesOf(org.basic).includes(adminRole));

    succeeded(await org.link('basic', 'systemusers', org.admin, users, `roles(${smallRole})`));
    succeeded(await org.unlink('basic', 'systemusers', org.admin, users, smallRole));
    succeeded(await org.link('admin', 'teams', own, teams, `roles(${adminRole})`));
  });

  test('gives no such role by writing the link rows, and no such privilege by writing the rows of a role', async () => {
    const bind = (name, set, id) => ({ [`${name}@odata.bind`]: `/${set}(${id})` });
    const pair = { ...bind('systemuserid', 'systemusers', org.basic), ...bind('roleid', 'roles', adminRole) };
    refusedRole(await org.call('basic', 'POST', 'systemuserrolescollection', pair), 'a new link row');
    const link = org.table('systemuserroles').find((row) => ref(row.systemuserid) === org.basic);
    const route = `systemuserrolescollection(${link.systemuserroleid})`;
    refusedRole(
      await org.call('basic', 'PATCH', route, bind('roleid', 'roles', adminRole)),
      'another role in a link row',
    );
    const member = { ...bind('teamid', 'teams', adminTeam), ...bind('systemuserid', 'systemusers', org.basic) };
    refusedRole(await org.call('basic', 'POST', 'teammemberships', member), 'a new membership row');
    assert.ok(!org.rolesOf(org.basic).includes(adminRole));
    assert.deepEqual(org.membersOf(adminTeam), []);

    const own = await org.must('basic', 'POST', 'roles', { name: 'Own role', ...org.unit(org.root) });
    const grant = (name) =>
      org.call('basic', 'POST', 'roleprivilegescollection', {
        roleid: own.roleid,
        privilegeid: org.privilege(name),
        privilegedepthmask: 8,
      });
    const refused = await grant('prvDeleteAccount');
    denied(refused, 'a privilege it does not hold');
    assert.equal(refused.code, '0x80048d3c');
    succeeded(await grant('prvReadTeam'));
    const row = org.table('roleprivileges').find((item) => ref(item.roleid) === own.roleid);
    const change = { privilegeid: org.privilege('prvDeleteAccount') };
    denied(await org.call('basic', 'PATCH', `roleprivilegescollection(${row.roleprivilegeid})`, change), 'an update');
  });

  test('gives no such role through a SOAP Associate, and its own role works', async () => {
    const reference = (table, id) => `<a:Id>${id}</a:Id><a:LogicalName>${table}</a:LogicalName>`;
    const associate = (role) =>
      org.soap('basic', 'Associate', {
        Target: typed('a:EntityReference', reference('systemuser', org.basic)),
        Relationship: typed('a:Relationship', '<a:SchemaName>systemuserroles_association</a:SchemaName>'),
        RelatedEntities: typed(
          'a:EntityReferenceCollection',
          `<a:EntityReference>${reference('role', role)}</a:EntityReference>`,
        ),
      });
    const answer = await associate(adminRole);
    assert.equal(answer.status, 500);
    assert.match(answer.fault, /requires the calling user to have all the privilege\(s\) of a role/);
    assert.ok(!org.rolesOf(org.basic).includes(adminRole));
    const given = await associate(smallRole);
    assert.equal(given.status, 200, given.fault);
    succeeded(await org.unlink('basic', 'systemusers', org.basic, 'systemuserroles_association', smallRole));
  });

  test('joins no team whose roles give more than it holds, and creates none', async () => {
    refusedRole(
      await org.message('basic', 'teams', adminTeam, 'AddMembersTeam', org.member(org.basic)),
      'AddMembersTeam',
    );
    refusedRole(
      await org.link('basic', 'teams', adminTeam, 'teammembership_association', `systemusers(${org.basic})`),
      'the team side',
    );
    refusedRole(
      await org.link('basic', 'systemusers', org.basic, 'teammembership_association', `teams(${adminTeam})`),
      'the user side',
    );
    assert.deepEqual(org.membersOf(adminTeam), []);
    refusedRole(
      await org.call('basic', 'POST', 'teams', {
        name: 'Bound team',
        teamtype: 0,
        ...org.unit(org.root),
        'administratorid@odata.bind': `/systemusers(${org.basic})`,
        'teamroles_association@odata.bind': [`/roles(${adminRole})`],
      }),
      'a create with a bound role',
    );
    assert.ok(!org.table('team').some((row) => row.name === 'Bound team'));
  });

  test('is an administrator in full once a team gives it the role', async () => {
    succeeded(await org.message('admin', 'teams', adminTeam, 'AddMembersTeam', org.member(org.basic)));
    const users = 'systemuserroles_association';
    succeeded(await org.link('basic', 'systemusers', org.basic, users, `roles(${adminRole})`));
    assert.ok(org.rolesOf(org.basic).includes(adminRole));
    await org.unlink('admin', 'systemusers', org.basic, users, adminRole);
    await org.message('admin', 'teams', adminTeam, 'RemoveMembersTeam', org.member(org.basic));
  });
});

describe('CreateRoleWithPrivilegeCheckerRun', () => {
  let org;
  before(async () => {
    org = await start();
    const names = ['prvCreateRole', 'prvReadRole', 'prvWriteRole', 'prvDeleteTeam'];
    const role = await org.role('Role maker', names, 'Local');
    await org.link('admin', 'systemusers', org.basic, 'systemuserroles_association', `roles(${role})`);
  });
  after(() => org.close());
  // A run of one of the users, with one checked privilege at a depth (1 Local, 3 Global).
  const runOf = async (owner, privilege, depth) => {
    const { privilegecheckerrunid: id } = await org.must(owner, 'POST', 'privilegecheckerruns', {
      name: 'Invented run',
    });
    await org.store.transact(() => {
      (org.store.state.tables.privilegecheckerlog ??= []).push({
        privilegecheckerlogid: org.store.ids.uuid(),
        privilegecheckerrunid: { id, logical_name: 'privilegecheckerrun' },
        checkedprivilege: org.privilege(privilege),
        privilegedepth: depth,
        checktype: 1,
      });
    });
    return id;
  };
  const create = (who, run, RoleName) =>
    org.message(who, 'privilegecheckerruns', run, 'CreateRoleWithPrivilegeCheckerRun', {
      PrivilegeCheckerRunId: run,
      RoleName,
    });

  test('makes no role from a run or a privilege the caller does not have', async () => {
    const roles = org.table('role').length;
    denied(await create('basic', await runOf('basic', 'prvDeleteRole', 3), 'Not held'), 'a privilege not held');
    denied(await create('basic', await runOf('basic', 'prvDeleteTeam', 3), 'Too deep'), 'a depth not held');
    denied(await create('basic', await runOf('admin', 'prvDeleteTeam', 1), 'Not my run'), 'a run of another user');
    assert.equal(org.table('role').length, roles);
    const made = await create('admin', await runOf('admin', 'prvDeleteRole', 3), 'Administrator role');
    succeeded(made);
    const own = await create('basic', await runOf('basic', 'prvDeleteTeam', 1), 'Held role');
    succeeded(own);
    const role = org.table('role').find((row) => row.name === 'Held role');
    assert.equal(ref(role.businessunitid), org.root, 'the role belongs to the business unit of its maker');
  });
});

describe('a shared link', () => {
  let org, note;
  const target = (id) => ({ Target: { '@odata.type': `${ACTION}x_note`, x_noteid: id } });
  const generate = async (id, SharedRights = 'ReadAccess') =>
    (await org.must('admin', 'POST', 'GenerateSharedLink', { ...target(id), SharedRights })).Response;
  const redeem = (RecordUrlWithSharedLink) =>
    org.call('basic', 'POST', 'GrantAccessUsingSharedLink', { RecordUrlWithSharedLink });
  const read = (id) => org.call('basic', 'GET', `x_notes(${id})?$select=x_name`);
  const newNote = async () => (await org.must('admin', 'POST', 'x_notes', { x_name: 'Invented note' })).x_noteid;
  const linkRows = () => org.table('team').filter((row) => row.sharelinkqualifier != null);
  const urlWith = (id, token, name = 'sharedlink') =>
    `https://org.example.test/main.aspx?pagetype=entityrecord&etn=x_note&id=${id}&${name}=${token}`;
  const tokenOf = (link) => new URL(link).searchParams.get('sharedlink');
  before(async () => {
    org = await start();
    const role = await org.role('Team writer', ['prvWriteTeam', 'prvDeleteTeam'], 'Global');
    succeeded(await org.link('admin', 'systemusers', org.basic, 'systemuserroles_association', `roles(${role})`));
    note = await newNote();
  });
  after(() => org.close());

  test('is not made from what the team table and RetrieveSharedLinks show', async () => {
    const token = tokenOf(await generate(note));
    const teams = await org.must('basic', 'GET', 'teams?$filter=sharelinkqualifier ne null');
    assert.equal(teams.value.length, 1);
    const links = await org.must('admin', 'GET', `RetrieveSharedLinks(Target=@t)?@t={'@odata.id':'x_notes(${note})'}`);
    for (const shown of [teams, links]) assert.ok(!JSON.stringify(shown).includes(token), 'no answer shows the token');
    assert.equal((await redeem(urlWith(note, teams.value[0].teamid))).status, 400);
    denied(await read(note), 'the note without the link');
  });

  test('gives the rights it was made with, whatever its team row says later', async () => {
    const [{ teamid }] = linkRows();
    const written = await org.call('basic', 'PATCH', `teams(${teamid})`, {
      sharelinkqualifier: '65539',
      name: 'Renamed',
    });
    succeeded(written);
    assert.deepEqual([linkRows()[0].sharelinkqualifier, linkRows()[0].name], ['1', 'Renamed']);
    const token = tokenOf(await generate(note));
    // A URL that names another record is no link of the note.
    assert.equal((await redeem(urlWith(await newNote(), token))).status, 400);
    succeeded(await redeem(urlWith(note, token, 'shareLink')));
    succeeded(await read(note));
    denied(await org.call('basic', 'PATCH', `x_notes(${note})`, { x_name: 'x' }), 'a write by a read link');
    assert.ok(!('grantees' in (await org.must('basic', 'GET', `teams(${teamid})`))), 'no list of its users either');
  });

  test('ends with RevokeSharedLink and with its team row', async () => {
    const used = await generate(note);
    succeeded(await org.call('admin', 'POST', 'RevokeSharedLink', { ...target(note), SharedRights: 'ReadAccess' }));
    assert.equal((await redeem(used)).status, 400);
    denied(await read(note), 'the note after the revocation');
    const other = await generate(note);
    succeeded(await org.call('basic', 'DELETE', `teams(${linkRows()[0].teamid})`));
    assert.equal((await redeem(other)).status, 400);
    assert.notEqual(tokenOf(await generate(note)), tokenOf(other));
  });

  test('ends when a reset replaces the team rows, and a revocation wins over a redemption that waits for it', async () => {
    const before = await generate(note);
    await org.store.transact(() => {
      const { tables } = org.store.state;
      tables.team = tables.team.filter((row) => row.sharelinkqualifier == null);
    });
    assert.equal((await redeem(before)).status, 400);
    const renewed = await generate(note);
    assert.notEqual(tokenOf(renewed), tokenOf(before));
    succeeded(await redeem(renewed));
    await org.api.reseed();
    const { sharedLinks } = org.store.state.dataverse;
    assert.deepEqual(Object.keys(sharedLinks), [linkRows()[0].teamid], 'only the links that have a row are kept');

    const revoke = { ...target(note), SharedRights: 'ReadAccess' };
    const answers = await Promise.all([
      org.call('admin', 'POST', 'RevokeSharedLink', revoke),
      redeem(renewed),
      redeem(renewed),
    ]);
    for (const { status } of answers) assert.ok([204, 400].includes(status), String(status));
    denied(await read(note), 'the note after the revocation');
  });

  test('keeps working from stored state, and is not usable from a state export', async () => {
    const link = await generate(note);
    const { sharedLinks } = org.store.snapshot().dataverse;
    assert.ok(JSON.stringify(sharedLinks).includes(tokenOf(link)));
    assert.ok(!JSON.stringify(withoutLinkTokens(sharedLinks)).includes(tokenOf(link)));
    assert.equal(withoutLinkTokens(undefined), undefined);
  });
});

test('a link row of an earlier version gives no access until GenerateSharedLink renews it', async (t) => {
  const state = emptyState();
  const [teamid, noteid] = ['55555555-5555-4555-8555-555555555551', '55555555-5555-4555-8555-555555555552'];
  state.tables.x_note = [{ x_noteid: noteid, x_name: 'Invented note' }];
  state.tables.team = [
    {
      teamid,
      name: 'Shared link',
      teamtype: 1,
      sharelinkqualifier: '1',
      regardingobjectid: { id: noteid, logical_name: 'x_note' },
      regardingobjecttypecode: 'x_note',
      grantees: [],
    },
  ];
  const org = await start({ state });
  t.after(() => org.close());
  const redeem = (RecordUrlWithSharedLink) =>
    org.call('basic', 'POST', 'GrantAccessUsingSharedLink', { RecordUrlWithSharedLink });
  assert.equal((await redeem(`https://org.example.test/main.aspx?sharedlink=${teamid}`)).status, 400);
  const { Response } = await org.must('admin', 'POST', 'GenerateSharedLink', {
    Target: { '@odata.type': `${ACTION}x_note`, x_noteid: noteid },
    SharedRights: 'ReadAccess',
  });
  assert.equal(org.table('team').filter((row) => row.sharelinkqualifier != null).length, 1, 'the same link row');
  succeeded(await redeem(Response));
});
