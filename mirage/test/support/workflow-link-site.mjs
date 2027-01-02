// An invented Bootstrap 5 site whose classic list offers a real-time workflow (Node and browser tests).
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { emptyState } from '../../lib/data.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../../testing/owned-fixture.mjs';
import { signInHeaders } from '../../testing/session.mjs';
import { startListWorkflowSimulator } from './list-workflow-fixture.mjs';

const id = (n) => `cccccccc-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
export const [SITE, CONTACT, OTHER_CONTACT, ALPHA, BETA, WORKFLOW, UNLISTED] = [1, 2, 3, 4, 5, 6, 7].map(id);
const LIST = id(8);
export const GLOBAL_READ = { id: 'read', entity: 'contoso_widget', scope: 'global', operations: ['read'] };
export const label = (value) => [{ LCID: 1033, Value: value }];
export const runAction = (extra = {}) => ({
  Type: 'CrmEntityFormView-WorkflowAction',
  WorkflowId: WORKFLOW,
  ButtonLabel: label('Approve'),
  ...extra,
});
/** A full fetch that finds the row `alpha` only. */
export const ALPHA_ONLY =
  '<fetch><entity name="contoso_widget"><attribute name="contoso_widgetid"/><filter><condition attribute="name" operator="eq" value="alpha"/></filter></entity></fetch>';

/**
 * The list of the rows alpha (of CONTACT) and beta (of OTHER_CONTACT). The workflow adds 10 to the status of its row.
 * `rules` are the table permissions of the role Member, `actions` the item actions of the list, `dialog` its WorkflowDialog and
 * `deleteDialog` its DeleteDialog; `dialogs` adds other dialog settings. `entity` puts the list
 * and the workflow on another table (contact). `liquid`, `sources` and `schemas` replace the page and add forms,
 * `exported` adds a Solution with the workflow.
 */
export async function workflowLinkSite(
  t,
  {
    actions = [runAction()],
    rules = [GLOBAL_READ],
    v5 = true,
    entity = 'contoso_widget',
    dialog,
    deleteDialog,
    dialogs = {},
    liquid = "{% include 'entity_list' key: 'Widgets' %}",
    sources = {},
    schemas = {},
    exported = false,
  } = {},
) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'workflow-link-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const files = {
    'website.yml': `adx_websiteid: ${SITE}\nadx_name: Widgets`,
    'sitesetting.yml': `- adx_sitesettingid: v5\n  adx_name: Site/BootstrapV5Enabled\n  adx_value: '${v5}'`,
    'webrole.yml': '- adx_webroleid: visitors\n  adx_name: Anonymous Users\n  adx_anonymoususersrole: true',
    'Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: template',
    'Main.pagetemplate.yml': 'adx_pagetemplateid: template\nadx_webtemplateid: main',
    'Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'Main.webtemplate.source.html': liquid,
    'Widgets.list.yml': [
      `adx_entitylistid: ${LIST}`,
      'adx_name: Widgets',
      `adx_entityname: ${entity}`,
      'adx_settings: |-',
      `  ${JSON.stringify({ ItemActions: actions, WorkflowDialog: dialog, DeleteDialog: deleteDialog, ...dialogs })}`,
    ].join('\n'),
    'pack.mjs': `
      const run = async ({ api, target }) => {
        await api.store.updateRecordAsync('contoso_widget', target.id, { status: target.row.status + 10 }, { admin: true });
      };
      export default {
        id: 'workflow-link', name: 'Workflow link', description: 'Invented list handlers',
        matches: () => true, presets: () => ({}), workflows: { '${WORKFLOW}': run, '${UNLISTED}': run },
      };
    `,
    ...sources,
  };
  for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(dir, name), content);
  const state = emptyState();
  const lookup = (table) => ({ dataverseType: 'lookup', targets: [table] });
  state.mappings.contoso_widget = {
    logicalName: 'contoso_widget',
    entitySet: 'contoso_widgets',
    idColumn: 'contoso_widgetid',
    nameColumn: 'name',
    userConfigured: true,
    fields: {
      name: { dataverseType: 'nvarchar' },
      status: { dataverseType: 'int' },
      owner: lookup('contact'),
      firm: lookup('account'),
    },
    relationships: {},
  };
  state.mappings.account = {
    logicalName: 'account',
    entitySet: 'accounts',
    idColumn: 'accountid',
    nameColumn: 'name',
    userConfigured: true,
    fields: { name: { dataverseType: 'nvarchar' } },
    relationships: { firm_widgets: { entity: 'contoso_widget', from: 'accountid', to: 'firm', many: true } },
  };
  state.settings.permissionMode = 'enforce';
  state.permissions = rules.map((rule) => ({ roles: ['Member'], ...rule }));
  const reference = (table, value) => ({ id: value, logical_name: table });
  state.tables.account = [21, 22].map((n) => ({ accountid: id(n), name: `Firm ${n}` }));
  state.tables.contact = [CONTACT, OTHER_CONTACT].map((contactid, index) => ({
    contactid,
    fullname: `Visitor ${index + 1}`,
    parentcustomerid: reference('account', id(21 + index)),
  }));
  state.tables.contoso_widget = [
    [ALPHA, 'alpha', CONTACT, 21],
    [BETA, 'beta', OTHER_CONTACT, 22],
  ].map(([contoso_widgetid, name, owner, firm]) => ({
    contoso_widgetid,
    name,
    status: 1,
    statecode: 0,
    owner: reference('contact', owner),
    firm: reference('account', id(firm)),
  }));
  const app = await startListWorkflowSimulator({
    dir,
    state,
    workflowIds: [WORKFLOW, UNLISTED],
    pack: path.join(dir, 'pack.mjs'),
    entity,
    schemas,
    solutionRoots: exported ? [await workflowSolution(t)] : [],
  });
  ownedFixture(t).add(() => app.close());
  const status = (row) => app.store.tableRows('contoso_widget').find((item) => item.contoso_widgetid === row).status;
  return { app, status };
}

/** A Solution that exports the workflow, which the button of a basic form asks for. */
async function workflowSolution(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'workflow-solution-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const files = {
    'Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>InventedWorkflow</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    'Workflows/Approve.xaml.data.xml': `<Workflow WorkflowId="{${WORKFLOW}}" UniqueName="Approve" Name="Approve" Type="1" Category="0" Mode="1" OnDemand="1" PrimaryEntity="contoso_widget" StateCode="1"/>`,
  };
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), content);
  }
  return root;
}

const ALL = ['read', 'create', 'update', 'delete', 'append', 'appendTo'];
/** All rights in Global scope on the rows and their firms. */
export const ALL_GLOBAL = ['contoso_widget', 'account'].map((entity) => ({
  id: `all-${entity}`,
  entity,
  scope: 'global',
  operations: ALL,
}));
export const FIRM = id(21);
/**
 * A basic form of a firm, opened at /?id=FIRM, with a subgrid of the firm's widgets. `actions` and `dialog` are the settings
 * of the subgrid. The site also has a list, which offers no workflow.
 */
export function firmFormSite(t, { actions = [], dialog, rules = ALL_GLOBAL, v5 = true, mode = 100000001 } = {}) {
  const FORM = id(9);
  const cell = {
    id: 'FirmWidgets',
    type: 'subgrid',
    relationship: 'firm_widgets',
    entity: 'contoso_widget',
    fields: [{ name: 'name', label: 'Widget' }],
    fetchXml:
      '<fetch><entity name="contoso_widget"><attribute name="contoso_widgetid"/><attribute name="name"/></entity></fetch>',
  };
  const schema = {
    entity: 'account',
    mode,
    fields: [{ name: 'name', label: 'Firm' }],
    layout: [{ name: 'tab', columns: [{ sections: [{ name: 'section', rows: [[{ name: 'name' }], [cell]] }] }] }],
  };
  return workflowLinkSite(t, {
    actions: [],
    rules,
    v5,
    liquid: '{% entityform name: "Firm" %}',
    schemas: { [FORM]: schema },
    sources: {
      'Firm.basicform.yml': [
        `adx_entityformid: ${FORM}`,
        'adx_name: Firm',
        'adx_entityname: account',
        `adx_mode: ${mode}`,
        'adx_entitysourcetype: 756150001',
        'adx_recordidquerystringparametername: id',
      ].join('\n'),
      'Firm.basicform.basicformmetadata.yml': [
        `adx_entityform: ${FORM}`,
        'adx_type: 100000003',
        'adx_subgrid_name: FirmWidgets',
        'adx_subgrid_settings: |-',
        `  ${JSON.stringify({ ItemActions: actions, WorkflowDialog: dialog })}`,
      ].join('\n'),
    },
  });
}

/**
 * A basic form of a widget, opened at /?id=<row>. `actions` and `dialog` are the settings of the form; its list offers no
 * workflow.
 */
export function widgetFormSite(t, { actions = [], dialog, rules = ALL_GLOBAL, v5 = true, mode = 100000001 } = {}) {
  const FORM = id(10);
  return workflowLinkSite(t, {
    actions: [],
    rules,
    v5,
    liquid: '{% entityform name: "Widget" %}',
    exported: true,
    schemas: { [FORM]: { entity: 'contoso_widget', mode, fields: [{ name: 'name', label: 'Widget' }] } },
    sources: {
      'Widget.basicform.yml': [
        `adx_entityformid: ${FORM}`,
        'adx_name: Widget',
        'adx_entityname: contoso_widget',
        `adx_mode: ${mode}`,
        'adx_entitysourcetype: 756150001',
        'adx_recordidquerystringparametername: id',
        'adx_settings: |-',
        `  ${JSON.stringify({ Actions: [{ Type: 'SubmitAction' }, ...actions], WorkflowDialog: dialog })}`,
      ].join('\n'),
    },
  });
}
/** The workflow action of a basic form. */
export const formAction = (extra = {}) => ({ ...runAction(extra), Type: 'WorkflowAction' });

/** Sends the request of a workflow link as the page does. */
export async function postWorkflow(
  app,
  { row = ALPHA, workflow = WORKFLOW, contact = CONTACT, entity = 'contoso_widget' } = {},
) {
  const answer = await fetch(`${app.url}/_services/execute-workflow/${SITE}`, {
    method: 'POST',
    headers: {
      ...(contact ? signInHeaders(app, contact, { roles: ['Member'] }) : {}),
      'content-type': 'application/json',
      'x-requested-with': 'XMLHttpRequest',
      __RequestVerificationToken: app.portalToken,
    },
    body: JSON.stringify({
      workflow: { LogicalName: 'workflow', Id: workflow },
      entity: { LogicalName: entity, Id: row },
    }),
  });
  return [answer.status, await answer.text()];
}
