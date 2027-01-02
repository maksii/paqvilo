/** The help of the public Mirage tools: one description per option of their parser tables (TOOL_SCHEMAS). */
import { TOOL_SCHEMAS } from './tool-options.mjs';

const passed = '0 passed; 1 failed, or an invocation error.';
const catalogueHelp = {
  config: 'Toolkit catalogue (default: ./paqvilo.config.yml).',
  site: "Catalogue site (default: the catalogue's defaultSite).",
  env: "Catalogue environment (default: the site's defaultEnv).",
  repo: 'Portal checkout for relative catalogue sources (instead of PAQVILO_REPO).',
  'source-profile': 'Named local source profile of the site, or default to bypass profiles.',
};
const inventoryStateHelp = {
  'deployment-profile':
    "Read the export with this deployment profile, of the site or of the export (default: the site's default).",
  corrections: 'Which corrections of the site to apply: all, faithful or none (default: as a start of the site).',
  bare: 'Read the export as it is, without a deployment profile and without corrections.',
};
const runtimeHelp = {
  ...catalogueHelp,
  origin: 'Loopback address of the runtime, such as http://127.0.0.1:8787 (instead of a site or --project).',
  project: 'Project file whose running runtime is used (instead of a site).',
};
const referenceHelp = {
  local: 'Address of the running local runtime, such as http://127.0.0.1:8787.',
  origin: 'Origin of the reference portal.',
  cdp: 'Loopback debugging endpoint of the signed-in browser that reads the reference.',
};

/**
 * Per tool: what it does, the arguments after its name (every option there outside [ ] is required, see
 * assertToolOptions), a description per option and its exit status.
 */
export const TOOL_HELP = {
  'bootstrap-report': {
    purpose:
      'Report what a runtime would derive from the portal export and its Solutions and the size of its local data; for a standalone project also the plug-in steps it can run. Reads local files only.',
    syntax: '(--site ID | --source DIR | --project FILE) [options]',
    options: {
      ...catalogueHelp,
      source: 'Exported portal source directory (instead of --site).',
      'solution-root':
        "Unpacked Solution folder or Solution ZIP (default: the site's own, else discovered beside the source).",
      'solution-order':
        'Dependency order, then the listed order (derived, default), or only the listed order (explicit).',
      project: 'Mirage project file (instead of --site or --source).',
      profile: 'Startup profile of a Power Pages catalogue site whose settings and operation modes apply.',
      state: "State file whose table sizes are reported (default: the site's or project's own state; never written).",
      portal: 'Portal of --project (default: its defaultPortal).',
      'deployment-profile': 'Pages deployment profile of the export to apply.',
      'data-model': 'Data model of a YAML source (default: enhanced for a .powerpages-site export).',
      'authorization-model': 'Authorization model of a source that does not record it (default: standard).',
      'bootstrap-version': 'Bootstrap version of a source without Site/BootstrapV5Enabled (default: 3).',
      lcid: 'Language of the column labels (default: 1033).',
      json: 'Print the full report as JSON.',
      summary: 'Print only the counts and the errors; with --json as JSON.',
      output: 'Also write the full JSON report to this file, with --summary too.',
      'no-cache': 'Do not read or write the parse cache under .paqvilo.',
      'all-fields': 'List the columns of every table, not only of those the portal uses.',
      timings: 'Also report generatedAt, the duration of each step and the use of the parse cache (summary.timings).',
    },
    exit: '0 reported; 1 failure.',
  },
  'render-sweep': {
    purpose:
      'Render every exported page in an isolated local runtime and report what each answers, with Liquid errors and failed requests.',
    syntax: '(--site ID | --source DIR | --project FILE) [options]',
    options: {
      ...catalogueHelp,
      source: 'Exported portal source directory (instead of --site).',
      'solution-root': 'Unpacked Solution folder or Solution ZIP (default: discovered next to the source).',
      project: 'Mirage project file (instead of --site or --source).',
      portal: 'Portal of --project (default: its defaultPortal).',
      persona:
        'Visitor: anonymous (default), authenticated, all-roles, configured, both (the first two) or all (the first three).',
      preset: 'Data preset applied to the temporary copy of the state.',
      corrections:
        'Local corrections to apply: every one (all, default), all but those that repair a defect of the hosted site (faithful), or none.',
      state: "State file to copy (default: the site's or project's own state).",
      out: 'Also write render-sweep.json, render-sweep.txt and summary.json to this directory.',
      path: 'Request only the pages whose URL starts with this prefix.',
      limit: 'Request at most this many pages.',
      cases: 'Also request the routes this JSON or YAML list declares ({ route, query, role, expect }).',
      expectations:
        'Baseline of known failures and answer classes (JSON or YAML); an unlisted failure, a changed answer and a stale entry exit 1.',
      'published-only': 'Leave out the pages that visitors cannot read because of their publishing state.',
      json: 'Print the report as JSON.',
      ci: 'Print one JSON line per persona, for the --cases run and for the --expectations comparison.',
      strict: 'Exit 1 when a page fails and 2 when no page was selected.',
    },
    exit: '0 completed; 1 findings with --strict, an unmet --cases expectation or an --expectations difference; 2 invocation or runtime error, or no page selected with --strict.',
  },
  'liquid-inventory': {
    purpose: 'Count the Liquid tags, filters and objects an export uses and list those the local renderer lacks.',
    syntax: '(--portal DIR | --site ID) [options]',
    options: {
      ...catalogueHelp,
      portal: 'Exported portal source directory (instead of --site).',
      ...inventoryStateHelp,
      out: 'Also write the full JSON report to this file, with --summary too.',
      json: 'Print the report as JSON.',
      summary: 'Print only the counts and the errors; with --json as JSON.',
      'include-inactive': 'Also scan inactive records.',
      sources: 'Add a list of the sources with the tag and output counts of each.',
      strict: 'Exit 1 when an unsupported construct is found.',
    },
    exit: '0 completed; 1 findings with --strict; 2 invocation or runtime error.',
  },
  'webapi-inventory': {
    purpose: 'List the portal Web API requests and FetchXML features of an export that the local API does not support.',
    syntax: '(--portal DIR | --site ID) [options]',
    options: {
      ...catalogueHelp,
      portal: 'Exported portal source directory (instead of --site).',
      ...inventoryStateHelp,
      'solution-root': 'Unpacked Solution folder or Solution ZIP that describes the tables.',
      'client-wrapper':
        "Name of the site's own Web API client object, such as App.WebApi, whose calls count as requests.",
      json: 'Print the report as JSON.',
    },
    exit: '0 completed; 1 failure.',
  },
  'portal-matrix': {
    purpose: 'Validate every portal of a project or catalogue offline and print one report across all stages.',
    syntax: '(--project FILE | --config FILE | --sites a,b | --samples DIR) [options]',
    options: {
      config: 'Toolkit catalogue; alone it selects every site.',
      project: 'Mirage project file whose portals are validated.',
      samples: 'Folder that holds clones of the public sample sites.',
      portal: 'Portal of --project or sample of --samples (default: all).',
      sites: 'Catalogue sites to validate.',
      env: 'Environment of one of the selected catalogue sites.',
      repo: catalogueHelp.repo,
      out: 'Directory of the reports (default: .paqvilo/portal-matrix/<time>).',
      only: 'Run only these stages: import, bootstrap, liquid, webapi, sweep, scaffold, runtime, serve.',
      skip: 'Leave out these stages.',
      personas: 'Visitors of the empty-state sweep: anonymous (default), authenticated, all-roles.',
      'scaffold-personas': 'Visitors of the sweep over scaffolded rows: anonymous, all-roles (default: both).',
      'scaffold-profile': 'Row profile of the scaffold stage: smoke (default) or dev.',
      limit: 'Request at most this many pages per sweep.',
      path: 'Sweep only the pages whose URL starts with this prefix.',
      preset: "Data preset for one portal's empty-state sweep and runtime.",
      'use-state': "Sweep a copy of the developer's state instead of an empty one.",
      json: 'Print the JSON report instead of the Markdown summary.',
      strict:
        'Exit 1 on errors, failed requests or checks and unexplained import differences, and 2 when a page sweep ' +
        'selected no page. Liquid errors are listed only; render-sweep --strict fails on them.',
    },
    exit: '0 completed; 1 findings with --strict; 2 no page selected with --strict, or an invocation or runtime error.',
  },
  'parity-suite': {
    purpose: 'Compare routes, visitors and scenarios of a local runtime with the reference portal.',
    syntax: '((--local LOOPBACK_ORIGIN | --source DIR | --site ID) --out DIR | --reclassify FILE | --list) [options]',
    options: {
      ...catalogueHelp,
      local: `${referenceHelp.local} Without it the tool starts its own runtime from --source or --site.`,
      'local-owned': 'Declare that the --local runtime was started for this run, so its state may be changed.',
      source: 'Exported portal source directory.',
      state: 'State file the owned runtime starts from (copied).',
      preset: 'Data preset of the owned runtime (default: the preset of the scenarios).',
      'pack-module': 'Trusted data pack module that adds scenarios.',
      origin: "Origin of the reference portal (default: the catalogue environment's URL).",
      cdp: `${referenceHelp.cdp} Signed-in scenarios need it.`,
      'anonymous-browser': "Browser of the anonymous reads: the tool's own (default) or the --cdp browser.",
      scenarios: 'Scenario files, separated by commas; they replace the core scenarios unless --core is given.',
      core: 'Also run the core scenarios with --scenarios.',
      'no-core': 'Leave out the core scenarios.',
      pack: 'Data pack whose scenarios run.',
      packs: 'Data packs whose scenarios run (default: auto, those that match the portal; none with --scenarios).',
      out: 'Directory of the reports.',
      only: 'Run only these scenario IDs, separated by commas.',
      tags: 'Run only the scenarios with one of these tags, separated by commas.',
      'exclude-tags': 'Leave out the scenarios with one of these tags.',
      label: 'Name of the run in the report (default: the name of the --out folder).',
      'delay-ms': 'Pause between requests in milliseconds (default: 400).',
      'work-dir': 'Directory of the owned runtime (default: runtime under --out).',
      'persona-contact': 'Contact of the local state that signs in for the signed-in scenarios.',
      'no-persona': "Do not mirror the reference visitor's web roles in the local runtime.",
      browser: "Browser channel of the tool's own browser: msedge, chrome or chromium.",
      ids: 'JSON file that maps the names used by scenarios to record IDs.',
      'deployment-profile': 'Pages deployment profile of the export to apply.',
      reclassify: 'Apply the current rules to an existing report and update it; nothing is requested.',
      list: 'Print the ID, tags and title of each selected scenario and stop.',
    },
    exit: '0 completed; 1 invocation or runtime error; 2 a scenario ended in an error, or the selection is empty.',
  },
  'baseline-suite': {
    purpose: 'Capture the scenarios of a matrix on one side, then compare the captures of both sides.',
    syntax: 'capture|compare --matrix FILE --out DIR [options]',
    options: {
      matrix: 'Scenario matrix (JSON).',
      out: 'Directory of the captures and comparisons.',
      side: 'capture: the side to capture (required).',
      label: 'capture: name the capture is saved under (default: the side).',
      'allow-writes': 'capture: permit live writes inside the writeScope of the matrix; only for an authorised run.',
      'all-scenarios': 'capture: run every scenario on the live side, which otherwise needs --only.',
      ids: 'capture: JSON file that maps record aliases to IDs.',
      only: 'Scenario IDs separated by commas, or @FILE with one ID per line.',
      config: 'capture of the mirage side: toolkit catalogue.',
      site: 'capture of the mirage side: catalogue site.',
      env: catalogueHelp.env,
      source: 'capture of the mirage side: exported portal source directory (instead of --site).',
      state: 'capture of the mirage side: state file the runtime starts from.',
      headed: 'capture of the mirage side: show the browser window.',
      'work-dir': 'capture of the mirage side: directory of the runtime (default: .runtime under --out).',
      live: 'compare: the label a live capture was saved under (default: live).',
      mirage: 'compare: the label a mirage capture was saved under (default: mirage).',
      allowlist: 'compare: file with the accepted differences.',
      'second-live': 'compare: the label a second live capture was saved under; what differs between both is volatile.',
      'evidence-changes': 'compare: file with the recorded changes of the evidence.',
    },
    exit: 'capture 0 passed, 1 failed checks or blocked writes, 2 scenario errors; compare 0 equal, 1 differences; invocation error 1.',
  },
  'liquid-conformance': {
    purpose: 'Run the golden-liquid suite through the local renderer and classify each difference.',
    syntax: '--suite FILE [options]',
    options: {
      suite: 'golden_liquid.json of the golden-liquid suite.',
      rules: 'Classification rules (default: the rules of the toolkit).',
      out: 'Write the report to this file and leave the standard output empty.',
      timeout: 'Render limit per case in milliseconds (default: 5000).',
      json: 'JSON report (instead of text).',
      markdown: 'Markdown report (instead of text); not together with --json.',
    },
    exit: '0 reported, also with differences; 2 invocation or runtime error.',
  },
  acceptance: {
    purpose: 'Run the browser flows of a plan on the local runtime and, when given, compare them with the reference.',
    syntax: '--local LOOPBACK_ORIGIN --plan FILE [options]',
    options: {
      ...referenceHelp,
      origin: 'Origin of the reference portal, together with --cdp.',
      plan: 'JSON file with the flows.',
      requires: 'With --strict: capability the runtime must have before the flows start.',
      strict: 'Check the --requires capabilities first and stop when one is missing.',
      output: 'Directory of the evidence.',
    },
    exit: passed,
  },
  'enrich-reference': {
    purpose: 'Read rows from the reference portal into a local state file while its runtime is stopped.',
    syntax: '--state FILE --origin HTTPS_ORIGIN --cdp LOOPBACK_URL --plan FILE',
    options: {
      ...referenceHelp,
      local: undefined,
      state: 'Existing state file the rows are written to.',
      plan: 'JSON array of 1 to 100 reads { entity, fetchXml, pageSize, maxPages, mode }.',
    },
    exit: '0 imported; 1 failure, nothing imported.',
  },
  'reference-parity': {
    purpose: 'Compare the answers of read requests between the local runtime and the reference portal.',
    syntax: '--local LOOPBACK_ORIGIN --origin HTTPS_ORIGIN --cdp LOOPBACK_URL --plan FILE --output DIR [options]',
    options: {
      ...referenceHelp,
      plan: 'JSON list of the read contracts.',
      output: 'Directory of reference-parity.json.',
      'local-contact': 'Contact that signs in to the local runtime.',
      'local-role': 'Web role of the local visitor.',
      'local-configured-persona': 'Use the configured default persona of the local runtime as the visitor.',
    },
    exit: passed,
  },
  'query-inventory': {
    purpose: 'Count the FetchXML blocks, tables and link depths in the web templates of an export.',
    syntax: '(--portal DIR | --site ID) [options]',
    options: {
      ...catalogueHelp,
      portal: 'Exported portal source directory (instead of --site).',
      ...inventoryStateHelp,
      json: 'Print the report as JSON.',
    },
    exit: '0 completed; 1 failure.',
  },
  'functions-host': {
    purpose: 'Run a built .NET isolated-worker Azure Functions project locally, on its own or as a companion service.',
    syntax: '--app DIR [options]',
    options: {
      app: 'Build output folder of the project, such as bin/Release/net10.0.',
      port: 'Loopback port of the HTTP triggers (default: the PORT variable, else 7071; 0 chooses one).',
      timer: 'Run a timer function at an interval such as 30s (100ms to 24h); the others run on request.',
      to: 'In-process Service Bus: deliver to a subscription only the messages whose To property is VALUE.',
      'max-delivery-count': 'In-process Service Bus: deliveries before a message is dead-lettered (default: 10).',
      cors: 'Origins whose pages may read the answers, comma-separated; takes the place of Host.CORS.',
      'cors-credentials': 'Allow cross-origin requests with cookies; takes the place of Host.CORSCredentials.',
      'cors-expose-headers':
        'Response headers that those pages may read, comma-separated. Local only: App Service CORS has no such setting.',
      auth: 'require: answer 401 to a call without a valid access token of the local authority.',
      'auth-audience': 'Accepted token audiences, comma-separated (default: every audience).',
      'auth-authority': 'Local authority with its tenant (default: the MIRAGE_AUTHORITY_URL variable).',
      'auth-issuer':
        'Other origins under which the authority issues tokens, such as its https address, comma-separated.',
      services: 'Assembly with a public static ConfigureLocalServices(IServiceCollection) method.',
      'service-client':
        'Local Dataverse API, such as http://127.0.0.1:9001, that ServiceClient connection strings of the project reach.',
      'service-bus':
        "runtime: the queues and topics of Mirage's Azure endpoints (default for a companion service that has them).",
      broker: 'Module that exports createDispatcher, used in place of the in-process Service Bus.',
    },
    exit: '0 stopped; 1 failure.',
  },
  verify: {
    purpose: 'Compare one page of the local runtime with the reference by DOM and screenshot.',
    syntax: '--local LOOPBACK_ORIGIN --origin HTTPS_ORIGIN --cdp LOOPBACK_URL --output DIR [options]',
    options: {
      ...referenceHelp,
      path: 'Page to compare (default: /).',
      output: 'Directory of report.json, the screenshots and the DOM files.',
    },
    exit: passed,
  },
  'verify-storage': {
    purpose:
      'Check storage, restart and conflicts with a disposable 600,000-row state; needs about 2 GiB of memory and 1 GiB of disk space.',
    syntax: '[options]',
    options: { json: 'Print the report as JSON.' },
    exit: passed,
  },
  'capture-shell': {
    purpose: 'Capture the live page shell and editor resources into the local cache of a catalogue site.',
    syntax: '[options]',
    options: {
      config: catalogueHelp.config,
      site: catalogueHelp.site,
      env: catalogueHelp.env,
      all: 'Capture every site that has a Mirage port; not together with --env.',
      path: 'Page whose shell is captured (default: /).',
      cdp: 'Loopback debugging endpoint of a browser to use (default: an anonymous headless browser).',
      timeout: 'Stop waiting after this many milliseconds (default: 0, no limit).',
      json: 'Print the report as JSON, without progress lines.',
      strict: 'Also exit 1 when a capture is incomplete.',
      'no-rich-text': 'Skip the rich-text editor.',
      'only-rich-text': 'Capture the files of the rich-text editor only; the page shell stays as it is.',
    },
    exit: '0 every selected site captured; 1 failure or blocking finding.',
  },
  'compare-profiles': {
    purpose:
      'Compare what the deployment profiles of a site give for every key that one of them or the export sets. Reads local files only.',
    syntax: '[options]',
    options: {
      ...catalogueHelp,
      project: 'Mirage project file (instead of a site).',
      portal: 'Portal of --project (default: its defaultPortal).',
      profiles: 'Only these deployment profiles, separated by commas (default: all configured ones).',
      exported: 'Also compare the profile files of the export that no configured profile names.',
      suggest:
        'Print a corrections file that gives the first profile the values of the second, such as dev=test. A person has to fill in the reason and defect of each entry.',
      json: 'Print the report as JSON.',
    },
    exit: '0 compared; 1 a profile names a record that the export lacks or cannot be loaded, or an invocation error.',
  },
  'app-inventory': {
    purpose:
      'List the model-driven apps of the configured Solutions: site map, dashboards, tables, forms, views and commands, and the parts that the local runtime does not support. Reads local files only.',
    syntax: '[options]',
    options: {
      ...catalogueHelp,
      project: 'Mirage project file (instead of a site).',
      portal: 'Portal of --project (default: its defaultPortal).',
      app: 'Only this app: its unique name, display name or ID.',
      strict: 'Exit 1 when a listed app has a part that is not supported locally.',
      json: 'Print the report as JSON.',
    },
    exit: '0 listed; 1 a source cannot be read, with --strict an unsupported part, or an invocation error.',
  },
  reset: {
    purpose:
      'Clear the local data of one site. A current state keeps its captures, evidence and caches. A state from an earlier release is cleared in full, including its captured shell, scenarios, registrations and users. The next start or the running runtime applies the startup preset again. Never touches the sources. Files that Mirage did not make stay and are listed.',
    syntax: '[--dry-run] [options]',
    options: {
      ...catalogueHelp,
      project: 'Mirage project file (instead of a site).',
      portal: 'Portal of --project (default: its defaultPortal).',
      state: "State file to reset (default: the site's or project's own state). Alone, it needs no catalogue.",
      'dry-run': 'List what would be cleared and kept, and change nothing.',
      json: 'Print the report as JSON.',
    },
    exit: '0 reset, or nothing to reset; 1 a runtime holds the state and cannot be reset, something other than the note of a reset lies at <state file>.reset.json, or a failure.',
  },
  'capture-configuration': {
    purpose:
      'Read the configuration of a hosted site from its Dataverse organisation, for compare-hosted. Sends GET requests only.',
    syntax: '--organisation HTTPS_ORIGIN --cdp LOOPBACK_URL [options]',
    options: {
      ...catalogueHelp,
      organisation:
        'Origin of the Dataverse organisation of the environment, such as https://contoso-dev.crm4.dynamics.com.',
      cdp: 'Loopback debugging endpoint of a browser that is signed in to that organisation.',
      website: 'ID of the website in the organisation (default: the one in the export).',
      json: 'Print the report as JSON.',
    },
    exit: '0 captured; 1 a caution environment, a missing sign-in, an unreadable website, or an invocation error.',
  },
  'compare-hosted': {
    purpose:
      'Compare the deployment profiles of a site with the captures of its hosted environments, and draft corrections. Reads local files only.',
    syntax: '[options]',
    options: {
      ...catalogueHelp,
      env: 'Only this environment, with its profile or those of --profiles (default: every one that has a profile).',
      profiles: 'Only these deployment profiles, separated by commas (default: all configured ones).',
      'max-age': 'Days after which a capture is stale, which is an error and gives no draft (default: 7).',
      'fail-on':
        'Exit 1 only for findings of this severity or a higher one: none, error, warning or hint. Each difference is a warning.',
      'fail-on-rule':
        'Also exit 1 for any finding with one of these codes, whatever --fail-on is, such as HOSTED_CORRECTION_CONTRADICTED; repeatable.',
      draft:
        'Write the differences as a corrections file to review (.yml). Nothing applies it; entries of an earlier draft stay as they are.',
      report: 'Write what the owner of the profiles would change, as Markdown (.md) or JSON (.json).',
      json: 'Print the report as JSON.',
    },
    exit: '0 compared, also with differences; 1 nothing compared, a stale capture, a finding that --fail-on or --fail-on-rule names, or an error.',
  },
  'capture-data': {
    purpose:
      'Read the rows that the setting hostedData declares from the Dataverse organisation of a hosted site, for compare-data. Sends GET requests only.',
    syntax: '--organisation HTTPS_ORIGIN --cdp LOOPBACK_URL [options]',
    options: {
      ...catalogueHelp,
      organisation:
        'Origin of the Dataverse organisation of the environment, such as https://contoso-dev.crm4.dynamics.com.',
      cdp: 'Loopback debugging endpoint of a browser that is signed in to that organisation.',
      website: 'ID of the website in the organisation (default: the one in the export).',
      json: 'Print the report as JSON.',
    },
    exit: '0 captured, also when a table cannot be read; 1 a caution environment, a missing sign-in, a refused column, a table above its limit (the others are captured), or an invocation error.',
  },
  'compare-data': {
    purpose:
      'Compare the datasets of the setting hostedData with the captured rows of the hosted environment, and write them again. Reads local files only.',
    syntax: '[options]',
    options: {
      ...catalogueHelp,
      'max-age': 'Days after which a capture is stale, which is an error and gives no draft (default: 7).',
      'fail-on':
        'Exit 1 only for findings of this severity or a higher one: none, error, warning or hint. Each difference is a warning.',
      'fail-on-rule':
        'Also exit 1 for any finding with one of these codes, whatever --fail-on is, such as HOSTED_CORRECTION_CONTRADICTED; repeatable.',
      draft: 'Write the file of each declared dataset from the capture. A file that was changed by hand is refused.',
      'draft-corrections':
        'Write the differences of the declared portal records as a corrections file to review (.yml). Nothing applies it.',
      report: 'Write the differences for the owner of the data, as Markdown (.md) or JSON (.json).',
      json: 'Print the report as JSON.',
    },
    exit: '0 compared, also with differences; 1 nothing compared, a stale capture, a finding that --fail-on or --fail-on-rule names, or an error.',
  },
  corrections: {
    purpose:
      "List a site's local corrections with their status, check which are no longer needed, or report what they repair.",
    syntax: '[--check|--report FILE] [options]',
    options: {
      ...catalogueHelp,
      source: 'Portal export folder (instead of the source of the site).',
      'solution-root': 'Unpacked Solution folder; repeatable (instead of the configured ones).',
      project: 'Mirage project file (instead of a site).',
      portal: 'Portal of --project (default: its defaultPortal).',
      state: 'Local state file that holds the pinned profile (default: the one of the site).',
      'deployment-profile': 'Profile to list the status for (default: the pinned one, else the configured default).',
      check:
        'Read every deployment profile and fail when a correction is no longer needed by any profile it is for, or expects the value of its own profile.',
      report:
        'Write what the corrections repair for the owners of the portal, as Markdown (.md) or JSON (.json), without local-only ones.',
      json: 'Print the result as JSON.',
    },
    exit: '0 listed, written or every correction still needed; 1 a stale correction with --check, or an error.',
  },
  'capture-web-files': {
    purpose:
      'Read the web files that the export lists without content, or with 0 bytes, from the reference site and store them beside the local state.',
    syntax: '[options]',
    options: {
      ...catalogueHelp,
      project:
        'Mirage project file (instead of a site); --config then names the catalogue that marks real-data addresses.',
      portal: 'Portal of --project (default: its defaultPortal).',
      path: 'Only the web file with this path; must be one that --list shows.',
      cdp: 'Loopback debugging endpoint of a browser that is signed in to the site (default: anonymous reads).',
      list: 'Only list the web files without content (missing, or empty with 0 bytes), what is captured and what a correction supplies; no request is sent.',
      refresh:
        'Also read the captured files again and replace those that changed, and say whether the hosted file differs from the one that a correction supplies.',
      json: 'Print the report as JSON.',
    },
    exit: '0 every selected file is captured; 1 a file could not be captured, or an invocation error.',
  },
  trace: {
    purpose: 'Read, configure, export and watch the request traces of a running local runtime.',
    syntax: 'list|show (TRACE_ID|PREFIX|--latest [filters])|spans|stats|settings|clear|flush|export|watch [options]',
    options: {
      origin: 'Address of the runtime, such as http://127.0.0.1:8787 (instead of --config or --project).',
      config: catalogueHelp.config,
      site: catalogueHelp.site,
      project: 'Project file whose running runtime is read.',
      from: 'Filter: spans that start at or after this time.',
      to: 'Filter: spans that start at or before this time.',
      kind: 'Filter: span kind, such as http, webapi, dataverse, plugin-step, flow-run or render.',
      module: 'Filter: module that recorded the span.',
      operation: 'Filter: operation name.',
      entity: 'Filter: table logical name.',
      'record-id': 'Filter: record ID, or the start of one.',
      status: 'Filter: span status.',
      host: 'Filter: host that received the request.',
      'actor-kind': 'Filter: kind of the acting identity.',
      'actor-id': 'Filter: ID of the acting identity.',
      'session-key': 'Filter: local session.',
      'visitor-id': 'Filter: visitor.',
      portal: 'Filter: portal ID.',
      'audit-id': 'Filter: audit entry of the operation.',
      result: 'Filter: result of the whole trace.',
      search: 'Filter: text in the names and attributes.',
      'trace-id': 'Filter: one trace.',
      'parent-span-id': 'Filter: children of one span.',
      depth: 'Filter: nesting depth (0 is the root).',
      'min-duration-ms': 'Filter: at least this many milliseconds.',
      'has-errors': 'Filter: with or without failed spans.',
      page: 'list, spans, stats, export: page number (default: 1).',
      'page-size': 'list, spans, stats, export: 1 to 200 entries per page (default: 25).',
      order: 'list, spans, stats, export: sort direction (default: desc).',
      sort: 'list, spans, stats, export: sort key (default: start).',
      'bucket-ms': 'list, spans, stats, export: width of a time bucket in milliseconds.',
      level: 'settings: what is recorded; full keeps inputs and outputs.',
      persist: 'settings: also write the traces to disk.',
      traces: 'settings: traces kept, 10 to 10000.',
      'spans-per-trace': 'settings: spans kept per trace, 50 to 20000.',
      'payload-bytes': 'settings: bytes kept per input or output, 256 to 1048576.',
      format: 'export: output format (default: json).',
      limit: 'export: at most this many traces, 1 to 2000.',
      count: 'watch: stop after this many lines.',
      'trace-end': 'watch: one line per finished trace instead of per span.',
      latest: 'show: the newest trace the filters match.',
      utc: 'list, spans: print UTC times instead of local ones.',
      json: 'Print { schemaVersion, ok, command, result } (watch: one per line).',
    },
    exit: '0 success; 1 failure; 2 a refused filter or setting.',
  },
  plugins: {
    purpose:
      'Build the C# plug-in projects of pluginAssemblySources into pluginAssemblyBuilds with the local .NET SDK, or check which are out of date.',
    syntax: 'build|check [options]',
    options: {
      ...catalogueHelp,
      project: 'Mirage project file (instead of a site).',
      assembly: 'Only this registered assembly, by name.',
      configuration: 'Build configuration (default: Release). Use the same one for check.',
      force: 'build: also build the projects that are up to date.',
      json: 'Print the report as JSON.',
    },
    exit: '0 every selected project is up to date; 1 a build failed, check found one out of date, or an invocation error.',
  },
  'dotnet-builds': {
    purpose:
      'Build the .NET projects of dotnetBuilds, which companion services run, with the local .NET SDK, or check which are missing or out of date.',
    syntax: 'build|check [options]',
    options: {
      config: catalogueHelp.config,
      site: catalogueHelp.site,
      repo: catalogueHelp.repo,
      project: 'Mirage project file (instead of a site).',
      name: 'Only this build, by its name in dotnetBuilds.',
      force: 'build: also build what is up to date.',
      json: 'Print the report as JSON.',
    },
    exit: '0 every selected build is up to date; 1 a build failed, check found one missing or out of date, or an invocation error.',
  },
  'local-resources': {
    purpose:
      'List the external URLs that confinement blocked in a running local runtime as localResources entries, or download into the project one of them or the files that localResources maps and the checkout lacks.',
    syntax: 'list|fetch (URL...|--missing) [options]',
    options: {
      ...runtimeHelp,
      out: 'Folder of the downloaded files (default: local-resources beside the configuration file).',
      refresh: 'fetch: download a file again that is there already.',
      missing:
        'fetch: download every file that localResources of the configuration maps and that is not there; needs no running runtime.',
      json: 'Print the report as JSON.',
    },
    exit: '0 success; 1 a file could not be downloaded, or an invocation error.',
  },
  operations: {
    purpose: 'List the backend operations of a running local runtime with their effective modes, or change modes.',
    syntax: 'list|set [KEY --mode MODE] [--uploaded-assemblies clr|placeholder|default] [options]',
    options: {
      ...runtimeHelp,
      kind: 'list: only operations of this kind; set: refuse an operation of another kind.',
      mode: 'set KEY: placeholder, mock, exported, handler, disabled or clr; default removes the choice.',
      'uploaded-assemblies':
        'set: mode of every plug-in step that runs an uploaded assembly; default removes the choices.',
      json: 'Print { schemaVersion, ok, command, origin } with operations (list) or applied and skipped (set).',
    },
    exit: '0 success; 1 failure.',
  },
  scene: {
    purpose: 'List the scenes of a running local Mirage, start one, check progress or stop a run.',
    syntax: 'list|start ID|status [ID]|stop ID [--run-id RUN_ID] [options]',
    options: {
      ...runtimeHelp,
      'run-id': 'Stop only this run. Without it, stop looks up the current run first.',
      json: 'Print { schemaVersion, ok, command, origin } with scene for one ID or scenes for all.',
    },
    exit: '0 success; 1 failure.',
  },
  time: {
    purpose: 'Show or change the server time of a running local runtime, and move the dates of its records.',
    syntax:
      '[show|set WHEN|shift +DURATION|freeze|resume|advance DURATION|records shift|newest|at|spread|undo|apply SITUATION|reset] [options]',
    options: {
      ...runtimeHelp,
      freeze: 'set: the time stands still there.',
      'max-runs': 'advance: runs of one recurrence before the rest of its missed runs is skipped (default: 100).',
      part: 'reset: only the server time or only the moves of records.',
      table: 'records: table whose records move. Without one, shift moves every table.',
      id: 'records: only this record.',
      filter: 'records: only the records that this OData filter or FetchXML finds.',
      column:
        'records shift: only this date column. newest, at, spread: the column that gets the time (spread: createdon).',
      only: 'records newest, at, spread: move no other column than those of --column.',
      exclude: 'records: leave out this column, as column or table.column.',
      'no-history': 'records: leave the audit rows, notes, activities and process stages of the records.',
      label: 'records: a name for the move in the list.',
      ago: 'records newest, at: the time so long before the server time, such as 10m.',
      at: 'records newest, at: the time, such as tomorrow or +1d.',
      keep: 'records at: the other dates of a record keep their distance to the column.',
      last: 'records spread: the window that ends now, such as 24h.',
      from: 'records spread: start of the window.',
      to: 'records spread: end of the window.',
      mode: 'records spread: even distances (default), or scale the present ones.',
      seed: 'records spread: a random order that the same text repeats.',
      all: 'records undo: every move, instead of the last one.',
      'dry-run': 'Show what would change, and change nothing.',
      json: 'Print { schemaVersion, ok, command, origin, status, change }.',
    },
    exit: '0 success; 1 failure.',
  },
};

function optionLine(name, key, { type, label, multiple, default: fallback }) {
  const text = TOOL_HELP[name].options[key];
  if (!text) throw new Error(`Missing help for mirage ${name} --${key}`);
  const notes = [
    ...(typeof fallback === 'string' ? [`default: ${fallback}`] : []),
    ...(multiple ? ['repeatable'] : []),
  ];
  const flag = type === 'string' ? `--${key} ${label}` : `--${key}`;
  const ending = notes.length ? ` (${notes.join('; ')}).` : '.';
  return `  ${flag}  ${text.replace(/\.$/, () => ending)}`;
}

/** The option line of a command that prints no JSON result: beside --help, --json is accepted everywhere. */
export const HELP_JSON_LINE = '  --json  print this help as JSON (with --help)';

/** One tool's help: usage, purpose, every option its parser accepts and its exit status. */
export function toolHelp(name) {
  const { purpose, syntax, exit } = TOOL_HELP[name];
  return [
    `Usage: paqvilo mirage ${name} ${syntax}`,
    '',
    purpose,
    '',
    'Options:',
    ...Object.entries(TOOL_SCHEMAS[name])
      .filter(([key]) => key !== 'help')
      .map(([key, option]) => optionLine(name, key, option)),
    ...(TOOL_SCHEMAS[name].json ? [] : [HELP_JSON_LINE]),
    '  -h, --help  Show this help.',
    '',
    `Exit status: ${exit}`,
    '',
  ].join('\n');
}
