// Windows ignores the case of an environment variable name; an object that holds an environment does not. Of two spellings
// in one object, Node passes on only the first in sort order, so a value that should win can get lost.

/**
 * One environment from several. A later layer replaces the names an earlier one gave, on Windows in any spelling.
 */
export function mergeEnvironments(layers, platform = process.platform) {
  return layers.reduce((merged, layer = {}) => {
    if (platform !== 'win32') return { ...merged, ...layer };
    const replaced = new Set(Object.keys(layer).map((name) => name.toUpperCase()));
    const kept = Object.entries(merged).filter(([name]) => !replaced.has(name.toUpperCase()));
    return { ...Object.fromEntries(kept), ...layer };
  }, {});
}

/** The value of `name` in `env`, or undefined. On Windows another spelling answers when the given one is absent. */
export function environmentValue(env, name, platform = process.platform) {
  if (Object.hasOwn(env, name)) return env[name];
  if (platform !== 'win32') return undefined;
  const wanted = name.toUpperCase();
  return Object.entries(env).find(([key]) => key.toUpperCase() === wanted)?.[1];
}
