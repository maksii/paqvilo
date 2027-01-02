// What one startup dataset added to a state (provenance.datasetSliceDetails[id]), so that a later start can tell
// whether the pack still answers the same dataset, and a refresh can take back exactly what the dataset brought.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { rowVersionFloor } from './record-tables.mjs';

const OPTIONS = {
  profile: null,
  seed: null,
  counts: {},
  patchRows: false,
  groupMetadata: 'existing',
  temporary: false,
};
/** A file can set its own patchRows, so both true and false are profile overrides. */
export const sliceOptions = (item) =>
  Object.fromEntries(
    Object.entries(item.file ? { ...OPTIONS, patchRows: undefined } : OPTIONS)
      .filter(([key, initial]) => item[key] !== undefined && !isDeepStrictEqual(item[key], initial))
      .map(([key]) => [key, structuredClone(item[key])]),
  );

// What a pack gets to make a dataset. Mirage does not know them for one that a caller holds.
const GENERATED_FROM = new Set(['profile', 'seed', 'counts']);
/** The parts of a receipt that the merge knows before. `given` says that the caller held the dataset, and no pack made it. */
export const sliceReceipt = (version, item, given = false) => ({
  ...(version === undefined ? {} : { version }),
  options: sliceOptions(item),
  ...(given ? { given } : {}),
});

export const roleKey = ({ contactId, roleId }) => `${contactId}:${roleId}`.replace(/[{}]/g, '').toLowerCase();
export const ruleDigest = (rule) => createHash('sha256').update(JSON.stringify(rule)).digest('hex').slice(0, 16);

/**
 * Notes in the receipt of a temporary slice what tells its rows and rules from ones that changed since: every later write
 * of a row gets a higher version than the state has now.
 */
export function markTemporary(state, id) {
  const receipt = state.provenance.datasetSliceDetails[id];
  const ids = new Set(receipt.pluginIds);
  const rules = (state.plugins ?? []).filter((rule) => ids.has(rule.id)).map((rule) => [rule.id, ruleDigest(rule)]);
  receipt.asApplied = { rowVersion: state.rowVersion ?? 0, rules: Object.fromEntries(rules) };
}

/** What changed since the slice was applied. `sameDates(table, row)`: only the moves of record dates wrote the row. */
export const changedSince = ({ asApplied: { rowVersion, rowVersions, rules } }, sameDates = () => false) => ({
  row: (table, key, row) =>
    !isVersionKnown({ rowVersion, rowVersions }, table, key, row.versionnumber) && !sameDates(table, row),
  rule: (rule) => rules[rule.id] !== ruleDigest(rule),
});

// Since the slice was applied, no person wrote a row with this version.
const isVersionKnown = ({ rowVersion, rowVersions }, table, key, version) =>
  version != null && (rowVersionFloor(version) <= rowVersion || rowVersions?.[`${table}\n${key}`] === version);

/**
 * For changes of other datasets, which are no change by a person: answers a function that notes the version `next` which they
 * gave a row of a temporary dataset.
 */
export function versionNotes(state) {
  const temporary = Object.values(state.provenance?.datasetSliceDetails ?? {}).filter(({ asApplied }) => asApplied);
  for (const receipt of temporary)
    receipt.asApplied = { ...receipt.asApplied, rowVersions: { ...receipt.asApplied.rowVersions } };
  return ({ table, key, version, next }) => {
    for (const { asApplied, added } of temporary)
      if (Object.hasOwn(added.supplied, table) && isVersionKnown(asApplied, table, key, version))
        asApplied.rowVersions[`${table}\n${key}`] = next;
  };
}

const versionText = (version) => (version === undefined || version === null ? 'none' : String(version));
const optionText = (options) => JSON.stringify(options ?? {});

/**
 * The drift of one applied dataset, or null. `version` is the one in the loaded pack (undefined when unknown) and `options`
 * are those of the startup profile.
 */
export function sliceDrift(id, receipt, { version, options }) {
  const stored = receipt.version;
  const changes = [];
  if (stored !== undefined && version !== undefined && String(stored) !== String(version)) changes.push('version');
  const known = (given) => Object.entries(given ?? {}).filter(([key]) => !receipt.given || !GENERATED_FROM.has(key));
  const isSame = isDeepStrictEqual(Object.fromEntries(known(receipt.options)), Object.fromEntries(known(options)));
  if (!isSame) changes.push('options');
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
