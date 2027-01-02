// @test-kind observation: a quick view cell and its document on a Bootstrap 3 site, as recorded on a hosted site on 2026-12-31 and 2027-01-01
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderComponent, renderQuickForm } from '../lib/platform.mjs';

const ID = 'd0000000-0000-4000-8000-000000000001';
const VENDOR = 'd0000000-0000-4000-8000-000000000002';
const quickView = {
  type: 'quickform',
  id: 'VendorDetails',
  lookup: 'vendorid',
  entity: 'vendor',
  label: 'Vendor details',
  showLabel: false,
  schema: {
    entity: 'vendor',
    formName: 'Vendor card',
    fields: [
      { name: 'name', label: 'Name', required: true, description: 'The name of the vendor.' },
      { name: 'code', label: 'Code' },
    ],
  },
};
const schemas = {
  gadget: {
    entity: 'gadget',
    fields: [{ name: 'vendorid', label: 'Vendor', type: 'lookup', targets: ['vendor'] }],
    layout: [{ name: 'tab', columns: [{ sections: [{ name: 'main', rows: [[{ name: 'vendorid' }], [quickView]] }] }] }],
  },
};
const portal = (bootstrap5 = false) => ({
  forms: [{ id: 'gadget', name: 'Gadget', mode: 100000001 }],
  records: [],
  pages: [],
  website: { id: 'site' },
  settings: { 'Site/BootstrapV5Enabled': String(bootstrap5) },
});
const store = (vendorid) => ({
  idColumn: (entity) => `${entity}id`,
  resolveMapping: (entity) => ({ entitySet: `${entity}s`, idColumn: `${entity}id`, nameColumn: 'name' }),
  tableRows: () => [],
  query: async () => [],
  get: async (entity) =>
    entity === 'vendor' ? { vendorid: VENDOR, name: 'Contoso', code: 'C-1' } : { gadgetid: ID, vendorid },
});
const cell = async ({ vendor = null, bootstrap5 = false } = {}) => {
  const html = await renderComponent(
    'entityform',
    'Gadget',
    { request: { params: { id: ID } } },
    { portal: portal(bootstrap5), store: store(vendor), schemas },
  );
  return html.match(/<td[^>]*crmquickform-cell[^>]*>([\s\S]*?)<\/td>/)[1];
};

test('a quick view without a record is an empty frame that the keyboard passes, under an empty label block', async () => {
  assert.equal(
    await cell(),
    '<div class="info"></div><div class="control"><iframe src="about:blank" id="VendorDetails" tabindex="-1" class="quickform" data-path="/_portal/quickform-template-path/site" data-controlid="VendorDetails" data-formname="Vendor card" data-lookup-element="vendorid" role="presentation"></iframe></div>',
  );
  assert.match(await cell({ vendor: { id: VENDOR, logical_name: 'vendor', name: 'Contoso' } }), / tabindex="0" /);
});

test('the quick view marks a required column and titles a label with the column description', async () => {
  const html = await renderQuickForm({
    portal: portal(),
    schemas,
    store: store(),
    readProvider: store(),
    identity: { id: 'current' },
    params: { entityname: 'vendor', entityid: VENDOR, controlid: 'VendorDetails', formname: 'Vendor card' },
    metadata: { entities: {} },
  });
  const text = typeof html === 'string' ? html : html.html;
  assert.match(
    text,
    /<div class="info required"><label for="name" id="name_label" title="The name of the vendor\." class="field-label" readonly="readonly">Name<\/label>/,
  );
  assert.match(
    text,
    /<div class="info"><label for="code" id="code_label" class="field-label" readonly="readonly">Code<\/label>/,
  );
});
