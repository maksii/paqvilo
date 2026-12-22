import { assertDatasetPermissionWebsite } from './dataset-permissions.mjs';
import { DATASET_ERRORS, datasetError, nameList } from './dataset-error.mjs';

// Older checkpoints only have the ordered list. When a receipt also records the source,
// never let one pack silently claim the slice another pack already applied.
export function datasetApplied(state, item, portal) {
  if (!state.provenance?.datasetSlices?.includes(item.id)) return false;
  const source = state.provenance.datasetSliceDetails?.[item.id]?.packId;
  if (source && item.pack && source !== item.pack)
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

/** The fragment of one startup slice. `context` holds the imported portal and Solution metadata that presets() gets. */
export async function startupDataset(packs, item, { portal, metadata } = {}) {
  const pack = selectPack(packs, item);
  const { profile, seed, counts } = item;
  const args = { profile, seed, counts: structuredClone(counts), portal, metadata };
  if (namedSlice(pack, profile)) {
    const slice = pack.datasets[profile];
    const fragment = typeof slice === 'function' ? await slice.call(pack, args) : slice;
    return { packId: pack.id, fragment };
  }
  if (typeof pack.dataset !== 'function')
    throw datasetError(
      DATASET_ERRORS.sliceUnknown,
      `Data pack '${pack.id}' has no dataset slice ${requested(item)}. Available: ${offered(pack)}.`,
    );
  assertDatasetProfile(pack, profile);
  return { packId: pack.id, fragment: await pack.dataset(args) };
}
