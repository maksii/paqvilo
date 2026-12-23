// What a site's observed block says besides its values: the evidence behind each setting and the values that change
// nothing. Values are validated by observedConfig (lib/project-config.mjs).

/**
 * The behaviour Mirage has without the setting, for each value that states that behaviour. A choice with one value
 * only turns something on, and observed.bootstrapStylesheet has no fixed default: the export decides.
 */
const DEFAULTS = {
  anonymousDataAccess: 'allowed',
  azureFileResponse: 'local',
  confirmationLinkReuse: 'one-time',
  contactScopeUnboundCreate: 'contact-required',
  contentDeliveryNetwork: 'disabled',
  customErrors: 'enabled',
  dataverseBulkTargetType: 'required',
  dataverseChoiceCursor: 'value',
  dataverseErrorStacks: 'diagnostic',
  dataverseExpandLimit: 'root',
  defaultContentSecurityPolicy: 'none',
  executeWorkflowAccess: 'list-action',
  fetchAllWithoutFilter: 'modeled',
  fetchLinkBudgetError: 'documented',
  formSubmissionErrorMarkup: 'inline',
  gridDisableSorting: 'honoured',
  hostDirectories: 'host-answers',
  knowledgeEntitiesContentAccess: 'filtered',
  legacyJqueryUiScript: 'empty',
  liquidDecimalStringMultiply: 'dotliquid',
  liquidEditableMetadata: 'minimal',
  liquidEscapeOnce: 'dotliquid',
  liquidFetchErrorMessage: 'diagnostic',
  liquidFetchExecution: 'eager',
  liquidFetchRights: 'read-only',
  liquidFetchXmlLinkTypes: 'portal-classic',
  liquidFilterErrors: 'dotliquid',
  liquidFilterRegistration: 'dotliquid',
  liquidHtmlSafeInput: 'excluded',
  liquidHtmlVoidSerialization: 'dotliquid',
  liquidMissingData: 'diagnostic',
  liquidObjectCompatibility: 'dotliquid',
  liquidPathAndQueryFragment: 'uri',
  liquidRelativeQueryResolution: 'preserve',
  liquidRuntimeCompatibility: 'dotliquid',
  liquidServiceTags: 'dotliquid',
  liquidStripHtmlScriptText: 'remove',
  liquidTimesDispatch: 'dotliquid',
  listODataFeeds: 'removed',
  loginPath: '/signin',
  modalFormWebsite: 'exported-or-zero',
  modalLoadOrdering: 'ready',
  nativeFormTransport: 'postback',
  nativeNumberCultures: 'captured',
  odataGlobalGrantParentPaths: 'unbound',
  odataPermissionQueryPipeline: 'modeled',
  pageErrorPresentation: 'diagnostic',
  parentScopeUnboundCreate: 'parent-required',
  powerBiOutput: 'placeholder',
  powerPagesFlowTriggerSchema: 'enforced',
  privateSiteAdmissionLifetime: 'application-cookie',
  redirect301: 'configured',
  registrationDuplicateMessages: 'generic',
  requestValidation: 'aspnet-query',
  richTextEmptyValue: 'absent',
  rollupCreateState: 'calculated',
  scriptNonceScope: 'proven',
  searchUnpublishedPages: 'excluded',
  serverLogicResponse: 'local',
  servicesAbout: 'status-page',
  sharePointIntegration: 'storage',
  siteMarkerRedirect: 'resolve',
  siteUserGenerativeAi: 'enabled',
  siteVisibility: 'public',
  subgridLabelMarkup: 'sanitized',
  tablePermissionOrphans: 'closed',
  tablePermissionQueryPipeline: 'row-filtered',
  webApiAntiForgery: 'decryption-401',
  webApiCdsErrorCode: 'cdscode',
  webApiCdsErrorMessage: 'Common Data Service error occurred.',
  webApiCollectionUnlink: 'navigation',
  webApiCountSegment: 'count',
  webApiDateParsing: 'iso',
  webApiEntityDefinitions: 'refused',
  webApiErrorDetails: 'diagnostic',
  webApiErrorStacks: 'diagnostic',
  webApiFetchJoinFields: 'structural',
  webApiFetchNameAttributes: 'checked',
  webApiFetchXmlLinkTypes: 'portal-classic',
  webApiInnerError: 'dataverse-errors',
  webApiInvalidDate: 'invalid-format',
  webApiLookupFields: 'explicit-wire',
  webApiMemberReads: 'refused',
  webApiReadResponse: 'local',
  webApiReferenceErrors: 'dataverse',
  webApiRequestBody: 'strict',
  webApiTwoDigitYearMax: 2049,
  webApiWildcard: 'enforced',
  webApiWriteHeaders: 'local',
  webApiWriteResponse: 'local',
  webFileMimeCharset: 'utf8',
  webTemplateResponseNewline: 'none',
};

// Accepted for existing configurations: every query already behaves this way.
const WITHOUT_EFFECT = { portalFetchTextInequality: 'include-explicit-null' };

const isMap = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const trimmed = (value) => (typeof value === 'string' ? value.trim() : '');
const needsEvidence = (label, keys) =>
  new Error(`${label}.evidence must name the observation behind ${keys.join(', ')}`);

/** The evidence of one observed setting: its own entry, or the one text given for the whole block. */
export function evidenceFor(observed, key) {
  const evidence = observed?.evidence;
  return typeof evidence === 'string' ? evidence : (evidence?.[key] ?? null);
}

/**
 * The evidence to keep for the accepted settings of an observed block: one text for all of them, or a mapping with a
 * text for each. A mapping may not name a setting the block does not have.
 */
/* NOSONAR: the authored form is kept, a text or a mapping */ export function normalizeObservedEvidence(
  block,
  observed,
  label,
) {
  const keys = Object.keys(observed);
  const { evidence } = block;
  if (!isMap(evidence)) {
    if (!trimmed(evidence)) throw needsEvidence(label, keys);
    return trimmed(evidence);
  }
  for (const key of Object.keys(evidence))
    if (key === 'evidence' || !Object.hasOwn(block, key))
      throw new Error(`${label}.evidence.${key} names no setting of ${label}`);
  const missing = keys.filter((key) => !trimmed(evidence[key]));
  if (missing.length) throw needsEvidence(label, missing);
  return Object.fromEntries(keys.map((key) => [key, evidence[key].trim()]));
}

// observed.corsPages and the content delivery network model (web-file-cdn.mjs) act only on a site stated as public.
const readsPublicSite = ({ corsPages, contentDeliveryNetwork = DEFAULTS.contentDeliveryNetwork }) =>
  Boolean(corsPages) || contentDeliveryNetwork !== DEFAULTS.contentDeliveryNetwork;

/** Why an observed value can be removed; empty when it cannot. */
function redundancy(key, value, observed) {
  if (Object.hasOwn(WITHOUT_EFFECT, key) && WITHOUT_EFFECT[key] === value)
    return 'changes nothing: Mirage always behaves this way.';
  if (!Object.hasOwn(DEFAULTS, key) || DEFAULTS[key] !== value) return '';
  if (key === 'siteVisibility' && readsPublicSite(observed)) return '';
  return 'is the default: Mirage behaves the same without it, unless it overrides defaults.mirage.observed.';
}

/** One information finding for each observed value that can be removed. */
export function observedRedundancies(observed) {
  return Object.entries(observed ?? {}).flatMap(([setting, value]) => {
    const reason = redundancy(setting, value, observed);
    if (!reason) return [];
    return [
      {
        code: 'OBSERVED_VALUE_REDUNDANT',
        severity: 'info',
        setting,
        value,
        message: `observed.${setting} "${value}" ${reason}`,
      },
    ];
  });
}
