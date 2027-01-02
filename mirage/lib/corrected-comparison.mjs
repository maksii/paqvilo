// The comparison of a deployment profile as a run with the corrections of the site sees it, and what became of each
// correction. compare-hosted reads it: an entry that does not apply repairs nothing.
import { accessSettingOfVariable } from './access-facts.mjs';
import { namedRoles } from './corrections-apply.mjs';
import { correctionRows } from './corrections-report.mjs';
import { VARIABLE, createdIdOf, isRoleField, selectsProfile } from './corrections.mjs';
import { loadDeploymentProfiles, withCorrectedSolution, withCorrectedVariables } from './deployment-profiles.mjs';
import { portalField, portalRecordId } from './portal-field.mjs';
import { canonical, profileRow, recordKey, solutionVariables } from './profile-comparison.mjs';
import { importProfiledPortal } from './profiled-portal.mjs';

const VARIABLE_KIND = 'environmentvariable';
const lower = (value) => String(value).toLowerCase();

/** The profile `id` (null: the export alone) with the corrections, and the portal and variables they leave. */
async function correctedRun({ solutions }, { id, exportedName, profileConfig, corrections, inputs }) {
  // An entry for a profile that only the export has names it, as a start with that profile reads it.
  const loaded = await loadDeploymentProfiles(
    profileConfig,
    { profile: exportedName ? null : id },
    { corrections, profileName: exportedName },
  );
  const definitions = solutions ? await solutionVariables(await withCorrectedSolution(loaded, solutions.scan)) : [];
  const active = withCorrectedVariables(loaded, definitions);
  const portal = inputs.sourceDir
    ? await importProfiledPortal(inputs.sourceDir, active, { ...inputs.facts, profileName: exportedName })
    : null;
  return { active, definitions, portal };
}

/** What the rows of a record of the run have in common. */
function basisOf(record, languages) {
  const languageId = portalRecordId(portalField(record, `${record.kind}languageid`));
  return {
    key: record.name,
    kind: record.kind,
    recordId: record.id,
    ...(languageId ? { language: languages.get(languageId) ?? languageId } : {}),
    record,
  };
}

/** The rows of the records that a correction changed, and of those that it made. */
async function recordRowsOf(comparison, { id, portal, applied, fields }) {
  const changed = new Set(applied.map(({ target, record }) => recordKey({ kind: target.table, ...record })));
  const records = new Map(portal.records.map((record) => [recordKey(record), record]));
  const rows = comparison.rows.filter(({ kind }) => kind !== VARIABLE_KIND);
  const known = new Set(rows.map(({ record }) => recordKey(record)));
  const kept = await Promise.all(
    rows.map((row) => {
      const key = recordKey(row.record);
      return changed.has(key) ? profileRow(row, id, records.get(key)) : row;
    }),
  );
  const added = await Promise.all(
    [...changed]
      .filter((key) => !known.has(key) && records.has(key))
      .flatMap((key) => {
        const record = records.get(key);
        const basis = basisOf(record, comparison.languages);
        return (fields.get(record.kind) ?? ['statecode']).map((field) => profileRow({ ...basis, field }, id, record));
      }),
  );
  return [...kept, ...added];
}

function variableRowsOf(comparison, { id, active, definitions, applied }) {
  const rows = comparison.rows.filter(({ kind }) => kind === VARIABLE_KIND);
  const changed = new Set(
    applied.filter(({ target }) => target.table === VARIABLE).map(({ target }) => lower(target.record)),
  );
  const names = new Set(rows.map(({ key }) => lower(key)));
  const added = definitions
    .filter(({ schemaName }) => changed.has(lower(schemaName)) && !names.has(lower(schemaName)))
    .map(({ schemaName }) => ({
      key: schemaName,
      kind: VARIABLE_KIND,
      field: 'value',
      defined: true,
      accessSetting: accessSettingOfVariable(comparison.boundSettings, schemaName),
    }));
  const valueOf = (key) => {
    const own = Object.entries(active.environmentVariables).find(([name]) => lower(name) === lower(key));
    const { value, defaultValue } = definitions.find(({ schemaName }) => lower(schemaName) === lower(key)) ?? {};
    return canonical(own?.[1] ?? value ?? defaultValue);
  };
  return [...rows, ...added].map((row) => {
    if (!changed.has(lower(row.key))) return row;
    const text = valueOf(row.key);
    return { ...row, values: { export: text, profiles: new Map([[id, text]]) }, from: new Map([[id, 'profile']]) };
  });
}

const FIELDS = {
  active: () => ['statecode'],
  create: ({ create }) => ['statecode', ...Object.keys(create.fields ?? {})],
};

/** The IDs of the web roles that an entry names, chosen as the run chose them. */
const roleMembers = (names, portal) => names.map((name) => namedRoles([name], portal).roles?.[0].id ?? name);

/**
 * What an entry says of the hosted site, for correction-outcomes.mjs: `rows`, one for each field that it names with the
 * value that the run has, and the `replace` steps or the `roles` that it adds or removes. A variable has no rows.
 */
async function claimOf(stated, { target, record: found }, { id, portal, languages }) {
  if (target.table === VARIABLE)
    return { rows: [], valueless: Boolean(stated.create && stated.create.value === undefined) };
  const key = found && recordKey({ kind: target.table, ...found });
  const record = key && portal?.records.find((item) => recordKey(item) === key);
  if (!record) return { rows: [] };
  const basis = basisOf(record, languages);
  const fields = FIELDS[stated.change]?.(stated) ?? [stated.field];
  const members = stated.include ?? stated.exclude;
  return {
    rows: await Promise.all(fields.map((field) => profileRow({ ...basis, field }, id, record))),
    ...(stated.replace ? { replace: stated.replace } : {}),
    ...(members && isRoleField(stated.field) ? { roles: roleMembers(members, portal) } : {}),
  };
}

/**
 * `comparison` (compareDeploymentProfiles) with the values that the profile `id` has after the corrections of the site, in
 * `comparison`, and in `entries` a row for each correction with its `status` in such a run, the `members` that it adds
 * or removes and its `claim` (claimOf). Entries for other profiles are left out. `exportedName` is the name of a profile
 * file that only the export has, and `fields` maps a kind to its compared fields.
 */
export async function correctedComparison(comparison, options) {
  const { active, definitions, portal } = await correctedRun(comparison, options);
  const plan = active.corrections;
  const own = new Map(
    plan.entries
      .filter((entry) => selectsProfile(entry, plan.profileConfig, plan.profile))
      .map((entry) => [entry.id, entry]),
  );
  const rows = correctionRows(plan, { portal, variables: active.variableCorrections }).filter(({ id }) => own.has(id));
  const entries = await Promise.all(
    rows.map(async (row) => {
      const stated = own.get(row.id);
      const claim = await claimOf(stated, row, { id: options.id, portal, languages: comparison.languages });
      return { ...row, ...createdIdOf(stated), members: stated.include ?? stated.exclude, claim };
    }),
  );
  const applied = entries.filter(({ status }) => status === 'applied');
  const run = { id: options.id, fields: options.fields, active, definitions, portal, applied };
  const records = portal ? await recordRowsOf(comparison, run) : [];
  return { entries, comparison: { ...comparison, rows: [...records, ...variableRowsOf(comparison, run)] } };
}
