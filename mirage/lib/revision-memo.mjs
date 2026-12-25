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
