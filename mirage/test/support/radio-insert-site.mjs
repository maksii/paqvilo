// A basic form (/) that inserts into an invented ticket table and shows its choice and two-option columns as radio
// buttons: choices with and without a column default, two-option columns with and without an exported one.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../../testing/owned-fixture.mjs';

const TWO_OPTION_RADIO = '67fac785-cd58-4f9f-abb3-4b7ddc6ed5ed';
const VERTICAL = 100000000;
const HORIZONTAL = 100000001;

const choice = (name, label, style, extra = {}) => ({
  field: {
    name,
    label,
    dataverseType: 'picklist',
    options: [
      { value: 1, label: 'Low' },
      { value: 2, label: 'Middle' },
      { value: 3, label: 'High' },
    ],
    ...extra,
  },
  style,
});
const twoOptions = (name, label, extra = {}) => ({
  field: { name, label, dataverseType: 'boolean', type: 'boolean', controlClassId: TWO_OPTION_RADIO, ...extra },
});

export const COLUMNS = [
  choice('x_priority', 'Priority', VERTICAL),
  choice('x_impact', 'Impact', VERTICAL, { defaultValue: 2 }),
  choice('x_channel', 'Channel', HORIZONTAL),
  twoOptions('x_urgent', 'Urgent', { defaultValue: false }),
  twoOptions('x_express', 'Express', { defaultValue: true }),
  twoOptions('x_billable', 'Billable'),
];
export const REQUIRED_COLUMNS = [
  choice('x_reason', 'Reason', VERTICAL, { required: true }),
  choice('x_queue', 'Queue', VERTICAL, { required: true, defaultValue: 2 }),
  twoOptions('x_confirmed', 'Confirmed', { required: true, defaultValue: false }),
];

export async function radioInsertSite(t, { bootstrap5, columns = COLUMNS }) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'radio-insert-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const files = {
    'website.yml': 'adx_websiteid: site\nadx_name: Invented tickets',
    'sitesetting.yml': `- adx_name: Site/BootstrapV5Enabled\n  adx_value: "${bootstrap5}"`,
    'home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: t',
    't.pagetemplate.yml': 'adx_pagetemplateid: t\nadx_webtemplateid: t\nadx_usewebsiteheaderandfooter: true',
    't.webtemplate.yml': 'adx_webtemplateid: t\nadx_name: t',
    't.webtemplate.source.html':
      '<!doctype html><html><head></head><body><form id="liquid_form">{% entityform name: "Ticket" %}</form></body></html>',
    'Ticket.basicform.yml':
      'adx_entityformid: ticket\nadx_name: Ticket\nadx_mode: 100000000\nadx_successmessage: Ticket received',
  };
  for (const { field, style } of columns)
    if (style)
      files[`${field.name}.basicformmetadata.yml`] =
        `adx_entityformmetadataid: ${field.name}\nadx_entityform: ticket\nadx_type: 100000000\nadx_attributelogicalname: ${field.name}\nadx_controlstyle: ${style}`;
  for (const [name, source] of Object.entries(files)) await fs.writeFile(path.join(root, name), source);
  const fields = [{ name: 'x_name', label: 'Name' }, ...columns.map((column) => column.field)];
  // A tab and a section, so the cells are table cells as on an exported form.
  const rows = fields.map((field) => [{ name: field.name }]);
  const layout = [{ name: 'general', columns: [{ sections: [{ name: 'details', rows }] }] }];
  const app = await createSimulator({
    sourceDir: root,
    port: 0,
    watch: false,
    initial: {
      version: 1,
      mappings: { x_ticket: { entitySet: 'x_tickets', idColumn: 'x_ticketid', nameColumn: 'x_name' } },
      tables: { x_ticket: [] },
      permissions: [],
      settings: { permissionMode: 'permissive' },
      simulator: {
        mode: 'local',
        pageMode: 'local',
        identity: { roles: [] },
        live: {},
        endpoints: [],
        componentSchemas: {
          ticket: { entity: 'x_ticket', fields, layout },
        },
      },
    },
  });
  ownedFixture(t).add(() => app.close());
  return { app, tickets: () => app.store.snapshot().tables.x_ticket };
}
