import { cloneStateData } from './state-clone.mjs';
// Business process flows (workflow category 4) in the Dataverse API: an inventory of the definitions, and the instance rows.
//
// A flow's definition is a workflow row of category 4, primaryentity = the table it runs on. Its instance table is named by the
// definition's uniquename and lives in the store like any other table. dataverse-misc-messages.mjs answers
// RetrieveProcessInstances, RetrieveActivePath and SetProcess; SetProcess starts the instance here (businessProcessFlows.start).
//
// Inventory (level inventory): every category-4 workflow row is listed as { workflowid, name, uniquename, primaryentity, stages }.
// The stage list is read only when it is simple: a clientdata JSON object with a stages array, or an XAML document with stage
// elements (at most 64 elements deep), each with an id and a name. Otherwise stages is [] and the flow reports
// BPF_DEFINITION_UNPARSED once.
//
// Instances (recorded 2026-12-23, two runs, on a table with two flows): a new row gets an instance of its first active flow at
// the first stage, one record has one instance per flow, and the hooks below check and complete every write of an instance:
// its stage, its traversedpath (comma-separated stage ids), and its finish, abandon and reactivation. createInstance inserts
// a row through api.records.createInternal with the admin identity, in a nested transaction. A missing table reports
// BPF_INSTANCE_TABLE_MISSING, an inactive flow BPF_DEFINITION_NOT_ACTIVE; both create nothing.
//
// Assumption: the clientdata shape (a stages array of { stageid, stagename, entityname }); a live designer export was not read.
// Assumption: the instance primary key (businessprocessflowinstanceid unless the mapping names one) and the lookup
// bpf_<primaryentity>id on the instance row follow the existing message code.
// Assumption: with several active flows the first is that of the lowest processorder, then the first stored.
// ponytail: the inventory is re-parsed on every call (no parse cache). Fine for the definition counts a site holds.
// ponytail: a stage with no entity name takes the flow's primary entity.
// ponytail: no branches: a move forward passes every stage of the list on its way.
import { DataError } from './data-error.mjs';
import { parseEntityReference } from './entity-reference.mjs';
import { uuidV5 } from './uuid-v5.mjs';
import { stampMs } from './runtime-clock.mjs';
import { parseSolutionXml } from './solution-xml.mjs';
import { onceReporter } from './dataverse-addon-common.mjs';

const BPF_CATEGORY = 4;
const MAX_DEPTH = 64;
const STATE_ACTIVATED = 1;
const GUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const OPERATIONS = ['BusinessProcessFlowInventory', 'BusinessProcessFlowInstance'];
const OPERATION_LEVELS = { BusinessProcessFlowInventory: 'inventory', BusinessProcessFlowInstance: 'contract' };

const bare = (value) =>
  String((typeof value === 'object' ? value?.id : value) ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
const isGuid = (value) => GUID.test(value);
const localName = (name) => String(name).split(':').pop().toLowerCase();
const attr = (node, name) => Object.entries(node.attrs ?? {}).find(([key]) => localName(key) === name)?.[1];

// Per-API state: one WeakMap entry per installed API. Never module-global mutable state.
const states = new WeakMap();
function stateOf(api) {
  if (!states.has(api)) states.set(api, { reporter: onceReporter() });
  return states.get(api);
}

// Diagnostics: once per code and flow, then never again until reset.
const report = (state, entry) => state.reporter.report(entry, `${entry.code}\u0000${entry.workflowId}`);

// ---- Stage list

function jsonOf(text) {
  const source = String(text ?? '').trim();
  if (!source.startsWith('{')) return null;
  try {
    return JSON.parse(source);
  } catch {
    return null;
  }
}

// The stage elements of a XAML document, in document order. null when the document is not readable or nests too deep.
function xamlStages(xaml) {
  let root;
  try {
    root = parseSolutionXml(xaml);
  } catch {
    return null;
  }
  const found = [];
  let tooDeep = false;
  const walk = (node, depth) => {
    if (depth >= MAX_DEPTH) {
      tooDeep = true;
      return;
    }
    for (const child of node.children ?? []) {
      if (child.name.startsWith('#')) continue;
      if (localName(child.name) === 'stage')
        found.push({
          id: attr(child, 'stageid') ?? attr(child, 'id'),
          name: attr(child, 'stagename') ?? attr(child, 'name'),
          entity: attr(child, 'entityname') ?? attr(child, 'entity'),
        });
      walk(child, depth + 1);
    }
  };
  walk(root, 0);
  return tooDeep ? null : found;
}

// The stages of a flow as { id, name, entity }, or null when no simple, complete stage list is present.
function stagesOf(row, primaryentity) {
  const json = jsonOf(row.clientdata);
  let entries = null;
  if (Array.isArray(json?.stages)) {
    entries = json.stages.map((stage) => ({
      id: stage?.stageid ?? stage?.id,
      name: stage?.stagename ?? stage?.name,
      entity: stage?.entityname ?? stage?.entity,
    }));
  } else if (row.xaml) {
    entries = xamlStages(row.xaml);
  }
  if (!entries?.length || !entries.every((entry) => isGuid(bare(entry.id)) && String(entry.name ?? '').trim()))
    return null;
  return entries.map((entry) => ({
    id: bare(entry.id),
    name: String(entry.name).trim(),
    entity: String(entry.entity ?? primaryentity)
      .trim()
      .toLowerCase(),
  }));
}

// ---- Inventory

// Every category-4 workflow row, with its activation kept internal. Unparsed flows report BPF_DEFINITION_UNPARSED.
function definitionsOf(store, state) {
  return store
    .tableRows('workflow')
    .filter((row) => Number(row.category) === BPF_CATEGORY)
    .map((row) => {
      const workflowid = bare(row.workflowid);
      const name = row.name ?? null;
      const primaryentity =
        String(row.primaryentity ?? '')
          .trim()
          .toLowerCase() || null;
      const stages = primaryentity ? stagesOf(row, primaryentity) : null;
      if (!stages)
        report(state, {
          code: 'BPF_DEFINITION_UNPARSED',
          workflowId: workflowid,
          name,
          message: `Business process flow '${name}' has no primary entity or no simple stage list; its stages are not inventoried.`,
        });
      return {
        workflowid,
        name,
        uniquename: row.uniquename ?? null,
        primaryentity,
        stages: stages ?? [],
        activated: Number(row.statecode) === STATE_ACTIVATED,
      };
    });
}

const publicOf = ({ activated, ...definition }) => definition;

// ---- Instances

/**
 * createInstance(api, workflowid, targetId): the instance of the flow for the record targetId (a GUID): the stored one, or a new
 * one at the first stage. Resolves to the row, or null with a diagnostic when nothing is created (missing or inactive flow, no
 * instance table, unparsed stages). The row is written through api.change and store.createRecord in a nested transaction:
 * inside an open write it joins that write (and rolls back with it), otherwise it commits on its own.
 */
export async function createInstance(api, workflowid, targetId) {
  const target = bare(targetId);
  if (!isGuid(target)) throw new TypeError('createInstance needs the target record id as a GUID.');
  const definition = startable(api, bare(workflowid));
  if (!definition) return null;
  return api.change(() =>
    api.store.transact(async () => cloneStateData(await insertInstance(api, definition, target)), { nested: true }),
  );
}

// The active flow with a known first stage and an instance table, or null with its diagnostic.
function startable(api, id) {
  const state = stateOf(api);
  const definition = definitionsOf(api.store, state).find((entry) => entry.workflowid === id);
  const refuse = (code, message, more = {}) => {
    report(state, { code, workflowId: id, ...(definition ? { name: definition.name } : {}), ...more, message });
    return null;
  };
  if (!definition) return refuse('BPF_DEFINITION_MISSING', `No business process flow ${id} is in the store.`);
  if (!definition.activated)
    return refuse(
      'BPF_DEFINITION_NOT_ACTIVE',
      `Business process flow '${definition.name}' is not activated; no instance is created.`,
    );
  if (!definition.stages.length) return null; // the unparsed diagnostic was reported when the inventory was read
  const table = String(definition.uniquename ?? '').toLowerCase();
  if (!table || !Object.hasOwn(api.store.state.mappings, table))
    return refuse(
      'BPF_INSTANCE_TABLE_MISSING',
      `Business process flow '${definition.name}' has no instance table '${definition.uniquename}' in the store; no instance is created.`,
      { table },
    );
  return { ...definition, mapping: api.store.state.mappings[table], logical: table };
}

function insertInstance(api, { workflowid, stages, primaryentity, mapping, logical }, target, options = {}) {
  const pk = mapping.idColumn ?? 'businessprocessflowinstanceid';
  const rows = api.store.tableRows(logical);
  let ordinal = rows.length;
  let rowId;
  do rowId = uuidV5(workflowid, `instance:${target}:${++ordinal}`);
  while (api.store.rowIndex({ ...mapping, idColumn: pk }, rows, rowId) >= 0);
  return api.records.createInternal(
    { identity: { admin: true } },
    logical,
    {
      [pk]: rowId,
      businessprocessflowinstanceid: rowId,
      processid: workflowid,
      activestageid: stages[0].id,
      traversedpath: stages[0].id,
      [lookupOf(primaryentity)]: target,
    },
    { authorized: true, writeOptions: { generatedIdentity: true }, ...options },
  );
}
const lookupOf = (primaryentity) => `bpf_${primaryentity}id`;

// ---- Writes

// Every write asks: a table that is only read here is not taken, and copied, by its transaction.
const flowRows = (store) =>
  store.tableRows('workflow', { readOnly: true }).filter((row) => Number(row.category) === BPF_CATEGORY);
const lower = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase();

// afterWrite: a new row of a table with active flows gets an instance of the first of them.
function followRecordCreate(api, mapping, { operation, id, sync = false }) {
  if (operation !== 'create') return undefined;
  const order = (row) => Number(row.processorder ?? Infinity);
  const [first] = flowRows(api.store)
    .filter((row) => lower(row.primaryentity) === mapping.logicalName && Number(row.statecode) === STATE_ACTIVATED)
    .sort((x, y) => (order(x) === order(y) ? 0 : order(x) - order(y)));
  const definition = first && startable(api, bare(first.workflowid));
  return definition ? insertInstance(api, definition, bare(id), { sync }) : undefined;
}

// The stages of a process in order, as { id, name }: its simple stage list, then the processstage rows that the stage
// messages read for it.
function stageListOf(store, flow) {
  const stages = stagesOf(flow, lower(flow.primaryentity)) ?? [];
  const known = new Set(stages.map(({ id }) => id));
  const processId = bare(flow.workflowid);
  for (const row of store.tableRows('processstage', { readOnly: true })) {
    const id = bare(row.processstageid);
    if (bare(row.processid) === processId && !known.has(id)) stages.push({ id, name: row.stagename });
  }
  return stages;
}

// The traversed path of an instance row: its comma-separated stage ids, or its current stage when the path is empty.
function traversedOf(row) {
  const path = pathOf(row?.traversedpath).filter(Boolean);
  if (path.length || !row?.activestageid) return path;
  return [bare(row.activestageid)];
}
const pathOf = (text) =>
  String(text ?? '')
    .split(',')
    .map((id) => bare(id.trim()));

// The path after a move: the stages of the path before the new one, then each skipped stage, then the new one.
function movedPath(stages, path, stage) {
  const ids = stages.map(({ id }) => id);
  const at = ids.indexOf(stage);
  const kept = path.filter((id) => ids.indexOf(id) < at);
  const last = kept.length ? ids.indexOf(kept.at(-1)) : -1;
  return [...kept, ...ids.slice(last + 1, at + 1)];
}

const refusal = (innerCode, message) => new DataError(message, 400, 'InvalidRequest', { innerCode });
const CONTACT = 'Please contact your system administrator.';

function checkStage(stages, stage) {
  if (stages.some(({ id }) => id === stage)) return;
  const valid = stages.map(({ id, name }) => `${name} (ID = ${id}); `).join('');
  throw refusal(
    '0x80060458',
    `Validation error: Stage ID ${stage} is not valid for Business Process. Valid stages are: ${valid}`,
  );
}

function checkPath(stages, text) {
  const path = pathOf(text);
  if (!isGuid(path.at(-1))) throw refusal('0x80040216', 'Last stage in the travesedpath must be a valid guid');
  const foreign = path.find((id) => !stages.some((stage) => stage.id === id));
  if (foreign !== undefined)
    throw refusal(
      '0x80040216',
      `Validation error: Stage ID ‘${foreign}’ is not present in Business Process. ${CONTACT}`,
    );
  if (path[0] !== stages[0].id)
    throw refusal(
      '0x80040216',
      `First Stage ID in traversed path ‘${path[0]}’ does not match first Stage ID in Business Process ‘${stages[0].id}’. ${CONTACT}`,
    );
}

// The flow whose instances a table holds.
const flowOf = (store, mapping) => flowRows(store).find((row) => lower(row.uniquename) === mapping.logicalName);

// The keys of a write that set a lookup column, by its name or a Web API bind; the id they give, undefined without one.
const keysOf = (data, column) =>
  Object.keys(data).filter((name) => [column, `${column}@odata.bind`].includes(name.toLowerCase()));
function writtenId(data, column) {
  const name = keysOf(data, column).at(0);
  if (!name) return undefined;
  return bare(name.includes('@') ? parseEntityReference(data[name])?.id : data[name]);
}

// beforeWrite on an instance table: one instance for a record and flow, a stage and a path of the flow, and the path that a
// move leaves behind when the write names none.
function checkInstanceWrite(api, mapping, info) {
  const { operation, data, existing } = info;
  if (operation === 'delete' || !data) return;
  const flow = flowOf(api.store, mapping);
  if (!flow) return;
  // Only a single create answers with the stored row; the bulk and upsert writes store theirs, so all are checked.
  if (operation === 'create') info.keep = storedInstance(api.store, mapping, flow, data);
  const stage = writtenId(data, 'activestageid');
  // An empty stage leaves the instance where it is.
  if (stage === '') for (const name of keysOf(data, 'activestageid')) delete data[name];
  const stages = stageListOf(api.store, flow);
  // Without a stage that can be read there is nothing to compare a path or a finish with.
  if (stages.length && data.traversedpath != null) checkPath(stages, data.traversedpath);
  if (stage) moveInstance(stages, stage, data, existing);
  if (existing) changeStatus(api, mapping, { stages, stage: stage || bare(existing.activestageid) }, data, existing);
}

function storedInstance(store, mapping, flow, data) {
  const lookup = lookupOf(lower(flow.primaryentity));
  const record = writtenId(data, lookup);
  if (!record) return null;
  const rows = store.tableRows(mapping.logicalName);
  const keyOf = (row) => bare(row?.[lookup]) || null;
  const scan = () => rows.flatMap((row, index) => (keyOf(row) === record ? [index] : []));
  // Indexed: every new record asks, however many instances there are.
  const [at] = store.indexedPositions(rows, `instance\u0000${lookup}`, { keyOf, key: record, scan });
  return rows[at] ?? null;
}

function moveInstance(stages, stage, data, existing) {
  if (existing && stage === bare(existing.activestageid)) return;
  checkStage(stages, stage);
  if (existing && Number(data.statecode ?? existing.statecode ?? 0) !== 0)
    throw refusal('0x80060377', 'Invalid stage transition. Stage transition is not allowed on inactive processes.');
  data.traversedpath ??= movedPath(stages, traversedOf(existing), stage).join(',');
}

// Finish (status 2) from the last stage only, abandon (3) from any, reactivate; completedon follows the state.
const FINISHED = 2;
function changeStatus(api, mapping, { stages, stage }, data, existing) {
  const status = Number(data.statuscode ?? existing.statuscode);
  if (status === FINISHED && Number(existing.statuscode) !== FINISHED) {
    if (stages.length && stage !== stages.at(-1).id)
      throw refusal(
        '0x80092002',
        `Invalid change process status request. Current process status is ${Number(existing.statecode ?? 0)}, which cannot transition to Finished.`,
      );
  }
  if (data.statecode == null || Number(data.statecode) === Number(existing.statecode ?? 0)) return;
  if (!api.store.fieldDefinition(mapping.logicalName, 'completedon', api.metadataFields)) return;
  data.completedon = Number(data.statecode) === 0 ? null : new Date(stampMs(api.store, api.clock)).toISOString();
}

// ---- Extension

/** install(api, { diagnostic }): exposes api.businessProcessFlows = { list(), for(table), start(workflowid, targetId), diagnostics() }. */
function install(api, { diagnostic } = {}) {
  const state = stateOf(api);
  state.reporter = onceReporter(diagnostic ?? api.diagnostic ?? null);
  api.recordHooks.add(
    'checksLookup',
    (mapping, column) => column === 'activestageid' && Boolean(flowOf(api.store, mapping)),
  );
  api.recordHooks.add('beforeWrite', (_c, mapping, info) => checkInstanceWrite(api, mapping, info));
  api.recordHooks.add('afterWrite', (_c, mapping, info) => followRecordCreate(api, mapping, info));
  const list = () => definitionsOf(api.store, state).map(publicOf);
  api.businessProcessFlows = {
    list,
    for: (table) => {
      const logical = String(table ?? '').toLowerCase();
      return list().filter((flow) => flow.primaryentity === logical);
    },
    start: (workflowid, targetId) => createInstance(api, workflowid, targetId),
    diagnostics: () => {
      list();
      return [...state.reporter.diagnostics];
    },
  };
}

function reset(api) {
  const state = stateOf(api);
  state.reporter.clear();
}

/** Capability record for the capability registry. */
function describe() {
  return {
    name: 'dataverse-bpf',
    version: 1,
    kind: 'dataverse-extension',
    level: 'contract',
    operations: OPERATIONS,
    operationLevels: OPERATION_LEVELS,
    requires: ['workflow:category=4'],
    principal: 'caller',
    stateOwner: 'store',
    lifecycle: 'per-request',
  };
}

export const EXTENSION = { name: 'dataverse-bpf', install, reset, describe };
