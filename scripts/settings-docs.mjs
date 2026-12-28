// Writes the settings table of docs/configuration.md from the settings registry. Names, order and scopes come from
// MIRAGE_SETTINGS; the guide's Purpose text of a listed setting is kept, because it holds the links and limits.
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { format, resolveConfig } from 'prettier';
import { isEntryPoint } from '../lense/entry-point.mjs';
import { answerHelp } from './script-help.mjs';
import { MIRAGE_SETTINGS } from '../mirage/lib/config-keys.mjs';

const GUIDE = fileURLToPath(new URL('../docs/configuration.md', import.meta.url));
const BEGIN = /<!-- settings-table\b[^\n]*-->/;
const END = '<!-- /settings-table -->';
const ROW_START = /^\| *`(\w+)` *\|[^|]*\|/;

/** The setting and Purpose of a table line. The Purpose may hold escaped pipes, so it runs to the last pipe. */
function rowOf(line) {
  const start = ROW_START.exec(line);
  return start ? [[start[1], line.slice(start[0].length, line.lastIndexOf('|')).trim()]] : [];
}

/** The purpose of a setting the guide does not list yet: its registry line, safe inside a table cell. */
const registryPurpose = ({ doc }) => doc.replaceAll('|', String.raw`\|`).replaceAll('<', '&lt;');

/** The guide text with its table rebuilt; `text` must hold both markers. */
export async function withSettingsTable(text, settings = MIRAGE_SETTINGS) {
  const begin = BEGIN.exec(text);
  const end = text.indexOf(END);
  if (!begin || end < begin.index) throw new Error('The configuration guide has no settings table markers.');
  const start = begin.index + begin[0].length;
  const written = new Map(text.slice(start, end).split(/\r?\n/).flatMap(rowOf));
  const table = [
    '| Setting | Scopes | Purpose |',
    '| --- | --- | --- |',
    ...Object.entries(settings).map(
      ([key, row]) => `| \`${key}\` | ${row.scopes.join(', ')} | ${written.get(key) ?? registryPurpose(row)} |`,
    ),
  ].join('\n');
  const next = `${text.slice(0, start)}\n\n${table}\n\n${text.slice(end)}`;
  return format(next, { ...(await resolveConfig(GUIDE)), parser: 'markdown' });
}

async function main(args) {
  answerHelp(args, {
    name: 'settings-docs',
    options: ['--check'],
    usage: `Usage: node scripts/settings-docs.mjs [--check]
  (no option)   rewrite the settings table in docs/configuration.md
  --check       fail when the table differs from mirage/lib/config-keys.mjs; writes nothing
  --help        print this help`,
  });
  const current = (await fs.readFile(GUIDE, 'utf8')).replaceAll('\r\n', '\n');
  const next = await withSettingsTable(current);
  if (next === current) return;
  if (args.includes('--check'))
    throw new Error('The settings table is out of date: run node scripts/settings-docs.mjs.');
  await fs.writeFile(GUIDE, next);
}

if (isEntryPoint(import.meta.url)) await main(process.argv.slice(2));
