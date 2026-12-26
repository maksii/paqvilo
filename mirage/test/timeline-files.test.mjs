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
  SECOND_FORM,
  SECOND_ORDER,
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
  const settingsIn = (page) => /data-attachmentsettings="([^"]*)"/.exec(page)?.[1];
  const settings = settingsIn(html);
  const settingsOf = async (address) => settingsIn(await (await fetch(app.url + address, { headers })).text());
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
  return { app, html, settings, settingsOf, comment };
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

// @test-kind security: the signed file settings of another table or site, of another kind, and of another record from a multistep form step are not recorded; each is refused and stores nothing. The settings of another record from a basic form are not refused any more: a live site takes them (recorded 2026-12-24, two runs, a signed-in contact with every right on the records, comments and notes; the answer and the stored rows were read)
test('file settings of another table or site, or of another record of a step, store nothing', async (t) => {
  for (const step of [false, true]) {
    const open = await openTimeline(t, { timeline: UNRESTRICTED, step });
    const strict = await openTimeline(t, { step });
    const otherRecord = '73000000-0000-4000-8000-0000000000a1';
    const page = unprotectConfiguration(open.settings);
    assert.deepEqual(await open.comment([TEXT]), [201, ''], 'the own settings of the page');
    const others = [
      { entity: 'x_claim' },
      { w: otherRecord },
      { t: 'subgrid' },
      { form: otherRecord, entity: 'x_claim' },
    ];
    for (const change of step ? [{ parent: SECOND_ORDER }, ...others] : others)
      assert.deepEqual(
        await strict.comment([OK], { attachmentSettings: protectConfiguration({ ...page, ...change }) }),
        REFUSED,
        JSON.stringify(change),
      );
    assert.deepEqual(storedComments(strict.app), NOTHING);
  }
});

const TEXT_FILES = {
  ...PLAIN,
  AttachFileAccept: 'text/plain',
  AttachFileAcceptExtensions: '.txt',
  AttachFileMaximumSize: 10,
  AttachFileRestrictErrorMessage: [{ LCID: 1033, Value: 'other wrong type' }],
  AttachFileMaximumSizeErrorMessage: [{ LCID: 1033, Value: 'other too big' }],
};
const OTHER_RECORD = 'TIMELINE_ATTACHMENT_SETTINGS_OTHER_RECORD';

test('file settings of another basic form of the table count with their own rules and texts', async (t) => {
  const { app, comment, settingsOf } = await openTimeline(t, { timeline: OWN_TEXTS, secondTimeline: TEXT_FILES });
  const attachmentSettings = await settingsOf(`/second/?id=${ORDER}`);
  const page = unprotectConfiguration(attachmentSettings);
  assert.deepEqual([page.form, page.parent], [SECOND_FORM, ORDER], 'the settings that the other form wrote');
  assert.deepEqual(await comment([OK], { attachmentSettings }), [400, '{"Message":"other wrong type"}']);
  assert.deepEqual(await comment([['long.txt', 'text/plain', 11 * KB]], { attachmentSettings }), [
    400,
    '{"Message":"other too big"}',
  ]);
  assert.deepEqual(storedComments(app), NOTHING);
  assert.deepEqual(await comment([TEXT], { attachmentSettings }), [201, '']);
  assert.deepEqual(storedComments(app), stored(TEXT));
  assert.deepEqual(await comment([TEXT]), [400, '{"Message":"wrong type"}'], 'the own settings of the page');
});

test('file settings of another record of the form are taken with their rules, and a finding warns', async (t) => {
  const { app, comment, settingsOf } = await openTimeline(t, { timeline: OWN_TEXTS });
  const attachmentSettings = await settingsOf(`/?id=${SECOND_ORDER}`);
  assert.equal(unprotectConfiguration(attachmentSettings).parent, SECOND_ORDER);
  assert.deepEqual(await comment([OK2]), [201, '']);
  assert.deepEqual(await findings(app, OTHER_RECORD), [], 'the own settings of the page');
  app.store.state.tables.adx_portalcomment = [];
  app.store.state.tables.annotation = [];
  assert.deepEqual(await comment([TEXT], { attachmentSettings }), [400, '{"Message":"wrong type"}']);
  assert.deepEqual(await comment([BIG], { attachmentSettings }), [400, '{"Message":"too big"}']);
  assert.deepEqual(storedComments(app), NOTHING);
  assert.deepEqual(await comment([OK], { attachmentSettings }), [201, '']);
  assert.deepEqual(storedComments(app), stored(OK), 'on the record that the request names');
  const [message, ...more] = await findings(app, OTHER_RECORD);
  assert.deepEqual(more, []);
  for (const part of [ORDER, SECOND_ORDER, 'as on a live site', 'the most generous settings'])
    assert.ok(message.includes(part), part);
});

const OLDER = 'TIMELINE_ATTACHMENT_SETTINGS_OLDER';
test('an open page keeps the file rules it was written with, also after adding is switched off', async (t) => {
  const { app, comment, settingsOf } = await openTimeline(t, { timeline: OWN_TEXTS });
  const address = `/?id=${ORDER}`;
  const long = ['long.txt', 'text/plain', 11 * KB];
  const wrongType = [400, '{"Message":"wrong type"}'];
  assert.deepEqual(await comment([OK]), [201, '']);
  await changeTimeline(app, TEXT_FILES);
  const second = { attachmentSettings: await settingsOf(address) };
  assert.deepEqual(await comment([TEXT], second), [201, ''], 'a fresh page has the new rules');
  assert.deepEqual(await comment([OK], second), [400, '{"Message":"other wrong type"}']);
  assert.deepEqual(await findings(app, OLDER), [], 'a fresh page');
  assert.deepEqual(await comment([OK]), [201, ''], 'the page from before');
  for (const file of [TEXT, long]) assert.deepEqual(await comment([file]), wrongType, file[0]);
  assert.equal((await findings(app, OLDER)).length, 1);
  await changeTimeline(app, { ...TEXT_FILES, CreateEnabled: false });
  const fresh = await (
    await fetch(app.url + address, { headers: signInHeaders(app, CONTACT, { roles: ['Editor'] }) })
  ).text();
  assert.match(fresh, /entity-timeline" data-add-enabled="False"/);
  assert.doesNotMatch(fresh, /modal-addnote|class="addnote/);
  assert.deepEqual(await comment([OK]), [201, '']);
  assert.deepEqual(await comment([TEXT]), wrongType);
  assert.deepEqual(await comment([TEXT], second), [201, '']);
  assert.deepEqual(
    storedComments(app).comments.map((row) => row.notes[0][0]),
    [OK, TEXT, OK, OK, TEXT].map(([name]) => name),
  );
});

// @test-kind security: an older page brings its file rules only: the visitor's rights are those of now, and a form without its Timeline metadata, which was not recorded, takes no file
test('an older page needs the rights on the comment and a form with Timeline metadata', async (t) => {
  const denied = await openTimeline(t, { permissions: without('adx_portalcomment', 'create') });
  await changeTimeline(denied.app, { ...PLAIN, CreateEnabled: false });
  assert.deepEqual(await denied.comment([OK]), NO_CREATE);
  const removed = await openTimeline(t);
  await changeTimeline(removed.app, null);
  assert.deepEqual(await removed.comment([OK]), REFUSED);
  for (const { app } of [denied, removed]) assert.deepEqual(storedComments(app), NOTHING);
});

// @test-kind security: a step of a multistep form that is open while the sources change follows the rules of the changed form, as an open grid does (not recorded; the page of a basic form keeps its rules, recorded 2026-12-24 in two runs)
test('an open step follows the timeline settings of reloaded sources', async (t) => {
  const { app, comment } = await openTimeline(t, { timeline: UNRESTRICTED, step: true });
  await changeTimeline(app, OWN_TEXTS);
  assert.deepEqual(await comment([TEXT]), [400, '{"Message":"wrong type"}']);
  assert.deepEqual(storedComments(app), NOTHING);
  assert.deepEqual(await comment([OK]), [201, '']);
  await changeTimeline(app, null);
  assert.deepEqual(await comment([OK]), REFUSED, 'the form offers no Add any more');
  assert.deepEqual(storedComments(app), stored(OK));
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
