import { DataError } from './data-error.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readLocalFile } from '../../lense/local-file.mjs';
import { orderedMap } from '../../lense/async-map.mjs';
import { createHash } from 'node:crypto';
import { parseSolutionXml, child, childText, descendants } from './solution-xml.mjs';
import { inspectFlowDefinition, inspectFlowTrigger } from './flow-runtime.mjs';
import { unjudged } from './flow-judging.mjs';
import { CASE_MESSAGES, operationKeyProblem, operationModeProblem, shownOperationKey } from './operation-keys.mjs';
import { expectedKeys } from './close-matches.mjs';
import { writesTarget, writesTargets } from './plugin-single-multiple.mjs';

const canonical = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
const fail = (message) => {
  throw new DataError(message, 400, 'InvalidOperationConfiguration');
};
const definitionOf = (workflow) => workflow?.definition?.properties?.definition ?? workflow?.definition?.definition;
const referencesOf = (workflow) => workflow?.definition?.properties?.connectionReferences;

const inside = (root, file) => {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};
const attempt = async (task) => {
  try {
    return { ok: true, value: await task() };
  } catch (error) {
    return { ok: false, error };
  }
};
const roleIds = (value) => (Array.isArray(value) ? value : []).map(canonical);

// Reads one exported cloud flow's trigger route; an invalid optional trigger URL has no callable local route.
function flowRoute(value) {
  try {
    const relative = value.replace(/[\t\r\n]/g, '').trimStart();
    const url = new URL(value, 'https://local.invalid');
    if (
      !URL.canParse(value) &&
      !/^[\\/]{2}/.test(relative) &&
      url.origin === 'https://local.invalid' &&
      /^\/_api\/cloudflow\/v1\.0\/trigger\/[^/]+\/?$/.test(url.pathname)
    )
      return url.pathname;
  } catch {
    /* An invalid optional trigger URL has no callable local route. */
  }
  return null;
}

async function serverLogicRecord({ file, xml, xmlSource, record, field }) {
  const filename = childText(xml, 'filecontent');
  const code =
    filename && path.basename(filename) === filename
      ? await fs.realpath(path.join(path.dirname(file), 'filecontent', filename)).catch(() => null)
      : null;
  const codeFile = code && inside(path.dirname(file), code) && (await fs.stat(code)).size <= 1024 * 1024 ? code : null;
  return {
    ...record,
    file: codeFile,
    fingerprint: createHash('sha256')
      .update(xmlSource)
      .update(codeFile ? await fs.readFile(codeFile) : '')
      .digest('hex'),
    roleIds: roleIds(field('adx_serverlogic_adx_webrole')),
  };
}

function cloudFlowRecord(record, field) {
  return {
    ...record,
    path: flowRoute(String(field('flowapiurl') ?? '')),
    processId: canonical(field('processid')) || null,
    roleIds: roleIds(field('adx_cloudflowconsumer_adx_webrole')),
  };
}

// One powerpagecomponent folder: every check and read stays in order inside the folder; null when it is not selected.
async function readSolutionComponent(root, folder, websiteId) {
  const file = await fs.realpath(path.join(root, folder, 'powerpagecomponent.xml')).catch(() => null);
  if (!file || !inside(root, file) || (await fs.stat(file)).size > 1024 * 1024) return null;
  const xmlSource = await readLocalFile(file, { root, maxBytes: 1024 * 1024, encoding: 'utf8' });
  const xml = parseSolutionXml(xmlSource);
  const type = Number(childText(xml, 'powerpagecomponenttype'));
  const active = Number(childText(xml, 'statecode') ?? 0) === 0;
  if (type !== 35 && !(type === 33 && active)) return null;
  const site = child(xml, 'powerpagesiteid');
  if (canonical(site?.text.trim() || descendants(site, 'powerpagesiteid')[0]?.text) !== websiteId) return null;
  if (!active) return { kind: 'serverLogics', inactive: canonical(xml.attrs.powerpagecomponentid) };
  const content = JSON.parse(childText(xml, 'content') || '{}');
  const field = (name) => content[Object.keys(content).find((key) => key.toLowerCase() === name.toLowerCase())];
  const record = {
    id: canonical(xml.attrs.powerpagecomponentid),
    name: childText(xml, 'name') ?? '',
    metadataFile: file,
  };
  if (!record.name || !record.id) return null;
  if (type === 35)
    return { kind: 'serverLogics', record: await serverLogicRecord({ file, xml, xmlSource, record, field }) };
  return { kind: 'cloudFlows', record: cloudFlowRecord(record, field) };
}

/* NOSONAR */

/** Selected enhanced solution components belonging to this exact exported website only. */
/* NOSONAR: preserve asynchronous lifecycle and concurrent operation ordering */ export async function importSolutionOperationSources(
  layers,
  website,
) {
  const result = { serverLogics: [], cloudFlows: [] };
  const websiteId = canonical(website?.id ?? website?.adx_websiteid);
  if (!websiteId) return result;
  for (const layer of layers ?? []) {
    if (!layer.dir) continue;
    const layerRoot = await fs.realpath(layer.dir);
    const root = await fs.realpath(path.join(layerRoot, 'powerpagecomponents')).catch(() => null);
    if (!root || !inside(layerRoot, root)) continue;
    const folders = (await fs.readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
      .sort((a, b) => Number(a.name > b.name) - Number(a.name < b.name));
    // Reads run concurrently but settle before the fold, which applies them in code-unit folder order (listing order
    // differs between file systems) and rethrows the first failure.
    const outcomes = await orderedMap(folders, 16, (entry) =>
      attempt(() => readSolutionComponent(root, entry.name, websiteId)),
    );
    for (const outcome of outcomes) {
      if (!outcome.ok) throw outcome.error;
      if (!outcome.value) continue;
      const { kind, record, inactive } = outcome.value;
      // A later layer that deactivates a server logic also ends the active copy of an earlier one.
      if (inactive) result[kind] = result[kind].filter((earlier) => earlier.id !== inactive);
      else result[kind].push(record);
    }
  }
  return result;
}

/**
 * Source portal records win over same-id solution copies, a deactivated server logic included; distinct operations stay
 * distinct.
 */
export function withSolutionOperations(portal, supplementary) {
  const inactive = new Set((portal.inactiveServerLogicIds ?? []).map(canonical));
  const merge = (kind) => [
    ...new Map(
      [...(supplementary?.[kind] ?? []), ...(portal[kind] ?? [])].map((record) => [canonical(record.id), record]),
    ).values(),
  ];
  const serverLogics = merge('serverLogics').filter((record) => !inactive.has(canonical(record.id)));
  return { ...portal, serverLogics, cloudFlows: merge('cloudFlows') };
}

/** A lookup of a child flow by its process id, as childFlowFault (flow-runtime.mjs) asks for it. */
export const childFlowOf = (workflows) => (id) => {
  const child = workflows?.get(id);
  return child && { name: child.name, definition: definitionOf(child), connectionReferences: referencesOf(child) };
};
/** `connections` lists every connector call (actions and a Dataverse trigger) with its resolved binding.
 * `principal` is the per-flow override (pack flowIdentities), which takes precedence over a connection principal. */
function judgedContract(workflow, steps, { connectors, principal, workflows }) {
  const definition = definitionOf(workflow);
  const triggers = Object.values(definition?.triggers ?? {});
  const contract = inspectFlowDefinition(definition, steps, {
      connectors,
      connectionReferences: referencesOf(workflow),
      principal,
      childFlow: childFlowOf(workflows),
    }),
    trigger = inspectFlowTrigger(definition, { connectors });
  return {
    ...contract,
    trigger,
    ...(principal?.unresolved ? { identityError: principal.unresolved } : {}),
    activation: workflow?.activation ?? null,
    supported: trigger.supported && contract.supported && (trigger.kind !== 'dataverse' || workflow?.active === true),
    inputSchema: triggers.find((trigger) => trigger.type === 'Request')?.inputs?.schema ?? null,
  };
}

/** The contract of a flow. One whose definition cannot be judged is unsupported and says why; the others are not touched. */
function flowContract(name, workflow, steps = {}, { connectors, principal, workflows } = {}) {
  try {
    return judgedContract(workflow, steps, { connectors, principal, workflows });
  } catch (error) {
    const errors = [unjudged(name, error)];
    return {
      supported: false,
      actions: [],
      connections: [],
      errors,
      inputSchema: null,
      trigger: { supported: false, kind: 'unknown', errors },
      activation: workflow?.activation ?? null,
    };
  }
}

/** A name-bound handler cannot tell apart cloud flows that share a display name, so each of them falls back to a placeholder. */
function resolveAmbiguousFlowNames(items, { overrides, diagnostic }) {
  const byName = new Map();
  for (const item of items) {
    if (item.kind !== 'cloud-flow') continue;
    const name = item.name.toLowerCase();
    byName.set(name, [...(byName.get(name) ?? []), item]);
  }
  for (const group of byName.values()) {
    if (group.length < 2) continue;
    diagnostic({
      code: 'OPERATION_NAME_AMBIGUOUS',
      severity: 'warning',
      kind: 'cloud-flow',
      keys: group.map((item) => item.key),
      message: 'Cloud flows share a display name, so a name-bound handler does not bind them.',
    });
    for (const item of group) {
      if (!item.registered) continue;
      item.registered = false;
      if (overrides[item.key]?.mode == null) item.mode = 'placeholder';
    }
  }
}

// A server logic is routed by its name, so its name is unique; a cloud flow is bound by its process id.
function claimServerLogicName(names, record) {
  const nameKey = record.name.toLowerCase();
  if (names.has(nameKey)) throw new DataError(`Ambiguous operation name: ${record.name}`, 409, 'AmbiguousOperation');
  names.add(nameKey);
}

// Exported by default only when every connector call (including a Dataverse trigger) resolves to a usable connection.
function operationMode(override, registered, record, contract) {
  if (override != null) return override;
  if (registered) return 'handler';
  const callable = record.path || contract?.trigger.kind === 'dataverse';
  return contract?.supported && callable && contract.connections.every((c) => c.bound) ? 'exported' : 'placeholder';
}

// Connector runtime → the operation warnings already reported through its catalogue's diagnostic callback.
const reportedWarnings = new WeakMap();

/** Source discovery is automatic; executable project JavaScript still requires an explicit choice. */
export function operationCatalogue({
  portal,
  workflows = new Map(),
  handlers,
  overrides = {},
  connectors,
  diagnostic = () => {},
}) {
  const items = [];
  const keys = new Set();
  const names = new Set();
  const add = (kind, record, workflow) => {
    const key = `${kind}:${canonical(record.id ?? record.processId ?? record.name)}`;
    if (keys.has(key)) throw new DataError(`Ambiguous operation identifier: ${key}`, 409, 'AmbiguousOperation');
    keys.add(key);
    if (kind === 'server-logic') claimServerLogicName(names, record);
    const registered =
      handlers?.[kind === 'server-logic' ? 'serverLogics' : 'cloudFlows']?.has(record.name.toLowerCase()) ?? false;
    const contract =
      kind === 'cloud-flow'
        ? flowContract(record.name, workflow, overrides[key]?.steps, {
            connectors,
            principal: handlers?.flowIdentities?.get(record.processId),
            workflows,
          })
        : null;
    // Connector warnings reach the runtime diagnostics once per connector runtime (the catalogue is rebuilt on every store
    // revision; a source reload builds a new runtime and reports them again).
    if (contract?.warnings?.length && connectors) {
      const seen = reportedWarnings.get(connectors) ?? new Set();
      reportedWarnings.set(connectors, seen);
      for (const warning of contract.warnings) {
        const id = `${key}|${warning.connectionId}|${warning.code}`;
        if (seen.has(id)) continue;
        seen.add(id);
        diagnostic({ ...warning, operationKey: key, flow: record.name });
      }
    }
    const mode = operationMode(overrides[key]?.mode, registered, record, contract);
    items.push({
      key,
      kind,
      name: record.name,
      id: record.id ?? null,
      processId: record.processId ?? null,
      path: kind === 'server-logic' ? `/_api/serverlogics/${encodeURIComponent(record.name)}` : (record.path ?? null),
      roleIds: record.roleIds ?? [],
      sourceFile: record.file ?? workflow?.file ?? record.metadataFile ?? null,
      definitionAvailable: Boolean(kind === 'server-logic' ? record.file : workflow?.file),
      registered,
      mode,
      configurable: Boolean(kind === 'server-logic' || record.path || workflow?.file),
      ...(contract ? { contract } : {}),
      configuration: overrides[key] ?? null,
    });
  };
  for (const record of portal?.serverLogics ?? []) add('server-logic', record);
  const linked = new Set();
  for (const record of portal?.cloudFlows ?? []) {
    linked.add(canonical(record.processId));
    add('cloud-flow', record, workflows.get(canonical(record.processId)));
  }
  for (const [processId, workflow] of workflows) {
    if (linked.has(processId)) continue;
    add(
      'cloud-flow',
      { id: processId, processId, name: workflow.name ?? processId, roleIds: [], path: null },
      workflow,
    );
  }
  resolveAmbiguousFlowNames(items, { overrides, diagnostic });
  return items;
}

const mockMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const mockName = (value) => typeof value === 'string' && /^[a-z][a-z0-9_]*$/i.test(value);
const mockGuid = (value) => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
// Whether `value` is an object of a mock. A key that its shape does not take is refused by name.
function mockKeys(value, keys) {
  if (!mockMap(value)) return false;
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  if (unknown !== undefined) fail(`Plugin mock has an unknown key '${unknown}'${expectedKeys(keys)}.`);
  return true;
}
function validateMockValues(value, depth = 0) {
  if (depth > 64) fail('Plugin mock values exceed local nesting bounds.');
  if (!value || typeof value !== 'object') return;
  if (
    value.$type === 'Double' &&
    (!mockKeys(value, ['$type', 'value']) ||
      !['string', 'number'].includes(typeof value.value) ||
      !/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/.test(String(value.value)) ||
      !Number.isFinite(Number(value.value)))
  )
    fail('Plugin mock Double values must be finite invariant numbers.');
  Object.values(value).forEach((child) => validateMockValues(child, depth + 1));
}

function validateMockEntity(value, step) {
  if (
    !mockKeys(value, ['$type', 'logicalName', 'id', 'attributes', 'formattedValues']) ||
    value.$type !== 'Entity' ||
    !mockName(value.logicalName) ||
    !mockGuid(value.id) ||
    !mockMap(value.attributes) ||
    Object.keys(value.attributes).some((key) => !mockName(key)) ||
    (value.formattedValues !== undefined &&
      (!mockMap(value.formattedValues) ||
        Object.values(value.formattedValues).some((item) => typeof item !== 'string'))) ||
    (step?.entity && value.logicalName !== step.entity)
  )
    fail('Plugin mock entities require typed, source-bound identities and attribute maps.');
}

function validateMockCollection(value, entity) {
  if (
    !mockKeys(value, [
      '$type',
      'entities',
      'moreRecords',
      'totalRecordCount',
      'pagingCookie',
      'entityName',
      'minActiveRowVersion',
      'totalRecordCountLimitExceeded',
    ]) ||
    value.$type !== 'EntityCollection' ||
    !Array.isArray(value.entities) ||
    value.entities.length > 1000 ||
    typeof value.moreRecords !== 'boolean' ||
    !Number.isInteger(value.totalRecordCount) ||
    value.totalRecordCount < -1 ||
    (value.pagingCookie !== null && typeof value.pagingCookie !== 'string') ||
    (value.entityName !== undefined && value.entityName !== null && typeof value.entityName !== 'string') ||
    (value.minActiveRowVersion !== undefined &&
      value.minActiveRowVersion !== null &&
      typeof value.minActiveRowVersion !== 'string') ||
    (value.totalRecordCountLimitExceeded !== undefined && typeof value.totalRecordCountLimitExceeded !== 'boolean')
  )
    fail('Plugin mock collection must be a typed EntityCollection.');
  value.entities.forEach(entity);
}

function validateMockColumns(value) {
  if (
    !mockKeys(value, ['allColumns', 'columns']) ||
    typeof value.allColumns !== 'boolean' ||
    !Array.isArray(value.columns) ||
    value.columns.some((name) => !mockName(name))
  )
    fail('Plugin mock query needs typed column selection.');
}

function validateMockOrders(value) {
  if (
    value !== undefined &&
    (!Array.isArray(value) ||
      value.some(
        (order) =>
          !mockKeys(order, ['attributeName', 'descending']) ||
          !mockName(order.attributeName) ||
          typeof order.descending !== 'boolean',
      ))
  )
    fail('Plugin mock query orders are invalid.');
}

function validateMockFilter(value, depth = 0) {
  if (
    depth > 16 ||
    !mockKeys(value, ['operatorName', 'conditions', 'filters']) ||
    !['And', 'Or'].includes(value.operatorName) ||
    !Array.isArray(value.conditions) ||
    !Array.isArray(value.filters) ||
    value.conditions.some(
      (condition) =>
        !mockKeys(condition, ['attributeName', 'entityName', 'operatorName', 'values']) ||
        !mockName(condition.attributeName) ||
        (condition.entityName !== undefined && condition.entityName !== null && !mockName(condition.entityName)) ||
        typeof condition.operatorName !== 'string' ||
        !Array.isArray(condition.values),
    )
  )
    fail('Plugin mock query filters are invalid.');
  value.filters.forEach((child) => validateMockFilter(child, depth + 1));
}

function validateMockLinks(values, parent, depth = 0) {
  if (depth > 16 || !Array.isArray(values) || values.length > 100) fail('Plugin mock links exceed local bounds.');
  for (const link of values) {
    if (
      !mockKeys(link, [
        '$type',
        'linkFromEntityName',
        'linkToEntityName',
        'linkFromAttributeName',
        'linkToAttributeName',
        'joinOperator',
        'entityAlias',
        'columns',
        'linkCriteria',
        'orders',
        'linkEntities',
      ]) ||
      link.$type !== 'LinkEntity' ||
      link.linkFromEntityName !== parent ||
      !mockName(link.linkToEntityName) ||
      !mockName(link.linkFromAttributeName) ||
      !mockName(link.linkToAttributeName) ||
      typeof link.joinOperator !== 'string' ||
      (link.entityAlias !== undefined && link.entityAlias !== null && !mockName(link.entityAlias))
    )
      fail('Plugin mock link metadata is invalid.');
    validateMockColumns(link.columns);
    validateMockFilter(link.linkCriteria);
    validateMockOrders(link.orders);
    validateMockLinks(link.linkEntities ?? [], link.linkToEntityName, depth + 1);
  }
}

function validateMockQueryMetadata(value, step) {
  const keys =
    value.$type === 'QueryExpression'
      ? ['$type', 'entityName', 'columnSet', 'criteria', 'linkEntities', 'orders', 'topCount', 'distinct', 'pageInfo']
      : ['$type', 'entityName', 'columnSet', 'attributes', 'values', 'orders', 'topCount', 'pageInfo'];
  if (
    !mockKeys(value, keys) ||
    !mockName(value.entityName) ||
    (step?.entity && value.entityName !== step.entity) ||
    (value.topCount !== undefined &&
      value.topCount !== null &&
      (!Number.isInteger(value.topCount) || value.topCount < 0)) ||
    (value.distinct !== undefined && typeof value.distinct !== 'boolean')
  )
    fail('Plugin mock query metadata must match its source table.');
  validateMockColumns(value.columnSet);
  validateMockOrders(value.orders);
  if (
    value.pageInfo !== undefined &&
    (!mockKeys(value.pageInfo, ['count', 'pageNumber', 'pagingCookie']) ||
      !Number.isInteger(value.pageInfo.count) ||
      value.pageInfo.count < 0 ||
      !Number.isInteger(value.pageInfo.pageNumber) ||
      value.pageInfo.pageNumber < 0 ||
      (value.pageInfo.pagingCookie !== null && typeof value.pageInfo.pagingCookie !== 'string'))
  )
    fail('Plugin mock paging metadata is invalid.');
  if (value.$type === 'QueryExpression') {
    validateMockFilter(value.criteria);
    validateMockLinks(value.linkEntities ?? [], value.entityName);
  } else if (
    !Array.isArray(value.attributes) ||
    value.attributes.some((name) => !mockName(name)) ||
    !Array.isArray(value.values) ||
    value.values.length !== value.attributes.length
  )
    fail('Plugin mock QueryByAttribute needs aligned attributes and values.');
}

function validateMockQuery(value, step) {
  if (!mockMap(value) || !['FetchExpression', 'QueryExpression', 'QueryByAttribute'].includes(value.$type))
    fail('Plugin mock query must retain a supported SDK query type.');
  if (value.$type === 'FetchExpression') {
    if (!mockKeys(value, ['$type', 'query']) || typeof value.query !== 'string' || !value.query.trim())
      fail('Plugin mock FetchExpression requires query text.');
    if (step?.entity) {
      let root;
      try {
        root = parseSolutionXml(value.query);
      } catch {
        fail('Plugin mock FetchExpression requires valid XML.');
      }
      if (root?.name !== 'fetch' || child(root, 'entity')?.attrs?.name !== step.entity)
        fail('Plugin mock FetchExpression must match its source table.');
    }
    return;
  }
  validateMockQueryMetadata(value, step);
}

function validateMockStage(body, step) {
  const operation = String(step.message ?? '').toLowerCase(),
    pre = [10, 20].includes(step.stage);
  let extra = [];
  if (writesTarget(operation) && (pre || step.stage === 40)) extra = ['target'];
  else if (writesTargets(operation) && (pre || step.stage === 40)) extra = ['targets'];
  else if (operation === 'retrievemultiple')
    extra = [...(pre || step.stage === 40 ? ['query'] : []), ...(step.stage === 40 ? ['collection'] : [])];
  else if (operation === 'retrieve' && step.stage === 40) extra = ['entityResult'];
  const allowed = new Set(['error', ...extra]);
  if (Object.keys(body).some((key) => !allowed.has(key)))
    fail(`Plugin mock results do not match this source message/stage${expectedKeys(allowed)}.`);
}

function validatePluginMockBody(body, step) {
  if (!mockKeys(body, ['target', 'targets', 'query', 'collection', 'entityResult', 'error']))
    fail('Plugin mock body must contain supported field/query results or an error.');
  validateMockValues(body);
  if (body.target !== undefined && (!mockMap(body.target) || Object.keys(body.target).some((key) => !mockName(key))))
    fail('Plugin mock target must be a logical field map.');
  if (body.error !== undefined && (!mockKeys(body.error, ['message']) || typeof body.error.message !== 'string'))
    fail('Plugin mock error needs a message.');
  if (body.entityResult !== undefined) validateMockEntity(body.entityResult, step);
  if (body.targets !== undefined) {
    if (!Array.isArray(body.targets) || !body.targets.length || body.targets.length > 1000)
      fail('Plugin mock targets require 1-1000 typed entities.');
    body.targets.forEach((value) => validateMockEntity(value, step));
  }
  if (body.collection !== undefined)
    validateMockCollection(body.collection, (value) => validateMockEntity(value, step));
  if (body.query !== undefined) validateMockQuery(body.query, step);
  if (step) validateMockStage(body, step);
}

/** Runs `check`; a refusal then starts with the `field` it is about, when one is given. */
export function withField(field, check) {
  try {
    return check();
  } catch (error) {
    if (field) error.message = `${field}: ${error.message}`;
    throw error;
  }
}

// `at` names the setting that holds the map; every refusal then says which entry of it is wrong.
export function validateOperationOverrides(overrides, { pluginStep, at } = {}) {
  if (overrides === undefined) return;
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides))
    fail((at ?? 'operations') + ' must map discovered operation keys to local configurations.');
  if (Object.keys(overrides).length > 1000) fail('Too many local operation configurations.');
  for (const [key, value] of Object.entries(overrides)) {
    const problem = operationKeyProblem(key);
    if (problem)
      fail(
        at
          ? `${at}.${shownOperationKey(key)} ${problem}`
          : `Invalid operation key '${shownOperationKey(key)}': it ${problem}`,
      );
    withField(at && `${at}.${key}`, () => validateOperationOverride(key, value, pluginStep));
  }
}

function validateFlowSteps(key, steps) {
  if (
    !key.startsWith('cloud-flow:') ||
    !steps ||
    typeof steps !== 'object' ||
    Array.isArray(steps) ||
    Object.keys(steps).length > 250
  )
    fail('Flow steps must map exact action paths to at most 250 choices.');
  const fields = ['mode', 'status', 'outputs'];
  for (const [action, choice] of Object.entries(steps)) {
    if (
      !action ||
      action.length > 1000 ||
      !choice ||
      typeof choice !== 'object' ||
      Array.isArray(choice) ||
      !['exported', 'mock', 'disabled'].includes(choice.mode) ||
      Object.keys(choice).some((k) => !fields.includes(k)) ||
      (choice.status !== undefined && !['Succeeded', 'Failed', 'Skipped', 'TimedOut'].includes(choice.status))
    )
      fail(`Invalid flow action configuration${expectedKeys(fields)}.`);
  }
}

const CASE_CONDITIONS = ['when', 'targetHas', 'targetLacks', 'message', 'stage'];
const CASE_FIELDS = [...CASE_CONDITIONS, 'mode', 'status', 'body'];
const MAX_CASES = 50;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function validateResponseStatus(status) {
  if (status !== undefined && (!Number.isInteger(status) || status < 200 || status > 599))
    fail('Operation response status must be an integer from 200 to 599.');
}

// The conditions of one case: a filter on the record, columns of the Target, and facts of the registration.
function validateCaseConditions(entry) {
  if (!CASE_CONDITIONS.some((name) => entry[name] !== undefined))
    fail(`A case needs a condition: one or more of ${CASE_CONDITIONS.join(', ')}.`);
  if (entry.when !== undefined && (typeof entry.when !== 'string' || !entry.when.trim() || entry.when.length > 4000))
    fail('when must be an OData filter of at most 4000 characters.');
  for (const name of ['targetHas', 'targetLacks']) {
    const columns = entry[name];
    if (columns === undefined) continue;
    if (
      !Array.isArray(columns) ||
      !columns.length ||
      columns.length > 100 ||
      columns.some((column) => typeof column !== 'string' || !/^[a-z]\w*$/.test(column))
    )
      fail(`${name} must list 1 to 100 logical column names in lower case.`);
  }
  if (
    entry.message !== undefined &&
    (typeof entry.message !== 'string' || !CASE_MESSAGES.has(entry.message.toLowerCase()))
  )
    fail('message must be Create, Update, Delete, CreateMultiple or UpdateMultiple.');
  if (entry.stage !== undefined && ![10, 20, 40].includes(entry.stage)) fail('stage must be 10, 20 or 40.');
}

/** The cases of a plug-in step: each has a condition and the mode of the records that meet it. The first match counts. */
function validateStepCases(key, cases, pluginStep) {
  if (!Array.isArray(cases) || !cases.length || cases.length > MAX_CASES)
    fail(`cases must be a list of 1 to ${MAX_CASES} cases.`);
  for (const [index, entry] of cases.entries())
    withField(`cases[${index}]`, () => {
      if (!isObject(entry)) fail('A case must be an object.');
      const unknown = Object.keys(entry).find((name) => !CASE_FIELDS.includes(name));
      if (unknown !== undefined) fail(`Unknown case field '${unknown}'${expectedKeys(CASE_FIELDS)}.`);
      validateCaseConditions(entry);
      const refused = operationModeProblem(key, entry.mode);
      if (refused) fail(refused);
      validateResponseStatus(entry.status);
      if (entry.body !== undefined) validatePluginMockBody(entry.body, entry.mode === 'mock' ? pluginStep : undefined);
    });
}

/* NOSONAR */ function validateOperationOverride(key, value, pluginStep) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    fail('An operation configuration must be an object.');
  const refused = operationModeProblem(key, value.mode);
  if (refused) fail(refused);
  const isStep = key.startsWith('plugin-step:');
  const fields = ['mode', 'status', 'body', 'steps', 'activation', ...(isStep ? ['cases'] : [])];
  const unknown = Object.keys(value).find((name) => !fields.includes(name));
  if (unknown !== undefined) fail(`Unknown operation configuration field '${unknown}'${expectedKeys(fields)}.`);
  if (value.activation !== undefined && (!key.startsWith('cloud-flow:') || value.activation !== 'local-enabled'))
    fail('Explicit local activation applies only to imported cloud flows.');
  if (value.steps !== undefined) validateFlowSteps(key, value.steps);
  validateResponseStatus(value.status);
  if (Buffer.byteLength(JSON.stringify(value)) > 1024 * 1024) fail('Operation configuration exceeds 1 MiB.');
  if (value.cases !== undefined) validateStepCases(key, value.cases, pluginStep);
  if (isStep && value.body !== undefined)
    validatePluginMockBody(value.body, value.mode === 'mock' ? pluginStep : undefined);
}

export function operationPlaceholder(item) {
  throw new DataError(
    `Configure a local response or handler for ${item.name} in Mirage Operations. This source is discovered but has no active simulation.`,
    501,
    'LocalOperationPlaceholder',
  );
}
