import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../../server.mjs';
import { nativeFormControlIds } from '../../lib/native-postback.mjs';
import { signInHeaders } from '../../testing/session.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../../testing/owned-fixture.mjs';

/** An invented row id: one repeated hexadecimal digit names the table, the number the row. */
export const rowId = (table, number) => `${String(table).repeat(8)}-0000-4000-8000-${String(number).padStart(12, '0')}`;
export const CONTACT = rowId('c', 1);
export const OTHER_CONTACT = rowId('c', 2);

const TEXT = { dataverseType: 'nvarchar', maxLength: 100 };
const TABLES = ['x_customer', 'x_tag', 'x_ticket', 'contact', 'annotation'];

const initialState = () => ({
  version: 1,
  mappings: {
    x_customer: {
      entitySet: 'x_customers',
      idColumn: 'x_customerid',
      nameColumn: 'x_name',
      fields: { x_name: TEXT },
      relationships: {
        x_customer_tickets: {
          entity: 'x_ticket',
          from: 'x_customerid',
          to: 'x_customerref',
          many: true,
          schemaName: 'x_customer_tickets',
        },
        x_customer_tag: {
          entity: 'x_tag',
          from: 'x_customerid',
          to: 'x_tagid',
          many: true,
          type: 'many-to-many',
          schemaName: 'x_customer_tag',
          intersect: { entity: 'x_customer_x_tag', from: 'x_customerid', to: 'x_tagid' },
        },
      },
    },
    x_tag: { entitySet: 'x_tags', idColumn: 'x_tagid', nameColumn: 'x_name', fields: { x_name: TEXT } },
    x_customer_x_tag: {
      entitySet: 'x_customer_x_tagset',
      idColumn: 'x_customer_x_tagid',
      intersect: true,
      fields: { x_customerid: { dataverseType: 'uniqueidentifier' }, x_tagid: { dataverseType: 'uniqueidentifier' } },
    },
    x_ticket: {
      entitySet: 'x_tickets',
      idColumn: 'x_ticketid',
      nameColumn: 'x_name',
      fields: {
        x_name: TEXT,
        x_count: { dataverseType: 'int' },
        x_second: { dataverseType: 'int' },
        x_amount: { dataverseType: 'money' },
        x_flag: { dataverseType: 'boolean' },
        x_other: { dataverseType: 'boolean' },
        x_day: { dataverseType: 'datetime', dateTimeBehavior: 'DateOnly', format: 'DateOnly' },
        x_when: { dataverseType: 'datetime', dateTimeBehavior: 'UserLocal' },
        x_customerref: { dataverseType: 'lookup', targets: ['x_customer'] },
        x_party: { dataverseType: 'customer', targets: ['x_customer', 'contact'] },
        x_doc: { dataverseType: 'file' },
        x_photo: { dataverseType: 'image' },
      },
      relationships: {
        x_customerref: {
          entity: 'x_customer',
          from: 'x_customerref',
          to: 'x_customerid',
          many: false,
          schemaName: 'x_customer_tickets',
        },
        x_party_customer: {
          entity: 'x_customer',
          from: 'x_party',
          to: 'x_customerid',
          many: false,
          schemaName: 'x_customer_party',
        },
        x_party_contact: {
          entity: 'contact',
          from: 'x_party',
          to: 'contactid',
          many: false,
          schemaName: 'x_contact_party',
        },
      },
    },
    contact: {
      entitySet: 'contacts',
      idColumn: 'contactid',
      nameColumn: 'fullname',
      fields: { fullname: TEXT, emailaddress1: TEXT },
    },
    annotation: { entitySet: 'annotations', idColumn: 'annotationid', nameColumn: 'subject' },
  },
  tables: {
    x_customer: [
      { x_customerid: rowId('a', 1), x_name: 'Contoso' },
      { x_customerid: rowId('a', 2), x_name: 'Fabrikam' },
    ],
    x_tag: [1, 2, 3].map((number) => ({ x_tagid: rowId('b', number), x_name: `Tag ${number}` })),
    x_customer_x_tag: [],
    x_ticket: [1, 2].map((number) => ({
      x_ticketid: rowId('d', number),
      x_name: `Ticket ${number}`,
      x_customerref: { id: rowId('a', number), logical_name: 'x_customer' },
    })),
    contact: [
      { contactid: CONTACT, fullname: 'Ada Example' },
      { contactid: OTHER_CONTACT, fullname: 'Bo Example' },
    ],
    annotation: [],
  },
  settings: { permissionMode: 'enforce' },
  permissions: TABLES.map((entity) => ({
    id: `member-${entity}`,
    entity,
    scope: 'global',
    roles: ['Member'],
    operations: ['read', 'create', 'update', 'delete', 'append', 'appendTo'],
  })),
  simulator: {
    mode: 'local',
    pageMode: 'local',
    identity: { roles: [] },
    live: {},
    endpoints: [],
    componentSchemas: {},
  },
});

const FORM_MODE = { insert: 100000000, edit: 100000001 };
/** The source of an invented basic form of x_ticket; an edit form takes its record from ?id=. */
export const basicForm = (id, mode, extra = '') =>
  [
    `adx_entityformid: ${id}`,
    `adx_name: ${id}`,
    'adx_entityname: x_ticket',
    `adx_mode: ${FORM_MODE[mode]}`,
    'adx_successmessage: Saved',
    ...(mode === 'edit' ? ['adx_entitysourcetype: 756150001', 'adx_recordidquerystringparametername: id'] : []),
    ...(extra ? [extra] : []),
  ].join('\n');
/** The source of one form metadata row of a column. */
export const formMetadata = (id, form, column, extra) =>
  `adx_entityformmetadataid: ${id}\nadx_entityform: ${form}\nadx_type: 100000000\nadx_attributelogicalname: ${column}\n${extra}`;

/**
 * An invented portal with tickets, customers and tags: the home page renders `liquid`, `files` add or replace sources,
 * `schemas` are the forms' schemas and `mutate` changes the initial state. The visitor is a signed-in Member.
 */
export async function ticketSite(
  t,
  { liquid = '', files = {}, schemas = {}, settings = {}, mutate = () => {}, options = {} } = {},
) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'ticket-forms-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const initial = initialState();
  initial.simulator.componentSchemas = schemas;
  mutate(initial);
  const webApi = Object.fromEntries(
    TABLES.flatMap((table) => [
      [`Webapi/${table}/enabled`, 'true'],
      [
        `Webapi/${table}/fields`,
        [
          initial.mappings[table].idColumn,
          ...Object.keys(initial.mappings[table].fields ?? {}),
          ...Object.keys(initial.mappings[table].relationships ?? {}),
        ].join(','),
      ],
    ]),
  );
  const sources = {
    'website.yml': 'adx_websiteid: site\nadx_name: Contoso',
    'Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: template',
    'Main.pagetemplate.yml':
      'adx_pagetemplateid: template\nadx_webtemplateid: main\nadx_usewebsiteheaderandfooter: true',
    'Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'Main.webtemplate.source.html': `<!doctype html><html><body><form id="liquid_form">${liquid}</form></body></html>`,
    'sitesetting.yml': Object.entries({ ...webApi, ...settings })
      .map(([name, value], index) => `- adx_sitesettingid: s${index}\n  adx_name: ${name}\n  adx_value: '${value}'`)
      .join('\n'),
    ...files,
  };
  for (const [name, body] of Object.entries(sources)) await fs.writeFile(path.join(root, name), body);
  const app = await createSimulator({
    sourceDir: root,
    projectRoot: root,
    initial,
    watch: false,
    ...options,
  });
  ownedFixture(t).add(() => app.close());
  const headers = { cookie: signInHeaders(app, CONTACT, { roles: ['Member'] }).cookie, accept: 'text/html' };
  const page = async (route = '/') => (await fetch(app.url + route, { headers })).text();
  /** Submits a form as a browser does; a value may be a string or a { name, type, content } file part. */
  const submit = async (
    form,
    action,
    values,
    { route = '/', multipart = false, extra = [], kind = 'entityform', modal = false } = {},
  ) => {
    const ids = nativeFormControlIds(kind, form, { modal });
    const entries = [
      ['__EVENTTARGET', ids.buttons + action],
      ['__EVENTARGUMENT', ''],
      ['__RequestVerificationToken', app.csrf],
      ...Object.entries(values).map(([name, value]) => [ids.names + name, value]),
      ...extra,
    ];
    const files = entries.some(([, value]) => typeof value === 'object');
    const body = files || multipart ? new FormData() : new URLSearchParams();
    for (const [name, value] of entries)
      if (typeof value === 'object') body.append(name, new Blob([value.content], { type: value.type }), value.name);
      else body.append(name, value);
    const response = await fetch(app.url + route, { method: 'POST', redirect: 'manual', headers, body });
    return { status: response.status, html: await response.text(), location: response.headers.get('location') };
  };
  const api = async (route, method = 'GET', body = undefined) => {
    const response = await fetch(app.url + route, {
      method,
      headers: {
        cookie: headers.cookie,
        accept: 'application/json',
        ...(method === 'GET' ? {} : { __RequestVerificationToken: app.csrf }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, text, json: text.startsWith('{') ? JSON.parse(text) : null };
  };
  // A copy of the one table: a snapshot of the whole state would copy every table of the organization for each read.
  const rows = (table) => app.store.snapshot({ tables: [table] }).tables[table];
  const ticket = (name) => rows('x_ticket').find((row) => row.x_name === name);
  return { app, headers, page, submit, api, rows, ticket };
}
