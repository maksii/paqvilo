// The tables that a portal export names, and what a state needs for them. mirage/docs/bootstrap-and-sources.md, "New tables".
import { activePermissions, portalField as field } from './portal-field.mjs';
import { mergedMapping } from './mapping-statements.mjs';
import { isRemovedMapping } from './solution-data.mjs';
import { SITE_MEMBERSHIPS } from './platform-tables.mjs';
import { membershipMapping } from './site-tables.mjs';
import { pluralizeEntitySetName, standardTable } from './solution-standard.mjs';

const MISSING = 'TABLE_METADATA_MISSING';
export const TABLE_NAME = /^[a-z][a-z0-9_]*$/i;

/** The tables an export names: in its table permissions, FetchXML templates, forms, lists and enabled Web API settings. */
export function referencedTables(portal) {
  const names = activePermissions(portal).map((record) => field(record, 'entitylogicalname'));
  for (const template of new Set(Object.values(portal.templates)))
    for (const match of template.source.matchAll(/<(?:entity|link-entity)\b[^>]*\bname\s*=\s*["'](\w+)["']/gi))
      names.push(match[1]);
  for (const form of [...portal.forms, ...portal.lists]) names.push(form.entityName);
  for (const [name, value] of Object.entries(portal.settings ?? {})) {
    const table = /^Webapi\/([a-z][a-z0-9_]*)\/enabled$/i.exec(name)?.[1];
    if (table && String(value).toLowerCase() === 'true') names.push(table);
  }
  return new Set(names.filter((name) => name && TABLE_NAME.test(name)).map((name) => name.toLowerCase()));
}

function inferredMapping(entity) {
  const standard = standardTable(entity);
  return {
    entitySet: standard?.entitySet ?? pluralizeEntitySetName(entity),
    entitySetSource: standard ? 'dataverse-reference' : 'pluralized',
    idColumn: standard?.primaryIdAttribute ?? `${entity}id`,
    idColumnSource: standard ? 'dataverse-reference' : 'convention',
    ...(standard?.primaryNameAttribute ? { nameColumn: standard.primaryNameAttribute } : {}),
    relationships: {},
    inferred: true,
  };
}

function withoutColumnFacts(imported) {
  const { fieldMetadata: _fields, schemaComplete: _complete, ...mapping } = imported; // NOSONAR: binding is excluded from the rest object or is a placeholder
  return structuredClone(mapping);
}

// The platform has the web role memberships, and the site derives their rows until one changes: only the mapping is added.
function nameMembership(state, entity, metadata) {
  const stored = state.mappings[entity];
  if (stored && !isRemovedMapping(stored)) return;
  const imported = metadata?.mappings?.[entity];
  state.mappings[entity] = imported ? withoutColumnFacts(imported) : membershipMapping(entity, stored);
}

// A table that no Solution layer defines: its inferred mapping, and the finding about it.
function inferTable(state, entity, metadata) {
  const inferred = inferredMapping(entity);
  // A table that lost its Solution is named by the portal alone, as at a start without that Solution.
  if (isRemovedMapping(state.mappings[entity])) state.mappings[entity] = inferred;
  const stored = (state.mappings[entity] ??= inferred);
  // A data pack that came first can leave its entity set or key open, as it can when the name came first.
  if (stored.userConfigured !== true && (stored.entitySet == null || stored.idColumn == null))
    state.mappings[entity] = mergedMapping(inferred, stored);
  const mapping = state.mappings[entity];
  if (!metadata?.mappings || mapping.entitySet !== inferred.entitySet || mapping.idColumn !== inferred.idColumn)
    return [];
  return [
    {
      code: MISSING,
      entity,
      entitySet: mapping.entitySet,
      message:
        'The portal references this table, but no selected solution layer defines it; its entity set and primary key use the documented Dataverse catalogue or the pluralization fallback.',
    },
  ];
}

/** The mapping that the sources alone give a table, as `table => mapping`; undefined for one that they do not name. */
export function sourceMappings(portal, metadata) {
  const named = portal?.templates ? referencedTables(portal) : new Set();
  return (entity) => {
    const imported = metadata?.mappings?.[entity];
    if (imported) return withoutColumnFacts(imported);
    if (!named.has(entity)) return undefined;
    return SITE_MEMBERSHIPS.includes(entity) ? membershipMapping(entity) : inferredMapping(entity);
  };
}

/**
 * Add what `state` lacks of the tables these portals name: a mapping and an empty table. A mapping or table the state
 * has stays as it is, but for an entity set or key that it lacks, so a kept state gets the tables its sources name since.
 * Returns the findings about the tables that no Solution layer defines, without those whose mapping in the state is not
 * the inferred one.
 */
export function addReferencedTables(state, portals, metadata) {
  const findings = [];
  const named = new Set(portals.flatMap((portal) => [...referencedTables(portal)]));
  for (const entity of SITE_MEMBERSHIPS) if (named.delete(entity)) nameMembership(state, entity, metadata);
  for (const entity of named) {
    const imported = metadata?.mappings?.[entity];
    if (imported && !state.mappings[entity]) {
      state.mappings[entity] = withoutColumnFacts(imported);
    }
    if (!imported) findings.push(...inferTable(state, entity, metadata));
    // Asking for the key hands no table out (state-tracking.mjs): a start copies only the tables it changes.
    if (!Object.hasOwn(state.tables, entity)) state.tables[entity] = [];
  }
  return findings.sort((a, b) => (a.entity < b.entity ? -1 : 1));
}

/** addReferencedTables for a state in force, whose findings about earlier sources are replaced. */
export function refreshReferencedTables(state, portals, metadata) {
  const findings = addReferencedTables(state, portals, metadata);
  const others = (state.simulator.importDiagnostics ?? []).filter(({ code }) => code !== MISSING);
  state.simulator.importDiagnostics = [...findings, ...others];
  return state;
}
