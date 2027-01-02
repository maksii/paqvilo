// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs that agree: the frames of a list with form dialogs, their order, attributes and the frames inside; the height of a quick view depends on its content
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { signInContext } from '../testing/session.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { openPortalPage, sharedBrowser } from './shared-browser.mjs';

const browser = sharedBrowser({ headless: true });
const [SITE, CONTACT, LIST, EDIT, READ, INSERT, VIEW, ROW, PARENT] = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(
  (n) => `74000000-0000-4000-8000-00000000000${n}`,
);
const DIALOG = `/_portal/modal-form-template-path/${SITE}`;
const label = (value) => [{ LCID: 1033, Value: value }];
const dialog = (title) => ({ Size: 1, CssClass: 'x-dialog', Title: label(title) });
const SETTINGS = {
  ViewActions: [
    { Type: 'CrmEntityFormView-CreateAction', TargetType: 0, EntityFormId: INSERT, ButtonLabel: label('New') },
  ],
  ItemActions: [
    { Type: 'CrmEntityFormView-DetailsAction', TargetType: 0, EntityFormId: READ, ButtonLabel: label('View') },
    { Type: 'CrmEntityFormView-EditAction', TargetType: 0, EntityFormId: EDIT, ButtonLabel: label('Edit') },
  ],
  CreateFormDialog: dialog('New order'),
  EditFormDialog: dialog('Change order'),
  DetailsFormDialog: dialog('Order'),
};
const form = (id, name, mode) =>
  `adx_entityformid: ${id}\nadx_name: ${name}\nadx_entityname: x_order\nadx_mode: ${mode}\nadx_recordidquerystringparametername: id`;
const FILES = {
  'website.yml': `adx_websiteid: ${SITE}\nadx_name: Contoso`,
  'home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_pagetemplateid: page',
  'home.pagetemplate.yml': 'adx_pagetemplateid: page\nadx_webtemplateid: template',
  'home.webtemplate.yml': 'adx_webtemplateid: template\nadx_name: Home',
  'home.webtemplate.source.html': '{% include "entity_list" key: "Orders" %}',
  'sitesetting.yml': '- adx_name: Site/BootstrapV5Enabled\n  adx_value: true',
  'orders.list.yml': `adx_entitylistid: ${LIST}\nadx_name: Orders\nadx_entityname: x_order\nadx_pagesize: 10\nadx_settings: |-\n  ${JSON.stringify(SETTINGS)}`,
  'edit.basicform.yml': form(EDIT, 'Edit order', 100000001),
  'read.basicform.yml': form(READ, 'Read order', 100000002),
  'insert.basicform.yml': form(INSERT, 'New order', 100000000),
};
const field = (type, extra = {}) => ({ dataverseType: type, ...extra });
const schema = (mode) => ({
  entity: 'x_order',
  mode,
  fields: [
    { name: 'x_name', label: 'Name' },
    { name: 'x_parentid', label: 'Parent', type: 'lookup', targets: ['x_parent'] },
  ],
  layout: [
    {
      name: 'main',
      label: 'Main',
      columns: [
        {
          width: '100%',
          sections: [
            {
              name: 'details',
              label: 'Details',
              rows: [
                [{ name: 'x_name' }],
                [{ name: 'x_parentid' }],
                [
                  {
                    type: 'subgrid',
                    id: 'lines',
                    label: 'Lines',
                    entity: 'x_line',
                    relationship: 'x_order_line',
                    viewId: VIEW,
                    fields: [{ name: 'x_name' }],
                    fetchXml:
                      '<fetch><entity name="x_line"><attribute name="x_lineid"/><attribute name="x_name"/></entity></fetch>',
                  },
                ],
                [
                  {
                    type: 'quickform',
                    id: 'quickview_parent',
                    label: 'Parent',
                    lookup: 'x_parentid',
                    entity: 'x_parent',
                    schema: { formName: 'Parent card', fields: [{ name: 'x_name', label: 'Parent name' }] },
                  },
                ],
                [{ type: 'webresource', id: 'WebResource_banner', label: 'Banner', url: 'x_banner.html' }],
              ],
            },
          ],
        },
      ],
    },
  ],
});

async function start(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'list-dialog-frames-'));
  const owned = ownedFixture(t);
  owned.remove(() => fs.rm(root, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(FILES)) await fs.writeFile(path.join(root, name), body);
  const app = await createSimulator({
    sourceDir: root,
    projectRoot: root,
    watch: false,
    initial: {
      mappings: {
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
        x_parent: { entitySet: 'x_parents', idColumn: 'x_parentid', nameColumn: 'x_name' },
        x_order: {
          entitySet: 'x_orders',
          idColumn: 'x_orderid',
          nameColumn: 'x_name',
          fields: { x_name: field('nvarchar'), x_parentid: field('lookup', { targets: ['x_parent'] }) },
          relationships: {
            x_parent: { entity: 'x_parent', from: 'x_parentid', to: 'x_parentid', many: false },
            x_order_line: { entity: 'x_line', from: 'x_orderid', to: 'x_orderid', many: true },
          },
        },
        x_line: {
          entitySet: 'x_lines',
          idColumn: 'x_lineid',
          nameColumn: 'x_name',
          fields: { x_name: field('nvarchar'), x_orderid: field('lookup', { targets: ['x_order'] }) },
          relationships: { x_order_line: { entity: 'x_order', from: 'x_orderid', to: 'x_orderid', many: false } },
        },
      },
      tables: {
        contact: [{ contactid: CONTACT, fullname: 'Ada' }],
        x_parent: [{ x_parentid: PARENT, x_name: 'Parent one' }],
        x_order: [{ x_orderid: ROW, x_name: 'Order one', x_parentid: { id: PARENT, logical_name: 'x_parent' } }],
        x_line: [],
      },
      permissions: [],
      settings: { permissionMode: 'permissive' },
      simulator: {
        componentSchemas: { [EDIT]: schema(100000001), [READ]: schema(100000002), [INSERT]: schema(100000000) },
      },
    },
  });
  owned.add(() => app.close());
  return app;
}
/** Every frame of the page and of the documents inside, in order, without Mirage's own source marks. */
function readFrames() {
  const walk = (doc) =>
    [...doc.querySelectorAll('iframe')].map((frame) => {
      const { 'data-paqvilo-source': _mark, ...attributes } = Object.fromEntries(
        [...frame.attributes].map((attribute) => [attribute.name, attribute.value]),
      );
      const inside = walk(frame.contentDocument);
      return {
        dialog: /modal-form-\w+/.exec(frame.closest('.modal')?.className ?? '')?.[0] ?? null,
        ...attributes,
        ...(inside.length ? { inside } : {}),
      };
    });
  return walk(document);
}

const CLOSED = { 'data-page': DIALOG, src: 'about:blank' };
const QUICK = {
  dialog: null,
  id: 'quickview_parent',
  class: 'quickform',
  'data-path': `/_portal/quickform-template-path/${SITE}`,
  'data-controlid': 'quickview_parent',
  'data-formname': 'Parent card',
  'data-lookup-element': 'x_parentid',
  role: 'presentation',
};
const BANNER = {
  dialog: null,
  id: 'WebResource_banner',
  src: '/_webresource/x_banner.html',
  width: '100%',
  height: '100%',
  frameborder: '0',
  scrolling: 'auto',
};
const ROW_FORM = [
  { dialog: 'modal-form-insert', ...CLOSED },
  { dialog: 'modal-form-edit', ...CLOSED },
  { dialog: 'modal-form-details', ...CLOSED },
  {
    ...QUICK,
    src: `${QUICK['data-path']}?entityid=${PARENT}&entityname=x_parent&entityprimarykeyname=&formname=Parent card&controlid=quickview_parent`,
    tabindex: '0',
    style: 'height: (measured)px;',
  },
  BANNER,
];
/** The page's four dialogs in order; `open` changes the frame of one of them. Only the load of the details form changes aria-hidden. */
const dialogs = (open, frame) =>
  ['modal-form-insert', 'modal-form-edit', 'modal-form-details', 'modal-form-createrecord'].map((name) => ({
    dialog: name,
    ...CLOSED,
    ...(name === 'modal-form-details' ? { 'aria-hidden': String(open !== name) } : {}),
    ...(name === open ? frame : {}),
  }));
const address = (form, row) => `${DIALOG}?${row ? `id=${row}&` : ''}entityformid=${form}&languagecode=1033`;

const DIALOGS = [
  [
    'details',
    '.view-grid a.details-link',
    'modal-form-details',
    { src: address(READ, ROW), title: 'Order one', inside: ROW_FORM },
  ],
  ['edit', '.view-grid a.edit-link', 'modal-form-edit', { src: address(EDIT, ROW), title: 'Edit', inside: ROW_FORM }],
  [
    'create',
    'a.create-action',
    'modal-form-insert',
    { src: address(INSERT), inside: [{ ...QUICK, src: 'about:blank', tabindex: '-1' }, BANNER] },
  ],
];

async function openList(t) {
  const app = await start(t);
  const page = await browser.page(t);
  await signInContext(page.context(), app, CONTACT);
  await page.route('**/_webresource/x_banner.html', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><p>Banner</p>' }),
  );
  await openPortalPage(page, `${app.url}/`);
  await page.locator('.view-grid tbody tr a.details-link').first().waitFor();
  return page;
}
// The links of a row are in its closed menu, so the click is sent to the link itself.
const press = (page, selector) =>
  page
    .locator(selector)
    .first()
    .evaluate((link) => link.click());

for (const [name, link, dialogName, frame] of DIALOGS)
  test(`the ${name} dialog of a list holds the recorded frames`, async (t) => {
    const page = await openList(t);
    await press(page, link);
    const inside = page.frameLocator(`.${dialogName} iframe`);
    await inside.frameLocator('#WebResource_banner').getByText('Banner').waitFor();
    if (name !== 'create') {
      await inside.frameLocator('#quickview_parent').locator('#x_name').waitFor();
      await inside.locator('#quickview_parent[style*="height"][src*="entityprimarykeyname=&"]').waitFor();
    }
    if (name === 'details') await page.locator('.modal-form-details iframe[aria-hidden="false"]').waitFor();
    const frames = JSON.parse(
      JSON.stringify(await page.evaluate(readFrames)).replaceAll(/height: [1-9]\d*px;/g, 'height: (measured)px;'),
    );
    assert.deepEqual(frames, dialogs(dialogName, frame));
  });

const attributesOf = (page) =>
  page.evaluate(() =>
    Object.fromEntries(
      ['insert', 'edit', 'details', 'createrecord'].map((name) => {
        const frame = document.querySelector(`.modal-form-${name} iframe`);
        return [name, ['src', 'title', 'aria-hidden'].map((attribute) => frame.getAttribute(attribute))];
      }),
    ),
  );
const UNOPENED = {
  insert: ['about:blank', null, null],
  edit: ['about:blank', null, null],
  details: ['about:blank', null, 'true'],
  createrecord: ['about:blank', null, null],
};
/** Presses a link and waits until the dialog is shown and its form has loaded. */
async function openDialog(page, link, name) {
  const modal = page.locator(`.modal-form-${name}`);
  // The dialog events are jQuery events; each wait begins before the click that causes it.
  await modal.evaluate(async (element, selector) => {
    const loaded = new Promise((resolve) => element.querySelector('iframe').addEventListener('load', resolve));
    const shown = new Promise((resolve) => globalThis.jQuery(element).one('shown.bs.modal', resolve));
    document.querySelector(selector).click();
    await Promise.all([loaded, shown]);
  }, link);
  return modal;
}

async function openAndClose(page, link, name) {
  const modal = await openDialog(page, link, name);
  const open = await attributesOf(page);
  await modal.evaluate(async (element) => {
    const hidden = new Promise((resolve) => globalThis.jQuery(element).one('hidden.bs.modal', resolve));
    element.querySelector('.modal-header [data-bs-dismiss]').click();
    await hidden;
  });
  return { open, closed: await attributesOf(page) };
}

test('details and edit keep the address and the title of their frame after closing, create empties its address', async (t) => {
  const page = await openList(t);
  assert.deepEqual(await attributesOf(page), UNOPENED);

  const edit = { ...UNOPENED, edit: [address(EDIT, ROW), 'Edit', null] };
  assert.deepEqual(await openAndClose(page, '.view-grid a.edit-link', 'edit'), { open: edit, closed: edit });

  const byName = { ...edit, details: [address(READ, ROW), 'Order one', 'false'] };
  assert.deepEqual(await openAndClose(page, '.view-grid a.details-link:not([role="menuitem"])', 'details'), {
    open: byName,
    closed: byName,
  });
  // The text of the menu item, not its own title attribute.
  const byMenu = { ...edit, details: [address(READ, ROW), 'View', 'false'] };
  assert.deepEqual(await openAndClose(page, '.view-grid a.details-link[role="menuitem"]', 'details'), {
    open: byMenu,
    closed: byMenu,
  });
  assert.deepEqual(await openAndClose(page, 'a.create-action', 'insert'), {
    open: { ...byMenu, insert: [address(INSERT), null, null] },
    closed: { ...byMenu, insert: ['', null, null] },
  });
});

for (const [name, link, submit] of [
  ['insert', 'a.create-action', '#InsertButton'],
  ['edit', '.view-grid a.edit-link', '#UpdateButton'],
]) {
  // @test-kind contract: a successful list form save closes its Bootstrap 5 dialog and refreshes the list
  test(`saving the Bootstrap 5 list's ${name} form closes its dialog and shows the saved row`, async (t) => {
    const page = await openList(t);
    const modal = await openDialog(page, link, name);
    const frame = modal.frameLocator('iframe');
    const saved = 'Saved order';
    await frame.locator('#x_name').fill(saved);
    await frame.locator(submit).click();
    await page.locator('.view-grid tbody').getByText(saved, { exact: true }).waitFor();
    assert.equal(await modal.isVisible(), false);
    assert.equal(await page.locator('.modal-backdrop').count(), 0);
  });
}

// @test-kind contract: a late save refreshes the list without closing another form
test('a late edit save leaves the new order dialog open', async (t) => {
  const page = await openList(t);
  const edit = await openDialog(page, '.view-grid a.edit-link', 'edit');
  const frame = edit.frameLocator('iframe');
  await frame.locator('#x_name').fill('Late order');
  const posted = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route(`**${DIALOG}?*`, async (route) => {
    if (route.request().method() === 'POST') {
      posted.resolve();
      await release.promise;
    }
    await route.continue();
  });
  const save = frame.locator('#UpdateButton').click();
  let next;
  try {
    await posted.promise;
    await edit.locator('.modal-header [data-bs-dismiss]').click();
    next = await openDialog(page, 'a.create-action', 'insert');
  } finally {
    release.resolve();
    await save;
  }
  await page.locator('.view-grid tbody').getByText('Late order', { exact: true }).waitFor();
  assert.equal(await next.isVisible(), true);
});

// @test-kind contract: closing a grid form must not move focus or scroll away from the next row action
test('a late create dialog close leaves the row menu operable', async (t) => {
  const page = await openList(t);
  await page.addStyleTag({ content: '.view-grid { margin-top: 2000px; }' });
  // A real click focuses the launcher before it opens the dialog. A scripted click alone leaves focus on the body.
  await page.focus('a.create-action');
  const modal = await openDialog(page, 'a.create-action', 'insert');
  // Bootstrap hides the fading dialog before announcing hidden. Place the next action in that interval.
  const stayed = await modal.evaluate(async (element) => {
    const hidden = new Promise((resolve) => globalThis.jQuery(element).one('hidden.bs.modal', resolve));
    const toggle = document.querySelector('.view-grid .dropdown.action button');
    element.querySelector('.modal-header [data-bs-dismiss]').click();
    toggle.focus();
    toggle.click();
    await hidden;
    return document.activeElement === toggle;
  });
  assert.equal(stayed, true);
  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click();
  await page.frameLocator('.modal-form-edit iframe').locator('#x_name').waitFor();
});

test('the details frame gets aria-hidden="false" when its form has loaded, not when the dialog opens', async (t) => {
  const page = await openList(t);
  let release;
  const held = new Promise((resolve) => (release = resolve));
  await page.route(`**${DIALOG}?*`, async (route) => {
    await held;
    await route.continue();
  });
  await press(page, '.view-grid a.details-link:not([role="menuitem"])');
  await page.locator('.modal-form-details.show').waitFor();
  assert.deepEqual((await attributesOf(page)).details, [address(READ, ROW), 'Order one', 'true']);
  release();
  await page.locator('.modal-form-details iframe[aria-hidden="false"]').waitFor();
});

// @test-kind security: the frame's address has no origin, so a path that a browser would read as another host never opens
test('a dialog refuses an address whose path names another host', async (t) => {
  const page = await openList(t);
  const requests = [];
  page.on('request', (request) => requests.push(request.url()));
  for (const path of ['/.//external.invalid/form', '//external.invalid/form', 'https://external.invalid/form']) {
    await page
      .locator('.modal-form-edit iframe')
      .evaluate((frame, value) => frame.setAttribute('data-page', value), path);
    await press(page, '.view-grid a.edit-link');
    assert.equal(await page.locator('.modal-form-edit iframe').getAttribute('src'), 'about:blank', path);
  }
  assert.deepEqual(
    requests.filter((url) => url.includes('external.invalid')),
    [],
  );
});
