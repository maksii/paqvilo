// An organization whose caller reads none of the secured lookups from x_part to x_box, one per create and update
// permission, for the tests that write them. Invented schema and values, loopback only.
import { createSelfSignedCertificate } from '../../lib/dataverse-tls.mjs';
import { startSecuredOrganization, APPS } from './secured-reads.mjs';

const id = (n) => `66666666-6666-4666-8666-000000000${n}`;
export const [A, X, K, NEW_BOX, NEW_PART] = [101, 102, 201, 301, 302].map(id);
const CALLER_APP = '66666666-6666-4666-8666-666666666660';
// The four lookups by the caller's permissions: neither, create only, update only, both.
export const RIGHTS = { x_none: [0, 0], x_create: [4, 0], x_update: [0, 4], x_all: [4, 4] };
export const LOOKUPS = Object.keys(RIGHTS);
const secured = (type, targets) => ({
  dataverseType: type,
  targets,
  columnMetadata: { type, isCustomField: true, isSecured: true },
});
const table = (logicalName, entitySet, fields, relationships) => ({
  logicalName,
  entitySet,
  idColumn: `${logicalName}id`,
  nameColumn: 'x_name',
  fields: { x_name: { dataverseType: 'nvarchar' }, ...fields },
  relationships,
});
const byLookup = (value) => Object.fromEntries(LOOKUPS.map((name) => value(name)));
const mappings = {
  x_box: table(
    'x_box',
    'x_boxes',
    {},
    byLookup((name) => [
      `${name}_parts`,
      { entity: 'x_part', from: 'x_boxid', to: name, many: true, schemaName: `x_box_part_${name}`, partner: name },
    ]),
  ),
  x_part: table(
    'x_part',
    'x_parts',
    {
      ...byLookup((name) => [name, secured('lookup', ['x_box'])]),
      x_cust: secured('customer', ['account', 'contact']),
      x_open: { dataverseType: 'lookup', targets: ['account'] },
      x_note: secured('nvarchar'),
    },
    {
      ...byLookup((name) => [
        name,
        {
          entity: 'x_box',
          from: name,
          to: 'x_boxid',
          many: false,
          schemaName: `x_box_part_${name}`,
          partner: `${name}_parts`,
        },
      ]),
      x_cust_account: { entity: 'account', from: 'x_cust', to: 'accountid', many: false },
      x_open: { entity: 'account', from: 'x_open', to: 'accountid', many: false },
    },
  ),
  account: {
    ...table(
      'account',
      'accounts',
      {},
      Object.fromEntries(
        ['x_cust', 'x_open'].map((to) => [`${to}_parts`, { entity: 'x_part', from: 'accountid', to, many: true }]),
      ),
    ),
    nameColumn: 'name',
    fields: { name: { dataverseType: 'nvarchar' } },
  },
};

/** The organization and the caller's user, once start() has run. */
export let organization, user;
/** Starts the organization with a caller that reads none of the secured lookups; envPrefix names its secret variables. */
export async function start(envPrefix) {
  organization = await startSecuredOrganization({
    envPrefix,
    mappings,
    tls: createSelfSignedCertificate(),
    apps: { admin: APPS.admin, caller: { appId: CALLER_APP, role: 'System Customizer' } },
  });
  const { tables } = organization.store.state;
  user = tables.systemuser.find((row) => row.applicationid === CALLER_APP).systemuserid;
  await organization.store.transact(() => {
    const { tables: rows } = organization.store.state;
    const profile = { id: id(901) };
    (rows.fieldsecurityprofile ??= []).push({ fieldsecurityprofileid: profile.id, name: 'Invented' });
    (rows.systemuserprofiles ??= []).push({
      systemuserprofileid: id(902),
      systemuserid: { id: user },
      fieldsecurityprofileid: profile,
    });
    for (const [n, name] of LOOKUPS.entries())
      (rows.fieldpermission ??= []).push({
        fieldpermissionid: id(910 + n),
        fieldsecurityprofileid: profile,
        entityname: 'x_part',
        attributelogicalname: name,
        canread: 0,
        cancreate: RIGHTS[name][0],
        canupdate: RIGHTS[name][1],
        canreadunmasked: 0,
      });
  });
}
export const stop = () => organization?.close();

// The rows of one write: the parents A and X and the child K, whose lookup names `parent`.
export const reset = (lookup, parent) =>
  organization.store.transact(() => {
    const { tables } = organization.store.state;
    tables.x_box = [A, X].map((x_boxid, n) => ({ x_boxid, x_name: 'AX'[n], versionnumber: n + 1 }));
    tables.x_part = [
      { x_partid: K, x_name: 'K', versionnumber: 9, [lookup]: parent ? { id: parent, logical_name: 'x_box' } : null },
    ];
    tables.account = [{ accountid: A, name: 'Contoso', versionnumber: 3, ownerid: { id: user } }];
  });
export const stored = () => {
  const { x_box: boxes, x_part: children } = organization.store.state.tables;
  return { boxes, children, child: children.find((row) => row.x_partid === K) };
};
export const linkOf = (row, lookup) => row[lookup]?.id ?? row[lookup] ?? null;

const refused = (operation, code) => (lookup) => ({
  status: 403,
  code,
  message: `Caller user with Id ${user} does not have ${operation} permissions to a ${lookup} secured field on entity x_part. The requested operation could not be completed.`,
});
export const noUpdate = refused('update', '0x8004f507');
export const noCreate = refused('create', '0x8004f502');
// A Web API write without a Prefer header, as recorded.
export const web = (method, route, body) => async () => {
  const response = await fetch(`${organization.transport.origin}/api/data/v9.2/${route}`, {
    method,
    headers: { authorization: `Bearer ${organization.tokens.caller}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (response.status < 400) return { status: response.status };
  const { code, message } = JSON.parse(text).error;
  return { status: response.status, code, message };
};
