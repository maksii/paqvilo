import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { portalMetadataEntities, reapplySolutionMetadata } from './solution-metadata.mjs';
import { referencedTables } from './referenced-tables.mjs';
import { presetDescriptor } from './preset-registry.mjs';
import { liesWithin, spellings } from './path-spellings.mjs';

/** The tables whose Web API a site setting enables (`Webapi/<table>/enabled`). */
const webApiTablesOf = (portal) =>
  Object.entries(portal.settings ?? {})
    .filter(([name, value]) => /^Webapi\/[^/]+\/enabled$/i.test(name) && String(value).toLowerCase() === 'true')
    .map(([name]) => name.split('/')[1].toLowerCase());

/** True for a path that is `folder` or lies below it. */
export const isWithin = (file, folder) => liesWithin(spellings(file), spellings(folder));

/**
 * True when every changed path is a file of the portal export (or one a deployment profile's `pages` section reads) and
 * none of them is, or can become, an input of something else: a Solution layer, a control build, a client source. A path
 * counts in every spelling: the watcher reports a linked folder as configured, a Solution layer has its real path.
 */
export function onlyPortalPaths(changed, { sourceDir, pagesFiles = [], otherSources = [] }) {
  if (!changed.length) return false;
  const root = spellings(sourceDir),
    pages = new Set(pagesFiles.flatMap((file) => spellings(file))),
    others = otherSources.flatMap((file) => spellings(file));
  return changed.every((file) => {
    // A Solution that appears inside the portal folder adds a layer.
    if (/^(?:solution|customizations)\.xml$|\.zip$/i.test(path.basename(file))) return false;
    const names = spellings(file);
    return (names.some((name) => pages.has(name)) || liesWithin(names, root)) && !liesWithin(names, others);
  });
}

// The parts of a portal that only pages, the source index and the projected portal tables read. Every other part has to
// be unchanged for a content reload.
const CONTENT_PARTS = new Set([
  'pages',
  'templates',
  'snippets',
  'snippetTranslations',
  'settings',
  'webFiles',
  'webFilesWithoutContent',
  'pageTemplates',
  'inactivePageTemplates',
  'weblinks',
  'weblinkSets',
  'sitemarkers',
  'siteMarkers',
  'shortcuts',
  'redirects',
  'urlHistory',
  'forms',
  'lists',
  'advancedForms',
  'records',
  'diagnostics',
  'deploymentProfileFile',
  'computedProfileRevision',
  'profileChanges',
  'corrections',
]);
// Records that the permission model, the visitor's roles or the languages of the site are compiled from.
const ACCESS_RECORD =
  /^(?:website|webrole|tablepermission|entitypermission|columnpermission|columnpermissionprofile|websiteaccess|webpageaccesscontrolrule|websitelanguage|portallanguage|publishingstate|publishingstatetransitionrule)$/;
const FORM_RECORD = /^(?:basicform|advancedform|list)/;

const recordsMatching = (portal, pattern) => (portal.records ?? []).filter((record) => pattern.test(record.kind));
const accessRecords = (portal) =>
  (portal.records ?? []).filter(
    (record) =>
      ACCESS_RECORD.test(record.kind) || Object.keys(record).some((name) => /columnpermissionprofile/.test(name)),
  );
// What the form and view layouts of the Solutions are matched with (applySolutionMetadata).
const layoutInputs = (portal) => [
  portal.forms,
  portal.lists,
  portal.advancedForms,
  recordsMatching(portal, FORM_RECORD),
  (portal.pages ?? []).map((page) => [page.id, page.url]),
];

function otherPartsEqual(previous, next) {
  const names = new Set([...Object.keys(previous), ...Object.keys(next)]);
  return [...names].every((name) => CONTENT_PARTS.has(name) || isDeepStrictEqual(previous[name], next[name]));
}

// Saved presets are compacted against the library: the same descriptors give the same state. A saved full copy of a
// library preset is compared with its generated body, so it needs the full reload.
function presetsEqual(previous, next, saved) {
  const ids = Object.keys(previous);
  if (!isDeepStrictEqual(ids, Object.keys(next))) return false;
  if (ids.some((id) => !isDeepStrictEqual(presetDescriptor(previous, id), presetDescriptor(next, id)))) return false;
  return Object.entries(saved ?? {}).every(
    ([id, preset]) => preset?.userConfigured === true || preset?.builtin === true || !Object.hasOwn(next, id),
  );
}

// The tables the portal names and no Solution defines: the state and the findings have them (refreshReferencedTables).
const inferredTables = ({ portal, solutionData }) =>
  new Set([...referencedTables(portal)].filter((name) => !solutionData?.mappings?.[name]));

const profileBindings = (active) => [active.environmentVariables, active.connectionReferences];

/**
 * Decides whether the sources of a reload differ from the ones in force only in what pages read. A full reload also
 * reads the Solutions, applies them to the state and compiles the permissions. Each of those steps reads a known part
 * of the portal; when every such part is unchanged, the step would give what the state already has.
 *
 * `previous` and `next` hold `portal`, `generatedPresets`, `solutionData`, `activeProfiles` and, for `previous`,
 * `solutionMetadata`.
 * Returns the Solution metadata for the new portal (the same object when no layout input changed), or null when the full
 * reload is needed.
 */
export function contentReloadMetadata(previous, next, { savedPresets } = {}) {
  const unchanged =
    isDeepStrictEqual(portalMetadataEntities(previous.portal), portalMetadataEntities(next.portal)) &&
    isDeepStrictEqual(inferredTables(previous), inferredTables(next)) &&
    isDeepStrictEqual(webApiTablesOf(previous.portal), webApiTablesOf(next.portal)) &&
    otherPartsEqual(previous.portal, next.portal) &&
    isDeepStrictEqual(accessRecords(previous.portal), accessRecords(next.portal)) &&
    isDeepStrictEqual(profileBindings(previous.activeProfiles), profileBindings(next.activeProfiles)) &&
    presetsEqual(previous.generatedPresets, next.generatedPresets, savedPresets);
  if (!unchanged) return null;
  if (isDeepStrictEqual(layoutInputs(previous.portal), layoutInputs(next.portal))) return previous.solutionMetadata;
  return reapplySolutionMetadata(next.portal, previous.solutionMetadata);
}

/**
 * The projected portal tables (powerPagesTables) whose rows changed, or null when more than rows changed: a table's
 * columns, or a table with alternate keys, whose uniqueness is checked by the full reload.
 */
export function changedProjections(previous, next, mappings) {
  if (!isDeepStrictEqual(Object.keys(previous), Object.keys(next))) return null;
  const changed = {};
  for (const [entity, table] of Object.entries(next)) {
    const { rows: before, ...shape } = previous[entity],
      { rows, ...nextShape } = table;
    if (!isDeepStrictEqual(shape, nextShape)) return null;
    if (isDeepStrictEqual(before, rows)) continue;
    if (mappings[entity]?.alternateKeys?.length) return null;
    changed[entity] = table;
  }
  return changed;
}
