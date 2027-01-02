// The `evidence` texts of a configuration. Earlier versions required a note beside mirage.observed, mirage.platform and
// some entries of them. Nothing reads it now: a file that still has it loads, and one finding names the places. The
// settings drop it with withoutEvidence() and withoutConfigEvidence() (merge-settings.mjs).

const isMap = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const hasEvidence = (value) => isMap(value) && value.evidence != null;

// The observed settings whose entries could each have a text.
const OBSERVED_ENTRIES = ['sdkMessages', 'pluginSources', 'businessLogicOwnership'];
const NAMED_PLACES = 10;

const entryPlaces = (map, at) =>
  isMap(map)
    ? Object.entries(map)
        .filter(([, entry]) => hasEvidence(entry))
        .map(([id]) => `${at}.${id}`)
    : [];

const observedEntryPlaces = (observed, at) =>
  OBSERVED_ENTRIES.flatMap((name) => entryPlaces(observed?.[name], `${at}.${name}`));

function settingPlaces({ observed, platform, connections }, prefix = '') {
  return [
    ...(hasEvidence(observed) ? [`${prefix}observed`] : []),
    ...observedEntryPlaces(observed, `${prefix}observed`),
    ...entryPlaces(observed?.profiles, `${prefix}observed.profiles`),
    ...Object.entries(isMap(observed?.profiles) ? observed.profiles : {}).flatMap(([id, values]) =>
      observedEntryPlaces(values, `${prefix}observed.profiles.${id}`),
    ),
    ...(hasEvidence(platform) ? [`${prefix}platform`] : []),
    ...entryPlaces(connections, `${prefix}connections`),
  ];
}

function placesOf(settings) {
  const portals = Array.isArray(settings.portals) ? settings.portals : [];
  return [
    ...settingPlaces(settings),
    // A portal entry has no connections of its own.
    ...portals.flatMap((portal, index) =>
      isMap(portal)
        ? settingPlaces({ observed: portal.observed, platform: portal.platform }, `portals[${index}].`)
        : [],
    ),
  ];
}

const CONFIG_EVIDENCE_UNUSED = 'CONFIG_EVIDENCE_UNUSED';

/** One information finding for all `evidence` texts of these settings (a project document or runtime options), or none. */
export function configEvidenceFindings(settings, file) {
  const places = isMap(settings) ? placesOf(settings) : [];
  if (!places.length) return [];
  const more = places.length - NAMED_PLACES;
  const named = places.slice(0, NAMED_PLACES).join(', ') + (more > 0 ? ` and ${more} more` : '');
  return [
    {
      code: CONFIG_EVIDENCE_UNUSED,
      severity: 'info',
      ...(file ? { file } : {}),
      places,
      message: `The evidence text has no effect in ${named}. Delete it, or keep it as a YAML comment.`,
    },
  ];
}

/** Those findings of a loaded project file, whose settings no longer have the texts. */
export const configEvidenceFindingsOf = (project) =>
  (project?.diagnostics ?? []).filter(({ code }) => code === CONFIG_EVIDENCE_UNUSED);
