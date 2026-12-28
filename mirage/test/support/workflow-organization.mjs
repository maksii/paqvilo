// An invented organization whose classic workflows and plug-in handlers run together: the Dataverse API over a
// store, the workflow extension with the facts of a Solution, and the plug-in pipeline with its asynchronous runner.
import { DataStore, emptyState } from '../../lib/data.mjs';
import { settleCommittedWork } from '../../lib/committed-work.mjs';
import { EXTENSIONS } from '../../lib/dataverse-extensions.mjs';
import { workflowExtension } from '../../lib/dataverse-workflows.mjs';
import { pluginCatalogue, pluginStepMatchesEntity, runPluginPhase } from '../../lib/exported-plugins.mjs';
import { createAsyncPluginRunner } from '../../lib/plugin-async.mjs';
import { createScheduler, storeScheduler } from '../../lib/runtime-clock.mjs';
import { ownedFixture } from '../../testing/owned-fixture.mjs';
import { write } from './designer-steps.mjs';
import { startAdminApi } from './web-api.mjs';

export const workflowId = (n) => `6d000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
export const stepId = (n) => `6d000000-0000-4000-8000-0000000002${String(n).padStart(2, '0')}`;

// ---- Designer XAML

const activity = (name, args, properties = '') =>
  `<mxswa:ActivityReference AssemblyQualifiedName="Microsoft.Crm.Workflow.Activities.${name}, Microsoft.Crm.Workflow, Version=9.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35" DisplayName="${name}"><mxswa:ActivityReference.Arguments>${args}</mxswa:ActivityReference.Arguments>${
    properties && `<mxswa:ActivityReference.Properties>${properties}</mxswa:ActivityReference.Properties>`
  }</mxswa:ActivityReference>`;
const argument = (key, value, type = 'x:String') =>
  `<InArgument x:TypeArguments="${type}" x:Key="${key}">${value}</InArgument>`;
const result = (name) => `<OutArgument x:TypeArguments="x:Object" x:Key="Result">[${name}]</OutArgument>`;
const variables = (...names) =>
  `<sco:Collection x:TypeArguments="Variable" x:Key="Variables">${names.map((name) => `<Variable x:TypeArguments="x:Object" Name="${name}" />`).join('')}</sco:Collection>`;
const activities = (...steps) =>
  `<sco:Collection x:TypeArguments="Activity" x:Key="Activities">${steps.join('')}</sco:Collection>`;
export const literal = (type, value, name) =>
  activity(
    'EvaluateExpression',
    argument('ExpressionOperator', 'CreateCrmType') +
      argument(
        'Parameters',
        `[New Object() { Microsoft.Xrm.Sdk.Workflow.WorkflowPropertyType.${type}, &quot;${value}&quot; }]`,
        's:Object[]',
      ) +
      '<InArgument x:TypeArguments="s:Type" x:Key="TargetType"><mxswa:ReferenceLiteral x:TypeArguments="s:Type" Value="x:Object" /></InArgument>' +
      result(name),
  );
/** A step that creates an x_note named `text`. */
export const note = (text) => literal('String', text, 'text') + write('Create', 'x_note', 'x_name', 'text');
/** A wait until the primary row's x_count is at least `count`, then the steps of its branch. */
export const waitForCount = (count, ...steps) =>
  activity(
    'ConditionSequence',
    argument('Wait', 'True', 'x:Boolean'),
    variables('count', 'least', 'met') +
      activities(
        `<mxswa:GetEntityProperty Attribute="x_count" Entity="[InputEntities(&quot;primaryEntity&quot;)]" EntityName="x_widget" Value="[count]"><mxswa:GetEntityProperty.TargetType><InArgument x:TypeArguments="s:Type"><mxswa:ReferenceLiteral x:TypeArguments="s:Type"><x:Null /></mxswa:ReferenceLiteral></InArgument></mxswa:GetEntityProperty.TargetType></mxswa:GetEntityProperty>`,
        literal('Integer', count, 'least'),
        activity(
          'EvaluateCondition',
          argument('ConditionOperator', 'GreaterEqual', 'mxsq:ConditionOperator') +
            argument('Parameters', '[New Object() { least }]', 's:Object[]') +
            argument('Operand', '[count]', 'x:Object') +
            result('met'),
        ),
        activity(
          'ConditionBranch',
          argument('Condition', '[met]', 'x:Boolean'),
          activity('Composite', '', variables() + activities(...steps)).replace(
            '<mxswa:ActivityReference ',
            '<mxswa:ActivityReference x:Key="Then" ',
          ) + '<x:Null x:Key="Else" /><x:Null x:Key="Description" />',
        ),
      ) +
      '<x:Null x:Key="ContainsElseBranch" />',
  );
/** An SDK Postpone until `time` (ISO text). */
export const postpone = (time) =>
  `${literal('DateTime', time, 'until')}<mxswa:Postpone BlockExecution="True" PostponeUntil="[until]" />`;
export const startChild = (n) =>
  `<mxswa:StartChildWorkflow DisplayName="ChildWorkflowStep1" EntityId="[InputEntities(&quot;primaryEntity&quot;).Id]" EntityName="x_widget" InputParameters="[ChildWorkflowStep1_1]" WorkflowId="${workflowId(n)}" />`;
/** Stop workflow with the status Canceled. */
export const stopCanceled = `<Sequence DisplayName="StopWorkflowStep1"><Sequence.Variables><Variable x:TypeArguments="x:Object" Name="reason" /></Sequence.Variables>${literal('String', 'Stopped', 'reason')}<TerminateWorkflow DisplayName="StopWorkflowStep1" Exception="[New Microsoft.Xrm.Sdk.InvalidPluginExecutionException(Microsoft.Xrm.Sdk.OperationStatus.Canceled)]" Reason="[DirectCast(reason, System.String)]" /></Sequence>`;
/** Workflow `n` on x_widget as a Solution fact; `overrides` set its mode, trigger and options. */
export const workflow = (n, steps, overrides = {}) => ({
  id: workflowId(n),
  name: `Invented ${n}`,
  uniquename: null,
  category: 0,
  type: 1,
  mode: 0,
  scope: 4,
  ondemand: false,
  subprocess: false,
  triggeroncreate: false,
  triggerondelete: false,
  triggeronupdateattributelist: null,
  primaryentity: 'x_widget',
  state: 1,
  runas: 1,
  istransacted: true,
  asyncautodelete: false,
  syncworkflowlogonfailure: false,
  xaml:
    typeof steps === 'string'
      ? `<Activity x:Class="XrmWorkflowInvented" xmlns="http://schemas.microsoft.com/netfx/2009/xaml/activities" xmlns:mxs="clr-namespace:Microsoft.Xrm.Sdk;assembly=Microsoft.Xrm.Sdk" xmlns:mxsq="clr-namespace:Microsoft.Xrm.Sdk.Query;assembly=Microsoft.Xrm.Sdk" xmlns:mxswa="clr-namespace:Microsoft.Xrm.Sdk.Workflow.Activities;assembly=Microsoft.Xrm.Sdk.Workflow" xmlns:s="clr-namespace:System;assembly=mscorlib" xmlns:scg="clr-namespace:System.Collections.Generic;assembly=mscorlib" xmlns:sco="clr-namespace:System.Collections.ObjectModel;assembly=mscorlib" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"><mxswa:Workflow>${steps}</mxswa:Workflow></Activity>`
      : null,
  clientdata: null,
  ...overrides,
});
/** Plug-in step `n` of the type `typeName`, run by the handler registered for that type. */
export const pluginStep = (n, typeName, entity, overrides = {}) => ({
  id: stepId(n),
  name: `Invented step ${n}`,
  entity,
  message: 'Create',
  enabled: true,
  stage: 20,
  rank: 1,
  mode: 0,
  typeName,
  assemblyId: 'invented',
  supportedDeployment: 0,
  filteringAttributes: [],
  images: [],
  ...overrides,
});

// ---- The organization

const table = (name, fields, relationships = {}) => ({
  logicalName: name,
  entitySet: `${name}s`,
  idColumn: `${name}id`,
  nameColumn: 'x_name',
  userConfigured: true,
  fields: { x_name: { dataverseType: 'nvarchar' }, ...fields },
  relationships,
});
export function organizationState() {
  const state = emptyState();
  const int = { dataverseType: 'int' };
  const parent = { entity: 'x_parent', from: 'x_parentid', to: 'x_parentid', many: false };
  state.mappings.x_parent = table('x_parent', {});
  state.mappings.x_widget = table(
    'x_widget',
    {
      x_count: int,
      x_state: { dataverseType: 'nvarchar' },
      x_parentid: { dataverseType: 'lookup', targets: ['x_parent'] },
    },
    { x_ParentId: parent },
  );
  state.mappings.x_note = table('x_note', {});
  Object.assign(state.tables, { x_parent: [], x_widget: [], x_note: [] });
  return state;
}

/**
 * Starts the organization: `workflows` are facts (workflow above), `handlers` their pack handlers by id, `steps` plug-in
 * steps with `stepHandlers` by type name. With a fixed `clock` its jobs run on a manual scheduler. A stored `state`, or a
 * state `file` that exists, continues an earlier organization.
 */
export async function workflowOrganization(
  t,
  {
    workflows = [],
    handlers = new Map(),
    steps = [],
    stepHandlers = {},
    clock = null,
    file = null,
    state = organizationState(),
  } = {},
) {
  const store = await new DataStore({ file, state, ...(clock ? { clock } : {}) }).init();
  const scheduler = clock ? storeScheduler(store, createScheduler({ clock, manual: true })) : null;
  if (scheduler) ownedFixture(t).add(() => scheduler.close());
  const diagnostics = [];
  const diagnostic = (entry) => diagnostics.push(entry);
  const { api, request } = await startAdminApi(t, store, {
    extensions: [...EXTENSIONS, workflowExtension({ facts: () => workflows, handlers, diagnostic })],
  });
  const pluginHandlers = new Map(Object.entries(stepHandlers));
  const items = pluginCatalogue({ plugins: { steps }, handlers: pluginHandlers });
  store.setPluginPipeline(
    (context) => runPluginPhase({ ...context, store, items, handlers: pluginHandlers, diagnostic }),
    ({ entity, operation }) =>
      items.some((item) => pluginStepMatchesEntity(item, entity) && item.message.toLowerCase() === operation),
  );
  const runner = createAsyncPluginRunner({
    store,
    items: () => items,
    handlers: pluginHandlers,
    runtimes: new Map(),
    diagnostic,
    systemJobs: () => true,
  });
  ownedFixture(t).add(() => runner.close());
  const settle = async () => {
    for (let round = 0; round < 40; round += 1) {
      await scheduler?.runDue();
      await settleCommittedWork(store, []);
      if (!scheduler?.status().pending) return;
    }
  };
  const send = async (method, suffix, body, headers) => {
    const answer = await request(method, suffix, body, headers);
    if (answer.status >= 300) throw new Error(`${method} ${suffix}: ${answer.status} ${JSON.stringify(answer.json)}`);
    return answer.json;
  };
  const create = async (values, set = 'x_widgets') =>
    (await send('POST', `/${set}`, values, { prefer: 'return=representation' }))[`${set.slice(0, -1)}id`];
  return {
    store,
    request,
    send,
    create,
    diagnostics,
    scheduler,
    settle,
    /** Ends the organization, so that another one may open its state file. */
    close: async () => {
      await runner.close();
      await api.close();
      await store.close?.();
    },
    notes: () => store.tableRows('x_note').map((row) => row.x_name),
    jobs: (n) => store.tableRows('asyncoperation').filter((row) => row.name === `Invented ${n}`),
  };
}
