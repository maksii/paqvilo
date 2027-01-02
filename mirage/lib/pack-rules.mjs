// A state keeps a copy of the declarative rules of the preset that seeded it. The receipt written here
// (provenance.presetRules) tells those rules from the ones a user added or edited, so a kept state follows the rules
// of the loaded pack. mirage/docs/data-packs.md, "Changed packs and kept state", describes the behaviour.
import { createHash } from 'node:crypto';
import { DataError } from './data-error.mjs';
import { isDatasetPermission } from './dataset-permissions.mjs';
import { replacesDatasets } from './dataset-slices.mjs';
import { ruleFindings } from './platform-columns.mjs';
import { PRESET_BODY, presetDescriptor } from './preset-registry.mjs';

const REFRESH_RULES = '--refresh-rules';
const sorted = (value) => {
  if (Array.isArray(value)) return value.map(sorted);
  if (!value || typeof value !== 'object') return value;
  const keys = Object.keys(value).sort((a, b) => Number(a > b) - Number(a < b));
  return Object.fromEntries(keys.map((key) => [key, sorted(value[key])]));
};
// A short digest of JSON content that ignores the key order.
const contentDigest = (value) => {
  const json = JSON.stringify(value);
  return createHash('sha256')
    .update(JSON.stringify(sorted(JSON.parse(json))))
    .digest('hex')
    .slice(0, 12);
};
// Switching a rule on or off is a local choice, not an edit of the rule.
const ruleDigest = ({ enabled: _enabled, ...rule }) => contentDigest(rule);
const isOn = (rule) => rule.enabled !== false;
const receiptOf = (rule) => ({
  ...(rule.id ? { id: rule.id } : {}),
  digest: ruleDigest(rule),
  ...(isOn(rule) ? {} : { enabled: false }),
});
// A rule without an ID is known by its content.
const keyOf = (receipt) => receipt.id ?? 'digest:' + receipt.digest;
const ruleKey = (rule) => rule.id ?? keyOf(receiptOf(rule));
const versionOf = (receipts) => contentDigest(receipts.map(({ id, digest }) => [id ?? null, digest]));

const libraryWith = (libraries, id) => libraries.find((library) => library && Object.hasOwn(library, id));
const ownPreset = (state, id) => {
  const saved = Object.hasOwn(state.presets ?? {}, id) ? state.presets[id] : undefined;
  return saved && (saved.userConfigured === true || saved.builtin !== true) ? saved : null;
};

// Where a preset comes from, or null for one the user stored in the state: its rules follow no pack.
export function presetSource(state, libraries, id) {
  const library = libraryWith(libraries, id);
  if (!library || ownPreset(state, id)) return null;
  return { preset: id, pack: presetDescriptor(library, id).pack ?? null };
}

// A preset as its library defines it, without the imported tables and mappings.
export function presetBody(state, libraries, id, options) {
  const own = ownPreset(state, id);
  if (own) return own;
  const library = libraryWith(libraries, id);
  if (!library) return null;
  const { get, value } = Object.getOwnPropertyDescriptor(library, id);
  return get?.[PRESET_BODY] ? get[PRESET_BODY](options) : (value ?? library[id]);
}

/** Record the rules a preset has just installed in `state`, which then holds `preset.plugins` when it defines any. */
export function recordPresetRules(state, id, preset, libraries) {
  const source = presetSource(state, libraries, id);
  const receipt = state.provenance?.presetRules;
  if (preset.plugins) {
    // The switched rules are replaced, so a startup profile's switches apply to the new ones.
    delete state.simulator?.pluginRuleChoices;
    if (source)
      state.provenance = { ...state.provenance, presetRules: { ...source, rules: preset.plugins.map(receiptOf) } };
    // A preset of the user: its rules follow no pack, and no rules of a pack are missing.
    else state.provenance = { ...state.provenance, presetRules: { preset: id, own: true, rules: [] } };
  } else if (source && receipt?.preset === id) {
    // The preset no longer has rules: the ones it installed earlier go, local edits stay.
    state.plugins = followPack(state.plugins, receipt, []).plugins;
    delete state.provenance.presetRules;
  }
}

// One loaded rule against the state: what the state should hold, and what to report.
function followRule(key, rule, { installed, kept }) {
  const before = installed.get(key);
  const local = kept.get(key);
  const digest = ruleDigest(rule);
  const receipt = receiptOf(rule);
  if (!before && local)
    return ruleDigest(local) === digest
      ? { rule: local, receipt }
      : { rule: local, conflict: 'the state has its own rule' };
  if (!before) return { rule: structuredClone(rule), receipt, added: true };
  // The user deleted it.
  if (!local) return { receipt: before };
  if (ruleDigest(local) !== before.digest)
    return { rule: local, receipt: before, ...(digest === before.digest ? {} : { conflict: 'edited locally' }) };
  if (digest === before.digest) return { rule: local, receipt: before };
  const switched = isOn(local) !== (before.enabled !== false);
  return { rule: { ...structuredClone(rule), ...(switched ? { enabled: isOn(local) } : {}) }, receipt, replaced: true };
}

// A stored rule that the loaded pack does not have: the user's own, an edited pack rule, or one to take back.
function withoutPackRule(rule, before) {
  if (!before) return { rule };
  if (ruleDigest(rule) === before.digest) return { removed: true };
  return { rule, receipt: before, conflict: 'edited locally, and the loaded pack no longer has it' };
}

function followPack(stored, receipt, loaded) {
  const installed = new Map(receipt.rules.map((entry) => [keyOf(entry), entry]));
  const current = new Map(loaded.map((rule) => [ruleKey(rule), rule]));
  const kept = new Map(stored.map((rule) => [ruleKey(rule), rule]));
  const report = { added: [], replaced: [], removed: [], conflicts: [] };
  const plugins = [];
  const rules = [];
  const note = (key, next) => {
    if (next.rule) plugins.push(next.rule);
    if (next.receipt) rules.push(next.receipt);
    for (const change of ['added', 'replaced', 'removed']) if (next[change]) report[change].push(key);
    if (next.conflict) report.conflicts.push({ id: key, reason: next.conflict });
  };
  for (const [key, rule] of current) note(key, followRule(key, rule, { installed, kept }));
  for (const [key, rule] of kept) if (!current.has(key)) note(key, withoutPackRule(rule, installed.get(key)));
  const changed = report.added.length + report.replaced.length + report.removed.length > 0;
  return { plugins: changed ? plugins : stored, rules, report, changed };
}

export const presetTitle = ({ preset, pack }) => `preset '${preset}'` + (pack ? ` of data pack '${pack}'` : '');

function driftFinding(source, stored, current, conflicts) {
  const rules = conflicts.map(({ id, reason }) => `${id} (${reason})`).join(', ');
  return {
    code: 'PACK_RULES_DRIFT',
    severity: 'warning',
    ...source,
    stored,
    current,
    rules: conflicts,
    message:
      `The rules of ${presetTitle(source)} differ from the kept state (stored version ${stored}, current version ${current}): ${rules}. ` +
      `The stored rules stay in use. Start with ${REFRESH_RULES} to replace them with the rules of the loaded pack.`,
  };
}

function followedFinding(source, stored, current, report) {
  const changes = Object.fromEntries(
    ['added', 'replaced', 'removed'].filter((key) => report[key].length).map((key) => [key, report[key]]),
  );
  const text = Object.entries(changes).map(([key, ids]) => `${key} ${ids.join(', ')}`);
  return {
    code: 'PACK_RULES_FOLLOWED',
    severity: 'info',
    ...source,
    stored,
    current,
    ...changes,
    message: `The kept state takes over the changed rules of ${presetTitle(source)}: ${text.join('; ')}.`,
  };
}

const unavailableFinding = (source, reason) => ({
  code: 'PACK_RULES_UNAVAILABLE',
  severity: 'warning',
  ...source,
  message: `The rules of ${presetTitle(source)} could not be read (${reason}). The kept state uses its stored rules.`,
});

// The rules of the loaded preset (undefined when it has none). Without declared `plugins` they are only known by running
// load() or createOwned(), which happens when the state holds rules they could have installed, or for a requested refresh;
// null says that there was no need to run it.
function loadedRules(state, libraries, id, { refreshRules }) {
  const body = presetBody(state, libraries, id, { declaredOnly: true });
  if (!body.generator || body.plugins) return body.plugins;
  const mayHold = Boolean(state.provenance?.presetRules) || state.plugins.length > 0;
  return refreshRules || mayHold ? presetBody(state, libraries, id).plugins : null;
}

// The state was made without this preset, or the preset had no rules then.
const notInstalledFinding = (source, rules) => ({
  code: 'PACK_RULES_NOT_INSTALLED',
  severity: 'warning',
  ...source,
  rules: rules.map(keyOf),
  message:
    `The kept state has no record that the rules of ${presetTitle(source)} were installed: ${rules.map(keyOf).join(', ')}. ` +
    `It keeps the rules that it has. Start with ${REFRESH_RULES} to install those of the loaded pack.`,
});

/** Every rule the preset installed or provides, replaced by the loaded ones, local edits included. */
function replaceRules(stored, receipt, loaded) {
  const owned = new Set([...(receipt?.rules ?? []), ...loaded.map(receiptOf)].map(keyOf));
  return [...structuredClone(loaded), ...stored.filter((rule) => !owned.has(ruleKey(rule)))];
}

// The rules a kept state should hold: `{ source, plugins, rules, findings }`, or only findings when it keeps its own.
function rulePlan(state, { libraries, configured, refreshRules = false }) {
  const installed = state.provenance?.presetRules;
  if (installed?.own && !refreshRules) return { findings: [] };
  const receipt = installed?.own ? undefined : installed;
  const id = receipt?.preset ?? configured;
  if (!id || ownPreset(state, id)) return { findings: [] };
  const source = presetSource(state, libraries, id);
  if (!source) {
    const { preset, pack = null } = receipt ?? { preset: id };
    return { findings: receipt ? [unavailableFinding({ preset, pack }, 'no loaded data pack provides it')] : [] };
  }
  let loaded;
  try {
    loaded = loadedRules(state, libraries, id, { refreshRules });
  } catch (error) {
    return { findings: [unavailableFinding(source, error.message)] };
  }
  if (loaded === null) return { findings: [] };
  return comparedPlan(state, source, receipt, loaded, refreshRules);
}

function comparedPlan(state, source, receipt, loaded, refreshRules) {
  if (!receipt && !loaded?.length) return { findings: [] };
  loaded ??= [];
  const rules = loaded.map(receiptOf);
  if (refreshRules) return { source, plugins: replaceRules(state.plugins, receipt, loaded), rules, findings: [] };
  if (!receipt) return { findings: [notInstalledFinding(source, rules)] };
  const followed = followPack(state.plugins, receipt, loaded);
  const versions = [versionOf(receipt.rules), versionOf(rules)];
  const { conflicts } = followed.report;
  return {
    source,
    plugins: followed.plugins,
    rules: followed.rules,
    findings: [
      ...(followed.changed ? [followedFinding(source, ...versions, followed.report)] : []),
      ...(conflicts.length ? [driftFinding(source, ...versions, conflicts)] : []),
    ],
  };
}

const sliceOfRule = (state, id) =>
  id && Object.entries(state.provenance?.datasetSliceDetails ?? {}).find(([, slice]) => slice.pluginIds?.includes(id));

// The receipt of the preset that installed a rule; null for another rule.
function receiptWith(state, rule) {
  const receipt = state.provenance?.presetRules;
  return receipt?.rules.some((entry) => keyOf(entry) === ruleKey(rule)) ? receipt : null;
}

// The data pack that a rule of the state came from, by its dataset or its preset; null for a local rule.
function rulePack(state, rule) {
  const slice = sliceOfRule(state, rule.id);
  if (slice) return slice[1].packId ?? null;
  return receiptWith(state, rule)?.pack ?? null;
}

/**
 * What to report about the rules of the state, whose columns the Solution `schema` describes. Read each time, so a finding
 * goes with the rule that has it.
 */
export const stateRuleFindings = (state, schema) =>
  ruleFindings(state.plugins, { packOf: (rule) => rulePack(state, rule), schema, mappings: state.mappings });

/** The rules a start that applies the preset installs, as `{ pack, rules }`; `rules` is undefined when it defines none. */
export function presetRules(state, libraries, id) {
  const body = presetBody(state, libraries, id, { declaredOnly: true });
  return { pack: presetSource(state, libraries, id)?.pack ?? null, rules: body?.plugins };
}

// Name the file, the rule, the pack it came from and what gets the state started again.
function unloadable(state, rule, cause, { stateFile, applying }) {
  const slice = sliceOfRule(state, rule.id);
  const receipt = receiptWith(state, rule);
  const pack = rulePack(state, rule);
  let owner = '';
  let ways = [];
  if (slice) {
    owner = ` of dataset '${slice[0]}' of data pack '${pack}'`;
    ways = [`--refresh-dataset ${slice[0]} to replace that dataset`];
  } else if (receipt) {
    owner = ` of ${presetTitle(receipt)}`;
    ways = [`${REFRESH_RULES} to use the rules of the loaded pack`];
  }
  if (!applying) ways.push('--preset-mode always with a preset to replace the local data');
  const start = ways.length ? `, or start with ${ways.join(', or with ')}` : '';
  return new DataError(
    `The state file ${stateFile ?? '(in memory)'} cannot be loaded, because the rule '${rule.id ?? '(no ID)'}'${owner} does not fit the loaded packs: ${cause.message}. ` +
      `Load the pack version that wrote the state${start}.`,
    409,
    'STATE_RULE_UNLOADABLE',
    { stateFile: stateFile ?? null, rule: rule.id ?? null, dataset: slice?.[0] ?? null, pack },
  );
}

function failureOf(check, ...args) {
  try {
    check(...args);
    return null;
  } catch (error) {
    return error;
  }
}

// What `presetMode: always` replaces, by section: an invalid entry that it replaces must not stop the start.
function replacedBy(body, state, configured) {
  const resetsSlices = replacesDatasets(body);
  const receipt = state.provenance?.presetRules;
  const installed = new Set(receipt?.preset === configured ? receipt.rules.map(keyOf) : []);
  const defined = (section) => () => body[section] !== undefined;
  return {
    plugins: (rule) =>
      body.plugins !== undefined ||
      installed.has(ruleKey(rule)) ||
      Boolean(body.tables !== undefined && sliceOfRule(state, rule.id)),
    permissions: (rule) => body.permissions !== undefined || (resetsSlices && isDatasetPermission(rule)),
    configuredPermissions: defined('permissions'),
    datasetPermissions: () => resetsSlices,
    tables: defined('tables'),
    mappings: defined('mappings'),
    personaCatalog: defined('personaCatalog'),
  };
}

function withoutInvalid(value, check, replaced) {
  const valid = (entry) => !failureOf(check, entry) || !replaced(entry);
  if (Array.isArray(value)) return value.every(valid) ? value : value.filter(valid);
  const entries = Object.entries(value);
  return entries.every(valid) ? value : Object.fromEntries(entries.filter(valid));
}

function dropReplaced(state, { libraries, configured, checks }) {
  const invalid = Object.keys(checks).filter((section) => {
    const value = state[section];
    if (!value || typeof value !== 'object') return false;
    if (section === 'personaCatalog') return failureOf(checks[section], value);
    return withoutInvalid(value, checks[section], () => true) !== value;
  });
  if (!invalid.length) return state;
  const replaced = replacedBy(presetBody(state, libraries, configured) ?? {}, state, configured);
  const result = { ...state };
  for (const section of invalid) {
    if (section !== 'personaCatalog')
      result[section] = withoutInvalid(state[section], checks[section], replaced[section]);
    else if (replaced[section]()) delete result[section];
  }
  return result;
}

// Drop a rule batch whose rules are gone, so its undo cannot bring them back.
function forgetUndo(state) {
  const ids = new Set(state.plugins.map((rule) => rule.id));
  if (Object.keys(state.pluginBatchUndo?.rules ?? {}).some((id) => !ids.has(id))) delete state.pluginBatchUndo;
}

function applyPlan(state, plan) {
  if (!plan.rules) return state;
  const presetRules = { ...plan.source, rules: plan.rules };
  if (
    plan.plugins === state.plugins &&
    JSON.stringify(sorted(state.provenance?.presetRules ?? null)) === JSON.stringify(sorted(presetRules))
  )
    return state;
  const result = { ...state, plugins: plan.plugins, provenance: { ...state.provenance, presetRules } };
  forgetUndo(result);
  return result;
}

// An invalid rule of a dataset that this start refreshes is dropped here. The rules of the preset were replaced before.
function dropRefreshed(state, { refreshDatasets = [], checks }) {
  const kept = state.plugins.filter(
    (rule) => !refreshDatasets.includes(sliceOfRule(state, rule.id)?.[0]) || !failureOf(checks.plugins, rule),
  );
  if (kept.length === state.plugins.length) return state;
  const result = { ...state, plugins: kept };
  forgetUndo(result);
  return result;
}

function assertRules(state, checks, options) {
  const ids = new Set();
  for (const rule of state.plugins) {
    const failure = failureOf(checks.plugins, rule, ids);
    if (failure) throw unloadable(state, rule, failure, options);
  }
}

/**
 * Bring the rules of a stored state in line with the loaded packs, before the state is validated.
 * `libraries` are searched in order; `configured` is the startup preset; `applying` says that it replaces the state's
 * data in this start; `checks` is STATE_ENTRY_CHECKS (data.mjs). Returns `{ state, save, findings }` for
 * DataStore.init(), or throws STATE_RULE_UNLOADABLE.
 */
export function preparePackRules(stored, options) {
  if (!Array.isArray(stored?.plugins)) return { state: stored, save: false, findings: [] };
  const { applying = false, configured, checks } = options;
  const receipt = stored.provenance?.presetRules;
  const current = applying ? dropReplaced(stored, options) : stored;
  // The startup preset replaces its own rules. Rules of another preset still follow their pack.
  const plan = applying && (!receipt || receipt.preset === configured) ? { findings: [] } : rulePlan(current, options);
  const followed = applyPlan(current, plan);
  const state = dropRefreshed(followed, options);
  assertRules(state, checks, options);
  // A dataset refresh that follows saves the state itself; without it the file keeps the rules it had.
  const refreshing = state !== followed;
  return { state, save: state !== stored && !applying && !refreshing, findings: plan.findings };
}

/** Replace the rules of the state's preset by the loaded ones, on a snapshot the caller saves. */
export function refreshPackRules(state, { libraries, configured, checks }) {
  const plan = rulePlan(state, { libraries, configured, refreshRules: true });
  if (!plan.rules) {
    const reason = plan.findings[0]?.message ?? 'The state has no rules of a data pack preset.';
    throw new DataError(reason, 409, 'PACK_RULES_UNAVAILABLE');
  }
  const ids = new Set();
  for (const rule of plan.plugins) checks.plugins(rule, ids);
  Object.assign(state, applyPlan(state, plan));
  forgetUndo(state);
  return { ...plan.source, rules: plan.rules.map(keyOf) };
}
