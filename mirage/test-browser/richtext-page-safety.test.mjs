// @test-kind security: the local rich text editor stands in the page of the form, so stored, pasted, set and script-written markup must not run there, act on the form or cover it
import test from 'node:test';
import assert from 'node:assert/strict';
import { CONTACT, basicForm, formMetadata, rowId, ticketSite } from '../test/support/ticket-forms-site.mjs';
import { signInContext } from '../testing/session.mjs';
import { sharedBrowser } from './shared-browser.mjs';

const browser = sharedBrowser({ headless: true });
const RECORD = rowId('d', 1);
const HOSTILE = [
  '<p id="UpdateButton" data-toggle="modal" onclick="window.ran=1">Text</p>',
  '<script>window.ran=2</script>',
  '<img src="/missing.png" onerror="window.ran=3">',
  '<img src="/missing.png" data-sim-held-onerror="window.ran=4">',
  '<a href="javascript:window.ran=5">link</a>',
  '<iframe srcdoc="<script>parent.ran=6</script>"></iframe>',
  '<svg onload="window.ran=7"><script>window.ran=8</script></svg>',
  '<object data="data:text/html,x"></object><embed src="data:text/html,x">',
  '<style>#UpdateButton{display:none}</style>',
  '<form action="/elsewhere"><input name="x_title" value="replaced"><button>Send</button></form>',
  '<div style="position:fixed;inset:0;z-index:99999">cover</div>',
].join('');

async function editor(t, stored) {
  const site = await ticketSite(t, {
    liquid: '{% entityform name: "edit" %}',
    files: {
      'edit.basicform.yml': basicForm('edit', 'edit'),
      'rich.basicformmetadata.yml': formMetadata('rich', 'edit', 'x_body', 'adx_controlstyle: 756150001'),
    },
    schemas: {
      edit: {
        entity: 'x_ticket',
        mode: 100000001,
        fields: [
          { name: 'x_title', type: 'text', label: 'Title' },
          {
            name: 'x_body',
            type: 'textarea',
            dataverseType: 'memo',
            format: 'RichText',
            label: 'Body',
            richText: { name: 'MscrmControls.RichTextEditor.RichTextEditorControl' },
          },
        ],
      },
    },
    mutate: (initial) => {
      initial.mappings.x_ticket.fields.x_body = { dataverseType: 'memo', maxLength: 4000 };
      initial.tables.x_ticket = [{ x_ticketid: RECORD, x_title: 'Title', x_body: stored }];
    },
    options: { richTextCompatibility: true },
  });
  const page = await browser.page(t);
  await signInContext(page.context(), site.app, CONTACT, { roles: ['Member'] });
  await page.goto(`${site.app.url}/?id=${RECORD}`);
  await page.locator('[data-sim-richtext-editor][data-mounted=ready]').waitFor();
  return { page, body: page.locator('.ck-editor__editable'), stored: () => site.rows('x_ticket')[0].x_body };
}

/** What the markup in the text box could do to the page, after its images have loaded or failed. */
async function assertInert(page) {
  await page.waitForFunction(() =>
    [...document.querySelectorAll('.ck-editor__editable img')].every((image) => image.complete),
  );
  assert.deepEqual(
    await page.evaluate(() => {
      const text = document.querySelector('.ck-editor__editable');
      const box = text.getBoundingClientRect();
      const save = document.getElementById('UpdateButton');
      const { x, y, width, height } = save.getBoundingClientRect();
      return {
        ran: window.ran,
        active: text.querySelectorAll('script,style,iframe,object,embed,svg,form,input,button').length,
        handlers: [...text.querySelectorAll('*')].flatMap((element) =>
          element.getAttributeNames().filter((name) => /^on|^(?:id|name|data-toggle)$|held-on/.test(name)),
        ),
        links: text.querySelectorAll('a[href^="javascript"]').length,
        saveIsTheButton: !text.contains(save),
        saveReceivesTheClick: document.elementFromPoint(x + width / 2, y + height / 2) === save,
        outside: document.elementFromPoint(box.right + 1, box.top + 1)?.closest('.ck-editor__editable') ?? null,
        titles: [...new FormData(save.form)].filter(([name]) => name.endsWith('x_title')).map(([, value]) => value),
      };
    }),
    {
      ran: undefined,
      active: 0,
      handlers: [],
      links: 0,
      saveIsTheButton: true,
      saveReceivesTheClick: true,
      outside: null,
      titles: ['Title'],
    },
  );
}

test('stored markup does not run in the page of the form, replace its elements or cover them', async (t) => {
  const { page, body, stored } = await editor(t, HOSTILE);
  await assertInert(page);
  // A change writes the ids and data attributes back that were only held in the page, and nothing executable.
  await body.evaluate((element) => {
    element.focus();
    getSelection().collapse(element.querySelector('p'), 1);
  });
  await page.keyboard.type(' more');
  await assertInert(page);
  const posted = page.waitForResponse((response) => response.request().method() === 'POST');
  await page.locator('#UpdateButton').click();
  await posted;
  assert.match(stored(), /id="UpdateButton"[^>]*>Text more</);
  assert.match(stored(), /data-toggle="modal"/);
  assert.doesNotMatch(stored(), /ran=|sim-held|<(?:script|style|iframe|svg|form|input|button)/);
});

for (const [name, enter] of [
  [
    'pasted',
    (body, html) =>
      body.evaluate((element, html) => {
        element.focus();
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/html', html);
        element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
      }, html),
  ],
  [
    'set through the editor API',
    (body, html) => body.evaluate((_, html) => window.CKEDITOR.instances.x_body_editor.setData(html), html),
  ],
  [
    'written into the text box by a script',
    (body, html) => body.evaluate((element, html) => (element.innerHTML = html), html),
  ],
])
  test(`markup ${name} does not run in the page of the form, replace its elements or cover them`, async (t) => {
    const { page, body } = await editor(t, '<p>Stored</p>');
    await enter(body, HOSTILE);
    await body.getByText('cover').waitFor();
    await assertInert(page);
  });
