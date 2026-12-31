/**
 * Copy-on-handout rollback backups of a store's state (DataStore#transact).
 *
 * A transaction whose callback may write anything used to copy the whole state first. The state is mostly
 * tables and table metadata (`state.tables`, `state.mappings`), and a transaction reaches few of them. While
 * such a transaction runs, the members of those two containers are accessor properties: the first time a
 * member is handed out (read or replaced) since the transaction began, every open backup that does not hold
 * it yet receives a copy of it, taken before the caller can change it. A backup opened later first copies the
 * members already handed out, because references to them may be held. A member never handed out cannot have
 * changed, so a backup shares it with the live state instead of copying it.
 *
 * What this relies on: a member is changed only through a reference obtained from the container after the
 * transaction began, or through the store's row operations (which hand the table out first). A row, table or
 * mapping changed in place through a reference kept from before the transaction is not seen. So only a transaction
 * that asks for it (`tracked`) or journals its rows is tracked; any other still copies the whole state first.
 *
 * The containers are plain data again as soon as the transaction's callback and commit stagers finished, so
 * persistence never meets an accessor. A fork (StateTracker.fork) is the working copy of an isolated transaction: its
 * members are the ones of the committed state until the transaction takes them, and are copied then. While a transaction
 * waits and others read, a PartView shows them the state it began on. Code that walks a whole graph meanwhile (clone, compare, digest) reads
 * through `untracked`, which neither hands members out nor meets accessors.
 */

import { types } from 'node:util';

/**
 * Self-check for tests: with `verify` set, every tracker also keeps whole copies (of the state when it starts, and
 * when each backup opens) and, when it is released, fails unless every member never handed out is unchanged and
 * every backup equals its whole copy. It costs what the tracking saves, so nothing enables it outside tests.
 */
export const stateTrackingChecks = { verify: false };

// Installed containers only: container -> Tracked.
const trackedContainers = new WeakMap();
let installed = 0;

const define = (target, key, value) =>
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });

const plainContainer = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/**
 * A member replaced before it was ever handed out: each open backup that shares the replaced value keeps it, unchanged
 * since nothing handed it out.
 */
function keepReplaced(tracked, name) {
  const parts = [...tracked.parts].filter((part) => part.names.has(name) && !part.copies.has(name)),
    previous = parts.length ? tracked.kept(name) : undefined;
  for (const part of parts) part.copies.set(name, previous);
}

/** One container (`state.tables` or `state.mappings`) while its members are accessors. */
class Tracked {
  /**
   * `foreign`: the members belong to another state object (a fork), so the first handout replaces one with a private
   * copy. `source` is that object's view when it is one itself (PartView): what a member holds is then asked there.
   */
  constructor(container, { clone, count, foreign = false, source = null }) {
    this.foreign = foreign ? new Set(Object.keys(container)) : null;
    this.source = source;
    this.views = new Set();
    this.container = container;
    this.clone = clone;
    this.count = count;
    // The current value of every member that is, or was, an accessor. A deleted member keeps its last value: an
    // open backup may still share it.
    this.values = new Map();
    this.getters = new Map();
    this.handed = new Set();
    this.parts = new Set();
    // What the other state holds for each member this fork took. The fork works on its copy: a row operation is never
    // given the other state's member (StateTracker#reach), and that member never changes (stateTrackingChecks).
    this.originals = foreign ? new Map() : null;
  }
  /** False when members cannot be tracked independently: the container is then copied as a whole. */
  install() {
    const names = Object.keys(this.container);
    const seen = new Set();
    for (const name of names) {
      const descriptor = Object.getOwnPropertyDescriptor(this.container, name);
      if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.writable || !descriptor.configurable)
        return false;
      // A write through one name would also change the table or mapping shared under the other name.
      const member = descriptor.value;
      if (member && typeof member === 'object') {
        if (seen.has(member)) return false;
        seen.add(member);
      }
    }
    for (const name of names) this.accessor(name, this.container[name]);
    trackedContainers.set(this.container, this);
    installed += 1;
    return true;
  }
  /** The value of a member that is, or was, an accessor. */
  value(name) {
    return this.source && this.foreign.has(name) ? this.source.current(name) : this.values.get(name);
  }
  /** The value of a member nothing took yet, to keep: one that belongs to a waiting transaction is settled first. */
  kept(name) {
    return this.source && this.foreign.has(name) ? this.source.container[name] : this.values.get(name);
  }
  accessor(name, value) {
    this.values.set(name, value);
    let get = this.getters.get(name);
    if (!get) {
      get = () => {
        if (!this.handed.has(name)) this.hand(name);
        return this.values.get(name);
      };
      this.getters.set(name, get);
    }
    Object.defineProperty(this.container, name, {
      enumerable: true,
      configurable: true,
      get,
      set: (value) => {
        if (!this.handed.has(name)) {
          keepReplaced(this, name);
          this.taken(name);
        }
        this.values.set(name, value);
      },
    });
  }
  taken(name) {
    if (this.originals && this.foreign.has(name)) this.originals.set(name, this.value(name));
    this.handed.add(name);
    this.foreign?.delete(name);
  }
  /** The first handout of a member: every open backup without it receives one shared copy. */
  hand(name) {
    if (this.foreign?.has(name)) {
      // The other state's member stays what it was, so every backup keeps that one.
      keepReplaced(this, name);
      const copy = this.copy(this.value(name));
      this.taken(name);
      this.values.set(name, copy);
      return;
    }
    this.taken(name);
    let copy;
    for (const part of this.parts) {
      if (part.copies.has(name) || !part.names.has(name)) continue;
      copy ??= this.copy(this.values.get(name));
      part.copies.set(name, copy);
    }
  }
  copy(value) {
    this.count?.(value);
    return this.clone(value);
  }
  /**
   * Members assigned as new properties (a table created by `tables.x = []`, or deleted and assigned again) are plain
   * data until this adopts them. Such a member counts as handed out: it was read and written without the accessor.
   * A backup that shared the replaced value keeps that value, unchanged since nothing handed it out.
   */
  sync() {
    for (const name of Object.keys(this.container)) {
      const descriptor = Object.getOwnPropertyDescriptor(this.container, name);
      if (descriptor.get && descriptor.get === this.getters.get(name)) continue;
      if (!Object.hasOwn(descriptor, 'value')) continue; // a foreign accessor: read through it, never copied lazily
      if (this.values.has(name) && !this.handed.has(name)) keepReplaced(this, name);
      this.taken(name);
      if (descriptor.configurable && descriptor.writable) this.accessor(name, descriptor.value);
      else this.values.set(name, descriptor.value);
    }
  }
  /** The current value of a member, without handing it out. */
  current(name) {
    const descriptor = Object.getOwnPropertyDescriptor(this.container, name);
    if (!descriptor) return undefined;
    if (descriptor.get && descriptor.get === this.getters.get(name)) return this.value(name);
    return Object.hasOwn(descriptor, 'value') ? descriptor.value : this.container[name];
  }
  /**
   * Puts `value` back as the member `name` that was removed (`delete`) before it was ever handed out: every open backup
   * still shares that object, so it is an accessor again and its first handout copies it. Assigned as plain data it would
   * be read and changed without a handout, and adopted as handed out with the backups keeping the live object (sync).
   * False, and nothing is put back, when `value` is not that member or this is a fork.
   */
  putBack(name, value) {
    if (this.foreign || this.handed.has(name) || !this.values.has(name) || this.values.get(name) !== value)
      return false;
    this.accessor(name, value);
    return true;
  }
  /** The names of the members that may differ from when the tracking began: handed out, replaced, added or removed. */
  reached() {
    const keys = Object.keys(this.container);
    // A member added without the accessor is the last key until another one is, and without one the same number of keys
    // means that none is gone: then only what was handed out can differ.
    if (keys.length === this.values.size && (!keys.length || this.intact(keys.at(-1)))) return this.handed;
    const names = new Set(this.handed);
    let kept = 0;
    for (const name of keys) {
      if (!this.intact(name)) names.add(name);
      if (this.values.has(name)) kept++;
    }
    if (kept < this.values.size)
      for (const name of this.values.keys()) if (!Object.hasOwn(this.container, name)) names.add(name);
    return names;
  }
  /** Whether a member of the container is still the accessor this tracking installed. */
  intact(name) {
    const get = Object.getOwnPropertyDescriptor(this.container, name)?.get;
    return get !== undefined && get === this.getters.get(name);
  }
  /** A plain object of the current members, without handing any out. */
  plain() {
    return plainMembers(this);
  }
  /** Opens a backup of this container as it is now. */
  part() {
    this.sync();
    const keys = Object.keys(this.container),
      part = { tracked: this, keys, names: new Set(keys), copies: new Map(), shared: null };
    for (const name of keys) if (this.handed.has(name)) part.copies.set(name, this.copy(this.values.get(name)));
    this.parts.add(part);
    return part;
  }
  /** Ends the tracking: open backups keep what they share, and the members are plain data again. */
  release() {
    const lazy = this.source ? [...this.foreign].filter((name) => this.source.shares(name)) : [];
    for (const part of this.parts) {
      part.shared = new Map();
      for (const name of part.keys) if (!part.copies.has(name)) part.shared.set(name, this.value(name));
      if (lazy.length) part.source = { view: this.source, names: new Set(lazy) };
    }
    this.parts.clear();
    for (const name of Object.keys(this.container)) {
      const descriptor = Object.getOwnPropertyDescriptor(this.container, name);
      if (descriptor.get && descriptor.get === this.getters.get(name)) define(this.container, name, this.value(name));
    }
    trackedContainers.delete(this.container);
    installed -= 1;
    // What this fork never took still belongs to the transaction that waits for it.
    const open = lazy.filter((name) => Object.hasOwn(this.container, name));
    if (open.length) this.source.share(this.container, open);
    for (const view of this.views) view.release();
    this.views.clear();
  }
}

/**
 * A container that shows what a backup part recorded, for other readers while the transaction goes on. A member the
 * transaction has not reached is copied for the part when a reader takes it, so a later write of the transaction stays
 * private. Readers never change a member: a transaction beside the waiting one works on a fork of this state.
 */
class PartView {
  constructor(part, container) {
    this.part = part;
    this.container = container;
    trackedContainers.set(container, this);
    installed += 1;
    part.tracked.views.add(this);
  }
  /** Makes `names` of `container` show the part's members (all of them, or what a fork of this view never took). */
  static show(part, container, names) {
    if (part.shared !== null) {
      for (const name of names) define(container, name, partValue(part, name).value);
      return container;
    }
    new PartView(part, container).open(names);
    return container;
  }
  open(names) {
    const { part, container } = this;
    for (const name of names)
      Object.defineProperty(container, name, {
        enumerable: true,
        configurable: true,
        get: () => {
          if (part.shared === null && !part.copies.has(name)) part.tracked.hand(name);
          return partValue(part, name).value;
        },
        set: (value) => {
          define(container, name, value);
        },
      });
  }
  sync() {
    /* its accessors read the value of the moment, so nothing is adopted */
  }
  /** True while a member still depends on the waiting transaction. */
  shares(name) {
    const descriptor = Object.getOwnPropertyDescriptor(this.container, name);
    return Boolean(descriptor?.get) && this.part.shared === null;
  }
  share(container, names) {
    PartView.show(this.part, container, names);
  }
  current(name) {
    const descriptor = Object.getOwnPropertyDescriptor(this.container, name);
    if (!descriptor) return undefined;
    return Object.hasOwn(descriptor, 'value') ? descriptor.value : partValue(this.part, name).value;
  }
  plain() {
    return plainMembers(this);
  }
  release() {
    for (const name of Object.keys(this.container)) {
      const descriptor = Object.getOwnPropertyDescriptor(this.container, name);
      if (descriptor.get) define(this.container, name, partValue(this.part, name).value);
    }
    trackedContainers.delete(this.container);
    installed -= 1;
  }
}

// A tracked container as a plain object, without handing a member out.
function plainMembers(tracked) {
  const result = {};
  for (const name of Object.keys(tracked.container)) define(result, name, tracked.current(name));
  return result;
}

// The value a backup part holds for `name`: its copy, else the member it shares with the live state.
const partValue = (part, name) => {
  if (part.copies.has(name)) return { value: part.copies.get(name), copied: true };
  if (part.shared === null) return { value: part.tracked.value(name), copied: false };
  const value = part.source?.names.has(name) ? part.source.view.current(name) : part.shared.get(name);
  return { value, copied: false };
};
// The container as the part recorded it; copies are cloned (`fresh`) so the backup can be restored again.
const partContainer = (part, fresh) => {
  const result = {};
  for (const name of part.keys) {
    const { value, copied } = partValue(part, name);
    define(result, name, copied && fresh ? fresh(value) : value);
  }
  // A state to go on with (not one only to read) keeps showing what belongs to a waiting transaction.
  if (fresh && part.source) {
    const names = [...part.source.names].filter((name) => part.names.has(name) && !part.copies.has(name));
    if (names.length) part.source.view.share(result, names);
  }
  return result;
};
const partEquals = (part, container, equal) => {
  if (!container || typeof container !== 'object') return false;
  const tracked = trackedContainers.get(container);
  if (tracked) tracked.sync();
  const names = Object.keys(container);
  if (names.length !== part.keys.length) return false;
  for (const name of names) {
    if (!part.names.has(name)) return false;
    const { value } = partValue(part, name),
      current = tracked ? tracked.current(name) : container[name];
    // A member no transaction reached is the same object; any other is compared.
    if (current !== value && !equal(current, value)) return false;
  }
  return true;
};

const CONTAINERS = ['tables', 'mappings'];

/** The names of the members of a tracked `tables` container that differ from what `part` recorded. */
function changedMembers(part, tables, equal) {
  const tracked = trackedContainers.get(tables);
  if (tracked) tracked.sync();
  const changed = new Set();
  for (const name of Object.keys(tables)) {
    if (!part.names.has(name)) {
      changed.add(name);
      continue;
    }
    const { value } = partValue(part, name),
      current = tracked ? tracked.current(name) : tables[name];
    if (current !== value && !equal(current, value)) changed.add(name);
  }
  for (const name of part.keys) if (!Object.hasOwn(tables, name)) changed.add(name);
  return changed;
}

/**
 * The state as it was when the backup was opened. `restore()` builds a new state object: members a transaction
 * reached are copies, the others are the live members (unchanged). A backup can be restored more than once.
 */
export class LazyBackup {
  constructor(state, sections, parts, { clone, equal }) {
    this.order = Object.keys(state);
    this.sections = sections;
    this.parts = parts;
    this.clone = clone;
    this.equal = equal;
    this.closed = false;
  }
  #build(fresh) {
    const sections = fresh ? fresh(this.sections) : this.sections,
      result = {};
    for (const key of this.order)
      define(result, key, this.parts.has(key) ? partContainer(this.parts.get(key), fresh) : sections[key]);
    return result;
  }
  #open() {
    if (this.closed) throw new Error('State tracking: a closed backup is used');
  }
  restore() {
    this.#open();
    return this.#build(this.clone);
  }
  /** The same state without copying: its members are the backup's own and the live ones, to read only. */
  view() {
    this.#open();
    return this.#build(null);
  }
  /** The same state for other readers while the transaction still runs (PartView). */
  readersState() {
    this.#open();
    const sections = this.clone(this.sections),
      result = {};
    for (const key of this.order) {
      const part = this.parts.get(key);
      define(result, key, part ? PartView.show(part, {}, part.keys) : sections[key]);
    }
    return result;
  }
  equals(state) {
    this.#open();
    const names = Object.keys(state);
    if (names.length !== this.order.length) return false;
    const rest = {};
    for (const name of names) {
      if (!this.order.includes(name)) return false;
      if (this.parts.has(name)) {
        if (!partEquals(this.parts.get(name), state[name], this.equal)) return false;
      } else define(rest, name, state[name]);
    }
    return this.equal(rest, this.sections);
  }
  /**
   * The tables that may differ from the backup, for a commit that names what it changed: a table the transaction
   * reached is compared with its copy, a table it never reached is unchanged. null when anything else differs
   * (a section, a mapping, the set of sections) or the tables are no longer the tracked container. The row version
   * counter alone advances with every row write and names no table.
   */
  changedTables(state) {
    this.#open();
    const names = Object.keys(state),
      part = this.parts.get('tables');
    if (!part || names.length !== this.order.length || state.tables !== part.tracked.container) return null;
    const rest = {};
    for (const name of names) {
      if (!this.order.includes(name)) return null;
      if (name === 'tables' || name === 'rowVersion') continue;
      if (!this.parts.has(name)) define(rest, name, state[name]);
      else if (!partEquals(this.parts.get(name), state[name], this.equal)) return null;
    }
    const { rowVersion, ...sections } = this.sections;
    if (!this.equal(rest, sections)) return null;
    return changedMembers(part, state.tables, this.equal);
  }
  /**
   * Whether `container`, the section `key` of the state now, reads as the backup recorded it. In a tracked container
   * only the members a transaction reached are compared, with the copies made then: any other is the same object.
   */
  sameMembers(key, container) {
    this.#open();
    const part = this.parts.get(key);
    return part ? partEquals(part, container, this.equal) : this.equal(container, this.sections[key]);
  }
  /**
   * Stops collecting copies, for a backup no boundary refers to any more; it is never restored, viewed or compared
   * again. A replaced rollback point that a commit still reads (persistenceBackup) is not closed.
   */
  close() {
    if (this.closed) return;
    this.closed = true;
    for (const part of this.parts.values()) part.tracked.parts.delete(part);
  }
}

// The members of `container` as they are, without copying one: a view's stay with it (Tracked#value asks there).
function forkContainer(container, view) {
  const result = {};
  for (const name of Object.keys(container)) define(result, name, view ? undefined : container[name]);
  return result;
}

let trackers = 0;

/** The tracking of one state object for one transaction. */
export class StateTracker {
  // [container key, member name, current value] of every member that existed at the start and was never handed out.
  #unreached() {
    const result = [];
    for (const [key, entry] of this.tracked)
      for (const name of entry.values.keys())
        if (!entry.handed.has(name) && Object.hasOwn(this.checks.start[key] ?? {}, name))
          result.push([key, name, entry.value(name)]);
    return result;
  }
  // [container key, member name, the other state's member] of every member a fork took: the fork changes its copy only.
  // The members of a view are left out: they belong to a waiting transaction, which goes on writing them.
  #originals() {
    const result = [];
    for (const [key, entry] of this.tracked)
      if (entry.originals && !entry.source)
        for (const [name, original] of entry.originals) result.push([key, name, original]);
    return result;
  }
  /**
   * A working copy of `state` for a transaction that keeps its changes private, or null when it cannot be tracked (the
   * caller then copies the state): the members of its containers stay the ones of `state` until the transaction takes
   * them, and are copied then. `state` itself never changes. It may be the state readers see beside a waiting transaction.
   */
  static fork(state, options) {
    const containers = CONTAINERS.filter((key) => Object.hasOwn(state, key)),
      rest = {},
      result = {},
      sources = {};
    for (const key of containers) {
      const entry = plainContainer(state[key]) ? trackedContainers.get(state[key]) : undefined;
      if (!plainContainer(state[key]) || (entry && !(entry instanceof PartView))) return null;
      sources[key] = entry ?? null;
    }
    for (const key of Object.keys(state)) if (!containers.includes(key)) define(rest, key, state[key]);
    const sections = options.clone(rest);
    for (const key of Object.keys(state))
      define(result, key, containers.includes(key) ? forkContainer(state[key], sources[key]) : sections[key]);
    const tracker = StateTracker.install(result, { ...options, foreign: true, sources });
    if (tracker?.tracked.size === containers.length) return tracker;
    tracker?.release();
    return null;
  }
  /** null when the state's containers cannot be tracked (the caller then copies the state). */
  static install(state, { clone, equal, count = null, foreign = false, sources = {} }) {
    const tracked = new Map();
    for (const key of CONTAINERS) {
      const container = Object.getOwnPropertyDescriptor(state, key)?.value;
      if (!plainContainer(container) || trackedContainers.has(container)) continue;
      const entry = new Tracked(container, {
        clone,
        foreign,
        source: sources[key],
        count: count ? (value) => count(key, value) : null,
      });
      if (entry.install()) tracked.set(key, entry);
    }
    if (!tracked.size) return null;
    const tracker = new StateTracker(state, tracked, { clone, equal });
    if (stateTrackingChecks.verify) tracker.checks = { start: clone(untracked(state)), backups: [] };
    return tracker;
  }
  constructor(state, tracked, options) {
    this.state = state;
    this.tracked = tracked;
    this.options = options;
    this.released = false;
    // Names this tracking for a memo that must not keep the state alive (reached).
    this.id = ++trackers;
  }
  /** True while `state` still holds the containers this tracker installed. */
  covers(state) {
    if (this.released || state !== this.state) return false;
    for (const [key, entry] of this.tracked) if (state[key] !== entry.container) return false;
    return true;
  }
  /** A backup of the state as it is now, or null when the state no longer holds the tracked containers. */
  backup() {
    if (!this.covers(this.state)) return null;
    const rest = {};
    for (const key of Object.keys(this.state)) if (!this.tracked.has(key)) define(rest, key, this.state[key]);
    const parts = new Map();
    for (const [key, entry] of this.tracked) parts.set(key, entry.part());
    const backup = new LazyBackup(this.state, this.options.clone(rest), parts, this.options);
    this.checks?.backups.push([backup, this.options.clone(untracked(this.state))]);
    return backup;
  }
  /**
   * Hands a member out without reading it: a row operation is about to write the table, whoever holds its rows. In a
   * fork that holder must have the fork's copy: `rows` read without taking the table (untrackedMember) are those of the
   * state the fork began on, which a write must never reach. Such a row operation fails here, before it writes, with
   * or without stateTrackingChecks: the comparison is one of identity.
   */
  reach(key, name, rows) {
    const entry = this.tracked.get(key);
    if (!entry || this.released || !entry.values.has(name)) return;
    if (!entry.handed.has(name)) entry.hand(name);
    if (rows !== undefined && rows === entry.originals?.get(name) && rows !== entry.values.get(name))
      throw new Error(`State tracking: a row operation was given ${key}.${name} of the state the transaction began on`);
  }
  /**
   * The names of the members of `key` that may differ from when this tracking began, or null when it does not track that
   * container. A memo that compared every member once under this tracker (`id`) only has to compare these again: at each
   * read, because whoever took a member may change it later.
   */
  reached(key) {
    const entry = this.tracked.get(key);
    return entry && !this.released && this.state[key] === entry.container ? entry.reached() : null;
  }
  /** The state was restored in place (a savepoint): a memo that compared it under this tracking compares it whole again. */
  restored() {
    this.id = ++trackers;
  }
  /** A backup of one tracked container alone (`key`), or null. */
  part(key) {
    const entry = this.tracked.get(key);
    return !this.released && entry && this.state[key] === entry.container ? entry.part() : null;
  }
  release() {
    if (this.released) return;
    this.released = true;
    const unreached = this.checks ? this.#unreached() : null;
    for (const entry of this.tracked.values()) entry.release();
    if (!this.checks) return;
    const { equal } = this.options;
    for (const [key, name, original] of this.#originals())
      if (!equal(original, this.checks.start[key]?.[name]))
        throw new Error(`State tracking: ${key}.${name} of the state the transaction began on changed`);
    for (const [key, name, value] of unreached)
      if (!equal(value, this.checks.start[key]?.[name]))
        throw new Error(`State tracking: ${key}.${name} changed without being handed out`);
    for (const [backup, whole] of this.checks.backups)
      if (!backup.closed && !equal(backup.view(), whole))
        throw new Error('State tracking: a backup differs from the whole copy');
  }
}

export { partContainer, partEquals };

/** True for a container that shows readers the state a waiting transaction began on. */
export const isReadersContainer = (container) => installed > 0 && trackedContainers.get(container) instanceof PartView;

/** Gives a readers' container a private copy of one member, to change it. */
export function detachMember(container, name, copy) {
  define(container, name, copy(untrackedMember(container, name)));
}

/** Whether the members of a container are accessors of a running tracking: a plain read of one would hand it out. */
export const isTrackedContainer = (container) => installed > 0 && trackedContainers.has(container);

/** One member of a tracked container without handing it out (no open backup copies it); a plain read otherwise. */
export function untrackedMember(container, name) {
  const tracked = installed ? trackedContainers.get(container) : undefined;
  return tracked ? tracked.current(name) : container?.[name];
}

/** The members of a tracked container as [name, value] pairs, without handing any out; plain entries otherwise. */
export function untrackedEntries(container) {
  const tracked = installed ? trackedContainers.get(container) : undefined;
  if (!tracked) return Object.entries(container);
  return Object.keys(container).map((name) => [name, tracked.current(name)]);
}

/** The members of a tracked container without handing any out; its plain values otherwise. */
export const untrackedValues = (container) => untrackedEntries(container).map(([, value]) => value);

/**
 * `value` for code that only reads it: a tracked container, or an object holding one as `tables` or `mappings`,
 * becomes a plain object of the same members. Reading it hands nothing out. Any other value is returned as it is.
 */
export function untracked(value) {
  if (!installed || value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const tracked = trackedContainers.get(value);
  if (tracked) return tracked.plain();
  let copy = null;
  for (const key of CONTAINERS) {
    const member = Object.getOwnPropertyDescriptor(value, key)?.value,
      entry = member && typeof member === 'object' ? trackedContainers.get(member) : undefined;
    if (!entry) continue;
    copy ??= ownMembersCopy(value);
    define(copy, key, entry.plain());
  }
  return copy ?? value;
}

/** A plain object of `value`'s own members, each read once: an accessor is read here, as a clone would read it. */
function ownMembersCopy(value) {
  const copy = {};
  for (const name of Object.keys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    define(copy, name, Object.hasOwn(descriptor, 'value') ? descriptor.value : value[name]);
  }
  return copy;
}

const sameOrder = (names, keys) => names.length === keys.length && names.every((name, index) => name === keys[index]);

/**
 * Restores the live `container` to what `part` recorded, keeping the container and every member no transaction
 * reached. `restoreMember(current, saved)` (a savepoint inside a running pipeline) restores a copied member in place,
 * so references held to it stay valid; without it the member is replaced by a fresh copy.
 */
export function restorePartInPlace(part, container, { fresh, restoreMember = null }) {
  const tracked = trackedContainers.get(container);
  if (tracked) tracked.sync();
  for (const name of Object.keys(container)) if (!part.names.has(name)) delete container[name];
  for (const name of part.keys) {
    const { value, copied } = partValue(part, name);
    if (!copied) restoreShared(container, name, value, { tracked, fresh });
    else if (restoreMember && Object.hasOwn(container, name))
      container[name] = restoreMember(container[name], value, name);
    else container[name] = fresh(value);
  }
  if (sameOrder(Object.keys(container), part.keys)) return;
  restoreMemberOrder(part, container, tracked);
}

// Puts back a member the backup never copied, when something else took its place or it was removed. A fork still shares
// it with another state object: it takes a copy, as a handout does. Removed from the state itself before anything took
// it, it is the object the open backups share: it is tracked again, not assigned as plain data (Tracked#putBack).
function restoreShared(container, name, value, { tracked, fresh }) {
  const present = Object.hasOwn(container, name);
  if (present && untrackedMember(container, name) === value) return;
  if (!present && tracked instanceof Tracked && tracked.putBack(name, value)) return;
  container[name] = tracked?.foreign ? fresh(value) : value;
}

/** A member removed and restored would otherwise move to the end: the members are put back in the recorded order. */
function restoreMemberOrder(part, container, tracked) {
  if (tracked) tracked.sync();
  const members = part.keys.map((name) => Object.getOwnPropertyDescriptor(container, name));
  for (const name of part.keys) delete container[name];
  part.keys.forEach((name, index) => Object.defineProperty(container, name, members[index]));
}

/**
 * The container `part` recorded, built for a detached copy of the state (`copy`: the copied container as it is
 * now): a member no transaction reached is taken from that copy, so the result shares nothing with the live state.
 */
export function restorePartOnto(part, copy, fresh) {
  const result = {};
  for (const name of part.keys) {
    const { value, copied } = partValue(part, name);
    define(result, name, copied || !copy || !Object.hasOwn(copy, name) ? fresh(value) : copy[name]);
  }
  return result;
}
