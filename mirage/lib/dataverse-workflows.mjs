import { organizationRecord } from './organization-context.mjs';
import { collectPackExport } from './pack-exports.mjs';
import { createRequestContext, currentRequest, runWithRequest } from './request-context.mjs';
import { cloneStateData, writableOverlays } from './state-clone.mjs';
import { untrackedMember } from './state-tracking.mjs';
// Workflows in the Dataverse API: workflow rows from the Solution's Workflows folder with their activation rows, the
// activation rules on PATCH, ExecuteWorkflow, the run of a classic workflow and the classic triggers on writes (background
// jobs from committed writes, real-time runs inside the write).
//  - A classic workflow (category 0) is designer XAML. A run is, in this order: a /_sim/ override (disabled, placeholder or
//    mock), a trusted pack handler (the `workflows` export), the interpreted XAML when the whole definition is in the
//    supported subset (classic-workflow-xaml.mjs; mode 'xaml'), else a placeholder that ends a background job Canceled
//    (WORKFLOW_PLACEHOLDER, with WORKFLOW_XAML_UNSUPPORTED naming the first step outside the subset). An interpreted run
//    writes through the records pipeline as its run-as user (Learn "Overview of using workflow processes", security
//    context: an event-started background run as the owner, an event-started real-time one as the owner or the calling user
//    per runas, an on-demand one of either kind as the user who started it). Its writes are one store transaction, as a
//    handler's are.
//  - A cloud flow (category 5) runs its exported definition through flow-runtime, as a job. Its activation is the workflow
//    row's statecode, which workflowsWithActivation copies onto the exported flow map (the portal trigger path reads that map).
import { clockFunction, stampMs, systemClock, systemIds } from './runtime-clock.mjs';
import path from 'node:path';
import { DataError } from './data-error.mjs';
import { withUnchangedMetadata } from './dataverse-addon-common.mjs';
import { createPayloadReader } from './dataverse-payload-reader.mjs';
import { invokeTrustedHandler } from './trusted-handler-invocation.mjs';
import { descendants, describedIn, parseSolutionXml } from './solution-xml.mjs';
import { isDeletedProcess, processKey, withKeptChanges } from './kept-source-columns.mjs';
import { managedMark } from './solution-managed-source.mjs';
import { workflowActivities, unsupportedActivity } from './classic-workflow-activities.mjs';
import {
  FAILED_STEP_CODE,
  parseClassicWorkflow,
  runClassicWorkflow,
  stepsOfKind,
  usesVariable,
} from './classic-workflow-xaml.mjs';
import { reportDeferredEffects } from './local-organization-service.mjs';
import {
  atPluginExecutionDepth,
  clrContext,
  nextOperationDepth,
  pluginDepthLimit,
  pluginOperationDepth,
  WORKFLOW_JOB_MAX_DEPTH,
} from './plugin-clr.mjs';
import { executionFrames } from './plugin-execution-lifetime.mjs';
import { clrSdkEntryContext } from './plugin-sdk-parent.mjs';
import { awaitPluginIo, drivePluginIo } from './plugin-io.mjs';
import { portalCallerUserId } from './plugin-portal-caller.mjs';
import { organizationPrincipalContext } from './dataverse-principal-context.mjs';
import { processFiles } from './solution-process-files.mjs';
import { isSeededRow, withRowVersion } from './dataverse-changes.mjs';
import { processActionMessage } from './custom-process-actions.mjs';
import { seedLaterMessages, syncProcessActionMessages } from './dataverse-plugin-registration.mjs';
import { contextUrl, dataverseError } from './dataverse-odata.mjs';
import { ownerColumns, uuidV5 } from './dataverse-security.mjs';
import { committedJobs, encodeEvent, liveJob, stageCommittedJobs, traceJob } from './committed-work.mjs';
import v8 from 'node:v8';
import { createHash } from 'node:crypto';
import {
  childFlowFault,
  runTrackedFlow,
  inspectFlowTrigger,
  turnOnRefusals,
  unboundReferences,
} from './flow-runtime.mjs';
import { pluginStepBypassed, pluginBypassOwnership, projectOwnership } from './plugin-bypass.mjs';
import { invitationProcessHandlers, withInvitationProcesses } from './power-pages-invitation-processes.mjs';

// A stored date, held across a small backward step of the wall clock (runtime-clock.mjs stampMs).
const stampOf = (api) => new Date(stampMs(api.store, api.clock)).toISOString();

const CATEGORY_WORKFLOW = 0;
const CATEGORY_MODERN_FLOW = 5;
const TYPE = { definition: 1, activation: 2, template: 3 };
const STATE_ACTIVATED = 1;
const STATUS = { draft: 1, activated: 2 };
const JOB_TYPE = 10; // asyncoperation.operationtype: Workflow
const JOB_STATUS = { succeeded: 30, failed: 31, canceled: 32 };
const LOG_STATUS = { running: 1, succeeded: 2, failed: 3, canceled: 4, waiting: 5 }; // workflowlog.status
const OPEN_LOG = new Set([LOG_STATUS.running, LOG_STATUS.waiting]);
const DEPTH_LIMIT = 16; // a chain of workflow runs deeper than this is canceled (0x80044182)
const workflowBypassFacts = new WeakMap();
const FILE_LIMIT = 1024 * 1024;
const COMMON = [
  'name',
  'uniquename',
  'category',
  'mode',
  'scope',
  'ondemand',
  'subprocess',
  'triggeroncreate',
  'triggerondelete',
  'triggeronupdateattributelist',
  'primaryentity',
  'runas',
  'istransacted',
  'asyncautodelete',
  'syncworkflowlogonfailure',
  'processtriggerscope',
  'processtriggerformid',
];
const EXECUTE_MESSAGE = 'ExecuteWorkflow';
const PLACEHOLDER_MESSAGE =
  'Simulator: classic workflow XAML is not executed; register a trusted pack workflow handler or a mock.';
const DISABLED_MESSAGE = 'Simulator: classic workflow is disabled in this simulator.';
const STOP_CANCELED_MESSAGE = 'Simulator: the classic workflow stopped with status Canceled.';
const PLACEHOLDER_CANCEL = 'Simulator: operation has no local simulation; the job is canceled.';
const DEPTH_MESSAGE =
  'This workflow job was canceled because the workflow that started it included an infinite loop. Correct the workflow logic and try again. For information about workflow logic, see Help.';
// The Web API accepts a category-0 definition whose XAML is designer-shaped and refuses the rest (summary-F6 OPS-01d).
const CUSTOM_XAML =
  'This workflow cannot be created, updated or published because it was created outside the Microsoft Dynamics 365 Web application. Your organization does not allow this type of workflow.';
// The wait-until of a waiting or failed classic workflow job without a time (summary-F6 OPS-01d).
const WAIT_FOREVER = '9999-12-30T23:59:59Z';
const EXECUTE_ROUTE = /^\/api\/data\/v[\d.]+\/workflows\(([^)]+)\)\/Microsoft\.Dynamics\.CRM\.ExecuteWorkflow$/i;
const EXECUTE_CSDL = `<Action Name="ExecuteWorkflow" IsBound="true">
  <Parameter Name="entity" Type="mscrm.workflow" />
  <Parameter Name="EntityId" Type="Edm.Guid" Nullable="false" />
  <Parameter Name="InputArguments" Type="mscrm.InputArgumentCollection" />
  <ReturnType Type="mscrm.asyncoperation" />
</Action>`;

const EXECUTE_PARAMETERS = [
  { name: 'EntityId', type: 'Guid', required: true },
  { name: 'InputArguments', required: false },
];

const bare = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
const isGuid = (value) => /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
const sameId = (a, b) => bare(a) === bare(b);
const lookup = (logical, id) => ({ id, logical_name: logical });
const lookupId = (value) => bare(value?.id ?? value);
const invalid = (message, innerCode = '0x80040203') => new DataError(message, 400, 'InvalidRequest', { innerCode });
const native = (innerCode, message) => new DataError(message, 400, 'InvalidRequest', { innerCode });
const flag = (value) =>
  ['1', 'true'].includes(
    String(value ?? '')
      .trim()
      .toLowerCase(),
  );
const numeric = (value, fallback) =>
  value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? fallback : Number(value);
const stateOf = (value) => {
  const text = String(value ?? '')
    .trim()
    .toLowerCase();
  if (text === 'activated') return STATE_ACTIVATED;
  if (text === 'suspended') return 2;
  return numeric(value, 0);
};
const organizationIdOf = (store) => organizationRecord(store)?.organizationid;
const rowsOf = (store, logical) => (store.state.tables[logical] ??= []);
const workflowRow = (store, id) => rowsOf(store, 'workflow').find((row) => sameId(row.workflowid, id)) ?? null;
const isEndedActivation = (row) => Number(row.type) === TYPE.activation && Number(row.statecode) !== STATE_ACTIVATED;
// The activation record of an activated definition.
const activationOf = (store, id) =>
  rowsOf(store, 'workflow').find(
    (row) =>
      Number(row.type) === TYPE.activation && !isEndedActivation(row) && sameId(lookupId(row.parentworkflowid), id),
  ) ?? null;
// The id of a seeded activation: the same on every start, and another one once earlier records of the definition ended.
function activationIdOf(store, organizationId, id) {
  const ended = rowsOf(store, 'workflow').filter(
    (row) => isEndedActivation(row) && sameId(lookupId(row.parentworkflowid), id),
  ).length;
  const name = `workflow-activation:${bare(id)}`;
  return uuidV5(organizationId, ended ? `${name}:${ended}` : name);
}
const errorNumber = (error) => {
  const code = dataverseError(error, {}).body?.error?.code;
  return /^0x[0-9a-f]+$/i.test(code ?? '') ? Number.parseInt(code, 16) | 0 : 0; // NOSONAR: bitwise coercion wraps to signed 32 bits on purpose
};
// A job ends Canceled when its work throws this error (jobStatus is read by dataverse-async systemJob and runBackgroundJob); failure ends it Failed.
const canceled = (message, innerCode = '0x0') =>
  Object.assign(new DataError(message, 400, 'InvalidRequest', { innerCode }), { jobStatus: JOB_STATUS.canceled });
const failure = (message) => new DataError(message, 400, 'InvalidRequest', { innerCode: '0x0' });
// The platform's infinite-loop fault (plugin-clr.mjs pluginDepthFault, DEPTH_MESSAGE).
const LOOP_CODE = '0x80044182';
const isLoop = (error) => error?.details?.innerCode === LOOP_CODE;
// The loop faults of an operation that a workflow itself started; a plug-in's own one is not among them.
const ownLoops = new WeakSet();
function stepDepth(store) {
  try {
    return nextOperationDepth(store);
  } catch (error) {
    ownLoops.add(error);
    throw error;
  }
}
// A real-time run's failure rejects the request: a DataError keeps its own code, anything else answers 0x80040265 with its
// message (the code of a real-time workflow failure is a guess), and so does the end of a loop (hosted, two captures).
const realtimeFailure = (error) =>
  error instanceof DataError && !isLoop(error) ? error : native('0x80040265', error.message);
// A failed mock run: a real-time one answers as every real-time failure does; a background one fails its job.
const mockFailure = (run, message) => (run.realtime ? realtimeFailure(new Error(message)) : failure(message));

// ---- Solution sources

// A field of a Workflow element: an attribute or a child element, matched without case.
function fieldOf(node, name) {
  const lower = name.toLowerCase();
  const attr = Object.entries(node?.attrs ?? {}).find(([key]) => key.toLowerCase() === lower);
  if (attr) return attr[1];
  const element = (node?.children ?? []).find((item) => item.name.toLowerCase() === lower);
  return element ? element.text.trim() : null;
}

const companionFile = (files, fileName) =>
  fileName ? (files.get(path.basename(String(fileName).replaceAll('\\', '/')).toLowerCase()) ?? null) : null;

// One companion file of a Workflows folder, matched by base name without case, as text within the size limit.
function companionText(files, fileName) {
  const file = companionFile(files, fileName);
  if (!file) return null;
  try {
    return file ? file.read(FILE_LIMIT).toString('utf8') : null;
  } catch {
    return null;
  }
}

function workflowFiles(layer, diagnostic) {
  try {
    return processFiles(layer);
  } catch (error) {
    diagnostic({ code: 'SOLUTION_LAYER_COMPONENTS_UNREADABLE', source: layer.dir, message: error.message });
    return null;
  }
}

function workflowFact(file, byName, publisherPrefix) {
  const name = file.name.slice(file.name.indexOf('/') + 1);
  if (!/\.data\.xml$/i.test(name)) return null;
  let xml;
  try {
    xml = parseSolutionXml(file.read(FILE_LIMIT).toString('utf8'));
  } catch {
    return null;
  }
  const node = descendants(xml, 'Workflow')[0] ?? xml;
  const id = bare(fieldOf(node, 'WorkflowId'));
  if (!isGuid(id)) return null;
  const stem = name.replace(/\.data\.xml$/i, '');
  const xamlName = fieldOf(node, 'XamlFileName') ?? (/\.json$/i.test(stem) ? null : stem);
  const xaml = companionText(byName, xamlName);
  const json = companionText(byName, fieldOf(node, 'JsonFileName') ?? (/\.json$/i.test(stem) ? stem : null));
  const fact = {
    id,
    // The definition's file in its Solution (its XAML, else its data.xml; the same in a folder or a ZIP), for reports.
    sourceFile: (xaml !== null && companionFile(byName, xamlName)?.name) || (file.source ?? file.name),
    name: fieldOf(node, 'Name') ?? fieldOf(node, 'UniqueName') ?? id,
    uniquename: fieldOf(node, 'UniqueName'),
    ...describedIn(node),
    customizationLevel: numeric(fieldOf(node, 'CustomizationLevel'), null),
    category: numeric(fieldOf(node, 'Category'), json !== null ? CATEGORY_MODERN_FLOW : CATEGORY_WORKFLOW),
    type: numeric(fieldOf(node, 'Type'), TYPE.definition),
    mode: numeric(fieldOf(node, 'Mode'), 0),
    scope: numeric(fieldOf(node, 'Scope'), 4),
    ondemand: flag(fieldOf(node, 'OnDemand')),
    subprocess: flag(fieldOf(node, 'Subprocess')),
    triggeroncreate: flag(fieldOf(node, 'TriggerOnCreate')),
    triggerondelete: flag(fieldOf(node, 'TriggerOnDelete')),
    triggeronupdateattributelist: fieldOf(node, 'TriggerOnUpdateAttributeList') || null,
    primaryentity: fieldOf(node, 'PrimaryEntity') || null,
    state: stateOf(fieldOf(node, 'StateCode')),
    runas: numeric(fieldOf(node, 'RunAs'), 0),
    istransacted: flag(fieldOf(node, 'IsTransacted')),
    asyncautodelete: flag(fieldOf(node, 'AsyncAutodelete')),
    syncworkflowlogonfailure: flag(fieldOf(node, 'SyncWorkflowLogOnFailure')),
    processtriggerscope: numeric(fieldOf(node, 'ProcessTriggerScope'), null),
    processtriggerformid: isGuid(bare(fieldOf(node, 'ProcessTriggerFormId')))
      ? bare(fieldOf(node, 'ProcessTriggerFormId'))
      : null,
    xaml,
    clientdata: json,
  };
  const messageName = processActionMessage(fact, publisherPrefix);
  return messageName ? { ...fact, messageName } : fact;
}

function workflowFacts(files, publisherPrefix) {
  const byName = new Map(files.map((file) => [file.name.slice(file.name.indexOf('/') + 1).toLowerCase(), file]));
  const facts = [];
  for (const file of files) {
    const fact = workflowFact(file, byName, publisherPrefix);
    if (fact) facts.push(fact);
  }
  return facts;
}

// What a later layer's definition can lack although an earlier layer has it: its XAML or JSON file, and the message name that
// needs a publisher prefix.
const OUTSIDE_DEFINITION = ['xaml', 'clientdata', 'messageName'];
function laterFact(earlier, later) {
  const missing = OUTSIDE_DEFINITION.filter(
    (key) => (later[key] ?? null) === null && (earlier?.[key] ?? null) !== null,
  );
  return missing.length ? { ...later, ...Object.fromEntries(missing.map((key) => [key, earlier[key]])) } : later;
}

/**
 * The workflow facts of the Solution sources, one per WorkflowId: every Workflows/*.data.xml with a WorkflowId and every
 * <Workflow> of a customizations document (solution-process-files.mjs), its XAML
 * (classic) or JSON (cloud flow) text. The later layer's definition wins, as for tables. The folder name matches without
 * case, in a directory or a Solution ZIP layer (solutionLayerFiles). Facts are plain values; seedWorkflows turns them into
 * rows.
 */
export async function readSolutionWorkflows(layers = [], { diagnostic = () => {} } = {}) {
  const facts = new Map();
  for (const layer of layers) {
    if (!layer.dir) continue;
    const files = workflowFiles(layer, diagnostic);
    if (files) {
      for (const fact of workflowFacts(files, layer.publisherPrefix))
        facts.set(fact.id, { ...laterFact(facts.get(fact.id), fact), ...managedMark(layer, facts.get(fact.id)) });
    }
  }
  return [...facts.values()];
}

// The definition row as the source describes it.
function definitionRowOf(fact, organizationId) {
  return {
    workflowid: fact.id,
    workflowidunique: uuidV5(organizationId, `workflowidunique:${fact.id}`),
    ...Object.fromEntries(COMMON.map((key) => [key, fact[key] ?? null])),
    ...(fact.description === undefined ? {} : { description: fact.description }),
    type: fact.type,
    statecode: fact.state,
    statuscode: fact.state === STATE_ACTIVATED ? STATUS.activated : STATUS.draft,
    ...(fact.xaml !== null ? { xaml: fact.xaml } : {}),
    ...(fact.clientdata !== null ? { clientdata: fact.clientdata } : {}),
    ismanaged: fact.managed === true,
  };
}

// The definition row, with the columns that a person changed, and, when activated, its activation row (type 2,
// parentworkflowid = the definition). A reset (`restore`) keeps no change.
function rowsOfFacts(store, facts, organizationId, restore) {
  const rows = [];
  // Of a definition that a state holds twice, the first row is the one that was read and changed.
  const stored = new Map(
    restore
      ? []
      : rowsOf(store, 'workflow')
          .map((row) => [bare(row.workflowid), row])
          .toReversed(),
  );
  for (const fact of facts) {
    const activation = activationOf(store, fact.id);
    const activationId = activation?.workflowid ?? activationIdOf(store, organizationId, fact.id);
    const definition = withKeptChanges(definitionRowOf(fact, organizationId), stored.get(fact.id));
    const active = Number(definition.statecode) === STATE_ACTIVATED;
    rows.push({ ...definition, activeworkflowid: active ? lookup('workflow', activationId) : null });
    if (active) rows.push({ ...(restore ? {} : activation), ...activationRowOf(definition, fact.id, activationId) });
  }
  return rows;
}

// The rows a seed still has to insert, by id. A stored row that equals one of them stays where it is.
class PendingRows {
  constructor(rows) {
    this.rows = new Set(rows);
    this.byId = Map.groupBy(rows, (row) => bare(row.workflowid));
  }
  keeps(id, stored) {
    const same = this.byId.get(id)?.find((row) => this.rows.has(row) && isSeededRow(stored, row));
    return same !== undefined && this.rows.delete(same);
  }
}

// `replaced` collects the ids of the definitions that lost a row to a differing one.
function removeWorkflowRows(store, table, { ids, gone, pending, replaced }, counts) {
  for (let index = table.length - 1; index >= 0; index -= 1) {
    const row = table[index];
    // The record of an ended activation outlives its definition.
    if (isEndedActivation(row)) continue;
    const id = bare(row.workflowid),
      parent = Number(row.type) === TYPE.activation ? lookupId(row.parentworkflowid) : null,
      seeded = [id, parent].find((value) => ids.has(value));
    if (seeded ? pending.keeps(id, row) : !gone.has(id) && !gone.has(parent)) continue;
    store.removeRow('workflow', table, index);
    if (seeded) replaced.add(seeded);
    else if (!parent) counts.removed += 1;
  }
}

function countMissingWorkflows(gone, present, counts, isDeleted) {
  for (const id of gone) if (!present.has(id) && !isDeleted(id)) counts.removed += 1;
}

// An activation row copies the definition's trigger and execution columns, and points back at it.
function activationRowOf(definition, id, activationId) {
  return {
    workflowid: activationId,
    ...Object.fromEntries(COMMON.map((key) => [key, definition[key] ?? null])),
    type: TYPE.activation,
    parentworkflowid: lookup('workflow', bare(id)),
    statecode: STATE_ACTIVATED,
    statuscode: STATUS.activated,
    ...(definition.ismanaged === undefined ? {} : { ismanaged: definition.ismanaged }),
  };
}

// A Solution definition's row, and the activation rows of a Solution definition, are replaced when they differ from what the
// source and the changes of a person (rowsOfFacts) make of them. An unchanged row is not written, so a restart without
// source changes leaves the table as it is.
// A definition an earlier seed wrote (state.dataverse.sourceSeeded.workflow) that is gone from the sources is removed with its
// activation rows, as a Solution upgrade removes absent components. One that a person deleted stays deleted until a reset.
// Returns { added, changed, removed }.
function seedWorkflows(store, facts, restore) {
  const organizationId = organizationIdOf(store);
  const counts = { added: 0, changed: 0, removed: 0 };
  if (!organizationId) return counts;
  const table = rowsOf(store, 'workflow');
  let dataverse = store.state.dataverse;
  if (dataverse == null) {
    dataverse = {};
    store.state.dataverse = dataverse;
  }
  let seeded = dataverse.sourceSeeded;
  if (seeded == null) {
    seeded = {};
    dataverse.sourceSeeded = seeded;
  }
  const isDeleted = (id) => !restore && isDeletedProcess(store.state, id);
  facts = facts.filter((fact) => !isDeleted(fact.id));
  const ids = new Set(facts.map((fact) => fact.id));
  const gone = new Set((seeded.workflow ?? []).filter((id) => !ids.has(id)));
  const present = new Set(
    table.filter((row) => Number(row.type) !== TYPE.activation).map((row) => bare(row.workflowid)),
  );
  const pending = new PendingRows(rowsOfFacts(store, facts, organizationId, restore)),
    replaced = new Set();
  removeWorkflowRows(store, table, { ids, gone, pending, replaced }, counts);
  // A gone definition whose row the Solution data import already dropped still counts once (its activation was removed above).
  countMissingWorkflows(gone, present, counts, isDeleted);
  for (const row of pending.rows) {
    replaced.add(lookupId(row.parentworkflowid) || bare(row.workflowid));
    // A row that replaces another one takes a version of its own.
    const columns = structuredClone(row);
    delete columns.versionnumber;
    store.insertRow('workflow', table, withRowVersion(store, columns));
  }
  for (const id of ids) {
    if (!present.has(id)) counts.added += 1;
    else if (replaced.has(id)) counts.changed += 1;
  }
  seeded.workflow = [...ids];
  // A process that is back, by an import, a request or a reset, is not deleted any more.
  const components = dataverse.sourceSolutionComponents;
  for (const key of [...ids].map((id) => processKey(id)))
    if (Object.hasOwn(components?.overlays ?? {}, key)) delete writableOverlays(components)[key];
  dataverse.processActionMessages = Object.fromEntries(
    facts.filter((fact) => fact.messageName).map((fact) => [fact.id, fact.messageName]),
  );
  return counts;
}

// ---- Activation

// Rules for the workflow table's writes, run inside the write's transaction. Codes are the documented web service error codes.
function workflowUpdateRule(existing, data) {
  const type = Number(existing.type);
  const state = Number(existing.statecode);
  if (type === TYPE.activation) throw native('0x80045003', 'Cannot update a workflow activation.');
  const onlyState = Object.keys(data).every((key) => key === 'statecode' || key === 'statuscode');
  if (state === STATE_ACTIVATED && !onlyState)
    throw native('0x80045002', 'Cannot update a published workflow definition.');
  if (!('statecode' in data) || Number(data.statecode) === state) return;
  updateWorkflowStatus(type, existing, data);
}

function updateWorkflowStatus(type, existing, data) {
  if (Number(data.statecode) === STATE_ACTIVATED) {
    if (type !== TYPE.definition && type !== TYPE.template)
      throw native('0x8004500D', 'Only workflow definition or draft workflow template can be published.');
    const merged = { ...existing, ...data };
    const triggered = merged.triggeroncreate || merged.triggerondelete || merged.triggeronupdateattributelist;
    if (
      Number(merged.category) === CATEGORY_WORKFLOW &&
      Number(merged.mode) === 0 &&
      !merged.ondemand &&
      !merged.subprocess &&
      !triggered
    ) {
      throw native(
        '0x80045018',
        'Automatic workflow cannot be published if no activation parameters have been specified.',
      );
    }
    data.statuscode = STATUS.activated;
  } else {
    data.statuscode = STATUS.draft;
  }
}

// A category-0 definition's XAML written through the Web API: designer-shaped XAML (the supported subset without the
// forms the Web API refuses: every Postpone, RetrieveCurrentTime without xml:space="preserve") is accepted; the rest
// answers 400 0x80045040 (summary-F6 OPS-01d). XAML the subset cannot read is refused the same way.
function assertDesignerXaml(row) {
  if (Number(row.type ?? TYPE.definition) !== TYPE.definition) return;
  if (Number(row.category ?? CATEGORY_WORKFLOW) !== CATEGORY_WORKFLOW) return;
  if (row.xaml === undefined || row.xaml === null || row.xaml === '') return;
  const { program } = parseClassicWorkflow(String(row.xaml));
  if (!program || program.webApi.length) throw native('0x80045040', CUSTOM_XAML);
}

// Activation checks each lookup literal of the XAML: a row that does not exist refuses it with 0x80048455 and the map of
// the designer steps around each reference (innermost first, to WorkflowStep0) (summary-F6 OPS-01d).
function assertLookupLiterals(store, row) {
  if (Number(row.category) !== CATEGORY_WORKFLOW || !row.xaml) return;
  const { program } = parseClassicWorkflow(String(row.xaml));
  const steps = [];
  for (const reference of program?.references ?? []) {
    if (referencedRowExists(store, reference)) continue;
    for (const step of reference.steps) if (!steps.includes(step)) steps.push(step);
  }
  if (!steps.length) return;
  const map = steps.map((step) => step + ': InvalidGuidReference').join(' ; ');
  throw native(
    '0x80048455',
    `Error: This workflow has errors and cannot be published. Please remove the errors and try again., Worklfow Id: ${bare(row.workflowid)}, ErrorMap Details: {${map}}`,
  );
}

// Whether the row a lookup literal names exists (a table the organization does not know has none).
function referencedRowExists(store, reference) {
  let mapping;
  try {
    mapping = store.resolveMapping(reference.table);
  } catch {
    return false;
  }
  return store.tableRows(mapping.logicalName).some((item) => sameId(item[mapping.idColumn], reference.id));
}

// The process ids of the child flows that these actions, or the ones inside them, call.
const childFlowIds = (actions) =>
  Object.values(actions ?? {}).flatMap((action) => {
    const branches = [action?.else, action?.default, ...Object.values(action?.cases ?? {})];
    return [
      ...(action?.type === 'Workflow' ? [action.inputs?.host?.workflowReferenceName] : []),
      ...[action?.actions, ...branches.map((branch) => branch?.actions)].flatMap(childFlowIds),
    ];
  });
const clientError = (error) =>
  `Flow client error returned with status code "BadRequest" and details "${JSON.stringify({ error })}".`;
// A cloud flow is not turned on while it calls a child flow that is no child for the service (childFlowFault). The text of the
// service before its error object is not recorded for a child without a Response action, nor for several children.
function assertChildFlowsAnswer(cloudFlow, row) {
  if (Number(row.category) !== CATEGORY_MODERN_FLOW || typeof cloudFlow !== 'function') return;
  const errors = [];
  for (const id of new Set(childFlowIds(cloudFlow(bare(row.workflowid))?.definition?.actions).map(bare))) {
    const fault = childFlowFault(id, cloudFlow(id));
    if (fault) errors.push(fault);
  }
  if (!errors.length) return;
  if (errors.length === 1 && errors[0].code === 'ChildFlowUnsupportedForInvokerConnections')
    throw native('0x80060467', clientError(errors[0]));
  const several = {
    code: 'MultipleErrorsOccurred',
    message: `Multiple errors occurred: '${errors.map(() => 'BadRequest').join(',')}'. Please see details.`,
    details: errors,
  };
  throw native('0x80060467', JSON.stringify({ error: errors.length > 1 ? several : errors[0] }));
}

// A cloud flow whose definition the service refuses is not turned on (recorded 2027-01-01, two runs each). Of several faults the
// first one is told; which one the service tells then is not recorded.
function assertFlowDefinition(cloudFlow, row) {
  if (Number(row.category) !== CATEGORY_MODERN_FLOW || typeof cloudFlow !== 'function') return;
  const flow = cloudFlow(bare(row.workflowid));
  const [error] = turnOnRefusals(flow?.definition, flow?.connectors);
  if (error) throw native('0x80060467', clientError(error));
}

// A cloud flow is not turned on while an action names a connection reference of another connector than Dataverse that has no
// connection; one of Dataverse turns on (recorded 2027-01-01, two runs each). A connection of this project serves as one. A flow
// that a mock or a handler replaces needs none.
function assertConnections(store, cloudFlow, row) {
  if (Number(row.category) !== CATEGORY_MODERN_FLOW || typeof cloudFlow !== 'function') return;
  const flow = cloudFlow(bare(row.workflowid));
  if (!flow?.definition || ['mock', 'disabled', 'handler'].includes(flow.mode)) return;
  const unbound = new Set(unboundReferences(flow).map((name) => name.toLowerCase()));
  const waits = rowsOf(store, 'connectionreference').some(
    (reference) =>
      !reference.connectionid && unbound.has(String(reference.connectionreferencelogicalname).toLowerCase()),
  );
  if (waits)
    throw native(
      '0x80060467',
      'A connector was imported, however the related connection references need connections created and then any dependent flows can be started.',
    );
}

// The connection of a reference is replaced through the API and never taken away: null or an empty text answers as a write and
// leaves it (recorded 2027-01-01, two runs). The other columns of the request count.
function keepConnection({ operation, data }) {
  if (operation === 'update' && Object.hasOwn(data, 'connectionid') && !data.connectionid) delete data.connectionid;
}

function workflowWriteRule(c, mapping, { operation, data, existing }, store, cloudFlow) {
  if (operation === 'delete') {
    if (Number(existing?.type) === TYPE.activation) throw native('0x80045004', 'Cannot delete a workflow activation.');
    // Hosted, two captures of a classic workflow; the other categories are not recorded.
    if (
      Number(existing?.type) === TYPE.definition &&
      Number(existing.category) === CATEGORY_WORKFLOW &&
      Number(existing.statecode) === STATE_ACTIVATED
    )
      throw native('0x8004500f', 'Cannot delete an active workflow definition.');
    return;
  }
  if (operation === 'create') {
    assertDesignerXaml(data);
    if (Number(data.statecode) === STATE_ACTIVATED) {
      assertTriggerableTable(store, data);
      assertLookupLiterals(store, data);
      assertFlowDefinition(cloudFlow, data);
      assertChildFlowsAnswer(cloudFlow, data);
      assertConnections(store, cloudFlow, data);
    }
    return;
  }
  if (operation === 'update') {
    workflowUpdateRule(existing, data);
    if ('xaml' in data) assertDesignerXaml({ ...existing, ...data });
    if (Number(data.statecode) === STATE_ACTIVATED && Number(existing.statecode) !== STATE_ACTIVATED) {
      assertTriggerableTable(store, { ...existing, ...data });
      assertLookupLiterals(store, { ...existing, ...data });
      assertFlowDefinition(cloudFlow, { ...existing, ...data });
      assertChildFlowsAnswer(cloudFlow, { ...existing, ...data });
      assertConnections(store, cloudFlow, { ...existing, ...data });
    }
  }
}

// After a write (hosted, two captures): each activation of a definition gets a record of its own, which activeworkflowid
// names. A deactivation ends that record (Draft) and clears activeworkflowid; the record stays, also after the definition
// is deleted.
function syncActivation(api, operation, id) {
  const { store } = api;
  if (operation === 'delete') return;
  const row = workflowRow(store, id);
  if (!row || Number(row.type) === TYPE.activation || !organizationIdOf(store)) return;
  const table = rowsOf(store, 'workflow');
  const activation = activationOf(store, id);
  if (Number(row.statecode) === STATE_ACTIVATED) {
    const activationId = activation?.workflowid ?? (api.ids ?? systemIds).uuid();
    if (!activation) store.insertRow('workflow', table, activationRowOf(row, id, activationId));
    store.mutateRow('workflow', table, table.indexOf(row), { activeworkflowid: lookup('workflow', activationId) });
  } else {
    if (activation)
      store.mutateRow('workflow', table, table.indexOf(activation), { statecode: 0, statuscode: STATUS.draft });
    store.mutateRow('workflow', table, table.indexOf(row), { activeworkflowid: null });
  }
}

/**
 * The exported cloud flow map with each flow's `active` taken from its workflow row (statecode 1), without the flows that a
 * person deleted. Returns the map itself when there is no workflow row and none was deleted, so the portal reads what it
 * read before. Memoized on the store revision.
 */
const overlays = new WeakMap();
export function workflowsWithActivation(workflows, store) {
  if (!store?.state) return workflows;
  // A transaction that is taken back leaves the revision as it was.
  const revision = store.dataRevision && `${store.dataRevision()}|${store.rollbacks}`;
  const cached = overlays.get(workflows);
  if (cached && revision !== undefined && cached.revision === revision && cached.store === store) return cached.value;
  const rows = untrackedMember(store.state.tables, 'workflow') ?? [],
    present = [...workflows].filter(([id]) => !isDeletedProcess(store.state, id));
  if (!rows.length && present.length === workflows.size) return workflows;
  const active = new Map();
  for (const row of rows)
    if (Number(row.type) === TYPE.definition && Number(row.category) === CATEGORY_MODERN_FLOW)
      active.set(bare(row.workflowid), Number(row.statecode) === STATE_ACTIVATED);
  const value = new Map(
    present.map(([id, workflow]) => [id, active.has(id) ? { ...workflow, active: active.get(id) } : workflow]),
  );
  overlays.set(workflows, { revision, store, value });
  return value;
}

// ---- Pack handlers

/** Trusted classic workflow handlers: a pack's `workflows` maps a workflow id or unique name to a function (see docs). */
export function workflowHandlers(packs = []) {
  return new Map([...collectPackExport(packs, 'workflows')].map(([key, { value }]) => [key, value]));
}

// The parsed XAML of a definition row, kept while the row's XAML text is unchanged. A row without XAML has no reason to report.
const parsedXaml = new WeakMap();
function xamlOf(row) {
  if (row.xaml === null || row.xaml === undefined || row.xaml === '') return { unsupported: null };
  const cached = parsedXaml.get(row);
  if (cached?.xaml === row.xaml) return cached.parsed;
  const parsed = parseClassicWorkflow(row.xaml);
  parsedXaml.set(row, { xaml: row.xaml, parsed });
  return parsed;
}

// Which run a classic workflow gets: an override (placeholder, mock or disabled), its pack handler, its XAML when the whole
// definition is in the supported subset, or the placeholder (with the reason the XAML is not interpreted, when it has some).
// config.overrides is a map or a function returning one, read per run so /_sim/ changes apply at once.
function classicChoice(config, row, store) {
  const id = bare(row.workflowid);
  const names = [id, String(row.uniquename ?? '').toLowerCase()];
  const overrides = (typeof config.overrides === 'function' ? config.overrides() : config.overrides) ?? {};
  const override = names.map((key) => overrides[key]).find(Boolean);
  if (override?.mode === 'disabled') return { mode: 'disabled' };
  if (override?.mode === 'placeholder') return { mode: 'placeholder' };
  if (override?.mode === 'mock')
    return {
      mode: 'mock',
      status: override.status ?? JOB_STATUS.succeeded,
      message: override.message ?? 'Simulator: mock workflow result.',
    };
  const handler = names.map((key) => config.handlers?.get(key)).find(Boolean);
  if (handler) return { mode: 'handler', handler };
  const { program, unsupported } = xamlOf(row);
  // Learn "Configure workflow stages and steps": real-time workflows cannot use wait conditions (the designer refuses to
  // activate one); a waiting step in a real-time definition is not interpreted.
  if (program?.waits && Number(row.mode) === 1)
    return { mode: 'placeholder', unsupported: 'A real-time workflow cannot use wait conditions or Postpone.' };
  const reason = unsupportedActivity(store, config, program);
  if (reason) return { mode: 'placeholder', unsupported: reason };
  if (program) return { mode: 'xaml', program };
  return unsupported ? { mode: 'placeholder', unsupported } : { mode: 'placeholder' };
}

/** Readiness uses the same local execution choice as a real-time or background run: mode 'xaml' runs, so it is satisfied. */
export function classicWorkflowReadiness(store, config) {
  return store
    .tableRows('workflow')
    .filter(
      (row) =>
        Number(row.type) === TYPE.definition &&
        Number(row.category) === CATEGORY_WORKFLOW &&
        Number(row.statecode) === STATE_ACTIVATED,
    )
    .map((row) => {
      const { mode, unsupported } = classicChoice(config, row, store);
      // A trusted handler and interpreted XAML both run the workflow: each names what resolves it (pack or xaml).
      const resolver = { handler: 'pack', xaml: 'xaml' }[mode] ?? null;
      const sourceFile = workflowBypassFacts.get(store)?.get(bare(row.workflowid))?.sourceFile ?? null;
      return {
        key: `classic-workflow:${bare(row.workflowid)}`,
        kind: 'classic-workflow',
        mode,
        registered: resolver !== null,
        ...(resolver ? { resolver } : {}),
        // A placeholder names why its XAML is not interpreted (the first step outside the subset) and where it is.
        ...(mode === 'placeholder' && unsupported ? { reason: unsupported } : {}),
        ...(sourceFile ? { sourceFile } : {}),
      };
    });
}

// The writes of one run of a classic workflow, inside the caller's transaction. A handler or mock run logs a workflowlog row.
// A throw fails the job (or rejects the request for a real-time run); the caller writes the failure log.
// It answers a promise only when something it calls does: a synchronous run (run.synchronous) answers its result.
// The run has the Depth of the operation that started it (run.depth for a background job, which runs later), and its own
// writes are one deeper (hosted F2 state 0, s0a/s0b workflow.json execute:realtime: Depth 2 below a request's write).
function runClassic(api, config, run) {
  const { store } = api;
  const work = () =>
    atPluginExecutionDepth(
      run.depth ?? pluginOperationDepth(store),
      () => drivePluginIo(classicSteps(api, config, run)),
      run.realtime ? pluginDepthLimit() : WORKFLOW_JOB_MAX_DEPTH,
    );
  return store.hasOperationContext() ? work() : store.withOperationContext(work);
}
function* classicSteps(api, config, run) {
  const { store } = api;
  // run.chain: the chain of the committed write that triggered a background run (its job runs on a later tick).
  const outer = run.chain ?? store.flowChain;
  if ((outer?.depth ?? 0) >= DEPTH_LIMIT) throw canceled(DEPTH_MESSAGE, LOOP_CODE);
  const choice = run.choice ?? classicChoice(config, run.row, api.store);
  run.started = { xaml: run.row.xaml, asyncautodelete: flag(run.row.asyncautodelete) };
  const id = bare(run.row.workflowid);
  if (choice.mode === 'placeholder' || choice.mode === 'disabled') return placeholderRun(config, run, choice, id);
  const startedon = stampOf(api);
  if (choice.mode === 'mock') {
    config.diagnostic?.({
      code: 'WORKFLOW_MOCK',
      workflowId: id,
      message: 'Explicit local mock; the workflow XAML was not executed.',
    });
    if (choice.status === JOB_STATUS.failed) throw mockFailure(run, choice.message);
    writeLog(store, api, run, { status: LOG_STATUS.succeeded, message: choice.message, startedon });
    return choice.message;
  }
  const previous = store.flowChain,
    previousOperation = store.workflowOperation;
  const ids = api.ids ?? systemIds;
  store.flowChain = {
    id: outer?.id ?? ids.uuid(),
    depth: (outer?.depth ?? 0) + 1,
    // One CorrelationId from the operation that started the workflow to its last nested step (hosted, two captures).
    correlationId: run.correlationId ?? outer?.correlationId ?? currentRequest()?.correlationId ?? ids.uuid(),
  };
  if (run.operation) store.workflowOperation = run.operation;
  let outcome;
  try {
    outcome = yield* executeChoice(api, config, run, choice);
  } finally {
    store.flowChain = previous;
    store.workflowOperation = previousOperation;
  }
  if (choice.mode === 'xaml') return finishInterpreted(store, api, run, outcome);
  if (outcome.status === 'canceled') return stopCanceled(store, api, run, outcome.message, startedon);
  writeLog(store, api, run, { status: LOG_STATUS.succeeded, message: outcome.message, startedon });
  return outcome.message;
}

// An interpreted run's end (summary-F6 OPS-01d). Real-time: no log rows; Stop Canceled refuses the write with 0x80040265
// and the Stop message. Background: one log row per executed step; Stop Canceled ends the job Canceled (3/32) without a
// message; a wait suspends it (run.waiting); a failing step suspends it with its error (run.failed). Earlier writes stay.
// A loop that ends at an operation of the workflow itself ends the job Canceled too, without a code, a message or log rows
// (recorded 2026-12-23, two runs, for a workflow that starts itself and for two that start each other).
function finishInterpreted(store, api, run, outcome) {
  if (run.realtime) {
    if (outcome.status === 'canceled') throw native('0x80040265', outcome.message ?? STOP_CANCELED_MESSAGE);
    return null;
  }
  if (outcome.status === 'failed' && ownLoops.has(outcome.error)) {
    run.stopped = { message: null };
    return null;
  }
  writeStepLogs(store, api, run, outcome);
  if (outcome.status === 'canceled') run.stopped = { message: null };
  if (outcome.status === 'waiting') run.waiting = outcome;
  if (outcome.status === 'failed') run.failed = outcome;
  return null;
}

// The step log rows of a background run (classic-workflow-xaml.mjs logs): owned by the workflow owner, about the primary
// row. A successful run of an async-autodelete workflow keeps none, as its job is deleted.
function writeStepLogs(store, api, run, outcome) {
  if (run.row.asyncautodelete && outcome.status === 'succeeded') return;
  if (run.resume) endOpenLogs(store, run.jobId, stampOf(api), outcome.reopened);
  const owner = definitionOwnerId(store, run.row);
  for (const entry of outcome.logs ?? []) {
    store.insertRow('workflowlog', rowsOf(store, 'workflowlog'), {
      workflowlogid: (api.ids ?? systemIds).uuid(),
      asyncoperationid: run.jobId ? lookup('asyncoperation', run.jobId) : null,
      status: entry.status,
      stepname: entry.stepname,
      activityname: entry.activityname,
      message: entry.message,
      errorcode: entry.errorcode,
      createdon: stampOf(api),
      completedon: entry.status === LOG_STATUS.succeeded ? stampOf(api) : null,
      regardingobjectid: run.regarding ? lookup(run.regarding.logicalName, run.regarding.id) : null,
      regardingobjecttypecode: run.regarding?.logicalName ?? null,
      ...(owner ? ownerColumns(store, { id: owner, logical_name: 'systemuser' }) : {}),
    });
  }
}

// The rows of a job's wait and of the conditions around it end as `entries` say (the interpreter's reopened conditions of a
// resumed run), else with `status`.
function endOpenLogs(store, jobId, at, entries = [], status = LOG_STATUS.succeeded) {
  const logs = rowsOf(store, 'workflowlog');
  for (const [index, row] of logs.entries()) {
    if (!OPEN_LOG.has(row.status) || !sameId(lookupId(row.asyncoperationid), jobId)) continue;
    const { errorcode, message, ...entry } = entries.find((item) => item.stepname === row.stepname) ?? { status };
    store.mutateRow('workflowlog', logs, index, {
      status: entry.status,
      ...(entry.status === LOG_STATUS.failed ? { errorcode, message } : {}),
      ...(entry.status === LOG_STATUS.succeeded ? { completedon: at } : {}),
    });
  }
}
// A waiting job canceled by hand: its open rows are Canceled too (hosted, two captures).
function endLogsOfCanceledJob(store, id, at) {
  const { rows, index } = liveJob(store, bare(id));
  const job = rows[index];
  if (Number(job?.operationtype) === JOB_TYPE && Number(job.statuscode) === JOB_STATUS.canceled)
    endOpenLogs(store, id, at, [], LOG_STATUS.canceled);
}

// A placeholder or disabled run: its diagnostics (and the reason its XAML is not interpreted); a background job ends Canceled.
function placeholderRun(config, run, choice, id) {
  if (choice.unsupported)
    config.diagnostic?.({ code: 'WORKFLOW_XAML_UNSUPPORTED', workflowId: id, message: choice.unsupported });
  config.diagnostic?.({
    code: choice.mode === 'disabled' ? 'WORKFLOW_DISABLED' : 'WORKFLOW_PLACEHOLDER',
    workflowId: id,
  });
  if (!run.realtime) throw canceled(choice.mode === 'disabled' ? DISABLED_MESSAGE : PLACEHOLDER_MESSAGE);
  return null;
}

// A handler or interpreted run inside the run's flow chain: { status: 'succeeded' | 'canceled', message }. Each trace() line
// is also a trace event on the run's workflow span (current here; tracedRun), so it reads in the trace.
function* executeChoice(api, config, run, choice) {
  const trace = [];
  const span = api.store.traces?.enabled ? api.store.traces.current() : null;
  const traced = (text) => {
    trace.push(String(text));
    span?.event('trace', { message: String(text) });
  };
  if (choice.mode === 'xaml') return yield* interpretXaml(api, config, run, choice.program, traced);
  const result = yield* awaitPluginIo(
    invokeTrustedHandler(
      api,
      choice.handler,
      { workflow: run.row, target: run.target, caller: run.caller, inputs: run.inputs },
      {
        workingTarget: true,
        label: `The data pack's workflows handler for "${run.row?.name ?? run.row?.workflowid ?? 'this workflow'}"`,
        trace: traced,
      },
    ),
  );
  return { status: 'succeeded', message: result?.message ?? (trace.join('\n') || null) };
}

// Stop workflow with status Canceled. A real-time run refuses the operation with the stop message (Learn "Configure
// real-time workflow stages and steps": "When you set the status to canceled, you prevent the operation"); the code of that
// refusal (0x80040265, the plug-in cancel) is a guess. A background run keeps the writes its earlier steps made, logs
// Canceled and marks the run, so attempt ends the job Canceled once those writes have committed.
function stopCanceled(store, api, run, message, startedon) {
  if (run.realtime) throw native('0x80040265', message ?? STOP_CANCELED_MESSAGE);
  writeLog(store, api, run, { status: LOG_STATUS.canceled, message, startedon });
  run.stopped = { message: message ?? STOP_CANCELED_MESSAGE };
  return message;
}

// The run-as user's id. Recorded for hosted runs (summary-F6 OPS-01d; on demand 2026-12-23, two runs):
//  - on demand (ExecuteWorkflow), background or real-time: the user who started it, whatever runas says;
//  - event-started, real-time: the request's user when runas is 1 (calling user), else the workflow owner on behalf of no one;
//  - event-started, background: the workflow owner whatever runas says (run.caller, from stageBackgroundRuns).
// A real-time run as the request's user writes on behalf of the principal that called (an impersonating application:
// createdonbehalfby). One without a calling user fails (runAsContext) instead of running as the owner.
const asCallingUser = (run) => run.realtime && (run.onDemand || Number(run.row.runas) === 1);
function runAsUserId(store, run) {
  const callerId = idOf(run.caller?.systemuserid);
  if (!run.realtime) return callerId || definitionOwnerId(store, run.row);
  if (!asCallingUser(run)) return definitionOwnerId(store, run.row);
  return (run.portal && portalApplicationUserId(store)) || idOf(run.user?.systemuserid) || callerId;
}

// The calling user of a standard-model portal write (Learn "Power Pages connectivity to a Microsoft Dataverse": a site
// writes as its application user "# Portals-<site name>", an older site as SYSTEM): the site's observed application user
// (observed.portalApplicationUserId, the user the store stamps on rows the portal writes) when that user exists, else
// null, and the run takes the SYSTEM user the portal write itself runs as (dataverse-records.mjs internalContext).
function portalApplicationUserId(store) {
  const id = idOf(store.observed?.portalApplicationUserId);
  return id && store.tableRows('systemuser').some((row) => sameId(row.systemuserid, id)) ? id : null;
}

const userById = (api, id) =>
  api.principals?.byId?.(id) ?? api.store.tableRows('systemuser').find((row) => sameId(row.systemuserid, id));

// The context of an interpreted run's writes: the run-as user through the records pipeline (privileges checked, as the run's
// own security context). A disabled or missing run-as user fails the run, as a deactivated owner's waiting runs fail.
function runAsContext(api, run) {
  const { store } = api;
  const userId = runAsUserId(store, run);
  const user = userById(api, userId);
  if (!user || user.isdisabled === true)
    throw failure(`The classic workflow's run-as user ${userId || '(none)'} is not available.`);
  const onBehalf =
    asCallingUser(run) && run.caller?.systemuserid && !sameId(run.caller.systemuserid, userId)
      ? userById(api, idOf(run.caller.systemuserid))
      : null;
  return organizationPrincipalContext(store, user, onBehalf ? { caller: onBehalf } : {});
}

const storedRowOf = (store, mapping, id) => {
  const rows = store.tableRows(mapping.logicalName);
  return rows[store.rowIndex(mapping, rows, id)] ?? null;
};

// One interpreted run (classic-workflow-xaml.mjs) over the primary row as stored now (the trigger's row when it is gone, as for
// a delete). Each write gets its own copy of the run-as context: the record hooks key per-write state on the context object.
function* interpretXaml(api, config, run, program, trace) {
  const { store } = api;
  const context = runAsContext(api, run);
  const write = () => ({ ...context });
  // A real-time run inside a portal call: its writes keep that call's IsPortalsClientCall and PortalsContactId at their
  // depth (hosted F2 state 0, s0a/s0b workflow.json execute:realtime); a background run's job does not (false, zero GUID).
  const portalWrite =
    run.realtime && run.portalCall ? { writeOptions: { inheritedPortalCall: run.portalCall } } : undefined;
  // A synchronous run writes on the synchronous record pipeline, as a synchronous SDK write does.
  const written = (operation, entity, call) => {
    stepDepth(store);
    if (!run.synchronous) return call(portalWrite);
    const deferred = [];
    const row = call({ ...portalWrite, sync: true, deferred });
    reportDeferredEffects(deferred, { entity, operation, diagnostic: config.diagnostic });
    return row;
  };
  // An unbound process action has no primary row.
  const primary = run.target && store.resolveMapping(run.target.logicalName);
  const known = (table) => {
    try {
      return Boolean(store.resolveMapping(table));
    } catch {
      return false;
    }
  };
  const stored = primary && storedRowOf(store, primary, bare(run.target.id));
  // A waiting run resumes against the record as it is now; a record deleted meanwhile ends the job Canceled (local model).
  if (run.resume && !stored) throw canceled('The record this workflow waits on no longer exists.');
  const host = {
    primary: primary && {
      logicalName: primary.logicalName,
      id: bare(run.target.id),
      row: stored ?? run.target.row,
    },
    arguments: run.arguments,
    // The store's runtime clock, which the committed-job runner also reads for postponeuntil.
    now: () => clockFunction(store.clock ?? systemClock)(),
    idColumn: (table) => store.resolveMapping(table).idColumn,
    hasTable: known,
    read: (table, id) => {
      const mapping = store.resolveMapping(table);
      const row = storedRowOf(store, mapping, id);
      if (row)
        api.principals.authorize({
          user: context.user,
          entity: mapping.logicalName,
          operation: 'read',
          row,
          mapping,
        });
      return row;
    },
    trace,
  };
  const writes = {
    create: (table, data) =>
      written('create', table, (options) => api.records.createInternal(write(), table, data, options)),
    update: (table, id, data) =>
      written('update', table, (options) => api.records.updateInternal(write(), table, id, data, options)),
    ...workflowActivities(api, config, run, context, trace, portalWrite),
    startChild: (request) => drivePluginIo(childSteps(api, config, run, context, request)),
  };
  // A failing step of a background run suspends or ends its job, which keeps the writes of the earlier steps: what the
  // failing one wrote is undone alone. A real-time run rolls back with the request.
  for (const [name, call] of Object.entries(writes))
    host[name] = run.realtime ? call : (...args) => store.sdkMutationAsync(async () => call(...args), { joined: true });
  try {
    const work = runClassicWorkflow(program, host, {
      resume: run.resume ?? null,
      suspendOnFailure: !run.realtime,
      synchronous: run.synchronous,
    });
    return yield* awaitPluginIo(work);
  } catch (error) {
    // A real-time run's failing step refuses the triggering write with 0x80040265 and the step's own message.
    if (run.realtime) throw native('0x80040265', error.message);
    throw error;
  }
}

// The program of a process action, or why its steps are not run.
const ENTITY_ARGUMENTS = new Set([3, 4]); // Entity and EntityCollection have no form in the interpreter
function actionProgram(store, config, { row, specs, target, synchronous }) {
  const { program, unsupported } = xamlOf(row);
  if (!program) return { unsupported };
  const entity = specs.find((spec) => ENTITY_ARGUMENTS.has(spec.type) && usesVariable(program, spec.uniquename));
  if (entity) return { unsupported: `A step uses the argument ${entity.uniquename}, which holds rows.` };
  if (program.waits) return { unsupported: 'A process action cannot use wait conditions or Postpone.' };
  if (!target && program.activities.length)
    return { unsupported: 'A custom workflow activity needs the record of a bound action.' };
  const reason = unsupportedActivity(store, config, program);
  return { program, unsupported: reason ?? (synchronous ? waitingStep(store, config, program) : null) };
}

// Why a synchronous SDK call cannot run a program: a step that answers later. Sending an e-mail stores its bytes, and a
// pack handler of a real-time child workflow is asynchronous.
function waitingStep(store, config, program, seen = new Set()) {
  if (stepsOfKind(program, 'email').length) return 'A synchronous SDK call cannot run a step that sends an e-mail.';
  for (const { workflowId } of stepsOfKind(program, 'child')) {
    const child = workflowRow(store, workflowId);
    if (!child || Number(child.mode) !== 1 || seen.has(workflowId)) continue;
    seen.add(workflowId);
    const choice = classicChoice(config, child, store);
    if (choice.mode === 'handler')
      return `A synchronous SDK call cannot run the pack handler of the child workflow ${workflowId}.`;
    const reason = choice.program && waitingStep(store, config, choice.program, seen);
    if (reason) return reason;
  }
  return null;
}

/**
 * The designer steps of a custom process action, its main operation. Learn "Use Custom Process Actions with code": the
 * real-time workflow of the action runs in the main operation stage; "Create a custom process action": always as the calling
 * user. Answers { unsupported } when a step is outside the interpreted subset, else { run }, which runs the steps and answers
 * the output arguments they set (synchronous: at once, for a synchronous SDK call; else it may answer a promise).
 */
function processActionSteps(api, config, { workflowId, specs, outputs, target, synchronous }) {
  const row = workflowRow(api.store, workflowId);
  const { program, unsupported } = actionProgram(api.store, config, {
    row,
    specs: [...specs, ...outputs],
    target,
    synchronous,
  });
  if (unsupported || !program) return { unsupported };
  function* steps({ inputs, user, caller, portalCall }) {
    const values = new Map([...specs, ...outputs].map(({ uniquename: name }) => [name, inputs[name] ?? null]));
    const work = runClassic(api, config, {
      row: { ...row, mode: 1, runas: 1 },
      choice: { mode: 'xaml', program },
      target,
      regarding: target,
      user,
      caller,
      inputs,
      arguments: values,
      realtime: true,
      synchronous,
      ...(portalCall && { portal: true, portalCall }),
    });
    yield* awaitPluginIo(work);
    const set = outputs.map(({ uniquename: name }) => [name, values.get(name)]);
    return Object.fromEntries(set.filter(([, value]) => value !== null && value !== undefined));
  }
  return { run: (call) => drivePluginIo(steps(call)) };
}

// Start child workflow (Learn "Configure real-time workflow stages and steps": it starts a workflow configured as a child;
// Learn "Create real-time workflows": the activities of a workflow and its child workflows, except asynchronous ones, are
// part of a single transaction, and asynchronous child workflows are queued and execute in a separate transaction).
// The child is an activated classic definition marked as a child (subprocess) for the row's table. A real-time child runs
// now, inside the parent's transaction and flow chain (its failure fails the parent's step); its calling user is the
// parent's run-as user. A background child is a Ready job staged in the parent's transaction, so it commits or rolls back
// with the parent's writes, and queued once that transaction commits; it runs as the child definition's owner, as an
// event-started job does. Local model: the refusal of a missing, inactive or non-child definition is not hosted-checked.
function* childSteps(api, config, run, context, { workflowId, table, id }) {
  const { store } = api;
  const depth = stepDepth(store);
  const definition = workflowRow(store, workflowId);
  if (
    !definition ||
    Number(definition.type) !== TYPE.definition ||
    Number(definition.category) !== CATEGORY_WORKFLOW ||
    Number(definition.statecode) !== STATE_ACTIVATED ||
    !definition.subprocess
  )
    throw failure(`StartChildWorkflow: workflow ${workflowId} is not an activated child workflow.`);
  const mapping = store.resolveMapping(table);
  if (String(definition.primaryentity ?? '').toLowerCase() !== mapping.logicalName)
    throw failure(`StartChildWorkflow: workflow ${workflowId} does not run on ${mapping.logicalName} rows.`);
  const row = storedRowOf(store, mapping, bare(id));
  if (!row) throw failure(`StartChildWorkflow: ${mapping.logicalName}(${bare(id)}) does not exist.`);
  if (Number(definition.mode) === 1) {
    const work = runClassic(api, config, {
      row: definition,
      synchronous: run.synchronous,
      target: { logicalName: mapping.logicalName, id: bare(id), row },
      caller: run.caller,
      user: context.user,
      inputs: {},
      regarding: { logicalName: mapping.logicalName, id: bare(id) },
      messageName: EXECUTE_MESSAGE,
      realtime: true,
      ...(run.realtime && run.portal ? { portal: run.portal } : {}),
      ...(run.realtime && run.portalCall ? { portalCall: run.portalCall } : {}),
    });
    yield* awaitPluginIo(work);
    return { queued: false };
  }
  const callerId = definitionOwnerId(store, definition);
  const activation = activationOf(store, definition.workflowid);
  const systemUser = systemUserId(store);
  const start = stageCommittedJobs(store, {
    kind: JOB_KIND,
    entries: [
      {
        definitionId: bare(definition.workflowid),
        callerId,
        chain: store.flowChain ?? null,
        depth,
        event: { entity: mapping.logicalName, row: cloneStateData(row), operation: 'execute' },
        columns: {
          name: definition.name,
          operationtype: JOB_TYPE,
          regardingobjectid: lookup(mapping.logicalName, bare(id)),
          primaryentitytype: mapping.logicalName,
          workflowactivationid: activation ? lookup('workflow', activation.workflowid) : null,
          ...chainColumns(depth, store.flowChain.correlationId),
          ...ownerColumns(store, { id: callerId, logical_name: 'systemuser' }),
          ...(systemUser ? { createdby: lookup('systemuser', systemUser) } : {}),
        },
      },
    ],
  });
  if (store.inTransaction()) store.onCommit(start);
  else start();
  return { queued: true };
}

// ---- Waiting runs (Learn "Configure workflow stages and steps": a wait condition pauses a background workflow until its
// criteria are met and it starts again automatically; parallel wait branches with a timeout; SDK Postpone). The job row is
// Suspended (1) / Waiting (10), with postponeuntil for a timeout; its committed-job payload keeps the run's snapshot
// (classic-workflow-xaml.mjs) and the wait kind. The committed-job runner turns a timed row Ready at its postponeuntil, and
// a later committed write of the record wakes a condition wait (wakeWaitingRuns): the run continues at its wait, which reads
// the record again and waits once more when no condition holds yet.
const encodeSnapshot = (snapshot) => v8.serialize(snapshot).toString('base64');
const decodeSnapshot = (text) => v8.deserialize(Buffer.from(text, 'base64'));
const WAITING_STATE = { statecode: 1, statuscode: 10 };

// A suspended job continues with the steps its run started with, whatever is published in between, also after its
// definition was deactivated or deleted (hosted, two captures). The job names the XAML by its hash (payload.definition) and
// the text is kept once in state.dataverse.workflowDefinitions, however many jobs wait on it, until no unfinished job names it.
const definitionKey = (xaml) => createHash('sha256').update(String(xaml)).digest('hex');
const suspendedPayload = (payload, { started }) => ({
  ...payload,
  definition: definitionKey(started.xaml),
  asyncautodelete: started.asyncautodelete,
});
const keptDefinition = (store, key) => store.state.dataverse?.workflowDefinitions?.[key] ?? null;
function keepDefinition(store, { started: { xaml } }) {
  const key = definitionKey(xaml);
  if (keptDefinition(store, key)) return;
  releaseDefinitions(store);
  store.state.dataverse ??= {};
  store.state.dataverse.workflowDefinitions ??= {};
  store.state.dataverse.workflowDefinitions[key] = { xaml };
}
function releaseDefinitions(store) {
  const kept = store.state.dataverse?.workflowDefinitions;
  if (!kept) return;
  const unfinished = rowsOf(store, 'asyncoperation').filter(
    (row) => row.operationtype === JOB_TYPE && row.statecode !== 3 && typeof row.data === 'string',
  );
  for (const key of Object.keys(kept)) if (!unfinished.some((row) => row.data.includes(key))) delete kept[key];
}
// The definition row a background job runs: the current one, with the steps and options of its start for a job that was
// suspended. A job that did not run yet names no steps: it takes the current ones, and has none (null) once its definition
// is deleted.
function jobDefinition(store, payload, jobName) {
  const definition = workflowRow(store, payload.definitionId);
  if (!payload.definition) return definition;
  let steps = keptDefinition(store, payload.definition);
  if (!steps && definition?.xaml && definitionKey(definition.xaml) === payload.definition) steps = definition;
  if (!steps) return null;
  // A definition that became real-time meanwhile still ends its background jobs.
  const deleted = {
    workflowid: payload.definitionId,
    name: jobName,
    owninguser: lookup('systemuser', payload.callerId),
  };
  const row = { ...(definition ?? deleted), xaml: steps.xaml, asyncautodelete: payload.asyncautodelete, mode: 0 };
  parsedXaml.set(row, { xaml: row.xaml, parsed: xamlOf(steps) });
  return row;
}

// The job of a succeeded run whose workflow deletes completed jobs (asyncautodelete) goes with the step logs it wrote before
// a wait. A failed, canceled or waiting job stays.
function removeSucceededJob(store, id) {
  const { rows, index } = liveJob(store, id);
  if (index < 0) return;
  store.removeRow('asyncoperation', rows, index);
  const logs = rowsOf(store, 'workflowlog');
  for (let log = logs.length - 1; log >= 0; log -= 1)
    if (sameId(lookupId(logs[log].asyncoperationid), id)) store.removeRow('workflowlog', logs, log);
}

// The row values of a run that suspended: Suspended/Waiting, the timeout, and the payload that resumes it.
function waitingPatch(api, payload, waiting) {
  const until = waiting.wait.until;
  return {
    ...WAITING_STATE,
    // A condition wait has no time: the job waits until 9999-12-30 (summary-F6 OPS-01d). A Postpone's time is local.
    postponeuntil: Number.isFinite(until) ? new Date(until).toISOString() : WAIT_FOREVER,
    message: null,
    data: JSON.stringify({
      ...payload,
      attempts: 0,
      wait: waiting.wait.kind,
      columns: waiting.wait.columns ?? [],
      resume: encodeSnapshot(waiting.snapshot),
    }),
  };
}

// The plug-in trace of a job whose step failed.
function failedStepMessage(failed, text) {
  const step = failed.logs.find((entry) => entry.status === LOG_STATUS.failed && entry.activityname);
  const name = step?.activityname?.replace(/_step$/, '') ?? 'WorkflowStep0';
  return `Plugin Trace:\r\n\r\n[${name}]\r\n\r\nError Message:\r\n\r\n${text}`;
}
// A failing step suspends its job, unless a loop or the exception of a plug-in failed it: these end the job Failed. Hosted, two
// captures each, of the loop and of an InvalidPluginExecutionException (0x80040265); another exception of a plug-in
// (0x80040224) is taken to end it too.
const PLUGIN_EXCEPTION = '0x80040265';
const JOB_ENDING_CODES = new Set([LOOP_CODE, PLUGIN_EXCEPTION, '0x80040224']);
const endsJob = (failed) => JOB_ENDING_CODES.has(failed?.error?.details?.innerCode);
// The message of such a job names the exception; the platform's stack trace after it is not reproduced.
function endedJobMessage({ error, ...failed }) {
  const { innerCode, sourceException } = error.details;
  let type = sourceException?.type;
  if (innerCode === LOOP_CODE)
    type = 'System.ServiceModel.FaultException`1[Microsoft.Xrm.Sdk.OrganizationServiceFault]';
  if (innerCode === PLUGIN_EXCEPTION) type = 'Microsoft.Xrm.Sdk.InvalidPluginExecutionException';
  return failedStepMessage(failed, type ? `${type}: ${error.message}` : error.message);
}

// A background run whose step failed (summary-F6 OPS-01d): the job is Suspended / Waiting with error code 0x80044331, the
// step's message as friendlymessage and in the plug-in trace of message, wait-until 9999-12-30; a Resume retries the step.
function failedPatch(payload, failed) {
  const message = String(failed.error?.message ?? failed.error);
  return {
    ...WAITING_STATE,
    postponeuntil: WAIT_FOREVER,
    errorcode: FAILED_STEP_CODE,
    friendlymessage: message,
    message: failedStepMessage(failed, message),
    data: JSON.stringify({
      ...payload,
      attempts: 0,
      wait: 'failure',
      columns: [],
      resume: encodeSnapshot(failed.snapshot),
    }),
  };
}

// A committed write of a record wakes the condition waits on it (inside the committing transaction).
// A committed write of a record wakes the condition waits on it that read a column it wrote (summary-F6 OPS-01d: a write
// of another column, or the clock passing a time the condition compares, does not wake it). A delete wakes every wait on
// the record (local model): the run then ends Canceled.
function wakeWaitingRuns(store, events) {
  const touched = events
    .filter((event) => !event.messageEvent && event.entity !== 'asyncoperation' && event.row)
    .map((event) => {
      try {
        const mapping = store.resolveMapping(event.entity);
        const changed =
          event.operation === 'delete'
            ? null
            : new Set((event.submittedAttributes ?? []).map((name) => String(name).toLowerCase()));
        return { entity: mapping.logicalName, id: bare(event.row[mapping.idColumn]), changed };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  if (!touched.length) return null;
  // A Suspended row names its wait's columns; a Locked one (a run in progress) may be about to wait on any wait of its
  // definition: wake() keeps it pending.
  const columnsOf = (row, payload) => {
    // A designer Timeout wait also names the columns its branches read: a write of one (the parallel branch's condition, or
    // the due date itself) wakes it before its time (summary-F6 DATA-04c2, OPS-01d). A Postpone names none.
    if (row.statecode === 1) return ['condition', 'timeout'].includes(payload.wait) ? (payload.columns ?? []) : [];
    const steps = keptDefinition(store, payload.definition) ?? workflowRow(store, payload.definitionId) ?? {};
    return xamlOf(steps).program?.waitColumns ?? [];
  };
  return committedJobs(store).wake((row, payload) => {
    if (payload.kind !== JOB_KIND) return false;
    const columns = columnsOf(row, payload);
    if (!columns.length) return false;
    return touched.some(
      (record) =>
        record.entity === row.primaryentitytype &&
        record.id === lookupId(row.regardingobjectid) &&
        (record.changed === null || columns.some((column) => record.changed.has(column))),
    );
  });
}

// workflowlog row (a background run is also linked to its asyncoperation). Skipped for a successful async-autodelete run.
function writeLog(store, api, run, { status, message = null, error = null, startedon }) {
  if (run.row.asyncautodelete && status === LOG_STATUS.succeeded) return;
  store.insertRow('workflowlog', rowsOf(store, 'workflowlog'), {
    workflowlogid: (api.ids ?? systemIds).uuid(),
    asyncoperationid: run.jobId ? lookup('asyncoperation', run.jobId) : null,
    status,
    stepname: 'Simulator',
    startedon,
    completedon: stampOf(api),
    regardingobjectid: run.regarding ? lookup(run.regarding.logicalName, run.regarding.id) : null,
    regardingobjecttypecode: run.regarding?.logicalName ?? null,
    message,
    ...(error ? { errorcode: errorNumber(error), errortext: error.message } : {}),
  });
}

// processsession row (Completed / Failed) for a real-time failure whose workflow asks for its log on failure
// (syncworkflowlogonfailure).
function writeProcessSession(store, api, run, error) {
  store.insertRow('processsession', rowsOf(store, 'processsession'), {
    processsessionid: (api.ids ?? systemIds).uuid(),
    name: run.row.name,
    stepname: 'Simulator',
    processid: lookup('workflow', bare(run.row.workflowid)),
    regardingobjectid: run.regarding ? lookup(run.regarding.logicalName, run.regarding.id) : null,
    regardingobjecttypecode: run.regarding?.logicalName ?? null,
    statecode: 1,
    statuscode: 6,
    errorcode: errorNumber(error),
    comments: error.message,
    startedon: stampOf(api),
    completedon: stampOf(api),
  });
}

// One workflow span per run (docs/design/tracing.md), nested where it runs: a background run runs inside its job span (the
// system job's, committed-work.mjs runJob, or the committed job's, committed-work.mjs traceJob), which is parented by the
// span that queued it. The run's result (the workflow message, or the cloud flow run) is the span output.
function tracedRun(api, run, work, { cloud = false } = {}) {
  const traces = api.store.traces;
  if (!traces?.enabled) return work();
  return traces.wrap(
    {
      kind: 'workflow',
      name: run.row?.name ?? bare(run.row?.workflowid),
      module: cloud ? 'flows' : 'dataverse',
      operation: 'run',
      entity: run.regarding?.logicalName ?? run.target?.logicalName ?? null,
      recordId: run.regarding?.id ?? run.target?.id ?? null,
      attributes: {
        workflowId: bare(run.row?.workflowid),
        processId: bare(run.row?.workflowid),
        processName: run.row?.name ?? null,
        cloud,
        realtime: run.realtime === true,
        jobId: run.jobId ?? null,
      },
      input: () => ({ target: run.target?.row ?? null, inputs: run.inputs ?? {} }),
    },
    async (span) => {
      const result = await work();
      // A background run whose step failed returns: its job waits, or ends Failed.
      if (run.failed) span.fail(run.failed.error);
      span.output(() => (cloud ? result : { message: result ?? null }));
      return result;
    },
  );
}

// One run, atomic: the handler's writes commit or roll back with it. A failed run records its log outside the rolled-back work.
async function attempt(api, config, run, prepare, verify) {
  const atomic = (fn) => api.change(() => api.runAtomic(fn));
  const execute = async () => {
    verify?.();
    const outcome = await runClassic(api, config, run);
    verify?.();
    return outcome;
  };
  let outcome;
  try {
    if (prepare)
      outcome = await atomic(async () => {
        run = await prepare();
        return tracedRun(api, run, execute);
      });
    else outcome = await tracedRun(api, run, () => atomic(execute));
  } catch (error_) {
    if (!run) throw error_;
    // A simulator source publication that overlapped the run (HTTP 409) is not a workflow failure: the run is refused and
    // rolled back with its own error, and leaves no log or process session.
    if (error_?.code === 'SourceRefreshConflict') throw error_;
    const error = run.realtime ? realtimeFailure(error_) : error_;
    const choice = classicChoice(config, run.row, api.store);
    // A real-time interpreted run leaves no log row; its failure rolls back with the write (summary-F6 OPS-01d).
    const logged = choice.mode === 'handler' || choice.mode === 'mock' || (choice.mode === 'xaml' && !run.realtime);
    if (logged || (run.realtime && run.row.syncworkflowlogonfailure)) {
      await api.change(() =>
        api.store.transact(() => {
          if (logged)
            writeLog(api.store, api, run, {
              status: LOG_STATUS.failed,
              message: error.message,
              error,
              startedon: stampOf(api),
            });
          if (run.realtime && run.row.syncworkflowlogonfailure) writeProcessSession(api.store, api, run, error);
        }),
      );
    }
    throw error;
  }
  // A background Stop workflow with status Canceled (stopCanceled): its earlier writes have committed; the job ends Canceled.
  if (run?.stopped) throw canceled(run.stopped.message ?? STOP_CANCELED_MESSAGE);
  return outcome;
}

// A cloud flow run: its exported definition through the flow runtime, under the flow's local choice (exported, mock, or none).
function runCloudFlow(api, config, run) {
  const flow = config.cloudFlow?.(bare(run.row.workflowid)) ?? { mode: 'placeholder' };
  if (flow.mode === 'mock') {
    if (flow.status === JOB_STATUS.failed) throw failure('Simulator: the mock cloud flow failed.');
    return null;
  }
  if (flow.mode !== 'exported' || !flow.definition) throw canceled(PLACEHOLDER_CANCEL);
  const input = { ...cloneStateData(run.target.row), SdkMessage: 'Update' }; // the message the flow receives is a guess
  // Connector actions go through the host's connector runtime and the flow's own connection references. With the host's
  // run store (api.flowRuns) the run is a tracked flowrun that can wait and resume (flow-runtime.mjs runTrackedFlow).
  // The flowrun triggertype text of an ExecuteWorkflow run is a guess.
  return runTrackedFlow({
    runs: api.flowRuns ?? null,
    processId: bare(run.row.workflowid),
    name: flow.name ?? run.row.name ?? null,
    trigger: 'ExecuteWorkflow',
    commit: (fn) => api.change(() => api.store.transact(async () => await fn(), { cloneResult: false, tracked: true })),
    definition: flow.definition,
    input,
    store: api.store,
    serviceProfile: flow.serviceProfile,
    steps: flow.steps,
    connectors: flow.connectors,
    connectionReferences: flow.connectionReferences,
    secrets: flow.secrets,
    diagnostic: (entry) => config.diagnostic?.({ ...entry, workflowId: bare(run.row.workflowid) }),
  });
}

// ---- ExecuteWorkflow

// The InputArguments collection as a plain object of key to value; the native item shape is a guess.
const inputsOf = (value) =>
  Object.fromEntries(
    (Array.isArray(value) ? value : [])
      .map((item) => [item?.Key ?? item?.key ?? '', item?.Value ?? item?.value ?? null])
      .filter(([key]) => key),
  );

// The cloud flow trigger's declared input names (none for a Dataverse trigger, which takes the row).
const cloudInputNames = (definition) =>
  Object.keys(Object.values(definition?.triggers ?? {})[0]?.inputs?.schema?.properties ?? {});

function executionWorkflow(api, c, workflowId) {
  const { store } = api;
  api.principals.authorize({
    user: c.user,
    entity: 'workflow',
    operation: 'read',
    mapping: store.resolveMapping('workflow'),
  });
  let row = workflowRow(store, workflowId);
  if (!row) throw native('0x8006040b', 'Workflow does not exist.');
  if (Number(row.type) === TYPE.activation) row = workflowRow(store, lookupId(row.parentworkflowid));
  if (!row) throw native('0x8006040b', 'Workflow does not exist.');
  const category = Number(row.category);
  const realtime = category === CATEGORY_WORKFLOW && Number(row.mode) === 1;
  const name = row.name;
  if (category === CATEGORY_WORKFLOW) {
    if (Number(row.statecode) !== STATE_ACTIVATED) throw native('0x80045047', 'Workflow must be in Published state.');
    assertTriggerableTable(store, row);
    if (!row.ondemand && !row.subprocess)
      throw native('0x80045046', 'Workflow must be marked as on-demand or child workflow.');
  } else if (category === CATEGORY_MODERN_FLOW) {
    if (!row.ondemand)
      throw native('0x80060479', `Cannot execute Modern Flow '${name}' because it is not marked as on-demand.`);
  } else {
    throw native('0x8006040a', 'Invalid workflow or workflow does not exist.');
  }
  return { row, category, realtime, name };
}

function executionTarget(api, c, row, entityId) {
  const { store } = api;
  if (entityId === undefined || entityId === null || entityId === '') throw invalid('EntityId is required.');
  const primary = store.resolveMapping(row.primaryentity);
  api.principals.authorize({ user: c.user, entity: primary.logicalName, operation: 'read', mapping: primary });
  const target = isGuid(bare(entityId)) ? store.get(primary.logicalName, bare(entityId), c.identity) : null;
  if (!target)
    throw new DataError(`${primary.logicalName} With Id = ${bare(entityId)} Does Not Exist`, 404, 'NotFound', {
      id: bare(entityId),
    });
  return { target, regarding: { logicalName: primary.logicalName, id: bare(entityId) } };
}

async function portalListRun(api, config, { workflowId, entity, recordId, authorize, principal }) {
  // The selected row, workflow definition and caller are resolved in the same transaction as the handler.
  const c = await principal(await authorize());
  const { row, realtime } = executionWorkflow(api, c, workflowId);
  // A workflow of another table looks the record up in its own table: the platform answers 500 with the Dataverse
  // message (captured, paqvilo-developer hosted-f2 summary-F2 OPS-01f); nothing runs.
  if (bare(row.primaryentity) !== entity)
    throw new DataError(
      `Entity '${bare(row.primaryentity)}' With Id = ${recordId} Does Not Exist`,
      500,
      'WorkflowRecordNotFound',
    );
  if (!realtime || !row.ondemand || classicChoice(config, row, api.store).mode !== 'handler')
    throw new DataError(
      'A portal list requires an on-demand real-time classic workflow with a trusted local handler for its table.',
      501,
      'WorkflowUnsupported',
    );
  return portalWorkflowExecution(api, c, row, recordId);
}

// The portal call a real-time run runs inside: the visitor's contact and the site's host application user as caller, or
// null outside a portal call.
function workflowPortalCall(store, c) {
  const contactId = c.portal === true ? (c.identity?.contactId ?? null) : null;
  return contactId ? { contactId: bare(contactId), callerUserId: portalCallerUserId(store, c.identity) } : null;
}

function portalWorkflowExecution(api, c, row, recordId) {
  const { target, regarding } = executionTarget(api, c, row, recordId);
  return {
    row,
    target: { logicalName: regarding.logicalName, id: regarding.id, row: target },
    caller: c.caller,
    inputs: {},
    regarding,
    realtime: true,
    jobId: null,
  };
}

function isPortalFormWorkflow(value, entity) {
  return (
    Number(value?.type) === TYPE.definition &&
    Number(value.category) === CATEGORY_WORKFLOW &&
    Number(value.mode) === 1 &&
    value.ondemand === true &&
    bare(value.primaryentity) === entity
  );
}

function portalFormWorkflow(store, config, workflowId, entity) {
  const source = workflowBypassFacts.get(store)?.get(workflowId);
  if (!isPortalFormWorkflow(source, entity)) return null;
  const row = workflowRow(store, workflowId);
  const handler = config.handlers?.get(workflowId);
  if (!isPortalFormWorkflow(row, entity) || Number(row.statecode) !== STATE_ACTIVATED || !handler) return null;
  return classicChoice(config, row, store).handler === handler ? row : null;
}

async function portalFormRun(api, config, { authorize, principal }) {
  const { workflowId, entity, recordId, identity } = await authorize();
  const c = await principal(identity);
  if (!portalFormWorkflow(api.store, config, workflowId, entity))
    throw new DataError(
      'A Basic Form workflow requires an exported, published, on-demand real-time workflow with a trusted handler for its ID.',
      501,
      'WorkflowUnsupported',
    );
  const { row } = executionWorkflow(api, c, workflowId);
  return portalWorkflowExecution(api, c, row, recordId);
}

function portalInvitationWorkflow(store, config, workflowId) {
  const row = isGuid(workflowId) ? workflowRow(store, workflowId) : null;
  const handler = config.handlers?.get(workflowId);
  if (
    !row ||
    Number(row.type) !== TYPE.definition ||
    Number(row.category) !== CATEGORY_WORKFLOW ||
    Number(row.statecode) !== STATE_ACTIVATED ||
    ![0, 1].includes(Number(row.mode)) ||
    !row.ondemand ||
    bare(row.primaryentity) !== 'contact' ||
    !handler ||
    classicChoice(config, row, store).handler !== handler
  )
    return null;
  return row;
}

/**
 * Start a qualifying contact workflow for a committed invitation redemption, as the platform's redemption does after it
 * has saved (hosted session F4 AUTH-05d): a background workflow becomes a system job owned by the caller, a real-time one
 * runs in its own transaction. A failure ends that run (a failed job, or a rejected real-time run with its log) and never
 * the redemption. False when the workflow does not qualify.
 */
async function executePortalInvitationWorkflow(api, config, { workflowId, contactId, principal }) {
  const { store } = api;
  const row = portalInvitationWorkflow(store, config, workflowId);
  if (!row) return false;
  if (store.inTransaction()) throw new TypeError('An invitation workflow starts after its redemption has committed.');
  const c = await principal();
  const { target, regarding } = executionTarget(api, c, row, contactId);
  await startClassicRun(api, config, {
    row,
    target: { ...regarding, row: target },
    caller: c.caller,
    inputs: {},
    regarding,
    realtime: Number(row.mode) === 1,
  });
  return true;
}

function validateModernWorkflow(config, row, name, inputs) {
  const flow = config.cloudFlow?.(bare(row.workflowid));
  const trigger = flow?.definition ? inspectFlowTrigger(flow.definition) : { kind: 'unknown' };
  if (trigger.kind !== 'dataverse') {
    throw native(
      '0x80060476',
      `Modern Flow '${name}' is not valid for ExecuteWorkflow.  Please select a Flow that triggers whenever a Common Data Service entity is created, updated, or deleted.`,
    );
  }
  const allowed = new Set(cloudInputNames(flow.definition));
  const unsupported = Object.keys(inputs).find((key) => !allowed.has(key));
  if (unsupported !== undefined)
    throw native(
      '0x80060480',
      `Cannot execute Modern Flow '${name}' because '${unsupported}' is not a supported input argument.`,
    );
}

/** ExecuteWorkflow: validates in the documented order, then starts the run. Returns the Web API body for the asyncoperation id. */
async function executeWorkflow(api, config, c, workflowId, body = {}) {
  api.store.noteOutsideEffect?.({ projectCode: true });
  const { row, category, realtime, name } = executionWorkflow(api, c, workflowId);
  const entityId = body?.EntityId;
  const { target, regarding } = executionTarget(api, c, row, entityId);
  const inputs = inputsOf(body.InputArguments);
  const caller = c.caller;
  if (category === CATEGORY_MODERN_FLOW) {
    validateModernWorkflow(config, row, name, inputs);
    const jobId = await api.systemJob(
      {
        name,
        operationtype: JOB_TYPE,
        callerId: caller.systemuserid,
        columns: {
          regardingobjectid: lookup(regarding.logicalName, regarding.id),
          primaryentitytype: regarding.logicalName,
        },
      },
      () =>
        tracedRun(
          api,
          { row, regarding },
          () => runCloudFlow(api, config, { row, target: { row: target }, caller, inputs }),
          { cloud: true },
        ),
    );
    return {
      status: 200,
      body: { '@odata.context': contextUrl(c.origin, c.version, 'asyncoperations/$entity'), asyncoperationid: jobId },
    };
  }
  const jobId = await startClassicRun(api, config, {
    row,
    target: { logicalName: regarding.logicalName, id: regarding.id, row: target },
    // The impersonated user starts the workflow: a background job is that user's alone, a real-time run writes on behalf of
    // the user who sent the request.
    caller: realtime ? caller : (c.user ?? caller),
    user: c.user,
    inputs,
    regarding,
    realtime,
  });
  // A real-time run has no job to answer (hosted, two captures).
  if (!jobId) return { status: 204 };
  return {
    status: 200,
    body: { '@odata.context': contextUrl(c.origin, c.version, 'asyncoperations/$entity'), asyncoperationid: jobId },
  };
}

// An on-demand classic run: a real-time run completes now (null); a background run becomes a system job owned by the caller
// whose work runs on a later tick, after the job id is assigned (its id).
async function startClassicRun(api, config, run) {
  const { store } = api;
  run = { ...run, messageName: EXECUTE_MESSAGE, onDemand: true };
  if (run.realtime) {
    await attempt(api, config, { ...run, jobId: null });
    return null;
  }
  const correlationId = currentRequest()?.correlationId ?? (api.ids ?? systemIds).uuid();
  const activation = activationOf(store, run.row.workflowid);
  const systemUser = systemUserId(store);
  const depth = pluginOperationDepth(store);
  let jobId = null;
  jobId = await api.systemJob(
    {
      name: run.row.name,
      operationtype: JOB_TYPE,
      callerId: run.caller.systemuserid,
      ...(run.row.asyncautodelete ? { removeSucceeded: (id) => removeSucceededJob(store, id) } : {}),
      columns: {
        regardingobjectid: lookup(run.regarding.logicalName, run.regarding.id),
        primaryentitytype: run.regarding.logicalName,
        workflowactivationid: activation ? lookup('workflow', activation.workflowid) : null,
        ...chainColumns(depth, correlationId),
        // An ExecuteWorkflow job is owned by its caller and created by SYSTEM (hosted session F4, invitation-send-*).
        ...(systemUser ? { createdby: lookup('systemuser', systemUser) } : {}),
      },
    },
    inRunContext(store, currentRequest()?.correlationId, run.caller, async () => {
      const started = { ...run, jobId, depth, correlationId };
      const message = await attempt(api, config, started);
      // The earlier writes of the run have committed; the error ends the job Failed.
      if (endsJob(started.failed))
        throw Object.assign(started.failed.error, { jobMessage: endedJobMessage(started.failed) });
      if (started.waiting || started.failed)
        await handOverWaitingRun(api, started, currentRequest()?.correlationId ?? null);
      return message;
    }),
  );
  return jobId;
}

// An on-demand run (an ExecuteWorkflow system job, dataverse-async.mjs) that suspended: its row takes the committed-job
// payload of a background run and the Pausing status, which the system job ends as Suspended/Waiting; from then on the
// committed-job runner wakes and resumes it as any waiting background run.
async function handOverWaitingRun(api, run, correlationId) {
  const { store } = api;
  const event = {
    entity: run.target.logicalName,
    operation: 'execute',
    row: run.target.row,
    correlationId,
  };
  const payload = suspendedPayload(
    {
      kind: JOB_KIND,
      definitionId: bare(run.row.workflowid),
      callerId: run.caller?.systemuserid ?? null,
      chain: null,
      depth: run.depth,
      inputs: run.inputs ?? {},
      event: encodeEvent(event),
    },
    run,
  );
  // A failed step hands over as a waiting job too (failedPatch): Suspended / Waiting with its error.
  // The system job ends the row Suspended / Waiting itself (from Pausing); only the other columns are written here.
  const columns = run.failed ? failedPatch(payload, run.failed) : waitingPatch(api, payload, run.waiting);
  delete columns.statecode;
  delete columns.statuscode;
  await api.change(() =>
    store.transact(
      () => {
        const { rows, index } = liveJob(store, run.jobId);
        if (index < 0) return;
        keepDefinition(store, run);
        Object.assign(rows[index], { ...columns, statuscode: PAUSING_STATUS });
      },
      { tracked: true },
    ),
  );
  committedJobs(store).watch(run.jobId);
}
const PAUSING_STATUS = 21; // asyncoperation Locked / Pausing: the system job ends it Suspended / Waiting

// ---- CreateWorkflowFromTemplate

// CSDL as the native $metadata has it (bound to workflow, WorkflowName not null, returns workflow).
const TEMPLATE_CSDL = `<Action Name="CreateWorkflowFromTemplate" IsBound="true">
  <Parameter Name="entity" Type="mscrm.workflow" />
  <Parameter Name="WorkflowName" Type="Edm.String" Nullable="false" />
  <ReturnType Type="mscrm.workflow" />
</Action>`;

// A new Draft definition copied from a template row (type 3), named WorkflowName. The XAML or cloud definition is copied as it is.
async function createFromTemplate(api, c) {
  const { store } = api;
  const template = c.target?.row;
  const name = c.body?.WorkflowName;
  if (typeof name !== 'string' || !name) throw invalid('WorkflowName is required.', '0x80040203'); // native message text is a guess
  if (Number(template?.type) !== TYPE.template) throw invalid('Only a workflow template can be copied.', '0x80040203'); // native message text is a guess
  api.principals.authorize({
    user: c.user,
    entity: 'workflow',
    operation: 'create',
    mapping: store.resolveMapping('workflow'),
  });
  const id = (api.ids ?? systemIds).uuid();
  const copy = {
    workflowid: id,
    workflowidunique: (api.ids ?? systemIds).uuid(),
    ...Object.fromEntries(COMMON.map((key) => [key, template[key] ?? null])),
    name,
    type: TYPE.definition,
    statecode: 0,
    statuscode: STATUS.draft,
    activeworkflowid: null,
    ...(template.xaml !== undefined ? { xaml: template.xaml } : {}),
    ...(template.clientdata !== undefined ? { clientdata: template.clientdata } : {}),
  };
  await api.change(() => store.transact(() => store.insertRow('workflow', rowsOf(store, 'workflow'), copy)));
  return {
    status: 200,
    body: {
      '@odata.context': contextUrl(c.origin, c.version, 'workflows/$entity'),
      workflowid: id,
      name,
      statecode: 0,
      statuscode: STATUS.draft,
      type: TYPE.definition,
    },
  };
}

// ---- Triggers

const idOf = (value) => (value === null || value === undefined ? '' : bare(value?.id ?? value));
const lowerNames = (text) =>
  String(text ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);

const systemUserId = (store) =>
  idOf(store.tableRows('systemuser').find((user) => user.fullname === 'SYSTEM')?.systemuserid);

// The user an event-started run acts as: the definition's owner; ownerless definitions use SYSTEM regardless of seed order.
const definitionOwnerId = (store, definition) =>
  idOf(definition.owninguser) || systemUserId(store) || idOf(store.tableRows('systemuser')[0]?.systemuserid);

// The activated classic definitions of a table, whatever their trigger (category 0, type 1, statecode 1). A virtual table's
// definitions never run (virtualTableTarget): each is reported once through `report` and none is returned.
function classicDefinitions(store, entity, report = null) {
  const table = String(entity).toLowerCase();
  const isDefinition = (row) =>
    Number(row.type) === TYPE.definition &&
    Number(row.category) === CATEGORY_WORKFLOW &&
    Number(row.statecode) === STATE_ACTIVATED &&
    String(row.primaryentity ?? '').toLowerCase() === table;
  // Every write asks. Its transaction takes, and copies, the table only when there is a definition to run.
  if (!store.tableRows('workflow', { readOnly: true }).some(isDefinition)) return [];
  const definitions = store.tableRows('workflow').filter(isDefinition);
  if (!virtualTableTarget(store, entity)) return definitions;
  for (const definition of definitions) reportVirtualTarget(store, report, definition);
  return [];
}

// Dataverse never triggers a workflow on a virtual table: EntityMetadata.CanTriggerWorkflow is always false for one
// (Microsoft Learn, "API considerations for virtual tables",
// https://learn.microsoft.com/power-apps/developer/data-platform/virtual-entities/api-considerations-ve). No hosted session
// captured such a definition (F1 captured virtual-table reads only), so Mirage fails closed: a write to the table starts
// no classic run (WORKFLOW_VIRTUAL_TABLE_UNSUPPORTED, once per definition), and publishing or executing a classic definition
// of the table answers 400 WorkflowVirtualTableUnsupported (the native code and wording are a guess).
function virtualTableTarget(store, entity) {
  if (!entity || String(entity).toLowerCase() === 'none') return false;
  const providers = store.recordPipeline?.virtualProviders;
  if (!providers) return false;
  try {
    return Boolean(providers.status(store.resolveMapping(String(entity)).logicalName)?.virtual);
  } catch {
    return false;
  }
}
const virtualTargetReports = new WeakMap();
function reportVirtualTarget(store, report, definition) {
  if (!report) return;
  if (!virtualTargetReports.has(store)) virtualTargetReports.set(store, new Set());
  const seen = virtualTargetReports.get(store);
  const id = bare(definition.workflowid);
  if (seen.has(id)) return;
  seen.add(id);
  report({
    code: 'WORKFLOW_VIRTUAL_TABLE_UNSUPPORTED',
    severity: 'warning',
    workflowId: id,
    table: String(definition.primaryentity).toLowerCase(),
    message: `Classic workflow '${definition.name ?? id}' targets virtual table '${String(definition.primaryentity).toLowerCase()}'; Dataverse does not trigger workflows on virtual tables (CanTriggerWorkflow is false), so it never runs.`,
  });
}
function assertTriggerableTable(store, row) {
  if (Number(row?.category ?? CATEGORY_WORKFLOW) !== CATEGORY_WORKFLOW) return;
  if (!virtualTableTarget(store, row?.primaryentity)) return;
  throw new DataError(
    `Workflows cannot be triggered on virtual table '${String(row.primaryentity).toLowerCase()}'.`,
    400,
    'WorkflowVirtualTableUnsupported',
    { innerCode: '0x80040203' },
  );
}

// create, delete, or an update that submitted one of the trigger's attributes (changed: lower-case names).
function triggerFires(definition, operation, changed) {
  if (operation === 'create') return flag(definition.triggeroncreate);
  if (operation === 'delete') return flag(definition.triggerondelete);
  return (
    operation === 'update' && lowerNames(definition.triggeronupdateattributelist).some((name) => changed.includes(name))
  );
}

// Scope relative to the definition's owner. A seeded definition has no owner columns: its owner is the root business unit.
// A record without owner columns sits in the root business unit too. 1 User, 2 Business Unit, 3 Parent: Child, 4 Organization.
function inScope(store, definition, record) {
  const scope = numeric(definition.scope, 4);
  if (scope === 4) return true;
  const units = store.tableRows('businessunit');
  const root = idOf(units.find((unit) => !idOf(unit.parentbusinessunitid))?.businessunitid);
  const ownerUser = idOf(definition.owninguser);
  const ownerUnit = idOf(definition.owningbusinessunit) || root;
  // A record's user is its owning user; a row written without owner columns is the creator's.
  // ponytail: a later owner change is not seen; add when a record's owner is written by the Web API.
  if (scope === 1) return ownerUser !== '' && (idOf(record.owninguser) || idOf(record.createdby)) === ownerUser;
  const unit = idOf(record.owningbusinessunit) || root;
  if (scope === 2) return unit === ownerUnit;
  // Parent: Child: the owner's unit must lie on the way up from the record's unit.
  let at = unit;
  for (let steps = 0; at && steps <= units.length; steps += 1) {
    if (at === ownerUnit) return true;
    at = idOf(units.find((item) => sameId(item.businessunitid, at))?.parentbusinessunitid);
  }
  return false;
}

// A background classic run gets its own request context: the starting request's correlation as the parent, mode async,
// the run's caller as principal.
const inRunContext = (store, correlationId, principal, fn) => () =>
  runWithRequest(
    createRequestContext({ correlationId: correlationId ?? undefined, clock: store.clock, ids: store.ids }).child({
      mode: 'async',
      principal,
    }),
    fn,
  );

// Background triggers. A committed write (portal or API: the store records both) starts one job per matching definition.
// Selection runs inside the triggering transaction (a data.mjs commit stager): the Ready asyncoperation rows commit or roll
// back with the write, and the store's durable job runner (committed-work.mjs) runs them on a later tick, so the write's
// response never waits. A restart resumes Ready rows; a run whose claim rolls back three times ends Failed.
// The row carries operationtype 10 (Workflow) from staging to completion.
const JOB_KIND = 'workflow';
function workflowLogic(store, definition) {
  const fact = workflowBypassFacts.get(store)?.get(bare(definition.workflowid));
  return {
    ...fact,
    ...definition,
    bypassOwnership:
      projectOwnership(store.observed?.businessLogicOwnership, bare(definition.workflowid)) ??
      definition.bypassOwnership ??
      fact?.bypassOwnership,
    id: definition.sdkmessageprocessingstepid,
  };
}
const TRIGGER_MESSAGES = { create: 'Create', update: 'Update', delete: 'Delete' };
// The Depth and the CorrelationId of the write a committed event records.
const triggerDepth = (event) => event.frame?.operationDepth ?? event.operationDepth ?? 1;
const triggerCorrelation = (event) =>
  event.frame?.correlationId ?? event.chain?.correlationId ?? event.correlationId ?? systemIds.uuid();
const chainColumns = (depth, correlationid) => ({ depth, correlationid, retrycount: 0 });
// Whether a committed event starts a background run of the definition: a background definition whose trigger fires, in
// scope, and not bypassed by the write.
function startsBackgroundRun(store, config, definition, event, changed) {
  if (
    Number(definition.mode) !== 0 ||
    !triggerFires(definition, event.operation, changed) ||
    !inScope(store, definition, event.row)
  )
    return false;
  return !pluginStepBypassed(
    workflowLogic(store, definition),
    { bypassCustomPlugins: event.bypassCustomAsync === true, bypassStepIds: event.bypassStepIds },
    config.diagnostic ?? undefined,
  );
}

function stageBackgroundRuns(api, config, events) {
  const { store } = api;
  const entries = [];
  const systemUser = systemUserId(store);
  for (const event of events) {
    if (event.messageEvent) continue;
    const changed = (event.submittedAttributes ?? []).map((name) => String(name).toLowerCase());
    for (const definition of classicDefinitions(store, event.entity, config.diagnostic)) {
      if (!startsBackgroundRun(store, config, definition, event, changed)) continue;
      const mapping = store.resolveMapping(event.entity),
        logical = mapping.logicalName,
        id = bare(event.row?.[mapping.idColumn]);
      const callerId = definitionOwnerId(store, definition);
      const activation = activationOf(store, definition.workflowid);
      const depth = triggerDepth(event);
      entries.push({
        definitionId: bare(definition.workflowid),
        callerId,
        chain: event.chain ?? null,
        depth,
        event,
        columns: {
          name: definition.name,
          operationtype: JOB_TYPE,
          regardingobjectid: lookup(logical, id),
          primaryentitytype: logical,
          workflowactivationid: activation ? lookup('workflow', activation.workflowid) : null,
          ...chainColumns(depth, triggerCorrelation(event)),
          ...ownerColumns(store, { id: callerId, logical_name: 'systemuser' }),
          // The job is owned by the workflow owner and created by SYSTEM (summary-F6 OPS-01d).
          ...(systemUser ? { createdby: lookup('systemuser', systemUser) } : {}),
        },
      });
    }
  }
  const staged = stageCommittedJobs(store, { kind: JOB_KIND, entries });
  const woken = wakeWaitingRuns(store, events);
  if (!woken) return staged;
  return () => {
    staged?.();
    woken();
  };
}

// One background run: claim the Ready row (Locked, In Progress), run like any classic run (placeholder, handler or mock),
// then complete it Succeeded, Failed or Canceled. A row that left Ready (canceled through the Web API) is not run.
// The job row's end after a run that returned: waiting, failed at a step, or Succeeded.
function runEndPatch(api, payload, run, message) {
  if (run.waiting) return waitingPatch(api, suspendedPayload(payload, run), run.waiting);
  if (endsJob(run.failed))
    return {
      statecode: 3,
      statuscode: JOB_STATUS.failed,
      completedon: stampOf(api),
      postponeuntil: null,
      errorcode: errorNumber(run.failed.error),
      friendlymessage: run.failed.error.message,
      message: endedJobMessage(run.failed),
    };
  if (run.failed) return failedPatch(suspendedPayload(payload, run), run.failed);
  return { statecode: 3, statuscode: JOB_STATUS.succeeded, completedon: stampOf(api), message: message ?? null };
}

// The job row's end after a run that threw. An interpreted Stop with status Canceled leaves it without a message
// (summary-F6 OPS-01d).
function runErrorPatch(api, run, error) {
  return {
    statecode: 3,
    statuscode: error?.jobStatus ?? JOB_STATUS.failed,
    completedon: stampOf(api),
    message: run?.stopped ? run.stopped.message : error.message,
    errorcode: run?.stopped ? null : errorNumber(error),
  };
}

// The user whose write started a background run: its IWorkflowContext.InitiatingUserId (recorded 2026-12-23, two runs).
function startingUser(event) {
  const id = event.executionUserId ?? event.identity?.systemUserId;
  return id ? { systemuserid: id } : null;
}

async function runBackgroundJob(api, config, { id, payload, event }, span) {
  const { store } = api;
  const stamp = () => stampOf(api);
  let claimed = null;
  // The claim and the final state find the job row by id inside their transaction: each backs up only the tables it
  // reaches (DataStore#transact `tracked`), not the whole state.
  await api.change(() =>
    store.transact(
      () => {
        const { rows, index } = liveJob(store, id);
        if (index < 0 || Number(rows[index].statecode) !== 0) return;
        Object.assign(rows[index], { statecode: 2, statuscode: 20, startedon: stamp() });
        claimed = { name: rows[index].name, correlationId: rows[index].correlationid ?? triggerCorrelation(event) };
      },
      { tracked: true },
    ),
  );
  if (!claimed) return;
  let patch,
    current = null;
  try {
    const definition = jobDefinition(store, payload, claimed.name);
    if (!definition) throw canceled('The workflow definition is no longer available.');
    const mapping = store.resolveMapping(event.entity),
      logical = mapping.logicalName,
      rowId = bare(event.row?.[mapping.idColumn]);
    const run = {
      row: definition,
      target: { logicalName: logical, id: rowId, row: event.row },
      caller: { systemuserid: payload.callerId },
      user: startingUser(event),
      inputs: payload.inputs ?? {},
      regarding: { logicalName: logical, id: rowId },
      realtime: false,
      chain: payload.chain ?? null,
      depth: payload.depth,
      correlationId: claimed.correlationId,
      messageName: TRIGGER_MESSAGES[event.operation] ?? EXECUTE_MESSAGE,
      jobId: id,
      // A waiting run's snapshot: the run continues at its wait.
      ...(typeof payload.resume === 'string' ? { resume: decodeSnapshot(payload.resume) } : {}),
    };
    current = run;
    const message = await inRunContext(store, event.correlationId ?? payload.chain?.id, run.caller, () =>
      attempt(api, config, run),
    )();
    patch = runEndPatch(api, payload, run, message);
    if (run.failed) span?.fail(run.failed.error);
  } catch (error) {
    patch = runErrorPatch(api, current, error);
    span?.end({ status: patch.statuscode === JOB_STATUS.canceled ? 'cancelled' : 'error', error });
  }
  await api.change(() =>
    store.transact(
      () => {
        const { rows, index } = liveJob(store, id);
        if (index < 0) return;
        if (patch.statuscode === WAITING_STATE.statuscode) keepDefinition(store, current);
        if (patch.statuscode === JOB_STATUS.canceled) endOpenLogs(store, id, stamp(), [], LOG_STATUS.canceled);
        if (patch.statuscode === JOB_STATUS.succeeded && current.started.asyncautodelete) removeSucceededJob(store, id);
        else Object.assign(rows[index], patch);
        if (payload.definition && patch.statecode === 3) releaseDefinitions(store);
      },
      { tracked: true },
    ),
  );
}

// Real-time triggers run inside the write. beforeWrite sees the submitted attributes, which afterWrite does not, so each
// request keeps its pending writes here (last in, first out) until afterWrite takes its own.
const pendingWrites = new WeakMap();
function noteWrite(c, mapping, { operation, data, existing }) {
  if (!c || typeof c !== 'object' || !['create', 'update', 'delete'].includes(operation)) return;
  const list = pendingWrites.get(c) ?? [];
  list.push({
    entity: mapping.logicalName,
    operation,
    changed: operation === 'update' ? Object.keys(data ?? {}).map((name) => name.toLowerCase()) : [],
    data: data ?? {},
    existing: existing ?? null,
  });
  pendingWrites.set(c, list);
}

function realtimeRunForDefinition({ config, c, store, definition, operation, changed, logical, rowId, record }) {
  if (!triggerFires(definition, operation, changed) || !inScope(store, definition, record)) return null;
  if (
    pluginStepBypassed(
      workflowLogic(store, definition),
      { bypassCustomPlugins: c.bypassCustomPlugins === true, bypassStepIds: c.bypassStepIds },
      config.diagnostic ?? undefined,
    )
  )
    return null;
  return {
    row: definition,
    target: { logicalName: logical, id: rowId, row: record },
    caller: c.caller ?? null,
    // The request's own user (the impersonated one when an application calls on someone's behalf).
    user: c.user ?? null,
    // A standard-model portal write (under enhanced authorization c.user is the visitor's mapped user).
    portal: c.portal === true && !store.portalAuthorization?.principalId?.(c.identity),
    portalCall: workflowPortalCall(store, c),
    identity: c.identity,
    inputs: {},
    regarding: { logicalName: logical, id: rowId },
    realtime: true,
    jobId: null,
    messageName: TRIGGER_MESSAGES[operation],
  };
}

function promoteRealtimeHandler(config, store, definition) {
  const choice = classicChoice(config, definition, store);
  if (choice.mode === 'handler' || choice.program?.activities.length) store.promoteRowTransaction();
}

function takePendingWrite(c, logical, operation) {
  const list = pendingWrites.get(c) ?? [];
  const index = list.findLastIndex((entry) => entry.entity === logical && entry.operation === operation);
  if (index < 0) return null;
  return list.splice(index, 1)[0];
}

function realtimeDefinitions(store, logical, report) {
  return classicDefinitions(store, logical, report).filter((definition) => Number(definition.mode) === 1);
}

function realtimeRecord(store, mapping, operation, logical, rowId, entry) {
  const rows = operation === 'delete' ? null : store.tableRows(logical);
  return operation === 'delete' ? entry.existing : (rows[store.rowPositions(mapping, rows, rowId)?.[0]] ?? null);
}

// The write that started a real-time run: its CorrelationId and its PostOperation context, which steps on the run's own writes
// see as their parent (plugin-sdk-parent.mjs workflowOperationParent).
function startingOperation(store, run, { operation, data, existing }) {
  if (!store.pluginPipeline) return {};
  const { row: record, logicalName: entity } = run.target;
  const frame = cloneStateData(store.pluginFrames?.get(record) ?? executionFrames.get(record) ?? {});
  frame.callerIdentity ??= run.identity;
  // As the background jobs of the same write take it (triggerCorrelation).
  frame.correlationId ??= store.flowChain?.correlationId ?? currentRequest()?.correlationId;
  const context = clrContext({
    runtime: { descriptor: { context: {}, serviceProfile: { userId: run.user?.systemuserid ?? null } } },
    store,
    step: { id: bare(run.row.workflowid), name: run.row.name, contract: { mode: 0 } },
    entity,
    operation,
    stage: 40,
    target: data,
    record,
    previous: existing,
    frame,
    depth: pluginOperationDepth(store),
  });
  return { operation: clrSdkEntryContext(context), correlationId: context.context.CorrelationId.value };
}

function keepProcessSession(api, config, run, error) {
  api.store
    .transactLater(() => writeProcessSession(api.store, api, run, error), { tracked: true, cloneResult: false })
    .catch((error_) => config.diagnostic?.({ code: 'WORKFLOW_LOG_FAILED', message: error_.message }));
}

// A real-time run is part of the write: a throw rejects the write, and the write's transaction rolls it back. Only handler and
// mock runs act; a placeholder records its diagnostic and lets the write succeed. Every write through the record hooks runs
// them: Web API, SDK and portal /_api writes alike.
// A refused write keeps one processsession row per nested run that asks for its log on failure (hosted, two captures).
async function afterWriteTriggers(api, config, c, mapping, { operation, id }) {
  const entry = takePendingWrite(c, mapping.logicalName, operation);
  if (!entry) return;
  const { store } = api;
  const logical = mapping.logicalName;
  const rowId = bare(id);
  const definitions = realtimeDefinitions(store, logical, config.diagnostic);
  if (!definitions.length) return;
  // Through the primary-key index: a search of the table would cost every write a full pass.
  const record = realtimeRecord(store, mapping, operation, logical, rowId, entry);
  if (!record) return;
  for (const definition of definitions) {
    const run = realtimeRunForDefinition({
      config,
      c,
      store,
      definition,
      operation,
      changed: entry.changed,
      logical,
      rowId,
      record,
    });
    if (!run) continue;
    // A pack handler may change any state directly: promote the write's row journal to a full backup first (as an executing
    // plug-in step does), so its writes roll back and persist with the request. Core-only runs stay on the journal.
    promoteRealtimeHandler(config, store, definition);
    Object.assign(run, startingOperation(store, run, entry));
    try {
      await runClassic(api, config, run);
    } catch (error_) {
      const error = realtimeFailure(error_);
      if (flag(definition.syncworkflowlogonfailure) && error.code !== 'SourceRefreshConflict')
        store.onRollback(() => keepProcessSession(api, config, run, error));
      throw error;
    }
  }
}

// ---- Run modes for /_sim/

const RUN_MODES = ['handler', 'placeholder', 'mock', 'disabled'];
const MOCK_STATUSES = new Set([JOB_STATUS.succeeded, JOB_STATUS.failed]);

/** The stored override for a run mode. handler is the default and stores none. Throws a DataError outside the contract. */
export function runOverride(mode, mock = {}) {
  if (!RUN_MODES.includes(mode))
    throw new DataError(`mode must be one of ${RUN_MODES.join(', ')}.`, 400, 'InvalidRequest');
  if (mode === 'handler') return null;
  if (mode !== 'mock') return { mode };
  const status = mock.status ?? JOB_STATUS.succeeded;
  if (!MOCK_STATUSES.has(Number(status)))
    throw new DataError('mock.status must be 30 (Succeeded) or 31 (Failed).', 400, 'InvalidRequest');
  if (mock.message !== undefined && typeof mock.message !== 'string')
    throw new DataError('mock.message must be a string.', 400, 'InvalidRequest');
  return { mode, status: Number(status), message: mock.message ?? 'Simulator: mock workflow result.' };
}

/** The classic workflows for the /_sim/ panel: identity, triggers, state and the stored override (null for handler). */
export function classicWorkflowsView(store, overrides = {}) {
  return store
    .tableRows('workflow')
    .filter((row) => Number(row.type) === TYPE.definition && Number(row.category) === CATEGORY_WORKFLOW)
    .map((row) => ({
      workflowid: bare(row.workflowid),
      name: row.name ?? null,
      uniquename: row.uniquename ?? null,
      statecode: Number(row.statecode),
      primaryentity: row.primaryentity ?? null,
      processMode: Number(row.mode) === 1 ? 'real-time' : 'background',
      trigger: {
        create: flag(row.triggeroncreate),
        delete: flag(row.triggerondelete),
        updateAttributes: lowerNames(row.triggeronupdateattributelist),
      },
      override: overrides[bare(row.workflowid)] ?? null,
      bypassOwnership: pluginBypassOwnership(workflowLogic(store, row)),
    }));
}

// ---- Extension

// A store keeps one background-trigger subscription: a restart on the same store replaces the earlier one.
const subscriptions = new WeakMap();
/**
 * The extension for the Dataverse API (server.mjs passes it beside customApiExtension, since the Solution facts and the
 * pack handlers belong to one site). config: facts (readSolutionWorkflows), handlers (workflowHandlers), overrides (a map of
 * workflow id to a run override from runOverride, or a function returning one: read per run), cloudFlow(id) (the exported
 * flow's definition, mode, steps and service profile, or null), diagnostic(entry).
 * install registers ExecuteWorkflow (operation for $metadata and SOAP, route for the id-addressed call), seeds the rows and
 * subscribes the background triggers to the store's committed writes; reset seeds the rows again. Only Dataverse-enabled
 * runtimes install it, so a portal-only runtime never starts a job.
 */
export function workflowExtension(config = {}) {
  const settings = { handlers: new Map(), overrides: {}, cloudFlow: null, diagnostic: null, ...config };
  // The Power Pages invitation processes run as built-in handlers; a pack handler of the same id wins.
  settings.handlers = new Map([
    ...invitationProcessHandlers({ origin: () => config.portalOrigin?.() ?? null }),
    ...settings.handlers,
  ]);
  // facts: the Solution workflow facts, or a getter over the current sources (source-organization-extensions.mjs refresh).
  const solutionFacts = () => (typeof settings.facts === 'function' ? settings.facts() : settings.facts) ?? [];
  const indexBypass = (api, facts) => {
    workflowBypassFacts.set(api.store, new Map(facts.map((fact) => [bare(fact.id), fact])));
    return facts;
  };
  const factsOf = (store, facts = solutionFacts()) => withInvitationProcesses(store, facts);
  const seedRows = (api, facts, restore = false) =>
    withUnchangedMetadata(api, () => seedWorkflows(api.store, indexBypass(api, facts), restore));
  const seed = (api, restore = false) =>
    api.store.transact(() => {
      seedRows(api, factsOf(api.store), restore);
      seedLaterMessages(api);
      syncProcessActionMessages(api);
    });
  return {
    name: 'dataverse-workflows',
    describe(api) {
      const ownership = (api?.store ? classicWorkflowsView(api.store) : []).map(
        ({ workflowid, bypassOwnership: { kind, qualification, reason } }) => ({
          workflowid,
          kind,
          qualification,
          ...(reason ? { reason } : {}),
        }),
      );
      return {
        name: 'dataverse-workflows',
        version: 1,
        kind: 'dataverse-extension',
        level: 'contract',
        operations: [{ name: 'ExecuteWorkflow', level: 'contract' }],
        seams: { bypassOwnership: ownership },
      };
    },
    /** Reseeds definitions and activations from facts inside the caller's transaction; returns { workflow: { added, changed, removed } }. */
    sync(api, facts = solutionFacts()) {
      const workflow = seedRows(api, factsOf(api.store, facts));
      syncProcessActionMessages(api);
      return { workflow };
    },
    /** Indexes the current facts again: a transaction that held a sync rolled back. */
    index: (api) => void indexBypass(api, factsOf(api.store)),
    install(api) {
      api.executePortalListWorkflow = (input) =>
        attempt(api, settings, null, () => portalListRun(api, settings, input), input.verify);
      api.processActionSteps = (request) => processActionSteps(api, settings, request);
      api.hasPortalFormWorkflow = (workflowId, entity) =>
        Boolean(portalFormWorkflow(api.store, settings, workflowId, entity));
      api.executePortalFormWorkflow = (input) =>
        attempt(api, settings, null, () => portalFormRun(api, settings, input), input.verify);
      api.hasPortalInvitationWorkflow = (workflowId) =>
        Boolean(portalInvitationWorkflow(api.store, settings, workflowId));
      api.executePortalInvitationWorkflow = (input) => executePortalInvitationWorkflow(api, settings, input);
      api.recordHooks.add('beforeWrite', (c, mapping, info) => {
        if (mapping.logicalName === 'workflow')
          return workflowWriteRule(c, mapping, info, api.store, settings.cloudFlow);
        if (mapping.logicalName === 'connectionreference') keepConnection(info);
        noteWrite(c, mapping, info);
      });
      api.recordHooks.add('afterWrite', (c, mapping, info) => {
        if (mapping.logicalName === 'workflow') {
          syncActivation(api, info.operation, info.id);
          syncProcessActionMessages(api);
        }
        if (mapping.logicalName === 'asyncoperation' && info.operation === 'update')
          endLogsOfCanceledJob(api.store, info.id, stampOf(api));
        return afterWriteTriggers(api, settings, c, mapping, info);
      });
      // Background runs are durable committed jobs (committed-work.mjs): the stager writes their Ready rows inside the
      // triggering commit, and the store's one job runner runs them FIFO with its recovery and poison rules.
      subscriptions.get(api.store)?.();
      const jobs = committedJobs(api.store);
      const unstage = api.store.addCommitStager((events) => stageBackgroundRuns(api, settings, events));
      const unregister = jobs.register(
        JOB_KIND,
        (job) => traceJob(api.store, job, (span) => runBackgroundJob(api, settings, job, span)),
        settings.diagnostic ? { diagnostic: settings.diagnostic } : {},
      );
      subscriptions.set(api.store, () => {
        unstage();
        unregister();
      });
      api.registry.register({
        name: 'ExecuteWorkflow',
        kind: 'action',
        binding: 'entity',
        entity: 'workflow',
        csdl: EXECUTE_CSDL,
        handle: (c) => executeWorkflow(api, settings, c, bare(c.target?.id), c.body),
      });
      api.registry.register({
        name: 'CreateWorkflowFromTemplate',
        kind: 'action',
        binding: 'entity',
        entity: 'workflow',
        csdl: TEMPLATE_CSDL,
        handle: (c) => createFromTemplate(api, c),
      });
      // The id-addressed call. A missing row answers the documented workflow code, which the generic entity lookup would not.
      api.addRoute(
        (pathname, method) =>
          method === 'POST' && EXECUTE_ROUTE.test(pathname) && isGuid(bare(EXECUTE_ROUTE.exec(pathname)[1])),
        (c) => {
          const id = bare(EXECUTE_ROUTE.exec(c.url.pathname)[1]);
          // The OData reader reads the parameters before the workflow is looked up.
          if (c.payload)
            createPayloadReader(null, { set: '' }).parameters(c.payload, 'ExecuteWorkflow', EXECUTE_PARAMETERS);
          return executeWorkflow(api, settings, c, id, c.body).then((result) => ({
            ...result,
            ...(result.body ? { headers: { 'content-type': 'application/json; charset=utf-8' } } : {}),
          }));
        },
      );
      return seed(api);
    },
    reset(api) {
      return seed(api, true);
    },
  };
}
