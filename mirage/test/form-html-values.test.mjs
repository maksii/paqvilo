// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs that agree: a signed-in contact posts markup in a multiline column (plain text, or rich text as the editor posts it) of a basic form, or in a plain one of a one-step multistep form, that adds a record, while the site settings of request validation are absent
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'parse5';
import { createSimulator } from '../server.mjs';
import { nativeFormControlIds } from '../lib/native-postback.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { signInHeaders } from '../testing/session.mjs';

const [CONTACT, SITE, ADD, EDIT, READ, STEPS, STEP] = [1, 2, 3, 4, 5, 6, 7].map(
  (n) => `74000000-0000-4000-8000-00000000000${n}`,
);
const MESSAGE =
  'Request validation has detected potentially dangerous input value(s) such as HTML, or script. Please review the input value(s) and try again.';
const REFUSED = ['<script>alert(1)</script>', '<script></script>'];
const STORED = [
  'hello',
  '<b>bold</b>',
  '<p><strong>ok</strong></p>',
  '<img src=x onerror=alert(1)>',
  '<b onclick=alert(1)>x</b>',
  '<a href="https://example.com/">x</a>',
  '<a href="javascript:alert(1)">x</a>',
  'javascript:alert(1)',
  '<a href="vbscript:alert(1)">x</a>',
  'vbscript:alert(1)',
  '<a href="data:text/html,alert(1)">x</a>',
  'data:text/html,alert(1)',
  'Caf&#233; &amp; co',
  '&lt;script&gt;alert(1)&lt;/script&gt;',
  '&#106;avascript:alert(1)',
  '<a href="&#106;avascript:alert(1)">x</a>',
  '<b title="&#65;">x</b>',
  '<iframe src="//example.invalid"></iframe>',
  '<iframe></iframe>',
  '<object></object>',
  '<embed>',
  '<frame>',
  '<frameset></frameset>',
  'a < b & c > d',
  '<b>x',
  '<x>y</x>',
  '<div class="ck-content" data-wrapper="true" dir="ltr" style="font-family: Segoe UI; font-size: 11pt;"><p style="margin: 0;">x</p></div>',
];

const form = (id, name, mode) =>
  `adx_entityformid: ${id}\nadx_name: ${name}\nadx_entityname: x_order\nadx_mode: ${mode}\nadx_recordidquerystringparametername: id`;
const page = (name) => ({
  [`${name}.webpage.yml`]: `adx_webpageid: ${name}\nadx_name: ${name}\nadx_partialurl: ${name === 'add' ? '/' : name}\nadx_pagetemplateid: ${name}${name === 'add' ? '' : '\nadx_parentpageid: add'}`,
  [`${name}.pagetemplate.yml`]: `adx_pagetemplateid: ${name}\nadx_webtemplateid: ${name}`,
  [`${name}.webtemplate.yml`]: `adx_webtemplateid: ${name}\nadx_name: ${name}`,
  [`${name}.webtemplate.source.html`]: `{% ${name === 'steps' ? 'webform' : 'entityform'} name: "${name}" %}`,
});

async function openForms(t, { safeHtml = false } = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'form-html-values-'));
  const owned = ownedFixture(t);
  owned.remove(() => fs.rm(root, { recursive: true, force: true }));
  const files = {
    'website.yml': `adx_websiteid: ${SITE}\nadx_name: Contoso`,
    'sitesetting.yml': `- adx_name: Site/BootstrapV5Enabled\n  adx_value: true${safeHtml ? '\n- adx_name: Site/DisableFormDataSafeHtmlValidation\n  adx_value: false' : ''}`,
    ...page('add'),
    ...page('edit'),
    ...page('read'),
    ...page('steps'),
    'steps.advancedform.yml': `adx_webformid: ${STEPS}\nadx_name: steps\nadx_startstep: ${STEP}\nadx_authenticationrequired: false`,
    'one.advancedformstep.yml': `adx_webformstepid: ${STEP}\nadx_name: one\nadx_webform: ${STEPS}\nadx_type: 100000001\nadx_mode: 100000000\nadx_targetentitylogicalname: x_order`,
    'rich.basicformmetadata.yml': `adx_entityformmetadataid: rich\nadx_entityform: ${ADD}\nadx_type: 100000000\nadx_attributelogicalname: x_rich\nadx_controlstyle: 756150001`,
    'add.basicform.yml': form(ADD, 'add', 100000000),
    'edit.basicform.yml': form(EDIT, 'edit', 100000001),
    'read.basicform.yml': form(READ, 'read', 100000002),
  };
  for (const [name, body] of Object.entries(files)) await fs.writeFile(path.join(root, name), body);
  const schema = {
    entity: 'x_order',
    fields: [
      { name: 'x_name', type: 'text', label: 'Name', dataverseType: 'nvarchar', maxLength: 100 },
      { name: 'x_note', type: 'textarea', label: 'Note', dataverseType: 'memo', maxLength: 4000 },
    ],
  };
  const rich = {
    name: 'x_rich',
    type: 'textarea',
    label: 'Rich',
    dataverseType: 'memo',
    format: 'RichText',
    richText: { name: 'MscrmControls.RichTextEditor.RichTextEditorControl' },
  };
  const app = await createSimulator({
    sourceDir: root,
    watch: false,
    richTextCompatibility: true,
    initial: {
      mappings: {
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
        x_order: {
          entitySet: 'x_orders',
          idColumn: 'x_orderid',
          nameColumn: 'x_name',
          fields: {
            x_name: { dataverseType: 'nvarchar', maxLength: 100 },
            x_note: { dataverseType: 'memo', maxLength: 4000 },
            x_rich: { dataverseType: 'memo', maxLength: 4000 },
          },
        },
      },
      tables: { contact: [{ contactid: CONTACT, fullname: 'Ada' }], x_order: [] },
      permissions: [
        { id: 'p', entity: 'x_order', scope: 'global', roles: ['Editor'], operations: ['read', 'create', 'update'] },
      ],
      settings: { permissionMode: 'enforce' },
      simulator: {
        permissionSource: 'configured',
        componentSchemas: {
          [ADD]: { ...schema, fields: [...schema.fields, rich] },
          [EDIT]: schema,
          [READ]: schema,
          [STEPS]: {
            initialStepId: STEP,
            steps: [{ stepId: STEP, nextStepId: null, title: 'One', mode: 100000000, ...schema }],
          },
        },
      },
    },
  });
  owned.add(() => app.close());
  const headers = signInHeaders(app, CONTACT, { roles: ['Editor'] });
  const add = async (note, { kind = 'entityform', column = 'x_note', wire = note } = {}) => {
    const step = kind === 'webform';
    const controls = nativeFormControlIds(kind, step ? STEPS : ADD);
    const address = step ? `${app.url}/steps/` : app.url;
    // A step belongs to the visitor's session of the form, which its page starts.
    if (step) await (await fetch(address, { headers })).text();
    const response = await fetch(address, {
      method: 'POST',
      redirect: 'manual',
      headers,
      body: new URLSearchParams([
        ['__EVENTTARGET', `${controls.buttons}${step ? 'NextButton' : 'InsertButton'}`],
        ['__EVENTARGUMENT', ''],
        ['__RequestVerificationToken', app.portalToken],
        [`${controls.names}x_name`, 'Order'],
        [`${controls.names}${column}`, wire],
      ]),
    });
    const html = await response.text();
    const notes = app.store.tableRows('x_order').map((row) => row[column]);
    app.store.state.tables.x_order = [];
    return { status: response.status, html, notes };
  };
  /** The text of the field and the elements of a page that shows a record with this note. */
  const show = async (address, note) => {
    app.store.state.tables.x_order = [{ x_orderid: ADD, x_name: 'Order', x_note: note }];
    const html = await (await fetch(`${app.url}${address}?id=${ADD}`, { headers })).text();
    return { note: textOf(byId(html, 'x_note')), page: elements(parse(html)).map(named).join(' ') };
  };
  return { add, show };
}

const elements = (node, found = []) => {
  if (node.tagName) found.push(node);
  for (const child of node.childNodes ?? []) elements(child, found);
  return found;
};
const attribute = (node, name) => node?.attrs?.find((entry) => entry.name === name)?.value;
const textOf = (node) =>
  (node.childNodes ?? []).map((child) => (child.nodeName === '#text' ? child.value : textOf(child))).join('');
const byId = (html, id) => elements(parse(html)).find((node) => attribute(node, 'id') === id);
/** An element as the recording names it: tag, id and classes. */
const named = (node) =>
  [
    node.tagName,
    attribute(node, 'id') && `#${attribute(node, 'id')}`,
    ...(attribute(node, 'class') ?? '')
      .split(/\s+/)
      .filter(Boolean)
      .map((name) => `.${name}`),
  ]
    .filter(Boolean)
    .join('');

test('markup other than a script element is stored as posted', async (t) => {
  const { add } = await openForms(t);
  for (const note of STORED) {
    const { status, html, notes } = await add(note);
    assert.deepEqual([status, notes], [200, [note]]);
    assert.match(attribute(byId(html, 'MessagePanel'), 'class'), /alert-success/, note);
  }
});

test('rich text follows the same rule: the decoded HTML is stored, and a refusal keeps the posted text', async (t) => {
  const { add } = await openForms(t);
  for (const note of STORED) {
    const { status, notes } = await add(note, { column: 'x_rich', wire: JSON.stringify(note) });
    assert.deepEqual([status, notes], [200, [note]]);
  }
  for (const note of REFUSED) {
    const { status, html, notes } = await add(note, { column: 'x_rich', wire: JSON.stringify(note) });
    assert.deepEqual([status, notes], [200, []]);
    assert.equal(textOf(byId(html, 'MessagePanel')), ` ${MESSAGE}`);
    assert.equal(attribute(byId(html, 'x_rich'), 'value'), JSON.stringify(note));
  }
});

test('a multistep form follows the same rule, and its panel has no close button', async (t) => {
  const { add } = await openForms(t);
  for (const note of STORED) {
    const { status, html, notes } = await add(note, { kind: 'webform' });
    assert.deepEqual([status, notes], [302, [note]], html);
  }
  for (const note of REFUSED) {
    const { status, html, notes } = await add(note, { kind: 'webform' });
    assert.deepEqual([status, notes], [200, []]);
    assert.equal(textOf(byId(html, 'x_note')), note);
    const panel = byId(html, 'MessagePanel');
    assert.deepEqual(elements(panel).map(named), [
      'div#MessagePanel.message.alert.error.alert.alert-danger',
      'span#MessageLabel',
      'p.text-danger',
      'span.fa.fa-exclamation-triangle',
    ]);
    assert.equal(textOf(panel), ` ${MESSAGE}`);
    assert.equal(named(panel.parentNode), 'div.row');
    assert.equal(attribute(panel.parentNode.parentNode, 'id'), `WebFormControl_${STEPS.replaceAll('-', '')}`);
    const parts = panel.parentNode.childNodes.filter((node) => node.tagName);
    assert.deepEqual(parts.map(named), [named(panel), 'div#WebFormPanel.crmEntityFormView']);
  }
});

test('a script element is refused above the form, which keeps the posted text', async (t) => {
  const { add } = await openForms(t);
  for (const note of REFUSED) {
    const { status, html, notes } = await add(note);
    assert.deepEqual([status, notes], [200, []]);
    assert.equal(textOf(byId(html, 'x_note')), note);
    const panel = byId(html, 'MessagePanel');
    assert.equal(attribute(panel, 'role'), 'alert');
    assert.deepEqual(elements(panel).map(named), [
      'div#MessagePanel.message.alert.error.alert.alert-danger',
      'input#btnCloseMessage.btn-close',
      'span#MessageLabel',
      'p.text-danger',
      'span.fa.fa-exclamation-triangle',
    ]);
    assert.equal(textOf(panel), ` ${MESSAGE}`);
    assert.equal(attribute(panel.parentNode, 'id'), `EntityFormControl_${ADD.replaceAll('-', '')}`);
    // Mirage's own scripts are left out: the recording has the panel and the form alone.
    const parts = panel.parentNode.childNodes.filter((node) => node.tagName && node.tagName !== 'script');
    assert.deepEqual(parts.map(named), [named(panel), 'div#EntityFormPanel.crmEntityFormView']);
  }
});

// The answers with the setting false: what a plain field refuses, and the addresses that the rich text input saves.
const REFUSED_ADDRESSES = [
  '<a href="javascript:alert(1)">x</a>',
  '<a href="vbscript:alert(1)">x</a>',
  '<a href="data:text/html,alert(1)">x</a>',
  '<a href="&#106;avascript:alert(1)">x</a>',
];
const REFUSED_MARKUP = [
  ...REFUSED,
  '<img src=x onerror=alert(1)>',
  '<b onclick=alert(1)>x</b>',
  '<iframe src="//example.invalid"></iframe>',
  '<iframe></iframe>',
  '<object></object>',
  '<embed>',
  '<frame>',
  '<frameset></frameset>',
  '<x>y</x>',
  STORED.at(-1),
];
// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs that agree: the same 29 texts on the same three targets while Site/DisableFormDataSafeHtmlValidation is false
test('with the safe HTML rule each target refuses and stores what a live site does', async (t) => {
  const { add } = await openForms(t, { safeHtml: true });
  const plain = new Set([...REFUSED_MARKUP, ...REFUSED_ADDRESSES]);
  for (const [refused, saved, target] of [
    [plain, 200, () => ({})],
    [plain, 302, () => ({ kind: 'webform' })],
    [new Set(REFUSED_MARKUP), 200, (note) => ({ column: 'x_rich', wire: JSON.stringify(note) })],
  ])
    for (const note of [...REFUSED, ...STORED]) {
      const { status, html, notes } = await add(note, target(note));
      const expected = refused.has(note) ? [200, []] : [saved, [note]];
      assert.deepEqual([note, status, notes], [note, ...expected]);
      if (refused.has(note)) assert.equal(textOf(byId(html, 'MessagePanel')), ` ${MESSAGE}`, note);
    }
});

// @test-kind security: tags, attributes and addresses that were not recorded with the setting false keep the stricter answer, also when a saved tag stands inside or beside them
test('the safe HTML rule refuses markup that was not recorded', async (t) => {
  const { add } = await openForms(t, { safeHtml: true });
  for (const note of [
    '<i>x</i>',
    '<svg/onload=alert(1)>',
    '<!-- x -->',
    '<a href="http://example.com/">x</a>',
    '<a href="https://example.com/" onclick="alert(1)">x</a>',
    '<b title="x" onclick="alert(1)">x</b>',
    '<img <b>src=x onerror=alert(1)>',
    '<<svg onload=alert(1)>',
  ])
    for (const target of [{}, { column: 'x_rich', wire: JSON.stringify(note) }]) {
      const { html, notes } = await add(note, target);
      assert.deepEqual([note, notes], [note, []]);
      assert.equal(textOf(byId(html, 'MessagePanel')), ` ${MESSAGE}`, note);
    }
});

// @test-kind security: stored markup is shown as text: the edit form and the read-only form of the record have the same elements as with a plain text (how a live site shows it is not part of the recording)
test('a form shows stored markup as text', async (t) => {
  const { show } = await openForms(t);
  for (const address of ['/edit/', '/read/']) {
    const plain = await show(address, 'plain');
    assert.equal(plain.note, 'plain');
    for (const note of [...REFUSED, ...STORED])
      assert.deepEqual(await show(address, note), { note, page: plain.page }, address);
  }
});
