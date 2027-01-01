import { portalField } from './portal-field.mjs';
import { settingsJson } from './native-component-settings.mjs';
import { DataError } from './data-error.mjs';
import { parseFetchXml, planFetch } from './fetchxml-engine.mjs';
import { isAnonymous, serializePermissionFetchXml } from './permission-query.mjs';
import { contextualViewFetchXml, readLookupView } from './native-view.mjs';
import { escapeXmlAttribute } from './paging-validation.mjs';

/** Actions are resolved again from the exported component, never from client configuration. */
export function nativeFormActions(component) {
  const settings = settingsJson(portalField(component ?? {}, 'settings') ?? '', 'form settings');
  if (!settings || typeof settings !== 'object' || Array.isArray(settings))
    throw new DataError('Native form settings must be an object.', 501, 'FormActionConfigurationInvalid');
  const actions = settings?.Actions ?? [];
  if (
    Object.hasOwn(settings ?? {}, 'Actions') &&
    (!Array.isArray(settings.Actions) ||
      actions.some(
        (action) => !action || typeof action !== 'object' || Array.isArray(action) || typeof action.Type !== 'string',
      ))
  )
    throw new DataError(
      'Native form Actions must be an array of action definitions with a Type.',
      501,
      'FormActionConfigurationInvalid',
    );
  return actions;
}

const filterUnsupported = () =>
  new DataError(
    'Native record actions require a supported action type, a filter criterion and a read provider.',
    501,
    'FormActionFilterUnsupported',
  );
// A criterion that cannot be evaluated refuses the request of the action (403), with the reason. Delete, Deactivate and
// Activate still show their button (nativeFormActionShown); the request of the first two asks no criterion.
const criterionRefused = (reason) =>
  new DataError(
    `The action's filter criteria cannot be evaluated: ${reason} The request of the action is refused.`,
    403,
    'FormActionFilterUnsupported',
  );

// These plans only look at the query. The read that follows applies the link and condition limits of the platform settings.
const READ_LIMITS = Object.freeze({
  links: Infinity,
  linksAndFilters: Infinity,
  conditionsAndLinks: Infinity,
  linkDepth: Infinity,
});

/*
 * The criterion as the request of the action reads it: a full <fetch>, or a bare <filter> fragment as a filter on the
 * form table. LOCAL MODEL: the answer of the hosted request is not recorded, only the button (nativeFormActionShown).
 */
function criterionFetchXml(filter, entity) {
  const text = filter.trim();
  if (/^<filter[\s/>]/i.test(text))
    return `<fetch><entity name="${escapeXmlAttribute(entity)}">${text}</entity></fetch>`;
  return text;
}

/** Evaluate the selected record against an exported action criterion using regular table permissions. */
function nativeFormActionQuery(filter, { entity, idColumn, recordId, identity, context }) {
  let plan;
  try {
    const bound = contextualViewFetchXml(criterionFetchXml(filter, entity), { ...context, identity });
    plan = planFetch(parseFetchXml(bound), { limits: READ_LIMITS });
  } catch (error) {
    throw criterionRefused(`it is not a valid FetchXML query or filter (${error.message}).`);
  }
  const { fetch, root, links, aggregate } = plan;
  const aggregates = [root, ...links].some((node) =>
    node.children.some(
      ({ name, attrs }) =>
        name === 'attribute' && (attrs.aggregate || attrs.rowaggregate || attrs.dategrouping || attrs.groupby),
    ),
  );
  // LOCAL MODEL: the hosted request under an aggregate criterion is not recorded, so it is refused.
  if (aggregate || aggregates)
    throw criterionRefused('an aggregate or grouped FetchXML criterion has no per-record result (not recorded).');
  if (root.attrs.name.toLowerCase() !== entity.toLowerCase())
    throw criterionRefused(`it queries ${root.attrs.name}, not the form table ${entity}.`);
  return formRecordQuery(fetch, root, idColumn, recordId);
}

const recordFilter = (idColumn, recordId) => ({
  name: 'filter',
  attrs: { type: 'and' },
  children: [{ name: 'condition', attrs: { attribute: idColumn, operator: 'eq', value: recordId }, children: [] }],
});

function formRecordQuery(fetch, root, idColumn, recordId, limited = false) {
  const fields = root.children.filter((node) => node.name === 'attribute');
  const projectsId =
    !fields.length ||
    root.children.some((node) => node.name === 'all-attributes') ||
    fields.some(({ attrs }) => !attrs.alias && attrs.name.toLowerCase() === idColumn.toLowerCase());
  // The match reads the record key from each row. A portal read is distinct by default (the permission compiler
  // qualifies it, lib/permission-query.mjs) and a distinct row carries only its selected columns, so select the key.
  if (!projectsId) root.children.push({ name: 'attribute', attrs: { name: idColumn }, children: [] });
  if (!limited) root.children.push(recordFilter(idColumn, recordId));
  return serializePermissionFetchXml(fetch, 0, false);
}

const recordKey = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();

/** Check the selected key against the exported view under the same visitor as the rendered lookup. */
export async function lookupViewContains(view, { entity, idColumn, recordId, website, identity, readProvider }) {
  const xml = contextualViewFetchXml(view.fetchXml, { identity, website });
  const { fetch, root, aggregate } = planFetch(parseFetchXml(xml), { limits: READ_LIMITS });
  if (aggregate || root.attrs.name.toLowerCase() !== entity) return false;
  // Adding an ID filter before TOP or an explicit later page would change the eligible records.
  const limited = fetch.attrs.top != null || Number(fetch.attrs.page) > 1 || fetch.attrs['paging-cookie'] != null;
  const query = formRecordQuery(fetch, root, idColumn, recordId, limited);
  const rows = await readLookupView(query, readProvider, identity);
  return rows.some((row) => recordKey(row[idColumn]) === recordKey(recordId));
}

/**
 * The actions whose button posts to a service of the portal that knows no form: the criterion hides the button and never
 * refuses the request (recorded 2026-12-24, two runs). Table permissions alone decide who may send it.
 */
const SERVICE_ACTIONS = new Set(['DeleteAction', 'DeactivateAction', 'ActivateAction']);
export const isServiceAction = (action) => SERVICE_ACTIONS.has(action.Type);
const isRecordAction = (action) =>
  nativeFormWorkflowId(action) || Object.values(NATIVE_STATE_ACTIONS).some(({ type }) => type === action.Type);

const COLUMN_NODES = new Set(['attribute', 'all-attributes', 'no-attrs']);
const withoutColumns = (node) => ({
  ...node,
  children: node.children.filter(({ name }) => !COLUMN_NODES.has(name)).map(withoutColumns),
});

/**
 * The query the portal sends for a criterion (recorded 2026-12-24, two runs): the authored fetch with its attributes,
 * without columns, and with the row as its last filter. A criterion the portal does not ask gives the `reason` instead.
 */
function shownCriterion(filter, { entity, identity, context }, rows) {
  if (typeof filter !== 'string') return { reason: 'it is not a FetchXML string' };
  if (/^\s*<filter[\s/>]/i.test(filter)) return { reason: 'it is a filter without a fetch' };
  let fetch;
  try {
    fetch = parseFetchXml(contextualViewFetchXml(filter.trim(), { ...context, identity }));
  } catch (error) {
    return { reason: `it is not a valid FetchXML query (${error.message})` };
  }
  const root = fetch.children.find((node) => node.name === 'entity');
  const table = root?.attrs.name ?? '';
  if (table.toLowerCase() !== entity.toLowerCase())
    return { reason: `it queries ${table || 'no table'}, not the table ${entity}` };
  const asked = withoutColumns(root);
  asked.children.unshift({ name: 'no-attrs', attrs: {}, children: [] });
  asked.children.push(rows);
  return {
    query: serializePermissionFetchXml({ ...fetch, children: [asked] }, 0, false),
    aggregate: fetch.attrs.aggregate === 'true',
  };
}

/**
 * The query the portal sends for the criterion of a list's or subgrid's row action: as that of a form button, but for all
 * rows of a page, with their ids as its last filter (recorded 2026-12-24, one run).
 */
export function rowActionCriterion(filter, scope, recordIds) {
  const values = recordIds.map((id) => ({ name: 'value', attrs: {}, children: [], text: id }));
  const condition = { name: 'condition', attrs: { attribute: scope.idColumn, operator: 'in' }, children: values };
  return shownCriterion(filter, scope, { name: 'filter', attrs: { type: 'and' }, children: [condition] });
}

/**
 * The criterion query for a connected portal, which is asked through its Web API: the same rows with the key as the only
 * column. Whether that API takes the recorded query is not recorded.
 */
export function connectedCriterionFetchXml(xml, idColumn) {
  const fetch = parseFetchXml(xml);
  delete fetch.attrs.aggregate;
  const root = fetch.children[0];
  root.children[0] = { name: 'attribute', attrs: { name: idColumn }, children: [] };
  return serializePermissionFetchXml(fetch, 0, false);
}

/**
 * The rows that a criterion query answers. The table permission does not limit it: it was checked before, when the form or
 * the grid read its rows (recorded 2026-12-24, two runs). Only that is lifted. A caller tells the visitor only which buttons
 * are offered, never a row or a value of the answer.
 */
export async function criterionRows(query, { readProvider, identity }) {
  const result = await readProvider.fetchXml(query, identity, { actionCriterion: true, uncheckedRows: true });
  return result.entities ?? result.value ?? [];
}

const matchesRow = async (query, scope) => (await criterionRows(query, scope)).length > 0;

/** Asks a criterion once per render: actions with the same criterion share the answer (`scope.asked`). */
function askCriterion(query, scope) {
  const asked = scope.asked ?? new Map();
  if (!asked.has(query)) asked.set(query, matchesRow(query, scope));
  return asked.get(query);
}

/**
 * Whether the button of an action is shown. For Delete, Deactivate and Activate only a criterion that was asked and
 * answered with no row hides it; one that is not asked, or whose query fails, hides nothing (recorded 2026-12-24, two
 * runs). Every other action, Close Case for example, is not recorded: its button follows its request
 * (nativeFormActionApplies), which throws for a criterion that cannot be evaluated.
 * `scope.report(message)` tells the developer about a criterion without effect.
 */
export async function nativeFormActionShown(action, scope) {
  if (!isServiceAction(action)) return nativeFormActionApplies(action, scope);
  const filter = action.FilterCriteria;
  if (!filter) return true;
  const { query, reason } = shownCriterion(filter, scope, recordFilter(scope.idColumn, scope.recordId));
  const without = (cause) => {
    scope.report?.(`The action's filter criteria has no effect on its button: ${cause}. The button is always shown.`);
    return true;
  };
  if (reason) return without(reason);
  if (typeof scope.readProvider?.fetchXml !== 'function') throw filterUnsupported();
  try {
    return await askCriterion(query, scope);
  } catch (error) {
    // A query that cannot run is the recorded failure. Any other error (no right, no connection) is not the criterion's.
    if (error?.status !== 400 && error?.code !== 'UnknownEntity') throw error;
    return without(`its query fails (${error.message})`);
  }
}

const REFUSED_FORM_ACTIONS = Object.freeze({ DeleteAction: 'delete', DeactivateAction: 'update' });

/**
 * A form that is refused for one row still asks the criteria of its buttons for that row, as for a row in reach, and
 * drops the answers. Recorded 2026-12-24, two runs: a signed-in contact with Read, Write and Delete under a Contact
 * permission, Delete and Deactivate. Nothing is asked in any other case. `grants(operation)` are the visitor's permissions
 * for that right on the table.
 */
export async function askCriteriaOfRefusedForm(actions, { grants, ...scope }) {
  const holds = (operation) => {
    const held = grants(operation);
    return held.length > 0 && held.every((grant) => grant.scope === 'contact');
  };
  if (isAnonymous(scope.identity) || !holds('read')) return;
  const asked = new Map();
  for (const action of actions)
    if (
      action.FilterCriteria &&
      Object.hasOwn(REFUSED_FORM_ACTIONS, action.Type) &&
      holds(REFUSED_FORM_ACTIONS[action.Type])
    )
      // The form is not drawn: neither the answer nor a failure of the query reaches the page.
      await nativeFormActionShown(action, { ...scope, asked }).catch(() => {});
}

/**
 * Whether the request of a configured state action may run, checked again inside its write. Deactivate runs whatever its
 * criterion answers, as its service does. LOCAL MODEL for the others: they need a criterion that can be evaluated and that
 * matches the record. This is Mirage's own form endpoint; the button of Activate posts to its service, which asks nothing.
 */
export async function nativeFormActionAllowed(action, scope) {
  const asksNothing = isServiceAction(action) && action.Type !== 'ActivateAction';
  return asksNothing || nativeFormActionApplies(action, scope);
}

/** Evaluate the selected record against an exported action criterion using regular table permissions. */
export async function nativeFormActionApplies(action, scope) {
  if (!isRecordAction(action)) throw filterUnsupported();
  const filter = action.FilterCriteria;
  if (!filter) return true;
  if (typeof filter !== 'string') throw criterionRefused('it is not a FetchXML string.');
  // Live mode evaluates through the live read provider (the connected portal's Web API), as local mode through the store.
  if (scope.available === false || typeof scope.readProvider?.fetchXml !== 'function') throw filterUnsupported();
  const query = nativeFormActionQuery(filter, scope);
  let result;
  try {
    result = await scope.readProvider.fetchXml(query, scope.identity);
  } catch (error) {
    if (error?.code !== 'UnsupportedQuery') throw error;
    throw criterionRefused(`its query cannot be read (${error.message}).`);
  }
  return (result.entities ?? result.value ?? []).some(
    (row) => recordKey(row[scope.idColumn]) === recordKey(scope.recordId),
  );
}

export const NATIVE_FORM_WORKFLOW = 'WorkflowAction';

export function nativeFormWorkflowId(action) {
  if (action?.Type !== NATIVE_FORM_WORKFLOW || typeof action.WorkflowId !== 'string') return null;
  const id = action.WorkflowId.trim()
    .toLowerCase()
    .replace(/^\{([^{}]+)\}$/, '$1');
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) ? id : null;
}

/*
 * Basic Form record actions that set the record's state (Learn power-pages/configure/basic-forms, "Basic form action
 * configuration"). Activate and Deactivate apply to any table. The table-specific actions follow the legacy portal's
 * EntityActionController and CoreDataAdapter (Adxstudio, open source): `table` is the only table the action is offered
 * for, `status` the fixed status reason the legacy adapter passes (otherwise the state's default status), and `close`
 * the close activity its Dataverse message creates (CloseIncident: incidentresolution; Win/LoseOpportunity:
 * opportunityclose) in the same write. `resolution` 'posted' takes the visitor's subject and description (Resolve
 * Case); 'configured' the action's DefaultResolution and DefaultResolutionDescription (Close Case).
 */
export const NATIVE_STATE_ACTIONS = Object.freeze({
  deactivate: { type: 'DeactivateAction', button: 'DeactivateButton', label: 'Deactivate', state: 1 },
  activate: { type: 'ActivateAction', button: 'ActivateButton', label: 'Activate', state: 0 },
  'close-case': {
    source: (state) => state === 0,
    refusal: 'The case is not active.',
    type: 'CloseIncidentAction',
    table: 'incident',
    label: 'Close Case',
    state: 1,
    status: 5,
    message: 'The case has been closed.',
    close: { table: 'incidentresolution', lookup: 'incidentid', resolution: 'configured' },
  },
  'resolve-case': {
    source: (state) => state === 0,
    refusal: 'The case is not active.',
    type: 'ResolveCaseAction',
    table: 'incident',
    label: 'Resolve Case',
    state: 1,
    status: 5,
    message: 'The case has been resolved.',
    close: { table: 'incidentresolution', lookup: 'incidentid', resolution: 'posted' },
  },
  'reopen-case': {
    source: (state) => state !== 0,
    refusal: 'The case is already active.',
    type: 'ReopenCaseAction',
    table: 'incident',
    label: 'Reopen Case',
    state: 0,
    message: 'The case has been reopened.',
  },
  'cancel-case': {
    source: (state) => state === 0,
    refusal: 'The case is not active.',
    type: 'CancelCaseAction',
    table: 'incident',
    label: 'Cancel Case',
    state: 2,
    message: 'The case has been canceled.',
    cancelActivities: true,
  },
  'hold-opportunity': {
    source: (state, status) => state === 0 && status !== 2,
    refusal: 'The opportunity is not open or is already on hold.',
    type: 'SetOpportunityOnHoldAction',
    table: 'opportunity',
    label: 'Set On Hold',
    state: 0,
    status: 2,
    message: 'The opportunity has been set on hold.',
  },
  // ReopenOpportunity: open with In Progress (1) for a partner-created opportunity, else the partner portal's Accepted
  // status (100000003, OpportunityStatusCode in the legacy CoreDataAdapter); a table without that status reason refuses.
  'reopen-opportunity': {
    source: (state) => state !== 0,
    refusal: 'The opportunity is already open.',
    type: 'ReopenOpportunityAction',
    table: 'opportunity',
    label: 'Reopen',
    state: 0,
    status: (row) => (row?.adx_partnercreated === true ? 1 : 100000003),
    message: 'The opportunity has been reopened.',
  },
  'win-opportunity': {
    source: (state) => state === 0,
    refusal: 'The opportunity is not open.',
    type: 'WinOpportunityAction',
    table: 'opportunity',
    label: 'Close as Won',
    state: 1,
    status: 3,
    message: 'The opportunity has been closed as won.',
    close: { table: 'opportunityclose', lookup: 'opportunityid', subject: 'Opportunity won via Web Portal' },
  },
  'lose-opportunity': {
    source: (state) => state === 0,
    refusal: 'The opportunity is not open.',
    type: 'LoseOpportunityAction',
    table: 'opportunity',
    label: 'Close as Lost',
    state: 2,
    status: 4,
    message: 'The opportunity has been closed as lost.',
    close: { table: 'opportunityclose', lookup: 'opportunityid', subject: 'Opportunity closed as lost via Web Portal' },
  },
  // ActivateQuote: SetState Active (1), In Progress (2) (QuoteState/QuoteStatusCode of the legacy CoreDataAdapter).
  'activate-quote': {
    source: (state) => state === 0,
    refusal: 'Only a draft quote can be activated.',
    type: 'ActivateQuoteAction',
    table: 'quote',
    label: 'Activate Quote',
    state: 1,
    status: 2,
    message: 'The quote has been activated.',
  },
  // The Dynamics 365 message actions (legacy EntityActionController): each runs its Dataverse messages as the site's
  // application user after the record's Update right and, for a conversion, the Create right on the new record's table.
  'calculate-opportunity': {
    type: 'CalculateOpportunityAction',
    table: 'opportunity',
    label: 'Calculate Value',
    message: 'The opportunity value has been calculated.',
    messages: ({ recordId }) => [
      { method: 'GET', url: `CalculateActualValueOpportunity(OpportunityId='${recordId}')` },
    ],
  },
  'convert-quote': {
    source: (state) => state === 0 || state === 1,
    refusal: 'Only a draft or active quote can be converted to an order.',
    type: 'ConvertQuoteToOrderAction',
    table: 'quote',
    label: 'Create Order',
    creates: 'salesorder',
    message: 'The order has been created.',
    // The legacy service activates a quote that is not active and wins one that is not won (both read the state before
    // either step), then converts it.
    messages: ({ recordId, state, subject }) => [
      ...(state === 1 ? [] : [{ update: { statecode: 1, statuscode: 2 } }]),
      ...(state === 2
        ? []
        : [
            {
              method: 'POST',
              url: 'WinQuote',
              payload: { QuoteClose: { subject, 'quoteid@odata.bind': `/quotes(${recordId})` }, Status: -1 },
            },
          ]),
      { method: 'GET', url: `ConvertQuoteToSalesOrder(QuoteId='${recordId}')` },
    ],
    subject: 'Quote Closed from Web ',
  },
  'convert-order': {
    source: (state) => state !== 2,
    refusal: 'A canceled order cannot be converted to an invoice.',
    type: 'ConvertOrderToInvoiceAction',
    table: 'salesorder',
    label: 'Create Invoice',
    creates: 'invoice',
    message: 'The invoice has been created.',
    messages: ({ recordId }) => [{ method: 'GET', url: `ConvertSalesOrderToInvoice(SalesOrderId='${recordId}')` }],
  },
  // QualifyLead: the legacy EntityActionController checks Write on the lead and Create on contact, account and opportunity,
  // and its CoreDataAdapter qualifies with every record created, the "US Dollar" currency (else the first currency) and
  // the Qualified status (3), whatever the dialog posts.
  'qualify-lead': {
    source: (state) => state === 0,
    refusal: 'The lead is not open.',
    type: 'QualifyLeadAction',
    table: 'lead',
    label: 'Qualify',
    creates: ['contact', 'account', 'opportunity'],
    message: 'The lead has been qualified.',
    messages: ({ recordId, currencyId }) => [
      {
        method: 'POST',
        url: `leads(${recordId})/Microsoft.Dynamics.CRM.QualifyLead`,
        payload: {
          CreateAccount: true,
          CreateContact: true,
          CreateOpportunity: true,
          ...(currencyId
            ? {
                OpportunityCurrencyId: {
                  '@odata.type': 'Microsoft.Dynamics.CRM.transactioncurrency',
                  transactioncurrencyid: currencyId,
                },
              }
            : {}),
          Status: 3,
        },
      },
    ],
    currency: true,
  },
  // UpdatePipelinePhase (legacy EntityActionController.UpdatePipelinePhase): the dialog posts a Sales Stage option, its
  // label as the step name and a description; the opportunity takes stepname and salesstage, and a note on it records
  // "Updated Pipeline Phase: <step name>" with the description as its text. The legacy link shows only on an open one.
  'update-pipeline-phase': {
    source: (state) => state === 0,
    refusal: 'The opportunity is not open.',
    type: 'UpdatePipelinePhaseAction',
    table: 'opportunity',
    label: 'Update Pipeline Phase',
    message: 'The pipeline phase has been updated.',
    pipeline: true,
  },
  'generate-quote': {
    source: (state) => state === 0,
    refusal: 'The opportunity is not open.',
    type: 'GenerateQuoteFromOpportunityAction',
    table: 'opportunity',
    label: 'Generate Quote',
    creates: 'quote',
    message: 'The quote has been generated.',
    messages: ({ recordId }) => [{ method: 'GET', url: `GenerateQuoteFromOpportunity(OpportunityId='${recordId}')` }],
  },
});

// A table action's record must be in the state its message accepts (the legacy grid shows each link only then, and
// CloseIncident, Win/LoseOpportunity, SetState and the conversions refuse another): refused before any write. The
// InvalidStateTransition inner code 0x8004F00E is the one Mirage's state transitions use; the native code is not captured.
const STATE_REFUSED = '0x8004F00E';
/** Throws when `row`'s state does not allow the table action `key`; actions without a rule accept any state. */
export function assertActionSource(key, row) {
  const spec = NATIVE_STATE_ACTIONS[key];
  if (!spec?.source) return;
  const value = (column) => Number(row?.[column]?.value ?? row?.[column] ?? 0);
  if (!spec.source(value('statecode'), value('statuscode')))
    throw new DataError(spec.refusal, 400, 'InvalidStateTransition', { innerCode: STATE_REFUSED });
}

/** The opportunity's Sales Stage options ({ value, label }) for the Update Pipeline Phase dialog, from metadata. */
export function pipelinePhaseOptions(entity, { metadata, store, schema } = {}) {
  const field =
    metadata?.entities?.[entity]?.fields?.salesstage ??
    store?.fieldDefinition?.(entity, 'salesstage') ??
    schema?.fields?.find((item) => item.name === 'salesstage');
  return (field?.options ?? [])
    .map((option) => ({
      value: Number(option.value),
      label: String(
        option.label ?? option.labels?.[1033] ?? Object.values(option.labels ?? {})[0] ?? option.value ?? '',
      ),
    }))
    .filter((option) => Number.isSafeInteger(option.value));
}

// The note's text column (annotation.notetext) holds at most 100,000 characters (Learn annotation table reference), as
// the notes dialog's textarea limits it.
const PIPELINE_DESCRIPTION_MAX = 100_000;
const pipelineRefused = (message) => new DataError(message, 400, 'FormActionPipelinePhaseInvalid');
// A posted Sales Stage: an integer, or the decimal digits of one (the select posts its option value as text).
function postedStage(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

/**
 * The posted pipeline phase ({ salesStage, description }) as the writes the legacy action makes: the step name is the
 * option's label (the dialog posts the selected option's text). A missing, empty or non-integer stage, one that is not
 * an option, and a missing, blank or too long description (the dialog marks it required) are refused before any write.
 */
export function pipelinePhaseWrites(entity, posted, context = {}) {
  const stage = postedStage(posted?.salesStage);
  const option = stage == null ? null : pipelinePhaseOptions(entity, context).find((item) => item.value === stage);
  if (!option) throw pipelineRefused("The pipeline phase must be one of the opportunity's Sales Stage options.");
  const description = posted?.description;
  if (typeof description !== 'string' || !description.trim())
    throw pipelineRefused('The Description of Update field is required.');
  if (description.length > PIPELINE_DESCRIPTION_MAX)
    throw pipelineRefused(
      `The Description of Update exceeds the maximum length of ${PIPELINE_DESCRIPTION_MAX.toLocaleString('en-US')} characters.`,
    );
  return {
    update: { stepname: option.label, salesstage: option.value },
    note: { subject: `Updated Pipeline Phase: ${option.label}`, notetext: description },
  };
}

/** The record action key (NATIVE_STATE_ACTIONS) of an exported Basic Form action type, or null. */
export function nativeStateActionKey(type) {
  return Object.entries(NATIVE_STATE_ACTIONS).find(([, spec]) => spec.type === type)?.[0] ?? null;
}

/** A managed table's status values are not necessarily the standard 1/2 pair. `context.row`: the record a status rule reads. */
export function nativeActionStateValues(entity, action, context = {}) {
  const spec = NATIVE_STATE_ACTIONS[action];
  const status = typeof spec?.status === 'function' ? spec.status(context.row) : spec?.status;
  return stateValues(entity, spec?.state, status, context);
}

/** The { statecode, statuscode } of `state` with `status`, or its default status (SetState status -1), from metadata. */
export function stateValues(entity, state, fixedStatus, { metadata, store, schema } = {}) {
  const fields = metadata?.entities?.[entity]?.fields ?? {};
  const definition = (name) =>
    fields[name] ?? store?.fieldDefinition?.(entity, name) ?? schema?.fields?.find((field) => field.name === name);
  const stateField = definition('statecode'),
    statusField = definition('statuscode');
  const selected = (stateField?.states ?? stateField?.options ?? []).find((option) => Number(option.value) === state);
  const statuses = (statusField?.statuses ?? statusField?.options ?? []).filter(
    (option) => Number(option.state) === state,
  );
  let status;
  if (fixedStatus != null) status = statuses.find((option) => Number(option.value) === fixedStatus);
  else if (selected?.defaultStatus == null) status = statuses.length === 1 ? statuses[0] : null;
  else status = statuses.find((option) => Number(option.value) === Number(selected.defaultStatus));
  return selected && status ? { statecode: state, statuscode: Number(status.value) } : null;
}

const RESOLUTION_REQUIRED = {
  both: 'The Resolution and Description of Resolution fields are required.',
  subject: 'The Resolution field is required.',
  description: 'The Description of Resolution field is required.',
};
const blank = (value) => typeof value !== 'string' || !value.trim();
// DateTime.Now.ToString(CultureInfo.InvariantCulture): MM/dd/yyyy HH:mm:ss.
export const invariantNow = (now) => {
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(now.getMonth() + 1)}/${pad(now.getDate())}/${now.getFullYear()} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
};

/**
 * The close activity a table-specific action creates with its state change, as { table, values }, or null. A Resolve Case
 * without both a subject and a description is refused as the legacy service refuses it (403, before any write).
 */
export function nativeCloseActivity(key, { configured = {}, resolution = null, now = new Date() } = {}) {
  const close = NATIVE_STATE_ACTIONS[key]?.close;
  if (!close) return null;
  if (close.resolution === 'posted') {
    const subject = resolution?.subject,
      description = resolution?.description;
    let missing = null;
    if (blank(subject) && blank(description)) missing = 'both';
    else if (blank(subject)) missing = 'subject';
    else if (blank(description)) missing = 'description';
    if (missing) throw new DataError(RESOLUTION_REQUIRED[missing], 403, 'FormActionResolutionRequired');
    return { table: close.table, lookup: close.lookup, values: { subject, description } };
  }
  // Close Case: the texts the grid posts (the link's DefaultResolution), else the action's, else the legacy defaults.
  const first = (...values) => values.find((value) => !blank(value));
  if (close.resolution === 'configured')
    return {
      table: close.table,
      lookup: close.lookup,
      values: {
        subject: first(resolution?.subject, configured.DefaultResolution) ?? 'Case Closed',
        description:
          first(resolution?.description, configured.DefaultResolutionDescription) ?? 'Case Closed via Web Portal',
      },
    };
  return { table: close.table, lookup: close.lookup, values: { subject: close.subject + invariantNow(now) } };
}
