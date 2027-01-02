import { throughGridOrBasicForm, throughService } from './inactive-parent.mjs';
import { stripMarkupTags } from './strip-markup-tags.mjs';
import { parseGridSortExpression } from './grid-sort-expression.mjs';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  isUnlinkedScope,
  limitText,
  passesLinkLimit,
  unlinkedScopeFinding,
  unreportedFinding,
} from './permission-limit.mjs';
import { DataError } from './data-error.mjs';
import { collectFetchXmlPages } from './paging-validation.mjs';
import { csvCell } from './csv.mjs';
import { isExactNumeric } from './exact-numeric.mjs';
import { isElastic } from './dataverse-elastic.mjs';
import { contextualViewFetchXml, xmlEscape, parseFetchTree, serializeFetchTree } from './native-view.mjs';
import {
  canonicalId as canonical,
  scalarValue as scalar,
  localizedText,
  settingsJson,
} from './native-component-settings.mjs';
import { portalRecordWrites } from './portal-record-writes.mjs';
import { parseDateValue, choiceFieldOptions, fieldKind, formatNumber, formattedValue } from './dataverse-values.mjs';
import { isTimeZoneName, zoneFormatter } from './portal-query-time-zone.mjs';
import { baseCurrency } from './record-currency.mjs';
import { portalField } from './portal-field.mjs';
import { normalizePortalPath } from './portal-path.mjs';
import { solutionWebResourceFile } from './solution-web-resources.mjs';
import {
  dynamicFilterColumn,
  filterLink,
  filterOptionNodes,
  isDateGroup,
  isDynamicCondition,
  isTextCondition,
  metaFilterDistinct,
  metaFilterGroups,
} from './metafilters.mjs';
import { assertPlatformCondition } from './dataverse-condition-checks.mjs';
import { byActionIndex, gridItemActions } from './grid-item-actions.mjs';
import { signInAddress, siteSetting } from './redirects.mjs';
import { sendPlatformError } from './portal-file-api.mjs';
import { webServerPage } from './dataverse-request-path.mjs';
import { permissionRules } from './permission-rules.mjs';
import { isAnonymous, unlinkedScopeError, unlinkedScopeGrant } from './permission-query.mjs';
import { respondedJson } from './private-site-challenge.mjs';
import { closeActivityValues, notesFilter, openRegardingActivities, runFormMessageAction } from './form-service.mjs';
import {
  activityTables,
  displayAllActivitiesOnTimeline,
  notesRichTextEnabled,
  PORTAL_COMMENT_TABLE,
  PORTAL_TIMELINE_VIEW_ID,
  portalTimelineView,
  richTextIsEmpty,
  sanitizeActivityHtml,
  sanitizeNoteHtml,
  TIMELINE_DEFAULT_PAGE_SIZE,
  TIMELINE_MAX_PAGE_SIZE,
  timelineViewSelection,
} from './portal-timeline.mjs';
import { TIMELINE_FAILURE_MESSAGE, timelineFileAccepted, timelineFileFits } from './timeline-files.mjs';
import {
  platformResourceHeaders,
  siteHeaders,
  notModified,
  PAGE_HEADERS,
  contentDisposition,
} from './response-headers.mjs';
import {
  hasTimelineMetadata,
  isTimelineCell,
  missingCommentRights,
  timelineCommentRules,
} from './native-form-timeline.mjs';
import {
  NATIVE_STATE_ACTIONS,
  assertActionSource,
  nativeActionStateValues,
  nativeCloseActivity,
  nativeFormActionApplies,
  nativeFormWorkflowId,
} from './native-form-actions.mjs';
import { disabledItemActionLinks } from './grid-action-criteria.mjs';
import { handleImplicitGrant } from './auth-token.mjs';
import { standardFields, systemSubgridRelationship } from './dataverse-standard.mjs';
import { sameToken } from './admin-origin.mjs';
import { handleODataFeed } from './odata-feeds.mjs';
import {
  bootstrapVariant,
  bundleSourcesFor,
  platformBundleFor,
  localAspNetScript,
  isManagedFrameworkBundle,
} from './platform-manifest.mjs';
import { adapterEnabled } from './local-overrides.mjs';
import {
  attributeMetadata,
  attributeTypeDisplayName,
  attributeTypeNumber,
  withColumnFacts,
} from './attribute-metadata.mjs';
import {
  calendarSettings,
  calendarLanguageScript,
  calendarEvents,
  calendarIcs,
  calendarRange,
  CALENDAR_RANGE_ERRORS,
  parseCalendarPath,
} from './list-views.mjs';
import { CALENDAR_TEMPLATES } from './entitylist-calendar-templates.mjs';
import { clientDateControlsRuntime } from './date-controls.mjs';
import { readFileSync } from 'node:fs';
import {
  subgridSettings,
  subgridActionApplies,
  subgridActionUrl,
  deletePortalSubgridRecord,
} from './subgrid-actions.mjs';
import { statusFromHttp } from './trace-store.mjs';
import { decimalCell, xlsxWorkbook } from './xlsx-writer.mjs';
import { applyPcfGridFilter, pcfGridUpdate } from './pcf-grid-query.mjs';
import { requestChunks } from './http-body.mjs';
import { clockFunction, systemClock, tokenNow } from './runtime-clock.mjs';

/*
 * Local equivalents of the native Power Pages grid, lookup, subgrid, notes and
 * annotation services. Local contracts are documented in
 * mirage/docs/forms-lists-parity.md: POST bodies use camelCase, responses PascalCase,
 * the anti-forgery header is __RequestVerificationToken and the opaque
 * Base64SecureConfiguration is issued by the server and verified here.
 */

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (message, status = 400, code = 'InvalidRequest') => {
  throw new DataError(message, status, code);
};
const chooseLazily = (condition, yes, no) => {
  if (condition()) return yes();
  return no();
};
const safeName = (value) => /^[a-z_][a-z0-9_]*$/i.test(String(value ?? ''));
const childNodes = (node, name) => (node?.children ?? []).filter((child) => child.name === name);
const rootEntity = (fetch) => {
  const entity = childNodes(fetch, 'entity')[0];
  if (!entity) fail('FetchXML requires one entity', 400, 'UnsupportedQuery');
  return entity;
};
const linkAliases = (node, out = new Map()) => {
  for (const link of childNodes(node, 'link-entity')) {
    if (link.attrs.alias) out.set(link.attrs.alias, { link, source: node.attrs.name });
    linkAliases(link, out);
  }
  return out;
};

// ---- Opaque configuration. Native Power Pages protects the serialized view
// configuration with its machine key; locally an HMAC with a process key binds
// the identifiers that the server re-resolves from the selected sources.

const CONFIGURATION_KEY = randomBytes(32);
export function protectConfiguration(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = createHmac('sha256', CONFIGURATION_KEY).update(body).digest('base64url');
  return Buffer.from(`${body}.${mac}`).toString('base64');
}
export function unprotectConfiguration(token) {
  if (typeof token !== 'string' || !token || token.length > 16384) fail('Invalid_Request', 403, 'Invalid_Request');
  let text;
  try {
    text = Buffer.from(token, 'base64').toString('utf8');
  } catch {
    fail('Invalid_Request', 403, 'Invalid_Request');
  }
  const [body, mac] = text.split('.');
  if (!body || !mac) fail('Invalid_Request', 403, 'Invalid_Request');
  const expected = createHmac('sha256', CONFIGURATION_KEY).update(body).digest();
  let supplied;
  try {
    supplied = Buffer.from(mac, 'base64url');
  } catch {
    fail('Invalid_Request', 403, 'Invalid_Request');
  }
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
    fail('Invalid_Request', 403, 'Invalid_Request');
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    fail('Invalid_Request', 403, 'Invalid_Request');
  }
}

// ---- Metadata resolution shared by server rendering and the data services.

const ACTION_TYPES = {
  'CrmEntityFormView-DetailsAction': 1,
  'CrmEntityFormView-EditAction': 2,
  'CrmEntityFormView-CreateAction': 3,
  'CrmEntityFormView-DeleteAction': 4,
  'CrmEntityFormView-AssociateAction': 5,
  'CrmEntityFormView-DisassociateAction': 6,
  'CrmEntityFormView-WorkflowAction': 7,
  // The name a PAC export gives the maker's workflow action (stored as Adxstudio JsonConfiguration.WorkflowAction).
  WorkflowAction: 7,
  'CrmEntityFormView-DownloadAction': 8,
  DeactivateAction: 17,
  ActivateAction: 18,
  'CrmEntityFormView-CreateRelatedRecordAction': 29,
};
// The table-specific record actions (legacy LinkActionType and EntityActionController routes): type, service route
// and default label.
const RECORD_ACTION_LINKS = {
  CloseIncidentAction: [9, 'action-close-case', 'fa-check-circle', 'Close Case'],
  QualifyLeadAction: [10, 'action-qualify-lead', 'fa-check', 'Qualify'],
  ConvertQuoteToOrderAction: [11, 'action-convert-quote', 'fa-clipboard', 'Create Order'],
  ConvertOrderToInvoiceAction: [12, 'action-convert-order', 'fa-clipboard', 'Create Invoice'],
  CalculateOpportunityAction: [13, 'action-calculate-opportunity', 'fa-calculator', 'Calculate Value'],
  ResolveCaseAction: [14, 'action-resolve-case', 'fa-check-circle', 'Resolve Case'],
  ReopenCaseAction: [15, 'action-reopen-case', 'fa-reply', 'Reopen Case'],
  CancelCaseAction: [16, 'action-cancel-case', 'fa-times', 'Cancel Case'],
  ActivateQuoteAction: [19, 'action-activate-quote', 'fa-check-square-o', 'Activate Quote'],
  SetOpportunityOnHoldAction: [20, 'action-set-opportunity-on-hold', 'fa-exclamation-circle', 'Set On Hold'],
  WinOpportunityAction: [21, 'action-win-opportunity', 'fa-check-square-o', 'Close as Won'],
  LoseOpportunityAction: [22, 'action-lose-opportunity', 'fa-ban', 'Close as Lost'],
  GenerateQuoteFromOpportunityAction: [23, 'action-generate-quote', 'fa-clipboard', 'Generate Quote'],
  // The legacy route has no "action-" prefix (PortalAreaRegistration PortalReopenOpportunity).
  ReopenOpportunityAction: [25, 'reopen-opportunity', 'fa-reply', 'Reopen'],
};
for (const [name, [type]] of Object.entries(RECORD_ACTION_LINKS)) {
  ACTION_TYPES[name] = type;
  ACTION_TYPES[`CrmEntityFormView-${name}`] = type;
}
const recordActionLink = (type) => Object.values(RECORD_ACTION_LINKS).find(([candidate]) => candidate === type);

function solutionView(metadata, viewId, entity) {
  const id = canonical(viewId);
  if (!id) return null;
  return (
    (metadata?.views ?? []).find((view) => view.id === id && (!entity || view.entity === canonical(entity))) ?? null
  );
}

function entityFields(metadata, entity) {
  return metadata?.entities?.[canonical(entity)]?.fields ?? {};
}

function viewOrders(fetch) {
  const entity = rootEntity(fetch);
  const parts = [];
  const visit = (node, alias) => {
    for (const order of childNodes(node, 'order'))
      if (order.attrs.attribute)
        parts.push(
          `${alias ? alias + '.' : ''}${order.attrs.attribute} ${order.attrs.descending === 'true' ? 'DESC' : 'ASC'}`,
        );
    for (const link of childNodes(node, 'link-entity')) visit(link, link.attrs.alias);
  };
  visit(entity, null);
  return parts.join(',');
}

/** Column metadata for a layout cell, including linked-table aliases. */
function columnMetadata(metadata, entity, fetch, name) {
  const [alias, attribute] = name.includes('.') ? name.split('.') : [null, name];
  const linked = alias ? linkAliases(rootEntity(fetch)).get(alias) : null;
  const table = linked?.link.attrs.name ?? entity;
  const field = entityFields(metadata, table)[canonical(attribute)];
  return { table, attribute, field, linked };
}

// A linked view cell describes the target attribute, but its header also identifies the lookup
// on the immediate parent of the link. A reverse or arbitrary join need not have a lookup there.
function columnHeading(cell, field, attribute, linked, metadata) {
  const label = field?.label ?? cell.label ?? attribute;
  if (!linked) return label;
  if (cell.label) return cell.label;
  const to = canonical(linked.link.attrs.to);
  if (!to) return label;
  const lookup = entityFields(metadata, linked.source)[to] ?? standardFields(linked.source)[to];
  if (!lookup?.label || !/^(?:lookup|owner|customer)$/i.test(lookup.dataverseType ?? lookup.type)) return label;
  return `${label} (${lookup.label})`;
}

function compactAttributeMetadata(entity, attribute, field, primaryName) {
  const dataverseType = String(field?.dataverseType ?? 'nvarchar').toLowerCase();
  return {
    LogicalName: attribute,
    EntityLogicalName: entity,
    AttributeType: attributeTypeNumber(dataverseType),
    AttributeTypeName: { Value: attributeTypeDisplayName(dataverseType) },
    IsPrimaryName: attribute === primaryName,
    IsPrimaryId: dataverseType === 'primarykey',
    Format: /email/i.test(field?.format ?? '') ? 0 : null,
    DisplayName: {
      UserLocalizedLabel: { Label: field?.label ?? attribute, LanguageCode: 1033 },
    },
  };
}

function overrideFor(settings, name) {
  return (settings?.ColumnOverrides ?? []).find((column) => (column.AttributeLogicalName ?? column.Name) === name);
}

// The ViewLayout column of one view cell.
function layoutColumn(cell, { entity, primaryName, metadata, settings, masked, disableSorting, fetch }) {
  const override = overrideFor(settings, cell.name);
  const { table, attribute, field: known, linked } = columnMetadata(metadata, entity, fetch, cell.name);
  // A platform lookup view names system columns the export does not describe.
  // Otherwise a standard column the export leaves out (not customized) keeps its standard table definition and
  // label, unless the cell names its own label.
  const field =
    known ??
    (cell.dataverseType ? { dataverseType: cell.dataverseType, label: cell.label } : undefined) ??
    (cell.label ? undefined : standardFields(table)[String(attribute).toLowerCase()]);
  // A view cell without a width serialises Width 0 (a system view such as ActionCards has every column at 0, total 0).
  const width = Number(override?.Width) || (cell.widthless ? 0 : Number(cell.width) || 100);
  return {
    LogicalName: cell.name,
    Name: localizedText(override?.DisplayName, columnHeading(cell, field, attribute, linked, metadata)),
    Metadata: compactAttributeMetadata(table, attribute, field, primaryName),
    Width: width,
    // Multi-select choice columns cannot sort; memo columns can.
    // disableSorting="1" view cells cannot sort either (e.g. ActionCards cardtypeid), unless the site's
    // observed.gridDisableSorting is "ignored" (`disableSorting` here): those headers then sort like any other.
    // A column the reader reads masked cannot sort (masked = gridMasked; the order would be refused with 0x80041155).
    SortDisabled:
      (Boolean(cell.sortDisabled) && disableSorting !== 'ignored') ||
      /^multiselectpicklist$/i.test(field?.dataverseType ?? '') ||
      Boolean(masked?.(table, attribute)),
    Type: 0,
  };
}

/** Build the native ViewLayout objects stored in data-view-layouts. */
export function buildLayout({
  view,
  entity,
  idColumn,
  primaryName,
  metadata,
  settings = {},
  configuration,
  secure,
  selectColumn = false,
  actionColumn = false,
  masked = null,
  disableSorting = 'honoured',
}) {
  const fetch = parseFetchTree(view.fetchXml);
  const columns = [];
  if (selectColumn)
    columns.push({
      LogicalName: 'col-select',
      Name: `<span class='fa fa-check' aria-hidden='true'></span> <span class='${typeof selectColumn === 'string' ? selectColumn : 'sr-only'}'>Select</span>`,
      Metadata: null,
      Width: 20,
      SortDisabled: true,
      Type: 1,
    });
  for (const cell of view.fields ?? [])
    if (cell?.name)
      columns.push(layoutColumn(cell, { entity, primaryName, metadata, settings, masked, disableSorting, fetch }));
  if (actionColumn)
    columns.push({
      LogicalName: 'col-action',
      Name: localizedText(settings.ActionColumnHeaderText, "<span class='sr-only'>Actions</span>"),
      Metadata: null,
      Width: 20,
      SortDisabled: true,
      Type: 2,
    });
  // A zero total (every column widthless) serialises each share as .NET's "NaN".
  const total = columns.reduce((sum, column) => sum + column.Width, 0);
  for (const column of columns) column.WidthAsPercent = total ? (column.Width / total) * 100 : 'NaN';
  return {
    Configuration: configuration,
    Base64SecureConfiguration: protectConfiguration(secure),
    ViewName: view.name ?? '',
    Columns: columns,
    ColumnsTotalWidth: total,
    SortExpression: viewOrders(fetch),
    Id: view.id,
    EntityName: entity,
    PrimaryKeyName: idColumn,
  };
}

// The platform's default action tooltips.
const ACTION_TOOLTIPS = { 1: 'View details', 2: 'Edit', 3: 'Create', 4: 'Delete' };
const actionWorkflowId = (action) => canonical(action.Workflow?.Id ?? action.Workflow?.id ?? action.WorkflowId);
/** Whether the lists of the site draw workflow links. Recorded with Bootstrap 5 only. */
export const drawsWorkflowLinks = (portal) => bootstrapVariant(portal.settings) === 'BootstrapV5';
/** Native action link objects (subset of the managed ViewActionLink contract). */
// Labels and dialog texts are in the request language `lcid` (the legacy links localize every text with it).
// `workflows`: the grid whose workflow links are recorded (drawsWorkflowAction).
export function actionLinks(settings, { portal, requestUrl, website, lcid = 1033, workflows = null }) {
  const actions = [];
  for (const [position, list] of [
    ['view', settings?.ViewActions ?? []],
    ['item', gridItemActions(settings)],
  ]) {
    for (const action of list) {
      const link = actionLink(position, action, { portal, requestUrl, website, lcid, workflows, settings });
      if (link) actions.push(link);
    }
  }
  return actions.sort((a, b) => byActionIndex(a.source, b.source));
}

function actionTarget(action) {
  return chooseLazily(
    () => action.TargetType == null || action.TargetType === '',
    () =>
      chooseLazily(
        () => action.EntityFormId,
        () => 0,
        () =>
          chooseLazily(
            () => action.RedirectWebpageId,
            () => 1,
            () => (action.RedirectUrl ? 2 : 0),
          ),
      ),
    () => Number(action.TargetType),
  );
}

const WORKFLOW_DIALOG_TEXTS = [
  'WorkflowDialogTitle',
  'WorkflowDialogPrimaryButtonText',
  'WorkflowDialogCloseButtonText',
];
/** Whether a dialog of the grid sets anything: an export also holds one whose values are all empty. */
const configuresDialog = (dialog, lcid) =>
  Object.entries(dialog ?? {}).some(([name, value]) =>
    DIALOG_TEXTS.has(name) ? localizedText(value, '', lcid) : name !== 'Type' && value,
  );
const DIALOG_TEXTS = new Set(['Title', 'PrimaryButtonText', 'DismissButtonSrText', 'CloseButtonText']);
// The keys of an action's Modal, in the recorded order.
const MODAL_KEYS = [
  'Size',
  'CssClass',
  'Title',
  'TitleCssClass',
  'PrimaryButtonText',
  'DismissButtonSrText',
  'CloseButtonText',
  'PrimaryButtonCssClass',
  'CloseButtonCssClass',
];
/**
 * The Modal of an action: the grid's dialog for it, all null without one (recorded 2026-12-24, two runs). `own` are the
 * texts of the action that replace those of the grid.
 */
function actionModal(dialog, lcid, own = {}) {
  const set = configuresDialog(dialog, lcid) ? dialog : {};
  const value = (name) => own[name] || (DIALOG_TEXTS.has(name) ? localizedText(set[name], '', lcid) : set[name]);
  return Object.fromEntries(MODAL_KEYS.map((name) => [name, value(name) || null]));
}

/**
 * The link of a workflow action of a classic list (recorded 2026-12-24 with Bootstrap 5, two runs). The site reads
 * WorkflowId; an action that names its workflow only in `Workflow` draws nothing (paqvilo-developer hosted-f2 summary-F2
 * LIST-01d, runs a and b). Any title or button text of the action sets CustomizeModal, a Confirmation alone does not; with
 * ShowModal 1 it opens the dialog, and the grid's WorkflowDialog alone opens none. The own texts are in Modal, and so in
 * the dialog, only when the grid has a WorkflowDialog, whose texts then fill the gaps. Recorded are each text alone and all
 * texts with a Confirmation, and with the grid's dialog the title alone and all texts with a Confirmation.
 *
 * LocalDialog is a name of Mirage, not of the platform: it keeps the dialog for ShowModal 1 with a Confirmation alone on a
 * list with a WorkflowDialog or on a subgrid, which is not recorded. Remove it when it is.
 */
function workflowLink(link, action, { website, settings, lcid, workflows }) {
  const path = `/_services/execute-workflow/${website}`;
  const [Title, PrimaryButtonText, CloseButtonText] = WORKFLOW_DIALOG_TEXTS.map((name) =>
    localizedText(action[name], '', lcid),
  );
  const CustomizeModal = Boolean(Title || PrimaryButtonText || CloseButtonText);
  const grid = configuresDialog(settings?.WorkflowDialog, lcid);
  const unrecorded = (grid || workflows === 'subgrid') && !CustomizeModal && Boolean(link.Confirmation);
  const described = {
    ...link,
    Tooltip: link.Tooltip || link.Label,
    CustomizeModal,
    ...(link.ShowModal === 1 && unrecorded ? { LocalDialog: true } : {}),
    Modal: actionModal(settings?.WorkflowDialog, lcid, grid ? { Title, PrimaryButtonText, CloseButtonText } : {}),
    URL: { PathWithQueryString: path, Path: path },
    Workflow: {
      Id: canonical(action.WorkflowId),
      LogicalName: 'workflow',
      Name: null,
      KeyAttributes: [],
      RowVersion: null,
    },
  };
  return workflows === 'subgrid' ? withoutNulls(described) : described;
}

/** A link as a subgrid writes it into the page: without its null values (recorded 2026-12-24, two runs). */
const withoutNulls = ({ Modal, Workflow, ...link }) => {
  const set = (value) => Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== null));
  return { ...set(link), Modal: set(Modal), Workflow: set(Workflow) };
};

/**
 * Whether a grid draws the link of a workflow action. `workflows` is the grid that is recorded with such links ('list',
 * 'subgrid' or 'modern' for a modern list, else null). What is not recorded stays away: on a subgrid an action with a
 * criterion, on a modern list other dialog settings than those of recordedQuestion.
 */
const drawsWorkflowAction = (action, workflows, settings) => {
  if (!workflows || !action.WorkflowId) return false;
  if (workflows === 'subgrid') return !action.FilterCriteria;
  return workflows !== 'modern' || recordedQuestion(action, settings);
};

/**
 * Whether the dialog settings of a workflow action are recorded for a modern list and a basic form (2026-12-24, two runs):
 * no ShowModal and no texts, or ShowModal 1 with a Confirmation and all dialog texts, both without a WorkflowDialog beside
 * the actions.
 */
function recordedQuestion(action, settings) {
  if (configuresDialog(settings?.WorkflowDialog)) return false;
  const texts = [action.Confirmation, ...WORKFLOW_DIALOG_TEXTS.map((name) => action[name])].map((value) =>
    Boolean(localizedText(value, '')),
  );
  return Number(action.ShowModal) === 1 ? texts.every(Boolean) : !action.ShowModal && !texts.some(Boolean);
}

/** Whether a modern list leaves out a workflow action with WorkflowId, because it is not recorded. */
export const hasUnrecordedModernWorkflow = (portal, settings) =>
  gridItemActions(settings).some(
    (action) =>
      ACTION_TYPES[action?.Type] === 7 &&
      action.WorkflowId &&
      !(drawsWorkflowLinks(portal) && drawsWorkflowAction(action, 'modern', settings)),
  );

/**
 * Whether a subgrid draws workflow links: recorded 2026-12-24, two runs, on a basic edit form with Bootstrap 5, below a
 * one-to-many relationship and without a WorkflowDialog in its settings. No other subgrid is recorded, and none draws them.
 */
export const subgridDrawsWorkflowLinks = (portal, kind, { definition, schema, relationship, settings }) =>
  kind === 'entityform' &&
  Number(schema?.mode ?? definition?.mode) === 100000001 &&
  drawsWorkflowLinks(portal) &&
  Boolean(relationship?.many) &&
  !relationship.intersect &&
  !configuresDialog(settings?.WorkflowDialog);

/**
 * The Delete link of a classic list: Modal holds the grid's DeleteDialog, but not its Body, and Confirmation the question of
 * the platform when the action sets none (recorded 2026-12-24 with Bootstrap 5, two runs).
 */
const classicDeleteLink = (link, dialog, lcid) => ({
  ...link,
  Confirmation:
    link.Confirmation || localizedText(dialog?.Confirmation, 'Are you sure you want to delete this record?', lcid),
  Modal: { Body: null, ...actionModal(dialog, lcid) },
});

/** Whether a workflow action names its workflow only in `Workflow`, which a hosted list does not read. */
export const hasUnnamedWorkflow = (settings) =>
  gridItemActions(settings).some(
    (action) => ACTION_TYPES[action?.Type] === 7 && !action.WorkflowId && Boolean(action.Workflow?.Id),
  );

/** Whether a workflow action sets a title or button text of its own that its dialog drops, because the grid has no WorkflowDialog. */
export const hasIgnoredWorkflowTexts = (settings) =>
  !configuresDialog(settings?.WorkflowDialog) &&
  gridItemActions(settings).some(
    (action) =>
      ACTION_TYPES[action?.Type] === 7 && WORKFLOW_DIALOG_TEXTS.some((name) => localizedText(action[name], '')),
  );

function actionLink(position, action, { portal, requestUrl, website, lcid, workflows, settings }) {
  const type = ACTION_TYPES[action?.Type];
  if (!type || (type === 7 && !drawsWorkflowAction(action, workflows, settings))) return null;
  const target = actionTarget(action);
  let url = null;
  if ((type === 1 || type === 2 || type === 3) && target !== 0) {
    try {
      url = subgridActionUrl(
        { ...action, EntityFormId: target === 0 ? action.EntityFormId : '' },
        { portal, requestUrl },
      );
    } catch {
      url = null;
    }
  }
  const link = makeActionLink(position, action, type, target, url, website, lcid);
  if (type === 7) return workflowLink(link, action, { website, settings, lcid, workflows });
  if (type === 4 && workflows === 'list') return classicDeleteLink(link, settings?.DeleteDialog, lcid);
  const record = recordActionLink(type);
  if (record) {
    const path = `/_services/${record[1]}/${website}`;
    return {
      ...link,
      URL: { PathWithQueryString: path, Path: path },
      // Close Case posts the link's resolution texts (legacy CloseIncidentActionLink defaults).
      ...(type === 9
        ? {
            DefaultResolution: action.DefaultResolution || 'Case Closed',
            DefaultResolutionDescription: action.DefaultResolutionDescription || 'Case Closed via Web Portal',
          }
        : {}),
    };
  }
  return link;
}

function makeActionLink(position, action, type, target, url, website, lcid = 1033) {
  const defaults = {
    1: "<span class='fa fa-info-circle' aria-hidden='true'></span> View details",
    2: "<span class='fa fa-edit' aria-hidden='true'></span> Edit",
    3: 'Create',
    4: "<span class='fa fa-trash-o' aria-hidden='true'></span> Delete",
    5: 'Associate',
    6: 'Disassociate',
    7: 'Run workflow',
    8: 'Download',
    17: 'Deactivate',
    18: 'Activate',
    29: 'Create',
    ...Object.fromEntries(
      Object.values(RECORD_ACTION_LINKS).map(([code, , icon, label]) => [
        code,
        `<span class='fa ${icon} fa-fw' aria-hidden='true'></span> ${label}`,
      ]),
    ),
  };
  return {
    position,
    source: action,
    Type: type,
    Label: localizedText(action.ButtonLabel ?? action.Label, defaults[type], lcid),
    Tooltip: localizedText(action.ButtonTooltip, ACTION_TOOLTIPS[type] ?? '', lcid),
    Enabled: true,
    Target: target,
    EntityForm:
      target === 0 && action.EntityFormId
        ? { Id: canonical(action.EntityFormId), LogicalName: 'adx_entityform' }
        : null,
    WebPage: action.RedirectWebpageId ? { Id: canonical(action.RedirectWebpageId), LogicalName: 'adx_webpage' } : null,
    URL: url ? { PathWithQueryString: url, Path: url.split('?')[0] } : null,
    QueryStringIdParameterName: action.RecordIdQueryStringParameterName || 'id',
    ShowModal: Number(action.ShowModal) || 0,
    Confirmation: localizedText(action.Confirmation, '', lcid),
    SuccessMessage: localizedText(action.SuccessMessage, '', lcid),
    OnComplete: Number(action.OnComplete) || 0,
    RedirectUrl: action.RedirectUrl || null,
    ActionIndex: Number(action.ActionIndex) || 0,
    ButtonCssClass: action.ButtonCssClass ?? null,
    FilterCriteria: action.FilterCriteria || null,
    // Two actions with the same criterion keep ids of their own: the grid turns each off by its id.
    FilterCriteriaId: action.FilterCriteria
      ? createHmac('sha256', CONFIGURATION_KEY)
          .update(`${action.Type}\n${action.FilterCriteria}`)
          .digest('hex')
          .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5')
      : '00000000-0000-0000-0000-000000000000',
    ViewId: action.ViewId ? canonical(action.ViewId) : null,
    WebsiteId: website,
  };
}

function mappingFor(store, entity) {
  try {
    return store.resolveMapping(entity);
  } catch {
    return { logicalName: entity, idColumn: `${entity}id`, relationships: {} };
  }
}

function primaryNameColumn(store, metadata, entity) {
  const mapping = mappingFor(store, entity);
  if (mapping.nameColumn) return mapping.nameColumn;
  const fields = entityFields(metadata, entity);
  // The metadata primary name, Dataverse's <prefix>_name convention of the
  // table's publisher prefix, then name/fullname.
  const flagged = Object.entries(fields).find(([, definition]) => definition?.isPrimaryName)?.[0];
  const prefix = /^([a-z][a-z0-9]*)_/i.exec(String(entity ?? ''))?.[1];
  return (
    flagged ??
    (prefix && fields[`${prefix}_name`] ? `${prefix}_name` : null) ??
    chooseLazily(
      () => fields.name,
      () => 'name',
      () => (fields.fullname ? 'fullname' : null),
    )
  );
}

function listViews(list, metadata) {
  const configured = settingsJson(portalField(list.metadata ?? {}, 'views', ''), 'views');
  const selectedViews = Array.isArray(configured) ? configured : (configured?.Views ?? configured?.views ?? []);
  const ids = (Array.isArray(selectedViews) ? selectedViews : [])
    .map((view) => {
      const values = typeof view === 'string' ? [view] : [view?.ViewId, view?.viewId, view?.id, view?.value];
      const strings = values.filter((value) => typeof value === 'string' && value);
      const identifiers = [...new Set(strings.map((value) => canonical(value)))];
      return { id: identifiers.length === 1 ? identifiers[0] : '', displayName: localizedText(view?.DisplayName, '') };
    })
    .filter((view) => view.id);
  const fallback = canonical(portalField(list.metadata ?? {}, 'view', ''));
  if (!ids.length && fallback) ids.push({ id: fallback, displayName: '' });
  return ids
    .map((entry) => {
      const view = solutionView(metadata, entry.id, list.entityName);
      return view ? { ...view, displayName: entry.displayName || view.name } : null;
    })
    .filter(Boolean);
}

/** A local view for a list whose savedquery is absent: primary key and primary name. */
function approximateListView(list, metadata, store) {
  const entity = canonical(list.entityName);
  if (!entity) return null;
  let mapping;
  try {
    mapping = mappingFor(store, entity);
  } catch {
    return null;
  }
  const idColumn = mapping.idColumn ?? `${entity}id`;
  const name = primaryNameColumn(store, metadata, entity);
  const columns = [idColumn, name].filter(
    (column, index, all) => column && safeName(column) && all.indexOf(column) === index,
  );
  return {
    id: canonical(portalField(list.metadata ?? {}, 'view', '') || list.id),
    entity,
    name: list.name,
    displayName: list.name,
    fetchXml: `<fetch><entity name="${xmlEscape(entity)}">${columns.map((column) => '<attribute name="' + xmlEscape(column) + '"/>').join('')}${name && safeName(name) ? '<order attribute="' + xmlEscape(name) + '"/>' : ''}</entity></fetch>`,
    fields:
      name && name !== idColumn ? [{ name, label: metadata?.entities?.[entity]?.fields?.[name]?.label ?? name }] : [],
    approximated: true,
  };
}

/** An explicit (admin or imported) component schema as a list view. */
function schemaView(schema, list, store) {
  const entity = canonical(schema.entity ?? list.entityName);
  const mapping = mappingFor(store, entity);
  let fetchXml = typeof schema.fetchXml === 'string' ? schema.fetchXml : '';
  try {
    rootEntity(parseFetchTree(fetchXml));
  } catch {
    const columns = [
      ...new Set(
        [mapping.idColumn, ...(schema.fields ?? []).map((field) => field.name)].filter((name) => safeName(name)),
      ),
    ];
    fetchXml = `<fetch><entity name="${xmlEscape(entity)}">${columns.map((name) => '<attribute name="' + xmlEscape(name) + '"/>').join('')}</entity></fetch>`;
  }
  return {
    id: canonical(schema.viewId ?? list.id),
    entity,
    name: schema.title ?? list.name,
    fetchXml,
    fields: (schema.fields ?? []).map((field) => ({ name: field.name, width: field.width, label: field.label })),
  };
}

/** Resolve a list by id/name with its selected solution views and settings. */
export function listModel({ portal: _portal, metadata, store, list, schemas = {} }) {
  const explicit = schemas[list.id] ?? schemas[list.name];
  // Imported savedquery schemas describe the default view (adx_view); the list's
  // adx_views may add more. A manual schema intentionally defines the only view.
  let views = explicit && explicit.source !== 'unpacked-savedquery' ? [] : listViews(list, metadata);
  if (!views.length && explicit?.entity) views = [schemaView(explicit, list, store)];
  // The list's savedquery is absent from the configured solutions: approximate its view
  // with the table's primary key and primary name column (reported by the renderer).
  let approximated = false;
  if (!views.length) {
    const approximation = approximateListView(list, metadata, store);
    if (approximation) {
      views = [approximation];
      approximated = true;
    }
  }
  if (!views.length)
    fail(`List ${list.name} has no view in the selected solution sources`, 501, 'SYSTEMVIEW_UNRESOLVED');
  const mapping = mappingFor(store, list.entityName);
  const m = list.metadata ?? {};
  return {
    kind: 'list',
    list,
    approximated,
    entity: canonical(list.entityName),
    idColumn: mapping.idColumn,
    primaryName: primaryNameColumn(store, metadata, list.entityName),
    views,
    settings: settingsJson(portalField(m, 'settings', ''), 'settings'),
    pageSize: Number(portalField(m, 'pagesize', 10)) || 10,
    search: {
      enabled: portalField(m, 'searchenabled', false) === true,
      placeholder: localizedText(portalField(m, 'searchplaceholdertext', ''), 'Search'),
      tooltip: localizedText(
        portalField(m, 'searchtooltiptext', ''),
        'To search on partial text, use the asterisk (*) wildcard character. ',
      ),
    },
    filter: {
      enabled: portalField(m, 'filter_enabled', false) === true,
      vertical: Number(portalField(m, 'filter_orientation', 756150000)) === 756150001,
      definition: portalField(m, 'filter_definition', '') || '',
      applyLabel: localizedText(portalField(m, 'filter_applybuttonlabel', ''), 'Apply'),
    },
    userFilters: {
      portalUser: portalField(m, 'filterportaluser', null),
      account: portalField(m, 'filteraccount', null),
      website: portalField(m, 'filterwebsite', null),
    },
    detailsPage: canonical(portalField(m, 'webpagefordetailsview', '')),
    createPage: canonical(portalField(m, 'webpageforcreate', '')),
    idParameter: portalField(m, 'idquerystringparametername', 'id') || 'id',
    detailsLabel: localizedText(portalField(m, 'detailsbuttonlabel', ''), 'View details'),
    createLabel: localizedText(portalField(m, 'createbuttonlabel', ''), 'Create'),
    emptyText: localizedText(portalField(m, 'emptylisttext', ''), ''),
    calendar: calendarSettings(list, metadata),
  };
}

/** Calendar list services: language table, event feed and iCalendar download. */
async function handleCalendarService(req, res, url, context, websiteId) {
  const route = parseCalendarPath(url.pathname);
  if (!route || route.website !== websiteId || !['GET', 'HEAD'].includes(req.method)) return false;
  if (route.kind === 'language') {
    const languages = context.portal.websiteLanguages ?? [];
    const requested = url.searchParams.get('culture')?.toLowerCase();
    const culture =
      languages.find((language) => language.code?.toLowerCase() === requested)?.code ??
      languages.find((language) => language.isDefault)?.code ??
      'en-US';
    return serveCalendarLanguage(req, res, context, culture);
  }
  const list = (context.portal.lists ?? []).find((candidate) => canonical(candidate.id) === route.list);
  if (!list) return false;
  try {
    const model = listModel({
      portal: context.portal,
      metadata: context.metadata,
      store: context.store,
      list,
      schemas: context.schemas,
    });
    // The platform feed answers a list without its start or end date column with this error.
    if (!model.calendar?.start || !model.calendar?.end)
      return (sendCalendarJson(res, { success: 0, error: 'Calendars require both a start and end date.' }), true);
    // The feed refuses a range outside its format; the download ignores it then (hosted-f2 summary-F2 LIST-01f runs a-d).
    const range = calendarRange(url.searchParams);
    if (range.error && route.kind !== 'icalendar')
      return (sendCalendarJson(res, { success: 0, error: CALENDAR_RANGE_ERRORS[range.error] }), true);
    const { from, to } = range.error ? downloadRange(timeOf(context)) : range;
    const events = await calendarEventRows(model, route, url, context, { from, to });
    if (!events)
      return (sendCalendarJson(res, { success: 0, error: "You don't have permissions to view these records." }), true);
    if (route.kind === 'icalendar') {
      // Captured headers: private caching, no attachment disposition, no pragma or expiry.
      const body = Buffer.from(calendarIcs(events, { host: url.hostname, now: timeOf(context) }));
      res.writeHead(200, {
        'content-type': 'text/calendar; charset=utf-8',
        'cache-control': 'private',
        vary: 'Accept-Encoding',
        'x-frame-options': 'SAMEORIGIN',
        'content-length': body.length,
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return true;
    }
    sendCalendarJson(res, { success: 1, result: events });
  } catch (error) {
    sendCalendarFailure(req, res, error, { route, context, url });
  }
  return true;
}

/** The iCalendar address without a range asks for ten years before to ten years after now (recorded 2026-12-24, two runs). */
function downloadRange(now) {
  const yearsFromNow = (years) => new Date(now).setUTCFullYear(new Date(now).getUTCFullYear() + years);
  return { from: yearsFromNow(-10), to: yearsFromNow(10) };
}

/** The feed answers a field of a joined table with a text of its own, the iCalendar address with the error page (recorded 2026-12-24, two runs). */
function sendCalendarFailure(req, res, error, { route, context, url }) {
  if (error.code !== CALENDAR_JOINED_COLUMN) return sendError(res, error);
  context.recordDiagnostic?.({ code: error.code, severity: 'warning', message: error.message, path: url.pathname });
  if (route.kind === 'icalendar') {
    res[HTTP_ERROR] = { code: error.code, message: error.message };
    return sendPlatformError(req, res, context);
  }
  sendCalendarJson(res, { success: 0, error: 'There was a problem loading data for this calendar.' });
}

/** Records a finding about rows read without a table permission with the address of the service. */
const uncheckedReadReport = (context, url) => (entry) => context.recordDiagnostic?.({ ...entry, path: url.pathname });

/** The events of the calendar's rows in [from, to) (up to 5,000, by start), or null when the visitor may not read them. */
async function calendarEventRows(model, route, url, context, { from, to }) {
  const events = [];
  // UserLocal days follow the portal query zone, as the platform's Dataverse query does.
  const settings = context.store?.querySettings?.({ portalRequest: true }) ?? {};
  const queryZone = settings.userLocalTimeZone ?? Number(settings.timeZoneOffsetMinutes ?? 0);
  const pageSize = 5000;
  let page = 1;
  while (events.length < pageSize) {
    const query = await executeGridQuery(
      model,
      { viewId: route.view, page, pageSize, allowLargePages: true, search: url.searchParams.get('search') ?? '' },
      {
        ...context,
        calendarWindow: { from, to, feed: route.kind === 'events' },
        reportUncheckedRead: uncheckedReadReport(context, url),
      },
    );
    if (query.accessDenied) return null;
    const matching = calendarEvents(query.rows, {
      calendar: model.calendar,
      idColumn: model.idColumn,
      from,
      to,
      queryZone,
    });
    events.push(...matching.slice(0, pageSize - events.length));
    if (!query.moreRecords || !query.rows.length) break;
    page++;
  }
  return events.sort((a, b) => a.start - b.start);
}

// The feed indents its JSON with CRLF line breaks (captured), with the services' page headers.
function sendCalendarJson(res, value) {
  const body = Buffer.from(JSON.stringify(value, null, 2).replaceAll('\n', '\r\n'));
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    ...PAGE_HEADERS,
    'x-frame-options': 'SAMEORIGIN',
    'content-length': body.length,
  });
  res.end(body);
}

// The time of a request's store, which a person can move (server-clock.mjs).
const timeOf = (context) => clockFunction(context.store?.clock ?? systemClock)();
function serveCalendarLanguage(req, res, context, culture) {
  const body = Buffer.from(
    calendarLanguageScript(/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(culture) ? culture : 'en-US'),
  );
  // A day of private caching from the render time; Vary: * on every answer.
  const now = timeOf(context);
  res.writeHead(200, {
    'content-type': 'text/javascript; charset=utf-8',
    'cache-control': 'private, max-age=86400',
    expires: new Date(now + 86400000).toUTCString(),
    'last-modified': new Date(now).toUTCString(),
    vary: '*',
    'x-frame-options': siteHeaders(context.portal ?? {})['x-frame-options'] ?? 'SAMEORIGIN',
    'content-length': body.length,
  });
  res.end(req.method === 'HEAD' ? undefined : body);
  return true;
}

function formDefinition(portal, kind, formId) {
  return (kind === 'webform' ? portal.advancedForms : portal.forms)?.find(
    (form) => canonical(form.id) === canonical(formId),
  );
}

function formSchema(schemas, definition, stepId) {
  let schema = schemas[definition.id] ?? schemas[definition.name];
  if (!schema) fail('Native form layout is unresolved', 501, 'FormSchemaRequired');
  if (schema.steps) {
    schema = schema.steps.find((step) => canonical(step.stepId) === canonical(stepId ?? schema.initialStepId));
    if (!schema) fail('Native form step is unresolved', 400, 'InvalidFormStep');
  }
  return schema;
}

export const formCells = (schema) =>
  schema?.layout?.flatMap((tab) =>
    tab.columns.flatMap((column) => column.sections.flatMap((section) => section.rows.flat())),
  ) ?? [];

// Exports omit most relationships to activities and notes, and a form names one that exists.
function systemRelationshipEntry(schema, mapping, cell) {
  if (!cell.relationship) return null;
  const relation = systemSubgridRelationship({
    table: canonical(schema.entity),
    idColumn: mapping.idColumn,
    relationship: cell.relationship,
    target: canonical(cell.entity),
  });
  return relation && [cell.relationship, relation];
}

/** Resolve a form subgrid from its secure identifiers. */
export function subgridModel({ portal, schemas, metadata, store, kind, formId, stepId, gridId }) {
  const definition = formDefinition(portal, kind, formId);
  if (!definition) fail('Native grid form is not exported', 404, 'FormNotFound');
  const schema = formSchema(schemas, definition, stepId);
  const cell = formCells(schema).find((candidate) => candidate.type === 'subgrid' && candidate.id === gridId);
  if (!cell) fail('Grid is not bound to the exported form', 403, 'SubgridNotBound');
  const parentMapping = mappingFor(store, schema.entity);
  const relationshipEntries = Object.entries(parentMapping.relationships ?? {}).filter(
    ([name, relation]) => name === cell.relationship || relation.schemaName === cell.relationship,
  );
  // A self-referential relationship names two navigations of the parent table (its lookup and its collection); the
  // subgrid lists the collection side.
  const relationshipEntry =
    relationshipEntries.find(([, relation]) => relation.many) ??
    relationshipEntries[0] ??
    systemRelationshipEntry(schema, parentMapping, cell);
  const settings = subgridSettings(portal, definition, schema, gridId);
  const mapping = mappingFor(store, cell.entity);
  const view = cell.fetchXml
    ? {
        id: canonical(cell.viewId),
        entity: cell.entity,
        name: solutionView(metadata, cell.viewId, cell.entity)?.name ?? cell.label ?? cell.id,
        fetchXml: cell.fetchXml,
        fields:
          cell.fields?.map((field) => ({
            name: field.name,
            width: field.width,
            label: field.label,
            ...(field.widthless ? { widthless: true } : {}),
            ...(field.sortDisabled ? { sortDisabled: true } : {}),
          })) ?? [],
      }
    : null;
  if (!view) fail(`Subgrid ${gridId} view is absent in the selected solution sources`, 501, 'SYSTEMVIEW_UNRESOLVED');
  const subgridView = (entry) => ({
    id: canonical(entry.id),
    entity: cell.entity,
    name: entry.name ?? entry.id,
    fetchXml: entry.fetchXml,
    fields: entry.fields.map((field) => ({
      name: field.name,
      width: field.width,
      label: field.label,
      ...(field.widthless ? { widthless: true } : {}),
      ...(field.sortDisabled ? { sortDisabled: true } : {}),
    })),
  });
  return {
    kind: 'subgrid',
    definition,
    schema,
    cell,
    relationship: relationshipEntry?.[1] ?? null,
    navigation: relationshipEntry?.[0] ?? null,
    entity: canonical(cell.entity),
    idColumn: mapping.idColumn,
    primaryName: primaryNameColumn(store, metadata, cell.entity),
    // The view picker's other views (solution-metadata.mjs subgridCell) follow the default view.
    views: [view, ...(cell.pickerViews ?? []).map(subgridView)],
    settings,
    pageSize:
      Number(settings?.PageSize ?? cell.recordsPerPage ?? 0) ||
      Number(portalField(portal.settings ?? {}, 'Grid/PageSize', 0)) ||
      10,
    search: {
      enabled: cell.searchEnabled === true,
      placeholder: 'Search',
      tooltip: 'To search on partial text, use the asterisk (*) wildcard character. ',
    },
  };
}

/**
 * The platform's own default lookup views (savedquery type 64) of the system tables a portal
 * ships without exporting them, as Dataverse defines them: columns, labels, widths and order.
 * Ids are the platform's fixed savedquery ids, identical in every environment. The Account
 * Lookup View carries no order.
 */
const PLATFORM_LOOKUP_VIEWS = Object.freeze({
  contact: {
    id: 'a2d479c5-53e3-4c69-addd-802327e67a0d',
    name: 'Contacts Lookup View',
    idColumn: 'contactid',
    order: 'fullname',
    fields: [
      { name: 'fullname', label: 'Full Name', width: 300 },
      { name: 'emailaddress1', label: 'Email', width: 200 },
      { name: 'telephone1', label: 'Business Phone', width: 125 },
      { name: 'parentcustomerid', label: 'Company Name', width: 150, dataverseType: 'customer' },
      { name: 'address1_city', label: 'Address 1: City', width: 100 },
      { name: 'address1_telephone1', label: 'Address 1: Phone', width: 125 },
    ],
  },
  account: {
    id: 'a9af0ab8-861d-4cfa-92a5-c6281fed7fab',
    name: 'Account Lookup View',
    idColumn: 'accountid',
    fields: [
      { name: 'name', label: 'Account Name', width: 300 },
      { name: 'emailaddress1', label: 'Email', width: 200 },
      { name: 'telephone1', label: 'Main Phone', width: 100 },
      { name: 'accountnumber', label: 'Account Number', width: 100 },
      { name: 'primarycontactid', label: 'Primary Contact', width: 150, dataverseType: 'lookup' },
      { name: 'address1_city', label: 'Address 1: City', width: 100 },
    ],
  },
  transactioncurrency: {
    id: 'cd5625b0-dda8-4ee2-b13f-b9331e027c8a',
    name: 'Currency Lookup View',
    idColumn: 'transactioncurrencyid',
    order: 'currencyname',
    fields: [
      { name: 'currencyname', label: 'Currency Name', width: 200 },
      { name: 'isocurrencycode', label: 'Currency Code', width: 125 },
      { name: 'currencysymbol', label: 'Currency Symbol', width: 100 },
      { name: 'exchangerate', label: 'Exchange Rate', width: 100, dataverseType: 'decimal' },
      { name: 'currencyprecision', label: 'Currency Precision', width: 125, dataverseType: 'int' },
    ],
  },
});

/** The platform default lookup view of a system table, or null for other tables. */
export function platformLookupView(entity) {
  const view = PLATFORM_LOOKUP_VIEWS[canonical(entity)];
  if (!view) return null;
  const attributes = [view.idColumn, ...view.fields.map((field) => field.name)]
    .map((name) => `<attribute name="${name}"/>`)
    .join('');
  return {
    id: view.id,
    entity: canonical(entity),
    name: view.name,
    fetchXml: `<fetch><entity name="${canonical(entity)}">${attributes}${view.order ? '<order attribute="' + view.order + '"/>' : ''}</entity></fetch>`,
    fields: view.fields.map((field) => ({ ...field })),
    platform: true,
  };
}

/** Resolve the lookup views for one form field (one layout per target table). */
export function lookupModel({ portal, schemas, metadata, store, kind, formId, stepId, field: fieldName }) {
  const definition = formDefinition(portal, kind, formId);
  if (!definition) fail('Native lookup form is not exported', 404, 'FormNotFound');
  const schema = formSchema(schemas, definition, stepId);
  const field = (schema.fields ?? []).find((candidate) => candidate.name === fieldName);
  if (field?.type !== 'lookup') fail('Lookup field is not bound to the exported form', 403, 'LookupNotBound');
  const mapping = mappingFor(store, schema.entity);
  const targets = field.lookupTargets ?? [
    ...new Set(
      Object.values(mapping.relationships ?? {})
        .filter((relation) => relation.many === false && relation.from === field.name)
        .map((relation) => relation.entity),
    ),
  ];
  const views = targets.flatMap((target) => {
    const targetMapping = mappingFor(store, target);
    const name = primaryNameColumn(store, metadata, target) ?? targetMapping.idColumn;
    // The form's default view comes first (selected); its other available views follow for the view picker.
    if (field.lookupView?.entity === canonical(target))
      return [field.lookupView, ...(field.lookupOtherViews ?? [])].map((view) => ({
        ...view,
        name: solutionView(metadata, view.id)?.name ?? 'Lookup View',
      }));
    // Without a form-selected view, the target's exported default lookup view (query type 64).
    const lookupView = (metadata?.views ?? []).find(
      (view) => view.entity === canonical(target) && view.queryType === 64 && view.isDefault,
    );
    if (lookupView)
      return [
        {
          id: lookupView.id,
          entity: lookupView.entity,
          name: lookupView.name,
          fetchXml: lookupView.fetchXml,
          fields: lookupView.fields,
          sourceFile: lookupView.file,
        },
      ];
    const platformView = platformLookupView(target);
    if (platformView) return [platformView];
    // A lookup without an imported default view still exposes the target's
    // primary name, sorted ascending, as the minimum native lookup projection.
    return [
      {
        id: `lookup-${target}`,
        entity: target,
        name: `${target} lookup`,
        fetchXml: `<fetch><entity name="${xmlEscape(target)}"><attribute name="${xmlEscape(targetMapping.idColumn)}"/><attribute name="${xmlEscape(name)}"/><order attribute="${xmlEscape(name)}"/></entity></fetch>`,
        fields: [{ name, width: 300 }],
        synthesized: true,
      },
    ];
  });
  if (!views.length)
    fail(`Lookup ${fieldName} target is absent in the selected metadata`, 501, 'LOOKUP_TARGET_UNRESOLVED');
  return {
    kind: 'lookup',
    definition,
    schema,
    field,
    entity: canonical(views[0].entity),
    targets: targets.map(canonical),
    views,
    settings: {},
    pageSize: Number(portal.settings?.['Portal/Lookup/Modal/Grid/PageSize']) || 10,
    search: {
      enabled: true,
      placeholder: 'Search',
      tooltip: 'To search on partial text, use the asterisk (*) wildcard character. ',
    },
  };
}

/** Associate dialog of a subgrid: the AssociateAction view in multiple-selection mode. */
export function associateModel(context) {
  const grid = subgridModel(context);
  const action = (grid.settings?.ViewActions ?? []).find(
    (candidate) => candidate.Type === 'CrmEntityFormView-AssociateAction',
  );
  if (!action) fail('Subgrid has no associate action', 403, 'AssociateNotEnabled');
  const view = solutionView(context.metadata, action.ViewId, grid.entity) ?? {
    ...grid.views[0],
  };
  // The associate dialog pages like a lookup dialog (pageSize 10), not like its subgrid.
  const pageSize = Number(context.portal?.settings?.['Portal/Lookup/Modal/Grid/PageSize']) || 10;
  return { ...grid, kind: 'associate', views: [view], action, pageSize };
}

// ---- Query construction.

function conditionNode(attrs, values) {
  return {
    name: 'condition',
    attrs,
    children: (values ?? []).map((value) => ({
      name: 'value',
      attrs: {},
      children: [],
      text: String(value),
    })),
    text: '',
  };
}
const filterNode = (type, children) => ({
  name: 'filter',
  attrs: { type },
  children,
  text: '',
});

const CALENDAR_JOINED_COLUMN = 'CALENDAR_JOINED_COLUMN';

function applyCalendarWindow(root, calendar, fields, { from, to }) {
  const names = [
    calendar.start,
    calendar.end,
    calendar.summary,
    calendar.description,
    calendar.location,
    calendar.organizer,
  ];
  // The portal asks the listed table for a column of this name, and Dataverse refuses it (recorded 2026-12-24, two runs).
  const joined = names.find((name) => name?.includes('.'));
  if (joined)
    fail(
      `The calendar of the list reads "${joined}", a column of a joined table. A calendar shows columns of the listed table only.`,
      500,
      CALENDAR_JOINED_COLUMN,
    );
  if (!childNodes(root, 'all-attributes').length)
    for (const name of new Set(names.filter(safeName)))
      if (!childNodes(root, 'attribute').some((node) => node.attrs.name === name))
        root.children.unshift({ name: 'attribute', attrs: { name }, children: [], text: '' });
  const typed = (name) => safeName(name) && /^datetime$/i.test(fields[name]?.dataverseType ?? '');
  // A superset of the feed's day predicate (list-views.mjs calendarRangePredicate) for normal and reversed ranges: the
  // start or the end within the outer bounds widened by two days, or a start before the later bound with an end after
  // the earlier one. The feed applies the exact predicate on every page.
  if (!Number.isFinite(from) || !Number.isFinite(to) || !typed(calendar.start)) return;
  const [low, high] = [Math.min(from, to) - 2 * 86400000, Math.max(from, to) + 2 * 86400000];
  const within = (attribute) =>
    filterNode('and', [
      conditionNode({ attribute, operator: 'ge', value: new Date(low).toISOString() }),
      conditionNode({ attribute, operator: 'le', value: new Date(high).toISOString() }),
    ]);
  const branches = [within(calendar.start)];
  if (typed(calendar.end))
    branches.push(
      within(calendar.end),
      filterNode('and', [
        conditionNode({ attribute: calendar.start, operator: 'le', value: new Date(high).toISOString() }),
        conditionNode({ attribute: calendar.end, operator: 'ge', value: new Date(low).toISOString() }),
      ]),
    );
  root.children.push(filterNode('or', branches));
}

/**
 * A grid whose search and sort name columns of the listed table only (recorded 2026-12-23, the lookup and the associate
 * dialog 2026-12-24). The dataset code component of a list posts to the list's service: a sort by a joined column sends no
 * order (recorded 2026-12-24, two runs); its search is not recorded and follows the list. The portal search and the code
 * component of a subgrid are not recorded.
 */
const isViewGrid = (model, context) =>
  ['list', 'subgrid', 'entityview', 'lookup', 'associate'].includes(model.kind) &&
  (model.kind === 'list' || !context.secure?.pcf);

/**
 * The only joins of a grid's view that are read without a table permission: what two runs show on a Power Pages site
 * (2026-12-23 and 2026-12-24), for a signed-in contact unless a key says otherwise. Every other join keeps the permission of
 * its table. `outer` and `inner` are a join of the listed table by its link type. `chain` is a join inside a chain of outer
 * joins. Each of these names what the visitor may hold on
 * the joined table: the scopes of their read permissions, or 'none' for no permission row at all (holdsNoPermissionRow in
 * permission-query.mjs); a Global permission reads every row in any case (recordedViewJoin in data.mjs). `listedTable` is a
 * join of the listed table to itself, `manyToMany` the two links of a many-to-many join, `anyFilter` a link with
 * link-type="any" in a filter. Of a visitor who is not signed in, `anonymousOuter` is an outer join of the listed table and
 * `anonymousUnheld` the link types of a join to a table without a permission of any web role.
 *
 * `byLookup` holds for an outer and an inner join alike that leads through a lookup of the listed table to the joined row and
 * has no link or filter of its own.
 *
 * With `innerAlone` an inner join of the listed table that has a join below it or a filter of its own keeps the
 * permission, unless the visitor reads its table whole.
 *
 * `innerChain` names the chains of two with an inner join, the second to a table under Contact scope: 'behindContact' with
 * the first under Contact scope too, 'behindGlobal' with the first under a Global permission, 'pairBehindGlobal' the same
 * where the view joins nothing below the second.
 */
const CONTACT = ['contact'];
const OR_NONE = ['contact', 'none'];
// Recorded 2027-01-01, two runs on each of two sites: a list, a subgrid and an entityview read the joined rows alike in each
// of these states, a Self permission being one on contacts. Each join led through a lookup of the listed table and had no
// link or filter of its own. A join to child rows or to an intersect table was not recorded so. 'unlinked' is a Contact or
// Account permission that names no relationship (unlinkedScopeGrant in permission-query.mjs).
const BY_LOOKUP = ['contact', 'parent', 'contact+parent', 'self', 'parent+self', 'none', 'unlinked'];
const LIST_VIEW = {
  outer: ['contact', 'account', 'none'],
  inner: CONTACT,
  byLookup: BY_LOOKUP,
  chain: ['contact', 'account+contact', 'none'],
  innerChain: ['behindContact'],
};
const CLASSIC_GRID = {
  ...LIST_VIEW,
  listedTable: { outer: CONTACT, inner: CONTACT },
  manyToMany: { outer: OR_NONE, inner: OR_NONE },
  anyFilter: OR_NONE,
};
const CALENDAR = { outer: CONTACT, inner: CONTACT, chain: OR_NONE };
const BOTH_LINK_TYPES = ['outer', 'inner'];
const JOINED_TABLE_READS = {
  list: { ...CLASSIC_GRID, anonymousUnheld: BOTH_LINK_TYPES },
  subgrid: { ...CLASSIC_GRID, innerChain: ['behindContact', 'pairBehindGlobal'], anonymousUnheld: BOTH_LINK_TYPES },
  entityview: { ...LIST_VIEW, anonymousUnheld: BOTH_LINK_TYPES },
  // The dialog of a basic form that inserts.
  lookup: { outer: ['contact', 'account', 'none'], inner: OR_NONE, anonymousOuter: ['none'] },
  // That of a basic form that edits and of a step that inserts: recorded over these two joins only.
  formLookup: { outer: CONTACT, inner: ['none'] },
  associate: { outer: CONTACT, chain: ['none'] }, // the dialog of a many-to-many subgrid
  associateOneToMany: { outer: CONTACT },
  // Of a classic list. For a visitor who is not signed in, only an outer join was recorded.
  excelDownload: { outer: OR_NONE, inner: CONTACT, chain: OR_NONE, anonymousUnheld: ['outer'] },
  // Of a subgrid. An inner join of the listed table was recorded without a join below it or a filter (innerAlone).
  excelSubgridDownload: {
    outer: CONTACT,
    inner: CONTACT,
    innerAlone: true,
    chain: OR_NONE,
    innerChain: ['pairBehindGlobal'],
  },
  // Of a classic list. Its chains with an inner join were recorded two joins deep below a join to a Global table.
  csvDownload: { outer: OR_NONE, inner: OR_NONE, innerChain: ['behindGlobal'], anonymousUnheld: ['outer'] },
  // Of a subgrid. Its chains of joins were recorded over a first join to a Global table, which reads every row.
  csvSubgridDownload: {
    inner: CONTACT,
    innerAlone: true,
    chain: OR_NONE,
    chainFromGlobal: true,
    innerChain: ['pairBehindGlobal'],
  },
  calendarFeed: CALENDAR, // of a list
  iCalendar: CALENDAR, // the iCalendar address of a list
  // The dataset code component of a list.
  codeComponentList: {
    outer: OR_NONE,
    inner: OR_NONE,
    innerChain: ['behindContact'],
    anonymousUnheld: BOTH_LINK_TYPES,
  },
  // Not recorded: the portal search (view), a calendar or a code component of another grid, every other download.
};

/** The kind of a grid read, as JOINED_TABLE_READS names it. */
function gridReadKind(model, request, context) {
  const isList = model.kind === 'list';
  if (context.secure?.pcf) return codeComponentReadKind(isList, request, context);
  if (context.calendarWindow && isList) return context.calendarWindow.feed ? 'calendarFeed' : 'iCalendar';
  if (context.calendarWindow) return 'calendar';
  if (request.download) return downloadKind(model.kind, request.download);
  if (model.kind === 'associate' && !model.relationship?.intersect) return 'associateOneToMany';
  // A create dialog, a step that edits and a form that only shows are not recorded.
  if (model.kind === 'lookup' && !model.insertPage) return model.editOrStepPage ? 'formLookup' : 'otherLookup';
  return model.kind;
}

// Of a code component only the rows of a list are recorded, not its downloads or calendar.
function codeComponentReadKind(isList, request, context) {
  return isList && !request.download && !context.calendarWindow ? 'codeComponentList' : 'codeComponent';
}

const DOWNLOAD_KINDS = new Map([
  ['list excel', 'excelDownload'],
  ['list csv', 'csvDownload'],
  ['subgrid excel', 'excelSubgridDownload'],
  ['subgrid csv', 'csvSubgridDownload'],
]);
const downloadKind = (grid, format) => DOWNLOAD_KINDS.get(`${grid} ${format}`) ?? 'download';

/**
 * Whether a part of a query names a joined table: a condition or an order with `entityname`, or a comparison with a column
 * of a join (`valueof`).
 */
const namesJoin = (node) =>
  Boolean(node.attrs.entityname) || node.attrs.valueof?.indexOf('.') > 0 || node.children.some(namesJoin);

/**
 * What is recorded for a grid. For a visitor who is not signed in only its plain read was: no search, no sort by a joined
 * column and no condition on a joined table. `fetch` is the query as it is sent, with what the request added to the view.
 */
function joinReadsOf(kind, fetch, request) {
  const reads = JOINED_TABLE_READS[kind] ?? null;
  const asked =
    String(request.search ?? '').trim() || String(request.sortExpression ?? '').includes('.') || namesJoin(fetch);
  return reads && asked ? { ...reads, anonymousUnheld: [] } : reads;
}

/** What the store must know about the view of a grid. `addedLinks` are the positions of the links that the grid added. */
function viewOptionsOf(kind, view, { fetch, addedLinks }, context, request) {
  const joinReads = joinReadsOf(kind, fetch, request);
  const known = { name: view.name, ...(addedLinks.length ? { addedLinks } : {}) };
  return {
    ...(joinReads ? { portalView: known } : { gridView: known }),
    joinReads,
    reportUncheckedRead: context.reportUncheckedRead,
  };
}

const linksBelow = (node) =>
  node.children.flatMap((child) => [...(child.name === 'link-entity' ? [child] : []), ...linksBelow(child)]);

/**
 * The sort as a view grid sends it (recorded 2026-12-24, two runs). A column of a table that the listed one joins gives no
 * order. A column of a join inside a join orders the listed table by its column of that name. Without one the part is left
 * out, and a view without another part keeps its own order.
 */
function viewGridSort(fetch, sort, rootHas) {
  const entity = rootEntity(fetch);
  const aliases = linkAliases(entity);
  return sort.flatMap((part) => {
    if (!part.attribute.includes('.')) return [part];
    const [alias, attribute] = part.attribute.split('.');
    const link = aliases.get(alias)?.link;
    if (!link || childNodes(entity, 'link-entity').includes(link)) return [part];
    return rootHas(attribute) ? [{ ...part, attribute }] : [];
  });
}

/** `joined` is false for a grid whose sort by a joined column the portal accepts and sends without an order. */
function applySort(fetch, sort, joined = true) {
  if (!sort.length) return;
  const entity = rootEntity(fetch);
  const strip = (node) => {
    node.children = node.children.filter((child) => child.name !== 'order');
    for (const link of childNodes(node, 'link-entity')) strip(link);
  };
  strip(entity);
  const aliases = linkAliases(entity);
  for (const part of sort) {
    const [alias, attribute] = part.attribute.includes('.') ? part.attribute.split('.') : [null, part.attribute];
    const target = alias ? joined && aliases.get(alias)?.link : entity;
    if (!target) continue;
    target.children.push({
      name: 'order',
      attrs: { attribute, descending: part.descending ? 'true' : 'false' },
      children: [],
      text: '',
    });
  }
}

function sortGrid(fetch, expression, { model, layout, tableFields, joined }) {
  const allowed = new Set(
    layout.Columns.filter((column) => column.Type === 0 && !column.SortDisabled).map((column) => column.LogicalName),
  );
  const sort = parseGridSortExpression(expression, allowed);
  const rootHas = (name) => name === model.idColumn || name === model.primaryName || Object.hasOwn(tableFields, name);
  const nested = !joined && Boolean(JOINED_TABLE_READS[model.kind]?.chain);
  applySort(fetch, nested ? viewGridSort(fetch, sort, rootHas) : sort, joined);
}

/**
 * The (table, column) => masked predicate of a grid's reader (portal-authorization maskedColumn, the operand rule of a portal
 * read), or null. A masked column is left out of quick search and is SortDisabled, so a search or sort never sends an operand
 * the read refuses with 0x80041155. The portal's own search/sort over a masked view column is assumed, not observed.
 */
export function gridMasked(context) {
  const auth = context?.store?.portalAuthorization;
  return auth?.maskedColumn
    ? (table, column) => auth.maskedColumn(context.identity ?? {}, table, column, { portalRequest: true })
    : null;
}

/** Native quick search: begins-with on the view's text columns ("*" is a wildcard), masked columns excluded (gridMasked). */
function applySearch(fetch, search, columns, metadata, entity, { masked = null, joined = true } = {}) {
  const query = String(search ?? '')
    .trim()
    .slice(0, 3999);
  if (!query) return;
  const pattern = `${query.replaceAll('*', '%')}%`;
  const conditions = [];
  for (const column of columns) {
    if (column.Type !== 0 || (!joined && column.LogicalName.includes('.'))) continue;
    const condition = searchCondition(fetch, column, metadata, entity, masked, pattern);
    if (condition) conditions.push(condition);
  }
  if (!conditions.length) return;
  // Recorded 2026-12-24, two runs: the search is an "or" filter inside an "and" filter.
  rootEntity(fetch).children.push(filterNode('and', [filterNode('or', conditions)]));
}

function searchCondition(fetch, column, metadata, entity, masked, pattern) {
  const { table, attribute: name, field } = columnMetadata(metadata, entity, fetch, column.LogicalName);
  if (masked?.(table, name)) return null;
  const type = String(field?.dataverseType ?? '').toLowerCase();
  if (type && !/^(nvarchar|string|memo|ntext)$/.test(type)) return null;
  if (!type && column.LogicalName.includes('.')) return null;
  const [alias, attribute] = column.LogicalName.includes('.')
    ? column.LogicalName.split('.')
    : [null, column.LogicalName];
  return conditionNode({ attribute, operator: 'like', value: pattern, ...(alias ? { entityname: alias } : {}) });
}

// What a text box of a classic list was sent: a space at the end counts (recorded 2027-01-01, two runs on each of two sites).
// One in front was not recorded and does not count.
const typedTexts = (params, id) =>
  params
    .getAll(id)
    .map((value) => value.trimStart())
    .filter(Boolean);

/** `classic`: the request of a classic list. How a modern list and an entityview read typed text is not recorded. */
function applyMetaFilter(fetch, metaFilter, definition, { checkCondition, classic }) {
  if (!metaFilter || !definition) return;
  const params = new URLSearchParams(String(metaFilter));
  const entity = rootEntity(fetch);
  const filters = entity.children.length;
  for (const group of metaFilterGroups(definition)) {
    if (isDateGroup(group)) {
      applyDateMetaFilter(entity, group, params.getAll(group.id));
      continue;
    }
    const selected = params
      .getAll(group.id)
      .map((value) => value.trim())
      .filter(Boolean);
    if (!selected.length) continue;
    applyMetaGroup(entity, group, { selected, typed: classic ? typedTexts(params, group.id) : null }, checkCondition);
  }
  // Recorded 2026-12-24, two runs: only a query with a chosen filter asks for distinct rows, and only when the definition
  // says distinct.
  if (entity.children.length > filters && metaFilterDistinct(definition)) fetch.attrs.distinct = 'true';
}

/** `selected` are the values of a group without spaces around them, `typed` the same as a classic list reads typed text. */
function applyMetaGroup(entity, group, { selected, typed }, checkCondition) {
  if (group.type === 'textfilter')
    return applyTextMetaFilter(entity, group, typed?.map(typedPattern) ?? selected.map(containsPattern));
  if (group.kind === 'link') return applyLinkMetaFilter(entity, group, linkConditions(group, selected));
  applyAttributeMetaFilter(entity, group, { selected, typed: typed ?? selected }, checkCondition);
}

// "*" is the wildcard, and one more follows the text: it finds what starts with the text.
const typedPattern = (text) => `${text.replaceAll('*', '%')}%`;
const containsPattern = (text) => `%${typedPattern(text)}`;

function applyTextMetaFilter(entity, group, patterns) {
  const attribute = group.node['adx.attribute'];
  if (!safeName(attribute)) return;
  entity.children.push(
    filterNode(
      'or',
      patterns.map((value) => conditionNode({ attribute, operator: 'like', value })),
    ),
  );
}

const filterTypeOf = (filter) => (filter?.type === 'and' ? 'and' : 'or');

// The values typed for a condition with adx:uiinputtype="text" replace the one of the definition, and its own operator
// stays. A chosen option of the group is such a value too: with "and", the option "1" finds only rows that also start with
// "1". The rows are recorded (2027-01-01, two runs on each of two sites), the hosted query is not.
// Only like and not-like take this pattern. Other operators compare literal values, and a wildcard invalidates a date or number.
const typedConditions = (node, texts) =>
  texts.map((text) =>
    definedCondition({ ...node, value: ['like', 'not-like'].includes(node.operator) ? typedPattern(text) : text }),
  );

const appliesCondition = (node) => safeName(node.attribute) && /^[a-z-]+$/.test(node.operator ?? 'eq');

const definedCondition = ({ attribute, operator = 'eq', value }) =>
  conditionNode({ attribute, operator, ...(value != null ? { value: String(value) } : {}) });

// Unlike typed text, each date is for just one condition, including when a bound is empty.
function applyDateMetaFilter(entity, group, values) {
  const conditions = filterOptionNodes(group).flatMap((node, index) => {
    const value = values[index]?.trim();
    return value && appliesCondition(node) ? [definedCondition({ ...node, value })] : [];
  });
  if (group.kind === 'link') return applyLinkMetaFilter(entity, group, conditions);
  if (conditions.length) entity.children.push(filterNode(filterTypeOf(group.node), conditions));
}

const bareGuid = (value) => {
  const id = String(value ?? '').replace(/[{}]/g, '');
  return GUID.test(id) ? id : null;
};

/** The conditions a link group adds: the typed text, the chosen options of the definition and the chosen records. */
function linkConditions(group, selected) {
  const nodes = filterOptionNodes(group);
  const attribute = nodes[0]?.attribute ?? filterLink(group.node).from;
  const equals = (id, name) => (safeName(name) ? [conditionNode({ attribute: name, operator: 'eq', value: id })] : []);
  const offered = nodes.filter((node) => !isDynamicCondition(node));
  const chosen = offered.flatMap((node) => {
    if (isTextCondition(node)) return appliesCondition(node) ? typedConditions(node, selected) : [];
    if (!selected.includes(String(node['adx.id']))) return [];
    const id = (node.operator ?? 'eq') === 'eq' ? bareGuid(node.value) : null;
    if (id) return equals(id, node.attribute ?? attribute);
    return appliesCondition(node) ? [definedCondition(node)] : [];
  });
  if (offered.some(isTextCondition)) return chosen;
  return [...chosen, ...selected.map(bareGuid).flatMap((id) => (id ? equals(id, attribute) : []))];
}

const validFilterLink = ({ name, from, to }) => [name, from, to].every(safeName);
const metaLink = ({ name, from, to }, attrs, children) => ({
  name: 'link-entity',
  attrs: { name, from, to, 'link-type': 'inner', ...attrs },
  children,
  text: '',
});

// Below the chosen link the definition can constrain related rows further. Those predicates are fixed, even when
// their condition IDs are the same as the IDs of options on the parent link.
const fixedMetaFilter = (node) =>
  filterNode(node.type === 'or' ? 'or' : 'and', [
    ...(node.conditions ?? []).filter(appliesCondition).map(definedCondition),
    ...(node.filters ?? []).map(fixedMetaFilter),
  ]);

function fixedMetaLinks(node) {
  return (node.links ?? [])
    .filter(validFilterLink)
    .map((child) =>
      metaLink(child, { 'link-type': child['link-type'] ?? 'inner' }, [
        ...(child.filters ?? []).map(fixedMetaFilter),
        ...fixedMetaLinks(child),
      ]),
    );
}

function applyLinkMetaFilter(entity, group, conditions) {
  if (!conditions.length) return;
  const node = group.node;
  const target = filterLink(node);
  if (![node, target].every(validFilterLink)) return;
  const chosen = metaLink(target, { alias: `mf_${group.id}` }, [
    filterNode(filterTypeOf(target.filters?.[0]), conditions),
    ...fixedMetaLinks(target),
  ]);
  entity.children.push(target === node ? chosen : metaLink(node, { intersect: 'true' }, [chosen]));
}

// Recorded 2026-12-24, two runs: a dynamic filter compares with eq, on a choices (multi-select) column too, so a row is
// found only when it holds exactly the chosen option.
function dynamicChoiceCondition(group, value) {
  const attribute = dynamicFilterColumn(group.node);
  return safeName(attribute) ? conditionNode({ attribute, operator: 'eq', value }) : null;
}

const CHOICES_OPERATORS = new Set(['contain-values', 'not-contain-values']);
const METAFILTER_REFUSED = 'MetaFilterRefused';
/**
 * The check of a fixed filter option. The portal writes its value as an attribute, and contain-values reads only <value>
 * elements, so Dataverse refuses the query as one without a value, and not-contain-values likewise (recorded 2026-12-24,
 * two runs). The grid answers the text as its 500 body.
 */
const fixedConditionCheck =
  (table, { metadata, attributeId, store }) =>
  ({ attribute, operator }) => {
    if (!CHOICES_OPERATORS.has(operator)) return;
    try {
      assertPlatformCondition({
        operator,
        definition: entityFields(metadata, table)[attribute],
        attribute,
        table,
        attributeId: attributeId?.(table, attribute) ?? '',
        now: timeOf({ store }),
      });
    } catch (error) {
      fail(error.message, 500, METAFILTER_REFUSED);
    }
  };

/** The conditions one option of an attribute group adds for the posted values: typed, dynamic or chosen by its id. */
function optionConditions(node, { selected, typed }, checkCondition) {
  if (isTextCondition(node) || isDynamicCondition(node)) {
    if (!appliesCondition(node)) return [];
    checkCondition(node);
    // The space at the end is recorded for the operator like only.
    if (isTextCondition(node)) return typedConditions(node, node.operator === 'like' ? typed : selected);
    return selected.map((value) => definedCondition({ ...node, value }));
  }
  if (!selected.includes(String(node['adx.id']))) return [];
  const conditions = (node.conditions ?? [node]).filter(appliesCondition).map((part) => {
    checkCondition(part);
    return definedCondition(part);
  });
  return conditions.length > 1 ? [filterNode('and', conditions)] : conditions;
}

function applyAttributeMetaFilter(entity, group, values, checkCondition) {
  // Attribute filter set / range / FetchXML filter: options are indexed conditions inside the definition; each selected
  // option index applies its condition. A dynamic picklist posts the chosen values themselves.
  const conditions =
    group.type === 'dynamicpicklistset'
      ? values.selected.map((value) => dynamicChoiceCondition(group, value)).filter(Boolean)
      : filterOptionNodes(group).flatMap((node) => optionConditions(node, values, checkCondition));
  if (conditions.length) entity.children.push(filterNode(filterTypeOf(group.node), conditions));
}

function applyUserFilters(fetch, model, request, identity, website) {
  if (model.kind !== 'list') return;
  const entity = rootEntity(fetch);
  const contactId = identity?.contactId ?? identity?.id;
  const accountId = identity?.accountId;
  const { portalUser, account, website: websiteAttribute } = model.userFilters;
  // The request names a choice only when the list configures both attributes; otherwise the configured one applies.
  const choosable = [portalUser, account].every((name) => name && safeName(name));
  let filter = choosable && (request.filter === 'account' || request.filter === 'user') ? request.filter : null;
  if (!filter)
    filter = chooseLazily(
      () => portalUser,
      () => 'user',
      () => (account ? 'account' : null),
    );
  if (filter === 'user' && portalUser && safeName(portalUser))
    entity.children.push(
      filterNode('and', [
        conditionNode({
          attribute: portalUser,
          operator: 'eq',
          value: contactId ?? '00000000-0000-0000-0000-000000000000',
        }),
      ]),
    );
  if (filter === 'account' && account && safeName(account))
    entity.children.push(
      filterNode('and', [
        conditionNode({
          attribute: account,
          operator: 'eq',
          value: accountId ?? '00000000-0000-0000-0000-000000000000',
        }),
      ]),
    );
  if (websiteAttribute && safeName(websiteAttribute) && website)
    entity.children.push(
      filterNode('and', [conditionNode({ attribute: websiteAttribute, operator: 'eq', value: website })]),
    );
}

// Tables whose rows come from elsewhere take the parent from a condition on the lookup: a data provider or the SharePoint
// document table reads it from there, an elastic table has no links, and a live portal checks a link's columns for its Web
// API. A parent table of these kinds gets no link either: its rows would be read from the provider for every page.
function linksToParentRow({ store, config }, tables) {
  if (config?.mode === 'live') return false;
  return tables.every(
    (table) =>
      !isElastic(mappingFor(store, table)) &&
      !store?.recordPipeline?.virtualProviders?.status(table)?.virtual &&
      !store?.tableReadGuards?.has(table),
  );
}

/**
 * The link to the parent row of a one-to-many subgrid, as a PreValidation step received it (recorded 2026-12-22, two
 * runs). `gridParent` lets the store find this link again: the visitor's grants apply to the listed table alone.
 */
function gridParentLink(fetch, name, relation, parentId) {
  const taken = new Set();
  const collect = (node) => {
    taken.add(node.attrs.alias);
    node.children.forEach(collect);
  };
  collect(fetch);
  let index = 0;
  while (taken.has(`generated_alias_${name}_${index}`)) index++;
  const attrs = { name, from: relation.from, to: relation.to, alias: `generated_alias_${name}_${index}` };
  rootEntity(fetch).children.push({
    name: 'link-entity',
    attrs,
    children: [filterNode('and', [conditionNode({ attribute: relation.from, operator: 'eq', value: parentId })])],
    text: '',
  });
  return { gridParent: { link: attrs, parentId } };
}

/** Restricts a subgrid's query to its parent row and answers what the store must know about the added link. */
function applyRelationship(fetch, model, parentId, context) {
  if (model.kind !== 'subgrid' && model.kind !== 'associate') return;
  // A subgrid without a relationship (empty RelationshipName) lists its whole view: no parent
  // filter, table permissions decide.
  if (model.kind === 'subgrid' && !String(model.cell?.relationship ?? '').trim()) return;
  const relation = model.relationship;
  if (!relation?.many)
    fail(
      `Subgrid ${model.cell.id} requires exported relationship ${model.cell.relationship}`,
      501,
      'SUBGRID_RELATIONSHIP_REQUIRED',
    );
  if (model.kind === 'associate') return;
  // An insert-mode form's code component subgrid has no parent record: the platform binds it to the empty id
  // (data-ref-id all zeros), so a related subgrid lists no rows.
  parentId ||= '00000000-0000-0000-0000-000000000000';
  const entity = rootEntity(fetch);
  if (!relation.intersect) {
    const parent = canonical(model.schema?.entity);
    if ([parent, relation.from, relation.to].every(safeName) && linksToParentRow(context, [model.entity, parent]))
      return gridParentLink(fetch, parent, relation, parentId);
    entity.children.push(
      filterNode('and', [conditionNode({ attribute: relation.to, operator: 'eq', value: parentId })]),
    );
    return;
  }
  // The declared parent navigation contains both intersect columns even without a child navigation.
  const { intersect } = relation;
  if (
    canonical(relation.entity) !== canonical(model.entity) ||
    ![intersect.entity, intersect.from, intersect.to, relation.from, relation.to].every(safeName)
  )
    fail(`Subgrid ${model.cell.id} intersection is unresolved`, 501, 'SUBGRID_RELATIONSHIP_REQUIRED');
  entity.children.push({
    name: 'link-entity',
    attrs: {
      name: intersect.entity,
      from: intersect.to,
      to: relation.to,
      'link-type': 'inner',
      intersect: 'true',
    },
    children: [filterNode('and', [conditionNode({ attribute: intersect.from, operator: 'eq', value: parentId })])],
    text: '',
  });
  return {
    nativeGridIntersection: {
      target: model.entity,
      parentId,
      relationship: {
        entity: canonical(model.schema.entity),
        from: relation.to,
        to: relation.from,
        intersect: { entity: intersect.entity, from: intersect.to, to: intersect.from },
      },
    },
  };
}

/**
 * Lookup related records filtering: a lookup control that names FilterRelationshipName and a dependent column lists
 * only the target rows related through that relationship to the dependent record (the posted filterValue). Only the
 * relationship the form control declares is honoured; a request without a dependent record id lists the whole view.
 * The relationship is read from the dependent table's side: N:N through its intersect, or 1:N through the target's
 * lookup column.
 */
function applyLookupRelatedRecordFilter(fetch, model, request, store) {
  const related = model.kind === 'lookup' ? model.field?.lookupRelatedFilter : null;
  if (!related || request?.applyRelatedRecordFilter !== true) return;
  if (String(request.filterRelationshipName ?? '') !== related.relationship) return;
  const value = canonical(request.filterValue);
  if (!GUID.test(value)) return;
  const dependent = canonical(related.entity);
  const named = (mapping) =>
    Object.entries(mapping?.relationships ?? {}).filter(
      ([name, relation]) => name === related.relationship || relation.schemaName === related.relationship,
    );
  const entity = rootEntity(fetch);
  const nn = named(mappingFor(store, dependent)).find(
    ([, relation]) => relation.intersect && canonical(relation.entity) === model.entity,
  )?.[1];
  if (nn) {
    entity.children.push({
      name: 'link-entity',
      attrs: {
        name: nn.intersect.entity,
        from: nn.intersect.to,
        to: model.idColumn,
        'link-type': 'inner',
        intersect: 'true',
      },
      children: [filterNode('and', [conditionNode({ attribute: nn.intersect.from, operator: 'eq', value })])],
      text: '',
    });
    return;
  }
  const lookup = named(mappingFor(store, model.entity)).find(
    ([, relation]) => !relation.many && canonical(relation.entity) === dependent,
  )?.[1];
  if (!lookup)
    fail(
      `Lookup ${model.field?.name ?? ''} related records relationship ${related.relationship} is unresolved`,
      501,
      'LOOKUP_RELATIONSHIP_REQUIRED',
    );
  entity.children.push(filterNode('and', [conditionNode({ attribute: lookup.from, operator: 'eq', value })]));
}

// ---- Record shaping (EntityRecord contract).

const NET_TYPES = {
  nvarchar: 'System.String',
  string: 'System.String',
  memo: 'System.String',
  ntext: 'System.String',
  int: 'System.Int32',
  integer: 'System.Int32',
  bigint: 'System.Int64',
  decimal: 'System.Decimal',
  float: 'System.Double',
  double: 'System.Double',
  money: 'Microsoft.Xrm.Sdk.Money',
  bit: 'System.Boolean',
  boolean: 'System.Boolean',
  datetime: 'System.DateTime',
  lookup: 'Microsoft.Xrm.Sdk.EntityReference',
  customer: 'Microsoft.Xrm.Sdk.EntityReference',
  owner: 'Microsoft.Xrm.Sdk.EntityReference',
  picklist: 'Microsoft.Xrm.Sdk.OptionSetValue',
  state: 'Microsoft.Xrm.Sdk.OptionSetValue',
  status: 'Microsoft.Xrm.Sdk.OptionSetValue',
  multiselectpicklist: 'Microsoft.Xrm.Sdk.OptionSetValueCollection',
  uniqueidentifier: 'System.Guid',
  primarykey: 'System.Guid',
};
const NUMERIC_TYPES = ['int', 'bigint', 'decimal', 'float', 'money'];
const NUMERIC_NET_TYPES = new Set(NUMERIC_TYPES.map((dataverseType) => NET_TYPES[dataverseType]));

const pad = (value, length = 2) => String(value).padStart(length, '0');
/** .NET custom date format subset used by portal DateTime/* site settings. */
export function formatDotNetDate(date, format) {
  const months = [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ];
  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const hours = date.getUTCHours();
  const tokens = {
    yyyy: String(date.getUTCFullYear()),
    yy: pad(date.getUTCFullYear() % 100),
    MMMM: months[date.getUTCMonth()],
    MMM: months[date.getUTCMonth()].slice(0, 3),
    MM: pad(date.getUTCMonth() + 1),
    M: String(date.getUTCMonth() + 1),
    dddd: days[date.getUTCDay()],
    ddd: days[date.getUTCDay()].slice(0, 3),
    dd: pad(date.getUTCDate()),
    d: String(date.getUTCDate()),
    HH: pad(hours),
    H: String(hours),
    hh: pad(hours % 12 || 12),
    h: String(hours % 12 || 12),
    mm: pad(date.getUTCMinutes()),
    m: String(date.getUTCMinutes()),
    ss: pad(date.getUTCSeconds()),
    s: String(date.getUTCSeconds()),
    tt: hours < 12 ? 'AM' : 'PM',
  };
  return String(format).replace(
    /'[^']*'|yyyy|yy|MMMM|MMM|MM|M|dddd|ddd|dd|d|HH|H|hh|h|mm|m|ss|s|tt/g, // NOSONAR: regex kept: a rewrite would change matches or captures
    (token) => (token.startsWith("'") ? token.slice(1, -1) : tokens[token]),
  );
}

/**
 * The user's time zone with its daylight-saving rules. The platform reads it from the
 * timeZoneCode cookie its client sets; an IANA name there is honoured. Otherwise, on loopback
 * the browser shares this machine's zone: use it when its current offset matches the offset
 * the grid request reports (getTimezoneOffset), else the fixed offset applies.
 */
export function requestTimeZone(req, offset, now = new Date()) {
  const cookie = /(?:^|;\s*)timeZoneCode=([^;]+)/.exec(req?.headers?.cookie ?? '')?.[1];
  let zone = null;
  try {
    zone = cookie ? decodeURIComponent(cookie) : null;
  } catch {
    // A cookie that is not valid percent-encoding names no zone.
  }
  if (zone && (zone.includes('/') || zone === 'UTC') && isTimeZoneName(zone)) return zone;
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return offset !== undefined && offset !== null && offset !== '' && Number(offset) === now.getTimezoneOffset()
    ? local
    : null;
}
/** A Date whose UTC fields are the wall-clock time in the user's zone (or fixed offset). */
export function userLocalDate(date, { timeZone, timezoneOffset = 0 } = {}) {
  if (!timeZone) return new Date(date.getTime() - Number(timezoneOffset || 0) * 60000);
  const parts = Object.fromEntries(
    zoneFormatter(timeZone)
      .formatToParts(date)
      .map((part) => [part.type, part.value]),
  );
  return new Date(
    Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour) % 24,
      Number(parts.minute),
      Number(parts.second),
    ),
  );
}

// The grid service formats values with the request language's culture (en-US for 1033):
// date and time "M/d/yyyy h:mm tt"; the site's DateTime/* settings apply in the client only.
const CULTURE_DATE = 'M/d/yyyy';
const CULTURE_DATETIME = 'M/d/yyyy h:mm tt';

export function attributeEntry(
  name,
  value,
  {
    field,
    settings: _settings,
    entity,
    primaryName,
    timezoneOffset = 0,
    timeZone = null,
    currency = () => null,
    columnFacts,
  },
) {
  const dataverseType = String(field?.dataverseType ?? '').toLowerCase();
  let type = NET_TYPES[dataverseType];
  const inner = scalar(value);
  if (!type) {
    if (value && typeof value === 'object' && 'logical_name' in value) type = NET_TYPES.lookup;
    else if (value && typeof value === 'object' && 'label' in value) type = NET_TYPES.picklist;
    else if (typeof value === 'boolean') type = 'System.Boolean';
    else if (typeof value === 'number') type = Number.isInteger(value) ? 'System.Int32' : 'System.Decimal';
    else if (typeof value === 'string' && GUID.test(value)) type = 'System.Guid';
    else type = 'System.String';
  }
  // Strings and ids carry no formatted value (Dataverse FormattedValues has none for them).
  const entry = {
    Name: name,
    Type: type,
    Value: inner,
    FormattedValue: '',
    DateTimeFormat: 'DateAndTime',
    DisplayValue: inner == null ? '' : String(inner),
    AttributeMetadata: withColumnFacts(
      attributeMetadata(entity, name.split('.').at(-1), field, { primaryName }) ??
        compactAttributeMetadata(entity, name.split('.').at(-1), field, primaryName),
      columnFacts,
    ),
    DateTimeBehavior: null,
  };
  formatAttributeEntry(entry, value, inner, type, field, { timeZone, timezoneOffset, currency });
  return entry;
}

/** Whether a numeric column holds the text of its masking rule, which the visitor sees instead of the number. */
const isMaskText = (type, inner) =>
  NUMERIC_NET_TYPES.has(type) && typeof inner === 'string' && inner !== '' && Number.isNaN(Number(inner));

function formatAttributeEntry(entry, value, inner, type, field, { timeZone, timezoneOffset, currency }) {
  if (type === NET_TYPES.lookup) return formatLookupEntry(entry, value, field);
  if (type === NET_TYPES.picklist) return formatPicklistEntry(entry, value, inner, field);
  if (type === NET_TYPES.multiselectpicklist) return formatMultiPicklistEntry(entry, value, inner, field);
  if (isMaskText(type, inner)) return Object.assign(entry, { Value: null, FormattedValue: String(inner) });
  if (type === 'Microsoft.Xrm.Sdk.Money') return formatMoneyEntry(entry, inner, field, currency);
  if (type === 'System.Boolean') return formatBooleanEntry(entry, inner, field);
  if (type === 'System.DateTime') return formatDateEntry(entry, inner, field, timeZone, timezoneOffset);
  if (type === 'System.Decimal' || type === 'System.Double') return formatDecimalEntry(entry, inner, field);
  if (type === 'System.Int32' || type === 'System.Int64') return formatIntegerEntry(entry, inner);
  if (type === 'System.Guid') {
    entry.Value = inner == null ? null : canonical(inner);
    entry.DisplayValue = entry.Value ?? '';
  }
}

function formatLookupEntry(entry, value, field) {
  const id = canonical(value?.id ?? value);
  entry.Value = id
    ? {
        Id: id,
        LogicalName: value?.logical_name ?? field?.lookupTargets?.[0] ?? null,
        Name: value?.name ?? null,
        KeyAttributes: [],
        RowVersion: null,
        ExtensionData: null,
      }
    : null;
  entry.FormattedValue = entry.DisplayValue = value?.name ?? '';
}

function formatPicklistEntry(entry, value, inner, field) {
  const number = inner == null || inner === '' ? null : Number(inner);
  const option = (field?.options ?? []).find((candidate) => Number(candidate.value) === number);
  entry.Value = number == null ? null : { Value: number, ExtensionData: null };
  entry.FormattedValue = entry.DisplayValue = value?.label ?? option?.label ?? (number == null ? '' : String(number));
}

function formatMultiPicklistEntry(entry, value, inner, field) {
  const values = (
    Array.isArray(value)
      ? value
      : String(inner ?? '')
          .split(',')
          .filter((item) => item.trim() !== '')
  )
    .map((item) => Number(scalar(item)))
    .filter(Number.isFinite);
  const labels = values.map(
    (number) => (field?.options ?? []).find((option) => Number(option.value) === number)?.label ?? String(number),
  );
  entry.Value = values.map((number) => ({ Value: number, ExtensionData: {} }));
  // The service's formatted value of a choices column is its last selected label; the display value joins all.
  entry.FormattedValue = labels.at(-1) ?? '';
  entry.DisplayValue = labels.join('; ');
}

function formatMoneyEntry(entry, inner, field, currency) {
  const number = inner == null || inner === '' ? null : Number(inner);
  entry.Value = number == null ? null : { Value: number, ExtensionData: null };
  // The record's currency supplies the symbol and, for currency-precision columns (PrecisionSource 2), the decimals.
  const money = number == null ? null : currency();
  const digits =
    Number(field?.precisionSource) === 2 && Number.isInteger(Number(money?.currencyprecision))
      ? Number(money.currencyprecision)
      : Number(field?.precision ?? 2);
  // The text of Dataverse's formatted value, a negative amount in parentheses (recorded 2026-12-24, one recording with two
  // reads: English site, negativecurrencyformatcode 0; another code or language is not recorded).
  const definition = { dataverseType: 'money', precision: digits };
  entry.FormattedValue = entry.DisplayValue =
    formattedValue(number, definition, { currencySymbol: money?.currencysymbol }) ?? '';
}

function formatBooleanEntry(entry, inner, field) {
  const bool = inner === true || inner === 1 || /^(true|1)$/i.test(String(inner ?? ''));
  entry.Value = inner == null ? null : bool;
  const option = (field?.options ?? []).find((candidate) => Number(candidate.value) === (bool ? 1 : 0));
  entry.FormattedValue = entry.DisplayValue = chooseLazily(
    () => inner == null,
    () => '',
    () =>
      option?.label ??
      chooseLazily(
        () => bool,
        () => 'Yes',
        () => 'No',
      ),
  );
}

function formatDateEntry(entry, inner, field, timeZone, timezoneOffset) {
  const parsed = parseDateValue(inner);
  const date = chooseLazily(
    () => inner == null || inner === '',
    () => null,
    () =>
      new Date(
        chooseLazily(
          () => parsed,
          () => parsed.ms,
          () => inner,
        ),
      ),
  );
  const dateOnly = field?.dateTimeBehavior === 'DateOnly' || /^date(only)?$/i.test(field?.format ?? '');
  if (field?.dateTimeBehavior) entry.DateTimeBehavior = { Value: field.dateTimeBehavior, ExtensionData: {} };
  if (date && !Number.isNaN(date.getTime())) {
    entry.Value = `/Date(${date.getTime()})/`;
    entry.DateTimeFormat = dateOnly ? 'DateOnly' : 'DateAndTime';
    const local =
      dateOnly || field?.dateTimeBehavior === 'TimeZoneIndependent'
        ? date
        : userLocalDate(date, { timeZone, timezoneOffset });
    entry.FormattedValue = formatDotNetDate(local, dateOnly ? CULTURE_DATE : CULTURE_DATETIME);
    entry.DisplayValue = dateOnly ? date.toISOString().slice(0, 10) : date.toISOString().replace(/\.\d{3}Z$/, 'Z');
  } else {
    entry.Value = null;
    entry.FormattedValue = entry.DisplayValue = '';
  }
}

function formatDecimalEntry(entry, inner, field) {
  const number = inner == null || inner === '' ? null : Number(inner);
  entry.Value = number;
  const precision = Number(field?.precision ?? 2);
  entry.FormattedValue = entry.DisplayValue = number == null ? '' : formatNumber(number, precision);
}

function formatIntegerEntry(entry, inner) {
  const number = inner == null || inner === '' ? null : Number(inner);
  entry.Value = number;
  entry.FormattedValue = entry.DisplayValue = number == null ? '' : number.toLocaleString('en-US');
}

function permissionsFor(context, entity, row) {
  const { store, identity, config } = context;
  if (config?.mode === 'live' || typeof store.allowed !== 'function')
    return { CanRead: true, CanWrite: false, CanDelete: false, CanAppend: false, CanAppendTo: false };
  // The view row carries only its columns; scoped grants (parent, contact, account)
  // are evaluated on the stored record, as the platform does.
  let record = row;
  try {
    const id = row?.[mappingFor(store, entity).idColumn];
    record = (id != null && typeof store.get === 'function' ? store.get(entity, id, identity) : null) ?? row;
  } catch {
    record = row;
  }
  const allowed = (operation) => {
    try {
      return store.allowed(entity, operation, record, identity);
    } catch {
      return false;
    }
  };
  return {
    CanRead: allowed('read'),
    CanWrite: allowed('update'),
    CanDelete: allowed('delete'),
    CanAppend: allowed('append'),
    CanAppendTo: allowed('appendTo'),
  };
}

export function gridRecord(row, model, layout, context) {
  // The service names every lookup (EntityReference Name); a stored bare id is named as a portal read names it.
  row = namedGridRow(row, model, context);
  const fetch = (model.viewTree ??= parseFetchTree(model.view.fetchXml));
  const id = canonical(row[model.idColumn]);
  const attributes = gridAttributes(row, model, layout, context, fetch, id);
  const state = scalar(row.statecode);
  const status = scalar(row.statuscode);
  const unassessed = context.config?.mode !== 'live' && (model.kind === 'associate' || !hasItemActions(model));
  return {
    Id: id,
    EntityName: model.entity,
    Attributes: attributes,
    ...(unassessed
      ? UNASSESSED
      : { ...permissionsFor(context, model.entity, row), StatusCode: status == null ? 0 : Number(status) }),
    StateCode: unassessed || state == null ? 0 : Number(state),
  };
}

function namedGridRow(row, model, context) {
  if (context.config?.mode === 'live' || typeof context.store?.namedReferences !== 'function') return row;
  try {
    return context.store.namedReferences(context.store.resolveMapping(model.entity), row);
  } catch {
    /* unmapped table: values as stored */
    return row;
  }
}

function gridAttributes(row, model, layout, context, fetch, id) {
  const fields = entityFields(context.metadata, model.entity);
  const attributes = [];
  const seen = new Set();
  const record = { row, model, context, fetch, id };
  // The service returns only the attributes a record has a value for.
  for (const column of layout.Columns) {
    if (column.Type === 0) pushGridAttribute(attributes, seen, record, column.LogicalName, row[column.LogicalName]);
  }
  for (const [key, value] of Object.entries(row)) {
    if (key.includes('@') || key.startsWith('__') || /^_.*_value$/.test(key)) continue;
    if (!key.includes('.') && !fields[key] && key !== model.idColumn && !/^(statecode|statuscode)$/.test(key)) continue;
    pushGridAttribute(attributes, seen, record, key, value);
  }
  pushGridAttribute(attributes, seen, record, model.idColumn, id);
  // The columns of the listed table come first, its id and state included, in the order of the query (recorded 2027-01-01,
  // two runs: a view that names the id before the name), then those of joined tables (recorded 2026-12-23, two runs).
  const joined = ({ Name: name }) => name.includes('.');
  const queried = childNodes(rootEntity(fetch), 'attribute').map((node) => node.attrs.alias ?? node.attrs.name);
  const place = ({ Name: name }) => (queried.includes(name) ? queried.indexOf(name) : queried.length);
  const own = attributes.filter((entry) => !joined(entry)).sort((a, b) => place(a) - place(b));
  const others = attributes.filter(joined);
  // A row with a value in a choice column of a joined table names its state columns first (recorded 2027-01-01, two runs on
  // each of two sites).
  const isState = ({ Name: name }) => name === 'statecode' || name === 'statuscode';
  if (others.some(({ Type: type }) => type === NET_TYPES.picklist)) own.sort((a, b) => isState(b) - isState(a));
  return [...own, ...others];
}

function gridChoiceField(field, context) {
  if (
    field?.dataverseType !== 'multiselectpicklist' ||
    field.options != null ||
    !field.globalOptionSet ||
    !context.globalChoices
  )
    return field;
  if (context.choiceFields?.has(field)) return context.choiceFields.get(field);
  const local = {
    ...field,
    options: choiceFieldOptions(field, context.globalChoices, context.secure?.choiceLabelLcid),
  };
  context.choiceFields?.set(field, local);
  return local;
}

function gridColumn({ context, model, fetch }, name) {
  const cached = context.gridColumns?.get(name);
  if (cached) return cached;
  const column = columnMetadata(context.metadata, model.entity, fetch, name);
  context.gridColumns?.set(name, column);
  return column;
}

function pushGridAttribute(attributes, seen, record, name, value) {
  if (seen.has(name) || value == null || value === '') return;
  seen.add(name);
  const { model, context } = record;
  const { table, field } = gridColumn(record, name);
  attributes.push(
    attributeEntry(name, value, {
      field: gridChoiceField(field, context),
      settings: context.portal.settings,
      entity: table,
      primaryName: model.primaryName,
      timezoneOffset: context.timezoneOffset,
      timeZone: context.timeZone,
      currency: () => gridCurrency(record, name),
      columnFacts: context.columnFacts,
    }),
  );
}

// The platform assesses record privileges only for grids with item actions. Records it does not
// assess report every privilege false, StatusCode 0 and StateCode 0 (the statecode/statuscode
// attributes keep their values): grids without item actions (lookup dialogs, lists and subgrids
// configured without ItemActions). The associate dialog is a selection grid like a lookup dialog:
// its records are unassessed although it shares the subgrid's ItemActions. A subgrid with item
// actions is assessed whatever the grant's scope (children reached through the parent chain
// report CanRead/CanWrite/CanDelete true).
const UNASSESSED = {
  CanRead: false,
  CanWrite: false,
  CanDelete: false,
  CanAppend: false,
  CanAppendTo: false,
  StatusCode: 0,
};
const hasItemActions = (model) => gridItemActions(model.settings).some((action) => ACTION_TYPES[action?.Type]);
// Resolve each currency only when a visible money value needs it, for this synchronous row conversion only.
function gridCurrency(record, name) {
  const { context, model, row, id } = record;
  if (isBaseAmount(record, name)) {
    record.baseCurrency ??= baseCurrency(context.store);
    return record.baseCurrency;
  }
  if (record.currency === undefined) record.currency = recordCurrency(context, model.entity, row, id);
  return record.currency;
}
/** Whether a column is the `_base` companion of a money column: its amount is in the base currency (same recording). */
function isBaseAmount(record, name) {
  if (!name.endsWith('_base')) return false;
  return fieldKind(gridColumn(record, name.slice(0, -'_base'.length)).field) === 'money';
}
/** The transactioncurrency row of a record (read as the platform's formatter, not the persona). */
function recordCurrency(context, entity, row, id) {
  try {
    const reference =
      row.transactioncurrencyid ?? context.store?.get?.(entity, id, { admin: true })?.transactioncurrencyid;
    const currencyId = canonical(reference?.id ?? reference);
    return currencyId ? (context.store.get('transactioncurrency', currencyId, { admin: true }) ?? null) : null;
  } catch {
    return null;
  }
}

/** Whether the persona has any read grant for a table (native AccessDenied result). */
export function readDenied(context, entity) {
  const { store, identity } = context;
  if (context.config?.mode === 'live' || typeof store?.rules !== 'function' || identity?.admin) return false;
  let permissive;
  try {
    permissive = store.snapshot({ sections: ['settings'] })?.settings?.permissionMode === 'permissive';
  } catch {
    permissive = false;
  }
  return !permissive && !store.rules(entity, 'read', identity).length;
}

/**
 * The failure of a list, a subgrid or an entityview whose table the visitor would read by a Contact or Account permission that
 * names no relationship, null for any other refusal (recorded 2027-01-01, two runs on each of two sites, signed in, standard
 * authorization). The actions on a row, the downloads, the calendars, the dialogs and the code components were not recorded.
 */
export function unlinkedRead(entity, { store, identity }) {
  if (isAnonymous(identity) || store.enhancedAuthorization?.()) return null;
  const broken = unlinkedScopeGrant(permissionRules(store), entity, identity);
  if (!broken) return null;
  const failure = unlinkedScopeError(broken, entity);
  failure.details = { ...failure.details, permissionDiagnostic: unlinkedScopeFinding(failure, entity) };
  return failure;
}

function includeGridStateColumns(root, tableFields) {
  if (childNodes(root, 'all-attributes').length) return;
  const missing = ['statecode', 'statuscode'].filter(
    (name) => tableFields[name] && !childNodes(root, 'attribute').some((node) => node.attrs.name === name),
  );
  // After the columns of the view, as a PreValidation step received them (recorded 2026-12-22, two runs).
  root.children.splice(
    root.children.findLastIndex((node) => node.name === 'attribute') + 1,
    0,
    ...missing.map((name) => ({ name: 'attribute', attrs: { name }, children: [], text: '' })),
  );
}

/**
 * The answer of `read` to the page that `fetch` asks for. A list and a subgrid that have rows read the page before an empty
 * one, once (recorded 2026-12-23, two runs). An entityview was not recorded, nor were a calendar feed and a download.
 * `kind` is that of gridReadKind.
 */
async function readGridPage(fetch, read, kind) {
  const stepsBack = kind === 'list' || kind === 'subgrid';
  const rowsOf = (answer) => answer.entities ?? answer.value ?? [];
  const page = Number(fetch.attrs.page);
  let result = await read();
  if (stepsBack && page > 1 && !rowsOf(result).length && Number(result.total_record_count) > 0) {
    fetch.attrs.page = String(page - 1);
    result = await read();
  }
  return { result, rows: rowsOf(result) };
}

/**
 * Run one view query with the native grid semantics (relationship, user and
 * metadata filters, quick search, sort, 1-based pages, 5,000 count cap).
 */
/** The view that a grid request reads: that of its signed layout, else the asked one, else the first of the grid. */
const gridView = (model, request, secure) =>
  model.views.find((candidate) => canonical(candidate.id) === canonical(secure?.view ?? request.viewId)) ??
  model.views[0];

export async function executeGridQuery(model, request, context) {
  const view = gridView(model, request, context.secure);
  model = { ...model, view };
  const masked = gridMasked(context);
  const layout = buildLayout({
    view,
    entity: model.entity,
    idColumn: model.idColumn,
    primaryName: model.primaryName,
    metadata: context.metadata,
    settings: model.settings,
    configuration: {},
    secure: context.secure ?? { t: 'query' },
    masked,
    disableSorting: (context.config?.observed ?? context.portal?.observed)?.gridDisableSorting,
  });
  if (readDenied(context, model.entity)) return { model, view, layout, accessDenied: true, rows: [] };
  const { store, identity, readProvider } = context;
  const fetch = parseFetchTree(
    contextualViewFetchXml(view.fetchXml, { user: identity, website: context.portal.website }),
  );
  // The service also reads the record state (statecode, statuscode) for the state actions.
  const root = rootEntity(fetch);
  const joined = !isViewGrid(model, context);
  const tableFields = entityFields(context.metadata, model.entity);
  if (context.calendarWindow) applyCalendarWindow(root, model.calendar, tableFields, context.calendarWindow);
  includeGridStateColumns(root, tableFields);
  const viewLength = root.children.length;
  const parentOptions = applyRelationship(fetch, model, context.secure?.parent, context);
  applyLookupRelatedRecordFilter(fetch, model, request, store);
  const gridNodes = new Set(root.children.slice(viewLength));
  applyUserFilters(fetch, model, request, identity, context.portal.website?.id);
  if (context.workflowRecordId)
    root.children.push(
      filterNode('and', [
        conditionNode({ attribute: model.idColumn, operator: 'eq', value: context.workflowRecordId }),
      ]),
    );
  if (model.search?.enabled !== false)
    applySearch(fetch, request.search, layout.Columns, context.metadata, model.entity, { masked, joined });
  if (model.kind === 'list' && model.filter?.enabled)
    applyMetaFilter(fetch, request.metaFilter, model.filter.definition, {
      checkCondition: fixedConditionCheck(model.entity, context),
      classic: context.secure?.t === 'list' && !context.secure.modern,
    });
  // A dataset code component's grid (signed `pcf`) adds its filter, `pcfFilter` (pcf-grid-query.mjs).
  if (context.secure?.pcf) {
    if (Number(view.queryType) === 4)
      // A Quick Find view as the list view: the platform's grid-data answered 500.
      fail('The dataset view is a Quick Find view.', 500, 'PcfQuickFindView');
    applyPcfGridFilter(fetch, request.pcfFilter, {
      parse: parseFetchTree,
      fields: (table) => entityFields(context.metadata, table),
      masked: masked ?? undefined,
      invalid: () => fail('Invalid_Request', 400, 'Invalid_Request'),
      // The platform's own message; the dataset grid route answers it as its 500 body.
      missing: (table, column) =>
        fail(
          `'${table}' entity doesn't contain attribute with Name = '${column}' and NameMapping = 'Logical' (look up attribute by name is case-sensitive)`,
          500,
          'PcfMissingAttribute',
        ),
    });
  }
  sortGrid(fetch, request.sortExpression, { model, layout, tableFields, joined });
  const pageSize = Math.min(Math.max(Number(model.pageSize) || 10, 1), 250);
  // Whole numbers only: a fractional size is floored, and the page stays a safe positive integer (at most 1,000,000).
  const requestedSize = Math.floor(Number(request.pageSize));
  const effectiveSize = chooseLazily(
    () => requestedSize > 0 && requestedSize <= (request.allowLargePages ? 5000 : 50),
    () => requestedSize,
    () => pageSize,
  );
  const requestedPage = Math.floor(Number(request.page));
  const page = Number.isFinite(requestedPage) ? Math.min(Math.max(1, requestedPage), 1000000) : 1;
  delete fetch.attrs.top;
  fetch.attrs.count = String(effectiveSize);
  fetch.attrs.page = String(page);
  fetch.attrs.returntotalrecordcount = 'true';
  delete fetch.attrs['paging-cookie'];
  // The server-issued layout binds the label language to this grid. Leave query language and grants unchanged.
  const lcid = context.secure?.choiceLabelLcid;
  const languageOption = lcid == null ? {} : { language: { lcid } };
  const kind = gridReadKind(model, request, context);
  const addedLinks = linksBelow(fetch).flatMap((link, index) => (gridNodes.has(link) ? [index] : []));
  const options = {
    ...languageOption,
    ...parentOptions,
    ...viewOptionsOf(kind, view, { fetch, addedLinks }, context, request),
  };
  const read = () => readProvider.fetchXml(serializeFetchTree(fetch), identity, options);
  const answer = readGridPage(fetch, read, kind);
  const { result, rows, failure } = await (context.keepsFailure ? keptFailure(answer, context.keepsFailure) : answer);
  const total = Number(result.total_record_count);
  const itemCount = Number.isFinite(total) && total >= 0 ? Math.min(total, 5000) : -1;
  return {
    model,
    view,
    layout,
    rows,
    itemCount,
    moreRecords: Boolean(result.more_records) || itemCount > page * effectiveSize,
    page,
    pageSize: effectiveSize,
    failure,
  };
}
/** The answer of a read, or no rows and its error when `keeps(error)` says that the caller shows the failure itself. */
async function keptFailure(answer, keeps) {
  try {
    return await answer;
  } catch (error) {
    if (!keeps(error)) throw error;
    return { result: {}, rows: [], failure: error };
  }
}

/** Execute one native grid data request. */
export async function gridData(model, request, context) {
  const query = await executeGridQuery(model, request, context);
  if (query.accessDenied) {
    const recorded = ['list', 'subgrid'].includes(gridReadKind(model, request, context));
    const failure = recorded ? unlinkedRead(model.entity, context) : null;
    if (failure) throw failure;
    return { AccessDenied: true };
  }
  const { layout, rows, itemCount, page } = query;
  const effectiveSize = query.pageSize;
  const { identity, readProvider } = context;
  model = query.model;
  const result = { more_records: query.moreRecords };
  // All rows on this page share the view and its aliases. Never carry these lookups into another request.
  const rowContext = { ...context, choiceFields: new Map(), gridColumns: new Map() };
  const records = rows.map((row) => gridRecord(row, model, layout, rowContext));
  // A download writes record values only; item actions are not evaluated per record.
  const itemActions = request.download
    ? []
    : actionLinks(model.settings, {
        portal: context.portal,
        requestUrl: context.origin,
        website: context.portal.website?.id,
        lcid: context.secure?.choiceLabelLcid ?? 1033,
        workflows: model.kind === 'list' && drawsWorkflowLinks(context.portal) ? 'list' : null,
      });
  const disabled = await disabledItemActionLinks(itemActions, records, {
    kind: model.kind,
    entity: model.entity,
    idColumn: model.idColumn,
    readProvider,
    identity,
    context: { website: context.portal.website },
    report: (message) =>
      context.recordDiagnostic?.({ code: 'GRID_ACTION_FILTER_UNRESOLVED', severity: 'warning', message }),
  });
  return {
    MoreRecords: Boolean(result.more_records) || itemCount > page * effectiveSize,
    Records: records,
    ItemCount: itemCount,
    PageCount: itemCount > 0 ? Math.ceil(itemCount / effectiveSize) : 0,
    PageNumber: page,
    PageSize: effectiveSize,
    NextPagePagingCookie: null,
    ViewConfiguration: null,
    CompleteViewLayout: null,
    CreateActionMetadata: { Disabled: false, DisabledMessage: null },
    DisabledItemActionLinks: disabled,
  };
}

/**
 * Whether the visitor may not read the row whose form holds the subgrid. The data request and the downloads check it. The
 * check is the platform's own: a hosted subgrid data request sends only the related table's RetrieveMultiple (hosted F2
 * runs a/b subgrid, form-read-messages.mjs), so the check runs no read steps.
 */
async function hidesParent(model, secure, { readProvider, identity }) {
  if (model.kind !== 'subgrid' || !model.definition || !secure.parent) return false;
  return !(await readProvider.get(model.schema.entity, secure.parent, identity, { skipPluginRead: true }));
}

// A download cell: the formatted value, or the display value of strings, ids and choices columns.
const downloadText = (attribute) =>
  chooseLazily(
    () => !attribute,
    () => '',
    () =>
      chooseLazily(
        () => attribute.FormattedValue && !attribute.Type.endsWith('OptionSetValueCollection'),
        () => attribute.FormattedValue,
        () => attribute.DisplayValue ?? '',
      ),
  );

// Numeric download columns by the metadata AttributeType the grid's layout sends: whole number, decimal,
// floating point and currency.
const NUMERIC_ATTRIBUTE_TYPES = new Set(NUMERIC_TYPES.map((dataverseType) => attributeTypeNumber(dataverseType)));
const isNumericColumn = (column) => NUMERIC_ATTRIBUTE_TYPES.has(Number(column?.Metadata?.AttributeType));

// A numeric cell value: a finite number, or the decimal text of an exact numeric or numeric text; null when
// the value is not numeric.
function numericValue(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (isExactNumeric(value)) return decimalCell(value.value);
  return typeof value === 'string' ? decimalCell(value.trim()) : null;
}

const attributeOf = (record, column) => record.Attributes.find((attribute) => attribute.Name === column.LogicalName);
const numberOf = (cell) => Number(cell.decimal ?? cell);

/**
 * The Excel cell of a download column: a number for a numeric column, else the display text of the list. The request names
 * the columns and their types, so a cell comes from the attributes of the list only. The stored value replaces the number
 * of the list only when it is the same number with more digits.
 */
function excelCell(record, column, stored) {
  const attribute = attributeOf(record, column);
  if (!isNumericColumn(column)) return downloadText(attribute);
  if (!attribute) return null;
  const exact = stored?.[column.LogicalName];
  if (!NUMERIC_NET_TYPES.has(attribute.Type) && !isExactNumeric(exact)) return downloadText(attribute);
  const shown = numericValue(attribute.Value?.Value ?? attribute.Value);
  if (shown === null) return downloadText(attribute);
  const digits = numericValue(exact);
  return digits !== null && numberOf(digits) === numberOf(shown) ? digits : shown;
}

// The stored record of a download row, as the visitor reads it: it keeps an exact numeric's digits, which the view's float
// does not.
function storedRecordOf(context, model, record) {
  if (context.config?.mode === 'live' || typeof context.store?.get !== 'function') return null;
  return context.store.get(model.entity, record.Id, context.identity, { portalRequest: true }) ?? null;
}

/** A download's table: the header of column names, then one row per record; CSV cells are display text. */
function downloadTable(records, columns, { format, context, model }) {
  const header = columns.map((column) => stripMarkupTags(String(column.Name ?? column.LogicalName)));
  const rows = records.map((record) => {
    if (format !== 'excel') return columns.map((column) => downloadText(attributeOf(record, column)));
    const stored = columns.some(isNumericColumn) ? storedRecordOf(context, model, record) : null;
    return columns.map((column) => excelCell(record, column, stored));
  });
  return [header, ...rows];
}

// ---- Request handling.

const SERVICE = /^\/_services\/([a-z-]+(?:\.json)?)\/([0-9a-f-]{36}|[\w-]+)\/?$/i;
// The list services a hosted grid also calls, for its chart and its AI summary.
const GRID_INSIGHT_SERVICES = new Set(['entity-grid-chart-data.json', 'entity-grid-ai-summary-stream.json']);
const STATIC = new Map([
  ['/__sim-static/native/entity-grid-compat.js', new URL('./entity-grid-compat.js', import.meta.url)],
  ['/__sim-static/native/webforms-compat.js', new URL('./webforms-compat.js', import.meta.url)],
  ['/__sim-static/native/platform-app-compat.js', new URL('./platform-app-compat.js', import.meta.url)],
  ['/__sim-static/native/jquery-blockui-compat.js', new URL('./jquery-blockui-compat.js', import.meta.url)],
  ['/__sim-static/native/platform-chrome.css', new URL('./platform-chrome.css', import.meta.url)],
]);
const JAVASCRIPT = 'application/javascript; charset=utf-8';
const staticType = (path) => (path.endsWith('.css') ? 'text/css; charset=utf-8' : JAVASCRIPT);

// A transparent 1x1 GIF for the offline notification bar icons (platform CDN images).
const GIF_PIXEL = Buffer.from('R0lGODlhAQABAAAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64');
const PNG_PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);
/**
 * Native platform paths (lib/platform-manifest.mjs) served from local equivalents when
 * neither an exported web file nor a captured platform asset provides them. Keys are
 * lower case: the platform matches these paths case-insensitively.
 */
// Documents served without the page runtime (quick view frames) still bind their date controls: the
// equivalent installs the date-controls runtime when the page has none, then binds (idempotent per control).
const DATETIME_EQUIVALENT = {
  body: Buffer.from(
    `if(typeof window.__portalSimulation?.initializeDateControls!=='function'){${clientDateControlsRuntime()}}\n` +
      readFileSync(new URL('./crmentityformview-datetime-compat.js', import.meta.url), 'utf8'),
  ),
  type: JAVASCRIPT,
};
const NATIVE_EQUIVALENTS = new Map([
  ['/js/jquery.blockui.js', { file: new URL('./jquery-blockui-compat.js', import.meta.url), type: JAVASCRIPT }],
  ['/xrm-adx/js/webform.js', { file: new URL('./xrm-webform-compat.js', import.meta.url), type: JAVASCRIPT }],
  ['/xrm-adx/js/radcaptcha.js', { file: new URL('./radcaptcha-compat.js', import.meta.url), type: JAVASCRIPT }],
  [
    '/xrm-adx/js/crmentityformview.js',
    { file: new URL('./crmentityformview-compat.js', import.meta.url), type: JAVASCRIPT },
  ],
  [
    '/xrm-adx/js/fileuploadcontrol.js',
    { file: new URL('./fileuploadcontrol-compat.js', import.meta.url), type: JAVASCRIPT },
  ],
  // Map lists with credentials (platform.mjs mapListControl).
  ['/xrm-adx/js/entitylist-map.js', { file: new URL('./entitylist-map-compat.js', import.meta.url), type: JAVASCRIPT }],
  ['/xrm-adx/js/json2.min.js', { body: Buffer.from('/* Mirage: JSON is native. */'), type: JAVASCRIPT }],
  // Basic form geolocation (platform.mjs geolocationFields): the platform's script needs the Bing Maps control, which the
  // platform's Content Security Policy blocks, so it locates nothing (hosted-f2 summary-F2 LIST-02c).
  [
    '/xrm-adx/js/bingmap.js',
    {
      body: Buffer.from(
        '/* Mirage: basic form geolocation; the Bing Maps control is blocked, so nothing is located. */',
      ),
      type: JAVASCRIPT,
    },
  ],
  ['/xrm-adx/samples/images/loader.gif', { body: GIF_PIXEL, type: 'image/gif' }],
  [
    '/xrm-adx/js/jquery.stackranking.js',
    { file: new URL('./stackranking-compat.js', import.meta.url), type: JAVASCRIPT },
  ],
  ['/xrm-adx/js/crmentityformview-datetime.js', DATETIME_EQUIVALENT],
  ['/xrm-adx/js/bootstrapv5/crmentityformview-datetime.js', DATETIME_EQUIVALENT],
  // The platform's Bootstrap 5 stylesheet is the published Bootstrap 5.2.2 (licenses/bootstrap.txt).
  [
    '/css/bootstrapv5/bootstrap.min.css',
    { file: new URL('./bootstrap-5-2-2.css', import.meta.url), type: 'text/css; charset=utf-8' },
  ],
  // Calendar lists (list-views.mjs): one local client stands in for the platform calendar scripts.
  [
    '/areas/entitylist/js/entitylist-calendar.js',
    { file: new URL('./entitylist-calendar-compat.js', import.meta.url), type: JAVASCRIPT },
  ],
  [
    '/areas/entitylist/js/bootstrapv5/calendar.min.js',
    { body: Buffer.from('/* Mirage: the calendar renderer is part of entitylist-calendar.js. */'), type: JAVASCRIPT },
  ],
  [
    '/areas/entitylist/js/calendar.min.js',
    { body: Buffer.from('/* Mirage: the calendar renderer is part of entitylist-calendar.js. */'), type: JAVASCRIPT },
  ],
  [
    '/areas/entitylist/css/bootstrapv5/calendar.min.css',
    { file: new URL('./entitylist-calendar-compat.css', import.meta.url), type: 'text/css; charset=utf-8' },
  ],
  [
    '/areas/entitylist/css/calendar.min.css',
    { file: new URL('./entitylist-calendar-compat.css', import.meta.url), type: 'text/css; charset=utf-8' },
  ],
  [
    '/areas/entitylist/css/bootstrapv5/entitylist-calendar.css',
    { body: Buffer.alloc(0), type: 'text/css; charset=utf-8' },
  ],
  ['/areas/entitylist/css/entitylist-calendar.css', { body: Buffer.alloc(0), type: 'text/css; charset=utf-8' }],
  // The calendar templates the calendar client fetches by name (local equivalents).
  ...Object.entries(CALENDAR_TEMPLATES).flatMap(([name, source]) =>
    ['/areas/entitylist/tmpls/bootstrapv5/', '/areas/entitylist/tmpls/'].map((folder) => [
      folder + name + '.html',
      { body: Buffer.from(source), type: 'text/html; charset=utf-8' },
    ]),
  ),
  ['/resource/powerappsportal/img/web.png', { body: PNG_PIXEL, type: 'image/png' }],
  ['/resource/powerappsportal/img/close.png', { body: PNG_PIXEL, type: 'image/png' }],
  ['/resource/powerappsportal/img/lock.png', { body: PNG_PIXEL, type: 'image/png' }],
  // The attach-file control's warning icon (CDN image with an /xrm-adx/icons/ fallback).
  ['/resource/powerappsportal/icons/warning.png', { body: PNG_PIXEL, type: 'image/png' }],
  ['/xrm-adx/icons/warning.png', { body: PNG_PIXEL, type: 'image/png' }],
  ['/css/images/web.png', { body: PNG_PIXEL, type: 'image/png' }],
  ['/css/images/close.png', { body: PNG_PIXEL, type: 'image/png' }],
]);
// Platform strings that local scripts read (English ResourceManager defaults).
const RESOURCE_STRINGS = {
  Home_DefaultText: 'Home',
  Search_DefaultText: 'Search',
  Close_DefaultText: 'Close',
  Entity_Form_Label: 'Basic Form',
  Web_Form_Label: 'Advanced form',
  Entity_List_Label: 'List',
  Form_Label: 'form',
  Modal_Dialog: 'Dialog',
  Default_Grid_Empty_Message: 'There are no records to display.',
  Default_Error_Permission: "You don't have permission to perform this operation.",
  Lookup_SingleSelection_Text: 'Choose one record and click Select to continue',
  Pagination_Next_Page: 'Next page',
  Pagination_Previous_Page: 'Previous page',
  Length_ErrorText: 'You’ve reached the maximum characters allowed in this field.',
  Click_Stay_To_Save_Your_Changes:
    "Your changes haven't been saved. Would you like to stay on the page to save your changes?",
};
const RESOURCE_MANAGER = /^\/_portal\/([^/]+)\/Resources\/ResourceManager\/?$/i;

/**
 * /_webresource/{name}: a solution web resource (WebResources/{name} of the last imported Solution
 * that carries it, in any letter case), served as the platform does: text/plain for images and markup, scripts and styles
 * with their own types; private, revalidating for 30 days.
 */
async function serveSolutionWebResource(req, res, url, context) {
  const match = /^\/_webresource\/(\w[\w./-]*)$/.exec(url.pathname);
  if (!match || match[1].includes('..') || !['GET', 'HEAD'].includes(req.method)) return false;
  const file = solutionWebResourceFile(context.metadata, match[1]);
  const body = file && (await fs.readFile(file).catch(() => null));
  if (body) {
    const type = chooseLazily(
      () => /\.js$/i.test(match[1]),
      () => JAVASCRIPT,
      () =>
        chooseLazily(
          () => /\.css$/i.test(match[1]),
          () => 'text/css; charset=utf-8',
          () => 'text/plain; charset=utf-8',
        ),
    );
    const now = timeOf(context);
    // An HTML web resource is served as a page: text/html with the page cache headers; other types
    // keep the private 30-day caching.
    if (/\.html?$/i.test(match[1]))
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        ...PAGE_HEADERS,
        'x-frame-options': siteHeaders(context.portal ?? {})['x-frame-options'],
      });
    else
      res.writeHead(200, {
        'content-type': type,
        'cache-control': 'private',
        expires: new Date(now + 30 * 86400 * 1000).toUTCString(),
        'last-modified': new Date(now).toUTCString(),
        vary: 'Accept-Encoding',
        'x-frame-options': siteHeaders(context.portal ?? {})['x-frame-options'],
      });
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  }
  return false;
}

function verifiedManagedFrameworkResource(bundle, path, context) {
  if (!isManagedFrameworkBundle(bundle) || !context.nativeManagedRichText?.()) return false;
  const { config, live } = context;
  const profile = config?.shellProfile;
  const readiness = profile?.richTextReadiness;
  if (readiness?.nativeReady !== true || !readiness.origin || readiness.origin !== live?.origin) return false;
  const managedControls = config.managedControls ?? profile.managedControls;
  return Object.values(managedControls ?? {}).some(
    (control) => Array.isArray(control?.scripts) && control.scripts.includes(path),
  );
}

// Recorded 2027-01-01, two runs on a hosted standard Bootstrap 3 site and two on an enhanced Bootstrap 5 site: a fetch of
// this script that accepts text/html only is 406 without a body. Other scripts and other Accept values are not recorded.
const BLOCK_SCRIPT = '/js/jquery.blockui.js';

/** Serve a native platform path from its local equivalent unless the export or the asset cache owns it. */
/* NOSONAR: preserve asynchronous lifecycle and concurrent operation ordering */ async function serveNativeEquivalent(
  req,
  res,
  url,
  context,
  websiteId,
) {
  const key = (() => {
    try {
      return decodeURIComponent(url.pathname).toLowerCase();
    } catch {
      return url.pathname.toLowerCase();
    }
  })();
  const manager = RESOURCE_MANAGER.exec(url.pathname);
  const bundle = platformBundleFor(url.pathname) ?? localAspNetScript(url);
  const platformBootstrap = key === '/css/bootstrap.min.css';
  const equivalent =
    NATIVE_EQUIVALENTS.get(key) ??
    (manager && canonical(manager[1]) === websiteId
      ? {
          body: Buffer.from(`window.ResourceManager = ${JSON.stringify(RESOURCE_STRINGS, null, 1)};\n`),
          type: 'text/javascript; charset=utf-8',
        }
      : null) ??
    (bundle ? { bundle, type: bundle.kind === 'stylesheet' ? 'text/css; charset=utf-8' : JAVASCRIPT } : null) ??
    (platformBootstrap
      ? {
          body: Buffer.alloc(0),
          type: 'text/css; charset=utf-8',
          placeholder: {
            id: 'platform-bootstrap',
            reason:
              "The platform's default Bootstrap 3 stylesheet is not available without a shell capture; the site has no bootstrap.min.css content style.",
          },
        }
      : null);
  if (!equivalent || !['GET', 'HEAD'].includes(req.method)) return false;
  const exported = (context.portal?.webFiles ?? []).some(
    (file) => normalizePortalPath(file.url) === normalizePortalPath(url.pathname),
  );
  if (exported) return false;
  if (key === BLOCK_SCRIPT && req.method === 'GET' && req.headers.accept?.trim().toLowerCase() === 'text/html') {
    res.writeHead(406, { 'cache-control': 'no-store', 'content-length': 0 });
    res.end();
    return true;
  }
  const resourcePath = url.pathname + url.search;
  if (context.cache && (bundle?.capture !== false || verifiedManagedFrameworkResource(bundle, resourcePath, context))) {
    const cached = await context.cache.get(resourcePath, { origin: context.live?.origin }).catch(() => null);
    if (cached) {
      await reportCapturedBundleRequirements(bundle, cached, context, url.pathname);
      return false;
    }
  }
  const body = equivalent.bundle
    ? await bundleEquivalent(equivalent.bundle, context.compat, url.pathname)
    : (equivalent.body ?? (await fs.readFile(fileURLToPath(equivalent.file))));
  const placeholder =
    equivalent.placeholder ??
    (equivalent.bundle && (!equivalent.bundle.local.length || equivalent.bundle.partial) ? equivalent.bundle : null);
  if (placeholder) reportPlaceholder(context, placeholder, url.pathname);
  // Portal-origin platform resources carry the headers observed online; CDN bundles and images stay no-cache.
  // The platform's /xrm-adx/samples/ images are static files too.
  const kind = localAspNetScript(url)
    ? 'axd'
    : manager // NOSONAR: preserve lazy branch evaluation and coercion
      ? 'resource-manager'
      : /^\/(?:js|css\/bootstrapv5|xrm-adx\/(?:js|samples)|areas\/entitylist)\//.test(key) // NOSONAR: preserve lazy branch evaluation and coercion
        ? 'static'
        : null;
  // A local equivalent file dates its response by its own modification time, so a browser reuses
  // it within its heuristic freshness as it does the platform's and a conditional request is
  // answered 304.
  const modified =
    equivalent.file && !equivalent.bundle
      ? (await fs.stat(fileURLToPath(equivalent.file)).catch(() => null))?.mtimeMs
      : null;
  const headers = kind
    ? platformResourceHeaders(kind, {
        pathname: key,
        body,
        contentType: equivalent.type,
        frameOptions: siteHeaders(context.portal ?? {})['x-frame-options'],
        modified,
        now: timeOf(context),
      })
    : { 'content-type': equivalent.type, 'cache-control': 'no-cache' };
  // Script resources registered by a control carry their own type (the RadCaptcha resources are text/javascript).
  if (kind === 'axd' && localAspNetScript(url)?.contentType)
    headers['content-type'] = localAspNetScript(url).contentType;
  // Calendar assets: scripts and stylesheets cache for a week, templates are not cached.
  if (/^\/areas\/entitylist\/(?:css|js)\//.test(key)) headers['cache-control'] = 'public,max-age=604800';
  if (key.startsWith('/areas/entitylist/tmpls/'))
    Object.assign(headers, {
      'cache-control': 'no-cache, no-store, must-revalidate',
      expires: '-1',
      pragma: 'no-cache',
    });
  const unchanged = Boolean(kind && kind !== 'resource-manager' && notModified(req.headers, headers));
  res.writeHead(unchanged ? 304 : 200, {
    ...headers,
    'x-sim-resource-provider': placeholder?.partial
      ? 'local-platform-partial'
      : placeholder // NOSONAR: preserve lazy branch evaluation and coercion
        ? 'local-platform-placeholder'
        : 'local-platform-equivalent',
  });
  res.end(req.method === 'HEAD' || unchanged ? undefined : body);
  return true;
}

// Local equivalents of the platform bundles (lib/platform-manifest.mjs PLATFORM_BUNDLES):
// the named sources concatenated in order. Library files keep their own licence headers.
const BUNDLE_SOURCES = {
  jquery: createRequire(import.meta.url).resolve('jquery/dist/jquery.min.js'),
  underscore: createRequire(import.meta.url).resolve('underscore/underscore-umd-min.js'),
  moment: createRequire(import.meta.url).resolve('moment/min/moment.min.js'),
};
// default-<lcid>.moment bundle: the site language's moment locale (moment ships "en").
const MOMENT_LOCALE =
  "(function(){var m=window.moment;if(m&&typeof m.locale==='function'){m.locale((document.documentElement.getAttribute('lang')||'en').toLowerCase());}})();";
const bundleBodies = new Map();
async function bundleEquivalent(bundle, compat = {}, pathname = '') {
  const sources = bundleSourcesFor(bundle, pathname);
  const key = [bundle.id, ...sources].join() + JSON.stringify(compat);
  if (!bundleBodies.has(key))
    bundleBodies.set(
      key,
      (async () => {
        const parts = [];
        // Source map comments would point at files that are not served.
        for (const source of sources.filter((source) => adapterEnabled(source, compat)))
          parts.push(
            `/* Local equivalent part: ${source} */\n${(await bundleSource(source)).replace(/^\/\/# sourceMappingURL=.*$/gm, '')}`,
          );
        return Buffer.from(parts.join(bundle.kind === 'stylesheet' ? '\n' : '\n;\n'));
      })(),
    );
  return bundleBodies.get(key);
}
// A source is a library, a file of lib/, one "// @part <name>" section of a file
// ("file#name"), or "provided:<file>" for a resource whose surface another part provides.
async function bundleSource(source) {
  if (source === 'moment-locale') return MOMENT_LOCALE;
  if (source.startsWith('provided:')) return `/* Provided by ${source.slice('provided:'.length)}. */`;
  const [file, part] = source.split('#');
  const text = String(await fs.readFile(BUNDLE_SOURCES[file] ?? new URL(`./${file}`, import.meta.url)));
  if (!part) return text;
  const sections = text.split(/^\/\/ @part (\w+)$/m);
  const index = sections.indexOf(part, 1);
  if (index < 0 || index % 2 === 0) throw new Error(`${file} has no part ${part}`);
  return sections[index + 1];
}
// One diagnostic per runtime and platform resource without a local equivalent.
const reported = new WeakMap();
/** Known platform globals whose provider may have been replaced by captured bytes. */
export async function reportCapturedBundleRequirements(bundle, cached, context, pathname) {
  if (
    bundle?.id !== 'moment-locale' ||
    !/(?:jQuery|\$)\.timeago\.settings/.test(cached.body.toString('utf8')) ||
    typeof context.recordDiagnostic !== 'function'
  )
    return;
  const profile = context.config?.shellProfile ?? {};
  const paths = ['headScripts', 'beforeContentScripts', 'bodyScripts', 'afterFooterScripts']
    .flatMap((key) => profile[key] ?? [])
    .map((entry) => (typeof entry === 'string' ? entry : entry.src))
    .filter(Boolean);
  const provider = paths.find((path) => platformBundleFor(path)?.id === 'postpreform');
  // No capture means platformShell supplies the complete local equivalent.
  if (!provider) return;
  const bytes = await context.cache.get(provider, { origin: context.live?.origin }).catch(() => null);
  if (!bytes || /\btimeago\b/.test(bytes.body.toString('utf8'))) return;
  const seen = reported.get(context.recordDiagnostic) ?? new Set();
  reported.set(context.recordDiagnostic, seen);
  if (seen.has('global:jQuery.timeago')) return;
  seen.add('global:jQuery.timeago');
  context.recordDiagnostic({
    code: 'PLATFORM_BUNDLE_GLOBAL_UNPROVIDED',
    severity: 'warning',
    path: pathname,
    global: 'jQuery.timeago',
    provider,
    message:
      'The captured moment locale uses jQuery.timeago.settings, but the captured postpreform provider does not supply timeago. Recapture the complete platform bundle.',
  });
}
function reportPlaceholder(context, placeholder, pathname) {
  const record = context.recordDiagnostic;
  if (typeof record !== 'function') return;
  const seen = reported.get(record) ?? new Set();
  reported.set(record, seen);
  if (seen.has(placeholder.id)) return;
  seen.add(placeholder.id);
  record({
    code: placeholder.partial ? 'PLATFORM_BUNDLE_PARTIAL_FALLBACK' : 'PLATFORM_BUNDLE_PLACEHOLDER',
    severity: 'info',
    path: pathname,
    bundle: placeholder.id,
    message: placeholder.partial
      ? `${placeholder.reason} No captured copy exists; a limited structural fallback is served, and full platform visual coverage is unqualified.`
      : `${placeholder.reason} No captured copy exists, so an empty local placeholder is served at the platform path.`,
  });
}

// The page token, or the admin token when the context names one (an empty or missing admin token matches nothing).
const bodyTokenAccepted = (token, context) =>
  sameToken(token, context.expectedBodyCsrf ? context.expectedBodyCsrf(token) : context.csrf) ||
  sameToken(token, context.adminToken);

/** A note form body: JSON, urlencoded fields or multipart (a file part becomes {name, type, content}), and its files. */
/* NOSONAR: preserve asynchronous lifecycle and concurrent operation ordering */ async function readNoteBody(req) {
  const type = String(req.headers['content-type'] ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (!type || type === 'application/json') {
    const body = await readJson(req, 64 * 1024 * 1024);
    return { body, files: body.file?.name ? [body.file] : [], native: false };
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of requestChunks(req)) {
    size += chunk.length;
    if (size > 64 * 1024 * 1024) fail('Request body is too large', 413, 'RequestTooLarge');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  const body = {},
    files = [];
  if (type === 'application/x-www-form-urlencoded') {
    for (const [name, value] of new URLSearchParams(bytes.toString('utf8'))) body[name] = value;
  } else if (type === 'multipart/form-data') {
    let data;
    try {
      data = await new Response(bytes, { headers: { 'content-type': req.headers['content-type'] } }).formData();
    } catch {
      fail('Malformed multipart note form');
    }
    for (const [name, value] of data) {
      if (typeof value === 'string') body[name] = value;
      else if (value.size || value.name) {
        body[name] = {
          name: value.name,
          type: value.type,
          content: Buffer.from(await value.arrayBuffer()).toString('base64'),
        };
        if (name === 'file' && value.name) files.push(body[name]);
      }
    }
  } else fail('Unsupported note form content type', 415, 'UnsupportedMediaType');
  if (typeof body.isPrivate === 'string') body.isPrivate = /^true$/i.test(body.isPrivate);
  return { body, files, native: true };
}

/** The note subject's creation stamp, as the platform writes it: M/d/yyyy h:mm:ss AM UTC. */
function noteStamp(date) {
  return (
    date
      .toLocaleString('en-US', {
        timeZone: 'UTC',
        hour12: true,
        month: 'numeric',
        day: 'numeric',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        second: '2-digit',
      })
      .replace(',', '') + ' UTC'
  );
}

// An empty answer is never compressed, so it carries no Vary: Accept-Encoding (the native add-note 201).
function sendEmpty(res, status) {
  const { vary, ...headers } = PAGE_HEADERS;
  res.writeHead(status, { ...headers, 'x-frame-options': 'SAMEORIGIN', 'content-length': 0 });
  res.end();
}

async function readJson(req, limit = 4 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of requestChunks(req)) {
    size += chunk.length;
    if (size > limit) fail('Request body is too large', 413, 'RequestTooLarge');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('Request body must be a JSON object');
    return value;
  } catch (error) {
    if (error instanceof DataError) throw error;
    fail('Request body must be valid JSON');
  }
}

function sendJson(res, status, value, headers = {}, serialize = JSON.stringify) {
  const body = Buffer.from(serialize(value));
  // The services answer with the page no-cache policy and frame confinement.
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    ...PAGE_HEADERS,
    'x-frame-options': 'SAMEORIGIN',
    'content-length': body.length,
    ...headers,
  });
  res.end(body);
}
// A grid service's AccessDenied answer is cache-control: private, without the no-cache pragma/expires.
// The subgrid service answers its denial with the page no-cache policy instead (no-cache, no-store,
// must-revalidate, expires -1, pragma).
const sendSubgridAccessDenied = (res) => sendJson(res, 200, { AccessDenied: true });
/**
 * Whether the data of a classic list or subgrid fails for its view: a "not any" link in a filter, which the portal sends
 * without its link-type (recorded 2026-12-24, two runs, for a signed-in contact). Other link types, other visitors and
 * the dataset code component were not recorded.
 */
function refusesViewLink(model, view, secure, context) {
  const { identity, store } = context;
  if (!['list', 'subgrid'].includes(model.kind) || secure.pcf || !view?.fetchXml) return false;
  if (identity.admin || isAnonymous(identity) || store.portalAuthorization?.customAccessEnabled?.()) return false;
  const holds = (node, inFilter) =>
    (inFilter && node.name === 'link-entity' && node.attrs['link-type'] === 'not any') ||
    node.children.some((child) => holds(child, inFilter || child.name === 'filter'));
  return holds(parseFetchTree(view.fetchXml), false);
}

/** The answer of the web server in front of a hosted site when the portal fails on a view, and why, for the developer. */
function sendRefusedViewLink(res, { model, view, context, url }) {
  const message = `The view "${view.name}" has a link with link-type="not any" in a filter. The portal sends it without a link type, Dataverse refuses the query, and the list or subgrid answers 502. Use another condition in this view.`;
  context.recordDiagnostic?.({
    code: 'PORTAL_VIEW_LINK_REFUSED',
    severity: 'error',
    table: model.entity,
    view: view.name,
    path: url.pathname,
    message,
  });
  res[HTTP_ERROR] = { code: 'PORTAL_VIEW_LINK_REFUSED', message };
  res.writeHead(502, { ...PAGE_HEADERS, 'content-type': 'text/html' });
  res.end(
    webServerPage(
      '502 - Web server received an invalid response while acting as a gateway or proxy server.',
      'There is a problem with the page you are looking for, and it cannot be displayed. When the Web server (while acting as a gateway or proxy) contacted the upstream content server, it received an invalid response from the content server.',
    ),
  );
}

function sendAccessDenied(res) {
  const body = Buffer.from(JSON.stringify({ AccessDenied: true }));
  res.writeHead(200, {
    'cache-control': 'private',
    'content-type': 'application/json; charset=utf-8',
    vary: 'Accept-Encoding',
    'x-frame-options': 'SAMEORIGIN',
    'content-length': body.length,
  });
  res.end(body);
}
// The error a handler answered itself, read by the request's http root (server.mjs, D-R3-4).
const HTTP_ERROR = Symbol.for('paqvilo.mirage.httpError');
/** The text of the platform's 500 body for a failed grid query, null when the failure keeps Mirage's own answer. */
function gridQueryFailure(error, secure) {
  // What each kind of grid shows for too many joins is in permission-limit.mjs.
  const text = passesLinkLimit(error) ? limitText(secure.t, error) : null;
  if (text != null) return text;
  if (error?.code === METAFILTER_REFUSED || isUnlinkedScope(error)) return error.message;
  // A dataset grid's query failure (a Quick Find view, a value the column cannot take) answers the platform's 500 body;
  // Mirage's own request refusals keep their answers.
  if (!secure.pcf || ['Invalid_Request', 'MissingPortalRequestVerificationToken'].includes(error?.code)) return null;
  return String(error?.message ?? 'Internal server error');
}
/** Answers a failed grid query with the platform's 500 body; false when Mirage's own answer stays. */
function sendGridFailure(res, error, { secure, context, url }) {
  const message = gridQueryFailure(error, secure);
  if (message == null) return false;
  const finding = unreportedFinding(error);
  if (finding) context.recordDiagnostic?.({ ...finding, path: url.pathname });
  sendJson(res, 500, { InternalServerError: 500, Message: message });
  return true;
}
function sendError(res, error) {
  const status = error.status ?? error.statusCode ?? 500;
  const message = error.message || 'Error completing request.';
  res[HTTP_ERROR] = { code: error.code ?? 'Error', message };
  // Native grid services return the reason phrase; JSON bodies carry
  // {Message, InnerError} so the native client can display the cause.
  sendJson(res, status, { Message: message, InnerError: { Message: message, Code: error.code ?? 'Error' } });
}

/** The services that recorded requests found behind requireScriptRequest. */
const SCRIPT_SERVICES = new Set(['entity-grid-delete', 'action-deactivate', 'action-activate']);
const NOT_A_SCRIPT_REQUEST = 'PortalScriptRequestRequired';

/**
 * Delete, Deactivate and Activate ask for the exact X-Requested-With of a script and for the anti-forgery token before
 * everything else: without one of them the site answers its error page and does nothing, whatever the rights are
 * (recorded 2026-12-24, two runs). For a signed-in contact a token that the site did not issue is answered in the same
 * way (recorded 2026-12-24, two runs). Not recorded, and left to the 403 of verifyToken: such a token of a visitor who is
 * not signed in, and a token that the site issued to another browser or sign-in.
 */
function requireScriptRequest(req, { identity, tokenRefusal }) {
  if (req.headers['x-requested-with'] !== 'XMLHttpRequest')
    fail('The service needs the header X-Requested-With: XMLHttpRequest.', 500, NOT_A_SCRIPT_REQUEST);
  if (!req.headers.__requestverificationtoken)
    fail('The service needs the header __RequestVerificationToken.', 500, NOT_A_SCRIPT_REQUEST);
  if ((identity?.contactId || identity?.id) && tokenRefusal?.() === 'undecryptable')
    fail('The anti-forgery token is invalid.', 500, NOT_A_SCRIPT_REQUEST);
}

/**
 * A Delete, Deactivate or Activate that no table permission allows (recorded 2026-12-24, two runs). A signed-in contact
 * gets 403 with the portal's text. For a visitor who is not signed in the site turns the 403 into its sign-in answer: 200
 * with the same text, and the 403 in X-Responded-JSON.
 */
function sendPortalRefusal(res, url, { portal, identity, origin }, error) {
  res[HTTP_ERROR] = { code: error.code, message: error.message };
  const refusal = { Message: error.portalRefusal };
  if (identity?.contactId || identity?.id) return sendJson(res, error.status, refusal, {}, platformJson);
  const text = platformJson(refusal);
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'private',
    'x-responded-json': respondedJson(error.status, signInAddress(portal, url, { origin })),
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function verifyToken(req, csrf) {
  if (!sameToken(req.headers.__requestverificationtoken, csrf))
    fail('The anti-forgery token is missing or invalid.', 403, 'MissingPortalRequestVerificationToken');
}

function modelFor(secure, context) {
  const base = {
    portal: context.portal,
    schemas: context.schemas,
    metadata: context.metadata,
    store: context.store,
  };
  if (secure.t === 'list') {
    const list = context.portal.lists.find((candidate) => canonical(candidate.id) === canonical(secure.list));
    if (!list) fail('List is not exported', 404, 'ListNotFound');
    return listModel({ ...base, list, schemas: context.schemas });
  }
  if (secure.t === 'subgrid')
    return subgridModel({ ...base, kind: secure.kind, formId: secure.form, stepId: secure.step, gridId: secure.grid });
  if (secure.t === 'associate')
    return associateModel({
      ...base,
      kind: secure.kind,
      formId: secure.form,
      stepId: secure.step,
      gridId: secure.grid,
    });
  if (secure.t === 'lookup') {
    const model = lookupModel({
      ...base,
      kind: secure.kind,
      formId: secure.form,
      stepId: secure.step,
      field: secure.field,
    });
    const view = model.views.find((candidate) => canonical(candidate.id) === canonical(secure.view)) ?? model.views[0];
    return {
      ...model,
      entity: canonical(view.entity),
      idColumn: mappingFor(context.store, view.entity).idColumn,
      primaryName: primaryNameColumn(context.store, context.metadata, view.entity),
      views: [view],
      // From the exported form and the signed configuration, never from the request.
      ...lookupPage(secure, model),
    };
  }
  fail('Invalid_Request', 403, 'Invalid_Request');
}

/**
 * The page of a lookup dialog as far as one was recorded: a basic form that inserts, and apart from it a basic form that
 * edits and a step of an advanced form that inserts. None of them in a create dialog.
 */
function lookupPage(secure, { schema, definition }) {
  const mode = secure.dialog === true ? null : Number(schema.mode ?? definition.mode ?? 100000000);
  const basic = secure.kind === 'entityform';
  return {
    insertPage: basic && mode === 100000000,
    editOrStepPage: mode === (basic ? 100000001 : 100000000),
  };
}

const workflowUnsupported = () =>
  fail('This portal list workflow does not have a supported local execution.', 501, 'WorkflowUnsupported');

function workflowReference(body) {
  const workflowId = canonical(body.workflow?.Id);
  const recordId = canonical(body.entity?.Id);
  const entity = canonical(body.entity?.LogicalName);
  if (canonical(body.workflow?.LogicalName) !== 'workflow' || !GUID.test(workflowId) || !GUID.test(recordId))
    fail('Invalid workflow or selected record.', 400, 'InvalidRequest');
  return { workflowId, recordId, entity };
}

function signedListWorkflow(body, context, websiteId) {
  const secure = unprotectConfiguration(body.base64SecureConfiguration);
  if (canonical(secure.w) !== websiteId || canonical(context.portal.website?.id) !== websiteId)
    fail('Invalid_Request', 403, 'Invalid_Request');
  if (secure.t !== 'list') workflowUnsupported();
  const reference = workflowReference(body);
  const model = modelFor(secure, context);
  if (
    model.entity !== reference.entity ||
    !secure.view ||
    !model.views.some((view) => canonical(view.id) === canonical(secure.view))
  )
    fail('Invalid_Request', 403, 'Invalid_Request');
  if (model.approximated) workflowUnsupported();
  const actions = gridItemActions(model.settings).filter(
    (action) => ACTION_TYPES[action?.Type] === 7 && actionWorkflowId(action) === reference.workflowId,
  );
  return { ...reference, secure, model, actions, filter: body.filter };
}

/** The actions of a list whose link runs the workflow. */
const linkedWorkflowActions = (model, workflowId) =>
  gridItemActions(model.settings).filter(
    (action) => ACTION_TYPES[action?.Type] === 7 && canonical(action.WorkflowId) === workflowId,
  );

/**
 * The lists whose workflow link sends this request, once for each action and view. The link sends the workflow and the row
 * and nothing that names its list (recorded 2026-12-24, two runs), so the lists of the site are asked.
 */
function offeredListWorkflows(body, context, websiteId) {
  const { portal } = context;
  if (canonical(portal.website?.id) !== websiteId || !drawsWorkflowLinks(portal)) workflowUnsupported();
  const reference = workflowReference(body);
  const offers = [];
  let failure;
  for (const list of portal.lists ?? []) {
    if (canonical(list.entityName) !== reference.entity) continue;
    const named = { t: 'list', w: websiteId, list: list.id };
    let model;
    try {
      model = modelFor(named, context);
    } catch (error) {
      failure ??= error; // A list that cannot be drawn offers no link; its error is the answer when nothing else does.
      continue;
    }
    if (model.approximated) continue;
    const views = model.views.map((view) => ({ ...named, view: view.id }));
    for (const action of linkedWorkflowActions(model, reference.workflowId))
      offers.push(...views.map((secure) => ({ ...reference, secure, model, actions: [action], link: true })));
  }
  offers.push(...offeredSubgridWorkflows(reference, context, websiteId), ...offeredFormWorkflows(reference, context));
  if (!offers.length && failure) throw failure;
  if (!offers.length) workflowUnsupported();
  return offers;
}

/** The subgrids whose workflow link sends the request, which is the request of a list (recorded 2026-12-24, two runs). */
function offeredSubgridWorkflows(reference, context, websiteId) {
  const offers = [];
  for (const [form, cell] of subgridCells(context, reference.entity)) {
    const named = { t: 'subgrid', w: websiteId, kind: 'entityform', form: form.id, step: null, grid: cell.id };
    let model;
    try {
      model = modelFor(named, context);
    } catch {
      continue; // A subgrid that cannot be drawn offers no link either.
    }
    if (!subgridDrawsWorkflowLinks(context.portal, 'entityform', model)) continue;
    const actions = linkedWorkflowActions(model, reference.workflowId).filter((action) =>
      drawsWorkflowAction(action, 'subgrid'),
    );
    if (!actions.length) continue;
    offers.push(...model.views.map(({ id }) => ({ ...reference, secure: { ...named, view: id }, model, actions })));
  }
  return offers;
}

/**
 * The basic forms whose workflow button sends the request, which is the request of a list (recorded 2026-12-24, two runs).
 * The request names no form, so the visitor needs Read and Write on the row, as the button does. `form` is the action of the
 * form.
 */
const offeredFormWorkflows = (reference, { portal }) =>
  (portal.forms ?? [])
    .filter((form) => canonical(form.entityName) === reference.entity && Number(form.mode) === 100000001)
    .flatMap((form) => {
      const settings = formSettings(form);
      const draws = (action) =>
        nativeFormWorkflowId(action) === reference.workflowId && formDrawsWorkflowButton(portal, action, settings);
      return Array.isArray(settings.Actions) ? settings.Actions.filter(draws) : [];
    })
    .map((form) => ({ ...reference, form }));

/** The settings of a form; damaged ones draw no button and must not refuse the request of another form. */
const formSettings = (form) => {
  try {
    return JSON.parse(portalField(form.metadata ?? {}, 'settings') || '{}') ?? {};
  } catch {
    return {};
  }
};

/**
 * Whether a basic edit form draws the recorded button for a workflow action, which posts to the service (recorded
 * 2026-12-24 with Bootstrap 5, two runs; under a criterion without a question). Every other action keeps the button of
 * Mirage, which asks first and posts to the form.
 */
export const formDrawsWorkflowButton = (portal, action, settings) =>
  drawsWorkflowLinks(portal) &&
  recordedQuestion(action, settings) &&
  !(action.FilterCriteria && (Number(action.ShowModal) === 1 || action.Confirmation));

/** The subgrids of the basic forms that show the table, each with its form. */
const subgridCells = ({ portal, schemas }, entity) =>
  (portal.forms ?? []).flatMap((form) =>
    formCells(schemas?.[form.id] ?? schemas?.[form.name])
      .filter((cell) => cell.type === 'subgrid' && canonical(cell.entity) === entity)
      .map((cell) => [form, cell]),
  );

/** The list actions that a request may run. One of them must allow the visitor and the row (authorizeListWorkflow). */
function listWorkflowRequests(body, context, websiteId) {
  if (context.config?.mode === 'live' || !context.runListWorkflow) workflowUnsupported();
  const requests = body?.base64SecureConfiguration
    ? [signedListWorkflow(body, context, websiteId)]
    : offeredListWorkflows(body ?? {}, context, websiteId);
  if (context.store.recordPipeline?.virtualProviders?.status(requests[0].entity)?.virtual) workflowUnsupported();
  return requests;
}

function assertLocalWorkflowWriteScope(store, entity, identity) {
  const providers = store.recordPipeline?.virtualProviders;
  if (!providers) return;
  store.addPortalPermissionSources(identity, [[entity, 'update']], (parent) => {
    if (providers.status(parent).virtual) workflowUnsupported();
  });
}

const TABLE_RIGHTS = ['read', 'create', 'update', 'delete', 'append', 'appendTo'];

/** Whether a signed-in contact holds the right in Global scope, the only scope in which a workflow link is recorded. */
const holdsGlobally = (store, entity, operation, identity) =>
  Boolean(identity?.contactId ?? identity?.id) &&
  store.rules(entity, operation, identity).some((rule) => (rule.scope ?? 'global') === 'global');

/**
 * What the server asks of the visitor of a link, recorded 2026-12-24, two runs each, for a signed-in contact with Global
 * permissions. `write`: Read alone runs an action without a criterion. `criterion`: with all six rights the criterion
 * only decides what is shown, and the server does not check it. Everything else is not recorded and keeps both checks.
 */
function workflowLinkChecks({ link, actions, entity }, { store, identity }) {
  const criterion = Boolean(actions[0].FilterCriteria);
  const holds = (operation) => link && holdsGlobally(store, entity, operation, identity);
  return { write: criterion || !holds('read'), criterion: !TABLE_RIGHTS.every(holds) };
}

function assertWorkflowWrite(store, entity, stored, identity) {
  assertLocalWorkflowWriteScope(store, entity, identity);
  if (!store.allowed(entity, 'update', stored, identity))
    fail('This action requires read and write access to the selected record.', 403, 'AccessDenied');
}

/**
 * The visitor may run the first request that allows the row. A request that fails, as with a view whose query fails, does
 * not stop the others; without one that runs, the first failure is the answer, else the first refusal.
 */
async function authorizeListWorkflows(requests, context) {
  let refusal, failure;
  for (const request of requests) {
    try {
      return await authorizeListWorkflow(request, context);
    } catch (error) {
      if (error?.status === 403) refusal ??= error;
      else failure ??= error;
    }
  }
  throw failure ?? refusal;
}

/** The scope of the query that finds the row: in a subgrid the parent of the row, which the visitor must be able to read. */
async function workflowScope({ secure, model }, row, { identity, readProvider }) {
  if (model.kind !== 'subgrid') return secure;
  const lookup = row[model.relationship.to];
  const parent = canonical(lookup?.id ?? lookup);
  if (!parent || !(await readProvider.get(model.schema.entity, parent, identity)))
    fail('The selected record is outside this subgrid.', 403, 'AccessDenied');
  return { ...secure, parent };
}

/**
 * The server does not check the criterion of a form's workflow button (recorded 2026-12-24, two runs) for a signed-in
 * contact with Read and Write in Global scope. For every other visitor it is not recorded, and Mirage checks it.
 */
async function assertFormWorkflowCriterion(action, { entity, recordId }, context) {
  const { store, identity, readProvider, portal } = context;
  if (!action.FilterCriteria) return;
  if (['read', 'update'].every((operation) => holdsGlobally(store, entity, operation, identity))) return;
  const { idColumn } = store.resolveMapping(entity);
  const scope = { entity, idColumn, recordId, readProvider, identity, context: { website: portal.website } };
  if (await nativeFormActionApplies(action, scope)) return;
  context.unmetCriteria?.push(action.FilterCriteria);
  fail('This action is not available for the selected record.', 403, 'AccessDenied');
}

async function authorizeListWorkflow(input, context) {
  const { model, actions, entity, recordId, filter, form } = input;
  const { store, identity, readProvider } = context;
  if (!form && !actions.length) fail('This action is not available on the list.', 403, 'AccessDenied');
  const row = await readProvider.get(entity, recordId, identity);
  const stored = row && store.get(entity, recordId, { admin: true });
  if (!stored) fail('This action requires read and write access to the selected record.', 403, 'AccessDenied');
  if (form) {
    assertWorkflowWrite(store, entity, stored, identity);
    return assertFormWorkflowCriterion(form, input, context);
  }
  const checks = workflowLinkChecks(input, context);
  if (checks.write) assertWorkflowWrite(store, entity, stored, identity);
  const view = await executeGridQuery(
    model,
    { pageSize: 1, filter },
    { ...context, secure: await workflowScope(input, stored, context), workflowRecordId: recordId },
  );
  if (!view.rows.some((record) => canonical(record[model.idColumn]) === recordId))
    fail('The selected record is outside this list view.', 403, 'AccessDenied');
  for (const action of actions) {
    if (action.ViewId && canonical(action.ViewId) !== canonical(view.view.id)) continue;
    const scope = {
      entity,
      idColumn: model.idColumn,
      recordId,
      readProvider,
      identity,
      context: { website: context.portal.website },
    };
    if (!checks.criterion || (await subgridActionApplies(action, scope))) return;
  }
  context.unmetCriteria?.push(...actions.map((action) => action.FilterCriteria).filter(Boolean));
  fail('This action is not available for the selected record.', 403, 'AccessDenied');
}

/** The site's observed execute-workflow access: "list-action" (the default) or "any-on-demand" (hosted). */
const executeWorkflowAccess = (context) =>
  (context.config?.observed ?? context.portal?.observed)?.executeWorkflowAccess ?? 'list-action';

function reportExecuteWorkflowAccess(context, pathname) {
  const record = context.recordDiagnostic;
  if (typeof record !== 'function') return;
  const seen = reported.get(record) ?? new Set();
  reported.set(record, seen);
  if (seen.has('execute-workflow-access')) return;
  seen.add('execute-workflow-access');
  record({
    code: 'EXECUTE_WORKFLOW_HOSTED_ACCESS',
    severity: 'warning',
    path: pathname,
    message:
      "A hosted site runs any on-demand workflow posted to /_services/execute-workflow with an anti-forgery token, as its application user, without a list workflow action, a signed list configuration or a table permission check (paqvilo-developer hosted-f2 summary-F2 OPS-01f). Mirage runs only a list's own workflow action, on a record the visitor can read and write, or read under a Global permission from the link of a list; set observed.executeWorkflowAccess to any-on-demand to reproduce the hosted behaviour.",
  });
}

/**
 * Names the workflow that Mirage refused, and the criterion of the list action that the row does not meet: a hosted site
 * uses the criterion only to show the action and answers no such 403. Once per workflow and reason.
 */
function reportRefusedWorkflow(context, { path, body, reason, criteria }) {
  const record = context.recordDiagnostic;
  if (typeof record !== 'function') return;
  const workflowId = canonical(body?.workflow?.Id);
  const seen = reported.get(record) ?? new Set();
  reported.set(record, seen);
  const cause = `execute-workflow-access:${workflowId}:${reason}`;
  if (seen.has(cause)) return;
  seen.add(cause);
  const row = context.store.tableRows('workflow').find((candidate) => canonical(candidate.workflowid) === workflowId);
  const workflow = row?.name ?? workflowId;
  const table = canonical(body?.entity?.LogicalName);
  const [criterion] = criteria;
  const unmet = criterion ? ` The row does not meet the FilterCriteria of the list action: ${criterion}` : '';
  record({
    code: 'EXECUTE_WORKFLOW_HOSTED_ACCESS',
    severity: 'warning',
    path,
    table,
    workflow,
    ...(criterion ? { criterion } : {}),
    message: `Mirage refused the workflow "${workflow}" on a row of ${table}. ${reason}${unmet} A hosted site does not check this: it runs any on-demand workflow that a visitor posts with an anti-forgery token. Do not use the criterion or the permissions of the list to protect the workflow. Set observed.executeWorkflowAccess to any-on-demand to run it here too.`,
  });
}

/** Runs the list's own workflow action; the finding about the hosted access names a refused workflow. */
async function runListedWorkflow(body, context, { websiteId, path }) {
  const criteria = [];
  try {
    await runPortalListWorkflow(body, { ...context, unmetCriteria: criteria }, websiteId);
  } catch (error) {
    if (error?.status === 403) reportRefusedWorkflow(context, { path, body, reason: error.message, criteria });
    else reportExecuteWorkflowAccess(context, path);
    throw error;
  }
  reportExecuteWorkflowAccess(context, path);
}

/**
 * The hosted execute-workflow service (observed.executeWorkflowAccess any-on-demand): ExecuteWorkflow of the posted
 * workflow on the posted record as the site's application user, with no list or secure configuration (captured,
 * paqvilo-developer hosted-f2 summary-F2 OPS-01f, background and real-time workflows).
 */
async function runHostedWorkflow(body, context) {
  const workflowId = canonical(body?.workflow?.Id);
  const recordId = canonical(body?.entity?.Id);
  if (canonical(body?.workflow?.LogicalName) !== 'workflow' || !GUID.test(workflowId) || !GUID.test(recordId))
    fail('Invalid workflow or selected record.', 400, 'InvalidRequest');
  if (context.config?.mode === 'live' || !context.runRecordMessage) workflowUnsupported();
  const answer = await context.runRecordMessage({
    method: 'POST',
    url: `workflows(${workflowId})/Microsoft.Dynamics.CRM.ExecuteWorkflow`,
    payload: { EntityId: recordId },
    // The site's application user runs it: no portal table permission applies.
    identity: { ...context.identity, admin: true },
  });
  if (answer.status < 400) return;
  const message = String(answer.body?.error?.message ?? 'Error completing request.');
  const missing = /^(\w+) With Id = (\S+) Does Not Exist$/.exec(message);
  if (missing) fail(`Entity '${missing[1]}' With Id = ${missing[2]} Does Not Exist`, 500, 'WorkflowRecordNotFound');
  fail(message, answer.status, answer.body?.error?.code ?? 'WorkflowFailed');
}

// The platform's JSON writer escapes apostrophes.
const platformJson = (value) => JSON.stringify(value).replaceAll("'", String.raw`\u0027`);

/** The platform's answer to a workflow whose table holds no such record: 500 with the Dataverse message (captured). */
function sendWorkflowRecordNotFound(res, message) {
  const body = Buffer.from(platformJson({ InternalServerError: 500, Message: message }));
  res.writeHead(500, {
    'content-type': 'application/json; charset=utf-8',
    ...PAGE_HEADERS,
    'content-length': body.length,
  });
  res.end(body);
}

async function runPortalListWorkflow(body, context, websiteId) {
  const [{ workflowId, entity, recordId }] = listWorkflowRequests(body, context, websiteId);
  const verify = () => {
    try {
      context.verifyListWorkflowSource?.();
    } catch (error) {
      // Preserve the portal conflict through the workflow runner's Dataverse error handling.
      fail(error.message, error.status, error.code);
    }
  };
  await context.runListWorkflow({
    workflowId,
    entity,
    recordId,
    verify,
    authorize: async () => {
      verify();
      const current = { ...context, ...context.workflowRequestContext() };
      await authorizeListWorkflows(listWorkflowRequests(body, current, websiteId), current);
      return current.identity;
    },
  });
}

// The table-specific record action services of the legacy portal (PortalAreaRegistration routes to EntityActionController),
// by their route: each checks Write on the record (and Create on the new record's table) as the legacy service does.
const RECORD_ACTION_ROUTES = Object.freeze({
  'action-close-case': 'close-case',
  'action-qualify-lead': 'qualify-lead',
  'action-activate-quote': 'activate-quote',
  'reopen-opportunity': 'reopen-opportunity',
  'action-resolve-case': 'resolve-case',
  'action-reopen-case': 'reopen-case',
  'action-cancel-case': 'cancel-case',
  'action-set-opportunity-on-hold': 'hold-opportunity',
  'action-win-opportunity': 'win-opportunity',
  'action-lose-opportunity': 'lose-opportunity',
  'action-convert-quote': 'convert-quote',
  'action-convert-order': 'convert-order',
  'action-calculate-opportunity': 'calculate-opportunity',
  'action-generate-quote': 'generate-quote',
});
const APPROPRIATE_PERMISSIONS = "You don't have the appropriate permissions.";
const DELETE_PERMISSION = 'Permission Denied. You do not have the appropriate Table Permissions to delete this record.';

/** Runs the write of one of the services; sendPortalRefusal answers a missing table permission. */
async function withPortalRefusal(portalRefusal, write) {
  try {
    await write();
  } catch (error) {
    throw error?.code === 'PermissionDenied' ? Object.assign(error, { portalRefusal }) : error;
  }
}

async function runRecordActionService(key, body, context) {
  const spec = NATIVE_STATE_ACTIONS[key];
  if (context.config?.mode === 'live')
    fail('Local record actions are unavailable with live data.', 501, 'RecordActionUnsupported');
  const reference = body.entityReference ?? body;
  const entity = canonical(reference.LogicalName ?? reference.logicalName);
  const id = canonical(reference.Id ?? reference.id);
  if (!safeName(entity) || !GUID.test(id) || entity !== spec.table) fail('Invalid_Request', 400, 'Invalid_Request');
  const { store, identity } = context;
  const row = store.get(entity, id, { admin: true });
  if (!row) fail(`${entity} With Id = ${id} Does Not Exist`, 404, 'NotFound');
  if (!store.allowed(entity, 'update', row, identity)) fail(APPROPRIATE_PERMISSIONS, 403, 'Forbidden');
  // The record must be in the state the action accepts (the link's state condition), before any write.
  assertActionSource(key, row);
  const resolution = { subject: body.resolutionSubject, description: body.resolutionDescription };
  const mapping = mappingFor(store, entity);
  const writes = { transaction: (work) => portalWrite(context, work) };
  if (spec.messages)
    return runFormMessageAction({
      action: key,
      spec,
      configured: { Type: spec.type },
      schema: { entity },
      mapping,
      recordId: id,
      current: row,
      store,
      identity,
      readProvider: context.readProvider,
      available: true,
      website: context.portal.website,
      runFormMessage: context.runRecordMessage,
      writeProvider: writes,
      hostChange: context.change,
      now: new Date(timeOf(context)),
    });
  const stateValues = nativeActionStateValues(entity, key, { metadata: context.metadata, store, row });
  if (!stateValues)
    fail('Record actions require unambiguous state and status metadata', 501, 'FormActionStateUnresolved');
  const closeActivity = nativeCloseActivity(key, { configured: {}, resolution, now: new Date(timeOf(context)) });
  await context.change(() =>
    portalWrite(context, async (operations) => {
      assertActionSource(key, store.get(entity, id, { admin: true }));
      const service = { ...identity, admin: true };
      if (closeActivity)
        await operations.create(
          closeActivity.table,
          closeActivityValues(store, closeActivity, entity, mapping, id),
          service,
        );
      if (spec.cancelActivities)
        for (const activity of openRegardingActivities(store, entity, id, context.metadata))
          await operations.update(activity.table, activity.id, activity.values, service);
      await operations.update(entity, id, stateValues, service);
    }),
  );
}

// A local portal write through the one portal write path (portal-record-writes.mjs) in its own store transaction.
const portalWrite = (context, fn) =>
  context.store.transact(() => fn(portalRecordWrites(context.store)), { incremental: true });
/**
 * A dataset record save: the portal update path with the Web API's value coercion against the column metadata
 * (MaxLength, precision, types) and the organization's own authorization of the write (no internal bypass).
 */
async function pcfRecordUpdate(context, entity, id, values) {
  if (context.config?.mode === 'live') return writeOperation(context, 'update', entity, id, values);
  const { store, identity } = context;
  const writeOptions = {
    coerce: true,
    portalRequest: true,
    metadata: (logical) => entityFields(context.metadata, logical),
    dataverseWebApi: false,
  };
  const caller = {
    identity,
    portal: true,
    caller: null,
    method: 'POST',
    headers: {},
    ...store.portalAuthorization?.principal(identity),
  };
  return store.transact(
    () =>
      store.recordPipeline
        ? store.recordPipeline.updateInternal(caller, entity, id, { ...values }, { writeOptions })
        : store.updateRecordAsync(entity, id, values, identity, writeOptions),
    { incremental: true },
  );
}

async function writeOperation(context, operation, entity, id, values) {
  if (context.config?.mode !== 'live') {
    return portalWrite(context, (writes) =>
      operation === 'delete'
        ? writes.remove(entity, id, context.identity)
        : writes.update(entity, id, values, context.identity),
    );
  }
  const mapping = context.liveMapping(entity);
  const response = await context.live.request(
    `/_api/${mapping.entitySet}(${encodeURIComponent(id)})`,
    operation === 'delete'
      ? { method: 'DELETE' }
      : { method: 'PATCH', body: Buffer.from(JSON.stringify(values)), contentType: 'application/json' },
  );
  if (response.status >= 400)
    fail(`Live ${operation} returned HTTP ${response.status}.`, response.status, 'LIVE_BRIDGE');
}

async function liveAssociation(context, associate, entity, id, navigation, targetEntity, targetId) {
  const mapping = context.liveMapping(entity),
    target = context.liveMapping(targetEntity);
  const base = `/_api/${mapping.entitySet}(${encodeURIComponent(id)})/${navigation}/$ref`;
  const response = associate
    ? await context.live.request(base, {
        method: 'POST',
        body: Buffer.from(JSON.stringify({ '@odata.id': `${context.origin}/_api/${target.entitySet}(${targetId})` })),
        contentType: 'application/json',
      })
    : await context.live.request(
        `/_api/${mapping.entitySet}(${encodeURIComponent(id)})/${navigation}(${encodeURIComponent(targetId)})/$ref`,
        { method: 'DELETE' },
      );
  if (response.status >= 400)
    fail(`Live association returned HTTP ${response.status}.`, response.status, 'LIVE_BRIDGE');
}

// The associate dialog's and the subgrid's Disassociate request for all its rows. A local request is one store
// transaction: a row that is refused leaves none of the others changed (the hosted service was not recorded). The live
// bridge sends one request per row, in order, and stops at the first refusal; the rows before it stay changed there.
async function changeRelatedRecords(context, { associate, target, mapping, navigation: [name, relation], ids }) {
  const lookup = () =>
    Object.entries(mappingFor(context.store, relation.entity).relationships ?? {}).find(
      ([, rel]) => rel.many === false && rel.from === relation.to && rel.entity === canonical(target.LogicalName),
    )?.[0] ?? relation.to;
  const values = relation.intersect
    ? null
    : { [`${lookup()}@odata.bind`]: associate ? `/${mapping.entitySet}(${target.Id})` : null };
  if (context.config?.mode === 'live') {
    for (const id of ids)
      if (relation.intersect)
        await liveAssociation(context, associate, target.LogicalName, target.Id, name, relation.entity, id);
      else await writeOperation(context, 'update', relation.entity, id, values);
    return;
  }
  const { store, identity } = context;
  await portalWrite(context, async (writes) => {
    for (const id of ids)
      if (relation.intersect)
        await store.changeAssociationRecordAsync(target.LogicalName, target.Id, name, id, identity, associate);
      else await writes.update(relation.entity, id, values, identity);
  });
}

function defaultStatus(metadata, entity, state) {
  const statusField = entityFields(metadata, entity).statuscode;
  return (
    (statusField?.statuses ?? statusField?.options ?? []).find((option) => Number(option.state) === state)?.value ??
    (state === 0 ? 1 : 2)
  );
}

// Undefined means an ordinary annotation. A private note is visible only to its marked author.
function privateNoteVisibility(row, contact) {
  const subject = String(row.subject ?? '');
  if (!subject.includes('*PRIVATE*')) return undefined;
  return Boolean(contact) && subject.toLowerCase().includes(`[contact:${contact}]`);
}

// Evaluate the stored marker only for rows already admitted by the portal read. Pass on just the visibility decision.
function annotationNoteVisibility(context, row, stored, contact, id) {
  if (context.config?.mode === 'live') return privateNoteVisibility(row, contact);
  if (stored) return privateNoteVisibility(stored, contact);
  if (context.store?.portalAuthorization?.canReadRawColumn?.(context.identity, 'annotation', 'subject', id) === false)
    return false;
  return privateNoteVisibility(row, contact);
}

function canDownloadAnnotation(context, row, id) {
  const stored =
    context.config?.mode === 'live'
      ? null
      : context.store?.tableRows?.('annotation').find((item) => canonical(item.annotationid) === canonical(id));
  const contact = canonical(context.identity?.contactId ?? context.identity?.id);
  return annotationNoteVisibility(context, row, stored, contact, id) !== false;
}

/**
 * Notes (annotations) visible on portal forms: the NotesFilter prefix (`*WEB*`), private notes only for their author.
 * Hosted session F2 (notes runs a and b, entity-notes): a note without the prefix is not listed, its author's own
 * included, and a `*PRIVATE*` subject without the reader's contact marker is hidden even with the prefix.
 */
export function portalNotes(rows, identity, prefix = '*WEB*', visibility = privateNoteVisibility) {
  const contact = canonical(identity?.contactId ?? identity?.id);
  return rows.filter((row) => String(row.notetext ?? '').startsWith(prefix) && visibility(row, contact) !== false);
}

// Note and timeline totals are calculated after portal visibility rules, so a provider total is insufficient: every
// provider page is read, following its paging cookies (or the page number alone when a page carries none, Dataverse's
// simple paging). A provider answer that cannot be continued (a repeated cookie or key, an empty page reporting more
// records, a page without keys) is a provider fault, answered 502 with `invalid` ({ message, code }) and no partial total.
// The rows of one record are held in memory to order and count them, so at most PROVIDER_ROW_LIMIT rows are read: a
// record with more answers 503 (`invalid.limitCode`) and a diagnostic, never a truncated list or total.
const PROVIDER_ROW_LIMIT = 50_000;
async function readProviderPages(context, query, idColumn, invalid) {
  let read = 0;
  try {
    const { records } = await collectFetchXmlPages({
      idColumn,
      maxPages: Infinity,
      simplePaging: true,
      readPage: async ({ page, cookie, pageSize }) => {
        const continuation = cookie ? ` paging-cookie="${xmlEscape(cookie)}"` : '';
        const result = await context.readProvider.fetchXml(
          `<fetch count="${pageSize}" page="${page}"${continuation}>${query}</fetch>`,
          context.identity,
        );
        const entities = result.entities ?? result.value;
        read += Array.isArray(entities) ? entities.length : 0;
        if (read > PROVIDER_ROW_LIMIT) providerRowLimitExceeded(context, invalid);
        return { ...result, entities };
      },
    });
    return records;
  } catch (error) {
    if (error.status ?? error.statusCode) throw error;
    fail(`${invalid.message} ${error.message}`, 502, invalid.code);
  }
}

function providerRowLimitExceeded(context, { rows, limitCode }) {
  const message = `The record has more than ${PROVIDER_ROW_LIMIT.toLocaleString('en-US')} ${rows}: Mirage reads at most ${PROVIDER_ROW_LIMIT.toLocaleString('en-US')} per record to order and count them, so this list is not served.`;
  const record = context.recordDiagnostic;
  if (typeof record === 'function') {
    const seen = reported.get(record) ?? new Set();
    reported.set(record, seen);
    if (!seen.has(limitCode)) {
      seen.add(limitCode);
      record({ code: limitCode, severity: 'warning', component: rows, message });
    }
  }
  fail(message, 503, limitCode);
}

const NOTES_PAGING_INVALID = {
  message: 'The notes provider answered a page that cannot be continued:',
  code: 'NotesProviderPagingInvalid',
  rows: 'notes',
  limitCode: 'NotesRowLimitExceeded',
};
const TIMELINE_PAGING_INVALID = {
  message: 'The activity provider answered a page that cannot be continued:',
  code: 'TimelineProviderPagingInvalid',
  rows: 'activities',
  limitCode: 'TimelineRowLimitExceeded',
};

// The notes service orders by createdon as the request's orders say (Direction 1 descending, null
// ascending); notes of the same instant keep creation order ascending and its reverse descending.
async function annotationRows(context, entity, id, prefix, descending) {
  const mapping = mappingFor(context.store, 'annotation');
  // The paging cursor needs an explicit primary key when permission expansion adds DISTINCT.
  const key = xmlEscape(mapping.idColumn);
  // Only the columns the records, attributes and visibility rules use (NOTE_COLUMNS), never documentbody: a page of
  // notes carries no attachment bodies (a missing filesize reads the body by id afterwards).
  const columns = NOTE_COLUMNS.filter(([name]) => name !== mapping.idColumn)
    .map(([name]) => `<attribute name="${name}"/>`)
    .join('');
  const query = `<entity name="annotation"><attribute name="${key}"/>${columns}<filter type="and"><condition attribute="objectid" operator="eq" value="${xmlEscape(id)}"/></filter><order attribute="createdon"/><order attribute="${key}"/></entity>`;
  const records = await readProviderPages(context, query, mapping.idColumn, NOTES_PAGING_INVALID);
  // Notes of the same instant (seeded together) keep the order they were created in, as sequential
  // creates do natively; the query's own tie-break is the table's key order.
  let created = new Map();
  try {
    created = new Map(
      (context.store?.tableRows?.('annotation') ?? []).map((row, index) => [
        canonical(row[mapping.idColumn]),
        { row, index },
      ]),
    );
  } catch {
    created = new Map();
  }
  const time = (row) => Date.parse(row.createdon ?? '') || 0;
  const rows = records
    .map((row, index) => ({ row, index, order: created.get(canonical(row[mapping.idColumn]))?.index ?? Infinity }))
    .sort((a, b) => {
      const byTime = time(a.row) - time(b.row);
      if (byTime) return byTime;
      if (a.order === b.order) return a.index - b.index;
      return a.order < b.order ? -1 : 1;
    })
    .map((entry) => entry.row);
  if (descending) rows.reverse();
  const associated = rows.filter(
    (row) =>
      !row.objecttypecode ||
      canonical(scalar(row.objecttypecode)) === canonical(entity) ||
      canonical(row.objectid?.logical_name) === canonical(entity),
  );
  return portalNotes(associated, context.identity, prefix, (row, contact) => {
    const id = row[mapping.idColumn];
    return annotationNoteVisibility(context, row, created.get(canonical(id))?.row, contact, id);
  }).map((row) => ({ ...row }));
}

// The notes service's record Attributes: the note row's columns in the platform's order, as grid
// attribute entries. The service resolves AttributeMetadata by column name on the regarding table,
// not on annotation: createdon/modifiedon/createdby carry the regarding table's metadata,
// EntityLogicalName included; subject, notetext, objectid... report null.
const NOTE_COLUMNS = [
  ['objectid', 'lookup'],
  ['modifiedon', 'datetime'],
  ['subject', 'nvarchar'],
  ['isdocument', 'bit'],
  ['filesize', 'int'],
  ['createdon', 'datetime'],
  ['filename', 'nvarchar'],
  ['objecttypecode', 'nvarchar'],
  ['notetext', 'memo'],
  ['annotationid', 'uniqueidentifier'],
  ['mimetype', 'nvarchar'],
  ['createdby', 'lookup'],
];
function noteAttributes(row, context, zone, regarding) {
  const fields = entityFields(context.metadata, 'annotation');
  const regardingFields = entityFields(context.metadata, regarding);
  const out = [];
  for (const [name, dataverseType] of NOTE_COLUMNS) {
    const entry = noteAttribute({ name, dataverseType, row, context, zone, regarding, fields, regardingFields });
    if (entry) out.push(entry);
  }
  return out;
}

function noteAttribute({ name, dataverseType, row, context, zone, regarding, fields, regardingFields }) {
  let value = row[name];
  if (name === 'isdocument') value ??= Boolean(row.filename);
  if (name === 'filesize') value ??= 0; // The notes page resolves any missing size before projecting its attributes.
  if (name === 'objecttypecode') value ??= row.objectid?.logical_name ?? regarding;
  if (value == null || value === '') return null;
  const field = fields[name] ?? {
    dataverseType,
    ...(dataverseType === 'datetime' ? { dateTimeBehavior: 'UserLocal' } : {}),
  };
  const entry = attributeEntry(name, value, {
    field,
    settings: context.portal.settings,
    entity: 'annotation',
    ...zone,
  });
  entry.AttributeMetadata = withColumnFacts(
    attributeMetadata(regarding, name, regardingFields[name]) ?? null,
    context.columnFacts,
  );
  // The regarding reference carries no name and no formatted value.
  if (name === 'objectid' && entry.Value) {
    entry.Value.Name = null;
    entry.FormattedValue = entry.DisplayValue = '';
  }
  // The table type shows the table's display name, else its logical name.
  if (name === 'objecttypecode') {
    const labels = mappingFor(context.store, String(scalar(value)))?.labels ?? {};
    entry.FormattedValue = entry.DisplayValue = labels[1033] ?? Object.values(labels)[0] ?? String(scalar(value));
  }
  return entry;
}

// A note's body as base64: context.attachmentBody (organization-host.mjs) reads the stored row, inline or from its storage
// provider; a context without it (unit callers) reads the row's own column.
const noteBody = (context, row) =>
  context.attachmentBody ? context.attachmentBody('annotation', row) : (row.documentbody ?? null);
const captureNoteBody = (context, row) =>
  context.captureAttachmentBody ? context.captureAttachmentBody('annotation', row) : () => noteBody(context, row);

async function attachmentSize(load) {
  const body = await load?.();
  return body ? Buffer.from(String(body), 'base64').length : 0;
}

async function captureNotesPage(context, { regarding, page, pageSize, prefix, descending }) {
  if (!(await context.readProvider.get(regarding.LogicalName, regarding.Id, context.identity)))
    fail('The regarding record was not found', 404, 'NotFound');
  const rows = await annotationRows(context, regarding.LogicalName, regarding.Id, prefix, descending);
  const notes = rows.slice((page - 1) * pageSize, page * pageSize).map((row) => {
    const size = Number(row.filesize);
    return { row, size, load: size ? null : captureNoteBody(context, row) };
  });
  return { notes, count: rows.length };
}

const fileSizeDisplay = (bytes) =>
  chooseLazily(
    () => bytes >= 1048576,
    () => `${(bytes / 1048576).toFixed(2)} MB`,
    () =>
      chooseLazily(
        () => bytes >= 1024,
        () => `${(bytes / 1024).toFixed(2)} KB`,
        () => `${bytes} bytes`,
      ),
  );

/* NOSONAR: preserve asynchronous lifecycle and concurrent operation ordering */ async function handleNotes(
  action,
  req,
  res,
  context,
) {
  if (action === 'entity-notes') {
    const body = await readJson(req);
    const regarding = body.regarding ?? {};
    if (!safeName(regarding.LogicalName) || !GUID.test(String(regarding.Id ?? '')))
      fail('Notes require a regarding record');
    const pageSize = Math.min(Math.max(Number(body.pageSize) || 10, 1), 50);
    const page = Math.max(1, Number(body.page) || 1);
    const prefix = notesFilter(context.portal);
    // The notes request reports no offset: the user's zone comes from the timeZoneCode cookie, else the
    // loopback browser shares this machine's zone (the platform formats the dates in the user's local time).
    const zone = {
      timezoneOffset: Number(body.timezoneOffset) || 0,
      timeZone:
        requestTimeZone(req, body.timezoneOffset) ??
        (body.timezoneOffset == null ? Intl.DateTimeFormat().resolvedOptions().timeZone : null),
    };
    const order = Array.isArray(body.orders)
      ? body.orders.find((entry) => String(entry?.Attribute ?? '').toLowerCase() === 'createdon')
      : null;
    const descending = Array.isArray(body.orders) ? Number(order?.Direction) === 1 : true;
    const capture = () => captureNotesPage(context, { regarding, page, pageSize, prefix, descending });
    const { notes, count } = await (context.readAttachment ? context.readAttachment(capture) : capture());
    for (const { row, size, load } of notes) row.filesize = size || (await attachmentSize(load));
    const contact = canonical(context.identity?.contactId ?? context.identity?.id);
    // Timeline/RTEEnabled: the note text is HTML. It is sanitized on every read, whoever stored it (another user, the
    // model-driven app, an import), so no record carries unsanitized markup to the page.
    const rich = notesRichTextEnabled(context.portal);
    const records = notes.map(({ row }) => {
      const id = canonical(row.annotationid);
      const size = Number(row.filesize) || 0;
      const mine =
        Boolean(contact) &&
        String(row.subject ?? '')
          .toLowerCase()
          .includes(`[contact:${contact}]`);
      const raw = String(row.notetext ?? '');
      const stored = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
      const text = rich ? sanitizeNoteHtml(stored) : stored;
      // Native entity-notes records: attachment fields first, AttachmentSize serialised as an empty
      // object, CreatedOn as a WCF date, append rights granted.
      return {
        AttachmentUrl: row.filename ? `/_entity/annotation/${id}/${context.portal.website?.id ?? ''}` : null,
        AttachmentContentType: row.mimetype ?? null,
        AttachmentFileName: row.filename ?? null,
        AttachmentIsImage: /^image\/(jpeg|gif|png)$/i.test(row.mimetype ?? ''),
        AttachmentSize: {},
        AttachmentSizeDisplay: row.filename ? fileSizeDisplay(size) : null,
        CreatedOn: row.createdon ? `/Date(${Date.parse(row.createdon)})/` : null,
        CreatedOnDisplay: row.createdon ? new Date(row.createdon).toISOString().replace(/\.\d{3}Z$/, 'Z') : null,
        HasAttachment: Boolean(row.filename),
        Subject: row.subject ?? '',
        // The platform wraps the note text in a paragraph; rich text keeps its own (sanitized) markup.
        Text: rich
          ? text
          : `<p>${text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]).replaceAll('\n', '<br />')}</p>`,
        UnformattedText: text,
        IsPostedByCurrentUser: mine,
        PostedByName: /by (.*?) \[contact:/i.exec(row.subject ?? '')?.[1] ?? row.createdby?.name ?? '',
        DisplayToolbar: mine,
        IsPrivate: String(row.subject ?? '').includes('*PRIVATE*'),
        Id: id,
        EntityName: 'annotation',
        Attributes: noteAttributes(row, context, zone, canonical(regarding.LogicalName)),
        CanRead: true,
        CanWrite: mine,
        CanDelete: mine,
        CanAppend: true,
        CanAppendTo: true,
        StateCode: 0,
        StatusCode: 0,
      };
    });
    return sendJson(res, 200, {
      MoreRecords: count > page * pageSize,
      Records: records,
      ItemCount: count,
      PageCount: Math.ceil(count / pageSize),
      PageNumber: page,
      PageSize: pageSize,
      NextPagePagingCookie: null,
      ViewConfiguration: null,
      CompleteViewLayout: null,
      CreateActionMetadata: null,
      DisabledItemActionLinks: null,
    });
  }
  // Add, update and delete take the native form transport (urlencoded fields, multipart with
  // a chosen file) and, for local tooling, JSON with the same names (file as base64).
  const { body, native } = await readNoteBody(req);
  if (
    native &&
    req.headers.__requestverificationtoken === undefined &&
    !bodyTokenAccepted(body.__RequestVerificationToken, context)
  )
    fail('The anti-forgery token is missing or invalid.', 403, 'MissingPortalRequestVerificationToken');
  const contact = canonical(context.identity?.contactId ?? context.identity?.id);
  if (!contact) fail('Notes require a signed-in contact', 401, 'SignInRequired');
  if (action === 'entity-form-addnote') {
    const entity = body.regardingEntityLogicalName;
    const id = body.regardingEntityId;
    if (!safeName(entity) || !GUID.test(String(id ?? ''))) fail('Notes require a regarding record');
    const text = submittedNoteText(body, context);
    const fullname = context.identity?.fullname ?? context.identity?.name ?? '';
    const parentMapping = mappingFor(context.store, entity);
    const regarding = await context.readProvider.get(entity, id, context.identity);
    if (!regarding) fail('The regarding record was not found', 404, 'NotFound');
    // The regarding lookup (objectid) is polymorphic, like the platform's EntityReference:
    // bind through the navigation property the solutions declare for this table, else set
    // the lookup to the regarding record.
    const navigation = Object.entries(mappingFor(context.store, 'annotation').relationships ?? {}).find(
      ([, rel]) =>
        rel.many !== true &&
        canonical(rel.from) === 'objectid' &&
        canonical(rel.entity) === canonical(parentMapping.logicalName),
    )?.[0];
    const values = {
      notetext: `${notesFilter(context.portal)}${text}`,
      subject: `Note created on ${noteStamp(new Date(timeOf(context)))} by ${fullname} [contact:${contact}]${body.isPrivate ? ' *PRIVATE*' : ''}`,
      objecttypecode: parentMapping.logicalName,
      ...(navigation
        ? { [`${navigation}@odata.bind`]: `/${parentMapping.entitySet}(${id})` }
        : {
            objectid: {
              id: canonical(id),
              logical_name: parentMapping.logicalName,
              name: String(regarding[parentMapping.nameColumn] ?? ''),
            },
          }),
    };
    if (body.file?.name) {
      values.filename = String(body.file.name).slice(0, 255);
      values.mimetype = noteMediaType(body.file.type).slice(0, 255);
      values.documentbody = String(body.file.content ?? '');
      values.filesize = Buffer.from(values.documentbody, 'base64').length;
      noteFileTrace(context, values, 'upload');
    }
    const created = await context.change(() =>
      portalWrite(context, (writes) => writes.create('annotation', values, context.identity)),
    );
    // The platform answers the native form with an empty 201.
    if (native) return sendEmpty(res, 201);
    return sendJson(res, 201, { Id: canonical(created.annotationid) });
  }
  const id = String(body.id ?? '');
  if (!GUID.test(id)) fail('A note identifier is required');
  const note = await context.readProvider.get('annotation', id, context.identity);
  if (!note) fail('The note was not found', 404, 'NotFound');
  if (
    !String(note.subject ?? '')
      .toLowerCase()
      .includes(`[contact:${contact}]`)
  )
    fail('Only the author can change this note.', 403, 'NoteAuthorRequired');
  if (action === 'entity-form-updatenote') {
    const text = submittedNoteText(body, context);
    const values = { notetext: `${notesFilter(context.portal)}${text}` };
    if (body.file?.name) {
      values.filename = String(body.file.name).slice(0, 255);
      values.mimetype = noteMediaType(body.file.type).slice(0, 255);
      values.documentbody = String(body.file.content ?? '');
      values.filesize = Buffer.from(values.documentbody, 'base64').length;
      noteFileTrace(context, values, 'upload');
    }
    await context.change(() =>
      portalWrite(context, (writes) => writes.update('annotation', id, values, context.identity)),
    );
    return sendJson(res, 200, { Id: canonical(id) });
  }
  await context.change(() => portalWrite(context, (writes) => writes.remove('annotation', id, context.identity)));
  return sendJson(res, 200, { Id: canonical(id) });
}

// ---- portal comments from the activity timeline (EntityActivity/AddPortalComment)

// Portal comment direction Incoming (adx_portalcommentdirectioncode 1) and the Completed state with its Received status,
// as hosted F3 (runs a/b) reads the comment back: statecode 1, statuscode 3. Labelled options in the table's metadata
// take precedence.
const COMMENT_INCOMING = 1,
  COMMENT_COMPLETED = 1,
  COMMENT_RECEIVED = 3;

function commentColumn(context, column) {
  try {
    return context.store.fieldDefinition?.(PORTAL_COMMENT_TABLE, column) ?? null;
  } catch {
    return null;
  }
}

function optionValue(context, column, label, fallback, state = null) {
  const option = (commentColumn(context, column)?.options ?? []).find(
    (candidate) =>
      String(candidate.label ?? candidate.invariantName ?? '').toLowerCase() === label &&
      (state == null || candidate.state == null || Number(candidate.state) === state),
  );
  return option ? Number(option.value) : fallback;
}

/** A lookup value for one column of the portal comment: its declared navigation binding, else an entity reference. */
function commentLookup(context, column, target, id) {
  const comment = mappingFor(context.store, PORTAL_COMMENT_TABLE);
  const navigation = Object.entries(comment.relationships ?? {}).find(
    ([, relation]) =>
      relation.many !== true &&
      canonical(relation.from) === column &&
      canonical(relation.entity) === canonical(target.logicalName),
  )?.[0];
  return navigation
    ? { [`${navigation}@odata.bind`]: `/${target.entitySet}(${canonical(id)})` }
    : { [column]: { id: canonical(id), logical_name: target.logicalName } };
}

/** The signed file settings of a comment request: null without any, undefined when no page of this run wrote them. */
function submittedFileSettings(token) {
  if (token == null || token === '') return null;
  try {
    return unprotectConfiguration(token);
  } catch {
    return undefined;
  }
}

/**
 * The rules for the files of a comment: those of the form that the signed settings name, whichever form the page shows.
 * A live site takes the settings of another record and of another basic form of the same table, with their rules and
 * texts (recorded 2026-12-24, two runs each). Those of another table or site, and those of another record from a
 * multistep form, are not recorded and refused.
 */
function submittedFileRules(secure, context, { target, id }) {
  const { portal, schemas } = context;
  // A live site stores a file without settings and checks no rule (recorded 2026-12-24, two runs). A visitor could so
  // skip the rules of the form: refused here on purpose.
  if (!secure)
    reportTimeline(
      context,
      'TIMELINE_ATTACHMENT_SETTINGS_MISSING',
      'warning',
      'A timeline comment with a file came without attachmentSettings and was refused. A live site stores such a comment and applies no file rule of the form: check the files in a plug-in as well.',
    );
  if (
    secure?.t !== 'timeline-files' ||
    canonical(secure.w) !== canonical(portal.website?.id) ||
    canonical(secure.entity) !== canonical(target.logicalName)
  )
    fail('Invalid_Request', 403, 'Invalid_Request');
  if (canonical(secure.parent) !== canonical(id)) {
    if (secure.kind !== 'entityform') fail('Invalid_Request', 403, 'Invalid_Request');
    reportTimeline(
      context,
      'TIMELINE_ATTACHMENT_SETTINGS_OTHER_RECORD',
      'warning',
      `A timeline comment with a file for the record ${id} came with the attachmentSettings of the record ${secure.parent}. The file rules of their form were used, as on a live site. So a visitor can choose the most generous settings of the site's forms for this table: check the files in a plug-in as well.`,
    );
  }
  const { kind, form, step: stepId, control, lcid } = secure;
  const definition = formDefinition(portal, kind, form);
  if (!definition) fail('The form of the timeline is not exported', 404, 'FormNotFound');
  const cell = formCells(formSchema(schemas, definition, stepId)).find(
    (candidate) => candidate.id === control && isTimelineCell(candidate),
  );
  const rules = cell && timelineCommentRules({ portal, kind, definition, stepId, cell, lcid });
  if (cell && secure.rules && hasTimelineMetadata(portal, definition))
    return pageFileRules(secure.rules, rules, context);
  return rules || fail('Invalid_Request', 403, 'Invalid_Request');
}

/**
 * The rules that a basic form's page was written with. They count although the Timeline metadata has changed since or
 * offers no Add any more (recorded 2026-12-24, two runs). `current` holds the rules of now, or null.
 */
function pageFileRules(rules, current, context) {
  if (JSON.stringify(rules) !== JSON.stringify(current))
    reportTimeline(
      context,
      'TIMELINE_ATTACHMENT_SETTINGS_OLDER',
      'warning',
      'A timeline comment with a file came from a page that was opened before the Timeline metadata of its form changed. The file rules of that page were used, as on a live site: load the page again to test the new ones. A visitor can keep older rules in this way: check the files in a plug-in as well.',
    );
  return rules;
}

const fileBytes = (file) => Buffer.from(String(file.content ?? ''), 'base64').length;

/** Refuses a comment with the message of the live site alone, as recorded; the reason is on the request's trace. */
function sendCommentRefusal(res, status, message, error = null) {
  res[HTTP_ERROR] = error ?? { code: 'CommentFileRefused', message };
  sendJson(res, status, { Message: message }, {}, platformJson);
}

/** The message that refuses the files before anything is stored: the type of any file, the size of the first one; or null. */
function fileRefusal(rules, files, fits) {
  if (files.some((file) => !timelineFileAccepted(rules, file))) return rules.typeMessage;
  return fits(files[0]) ? null : rules.sizeMessage;
}

/** Stores a file of a portal comment as a note regarding the comment. */
async function addCommentFile(context, commentId, file, writer) {
  const note = {
    subject: '',
    notetext: '',
    objecttypecode: PORTAL_COMMENT_TABLE,
    objectid: { id: commentId, logical_name: PORTAL_COMMENT_TABLE },
    filename: String(file.name).slice(0, 255),
    mimetype: noteMediaType(file.type).slice(0, 255),
    documentbody: String(file.content ?? ''),
    filesize: fileBytes(file),
  };
  noteFileTrace(context, note, 'upload');
  await portalRecordWrites(context.store, { portalRequest: true }).create('annotation', note, writer);
}

/** The checked parts of a comment request: who writes what on which record. Nothing is stored before it returns. */
async function submittedComment(req, context) {
  const { body, files, native } = await readNoteBody(req);
  if (
    native &&
    req.headers.__requestverificationtoken === undefined &&
    !bodyTokenAccepted(body.__RequestVerificationToken, context)
  )
    fail('The anti-forgery token is missing or invalid.', 403, 'MissingPortalRequestVerificationToken');
  const contact = canonical(context.identity?.contactId ?? context.identity?.id);
  if (!contact) fail('Portal comments require a signed-in contact', 401, 'SignInRequired');
  const entity = body.regardingEntityLogicalName;
  const id = body.regardingEntityId;
  if (!safeName(entity) || !GUID.test(String(id ?? ''))) fail('Portal comments require a regarding record');
  const text = String(body.text ?? '').trim();
  if (!text || !stripMarkupTags(text).trim()) fail('Comment is a required field.', 417, 'CommentRequired');
  const target = mappingFor(context.store, entity);
  const regarding = await context.readProvider.get(target.logicalName, id, context.identity);
  if (!regarding) fail('The regarding record was not found', 404, 'NotFound');
  return { body, files, native, contact, id, text, target, regarding };
}

/**
 * The recorded refusals of a comment (2026-12-24, two runs), with or without a file: a form request without Create on the
 * comment answers 400 without a text, and settings that no page wrote answer the platform's 500. The other missing rights
 * are not recorded. The rights come first.
 */
function commentRefusal({ native, id, target, regarding }, settings, context) {
  const missing = missingCommentRights(context.store, target.logicalName, id, regarding, context.identity);
  const denied = "You don't have the appropriate permissions.";
  if (native && missing.join(',') === 'create')
    return [400, null, { code: 'PermissionDenied', message: `${denied} The comment needs Create.` }];
  if (missing.length) fail(denied, 403, 'PermissionDenied');
  if (settings !== undefined) return null;
  const code = 'TIMELINE_ATTACHMENT_SETTINGS_CHANGED';
  const message =
    'The page was opened before Mirage was restarted: load it again. If it was not, the request sent changed attachmentSettings: send data-attachmentsettings of the page as it is. The comment was not stored.';
  reportTimeline(context, code, 'warning', message);
  return [500, TIMELINE_FAILURE_MESSAGE, { code, message }];
}

/**
 * Adds a portal comment to the regarding record's timeline, as the open-sourced portal's EntityActivityController
 * AddPortalComment and ActivityDataAdapter.CreatePortalComment do (hosted F3 runs a/b record the stored comment): the
 * visitor needs Create and Append on the portal comment and AppendTo on the record; the comment
 * is created regarding the record with the text in its description, direction Incoming, the record's owner as owner,
 * the contact as Sender and the owner (unless a team) as To recipient, then updated to Completed / Received. Both writes
 * are portal calls of the contact.
 *
 * Each file becomes a note regarding the comment (recorded 2026-12-24, two runs). The types of all files are checked
 * before anything is stored, the size of a file when it is its turn: a first file that is too big stores nothing (400),
 * a later one leaves the comment and the files before it (500).
 */
async function handleAddPortalComment(req, res, context) {
  if (req.method !== 'POST') fail('AddPortalComment accepts POST only', 405, 'MethodNotAllowed');
  const request = await submittedComment(req, context);
  const { body, files, native, contact, id, text, target, regarding } = request;
  const settings = submittedFileSettings(body.attachmentSettings);
  const rights = commentRefusal(request, settings, context);
  if (rights) return sendCommentRefusal(res, ...rights);
  const rules = files.length ? submittedFileRules(settings, context, { target, id }) : null;
  const fits = (file) => timelineFileFits(rules, fileBytes(file));
  const [firstFile, ...laterFiles] = files;
  const refused = firstFile ? fileRefusal(rules, files, fits) : null;
  if (refused) return sendCommentRefusal(res, 400, refused);
  const ownerId = canonical(regarding.ownerid?.id ?? regarding.ownerid);
  const ownerTable = regarding.ownerid?.logical_name ?? regarding.owneridtype ?? (ownerId ? 'systemuser' : null);
  const owner = ownerId && ownerTable ? { id: ownerId, logical_name: ownerTable } : null;
  const values = {
    description: text,
    ...commentLookup(context, 'regardingobjectid', target, id),
    regardingobjecttypecode: target.logicalName,
    adx_portalcommentdirectioncode: optionValue(
      context,
      'adx_portalcommentdirectioncode',
      'incoming',
      COMMENT_INCOMING,
    ),
    ...(owner ? { ownerid: owner } : {}),
  };
  const parties = [
    { column: 'from', mask: 1, partyid: { id: contact, logical_name: 'contact' } },
    ...(owner && canonical(owner.logical_name) !== 'team' ? [{ column: 'to', mask: 2, partyid: owner }] : []),
  ];
  const statecode = optionValue(context, 'statecode', 'completed', COMMENT_COMPLETED);
  // The permission checks above are the service's; it writes as the platform does, still the contact's portal call.
  const writer = { ...context.identity, admin: true, portalPlatformWrite: true };
  const statuscode = optionValue(context, 'statuscode', 'received', COMMENT_RECEIVED, statecode);
  const created = await context.change(() =>
    context.store.transact(
      async () => {
        const comment = mappingFor(context.store, PORTAL_COMMENT_TABLE);
        const row = await portalRecordWrites(context.store, { portalRequest: true, activityParties: parties }).create(
          PORTAL_COMMENT_TABLE,
          values,
          writer,
        );
        const commentId = canonical(row[comment.idColumn]);
        // The state changes only after the create (ActivityDataAdapter): an Update with the same values and the state.
        await portalRecordWrites(context.store, { portalRequest: true }).update(
          PORTAL_COMMENT_TABLE,
          commentId,
          { ...values, statecode, statuscode },
          writer,
        );
        if (firstFile) await addCommentFile(context, commentId, firstFile, writer);
        return commentId;
      },
      { incremental: true },
    ),
  );
  for (const file of laterFiles) {
    if (!fits(file)) {
      const code = 'TIMELINE_COMMENT_PARTLY_STORED';
      const message =
        'A timeline comment and its first files were stored although the answer is an error, as on a live site: a later file is too big. The files from that one on are missing, and sending it again stores the comment twice. Check the size of every file in the page before sending.';
      reportTimeline(context, code, 'warning', message);
      return sendCommentRefusal(res, 500, TIMELINE_FAILURE_MESSAGE, { code, message });
    }
    await context.change(() => addCommentFile(context, created, file, writer));
  }
  if (native) return sendEmpty(res, 201);
  return sendJson(res, 201, { Id: created });
}

// ---- activity timeline (Learn: view-all-activities-in-portal-timeline)

// One diagnostic per runtime and timeline condition.
function reportTimeline(context, code, severity, message) {
  const record = context.recordDiagnostic;
  if (typeof record !== 'function') return;
  const seen = reported.get(record) ?? new Set();
  reported.set(record, seen);
  if (seen.has(`timeline:${code}`)) return;
  seen.add(`timeline:${code}`);
  record({ code, severity, component: 'timeline', message });
}

// The record's activities in the Portal Timeline View: each admitted activity table is read through the visitor's
// table permissions on that table (a table without Read contributes no rows), regarding this record only.
async function timelineRows(context, entity, id) {
  const all = activityTables(context.store);
  const view = portalTimelineView(context.metadata);
  let selection = { tables: all, order: null, unapplied: [], linked: false };
  if (view?.fetchXml) selection = timelineViewSelection(parseFetchTree(view.fetchXml), all, context.metadata);
  else
    reportTimeline(
      context,
      'PORTAL_TIMELINE_VIEW_ABSENT',
      'info',
      `The Portal Timeline View (activitypointer view ${PORTAL_TIMELINE_VIEW_ID}) is not in the configured Solutions: the timeline admits every activity table. Add the view to the Solutions to apply its activity type filter.`,
    );
  if (selection.unapplied.length || selection.linked)
    reportTimeline(
      context,
      'PORTAL_TIMELINE_VIEW_FILTER_PARTIAL',
      'warning',
      `The Portal Timeline View also filters on ${[...new Set(selection.unapplied)].join(', ') || 'linked tables'}; the local timeline applies only its activity type conditions and its order.`,
    );
  let tables = selection.tables;
  // Unless every activity is displayed, a case timeline shows only portal comments (ViewDataAdapter).
  if (!displayAllActivitiesOnTimeline(context.portal) && entity === 'incident') {
    tables = tables.filter((table) => canonical(table.logicalName) === PORTAL_COMMENT_TABLE);
    reportTimeline(
      context,
      'PORTAL_TIMELINE_PORTAL_COMMENTS_ONLY',
      'info',
      'CustomerSupport/DisplayAllUserActivitiesOnTimeline is not true: the case timeline shows only portal comments. Set it to true to show every activity of the Portal Timeline View.',
    );
  }
  const rows = [];
  for (const table of tables) {
    const key = xmlEscape(table.idColumn);
    const query = `<entity name="${xmlEscape(table.logicalName)}"><all-attributes/><attribute name="${key}"/><filter type="and"><condition attribute="regardingobjectid" operator="eq" value="${xmlEscape(id)}"/></filter><order attribute="${key}"/></entity>`;
    for (const row of await readProviderPages(context, query, table.idColumn, TIMELINE_PAGING_INVALID))
      rows.push({ row, table });
  }
  const { attribute, descending } = selection.order ?? { attribute: 'createdon', descending: true };
  const value = (row) => {
    const raw = scalar(row[attribute]);
    const time = Date.parse(raw ?? '');
    return Number.isNaN(time) ? String(raw ?? '') : time;
  };
  rows.sort((a, b) => {
    const [x, y] = [value(a.row), value(b.row)];
    const order = x < y ? -1 : Number(x > y);
    return (
      (descending ? -order : order) || String(a.row[a.table.idColumn]).localeCompare(String(b.row[b.table.idColumn]))
    );
  });
  return rows;
}

const TIMELINE_TEMPLATES = new Set(['email', 'phonecall', 'appointment', PORTAL_COMMENT_TABLE]);

function timelineRecord({ row, table }) {
  const id = canonical(row[table.idColumn]);
  const party = Array.isArray(row.from) ? (row.from[0]?.partyid ?? row.from[0]) : row.from;
  const labels = table.labels ?? {};
  // A plain-text description keeps its line breaks, as the platform's formatter renders them.
  const raw = String(row.description ?? '');
  const description = /<[a-z!/]/i.test(raw)
    ? sanitizeActivityHtml(raw)
    : sanitizeActivityHtml(raw).replaceAll(/\r\n?|\n/g, '<br />');
  return {
    Id: id,
    EntityName: table.logicalName,
    ActivityTypeDisplay: labels[1033] ?? Object.values(labels)[0] ?? table.logicalName,
    Subject: String(row.subject ?? ''),
    Description: description,
    ViewFields: {
      activityid: id,
      activitytypecode: table.logicalName,
      subject: row.subject ?? null,
      description,
      createdon: row.createdon ?? null,
      modifiedon: row.modifiedon ?? null,
    },
    CreatedOn: row.createdon ? `/Date(${Date.parse(row.createdon)})/` : null,
    CreatedOnDisplay: row.createdon ? new Date(row.createdon).toISOString().replace(/\.\d{3}Z$/, 'Z') : null,
    PostedByName: String(party?.name ?? row.createdby?.name ?? ''),
    DisplayToolbar: false,
    IsCustomActivity: !TIMELINE_TEMPLATES.has(canonical(table.logicalName)),
    CanRead: true,
    CanWrite: false,
    CanDelete: false,
  };
}

/** The timeline's activity page (EntityActivity/GetActivities): the regarding record's activities in view order. */
async function handleTimelineActivities(req, res, context) {
  if (req.method !== 'POST') fail('Native portal services require POST.', 405, 'MethodNotAllowed');
  verifyToken(req, context.csrf);
  const body = await readJson(req);
  const regarding = body.regarding ?? {};
  if (!safeName(regarding.LogicalName) || !GUID.test(String(regarding.Id ?? '')))
    fail('Activities require a regarding record');
  const requested = Math.floor(Number(body.pageSize));
  const pageSize = Math.min(requested > 0 ? requested : TIMELINE_DEFAULT_PAGE_SIZE, TIMELINE_MAX_PAGE_SIZE);
  const page = Math.max(1, Math.floor(Number(body.page)) || 1);
  const entity = canonical(regarding.LogicalName);
  // The regarding check is the platform's own: a hosted case timeline sends only its activities' RetrieveMultiple
  // (hosted F3 Customer Self-Service runs a/b, Edit Case load), so the check runs no read steps.
  if (!(await context.readProvider.get(entity, regarding.Id, context.identity, { skipPluginRead: true })))
    fail('The regarding record was not found', 404, 'NotFound');
  const rows = await timelineRows(context, entity, canonical(regarding.Id));
  const count = rows.length;
  return sendJson(res, 200, {
    MoreRecords: count > page * pageSize,
    Records: rows.slice((page - 1) * pageSize, page * pageSize).map(timelineRecord),
    ItemCount: count,
    PageCount: Math.ceil(count / pageSize),
    PageNumber: page,
    PageSize: pageSize,
  });
}

// The submitted note text: trimmed plain text, or with Timeline/RTEEnabled the editor's HTML, sanitized before it is
// stored. Rich text without visible text is empty (the platform strips markup for its required check on comments).
function submittedNoteText(body, context) {
  const submitted = String(body.text ?? '').trim();
  const rich = notesRichTextEnabled(context.portal);
  const text = rich ? sanitizeNoteHtml(submitted).trim() : submitted;
  if (!text || (rich && richTextIsEmpty(text))) fail('Note is a required field.', 417, 'NoteRequired');
  return text;
}

/** A note attachment transfer on the current span (D-R3-10): the file column, name, size and type, never the bytes. */
function noteFileTrace(context, { filename, mimetype, filesize }, transfer, id = null) {
  const traces = context.store?.traces;
  const span = traces?.enabled ? traces.current() : null;
  if (!span) return;
  if (id) span.setEntity('annotation', canonical(id));
  span.set({
    fileColumn: 'documentbody',
    transfer,
    fileName: filename ?? null,
    fileSize: filesize ?? null,
    mimetype: mimetype ?? null,
  });
}

const MEDIA_TYPE = /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+(?:\s*;.*)?$/;

/** A note file's media type when it is a valid one without control characters, else application/octet-stream. */
function noteMediaType(value) {
  const text = String(value || '');
  return MEDIA_TYPE.test(text) && !/\p{Cc}/u.test(text) ? text : 'application/octet-stream';
}

async function captureAnnotation(context, id) {
  let note = null;
  try {
    note = GUID.test(id) ? await context.readProvider.get('annotation', id, context.identity) : null;
  } catch (error) {
    if (![403, 404].includes(error.status)) throw error;
  }
  if (!note || !canDownloadAnnotation(context, note, id)) return null;
  return { note, load: captureNoteBody(context, note) };
}

async function handleAnnotation(req, res, id, context) {
  if (!['GET', 'HEAD'].includes(req.method)) fail('Annotation downloads require GET or HEAD.', 405);
  const capture = () => captureAnnotation(context, id);
  const download = await (context.readAttachment ? context.readAttachment(capture) : capture());
  if (!download) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(req.method === 'HEAD' ? undefined : 'Not Found');
  }
  const { note, load } = download;
  const bytes = Buffer.from(String((await load?.()) ?? ''), 'base64');
  if (!bytes.length) {
    res.writeHead(204, { 'cache-control': 'private' });
    return res.end();
  }
  noteFileTrace(context, { filename: note.filename, mimetype: note.mimetype, filesize: bytes.length }, 'download', id);
  const type = noteMediaType(note.mimetype);
  const inline = /^image\/(gif|jpeg|png|tiff|bmp|x-icon)$/i.test(type);
  const name = encodeURIComponent(note.filename || 'attachment');
  // Recorded 2026-12-24, two runs: a space of the name is %20, and every type ends with the utf-8 charset. A stored type
  // with a charset of its own was not recorded and stays as it is.
  // Hosted session F2 (notes runs a and b, download-file-note, signed in): the name as an RFC 5987 extended value
  // (attachment;filename*=UTF-8''<name>), cached privately for an hour, last modified when the note was.
  const signedIn = Boolean(context.identity?.contactId || context.identity?.id);
  const modified = Date.parse(note.modifiedon ?? '');
  const now = timeOf(context);
  res.writeHead(200, {
    'content-type': /;\s*charset=/i.test(type) ? type : `${type}; charset=utf-8`,
    'content-length': bytes.length,
    'content-disposition': `${inline ? 'inline' : 'attachment'};filename*=UTF-8''${name}`,
    'cache-control': signedIn ? 'private, max-age=3600' : 'public',
    ...(signedIn ? { expires: new Date(Number(now) + 3600000).toUTCString() } : {}),
    ...(Number.isFinite(modified) ? { 'last-modified': new Date(modified).toUTCString() } : {}),
    'x-content-type-options': 'nosniff',
  });
  res.end(req.method === 'HEAD' ? undefined : bytes);
}

// The grid exports of each runtime, by random key. An export is bound to the identity that started it.
const downloadsByStore = new WeakMap();

function downloadsOf(context) {
  if (!downloadsByStore.has(context.store)) downloadsByStore.set(context.store, new Map());
  return downloadsByStore.get(context.store);
}

/** The identity that owns a request's export: the signed-in contact, else the browser's visitor, else null. */
function exportOwner(_req, context) {
  const contact = canonical(context.identity?.contactId ?? context.identity?.id);
  if (contact) return `contact:${contact}`;
  const visitor = context.visitor;
  return visitor ? `visitor:${visitor}` : null;
}

/**
 * A row as a hosted site writes it in the CSV download of a list (recorded 2026-12-24, two runs): every field is quoted and
 * followed by a comma, the last one too, and an empty value is left out with its place.
 */
const csvRow = (cells) =>
  cells
    .map((cell) => csvCell(cell))
    .filter(Boolean)
    .map((text) => (text.startsWith('"') ? `${text},` : `"${text}",`))
    .join('');

/** A grid export: the table's rows (the first is the header) as a CSV file, or as an Excel workbook. */
function exportFile(table, { format, viewName, owner }) {
  const name = String(viewName ?? 'export').replaceAll(/[\\/:*?"<>|]/g, '_');
  if (format === 'excel')
    return {
      owner,
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      name: `${name}.xlsx`,
      body: xlsxWorkbook(table, { sheetName: name }),
    };
  // Every line ends with CR/LF, the last one too (recorded 2026-12-24, two runs). The byte order mark is not recorded.
  const csv = table.map((cells) => `${csvRow(cells)}\r\n`).join('');
  return { owner, type: 'text/csv', name: `${name}.csv`, body: Buffer.from(`\uFEFF${csv}`) };
}

/** Whether the CSV text shows a value of the row under the header of an earlier column: an empty one stands before it. */
const movesColumns = (cells) => {
  const empty = cells.findIndex((cell) => !csvRow([cell]));
  return empty >= 0 && csvRow(cells.slice(empty)) !== '';
};

/**
 * Tells the developer that the CSV download of a view has values under the header of another column. The view is that of the
 * grid: the viewName of the request only names the file, and can hold any text.
 */
function reportMovedColumns(table, { entity, view }, context, url) {
  const rows = table.slice(1).filter(movesColumns).length;
  if (!rows) return;
  context.recordDiagnostic?.({
    code: 'CSV_DOWNLOAD_COLUMNS_MOVED',
    severity: 'warning',
    table: entity,
    view: view.name,
    message: `The CSV download of the view "${view.name}" leaves out empty values with their place, as a hosted site does. In ${rows} of its rows, later values stand under the header of an earlier column. Use the Excel download, or a view whose columns always have a value.`,
    path: url.pathname,
  });
}

// A CSV file with a plain name has no extended file name (recorded 2026-12-24, two runs).
const exportDisposition = ({ type, name }) =>
  type === 'text/csv' && /^[\x20-\x7e]+$/.test(name)
    ? `attachment; filename="${name}"`
    : contentDisposition('attachment', name);

/**
 * Serves an export once, to the identity that started it. Any other request gets 204, as for an unknown key. The CSV
 * address without a key answers the error page (recorded 2026-12-24, two runs).
 */
function serveExport(req, res, url, context) {
  const key = url.searchParams.get('key');
  if (!key && /\/download-as-csv\//i.test(url.pathname)) return sendPlatformError(req, res, context);
  const owner = exportOwner(req, context);
  const downloads = downloadsOf(context);
  const stored = key && owner ? downloads.get(key) : null;
  const file = stored?.owner === owner ? stored : null;
  if (!file) {
    res.writeHead(204);
    res.end();
    return;
  }
  downloads.delete(key);
  res.writeHead(200, {
    'content-type': file.type,
    'content-disposition': exportDisposition(file),
    'content-length': file.body.length,
    'cache-control': 'no-store',
  });
  res.end(file.body);
}

/** The signed-in contact's row (token claims read it regardless of table permissions). */
function contactRow(context) {
  const id = canonical(context.identity?.contactId ?? context.identity?.id);
  if (!id || typeof context.store?.snapshot !== 'function') return null;
  const state = context.store.snapshot({ tables: ['contact'], mappings: ['contact'] });
  const idColumn = state.mappings?.contact?.idColumn ?? 'contactid';
  return (state.tables?.contact ?? []).find((row) => canonical(row[idColumn]) === id) ?? null;
}

/**
 * Ad and poll services (legacy CmsAreaRegistration routes): /_services/ads/{site}/{id},
 * /_services/ads/{site}/placements/{id}[/random] and the poll equivalents render the ad or
 * poll through the portal's Liquid ad/poll rendering (its web template or the default
 * markup). A placement renders its first active item (the platform picks a random one).
 */
async function serveCommunityPlacement(req, res, url, context, websiteId) {
  const route = /^\/_services\/(ads|polls)\/([^/]+)\/(?:placements\/([^/]+)(?:\/random)?|([^/]+))\/?$/i.exec(
    url.pathname,
  );
  if (!route || canonical(route[2]) !== websiteId || typeof context.renderLiquid !== 'function') return false;
  if (!['GET', 'HEAD', 'POST'].includes(req.method)) return false;
  const [, kind, , placement, item] = route;
  if (!placement && /^submitpoll$/i.test(item ?? '')) return false;
  let key;
  try {
    key = decodeURIComponent(placement ?? item);
  } catch {
    return false;
  }
  if (!/^[\w .-]{1,200}$/.test(key)) return false;
  const variable = chooseLazily(
    () => kind.toLowerCase() === 'ads',
    () =>
      chooseLazily(
        () => placement,
        () => 'ad_placement_name',
        () => 'ad_name',
      ),
    () =>
      chooseLazily(
        () => placement,
        () => 'poll_placement_name',
        () => 'poll_name',
      ),
  );
  const tag = kind.toLowerCase() === 'ads' ? 'mirage_ad' : 'mirage_poll';
  // The controllers render with the full portal view context (resx, snippets, settings, now).
  const request = {
    url: url.href,
    path: url.pathname,
    params: Object.fromEntries(url.searchParams),
    method: req.method,
  };
  const base =
    typeof context.pageContext === 'function'
      ? context.pageContext(url.pathname + url.search)
      : { user: context.identity };
  const html = await context.renderLiquid(`{% assign ${variable} = "${key}" %}{% ${tag} %}`, {
    ...base,
    request: { ...base.request, ...request },
  });
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
  res.end(req.method === 'HEAD' ? undefined : html);
  return true;
}

/** The anti-forgery cookie token the platform issues with each token refresh. */
export function antiForgeryCookie(csrf) {
  const value = createHmac('sha256', String(csrf ?? ''))
    .update('__RequestVerificationToken')
    .digest('base64url');
  return `__RequestVerificationToken=${value}; path=/; secure; HttpOnly; SameSite=Lax`;
}

/**
 * Dispatch native portal services. Returns true when the request was handled.
 * The caller supplies the current portal, store, providers and persona.
 */
/**
 * A copy of `context` with `members`, like a spread, except that a member the caller computes on its first read (the
 * model metadata and the component schemas of mirage/server.mjs) stays unread: every request passes handleNativeService,
 * and only a route reads them.
 */
const contextWith = (context, members) =>
  Object.defineProperties(
    {},
    { ...Object.getOwnPropertyDescriptors(context), ...Object.getOwnPropertyDescriptors(members) },
  );
/** The context of a route that is taken: its members are read now, before the route does anything. */
const routeContext = (context) => ({ ...context });

/* NOSONAR */ /* NOSONAR: preserve asynchronous lifecycle and concurrent operation ordering */ export async function handleNativeService(
  req,
  res,
  url,
  context,
) {
  const staticAsset = STATIC.get(url.pathname);
  if (staticAsset) {
    if (!['GET', 'HEAD'].includes(req.method)) return false;
    const body = await fs.readFile(fileURLToPath(staticAsset));
    res.writeHead(200, {
      'content-type': staticType(url.pathname),
      'cache-control': 'no-cache',
      'x-sim-resource-provider': 'local-compatibility',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  }
  if (context.config?.pageMode === 'live') return false;
  context = contextWith(context, { identity: throughService(context.identity) });
  const annotation = /^\/_entity\/annotation\/([0-9a-f-]{36})(?:\/(?:documentbody|[0-9a-f-]{36}))?\/?$/i.exec(
    url.pathname,
  );
  if (annotation) {
    try {
      await handleAnnotation(req, res, annotation[1], routeContext(context));
    } catch (error) {
      sendError(res, error);
    }
    return true;
  }
  const websiteId = canonical(context.portal.website?.id);
  if (await serveNativeEquivalent(req, res, url, context, websiteId)) return true;
  if (await handleCalendarService(req, res, url, context, websiteId)) return true;
  if (
    await handleODataFeed(
      req,
      res,
      url,
      contextWith(context, { reportUncheckedRead: uncheckedReadReport(context, url) }),
    )
  )
    return true;
  if (
    await handleImplicitGrant(req, res, url, {
      portal: context.portal,
      identity: context.identity,
      // Every request passes here; only the token routes read the contact, which copies the contact table.
      contact: /^\/_services\/auth\//i.test(url.pathname) ? contactRow(context) : null,
      origin: context.origin,
      portalId: (context.config?.observed ?? context.portal?.observed)?.portalId,
      signingKeys: context.implicitGrant?.signingKeys,
      tenantId: context.tenantId,
      generatedKey: context.siteSigningKey,
      onKeyError: context.recordDiagnostic,
      reportRepeated: context.recordPageFinding,
      ...(context.store?.clock ? { clock: () => tokenNow(context.store.clock) } : {}),
    })
  )
    return true;
  if (await serveCommunityPlacement(req, res, url, context, websiteId)) return true;
  if (await serveSolutionWebResource(req, res, url, context)) return true;
  const token = /^\/_portal\/([^/]+)\/Layout\/GetAntiForgeryToken\/?$/i.exec(url.pathname);
  if (token) {
    if (canonical(token[1]) !== websiteId) return false;
    const tokenValue = context.issueCsrf ? context.issueCsrf() : context.csrf;
    if (context.pairedTokenCookie && tokenValue) res.appendHeader('set-cookie', antiForgeryCookie(tokenValue));
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      ...(context.pairedTokenCookie ? {} : { 'set-cookie': antiForgeryCookie(tokenValue) }),
    });
    res.end(`<input name="__RequestVerificationToken" type="hidden" value="${xmlEscape(tokenValue)}" />`);
    return true;
  }
  // The activity timeline service, on the platform's default portal route (_portal/{website}/{controller}/{action}).
  const activities = /^\/_portal\/([^/]+)\/EntityActivity\/GetActivities\/?$/i.exec(url.pathname);
  if (activities) {
    if (canonical(activities[1]) !== websiteId) return false;
    const started = routeContext(context);
    const traces = context.store?.traces;
    const span = traces?.start({
      kind: 'native-service',
      name: `${req.method} EntityActivity/GetActivities`,
      module: 'native',
      operation: 'entity-activity-getactivities',
    });
    const call = () => handleTimelineActivities(req, res, started).catch((error) => sendError(res, error));
    try {
      await (span ? traces.run(span, call) : call());
    } finally {
      span?.end({ status: statusFromHttp(res.statusCode), attributes: { statusCode: res.statusCode } });
    }
    return true;
  }
  const comment = /^\/_portal\/([^/]+)\/EntityActivity\/AddPortalComment\/?$/i.exec(url.pathname);
  if (comment) {
    if (canonical(comment[1]) !== websiteId) return false;
    const started = routeContext(context);
    const traces = context.store?.traces;
    const span = traces?.start({
      kind: 'native-service',
      name: `${req.method} EntityActivity/AddPortalComment`,
      module: 'native',
      operation: 'entity-activity-addportalcomment',
    });
    const call = () => handleAddPortalComment(req, res, started).catch((error) => sendError(res, error));
    try {
      await (span ? traces.run(span, call) : call());
    } finally {
      span?.end({ status: statusFromHttp(res.statusCode), attributes: { statusCode: res.statusCode } });
    }
    return true;
  }
  const match = SERVICE.exec(url.pathname);
  if (!match) return false;
  const [, action, scope] = match;
  if (canonical(scope) !== websiteId) return false;
  const handled = new Set([
    'entity-grid-data.json',
    ...GRID_INSIGHT_SERVICES,
    'entity-subgrid-data.json',
    'entity-lookup-grid-data.json',
    'entity-grid-update-entity',
    'entity-grid-delete',
    'entity-lookup-associate',
    'entity-grid-disassociate',
    'action-deactivate',
    'action-activate',
    ...Object.keys(RECORD_ACTION_ROUTES),
    'download-as-csv',
    'download-as-excel',
    'execute-workflow',
    'entity-notes',
    'entity-form-addnote',
    'entity-form-updatenote',
    'entity-form-deletenote',
  ]);
  if (!handled.has(action.toLowerCase())) return false;
  context = routeContext(context);
  // One native-service span per service call (docs/design/tracing.md); store reads inside it nest under it.
  const traces = context.store?.traces;
  const span = traces?.start({
    kind: 'native-service',
    name: `${req.method} ${action}`,
    module: 'native',
    operation: action.toLowerCase(),
  });
  const call = () => nativeServiceAction(req, res, url, context, action, websiteId, span);
  try {
    return await (span ? traces.run(span, call) : call());
  } finally {
    const status = res.statusCode;
    span?.end({
      status: statusFromHttp(status),
      attributes: { statusCode: status },
    });
  }
}

/* NOSONAR: preserve asynchronous lifecycle and concurrent operation ordering */ async function nativeServiceAction(
  req,
  res,
  url,
  context,
  action,
  websiteId,
  span,
) {
  try {
    const normalized = action.toLowerCase();
    if (/^download-as-(csv|excel)$/.test(normalized) && req.method === 'GET') {
      serveExport(req, res, url, context);
      return true;
    }
    if (req.method !== 'POST') fail('Native portal services require POST.', 405, 'MethodNotAllowed');
    if (/^entity-(notes|form-addnote|form-updatenote|form-deletenote)$/.test(normalized)) {
      // The native notes form posts its token as a field; JSON callers send the header.
      if (
        req.headers.__requestverificationtoken !== undefined ||
        /^(?:application\/json)?$/.test(
          String(req.headers['content-type'] ?? '')
            .split(';')[0]
            .trim()
            .toLowerCase(),
        )
      )
        verifyToken(req, context.csrf);
      await handleNotes(normalized, req, res, context);
      return true;
    }
    if (normalized === 'execute-workflow' && req.headers.__requestverificationtoken === undefined) {
      // Without an anti-forgery token the service runs nothing and answers 200 with an empty body (captured,
      // paqvilo-developer hosted-f2 summary-F2 OPS-01f, runs a and b).
      res.writeHead(200, { ...PAGE_HEADERS, 'content-length': 0 });
      res.end();
      return true;
    }
    if (SCRIPT_SERVICES.has(normalized)) requireScriptRequest(req, context);
    verifyToken(req, context.csrf);
    if (GRID_INSIGHT_SERVICES.has(normalized)) {
      // A list's chart data and AI summary stream answer 400 for a list without a chart or an AI summary (hosted F3
      // Customer Self-Service runs a/b, the case list page); the response body was not recorded, so it is empty here.
      res.writeHead(400, { ...PAGE_HEADERS, 'content-length': 0 });
      res.end();
      return true;
    }
    const body = await readJson(req);
    if (/^entity-(grid|subgrid|lookup-grid)-data\.json$/.test(normalized)) {
      // Large pages are for server-side callers (downloads), never a request body's choice.
      delete body.allowLargePages;
      const secure = unprotectConfiguration(body.base64SecureConfiguration);
      if (canonical(secure.w) !== websiteId) fail('Invalid_Request', 403, 'Invalid_Request');
      const expected = {
        'entity-grid-data.json': ['list'],
        'entity-subgrid-data.json': ['subgrid', 'associate'],
        'entity-lookup-grid-data.json': ['lookup'],
      }[normalized];
      if (!expected.includes(secure.t)) fail('Invalid_Request', 403, 'Invalid_Request');
      const model = modelFor(secure, context);
      // The grid names its table and the view it reads (the view gridData selects: the configured one, else the first).
      const view =
        model.views?.find((candidate) => canonical(candidate.id) === canonical(secure.view ?? body.viewId)) ??
        model.views?.[0];
      span?.setEntity(model.entity ?? view?.entity ?? null, null);
      span?.set({
        grid: secure.t,
        listId: secure.list,
        formId: secure.form,
        gridId: secure.grid,
        view: view?.name ?? null,
        savedquery: view?.id ?? null,
        page: Math.max(1, Number(body.page) || 1),
        pageSize: Number(body.pageSize) || null,
      });
      if (await hidesParent(model, secure, context)) return (sendSubgridAccessDenied(res), true);
      // The rows of a list and of a subgrid, not of a lookup dialog, an associate dialog or a code component.
      const grid = ['list', 'subgrid'].includes(secure.t) && !secure.pcf;
      const query = () =>
        gridData(model, body, {
          ...context,
          ...(grid && { identity: throughGridOrBasicForm(context.identity, model.entity ?? view?.entity) }),
          secure,
          timezoneOffset: Number(body.timezoneOffset) || 0,
          timeZone: requestTimeZone(req, body.timezoneOffset),
          reportUncheckedRead: uncheckedReadReport(context, url),
        });
      let data;
      try {
        data = await query();
      } catch (error) {
        if (sendGridFailure(res, error, { secure, context, url })) return true;
        throw error;
      }
      if (data.AccessDenied) {
        span?.event('permission', {
          message: `Table permission denies read on ${model.entity}`,
          attributes: { table: model.entity, operation: 'read', result: 'deny', code: 'AccessDenied' },
        });
        (model.kind === 'subgrid' || model.kind === 'associate' ? sendSubgridAccessDenied : sendAccessDenied)(res);
      } else if (refusesViewLink(model, view, secure, context)) {
        sendRefusedViewLink(res, { model, view, context, url });
      } else {
        span?.set({ rowCount: data.Records?.length ?? 0, itemCount: data.ItemCount, moreRecords: data.MoreRecords });
        sendJson(res, 200, data);
      }
      return true;
    }
    if (normalized === 'entity-grid-update-entity') {
      // A list dataset code component's record save, the captured body { Id, EntityName, Attributes }.
      // The platform scopes it by its own session state; Mirage's dataset host also sends the list's signed
      // configuration, and only a grid signed for the dataset host is accepted.
      const secure = unprotectConfiguration(body.base64SecureConfiguration);
      if (canonical(secure.w) !== websiteId || secure.t !== 'list' || !secure.pcf)
        fail('Invalid_Request', 403, 'Invalid_Request');
      const model = modelFor(secure, context);
      const view =
        model.views.find((candidate) => canonical(candidate.id) === canonical(secure.view)) ?? model.views[0];
      // Only the bound view's own layout columns (not link-entity columns) are written (pcf-grid-query.mjs).
      const columns = new Set(
        (view?.fields ?? []).map((cell) => cell.name).filter((name) => !String(name).includes('.')),
      );
      const { id, values } = pcfGridUpdate(body, {
        entity: model.entity,
        fields: entityFields(context.metadata, model.entity),
        columns,
        idColumn: model.idColumn,
        invalid: () => fail('Invalid_Request', 400, 'Invalid_Request'),
      });
      // The record must be one the visitor's bound view lists (its filters, the list's record filters and the read
      // grant), re-read through the grid query itself.
      const visible = await executeGridQuery(
        model,
        {
          page: 1,
          pageSize: 1,
          pcfFilter: `<filter><condition attribute="${model.idColumn}" operator="eq" value="${id}"/></filter>`,
        },
        { ...context, secure },
      );
      if (visible.accessDenied || visible.rows.length !== 1) fail('Invalid_Request', 403, 'Invalid_Request');
      await context.change(() => pcfRecordUpdate(context, model.entity, id, values));
      // The answer is the serialized Entity of the update: the written columns and the key.
      sendJson(res, 200, {
        LogicalName: model.entity,
        Id: id,
        Attributes: [
          ...Object.entries(values).map(([Key, Value]) => ({ Key, Value })),
          { Key: model.idColumn, Value: id },
        ],
        EntityState: 0,
        FormattedValues: [],
        RelatedEntities: [],
        RowVersion: null,
        KeyAttributes: [],
        HasLazyFileAttribute: false,
        LazyFileAttributeKey: null,
        LazyFileAttributeValue: null,
        LazyFileSizeAttributeKey: null,
        LazyFileSizeAttributeValue: 0,
        ExtensionData: null,
      });
      return true;
    }
    if (normalized === 'entity-grid-delete') {
      // A form action bar posts { entityReference: { LogicalName, Id } }; grids post the reference itself;
      // a modern list posts { EntityReference } (recorded 2026-12-24, two runs).
      const reference = body.entityReference ?? body.EntityReference ?? body;
      const entity = reference.LogicalName ?? reference.logicalName;
      const id = reference.Id ?? reference.id;
      if (!safeName(entity) || !GUID.test(String(id ?? ''))) fail('Invalid_Request', 400, 'Invalid_Request');
      // The Delete of a list and of a subgrid.
      context = { ...context, identity: throughGridOrBasicForm(context.identity, entity) };
      // A form subgrid delete must name its declared grid; plain list and form
      // deletes rely on the table permission of the current persona.
      if (body.base64SecureConfiguration) {
        const secure = unprotectConfiguration(body.base64SecureConfiguration);
        if (secure.t === 'subgrid') {
          await withPortalRefusal(DELETE_PERMISSION, () =>
            context.change(() =>
              deletePortalSubgridRecord(
                secure.kind,
                secure.form,
                secure.grid,
                id,
                { parentId: secure.parent, stepId: secure.step },
                {
                  portal: context.portal,
                  store: context.store,
                  schemas: context.schemas,
                  identity: context.identity,
                  readProvider: context.readProvider,
                  writeProvider: { delete: (table, rowId) => writeOperation(context, 'delete', table, rowId) },
                },
              ),
            ),
          );
          res.writeHead(204);
          res.end();
          return true;
        }
      }
      await withPortalRefusal(DELETE_PERMISSION, () =>
        context.change(() => writeOperation(context, 'delete', entity, id)),
      );
      res.writeHead(204);
      res.end();
      return true;
    }
    if (Object.hasOwn(RECORD_ACTION_ROUTES, normalized)) {
      await runRecordActionService(RECORD_ACTION_ROUTES[normalized], body, context);
      res.writeHead(204);
      res.end();
      return true;
    }
    if (normalized === 'action-deactivate' || normalized === 'action-activate') {
      // A form action bar posts { entityReference: { LogicalName, Id } }; grids post the reference itself.
      const reference = body.entityReference ?? body;
      const entity = reference.LogicalName ?? reference.logicalName;
      const id = reference.Id ?? reference.id;
      if (!safeName(entity) || !GUID.test(String(id ?? ''))) fail('Invalid_Request', 400, 'Invalid_Request');
      const state = normalized === 'action-deactivate' ? 1 : 0;
      // The Deactivate of a list and of a subgrid; Activate was not recorded without a sign-in.
      if (state) context = { ...context, identity: throughGridOrBasicForm(context.identity, entity) };
      // The table's own state/status pair (solution metadata or the store's field definitions), then the standard 1/2 defaults.
      const resolved = nativeActionStateValues(entity, state ? 'deactivate' : 'activate', {
        metadata: context.metadata,
        store: context.store,
      });
      await withPortalRefusal(APPROPRIATE_PERMISSIONS, () =>
        context.change(() =>
          writeOperation(context, 'update', entity, id, {
            statecode: state,
            statuscode: resolved?.statuscode ?? defaultStatus(context.metadata, entity, state),
          }),
        ),
      );
      res.writeHead(204);
      res.end();
      return true;
    }
    if (normalized === 'entity-lookup-associate' || normalized === 'entity-grid-disassociate') {
      const target = body.Target ?? body.target ?? {};
      const relationship = body.Relationship ?? body.relationship ?? {};
      const related = body.RelatedEntities ?? body.relatedEntities ?? [];
      if (
        !safeName(target.LogicalName) ||
        !GUID.test(String(target.Id ?? '')) ||
        !Array.isArray(related) ||
        !related.length ||
        !related.every((entry) => GUID.test(String(entry?.Id ?? '')))
      )
        fail('Invalid_Request', 400, 'Invalid_Request');
      const mapping = mappingFor(context.store, target.LogicalName);
      const navigation = Object.entries(mapping.relationships ?? {}).find(
        ([name, rel]) => rel.many && (name === relationship.SchemaName || rel.schemaName === relationship.SchemaName),
      );
      if (!navigation) fail('Missing_Permissions_For_Operation_Exception', 403, 'RelationshipNotMapped');
      // Every entry is read before the first write: a malformed one changes nothing.
      const ids = related.map((entry) => String(entry?.Id ?? ''));
      if (!ids.every((id) => GUID.test(id))) fail('Invalid_Request', 400, 'Invalid_Request');
      await context.change(() =>
        changeRelatedRecords(context, {
          associate: normalized === 'entity-lookup-associate',
          target,
          mapping,
          navigation,
          ids,
        }),
      );
      res.writeHead(204);
      res.end();
      return true;
    }
    if (/^download-as-(csv|excel)$/.test(normalized)) {
      const secure = unprotectConfiguration(body.base64SecureConfiguration);
      if (canonical(secure.w) !== websiteId) fail('Invalid_Request', 403, 'Invalid_Request');
      const model = modelFor(secure, context);
      if (await hidesParent(model, secure, context)) return (sendAccessDenied(res), true);
      // ADX downloads ignore the request's page and pageSize: page 1 of up to
      // Grid/Download/MaximumResults records (default 5000), read in 5000-record fetch pages.
      const maximum = Math.max(
        1,
        Math.floor(Number(siteSetting(context.portal, 'Grid/Download/MaximumResults')) || 5000),
      );
      const format = normalized === 'download-as-excel' ? 'excel' : 'csv';
      const records = [];
      let page = 1;
      while (records.length < maximum) {
        let data;
        try {
          data = await gridData(
            model,
            { ...body, page, pageSize: Math.min(maximum, 5000), allowLargePages: true, download: format },
            { ...context, secure, reportUncheckedRead: uncheckedReadReport(context, url) },
          );
        } catch (error) {
          // Not recorded: too many joins answer as the data request of the same grid. Another failure keeps its answer.
          if (passesLinkLimit(error) && sendGridFailure(res, error, { secure, context, url })) return true;
          throw error;
        }
        if (data.AccessDenied) {
          sendAccessDenied(res);
          return true;
        }
        records.push(...(data.Records ?? []));
        if (!data.MoreRecords || !data.Records?.length) break;
        page++;
      }
      const columns = (Array.isArray(body.columns) ? body.columns : []).filter(
        (column) => column?.LogicalName && column.Type !== 1 && column.Type !== 2,
      );
      const table = downloadTable(records.slice(0, maximum), columns, { format, context, model });
      if (format === 'csv')
        reportMovedColumns(table, { entity: model.entity, view: gridView(model, body, secure) }, context, url);
      const key = randomUUID();
      const downloads = downloadsOf(context);
      downloads.set(key, exportFile(table, { format, viewName: body.viewName, owner: exportOwner(req, context) }));
      if (downloads.size > 50) downloads.delete(downloads.keys().next().value);
      sendJson(res, 200, { success: true, sessionKey: key });
      return true;
    }
    if (normalized === 'execute-workflow') {
      try {
        if (executeWorkflowAccess(context) === 'any-on-demand') await runHostedWorkflow(body, context);
        else await runListedWorkflow(body, context, { websiteId, path: url.pathname });
      } catch (error) {
        if (error?.code !== 'WorkflowRecordNotFound') throw error;
        sendWorkflowRecordNotFound(res, error.message);
        return true;
      }
      res.writeHead(204, PAGE_HEADERS);
      res.end();
      return true;
    }
    return false;
  } catch (error) {
    span?.fail(error);
    if (error.portalRefusal) sendPortalRefusal(res, url, context, error);
    else if (error.code === NOT_A_SCRIPT_REQUEST) {
      res[HTTP_ERROR] = { code: error.code, message: error.message };
      sendPlatformError(req, res, context);
    } else sendError(res, error);
    return true;
  }
}
