// @test-kind contract: X-ray reads Mirage's local rich text editor through the hosted frame chain (<column>_ControlView > iframe.fullPageContentEditorFrame > iframe.cke_wysiwyg_frame), so its chrome and editable body are the host column, as on the hosted control; invented loopback fixture running Mirage's own editor runtime
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../mirage/lib/browser-launch.mjs';
import { xrayUi } from '../lense/xray-ui.mjs';
import { mountRichTextEditors } from '../mirage/lib/richtext-client.mjs';

let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

const forms = [{ id: 'basic-a', name: 'Basic form', entity: 'x_first', formXml: { id: 'layout-a', name: 'Layout' } }];
const columns = ['x_title', 'x_notes'].map((name) => ({ entity: 'x_first', name }));
const sourceRefs = columns.map(({ entity, name }) => ({
  id: entity + ':' + name,
  key: entity + ':' + name,
  componentKey: 'column:' + entity + ':' + name,
  kind: 'column',
  ref: 'invented/' + entity + '.xml',
  sourceRevision: 'feedback-1',
  contentRevision: 'invented-current-bytes',
  relationship: 'definition',
}));
// The markup platform.mjs renders for a rich text column with the compatibility editor.
const PAGE =
  '<!doctype html><html><body><div id="EntityFormControl_basica"><table class="section"><tbody><tr><td class="cell">' +
  '<div class="control" data-logical-name="x_notes"><input type="hidden" id="x_notes" value="&quot;&lt;p&gt;Saved&lt;/p&gt;&quot;">' +
  '<div id="PcfControl_1a2b3c4d5e6f708192a3b4c5d6e7f809" data-sim-richtext-editor data-field="x_notes">' +
  '<textarea id="x_notes_editor">&lt;p id="paragraph"&gt;Saved&lt;/p&gt;</textarea><p role="alert" data-sim-richtext-error hidden></p></div></div>' +
  '</td></tr></tbody></table></div></body></html>';

test("the local editor's chrome, nested frame and editable body are its host column, and X-ray reads both frames at once", async (t) => {
  const context = await browser.newContext();
  ownedFixture(t).add(() => context.close());
  await context.route('http://127.0.0.1:11943/**', (route) => route.fulfill({ contentType: 'text/html', body: PAGE }));
  const page = await context.newPage();
  await page.goto('http://127.0.0.1:11943/');
  // Mirage's editor runtime with a pass-through sanitizer (the fixture's text is inert) and no styles.
  await page.evaluate(
    `(${mountRichTextEditors.toString()})({ x_notes: { compatibility: true, entity: 'x_first' } }, { sanitize: (html) => html }, '')`,
  );
  await page.locator('[data-sim-richtext-editor][data-mounted=ready]').waitFor();
  const data = { origin: 'http://127.0.0.1:11943', token: 'invented-feedback', sourceRevision: 'feedback-1' };
  await page.evaluate(xrayUi, data);
  await page.evaluate(
    ({ data, report }) => {
      const api = document.getElementById('paqvilo-xray').__px;
      api.update(data, report);
      api.toggle(true);
    },
    { data, report: { componentIndex: { forms }, columns, sourceRefs } },
  );
  const inspect = (locator) =>
    locator.evaluate(
      (node) => node.ownerDocument.defaultView.top.document.getElementById('paqvilo-xray').__px.identify(node).evidence,
    );
  const chrome = page.frameLocator('iframe.fullPageContentEditorFrame');
  const editing = chrome.frameLocator('iframe.cke_wysiwyg_frame');
  for (const locator of [
    chrome.getByRole('button', { name: 'Bold' }),
    chrome.locator('iframe.cke_wysiwyg_frame'),
    editing.locator('body'),
    editing.locator('#paragraph'),
  ]) {
    const evidence = await inspect(locator);
    assert.equal(evidence.owner.status, 'exact');
    assert.equal(evidence.owner.component.key, 'column:x_first:x_notes');
  }
});
