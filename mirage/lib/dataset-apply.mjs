// simulator.applyDataset(dataset, options) on both hosts: a dataset that the caller holds, applied to the running state.
import { DATASET_ERRORS, datasetError, withCopyableFragment } from './dataset-error.mjs';
import { finishRecordSources } from './record-sources.mjs';
import { assertKnownOptions } from './known-options.mjs';
import { requiredArgument } from './required-argument.mjs';

const CALL = 'simulator.applyDataset(dataset, options)';
const MERGE_OPTIONS = ['pack', 'patchRows', 'groupMetadata', 'additivePermissions'];
// The name a replacing dataset without an id has where the name of a preset is shown.
const REPLACING = 'dataset';

/**
 * `merge(run)` calls `run(snapshot, sources)` in the change queue of the host, saves the snapshot and answers the result.
 * `replace(name, body)` applies `body` as the host applies the preset `name`. `presets()` are the names of all presets.
 */
export function datasetApplier({ merge, replace, presets }) {
  return async (dataset = requiredArgument(CALL, 'a dataset object'), options = {}) => {
    assertKnownOptions(CALL, options, ['id', 'replace', ...MERGE_OPTIONS]);
    const { replace: replacing = false, ...item } = options;
    if (typeof replacing !== 'boolean') throw new TypeError(`${CALL}: replace must be true or false.`);
    const generation = await import('./data-generation.mjs');
    if (!replacing) return merge((state, sources) => generation.mergeGivenDataset(state, dataset, item, sources));
    // A replacing dataset takes nothing over from existing rows and rules, so there is nothing these could decide.
    const ignored = MERGE_OPTIONS.filter((name) => options[name] !== undefined);
    if (ignored.length) throw new TypeError(`${CALL}: ${ignored.join(', ')} would have no effect with replace: true.`);
    const name = item.id ?? REPLACING;
    const given = finishRecordSources(dataset);
    generation.checkReplacingDataset(given);
    // Drift compares the version of an applied preset with its pack; this one has none.
    const { version: _version, ...body } = given; // NOSONAR: binding is excluded from the rest object
    if (body.base !== undefined)
      throw datasetError(
        DATASET_ERRORS.invalid,
        `${CALL}: a dataset with a base preset is merged. Apply the preset '${body.base}' first, then the dataset without replace.`,
      );
    if (typeof name !== 'string' || !name.trim() || presets().includes(name))
      throw datasetError(
        DATASET_ERRORS.conflict,
        `${CALL}: with replace, id must be a name that no preset has; apply a preset with applyPreset(name).`,
      );
    // A value that cannot be stored is named by its path before anything changes.
    withCopyableFragment(body, () => structuredClone(body));
    await replace(name, body);
    return {
      applied: true,
      tables: Object.fromEntries(
        Object.entries(body.tables ?? {}).map(([table, rows]) => [table, { added: rows.length }]),
      ),
      plugins: body.plugins?.length ?? 0,
      permissions: body.permissions?.length ?? 0,
      memberships: 0,
    };
  };
}
