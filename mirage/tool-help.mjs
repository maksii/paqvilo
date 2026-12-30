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
    purpose: 'Render every exported page in an isolated local runtime and report Liquid errors and failed requests.',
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
      state: "State file to copy (default: the site's or project's own state).",
      out: 'Also write render-sweep.json, render-sweep.txt and summary.json to this directory.',
      path: 'Request only the pages whose URL starts with this prefix.',
      limit: 'Request at most this many pages.',
      cases: 'Also request the routes this JSON or YAML list declares ({ route, query, role, expect }).',
      expectations: 'Baseline of known failures (JSON or YAML); an unlisted failure and a stale entry exit 1.',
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
    syntax: '--portal DIR [options]',
    options: { portal: 'Exported portal source directory.', json: 'Print the report as JSON.' },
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
      services: 'Assembly with a public static ConfigureLocalServices(IServiceCollection) method.',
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
    },
    exit: '0 every selected site captured; 1 failure or blocking finding.',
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
