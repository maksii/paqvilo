import { assertDatasetPermissionWebsite } from './dataset-permissions.mjs';

// Older checkpoints only have the ordered list. When a receipt also records the source,
// never let one pack silently claim the slice another pack already applied.
export function datasetApplied(state, item, portal) {
  if (!state.provenance?.datasetSlices?.includes(item.id)) return false;
  const source = state.provenance.datasetSliceDetails?.[item.id]?.packId;
  if (source && item.pack && source !== item.pack)
    throw new Error('Dataset ' + item.id + ' already came from pack ' + source + '. Use a distinct slice ID.');
  assertDatasetPermissionWebsite(state, item, portal);
  return true;
}

// Look up a named slice only in explicitly registered packs. Discovery must never run several
// generators to see which one accepts an ID. An explicit pack always constrains the search.
function namedSlice(pack, profile) {
  const datasets = Object.getOwnPropertyDescriptor(pack, 'datasets')?.value;
  return datasets && Object.hasOwn(datasets, profile);
}

function selectPack(packs, { id, pack, profile }) {
  if (pack) return packs.find((candidate) => candidate.id === pack);
  const declared = packs.filter(
    (entry) =>
      namedSlice(entry, profile) ||
      (typeof entry.dataset === 'function' && Object.hasOwn(entry.profiles ?? {}, profile)),
  );
  const candidates = declared.length
    ? declared
    : packs.filter((entry) => typeof entry.dataset === 'function' && !entry.profiles);
  if (!candidates.length) throw new Error("No registered data pack provides dataset '" + id + "'.");
  if (candidates.length > 1)
    throw new Error("Multiple data packs provide dataset '" + id + "'. Specify its pack in the startup profile.");
  return candidates[0];
}

export async function startupDataset(packs, item) {
  const pack = selectPack(packs, item);
  const { profile, seed, counts } = item;
  const args = { profile, seed, counts: structuredClone(counts) };
  if (pack && namedSlice(pack, profile)) {
    const slice = pack.datasets[profile];
    const fragment = typeof slice === 'function' ? await slice.call(pack, args) : slice;
    return { packId: pack.id, fragment };
  }
  if (typeof pack?.dataset !== 'function')
    throw new Error("Missing dataset generator for data pack '" + item.pack + "'.");
  if (pack.profiles && !Object.hasOwn(pack.profiles, profile))
    throw new Error("Data pack '" + pack.id + "' has no profile '" + profile + "'.");
  return { packId: pack.id, fragment: await pack.dataset(args) };
}
