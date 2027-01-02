/**
 * Values derived from the state, kept until `revision()` answers another key. Without a key (null) a value is built and not
 * kept. While `settled()` is false a transaction may be changing the state: what was kept before still answers, and a value
 * built now is not kept. A kept value is shared, so callers read it and never change it.
 */
export function createRevisionMemo(revision, settled = () => true) {
  let held = null;
  let values = new Map();
  return (name, build) => {
    const key = revision();
    if (key == null) return build();
    if (key === held && values.has(name)) return values.get(name);
    const value = build();
    if (!settled()) return value;
    if (key !== held) {
      held = key;
      values = new Map();
    }
    // A name that stands for nothing is not kept: a request can bring any number of them.
    if (value != null) values.set(name, value);
    return value;
  };
}

/**
 * One value read of the definitions of `store` (DataStore#definitionsRevision: tables, forms, views, flows, steps, rules),
 * built again when they change or when one of `parts()` is another value than before. Inside a transaction the build may
 * read changes that are taken back, so that value serves transactions only, and only until the next commit or rollback. It
 * is built once more on the committed definitions before the next transaction begins (DataStore#whenSettled). A value that was
 * built on the committed definitions also answers inside a transaction that changes one: that change counts from the commit
 * on. The value is shared, so callers read it and never change it.
 */
export function createDefinitionsMemo(store, build, parts = () => []) {
  let key = null,
    provisional = null,
    value;
  const read = () => {
    const next = [store.definitionsRevision(), ...parts()];
    // The commits and rollbacks so far, inside a transaction that may have changed the definitions.
    const pending = store.definitionsKey() === null ? `${store.revision}|${store.rollbacks}` : null;
    const kept = key?.length === next.length && next.every((part, index) => part === key[index]);
    if (kept && (provisional === null || provisional === pending)) return value;
    value = build();
    key = next;
    provisional = pending;
    if (pending !== null) store.whenSettled(read);
    return value;
  };
  return read;
}
