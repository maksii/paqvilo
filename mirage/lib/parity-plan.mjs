import { assertKnownOptions } from './known-options.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { requiredArgument } from './required-argument.mjs';
import { validateLivePath } from './live-path.mjs';
import { sha256 } from './parity-evidence.mjs';

const SCENARIO_KINDS = Object.freeze([
  'page-dom',
  'page-text',
  'page-shell',
  'client-object',
  'api-json',
  'api-status',
  'liquid-probe',
  'anonymous',
  'error-page',
  'headers',
  'reference-contracts',
  'webfile-drift',
]);
const IDENTITIES = Object.freeze(['signed-in', 'anonymous']);
const DELTA_CLASSES = Object.freeze([
  'runtime-gap',
  'data-difference',
  'source-deployment',
  'hosted-infrastructure',
  'harness',
  'unclassified',
]);
/**
 * Paths whose load or intent can create, submit, sign out or export, on any portal. They are
 * never requested. A project's own routes of that kind belong in its plan's `deniedRoutes`
 * (a data pack ships them in its parity plan), which loading the plan adds to this list.
 */
export const DENIED_ROUTE_PATTERNS = Object.freeze([
  /(?:^|\/)(?:sign-?out|log-?off|logout)(?:[/?]|$)/i,
  /\/(?:signin|sign-in|login)(?:[/?]|$)/i,
  /\/Account\/Login\//i,
  /\/clearcache(?:\/|\?|$)/i,
  /\/_services\//i,
  /\/_portal\/modal-form-template-path\//i,
  /\/__?sim(?:\/|-|$)/i,
  /\/(?:delete|remove|deactivate|reopen|submit|approve|assign|upload)(?:[/?]|$)/i,
]);

/** `deniedRoutes` entries ({ pattern, reason }) as case-insensitive expressions. */
function compileDeniedRoutes(entries = []) {
  if (!Array.isArray(entries)) throw new Error('deniedRoutes must be an array.');
  return entries.map((entry) => {
    if (
      typeof entry?.pattern !== 'string' ||
      !entry.pattern ||
      typeof entry.reason !== 'string' ||
      entry.reason.trim().length < 10
    )
      throw new Error('Each denied route needs a pattern and a documented reason.');
    try {
      return new RegExp(entry.pattern, 'i');
    } catch {
      throw new Error(`Denied route pattern ${entry.pattern} is not a valid regular expression.`);
    }
  });
}
/**
 * Denied routes of the plans validated in this process and of the data packs matching the run's
 * portal (activatePackDeniedRoutes). A route that any of them denies stays denied: the list only
 * grows, so validating another plan never lifts a denial.
 */
const planDeniedRoutes = new Map();
const rememberDeniedRoutes = (entries, compiled) =>
  entries.forEach((entry, index) => planDeniedRoutes.set(entry.pattern, compiled[index]));
const activePlanDeniedRoutes = () => [...planDeniedRoutes.values()];

// ---- Read-only guards

/** Validate a portal-relative scenario path before any request is formed. */
export function assertReadOnlyPath(
  value = requiredArgument('assertReadOnlyPath(value, options)', 'a portal-relative path'),
  { allowDenied = false, denied = activePlanDeniedRoutes(), ...unknown } = {},
) {
  assertKnownOptions('assertReadOnlyPath(value, options)', unknown, ['allowDenied', 'denied']);
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.length > 8192)
    throw new Error('Scenario paths must be portal-relative.');
  validateLivePath(value);
  if (!allowDenied) {
    const decodedPath = (() => {
      try {
        return decodeURIComponent(value.split('?')[0]);
      } catch {
        return value.split('?')[0];
      }
    })();
    for (const pattern of [...DENIED_ROUTE_PATTERNS, ...denied])
      if (pattern.test(decodedPath)) throw new Error(`Scenario path is on the read-only deny list: ${decodedPath}`);
  }
  return value;
}

const PLACEHOLDER = /\{([A-Za-z]\w*)\}/g;
const usesId = (scenario) =>
  [scenario.path, scenario.fetchXml, ...Object.values(scenario.query ?? {})].some(
    (value) => typeof value === 'string' && /\{[A-Za-z]\w*\}/.test(value),
  );

/** Values `discover.from: "portal"` supplies, chosen from the exported portal and the local mappings. */
export const PORTAL_DISCOVERY = Object.freeze({
  protectedPage: 'page that anonymous visitors may not read',
  publicWebFile: 'stylesheet web file that anonymous visitors may read',
  enabledEntitySet: 'table enabled for the Web API',
  enabledField: 'column of a table enabled for the Web API',
  notEnabledEntitySet: 'mapped table that is not enabled for the Web API',
  ambiguousPage: 'URL shared by exported pages with different anonymous access',
});
const PORTAL_DISCOVERY_SAMPLE = Object.freeze({
  protectedPage: '/sample/',
  publicWebFile: '/sample.css',
  enabledEntitySet: 'samples',
  enabledField: 'sampleid',
  notEnabledEntitySet: 'others',
  ambiguousPage: '/shared/',
});

/** Build the portal-relative request path; FetchXML and OData options are encoded here. */
export function scenarioPath(scenario, id) {
  // id is either one record identifier ({id}) or a map of named placeholders ({id}, {appTypeId}, ...).
  let values;
  if (id === undefined) values = null;
  else if (typeof id === 'object') values = id;
  else values = { id };
  const fill = (value) =>
    values
      ? String(value).replace(PLACEHOLDER, (match, name) =>
          Object.hasOwn(values, name) ? String(values[name]) : match,
        )
      : value;
  let target = fill(scenario.path);
  const params = [];
  for (const [name, value] of Object.entries(scenario.query ?? {}))
    params.push(`${encodeURIComponent(name)}=${encodeURIComponent(fill(value))}`);
  if (scenario.fetchXml) params.push(`fetchXml=${encodeURIComponent(fill(scenario.fetchXml.trim()))}`);
  if (params.length) target += (target.includes('?') ? '&' : '?') + params.join('&');
  return target;
}

const ALLOWED_PREFER =
  /^(?:odata\.maxpagesize=[1-9]\d{0,4}|odata\.include-annotations="(?:\*|[\w.*,-]+)"(?:\s*,\s*odata\.maxpagesize=[1-9]\d{0,4})?)$/i; // NOSONAR: regex kept: a rewrite would change matches or captures

/** Validate the scenario plan. Unsafe or ambiguous definitions fail before any request. */
export function validatePlan(plan = requiredArgument('validatePlan(plan)', 'a parity plan object')) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw new Error('A parity plan object is required.');
  if (plan.version !== 1) throw new Error('Parity plan version 1 is required.');
  if (!Array.isArray(plan.scenarios) || !plan.scenarios.length || plan.scenarios.length > 300)
    throw new Error('Supply 1–300 parity scenarios.');
  // A project plan may deny its own state-changing routes ({ pattern, reason }).
  const denied = compileDeniedRoutes(plan.deniedRoutes ?? []);
  const ids = new Set();
  assertKnownOptions('The parity plan', plan, PLAN_KEYS);
  assertKnownOptions('Parity plan defaults', plan.defaults, DEFAULT_KEYS);
  for (const scenario of plan.scenarios) validateScenario(scenario, ids, denied);
  validatePlanRules(plan);
  // A run validates its plan before any request: its denied routes guard every later request.
  rememberDeniedRoutes(plan.deniedRoutes ?? [], denied);
  return plan;
}

function validatePlanRules(plan) {
  validateAllowPost(plan);
  validateFulfilRules(plan);
  validateNotObservableRules(plan);
  validateClassificationRules(plan);
}

function validateAllowPost(plan) {
  if (plan.allowPost !== undefined && (!Array.isArray(plan.allowPost) || plan.allowPost.length))
    throw new Error(
      "Plans cannot allow non-GET requests: the suite sends only GET and HEAD to the reference. Answer a page's write locally with a fulfil rule instead.",
    );
}

function validateFulfilRules(plan) {
  for (const rule of plan.fulfil ?? []) {
    if (
      !rule?.method ||
      ['GET', 'HEAD'].includes(String(rule.method).toUpperCase()) ||
      typeof rule.pathPattern !== 'string' ||
      !Number.isInteger(rule.status) ||
      rule.status < 200 ||
      rule.status > 299 ||
      typeof rule.reason !== 'string' ||
      rule.reason.length < 10
    )
      throw new Error(
        'Each fulfilment rule needs a non-read method, path pattern, 2xx status and a documented reason.',
      );
    new RegExp(rule.pathPattern); // NOSONAR: constructor validates the pattern or has side effects
  }
}

function validateNotObservableRules(plan) {
  for (const item of plan.notObservable ?? [])
    if (typeof item?.id !== 'string' || typeof item.reason !== 'string')
      throw new Error('Each not-observable question needs an id and reason.');
}

// Every key the suite reads. Another key is refused: a misspelt one would compare something else than the plan says.
const keyList = (...lines) => Object.freeze(lines.join(' ').split(' '));
const PLAN_KEYS = keyList(
  'version description scenarios defaults classifications persona conditions',
  'fulfil allowPost notObservable deniedRoutes sources',
);
const SCENARIO_KEYS = keyList(
  'id kind identity title tags questions planSource timeoutMs expect',
  'path query fetchXml method prefer accept redirect via discover',
  'roots exclude opaque dataSelectors ignoreClasses ignoreAttributes maxDeltas saveTrees',
  'settleMs quietMs settleTimeout facts defaultFacts factsPresenceOnly network compareNetwork',
  'collection compareValues compareCount compareBody referenceData unordered ignoreTopKeys',
  'followNextLink fetchXmlPaging preferenceApplied',
  'headers headerNames cookies conditional bodyTitle probe plan paths fromPages max',
);
const PROBE_KEYS = keyList(
  'source selector expression regex flags group decode compare atMost',
  'redactAttributes revealSanitized revealLive revealReason',
);
const DISCOVER_KEYS = keyList('from path key keys field selector attribute pathPattern settleMs settleTimeout');
const RULE_KEYS = keyList('id scenario kind path attribute field text dataDependent class owner note planSource');
const DEFAULT_KEYS = keyList(
  'delayMs scenarioTimeoutMs settleMs quietMs settleTimeout facts factsPresenceOnly',
  'exclude dataSelectors ignoreClasses ignoreAttributes preset deploymentProfile',
);

function validateScenarioKeys(scenario) {
  assertKnownOptions(`Scenario ${scenario.id}`, scenario, SCENARIO_KEYS);
  for (const [name, keys] of [
    ['probe', PROBE_KEYS],
    ['discover', DISCOVER_KEYS],
    ['expect', ['liveStatus']],
  ])
    assertKnownOptions(`Scenario ${scenario.id} ${name}`, scenario[name], keys);
}

function validateClassificationRules(plan) {
  for (const rule of plan.classifications ?? []) {
    assertKnownOptions(`Classification ${rule?.id ?? 'rule'}`, rule, RULE_KEYS);
    if (
      !DELTA_CLASSES.includes(rule.class) ||
      (rule.class === 'runtime-gap' && !rule.owner) ||
      typeof rule.note !== 'string'
    )
      throw new Error('Each classification needs a known class, a note, and an owner for runtime gaps.');
    validateRuleKind(rule.kind);
  }
}

function validateRuleKind(kind) {
  if (kind === undefined || ruleRegex(kind) || DELTA_KINDS.includes(kind)) return;
  throw new Error(`Classification kind ${String(kind)} is not a known delta kind.`);
}

function validateScenario(scenario, ids, denied) {
  validateScenarioIdentity(scenario, ids);
  validateScenarioKeys(scenario);
  if (validateSpecialScenario(scenario, denied)) return;
  validateScenarioPath(scenario, denied);
  validateScenarioDiscovery(scenario, denied);
  validateScenarioLists(scenario, ['tags', 'questions', 'facts']);
  if (scenario.via !== undefined && !['navigation', 'fetch'].includes(scenario.via))
    throw new Error(`Scenario ${scenario.id} via must be navigation or fetch.`);
  validateLiquidProbe(scenario);
  validateScenarioPaging(scenario);
  validateScenarioLists(scenario, ['roots', 'exclude', 'dataSelectors', 'opaque', 'compareValues']);
}

function validateScenarioIdentity(scenario, ids) {
  if (!scenario || typeof scenario.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,80}$/i.test(scenario.id))
    throw new Error('Each scenario needs a short identifier.');
  if (ids.has(scenario.id)) throw new Error(`Duplicate scenario id: ${scenario.id}`);
  ids.add(scenario.id);
  if (!SCENARIO_KINDS.includes(scenario.kind)) throw new Error(`Scenario ${scenario.id} has an unsupported kind.`);
  if (scenario.method && !['GET', 'HEAD'].includes(String(scenario.method).toUpperCase()))
    throw new Error(`Scenario ${scenario.id} must be a GET/HEAD read.`);
  if (scenario.identity && !IDENTITIES.includes(scenario.identity))
    throw new Error(`Scenario ${scenario.id} has an unsupported identity.`);
  if (scenario.kind === 'anonymous' && scenario.identity && scenario.identity !== 'anonymous')
    throw new Error(`Scenario ${scenario.id} is anonymous by definition.`);
}

function validateSpecialScenario(scenario, denied) {
  if (scenario.kind === 'reference-contracts') {
    if (typeof scenario.plan !== 'string' || !scenario.plan.endsWith('.json'))
      throw new Error(`Scenario ${scenario.id} must name a JSON contract plan.`);
    return true;
  }
  if (scenario.kind !== 'webfile-drift') return false;
  if (scenario.identity !== 'anonymous')
    throw new Error(`Scenario ${scenario.id} reads deployed web files anonymously; set identity to anonymous.`);
  if (
    scenario.paths !== undefined &&
    (!Array.isArray(scenario.paths) || scenario.paths.some((item) => typeof item !== 'string'))
  )
    throw new Error(`Scenario ${scenario.id} paths must be a string array.`);
  for (const item of scenario.paths ?? []) assertReadOnlyPath(item, { denied });
  if (!scenario.paths?.length && !scenario.fromPages)
    throw new Error(`Scenario ${scenario.id} needs paths or fromPages.`);
  return true;
}

function validateScenarioPath(scenario, denied) {
  if (typeof scenario.path !== 'string') throw new Error(`Scenario ${scenario.id} needs a path.`);
  if (
    scenario.query !== undefined &&
    (!scenario.query ||
      typeof scenario.query !== 'object' ||
      Array.isArray(scenario.query) ||
      Object.values(scenario.query).some((value) => typeof value !== 'string'))
  )
    throw new Error(`Scenario ${scenario.id} query must be a string map.`);
  if (
    scenario.fetchXml !== undefined &&
    (typeof scenario.fetchXml !== 'string' || !/^<fetch\b[\s\S]*<\/fetch>$/.test(scenario.fetchXml.trim()))
  )
    throw new Error(`Scenario ${scenario.id} fetchXml must be one fetch document.`);
  assertReadOnlyPath(
    scenarioPath(
      scenario,
      scenario.discover?.from === 'portal' ? PORTAL_DISCOVERY_SAMPLE : '00000000-0000-0000-0000-000000000000',
    ),
    { denied },
  );
  if (scenario.prefer !== undefined && (typeof scenario.prefer !== 'string' || !ALLOWED_PREFER.test(scenario.prefer)))
    throw new Error(`Scenario ${scenario.id} has an unsupported Prefer header.`);
}

function validateScenarioDiscovery(scenario, denied) {
  if (!scenario.discover) {
    if (usesId(scenario)) throw new Error(`Scenario ${scenario.id} uses {id} without discovery.`);
    return;
  }
  const discover = scenario.discover;
  if (discover.from !== 'ids' && discover.from !== 'portal') {
    if (typeof discover.path !== 'string') throw new Error(`Scenario ${scenario.id} discovery needs a path.`);
    assertReadOnlyPath(discover.path, { denied });
  }
  if (discover.from === 'portal') return validatePortalDiscovery(scenario, discover);
  if (discover.from === 'ids') return validateIdDiscovery(scenario, discover);
  if (discover.from === 'page') return validatePageDiscovery(scenario, discover);
  validateFieldDiscovery(scenario, discover);
}

function validatePortalDiscovery(scenario, discover) {
  if (
    !Array.isArray(discover.keys) ||
    !discover.keys.length ||
    discover.keys.some((key) => !Object.hasOwn(PORTAL_DISCOVERY, key))
  )
    throw new Error(`Scenario ${scenario.id} portal discovery needs known keys.`);
  if (!usesId(scenario)) throw new Error(`Scenario ${scenario.id} portal discovery needs placeholders.`);
}

function validateIdDiscovery(scenario, discover) {
  if (typeof discover.key !== 'string' || !/^[\w-]{1,80}$/.test(discover.key))
    throw new Error(`Scenario ${scenario.id} id discovery needs a key.`);
  if (!usesId(scenario)) throw new Error(`Scenario ${scenario.id} id discovery needs placeholders.`);
}

function validatePageDiscovery(scenario, discover) {
  if (typeof discover.selector !== 'string' || !discover.selector.trim())
    throw new Error(`Scenario ${scenario.id} page discovery needs a selector.`);
  if (discover.attribute !== undefined && !/^[\w:-]+$/.test(discover.attribute))
    throw new Error(`Scenario ${scenario.id} discovery attribute is invalid.`);
  if (discover.pathPattern !== undefined) new RegExp(discover.pathPattern); // NOSONAR: constructor validates the pattern or has side effects
}

function validateFieldDiscovery(scenario, discover) {
  if (typeof discover.field !== 'string') throw new Error(`Scenario ${scenario.id} discovery needs a field.`);
  if (!discover.path.startsWith('/_api/')) throw new Error(`Scenario ${scenario.id} discovery must be a Web API read.`);
  if (!usesId(scenario)) throw new Error(`Scenario ${scenario.id} discovery needs an {id} placeholder.`);
}

function validateScenarioLists(scenario, lists) {
  for (const list of lists)
    if (
      scenario[list] !== undefined &&
      (!Array.isArray(scenario[list]) || scenario[list].some((item) => typeof item !== 'string'))
    )
      throw new Error(`Scenario ${scenario.id} ${list} must be a string array.`);
}

function validateLiquidProbe(scenario) {
  if (scenario.kind !== 'liquid-probe') return;
  const probe = scenario.probe;
  if (!probe || ((probe.source ?? 'html') !== 'html' && probe.source !== 'dom'))
    throw new Error(`Scenario ${scenario.id} needs an html or dom probe.`);
  if (probe.regex !== undefined) new RegExp(probe.regex, probe.flags ?? ''); // NOSONAR: constructor validates the pattern or has side effects
  if ((probe.source ?? 'html') === 'html' && typeof probe.regex !== 'string')
    throw new Error(`Scenario ${scenario.id} html probe needs a regex.`);
  if (probe.source === 'dom' && typeof probe.selector !== 'string')
    throw new Error(`Scenario ${scenario.id} dom probe needs a selector.`);
  if (probe.revealLive === true && (typeof probe.revealReason !== 'string' || probe.revealReason.trim().length < 20))
    throw new Error(`Scenario ${scenario.id} keeps the live probe value; state why in revealReason.`);
}

function validateScenarioPaging(scenario) {
  if (
    scenario.followNextLink !== undefined &&
    (!Number.isInteger(scenario.followNextLink) || scenario.followNextLink < 1 || scenario.followNextLink > 5)
  )
    throw new Error(`Scenario ${scenario.id} may follow 1–5 next links.`);
  if (
    scenario.fetchXmlPaging !== undefined &&
    (!Number.isInteger(scenario.fetchXmlPaging) || scenario.fetchXmlPaging < 2 || scenario.fetchXmlPaging > 5)
  )
    throw new Error(`Scenario ${scenario.id} may follow FetchXML pages 2–5.`);
}

/** Every delta kind compareJson returns. compareNetwork emits each one under a `network-` prefix. */
export const COMPARE_JSON_KINDS = Object.freeze([
  'json-kind',
  'error-keys',
  'error-body-keys',
  'error-code-shape',
  'error-code',
  'error-innererror',
  'top-key-missing',
  'top-key-extra',
  'next-link',
  'next-link-shape',
  'paging-cookie',
  'more-records',
  'count',
  'odata-count',
  'total-record-count',
  'emptiness',
  'field-missing',
  'field-type',
  'field-extra',
  'annotations',
  'values',
  'value-order',
]);

const COMPARER_DELTA_KINDS = [
  'tag',
  'repeat-count',
  'node-type',
  'text',
  'visibility',
  'class',
  'control-state',
  'opaque',
  'attribute-missing',
  'attribute-extra',
  'attribute-value',
  'missing',
  'extra',
  'text-missing',
  'text-extra',
  'json-kind',
  'error-keys',
  'error-body-keys',
  'error-code-shape',
  'error-code',
  'error-innererror',
  'top-key-missing',
  'top-key-extra',
  'next-link',
  'next-link-shape',
  'paging-cookie',
  'more-records',
  'count',
  'odata-count',
  'total-record-count',
  'emptiness',
  'field-missing',
  'field-type',
  'field-extra',
  'annotations',
  'values',
  'value-order',
  'csp-directive-missing',
  'csp-directive-extra',
  'csp-sources',
  'header',
  'status',
  'client-object-missing',
  'client-key-missing',
  'client-key-extra',
  'client-key-order',
  'client-key-type',
  'client-value-empty',
  'body-title',
  'bundle-order',
  'hosted-resource-missing',
  'hosted-resource-extra',
  'bundle-missing',
  'bundle-extra',
  'network-missing',
  'network-status',
  'network-extra',
  'page-unresponsive',
  'expected-live-status',
  'fact',
  'probe-text',
  'root-count',
  'shell-unavailable',
  'client-object-unavailable',
  'webfile-drift',
  'webfile-local-status',
  'contract',
  'conditional-status',
  'redirect',
  'probe-classification',
  'probe-mask',
  'probe-case',
  'probe-limit',
  'probe-class',
  'probe-shape',
  'probe-format',
  'probe-roles',
];

/** Every delta kind the comparers below emit. A classification rule may name only these kinds or a /regex/. */
export const DELTA_KINDS = Object.freeze([
  ...COMPARER_DELTA_KINDS,
  ...COMPARE_JSON_KINDS.map((kind) => `network-${kind}`),
]);

/** "/source/flags" is a regular expression; any other string is not. */
export function ruleRegex(pattern) {
  if (typeof pattern !== 'string' || !/^\/.+\/[dgimsuy]*$/.test(pattern)) return null;
  if (/^\/[\w.-]+\/[\w.-]+$/.test(pattern)) return null;
  const end = pattern.lastIndexOf('/');
  return new RegExp(pattern.slice(1, end), pattern.slice(end + 1));
}

// ---- Scenario sources: the portal-agnostic core set and data-pack plans

/** The portal-agnostic core scenario set shipped with the Mirage (anonymous, read-only). */
export const CORE_SCENARIOS_FILE = fileURLToPath(new URL('./parity-core-scenarios.json', import.meta.url));

/** Plan files a data pack contributes through `parity: { scenarios: [...] }` (paths inside the pack). */
export function packScenarioFiles(pack, packDir) {
  const parity = pack?.parity;
  if (parity === undefined || parity === null) return [];
  if (typeof parity !== 'object' || Array.isArray(parity) || !Array.isArray(parity.scenarios))
    throw new Error(`Data pack ${pack.id}: parity.scenarios must be an array of plan files.`);
  const root = path.resolve(packDir);
  return parity.scenarios.map((entry) => {
    if (
      typeof entry !== 'string' ||
      !entry.endsWith('.json') ||
      path.isAbsolute(entry) ||
      /^[a-z][a-z0-9+.-]*:/i.test(entry)
    )
      throw new Error(`Data pack ${pack.id}: parity scenario files must be relative .json paths inside the pack.`);
    const file = path.resolve(root, entry);
    const relative = path.relative(root, file);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
      throw new Error(`Data pack ${pack.id}: parity scenario file ${entry} leaves the pack directory.`);
    return file;
  });
}

/**
 * Select scenario sources: the core set, data-pack plans (`auto`: packs whose matches({ portal })
 * accepts the imported portal; `all`; `none`; or a list of pack ids) and explicit plan files.
 */
// NOSONAR: preserve extension callbacks and the existing async control boundary.
export async function /* NOSONAR */ scenarioSources({
  core = true,
  packs = 'auto',
  boundPacks = [],
  portal = null,
  files = [],
  packsRoot,
  project,
  explicit = [],
} = {}) {
  const sources = [];
  if (core) sources.push({ source: 'core', file: CORE_SCENARIOS_FILE });
  if (packs && packs !== 'none') {
    if (!Array.isArray(packs) && !['auto', 'all'].includes(packs))
      throw new Error('Pack selection must be auto, all, none or a list of pack ids.');
    const { packModules, loadPack, packMatches, packDirectory } = await import('./preset-registry.mjs');
    const wanted = Array.isArray(packs) ? new Set(packs) : null;
    const found = new Set();
    const modules = [
      ...(await packModules({ project, explicit, ...(packsRoot ? { root: packsRoot } : {}) })),
      ...boundPacks.map((module) => ({ module })),
    ];
    for (const { module } of modules) {
      const pack = await loadPack(module);
      const selected = wanted ? wanted.has(pack.id) : packs === 'all' || (portal != null && packMatches(pack, portal));
      if (!selected) continue;
      found.add(pack.id);
      if (pack.parity?.scenarios?.length && !packDirectory(pack))
        throw new Error(`Loaded pack ${pack.id} needs parity.directory for relative scenario files`);
      for (const file of packScenarioFiles(pack, packDirectory(pack) ?? process.cwd()))
        sources.push({ source: `pack:${pack.id}`, file });
    }
    for (const id of wanted ?? []) if (!found.has(id)) throw new Error(`Data pack ${id} was not found.`);
  }
  for (const file of files) sources.push({ source: 'file', file: path.resolve(file) });
  return sources;
}

/**
 * The denied routes of every data pack that matches the portal guard the run whatever scenarios
 * were selected (a custom --plan file included). They live in the packs' own parity plans.
 */
export async function activatePackDeniedRoutes(portal, options = {}) {
  assertKnownOptions('activatePackDeniedRoutes(portal, options)', options, [
    'core',
    'packs',
    'boundPacks',
    'files',
    'packsRoot',
    'project',
    'explicit',
  ]);
  for (const { file } of await scenarioSources({ core: false, packs: 'auto', portal, ...options })) {
    const entries = JSON.parse(await fs.readFile(file, 'utf8')).deniedRoutes ?? [];
    rememberDeniedRoutes(entries, compileDeniedRoutes(entries));
  }
  return activePlanDeniedRoutes();
}

/**
 * Merge validated plans. Scenario ids stay unique across sources, every scenario and rule keeps
 * its source so a plan's rules classify only its own scenarios, and later sources refine the
 * defaults of earlier ones. A single explicit plan file is returned unchanged.
 */
export function mergePlans(entries) {
  if (!entries.length) throw new Error('No parity scenario source was selected.');
  if (entries.length === 1 && entries[0].source === 'file') return validatePlan(entries[0].plan);
  const merged = {
    version: 1,
    defaults: {},
    conditions: [],
    fulfil: [],
    allowPost: [],
    notObservable: [],
    deniedRoutes: [],
    scenarios: [],
    classifications: [],
    sources: [],
  };
  const owner = new Map();
  for (const entry of entries) mergePlanEntry(merged, owner, entry);
  return validatePlan(merged);
}

function mergePlanEntry(merged, owner, { source, file, plan }) {
  validatePlan(plan);
  for (const scenario of plan.scenarios) {
    if (owner.has(scenario.id))
      throw new Error(`Scenario id ${scenario.id} is defined by ${owner.get(scenario.id)} and ${source}.`);
    owner.set(scenario.id, source);
    merged.scenarios.push({ ...scenario, planSource: source });
  }
  merged.classifications.push(...(plan.classifications ?? []).map((rule) => ({ ...rule, planSource: source })));
  Object.assign(merged.defaults, plan.defaults ?? {});
  for (const key of ['conditions', 'fulfil', 'allowPost', 'notObservable', 'deniedRoutes'])
    for (const item of plan[key] ?? [])
      if (!merged[key].some((existing) => JSON.stringify(existing) === JSON.stringify(item))) merged[key].push(item);
  if (plan.persona && !merged.persona) merged.persona = plan.persona;
  merged.sources.push({
    source,
    file: path.basename(file),
    scenarios: plan.scenarios.length,
    fingerprint: sha256(plan).slice(0, 16),
  });
}

/** Load and merge the selected scenario sources. */
export async function loadScenarioPlans(options = {}) {
  const entries = [];
  for (const item of await scenarioSources(options))
    entries.push({ ...item, plan: JSON.parse(await fs.readFile(item.file, 'utf8')) });
  return mergePlans(entries);
}

/** Classification rules for one scenario: rules from a merged plan apply only to their own source. */
export function rulesFor(plan, scenario) {
  const rules = plan.classifications ?? [];
  const source = scenario?.planSource;
  return source ? rules.filter((rule) => !rule.planSource || rule.planSource === source) : rules;
}
