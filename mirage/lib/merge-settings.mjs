// How a personal settings file lies over its shared file: the catalogue's paqvilo.config.local.yml and a project file's
// <name>.local.yml follow the same rules. Mappings merge; a list, a value and null replace. Also here: the settings
// without the `evidence` texts of earlier versions, which have no effect (config-evidence.mjs reports them).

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

/** A setting or an entry of it without its evidence; any other value unchanged. */
export function withoutEvidence(value) {
  if (!isPlainObject(value) || !Object.hasOwn(value, 'evidence')) return value;
  const { evidence, ...rest } = value; // NOSONAR: left out of the setting
  return rest;
}

/** Settings with `platform` and `connections` as they apply, without a text. observedConfig() does the same for `observed`. */
export function withoutConfigEvidence(settings) {
  const { platform, connections } = settings;
  return {
    ...settings,
    ...(platform ? { platform: withoutEvidence(platform) } : {}),
    ...(isPlainObject(connections)
      ? {
          connections: Object.fromEntries(
            Object.entries(connections).map(([id, entry]) => [id, withoutEvidence(entry)]),
          ),
        }
      : {}),
  };
}
