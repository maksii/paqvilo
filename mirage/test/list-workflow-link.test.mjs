// @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs: a classic Bootstrap 5 list with a real-time workflow in WorkflowId, a signed-in contact with Read alone in Global scope. The link names the workflow and the row and no list, and the workflow runs (204). Every other state here is not recorded and keeps the stricter answer
import assert from 'node:assert/strict';
import test from 'node:test';
import { signInHeaders } from '../testing/session.mjs';
import {
  ALPHA,
  ALPHA_ONLY,
  BETA,
  CONTACT,
  GLOBAL_READ,
  OTHER_CONTACT,
  SITE,
  UNLISTED,
  WORKFLOW,
  label,
  postWorkflow,
  runAction,
  workflowLinkSite,
} from './support/workflow-link-site.mjs';

const RUN = [204, ''];
const BROKEN = 'cccccccc-0000-4000-8000-000000000077';
const run = postWorkflow;
/** Sends the request and asserts its refusal and that no row has changed. */
async function assertRefused({ app, status }, expected, request) {
  const [answered, text] = await run(app, request);
  assert.equal(answered, expected, text);
  assert.deepEqual([status(ALPHA), status(BETA)], [1, 1]);
}
const layoutOf = async (app) => {
  const headers = signInHeaders(app, CONTACT, { roles: ['Member'] });
  const html = await (await fetch(app.url, { headers })).text();
  return JSON.parse(Buffer.from(/data-view-layouts="([^"]+)"/.exec(html)[1], 'base64').toString('utf8'))[0];
};
const workflowLinks = (layout) => layout.Configuration.ItemActionLinks.filter((link) => link.Type === 7);

test('a list describes its workflow action, and Read in Global scope runs it, again too', async (t) => {
  const { app, status } = await workflowLinkSite(t);
  const [link, ...others] = workflowLinks(await layoutOf(app));
  assert.equal(others.length, 0);
  const { Label, Tooltip, Enabled, ShowModal, CustomizeModal, Confirmation, Workflow } = link;
  assert.deepEqual(
    { Label, Tooltip, Enabled, ShowModal, CustomizeModal, Confirmation, Workflow },
    {
      Label: 'Approve',
      Tooltip: 'Approve',
      Enabled: true,
      ShowModal: 0,
      CustomizeModal: false,
      Confirmation: '',
      Workflow: { Id: WORKFLOW, LogicalName: 'workflow', Name: null, KeyAttributes: [], RowVersion: null },
    },
  );
  assert.deepEqual(await run(app), RUN);
  assert.deepEqual(await run(app), RUN);
  assert.deepEqual([status(ALPHA), status(BETA)], [21, 1]);
});

const TEXTS = {
  Confirmation: label('Approve "alpha" & more?'),
  WorkflowDialogTitle: label('Own title'),
  WorkflowDialogPrimaryButtonText: label('Start'),
  WorkflowDialogCloseButtonText: label('Not now'),
};
const DIALOG_TEXTS = ['WorkflowDialogTitle', 'WorkflowDialogPrimaryButtonText', 'WorkflowDialogCloseButtonText'];
const GRID_DIALOG = {
  Type: 'WorkflowModal',
  Title: label('Grid <i>title</i>'),
  PrimaryButtonText: label('Go'),
  Size: 1,
  CssClass: 'own-dialog',
};
const EMPTY_DIALOG = { Type: 'WorkflowModal', Title: label(''), PrimaryButtonText: label(''), Size: 0, CssClass: '' };
const MODAL = [
  'Size',
  'CssClass',
  'Title',
  'TitleCssClass',
  'PrimaryButtonText',
  'DismissButtonSrText',
  'CloseButtonText',
  'PrimaryButtonCssClass',
  'CloseButtonCssClass',
].map((name) => [name, null]);
const SHOWN = { Title: 'Grid <i>title</i>', PrimaryButtonText: 'Go', Size: 1, CssClass: 'own-dialog' };
const FILLED = MODAL.map(([name]) => [name, SHOWN[name] ?? null]);
// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs, for a signed-in contact with all rights in Global scope: ShowModal is 0 when the setting is missing, CustomizeModal is true with a Confirmation and all dialog texts and with ShowModal 1 and one dialog text alone, false with a Confirmation alone, and own texts are nowhere else in the link
test('the link says how its dialog is configured', async (t) => {
  const Confirmation = 'Approve "alpha" & more?';
  const cases = [
    [{}, null, [0, false, '']],
    [{ ShowModal: 0 }, null, [0, false, '']],
    [{ ShowModal: 1 }, null, [1, false, '']],
    [{ ShowModal: 1 }, EMPTY_DIALOG, [1, false, '']],
    [{ Confirmation: TEXTS.Confirmation }, null, [0, false, Confirmation]],
    [{ ShowModal: 1, Confirmation: TEXTS.Confirmation }, null, [1, false, Confirmation]],
    [TEXTS, null, [0, true, Confirmation]],
    [{ ShowModal: 1, ...TEXTS }, null, [1, true, Confirmation]],
    [{}, GRID_DIALOG, [0, false, '']],
    [{ ShowModal: 1 }, GRID_DIALOG, [1, false, '']],
    ...DIALOG_TEXTS.map((name) => [{ ShowModal: 1, [name]: TEXTS[name] }, null, [1, true, '']]),
  ];
  for (const [extra, dialog, expected] of cases) {
    const { app } = await workflowLinkSite(t, { actions: [runAction(extra)], dialog });
    const [link] = workflowLinks(await layoutOf(app));
    assert.deepEqual([link.ShowModal, link.CustomizeModal, link.Confirmation], expected);
    assert.equal('LocalDialog' in link, false);
    assert.doesNotMatch(JSON.stringify(link), /Own title|Start|Not now/);
    assert.deepEqual(Object.entries(link.Modal), dialog === GRID_DIALOG ? FILLED : MODAL);
  }
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: with ShowModal 1 on a list with a WorkflowDialog, Modal holds the title and button texts of the action and every other value of the list's dialog; recorded for a Confirmation and all dialog texts, and for a title alone, whose missing button texts are those of the list's dialog
test('own texts replace those of the dialog of the list in Modal', async (t) => {
  const dialog = {
    ...GRID_DIALOG,
    TitleCssClass: 'own-title',
    DismissButtonSrText: label('Leave'),
    CloseButtonText: label('Back'),
    PrimaryButtonCssClass: 'own-run',
    CloseButtonCssClass: 'own-close',
  };
  const { WorkflowDialogTitle } = TEXTS;
  const actions = [runAction({ ShowModal: 1, ...TEXTS }), runAction({ ShowModal: 1, WorkflowDialogTitle })];
  const { app } = await workflowLinkSite(t, { actions, dialog });
  const [link, titled] = workflowLinks(await layoutOf(app));
  for (const entry of [link, titled]) assert.deepEqual([entry.CustomizeModal, 'LocalDialog' in entry], [true, false]);
  assert.equal(titled.Confirmation, '');
  assert.deepEqual(titled.Modal, { ...link.Modal, PrimaryButtonText: 'Go', CloseButtonText: 'Back' });
  assert.deepEqual(Object.entries(link.Modal), [
    ['Size', 1],
    ['CssClass', 'own-dialog'],
    ['Title', 'Own title'],
    ['TitleCssClass', 'own-title'],
    ['PrimaryButtonText', 'Start'],
    ['DismissButtonSrText', 'Leave'],
    ['CloseButtonText', 'Not now'],
    ['PrimaryButtonCssClass', 'own-run'],
    ['CloseButtonCssClass', 'own-close'],
  ]);
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: the Modal of a Delete action begins with Body, which is always null; the other keys come from the DeleteDialog of the list and are null without one. Confirmation is the question of the platform, and the workflow link beside it keeps its nulls
test('the Modal of a Delete action begins with Body and holds the DeleteDialog of the list', async (t) => {
  const deleteDialog = { ...GRID_DIALOG, Type: 'DeleteModal', Body: label('Own body') };
  for (const [dialog, filled] of [
    [undefined, MODAL],
    [deleteDialog, FILLED],
  ]) {
    const actions = [{ Type: 'CrmEntityFormView-DeleteAction' }, runAction()];
    const { app } = await workflowLinkSite(t, { actions, deleteDialog: dialog });
    const { ItemActionLinks: links } = (await layoutOf(app)).Configuration;
    const link = links.find((entry) => entry.Type === 4);
    assert.deepEqual(Object.entries(link.Modal), [['Body', null], ...filled]);
    assert.deepEqual([link.ShowModal, link.Confirmation], [0, 'Are you sure you want to delete this record?']);
    assert.deepEqual(Object.entries(links.find((entry) => entry.Type === 7).Modal), MODAL);
  }
});

// @test-kind unproven: ShowModal 1 with a Confirmation alone on a list with a WorkflowDialog is not recorded; Mirage keeps the dialog
test('ShowModal 1 with a Confirmation alone keeps the dialog when the list has one', async (t) => {
  const actions = [runAction({ ShowModal: 1, Confirmation: TEXTS.Confirmation })];
  const { app } = await workflowLinkSite(t, { actions, dialog: GRID_DIALOG });
  const [link] = workflowLinks(await layoutOf(app));
  assert.deepEqual([link.CustomizeModal, link.LocalDialog], [false, true]);
});

const own = (extra) => ({ id: 'own', entity: 'contoso_widget', operations: ['read'], ...extra });
const PARENT = [
  { id: 'self', entity: 'contact', scope: 'self', operations: ['read'] },
  own({
    scope: 'parent',
    parentPermissionId: 'self',
    relationship: { entity: 'contact', from: 'owner', to: 'contactid' },
  }),
];
const SCOPES = {
  Contact: [own({ scope: 'contact', field: 'owner' })],
  Account: [own({ scope: 'account', field: 'firm' })],
  Parent: PARENT,
};
const withWrite = (rules) =>
  rules.map((rule) => (rule.id === 'own' ? { ...rule, operations: ['read', 'update'] } : rule));
for (const [scope, rules] of Object.entries(SCOPES))
  test(`${scope} scope: the workflow needs Write, and runs on no row outside the scope`, async (t) => {
    const reader = await workflowLinkSite(t, { rules });
    await assertRefused(reader, 403);
    await assertRefused(reader, 403, { row: BETA });
    const writer = await workflowLinkSite(t, { rules: withWrite(rules) });
    await assertRefused(writer, 403, { row: BETA });
    assert.deepEqual(await run(writer.app), RUN);
    assert.deepEqual([writer.status(ALPHA), writer.status(BETA)], [11, 1]);
  });

test('Self scope: the workflow needs Write on the own contact, and runs on no other', async (t) => {
  const site = async (...operations) => {
    const { app } = await workflowLinkSite(t, {
      entity: 'contact',
      rules: [{ id: 'self', entity: 'contact', scope: 'self', operations }],
    });
    const changed = t.mock.method(app.store, 'updateRecordAsync', async () => ({}));
    return { changed, press: async (row) => (await run(app, { row, entity: 'contact' }))[0] };
  };
  const reader = await site('read');
  assert.deepEqual([await reader.press(CONTACT), await reader.press(OTHER_CONTACT)], [403, 403]);
  assert.equal(reader.changed.mock.callCount(), 0);
  const writer = await site('read', 'update');
  assert.deepEqual([await writer.press(OTHER_CONTACT), writer.changed.mock.callCount()], [403, 0]);
  // The refusal above is the scope's: with Write the same request on the own contact reaches the handler.
  assert.deepEqual([await writer.press(CONTACT), writer.changed.mock.callCount()], [204, 1]);
});

test('a visitor who is not signed in, and one without Read, run nothing', async (t) => {
  await assertRefused(await workflowLinkSite(t, { rules: [{ ...GLOBAL_READ, roles: ['Anonymous Users'] }] }), 403, {
    contact: null,
  });
  const other = [{ ...GLOBAL_READ, operations: ['update'] }];
  for (const rules of [[], other]) await assertRefused(await workflowLinkSite(t, { rules }), 403);
  // The right of another role.
  const others = await workflowLinkSite(t, { rules: [{ ...GLOBAL_READ, roles: ['Editor'] }] });
  await assertRefused(others, 403, { contact: OTHER_CONTACT });
});

test('a workflow that no list offers by a link runs nothing', async (t) => {
  const site = await workflowLinkSite(t);
  await assertRefused(site, 501, { workflow: UNLISTED });
  // The action names its workflow without WorkflowId: the list draws no link.
  const unnamed = runAction({ WorkflowId: undefined, Workflow: { Id: WORKFLOW, LogicalName: 'workflow' } });
  for (const options of [{ actions: [unnamed] }, { v5: false }]) {
    const closed = await workflowLinkSite(t, options);
    assert.deepEqual(workflowLinks(await layoutOf(closed.app)), []);
    await assertRefused(closed, 501);
  }
});

const brokenList = (settings) => ({
  'Broken.list.yml': `adx_entitylistid: ${BROKEN}\nadx_name: Broken\nadx_entityname: contoso_widget\nadx_settings: '${settings}'`,
});
const linkSettings = JSON.stringify({ ItemActions: [runAction()] });
const failingView = {
  [BROKEN]: {
    entity: 'contoso_widget',
    fields: [{ name: 'name', label: 'Widget' }],
    fetchXml: ALPHA_ONLY.replace('operator="eq"', 'operator="no-such-operator"'),
  },
};
// @test-kind contract: a list of the same table that cannot be drawn, or whose view query fails, does not stop the workflow link of another list; alone, its own error is the answer
test('a broken list does not stop the workflow link of another list', async (t) => {
  for (const [label, sources, schemas, error] of [
    ['damaged settings', brokenList('{"ItemActions":['), {}, 'GRID_SETTINGS_INVALID'],
    ['a failing view query', brokenList(linkSettings), failingView, null],
  ])
    await t.test(label, async (t) => {
      const beside = await workflowLinkSite(t, { sources, schemas });
      assert.deepEqual(await run(beside.app), RUN);
      assert.equal(beside.status(ALPHA), 11);
      const alone = await workflowLinkSite(t, { actions: [], sources, schemas });
      const [answered, text] = await run(alone.app);
      assert.ok(answered >= 400 && answered !== 403, `${answered} ${text}`);
      if (error) assert.match(text, new RegExp(error));
      assert.equal(alone.status(ALPHA), 1);
    });
});

test('a background workflow of a link runs nothing', async (t) => {
  const site = await workflowLinkSite(t);
  await site.app.store.transact(() => {
    site.app.store.tableRows('workflow').find((row) => row.workflowid === WORKFLOW).mode = 0;
  });
  await assertRefused(site, 501);
});

const findings = async (app) => {
  const answer = await fetch(`${app.url}/__sim/api/diagnostics`, { headers: { 'x-sim-csrf': app.csrf } });
  const read = await answer.json();
  return Array.isArray(read) ? read : (read.diagnostics ?? []);
};
const ALL_RIGHTS = { ...GLOBAL_READ, operations: ['read', 'create', 'update', 'delete', 'append', 'appendTo'] };
test('the server does not check the criterion of a link: a row that stopped to match, or never did, runs', async (t) => {
  const { app, status } = await workflowLinkSite(t, {
    actions: [runAction({ FilterCriteria: ALPHA_ONLY })],
    rules: [ALL_RIGHTS],
  });
  await app.store.updateRecordAsync('contoso_widget', ALPHA, { name: 'renamed' }, { admin: true });
  assert.deepEqual(await run(app), RUN);
  assert.deepEqual(await run(app, { row: BETA }), RUN);
  assert.deepEqual([status(ALPHA), status(BETA)], [11, 11]);
});

test('the criterion of a link is checked unless the visitor holds all six rights in Global scope', async (t) => {
  const actions = [runAction({ FilterCriteria: ALPHA_ONLY })];
  for (const missing of ['create', 'delete', 'append', 'appendTo']) {
    const rules = [{ ...ALL_RIGHTS, operations: ALL_RIGHTS.operations.filter((right) => right !== missing) }];
    const site = await workflowLinkSite(t, { actions, rules });
    await assertRefused(site, 403, { row: BETA });
    assert.deepEqual(await run(site.app), RUN, missing);
  }
});

test('under a criterion Read alone runs nothing, and with Write in another scope the criterion is checked', async (t) => {
  const actions = [runAction({ FilterCriteria: ALPHA_ONLY })];
  const reader = await workflowLinkSite(t, { actions });
  for (const row of [ALPHA, BETA]) await assertRefused(reader, 403, { row });
  const writer = await workflowLinkSite(t, { actions, rules: withWrite(SCOPES.Contact) });
  await assertRefused(writer, 403, { row: BETA, contact: OTHER_CONTACT });
  assert.deepEqual(await run(writer.app), RUN);
  // Another action of the workflow without a criterion still runs with Read alone.
  const both = await workflowLinkSite(t, { actions: [...actions, runAction()] });
  assert.deepEqual(await run(both.app, { row: BETA }), RUN);
});

test('a criterion that is not a full fetch, or whose query fails, takes the link from every row', async (t) => {
  const failing = ALPHA_ONLY.replace('operator="eq"', 'operator="no-such-operator"');
  for (const FilterCriteria of [
    '<filter><condition attribute="name" operator="eq" value="alpha"/></filter>',
    failing,
  ]) {
    const { app } = await workflowLinkSite(t, { actions: [runAction({ FilterCriteria })] });
    const layout = await layoutOf(app);
    const answer = await fetch(`${app.url}/_services/entity-grid-data.json/${SITE}`, {
      method: 'POST',
      headers: {
        ...signInHeaders(app, CONTACT, { roles: ['Member'] }),
        'content-type': 'application/json',
        __RequestVerificationToken: app.portalToken,
      },
      body: JSON.stringify({ base64SecureConfiguration: layout.Base64SecureConfiguration, page: 1, pageSize: 10 }),
    });
    const { Records: records, DisabledItemActionLinks: disabled } = await answer.json();
    assert.equal(records.length, 2);
    const [{ FilterCriteriaId: link }] = workflowLinks(layout);
    assert.deepEqual(
      disabled.map((entry) => [entry.EntityId, entry.LinkUniqueId]).sort(),
      [ALPHA, BETA].map((row) => [row, link]),
    );
  }
});

// @test-kind contract: a list whose workflow action sets a title or button text is named once, because no dialog shows them; with a WorkflowDialog on the list the dialog shows them, and there is no finding (recorded 2026-12-24, two runs)
test('own dialog texts of a workflow action give one finding for the list', async (t) => {
  const ignored = async (actions, dialog) => {
    const { app } = await workflowLinkSite(t, { actions, dialog });
    await layoutOf(app);
    await layoutOf(app);
    return (await findings(app)).filter((entry) => entry.code === 'LIST_WORKFLOW_TEXTS_IGNORED');
  };
  const [found, ...more] = await ignored([runAction(TEXTS), runAction({ ...TEXTS, WorkflowId: UNLISTED })]);
  assert.deepEqual([found.severity, found.list, more.length], ['info', 'Widgets', 0]);
  const [titled] = await ignored([runAction({ ShowModal: 1, WorkflowDialogTitle: TEXTS.WorkflowDialogTitle })]);
  assert.deepEqual(await ignored([runAction({ ShowModal: 1, ...TEXTS })], GRID_DIALOG), []);
  assert.match(titled.message, /does not show them.*Without a Confirmation.*shows its tags: '<p>Are you sure/);
  assert.deepEqual(await ignored([runAction({ Confirmation: TEXTS.Confirmation })]), []);
});

// @test-kind contract: an action that names its workflow only in Workflow is named once, because a hosted list draws nothing for it (recorded 2026-12-24, two runs)
test('a workflow action without WorkflowId gives one finding for the list', async (t) => {
  const missing = async (action) => {
    const { app } = await workflowLinkSite(t, { actions: [action] });
    assert.equal((await layoutOf(app)).Configuration.ItemActionLinks.length, action.WorkflowId ? 1 : 0);
    await layoutOf(app);
    return (await findings(app)).filter((entry) => entry.code === 'LIST_WORKFLOW_ID_MISSING');
  };
  const Workflow = { Id: WORKFLOW, LogicalName: 'workflow' };
  const [found, ...more] = await missing(runAction({ WorkflowId: undefined, Workflow }));
  assert.deepEqual([found.severity, found.list, more.length], ['warning', 'Widgets', 0]);
  assert.deepEqual(await missing(runAction({ Workflow })), []);
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: when WorkflowId and Workflow name two workflows, the one of WorkflowId runs
test('WorkflowId wins over another workflow in Workflow', async (t) => {
  const action = runAction({ Workflow: { Id: UNLISTED, LogicalName: 'workflow' } });
  const site = await workflowLinkSite(t, { actions: [action] });
  assert.equal(workflowLinks(await layoutOf(site.app))[0].Workflow.Id, WORKFLOW);
  await assertRefused(site, 501, { workflow: UNLISTED });
  assert.deepEqual(await run(site.app), RUN);
});
