// What one startup dataset added to a state (provenance.datasetSliceDetails[id]), so that a later start can tell
// whether the pack still answers the same dataset, and a refresh can take back exactly what the dataset brought.
import { isDeepStrictEqual } from 'node:util';
import { isDatasetPermission } from './dataset-permissions.mjs';
import { configuredRules } from './permission-source.mjs';

const OPTIONS = { profile: null, seed: null, counts: {}, patchRows: false, groupMetadata: 'existing' };
/** The options that decide what a dataset contains, as recorded and compared; a default says nothing. */
export const sliceOptions = (item) =>
  Object.fromEntries(
    Object.entries(OPTIONS)
      .filter(([key, initial]) => item[key] !== undefined && !isDeepStrictEqual(item[key], initial))
      .map(([key]) => [key, structuredClone(item[key])]),
  );

export const roleKey = ({ contactId, roleId }) => `${contactId}:${roleId}`.replace(/[{}]/g, '').toLowerCase();
const subgroups = (group) => (group.subgroups ?? []).map(({ id }) => `${group.id}/${id}`);

// The IDs of everything a dataset can add besides rows and rules.
function contents(state) {
  const catalog = state.personaCatalog ?? {};
  const ids = (entries, field = 'id') => (entries ?? []).map((entry) => entry[field]);
  return {
    mappings: Object.keys(state.mappings ?? {}),
    permissions: ids(configuredRules(state).filter((rule) => rule.id && !isDatasetPermission(rule))),
    contactRoles: (state.simulator?.contactRoles ?? []).map(roleKey),
    groups: ids(catalog.groups),
    subgroups: (catalog.groups ?? []).flatMap(subgroups),
    personas: ids(catalog.personas, 'key'),
    contexts: ids(catalog.contexts),
    scenarios: ids(catalog.scenarios),
  };
}

/** Records the additions of one merge into `state`; `row` is called for each row it adds. */
export function sliceRecorder(state) {
  const before = contents(state);
  const rows = {};
  return {
    row(table, key) {
      rows[table] ??= [];
      rows[table].push(key);
    },
    /** The keys of the rows added to a table so far. */
    keys: (table) => new Set(rows[table]),
    additions(result) {
      const added = Object.entries(contents(result)).map(([section, ids]) => {
        const earlier = new Set(before[section]);
        return [section, ids.filter((id) => !earlier.has(id))];
      });
      return {
        // One string for each table: a list of many thousand short strings costs far more in every state copy.
        rows: Object.fromEntries(Object.entries(rows).map(([table, keys]) => [table, keys.join('\n')])),
        ...Object.fromEntries(added.filter(([, ids]) => ids.length)),
      };
    },
  };
}

/** The recorded row keys by table, or null for a receipt of an earlier toolkit. */
export const sliceRows = (receipt) =>
  receipt?.added
    ? new Map(Object.entries(receipt.added.rows).map(([table, keys]) => [table, new Set(keys.split('\n'))]))
    : null;

const versionText = (version) => (version === undefined || version === null ? 'none' : String(version));
const optionText = (options) => JSON.stringify(options ?? {});

/**
 * The drift of one applied dataset, or null. `current` is its version in the loaded pack (undefined when unknown) and
 * `options` the options of the startup profile. An older receipt has no options and is compared by version only.
 */
export function sliceDrift(id, receipt, { version, options }) {
  const stored = receipt.version ?? receipt.provenance?.version;
  const changes = [];
  if (stored !== undefined && version !== undefined && String(stored) !== String(version)) changes.push('version');
  if (receipt.options && options && !isDeepStrictEqual(receipt.options, options)) changes.push('options');
  if (!changes.length) return null;
  const parts = [];
  if (changes.includes('version'))
    parts.push(`stored version ${versionText(stored)}, current version ${versionText(version)}`);
  if (changes.includes('options'))
    parts.push(`stored options ${optionText(receipt.options)}, current options ${optionText(options)}`);
  return {
    code: 'DATASET_DRIFT',
    severity: 'warning',
    dataset: id,
    pack: receipt.packId ?? null,
    changes,
    stored: versionText(stored),
    current: versionText(version ?? stored),
    ...(changes.includes('options') ? { storedOptions: receipt.options, currentOptions: options } : {}),
    message:
      `Dataset '${id}' of data pack '${receipt.packId}' changed since it was applied to the kept state: ${parts.join('; ')}. ` +
      `The state keeps the stored data. Start with --refresh-dataset ${id} to replace it.`,
  };
}
