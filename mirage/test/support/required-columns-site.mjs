// A basic form (/) and a multistep form (/steps/) over one invented table whose text and lookup columns are both
// business required, beside an optional text column.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { nativeFormControlIds } from '../../lib/native-postback.mjs';
import { createSimulator } from '../../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../../testing/owned-fixture.mjs';

export const DEPOT = '5d000000-0000-4000-8000-000000000001';
export const SUMMARY = 'The form could not be submitted for the following reasons:';

const page = (id, name, url, template) => ({
  [`${name}.webpage.yml`]: `adx_webpageid: ${id}\nadx_name: ${name}\nadx_partialurl: ${url}\n${id === 'home' ? 'adx_isroot: true' : 'adx_parentpageid: home'}\nadx_pagetemplateid: ${template}`,
  [`${template}.pagetemplate.yml`]: `adx_pagetemplateid: ${template}\nadx_webtemplateid: ${template}\nadx_usewebsiteheaderandfooter: true`,
  [`${template}.webtemplate.yml`]: `adx_webtemplateid: ${template}\nadx_name: ${template}`,
});
const document = (tag) => `<!doctype html><html><head></head><body><form id="liquid_form">${tag}</form></body></html>`;

/** `fields` adds columns to both forms; `observed` adds site observations. */
export async function requiredColumnsSite(t, { fields = [], observed = {} } = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'required-columns-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const files = {
    'website.yml': 'adx_websiteid: site\nadx_name: Invented orders',
    ...page('home', 'Home', '/', 'basic'),
    ...page('steps', 'Steps', 'steps', 'multi'),
    'basic.webtemplate.source.html': document('{% entityform name: "Order" %}'),
    'multi.webtemplate.source.html': document('{% webform name: "Order steps" %}'),
    'Order.basicform.yml':
      'adx_entityformid: order\nadx_name: Order\nadx_mode: 100000000\nadx_successmessage: Order received',
    // A form that starts a new session on load names the session in its step URLs, as the captured redirect does.
    'Steps.advancedform.yml': 'adx_webformid: steps\nadx_name: Order steps\nadx_startnewsessiononload: true',
  };
  for (const [name, source] of Object.entries(files)) await fs.writeFile(path.join(root, name), source);
  const columns = [
    { name: 'x_code', type: 'text', label: 'Code' },
    { name: 'x_depotcode', type: 'text', label: 'Depot code', required: true, maxLength: 100 },
    { name: 'x_depot', type: 'lookup', label: 'Depot', required: true },
    ...fields,
  ];
  const app = await createSimulator({
    sourceDir: root,
    port: 0,
    watch: false,
    observed,
    initial: {
      version: 1,
      mappings: {
        x_order: {
          entitySet: 'x_orders',
          idColumn: 'x_orderid',
          nameColumn: 'x_code',
          relationships: { x_depot: { entity: 'x_depot', from: 'x_depot', to: 'x_depotid', many: false } },
        },
        x_depot: { entitySet: 'x_depots', idColumn: 'x_depotid', nameColumn: 'x_name' },
      },
      tables: { x_order: [], x_depot: [{ x_depotid: DEPOT, x_name: 'North depot' }] },
      permissions: [],
      settings: { permissionMode: 'permissive' },
      simulator: {
        mode: 'local',
        pageMode: 'local',
        identity: { roles: [] },
        live: {},
        endpoints: [],
        componentSchemas: {
          order: { entity: 'x_order', fields: columns },
          steps: {
            initialStepId: 'first',
            steps: [
              { stepId: 'first', nextStepId: 'second', entity: 'x_order', mode: 100000000, fields: columns },
              { stepId: 'second', entity: 'x_order', mode: 100000001, fields: [{ name: 'x_code', label: 'Code' }] },
            ],
          },
        },
      },
    },
  });
  ownedFixture(t).add(() => app.close());
  return { app, orders: () => app.store.snapshot().tables.x_order };
}

/** Posts one form as its page would after the client validators are gone, with the browser's `cookie`s. */
export async function submitOrder(app, kind, values, cookie = '') {
  const basic = kind === 'entityform';
  const ids = nativeFormControlIds(kind, basic ? 'order' : 'steps');
  const response = await fetch(app.url + (basic ? '/' : '/steps/'), {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
    body: new URLSearchParams([
      ['__EVENTTARGET', ids.buttons + (basic ? 'InsertButton' : 'NextButton')],
      ['__EVENTARGUMENT', ''],
      ['__RequestVerificationToken', app.csrf],
      ...Object.entries({ x_code: 'A-1', x_depotcode: '', x_depot: '', ...values }).map(([name, value]) => [
        ids.names + name,
        value,
      ]),
      [ids.names + 'x_depot_entityname', values.x_depot ? 'x_depot' : ''],
    ]),
  });
  return { status: response.status, location: response.headers.get('location'), html: await response.text() };
}
