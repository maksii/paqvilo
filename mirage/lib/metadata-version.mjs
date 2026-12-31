import { bindStoreHook } from './store-hooks.mjs';
import { createHash } from 'node:crypto';
import { untrackedEntries } from './state-tracking.mjs';
import { countWork } from './work-counter.mjs';

// What the last answer for a mappings object read: { seq, names, values, digests, version }.
const answers = new WeakMap();
// The last answer of each store, which a mappings object without one of its own starts from.
const latest = new WeakMap();
// The writes of each store that changed a mapping where it is and logged no metadata write (mappingsChangedInPlace).
const unlogged = new WeakMap();
const emptyMappings = Object.freeze({});
const sourceEpoch = Symbol('metadata epoch');

/**
 * For a write that changes a mapping where it is and appends nothing to state.dataverse.metadataLog (the index status of
 * an alternate key, an imported table label), inside its transaction: the next read digests the mappings of `store` again.
 */
export function mappingsChangedInPlace(store) {
  unlogged.set(store, (unlogged.get(store) ?? 0) + 1);
}

// An organization binds its CSDL epoch so an evidenced version and its invalidation
// are shared by both HTTP APIs. Runtimes without a witness keep their old default.
export function bindGlobalMetadataEpoch(store, provider) {
  return bindStoreHook(store, sourceEpoch, provider);
}

const digestOf = (text) => createHash('sha256').update(text).digest('base64');
// A member that JSON leaves out (undefined) has no text.
const memberDigest = (value) => digestOf(JSON.stringify(value) ?? '');

/** The same names in the same order, and each member the same object or, with `digests`, one of the same JSON text. */
function sameMembers(known, pairs, digests = false) {
  if (known.names.length !== pairs.length) return false;
  for (let index = 0; index < pairs.length; index++) {
    const [name, value] = pairs[index];
    if (known.names[index] !== name) return false;
    if (known.values[index] === value) continue;
    if (!digests || memberDigest(value) !== known.digests[index]) return false;
  }
  return true;
}

/** The version of mappings that read as `known` did: nothing is digested whole. */
const carried = (known, seq, pairs) =>
  known?.seq === seq && sameMembers(known, pairs, true) ? { ...known, values: pairs.map(([, value]) => value) } : null;

/** The digest of the JSON text of the mappings, which is put together from the text of each member. */
function digested(store, seq, pairs) {
  countWork(store, 'mappingDigests', 1);
  const texts = pairs.map(([, value]) => JSON.stringify(value));
  const parts = [];
  for (const [index, [name]] of pairs.entries())
    if (texts[index] !== undefined) parts.push(`${JSON.stringify(name)}:${texts[index]}`);
  const digest = createHash('sha256')
    .update(`{${parts.join(',')}}`)
    .digest('hex');
  return {
    seq,
    names: pairs.map(([name]) => name),
    values: pairs.map(([, value]) => value),
    digests: texts.map((text) => digestOf(text ?? '')),
    version: String(Number.parseInt(digest.slice(0, 8), 16)),
  };
}

/**
 * Synthetic mapping version shared by both APIs: a digest of the JSON text of the mappings. It is kept while the
 * mappings read the same: the same names in the same order, each member the same object, and no metadata write logged
 * since (state.dataverse.metadataLog), because such a write changes a member where it is. The object that holds the
 * members is no part of that: a transaction that keeps its changes private works on another one (StateTracker.fork)
 * and makes it the state's when it commits, and a member that it took is a copy, which is compared by its text. So a
 * change is seen when a member is added, removed, replaced or moved, when a metadata write is logged and when a write
 * says that it logs none (mappingsChangedInPlace). The commit of a transaction that wrote the state where it is says so
 * for whatever code ran in it, when a mapping differs from the copy the transaction kept (DataStore#transact). Only a
 * member that is changed where it is outside every transaction reads as before.
 * Members are read without taking them from a transaction that tracks them (state-tracking.mjs).
 */
export function globalMetadataVersion(store) {
  const epoch = store[sourceEpoch]?.();
  if (epoch !== undefined) return epoch;
  if (store.observed?.webApiGlobalMetadataVersion != null) return store.observed.webApiGlobalMetadataVersion;
  const state = store.state,
    mappings = state.mappings ?? emptyMappings,
    // The metadata writes so far: the last one logged, and the number of those that log none.
    seq = `${state.dataverse?.metadataLog?.at(-1)?.seq ?? 0}.${unlogged.get(store) ?? 0}`,
    pairs = untrackedEntries(mappings);
  let answer = answers.get(mappings);
  if (answer?.seq !== seq || !sameMembers(answer, pairs)) {
    const last = latest.get(store);
    answer =
      carried(answer, seq, pairs) ??
      (last === answer ? null : carried(last, seq, pairs)) ??
      digested(store, seq, pairs);
    answers.set(mappings, answer);
  }
  latest.set(store, answer);
  return answer.version;
}
