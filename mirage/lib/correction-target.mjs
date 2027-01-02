// How a correction names what a row of a comparison compares: the name of the record while only one has it, else its
// language or its ID. The reports show the same target as the entries that --suggest and --draft write.
import { printable } from '../../lense/printable.mjs';
import { PAGE_CONTENT, portalField, portalRecordId } from './portal-field.mjs';

const lower = (value) => String(value).toLowerCase();
const VARIABLE_KIND = 'environmentvariable';
// The kinds whose records a correction can also name by language.
const WITH_LANGUAGE = new Set(['contentsnippet', 'webpage']);
/** A name with `*` or of white space only cannot stand in an entry. */
const isNameable = (name) => String(name).trim() !== '' && !String(name).includes('*');

const isContentPage = (record) => record?.kind === 'webpage' && portalField(record, 'isroot', true) === false;

/** What a name can mean: each record of the export, also one without a row, under each of its names. */
function exportedNames({ exportedRecords, languages }) {
  return exportedRecords.flatMap((record) => {
    const languageId =
      WITH_LANGUAGE.has(record.kind) && portalRecordId(portalField(record, `${record.kind}languageid`));
    const language = languageId ? { language: languages.get(languageId) ?? languageId } : {};
    const names = new Set([record.name, record._originalName].filter(Boolean).map(String));
    return [...names].map((key) => ({ kind: record.kind, key, recordId: record.id, record, ...language }));
  });
}

/**
 * `target(row)` for the rows of one comparison, whose `exportedRecords` and `languages` say what else has a name. Each
 * page has a content page of its name in every language, which a correction of the page itself does not mean.
 */
export function correctionTargets(rows, comparison) {
  const named = Map.groupBy([...rows, ...exportedNames(comparison)], ({ kind, key }) => `${kind}\0${key}`);
  const count = (row, matches = () => true) =>
    new Set(
      named
        .get(`${row.kind}\0${row.key}`)
        .filter(matches)
        .map(({ recordId }) => portalRecordId(recordId)),
    ).size;
  const isMeant = (row) => (item) =>
    row.kind !== 'webpage' || PAGE_CONTENT.has(row.field) || isContentPage(item.record) === isContentPage(row.record);
  return (row) => {
    const { kind, key, recordId, language } = row;
    if (kind === VARIABLE_KIND) return { environmentVariable: key };
    if (recordId && !isNameable(key)) return { [kind]: recordId };
    if (count(row, isMeant(row)) < 2) return { [kind]: key };
    const isTranslated = WITH_LANGUAGE.has(kind) && language && count(row, (item) => item.language === language) < 2;
    return isTranslated ? { [kind]: key, language } : { [kind]: recordId };
  };
}

/** How a correction names a record that only the hosted site has and that it creates. */
export const createdTarget = ({ kind, key, language, isContentPage }) => ({
  [kind]: key,
  ...(language && (kind === 'contentsnippet' || isContentPage) ? { language } : {}),
});

/** Whether an entry adds or removes one of the roles of a row, by name or ID. */
function hasRole({ ids, nameOf }, { members }) {
  const items = new Set((members ?? []).map((item) => lower(item).replaceAll(/[{}]/g, '')));
  return ids.some((id) => items.has(id) || items.has(lower(nameOf(id))));
}

/** The corrections of what a row compares, by the record it found or else by the name it states. */
export function correctionsOf(row, entries) {
  const names = new Set([row.key, row.recordId, row.record?.name].filter(Boolean).map(lower));
  const isSame = ({ record }) => Boolean(record?.id) && portalRecordId(record.id) === portalRecordId(row.recordId);
  const isNamed = (entry) => {
    if (entry.change !== 'create' && entry.record?.id) return isSame(entry);
    // The name of such a new record is only a label.
    if (entry.createdId) return entry.createdId === portalRecordId(row.recordId) || isSame(entry);
    return names.has(lower(entry.target.record).replaceAll(/[{}]/g, ''));
  };
  const table = row.kind === VARIABLE_KIND ? 'environmentVariable' : row.kind;
  return entries.filter(
    (entry) =>
      entry.target.table === table &&
      isNamed(entry) &&
      (entry.target.language === undefined || lower(entry.target.language) === lower(row.language ?? '')) &&
      (entry.change === 'create' || entry.field === (row.field ?? 'statecode')) &&
      (!row.roles || entry.change === 'create' || (entry.change === row.roles.change && hasRole(row.roles, entry))),
  );
}

// What YAML reads as a plain text inside { }, whatever stands there; anything else is quoted.
const PLAIN = /^[a-z_][\w./-]*(?: [\w./-]+)*$/i;
const WORD = /^(?:true|false|yes|no|on|off|null|y|n)$/i;
const flowText = (value) =>
  PLAIN.test(value) && !WORD.test(value) ? value : `'${printable(String(value)).replaceAll("'", "''")}'`;
const flowMap = (target) =>
  `{ ${Object.entries(target)
    .map(([key, value]) => `${key}: ${flowText(value)}`)
    .join(', ')} }`;

/**
 * The name `key` of a row, with the target of a correction written out where the name alone does not say it: a record
 * with a language, and one that only its ID tells apart.
 */
export function targetName(key, { kind, language }, target) {
  const names = target[kind] ?? target.environmentVariable;
  if (names !== key) return `${key} ${flowMap(target)}`;
  return language ? flowMap(target) : key;
}
