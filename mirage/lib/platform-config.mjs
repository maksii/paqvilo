import { withoutEvidence } from './merge-settings.mjs';
import { validatePlatformOverrides } from './platform-setting-definitions.mjs';

/**
 * The organization settings of a project, validated and in a fixed order. An `evidence` text of an earlier version stays,
 * so that the runtime can report it once; applyPlatformConfig leaves it out.
 */
export function platformConfig(value, label = 'mirage.platform') {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  const values = withoutEvidence(value);
  validatePlatformOverrides(values);
  return {
    ...Object.fromEntries(Object.entries(structuredClone(values)).sort(([left], [right]) => left.localeCompare(right))),
    ...(value.evidence == null ? {} : { evidence: value.evidence }),
  };
}
export function applyPlatformConfig(state, value) {
  const configured = withoutEvidence(platformConfig(value));
  if (configured) {
    state.simulator ??= {};
    state.simulator.platformDefaults = configured;
  } else if (state.simulator) delete state.simulator.platformDefaults;
  return state;
}
