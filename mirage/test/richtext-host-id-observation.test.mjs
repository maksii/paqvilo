// @test-kind observation: a hosted rich text editor element is PcfControl_ and the 32 hex digits of its FormXml control
// uniqueid (a captured Edit page: the host id equals the uniqueid of the column's <control>, identical across reloads);
// restated on an invented table
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderComponent } from '../lib/platform.mjs';

const EDITOR = 'MscrmControls.RichTextEditor.RichTextEditorControl';
const CODE_COMPONENT = 756150001;

async function render(richText) {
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
            adx_controlstyle: CODE_COMPONENT,
          },
        ],
        webFiles: [],
      },
      store: { resolveMapping: () => ({ idColumn: 'x_rowid' }) },
      schemas: {
        story: {
          entity: 'x_row',
          fields: [
            { name: 'x_story', label: 'Story', dataverseType: 'memo', format: 'RichText', maxLength: 4000, richText },
          ],
        },
      },
    },
  );
  return String(html.html ?? html);
}

test('the rich text editor host is named by the hex digits of its FormXml control uniqueid', async () => {
  const html = await render({ name: EDITOR, controlId: '1A2B3C4D-5E6F-7081-92A3-B4C5D6E7F809' });
  assert.match(
    html,
    /<div id="PcfControl_1a2b3c4d5e6f708192a3b4c5d6e7f809" data-sim-richtext-editor data-field="x_story"/,
  );
  assert.doesNotMatch(html, /PcfControl_x_story/);
  // The column keeps its own ids: the hidden value input and the editor textarea.
  assert.match(html, /<input type="hidden" id="x_story" /);
  assert.match(html, /<textarea id="x_story_editor"/);
});

test('a rich text binding without a GUID uniqueid names the host by the column', async () => {
  for (const controlId of [undefined, 'rich-control']) {
    const html = await render({ name: EDITOR, ...(controlId ? { controlId } : {}) });
    assert.match(html, /<div id="PcfControl_x_story" data-sim-richtext-editor/);
  }
});
