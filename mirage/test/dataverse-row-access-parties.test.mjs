// @test-kind security: a row is reachable only when every party of the request reaches it, and a record filter never widens a grant
// Row access through shares under impersonation, and through team roles narrowed by a record filter. Invented tables,
// applications and loopback only.
import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';

const SECRET_VAR = 'PAQVILO_ROW_ACCESS_SECRET';
const id = (n) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const app = (n, displayName, roles) => ({
  appId: `22222222-2222-4222-8222-22222222222${n}`,
  displayName,
  secretEnvironmentVariable: SECRET_VAR,
  roles,
});
const field = (dataverseType, more = {}) => ({ dataverseType, ...more });
const orders = {
  logicalName: 'x_order',
  entitySet: 'x_orders',
  idColumn: 'x_orderid',
  nameColumn: 'x_name',
  ownership: 'UserOwned',
  fields: { x_name: field('nvarchar'), x_region: field('nvarchar'), ownerid: field('owner') },
};

// The API over x_order for the given applications: call(who, method, route, value, headers), and each one's user id.
async function start(applications, tables = {}) {
  const previous = process.env[SECRET_VAR];
  process.env[SECRET_VAR] = 'invented-row-access-secret';
  const state = emptyState();
  state.mappings.x_order = structuredClone(orders);
  Object.assign(state.tables, { x_order: [] }, structuredClone(tables));
  const store = await new DataStore({ state }).init();
  const api = await startDataverseApi({
    store,
    settings: dataverseSettings({ enabled: true, applications }),
    log: () => {},
  });
  const tokens = {};
  for (const { appId, displayName } of applications) {
    const response = await fetch(`${api.origin}/${api.tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: appId,
        client_secret: process.env[SECRET_VAR],
        scope: `${api.origin}/.default`,
      }),
    });
    tokens[displayName] = (await response.json()).access_token;
  }
  const call = async (who, method, route, value, headers = {}) => {
    const response = await fetch(`${api.origin}/api/data/v9.2/${route}`, {
      method,
      headers: {
        authorization: `Bearer ${tokens[who]}`,
        prefer: 'return=representation',
        ...(value === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const users = await call('admin', 'GET', 'systemusers?$select=fullname,systemuserid,_businessunitid_value');
  const people = Object.fromEntries(users.body.value.map((user) => [user.fullname, user]));
  const close = async () => {
    await api.close();
    if (previous === undefined) delete process.env[SECRET_VAR];
    else process.env[SECRET_VAR] = previous;
  };
  return { store, api, call, people, close };
}

// Adds one privilege to a role, as a copy of a grant the role table already holds.
const grantPrivilege = ({ store }, roleId, privilege, more) =>
  store.transact(() => {
    const { roleprivileges, privilege: privileges } = store.state.tables;
    const sample = roleprivileges[0];
    const like = (value, ref) => (value?.id === undefined ? ref : { ...value, id: ref });
    const row = privileges.find((item) => String(item.name).toLowerCase() === privilege.toLowerCase());
    assert.ok(row, `the ${privilege} privilege exists`);
    roleprivileges.push({
      ...sample,
      roleprivilegeid: id(900 + roleprivileges.length),
      roleid: like(sample.roleid, roleId),
      privilegeid: like(sample.privilegeid, row.privilegeid),
      ...more,
    });
  });

describe('a share under impersonation', () => {
  let org;
  let caller;
  let target;
  const rows = {};
  before(async () => {
    org = await start([
      app(1, 'admin', ['System Administrator']),
      app(2, 'delegate', ['Basic User']),
      app(3, 'target', ['Basic User']),
    ]);
    [caller, target] = ['delegate', 'target'].map((name) => org.people[name].systemuserid);
    const role = org.store.state.tables.role.find((row) => row.name === 'Basic User');
    await grantPrivilege(org, role.roleid, 'prvActOnBehalfOfAnotherUser', { privilegedepthmask: 8 });
    const teamBody = {
      name: 'Shared team',
      teamtype: 0,
      'businessunitid@odata.bind': `/businessunits(${org.people.target._businessunitid_value})`,
      'administratorid@odata.bind': `/systemusers(${target})`,
    };
    const team = (await org.call('admin', 'POST', 'teams', teamBody)).body.teamid;
    const member = await org.call('admin', 'POST', `teams(${team})/teammembership_association/$ref`, {
      '@odata.id': `${org.api.origin}/api/data/v9.2/systemusers(${target})`,
    });
    assert.ok(member.status < 300, JSON.stringify(member.body));
    const users = (...ids) => ids.map((systemuserid) => ['systemuser', { systemuserid }]);
    for (const [name, owner, shares, rights] of [
      ['shared with the target', null, users(target)],
      ['shared with the caller', null, users(caller)],
      ['shared with both', null, users(caller, target)],
      ['owned by the target, shared with the caller', target, users(caller)],
      ['owned by the caller, shared with the target', caller, users(target)],
      ['shared with the caller and the team of the target', null, [...users(caller), ['team', { teamid: team }]]],
      ['shared with the team of the target', null, [['team', { teamid: team }]]],
      ['read only', null, users(caller, target), 'ReadAccess'],
    ]) {
      const bind = owner ? { 'ownerid@odata.bind': `/systemusers(${owner})` } : {};
      rows[name] = (await org.call('admin', 'POST', 'x_orders', { x_name: name, ...bind })).body.x_orderid;
      for (const [type, key] of shares) await share('admin', rows[name], type, key, rights);
    }
  });
  after(() => org?.close());

  const share = async (who, row, type, key, rights = 'ReadAccess, WriteAccess, DeleteAccess, ShareAccess', headers) => {
    const answer = await org.call(
      who,
      'POST',
      'GrantAccess',
      {
        Target: { '@odata.type': 'Microsoft.Dynamics.CRM.x_order', x_orderid: row },
        PrincipalAccess: { Principal: { '@odata.type': `Microsoft.Dynamics.CRM.${type}`, ...key }, AccessMask: rights },
      },
      headers,
    );
    if (who === 'admin') assert.ok(answer.status < 300, JSON.stringify(answer.body));
    return answer;
  };
  const asTarget = () => ({ MSCRMCallerID: target });
  const REACHED = [
    'shared with both',
    'owned by the target, shared with the caller',
    'owned by the caller, shared with the target',
    'shared with the caller and the team of the target',
    'read only',
  ];
  const REFUSED = ['shared with the target', 'shared with the caller', 'shared with the team of the target'];

  test('a list holds the rows both users reach', async () => {
    const answer = await org.call('delegate', 'GET', 'x_orders?$select=x_name', undefined, asTarget());
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body.value.map((row) => row.x_name).sort(), [...REACHED].sort());
  });

  test('a read of one row needs both users, and the refusal names the impersonated one', async () => {
    for (const name of [...REACHED, ...REFUSED]) {
      const route = `x_orders(${rows[name]})?$select=x_name`;
      const answer = await org.call('delegate', 'GET', route, undefined, asTarget());
      assert.equal(answer.status, REACHED.includes(name) ? 200 : 403, name);
      if (answer.status === 403) assert.match(answer.body.error.message, new RegExp(target, 'i'), name);
    }
  });

  test('update, share and delete need the right for both users', async () => {
    const update = (name) => org.call('delegate', 'PATCH', `x_orders(${rows[name]})`, { x_region: 'west' }, asTarget());
    for (const name of [...REFUSED, 'read only']) {
      assert.equal((await update(name)).status, 403, name);
      const shared = await share(
        'delegate',
        rows[name],
        'systemuser',
        { systemuserid: caller },
        'ReadAccess',
        asTarget(),
      );
      assert.equal(shared.status, 403, name);
      assert.equal(
        (await org.call('delegate', 'DELETE', `x_orders(${rows[name]})`, undefined, asTarget())).status,
        403,
        name,
      );
    }
    assert.ok((await update('shared with both')).status < 300);
    assert.equal(
      org.store.state.tables.x_order.length,
      REACHED.length + REFUSED.length,
      'no refused delete removed a row',
    );
  });

  test('without impersonation a share alone is enough, and an administrator adds no limit', async () => {
    const list = async (who, headers) =>
      (await org.call(who, 'GET', 'x_orders?$select=x_name', undefined, headers)).body.value.map((row) => row.x_name);
    assert.ok((await list('target')).includes('shared with the target'));
    assert.ok(!(await list('target')).includes('shared with the caller'));
    assert.ok((await list('admin', asTarget())).includes('shared with the target'));
    assert.ok(!(await list('admin', asTarget())).includes('shared with the caller'));
  });
});

describe('a team role with a record filter', () => {
  const FILTER = id(701);
  const south = `<fetch><entity name="x_order"><filter><condition attribute="x_region" operator="eq" value="south"/></filter></entity></fetch>`;
  let org;
  let team;
  let role;
  before(async () => {
    org = await start([app(1, 'admin', ['System Administrator']), app(4, 'member', [])], {
      x_order: [
        { x_orderid: id(1), x_name: 'team south', x_region: 'south' },
        { x_orderid: id(2), x_name: 'team north', x_region: 'north' },
        { x_orderid: id(3), x_name: 'member south', x_region: 'south' },
        { x_orderid: id(4), x_name: 'other south', x_region: 'south' },
      ],
      recordfilter: [{ recordfilterid: FILTER, fetchxml: south }],
    });
    const { systemuserid, _businessunitid_value: unit } = org.people.member;
    const unitBind = { 'businessunitid@odata.bind': `/businessunits(${unit})` };
    role = (await org.call('admin', 'POST', 'roles', { name: 'Filtered', isinherited: 0, ...unitBind })).body.roleid;
    team = (
      await org.call('admin', 'POST', 'teams', {
        name: 'Filtered team',
        teamtype: 0,
        ...unitBind,
        'administratorid@odata.bind': `/systemusers(${systemuserid})`,
      })
    ).body.teamid;
    for (const right of ['Read', 'Write'])
      await grantPrivilege(org, role, `prv${right}x_order`, {
        privilegedepthmask: 16,
        recordfilterid: { id: FILTER, logical_name: 'recordfilter' },
      });
    const root = `${org.api.origin}/api/data/v9.2`;
    for (const [relationship, target] of [
      ['teamroles_association', `roles(${role})`],
      ['teammembership_association', `systemusers(${systemuserid})`],
    ]) {
      const body = { '@odata.id': `${root}/${target}` };
      const answer = await org.call('admin', 'POST', `teams(${team})/${relationship}/$ref`, body);
      assert.ok(answer.status < 300, JSON.stringify(answer.body));
    }
    for (const [row, owner] of [
      [1, `teams(${team})`],
      [2, `teams(${team})`],
      [3, `systemusers(${systemuserid})`],
    ]) {
      const answer = await org.call('admin', 'PATCH', `x_orders(${id(row)})`, { 'ownerid@odata.bind': `/${owner}` });
      assert.ok(answer.status < 300, JSON.stringify(answer.body));
    }
  });
  after(() => org?.close());

  const visible = async () => {
    const answer = await org.call('member', 'GET', 'x_orders?$select=x_name');
    return answer.status === 200 ? answer.body.value.map((row) => row.x_name).sort() : answer.status;
  };

  test('team privileges only: a member reaches the rows of the team that the filter admits', async () => {
    assert.deepEqual(await visible(), ['team south']);
    for (const [row, status] of [
      [1, 200],
      [2, 403],
      [3, 403],
      [4, 403],
    ]) {
      assert.equal((await org.call('member', 'GET', `x_orders(${id(row)})?$select=x_name`)).status, status, id(row));
      const update = await org.call('member', 'PATCH', `x_orders(${id(row)})`, {
        x_name: org.store.tableRows('x_order')[row - 1].x_name,
      });
      assert.equal(update.status, status, `update ${id(row)}`);
    }
  });

  test('RetrievePrincipalAccess reports the same rows', async () => {
    const access = async (row) => {
      const target = encodeURIComponent(JSON.stringify({ '@odata.id': `x_orders(${id(row)})` }));
      const user = `systemusers(${org.people.member.systemuserid})`;
      const answer = await org.call(
        'admin',
        'GET',
        `${user}/Microsoft.Dynamics.CRM.RetrievePrincipalAccess(Target=@t)?@t=${target}`,
      );
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      return answer.body.AccessRights.split(', ').filter((right) => /Read|Write/.test(right));
    };
    assert.deepEqual((await access(1)).sort(), ['ReadAccess', 'WriteAccess']);
    for (const row of [2, 3, 4]) assert.deepEqual(await access(row), [], id(row));
  });

  test('inherited privileges reach every row the filter admits', async () => {
    assert.ok((await org.call('admin', 'PATCH', `roles(${role})`, { isinherited: 1 })).status < 300);
    assert.deepEqual(await visible(), ['member south', 'other south', 'team south']);
    assert.ok((await org.call('admin', 'PATCH', `roles(${role})`, { isinherited: 0 })).status < 300);
    assert.deepEqual(await visible(), ['team south']);
  });

  test('a missing filter admits nothing', async () => {
    const saved = structuredClone(org.store.state.tables.recordfilter);
    await org.store.transact(() => {
      org.store.state.tables.recordfilter = [];
    });
    const seen = await visible();
    await org.store.transact(() => {
      org.store.state.tables.recordfilter = saved;
    });
    assert.deepEqual(seen, []);
  });
});
