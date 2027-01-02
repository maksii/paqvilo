// @test-kind contract: Paqvilo local rich text runtime (compatibility editor and captured-editor adapter) bound to the native JSON hidden input of a form field
import test from 'node:test';
import assert from 'node:assert/strict';
import { openPortalPage, postBack, sharedBrowser, statefulSimulatorPage } from './shared-browser.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { AssetCache } from '../lib/asset-cache.mjs';
import { authoredRichText } from '../test/support/rich-text-value.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

// One browser for the file; every test gets a context of its own.
const browser = sharedBrowser({ headless: true });

const editorToolbar = (page) => page.getByRole('toolbar', { name: 'Editor', exact: true });
/** A toolbar too narrow for the hosted buttons shows one row; "More items" opens the others in place. */
const unfold = (page) => editorToolbar(page).getByRole('button', { name: 'More items', exact: true }).click();
const editorBody = (page) => page.locator('.ck-editor__editable');
async function fixture(
  t,
  {
    compatibility = false,
    mode = 100000000,
    readOnly = false,
    script = null,
    capturedEditor,
    sharedProps = { height: 185 },
    stylePolicy,
    observed = null,
  } = {},
) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'rte-browser-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const files = {
    'website.yml': 'adx_websiteid: site\nadx_name: Test',
    'web-pages/home/Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_isroot: true\nadx_partialurl: /\nadx_pagetemplateid: template',
    'page-templates/Main.pagetemplate.yml': 'adx_pagetemplateid: template\nadx_name: Main\nadx_webtemplateid: main',
    'web-templates/main/Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'web-templates/main/Main.webtemplate.source.html': '{% entityform name: "Narrative" %}',
    'basic-forms/Narrative.basicform.yml': `adx_entityformid: narrative-form\nadx_name: Narrative\nadx_entityname: example\nadx_mode: ${mode}`,
    // The editor renders with code component metadata only (formRichTextField).
    'basic-forms/Narrative.narrative.basicformmetadata.yml':
      'adx_entityformmetadataid: narrative-editor\nadx_entityform: narrative-form\nadx_type: 100000000\nadx_attributelogicalname: narrative\nadx_controlstyle: 756150001',
    // Native custom JavaScript precedes the form markup, so it observes after ready.
    'basic-forms/Narrative.basicform.custom_javascript.js':
      script ??
      `document.addEventListener('DOMContentLoaded',()=>{window.richChanges=[];$('#narrative').on('change',function(){const html=this.value?JSON.parse(this.value):'';window.richChanges.push({html,text:$('<div>').html(html).text()});}).each(function(){new MutationObserver(changes=>{const value=changes[0].target.value;window.observedHTML=value?JSON.parse(value):'';const doc=new DOMParser().parseFromString(window.observedHTML,'text/html');window.observedText=doc.body.textContent;}).observe(this,{attributes:true});});});`,
  };
  if (stylePolicy) {
    files['site-settings/Styles.sitesetting.yml'] =
      `adx_sitesettingid: styles\nadx_name: HTTP/Content-Security-Policy\nadx_value: "${stylePolicy}"`;
  }
  for (const [name, value] of Object.entries(files)) {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, value);
  }
  const initial = {
    tables: {
      example: mode === 100000000 ? [] : [{ exampleid: '11111111-1111-4111-8111-111111111111', narrative: '' }],
    },
    mappings: { example: { entitySet: 'examples', idColumn: 'exampleid' } },
    permissions: [],
    settings: { permissionMode: 'permissive' },
    simulator: {
      identity: { id: 'editor' },
      componentSchemas: {
        'narrative-form': {
          entity: 'example',
          fields: [
            {
              name: 'narrative',
              type: 'textarea',
              readOnly,
              richText: {
                name: 'MscrmControls.RichTextEditor.RichTextEditorControl',
              },
            },
          ],
        },
      },
    },
  };
  if (capturedEditor) {
    const origin = 'https://editor-fixture.invalid';
    const base = '/webresources/msdyn_/RichTextEditorControl/';
    const config = base + 'RTEGlobalConfiguration.json';
    const library = base + 'libs/ckeditor_latest/';
    const cache = await new AssetCache({ directory: path.join(root, 'assets'), origin }).init();
    await cache.capture([config, library + 'ckeditor.js', library + 'lang/en.js'], {
      origin,
      request: async (resource) => ({
        status: 200,
        headers: { 'content-type': resource === config ? 'application/json' : 'application/javascript' },
        body: Buffer.from(
          resource === config ? JSON.stringify({ defaultSupportedProps: sharedProps }) : capturedEditor,
        ),
      }),
    });
    initial.simulator.live = { origin };
  }
  return statefulSimulatorPage(t, browser, {
    root,
    state: initial,
    ...(capturedEditor ? {} : { richTextCompatibility: compatibility }),
    ...(observed ? { observed: { ...observed, evidence: 'Invented observation' } } : {}),
  });
}

test('rich text editor changes preserve native JSON binding, authored observers and stored HTML through native form submit', async (t) => {
  const { app, page, errors } = await fixture(t, {
    capturedEditor: `window.CKEDITOR={replace(id,config){const node=document.getElementById(id),editable=document.createElement('div');editable.contentEditable=!config.readOnly;editable.className='cke_editable';editable.dataset.height=config.height;editable.setAttribute('role','textbox');editable.setAttribute('aria-label','Narrative editor');editable.innerHTML=node.value;node.after(editable);node.hidden=true;const handlers={};editable.addEventListener('input',()=>handlers.change?.());setTimeout(()=>handlers.instanceReady?.(),0);return{getData:()=>editable.innerHTML,on:(event,fn)=>handlers[event]=fn};}};`,
  });
  await page.goto(app.url);
  await page.locator('[data-sim-richtext-editor][data-mounted=ready]').waitFor();
  assert.equal(await page.locator('.sim-richtext-toolbar').count(), 0);
  assert.equal(await page.evaluate(() => document.adoptedStyleSheets.length), 0);
  assert.equal(await page.getByRole('textbox', { name: 'Narrative editor' }).getAttribute('data-height'), '185');
  await page.getByRole('textbox', { name: 'Narrative editor' }).fill('Meaningful scope change');
  const expected = '<div><strong>Meaningful scope change</strong></div>';
  await page.getByRole('textbox', { name: 'Narrative editor' }).evaluate((editor, html) => {
    editor.innerHTML = html;
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  }, expected);
  assert.equal(await page.locator('#narrative').inputValue(), JSON.stringify(expected));
  await page.waitForFunction(() => window.observedText === 'Meaningful scope change');
  // OOB inline postback still runs when authored validation scripts trigger a
  // disabled submit control programmatically; a disabled physical click cannot.
  await page.locator('#InsertButton').evaluate((button) => {
    button.disabled = true;
    button.click();
  });
  assert.equal(app.store.snapshot().tables.example.length, 0);
  // The native form posts the page back; the response is the re-rendered page.
  const saved = page.waitForResponse(
    (response) => response.request().isNavigationRequest() && response.request().method() === 'POST',
  );
  await page
    .locator('#InsertButton')
    .evaluate((button) => button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
  assert.equal((await saved).status(), 200);
  assert.equal(app.store.snapshot().tables.example[0].narrative, expected);
  assert.deepEqual(errors, []);
});

// The empty value: by default no value (test/richtext-empty-hidden-value-observation.test.mjs); with
// observed.richTextEmptyValue json-string, the JSON string of empty HTML (""). A column the author emptied posts "" and
// stores null in both.
for (const emptyValue of ['json-string', 'absent'])
  test(`compatibility HTML survives repeated edit/postback/reopen cycles with authored jQuery observers and bounded events (${emptyValue} empty value)`, async (t) => {
    const { app, page, errors } = await fixture(t, {
      compatibility: true,
      mode: 100000001,
      observed: emptyValue === 'absent' ? null : { richTextEmptyValue: 'json-string' },
    });
    const bound = (html) => (html || emptyValue !== 'absent' ? JSON.stringify(html) : '');
    const url = app.url + '/?id=11111111-1111-4111-8111-111111111111';
    const ready = async () => {
      await openPortalPage(page, url, { waitUntil: 'domcontentloaded' });
      await page.locator('[data-sim-richtext-editor][data-mounted=ready]').waitFor();
    };
    await ready();
    assert.equal(await page.locator('#narrative').inputValue(), bound(''));
    for (const html of [
      '<p title="quoted">Formatted <strong>HTML</strong> &amp; more</p>',
      'Plain &amp; quoted "text"',
      '<table><tbody><tr><td>Table "content"</td></tr></tbody></table>',
      '<pre>  Code &amp; text\nsecond line</pre>',
      '',
    ]) {
      const expected = authoredRichText(!html || /^<(?:p|table|pre)\b/.test(html) ? html : '<p>' + html + '</p>');
      await editorBody(page).evaluate((body, html) => {
        body.innerHTML = html;
        body.dispatchEvent(new Event('input', { bubbles: true }));
      }, html);
      assert.equal(await page.locator('#narrative').inputValue(), JSON.stringify(expected));
      const events = await page.evaluate(() => {
        const editor = window.CKEDITOR.instances.narrative_editor;
        const before = window.richChanges.length;
        editor.updateElement();
        editor.updateElement();
        return { before, after: window.richChanges.length, last: window.richChanges.at(-1) };
      });
      assert.equal(events.before, 1);
      assert.equal(events.after, events.before, 'unchanged sync does not repeat authored change handlers');
      assert.equal(events.last.html, expected);
      assert.equal((await postBack(page, '#UpdateButton')).status(), 200);
      const stored = app.store.snapshot().tables.example[0].narrative;
      assert.equal(stored ?? null, expected || null);
      await ready();
      assert.equal(await page.locator('#narrative').inputValue(), bound(expected));
      assert.equal(
        await page.evaluate(() => window.CKEDITOR.instances.narrative_editor.getData()),
        expected,
        'reopening preserves paragraph structure',
      );
      assert.deepEqual(await page.evaluate(() => window.richChanges), [], 'loading is not a user change');
    }
    assert.deepEqual(errors, []);
  });

// @test-kind observation: the settings and icons that the hosted RichTextEditorControl gives its editor, read once on a hosted form (2027-01-01) and repeated here with invented values
test('a captured editor gets the plugins, placeholder and skin icons that the hosted control gives it', async (t) => {
  const { app, page, errors } = await fixture(t, {
    sharedProps: { height: 185, skin: 'superowa', extraPlugins: 'autogrow,font', removePlugins: 'scayt' },
    capturedEditor: `window.CKEDITOR={skin:{icons:{bold:{path:'plugins/icons.png',offset:-264}}},addCss(css){window.editorCss=(window.editorCss??'')+css},replace(id,config){window.editorConfig=config;setTimeout(()=>window.editorReady?.(),0);return{getData:()=>'',on:(event,fn)=>{if(event==='instanceReady')window.editorReady=fn}}}};`,
  });
  await page.goto(app.url);
  await page.locator('[data-sim-richtext-editor][data-mounted=ready]').waitFor();
  const seen = await page.evaluate(() => ({
    config: window.editorConfig,
    css: window.editorCss,
    icons: ['bold', 'undo', 'table'].map((name) => window.CKEDITOR.skin.icons[name]),
  }));
  const plugins = seen.config.extraPlugins.split(',');
  for (const name of ['autogrow', 'font', 'rteplaceholder']) assert.ok(plugins.includes(name), name);
  assert.deepEqual(seen.config.removePlugins.split(','), ['scayt', 'uploadfile', 'collapser']);
  assert.equal(seen.config.rteplaceholder, 'Enter text...');
  assert.equal(seen.config.autoGrow_minHeight, 185);
  assert.equal(seen.config.resize_enabled, false);
  assert.match(seen.css, /margin:8px/);
  assert.deepEqual(
    seen.icons.map(({ offset, bgsize }) => [offset, bgsize]),
    [
      [-24, '16px'],
      [-2016, '16px'],
      [-1920, '16px'],
    ],
  );
  assert.match(seen.icons[0].path, /\/skins\/superowa\/icons_hidpi\.png$/);
  assert.deepEqual(errors, []);
});

test('the compatibility toolbar fits a constrained form and its commands persist at desktop and narrow widths', async (t) => {
  const { app, page, errors } = await fixture(t, { compatibility: true, mode: 100000001 });
  const url = app.url + '/?id=11111111-1111-4111-8111-111111111111';
  const control = page.locator('[data-sim-richtext-editor][data-mounted=ready]');
  const toolbar = editorToolbar(page);
  const body = editorBody(page);
  const commands = [
    ['Bold', 'b,strong', '<strong>'],
    ['Italic', 'i,em', '<i>'],
    ['Underline', 'u', '<u>'],
    ['Bulleted List', 'ul li', '<ul style='],
    ['Numbered List', 'ol li', '<ol style='],
  ];
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(url);
    await control.waitFor();
    await page.addStyleTag({ content: '#EntityFormPanel { width: min(520px, 54vw); }' });
    await unfold(page);
    const bounds = await control.boundingBox();
    assert.ok(bounds.width < width);
    for (const surface of [toolbar, body]) {
      const box = await surface.boundingBox();
      assert.ok(Math.abs(box.x - bounds.x) < 1);
      assert.ok(Math.abs(box.width - bounds.width) < 1);
    }
    const layout = await toolbar.evaluate((element) => ({
      gap: Number.parseFloat(getComputedStyle(element).rowGap),
      boxes: [...element.children].map((button) => button.getBoundingClientRect().toJSON()),
    }));
    assert.ok(layout.gap > 0);
    assert.ok(new Set(layout.boxes.map(({ y }) => y)).size > 1);
    for (const box of layout.boxes) assert.ok(box.left >= bounds.x && box.right <= Math.ceil(bounds.x + bounds.width));
    await toolbar.evaluate((element) => {
      const before = document.createElement('button');
      before.textContent = 'Before toolbar';
      element.before(before);
      before.focus();
    });
    for (const button of await toolbar.getByRole('button').all()) {
      await page.keyboard.press('Tab');
      const name = await button.textContent();
      const focus = await button.evaluate((button) => {
        const { outlineStyle, outlineWidth } = getComputedStyle(button);
        return [document.activeElement === button, outlineStyle, outlineWidth];
      });
      assert.deepEqual(focus, [true, 'solid', '2px'], name);
    }

    await body.evaluate((element) => {
      element.innerHTML =
        '<p>Bold</p><p>Italic</p><p>Underline</p><p>Bulleted List</p><p>Separator</p><p>Numbered List</p>';
      element.dispatchEvent(new Event('input', { bubbles: true }));
    });
    for (const [name, selector, markup] of commands) {
      await body.getByText(name, { exact: true }).evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const selection = document.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      });
      const button = toolbar.getByRole('button', { name });
      if (width === 390) await button.press('Enter');
      else await button.click();
      assert.equal(await body.locator(selector).count(), 1, `${name} applies to the selection`);
      assert.equal(await body.locator(selector).textContent(), name);
      assert.ok(JSON.parse(await page.locator('#narrative').inputValue()).includes(markup), name);
    }
    const expected = JSON.parse(await page.locator('#narrative').inputValue());
    assert.equal((await postBack(page, '#UpdateButton')).status(), 200);
    assert.equal(app.store.snapshot().tables.example[0].narrative, expected);
    await page.goto(url);
    await control.waitFor();
    assert.equal(JSON.parse(await page.locator('#narrative').inputValue()), expected);
    for (const [name, selector] of commands) assert.equal(await body.locator(selector).textContent(), name);
  }
  assert.deepEqual(errors, []);
});

// @test-kind observation: recorded 2027-01-01 on a standard and an enhanced Power Pages site, one reading each: the toolbar of the rich text control is one row at 1207 and at 342 pixels; at 342 the last button is "More items", which goes when it is pressed and leaves every item in rows
test('a narrow toolbar shows one row with "More items", which opens the others in place', async (t) => {
  const { app, page, errors } = await fixture(t, { compatibility: true });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(app.url);
  const toolbar = editorToolbar(page);
  await toolbar.waitFor();
  const more = toolbar.getByRole('button', { name: 'More items', exact: true });
  const shown = () =>
    toolbar.evaluate((element) => {
      const buttons = [...element.children].filter((button) => button.getClientRects().length);
      const inside = buttons.every(
        (button) => button.getBoundingClientRect().right <= element.getBoundingClientRect().right,
      );
      const last = buttons.at(-1).getAttribute('aria-label');
      return { count: buttons.length, rows: new Set(buttons.map((button) => button.offsetTop)).size, inside, last };
    });
  const names = await toolbar.getByRole('button').evaluateAll((all) => all.map((button) => button.ariaLabel));
  assert.equal(await more.count(), 0, 'a wide toolbar has every button');
  // The recorded buttons end at 830 pixels, so 839 with the padding and the border hold them all.
  const wide = (width) =>
    toolbar.evaluate((element, width) => {
      element.style.boxSizing = 'border-box';
      element.style.width = width && `${width}px`;
    }, width);
  await wide(838);
  await more.waitFor();
  await wide(839);
  await more.waitFor({ state: 'detached' });
  await wide('');
  await page.setViewportSize({ width: 400, height: 900 });
  await more.waitFor();
  const folded = await shown();
  assert.ok(folded.count > 1 && folded.count < names.length, `${folded.count} buttons`);
  assert.deepEqual([folded.rows, folded.inside, folded.last], [1, true, 'More items']);
  assert.deepEqual(
    [await more.getAttribute('title'), await more.getAttribute('aria-haspopup')],
    ['More items', 'menu'],
  );
  await more.click();
  assert.equal(await more.count(), 0);
  const open = await shown();
  assert.deepEqual([open.count, open.rows > 1, open.inside], [names.length, true, true]);
  assert.deepEqual(errors, []);
});

for (const styleSources of ["'self'", "'unsafe-inline'"]) {
  test(`the compatibility editor keeps responsive layout and visible focus under style-src ${styleSources}`, async (t) => {
    const stylePolicy = `script-src 'self' 'nonce'; style-src ${styleSources}`;
    const { app, page, errors } = await fixture(t, { compatibility: true, stylePolicy });
    const response = await page.goto(app.url);
    const servedPolicy = response.headers()['content-security-policy'];
    assert.match(servedPolicy, /script-src 'self'.*'nonce-[^']+'/);
    assert.equal(servedPolicy.split(';').at(-1).trim(), `style-src ${styleSources}`);
    const control = page.locator('[data-sim-richtext-editor][data-mounted=ready]');
    await control.evaluate((element) => {
      element.style.width = '76px';
    });
    await unfold(page);
    const toolbar = editorToolbar(page);
    const toolbarLayout = await toolbar.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        display: style.display,
        wraps: style.flexWrap,
        width: element.clientWidth,
        content: element.scrollWidth,
      };
    });
    assert.deepEqual(toolbarLayout, { display: 'flex', wraps: 'wrap', width: 74, content: 74 });
    const body = editorBody(page);
    assert.equal((await body.boundingBox()).width, 76);
    const button = toolbar.getByRole('button').last();
    await button.focus();
    assert.equal(await button.evaluate((element) => getComputedStyle(element).outlineWidth), '2px');
    await page.keyboard.press('Tab');
    assert.equal(await body.evaluate((element) => element === document.activeElement), true);
    assert.equal(await body.evaluate((element) => getComputedStyle(element).outlineWidth), '2px');
    const text = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    await page.keyboard.insertText(text);
    assert.equal(JSON.parse(await page.locator('#narrative').inputValue()), authoredRichText(`<p>${text}</p>`));
    assert.deepEqual(
      await body.evaluate((element) => ({
        wrap: getComputedStyle(element).overflowWrap,
        fits: element.scrollWidth === element.clientWidth,
      })),
      { wrap: 'anywhere', fits: true },
    );
    assert.deepEqual(errors, []);
  });
}

// @test-kind security: the compatibility editor never lets executable markup, handlers, javascript URLs or a page script reach or replace its private sanitizer
test('compatibility markup retains formatting while excluding executable elements, handlers and URLs', async (t) => {
  const { app, page } = await fixture(t, { compatibility: true, mode: 100000001 });
  const unsafe =
    '<p title="quoted" style="color: red">Formatted <strong>HTML</strong></p>' +
    '<table><tbody><tr><td>Cell</td></tr></tbody></table><pre>  Code &amp; text</pre>' +
    '<img src="/invented-missing.png" onerror="parent.richTextExecuted=true">' +
    '<a href="javascript:parent.richTextExecuted=true">Unsafe link</a>' +
    '<script>parent.richTextExecuted=true</script><iframe srcdoc="<script>parent.richTextExecuted=true</script>"></iframe>';
  app.store.state.tables.example[0].narrative = unsafe;
  await page.goto(app.url + '/?id=11111111-1111-4111-8111-111111111111', { waitUntil: 'domcontentloaded' });
  await page.locator('[data-sim-richtext-editor][data-mounted=ready]').waitFor();
  for (const replace of [false, true]) {
    const result = await page.evaluate(
      ({ replace, unsafe }) => {
        const editor = window.CKEDITOR.instances.narrative_editor;
        if (replace) editor.setData(unsafe);
        editor.updateElement();
        const body = editor.editable();
        return {
          executed: window.richTextExecuted === true,
          unsafe: body.querySelectorAll('script,iframe,[onerror],[href^="javascript:"]').length,
          title: body.querySelector('p').title,
          color: body.querySelector('p').style.color,
          strong: body.querySelector('strong').textContent,
          cell: body.querySelector('td').textContent,
          pre: body.querySelector('pre').textContent,
          stored: JSON.parse(document.getElementById('narrative').value),
        };
      },
      { replace, unsafe },
    );
    assert.equal(result.executed, false);
    assert.equal(result.unsafe, 0);
    assert.equal(result.title, 'quoted');
    assert.equal(result.color, 'red');
    assert.equal(result.strong, 'HTML');
    assert.equal(result.cell, 'Cell');
    assert.equal(result.pre, '  Code & text');
    assert.doesNotMatch(result.stored, /<script|<iframe|onerror|javascript:/i);
  }
});

test('read-only compatibility forms prevent typing and formatting and retain the stored HTML', async (t) => {
  const { app, page, errors } = await fixture(t, { compatibility: true, mode: 100000002 });
  const html = '<p>Stored text</p>';
  app.store.state.tables.example[0].narrative = html;
  await page.goto(app.url + '/?id=11111111-1111-4111-8111-111111111111', { waitUntil: 'domcontentloaded' });
  await page.locator('[data-sim-richtext-editor][data-mounted=ready]').waitFor();
  const body = editorBody(page);
  assert.equal(await body.getAttribute('contenteditable'), 'false');
  assert.equal(await editorToolbar(page).locator('button:enabled').count(), 0);
  await body.click();
  await page.keyboard.type('Forbidden edit');
  assert.equal(await body.innerHTML(), html);
  assert.equal(await page.locator('#narrative').inputValue(), JSON.stringify(html));
  assert.equal(await page.locator('#UpdateButton').count(), 0);
  assert.equal(app.store.snapshot().tables.example[0].narrative, html);
  assert.deepEqual(errors, []);
});

test('a captured editor that rewrites the text it loads does not change a value that nobody edited', async (t) => {
  const { app, page, errors } = await fixture(t, { mode: 100000001 });
  app.store.state.tables.example[0].narrative = 'plain text';
  await page.route('**/webresources/msdyn_/RichTextEditorControl/**', (route) =>
    route.fulfill({
      contentType: route.request().url().endsWith('.json') ? 'application/json' : 'application/javascript',
      body: route.request().url().endsWith('.json')
        ? '{}'
        : `window.CKEDITOR={instances:{},replace(id){let value='<p>'+document.getElementById(id).value+'</p>';const events={};const editor={on(name,fn){events[name]=fn;},fire(name){events[name]?.();},getData(){return value;},setData(next){value=next;this.fire('change');}};this.instances[id]=editor;queueMicrotask(()=>editor.fire('instanceReady'));return editor;}};`,
    }),
  );
  await page.goto(app.url + '/?id=11111111-1111-4111-8111-111111111111');
  await page.locator('[data-sim-richtext-editor][data-mounted=ready]').waitFor();
  const input = page.locator('#narrative');
  assert.equal(await input.inputValue(), JSON.stringify('plain text'));
  const set = (html) => page.evaluate((text) => window.CKEDITOR.instances.narrative_editor.setData(text), html);
  await set('<p>plain text</p>');
  assert.equal(await input.inputValue(), JSON.stringify('plain text'));
  await set('<p>new</p>');
  assert.equal(await input.inputValue(), JSON.stringify('<p>new</p>'));
  await set('<p>plain text</p>');
  assert.equal(await input.inputValue(), JSON.stringify('<p>plain text</p>'));
  assert.deepEqual(errors, []);
});

test('native adapter change feedback does not create an attribute-mutation loop for unchanged HTML', async (t) => {
  const { app, page, errors } = await fixture(t);
  await page.route('**/webresources/msdyn_/RichTextEditorControl/**', (route) =>
    route.fulfill({
      contentType: route.request().url().endsWith('.json') ? 'application/json' : 'application/javascript',
      body: route.request().url().endsWith('.json')
        ? '{}'
        : `window.CKEDITOR={instances:{},replace(id){let value=document.getElementById(id).value;const events={};const editor={on(name,fn){events[name]=fn;},fire(name){events[name]?.();},getData(){return value;},setData(next){value=next;this.fire('change');}};this.instances[id]=editor;queueMicrotask(()=>editor.fire('instanceReady'));return editor;}};`,
    }),
  );
  await page.goto(app.url);
  await page.locator('[data-sim-richtext-editor][data-mounted=ready]').waitFor();
  const result = await page.evaluate(async () => {
    const input = document.getElementById('narrative'),
      editor = window.CKEDITOR.instances.narrative_editor;
    let mutations = 0,
      changes = 0;
    input.addEventListener('change', () => changes++);
    const observer = new MutationObserver(() => {
      if (++mutations < 4) editor.fire('change');
    });
    observer.observe(input, { attributes: true, attributeFilter: ['value'] });
    editor.setData('<p title="quoted">Content &amp; more</p>');
    await new Promise(requestAnimationFrame);
    observer.disconnect();
    return { mutations, changes, value: JSON.parse(input.value) };
  });
  assert.deepEqual(result, { mutations: 1, changes: 1, value: '<p title="quoted">Content &amp; more</p>' });
  assert.deepEqual(errors, []);
});

test('authored jQuery consumers read the compatibility source textarea and bound JSON control across edit, postback and reopen cycles', async (t) => {
  // A native-shaped authored consumer: the source textarea that the editor replaced holds the HTML, the bound control,
  // which is the field's last id-prefixed one, the JSON string, and jQuery parses the HTML ($(html) is a fragment).
  const script = `$(function(){if(!$("#narrative").length)return;window.richReads=[];const read=(event)=>{const html=$('#narrative_editor').val();window.richReads.push({event,html,bound:$('[id^=narrative]').last().val()?JSON.parse($('#narrative').val()):'',text:html?$(html).text():'',nested:$('<div>').html(html).find('p p').length});};read('ready');$('#narrative').on('change',()=>read('change'));});`;
  const { app, page, errors } = await fixture(t, { compatibility: true, mode: 100000001, script });
  const url = app.url + '/?id=11111111-1111-4111-8111-111111111111';
  const reopen = async () => {
    await openPortalPage(page, url, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-sim-richtext-editor][data-mounted=ready]').waitFor();
  };
  let previous = '';
  for (const [html, lines, text] of [
    ['Plain "quoted" text', '<p>Plain "quoted" text</p>', 'Plain "quoted" text'],
    [
      '<p title="quoted">Formatted <strong>"HTML"</strong> &amp; more</p>',
      '<p title="quoted">Formatted <strong>"HTML"</strong> &amp; more</p>',
      'Formatted "HTML" & more',
    ],
    ['', '', ''],
    ['Second "plain" text', '<p>Second "plain" text</p>', 'Second "plain" text'],
    ['<p>Second <em>"formatted"</em></p>', '<p>Second <em>"formatted"</em></p>', 'Second "formatted"'],
    ['', '', ''],
  ]) {
    const expected = authoredRichText(lines);
    await reopen();
    const opened = await page.evaluate(() => window.richReads);
    assert.equal(opened.length, 1, 'loading is not a user change');
    assert.equal(opened[0].html, previous);
    assert.equal(opened[0].bound, previous);
    assert.equal(opened[0].nested, 0);
    await editorBody(page).evaluate((body, html) => {
      body.innerHTML = html;
      body.dispatchEvent(new Event('input', { bubbles: true }));
    }, html);
    // The change handler sees the textarea and the bound control already updated.
    assert.deepEqual(await page.evaluate(() => window.richReads.slice(1)), [
      { event: 'change', html: expected, bound: expected, text, nested: 0 },
    ]);
    assert.equal((await postBack(page, '#UpdateButton')).status(), 200);
    assert.equal(app.store.snapshot().tables.example[0].narrative ?? '', expected); // an emptied column stores '' or null
    previous = expected;
  }
  await reopen();
  assert.equal(await page.locator('#narrative_editor').inputValue(), '');
  assert.deepEqual(errors, []);
});

test('class selection wrappers answer jQuery class names that are not CSS identifiers, including for a page-loaded jQuery', async (t) => {
  const { app, page, errors } = await fixture(t, { compatibility: true });
  await page.goto(app.url, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-sim-richtext-editor][data-mounted=ready]').waitFor();
  const query = () =>
    page.evaluate(() => {
      document.body.insertAdjacentHTML('beforeend', '<span class="1invented"></span>');
      const result = {
        numeric: window.jQuery.find('.1invented').length,
        chained: window.jQuery('.1invented').length,
        html: window.jQuery('<p title="quoted">"HTML"</p>').text(),
      };
      for (const node of document.querySelectorAll('[class="1invented"]')) node.remove();
      return result;
    });
  const expected = { numeric: 1, chained: 1, html: '"HTML"' };
  assert.deepEqual(await query(), expected);
  // An authored jQuery assigned after the form adapter receives its selection wrapper.
  await page.addScriptTag({ path: createRequire(import.meta.url).resolve('jquery/dist/jquery.min.js') });
  assert.equal(await page.evaluate(() => window.jQuery.find.__ppNativeClassSelection), true);
  assert.deepEqual(await query(), expected);
  assert.deepEqual(errors, []);
});

// @test-kind security: the compatibility editor never lets executable markup, handlers, javascript URLs or a page script reach or replace its private sanitizer
test('the compatibility sanitizer is private beside an AMD loader', async (t) => {
  const { app, page, errors } = await fixture(t, { compatibility: true, mode: 100000001 });
  // A RequireJS-style loader: anonymous modules are only recorded, as outside its own loading.
  await page.addInitScript(() => {
    window.anonymousModules = [];
    window.define = function (name, dependencies) {
      if (typeof name !== 'string') window.anonymousModules.push(String(dependencies ?? name).slice(0, 4000));
    };
    window.define.amd = {};
  });
  await page.goto(app.url + '/?id=11111111-1111-4111-8111-111111111111', { waitUntil: 'domcontentloaded' });
  await page.locator('[data-sim-richtext-editor][data-mounted=ready]').waitFor();
  const result = await page.evaluate(() => {
    const editor = window.CKEDITOR.instances.narrative_editor;
    editor.setData('<p>Kept</p><img src="/invented-missing.png" onerror="parent.richTextExecuted=true">');
    return {
      global: typeof window.DOMPurify,
      registered: window.anonymousModules.some((module) => module.includes('removeAllHooks')),
      stored: JSON.parse(document.getElementById('narrative').value),
    };
  });
  assert.deepEqual(result, {
    global: 'undefined',
    registered: false,
    stored: '<p>Kept</p><p><img src="/invented-missing.png"></p>',
  });
  assert.deepEqual(errors, []);
});

// @test-kind security: the compatibility editor never lets executable markup, handlers, javascript URLs or a page script reach or replace its private sanitizer
test('the compatibility sanitizer leaves an authored DOMPurify untouched and ignores later DOMPurify reassignment', async (t) => {
  const { app, page, errors } = await fixture(t, { compatibility: true, mode: 100000001 });
  await page.addInitScript(() => {
    const hook = () => {};
    window.authoredPurifier = { authored: true, hooks: { uponSanitizeElement: [hook] }, sanitize: () => 'AUTHORED' };
    window.DOMPurify = window.authoredPurifier;
  });
  await page.goto(app.url + '/?id=11111111-1111-4111-8111-111111111111', { waitUntil: 'domcontentloaded' });
  await page.locator('[data-sim-richtext-editor][data-mounted=ready]').waitFor();
  const unsafe =
    '<p>Kept</p><img src="/invented-missing.png" onerror="parent.richTextExecuted=true"><script>parent.richTextExecuted=true</script>';
  const result = await page.evaluate((unsafe) => {
    const editor = window.CKEDITOR.instances.narrative_editor;
    const authored =
      window.DOMPurify === window.authoredPurifier && window.DOMPurify.hooks.uponSanitizeElement.length === 1;
    editor.setData(unsafe);
    const first = JSON.parse(document.getElementById('narrative').value);
    // A later page script replaces the global with a pass-through sanitizer.
    window.DOMPurify = { sanitize: (html) => html };
    editor.setData(unsafe + '<a href="javascript:parent.richTextExecuted=true">Link</a>');
    return {
      authored,
      first,
      second: JSON.parse(document.getElementById('narrative').value),
      body: editor.editable().querySelectorAll('script,[onerror],[href^="javascript:"]').length,
      executed: window.richTextExecuted === true,
    };
  }, unsafe);
  assert.deepEqual(result, {
    authored: true,
    first: '<p>Kept</p><p><img src="/invented-missing.png"></p>',
    second: '<p>Kept</p><p><img src="/invented-missing.png"><a>Link</a></p>',
    body: 0,
    executed: false,
  });
  assert.deepEqual(errors, []);
});

test('a compatibility editor failure after mounting reports its message in the control alert', async (t) => {
  const { app, page, errors } = await fixture(t, { compatibility: true });
  const failures = [];
  page.on('console', (message) => message.type() === 'error' && failures.push(message.text()));
  // An authored editor registry that throws once the editor is in place.
  await page.addInitScript(() =>
    Object.defineProperty(window, 'CKEDITOR', {
      configurable: true,
      get() {
        throw new Error('Invented editor registry failure');
      },
    }),
  );
  await page.goto(app.url, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-sim-richtext-editor][data-mounted=failed]').waitFor({ state: 'attached' });
  const alert = page.locator('[data-sim-richtext-editor] [data-sim-richtext-error]');
  assert.equal(await alert.count(), 1);
  assert.equal(await alert.isHidden(), false);
  assert.equal(await alert.textContent(), 'Invented editor registry failure');
  assert.ok(failures.some((text) => text.includes('Invented editor registry failure')));
  assert.deepEqual(errors, []);
});
