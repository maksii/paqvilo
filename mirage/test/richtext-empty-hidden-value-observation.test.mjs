// @test-kind observation: hosted capture (2026-12-04, a basic form whose two empty rich text columns the platform hosts with MscrmControls.RichTextEditor.RichTextEditorControl through /_pcfwebresource): each column's hidden input renders without a value attribute and still has an empty value after the control loads; restated on an invented table and reproduced only with observed.richTextEmptyValue absent
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderComponent } from '../lib/platform.mjs';

const FIELDS = [
  {
    name: 'x_story',
    label: 'Story',
    dataverseType: 'memo',
    format: 'RichText',
    maxLength: 4000,
    richText: { name: 'MscrmControls.RichTextEditor.RichTextEditorControl' },
  },
];

async function render(observed) {
  const html = await renderComponent(
    'entityform',
    'Story',
    {},
    {
      portal: {
        forms: [{ id: 'story', name: 'Story', mode: 100000000 }],
        records: [
          {
            kind: 'basicformmetadata',
            adx_entityform: 'story',
            adx_type: 100000000,
            adx_attributelogicalname: 'x_story',
            adx_controlstyle: 756150001,
          },
        ],
        webFiles: [],
      },
      store: {
        resolveMapping: () => ({ idColumn: 'x_rowid' }),
      },
      schemas: { story: { entity: 'x_row', fields: FIELDS } },
      diagnostic: () => {},
      ...(observed ? { observed } : {}),
    },
  );
  return String(html.html ?? html);
}

const hidden = (html) => {
  const start = html.indexOf('<input type="hidden" id="x_story"');
  return start < 0 ? undefined : html.slice(start, html.indexOf('>', start) + 1);
};

// @test-kind contract: json-string keeps the JSON string of the empty HTML
test('observed json-string: an empty rich text column renders its hidden value as an empty JSON string', async () => {
  const markup = hidden(await render({ richTextEmptyValue: 'json-string', evidence: 'Invented observation' }));
  assert.match(markup, / value="&quot;&quot;"/);
  assert.doesNotMatch(markup, /data-sim-richtext-empty/);
});

test('by default and with observed absent an empty rich text column renders its hidden value input without a value attribute', async () => {
  for (const observed of [undefined, { richTextEmptyValue: 'absent', evidence: 'Invented observation' }]) {
    const markup = hidden(await render(observed));
    assert.ok(markup, 'the hidden value input renders');
    assert.doesNotMatch(markup, /\bvalue=/);
  }
});
