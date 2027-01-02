// @test-kind observation: hosted basic-form plug-in refusal display, recorded 2026-12-24 (two passes on each of two sites, signed-in contact, insert and edit form, InvalidPluginExecutionException in stages 10, 20 and 40): Site/EnableCustomPluginError absent and true both show the plug-in's own text. The generic Error ID text of the 7 captures of 2026-11-15 (setting absent) no longer reproduces on the same site, table and step.
// Invented schema and loopback fixtures only. A refused basic-form save re-renders the form with the plug-in's message; the cases
// that are not recorded keep the generic Error ID text. The trace and the runtime diagnostic always keep the plug-in's message.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataError } from '../lib/data.mjs';
import { nativeFormControlIds } from '../lib/native-postback.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { REFUSAL, startItemForm } from './support/refused-form-site.mjs';
import { endedTree } from './support/trace-scenario.mjs';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const unknownFailure = (id) => `An unknown failure has occurred. Error ID # [${id}]`;
const element = (html, pattern) => {
  const match = html.match(pattern);
  assert.ok(match, `missing ${pattern}`);
  return match[0];
};

const CONTACT = 'c0000000-0000-4000-8000-000000000001';
const DIALOG = '/_portal/modal-form-template-path/fixture-site?entityformid=item';

async function fixture(t, { edit = false, customPluginError, signedIn = false, dialog = false, stage } = {}) {
  const app = await startItemForm(t, {
    edit,
    settings: [
      ['Site/BootstrapV5Enabled', 'true'],
      ...(customPluginError === undefined ? [] : [['Site/EnableCustomPluginError', customPluginError]]),
    ],
    columns: { description: { dataverseType: 'memo' } },
    mappings: {
      contact: { entitySet: 'contacts', idColumn: 'contactid', fields: { fullname: { dataverseType: 'nvarchar' } } },
    },
    tables: {
      contact: [{ contactid: CONTACT, fullname: 'Invented contact', statecode: 0 }],
      item: [{ itemid: 'item-1', title: 'Stored title', description: 'Stored description' }],
    },
    fields: [
      { name: 'title', type: 'text', label: 'Title' },
      { name: 'description', type: 'textarea', label: 'Description' },
    ],
    trace: { level: 'full' },
  });
  if (stage)
    app.store.setPluginPipeline(
      (context) => {
        if (context.entity === 'item' && context.stage === stage && ['create', 'update'].includes(context.operation))
          throw new DataError(REFUSAL, 400, 'PluginValidation');
      },
      () => true,
    );
  const cookie = signedIn ? signInHeaders(app, CONTACT) : {};
  let route = edit ? '/?itemid=item-1' : '/';
  if (dialog) route = DIALOG;
  const controls = nativeFormControlIds('entityform', 'item', { modal: dialog });
  const post = (button, values) =>
    fetch(app.url + route, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...cookie },
      body: new URLSearchParams([
        ['__EVENTTARGET', controls.buttons + button],
        ['__EVENTARGUMENT', ''],
        ['__RequestVerificationToken', app.csrf],
        ...Object.entries(values).map(([key, value]) => [controls.names + key, value]),
      ]),
    });
  // The seeded row has a version from the start; a refused save must leave it too.
  const [{ versionnumber }] = app.store.snapshot().tables.item;
  return { app, post, route, versionnumber };
}

/** The refused form: HTTP 200, an HTML page with the Bootstrap 5 danger panel above the form, and no redirect. */
async function refused(response, text) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/html/);
  assert.equal(response.headers.get('location'), null);
  const html = await response.text();
  assert.match(
    html,
    new RegExp(
      `<div id="MessagePanel" class="message alert alert-danger" role="alert"><input type="submit" [^>]*id="btnCloseMessage"[^>]*><span id="MessageLabel" aria-live="polite" aria-atomic="true"><p class="text-danger"><span class="fa fa-exclamation-triangle" aria-hidden="true"></span> ${escapeRegExp(text)}</p></span></div><div id="EntityFormPanel"`,
    ),
  );
  return html;
}

for (const edit of [false, true])
  for (const stage of [10, 20, 40])
    test(`a refusal in stage ${stage} of a basic-form ${edit ? 'update' : 'insert'} shows the plug-in's text when Site/EnableCustomPluginError is absent`, async (t) => {
      const { app, post, versionnumber } = await fixture(t, { edit, stage, signedIn: true });
      const response = await post(edit ? 'UpdateButton' : 'InsertButton', { title: 'Typed', description: 'Posted' });
      const html = await refused(response, REFUSAL);
      assert.doesNotMatch(html, /An unknown failure has occurred|Error ID/);
      assert.match(element(html, /<input [^>]*id="title"[^>]*>/), /value="Typed"/);
      assert.deepEqual(app.store.snapshot().tables.item, [
        { itemid: 'item-1', title: 'Stored title', description: 'Stored description', versionnumber },
      ]);
    });

// @test-kind unproven: a visitor without a sign-in is not recorded since the generic text of 2026-11-15 stopped to reproduce (2026-12-24, signed-in contact only); Mirage keeps the generic text
test("without a sign-in, a plug-in refusal of an insert shows the unknown failure with the response's request id", async (t) => {
  const { app, post, route } = await fixture(t);
  const first = await fetch(app.url + route);
  assert.doesNotMatch(await first.text(), /<input [^>]*id="btnCloseMessage"/);
  const response = await post('InsertButton', { title: 'ab' });
  const id = response.headers.get('x-ms-request-id');
  assert.match(id, GUID);
  const html = await refused(response, unknownFailure(id));
  assert.doesNotMatch(html, /Invented refusal/);
  assert.equal(app.store.snapshot().tables.item.length, 1);
  const second = await post('InsertButton', { title: 'ab' });
  const secondId = second.headers.get('x-ms-request-id');
  assert.match(secondId, GUID);
  assert.notEqual(secondId, id);
  await second.text();
});

test('a plug-in refusal of a basic-form update keeps the posted values and the stored record when Site/EnableCustomPluginError is absent', async (t) => {
  const { app, post, versionnumber } = await fixture(t, { edit: true, signedIn: true });
  const response = await post('UpdateButton', { title: 'ab', description: 'Posted description' });
  const html = await refused(response, REFUSAL);
  assert.match(element(html, /<input [^>]*id="title"[^>]*>/), /value="ab"/);
  assert.match(html, /<textarea [^>]*id="description"[^>]*>Posted description<\/textarea>/);
  assert.deepEqual(app.store.snapshot().tables.item, [
    { itemid: 'item-1', title: 'Stored title', description: 'Stored description', versionnumber },
  ]);
});

test("Site/EnableCustomPluginError true shows the plug-in's exception message exactly on insert and update", async (t) => {
  const created = await fixture(t, { customPluginError: 'true' });
  const insert = await created.post('InsertButton', { title: 'ab' });
  const insertHtml = await refused(insert, REFUSAL);
  assert.doesNotMatch(insertHtml, /An unknown failure has occurred|Error ID/);
  assert.equal(created.app.store.snapshot().tables.item.length, 1);

  const edited = await fixture(t, { edit: true, customPluginError: 'true' });
  const update = await edited.post('UpdateButton', { title: 'ab', description: 'Posted description' });
  const updateHtml = await refused(update, REFUSAL);
  assert.doesNotMatch(updateHtml, /An unknown failure has occurred|Error ID/);
  const { versionnumber } = edited;
  assert.deepEqual(edited.app.store.snapshot().tables.item, [
    { itemid: 'item-1', title: 'Stored title', description: 'Stored description', versionnumber },
  ]);
});

// @test-kind observation: hosted basic forms, recorded 2026-12-24, two runs: with the setting TRUE the panel shows the plug-in's message. That recording shows it with false and without the setting too, so it does not prove how the text is read.
test('Site/EnableCustomPluginError is read case-insensitively', async (t) => {
  const { post } = await fixture(t, { customPluginError: 'TRUE' });
  await refused(await post('InsertButton', { title: 'ab' }), REFUSAL);
});

// @test-kind compatibility: Microsoft Learn, Display plug-in error (https://learn.microsoft.com/power-pages/admin/view-portal-error-log#display-plugin-error), describes a generic text for false. A hosted site contradicts it (recorded 2026-12-24, two runs, signed-in contact, insert and edit form, refusal in PreOperation): false shows the plug-in's own text, as absent and true do
test("Site/EnableCustomPluginError false shows a signed-in contact the plug-in's text too", async (t) => {
  for (const edit of [false, true]) {
    const { post } = await fixture(t, { edit, stage: 20, customPluginError: 'false', signedIn: true });
    const html = await refused(await post(edit ? 'UpdateButton' : 'InsertButton', { title: 'Typed' }), REFUSAL);
    assert.doesNotMatch(html, /An unknown failure has occurred|Error ID/);
  }
});

// @test-kind unproven: false is recorded for a signed-in contact only; without a sign-in Mirage keeps the generic text
test('without a sign-in, Site/EnableCustomPluginError false keeps the unknown failure text', async (t) => {
  const { post } = await fixture(t, { customPluginError: 'false' });
  const response = await post('InsertButton', { title: 'ab' });
  const id = response.headers.get('x-ms-request-id');
  assert.match(id, GUID);
  await refused(response, unknownFailure(id));
});

// @test-kind unproven: the create dialog is not part of the recording of 2026-12-24; Mirage keeps the generic text there
test('in a dialog, a plug-in refusal shows the unknown failure when Site/EnableCustomPluginError is absent', async (t) => {
  const { post } = await fixture(t, { signedIn: true, dialog: true });
  const response = await post('InsertButton', { title: 'ab' });
  await refused(response, unknownFailure(response.headers.get('x-ms-request-id')));
});

// @test-kind contract: Paqvilo's tracing and diagnostics design (docs/design/tracing.md): a refused activity keeps the plug-in's message whatever the page shows
test("the trace and the runtime diagnostic keep the plug-in's message and the Error ID while the page hides it", async (t) => {
  const { app, post } = await fixture(t);
  const response = await post('InsertButton', { title: 'ab' });
  const id = response.headers.get('x-ms-request-id');
  const html = await response.text();
  assert.match(html, /An unknown failure has occurred/);
  const tree = await endedTree(app.trace, response.headers.get('x-trace-id'));
  assert.ok(tree.spans.some((span) => span.error?.message === REFUSAL));
  assert.ok(app.state().diagnostics.some((entry) => entry.message === REFUSAL && entry.errorId === id));
});
