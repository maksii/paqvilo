// A state takes any key in `settings` and reads only those below, so a key that is misspelt or written in the wrong place
// changes nothing. It stays a finding, never a refusal: existing states must load.
import { closeMatches } from './close-matches.mjs';
import { OBSERVED_CHOICES } from './observed-choices.mjs';
import { OBSERVED_KEYS } from './project-settings.mjs';

const SETTINGS = new Set([
  'associationPermissions',
  'autoNumberSeeds',
  'autoNumberSequences',
  'childPermissionRoles',
  'collation',
  'currencySymbol',
  'dateFormat',
  'dateTimeFormat',
  'fetchColumnValidation',
  'fetchJoinRowLimit',
  'fiscalCalendarStart',
  'fiscalPeriodType',
  'fiscalPeriodsPerYear',
  'formattedValueTimeZone',
  'languageCode',
  'permissionMode',
  'pluginSequences',
  'timeFormat',
  'timeZoneOffsetMinutes',
  'urlHistoryRedirects',
  'webFileCaching',
]);
const SIMULATOR = new Set([
  'componentSchemas',
  'contactRoles',
  'endpoints',
  'environmentVariables',
  'experimentPresets',
  'externalAssets',
  'externalFrameOrigins',
  'identity',
  'live',
  'mode',
  'pageMode',
  'permissionSource',
  'platformDefaults',
  'platformOverrides',
  'portalOverrides',
]);
const OBSERVED = new Set([...OBSERVED_KEYS, ...Object.keys(OBSERVED_CHOICES), 'observed']);
const SECTIONS = new Set(['mappings', 'permissions', 'personaCatalog', 'plugins', 'presets', 'simulator', 'tables']);

function advice(key) {
  if (SIMULATOR.has(key)) return `It belongs in the simulator section: write it as simulator.${key}.`;
  if (OBSERVED.has(key))
    return `It is an observed behaviour: write it under observed of the site (mirage.observed, or the observed option of createSimulator), not in the state.`;
  if (SECTIONS.has(key)) return `It is a section of the state beside settings, not a setting.`;
  if (key.includes('/')) return `A site setting of the portal goes under simulator.portalOverrides.settings.`;
  const [nearest] = closeMatches(key, [...SETTINGS, ...SIMULATOR, ...OBSERVED]);
  if (!nearest) return `The settings are ${[...SETTINGS].join(', ')}.`;
  let place = 'settings';
  if (SIMULATOR.has(nearest)) place = 'the simulator section';
  else if (OBSERVED.has(nearest)) place = 'observed of the site';
  return `The nearest known key is ${nearest}, in ${place}.`;
}

/** One STATE_SETTING_UNKNOWN finding for each key of the `settings` of a state that nothing reads. */
export function unknownStateSettingFindings(settings) {
  return Object.keys(settings ?? {})
    .filter((key) => !SETTINGS.has(key))
    .map((key) => ({
      code: 'STATE_SETTING_UNKNOWN',
      severity: 'warning',
      setting: key,
      message: `The settings of the state (initial.settings or a preset) have the unknown key '${key}', which is ignored. ${advice(key)}`,
    }));
}
