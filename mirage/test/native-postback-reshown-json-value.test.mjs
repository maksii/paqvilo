// @test-kind observation: hosted capture (2026-12-05, a modal basic form, Edit, success message without hiding the form, a memo column hosted with the rich text code component): after "Saved successfully." the re-shown hidden input holds the saved text once JSON-encoded; restated on an invented table. Code component text fields share the hidden JSON transport (lib/pcf-field-host.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderComponent } from '../lib/platform.mjs';
import { nativeFormPostbackDescriptor } from '../lib/native-postback.mjs';
import { nativeFormSubmissionContext } from '../lib/form-service.mjs';
import { resolveNativeFormSubmission, nativePostbackResponse } from '../lib/native-form-submission.mjs';

const component = (name) => ({
  name: 'tst_Synthetic.Probe',
  sourceFile: 'row-form.xml',
  boundAttributes: [name],
  parameters: { value: { kind: 'binding', column: name, type: 'SingleLine.Text' } },
});
const FIELDS = [
  {
    name: 'x_story',
    label: 'Story',
    dataverseType: 'memo',
    format: 'RichText',
    maxLength: 4000,
    richText: { name: 'MscrmControls.RichTextEditor.RichTextEditorControl' },
  },
  { name: 'x_title', label: 'Title', dataverseType: 'nvarchar', type: 'text', codeComponent: component('x_title') },
];
const tab = (names) => ({ columns: [{ sections: [{ rows: names.map((name) => [{ name }]) }] }] });

async function render(nativePostbackState) {
  const rendered = await renderComponent(
    'entityform',
    'Story',
    { request: { params: { id: 'row-1' } } },
    {
      portal: {
        forms: [{ id: 'story', name: 'Story', mode: 100000001, metadata: {} }],
        records: FIELDS.map((field) => ({
          kind: 'basicformmetadata',
          adx_entityform: 'story',
          adx_type: 100000000,
          adx_attributelogicalname: field.name,
          adx_controlstyle: 756150001,
        })),
        webFiles: [],
      },
      store: {
        resolveMapping: () => ({ idColumn: 'x_rowid' }),
        state: { tables: { x_row: [{ x_rowid: 'row-1', x_story: '<p>b</p>', x_title: 'After' }] } },
        get: (_entity, id) => (id === 'row-1' ? { x_rowid: 'row-1', x_story: '<p>b</p>', x_title: 'After' } : null),
      },
      schemas: {
        story: { entity: 'x_row', fields: FIELDS, layout: [tab(FIELDS.map((field) => field.name))] },
      },
      codeComponent: async (spec) => {
        spec.onNativeBinding?.({ properties: ['value'] }, {});
        return '<script src="/__sim-static/pcf-host.js"></script><div></div>';
      },
      nativePostbackState,
      diagnostic: () => {},
    },
  );
  return String(rendered?.html ?? rendered);
}

const hiddenValue = (html, id) => {
  const markup = html.match(new RegExp(`<input type="hidden"[^>]*id="${id}"[^>]*>`))?.[0];
  assert.ok(markup, `${id} hidden input renders`);
  return markup
    .match(/\bvalue="([^"]*)"/)?.[1]
    ?.replaceAll('&quot;', '"')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');
};

const posted = { x_story: '"<p>b</p>"', x_title: '"After"' };

// The state the server renders the form again with: the posted controls decoded against the rendered form, then the
// postback answer (lib/native-form-submission.mjs), as server.mjs chains them.
function postbackState({ result, error }) {
  const rendered = {
    descriptor: nativeFormPostbackDescriptor({
      kind: 'entityform',
      formId: 'story',
      fields: [
        { name: 'x_story', control: 'richtext' },
        { name: 'x_title', control: 'pcf' },
      ],
      actions: [{ button: 'UpdateButton', action: 'submit' }],
    }),
    context: nativeFormSubmissionContext({
      kind: 'entityform',
      formId: 'story',
      entity: 'x_row',
      mode: 100000001,
      recordId: 'row-1',
    }),
  };
  const entries = [
    ['__EVENTTARGET', rendered.descriptor.actions[0].target],
    ...rendered.descriptor.fields.map((field) => [field.wireName, posted[field.name]]),
  ];
  const submission = resolveNativeFormSubmission(entries, [rendered], 'http://localhost/story/?id=row-1');
  return nativePostbackResponse({ result, error, context: submission.context, values: submission.body.values }).state;
}

test('a form shown again after its save re-shows each hidden JSON value encoded once', async () => {
  const state = postbackState({
    result: { recordId: 'row-1', outcome: { type: 'message', message: 'Saved successfully.', hideForm: false } },
  });
  const html = await render(state);
  assert.match(html, /Saved successfully\./);
  assert.equal(hiddenValue(html, 'x_story'), '"<p>b</p>"');
  assert.equal(hiddenValue(html, 'x_title'), '"After"');
});

// @test-kind unproven: the hosted re-show after a refused save was not captured; Mirage re-shows the posted hidden text
test('a failed validation postback re-shows the posted hidden JSON values encoded once', async () => {
  const error = Object.assign(new Error('Title is a required field.'), {
    status: 400,
    code: 'FormValidation',
    details: { validationErrors: [{ field: 'x_title', code: 'FormFieldRequired', message: 'Title is required.' }] },
  });
  const html = await render(postbackState({ error }));
  assert.equal(hiddenValue(html, 'x_story'), '"<p>b</p>"');
  assert.equal(hiddenValue(html, 'x_title'), '"After"');
});
