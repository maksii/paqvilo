// @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs: a subgrid of a basic edit form (Bootstrap 5, one-to-many relationship) with a real-time workflow in WorkflowId, a signed-in contact with all rights in Global scope. The link and its request are those of a list, and the workflow runs (204). Every other state here is not recorded and keeps the stricter answer
import assert from 'node:assert/strict';
import test from 'node:test';
import { signInHeaders } from '../testing/session.mjs';
import {
  ALL_GLOBAL,
  ALPHA,
  ALPHA_ONLY,
  BETA,
  CONTACT,
  FIRM,
  GLOBAL_READ,
  SITE,
  WORKFLOW,
  firmFormSite,
  label,
  postWorkflow,
  runAction,
} from './support/workflow-link-site.mjs';

const TEXTS = {
  ShowModal: 1,
  Confirmation: label('Approve <b>now</b>?'),
  WorkflowDialogTitle: label('Own title'),
  WorkflowDialogPrimaryButtonText: label('Start'),
  WorkflowDialogCloseButtonText: label('Not now'),
};
async function subgridOf(app) {
  const headers = signInHeaders(app, CONTACT, { roles: ['Member'] });
  const html = await (await fetch(`${app.url}/?id=${FIRM}`, { headers })).text();
  const layouts = /data-view-layouts="([^"]+)"/.exec(html)?.[1];
  assert.ok(layouts, 'the page shows the subgrid');
  const [{ Configuration }] = JSON.parse(Buffer.from(layouts, 'base64').toString('utf8'));
  return { links: Configuration.ItemActionLinks, dialog: html.includes('modal-run-workflow') };
}

test('a subgrid describes its workflow action without null values, and the workflow runs', async (t) => {
  const { app, status } = await firmFormSite(t, { actions: [runAction()] });
  const { links } = await subgridOf(app);
  const url = `/_services/execute-workflow/${SITE}`;
  assert.equal(links.length, 1);
  assert.deepEqual([links[0].Label, links[0].CustomizeModal], ['Approve', false]);
  assert.deepEqual(links[0].Modal, {});
  assert.deepEqual(links[0].Workflow, { Id: WORKFLOW, LogicalName: 'workflow', KeyAttributes: [] });
  assert.equal(links[0].URL.PathWithQueryString, url);
  assert.ok(!Object.values(links[0]).includes(null));
  assert.deepEqual(await postWorkflow(app), [204, '']);
  assert.deepEqual([status(ALPHA), status(BETA)], [11, 1]);
});

test('ShowModal 1 with a question and all texts runs too, and an action without WorkflowId draws nothing', async (t) => {
  const asked = await firmFormSite(t, { actions: [runAction(TEXTS)] });
  const { links, dialog } = await subgridOf(asked.app);
  assert.deepEqual([links[0].ShowModal, links[0].CustomizeModal, dialog], [1, true, true]);
  assert.deepEqual(await postWorkflow(asked.app), [204, '']);
  const unnamed = await firmFormSite(t, {
    actions: [runAction({ WorkflowId: undefined, Workflow: { Id: WORKFLOW } })],
  });
  assert.deepEqual(await subgridOf(unnamed.app), { links: [], dialog: false });
  assert.equal((await postWorkflow(unnamed.app))[0], 501);
  assert.equal(unnamed.status(ALPHA), 1);
});

test('no other subgrid draws the link or runs the workflow', async (t) => {
  for (const options of [
    { actions: [runAction({ FilterCriteria: ALPHA_ONLY })] },
    { actions: [runAction()], dialog: { Title: label('Grid title') } },
    { actions: [runAction()], v5: false },
  ]) {
    const { app, status } = await firmFormSite(t, options);
    assert.deepEqual((await subgridOf(app)).links, []);
    assert.equal((await postWorkflow(app))[0], 501);
    assert.equal(status(ALPHA), 1);
  }
});

test('the row needs Write and a parent that the visitor can read', async (t) => {
  const actions = [runAction()];
  const [widgets, firms] = ALL_GLOBAL;
  for (const rules of [[GLOBAL_READ, firms], [widgets]]) {
    const { app, status } = await firmFormSite(t, { actions, rules });
    assert.equal((await postWorkflow(app))[0], 403);
    assert.equal(status(ALPHA), 1);
  }
  const { app, status } = await firmFormSite(t, { actions });
  await app.store.updateRecordAsync('contoso_widget', ALPHA, { firm: null }, { admin: true });
  assert.equal((await postWorkflow(app))[0], 403);
  assert.equal(status(ALPHA), 1);
});
