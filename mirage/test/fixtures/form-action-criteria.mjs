import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../../testing/owned-fixture.mjs';

/**
 * A site whose home page is the edit form of one order, with actions (Delete and Deactivate) under one criterion. No
 * form, list or page names the table x_note. `rights` are the table permissions on both tables.
 */
export const [CONTACT, SITE, ORDER, FORM, NOTE] = [1, 2, 3, 4, 5].map((n) => `72000000-0000-4000-8000-00000000000${n}`);
const table = (name) => ({
  entitySet: `${name}s`,
  idColumn: `${name}id`,
  nameColumn: 'x_name',
  // Every column of the table is listed: another one does not exist.
  schemaComplete: true,
  fieldMetadata: {
    x_name: { dataverseType: 'nvarchar' },
    x_contactid: { dataverseType: 'lookup', targets: ['contact'] },
    statecode: {
      dataverseType: 'state',
      states: [
        { value: 0, defaultStatus: 1 },
        { value: 1, defaultStatus: 2 },
      ],
    },
    statuscode: {
      dataverseType: 'status',
      statuses: [
        { value: 1, state: 0 },
        { value: 2, state: 1 },
      ],
    },
  },
});
// The rights of the roles on both tables. An owner reaches the orders of the own contact only: none.
const RIGHTS = [
  { roles: ['Editor'], operations: ['read', 'update', 'delete'], scope: 'global' },
  { roles: ['Reader'], operations: ['read'], scope: 'global' },
  { roles: ['Owner'], operations: ['read', 'update', 'delete'], scope: 'contact', field: 'x_contactid' },
];
export const named = (pattern) =>
  `<filter type="and"><condition attribute="x_name" operator="like" value="${pattern}" /></filter>`;
export const fetchOf = (body, { attributes = '', entity = 'x_order' } = {}) =>
  `<fetch version="1.0" mapping="logical"${attributes}><entity name="${entity}">${body}</entity></fetch>`;
/** `types` are the actions of the form; `state` is the state and the status of the order. */
export async function startOrderForm(
  t,
  criterion,
  { rights = RIGHTS, types = ['DeleteAction', 'DeactivateAction'], state = [0, 1] } = {},
) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'form-action-criteria-'));
  const owned = ownedFixture(t);
  owned.remove(() => fs.rm(root, { recursive: true, force: true }));
  const actions = types.map((Type) => ({
    Type,
    ...(criterion == null ? {} : { FilterCriteria: criterion }),
  }));
  const files = {
    'site/website.yml': `adx_websiteid: ${SITE}\nadx_name: Contoso`,
    'site/websitelanguage.yml':
      '- adx_websitelanguageid: english\n  adx_name: English\n  adx_languagecode: en-US\n  adx_lcid: 1033',
    'site/sitesetting.yml':
      '- adx_sitesettingid: login\n  adx_name: Authentication/ApplicationCookie/LoginPath\n  adx_value: /SignIn',
    'site/webrole.yml':
      '- adx_webroleid: visitors\n  adx_name: Anonymous Users\n  adx_anonymoususersrole: true',
    'site/home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_pagetemplateid: page',
    'site/home.pagetemplate.yml': 'adx_pagetemplateid: page\nadx_webtemplateid: template',
    'site/home.webtemplate.yml': 'adx_webtemplateid: template\nadx_name: Home',
    'site/home.webtemplate.source.html': '{% entityform name: "Order" %}',
    'site/order.basicform.yml': [
      `adx_entityformid: ${FORM}`,
      'adx_name: Order',
      'adx_entityname: x_order',
      'adx_mode: 100000001',
      'adx_settings: |-',
      `  ${JSON.stringify({ Actions: [{ Type: 'SubmitAction' }, ...actions] })}`,
    ].join('\n'),
  };
  for (const [name, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), body);
  }
  const app = await createSimulator({
    sourceDir: path.join(root, 'site'),
    projectRoot: root,
    watch: false,
    initial: {
      mappings: {
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
        x_order: table('x_order'),
        x_note: table('x_note'),
      },
      tables: {
        contact: [{ contactid: CONTACT, fullname: 'Ada' }],
        x_order: [{ x_orderid: ORDER, x_name: 'Row red', statecode: state[0], statuscode: state[1] }],
        x_note: [{ x_noteid: NOTE, x_name: 'Note', statecode: 0, statuscode: 1 }],
      },
      permissions: ['x_order', 'x_note'].flatMap((entity) =>
        rights.map((right) => ({ id: `${entity}-${right.roles[0]}`, entity, ...right })),
      ),
      settings: { permissionMode: 'enforce' },
      simulator: {
        permissionSource: 'configured',
        componentSchemas: {
          [FORM]: { entity: 'x_order', mode: 100000001, fields: [{ name: 'x_name', label: 'Name' }] },
        },
      },
    },
  });
  owned.add(() => app.close());
  return app;
}
