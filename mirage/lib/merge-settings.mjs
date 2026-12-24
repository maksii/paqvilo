// How a personal settings file lies over its shared file: the catalogue's paqvilo.config.local.yml and a project file's
// <name>.local.yml follow the same rules. Mappings merge; a list, a value and null replace. Also here: the settings
// without the `evidence` texts of earlier versions, which have no effect (config-evidence.mjs reports them).

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * On merged `observed` settings: the names whose value replaces another value of a layer below. A default stated there
 * decides, so it is not redundant (observed-settings.mjs observedRedundancies).
 */
const REPLACING = Symbol('observed values that replace another layer');
export const replacingObserved = (observed) => observed?.[REPLACING] ?? [];
/** `target` with that mark of the settings `source` it was made from. */
export function keepReplacing(target, source) {
  const names = replacingObserved(source).filter((name) => Object.hasOwn(target ?? {}, name));
  if (names.length) Object.defineProperty(target, REPLACING, { value: names, enumerable: true });
  return target;
}
function markReplacing(merged, base, over) {
  if (!isPlainObject(base) || !isPlainObject(over)) return;
  const replaced = Object.keys(over).filter((name) => Object.hasOwn(base, name) && base[name] !== over[name]);
  const names = [...new Set([...replacingObserved(base), ...replacingObserved(over), ...replaced])];
  keepReplacing(merged, { [REPLACING]: names });
}

export function deepMerge(base, over) {
  if (!isPlainObject(base) || !isPlainObject(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (['__proto__', 'prototype', 'constructor'].includes(k))
      throw Object.assign(new Error(`Invalid configuration key: ${k}`), { code: 'configuration_error' });
    const below = Object.hasOwn(base, k) ? base[k] : undefined;
    out[k] = deepMerge(below, v);
    if (k === 'observed') markReplacing(out[k], below, v);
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
