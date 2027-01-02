// What each deployment profile gives for every key that a profile or the export sets, and where the profiles drift apart.
// It states facts: it cannot know which value is right, and it prints no value that could be a secret or an address.
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { globToRegExp } from '../../lense/resolver.mjs';
import { accessSettingOfVariable } from './access-facts.mjs';
import { looksSecret } from './companion-redaction.mjs';
import { secretNameOf } from './record-secret-names.mjs';
import { correctedProfile } from './corrected-profile.mjs';
import { correctionTargets, correctionsOf, targetName } from './correction-target.mjs';
import {
  expectedBranchesOf,
  extendedProfiles,
  loadDeploymentProfiles,
  resolveDeploymentProfiles,
} from './deployment-profiles.mjs';
import { importPortal, profileRecords } from './importer.mjs';
import { portalWebsiteId } from './dataset-permissions.mjs';
import { isPagesModule } from './pages-profile-module.mjs';
import { PortalSourceCache } from './portal-source-cache.mjs';
import { portalField, portalRecordId } from './portal-field.mjs';
import { isSecretDefinition } from './secret-resolver.mjs';

const VARIABLE = 'environmentvariable';
// Connection references are never compared.
const COMPARED_SECTIONS = ['pages', 'environmentVariables'];
// The fields that are compared for each record of these kinds; any other field and kind only where a profile sets it.
const MAIN_FIELDS = new Map([
  ['contentsnippet', ['value']],
  ['sitesetting', ['value']],
  ['sitemarker', ['pageid']],
  ['webfile', ['statecode']],
  ['webtemplate', ['source']],
  ['webpage', ['copy']],
]);
// Fields whose text can lie in a file beside the record. The importer reads it for active records only.
const SIDE_FILES = new Map([
  ['copy', 'copy.html'],
  ['customcss', 'custom_css.css'],
  ['customjavascript', 'custom_javascript.js'],
  ['summary', 'summary.html'],
  ['value', 'value.html'],
  ['source', 'source.html'],
]);
const GUID = /^\{?[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\}?$/i;
const FLAG = /^(?:true|false|yes|no|on|off)$/i;
const NUMBER = /^-?\d{1,9}(?:\.\d{1,4})?$/;
// Letters without a space, at least two: a single letter stands for a value that is not printed.
const OPTION = /^[a-z]{2,20}(?:[_-][a-z]{1,20}){0,2}$/i;
const OPTION_LENGTH = 24;

const lower = (value) => String(value).toLowerCase();
const byText = (a, b) => a.localeCompare(b, 'en');
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

/** A value as text, so that equal values are equal in every layout of an export; null when nothing is set. */
export function canonical(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object')
    return value.id || value.value ? portalRecordId(value) : JSON.stringify(value).replaceAll('\r\n', '\n');
  const text = String(value).replaceAll('\r\n', '\n');
  return GUID.test(text) ? portalRecordId(text) : text;
}

/** The first of these files that can be read, or null. */
async function firstFile(files, encoding) {
  for (const file of files) {
    const content = await fs.readFile(file, encoding).catch(() => null);
    if (content !== null) return content;
  }
  return null;
}

/** The hash of the content that a web file has with a profile, or null without content. */
async function webFileContent(record) {
  const supplied = record._suppliedFile;
  if (supplied) return sha256(supplied.content ?? (await fs.readFile(supplied.file)));
  const file = String(record._file ?? '');
  const beside = [record.filename, record.name].filter(Boolean).map((name) => path.basename(String(name)));
  const names = [path.basename(file).replace(/\.webfile\.ya?ml$/i, ''), ...beside];
  if (record._attachment?.name) names.push(path.join('filecontent', path.basename(record._attachment.name)));
  const content = await firstFile(
    names.map((name) => path.join(path.dirname(file), name)).filter((name) => name !== file),
  );
  return content === null ? null : sha256(content);
}

/** The value a record has for a field, from the profile, the file beside the record or the record itself. */
async function fieldValue(record, field) {
  if (!record) return null;
  if (record.kind === 'webfile' && field === 'filecontent') return webFileContent(record);
  if (field === 'statecode') return Number(portalField(record, 'statecode', 0)) === 1 ? 'inactive' : 'active';
  if (Object.hasOwn(record._profileFields ?? {}, field)) return canonical(record._profileFields[field]);
  const served = record._fieldOrigins?.[field];
  if (served) return canonical(served.value);
  const beside = SIDE_FILES.get(field);
  const stem = String(record._file ?? '').replace(/\.ya?ml$/i, '');
  const text = beside && stem !== record._file ? await firstFile([`${stem}.${beside}`], 'utf8') : null;
  return canonical(text || portalField(record, field));
}

export const recordKey = ({ kind, id, name }) => `${kind}\0${id ?? 'name:' + name}`;
const exportedName = (record) => String(record._originalName || record.name || record.id || '');
/** The fields a profile sets on a record; the name identifies it. */
const patchedFields = (record) => Object.keys(record._profileFields ?? {}).filter((field) => field !== 'name');

const recordMap = (records) => new Map(records.map((record) => [recordKey(record), record]));

/** The export, or the export with the pages files of one profile, as a map of its records. */
async function readRecords({ sourceDir, facts }, sources, profile = null) {
  if (!sourceDir) return { records: new Map(), diagnostics: [], languages: new Map(), sourceDir: null };
  const portal = await importPortal(sourceDir, {
    ...facts,
    sources,
    ...(profile ? { deploymentProfile: profile.name, deploymentProfileFile: profile.pagesFile } : {}),
  });
  return {
    records: recordMap(portal.records),
    boundSettings: portal.settingEnvironmentVariables,
    exported: portal.records,
    portal,
    diagnostics: portal.diagnostics,
    websiteId: portalWebsiteId(portal),
    languages: new Map(portal.websiteLanguages.map(({ id, code }) => [id, code])),
    sourceDir: portal.sourceDir,
  };
}

/** The Solutions with the variables they define, each with its exported value; null without a Solution. */
async function readSolutions({ solutionRoots = [], solutionOrder, analysisLimits, solutionCacheFile }) {
  if (!solutionRoots.length) return null;
  const { scanSolutionSources, buildSolutionSchema } = await import('./solution-schema.mjs');
  const scan = await scanSolutionSources(solutionRoots, {
    order: solutionOrder,
    analysisLimits,
    cacheFile: solutionCacheFile,
  });
  const schema = buildSolutionSchema(scan, {});
  return { scan, schema, layers: scan.layers, environmentVariables: schema.environmentVariables };
}

/** The variables that a scan of the Solutions defines. */
export async function solutionVariables(scan) {
  const { buildSolutionSchema } = await import('./solution-schema.mjs');
  return buildSolutionSchema(scan, {}).environmentVariables;
}

/** The export with the pages files of one profile. A list of patches needs no second import of the export. */
async function patchedRecords(base, profile, { inputs, sources }) {
  if (!base.sourceDir) return base;
  const files = [profile.pagesFile].flat();
  if (files.some((file) => isPagesModule(file))) return readRecords(inputs, sources, profile);
  const { records, diagnostics } = await profileRecords(base.exported, files, profile.name);
  return { ...base, records: recordMap(records), diagnostics };
}

const realPath = (file) => fs.realpath(file).catch(() => path.resolve(file));

/** The profile files in the `deployment-profiles` folder of the export that no configured profile names. */
async function unregisteredFiles(config, sourceDir) {
  if (!sourceDir) return [];
  const folder = path.join(sourceDir, 'deployment-profiles');
  const names = await fs.readdir(folder).catch(() => []);
  const configured = Object.values(config.profiles).flatMap((sources) => Object.values(sources).flat());
  const registered = new Set(await Promise.all(configured.map(realPath)));
  const files = await Promise.all(
    names
      .filter((name) => /\.ya?ml$/i.test(name))
      .toSorted(byText)
      .map(async (name) => ({
        name: name.replace(/(?:\.deployment)?\.ya?ml$/i, ''),
        file: await realPath(path.join(folder, name)),
      })),
  );
  return files.filter(({ file }) => !registered.has(file));
}

/** One profile with its variables and the records it makes of the export, or with the reason it is not compared. */
async function readProfile({ id, name, config, exported }, base, context) {
  const ancestors = extendedProfiles(config, name);
  const expectedBranch = expectedBranchesOf(config, name);
  const entry = {
    id,
    ...(ancestors.length ? { extends: ancestors } : {}),
    ...(expectedBranch ? { expectedBranch } : {}),
    ...(exported ? { exported } : {}),
  };
  try {
    const { environmentVariables, pagesFile } = await loadDeploymentProfiles(config, { profile: name });
    const portal = pagesFile ? await patchedRecords(base, { name, pagesFile }, context) : base;
    const variables = new Map(Object.entries(environmentVariables).map(([key, value]) => [lower(key), { key, value }]));
    // A profile file that only the export has is none that a correction, or a start, can name.
    const corrected = exported ? null : await correctedProfile(config, name, context);
    if (corrected?.records) corrected.records = recordMap(corrected.records);
    return { ...entry, compared: true, portal, variables, corrected };
  } catch (error) {
    return { ...entry, compared: false, error: error.message };
  }
}

/** Whether one of the names lists a row: by its key, by `kind:key`, or by a pattern of globToRegExp(). */
function listsRow(listed) {
  const exact = new Set(listed.map(lower));
  const patterns = listed.filter((name) => /[*?]/.test(name)).map((name) => globToRegExp(name));
  return ({ kind, key }) =>
    [key, `${kind}:${key}`].some((name) => exact.has(lower(name)) || patterns.some((pattern) => pattern.test(name)));
}

/** What `differs` says of a row: whether its values are meant to differ, and whether a profile may also lack the variable. */
function intendedKeys(differs) {
  const differing = listsRow(differs.map((entry) => entry.key ?? entry));
  const missing = listsRow(differs.filter(({ orMissing }) => orMissing).map(({ key }) => key));
  return (row) => ({ values: differing(row), missing: missing(row) });
}

/** Whether these values of a row differ, and the profiles that have none for a variable that others set. */
function difference({ kind }, profiles) {
  const values = [...profiles.values()];
  const isVariable = kind === VARIABLE;
  const set = isVariable ? values.filter(Boolean) : values;
  const lacking = isVariable && set.length ? [...profiles].filter(([, value]) => !value).map(([id]) => id) : [];
  return { disagrees: new Set(set).size > 1, lacking };
}

/** The value that a correction gives a profile for a row, with its id, or null. */
async function correctedValue({ corrected, portal }, row) {
  if (!corrected) return null;
  if (row.kind === VARIABLE) {
    const found = corrected.variables.get(lower(row.key));
    return found ? { id: found.id, value: canonical(found.value) } : null;
  }
  const record = corrected.records?.get(row.identity);
  const own = record?._corrections;
  const isNew = record && !portal.records.has(row.identity);
  const by = own?.[row.field] ?? (isNew ? Object.values(own ?? {})[0] : null);
  return by ? { id: by.id, value: await fieldValue(record, row.field) } : null;
}

/**
 * The corrections that change a differing row, and which parts of the difference they close: with them the profiles no
 * longer disagree (`disagrees`), or none lacks the variable any more (`lacking`).
 */
async function correctedDifference(row, profiles) {
  const values = new Map(row.values.profiles);
  const ids = new Set();
  for (const profile of profiles) {
    const corrected = await correctedValue(profile, row);
    if (!corrected) continue;
    values.set(profile.id, corrected.value);
    ids.add(corrected.id);
  }
  if (!ids.size) return null;
  const left = difference(row, values);
  return { ids: [...ids], disagrees: !left.disagrees, lacking: !left.lacking.length };
}

/**
 * The entries that are meant for a difference and leave it: `{ id, status }`, `applied` for one that gives a value with which
 * the profiles still differ. An entry that a profile does not need leaves nothing open there.
 */
function unrepairedBy(row, profiles) {
  const meant = profiles
    .flatMap(({ corrected }) => correctionsOf(row, corrected?.entries ?? []))
    .filter(({ status }) => status !== 'not-needed')
    .map(({ id, status }) => ({ id, status }));
  return [...new Map(meant.map((entry) => [`${entry.id}\0${entry.status}`, entry])).values()];
}

/** `meantToDiffer` is for the values alone: such a row is `intended` only when no profile lacks a variable that it must have. */
async function assess(row, intentionOf, profiles) {
  const { disagrees, lacking } = difference(row, row.values.profiles);
  const result = disagrees || lacking.length ? 'differs' : 'equal';
  const meant = intentionOf(row);
  const meantToDiffer = result === 'differs' && meant.values;
  const intended = meantToDiffer && (!lacking.length || meant.missing);
  const corrections = result === 'differs' && !intended ? await correctedDifference(row, profiles) : null;
  const handled = Boolean(
    corrections && (!disagrees || meantToDiffer || corrections.disagrees) && (!lacking.length || corrections.lacking),
  );
  const unrepaired = result === 'differs' && !intended && !handled ? unrepairedBy(row, profiles) : [];
  return Object.assign(row, { disagrees, lacking, result, meantToDiffer, intended, corrections, handled, unrepaired });
}

async function recordRow({ records, languages }, profiles, identity, field) {
  const exported = records.get(identity);
  const found = profiles.map((profile) => [profile.id, profile.portal.records.get(identity)]);
  const record = exported ?? found.find(([, item]) => item)[1];
  const values = new Map();
  const from = new Map();
  for (const [id, item] of found) {
    values.set(id, await fieldValue(item, field));
    from.set(id, Object.hasOwn(item?._profileFields ?? {}, field) ? 'profile' : 'export');
  }
  const languageId = portalRecordId(portalField(record, `${record.kind}languageid`));
  return {
    identity,
    key: exportedName(record),
    kind: record.kind,
    ...(record.id ? { recordId: record.id } : {}),
    ...(languageId ? { language: languages.get(languageId) ?? languageId } : {}),
    field,
    record,
    // Why a value is absent: the record itself, or only this field of it.
    absentFrom: new Set(found.filter(([, item]) => !item).map(([id]) => id)),
    values: { export: await fieldValue(exported, field), profiles: values },
    from,
    records: new Map(found),
  };
}

/** A row with the value of `record` for the profile `id` and for the export alone. */
export async function profileRow(row, id, record) {
  const value = await fieldValue(record, row.field);
  return {
    ...row,
    record,
    absentFrom: new Set(),
    values: { export: value, profiles: new Map([[id, value]]) },
    from: new Map([[id, 'profile']]),
    records: new Map([[id, record]]),
  };
}

/** The rows of all records of the listed kinds and of every other record and field that a profile sets. */
async function recordRows(base, profiles, mainFields) {
  const fields = new Map();
  const add = (identity, field) => fields.set(identity, (fields.get(identity) ?? new Set()).add(field));
  for (const [identity, { kind }] of base.records) for (const field of mainFields.get(kind) ?? []) add(identity, field);
  for (const { portal } of profiles)
    for (const [identity, record] of portal.records) for (const field of patchedFields(record)) add(identity, field);
  const rows = [];
  for (const [identity, names] of fields)
    for (const field of names) rows.push(await recordRow(base, profiles, identity, field));
  return rows;
}

const isSecretVariable = ({ type, secretStore }) => isSecretDefinition({ type, secretstore: secretStore });

/** What each variable and setting is used for (secret-uses.mjs), and the variable of each setting that has one. */
async function usesOfValues({ portal, boundSettings }, solutions, profiles) {
  const { boundPairs, usingTexts, valueUses } = await import('./secret-uses.mjs');
  const definitions = solutions?.environmentVariables ?? [];
  const defined = definitions.map(({ schemaName }) => schemaName);
  const set = profiles.flatMap(({ variables }) => [...variables.values()].map(({ key }) => key));
  const variables = [...new Map([...set, ...defined].map((name) => [lower(name), name])).values()];
  const settings = (portal?.records ?? []).filter(({ kind }) => kind === 'sitesetting').map(({ name }) => name);
  const bindings = boundPairs(boundSettings, variables);
  const uses = valueUses([...variables, ...settings.filter(Boolean)], {
    bindings,
    secrets: definitions.filter(isSecretVariable).map(({ schemaName }) => schemaName),
    texts: await usingTexts({ portal, layers: solutions?.layers }),
  });
  return { uses, bindings };
}

function variableRows(definitions, profiles, boundSettings) {
  const defined = new Map(definitions.map((definition) => [lower(definition.schemaName), definition]));
  const names = new Map([...defined].map(([name, { schemaName }]) => [name, schemaName]));
  for (const { variables } of profiles)
    for (const [name, { key }] of variables) if (!names.has(name)) names.set(name, key);
  return [...names].map(([name, key]) => {
    const definition = defined.get(name);
    const exported = canonical(definition?.value ?? definition?.defaultValue);
    const own = (profile) => profile.variables.get(name);
    return {
      key,
      kind: VARIABLE,
      field: 'value',
      defined: Boolean(definition),
      // The setting that decides who may read or write by this variable, for the suggested corrections.
      accessSetting: accessSettingOfVariable(boundSettings, key),
      secret: Boolean(definition) && isSecretVariable(definition),
      absentFrom: new Set(),
      values: {
        export: exported,
        profiles: new Map(
          profiles.map((profile) => [profile.id, own(profile) ? canonical(own(profile).value) : exported]),
        ),
      },
      from: new Map(profiles.map((profile) => [profile.id, own(profile) ? 'profile' : 'export'])),
    };
  });
}

/** Whether a value of the row is never shown, however short it is: by its type, its name, its text or what it is used for. */
export const isSecretRow = (row, value) =>
  Boolean(row.secret) ||
  (Boolean(value) &&
    [secretNameOf(row.kind, row.key, row.field, value), ...(row.usedFor ?? [])].some((name) =>
      looksSecret(name, value),
    ));

// A flag tells nothing where only the name of a setting looks secret. The type of a Secret variable is certain.
const isPrinted = (row, value) =>
  !row.secret &&
  row.field !== 'filecontent' &&
  (FLAG.test(value) ||
    ((NUMBER.test(value) || (value.length <= OPTION_LENGTH && OPTION.test(value))) && !isSecretRow(row, value)));

/** A, B, ... Z, AA, AB, ... */
const letters = (index) =>
  (index >= 26 ? letters(Math.floor(index / 26) - 1) : '') + String.fromCodePoint(65 + (index % 26));

/** What a report shows for each value of one row: a flag, number or short option as it is, any other value as a letter. */
export function shownValues(row) {
  const hidden = new Map();
  return (value) => {
    if (value === null) return { state: 'missing' };
    if (value === '') return { state: 'empty' };
    if (isPrinted(row, value)) return { state: 'shown', value };
    if (!hidden.has(value)) hidden.set(value, letters(hidden.size));
    return { state: 'hidden', value: hidden.get(value) };
  };
}

function withCells(row) {
  const shown = shownValues(row);
  row.export = shown(row.values.export);
  row.profiles = Object.fromEntries(
    [...row.values.profiles].map(([id, value]) => [id, { from: row.from.get(id), ...shown(value) }]),
  );
  return row;
}

/** The text of one value in a table or a finding. */
export const cellText = ({ state, value }) => value ?? state;

const subjectOf = ({ key, kind, language, field, target }) => ({
  key,
  kind,
  ...(language ? { language } : {}),
  field,
  target,
});
const fieldText = (field) => (field === 'statecode' ? 'state' : field);
/** The name of a row for an id, which stays the same whatever else is compared. */
export function rowName({ key, kind, field, language }) {
  const place = language ? `${key} [${language}]` : key;
  return field === 'value' ? place : `${kind} ${place} ${fieldText(field)}`;
}
/** The name of a row in a table or a finding: with the target that a correction of it takes. */
export function rowTitle({ label, ...row }) {
  const place = targetName(label ?? row.key, row, row.target);
  if (row.field === 'value') return place;
  // A target names its kind.
  const parts = [place.startsWith('{') ? '' : row.kind, place, row.field === null ? '' : fieldText(row.field)];
  return parts.filter(Boolean).join(' ');
}

/** What a report says of the corrections that change a differing row; empty without any. */
export const correctedText = ({ corrections, handled, unrepaired }) =>
  handled
    ? `corrected locally by ${corrections.ids.join(', ')}`
    : unrepaired
        .map(({ id, status }) =>
          status === 'applied' ? `partly corrected by ${id}` : `the correction ${id} is not applied: ${status}`,
        )
        .join('; ');

/** Whether the value of a profile changes nothing: it is the exported one, and so is that of each profile it extends. */
const isRedundant = (row, { id, extends: ancestors = [] }) =>
  row.values.export !== null &&
  row.from.get(id) === 'profile' &&
  [id, ...ancestors].every((name) => row.values.profiles.get(name) === row.values.export);

function rowFindings(row, profiles) {
  const findings = [];
  const add = (severity, code, profiles, message, detail) =>
    findings.push({ severity, code, ...subjectOf(row), profiles, ...detail, message });
  const all = Object.entries(row.profiles);
  const { ids } = row.corrections ?? {};
  // A correction changes what a local run reads. The profiles themselves still differ, so the finding stays.
  const addDifference = (code, profiles, message, closed) => {
    if (ids && closed)
      add('info', code, profiles, `${message} Corrected locally by ${ids.join(', ')}.`, { correctedBy: ids });
    else {
      const { unrepaired } = row;
      const why = unrepaired.length ? ` It is still open: ${correctedText(row)}.` : '';
      add('warning', code, profiles, message + why, unrepaired.length ? { unrepaired } : {});
    }
  };
  if (!row.meantToDiffer && row.disagrees) {
    const each = all.map(([id, cell]) => `${id} ${cell.from === 'export' ? '(export) ' : ''}${cellText(cell)}`);
    addDifference(
      'PROFILE_VALUES_DIFFER',
      all.map(([id]) => id),
      `${rowTitle(row)}: the profiles disagree: ${each.join(', ')}.`,
      row.corrections?.disagrees,
    );
  }
  if (!row.intended && row.lacking.length)
    addDifference(
      'PROFILE_VARIABLE_MISSING',
      row.lacking,
      `${row.key} is missing or empty in ${row.lacking.join(', ')}, and other profiles set it.`,
      row.corrections?.lacking,
    );
  const redundant = profiles.filter((profile) => isRedundant(row, profile)).map(({ id }) => id);
  if (redundant.length)
    add(
      'info',
      'PROFILE_VALUE_REDUNDANT',
      redundant,
      `${rowTitle(row)}: the value of ${redundant.join(', ')} equals the export and changes nothing.`,
    );
  return findings;
}

/** One finding for each record that profiles name and the export lacks. */
function absentRecords(profiles) {
  const found = new Map();
  for (const { id, portal } of profiles)
    for (const item of portal.diagnostics.filter(({ code }) => code === 'DEPLOYMENT_PROFILE_TARGET_UNRESOLVED')) {
      const key = String(item.name ?? item.id ?? 'a record without an ID and a name');
      const identity = `${item.entity}\0${item.id ?? key}`;
      if (!found.has(identity)) found.set(identity, { item, key, profiles: new Set() });
      found.get(identity).profiles.add(id);
    }
  return [...found.values()].map(({ item, key, profiles: ids }) => ({
    severity: 'error',
    code: 'PROFILE_RECORD_ABSENT',
    key,
    kind: item.entity.replace(/^(?:adx|mspp)_/, ''),
    ...(item.id ? { recordId: item.id } : {}),
    file: item.file,
    profiles: [...ids],
    message: `${[...ids].join(', ')} name${ids.size === 1 ? 's' : ''} ${item.entity} ${key}, which the export lacks.`,
  }));
}

/** One finding for each other name by which profiles call an exported record. */
function renamedRecords(base, profiles) {
  const found = new Map();
  for (const { id, portal } of profiles)
    for (const [identity, record] of portal.records) {
      const name = record._profileFields?.name;
      if (name === undefined || !base.records.has(identity) || String(name) === exportedName(record)) continue;
      const key = `${identity}\0${name}`;
      if (!found.has(key)) found.set(key, { record, name, profiles: [] });
      found.get(key).profiles.push(id);
    }
  return [...found.values()].map(({ record, name, profiles: ids }) => ({
    severity: 'warning',
    code: 'PROFILE_NAME_DIFFERS',
    key: exportedName(record),
    kind: record.kind,
    recordId: record.id,
    file: record._profileSourceFiles?.name,
    profiles: ids,
    message: `The ${record.kind} ${exportedName(record)} has the name '${name}' in ${ids.join(', ')}: the export has another name for that ID.`,
  }));
}

const unregisteredFinding = ({ name, file }) => ({
  severity: 'info',
  code: 'PROFILE_FILE_NOT_REGISTERED',
  key: name,
  file,
  profiles: [],
  message: `The export has the profile file ${path.basename(file)}, which no configured profile names.`,
});

const pluginRegistrations = ({ steps, assemblies }) => ({ steps, assemblies });

/** The bindings without a value, but not those that a row already names because other profiles set them. */
async function undefinedFindings(rows, { config, inputs, solutions, base, ids }) {
  const [{ undefinedBindings }, { importSolutionPlugins }, { loadPortalProfile, withCorrectedSolution }] =
    await Promise.all([
      import('./undefined-bindings.mjs'),
      import('./solution-plugin-metadata.mjs'),
      import('./deployment-profiles.mjs'),
    ]);
  const { corrections, environmentVariables, pluginAssemblyBuilds, pluginAssemblySources } = inputs;
  const source = { deploymentProfiles: config, corrections };
  const [profile = config.default ?? null] = ids ?? [];
  const active = await loadPortalProfile(source, { profile }).catch(() => null);
  await withCorrectedSolution(active, solutions.scan);
  const found = await undefinedBindings({
    source,
    active,
    solutionData: solutions,
    ...pluginRegistrations(importSolutionPlugins(solutions.layers)),
    builds: pluginAssemblyBuilds,
    sources: pluginAssemblySources,
    layers: solutions.layers,
    portal: base.portal,
    environmentVariables,
    ids,
  });
  const lacking = new Set(rows.filter((row) => row.lacking.length).map((row) => lower(row.key)));
  return found.filter((item) => !lacking.has(lower(item.key)));
}

/** A profile that could not be read is compared with nothing, which must not pass for a comparison without a difference. */
const notCompared = ({ id, error }) => ({
  severity: 'warning',
  code: 'PROFILE_NOT_COMPARED',
  key: id,
  kind: 'deploymentprofile',
  profiles: [id],
  message: `The deployment profile ${id} is not compared: ${error}`,
});
/** The corrections of a profile cannot be used, so its differences are all reported as open ones. */
const notCorrected = ({ id, corrected }) => ({
  severity: 'warning',
  code: 'PROFILE_CORRECTIONS_NOT_READ',
  key: id,
  kind: 'deploymentprofile',
  profiles: [id],
  message: `The corrections of ${id} are not taken into account: ${corrected.error}`,
});

const RANK = ['error', 'warning', 'info'];
const order = (a, b) => byText(a.kind, b.kind) || byText(a.key, b.key) || byText(a.field, b.field);

/**
 * Compares the profiles `ids` (default: every configured one) of a resolved configuration. `inputs` names the export and
 * the Solutions: { sourceDir, facts, solutionRoots, solutionOrder, analysisLimits, solutionCacheFile }, and in `sourceCache`
 * the PortalSourceCache of an import that the caller made of the export. `exported` adds the profile files of the export
 * that no profile names. A pages module runs, as in a start with its profile. `undefinedIn` adds a finding for each declared variable and connection reference that a profile leaves
 * without a value, after the `corrections` and `environmentVariables` of the inputs; their
 * `pluginAssemblyBuilds` and `pluginAssemblySources` are searched for the readers of one without a value. `fields` maps a kind to the fields that
 * are compared for each of its records, besides the patched ones. `allSections` reads a section also when `enabled` switches
 * it off for every profile: for a caller that compares the export itself with something else. Without any profile the rows
 * hold the export alone, and `exportedRecords` are all records of the export, also those without a row.
 *
 * The rows hold the values themselves in `values`, and the record as it was read in `record`: a caller prints `comparisonReport` or the cells, never a row.
 */
export async function compareDeploymentProfiles(
  config,
  inputs,
  { ids, exported = false, undefinedIn = false, allSections = false, fields = MAIN_FIELDS } = {},
) {
  const sources = inputs.sourceCache ?? new PortalSourceCache();
  const base = await readRecords(inputs, sources);
  const unregistered = await unregisteredFiles(config, base.sourceDir);
  const selected = (ids ?? Object.keys(config.profiles)).map((id) => ({ id, name: id, config }));
  if (exported)
    for (const { name, file } of unregistered)
      selected.push({
        id: `exported:${name}`,
        name: 'exported',
        config: resolveDeploymentProfiles({ profiles: { exported: { pages: file } } }, base.sourceDir),
        exported: true,
      });
  const profiles = [];
  // A section that is off for every profile gives no rows: they would all be equal without having been compared.
  // Without a profile the setting itself says what is off.
  const configs = selected.length ? selected.map((profile) => profile.config) : [config];
  const isRead = (section) => allSections || configs.some(({ enabled }) => enabled?.[section] !== false);
  const solutions = isRead('environmentVariables') ? await readSolutions(inputs) : null;
  // One after the other: each holds the records of a whole export.
  for (const profile of selected) profiles.push(await readProfile(profile, base, { inputs, sources, solutions }));
  const compared = profiles.filter((profile) => profile.compared);
  const records = isRead('pages') ? await recordRows(base, compared, fields) : [];
  const variables = isRead('environmentVariables')
    ? variableRows(solutions?.environmentVariables ?? [], compared, base.boundSettings)
    : [];
  const { uses, bindings } = await usesOfValues(base, solutions, compared);
  const rows = [...records, ...variables].toSorted(order);
  const intentionOf = intendedKeys(config.differs ?? []);
  const exportedRecords = [...base.records.values()];
  const targetOf = correctionTargets(rows, { exportedRecords, languages: base.languages });
  for (const row of rows) {
    if (row.kind === VARIABLE || (row.kind === 'sitesetting' && row.field === 'value'))
      row.usedFor = uses.get(lower(row.key)) ?? new Set();
    row.target = targetOf(row);
    withCells(await assess(row, intentionOf, compared));
  }
  const findings = [
    ...profiles.filter((profile) => !profile.compared).map(notCompared),
    ...compared.filter(({ corrected }) => corrected?.error).map(notCorrected),
    ...absentRecords(compared),
    ...renamedRecords(base, compared),
    ...rows.flatMap((row) => rowFindings(row, compared)),
    ...unregistered.map(unregisteredFinding),
    ...(undefinedIn && solutions ? await undefinedFindings(rows, { config, inputs, solutions, base, ids }) : []),
  ].toSorted((a, b) => RANK.indexOf(a.severity) - RANK.indexOf(b.severity));
  const nothingCompared = compared.length < 2 || !COMPARED_SECTIONS.some(isRead);
  return {
    profiles,
    websiteId: base.websiteId,
    languages: base.languages,
    exportedRecords,
    boundSettings: base.boundSettings,
    uses,
    bindings,
    solutions,
    nothingCompared,
    disabledSections: COMPARED_SECTIONS.filter((section) => config.enabled?.[section] === false),
    rows,
    findings,
    counts: countsOf(rows, findings, nothingCompared),
  };
}

/** The counts of a report. Those of equal and differing keys are null when there was nothing to compare. */
function countsOf(rows, findings, nothingCompared) {
  const differing = rows.filter((row) => row.result === 'differs');
  const compared = {
    equal: rows.length - differing.length,
    intended: differing.filter((row) => row.intended).length,
    corrected: differing.filter((row) => row.handled).length,
    unexplained: differing.filter((row) => !row.intended && !row.handled).length,
  };
  return {
    keys: rows.length,
    ...(nothingCompared ? { equal: null, intended: null, corrected: null, unexplained: null } : compared),
    ...Object.fromEntries(
      RANK.map((severity) => [`${severity}s`, findings.filter((finding) => finding.severity === severity).length]),
    ),
  };
}

/** What was compared, as a report lists it: the profiles without their records. */
const reportedScope = ({ profiles, nothingCompared, disabledSections }) => ({
  profiles: profiles.map(({ portal: _portal, variables: _variables, corrected: _corrected, ...profile }) => profile),
  nothingCompared,
  ...(disabledSections.length ? { disabledSections } : {}),
});

/**
 * What a report about something else says of the profiles of `config`: no table, and the findings above information. Null
 * without a profile.
 */
export async function profileComparisonSummary(config, inputs) {
  if (!Object.keys(config?.profiles ?? {}).length) return null;
  const comparison = await compareDeploymentProfiles(config, inputs);
  return {
    ...reportedScope(comparison),
    counts: comparison.counts,
    findings: comparison.findings.filter(({ severity }) => severity !== 'info'),
  };
}

/** The whole comparison without a value that is not to be shown. */
export const comparisonReport = (comparison) => ({
  ...reportedScope(comparison),
  counts: comparison.counts,
  rows: comparison.rows.map(
    ({
      key,
      kind,
      recordId,
      language,
      field,
      target,
      defined,
      result,
      intended,
      corrections,
      handled,
      unrepaired,
      export: exported,
      profiles,
    }) => ({
      key,
      kind,
      ...(recordId ? { recordId } : {}),
      ...(language ? { language } : {}),
      field,
      target,
      ...(defined === undefined ? {} : { defined }),
      result,
      ...(intended ? { intended } : {}),
      ...(handled ? { correctedBy: corrections.ids } : {}),
      ...(unrepaired.length ? { unrepaired } : {}),
      export: exported,
      profiles,
    }),
  ),
  findings: comparison.findings,
});
