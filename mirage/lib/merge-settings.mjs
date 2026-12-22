// How a personal settings file lies over its shared file: the catalogue's paqvilo.config.local.yml and a project file's
// <name>.local.yml follow the same rules. Mappings merge; a list, a value and null replace.

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function deepMerge(base, over) {
  if (!isPlainObject(base) || !isPlainObject(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (['__proto__', 'prototype', 'constructor'].includes(k))
      throw Object.assign(new Error(`Invalid configuration key: ${k}`), { code: 'configuration_error' });
    out[k] = deepMerge(Object.hasOwn(base, k) ? base[k] : undefined, v);
  }
  return out;
}
