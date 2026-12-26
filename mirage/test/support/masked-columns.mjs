// Set-up shared by the tests of masked columns in queries: boxes and their parts, both with a whole number and a text per
// kind of permission, so one reader covers every kind. Invented schema and values, loopback only.
import { metadataComponentId } from '../../lib/dataverse-metadata.mjs';
import { APPS, startSecuredOrganization } from './secured-reads.mjs';

export const id = (n) => `77777777-7777-4777-8777-000000000${n}`;
const appId = (n) => `88888888-8888-4888-8888-8888888888${n}`;
const column = (dataverseType) => ({ dataverseType });
const secured = (dataverseType) => ({ dataverseType, columnMetadata: { isSecured: true } });

// m, o and u: read with canreadunmasked None, One Record and All Records; r: a rule and no permission; h: neither.
const UNMASKED = { m: 0, o: 1, u: 3 };
export const KINDS = ['m', 'o', 'u', 'r', 'h'];
const RULED = ['m', 'o', 'u', 'r'];
const perKind = (name, value) => Object.fromEntries(KINDS.map((kind) => [`${name}_${kind}`, value]));
const fields = {
  x_name: column('nvarchar'),
  x_group: column('nvarchar'),
  ...perKind('x_whole', secured('int')),
  ...perKind('x_text', secured('nvarchar')),
};
const mappings = {
  x_box: {
    logicalName: 'x_box',
    entitySet: 'x_boxes',
    idColumn: 'x_boxid',
    nameColumn: 'x_name',
    fields: { ...fields, ...perKind('x_rank', secured('int')) },
    relationships: { x_parts: { entity: 'x_part', from: 'x_boxid', to: 'x_box', many: true } },
  },
  x_part: {
    logicalName: 'x_part',
    entitySet: 'x_parts',
    idColumn: 'x_partid',
    nameColumn: 'x_name',
    fields: { ...fields, x_box: { dataverseType: 'lookup', targets: ['x_box'] } },
    relationships: { x_box: { entity: 'x_box', from: 'x_box', to: 'x_boxid', many: false } },
  },
};
export const BOXES = { B1: [500, 'X-5'], B2: [20, 'Y-20'], B3: [30, 'Y-30'] };
export const PARTS = {
  P1: [1234, 'A-123', 'B1', 'a'],
  P2: [99, 'B-45', 'B1', 'a'],
  P3: [7, 'C-6', 'B2', 'a'],
  P4: [null, null, 'B2', 'b'],
  P5: [-12, 'none', 'B3', 'a'],
  P6: [99, 'B-45', 'B2', 'a'],
  P7: [45, 'B-99', 'B1', 'a'],
};
const boxId = (name) => id(100 + Number(name.slice(1)));
export const partId = (name) => id(200 + Number(name.slice(1)));

/** Stores the values of the given boxes and parts, each [whole number, text, ...]. */
export function storeValues({ store }, { boxes = BOXES, parts = PARTS } = {}) {
  return store.transact(() => {
    store.state.tables.x_box = Object.entries(boxes).map(([x_name, [whole, text]]) => ({
      x_boxid: boxId(x_name),
      x_name,
      ...perKind('x_whole', whole),
      ...perKind('x_rank', whole),
      ...perKind('x_text', text),
      statecode: 0,
      statuscode: 1,
    }));
    store.state.tables.x_part = Object.entries(parts).map(([x_name, [whole, text, box, x_group]]) => ({
      x_partid: partId(x_name),
      x_name,
      x_group,
      ...perKind('x_whole', whole),
      ...perKind('x_text', text),
      x_box: { id: boxId(box), logical_name: 'x_box' },
      statecode: 0,
      statuscode: 1,
    }));
  });
}

function storeRules(tables) {
  tables.maskingrule = [{ maskingruleid: id(300), name: 'x_Digits', regularexpression: '[0-9]', maskedcharacter: '*' }];
  tables.attributemaskingrule = [];
  for (const entityname of ['x_box', 'x_part'])
    for (const kind of RULED)
      for (const attributelogicalname of [`x_whole_${kind}`, `x_text_${kind}`, `x_rank_${kind}`]) {
        if (!mappings[entityname].fields[attributelogicalname]) continue;
        tables.attributemaskingrule.push({
          attributemaskingruleid: id(310 + tables.attributemaskingrule.length),
          entityname,
          attributelogicalname,
          maskingruleid: { id: id(300), logical_name: 'maskingrule' },
        });
      }
}

function storePermissions(tables, systemuserid) {
  const profile = { id: id(400) };
  tables.fieldsecurityprofile.push({ fieldsecurityprofileid: profile.id, name: 'Readers' });
  tables.systemuserprofiles.push({
    systemuserprofileid: id(401),
    systemuserid: { id: systemuserid },
    fieldsecurityprofileid: profile,
  });
  let next = 410;
  for (const entityname of ['x_box', 'x_part'])
    for (const [kind, canreadunmasked] of Object.entries(UNMASKED))
      for (const attributelogicalname of [`x_whole_${kind}`, `x_text_${kind}`, `x_rank_${kind}`])
        if (mappings[entityname].fields[attributelogicalname])
          tables.fieldpermission.push({
            fieldpermissionid: id(next++),
            fieldsecurityprofileid: profile,
            entityname,
            attributelogicalname,
            canread: 4,
            cancreate: 0,
            canupdate: 0,
            canreadunmasked,
          });
}

/**
 * Starts the organization with the callers admin, reader (the permissions above) and sharing, who has no permission but a
 * field share of P2 on the columns of the kinds r and h. users: the systemuserid of each caller.
 */
export async function startMaskedOrganization(envPrefix) {
  const apps = {
    admin: APPS.admin,
    reader: { appId: appId('01'), role: 'System Customizer' },
    sharing: { appId: appId('02'), role: 'System Customizer' },
  };
  const organization = await startSecuredOrganization({ envPrefix, apps, mappings });
  const { store } = organization;
  const { tables } = store.state;
  const users = Object.fromEntries(
    Object.entries(apps).map(([name, app]) => [
      name,
      tables.systemuser.find((row) => String(row.applicationid ?? '').toLowerCase() === app.appId).systemuserid,
    ]),
  );
  const { organizationid } = tables.organization[0];
  await storeValues(organization);
  await store.transact(() => {
    storeRules(store.state.tables);
    storePermissions(store.state.tables, users.reader);
    ['x_whole_r', 'x_text_r', 'x_whole_h', 'x_text_h'].forEach((name, index) =>
      store.state.tables.principalobjectattributeaccess.push({
        principalobjectattributeaccessid: id(500 + index),
        objectid: { id: partId('P2'), logical_name: 'x_part' },
        attributeid: metadataComponentId(organizationid, 'attribute', 'x_part', name, store.state.mappings),
        principalid: { id: users.sharing, logical_name: 'systemuser' },
        readaccess: true,
        updateaccess: false,
      }),
    );
  });
  return { ...organization, users };
}
