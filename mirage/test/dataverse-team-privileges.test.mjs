// @test-kind observation: live recordings of 2026-12-23 (two agreeing runs, fresh rows): what a member may do through a role held only by an owner team, with member inheritance (isinherited 1) and with team privileges only (isinherited 0)
// Tables, people and roles are invented; loopback only. The write paths the recordings do not cover carry a kind of their own.
import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { envelope, NS } from '../lib/dataverse-soap-xml.mjs';
import { dispatchSdkCall } from '../lib/plugin-clr.mjs';
import { CRM, startOrderPeople } from './support/order-access.mjs';

const SEVEN = ['Create', 'Read', 'Write', 'Delete', 'Append', 'AppendTo', 'Assign'];
const ALL_SEVEN = 'ReadAccess, WriteAccess, AppendAccess, AppendToAccess, CreateAccess, DeleteAccess, AssignAccess';
const EMPTY = '00000000-0000-0000-0000-000000000000';
const plain = { prefer: 'odata.maxpagesize=50' };
const setting = {
  logicalName: 'x_setting',
  entitySet: 'x_settings',
  idColumn: 'x_settingid',
  nameColumn: 'x_name',
  ownership: 'OrganizationOwned',
  dataverseMetadata: { schemaName: 'x_setting' },
  fields: { x_name: { dataverseType: 'nvarchar' } },
};
const line = {
  logicalName: 'x_line',
  entitySet: 'x_lines',
  idColumn: 'x_lineid',
  nameColumn: 'x_name',
  ownership: 'UserOwned',
  dataverseMetadata: { schemaName: 'x_line' },
  fields: {
    x_name: { dataverseType: 'nvarchar' },
    x_orderid: { dataverseType: 'lookup' },
    ownerid: { dataverseType: 'owner' },
  },
  relationships: {
    x_orderid: { schemaName: 'x_order_lines', entity: 'x_order', from: 'x_orderid', to: 'x_orderid', many: false },
  },
};

// The team T whose role gives the rights at the depth; `member` belongs to it and holds none of them directly.
async function startTeam(isinherited, extra = [], { depth = 'Basic', rights = SEVEN } = {}) {
  const org = await startOrderPeople(['admin', 'member', 'other'], { mappings: { x_setting: setting, x_line: line } });
  const names = ['prvReadUser', 'prvReadTeam', 'prvAppendToUser', 'prvAppendToTeam'];
  const people = await org.role('People', 'Basic', { rights: [], extra: names });
  for (const who of ['member', 'other']) await org.assign(who, people);
  // An owner has to read the table.
  await org.assign('other', await org.role('Readers', 'Basic', { rights: ['Read'] }));
  const orders = await org.role('Orders', depth, { rights, isinherited, extra });
  const teamid = await org.team('T', ['member'], orders);
  const paths = {
    member: `systemusers(${org.uid.member})`,
    other: `systemusers(${org.uid.other})`,
    admin: `systemusers(${org.uid.admin})`,
    T: `teams(${teamid})`,
  };
  const ids = { [org.uid.member]: 'member', [org.uid.other]: 'other', [org.uid.admin]: 'admin', [teamid]: 'T' };
  const rows = () => org.store.state.tables.x_order;
  const ownerOf = (id) => ids[rows().find((row) => row.x_orderid === id)?.ownerid?.id];
  const bind = (owner) => (owner ? { 'ownerid@odata.bind': `/${paths[owner]}` } : {});
  const as = (method, route, value, headers = plain) => org.call('member', method, route, value, headers);
  const refused = (answer, right, id) => {
    assert.equal(answer.status, 403, JSON.stringify(answer.body));
    assert.equal(answer.body.error.code, '0x80048306', answer.body.error.message);
    const text = `user with id ${org.uid.member} does not have ${right}Access right(s) for record with id ${id} of entity x order. `;
    assert.ok(answer.body.error.message.startsWith(text), answer.body.error.message);
  };
  const grantsOf = async (principal, message) =>
    (await org.must('GET', `${paths[principal]}/${CRM}.${message}`)).RolePrivileges.filter((entry) =>
      entry.PrivilegeName.endsWith('x_order'),
    ).map((entry) => `${entry.PrivilegeName.slice(3, -'x_order'.length)}:${entry.Depth}`);
  return { ...org, teamid, paths, rows, ownerOf, bind, as, refused, grantsOf };
}

const MODES = [
  {
    isinherited: 1,
    title: 'member inheritance',
    creates: { none: 'member', member: 'member', T: 'T', other: null },
    own: true,
    // The right a refusal names, or null when the row moves.
    assigns: { 'member>T': null, 'T>member': null, 'admin>member': 'Write', 'T>other': null },
    access: { member: ALL_SEVEN, T: ALL_SEVEN, admin: 'None' },
    byName: ['Read:Basic'],
  },
  {
    isinherited: 0,
    title: 'team privileges only',
    creates: { none: null, member: null, T: 'T', other: null },
    own: false,
    assigns: { 'member>T': 'Write', 'T>member': null, 'admin>member': 'Write', 'T>other': null },
    access: { member: 'None', T: ALL_SEVEN, admin: 'None' },
    byName: [],
  },
];
const BASIC = SEVEN.map((right) => `${right}:Basic`).sort();

for (const mode of MODES)
  describe(`a member of a team whose role gives ${mode.title}`, () => {
    let org;
    before(async () => {
      org = await startTeam(mode.isinherited);
    });
    after(() => org?.close());

    test('creates a row only for the owners the role reaches', async () => {
      for (const [owner, stored] of Object.entries(mode.creates)) {
        const count = org.rows().length;
        const answer = await org.as('POST', 'x_orders', {
          x_name: owner,
          ...org.bind(owner === 'none' ? null : owner),
        });
        if (stored === null) {
          org.refused(answer, 'Create', EMPTY);
          assert.equal(org.rows().length, count, `owner ${owner} leaves no row`);
        } else {
          assert.equal(answer.status, 204, JSON.stringify(answer.body));
          assert.equal(org.ownerOf(org.rows().at(-1).x_orderid), stored);
        }
      }
    });

    test('lists, reads, updates and deletes the rows the role reaches', async () => {
      await org.store.transact(() => org.rows().splice(0));
      for (const owner of ['member', 'T', 'admin']) await org.order(owner, org.paths[owner]);
      assert.deepEqual(await org.list('member'), mode.own ? ['T', 'member'] : ['T']);
      for (const [method, right, status, value] of [
        ['GET', 'Read', 200],
        ['PATCH', 'Write', 204, { x_region: 'north' }],
        ['DELETE', 'Delete', 204],
      ])
        for (const owner of ['member', 'T', 'admin']) {
          const id = await org.order(owner, org.paths[owner]);
          const answer = await org.as(method, `x_orders(${id})`, value);
          if (owner === 'T' || (owner === 'member' && mode.own))
            assert.equal(answer.status, status, `${method} of ${owner}`);
          else org.refused(answer, right, id);
        }
    });

    test('assigns a row it may write, also when it loses the row', async () => {
      for (const [change, right] of Object.entries(mode.assigns)) {
        const [from, to] = change.split('>');
        const id = await org.order(change, org.paths[from]);
        const answer = await org.as('PATCH', `x_orders(${id})`, org.bind(to));
        if (right) org.refused(answer, right, id);
        else assert.equal(answer.status, 204, `${change}: ${JSON.stringify(answer.body)}`);
        assert.equal(org.ownerOf(id), right ? from : to, change);
      }
    });

    test('has the access rights of the rows, which it may ask about only for a row it reads', async () => {
      for (const [owner, rights] of Object.entries(mode.access)) {
        const id = await org.order(owner, org.paths[owner]);
        assert.equal(await org.access(org.paths.member, id), rights, owner);
        const target = encodeURIComponent(JSON.stringify({ '@odata.id': `x_orders(${id})` }));
        const route = `${org.paths.member}/${CRM}.RetrievePrincipalAccess(Target=@t)?@t=${target}`;
        const asked = await org.as('GET', route);
        if (rights === 'None') org.refused(asked, 'Read', id);
        else assert.equal(asked.body.AccessRights, rights, owner);
      }
    });

    test('holds the privileges as each message lists them', async () => {
      const named = (rest) => `RetrieveUserPrivilegeByPrivilegeName(PrivilegeName='prvReadx_order'${rest})`;
      const teams = 'ExcludeOrgDisabledPrivileges=false,IncludeSetupUserFiltering=false';
      assert.deepEqual((await org.grantsOf('member', 'RetrieveUserPrivileges()')).sort(), mode.own ? BASIC : []);
      const throughTeams = await org.grantsOf('member', `RetrieveUsersPrivilegesThroughTeams(${teams})`);
      assert.deepEqual(throughTeams.sort(), BASIC);
      assert.deepEqual((await org.grantsOf('T', 'RetrieveTeamPrivileges()')).sort(), BASIC);
      assert.deepEqual(await org.grantsOf('member', named('')), ['Read:Basic']);
      assert.deepEqual(await org.grantsOf('member', named(',ExcludeTeamBasic=true')), mode.byName);
    });

    test('may be given a row by an administrator', async () => {
      const id = await org.order('given', org.paths.member);
      assert.equal(org.ownerOf(id), 'member');
    });
  });

describe('a member of a team whose role gives team privileges only at Global depth', () => {
  let org;
  before(async () => {
    org = await startTeam(0, [], { depth: 'Global', rights: ['Create', 'Read'] });
  });
  after(() => org?.close());

  test('creates a row for itself without an owner, and reads every row', async () => {
    const made = await org.as('POST', 'x_orders', { x_name: 'mine' }, { prefer: 'return=representation' });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const { x_orderid, _createdby_value } = made.body;
    assert.deepEqual([org.ownerOf(x_orderid), _createdby_value], ['member', org.uid.member]);
    const foreign = await org.order('foreign', org.paths.admin);
    for (const id of [x_orderid, foreign]) assert.equal((await org.as('GET', `x_orders(${id})`)).status, 200);
    assert.deepEqual(await org.list('member'), ['foreign', 'mine']);
    assert.equal(await org.access(org.paths.member, x_orderid), 'ReadAccess, CreateAccess');
  });

  test('creates a row for any owner', async () => {
    for (const owner of ['member', 'T', 'admin']) {
      const { status, body } = await org.as('POST', 'x_orders', { x_name: owner, ...org.bind(owner) });
      assert.equal(status, 204, JSON.stringify(body));
      assert.equal(org.ownerOf(org.rows().at(-1).x_orderid), owner);
    }
  });

  test('is listed with the privileges by name and depth, also without the Basic ones of teams', async () => {
    const named = (rest) => `RetrieveUserPrivilegeByPrivilegeName(PrivilegeName='prvCreatex_order'${rest})`;
    assert.deepEqual(await org.grantsOf('member', 'RetrieveUserPrivileges()'), []);
    for (const rest of ['', ',ExcludeTeamBasic=true'])
      assert.deepEqual(await org.grantsOf('member', named(rest)), ['Create:Global']);
  });
});

describe('the rows that a member reads through the role of a team, by depth', () => {
  // The member and the administrator are in the root unit; B is beside A, and AA below it.
  const OWNERS = ['member', 'admin', 'T', 'T2', 'team in AA', 'team in B', 'team in root', 'T in root'];
  const inA = ['T', 'T2'];
  const inRoot = ['member', 'admin', 'team in root', 'T in root'];
  const READS = [
    ['T', 'Basic', { 0: ['T'], 1: ['T', 'member'] }],
    ['T', 'Local', { 0: inA, 1: inA }],
    ['T', 'Deep', { 0: [...inA, 'team in AA'], 1: [...inA, 'team in AA'] }],
    ['T', 'Global', { 0: OWNERS, 1: OWNERS }],
    ['T in root', 'Basic', { 0: ['T in root'], 1: ['T in root', 'member'] }],
    ['T in root', 'Local', { 0: inRoot, 1: inRoot }],
    ['T in root', 'Deep', { 0: OWNERS, 1: OWNERS }],
    ['T in root', 'Global', { 0: OWNERS, 1: OWNERS }],
  ];
  const rows = {};
  const roles = {};
  let org, teams, units;
  const member = () => ({ '@odata.type': `${CRM}.systemuser`, systemuserid: org.uid.member });
  const roleOf = (team, depth, isinherited) => roles[`${team === 'T' ? 'A' : 'root'} ${depth} ${isinherited}`];

  before(async () => {
    org = await startOrderPeople(['admin', 'member'], { mappings: { x_line: line } });
    const A = await org.unit('A');
    units = { root: org.root, A, AA: await org.unit('AA', A), B: await org.unit('B') };
    for (const unit of ['A', 'root'])
      for (const depth of ['Basic', 'Local', 'Deep', 'Global'])
        for (const isinherited of [0, 1])
          roles[`${unit} ${depth} ${isinherited}`] = await org.role(`${unit} ${depth} ${isinherited}`, depth, {
            ...{ rights: ['Read'], in: units[unit], isinherited },
          });
    // An owner has to read the table; the role is taken from the member before the reads.
    const owner = {};
    for (const [name, id] of Object.entries(units))
      owner[name] = await org.role(`Owner in ${name}`, 'Basic', { rights: ['Read'], in: id });
    const lines = await org.role('Lines', 'Global', { rights: [], extra: ['prvReadx_line'] });
    await org.assign('member', lines);
    await org.assign('member', owner.root);
    teams = {
      T: await org.team('T', ['member'], owner.A, units.A),
      T2: await org.team('T2', [], owner.A, units.A),
      'team in AA': await org.team('team in AA', [], owner.AA, units.AA),
      'team in B': await org.team('team in B', [], owner.B, units.B),
      'team in root': await org.team('team in root', [], owner.root),
      'T in root': await org.team('T in root', ['member'], owner.root),
    };
    for (const name of OWNERS) {
      rows[name] = await org.order(name, teams[name] ? `teams(${teams[name]})` : `systemusers(${org.uid[name]})`);
      await org.must('POST', 'x_lines', { x_name: name, 'x_orderid@odata.bind': `/x_orders(${rows[name]})` });
    }
    const off = async (path, role) => org.must('DELETE', `${path}(${role})/$ref`);
    await off(`systemusers(${org.uid.member})/systemuserroles_association`, owner.root);
    await off(`teams(${teams.T})/teamroles_association`, owner.A);
    await off(`teams(${teams['T in root']})/teamroles_association`, owner.root);
    for (const name of ['T', 'T in root'])
      await org.must('POST', `teams(${teams[name]})/${CRM}.RemoveMembersTeam`, { Members: [member()] });
  });
  after(() => org?.close());

  test('are none without the team', async () => {
    const refused = await org.call('member', 'GET', 'x_orders');
    assert.deepEqual([refused.status, refused.body.error.code], [403, '0x80040220']);
  });

  for (const [team, depth, expected] of READS)
    for (const isinherited of [0, 1])
      test(`${team}, ${depth}, isinherited ${isinherited}`, async () => {
        const reads = [...expected[isinherited]].sort();
        const role = roleOf(team, depth, isinherited);
        const path = `teams(${teams[team]})`;
        const link = { '@odata.id': `${org.api.origin}/api/data/v9.2/roles(${role})` };
        await org.must('POST', `${path}/teamroles_association/$ref`, link);
        await org.must('POST', `${path}/${CRM}.AddMembersTeam`, { Members: [member()] });
        try {
          assert.deepEqual(await org.list('member'), reads, 'list');
          for (const [name, id] of Object.entries(rows)) {
            const read = reads.includes(name);
            assert.equal((await org.call('member', 'GET', `x_orders(${id})`)).status, read ? 200 : 403, `GET ${name}`);
            const rights = await org.access(`systemusers(${org.uid.member})`, id);
            assert.equal(/ReadAccess/.test(rights), read, `RetrievePrincipalAccess of ${name}: ${rights}`);
          }
          // Not recorded: a join reads the orders by the same rule.
          const inner = `<link-entity name="x_order" from="x_orderid" to="x_orderid"><attribute name="x_name" alias="o"/></link-entity>`;
          const xml = `<fetch><entity name="x_line"><attribute name="x_name"/>${inner}</entity></fetch>`;
          const joined = await org.call('member', 'GET', `x_lines?fetchXml=${encodeURIComponent(xml)}`);
          assert.equal(joined.status, 200, JSON.stringify(joined.body));
          assert.deepEqual(joined.body.value.flatMap((row) => row.o ?? []).sort(), reads, 'join');
        } finally {
          await org.must('POST', `${path}/${CRM}.RemoveMembersTeam`, { Members: [member()] });
          await org.must('DELETE', `${path}/teamroles_association(${role})/$ref`);
        }
      });
});

// @test-kind unproven: the depths are recorded for Read; the other rights follow the same rule, as they do at Global
test('a member of a team whose role gives team privileges only at Local depth creates and writes rows of the unit', async (t) => {
  const org = await startTeam(0, [], { depth: 'Local' });
  t.after(() => org.close());
  const ids = {};
  for (const owner of ['member', 'T', 'admin']) ids[owner] = await org.order(owner, org.paths[owner]);
  assert.deepEqual(await org.list('member'), ['T', 'admin', 'member']);
  assert.equal((await org.as('POST', 'x_orders', { x_name: 'mine' })).status, 204);
  assert.equal((await org.as('PATCH', `x_orders(${ids.admin})`, { x_name: 'admin' })).status, 204);
  const elsewhere = await org.unit('North');
  const reader = await org.role('North readers', 'Basic', { rights: ['Read'], in: elsewhere });
  const north = await org.team('North', [], reader, elsewhere);
  const foreign = await org.order('north', `teams(${north})`);
  org.refused(await org.as('PATCH', `x_orders(${foreign})`, { x_name: 'taken' }), 'Write', foreign);
  const forNorth = { x_name: 'north', 'ownerid@odata.bind': `/teams(${north})` };
  org.refused(await org.as('POST', 'x_orders', forNorth), 'Create', EMPTY);
});

describe('a member with team privileges only', () => {
  let org;
  let create;
  const steps = [];
  before(async () => {
    org = await startTeam(0, [
      'prvCreatex_setting',
      'prvReadx_setting',
      'prvCreatex_line',
      'prvReadx_line',
      'prvAppendx_line',
      'prvAppendTox_line',
      'prvAssignx_line',
    ]);
    create = (value, headers) => org.as('POST', 'x_orders', value, headers);
    org.store.setPluginPipeline(
      (context) => steps.forEach((step) => step(context)),
      () => steps.length > 0,
    );
  });
  after(() => org?.close());
  const during = async (step, run) => {
    steps.push(step);
    try {
      return await run();
    } finally {
      steps.length = 0;
    }
  };

  test('is refused a create for itself with the text and details of the platform, whatever it prefers', async () => {
    const count = org.rows().length;
    for (const headers of [{ prefer: '' }, { prefer: 'return=representation' }]) {
      const answer = await create({ x_name: 'mine' }, headers);
      org.refused(answer, 'Create', EMPTY);
      const [text, details] = answer.body.error.message.split(' More details: ');
      assert.equal(
        text,
        `user with id ${org.uid.member} does not have CreateAccess right(s) for record with id ${EMPTY} of entity x order. ` +
          'Consider assigning a role with the level BusinessUnitLevel to the user or team. For further troubleshooting, please ' +
          'work with a system administrator to use the Access Checker tool on this record: ' +
          `${org.api.origin}/main.aspx?forceUCI=1&pagetype=entityrecord&etn=x_order&id=${EMPTY}.`,
      );
      const principal = { PrincipalId: org.uid.member, Type: 8, IsUserPrincipal: true };
      const { ObjectTypeCode, ...rest } = JSON.parse(details);
      assert.equal(typeof ObjectTypeCode, 'number');
      assert.deepEqual(rest, {
        CallerPrincipal: principal,
        OwnerPrincipal: principal,
        ObjectId: EMPTY,
        EntityName: 'x_order',
        ObjectBusinessUnitId: org.root,
        RightsToCheck: 'CreateAccess',
        RoleAccessRights: 'None',
        PoaAccessRights: 'None',
        HsmAccessRights: 'None',
        GrantedAccessRights: 'None',
        MinimumDepth: 1,
        EntityOwnershipTypeMask: 1,
        IsHsmEnabled: false,
      });
    }
    assert.equal(org.rows().length, count);
  });

  test('creates a row of the team and reads it in the answer', async () => {
    const { status, body } = await create({ x_name: 'ours', ...org.bind('T') }, { prefer: 'return=representation' });
    assert.equal(status, 201, JSON.stringify(body));
    assert.deepEqual(
      [body._ownerid_value, body._owningteam_value, body._owninguser_value, body._createdby_value],
      [org.teamid, org.teamid, null, org.uid.member],
    );
  });

  test('reads a row shared with it and no other of the owner', async () => {
    const [shared, kept] = [await org.order('shared', org.paths.admin), await org.order('kept', org.paths.admin)];
    org.refused(await org.as('GET', `x_orders(${shared})`), 'Read', shared);
    await org.share(shared, 'systemuser', org.uid.member, 'ReadAccess');
    assert.equal((await org.as('GET', `x_orders(${shared})`)).status, 200);
    org.refused(await org.as('GET', `x_orders(${kept})`), 'Read', kept);
    assert.deepEqual(await org.list('member'), ['ours', 'shared']);
    assert.equal(await org.access(org.paths.member, shared), 'ReadAccess');
    assert.equal(await org.access(org.paths.member, kept), 'None');
  });

  test('reads and creates rows of an organization-owned table at Global depth, a privilege it is not listed with', async () => {
    const { x_settingid } = await org.must('POST', 'x_settings', { x_name: 'limit' });
    assert.equal((await org.as('GET', 'x_settings')).body.value.length, 1);
    assert.equal((await org.as('GET', `x_settings(${x_settingid})`)).status, 200);
    const made = await org.as('POST', 'x_settings', { x_name: 'second' }, { prefer: 'return=representation' });
    assert.equal(made.status, 201);
    const { RolePrivileges } = await org.must('GET', `${org.paths.member}/${CRM}.RetrieveUserPrivileges()`);
    assert.deepEqual(
      RolePrivileges.filter((entry) => /x_(order|setting)$/.test(entry.PrivilegeName)),
      [],
    );
  });

  // @test-kind security: the recorded refusal holds on every Web API form of a create
  test('is refused by upsert, CreateMultiple, UpsertMultiple, a change set and a deep insert as well', async () => {
    const id = '11111111-2222-4333-8444-555555555501';
    const typed = (value) => ({ '@odata.type': `${CRM}.x_order`, ...value });
    const batch = async (value) => {
      const response = await fetch(`${org.api.origin}/api/data/v9.2/$batch`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${org.tokens.member}`,
          'content-type': 'multipart/mixed; boundary=outer',
        },
        body: [
          '--outer',
          'Content-Type: multipart/mixed; boundary=inner',
          '',
          '--inner',
          'Content-Type: application/http',
          'Content-Transfer-Encoding: binary',
          'Content-ID: 1',
          '',
          `POST ${org.api.origin}/api/data/v9.2/x_orders HTTP/1.1`,
          'Content-Type: application/json',
          '',
          JSON.stringify(value),
          '--inner--',
          '--outer--',
          '',
        ].join('\r\n'),
      });
      return response.text();
    };
    const count = org.rows().length;
    org.refused(await org.as('PATCH', `x_orders(${id})`, { x_name: 'upsert' }), 'Create', EMPTY);
    for (const message of ['CreateMultiple', 'UpsertMultiple']) {
      const key = message === 'UpsertMultiple' ? { x_orderid: id } : {};
      const Targets = [typed({ x_name: 'team', ...org.bind('T') }), typed({ x_name: 'mine', ...key })];
      if (message === 'UpsertMultiple') Targets[0].x_orderid = '11111111-2222-4333-8444-555555555502';
      const answer = await org.as('POST', `x_orders/${CRM}.${message}`, { Targets });
      assert.equal(answer.status, 403, `${message}: ${JSON.stringify(answer.body)}`);
      assert.match(answer.body.error.message, /does not have CreateAccess/);
    }
    assert.match(await batch({ x_name: 'batch' }), /HTTP\/1\.1 403[\s\S]*does not have CreateAccess/);
    const nested = { x_name: 'line of the team', ...org.bind('T'), x_orderid: { x_name: 'nested' } };
    const deep = await org.as('POST', 'x_lines', nested);
    org.refused(deep, 'Create', EMPTY);
    assert.equal(org.rows().length, count, 'no form leaves a row');

    assert.match(await batch({ x_name: 'batch', ...org.bind('T') }), /HTTP\/1\.1 204/);
    const upserted = await org.as('PATCH', `x_orders(${id})`, { x_name: 'upsert', ...org.bind('T') });
    assert.equal(upserted.status, 204, JSON.stringify(upserted.body));
    const Targets = [typed({ x_name: 'bulk', ...org.bind('T') })];
    assert.equal((await org.as('POST', `x_orders/${CRM}.CreateMultiple`, { Targets })).status, 200);
    assert.equal(org.rows().length, count + 3);
  });

  // @test-kind security: the recorded refusal holds for the Organization service
  test('is refused by SOAP Create and Assign as well', async () => {
    const team = `<b:value i:type="a:EntityReference"><a:Id>${org.teamid}</a:Id><a:LogicalName>team</a:LogicalName></b:value>`;
    const user = team.replace(org.teamid, org.uid.member).replace('>team<', '>systemuser<');
    const pair = (key, value) =>
      `<a:KeyValuePairOfstringanyType><b:key>${key}</b:key>${value}</a:KeyValuePairOfstringanyType>`;
    const send = async (body) => {
      const response = await fetch(`${org.api.origin}/XRMServices/2011/Organization.svc/web`, {
        method: 'POST',
        headers: { authorization: `Bearer ${org.tokens.member}`, 'content-type': 'text/xml; charset=utf-8' },
        body: envelope(body),
      });
      return response.text();
    };
    const soapCreate = (owner = '') =>
      send(
        `<Create xmlns="${NS.svc}"><entity><a:Attributes>${pair('x_name', '<b:value i:type="c:string">soap</b:value>')}${owner}</a:Attributes>` +
          `<a:Id>${EMPTY}</a:Id><a:LogicalName>x_order</a:LogicalName></entity></Create>`,
      );
    const soapAssign = (id) =>
      send(
        `<Execute xmlns="${NS.svc}"><request i:type="a:AssignRequest"><a:Parameters>` +
          pair(
            'Target',
            `<b:value i:type="a:EntityReference"><a:Id>${id}</a:Id><a:LogicalName>x_order</a:LogicalName></b:value>`,
          ) +
          `${pair('Assignee', user)}</a:Parameters><a:RequestName>Assign</a:RequestName></request></Execute>`,
      );
    const count = org.rows().length;
    assert.match(await soapCreate(), /does not have CreateAccess/);
    assert.equal(org.rows().length, count);
    assert.match(await soapCreate(pair('ownerid', team)), /<svc:CreateResult /);
    assert.equal(org.ownerOf(org.rows().at(-1).x_orderid), 'T');
    const id = await org.order('soap assign', org.paths.T);
    assert.match(await soapAssign(id), /AssignResponse/);
    assert.equal(org.ownerOf(id), 'member');
    const kept = await org.order('soap assign', org.paths.admin);
    assert.match(await soapAssign(kept), /does not have ReadAccess/);
    assert.equal(org.ownerOf(kept), 'admin');
  });

  // @test-kind security: the recorded refusals hold for the service of a plug-in that runs as the member
  test('is refused by the service of a plug-in as well', async () => {
    const reference = (logicalName, id) => ({ $type: 'EntityReference', logicalName, id, name: null });
    const entity = (attributes, id = EMPTY) => ({ $type: 'Entity', logicalName: 'x_order', id, attributes });
    const service = (method, ...args) =>
      org.store.withOperationContext(() =>
        dispatchSdkCall({
          store: org.store,
          profile: { userId: org.uid.admin, evidence: 'Invented run-as step', grants: [] },
          invokingUserId: org.uid.admin,
          initiatingUserId: org.uid.admin,
          message: { method, userId: org.uid.member, arguments: args },
        }),
      );
    const execute = (requestName, values) =>
      service('Execute', {
        $type: 'OrganizationRequest',
        requestName,
        parameters: { $type: 'ParameterCollection', values },
      });
    const bulk = (...entities) =>
      execute('CreateMultiple', { Targets: { $type: 'EntityCollection', entityName: 'x_order', entities } });
    const denied = (right) => (error) =>
      error.details?.innerCode === '0x80048306' && error.message.includes(`does not have ${right}Access`);
    const ours = { x_name: 'plug-in', ownerid: reference('team', org.teamid) };
    const mine = { ownerid: reference('systemuser', org.uid.member) };

    const count = org.rows().length;
    assert.throws(() => service('Create', entity({ x_name: 'plug-in' })), denied('Create'));
    assert.throws(() => execute('Create', { Target: entity({ x_name: 'plug-in' }) }), denied('Create'));
    assert.throws(
      () => execute('Upsert', { Target: entity({ x_name: 'u' }, '11111111-2222-4333-8444-555555555503') }),
      denied('Create'),
    );
    assert.throws(() => bulk(entity(ours), entity({ x_name: 'plug-in' })), denied('Create'));
    assert.equal(org.rows().length, count);

    service('Create', entity(ours));
    const { x_orderid } = org.rows().at(-1);
    assert.equal(org.ownerOf(x_orderid), 'T');
    const give = (id) => execute('Assign', { Target: reference('x_order', id), Assignee: mine.ownerid });
    const foreign = await org.order('foreign', org.paths.admin);
    assert.throws(() => service('Update', entity(mine, foreign)), denied('Write'));
    assert.throws(() => give(foreign), denied('Read'));
    assert.equal(org.ownerOf(foreign), 'admin');
    service('Update', entity(mine, x_orderid));
    assert.equal(org.ownerOf(x_orderid), 'member');
    bulk(entity(ours));
    assert.equal(org.rows().length, count + 3);
    const other = org.rows().at(-1).x_orderid;
    give(other);
    assert.equal(org.ownerOf(other), 'member');
  });

  // @test-kind contract: Learn "Event framework": PreValidation precedes the security checks, so the owner it leaves is the one checked
  test('is checked after PreValidation, on the owner those steps leave', async () => {
    const team = { id: org.teamid, logical_name: 'team' };
    const seen = [];
    const step = (owner) => (context) => {
      if (context.operation !== 'create') return;
      seen.push(context.stage);
      if (context.stage === 10 && owner) context.target.ownerid = owner;
    };
    org.refused(await during(step(null), () => create({ x_name: 'steps' })), 'Create', EMPTY);
    assert.deepEqual(seen, [10]);
    const given = await during(step(team), () => create({ x_name: 'steps' }));
    assert.equal(given.status, 204, JSON.stringify(given.body));
    assert.equal(org.ownerOf(org.rows().at(-1).x_orderid), 'T');
    const taken = { id: org.uid.member, logical_name: 'systemuser' };
    const refused = await during(step(taken), () => create({ x_name: 'steps', ...org.bind('T') }));
    org.refused(refused, 'Create', EMPTY);

    const count = org.rows().length;
    const Targets = [{ '@odata.type': `${CRM}.x_order`, x_name: 'steps' }];
    const bulk = await during(step(null), () => org.as('POST', `x_orders/${CRM}.CreateMultiple`, { Targets }));
    assert.equal(bulk.status, 403, JSON.stringify(bulk.body));
    const service = () =>
      org.store.withOperationContext(() =>
        dispatchSdkCall({
          store: org.store,
          profile: { userId: org.uid.member, evidence: 'Invented run-as step', grants: [] },
          message: {
            method: 'Create',
            userId: org.uid.member,
            arguments: [{ $type: 'Entity', logicalName: 'x_order', id: EMPTY, attributes: { x_name: 'steps' } }],
          },
        }),
      );
    await assert.rejects(
      during(step(null), async () => service()),
      /does not have CreateAccess/,
    );
    assert.equal(org.rows().length, count);
    await during(step(team), async () => service());
    assert.equal(org.ownerOf(org.rows().at(-1).x_orderid), 'T');
  });

  // @test-kind security: an administrator who impersonates the member gets the member's refusal
  test('is refused under impersonation as well', async () => {
    const headers = { ...plain, MSCRMCallerID: org.uid.member };
    org.refused(await org.call('admin', 'POST', 'x_orders', { x_name: 'as member' }, headers), 'Create', EMPTY);
    const ours = await org.call('admin', 'POST', 'x_orders', { x_name: 'as member', ...org.bind('T') }, headers);
    assert.equal(ours.status, 204, JSON.stringify(ours.body));
  });
});
