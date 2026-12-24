// @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs: a basic edit form (Bootstrap 5) with Submit and one real-time workflow in WorkflowId, a signed-in contact with all rights in Global scope. The button posts the request of a list's link, and the workflow runs (204). Every other state here is not recorded and keeps the stricter answer
import assert from 'node:assert/strict';
import test from 'node:test';
import { signInHeaders } from '../testing/session.mjs';
import {
  ALL_GLOBAL,
  ALPHA,
  ALPHA_ONLY,
  BETA,
  CONTACT,
  GLOBAL_READ,
  OTHER_CONTACT,
  SITE,
  WORKFLOW,
  formAction,
  label,
  postWorkflow,
  widgetFormSite,
} from './support/workflow-link-site.mjs';

const TEXTS = {
  ShowModal: 1,
  Confirmation: label('Approve <b>now</b>?'),
  WorkflowDialogTitle: label('Own title'),
  WorkflowDialogPrimaryButtonText: label('Start'),
  WorkflowDialogCloseButtonText: label('Not now'),
};
const ANY_ID = '00000000-0000-0000-0000-000000000000';
async function formOf(app, row = ALPHA) {
  const headers = signInHeaders(app, CONTACT, { roles: ['Member'] });
  const html = await (await fetch(`${app.url}/?id=${row}`, { headers })).text();
  assert.match(html, /id="UpdateButton"/);
  return {
    html,
    recorded: (html.match(/<button class="workflow-link[^>]*>[^<]*<\/button>/g) ?? []).map((button) =>
      button.replace(/(data-filtercriteriaid=")[0-9a-f-]{36}"/, `$1${ANY_ID}"`),
    ),
    local: html.includes('data-pp-form-action="workflow"'),
    dialogs: html.split('modal-run-workflow').length - 1,
  };
}
const url = `/_services/execute-workflow/${SITE}`;
const button = (texts = '') =>
  `<button class="workflow-link btn btn-default btn" data-filtercriteriaid="${ANY_ID}"${texts} data-url="${url}" data-workflowid="${WORKFLOW}" href="${url}" type="button">Approve</button>`;

test('the button names the workflow and the service, and the workflow runs', async (t) => {
  const { app, status } = await widgetFormSite(t, { actions: [formAction({ ButtonCssClass: 'btn btn-default' })] });
  const { recorded, local, dialogs } = await formOf(app);
  assert.deepEqual([recorded, local, dialogs], [[button()], false, 0]);
  assert.deepEqual(await postWorkflow(app), [204, '']);
  assert.deepEqual([status(ALPHA), status(BETA)], [11, 1]);
});

test('ShowModal 1 with a question and all texts leaves the own title and button texts empty', async (t) => {
  const { app } = await widgetFormSite(t, { actions: [formAction(TEXTS)] });
  const { recorded, local, dialogs, html } = await formOf(app);
  const texts =
    ' data-modal-cancel-action="" data-modal-confirmation="Approve &lt;b&gt;now&lt;/b&gt;?" data-modal-primary-action="" data-modal-title=""';
  assert.deepEqual([recorded, local, dialogs], [[button(texts)], false, 1]);
  assert.match(html, /<div class="modal-body"><p>Are you sure you want to run this workflow\?<\/p><\/div>/);
  assert.doesNotMatch(html, /Own title|Not now/);
  assert.deepEqual(await postWorkflow(app), [204, '']);
});

test('an action without WorkflowId has no button', async (t) => {
  const { app, status } = await widgetFormSite(t, {
    actions: [formAction({ WorkflowId: undefined, Workflow: { Id: WORKFLOW } })],
  });
  const { recorded, local } = await formOf(app);
  assert.deepEqual([recorded, local], [[], false]);
  assert.equal((await postWorkflow(app))[0], 501);
  assert.equal(status(ALPHA), 1);
});

// @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs: the workflow button of a basic edit form under a FilterCriteria, a signed-in contact with Read and Write in Global scope. The criterion decides only whether the button shows; the service runs the workflow for a row that it does not find
test('a criterion decides only whether the button shows', async (t) => {
  const actions = [formAction({ ButtonCssClass: 'btn btn-default', FilterCriteria: ALPHA_ONLY })];
  const { app, status } = await widgetFormSite(t, { actions });
  assert.deepEqual((await formOf(app)).recorded, [button()]);
  const other = await formOf(app, BETA);
  assert.deepEqual([other.recorded, other.local], [[], false]);
  assert.deepEqual(
    [await postWorkflow(app), await postWorkflow(app, { row: BETA })],
    [
      [204, ''],
      [204, ''],
    ],
  );
  assert.deepEqual([status(ALPHA), status(BETA)], [11, 11]);
});

// @test-kind security+unproven: the request under a criterion was recorded for a contact with Read and Write in Global scope only
test('without Write in Global scope the service checks the criterion', async (t) => {
  const actions = [formAction({ FilterCriteria: ALPHA_ONLY })];
  const own = { ...ALL_GLOBAL[0], scope: 'contact', field: 'owner' };
  const { app, status } = await widgetFormSite(t, { actions, rules: [GLOBAL_READ, own] });
  assert.deepEqual(await postWorkflow(app), [204, '']);
  assert.equal((await postWorkflow(app, { row: BETA, contact: OTHER_CONTACT }))[0], 403);
  assert.deepEqual([status(ALPHA), status(BETA)], [11, 1]);
});

test('every other action keeps the button of Mirage, and the service does not run it', async (t) => {
  const { ShowModal, ...withoutShowModal } = TEXTS;
  for (const options of [
    { actions: [formAction({ ...TEXTS, FilterCriteria: ALPHA_ONLY })] },
    { actions: [formAction({ ShowModal, Confirmation: TEXTS.Confirmation })] },
    { actions: [formAction({ ShowModal, WorkflowDialogTitle: TEXTS.WorkflowDialogTitle })] },
    { actions: [formAction(withoutShowModal)] },
    { actions: [formAction()], dialog: { Title: label('Form title') } },
    { actions: [formAction()], v5: false },
  ]) {
    const { app, status } = await widgetFormSite(t, options);
    const { recorded, local } = await formOf(app);
    assert.deepEqual([recorded, local], [[], true], JSON.stringify(options));
    assert.equal((await postWorkflow(app))[0], 501);
    assert.equal(status(ALPHA), 1);
  }
});

test('the request needs Write on the row, and the form must be an edit form', async (t) => {
  const actions = [formAction()];
  const reader = await widgetFormSite(t, { actions, rules: [GLOBAL_READ] });
  assert.equal((await postWorkflow(reader.app))[0], 403);
  const own = { ...ALL_GLOBAL[0], scope: 'contact', field: 'owner' };
  const owner = await widgetFormSite(t, { actions, rules: [GLOBAL_READ, own] });
  assert.equal((await postWorkflow(owner.app, { row: BETA }))[0], 403);
  const readOnly = await widgetFormSite(t, { actions, mode: 100000002 });
  assert.equal((await postWorkflow(readOnly.app))[0], 501);
  for (const { status } of [reader, owner, readOnly]) assert.deepEqual([status(ALPHA), status(BETA)], [1, 1]);
});
