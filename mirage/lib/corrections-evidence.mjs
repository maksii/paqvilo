// The report of `paqvilo mirage corrections --report` for the owners of a portal: what the site's corrections repair,
// where the exported source has it, and the wanted text. Values that look like a secret are masked.
import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { maskingOf } from './companion-redaction.mjs';
import { targetText } from './corrections-report.mjs';

const MASK = '•••';
const looksSecret = (name, text) => ['text', 'word'].includes(maskingOf(name, text));
const VALUE_TABLES = new Set(['sitesetting', 'environmentVariable', 'connectionReference']);

/** The name that says what a value is: that of the setting or variable, or the last key of a path in a flow. */
function valueName({ target: { table, record }, field }) {
  if (table === 'flow') return field.slice(field.lastIndexOf('/') + 1);
  return VALUE_TABLES.has(table) ? record : null;
}

/** `text` without what looks like a credential: the whole value of a setting with such a name, else single words of it. */
function masked(text, row) {
  if (text === null || text === undefined) return null;
  const name = valueName(row);
  if (name && looksSecret(name, text)) return MASK;
  return text
    .split('\n')
    .map((line) =>
      looksSecret('', line)
        ? MASK
        : line
            .split(/([\s"'`<>;,()]+)/)
            .map((word) => (looksSecret('', word) ? MASK : word))
            .join(''),
    )
    .join('\n');
}

const lineAt = (text, index) => text.slice(0, index).split('\n').length;
const lineWith = (text, part) => (part && text.includes(part) ? lineAt(text, text.indexOf(part)) : null);

/** The line of `field` in the record that has this id or name, in a YAML file with one record or a list of them. */
function yamlFieldLine(text, { id, name }, field) {
  const lines = new YAML.LineCounter();
  const document = YAML.parseDocument(text, { lineCounter: lines });
  let found = null;
  YAML.visit(document, {
    Map(_key, map) {
      const values = new Set(map.items.map((pair) => pair.value?.value));
      const pair = map.items.find(({ key }) => key?.value === field || String(key?.value).endsWith(`_${field}`));
      if (!pair || ![id, name].some((value) => value && values.has(value))) return undefined;
      found = lines.linePos(pair.key.range[0]).line;
      return YAML.visit.BREAK;
    },
  });
  return found;
}

/** Where the exported file has the text that an entry replaces; null when only the file is known. */
async function sourceLine(file, row) {
  const text = await fs.readFile(file, 'utf8').then(
    (content) => content.replaceAll('\r\n', '\n'),
    () => null,
  );
  if (text === null || text.includes('\0')) return null;
  const { find, present } = row.detail ?? {};
  const direct = lineWith(text, find);
  if (direct) return direct;
  if (/\.ya?ml$/i.test(file)) return yamlFieldLine(text, row.record ?? {}, row.field ?? '');
  return lineWith(text, present);
}

const inside = (root, file) => {
  const relative = path.relative(root, file);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
};

/** The file as the owners know it: from the folder of the export or Solution that holds it. */
async function exportedFile(file, roots) {
  if (!file) return { absolute: null, shown: null };
  for (const root of roots) {
    const absolute = path.resolve(root, file);
    if (inside(root, absolute) && (await fs.stat(absolute).catch(() => null)))
      return { absolute, shown: path.relative(root, absolute).split(path.sep).join('/') };
  }
  return { absolute: null, shown: path.basename(file) };
}

/**
 * The items of the report from the rows of `evaluateCorrections`: one for each entry that a profile still needs, with
 * the `omitted` ones and why. `roots` are the folders of the export and of the Solutions.
 */
export async function correctionEvidence(entries, roots) {
  const items = [];
  const omitted = [];
  for (const { applied, pending, ...entry } of entries) {
    if (entry.purpose === 'local-only') omitted.push({ id: entry.id, reason: 'local-only' });
    else if (applied) items.push(await evidenceItem(applied, entry.appliedFor, roots));
    else omitted.push({ id: entry.id, reason: omittedReason(entry, pending) });
  }
  return { items, omitted };
}

function omittedReason({ statuses = [] }, pending) {
  if (pending) return 'checked at the start';
  return statuses.some(({ status }) => status === 'file-missing') ? 'its file is missing' : 'not applied';
}

async function evidenceItem(row, profiles, roots) {
  const { id, purpose, reason, defect, evidence, changesAccess, target, field, detail } = row;
  const { absolute, shown } = await exportedFile(row.sourceFile, roots);
  return {
    id,
    purpose,
    ...(defect === undefined ? {} : { defect }),
    reason,
    ...(evidence === undefined ? {} : { evidence }),
    changesAccess,
    record: targetText(target, field),
    file: shown,
    line: absolute ? await sourceLine(absolute, row) : null,
    profiles,
    present: masked(detail?.present, row),
    wanted: masked(detail?.wanted, row),
  };
}

function fenced(text) {
  if (text === null) return 'The export does not have it.';
  if (text === '') return 'Empty.';
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
}

const plain = (text) => String(text).replaceAll(/\s+/g, ' ').trim();
const TITLES = { 'fixes-defect': 'Defects', 'matches-live': 'Differences from the hosted site' };

function itemText(item) {
  const position = item.line ? `:${item.line}` : '';
  const facts = [
    ['Record', item.record],
    ['File', item.file && `${item.file}${position}`],
    ['Defect', item.defect],
    ['Evidence', item.evidence],
    ['Profiles', item.profiles.map((profile) => profile ?? 'no profile').join(', ')],
    ['Access', item.changesAccess && 'the wanted value changes who may read or write'],
  ].filter(([, value]) => value);
  return [
    `### ${plain(item.id)}`,
    plain(item.reason),
    facts.map(([name, value]) => `- ${name}: ${plain(value)}`).join('\n'),
    'Present:',
    fenced(item.present),
    'Wanted:',
    fenced(item.wanted),
  ].join('\n\n');
}

/** The report as Markdown. */
export function correctionEvidenceText({ items, omitted }) {
  const sections = Object.entries(TITLES).flatMap(([purpose, title]) => {
    const chosen = items.filter((item) => item.purpose === purpose);
    return chosen.length ? [`## ${title}`, ...chosen.map(itemText)] : [];
  });
  const omittedFor = (why) => omitted.filter(({ reason }) => reason === why).map(({ id }) => id);
  const left = omittedFor('not applied');
  const pending = omittedFor('checked at the start');
  const withoutFile = omittedFor('its file is missing');
  return (
    [
      '# Corrections of the exported portal',
      'Each item is repaired in a local preview only. The exported source still has the present text.',
      ...(sections.length ? sections : ['Nothing to report.']),
      ...(left.length ? [`Not reported, because the entry no longer applies: ${left.join(', ')}.`] : []),
      ...(withoutFile.length
        ? [`Not reported, because the file that the entry names is missing: ${withoutFile.join(', ')}.`]
        : []),
      ...(pending.length ? [`Not reported, because only a running preview can check it: ${pending.join(', ')}.`] : []),
    ].join('\n\n') + '\n'
  );
}
