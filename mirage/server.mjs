import { emptyBootstrapFiles } from './lib/page-stylesheets.mjs';
import { observedChanges, observedFindings } from './lib/observed-export-findings.mjs';
import { declaredFacts, platformFact } from './lib/platform-facts.mjs';
import { platformFactsReport } from './lib/portal-facts.mjs';
import { requireRuntimeSources, selectsConfiguration } from './lib/required-argument.mjs';
import { assertKnownOptions } from './lib/known-options.mjs';
import { assertPortalEntries, SIMULATOR_OPTIONS } from './lib/runtime-option-names.mjs';
import { abortable, assertSignal, firstSignal, startSignal, throwIfAborted } from './lib/start-signal.mjs';
import { recordStart } from './lib/start-writes.mjs';
import { trailingParenthesized } from './lib/trailing-parenthesized.mjs';
import {
  dataverseEnvironmentValue,
  liveDataverseSettings as composeLiveDataverseSettings,
} from './lib/live-dataverse-settings.mjs';
import { inspectionSummary } from '../lense/inspection-summary.mjs';
import { createRecordCapabilitiesSummary } from './lib/record-capabilities-summary.mjs';
import { statusResponseChunks } from './lib/status-response.mjs';
import {
  createRuntimeAdminRouter,
  answerAdminAsset,
  diagnosticsByCode,
  diagnosticsOfTrace,
  mirrorHead,
  queryFlag,
  adminEndpointNotFound,
} from './lib/runtime-admin.mjs';
import { boundedFinding, createDiagnosticLog, withSeverity } from './lib/runtime-diagnostics.mjs';
import { adminRefusal, adminVerdict, answerCode, createAdminApi, isAdminApi } from './lib/admin-api.mjs';
import { hostnameOf } from './lib/dataverse-webhooks.mjs';
import { createDashboardRoutes, routes as DASHBOARD_ROUTES } from './lib/sim-dashboard-routes.mjs';
import { createPackRoutes, routes as PACK_ROUTES } from './lib/sim-pack-routes.mjs';
import { createPackState, createPackStateRoutes, routes as PACK_STATE_ROUTES } from './lib/pack-state.mjs';
import { identityOf } from './lib/object-identity.mjs';
import { recordPresetRules } from './lib/pack-rules.mjs';
import { recordPresetVersion } from './lib/preset-version.mjs';
import {
  createEnvironmentRoutes,
  environmentVariableTable as sharedEnvironmentVariableTable,
  applyEnvironmentOverrides,
  NO_DEPLOYMENT_PROFILES,
  profilesUnavailable,
  routes as ENVIRONMENT_ROUTES,
} from './lib/sim-environment-routes.mjs';
import { createTimeRoutes, routes as TIME_ROUTES } from './lib/sim-time-routes.mjs';
import { createSceneRoutes, SCENE_ROUTES } from './lib/sim-scene-routes.mjs';
import { createScenes } from './lib/scenes.mjs';
import { createSceneActor } from './lib/scene-actor.mjs';
import { createServerTime, hostClockOf, timeMethods } from './lib/time-control.mjs';
import { docsLinks } from './lib/docs-links.mjs';
import { persistentLevel, simulationSettings, simulationReport } from './lib/simulation-settings.mjs';
import { createSimulationPersistence } from './lib/simulation-persistence.mjs';
import { dataverseOrganizationId } from './lib/dataverse-organization.mjs';
import { inactiveDatasetPermissions, isDatasetPermission } from './lib/dataset-permissions.mjs';
import { datasetApplier } from './lib/dataset-apply.mjs';
import { DATASET_ERRORS } from './lib/dataset-error.mjs';
import { forgetDatasetPlugin, resetDatasetSlices } from './lib/dataset-slices.mjs';
import { isInOrder } from './lib/dataset-layers.mjs';
import { datasetApplied } from './lib/startup-dataset.mjs';
import { personaViews, profileDatasets } from './lib/startup-profiles.mjs';
import { refusedPersona } from './lib/startup-persona.mjs';
import { operationLayers, profileField } from './lib/operation-defaults.mjs';
import { activeRuleSwitches, chooseRules, installRuleSwitches } from './lib/rule-switches.mjs';
import { expectedKeys, nameChoices } from './lib/close-matches.mjs';
import { blobAccountsOf } from './lib/azure-blob-store.mjs';
import { companionOptions } from './lib/companion-options.mjs';
import { assertKnownNames } from './lib/known-names.mjs';
import { launchRuntimeCompanions } from './lib/runtime-companions.mjs';
import { settleRuntime } from './lib/companion-settle.mjs';
import { createOpenRequests, requestWaits, withOpenRequests } from './lib/open-requests.mjs';
import { closeOnce, startupStop } from './lib/runtime-shutdown.mjs';
import { underPlatformMessage } from './lib/plugin-operation-context.mjs';
import { applyRuleBatch, assertConfigurationIdentifier } from './lib/plugin-rule-batch.mjs';
import { stampSeededVersions } from './lib/dataverse-changes.mjs';
import { preserveDataOwnedTables, preserveOrganizationPresetSections } from './lib/organization-presets.mjs';
import { createModelDrivenRecordService } from './lib/dataverse-model-driven.mjs';
import { createModelDrivenWebApi } from './lib/dataverse-model-driven-webapi.mjs';
import { createStaffSessions, createStaffSessionHandler } from './lib/staff-session.mjs';
import { createDataverseAdmin } from './lib/dataverse-admin.mjs';
import { ATTACHMENT_COLUMNS } from './lib/dataverse-files.mjs';
import { DataError } from './lib/data-error.mjs';
import { runtimeSettings } from './lib/runtime-config.mjs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import http from './lib/node-builtins.mjs';
import { isDeepStrictEqual } from 'node:util';
import { gzipSync } from 'node:zlib';
import {
  validatePersonaCatalog,
  mergePersonaCatalogs,
  resolvePersonaCatalog,
  personaContactId,
  personaStartPath,
  publicPersonaReport,
} from './lib/persona-catalog.mjs';
import { identityProviderSettings, identityProviderAssets } from './lib/identity-provider-settings.mjs';
import { createLocalAccounts, rememberedBrowserCookieName } from './lib/local-accounts.mjs';
import { createLocalCaptcha } from './lib/local-captcha.mjs';
import { personaGroupSwitchUrl, showsAllPersonaGroups } from './lib/persona-search.mjs';
import { createPersonaContexts } from './lib/persona-contexts.mjs';
import { personaContextSettings } from './lib/persona-context-settings.mjs';
import { copyStateFiles, seedStateFile } from './lib/state-copy.mjs';
import { carryOver, carryOverDigest } from './lib/reset-carryover.mjs';
import { StateStorage } from './lib/state-storage.mjs';
import { stateOutputFilter } from './lib/state-output.mjs';
import { takeResetNote } from './lib/state-reset.mjs';
import { localStorageRoots } from './lib/storage-settings.mjs';
import { nativeRichTextReady } from './lib/richtext-readiness.mjs';
import { renderSettings } from './lib/render-settings.mjs';
import { createSetupHandler } from '../lense/setup/server.mjs';
import { parseExactJson, stringifyExactJson, isExactNumeric } from './lib/exact-numeric.mjs';
import { jsonChunks } from './lib/state-stream.mjs';
import {
  attachODataReaderDetails,
  attachODataJsonSource,
  odataInvalidJsonDetails,
} from './lib/webapi-error-details.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readLocalFile } from '../lense/local-file.mjs';
import {
  hasWebFileSource,
  readWebFileSource,
  webFileBlobKey,
  webFileModified,
  webFileSourceName,
  webFileSourcePaths,
} from './lib/web-file-source.mjs';
import { createWebFileCdn, observedCdn } from './lib/web-file-cdn.mjs';
import { realNow } from './lib/runtime-clock.mjs';
import { onProjectCodeFault } from './lib/project-code-watch.mjs';
import { packHandlerAnswer } from './lib/pack-handler-answer.mjs';
import { collectPackExport } from './lib/pack-exports.mjs';
import { checkedStepKeys } from './lib/plugin-step-names.mjs';
import { portalSourceLoss } from './lib/portal-source-loss.mjs';
import { PortalSourceCache } from './lib/portal-source-cache.mjs';
import { SourceChanges } from './lib/source-changes.mjs';
import { SourceIndexCache } from './lib/source-index-cache.mjs';
import { changedProjections, contentReloadMetadata, isWithin, onlyPortalPaths } from './lib/portal-content-reload.mjs';
import {
  createSolutionFingerprint,
  createSourcePublication,
  suppliedFilesDigest,
  suppliedWebFiles,
} from './lib/source-publication.mjs';
import { giveTurn } from './lib/cooperative.mjs';
import { packChangeNotice, watchPackFiles } from './lib/pack-change-notice.mjs';
import { deferredStateClaim, OWN_STATE_FOLDER, STATE_CLAIM } from './lib/state-file-claim.mjs';
import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { createRequire } from 'node:module';
import { AsyncLocalStorage } from 'node:async_hooks';
import { appInsightsAttributes } from './lib/app-insights.mjs';
import { AuditLog, auditQuery, auditText } from './lib/audit-log.mjs';
import { createPageCoverage } from './lib/page-coverage.mjs';
import {
  applyRuntimeIntent,
  assertRuntimeIntent,
  assertStateIntent,
  refuseLiveConnection,
} from './lib/runtime-intent.mjs';
import { watchSources } from './lib/source-watcher.mjs';
import { createSourceRetry, heldFileError, heldFiles } from '../lense/source-retry.mjs';
import { spellings } from './lib/path-spellings.mjs';
import {
  bothProfileKinds,
  resolveDeploymentProfiles,
  loadPortalProfile,
  pagesFilesOf,
  profileSelection,
  deploymentProfilesSummary,
  selectedPin,
  withCorrectedSolution,
  withDefinedVariables,
} from './lib/deployment-profiles.mjs';
import {
  CORRECTIONS_HEADER,
  correctionFindings,
  correctionsHeader,
  correctionsReport,
  correctionsStamp,
} from './lib/corrections-report.mjs';
import { correctContacts } from './lib/corrections-roles.mjs';
import { correctSharedSolution } from './lib/corrections-solution.mjs';
import { appliedSwitch, resolveCorrections, withCorrectionSwitch } from './lib/corrections-settings.mjs';
import { importProfiledPortal } from './lib/profiled-portal.mjs';
import { DataStore, emptyState } from './lib/data.mjs';
import { parseFetchXml } from './lib/fetchxml-engine.mjs';
import { normalizeMockLiquidRecord, normalizeMockLiquidFetchXml } from './lib/mock-records.mjs';
import { DATA_MODELS, normalizePortalPath, portalField } from './lib/importer.mjs';
import { pageTemplateInactive } from './lib/portal-records.mjs';
import {
  choiceColumnsOf,
  choiceTextRow,
  createPortalRenderer,
  renderShellResource,
  accountPageEdits,
  applyMarkupEdits,
  platformDocumentFragment,
  platformDocumentTags,
  shellComponent,
  shellTags,
  headStartFragment,
} from './lib/liquid.mjs';
import { formContentStyles } from './lib/form-head.mjs';
import { isReadLimit, unreportedFinding } from './lib/permission-limit.mjs';
import { emptyUnmappedLiquidFetchXml, observedLiquidEntityRead } from './lib/liquid-missing-data.mjs';
import { apiPathRefusal, pagePathRefusal, pageQueryRefusal } from './lib/page-request-validation.mjs';
import { longApiAddress, longApiAddressHeaders } from './lib/api-address-length.mjs';
import { observedPageErrorResponse, platformErrorDocument } from './lib/page-error-presentation.mjs';
import { importedPermissions, initialState } from './lib/bootstrap.mjs';
import { refreshReferencedTables } from './lib/referenced-tables.mjs';
import { permissionCopyFinding } from './lib/permission-copies.mjs';
import { assertLocalRoles } from './lib/local-permission-roles.mjs';
import { applyRoleEdit } from './lib/permission-role-edit.mjs';
import {
  assertPermissionList,
  assertPermissionShape,
  assertStatePermissions,
  statePermissionLists,
} from './lib/permission-shape.mjs';
import { configuredRules, permissionSections, restoreConfiguredRules } from './lib/permission-source.mjs';
import { addWebsiteCopies, replaceWebsiteCopies, websitePermissionState } from './lib/website-permission-copies.mjs';
import { contentPolicyDefaults as resolvePolicyDefaults } from './lib/content-policy-defaults.mjs';
import { withFileSourceMap, identityMapUrl } from '../lense/source-map.mjs';
import { runWithSourceDebugging } from './lib/source-debug.mjs';
import {
  refreshScriptProofLocations,
  scriptLineStarts,
  finalizePortalProvenance,
  platformFragment,
  joinRenderFragments,
  applyRenderEdits,
  nonceInjectedScripts,
  scriptNoncePendingAttribute,
  scriptNonceInjectedAttribute,
  applyScriptNonces,
  withPlatformTags,
  RENDER_INTERVAL_LIMIT,
} from './lib/render-provenance.mjs';
import { assetKind } from './lib/asset-type.mjs';
import {
  builtinPresets,
  compactBuiltinPresets,
  identifyPresetRows,
  listPresets,
  listRuntimePresets,
  presetChoices,
  resolvePreset,
} from './lib/presets.mjs';
import { cloneStateData, copyStateGraph } from './lib/state-clone.mjs';
import { untracked } from './lib/state-tracking.mjs';
import {
  applyPortalOverrides,
  bindPortalEnvironment,
  findPortalValue,
  mergePortalValues,
  portalOverrideEntries,
  removePortalValue,
  validatePortalOverrides,
} from './lib/portal-overrides.mjs';
import {
  attachmentExtension,
  namesDefaultStream,
  platformSettingEntries,
  validatePlatformOverrides,
} from './lib/platform-settings.mjs';
import { configurationPresetDiagnostics, discoverPacks, packModules } from './lib/preset-registry.mjs';
import {
  experimentPresets,
  experimentId,
  validateExperiment,
  validateExperimentPresets,
  applyExperiment,
  configurationPresetReport,
  configurationPresetCollisions,
} from './lib/experiment-presets.mjs';
import { inspectPage } from './lib/page-resources.mjs';
import { enrichReference } from './enrich-reference.mjs';
import {
  discoverSourceDependencies,
  injectRuntimeDependencies,
  injectRuntimeCompatibility,
  isHtmlDocument,
  LEGACY_JQUERY_UI_SCRIPT,
  emptyLegacyJqueryUi,
  runtimeCompatibilityEdits,
} from './lib/source-dependencies.mjs';
import { resolveLocalOverrides, injectLocalHead } from './lib/local-overrides.mjs';
import { withCapturedWebFiles } from './lib/captured-web-files.mjs';
import { BLOCKED_REPORT, createLocalResources, localResourceSettings } from './lib/local-resources.mjs';
import { platformStylesStatus, formStyleDiagnostics } from './lib/platform-styles.mjs';
import { LiveBridge, normalizeLiveRecord } from './lib/live.mjs';
import { AssetCache } from './lib/asset-cache.mjs';
import { capturePortalShell } from './lib/shell-capture.mjs';
import { hostedLogicName, hostedLogicQuery, hostedLogicText, serverLogicUnsupported } from './lib/server-logic.mjs';
import {
  assertOperationRole,
  assertServerLogicEnabled,
  assertServerLogicRole,
  assertServerLogicTimeout,
  runExportedServerLogic,
  awaitPortalFlowResponse,
  runExportedCloudFlow,
  importOperationWorkflows,
  organizationCustomApi,
  powerPagesFlowAnswer,
  powerPagesFlowPayload,
  workflowAnswers,
} from './lib/exported-operations.mjs';
import { createPortalAuthorization, portalAuthorizationModel } from './lib/portal-authorization.mjs';
import {
  changeOperationOverride,
  changeOperationOverrides,
  checkOperationOverrides,
} from './lib/operation-override-route.mjs';
import { createPortalDocumentService } from './lib/sharepoint-documents.mjs';
import { renderPortalSearchPage } from './lib/portal-search.mjs';
import {
  SEARCH_SUGGESTION_ANSWER,
  facetedSearchAnswer,
  isSearchSuggestionPath,
  searchServiceWebsite,
} from './lib/portal-search-faceted.mjs';
import { knowledgeArticleAccess } from './lib/content-access-levels.mjs';
import { NATIVE_STATE_ACTIONS, connectedCriterionFetchXml } from './lib/native-form-actions.mjs';
import {
  PORTAL_SEARCH_SUMMARY,
  PORTAL_SEARCH_SUMMARY_STREAM,
  readSummaryQuery,
  summaryStreamEvents,
  unansweredSummary,
  searchSummarySources,
  summarizeSearch,
} from './lib/portal-search-summary.mjs';
import { CHART_BUILDER_PATH, chartBuilderAnswer } from './lib/portal-chart-builder.mjs';
import {
  validateOperationOverrides,
  withField,
  operationPlaceholder,
  importSolutionOperationSources,
  withSolutionOperations,
} from './lib/operation-catalogue.mjs';
import {
  codeComponentMappings,
  importCodeComponents,
  pcfPlatformScripts,
  pcfWebResourceAsset,
  renderCodeComponent,
} from './lib/code-components.mjs';
import { pcfBuildLayers, pcfImportOptions, pcfPlatformLibraries } from './lib/pcf-sources.mjs';
import { componentRenderResult, serverFormFragment } from './lib/component-provenance.mjs';
import { signInPartTags } from './lib/sign-in-provenance.mjs';
import { mergeShellProfile } from './lib/shell-profile.mjs';
import { captureRichTextAssets } from './lib/richtext-assets.mjs';
import { captureObservedSnippetComposition } from './lib/observed-snippet-composition.mjs';
import { captureObservedStylesheets, resolveObservedStylesheet } from './lib/observed-stylesheets.mjs';
import { richTextImageFindings } from './lib/richtext-images.mjs';
import { resolveRichTextConfiguration, richTextConfigurationStatus } from './lib/richtext-config.mjs';
import { pageAccess, visitorAccess } from './lib/page-access.mjs';
import { createVisibleCounter } from './lib/visible-counts.mjs';
import { createPageClock } from './lib/page-clock.mjs';
import { answerPageCors } from './lib/page-cors.mjs';
import {
  CODE_SITE_MISSING_FILE_DOCUMENT,
  codeSiteMissingFile,
  codeSiteNavigation,
  resolveCompiledCodeSiteFile,
} from './lib/code-site.mjs';
import { CONTEXT_LANGUAGE_COOKIE, localizedPortalPage, localizedSnippet } from './lib/portal-languages.mjs';
import { cachedImplementationSourceFingerprint, observedEvidence, implementationEvidence } from './lib/evidence.mjs';
import { fingerprintStoreFolder } from './lib/fingerprint-store.mjs';
import { verificationWitness, verificationTableSelection } from './lib/verification-witness.mjs';
import { importSolutionMetadata, portalMetadataEntities } from './lib/solution-metadata.mjs';
import { canvasAppNames, solutionApps } from './lib/model-driven/catalogue.mjs';
import { createModelDrivenData, storeCatalogue } from './lib/model-driven/data.mjs';
import { createModelDrivenHandler, routes as MODEL_DRIVEN_ROUTES } from './lib/model-driven/http.mjs';
import { offlineSessionState } from './lib/model-driven/offline.mjs';
import { modelDrivenSettings } from './lib/model-driven-settings.mjs';
import { importModelDrivenResources, clientExtensionCatalogue } from './lib/model-driven-resources.mjs';
import { powerPagesTables, managementOverlay } from './lib/model-driven/power-pages.mjs';
import {
  portalDeploymentPin,
  checkSharedVariableCorrections,
  sharedProfileBindings,
  sharedManagementTables,
  sharedSiteTables,
  sharedOrganizationHost,
  sharedPortalOptions,
  sharedStartupPreset,
  sharedStartupSettings,
  sharedOverlay,
  recordsOfWebsite,
} from './lib/shared-organization.mjs';
import { createModelDrivenStorage } from './lib/model-driven-storage.mjs';
import {
  createCommittedMetadata,
  createMappedTables,
  createSolutionMetadataOverlay,
} from './lib/dataverse-solution-metadata.mjs';
import { measuredChunks, writeJsonChunks } from './lib/json-response.mjs';
import { createSourceSolutionComponentStorage } from './lib/dataverse-source-components.mjs';
import {
  importSolutionData,
  applySolutionData,
  environmentVariableLayers,
  solutionEnvironmentState,
} from './lib/solution-data.mjs';
import {
  scanSolutionSources,
  buildSolutionSchema,
  assertReloadableScan,
  assertReadableRoots,
  emptyRoots,
  loaderFindings,
  uninstalledSources,
  withoutSolutions,
} from './lib/solution-schema.mjs';
import { currentInventory } from './lib/solution-inventory.mjs';
import { solutionContentFingerprint, solutionSideFileHashes } from './lib/solution-content-fingerprint.mjs';
import { SolutionFileCache, SourceBytes, SourceStartReads, sourceDirectoryDigest } from './lib/solution-cache.mjs';
import {
  resolveUnmatchedRoute,
  platformRobotsResponse,
  deniedPageRoute,
  languageRoute,
  siteMarkerRoute,
  siteSetting,
  servicePages,
  exportedPageFor,
  loginPath,
  signInPath,
  withObserved,
  requestTargetUrl,
  locationHeader,
} from './lib/redirects.mjs';
import { hostDirectoryOf, hostDirectoryResponse } from './lib/host-directories.mjs';
import { isServicesAbout, registrationDisabledAnswer, SERVICES_ABOUT_DOCUMENT } from './lib/platform-fixed-answers.mjs';
import { acceptsGzip } from './lib/http-content-encoding.mjs';
import { STATE_COPY_ADVICE, STATE_IMPORT_LIMIT, assertStateSections, assertStateMapping } from './lib/state-import.mjs';
import {
  authCookieName,
  createAuthSessions,
  authRoute,
  chunkedCookieValue,
  cookieRequestHeader,
  isCookieChunk,
  parseCookies,
  safeReturnUrl,
  returnUrlParameter,
  securityStampDigest,
  signInContent,
} from './lib/auth-session.mjs';
import { createExternalSignIn } from './lib/sign-in-flow.mjs';
import { createPortalRequestTokens, isPortalBindingCookie } from './lib/portal-request-tokens.mjs';
import {
  composeOrganizationHost,
  inventorySummary,
  codeAppDataverse,
  codeAppConnectors,
  hostSurfaces,
  graphBindings,
  simApiRoutes,
  modelDrivenAppsOf,
  appTraceSurface,
  staffActor,
  TOKEN_SIGNING_KEY,
} from './lib/organization-host.mjs';
import { providerDescriptors } from './lib/organization-providers.mjs';
import { copyReportData, handleMethods, sourceSettlement, traceMethods } from './lib/simulator-handle.mjs';
import { createCanvasHandler } from './lib/canvas-http.mjs';
import { createCanvasRuntime } from './lib/canvas-runtime.mjs';
import { canvasPcfApps, PORTAL_PCF, servePcfResource } from './lib/canvas-pcf.mjs';
import { canvasSourceWatch } from './lib/canvas-source.mjs';
import { createCodeAppsHandler, authorityTokenIssuer } from './lib/code-apps-http.mjs';
import { codeAppSettings, loadCodeApps } from './lib/code-apps-config.mjs';
import {
  createRequestContext,
  currentRequest,
  fromPage,
  runWithRequest,
  correlationOf,
} from './lib/request-context.mjs';
import { createMessagingRoutes, routes as MESSAGING_ROUTES } from './lib/sim-messaging-routes.mjs';
import { createFlowRoutes, routes as FLOW_ROUTES } from './lib/sim-flow-routes.mjs';
import { createTraceChannel, createTraceRoutes, routes as TRACE_ROUTES } from './lib/sim-trace-routes.mjs';
import { logPage, resolveRenderSources, writeActivityBundle } from './lib/sim-activity.mjs';
import { LOG_RETAIN_DEFAULT, publicOriginFindings, withProfileProviders } from './lib/config-keys.mjs';
import { recordHttpError, redactPayload, statusFromHttp, TRACE_HOSTS } from './lib/trace-store.mjs';
import { browserProbe, setTraceHeaders, sseClients, traceSessionKey } from './lib/trace-hosts.mjs';
import { buildSourceGraph } from './lib/source-graph.mjs';
import { withStepVerdicts } from './lib/plugin-step-report.mjs';
import { largestTables } from './lib/table-sizes.mjs';
import { scenarioSettings } from './lib/capability-report.mjs';
import { environmentVariablePayload } from './lib/secret-resolver.mjs';
import {
  admissionLifetimeDiagnostic,
  admissionSessionLifetime,
  applicationSessionLifetime,
  authenticationSettings,
  securityStampInterval,
} from './lib/external-login.mjs';
import { listedOriginFinder } from './lib/dataverse-names.mjs';
import {
  dataverseHostStatus,
  dataverseSettings,
  managedIdentityStatusReader,
  originList,
} from './lib/dataverse-settings.mjs';
import { uuidV5, createApplicationUser } from './lib/dataverse-security.mjs';
import { baseCurrency, recordMoneyFormat } from './lib/record-currency.mjs';
import { withoutLinkTokens } from './lib/dataverse-security-messages2.mjs';
import { portalApplicationUserName } from './lib/plugin-portal-caller.mjs';
import { ensureCertificate } from './lib/dataverse-tls.mjs';
import { createSiteSigningKeys } from './lib/site-signing-key.mjs';
import { changeWithBody, guardStalledBodies, requestChunks } from './lib/http-body.mjs';
// The RadCaptcha challenge resources (lib/platform.mjs captchaChallenge): a placeholder image and
// half a second of silent 8 kHz audio. No readable challenge is simulated, so CAPTCHA saves fail closed.
const CAPTCHA_IMAGE = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/APn+iiigD//Z',
  'base64',
);
const CAPTCHA_AUDIO = (() => {
  const samples = 4000;
  const wav = Buffer.alloc(44 + samples, 0x80);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + samples, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples, 40);
  return wav;
})();
/** Telerik.Web.UI.WebResource.axd captcha image (type=rca) and audio (type=cah, ranges honoured) as live answers them. */
function captchaResource(req, res, url, portal) {
  const type = url.searchParams.get('type');
  if (type !== 'rca' && type !== 'cah') return false;
  const headers = { 'cache-control': 'private', 'x-frame-options': siteHeaders(portal)['x-frame-options'] };
  if (type === 'rca') {
    res.writeHead(200, { ...headers, 'content-type': 'image/jpeg', 'content-length': CAPTCHA_IMAGE.length });
    res.end(req.method === 'HEAD' ? undefined : CAPTCHA_IMAGE);
    return true;
  }
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
  const size = CAPTCHA_AUDIO.length;
  const start = range ? Number(range[1]) : 0;
  const end = range?.[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  if (start > end) {
    res.writeHead(416, { ...headers, 'content-range': `bytes */${size}`, 'content-length': 0 });
    res.end();
    return true;
  }
  const body = CAPTCHA_AUDIO.subarray(start, end + 1);
  res.writeHead(range ? 206 : 200, {
    ...headers,
    'accept-ranges': 'bytes',
    'content-type': 'audio/wav',
    'content-disposition': `attachment; filename=RadCaptcha_Audio_${(url.searchParams.get('guid') ?? '').replace(/[^\w-]/g, '').slice(0, 8)}.wav`,
    'content-length': body.length,
    ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
  });
  res.end(req.method === 'HEAD' ? undefined : body);
  return true;
}
// HttpUtility.HtmlAttributeEncode, which Response.Redirect writes the link with.
const REDIRECT_LINK = { '&': '&amp;', '"': '&quot;', "'": '&#39;', '<': '&lt;' };
/**
 * A native postback's redirect as ASP.NET Response.Redirect writes it (live 302 answers): the
 * page cache headers without Vary, the site's frame option and the "Object moved" body.
 */
function postbackRedirect(res, response, portal) {
  const href = String(response.location).replace(/[&"'<]/g, (character) => REDIRECT_LINK[character]);
  const body = `<html><head><title>Object moved</title></head><body>\r\n<h2>Object moved to <a href="${href}">here</a>.</h2>\r\n</body></html>\r\n`;
  const { vary: _vary, ...page } = PAGE_HEADERS; // NOSONAR: binding is excluded from the rest object or is a placeholder
  res.writeHead(response.status, {
    ...page,
    'content-type': 'text/html; charset=utf-8',
    location: response.location,
    'x-frame-options': siteHeaders(portal)['x-frame-options'],
    'content-length': Buffer.byteLength(body),
  });
  return res.end(body);
}
import {
  siteHeaders,
  siteHttpPolicyDiagnostics,
  siteUsesScriptNonce,
  cspNonce,
  webFileHeaders,
  webFileDisposition,
  webFileLastModified,
  webFileNotModified,
  tokenHtmlHeaders,
  notModified,
  PAGE_CACHE_CONTROL,
  PAGE_HEADERS,
  platformResourceHeaders,
  everyResponseHeaders,
  frontEndAnswers,
  codeSiteFileHeaders,
} from './lib/response-headers.mjs';
import { solutionWatchFilter } from './lib/solution-roots.mjs';
import { observedConfig, observedForProfile } from './lib/project-config.mjs';
import { observedProfilesReport, observedRestartFindings } from './lib/observed-profiles.mjs';
import { configEvidenceFindings } from './lib/config-evidence.mjs';
import { withoutEvidence } from './lib/merge-settings.mjs';
import { observedValue, portalObserved } from './lib/observed-settings.mjs';
import { createEdgeAccess, edgeDiagnostics } from './lib/edge-access.mjs';
import { runtimePort } from './lib/runtime-port.mjs';
import { atOwnOrigin, OWN_ORIGIN } from './lib/runtime-origin.mjs';
import { answerFooterOverlap, FOOTER_OVERLAP_LIMIT, FOOTER_OVERLAP_ROUTE } from './lib/footer-overlap.mjs';
import { createFrameReadiness } from './lib/frame-readiness.mjs';
import { formWriteError } from './lib/form-error-presentation.mjs';
import { assertPortalSource, portalSourceDir } from './lib/source-dialect.mjs';
import { collectWebApiErrorTemplates } from './lib/webapi-error-templates.mjs';
import { collectDataverseErrorTemplates } from './lib/dataverse-error-templates.mjs';
import { collectDataverseMetadataDocument } from './lib/dataverse-metadata-document.mjs';
import { recheckSeededKeys } from './lib/dataverse-metadata-tables.mjs';
import {
  injectRuntime,
  listViewConfiguration,
  filterChoices,
  renderComponent,
  renderQuickForm,
  captchaRefreshDelta,
  PAGES_CLIENT_API_SCRIPT,
  PAGES_CLIENT_API_FILE,
} from './lib/platform.mjs';
import {
  submitPortalForm,
  createWebFormSessions,
  webFormSessionOwner,
  formAttachmentCount,
  formAttachmentLimit,
  formAttachmentScope,
  formAttachmentSizeProblem,
  formAttachmentTypeProblem,
  stagedAttachmentNote,
} from './lib/form-service.mjs';
import { portalRecordWrites } from './lib/portal-record-writes.mjs';
import {
  resolveNativeFormSubmission,
  submitNativePostback,
  nativePostbackResponse,
} from './lib/native-form-submission.mjs';
import {
  multipartControls,
  nativeFormTransport,
  decodeNativeViewState,
  nativeViewStateKey,
} from './lib/native-postback.mjs';
import { visitorZone, visitorZoneCookie } from './lib/portal-visitor-zone.mjs';
import {
  answeredWithoutAdmission,
  answerMissingFavicon,
  answerPrivateSiteScript,
  answerStatusPage,
  privateSiteChallenge,
  recordedWithoutAdmission,
  REFUSAL_HEADERS,
} from './lib/private-site-challenge.mjs';
import { readVisitor, newVisitor, visitorCookieName } from './lib/visitor-session.mjs';
import { handleNativeService, antiForgeryCookie, portalNotes } from './lib/native-services.mjs';
import { mayBeJsonText } from './lib/text-scanning.mjs';
import { handlePublishingPreview } from './lib/publishing-preview.mjs';
import { organizationPrincipalContext } from './lib/dataverse-principal-context.mjs';
import {
  antiForgeryHolder,
  isAspNetScript,
  webFormsForm,
  platformShell,
  localizePlatformBundles,
  bootstrapVariant,
  platformBootstrapPath,
  pwaFeatureStatus,
  LOCAL_SERVICE_WORKER,
} from './lib/platform-manifest.mjs';
import { enterStartupPackRegistries, packEndpoints, packStoreScope } from './lib/extensions.mjs';
import {
  dataSummaryBody,
  dataSummarySource,
  PORTAL_DATA_SUMMARY,
  registerDataSummaryProvider,
  summarizeData,
} from './lib/portal-data-summary.mjs';
import { keepIdleConnections } from './lib/idle-connections.mjs';
import { dateResponses } from './lib/server-clock.mjs';
import { invokePackMutation } from './lib/pack-endpoint-writes.mjs';
import {
  externalFrameOrigins,
  localServiceConnectOrigins,
  portalContentSecurityPolicy,
} from './lib/content-policy.mjs';
import { filledLookup, opensEveryRow } from './lib/permission-query.mjs';
import { throughPath, throughService } from './lib/inactive-parent.mjs';
import {
  buildPermissionModel,
  membershipModel,
  personaModel,
  resolvePortalIdentity,
  resolveRequestIdentity,
  membershipsForRoles,
  portalWebRoles,
  portalDocumentAccess,
  applyPermissionEdit,
} from './lib/permissions.mjs';
import {
  assertAntiForgeryToken,
  correlationHeaders,
  handleWebApi,
  sendNotAcceptable,
  webApiErrorOptions,
  webApiErrorResponse,
} from './lib/webapi-handler.mjs';
import { handlePortalFileApi } from './lib/portal-file-api.mjs';
import { handlePortalFileDownload, isPortalFileDownload } from './lib/portal-file-download.mjs';
import {
  buildSiteTables,
  configureContactRoles,
  editContactRoles,
  contactRoleIntersection,
  grantContactRoles,
  permissionRoleSources,
  recordPermissionRoleSource,
  replacedPermissionRoleFindings,
} from './lib/site-tables.mjs';
import { unknownStateSettingFindings } from './lib/state-setting-findings.mjs';
import {
  adminServes,
  answerVerdict,
  appsPath,
  browserRequest,
  documentNavigation,
  hostRefusal,
  listenerVerdict,
  normalizeTokenHeaders,
  PORTAL_ROUTES,
  portalRichTextImagePath,
  portalVerdict,
  publicNameVerdict,
  sameToken,
} from './lib/admin-origin.mjs';
import { answerIdentity, createRuntimeIdentity, identityRequest } from './lib/runtime-identity.mjs';
import { RUNNING, runningSummary } from './lib/running-summary.mjs';

// Organization.BlockedAttachments default ("Block files by extension":
// https://learn.microsoft.com/power-apps/developer/data-platform/files-images-overview).
const DATAVERSE_BLOCKED_ATTACHMENTS =
  'ade;adp;app;asa;ashx;asmx;asp;bas;bat;cdx;cer;chm;class;cmd;com;config;cpl;crt;csh;dll;exe;fxp;hlp;hta;htr;htw;ida;idc;idq;inf;ins;isp;its;jar;js;jse;ksh;lnk;mad;maf;mag;mam;maq;mar;mas;mat;mau;mav;maw;mda;mdb;mde;mdt;mdw;mdz;msc;msh;msh1;msh1xml;msh2;msh2xml;mshxml;msi;msp;mst;ops;pcd;pif;prf;prg;printer;pst;reg;rem;scf;scr;sct;shb;shs;shtm;shtml;soap;stm;tmp;url;vb;vbe;vbs;vsmacros;vss;vst;vsw;ws;wsc;wsf;wsh;svg';
const ROOT = path.dirname(fileURLToPath(import.meta.url));

const toolkitPackage = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
const DOCS = docsLinks(toolkitPackage.version, toolkitPackage.repository?.url ?? toolkitPackage.repository);
// Bind evidence to the mirage loaded by this process as well as portal sources. The cached form is the same digest and
// seeds the cache, so the first state read compares file stats instead of hashing the toolkit a second time; the store
// lets a process on the tree an earlier one hashed compare file stats as well.
const currentImplementationFingerprint = () =>
  cachedImplementationSourceFingerprint(ROOT, { store: fingerprintStoreFolder() });
// The digest every runtime of this process reports as loaded is of the toolkit's files as this import found them: their
// stats are taken here, and the first start reads their bytes, or the stored digest of those stats. A file edited between
// the import and that start is therefore never reported as loaded (evidence.mjs).
let beginFirstStart;
const loadedImplementationFingerprint = cachedImplementationSourceFingerprint(ROOT, {
  storeLater: new Promise((resolve) => {
    beginFirstStart = resolve;
  }),
});
// A failure surfaces in the runtime that awaits it, not as an unhandled rejection of an import that starts none.
loadedImplementationFingerprint.catch(() => {}); // NOSONAR: the awaiting start reports the failure
function loadedImplementation() {
  beginFirstStart(fingerprintStoreFolder());
  return loadedImplementationFingerprint;
}
const auditResponse = Symbol('auditResponse');
// The request body as rawBody read it, for the http root's input at level full (docs/design/tracing.md, D-R3-10).
const requestBody = Symbol('requestBody');
// The error a handler answered itself (native services set it on the response), for the http root (D-R3-4).
const handledError = Symbol.for('paqvilo.mirage.httpError');
/** The display name of a portal contact: fullname, else first and last name, else the e-mail address (D-R3-3). */
function contactDisplayName(row) {
  if (!row || typeof row !== 'object') return null;
  const text = (value) => (typeof value === 'string' ? value.trim() : '');
  return (
    text(row.fullname) ||
    [text(row.firstname), text(row.lastname)].filter(Boolean).join(' ') ||
    text(row.emailaddress1) ||
    null
  );
}
/** The http root's request facts at level summary: the query (secret values hidden), content type and length. */
function requestAttributes(req, url) {
  const query = url.search ? auditQuery(url.searchParams) : null;
  const length = Number(req.headers['content-length']);
  return {
    ...(query
      ? {
          query: Object.entries(query)
            .map(([key, value]) => `${key}=${value}`)
            .join('&'),
        }
      : {}),
    ...(req.headers['content-type'] ? { contentType: String(req.headers['content-type']) } : {}),
    ...(Number.isFinite(length) && length > 0 ? { contentLength: length } : {}),
  };
}
/** The http root's input at level full: the query and the body rawBody read (JSON, form fields, text or bytes). */
function requestInput(req, url) {
  const type = String(req.headers['content-type'] ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  const bytes = req[requestBody];
  let body;
  if (bytes?.length) {
    const text = () => bytes.toString('utf8');
    if (type === 'application/json' || type.endsWith('+json'))
      try {
        body = JSON.parse(text());
      } catch {
        body = text();
      }
    else if (type === 'application/x-www-form-urlencoded') body = Object.fromEntries(new URLSearchParams(text()));
    else if (type.startsWith('text/') || type.endsWith('xml')) body = text();
    else body = bytes;
  }
  return {
    ...(url.search ? { query: url.searchParams } : {}),
    ...(type ? { contentType: type } : {}),
    ...(body === undefined ? {} : { body }),
  };
}
const mime = (file) =>
  ({
    '.js': 'application/javascript',
    '.mjs': 'application/javascript',
    '.css': 'text/css',
    '.html': 'text/html',
    '.wasm': 'application/wasm',
    '.json': 'application/json',
    '.webmanifest': 'application/manifest+json',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.pdf': 'application/pdf',
  })[path.extname(file).toLowerCase()] || 'application/octet-stream';
// parameter names a refused query parameter in the admin API's error envelope.
const error = (message, status = 400, code = 'INVALID_REQUEST', parameter) =>
  Object.assign(new Error(message), { status, code, ...(parameter ? { parameter } : {}) });
const personaKey = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();

function activePersona(state, contactId) {
  const idColumn = state.mappings?.contact?.idColumn ?? 'contactid';
  const contact = (state.tables?.contact ?? []).find((row) => personaKey(row[idColumn]) === contactId);
  const statecode =
    contact?.statecode && typeof contact.statecode === 'object' ? contact.statecode.value : contact?.statecode;
  return contact && Number(statecode ?? 0) === 0;
}

const validPersonaId = (value) => typeof value === 'string' && personaKey(value).trim() !== '';
const validRoleIds = (values) =>
  Array.isArray(values) && values.every(validPersonaId) && new Set(values.map(personaKey)).size === values.length;

function contactRoleChange(patch) {
  if (patch.contactRoleEdit === undefined) return;
  const { contactId, before, roleIds, makeDefault } = patch.contactRoleEdit ?? {};
  if (
    Object.keys(patch).length !== 1 ||
    !validPersonaId(contactId) ||
    !validRoleIds(before) ||
    !validRoleIds(roleIds) ||
    typeof makeDefault !== 'boolean'
  )
    throw error(
      'Send a single contact role edit with a contact ID, original and selected role IDs, and a default choice.',
    );
  delete patch.contactRoleEdit;
  return {
    contactId: personaKey(contactId),
    before: before.map(personaKey),
    roleIds: roleIds.map(personaKey),
    makeDefault,
  };
}

/** Check every assignment even for an override identity. The save compiles the table permissions. */
function validPersonaConfiguration(portal, state) {
  const model = membershipModel(portal, state);
  if (model.diagnostics.some((entry) => entry.code === 'PERSONA_MEMBERSHIP_UNRESOLVED')) return false;
  const selected = state.simulator?.identity;
  if (selected?.roleSource !== 'memberships') return true;
  const identity = resolvePortalIdentity(portal, state, selected, model);
  return !identity.diagnostics.some((entry) => entry.code === 'PERSONA_CONTACT_UNAVAILABLE');
}

function applyContactRoleChange(portal, state, edit) {
  const { contactId, roleIds, makeDefault } = edit;
  if (!activePersona(state, contactId))
    throw error(
      'This contact is no longer active. Refresh and choose another contact.',
      409,
      'PERSONA_CONTACT_UNAVAILABLE',
    );
  const known = new Set(portalWebRoles(portal).map((role) => role.id));
  if (roleIds.some((id) => !known.has(id)) || !editContactRoles(portal, state, edit, known))
    throw error(
      'Contact roles changed. Refresh to review your draft before saving.',
      409,
      'PERSONA_MEMBERSHIPS_CHANGED',
    );
  if (makeDefault) state.simulator.identity = { id: contactId, contactId, roleSource: 'memberships', roles: [] };
}
// A persona whose context is in the catalogue launches that context's runtime, so the picker links it to the administration.
const personaNeedsAdministration = (persona, contexts = []) =>
  Boolean(persona.context) && contexts.some((context) => context.id === persona.context);
// The attach-file page sends the name percent-encoded (recorded 2026-12-24, two runs). A header that is no valid
// percent-encoding is the name as sent, unless the uri-component marker says that it is encoded. The stored name is the
// base name: a control character, a dot name or a name over 255 UTF-16 code units is refused, and a directory part before
// the last slash or backslash is removed. `sent` keeps the blanks at its end.
function uploadedFileName(headers) {
  const raw = String(headers['x-ms-file-name'] ?? '');
  const name = decodeFileName(raw, headers['x-ms-file-name-encoding'] === 'uri-component').trimStart();
  if ([...name].some(isControlCharacter)) throw error('The file name contains a control character.', 400);
  const sent = name.split(/[\\/]/).at(-1);
  const base = sent.trim();
  if (!base || base === '.' || base === '..' || base.length > 255)
    throw error('The file name is not a valid base name.', 400);
  return { name: base, sent };
}
function decodeFileName(raw, encoded) {
  try {
    return decodeURIComponent(raw);
  } catch {
    if (!encoded) return raw;
    throw error('The file name is not a valid percent-encoded value.', 400);
  }
}
const isControlCharacter = (character) => {
  const code = character.codePointAt(0);
  return code <= 0x1f || code === 0x7f;
};
// Thrown values are not always errors: a non-string code or status must never reach string or status-code operations.
const requestErrorCode = (err) => (typeof err?.code === 'string' ? err.code : undefined);
const requestErrorMessage = (err) => (typeof err?.message === 'string' ? err.message : 'Simulator request failed.');
const requestErrorStatus = (err) =>
  [err?.status, err?.statusCode].find((value) => Number.isInteger(value) && value >= 100 && value <= 999) ?? 500;
const decodeAdminIdentifier = (value) => {
  try {
    return decodeURIComponent(value);
  } catch {
    throw error('Administration identifier has invalid URL encoding.');
  }
};
const escaped = (text) =>
  String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
// The 403 of a portal write whose verification token is absent (given: false) or not this session's (given: true).
const portalTokenRefusal = (given) =>
  error(
    given ? 'The portal verification token is not valid for this session.' : 'Missing portal verification token.',
    403,
  );
// A portal write carries this session's verification token (the __RequestVerificationToken header).
const assertPortalToken = (value, expected) => {
  if (!sameToken(value, expected)) throw portalTokenRefusal(Boolean(value));
};
const SERVER_LOGIC_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const isWrite = (method) => !['GET', 'HEAD', 'OPTIONS'].includes(method);
// Every request reads every configured endpoint, so a list with another kind of entry never becomes state.
function validateEndpointList(value) {
  if (!Array.isArray(value)) throw error('endpoints must be an array.');
  if (value.some((item) => !item || typeof item !== 'object' || Array.isArray(item)))
    throw error('endpoints must contain endpoint objects.');
}
// A /_sim/ configuration edit ({ kind, key, method, body }) creates only a new identifier and changes only a present one.
function assertConfigurationTarget(method, exists) {
  if (method === 'POST' && exists) throw error('Identifier already exists.', 409);
  if (method !== 'POST' && !exists) throw error('Configuration item not found.', 404);
}
// A PATCH keeps every property it does not name; `$remove` lists the properties it takes away.
function changedDefinition(previous, method, { $remove: removed = [], ...body }) {
  if (!Array.isArray(removed) || removed.some((name) => typeof name !== 'string'))
    throw error('$remove must be an array of property names.', 400, 'INVALID_REQUEST', '$remove');
  if (removed.length && method !== 'PATCH')
    throw error('$remove belongs to a PATCH.', 400, 'INVALID_REQUEST', '$remove');
  const kept = Object.entries(previous ?? {}).filter(([name]) => !removed.includes(name));
  return { ...Object.fromEntries(kept), ...body };
}
function keyedConfigurationValue(target, { kind, key, method, body }, { generatedPresets, webRoles }) {
  const previous =
    kind === 'presets' && method === 'PATCH' ? resolvePreset(target, key, generatedPresets) : target[kind][key];
  const value = changedDefinition(previous, method, body);
  if (kind === 'presets') {
    assertPermissionList(value.permissions, 'the preset');
    assertLocalRoles(value.permissions, webRoles, 'the preset');
    value.userConfigured = true;
  }
  delete value.id;
  delete value.logicalName;
  if (kind === 'mappings') {
    if (body.logicalName && body.logicalName !== key) throw error('Mapping id must equal its logicalName.');
    if (!value.entitySet || !value.idColumn) throw error('Mappings require entitySet and idColumn.');
    assertStateMapping(key, value);
    value.userConfigured = true;
  }
  return value;
}
// Mappings and presets are kept by identifier.
function editKeyedConfiguration(target, request, sources) {
  const { kind, key, method } = request;
  target[kind] ??= {};
  assertConfigurationTarget(method, Object.hasOwn(target[kind], key));
  if (method === 'DELETE') {
    delete target[kind][key];
    return;
  }
  target[kind][key] = keyedConfigurationValue(target, request, sources);
  if (kind === 'mappings') {
    target.tables ??= {};
    target.tables[key] ??= [];
  }
}
function assertPermissionEditable(source, item, key, portal) {
  if (isDatasetPermission(item))
    throw error('Edit a dataset permission in its source slice.', 409, 'SOURCE_PERMISSION_READ_ONLY');
  if (source === 'configured') return;
  const imported =
    item?.imported || portal.records.some((record) => record.kind === 'tablepermission' && record.id === key);
  if (source === 'exported' || imported)
    throw error(
      'Imported grants are source controlled. Select configured local rules to edit their local copies, or combined mode to add separate local grants.',
      409,
      'SOURCE_PERMISSION_READ_ONLY',
    );
}
// Plug-in rules, permissions and endpoints are lists of items with an id; endpoints belong to the simulator section.
// For a permission, `source` is the grant source in force, `portal` the website of the permission, and `portals` every
// website of the organization, where a local permission counts.
function editListedConfiguration(target, { kind, key, method, body }, { source, portal, portals } = {}) {
  // The configured rules, as they were written, are the permissions while they change.
  if (source) restoreConfiguredRules(target);
  const owner = kind === 'endpoints' ? target.simulator : target;
  owner[kind] ??= [];
  const index = owner[kind].findIndex((x) => x.id === key);
  if (kind === 'permissions') assertPermissionEditable(source, owner[kind][index], key, portal);
  assertConfigurationTarget(method, index >= 0);
  if (method === 'DELETE') {
    if (kind === 'plugins') forgetDatasetPlugin(target, key);
    owner[kind].splice(index, 1);
    return;
  }
  const value = { ...changedDefinition(owner[kind][index], method, body), id: key };
  if (kind === 'endpoints') validateEndpoint(value);
  if (kind === 'permissions') {
    assertPermissionShape(value);
    const webRoles = (value.imported ? [portal] : portals).flatMap(portalWebRoles);
    applyRoleEdit(value, owner[kind][index], body, webRoles);
    applyPermissionEdit(value, owner[kind][index], body);
  }
  if (index < 0) owner[kind].push(value);
  else owner[kind][index] = value;
  if (kind === 'plugins' && (Object.hasOwn(body, 'enabled') || body.$remove?.includes('enabled')))
    chooseRules(target, [key]);
}
function validateEndpoint(value) {
  if (
    typeof value.path !== 'string' ||
    !value.path.startsWith('/') ||
    value.path.startsWith('//') ||
    // eslint-disable-next-line no-control-regex -- This parser intentionally recognizes control bytes in untrusted text.
    /[\\\u0000-\u001f]/.test(value.path)
  )
    throw error('Endpoint path must be portal-relative.');
  let decoded;
  try {
    decoded = decodeURIComponent(value.path);
  } catch {
    throw error('Endpoint path has invalid encoding.');
  }
  if (
    decoded.startsWith('/__sim') ||
    decoded.includes('\\') ||
    decoded.split('/').includes('..') ||
    value.path.includes('?') ||
    value.path.includes('#')
  )
    throw error('Endpoint path must be a portal pathname outside /__sim.');
  if (!['local', 'live'].includes(value.mode ?? 'local')) throw error('Endpoint mode must be local or live.');
  if (
    typeof value.method !== 'string' ||
    !['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS', '*'].includes(value.method.toUpperCase())
  )
    throw error('Endpoint method must be an HTTP verb or *.');
  if (value.status !== undefined && (!Number.isInteger(value.status) || value.status < 200 || value.status > 599))
    throw error('Endpoint status must be an integer from 200 to 599.');
  if (value.entity !== undefined && (typeof value.entity !== 'string' || !/^\w+$/.test(value.entity)))
    throw error('Endpoint entity must be a logical name or entity set.');
}
const MAX_RAW_BODY = 8 * 1024 * 1024;
// A form postback carries the files of its file and image columns, whose largest size the column sets: the bound of all
// files of one hosted form post.
const MAX_FORM_BODY = 128 * 1024 * 1024;
async function rawBody(req, limit = MAX_RAW_BODY) {
  // A request that is bound again to published sources reads the body it has already received.
  if (req[requestBody]?.length <= limit) return req[requestBody];
  const chunks = [];
  let size = 0;
  for await (const chunk of requestChunks(req)) {
    size += chunk.length;
    if (size > limit) {
      const limitLabel = limit >= 1024 * 1024 ? limit / (1024 * 1024) + ' MiB' : limit / 1024 + ' KiB';
      throw error(`Request body exceeds ${limitLabel}.`, 413);
    }
    chunks.push(chunk);
  }
  req[requestBody] = Buffer.concat(chunks);
  return req[requestBody];
}
async function jsonBody(req, { allowEmpty = true, odataErrorDetails = false, limit = undefined } = {}) {
  const bytes = await rawBody(req, limit);
  if (!bytes.length) {
    if (!allowEmpty)
      throw Object.assign(error('Passed entity object cannot be null or empty.'), {
        details: { innerCode: '0x80072530' },
      });
    return {};
  }
  try {
    const source = bytes.toString('utf8'),
      body = parseExactJson(source);
    return odataErrorDetails ? attachODataJsonSource(body, source) : body;
  } catch {
    throw attachODataReaderDetails(
      error('Request body must be valid JSON.'),
      odataErrorDetails ? odataInvalidJsonDetails(bytes.toString('utf8')) : null,
    );
  }
}
async function jsonObjectBody(req) {
  const body = await jsonBody(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw error('Request body must be a JSON object.');
  return body;
}
const compareText = (a, b) => Number(a > b) - Number(a < b);
const logSeverity = (level) => {
  if (level === 'Error') return 'error';
  return level === 'Warn' ? 'warning' : 'info';
};
function json(res, status, value, headers = {}, { chunks, wireText, omitContentType } = {}) {
  let rowCount;
  if (Array.isArray(value?.value)) rowCount = value.value.length;
  else if (Array.isArray(value)) rowCount = value.length;
  else if (status < 400 && value && typeof value === 'object') rowCount = 1;
  res[auditResponse] = {
    rowCount,
    error: value?.error,
  };
  const responseHeaders = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  };
  if (omitContentType === true)
    for (const name of Object.keys(responseHeaders))
      if (name.toLowerCase() === 'content-type') delete responseHeaders[name];
  res.writeHead(status, responseHeaders);
  if (chunks && status !== 204) return writeJsonChunks(res, chunks);
  let responseText;
  if (status !== 204) responseText = typeof wireText === 'string' ? wireText : stringifyExactJson(value);
  res.end(responseText);
}

function dataverseInputSettings(option) {
  if (option && typeof option === 'object' && !Array.isArray(option)) return option;
  if (option === true) return {};
  return { enabled: false };
}

// The Update that writes an Attach File upload into its note (recorded 2026-12-24, two runs): no PreValidation, and a Target
// without the content but with the storage columns. Their values were not recorded, so they are null.
const STAGED_FILE_UPDATE = {
  portalRequest: true,
  skipPreValidation: true,
  fileChange: {
    target: { filepointer: null, storagepointer: null, prefix: null },
    hidden: ['documentbody', '__blobkey'],
  },
};
const PORTAL_GROUP = Symbol('shared organization');
// The sections a data preset replaces as a whole.
const PRESET_SECTIONS = new Set(['mappings', 'tables', 'permissions', 'plugins', 'settings']);
const RECORD_OWNERS = Symbol('owned record storage');
// A persona runtime records into its parent's trace store (D-R2-18): one #trace view, one set of run-time settings.
const SHARED_TRACES = Symbol('shared trace store');
// How long a visitor page read may wait for, and retry across, source publications before it answers the conflict.
const PAGE_SOURCE_WAIT_MS = 120_000,
  PAGE_SOURCE_RETRIES = 5;
// The anti-forgery cookie the platform issues with each token refresh (lib/native-services.mjs antiForgeryCookie).
const ANTI_FORGERY_COOKIE = '__RequestVerificationToken';
// /__sim/api/ paths that are not sim roots: the trace routes, the run-starting flow routes (sim-flow-routes.mjs opens
// their roots) and the portal ticket.
const SIM_API_PREFIX = '/__sim/api/';
// The administration surface on the portal listener: the console page, its assets, its evidence images and the admin
// API. The hosted edge model (lib/edge-access.mjs) does not apply to it; every other /__sim route is portal-facing.
const ADMINISTRATION_PATH = /^\/__sim(?:\/?$|\/api(?:\/|$)|\/openapi\.json$|\/[^/]+\.(?:mjs|css|js)$|\/evidence\/)/;
const SIM_ROOT_EXEMPT = [
  /^trace(?:\/|$)/,
  /^(?:flow-runs|session\/portal-ticket)$/,
  /^flow-triggers\/[^/]+(?:\/triggers\/[^/]+\/paths\/invoke)?$/,
];
const isSimRootPath = (pathname) =>
  pathname.startsWith(SIM_API_PREFIX) &&
  !SIM_ROOT_EXEMPT.some((pattern) => pattern.test(pathname.slice(SIM_API_PREFIX.length)));
// The error handler of one listener: it records the first error as a LISTENER_ERROR diagnostic and ignores the later ones,
// because an accept failure under file-descriptor exhaustion repeats on every loop turn.
function recordListenerErrorOnce(record, name) {
  let reported = false;
  return (error) => {
    if (reported) return;
    reported = true;
    record({ code: 'LISTENER_ERROR', severity: 'error', listener: name, message: error.message });
  };
}

const RENDER_SPAN_SCAN = 50,
  RENDER_TREE_LIMIT = 4000;

/** The newest retained render span of this session whose request is `GET <requested>`, else null. */
function latestPageRender(traces, sessionKey, requested) {
  for (const span of traces.spans({ kind: 'render', sessionKey, order: 'desc', pageSize: RENDER_SPAN_SCAN }).items) {
    const root = traces.ancestry(span.spanId)[0];
    if (root?.kind === 'http' && root.name.toLowerCase() === `get ${requested.toLowerCase()}`) return span;
  }
  return null;
}

/** The render span and, breadth first, the template spans below it (bounded by RENDER_TREE_LIMIT). */
function renderTemplateSpans(traces, render) {
  const tree = traces.tree(render.traceId);
  const children = new Map();
  for (const span of tree?.spans ?? []) {
    if (!children.has(span.parentSpanId)) children.set(span.parentSpanId, []);
    children.get(span.parentSpanId).push(span);
  }
  const spans = [render];
  for (let index = 0; index < spans.length && spans.length < RENDER_TREE_LIMIT; index++)
    for (const child of children.get(spans[index].spanId) ?? [])
      if (child.kind === 'render-template') spans.push(child);
  return spans;
}

/** The exported sources the render spans ran from, the template slots without one and the component events. */
function renderedSources(spans, index, fallback) {
  const sources = [],
    slots = [],
    components = [];
  for (const span of spans) {
    const refId = span.attributes?.sourceRefId;
    const source = refId ? (index.renderSources.get(refId) ?? fallback.renderSources.get(refId)) : null;
    if (source) sources.push(source);
    else if (span.kind === 'render-template')
      slots.push({ name: span.name, origin: span.attributes?.sourceOrigin ?? 'built-in' });
    for (const event of span.events ?? [])
      if (event.type === 'platform-component' && components.length < 200) components.push(event.attributes ?? {});
  }
  return { sources, slots, components };
}

// The SOURCES_RELOADED notice of one reload pass: a code-component-only pass keeps the portal and Solution metadata.
function sourcesReloadedDiagnostic(revision, changed, scope, permissionSource) {
  const notice = { code: 'SOURCES_RELOADED', severity: 'info', revision, changed: changed.slice(0, 20) };
  if (scope === 'portal-content')
    return {
      ...notice,
      scope,
      message: `Reloaded portal sources (${changed.length} changed path(s)); Solution metadata, permissions and local data were kept.`,
    };
  if (scope === 'code-components')
    return {
      ...notice,
      scope,
      message: `Reloaded code component sources (${changed.length} changed path(s)); portal and Solution metadata were kept.`,
    };
  return {
    ...notice,
    message: `Reloaded portal and solution sources (${changed.length} changed path(s)); ${
      permissionSource === 'configured'
        ? 'mappings and schemas were recompiled, and the local table permissions were kept'
        : 'mappings, schemas and the permission model were recompiled'
    }.`,
  };
}

function claimOrganizationState(options, level) {
  const { stateFile, seedState } = options;
  if (seedState !== undefined && (typeof seedState !== 'string' || !seedState || !stateFile))
    throw new TypeError('seedState is the path of a state file to copy, and it needs a stateFile to copy it to.');
  if (!stateFile || options[PORTAL_GROUP]?.store || !persistentLevel(level)) return null;
  const seed = () =>
    seedStateFile(seedState, stateFile, {
      storageRoots: localStorageRoots(options.providers, path.dirname(path.resolve(stateFile))),
    });
  return deferredStateClaim(stateFile, { prepare: seedState && seed, ownFolder: options[OWN_STATE_FOLDER] });
}

async function createPortalGroup(options, runtime) {
  if (runtime.kind !== 'power-pages' || !Array.isArray(options.additionalPortals))
    throw new Error('additionalPortals requires a Power Pages runtime and an array of portal options.');
  const { additionalPortals, ...primary } = options;
  // Not a start of its own: what it writes belongs to the start of the caller.
  if (!additionalPortals.length) return startSimulator(primary);
  primary.preset = sharedStartupPreset(primary, additionalPortals);
  if (primary.startupProfile) primary.presetMode ??= 'bootstrap';
  const group = sharedOrganizationHost();
  const { operations, pluginRules, operationSetting, ...settings } = sharedStartupSettings(primary, additionalPortals);
  group.operationSettings = {
    profile: operations,
    pluginRules: { ...pluginRules, ...primary.pluginRules },
    setting: operationSetting,
  };
  group.datasetIds = [primary, ...additionalPortals].flatMap(({ startupProfile }) =>
    profileDatasets(startupProfile?.datasets).map(({ id }) => id),
  );
  group.companionServices = [primary, ...additionalPortals].flatMap(
    ({ startupProfile }) => startupProfile?.companionServices ?? [],
  );
  Object.assign(primary, settings);
  const members = [];
  // The group starts until its services run: a shutdown request before that closes the owner, which ends the start.
  const requested = primary.onShutdown;
  let ready = false;
  if (requested) primary.onShutdown = () => (ready ? requested() : owner.close());
  const owner = await createSimulator({ ...primary, [PORTAL_GROUP]: group });
  try {
    for (const portal of additionalPortals) {
      const member = await group.attach(() =>
        createSimulator({
          ...sharedPortalOptions(primary, portal),
          runtime,
          onShutdown: primary.onShutdown ?? (() => owner.close()),
          [PORTAL_GROUP]: group,
        }),
      );
      // A public close on any listener drains the organization, including services belonging to siblings.
      // Keep the bound listener closer private so the owner can drain each listener without recursing.
      group.closeMembers.push(member.close);
      member.close = owner.close;
      members.push(member);
    }
    // The organization was seeded with the tables of the first site: those of the others need their privileges too.
    // At a simulation level that is a part of the start, as the sources of each site are: a Solution role can get a privilege on
    // such a table, and the layer that records it is schema.
    const seed = () => group.organization?.seedTables();
    const { storageAdapter } = owner.store;
    await (storageAdapter ? storageAdapter.bootstrap(seed, () => owner.store.state) : seed());
    // All listeners and scoped datasets must be ready before starting any service.
    group.complete = true;
    await group.launchCompanions(group.companionPortals);
    if (!options.signal?.aborted) group.organizationHost.resume();
    ready = true;
    return Object.assign(owner, { additionalPortals: members });
  } catch (error_) {
    await owner.close().catch((cleanupError) => {
      if (!Object.isExtensible(error_)) return;
      error_.cleanupErrors = [...(error_.cleanupErrors ?? []), ...(cleanupError.errors ?? [cleanupError])];
    });
    // A member that attached while the owner was closing.
    await Promise.allSettled(group.closeMembers.map((closeMember) => closeMember()));
    throw error_;
  }
}

export async function createSimulator(options) {
  const call = 'createSimulator(options)';
  assertKnownOptions(call, options, SIMULATOR_OPTIONS);
  assertPortalEntries(call, options);
  assertSignal(call, options?.signal);
  // The portals of a group start one after another, then their services: the call for the group ends that start.
  if (options?.[PORTAL_GROUP]) return startWith(options.signal, call, options);
  const start = startSignal(options?.signal),
    writes = recordStart();
  try {
    const simulator = await writes.run(() =>
      startWith(start.signal, call, start.signal ? { ...options, signal: start.signal } : options),
    );
    // From here on the start has succeeded, and an abort has no effect.
    start.release();
    try {
      await writes.keep();
    } catch (error_) {
      // Work that waited for the start failed: the caller gets no runtime to close.
      await simulator.close();
      throw error_;
    }
    return simulator;
  } catch (error_) {
    // The release of the state file has done this already; a start without one may have written pack data.
    const undone = await Promise.allSettled([writes.undo()]);
    const failures = undone.filter(({ status }) => status === 'rejected').map(({ reason }) => reason);
    if (failures.length && Object.isExtensible(error_))
      error_.cleanupErrors = [...(error_.cleanupErrors ?? []), ...failures];
    start.release();
    throw error_;
  }
}

const startWith = (signal, call, options) =>
  abortable(
    signal,
    () => startConfigured(call, options),
    (simulator) => simulator.close(),
  );

async function startConfigured(call, options) {
  // config and site, or projectFile: the options a started runtime of that configuration gets (configured-runtime.mjs).
  const resolved = selectsConfiguration(options)
    ? await (await import('./lib/configured-runtime.mjs')).expandConfiguredOptions(call, options)
    : options;
  requireRuntimeSources(call, resolved);
  return atOwnOrigin(companionOptions(withProfileProviders(resolved)), startSimulator);
}

async function startSimulator(options) {
  const runtime = runtimeSettings(options.runtime);
  // A runtime that persists its state (every level but dry-run, simulation-settings.mjs) holds its state file for as
  // long as it runs (lib/state-file-claim.mjs): a second runtime on the same file is refused before it reads or
  // writes anything. The host takes the claim where it first needs the file, after it has checked its options.
  const level = (options.simulation ?? options.project?.simulation)?.level ?? null;
  assertRuntimeIntent('createSimulator(options)', options, runtime.kind);
  if (options.additionalPortals !== undefined) return createPortalGroup(options, runtime);
  const stateClaim = claimOrganizationState(options, level);
  if (runtime.kind !== 'power-pages') {
    const { createStandaloneRuntime } = await import('./lib/standalone-runtime.mjs');
    try {
      const standalone = await createStandaloneRuntime({ ...options, runtime, [STATE_CLAIM]: stateClaim });
      stateClaim?.describe({ url: standalone.url ?? standalone.origin ?? null });
      return standalone;
    } catch (error) {
      await stateClaim?.release();
      throw error;
    }
  }
  const owners = new Set();
  try {
    const simulator = await createPowerPagesSimulator({
      ...options,
      runtime,
      [RECORD_OWNERS]: owners,
      [STATE_CLAIM]: stateClaim,
    });
    stateClaim?.describe({ url: simulator.url ?? null });
    return simulator;
  } catch (error) {
    // The composed host closes first, then the record storage. A close failure never replaces the startup error: it is
    // listed on error.cleanupErrors.
    const cleanupErrors = [];
    const attempt = async (close) => {
      try {
        await close();
      } catch (closeError) {
        cleanupErrors.push(closeError);
      }
    };
    for (const owner of owners) await attempt(() => owner.closeHost?.());
    for (const owner of owners) await attempt(() => owner.closeRecordStorage?.());
    await attempt(() => stateClaim?.release());
    if (cleanupErrors.length && Object.isExtensible(error))
      error.cleanupErrors = [...(error.cleanupErrors ?? []), ...cleanupErrors];
    throw error;
  }
}

/* NOSONAR: single-pass routine, splitting it would change shared state */ async function createPowerPagesSimulator({
  [PORTAL_GROUP]: portalGroup = null,
  [RECORD_OWNERS]: recordOwners,
  [STATE_CLAIM]: stateClaim = null,
  [SHARED_TRACES]: sharedTraces = null,
  [OWN_ORIGIN]: ownOrigin = null,
  [TOKEN_SIGNING_KEY]: tokenSigningKey = null,
  runtime: runtimeOption,
  modelDriven: modelDrivenOption,
  sourceDir,
  stateFile,
  persistence,
  personaContexts: personaContextsOption = {},
  identityProvider: identityProviderOption = {},
  dataverse: dataverseOption = null,
  dataverseCertificateFile = null,
  personaInstance = null,
  startupProfile,
  preset,
  presetMode = 'always',
  presetConfiguration = 'data-only',
  // Replace these applied startup datasets, or the rules of the state's preset, by what the loaded packs now provide.
  refreshDatasets = [],
  refreshRules = false,
  port = 0,
  host = '127.0.0.1',
  origin,
  watch = true,
  // Test seam: the source watcher factory (lib/source-watcher.mjs); not a documented option.
  sourceWatcher = watchSources,
  sourceMaps = true,
  initial,
  liveBridge,
  solutionRoots = [],
  solutionOrder = 'derived',
  analysisLimits,
  environmentVariables = {},
  project = null,
  simulation: simulationOption,
  // The toolkit catalogue takes precedence over a generated runtime project.
  setup = null,
  // Explicit external pack modules for embedded runtimes and project-owned tests.
  dataPacks = [],
  packs = [],
  localOverrides: overridesOption,
  compat = {},
  head = {},
  projectRoot = process.cwd(),
  deploymentProfile,
  deploymentProfiles,
  // Files with local corrections of the export, or one of the words of their switch (lib/corrections-settings.mjs).
  corrections: correctionsOption,
  onShutdown,
  onStartup,
  // Whether the configuration files changed since the start (lib/configuration-watch.mjs); the CLI passes it.
  configurationCheck = null,
  // What the CLI found in the configuration files themselves (lib/settings-without-effect.mjs).
  configurationFindings = [],
  // Cancels the start (lib/start-signal.mjs). It has no effect on the running host.
  signal,
  richTextCompatibility: richTextCompatibilityOverride,
  // Per-site observed configuration ({ loginPath }; lib/project-config.mjs).
  observed: observedOption = null,
  render: renderOption,
  platform: platformOption = withoutEvidence(initial?.simulator?.platformDefaults ?? null),
  // `serve` refuses a source with zero recognised pages, naming its layout
  // (lib/source-dialect.mjs); embedded uses (tests, tools) may serve page-less fixtures.
  requirePortalSource = false,
  // Whether this runtime may send any write to the live environment (CLI --allow-live-writes).
  // Without it every live create, update and delete is refused, whatever the /_sim switch says.
  allowLiveWrites = false,
  // What a test run states about this runtime (lib/runtime-intent.mjs).
  localOnly = false,
  enforcePermissions = false,
  // The toolkit's state directory (.paqvilo): companion services record their processes there, so that a later start or
  // stop can end the ones a killed runtime left behind. Without it nothing is recorded.
  stateDir,
  // Idle time without body bytes after which close() ends a request whose body stopped arriving.
  shutdownBodyIdleMs,
  // Local time limit (ms) of one exported server-logic run, default 5 s, at most ServerLogic/TimeoutInSeconds.
  serverLogicTimeoutMs,
  // The site's data model for a YAML source ("standard" or "enhanced"; lib/importer.mjs): a
  // .powerpages-site export does not record it and defaults to enhanced.
  dataModel,
  authorizationModel,
  bootstrapVersion,
  importedSources,
  contentPolicyDefaults: policyDefaults = {},
  // Names of the registered settings the caller's configuration authored (config-keys.mjs configuredSettingKeys); null: not known.
  configuredSettings = null,
  // Registered settings this host does not read itself (mirage/lib/config-keys.mjs); persona instances inherit them.
  ...settingOptionsRest
} = {}) {
  const sharedOrganization = portalGroup?.store ? portalGroup : null;
  const siteScope = portalGroup?.current();
  assertServerLogicTimeout(serverLogicTimeoutMs, 'serverLogicTimeoutMs');
  const startedAt = performance.now(),
    bootstrapTimings = {};
  // When the sources in force began to be read: the watcher announces what changed after that.
  let sourcesReadAt = Date.now();
  // The runtime log stream (D-M-4): every line goes to a bounded ring (mirage.logs.retain, default 2000; 0 keeps none) that
  // GET /_sim/api/logs reads, and is serialised only for /__sim/events?channels=logs subscribers. A line names the span it
  // was emitted in (traceId/spanId, null outside any span) unless its payload names them. ponytail: Array#shift ring, a
  // circular buffer if retain ever grows past tens of thousands.
  const logRetain = settingOptionsRest.logs?.retain ?? LOG_RETAIN_DEFAULT;
  const logLines = [],
    logClients = sseClients();
  let logSequence = 0,
    logDropped = 0,
    logTraces = null,
    logClock = null;
  const publishLog = (type, payload = {}) => {
    const span = 'traceId' in payload || !logTraces?.enabled ? null : logTraces.current();
    const line = {
      sequence: ++logSequence,
      type,
      time: new Date().toISOString(),
      // The time of a server whose clock was moved (time-control.mjs); `time` stays the computer's.
      ...(logClock?.moved ? { serverTime: new Date(logClock.now()).toISOString() } : {}),
      level: 'info',
      traceId: span?.traceId ?? null,
      spanId: span?.spanId ?? null,
      ...payload,
    };
    if (logRetain > 0) {
      logLines.push(line);
      if (logLines.length > logRetain) {
        logLines.shift();
        logDropped++;
      }
    }
    if (logClients.size) logClients.send(`event: log\ndata: ${JSON.stringify(line)}\n\n`);
  };
  const startupPhase = (phase) => {
    const elapsedMs = Math.round(performance.now() - startedAt);
    publishLog('startup', {
      phase,
      elapsedMs,
      message:
        phase === 'listener-ready'
          ? `Runtime ready at ${localOrigin} after ${elapsedMs} ms.`
          : `Startup phase ${phase} at ${elapsedMs} ms.`,
      ...(phase === 'listener-ready' ? { origin: localOrigin } : {}),
    });
    try {
      Promise.resolve(onStartup?.({ phase, elapsedMs: Math.round(performance.now() - startedAt) })).catch(() => {});
    } catch {
      /* progress observer only */
    }
    // A host that is ready closes through its handle: createSimulator does it for a signal that aborts this late.
    if (phase !== 'listener-ready') throwIfAborted(signal);
  };
  startupPhase('configuration');
  void loadedImplementation(); // walks the toolkit's files while the sources load
  const simulation = simulationSettings(simulationOption ?? project?.simulation);
  // Which Mirage this is (GET /.well-known/paqvilo, lib/runtime-identity.mjs); an invalid instance name refuses the start.
  const runtimeIdentity = createRuntimeIdentity({
    kind: 'power-pages',
    site: setup?.site ?? project?.portal ?? null,
    sourceDir,
    projectRoot,
    configFile: setup?.config ?? setup?.project ?? project?.configFile ?? null,
  });
  // Dry run starts from source and pack DATA in memory. No state, asset, source
  // cache, evidence or certificate file is created by the runtime.
  if (!persistentLevel(simulation?.level)) stateFile = null;
  policyDefaults = resolvePolicyDefaults(policyDefaults);
  personaContextsOption = personaContextSettings(personaContextsOption);
  const providerSettings = identityProviderSettings(identityProviderOption),
    providerAssets = identityProviderAssets(providerSettings, projectRoot);
  port = runtimePort(port, 0);
  if (typeof sourceMaps !== 'boolean') throw error('sourceMaps must be true or false.');
  const render = renderSettings(renderOption);
  const localOverrides = overridesOption ?? resolveLocalOverrides({ compat, head }, projectRoot);
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) throw error('The simulator binds only to loopback.');
  if (dataModel != null && !DATA_MODELS.includes(dataModel))
    throw error(`dataModel must be standard or enhanced, not ${JSON.stringify(dataModel)}.`);
  platformFact('authorizationModel', authorizationModel);
  platformFact('bootstrapVersion', bootstrapVersion);
  const facts = declaredFacts({ dataModel, authorizationModel, bootstrapVersion });
  // A code-site project serves the site in its .powerpages-site/ folder (lib/source-dialect.mjs).
  sourceDir = portalSourceDir(sourceDir);
  const profileConfig = resolveDeploymentProfiles(deploymentProfiles, projectRoot, {
    sourceDir,
    sourceRoot: projectRoot,
  });
  if (deploymentProfile && Object.keys(profileConfig.profiles).length) throw error(bothProfileKinds(deploymentProfile));
  const startCorrections = resolveCorrections(correctionsOption, projectRoot);
  // A choice in /_sim/ replaces the switch that the start stated.
  let corrections = startCorrections;
  const deploymentPin = portalDeploymentPin(portalGroup ? sourceDir : null);
  let persistedPin = deploymentPin.read(
    (sharedOrganization?.store.state ?? personaInstance?.copied?.state ?? initial)?.simulator,
  );
  let restoredState, restoredStorage;
  if (stateFile && !sharedOrganization) {
    const preloadStarted = performance.now();
    await stateClaim?.take();
    try {
      const { StateStorage, readStateFile } = await import('./lib/state-storage.mjs');
      if (!simulation) {
        restoredStorage = new StateStorage(stateFile, persistence);
        restoredState = await restoredStorage.load({ known: personaInstance?.ownerState?.() });
        recordOwners?.add({ closeRecordStorage: () => restoredStorage?.recordSession?.close() });
      }
      persistedPin = deploymentPin.read(
        (restoredState ?? (await readStateFile(stateFile, { sections: ['simulator'] }))).simulator,
      );
    } catch (cause) {
      if (cause.code !== 'ENOENT') throw cause;
    }
    bootstrapTimings.profilePinMs = Math.round(performance.now() - preloadStarted);
    bootstrapTimings.statePreloadMs = restoredState === undefined ? 0 : bootstrapTimings.profilePinMs;
  }
  const pinFromState = stateFile && personaInstance?.deploymentProfile === undefined && persistedPin !== null;
  if (personaInstance?.deploymentProfile !== undefined) persistedPin = personaInstance.deploymentProfile;
  const loadProfiles = async (pin, pinOptions) => {
    const loaded = await loadPortalProfile(
      { deploymentProfiles: profileConfig, corrections, deploymentProfile },
      pin,
      pinOptions,
    );
    return ownOrigin ? ownOrigin.profile(loaded) : loaded;
  };
  let activeProfiles = await loadProfiles(persistedPin, {
    pinStateFile: pinFromState ? path.resolve(stateFile) : null,
  });
  // Bootstrap : portal export + ordered solution layers -> mappings, schemas,
  // permission model. Parsed solution files are cached beside the state file and
  // reused only for files whose size/mtime/ctime/inode are unchanged.
  // Options are validated before any source read starts, so a rejected option leaves no
  // read running against the source directory.
  // They are read here once: a switch to a profile with other values asks for a restart (profileFindings).
  const observedSettings = observedConfig(observedOption, 'observed', { deploymentProfiles: profileConfig });
  const observedOf = (profile) => observedForProfile(observedSettings, profileConfig, profile);
  const observedProfile = activeProfiles.profile;
  const observed = observedOf(observedProfile);
  const frameReadiness = createFrameReadiness({ diagnostic: (entry) => recordDiagnostic(entry) });
  // The hosted edge in front of the site (observed IP restriction and WAF custom rules; lib/edge-access.mjs).
  const edgeAccess = createEdgeAccess({ observed: () => portal?.observed ?? null, now: () => store.clock.now() });
  const webFileCdn = createWebFileCdn();
  const setupHandler = await createSetupHandler({
    directory: projectRoot,
    ...(setup ?? (project?.configFile ? { project: project.configFile } : {})),
    runtime: { product: 'Mirage', sourceDir },
  });
  bootstrapTimings.configurationMs = Math.round(performance.now() - startedAt);
  // The caches of the sources look at the files the watcher reports, instead of at every file (restartWatcher).
  const sourceChanges = new SourceChanges(sourceDir);
  const sourceBytes = new SourceBytes({ changes: sourceChanges.reader() });
  // With an import to reuse, the digest says whether that import is current, so it reads at once. Without one the first
  // import comes first and the digest takes the files that it read: each of them is looked at once for both.
  const startReads = importedSources ? null : new SourceStartReads();
  const firstImport = startReads ? Promise.withResolvers() : null;
  const digestSources = () => sourceDirectoryDigest(sourceDir, { bytes: sourceBytes, reads: startReads ?? undefined });
  const sourceDigest = firstImport
    ? firstImport.promise.then(digestSources).finally(() => startReads.end())
    : digestSources();
  // Awaited below; a bootstrap failure before then must not leave an unhandled rejection.
  sourceDigest.catch(() => {});
  // Portal imports keep duplicate-copy commit lookups beside the state file
  // (cache/portal-sources.json), so a restart does not ask git again for unchanged files.
  const portalCacheFile = stateFile
    ? path.join(path.dirname(path.resolve(stateFile)), 'cache', 'portal-sources.json')
    : null;
  // What earlier imports of this runtime read and parsed: an import reads only the files that changed since.
  const portalSourceCache = new PortalSourceCache({
    changes: sourceChanges.reader(),
    from: importedSources?.portalSources,
    shared: true,
    reads: startReads,
  });
  const scriptSourceCache = new PortalSourceCache({ changes: sourceChanges.reader(), shared: true });
  const sourceIndexCache = new SourceIndexCache({ changes: sourceChanges.reader() });
  let sourcePortal;
  const fromSources = (imported) =>
    withObserved(withCapturedWebFiles(imported, { stateFile, origin: URL.parse(origin)?.origin }), observed);
  const importSource = async (recordOverrides = {}, profiles = activeProfiles) => {
    startupPhase('portal-import');
    const started = performance.now();
    const cache = await SolutionFileCache.open(portalCacheFile);
    const imported = fromSources(
      await importProfiledPortal(sourceDir, profiles, {
        profileName: deploymentProfile,
        ...facts,
        cache,
        sources: portalSourceCache,
        recordOverrides:
          portalGroup && sourcePortal ? recordsOfWebsite(recordOverrides, sourcePortal.website) : recordOverrides,
      }),
    );
    await cache.save();
    cache.release();
    bootstrapTimings.portalCache = { ...cache.stats, file: portalCacheFile };
    bootstrapTimings.portalMs = Math.round(performance.now() - started);
    bootstrapTimings.portalFiles = portalSourceCache.stats;
    return imported;
  };
  sourcePortal =
    importedSources?.sourceDir === sourceDir &&
    isDeepStrictEqual(importedSources.pagesFile, activeProfiles.pagesFile) &&
    importedSources.profilesFingerprint === activeProfiles.fingerprint &&
    importedSources.deploymentProfile === deploymentProfile &&
    isDeepStrictEqual(declaredFacts(importedSources), facts) &&
    !persistedPin &&
    importedSources.portalDigest === (await sourceDigest)
      ? fromSources(importedSources.portal)
      : await importSource();
  // The digest takes what this import read; a later import looks at the disk for itself.
  startReads?.seal();
  firstImport?.resolve();
  // A source with zero recognised pages is not a portal: `serve` fails loudly, naming its layout.
  if (requirePortalSource) assertPortalSource(sourcePortal);
  let portal = sourcePortal;
  let solutionMetadata = {
      componentSchemas: {},
      diagnostics: [],
      summary: null,
      fingerprint: '',
    },
    solutionData = {
      mappings: {},
      relationships: {},
      diagnostics: [],
      stats: {},
      roots: [],
      layers: [],
      environmentVariables: [],
      fingerprint: '',
    };
  const solutionCacheFile = stateFile
    ? path.join(path.dirname(path.resolve(stateFile)), 'cache', 'solution-sources.json')
    : null;
  let operationWorkflows = new Map();
  let solutionOperations = { serverLogics: [], cloudFlows: [] };
  let codeComponents = { controls: new Map(), assets: new Map(), diagnostics: [] };
  // pcf.sources build outputs (lib/pcf-sources.mjs): layered after the Solutions, so a local build supersedes its export.
  let pcfLayers = [];
  // pcf.platformLibraries: the project's React, ReactDOM and Fluent UI files the Power Pages host loads (lib/pcf-sources.mjs).
  let pcfPlatform = { libraries: [], assets: new Map() };
  const modelDrivenSettingsValue = modelDrivenSettings(modelDrivenOption);
  let clientResources = { resources: [], assets: new Map(), pcf: { controls: [] } };
  // Source import diagnostics arrive before recordDiagnostic exists; they are buffered and replayed into it.
  const earlySourceDiagnostics = [];
  let sourceDiagnostic = (entry) => earlySourceDiagnostics.push(entry);
  let solutionInventory = [],
    solutionScan = null;
  // The code component catalogue of a scan and the pcf.sources build outputs layered after it.
  async function loadCodeComponents(scan) {
    const buildLayers = await pcfBuildLayers(settingOptionsRest.pcf, {
      diagnostic: (entry) => sourceDiagnostic(entry),
    });
    const platform = await pcfPlatformLibraries(settingOptionsRest.pcf, {
      diagnostic: (entry) => sourceDiagnostic(entry),
    });
    const catalogue = await importCodeComponents([...scan.layers, ...buildLayers], {
      retainBytes: true,
      ...pcfImportOptions(settingOptionsRest.pcf),
    });
    return { pcfLayers: buildLayers, pcfPlatform: platform, codeComponents: catalogue };
  }
  const loadClientResources = (scan, catalogue) =>
    importModelDrivenResources(scan.layers, {
      codeComponents: catalogue,
      clientSources: modelDrivenSettingsValue.clientSources,
      projectRoot,
      diagnostic: (entry) => sourceDiagnostic(entry),
    });
  // A change set inside control folders only (a Solution layer's Controls folder or a pcf.sources build output) reloads the
  // code components alone; anything else takes the full reload.
  // A manifest or identity file of a Solution layer is part of the Solution inventory (scan): its change takes the full
  // reload. pcf.sources build outputs are not in the inventory, so a rebuild (which rewrites its manifest) stays here.
  const controlSourcesOnly = (changed) => {
    if (!changed.length || !solutionScan) return false;
    // In every spelling: the watcher reports a linked folder as configured, a layer has its real path.
    const below = (folder) => spellings(folder).map((name) => name + path.sep);
    const within = (names, trees) => names.some((name) => trees.some((tree) => name.startsWith(tree)));
    const solutionTrees = solutionScan.layers
      .filter((layer) => layer.type === 'directory')
      .flatMap((layer) => below(path.join(layer.dir, 'controls')));
    const buildTrees = [
      ...(settingOptionsRest.pcf?.sources ?? []).map((source) => source.path),
      ...pcfLayers.map((layer) => layer.dir),
    ].flatMap(below);
    const inventoried = /^controlmanifest\.xml(?:\.data\.xml)?$/i;
    return changed.every((file) => {
      const names = spellings(file);
      return within(names, buildTrees) || (within(names, solutionTrees) && !inventoried.test(path.basename(file)));
    });
  };
  // The whole reload of a change set inside control folders: the code component catalogue and the model-driven client
  // resources are imported again; the PCF findings of the previous catalogue are replaced, never accumulated. False when
  // the Solutions were read again meanwhile (a deployment profile switch): the full reload then reads everything.
  async function reloadCodeComponentSources() {
    const stale = diagnostics.list().filter((entry) => /^(?:MODEL_)?PCF_/.test(entry.code ?? ''));
    const scan = solutionScan;
    const components = await loadCodeComponents(scan);
    const resources = await loadClientResources(scan, components.codeComponents);
    // Queued with configuration changes: the other sources are the ones in force when these are adopted.
    return change(async () => {
      if (scan !== solutionScan) return false;
      const candidate = { ...currentSources(), ...components, clientResources: resources };
      candidate.solutionMetadata = {
        ...solutionMetadata,
        modelDrivenRibbonDocuments: resources.ribbonDocuments,
        modelDrivenAppActions: resources.appActions,
      };
      candidate.fingerprint = await calculateFingerprint(undefined, candidate);
      candidate.renderer = await publishing.prepare(candidate, () => warmRendererInSteps(buildRenderer()));
      adoptSources(candidate);
      diagnostics.remove(stale);
      return true;
    });
  }
  // The Solution sources the organization uninstalled; none until the state is restored.
  let uninstalledSolutions = () => [];
  const loadSolutions = async (options) => (await readSolutions(options)).publish();
  // Reads the Solution sources for a portal; only publish() puts them in force. `sources` are what publish() assigns.
  async function readSolutions({ reuseImported = false, source = portal, profiles = activeProfiles } = {}) {
    if (
      !solutionRoots.length &&
      settingOptionsRest.selectedPluginRoot == null &&
      !modelDrivenSettingsValue.clientSources?.length &&
      !settingOptionsRest.pcf?.sources?.length &&
      !settingOptionsRest.pcf?.platformLibraries?.length
    )
      return { data: solutionData, sources: {}, publish() {} };
    startupPhase('solution-import');
    const started = performance.now();
    const cache = await SolutionFileCache.open(solutionCacheFile);
    const previous =
      reuseImported &&
      importedSources?.solutionOrder === solutionOrder &&
      JSON.stringify(importedSources.solutionRoots) === JSON.stringify(solutionRoots)
        ? (importedSources.solutionScan?.uncorrected ?? importedSources.solutionScan)
        : undefined;
    const exported = withoutSolutions(
      await scanSolutionSources(solutionRoots, { cache, order: solutionOrder, previous, analysisLimits }),
      uninstalledSolutions(),
    );
    const firstProfiles = sharedOrganization?.profiles[0];
    const scan = firstProfiles
      ? await correctSharedSolution(profiles, firstProfiles, exported, { starting: !solutionScan })
      : await withCorrectedSolution(profiles, exported);
    // Every re-scan (reload, deployment profile pin) is checked against the last accepted scan before anything is assigned;
    // a rejected scan never becomes the baseline.
    if (solutionScan) assertReloadableScan(solutionScan, scan);
    else assertReadableRoots(scan);
    const lcid = project?.lcid ?? dataverseOption?.localeId ?? 1033;
    const sideHashes = solutionSideFileHashes(scan.layers, scan.cache);
    // An unchanged scan reuses the parsed schema and data. Side files sit outside the scan, so each reused object is copied
    // with this load's content fingerprint; the imported objects are never changed in place.
    // Imported sources were read with corrections of their own.
    const reuse =
      exported === previous &&
      importedSources.solutionScan.correctionsKey === scan.correctionsKey &&
      importedSources.solutionSchema?.lcid === lcid;
    const schema = reuse
      ? {
          ...importedSources.solutionSchema,
          contentFingerprint: solutionContentFingerprint(scan.layers, { lcid, sideHashes }),
        }
      : buildSolutionSchema(scan, { lcid, sideHashes });
    bootstrapTimings.solutionReuse = { scan: exported === previous, schema: reuse };
    const workflows = await importOperationWorkflows(scan.layers);
    const operations = await importSolutionOperationSources(scan.layers, source.website);
    const components = await loadCodeComponents(scan);
    const [metadata, data] = await Promise.all([
      importSolutionMetadata(solutionRoots, {
        portal: source,
        entities: [...new Set([...Object.keys(schema.tables), ...portalMetadataEntities(source)])],
        scan,
        schema,
        sideHashes,
        observed,
        lcid,
        pluginAssemblyBuilds: settingOptionsRest.pluginAssemblyBuilds,
        pluginAssemblySources: settingOptionsRest.pluginAssemblySources,
        selectedPluginRoot: settingOptionsRest.selectedPluginRoot,
      }),
      reuse
        ? { ...importedSources.solutionData, schema, contentFingerprint: schema.contentFingerprint }
        : importSolutionData(solutionRoots, { scan, schema, lcid }),
    ]);
    metadata.modelDrivenApps = solutionApps(scan, { lcid, projectRoot });
    const resources = await loadClientResources(scan, components.codeComponents);
    metadata.modelDrivenRibbonDocuments = resources.ribbonDocuments;
    metadata.modelDrivenAppActions = resources.appActions;
    // Only a borrowed scan needs its parses copied. A rescan already filled this cache with the current files.
    if (scan.cache !== cache) cache.adopt(scan.cache);
    await cache.save();
    cache.release();
    bootstrapTimings.solutionsMs = Math.round(performance.now() - started);
    bootstrapTimings.solutionCache = { ...cache.stats, processHits: cache.processHits, file: solutionCacheFile };
    const publish = () => {
      [operationWorkflows, solutionOperations] = [workflows, operations];
      [solutionMetadata, solutionData] = [metadata, data];
      [clientResources, solutionInventory, solutionScan] = [resources, sources.solutionInventory, scan];
      ({ pcfLayers, pcfPlatform, codeComponents } = components);
    };
    const sources = {
      ...components,
      operationWorkflows: workflows,
      solutionOperations: operations,
      solutionMetadata: metadata,
      solutionData: data,
      clientResources: resources,
      solutionInventory: currentInventory(scan.inventory ?? []),
      solutionScan: scan,
    };
    return { data, sources, publish };
  }
  await loadSolutions({ reuseImported: true });
  activeProfiles = withDefinedVariables(activeProfiles, solutionData.environmentVariables);
  // Even a portal without project packs needs its own registry for startup and requests.
  const servingPacks = await discoverPacks({ project, portal: sourcePortal, explicit: dataPacks, packs });
  enterStartupPackRegistries(servingPacks.registries);
  const projectPacks = project?.dataPacks?.length || dataPacks.length || packs.length ? servingPacks : undefined;
  // Project pack files saved after this point are not loaded: each is reported once, and again after every reload
  // (lib/pack-change-notice.mjs). `packFileNotice` reports to the diagnostic sink once that exists.
  const changedPackFiles = new Set();
  let packFileNotice = null;
  // A save of the state or of pack DATA in the folder of a pack module changes no pack.
  const isStateOutput = stateOutputFilter({ stateFile });
  let packData = null;
  const releasePackFiles = watchPackFiles(
    (await packModules({ project, explicit: dataPacks })).map((entry) => entry.module),
    (file) => {
      changedPackFiles.add(file);
      packFileNotice?.(file);
    },
    {
      since: sourcesReadAt,
      isOwn: async (file) => isStateOutput(file) || Boolean(await packData?.holdsOwnData(file)),
    },
  );
  recordOwners?.add({ closeHost: releasePackFiles });
  // HTTP endpoints of the packs that serve this portal (built-in and project packs).
  const packConfigurations = configurationPresetReport(projectPacks ?? []);
  const scenes = projectPacks?.scenes ?? new Map();
  packConfigurations.diagnostics = configurationPresetDiagnostics(projectPacks ?? [], {
    portal: sourcePortal,
    metadata: solutionData,
  });
  const packEndpointList = packEndpoints(servingPacks);
  const summaryProvider = collectPackExport(projectPacks ?? [], 'portalSearchSummary').get('provider')?.value;
  const matchPackEndpoint = (endpoint, pathname) => {
    endpoint.pattern.lastIndex = 0;
    return endpoint.pattern.exec(pathname);
  };
  const registeredWebApiErrorTemplates = collectWebApiErrorTemplates(projectPacks ?? []);
  const registeredDataverseErrorTemplates = collectDataverseErrorTemplates(projectPacks ?? []);
  const registeredDataverseMetadataDocument = collectDataverseMetadataDocument(projectPacks ?? []);
  // For the Dataverse API and the Web API of the model-driven apps alike.
  const dataverseAnswers = () => ({
    observed: portal.observed,
    errorTemplates: registeredDataverseErrorTemplates,
    metadataDocument: registeredDataverseMetadataDocument,
  });
  // The sources in force, read through one object. While a reload composes the next state (publishSources), the functions
  // that take part in it read the reload's candidate instead; every other request keeps the sources in force until the
  // commit, which replaces state and sources in one step (source-publication.mjs).
  const publishing = createSourcePublication({
    get portal() {
      return portal;
    },
    get generatedPresets() {
      return generatedPresets;
    },
    get solutionMetadata() {
      return solutionMetadata;
    },
    get solutionData() {
      return solutionData;
    },
    get operationWorkflows() {
      return operationWorkflows;
    },
    get solutionOperations() {
      return solutionOperations;
    },
    get solutionInventory() {
      return solutionInventory;
    },
    get codeComponents() {
      return codeComponents;
    },
    get sourceDependencies() {
      return sourceDependencies;
    },
    get activeProfiles() {
      return activeProfiles;
    },
  });
  const sources = publishing.sources;
  const operationPortal = () => withSolutionOperations(sources().portal, sources().solutionOperations);
  if (siteScope) {
    siteScope.operations = operationPortal;
    siteScope.source = () => sources().portal;
  }
  const bootstrapOptions = (metadata = solutionData) => ({
    origin,
    metadata,
    ...(projectPacks ? { packs: projectPacks } : {}),
  });
  const presetLibraryStarted = performance.now();
  startupPhase('preset-library');
  const bootstrapState = initialState(portal, bootstrapOptions());
  let generatedPresets = bootstrapState.presets;
  bootstrapTimings.presetLibraryMs = Math.round(performance.now() - presetLibraryStarted);
  const implementationFingerprint = await loadedImplementation();
  const runtimeFingerprint = implementationFingerprint;
  const solutionFingerprint = createSolutionFingerprint();
  const calculateFingerprint = async (digest, candidate = null) => {
    const from = candidate ?? {
      portal,
      activeProfiles,
      solutionMetadata,
      solutionData,
      operationWorkflows,
      solutionOperations,
      codeComponents,
    };
    const hash = createHash('sha256')
      .update(runtimeFingerprint)
      .update(await (digest ?? sourceDirectoryDigest(sourceDir, { inSteps: true, bytes: sourceBytes })));
    for (const part of solutionFingerprint(from)) hash.update(part);
    hash.update(from.activeProfiles.fingerprint);
    // Web file bytes a deployment profile supplies can lie outside the export.
    const supplied = await suppliedFilesDigest(suppliedWebFiles(from.portal));
    if (supplied) hash.update(supplied);
    // A pages module can compute other patches from the same text.
    if (from.portal.computedProfileRevision) hash.update(from.portal.computedProfileRevision);
    return hash.digest('hex');
  };
  let fingerprint = await calculateFingerprint(sourceDigest);
  let appliedPermissionModel;
  portalGroup?.profiles.push(() => sources().activeProfiles);
  portalGroup?.portals.push(() => sources().portal);
  const correctionPlans = () =>
    (portalGroup?.profiles ?? [() => sources().activeProfiles]).map((profiles) => profiles().corrections);
  // The folders this portal is read from; no tool writes into those of any portal of the organization.
  const sourceFolders = () => [sources().portal.sourceDir, ...solutionRoots];
  portalGroup?.sourceFolders.push(sourceFolders);
  const solutionBindings = (state) => {
    if (portalGroup) checkSharedVariableCorrections(portalGroup.profiles, portalGroup.portals);
    const bindings = portalGroup ? sharedProfileBindings(portalGroup.profiles) : sources().activeProfiles;
    return {
      // Local values set in _sim (simulator.environmentVariables) win over project-level overrides.
      environmentVariables: Object.fromEntries(
        Object.entries({
          ...bindings.environmentVariables,
          ...environmentVariables,
          ...state.simulator?.environmentVariables,
        }).map(([name, value]) => [name.toLowerCase(), value]),
      ),
      connectionReferences: bindings.connectionReferences,
      variableLayers: environmentVariableLayers({
        local: state.simulator?.environmentVariables,
        startupProfile,
        configured: environmentVariables,
        deployments: portalGroup ? portalGroup.profiles.map((profile) => profile()) : [activeProfiles],
      }),
    };
  };
  // The organization behind the site knows the columns of every Solution table, as a standalone one does: plug-ins, flows,
  // staff apps and the Organization Web API use tables whose portal Web API is off.
  const applySolutions = (state, { owned = false } = {}) => {
    const { portal: site, solutionData: metadata, generatedPresets: presetLibrary } = sources();
    const applied = applySolutionData(state, metadata, {
      owned,
      presetLibrary,
      webApiTables: Object.keys(metadata.mappings),
      ...solutionBindings(state),
    });
    return refreshReferencedTables(applied, portalGroup ? portalGroup.portals.map((read) => read()) : [site], metadata);
  };
  const startPermissionIds = new Set(importedPermissions(portal).map((rule) => rule.id));
  const organizationPortals = () => portalGroup?.portals.map((read) => read()) ?? [portal];
  const organizationWebRoles = () => organizationPortals().flatMap(portalWebRoles);
  // While the portals of a group start, a web role can belong to one that is still missing.
  const refuseContradictingRoles = (permissions, source) =>
    assertLocalRoles(permissions, organizationWebRoles(), source, portalGroup?.complete ?? true);
  // Several portals in one organization use the exported permissions and the local rules by default.
  const permissionSourceOf = (state) => state.simulator?.permissionSource ?? (portalGroup ? 'combined' : 'configured');
  // `state` holds the configured rules as its permissions (restoreConfiguredRules).
  const compilePermissions = (state) => {
    // Compile imported permissions from the requesting website even if a different site led a previous start.
    // The local rules (without imported: true) remain available across the organization.
    const source = sources();
    const inForce = permissionSourceOf(state);
    const visible = websitePermissionState(source.portal, state, { source: inForce, shared: Boolean(portalGroup) });
    const model = buildPermissionModel(source.portal, visible, {
      relationships: source.solutionData.relationships,
      ...(portalGroup ? { source: inForce, shared: true, webRoles: organizationWebRoles() } : {}),
    });
    if (model.source === 'configured') {
      const finding = permissionCopyFinding(source.portal, visible, model.permissions, {
        relationships: source.solutionData.relationships,
        knownIds: startPermissionIds,
      });
      if (finding) model.diagnostics.push(finding);
    }
    model.diagnostics.push(...inactiveDatasetPermissions(state, model.source));
    return { model, state: { ...state, settings: { ...state.settings, ...model.settings } } };
  };
  // A sibling can add a slice, replace the shared preset or choose another grant source. Prepare each website's new grant
  // list before committing, keeping the owner's compiled permissions in the shared checkpoint regardless of the caller.
  const permissionView = {
    compile: compilePermissions,
    publish(model) {
      appliedPermissionModel = model;
    },
  };
  portalGroup?.permissionViews.push(permissionView);
  const preparePermissionViews = (candidate, configured) => {
    const views = portalGroup?.permissionViews ?? [permissionView];
    const models = views.map((view) => (view === permissionView ? candidate.model : view.compile(configured).model));
    Object.assign(candidate.state, permissionSections(configured, models[0], models));
    return () => views.forEach((view, index) => view.publish(models[index]));
  };
  // Every replacement keeps solution-derived mappings, column metadata and seeded rows current.
  const replaceCompiledState = async (
    state,
    {
      expectedRevision = store.snapshotRevision(state) ?? store.revision,
      nested = false,
      owned = false,
      inPlace = false,
    } = {},
  ) => {
    // `inPlace`: `state` is the private working copy of the isolated transaction this runs in, so it is composed without
    // another copy, and other requests get a turn between the steps.
    const turn = inPlace ? giveTurn : null;
    const before = inPlace
      ? { ...store.state, mappings: { ...store.state.mappings }, provenance: structuredClone(store.state.provenance) }
      : store.state;
    const rules = state.configuredPermissions === undefined ? state : restoreConfiguredRules({ ...state });
    const applied = applySolutions(portalGroup ? addWebsiteCopies(rules, organizationPortals()) : rules, {
      owned: owned || inPlace || store.isInitializing() || store.snapshotRevision(state) !== undefined,
    });
    for (const [index, plan] of correctionPlans().entries())
      correctContacts(plan, portalGroup ? portalGroup.portals[index]() : sources().portal, applied);
    const running = organization ?? sharedOrganization?.organization;
    running?.seedMappings(applied);
    if (turn) await turn();
    const candidate = compilePermissions(applied);
    const publishModel = preparePermissionViews(candidate, applied);
    if (turn) await turn();
    sourceComponentStorage?.materialize(candidate.state);
    if (turn) await turn();
    managementStorage?.materialize(candidate.state);
    if (turn) await turn();
    assertStateIntent(candidate.state, intent);
    const keyDiagnostics = sharedOrganization || organization ? recheckSeededKeys(candidate.state, before) : [];
    if (turn) await turn();
    // Source composition produced this private detached candidate; normalization
    // can adopt it without cloning the entire business graph again.
    await store.replaceState(candidate.state, {
      expectedRevision,
      returnSnapshot: false,
      cloneInput: false,
      skipSaveIfUnchanged: true,
      nested,
    });
    await running?.correctUsers(correctionPlans);
    // The reported model changes with the permissions it describes: when the caller's transaction commits.
    const publish = () => {
      publishModel();
      keyDiagnostics.forEach(sourceDiagnostic);
    };
    if (store.inTransaction()) store.onCommit(publish);
    else publish();
  };
  if (!['data-only', 'apply'].includes(presetConfiguration))
    throw new Error('presetConfiguration must be data-only or apply');
  if (!['always', 'bootstrap'].includes(presetMode)) throw new Error('presetMode must be bootstrap or always');
  const stateExisted = stateFile
    ? await fs.stat(stateFile).then(
        () => true,
        (error) => {
          if (error.code === 'ENOENT') return false;
          throw error;
        },
      )
    : false;
  const datasets = profileDatasets(startupProfile?.datasets);
  const startupPreset = {
    ...(startupProfile
      ? {
          profile: startupProfile.name,
          startPath: startupProfile.startPath ?? '/',
          defaultPersona: startupProfile.defaultPersona ?? null,
          datasets: [],
        }
      : {}),
    name: preset ?? null,
    mode: presetMode,
    applied: Boolean(preset && (presetMode === 'always' || !stateExisted)),
  };
  const packState = createPackState({
    state: () => store.state,
    library: () => generatedPresets,
    preset,
    applying: startupPreset.applied,
    stateFile,
    datasets,
    groupDatasets: portalGroup?.datasetIds,
    owner: !sharedOrganization,
    sources: () => ({
      packs: projectPacks ?? [],
      library: generatedPresets,
      records: store.recordContext(),
      portal,
      metadata: solutionData,
      refuseContradictingRoles,
      sameDates: store.recordDates?.onlyMoved(),
    }),
    schema: () => solutionData?.schema,
    refreshDatasets,
    refreshRules,
    diagnostic: (entry) => sourceDiagnostic(entry),
  });
  // What status reports about the startup preset, with the pack changes the kept state does not have yet.
  const startupPresetStatus = () => {
    const drift = packState.drift();
    return { ...startupPreset, ...(drift.length ? { drift } : {}) };
  };
  // This is a receipt for the last completed switch in this process, not a claim about
  // the current contents of the tables or the preset that will run at the next start.
  let lastAppliedPreset = null;
  // Display labels from older runtimes may have leaked into persisted state.
  const policyOrigin = (value) =>
    value === 'runtime state (project default differs)' || String(value ?? '').startsWith('project defaults')
      ? 'project defaults'
      : 'runtime state';
  // A given initial state and a state file may leave the simulator block out, or give part of it. The members that every
  // configuration change checks (validateConfig) then get the values an imported state gets for them (POST
  // /_sim/api/state/import); without them each of those changes was refused. What the state gives keeps its value and
  // its place.
  const intent = { localOnly, enforcePermissions };
  const requiredSimulatorSettings = (simulator) => {
    simulator.mode ??= 'local';
    simulator.pageMode ??= 'local';
    simulator.identity ??= { roles: [] };
    simulator.endpoints ??= [];
    return simulator;
  };
  const seededInitialState = () => {
    const state = initial ? { ...initial } : { ...bootstrapState };
    const explicitPolicy = ['confinePortalPages', 'externalAssets', 'externalFrameOrigins'].some((key) =>
      Object.hasOwn(initial?.simulator ?? {}, key),
    );
    state.simulator = {
      ...state.simulator,
      ...policyDefaults,
      ...initial?.simulator,
      contentPolicySource: !explicitPolicy && Object.keys(policyDefaults).length ? 'project defaults' : 'runtime state',
    };
    requiredSimulatorSettings(state.simulator);
    return applyRuntimeIntent(state, intent);
  };
  const solutionMetadataOverlay = createSolutionMetadataOverlay({
    appsOf: solutionApps,
    tracker: () => store.stateTracker,
    definitions: (state) => (state === store.state ? store.definitionsKey() : null),
    onFullComparison: () => store.whenSettled(modelMetadata),
  });
  const mappedTables = createMappedTables({
    revision: () => (store.inTransaction() && !store.isUnmodifiedRead() ? null : store.dataRevision()),
    readEpoch: () => solutionMetadataOverlay.readEpochToken(),
    tracker: () => store.stateTracker,
    definitions: () => store.definitionsKey(),
  });
  const modelMetadata = () =>
    mappedTables(solutionMetadataOverlay(sources().solutionMetadata, store.state), store.state);
  const storageAdapter = sharedOrganization
    ? sharedOrganization.storageAdapter
    : await createSimulationPersistence({
        settings: simulation,
        packs: projectPacks ?? [],
        stateFile,
        diagnostic: (entry) => sourceDiagnostic(entry),
        copyOf: personaInstance?.copied,
      });
  packData = storageAdapter;
  // The caller's clock, else one whose time the setting `time` and /_sim/api/time move (time-control.mjs).
  const hostClock = sharedOrganization?.store.clock ?? hostClockOf(settingOptionsRest.clock);
  logClock = hostClock;
  // What `paqvilo mirage reset` kept for the start that makes the state again (lib/state-reset.mjs).
  const afterReset = await takeResetNote(sharedOrganization || stateExisted ? null : stateFile);
  let bootstrapStageAt = performance.now();
  const store =
    sharedOrganization?.store ??
    new DataStore({
      unpublished: true,
      deferFirstCheckpoint: Boolean(stateFile && startupPreset.applied),
      ownedState: true,
      file: stateFile,
      persistence,
      storageAdapter,
      // A reclaimed writer lock is a runtime finding (/_sim/api/diagnostics), reported from startup on.
      onLockRecovery: (entry) => sourceDiagnostic(entry),
      onCompactionFailure: (entry) => sourceDiagnostic(entry),
      presetLibrary: generatedPresets,
      platform: platformOption,
      state: restoredState !== undefined ? { version: 1 } : applySolutions(afterReset(seededInitialState())),
      // Host clock/ids (runtime-clock.mjs); the defaults are wall time and random GUIDs.
      clock: hostClock,
      ...(settingOptionsRest.ids ? { ids: settingOptionsRest.ids } : {}),
    });
  if (!sharedOrganization) {
    recordOwners?.add({ closeRecordStorage: () => store.closeHostStorage() });
    portalGroup?.bindStore(store);
  } else {
    siteScope.permissions = () => appliedPermissionModel?.permissions ?? [];
    store.presetLibrary = generatedPresets;
  }
  bootstrapTimings.stateSeedMs = Math.round(performance.now() - bootstrapStageAt);
  const serverTime =
    sharedOrganization?.serverTime ??
    createServerTime({
      store,
      value: settingOptionsRest.time,
      situation: startupProfile?.timeSituation,
      packs: projectPacks ?? [],
      metadataFields: (logical) => organization?.api.metadataFields(logical),
      diagnostic: (entry) => sourceDiagnostic(entry),
    });
  if (!sharedOrganization) serverTime.prepare();
  // The packs of this site keep the dates of their rows fresh too (record-dates.mjs).
  if (sharedOrganization) store.recordDates.addPacks(projectPacks ?? []);
  const pageClock = createPageClock(serverTime, store.clock);
  // The shared organization composition (lib/organization-host.mjs): handler maps, memoised catalogues, providers,
  // backend, Dataverse API, operation-mode selection and the one close order.
  const NO_OVERRIDES = Object.freeze({});
  const operationSetting = settingOptionsRest.operations;
  const operationSettings = portalGroup?.operationSettings ?? {
    profile: startupProfile?.operations,
    profileName: startupProfile?.name,
    pluginRules: { ...startupProfile?.pluginRules, ...settingOptionsRest.pluginRules },
    setting: operationSetting,
  };
  const operationModes =
    sharedOrganization?.operationModes ?? operationLayers({ packs: projectPacks ?? [], ...operationSettings });
  if (portalGroup) portalGroup.operationModes = operationModes;
  const effectiveOperations = operationModes.effective;
  if (!sharedOrganization) installRuleSwitches(store, operationSettings.pluginRules);
  const organizationHost =
    sharedOrganization?.organizationHost ??
    (await composeOrganizationHost({
      store,
      packs: projectPacks ?? [],
      runtime: runtimeOption,
      // Host surfaces under their legacy status keys (capability registry summary()).
      surfaces: () =>
        hostSurfaces({
          host: 'power-pages',
          dataverseApi: dataverseConfig.enabled,
          modelDriven: modelDrivenSettingsValue.enabled !== false,
        }),
      inventory: () => sources().solutionInventory,
      localOrigin: () => localOrigin ?? null,
      codeApps: () => codeAppRecords,
      projectRoot,
      config: {
        uploadedAssemblies: settingOptionsRest.uploadedAssemblies ?? 'clr',
        pluginAssemblyBuilds: settingOptionsRest.pluginAssemblyBuilds,
        pluginOutbound: settingOptionsRest.pluginOutbound,
        webhookOrigins: settingOptionsRest.webhookOrigins,
        pluginSandboxAssemblies: settingOptionsRest.pluginSandboxAssemblies ?? null,
        connections: settingOptionsRest.connections,
        secrets: settingOptionsRest.secrets,
        providers: settingOptionsRest.providers,
        localServices: settingOptionsRest.localServices,
        canvas: settingOptionsRest.canvas,
        connectorScripts: settingOptionsRest.connectorScripts,
      },
      // The state directory (file and note bytes under <stateDir>/blobs) follows simulation-settings.mjs stateDirectoryOf.
      stateFile,
      simulation,
      sources: {
        readMetadata: (fn, options) => solutionMetadataOverlay.withReadEpoch(fn, options),
        plugins: () => sources().solutionMetadata.plugins,
        workflows: () => sources().operationWorkflows,
        layers: () => sources().solutionData?.layers ?? [],
      },
      sourcesKey: () => {
        const { portal: site, solutionMetadata, operationWorkflows, solutionOperations } = sources();
        return [portalGroup?.current().source() ?? site, solutionMetadata, operationWorkflows, solutionOperations];
      },
      overrides: () => effectiveOperations(store.state.simulator?.operations ?? NO_OVERRIDES),
      overrideSource: (key) => operationModes.source(key, store.state.simulator?.operations),
      nameSteps: operationModes.nameSteps,
      portalOperations: () => portalGroup?.current().operations() ?? operationPortal(),
      workflowOverrides: () => store.state.dataverse?.workflowOverrides ?? {},
      // Provider composition reports before recordDiagnostic exists; sourceDiagnostic buffers those and then forwards.
      diagnostic: (entry) => sourceDiagnostic(entry),
      timeoutMs: () => environmentValue('pluginTimeoutSeconds', dataverseConfig.pluginTimeoutSeconds) * 1000,
      clock: hostClock,
      ids: settingOptionsRest.ids,
      scheduler: settingOptionsRest.scheduler,
      trace: settingOptionsRest.trace,
      traces: sharedTraces,
    }));
  // Attached portals share the organization but can match different packs.
  const runWithPortalPacks = (fn) => organizationHost.run(fn, servingPacks.registries);
  // A startup that fails after composition closes the host (createSimulator), with the same close order as close().
  if (!sharedOrganization) recordOwners?.add({ closeHost: () => runWithPortalPacks(() => organizationHost.close()) });
  const {
    handlers: { operations: registeredOperations },
    operations,
  } = organizationHost;
  const workflowsView = organizationHost.workflows;
  const codeApps = codeAppSettings(settingOptionsRest.codeApps);
  const presetNotFound = (name) =>
    error(
      `Preset '${name}' not found; GET /_sim/api/presets lists this runtime's presets and paqvilo mirage --help the registry presets.`,
      404,
    );
  startupPhase('state-restore');
  bootstrapStageAt = performance.now();
  if (!sharedOrganization)
    await store.init({
      restoredState,
      restoredStorage,
      prepare: packState.prepare,
      importDiagnostics: (initial ?? bootstrapState).simulator?.importDiagnostics,
    });
  if (!sharedOrganization) serverTime.restore();
  // eslint-disable-next-line no-useless-assignment -- Release bootstrap snapshots before long-lived route closures.
  restoredState = restoredStorage = undefined; // NOSONAR: reviewed, a rewrite would not preserve behaviour
  bootstrapTimings.stateRestoreMs =
    Math.round(performance.now() - bootstrapStageAt) + (bootstrapTimings.statePreloadMs ?? 0);
  bootstrapTimings.stateRestore = {
    existed: stateExisted,
    journal: store.storage?.journal ?? false,
    bytes: stateFile ? ((await fs.stat(stateFile).catch(() => null))?.size ?? 0) : 0,
  };
  uninstalledSolutions = () => uninstalledSources(store.state);
  if (uninstalledSolutions().length) {
    await loadSolutions();
    generatedPresets = initialState(portal, bootstrapOptions()).presets;
    store.presetLibrary = generatedPresets;
    fingerprint = await calculateFingerprint(sourceDigest);
  }
  if (Object.keys(store.state.simulator?.modelDriven?.records ?? {}).length) {
    sourcePortal = await importSource(store.state.simulator.modelDriven.records);
  }
  // A state file without the simulator block (hand-written or older) starts with the block a new state gets, and one
  // with part of the block with the members every configuration change checks.
  store.state.simulator ??= seededInitialState().simulator;
  requiredSimulatorSettings(store.state.simulator);
  if (!sharedOrganization) applyRuntimeIntent(store.state, intent);
  if (!sharedOrganization)
    store.state.simulator.contentPolicySource = policyOrigin(store.state.simulator.contentPolicySource);
  if (personaInstance)
    Object.assign(store.state.simulator, { mode: 'local', pageMode: 'local', live: { enabled: false } });
  portalGroup?.siteTables.push(siteTables);
  // Read-only site tables (see siteTables).
  store.setSiteTables(portalGroup ? sharedSiteTables(siteTables, portalGroup.siteTables) : siteTables);
  store.setObserved(observed); // observed anonymousDataAccess for table permissions
  // Simulated Dataverse API (lib/dataverse-api.mjs): started before the portal listens, closed by close().
  // Managed identity mode uses the same validated configuration on every runtime surface.
  const dataverseInput = dataverseInputSettings(dataverseOption);
  const dataverseConfig = dataverseSettings({
    ...dataverseInput,
    localeId: project?.lcid ?? dataverseInput?.localeId ?? 1033,
  });
  const managedIdentityMode = dataverseConfig.managedIdentity?.mode ?? 'appservice';
  const siteProjection = () => powerPagesTables(sources().portal, modelMetadata());
  portalGroup?.projections.push(siteProjection);
  const managementStorage =
    sharedOrganization?.managementStorage ??
    createModelDrivenStorage({
      store,
      tables: portalGroup ? () => sharedManagementTables(portalGroup.projections) : siteProjection,
      overlayOf: portalGroup
        ? (table, row, previous) => sharedOverlay(managementOverlay, table, row, previous)
        : managementOverlay,
    });
  const sourceComponentStorage =
    sharedOrganization?.sourceComponentStorage ??
    createSourceSolutionComponentStorage({
      store,
      components: () => sources().solutionMetadata.sourceComponents,
      layers: () => sources().solutionMetadata.layers,
      entityId: (logical, state) =>
        state.mappings[logical] ? uuidV5(dataverseOrganizationId(dataverseConfig), `entity:${logical}`) : null,
    });
  let appliedManagementRecords = structuredClone(store.state.simulator?.modelDriven?.records ?? {});
  let dataverse = sharedOrganization?.dataverse ?? null;
  let organization = null,
    organizationRecords = null,
    portalDocuments = null;
  const staffSessions = createStaffSessions({
    organization: () => organization,
    port: () => (localOrigin ? new URL(localOrigin).port : ''),
  });
  // Managed identity endpoints (lib/dataverse-managed-identity.mjs): created once the listener has its origin.
  let managedIdentity = null;
  // Settings identities first, then the ones added through the admin API (both answer token requests).
  const managedIdentityList = () => [
    ...(dataverseConfig.managedIdentities ?? []),
    ...(store.state.dataverse?.managedIdentities ?? []),
  ];
  // Runtime overrides set in the admin Environment settings (store.state.dataverse.environment). A key the admin never set
  // falls back to the settings value. Auditing and duplicate detection live on the organization row, not here.
  const environmentValue = (key, fallback) => dataverseEnvironmentValue(() => store, key, fallback);
  const liveDataverseSettings = composeLiveDataverseSettings(dataverseConfig, projectRoot, () => store);
  // Self-signed CA for the https listener; the default file sits beside the state file (.paqvilo/). Without a state
  // file the CA stays in memory: a shared temp path would let another local user plant a key.
  const dataverseCertificatePath =
    dataverseCertificateFile ??
    (stateFile ? path.join(path.dirname(path.resolve(stateFile)), 'dataverse-ca.pem') : null);
  let dataverseCertificate = sharedOrganization?.dataverseCertificate ?? null;
  const siteSigningKeys = createSiteSigningKeys(stateFile ? path.dirname(path.resolve(stateFile)) : null);
  // The identity header is shown once, as secrets are: only the first admin status read (GET /_sim/api/dataverse) after start
  // carries it. Other state reads, the page's own polling included, always carry null.
  const managedIdentitySummary = managedIdentityStatusReader(
    () => managedIdentity,
    () => managedIdentityMode,
  );
  const dataverseSummary = () =>
    dataverseHostStatus(dataverseConfig, dataverse ?? {}, {
      organizationAvailable: organization,
      certificate: dataverseCertificate,
      managedIdentity: managedIdentitySummary(),
    });
  // Site settings bound to environment variables take their effective value; Secret ones resolve as the organization's
  // SYSTEM user. portalOverrides.settings still win over both.
  const environmentBound = (source, state, metadata = solutionData) => {
    if (!Object.keys(source.settingEnvironmentVariables ?? {}).length) return source;
    const bindings = solutionBindings(state);
    const preview = solutionEnvironmentState(state, metadata, bindings.environmentVariables, bindings.variableLayers);
    return bindPortalEnvironment(source, preview, {
      resolver: organizationHost.providers.secrets,
      principalId: uuidV5(dataverseOrganizationId(dataverseConfig), 'systemuser:SYSTEM'),
      diagnostic: (entry) => sourceDiagnostic(entry),
    });
  };
  portal = applyPortalOverrides(
    await environmentBound(sourcePortal, store.state),
    store.snapshot({ sections: ['simulator'] }).simulator?.portalOverrides,
  );
  bootstrapStageAt = performance.now();
  // observed.legacyJqueryUiScript is read whenever a document is prepared, so a configuration change applies at once
  // (lib/source-dependencies.mjs runtimeCompatibilityPaths).
  const withObservedDependencies = (dependencies) =>
    Object.defineProperty(dependencies, 'legacyJqueryUiScript', {
      enumerable: true,
      get: () => readObserved()?.legacyJqueryUiScript,
    });
  let sourceDependencies = withObservedDependencies({
    ...(await discoverSourceDependencies(portal, { sources: scriptSourceCache })),
    compat: localOverrides.compat,
  });
  bootstrapTimings.dependenciesMs = Math.round(performance.now() - bootstrapStageAt);
  bootstrapStageAt = performance.now();
  startupPhase('state-composition');
  if (sharedOrganization) {
    // Attach the website projection without seeding, importing the organization or registering events twice.
    const attach = () =>
      store.transact(() => replaceCompiledState(store.snapshot(undefined, { forkTables: true }), { nested: true }), {
        isolated: true,
      });
    // The first site's start has ended: at a simulation level this one's sources are a publication, as a reload's are.
    await (storageAdapter ? storageAdapter.bootstrap(attach, () => store.state) : attach());
  } else {
    // The organization adds again what this stage resets; the last stage saves both.
    await store.initialize(() => replaceCompiledState(store.state), { deferSave: true });
    await organizationHost.loadCanvas();
  }
  bootstrapTimings.stateCompositionMs = Math.round(performance.now() - bootstrapStageAt);
  bootstrapTimings.sourceBootstrapMs = Math.round(performance.now() - startedAt);
  // Resolved project configuration (CLI --project) and the bootstrap inputs in use.
  const projectStatus = () =>
    project
      ? structuredClone(project)
      : {
          configFile: null,
          portals: [{ id: null, sourceDir: portal.sourceDir }],
          solutions: solutionRoots.map((root) => ({ id: null, root })),
          references: [],
          dataPacks: [],
        };
  // Loopback confinement of portal pages: an explicit opt-in (config.confinePortalPages)
  // that adds the loopback policy as a separate Content-Security-Policy header; off, portal pages carry
  // only the headers derived from HTTP/* site settings, as the platform sends them.
  const serviceConnectOrigins = localServiceConnectOrigins(settingOptionsRest.localServices);
  // The companion services of this portal with browserAccess, whose addresses are known once they run.
  let companionPortal = null;
  const connectOrigins = () => [...new Set([...serviceConnectOrigins, ...(companionPortal?.browserOrigins ?? [])])];
  const confinementPolicy = (cfg = config(simulatorSettings())) =>
    cfg.confinePortalPages === true
      ? portalContentSecurityPolicy(cfg, connectOrigins(), externalSignIn?.signInOrigin)
      : null;
  const confinementStatus = (cfg) => ({
    portalPages: cfg.confinePortalPages === true,
    policy: confinementPolicy(cfg),
    source: cfg.contentPolicySource ?? 'runtime state',
  });
  // Measured once when the runtime is ready; the sizes of a running store are not re-read for a status request.
  let startupTableSizes = null;
  const bootstrapStatus = () => ({
    // The source layout (lib/source-dialect.mjs): { dialect, label, imported, evidence }.
    sourceLayout: portal.source ?? null,
    // The site's data model and where it came from (export, assumed or configured).
    dataModel: portal.dataModel ?? portal.format ?? null,
    dataModelSource: portal.dataModelSource ?? null,
    // Each platform fact of the site, where it came from and what it decides (lib/portal-facts.mjs).
    platformFacts: platformFactsReport(portal),
    signInPath: signInPath(portal),
    observed,
    observedProfiles: profileStatus().observed ?? null,
    solutionOrder,
    solutionRoots,
    layers: (solutionData.layers ?? []).map(({ index, solution, dir, type, version }) => ({
      index,
      solution,
      dir,
      type,
      version,
    })),
    environmentVariables: (solutionData.environmentVariables ?? []).length,
    tableSizes: startupTableSizes,
    timings: structuredClone(bootstrapTimings),
  });
  const live =
    liveBridge ??
    new LiveBridge(
      sharedOrganization ? { origin } : (store.snapshot({ sections: ['simulator'] }).simulator?.live ?? { origin }),
      {
        writesPermitted: allowLiveWrites === true,
      },
    );
  // The runtime flag governs every bridge, an injected one included: without it no write
  // leaves this runtime, whatever the bridge or the /_sim switch would allow.
  live.writesPermitted = allowLiveWrites === true;
  const sendLive = live.request.bind(live);
  live.request = (pathname, options) => {
    reportLongAddress(pathname, { live: true });
    return sendLive(pathname, options);
  };
  if (!allowLiveWrites) {
    const request = live.request.bind(live);
    live.request = (pathname, options = {}) => {
      if (!['GET', 'HEAD'].includes(String(options.method ?? 'GET').toUpperCase()))
        return Promise.reject(
          error(
            'Live writes are disabled for this runtime: start the Mirage with --allow-live-writes (mirage dev and start pass it through) to send create, update or delete requests to the live environment.',
            403,
            'LIVE_WRITES_DISABLED',
          ),
        );
      return request(pathname, options);
    };
  }
  if (localOnly) refuseLiveConnection(live);
  const cache = stateFile
    ? await new AssetCache({
        directory: path.join(path.dirname(path.resolve(stateFile)), 'assets'),
        origin: live.origin,
      }).init()
    : null;
  const richTextCompatibility = (cfg = config()) => {
    const manifest = cache?.manifest();
    const capturedCore = manifest?.assets.some(
      (asset) => asset.origin === live.origin && /\/ckeditor\.js(?:\?|$)/i.test(asset.path ?? ''),
    );
    // An explicit external native provider remains usable in embedded tests.
    // An incomplete captured editor must never activate merely from its core file.
    if (richTextCompatibilityOverride === false && !capturedCore) return false;
    return richTextCompatibilityOverride === true || !nativeRichTextReady(manifest, cfg.shellProfile, live.origin);
  };
  const evidenceDir = stateFile ? path.join(path.dirname(path.resolve(stateFile)), 'evidence/latest') : null;
  let evidence = null;
  const csrf = randomBytes(32).toString('hex');
  // The administration listener's token (32 random bytes, hex); the portal's page token is csrf.
  const adminToken = randomBytes(32).toString('hex');
  // The administration token where a request may use it on the portal: never under a public name (publicOrigins).
  const toolToken = () => (trace.getStore()?.publicOrigin ? null : adminToken);
  // The apps listener's token (32 random bytes, hex): the app pages send it; the administration token is normalized to it.
  const appsToken = randomBytes(32).toString('hex');
  // Attach-file uploads (/_api/file/*/note): the platform's file API stages each file under an
  // annotation id before the form posts the ids (live: InitializeFileUpload, UploadFileBlock,
  // then the postback's AttachFile_HiddenField_AnnotationIds). Staged files live in memory until
  // the postback takes them.
  // An upload that names its form and a regarding record the visitor can read also creates its note row at once, as the
  // hosted portal does (session F2, attach and attachdel runs): the row takes an attach-file slot from then on (also when
  // the upload fails or the form is never saved), UploadFileBlock needs annotation Write on it, DELETE
  // /_api/file/delete/note removes it with annotation Delete. The last block writes the file into it (Dataverse storage), and the form
  // save checks the file and names the record on the note.
  // Staging is process-local, bounded to 50 files and one hour; a restart discards pending uploads. The bytes are provider
  // blocks of the annotations storage route under staged/<id>, committed by the last block and read when the form saves.
  // ponytail: an upload abandoned before its last block leaves its uncommitted blocks in the provider's staging area until
  // the provider is reset; add a provider-level block discard when long-running hosts accumulate them.
  const stagedUploads = new Map();
  const stagedStorage = () => organizationHost.providers.storage.forRoute('annotations');
  const stagedKey = (id) => `staged/${id}`;
  const dropStaged = (id) => {
    const entry = stagedUploads.get(id);
    stagedUploads.delete(id);
    if (entry?.blocks?.length)
      Promise.resolve(entry.writing)
        .then(() => stagedStorage().delete(stagedKey(id)))
        .catch(() => {});
  };
  // The staged bytes as base64 once every block is written and committed.
  const stagedContent = async (id, entry) => {
    await entry.writing;
    if (!entry.blocks.length) return '';
    const { body } = await stagedStorage().get(stagedKey(id));
    const chunks = [];
    for await (const chunk of body) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString('base64');
  };
  // The extensions the organization blocks for a file of a portal visitor. An unconfigured BlockedAttachments uses the
  // Dataverse organization default list (DATAVERSE_BLOCKED_ATTACHMENTS); the organization row, a catalogue default or an
  // instance override (even empty) replaces it.
  const blockedExtensions = () => {
    const entry = platformSettingEntries(store.state).find((item) => item.key === 'BlockedAttachments');
    return String(entry.origin === 'Default / not configured' ? DATAVERSE_BLOCKED_ATTACHMENTS : (entry.value ?? ''))
      .split(/[;,\s]+/)
      .map((item) => item.toLowerCase().replace(/^\./, ''))
      .filter(Boolean);
  };
  // The number of dots and blanks behind a blocked extension at the end of a name; 0 for every other name.
  const endsBlockedName = (name) => {
    if (!blockedExtensions().includes(attachmentExtension(name))) return 0;
    let end = name.length;
    while (end > 0 && '. '.includes(name[end - 1])) end--;
    return name.length - end;
  };
  const INVALID_UPLOAD_NAME = {
    ErrorCode: 'AU0009',
    ErrorMessage:
      'Header is missing or contains invalid value in the request headers: Header - x-ms-file-name contains an invalid file name',
  };
  /**
   * The body of the refusal of a declared attach-file upload, null for a file the form and the organization take. Recorded
   * 2026-12-24, two runs, on a basic form: the names `x.exe::$DATA` and `x.exe..`, and the order of an empty file, a type
   * outside the form's, a file over its size and a blocked extension. Assumed: the same answer for another name of that
   * kind, a name of that kind before the other reasons, and the same order for a multistep form, whose page sends this request
   * too.
   */
  const attachmentRefusal = ({ name, sent, type, size }, scope) => {
    if (simulatorSettings().mode !== 'live' && endsBlockedName(sent) > 1) return INVALID_UPLOAD_NAME;
    if (namesDefaultStream(name)) return INVALID_UPLOAD_NAME;
    if (!size) return { ErrorCode: 'AU00010', ErrorMessage: 'File is missing in the request.' };
    const refusedType = { ErrorCode: 'AU00029', ErrorMessage: null };
    const typeProblem = scope && formAttachmentTypeProblem(scope.component, { name, type }, (_own, reason) => reason);
    if (typeProblem) {
      // The answer has no text, so the finding names the types that the form accepts.
      recordDiagnostic({
        code: 'FORM_ATTACHMENT_TYPE_REFUSED',
        entity: scope.entity,
        message: `Attach File refused a file of type "${type}": ${typeProblem.message} The form has "Restrict files to accept" on.`,
      });
      return refusedType;
    }
    if (scope && formAttachmentSizeProblem(scope.component, { name, size }))
      return { ErrorCode: 'AU00038', ErrorMessage: null };
    if (
      simulatorSettings().mode !== 'live' &&
      !endsBlockedName(sent) &&
      blockedExtensions().includes(attachmentExtension(name))
    )
      return refusedType;
    return null;
  };
  const uploadOwner = () => {
    const visitor = trace.getStore()?.visitor;
    if (!visitor) return null;
    const { contactId, id } = currentIdentity();
    return `${visitor}|${contactId ?? id ?? 'anonymous'}`;
  };
  // Read staged files only inside the serialized form save. Retain them until
  // validation and persistence succeed, so a failed form can safely retry.
  const stagedAttachments = (controls, { prefix } = {}) => {
    const field = prefix
      ? `${prefix}AttachFile_HiddenField_AnnotationIds`
      : [...controls.keys()].find((key) => key.endsWith('AttachFile_HiddenField_AnnotationIds'));
    if (!field || !controls.has(field)) return [];
    let ids;
    try {
      ids = JSON.parse(controls.get(field) || '[]');
    } catch {
      throw error('Staged attachment IDs must be a JSON array.', 400, 'FormAttachmentInvalid');
    }
    if (!Array.isArray(ids) || ids.length > 50 || controls.getAll(field).length !== 1)
      throw error('Staged attachment IDs must be one bounded JSON array.', 400, 'FormAttachmentInvalid');
    if (new Set(ids.map((id) => String(id).toLowerCase())).size !== ids.length)
      throw error('A staged attachment was repeated.', 400, 'FormAttachmentInvalid');
    return ids.map((id) => {
      const entry = stagedUploads.get(String(id).toLowerCase());
      if (
        !entry?.owner ||
        entry.failed ||
        entry.owner !== uploadOwner() ||
        entry.received !== entry.size ||
        Date.now() - entry.created > 3600000
      )
        throw error(
          'A staged attachment is incomplete or no longer available. Upload it again before saving.',
          400,
          'FormAttachmentInvalid',
        );
      return {
        id: String(id).toLowerCase(),
        entry,
        attachment: {
          field: field.replace(/_HiddenField_AnnotationIds$/, ''),
          name: entry.name,
          type: entry.type,
          // A staged note row (InitializeFileUpload on a regarding record) receives the file instead of a new note.
          ...(entry.note
            ? { noteId: String(id).toLowerCase(), regarding: entry.regarding, stored: entry.noteHasFile === true }
            : {}),
        },
      };
    });
  };
  const withStagedAttachments = async (staged, save) => {
    for (const item of staged) item.attachment.content = await stagedContent(item.id, item.entry);
    const result = await save(staged.map((item) => item.attachment));
    for (const item of staged) if (stagedUploads.get(item.id) === item.entry) dropStaged(item.id);
    return result;
  };
  // The JSON transport names its uploaded files as the postback's hidden field does.
  const submitStagedJson = (body, save) => {
    const ids = body?.action === 'submit' ? body.stagedAttachments : null;
    const staged =
      ids == null
        ? []
        : stagedAttachments(new URLSearchParams({ AttachFile_HiddenField_AnnotationIds: JSON.stringify(ids) }));
    return withStagedAttachments(staged, save);
  };
  const submitStagedNativePostback = (entries, collected, options, files) =>
    change(async () => {
      const submission = resolveNativeFormSubmission(entries, collected, options.requestUrl);
      const prefix = collected.find(
        (item) => item.descriptor.kind === submission.kind && item.descriptor.formId === submission.formId,
      )?.descriptor.ids.names;
      const staged =
        submission.body.action === 'submit' ? stagedAttachments(new URLSearchParams(entries), { prefix }) : [];
      return withStagedAttachments(staged, (attachments) =>
        submitNativePostback(entries, collected, { ...options, attachments: [...files, ...attachments] }),
      );
    });
  const retainStagedAttachments = (state, entries, collected) => {
    if (!state) return;
    const prefix = collected.find(
      (item) => item.descriptor.kind === state.kind && item.descriptor.formId === state.formId,
    )?.descriptor.ids.names;
    let staged;
    try {
      staged = stagedAttachments(new URLSearchParams(entries), { prefix });
    } catch {
      staged = [];
    }
    state.stagedAttachments = staged.map(({ id, entry }) => ({ id, name: entry.name, size: entry.size }));
    // The re-rendered page keeps the posted MaxFile, as an ASP.NET hidden field does (hosted session F2, attach runs k
    // and l, max1-none:one-file: MaxFile 1 after the save while the hint states 0 files).
    const controls = new URLSearchParams(entries);
    const field = prefix
      ? `${prefix}AttachFile_HiddenField_MaxFile`
      : [...controls.keys()].find((key) => key.endsWith('AttachFile_HiddenField_MaxFile'));
    const posted = field ? controls.getAll(field) : [];
    if (posted.length === 1 && /^\d{1,9}$/.test(posted[0])) state.postedMaxFile = posted[0];
  };
  const verificationRuntimeId = randomUUID();
  let revision = 1,
    renderer,
    watcher,
    watcherTimer = null,
    watcherReadyRelease = null,
    mutation = Promise.resolve(),
    reloadPromise = null,
    // External sign-in and its local identity provider (lib/sign-in-flow.mjs), set below.
    externalSignIn = null,
    // Stops the model-driven handler's warm metadata compiler thread, set once the handler exists.
    closeModelDriven = null;
  // What simulator.sourcesSettled() waits for: as status reads it, no reported change waits and no reload runs, and no
  // reload that failed is tried again (`failedReload.retrying`).
  let retriesUnderWay = 0;
  const sourcesSettlement = sourceSettlement({
    idle: () => !reloadPromise && watchNotified <= watchCovered && !sourceRetry.pending && !retriesUnderWay,
    ended: () => (lifetime.closing ? new DataError('The local runtime is shutting down.', 503, 'HostEnded') : null),
  });
  let portalSourceEpoch = 0,
    portalSourcePublications = 0,
    // Settles when the last publication in progress has finished.
    portalSourcesPublished = Promise.resolve(),
    portalSourcesPublishedRelease = null;
  const publishPortalSource = async (work) => {
    portalSourceEpoch++;
    if (!portalSourcePublications++)
      portalSourcesPublished = new Promise((resolve) => {
        portalSourcesPublishedRelease = resolve;
      });
    try {
      return await work();
    } finally {
      if (!--portalSourcePublications) portalSourcesPublishedRelease();
    }
  };
  // A visitor page read (GET/HEAD) that arrives during a publication waits for it instead of failing. Publications
  // can follow each other for minutes (a plug-in mode switch stores one change per rule), so the bound is the
  // request's deadline (PAGE_SOURCE_WAIT_MS from its first dispatch); past it the conflict is answered.
  const awaitPortalSourcesPublished = async (deadline) => {
    // Publications start and end while this waits, so each pass reads the count again.
    for (let pending = portalSourcePublications; pending && Date.now() < deadline; pending = portalSourcePublications) {
      let timer;
      await Promise.race([
        portalSourcesPublished,
        new Promise((resolve) => {
          timer = setTimeout(resolve, deadline - Date.now());
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    }
  };
  // An admitted visitor page read that met a later publication is dispatched again, before anything was sent, up to
  // PAGE_SOURCE_RETRIES times within its deadline. A read that committed data (a GET observer or plug-in write) is not
  // dispatched again: the retry would repeat it.
  const retriesSourceConflict = (err, res, context) =>
    err?.code === 'SourceRefreshConflict' &&
    context.portalPageRead &&
    !res.headersSent &&
    (context.sourceConflictRetries ?? 0) < PAGE_SOURCE_RETRIES &&
    Date.now() < (context.pageSourceDeadline ?? 0) &&
    !context.committedData;
  const requirePortalSourceEpoch = (epoch) => {
    if (portalSourcePublications || epoch !== portalSourceEpoch)
      throw error('Portal sources changed while resolving this page.', 409, 'SourceRefreshConflict');
  };
  // GET observers may commit SDK writes too. Drain every accepted handler
  // before stopping its services; event-stream handlers finish on registration.
  const activeRequests = new Map();
  let companions,
    ready = false;
  // Paths the watcher reported and no reload has read yet, with the last event of each.
  const changedPaths = new Map();
  const sourceRetry = createSourceRetry({
    // An attempt that is asked for, or has begun and reads nothing yet, is still to come for simulator.sourcesSettled().
    run: () => {
      retriesUnderWay++;
      return reload({ watched: true })
        .catch(() => {})
        .finally(() => {
          retriesUnderWay--;
          sourcesSettlement.check();
        });
    },
    files: () => [...changedPaths.keys()],
  });
  const startup = startupStop();
  // A close on any portal stops admission everywhere before the owner begins draining each listener.
  const lifetime = portalGroup ?? { closing: false };
  const sceneController = createScenes({
    isClosing: () => lifetime.closing,
    scenes,
    runInScope: portalGroup ? portalGroup.bind(runWithPortalPacks) : runWithPortalPacks,
    actor(contactId, signal) {
      const session = signInSession(contactId);
      return createSceneActor({
        origin: localOrigin,
        prefix: '/_api/',
        signal,
        headers: {
          cookie: `${authSessions.name}=${authSessions.value(session)}`,
          __RequestVerificationToken: adminToken,
        },
      });
    },
  });
  const close = closeOnce(() => runWithPortalPacks(shutdown));
  async function shutdown() {
    lifetime.closing = true;
    // Said at once: an advance under way starts nothing more, and its request ends.
    const timeStopped = sharedOrganization ? null : serverTime.close();
    const scenesStopped = sceneController.close();
    startup.stop();
    // A request that waits for a row of another one is answered now: what it waits for may never end.
    if (!sharedOrganization) store.refuseRowWaits();
    releaseProjectCodeFaults();
    const failures = [],
      attempt = async (operation) => {
        try {
          await operation();
        } catch (cause) {
          failures.push(cause);
        }
      };
    const packFilesStopped = attempt(releasePackFiles);
    // The listener stays open until the end so new requests still get SIMULATOR_CLOSING. A body still arriving is
    // drained while it progresses; guardStalledBodies ends one that stops.
    server.closeIdleConnections();
    guardStalledBodies(activeRequests, shutdownBodyIdleMs);
    clearTimeout(watcherTimer);
    watcherTimer = null;
    sourcesSettlement.close();
    sourceRetry.close();
    watcherReadyRelease?.();
    watcherReadyRelease = null;
    frameReadiness.close();
    // A held flow response is itself an active request. Leave committed work and durable runs to the normal drain.
    if (!sharedOrganization) {
      await attempt(() => organization?.api?.flowRuns?.closeResponses());
      await timeStopped;
      for (const closeMember of portalGroup?.closeMembers ?? []) await attempt(closeMember);
    }
    await attempt(() => scenesStopped);
    await attempt(() => personaRuntimes.close());
    await packFilesStopped;
    await attempt(() => watcher?.close());
    await reloadPromise?.catch(() => {});
    while (activeRequests.size) await Promise.all(activeRequests.keys());
    await attempt(() => mutation);
    await attempt(() => store.queue);
    await attempt(() => closeModelDriven?.());
    // One close order (lib/organization-host.mjs): backend (settles committed work, closes CLR hosts), organization, API, managed identity.
    if (!sharedOrganization) {
      await startup.settled();
      if (companions) {
        await attempt(() => organizationHost.settle());
        await attempt(() => companions.close());
      }
      await attempt(() => organizationHost.close());
      await attempt(() => store.stopCompaction());
      await attempt(() => store.closeHostStorage());
    }
    events.end();
    await attempt(() => live.close());
    // The local identity provider lives and ends with its runtime.
    await attempt(() => externalSignIn?.close());
    if (!sharedOrganization) {
      managementStorage?.close();
      sourceComponentStorage?.close();
    }
    await attempt(closeAdminListener);
    await attempt(closeAppsListener);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await attempt(() => stateClaim?.release());
    if (failures.length) throw new AggregateError(failures, 'Runtime shutdown completed with cleanup failures.');
  }
  // /__sim/events clients (reload frames); trace-hosts.mjs sseClients drops closed and stalled ones.
  const events = sseClients(),
    diagnostics = createDiagnosticLog({ limit: 300 }),
    requests = [];
  pageClock?.onChange(() => events.send(pageClock.message()));
  // Portal requests since start; the ring above keeps the last 300 only. Kept out of store.counters so portal traffic never
  // invalidates the topology memo.
  let portalRequestTotal = 0;
  // The ring keeps paths without their query; a credential route (reset, invitation, confirmation) keeps nothing after its
  // first segment, so a token carried in the path never reaches /_sim/ feeds. ponytail: keyword rule, extend when a site uses other names.
  const ringPath = (url) => {
    const segments = String(url).split('?')[0].split('/');
    const credential = segments.findIndex((segment) => /password|token|secret|invit|confirm|redeem/i.test(segment));
    return credential < 0 ? segments.join('/') : `${segments.slice(0, credential + 1).join('/')}/…`;
  };
  const pageCoverage = createPageCoverage();
  const audit = new AuditLog({ entityNames: (name) => store.entityNames(name) }),
    trace = new AsyncLocalStorage();
  // A commit made inside a request marks it (retriesSourceConflict).
  let portalWriteRevision = 0;
  store.onCommitted = () => {
    const committing = trace.getStore();
    if (committing) {
      committing.committedData = true;
      portalWriteRevision++;
    }
  };
  // The organization host's trace store (docs/design/tracing.md): every portal request opens an http root span in it.
  const traces = organizationHost.traces;
  const openRequests = createOpenRequests({ traces });
  // The portal name every root of this host records as origin.portal.
  const portalTraceName = () => portal.website?.name ?? portal.website?.adx_name ?? null;
  store.onSave = ({ durationMs, mode }) => {
    const context = trace.getStore();
    if (context) {
      context.saveMs = (context.saveMs ?? 0) + durationMs;
      context.saveMode = mode;
    }
  };
  // Enforce the visitor's local-only contract at the outbound boundary too:
  // configuration may change while an asynchronous render is in progress.
  for (const method of ['request', 'fetchXml'])
    if (typeof live[method] === 'function') {
      const invoke = live[method].bind(live);
      live[method] = (...args) => {
        if (trace.getStore()?.localOnly)
          return Promise.reject(error('This visitor requires local Mirage execution.', 409, 'LocalRuntimeRequired'));
        return invoke(...args);
      };
    }
  logTraces = traces;
  // Admin trace stream: `trace` events on /__sim/events?channels=trace (sim-trace-routes.mjs createTraceChannel).
  const traceChannel = createTraceChannel(traces);
  audit.subscribe((entry) => {
    let channel = 'request';
    if (entry.kind === 'liquid-fetchxml') channel = 'liquid';
    else if (['entity-read', 'entity-query'].includes(entry.kind)) channel = 'data';
    let level = 'info';
    if (entry.outcome === 'error') level = 'error';
    else if (entry.outcome === 'denied') level = 'warning';
    return publishLog(channel, {
      level,
      traceId: entry.traceId,
      spanId: entry.spanId,
      entry,
    });
  });
  // Declarative plugin rules (Plugins & presets): DataStore.ruleEvaluated adds the `rule` event to the current span and
  // calls this for the `plugin` log line, one per rule that matched the table and operation.
  store.onRuleEvaluated = (evaluation, span) =>
    publishLog('plugin', {
      level: evaluation.result === 'rejected' ? 'error' : 'info',
      traceId: span?.traceId ?? null,
      spanId: span?.spanId ?? null,
      entity: evaluation.table,
      operation: evaluation.operation,
      rule: evaluation.rule,
      plugins: [evaluation.rule],
      result: evaluation.result,
      outcome: evaluation.result === 'rejected' ? 'rejected' : 'evaluated',
      changes: evaluation.changes,
      secondaryEffects: evaluation.secondaryEffects,
      durationMs: evaluation.durationMs,
      ...(evaluation.reason ? { reason: evaluation.reason, pluginSteps: evaluation.pluginSteps } : {}),
      ...(evaluation.error ? { error: evaluation.error } : {}),
    });
  // Routing reads the current transaction on every check. Only copy settings that leave the request.
  const defaultSimulator = () => ({
    mode: 'local',
    pageMode: 'local',
    identity: { roles: [] },
    live: { origin },
  });
  const simulatorSettings = () => store.state.simulator ?? defaultSimulator();
  const readObserved = (simulator = simulatorSettings()) => observed ?? simulator.observed ?? portal.observed ?? null;
  const observedSnapshot = () => observed ?? cloneStateData(readObserved());
  const config = (selectedSimulator) => {
    const simulator = selectedSimulator ?? store.snapshot({ sections: ['simulator'] }).simulator ?? defaultSimulator();
    let source = policyOrigin(simulator.contentPolicySource);
    if (source === 'project defaults') {
      const matchesDefaults = ['confinePortalPages', 'externalAssets', 'externalFrameOrigins'].every((key) =>
        key === 'externalFrameOrigins'
          ? JSON.stringify([...(simulator[key] ?? [])].sort(compareText)) ===
            JSON.stringify([...(policyDefaults[key] ?? [])].sort(compareText))
          : (simulator[key] === true) === (policyDefaults[key] === true),
      );

      if (!Object.keys(policyDefaults).length) source = 'project defaults (no longer configured)';
      else if (!matchesDefaults) source = 'runtime state (project default differs)';
    }
    return {
      ...simulator,
      ...(portalGroup ? { deploymentProfilePin: deploymentPin.read(simulator) } : {}),
      ...(sharedOrganization
        ? { externalAssets: false, externalFrameOrigins: [], confinePortalPages: false, ...policyDefaults }
        : {}),
      contentPolicySource: source,
      observed: readObserved(simulator),
    };
  };
  // Sign-in sessions (lib/auth-session.mjs): every portal request (pages,
  // Liquid, FetchXML, /_api, forms, native services) takes its identity from the
  // paqvilo-mirage-auth cookie only and is anonymous without one, whoever the client is. The
  // configured identity is the default persona offered on the sign-in page and the
  // identity of /__sim/api administration requests. simulator.identityScope =
  // "configured" (an explicit opt-in for offline tooling; the earlier name
  // "all-requests" is accepted) gives cookie-less portal requests the configured identity.
  // The cookie is named after the listening port (paqvilo-mirage-auth-<port>): browsers share
  // cookies across ports, and every local runtime keeps its own session.
  const localApplicationSessions = () => {
    const { mode, pageMode } = store.state.simulator ?? {};
    return (mode ?? 'local') === 'local' && (pageMode ?? 'local') === 'local';
  };
  // The current row of a contact. The store's primary-key index checks every hit against its row; only an id it does not
  // find scans the table, so an edit made outside the store's own writes is still seen.
  const contactRow = (contactId) => {
    const key = personaKey(contactId);
    const rows = store.state.tables?.contact;
    if (!key || !Array.isArray(rows)) return undefined;
    const idColumn = store.state.mappings?.contact?.idColumn ?? 'contactid';
    const [position] = store.rowPositions({ idColumn }, rows, key);
    return position === undefined ? rows.find((row) => personaKey(row?.[idColumn]) === key) : rows[position];
  };
  /**
   * A contact's state for the security stamp validator: { active, stamp } (adx_identity_securitystamp), null when the
   * local data has no such contact, undefined when it has no contact data to validate against.
   */
  const contactSecurity = (contactId) => {
    if (!store.state.mappings?.contact || !Array.isArray(store.state.tables?.contact)) return undefined;
    const row = contactRow(contactId);
    if (!row) return null;
    const stamp = row.adx_identity_securitystamp;
    return {
      active: Number(row.statecode?.value ?? row.statecode ?? 0) === 0,
      stamp: typeof stamp === 'string' && stamp ? stamp : null,
    };
  };
  const authSessions = createAuthSessions({
    name: () => authCookieName(localOrigin ? new URL(localOrigin).port : null),
    clock: () => store.clock.now(),
    lifetime: () => {
      const policy = applicationSessionLifetime(portal);
      return policy?.sliding && !localApplicationSessions() ? null : policy;
    },
    identifyIssuedSessions: true,
    securityStamp: (contactId) => contactSecurity(contactId)?.stamp ?? null,
  });
  // The private-site admission is a browser session of its own, apart from portal sign-in, with a fixed deadline
  // (lib/external-login.mjs admissionSessionLifetime).
  const privateSiteSessions = createAuthSessions({
    name: () => `${authSessions.name}-site-access`,
    clock: () => store.clock.now(),
    lifetime: () => admissionSessionLifetime(portal),
  });
  const privateSiteContacts = new Set(providerSettings.privateSiteContactIds?.map((id) => id.toLowerCase()));
  const privateSiteAdmission = () =>
    portal.observed?.siteVisibility === 'private' && providerSettings.privateSiteContactIds !== undefined;
  const allowedPrivateSiteIdentity = (contactId) => {
    if (!privateSiteAdmission() || !privateSiteContacts.has(personaKey(contactId))) return false;
    const row = contactRow(contactId);
    return Boolean(row) && Number(row.statecode?.value ?? row.statecode ?? 0) === 0;
  };
  const hasPrivateSiteSession = (req) =>
    allowedPrivateSiteIdentity(privateSiteSessions.read(req.headers.cookie)?.contactId);
  const refusePrivateSite = (
    res,
    status = 401,
    code = 'PRIVATE_SITE_ACCESS_REQUIRED',
    message = 'Private site admission is required.',
  ) => {
    const routed = trace.getStore();
    if (routed) routed.httpError = { code, message };
    return json(res, status, { error: { code, message } }, { 'cache-control': 'no-store' });
  };
  // The headers of the site that every answer to a visitor without admission has (recorded 2026-12-24).
  const unadmittedHeaders = (req, status) => ({
    ...everyResponseHeaders(portal, { status }),
    'x-frame-options': siteHeaders(portal)['x-frame-options'],
    ...correlationHeaders(status, { method: req.method }),
  });
  // The hosted answer to a script without admission names the sign-in and does not send the browser there.
  const challengePrivateSiteScript = (req, res, url) => {
    const routed = trace.getStore();
    const refusal = { code: 'PRIVATE_SITE_ACCESS_REQUIRED', message: 'Private site admission is required.' };
    if (routed) routed.httpError = refusal;
    // Recorded without a language code, unlike the address that signInAddress() (lib/redirects.mjs) writes.
    const signIn = `${siteOrigin()}/SignIn?ReturnUrl=${encodeURIComponent(url.pathname + url.search)}`;
    return answerPrivateSiteScript(res, url.pathname, signIn, (status) => unadmittedHeaders(req, status));
  };
  // The anti-forgery fragment (/_layout/tokenhtml). Native: a self-closing hidden input plus the anti-forgery cookie token,
  // with the page headers the platform sends on it (lib/response-headers.mjs tokenHtmlHeaders).
  const answerTokenHtml = (req, res, { renewSession = false } = {}) => {
    const token = requestTokens.issue(req, res);
    const paired = pairedPortalRequest(req);
    if (paired && token) res.appendHeader('set-cookie', antiForgeryCookie(token));
    // With the gateway's request id and Server-Timing of a GET (r4-spare-a-1797651277754 and r4-spare-b-1797651408711
    // csrf-token-endpoint).
    const headers = {
      'content-type': 'text/html; charset=utf-8',
      ...tokenHtmlHeaders(portal, { confinement: confinementPolicy() }),
      ...correlationHeaders(200),
      ...(paired ? {} : { 'set-cookie': antiForgeryCookie(token) }),
    };
    if (renewSession) appendApplicationSessionRenewal(req, res, headers);
    res.writeHead(200, headers);
    return res.end(`<input name="__RequestVerificationToken" type="hidden" value="${token}" />`);
  };
  const siteHasFavicon = async () => {
    const entries = [...portal.webFiles, ...portal.pages];
    if (entries.some((entry) => normalizePortalPath(entry.url) === '/favicon.ico')) return true;
    if (!portal.codeSite?.entryFile) return false;
    return Boolean((await resolveCompiledCodeSiteFile(portal.codeSite, '/favicon.ico'))?.file);
  };
  // A contact whose ordinary portal sign-in (not a remembered or local-account one: not recorded) holds Administrators.
  const signedInAdministrator = (req) => {
    const session = readPortalSession(req);
    if (!session?.contactId || session.persistent || session.credentialStamp) return false;
    return (identityFor(session).roles ?? []).some((role) => String(role).toLowerCase() === 'administrators');
  };
  const recordedUnadmitted = (req) =>
    recordedWithoutAdmission(Object.keys(parseCookies(req.headers.cookie)), {
      admission: privateSiteSessions.name,
      session: authSessions.name,
      cutShort: () => privateSiteSessions.isCutShort(req.headers.cookie),
      administrator: () => signedInAdministrator(req),
    });
  // The three addresses that a private site answers without admission. They are answered here with their fixed content, so
  // no pack, endpoint mock or page of the site speaks to such a visitor. True when the request was answered.
  const answerWithoutAdmission = async (req, res, url) => {
    const address = answeredWithoutAdmission(req, url.pathname, () => recordedUnadmitted(req));
    if (address === 'token') {
      answerTokenHtml(req, res);
      return true;
    }
    if (address === 'about' && readObserved()?.servicesAbout !== 'not-served') {
      answerStatusPage(req, res, SERVICES_ABOUT_DOCUMENT, unadmittedHeaders(req, 200));
      return true;
    }
    if (address === 'favicon' && !(await siteHasFavicon())) {
      frontEndAnswers.add(res);
      answerMissingFavicon(res);
      return true;
    }
    return false;
  };
  // Advanced form sessions of this runtime (lib/form-service.mjs) and the anonymous visitor
  // cookie that keeps an anonymous visitor's sessions to its browser session.
  const webFormSessions = createWebFormSessions({ store });
  const visitorName = () => visitorCookieName(localOrigin ? new URL(localOrigin).port : null);
  const ANONYMOUS_VISITOR = Object.freeze({ id: null, contactId: null, roles: [], roleSource: 'memberships' });
  const sessionIdentity = (session) => {
    if (!session?.contactId) return ANONYMOUS_VISITOR;
    if (session.roles)
      return { id: session.contactId, contactId: session.contactId, roles: session.roles, roleSource: 'override' };
    return { id: session.contactId, contactId: session.contactId, roles: [], roleSource: 'memberships' };
  };
  const requestAuth = (req, url) => {
    const session = readPortalSession(req);
    // The tools act as the configured identity; under a public name only a pack answers there, for its visitor.
    if (url.pathname.startsWith('/__sim/api') && publicNameOf(req) === null) return { session };
    if (session) return { session, identity: sessionIdentity(session) };
    if (['configured', 'all-requests'].includes(simulatorSettings().identityScope)) return { session };
    return { session, identity: ANONYMOUS_VISITOR };
  };
  const readPortalSession = (req) => {
    const session = authSessions.read(req.headers.cookie);
    if (session?.credentialStamp) return localAccounts.validSession(session) ? session : { contactId: null };
    return validatedSecurityStamp(session);
  };
  /**
   * The security stamp validator (ASP.NET Identity SecurityStampValidator, Learn ValidateInterval): once the interval
   * has passed since a contact session was last validated, the contact must still exist, be active and carry the
   * security stamp the session was issued with; otherwise the session is anonymous. No cookie is issued for a passed
   * validation (only a sliding renewal carries the new validation time), so a session validates on each request
   * once its interval has passed.
   */
  const validatedSecurityStamp = (session) => {
    if (!session?.contactId || typeof session.securityStamp !== 'string' || !Number.isSafeInteger(session.validatedAt))
      return session;
    if (!localApplicationSessions()) return session;
    const now = store.clock.now();
    if (now - session.validatedAt < securityStampInterval(portal)) return session;
    const contact = contactSecurity(session.contactId);
    if (contact === undefined) return session;
    if (!contact?.active || securityStampDigest(contact.stamp) !== session.securityStamp) return { contactId: null };
    return { ...session, validatedAt: now };
  };
  // A portal Web API response renews whatever its caching (hosted session F4, paqvilo-developer hosted-f4 renewal runs a
  // and b: a background /_api read alone re-issued the application cookie, as a page load did).
  const appendApplicationSessionRenewal = (req, res, headers, { anyCaching = false } = {}) => {
    if (req.method === 'HEAD' || !browserRequest(req) || onAdmin(req) || onApps(req)) return;
    if (
      !anyCaching &&
      !String(headers['cache-control'] ?? '')
        .split(',')
        .some((part) => part.trim().toLowerCase() === 'no-store')
    )
      return;
    // A sliding renewal also carries the time of the latest security stamp validation.
    const renewal = authSessions.renewalCookie(trace.getStore()?.auth?.session);
    if (!renewal || !currentIdentity().contactId) return;
    const explicitCookies = headers['set-cookie'];
    const written = explicitCookies ?? res.getHeader('set-cookie') ?? [];
    const cookies = Array.isArray(written) ? written : [written];
    if (cookies.some((cookie) => String(cookie).startsWith(authSessions.name + '='))) return;
    if (explicitCookies === undefined) res.appendHeader('set-cookie', renewal);
    else headers['set-cookie'] = [...cookies, ...[renewal].flat()];
  };
  // Request tokens belong to one browser and its current sign-in unless the project turns pairing off (hosted session
  // F4, paqvilo-developer hosted-f4 swap runs a and b: another browser's token, or one from before LogOff, is refused).
  const pairedBrowserTokens = providerSettings.pairedBrowserTokens !== false;
  // Under a public name every client is one of them, whatever the setting says: the token of the tools stays on loopback.
  const pairedPortalRequest = (req) =>
    publicNameOf(req) !== null || (pairedBrowserTokens && !onAdmin(req) && !onApps(req) && browserRequest(req));
  const requestTokenCookie = () => authSessions.name + '-request-binding';
  const requestTokens = createPortalRequestTokens({
    enabled: pairedBrowserTokens || Boolean(settingOptionsRest.publicOrigins?.length),
    toolToken: csrf,
    browser: pairedPortalRequest,
    cookieName: requestTokenCookie,
    session: () => trace.getStore()?.auth?.session,
    // A page that was open when the server time moved can still send its form.
    clock: () => realNow(store.clock),
  });
  const pageToken = (req, value) =>
    sameToken(value, requestTokens.expected(req, value)) || sameToken(value, toolToken());
  const headerToken = (req) => {
    const supplied = req.headers.__requestverificationtoken;
    return sameToken(supplied, toolToken()) ? toolToken() : requestTokens.expected(req, supplied);
  };
  // Why the request's header token is refused (the token refusals of portal-request-tokens.mjs), or null when it is accepted.
  const headerTokenRefusal = (req) =>
    sameToken(req.headers.__requestverificationtoken, toolToken())
      ? null
      : requestTokens.refusal(req, req.headers.__requestverificationtoken);
  // The site's hosted portal id when observed (observed.portalId, hosted session F8 section 1), else null: Mirage then shows
  // the exported website id as Microsoft.Dynamic365.Portal.id and sends it as a cloud flow's siteId.
  const observedPortalId = () => readObserved()?.portalId ?? null;
  const localResources = createLocalResources(
    settingOptionsRest.localResources == null
      ? undefined
      : localResourceSettings(settingOptionsRest.localResources, 'localResources', projectRoot),
    {
      projectRoot,
      mime,
      diagnostics,
      recordDiagnostic: (finding) => recordDiagnostic(finding),
      // The loopback policy applies to portal pages only while confinement is on.
      policy: config,
    },
  );
  const portalAssets = (html, options) => {
    const contentPolicy = config(simulatorSettings());
    return localResources.localize(contentPolicy.confinePortalPages === true ? localizePlatformBundles(html) : html, {
      ...options,
      contentPolicy,
    });
  };
  // injectRuntime with the observed portal id as the page client object's Portal.id.
  const injectPageRuntime = (html, token, revision, identity, traceId, languages, options = {}) => {
    const portalId = observedPortalId();
    return injectRuntime(portalAssets(html, options), token, revision, identity, traceId, languages, {
      ...options,
      ...(pageClock ? { pageClock: pageClock.script() } : {}),
      site: { ...options.site, ...(portalId ? { portalId } : {}) },
    });
  };
  /** The visitor of this request, marked when it comes through another part of the portal than /_api or a page. */
  const currentIdentity = () => throughPath(trace.getStore()?.path, visitorIdentity());
  const visitorIdentity = (
    state = store.projectionOf({
      sections: ['simulator'],
      tables: ['contact', contactRoleIntersection(portal).table],
      mappings: ['contact'],
    }),
  ) => {
    // Read without copying the contact table on every call: identity resolution copies what it returns (the
    // configured identity in live mode and the matched contact are copied here).
    const fromSession = state.simulator?.mode === 'live' ? undefined : trace.getStore()?.auth?.identity;
    const configured = fromSession ?? state.simulator?.identity ?? { id: null, roles: [] };
    const resolved =
      state.simulator?.mode === 'live'
        ? structuredClone(configured)
        : resolveRequestIdentity(portal, state, configured, contactRow);
    const { admin: ignoredAdmin, ...selected } = resolved; // NOSONAR: binding is excluded from the rest object or is a placeholder
    const contactId = selected.contactId ?? selected.id;
    if (!contactId || state.simulator?.mode === 'live') return selected;
    const found = contactRow(contactId);
    const contact = found && cloneStateData(found);
    // A membership session whose contact is gone or inactive is an anonymous visitor.
    const inactive = (row) =>
      Number((row?.statecode && typeof row.statecode === 'object' ? row.statecode.value : row?.statecode) ?? 0) !== 0;
    if (fromSession?.roleSource === 'memberships' && (!contact || inactive(contact)))
      return resolveRequestIdentity(portal, state, ANONYMOUS_VISITOR, contactRow);
    if (!contact) return selected;
    const account = contact.parentcustomerid ?? contact._parentcustomerid_value;
    return {
      ...contact,
      name: contact.fullname,
      accountId: typeof account === 'object' ? account?.id : account,
      ...selected,
      admin: undefined,
      id: contactId,
      contactId,
      roles: selected.roles ?? [],
    };
  };
  /** A page address that a hosted site refuses (lib/page-request-validation.mjs): the site's error page answers it. */
  const addressRefusal = ({ message, status, code }) => error(message, status, code);
  const refuseApiAddress = (req, res, url, refusal) => {
    recordDiagnostic({ code: refusal.code, path: url.pathname, message: refusal.message });
    const routed = trace.getStore();
    if (routed) routed.httpError = { code: refusal.code, message: refusal.message };
    const body = platformErrorDocument(store.clock.now());
    res.writeHead(refusal.status, {
      ...PAGE_HEADERS,
      ...siteHeaders(portal, { confinement: confinementPolicy(), freshNonce: true }),
      'content-type': 'text/html; charset=utf-8',
      // HEAD names the length of the page it does not send.
      'content-length': Buffer.byteLength(body),
      'x-sim-route': 'request-validation',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  };
  /**
   * Answers a portal Web API request whose path a hosted site refuses, before any handler reads it: the platform's error
   * page, without the error snippet of the site. A live site answers it itself.
   */
  const refuseApiPath = (req, res, url) => {
    if (!url.pathname.startsWith('/_api/') || simulatorSettings().mode === 'live') return false;
    const observed = readObserved();
    const refusal = apiPathRefusal(req.method, url, observed);
    if (refusal) refuseApiAddress(req, res, url, refusal);
    return Boolean(refusal);
  };
  const recordFinding = (d, options) => {
    if (d.preset && d.code?.startsWith('PACK_CONFIGURATION_PRESET_LINK')) {
      const previous = diagnostics.find(
        (item) => item.code === d.code && item.pack === d.pack && item.preset === d.preset,
      );
      if (previous) {
        if (
          previous.descriptorConfigurationPreset === d.descriptorConfigurationPreset &&
          previous.bodyConfigurationPreset === d.bodyConfigurationPreset
        )
          return;
        diagnostics.remove([previous]);
      }
    }
    // A diagnostic raised in a span (a request, a job) names it; load and source findings name none (D-M-4).
    const span = d.traceId || !traces.enabled ? null : traces.current();
    const recorded = boundedFinding(
      withSeverity({
        ...d,
        ...(span?.traceId ? { traceId: span.traceId, spanId: span.spanId } : {}),
        time: new Date().toISOString(),
      }),
    );
    diagnostics.record(recorded, options);
    // The log has a line for each occurrence, also of a finding the list keeps once.
    publishLog('diagnostic', {
      level: recorded.severity,
      traceId: recorded.traceId ?? null,
      spanId: recorded.spanId ?? null,
      diagnostic: recorded,
    });
  };
  const recordDiagnostic = (d) => recordFinding(d);
  /** A finding about the project that every request to `path` raises again: one entry with a count. */
  const recordPageFinding = (d, path) => recordFinding({ ...d, path }, { repeats: true });
  function reportLongAddress(address, options) {
    const finding = longApiAddress(address, options);
    if (finding) recordDiagnostic(finding);
    return finding;
  }
  sourceDiagnostic = recordDiagnostic;
  earlySourceDiagnostics.splice(0).forEach(recordDiagnostic);
  // An error project code throws outside a request (project-code-watch.mjs) is a finding of this runtime.
  const releaseProjectCodeFaults = onProjectCodeFault(recordDiagnostic);
  recordOwners?.add({ closeHost: releaseProjectCodeFaults });
  packFileNotice = (file) => recordDiagnostic(packChangeNotice(file));
  for (const file of changedPackFiles) packFileNotice(file);
  // What a reload reports besides SOURCES_RELOADED: the record kinds the new portal lost, and the pack files that
  // still differ from what runs (packs are not part of a reload).
  const recordReloadNotices = (previousPortal, nextPortal, reloadRevision) => {
    const loss = portalSourceLoss(previousPortal, nextPortal);
    if (loss) recordDiagnostic({ ...loss, revision: reloadRevision });
    for (const file of changedPackFiles) packFileNotice(file);
  };
  // Findings of the project file (an unknown key of a version-1 project is ignored and reported) at startup.
  for (const entry of [...(project?.diagnostics ?? []), ...configurationFindings]) recordDiagnostic(entry);
  // The first portal of a shared organization reports the settings of the organization.
  const organizationSettings = sharedOrganization
    ? {}
    : { platform: platformOption, connections: settingOptionsRest.connections };
  for (const entry of configEvidenceFindings({ observed: observedOption, ...organizationSettings }))
    recordDiagnostic(entry);
  if (!sharedOrganization) await organizationHost.createBackend();
  const challengeFixture = organizationHost.providers.serviceFixtures.resolve('captcha', 'challenge');
  const localCaptcha =
    challengeFixture.level === 'fixture' && !allowLiveWrites && ['127.0.0.1', '::1'].includes(host)
      ? createLocalCaptcha({ challenge: challengeFixture.run, now: () => store.clock.now() })
      : null;
  const useLocalCaptcha = () =>
    localCaptcha && simulatorSettings().mode !== 'live' && simulatorSettings().pageMode !== 'live';
  const issueFormCaptcha = (scope) => {
    const request = trace.getStore();
    if (!useLocalCaptcha() || request?.method === 'HEAD') return null;
    return localCaptcha.issue({ ...scope, owner: webFormSessionOwner(currentIdentity(), request?.visitor) });
  };

  // Column types come from the Solution's metadata first, then from the mapping's own fields, so a table that only
  // a mapping declares answers with the types it declares there.
  const mappingWithFields = (entity, metadata) => {
    const mapping = store.resolveMapping(entity);
    return {
      ...mapping,
      fields: metadata.entities?.[mapping.logicalName]?.fields ?? mapping.fields ?? mapping.fieldMetadata,
    };
  };
  const liveMapping = (entity) => mappingWithFields(entity, solutionMetadata);
  const liquidMappings = (metadata) => {
    const mappings = new Map();
    return (entity) => {
      if (!mappings.has(entity)) {
        const mapping = store.resolveMapping(entity);
        const stored = mapping.fields ?? mapping.fieldMetadata;
        const source = metadata.entities?.[mapping.logicalName]?.fields;
        mappings.set(entity, { ...mapping, fields: source ? { ...stored, ...source } : stored });
      }
      return mappings.get(entity);
    };
  };
  const portalGlobalChoices = () => {
    const sets = new Map();
    return (name) => {
      const key = name.toLowerCase();
      if (!sets.has(key)) sets.set(key, organization.metadata.globalOptionSet(name));
      return sets.get(key);
    };
  };
  const localPortalGlobalChoices = () => (simulatorSettings().mode === 'live' ? undefined : portalGlobalChoices());
  // What the definitions of a table's columns say about their creation, read once per table and request.
  const portalColumnFacts = () => {
    if (simulatorSettings().mode === 'live') return undefined;
    const tables = new Map();
    return (table) => {
      if (!tables.has(table)) tables.set(table, organization.metadata.columnCreationFacts(table));
      return tables.get(table);
    };
  };
  const liveJson = async (pathname) => {
    const response = await live.request(pathname, {
      prefer: 'odata.include-annotations="*"',
    });
    if (response.status >= 400)
      throw error(`Live data read returned HTTP ${response.status}.`, response.status, 'LIVE_BRIDGE');
    try {
      return JSON.parse(response.body);
    } catch {
      throw error('Live data read did not return JSON.', 502, 'LIVE_BRIDGE');
    }
  };
  const auditRead = async (kind, entity, query, identity, fn) => {
    const context = trace.getStore(),
      provider = simulatorSettings().mode;
    // A Liquid read is a retrieve (entities.<table>[id]) or a retrievemultiple (fetchxml, an entity query) with its source
    // as an attribute (D-R3-9); the query and the rows read are captured (redacted) only at level full. Its audit entry
    // names this read span and the span names the entry (attributes.auditId, D-M-4).
    const single = kind === 'entity-read';
    const read = traces.start({
      kind: 'read',
      name: entity ? `${kind} ${entity}` : kind,
      module: 'liquid',
      operation: single ? 'retrieve' : 'retrievemultiple',
      entity,
      recordId: single && query?.id != null ? String(query.id) : null,
      attributes: { provider, source: kind, ...(kind === 'liquid-fetchxml' ? { query: 'fetchxml' } : {}) },
      input: () => query,
    });
    const span = audit.begin({
      kind,
      entity,
      query,
      identity,
      provider,
      method: context?.method,
      path: context?.path,
      correlationId: context?.correlationId,
      parentId: context?.spanId,
      traceId: read.traceId ?? context?.traceSpan?.traceId,
      spanId: read.spanId ?? context?.traceSpan?.spanId,
      visitorId: context?.visitor,
      sessionKey: traceSessionKey(identity?.contactId ?? identity?.id ?? null, context?.visitor),
    });
    read.set({ auditId: span.id });
    try {
      const result = await traces.run(read, fn);
      let rowCount = 0;
      if (Array.isArray(result?.entities)) rowCount = result.entities.length;
      else if (Array.isArray(result?.value)) rowCount = result.value.length;
      else if (result) rowCount = 1;
      span.finish({ rowCount });
      read.output(() => result ?? null);
      read.end({
        attributes: { rowCount, ...(result?.moreRecords || result?.more_records ? { moreRecords: true } : {}) },
      });
      return result;
    } catch (cause) {
      span.finish({
        status: cause.status ?? cause.statusCode ?? 500,
        error: cause,
      });
      read.fail(cause);
      throw cause;
    }
  };
  // Form quota and condition reads can run inside their record write. They share its open store transaction.
  const requireRenderSource = ({ mutable = false } = {}) => {
    const admitted = trace.getStore()?.admittedPortalRender;
    if (!admitted) return;
    if (mutable) admitted.usedMutableInputs = true;
    try {
      requirePortalSourceEpoch(admitted.epoch);
    } catch (error_) {
      admitted.sourceConflict = error_;
      throw error_;
    }
  };
  const readPortalData = (execute) => {
    const read = () => {
      // A queued read can start after a source publication; its permission model must still match admission.
      requireRenderSource();
      return execute();
    };
    return store.inTransaction() ? read() : store.readOperation(read, { duringCommit: true });
  };
  // A read of a page or a service that a limit refuses reports that here, once, whatever its caller does with the error. A
  // caller that asks for the findings of its query gets this one with them.
  const reportLimit = (entry) => {
    if (isReadLimit(entry)) recordDiagnostic({ ...entry, path: trace.getStore()?.path });
  };
  const localPortalFetch = (xml, identity, fetchOptions = {}) => {
    const metadata = solutionMetadata;
    const { right, uncheckedRows } = fetchOptions;
    return readPortalData(async () =>
      normalizeMockLiquidFetchXml(
        await store.withPortalReadSources(identity, { fetchXml: xml, right, uncheckedRows }, () =>
          store.fetchXml(xml, identity, {
            platformLanguageCode: fetchOptions.language?.code ?? 'en-US',
            portalRequest: true,
            right,
            uncheckedRows,
            fetchCache: fetchOptions.fetchCache,
            diagnostic: fetchOptions.diagnostic ?? reportLimit,
            liquidTag: fetchOptions.liquidTag,
            nativeGridIntersection: fetchOptions.nativeGridIntersection,
            gridParent: fetchOptions.gridParent,
            portalView: fetchOptions.portalView,
            gridView: fetchOptions.gridView,
            joinReads: fetchOptions.joinReads,
            actionCriterion: fetchOptions.actionCriterion,
            reportUncheckedRead: fetchOptions.reportUncheckedRead,
          }),
        ),
        xml,
        liquidMappings(metadata),
        { lcid: fetchOptions.language?.lcid, globalChoices: portalGlobalChoices() },
      ),
    );
  };
  const rawReadProvider = {
    async fetchXml(xml, identity, fetchOptions = {}) {
      if (simulatorSettings().mode !== 'live') return localPortalFetch(xml, identity, fetchOptions);
      requireRenderSource({ mutable: true });
      const entity = parseFetchXml(xml).children.find((n) => n.name === 'entity')?.attrs.name;
      if (!entity) throw error('FetchXML requires a root entity.');
      const mapping = liveMapping(entity);
      return live.fetchXml(
        fetchOptions.actionCriterion ? connectedCriterionFetchXml(xml, mapping.idColumn) : xml,
        mapping,
      );
    },
    async get(entity, id, identity, readOptions = {}) {
      if (simulatorSettings().mode !== 'live')
        return readPortalData(async () => {
          const mappings = liquidMappings(solutionMetadata);
          return normalizeMockLiquidRecord(
            await store.withPortalReadSources(identity, { table: entity, id }, () =>
              store.get(entity, id, identity, {
                portalRequest: true,
                // A read the hosted form does not send to Dataverse (its values travel with the page) runs no read steps.
                ...(readOptions.skipPluginRead === true ? { skipPluginRead: true } : {}),
              }),
            ),
            mappings(entity),
            { mappings, lcid: readOptions.language?.lcid, globalChoices: portalGlobalChoices() },
          );
        });
      const mapping = liveMapping(entity);
      return normalizeLiveRecord(await liveJson(`/_api/${mapping.entitySet}(${encodeURIComponent(id)})`), mapping);
    },
    async query(entity, params, identity) {
      if (simulatorSettings().mode !== 'live')
        return readPortalData(async () => {
          const queryValue = (name) => (params instanceof URLSearchParams ? params.get(name) : params?.[name]);
          const result = await store.withPortalReadSources(
            identity,
            { table: entity, expand: queryValue('$expand') },
            () => store.query(entity, params, identity, undefined, { portalRequest: true, diagnostic: reportLimit }),
          );
          const mappings = liquidMappings(solutionMetadata);
          return {
            ...result,
            value: normalizeMockLiquidRecord(result.value, mappings(entity), {
              aggregate: Boolean(queryValue('$apply')),
              mappings,
              globalChoices: portalGlobalChoices(),
            }),
          };
        });
      const mapping = liveMapping(entity);
      const query = new URLSearchParams(params ?? {});
      const result = await liveJson(`/_api/${mapping.entitySet}${query.size ? '?' + query : ''}`);
      if (!Array.isArray(result.value))
        throw error('Live data query did not return a value array.', 502, 'LIVE_BRIDGE');
      return {
        ...result,
        value: result.value.map((row) => normalizeLiveRecord(row, mapping)),
      };
    },
  };
  const readProvider = {
    // The runtime's portal reads run the read pipeline: forms send the hosted form's reads through it
    // (form-read-messages.mjs). Live mode reads the real portal, which already sends them: no extra reads.
    get sendsFormReadMessages() {
      return simulatorSettings().mode !== 'live';
    },
    fetchXml: (xml, identity, fetchOptions) =>
      auditRead('liquid-fetchxml', /<entity\b[^>]*\bname\s*=\s*["']([^"']+)/i.exec(xml)?.[1], xml, identity, () =>
        rawReadProvider.fetchXml(xml, identity, fetchOptions),
      ),
    get: (entity, id, identity, readOptions) =>
      auditRead('entity-read', entity, { id }, identity, () => rawReadProvider.get(entity, id, identity, readOptions)),
    query: (entity, params, identity) =>
      auditRead('entity-query', entity, params, identity, () => rawReadProvider.query(entity, params, identity)),
    /** The check of one row that the portal sends with a read by ID; over the limit of joins it fails for every row. */
    assertRecordCheck(entity, id, identity) {
      if (simulatorSettings().mode !== 'live')
        store.assertRecordCheckQuery(entity, id, identity, { diagnostic: reportLimit });
    },
  };
  // A native service answers a failed read with its text and no page prints it, so the finding is recorded here, once. A
  // refusal of the table permissions and a missing record are answers of the service.
  const serviceReadProvider = (path) => {
    const reported = async (read) => {
      try {
        return await read();
      } catch (error_) {
        if (![403, 404].includes(error_.status) && !error_.details?.findingReported) {
          const finding = unreportedFinding(error_) ?? {
            code: error_.code ?? 'RUNTIME_ERROR',
            message: error_.message,
          };
          error_.details = { ...error_.details, permissionDiagnostic: finding, findingReported: true };
          recordPageFinding(finding, path);
        }
        throw error_;
      }
    };
    return {
      sendsFormReadMessages: readProvider.sendsFormReadMessages,
      fetchXml: (...args) => reported(() => readProvider.fetchXml(...args)),
      get: (...args) => reported(() => readProvider.get(...args)),
      query: (...args) => reported(() => readProvider.query(...args)),
    };
  };
  const writeFormRecord = async (entity, id, values, identity) => {
    if (simulatorSettings().mode !== 'live')
      return store.transact(
        () =>
          id
            ? portalRecordWrites(store, { portalRequest: true }).update(entity, id, values, identity)
            : portalRecordWrites(store, { portalRequest: true }).create(entity, values, identity),
        { incremental: true },
      );
    const mapping = liveMapping(entity);
    const recordSuffix = id ? `(${encodeURIComponent(id)})` : '';
    const response = await live.request(`/_api/${mapping.entitySet}${recordSuffix}`, {
      method: id ? 'PATCH' : 'POST',
      body: Buffer.from(JSON.stringify(values)),
      contentType: 'application/json',
      prefer: 'return=representation',
    });
    if (response.status >= 400)
      throw error(`Live form data write returned HTTP ${response.status}.`, response.status, 'LIVE_BRIDGE');
    if (response.body?.length) {
      try {
        return normalizeLiveRecord(JSON.parse(response.body), mapping);
      } catch {
        throw error('Live form data write did not return JSON.', 502, 'LIVE_BRIDGE');
      }
    }
    const recordId = id ?? response.headers.entityid ?? trailingParenthesized(response.headers['odata-entityid'] ?? '');
    if (!recordId) throw error('Live form write succeeded without returning a record identifier.', 502, 'LIVE_BRIDGE');
    return { [mapping.idColumn]: recordId };
  };
  // The site's application user ("# Portals-<site name>", plugin-portal-caller.mjs portalApplicationUserName), which server logic's InvokeCustomApi runs as: the observed one
  // (observed.portalApplicationUserId) when the organization has it, else a local application user for this site, created
  // once. The native Portal Application User, Service Writer and Service Deleter roles are not seeded locally, so System
  // Administrator stands in for them.
  const portalApplicationAppId = () =>
    uuidV5(
      organization.organizationId,
      `portal-application:${String(portal.website?.id ?? '')
        .replace(/[{}]/g, '')
        .toLowerCase()}`,
    );
  // The application user id when it exists (observed or local), else null; never writes.
  const existingPortalApplicationUser = () => {
    const known = (id) =>
      id &&
      store
        .tableRows('systemuser')
        .some((row) => String(row.systemuserid).toLowerCase() === String(id).replace(/[{}]/g, '').toLowerCase());
    if (known(store.observed?.portalApplicationUserId))
      return String(store.observed.portalApplicationUserId).replace(/[{}]/g, '').toLowerCase();
    const id = uuidV5(organization.organizationId, `systemuser:app:${portalApplicationAppId()}`);
    return known(id) ? id : null;
  };
  // The creations that wait for the store or run in it, by application: a caller that finds no user meanwhile waits for
  // that one. Each would otherwise queue a transaction of its own, and all but the first would commit nothing.
  const applicationUserCreations = new Map();
  const portalApplicationUser = async () => {
    const existing = existingPortalApplicationUser();
    if (existing) return existing;
    const appId = portalApplicationAppId();
    const create = () =>
      createApplicationUser(
        store,
        { organizationId: organization.organizationId, tenantId: organization.tenantId ?? 'local' },
        { appId, displayName: portalApplicationUserName(portal.website?.name), roles: ['System Administrator'] },
        // The user does not exist (checked above), so the transaction writes: it backs up only what it reaches.
        { tracked: true },
      );
    // Inside a transaction the creation joins it; a creation queued behind that transaction would never be reached.
    if (store.inTransaction()) await create();
    else {
      if (!applicationUserCreations.has(appId))
        applicationUserCreations.set(
          appId,
          create().finally(() => applicationUserCreations.delete(appId)),
        );
      await applicationUserCreations.get(appId);
    }
    return uuidV5(organization.organizationId, `systemuser:app:${appId}`);
  };
  const applicationWorkflowPrincipal = async () => {
    const id = await portalApplicationUser();
    const user = store.tableRows('systemuser').find((row) => row.systemuserid === id);
    return organizationPrincipalContext(store, user);
  };
  const portalWorkflowPrincipal = async (identity) => {
    const mapped = store.portalAuthorization?.principal(identity);
    if (mapped?.user) return organizationPrincipalContext(store, mapped.user, { caller: mapped.caller });
    return applicationWorkflowPrincipal();
  };
  const runListWorkflow = (input) => {
    const run = organization.api.executePortalListWorkflow;
    if (!run) throw error('Classic workflow execution is unavailable.', 501, 'WorkflowUnsupported');
    return run({ ...input, principal: portalWorkflowPrincipal });
  };
  const canRunFormWorkflow = (workflowId, entity) =>
    simulatorSettings().mode !== 'live' &&
    !store.recordPipeline?.virtualProviders?.status(entity)?.virtual &&
    organization.api.hasPortalFormWorkflow?.(workflowId, entity) === true;
  const runFormWorkflow = ({ verify, ...input }) => {
    const run = organization.api.executePortalFormWorkflow;
    const assertLocal = () => {
      try {
        verify?.();
      } catch (cause) {
        // Preserve the portal admission error through the classic workflow failure envelope.
        throw new DataError(cause.message, cause.status, cause.code, cause.details);
      }
      if (!run || simulatorSettings().mode === 'live')
        throw new DataError('Local Basic Form workflow execution is unavailable.', 501, 'WorkflowUnsupported');
    };
    assertLocal();
    return run({ ...input, principal: portalWorkflowPrincipal, verify: assertLocal });
  };
  // A Basic Form record action's Dataverse messages run as the site's application user (the legacy portal service context).
  const runFormMessage = (input) =>
    organizationCustomApi(organization, {
      principal: portalApplicationUser,
      origin: dataverse?.origin ?? localOrigin,
    })(input);
  // Server-object bridges of exported server logic (exported-operations.mjs runExportedServerLogic `services`).
  const serverLogicServices = () => ({
    // Enhanced authorization: the visitor's mapped Dataverse user (impersonation; portal-authorization.mjs), else the application user.
    invokeCustomApi: organizationCustomApi(organization, {
      principal: async () => store.portalAuthorization?.principalId(currentIdentity()) ?? portalApplicationUser(),
      origin: dataverse?.origin ?? localOrigin,
    }),
    // The flow API's answer (portalFlowOutcome), as the server-object envelope's status and body.
    triggerFlow: async ({ flowId, payload, identity }) => {
      const outcome = await portalFlowOutcome({
        flow: operationPortal().cloudFlows.find(
          (record) =>
            String(record.processId ?? '')
              .replace(/[{}]/g, '')
              .toLowerCase() === flowId,
        ),
        input: payload,
        identity,
        requestedAt: +store.clock.now(),
      });
      return {
        status: outcome.status,
        body: outcome.error ? JSON.stringify(outcome.error) : (outcome.text ?? ''),
        headers: {},
      };
    },
    httpRewrites: Object.assign(
      {},
      ...Object.values(settingOptionsRest.connections ?? {}).map((connection) => connection?.settings?.rewrites ?? {}),
    ),
    log: (entry) =>
      recordDiagnostic({
        code: 'SERVER_LOGIC_LOG',
        severity: logSeverity(entry.level),
        ...entry,
        message: auditText(entry.message),
      }),
    diagnostic: (entry) => recordDiagnostic(entry),
  });
  // The portal cloud-flow pipeline (/_api/cloudflow/<version>/trigger/<guid> and Server.Connector.CloudFlow.TriggerAsync).
  // A refusal answers { status, body, refusal }: refusal is the Power Pages flow API's code (powerPagesFlowAnswer). `onRun`
  // receives a tracked exported run's id, `responseClosed` runs the flow without waiting for its Response and `requestedAt`
  // (store clock) starts the 120-second Response limit.
  // The refusal of a flow request the caller cannot make: no such flow, or a caller without the flow's web role.
  const flowAccessRefusal = (flow, identity) => {
    if (!flow)
      return {
        status: 404,
        refusal: 'IncorrectFlowId',
        body: { error: { code: 'NotFound', message: 'The site has no such cloud flow.' } },
      };
    try {
      assertOperationRole(flow, identity);
    } catch (cause) {
      return {
        status: cause.status ?? 403,
        refusal: 'MissingPermissions',
        body: { error: { code: cause.code ?? 'Forbidden', message: cause.message } },
      };
    }
    return null;
  };
  // Hosted session F8 (disabled group, two runs): a workflow that is not activated answers FlowDisabled at once, and a
  // consumer whose workflow is gone answers FlowNotFound. Explicit local activation runs a Draft export. A mock or pack
  // handler answers for the flow without reading its definition, so neither check applies to it.
  const flowDefinitionRefusal = (item, workflow) => {
    if (!['placeholder', 'exported'].includes(item.mode)) return null;
    if (workflow?.active === false && item.configuration?.activation !== 'local-enabled')
      return {
        status: 400,
        refusal: 'FlowDisabled',
        body: { error: { code: 'FlowDisabled', message: 'The cloud flow is not activated in its exported source.' } },
      };
    if (!workflow) {
      recordDiagnostic({
        code: 'CLOUD_FLOW_DEFINITION_MISSING',
        severity: 'warning',
        operationKey: item.key,
        message:
          'The cloud-flow consumer names a flow that has no definition in the selected Solution sources; it answers FlowNotFound, as a deleted flow does. Select its Solution or configure a local response.',
      });
      return {
        status: 404,
        refusal: 'FlowNotFound',
        body: { error: { code: 'FlowNotFound', message: 'The cloud flow has no definition in the selected sources.' } },
      };
    }
    return null;
  };
  const runPortalFlow = async ({ flow, input, identity, onRun = null, responseClosed = false, requestedAt = null }) => {
    const accessRefusal = flowAccessRefusal(flow, identity);
    if (accessRefusal) return accessRefusal;
    const flowHandler = registeredOperations.cloudFlows.get(flow.name.toLowerCase());
    const item = operations().find((item) => item.kind === 'cloud-flow' && item.id === flow.id);
    if (item.mode === 'disabled') throw error('This cloud flow is explicitly disabled locally.', 503);
    const workflow = workflowsView().get(
      String(flow.processId ?? '')
        .replace(/[{}]/g, '')
        .toLowerCase(),
    );
    const definitionRefusal = flowDefinitionRefusal(item, workflow);
    if (definitionRefusal) return definitionRefusal;
    if (item.mode === 'placeholder') operationPlaceholder(item);
    const correlationId = currentRequest()?.correlationId ?? null;
    const context = {
      onRun,
      responseClosed,
      record: flow,
      workflows: workflowsView(),
      input,
      identity,
      store,
      portal,
      serviceProfile: registeredOperations.flowIdentities.get(
        String(flow.processId ?? '')
          .replace(/[{}]/g, '')
          .toLowerCase(),
      ),
      steps: item.configuration?.steps,
      diagnostic: (entry) =>
        // Every run with the same input repeats it, so it is one entry for each flow and cause.
        entry.code === 'FLOW_TRIGGER_SCHEMA_MISMATCH'
          ? recordFinding({ ...entry, flow: flow.name }, { repeats: true })
          : recordDiagnostic({ ...entry, correlationId }),
      connectors: organizationHost.connectors,
      context: { correlationId, boundedPortalInput: true, secrets: organizationHost.providers.secrets },
    };
    if (item.mode === 'handler' && !flowHandler) operationPlaceholder(item);
    if (item.mode === 'mock')
      return {
        status: item.configuration.status ?? 200,
        body: Object.hasOwn(item.configuration, 'body') ? item.configuration.body : {},
      };
    if (item.mode === 'exported') {
      const value = await runExportedCloudFlow(context);
      // A run that waited before its Response: the request waits for it.
      return awaitPortalFlowResponse(store, value, { requestedAt });
    }
    return packHandlerAnswer(
      {
        kind: 'cloudFlows',
        name: flow.name,
        describe:
          'the flow response ({ status, body } or the body itself), for example the result of runExportedCloudFlow()',
      },
      () => flowHandler({ ...context, runExportedCloudFlow: () => runExportedCloudFlow(context) }),
    );
  };
  // The Power Pages flow API's answer of one flow request (powerPagesFlowAnswer): the HTTP route and CloudFlow.TriggerAsync.
  const portalFlowOutcome = async ({ flow, input, identity, responseClosed = false, requestedAt = null }) => {
    const item = flow && operations().find((entry) => entry.kind === 'cloud-flow' && entry.id === flow.id);
    const responds =
      item?.mode === 'exported'
        ? workflowAnswers(
            workflowsView().get(
              String(flow.processId ?? '')
                .replace(/[{}]/g, '')
                .toLowerCase(),
            ),
          )
        : true;
    let runId = null;
    try {
      const answer = await runPortalFlow({
        flow,
        input,
        identity,
        onRun: (started) => (runId = started),
        responseClosed,
        requestedAt,
      });
      return powerPagesFlowAnswer({ answer, runId, responds });
    } catch (cause) {
      if (lifetime.closing && cause?.code === 'FlowResponseHostClosed')
        return {
          status: 503,
          error: { ErrorCode: 'SIMULATOR_CLOSING', Message: 'The local runtime is shutting down.' },
        };
      return powerPagesFlowAnswer({ error: cause, runId, responds });
    }
  };
  // POST /_api/cloudflow/<version>/trigger/<id> as the Power Pages flow API answers it (hosted session F8, two runs; the
  // statuses and bodies are powerPagesFlowAnswer's). Another method answers 404 with no body. The request filters refuse
  // before the flow is looked up: without this session's anti-forgery token or X-Requested-With, or with a body that does not
  // parse, the platform's 500 error page. The id is the consumer's process id (no braces, any case); an unknown, malformed,
  // braced, consumer or other site's id answers IncorrectFlowId, no id the Web API's 400 9004010A. An eventData string that is
  // not JSON answers an empty 500; a body without an eventData string runs the flow without waiting for its Response.
  // The cloud-flow request body: URL-encoded fields or JSON (an empty body is {}); undefined when it does not parse.
  const cloudFlowBody = async (req) => {
    const form = /^application\/x-www-form-urlencoded\b/i.test(String(req.headers['content-type'] ?? ''));
    // The signed-in form endpoint accepted a 20,000,000-byte event (sl-dec21).
    const body = (await rawBody(req, form ? 20 * 1024 * 1024 : MAX_RAW_BODY)).toString('utf8');
    try {
      if (form) return Object.fromEntries(new URLSearchParams(body));
      // The JSON reader counts the outer request in UTF-16 code units, including escaping
      // and whitespace. A form's eventData value does not pass through it (sl-dec21).
      if (body.length > 2 ** 21) return undefined;
      return body.trim() ? JSON.parse(body) : {};
    } catch {
      return undefined;
    }
  };
  // The flow input of a parsed body: { eventData, input }, the input parsed from an eventData string ({} without one), or
  // null when eventData is a string that is not JSON.
  const cloudFlowEvent = (parsed) => {
    const eventData = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.eventData : undefined;
    if (typeof eventData !== 'string') return { eventData, input: {} };
    try {
      return { eventData, input: JSON.parse(eventData) };
    } catch {
      return null;
    }
  };
  // The cloud flow a request's id names: the consumer's process id (no braces, any case), or a flow record's path.
  const cloudFlowForSegment = (segment, pathname) => {
    const id = segment.toLowerCase();
    return operationPortal().cloudFlows.find((record) =>
      record.processId
        ? String(record.processId).replace(/[{}]/g, '').toLowerCase() === id
        : record.path?.replace(/\/$/, '').toLowerCase() === pathname.replace(/\/$/, '').toLowerCase(),
    );
  };
  const cloudFlowRequest = async (req, res, pathname, segment) => {
    const requestedAt = +store.clock.now();
    const identity = currentIdentity();
    const signedIn = Boolean(identity?.contactId ?? identity?.id);
    const noStore = { 'cache-control': PAGE_CACHE_CONTROL, pragma: 'no-cache', expires: '-1' };
    const write = (status, headers, body, failure = null) => {
      if (failure) res[auditResponse] = { error: failure };
      res.writeHead(status, { ...headers, 'x-sim-route': 'cloud-flow-local' });
      res.end(body);
    };
    // The error document carries the site's headers, the platform default policy with a fresh nonce, and the gateway's
    // request id and Server-Timing (dec17-portal spare-more cloudflow-unknown:post, runs a and b).
    const errorPage = (code, message) =>
      write(
        500,
        {
          ...siteHeaders(operationPortal(), { freshNonce: true }),
          ...correlationHeaders(500, { method: req.method }),
          'content-type': 'text/html; charset=utf-8',
          ...noStore,
        },
        platformErrorDocument(store.clock.now()),
        {
          code,
          message,
        },
      );
    if (req.method !== 'POST') return write(404, noStore);
    if (!sameToken(req.headers.__requestverificationtoken, headerToken(req)))
      return errorPage(
        'HttpAntiForgeryException',
        req.headers.__requestverificationtoken
          ? 'The portal verification token is not valid for this session.'
          : 'Missing portal verification token.',
      );
    if (!String(req.headers['x-requested-with'] ?? '').trim())
      return errorPage('AjaxRequestRequired', 'The cloud-flow API takes only requests with X-Requested-With.');
    const parsed = await cloudFlowBody(req);
    if (parsed === undefined) return errorPage('InvalidRequestBody', 'The cloud-flow request body is not valid JSON.');
    const event = cloudFlowEvent(parsed);
    if (!event)
      return write(500, noStore, undefined, { code: 'InvalidEventData', message: 'eventData is not valid JSON.' });
    const { eventData, input } = event;
    if (!segment) {
      const failure = { code: '9004010A', message: 'An unexpected error occurred while processing the request' };
      return write(
        400,
        {
          'content-type': 'application/json; charset=utf-8',
          ...noStore,
          ...(signedIn ? {} : { 'cache-control': 'no-cache' }),
        },
        JSON.stringify({ error: failure }),
        failure,
      );
    }
    const flow = cloudFlowForSegment(segment, pathname);
    const outcome = await portalFlowOutcome({
      flow,
      input: powerPagesFlowPayload(input, {
        portal,
        portalId: observedPortalId(),
        siteUrl: siteOrigin(),
        identity,
      }),
      identity,
      responseClosed: typeof eventData !== 'string',
      requestedAt,
    });
    if (outcome.error)
      // Every answer with an ErrorCode is privately cacheable for an anonymous caller and not stored for a signed-in one, also a
      // 2xx (recorded 2026-12-24, two runs).
      return write(
        outcome.status,
        {
          'content-type': 'application/json; charset=utf-8',
          ...(signedIn ? noStore : { 'cache-control': 'private' }),
        },
        JSON.stringify(outcome.error),
        { code: outcome.error.ErrorCode, message: outcome.error.Message },
      );
    if (outcome.text !== undefined)
      return write(outcome.status, { 'content-type': 'text/html; charset=utf-8', ...noStore }, outcome.text);
    return write(outcome.status, noStore);
  };
  const executeServerLogic = async ({
    name,
    method = 'GET',
    operation,
    body = '',
    input = '',
    query = {},
    requestUrl,
    requestHeaders,
  }) => {
    const record = operationPortal().serverLogics.find(
      (record) => record.name.toLowerCase() === String(name).toLowerCase(),
    );
    const handler = registeredOperations.serverLogics.get(record?.name.toLowerCase());
    if (!record || simulatorSettings().mode === 'live') return null;
    assertServerLogicEnabled(portal, (entry) => recordDiagnostic({ ...entry, name: record.name }));
    const identity = currentIdentity();
    assertServerLogicRole(record, identity);
    // Only the Liquid tag passes an operation: without one it answers 400 and runs nothing (recorded, two runs).
    if (operation === '') throw error('The serverlogic tag names no operation.', 400, 'SERVER_LOGIC_OPERATION_MISSING');
    const item = operations().find((item) => item.kind === 'server-logic' && item.id === record.id);
    if (item.mode === 'placeholder') operationPlaceholder(item);
    if (item.mode === 'disabled') throw error('This backend operation is explicitly disabled locally.', 503);
    if (item.mode === 'mock') {
      if ((item.configuration.status ?? 200) >= 400)
        throw error('Configured local operation failure.', item.configuration.status, 'LocalOperationMockFailure');
      return JSON.stringify(Object.hasOwn(item.configuration, 'body') ? item.configuration.body : {});
    }
    // The site's application user exists with the site on the platform. Provision the local one here, before the
    // bounded run: its one-time creation is a persisted transaction (host work), never exported-code time, so a first
    // Dataverse.InvokeCustomApi must not spend the run's local time limit on it. Idempotent once it exists.
    await portalApplicationUser();
    const context = {
      record,
      portal,
      store,
      identity,
      method,
      operation,
      body,
      input,
      query,
      requestUrl,
      requestHeaders,
      siteUrl: siteOrigin(),
      portalId: observedPortalId(),
      timeout: serverLogicTimeoutMs,
      environmentVariables: environmentVariablePayload(store.state),
      services: serverLogicServices(),
    };
    if (item.mode === 'exported') return runExportedServerLogic(context);
    if (!handler) operationPlaceholder(item);
    const answer = await packHandlerAnswer({ kind: 'serverLogics', name: record.name, usable: () => true }, () =>
      handler({ ...context, runExportedServerLogic: () => runExportedServerLogic(context) }),
    );
    return typeof answer === 'string' ? answer : JSON.stringify(answer ?? null);
  };
  const formSubmissionOptions = (formIdentity, visitor, pageTarget, req) => {
    const formLanguage = renderer.requestLanguage(pageTarget);
    const associateFormRecord = async (entity, id, navigation, targetId, _identity) => {
      const mapping = liveMapping(entity),
        target = liveMapping(mapping.relationships?.[navigation]?.entity);
      const response = await live.request(`/_api/${mapping.entitySet}(${encodeURIComponent(id)})/${navigation}/$ref`, {
        method: 'POST',
        body: Buffer.from(JSON.stringify({ '@odata.id': `${live.origin}/_api/${target.entitySet}(${targetId})` })),
        contentType: 'application/json',
      });
      if (response.status >= 400)
        throw error(`Live form association returned HTTP ${response.status}.`, response.status, 'LIVE_BRIDGE');
    };
    // A request of its own before the record's: the live site has no transaction over both.
    const writeFormFile = async (entity, id, column, { operation, name, content }) => {
      const query = operation === 'upload' ? `?x-ms-file-name=${encodeURIComponent(name)}` : '';
      const response = await live.request(
        `/_api/${liveMapping(entity).entitySet}(${encodeURIComponent(id)})/${encodeURIComponent(column)}${query}`,
        operation === 'upload'
          ? { method: 'PUT', body: Buffer.from(content, 'base64'), contentType: 'application/octet-stream' }
          : { method: 'DELETE' },
      );
      if (response.status >= 400)
        throw error(`Live form file write returned HTTP ${response.status}.`, response.status, 'LIVE_BRIDGE');
    };
    return {
      portal,
      store,
      identity: formIdentity,
      now: () => new Date(store.clock.now()),
      timeZone: visitorZone(req.headers.cookie),
      // FileStorage/CloudStorageAccount: attachment bytes go to storage route portalCloudAttachments (lib/form-service.mjs).
      cloudAttachments: () => organizationHost.providers.storage.forRoute('portalCloudAttachments'),
      diagnostic: recordDiagnostic,
      observed: observedSnapshot(),
      verifyCaptcha: useLocalCaptcha()
        ? (scope, proof) =>
            useLocalCaptcha() &&
            localCaptcha.redeem({ ...scope, owner: webFormSessionOwner(formIdentity, visitor) }, proof)
        : null,
      issueCaptcha: useLocalCaptcha()
        ? (scope) => localCaptcha.issue({ ...scope, owner: webFormSessionOwner(formIdentity, visitor) })
        : null,
      schemas: {
        ...solutionMetadata.componentSchemas,
        ...config().componentSchemas,
      },
      metadata: modelMetadata(),
      globalChoices: localPortalGlobalChoices(),
      readProvider,
      writeProvider: {
        create: (entity, values, identity) => writeFormRecord(entity, null, values, identity),
        update: writeFormRecord,
        associate: async (entity, id, navigation, targetId, identity) =>
          simulatorSettings().mode !== 'live'
            ? store.associate(entity, id, navigation, targetId, identity)
            : associateFormRecord(entity, id, navigation, targetId, identity),
        // The live bridge writes through the portal Web API, which creates activity parties only as a deep insert of
        // their activity (form-service.mjs, Is Activity Party).
        get activityPartyDeepInsert() {
          return simulatorSettings().mode === 'live';
        },
        // A submission's record, associations and notes form one unit. Locally the
        // store transaction restores everything on failure; the live bridge has no
        // transaction, so the records the unit created are deleted again.
        transaction: async (work) => {
          if (simulatorSettings().mode !== 'live')
            return store.transact(
              () =>
                // A form write is a portal call of the signed-in contact (IsPortalsClientCall, PortalsContactId).
                work(portalRecordWrites(store, { portalRequest: true })),
              { incremental: true },
            );
          const created = [];
          try {
            return await work({
              create: async (entity, values, identity) => {
                const row = await writeFormRecord(entity, null, values, identity);
                const id = row?.[liveMapping(entity).idColumn];
                if (id) created.push({ entity, id });
                return row;
              },
              update: writeFormRecord,
              associate: associateFormRecord,
              file: writeFormFile,
            });
          } catch (cause) {
            for (const row of created.toReversed()) {
              const response = await live
                .request(`/_api/${liveMapping(row.entity).entitySet}(${encodeURIComponent(row.id)})`, {
                  method: 'DELETE',
                })
                .catch(() => ({ status: 0 }));
              if (!(response.status >= 200 && response.status < 300))
                recordDiagnostic({
                  code: 'FORM_UNIT_COMPENSATION_FAILED',
                  severity: 'error',
                  message: `A live form submission failed after creating ${row.entity} ${row.id}; deleting it again returned HTTP ${response.status}.`,
                });
            }
            throw cause;
          }
        },
      },
      requestUrl: pageTarget.href,
      sessions: webFormSessions,
      owner: webFormSessionOwner(formIdentity, visitor),
      // Locally a multistep session is also its adx_webformsession row; the live site keeps its own.
      webFormSessionRows: simulatorSettings().mode !== 'live',
      // An anonymous row needs the identification the browser already holds: a visitor this request started (a
      // cookieless request) gets bounded session bookkeeping and no row.
      anonymousIdentified: Boolean(visitor) && visitor === trace.getStore()?.cookieVisitor,
      userHostAddress: trace.getStore()?.remoteAddress ?? null,
      language: {
        lcid: formLanguage.selected?.lcid ?? null,
        defaultLcid: formLanguage.languages.find((entry) => entry.isDefault)?.lcid ?? null,
      },
    };
  };
  // Entity members that are not attributes (Learn, liquid-objects#entities). Each read runs with the visitor's identity through
  // the permission-checked read provider, so the table and column permissions of the entity read apply to them too.
  const memberRows = async (xml) => {
    const result = await readProvider.fetchXml(xml, currentIdentity());
    return result.entities ?? result.value ?? [];
  };
  const entityNotes = async (id) =>
    portalNotes(
      await memberRows(
        `<fetch><entity name="annotation"><all-attributes/><filter type="and"><condition attribute="objectid" operator="eq" value="${escaped(id)}"/></filter><order attribute="createdon"/></entity></fetch>`,
      ),
      currentIdentity(),
    );
  const storedRow = async (table, id, identity) => {
    try {
      return (await store.readOperation(() => store.get(table, id, identity, { portalRequest: true }))) ?? null;
    } catch {
      // A row the visitor cannot read has no stored copy to test the scoped grants on; the id alone decides them.
      return null;
    }
  };
  const entityPermissions = async (table, id) => {
    const identity = currentIdentity();
    // Live: the site's own permission answer is not local, so the read that reached this member is the only grant known.
    if (simulatorSettings().mode === 'live')
      return {
        can_read: true,
        can_write: false,
        can_create: false,
        can_delete: false,
        can_append: false,
        can_append_to: false,
        rules_exist: true,
      };
    const row = (await storedRow(table, id, identity)) ?? { [store.resolveMapping(table).idColumn]: id };
    const allowed = (operation) => {
      try {
        return store.allowed(table, operation, row, identity);
      } catch {
        return false;
      }
    };
    return {
      can_read: allowed('read'),
      can_write: allowed('update'),
      can_create: allowed('create'),
      can_delete: allowed('delete'),
      can_append: allowed('append'),
      can_append_to: allowed('appendTo'),
      rules_exist: store.rules(table, 'read', identity).length > 0,
    };
  };
  // A lookup value in a portal read is an entity reference; its key is the id.
  const referenceValue = (value) => (value && typeof value === 'object' ? value.id : value);
  // The rows a relationship leads to from a source value: target[to] equals the value, or the intersect table links them.
  const relationshipXml = (relationship, value) => {
    const match = escaped(value);
    if (!relationship.intersect)
      return `<fetch><entity name="${relationship.entity}"><all-attributes/><filter type="and"><condition attribute="${relationship.to}" operator="eq" value="${match}"/></filter></entity></fetch>`;
    const { entity, from, to } = relationship.intersect;
    return `<fetch><entity name="${relationship.entity}"><all-attributes/><link-entity name="${entity}" from="${to}" to="${relationship.to}"><filter type="and"><condition attribute="${from}" operator="eq" value="${match}"/></filter></link-entity></entity></fetch>`;
  };
  // The related rows read as Liquid entity records do: a multi-select column reads as its string-stored text.
  const relatedRows = async (relationship, value) => {
    if (value == null) return [];
    const multiSelect = choiceColumnsOf(modelMetadata(), relationship.entity);
    return (await memberRows(relationshipXml(relationship, value))).map((row) => choiceTextRow(row, multiSelect));
  };
  const entityRelated = async (table, id, name) => {
    const relationships = store.resolveMapping(table).relationships ?? {};
    if (!Object.hasOwn(relationships, name)) return null;
    const relationship = relationships[name];
    const source = await readProvider.get(table, id, currentIdentity());
    const rows = await relatedRows(relationship, referenceValue(source?.[relationship.from]));
    if (relationship.entity !== table || relationship.intersect)
      return relationship.many === false ? (rows[0] ?? null) : rows;
    // A reflexive relationship answers both directions: the rows that reference this one and the row it references.
    const reverse = { ...relationship, from: relationship.to, to: relationship.from };
    const referenced = await relatedRows(reverse, referenceValue(source?.[relationship.to]));
    return { is_reflexive: true, referenced: referenced[0] ?? null, referencing: rows };
  };
  const mutableRenderInput =
    (read) =>
    (...args) => {
      requireRenderSource({ mutable: true });
      return read(...args);
    };
  const entityMembers = {
    notes: mutableRenderInput((_table, id) => entityNotes(id)),
    permissions: mutableRenderInput(entityPermissions),
    related: mutableRenderInput(entityRelated),
  };
  /** The answer to a query of a table without a mapping, where the site is set to show it as empty; else null. */
  const emptyUnmappedFetch = (xml, source) =>
    simulatorSettings().mode === 'live'
      ? null
      : emptyUnmappedLiquidFetchXml(xml, {
          observed: observedSnapshot() ?? source.observed,
          resolveMapping: (name) => store.resolveMapping(name),
        });
  const buildRenderer = (source = sources().portal, metadata = modelMetadata()) =>
    createPortalRenderer(source, {
      sourceIndexCache,
      clock: store.clock,
      baseCurrency: mutableRenderInput(() => baseCurrency(store)),
      moneyFormat: mutableRenderInput((record, column) =>
        recordMoneyFormat(
          {
            store,
            metadata: modelMetadata(),
            read:
              simulatorSettings().mode === 'live'
                ? (table, id) => readProvider.get(table, id, currentIdentity())
                : null,
          },
          record,
          column,
        ),
      ),
      provenance: false,
      traces,
      metadata,
      codeCatalogue: sources().codeComponents,
      render,
      observed: observedSnapshot() ?? source.observed,
      serverLogic: mutableRenderInput(async ({ name, operation, input }) => {
        try {
          const raw = await executeServerLogic({ name, operation, input });
          if (raw === null && simulatorSettings().mode === 'live') return null;
          // An unknown name and a deactivated server logic (recorded, two runs).
          if (raw === null)
            throw error(`The export has no active server logic named "${name}".`, 404, 'SERVER_LOGIC_NOT_FOUND');
          let data;
          try {
            data = JSON.parse(raw);
          } catch {
            data = raw;
          }
          return { success: true, status_code: 200, data, raw_result: raw };
        } catch (cause) {
          recordDiagnostic({ code: cause.code ?? 'SERVER_LOGIC_FAILED', name, message: cause.message });
          return { success: false, status_code: cause.status ?? 500, data: null, raw_result: '' };
        }
      }),
      observationOrigin: live.origin,
      sourceDependencies: sources().sourceDependencies,
      fetchXml: async (xml, _user, _request, fetchOptions) => {
        requireRenderSource();
        return (
          emptyUnmappedFetch(xml, source) ??
          readProvider.fetchXml(xml, currentIdentity(), {
            ...fetchOptions,
            diagnostic: (entry) => recordDiagnostic({ ...entry, path: _request?.path }),
          })
        );
      },
      // A live site writes its own table permissions into the query, so nothing here knows it before it runs.
      previewFetchXml: async (xml, _user, _request, fetchOptions) => {
        if (simulatorSettings().mode === 'live') return null;
        const empty = emptyUnmappedFetch(xml, source);
        if (empty) return { xml, permissionGranted: empty.permission_granted };
        // It reads no rows, so it takes no turn among the reads of the store: only the query itself does.
        requireRenderSource();
        return store.previewPermissionFetchXml(xml, currentIdentity(), fetchOptions);
      },
      // knowledge.articles keeps the articles that share a content access level with the visitor when the site filters.
      knowledgeArticleAccess: () =>
        knowledgeArticleAccess({
          portal: source,
          store,
          identity: currentIdentity(),
          config: config(),
          readProvider,
          diagnostic: (entry) => recordPageFinding(entry, trace.getStore()?.path),
        }),
      entityMembers,
      entity: mutableRenderInput((entity, id, _user, readOptions) =>
        observedLiquidEntityRead(async () => {
          const row = await readProvider.get(entity, id, currentIdentity(), readOptions);
          if (row) readProvider.assertRecordCheck(entity, id, currentIdentity());
          return row;
        }, observedSnapshot() ?? source.observed),
      ),
      // The choices or records a dynamic group of the Liquid metafilters filter lists, as the list's own panel does.
      listFilterOptions: mutableRenderInput((group, entity, context) =>
        filterChoices(
          group,
          context,
          {
            portal,
            store,
            readProvider,
            metadata: modelMetadata(),
            globalChoices: localPortalGlobalChoices(),
            diagnostic: (entry) => recordPageFinding(entry, context?.request?.path),
          },
          { entity },
        ),
      ),
      renderComponent: mutableRenderInput(async (kind, args, context) => {
        // Render provenance of the component's markup (lib/component-provenance.mjs): what the renderer reports it
        // rendered (components) and the elements it bound by offset (bindings).
        const components = [],
          bindings = [];
        const provenance = (result) =>
          componentRenderResult(result, {
            components,
            explicit: bindings,
            index: renderer.sourceIndex(context?.__language?.id),
            tag: kind,
            args,
          });
        // Dataset code components read through the portal Web API as this visitor, as handleWebApi below sees it.
        const webApi = {
          store,
          portal: {
            ...portal,
            webApiViews: solutionMetadata.views,
            webApiEntities: solutionMetadata.entities,
            webApiIdentity: currentIdentity(),
          },
        };
        if (kind === 'codecomponent') {
          const html = renderCodeComponent({
            name: args?.name ?? args?.id,
            args,
            liquidTag: true,
            platformLibraries: pcfPlatform.libraries,
            portal,
            catalog: codeComponents,
            metadata: modelMetadata(),
            columnFacts: portalColumnFacts(),
            language: context?.__language ?? portal.language,
            mappings: codeComponentMappings(store.state.mappings),
            webApi,
            // Local-only explicit dataset binding of the Liquid tag (packet 04; default "none", as Power Pages).
            liquidDatasetBinding: settingOptionsRest.pcf?.liquidDatasetBinding,
            diagnostic: (entry) => recordPageFinding(entry, context?.request?.path),
            onRendered: (binding) => bindings.push(binding),
          });
          return provenance(html);
        }
        const renderedComponent = await renderComponent(
          kind,
          typeof args === 'string' ? args : (args?.name ?? args?.id ?? args?.key ?? ''),
          context,
          {
            portal,
            store,
            readProvider,
            // The searchindex tag reads storage-backed note bodies as that visitor (lib/portal-search.mjs).
            attachmentReader: (identity) => portalAttachmentReader(identity, organizationHost.attachmentBody),
            canRunFormWorkflow,
            args: typeof args === 'string' ? { name: args } : (args ?? {}),
            serviceFixtures: organizationHost.providers.serviceFixtures,
            metadata: modelMetadata(),
            globalChoices: localPortalGlobalChoices(),
            codeComponent: (spec) =>
              renderCodeComponent({
                ...spec,
                portal,
                catalog: codeComponents,
                platformLibraries: pcfPlatform.libraries,
                metadata: modelMetadata(),
                columnFacts: portalColumnFacts(),
                language: context?.__language ?? portal.language,
                mappings: codeComponentMappings(store.state.mappings),
                diagnostic: (entry) => recordPageFinding(entry, context?.request?.path),
              }),
            // Field hosts write the platform libraries before their first bundle, once per page render: the same page
            // state the Liquid codecomponent tag uses (lib/code-components.mjs pcfPlatformScripts).
            pcfPlatformScripts: (pageState) => pcfPlatformScripts(pcfPlatform.libraries, pageState),
            pcfPageState: context?.state,
            config: config(),
            observed: observedSnapshot(),
            managedControls: config().managedControls ?? config().shellProfile?.managedControls,
            sourceDependencies,
            richTextCompatibility: richTextCompatibility(),
            schemas: {
              ...solutionMetadata.componentSchemas,
              ...config().componentSchemas,
            },
            renderLiquid: (source, ctx) => renderer.renderString(source, ctx),
            webFormSessions,
            webFormOwner: () => webFormSessionOwner(currentIdentity(), trace.getStore()?.visitor),
            onNativePostbackDescriptor:
              nativeFormTransport(readObserved()) === 'postback'
                ? (item) => trace.getStore()?.nativePostbacks?.push(item)
                : undefined,
            nativePostbackState: trace.getStore()?.nativePostbackState,
            issueCaptcha: issueFormCaptcha,
            onProgressRendered: (binding) => bindings.push(binding),
            onComponentRendered: (component) => components.push(component),
            // Component diagnostics name the page that rendered the component.
            diagnostic: (entry) => recordPageFinding(entry, entry.path ?? context?.request?.path),
          },
        );
        return provenance(renderedComponent);
      }),
      user: currentIdentity(),
      shellProfile: config().shellProfile,
    });
  // The current renderer, with the source index of the default request language built now rather than on the first
  // page request (an export's index takes seconds; lib/liquid.mjs warmSourceIndex). Sign-in shells stay lazy.
  // During start-up a later step (a start-up preset's state save) can replace the renderer, so the indexes are built
  // once, for the renderer the runtime starts listening with (startup phase 'listener').
  let deferSourceIndexWarm = true;
  const warmRenderer = (built) => {
    if (deferSourceIndexWarm) return built;
    const started = performance.now();
    built.warmSourceIndex();
    recordIndexWarm(started);
    return built;
  };
  const recordIndexWarm = (started) => {
    bootstrapTimings.sourceIndexMs = Math.round(performance.now() - started);
    bootstrapTimings.sourceIndexWarmups = (bootstrapTimings.sourceIndexWarmups ?? 0) + 1;
    bootstrapTimings.sourceIndexFiles = sourceIndexCache.opened;
  };
  // The same for a reload, in short steps: pages of the renderer in force are answered meanwhile.
  const warmRendererInSteps = async (built) => {
    const started = performance.now();
    await built.warmSourceIndexInSteps();
    recordIndexWarm(started);
    return built;
  };
  renderer = warmRenderer(buildRenderer());
  let localOrigin;
  // The origin of the site for the request that is answered: a public name (publicOrigins), else the loopback address.
  const siteOrigin = () => trace.getStore()?.publicOrigin ?? localOrigin;
  // Source maps name files of this computer and hold their text, so a page under a public name has none.
  const showsSourceMaps = () => sourceMaps && !trace.getStore()?.publicOrigin;
  const publicOrigins = settingOptionsRest.publicOrigins
    ? originList(settingOptionsRest.publicOrigins, 'publicOrigins')
    : [];
  const publicOriginOf = listedOriginFinder(publicOrigins);
  let adminOrigin;
  let appsOrigin;
  const recordCapabilitiesSummary = createRecordCapabilitiesSummary(store);
  const presetRevision = () => `${runtimeIdentity.id}:${revision}:${store.dataRevision()}`;
  const presetReceipt = () => ({
    presetRevision: presetRevision(),
    lastAppliedPreset: lastAppliedPreset && { ...lastAppliedPreset },
  });
  const presetStatus = () => ({
    ...presetReceipt(),
    hasStateFile: Boolean(stateFile),
    manualPresetApplication: true,
    linkedPresetConfiguration: true,
  });
  const runtimePresets = (configurations) =>
    listRuntimePresets({
      state: store.state,
      library: generatedPresets,
      configurations,
    });
  const runtimeState = ({ reuseCapabilities = false } = {}) => ({
    runtime: runtimeOption,
    instance: runtimeIdentity.instance(),
    // capabilities: the registry's legacy summary; capabilityReport: its records, missing prerequisites and gaps.
    ...organizationHost.capabilityStatus({ reuse: reuseCapabilities }),
    inventory: inventorySummary(solutionInventory),
    providers: providerDescriptors(organizationHost.providers),
    services: organizationHost.providers.serviceFixtures?.describe() ?? [],
    links: {
      administration: '/_sim/',
      setup: '/_setup/',
      modelDriven: modelDrivenSettingsValue.enabled === false ? null : `${appsOrigin}/main.aspx`,
      canvas:
        organizationHost.canvas.enabled && organizationHost.canvasApps().length ? `${appsOrigin}/_apps/canvas/` : null,
      codeApps: `${appsOrigin}/_apps/code/`,
      powerPages: '/',
      dataverseApi: dataverse?.origin ?? null,
      // The token authority that mirage/docs/dataverse-api.md tells clients to read (mirage status prints it).
      dataverseAuthority: dataverse?.authority ?? null,
      // The names besides loopback under which a gateway may reach the Dataverse API and its authority.
      ...(dataverse?.publicOrigins.length && { dataversePublicOrigins: dataverse.publicOrigins }),
      // The names besides loopback under which a gateway may reach the pages of this site.
      ...(publicOrigins.length && { publicOrigins }),
      ...(store.webhookOrigins && { webhookOrigins: store.webhookOrigins }),
    },
    simulation: organizationHost.simulationReport(storageAdapter?.report(store.state) ?? simulationReport()),
    recordCapabilities: recordCapabilitiesSummary({ reuse: reuseCapabilities }),
  });
  const exactJsonItem = (item) => (isExactNumeric(item) ? JSON.rawJSON(stringifyExactJson(item)) : item);
  // What an administration write that changes the runtime state answers unless it asks for the state.
  const stateReceipt = (details) => {
    const { mode, pageMode } = simulatorSettings();
    const { permissionMode } = store.state.settings;
    return { ok: true, revision, mode, pageMode, permissionMode, sourceFingerprint: fingerprint, ...details };
  };
  // The answer of a write is `receipt`; ?full=1 answers the whole state and ?summary=1 its configuration and counts. The
  // whole state is streamed: stored tables are read page by page instead of becoming one response string.
  const stateResponse = (req, res, receipt) => {
    const { searchParams } = new URL(req.url, 'http://localhost');
    if (queryFlag(searchParams, 'summary')) return json(res, 200, exposedState({ summary: true }));
    if (receipt && !queryFlag(searchParams, 'full')) return json(res, 200, receipt);
    // The forks were taken under the caller's lock; streaming them need not hold it.
    const full = exposedState({ pagedTables: true });
    // The counts are read from the store, not from the forks: under the lock, not when the stream reaches them.
    full.status.permissionModel = { ...full.status.permissionModel };
    json(res, 200, {}, {}, { chunks: jsonChunks(full, { project: exactJsonItem }) }).catch((error_) =>
      res.destroy(error_),
    );
  };
  // pagedTables keeps stored tables as private forks for a streamed response; callers of the public API still get
  // detached ordinary arrays.
  const exposedState = ({ summary = false, pagedTables = false } = {}) => {
    let state;
    if (summary) {
      state = store.snapshot({ sections: ['settings', 'simulator', 'permissions', 'plugins'] });
      state.tableCounts = store.tableCounts();
    } else state = store.snapshot(undefined, pagedTables ? { forkTables: true } : undefined);
    return describeState(state, { summary });
  };
  // HTTP serializes reports. In-process callers also need their own copies of the cached metadata
  // outside the store snapshot. Leave the row data and the lazy visibleCounts getter alone.
  const publicState = (options) => {
    const report = exposedState(options);
    const { config, status } = report;
    for (const key of ['runtime', 'providers', 'docs', 'diagnostics', 'requests'])
      report[key] = copyReportData(report[key]);
    config.observed = copyReportData(config.observed);
    if (config.operations) config.operations = copyReportData(config.operations);
    if (sharedOrganization) config.permissions = copyReportData(config.permissions);
    for (const key of ['bootstrap', 'solutionRoots', 'localOverrides', 'profileSelection'])
      status[key] = copyReportData(status[key]);
    const model = status.permissionModel;
    model.tree = copyReportData(model.tree);
    model.diagnostics = copyReportData(model.diagnostics);
    return report;
  };
  const listedMappings = (state) =>
    Object.entries(state.mappings ?? {}).map(([logicalName, m]) => ({ id: logicalName, logicalName, ...m }));
  const listedPermissions = (state) =>
    sharedOrganization ? appliedPermissionModel.permissions : (state.permissions ?? []);
  // These collections are serialized synchronously. Avoid a full state report and saved preset bodies.
  const configurationItems = (kind) => {
    const state = store.state;
    switch (kind) {
      case 'mappings':
        return listedMappings(state);
      case 'permissions':
        return listedPermissions(state);
      case 'endpoints':
        return state.simulator?.endpoints ?? [];
      case 'presets':
        return runtimePresets(experimentPresets(state, sourcePortal, packConfigurations.presets));
      case 'plugins':
        return state.plugins ?? [];
      default:
        throw adminEndpointNotFound();
    }
  };
  // The lists whose size follows the project; the summary answers their counts and routes (listedCounts).
  const listedConfiguration = (state) => ({
    mappings: listedMappings(state),
    operations: operations(),
    portalSnippets: portalOverrideEntries(sourcePortal, state.simulator?.portalOverrides, 'snippets'),
  });
  const listedCounts = (state) => ({
    mappings: { count: Object.keys(store.state.mappings ?? {}).length, route: '/_sim/api/mappings' },
    operations: { count: operations().length, route: '/_sim/api/operations' },
    portalSnippets: {
      count: portalOverrideEntries(sourcePortal, state.simulator?.portalOverrides, 'snippets').length,
      route: '/_sim/api/portal-snippets',
    },
  });
  const visibleCounter = createVisibleCounter(store);
  const describeState = (state, { summary }) => {
    const cfg = config(state.simulator);
    // Read the authoritative stored membership intersection, including an empty one after the last removal.
    const identityModel = summary ? cloneStateData(personaModel(portal, store.state)) : personaModel(portal, state);
    const permissionModel = appliedPermissionModel;
    // Only the state report needs to list the parent account's web roles that do not apply to this visitor.
    const effectiveIdentity = throughPath(trace.getStore()?.path, visitorIdentity(store.state));
    // The counts belong to the principal of the request's session (the signed-in visitor), else the configured persona; a /_sim
    // request carries no visitor identity of its own (requestAuth), so the session's is resolved here.
    const session = trace.getStore()?.auth?.session;
    const countIdentity =
      session && simulatorSettings().mode !== 'live'
        ? trace.run({ ...trace.getStore(), auth: { session, identity: sessionIdentity(session) } }, currentIdentity)
        : effectiveIdentity;
    // Through the visitor's enhanced-authorization mapping, previewed when no portal request has made it yet (/_sim never
    // provisions it: portal-authorization.mjs filterRules).
    const countedTables = Object.keys(summary ? state.tableCounts : (state.tables ?? {}));
    const countSources = [portal, portal.records, permissionModel, revision];
    let visibleCounts;
    const configurations = experimentPresets(state, sourcePortal, packConfigurations.presets);
    const availablePresets = runtimePresets(configurations);
    const readableBy = visitorAccess(portal, effectiveIdentity, { now: store.clock.now() });
    const bridge = live.status();
    const runtime = runtimeState();
    return {
      csrf: adminToken,
      ...runtime,
      dataverse: dataverseSummary(),
      docs: DOCS,
      config: {
        ...cfg,
        pluginOutbound: organizationHost.pluginOutbound(),
        confinePortalPages: cfg.confinePortalPages === true,
        contentPolicySource: cfg.contentPolicySource ?? 'runtime state',
        permissionMode: state.settings.permissionMode,
        ...(summary ? { operations: undefined } : listedConfiguration(state)),
        plugins: state.plugins ?? [],
        ruleSwitches: activeRuleSwitches(store, state.plugins ?? []),
        permissions: listedPermissions(state),
        presets: availablePresets,
        endpoints: cfg.endpoints ?? [],
        portalSettings: portalOverrideEntries(sourcePortal, cfg.portalOverrides, 'settings'),
        portalRoles: portalOverrideEntries(sourcePortal, cfg.portalOverrides, 'roles'),
        platformSettings: platformSettingEntries(state),
        experimentPresets: configurations,
      },
      ...(summary ? { listed: listedCounts(state) } : { data: state.tables }),
      status: {
        // Keep public state fields independent. Summary reports the capabilities in full only at the top.
        ...copyReportData(summary ? { ...runtime, capabilityReport: undefined } : runtime),
        ...(summary && adminDiscovery()),
        richTextConfigurations: richTextConfigurationStatus(
          portal,
          cfg.shellProfile?.richTextConfigurations,
          live.origin,
        ),
        tableCounts: summary
          ? state.tableCounts
          : Object.fromEntries(Object.entries(state.tables ?? {}).map(([name, rows]) => [name, rows.length])),
        effectiveIdentity,
        permissionModel: {
          applied: true,
          // Counting checks the permissions of every row, so the rows are counted when the counts are first read: a
          // caller that reads only other parts of the state (the start report) counts none.
          get visibleCounts() {
            visibleCounts ??= visibleCounter(countedTables, { ...countIdentity, mappingPreview: true }, countSources);
            return visibleCounts;
          },
          source: permissionModel.source,
          tree: permissionModel.tree,
          webRoles: identityModel.webRoles,
          memberships: identityModel.memberships,
          personas: identityModel.personas,
          diagnostics: [
            ...permissionModel.diagnostics.filter((d) => !d.code.startsWith('PERSONA_')),
            ...identityModel.diagnostics,
          ],
        },
        sourceDir: portal.sourceDir,
        solutionRoots,
        sourceFingerprint: fingerprint,
        project: projectStatus(),
        bootstrap: bootstrapStatus(),
        confinement: confinementStatus(cfg),
        platformStyles: platformStylesStatus(cfg.shellProfile),
        localOverrides,
        startupPreset: startupPresetStatus(),
        ...presetStatus(),
        activeConfigurationPreset: cloneStateData(cfg.activeExperiment ?? null),
        profileSelection: profileStatus(),
        corrections: activeCorrections().report,
        ...implementationEvidence(implementationFingerprint, implementationFingerprint),
        format: portal.format,
        site: portal.website.name ?? portal.website.adx_name,
        pages: portal.pages.map((p) => ({
          id: p.id,
          name: p.name,
          url: p.url,
          path: p.url,
          access: readableBy.target(p),
        })),
        pageCount: portal.pages.length,
        webRoles: portal.records
          .filter((record) => record.kind === 'webrole')
          .map((record) => ({ id: record.id, name: record.name }))
          .sort((a, b) => a.name.localeCompare(b.name)),
        // Body-free registry listing: lazy pack presets are not generated here.
        availablePresets,
        assetCount: portal.webFiles.length,
        templateCount: new Set(Object.values(portal.templates)).size,
        revision,
        live: bridge,
        liveWrites: bridge.liveWrites,
        localOrigin,
        parity: {
          verified: false,
          message: 'Exact parity requires a passing comparison for this route, identity, data and viewport.',
        },
      },
      diagnostics: [
        ...portal.diagnostics,
        ...observedFindings(portal, portal.observed, activeProfiles.profile),
        ...packConfigurations.diagnostics,
        ...configurationPresetCollisions(store.state, packConfigurations.presets),
        ...profileFindings(),
        ...activeCorrections().findings,
        ...(cfg.importDiagnostics ?? []),
        ...permissionModel.diagnostics,
        ...permissionLinkFindings(),
        ...unknownStateSettingFindings(store.state.settings),
        ...diagnostics.list(),
      ].map((entry) => withSeverity(entry)),
      requests: [...requests],
    };
  };
  // The observed settings that the active profile has and this start did not read. They stay as they are until a restart.
  function pendingObserved() {
    const settings = observedChanges(observed, observedOf(activeProfiles.profile), portal);
    const restart = { settings, started: observedProfile, active: activeProfiles.profile };
    return { settings, findings: observedRestartFindings({ ...restart, saved: Boolean(stateFile) }) };
  }
  function profileStatus() {
    const values = observedProfilesReport(observedSettings, observed, observedProfile);
    const { settings, findings } = pendingObserved();
    const reason = findings.length ? { restartReason: findings[0].message } : {};
    return {
      ...deploymentProfilesSummary(profileConfig, activeProfiles),
      ...(values ? { observed: { ...values, restartRequired: settings, ...reason } } : {}),
    };
  }
  function profileFindings() {
    return [...(activeProfiles.diagnostics ?? []), ...pendingObserved().findings];
  }
  const change = (fn) => {
    const hasTurn = requestWaits('an earlier change of the runtime');
    const next = (portalGroup?.mutation ?? mutation).then(async () => {
      hasTurn();
      const result = await fn();
      if (hasPendingManagementSource()) {
        try {
          if (portalGroup) {
            for (const refresh of portalGroup.refreshers) await refresh();
          } else await refreshManagementSource();
        } catch (cause) {
          recordDiagnostic({ code: 'MODEL_DRIVEN_SOURCE_REFRESH', message: cause.message });
        }
      }
      return result;
    });
    mutation = next.catch(() => {});
    if (portalGroup) portalGroup.mutation = mutation;
    return next;
  };
  // An administration change with a JSON body; a DELETE has none (null).
  const changeBody = (req, work) =>
    changeWithBody(change, () => (req.method === 'DELETE' ? null : jsonObjectBody(req)), work);
  const notifyConfigurationReload = () => {
    revision++;
    publishLog('reload', { revision, message: `Runtime configuration reloaded (revision ${revision}).` });
    events.send(`event: reload\ndata: ${revision}\n\n`);
  };
  // `rebase` (a configuration change) applies the change again to the live state at commit time: the configured state
  // is taken, compiled and replaced in one store transaction, which asynchronous jobs queue with, so a job that commits
  // while the change prepares keeps its rows and neither side conflicts. Without it the replacement expects the
  // snapshot's revision and refuses (409) a state that changed meanwhile. `complete()` adds to the replaced state in the
  // same commit. `owned`: nothing else refers to any part of `state`, so it is taken without a copy.
  const persistStateCore = async (
    state,
    { reload = true, rebase = null, complete = null, precondition = null, owned = false } = {},
  ) => {
    // Keep the snapshot's original revision across source/profile I/O. SDK
    // transactions can commit outside the host mutation queue during that work.
    const expectedRevision = store.snapshotRevision(state) ?? store.revision;
    const previous = {
      portal,
      sourcePortal,
      activeProfiles,
      sourceDependencies,
      fingerprint,
      solutionMetadata,
      solutionData,
      operationWorkflows,
      solutionOperations,
      codeComponents,
      clientResources,
      generatedPresets,
      solutionScan,
      solutionInventory,
    };
    const pinChanged =
      JSON.stringify(deploymentPin.read(state.simulator)) !== JSON.stringify(config().deploymentProfilePin ?? null) ||
      (activeProfiles.corrections ? activeProfiles.corrections.apply : null) !==
        (corrections ? appliedSwitch(corrections, deploymentPin.read(state.simulator)) : null);
    try {
      const recordsChanged = !isDeepStrictEqual(
        state.simulator?.modelDriven?.records,
        simulatorSettings().modelDriven?.records,
      );
      if (
        pinChanged ||
        recordsChanged ||
        (managementStorage && !isDeepStrictEqual(state.simulator?.modelDriven?.records ?? {}, appliedManagementRecords))
      ) {
        activeProfiles = await loadProfiles(deploymentPin.read(state.simulator));
        sourcePortal = await importSource(state.simulator?.modelDriven?.records);
        if (requirePortalSource) assertPortalSource(sourcePortal);
      }
      portal = applyPortalOverrides(await environmentBound(sourcePortal, state), state.simulator?.portalOverrides);
      if (pinChanged) {
        sourceDependencies = withObservedDependencies({
          ...(await discoverSourceDependencies(portal, { sources: scriptSourceCache })),
          compat: localOverrides.compat,
        });
        await loadSolutions();
        activeProfiles = withDefinedVariables(activeProfiles, solutionData.environmentVariables);
        generatedPresets = initialState(portal, bootstrapOptions()).presets;
        store.presetLibrary = generatedPresets;
        fingerprint = await calculateFingerprint();
      }
      if (rebase)
        await store.transact(
          async () => {
            const latest = store.snapshot(undefined, { forkTables: true });
            rebase(latest);
            portal = applyPortalOverrides(
              await environmentBound(sourcePortal, latest),
              latest.simulator?.portalOverrides,
            );
            await replaceCompiledState(latest, { expectedRevision: store.revision, nested: true });
          },
          { cloneResult: false, lazyReadSnapshot: true },
        );
      else if (complete || precondition)
        // `precondition` judges the state that is replaced, instead of its revision; nothing commits between the two.
        // Both operations join this isolated transaction. Neither the replacement nor what completes it (Dataverse
        // ownership stamps, seeded organization rows) may reach readers, project DATA or the state file on their own.
        await store.transact(
          async () => {
            precondition?.();
            await replaceCompiledState(state, {
              expectedRevision: precondition ? store.revision : expectedRevision,
              owned,
            });
            await complete?.();
          },
          { isolated: true, cloneResult: false, checkpoint: owned },
        );
      else await replaceCompiledState(state, { expectedRevision, owned });
    } catch (cause) {
      ({
        portal,
        sourcePortal,
        activeProfiles,
        sourceDependencies,
        fingerprint,
        solutionMetadata,
        solutionData,
        operationWorkflows,
        solutionOperations,
        codeComponents,
        clientResources,
        generatedPresets,
        solutionScan,
        solutionInventory,
      } = previous);
      store.presetLibrary = generatedPresets;
      throw cause;
    }
    live.configure(config().live ?? {});
    if (cache) cache.origin = live.origin;
    if (reload) {
      renderer = warmRenderer(buildRenderer());
      notifyConfigurationReload();
    }
    appliedManagementRecords = structuredClone(store.state.simulator?.modelDriven?.records ?? {});
  };
  const persistState = (state, options) => publishPortalSource(() => persistStateCore(state, options));
  // Every whole-state write that changes the operations map (configuration, import, reset, presets, scenarios) applies it
  // like PATCH /_sim/api/operations/<key>: CLR runtimes are prepared first and the trigger hosts re-synchronize after.
  const saveState = (state, options) =>
    isDeepStrictEqual(state.simulator?.operations ?? {}, store.state.simulator?.operations ?? {})
      ? persistState(state, options)
      : organizationHost.applyOperationOverrides(effectiveOperations(state.simulator?.operations), () =>
          persistState(state, options),
        );
  // One changed item: `edit(state)` is checked on a snapshot and applied again to the live state when it commits.
  const saveEdit = (edit, options) => {
    const state = store.snapshot(undefined, { forkTables: true });
    state.simulator ??= config();
    edit(state);
    return saveState(state, { ...options, rebase: edit });
  };
  // Source import happens after the record transaction commits. The short
  // publication transaction checks its overlay snapshot again, so background
  // SDK writes during source I/O cannot be overwritten by rematerialization.
  const hasPendingManagementSource = () =>
    managementStorage &&
    !isDeepStrictEqual(store.state.simulator?.modelDriven?.records ?? {}, appliedManagementRecords);
  const refreshManagementSourceCore = async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const records = structuredClone(store.state.simulator?.modelDriven?.records ?? {});
      if (isDeepStrictEqual(records, appliedManagementRecords)) return;
      const imported = await importSource(records);
      const nextPortal = applyPortalOverrides(await environmentBound(imported, store.state), config().portalOverrides);
      const dependencies = withObservedDependencies({
        ...(await discoverSourceDependencies(nextPortal, { sources: scriptSourceCache })),
        compat: localOverrides.compat,
      });
      const previous = { portal, sourcePortal, sourceDependencies };
      let published = false;
      try {
        await store.transact(
          async () => {
            if (!isDeepStrictEqual(records, store.state.simulator?.modelDriven?.records ?? {})) return;
            sourcePortal = imported;
            portal = nextPortal;
            sourceDependencies = dependencies;
            await replaceCompiledState(store.snapshot(undefined, { forkTables: true }));
            published = true;
          },
          { isolated: true },
        );
      } catch (cause) {
        ({ portal, sourcePortal, sourceDependencies } = previous);
        throw cause;
      }
      if (!published) continue;
      appliedManagementRecords = records;
      renderer = warmRenderer(buildRenderer());
      revision++;
      publishLog('reload', { revision, message: `Model-driven source records recompiled (revision ${revision}).` });
      events.send(`event: reload\ndata: ${revision}\n\n`);
      return;
    }
    throw error(
      'Source records changed repeatedly while compiling the local portal. Refresh will retry on the next request.',
      409,
      'SourceRefreshConflict',
    );
  };
  const refreshManagementSource = () => publishPortalSource(refreshManagementSourceCore);
  portalGroup?.refreshers.push(portalGroup.bind(refreshManagementSource));
  sharedOrganization?.solutionReaders.push(sharedOrganization.bind(() => reload({ settle: false })));
  const applyPresetSections = (state, preset, name) => {
    if (preset.personaCatalog !== undefined)
      state.personaCatalog = validatePersonaCatalog(preset.personaCatalog, 'Preset ' + name);
    if (preset.identity) state.simulator.identity = structuredClone(preset.identity);
    if (preset.endpoints) {
      validateEndpointList(preset.endpoints);
      state.simulator.endpoints = structuredClone(preset.endpoints);
    }
    if (preset.contactRoles) configureContactRoles(portal, state, structuredClone(preset.contactRoles));
    if (preset.personaRoles) {
      configureContactRoles(portal, state, membershipsForRoles(portal, preset.personaRoles));
      state.simulator.identity = {
        ...state.simulator.identity,
        roleSource: 'memberships',
      };
    }
    if (preset.permissionSource) state.simulator.permissionSource = preset.permissionSource;
  };
  // The configuration preset a data preset names, applied to the simulator settings of the replacement state.
  const applyConfigurationPreset = (state, id) => {
    const configuration = experimentPresets(state, sourcePortal, packConfigurations.presets).find(
      (entry) => entry.id === id,
    );
    if (!configuration) throw error('Configuration preset not found: ' + id, 404);
    state.simulator = applyExperiment({ simulator: state.simulator }, configuration).simulator;
  };
  /**
   * Lays a preset and the datasets of the startup profile over `state`, which becomes the composed state. `previous` holds
   * the organization's sections the preset does not own. Answers what the status reports about it.
   */
  const composePreset = async (state, previous, preset, name, { applyConfiguration, via, adjust }) => {
    state.simulator ??= config();
    const organizationSections = {
      mappings: previous.mappings,
      tables: previous.tables,
      dataverse: previous.dataverse,
    };
    assertPermissionList(preset.permissions, `the preset ${name}`);
    refuseContradictingRoles(preset.permissions, `the preset ${name}`);
    identifyPresetRows(name, preset, previous.mappings);
    // Read now: below, the rows of the preset become those of the state, and a dataset changes them.
    const collisions = datasets.some(({ file }) => file)
      ? (await import('./lib/dataset-collisions.mjs')).datasetCollisions(name, preset.tables, datasets)
      : [];
    for (const key of PRESET_SECTIONS)
      // resolvePreset returned a detached graph owned by this operation.
      if (preset[key] !== undefined) state[key] = preset[key];
    // Stamp only the pack's own rows, before merging the organization's retained rows into the same tables.
    const seededTables = Object.keys(preset.tables ?? {}).filter(
      (table) => via !== 'startup' || !storageAdapter?.dataOwned(table),
    );
    const retained = storageAdapter?.retainPresetSchema(previous, preset.tables);
    stampSeededVersions(state, seededTables, { retained });
    preserveOrganizationPresetSections(organizationSections, preset, state);
    // At startup the tables a pack DATA file owns keep the file's rows: the file is authoritative, and its first write
    // must not publish the preset's rows over it. An explicit /_sim/ apply replaces them and writes them to the file.
    if (via === 'startup' && storageAdapter)
      preserveDataOwnedTables(organizationSections, state, storageAdapter.dataOwned);
    await packState.beforePreset(state, preset);
    resetDatasetSlices(state, preset, via === 'startup' ? storageAdapter?.dataOwned : null);
    applyPresetSections(state, preset, name);
    recordPresetRules(state, name, preset, [generatedPresets, builtinPresets]);
    recordPresetVersion(state, name, preset, [generatedPresets, builtinPresets]);
    recordPermissionRoleSource(state, name, preset);
    if (collisions.length) state.provenance = { ...state.provenance, datasetCollisions: collisions };
    else delete state.provenance?.datasetCollisions;
    await addProfileDatasets(state);
    // Scenarios adjust persona/permissions in the same state replacement as their preset.
    if (adjust) await adjust(state);
    const linked = applyConfiguration && preset.configurationPreset;
    if (linked) applyConfigurationPreset(state, linked);
    // Last, because a scenario or the linked configuration preset can choose the grant source.
    if (preset.permissions)
      replaceWebsiteCopies(state, preset, {
        source: permissionSourceOf(state),
        portal,
        shared: Boolean(portalGroup),
      });
    return { id: name, via, ...(linked ? { configurationPreset: linked } : {}) };
  };
  // Siblings apply against the same store, but role and grant lookups must use their own website.
  const heldDatasets = (state) =>
    new Set(datasets.filter((dataset) => datasetApplied(state, dataset, portal)).map(({ id }) => id));
  let addedDatasets = [];
  // Datasets of the startup profile that a state does not hold yet. In a shared organization every site adds its own, with
  // its own website and packs; a preset or a reset replaces the rows of all of them.
  const addOwnDatasets = async (state, uncovered, refreshing = []) => {
    if (!datasets.length && !refreshing.length) return;
    // A data preset may have replaced slices of the state before.
    const present = heldDatasets(state);
    addedDatasets = datasets.map(({ id }) => id).filter((id) => !present.has(id));
    await packState.applyOn(state, refreshing, uncovered);
  };
  portalGroup?.datasetLayers.push(portalGroup.bind(addOwnDatasets));
  const addProfileDatasets = async (state) => {
    try {
      for (const add of portalGroup?.datasetLayers ?? [addOwnDatasets]) await add(state);
    } catch (error_) {
      if (Object.values(DATASET_ERRORS).includes(error_.code)) error_.status ??= 422;
      throw error_;
    }
  };
  // The state a start without a state file makes: the sources, the startup preset and the datasets of the profile. What a
  // reset keeps is carried over first, so a preset extends it as it extends a running state.
  const startingState = async () => {
    // Generated presets are only named: a copy that reads them would make the body of every one.
    const seed = seededInitialState();
    const next = copyStateGraph({ ...seed, presets: compactBuiltinPresets(seed.presets ?? {}, generatedPresets) });
    // A data reset keeps no multistep form progress.
    delete next.portalFormSessions;
    // Saved scenarios, Dataverse registrations and users survive a reset; seedAgain() then restores the settings-level
    // security rows.
    const carried = carryOverDigest(store.state);
    carryOver(store.state, next);
    if (!preset) {
      await addProfileDatasets(next);
      return { state: next, carried, situation: null, committed: () => (lastAppliedPreset = null) };
    }
    const base = { ...emptyState(), ...applySolutions(next, { owned: true }) };
    const body = resolvePreset(base, preset, generatedPresets, store.recordContext());
    if (!body) throw presetNotFound(preset);
    const state = { ...base };
    const applied = await composePreset(state, base, body, preset, {
      applyConfiguration: presetConfiguration === 'apply',
      via: 'reset',
    });
    return {
      state,
      carried,
      situation: body.timeSituation ?? null,
      committed: () => (lastAppliedPreset = applied),
    };
  };
  // The first site of a shared organization applied its preset, so a reset on any site rebuilds from that one.
  if (portalGroup && !sharedOrganization) portalGroup.startingState = portalGroup.bind(startingState);
  const resetState = ({ keepCaptures = false } = {}) =>
    serverTime.duringReset((settleTime) => resetToStartingState(settleTime, keepCaptures));
  const resetToStartingState = async (settleTime, keepCaptures) => {
    for (let attempt = 1; ; attempt++) {
      const { state, carried, situation, committed } = await (portalGroup?.startingState ?? startingState)();
      const { shellProfile } = store.state.simulator ?? {};
      if (keepCaptures && shellProfile)
        state.simulator = { ...state.simulator, shellProfile: cloneStateData(shellProfile) };
      let changed = false;
      // A client of the Organization Web API may add a user or a role assignment while the datasets are read. The reset
      // then starts again from the state that has them. Every other write is dropped, as a reset is meant to.
      const precondition = () => {
        changed = carryOverDigest(store.state) !== carried;
        if (changed)
          throw error(
            'Users, role assignments or registrations kept changing while the reset ran. Reset again when they are idle.',
            409,
            'StateConflict',
          );
      };
      const complete = async () => {
        await organization?.seedAgain();
        await settleTime({ preset: situation });
      };
      try {
        await commitPackData(state, { owned: true, precondition, complete });
        return committed();
      } catch (error_) {
        if (!changed || attempt === 3) throw error_;
      }
    }
  };
  const applySelectedPreset = (name, adjust, options) =>
    serverTime.replacing(({ apply }) => applyPresetNow(apply, name, adjust, options));
  const applyPresetNow = async (
    applySituation,
    name,
    adjust,
    { applyConfiguration = false, returnState = true, via = 'manual', body } = {},
  ) => {
    // `body` is a dataset that replaces data as a preset does (simulator.applyDataset); no library has it.
    const library = body ? { [name]: body } : generatedPresets;
    const preset = resolvePreset(store.state, name, library, store.recordContext());
    // Before the start completes there is no /_sim/ to list the presets.
    if (!preset && via === 'startup')
      throw error(
        `Preset '${name}' not found. ${presetChoices(name, { state: store.state, library: generatedPresets })}`,
        404,
      );
    if (!preset) throw presetNotFound(name);
    if (preset.timeSituation) serverTime.situation(preset.timeSituation);
    // Preserve all unspecified state, without copying business sections that
    // this preset replaces. Organization-owned rows are retained explicitly.
    // Paged tables fork their immutable pages instead of materializing rows.
    const kept = Object.keys(store.state).filter((key) => preset[key] === undefined || !PRESET_SECTIONS.has(key));
    const state = store.snapshot({ sections: kept }, { forkTables: true });
    const applied = await composePreset(state, store.state, preset, name, { applyConfiguration, via, adjust });
    // A preset's table mappings are declared schema, accepted at every simulation level (lib/simulation-persistence.mjs).
    // On a running organization the preset's rows get the creator and owner a create records, in the same preset
    // application (at startup, the organization's security seeding does this once it exists).
    // The situation the preset names belongs to it: a preset whose situation is refused is not applied either.
    const situation = via === 'startup' ? null : preset.timeSituation;
    const complete = async () => {
      await organization?.stampSeededRows();
      if (situation) await applySituation(situation);
    };
    const commit = () => saveState(state, { complete: organization || situation ? complete : undefined });
    await (storageAdapter ? storageAdapter.presetApplication(commit) : commit());
    lastAppliedPreset = applied;
    // At startup the settings choose first (serverTime.start).
    if (via === 'startup') store.presetSituation = preset.timeSituation ?? null;
    return returnState ? publicState() : undefined;
  };
  const applyPresetRequest = async (req, res, url, { id, body }) => {
    const { applyConfiguration, presetRevision: expected } = body;
    if (applyConfiguration !== undefined && typeof applyConfiguration !== 'boolean')
      throw error('applyConfiguration must be true or false.', 400, 'INVALID_REQUEST', 'applyConfiguration');
    const receipt = queryFlag(url.searchParams, 'receipt');
    const summary = queryFlag(url.searchParams, 'summary');
    // The host change queue serializes these checks with source and configuration changes.
    // saveState checks the snapshot revision again at commit, including intervening SDK writes.
    if (expected !== undefined && expected !== presetRevision())
      throw error('The local runtime or its data changed. Refresh and review the preset again.', 409, 'PresetChanged');
    await applySelectedPreset(id, undefined, { applyConfiguration, returnState: false });
    if (receipt && summary) return json(res, 200, presetReceipt());
    return stateResponse(req, res, stateReceipt(presetReceipt()));
  };
  const validateContactRoles = (roles) => {
    if (
      !Array.isArray(roles) ||
      roles.some(
        (assignment) =>
          !assignment || typeof assignment.contactId !== 'string' || typeof assignment.roleId !== 'string',
      )
    )
      throw error('contactRoles must contain contactId and roleId assignments.');
  };
  const validateConfig = (cfg) => {
    profileSelection(profileConfig, deploymentPin.read(cfg));
    validatePlatformOverrides(cfg.platformOverrides);
    validateExperimentPresets(cfg.experimentPresets);
    validateOperationOverrides(cfg.operations);
    validatePortalOverrides(cfg.portalOverrides);
    externalFrameOrigins(cfg.externalFrameOrigins);
    for (const key of ['confinePortalPages', 'externalAssets'])
      if (cfg[key] !== undefined && typeof cfg[key] !== 'boolean') throw error(`${key} must be true or false.`);
    if (!['local', 'live'].includes(cfg.mode) || !['local', 'live'].includes(cfg.pageMode))
      throw error('mode and pageMode must be local or live.');
    if (!cfg.identity || !Array.isArray(cfg.identity.roles)) throw error('identity.roles must be an array.');
    if (cfg.identity.admin !== undefined)
      throw error(
        'identity.admin is reserved for internal simulator storage operations.',
        400,
        'IDENTITY_CAPABILITY_RESERVED',
      );
    if (cfg.identity.roles.some((role) => typeof role !== 'string'))
      throw error('identity.roles must contain role-name strings.');
    if (cfg.identity.roleSource && !['memberships', 'override'].includes(cfg.identity.roleSource))
      throw error('identity.roleSource must be memberships or override.');
    if (cfg.permissionSource && !['configured', 'exported', 'combined'].includes(cfg.permissionSource))
      throw error('permissionSource must be configured, exported or combined.');
    if (cfg.contactRoles != null) validateContactRoles(cfg.contactRoles);
    new LiveBridge(cfg.live ?? {}); // NOSONAR: constructor validates the pattern or has side effects
    validateEndpointList(cfg.endpoints);
  };
  // ---- Admin workspace helpers: personas, permission explanations, page inspection,
  // lightweight status, scenarios and environment configuration.
  const identitySummary = (identity = currentIdentity()) => ({
    id: identity.id ?? null,
    contactId: identity.contactId ?? null,
    name: identity.name ?? null,
    accountId: identity.accountId ?? null,
    roles: identity.roles ?? [],
    roleIds: identity.roleIds ?? [],
    roleSource: identity.roleSource ?? 'override',
  });
  // The persona catalogues of the loaded packs and of the state, in the order they apply.
  const declaredPersonaCatalogs = (stateCatalog) => [
    ...(projectPacks ?? [])
      .filter((pack) => pack.personaCatalog)
      .map((pack) => ({ source: 'pack:' + pack.id, catalog: pack.personaCatalog })),
    ...(stateCatalog ? [{ source: 'state', state: true, catalog: stateCatalog }] : []),
  ];
  let personaCache;
  const personaReports = () => {
    const key = revision + ':' + store.dataRevision();
    if (personaCache?.key === key && personaCache.portal === portal) return personaCache.value;
    const state = store.snapshot({
      sections: ['simulator', 'settings', 'personaCatalog'],
      tables: ['contact', 'account'],
      mappings: ['contact', 'account'],
    });
    const model = personaModel(portal, store.state);
    const accountMapping = state.mappings?.account ?? {};
    const accounts = new Map(
      (state.tables?.account ?? []).map((row) => [
        personaContactId(row[accountMapping.idColumn ?? 'accountid']),
        row[accountMapping.nameColumn ?? 'name'],
      ]),
    );
    const contactMapping = state.mappings?.contact ?? {};
    const rows = new Map(
      (state.tables?.contact ?? []).map((row) => [personaContactId(row[contactMapping.idColumn ?? 'contactid']), row]),
    );
    const contacts = model.personas.map((contact) => ({
      ...contact,
      accountName: accounts.get(personaContactId(contact.accountId)) ?? null,
      email: rows.get(personaContactId(contact.contactId))?.emailaddress1 ?? '',
    }));
    const catalogs = declaredPersonaCatalogs(state.personaCatalog);
    const { focused, full } = personaViews(
      resolvePersonaCatalog({
        contacts,
        defaultKey: startupProfile?.defaultPersona,
        catalogs,
        defaultContactId: state.simulator?.identity?.contactId ?? state.simulator?.identity?.id,
      }),
      startupProfile,
    );
    let effective;
    for (const entry of [...catalogs].reverse()) effective = mergePersonaCatalogs(effective, entry.catalog);
    const presets = listPresets({ state: store.state, library: generatedPresets }).map(({ id, name, unavailable }) => ({
      id,
      name,
      unavailable,
    }));
    const report = (catalog) => ({
      ...catalog,
      scope: createHash('sha256').update(sourceDir).digest('hex').slice(0, 20),
      roleSource: state.simulator?.identity?.roleSource ?? 'override',
      permissionMode: state.settings?.permissionMode ?? 'enforce',
      permissionSource: state.simulator?.permissionSource ?? 'configured',
      contactMapped: Boolean(state.mappings?.contact),
      personas: (catalog.enabled ? catalog.personas : model.personas).map((persona) => ({
        ...persona,
        needsAdministration: personaNeedsAdministration(persona, catalog.contexts),
      })),
      webRoles: model.webRoles,
      memberships: model.memberships,
      contacts,
      catalog: effective ?? { version: 1, groups: [], personas: [] },
      stateCatalog: state.personaCatalog ?? null,
      catalogDigest: createHash('sha256')
        .update(JSON.stringify(state.personaCatalog ?? null))
        .digest('hex'),
      presets,
      deploymentProfiles: Object.keys(profileConfig.profiles),
      contextRuntime: personaInstance
        ? {
            id: personaInstance.id ?? null,
            label: personaInstance.label,
            ownerOrigin: personaInstance.ownerOrigin,
            isolated: true,
          }
        : null,
    });
    const value = { focused: report(focused) };
    value.full = full === focused ? value.focused : report(full);
    personaCache = { key, portal, value };
    return value;
  };
  // A startup profile's personaGroups shorten the picker lists only: keys and scenarios resolve in the full report.
  const personaReport = () => personaReports().focused;
  const fullPersonaReport = () => personaReports().full;
  const personaReportFor = (params) => (showsAllPersonaGroups(params) ? fullPersonaReport() : personaReport());
  // The administration's persona view; a context persona is opened there with its contact preselected.
  const personaAdministrationUrl = () => `${adminOrigin}/_sim/#access`;
  const personasPayload = (report = personaReport()) => ({
    ...report,
    identity: identitySummary(),
    session: describeSession(trace.getStore()?.auth?.session),
    runtimes: personaRuntimes.list(),
  });
  // A browser-shaped request on the portal listener gets the context names without their values; the administration
  // and header-less clients get the full catalogue.
  const personasFor = (req, params) => {
    const payload = personasPayload(personaReportFor(params));
    return browserRequest(req) && !onAdmin(req) ? publicPersonaReport(payload) : payload;
  };
  const findPersona = (key) => {
    const report = fullPersonaReport(),
      persona = report.personas.find((entry) => entry.key === key);
    if (report.enabled && persona) return persona;
    const catalogs = declaredPersonaCatalogs(report.stateCatalog);
    const refusal = refusedPersona(key, { catalogs, contacts: report.contacts, personas: report.personas });
    throw error(refusal, 404, 'PersonaNotFound');
  };
  const personaRuntimes = createPersonaContexts({
    // A dry run writes no file, so its copies are made in memory too.
    directory: persistentLevel(simulation?.level) ? path.join(projectRoot, '.paqvilo', 'persona-runtimes') : null,
    maxInstances: personaInstance ? 0 : (personaContextsOption.maxInstances ?? 4),
    snapshot: (file) =>
      store.readOperation(async () => {
        if (store.file) {
          await (storageAdapter ?? store.storage).assertUnchanged();
          const source = path.resolve(store.file);
          await copyStateFiles(source, file, {
            storageRoots: localStorageRoots(settingOptionsRest.providers, path.dirname(source)),
          });
        } else if (file) await new StateStorage(file).prepareCheckpoint(file, store.state);
        return storageAdapter?.forCopy(untracked(store.state));
      }),
    // A persona instance inherits the parent's registered settings except its own listeners (dataverse, publicOrigins)
    // and kind (runtime).
    start: async ({ file, copied, definition }) =>
      createSimulator({
        ...(await import('./lib/config-keys.mjs')).settingOptions(
          {
            ...settingOptionsRest,
            modelDriven: modelDrivenOption,
            simulation: simulationOption,
            sourceMaps,
            contentPolicyDefaults: policyDefaults,
          },
          { exclude: ['dataverse', 'runtime', 'publicOrigins'] },
        ),
        sourceDir,
        stateFile: file,
        port: 0,
        host,
        watch,
        project,
        dataPacks,
        packs,
        solutionRoots,
        solutionOrder,
        deploymentProfiles,
        deploymentProfile,
        corrections: withCorrectionSwitch(corrections, activeProfiles.corrections?.apply),
        projectRoot,
        localOverrides,
        identityProvider: identityProviderOption,
        environmentVariables,
        // The instance has its own origin.
        ...ownOrigin?.written,
        observed: observedOption,
        render: renderOption,
        platform: platformOption,
        ...facts,
        serverLogicTimeoutMs,
        shutdownBodyIdleMs,
        // The state is read once, while the copy loads its file: both then hold the same text once, and no object in common.
        personaInstance: { ...definition, ownerOrigin: localOrigin, ownerState: () => untracked(store.state), copied },
        [SHARED_TRACES]: organizationHost.traces,
        preset: definition.preset,
        presetMode: 'always',
      }),
  });
  const resolvePersonaLaunch = (body) => {
    const fields = ['personaKey', 'scenario', 'instanceKey', 'returnUrl'];
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      Object.keys(body).some((key) => !fields.includes(key)) ||
      Boolean(body.personaKey) === Boolean(body.scenario)
    )
      throw error(`Choose exactly one personaKey or scenario${expectedKeys(fields)}.`, 400, 'PersonaLaunchInvalid');
    if (
      body.instanceKey !== undefined &&
      (typeof body.instanceKey !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(body.instanceKey))
    )
      throw error(
        'instanceKey must be 1-80 letters, digits, dots, underscores or hyphens.',
        400,
        'PersonaLaunchInvalid',
      );
    const report = fullPersonaReport();
    const scenario = body.scenario ? report.scenarios.find((entry) => entry.id === body.scenario) : null;
    if (body.scenario && !scenario) {
      const known = report.scenarios.map((entry) => entry.id);
      const choices = nameChoices(body.scenario, known, 'persona scenarios');
      throw error(`Unknown persona scenario "${body.scenario}". ${choices}`, 404, 'PersonaScenarioNotFound');
    }
    const persona = findPersona(scenario?.persona ?? body.personaKey);
    const contextId = scenario?.context ?? persona.context;
    const definition = contextId ? report.contexts.find((entry) => entry.id === contextId) : null;
    const preset = scenario?.preset ?? definition?.preset;
    if (preset && !resolvePreset(store.snapshot({ sections: ['presets', 'mappings'] }), preset, generatedPresets))
      throw error(presetNotFound(preset).message, 404, 'PersonaPresetNotFound');
    if (definition?.deploymentProfile) {
      try {
        profileSelection(profileConfig, definition.deploymentProfile);
      } catch (cause) {
        throw error(cause.message, 400, 'PersonaContextProfile');
      }
    }
    return { scenario, persona, definition, preset };
  };
  const launchPersona = async (body) => {
    const { scenario, persona, definition, preset } = resolvePersonaLaunch(body);
    const targetPath = personaStartPath(
      body.returnUrl ?? scenario?.startPath ?? persona.startPath ?? definition?.startPath ?? '/',
      body.returnUrl === undefined ? 'Persona startPath' : 'returnUrl',
    );
    if (
      personaInstance &&
      ((definition &&
        (definition.id !== personaInstance.id ||
          ['deploymentProfile', 'environmentVariables', 'portalOverrides'].some(
            (key) => JSON.stringify(definition[key]) !== JSON.stringify(personaInstance[key]),
          ))) ||
        (preset && preset !== personaInstance.preset))
    )
      throw error(
        'Open this setup from the parent runtime: ' + personaInstance.ownerOrigin,
        409,
        'PersonaContextOwnerRequired',
      );
    if ((definition || preset) && !personaInstance) {
      const opened = await personaRuntimes.open(definition ?? { label: scenario?.label ?? persona.label }, {
        scenario: scenario?.id,
        instanceKey: body.instanceKey,
        preset,
      });
      try {
        const signed = opened.runtime.signIn(persona.contactId, { browserSession: true });
        const { runtime, ...description } = opened;
        return {
          ...description,
          personaKey: persona.key,
          contactId: persona.contactId,
          path: targetPath,
          url: new URL(opened.origin + targetPath).href,
          cookieHeader: signed.cookieHeader,
          setCookie: signed.setCookie,
          identity: signed.identity,
        };
      } catch (cause) {
        if (opened.created) await personaRuntimes.stop(opened.id);
        throw cause;
      }
    }
    // A launched persona is a browser session: it is issued like a sign-in, with the site's lifetime and the contact's
    // security stamp (authSessions.cookie), never as a programmatic signIn() value.
    const session = signInSession(persona.contactId);
    const setCookie = authSessions.cookie(session);
    return {
      origin: localOrigin,
      // Encoded: a sign-in page sends it as a Location header, which holds no characters above Latin-1.
      url: new URL(localOrigin + targetPath).href,
      path: targetPath,
      personaKey: persona.key,
      contactId: persona.contactId,
      isolated: Boolean(personaInstance),
      browser: definition?.browser ?? {},
      cookieHeader: cookieRequestHeader(setCookie),
      setCookie,
      identity: describeSession(session),
    };
  };
  // A browser-shaped launch of a persona with a context opens its runtime or applies its preset: only the administration does that.
  const refuseBrowserContextLaunch = (req, personaKey) => {
    if (!browserRequest(req)) return;
    const { definition, preset } = resolvePersonaLaunch({ personaKey });
    if (definition || preset) throw error('Open the administration on its own address.', 403, 'AdminOriginRequired');
  };
  const PERMISSION_OPERATIONS = ['read', 'create', 'update', 'delete', 'append', 'appendTo'];
  /** Which rows one scoped permission gives. Below an inactive permission only the lookup must be filled. */
  const grantedRows = (rule) => {
    const name = grantName(rule);
    const lookup = filledLookup(rule);
    return lookup
      ? `records with a filled ${lookup} lookup, whoever they belong to: ${name}`
      : `related records: ${name} (${rule.scope} scope)`;
  };
  /** The parent permission that gives a permission of another scope than Parent its web roles, for the explanation. */
  const roleSource = (rule) => {
    if (!rule.inheritedRoles || rule.scope === 'parent' || !rule.parentPermissionId) return null;
    const parent = appliedPermissionModel.permissions.find((item) => item.id === rule.parentPermissionId);
    return parent && { id: parent.id, name: parent.name ?? parent.id };
  };
  const grantName = (rule) => {
    const source = roleSource(rule);
    const name = rule.name ?? rule.id;
    return source ? `${name} (web roles of its parent permission ${source.name}: ${rule.roles.join(', ')})` : name;
  };
  /** Why the current persona may or may not use a table, from the applied grant ledger. */
  const tablePermissionSummary = (entity, identity, permissionMode) => {
    const applied = (appliedPermissionModel?.permissions ?? []).filter(
      (rule) => rule.entity === entity || rule.entity === '*',
    );
    const disabled = applied
      .filter((rule) => rule.enabled === false)
      .map((rule) => ({ id: rule.id, name: rule.name ?? rule.id, reason: rule.disabledReason ?? 'Disabled' }));
    const operations = {};
    for (const operation of PERMISSION_OPERATIONS) {
      if (permissionMode === 'permissive') {
        operations[operation] = {
          allowed: true,
          scoped: false,
          grants: [],
          reason: 'Permission enforcement is permissive: every local identity may use this table.',
        };
        continue;
      }
      let rules;
      try {
        rules = store.rules(entity, operation, identity);
      } catch {
        rules = [];
      }
      const grants = rules.map((rule) => ({
        id: rule.id,
        name: rule.name ?? rule.id,
        scope: rule.scope ?? 'global',
        provenance: rule.provenance?.type ?? (rule.imported ? 'portal-export' : 'local-configuration'),
        inheritedRoles: Boolean(rule.inheritedRoles),
        ...(roleSource(rule) ? { rolesFrom: roleSource(rule) } : {}),
      }));
      // A new row needs no filled lookup below an inactive permission.
      const open = rules.filter((rule) => opensEveryRow(rule) || (operation === 'create' && filledLookup(rule)));
      const roles = (identity.roles ?? []).join(', ') || 'no web roles';
      let reason = 'No enabled table permission exists for this table.';
      if (open.length) reason = `Granted for all records by ${open.map(grantName).join(', ')}.`;
      else if (rules.length) reason = `Granted only for ${rules.map(grantedRows).join(', ')}.`;
      else if (applied.some((rule) => rule.enabled !== false))
        reason = `No enabled ${operation} grant on this table includes the current roles (${roles}).`;
      operations[operation] = {
        allowed: grants.length > 0,
        scoped: grants.length > 0 && !open.length,
        grants,
        reason,
      };
    }
    return {
      mode: permissionMode === 'permissive' ? 'permissive' : 'enforce',
      operations,
      grantCount: applied.length,
      disabled,
    };
  };
  const inspectionCache = new Map();
  const renderProofs = new Map();
  // Render provenance is established for documents a browser parses: top-level and framed navigations, never data
  // callers (XHR fragments keep their original bytes).
  const provenanceDestination = (req) => ['document', 'iframe', 'frame'].includes(req.headers['sec-fetch-dest']);
  // The script nonce of a page response under a nonce policy (lib/response-headers.mjs siteUsesScriptNonce), with the
  // marker that names the rendered scripts left without it and the marker the injectors put on the scripts they add
  // afterwards (`injected`: the only scripts nonceInjectedScripts gives the nonce); null without such a policy.
  // observed.scriptNonceScope "every-script" (hosted session F3): every script element gets the nonce and every inline
  // handler its hash, also those that data writes (lib/render-provenance.mjs); the default keeps the proved decisions.
  const pageScriptNonce = (site) =>
    siteUsesScriptNonce(site)
      ? {
          nonce: cspNonce(),
          pending: scriptNoncePendingAttribute(),
          injected: scriptNonceInjectedAttribute(),
          everyScript: (readObserved() ?? site.observed)?.scriptNonceScope === 'every-script',
        }
      : null;
  // Script elements and inline handlers that render provenance does not prove were written by the exported source or
  // the platform keep no nonce (lib/render-provenance.mjs): one finding per path.
  const recordWithheldScriptNonces = (scriptPolicy, pathname) => {
    const withheld = scriptPolicy?.withheld ?? [];
    if (!withheld.length) return;
    const limited = scriptPolicy.limited === true;
    const reported = (entry) =>
      entry.code === 'PORTAL_CSP_NONCE_WITHHELD' && entry.path === pathname && entry.limited === limited;
    if (diagnostics.some(reported)) return;
    const scripts = withheld.filter((entry) => entry.kind === 'script').length;
    recordDiagnostic({
      code: 'PORTAL_CSP_NONCE_WITHHELD',
      severity: 'warning',
      path: pathname,
      scripts,
      handlers: withheld.length - scripts,
      limited,
      message:
        (limited
          ? `Liquid wrote more than ${RENDER_INTERVAL_LIMIT.toLocaleString('en-US')} pieces of text into one part of the ` +
            'page. Mirage does not follow who wrote the text after that, so the local nonce policy blocks the script ' +
            'elements and inline event handlers there, also those of the exported source. Render fewer rows or outputs ' +
            'on the page. '
          : 'The page has script elements or inline event handlers that the exported source and the platform did not ' +
            'write (data output, a script tag with Liquid inside it, or a part of a runtime-built document it cannot ' +
            'attribute): the local nonce policy blocks them. ') +
        'Hosted sites give every script element the nonce and hash every inline handler, also those that data writes ' +
        '(hosted session F3); a site observed doing so records observed.scriptNonceScope: every-script.',
    });
  };
  // The script nonces of a document the runtime builds outside the page layout (modal form, quick view, search page,
  // custom error page) under a nonce policy. `proved` is what its builder bound (platformDocumentTags, component
  // provenance, exported snippets) before any blanket platform pass; when it is not the document's text, nothing is
  // proved and every script stays without the nonce. With `provenance` (the document's platform fragment) the proof is
  // finalized in the same pass. Returns { html, provenance?, scriptPolicy }, or null without a nonce policy.
  const builtDocumentNonces = (scriptNonce, { html, proved = null, provenance = null, index, pathname }) => {
    if (!scriptNonce) return null;
    const trust = proved?.text === html ? proved : { text: html, intervals: [] };
    const decided = provenance
      ? finalizePortalProvenance({ fragment: provenance, index, scriptNonce: { ...scriptNonce, trust } })
      : applyScriptNonces({
          fragment: trust,
          index,
          nonce: scriptNonce.nonce,
          pending: scriptNonce.pending,
          everyScript: scriptNonce.everyScript,
        });
    recordWithheldScriptNonces(decided.scriptPolicy, pathname);
    return decided;
  };
  // The site policy headers of a built document whose scripts got the response's nonce (none without one).
  const builtDocumentPolicyHeaders = (scriptNonce, scriptPolicy, options = {}) => {
    if (!scriptNonce || !scriptPolicy) return {};
    const headers = siteHeaders(portal, {
      ...options,
      nonce: scriptNonce.nonce,
      handlerHashes: scriptPolicy.handlerHashGroups ?? scriptPolicy.handlerHashes,
    });
    return Object.fromEntries(
      ['content-security-policy', 'content-security-policy-report-only']
        .filter((name) => headers[name])
        .map((name) => [name, headers[name]]),
    );
  };
  // A built document whose final statement keeps its reviewed text (CodeQL dispositions match it) answers through this
  // writer: the toolkit's scripts the statement adds get the nonce (nonceInjectedScripts) and the proof is refreshed on
  // the body actually sent.
  const answerWithScriptNonces = (res, scriptNonce, refreshProof) => {
    if (!scriptNonce) return;
    const end = res.end;
    res.end = function (body, ...rest) {
      res.end = end;
      const sent = typeof body === 'string' ? refreshProof(nonceInjectedScripts(body, scriptNonce)) : body;
      return end.call(this, sent, ...rest);
    };
  };
  // A document's server form as its builder proves it: the form's own elements (outside its content range) are the
  // builder's (`tags`), the content keeps the component provenance of the form it hosts (serverFormFragment), and the
  // last `tail` characters of the content are markup the builder appended to it (a startup script).
  const builtFormFragment = (form, content, range, tags, tail = 0) => {
    const hosted = content && range ? serverFormFragment(form, content, range) : form;
    const fragment = typeof hosted === 'string' ? { text: hosted, intervals: [] } : hosted;
    if (!range) return fragment;
    const contentEnd = range.offset + range.length;
    return withPlatformTags(fragment, (tag) =>
      tag.start >= range.offset && tag.start < contentEnd - tail ? null : tags(tag),
    );
  };
  // Stores a document's provenance proof, names it in the response headers and returns a function that revalidates
  // its script proofs against the final response body (after the toolkit's own injections).
  const publishRenderProof = (headers, proof) => {
    if (!proof) return (body) => body;
    const access = randomBytes(32).toString('hex');
    renderProofs.set(proof.proofId, { proof, access });
    while (renderProofs.size > 64) renderProofs.delete(renderProofs.keys().next().value);
    headers['x-paqvilo-provenance-access'] = access;
    headers['x-paqvilo-provenance'] = proof.proofId;
    return (body) => {
      const entry = renderProofs.get(proof.proofId);
      if (entry) entry.proof = refreshScriptProofLocations(body, proof);
      return body;
    };
  };
  // The provenance of a document the runtime generates outside the page layout (platform-shell:<part>).
  // With `scriptNonce` (a nonce policy) the document is also decided, proving nothing: such a document has no builder
  // proof, so no script in it gets the nonce (builtDocumentNonces).
  const platformDocumentProof = (req, html, part, sourceRefIds = [], scriptNonce = null) => {
    if (!provenanceDestination(req) || !isHtmlDocument(html)) return null;
    const index = renderer.sourceIndex();
    const fragment = platformDocumentFragment(html, { portal, index, part, sourceRefIds });
    if (scriptNonce)
      return builtDocumentNonces(scriptNonce, { html, provenance: fragment, index, pathname: req.url.split('?')[0] });
    return finalizePortalProvenance({ fragment, index });
  };
  // A runtime-built document that its builder does not prove (the search page, a custom error page) under a nonce
  // policy: its proof when it has one, else its decisions alone. Returns { html, provenance?, scriptPolicy? } or null.
  const unprovedDocument = (req, html, part, sourceRefIds, scriptNonce) =>
    platformDocumentProof(req, html, part, sourceRefIds, scriptNonce) ??
    builtDocumentNonces(scriptNonce, { html, index: renderer.sourceIndex(), pathname: req.url.split('?')[0] });
  const scriptProofs = new Map();
  // Page inspection answers with the identity that a portal request for the inspected page,
  // carrying the same cookies, would get (requestAuth): the session, otherwise anonymous.
  const inspectionIdentity = (req, url) => {
    const auth = requestAuth({ headers: req.headers }, url);
    return auth.identity ? trace.run({ auth }, currentIdentity) : currentIdentity();
  };
  const inspectRoute = (route, identity, { language, previewCookie }) => {
    const permissionMode = store.snapshot({ sections: ['settings'] }).settings?.permissionMode ?? 'enforce';
    const languageId = language?.id ?? null;
    const key = JSON.stringify([
      revision,
      store.dataRevision(),
      route,
      identity.contactId ?? identity.id ?? null,
      identity.accountId ?? null,
      identity.roles ?? [],
      identity.roleIds ?? [],
      identity.roleSource ?? null,
      permissionMode,
      previewCookie,
      languageId,
    ]);
    if (inspectionCache.has(key)) return inspectionCache.get(key);
    const mappings = store.snapshot({ sections: ['mappings'] }).mappings ?? {};
    const report = inspectPage(portal, route, {
      solutionMetadata,
      languageId,
      sourcePortal,
      overrides: config().portalOverrides ?? {},
      identity,
      access: visitorAccess(portal, identity, { now: store.clock.now(), previewCookie, languageId }).target,
      mapping: (entity) => mappings[entity] ?? null,
      tablePermissions: (entity) => tablePermissionSummary(entity, identity, permissionMode),
    });
    const index = renderer.sourceIndex(languageId);
    const value = {
      ...report,
      // The address as requested (case, trailing slash and language prefix kept, query dropped): relative
      // references in the page resolve against it.
      requestPath: new URL(route, 'http://mirage.invalid').pathname, // NOSONAR: reserved or loopback placeholder host, not a real transport
      ...(language ? { language: { id: language.id, code: language.code, lcid: language.lcid } } : {}),
      sourceRevision: index.sourceRevision,
      portalSources: index.snapshot(report),
      portalProfile: {
        deploymentProfile: portal.deploymentProfile ?? null,
        deploymentProfileFile: portal.deploymentProfileFile ?? null,
        // Which corrections the page has, so that a tool reads the same sources.
        ...(activeProfiles.corrections && {
          corrections: { apply: activeProfiles.corrections.apply, profile: activeProfiles.corrections.profile },
        }),
      },
      corrections: correctionsStamp(activeCorrections().report),
      revision,
      identity: identitySummary(identity),
      permissionMode,
      sourceRoots: [
        ...new Set(
          [
            sourceDir,
            ...solutionRoots,
            ...(solutionMetadata.plugins?.sourceRoots ?? []),
            ...(report.sourceRoots ?? []),
          ].filter(Boolean),
        ),
      ],
    };
    inspectionCache.set(key, value);
    if (inspectionCache.size > 24) inspectionCache.delete(inspectionCache.keys().next().value);
    return value;
  };
  /**
   * What the last render of the inspected address for this session ran, from the trace store: the render span of the
   * session's latest GET of that address and its render-template spans (each names its source) and platform-component
   * events. Added to a copy of the static report; the static rows stay. Every web template, snippet, the page, form
   * and list row gets `observed`: 'rendered' (that render ran it), 'not-rendered' (that render did not) or 'unknown'
   * (no render of this address is retained for this session, or tracing is off). `observedRender` describes the
   * render: the page actually rendered (404, access denied and site-marker routes render another page), its language,
   * the rendered sources the static graph does not list (dynamic includes) and the built-in or missing templates.
   */
  const inspectedId = (value) =>
    String(value?.id ?? value ?? '')
      .replace(/[{}]/g, '')
      .toLowerCase();
  const observedPageRender = (req, report, identity) => {
    const requested = String(report.requestPath ?? '/');
    const unknown = (reason) => ({ state: 'unknown', reason });
    if (!traces.enabled) return unknown('Tracing is off, so no render is retained.');
    const visitor = readVisitor(req.headers.cookie, visitorName());
    const sessionKey = traceSessionKey(identity?.contactId ?? identity?.id ?? null, visitor);
    if (!sessionKey) return unknown('The request carries no session, so no render belongs to it.');
    const render = latestPageRender(traces, sessionKey, requested);
    if (!render) return unknown('No render of this address is retained for this session.');
    const spans = renderTemplateSpans(traces, render);
    const language = (portal.websiteLanguages ?? []).find(
      (row) => String(row.code ?? '').toLowerCase() === String(render.attributes.language ?? '').toLowerCase(),
    );
    const index = renderer.sourceIndex(language?.id ?? null);
    const fallback = renderer.sourceIndex();
    const { sources, slots, components } = renderedSources(spans, index, fallback);
    const ids = (kind) =>
      new Set(sources.filter((source) => source.kind === kind).map((source) => inspectedId(source.recordId)));
    const templates = ids('webtemplate'),
      snippetIds = ids('contentsnippet'),
      pageRecords = ids('webpage');
    const slotNames = new Set(slots.map((slot) => slot.name.toLowerCase()));
    const componentMatches = (row) =>
      components.some((component) =>
        [inspectedId(row.id ?? row.recordId), String(row.name ?? '').toLowerCase()].includes(
          String(component.reference ?? '')
            .replace(/[{}]/g, '')
            .toLowerCase(),
        ),
      );
    const pageRendered = (page) =>
      Boolean(
        page &&
        (pageRecords.has(inspectedId(page.id)) ||
          (portal.records ?? []).some(
            (record) =>
              record.kind === 'webpage' &&
              pageRecords.has(inspectedId(record.id)) &&
              inspectedId(portalField(record, 'rootwebpageid')) === inspectedId(page.id),
          )),
      );
    const listed = new Set((report.webTemplates ?? []).map((row) => inspectedId(row.recordId ?? row.id)));
    const listedSnippets = new Set((report.snippets ?? []).map((row) => inspectedId(row.recordId)));
    const renderedPage = (portal.pages ?? []).find(
      (row) => inspectedId(row.id) === inspectedId(render.attributes.pageId),
    );
    return {
      state: 'observed',
      traceId: render.traceId,
      renderedAt: render.startedAt ?? null,
      renderedPage: renderedPage
        ? {
            id: renderedPage.id,
            name: renderedPage.name,
            url: renderedPage.url,
            status: render.attributes.status ?? null,
          }
        : null,
      language: render.attributes.language ?? null,
      template: render.attributes.template ?? null,
      // Rendered exported sources the static graph does not list (an include whose name is computed at run time).
      additionalSources: sources
        .filter(
          (source) =>
            (source.kind === 'webtemplate' && !listed.has(inspectedId(source.recordId))) ||
            (source.kind === 'contentsnippet' && !listedSnippets.has(inspectedId(source.recordId))),
        )
        .slice(0, 100)
        .map((source) => ({
          kind: source.kind,
          name: source.name,
          recordId: source.recordId,
          sourceFile: source.file ?? null,
        })),
      // Templates the render ran from a built-in body, or found missing (an empty slot or an unknown include).
      builtInOrMissing: slots.filter((slot) => slot.origin !== 'export').slice(0, 100),
      rows: {
        template: (row) => templates.has(inspectedId(row.recordId ?? row.id)),
        snippet: (row) =>
          snippetIds.has(inspectedId(row.recordId)) || slotNames.has(`snippet ${String(row.name).toLowerCase()}`),
        page: pageRendered,
        component: componentMatches,
      },
    };
  };
  const withObservedRender = (report, observedRender) => {
    const { rows, ...render } = observedRender;
    const mark = (test) => (row) => {
      let observed = 'unknown';
      if (rows) observed = test(row) ? 'rendered' : 'not-rendered';
      return { ...row, observed };
    };
    return {
      ...report,
      observedRender: render,
      page: report.page ? mark(() => rows?.page(report.page))(report.page) : report.page,
      webTemplates: (report.webTemplates ?? []).map(mark((row) => rows.template(row))),
      snippets: (report.snippets ?? []).map(mark((row) => rows.snippet(row))),
      forms: (report.forms ?? []).map(mark((row) => rows.component(row))),
      components: (report.components ?? []).map((row) =>
        ['list', 'basic-form', 'advanced-form'].includes(row.kind)
          ? mark((item) => rows.component({ id: item.recordId, name: item.name }))(row)
          : row,
      ),
    };
  };
  // What became of the site's corrections in the sources in force. Every status and answer reads it.
  let correctionsInForce = null;
  const activeCorrections = () => {
    const { roles, solution } = activeProfiles.corrections ?? {};
    if (
      correctionsInForce?.portal !== portal ||
      correctionsInForce.profiles !== activeProfiles ||
      correctionsInForce.roles !== roles ||
      correctionsInForce.solution !== solution
    ) {
      const report = correctionsReport(activeProfiles, portal);
      correctionsInForce = {
        portal,
        profiles: activeProfiles,
        roles,
        solution,
        report,
        findings: correctionFindings(report),
        header: correctionsHeader(report.applied),
      };
    }
    return correctionsInForce;
  };
  // Which records an answer used is not known before its first byte, so each answer of the portal names the corrections
  // that apply. An answer that comes from the hosted site loses the header in forward().
  const markCorrected = (req, res, url) => {
    const { header } = activeCorrections();
    if (!header || onAdmin(req) || onApps(req)) return;
    if (!/^\/_{1,2}(?:sim|setup)(?:\/|$)/.test(url.pathname)) res.setHeader(CORRECTIONS_HEADER, header);
  };
  // A corrected page sends its requests to the hosted site: a corrected script can then save what the deployed one cannot.
  const correctedPagesOnLiveData = ({ mode, pageMode, endpoints = [] }) => {
    const { applied } = activeCorrections().report;
    const isLiveData = mode === 'live' || endpoints.some((endpoint) => endpoint.mode === 'live');
    if (!applied.length || !isLiveData || pageMode === 'live') return [];
    return [
      {
        code: 'CORRECTIONS_WITH_LIVE_DATA',
        severity: 'warning',
        corrections: applied,
        message: `Local pages with ${applied.length} applied corrections use data of the hosted site. A corrected script can save records there that the deployed one cannot. Switch the corrections or the live data off.`,
      },
    ];
  };
  // The import keeps its findings in the state: a loader finding that is among them is listed once.
  const isImported = (cfg, { code, source, message }) =>
    (cfg.importDiagnostics ?? []).some((d) => d.code === code && d.source === source && d.message === message);
  const permissionLinkFindings = () =>
    replacedPermissionRoleFindings(
      portal,
      store.state.tables?.adx_entitypermission_webrole,
      permissionRoleSources(store.state.provenance),
    );
  const allDiagnostics = (cfg = config(), options = {}) =>
    [
      ...packConfigurations.diagnostics,
      ...configurationPresetCollisions(store.state, packConfigurations.presets),
      ...profileFindings(),
      ...activeCorrections().findings,
      ...correctedPagesOnLiveData(cfg),
      ...portal.diagnostics,
      ...siteHttpPolicyDiagnostics(portal),
      ...observedFindings(portal, portal.observed, activeProfiles.profile),
      ...richTextImageFindings(
        portal,
        { ...solutionMetadata.componentSchemas, ...cfg.componentSchemas },
        solutionMetadata,
      ),
      ...edgeDiagnostics(portal.observed),
      ...(portal.observed?.siteVisibility === 'private' && !privateSiteAdmission()
        ? [
            {
              code: 'PRIVATE_SITE_ADMISSION_UNCONFIGURED',
              severity: 'warning',
              message:
                'The private-site observation renders the banner. Configure local identityProvider.privateSiteContactIds to exercise admission.',
            },
          ]
        : []),
      ...[
        privateSiteAdmission() ? admissionLifetimeDiagnostic(portal) : null,
        privateSiteAdmission() ? externalSignIn?.admissionDiagnostic() : null,
      ].filter(Boolean),
      ...(cfg.importDiagnostics ?? []),
      ...(appliedPermissionModel?.diagnostics ?? []),
      ...permissionLinkFindings(),
      ...unknownStateSettingFindings(store.state.settings),
      ...withStepVerdicts(
        organizationHost.sourceFindings(solutionMetadata.diagnostics ?? []),
        organizationHost.operations(),
      ),
      // Source loader failures (invalid XML/YAML) stay visible in status; serve continues, preflight blocks.
      ...loaderFindings(solutionScan).filter((item) => !isImported(cfg, item)),
      ...(dataverse?.faults.findings() ?? []),
      ...packState.findings(),
      ...diagnostics.list(options),
    ].map((entry) => withSeverity(entry));
  // The startup profile's persona (found once, at startup), else the configured visitor; all null when anonymous.
  let startupPersona = null;
  const defaultPersona = (cfg) => {
    if (startupPersona) return startupPersona;
    const { contactId, id } = cfg.identity ?? {};
    const contact = contactId ?? id ?? null;
    return { key: null, contactId: contact, name: contact ? (contactRow(contact)?.fullname ?? null) : null };
  };
  const running = (cfg = config()) =>
    runningSummary({
      instance: { ...runtimeIdentity.instance(), uptimeSeconds: runtimeIdentity.uptimeSeconds() },
      stateFile,
      startupPreset,
      persona: defaultPersona(cfg),
      uploadedAssemblies: settingOptionsRest.uploadedAssemblies,
      operations: organizationHost.operations(),
      services: startupProfile?.companionServices,
      emptySolutionRoots: emptyRoots(solutionScan),
      unsetSecrets: organization?.unsetSecrets(),
      corrections: activeCorrections().report,
      time: serverTime.status(),
    });
  const statusSnapshot = () => store.snapshot({ sections: ['settings', 'simulator'] });
  // The status route: the status, then what runs and whether the configuration changed. ?summary=1 needs neither.
  const statusAnswer = async ({ summary } = {}) => {
    const state = statusSnapshot();
    const cfg = config(state.simulator);
    const payload = statusPayload(state, cfg);
    if (summary) return payload;
    const now = running(cfg);
    return { ...payload, running: { ...now, configuration: (await configurationCheck?.()) ?? null } };
  };
  // The workspace reads these from its initial state summary instead of probing each admin route.
  const adminDiscovery = () => ({
    routes: adminRoutes.slice(),
    // The /_sim/events?channels=... channels this host streams (reloads always come with the stream).
    eventChannels: ['logs', 'trace'],
  });
  /** Cheap runtime status for the toolkit panel and tools; no fingerprints are recomputed. */
  const statusPayload = (state = statusSnapshot(), cfg = config(state.simulator)) => {
    const all = allDiagnostics(cfg);
    const bridge = live.status();
    return {
      csrf: adminToken,
      ...runtimeState({ reuseCapabilities: true }),
      dataverse: dataverseSummary(),
      site: portal.website?.name ?? portal.website?.adx_name ?? null,
      format: portal.format,
      sourceDir: portal.sourceDir,
      solutionRoots,
      stateFile,
      platformStyles: platformStylesStatus(cfg.shellProfile),
      localOverrides,
      startupPreset: startupPresetStatus(),
      ...presetStatus(),
      activeConfigurationPreset: cfg.activeExperiment ?? null,
      deploymentProfile: portal.deploymentProfile ?? null,
      profileSelection: profileStatus(),
      corrections: activeCorrections().report,
      render,
      platformSettings: platformSettingEntries(state),
      observed: cfg.observed,
      richText: {
        mode: richTextCompatibility(cfg) ? 'compatibility' : 'native',
        nativeReady: nativeRichTextReady(cache?.manifest(), cfg.shellProfile, live.origin),
      },
      subgridLabelMarkup: cfg.observed?.subgridLabelMarkup ?? 'sanitized',
      sourceFingerprint: fingerprint,
      loadedImplementationFingerprint: implementationFingerprint,
      revision,
      reloading: Boolean(reloadPromise),
      pendingReload: watchNotified > watchCovered || (Boolean(reloadPromise) && reloadRequested),
      failedReload: failedReloadStatus(),
      pageCount: portal.pages.length,
      diagnostics: { total: all.length, byCode: diagnosticsByCode(all) },
      audit: { retained: audit.entries.length, latestSequence: audit.sequence },
      identity: identitySummary(),
      permissionMode: state.settings?.permissionMode ?? 'enforce',
      permissionSource: state.simulator?.permissionSource ?? 'configured',
      mode: state.simulator?.mode ?? 'local',
      pageMode: state.simulator?.pageMode ?? 'local',
      // The local sign-in page (exported LoginPath, else the observed one, else /signin).
      signInPath: signInPath(portal).path,
      // External sign-in: the local identity provider's origin and port, and the site's providers.
      identityProvider: externalSignIn?.status() ?? {
        available: false,
        reason: 'The local identity provider is not running.',
      },
      // Loopback confinement of local portal pages (opt-in) and its exceptions.
      confinePortalPages: state.simulator?.confinePortalPages === true,
      contentPolicySource: cfg.contentPolicySource ?? 'runtime state',
      externalAssets: state.simulator?.externalAssets === true,
      externalFrameOrigins: Array.isArray(state.simulator?.externalFrameOrigins)
        ? state.simulator.externalFrameOrigins.length
        : 0,
      // Local files and stand-ins that replace external page resources (lib/local-resources.mjs).
      localResources: localResources.status(cfg),
      presets: runtimePresets(experimentPresets(state, sourcePortal, packConfigurations.presets)),
      scenarios: Array.isArray(state.simulator?.scenarios) ? state.simulator.scenarios : [],
      activeScenario: state.simulator?.activeScenario ?? null,
      live: bridge,
      // "disabled" unless the runtime was started with --allow-live-writes; then "off" or "enabled".
      liveWrites: bridge.liveWrites,
      localOrigin,
      adminUrl: `${adminOrigin}/_sim/`,
      appsUrl: `${appsOrigin}/`,
      docs: DOCS,
      modelDrivenApps: modelDrivenAppsOf(solutionMetadata),
      sceneCount: scenes.size,
      ...adminDiscovery(),
      // Admin-adjacent routes outside /_sim/api (model-driven/http.mjs routes): full paths, never probed by the admin app.
      adminAdjacentRoutes: modelDrivenSettingsValue.enabled === false ? [] : MODEL_DRIVEN_ROUTES,
      // The origin hosts the trace `host` filter accepts (lib/trace-store.mjs TRACE_HOSTS); the Activity filter lists them.
      traceHosts: TRACE_HOSTS,
    };
  };
  const SCENARIO_FIELDS = new Set([
    'id',
    'name',
    'description',
    'preset',
    'persona',
    'permissionMode',
    'permissionSource',
  ]);
  const validateScenarioPersona = (persona) => {
    if (
      persona !== undefined &&
      persona !== null &&
      (typeof persona !== 'object' ||
        Array.isArray(persona) ||
        typeof persona.contactId !== 'string' ||
        !persona.contactId ||
        Object.keys(persona).some((key) => key !== 'contactId'))
    )
      throw error('Scenario persona must be null (anonymous) or { contactId }.');
  };
  /* NOSONAR: single-pass routine, splitting it would change shared state */ const validateScenario = (value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw error('A scenario must be a JSON object.');
    for (const key of Object.keys(value))
      if (!SCENARIO_FIELDS.has(key)) throw error(`Unknown scenario field: ${key}${expectedKeys(SCENARIO_FIELDS)}`);
    if (typeof value.id !== 'string' || !/^[\w.-]{1,80}$/.test(value.id))
      throw error('Scenario id must have 1-80 letters, numbers, dots, underscores or hyphens.');
    if (typeof value.name !== 'string' || !value.name.trim() || value.name.length > 160)
      throw error('Scenario name is required (at most 160 characters).');
    if (value.description !== undefined && typeof value.description !== 'string')
      throw error('Scenario description must be text.');
    if (value.preset !== undefined && value.preset !== null && (typeof value.preset !== 'string' || !value.preset))
      throw error('Scenario preset must be a preset ID.');
    validateScenarioPersona(value.persona);
    if (value.permissionMode !== undefined && !['enforce', 'permissive'].includes(value.permissionMode))
      throw error('Scenario permissionMode must be enforce or permissive.');
    if (
      value.permissionSource !== undefined &&
      !['configured', 'exported', 'combined'].includes(value.permissionSource)
    )
      throw error('Scenario permissionSource must be configured, exported or combined.');
    if (!value.preset && value.persona === undefined && !value.permissionMode && !value.permissionSource)
      throw error('A scenario must select a preset, a persona or a permission setting.');
    return value;
  };
  /** Persona and permission parts of a scenario, applied to a state before it is saved. */
  const scenarioAdjustment = (scenario) => (state) => {
    state.simulator ??= config();
    if (scenario.persona !== undefined) {
      const contactId = scenario.persona ? personaKey(scenario.persona.contactId) : null;
      if (contactId) {
        const idColumn = state.mappings?.contact?.idColumn ?? 'contactid';
        if (!(state.tables?.contact ?? []).some((row) => personaKey(row[idColumn]) === contactId))
          throw error(
            `Scenario persona ${contactId} is not a local contact after applying the scenario.`,
            409,
            'SCENARIO_PERSONA_UNAVAILABLE',
          );
      }
      state.simulator.identity = contactId
        ? { id: contactId, contactId, roleSource: 'memberships', roles: [] }
        : { id: null, roleSource: 'memberships', roles: [] };
    }
    if (scenario.permissionMode) state.settings = { ...state.settings, permissionMode: scenario.permissionMode };
    if (scenario.permissionSource) state.simulator.permissionSource = scenario.permissionSource;
    state.simulator.activeScenario = {
      id: scenario.id,
      name: scenario.name,
      appliedAt: new Date(store.clock.now()).toISOString(),
    };
    validateConfig(state.simulator);
  };

  const tableMapping = (entity) => {
    try {
      return store.resolveMapping(entity);
    } catch {
      return null;
    }
  };

  /** Environment variable definitions joined with their current local values, when imported (sim-environment-routes.mjs). */
  const environmentVariableTable = () =>
    sharedEnvironmentVariableTable(store, { secrets: organization?.api?.secrets ?? null });
  async function largeJsonBody(req, limit = STATE_IMPORT_LIMIT) {
    const chunks = [];
    let size = 0;
    for await (const chunk of requestChunks(req)) {
      size += chunk.length;
      if (size > limit) throw error(`State import exceeds 256 MiB. ${STATE_COPY_ADVICE}`, 413);
      chunks.push(chunk);
    }
    try {
      // The export writes bigint and decimal values with every digit (stringifyExactJson).
      return parseExactJson(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw error('State import must be valid JSON.');
    }
  }
  // Simulated Dataverse administration (/_sim/api/dataverse...). Writes run through store transactions;
  // store.transact is not re-entrant, so each transaction below is a separate call.
  const dataverseAdmin = createDataverseAdmin({
    store,
    getDataverse: () => dataverse ?? organization,
    dataverseConfig,
    dataverseSummary,
    managedIdentitySummary,
    managedIdentityList,
    environmentValue,
    trustCertificate: () => dataverseCertificate?.cert ?? null,
    json,
    jsonObjectBody,
    change,
  });

  const staffSession = createStaffSessionHandler({
    sessions: staffSessions,
    csrf: () => appsToken,
    json,
    readBody: jsonObjectBody,
  });
  // A web file's bytes from storage route portalWebFiles (WebFiles/StorageLocation AzureBlobStorage); never the export file.
  const cloudWebFile = async (asset, name, requestPath) => {
    const unavailable = (message) => {
      recordDiagnostic({ code: 'WEBFILE_CLOUD_STORAGE_UNAVAILABLE', severity: 'error', path: requestPath, message });
      return error(message, 503, 'WEBFILE_CLOUD_STORAGE_UNAVAILABLE');
    };
    const key = webFileBlobKey(asset, name);
    if (!key) throw unavailable('Web file Cloud Blob Address must be a container and blob name.');
    let provider;
    try {
      provider = organizationHost.providers.storage.forRoute('portalWebFiles');
    } catch (cause) {
      throw unavailable(
        `WebFiles/StorageLocation is AzureBlobStorage, but storage route portalWebFiles is unavailable: ${cause.message}`,
      );
    }
    if (!provider)
      throw unavailable(
        'WebFiles/StorageLocation is AzureBlobStorage, but storage route portalWebFiles serves the export; set providers.routes.portalWebFiles to a storage provider.',
      );
    const read = async () => {
      try {
        const { body } = await provider.get(key);
        const chunks = [];
        for await (const chunk of body) chunks.push(Buffer.from(chunk));
        return Buffer.concat(chunks);
      } catch (cause) {
        throw unavailable(
          `Web file ${name} is not available from storage route portalWebFiles (${cause.code ?? 'Error'}).`,
        );
      }
    };
    // Static files normally have no root. Open one for a configured web file request or storage dependency.
    const types = traces.enabled && appInsightsAttributes(portal).appInsightsTypes;
    if (!types || !(types.includes('Requests') || types.includes('Dependencies'))) return read();
    const late = trace.getStore()?.lateRoot?.();
    const call = () =>
      traces.wrap({ kind: 'native-service', module: 'storage', operation: 'get', name: 'Get Blob' }, read);
    return late ? traces.run(late, call) : call();
  };
  // Rehydration reads the raw row and storage, so require the caller's column read before touching the bytes.
  const portalAttachmentReader = (identity, read) => (logical, row, options) => {
    const column = ATTACHMENT_COLUMNS[logical];
    const id = row?.[`${logical}id`];
    if (!column || store.portalAuthorization?.canReadRawColumn(identity, logical, column, id) === false) return null;
    return read(logical, row, options);
  };
  // /_sim/api/messages and /_sim/api/outbox (sim-messaging-routes.mjs), created once the organization exists.
  let messagingRoutes = null;
  // /_sim/api/flow-runs and /_sim/api/flow-waits (sim-flow-routes.mjs) answer next to them.
  let flowRoutes = null;
  // The Power Pages part of the dashboard feed: portal listener, identity provider, persona runtimes, live bridge, PCF
  // controls, audit, diagnostics by code, reload revision, deployment profile and the last 20 portal requests.
  const dashboardExtras = () => {
    const settings = config();
    const all = allDiagnostics(settings);
    const identityProvider = externalSignIn?.status() ?? { available: false };
    const runtimes = personaRuntimes.list().items ?? [];
    const bridge = live.status(),
      liveMode = [settings.mode, settings.pageMode].includes('live');
    // Enhanced authorization maps web roles to security roles and contacts to staff users (portal-authorization.mjs).
    const enhanced = portalAuthorizationModel(portal.website).model === 'enhanced';
    const cloudWebFiles =
      String(siteSetting(portal, 'WebFiles/StorageLocation') ?? '')
        .trim()
        .toLowerCase() === 'azureblobstorage';
    const trusted = modelDrivenSettingsValue.enabled !== false && modelDrivenSettingsValue.trustedExtensions === true;
    return {
      runtime: {
        simulationLevel: simulationReport(simulation).level,
        revision,
        reloading: Boolean(reloadPromise),
        failedReload: failedReloadStatus(),
        localOrigin,
        stateFile: !stateFile ? null : path.relative(projectRoot, stateFile).split(path.sep).join('/'),
        projectRoot: '.',
        deploymentProfile: portal.deploymentProfile ?? null,
      },
      nodes: [
        {
          id: 'client:browser',
          kind: 'client',
          label: 'Portal visitors',
          status: 'ready',
          detail: {},
          link: '#access',
        },
        { id: 'client:staff', kind: 'client', label: 'Staff browser', status: 'ready', detail: {}, link: '#dataverse' },
        {
          id: 'host:portal',
          kind: 'host',
          label: 'Power Pages portal',
          status: 'listening',
          detail: {
            origin: localOrigin,
            pages: portal.pages.length,
            deploymentProfile: portal.deploymentProfile ?? null,
          },
          link: '#home',
        },
        {
          id: 'host:model-driven',
          kind: 'host',
          label: 'Model-driven apps',
          status: dashboardChoice(modelDrivenSettingsValue.enabled !== false, 'listening', 'disabled'),
          detail: { path: dashboardChoice(modelDrivenSettingsValue.enabled !== false, '/main.aspx', null) },
          link: '#dataverse',
        },
        {
          id: 'host:identity-provider',
          kind: 'host',
          label: 'Visitor sign-in provider',
          status: identityProvider.available ? 'listening' : 'disabled',
          detail: {
            port: identityProvider.port ?? null,
            providers: Array.isArray(identityProvider.providers) ? identityProvider.providers.length : 0,
          },
          link: '#access',
        },
        { id: 'host:setup', kind: 'host', label: 'Setup workspace', status: 'listening', detail: { path: '/_setup/' } },
        { id: 'host:admin', kind: 'host', label: 'Administration', status: 'listening', detail: { path: '/_sim/' } },
        {
          id: 'app:pcf',
          kind: 'app',
          label: 'Code components',
          status: dashboardChoice(codeComponents.controls.size, 'ready', 'disabled'),
          detail: { controls: codeComponents.controls.size },
          link: '#capabilities',
        },
        {
          id: 'bridge:live',
          kind: 'bridge',
          label: 'Live portal connection',
          status: dashboardChoice(bridge.connected, 'ready', 'disabled'),
          detail: { connected: bridge.connected, host: hostnameOf(bridge.origin), liveWrites: bridge.liveWrites },
          link: '#connection',
        },
        ...runtimes.map((item) => ({
          id: `persona-runtime:${item.id}`,
          kind: 'persona-runtime',
          label: item.label ?? item.id,
          status: dashboardChoice(item.status === 'running', 'listening', 'disabled'),
          detail: { context: item.context ?? null, scenario: item.scenario ?? null, createdAt: item.createdAt ?? null },
          link: '#access',
        })),
      ],
      edges: [
        { from: 'client:browser', to: 'host:portal', kind: 'http', status: 'listening', label: 'pages' },
        { from: 'client:staff', to: 'host:model-driven', kind: 'http', status: 'listening', label: 'browser' },
        { from: 'client:staff', to: 'host:admin', kind: 'http', status: 'listening', label: 'administer' },
        { from: 'client:staff', to: 'host:setup', kind: 'http', status: 'listening', label: 'configure' },
        // Liquid, forms and /_api read and write records under table permissions; with enhanced authorization as the mapped staff user.
        {
          from: 'host:portal',
          to: 'org:store',
          kind: 'process',
          status: 'ready',
          label: 'records (table permissions)',
        },
        {
          from: 'host:portal',
          to: 'org:security',
          kind: 'process',
          status: dashboardChoice(enhanced, 'ready', 'disabled'),
          label: dashboardChoice(enhanced, 'web roles as security roles', 'enhanced authorization only'),
        },
        {
          from: 'host:portal',
          to: 'org:flows',
          kind: 'process',
          status: 'ready',
          label: 'cloud flows (/_api/cloudflow)',
        },
        {
          from: 'host:portal',
          to: 'provider:storage-route:portalWebFiles',
          kind: 'storage',
          status: dashboardChoice(cloudWebFiles, 'ready', 'disabled'),
          label: dashboardChoice(cloudWebFiles, 'web files', 'web files (only with cloud storage)'),
        },
        {
          from: 'host:portal',
          to: 'provider:storage-route:annotations',
          kind: 'storage',
          status: 'ready',
          label: 'upload staging',
        },
        {
          from: 'host:portal',
          to: 'provider:storage-route:portalCloudAttachments',
          kind: 'storage',
          status: 'ready',
          label: 'form attachments',
        },
        {
          from: 'host:portal',
          to: 'org:sharepoint-documents',
          kind: 'process',
          status: 'ready',
          label: 'document grid',
        },
        {
          from: 'host:portal',
          to: 'provider:service-fixture:powerBi',
          kind: 'process',
          status: 'ready',
          label: 'powerbi tag',
        },
        // Site settings bound to secret environment variables, and server logic calling custom APIs (bindPortalEnvironment, invokeCustomApi).
        { from: 'host:portal', to: 'provider:secrets', kind: 'reads', status: 'ready', label: 'secret site settings' },
        {
          from: 'host:portal',
          to: 'org:dataverse-customapi',
          kind: 'process',
          status: 'ready',
          label: 'server logic actions',
        },
        // A signed-in visitor mapped to a staff user can drive canvas apps (canvasPrincipal, enhanced authorization).
        {
          from: 'client:browser',
          to: 'app:canvas',
          kind: 'http',
          status: dashboardChoice(enhanced, 'ready', 'disabled'),
          label: dashboardChoice(enhanced, 'visitor apps', 'visitor apps (enhanced authorization only)'),
        },
        // The model-driven shell calls /_apps/api on this origin: records and Web API messages in process as the staff user. It
        // does not use the Web API listener and works with it switched off (dataverse-model-driven.mjs).
        {
          from: 'host:model-driven',
          to: 'org:store',
          kind: 'process',
          status: 'ready',
          label: 'records and Web API messages, in the app',
        },
        {
          from: 'host:model-driven',
          to: 'app:canvas',
          kind: 'process',
          status: 'ready',
          label: 'embedded canvas apps',
        },
        // Visitor sign-in: the browser is sent to the provider, the portal reads its discovery, token and userinfo, and its
        // chooser lists the contacts of the store (sign-in-flow.mjs).
        {
          from: 'client:browser',
          to: 'host:identity-provider',
          kind: 'http',
          status: 'listening',
          label: 'sign-in page',
        },
        {
          from: 'host:portal',
          to: 'host:identity-provider',
          kind: 'http',
          status: 'listening',
          label: 'tokens and user info',
        },
        { from: 'host:identity-provider', to: 'org:store', kind: 'process', status: 'ready', label: 'test people' },
        // The live portal connection reads and writes the real portal while the mode or page mode is live (live.mjs).
        {
          from: 'host:portal',
          to: 'bridge:live',
          kind: 'http',
          status: dashboardChoice(bridge.connected && liveMode, 'ready', 'disabled'),
          label: 'live pages and data (live mode)',
        },
        { from: 'host:admin', to: 'bridge:live', kind: 'http', status: 'ready', label: 'connect' },
        // Persona runtimes are copies of this runtime on ports of their own: the browser opens them, sign-in and administration start them.
        ...runtimes.flatMap((item) => [
          {
            from: 'client:browser',
            to: `persona-runtime:${item.id}`,
            kind: 'http',
            status: dashboardChoice(item.status === 'running', 'listening', 'disabled'),
            label: 'isolated pages',
          },
          {
            from: 'host:portal',
            to: `persona-runtime:${item.id}`,
            kind: 'process',
            status: 'ready',
            label: 'persona sign-in',
          },
          {
            from: 'host:admin',
            to: `persona-runtime:${item.id}`,
            kind: 'process',
            status: 'ready',
            label: 'start and stop',
          },
        ]),
        // Code components call /_api of the portal page that hosts them, or Xrm.WebApi of a model-driven form (trusted extensions).
        { from: 'app:pcf', to: 'host:portal', kind: 'http', status: 'ready', label: '/_api (table permissions)' },
        {
          from: 'app:pcf',
          to: 'host:model-driven',
          kind: 'http',
          status: dashboardChoice(trusted, 'ready', 'disabled'),
          label: dashboardChoice(trusted, 'Xrm.WebApi', 'Xrm.WebApi (trusted extensions only)'),
        },
      ],
      configuration: {
        settingsKeys: configuredSettings,
        ports: {
          portal: Number(new URL(localOrigin).port) || null,
          identityProvider: identityProvider.available ? (identityProvider.port ?? null) : null,
        },
      },
      activity: {
        requests: {
          total: portalRequestTotal,
          retained: requests.length,
          recent: requests.slice(-20).map(({ at = null, method, path: route, status, durationMs, traceId = null }) => ({
            at: typeof at === 'number' ? new Date(at).toISOString() : at,
            method,
            path: route,
            status,
            ms: durationMs,
            traceId,
          })),
        },
        diagnostics: { total: all.length, byCode: diagnosticsByCode(all) },
        audit: { retained: audit.entries.length, sequence: audit.sequence, dropped: audit.dropped },
        reloads: { revision, lastReloadAt: bootstrapTimings.lastReload?.at ?? null },
      },
    };
  };
  // GET /_sim/api/dashboard (sim-dashboard-routes.mjs): the shared topology plus this host's listeners, runtimes and rings.
  // Before the organization exists it answers 503 { status: 'starting' }.
  const dashboardRoutes = createDashboardRoutes({
    host: () => (organization ? organizationHost : null),
    docs: DOCS,
    extras: dashboardExtras,
  });
  // GET /_sim/api/packs (sim-pack-routes.mjs): registered packs, matched against the current portal.
  const packRoutes = createPackRoutes({
    packs: projectPacks ?? [],
    registration: { project, dataPacks, packs },
    projectRoot,
    state: () => store.state,
    schema: () => solutionData?.schema,
    library: () => generatedPresets,
    simulation: () => organizationHost.simulationReport(storageAdapter?.report(store.state) ?? simulationReport()),
    portal: () => sourcePortal ?? portal ?? null,
  });
  // /_sim/api/trace (sim-trace-routes.mjs): the trace store's queries, settings and clear.
  const traceRoutes = createTraceRoutes({ traces, csrf: () => adminToken, json });
  const messaging = async (req, res, url) => {
    const dashboard = await dashboardRoutes(req, res, url);
    if (dashboard) return dashboard;
    const trace = await traceRoutes(req, res, url);
    if (trace) return trace;
    const pack = await packRoutes(req, res, url);
    if (pack) return pack;
    if (!organization) return false;
    messagingRoutes ??= createMessagingRoutes({ api: organization.api, csrf: () => adminToken });
    const messagingResult = await messagingRoutes(req, res, url);
    if (messagingResult) return messagingResult;
    flowRoutes ??= createFlowRoutes({
      api: organization.api,
      csrf: () => adminToken,
      // Flow HTTP roots name the serving host (D-R3-28).
      origin: () => ({
        host: 'power-pages',
        portal: portalTraceName(),
        preset: config().activeExperiment?.id ?? null,
      }),
    });
    return flowRoutes(req, res, url);
  };
  const dashboardChoice = (condition, whenTrue, whenFalse) => (condition ? whenTrue : whenFalse);
  // Pack rules and startup datasets of the state (lib/pack-state.mjs).
  const commitPackData = (state, options) => {
    const commit = () => saveState(state, options);
    return storageAdapter ? storageAdapter.presetApplication(commit) : commit();
  };
  // simulator.applyDataset (lib/dataset-apply.mjs).
  const datasetChange = async (run) => {
    if (lifetime.closing) throw new DataError('The local runtime is shutting down.', 503, 'HostEnded');
    return runWithPortalPacks(() => change(run));
  };
  const applyDataset = datasetApplier({
    presets: () => [...new Set([...Object.keys(store.state.presets ?? {}), ...Object.keys(generatedPresets ?? {})])],
    replace: (name, body) =>
      datasetChange(() => applySelectedPreset(name, undefined, { returnState: false, via: 'dataset', body })),
    merge: (run) =>
      datasetChange(() =>
        serverTime.replacing(async () => {
          const state = store.snapshot(undefined, { forkTables: true });
          const result = run(state, {
            library: generatedPresets,
            records: store.recordContext(),
            portal,
            refuseContradictingRoles,
          });
          // The rows get the creator and owner that a create records, as those of a preset do.
          if (result.applied) await commitPackData(state, { complete: async () => organization?.stampSeededRows() });
          return result;
        }),
      ),
  });
  const packStateRoutes = createPackStateRoutes({
    csrf: () => adminToken,
    json,
    packState,
    edit: (run) =>
      change(() =>
        serverTime.replacing(async () => {
          const state = store.snapshot(undefined, { forkTables: true });
          const result = await run(state);
          await commitPackData(state);
          return result;
        }),
      ),
  });
  const timeRoutes = createTimeRoutes({ time: () => serverTime, csrf: () => adminToken, json, jsonObjectBody });
  const sceneRoutes = createSceneRoutes({ controller: sceneController, adminToken, json, jsonObjectBody });
  // /_sim/api/environment (sim-environment-routes.mjs): variables, local overrides and the deployment profile pin.
  const environmentRoutes = createEnvironmentRoutes({
    csrf: () => adminToken,
    change,
    json,
    jsonObjectBody,
    jsonBody,
    environment: {
      definitions: environmentVariableTable,
      profiles: () => profileStatus(),
      setOverrides: async (values) => {
        store.companionScope?.assertWritable('variables', Object.keys(values));
        await saveEdit((state) => applyEnvironmentOverrides(store, state, values));
      },
      selectProfile: async (body) => {
        // Removing a pin (null, or a null profile) stays possible: a kept state can still name a profile that is gone.
        const namesProfile =
          body !== null && body.profile !== null && !(body.profile === undefined && body.corrections);
        if (namesProfile && !Object.keys(profileConfig.profiles).length)
          throw profilesUnavailable(NO_DEPLOYMENT_PROFILES);
        if (body?.corrections !== undefined && !startCorrections?.files.length)
          throw profilesUnavailable('No corrections are configured for this runtime.');
        const pin = selectedPin(config().deploymentProfilePin ?? null, body);
        profileSelection(profileConfig, pin);
        const before = corrections;
        if (body === null) corrections = startCorrections;
        else if (body.corrections !== undefined) corrections = { ...startCorrections, apply: undefined };
        try {
          await saveEdit((state) => deploymentPin.write(state.simulator, pin));
        } catch (error) {
          corrections = before;
          throw error;
        }
        return profileStatus();
      },
      extra: async () => {
        let deploymentProfiles;
        try {
          deploymentProfiles = (await fs.readdir(path.join(portal.sourceDir, 'deployment-profiles')))
            .filter((name) => /\.deployment\.ya?ml$/i.test(name))
            .map((name) => name.replace(/\.deployment\.ya?ml$/i, ''))
            .sort();
        } catch {
          deploymentProfiles = [];
        }
        return {
          sourceDir: portal.sourceDir,
          solutionRoots,
          live: live.status(),
          deploymentProfile: portal.deploymentProfile ?? null,
          deploymentProfiles,
          corrections: activeCorrections().report,
          profileChanges: (portal.profileChanges ?? []).length,
          pageChanges: portal.profileChanges ?? [],
          referenceImports: config().referenceImports ?? [],
        };
      },
    },
  });
  // GET /_sim/api/preflight: the live preflight report; the source graph is rebuilt with the active profile bindings.
  const preflight = ({ scenario = null, strict = false } = {}) =>
    organizationHost.preflight({
      preparedCanvas: canvasApps(),
      simulation,
      scenario,
      strict,
      portal,
      corrections: activeCorrections().report,
      diagnostics: [
        ...profileFindings(),
        ...packState.findings(),
        ...(organization?.unsetSecrets() ?? []),
        ...publicOriginFindings(publicOrigins),
      ],
      graph: buildSourceGraph({
        scan: solutionScan,
        metadata: solutionMetadata,
        solutionData,
        workflows: operationWorkflows,
        portal,
        clientResources,
        portalPlatformLibraries: pcfPlatform.libraries,
        // The model-driven catalogue's tables on this host: the portal provider's site tables plus the store mappings.
        mappings: {
          ...powerPagesTables(portal, modelMetadata()),
          ...store.snapshot({ sections: ['mappings'] }).mappings,
        },
        bindings: graphBindings({
          environmentVariables,
          profile: activeProfiles,
          connectors: organizationHost.connectors,
          references: solutionData?.connectionReferences,
        }),
      }),
    });
  const coreAdmin = createRuntimeAdminRouter({
    store,
    json,
    jsonObjectBody,
    change,
    csrf: () => adminToken,
    status: statusAnswer,
    statusChunks: (value) => statusResponseChunks(value, recordCapabilitiesSummary),
    dataverseAdmin,
    staffSession,
    simulation: () => organizationHost.simulationReport(storageAdapter?.report(store.state) ?? simulationReport()),
  });
  const localAccountsEnabled = providerSettings.localAccounts === true;
  const localAccountMailboxPath = '/local-accounts/messages';
  const localAccountMailbox = (req, res, _url, relative) => {
    if (relative !== localAccountMailboxPath || req.method !== 'GET') throw adminEndpointNotFound();
    if (!onAdmin(req) || !sameToken(req.headers['x-sim-csrf'], adminToken))
      throw error('The local account mailbox requires the administration origin and token.', 403);
    return json(res, 200, { items: localAccounts.messages() }, { 'cache-control': 'no-store' });
  };
  // One table of [prefix, handler] for the /_sim/api prefixes this host answers after the shared routers: admin() dispatches
  // through it and status `routes` is read from it. /session is sessionApi, which the request handler
  // also mounts before admin() so the sign-in page keeps its own rules; /__sim/events is not under /_sim/api and is not listed.
  const PORTAL_ADMIN = [
    [
      '/preflight',
      async (req, res, url, relative) => {
        if (relative !== '/preflight' || req.method !== 'GET') throw adminEndpointNotFound();
        const scenario = url.searchParams.get('requires')
          ? scenarioSettings({
              id: url.searchParams.get('scenario') ?? 'request',
              requires: url.searchParams.getAll('requires'),
            })
          : null;
        return json(res, 200, await preflight({ scenario, strict: queryFlag(url.searchParams, 'strict') }));
      },
    ],
    ['/session', (req, res, url) => sessionApi(req, res, url)],
    // GET /_sim/api/model-driven/offline: every staff session's mobile offline summary (model-driven/offline.mjs).
    [
      '/model-driven/offline',
      (req, res, url, relative) => {
        if (relative !== '/model-driven/offline' || req.method !== 'GET') throw adminEndpointNotFound();
        return json(res, 200, { items: modelDrivenHandler.offlineSessions() });
      },
    ],
    [
      '/local-resources',
      (req, res, url, relative) => {
        if (relative !== '/local-resources' || req.method !== 'GET') throw adminEndpointNotFound();
        const sourceRoots = [...new Set((portalGroup?.sourceFolders ?? [sourceFolders]).flatMap((read) => read()))];
        return json(res, 200, { entries: localResources.status(), ...localResources.blocked(), sourceRoots });
      },
    ],
    ...[
      '/page-resources',
      '/page-provenance',
      '/verification-witness',
      '/operations',
      '/persona-runtimes',
      '/personas',
      '/scenarios',
      '/state',
      '/diagnostics',
      '/page-coverage',
      '/requests',
      '/audit',
      '/logs',
      '/render-sources',
      '/activity',
      '/shutdown',
      '/persona-catalog',
      '/reference',
      ...ENVIRONMENT_ROUTES,
      ...TIME_ROUTES,
      ...SCENE_ROUTES,
      ...PACK_STATE_ROUTES,
      '/experiments',
      '/portal-settings',
      '/portal-snippets',
      '/portal-roles',
      '/portal-access-rules',
      '/config',
      '/assets',
      '/live',
      '/reset',
      '/reload',
      '/mappings',
      '/plugins',
      '/permissions',
      '/endpoints',
      '/presets',
    ].map((prefix) => [prefix, portalAdmin]),
  ];
  if (localAccountsEnabled) PORTAL_ADMIN.push([localAccountMailboxPath, localAccountMailbox]);
  const adminRoutes = simApiRoutes(
    DASHBOARD_ROUTES,
    SCENE_ROUTES,
    PACK_ROUTES,
    PACK_STATE_ROUTES,
    MESSAGING_ROUTES,
    FLOW_ROUTES,
    TRACE_ROUTES,
    coreAdmin.routes,
    ['/openapi.json', ...PORTAL_ADMIN.map(([prefix]) => prefix)],
  );
  const adminApi = createAdminApi({
    host: 'power-pages',
    version: toolkitPackage.version,
    json,
    tokens: () => [adminToken, appsToken],
    localAccounts: localAccountsEnabled,
  });
  // The /state payload with its verification evidence re-read (evidence/latest/report.json) and the implementation
  // fingerprints recomputed: browser adapters and admin assets are read on demand, so a startup-only digest cannot detect
  // their edits during a comparison against this process.
  const evidenceState = async (summary) => {
    if (evidenceDir)
      try {
        evidence = JSON.parse(await fs.readFile(path.join(evidenceDir, 'report.json'), 'utf8'));
      } catch {
        evidence = null;
      }
    const current = exposedState({ summary });
    Object.assign(
      current.status,
      implementationEvidence(implementationFingerprint, await currentImplementationFingerprint()),
    );
    return current;
  };
  // GET /_sim/api/logs?since=&limit=&type=&traceId= (D-M-4): retained log lines, oldest first.
  const logHistory = (query) =>
    logPage(logLines, query, { retain: logRetain, latest: logSequence, dropped: logDropped });
  // GET /_sim/api/render-sources?refs= (D-M-4): render-template sourceRefIds resolved to their exported file and line.
  const renderSources = (refs) => resolveRenderSources(renderer.sourceIndex(), refs, portal.sourceDir ?? null);
  // GET /_sim/api/activity/export?<trace filters>&format=bundle (D-M-4): one NDJSON bundle of the matching activities and
  // what is correlated with them.
  const activityExport = (query, res) =>
    writeActivityBundle(res, query, {
      traces,
      audit,
      logs: () => logLines,
      diagnostics: () => allDiagnostics(config(), { earlier: true }),
      evidence: async () => {
        const current = await evidenceState(true);
        return observedEvidence(evidence, current);
      },
      runtime: () => ({
        origin: localOrigin,
        host: 'power-pages',
        revision,
        storeRevision: store.revision,
        sourceFingerprint: fingerprint,
        implementationFingerprint,
        traceSettings: traces.settings(),
      }),
    });
  async function admin(req, res, url) {
    mirrorHead(req);
    if (await messaging(req, res, url)) return;
    if (await coreAdmin(req, res, url)) return;
    const relative = url.pathname.slice('/__sim/api'.length);
    const entry = PORTAL_ADMIN.find(([prefix]) => relative === prefix || relative.startsWith(prefix + '/'));
    if (!entry) throw adminEndpointNotFound();
    return entry[1](req, res, url, relative);
  }
  /* NOSONAR */ async function portalAdmin(req, res, url, relative) {
    const method = req.method;
    if (method === 'GET' && relative === '/page-provenance') {
      const entry = renderProofs.get(url.searchParams.get('proof')) ?? scriptProofs.get(url.searchParams.get('proof'));
      if (!entry || req.headers['x-paqvilo-provenance-access'] !== entry.access)
        throw error('Document provenance is unavailable or retired.', 404);
      return json(res, 200, entry.proof);
    }
    if (method === 'GET' && relative === '/page-resources') {
      const route = url.searchParams.get('path') ?? '/';
      if (!route.startsWith('/') || route.startsWith('//') || route.includes('\\'))
        throw error('A portal-relative page path is required.');
      const target = requestTargetUrl(route, localOrigin);
      const identity = inspectionIdentity(req, target);
      target.pathname = target.pathname.replace(/\/{2,}/g, '/');
      const language = requestLocale(req, target, null, identity);
      const report = inspectRoute(route, identity, { language, previewCookie: requestPublishingPreview(req) });
      // view=summary: what a tool needs on every navigation; the full report stays on request.
      if (url.searchParams.get('view') === 'summary') {
        return json(res, 200, inspectionSummary(report));
      }
      // The static report is cached; the observed render is read per request and added to a copy.
      return json(res, 200, withObservedRender(report, observedPageRender(req, report, identity)));
    }
    if (method === 'GET' && relative === '/verification-witness') {
      if (
        [...url.searchParams.keys()].some((key) => key !== 'tables') ||
        url.searchParams.getAll('tables').length !== 1
      )
        throw error(
          'Select explicit logical fixture tables with one tables query parameter.',
          400,
          'InvalidVerificationSelection',
          'tables',
        );
      const selectedTables = url.searchParams.get('tables').split(',');
      const auth = requestAuth(req, new URL('/', url));
      const witness = await trace.run({ ...trace.getStore(), auth, localOnly: true }, () =>
        store.readOperation(async () => {
          verificationTableSelection(selectedTables, store.state);
          const start = { revision, fingerprint, portal };
          const [currentSource, currentImplementation] = await Promise.all([
            calculateFingerprint(),
            currentImplementationFingerprint(),
          ]);
          if (start.revision !== revision || start.fingerprint !== fingerprint || start.portal !== portal)
            throw error(
              'Runtime source changed while capturing verification evidence.',
              409,
              'VerificationSourceDrift',
            );
          return verificationWitness({
            state: store.state,
            tables: selectedTables,
            identity: currentIdentity(),
            portal,
            runtime: {
              origin: localOrigin,
              instanceId: verificationRuntimeId,
              revision,
              storeRevision: store.revision,
              loadedSourceFingerprint: fingerprint,
              currentSourceFingerprint: currentSource,
              loadedImplementationFingerprint: implementationFingerprint,
              currentImplementationFingerprint: currentImplementation,
            },
          });
        }),
      );
      return json(res, 200, witness);
    }
    if (method === 'GET' && relative === '/operations') return json(res, 200, { items: operations() });
    if (method === 'GET' && relative === '/persona-runtimes') return json(res, 200, personaRuntimes.list());
    if (method === 'GET' && relative === '/personas') return json(res, 200, personasFor(req, url.searchParams));
    if (method === 'GET' && relative === '/scenarios') {
      const { scenarios, activeScenario } = simulatorSettings();
      return json(res, 200, {
        scenarios: Array.isArray(scenarios) ? scenarios : [],
        activeScenario: activeScenario ?? null,
      });
    }
    if (await environmentRoutes(req, res, url)) return;
    if (await timeRoutes(req, res, url)) return;
    if (await sceneRoutes(req, res, url)) return;
    if (await packStateRoutes(req, res, url)) return;
    if (method === 'GET' && relative === '/state/export') {
      // Credential material never leaves the runtime: password hashes and shared-link tokens are dropped and secrets keep
      // only hint and expiry.
      // Plain table rows stream in place under a read lease rather than from a second full copy.
      return store.exportState(
        (chunks) =>
          json(
            res,
            200,
            {},
            { 'content-disposition': 'attachment; filename="simulator-state.json"' },
            {
              chunks: measuredChunks(chunks, (bytes) => {
                if (bytes > STATE_IMPORT_LIMIT)
                  recordDiagnostic({
                    severity: 'warning',
                    code: 'STATE_EXPORT_TOO_LARGE',
                    message: `The exported state has ${Math.ceil(bytes / 1048576)} MiB; an import takes at most 256 MiB. ${STATE_COPY_ADVICE}`,
                  });
              }),
            },
          ),
        {
          adjust: (snapshot) => {
            if (snapshot.dataverse)
              snapshot.dataverse = {
                ...snapshot.dataverse,
                passwords: undefined,
                sharedLinks: withoutLinkTokens(snapshot.dataverse.sharedLinks),
                applications: (snapshot.dataverse.applications ?? []).map(({ secrets, ...app }) => ({
                  ...app,
                  secrets: (secrets ?? []).map(({ id, hint, expiresOn }) => ({ id, hint, expiresOn })),
                })),
              };
          },
          project: exactJsonItem,
          // File, note and attachment bytes that a storage provider holds go inline: the file is complete by itself.
          external: organization?.api.storageRouting?.openExport,
        },
      );
    }
    if (method === 'GET' && relative === '/state') {
      const current = await evidenceState(queryFlag(url.searchParams, 'summary'));
      current.status.solutionMetadata = {
        ...solutionMetadata.summary,
        data: solutionData.stats,
        roots: solutionRoots,
      };
      current.diagnostics.push(
        ...withStepVerdicts(
          organizationHost.sourceFindings(solutionMetadata.diagnostics),
          organizationHost.operations(),
        ).map((entry) => withSeverity(entry)),
      );
      const report = observedEvidence(evidence, current);
      return json(res, 200, {
        ...current,
        assets: cache?.manifest(),
        evidence: report
          ? {
              ...report,
              artifactUrls: {
                live: '/__sim/evidence/live.png',
                local: '/__sim/evidence/local.png',
                difference: '/__sim/evidence/difference.png',
              },
            }
          : null,
      });
    }
    if (method === 'GET' && relative === '/diagnostics') {
      // traceId (optional): the findings and portal requests of one trace (D-M-4). The answer keeps its two fields.
      const traceId = url.searchParams.get('traceId')?.trim();
      const answer = diagnosticsOfTrace(
        { diagnostics: allDiagnostics(config(), { earlier: Boolean(traceId) }), requests },
        traceId,
      );
      return json(res, 200, { diagnostics: answer.diagnostics, requests: answer.requests });
    }
    if (method === 'GET' && relative === '/logs') return json(res, 200, logHistory(url.searchParams));
    if (method === 'GET' && relative === '/render-sources')
      return json(res, 200, renderSources(url.searchParams.getAll('refs')));
    if (method === 'GET' && relative === '/activity/export') return activityExport(url.searchParams, res);
    if (method === 'GET' && relative === '/page-coverage') return json(res, 200, pageCoverage.report(portal));
    if (method === 'GET' && relative === '/requests') return json(res, 200, openRequests.report(requests));
    if (method === 'GET' && relative === '/audit') return json(res, 200, audit.list(url.searchParams));
    if (method === 'GET' && relative === '/audit/export')
      return json(res, 200, audit.export(url.searchParams), {
        'content-disposition': 'attachment; filename="simulator-audit.json"',
      });
    if (isWrite(method) && !sameToken(req.headers['x-sim-csrf'], adminToken))
      throw error('Missing simulator CSRF token.', 403);
    const operationRoute = /^\/operations(?:\/([^/]+))?$/.exec(relative);
    if (operationRoute && ['PATCH', 'DELETE'].includes(method))
      return changeBody(req, async (readBody) => {
        const host = {
          readBody,
          operations,
          store,
          initial: config,
          fail: error,
          // The host prepares a CLR runtime this choice selects before the choice is stored, and closes one it no longer
          // selects. The operation-key delta is a transaction on the live state: it queues with committed asynchronous
          // jobs, so their writes are kept and neither side conflicts (a whole-state replacement lost that race to a job's
          // several commits).
          apply: (next, commit) =>
            organizationHost.applyOperationOverrides(effectiveOperations(next), async () => {
              await commit();
              notifyConfigurationReload();
            }),
        };
        if (!operationRoute[1]) return json(res, 200, await changeOperationOverrides(host));
        const key = decodeAdminIdentifier(operationRoute[1]);
        store.companionScope?.assertWritable('operations', [key]);
        return json(res, 200, await changeOperationOverride({ key, method, ...host }));
      });
    if (method === 'POST' && relative === '/shutdown') {
      void json(res, 202, { accepted: true, message: 'Mirage shutdown accepted.' });
      setImmediate(() => {
        // Until the start has returned, its caller cannot stop the runtime: closing it ends the start.
        if (ready && typeof onShutdown === 'function')
          Promise.resolve()
            .then(onShutdown)
            .catch(() => close());
        else void close();
      });
      return;
    }
    if (method === 'POST' && relative === '/audit/clear') return json(res, 200, audit.clear());
    if (
      (method === 'PUT' && relative === '/persona-catalog') ||
      (method === 'DELETE' && relative === '/persona-catalog')
    ) {
      const body = await jsonObjectBody(req);
      await change(() =>
        store.transact(() => {
          const state = store.state;
          const digest = createHash('sha256')
            .update(JSON.stringify(state.personaCatalog ?? null))
            .digest('hex');
          if (body?.expectedDigest !== digest)
            throw error('Persona catalogue changed. Reload before saving.', 409, 'PersonaCatalogConflict');
          if (method === 'DELETE') delete state.personaCatalog;
          else state.personaCatalog = validatePersonaCatalog(body.catalog, 'State');
        }),
      );
      return json(res, 200, personasPayload());
    }
    if (method === 'POST' && relative === '/personas/launch') {
      const { setCookie, ...result } = await launchPersona(await jsonObjectBody(req));
      return json(res, 200, result, { 'set-cookie': setCookie });
    }
    if (method === 'DELETE' && relative.startsWith('/persona-runtimes/'))
      return json(
        res,
        200,
        await personaRuntimes.stop(decodeAdminIdentifier(relative.slice('/persona-runtimes/'.length))),
      );
    if (method === 'POST' && relative === '/personas/select')
      return changeBody(req, async (readBody) => {
        const body = readBody();
        if (body.contactId !== null && (typeof body.contactId !== 'string' || !body.contactId.trim()))
          throw error('Select a local contact ID, or null for an anonymous visitor.');
        const contactId = body.contactId === null ? null : personaKey(body.contactId);
        await saveEdit((state) => {
          if (contactId && !activePersona(state, contactId))
            throw error('The selected persona must be an active local contact.', 404, 'PERSONA_CONTACT_UNAVAILABLE');
          state.simulator.identity = contactId
            ? { id: contactId, contactId, roleSource: 'memberships', roles: [] }
            : { id: null, roleSource: 'memberships', roles: [] };
          validateConfig(state.simulator);
        });
        return json(res, 200, personasPayload());
      });
    if (method === 'POST' && relative === '/personas')
      return changeBody(req, async (readBody) => {
        const body = readBody();
        const mapping = tableMapping('contact');
        if (!mapping) throw error('Map the contact table before creating personas.', 409, 'CONTACT_UNMAPPED');
        const text = (value, label, required = false) => {
          if (value === undefined || value === null || value === '') {
            if (required) throw error(`${label} is required.`);
            return null;
          }
          // eslint-disable-next-line no-control-regex -- This parser intentionally recognizes control bytes in untrusted text.
          if (typeof value !== 'string' || value.length > 200 || /[\u0000-\u001f]/.test(value))
            throw error(`${label} must be text of at most 200 characters.`);
          return value.trim();
        };
        const firstname = text(body.firstname, 'First name');
        const lastname = text(body.lastname, 'Last name', true);
        const email = text(body.emailaddress1, 'Email');
        const accountId = text(body.accountId, 'Account ID');
        const roleIds = Array.isArray(body.roleIds) ? body.roleIds.map(personaKey) : [];
        const known = new Set(personasPayload().webRoles.map((role) => role.id));
        const unknown = roleIds.filter((roleId) => !known.has(roleId));
        if (unknown.length) throw error(`Unknown exported web-role IDs: ${unknown.join(', ')}`);
        const contactId = store.ids.uuid();
        const values = {
          [mapping.idColumn]: contactId,
          ...(firstname ? { firstname } : {}),
          lastname,
          fullname: [firstname, lastname].filter(Boolean).join(' '),
          ...(email ? { emailaddress1: email } : {}),
          ...(accountId ? { parentcustomerid: { id: personaKey(accountId), logical_name: 'account' } } : {}),
        };
        const created = await store.create(mapping.logicalName, values, { admin: true });
        try {
          await saveEdit((state) => {
            grantContactRoles(
              portal,
              state,
              roleIds.map((roleId) => ({ contactId, roleId })),
            );
            if (body.select === true)
              state.simulator.identity = { id: contactId, contactId, roleSource: 'memberships', roles: [] };
            validateConfig(state.simulator);
          });
        } catch (cause) {
          await store.remove(mapping.logicalName, contactId, { admin: true }).catch(() => {});
          throw cause;
        }
        return json(res, 201, { contact: created, ...personasPayload() });
      });
    const scenarioRoute = /^\/scenarios(?:\/([^/]+))?(?:\/(apply))?$/.exec(relative);
    if (scenarioRoute && method !== 'GET') {
      const id = scenarioRoute[1] && decodeAdminIdentifier(scenarioRoute[1]);
      /* NOSONAR: one routine on shared state */ return changeBody(req, async (readBody) => {
        const stored = simulatorSettings().scenarios;
        const scenarios = Array.isArray(stored) ? cloneStateData(stored) : [];
        if (scenarioRoute[2] === 'apply' && method === 'POST') {
          const scenario = scenarios.find((item) => item.id === id);
          if (!scenario) throw error('Scenario not found.', 404);
          if (scenario.preset)
            await applySelectedPreset(scenario.preset, scenarioAdjustment(scenario), {
              via: 'scenario',
              returnState: false,
            });
          else await saveEdit(scenarioAdjustment(scenario));
          return json(res, 200, statusPayload());
        }
        if (
          !['POST', 'PATCH', 'DELETE'].includes(method) ||
          scenarioRoute[2] ||
          (method === 'POST' && id) ||
          (method !== 'POST' && !id)
        )
          throw error('Unsupported scenario operation.', 405);
        const index = scenarios.findIndex((item) => item.id === id);
        const next = [...scenarios];
        if (method === 'DELETE') {
          if (index < 0) throw error('Scenario not found.', 404);
          next.splice(index, 1);
        } else {
          const body = readBody();
          const value = validateScenario(method === 'PATCH' ? { ...scenarios[index], ...body, id } : body);
          if (method === 'POST' && scenarios.some((item) => item.id === value.id))
            throw error('Scenario already exists.', 409);
          if (method === 'PATCH' && index < 0) throw error('Scenario not found.', 404);
          if (
            value.preset &&
            !listPresets({ state: store.state, library: generatedPresets }).some((preset) => preset.id === value.preset)
          )
            throw error(`Unknown preset: ${value.preset}`, 400, 'SCENARIO_PRESET_UNKNOWN');
          if (method === 'POST') next.push(value);
          else next[index] = value;
        }
        // Scenario definitions do not change rendered output: persist without reloading pages. Only administration
        // changes write them, and those wait for each other in the change queue.
        await store.transact(() => {
          store.state.simulator ??= config();
          store.state.simulator.scenarios = next;
        });
        return json(res, method === 'POST' ? 201 : 200, {
          scenarios: next,
          activeScenario: simulatorSettings().activeScenario ?? null,
        });
      });
    }
    if (method === 'POST' && relative === '/environment/reference')
      return changeBody(req, async (readBody) => {
        const { origin } = readBody();
        if (typeof origin !== 'string') throw error('Provide the reference origin to use for live routing.');
        await saveEdit((state) => {
          state.simulator.live = { ...state.simulator.live, origin };
          validateConfig(state.simulator);
        });
        return json(res, 200, { live: live.status() });
      });
    if (method === 'POST' && (relative === '/reference/enrich/validate' || relative === '/reference/enrich')) {
      const body = await jsonObjectBody(req);
      if (relative.endsWith('/validate')) {
        // Run the importer's own plan validation, stopping before the first reference read.
        const stop = Symbol('validated');
        try {
          await enrichReference({
            store,
            origin: live.origin,
            plan: body.plan,
            bridge: {
              fetchXml: async () => {
                throw stop;
              },
            },
          });
        } catch (cause) {
          if (cause !== stop) throw error(cause.message, cause.status ?? 400, cause.code ?? 'ENRICHMENT_PLAN_INVALID');
        }
        return json(res, 200, {
          valid: true,
          entries: body.plan.map((entry) => {
            const mapping = store.resolveMapping(entry.entity);
            return {
              entity: mapping.logicalName,
              idColumn: mapping.idColumn,
              mode: entry.mode ?? 'merge',
              pageSize: entry.pageSize ?? 5000,
              maxPages: entry.maxPages ?? 10,
            };
          }),
          live: live.status(),
        });
      }
      if (!live.status().connected || !live.origin)
        throw error(
          'Connect the intended reference browser and select its origin before running an enrichment plan.',
          409,
          'LIVE_NOT_CONNECTED',
        );
      return change(async () => {
        const runtimeStore = {
          resolveMapping: (entity) => store.resolveMapping(entity),
          // The plan writes this snapshot back; paged tables stay forked pages.
          snapshot: (projection) => store.snapshot(projection, { forkTables: true }),
          snapshotDigest: () => store.snapshotDigest(),
          replaceState: async (state, { expectedSnapshot, expectedDigest } = {}) => {
            if (expectedDigest !== undefined && store.snapshotDigest() !== expectedDigest)
              throw error(
                'Local state changed during reference reads; enrichment was not applied.',
                409,
                'StateConflict',
              );
            if (
              expectedSnapshot !== undefined &&
              JSON.stringify(store.snapshot(undefined, { forkTables: true })) !== expectedSnapshot
            )
              throw error(
                'Local state changed during reference reads; enrichment was not applied.',
                409,
                'StateConflict',
              );
            await saveState(state);
          },
        };
        const report = await enrichReference({
          store: runtimeStore,
          origin: live.origin,
          plan: body.plan,
          bridge: live,
        });
        return json(res, 200, report);
      });
    }
    if (method === 'POST' && relative === '/state/import') {
      const read = async () => {
        const body = await largeJsonBody(req);
        // Objects that an earlier reset or import no longer needs go first, so the answer counts what is missing.
        await organization?.api.storageRouting?.settle();
        return body;
      };
      return changeWithBody(change, read, async (readBody) => {
        const imported = readBody();
        if (!imported || typeof imported !== 'object' || Array.isArray(imported))
          throw error('State import must be a simulator state object.');
        assertStateSections(imported);
        assertStatePermissions(imported);
        for (const permissions of statePermissionLists(imported)) refuseContradictingRoles(permissions, 'the state');
        // Saved scenario definitions are workspace tooling and survive a state import.
        const scenarios = simulatorSettings().scenarios;
        const next = imported;
        next.simulator = {
          mode: 'local',
          pageMode: 'local',
          identity: { roles: [] },
          endpoints: [],
          ...next.simulator,
        };
        if (Array.isArray(scenarios) && !Array.isArray(next.simulator.scenarios))
          next.simulator.scenarios = cloneStateData(scenarios);
        validateConfig(next.simulator);
        // As in /reset: an imported state may lack the Dataverse section or a part of it, whether the Dataverse API is on
        // or not, and the security rows must be seeded again.
        await serverTime.replacing(({ settle }) => {
          const complete = async () => {
            await organization?.seedAgain();
            await settle();
          };
          return saveState(next, { owned: true, complete });
        });
        const storageRouting = organization?.api.storageRouting;
        if (dataverse) await organization.expireChanges();
        else await storageRouting?.verify();
        // Keys of a state without the bytes, such as a copied state file, whose objects this runtime does not have.
        const missingObjects = storageRouting?.missingObjects();
        return json(res, 200, {
          imported: true,
          revision,
          tableCounts: store.tableCounts(),
          ...(missingObjects ? { missingObjects } : {}),
        });
      });
    }
    const experimentRoute = /^\/experiments(?:\/([^/]+)(\/apply)?)?$/.exec(relative);
    if (experimentRoute) {
      const id = experimentRoute[1] && experimentId(decodeAdminIdentifier(experimentRoute[1]));
      if (method === 'GET' && !experimentRoute[2]) {
        const presets = experimentPresets(
            store.snapshot({ sections: ['simulator'] }),
            sourcePortal,
            packConfigurations.presets,
          ),
          item = id ? presets.find((p) => p.id === id) : presets;
        if (!item) throw error('Experiment not found.', 404);
        return json(res, 200, item);
      }
      const presetsOf = (state) => experimentPresets(state, sourcePortal, packConfigurations.presets);
      return changeBody(req, async (readBody) => {
        if (method === 'POST' && experimentRoute[2]) {
          const settings = ({ simulator }) => {
            const overrides = simulator?.portalOverrides ?? {};
            return structuredClone([
              simulator?.platformOverrides ?? {},
              { ...overrides, settings: overrides.settings ?? {}, snippets: overrides.snippets ?? {} },
            ]);
          };
          const apply = (state) => {
            const existing = presetsOf(state).find((preset) => preset.id === id);
            if (!existing) throw error('Experiment not found.', 404);
            state.simulator = applyExperiment({ simulator: state.simulator }, existing).simulator;
          };
          const next = { simulator: config() };
          apply(next);
          await saveEdit(apply, { reload: !isDeepStrictEqual(settings(store.state), settings(next)) });
          return json(res, 200, { applied: id });
        }
        if (method === 'POST' && !id) {
          const p = validateExperiment(readBody());
          await saveEdit(
            (state) => {
              if (presetsOf(state).some((preset) => preset.id === p.id))
                throw error('Experiment ID already exists.', 409);
              state.simulator.experimentPresets ??= {};
              if (Object.keys(state.simulator.experimentPresets).length >= 100)
                throw error('Experiment preset limit reached.', 413);
              state.simulator.experimentPresets[p.id] = structuredClone(p);
            },
            { reload: false },
          );
          return json(res, 201, p);
        }
        if (method === 'DELETE' && id && !experimentRoute[2]) {
          await saveEdit(
            (state) => {
              if (!Object.hasOwn(state.simulator.experimentPresets ?? {}, id)) {
                const existing = presetsOf(state).find((preset) => preset.id === id);
                if (!existing) throw error('Experiment not found.', 404);
                if (existing.builtin || existing.readOnly)
                  throw error('Built-in and pack configuration presets cannot be deleted.', 403);
              }
              delete state.simulator.experimentPresets?.[id];
            },
            { reload: false },
          );
          return json(res, 200, { deleted: id });
        }
        throw error('Unsupported experiment operation.', 405);
      });
    }
    const portalEntry = /^\/(portal-settings|portal-snippets|portal-roles|portal-access-rules)(?:\/(.+))?$/.exec(
      relative,
    );
    if (portalEntry) {
      const section =
        { 'portal-settings': 'settings', 'portal-roles': 'roles', 'portal-access-rules': 'accessRules' }[
          portalEntry[1]
        ] ?? 'snippets';
      const rawName = portalEntry[2] && decodeAdminIdentifier(portalEntry[2]);
      const name = section === 'accessRules' && rawName ? personaKey(rawName) : rawName;
      const items = (overrides = config().portalOverrides) => portalOverrideEntries(sourcePortal, overrides, section);
      // Site settings and content snippets are one value in every letter case; roles and rules are found by their ID.
      const anyCase = ['settings', 'snippets'].includes(section);
      const itemOf = (id, overrides) =>
        anyCase ? findPortalValue(items(overrides), id) : items(overrides).find((entry) => entry.id === id);
      if (method === 'GET') {
        const item = name ? itemOf(name) : items();
        if (!item) throw error('Portal value not found.', 404);
        return json(res, 200, item);
      }
      if (!['POST', 'PATCH', 'DELETE'].includes(method)) throw error('Unsupported portal value operation.', 405);
      return changeBody(req, async (readBody) => {
        const body = readBody();
        const generatedKey = () => {
          if (section === 'roles') return body?.id ?? store.ids.uuid();
          if (section === 'accessRules') return personaKey(body?.id ?? store.ids.uuid());
          return body?.name;
        };
        const requested = name ?? generatedKey();
        const existing = itemOf(requested);
        const key = existing?.id ?? requested;
        if (section === 'accessRules' && body?.value) {
          // Rules must target exported pages and effective web roles of this portal.
          const value = body.value;
          if (typeof value.webPageId === 'string') value.webPageId = personaKey(value.webPageId);
          if (Array.isArray(value.roleIds)) value.roleIds = value.roleIds.map(personaKey);
          if (!portal.pages.some((page) => page.id === value.webPageId))
            throw error('Page access rules must target an exported web page ID.');
          const roleIds = new Set(
            portal.records.filter((record) => record.kind === 'webrole').map((record) => personaKey(record.id)),
          );
          const unknown = (value.roleIds ?? []).filter((roleId) => !roleIds.has(roleId));
          if (unknown.length) throw error(`Unknown web-role IDs: ${unknown.join(', ')}`);
        }
        await saveEdit((state) => {
          state.simulator.portalOverrides ??= {};
          delete state.simulator.activeExperiment;
          const entries = (state.simulator.portalOverrides[section] ??= {});
          if (method === 'DELETE') {
            const removed = anyCase
              ? removePortalValue(entries, key)
              : Object.hasOwn(entries, key) && delete entries[key];
            if (!removed) throw error('Local override not found.', 404);
            return;
          }
          const current = itemOf(key, state.simulator.portalOverrides);
          if (method === 'POST' && current && !current.deleted) throw error('Portal value already exists.', 409);
          if (method === 'PATCH' && !current) throw error('Portal value not found.', 404);
          if (typeof key !== 'string') throw error('Portal values require a name.');
          // Validate on a fresh dictionary before assigning untrusted identifiers.
          validatePortalOverrides({ [section]: Object.fromEntries([[key, body?.value]]) });
          if (anyCase) removePortalValue(entries, key);
          Object.defineProperty(entries, key, {
            value: structuredClone(body.value),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        });
        return json(res, method === 'POST' ? 201 : 200, itemOf(key) ?? { reset: key });
      });
    }
    if (relative === '/config' && method === 'PATCH')
      return changeBody(req, async (readBody) => {
        const patch = readBody();
        const applied = Object.keys(patch);
        store.companionScope?.assertWritable('config', applied);
        const applyOutbound = organizationHost.stagePluginOutbound(patch, error);
        if (applyOutbound) {
          delete patch.pluginOutbound;
          if (!Object.keys(patch).length) {
            applyOutbound();
            return stateResponse(req, res, stateReceipt({ applied }));
          }
        }
        const roleEdit = contactRoleChange(patch);
        const state = store.snapshot(undefined, { forkTables: true });
        const allowed = new Set([
          'mode',
          'pageMode',
          'identity',
          'live',
          'componentSchemas',
          'externalAssets',
          'externalFrameOrigins',
          'confinePortalPages',
          'permissionMode',
          'shellProfile',
          'contactRoles',
          'permissionSource',
          'portalOverrides',
          'platformOverrides',
          'operations',
        ]);
        for (const key of Object.keys(patch))
          if (!allowed.has(key)) throw error(`Unknown configuration field: ${key}${expectedKeys(allowed)}`);
        // Live writes need the runtime flag; the /_sim switch alone never enables them.
        if (patch.live?.allowWrites === true && !allowLiveWrites)
          throw error(
            'Live writes are disabled for this runtime: start the Mirage with --allow-live-writes (mirage dev and start pass it through) before allowing create, update or delete requests to the live environment.',
            403,
            'LIVE_WRITES_DISABLED',
          );
        const { permissionMode } = patch;
        delete patch.permissionMode;
        if (patch.contactRoles != null) validateContactRoles(patch.contactRoles);
        // The change as a function of a state: checked on this snapshot, applied again to the live state when it
        // commits (persistState rebase), so a job's commit in between is kept.
        const configure = (target) => {
          if (roleEdit) applyContactRoleChange(portal, target, roleEdit);
          if (permissionMode) target.settings.permissionMode = permissionMode;
          if (patch.contactRoles !== undefined)
            configureContactRoles(portal, target, structuredClone(patch.contactRoles ?? []));
          target.simulator = {
            ...target.simulator,
            ...structuredClone(patch),
            ...(['confinePortalPages', 'externalAssets', 'externalFrameOrigins'].some((key) =>
              Object.hasOwn(patch, key),
            )
              ? { contentPolicySource: 'runtime state' }
              : {}),
            live: { ...config(target.simulator).live, ...structuredClone(patch.live) },
          };
          if (patch.platformOverrides || patch.portalOverrides) delete target.simulator.activeExperiment;
        };
        configure(state);
        validateConfig(state.simulator);
        if (
          (patch.contactRoles || patch.identity?.roleSource === 'memberships') &&
          !validPersonaConfiguration(portal, state)
        )
          throw error(
            'Contact memberships must reference active local contacts and exported web roles.',
            400,
            'PERSONA_CONFIGURATION_INVALID',
          );
        // An operations map is refused like PATCH /_sim/api/operations/<key>; saveState applies it.
        if (Object.hasOwn(patch, 'operations'))
          checkOperationOverrides(patch.operations, operations, error, { clock: store.clock });
        await saveState(state, { rebase: configure });
        applyOutbound?.();
        void stateResponse(req, res, stateReceipt({ applied }));
      });
    if (relative === '/assets/capture' && method === 'POST') {
      if (!cache) throw error('Asset capture requires a persisted simulator state directory.', 409);
      const body = await jsonObjectBody(req);
      if (
        !Array.isArray(body.paths) ||
        !body.paths.length ||
        body.paths.length > 100 ||
        body.paths.some((p) => typeof p !== 'string')
      )
        throw error('Provide between 1 and 100 explicit static path strings.');
      const publicPaths = body.paths.filter((p) => p.startsWith('/resource/powerappsportal/'));
      const portalPaths = body.paths.filter((p) => !publicPaths.includes(p));
      const outputs = [];
      if (portalPaths.length) outputs.push(await cache.capture(portalPaths, live));
      if (publicPaths.length)
        outputs.push(
          await cache.capturePublic(publicPaths, {
            portalOrigin: live.origin,
            recursive: true,
          }),
        );
      return json(res, 200, {
        captured: outputs.flatMap((o) => o.captured),
        failures: outputs.flatMap((o) => o.failures),
      });
    }
    if (relative === '/assets/capture-snippet-composition' && method === 'POST')
      return changeBody(req, async (readBody) => {
        const body = readBody();
        if ([body.path, body.parentName, body.childName].some((value) => typeof value !== 'string' || !value.trim()))
          throw error('Provide a portal page path and both exported snippet names.');
        const report = await captureObservedSnippetComposition(live, {
          portal,
          path: body.path,
          parentName: body.parentName,
          childName: body.childName,
        });
        await saveEdit((state) => {
          const profile = { ...state.simulator.shellProfile };
          profile.snippetCompositions = [
            ...(Array.isArray(profile.snippetCompositions) ? profile.snippetCompositions : []).filter(
              (item) => item.parentName !== report.profile.parentName,
            ),
            report.profile,
          ];
          state.simulator = { ...state.simulator, shellProfile: profile };
        });
        for (const diagnostic of report.diagnostics) recordDiagnostic(diagnostic);
        return json(res, 200, { ...report, applied: true });
      });
    if (relative === '/assets/capture-stylesheets' && method === 'POST')
      return changeBody(req, async (readBody) => {
        const body = readBody();
        const report = await captureObservedStylesheets(cache, live, {
          portal,
          paths: body.paths,
        });
        if (!report.complete) return json(res, 409, { ...report, applied: false });
        const selected = new Set(report.baselines.map((item) => item.path));
        await saveEdit((state) => {
          const profile = { ...state.simulator.shellProfile };
          profile.observedStylesheets = [
            ...(Array.isArray(profile.observedStylesheets) ? profile.observedStylesheets : []).filter(
              (item) => !selected.has(item.path),
            ),
            ...report.baselines,
          ];
          state.simulator = { ...state.simulator, shellProfile: profile };
        });
        for (const diagnostic of report.diagnostics) recordDiagnostic(diagnostic);
        return json(res, 200, { ...report, applied: true });
      });
    if (relative === '/assets/capture-shell' && method === 'POST')
      return changeBody(req, async (readBody) => {
        if (!cache) throw error('Asset capture requires a persisted simulator state directory.', 409);
        const body = readBody();
        if (typeof body.path !== 'string') throw error('Provide the portal page path to capture.');
        if (body.managedControlPath !== undefined && typeof body.managedControlPath !== 'string')
          throw error('Managed control page path must be a string.');
        if (body.richText !== undefined && typeof body.richText !== 'boolean') throw error('richText must be boolean.');
        if (body.shell !== undefined && typeof body.shell !== 'boolean') throw error('shell must be boolean.');
        if (body.shell === false && body.richText === false)
          throw error('Nothing to capture without shell and richText.');
        const report = await cache.transaction(
          async (capturedCache) => {
            let observedHtml;
            const report =
              body.shell === false
                ? { ready: true, complete: true, shellProfile: {} }
                : await capturePortalShell(capturedCache, live, {
                    path: body.path,
                    portal,
                    onObservedHtml: (html) => {
                      observedHtml = html;
                    },
                  });
            if (!report.ready) return report;
            const richText =
              body.richText === false
                ? {
                    required: false,
                    skipped: 'DISABLED',
                    complete: true,
                    nativeReady: false,
                    managedControls: {},
                    diagnostics: [],
                  }
                : await captureRichTextAssets(capturedCache, live, {
                    schemas: {
                      ...solutionMetadata.componentSchemas,
                      ...config().componentSchemas,
                    },
                    portal,
                    metadata: solutionMetadata,
                    html: observedHtml,
                    managedControls: config().managedControls ?? config().shellProfile?.managedControls,
                    managedControlPath: body.managedControlPath,
                    captureConfigurations: true,
                  });
            if (Object.keys(richText.managedControls).length)
              report.shellProfile.managedControls = richText.managedControls;
            if (richText.configurationBaselines?.length)
              report.shellProfile.richTextConfigurations = richText.configurationBaselines;
            report.richText = richText;
            if (richText.required)
              report.shellProfile.richTextReadiness = {
                nativeReady: richText.nativeReady === true,
                editorReady: richText.editorReady === true,
                capturedAt: new Date().toISOString(),
                origin: live.origin,
                ...(richText.nativeMissingCrmIconFont ? { nativeMissingCrmIconFont: true } : {}),
              };
            report.complete = report.complete && richText.complete;
            report.shellProfile =
              body.shell === false
                ? { ...structuredClone(config().shellProfile), ...report.shellProfile }
                : mergeShellProfile(config().shellProfile, report.shellProfile, { pagePath: body.path });
            return report;
          },
          {
            accept: (report) => report.ready,
            publish: (report) =>
              saveEdit((state) => {
                state.simulator = { ...state.simulator, shellProfile: structuredClone(report.shellProfile) };
              }),
          },
        );
        if (!report.ready) return json(res, 409, { ...report, applied: false });
        return json(res, report.complete ? 200 : 207, {
          ...report,
          applied: true,
        });
      });
    if (relative === '/live/connect' && method === 'POST') {
      const body = await jsonObjectBody(req);
      return json(res, 200, await live.connect(body.cdpUrl));
    }
    if (relative === '/live/disconnect' && method === 'POST') {
      await live.close();
      return json(res, 200, live.status());
    }
    if (relative === '/reset' && method === 'POST') {
      // It drops what a request that waits for a row would write, so that request is answered at once. The change queue
      // can hold such requests, so this does not wait for its turn there.
      const admitRowWaits = store.refuseRowWaits(() =>
        error('The local state is being reset: the change is not saved.', 409, 'StateReset'),
      );
      return change(async () => {
        const blobAccounts = blobAccountsOf(store.state);
        await resetState({ keepCaptures: queryFlag(url.searchParams, 'keepCaptures') });
        localCaptcha?.clear();
        localAccounts.clear();
        await organization?.expireChanges();
        await organizationHost.providers.resetBlobs(blobAccounts);
        void stateResponse(req, res, stateReceipt());
      }).finally(admitRowWaits);
    }
    if (relative === '/reload' && method === 'POST') {
      await reload();
      return stateResponse(req, res, stateReceipt());
    }
    const collection = /^\/(mappings|plugins|permissions|endpoints|presets)(?:\/([^/]+))?(?:\/(apply))?$/.exec(
      relative,
    );
    if (collection) {
      const [, kind, rawId, action] = collection;
      const id = rawId && decodeAdminIdentifier(rawId);
      if (method === 'GET') {
        if (kind === 'presets' && id) {
          const preset = resolvePreset(store.snapshot({ sections: ['presets', 'mappings'] }), id, generatedPresets);
          if (!preset) throw error('Configuration item not found.', 404);
          return json(res, 200, { id, ...preset });
        }
        const items = configurationItems(kind);
        const item = id ? items.find((x) => x.id === id) : items;
        if (!item) throw error('Configuration item not found.', 404);
        return json(res, 200, item);
      }
      /* NOSONAR: one routine on shared state */ return changeBody(req, async (readBody) => {
        if (action === 'apply' && kind === 'presets' && method === 'POST')
          return applyPresetRequest(req, res, url, { id, body: readBody() });
        const pluginPatch = kind === 'plugins' && !id && method === 'PATCH' ? readBody() : null;
        if (pluginPatch && (Object.hasOwn(pluginPatch, 'rules') || Object.hasOwn(pluginPatch, 'undo'))) {
          const result = await applyRuleBatch(store, pluginPatch, error);
          notifyConfigurationReload();
          return json(res, 200, result);
        }
        const body = readBody();
        const key = id ?? body?.id ?? body?.logicalName ?? store.ids.uuid();
        assertConfigurationIdentifier(key, error);
        if (kind === 'plugins') store.companionScope?.assertWritable('plugins', [key]);
        if (!['POST', 'PATCH', 'DELETE'].includes(method)) throw error('Unsupported configuration operation.', 405);
        // The edit as a function of a state: checked on this snapshot, applied again to the live state when it commits
        // (persistState rebase), so a record committed while the body arrived (an asynchronous job) is kept.
        const edit = (target) => {
          target.simulator ??= config();
          const request = { kind, key, method, body };
          if (kind === 'mappings' || kind === 'presets')
            editKeyedConfiguration(target, request, { generatedPresets, webRoles: organizationWebRoles() });
          else if (kind === 'permissions')
            editListedConfiguration(target, request, {
              source: permissionSourceOf(target),
              portal: permissionPortal(key),
              portals: organizationPortals(),
            });
          else editListedConfiguration(target, request);
        };
        if (kind === 'permissions') assertPermissionTable(body);
        await saveEdit(edit);
        void json(
          res,
          method === 'POST' ? 201 : 200,
          configurationItems(kind).find((x) => x.id === key) ?? otherWebsiteCopy(kind, key) ?? { deleted: key },
        );
      });
    }
    throw adminEndpointNotFound();
  }
  // The page shows the permissions of its own website, and an edit can name a copy of another one.
  const otherWebsiteCopy = (kind, key) =>
    kind === 'permissions' ? configuredRules(store.state).find((rule) => rule.id === key) : undefined;
  // The website whose export has the table permission: several portals of one organization share the local copies.
  const permissionPortal = (key) =>
    organizationPortals().find((site) =>
      site.records.some((record) => record.kind === 'tablepermission' && record.id === key),
    ) ?? portal;
  // A local table permission names a table of this runtime, or * for every table.
  const assertPermissionTable = (body) => {
    const entity = body?.entity;
    if (entity === undefined || entity === '*') return;
    try {
      store.resolveMapping(entity);
    } catch (error_) {
      throw Object.assign(error(`Unknown permission table ${JSON.stringify(entity)}.`, 400, 'UnknownEntity'), {
        parameter: 'entity',
        cause: error_,
      });
    }
  };
  // Site tables (lib/site-tables.mjs): read-only site components and web
  // role memberships derived from the export and local personas, rebuilt whenever
  // the portal or the store state object is replaced.
  // Registered on the store at load, so Liquid, FetchXML and Web API reads share them.
  // The site's active website language codes ($pages.languages.getAll; the same filter as liquid.mjs siteLanguages).
  const siteLanguageCodes = () =>
    (portal.websiteLanguages ?? [])
      .filter((language) => language.code && language.published !== false)
      .map((language) => language.code);
  // A permitted portal association stores the derived memberships (data.mjs storeSiteMembership): the intersect then
  // leaves the site tables, so whether local data holds it is part of the key.
  function siteTables() {
    const { portal } = sources();
    const cache = siteTables.cache,
      state = identityOf(store.state),
      stored = Object.hasOwn(store.state.tables ?? {}, contactRoleIntersection(portal).table);
    if (cache?.portal !== portal || cache?.state !== state || cache?.stored !== stored)
      siteTables.cache = { portal, state, stored, value: buildSiteTables(portal, store.state) };
    return siteTables.cache.value;
  }
  // Every server logic call answers in the hosted envelope (dec17-portal serverlogic-*, demo runs a and b):
  // { requestId, success: true, data, serverLogicName } on success; a failure carries error as a string: 404 "Server Logic
  // not found in Dataverse" for an unknown name, 400 "Exception occurred while processing this request" when the code
  // has no function for the method or throws, and a refused token sends the Web API's own 401 envelope as that string
  // without a requestId.
  // A hosted envelope also carries the site's X-Frame-Options and the gateway's request id, the envelope's requestId, and
  // Server-Timing, the response code alone for a write and with the correlation id for a GET (dec17-portal serverlogic-*,
  // demo runs a and b).
  const hostedEnvelope = (res, status, body, headers) =>
    json(
      res,
      status,
      body,
      {
        'x-frame-options': siteHeaders(operationPortal())['x-frame-options'],
        ...correlationHeaders(status, { method: res.req?.method, id: body.requestId }),
        ...headers,
      },
      {
        wireText: hostedLogicText(body),
      },
    );
  // The hosted envelope does not say why a call failed, so the reason is a finding with the name of the server logic.
  const reportServerLogicFailure = (cause, name, url) =>
    recordDiagnostic({
      code: cause.code ?? 'SERVER_LOGIC_FAILED',
      name,
      path: url.pathname,
      message: cause.message,
    });
  // A call without a name, for a server logic that the export does not have or has deactivated, or in live mode.
  const reportServerLogicMissing = (name, req, url) =>
    recordDiagnostic({
      ...(name
        ? serverLogicUnsupported(operationPortal(), name, req.method).diagnostic
        : { code: 'SERVER_LOGIC_NAME_MISSING', message: 'The request names no server logic.' }),
      path: url.pathname,
    });
  const hostedServerLogicCall = async (req, res, url, name) => {
    // Every hosted envelope was sent with these cache headers (dec17-portal serverlogic-*, demo runs a and b).
    const headers = {
      'x-sim-route': 'server-logic-local',
      'cache-control': 'no-cache, no-store, must-revalidate',
      expires: '-1',
      pragma: 'no-cache',
    };
    const record = operationPortal().serverLogics.find((item) => item.name.toLowerCase() === name.toLowerCase());
    const failure = (status, text, extra = {}) =>
      hostedEnvelope(
        res,
        status,
        { requestId: randomUUID(), success: false, serverLogicName: name || undefined, error: text, ...extra },
        headers,
      );
    if (!name || !record) {
      reportServerLogicMissing(name, req, url);
      return name
        ? failure(404, 'Server Logic not found in Dataverse')
        : failure(400, 'Exception occurred while processing this request');
    }
    // A local limit, no answer of a hosted site: in live mode the call is neither run nor forwarded.
    if (simulatorSettings().mode === 'live') {
      const { status, diagnostic } = serverLogicUnsupported(operationPortal(), name, req.method);
      reportServerLogicMissing(name, req, url);
      return failure(status, diagnostic.message);
    }
    // Not recorded for another method: Mirage refuses it.
    if (!SERVER_LOGIC_METHODS.has(req.method)) {
      const cause = error('This method cannot execute server logic.', 405);
      reportServerLogicFailure(cause, record.name, url);
      return failure(cause.status, cause.message);
    }
    if (isWrite(req.method)) {
      try {
        assertAntiForgeryToken(req.headers.__requestverificationtoken, headerToken(req), () => headerTokenRefusal(req));
      } catch (cause) {
        reportServerLogicFailure(cause, record.name, url);
        const deps = { ...webApiReadDeps(currentIdentity()), webApiErrorTemplates: registeredWebApiErrorTemplates };
        const answer = webApiErrorResponse(cause, webApiErrorOptions(req, url, deps));
        return hostedEnvelope(
          res,
          answer.status,
          { success: false, serverLogicName: name, error: JSON.stringify(answer.body) },
          headers,
        );
      }
    }
    let raw;
    try {
      raw = await executeServerLogic({
        name: record.name,
        method: req.method,
        body: isWrite(req.method) ? (await rawBody(req)).toString('utf8') : '',
        query: hostedLogicQuery(url.searchParams),
        requestUrl: url.href,
        requestHeaders: redactPayload(req.headers).value,
      });
    } catch (cause) {
      reportServerLogicFailure(cause, record.name, url);
      // A web role refusal has the recorded text (assertServerLogicRole). A local placeholder, a disabled operation and a
      // site with server logic turned off keep their own answer: they are no exception of the code.
      if (cause.code === 'ServerLogicTimeout') return failure(400, cause.message);
      // So does the failure of a mock, whose status is configured.
      if ([403, 501, 503].includes(cause.status) || cause.code === 'LocalOperationMockFailure')
        return failure(cause.status, cause.message);
      return failure(400, 'Exception occurred while processing this request');
    }
    return hostedEnvelope(
      res,
      200,
      { requestId: randomUUID(), success: true, data: raw, serverLogicName: name },
      headers,
    );
  };
  const webApiReadDeps = (identity) => ({
    store,
    portalWriteRevision,
    portal: {
      ...portal,
      webApiViews: solutionMetadata.views,
      // The public Web API types columns from the Solution's own metadata (webApiPolicy's Solution-only rule).
      // A table that only a user mapping declares contributes no column types here, unlike modelMetadata()
      // which serves layouts and Liquid.
      webApiEntities: solutionMetadata.entities,
      webApiIdentity: identity,
    },
    identity,
    metadata: (logical) => solutionMetadata.entities?.[logical]?.fields,
  });
  const dataSummaryProvider = registerDataSummaryProvider(projectPacks);
  async function summarizePortalData(req, res, url, origin) {
    if (req.method !== 'POST') throw error('Data summarization requires POST.', 405);
    if (req.headers.origin && req.headers.origin !== origin) throw error('Cross-origin requests are not allowed.', 403);
    if (portalAiRequestRefused(req, res)) return;
    assertPortalToken(req.headers.__requestverificationtoken, headerToken(req));
    const request = await dataSummaryBody(req);
    const read = readPortalData(() => {
      if (simulatorSettings().mode === 'live') throw error('The data summarization provider requires local data.', 501);
      const session = trace.getStore()?.auth?.session;
      const identity = session?.contactId ? currentIdentity() : throughService(identityFor(null));
      // A recommendation continuation is bound to this browser: the sign-in session, else the anonymous visitor cookie.
      const visitor = session?.contactId
        ? `contact:${session.contactId}:${session.sessionId ?? ''}`
        : `visitor:${readVisitor(req.headers.cookie, visitorName()) ?? ''}`;
      return dataSummarySource(url, request, {
        ...webApiReadDeps(identity),
        origin,
        visitor,
        prefer: req.headers.prefer,
      });
    });
    // The site's answered refusals (400 90041003, 404 9004010D) carry the caching headers of an answer (F3 API-05d).
    const source = await read.catch((error_) => {
      if (error_?.status >= 400 && error_.status < 500) error_.responseHeaders = portalAiCacheHeaders();
      throw error_;
    });
    const answer = await summarizeData(dataSummaryProvider, source);
    return json(res, 200, answer, portalAiCacheHeaders());
  }
  async function api(req, res, url, { forceLocal = false } = {}) {
    const context = trace.getStore();
    if (context) {
      context.entity = /^\/_api\/(\w+)/.exec(url.pathname)?.[1];
      context.provider = forceLocal ? 'local' : simulatorSettings().mode;
    }
    if (!forceLocal && simulatorSettings().mode === 'live') return forward(req, res, url);
    // A request that waited while a reload published reads the site settings again: the old ones never answer under the
    // new table permissions. The check runs before the request reads or writes data.
    for (let attempt = 0; ; attempt++)
      try {
        return await localApi(req, res, url, context);
      } catch (error_) {
        if (error_?.code !== 'SourceRefreshConflict' || res.headersSent || attempt >= PAGE_SOURCE_RETRIES) throw error_;
      }
  }
  // Local portals Web API : routes, query options, annotations,
  // writes and the documented error envelope live in lib/webapi-handler.mjs.
  function localApi(req, res, url, context) {
    const identity = currentIdentity(),
      sourceEpoch = portalSourceEpoch;
    const requireSources = () => {
      if (sourceEpoch !== portalSourceEpoch)
        throw error('Portal sources changed while this request waited.', 409, 'SourceRefreshConflict');
    };
    const changeFromSources = (fn) => () => {
      requireSources();
      return fn();
    };
    return handleWebApi(req, res, url, {
      ...webApiReadDeps(identity),
      requireSources,
      attachmentBody: portalAttachmentReader(identity, organizationHost.attachmentBody),
      captureAttachmentBody: portalAttachmentReader(identity, organizationHost.captureAttachmentBody),
      webApiErrorTemplates: registeredWebApiErrorTemplates,
      csrf: headerToken(req),
      tokenRefusal: () => headerTokenRefusal(req),
      origin: url.origin,
      // Portal scripts address @odata.id targets on the live portal origin.
      origins: [url.origin, live.origin].filter(Boolean),
      // The organization's metadata service answers the code component EntityDefinitions read (portal-entity-definitions.mjs).
      entityMetadata: () => organization?.metadata ?? null,
      json: (target, status, value, headers = {}, options) => {
        const answered = { ...headers };
        appendApplicationSessionRenewal(req, target, answered, { anyCaching: true });
        return json(target, status, value, answered, options);
      },
      jsonBody,
      // A visitor's write commits beside a write whose CLR step waits for a service, as an organization request does.
      change: (fn) => store.runPluginCallback(changeFromSources(fn)) ?? change(changeFromSources(fn)),
      reportUncheckedRead: (entry) => recordDiagnostic({ path: url.pathname, ...entry }),
      onError: (cause, response) => {
        if (context) context.error = cause;
        recordDiagnostic({
          ...(cause.details?.permissionDiagnostic ?? { code: cause.code ?? 'RUNTIME_ERROR', message: cause.message }),
          path: url.pathname,
          status: response.status,
        });
      },
    });
  }
  async function forward(req, res, url) {
    const context = trace.getStore();
    if (context) context.provider = 'live';
    res.removeHeader(CORRECTIONS_HEADER); // The hosted site answers, which has no corrections.
    const body = isWrite(req.method) ? await rawBody(req) : undefined;
    const response = await live.request(url.pathname + url.search, {
      method: req.method,
      body,
      contentType: req.headers['content-type'] ?? 'application/octet-stream',
      prefer: req.headers.prefer,
      ifMatch: req.headers['if-match'],
      ifNoneMatch: req.headers['if-none-match'],
    });
    let bytes = response.body;
    const headers = response.headers;
    if (headers['content-type']?.includes('json'))
      try {
        const value = JSON.parse(bytes);
        let rowCount;
        if (Array.isArray(value?.value)) rowCount = value.value.length;
        else if (response.status < 400) rowCount = 1;
        res[auditResponse] = {
          rowCount,
          error: value?.error,
        };
      } catch {
        /* Non-JSON content follows the ordinary response or script path below. */
      }
    if (headers['content-type']?.includes('text/html'))
      bytes = Buffer.from(bytes.toString('utf8').replaceAll(live.origin, localOrigin));
    res.writeHead(response.status, { 'cache-control': 'no-store', ...headers });
    res.end(bytes);
  }
  // Local sign-in, sign-out and the session API (lib/auth-session.mjs; docs:
  // mirage/docs/sim-administration.md "Sign-in and sessions").
  const signInPersonas = () => personaReport().contacts.filter((contact) => contact.active);
  // Scene actors share the report for this revision. Keep the first active match for each normalized ID.
  const signInPersona = (contactId) => {
    const reports = personaReports();
    if (!reports.activeContacts) {
      const active = new Map();
      for (const contact of reports.focused.contacts) {
        if (!contact.active) continue;
        const key = personaKey(contact.contactId);
        if (!active.has(key)) active.set(key, contact);
      }
      reports.activeContacts = active;
    }
    return reports.activeContacts.get(personaKey(contactId));
  };
  const identityFor = (session) => trace.run({ auth: { identity: sessionIdentity(session) } }, currentIdentity);
  // A sign-in names its contact on the request's http root: the root's actor becomes the contact and a signIn event
  // records the provider (D-R3-12). Later requests of the browser carry the contact through the session cookie.
  const traceSignIn = (contactId, provider) => {
    const root = trace.getStore()?.traceSpan;
    if (!root?.enabled || !contactId) return;
    const who = identityFor({ contactId });
    const id = who?.contactId ?? who?.id ?? contactId;
    root.setActor({ kind: 'contact', id, name: contactDisplayName(who) ?? who?.name ?? null, roles: who?.roles });
    root.event('signIn', { message: `Signed in as ${id} (${provider})`, attributes: { provider, contactId: id } });
  };
  // The persona the runtime is configured with (runtime.signIn configuredPersona).
  const configuredIdentity = () => {
    const { contactId, id, roles, roleSource } = simulatorSettings().identity ?? {};
    return { contactId: contactId ?? id ?? null, roles: cloneStateData(roles), roleSource };
  };
  const describeSession = (session, extra = {}) => {
    const identity = identityFor(session);
    const persona = configuredIdentity();
    const configured = startupProfile?.defaultPersona
      ? (fullPersonaReport().personas.find((entry) => entry.default) ?? {})
      : persona;
    return {
      signedIn: Boolean(identity.contactId),
      contactId: identity.contactId ?? null,
      name: identity.name ?? null,
      roles: identity.roles ?? [],
      roleIds: identity.roleIds ?? [],
      roleSource: identity.roleSource ?? 'memberships',
      accountId: identity.accountId ?? null,
      defaultPersona: { contactId: configured.contactId ?? configured.id ?? null },
      configuredIdentity: persona,
      // The external provider that established this session (null for local sign-in).
      provider: identity.contactId ? (externalSignIn?.sessionProvider(session?.provider) ?? null) : null,
      identityProvider: externalSignIn?.status() ?? {
        available: false,
        reason: 'The local identity provider is not running.',
      },
      ...extra,
    };
  };
  const sendSession = (res, session, { allowSliding = true, ...extra } = {}) => {
    const header = authSessions.cookie(session, { allowSliding });
    const name = authSessions.name;
    const cookie = {
      name,
      value: chunkedCookieValue(parseCookies(cookieRequestHeader(header)), name),
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
    };
    return json(res, 200, describeSession(session, { ...extra, cookie }), { 'set-cookie': header });
  };
  const sessionRolesResponse = (res, auth, body) => {
    if (!auth.session?.contactId)
      throw error('Sign this browser in through the portal first.', 409, 'SESSION_NOT_SIGNED_IN');
    if (body?.roles !== null && (!Array.isArray(body?.roles) || body.roles.some((role) => typeof role !== 'string')))
      throw error('roles must be an array of web-role names, or null to clear the override.');
    const known = new Set((appliedPermissionModel?.webRoles ?? []).map((role) => role.name));
    const unknown = (body.roles ?? []).filter((role) => !known.has(role));
    if (unknown.length) throw error(`Unknown web roles: ${unknown.join(', ')}`, 400, 'UNKNOWN_WEB_ROLES');
    const { roles: _previous, ...base } = auth.session; // NOSONAR: binding is excluded from the rest object or is a placeholder
    const session = body.roles === null ? base : { ...base, roles: [...new Set(body.roles)] };
    return sendSession(res, session, { allowSliding: false });
  };
  async function sessionApi(req, res, url) {
    const relative = url.pathname.slice('/__sim/api/session'.length).replace(/\/$/, '');
    const auth = trace.getStore()?.auth ?? {};
    if (req.method === 'GET' && relative === '') {
      const requested = returnUrlParameter(url.searchParams);
      return json(
        res,
        200,
        describeSession(auth.session, {
          cookie: { name: authSessions.name },
          ...(requested ? { returnUrl: safeReturnUrl(requested) } : {}),
        }),
      );
    }
    // External identities in the local data, with how each was recorded (lib/sign-in-flow.mjs).
    if (req.method === 'GET' && relative === '/identities') return json(res, 200, externalSignIn.identities());
    if (req.method !== 'POST' || !['/sign-in', '/sign-out', '/roles', '/portal-ticket'].includes(relative))
      throw error('Unknown session endpoint.', 404);
    if (!sameToken(req.headers['x-sim-csrf'], adminToken)) throw error('Missing simulator CSRF token.', 403);
    const body = await jsonObjectBody(req);
    // A manual web-role override for this browser's signed-in session ({ roles: null } clears
    // it); it never creates a session.
    if (relative === '/roles') return sessionRolesResponse(res, auth, body);
    if (relative === '/portal-ticket') return mintPortalTicket(res, body);
    const returnUrl = safeReturnUrl(body?.returnUrl);
    const session =
      relative === '/sign-in' ? signInSession(body?.contactId, { roles: body?.roles }) : { contactId: null };
    return sendSession(res, session, { returnUrl });
  }
  // Sign-in tickets for the administration console (design section 4): a single-use navigation from the administration
  // to the portal, in memory only, at most TICKET_LIMIT at a time, each valid for TICKET_LIFETIME_MS on the store clock.
  const portalTickets = new Map();
  const TICKET_LIMIT = 16;
  const TICKET_LIFETIME_MS = 60_000;
  const TICKET_FORMAT = /^[A-Za-z0-9_-]{43}$/;
  const RETURN_FRAGMENT = /^#[\w/?=&%.:,-]{0,512}$/;
  const TICKET_REFUSED = 'The sign-in link is no longer valid. Start again from the administration.';
  const ticketDigest = (value) => createHash('sha256').update(value).digest();
  const ticketBindingName = () => `paqvilo-mirage-ticket-${new URL(localOrigin).port}`;

  // POST /__sim/api/session/portal-ticket: the console's sign-in or sign-out, answered as a ticket URL on the portal.
  function mintPortalTicket(res, body) {
    const request = portalTicketRequest(body);
    const ticket = randomBytes(32).toString('base64url');
    const binding = randomBytes(32).toString('base64url');
    const expiresAt = store.clock.now() + TICKET_LIFETIME_MS;
    if (portalTickets.size >= TICKET_LIMIT) portalTickets.delete(portalTickets.keys().next().value);
    portalTickets.set(ticketDigest(ticket).toString('hex'), { ...request, expiresAt, binding: ticketDigest(binding) });
    const cookie = `${ticketBindingName()}=${binding}; Path=/__sim/session-token; HttpOnly; SameSite=Strict; Max-Age=60`;
    return json(res, 200, { url: `${localOrigin}/__sim/session-token/${ticket}`, expiresAt }, { 'set-cookie': cookie });
  }
  // The console's fields, checked as the sign-in form checks them: an active local contact, a provider the site offers
  // (or local sign-in) and a return fragment.
  function portalTicketRequest(body) {
    const action = body?.action;
    if (action !== 'sign-in' && action !== 'sign-out')
      throw error('action must be sign-in or sign-out.', 400, 'InvalidTicketRequest');
    const returnHash = body.returnHash ?? '#access';
    if (typeof returnHash !== 'string' || !RETURN_FRAGMENT.test(returnHash))
      throw error('returnHash must be a URL fragment.', 400, 'InvalidTicketRequest');
    if (action === 'sign-out') return { action, contactId: null, provider: null, returnHash };
    return {
      action,
      contactId: signInSession(body.contactId).contactId,
      provider: ticketProvider(body.provider ?? null),
      returnHash,
    };
  }
  // A provider the site offers, or null for local sign-in, which the site refuses while it has providers and local sign-in is off.
  function ticketProvider(provider) {
    const offered = externalSignIn?.signInProviders() ?? [];
    if (provider !== null) {
      if (!offered.some((item) => item.id === provider))
        throw error('provider must be an identity provider of this site.', 400, 'InvalidTicketRequest');
      return provider;
    }
    if (!authenticationSettings(portal).localLogin && offered.length)
      throw error('Local sign-in is turned off for this site.', 409, 'LocalSignInDisabled');
    return null;
  }

  // GET or HEAD /__sim/session-token/<ticket> on the portal: the navigation that spends a ticket. The first answer is final.
  function consumePortalTicket(req, res, ticket) {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('referrer-policy', 'no-referrer');
    // A script's request is refused before the ticket is looked up, so the navigation that follows still succeeds.
    if (browserRequest(req) && !documentNavigation(req)) return refuseTicket(res, []);
    const cleared = [`${ticketBindingName()}=; Path=/__sim/session-token; HttpOnly; SameSite=Strict; Max-Age=0`];
    const entry = takePortalTicket(ticket, req.headers.cookie);
    if (!entry) return refuseTicket(res, cleared);
    return answerPortalTicket(res, entry, cleared);
  }
  // The one answer for every refused ticket, so that no failure tells a guessed value from a spent or expired one.
  function refuseTicket(res, cookies) {
    res.writeHead(403, {
      'content-type': 'application/json; charset=utf-8',
      ...(cookies.length ? { 'set-cookie': cookies } : {}),
    });
    return res.end(JSON.stringify({ error: { code: 'TicketInvalid', message: TICKET_REFUSED } }));
  }
  // The entry of a ticket that passes every check, or null. The entry is removed by its first lookup, so no later attempt finds it.
  function takePortalTicket(ticket, cookieHeader) {
    if (!TICKET_FORMAT.test(ticket)) return null;
    const key = ticketDigest(ticket).toString('hex');
    const entry = portalTickets.get(key);
    portalTickets.delete(key);
    if (!entry || store.clock.now() > entry.expiresAt) return null;
    const binding = parseCookies(cookieHeader)[ticketBindingName()];
    return binding && timingSafeEqual(ticketDigest(binding), entry.binding) ? entry : null;
  }
  // The action a valid ticket names: a sign-out, a sign-in through a provider, or a local sign-in.
  async function answerPortalTicket(res, entry, cleared) {
    const adminPath = `/_sim/${entry.returnHash}`;
    if (entry.action === 'sign-out') return signOutTicket(res, adminPath, cleared);
    if (entry.provider)
      return externalSignIn.begin(res, {
        provider: entry.provider,
        loginHint: entry.contactId,
        returnUrl: adminPath,
        cookies: [authSessions.cookie({ contactId: null }), ...cleared],
      });
    const active = signInPersonas().some((item) => personaKey(item.contactId) === personaKey(entry.contactId));
    if (!active) return refuseTicket(res, cleared);
    return localSignInResponse(res, entry.contactId, `${adminOrigin}${adminPath}`, cleared);
  }
  // Signed in, the session is ended through the portal's log-off; anonymous, the console is opened again.
  function signOutTicket(res, adminPath, cleared) {
    const location = currentIdentity().contactId
      ? `/Account/Login/LogOff?returnUrl=${encodeURIComponent(adminPath)}`
      : `${adminOrigin}${adminPath}`;
    res.writeHead(302, { location, 'set-cookie': cleared, 'cache-control': 'no-store', 'x-sim-route': 'sign-out' });
    return res.end();
  }
  // The local sign-in's answer: the persona's session cookie and a redirect, for the sign-in form and for a console ticket.
  function localSignInResponse(res, contactId, location, cookies = [], sessionDetails = {}) {
    traceSignIn(contactId, 'local');
    res.writeHead(302, {
      location,
      'set-cookie': [authSessions.cookie({ contactId, ...sessionDetails }), ...cookies].flat(),
      'cache-control': 'no-store',
      'x-sim-route': 'sign-in',
    });
    return res.end();
  }

  // A session for a contact (an active local contact) or, with roles, a manual role
  // override; shared by POST /_sim/api/session/sign-in and simulator.signIn().
  function signInSession(contactId, { roles } = {}) {
    if (typeof contactId !== 'string' || !contactId.trim()) throw error('contactId must be a local contact ID.');
    if (roles !== undefined && (!Array.isArray(roles) || roles.some((role) => typeof role !== 'string')))
      throw error('roles must be an array of web-role names.');
    if (roles !== undefined) return { contactId: contactId.trim(), roles: [...new Set(roles)] };
    const persona = signInPersona(contactId.trim());
    if (!persona)
      throw error('The selected persona must be an active local contact.', 404, 'PERSONA_CONTACT_UNAVAILABLE');
    return { contactId: persona.contactId };
  }
  // The sign-in page renders inside the site's shell: website header and footer, and the
  // exported "Login" or "Sign In" site-marker page's title and copy when present; without one, the
  // copy is the Account/SignIn/PageCopy content snippet (hosted sign-in page, observed).
  const SIGN_IN_MARKER = '<!--paqvilo-mirage-sign-in-content-->';
  const SIGN_IN_COPY_SNIPPET = 'account/signin/pagecopy';
  const signInCopy = (copy) => {
    const html = (copy ?? '') + SIGN_IN_MARKER;
    return { html, metadata: { adx_copy: html } };
  };
  // What each website language replaces of the default title, copy and styles, as for every page; a language without its
  // own copy keeps the default one.
  const signInTranslations = (exported, copySnippet, home) => {
    const translation = (id) => {
      const variant = exported ? exported.translations?.[id] : home?.translations?.[id];
      const copy = exported ? variant?.html : copySnippet && localizedSnippet(portal, copySnippet[0], id);
      return {
        ...(variant?.title ? { title: variant.title, ownTitle: variant.ownTitle } : {}),
        ...(typeof copy === 'string' ? signInCopy(copy) : {}),
        ...(exported && variant ? { css: variant.css ?? '' } : {}),
      };
    };
    return Object.fromEntries(
      (portal.websiteLanguages ?? [])
        .map(({ id }) => [id, translation(id)])
        .filter(([, fields]) => Object.keys(fields).length),
    );
  };
  let signInShell = null;
  const signInRenderer = () => {
    if (signInShell?.renderer === renderer) return signInShell;
    const exported = ['Login', 'Sign In']
      .map((name) => (portal.siteMarkers ?? []).find((marker) => marker.name === name))
      .filter(Boolean)
      .map((marker) => portal.pages.find((page) => page.id === marker.pageId))
      .find(Boolean);
    const copySnippet = exported
      ? undefined
      : Object.entries(portal.snippets ?? {}).find(
          ([name, value]) => name.toLowerCase() === SIGN_IN_COPY_SNIPPET && typeof value === 'string',
        );
    const home = servicePages(portal).home;
    const page = {
      id: 'paqvilo-mirage-sign-in',
      // The platform's account pages are not site map nodes (live sign-in: data-sitemap-state "/").
      outsideSitemap: true,
      name: exported?.name ?? 'Sign in',
      // Outside the site map the layout title is the home page's (live sign-in: "Home").
      title: exported?.title ?? home?.title ?? 'Sign in',
      ownTitle: (exported ?? home)?.ownTitle,
      url: '/SignIn/',
      parentId: exported?.parentId ?? home?.id ?? null,
      pageTemplateId: null,
      ...signInCopy(exported?.html ?? copySnippet?.[1]),
      css: exported?.css ?? '',
      js: '',
      summary: '',
      formId: null,
      advancedFormId: null,
      listId: null,
      translations: signInTranslations(exported, copySnippet, home),
    };
    const value = buildRenderer({ ...portal, pages: [page, ...portal.pages] });
    // The exported sign-in page copy or copy snippet the account layout embeds (render provenance: derived from it).
    const copySourceRefId = (index, languageId) => {
      if (exported) return index.source(localizedPortalPage(exported, languageId).metadata, 'copy')?.id ?? null;
      return copySnippet ? (index.snippet(copySnippet[0])?.id ?? null) : null;
    };
    signInShell = { renderer, page, value, copySourceRefId };
    return signInShell;
  };
  const anonymousCanRead = (target) => {
    const page = exportedPageFor(portal, new URL(target, siteOrigin()).pathname);
    if (!page || page.id === servicePages(portal).profile?.id) return false;
    return pageAccess(portal, page, identityFor({ contactId: null }), { now: store.clock.now() }).allowed;
  };
  // The account page content edits (lib/liquid.mjs accountPageEdits): the content is the platform sign-in page's, each
  // part of it (a provider tile, local sign-in, registration, invitation) named with the authentication site settings
  // that configure that part (lib/sign-in-provenance.mjs).
  const applyAccountPageContent = (html, content, shell, languageId) => {
    const index = renderer.sourceIndex(languageId);
    const copySourceRefId = shell.copySourceRefId(index, languageId);
    const edits = accountPageEdits(html, content, {
      marker: SIGN_IN_MARKER,
      contentPlatform: signInPartTags({ portal, index, providers: externalSignIn?.signInProviders() ?? [] }),
      resourcePlatform: shellTags(portal, index, null),
      copySourceRefId,
      copySource: copySourceRefId ? (index.renderSources.get(copySourceRefId) ?? null) : null,
    });
    return { html: applyMarkupEdits(html, edits), edits };
  };
  // An account page's language: the request's own address still has the language code that the page route removed.
  const accountPageLanguage = (req) => requestLocale(req, requestTargetUrl(req.url, siteOrigin()));
  /** A platform account page (sign-in, invitation redemption) inside the site's shell, in the request's language. */
  async function renderAccountPage(req, res, url, { status = 200, content, route = 'sign-in-page' }) {
    const shell = signInRenderer();
    const renderedRevision = revision;
    const identity = currentIdentity();
    const language = accountPageLanguage(req);
    const rendered = await shell.value.renderPage(shell.page.url, {
      user: identity,
      languageCode: language?.code ?? null,
      previewCookie: requestPublishingPreview(req),
      request: { url: url.href, path: url.pathname, params: requestParams(req, url, {}), method: req.method },
    });
    for (const diagnostic of rendered.diagnostics ?? []) recordPageFinding(diagnostic, url.pathname);
    const applied = applyAccountPageContent(String(rendered.html ?? ''), content, shell, language?.id ?? null);
    let html = applied.html;
    // A browser document gets the render provenance of the composed page: the exported header, footer and copy keep
    // their sources, the account content is the sign-in page's (platform-shell:sign-in).
    const scriptNonce = pageScriptNonce(portal);
    const traced = provenanceDestination(req)
      ? shell.value.provenanceForEdited(rendered, applied.edits, { scriptNonce })
      : null;
    if (traced) html = traced.html;
    let scriptPolicy = traced?.scriptPolicy ?? null;
    if (scriptNonce && !scriptPolicy) {
      const nonced = shell.value.scriptNoncesFor(rendered, scriptNonce, applied.edits);
      if (nonced) ({ html, scriptPolicy } = nonced);
    }
    recordWithheldScriptNonces(scriptPolicy, url.pathname);
    // The scripts the injectors add below carry the response's marker: they are the ones that get the nonce.
    const injected = { injectedScripts: scriptPolicy ? scriptNonce.injected : null };
    if (rendered.isDocument !== false) {
      html = injectRuntimeDependencies(html, sourceDependencies, [], injected);
      html = injectLocalHead(
        injectRuntimeCompatibility(html, sourceDependencies, [], injected),
        localOverrides,
        traced?.provenance ?? null,
        injected,
      );
      html = injectPageRuntime(
        html,
        requestTokens.issue(req, res),
        renderedRevision,
        identity,
        trace.getStore()?.spanId,
        siteLanguageCodes(),
        {
          rootTraceId: trace.getStore()?.traceSpan?.traceId,
          ...injected,
        },
      );
    }
    if (scriptPolicy) html = nonceInjectedScripts(html, scriptNonce);
    const headers = {
      'content-type': 'text/html; charset=utf-8',
      ...PAGE_HEADERS,
      ...siteHeaders(portal, {
        confinement: confinementPolicy(),
        kind: 'page',
        nonce: scriptNonce?.nonce,
        handlerHashes: scriptPolicy?.handlerHashGroups ?? scriptPolicy?.handlerHashes,
      }),
      'x-sim-route': route,
    };
    const refreshProof = publishRenderProof(headers, traced?.provenance);
    res.writeHead(status, headers);
    return res.end(refreshProof(html));
  }
  // The platform's sign-in page: the site's external providers (lib/sign-in-flow.mjs) and,
  // when local sign-in is enabled or the site configures no provider, the local personas.
  async function renderSignIn(
    req,
    res,
    url,
    { status = 200, returnUrl = '/', error: problem = null, invitationCode = null, code = null } = {},
  ) {
    if (privateSiteAdmission() && !hasPrivateSiteSession(req))
      return refusePrivateSite(res, status >= 400 ? status : 401, code ?? undefined, problem ?? undefined);
    // A refused sign-in answers its own page: the root names the refusal (D-R3-4).
    const routed = status >= 400 && problem ? trace.getStore() : null;
    if (routed) routed.httpError = { code: code ?? 'SignInRefused', message: String(problem) };
    const flags = authenticationSettings(portal);
    const providers = externalSignIn?.signInProviders() ?? [];
    const showPersonas = flags.localLogin || !providers.length;
    const content = (copy) =>
      signInContent({
        copy,
        registerTab: flags.registration && (flags.openRegistration || localAccounts.registrationAvailable()),
        redeemTab: flags.registration && flags.invitation && !invitationCode,
        personas: showPersonas ? signInPersonas() : [],
        // The persona picker leads to the administration and to other runtimes, which a public name does not open.
        personaCatalog:
          showPersonas && !trace.getStore()?.publicOrigin
            ? {
                ...personaReportFor(url.searchParams),
                administrationUrl: personaAdministrationUrl(),
                groupSwitchUrl: personaGroupSwitchUrl(url),
              }
            : null,
        personaReturnUrl: returnUrlParameter(url.searchParams) || status >= 400 ? returnUrl : null,
        providers,
        showPersonas,
        csrf: requestTokens.issue(req, res),
        defaultContactId:
          personaKey(simulatorSettings().identity?.contactId ?? simulatorSettings().identity?.id) || null,
        returnUrl,
        anonymousUrl: anonymousCanRead(returnUrl) ? returnUrl : '/',
        invitationCode,
        redeemInvitation: providers.length > 0 && !invitationCode && flags.registration && flags.invitation,
        error: problem,
        title: localizedPortalPage(signInRenderer().page, accountPageLanguage(req)?.id).title,
      }) + localAccounts.signInLink(returnUrl);
    return renderAccountPage(req, res, url, { status, content, route: 'sign-in-page' });
  }
  async function signInForm(req) {
    const bytes = await rawBody(req);
    const type = String(req.headers['content-type'] ?? 'application/x-www-form-urlencoded')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (type === 'application/json') {
      try {
        const value = bytes.length ? JSON.parse(bytes.toString('utf8')) : {};
        return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
      } catch {
        throw error('Request body must be valid JSON.');
      }
    }
    return Object.fromEntries(new URLSearchParams(bytes.toString('utf8')));
  }
  // The sign-in page and the local persona sign-in; sign-out and external sign-in are
  // answered earlier by lib/sign-in-flow.mjs.
  // form: the fields lib/local-accounts.mjs already read from a sign-in post that carried no local password.
  const authenticateSignInPost = async (req, res, url, requested, form = null) => {
    form ??= await signInForm(req);
    const returnUrl = safeReturnUrl(form.ReturnUrl ?? form.returnUrl ?? requested);
    if (!authenticationSettings(portal).localLogin && externalSignIn?.signInProviders().length)
      return renderSignIn(req, res, url, {
        status: 400,
        returnUrl,
        error:
          'Local sign-in is turned off for this site (Authentication/Registration/LocalLoginEnabled is false): sign in with an external provider.',
      });
    if (form.personaKey) {
      if (!pageToken(req, form.__RequestVerificationToken)) throw error('Missing simulator CSRF token.', 403);
      // A persona of the catalogue can start a runtime of its own, which has a loopback address only.
      if (trace.getStore()?.publicOrigin)
        throw error('Under a public name, sign in with a contact. Personas start on the loopback address.', 403);
      refuseBrowserContextLaunch(req, form.personaKey);
      const result = await launchPersona({
        personaKey: form.personaKey,
        returnUrl: form.ReturnUrl ? personaStartPath(form.ReturnUrl, 'returnUrl') : undefined,
      });
      traceSignIn(result.contactId, 'persona');
      res.writeHead(302, {
        location: result.url,
        'set-cookie': result.setCookie,
        'cache-control': 'no-store',
      });
      return res.end();
    }
    if ((personaReport().enabled || pairedPortalRequest(req)) && !pageToken(req, form.__RequestVerificationToken))
      throw error('Missing simulator CSRF token.', 403);
    const contactId = typeof form.contactId === 'string' ? form.contactId.trim() : '';
    const persona = personaKey(contactId)
      ? signInPersonas().find((item) => personaKey(item.contactId) === personaKey(contactId))
      : null;
    if (!persona)
      return renderSignIn(req, res, url, {
        status: 400,
        returnUrl,
        error: 'Choose an active local persona to sign in.',
      });
    return localSignInResponse(res, persona.contactId, returnUrl);
  };
  async function authenticate(req, res, url, route) {
    const requested = returnUrlParameter(url.searchParams);
    if (route.kind === 'sign-in-post') return authenticateSignInPost(req, res, url, requested);
    const returnUrl = safeReturnUrl(requested);
    if (currentIdentity().contactId) {
      res.writeHead(302, { location: returnUrl, 'cache-control': 'no-store', 'x-sim-route': 'signed-in' });
      return res.end();
    }
    return renderSignIn(req, res, url, { returnUrl, invitationCode: url.searchParams.get('InvitationCode') || null });
  }
  externalSignIn = createExternalSignIn({
    portal: () => portal,
    origin: siteOrigin,
    publicOrigins,
    requestTokens,
    adminToken: toolToken,
    sessions: authSessions,
    store,
    // The redemption workflow starts after the redemption has committed, as the local portal application user (hosted
    // session F4 AUTH-05d: the job is owned by the runtime user and its failure keeps the redemption).
    redemptionWorkflow: async ({ workflowId, contactId }) => {
      const cfg = config();
      const api = organization.api;
      if (cfg.mode !== 'local' || cfg.pageMode !== 'local' || !api?.hasPortalInvitationWorkflow?.(workflowId))
        return false;
      // Authorization indexes are built from committed role membership.
      await portalApplicationUser();
      let failure = null;
      const started = await change(() =>
        organization.runOwned(async () => {
          try {
            return await api.executePortalInvitationWorkflow({
              workflowId,
              contactId,
              principal: applicationWorkflowPrincipal,
            });
          } catch (cause) {
            failure = cause;
            return true;
          }
        }),
      );
      if (failure) throw failure;
      return started;
    },
    localAccounts: () =>
      localAccounts.enabled
        ? {
            registration: () => localAccounts.invitationRegistrationAvailable(),
            signInPage: (req, res, url, options) => localAccounts.signInPage(req, res, url, options),
          }
        : null,
    personas: signInPersonas,
    personaCatalog: personaReportFor,
    identityProvider: { settings: providerSettings, assets: providerAssets },
    privateSiteSession: (contactId) =>
      allowedPrivateSiteIdentity(contactId) ? privateSiteSessions.cookie({ contactId }) : null,
    webRoles: () => appliedPermissionModel?.webRoles ?? [],
    identity: currentIdentity,
    audit,
    trace,
    signedIn: (contactId, provider) => traceSignIn(contactId, provider),
    diagnostic: recordDiagnostic,
    renderSignIn,
    renderPage: renderAccountPage,
    readBody: rawBody,
  });
  const registrationCaptchaScope = (visitor) => ({
    kind: 'registration',
    formId: 'local-registration',
    owner: `visitor:${visitor}`,
  });
  const registrationCaptcha = {
    available: useLocalCaptcha,
    issue(req, res) {
      if (!useLocalCaptcha()) return null;
      const cookie = readVisitor(req.headers.cookie, visitorName());
      if (cookie) return localCaptcha.issue(registrationCaptchaScope(cookie));
      if (req.method !== 'GET') return null;
      // Account routes do not otherwise begin a browser visitor session.
      const visitor = newVisitor(visitorName());
      const challenge = localCaptcha.issue(registrationCaptchaScope(visitor.id));
      if (challenge) res.appendHeader('set-cookie', visitor.cookie);
      return challenge;
    },
    redeem(req, proof) {
      const visitor = readVisitor(req.headers.cookie, visitorName());
      return Boolean(visitor && useLocalCaptcha() && localCaptcha.redeem(registrationCaptchaScope(visitor), proof));
    },
  };
  const localAccounts = createLocalAccounts({
    enabled: localAccountsEnabled,
    captcha: registrationCaptcha,
    portal: () => portal,
    origin: siteOrigin,
    store,
    requestTokens,
    invitations: externalSignIn.invitations,
    diagnostic: recordDiagnostic,
    // A sign-in page post without a local password is the platform sign-in page's persona or provider post.
    signInPost: (req, res, url, form) =>
      authenticateSignInPost(req, res, url, returnUrlParameter(url.searchParams), form),
    authCookieName: () => authSessions.name,
    signedSession: readPortalSession,
    canRememberSession: localApplicationSessions,
    canRememberBrowser: localApplicationSessions,
    signIn: (res, account, location, cookies, { persistent } = {}) =>
      localSignInResponse(res, account.contactId, location, cookies, {
        credentialStamp: account.stamp,
        persistent,
      }),
    renderPage(req, res, _url, { status, content, route }) {
      res.writeHead(status, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        // Only the origin, never the path or the reset and confirmation codes in the query, leaves as a referrer; a
        // no-referrer page would post its forms with Origin: null, which the portal's origin check refuses.
        'referrer-policy': 'strict-origin',
        'content-security-policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'",
        'x-sim-route': route,
      });
      res.end(
        req.method === 'HEAD'
          ? undefined
          : `<!doctype html><meta charset="utf-8"><title>Local account</title><main>${content}</main>`,
      );
    },
  });
  const modelDrivenCatalogue = storeCatalogue({
    store,
    metadata: modelMetadata,
    source: () => portal,
    options: (metadata) => ({
      lazy: true,
      portal,
      metadata,
      mappings: store.state.mappings,
      defaultApp: runtimeOption.defaultApp,
      settings: store.state.settings,
      clientExtensions: clientExtensionCatalogue(clientResources, modelDrivenSettingsValue),
      canvasApps: canvasAppNames(organizationHost),
    }),
  });
  const modelDrivenData = createModelDrivenData({
    store,
    catalogue: modelDrivenCatalogue,
    portal: () => portal,
    readMetadata: (fn) => solutionMetadataOverlay.withReadEpoch(fn, { valid: () => store.isUnmodifiedRead() }),
    recordService: {
      get: (...args) => organizationRecords.get(...args),
      retrieve: (...args) => organizationRecords.retrieve(...args),
      query: (...args) => organizationRecords.query(...args),
      list: (...args) => organizationRecords.list(...args),
      write: (input) => organizationRecords.write(input),
      capabilities: (...args) => organizationRecords.capabilities(...args),
    },
    writeRecord: dataverseConfig.enabled ? (input) => dataverse.writeLocalRecord(input) : null,
    saveOverlay: async (key, value) => {
      const state = store.snapshot(undefined, { forkTables: true });
      state.simulator.modelDriven ??= {};
      state.simulator.modelDriven.records = {
        ...state.simulator.modelDriven.records,
        [key]: value === null ? null : { ...state.simulator.modelDriven.records?.[key], ...value },
      };
      await saveState(state);
    },
  });
  const modelDrivenHandler = createModelDrivenHandler({
    pageClock,
    streamMetadata: true,
    workerMetadata: true,
    sourceMaps,
    diagnostic: recordDiagnostic,
    catalogue: modelDrivenCatalogue,
    data: modelDrivenData,
    clientAssets: () =>
      modelDrivenSettingsValue.trustedExtensions
        ? clientResources.assets
        : new Map([...clientResources.assets].filter(([, asset]) => asset.passive === true)),
    csrf: () => appsToken,
    portalUrl: () => `${localOrigin}/`,
    listenerOrigin: (req) => ownListenerOrigin(req),
    json,
    readBody: jsonObjectBody,
    change,
    read: (fn) => store.readOperation(() => solutionMetadataOverlay.withReadEpoch(fn)),
    principal: (req) => staffSessions.resolve(req),
    webApi: createModelDrivenWebApi({ organization: () => organization, answers: dataverseAnswers }),
    offlineState: offlineSessionState(store, change),
    // The app's roots name the staff user once the handler resolves the session (D-R3-3).
    traces: organizationHost.traces,
    traceActor: (principal) => staffActor(organization, principal),
  });
  closeModelDriven = () => modelDrivenHandler.close();

  // Reserved app surfaces: canvas inventory pages and code apps answer before the model-driven handler.
  // Canvas apps run headlessly (canvas-runtime.mjs) as the staff session's user or, for a signed-in portal visitor, the
  // Dataverse user enhanced authorization maps the contact to (portal-authorization.mjs principal); never SYSTEM.
  const canvasApps = () =>
    canvasPcfApps(organizationHost.canvasApps(), codeComponents, {
      enabled: organizationHost.canvas.codeComponents,
      platformLibraries: clientResources.pcf?.platformLibraries,
      display: readObserved()?.canvasDisplay,
      watch,
    });
  const canvasRuntime = createCanvasRuntime({
    apps: canvasApps,
    evaluator: () => organizationHost.providers.powerFx,
    api: () => organization?.api ?? null,
    caller: (principal) => {
      const user = organization?.principals.byId(principal?.principalId);
      return user ? { user } : null;
    },
    transact: (fn) => change(() => organization.runOwned(() => organization.runAtomic(fn))),
    connectors: codeAppConnectors(organizationHost.connectors, settingOptionsRest.connections ?? {}),
    diagnostic: recordDiagnostic,
  });
  const canvasPrincipal = (req) => {
    const staff = staffSessions.resolve(req);
    if (staff.kind === 'staff') return staff;
    const identity = currentIdentity();
    if (!(identity?.contactId ?? identity?.id)) return null;
    try {
      const user = store.portalAuthorization?.principal(identity)?.user;
      return user ? { kind: 'portal', principalId: user.systemuserid } : null;
    } catch {
      return null;
    } // a visitor enhanced authorization does not map runs nothing
  };
  const canvasHandler = createCanvasHandler({
    apps: canvasApps,
    enabled: () => organizationHost.canvas.enabled,
    diagnostic: recordDiagnostic,
    runtime: canvasRuntime,
    principal: canvasPrincipal,
    csrf: () => appsToken,
    adminToken: toolToken,
    pcfAssets: () => codeComponents.assets,
    traces: organizationHost.traces,
    // A portal principal answers null: the root keeps its contact actor.
    traceActor: (principal) => staffActor(organization, principal),
  });
  let codeAppRecords = loadCodeApps(codeApps, projectRoot, { bindings: settingOptionsRest.connections ?? {} });
  for (const app of codeAppRecords) for (const entry of app.diagnostics) recordDiagnostic({ ...entry, app: app.name });
  const codeAppsHandler = createCodeAppsHandler({
    traces: organizationHost.traces,
    apps: () =>
      (codeAppRecords = loadCodeApps(codeApps, projectRoot, { bindings: settingOptionsRest.connections ?? {} })),
    sessions: staffSessions,
    user: (id) => {
      if (!organization) throw error('Code apps need the organization runtime.', 503, 'OrganizationUnavailable');
      return organization.principals.byId(id);
    },
    organization: {
      get origin() {
        return dataverse?.origin ?? localOrigin;
      },
      get organizationId() {
        return organization?.organizationId;
      },
      get environmentId() {
        return organization?.environmentId;
      },
      get tenantId() {
        return organization?.tenantId;
      },
    },
    issueToken: (input) => {
      if (!dataverse)
        throw error(
          'Code app tokens need the Dataverse API; enable dataverse in the runtime settings.',
          501,
          'DataverseApiDisabled',
        );
      return authorityTokenIssuer({ issueAccessToken: dataverse.issueAccessToken, origin: dataverse.origin })(input);
    },
    dataverse: (input) =>
      codeAppDataverse({ organization, change, origin: () => dataverse?.origin ?? localOrigin })(input),
    connectors: codeAppConnectors(organizationHost.connectors, settingOptionsRest.connections ?? {}),
    csrf: () => appsToken,
    diagnostic: recordDiagnostic,
  });
  const localeCookie = (req) => parseCookies(req.headers.cookie)[CONTEXT_LANGUAGE_COOKIE];
  // Classic PreviewPermission reads a Boolean. An invalid present cookie disables preview, like false.
  function requestPublishingPreview(req) {
    const value = parseCookies(req.headers.cookie).adxPreviewUnpublishedEntities;
    return value == null ? undefined : value.toLowerCase() === 'true';
  }
  const requestLocale = (req, url, languageCode = null, user = currentIdentity()) =>
    renderer.requestLanguage(url, { languageCode, languageCookie: localeCookie(req), user }).selected;
  const rememberLocale = (req, res, code) => {
    if (req.method === 'GET' && code && localeCookie(req) !== code)
      res.appendHeader(
        'set-cookie',
        `${CONTEXT_LANGUAGE_COOKIE}=${encodeURIComponent(code)}; Path=/; HttpOnly; SameSite=Lax`,
      );
  };
  // The request filters of the portal AI APIs (hosted session F3, summary-F3.md API-05d, runs a and b): without
  // X-Requested-With an anonymous request answers the platform's 500 error page and a signed-in one 401; with it, a
  // request without a verification token answers 401. Both with an empty body. True when the request was answered.
  const portalAiRequestRefused = (req, res) => {
    const noStore = { 'cache-control': PAGE_CACHE_CONTROL, expires: '-1' };
    const ajax = /^xmlhttprequest$/i.test(String(req.headers['x-requested-with'] ?? '').trim());
    if (!ajax && !trace.getStore()?.auth?.session?.contactId) {
      res.writeHead(500, { 'content-type': 'text/html; charset=utf-8', ...noStore });
      res.end(platformErrorDocument(store.clock.now()));
      return true;
    }
    if (ajax && req.headers.__requestverificationtoken) return false;
    res.writeHead(401, noStore);
    res.end();
    return true;
  };
  // The caching headers of a portal AI JSON answer (hosted session F3, summary-F3.md API-05d, ai-xrw-* and ai-datasum-*
  // captures of runs a and b): an anonymous visitor's answers are private; a signed-in visitor's, like every 401, are
  // no-cache, no-store, must-revalidate with Expires -1. /summarystream is private for both.
  const portalAiCacheHeaders = () =>
    trace.getStore()?.auth?.session?.contactId
      ? { 'cache-control': PAGE_CACHE_CONTROL, expires: '-1' }
      : { 'cache-control': 'private' };
  const handleSearchSummary = async (req, res, origin, stream) => {
    // Another method answers 404 with no body (captured for GET).
    if (req.method !== 'POST') {
      res.writeHead(404, { 'cache-control': PAGE_CACHE_CONTROL });
      return res.end();
    }
    if (req.headers.origin && req.headers.origin !== origin) throw error('Cross-origin requests are not allowed.', 403);
    if (portalAiRequestRefused(req, res)) return;
    assertPortalToken(req.headers.__requestverificationtoken, headerToken(req));
    const query = await readSummaryQuery(req, rawBody);
    if (!query) return json(res, 500, unansweredSummary(), portalAiCacheHeaders());
    const sources = await readPortalData(() => {
      if (simulatorSettings().mode === 'live') throw error('The search summary provider requires local data.', 501);
      const identity = trace.getStore()?.auth?.session?.contactId
        ? currentIdentity()
        : throughService(identityFor(null));
      // observed.searchUnpublishedPages listed: a found web page's publishing state stops counting for its citation, as
      // it does for the search that found it (portal-search.mjs admitWebPages); its access rules still apply.
      const listed = readObserved()?.searchUnpublishedPages === 'listed';
      const citationRules = listed
        ? {
            ...portal,
            publishingStates: (portal.publishingStates ?? []).map((state) => ({ ...state, isVisible: true })),
          }
        : portal;
      return searchSummarySources({
        portal,
        store,
        query,
        origin,
        identity,
        readProvider: { fetchXml: localPortalFetch },
        metadata: modelMetadata(),
        config: config(),
        diagnostic: (entry) => recordPageFinding(entry, stream ? PORTAL_SEARCH_SUMMARY_STREAM : PORTAL_SEARCH_SUMMARY),
        canReadPage(citation, { found = false } = {}) {
          const route = languageRoute(portal, citation, 'GET');
          const target = route?.kind === 'rewrite' ? route.pathname : citation.pathname;
          const locale = requestLocale(req, citation, route?.code, identity);
          return pageAccess(found ? citationRules : portal, target, identity, {
            previewCookie: false,
            now: store.clock.now(),
            languageId: locale?.id,
          }).allowed;
        },
      });
    });
    const answer = await summarizeSearch(summaryProvider, query, sources);
    if (!stream) return json(res, 200, answer, portalAiCacheHeaders());
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'private' });
    return res.end(summaryStreamEvents(answer, portal.format === 'enhanced' ? null : sources));
  };
  // The search request of the keyword search page (lib/portal-search-faceted.mjs). The page script shows the
  // errorMessage of a refused search.
  const handleFacetedSearch = async (req, res, origin) => {
    if (req.headers.origin && req.headers.origin !== origin) throw error('Cross-origin requests are not allowed.', 403);
    // Recorded 2027-01-01, two runs on a standard and on an enhanced site: no token is the platform's 500 error page.
    if (!sameToken(req.headers.__requestverificationtoken, headerToken(req))) {
      res.writeHead(500, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': PAGE_CACHE_CONTROL,
        expires: '-1',
        'x-sim-route': 'portal-search-local',
      });
      return res.end(platformErrorDocument(store.clock.now()));
    }
    const body = await jsonObjectBody(req);
    const identity = currentIdentity();
    try {
      const answer = await facetedSearchAnswer(body, {
        portal,
        store,
        readProvider,
        metadata: modelMetadata(),
        config: config(),
        identity,
        origin,
        attachmentBody: portalAttachmentReader(identity, organizationHost.attachmentBody),
        diagnostic: (entry) => recordPageFinding(entry, '/_services/search'),
      });
      return json(res, 200, answer, { 'cache-control': 'no-store', 'x-sim-route': 'portal-search-local' });
    } catch (cause) {
      if (!String(cause.code ?? '').startsWith('PORTAL_SEARCH_')) throw cause;
      recordPageFinding(
        { code: cause.code, severity: 'warning', component: 'search', message: cause.message },
        '/_services/search',
      );
      return json(res, cause.status ?? 500, { errorMessage: cause.message }, { 'cache-control': 'no-store' });
    }
  };
  // The observed edge controls (lib/edge-access.mjs): logs the WAF rules that matched, or might have, and answers a
  // refused request as the edge does. True when the request was refused.
  const refuseAtEdge = (req, res, url) => {
    const { refusal, events } = edgeAccess.check(req, url);
    for (const event of events)
      publishLog('request', {
        kind: 'edge',
        level: event.decided ? 'info' : 'warning',
        ...event,
        message: event.decided
          ? `WAF custom rule ${event.rule} (${event.action}) matched.`
          : `WAF custom rule ${event.rule} (${event.action}) might match: ${event.reason}; failing closed.`,
      });
    if (!refusal) return false;
    const routed = trace.getStore();
    if (routed) routed.httpError = { code: refusal.code, message: refusal.message };
    const body = req.method === 'HEAD' ? '' : refusal.body;
    // The edge answers before the site: no local visitor session either.
    res.removeHeader('set-cookie');
    res.writeHead(refusal.status, { ...refusal.headers, 'content-length': Buffer.byteLength(refusal.body) });
    res.end(body);
    return true;
  };
  // A hosted site refuses a /_api address over its length limit before the application reads it (api-address-length.mjs).
  // A request for the connected site is left to that site (live.request reports it). The local Liquid dataset binding
  // is Mirage's own: a hosted site gets no such request, so its address has no limit.
  // The length comes first: reading the configuration copies the simulator state, and nearly every address is short.
  const refuseLongAddress = (req, res, url) => {
    if (!longApiAddress(req.url)) return false;
    if (simulatorSettings().mode === 'live' || portalEndpoint(req.method, url.pathname)?.mode === 'live') return false;
    if (req.headers['x-paqvilo-local-binding'] === 'dataset') return false;
    const finding = reportLongAddress(req.url);
    if (!finding) return false;
    const routed = trace.getStore();
    if (routed) routed.httpError = { code: finding.code, message: finding.message };
    res.removeHeader('set-cookie');
    res.writeHead(404, longApiAddressHeaders(req.method));
    res.end();
    return true;
  };
  const portalEndpoint = (method, pathname) =>
    (simulatorSettings().endpoints ?? []).find(
      (e) =>
        e.enabled !== false &&
        e.path === pathname &&
        (!e.method || e.method === '*' || e.method.toUpperCase() === method),
    );
  // The browser reached the site over https (publicOrigins): each cookie gets Secure. SameSite stays, and no cookie has a Domain,
  // so another host name never gets one.
  const sendSecureCookies = (res) => {
    const writeHead = res.writeHead;
    const secured = (value) =>
      [value].flat().map((cookie) => (/;\s*secure\b/i.test(cookie) ? cookie : `${cookie}; Secure`));
    res.writeHead = function writeHeadWithSecureCookies(status, ...rest) {
      const headers = rest.findIndex((value) => value && typeof value === 'object');
      if (Array.isArray(rest[headers]))
        rest[headers] = rest[headers].map((value, index, list) =>
          index % 2 === 1 && String(list[index - 1]).toLowerCase() === 'set-cookie' ? secured(value) : value,
        );
      else if (headers >= 0)
        rest[headers] = Object.fromEntries(
          Object.entries(rest[headers]).map(([name, value]) => [
            name,
            name.toLowerCase() === 'set-cookie' && value !== undefined ? secured(value) : value,
          ]),
        );
      if (this.hasHeader('set-cookie')) this.setHeader('set-cookie', secured(this.getHeader('set-cookie')));
      return writeHead.call(this, status, ...rest);
    };
  };
  // Adds everyResponseHeaders to the response when it is written, for each header the response does not set itself.
  const sendEveryResponseHeaders = (res) => {
    const writeHead = res.writeHead;
    res.writeHead = function writeHeadWithSiteHeaders(status, ...rest) {
      if (frontEndAnswers.has(res)) return writeHead.call(this, status, ...rest);
      const given = rest.find((value) => value && typeof value === 'object' && !Array.isArray(value)) ?? {};
      const names = new Set(Object.keys(given).map((name) => name.toLowerCase()));
      const contentType = Object.entries(given).find(([name]) => name.toLowerCase() === 'content-type')?.[1];
      const fixed = everyResponseHeaders(portal, {
        status,
        contentType: String(contentType ?? res.getHeader('content-type') ?? ''),
      });
      for (const [name, value] of Object.entries(fixed)) {
        if (names.has(name) || res.hasHeader(name)) continue;
        try {
          res.setHeader(name, value);
        } catch (error_) {
          // A value Node refuses (ERR_INVALID_CHAR) never fails the response: the header is dropped and reported.
          const message = `The ${name} header could not be sent (${error_.code ?? 'invalid value'}) and was dropped.`;
          recordFinding(
            { code: 'PORTAL_HTTP_HEADER_INVALID', severity: 'warning', header: name, message },
            { repeats: true },
          );
        }
      }
      return writeHead.call(this, status, ...rest);
    };
  };
  /* NOSONAR: single-pass routine, splitting it would change shared state */ async function handle(req, res) {
    // Normalize the admin alias before security checks so rejected requests
    // keep the same JSON error contract for both spellings.
    if (/^\/_sim(?:\/|\?|$)/.test(req.url)) req.url = req.url.replace(/^\/_sim/, '/__sim');
    // The listener that received the request names its own origin: the portal's, the administration's or the apps'.
    // Under a public name it is that name: a page of another listed name is another site.
    const publicOrigin = trace.getStore()?.publicOrigin ?? null;
    const ownOrigin = publicOrigin ?? ownListenerOrigin(req);
    // The one cross-origin request a portal accepts: the identity provider's form post to
    // the reply URL (the local identity provider's origin only).
    // The portal also accepts the administration's origin for the paths the console reaches across ports; the portal
    // listener's gate has already refused every browser-shaped administration request outside the allow-list.
    const adminOriginAccepted = !publicOrigin && !onAdmin(req) && !onApps(req) && req.headers.origin === adminOrigin;
    const url = requestTargetUrl(req.url, siteOrigin());
    // The hosted edge (observed IP restriction and WAF custom rules) answers before the site: before the CORS page
    // answer, every page and every portal-facing simulator route (form posts, sign-in, static compat scripts). Only
    // the administration surface, which the hosted edge never sees, and the other listeners are outside it. Its
    // refusal carries no site header.
    if (!onAdmin(req) && !onApps(req) && !ADMINISTRATION_PATH.test(url.pathname) && refuseAtEdge(req, res, url)) return;
    if (
      req.headers.origin &&
      req.headers.origin !== ownOrigin &&
      !adminOriginAccepted &&
      !externalSignIn?.acceptsOrigin(req)
    ) {
      // The loopback origin boundary: a cross-origin request is refused without any site header, whatever the site's
      // HTTP/Access-Control-* settings say (they are sent on the requests this boundary admits). The one opt-in: a
      // credential-free read of an authored page a public site was observed sharing (observed.corsPages,
      // lib/page-cors.mjs), from an exact allowed origin.
      if (
        !onAdmin(req) &&
        !onApps(req) &&
        answerPageCors(req, res, {
          portal,
          live: simulatorSettings().mode === 'live' || simulatorSettings().pageMode === 'live',
          privateAdmission: privateSiteAdmission(),
          readable: (page) =>
            pageAccess(portal, page, identityFor(null), { previewCookie: false, now: store.clock.now() }).allowed,
          diagnostic: recordDiagnostic,
        })
      )
        return;
      // The refusal starts no session, as at the edge.
      res.removeHeader('set-cookie');
      throw error('Cross-origin requests are not allowed.', 403);
    }
    // The local identity provider is another site for a public name, not for loopback.
    const providerPost = publicOrigin !== null && externalSignIn?.acceptsOrigin(req);
    if (req.headers['sec-fetch-site'] === 'cross-site' && isWrite(req.method) && !providerPost) {
      res.removeHeader('set-cookie');
      throw error('Cross-site writes are not allowed.', 403);
    }
    if (!onAdmin(req) && !onApps(req) && refuseLongAddress(req, res, url)) return;
    // The headers hosted sites send on every response (lib/response-headers.mjs everyResponseHeaders), on the portal's
    // own responses past the origin boundary; the administration keeps its own headers.
    if (!onAdmin(req) && !onApps(req) && !url.pathname.startsWith('/__sim')) sendEveryResponseHeaders(res);
    if (!onAdmin(req) && !onApps(req) && privateSiteAdmission() && !hasPrivateSiteSession(req)) {
      // A private site refuses such a path before it asks for the sign-in, and a query only after it.
      const pathRefusal =
        ['GET', 'HEAD'].includes(req.method) && !url.pathname.startsWith('/_')
          ? pagePathRefusal(url, portal.observed)
          : null;
      if (!pathRefusal && (await externalSignIn.route(req, res, url, { privateSiteOnly: true }))) return;
      // A refusal starts no session: the cookie of an anonymous visitor's first page is dropped.
      res.removeHeader('set-cookie');
      if (pathRefusal) throw addressRefusal(pathRefusal);
      // A site that nobody can enter keeps the refusal that names its reason, for every address.
      if (!externalSignIn.canAdmitSite()) return refusePrivateSite(res);
      if (await answerWithoutAdmission(req, res, url)) return;
      const challenge = privateSiteChallenge(req, url.pathname);
      if (challenge === 'script') return challengePrivateSiteScript(req, res, url);
      // The hosted site's redirect to the sign-in already carries timeZoneCode (lib/portal-visitor-zone.mjs).
      const cookies = [visitorZoneCookie(req.headers.cookie) ?? []];
      const returnUrl = safeReturnUrl(url.pathname + url.search);
      const headers = { ...unadmittedHeaders(req, 302), ...REFUSAL_HEADERS };
      if (challenge === 'redirect' && (await externalSignIn.beginSiteAdmission(res, returnUrl, { cookies, headers })))
        return;
      return refusePrivateSite(res);
    }
    if (!onAdmin(req) && !onApps(req) && localAccounts.enabled) {
      // Local credential routes take precedence over live page and endpoint forwarding, even with a language prefix.
      const accountUrl = new URL(url);
      accountUrl.pathname = accountUrl.pathname.replace(/\/{2,}/g, '/');
      const locale = languageRoute(portal, accountUrl, 'POST');
      if (locale?.kind === 'rewrite') accountUrl.pathname = locale.pathname;
      if (await localAccounts.route(req, res, accountUrl)) return;
    }
    // Preserve the explicit administration capability in the paired profile. Its browser token is a separate value.
    normalizeTokenHeaders(req, url.pathname, {
      adminToken: toolToken(),
      pageToken: pairedBrowserTokens ? adminToken : csrf,
      appsToken,
    });
    if (hasPendingManagementSource()) await change(async () => {});
    if (refuseApiPath(req, res, url)) return;
    // Power Pages document control (sharepoint-documents.mjs createPortalDocumentService): the /_services/sharepoint-* services
    // and the local download route under /_apps/ (before the model-driven handler, which refuses other /_apps paths).
    if (organization?.api?.sharepoint) {
      portalDocuments ??= createPortalDocumentService({
        sharepoint: organization.api.sharepoint,
        store,
        portal: () => portal,
        access: portalDocumentAccess,
        // An unexpected failure's detail stays local; the visitor gets a generic message.
        diagnostic: recordDiagnostic,
        blockedExtensions,
      });
      if (
        await portalDocuments.handle(req, res, url, {
          identity: currentIdentity(),
          tokenAccepted: (value) => pageToken(req, value),
          origin: siteOrigin(),
        })
      )
        return;
    }
    if (canvasHandler(req, res, url)) return;
    if (await codeAppsHandler(req, res, url)) return;
    if (modelDrivenSettingsValue.enabled !== false && (await modelDrivenHandler(req, res, url))) return;
    if (
      req.headers['x-paqvilo-local-only'] === 'true' &&
      (simulatorSettings().mode === 'live' ||
        simulatorSettings().pageMode === 'live' ||
        (simulatorSettings().endpoints ?? []).some(
          (endpoint) => endpoint.enabled !== false && endpoint.path === url.pathname && endpoint.mode === 'live',
        ))
    )
      throw error('This visitor requires local Mirage execution.', 409, 'LocalRuntimeRequired');
    if (frameReadiness.handle(req, res, url)) return;
    if (url.pathname === BLOCKED_REPORT && req.method === 'POST') {
      // One short record each. The origin boundary above has refused every other site.
      const short = Number(req.headers['content-length'] ?? Infinity) <= 8192;
      const accepted = short && localResources.reportBlocked(await jsonObjectBody(req));
      res.writeHead(accepted ? 204 : 400, { 'cache-control': 'no-store' });
      return res.end();
    }
    if (url.pathname === FOOTER_OVERLAP_ROUTE)
      return answerFooterOverlap(req, res, {
        origin: url.origin,
        accepts: (token) => requestTokens.refusal(req, token) === null,
        body: () => jsonBody(req, { limit: FOOTER_OVERLAP_LIMIT }),
        listed: () => diagnostics.list(),
        record: recordDiagnostic,
      });
    // Mirage responses only; portal responses carry the HTTP/* site-setting headers.
    if (url.pathname === '/__sim' || url.pathname.startsWith('/__sim/') || url.pathname.startsWith('/__sim-'))
      res.setHeader('X-Content-Type-Options', 'nosniff');
    // Power Pages resolves application-relative links even when authored inside
    // JavaScript. Normalize the app-relative path before ordinary routing.
    if (['GET', 'HEAD'].includes(req.method) && /^\/(?:~|%7e)\//i.test(url.pathname)) {
      const target = url.pathname.replace(/^\/(?:~|%7e)\/+/i, '/') + url.search;
      res.writeHead(302, { location: target, 'cache-control': 'no-store' });
      return res.end();
    }
    // Endpoints contributed by the data packs serving this portal
    // (lib/extensions.mjs); the runtime itself defines none.
    for (const endpoint of packEndpointList) {
      const match = matchPackEndpoint(endpoint, url.pathname);
      if (!match) continue;
      if (!endpoint.methods.includes(req.method))
        throw error(`${endpoint.id} requires ${endpoint.methods.join(' or ')}.`, 405);
      const identity = currentIdentity();
      const endpointContext = {
        storeScope: packStoreScope(store),
        req,
        res,
        url,
        match,
        mode: simulatorSettings().mode,
        identity,
        read: (entity, id) => readProvider.get(entity, id, identity),
        error,
        audit: (entity, rowCount) => {
          res[auditResponse] = { entity, rowCount };
        },
      };
      if (endpoint.writes) {
        const local = () =>
          simulatorSettings().mode !== 'live' &&
          simulatorSettings().pageMode !== 'live' &&
          !(simulatorSettings().endpoints ?? []).some((item) => item.enabled !== false && item.mode === 'live');
        if (!local()) throw error('Pack writes require local providers.', 409, 'LocalRuntimeRequired');
        if (!(identity.contactId ?? identity.id))
          throw error('Pack writes require sign-in.', 401, 'AuthenticationRequired');
        assertPortalToken(req.headers.__requestverificationtoken, headerToken(req));
        const body = await jsonObjectBody(req);
        const result = await invokePackMutation({
          endpoint,
          context: endpointContext,
          body,
          store,
          local,
          atomic: (work) => change(() => organization.runOwned(() => organization.runAtomic(work))),
        });
        return json(res, 200, result);
      }
      return endpoint.handle(endpointContext);
    }
    const formRoute = /^\/__sim\/forms\/(entityform|webform)\/([\w-]+)\/submit$/.exec(url.pathname);
    if (formRoute) {
      if (req.method !== 'POST') throw error('Native form submission requires POST.', 405);
      assertPortalToken(req.headers.__requestverificationtoken, headerToken(req));
      const sourceEpoch = portalSourcePublications ? null : portalSourceEpoch;
      const body = await jsonBody(req, { limit: MAX_FORM_BODY });
      const formIdentity = currentIdentity();
      // An anonymous visitor's advanced form session belongs to its browser session: the
      // first submission without a visitor cookie starts one (lib/visitor-session.mjs).
      let visitor = trace.getStore()?.visitor ?? null;
      if (formRoute[1] === 'webform' && !webFormSessionOwner(formIdentity, visitor)) {
        const started = newVisitor(visitorName());
        visitor = started.id;
        res.setHeader('set-cookie', started.cookie);
      }
      const pageTarget = requestTargetUrl(
        typeof body?.pageUrl === 'string' && body.pageUrl.startsWith('/') ? body.pageUrl : '/',
        siteOrigin(),
      );
      const workflowAction = body?.action === 'workflow';
      const messageAction = Boolean(NATIVE_STATE_ACTIONS[body?.action]?.messages);
      const submit = async () => {
        // Every record action (Activate, Close Case, Create Order, ...) is pinned to the current source epoch.
        const stateAction =
          typeof body?.action === 'string' && !['submit', 'previous', 'workflow'].includes(body.action);
        const ensureActionSource =
          (stateAction || workflowAction) && simulatorSettings().mode !== 'live'
            ? () => requirePortalSourceEpoch(sourceEpoch)
            : null;
        ensureActionSource?.();
        const result = await submitStagedJson(body, (staged) =>
          submitPortalForm(formRoute[1], formRoute[2], body, {
            ...formSubmissionOptions(formIdentity, visitor, pageTarget, req),
            stagedAttachments: staged,
            ensureActionSource,
            runFormWorkflow: workflowAction ? runFormWorkflow : null,
            runFormMessage: messageAction && simulatorSettings().mode !== 'live' ? runFormMessage : null,
            hostChange: change,
            workflowIdentity: workflowAction ? currentIdentity : null,
          }),
        );
        return json(
          res,
          result.operation === 'create' ? 201 : 200,
          {
            recordId: result.recordId,
            entity: result.entity,
            operation: result.operation,
            stepId: result.stepId,
            sessionId: result.sessionId,
            name: result.name,
            outcome: result.outcome,
          },
          result.recordId ? { entityid: result.recordId } : {},
        );
      };
      // The workflow runner and a record action's Dataverse messages own their host changes and store transactions.
      return workflowAction || messageAction ? submit() : change(submit);
    }
    if (await adminApi.admit(req, res, url)) return;
    // This browser's classic publishing preview cookie (lib/publishing-preview.mjs).
    if (/^\/__sim\/api\/session\/preview\/?$/.test(url.pathname))
      return handlePublishingPreview(req, res, {
        portal,
        identity: identityFor(trace.getStore()?.auth?.session),
        csrf: sameToken(req.headers['x-sim-csrf'], toolToken()),
        body: () => jsonBody(req),
      });
    // Browser sign-in sessions : GET /__sim/api/session, POST .../sign-in, .../sign-out.
    if (/^\/__sim\/api\/session(?:\/|$)/.test(url.pathname)) return sessionApi(req, res, url);
    if (url.pathname.startsWith('/__sim/api')) return admin(req, res, url);
    if (url.pathname === '/__sim/events') {
      // The client may have gone while this request awaited the handlers above: a closed response joins no channel.
      if (res.destroyed) return;
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      // A HEAD answers the stream's headers and ends: it has no body to stream and joins no channel.
      if (req.method === 'HEAD') return res.end();
      res.write(`event: ready\ndata: ${revision}\n\n`);
      if (pageClock) res.write(pageClock.message());
      events.add(res);
      // Administrators opt into the runtime log channel; portal pages only receive reloads.
      const channels = new Set((url.searchParams.get('channels') ?? '').split(','));
      // The connected frame names the latest retained sequence (GET /_sim/api/logs answers the history up to it).
      if (channels.has('logs') && logClients.add(res))
        res.write(
          `event: log\ndata: ${JSON.stringify({ sequence: logSequence, type: 'connected', time: new Date().toISOString(), level: 'info', traceId: null, spanId: null, retained: logLines.length, oldestSequence: logLines[0]?.sequence ?? null, revision })}\n\n`,
        );
      if (channels.has('trace')) traceChannel(res, url);
      return;
    }
    // The console's ticket navigation spends a sign-in or sign-out ticket (mintPortalTicket).
    // A HEAD (a link preview, a prefetch) must not spend the ticket the navigation needs.
    if (url.pathname.startsWith('/__sim/session-token/') && req.method === 'HEAD') {
      res.writeHead(405, { allow: 'GET', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
      return res.end();
    }
    if (url.pathname.startsWith('/__sim/session-token/') && req.method === 'GET')
      return consumePortalTicket(req, res, url.pathname.slice('/__sim/session-token/'.length));
    if (url.pathname === '/__sim/sign-in') {
      if (req.method === 'POST') {
        const body = await signInForm(req);
        if (!pageToken(req, body.__RequestVerificationToken)) throw error('Missing simulator CSRF token.', 403);
        refuseBrowserContextLaunch(req, body.personaKey);
        const result = await launchPersona({ personaKey: body.personaKey, returnUrl: body.ReturnUrl });
        res.writeHead(302, {
          location: result.url,
          'set-cookie': result.setCookie,
          'cache-control': 'no-store',
        });
        return res.end();
      }
      // HEAD mirrors GET; the HTTP server sends no body for it.
      if (req.method !== 'GET' && req.method !== 'HEAD') throw error('Method not allowed', 405);
      const personaKey = url.searchParams.get('persona')?.trim();
      if (!personaKey) throw error('The persona parameter is required.', 400, 'PersonaParameterRequired', 'persona');
      const persona = findPersona(personaKey);
      const report = fullPersonaReport();
      const returnUrl = personaStartPath(
        url.searchParams.get('returnUrl') ??
          persona.startPath ??
          report.contexts.find((context) => context.id === persona.context)?.startPath ??
          '/',
        url.searchParams.has('returnUrl') ? 'returnUrl' : 'Persona startPath',
      );
      const { renderPersonaPicker } = await import('./lib/persona-picker-view.mjs');
      const content =
        '<link rel="stylesheet" href="/__sim/persona-picker.css"><h1>Local persona sign-in</h1><p>Review the persona and sign in. This changes this browser’s local session only.</p><form method="post" action="/_sim/sign-in"><input type="hidden" name="__RequestVerificationToken" value="' +
        requestTokens.issue(req, res) +
        '"><input type="hidden" name="ReturnUrl" value="' +
        escaped(returnUrl) +
        '">' +
        renderPersonaPicker(
          {
            ...report,
            personas: [persona],
            other: [],
            total: 1,
            groups: report.groups
              .filter((group) => group.id === persona.group)
              .map((group) => ({ ...group, count: 1 })),
          },
          { mode: 'signin', adminUrl: personaAdministrationUrl() },
        ) +
        '</form>';
      return renderAccountPage(req, res, url, { status: 200, content, route: 'persona-shortcut' });
    }
    const adminAsset = /^\/__sim(?:\/([^/]*))?$/.exec(url.pathname);
    if (adminAsset && (!adminAsset[1] || ['GET', 'HEAD'].includes(req.method)))
      if (await answerAdminAsset(req, res, adminAsset[1] ?? '')) return;
    if (/^\/__sim\/evidence\/(live|local|difference)\.png$/.test(url.pathname) && evidenceDir) {
      let bytes;
      try {
        bytes = await fs.readFile(path.join(evidenceDir, path.basename(url.pathname)));
      } catch {
        throw error('Evidence image is unavailable.', 404);
      }
      res.writeHead(200, {
        'content-type': 'image/png',
        'cache-control': 'no-store',
      });
      return res.end(bytes);
    }
    if (/^\/__sim(?:\/|$)/.test(url.pathname)) throw error('Simulator resource not found.', 404);
    if (url.pathname === '/_layout/tokenhtml') {
      // Only GET answers the fragment: HEAD, POST and OPTIONS get an empty 404 with the page caching headers (hosted
      // session F5, two runs); an OPTIONS request is not a preflight there.
      if (req.method !== 'GET') {
        const { vary: _vary, ...headers } = tokenHtmlHeaders(portal, { confinement: confinementPolicy() }); // NOSONAR: binding is excluded from the rest object or is a placeholder
        res.writeHead(404, { ...headers, 'content-length': 0 });
        return res.end();
      }
      return answerTokenHtml(req, res, { renewSession: true });
    }
    if (summaryProvider && [PORTAL_SEARCH_SUMMARY, PORTAL_SEARCH_SUMMARY_STREAM].includes(url.pathname))
      return handleSearchSummary(req, res, ownOrigin, url.pathname === PORTAL_SEARCH_SUMMARY_STREAM);
    const endpoint = portalEndpoint(req.method, url.pathname);
    if (endpoint) {
      if (endpoint.mode === 'live') return forward(req, res, url);
      if (isWrite(req.method)) assertPortalToken(req.headers.__requestverificationtoken, headerToken(req));
      if (endpoint.entity) {
        const shadow = new URL(url);
        shadow.pathname = `/_api/${endpoint.entity}`;
        return api(req, res, shadow, { forceLocal: true });
      }
      return json(res, Number(endpoint.status) || 200, endpoint.body ?? {});
    }
    if (
      req.method === 'POST' &&
      simulatorSettings().pageMode !== 'live' &&
      portal.website?.id &&
      searchServiceWebsite(url.pathname)?.toLowerCase() === String(portal.website.id).toLowerCase()
    )
      return handleFacetedSearch(req, res, ownOrigin);
    if (
      req.method === 'POST' &&
      simulatorSettings().pageMode !== 'live' &&
      portal.website?.id &&
      isSearchSuggestionPath(url.pathname)
    ) {
      assertPortalToken(req.headers.__requestverificationtoken, headerToken(req));
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-sim-route': 'portal-search-local',
      });
      return res.end(SEARCH_SUGGESTION_ANSWER);
    }
    // The site agent (hosted session F3, summary-F3.md API-05b). BotConfiguration lists the agents whose Bot Consumer grants
    // one of the visitor's web roles; Mirage holds no Copilot Studio agent, so it lists none unless an endpoint mock above
    // supplies the configuration. The portal agents API answers 400 9004010A in every captured state.
    if (
      /^\/_services\/agent\/botconfiguration$/i.test(url.pathname) &&
      req.method === 'GET' &&
      simulatorSettings().pageMode !== 'live'
    )
      return json(res, 200, []);
    // The platform status page (lib/platform-fixed-answers.mjs); an endpoint mock above answers instead. With
    // observed.servicesAbout not-served the site answers the path as any other.
    if (
      isServicesAbout(url.pathname) &&
      ['GET', 'HEAD'].includes(req.method) &&
      simulatorSettings().pageMode !== 'live' &&
      readObserved()?.servicesAbout !== 'not-served'
    ) {
      const body = Buffer.from(SERVICES_ABOUT_DOCUMENT, 'utf8');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': body.byteLength });
      return res.end(req.method === 'HEAD' ? undefined : body);
    }
    if (/^\/_api\/agents\/[^/]+\/activities\/?$/i.test(url.pathname) && simulatorSettings().mode !== 'live')
      return json(res, 400, {
        error: { code: '9004010A', message: 'An unexpected error occurred while processing the request' },
      });
    // Source operations are discovered automatically; executing exported JavaScript
    // requires a trusted pack or an explicit local mode selected in Operations.
    if (url.pathname === '/__sim-static/pcf-host.js') {
      if (!['GET', 'HEAD'].includes(req.method)) throw error('PCF host resources require GET or HEAD.', 405);
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(
        req.method === 'HEAD'
          ? undefined
          : await fs.readFile(new URL('./lib/code-components-client.js', import.meta.url)),
      );
    }
    if (url.pathname.startsWith(PORTAL_PCF)) {
      return await servePcfResource(req, res, {
        assets: pcfPlatform.assets.has(url.pathname) ? pcfPlatform.assets : codeComponents.assets,
        key: url.pathname,
        fail: (status, message) => error(message, status),
      });
    }
    // The native address a Liquid tag host names (code-components.mjs pcfWebResourceGuid) of a served resource.
    const pcfWebResource = /^\/_pcfwebresource\/([0-9a-f-]{36})$/i.exec(url.pathname);
    const pcfWebResourceKey = pcfWebResource && pcfWebResourceAsset(codeComponents, pcfWebResource[1]);
    // Only the bundle and the style sheet are served there; an image, HTML or RESX resource of the control answers
    // 403 with an empty body (captured, paqvilo-developer pcf-parity summary-F section 6).
    if (pcfWebResourceKey && !['code', 'css'].includes(codeComponents.assets.get(pcfWebResourceKey)?.kind)) {
      res.writeHead(403, { 'cache-control': 'no-cache, no-store, must-revalidate', 'content-length': '0' });
      return res.end();
    }
    if (pcfWebResourceKey)
      return await servePcfResource(req, res, {
        assets: codeComponents.assets,
        key: pcfWebResourceKey,
        fail: (status, message) => error(message, status),
      });
    const hostedName = hostedLogicName(url.pathname);
    // HEAD and OPTIONS answer 406 before the name, the web role and the code are looked at (recorded, two runs).
    if (hostedName && ['HEAD', 'OPTIONS'].includes(req.method)) return sendNotAcceptable(res, portal);
    if (hostedName !== null) return await hostedServerLogicCall(req, res, url, hostedName);
    // The fallback search route also accepts a language prefix when the site displays language codes.
    const searchLanguage = simulatorSettings().pageMode === 'live' ? null : languageRoute(portal, url, req.method);
    const searchPath = searchLanguage?.kind === 'rewrite' ? searchLanguage.pathname : url.pathname;
    if (
      /^\/search\/?$/i.test(searchPath) &&
      ['GET', 'HEAD'].includes(req.method) &&
      !portal.pages.some((page) => /^\/search\/?$/i.test(page.url ?? ''))
    ) {
      const locale = requestLocale(req, url, searchLanguage?.code);
      rememberLocale(req, res, searchLanguage?.code);
      const html = await renderPortalSearchPage({
        portal,
        store,
        readProvider,
        metadata: modelMetadata(),
        config: config(),
        identity: currentIdentity(),
        attachmentBody: portalAttachmentReader(currentIdentity(), organizationHost.attachmentBody),
        params: url.searchParams,
        languageCode: locale?.code,
        languageId: locale?.id,
        action: searchLanguage?.kind === 'rewrite' ? `/${encodeURIComponent(searchLanguage.code)}/search/` : '/search/',
        diagnostic: (entry) => recordPageFinding(entry, url.pathname),
      });
      // The same page response headers as every portal page: site HTTP/* settings, the confinement CSP, nosniff.
      // The default search page is the platform's (platform-shell:search-page), configured by the Search/* settings.
      // Under a nonce policy it carries the policy too; its builder proves no script, so none gets the nonce.
      const index = renderer.sourceIndex(locale?.id);
      const scriptNonce = pageScriptNonce(portal);
      const traced = unprovedDocument(
        req,
        html,
        'search-page',
        (portal.records ?? [])
          .filter((record) => record.kind === 'sitesetting' && /^search\//i.test(String(record.name ?? '')))
          .map((record) => index.source(record, '$record')?.id),
        scriptNonce,
      );
      const searchHeaders = {
        'content-type': 'text/html; charset=utf-8',
        ...PAGE_HEADERS,
        ...siteHeaders(portal, {
          confinement: confinementPolicy(),
          kind: 'page',
          nonce: traced?.scriptPolicy ? scriptNonce.nonce : null,
          handlerHashes: traced?.scriptPolicy?.handlerHashGroups ?? traced?.scriptPolicy?.handlerHashes,
        }),
        'x-sim-route': 'portal-search-local',
      };
      const refreshProof = publishRenderProof(searchHeaders, traced?.provenance);
      appendApplicationSessionRenewal(req, res, searchHeaders);
      res.writeHead(200, searchHeaders);
      const searchBody = traced?.html ?? html;
      return res.end(refreshProof(traced?.scriptPolicy ? nonceInjectedScripts(searchBody, scriptNonce) : searchBody));
    }
    // The Power Pages flow API under any version segment (hosted session F8: v2.0 is routed as v1.0 is).
    const flowRoute = /^\/_api\/cloudflow\/[^/]+\/trigger\/([^/]*)\/?$/i.exec(url.pathname);
    if (flowRoute && simulatorSettings().mode !== 'live') return cloudFlowRequest(req, res, url.pathname, flowRoute[1]);
    // The map list data service a map list names in data-search-url: a direct POST answers the platform's 500 error page
    // (hosted session F2, LIST-02b, runs a and b: no map data request is ever sent by the page itself, the map provider
    // script being blocked by the page's content security policy).
    if (
      /^\/entitylist\/map\/search\/?$/i.test(url.pathname) &&
      req.method === 'POST' &&
      simulatorSettings().mode !== 'live'
    ) {
      res.writeHead(500, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': PAGE_CACHE_CONTROL,
        pragma: 'no-cache',
        expires: '-1',
        'x-sim-route': 'entitylist-map-search-local',
      });
      return res.end(platformErrorDocument(store.clock.now()));
    }
    // The platform's account stylesheet (account pages): local equivalent.
    if (/^\/areas\/account\/css\/account\.css$/i.test(url.pathname) && ['GET', 'HEAD'].includes(req.method)) {
      const file = path.join(ROOT, 'lib', 'account-compat.css');
      const body = await fs.readFile(file);
      // Dated by the local file, as the platform's by its build; conditional requests get 304.
      const headers = {
        ...platformResourceHeaders('static', {
          pathname: url.pathname.toLowerCase(),
          body,
          contentType: 'text/css; charset=utf-8',
          frameOptions: siteHeaders(portal)['x-frame-options'],
          modified: (await fs.stat(file)).mtimeMs,
          now: store.clock.now(),
        }),
        'cache-control': 'public,max-age=604800',
        'x-sim-resource-provider': 'local-platform-equivalent',
      };
      const unchanged = notModified(req.headers, headers);
      res.writeHead(unchanged ? 304 : 200, headers);
      return res.end(req.method === 'HEAD' || unchanged ? undefined : body);
    }
    // The legacy CMS inline editor's file browser answers a server exception (hosted session F3, PAGE-05b); the other
    // legacy CMS services (/_services/cms, .../__templates/...) have no route and answer Page Not Found.
    if (/^\/_services\/portal\/[^/]+\/elfinder\/connector$/i.test(url.pathname))
      throw error('The CMS inline editor file browser has been deprecated.', 500, 'CMS_FILE_BROWSER_DEPRECATED');
    // The PWA service worker of an enabled PWAFeature (hosted session F3: /js/sw.js, any query, application/x-javascript,
    // Service-Worker-Allowed: /). The body is the local stand-in (lib/platform-manifest.mjs LOCAL_SERVICE_WORKER).
    // An exported web file at that path answers instead (web-file routing below).
    if (
      url.pathname.toLowerCase() === '/js/sw.js' &&
      ['GET', 'HEAD'].includes(req.method) &&
      pwaFeatureStatus(siteSetting(portal, 'PWAFeature')) === 'enable' &&
      !portal.webFiles.some((file) => normalizePortalPath(file.url) === normalizePortalPath(url.pathname))
    ) {
      const body = Buffer.from(LOCAL_SERVICE_WORKER, 'utf8');
      res.writeHead(200, {
        ...siteHeaders(portal, { confinement: confinementPolicy(), kind: 'webFile' }),
        'content-type': 'application/x-javascript',
        'service-worker-allowed': '/',
        'content-length': body.byteLength,
        'x-sim-resource-provider': 'local-platform-equivalent',
      });
      return res.end(req.method === 'HEAD' ? undefined : body);
    }
    // The platform's stack ranking plug-in (form pages with stack rank cells): local equivalent.
    if (url.pathname === '/xrm-adx/js/jquery.stackranking.js' && ['GET', 'HEAD'].includes(req.method)) {
      const file = path.join(ROOT, 'lib', 'stackranking-compat.js');
      const body = await fs.readFile(file);
      const headers = {
        ...platformResourceHeaders('static', {
          pathname: url.pathname.toLowerCase(),
          body,
          contentType: 'application/javascript; charset=utf-8',
          frameOptions: siteHeaders(portal)['x-frame-options'],
          modified: (await fs.stat(file)).mtimeMs,
          now: store.clock.now(),
        }),
        'x-sim-resource-provider': 'local-platform-equivalent',
      };
      const unchanged = notModified(req.headers, headers);
      res.writeHead(unchanged ? 304 : 200, headers);
      return res.end(req.method === 'HEAD' || unchanged ? undefined : body);
    }
    // Native quick view document (/_portal/quickform-template-path/{websiteId}): the platform
    // serves it through the layout master (live evidence): the layout frame of a document outside
    // the site map (lib/liquid.mjs serviceLayout), the platform chrome and the WebForms content_form
    // around the read-only entity form view (lib/platform.mjs renderQuickForm).
    const quickView = /^\/_portal\/quickform-template-path\/([0-9a-f-]{36})\/?$/i.exec(url.pathname);
    const quickSite = String(
      portal.website?.id ?? portal.website?.adx_websiteid ?? portal.website?.mspp_websiteid ?? '',
    )
      .replace(/[{}]/g, '')
      .toLowerCase();
    if (quickView && simulatorSettings().pageMode !== 'live' && quickView[1].toLowerCase() === quickSite) {
      try {
        if (!['GET', 'HEAD'].includes(req.method))
          throw error('Quick view forms require GET.', 405, 'MethodNotAllowed');
        // The server-rendered URL of a bound frame (it alone carries isprofilepage/lang) is replaced
        // by the platform client after its token request; on a remote portal that abandons this
        // navigation before it commits (live: status 0, none of its resources load). Loopback would
        // answer first, so the answer waits for that replacement.
        // Bound the replacement wait to three seconds; a frame without the platform client loads after that wait.
        if (url.searchParams.has('isprofilepage') && url.searchParams.get('entityid')) {
          let abandoned = false;
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, 3000);
            res.once('close', () => {
              abandoned = true;
              clearTimeout(timer);
              resolve();
            });
          });
          if (abandoned) return;
        }
        const quickIdentity = currentIdentity();
        // The host form's frame URL names its page language; the refreshed frame follows the visitor's language.
        const quickLanguage = requestLocale(req, url, url.searchParams.get('lang'), quickIdentity);
        const quickComponents = [];
        const body = await renderQuickForm({
          portal,
          store,
          readProvider,
          identity: quickIdentity,
          params: Object.fromEntries(url.searchParams),
          metadata: modelMetadata(),
          globalChoices: localPortalGlobalChoices(),
          language: quickLanguage,
          schemas: { ...solutionMetadata.componentSchemas, ...config().componentSchemas },
          onComponentRendered: (item) => quickComponents.push(item),
          diagnostic: (entry) => recordPageFinding(entry, url.pathname),
        });
        const quickRequest = {
          url: url.href,
          path: url.pathname,
          params: requestParams(req, url, {}),
          method: req.method,
        };
        const layout = await renderer.serviceLayout(url.pathname + url.search, {
          user: quickIdentity,
          languageCode: quickLanguage?.code,
          request: quickRequest,
        });
        const resource = (entry) => renderShellResource(entry, 'css', { localOnly: true });
        const bootstrapFile = portal.webFiles.find((f) => /\/bootstrap\.min\.css$/i.test(f.url ?? ''));
        const home = servicePages(portal).home ?? { id: null, url: '/', name: '', metadata: {} };
        const sourceStyles = await renderer.contentStylesheets(home, layout.context);
        const variant = bootstrapVariant(portal.settings);
        const quickPlatform = platformShell({
          variant,
          profile: config().shellProfile ?? null,
          websiteId: quickSite,
          languageCode: layout.languageCode,
          bootstrap: sourceStyles.bootstrap || resource(bootstrapFile?.url ?? platformBootstrapPath(variant)),
          renderStyles: (paths) => paths.map(resource).join(''),
        });
        const quickStyles =
          quickPlatform.remaining.stylesheets.map(resource).join('') +
          formContentStyles(sourceStyles.content, config().shellProfile);
        for (const item of formStyleDiagnostics(body, config().shellProfile)) recordPageFinding(item, url.pathname);
        // The form posts back to the document's own path (./{websiteId}?query); only the entity form view script loads.
        const quickAntiForgeryPath = `/_portal/${quickSite}/Layout/GetAntiForgeryToken`;
        let quickContent = null;
        const form = webFormsForm({
          id: 'content_form',
          action: `./${quickSite}${url.search}`,
          content: body,
          validators: true,
          formScriptPaths: ['/xrm-adx/js/crmentityformview.js'],
          variant: quickPlatform.variant,
          onContent: (range) => {
            quickContent = range;
          },
        });
        const quickIndex = renderer.sourceIndex();
        // A nonce policy (the 'nonce' placeholder): the quick view's own scripts get the response's nonce.
        const scriptNonce = pageScriptNonce(portal);
        const proving = provenanceDestination(req) || Boolean(scriptNonce);
        // The markup the builder writes itself, bound as the document's platform pass binds it (platformDocumentTags).
        const quickTags = platformDocumentTags({ portal, index: quickIndex, part: 'quick-view' });
        const built = (text) => (proving ? platformFragment(text, quickTags) : text);
        // The quick view's own markup names the quick view form, its fields and the host form control
        // (lib/component-provenance.mjs); the document around it is the platform's (platform-shell:quick-view), its
        // chrome and anti-forgery holder their own shell parts.
        const quickForm = proving
          ? builtFormFragment(
              form,
              componentRenderResult(body, { components: quickComponents, index: quickIndex, tag: 'quickform' }),
              quickContent,
              quickTags,
            )
          : form;
        const quickFragment = joinRenderFragments(
          `<!doctype html>${layout.html}<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta http-equiv="X-UA-Compatible" content="IE=edge"><title>${layout.title}</title>`,
          headStartFragment(quickPlatform, {
            index: quickIndex,
            bootstrapMarkup: sourceStyles.bootstrapSnippet ? sourceStyles.bootstrap : null,
            ...(proving ? { tags: quickTags } : {}),
          }),
          built(quickStyles),
          proving ? layout.headFragment : layout.head,
          built(quickPlatform.headEnd),
          `</head>${layout.body}`,
          built(quickPlatform.bodyOpen),
          layout.chromeFragment ?? layout.chrome,
          platformFragment(antiForgeryHolder(quickAntiForgeryPath), { component: shellComponent('antiforgery') }),
          built(`${quickPlatform.bodyStart}<div id="content-container" class="container quickform"><div id="content">`),
          quickForm,
          built(`</div></div>${quickPlatform.afterContent}${quickPlatform.afterFooter}</body></html>`),
        );
        const quickProvenance = provenanceDestination(req)
          ? platformDocumentFragment(quickFragment, { portal, index: quickIndex, part: 'quick-view' })
          : null;
        const quickNonced = builtDocumentNonces(scriptNonce, {
          html: quickFragment.text,
          proved: quickFragment,
          provenance: quickProvenance,
          index: quickIndex,
          pathname: url.pathname,
        });
        // Without a proof the decided document stands in for it (its html, no provenance).
        let quickTraced = quickNonced;
        if (quickProvenance && !quickTraced)
          quickTraced = finalizePortalProvenance({ fragment: quickProvenance, index: quickIndex });
        // The local head goes in here, once, with its proof. The statement that answers below keeps the text its
        // reviewed CodeQL disposition is matched by: its own injectLocalHead call finds every asset already there, and
        // the proof is shown the document through `sent`.
        // Under a nonce policy the scripts added from here on carry the response's marker (answerWithScriptNonces).
        const quickInjected = scriptNonce?.injected ?? null;
        const document = injectLocalHead(
          quickTraced?.html ?? quickFragment.text,
          localOverrides,
          quickTraced?.provenance ?? null,
          { injectedScripts: quickInjected },
        );
        const quickHeaders = {
          'content-type': 'text/html; charset=utf-8',
          ...PAGE_HEADERS,
          'x-frame-options': siteHeaders(portal)['x-frame-options'],
          // Under a nonce policy the site's policy, with the nonce the quick view's proved scripts carry.
          ...builtDocumentPolicyHeaders(scriptNonce, quickNonced?.scriptPolicy),
        };
        const refreshQuickProof = publishRenderProof(quickHeaders, quickTraced?.provenance);
        answerWithScriptNonces(res, scriptNonce, refreshQuickProof);
        res.writeHead(200, quickHeaders);
        return res.end(
          req.method === 'HEAD'
            ? undefined
            : frameReadiness.decorate(injectLocalHead(document, localOverrides), {
                path: url.pathname,
                observed: observedSnapshot(),
                sent: refreshQuickProof,
                injectedScripts: quickInjected,
              }),
        );
      } catch (error_) {
        res.writeHead(error_.status ?? 500, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        });
        return res.end(`<!doctype html><title>Quick view</title><p role="alert">${escaped(error_.message)}</p>`);
      }
    }
    const previewCookie = requestPublishingPreview(req);
    // The modern list's configuration (lib/platform.mjs listViewConfiguration), read by its grid with a GET.
    const listConfiguration = /^\/_services\/portal\/GetListViewConfiguration\/([^/]+)\/?$/i.exec(url.pathname);
    if (listConfiguration && req.method === 'GET' && simulatorSettings().pageMode !== 'live') {
      const home = servicePages(portal).home ?? { id: 'service', url: '/', name: '', title: '', metadata: {} };
      const { status, body } = listViewConfiguration(
        listConfiguration[1],
        renderer.contextForPage(home, url, { user: currentIdentity(), previewCookie }),
        {
          portal,
          store,
          identity: currentIdentity(),
          config: config(),
          metadata: modelMetadata(),
          schemas: { ...solutionMetadata.componentSchemas, ...config().componentSchemas },
        },
      );
      res.writeHead(status, {
        ...PAGE_HEADERS,
        'cache-control': 'private',
        'content-type': 'application/json; charset=utf-8',
      });
      // The platform indents the configuration with CRLF line breaks (captured) and writes the apostrophe of a refusal as
      // an escape (recorded 2026-12-24, two runs).
      return res.end(
        status === 200
          ? JSON.stringify(body, null, 2).replaceAll('\n', '\r\n')
          : JSON.stringify(body).replaceAll("'", String.raw`\u0027`),
      );
    }
    // The chart tag's data service (lib/portal-chart-builder.mjs), read by the platform chart script.
    if (
      url.pathname.toLowerCase() === CHART_BUILDER_PATH &&
      req.method === 'GET' &&
      simulatorSettings().mode !== 'live'
    ) {
      const identity = currentIdentity();
      const lcid = requestLocale(req, url)?.lcid ?? 1033;
      const answer = await chartBuilderAnswer({
        chartId: url.searchParams.get('chartId'),
        viewId: url.searchParams.get('viewId'),
        charts: solutionInventory.filter((record) => record.component === 'chart'),
        views: modelMetadata().views ?? [],
        metadata: modelMetadata(),
        canRead: (table) =>
          Boolean(identity?.admin) ||
          store.state.settings.permissionMode === 'permissive' ||
          store.rules(table, 'read', identity).length > 0,
        fetchXml: (xml) => localPortalFetch(xml, identity, { language: { lcid } }),
        lcid,
        entityMetadata: (table) =>
          organization?.metadata?.retrieveEntityResponse(table, 'Attributes Relationships')?.EntityMetadata ?? null,
        diagnostic: (entry) => recordPageFinding(entry, url.pathname),
      });
      return json(res, answer.status, answer.body);
    }
    const nativeIdentity = currentIdentity();
    // Native service matching runs on every page and API request. Detach only its settings.
    const { mode, pageMode, shellProfile, managedControls, componentSchemas } = simulatorSettings();
    const localAttachments = mode !== 'live';
    const listWorkflowSourceEpoch = portalSourcePublications ? null : portalSourceEpoch;
    // Only a service route reads the component schemas and the model metadata, whose memo compares the whole state:
    // handleNativeService takes each once as its route starts, and a request that is no service takes neither.
    const sourceSchemas = solutionMetadata.componentSchemas;
    let nativeSchemas, nativeMetadata;
    if (
      await handleNativeService(req, res, url, {
        portal,
        store,
        readProvider: serviceReadProvider(url.pathname),
        globalChoices: localPortalGlobalChoices(),
        columnFacts: portalColumnFacts(),
        // The id that Dataverse names in a refused condition; a live runtime knows none.
        attributeId: (table, column) =>
          simulatorSettings().mode === 'live' ? null : organization.metadata.metadataId('attribute', table, column),
        identity: nativeIdentity,
        // The browser's visitor id, resolved for this request (lib/visitor-session.mjs); null without a visitor cookie.
        visitor: trace.getStore()?.visitor ?? null,
        csrf: headerToken(req),
        tokenRefusal: () => headerTokenRefusal(req),
        issueCsrf: () => requestTokens.issue(req, res),
        expectedBodyCsrf: (supplied) => requestTokens.expected(req, supplied),
        pairedTokenCookie: pairedPortalRequest(req),
        adminToken: toolToken(),
        runListWorkflow,
        // A grid record action's Dataverse messages (Create Order, Generate Quote, ...), as the site's application user.
        runRecordMessage: simulatorSettings().mode === 'live' ? null : runFormMessage,
        verifyListWorkflowSource: () => requirePortalSourceEpoch(listWorkflowSourceEpoch),
        workflowRequestContext: () => {
          const current = config();
          return {
            portal,
            identity: currentIdentity(),
            config: current,
            schemas: { ...solutionMetadata.componentSchemas, ...current.componentSchemas },
            metadata: modelMetadata(),
          };
        },
        attachmentBody: portalAttachmentReader(nativeIdentity, organizationHost.attachmentBody),
        captureAttachmentBody: localAttachments
          ? portalAttachmentReader(nativeIdentity, organizationHost.captureAttachmentBody)
          : null,
        readAttachment: localAttachments ? readPortalData : null,
        config: { mode, pageMode, ...cloneStateData({ shellProfile, managedControls }), observed: observedSnapshot() },
        get schemas() {
          nativeSchemas ??= { ...sourceSchemas, ...cloneStateData(componentSchemas) };
          return nativeSchemas;
        },
        get metadata() {
          nativeMetadata ??= { value: modelMetadata() };
          return nativeMetadata.value;
        },
        compat: localOverrides.compat,
        live,
        liveMapping,
        change,
        origin: siteOrigin(),
        cache,
        nativeManagedRichText: () =>
          simulatorSettings().mode === 'local' && simulatorSettings().pageMode !== 'live' && !richTextCompatibility(),
        recordDiagnostic,
        implicitGrant: settingOptionsRest.implicitGrant,
        recordPageFinding,
        siteSigningKey: () => siteSigningKeys(portal.website?.id ?? sourceDir),
        tenantId: organization?.tenantId,
        decorateDocument: (html) =>
          frameReadiness.decorate(injectLocalHead(html, localOverrides), {
            path: url.pathname,
            observed: observedSnapshot(),
          }),
        formStyles: async (target) => {
          const home = servicePages(portal).home ?? { id: null, url: '/', name: '', metadata: {} };
          return renderer.contentStylesheets(home, renderer.contextForPage(home, target, { user: currentIdentity() }));
        },
        renderLiquid: (source, ctx) => renderer.renderString(source, ctx),
        serviceLayout: (target) => renderer.serviceLayout(target, { user: currentIdentity(), previewCookie }),
        pageContext: (target) =>
          renderer.contextForPage(
            servicePages(portal).home ?? { id: 'service', url: '/', name: '', title: '', metadata: {} },
            target,
            { user: currentIdentity(), previewCookie },
          ),
      })
    )
      return;
    const fileApi = /^\/_api\/file\/(InitializeFileUpload|UploadFileBlock|delete)\/note$/i.exec(url.pathname);
    if (fileApi) {
      const answer = (status, body, { varies = true } = {}) => {
        // Live: page cache headers and the site frame option; a JSON answer also varies by encoding, the 204 does not,
        // and neither do the AU error answers (hosted session F2, attach and attachdel runs).
        const { vary, ...page } = PAGE_HEADERS;
        res.writeHead(status, {
          ...page,
          'x-frame-options': siteHeaders(portal)['x-frame-options'],
          ...(body === undefined
            ? {}
            : { 'content-type': 'application/json; charset=utf-8', ...(varies ? { vary } : {}) }),
        });
        return res.end(body === undefined ? undefined : JSON.stringify(body));
      };
      // Hosted session F2 (attach runs a/b, e, f/g, i/j; attachdel a2/b2, h/p2): an upload block without annotation Write
      // answers 403 with the message's placeholder unformatted, cache-control private and content type "UPLOAD".
      const attachmentWriteDenied = () => {
        res.writeHead(403, {
          'cache-control': 'private',
          'content-type': 'UPLOAD; charset=utf-8',
          'x-frame-options': siteHeaders(portal)['x-frame-options'],
        });
        return res.end(
          JSON.stringify({
            ErrorCode: 'AU0005',
            ErrorMessage: 'User does not have required permissions to {0} attachments.',
          }),
        );
      };
      assertPortalToken(req.headers.__requestverificationtoken, headerToken(req));
      const now = Date.now();
      for (const [id, entry] of stagedUploads) if (now - entry.created > 3600000) dropStaged(id);
      // The staged note row of an entry, as stored now (a DELETE or another write may have removed it).
      const stagedNoteRow = (id) =>
        store.tableRows('annotation').find((row) => String(row.annotationid ?? '').toLowerCase() === id) ?? null;
      if (/^delete$/i.test(fileApi[1])) {
        // DELETE /_api/file/delete/note?noteId=: the control's remove button before the form is saved (API-04f).
        if (req.method !== 'DELETE') throw error('Staged attachment removal requires DELETE.', 405);
        await rawBody(req);
        const noteId = String(url.searchParams.get('noteId') ?? '').toLowerCase();
        const entry = stagedUploads.get(noteId);
        if (entry?.owner !== uploadOwner()) throw error('Unknown file upload.', 404);
        const row = entry.note ? stagedNoteRow(noteId) : null;
        if (row) {
          // Hosted session F2 (attachdel m/n, o/q): without annotation Delete 403 AU0005 "…to DELETE attachments." and
          // the note stays; with it 204 and the note is deleted.
          if (!store.allowed('annotation', 'delete', row, currentIdentity()))
            return answer(
              403,
              { ErrorCode: 'AU0005', ErrorMessage: 'User does not have required permissions to DELETE attachments.' },
              { varies: false },
            );
          await change(() =>
            store.transact(
              () => portalRecordWrites(store, { portalRequest: true }).remove('annotation', noteId, currentIdentity()),
              { incremental: true },
            ),
          );
        }
        if (stagedUploads.get(noteId) === entry) dropStaged(noteId);
        return answer(204);
      }
      if (/^InitializeFileUpload$/i.test(fileApi[1])) {
        if (req.method !== 'POST') throw error('File upload initialisation requires POST.', 405);
        await rawBody(req);
        const { name, sent } = uploadedFileName(req.headers);
        const size = Number(req.headers['x-ms-file-size']);
        if (!name || !Number.isSafeInteger(size) || size < 0 || size > 8 * 1024 * 1024)
          throw error('The file name and size are required (at most 8 MiB).', 400);
        if (stagedUploads.size >= 50)
          throw error(
            'The local runtime has 50 staged files. Submit pending forms or wait for unused uploads to expire before adding another file.',
            409,
            'StagedUploadLimit',
          );
        // The form and regarding record the upload names. Hosted session F2 (attach runs b/e, f/g, i/j, k/l): the portal
        // counts the record's notes by the system read and refuses a file beyond the form's count with 400 AU00039
        // (also when the page's MaxFile was raised in the browser), then creates the staged note on the record.
        const regardingId = String(url.searchParams.get('regardingId') ?? '');
        const scope =
          simulatorSettings().mode !== 'live'
            ? formAttachmentScope({
                portal,
                schemas: { ...solutionMetadata.componentSchemas, ...config().componentSchemas },
                metadata: modelMetadata(),
                formType: url.searchParams.get('formType'),
                formId: url.searchParams.get('formId'),
              })
            : null;
        // The declared file is checked before anything is staged or written, so no refused file is ever stored.
        const type = String(req.headers['x-ms-file-type'] ?? req.headers['content-type'] ?? '');
        const refusal = attachmentRefusal({ name, sent, type, size }, scope);
        if (refusal) return answer(400, refusal, { varies: false });
        // Only a record the visitor can read binds the upload; any other upload stays staged until the form saves it.
        const regarding =
          scope &&
          /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(regardingId) &&
          (await readProvider.get(scope.entity, regardingId, currentIdentity()).catch(() => null))
            ? { entity: scope.entity, id: regardingId.toLowerCase() }
            : null;
        if (regarding) {
          const count = await formAttachmentCount(readProvider, null, regarding.entity, regarding.id);
          if (count >= formAttachmentLimit(scope.component))
            return answer(400, { ErrorCode: 'AU00039', ErrorMessage: null }, { varies: false });
        }
        // The id names the staged upload (and its note); the continuation token below is the secret and stays random.
        let id = store.ids.uuid();
        let note = false;
        if (regarding) {
          const values = stagedAttachmentNote({
            store,
            portal,
            entity: regarding.entity,
            recordId: regarding.id,
            identity: currentIdentity(),
            now: new Date(store.clock.now()),
          });
          // The staged note needs annotation Create on the record (hosted session F2: the attachdel runs a2/b2 and h/p2
          // had Read, Create and Append; with Read only, state-0 runs s0g and s0h, the form renders no control at all).
          const draft = {
            objectid: { id: regarding.id, logical_name: values.objecttypecode },
            objecttypecode: values.objecttypecode,
          };
          if (store.allowed('annotation', 'create', draft, currentIdentity())) {
            const created = await change(() =>
              store.transact(
                () =>
                  portalRecordWrites(store, {
                    portalRequest: true,
                    // The Target names the size from PreOperation on (recorded 2026-12-24, two runs).
                    afterPreValidation: (_entity, _operation, target) => {
                      target.filesize = 0;
                    },
                  }).create('annotation', values, { admin: true }),
                { incremental: true },
              ),
            );
            id = String(created?.annotationid ?? id).toLowerCase();
            note = true;
          }
        }
        // One dot or blank behind a blocked extension fails after the note is made, and the note stays without a file
        // (recorded 2026-12-24, two runs, for `x.exe.` and `x.exe `).
        if (simulatorSettings().mode !== 'live' && endsBlockedName(sent))
          return answer(
            500,
            { ErrorCode: 'AU00016', ErrorMessage: 'Failed to create note record.' },
            { varies: false },
          );
        const token = randomBytes(24).toString('base64');
        if (!trace.getStore().visitor) {
          const visitor = newVisitor(visitorName());
          trace.getStore().visitor = visitor.id;
          res.setHeader('set-cookie', visitor.cookie);
        }
        stagedUploads.set(id, {
          owner: uploadOwner(),
          name,
          size,
          type: String(req.headers['x-ms-file-type'] ?? req.headers['content-type'] ?? 'application/octet-stream'),
          token,
          blocks: [],
          writing: Promise.resolve(),
          received: 0,
          created: now,
          regarding,
          note,
          // The bytes go into the staged note with the last block when the form keeps its files in Dataverse.
          writesNote: note && scope.dataverse === true,
        });
        // The staged note upload on the request's root (D-R3-10): the file, never its bytes.
        trace.getStore()?.traceSpan?.set({
          transfer: 'upload',
          fileColumn: 'documentbody',
          fileName: name,
          fileSize: size,
          uploadId: id,
        });
        return answer(200, { AnnotationId: id, FileContinuationToken: token });
      }
      if (req.method !== 'PUT') throw error('File block upload requires PUT.', 405);
      const entry = stagedUploads.get(String(url.searchParams.get('noteId') ?? '').toLowerCase());
      if (!entry || entry.failed || entry.owner !== uploadOwner()) throw error('Unknown file upload.', 404);
      // Recorded 2026-12-24, two runs: another continuation token on the visitor's own upload. The block is not stored and
      // the staged note stays empty. The upload of someone else looks like an unknown one, above.
      if (req.headers['x-ms-file-continuation-token'] !== entry.token) {
        await rawBody(req);
        return answer(400, { ErrorCode: 'AU00036', ErrorMessage: null }, { varies: false });
      }
      if (Number(url.searchParams.get('offset')) !== entry.received)
        throw error('The file block offset does not continue the upload.', 400);
      const block = await rawBody(req);
      // Reading a slow body yields to other chunks and form postbacks. Recheck
      // ownership and offset before committing, so duplicate chunks cannot append.
      if (stagedUploads.get(String(url.searchParams.get('noteId') ?? '').toLowerCase()) !== entry)
        throw error('Unknown file upload.', 404);
      const noteId = String(url.searchParams.get('noteId') ?? '').toLowerCase();
      if (entry.regarding) {
        const row = entry.note ? stagedNoteRow(noteId) : null;
        if (entry.note && !row) {
          dropStaged(noteId);
          throw error('Unknown file upload.', 404);
        }
        // The staged note keeps its row when the block is refused (hosted session F2, attach runs b/e, f/g, i/j).
        const target = row ?? {
          objectid: { id: entry.regarding.id, logical_name: entry.regarding.entity },
          objecttypecode: entry.regarding.entity,
        };
        if (!store.allowed('annotation', 'update', target, currentIdentity())) return attachmentWriteDenied();
      }
      if (Date.now() - entry.created > 3600000) {
        dropStaged(noteId);
        throw error('Unknown file upload.', 404);
      }
      if (Number(url.searchParams.get('offset')) !== entry.received)
        throw error('The file block offset does not continue the upload.', 400);
      if (entry.received + block.length > entry.size)
        throw error('The file block exceeds the declared file size.', 400);
      // The offset advances before the provider write, so a duplicate chunk cannot pass the check meanwhile; writes are chained
      // in block order and the last block commits them. A failed write ends the upload.
      const blockId = String(entry.blocks.length).padStart(6, '0');
      entry.blocks.push(blockId);
      entry.received += block.length;
      const last = entry.received === entry.size;
      entry.writing = entry.writing.then(async () => {
        const storage = stagedStorage();
        await storage.put(stagedKey(noteId), block, { blockId });
        if (last) await storage.commit(stagedKey(noteId), entry.blocks, { contentType: entry.type });
      });
      try {
        await entry.writing;
      } catch (error_) {
        // The upload has ended, but its staged note is still the visitor's to delete.
        entry.failed = true;
        entry.blocks = [];
        throw error_;
      }
      // Hosted session F2 (attach runs k and l, max1-none:one-file): the upload writes its file into the staged note
      // (Update annotation during UploadFileBlock), so a file that is never submitted stays on the record.
      if (last && entry.writesNote && stagedUploads.get(noteId) === entry && stagedNoteRow(noteId)) {
        const documentbody = await stagedContent(noteId, entry);
        await change(() =>
          store.transact(
            () =>
              underPlatformMessage(store, 'CommitAnnotationBlocksUpload', () =>
                portalRecordWrites(store, STAGED_FILE_UPDATE).update(
                  'annotation',
                  noteId,
                  {
                    filename: entry.name.slice(0, 255),
                    mimetype: String(entry.type || 'application/octet-stream').slice(0, 255),
                    documentbody,
                    filesize: entry.size,
                    isdocument: true,
                  },
                  { admin: true },
                ),
              ),
            { incremental: true },
          ),
        );
        entry.noteHasFile = true;
      }
      trace.getStore()?.traceSpan?.set({
        transfer: 'upload-block',
        fileColumn: 'documentbody',
        fileName: entry.name,
        fileSize: entry.size,
        uploadId: noteId,
        blockBytes: block.length,
        received: entry.received,
        complete: last,
      });
      return answer(204);
    }
    // The Azure Blob Storage file Web API (lib/portal-file-api.mjs); a live runtime forwards it with the rest of /_api.
    if (
      url.pathname.startsWith('/_api/file/') &&
      simulatorSettings().mode !== 'live' &&
      (await handlePortalFileApi(req, res, url, {
        store,
        portal,
        identity: currentIdentity(),
        csrf: headerToken(req),
        tokenRefusal: () => headerTokenRefusal(req),
        owner: ({ start }) => {
          if (start && !trace.getStore().visitor) {
            const visitor = newVisitor(visitorName());
            trace.getStore().visitor = visitor.id;
            res.setHeader('set-cookie', visitor.cookie);
          }
          return uploadOwner();
        },
        attachmentBody: portalAttachmentReader(currentIdentity(), organizationHost.attachmentBody),
        storage: () => organizationHost.providers.storage.forRoute('portalCloudAttachments'),
        change,
        json,
        // An unusable setting is met by every transfer that reads it: listed once for each message.
        recordDiagnostic: (entry) => recordFinding(entry, { repeats: entry.code === 'FILE_API_SETTING_INVALID' }),
      }))
    )
      return;
    if (dataSummaryProvider && url.pathname.startsWith(PORTAL_DATA_SUMMARY))
      return summarizePortalData(req, res, url, ownOrigin);
    // Without a summary provider the site is one whose environment has no Data Summarization API: every request answers
    // the platform's 500 error page, with Summarization/Data/Enable set or not (dec17-portal
    // r7-spare-summary-ab-1797663031431, all phases: an empty, a matching, a keyed read, tables not enabled and an unlisted
    // column alike). The enabled feature is recorded only by hosted session F3.
    if (url.pathname.startsWith(PORTAL_DATA_SUMMARY) && simulatorSettings().mode !== 'live') {
      // With the platform default policy under a fresh nonce and the gateway's request id and Server-Timing, as every
      // answer of that run.
      res.writeHead(500, {
        ...siteHeaders(portal, { freshNonce: true }),
        ...correlationHeaders(500, { method: req.method }),
        'content-type': 'text/html; charset=utf-8',
        'cache-control': PAGE_CACHE_CONTROL,
        pragma: 'no-cache',
        expires: '-1',
      });
      return res.end(platformErrorDocument(store.clock.now()));
    }
    // A rich text image read on the Dataverse path is the portal Web API read of the same image (admin-origin.mjs).
    const richTextImage = ['GET', 'HEAD'].includes(req.method) && portalRichTextImagePath(url.pathname);
    if (richTextImage) return api(req, res, new URL(richTextImage + url.search, url.origin));
    if (url.pathname.startsWith('/_api/')) return api(req, res, url);
    // The portal answers /_api without its slash and an /_API/ prefix
    // in other casing from the Web API, not with a page (dec17-portal route-service-root, route-entity-set-casing).
    if (url.pathname === '/_api' || /^\/_api\//i.test(url.pathname)) return api(req, res, url);
    if (simulatorSettings().pageMode === 'live') return forward(req, res, url);
    // The file control's download link (lib/portal-file-download.mjs).
    if (isPortalFileDownload(url.pathname) && simulatorSettings().mode !== 'live')
      return handlePortalFileDownload(req, res, url, { store, portal, identity: currentIdentity(), recordDiagnostic });
    // A read may yield to a source publication between routing, authorization, and Liquid rendering.
    const pageRead = ['GET', 'HEAD'].includes(req.method);
    if (pageRead) {
      const pageContext = trace.getStore();
      if (pageContext) {
        pageContext.portalPageRead = true;
        pageContext.pageSourceDeadline ??= Date.now() + PAGE_SOURCE_WAIT_MS;
      }
      await awaitPortalSourcesPublished(pageContext?.pageSourceDeadline ?? Date.now() + PAGE_SOURCE_WAIT_MS);
    }
    const requestedPortalSource = portalSourcePublications ? null : portalSourceEpoch;
    const requirePageSource = () => {
      if (['GET', 'HEAD'].includes(req.method)) requirePortalSourceEpoch(requestedPortalSource);
    };
    // Routing and sign-in : repeated slashes collapse before resolution (portal
    // navigation builds "../" + "/page" links and Power Pages resolves them); a website language code
    // prefix is removed with a 302; the local sign-in and sign-out routes answer here.
    if (url.pathname.includes('//')) url.pathname = url.pathname.replace(/\/{2,}/g, '/');
    const originalPagePath = url.pathname;
    const language = languageRoute(portal, url, req.method);
    rememberLocale(req, res, language?.code);
    const zoneCookie = visitorZoneCookie(req.headers.cookie);
    if (zoneCookie) res.appendHeader('set-cookie', zoneCookie);
    if (language?.kind === 'redirect') {
      // The platform's language redirect carries its page caching headers (live 302 to /SignIn).
      const { vary: _languageVary, ...languageHeaders } = PAGE_HEADERS; // NOSONAR: binding is excluded from the rest object or is a placeholder
      res.writeHead(language.status, {
        location: language.location,
        'content-type': 'text/html; charset=utf-8',
        ...languageHeaders,
        'x-frame-options': siteHeaders(portal)['x-frame-options'],
        'x-sim-route': 'language',
      });
      return res.end();
    }
    if (language?.kind === 'rewrite') url.pathname = language.pathname;
    const selectedLanguage = requestLocale(req, url, language?.code);
    const pageAccessOptions = { now: store.clock.now(), languageId: selectedLanguage?.id, previewCookie };
    // With Authentication/Registration/Enabled false, /register and /Account/Login/Register answer the platform's 404s
    // (lib/platform-fixed-answers.mjs); with registration enabled they keep the routes below.
    const registrationClosed =
      ['GET', 'HEAD'].includes(req.method) && !authenticationSettings(portal).registration
        ? registrationDisabledAnswer(url.pathname, { exportedPage: Boolean(exportedPageFor(portal, url.pathname)) })
        : null;
    if (registrationClosed) {
      res.writeHead(registrationClosed.status, {
        ...registrationClosed.headers,
        'x-sim-route': 'registration-disabled',
      });
      return res.end(req.method === 'HEAD' ? undefined : registrationClosed.body);
    }
    // /Register is the platform's invitation redemption page (the sign-in page's "Redeem
    // invitation" tab); locally it is the RedeemInvitation route.
    // Its invitation= query (the Send Invitation email's link) prefills the code (hosted session F4 AUTH-05d).
    if (/^\/register\/?$/i.test(url.pathname) && !exportedPageFor(portal, url.pathname)) {
      const back = returnUrlParameter(url.searchParams);
      const invitation = url.searchParams.get('invitation');
      url.pathname = '/Account/Login/RedeemInvitation';
      const query = new URLSearchParams();
      if (back) query.set('ReturnUrl', back);
      if (invitation) query.set('invitation', invitation);
      url.search = query.size ? `?${query}` : '';
    }
    // External sign-in: ExternalLogin, the provider's response at the reply URL,
    // ExternalLoginCallback, RedeemInvitation, LogOff and the default-provider redirect.
    const requestLanguage = { language: selectedLanguage?.code ?? null, languageId: selectedLanguage?.id ?? null };
    if (await externalSignIn.route(req, res, url, requestLanguage)) return;
    const signInRoute = authRoute(url.pathname, req.method, { loginPath: loginPath(portal) });
    if (signInRoute) return authenticate(req, res, url, signInRoute);
    let formParams = {};
    let nativeEntries = null;
    let nativeFiles = [];
    const nativePostbackEnabled = nativeFormTransport(readObserved()) === 'postback';
    const postedPage =
      req.method === 'POST' &&
      localizedPortalPage(
        portal.pages.find((page) => normalizePortalPath(page.url) === normalizePortalPath(url.pathname)),
        selectedLanguage?.id,
      );
    const postedTemplate =
      postedPage && portal.pageTemplates.find((template) => template.id === postedPage.pageTemplateId);
    // Exported Liquid AJAX pages often use POST for DataTables filters. Rendering
    // those pages is a read operation; record mutations remain on the Web API.
    if (postedPage && (postedTemplate?.useHeaderFooter === false || nativePostbackEnabled)) {
      const contentType = (req.headers['content-type'] ?? 'application/x-www-form-urlencoded')
        .split(';')[0]
        .trim()
        .toLowerCase();
      const bytes = await rawBody(
        req,
        nativePostbackEnabled && contentType === 'multipart/form-data' ? MAX_FORM_BODY : undefined,
      );
      // A WebForms page whose form carries a file input posts multipart/form-data (live
      // item-edit captures); its text controls decode like the URL-encoded postback.
      const multipart =
        nativePostbackEnabled && contentType === 'multipart/form-data'
          ? await multipartControls(bytes, req.headers['content-type'])
          : null;
      if (contentType === 'application/x-www-form-urlencoded' || multipart) {
        const controls = multipart ?? new URLSearchParams(bytes.toString('utf8'));
        if (nativePostbackEnabled && controls.has('__EVENTTARGET')) {
          // The page's own __VIEWSTATE carries the anti-forgery key (lib/platform.mjs viewStateWithKey);
          // a body token, when sent, must match too.
          const tokens = controls.getAll('__RequestVerificationToken');
          const verified = tokens.length
            ? tokens.length === 1 && pageToken(req, tokens[0])
            : pageToken(req, nativeViewStateKey(controls.get('__VIEWSTATE')));
          if (!verified) throw portalTokenRefusal(tokens.length > 0 || controls.has('__VIEWSTATE'));
          // The captcha refresh is an ASP.NET AJAX partial postback answered with the update panel delta.
          const captchaTarget = /^(.+\$captcha)\$CaptchaLinkButton$/.exec(controls.get('__EVENTTARGET') ?? '');
          if (captchaTarget && /^delta=true$/i.test(String(req.headers['x-microsoftajax'] ?? ''))) {
            const delta = captchaRefreshDelta(captchaTarget[1], url.pathname, controls);
            res.writeHead(200, {
              'cache-control': 'private',
              'content-type': 'text/plain; charset=utf-8',
              vary: 'Accept-Encoding',
              'x-frame-options': siteHeaders(portal)['x-frame-options'],
              'content-length': Buffer.byteLength(delta),
            });
            return res.end(delta);
          }
          nativeEntries = [...controls];
          nativeFiles = controls.files ?? [];
          const context = trace.getStore();
          // An auto-generated step form's posted __VIEWSTATE names the tab the page showed and the
          // earlier tabs' values: the page renders that tab first so the postback decodes against it.
          const carried = decodeNativeViewState(controls.get('__VIEWSTATE'));
          if (context && carried)
            context.nativePostbackState = {
              kind: 'entityform',
              formId: carried.form,
              autoStep: carried.autoStep,
              values: carried.values,
              lookups: carried.lookups,
              outcome: { type: 'none' },
            };
          if (context && !context.visitor && !webFormSessionOwner(currentIdentity())) {
            const started = newVisitor(visitorName());
            context.visitor = started.id;
            res.appendHeader('set-cookie', started.cookie);
          }
        } else formParams = Object.fromEntries(controls);
      } else if (contentType === 'application/json') {
        try {
          formParams = bytes.length ? JSON.parse(bytes.toString('utf8')) : {};
        } catch {
          throw error('Request body must be valid JSON.');
        }
        if (
          !formParams ||
          Array.isArray(formParams) ||
          typeof formParams !== 'object' ||
          Object.values(formParams).some((value) => value !== null && typeof value === 'object')
        )
          throw error('Liquid request parameters must be scalar values.');
      } else throw error('Liquid page POST requires URL-encoded or JSON parameters.', 415);
      // A URL-encoded post that names no form control renders the page, like a page without header and footer (recorded live
      // 2026-12-22, two equal runs). It changes no data: only a postback with its token reaches a form. The other content
      // types were not recorded.
      const rendered = nativeEntries || contentType === 'application/x-www-form-urlencoded';
      if (nativePostbackEnabled && postedTemplate?.useHeaderFooter !== false && !rendered)
        throw error('Native form postback target required.', 400, 'InvalidNativePostback');
    } else if (
      nativePostbackEnabled &&
      req.method === 'POST' &&
      /^\/_portal\/modal-form-template-path(?:\/[^/]+)?\/?$/i.test(url.pathname)
    ) {
      const contentType = String(req.headers['content-type']);
      // The dialog's form posts multipart controls once it holds a file input, as a page's form does.
      const multipart = /^multipart\/form-data\s*;/i.test(contentType);
      if (!multipart && !contentType.startsWith('application/x-www-form-urlencoded'))
        throw error('Native form postback requires URLencoded or multipart controls.', 415);
      const controls = multipart
        ? await multipartControls(await rawBody(req, MAX_FORM_BODY), contentType)
        : new URLSearchParams((await rawBody(req)).toString('utf8'));
      nativeFiles = controls.files ?? [];
      // The same rule as a page postback: a body token, or the document's own __VIEWSTATE key.
      const tokens = controls.getAll('__RequestVerificationToken');
      const verified = tokens.length
        ? tokens.length === 1 && pageToken(req, tokens[0])
        : pageToken(req, nativeViewStateKey(controls.get('__VIEWSTATE')));
      if (!verified) throw portalTokenRefusal(tokens.length > 0 || controls.has('__VIEWSTATE'));
      nativeEntries = [...controls];
    } else if (!['GET', 'HEAD'].includes(req.method)) throw error('Use the local Web API for writes.', 405);
    if (/^\/_portal\/modal-form-template-path(?:\/[^/]+)?\/?$/i.test(url.pathname)) {
      /* NOSONAR: identical bodies capture different state */ const normalizeId = (value) =>
        String(value ?? '')
          .replace(/[{}]/g, '')
          .toLowerCase();
      let websiteSegment;
      try {
        websiteSegment = decodeURIComponent(url.pathname.split('/')[3] ?? '');
      } catch {
        throw error('Malformed modal website identifier.');
      }
      const modalConfig = config();
      // The platform ignores the website segment's value but needs one.
      if (!websiteSegment) throw error('The modal route needs a website segment.', 404);
      const requestedForm = url.searchParams.get('entityformid') ?? url.searchParams.get('entityform');
      const definition = portal.forms.find((form) => normalizeId(form.id) === normalizeId(requestedForm));
      const formIdentity = currentIdentity();
      // Without a form the route answers an empty document with the platform's assets and no record: signed in, and signed
      // out for an address without a query (both recorded; a query signed out is not, so it keeps the 404). A configured
      // identity without a session is no visitor.
      const emptyModal =
        requestedForm === null &&
        (formIdentity.contactId ? Boolean(trace.getStore()?.auth?.session?.contactId) : url.searchParams.size === 0) &&
        ['GET', 'HEAD'].includes(req.method) &&
        modalConfig.mode === 'local' &&
        ![...url.searchParams.keys()].some((key) => key !== 'pageid' && /^(?:entityform(?:id)?|pageid)$/i.test(key));
      if ((!requestedForm || !definition) && !emptyModal) throw error('An exported entityformid is required.', 404);
      const requestedPage = url.searchParams.get('pageid');
      const explicitPage = requestedPage
        ? portal.pages.find((page) => normalizeId(page.id) === normalizeId(requestedPage))
        : null;
      if (requestedPage && !explicitPage) throw error('The modal parent page is not exported.', 404);
      if (explicitPage) {
        const access = pageAccess(portal, explicitPage, formIdentity, pageAccessOptions);
        if (!access.allowed)
          throw error(access.diagnostics?.[0]?.message || 'Page access denied.', access.status ?? 403, access.code);
      }
      if (emptyModal && ['GET', 'HEAD'].includes(req.method)) {
        const queryValidation = pageQueryRefusal(url, modalConfig.observed);
        if (queryValidation) throw error(queryValidation.message, queryValidation.status, queryValidation.code);
      }
      const page = explicitPage ?? {
        id: null,
        parentId: null,
        url: url.pathname,
        name: 'Portal form',
        title: 'Portal form',
        metadata: {},
      };
      // A form body and its nested Liquid/styles/layout belong to the source
      // selected before its first asynchronous read, including a postback's
      // existing second render. A concurrent reload must not relabel it.
      const modalRenderer = renderer,
        renderedRevision = revision;
      const context = modalRenderer.contextForPage(page, url.pathname + url.search, {
        user: formIdentity,
        languageCode: selectedLanguage?.code ?? null,
        previewCookie,
      });
      if (!explicitPage) {
        context.page = null;
        context.sitemap.current = null;
      }
      const collected = [];
      // The form's render provenance reports (lib/component-provenance.mjs), of the form's last render.
      let modalComponents = [],
        modalExplicit = [],
        modalFormHtml = '';
      const renderModalForm = async () => {
        if (!definition) return '';
        modalComponents = [];
        modalExplicit = [];
        modalFormHtml = await renderComponent('entityform', definition.id, context, {
          onComponentRendered: (item) => modalComponents.push(item),
          onProgressRendered: (item) => modalExplicit.push(item),
          portal,
          store,
          readProvider,
          canRunFormWorkflow,
          args: { id: definition.id },
          metadata: modelMetadata(),
          globalChoices: localPortalGlobalChoices(),
          config: config(),
          modal: true,
          // A modal form draws the same trusted local CAPTCHA challenge as its page form.
          issueCaptcha: issueFormCaptcha,
          observed: observedSnapshot(),
          onNativePostbackDescriptor: nativePostbackEnabled ? (item) => collected.push(item) : null,
          nativePostbackState: trace.getStore()?.nativePostbackState,
          codeComponent: (spec) =>
            renderCodeComponent({
              ...spec,
              portal,
              catalog: codeComponents,
              platformLibraries: pcfPlatform.libraries,
              metadata: modelMetadata(),
              columnFacts: portalColumnFacts(),
              language: context?.__language ?? portal.language,
              mappings: codeComponentMappings(store.state.mappings),
              diagnostic: (entry) => recordPageFinding(entry, url.pathname),
            }),
          // The modal form is its own document: its field hosts write the platform libraries once for it.
          pcfPlatformScripts: (pageState) => pcfPlatformScripts(pcfPlatform.libraries, pageState),
          diagnostic: (entry) => recordPageFinding(entry, url.pathname),
          sourceDependencies,
          richTextCompatibility: richTextCompatibility(),
          managedControls: config().managedControls ?? config().shellProfile?.managedControls,
          schemas: {
            ...solutionMetadata.componentSchemas,
            ...config().componentSchemas,
          },
          renderLiquid: (source, ctx) => modalRenderer.renderString(source, ctx),
        });
        return modalFormHtml;
      };
      let html = await renderModalForm();
      if (nativeEntries) {
        const submission = resolveNativeFormSubmission(nativeEntries, collected, url.href);
        let response;
        try {
          const { result, context } = await submitStagedNativePostback(
            nativeEntries,
            collected,
            formSubmissionOptions(formIdentity, trace.getStore()?.visitor, url, req),
            nativeFiles,
          );
          response = nativePostbackResponse({ result, context, values: submission.body.values });
        } catch (error_) {
          response = nativePostbackResponse({
            error: error_,
            context: submission.context,
            values: submission.body.values,
            observed: observedSnapshot(),
            portal,
          });
          trace.getStore().error = error_;
          recordDiagnostic({
            ...(unreportedFinding(error_) ?? {
              code: error_.code ?? 'FORM_SAVE_FAILED',
              message: error_.message,
            }),
            path: url.pathname,
            ...(response.state?.outcome?.requestId ? { errorId: response.state.outcome.requestId } : {}),
          });
        }
        if (response.location) return postbackRedirect(res, response, portal);
        retainStagedAttachments(response.state, nativeEntries, collected);
        trace.getStore().nativePostbackState = response.state;
        html = await renderModalForm();
        // Form.aspx registers a startup script after ItemSaved: the grid that opened the dialog
        // closes it on "Success"; a lookup's create dialog (?lookup=) receives the saved record.
        if (response.state?.outcome && response.state.outcome.type !== 'error' && !response.state.validationErrors) {
          const message = url.searchParams.get('lookup')
            ? JSON.stringify({
                type: 'Success',
                name: response.state.savedName ?? '',
                id: response.state.savedId ?? null,
              })
            : 'Success';
          // The message holds a record name: a < stays inside the script string (it cannot close the element).
          const escapedLt = String.raw`\u003c`;
          const payload = JSON.stringify(message).replaceAll('<', escapedLt);
          html += `<script type="text/javascript">window.parent.postMessage(${payload}, "*");</script>`;
        }
      }
      const resource = (entry, type) => renderShellResource(entry, type, { localOnly: true });
      // Native modal document: the platform bundles in the layout's order with
      // the WebForms resources inside content_form (lib/platform-manifest.mjs). Without a
      // capture the Bootstrap slot is the site's bootstrap.min.css web file, else the
      // platform's own (platformBootstrapPath).
      const bootstrapFile = portal.webFiles.find((f) => /\/bootstrap\.min\.css$/i.test(f.url));
      const sourceStyles = await modalRenderer.contentStylesheets(
        explicitPage ?? servicePages(portal).home ?? page,
        context,
      );
      const variant = bootstrapVariant(portal.settings);
      const modalPlatform = platformShell({
        variant,
        profile: config().shellProfile ?? null,
        websiteId: portal.website.id ?? portal.website.adx_websiteid ?? portal.website.mspp_websiteid,
        languageCode: context.website?.selected_language?.code ?? 'en-US',
        bootstrap: sourceStyles.bootstrap || resource(bootstrapFile?.url ?? platformBootstrapPath(variant), 'css'),
        renderStyles: (paths) => paths.map((p) => resource(p, 'css')).join(''),
      });
      const remaining = modalPlatform.remaining;
      const styles =
        remaining.stylesheets.map((p) => resource(p, 'css')).join('') +
        formContentStyles(sourceStyles.content, config().shellProfile);
      const configuredHeadScripts = [...remaining.headScripts, ...remaining.beforeContentScripts];
      const headScripts = configuredHeadScripts.map((p) => resource(p, 'js')).join('');
      const aspNetScripts = remaining.bodyScripts
        .filter(isAspNetScript)
        .map((p) => resource(p, 'js'))
        .join('');
      const bodyScripts = [...remaining.bodyScripts.filter((p) => !isAspNetScript(p)), ...remaining.afterFooterScripts]
        .map((p) => resource(p, 'js'))
        .join('');
      // The platform's page caching headers (live modal document response).
      const headers = {
        'content-type': 'text/html; charset=utf-8',
        ...PAGE_HEADERS,
        ...(trace.getStore()?.nativePostbackState?.outcome?.requestId
          ? { 'x-ms-request-id': trace.getStore().nativePostbackState.outcome.requestId }
          : {}),
      };
      Object.assign(headers, siteHeaders(portal, { confinement: confinementPolicy(), kind: 'page' }));
      // Native modal form page (Form.aspx): content_form wraps the static
      // EntityFormControl; its empty anti-forgery holder uses the portal-scoped URL.
      // The platform serves it through the layout master (live evidence): the layout frame of a
      // document outside the site map (lib/liquid.mjs serviceLayout) and the platform chrome.
      const scopedSite = normalizeId(
        portal.website.id ?? portal.website.adx_websiteid ?? portal.website.mspp_websiteid,
      );
      const layout = await modalRenderer.serviceLayout(url.pathname + url.search, {
        user: formIdentity,
        languageCode: selectedLanguage?.code ?? null,
      });
      const modalAntiForgeryPath = `/_portal/${scopedSite}/Layout/GetAntiForgeryToken`;
      const modalIndex = renderer.sourceIndex();
      // A nonce policy (the 'nonce' placeholder): the modal document's own scripts get the response's nonce.
      const scriptNonce = pageScriptNonce(portal);
      const proving = provenanceDestination(req) || Boolean(scriptNonce);
      // The markup the builder writes itself, bound as the document's platform pass binds it (platformDocumentTags).
      const modalTags = platformDocumentTags({ portal, index: modalIndex, part: 'modal-form' });
      const built = (text) => (proving ? platformFragment(text, modalTags) : text);
      let modalContent = null;
      const modalForm = webFormsForm({
        id: 'content_form',
        action: url.pathname + url.search,
        content: html,
        aspNetScripts,
        onContent: (range) => {
          modalContent = range;
        },
      });
      // The form's own markup names its basic form, FormXml controls, tabs, sections and columns
      // (lib/component-provenance.mjs); the modal form document around it is the platform's (platform-shell:modal-form),
      // its chrome, anti-forgery holder and the local compatibility adapters their own shell parts.
      const modalContentProof =
        proving && definition
          ? {
              html,
              renderProvenance:
                componentRenderResult(modalFormHtml, {
                  components: modalComponents,
                  explicit: modalExplicit,
                  index: modalIndex,
                  tag: 'entityform',
                  args: { id: definition.id },
                })?.renderProvenance ?? [],
            }
          : null;
      // The content's last characters past the form's own render are the startup script the document appends.
      const modalFormFragment = proving
        ? builtFormFragment(modalForm, modalContentProof, modalContent, modalTags, html.length - modalFormHtml.length)
        : modalForm;
      const modalFragment = joinRenderFragments(
        `<!doctype html>${layout.html}<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta http-equiv="X-UA-Compatible" content="IE=edge"><title>${layout.title}</title>`,
        headStartFragment(modalPlatform, {
          index: modalIndex,
          bootstrapMarkup: sourceStyles.bootstrapSnippet ? sourceStyles.bootstrap : null,
          ...(proving ? { tags: modalTags } : {}),
        }),
        built(`${styles}${headScripts}`),
        proving ? layout.headFragment : layout.head,
        built(modalPlatform.headEnd),
        built(/MultiSelectPicklist\.UpdMSPicklistControl/.test(html) ? modalPlatform.controlsStyle : ''),
        `</head>${layout.body}`,
        built(modalPlatform.bodyOpen),
        layout.chromeFragment ?? layout.chrome,
        platformFragment(antiForgeryHolder(modalAntiForgeryPath), { component: shellComponent('antiforgery') }),
        built(
          `${modalPlatform.bodyStart}<div id="content-container" class="container wrapper-body" role="main"><div id="content"><div id="mainContent">`,
        ),
        modalFormFragment,
        built(
          `</div></div></div>${modalPlatform.afterContent}${bodyScripts}${modalPlatform.afterFooter}</body></html>`,
        ),
      );
      const modalAdapters = runtimeCompatibilityEdits(modalFragment.text, sourceDependencies, configuredHeadScripts)
        .map((edit) => ({
          ...edit,
          ...platformFragment(edit.text, { component: shellComponent('compatibility-adapter') }),
        }))
        .reverse();
      const modalComposed = applyRenderEdits(modalFragment, modalAdapters);
      let modalDocument = injectRuntimeCompatibility(modalFragment.text, sourceDependencies, configuredHeadScripts);
      const modalProvenance = provenanceDestination(req)
        ? platformDocumentFragment(modalComposed, { portal, index: modalIndex, part: 'modal-form' })
        : null;
      // The composed fragment proves the document only when it is the document answered; otherwise nothing is proved.
      const modalNonced = builtDocumentNonces(scriptNonce, {
        html: modalDocument,
        proved: modalComposed,
        provenance: modalComposed.text === modalDocument ? modalProvenance : null,
        index: modalIndex,
        pathname: url.pathname,
      });
      let modalTraced = modalNonced?.provenance ? modalNonced : null;
      if (modalProvenance && !modalTraced)
        modalTraced = finalizePortalProvenance({ fragment: modalProvenance, index: modalIndex });
      const traceModal = modalTraced && modalComposed.text === modalDocument;
      if (modalNonced && !traceModal) modalDocument = modalNonced.html;
      Object.assign(
        headers,
        builtDocumentPolicyHeaders(scriptNonce, modalNonced?.scriptPolicy, {
          confinement: confinementPolicy(),
          kind: 'page',
        }),
      );
      const refreshModalProof = publishRenderProof(headers, traceModal ? modalTraced.provenance : null);
      answerWithScriptNonces(res, scriptNonce, refreshModalProof);
      const modalToken = requestTokens.issue(req, res);
      res.writeHead(200, headers);
      for (const item of formStyleDiagnostics(modalDocument, config().shellProfile))
        recordPageFinding(item, url.pathname);
      // The local head goes in here, once, with its proof. The statement that answers below keeps the text its
      // reviewed CodeQL disposition is matched by: its own injectLocalHead call finds every asset already there, and
      // the proof is shown the document through `sent`.
      // Under a nonce policy the scripts added from here on carry the response's marker (answerWithScriptNonces).
      const modalInjected = scriptNonce?.injected ?? null;
      const document = injectLocalHead(
        traceModal ? modalTraced.html : modalDocument,
        localOverrides,
        traceModal ? modalTraced.provenance : null,
        { injectedScripts: modalInjected },
      );
      return res.end(
        injectPageRuntime(
          frameReadiness.decorate(injectLocalHead(document, localOverrides), {
            path: url.pathname,
            observed: observedSnapshot(),
            head: req.method === 'HEAD',
            injectedScripts: modalInjected,
          }),
          modalToken,
          renderedRevision,
          formIdentity,
          trace.getStore()?.spanId,
          siteLanguageCodes(),
          {
            rootTraceId: trace.getStore()?.traceSpan?.traceId,
            sent: refreshModalProof,
            injectedScripts: modalInjected,
          },
        ),
      );
    }
    const localResource = ['GET', 'HEAD'].includes(req.method) && (await localResources.answer(url.pathname));
    if (localResource) {
      const { status, contentType, body } = localResource;
      const isDocument = /^text\/html\b/i.test(contentType);
      const policy = confinementPolicy();
      res.writeHead(status, {
        'content-type': contentType,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-sim-local-only': 'resource',
        // A framed local document is confined as the page around it is.
        ...(policy ? { 'content-security-policy': policy } : {}),
      });
      if (req.method === 'HEAD') return res.end();
      return res.end(isDocument ? portalAssets(body.toString('utf8')) : body);
    }
    const localHeadAsset = localOverrides.assets.find((asset) => asset.url === url.pathname);
    if (localHeadAsset && ['GET', 'HEAD'].includes(req.method)) {
      const body = await readLocalFile(localHeadAsset.file, { root: localHeadAsset.root, maxBytes: 8 * 1024 * 1024 });
      res.writeHead(200, {
        'content-type':
          localHeadAsset.kind === 'scripts' ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8',
        'cache-control': 'no-store',
        'x-sim-local-only': 'head',
      });
      return res.end(req.method === 'HEAD' ? undefined : body);
    }
    const localRuntimeAssets = new Map([
      ['/__sim-static/vendor/jquery.min.js', createRequire(import.meta.url).resolve('jquery/dist/jquery.min.js')],
      ['/__sim-static/vendor/moment.min.js', createRequire(import.meta.url).resolve('moment/min/moment.min.js')],
      ['/__sim-static/vendor/datetimepicker-compat.js', new URL('./lib/datetimepicker-compat.js', import.meta.url)],
      [
        '/__sim-static/vendor/bootstrap-plugins-compat.js',
        new URL('./lib/bootstrap-plugins-compat.js', import.meta.url),
      ],
      ['/__sim-static/vendor/jqueryui-dialog-compat.js', new URL('./lib/jqueryui-dialog-compat.js', import.meta.url)],
      ['/__sim-static/jqueryui-dialog-compat.css', new URL('./lib/jqueryui-dialog-compat.css', import.meta.url)],
      ['/__sim-static/vendor/date-format-compat.js', new URL('./lib/date-format-compat.js', import.meta.url)],
      ['/__sim-static/vendor/footer-spacing-compat.js', new URL('./lib/footer-spacing-compat.js', import.meta.url)],
      ['/__sim-static/vendor/footer-overlap-check.js', new URL('./lib/footer-overlap-check.js', import.meta.url)],
      [PAGES_CLIENT_API_SCRIPT, PAGES_CLIENT_API_FILE],
    ]);
    const fontName = /^\/fonts\/(glyphicons-halflings-regular\.(?:eot|svg|ttf|woff2?))$/i.exec(url.pathname)?.[1];
    const fontRuntimeAsset = fontName ? new URL(`./lib/bootstrap-fonts/${fontName}`, import.meta.url) : null;
    const legacyJqueryUiObserved =
      readObserved()?.legacyJqueryUiScript !== 'dialog-adapter' && LEGACY_JQUERY_UI_SCRIPT.test(url.pathname);
    // The observed empty answer never replaces a file the platform serves under that name: a captured platform file
    // with a body is served from the asset cache below, and the one name hosted sites serve as a file is answered as
    // by default.
    const legacyJqueryUiCaptured =
      legacyJqueryUiObserved && cache
        ? Boolean((await cache.get(url.pathname + url.search, { origin: live.origin }))?.body?.length)
        : false;
    const legacyJqueryUiEmpty = legacyJqueryUiObserved && !legacyJqueryUiCaptured && emptyLegacyJqueryUi(url.pathname);
    // With observed.legacyJqueryUiScript dialog-adapter the legacy jQuery UI include is Mirage's dialog adapter when the
    // sources open dialogs.
    const runtimeAsset =
      localRuntimeAssets.get(url.pathname) ??
      (!legacyJqueryUiEmpty &&
      !legacyJqueryUiCaptured &&
      sourceDependencies.jqueryUiDialog &&
      LEGACY_JQUERY_UI_SCRIPT.test(url.pathname)
        ? new URL('./lib/jqueryui-dialog-compat.js', import.meta.url)
        : fontRuntimeAsset);
    // The include answers as hosted sites did: 200, an empty body and no
    // content type, which a browser refuses to run under nosniff. Pages get jQuery UI from the preform bundle; a document
    // without it gets the local dialog adapter instead (lib/source-dependencies.mjs runtimeCompatibilityPaths).
    if (legacyJqueryUiEmpty && !runtimeAsset && ['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(200, { ...PAGE_HEADERS, ...siteHeaders(portal, { kind: 'page' }), 'content-length': 0 });
      return res.end();
    }
    if (runtimeAsset) {
      if (!['GET', 'HEAD'].includes(req.method)) throw error('Local compatibility assets require GET or HEAD.', 405);
      const body = await fs.readFile(runtimeAsset);
      let fontMime = 'image/svg+xml';
      if (fontName?.endsWith('.woff2')) fontMime = 'font/woff2';
      else if (fontName?.endsWith('.woff')) fontMime = 'font/woff';
      else if (fontName?.endsWith('.ttf')) fontMime = 'font/ttf';
      else if (fontName?.endsWith('.eot')) fontMime = 'application/vnd.ms-fontobject';
      res.writeHead(200, {
        'content-type': fontRuntimeAsset ? fontMime : `${mime(url.pathname)}; charset=utf-8`,
        'cache-control': 'no-cache',
        'x-sim-resource-provider': 'local-compatibility',
      });
      return res.end(req.method === 'HEAD' ? undefined : body);
    }
    // Absolute sign-in redirects use the origin of the request (listenerVerdictOf admits only the listener's own Host and the
    // listed public names).
    const routeOptions = {
      origin: siteOrigin(),
      languageCode: selectedLanguage?.code,
      returnUrl: originalPagePath + url.search,
    };
    // The host's own folders answer before any portal page (lib/host-directories.mjs HOST_DIRECTORIES); an anonymous
    // visitor at a folder gets the denied-page sign-in redirect below. Only GET and HEAD were captured. With
    // observed.hostDirectories portal the site answers these paths as any other.
    const hostDirectory =
      ['GET', 'HEAD'].includes(req.method) && readObserved()?.hostDirectories !== 'portal'
        ? hostDirectoryOf(originalPagePath)
        : null;
    const hostDirectoryIdentity = hostDirectory ? currentIdentity() : null;
    const hostDirectoryAnswer = hostDirectoryResponse(hostDirectory, {
      origin: siteOrigin(),
      search: url.search,
      signedIn: Boolean(hostDirectoryIdentity?.contactId ?? hostDirectoryIdentity?.id),
    });
    if (hostDirectoryAnswer) {
      res.writeHead(hostDirectoryAnswer.status, { ...hostDirectoryAnswer.headers, 'x-sim-route': 'host-directory' });
      return res.end(req.method === 'HEAD' ? undefined : hostDirectoryAnswer.body);
    }
    const hostDirectoryDenied = hostDirectory
      ? deniedPageRoute(portal, url, hostDirectoryIdentity, { code: 'HOST_DIRECTORY' }, routeOptions)
      : null;
    // Before any web file: the rule is about the path, whatever answers there. HEAD takes the answer of GET.
    const pageObserved = observedSnapshot();
    const readsAddress = ['GET', 'HEAD'].includes(req.method);
    const pathRefusal = readsAddress ? pagePathRefusal(url, pageObserved) : null;
    if (pathRefusal) throw addressRefusal(pathRefusal);
    const key = normalizePortalPath(url.pathname);
    // A page bound to an inactive page template is not found (portal-records.mjs pageTemplateInactive).
    const knownPage = portal.pages.find(
      (page) =>
        normalizePortalPath(page.url) === key &&
        !pageTemplateInactive(portal, localizedPortalPage(page, selectedLanguage?.id)),
    );
    const codeSite = portal.codeSite?.entryFile && ['GET', 'HEAD'].includes(req.method) ? portal.codeSite : null;
    const codeSiteRoot = codeSite ? portal.pages.find((page) => normalizePortalPath(page.url) === '/') : null;
    // A code site's build files are its web files (the landing page among them), with case-insensitive paths.
    const compiled =
      codeSiteRoot && !knownPage && !hostDirectoryDenied
        ? await resolveCompiledCodeSiteFile(codeSite, url.pathname)
        : null;
    const compiledFile = compiled?.file ?? null;
    // A path ending with "/" is looked up as a page first (legacy slash rule); a web file
    // answers only when no page has that URL.
    const pageFirst = url.pathname.endsWith('/') && knownPage;
    const isRequested = (file) => normalizePortalPath(file.url) === key;
    const emptyBootstrap = pageFirst ? null : emptyBootstrapFiles(portal).find(isRequested);
    const webFile = pageFirst ? null : (portal.webFiles.find(isRequested) ?? emptyBootstrap);
    const webFileIdentity = webFile ? currentIdentity() : null;
    const webFileAccess = webFile ? pageAccess(portal, webFile, webFileIdentity, pageAccessOptions) : null;
    // A web file outside its release or expiration dates is not visible (Learn, web files): it is absent, as an unknown path is.
    const asset = webFileAccess?.code === 'WEB_FILE_NOT_RELEASED' ? null : webFile;
    // Routing : a denied web file follows the denied-page outcome below.
    // A build file belongs to its folder's page, as the upload stores it (code-site.mjs codeSiteUploadPages), so that page's
    // access rules hold for it.
    const compiledFilePage = () => {
      const folders = path.relative(codeSite.compiledDir, path.dirname(compiledFile)).split(path.sep).filter(Boolean);
      for (; folders.length; folders.pop()) {
        const folderKey = normalizePortalPath('/' + folders.map(encodeURIComponent).join('/'));
        const folderPage = portal.pages.find((page) => normalizePortalPath(page.url) === folderKey);
        if (folderPage) return folderPage;
      }
      return codeSiteRoot;
    };
    const compiledAccess =
      compiledFile && !webFile
        ? pageAccess(
            portal,
            { file: compiledFile, metadata: { parentpageid: compiledFilePage().id } },
            currentIdentity(),
            pageAccessOptions,
          )
        : null;
    const assetAccess = asset ? webFileAccess : compiledAccess;
    const deniedRoute =
      hostDirectoryDenied ??
      (assetAccess && !assetAccess.allowed
        ? deniedPageRoute(portal, url, currentIdentity(), assetAccess, routeOptions)
        : null);
    if (compiledFile && assetAccess?.allowed) {
      const source = await readWebFileSource(compiledFile, codeSite.compiledDir, url.pathname);
      // As hosted code sites serve the uploaded build (lib/response-headers.mjs codeSiteFileHeaders): an HTML file is a
      // raw document without the portal shell, and compressible types are gzipped for a client that accepts it.
      const served = codeSiteFileHeaders({
        body: source,
        fileName: path.basename(compiledFile),
        caseVariant: compiled.caseVariant,
        caching:
          assetAccess.previewOnly || store.state.settings?.webFileCaching === 'revalidate' ? 'revalidate' : 'platform',
        fallbackType: mime(compiledFile),
        now: store.clock.now(),
      });
      const gzip = served.compress && acceptsGzip(req);
      const body = gzip ? gzipSync(source) : source;
      const headers = {
        ...siteHeaders(portal, { confinement: confinementPolicy(), kind: 'webFile', freshNonce: true }),
        ...served.headers,
        ...(gzip ? { 'content-encoding': 'gzip' } : {}),
        'content-length': body.byteLength,
        'x-sim-resource-provider': 'code-site-build',
        ...(assetAccess.previewOnly ? { 'cache-control': 'private, no-store' } : {}),
      };
      const status = notModified(req.headers, headers) ? 304 : 200;
      res.writeHead(status, headers);
      return res.end(req.method === 'HEAD' || status === 304 ? undefined : body);
    }
    if (asset && asset === emptyBootstrap && !deniedRoute) {
      // The recorded answer; later requests of the recording had a fixed text of 86 bytes as body.
      res.writeHead(404, {
        ...siteHeaders(portal, { confinement: confinementPolicy(), kind: 'webFile', freshNonce: true }),
        'cache-control': 'no-cache, no-store, must-revalidate',
        expires: '-1',
        'content-length': 0,
      });
      return res.end();
    }
    if (asset && !deniedRoute) {
      const name = String(
        asset.metadata?.filename ??
          asset.metadata?._attachment?.name ??
          path.basename(webFileSourceName(asset) || asset.url),
      );
      const cdn = webFileCdn(portal, asset, name, {
        req,
        identity: webFileIdentity,
        pathname: url.pathname,
        search: url.search,
        preview: previewCookie || webFileAccess.previewOnly,
        revalidate: store.state.settings?.webFileCaching === 'revalidate',
        local: localApplicationSessions(),
        now: pageAccessOptions.now,
      });
      const dated = webFileLastModified(portal);
      // Stays null for a cloud blob: it has no note, and whether a hosted site dates it is not recorded.
      let modified = null;
      // Web file headers as online (lib/response-headers.mjs): the attachment's type, the
      // record's disposition, platform caching, ETag with 304, HTTP/* settings.
      const sendFile = (body, contentType, extra = {}) => {
        const headers = {
          ...siteHeaders(portal, { confinement: confinementPolicy(), kind: 'webFile', freshNonce: true }),
          ...webFileHeaders({
            body,
            contentType,
            fileName: name,
            caching:
              webFileAccess.previewOnly || store.state.settings?.webFileCaching === 'revalidate'
                ? 'revalidate'
                : 'platform',
            disposition: webFileDisposition(asset.metadata),
            mimeCharset: portalObserved(portal, 'webFileMimeCharset'),
            modified,
            now: store.clock.now(),
          }),
          ...extra,
          ...(webFileAccess.previewOnly || cdn.private ? { 'cache-control': 'private, no-store' } : {}),
          ...cdn.headers,
          'content-length': Buffer.byteLength(body),
        };
        const unchanged = webFileNotModified(req.headers, headers, dated);
        if (unchanged && dated === 'content') delete headers['content-length'];
        res.writeHead(unchanged ? 304 : 200, headers);
        return res.end(unchanged ? undefined : body);
      };
      // Resolve cloud content before touching disk. An export is neither required nor a fallback for a missing object.
      if (
        String(siteSetting(portal, 'WebFiles/StorageLocation') ?? '')
          .trim()
          .toLowerCase() === 'azureblobstorage'
      ) {
        const source = await cdn.read(() => cloudWebFile(asset, name, url.pathname));
        return sendFile(source.body, asset.mimeType || mime(name), source.headers);
      }
      if (!hasWebFileSource(asset)) throw error('Web file has no exported attachment.', 404, 'WEB_FILE_SOURCE_MISSING');
      // Before the bytes are read, so that a file saved in between is never dated later than its content.
      if (dated === 'content') modified = await webFileModified(asset);
      // Bytes from a deployment profile need no file; `file` is then null.
      const { root, file } = asset.content
        ? { root: null, file: null }
        : await webFileSourcePaths(asset.root ?? portal.sourceDir, asset.file, url.pathname);
      const relative = file === null ? '' : path.relative(root, file);
      if (relative.startsWith('..') || path.isAbsolute(relative))
        throw error('Asset escaped the export directory.', 403);
      const stylesheet = await resolveObservedStylesheet(portal, asset, config().shellProfile?.observedStylesheets, {
        cache,
        origin: live.origin,
      });
      if (stylesheet.diagnostic) recordPageFinding(stylesheet.diagnostic, asset.url);
      if (stylesheet.body)
        return sendFile(stylesheet.body, stylesheet.contentType, {
          'x-sim-resource-provider': 'observed-stylesheet',
          'x-sim-source-sha256': stylesheet.baseline.sourceSha256,
          'x-sim-observed-sha256': stylesheet.baseline.sha256,
        });
      const observed = await resolveRichTextConfiguration(
        portal,
        asset,
        config().shellProfile?.richTextConfigurations,
        { cache, origin: live.origin },
      );
      if (observed.diagnostic) recordPageFinding(observed.diagnostic, asset.url);
      if (observed.body)
        return sendFile(observed.body, 'application/json', {
          'content-type': 'application/json',
          'x-sim-resource-provider': 'observed-richtext-json',
          'x-sim-source-sha256': observed.baseline.sourceSha256,
          'x-sim-observed-sha256': observed.baseline.sha256,
        });
      const sourceBytes = await cdn.read(() => asset.content ?? readWebFileSource(file, root, url.pathname), modified);
      modified = sourceBytes.modified;
      const originalBody = sourceBytes.body;
      let body = originalBody;
      let generatedDebugUrl = null;
      const typeName = file ?? asset.fileName;
      const contentType = asset.mimeType || mime(typeName),
        kind = assetKind(contentType, typeName);
      let jsonPayload = false;
      // A script is not decoded and parsed to find that it is no JSON text; anything else is parsed as before.
      if (kind === 'script' && (!Buffer.isBuffer(body) || mayBeJsonText(body))) {
        try {
          JSON.parse(body.toString('utf8'));
          jsonPayload = true;
        } catch {
          /* Non-JSON content follows the ordinary response or script path below. */
        }
      }
      // The maps name the file a debugger can open.
      const mapped = showsSourceMaps() && file !== null;
      const scriptDebugging = mapped && kind === 'script' && !jsonPayload;
      // The browser compares installed worker script bytes during updates. Keep that request on the authored variant.
      if (scriptDebugging && req.headers['service-worker'] !== 'script') {
        body = withFileSourceMap(body, file);
        if (!body.toString('utf8').includes('sourceURL=')) {
          generatedDebugUrl = pathToFileURL(file).href;
          body = Buffer.concat([body, Buffer.from('\n//# sourceURL=' + pathToFileURL(file).href + '\n')]);
        }
      } else if (mapped && kind === 'stylesheet' && !body.toString('utf8').includes('sourceMappingURL=')) {
        const text = body.toString('utf8');
        body = Buffer.concat([
          body,
          Buffer.from(`\n/*# sourceMappingURL=${identityMapUrl(file, text.split(/\r\n?|\n/).length, text)} */\n`),
        ]);
      }
      const responseHeaders = scriptDebugging ? { vary: 'Accept-Encoding, Service-Worker' } : {};
      Object.assign(responseHeaders, sourceBytes.headers);
      if (req.method === 'GET' && kind === 'script' && !jsonPayload) {
        const index = renderer.sourceIndex();
        const recordId = String(asset.id).replace(/[{}]/g, '').toLowerCase();
        const source = index.renderSources.values().find((item) => item.rawBytes && item.recordId === recordId);
        if (source && source.contentRevision === createHash('sha256').update(originalBody).digest('hex')) {
          const proofId = randomUUID();
          const { text: _text, file: _file, sourceDir: _root, ...sourceRef } = source; // NOSONAR: binding is excluded from the rest object or is a placeholder
          const wireText = body.toString('utf8'),
            bom = wireText.startsWith('\uFEFF') ? 1 : 0,
            generated = wireText.slice(bom);
          const script = {
            id: proofId + ':script:0',
            generatedHash: createHash('sha256').update(generated, 'utf8').digest('hex'),
            responseHash: createHash('sha256').update(body).digest('hex'),
            hashAlgorithm: 'sha256-utf8',
            ...scriptLineStarts(generated),
            url: url.pathname,
            mappings: [
              {
                generatedStart: 0,
                generatedEnd: source.text.length - bom,
                sourceRefId: source.id,
                sourceStart: bom,
                sourceEnd: source.text.length,
              },
            ],
            ...(generatedDebugUrl
              ? {
                  debugUrl: generatedDebugUrl,
                  debugUrlKey: createHash('sha256').update(generatedDebugUrl).digest('hex'),
                }
              : {}),
          };
          const access = randomBytes(32).toString('hex');
          scriptProofs.set(proofId, {
            access,
            proof: {
              version: 1,
              channel: 'mirage-resource',
              proofId,
              sourceRevision: index.sourceRevision,
              sourceRefs: [sourceRef],
              scriptProofs: [script],
              bindings: [],
              complete: true,
            },
          });
          while (scriptProofs.size > 128) scriptProofs.delete(scriptProofs.keys().next().value);
          responseHeaders['x-paqvilo-script-proof'] = proofId;
          responseHeaders['x-paqvilo-provenance-access'] = access;
        }
      }
      return sendFile(body, contentType, responseHeaders);
    }
    // The captcha challenge resources answer locally (the asset cache admits no Telerik resource URL).
    if (
      ['GET', 'HEAD'].includes(req.method) &&
      url.pathname.toLowerCase() === '/telerik.web.ui.webresource.axd' &&
      captchaResource(req, res, url, portal)
    )
      return;
    if (
      url.pathname === '/uclient/resources/styles/CRMMDL2.woff' &&
      !url.search &&
      ['GET', 'HEAD'].includes(req.method)
    ) {
      const readiness = config().shellProfile?.richTextReadiness;
      if (
        readiness?.nativeReady === true &&
        readiness.origin === live.origin &&
        readiness.nativeMissingCrmIconFont === true
      ) {
        res.writeHead(404, { 'content-length': 0 });
        return res.end();
      }
    }
    if (cache && !deniedRoute) {
      const cached = await cache.get(url.pathname + url.search, {
        origin: live.origin,
      });
      requirePageSource();
      if (cached) {
        res.writeHead(cached.status, {
          'cache-control': 'no-cache',
          ...cached.headers,
        });
        return res.end(cached.body);
      }
    }
    requirePageSource();
    // Routing (lib/redirects.mjs): page URLs end with "/" (case-insensitive);
    // the "Knowledge Article" site-marker route answers before redirects; unresolved
    // paths try redirects and the canonical slash (URL history only with
    // settings.urlHistoryRedirects = true) before the Page Not Found page (404);
    // denied pages redirect anonymous visitors to sign-in with the Access Denied page
    // as the body and render the Access Denied page (403) for signed-in visitors.
    // An application-relative path a script wrote unresolved (".../~/xrm-adx/...") redirects to the
    // application root, as ASP.NET does (live map list loader image), with its query and without repeated slashes: a
    // location that starts with "//" would name another site.
    const appRelative = /\/(?:~|%7e)(\/.*)$/i.exec(url.pathname);
    if (['GET', 'HEAD'].includes(req.method) && appRelative)
      return postbackRedirect(
        res,
        { status: 302, location: appRelative[1].replace(/\/{2,}/g, '/') + url.search },
        portal,
      );
    // A missing file under the platform's static areas (calendar loading image, live) is a plain
    // 404 without Vary, not the portal's Page Not Found page.
    if (['GET', 'HEAD'].includes(req.method) && /^\/areas\/.+\.[a-z0-9]+$/i.test(url.pathname)) {
      const { vary: _vary, ...page } = PAGE_HEADERS; // NOSONAR: binding is excluded from the rest object or is a placeholder
      res.writeHead(404, { ...page, 'content-type': 'text/html; charset=utf-8', 'content-length': 0 });
      return res.end();
    }
    const pageIdentity = currentIdentity();
    const exportedPage = !deniedRoute && (url.pathname.endsWith('/') || key === '/') ? knownPage : null;
    const markerRoute = exportedPage || deniedRoute ? null : siteMarkerRoute(portal, url);
    // A code site's application route (hosted session F5): no page, web file or build file at the path, and the path
    // is not a static file type. It renders the Page Not Found page (the Home page without one) with HTTP 200, the
    // landing document in place of its template output (lib/liquid.mjs codeSiteLanding).
    const spaPage =
      codeSiteRoot &&
      !deniedRoute &&
      !markerRoute &&
      !knownPage &&
      !webFile &&
      codeSiteNavigation(codeSite, url.pathname);
    const routedPage =
      exportedPage ?? markerRoute?.page ?? (spaPage ? (servicePages(portal).notFound ?? codeSiteRoot) : null);
    const access = routedPage ? pageAccess(portal, routedPage, pageIdentity, pageAccessOptions) : null;
    // The Profile site-marker page requires a signed-in user (platform profile page).
    const profile = servicePages(portal).profile;
    const signInRequired = Boolean(
      routedPage && access?.allowed && profile && routedPage.id === profile.id && !pageIdentity?.contactId,
    );
    const pageRouteOf = () => {
      if (!routedPage)
        return resolveUnmatchedRoute(portal, url, {
          readable: (page) => pageAccess(portal, page, pageIdentity, pageAccessOptions).allowed,
          urlHistory: store.state.settings?.urlHistoryRedirects === true,
        });
      if (!access.allowed) return deniedPageRoute(portal, url, pageIdentity, access, routeOptions);
      // An application route shows the Home page copy (the landing page): a visitor who may not read Home gets the
      // answer the root gives. Hosted handling of a restricted Home is not captured; this fails closed.
      if (spaPage) {
        const homeAccess = pageAccess(portal, codeSiteRoot, pageIdentity, pageAccessOptions);
        if (!homeAccess.allowed) return deniedPageRoute(portal, url, pageIdentity, homeAccess, routeOptions);
      }
      if (signInRequired)
        return deniedPageRoute(portal, url, pageIdentity, { code: 'PROFILE_SIGN_IN_REQUIRED' }, routeOptions);
      return null;
    };
    const route = deniedRoute ?? pageRouteOf();
    // The platform's robots.txt of a private site where nothing of the export answers: no web file, page, code-site
    // route, redirect or canonical match, only Page Not Found (lib/redirects.mjs platformRobotsResponse).
    const robots =
      !webFile &&
      !routedPage &&
      !deniedRoute &&
      route?.status === 404 &&
      ['PAGE_NOT_FOUND', 'UNMAPPED_RESOURCE'].includes(route.code) &&
      ['GET', 'HEAD'].includes(req.method)
        ? platformRobotsResponse(portal, url, store.clock.now())
        : null;
    if (robots) {
      res.writeHead(robots.status, {
        ...siteHeaders(portal, { confinement: confinementPolicy(), kind: 'webFile' }),
        ...robots.headers,
      });
      return res.end(req.method === 'HEAD' ? undefined : robots.body);
    }
    if (route?.kind === 'redirect' && !route.page) {
      res.writeHead(route.status, {
        location: locationHeader(
          route.source === 'canonical' && language?.kind === 'rewrite'
            ? `/${language.code}${route.location}`
            : route.location,
        ),
        'cache-control': 'no-store',
        'x-sim-route': route.source ?? 'redirect',
      });
      return res.end();
    }
    // A missing build file of a code site is the platform's plain 404 document, not the Page Not Found page.
    if (!routedPage && route?.status === 404 && codeSiteRoot && codeSiteMissingFile(codeSite, url.pathname)) {
      recordDiagnostic({
        code: 'PAGE_NOT_FOUND',
        path: url.pathname,
        message: 'The code site build has no such file.',
      });
      const body = Buffer.from(CODE_SITE_MISSING_FILE_DOCUMENT);
      const { vary: _vary, ...page } = PAGE_HEADERS; // NOSONAR: binding is excluded from the rest object or is a placeholder
      res.writeHead(404, {
        ...page,
        ...siteHeaders(portal, { confinement: confinementPolicy(), freshNonce: true }),
        'content-type': 'text/html; charset=utf-8',
        'content-length': body.byteLength,
        'x-sim-route': 'code-site-missing-file',
      });
      return res.end(req.method === 'HEAD' ? undefined : body);
    }
    if (route?.kind === 'error')
      throw Object.assign(error(route.message, route.status, route.code), {
        details: { permissionDiagnostic: route.finding },
      });
    if (route) {
      const message = `${route.message ? route.message + ' ' : ''}Rendered the ${route.page.name} page with HTTP ${route.status}.`;
      const code = route.code ?? 'PAGE_NOT_FOUND';
      // A browser's own probe of a missing path (favicon, touch icon, devtools manifest) is one finding per path.
      const probeRepeat =
        browserProbe(req.method, url.pathname) && diagnostics.some((d) => d.code === code && d.path === url.pathname);
      if (!probeRepeat) recordDiagnostic({ code, path: url.pathname, message });
      // The error page answers its own status: its root names why (D-R3-4).
      const routed = trace.getStore();
      if (routed) routed.httpError = { code: route.code ?? 'PAGE_NOT_FOUND', message };
    }
    // A form post is not checked.
    const queryRefusal = readsAddress ? pageQueryRefusal(url, pageObserved) : null;
    if (queryRefusal) throw addressRefusal(queryRefusal);
    const nativeContext = trace.getStore();
    if (nativeEntries && (route || !routedPage || !access?.allowed))
      throw error('Native form page is not accessible.', 403);
    let renderedSource;
    // A nonce policy (the 'nonce' placeholder): one nonce for this response's headers and scripts.
    const scriptNonce = pageScriptNonce(portal);
    const renderCurrentPage = () => {
      requirePageSource();
      if (nativeContext) nativeContext.nativePostbacks = [];
      const headerPortal = portal,
        confinement = confinementPolicy();
      renderedSource = {
        epoch: requestedPortalSource,
        renderer,
        revision,
        dependencies: sourceDependencies,
        shellProfile: cloneStateData(simulatorSettings().shellProfile),
        headers: siteHeaders(headerPortal, { confinement, kind: 'page' }),
        // The headers of a response whose scripts got the nonce, with its proved inline event handlers' hashes.
        policyHeaders: (handlerHashes) =>
          siteHeaders(headerPortal, { confinement, kind: 'page', nonce: scriptNonce?.nonce, handlerHashes }),
        languageCodes: siteLanguageCodes(),
        isSpaSite: portal.isSpaSite,
      };
      if (nativeContext && ['GET', 'HEAD'].includes(req.method)) nativeContext.admittedPortalRender = renderedSource;
      const late = nativeContext?.lateRoot?.();
      return late ? traces.run(late, renderPageNow) : renderPageNow();
    };
    const renderPageNow = () => {
      let renderPath = url.pathname;
      if (route) renderPath = route.page.url;
      else if (markerRoute) renderPath = markerRoute.page.url;
      else if (spaPage) renderPath = routedPage.url;
      return renderedSource.renderer.renderPage(renderPath + url.search, {
        ...(spaPage && !route ? { codeSiteLanding: true } : {}),
        user: pageIdentity,
        languageCode: selectedLanguage?.code ?? null,
        previewCookie,
        request: {
          url: url.href,
          path: url.pathname,
          params: requestParams(req, url, formParams),
          method: req.method,
        },
      });
    };
    let rendered = await renderCurrentPage();
    // Plain authored rendering may finish with its admitted source and permission-checked read result.
    // The mutable-input callbacks above still require the original source at response time.
    if (renderedSource.sourceConflict) throw renderedSource.sourceConflict;
    if (renderedSource.usedMutableInputs) requirePageSource();
    if (nativeEntries) {
      const collected = nativeContext?.nativePostbacks ?? [];
      const submission = resolveNativeFormSubmission(nativeEntries, collected, url.href);
      let response;
      try {
        const { result, context } = await submitStagedNativePostback(
          nativeEntries,
          collected,
          formSubmissionOptions(pageIdentity, nativeContext?.visitor, url, req),
          nativeFiles,
        );
        response = nativePostbackResponse({ result, context, values: submission.body.values });
      } catch (error_) {
        response = nativePostbackResponse({
          error: error_,
          context: submission.context,
          values: submission.body.values,
          observed: observedSnapshot(),
          portal,
        });
        nativeContext.error = error_;
        recordDiagnostic({
          ...(unreportedFinding(error_) ?? {
            code: error_.code ?? 'FORM_SAVE_FAILED',
            message: error_.message,
          }),
          path: url.pathname,
          ...(response.state?.outcome?.requestId ? { errorId: response.state.outcome.requestId } : {}),
        });
      }
      if (response.location) return postbackRedirect(res, response, portal);
      retainStagedAttachments(response.state, nativeEntries, collected);
      nativeContext.nativePostbackState = response.state;
      rendered = await renderCurrentPage();
    }
    let html = typeof rendered === 'string' ? rendered : rendered.html;
    for (const diagnostic of rendered.diagnostics ?? []) recordPageFinding(diagnostic, url.pathname);
    // A page whose render failed with a server exception answers the site's observed error page (hosted session F3).
    if (rendered.failure) {
      const presentation = observedPageErrorResponse({
        method: req.method,
        error: rendered.failure,
        observed: observedSnapshot(),
        portal,
        languageId: selectedLanguage?.id,
        requestPath: url.pathname,
        now: store.clock.now(),
      });
      if (presentation) return writeErrorPresentation(presentation, req, res, rendered.failure.code);
    }
    // A component that sends the visitor elsewhere (an advanced form that requires
    // authentication sends an anonymous visitor to sign in) answers for the whole page.
    const componentRedirect = (rendered.diagnostics ?? []).find(
      (entry) => typeof entry.redirect === 'string',
    )?.redirect;
    if (componentRedirect) {
      res.writeHead(302, {
        location: locationHeader(componentRedirect),
        'cache-control': 'no-store',
        'x-sim-route': 'sign-in',
      });
      return res.end();
    }
    if (typeof html !== 'string') throw error('Renderer produced no response.', 500);
    const contentType = rendered.contentType ?? 'text/html; charset=utf-8';
    // Only HTML documents receive local runtime dependencies. Pages without the website
    // header/footer often return JSON or HTML fragments for the portal's own scripts;
    // the live portal serves their template output verbatim, so prepending scripts
    // would corrupt JSON.parse() and jQuery .load() consumers.
    const isDocument = contentType.includes('text/html') && (rendered.isDocument ?? isHtmlDocument(html));
    // A bare HTML template may be a native browser navigation or an XHR fragment. Only a
    // document destination (top-level or framed) establishes parser-node proof; data callers keep original bytes.
    let scriptPolicy = null;
    const browserDocument = contentType.includes('text/html') && provenanceDestination(req);
    if (browserDocument && !rendered.provenance) {
      const traced = renderedSource.renderer.provenanceFor(rendered, { scriptNonce });
      if (traced) {
        html = traced.html;
        rendered.provenance = traced.provenance;
        scriptPolicy = traced.scriptPolicy ?? null;
      }
    }
    if (scriptNonce && !scriptPolicy && contentType.includes('text/html')) {
      const nonced = renderedSource.renderer.scriptNoncesFor(rendered, scriptNonce);
      if (nonced) ({ html, scriptPolicy } = nonced);
    }
    recordWithheldScriptNonces(scriptPolicy, url.pathname);
    // The page the visitor got: a denied or missing one is answered by a page of its own.
    if (req.method !== 'HEAD')
      pageCoverage.answered(
        route?.page ?? (spaPage ? codeSiteRoot : routedPage),
        renderedSource.renderer.renderedTemplates(rendered),
      );
    // The scripts the injectors add below carry the response's marker: they are the ones that get the nonce.
    const injected = { injectedScripts: scriptPolicy ? scriptNonce.injected : null };
    if (isDocument) {
      html = injectRuntimeDependencies(html, renderedSource.dependencies, [], injected);
      html = injectLocalHead(
        injectRuntimeCompatibility(html, renderedSource.dependencies, [], injected),
        localOverrides,
        rendered.provenance ?? null,
        injected,
      );
      for (const item of formStyleDiagnostics(html, renderedSource.shellProfile)) recordPageFinding(item, url.pathname);
      if (localOverrides.assets.length || Object.keys(localOverrides.compat).length)
        recordPageFinding(
          {
            code: 'LOCAL_ONLY_OVERRIDES',
            severity: 'info',
            message: 'Project compat switches and local head additions are active.',
            localOverrides,
          },
          url.pathname,
        );
    } else if (browserDocument) html = portalAssets(html);
    // Page headers: no-cache, no-store, must-revalidate and only the HTTP/* site-setting
    // headers; the loopback policy only with config.confinePortalPages (lib/response-headers.mjs).
    const headers = {
      'content-type': contentType,
      ...PAGE_HEADERS,
      ...(scriptPolicy
        ? renderedSource.policyHeaders(scriptPolicy.handlerHashGroups ?? scriptPolicy.handlerHashes)
        : renderedSource.headers),
      ...(nativeContext?.nativePostbackState?.outcome?.requestId
        ? { 'x-ms-request-id': nativeContext.nativePostbackState.outcome.requestId }
        : {}),
      ...(spaPage && !route ? { 'x-sim-route': 'code-site-app' } : {}),
      // The page rendered no content of its own, whatever the header and footer show (lib/rendered-content.mjs).
      ...(rendered.empty && !route ? { 'x-sim-content': 'empty' } : {}),
    };
    // A redirecting page answer has no Vary header (live sign-in redirect).
    if (route?.kind === 'redirect') {
      delete headers.vary;
      Object.assign(headers, { location: locationHeader(route.location), 'x-sim-route': route.source ?? 'redirect' });
    }
    // Local compatibility adapters in the document are reported here, not as page attributes;
    // their runtime modes are in window.__portalSimulation.compatibility.
    if (isDocument || rendered.provenance) {
      if (rendered.provenance) {
        const proof = rendered.provenance;
        const access = randomBytes(32).toString('hex');
        renderProofs.set(proof.proofId, { proof, access });
        headers['x-paqvilo-provenance-access'] = access;
        while (renderProofs.size > 64) renderProofs.delete(renderProofs.keys().next().value);
      }
      const adapters = [
        ...new Set(
          [...html.matchAll(/\/__sim-static\/([\w/.-]+)/g)]
            .map((match) => match[1].slice(match[1].lastIndexOf('/') + 1))
            .filter((name) => name.endsWith('-compat.js'))
            .map((name) => name.slice(0, -10)),
        ),
      ];
      if (adapters.length) headers['x-sim-compatibility'] = adapters.join(', ');
      if (rendered.provenance) headers['x-paqvilo-provenance'] = rendered.provenance.proofId;
    }
    const documentToken = isDocument ? requestTokens.issue(req, res) : null;
    let responseBody = isDocument
      ? injectPageRuntime(
          html,
          documentToken,
          renderedSource.revision,
          pageIdentity,
          trace.getStore()?.spanId,
          renderedSource.languageCodes,
          {
            rootTraceId: trace.getStore()?.traceSpan?.traceId,
            site: { isSpaSite: renderedSource.isSpaSite },
            ...injected,
          },
        )
      : html;
    if (
      localOverrides.compat.jqueryReadyBeforeLoad === true &&
      (isDocument || browserDocument) &&
      !renderedSource.isSpaSite &&
      !route
    )
      responseBody = frameReadiness.decorate(responseBody, {
        path: url.pathname,
        head: req.method === 'HEAD',
        jqueryOnly: true,
        ...injected,
      });
    // The toolkit's scripts added above get the nonce too (render-provenance.mjs nonceInjectedScripts).
    if (scriptPolicy) responseBody = nonceInjectedScripts(responseBody, scriptNonce);
    if (rendered.provenance) {
      const entry = renderProofs.get(rendered.provenance.proofId);
      if (entry) entry.proof = refreshScriptProofLocations(responseBody, rendered.provenance);
    }
    const status = route?.status ?? rendered.status ?? 200;
    // A code site's application route advertises its rendered length, except on an unbound browser HEAD: that answer
    // omits the GET-only token, so its length is not the GET representation's.
    if (spaPage && !route) {
      if (req.method === 'HEAD' && !documentToken) delete headers['content-length'];
      else headers['content-length'] = Buffer.byteLength(responseBody);
    }
    if (isDocument && !route && status < 300) appendApplicationSessionRenewal(req, res, headers);
    res.writeHead(status, headers);
    res.end(responseBody);
  }
  const recordRequestErrorDiagnostics = (err, req, context) => {
    const requestDiagnostic = (d) =>
      recordDiagnostic(
        context.traceSpan ? { ...d, traceId: context.traceSpan.traceId, spanId: context.traceSpan.spanId } : d,
      );
    const code = requestErrorCode(err);
    if (code?.startsWith('PACK_CONFIGURATION_PRESET_'))
      requestDiagnostic(
        err.details?.configurationPresetDiagnostic ?? { code, severity: 'error', message: requestErrorMessage(err) },
      );
    const finding = unreportedFinding(err);
    if (finding) requestDiagnostic({ ...finding, path: req.url?.split('?')[0] });
    // Administration API errors are answered to their caller; they are not portal runtime observations.
    if (!req.url?.startsWith('/__sim/api') && !err?.details?.permissionDiagnostic)
      requestDiagnostic({
        code: code ?? 'RUNTIME_ERROR',
        // A refused request is expected behaviour of a site; a server fault is not.
        severity: requestErrorStatus(err) >= 500 ? 'error' : 'warning',
        message: requestErrorMessage(err),
        path: req.url?.split('?')[0],
      });
  };
  // An error document is the runtime's (platform-shell:error-page); a failure to trace it never replaces the answer.
  // Under a nonce policy (`scriptNonce`) it is decided proving nothing (unprovedDocument).
  const errorDocumentProof = (req, body, scriptNonce = null) => {
    try {
      if (typeof body !== 'string') return null;
      return scriptNonce
        ? unprovedDocument(req, body, 'error-page', [], scriptNonce)
        : platformDocumentProof(req, body, 'error-page');
    } catch {
      return null;
    }
  };
  // An observed error presentation. The custom error page carries the site's headers: under a nonce policy, the policy
  // with a nonce that none of its scripts gets (the error snippet's markup is the snippet with its Liquid removed, not
  // provable source).
  // The hosted page names no reason: the finding and the trace do, and a local header names the code of the finding.
  const writeErrorPresentation = (presentation, req, res, code) => {
    const scriptNonce = presentation.custom ? pageScriptNonce(portal) : null;
    const traced = errorDocumentProof(req, presentation.body, scriptNonce);
    const nonced = traced?.scriptPolicy ? traced : null;
    const site = presentation.custom
      ? {
          ...PAGE_HEADERS,
          ...siteHeaders(portal, {
            confinement: confinementPolicy(),
            kind: 'page',
            nonce: nonced ? scriptNonce.nonce : null,
            handlerHashes: nonced?.scriptPolicy.handlerHashGroups ?? nonced?.scriptPolicy.handlerHashes,
          }),
        }
      : {};
    const headers = { ...site, ...presentation.headers, ...(code ? { 'x-sim-error-code': String(code) } : {}) };
    const refreshProof = publishRenderProof(headers, traced?.provenance);
    res.writeHead(presentation.status, headers);
    if (nonced) return res.end(refreshProof(nonceInjectedScripts(nonced.html, scriptNonce)));
    return res.end(traced ? refreshProof(traced.html) : presentation.body);
  };
  const writePageRequestError = (err, req, res, status) => {
    const siteObserved = observedSnapshot();
    // Mirage's own pages have no hosted counterpart: they name their error.
    const ownPage = /^\/__?sim(?:\/|$)/.test(req.url?.split('?')[0]);
    // The error snippet's language; a request whose language cannot be read keeps the import language's snippet.
    const errorLanguageId = () => {
      try {
        return requestLocale(req, requestTargetUrl(req.url, siteOrigin()))?.id;
      } catch {
        return undefined;
      }
    };
    // Every server exception of a page request answers the observed error page (hosted session F3), with the answered status.
    const presentation =
      !ownPage &&
      observedPageErrorResponse({
        method: req.method,
        error: {
          status,
          code: err?.code,
          message: err?.message,
          dataverse: Boolean(err?.dataverse),
          errorPage: err?.errorPage,
        },
        observed: siteObserved,
        portal,
        languageId: errorLanguageId(),
        requestPath: req.url?.split('?')[0],
        now: store.clock.now(),
      });
    const errorProof = (body) => errorDocumentProof(req, body);
    // The recorded headers of a redirect whose site marker cannot be read.
    const recorded = err?.code === 'REDIRECT_SITE_MARKER_NULL_REFERENCE' ? { 'cache-control': PAGE_CACHE_CONTROL } : {};
    if (presentation) {
      Object.assign(presentation.headers, recorded);
      return writeErrorPresentation(presentation, req, res, err?.code);
    }
    const headers = { 'content-type': 'text/html; charset=utf-8', ...recorded };
    const invalidReturnUrl = err.code === 'InvalidPersonaCatalog' && err.invalidParameter === 'returnUrl';
    let requestTitle = null;
    if (invalidReturnUrl) requestTitle = 'Invalid returnUrl';
    else if (/^\/(?:_sim|__sim)\/sign-in(?:\?|$)/.test(req.url))
      requestTitle =
        err.status === 404 || /persona/i.test(err.message)
          ? 'Invalid persona parameter'
          : 'Local sign-in request failed';
    const body = `<!doctype html><title>${requestTitle ?? 'Portal simulation diagnostic'}</title><main style="font:16px system-ui;max-width:900px;margin:50px auto"><h1>${requestTitle ?? 'Portal rendering needs attention'}</h1><p>${escaped(answerMessage(err, req))}</p>${publicNameOf(req) === null ? '<p><a href="/__sim/">Open simulator admin</a></p>' : ''}</main>`;
    const traced = errorProof(body);
    const refreshProof = publishRenderProof(headers, traced?.provenance);
    res.writeHead(status, headers);
    res.end(traced ? refreshProof(traced.html) : body);
  };
  // A request that takes a JSON error envelope: the portal and administration APIs, native form posts, a pack endpoint,
  // and any request whose Accept names JSON and not HTML (a script's fetch, a client library).
  const adminRequest = (req) => req.url.startsWith('/__sim/api') || isAdminApi(req);
  const jsonErrorRequest = (req, pathname) =>
    req.url.startsWith('/_api/') ||
    adminRequest(req) ||
    req.url.startsWith('/__sim/forms/') ||
    isPackEndpoint(pathname) ||
    (/\bapplication\/(?:[\w.+-]*\+)?json\b/i.test(req.headers.accept ?? '') &&
      !/\btext\/html\b/i.test(req.headers.accept ?? ''));
  // A client under a public name may be on another machine: it gets no message that names a file of this computer.
  const LOCAL_FILES = [os.homedir(), os.tmpdir(), projectRoot, fileURLToPath(new URL('..', import.meta.url))]
    .filter((folder) => folder?.length > 1)
    .flatMap((folder) => [folder, folder.replaceAll('\\', '/')]);
  const answerMessage = (err, req) => {
    const message = requestErrorMessage(err);
    if (publicNameOf(req) === null) return message;
    // A refused file operation names its own paths, which may be in none of these folders.
    const places = [...LOCAL_FILES, portal.sourceDir, ...solutionRoots, err?.path, err?.dest, err?.cause?.path].filter(
      (place) => typeof place === 'string' && place.length > 1,
    );
    return places.some((place) => message.includes(place))
      ? 'The request failed on a file of the simulator. Its log and the same address over loopback name the file.'
      : message;
  };
  const writeRequestError = (err, req, res) => {
    const status = requestErrorStatus(err);
    const pathname = req.url.split('?')[0];
    // A missing or refused simulator asset (/_sim/<name>.mjs, .css, ...) answers plain text, not a portal page.
    if (!jsonErrorRequest(req, pathname) && /^\/__sim\/[^/]+\.[a-z0-9]+$/i.test(pathname)) {
      res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' });
      return void res.end(answerMessage(err, req));
    }
    if (jsonErrorRequest(req, pathname)) {
      const postback = req.url.startsWith('/__sim/forms/entityform/')
        ? formWriteError(err, observedSnapshot(), 'entityform', portal)
        : null;
      return void json(
        res,
        status,
        {
          error: {
            code: answerCode(req, requestErrorCode(err) ?? 'SIMULATOR_ERROR', status),
            message: answerMessage(err, req),
            // The admin API's error shape names the refused query parameter (sim-administration.md); so does the local
            // sign-in shortcut's (`persona`).
            ...((adminRequest(req) || /^\/__?sim\/sign-in(?:\?|$)/.test(req.url)) && typeof err.parameter === 'string'
              ? { parameter: err.parameter }
              : {}),
            ...(req.url.startsWith('/__sim/forms/') && Array.isArray(err.details?.validationErrors)
              ? { validationErrors: err.details.validationErrors }
              : {}),
          },
          ...(postback ? { postback } : {}),
        },
        // A handler's own caching headers for its answered refusals (summarizePortalData).
        err?.responseHeaders ?? {},
      );
    }
    return writePageRequestError(err, req, res, status);
  };
  // A failure while answering a failed request must not reject the request: the caller still gets a 500.
  const answerRequestFailure = (err, req, res, context) => {
    try {
      // A finding keeps its own code; the answer, the trace root and the audit entry carry the administration API's.
      recordRequestErrorDiagnostics(err, req, context);
      adminRefusal(err, req);
      if (res.headersSent) {
        res.end();
        return;
      }
      writeRequestError(err, req, res);
    } catch {
      // The failure is answered with the generic 500 below; its details are not sent to the caller.
      if (res.headersSent) {
        res.end();
        return;
      }
      void json(res, 500, {
        error: { code: answerCode(req, 'SIMULATOR_ERROR'), message: 'Simulator request failed.' },
      });
    }
  };
  const classifyPortalRequest = (method, url, cfg) => {
    const endpoint = (cfg.endpoints ?? []).find((item) => item.enabled !== false && item.path === url.pathname);
    let kind = 'page';
    if (url.pathname.startsWith('/__sim/forms/')) kind = 'form';
    else if (
      url.pathname.startsWith('/_api/') ||
      url.pathname.startsWith('/__sim/artifacts/') ||
      endpoint ||
      packEndpointList.some((item) => matchPackEndpoint(item, url.pathname))
    )
      kind = 'api';
    // The Canvas player polls its app revision every second: that probe is not a portal request and opens no trace root.
    const revisionProbe =
      method === 'GET' && url.pathname.startsWith('/_apps/canvas/api/') && url.searchParams.has('revision');
    const tracked = !revisionProbe && (!url.pathname.startsWith('/__sim/') || kind === 'form' || kind === 'api');
    // A file suffix marks a static asset, except on the portal's own service routes (a document download named
    // report.pdf, a note attachment): those are requests like any other.
    const staticPath =
      (/\.(?:js|css|png|jpg|jpeg|gif|svg|ico|woff2?|ttf|eot|map|pdf|json)$/i.test(url.pathname) &&
        !/^\/(?:_apps\/portal-documents|_entity|_services)\//i.test(url.pathname)) ||
      /^\/(?:resource|_pcfwebresource|webresources|_webresource)\//.test(url.pathname);
    return { endpoint, kind, tracked, staticPath };
  };
  // request.params in ASP.NET order: the request's cookies, then form values, then query values, so the later source wins.
  // The runtime's own session, visitor and anti-forgery cookies are never a parameter. The others are not enumerable: a
  // page reads one by its name, and no output of the whole collection prints them.
  const requestParams = (req, url, form) => {
    const own = new Set([
      authSessions.name,
      `${authSessions.name}-mfa`,
      rememberedBrowserCookieName(authSessions.name),
      privateSiteSessions.name,
      visitorName(),
      ANTI_FORGERY_COOKIE,
    ]);
    const cookies = Object.entries(parseCookies(req.headers.cookie)).filter(
      ([name]) => !own.has(name) && !isPortalBindingCookie(name) && !isCookieChunk(name, authSessions.name),
    );
    const params = { ...form, ...Object.fromEntries(url.searchParams) };
    for (const [name, value] of cookies)
      if (!Object.hasOwn(params, name))
        Object.defineProperty(params, name, { value, configurable: true, writable: true });
    return params;
  };
  // The identity document of the listener that received the request (lib/runtime-identity.mjs).
  const identityDocument = (listener) =>
    runtimeIdentity.document({
      listener,
      origins: {
        portal: localOrigin,
        administration: adminOrigin,
        apps: appsOrigin,
        identityProvider: externalSignIn?.status()?.origin ?? null,
        dataverseApi: dataverse?.origin ?? null,
      },
      runtime: {
        website: portal.website?.name ?? portal.website?.adx_name ?? null,
        pages: portal.pages.length,
        simulation: simulation?.level ?? null,
        preset: startupPreset.name,
        features: {
          powerPages: true,
          modelDriven: modelDrivenSettingsValue.enabled !== false,
          canvas: Boolean(organizationHost.canvas.enabled && organizationHost.canvasApps().length),
          dataverseApi: Boolean(dataverse),
        },
      },
    });
  /* NOSONAR */ const onRequest = (req, res) => {
    if (lifetime.closing)
      return json(
        res,
        503,
        { error: { code: answerCode(req, 'SIMULATOR_CLOSING', 503), message: 'The local runtime is shutting down.' } },
        { connection: 'close' },
      );
    // Which Mirage this is, on every listener of its own address: answered before any route, and never traced.
    if (identityRequest(req)) {
      if (req.headers.host !== new URL(ownListenerOrigin(req)).host)
        return answerVerdict(res, adminVerdict(hostRefusal(), req));
      let listener = 'portal';
      if (onAdmin(req)) listener = 'administration';
      else if (onApps(req)) listener = 'apps';
      answerIdentity(req, res, () => identityDocument(listener)).catch((error_) => res.destroy(error_));
      return;
    }
    // The listener's gate (admin-origin.mjs) answers before any route, /_setup included.
    if (publicNameOf(req)?.startsWith('https:')) sendSecureCookies(res);
    const verdict = listenerVerdictOf(req);
    if (verdict) return answerVerdict(res, adminVerdict(verdict, req));
    if (/^\/_setup(?:\/|$)/.test(req.url?.split('?')[0] ?? '')) {
      setupHandler(req, res).catch(() => {
        if (!res.headersSent)
          void json(res, 500, { error: { code: 'SETUP_FAILED', message: 'Setup request failed.' } });
      });
      return;
    }
    const started = Date.now();
    let url;
    try {
      url = requestTargetUrl(req.url, 'http://local.invalid'); // NOSONAR: reserved or loopback placeholder host, not a real transport
    } catch {
      return json(res, 400, {
        error: { code: 'INVALID_REQUEST', message: 'Malformed request URL.' },
      });
    }
    // /_sim is the same administration surface as /__sim: never audit it as a portal page.
    if (/^\/_sim(?:\/|$)/.test(url.pathname)) url.pathname = url.pathname.replace(/^\/_sim/, '/__sim');
    // Browser sign-in session of this request (lib/auth-session.mjs).
    const auth = requestAuth(req, url);
    // Only synchronous audit classification reads this private configuration.
    // The handler snapshots its own response before any asynchronous writes.
    const cfg = config(simulatorSettings());
    const { endpoint, kind, tracked, staticPath } = classifyPortalRequest(req.method, url, cfg);
    // The parent header names an audit entry (the page's audit id the browser runtime forwards) or a trace span
    // (loopback callers forward traces.headers()); an audit parent joins the trace of its root span.
    const parent = audit.byId(req.headers['x-sim-parent-trace']);
    const audited = tracked && (!staticPath || kind !== 'page');
    const identity = audited ? trace.run({ auth }, currentIdentity) : null;
    const provider = endpoint?.mode ?? (kind === 'page' ? cfg.pageMode : cfg.mode);
    let visitor = readVisitor(req.headers.cookie, visitorName());
    // An anonymous browser's first page GET starts its visitor session (lib/visitor-session.mjs), as the platform keeps
    // per-visitor state for anonymous users: every later request of that browser names visitor:<id> (D-R3-12). The account
    // routes (sign-in, sign-out, external sign-in) keep their own cookie contract and start none.
    if (
      !visitor &&
      audited &&
      kind === 'page' &&
      req.method === 'GET' &&
      !(identity?.contactId ?? identity?.id) &&
      !/^\/account\//i.test(url.pathname) &&
      !authRoute(url.pathname, req.method, { loginPath: loginPath(portal) })
    ) {
      const started = newVisitor(visitorName());
      visitor = started.id;
      res.setHeader('set-cookie', started.cookie);
    }
    let rootSpan = null;
    // A root names its route as the documentation writes it: the handler reads /_sim as /__sim (the same path family),
    // and the recorded name keeps the documented /_sim spelling (mirage/docs/sim-administration.md).
    const documentedPath = (pathname) => pathname.replace(/^\/__sim(?=\/|$)/, '/_sim');
    // The http root of the request. At level off nothing here runs: no trace header parsing, no audit lookup (D-R3-13).
    const openRoot = (who) => {
      // X-Trace-Id names the trace and X-Sim-Parent-Trace the parent span. An audit id (X-Sim-Trace-Id, always an audit id:
      // the response header echoed back or a loopback caller's audited request; or the browser runtime's parent) stands
      // for its entry's span; an entry recorded while tracing was off names no span and starts a new trace.
      const inbound = traces.fromHeaders(req.headers);
      const linked = parent ?? (inbound.parentSpanId ? null : audit.byId(req.headers['x-sim-trace-id']));
      if (linked) Object.assign(inbound, { traceId: linked.traceId ?? null, parentSpanId: linked.spanId ?? null });
      const contactId = who?.contactId ?? who?.id ?? null;
      // The model-driven shell, canvas and code app surfaces name their own host and module (D-R3-3).
      const surface = appTraceSurface(url.pathname);
      const insights = surface ? null : appInsightsAttributes(portal);
      return traces.start({
        kind: 'http',
        name: `${req.method} ${documentedPath(url.pathname)}`,
        module: surface?.module ?? 'portal',
        operation: req.method,
        actor: {
          kind: contactId ? 'contact' : 'anonymous',
          id: contactId,
          name: (contactId ? contactDisplayName(who) : null) ?? who?.name ?? null,
          roles: who?.roles,
        },
        // The auth cookie is stateless: the signed-in contact names the session, else the visitor cookie (D-R2-13).
        session: { visitorId: visitor, sessionKey: traceSessionKey(contactId, visitor) },
        origin: {
          host: surface?.host ?? 'power-pages',
          portal: portalTraceName(),
          preset: cfg.activeExperiment?.id ?? null,
        },
        attributes: {
          kindHint: kind,
          provider,
          ...(insights?.appInsightsTypes && { ...insights, requestPath: ringPath(url.pathname) }),
          ...requestAttributes(req, url),
          ...(browserProbe(req.method, url.pathname) ? { browserProbe: true } : {}),
        },
        ...inbound,
      });
    };
    if (audited && traces.enabled) rootSpan = openRoot(identity);
    // A /_sim administration write (a data edit, a reset, a session change) is a root of host sim acting as the
    // simulator; the trace routes and the run-starting flow routes (sim-flow-routes.mjs opens those) have their own (D-R3-7).
    else if (traces.enabled && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && isSimRootPath(url.pathname))
      rootSpan = traces.start({
        kind: 'http',
        name: `${req.method} ${documentedPath(url.pathname)}`,
        module: 'sim',
        operation: req.method,
        actor: { kind: 'system', id: null, name: 'simulator' },
        session: { visitorId: null, sessionKey: null },
        origin: { host: 'sim', portal: portalTraceName(), preset: cfg.activeExperiment?.id ?? null },
        attributes: { routeFamily: '_sim', ...requestAttributes(req, url) },
        ...traces.fromHeaders(req.headers),
      });
    const span = audited
      ? audit.begin({
          kind,
          method: req.method,
          path: url.pathname,
          query: url.searchParams,
          provider,
          identity,
          entity: /^\/_api\/(\w+)/.exec(url.pathname)?.[1],
          activeConfigurationPreset: cfg.activeExperiment,
          parentId: parent?.id,
          correlationId: parent?.correlationId,
          traceId: rootSpan?.traceId,
          spanId: rootSpan?.spanId,
          visitorId: visitor,
          sessionKey: traceSessionKey(identity?.contactId ?? identity?.id ?? null, visitor),
        })
      : null;
    // The audit <-> trace link both ways (D-M-4): the entry names the root, the root names the entry.
    if (span) rootSpan?.set({ auditId: span.id, correlationId: span.correlationId });
    const context = {
      publicOrigin: publicNameOf(req),
      spanId: span?.id,
      correlationId: span?.correlationId,
      // A recorded root, or the overflow handle of a full trace (its traceId only, spanId null): either keeps the
      // request's descendants in the root's trace.
      traceSpan: rootSpan?.traceId ? rootSpan : null,
      method: req.method,
      path: url.pathname,
      auth,
      localOnly: req.headers['x-paqvilo-local-only'] === 'true',
      visitor,
      // The visitor the browser's cookie named (null when the visitor was started by this request): only such a visitor
      // has an anonymous adx_webformsession row (web-form-session-row.mjs).
      cookieVisitor: readVisitor(req.headers.cookie, visitorName()),
      // The visitor's address, as a multistep form session row records it (web-form-session-row.mjs).
      remoteAddress: req.socket?.remoteAddress ?? null,
      // A page path with a file suffix (/report.pdf, /data.json) is not audited; when it reaches the Liquid renderer it
      // still gets its http root, opened there (D-R3-13).
      lateRoot:
        tracked && !audited && traces.enabled
          ? () => {
              if (!context.traceSpan) {
                rootSpan = openRoot(trace.run({ auth }, currentIdentity));
                context.traceSpan = rootSpan.traceId ? rootSpan : null;
                if (!res.headersSent) setTraceHeaders(res, rootSpan);
              }
              return rootSpan;
            }
          : null,
    };
    // A portal request, as the lists of the open and the finished ones hold it.
    const listed = !url.pathname.startsWith('/__sim') || ['form', 'api'].includes(kind);
    const opened = listed
      ? openRequests.begin({
          method: req.method,
          path: ringPath(req.url),
          res,
          spanId: () => context.traceSpan?.spanId,
        })
      : null;
    // X-Sim-Trace-Id keeps naming the audit entry; X-Sim-Span-Id and X-Trace-Id name the trace store's root span (an
    // overflow handle names its trace only).
    if (span) res.setHeader('X-Sim-Trace-Id', span.id);
    setTraceHeaders(res, rootSpan);
    markCorrected(req, res, url);
    res.on('close', () => {
      if (!res.writableFinished) {
        const aborted = {
          code: 'REQUEST_ABORTED',
          message: 'The client closed the request before completion.',
        };
        span?.finish({ status: 499, error: aborted });
        rootSpan?.end({ status: statusFromHttp(499), error: aborted, attributes: { statusCode: 499 } });
      }
    });
    res.on('finish', () => {
      const status = res.statusCode;
      if (rootSpan) {
        rootSpan.setInput(() => requestInput(req, url));
        // A handled failure (an error envelope, an error page, a refused sign-in) names its code and message on the root,
        // so the root's status and error always agree (D-R3-4).
        const failure = context.error ?? context.httpError ?? res[handledError] ?? res[auditResponse]?.error;
        recordHttpError(rootSpan, status, {
          code: failure?.code ?? failure?.name ?? res.getHeader('x-sim-error-code') ?? undefined,
          message: failure?.message ?? undefined,
        });
        // A request that failed with a thrown error names that error's own identity, as every span it failed does: a
        // plug-in fault keeps its type, 0x80040265 code, plug-in type and step (its traceError, D-R3-19), whatever error
        // code the portal's answer translated it to. The HTTP response is unchanged.
        if (status >= 400 && context.error && typeof context.error === 'object') rootSpan.setError(context.error);
        rootSpan.end({
          attributes: {
            statusCode: status,
            provider: context.provider,
            entity: context.entity,
            saveMs: context.saveMs,
            saveMode: context.saveMode,
          },
        });
      }
      span?.finish({
        status: res.statusCode,
        ...res[auditResponse],
        provider: context.provider,
        entity: context.entity,
        saveMs: context.saveMs,
        saveMode: context.saveMode,
        error: context.error ?? res[auditResponse]?.error,
        // Portal-shaped error bodies and the simulator's own code are both kept.
        portalError: res[auditResponse]?.error,
        simulatorCode: res.getHeader('x-sim-error-code'),
      });
      if (!listed) return;
      portalRequestTotal += 1;
      requests.push({
        at: started,
        method: req.method,
        path: ringPath(req.url),
        status: res.statusCode,
        durationMs: Date.now() - started,
        traceId: rootSpan?.traceId ?? null,
      });
      if (requests.length > 300) requests.shift();
    });
    // One request context per portal request: the trace correlation (or x-ms-correlation-request-id) reaches committed
    // events, jobs and flow runs; the visitor is the initiator.
    const requestContext = createRequestContext({
      organization,
      correlationId: correlationOf(req.headers['x-ms-correlation-request-id']) ?? context.correlationId ?? undefined,
      initiator: auth?.identity ? { kind: 'contact', id: auth.identity.id ?? null } : { kind: 'anonymous', id: null },
      traceId: context.traceSpan?.traceId ?? null,
      spanId: context.traceSpan?.spanId ?? null,
      fromPage: fromPage(req.headers),
    });
    const dispatchedHeaders = res.getHeaders();
    const handleInContext = async () => {
      // Enhanced authorization maps the visitor to its Dataverse user and roles before any entry point evaluates it. The
      // /_sim/api administration acts as the local administrator, never as the visitor: it maps nothing and provisions no
      // site application user, so a refused administration request leaves no side effect.
      if (!/^\/(?:_sim|__sim)\/api\//.test(req.url ?? '') && simulatorSettings().mode !== 'live')
        await store.portalAuthorization?.prepare(currentIdentity());
      // A portal write's plug-in steps run as the site's host application user (plugin-portal-caller.mjs), which
      // natively exists with the site: a local one is created before the write's transaction, once. Reads,
      // /_sim administration, the apps and administration listeners and live mode create none.
      if (
        audited &&
        simulatorSettings().mode !== 'live' &&
        !['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
        !onAdmin(req) &&
        !onApps(req) &&
        portal.website
      )
        await portalApplicationUser();
      opened?.handling();
      return runWithSourceDebugging(showsSourceMaps(), () => handle(req, res));
    };
    const handleTraced = () => traces.run(rootSpan, () => trace.run(context, handleInContext));
    const dispatch = () =>
      runWithPortalPacks(() =>
        solutionMetadataOverlay.withReadEpoch(() => runWithRequest(requestContext, handleTraced), {
          valid: () => !store.inTransaction() || store.isUnmodifiedRead(),
          revision: () => store.dataRevision(),
        }),
      );
    // A visitor page read admitted before a source publication renders again from the published sources, with the
    // response headers it started with and no admission of the abandoned attempt (retriesSourceConflict bounds it).
    const attempt = () =>
      dispatch().catch((error_) => {
        if (!retriesSourceConflict(error_, res, context)) throw error_;
        context.sourceConflictRetries = (context.sourceConflictRetries ?? 0) + 1;
        delete context.admittedPortalRender;
        delete context.portalPageRead;
        for (const name of res.getHeaderNames()) if (!(name in dispatchedHeaders)) res.removeHeader(name);
        for (const [name, value] of Object.entries(dispatchedHeaders)) res.setHeader(name, value);
        return attempt();
      });
    const invocation = (opened ? opened.run(attempt) : attempt())
      .catch((err) => {
        context.error = err;
        // This handler runs after the request's span stack: its findings name the request's root explicitly (D-M-4).
        answerRequestFailure(err, req, res, context);
      })
      .finally(() => {
        opened?.handled();
        activeRequests.delete(invocation);
      });
    activeRequests.set(invocation, req);
  };
  const listenerCallback = portalGroup ? portalGroup.bind(onRequest) : onRequest;
  const listener = () => dateResponses(keepIdleConnections(http.createServer(listenerCallback)), store.clock);
  const server = listener();
  const adminServer = listener();
  const appsServer = listener();
  // The port of a listener while it listens, read once for each time it starts to (every request asks, several times).
  const listeningPort = (listener) => {
    let port = null;
    const forget = () => (port = null);
    listener.on('listening', forget).on('close', forget);
    return () => (port ??= listener.address().port);
  };
  const adminPort = listeningPort(adminServer),
    appsPort = listeningPort(appsServer);
  const onAdmin = (req) => adminServer.listening && req.socket.localPort === adminPort();
  const onApps = (req) => appsServer.listening && req.socket.localPort === appsPort();
  // The origin of the listener that received the request: the administration's, the apps' or the portal's.
  const ownListenerOrigin = (req) => {
    if (onAdmin(req)) return adminOrigin;
    return onApps(req) ? appsOrigin : localOrigin;
  };
  // The public name of the portal that the Host header of a request states, or null (publicOrigins). A second Host header, which
  // Node.js drops, makes the name unknown.
  const publicNameOf = (req) => {
    if (!publicOrigins.length || onAdmin(req) || onApps(req)) return null;
    if (req.headers.host === new URL(localOrigin).host) return null;
    const hosts = req.rawHeaders.filter((name, index) => index % 2 === 0 && name.toLowerCase() === 'host');
    return hosts.length === 1 ? publicOriginOf(req.headers.host) : null;
  };
  // The verdict of the listener that received the request (admin-origin.mjs); null when the request is served on it.
  const listenerVerdictOf = (req) => {
    const publicOrigin = publicNameOf(req);
    if (publicOrigin) return publicListenerVerdict(req, publicOrigin);
    if (req.headers.host !== new URL(ownListenerOrigin(req)).host) return hostRefusal();
    if (onAdmin(req))
      return sideListenerVerdict(req, {
        origin: adminOrigin,
        serves: (pathname) => adminServes(pathname, isPackEndpoint),
        kind: 'Admin',
      });
    if (onApps(req)) return sideListenerVerdict(req, { origin: appsOrigin, serves: appsPath, kind: 'Apps' });
    return portalListenerVerdict(req);
  };
  // The verdict of the administration or apps listener (admin-origin.mjs); null when the request is served on it.
  const sideListenerVerdict = (req, { origin, serves, kind }) => {
    let url;
    try {
      url = requestTargetUrl(req.url, 'http://local.invalid'); // NOSONAR: reserved or loopback placeholder host, not a real transport
    } catch {
      return { status: 400, code: 'INVALID_REQUEST', message: 'Malformed request URL.' };
    }
    return listenerVerdict(req, url, { origin, fallbackOrigin: localOrigin, serves, kind });
  };
  // The verdict of a request under a public name (admin-origin.mjs publicNameVerdict).
  const publicListenerVerdict = (req, origin) => {
    let url;
    try {
      url = requestTargetUrl(req.url, origin);
    } catch {
      return { status: 400, code: 'INVALID_REQUEST', message: 'Malformed request URL.' };
    }
    // A target with a host of its own must name the same site.
    if (url.origin !== origin) return hostRefusal();
    const { mode, pageMode, endpoints = [] } = simulatorSettings();
    const isLive = mode === 'live' || pageMode === 'live' || endpoints.some((endpoint) => endpoint.mode === 'live');
    return publicNameVerdict(req, url, { isLive, isPackEndpoint });
  };
  // The portal listener's verdict (admin-origin.mjs); null when the request is served on it.
  const portalListenerVerdict = (req) => {
    let url;
    try {
      url = requestTargetUrl(req.url, localOrigin);
    } catch {
      return null;
    }
    return portalVerdict(req, url, { adminOrigin, appsOrigin, routes: PORTAL_ROUTES, isPackEndpoint });
  };
  const isPackEndpoint = (pathname) => packEndpointList.some((endpoint) => matchPackEndpoint(endpoint, pathname));
  const closeListener = async (listener) => {
    if (!listener.listening) return;
    listener.closeAllConnections();
    await new Promise((resolve) => listener.close(resolve));
  };
  const closeAdminListener = () => closeListener(adminServer);
  const closeAppsListener = () => closeListener(appsServer);
  // A startup that fails after composition closes the administration listener with the host (createSimulator).
  recordOwners?.add({ closeHost: closeAdminListener });
  recordOwners?.add({ closeHost: closeAppsListener });
  bootstrapStageAt = performance.now();
  startupPhase('preset');
  const priorSlices = startupPreset.applied ? new Set() : heldDatasets(store.state);
  const requestedRefreshes = await packState.requestedItems(store.state);
  if (startupPreset.applied)
    await store.initialize(
      () =>
        applySelectedPreset(preset, undefined, {
          applyConfiguration: presetConfiguration === 'apply',
          returnState: false,
          via: 'startup',
        }),
      // An existing file changes when the whole start is accepted (the last stage, below).
      { publishFirstCheckpoint: true, deferSave: stateExisted },
    );
  // An applied preset with data has taken every slice away already.
  const leaving = packState.leaving(store.state);
  const refreshing = requestedRefreshes.filter(({ id }) => !leaving.includes(id));
  const isMissingDatasets = !startupPreset.applied && datasets.some(({ id }) => !priorSlices.has(id));
  const addsDatasets = isMissingDatasets || !isInOrder(store.state, datasets);
  if (leaving.length || refreshing.length || addsDatasets) {
    let takenBack = [];
    const applyPackData = async () => {
      const state = store.snapshot(undefined, { forkTables: true });
      const uncovered = await packState.uncoveredOn(state);
      if (leaving.length) takenBack = await packState.takeBackOn(state, leaving, uncovered);
      if (addsDatasets || refreshing.length) await addOwnDatasets(state, uncovered, refreshing);
      uncovered.check(state);
      await commitPackData(state);
    };
    await (sharedOrganization ? applyPackData() : store.initialize(applyPackData, { deferSave: true }));
    packState.takenBack(takenBack);
  }
  if (leaving.length) startupPreset.takenBackDatasets = leaving;
  if (refreshing.length) startupPreset.refreshedDatasets = refreshing.map(({ id }) => id);
  await packState.reportCollisions();
  if (!startupPreset.applied)
    await packState.compare(new Set([...priorSlices].filter((id) => !refreshing.some((item) => item.id === id))));
  if (startupProfile) {
    const installed = new Set(store.state.provenance?.datasetSlices);
    for (const { id } of datasets)
      if (!installed.has(id)) throw new Error('Missing receipt for startup dataset ' + id + '.');
    startupPreset.datasets = datasets.map(({ id }) => id);
    startupPreset.appliedDatasets = addedDatasets;
    const otherDatasets = packState.staying(store.state);
    if (otherDatasets.length) startupPreset.otherDatasets = otherDatasets;
  }
  if (startupProfile?.defaultPersona) {
    const field = profileField(startupProfile.name, 'defaultPersona');
    const { key, contactId = null, name = null } = withField(field, () => findPersona(startupProfile.defaultPersona));
    startupPersona = { key, contactId, name };
  }
  bootstrapTimings.presetMs = Math.round(performance.now() - bootstrapStageAt);
  // Only the settings change. Without a storage adapter this is a stage of the start, which works on the state where it is;
  // a copy of the whole state would hold every row a second time.
  const configureInstance = async (instance) => {
    const state = storageAdapter
      ? copyStateGraph(store.state)
      : { ...store.state, simulator: cloneStateData(store.state.simulator) };
    state.simulator ??= {};
    if (instance.deploymentProfile !== undefined) deploymentPin.write(state.simulator, instance.deploymentProfile);
    const variables = { ...state.simulator.environmentVariables };
    for (const [name, value] of Object.entries(instance.environmentVariables ?? {})) {
      for (const existing of Object.keys(variables))
        if (existing.toLowerCase() === name.toLowerCase()) delete variables[existing];
      Object.defineProperty(variables, name, { value, enumerable: true, configurable: true, writable: true });
    }
    state.simulator.environmentVariables = variables;
    state.simulator.portalOverrides = {
      ...state.simulator.portalOverrides,
      settings: mergePortalValues(state.simulator.portalOverrides?.settings, instance.portalOverrides?.settings),
      snippets: mergePortalValues(state.simulator.portalOverrides?.snippets, instance.portalOverrides?.snippets),
    };
    state.simulator.mode = 'local';
    state.simulator.pageMode = 'local';
    state.simulator.live = { enabled: false };
    await saveState(state, { owned: true });
  };
  if (personaInstance)
    await (storageAdapter
      ? configureInstance(personaInstance)
      : store.initialize(() => configureInstance(personaInstance), { deferSave: true }));
  // Closes everything the startup opened so far, then rethrows the startup error.
  const closeAfterStartupFailure = async (cause) => {
    await close().catch((error_) => {
      recordDiagnostic({ code: 'STARTUP_CLEANUP_FAILED', message: error_.message });
      if (Object.isExtensible(cause)) cause.cleanupErrors = error_.errors ?? [error_];
    });
    throw cause;
  };
  try {
    bootstrapStageAt = performance.now();
    startupPhase('organization');
    organization =
      sharedOrganization?.organization ??
      (await organizationHost.createOrganization({
        initializing: true,
        deferSave: true,
        change,
        settings: liveDataverseSettings,
        schema: () => solutionData?.schema ?? null,
        metadataFields: (logical) => modelMetadata()?.entities?.[logical]?.fields,
        metadataSnapshot: () => modelMetadata()?.entities,
        reloadSources: (options) => reload(options),
        corrections: correctionPlans,
      }));
    // Uploaded CLR registrations become visible only once the organization has imported its assemblies.
    const inProfile = (setting) => profileField(startupProfile?.name, setting);
    const profileOperations = checkedStepKeys(
      startupProfile?.operations,
      operations().filter((item) => item.kind === 'plugin-step'),
      { at: inProfile('operations'), error },
    );
    assertKnownNames(profileOperations, {
      at: inProfile('operations'),
      kind: 'operation',
      known: () => operations().map((item) => item.key),
      error,
    });
    if (profileOperations)
      checkOperationOverrides(profileOperations, operations, error, {
        at: inProfile('operations'),
        clock: store.clock,
      });
    operationModes.check({
      setting: operationSetting,
      packs: !sharedOrganization,
      otherSites: Boolean(portalGroup),
      operations,
      error,
      diagnostic: recordDiagnostic,
      clock: store.clock,
    });
    if (!sharedOrganization) organizationHost.checkRuleSteps({ error });
    for (const [rules, at] of [
      [startupProfile?.pluginRules, inProfile('pluginRules')],
      [settingOptionsRest.pluginRules, 'The option pluginRules'],
    ])
      assertKnownNames(rules, {
        at,
        kind: 'rule',
        known: () => (store.state.plugins ?? []).map((rule) => rule.id),
        error,
      });
    // The site's authorization model (portal-authorization.mjs).
    store.setPortalAuthorization(
      createPortalAuthorization({
        store,
        website: () => portal.website,
        portal: () => portal,
        principals: organization.principals,
        fieldSecurity: () => organization.api?.fieldSecurity,
        organizationId: organization.organizationId,
        applicationUser: portalApplicationUser,
        existingApplicationUser: existingPortalApplicationUser,
        diagnostic: recordDiagnostic,
        delaySeconds: () => observedValue(portal.observed, 'recordFilterDelaySeconds'),
        now: () => store.clock.now(),
      }),
    );
    // Live mode maps no visitor, so it generates no roles.
    if (simulatorSettings().mode !== 'live') store.portalAuthorization.assertRoleGrants();
    // The stages above left their save to this one: a start that they or the checks refuse keeps the file as it was.
    if (!sharedOrganization) await store.initialize(() => {});
    organizationRecords = createModelDrivenRecordService({ organization, origin: () => localOrigin });
    // The authorization model is reported once per start.
    {
      const model = store.portalAuthorization.describe();
      recordDiagnostic({
        code: 'PORTAL_AUTHORIZATION_MODEL',
        severity: 'info',
        ...model,
        message:
          model.model === 'enhanced'
            ? `Enhanced authorization (${model.state}, ${model.label}): each visitor runs as its mapped Dataverse user; table permissions hold through the security roles mapped to its web roles and Dataverse column security profiles replace the Web API column permissions.`
            : 'Standard authorization: table permissions and Web API column permissions are evaluated for each visitor.',
      });
      if (model.unknown)
        recordDiagnostic({
          code: 'PORTAL_AUTHORIZATION_STATE_UNKNOWN',
          severity: 'warning',
          state: model.state,
          label: model.label,
          message: `The site record's enhanced authorization value ${model.state} is not documented (Learn lists 0 to 3); the site runs the standard model.`,
        });
    }
    bootstrapTimings.organizationMs = Math.round(performance.now() - bootstrapStageAt);
    if (!sharedOrganization) store.completeInitialization();
    // The site's host application user exists with the site on the platform: a local one is created at start, so no
    // portal request (a rejected write, a Liquid POST) is the one that adds it. Idempotent; live mode creates none.
    if (simulatorSettings().mode !== 'live' && portal.website) await portalApplicationUser();
    if (!sharedOrganization) {
      store.declarePlatformTables();
      // Before the time starts: what a situation moves belongs in the DATA files too.
      storageAdapter?.activate(store.state);
    }
    await serverTime.start();
    if (dataverseConfig.enabled && !sharedOrganization) {
      dataverseCertificate = dataverseConfig.tls
        ? await ensureCertificate(dataverseCertificatePath, { shared: dataverseCertificateFile != null })
        : null;
      // The Arc challenge's secret files sit beside the project state (.paqvilo/mirage/); other shapes need no secret directory.
      dataverse = await organizationHost.startApi({
        host,
        ...dataverseAnswers(),
        tls: dataverseCertificate ? { key: dataverseCertificate.key, cert: dataverseCertificate.cert } : null,
        managedIdentities: managedIdentityList,
        managedIdentityMode,
        secretDirectory: path.join(projectRoot, '.paqvilo', 'mirage'),
        signingKey: tokenSigningKey,
      });
      managedIdentity = organizationHost.managedIdentity;
    }
    if (portalGroup && !sharedOrganization)
      Object.assign(portalGroup, {
        store,
        organization,
        organizationHost,
        managementStorage,
        sourceComponentStorage,
        dataverse,
        dataverseCertificate,
        storageAdapter,
        serverTime,
        closeMembers: [],
      });
    // Starts one listener. A start-up error rejects; once listening, the first error is recorded as one diagnostic per
    // listener, because Node ends the process on a listener error that has no handler.
    const listenOn = (listener, options, name) =>
      new Promise((resolve, reject) => {
        listener.once('error', reject);
        listener.listen(options, () => {
          listener.off('error', reject);
          listener.on('error', recordListenerErrorOnce(recordDiagnostic, name));
          resolve();
        });
      });
    deferSourceIndexWarm = false;
    renderer = warmRenderer(renderer);
    startupPhase('listener');
    await listenOn(server, ownOrigin?.listenOptions?.() ?? { host, port }, 'portal');
    localOrigin = `http://${host === '::1' ? '[::1]' : host}:${server.address().port}`;
    ownOrigin?.bound?.(localOrigin);
    // The administration listens on its own ephemeral port of the same host; its origin is announced once it listens.
    await listenOn(adminServer, { host, port: 0 }, 'admin');
    adminOrigin = `http://${host === '::1' ? '[::1]' : host}:${adminServer.address().port}`;
    // The apps listen on their own ephemeral port of the same host, as the administration does.
    await listenOn(appsServer, { host, port: 0 }, 'apps');
    appsOrigin = `http://${host === '::1' ? '[::1]' : host}:${appsServer.address().port}`;
    // The local identity provider: its own loopback port on the runtime's host, started with
    // the runtime and closed by close() (Ctrl+C, mirage stop, POST /_sim/api/shutdown).
    await externalSignIn.start({ host });
    if (!sharedOrganization) await organizationHost.providers.azureEndpoints?.start();
    companionPortal = {
      services: startupProfile?.companionServices ?? [],
      site: setup?.site,
      portal: localOrigin,
      admin: adminOrigin,
      csrf: adminToken,
      startupPreset,
    };
    const launchCompanions = (portals) =>
      startup.launch(async (stopped) => {
        companions = await launchRuntimeCompanions(portals, {
          dataverse,
          applications: dataverseConfig.applications,
          store,
          host: organizationHost,
          saveState,
          error,
          change,
          diagnostic: recordDiagnostic,
          onShutdown,
          startupPhase,
          stateDir,
          signal: firstSignal(stopped, signal),
        });
        // Any portal of the organization can wait for all services (settle).
        if (portalGroup) portalGroup.companions = companions;
      });
    if (portalGroup) {
      portalGroup.companionPortals.push(companionPortal);
      if (!sharedOrganization) portalGroup.launchCompanions = portalGroup.bind(launchCompanions);
    } else await launchCompanions([companionPortal]);
    bootstrapTimings.listenerMs = Math.round(performance.now() - startedAt);
    bootstrapTimings.memory = { rss: process.memoryUsage().rss, heapUsed: process.memoryUsage().heapUsed };
  } catch (error_) {
    await closeAfterStartupFailure(error_);
  }
  let reloadRequested = false;
  // Source notifications the watcher reported, and how many of them a published or failed reload has covered: status
  // reads a reload as pending from the first notification on, through the debounce and the host settle before reload().
  let watchNotified = 0,
    watchCovered = 0;
  let watchedLayers = '';
  const layerSignature = () =>
    JSON.stringify([
      (solutionData.layers ?? []).map((layer) => [layer.dir, layer.looseFolders]),
      pcfLayers.map((layer) => layer.dir),
      solutionMetadata.plugins?.sourceFiles ?? [],
      portal.codeSite?.compiledDir ?? null,
      suppliedWebFiles(portal).map((entry) => entry.file),
      correctionFiles(),
    ]);
  const currentSources = () => ({
    portal,
    sourcePortal,
    sourceDependencies,
    generatedPresets,
    solutionMetadata,
    solutionData,
    operationWorkflows,
    solutionOperations,
    codeComponents,
    pcfLayers,
    pcfPlatform,
    fingerprint,
    renderer,
    activeProfiles,
    solutionScan,
    solutionInventory,
    clientResources,
  });
  // Puts a reload's candidate in force in one synchronous step. A page render admitted before it is dispatched again
  // (requirePortalSourceEpoch), so its response comes from one version of the sources.
  function adoptSources(candidate) {
    ({
      portal,
      sourcePortal,
      sourceDependencies,
      generatedPresets,
      solutionMetadata,
      solutionData,
      operationWorkflows,
      solutionOperations,
      codeComponents,
      pcfLayers,
      pcfPlatform,
      fingerprint,
      renderer,
      activeProfiles,
      solutionScan,
      solutionInventory,
      clientResources,
    } = candidate);
    store.presetLibrary = generatedPresets;
    portalSourceEpoch++;
  }
  const configuredPortal = async (source, metadata) =>
    applyPortalOverrides(await environmentBound(source, store.state, metadata), config().portalOverrides);
  // What a reload reads whatever its scope: the deployment profile, the portal export and what its scripts depend on.
  async function importReloadSources() {
    const replaced = sourcePortal,
      pin = structuredClone(config().deploymentProfilePin ?? null),
      records = structuredClone(simulatorSettings().modelDriven?.records);
    const profiles = await loadProfiles(pin);
    const imported = await importSource(records, profiles);
    if (requirePortalSource) assertPortalSource(imported);
    const candidate = { ...currentSources(), activeProfiles: profiles, sourcePortal: imported };
    return publishing.prepare(candidate, async () => {
      candidate.portal = await configuredPortal(imported);
      const dependencies = withObservedDependencies({
        ...(await discoverSourceDependencies(candidate.portal, { sources: scriptSourceCache })),
        compat: localOverrides.compat,
      });
      return { replaced, pin, records, imported, profiles, dependencies, portal: candidate.portal };
    });
  }
  // False when a configuration change replaced or selected other sources after `loaded` was read: a deployment profile
  // switch that finished meanwhile, or one that had set the portal but not yet its pin when the import began. Asked in
  // the change queue, where no switch is halfway.
  const stillSelected = (loaded) =>
    sourcePortal === loaded.replaced &&
    isDeepStrictEqual(config().deploymentProfilePin ?? null, loaded.pin) &&
    isDeepStrictEqual(simulatorSettings().modelDriven?.records, loaded.records);
  // The findings of the last full load. A content reload keeps them: it does not repeat the steps that raised them.
  let loadFindings = new Set();
  // A finding that a content reload raises again replaces the kept one.
  const repeatedFindings = (raised) => {
    const text = ({ time: _time, traceId: _trace, spanId: _span, ...finding }) => JSON.stringify(finding);
    const again = new Set(raised.map(text));
    return new Set([...loadFindings].filter((finding) => again.has(text(finding))));
  };
  const contentMetadata = createCommittedMetadata({ store, read: modelMetadata });
  /**
   * The short reload: only what pages read changed (portal-content-reload.mjs), so the Solutions, the permissions and
   * the rest of the state are kept, and nothing is saved. False when the change needs the full reload.
   */
  async function reloadPortalContent(loaded) {
    const previousFindings = new Set(diagnostics.list());
    const reloaded = await change(async () => {
      if (!stillSelected(loaded)) return false;
      // The Solutions stay as they were read, so the corrections of them have to be the same.
      const [read, next] = [activeProfiles.corrections, loaded.profiles.corrections];
      if (read?.solutionKey !== next?.solutionKey) return false;
      if (next) next.solution = read.solution;
      const candidate = {
        ...currentSources(),
        activeProfiles: withDefinedVariables(loaded.profiles, solutionData.environmentVariables),
        sourcePortal: loaded.imported,
        sourceDependencies: loaded.dependencies,
      };
      return publishing.prepare(candidate, async () => {
        candidate.portal = await configuredPortal(loaded.imported);
        candidate.generatedPresets = initialState(candidate.portal, bootstrapOptions()).presets;
        const metadata = contentReloadMetadata(currentSources(), candidate, { savedPresets: store.state.presets });
        if (!metadata) return false;
        candidate.solutionMetadata = metadata;
        const effective = contentMetadata.current(metadata);
        const tables = changedProjections(
          projectedTables(portal, effective),
          projectedTables(candidate.portal, effective),
          store.state.mappings,
        );
        if (!tables) return false;
        candidate.fingerprint = await calculateFingerprint(undefined, candidate);
        // Read again: a request can have changed the metadata since.
        candidate.renderer = await warmRendererInSteps(
          buildRenderer(candidate.portal, contentMetadata.current(metadata)),
        );
        await publishContent(tables, candidate);
        return true;
      });
    });
    if (reloaded) {
      const raised = diagnostics.list().filter((finding) => !previousFindings.has(finding));
      // What this pass raised is not kept by the next one, which raises it again unless it was fixed.
      loadFindings = loadFindings.difference(repeatedFindings(raised));
      diagnostics.remove(previousFindings.difference(loadFindings));
    }
    return reloaded;
  }
  async function publishContent(tables, candidate) {
    const publish = () => publishProjectedRows(tables, () => adoptSources(candidate));
    if (!storageAdapter) return publish();
    return storageAdapter.bootstrap(publish, () => store.state, { tables: new Set(Object.keys(tables)) });
  }
  // The projected portal tables with `site` as this portal. A shared organization holds the rows of all its portals.
  let lastProjection = null;
  const projectedTables = (site, metadata) => {
    if (portalGroup)
      return sharedManagementTables(
        portalGroup.projections.map((projection) =>
          projection === siteProjection ? () => powerPagesTables(site, metadata) : projection,
        ),
      );
    // A reload compares the tables it prepares with those of the portal in force: the ones the last reload prepared.
    // The merge above changes what it gets, so it always takes new ones.
    if (lastProjection?.site !== site || lastProjection.metadata !== metadata)
      lastProjection = { site, metadata, tables: powerPagesTables(site, metadata) };
    return lastProjection.tables;
  };
  // The rows of the projected portal tables follow the export in memory: a start derives them from the export again, and
  // what a visitor changed in them is kept as an overlay (model-driven-storage.mjs), which its own write has saved. Added,
  // removed or moved rows take a row transaction, which can be undone, and are written with the next save.
  async function publishProjectedRows(tables, adopt) {
    const sameRows = () =>
      Object.entries(tables).every(([entity, { idColumn, rows }]) =>
        isDeepStrictEqual(
          rows.map((row) => row[idColumn]),
          (store.state.tables[entity] ?? []).map((row) => row[idColumn]),
        ),
      );
    const inMemory = sameRows();
    const published = await store.transact(
      () => {
        // A write that was queued before this transaction changed the rows: choose again.
        if (inMemory && !sameRows()) return false;
        // The projected portal tables hold no form, view, app or site map.
        const carry = contentMetadata.carrier();
        managementStorage.materializeRows(tables);
        if (inMemory && Object.keys(tables).length) {
          store.committed(Object.keys(tables));
          // A journal holds the rows of before: the next save compares with memory and would leave these out.
          store.saveLater(Object.keys(tables));
        }
        store.onCommit(() => {
          adopt();
          carry();
        });
        return true;
      },
      inMemory
        ? { lazyReadSnapshot: true, skipSaveIfUnchanged: true }
        : { incremental: true, derivedTables: new Set(Object.keys(tables)) },
    );
    if (!published) await publishProjectedRows(tables, adopt);
  }
  /**
   * The full reload: the Solutions are read and the whole state is composed again. Everything is prepared beside the
   * sources in force, which answer requests until the state commits; a failure leaves them as they are. False when
   * `loaded` is no longer what the configuration selects.
   */
  async function reloadPortalAndSolutionSources(loaded) {
    const correctedBefore = solutionScan?.correctionsKey;
    const solutions = await publishing.prepare({ ...currentSources(), activeProfiles: loaded.profiles }, () =>
      readSolutions({ source: loaded.portal, profiles: loaded.profiles }),
    );
    organizationHost.checkSources(solutions.data.layers);
    // Include preliminary checks in the old findings. The final binding below can report a denied or missing
    // secret before the state transaction starts. Keep those findings and the ones raised during publication.
    const previousFindings = diagnostics.list();
    // The switch queues with configuration changes and takes the overrides in force now.
    const published = await change(async () => {
      if (!stillSelected(loaded)) return false;
      const candidate = {
        ...currentSources(),
        ...solutions.sources,
        sourcePortal: loaded.imported,
        sourceDependencies: loaded.dependencies,
      };
      candidate.activeProfiles = withDefinedVariables(loaded.profiles, candidate.solutionData.environmentVariables);
      await publishing.prepare(candidate, () => publishCandidate(candidate));
      return true;
    });
    if (!published) return false;
    // A full list drops its oldest entries meanwhile, so the previous findings are known by identity.
    diagnostics.remove(previousFindings);
    localResources.check();
    loadFindings = new Set(diagnostics.list());
    if (portalGroup && !sharedOrganization && solutionScan?.correctionsKey !== correctedBefore)
      for (const read of portalGroup.solutionReaders) await read();
    return true;
  }
  async function publishCandidate(candidate) {
    candidate.portal = await configuredPortal(candidate.sourcePortal, candidate.solutionData);
    candidate.generatedPresets = initialState(candidate.portal, bootstrapOptions(candidate.solutionData)).presets;
    candidate.fingerprint = await calculateFingerprint(undefined, candidate);
    // One isolated transaction, as in standalone-runtime.mjs: the recompiled state (the new table permissions among it) and
    // the re-registered Solution source modules (custom APIs, duplicate rules, workflows, plug-in registrations) commit
    // together or not at all, and the sources that produced them come into force with that commit.
    const publish = () =>
      store.transact(
        async () => {
          const library = store.presetLibrary;
          store.onRollback(() => (store.presetLibrary = library));
          store.presetLibrary = candidate.generatedPresets;
          await replaceCompiledState(store.state, { expectedRevision: store.revision, inPlace: true });
          if (!sharedOrganization) {
            await organizationHost.refreshSources(candidate.solutionData?.schema);
            await organizationHost.loadCanvas({ publish: (use) => store.onCommit(use) });
          }
          candidate.renderer = await warmRendererInSteps(buildRenderer());
          store.onCommit(() => {
            adoptSources(candidate);
            // Sources that leave the state as it is are not saved, but what is read from them is read again.
            store.committed();
          });
        },
        { isolated: true, concurrentReads: true, skipSaveIfUnchanged: true },
      );
    await (storageAdapter ? storageAdapter.bootstrap(publish, () => store.state) : publish());
  }
  // A pass that changed the set of layers restarts the watcher with the new list.
  async function restartWatcherForLayers(notified) {
    if (!watch || watchedLayers === layerSignature()) return;
    await restartWatcher();
    // The restart cancelled the reload a notification during this pass scheduled, and the new watcher does not
    // report it again: one more pass reads those paths.
    if (watchNotified > notified) reloadRequested = true;
  }
  // The last failed reload with its finding, null once a reload succeeds. Letting go of a locked file raises no file event,
  // so a pass that failed is asked for again while a notification of the watcher is still unread.
  let failedReload = null,
    readNotifications = 0;
  const failedReloadStatus = () =>
    failedReload && {
      message: failedReload.finding.message,
      at: failedReload.at,
      files: [...changedPaths.keys()].sort(compareText).slice(0, 50),
      retrying: sourceRetry.pending,
    };
  function reloadRecovered() {
    if (failedReload) diagnostics.remove([failedReload.finding]);
    failedReload = null;
  }
  function reloadFailed(error) {
    // The same failure of a further attempt is one finding.
    if (failedReload?.finding.message === error.message) return;
    reloadRecovered();
    recordDiagnostic({ code: 'RELOAD_FAILED', message: error.message });
    failedReload = {
      finding: diagnostics.list().findLast((entry) => entry.code === 'RELOAD_FAILED'),
      at: new Date().toISOString(),
    };
  }
  const retryUnread = (held) => {
    if (!watch || lifetime.closing || watchNotified <= readNotifications) return;
    // Counted until the attempt is asked for: what waits for the sources waits for that too.
    retriesUnderWay++;
    void sourceRetry.failed(held).finally(() => {
      retriesUnderWay--;
      sourcesSettlement.check();
    });
  };
  // A call always reads everything again. The watcher knows which files changed: it asks for the short reload when it can.
  let fullReloadRequested = false,
    changesLost = false;
  async function reload({ settle = true, watched = false } = {}) {
    if (lifetime.closing) return;
    if (!watched) {
      fullReloadRequested = true;
      sourceChanges.unknown();
    }
    // Settled outside the host change queue (as standalone-runtime.mjs does): a job's api.change would wait on a held queue.
    // A job that reloads (an uninstall) is itself part of what settles: it reloads without that wait.
    try {
      if (settle) await organizationHost.settle();
    } catch (error) {
      // No pass runs for the notifications seen so far: they fail as a failed pass does, and status returns to idle.
      watchCovered = watchNotified;
      reloadFailed(error);
      retryUnread();
      sourcesSettlement.passEnded([...changedPaths.keys()].sort(compareText), error);
      sourcesSettlement.check();
      throw error;
    }
    if (lifetime.closing) return;
    reloadRequested = true;
    if (reloadPromise) return reloadPromise;
    reloadPromise = (async () => {
      while (reloadRequested && !lifetime.closing) {
        reloadRequested = false;
        // The notifications this pass reads; a later one is covered by the next pass.
        const notified = watchNotified;
        const taken = new Map(changedPaths);
        const changed = [...taken.keys()].sort(compareText);
        changedPaths.clear();
        sourceRetry.started();
        // What was reported since then is newer.
        const putBack = (files) => {
          for (const file of files) if (!changedPaths.has(file)) changedPaths.set(file, taken.get(file));
        };
        const readAll = fullReloadRequested || changesLost;
        const portalOnly = !readAll && portalPathsOnly(changed);
        const controlsOnly = !readAll && controlSourcesOnly(changed);
        fullReloadRequested = false;
        let held = [],
          failure = null;
        try {
          held = await heldFiles(changed);
          if (held.length && sourceRetry.waits) throw heldFileError(held);
          await reloadPass({ changed, portalOnly, controlsOnly, notified });
          reloadRecovered();
          putBack(held.map(({ file }) => file));
          if (held.length) void sourceRetry.failed(held);
          else {
            readNotifications = notified;
            sourceRetry.succeeded();
          }
        } catch (err) {
          failure = err;
          watchCovered = Math.max(watchCovered, notified);
          putBack(changed);
          reloadFailed(err);
          // What this pass was to read outside the portal export is still unread, whatever changes next.
          fullReloadRequested ||= !portalOnly;
          // A change reported while this pass read the sources (a checkout still writing, a folder put back) was not
          // read by it: it gets its own pass, as after a pass that published. Only the last pass's failure is thrown.
          reloadRequested ||= watchNotified > notified;
          if (!reloadRequested || lifetime.closing) {
            retryUnread(held);
            throw err;
          }
        } finally {
          sourcesSettlement.passEnded(changed, failure);
        }
      }
    })().finally(() => {
      reloadPromise = null;
      sourcesSettlement.check();
    });
    return reloadPromise;
  }
  async function reloadPass({ changed, portalOnly, controlsOnly, notified }) {
    const started = performance.now(),
      previousPortal = sourcePortal;
    sourcesReadAt = Date.now();
    let scope = controlsOnly && (await reloadCodeComponentSources()) ? 'code-components' : null;
    // Sources that a configuration change replaced while they were read are read again, for what it selected.
    /* NOSONAR: close() sets it while the sources are read */ while (!scope && !lifetime.closing) {
      const loaded = await importReloadSources();
      if (portalOnly && (await reloadPortalContent(loaded))) scope = 'portal-content';
      else if (await reloadPortalAndSolutionSources(loaded)) scope = 'full';
    }
    if (!scope) return;
    // A web file edit was announced when it was saved (announceWebFiles): nothing else changed since.
    const announced = scope === 'portal-content' && fingerprint === announcedFingerprint;
    announcedFingerprint = null;
    if (!announced) revision++;
    bootstrapTimings.lastReload = {
      at: new Date().toISOString(),
      durationMs: Math.round(performance.now() - started),
      scope,
      changed: changed.slice(0, 50),
      changedCount: changed.length,
    };
    recordDiagnostic(sourcesReloadedDiagnostic(revision, changed, scope, appliedPermissionModel?.source));
    recordReloadNotices(previousPortal, sourcePortal, revision);
    await restartWatcherForLayers(notified);
    watchCovered = Math.max(watchCovered, notified);
    if (announced) return;
    publishLog('reload', {
      revision,
      message: `Sources reloaded (revision ${revision}, ${changed.length} changed path(s)).`,
    });
    events.send(`event: reload\ndata: ${revision}\n\n`);
  }
  // The corrections files, and what their entries read: another file or the files of another profile.
  const correctionFiles = () => activeProfiles.corrections?.files ?? [];
  // Files outside the export that the active deployment profile's `pages` section reads.
  const pagesProfileFiles = () => [
    ...pagesFilesOf(activeProfiles),
    ...correctionFiles(),
    ...suppliedWebFiles(portal).map((entry) => entry.file),
  ];
  const portalPathsOnly = (changed) =>
    onlyPortalPaths(changed, {
      sourceDir,
      pagesFiles: pagesProfileFiles(),
      otherSources: [
        ...(solutionData.layers ?? []).map((layer) => layer.dir),
        ...solutionRoots.filter((root) => !isWithin(sourceDir, root)),
        ...(modelDrivenSettingsValue.clientSources ?? []),
        ...(solutionMetadata.plugins?.sourceFiles ?? []),
        ...canvasSourceWatch(settingOptionsRest.canvas?.sources, projectRoot).roots,
        ...(settingOptionsRest.pcf?.sources ?? []).map((source) => source.path),
        ...(settingOptionsRest.pcf?.platformLibraries ?? []),
        ...pcfLayers.map((layer) => layer.dir),
        ...[portal.codeSite?.configFile, portal.codeSite?.compiledDir].filter(Boolean),
        ...['environmentVariables', 'connectionReferences'].flatMap((section) =>
          [activeProfiles.enabled[section] ? activeProfiles.sources[section] : []].flat(),
        ),
      ],
    });
  // The bytes of a web file are read for each request, so the browser is told as soon as the file is saved. The pass that
  // follows refreshes the source index and the script dependencies. With the content delivery network model the bytes are
  // kept until that pass publishes, so its event is the first after which a page gets the new file.
  let announcedFingerprint = null;
  async function announceWebFiles(changed) {
    if (observedCdn(portal)) return;
    const served = new Set(portal.webFiles.map((entry) => entry.file && path.resolve(entry.file)));
    // `add` too: the comparison after the start does not know that the file was there before.
    const edited = changed.filter(([file, event]) => event !== 'unlink' && served.has(path.resolve(file)));
    if (!edited.length) return;
    // With another change in the same save, the fingerprint and that change's own event follow with the pass.
    if (edited.length === changed.length) {
      const epoch = portalSourcePublications ? null : portalSourceEpoch;
      const next = await calculateFingerprint();
      // Sources published meanwhile have their own event, and a fingerprint that is newer than this one.
      if (lifetime.closing || next === fingerprint || epoch !== portalSourceEpoch) return;
      announcedFingerprint = fingerprint = next;
    }
    revision++;
    publishLog('reload', { revision, message: `Web files changed (revision ${revision}).` });
    events.send(`event: reload\ndata: ${revision}\n\n`);
  }
  // Watch : the portal export plus only the table-metadata parts of each
  // solution layer (Entities, Other, OptionSets, environment variables); a change in
  // the set of layers restarts the watcher with the new layer list.
  async function restartWatcher() {
    if (lifetime.closing) return;
    const previousWatcher = watcher;
    sourceChanges.listen(null);
    const layers = solutionData.layers ?? [];
    watchedLayers = layerSignature();
    clearTimeout(watcherTimer);
    const pluginSources = [
      ...(solutionMetadata.plugins?.sourceFiles ?? []),
      ...Object.values(profileConfig.profiles).flatMap((sources) => Object.values(sources).flat()),
      ...correctionFiles(),
      ...suppliedWebFiles(portal).map((entry) => entry.file),
    ];
    const pluginSourceKeys = new Set(pluginSources.map((file) => path.resolve(file).toLowerCase()));
    const clientSources = modelDrivenSettingsValue.clientSources ?? [];
    const codeSite = portal.codeSite;
    const codeSiteSources = [codeSite?.configFile, codeSite?.compiledDir].filter(Boolean);
    const canvasWatch = canvasSourceWatch(settingOptionsRest.canvas?.sources, projectRoot);
    // A <Library>@<version>.js clientSources entry is a file root (watched as that file), never a directory layer.
    // A pcf.sources entry is watched from its configured path, so its first build is seen too.
    const pcfSourceWatch = [
      ...(settingOptionsRest.pcf?.sources ?? []).map((source) => source.path),
      ...(settingOptionsRest.pcf?.platformLibraries ?? []),
      ...pcfLayers.map((layer) => layer.dir),
    ];
    // Every file of a canvas app source and of a compiled code site is a source.
    const isWholeSource = (file) =>
      canvasWatch.contains(file) ||
      (codeSite?.compiledDir && (file === codeSite.compiledDir || file.startsWith(codeSite.compiledDir + path.sep)));
    const isOutput = stateOutputFilter({
      stateFile,
      files: storageAdapter?.dataFiles,
      storageRoots: stateFile
        ? localStorageRoots(settingOptionsRest.providers, path.dirname(path.resolve(stateFile)))
        : [],
      stateDir,
      // The services of all portals of an organization keep their logs in one state directory.
      services: portalGroup?.companionServices ?? startupProfile?.companionServices,
    });
    const ignoreSource = solutionWatchFilter({
      sourceDir,
      roots: [...solutionRoots, ...clientSources],
      controlTrees: pcfSourceWatch,
      layers: [
        ...layers,
        ...clientSources.filter((source) => !/[.]js$/i.test(source)).map((dir) => ({ type: 'directory', dir })),
      ],
      exclude: [isOutput],
    });
    const ignored = (file, stats) =>
      pluginSourceKeys.has(path.resolve(file).toLowerCase()) ||
      file === codeSite?.configFile ||
      (isWholeSource(file) && !isOutput(file))
        ? false
        : ignoreSource(file, stats);
    watcher = sourceWatcher(
      [
        sourceDir,
        ...solutionRoots,
        ...clientSources,
        ...pluginSources,
        ...canvasWatch.roots,
        ...codeSiteSources,
        ...pcfSourceWatch,
      ],
      {
        ignoreInitial: true,
        ignored,
        awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 100 },
      },
      { server, since: sourcesReadAt, previous: previousWatcher },
    );
    const watched = watcher;
    const watchReady = new Promise((resolve) => {
      const settled = () => {
        watched.off('ready', settled);
        watched.off('error', settled);
        if (watcherReadyRelease === settled) watcherReadyRelease = null;
        resolve();
      };
      watcherReadyRelease = settled;
      watched.once('ready', settled);
      watched.once('error', settled);
    });
    const scheduleReload = () => {
      watchNotified++;
      clearTimeout(watcherTimer);
      watcherTimer = setTimeout(() => {
        if (lifetime.closing) return;
        announceWebFiles([...changedPaths]).catch(() => {});
        reload({ watched: true }).catch(() => {});
      }, 250);
    };
    watcher.on('all', (event, file) => {
      if (lifetime.closing || isOutput.parentFolder(event, file ?? '')) return;
      if (file) changedPaths.set(file, event);
      sourceChanges.note(event, file ?? '');
      scheduleReload();
    });
    // Changes were lost, in the export or outside it. The watcher now compares the files and reports those that changed,
    // which can be none (a late notice of what the start has read). Until then a pass reads everything.
    watcher.on('lost', () => {
      if (lifetime.closing) return;
      sourceChanges.unknown();
      changesLost = true;
      // A pass that runs now has relied on the reported files.
      if (reloadPromise) scheduleReload();
    });
    watcher.on('compared', () => {
      changesLost = false;
    });
    watcher.on('error', (err) => {
      sourceChanges.unknown();
      recordDiagnostic({ code: 'WATCH_ERROR', message: err.message });
    });
    await watchReady;
    sourceChanges.listen(ignored);
    bootstrapTimings.watcher =
      watched.nativeWatchCount?.() > 0
        ? { backend: 'windows-recursive', handles: watched.nativeWatchCount() }
        : { backend: 'chokidar', directories: Object.keys(watched.getWatched?.() ?? {}).length };
    await previousWatcher?.close();
  }
  // The watcher starts after the listeners and shares the startup cleanup: a failure closes what the startup opened.
  if (watch) await restartWatcher().catch(closeAfterStartupFailure);
  try {
    startup.throwIfStopped();
  } catch (error_) {
    await closeAfterStartupFailure(error_);
  }
  ready = true;
  startupTableSizes = largestTables(store.state.tables);
  bootstrapTimings.startupMs = bootstrapTimings.listenerMs = Math.round(performance.now() - startedAt);
  localResources.check();
  loadFindings = new Set(diagnostics.list());
  startupPhase('listener-ready');
  const simulator = {
    server,
    adminServer,
    appsServer,
    store,
    live,
    get portal() {
      return portal;
    },
    url: localOrigin,
    // This runtime's instance (id, name, start, host, container) and its identity document (GET /.well-known/paqvilo).
    instance: runtimeIdentity.instance(),
    identity: () => identityDocument('portal'),
    [RUNNING]: running,
    ...(settingOptionsRest.selectedPluginRoot
      ? { selectedPluginBuilds: () => structuredClone(solutionMetadata.plugins.selectedBuilds) }
      : {}),
    adminOrigin,
    adminUrl: `${adminOrigin}/__sim/`,
    setupUrl: `${adminOrigin}/_setup/`,
    appsOrigin,
    appsUrl: `${appsOrigin}/`,
    appsToken,
    // The local identity provider of external sign-in: { available, origin, port, providers, ... }.
    get identityProvider() {
      return externalSignIn.status();
    },
    // The loopback Azure endpoints (null when off): connectionStrings() for tools and tests.
    azureEndpoints: organizationHost.providers.azureEndpoints,
    // The simulated Dataverse API listener (null when disabled), for tools and tests.
    get dataverse() {
      return dataverse
        ? {
            origin: dataverse.origin,
            tlsOrigin: dataverse.tlsOrigin,
            authority: dataverse.authority,
            tenantId: dataverse.tenantId,
            organizationId: dataverse.organizationId,
            tdsPort: dataverse.tdsPort,
            requests: dataverse.requests,
          }
        : null;
    },
    ...handleMethods({
      store,
      applyDataset,
      state: publicState,
      preflight: (request) => runWithPortalPacks(() => preflight(request)),
      reload: ({ settle } = {}) => runWithPortalPacks(() => reload({ settle })),
      sourcesSettled: sourcesSettlement.settled,
      dataverse: () => dataverse,
      settle: (options) =>
        runWithPortalPacks(() =>
          settleRuntime(options, {
            settle: organizationHost.settle,
            pending: organizationHost.pendingWork,
            companions: portalGroup ? portalGroup.companions : companions,
          }).catch((error_) => {
            throw withOpenRequests(error_, () => openRequests.report(requests));
          }),
        ),
    }),
    // The server's time and the dates of records (time-control.mjs), as /_sim/api/time and `paqvilo mirage time`.
    time: timeMethods(serverTime),
    scenes: {
      list: sceneController.list,
      start: sceneController.start,
      stop: sceneController.stop,
    },
    // The administration token (x-sim-csrf on /_sim); constant for the life of the server. The portal's page token is portalToken.
    csrf: adminToken,
    portalToken: csrf,
    // What close() still waits for, by kind; an organization's shared work is counted by the portal that closes it.
    pendingWork: () => ({
      requests: activeRequests.size,
      ...(scenes.size && { scenes: sceneController.pending() }),
      companions: companions?.running() ?? 0,
      ...(sharedOrganization ? {} : organizationHost.pendingWork()),
    }),
    applyPreset: async (name) => {
      if (lifetime.closing) throw new DataError('The local runtime is shutting down.', 503, 'HostEnded');
      return runWithPortalPacks(() => change(() => applySelectedPreset(name)));
    },
    status: () => publicState({ summary: true }).status,
    // The pages and web templates that this portal has answered with since its start (page-coverage.mjs).
    pageCoverage: () => pageCoverage.report(portal),
    // Sign-in for tools and tests that render portal routes as a persona :
    // { cookieHeader: "paqvilo-mirage-auth-<port>=…" for a Cookie request header, identity }.
    // browserSession: true issues the session as a browser sign-in (lifetime, security stamp) with its Set-Cookie
    // header in setCookie; without it the cookie value is a programmatic session for tools and tests.
    signIn: (contactId, { browserSession = false, roles, ...unknown } = {}) => {
      assertKnownOptions('simulator.signIn(contactId, options)', unknown, ['roles', 'browserSession']);
      const session = signInSession(contactId, { roles });
      if (browserSession) {
        const setCookie = authSessions.cookie(session);
        return { cookieHeader: cookieRequestHeader(setCookie), setCookie, identity: describeSession(session) };
      }
      return {
        cookieHeader: `${authSessions.name}=${authSessions.value(session)}`,
        identity: describeSession(session),
      };
    },
    // The trace store's read and settings methods (docs/design/tracing.md), as the testing client exposes them.
    trace: traceMethods(traces),
    close,
  };
  if (portalGroup)
    for (const method of [
      'state',
      'applyPreset',
      'applyDataset',
      'flowRuns',
      'preflight',
      'signIn',
      'applicationToken',
      'reload',
      'settle',
      'close',
      RUNNING,
    ])
      simulator[method] = portalGroup.bind(simulator[method]);
  // The sites of a shared organization resume its saved work together, once every site is ready (createPortalGroup).
  // A start aborted this late is closed again and its files are put back, so nothing of it may run.
  else if (!signal?.aborted) organizationHost.resume();
  return simulator;
}
