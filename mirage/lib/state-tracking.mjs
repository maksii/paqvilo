/**
 * Copy-on-handout rollback backups of a store's state (DataStore#transact).
 *
 * A transaction whose callback may write anything used to copy the whole state first, and it reaches little of it.
 * While such a transaction runs, the members of the containers `state.tables`, `state.mappings`, `state.dataverse`
 * and `state.simulator`, and the other sections of the state, are accessor properties: the first time a
 * member is handed out (read or replaced) since the transaction began, every open backup that does not hold
 * it yet receives a copy of it, taken before the caller can change it. A backup opened later first copies the
 * members already handed out, because references to them may be held. A member never handed out cannot have
 * changed, so a backup shares it with the live state instead of copying it.
 *
 * What this relies on: a member is changed only through a reference obtained from the container after the
 * transaction began, or through the store's row operations (which hand the table out first). A row, table, mapping or
 * other member changed in place through a reference kept from before the transaction is not seen. Code that only reads
 * a large member takes it with `untrackedMember`, so no backup copies it. So only a transaction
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

// The containers whose members are tracked one by one, from the start of a transaction. Any other section of the state is
// a member of the state itself.
const CONTAINERS = ['tables', 'mappings', 'dataverse', 'simulator'];
// A state whose tables or mappings cannot be tracked is copied whole; a `dataverse` or `simulator` that cannot is one
// member of it.
const REQUIRED = ['tables', 'mappings'];
// Members with an entry per record or run: the entries are tracked one by one once a transaction takes the member.
const KEYED = { dataverse: new Set(['files', 'auditDetails']), simulator: new Set(['flowRuns', 'approvals']) };
const NO_NAMES = new Set(),
  ONLY_TABLES = new Set(['tables']);
// A member that is still the object a backup recorded gives no pair to compare.
const NO_PAIRS = Object.freeze([]);

/** One container (`state.tables`, or the state itself for its other sections) while its members are accessors. */
class Tracked {
  /**
   * `foreign`: the members belong to another state object (a fork), so the first handout replaces one with a private
   * copy. `source` is that object's view when it is one itself (PartView): what a member holds is then asked there.
   * `children` are the members with a tracking of their own, and `keyed` the names of those that get one when taken.
   */
  constructor(container, { clone, count, foreign = false, source = null, children = new Map(), keyed = NO_NAMES }) {
    this.children = children;
    this.keyed = keyed;
    this.container = container;
    this.foreign = foreign ? new Set(this.names()) : null;
    this.source = source;
    this.views = new Set();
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
  /** The tracking of the member `name`, while the container still holds what it tracks. */
  child(name) {
    const child = this.children.get(name);
    if (!child) return null;
    const { get, value } = Object.getOwnPropertyDescriptor(this.container, name) ?? {},
      current = get ? this.values.get(name) : value;
    return current === child.container ? child : null;
  }
  /** The members of the container that this tracks itself. */
  names() {
    const names = Object.keys(this.container);
    return this.children.size ? names.filter((name) => !this.child(name)) : names;
  }
  /**
   * False when members cannot be tracked independently: the container is then copied as a whole. With `aliases`, a
   * member that another name holds too is copied by every backup instead.
   */
  install({ aliases = false } = {}) {
    const names = this.names(),
      seen = new Map(),
      twice = new Set();
    for (const name of names) {
      const descriptor = Object.getOwnPropertyDescriptor(this.container, name);
      if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.writable || !descriptor.configurable)
        return false;
      // A write through one name would also change the table or mapping shared under the other name.
      const member = descriptor.value;
      if (!member || typeof member !== 'object') continue;
      if (seen.has(member)) twice.add(name).add(seen.get(member));
      else seen.set(member, name);
    }
    if (twice.size && !aliases) return false;
    for (const name of names) this.accessor(name, this.container[name]);
    for (const name of twice) this.hand(name);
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
    if (this.keyed.has(name) && this.nest(name)) return;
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
  /** Tracks the entries of a member one by one from now on. False when they cannot be, and nothing changed. */
  nest(name) {
    // What still belongs to a waiting transaction is settled first.
    const value = this.kept(name),
      foreign = this.foreign?.has(name) ?? false;
    if (!plainContainer(value) || trackedContainers.has(value)) return false;
    const container = foreign ? { ...value } : value,
      child = new Tracked(container, { clone: this.clone, count: null, foreign });
    if (!child.install()) return false;
    if (foreign) keepReplaced(this, name);
    this.children.set(name, child);
    this.taken(name);
    this.values.set(name, container);
    // Nothing took the member before, so its entries are what every open backup recorded.
    if (!foreign)
      for (const part of this.parts) {
        if (!part.names.has(name) || part.copies.has(name)) continue;
        part.names.delete(name);
        part.children.set(name, child.part());
      }
    return true;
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
    for (const name of this.names()) {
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
    const keys = this.names();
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
  /** Opens a backup of this container as it is now, without the members `except`. */
  part({ except = NO_NAMES } = {}) {
    this.sync();
    const part = {
      tracked: this,
      order: Object.keys(this.container),
      except,
      names: new Set(),
      copies: new Map(),
      children: new Map(),
      shared: null,
    };
    for (const name of part.order) {
      if (except.has(name)) continue;
      const child = this.child(name);
      if (child) {
        part.children.set(name, child.part());
        continue;
      }
      part.names.add(name);
      if (this.handed.has(name)) part.copies.set(name, this.copy(this.values.get(name)));
    }
    this.parts.add(part);
    return part;
  }
  /** The open backups hold from here on what they shared; `lazy` names what still belongs to a waiting transaction. */
  settleParts(lazy) {
    for (const part of this.parts) {
      part.shared = new Map();
      for (const name of part.names) if (!part.copies.has(name)) part.shared.set(name, this.value(name));
      if (lazy.length) part.source = { view: this.source, names: new Set(lazy) };
    }
    this.parts.clear();
  }
  /** Ends the tracking: open backups keep what they share, and the members are plain data again. */
  release() {
    for (const child of this.children.values()) child.release();
    const lazy = this.source ? [...this.foreign].filter((name) => this.source.shares(name)) : [];
    this.settleParts(lazy);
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
  /** The value a reader gets: one of its own once the transaction may change the member. */
  settled(name) {
    const { part } = this,
      child = part.children.get(name);
    if (child) {
      part.children.delete(name);
      part.names.add(name);
      part.copies.set(name, privateContainer(child));
    } else if (part.shared === null && !part.copies.has(name)) {
      if (part.tracked.keyed.has(name)) part.copies.set(name, part.tracked.copy(part.tracked.kept(name)));
      else part.tracked.hand(name);
    }
    return partValue(part, name).value;
  }
  open(names) {
    const { container } = this;
    for (const name of names)
      Object.defineProperty(container, name, {
        enumerable: true,
        configurable: true,
        get: () => this.settled(name),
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
      if (descriptor.get) define(this.container, name, this.settled(name));
    }
    trackedContainers.delete(this.container);
    installed -= 1;
  }
}

// A tracked container as a plain object, without handing a member out.
function plainMembers(tracked) {
  const result = {};
  for (const name of Object.keys(tracked.container)) {
    const value = tracked.current(name);
    define(result, name, trackedContainers.get(value)?.plain() ?? value);
  }
  return result;
}

// The value a backup part holds for `name`: its copy, else the member it shares with the live state.
const partValue = (part, name) => {
  const child = part.children.get(name);
  if (child) return { value: partContainer(child, null), copied: false };
  if (part.copies.has(name)) return { value: part.copies.get(name), copied: true };
  if (part.shared === null) return { value: part.tracked.value(name), copied: false };
  const value = part.source?.names.has(name) ? part.source.view.current(name) : part.shared.get(name);
  return { value, copied: false };
};
const recordedNames = (part) => (part.except.size ? part.order.filter((name) => !part.except.has(name)) : part.order);
// The container as the part recorded it; copies are cloned (`fresh`) so the backup can be restored again.
const partContainer = (part, fresh) => {
  const result = {};
  for (const name of recordedNames(part)) {
    const child = part.children.get(name);
    if (child) {
      define(result, name, partContainer(child, fresh));
      continue;
    }
    const { value, copied } = partValue(part, name);
    define(result, name, copied && fresh ? fresh(value) : value);
  }
  if (fresh) shareOpen(part, result);
  return result;
};
// The same with a private copy of every member.
function privateContainer(part) {
  const { clone } = part.tracked,
    result = {};
  for (const name of recordedNames(part)) {
    const child = part.children.get(name);
    define(result, name, child ? privateContainer(child) : clone(partValue(part, name).value));
  }
  return result;
}
// A state to go on with (not one only to read) keeps showing what belongs to a waiting transaction.
function shareOpen(part, container) {
  if (!part.source) return;
  const names = [...part.source.names].filter((name) => part.names.has(name) && !part.copies.has(name));
  if (names.length) part.source.view.share(container, names);
}
/**
 * The members of `container` that are not the very objects `part` recorded, as [now, recorded] pairs still to compare;
 * null when a member was added or removed.
 */
function openPairs(part, container) {
  if (!container || typeof container !== 'object') return null;
  const tracked = trackedContainers.get(container);
  if (tracked) tracked.sync();
  const names = Object.keys(container),
    pairs = [];
  if (names.length !== part.names.size + part.children.size) return null;
  for (const name of names) {
    const inner = memberPairs(part, name, tracked ? tracked.current(name) : container[name]);
    if (!inner) return null;
    pairs.push(...inner);
  }
  return pairs;
}
// The pairs of one member: none when it is the same object, as one no transaction reached is.
function memberPairs(part, name, current) {
  const child = part.children.get(name);
  if (child) return openPairs(child, current);
  if (!part.names.has(name)) return null;
  const { value } = partValue(part, name);
  return current === value ? NO_PAIRS : [[current, value]];
}
const everyEqual = (pairs, equal) => pairs?.every(([current, value]) => equal(current, value)) ?? false;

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
  for (const name of part.names) if (!Object.hasOwn(tables, name)) changed.add(name);
  return changed;
}

/**
 * The state as it was when the backup was opened. `restore()` builds a new state object: members a transaction
 * reached are copies, the others are the live members (unchanged). A backup can be restored more than once.
 */
export class LazyBackup {
  constructor(root, { clone, equal }) {
    this.root = root;
    this.order = recordedNames(root);
    this.clone = clone;
    this.equal = equal;
    this.closed = false;
  }
  /** The recorded containers whose members are tracked one by one, by name. */
  get parts() {
    return this.root.children;
  }
  #open() {
    if (this.closed) throw new Error('State tracking: a closed backup is used');
  }
  restore() {
    this.#open();
    return partContainer(this.root, this.clone);
  }
  /** The same state without copying: its members are the backup's own and the live ones, to read only. */
  view() {
    this.#open();
    return partContainer(this.root, null);
  }
  /** The same state for other readers while the transaction still runs (PartView). */
  readersState() {
    this.#open();
    const result = {},
      { root } = this;
    for (const name of this.order) {
      const part = root.children.get(name);
      define(result, name, part && readersContainer(part));
    }
    return PartView.show(root, result, root.names);
  }
  equals(state) {
    this.#open();
    const names = Object.keys(state);
    return (
      names.length === this.order.length &&
      names.every((name) => this.order.includes(name)) &&
      names.every((name) => this.sameMembers(name, untrackedMember(state, name)))
    );
  }
  /**
   * What differs from the backup, for a commit that names what it changed: the `tables` (a table the transaction reached
   * is compared with its copy, a table it never reached is unchanged) and the other `sections`, with what each held
   * (`before(name)`, to read only). null when the set of sections differs or the tables are no longer the tracked
   * container. The row version counter alone advances with every row write and is not named.
   */
  difference(state) {
    this.#open();
    const names = Object.keys(state),
      part = this.parts.get('tables');
    if (!part || names.length !== this.order.length || state.tables !== part.tracked.container) return null;
    if (names.some((name) => !this.order.includes(name))) return null;
    const differs = (name) => !this.sameMembers(name, untrackedMember(state, name));
    return {
      sections: new Set(names.filter((name) => name !== 'tables' && name !== 'rowVersion' && differs(name))),
      tables: changedMembers(part, state.tables, this.equal),
      before: (name) => this.before(name),
    };
  }
  /** What the section `key` held, to read only; undefined when there was none. */
  before(key) {
    this.#open();
    return partValue(this.root, key).value;
  }
  /** The tables that may differ from the backup (difference), or null when anything else differs too. */
  changedTables(state) {
    const difference = this.difference(state);
    return difference?.sections.size === 0 ? difference.tables : null;
  }
  /**
   * What is left to compare to know whether `value`, the section `key` of the state now, reads as the backup recorded it:
   * [now, recorded] pairs, or null when members were added or removed. Only what a transaction reached is in it, with
   * the copies made then: anything else is the same object.
   */
  openPairs(key, value) {
    const part = this.parts.get(key);
    if (part) return openPairs(part, value);
    const recorded = this.before(key);
    return value === recorded ? [] : [[value, recorded]];
  }
  /** Whether `value`, the section `key` of the state now, reads as the backup recorded it. */
  sameMembers(key, value) {
    this.#open();
    return everyEqual(this.openPairs(key, value), this.equal);
  }
  /**
   * Puts what was recorded back into the live `state`, keeping every member no transaction reached.
   * `restoreMember(current, saved)` restores a reached member in place, `restoreTable` a table; without it a copy
   * replaces the member.
   */
  restoreInto(state, { restoreMember = null, restoreTable = restoreMember } = {}) {
    this.#open();
    restorePartInPlace(this.root, state, { fresh: this.clone, restoreMember, restoreTable });
    return state;
  }
  /** As restoreInto, for `copy`, a detached copy of a later state: the result shares nothing with the live state. */
  restoreOnto(copy) {
    this.#open();
    const recorded = restorePartOnto(this.root, copy, this.clone);
    for (const key of Object.keys(copy)) if (!Object.hasOwn(recorded, key)) delete copy[key];
    for (const key of Object.keys(recorded)) define(copy, key, recorded[key]);
    restoreOrder(copy, this.root.order);
    return copy;
  }
  /**
   * Stops collecting copies, for a backup no boundary refers to any more; it is never restored, viewed or compared
   * again. A replaced rollback point that a commit still reads (persistenceBackup) is not closed.
   */
  close() {
    if (this.closed) return;
    this.closed = true;
    closePart(this.root);
  }
}

function closePart(part) {
  part.tracked.parts.delete(part);
  for (const child of part.children.values()) closePart(child);
}
// The recorded container for readers beside the transaction, with those it holds.
function readersContainer(part) {
  const container = {};
  for (const name of part.order) define(container, name, undefined);
  return PartView.show(part, container, part.order);
}

// The members of `container` as they are, without copying one: a view's stay with it (Tracked#value asks there).
function forkContainer(container, view) {
  const result = {};
  for (const name of Object.keys(container)) define(result, name, view ? undefined : container[name]);
  return result;
}

let trackers = 0;
// The name of the state itself among the sources of a fork.
const ROOT = Symbol('state');

/** The tracking of one state object for one transaction. */
export class StateTracker {
  // Every tracking with the names that lead to its container.
  #entries(entry = this.root, path = []) {
    const inner = [...entry.children].filter(([name]) => entry.child(name));
    return [[path, entry], ...inner.flatMap(([name, child]) => this.#entries(child, [...path, name]))];
  }
  // [container key, member name, current value] of every member that existed at the start and was never handed out.
  #unreached() {
    const result = [];
    for (const [path, entry] of this.#entries())
      for (const name of entry.values.keys())
        if (!entry.handed.has(name) && Object.hasOwn(this.#started(path), name))
          result.push([path, name, entry.value(name)]);
    return result;
  }
  // [container key, member name, the other state's member] of every member a fork took: the fork changes its copy only.
  // The members of a view are left out: they belong to a waiting transaction, which goes on writing them.
  #originals() {
    const result = [];
    for (const [path, entry] of this.#entries())
      if (entry.originals && !entry.source)
        for (const [name, original] of entry.originals) result.push([path, name, original]);
    return result;
  }
  // stateTrackingChecks: the container at `path` as it was when the tracking began.
  #started(path) {
    return path.reduce((value, name) => value?.[name], this.checks.start) ?? {};
  }
  /**
   * A working copy of `state` for a transaction that keeps its changes private, or null when it cannot be tracked (the
   * caller then copies the state): the members of its containers stay the ones of `state` until the transaction takes
   * them, and are copied then. `state` itself never changes. It may be the state readers see beside a waiting transaction.
   */
  static fork(state, options) {
    const containers = CONTAINERS.filter((key) => plainContainer(untrackedMember(state, key))),
      result = {},
      sources = {};
    if (REQUIRED.some((key) => Object.hasOwn(state, key) && !containers.includes(key))) return null;
    for (const [key, value] of [[ROOT, state], ...containers.map((name) => [name, untrackedMember(state, name)])]) {
      const entry = trackedContainers.get(value);
      if (entry && !(entry instanceof PartView)) return null;
      sources[key] = entry ?? null;
    }
    for (const [key, value] of untrackedEntries(state))
      define(result, key, containers.includes(key) ? forkContainer(value, sources[key]) : value);
    const tracker = StateTracker.install(result, { ...options, foreign: true, sources });
    if (!tracker) return null;
    if (REQUIRED.every((key) => !containers.includes(key) || tracker.tracked.has(key))) return tracker;
    tracker.release();
    return null;
  }
  /** null when the state's containers cannot be tracked (the caller then copies the state). */
  static install(state, { clone, equal, count = null, foreign = false, sources = {} }) {
    if (trackedContainers.has(state)) return null;
    const children = new Map(),
      counted = (kind) => (count && REQUIRED.includes(kind) ? (value) => count(kind, value) : null);
    for (const key of CONTAINERS) {
      const container = Object.getOwnPropertyDescriptor(state, key)?.value;
      if (!plainContainer(container) || trackedContainers.has(container)) continue;
      const entry = new Tracked(container, {
        clone,
        foreign,
        source: sources[key],
        count: counted(key),
        keyed: KEYED[key],
      });
      if (entry.install({ aliases: !REQUIRED.includes(key) })) children.set(key, entry);
    }
    const root = new Tracked(state, { clone, foreign, source: sources[ROOT], count: null, children });
    if (!REQUIRED.some((key) => children.has(key)) || !root.install({ aliases: true })) {
      for (const entry of children.values()) entry.release();
      return null;
    }
    const tracker = new StateTracker(state, root, { clone, equal });
    if (stateTrackingChecks.verify) tracker.checks = { start: clone(untracked(state)), backups: [] };
    return tracker;
  }
  constructor(state, root, options) {
    this.state = state;
    this.root = root;
    this.options = options;
    this.released = false;
    // Names this tracking for a memo that must not keep the state alive (reached).
    this.id = ++trackers;
    // The definitions of the state the tracking began on (DataStore#definitionsKey): a memo that compared those only has
    // to compare what this tracking reached. null when nothing names them.
    this.began = null;
  }
  /** The trackings of the containers in the state, by name. */
  get tracked() {
    return this.root.children;
  }
  /** True while `state` still holds the containers this tracker installed. */
  covers(state) {
    if (this.released || state !== this.state) return false;
    return REQUIRED.every((key) => !this.tracked.has(key) || this.root.child(key));
  }
  /**
   * A backup of the state as it is now, or null when the state no longer holds the tracked containers. `tables: false`
   * leaves the tables out, for a transaction that journals its rows.
   */
  backup({ tables = true } = {}) {
    if (!this.covers(this.state)) return null;
    const backup = new LazyBackup(this.root.part({ except: tables ? NO_NAMES : ONLY_TABLES }), this.options);
    if (tables) this.checks?.backups.push([backup, this.options.clone(untracked(this.state))]);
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
    return this.released ? null : (this.root.child(key)?.reached() ?? null);
  }
  /** The state was restored in place (a savepoint): a memo that compared it under this tracking compares it whole again. */
  restored() {
    this.id = ++trackers;
    this.began = null;
  }
  release() {
    if (this.released) return;
    this.released = true;
    const unreached = this.checks ? this.#unreached() : null,
      originals = this.checks ? this.#originals() : null;
    this.root.release();
    if (!this.checks) return;
    const { equal } = this.options;
    for (const [path, name, original] of originals)
      if (!equal(original, this.#started(path)[name]))
        throw new Error(`State tracking: ${[...path, name].join('.')} of the state the transaction began on changed`);
    for (const [path, name, value] of unreached)
      if (!equal(value, this.#started(path)[name]))
        throw new Error(`State tracking: ${[...path, name].join('.')} changed without being handed out`);
    for (const [backup, whole] of this.checks.backups)
      if (!backup.closed && !equal(backup.view(), whole))
        throw new Error('State tracking: a backup differs from the whole copy');
  }
}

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
function restorePartInPlace(part, container, { fresh, restoreMember = null, restoreTable = restoreMember }) {
  const tracked = trackedContainers.get(container);
  if (tracked) tracked.sync();
  for (const name of Object.keys(container)) if (!part.order.includes(name)) delete container[name];
  for (const name of recordedNames(part)) {
    const child = part.children.get(name);
    if (child) {
      restoreChild(child, container, name, { fresh, restoreMember: name === 'tables' ? restoreTable : restoreMember });
      continue;
    }
    const { value, copied } = partValue(part, name);
    if (copied) restoreCopied(container, name, value, { fresh, restoreMember });
    else restoreShared(container, name, value, { tracked, fresh });
  }
  if (sameOrder(Object.keys(container), part.order)) return;
  if (tracked) tracked.sync();
  restoreOrder(container, part.order);
}

// A container that something else replaced, or that was removed, comes back as a copy: the backups share its members.
function restoreChild(child, container, name, options) {
  const current = untrackedMember(container, name);
  if (current === child.tracked.container || isReadersContainer(current)) restorePartInPlace(child, current, options);
  else container[name] = privateContainer(child);
}

function restoreCopied(container, name, value, { fresh, restoreMember }) {
  container[name] =
    restoreMember && Object.hasOwn(container, name) ? restoreMember(container[name], value, name) : fresh(value);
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
function restoreOrder(container, keys) {
  if (sameOrder(Object.keys(container), keys)) return;
  const members = Object.getOwnPropertyDescriptors(container);
  for (const name of keys) {
    if (!members[name]) continue;
    delete container[name];
    Object.defineProperty(container, name, members[name]);
  }
}

/**
 * The container `part` recorded, built for a detached copy of the state (`copy`: the copied container as it is
 * now): a member no transaction reached is taken from that copy, so the result shares nothing with the live state.
 */
function restorePartOnto(part, copy, fresh) {
  const result = {};
  for (const name of recordedNames(part)) {
    const child = part.children.get(name),
      present = copy !== null && Object.hasOwn(copy, name);
    if (child) {
      const current = present && plainContainer(copy[name]) ? copy[name] : null;
      define(result, name, restorePartOnto(child, current, fresh));
      continue;
    }
    const { value, copied } = partValue(part, name);
    define(result, name, copied || !present ? fresh(value) : copy[name]);
  }
  for (const name of part.except) if (copy && Object.hasOwn(copy, name)) define(result, name, copy[name]);
  return result;
}
