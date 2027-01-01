// The parsers of the contract settings, by setting key. The module that owns a setting's contract registers its parser
// when it loads, and the settings table (config-keys.mjs) reads this map when it parses a setting. This module imports
// nothing: a provider runtime registers its parser without loading the table and the validation modules behind it, and
// the table re-exports both functions.
export const settingParsers = new Map();

/** Called by the module that owns a setting's contract, e.g. `registerSettingParser('connections', connectionSettings)`. */
export function registerSettingParser(key, parse) {
  if (typeof key !== 'string' || !key) throw new TypeError('registerSettingParser needs a setting key');
  if (typeof parse !== 'function')
    throw new TypeError(`registerSettingParser('${key}') needs a parse(value, label, base) function`);
  settingParsers.set(key, parse);
}

/** Test seam: runs fn with `key`'s registered parser removed (the pending path), then restores it; fn may be async. */
export function withoutSettingParser(key, fn) {
  const parse = settingParsers.get(key);
  settingParsers.delete(key);
  const restore = () => {
    if (parse) settingParsers.set(key, parse);
    else settingParsers.delete(key);
  };
  let result;
  try {
    result = fn();
  } catch (error) {
    restore();
    throw error;
  }
  if (typeof result?.then === 'function') return result.finally(restore);
  restore();
  return result;
}
