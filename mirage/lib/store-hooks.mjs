// Organizations can share a store and close in either order. A departing owner
// must also be removed from the callbacks that a newer owner will restore.
const installed = new WeakMap();

function restore(store, { map, key, callback, previous, own }) {
  if (map) {
    if (map.get(key) !== callback) return;
    if (own) map.set(key, previous);
    else map.delete(key);
  } else if (store[key] === callback) {
    if (own) store[key] = previous;
    else delete store[key];
  }
}

// Installers create a fresh handler per owner. Its identity distinguishes it from later bindings and caller overrides.
export function bindStoreHook(store, key, callback, owner, map = null) {
  const hooks = installed.get(store) ?? new Set();
  const hook = {
    key,
    callback,
    owner,
    map,
    previous: map ? map.get(key) : store[key],
    own: map ? map.has(key) : Object.hasOwn(store, key),
  };
  if (map) map.set(key, callback);
  else store[key] = callback;
  hooks.add(hook);
  installed.set(store, hooks);
  hook.release = () => {
    if (!hooks.delete(hook)) return;
    restore(store, hook);
    for (const next of hooks) {
      if (next.map === map && next.key === key && next.previous === callback) {
        next.previous = hook.previous;
        next.own = hook.own;
      }
    }
  };
  return hook.release;
}

// Organization extensions borrow their store. Their bindings last until that API finishes closing.
export function bindOrganizationHook(api, key, callback) {
  bindStoreHook(api.store, key, callback, api);
}

// The map can also hold the caller's other entries. Only the entry installed by this API belongs to it.
export function bindOrganizationMapEntry(api, mapName, key, callback) {
  const map = (api.store[mapName] ??= new Map());
  bindStoreHook(api.store, key, callback, api, map);
}

export function releaseOrganizationHooks(api) {
  for (const hook of installed.get(api.store) ?? []) if (hook.owner === api) hook.release();
}
