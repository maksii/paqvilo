import { bindStoreHook } from './store-hooks.mjs';
import { createHash } from 'node:crypto';
import { untrackedEntries, untrackedMember } from './state-tracking.mjs';
import { countWork } from './work-counter.mjs';

// What the last answer for a mappings object read: { seq, names, values, digests, version }.
const answers = new WeakMap();
// The last answer of each store, which a mappings object without one of its own starts from.
const latest = new WeakMap();
// The writes of each store that changed a mapping where it is and logged no metadata write (mappingsChangedInPlace),
// and the rollbacks after which no version is kept (mappingsRestoredInPlace, DataStore#transact).
const unlogged = new WeakMap();
// How often the version of any store came to know a member of its mappings by another object than before: a copy with
// the same text, or the members of mappings it digested whole (mappingsClock).
let clock = 0;
// What the clock read when the version of each store last came to know a member so, and when it last digested the
// mappings whole.
const adoptedAt = new WeakMap();
const digestedAt = new WeakMap();
const emptyMappings = Object.freeze({});
const sourceEpoch = Symbol('metadata epoch');

/**
 * For a write that changes a mapping where it is and appends nothing to state.dataverse.metadataLog (the index status of
 * an alternate key, an imported table label), inside its transaction: the next read digests the mappings of `store` again.
 */
export function mappingsChangedInPlace(store) {
  unlogged.set(store, (unlogged.get(store) ?? 0) + 1);
}

/**
 * A point in time for mappingsDigestedSince and mappingsAdoptedSince: a number that grows whenever the version of any
 * store comes to know a member of its mappings by another object than before. While it reads the same, no store did.
 */
export const mappingsClock = () => clock;

/** Whether the mappings of `store` were digested whole since `time` (mappingsClock). */
export const mappingsDigestedSince = (store, time) => (digestedAt.get(store) ?? 0) > time;

/**
 * Whether the version of `store` came to know a member of the mappings by another object since `time` (mappingsClock):
 * a copy with the same text, or the members of mappings it digested whole. The copies that a transaction on a private
 * copy of the state takes are objects that no version knows before the transaction began.
 */
export const mappingsAdoptedSince = (store, time) => (adoptedAt.get(store) ?? 0) > time;

/**
 * For a rollback that put mappings back where they are (the savepoint of an SDK call), with `time`, what mappingsClock
 * gave before the writes it took back. A version digested since then may be the one of what those writes made: its
 * members are the same objects with what they held before, and the sequence of a logged metadata write that was taken
 * back is the one the next metadata write gets. The next read then digests the mappings again. A version that was kept
 * or carried over since then is the one of the mappings as they were before those writes.
 */
export function mappingsRestoredInPlace(store, time) {
  if (mappingsDigestedSince(store, time)) mappingsChangedInPlace(store);
}

/**
 * For the commit of a transaction, with the mappings it leaves and `names`, those of them that its code could change
 * where they are after the version was read in it: a Set, or null for all. The version knows such a member as it read
 * then, by the object that the member still is. When one of them reads differently now, the next read digests the
 * mappings again. A member that the version does not know by this object costs nothing here: the next read compares
 * it by its text.
 */
export function mappingsCommitted(store, mappings, names = null) {
  if (names?.size === 0) return;
  const own = answers.get(mappings),
    last = latest.get(store);
  for (const answer of own === last ? [own] : [own, last]) {
    if (!answer) continue;
    for (let index = 0; index < answer.names.length; index++) {
      const name = answer.names[index];
      if (names && !names.has(name)) continue;
      const value = untrackedMember(mappings, name);
      if (answer.values[index] !== value || memberDigest(value) === answer.digests[index]) continue;
      mappingsChangedInPlace(store);
      return;
    }
  }
}

// An organization binds its CSDL epoch so an evidenced version and its invalidation
// are shared by both HTTP APIs. Runtimes without a witness keep their old default.
export function bindGlobalMetadataEpoch(store, provider) {
  return bindStoreHook(store, sourceEpoch, provider);
}

const digestOf = (text) => createHash('sha256').update(text).digest('base64');
// A member that JSON leaves out (undefined) has no text.
const memberDigest = (value) => digestOf(JSON.stringify(value) ?? '');

/** The same names in the same order, and each member the same object. */
function sameMembers(known, pairs) {
  if (known.names.length !== pairs.length) return false;
  for (let index = 0; index < pairs.length; index++) {
    const [name, value] = pairs[index];
    if (known.names[index] !== name || known.values[index] !== value) return false;
  }
  return true;
}

/**
 * The version of mappings that read as `known` did, each member the same object or one of the same JSON text: nothing
 * is digested whole.
 */
function carried(store, known, seq, pairs) {
  if (known?.seq !== seq || known.names.length !== pairs.length) return null;
  const values = new Array(pairs.length);
  let copies = false;
  for (let index = 0; index < pairs.length; index++) {
    const [name, value] = pairs[index];
    if (known.names[index] !== name) return null;
    if (known.values[index] !== value) {
      if (memberDigest(value) !== known.digests[index]) return null;
      copies = true;
    }
    values[index] = value;
  }
  if (copies) adoptedAt.set(store, ++clock);
  return { ...known, values };
}

/** The digest of the JSON text of the mappings, which is put together from the text of each member. */
function digested(store, seq, pairs) {
  countWork(store, 'mappingDigests', 1);
  digestedAt.set(store, ++clock);
  adoptedAt.set(store, clock);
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
 * and makes it the state's when it commits, and a member that it took is a copy, which is compared by its text.
 *
 * Seen at the next read: a member that is added, removed, replaced or moved, a metadata write that is logged, and a
 * write that says that it logs none (mappingsChangedInPlace).
 *
 * Seen after the commit of its transaction, for whatever code ran in it: a member that is changed where it is and
 * neither logged nor said (DataStore#transact). A transaction that wrote the state where it is says so when a mapping
 * differs from the copy it kept, and compares the mappings with what was digested while it ran, so a write that was
 * logged or said, read and then taken back without a word leaves no version (mappingsCommitted). A transaction on a
 * private copy has the copies it took compared with what a read in it met. A stage of the start of an unpublished
 * store says so always. A rollback that puts the mappings back where they are says so when the mappings were digested
 * after a write it took back (mappingsRestoredInPlace), and a failed transaction when the committed state is without
 * a logged metadata write that the transaction saw, whose sequence the next one gets.
 *
 * Not seen: a member that is changed where it is and neither logged nor said, outside every transaction; and inside
 * one, until its commit, by a read that knows the member by that object: any member in a transaction that writes the
 * state where it is, and in a transaction on a private copy a copy that an earlier read of the same transaction met.
 *
 * Members are read without taking them from a transaction that tracks them (state-tracking.mjs).
 */
export function globalMetadataVersion(store) {
  const epoch = store[sourceEpoch]?.();
  if (epoch !== undefined) return epoch;
  if (store.observed?.webApiGlobalMetadataVersion != null) return store.observed.webApiGlobalMetadataVersion;
  const state = store.state,
    mappings = state.mappings ?? emptyMappings,
    // The metadata writes so far: the last one logged, and the number of those that log none and of such rollbacks.
    seq = `${untrackedMember(state.dataverse, 'metadataLog')?.at(-1)?.seq ?? 0}.${unlogged.get(store) ?? 0}`,
    pairs = untrackedEntries(mappings);
  let answer = answers.get(mappings);
  if (answer?.seq !== seq || !sameMembers(answer, pairs)) {
    const last = latest.get(store);
    answer =
      carried(store, answer, seq, pairs) ??
      (last === answer ? null : carried(store, last, seq, pairs)) ??
      digested(store, seq, pairs);
    answers.set(mappings, answer);
  }
  latest.set(store, answer);
  return answer.version;
}
