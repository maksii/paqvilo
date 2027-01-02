// Where the local mode of an operation comes from. The first source that names the operation wins with its whole entry:
// the administrator's choice (state), the startup profile, the `operations` setting, then the packs' operationDefaults.
import { isDeepStrictEqual } from 'node:util';
import { validateOperationOverrides } from './operation-catalogue.mjs';
import { checkOperationOverrides } from './operation-override-route.mjs';
import { collectPackExport } from './pack-exports.mjs';
import { operationKey } from './operation-keys.mjs';
import { checkedStepKeys, isNamedKey, withStepKeys } from './plugin-step-names.mjs';

const canonicalKeys = (entries) =>
  Object.fromEntries(Object.entries(entries ?? {}).map(([key, value]) => [operationKey(key), value]));
/** How messages name a `setting` of a startup profile. Portals of one organization can combine several profiles. */
export const profileField = (name, setting) => `Startup profile${name ? ' ' + name : ''}: ${setting}`;
const SOURCES = { site: 'the operations setting', pack: 'a data pack' };

/**
 * The operation modes under the administrator's choices. `setting` is the `operations` setting and `profile` the map of
 * the startup profile `profileName`. `effective(overrides)` puts the choices over them: the host memoizes its catalogue on that object,
 * so it stays the same one until something changes. `nameSteps(read)` gives it the registered steps, which entries can name
 * by type, message and table; the host does so before it asks for modes.
 */
export function operationLayers({ packs = [], setting, profile, profileName } = {}) {
  const pack = Object.fromEntries([...collectPackExport(packs, 'operationDefaults')].map(([k, v]) => [k, v.value]));
  // As configured: a step name can mean another step once the sources change.
  const given = { pack, site: canonicalKeys(setting), profile: canonicalKeys(profile) };
  const layers = { ...given };
  const fields = { pack: 'operationDefaults', site: 'operations', profile: profileField(profileName, 'operations') };
  for (const [name, layer] of Object.entries(layers)) validateOperationOverrides(layer, { at: fields[name] });
  const usesNames = Object.values(given).some((layer) => Object.keys(layer).some((key) => isNamedKey(key)));
  let base, previous, merged, readSteps, namedWith;
  const rebuild = () => {
    base = { ...layers.pack, ...layers.site, ...layers.profile };
    merged = null;
  };
  rebuild();
  const applyStepNames = (steps) => {
    if (steps === namedWith) return;
    namedWith = steps;
    const named = Object.fromEntries(Object.entries(given).map(([name, layer]) => [name, withStepKeys(layer, steps)]));
    if (isDeepStrictEqual(named, layers)) return;
    Object.assign(layers, named);
    rebuild();
  };
  return {
    nameSteps(read) {
      readSteps = read;
    },
    effective(overrides) {
      if (readSteps && usesNames) applyStepNames(readSteps());
      if (!Object.keys(base).length) return overrides;
      if (!merged || previous !== overrides) {
        previous = overrides;
        merged = { ...base, ...overrides };
      }
      return merged;
    },
    /** 'profile', 'site' or 'pack' when one of them set the mode; null for a choice of the administrator or no entry. */
    source(key, overrides) {
      if (Object.hasOwn(overrides ?? {}, key)) return null;
      return ['profile', 'site', 'pack'].find((name) => Object.hasOwn(layers[name], key)) ?? null;
    },
    /**
     * Checks the defaults against the current sources, once the organization exists. One default can serve several sites,
     * so an unknown operation is a warning. A mode the operation cannot run is refused in the setting and ignored in a
     * pack. `otherSites`: more sites join this organization, so a server logic may belong to one of them.
     */
    check({ setting: own, packs: withPacks = true, otherSites = false, operations, error, diagnostic, clock }) {
      const items = operations(),
        steps = items.filter((item) => item.kind === 'plugin-step');
      const byKey = (name, entries) => checkedStepKeys(entries, steps, { at: fields[name], error });
      const site = byKey('site', canonicalKeys(own));
      for (const name of ['pack', 'profile']) byKey(name, given[name]);
      const refused = (source, key, refusal) => {
        const unknown = refusal.status === 404;
        if (unknown && otherSites && key.startsWith('server-logic:')) return;
        if (!unknown && source === 'site') throw error(`operations.${key}: ${refusal.message}`, refusal.status);
        if (!unknown) {
          delete layers.pack[key];
          // Under a step name too, or the next change of the sources would bring it back.
          given.pack = Object.fromEntries(
            Object.entries(given.pack).filter(([name]) => !Object.hasOwn(withStepKeys({ [name]: null }, steps), key)),
          );
        }
        diagnostic({
          code: unknown ? 'OPERATION_DEFAULT_UNKNOWN' : 'OPERATION_DEFAULT_UNAVAILABLE',
          severity: 'warning',
          operationKey: key,
          message: `The default mode of ${key} from ${SOURCES[source]} is not used: ${refusal.message}`,
        });
      };
      const verify = (source, entries) => {
        for (const [key, value] of Object.entries(entries)) {
          if (Object.hasOwn(layers.profile, key) || (source === 'pack' && Object.hasOwn(layers.site, key))) continue;
          try {
            checkOperationOverrides({ [key]: value }, () => items, error, { clock });
          } catch (error_) {
            refused(source, key, error_);
          }
        }
      };
      verify('site', site);
      if (withPacks) verify('pack', { ...layers.pack });
      rebuild();
    },
  };
}
