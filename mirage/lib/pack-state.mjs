// How a kept state relates to the loaded packs, for both hosts: pack rules follow the pack before the state is
// validated, a changed preset, dataset or rule is reported while it differs, and a refresh replaces them on request.
// The administration routes are GET /_sim/api/datasets and /pack-rules, POST /datasets/<id>/refresh and
// POST /pack-rules/refresh.
import { sameToken } from './admin-origin.mjs';
import { STATE_ENTRY_CHECKS } from './data.mjs';
import { DATASET_ERRORS, datasetError, nameList } from './dataset-error.mjs';
import { preparePackRules, presetRules, refreshPackRules, stateRuleFindings } from './pack-rules.mjs';
import { builtinPresets } from './presets.mjs';
import { presetVersionFindings } from './preset-version.mjs';
import { ruleFindings } from './platform-columns.mjs';
import { readStateFile } from './state-storage.mjs';

const ROUTE = /^\/(?:_sim|__sim)\/api(\/(?:datasets|pack-rules)(?:\/.*)?)$/;
/** The /_sim/api prefixes this router answers (status `routes`). */
export const routes = Object.freeze(['/datasets', '/pack-rules']);

const sliceDetails = (state, id) => state.provenance?.datasetSliceDetails?.[id];
const isPresetVersion = ({ code }) => code === 'PRESET_DRIFT' || code === 'PRESET_VERSION_UNAVAILABLE';
const isRules = (finding) => !finding.dataset && !finding.datasets && !isPresetVersion(finding);
// A finding holds while the receipt it is about is the same: applying a preset, a reset or a refresh writes another.
function receiptMark(state, finding) {
  let receipt = state.provenance?.presetRules;
  if (finding.dataset) receipt = sliceDetails(state, finding.dataset);
  else if (isPresetVersion(finding)) receipt = state.provenance?.presetVersions?.[finding.preset];
  return JSON.stringify(receipt ?? null, (key, value) => (key === 'added' ? undefined : value));
}

/** Whether a start without the slice takes it back: it was applied as a temporary one (markTemporary). */
const isTemporary = (receipt) => receipt?.options?.temporary === true;
const LISTED_ROWS = 5;
const listed = (rows) =>
  rows
    .slice(0, LISTED_ROWS)
    .map(({ table, id }) => `${table}(${id})`)
    .join(', ') + (rows.length > LISTED_ROWS ? ` and ${rows.length - LISTED_ROWS} more` : '');

/** What a start reports about a temporary slice that it took back (takeBackDatasets). */
function takenBackFindings({ id, pack, removed, changedRows, changedRules, referencedRows, keptKeys }) {
  const count = Object.values(removed).reduce((sum, rows) => sum + rows, 0);
  const about = { dataset: id, pack };
  const findings = [
    {
      code: 'DATASET_TAKEN_BACK',
      severity: 'info',
      ...about,
      removed,
      message: `Took back the temporary dataset '${id}', which this start does not name: ${count} row(s), with its rules, permissions, roles and personas.`,
    },
  ];
  const kept = [
    changedRows.length && `changed since: ${listed(changedRows)}`,
    referencedRows.length && `needed by other data: ${listed(referencedRows)}`,
    changedRules.length && `changed rules: ${changedRules.join(', ')}`,
  ].filter(Boolean);
  if (kept.length)
    findings.push({
      code: 'DATASET_ROWS_KEPT',
      severity: 'warning',
      ...about,
      changedRows,
      changedRules,
      referencedRows,
      message: `The temporary dataset '${id}' was taken back, but these stay in the state as your own data: ${kept.join('; ')}. Delete them there when you do not want them.`,
    });
  const keys = keptKeys.map(({ table, idColumn }) => `${table}.${idColumn}`).join(', ');
  if (keptKeys.length)
    findings.push({
      code: 'DATASET_KEY_KEPT',
      severity: 'warning',
      ...about,
      keptKeys,
      message: `The temporary dataset '${id}' was taken back, but rows are still stored by the primary key that it stated and have no other ID, so the key stays: ${keys}. Another key for the table is refused until you delete these rows.`,
    });
  return findings;
}

const refreshIds = (value) => {
  if (!Array.isArray(value) || value.some((id) => typeof id !== 'string' || !id.trim()))
    throw new Error('refreshDatasets must be a list of dataset slice IDs');
  return [...new Set(value)];
};

/**
 * `state()` is the live state and `library()` the presets of the loaded packs. `preset` is the startup preset and
 * `applying` says that this start applies it. `datasets` are the slices of the startup profile, `groupDatasets` the
 * slice IDs of every site in a shared organization, and `sources()` what applyStartupDatasets takes. `mergesPresets` says
 * that a preset replaces only its own tables, as in a runtime without a portal. `schema()` is that of the Solutions.
 */
export function createPackState({
  state,
  library,
  preset,
  applying = false,
  mergesPresets = false,
  stateFile = null,
  datasets = [],
  groupDatasets = [],
  owner = true,
  sources = null,
  schema = () => null,
  refreshDatasets = [],
  refreshRules = false,
  diagnostic,
}) {
  if (typeof refreshRules !== 'boolean') throw new Error('refreshRules must be true or false');
  const requested = refreshIds(refreshDatasets);
  const libraries = () => [library(), builtinPresets];
  let findings = [];
  const report = (finding, about) => {
    // What a start already did is news for the diagnostics; only an open difference stays in the status.
    if (finding.severity === 'info') diagnostic(finding);
    else findings.push({ finding, mark: receiptMark(about, finding) });
  };
  const drift = () =>
    findings.filter(({ finding, mark }) => mark === receiptMark(state(), finding)).map(({ finding }) => finding);
  const configured = new Set([...datasets.map(({ id }) => id), ...groupDatasets]);
  const generation = () => import('./data-generation.mjs');

  // The applied slices this host refreshes at start. A site takes its own, the owner also those no profile names.
  const requestedItems = async (current) => {
    const { appliedDataset } = await generation();
    const applied = new Set(applying ? [] : current.provenance?.datasetSlices);
    const items = [];
    for (const id of requested) {
      const own = datasets.some((item) => item.id === id);
      if (applied.has(id) && (own || (owner && !configured.has(id)))) items.push(appliedDataset(current, id, datasets));
      else if (!applied.has(id) && !configured.has(id))
        throw datasetError(
          DATASET_ERRORS.sliceUnknown,
          `Cannot refresh dataset '${id}': it is not applied to this state and the startup profile does not name it. Applied datasets: ${nameList([...applied])}.`,
        );
    }
    return items;
  };

  // The slices of the state that neither this start nor a site of the group names. Only the owner answers for them.
  const unnamed = (current) =>
    owner ? (current.provenance?.datasetSlices ?? []).filter((id) => !configured.has(id)) : [];

  const describe = () => {
    const current = state();
    const differing = drift();
    const { presetRules, datasetSlices = [] } = current.provenance ?? {};
    return {
      datasets: datasetSlices.map((id) => {
        const receipt = sliceDetails(current, id);
        return {
          id,
          pack: receipt?.packId ?? null,
          version: receipt?.version ?? null,
          options: receipt?.options ?? null,
          drift: differing.some((finding) => finding.dataset === id),
        };
      }),
      rules:
        presetRules && !presetRules.own
          ? {
              preset: presetRules.preset,
              pack: presetRules.pack,
              count: presetRules.rules.length,
              drift: differing.some(isRules),
            }
          : null,
      drift: differing,
    };
  };

  return {
    drift,
    /** Report the rows that a dataset file shares with others. It is no difference between the state and a pack. */
    async reportCollisions() {
      if (!datasets.some(({ file }) => file)) return;
      const { recordedLostColumns } = await import('./dataset-lost-columns.mjs');
      for (const finding of recordedLostColumns(state(), datasets)) diagnostic(finding);
      if (!preset) return;
      const { collisionFindings } = await import('./dataset-collisions.mjs');
      for (const finding of collisionFindings({ state: state(), libraries: libraries(), preset, datasets }))
        diagnostic(finding);
    },
    /** What to report about the packs and the state: the open differences, and what is wrong with the rules. */
    findings: () => [...drift(), ...stateRuleFindings(state(), schema())],
    describe,
    /** `prepare` of DataStore.init(). */
    prepare(stored) {
      const prepared = preparePackRules(stored, {
        libraries: libraries(),
        configured: preset,
        applying,
        refreshDatasets: requested,
        refreshRules,
        stateFile,
        checks: STATE_ENTRY_CHECKS,
      });
      const versions = presetVersionFindings(prepared.state, {
        libraries: libraries(),
        configured: preset,
        applying,
        merges: mergesPresets,
      });
      for (const finding of [...prepared.findings, ...versions]) report(finding, prepared.state);
      return prepared;
    },
    requestedItems,
    /** The temporary slices that this start takes back. */
    leaving: (current) => unnamed(current).filter((id) => isTemporary(sliceDetails(current, id))),
    /** The other slices that this start does not name: what they brought stays. */
    staying: (current) => unnamed(current).filter((id) => !isTemporary(sliceDetails(current, id))),
    /** For a start that changes several datasets of a snapshot: the rows that come to light, to check after the last change. */
    async uncoveredOn(snapshot) {
      const { uncoveredRows } = await generation();
      return uncoveredRows(snapshot);
    },
    /** Takes slices back on a snapshot that the caller saves. Answers their reports, for takenBack(). */
    async takeBackOn(snapshot, ids, uncovered) {
      const { takeBackDatasets } = await generation();
      return takeBackDatasets(snapshot, ids, { ...sources(), uncovered });
    },
    /** Before a preset drops the slices of a snapshot: takes the access along that temporary ones brought. */
    async beforePreset(snapshot, preset) {
      const slices = snapshot.provenance?.datasetSlices ?? [];
      if (preset.tables && slices.length) {
        const { takeBackMappings } = await import('./dataset-mappings.mjs');
        // The preset drops all datasets, and its own mappings are there already.
        takeBackMappings(snapshot, slices, { ...sources(), tables: (table) => !preset.mappings?.[table] });
      }
      const ids = slices.filter((id) => isTemporary(sliceDetails(snapshot, id)));
      if (!preset.tables || !ids.length) return;
      const { retireTemporaryAccess } = await generation();
      retireTemporaryAccess(snapshot, ids, { portal: sources().portal, permissions: !preset.permissions });
    },
    /** Reports what was taken back, once it is saved. */
    takenBack(reports) {
      for (const finding of reports.flatMap(takenBackFindings)) report(finding, state());
    },
    /** Apply new and refreshed slices together in the order of the startup profile. */
    async applyOn(snapshot, refreshing, uncovered) {
      const { applyStartupDatasets } = await generation();
      await applyStartupDatasets(snapshot, datasets, { ...sources(), uncovered }, refreshing);
    },
    /** Compare the slices that this start kept (`ids`) with the loaded packs. */
    async compare(ids) {
      const kept = datasets.filter(({ id }) => ids.has(id));
      if (!kept.length) return;
      const { datasetDrift } = await generation();
      for (const finding of await datasetDrift(state(), kept, sources())) report(finding, state());
    },
    async refreshApplied(snapshot, id) {
      if (!sources) throw datasetError(DATASET_ERRORS.sliceUnknown, 'This runtime has no startup datasets.');
      const { appliedDataset, refreshDataset } = await generation();
      return refreshDataset(snapshot, appliedDataset(snapshot, id, datasets), sources());
    },
    refreshRulesOn: (snapshot) =>
      refreshPackRules(snapshot, { libraries: libraries(), configured: preset, checks: STATE_ENTRY_CHECKS }),
    /** Forget the open findings of what was just refreshed. */
    settled(id) {
      findings = findings.filter(({ finding }) => (id === undefined ? !isRules(finding) : finding.dataset !== id));
    },
  };
}

const fail = (message, status, code) => Object.assign(new Error(message), { status, code });
const sliceId = (value) => {
  try {
    return decodeURIComponent(value);
  } catch {
    throw fail('Administration identifier has invalid URL encoding.', 400, 'INVALID_REQUEST');
  }
};

/**
 * `edit(run)` calls `run(snapshot)` in the host's change queue, saves the snapshot and resolves to the answer of `run`.
 * `readBody(req)` is the host's reader of a JSON object: a refresh takes no member, but refuses a body that is none.
 */
export function createPackStateRoutes({ csrf, json, edit, packState }) {
  const refreshed = async (res, id, run) => {
    let result;
    try {
      result = await edit(run);
    } catch (error) {
      if (error.code === DATASET_ERRORS.sliceUnknown) error.status ??= 404;
      else if (Object.values(DATASET_ERRORS).includes(error.code)) error.status ??= 422;
      throw error;
    }
    packState.settled(id);
    json(res, 200, { refreshed: result, ...packState.describe() });
    return true;
  };
  return async (req, res, url) => {
    const relative = ROUTE.exec(url.pathname)?.[1];
    if (!relative) return false;
    if (req.method === 'GET') {
      const { datasets, rules, drift } = packState.describe();
      if (relative === '/datasets') json(res, 200, { datasets, rules, drift });
      else if (relative === '/pack-rules') json(res, 200, { rules, drift: drift.filter(isRules) });
      else return false;
      return true;
    }
    if (req.method !== 'POST') return false;
    if (!sameToken(req.headers['x-sim-csrf'], csrf())) throw fail('Missing simulator CSRF token.', 403);
    const dataset = /^\/datasets\/([^/]+)\/refresh$/.exec(relative);
    if (dataset) {
      const id = sliceId(dataset[1]);
      return refreshed(res, id, (snapshot) => packState.refreshApplied(snapshot, id));
    }
    if (relative !== '/pack-rules/refresh') return false;
    return refreshed(res, undefined, (snapshot) => packState.refreshRulesOn(snapshot));
  };
}

// Rows are not needed to compare a state with its packs, and a large state would take long to read.
const COMPARED = [
  'settings',
  'simulator',
  'presets',
  'plugins',
  'permissions',
  'configuredPermissions',
  'datasetPermissions',
  'provenance',
];

export async function readPackState(stateFile, extraSections = []) {
  if (!stateFile) return null;
  try {
    return await readStateFile(stateFile, { sections: [...COMPARED, ...extraSections] });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

/**
 * The findings a start with this saved state would report, without starting or changing anything (preflight). A state
 * that would be refused gives one error. Without a file (or a `stateFile`) only the preset's own rules are checked.
 */
export async function savedStateFindings({
  stateFile,
  saved,
  preset,
  presetMode = 'always',
  library,
  mergesPresets,
  datasets = [],
  sources,
}) {
  const schema = sources?.metadata?.schema;
  const applying = Boolean(preset && presetMode === 'always');
  const collisions = async () => {
    if (!datasets.some(({ file }) => file)) return [];
    const [{ collisionFindings }, { lostColumnFindings }] = await Promise.all([
      import('./dataset-collisions.mjs'),
      import('./dataset-lost-columns.mjs'),
    ]);
    const start = { state: saved, libraries: [library, builtinPresets], preset, datasets };
    return [
      ...collisionFindings(start),
      ...lostColumnFindings({ ...start, kept: !applying, packs: sources?.packs ?? [] }),
    ];
  };
  const installed = (state) => {
    const { pack, rules } = preset ? presetRules(state, [library, builtinPresets], preset) : {};
    return rules && ruleFindings(rules, { packOf: () => pack, schema, mappings: state.mappings });
  };
  if (!saved) return [...(installed({}) ?? []), ...(await collisions())];
  const findings = [];
  const packState = createPackState({
    state: () => saved,
    library: () => library,
    preset,
    applying,
    mergesPresets,
    stateFile,
    datasets,
    sources: () => sources,
    schema: () => schema,
    diagnostic: (finding) => findings.push(finding),
  });
  try {
    saved = packState.prepare(saved).state;
  } catch (error) {
    if (error.code !== 'STATE_RULE_UNLOADABLE') throw error;
    return [{ code: error.code, severity: 'error', ...error.details, message: error.message }];
  }
  if (!applying) await packState.compare(new Set(saved.provenance?.datasetSlices));
  const replaced = applying ? installed(saved) : undefined;
  findings.push(...(await collisions()));
  const open = replaced ? [...packState.drift(), ...replaced] : packState.findings();
  return [...findings, ...open];
}
