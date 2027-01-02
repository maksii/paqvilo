// The `pluginRules` switches of startup profiles and companion services that change nothing: a declarative rule with
// `pluginSteps` stands aside while every step it names runs (organization-host.mjs), so the step modes already decide.
import { startupPresetChoice } from './config-keys.mjs';
import { stepRunsItself } from './exported-plugins.mjs';
import { runWithPackRegistries } from './extensions.mjs';
import { possibleModes } from './operation-keys.mjs';
import { presetBody } from './pack-rules.mjs';
import { hostInputs, resolvedOperations } from './plugin-step-report.mjs';
import { isStepName, stepsNamed, withStepKeys } from './plugin-step-names.mjs';
import { discoverPacks, presetLibrary } from './preset-registry.mjs';

/** Each place of `catalogue` that switches rules, with the operation maps that apply there, the last one strongest. */
function switchedPlaces(catalogue, args) {
  const places = [];
  const add = (place, { pluginRules }, operations, profile) => {
    if (Object.keys(pluginRules ?? {}).length)
      places.push({ place, rules: Object.keys(pluginRules), operations: operations.filter(Boolean), profile });
  };
  const services = (items, operations, profile) => {
    for (const service of items ?? [])
      add(`companion service ${service.name}`, service, [...operations, service.operations], profile);
  };
  services(catalogue.companionServices, []);
  for (const [name, profile] of Object.entries(catalogue.profiles ?? {})) {
    add(`startup profile ${name}`, profile, [profile.operations], name);
    services(profile.companionServices, [profile.operations], name);
  }
  return places.map(({ profile, ...place }) => ({
    ...place,
    preset: startupPresetChoice({ ...args, profile }, { catalogue }).preset,
  }));
}

/** `(id) => boolean`: whether a step runs with the operation maps of a place over the modes of a start without a profile. */
function stepsRunWith(steps, maps) {
  const chosen = Object.assign({}, ...maps.map((map) => withStepKeys(map, steps)));
  const running = new Set(
    steps
      .filter((item) => {
        const configuration = chosen[item.key] ?? item.configuration;
        const mode = chosen[item.key]?.mode ?? item.mode;
        // A step with cases counts only when it runs for every record.
        return possibleModes({ mode, configuration }).every((each) => stepRunsItself({ ...item, mode: each }));
      })
      .map((item) => item.id.toLowerCase()),
  );
  return (id) => {
    const named = isStepName(id) ? stepsNamed(id, steps) : [{ id }];
    return named.length === 1 && running.has(named[0].id.toLowerCase());
  };
}

/**
 * One information finding for the rules whose switch has no effect in any place that sets it, so that deleting the
 * entries, also those of a shared operation group, changes nothing. `settings` is as for hostInputs. A rule comes from
 * the startup preset of its place; one that only the kept state has is not judged.
 */
export async function ruleSwitchesWithoutEffect({ sources, portal = null, runtime, args, settings, catalogue }) {
  const places = switchedPlaces(catalogue ?? {}, args);
  if (!places.length) return [];
  const inputs = hostInputs({ ...args, profile: undefined }, settings);
  const { operations, diagnostics } = await resolvedOperations({ ...inputs, sources, portal, runtime });
  if (diagnostics.length) return []; // Its finding says that the modes are unknown.
  const steps = operations.filter((item) => item.kind === 'plugin-step');
  const packs = await discoverPacks({ project: inputs.project, portal, explicit: inputs.dataPacks });
  const effects = new Map();
  await runWithPackRegistries(packs.registries, async () => {
    const library = presetLibrary({ packs, portal, metadata: sources.solutionData });
    for (const { place, rules, operations: maps, preset } of places) {
      // Without running its factory: a rule that only the factory names is not judged.
      const known = presetBody({ presets: {} }, [library], preset, { declaredOnly: true })?.plugins ?? [];
      const runs = stepsRunWith(steps, maps);
      for (const id of rules) {
        const named = known.find((rule) => rule.id === id)?.pluginSteps ?? [];
        const effect = effects.get(id) ?? { places: [], needed: false };
        effect.places.push(place);
        effect.needed ||= !named.length || !named.every(runs);
        effects.set(id, effect);
      }
    }
  });
  const found = [...effects].filter(([, { needed }]) => !needed);
  if (!found.length) return [];
  const listed = found.map(([id, effect]) => `${id} (${effect.places.join(', ')})`).join(', ');
  const [rules, models] =
    found.length === 1 ? ['a rule that stands', 'it models'] : [`${found.length} rules that stand`, 'they model'];
  return [
    {
      code: 'SETTING_WITHOUT_EFFECT',
      severity: 'info',
      settings: found.map(([id, effect]) => ({ setting: `pluginRules.${id}`, places: effect.places })),
      message: `pluginRules switches ${rules} aside anyway, because every plug-in step ${models} runs there: ${listed}. Delete the entries, also from the operation groups; nothing changes.`,
    },
  ];
}
