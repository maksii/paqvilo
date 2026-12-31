// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs that agree: what a basic form with the rich text editor posts in the column's hidden input and stores, for an untouched, typed, emptied and formatted text and for an edited stored value (list item ids are random)
import test from 'node:test';
import assert from 'node:assert/strict';
import { signInContext } from '../testing/session.mjs';
import { CONTACT, basicForm, formMetadata, rowId, ticketSite } from '../test/support/ticket-forms-site.mjs';
import { wrappedRichText } from '../test/support/rich-text-value.mjs';
import { fileScope, sharedBrowser } from './shared-browser.mjs';

const browser = sharedBrowser({ headless: true });
const RECORD = rowId('d', 1);
const RICH = {
  name: 'x_rich',
  type: 'textarea',
  dataverseType: 'memo',
  format: 'RichText',
  label: 'Rich',
  richText: { name: 'MscrmControls.RichTextEditor.RichTextEditorControl' },
};

// One portal for each form and set of options, closed with the file. The tests change the tickets only, and every
// opening starts from its own: no tickets for the Insert form, the one row with its stored value for the Edit form.
const portals = new Map();
const shared = fileScope();
function portal(form, options) {
  const key = JSON.stringify([form, options]);
  if (!portals.has(key))
    portals.set(
      key,
      ticketSite(shared, {
        liquid: `{% entityform name: "${form}" %}`,
        files: {
          [`${form}.basicform.yml`]: basicForm(form, form),
          'rich.basicformmetadata.yml': formMetadata('rich', form, 'x_rich', 'adx_controlstyle: 756150001'),
        },
        schemas: { [form]: { entity: 'x_ticket', mode: form === 'edit' ? 100000001 : 100000000, fields: [RICH] } },
        mutate: (initial) => {
          initial.mappings.x_ticket.fields.x_rich = { dataverseType: 'memo', maxLength: 4000 };
          initial.tables.x_ticket = [];
        },
        options: { richTextCompatibility: true, ...options },
      }),
    );
  return portals.get(key);
}

/** Opens an Insert form, or the Edit form of a row that holds `stored`. */
async function open(t, form, stored = null, options = {}) {
  const site = await portal(form, options);
  await site.app.store.transact(() => {
    site.app.store.state.tables.x_ticket = form === 'edit' ? [{ x_ticketid: RECORD, x_rich: stored }] : [];
  });
  const page = await browser.page(t);
  await signInContext(page.context(), site.app, CONTACT, { roles: ['Member'] });
  await page.goto(site.app.url + (form === 'edit' ? `/?id=${RECORD}` : '/'));
  await page.locator('[data-sim-richtext-editor][data-mounted=ready]').waitFor();
  const body = page.locator('.ck-editor__editable');
  return {
    page,
    body,
    stored: () => site.rows('x_ticket')[0].x_rich ?? null,
    count: () => site.rows('x_ticket').length,
    press: (name) => page.getByRole('button', { name }).click(),
    /** Presses the form's button: the posted text of the column and the stored value. */
    save: async () => {
      const sent = page.waitForRequest((request) => request.method() === 'POST' && request.isNavigationRequest());
      const answered = page.waitForResponse((response) => response.request().method() === 'POST');
      await page.locator(form === 'edit' ? '#UpdateButton' : '#InsertButton').click();
      const type = (await sent).headers()['content-type'];
      const posted = await new Response((await sent).postDataBuffer(), {
        headers: { 'content-type': type },
      }).formData();
      assert.equal((await answered).status(), 200);
      const [value] = [...posted].filter(([name]) => name.endsWith('$x_rich')).map(([, text]) => text);
      return { posted: value, stored: site.rows('x_ticket')[0].x_rich ?? null };
    },
  };
}
const written = (html) => ({ posted: JSON.stringify(html), stored: html });
const caretToEnd = (body) =>
  body.evaluate((element) => {
    const range = element.ownerDocument.createRange();
    let last = element;
    while (last.lastChild) last = last.lastChild;
    range.selectNodeContents(last);
    range.collapse(false);
    element.focus();
    const selection = element.ownerDocument.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });

test('an untouched Insert form posts an empty string and stores null, also after the editor had the focus', async (t) => {
  const { page, body, save } = await open(t, 'insert');
  await body.click();
  await page.locator('#InsertButton').focus();
  assert.deepEqual(await save(), { posted: '', stored: null });
});

test('typed text is posted in the wrapper with its paragraph style', async (t) => {
  const { page, body, save } = await open(t, 'insert');
  await body.click();
  await page.keyboard.type('Hello');
  assert.deepEqual(await save(), written(wrappedRichText('<p style="margin: 0;">Hello</p>')));
});

test('text that is typed and deleted is posted as "" and stored as null', async (t) => {
  const { page, body, save } = await open(t, 'insert');
  await body.click();
  await page.keyboard.type('Hello');
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Backspace');
  assert.deepEqual(await save(), { posted: '""', stored: null });
});

test('bold, markup characters, a bulleted list and a link', async (t) => {
  const { page, body, press, save } = await open(t, 'insert');
  await body.click();
  await page.keyboard.type('Plain ');
  await press('Bold');
  await page.keyboard.type('bold');
  await press('Bold');
  await page.keyboard.type(' end & <i>');
  await page.keyboard.press('Enter');
  await press('Bulleted List');
  await page.keyboard.type('one');
  await page.keyboard.press('Enter');
  await page.keyboard.type('two');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  const address = 'https://example.com/a?b=1&c=2';
  await page.keyboard.type('See ');
  page.once('dialog', (dialog) => dialog.accept(address));
  await press('Create or modify a link');
  const { posted, stored } = await save();
  assert.equal(posted, JSON.stringify(stored));
  const ids = [...stored.matchAll(/data-list-item-id="(e[0-9a-f]{32})"/g)].map(([, id]) => id);
  assert.equal(new Set(ids).size, 2);
  assert.equal(
    stored,
    wrappedRichText(
      `<p style="margin: 0;">Plain <strong>bold</strong> end &amp; &lt;i&gt;</p><ul style="list-style-position: inside;"><li data-list-item-id="${ids[0]}">one</li><li data-list-item-id="${ids[1]}">two</li></ul><p style="margin: 0;">See <a href="https://example.com/a?b=1&amp;c=2">https://example.com/a?b=1&amp;c=2</a></p>`,
    ),
  );
});

/** Selects a word of the editor's text and presses a button of the toolbar. */
async function mark({ body, press }, word, name) {
  await body.evaluate((element, text) => {
    const walker = element.ownerDocument.createTreeWalker(element, 4);
    while (walker.nextNode()) {
      const start = walker.currentNode.data.indexOf(text);
      if (start < 0) continue;
      element.focus();
      element.ownerDocument
        .getSelection()
        .setBaseAndExtent(walker.currentNode, start, walker.currentNode, start + text.length);
      return;
    }
    throw new Error(`The editor has no text ${text}`);
  }, word);
  await press(name);
}

test('italic, underline, strikethrough, subscript and superscript of selected words', async (t) => {
  const editor = await open(t, 'insert');
  await editor.body.click();
  await editor.page.keyboard.type('italic underline strike below above plain');
  for (const [word, name] of [
    ['italic', 'Italic'],
    ['underline', 'Underline'],
    ['strike', 'Strikethrough'],
    ['below', 'Subscript'],
    ['above', 'Superscript'],
  ])
    await mark(editor, word, name);
  assert.deepEqual(
    await editor.save(),
    written(
      wrappedRichText(
        '<p style="margin: 0;"><i>italic</i> <u>underline</u> <s>strike</s> <sub>below</sub> <sup>above</sup> plain</p>',
      ),
    ),
  );
});

test('a numbered list, and an item whose whole text is italic', async (t) => {
  const editor = await open(t, 'insert');
  const { page, body, press, save } = editor;
  await body.click();
  await press('Numbered List');
  await page.keyboard.type('one');
  await page.keyboard.press('Enter');
  await page.keyboard.type('two');
  await mark(editor, 'one', 'Italic');
  const { posted, stored } = await save();
  assert.equal(posted, JSON.stringify(stored));
  const ids = [...stored.matchAll(/data-list-item-id="(e[0-9a-f]{32})"/g)].map(([, id]) => id);
  assert.equal(new Set(ids).size, 2);
  assert.equal(
    stored,
    wrappedRichText(
      `<ol style="list-style-position: inside;"><li class="ck-list-marker-italic" data-list-item-id="${ids[0]}"><i>one</i></li><li data-list-item-id="${ids[1]}">two</li></ol>`,
    ),
  );
});

test('script markup: typed it is text, pasted it is dropped, written into the hidden input it is refused', async (t) => {
  const typed = await open(t, 'insert');
  await typed.body.click();
  await typed.page.keyboard.type('<script>alert(1)</script>');
  assert.deepEqual(
    await typed.save(),
    written(wrappedRichText('<p style="margin: 0;">&lt;script&gt;alert(1)&lt;/script&gt;</p>')),
  );
  const html = '<p>a</p><script>alert(1)</script><p>b</p>';
  const pasted = await open(t, 'insert');
  await pasted.body.click();
  await pasted.body.evaluate((element, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/html', text);
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, html);
  assert.deepEqual(
    await pasted.save(),
    written(wrappedRichText('<p style="margin: 0;">a</p><p style="margin: 0;">b</p>')),
  );
  const forced = await open(t, 'insert');
  await forced.page.evaluate((text) => (document.getElementById('x_rich').value = text), JSON.stringify(html));
  await forced.page.locator('#InsertButton').click();
  await forced.page.locator('#MessagePanel.alert-danger').waitFor();
  assert.match(await forced.page.locator('#MessageLabel').innerText(), /^\s*Request validation has detected/);
  assert.equal(await forced.page.locator('#x_rich').inputValue(), JSON.stringify(html));
  assert.equal(forced.count(), 0);
});

// @test-kind unproven: what the hosted editor writes when a part of an item is italic, or when the italic is taken back, was not recorded
test('an item that is not italic as a whole has no class for it', async (t) => {
  const item = (attributes, html) =>
    wrappedRichText(`<ol style="list-style-position: inside;"><li${attributes}>${html}</li></ol>`);
  const id = ` data-list-item-id="e${'0'.repeat(32)}"`;
  const part = await open(t, 'edit', item(id, 'one two'));
  await mark(part, 'one', 'Italic');
  assert.equal((await part.save()).stored, item(id, '<i>one</i> two'));
  const taken = await open(t, 'edit', item(` class="ck-list-marker-italic"${id}`, '<i>one</i>'));
  await mark(taken, 'one', 'Italic');
  assert.equal((await taken.save()).stored, item(id, 'one'));
});

test('a stored value without a change is posted as it is stored', async (t) => {
  const { page, body, save } = await open(t, 'edit', '<p>Before <b>bold</b></p>');
  await body.click();
  await page.keyboard.press('End');
  assert.deepEqual(await save(), written('<p>Before <b>bold</b></p>'));
});

test('the first change brings the wrapper and the paragraph style, and a stored b stays a b', async (t) => {
  const { page, body, save } = await open(t, 'edit', '<p>Before <b>bold</b></p>');
  await caretToEnd(body);
  await page.keyboard.type(' more');
  assert.deepEqual(await save(), written(wrappedRichText('<p style="margin: 0;">Before <b>bold more</b></p>')));
});

test('an emptied stored value is posted as "" and stored as null', async (t) => {
  const { page, body, save } = await open(t, 'edit', '<p>Before</p>');
  await body.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Backspace');
  assert.deepEqual(await save(), { posted: '""', stored: null });
});

test('an untouched Edit form of a row without a value posts an empty string', async (t) => {
  const { save } = await open(t, 'edit');
  assert.deepEqual(await save(), { posted: '', stored: null });
});

// @test-kind unproven: a value that already has the wrapper was not recorded with a change; Mirage writes the wrapper once
test('a changed value that already has the wrapper gets no second one', async (t) => {
  const { page, body, save } = await open(t, 'edit', wrappedRichText('<p style="margin: 0;">Hello</p>'));
  assert.equal(await body.innerHTML(), '<p style="margin: 0;">Hello</p>');
  await caretToEnd(body);
  await page.keyboard.type(' again');
  assert.deepEqual(await save(), written(wrappedRichText('<p style="margin: 0;">Hello again</p>')));
});

// @test-kind unproven: the recorded marks were set on selected words, not before typing, and what a block quote writes was recorded in one run only
test('the other commands format the text of the editor, also when another field has the selection', async (t) => {
  const { page, press, save, body } = await open(t, 'edit', '<p>Stored</p>');
  await caretToEnd(body);
  await page.keyboard.press('Enter');
  for (const name of ['Italic', 'Underline', 'Strikethrough', 'Subscript', 'Superscript']) {
    await press(name);
    await page.keyboard.type(name);
    await press(name);
  }
  await page.keyboard.press('Enter');
  await press('Block Quote');
  await page.keyboard.type('Quote');
  const { stored } = await save();
  assert.equal(
    stored,
    wrappedRichText(
      '<p style="margin: 0;">Stored</p><p style="margin: 0;"><i>Italic</i><u>Underline</u><s>Strikethrough</s><sub>Subscript</sub><sup>Superscript</sup></p><blockquote>Quote</blockquote>',
    ),
  );
});

// @test-kind security: the link command takes an address only as far as the sanitizer lets it, and changes nothing outside the editor
test('the link command writes no script address and leaves the page outside the editor alone', async (t) => {
  const { page, body, press } = await open(t, 'edit', '<p>Stored</p>');
  const outside = await page.evaluate(() => {
    const text = document.createElement('p');
    text.contentEditable = 'true';
    text.id = 'outside';
    text.textContent = 'Outside';
    document.body.append(text);
    getSelection().selectAllChildren(text);
    return text.outerHTML;
  });
  for (const address of ['javascript:window.ran=1', ' JaVaScRiPt:window.ran=1', 'data:text/html,<script>1</script>']) {
    page.once('dialog', (dialog) => dialog.accept(address));
    await press('Create or modify a link');
  }
  assert.equal(await body.locator('a').count(), 0);
  page.once('dialog', (dialog) => dialog.accept('https://example.com/'));
  await press('Create or modify a link');
  await press('Bold');
  await page.keyboard.type('bold');
  assert.equal(await page.evaluate(() => document.getElementById('outside').outerHTML), outside);
  assert.equal(await body.locator('p').innerText(), 'Storedhttps://example.com/bold');
});

const EDITOR =
  "const editor = window.CKEDITOR.instances.x_rich_editor; const input = document.getElementById('x_rich');";
// @test-kind contract: no call of the editor API, the client API or the form's own checks changes a value that nobody edited; the hosted editor posts such a value as it is stored
for (const [name, script] of [
  ['updateElement', 'editor.updateElement(); editor.updateElement();'],
  ['setData with the text of getData', 'editor.setData(editor.getData());'],
  ['setData with the text of the source field', "editor.setData(document.getElementById('x_rich_editor').value);"],
  ['setData, then updateElement', 'editor.setData(editor.getData()); editor.updateElement();'],
  [
    'focus and blur',
    "editor.focus(); document.activeElement.blur(); editor.editable().dispatchEvent(new Event('input'));",
  ],
  ['the form checks', "window.Page_ClientValidate?.(''); window.Page_ClientValidate?.();"],
  ['destroy', 'editor.updateElement(); editor.destroy();'],
  [
    'setValue with the text of getValue',
    "const pages = await window.Microsoft.PowerPages.onPagesClientApiReady(); const control = pages.currentPage.forms.getFormByName('edit').getControlByLogicalName('x_rich'); control.setValue(control.getValue());",
  ],
])
  test(`a stored value stays byte for byte after ${name}`, async (t) => {
    for (const value of ['plain text', '<p>a</p>tail', 'a\r\nb &amp; "c"', '<P CLASS=x>up', '<!-- c --><p>q</p>']) {
      const { page, save } = await open(t, 'edit', value);
      const before = await page.locator('#x_rich').inputValue();
      await page.evaluate(`(async () => { ${EDITOR} window.sent = input.value; ${script} })()`);
      assert.equal(await page.locator('#x_rich').inputValue(), before, value);
      assert.deepEqual(await save(), { posted: before, stored: value }, value);
    }
  });

// @test-kind contract: a value that a script sets is written as before, also when it is set back or written past the editor
test('a value that a script sets is taken, and updateElement keeps it', async (t) => {
  for (const [script, expected] of [
    ["editor.setData('new'); editor.updateElement();", '<p>new</p>'],
    ["editor.setData('new'); editor.setData('plain text');", '<p>plain text</p>'],
    ['editor.setData(\'<p onclick="x()">new</p>\');', '<p>new</p>'],
    ["editor.setData(''); editor.updateElement();", null],
    [
      "editor.editable().innerHTML = '<p>new</p>'; editor.updateElement();",
      wrappedRichText('<p style="margin: 0;">new</p>'),
    ],
    ["input.value = JSON.stringify('past'); editor.updateElement();", 'plain text'],
  ]) {
    const { page, save } = await open(t, 'edit', 'plain text');
    await page.evaluate(`(() => { ${EDITOR} ${script} })()`);
    assert.equal((await save()).stored, expected, script);
  }
});

// @test-kind contract: the local JSON transport saves an untouched empty editor and an emptied one as null, as the form post does
test('the JSON transport saves an untouched and an emptied editor as null', async (t) => {
  const json = { observed: { nativeFormTransport: 'json', evidence: 'Invented loopback JSON transport fixture' } };
  for (const before of [null, '<p>Before</p>']) {
    const { page, body, stored } = await open(t, 'edit', before, json);
    if (before) {
      await body.click();
      await page.keyboard.press('ControlOrMeta+A');
      await page.keyboard.press('Backspace');
    }
    const answered = page.waitForResponse((response) => response.request().method() === 'POST');
    await page.locator('#UpdateButton').click();
    assert.equal((await answered).status(), 200);
    assert.equal(stored(), null);
  }
});

// @test-kind security: markup in a stored value, also inside the editor's wrapper, neither runs in the editor nor is posted again once the author changed the text
test('a stored wrapper does not carry executable markup into the editor or a changed value', async (t) => {
  const unsafe =
    '<p>Kept</p><img src="/invented-missing.png" onerror="top.richTextExecuted=true"><a href="javascript:top.richTextExecuted=true">Link</a><script>top.richTextExecuted=true</script>';
  const { page, body, save } = await open(t, 'edit', wrappedRichText(unsafe));
  await body.locator('img').evaluate((image) => image.complete || new Promise((done) => (image.onerror = done)));
  assert.equal(await body.locator('script,[onerror],[href]').count(), 0);
  await caretToEnd(body);
  await page.keyboard.type(' more');
  const { stored } = await save();
  assert.match(stored, /^<div class="ck-content" data-wrapper="true"/);
  assert.match(stored, /Kept/);
  assert.doesNotMatch(stored, /<script|onerror|javascript:/i);
  assert.equal(await page.evaluate(() => window.richTextExecuted), undefined);
});
