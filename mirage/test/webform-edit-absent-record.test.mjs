// @test-kind observation: hosted captures of advanced form Edit steps with a Query String source named by their own parameter (not `id`). (1) A Bootstrap 5 site, signed in, 2026-12-05, two runs each: a START step loaded directly answers 302 to the same page with msg=source-invalid and stepid appended, then shows only "The record you are looking for couldn't be found." (no form boxes, no step buttons, no step script, no "Does Not Exist") for ?id=<no row>, ?id=<existing row>, ?<own parameter>=<missing row> and no query, and renders the editable form with Next for ?<own parameter>=<existing row>; a step REACHED BY NEXT (the request carries stepid and sessionid) whose own parameter is absent renders its form editable with Previous and Next and EntityID bound to the page's id, which names no row of its table. (2) One earlier capture of a Bootstrap 3 site showed the empty editable form bound to the page's id without recording whether its step was loaded directly or reached by Next.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderComponent } from '../lib/platform.mjs';
import { createWebFormSessions } from '../lib/form-service.mjs';
import { surveySchemas } from './support/form-fixtures.mjs';

const ABSENT = '0f0f0f0f-0000-4000-8000-000000000001',
  PRESENT = '0f0f0f0f-0000-4000-8000-000000000002';
const NOT_FOUND = 'The record you are looking for couldn&#39;t be found.';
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
const render = async (params, { sessions = createWebFormSessions(), schemas = surveySchemas(step) } = {}) => {
  const diagnostics = [];
  const query = new URLSearchParams(params).toString();
  const html = await renderComponent(
    'webform',
    'Survey Wizard',
    { request: { url: `http://localhost/survey/${query ? '?' + query : ''}`, params }, __diagnostics: diagnostics },
    {
      portal,
      store,
      schemas,
      renderLiquid: async (s) => s,
      webFormSessions: sessions,
      webFormOwner: () => 'visitor:a',
    },
  );
  return {
    html,
    redirect: diagnostics.find((entry) => entry.code === 'ADVANCEDFORM_SOURCE_INVALID')?.redirect ?? null,
  };
};
// The second step as Next reaches it: the session saved the first step and the request names the step and session.
const reachedByNext = async (params) => {
  const sessions = createWebFormSessions();
  const session = sessions.create('survey', 'visitor:a');
  session.history.push({ stepId: 'one', recordId: PRESENT, entity: 'answer' });
  session.current = 'two';
  return render({ ...params, stepid: 'two', sessionid: session.id }, { sessions });
};
const hiddenValue = (html, name) => new RegExp(`id="[^"]*_${name}"[^>]*value="([^"]*)"`).exec(html)?.[1] ?? null;

test('a step reached by Next whose own parameter is absent renders empty, bound to the page id', async () => {
  const { html, redirect } = await reachedByNext({ id: ABSENT });
  assert.equal(redirect, null);
  assert.doesNotMatch(html, /Does Not Exist/);
  assert.match(html, /<input[^>]*id="note"/);
  assert.doesNotMatch(html, /<input[^>]*id="note"[^>]*readonly/, 'the empty form is editable, as for an existing row');
  assert.match(html, /id="PreviousButton"/);
  assert.match(html, /id="NextButton"/, "the step's actions render");
  assert.doesNotMatch(html, /Saved note/);
  assert.equal(hiddenValue(html, 'EntityName'), 'answer');
  assert.equal(hiddenValue(html, 'EntityID'), ABSENT);
  assert.match(html, /window\.stepScript=1;/);
});

// @test-kind unproven: not captured: a step reached by Next whose own parameter is absent and whose page id names a row of its own table
test('a step reached by Next keeps the record of the page id', async () => {
  const existing = await reachedByNext({ id: PRESENT });
  assert.match(existing.html, /Saved note/);
  assert.doesNotMatch(existing.html, /<input[^>]*id="note"[^>]*readonly/);
  assert.match(existing.html, /id="NextButton"/);
  assert.equal(hiddenValue(existing.html, 'EntityID'), PRESENT);
});

// @test-kind observation: recorded 2027-01-02 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site, two runs each, on a step whose parameter is `id`
test('a step reached by Next whose own parameter names no row is an empty form control', async () => {
  const { html, redirect } = await reachedByNext({ fid: ABSENT });
  assert.equal(redirect, null);
  assert.equal(html, '<!--pp-native-form--><div id="WebFormControl_survey"></div>');
});

for (const [name, params] of [
  ['the page id names no row', { id: ABSENT }],
  ['the page id names an existing row', { id: PRESENT }],
  ['its own parameter names a missing row', { fid: ABSENT }],
  ['the request has no query', {}],
])
  test(`a directly loaded start step redirects to source-invalid and shows the record-not-found message: ${name}`, async () => {
    const first = await render(params);
    const query = new URLSearchParams({ ...params, msg: 'source-invalid', stepid: 'one' }).toString();
    assert.equal(first.redirect, `/survey/?${query}`);
    assert.doesNotMatch(first.html, /<input[^>]*id="note"/);
    const second = await render({ ...params, msg: 'source-invalid', stepid: 'one' });
    assert.equal(second.redirect, null);
    assert.match(second.html, new RegExp(`<span id="MessageLabel">${NOT_FOUND}</span>`));
    assert.doesNotMatch(second.html, /Does Not Exist/);
    assert.doesNotMatch(second.html, /<input[^>]*id="note"/);
    assert.doesNotMatch(second.html, /id="NextButton"/);
    assert.doesNotMatch(second.html, /Saved note/);
    assert.doesNotMatch(second.html, /window\.stepScript=1;/);
  });

test('a directly loaded start step whose own parameter names an existing row renders its values', async () => {
  const { html, redirect } = await render({ fid: PRESENT });
  assert.equal(redirect, null);
  assert.match(html, /Saved note/);
  assert.doesNotMatch(html, /<input[^>]*id="note"[^>]*readonly/);
  assert.match(html, /id="NextButton"/);
  assert.equal(hiddenValue(html, 'EntityID'), PRESENT);
  assert.match(html, /window\.stepScript=1;/);
});

// @test-kind unproven: a basic form with an unknown id was not part of these captures; its earlier not-found text is kept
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
