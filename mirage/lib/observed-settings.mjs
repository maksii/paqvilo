// The values of a site's observed block that change nothing. Values are validated by observedConfig
// (lib/project-config.mjs).
import { replacingObserved } from './merge-settings.mjs';
import { inheritingProfiles, observedPlace, observedProfileOf, repeatedObserved } from './observed-profiles.mjs';
import { factOfSetting, GENERAL_DEFAULTS, selectedBy } from './platform-facts.mjs';
import { inferredDefault, knownFact } from './portal-facts.mjs';

/**
 * The behaviour Mirage has without the setting, for each value that states that behaviour. A choice with one value
 * only turns something on. observed.bootstrapStylesheet has no fixed default: the export decides
 * (observed-export-findings.mjs). Nor have the settings whose default a platform fact selects (portalObserved).
 */
const DEFAULTS = {
  anonymousDataAccess: 'allowed',
  confirmationLinkReuse: 'one-time',
  contentDeliveryNetwork: 'disabled',
  customErrors: 'enabled',
  dataverseBulkTargetType: 'required',
  dataverseChoiceCursor: 'value',
  dataverseErrorStacks: 'diagnostic',
  defaultContentSecurityPolicy: 'none',
  executeWorkflowAccess: 'list-action',
  fetchLinkBudgetError: 'documented',
  gridDisableSorting: 'honoured',
  hostDirectories: 'host-answers',
  knowledgeEntitiesContentAccess: 'filtered',
  legacyJqueryUiScript: 'empty',
  liquidEditableMetadata: 'minimal',
  liquidEscapeOnce: 'dotliquid',
  liquidFetchXmlLinkTypes: 'portal-classic',
  liquidHtmlSafeInput: 'excluded',
  liquidMissingData: 'diagnostic',
  liquidObjectCompatibility: 'dotliquid',
  liquidRuntimeCompatibility: 'dotliquid',
  liquidStripHtmlScriptText: 'remove',
  listODataFeeds: 'removed',
  loginPath: '/SignIn',
  modalLoadOrdering: 'ready',
  nativeFormTransport: 'postback',
  nativeNumberCultures: 'captured',
  odataGlobalGrantParentPaths: 'unbound',
  odataPermissionQueryPipeline: 'modeled',
  pageControlListMobileView: 'scroll',
  powerBiOutput: 'placeholder',
  privateSiteAdmissionLifetime: 'application-cookie',
  recordFilterDelaySeconds: 0,
  registrationDuplicateMessages: 'generic',
  requestValidation: 'aspnet-query',
  richTextEmptyValue: 'absent',
  richTextReadyEvent: 'absent',
  rollupCreateState: 'calculated',
  scriptNonceScope: 'proven',
  searchUnpublishedPages: 'excluded',
  servicesAbout: 'status-page',
  sharePointIntegration: 'storage',
  siteUserGenerativeAi: 'enabled',
  siteVisibility: 'public',
  subgridLabelMarkup: 'sanitized',
  tablePermissionQueryPipeline: 'row-filtered',
  webApiAntiForgery: 'decryption-401',
  webApiCdsErrorCode: 'cdscode',
  webApiCdsErrorMessage: 'Common Data Service error occurred.',
  webApiCollectionUnlink: 'navigation',
  webApiEntityDefinitions: 'refused',
  webApiErrorStacks: 'diagnostic',
  webApiFetchJoinFields: 'structural',
  webApiFetchXmlLinkTypes: 'portal-classic',
  webApiInnerError: 'all-errors',
  webApiLookupFields: 'explicit-wire',
  webApiMemberReads: 'refused',
  webApiRequestBody: 'strict',
  webApiTwoDigitYearMax: 2049,
  webApiWildcard: 'enforced',
  webApiWriteResponse: 'portal-empty-204',
  ...GENERAL_DEFAULTS,
};

/** The behaviour in force: the site's observed value, else Mirage's default. */
export const observedValue = (observed, key) => observed?.[key] ?? DEFAULTS[key];

// What a known fact of the portal selects for a setting; undefined when the fact is only assumed.
const selectedDefault = (portal, key) => {
  const fact = factOfSetting(key);
  return selectedBy(fact, knownFact(portal, fact))[key]?.value;
};
/** The behaviour in force for a setting whose default a platform fact selects: the observed value of the site wins. */
export const portalObserved = (portal, key) => portal.observed?.[key] ?? selectedDefault(portal, key) ?? DEFAULTS[key];

// observed.corsPages and the content delivery network model (web-file-cdn.mjs) act only on a site stated as public.
export const readsPublicSite = ({ corsPages, contentDeliveryNetwork = DEFAULTS.contentDeliveryNetwork }) =>
  Boolean(corsPages) || contentDeliveryNetwork !== DEFAULTS.contentDeliveryNetwork;

/** The value of a setting on `portal` with these observed settings, also when a default that Mirage infers applies. */
export const effectiveObserved = (portal, observed, key) =>
  portalObserved({ ...portal, observed }, key) ?? inferredDefault(portal, key);

export const FACT_NAMES = {
  dataModel: 'data model',
  authorizationModel: 'authorization model',
  bootstrapVersion: 'Bootstrap version',
};

/** Why an observed value can be removed; empty when it cannot. */
function redundancy(key, value, observed, portal) {
  const fact = factOfSetting(key);
  if (fact && !portal) return '';
  const selected = fact && selectedDefault(portal, key);
  if (selected) {
    if (selected !== value || replacingObserved(observed).includes(key)) return '';
    return `is the default that the ${FACT_NAMES[fact]} of this portal selects: Mirage behaves the same without it.`;
  }
  if (!Object.hasOwn(DEFAULTS, key) || DEFAULTS[key] !== value) return '';
  // Another deployment profile that takes this value can need the statement, also while it is not active.
  if (key === 'siteVisibility') {
    const all = [observed, ...inheritingProfiles(observed, key).map((entry) => entry.observed)];
    if (all.some(readsPublicSite)) return '';
  }
  if (replacingObserved(observed).includes(key)) return '';
  return 'is the default: Mirage behaves the same without it.';
}

/**
 * One information finding for each observed value that can be removed.
 * A setting whose default a platform fact selects is compared with the default of `portal`, and only with a portal.
 */
export function observedRedundancies(observed, portal) {
  const findings = Object.entries(observed ?? {}).flatMap(([setting, value]) => {
    const profile = observedProfileOf(observed, setting);
    const reason = redundancy(setting, value, observed, portal);
    if (!reason) return [];
    const message = `${observedPlace(observed, setting)} "${value}" ${reason}`;
    return [redundantFinding({ setting, value, profile }, message)];
  });
  const reported = new Set(findings.map(({ setting, profile }) => `${profile}/${setting}`));
  const repeated = repeatedObserved(observed)
    .filter(({ setting, profile }) => !reported.has(`${profile}/${setting}`))
    .map((entry) =>
      redundantFinding(
        entry,
        `observed.profiles.${entry.profile}.${entry.setting} changes nothing: the site or a profile that ${entry.profile} extends has the same value. Delete this setting.`,
      ),
    );
  return [...findings, ...repeated];
}

const redundantFinding = ({ setting, value, profile }, message) => ({
  code: 'OBSERVED_VALUE_REDUNDANT',
  severity: 'info',
  setting,
  value,
  ...(profile === null ? {} : { profile }),
  message,
});
