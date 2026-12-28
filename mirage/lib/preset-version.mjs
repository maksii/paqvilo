// The version of a preset is a receipt (provenance.presetVersions, by preset ID): a kept state whose preset has another
// version in the loaded pack is reported until the preset is applied again or the state is reset. A preset without a
// version, in the state or in the pack, is not compared. mirage/docs/data-packs.md, "Changed packs and kept state".
import { presetBody, presetSource, presetTitle } from './pack-rules.mjs';

const versionOf = (body) => (['string', 'number'].includes(typeof body?.version) ? String(body.version) : null);

/**
 * The receipts that applying a preset with these tables leaves. A site replaces the whole data with it; a runtime without
 * a portal (`merges`) replaces only the tables that the preset has, so the rows of an earlier preset can stay.
 */
const remaining = (versions, tables, merges) =>
  Object.fromEntries(
    Object.entries(versions ?? {}).filter(
      ([, receipt]) => !tables || (merges && !receipt.tables?.every((name) => Object.hasOwn(tables, name))),
    ),
  );

/** Record the version of a preset that was just applied to `state`. */
export function recordPresetVersion(state, id, preset, libraries, { merges = false } = {}) {
  const provenance = { ...state.provenance };
  const presetVersions = remaining(provenance.presetVersions, preset.tables, merges);
  const version = versionOf(preset);
  delete presetVersions[id];
  if (version !== null) {
    presetVersions[id] = { pack: presetSource(state, libraries, id)?.pack ?? null, version };
    if (merges)
      presetVersions[id].tables = Object.keys(preset.tables ?? {}).filter((name) => preset.tables[name].length > 0);
  }
  delete provenance.presetVersions;
  if (Object.keys(presetVersions).length) provenance.presetVersions = presetVersions;
  if (state.provenance || provenance.presetVersions) state.provenance = provenance;
}

// A lazy preset that declares no version beside its loader is built to learn it, as its state recorded one.
function loadedVersion(state, libraries, id) {
  const declared = presetBody(state, libraries, id, { declaredOnly: true });
  if (!declared) throw new Error('no loaded data pack provides the preset');
  const version = versionOf(declared);
  return version === null && declared.generator ? versionOf(presetBody(state, libraries, id)) : version;
}

function versionFinding(state, libraries, id, { pack, version: stored }) {
  const preset = { preset: id, pack };
  let current;
  try {
    current = loadedVersion(state, libraries, id);
  } catch (error) {
    return {
      code: 'PRESET_VERSION_UNAVAILABLE',
      severity: 'warning',
      ...preset,
      stored,
      message: `The current version of ${presetTitle(preset)} could not be read: ${error.message}. The state keeps the stored data.`,
    };
  }
  if (current === null || current === stored) return null;
  return {
    code: 'PRESET_DRIFT',
    severity: 'warning',
    ...preset,
    stored,
    current,
    message:
      `The ${presetTitle(preset)} changed since it was applied to the kept state: stored version ${stored}, current version ${current}. ` +
      `The state keeps the stored data. To replace it, local changes included, apply the preset again (start once with --preset ${id} --preset-mode always) or reset the state.`,
  };
}

/** The findings of a kept state. A start that is `applying` the preset `configured` replaces what that preset replaces. */
export function presetVersionFindings(state, { libraries, configured, applying = false, merges = false }) {
  let versions = state?.provenance?.presetVersions;
  if (!versions || typeof versions !== 'object') return [];
  const applied = applying && presetBody(state, libraries, configured, { declaredOnly: true });
  // A generator is taken to make tables: it does not run for this.
  if (applied) versions = remaining(versions, applied.tables ?? (applied.generator && {}), merges);
  return Object.entries(versions)
    .filter(([id]) => !(applying && id === configured))
    .map(([id, receipt]) => versionFinding(state, libraries, id, receipt))
    .filter(Boolean);
}
