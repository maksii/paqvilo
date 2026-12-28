// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs that agree: with the page's validators taken out, a basic and a multistep form refuse a required rich text column that is empty or holds blanks only and save <p></p>; an image column marked as required by form metadata has the class required, no validator and is saved without an image; the rich text editor's JSON string is stored as the HTML it holds, and "" as null
import test from 'node:test';
import assert from 'node:assert/strict';
import { basicForm, formMetadata, rowId, ticketSite } from './support/ticket-forms-site.mjs';
import { wrappedRichText } from './support/rich-text-value.mjs';

const RECORD = rowId('d', 1);
const EDITOR = { name: 'MscrmControls.RichTextEditor.RichTextEditorControl' };
const TEXT = { name: 'x_needtext', type: 'text', dataverseType: 'nvarchar', label: 'Need text' };
const RICH = { name: 'x_needrich', type: 'textarea', dataverseType: 'memo', format: 'RichText', label: 'Need rich' };
const IMAGE = { name: 'x_photo', type: 'image', dataverseType: 'image', label: 'Photo' };
const required = (field) => ({ ...field, required: true });

/** The entries of the summary the page shows. */
const refusals = (html) =>
  [
    ...(/<div[^>]*class="validation-summary[^"]*"[^>]*>[\s\S]*?<\/ul>/.exec(html)?.[0] ?? '').matchAll(
      /<li>[\s\S]*?<\/li>/g,
    ),
  ].map(([item]) =>
    [...item.matchAll(/>([^<]+)/g)]
      .map(([, text]) => text)
      .join('')
      .trim(),
  );

/** A basic Insert form, a basic Edit form or a one-step multistep form; `metadata` maps a column to its form metadata. */
async function site(t, form, fields, { metadata = {}, row = {} } = {}) {
  const schema = { entity: 'x_ticket', fields };
  const multistep = form === 'steps';
  const built = await ticketSite(t, {
    liquid: `{% ${multistep ? 'webform' : 'entityform'} name: "${form}" %}`,
    files: {
      ...(multistep
        ? { 'steps.advancedform.yml': 'adx_webformid: steps\nadx_name: steps\nadx_startnewsessiononload: true' }
        : { [`${form}.basicform.yml`]: basicForm(form, form) }),
      ...Object.fromEntries(
        Object.entries(metadata).map(([column, extra]) => [
          `${column}.basicformmetadata.yml`,
          formMetadata(`${column}-metadata`, form, column, extra),
        ]),
      ),
    },
    schemas: {
      [form]: multistep
        ? { initialStepId: 'only', steps: [{ stepId: 'only', mode: 100000000, ...schema }] }
        : { ...schema, mode: form === 'edit' ? 100000001 : 100000000 },
    },
    mutate: (initial) => {
      Object.assign(initial.mappings.x_ticket.fields, {
        x_needtext: { dataverseType: 'nvarchar', maxLength: 100 },
        x_needrich: { dataverseType: 'memo', maxLength: 4000 },
      });
      initial.tables.x_ticket = form === 'edit' ? [{ x_ticketid: RECORD, ...row }] : [];
    },
  });
  const route = form === 'edit' ? `/?id=${RECORD}` : '/';
  const button = { insert: 'InsertButton', edit: 'UpdateButton', steps: 'NextButton' }[form];
  return {
    page: () => built.page(route),
    post: async (values) => {
      const answer = await built.submit(form, button, values, { route, kind: multistep ? 'webform' : 'entityform' });
      return { status: answer.status, refusals: refusals(answer.html) };
    },
    rows: () => built.rows('x_ticket').map((saved) => [saved.x_needtext ?? null, saved.x_needrich ?? null]),
    photos: () => built.rows('x_ticket').map((saved) => saved.x_photo ?? null),
  };
}

const LINE = { text: 'Need text is a required field.', rich: 'Need rich is a required field.' };

for (const form of ['insert', 'steps'])
  test(`${form}: a required rich text column in its plain box is refused empty or blank and saved with an empty paragraph`, async (t) => {
    const { page, post, rows } = await site(t, form, [required(TEXT), required(RICH)]);
    const html = await page();
    assert.match(html, /RequiredFieldValidatorx_needtext/);
    assert.match(html, /RequiredFieldValidatorx_needrich/);
    for (const [values, expected] of [
      [{ x_needtext: '', x_needrich: 'Filled' }, [LINE.text]],
      [{ x_needtext: 'Filled', x_needrich: '' }, [LINE.rich]],
      [{ x_needtext: '', x_needrich: '' }, [LINE.text, LINE.rich]],
      [{ x_needtext: 'Filled', x_needrich: '   ' }, [LINE.rich]],
    ])
      assert.deepEqual(await post(values), { status: 200, refusals: expected }, JSON.stringify(values));
    assert.deepEqual(rows(), []);
    assert.deepEqual((await post({ x_needtext: 'Filled', x_needrich: '<p></p>' })).refusals, []);
    assert.deepEqual(rows(), [['Filled', '<p></p>']]);
  });

const FORCED = 'adx_fieldisrequired: true';
const CODE_COMPONENT = 'adx_controlstyle: 756150001';

test('a required column with the rich text editor is refused as the untouched editor posts it', async (t) => {
  const { page, post, rows } = await site(t, 'insert', [required({ ...RICH, richText: EDITOR })], {
    metadata: { x_needrich: CODE_COMPONENT },
  });
  assert.match(await page(), /RequiredFieldValidatorx_needrich/);
  assert.deepEqual(await post({ x_needrich: '' }), { status: 200, refusals: [LINE.rich] });
  assert.deepEqual(rows(), []);
});

for (const [title, form, photo] of [
  ['insert', 'insert', null],
  ['edit of a row without an image', 'edit', null],
  ['edit of a row with an image, none chosen', 'edit', rowId('f', 1)],
])
  test(`${title}: form metadata makes rich text required, and an image column only by its label`, async (t) => {
    const { page, post, rows, photos } = await site(t, form, [TEXT, RICH, IMAGE], {
      metadata: { x_needrich: FORCED, x_photo: FORCED },
      row: { x_needtext: 'Kept', x_needrich: '<p>Kept</p>', x_photo: photo },
    });
    const html = await page();
    assert.match(html, /RequiredFieldValidatorx_needrich/);
    assert.doesNotMatch(html, /RequiredFieldValidatorx_photo/);
    assert.match(html, /<div class="(?:table-)?info required"><label[^>]*id="x_photo_label"/);
    assert.deepEqual(await post({ x_needtext: 'Typed', x_needrich: '' }), { status: 200, refusals: [LINE.rich] });
    assert.deepEqual(rows(), form === 'edit' ? [['Kept', '<p>Kept</p>']] : []);
    assert.deepEqual((await post({ x_needtext: 'Typed', x_needrich: '<p>Typed</p>' })).refusals, []);
    assert.deepEqual(rows(), [['Typed', '<p>Typed</p>']]);
    assert.deepEqual(photos(), [photo]);
  });

const ITEM = (digit) => `data-list-item-id="e${digit.repeat(32)}"`;

test('the HTML the editor posts as one JSON string is stored exactly; an empty post and "" store null', async (t) => {
  const editor = { metadata: { x_needrich: CODE_COMPONENT } };
  const inserted = await site(t, 'insert', [{ ...RICH, richText: EDITOR }], editor);
  const written = [
    wrappedRichText('<p style="margin: 0;">Hello</p>'),
    wrappedRichText(
      `<p style="margin: 0;">Plain <strong>bold</strong> end &amp; &lt;i&gt;</p><ul style="list-style-position: inside;"><li ${ITEM('a')}>one</li><li ${ITEM('b')}>two</li></ul><p style="margin: 0;">See <a href="https://example.com/a?b=1&amp;c=2">https://example.com/a?b=1&amp;c=2</a></p>`,
    ),
  ];
  for (const posted of [...written.map((html) => JSON.stringify(html)), '', '""'])
    assert.deepEqual((await inserted.post({ x_needrich: posted })).refusals, []);
  assert.deepEqual(
    inserted.rows().map(([, rich]) => rich),
    [...written, null, null],
  );
  for (const [stored, posted, saved] of [
    ['<p>Before <b>bold</b></p>', '"<p>Before <b>bold</b></p>"', '<p>Before <b>bold</b></p>'],
    ['<p>Before</p>', '""', null],
    [null, '', null],
  ]) {
    const edited = await site(t, 'edit', [{ ...RICH, richText: EDITOR }], { ...editor, row: { x_needrich: stored } });
    const hidden = /<input type="hidden" id="x_needrich"[^>]*>/.exec(await edited.page())[0];
    if (stored)
      assert.ok(
        hidden.includes(
          ` value="${JSON.stringify(stored).replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')}"`,
        ),
        hidden,
      );
    else assert.doesNotMatch(hidden, /\svalue=/);
    assert.deepEqual((await edited.post({ x_needrich: posted })).refusals, []);
    assert.deepEqual(edited.rows(), [[null, saved]]);
  }
});
