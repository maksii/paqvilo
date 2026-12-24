// The roles and column security profiles of a Solution source as members of its solution, as ImportSolution lists the ones of an
// archive. Masking rules get no row yet.
import { addSolutionComponents } from './dataverse-metadata-relationships.mjs';
import { securityComponents } from './dataverse-security.mjs';

const lower = (value) => String(value ?? '').toLowerCase();
const keyOf = ({ type, id }) => `${type}|${lower(id)}`;
const TYPE = { role: 20, fieldsecurityprofile: 70 };
// What a start listed of a solution, so that a member that was removed since stays out of it.
const listedKey = (solutionid) => `security/${lower(solutionid)}`;

/** Whether the source of a solution defines the role or profile (type 20 or 70): its root components are the ones the source states. */
export const isSourceSecurity = (state, solutionid, type, id) =>
  Boolean(state.dataverse?.sourceSolutions?.[listedKey(solutionid)]?.includes(keyOf({ type, id })));

/** Forgets that a start listed a deleted role or profile: when the source brings it back, it is a member again. */
export function forgetSourceSecurity(state, table, id) {
  const key = keyOf({ type: TYPE[table], id });
  for (const [listing, keys] of Object.entries(state.dataverse?.sourceSolutions ?? {}))
    if (listing.startsWith(listedKey('')) && keys.includes(key))
      state.dataverse.sourceSolutions[listing] = keys.filter((item) => item !== key);
}

/** Lists the roles and profiles that `source` defines for the solution row { solutionid, uniquename }, at each start. */
export function listSourceSecurity(api, source, { solutionid, uniquename }) {
  const { state } = api.store;
  const ours = ({ solution, solutions = [solution] }) => solutions.some((name) => lower(name) === lower(uniquename));
  const components = securityComponents(api.settings.organizationId, {
    securityRoles: source.securityRoles?.filter(ours),
    fieldSecurityProfiles: source.fieldSecurityProfiles?.filter(ours),
  });
  const known = state.dataverse.sourceSolutions;
  const listed = new Set(known[listedKey(solutionid)]);
  if (!components.length && !listed.size) return;
  const present = new Set(components.map(keyOf));
  const added = components.filter((component) => !listed.has(keyOf(component)));
  if (added.length) addSolutionComponents(api, uniquename, added, { defaultSolution: false });
  const gone = new Set([...listed].filter((key) => !present.has(key)));
  if (gone.size) dropMembers(state, solutionid, uniquename, gone);
  known[listedKey(solutionid)] = [...present];
}

// A role or profile that the source no longer has leaves the solution; its row stays, as a person may use it.
function dropMembers(state, solutionid, uniquename, gone) {
  const rows = state.tables.solutioncomponent ?? [];
  for (let at = rows.length - 1; at >= 0; at--)
    if (
      lower(rows[at].solutionid) === lower(solutionid) &&
      gone.has(keyOf({ type: rows[at].componenttype, id: rows[at].objectid }))
    )
      rows.splice(at, 1);
  const notes = state.dataverse.solutionComponents;
  if (notes?.[lower(uniquename)])
    notes[lower(uniquename)] = notes[lower(uniquename)].filter(
      ({ kind, name }) => !gone.has(keyOf({ type: TYPE[kind], id: name })),
    );
}
