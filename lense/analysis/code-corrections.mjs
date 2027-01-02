// The corrections that change page code: which source each entry names, and what a local run makes of its text.
import { isRecordId, selectsProfile } from '../../mirage/lib/corrections.mjs';
import { correctedText } from './corrected-value.mjs';
import { booleanValue, textValue } from './record-rules.mjs';

/** The tables whose sources hold page code. */
export const CODE_TABLES = new Set(['webtemplate', 'contentsnippet', 'webfile', 'webpage']);
const SIDE_FILE =
  /^(.*?)(?:\.([a-z]{2}-[a-z]{2}))?\.(webtemplate|contentsnippet|webpage)\.([a-z_]+)\.(?:html|css|js)$/i;
const bareId = (value) =>
  textValue(value?.id ?? value)
    .replaceAll(/[{}]/g, '')
    .toLowerCase();
const recordId = ({ kind, fields }) => bareId(fields.id ?? fields[`${kind}id`]);

/** The record and the column that a unit of page code is the text of; null for a text of no such record. */
function sourceOf(unit, recordsByFile) {
  const beside = recordsByFile.get(unit.file) ?? [];
  if (unit.field) {
    const record = beside.find((item) => recordId(item) === bareId(unit.recordId)) ?? beside[0];
    return record && { record, field: unit.field.toLowerCase(), language: null };
  }
  const name = unit.file.slice(unit.file.lastIndexOf('/') + 1);
  const folder = unit.file.slice(0, unit.file.length - name.length);
  const [, , language = null, table, field] = SIDE_FILE.exec(name) ?? [];
  const metadata = table
    ? [unit.file.slice(0, unit.file.lastIndexOf(`.${table}.`)) + `.${table}.yml`]
    : [`${unit.file}.webfile.yml`, `${folder.replace(/filecontent\/$/i, '')}powerpagecomponent.xml`];
  const record = metadata.flatMap((file) => recordsByFile.get(file) ?? [])[0];
  return record && { record, field: table ? field.replaceAll('_', '').toLowerCase() : 'filecontent', language };
}

const isRootPage = ({ fields }) => booleanValue(fields.isroot) !== false;

/** The one unit that an entry changes; null when none or several fit, as a run then changes nothing either. */
function unitOf({ target, field }, sources) {
  let found = sources.filter(({ record, field: own }) => record.kind === target.table && own === field);
  if (isRecordId(target.record)) found = found.filter(({ record }) => recordId(record) === bareId(target.record));
  else {
    found = found.filter(({ record }) => textValue(record.fields.name) === target.record);
    if (target.language)
      found = found.filter(({ language }) => language?.toLowerCase() === target.language.toLowerCase());
    else if (target.table === 'webpage' && found.some(({ record }) => !isRootPage(record)))
      found = found.filter(({ record }) => !isRootPage(record));
  }
  return found.length === 1 ? found[0].unit : null;
}

/**
 * The units that a local run changes: a Map from the unit to `{ unit, entries }`, the unit with its corrected text and the
 * entries that apply. `corrections` is what siteCorrections read; `profile` is the id of the selected profile.
 */
export function correctedUnits(records, units, corrections, profile) {
  const changed = new Map();
  const entries = (corrections?.code ?? []).filter((entry) => selectsProfile(entry, corrections.profiles, profile));
  if (!entries.length) return changed;
  const recordsByFile = Map.groupBy(records, ({ file }) => file);
  const sources = units.flatMap((unit) => {
    const source = sourceOf(unit, recordsByFile);
    return source && CODE_TABLES.has(source.record.kind) ? [{ ...source, unit }] : [];
  });
  const byUnit = Map.groupBy(entries, (entry) => unitOf(entry, sources));
  for (const [unit, own] of byUnit) {
    if (!unit) continue;
    const { text, statuses } = correctedText(unit.text, own);
    const applied = own.filter((entry) => statuses.get(entry) === 'applied');
    if (applied.length) changed.set(unit, { unit: { ...unit, text }, entries: applied });
  }
  return changed;
}
