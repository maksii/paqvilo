import { assertDatasetPermissionWebsite } from './dataset-permissions.mjs';
import { DATASET_ERRORS, datasetError, nameList } from './dataset-error.mjs';
import { FILE_PACK, readDatasetFile } from './dataset-file.mjs';
import { flattenRows } from './flat-text.mjs';
import { recordSources } from './record-sources.mjs';

// Never let one pack silently claim the slice another pack already applied.
export function datasetApplied(state, item, portal) {
  if (!state.provenance?.datasetSlices?.includes(item.id)) return false;
  const source = state.provenance.datasetSliceDetails[item.id].packId;
  const pack = item.file ? FILE_PACK : item.pack;
  if (pack && source !== pack)
    throw datasetError(
      DATASET_ERRORS.conflict,
      'Dataset ' + item.id + ' already came from pack ' + source + '. Use a distinct slice ID.',
    );
  assertDatasetPermissionWebsite(state, item, portal);
  return true;
}

// Look up a named slice only in explicitly registered packs. Discovery must never run several
// generators to see which one accepts an ID. An explicit pack always constrains the search.
function namedSlice(pack, profile) {
  const datasets = Object.getOwnPropertyDescriptor(pack, 'datasets')?.value;
  return datasets && Object.hasOwn(datasets, profile);
}

// What a pack offers: its named slices, and the profiles of dataset() (any name when it lists none).
const slicesOf = (pack) => Object.keys(Object.getOwnPropertyDescriptor(pack, 'datasets')?.value ?? {});
const profilesOf = (pack) => (typeof pack.dataset === 'function' ? Object.keys(pack.profiles ?? {}) : []);
const offered = (pack) => {
  const profiles = profilesOf(pack);
  return `slices: ${nameList(slicesOf(pack))}` + (profiles.length ? `; dataset profiles: ${profiles.join(', ')}` : '');
};
// "dataset 'items'", and the profile it selects when that is another name.
const requested = ({ id, profile }) => `'${id}'` + (profile === id ? '' : ` (profile '${profile}')`);

function namedPack(packs, item) {
  const pack = packs.find((candidate) => candidate.id === item.pack);
  if (pack) return pack;
  throw datasetError(
    DATASET_ERRORS.packUnknown,
    `Dataset ${requested(item)} names the data pack '${item.pack}', which is not registered for this site. Registered packs: ${nameList(packs.map((entry) => entry.id))}.`,
  );
}

function selectPack(packs, item) {
  const { pack, profile } = item;
  if (pack) return namedPack(packs, item);
  const declared = packs.filter(
    (entry) =>
      namedSlice(entry, profile) ||
      (typeof entry.dataset === 'function' && Object.hasOwn(entry.profiles ?? {}, profile)),
  );
  const candidates = declared.length
    ? declared
    : packs.filter((entry) => typeof entry.dataset === 'function' && !entry.profiles);
  if (!candidates.length) {
    const available = packs.map((entry) => `${entry.id} (${offered(entry)})`).join('; ') || 'no registered packs';
    throw datasetError(
      DATASET_ERRORS.sliceUnknown,
      `No registered data pack provides dataset ${requested(item)}. Available: ${available}.`,
    );
  }
  if (candidates.length > 1)
    throw datasetError(
      DATASET_ERRORS.ambiguous,
      `Multiple data packs provide dataset ${requested(item)}: ${nameList(candidates.map((entry) => entry.id))}. Specify its pack in the startup profile.`,
    );
  return candidates[0];
}

/** Refuse a dataset() profile that the pack's `profiles` do not list. */
export function assertDatasetProfile(pack, profile) {
  if (pack.profiles && !Object.hasOwn(pack.profiles, profile))
    throw datasetError(
      DATASET_ERRORS.profileUnknown,
      `Data pack '${pack.id}' has no dataset profile '${profile}'. Available: ${offered(pack)}.`,
    );
}

/**
 * The fragment of one startup slice. `context` holds the imported portal and Solution metadata that presets() gets, and
 * `records`, the row streams of the runtime's store (state-storage.md, paged record storage); without a store they are arrays.
 * `version` is the one the pack declares beside its function, else the fragment's `provenance.version`; without either the
 * result has none.
 */
export async function startupDataset(packs, item, { portal, metadata, records = recordSources() } = {}) {
  const { pack, slice, version } = findDataset(packs, item);
  const { profile, seed, counts } = item;
  const args = { profile, seed, counts: structuredClone(counts), portal, metadata, records };
  let fragment = slice;
  if (slice === undefined) fragment = await pack.dataset(args);
  else if (typeof slice === 'function') fragment = await slice.call(pack, args);
  flattenRows(fragment?.tables);
  const current = version ?? fragment?.provenance?.version;
  return { packId: pack.id, fragment, ...(current === undefined ? {} : { version: current }) };
}

// The pack and the named slice of an item (undefined for a dataset() profile), without running either.
function findDataset(packs, item) {
  if (item.file) return { pack: { id: FILE_PACK }, ...readDatasetFile(item) };
  const pack = selectPack(packs, item);
  const { profile } = item;
  if (namedSlice(pack, profile)) {
    const slice = pack.datasets[profile];
    return { pack, slice, version: typeof slice === 'function' ? slice.version : slice.provenance?.version };
  }
  if (typeof pack.dataset !== 'function')
    throw datasetError(
      DATASET_ERRORS.sliceUnknown,
      `Data pack '${pack.id}' has no dataset slice ${requested(item)}. Available: ${offered(pack)}.`,
    );
  assertDatasetProfile(pack, profile);
  return { pack, version: Object.hasOwn(pack.profiles ?? {}, profile) ? pack.profiles[profile]?.version : undefined };
}

/** The fragment of a startup slice that is declared as data, or null for one that only a function of the pack makes. */
export function declaredDataset(packs, item) {
  const { slice } = findDataset(packs, item);
  return slice === undefined || typeof slice === 'function' ? null : slice;
}

/** The version of a slice in the loaded pack. The function runs only when the pack declares no version beside it. */
export async function datasetVersion(packs, item, context) {
  return findDataset(packs, item).version ?? (await startupDataset(packs, item, context)).version;
}
