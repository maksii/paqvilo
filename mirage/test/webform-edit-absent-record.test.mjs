// @test-kind observation: one hosted capture (signed in): an advanced form Edit step whose Query String parameter is absent from the URL renders its form empty, editable and with its step actions, with EntityName/EntityID bound to the page's id when no row has that id, without the record-not-found message
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderComponent } from '../lib/platform.mjs';
import { createWebFormSessions } from '../lib/form-service.mjs';
import { surveySchemas } from './support/form-fixtures.mjs';

const ABSENT = '0f0f0f0f-0000-4000-8000-000000000001',
  PRESENT = '0f0f0f0f-0000-4000-8000-000000000002';
const portal = {
  website: { id: 'site' },
  forms: [],
  lists: [],
  pages: [],
  settings: {},
  websiteLanguages: [{ lcid: 1033, isDefault: true }],
  advancedForms: [{ id: 'survey', name: 'Survey Wizard', metadata: {} }],
  records: [],
};
const step = (stepId, extra) => ({
  stepId,
  entity: 'answer',
  mode: 100000001,
  title: 'Details',
  js: 'window.stepScript=1;',
  formName: 'Answer Compact',
  // Query String source named by its own parameter (not `id`).
  metadata: { adx_entitysourcetype: 100000001, adx_primarykeyquerystringparametername: 'fid' },
  fields: [{ name: 'note', label: 'Note', dataverseType: 'nvarchar', maxLength: 50 }],
  layout: [{ name: 'tab', columns: [{ sections: [{ name: 's', rows: [[{ name: 'note' }]] }] }] }],
  ...extra,
});
// One answer row exists (PRESENT); ABSENT is the id of a row of another table. Update is granted through a row scope
// (only an existing answer row can meet it), as a Contact- or Parent-scoped permission does.
const store = {
  resolveMapping: () => ({ entitySet: 'answers', idColumn: 'answerid' }),
  allowed: (_entity, operation, row) => operation !== 'update' || Boolean(row?.answerid),
  get: async (_entity, id) => (id === PRESENT ? { answerid: PRESENT, note: 'Saved note' } : null),
  query: async () => ({ value: [] }),
};
const render = (params, schemas = surveySchemas(step)) =>
  renderComponent(
    'webform',
    'Survey Wizard',
    { request: { url: 'http://localhost/survey/', params } },
    {
      portal,
      store,
      schemas,
      renderLiquid: async (s) => s,
      webFormSessions: createWebFormSessions(),
      webFormOwner: () => 'visitor:a',
    },
  );
const hiddenValue = (html, name) => new RegExp(`id="[^"]*_${name}"[^>]*value="([^"]*)"`).exec(html)?.[1] ?? null;

test('an Edit step bound to the page id because its own parameter is absent renders empty with that EntityID', async () => {
  const html = await render({ id: ABSENT });
  assert.doesNotMatch(html, /Does Not Exist/);
  assert.match(html, /<input[^>]*id="note"/);
  assert.doesNotMatch(html, /<input[^>]*id="note"[^>]*readonly/, 'the empty form is editable, as for an existing row');
  assert.match(html, /id="NextButton"/, "the step's actions render");
  assert.doesNotMatch(html, /Saved note/);
  assert.equal(hiddenValue(html, 'EntityName'), 'answer');
  assert.equal(hiddenValue(html, 'EntityID'), ABSENT);
  assert.match(html, /window\.stepScript=1;/);
});

test('an Edit step whose record exists still renders its values', async () => {
  const html = await render({ id: PRESENT });
  assert.match(html, /Saved note/);
  assert.doesNotMatch(html, /<input[^>]*id="note"[^>]*readonly/);
  assert.match(html, /id="NextButton"/);
  assert.equal(hiddenValue(html, 'EntityID'), PRESENT);
});

test('an Edit step whose own parameter names a missing record keeps the not-found message', async () => {
  const html = await render({ fid: ABSENT });
  assert.match(html, new RegExp(`Entity &#39;answer&#39; With Id = ${ABSENT} Does Not Exist`));
  assert.doesNotMatch(html, /<input[^>]*id="note"/);
});

test('a basic form Edit with an unknown id keeps its not-found message', async () => {
  const html = await renderComponent(
    'entityform',
    'Answer Edit',
    { request: { url: 'http://localhost/answer/', params: { id: ABSENT } } },
    {
      portal: { ...portal, forms: [{ id: 'answer-edit', name: 'Answer Edit' }] },
      store,
      schemas: { 'answer-edit': { ...step('x'), metadata: {} }, 'Answer Edit': { ...step('x'), metadata: {} } },
      renderLiquid: async (s) => s,
    },
  );
  assert.match(html, /Does Not Exist/);
});
