/** Names that are no settings any more: Mirage always answers as the recorded sites do. Stating one is an error. */
export const REMOVED_SETTINGS = new Set(
  `azureFileResponse dataverseExpandLimit fetchAllWithoutFilter liquidDecimalStringMultiply liquidFetchErrorMessage
  liquidFetchExecution liquidFetchTop liquidFilterErrors liquidFilterRegistration liquidHtmlVoidSerialization
  liquidPathAndQueryFragment liquidRelativeQueryResolution liquidServiceTags liquidTimesDispatch modalFormShell
  modalFormWebsite pageErrorPresentation portalFetchTextInequality portalFetchXmlAuthoring powerPagesFlowTriggerSchema
  redirect301 serverLogicResponse siteMarkerRedirect webApiApply webApiCountSegment webApiDateParsing
  webApiErrorDetails webApiFetchAllAttributes webApiFetchNameAttributes webApiFieldListCase webApiFileDownload
  webApiInvalidDate webApiMutationPermissionText webApiNavigationListing webApiReadResponse webApiReferenceErrors
  webApiWriteHeaders webTemplateResponseNewline`.split(/\s+/),
);

/** Observed values that are a choice between documented behaviours. */
export const OBSERVED_CHOICES = {
  formSubmissionErrorMarkup: ['inline', 'paragraph'],
  // Which refusals carry innererror while the site sets Webapi/error/innererror to true: each one (default, as recorded), or
  // failures of Dataverse only.
  webApiInnerError: ['all-errors', 'dataverse-errors'],
  webApiUpdatePermissionQuery: ['native-classic'],
  // Defaults first: the text of every hosted capture (the demo site, hosted session F1) and the cdscode F1 sent.
  webApiCdsErrorMessage: ['Common Data Service error occurred.', 'CDS error occurred.'],
  webApiCdsErrorCode: ['cdscode', 'innererror'],
  webApiAntiForgery: ['cookie-mismatch-403', 'decryption-401'],
  webApiCollectionUnlink: ['navigation', 'lookup'],
  // The code component host's EntityDefinitions read: refused (every recording since 2026-12-17) or answered (2026-11-26).
  webApiEntityDefinitions: ['refused', 'answered'],
  webApiWriteResponse: ['portal-classic', 'portal-empty-204'],
  // GET routes below an entity: "refused" (hosted session F1: /<column> and navigations to another table answer 403 All
  // Columns, a collection navigation to the same table names itself; lib/webapi-handler.mjs assertMemberRead) or
  // "served" (the former local model).
  webApiMemberReads: ['refused', 'served'],
  webApiRequestBody: ['strict', 'portal-classic'],
  anonymousDataAccess: ['allowed', 'blocked'],
  // A permission below an inactive parent permission: by default its rights reach only what was recorded. "closed" keeps
  // the table closed, "unrestricted" also opens chains that are not recorded (lib/inactive-parent.mjs).
  tablePermissionOrphans: ['closed', 'unrestricted'],
  tablePermissionParentWithoutRelationship: ['unfiltered-collections'],
  tablePermissionQueryPipeline: ['row-filtered', 'native-classic'],
  portalFetchLookupDisplayProjection: ['omit-scalars'],
  webApiFetchXmlLinkTypes: ['dataverse', 'portal-classic'],
  liquidFetchXmlLinkTypes: ['dataverse', 'portal-classic'],
  fetchLinkBudgetError: ['documented', 'reported-counts'],
  odataPermissionQueryPipeline: ['modeled', 'native-classic'],
  odataSameTableParentAnchor: ['shared-root'],
  // A portal Web API list under a Global Read grant: "unbound" (default: the read is unfiltered and the length of the
  // user's Parent paths does not matter) or "nested-lookup-error" (such a path of four or more lookups, the contact lookup
  // of a Contact permission included, still answers 501 0x8006088a; lib/odata-permission-query.mjs). Without a Global grant
  // the length of the path decides, and the setting has no effect.
  odataGlobalGrantParentPaths: ['unbound', 'nested-lookup-error'],
  // eq-userid, ne-userid, eq-businessid and ne-businessid of portal FetchXML evaluate against the site's application user.
  portalFetchIdentityOperators: ['application-user'],
  liquidFetchRights: ['read-only', 'native-classic'],
  // The environment's SharePoint integration: on with the sharepointDocuments storage route, or "off" as hosted session F7
  // recorded it (lib/sharepoint-document-table.mjs).
  sharePointIntegration: ['storage', 'off'],
  // The default of these two follows the data model of the portal (lib/platform-facts.mjs).
  webFileMimeCharset: ['utf8', 'source'],
  // Last-Modified of a web file and what answers 304 with it.
  webFileLastModified: ['none', 'content'],
  nativeFormTransport: ['json', 'postback'],
  // Native number boxes of a page culture other than the captured en-US and de-DE: "captured" (default: invariant
  // numbers, FORM_NUMBER_CULTURE_UNCAPTURED) or "locale-data" (the culture's marks from the locale data, uncaptured).
  nativeNumberCultures: ['captured', 'locale-data'],
  // /_services/execute-workflow: "list-action" (Mirage's default: a list's own workflow action, its signed
  // configuration and read/write access to the record) or "any-on-demand" (hosted session F2 OPS-01f: any on-demand
  // workflow, run as the site's application user, with no list or secure configuration; lib/native-services.mjs).
  executeWorkflowAccess: ['list-action', 'any-on-demand'],
  // Local account registration with a taken user name or address: "generic" (Mirage's default: 409 naming neither) or
  // "named" (hosted session F4 AUTH-04g: `The username "x" is already taken.`; lib/local-accounts.mjs).
  registrationDuplicateMessages: ['generic', 'named'],
  // A local account confirmation link: "one-time" (Mirage's default) or "reusable" (hosted session F4 AUTH-04g).
  confirmationLinkReuse: ['one-time', 'reusable'],
  // The private-site admission deadline: "application-cookie" (Mirage's default: the ExpireTimeSpan, 24 hours without
  // it) or "fixed-day" (24 hours whatever the cookie lifetime; hosted session F4 AUTH-06h held an admission at least
  // 59 minutes with a 6-minute cookie; lib/external-login.mjs admissionSessionLifetime).
  privateSiteAdmissionLifetime: ['application-cookie', 'fixed-day'],
  // List OData feeds: "removed" (the platform default since June 2026, LIST_ODATA_FEED_REMOVED:
  // /_odata/<feed> answers the Page Not Found page) or "served" (a site observed still serving them).
  listODataFeeds: ['removed', 'served'],
  modalLoadOrdering: ['ready', 'immediate'],
  // Web API FetchXML join keys (link-entity from/to): "structural" (default: they need no Webapi/<table>/fields listing,
  // as on the native-classic lane; lib/webapi-policy.mjs webApiFetchPolicy) or "listed" (they are checked as columns).
  webApiFetchJoinFields: ['listed', 'structural'],
  // A portal Create (Web API or form) whose row leaves a Parent-scope grant's lookup empty: by default the grant admits it
  // in the recorded cases (lib/data.mjs unboundParentCreate), "global-chain" at any level below a Global root but under no
  // other active root, and "parent-required" never.
  parentScopeUnboundCreate: ['parent-required', 'global-chain'],
  // A portal Create whose row leaves a Contact-scope grant's contact lookup empty: by default the grant admits the recorded
  // cases only (RECORDED_UNBOUND_CREATES in lib/data.mjs), "admit" each portal create of a signed-in visitor.
  contactScopeUnboundCreate: ['admit'],
  // A portal Web API OData collection read of a table with a read grant whose Parent-scope chain passes a many-to-many
  // relationship: "unexpected-error" answers 400 0x80040216 (lib/webapi-handler.mjs assertChainQueryable); by default
  // the chain is evaluated.
  webApiManyToManyParentChain: ['unexpected-error'],
  webApiPagingCursor: ['keyset'],
  // A Global read without $top or $filter paged by Prefer odata.maxpagesize (dec17-portal spare runs); by default the
  // preference is ignored there, as the code component host's Global read of pcf-parity summary-F answered every row.
  webApiGlobalPaging: ['maxpagesize'],
  // An empty rich text column's hidden value input: "absent" (default: no value attribute, kept empty after load, as
  // hosted RichTextEditorControls rendered it; lib/platform.mjs richTextHiddenValue, lib/richtext-client.mjs) or
  // "json-string" (value="&quot;&quot;", the editor's HTML as a JSON string).
  richTextEmptyValue: ['json-string', 'absent'],
  // The rich text editor's rteEditorReady event on window.top: "absent" (default: no recorded page load sent it) or "sent"
  // (as Learn describes it; the hosted control holds it behind a feature check; lib/richtext-client.mjs announceReady).
  richTextReadyEvent: ['absent', 'sent'],
  // View cells with disableSorting="1": "honoured" (default: their grid headers cannot sort and the grid service refuses
  // the order, as a live Contact form ActionCards subgrid showed) or "ignored" (the headers sort server-side like any
  // other column, as two hosted basic-form subgrids carrying the flag did; lib/native-services.mjs buildLayout).
  gridDisableSorting: ['honoured', 'ignored'],
  // Bootstrap 3 page control lists without Grid/MobileView/EnableHorizontalScroll. The same list can have a different
  // data-mobile-view-enabled flag in two environments (recorded 2027-01-02).
  pageControlListMobileView: ['scroll', 'fold'],
  // Hosting-platform folders (/scripts, /css, /content, /xrm-adx, /js, /areas, /bin) of a request path: "host-answers"
  // (default: the host's 301/403/404 answers before any portal page, as hosted sites answered them;
  // lib/host-directories.mjs) or "portal" (the site answers them as any path).
  hostDirectories: ['portal', 'host-answers'],
  // The legacy /xrm-adx/js/jquery-ui[-<version>][.min].js include: "empty" (default: 200 with an empty body and no
  // content type, as hosted sites answered it; the dialog adapter is then added to documents without the platform
  // bundles) or "dialog-adapter" (Mirage's dialog adapter when the sources open dialogs, else the site's own answer).
  legacyJqueryUiScript: ['dialog-adapter', 'empty'],
  // /_services/about: "status-page" (default: the platform's fixed status page hosted sites answered;
  // lib/platform-fixed-answers.mjs) or "not-served" (the site answers it as any path).
  servicesAbout: ['not-served', 'status-page'],
  subgridLabelMarkup: ['encoded', 'sanitized'],
  webApiErrorStacks: ['diagnostic', 'response-template'],
  dataverseErrorStacks: ['diagnostic', 'response-template'],
  dataverseBulkTargetType: ['inferred', 'required'],
  dataverseChoiceCursor: ['value', 'label'],
  // Which Bootstrap stylesheet the layout links: the platform's own (platformBootstrapPath) or the
  // site's bootstrap.min.css web file (read by lib/liquid.mjs; default from the export).
  bootstrapStylesheet: ['platform', 'web-file'],
  // Site visibility (Power Platform admin, not exported): "private" renders the platform's
  // private-site banner first in the layout body (lib/liquid.mjs).
  siteVisibility: ['public', 'private'],
  contentDeliveryNetwork: ['disabled', 'enabled', 'azure-front-door-static'],
  // "platform": the site sends the default policy Learn documents for sites created after November 10, 2025 while it
  // sets no HTTP/Content-Security-Policy (lib/response-headers.mjs sitePolicy). The export does not show it.
  defaultContentSecurityPolicy: ['none', 'platform'],
  // Which script elements get the nonce of a nonce policy (lib/render-provenance.mjs): "proven" (the default, fail-closed:
  // only scripts and handlers the exported source or the platform wrote) or "every-script" (every script element and
  // inline handler, also those data writes, as hosted session F3 observed).
  scriptNonceScope: ['proven', 'every-script'],
  // Webapi/<table>/fields = "*": "enforced" (the hosted default; read by the Web API policy)
  // or "exempt" (the site was observed exposing every column for such a table).
  webApiWildcard: ['enforced', 'exempt'],
  webApiLookupFields: ['explicit-wire', 'logical-aliases'],
  // Records output only; an empty response does not establish the native integration's admin state.
  powerBiOutput: ['empty', 'placeholder'],
  // Generative AI for site users (Copilot hub governance at tenant, environment or site level; Power Platform admin,
  // not exported): "disabled" answers the Data Summarization API with 400 90041001 (lib/portal-data-summary.mjs).
  siteUserGenerativeAi: ['enabled', 'disabled'],
  // Web pages in a non-visible publishing state in portal search results: "excluded" (Mirage's default for a visitor
  // who cannot preview unpublished content) or "listed" (hosted session F3 PAGE-04f: a hosted site with Dataverse search
  // lists them to every visitor; lib/portal-search.mjs).
  searchUnpublishedPages: ['excluded', 'listed'],
  // The content of ~/Pages/Search.aspx: "keyword" (the site's Faceted Search templates) or "summary" (the control of
  // search with generative AI). Two hosted sites with the standard data model differ and the switch is not in an export;
  // unset, the data model decides (lib/platform-manifest.mjs searchPageContent).
  searchPage: ['keyword', 'summary'],
  // entities.knowledgearticle with KnowledgeManagement/ContentAccessLevel/Enabled: "filtered" (Mirage's default: only an
  // article that shares a content access level with the visitor) or "unfiltered" (hosted session F3 AUTH-07c: an enhanced
  // site returns every article through entities; lib/liquid.mjs).
  knowledgeEntitiesContentAccess: ['filtered', 'unfiltered'],
  // The stamp of a new row's rollup columns (lib/dataverse-rollup.mjs): "calculated" (Mirage's default and a column created
  // with its definition through the Web API: state 1, _date the row's createdon) or "not-calculated" (summary-F6 DATA-04c2:
  // a column saved by the classic rollup designer: state 0, 0 or null, _date its last mass calculation or null).
  rollupCreateState: ['calculated', 'not-calculated'],
  liquidObjectCompatibility: ['dotliquid', 'observed'],
  liquidHtmlSafeInput: ['excluded', 'observed'],
  liquidRuntimeCompatibility: ['dotliquid', 'observed'],
  liquidEscapeOnce: ['dotliquid', 'passthrough'],
  liquidStripHtmlScriptText: ['remove', 'preserve'],
  liquidEditableMetadata: ['minimal', 'observed'],
  liquidMissingData: ['diagnostic', 'empty'],
  requestValidation: ['diagnostic', 'aspnet-query'],
  // The admin center's "Disable custom errors" site action (not exported): the error page's RTGE01 server log entry
  // gains the exception message (hosted session F3).
  customErrors: ['enabled', 'disabled'],
};
