// The values of a site's observed block that change nothing. Values are validated by observedConfig
// (lib/project-config.mjs).
import { replacingObserved } from './merge-settings.mjs';

/**
 * The behaviour Mirage has without the setting, for each value that states that behaviour. A choice with one value
 * only turns something on, and observed.bootstrapStylesheet has no fixed default: the export decides.
 */
const DEFAULTS = {
  anonymousDataAccess: 'allowed',
  azureFileResponse: 'hosted',
  confirmationLinkReuse: 'one-time',
  contentDeliveryNetwork: 'disabled',
  customErrors: 'enabled',
  dataverseBulkTargetType: 'required',
  dataverseChoiceCursor: 'value',
  dataverseErrorStacks: 'diagnostic',
  dataverseExpandLimit: 'joined',
  defaultContentSecurityPolicy: 'none',
  executeWorkflowAccess: 'list-action',
  fetchAllWithoutFilter: 'sql-error',
  fetchLinkBudgetError: 'documented',
  gridDisableSorting: 'honoured',
  hostDirectories: 'host-answers',
  knowledgeEntitiesContentAccess: 'filtered',
  legacyJqueryUiScript: 'empty',
  liquidDecimalStringMultiply: 'convert',
  liquidEditableMetadata: 'minimal',
  liquidEscapeOnce: 'dotliquid',
  liquidFetchXmlLinkTypes: 'portal-classic',
  liquidFilterErrors: 'observed',
  liquidFilterRegistration: 'observed',
  liquidHtmlSafeInput: 'excluded',
  liquidHtmlVoidSerialization: 'html',
  liquidMissingData: 'diagnostic',
  liquidObjectCompatibility: 'dotliquid',
  liquidPathAndQueryFragment: 'query',
  liquidRelativeQueryResolution: 'root',
  liquidRuntimeCompatibility: 'dotliquid',
  liquidServiceTags: 'observed',
  liquidStripHtmlScriptText: 'remove',
  liquidTimesDispatch: 'observed',
  listODataFeeds: 'removed',
  loginPath: '/SignIn',
  modalLoadOrdering: 'ready',
  nativeFormTransport: 'postback',
  nativeNumberCultures: 'captured',
  odataGlobalGrantParentPaths: 'unbound',
  odataPermissionQueryPipeline: 'modeled',
  pageErrorPresentation: 'generic-error',
  portalFetchXmlAuthoring: 'portal-classic',
  powerBiOutput: 'placeholder',
  powerPagesFlowTriggerSchema: 'not-enforced',
  privateSiteAdmissionLifetime: 'application-cookie',
  recordFilterDelaySeconds: 0,
  redirect301: 'temporary',
  registrationDuplicateMessages: 'generic',
  requestValidation: 'aspnet-query',
  richTextEmptyValue: 'absent',
  richTextReadyEvent: 'absent',
  rollupCreateState: 'calculated',
  scriptNonceScope: 'proven',
  searchUnpublishedPages: 'excluded',
  serverLogicResponse: 'hosted',
  servicesAbout: 'status-page',
  sharePointIntegration: 'storage',
  siteMarkerRedirect: 'null-reference',
  siteUserGenerativeAi: 'enabled',
  siteVisibility: 'public',
  subgridLabelMarkup: 'sanitized',
  tablePermissionQueryPipeline: 'row-filtered',
  webApiAntiForgery: 'decryption-401',
  webApiApply: 'rows-only',
  webApiCdsErrorCode: 'cdscode',
  webApiCdsErrorMessage: 'Common Data Service error occurred.',
  webApiCollectionUnlink: 'navigation',
  webApiEntityDefinitions: 'refused',
  webApiErrorDetails: 'odata-wrapper',
  webApiErrorStacks: 'diagnostic',
  webApiFetchJoinFields: 'structural',
  webApiFetchXmlLinkTypes: 'portal-classic',
  webApiFieldListCase: 'exact',
  webApiFileDownload: 'portal-range',
  webApiInnerError: 'all-errors',
  webApiInvalidDate: 'crm-minimum',
  webApiLookupFields: 'explicit-wire',
  webApiMemberReads: 'refused',
  webApiNavigationListing: 'by-name',
  webApiReadResponse: 'jsonnet-indented',
  webApiReferenceErrors: 'unexpected',
  webApiRequestBody: 'strict',
  webApiTwoDigitYearMax: 2049,
  webApiWildcard: 'enforced',
  webApiWriteHeaders: 'ignored',
  webApiWriteResponse: 'portal-empty-204',
  webFileMimeCharset: 'source',
  webTemplateResponseNewline: 'crlf',
};

/** The behaviour in force: the site's observed value, else Mirage's default. */
export const observedValue = (observed, key) => observed?.[key] ?? DEFAULTS[key];

/**
 * The default of earlier versions, for each setting whose default is now the recorded answer: a project that states it
 * keeps it, and one finding names the answer of the recorded sites.
 */
const FORMER_DEFAULTS = {
  azureFileResponse: 'local',
  contactScopeUnboundCreate: 'contact-required',
  dataverseExpandLimit: 'root',
  fetchAllWithoutFilter: 'modeled',
  liquidDecimalStringMultiply: 'dotliquid',
  liquidFilterErrors: 'dotliquid',
  liquidFilterRegistration: 'dotliquid',
  liquidHtmlVoidSerialization: 'dotliquid',
  liquidPathAndQueryFragment: 'uri',
  liquidRelativeQueryResolution: 'preserve',
  liquidServiceTags: 'dotliquid',
  liquidTimesDispatch: 'dotliquid',
  pageErrorPresentation: 'diagnostic',
  portalFetchXmlAuthoring: 'local',
  powerPagesFlowTriggerSchema: 'enforced',
  redirect301: 'configured',
  serverLogicResponse: 'local',
  siteMarkerRedirect: 'resolve',
  webApiApply: 'local',
  webApiErrorDetails: 'diagnostic',
  webApiFieldListCase: 'local',
  webApiFileDownload: 'local',
  webApiInvalidDate: 'invalid-format',
  webApiNavigationListing: 'local',
  webApiReadResponse: 'local',
  webApiReferenceErrors: 'dataverse',
  webApiWriteHeaders: 'local',
  webApiWriteResponse: 'local',
  webFileMimeCharset: 'utf8',
  webTemplateResponseNewline: 'none',
};

/**
 * Settings that Mirage accepts, so that an existing configuration still starts, and does not read: no recorded site
 * differs. Each names what Mirage does instead, whatever the value.
 */
const WITHOUT_EFFECT = {
  liquidFetchErrorMessage:
    'a failed Liquid query prints the text of the portal, and the finding liquid-fetchxml-error has the reason',
  liquidFetchExecution: 'a Liquid query runs when the page first reads its results',
  liquidFetchTop: 'a query that a page or a client sends loses its top',
  modalFormShell: 'the modal route without a form answers an empty document',
  modalFormWebsite: 'the modal route accepts every website segment',
  portalFetchTextInequality: 'a text inequality includes rows without a value',
  webApiCountSegment: 'the portal Web API refuses /$count on a table with a column list',
  webApiDateParsing: 'the portal Web API reads the month first in a date such as 7/8/2025',
  webApiFetchAllAttributes: 'the portal Web API refuses <all-attributes/> on a table with a column list',
  webApiFetchNameAttributes: 'the portal Web API ignores a name column in the attributes of the queried table',
  webApiMutationPermissionText: 'the refusal of a create, update or delete names the table as recorded',
};

// observed.corsPages and the content delivery network model (web-file-cdn.mjs) act only on a site stated as public.
const readsPublicSite = ({ corsPages, contentDeliveryNetwork = DEFAULTS.contentDeliveryNetwork }) =>
  Boolean(corsPages) || contentDeliveryNetwork !== DEFAULTS.contentDeliveryNetwork;

/** Why an observed value can be removed; empty when it cannot. */
function redundancy(key, value, observed) {
  if (Object.hasOwn(WITHOUT_EFFECT, key))
    return `changes nothing: on every site ${WITHOUT_EFFECT[key]}. Delete this setting.`;
  if (!Object.hasOwn(DEFAULTS, key) || DEFAULTS[key] !== value) return '';
  if (key === 'siteVisibility' && readsPublicSite(observed)) return '';
  if (replacingObserved(observed).includes(key)) return '';
  return 'is the default: Mirage behaves the same without it.';
}

// The default follows the recorded state only, so no one value states it.
const RECORDED_STATES = {
  contactScopeUnboundCreate: '"admit" for the recorded rights of the permission',
};
const recordedAnswer = (key) => RECORDED_STATES[key] ?? `"${DEFAULTS[key]}"`;

const statesFormerDefault = (key, value) =>
  Object.hasOwn(FORMER_DEFAULTS, key) && FORMER_DEFAULTS[key] === value && DEFAULTS[key] !== value;

/** One information finding for each observed value that can be removed or that states the default of earlier versions. */
export function observedRedundancies(observed) {
  return Object.entries(observed ?? {}).flatMap(([setting, value]) => {
    const finding = (code, text) => [
      { code, severity: 'info', setting, value, message: `observed.${setting} "${value}" ${text}` },
    ];
    if (statesFormerDefault(setting, value))
      return finding(
        'OBSERVED_VALUE_FORMER_DEFAULT',
        `is the default of earlier versions. The recorded sites answer ${recordedAnswer(setting)}, which is the default now. Remove the line, unless you saw "${value}" on your own site.`,
      );
    const reason = redundancy(setting, value, observed);
    return reason ? finding('OBSERVED_VALUE_REDUNDANT', reason) : [];
  });
}
