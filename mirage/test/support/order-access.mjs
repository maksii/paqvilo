// The Dataverse API over one user-owned table (x_order) for applications with the given roles, for suites about row access.
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../../lib/data.mjs';
import { dataverseSettings } from '../../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../../lib/dataverse-api.mjs';
import { testSigningKey } from './signed-in-dataverse.mjs';
import { createScheduler } from '../../lib/runtime-clock.mjs';

const SECRET_VAR = 'PAQVILO_ROW_ACCESS_SECRET';
/** An application registration; n is the last digit of its id. */
export const accessApplication = (n, displayName, roles) => ({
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
  dataverseMetadata: { schemaName: 'x_order', labels: { DisplayName: { 1033: 'x order' } } },
  fields: { x_name: field('nvarchar'), x_region: field('nvarchar'), ownerid: field('owner') },
};

/**
 * The API over x_order for the given applications: call(who, method, route, value, headers), and each one's user row.
 * With `manual` the system jobs wait for `store.scheduler.runDue()`; `saved` is the state of an API that stopped.
 */
export async function startOrderAccess(applications, tables = {}, { tls, mappings = {}, manual = false, saved } = {}) {
  const previous = process.env[SECRET_VAR];
  process.env[SECRET_VAR] = 'invented-row-access-secret';
  const state = saved ?? emptyState();
  if (!saved) {
    Object.assign(state.mappings, { x_order: structuredClone(orders) }, structuredClone(mappings));
    Object.assign(state.tables, { x_order: [] }, structuredClone(tables));
  }
  const store = await new DataStore({ state }).init();
  if (manual) store.scheduler = createScheduler({ manual: true });
  const api = await startDataverseApi({
    store,
    settings: dataverseSettings({ enabled: true, applications }),
    ...(tls ? { tls } : {}),
    log: () => {},
    signingKey: testSigningKey(),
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
  return { store, api, call, people, tokens, close };
}

const RIGHTS = ['Read', 'Write', 'Create', 'Append', 'AppendTo', 'Assign', 'Share', 'Delete'];
export const CRM = 'Microsoft.Dynamics.CRM';

/**
 * The same API for people who start without a role, except `admin` (System Administrator), with short forms of the
 * administrator's work: units, roles, teams, rows and shares.
 */
export async function startOrderPeople(names, options) {
  const applications = names.map((name, index) =>
    accessApplication(index, name, name === 'admin' ? ['System Administrator'] : []),
  );
  const { api, store, call, people, tokens, close } = await startOrderAccess(applications, {}, options);
  const must = async (...request) => {
    const answer = await call('admin', ...request);
    assert.ok(answer.status < 300, `${request[1]}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const uid = Object.fromEntries(Object.entries(people).map(([name, user]) => [name, user.systemuserid]));
  const root = people.admin._businessunitid_value;
  const link = (path) => ({ '@odata.id': `${api.origin}/api/data/v9.2/${path}` });
  const unit = async (name, parent = root) =>
    (await must('POST', 'businessunits', { name, 'parentbusinessunitid@odata.bind': `/businessunits(${parent})` }))
      .businessunitid;
  const role = async (
    name,
    depth,
    { rights = RIGHTS, in: home = root, isinherited = 1, extra = [], extraDepth = 'Global' } = {},
  ) => {
    const bind = { 'businessunitid@odata.bind': `/businessunits(${home})` };
    const { roleid } = await must('POST', 'roles', { name, isinherited, ...bind });
    const Privileges = [];
    for (const privilege of [...rights.map((right) => `prv${right}x_order`), ...extra]) {
      const found = await must('GET', `privileges?$select=privilegeid&$filter=name eq '${privilege}'`);
      const Depth = extra.includes(privilege) ? extraDepth : depth;
      Privileges.push({ PrivilegeId: found.value[0].privilegeid, Depth, BusinessUnitId: home });
    }
    await must('POST', `roles(${roleid})/${CRM}.AddPrivilegesRole`, { Privileges });
    return roleid;
  };
  const assign = (who, roleid) =>
    must('POST', `systemusers(${uid[who]})/systemuserroles_association/$ref`, link(`roles(${roleid})`));
  const team = async (name, members, roleid, home = root) => {
    const bind = { 'businessunitid@odata.bind': `/businessunits(${home})` };
    const { teamid } = await must('POST', 'teams', { name, teamtype: 0, ...bind });
    if (roleid) await must('POST', `teams(${teamid})/teamroles_association/$ref`, link(`roles(${roleid})`));
    const Members = members.map((who) => ({ '@odata.type': `${CRM}.systemuser`, systemuserid: uid[who] }));
    await must('POST', `teams(${teamid})/${CRM}.AddMembersTeam`, { Members });
    return teamid;
  };
  const order = async (x_name, owner) =>
    (await must('POST', 'x_orders', { x_name, 'ownerid@odata.bind': `/${owner}` })).x_orderid;
  const list = async (who, headers) => {
    const answer = await call(who, 'GET', 'x_orders?$select=x_name', undefined, headers);
    return answer.status === 200 ? answer.body.value.map((row) => row.x_name).sort() : answer.status;
  };
  const access = async (principal, row) => {
    const target = encodeURIComponent(JSON.stringify({ '@odata.id': `x_orders(${row})` }));
    const answer = await must('GET', `${principal}/${CRM}.RetrievePrincipalAccess(Target=@t)?@t=${target}`);
    return answer.AccessRights;
  };
  const share = (row, type, principal, AccessMask) =>
    must('POST', 'GrantAccess', {
      Target: { '@odata.type': `${CRM}.x_order`, x_orderid: row },
      PrincipalAccess: { AccessMask, Principal: { '@odata.type': `${CRM}.${type}`, [`${type}id`]: principal } },
    });
  return { api, store, call, tokens, must, uid, root, unit, role, assign, team, order, list, access, share, close };
}
