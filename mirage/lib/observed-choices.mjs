/** Observed values that are a choice between documented behaviours. */
export const OBSERVED_CHOICES = {
  formSubmissionErrorMarkup: ['inline', 'paragraph'],
  // Which refusals carry innererror while the site sets Webapi/error/innererror to true: each one (default, as recorded), or
  // failures of Dataverse only.
  webApiInnerError: ['all-errors', 'dataverse-errors'],
  webApiUpdatePermissionQuery: ['native-classic'],
  // Accepted without effect (lib/observed-settings.mjs WITHOUT_EFFECT), as each choice below that says so.
  webApiMutationPermissionText: ['table'],
  // Defaults first: the text of every hosted capture (the demo site, hosted session F1) and the cdscode F1 sent.
  webApiCdsErrorMessage: ['Common Data Service error occurred.', 'CDS error occurred.'],
  webApiCdsErrorCode: ['cdscode', 'innererror'],
  webApiAntiForgery: ['cookie-mismatch-403', 'decryption-401'],
  webApiReferenceErrors: ['dataverse', 'unexpected'],
  webApiInvalidDate: ['invalid-format', 'crm-minimum'],
  // Accepted without effect.
  webApiDateParsing: ['iso', 'month-first'],
  // Stable reader exception/message wrappers differ by site; generated CLR stacks are not reproduced.
  webApiErrorDetails: ['diagnostic', 'odata-wrapper'],
  webApiCollectionUnlink: ['navigation', 'lookup'],
  // The code component host's EntityDefinitions read: refused (every recording since 2026-12-17) or answered (2026-11-26).
  webApiEntityDefinitions: ['refused', 'answered'],
  // The portal's gateway: by default as three recorded sites answer ("ignored", "portal-empty-204", "jsonnet-indented");
  // "local" is the answer of a Dataverse Web API without that gateway.
  webApiWriteHeaders: ['local', 'ignored'],
  webApiWriteResponse: ['local', 'portal-classic', 'portal-empty-204'],
  webApiReadResponse: ['local', 'jsonnet-indented'],
  // The server logic response envelope: Mirage's documented one, or the hosted site's (server.mjs hostedServerLogicCall).
  serverLogicResponse: ['local', 'hosted'],
  azureFileResponse: ['local', 'hosted'],
  webApiFileDownload: ['local', 'portal-range'],
  // GET routes below an entity: "refused" (hosted session F1: /<column> and navigations to another table answer 403 All
  // Columns, a collection navigation to the same table names itself; lib/webapi-handler.mjs assertMemberRead) or
  // "served" (the former local model).
  webApiMemberReads: ['refused', 'served'],
  // Accepted without effect.
  webApiCountSegment: ['count', 'select-error'],
  webApiRequestBody: ['strict', 'portal-classic'],
  anonymousDataAccess: ['allowed', 'blocked'],
  // A permission below an inactive parent permission: by default its rights reach only what was recorded. "closed" keeps
  // the table closed, "unrestricted" also opens chains that are not recorded (lib/inactive-parent.mjs).
  tablePermissionOrphans: ['closed', 'unrestricted'],
  tablePermissionParentWithoutRelationship: ['unfiltered-collections'],
  tablePermissionQueryPipeline: ['row-filtered', 'native-classic'],
  portalFetchLookupDisplayProjection: ['omit-scalars'],
  portalFetchTextInequality: ['include-explicit-null'],
  webApiFetchXmlLinkTypes: ['dataverse', 'portal-classic'],
  liquidFetchXmlLinkTypes: ['dataverse', 'portal-classic'],
  fetchAllWithoutFilter: ['modeled', 'sql-error'],
  fetchLinkBudgetError: ['documented', 'reported-counts'],
  odataPermissionQueryPipeline: ['modeled', 'native-classic'],
  odataSameTableParentAnchor: ['shared-root'],
  // A native-classic scalar OData read under a Global grant: "unbound" (default: the read is unfiltered and the user's
  // other grants are not bound) or "nested-lookup-error" (the user's Parent paths of the table are still bound, so one
  // of more than two scalar lookups answers 501 0x8006088a; lib/odata-permission-query.mjs).
  odataGlobalGrantParentPaths: ['unbound', 'nested-lookup-error'],
  liquidFetchExecution: ['eager', 'lazy-query-drop'],
  liquidFetchTop: ['drop-valid'],
  // The portal object model's authoring conversion of Liquid and Web API FetchXML (lib/portal-fetchxml.mjs).
  portalFetchXmlAuthoring: ['local', 'portal-classic'],
  // eq-userid, ne-userid, eq-businessid and ne-businessid of portal FetchXML evaluate against the site's application user.
  portalFetchIdentityOperators: ['application-user'],
  liquidFetchRights: ['read-only', 'native-classic'],
  liquidFetchErrorMessage: ['diagnostic', 'target-invocation'],
  // The environment's SharePoint integration: on with the sharepointDocuments storage route, or "off" as hosted session F7
  // recorded it (lib/sharepoint-document-table.mjs).
  sharePointIntegration: ['storage', 'off'],
  // Some deployments return 302 for an explicitly configured 301 redirect record.
  // Other status values are outside this observation and keep their source behavior.
  redirect301: ['configured', 'temporary'],
  webTemplateResponseNewline: ['none', 'crlf'],
  webFileMimeCharset: ['utf8', 'source'],
  siteMarkerRedirect: ['resolve', 'null-reference'],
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
  // A Power Pages cloud flow trigger's declared schema: "enforced" (Mirage's default: input the schema refuses fails the run
  // with InvalidRequest and reports FLOW_TRIGGER_SCHEMA_ENFORCED) or "not-enforced" (hosted session F8: the flow runs with
  // what was sent; lib/flow-runtime.mjs validateTriggerInput).
  powerPagesFlowTriggerSchema: ['enforced', 'not-enforced'],
  // List OData feeds: "removed" (the platform default since June 2026, LIST_ODATA_FEED_REMOVED:
  // /_odata/<feed> answers the Page Not Found page) or "served" (a site observed still serving them).
  listODataFeeds: ['removed', 'served'],
  modalLoadOrdering: ['ready', 'immediate'],
  // Accepted without effect.
  modalFormShell: ['signed-in-zero-website', 'signed-in-exported-or-zero-website'],
  // Accepted without effect.
  modalFormWebsite: ['exported-or-zero', 'any-segment'],
  // Web API FetchXML join keys (link-entity from/to): "structural" (default: they need no Webapi/<table>/fields listing,
  // as on the native-classic lane; lib/webapi-policy.mjs webApiFetchPolicy) or "listed" (they are checked as columns).
  webApiFetchJoinFields: ['listed', 'structural'],
  // Accepted without effect.
  webApiFetchNameAttributes: ['checked', 'ignored'],
  // A portal Create (Web API or form) whose row leaves a Parent-scope grant's lookup empty: by default the grant admits it
  // in the recorded cases (lib/data.mjs unboundParentCreate), "global-chain" at any level below a Global root but under no
  // other active root, and "parent-required" never.
  parentScopeUnboundCreate: ['parent-required', 'global-chain'],
  // A portal Create whose row leaves a Contact-scope grant's contact lookup empty: by default the grant admits the recorded
  // cases only (RECORDED_UNBOUND_CREATES in lib/data.mjs), "admit" each portal create of a signed-in visitor and
  // "contact-required" none.
  contactScopeUnboundCreate: ['contact-required', 'admit'],
  // A portal Web API OData collection read of a table with a read grant whose Parent-scope chain passes a many-to-many
  // relationship: "unexpected-error" answers 400 0x80040216 (lib/webapi-handler.mjs assertChainQueryable); by default
  // the chain is evaluated.
  webApiManyToManyParentChain: ['unexpected-error'],
  webApiNavigationListing: ['local', 'by-name'],
  webApiPagingCursor: ['keyset'],
  // A Global read without $top or $filter paged by Prefer odata.maxpagesize (dec17-portal spare runs); by default the
  // preference is ignored there, as the code component host's Global read of pcf-parity summary-F answered every row.
  webApiGlobalPaging: ['maxpagesize'],
  webApiApply: ['local', 'rows-only'],
  // The Web API field listing matches the navigation of a $ref exactly too; a body property always (dataverse-parity.md).
  webApiFieldListCase: ['local', 'exact'],
  // Accepted without effect.
  webApiFetchAllAttributes: ['refused'],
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
  dataverseExpandLimit: ['root', 'joined'],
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
  // A site's Liquid math adapter may convert string inputs before decimal multiplication.
  // The pinned DotLiquid contract remains the default.
  liquidDecimalStringMultiply: ['dotliquid', 'convert'],
  liquidTimesDispatch: ['dotliquid', 'observed'],
  liquidFilterErrors: ['dotliquid', 'observed'],
  liquidServiceTags: ['dotliquid', 'observed'],
  // Records output only; an empty response does not establish the native integration's admin state.
  powerBiOutput: ['empty', 'placeholder'],
  // Generative AI for site users (Copilot hub governance at tenant, environment or site level; Power Platform admin,
  // not exported): "disabled" answers the Data Summarization API with 400 90041001 (lib/portal-data-summary.mjs).
  siteUserGenerativeAi: ['enabled', 'disabled'],
  // Web pages in a non-visible publishing state in portal search results: "excluded" (Mirage's default for a visitor
  // who cannot preview unpublished content) or "listed" (hosted session F3 PAGE-04f: a hosted site with Dataverse search
  // lists them to every visitor; lib/portal-search.mjs).
  searchUnpublishedPages: ['excluded', 'listed'],
  // entities.knowledgearticle with KnowledgeManagement/ContentAccessLevel/Enabled: "filtered" (Mirage's default: only an
  // article that shares a content access level with the visitor) or "unfiltered" (hosted session F3 AUTH-07c: an enhanced
  // site returns every article through entities; lib/liquid.mjs).
  knowledgeEntitiesContentAccess: ['filtered', 'unfiltered'],
  // The stamp of a new row's rollup columns (lib/dataverse-rollup.mjs): "calculated" (Mirage's default and a column created
  // with its definition through the Web API: state 1, _date the row's createdon) or "not-calculated" (summary-F6 DATA-04c2:
  // a column saved by the classic rollup designer: state 0, 0 or null, _date its last mass calculation or null).
  rollupCreateState: ['calculated', 'not-calculated'],
  liquidObjectCompatibility: ['dotliquid', 'observed'],
  liquidHtmlVoidSerialization: ['dotliquid', 'html'],
  liquidHtmlSafeInput: ['excluded', 'observed'],
  liquidPathAndQueryFragment: ['uri', 'query'],
  liquidRelativeQueryResolution: ['preserve', 'root'],
  liquidRuntimeCompatibility: ['dotliquid', 'observed'],
  liquidFilterRegistration: ['dotliquid', 'observed'],
  liquidEscapeOnce: ['dotliquid', 'passthrough'],
  liquidStripHtmlScriptText: ['remove', 'preserve'],
  liquidEditableMetadata: ['minimal', 'observed'],
  liquidMissingData: ['diagnostic', 'empty'],
  requestValidation: ['diagnostic', 'aspnet-query'],
  pageErrorPresentation: ['diagnostic', 'generic-error'],
  // The admin center's "Disable custom errors" site action (not exported): the error page's RTGE01 server log entry
  // gains the exception message (hosted session F3).
  customErrors: ['enabled', 'disabled'],
};
