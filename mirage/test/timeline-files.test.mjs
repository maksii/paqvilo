// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs that agree: the timeline of a basic form and of a multistep form step reads its settings from the timeline metadata, and AddPortalComment checks the files
import test from 'node:test';
import assert from 'node:assert/strict';
import { signInHeaders } from '../testing/session.mjs';
import { protectConfiguration, unprotectConfiguration } from '../lib/native-services.mjs';
import { platformChangeDiagnostics } from '../lib/platform-changes.mjs';
import {
  CONTACT,
  ORDER,
  OTHER_NAMES,
  OWN_TEXTS,
  PERMISSIONS,
  PLAIN,
  SITE,
  changeTimeline,
  startTimeline,
  storedComments,
} from './fixtures/timeline-files.mjs';

const TYPE = '{"Message":"The uploaded file does not match the required MIME type(s)."}';
const SIZE = '{"Message":"The uploaded file size exceeds the maximum allowed size."}';
const FAILED = String.raw`{"Message":"We\u0027re sorry, but something went wrong. Please try again, and if this persists, contact the website administrator."}`;
const KB = 1024;
const OK = ['ok.png', 'image/png', 200];
const TEXT = ['plain.txt', 'text/plain', 200];
const OK2 = ['ok2.png', 'image/png', 300];
const BIG = ['big.png', 'image/png', 1100 * KB];
const NOTHING = { comments: [], onOrder: 0 };
const stored = (...files) => ({
  comments: [{ text: 'A comment', state: [1, 3, 1], notes: files.map((file) => [...file, '', '']) }],
  onOrder: 0,
});

/** Opens the page as the contact and answers its HTML and a function that posts a comment as the page does. */
async function openTimeline(t, options) {
  const app = await startTimeline(t, options);
  const headers = signInHeaders(app, CONTACT, { roles: ['Editor'] });
  const html = await (await fetch(`${app.url}/?id=${ORDER}`, { headers })).text();
  const settings = /data-attachmentsettings="([^"]*)"/.exec(html)?.[1];
  const comment = async (files, { attachmentSettings = settings, text = 'A comment' } = {}) => {
    const body = files.length ? new FormData() : new URLSearchParams();
    for (const [name, value] of Object.entries({
      regardingEntityLogicalName: 'x_order',
      regardingEntityId: ORDER,
      text,
      isRequired: '',
      isPrivate: 'false',
      ...(attachmentSettings == null ? {} : { attachmentSettings }),
    }))
      body.append(name, value);
    for (const [name, type, size] of files) body.append('file', new File([new Uint8Array(size)], name, { type }));
    body.append('__RequestVerificationToken', app.portalToken);
    const response = await fetch(`${app.url}/_portal/${SITE}/EntityActivity/AddPortalComment`, {
      method: 'POST',
      headers,
      body,
    });
    return [response.status, await response.text()];
  };
  return { app, html, settings, comment };
}

// With the live site's own messages the two cases of three files and the one of a good file and a wrong type are from one
// run, and the one of a wrong type and a file that is too big is not recorded; every other case is from two.
const CASES = [
  ['a file whose type and extension fit', [OK], 201, stored(OK)],
  ['no file', [], 201, stored()],
  ['a type that fits', [['image.txt', 'image/png', 200]], 201, stored(['image.txt', 'image/png', 200])],
  ['an extension that fits', [['text.png', 'text/plain', 200]], 201, stored(['text.png', 'text/plain', 200])],
  ['a type of the group', [['picture.gif', 'image/gif', 200]], 201, stored(['picture.gif', 'image/gif', 200])],
  ['neither fits', [TEXT], 400, NOTHING, 'type'],
  ['the largest size', [['limit.png', 'image/png', 1024 * KB]], 201, stored(['limit.png', 'image/png', 1024 * KB])],
  ['one byte more', [['over.png', 'image/png', 1024 * KB + 1]], 400, NOTHING, 'size'],
  ['a file that is too big', [BIG], 400, NOTHING, 'size'],
  ['a good file and a wrong type', [OK, TEXT], 400, NOTHING, 'type'],
  ['a wrong type and a file that is too big', [TEXT, BIG], 400, NOTHING, 'type'],
  ['a good file and one that is too big', [OK, BIG], 500, stored(OK), 'failed'],
  ['a file that is too big and a good one', [BIG, OK], 400, NOTHING, 'size'],
  ['a file that is too big and two good ones', [BIG, OK, OK2], 400, NOTHING, 'size'],
  ['a good file, one that is too big and a good one', [OK, BIG, OK2], 500, stored(OK), 'failed'],
];
for (const [name, timeline, bodies] of [
  ["the live site's messages", PLAIN, { type: TYPE, size: SIZE, failed: FAILED }],
  [
    "the form's messages",
    OWN_TEXTS,
    { type: '{"Message":"wrong type"}', size: '{"Message":"too big"}', failed: FAILED },
  ],
])
  test(`a comment stores or refuses its files with ${name}`, async (t) => {
    const { app, comment } = await openTimeline(t, { timeline });
    for (const [label, files, status, rows, body] of CASES) {
      assert.deepEqual(await comment(files), [status, bodies[body] ?? ''], label);
      assert.deepEqual(storedComments(app), rows, label);
      app.store.state.tables.adx_portalcomment = [];
      app.store.state.tables.annotation = [];
    }
  });

test('settings under other names refuse every file and store a comment without one', async (t) => {
  for (const step of [false, true]) {
    const { app, comment, html } = await openTimeline(t, { timeline: OTHER_NAMES, step });
    for (const file of [OK, TEXT, BIG]) assert.deepEqual(await comment([file]), [400, TYPE], file[0]);
    assert.deepEqual(storedComments(app), NOTHING);
    assert.deepEqual(await comment([]), [201, '']);
    assert.deepEqual(storedComments(app), stored());
    assert.deepEqual(
      app.portal.diagnostics.find((entry) => entry.code === 'FORM_TIMELINE_KEY_WITHOUT_EFFECT')?.items.length,
      1,
    );
    for (const label of ['Add a Comment', 'Comment', 'Attach a file', 'Submit', 'Cancel'])
      assert.ok(html.includes(`>${label}</`), label);
    assert.doesNotMatch(html, /Not used/);
  }
});

test('a step of a multistep form answers like the basic form', async (t) => {
  const { app, comment } = await openTimeline(t, { timeline: OWN_TEXTS, step: true });
  assert.deepEqual(await comment([TEXT]), [400, '{"Message":"wrong type"}']);
  assert.deepEqual(await comment([BIG]), [400, '{"Message":"too big"}']);
  assert.deepEqual(storedComments(app), NOTHING);
  assert.deepEqual(await comment([OK]), [201, '']);
  assert.deepEqual(storedComments(app), stored(OK));
});

test('the timeline metadata decides about the button, the dialog and its file field', async (t) => {
  for (const step of [false, true]) {
    const { html } = await openTimeline(t, { timeline: OWN_TEXTS, step });
    const control = /<div class="col-md-12 entity-timeline"[^>]*>/.exec(html)?.[0] ?? '';
    for (const attribute of [
      'data-is-timeline="True"',
      'data-add-enabled="True"',
      'data-add-accept-types="*"',
      `data-url-add="/_portal/${SITE}/EntityActivity/AddPortalComment"`,
      'data-pagesize="6"',
      'data-hide-field-label="True"',
      'data-use-scrolling-pagination="True"',
    ])
      assert.ok(control.includes(attribute), attribute);
    assert.match(
      html,
      /<input accept="\*" aria-label="Choose File" multiple="multiple" name="file" tabindex="0" type="file">/,
    );
    for (const label of ['Add file', 'New entry', 'Entry', 'Document', 'Send', 'Back'])
      assert.ok(html.includes(`>${label}</`), label);
    const none = (await openTimeline(t, { timeline: null, step })).html;
    assert.match(none, /class="col-md-12 entity-timeline" data-add-enabled="False"/);
    assert.doesNotMatch(none, /data-add-accept-types|data-attachmentsettings|modal-addnote|class="addnote/);
  }
  const notes = (await openTimeline(t, { timeline: OWN_TEXTS, defaultTab: null })).html;
  assert.match(notes, /class="col-lg-8 entity-notes" data-add-enabled="False"[^>]*data-is-timeline="False"/);
  const off = (await openTimeline(t, { timeline: { ...PLAIN, CreateEnabled: false } })).html;
  assert.doesNotMatch(off, /modal-addnote|class="addnote/);
  const noFile = await openTimeline(t, { timeline: { ...PLAIN, CreateDialog: { DisplayAttachFile: false } } });
  assert.match(noFile.html, /modal-addnote/);
  assert.doesNotMatch(noFile.html, /<input[^>]*name="file"/);
  assert.deepEqual(await noFile.comment([]), [201, '']);
});

const NO_CREATE = [400, '{"Message":null}'];
const findings = async (app, code) => {
  const { diagnostics } = await (await fetch(`${app.url}/_sim/api/diagnostics`)).json();
  return diagnostics.filter((entry) => entry.code === code).map((entry) => entry.message);
};
/** The permissions of the site without one operation on a table, or without the table. */
const without = (entity, operation) =>
  PERMISSIONS.filter((permission) => operation || permission.entity !== entity).map((permission) =>
    permission.entity === entity
      ? { ...permission, operations: permission.operations.filter((name) => name !== operation) }
      : permission,
  );

// @test-kind observation+security: recorded 2026-12-24, two runs: AddPortalComment with changed attachmentSettings answers the platform's 500 and stores nothing, with and without a file
test('changed file settings answer 500 and store nothing, with or without a file', async (t) => {
  const { app, comment, settings } = await openTimeline(t);
  const middle = Math.floor(settings.length / 2);
  const other = (at) => settings.slice(0, at) + (settings[at] === 'A' ? 'B' : 'A') + settings.slice(at + 1);
  for (const attachmentSettings of [
    other(middle),
    other(0),
    settings.slice(0, -4),
    'abc',
    'x1'.repeat(settings.length / 2),
    ' ',
  ])
    for (const files of [[OK], []])
      assert.deepEqual(await comment(files, { attachmentSettings }), [500, FAILED], attachmentSettings.slice(0, 20));
  assert.deepEqual(storedComments(app), NOTHING);
  const [message, ...more] = await findings(app, 'TIMELINE_ATTACHMENT_SETTINGS_CHANGED');
  assert.match(message, /^The page was opened before Mirage was restarted: load it again\./);
  assert.deepEqual(more, []);
});

// @test-kind contract: the live site stores half of such a comment and answers an error; a finding of Mirage's own says so, and only then
test('a finding names a comment that was stored in part', async (t) => {
  const { app, comment } = await openTimeline(t);
  const code = 'TIMELINE_COMMENT_PARTLY_STORED';
  for (const files of [[], [OK, OK2], [BIG, OK], [OK, TEXT]]) await comment(files);
  assert.deepEqual(await findings(app, code), []);
  assert.deepEqual(await comment([OK, BIG, OK2]), [500, FAILED]);
  const [message, ...more] = await findings(app, code);
  assert.match(message, /stored although the answer is an error.*Check the size of every file in the page/);
  assert.deepEqual(more, []);
});

// @test-kind observation: recorded 2026-12-24 on a basic form, two runs: with metadata of type Notes only a timeline is as with none: no Add button, dialog, accepted types or file settings. A multistep form step follows (not recorded)
test('metadata of type Notes gives a timeline no Add button, and a finding names what is missing', async (t) => {
  const code = 'PORTAL_TIMELINE_METADATA_MISSING';
  for (const step of [false, true]) {
    const { app, html, comment, settings } = await openTimeline(t, { timeline: null, notes: PLAIN, step });
    assert.match(html, /class="col-md-12 entity-timeline" data-add-enabled="False"/);
    assert.doesNotMatch(html, /data-add-accept-types|data-attachmentsettings|modal-addnote|class="addnote/);
    assert.equal(settings, undefined);
    assert.equal((await comment([OK]))[0], 403);
    assert.deepEqual(storedComments(app), NOTHING);
    const [message, ...more] = await findings(app, code);
    assert.match(message, /metadata of type Notes only.*add form metadata of type Timeline/);
    assert.deepEqual(more, []);
  }
  for (const options of [{ timeline: null }, { notes: PLAIN }]) {
    const { app } = await openTimeline(t, options);
    assert.deepEqual(await findings(app, code), []);
  }
});

// @test-kind observation: recorded 2026-12-24, two runs: a comment without a file needs no attachmentSettings
test('a comment without a file needs no file settings', async (t) => {
  for (const attachmentSettings of [null, '']) {
    const { app, comment } = await openTimeline(t);
    assert.deepEqual(await comment([], { attachmentSettings }), [201, '']);
    assert.deepEqual(storedComments(app), stored());
    assert.equal((await findings(app, 'TIMELINE_ATTACHMENT_SETTINGS_MISSING')).length, 0);
  }
});

// @test-kind security: stricter than the live site on purpose: it stores a file that comes without attachmentSettings and applies no rule of the form (recorded 2026-12-24, two runs), so a visitor could skip the rules; Mirage refuses the file and a finding names the difference
test('a file without the file settings is refused and a finding says what a live site does', async (t) => {
  const { app, comment } = await openTimeline(t);
  for (const attachmentSettings of [null, ''])
    for (const file of [OK, TEXT]) assert.deepEqual(await comment([file], { attachmentSettings }), REFUSED);
  assert.deepEqual(storedComments(app), NOTHING);
  assert.equal((await findings(app, 'TIMELINE_ATTACHMENT_SETTINGS_MISSING')).length, 1);
});

// @test-kind observation: recorded 2026-12-24, two runs, with a comment permission of all rights: the files of a comment need no permission on annotation
test('a visitor without a permission on notes adds a comment with its files', async (t) => {
  const { app, comment, html } = await openTimeline(t, { permissions: without('annotation') });
  assert.match(html, /data-add-enabled="True"/);
  assert.match(html, /<input[^>]*name="file"/);
  assert.deepEqual(await comment([OK, OK]), [201, '']);
  assert.deepEqual(storedComments(app), stored(OK, OK));
});

// @test-kind observation+security: recorded 2026-12-24, two runs: without Create on the comment, and all rights on annotation, the page has no Add button but still the settings, and the request answers 400 without a text
test('a visitor without Create on the comment has no button and stores nothing', async (t) => {
  const { app, comment, html } = await openTimeline(t, { permissions: without('adx_portalcomment', 'create') });
  assert.match(html, /data-add-enabled="False" data-attachmentsettings="[^"]+"/);
  assert.doesNotMatch(html, /class="addnote/);
  for (const files of [[OK], []]) assert.deepEqual(await comment(files), NO_CREATE);
  assert.deepEqual(storedComments(app), NOTHING);
});

// @test-kind security: the rules for the files come from the form metadata: a request with other settings than a page gave, or without any, stores no file, and the table permissions are asked before the files. The form of two refusals is as recorded 2026-12-24 in two runs: 500 for changed settings, 400 without Create on the comment
test('changed or missing file settings and missing permissions store nothing', async (t) => {
  const { app, comment } = await openTimeline(t);
  const forged = Buffer.from(JSON.stringify({ t: 'timeline-files', restrict: false })).toString('base64');
  for (const [attachmentSettings, status] of [
    [null, 403],
    ['', 403],
    [forged, 500],
  ])
    assert.equal((await comment([OK], { attachmentSettings }))[0], status, String(attachmentSettings));
  assert.deepEqual(storedComments(app), NOTHING);
  for (const [entity, operation] of [
    ['adx_portalcomment', 'create'],
    ['adx_portalcomment', 'append'],
    ['x_order', 'appendTo'],
  ]) {
    const refused = await openTimeline(t, { permissions: without(entity, operation) });
    for (const files of [[], [OK], [TEXT], [BIG]]) {
      const [status, body] = await refused.comment(files);
      if (operation === 'create') {
        assert.deepEqual([status, body], NO_CREATE);
        continue;
      }
      assert.equal(status, 403, `${entity} ${operation}`);
      assert.match(body, /You don't have the appropriate permissions\./);
    }
    assert.deepEqual(storedComments(refused.app), NOTHING);
  }
});

const UNRESTRICTED = { ...PLAIN, AttachFileRestrictAccept: false, AttachFileMaximumSize: undefined };
const REFUSED = [
  403,
  '{"Message":"Invalid_Request","InnerError":{"Message":"Invalid_Request","Code":"Invalid_Request"}}',
];

// @test-kind security: the signed file settings hold for the record, table and site that the page showed; a request that takes those of another page is refused and stores nothing. A safeguard of Mirage's own: a live site takes those of another record of the same form (recorded 2026-12-24, two runs), and the request does not tell of which form they are; another table or site is not recorded
test('file settings of another record, table or site store nothing', async (t) => {
  for (const step of [false, true]) {
    const open = await openTimeline(t, { timeline: UNRESTRICTED, step });
    const strict = await openTimeline(t, { step });
    const otherRecord = '73000000-0000-4000-8000-0000000000a1';
    const page = unprotectConfiguration(open.settings);
    assert.deepEqual(await open.comment([TEXT]), [201, ''], 'the own settings of the page');
    for (const change of [{ parent: otherRecord }, { entity: 'x_claim' }, { w: otherRecord }, { t: 'subgrid' }])
      assert.deepEqual(
        await strict.comment([OK], { attachmentSettings: protectConfiguration({ ...page, ...change }) }),
        REFUSED,
        JSON.stringify(change),
      );
    assert.deepEqual(storedComments(strict.app), NOTHING);
  }
});

// @test-kind contract: the refusal of the settings of another record names both records and says that a live site accepts them; the own settings, and those of another table or site, give no such finding
test('the refusal of the file settings of another record says what a live site does', async (t) => {
  const CODE = 'TIMELINE_ATTACHMENT_SETTINGS_OTHER_RECORD';
  const { app, comment, settings } = await openTimeline(t);
  const page = unprotectConfiguration(settings);
  const other = '73000000-0000-4000-8000-0000000000a1';
  const send = (change) => comment([OK], { attachmentSettings: protectConfiguration({ ...page, ...change }) });
  assert.deepEqual(await comment([OK]), [201, '']);
  for (const change of [
    { entity: 'x_claim', parent: other },
    { w: other, parent: other },
  ])
    assert.deepEqual(await send(change), REFUSED);
  assert.deepEqual(await findings(app, CODE), []);
  assert.deepEqual(await send({ parent: other }), REFUSED);
  const [message, ...more] = await findings(app, CODE);
  assert.deepEqual(more, []);
  for (const part of [page.parent, other, 'A live site accepts the settings of another record of the same form'])
    assert.ok(message.includes(part), part);
});

// @test-kind security: a page that is open while the sources change follows the rules of the changed form, as an open grid does (not recorded)
test('an open page follows the timeline settings of reloaded sources', async (t) => {
  for (const step of [false, true]) {
    const { app, comment } = await openTimeline(t, { timeline: UNRESTRICTED, step });
    await changeTimeline(app, OWN_TEXTS);
    assert.deepEqual(await comment([TEXT]), [400, '{"Message":"wrong type"}']);
    assert.deepEqual(storedComments(app), NOTHING);
    assert.deepEqual(await comment([OK]), [201, '']);
    await changeTimeline(app, null);
    assert.deepEqual(await comment([OK]), REFUSED, 'the form offers no Add any more');
    assert.deepEqual(storedComments(app), stored(OK));
  }
});

// @test-kind contract: the finding FORM_TIMELINE_KEY_WITHOUT_EFFECT names the form or step and the keys, and says when every file is refused
test('the start names timeline settings that have no effect', () => {
  const forms = [{ id: 'f1', name: 'Order' }];
  const row = (kind, owner, settings, extra) => ({
    kind,
    ...owner,
    adx_type: 756150000,
    adx_timeline_settings: JSON.stringify(settings),
    ...extra,
  });
  const find = (...records) =>
    platformChangeDiagnostics({ forms, records }).filter((item) => item.code === 'FORM_TIMELINE_KEY_WITHOUT_EFFECT');
  const basic = { adx_entityform: 'f1' };
  assert.deepEqual(find(row('basicformmetadata', basic, PLAIN), row('basicformmetadata', basic, {})), []);
  assert.deepEqual(find(row('basicformmetadata', basic, OTHER_NAMES, { statecode: 1 })), []);
  const [found] = find(
    row('basicformmetadata', basic, { CreateEnabled: true, AcceptMimeTypes: 'image/*' }),
    { kind: 'advancedformstep', id: 's1', adx_name: 'Order step' },
    row('advancedformmetadata', { adx_webformstep: 's1' }, { ...PLAIN, MaximumFileSize: 5 }),
  );
  assert.equal(found.severity, 'warning');
  assert.deepEqual(found.items, [
    'basic form Order: AcceptMimeTypes (use AttachFileAccept); every file is refused',
    'multistep form step Order step: MaximumFileSize (use AttachFileMaximumSize)',
  ]);
});
