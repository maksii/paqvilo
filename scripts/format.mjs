// Keep Prettier's discovery/configuration while avoiding truncate writes to mapped Windows files.
import { isEntryPoint } from '../lense/entry-point.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as prettier from 'prettier';
import { readLocalFileSync } from '../lense/local-file.mjs';
import { answerHelp } from './script-help.mjs';

const cli = fileURLToPath(import.meta.resolve('prettier/bin/prettier.cjs'));

/**
 * The paths to hand Prettier instead of `.`, for the same files. Prettier walks every directory under a path before it
 * applies the ignore files, so `.` costs a walk of each ignored tree (.paqvilo, build output). An ignore file that
 * begins with `/*` ignores every top-level entry it does not name again: the roots are the existing directories of its
 * `!/<name>/` lines and the top-level files and directories its `!/*.<extension>` lines match (such a line names a
 * directory as it names a file). Any other shape, a re-inclusion written another way included, gives `.` itself, and
 * so does a root that begins with `-`, which Prettier would read as an option. Names compare without case, as
 * Prettier's ignore rules do; a link is left out, as Prettier does not follow one below `.`.
 */
export function formatRoots(root) {
  let lines;
  try {
    lines = fs.readFileSync(path.join(root, '.prettierignore'), 'utf8').split(/\r?\n/);
  } catch {
    return ['.'];
  }
  const patterns = lines.map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
  if (patterns[0] !== '/*') return ['.'];
  const directories = new Set(),
    extensions = [];
  for (const pattern of patterns.filter((line) => line.startsWith('!'))) {
    const directory = /^!\/([^/*?[\]\\!]+)\/$/.exec(pattern)?.[1];
    const extension = /^!\/\*(\.[\w.-]+)$/.exec(pattern)?.[1];
    if (directory) directories.add(directory.toLowerCase());
    else if (extension) extensions.push(extension.toLowerCase());
    else return ['.'];
  }
  const roots = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => {
      const name = entry.name.toLowerCase();
      if (extensions.some((extension) => name.endsWith(extension))) return entry.isFile() || entry.isDirectory();
      return entry.isDirectory() && directories.has(name);
    })
    .map((entry) => entry.name)
    .sort();
  return roots.length && !roots.some((name) => name.startsWith('-')) ? roots : ['.'];
}

const FORMAT_CHECK_RECORD = path.join('.paqvilo', 'prettier', 'format-check.json');

/**
 * Prettier arguments that check the checkout's formatting: the roots, `--ignore-unknown` so a named top-level file
 * without a parser is skipped as it is below `.`, and a content cache under the ignored .paqvilo (a file is read
 * again when its text, its options or Prettier change). Prettier keeps a file it found formatted and drops one it
 * found unformatted; what it writes after a file could not be read or parsed is not to be kept (checkFormat).
 */
export function formatCheckArguments(root) {
  return [
    ...formatRoots(root),
    '--check',
    '--ignore-unknown',
    '--cache',
    '--cache-strategy',
    'content',
    '--cache-location',
    FORMAT_CHECK_RECORD,
  ];
}

/**
 * Checks the formatting of the checkout at `root` and answers with what spawnSync reports for Prettier. Exit 0 (every
 * file formatted) and exit 1 (unformatted files, none failed) leave a record that names formatted files only. On any
 * other end the record is deleted: Prettier looks a file up before it formats it, which gives the file's entry its
 * new content hash, and an entry of a file that then fails to parse keeps the mark of its last formatted text, so
 * the next run would pass that file unread.
 */
export function checkFormat(root, options = {}) {
  fs.mkdirSync(path.join(root, path.dirname(FORMAT_CHECK_RECORD)), { recursive: true });
  const result = spawnSync(process.execPath, [cli, ...formatCheckArguments(root)], {
    stdio: 'inherit',
    ...options,
    cwd: root,
    windowsHide: true,
  });
  if (result.error || ![0, 1].includes(result.status)) fs.rmSync(path.join(root, FORMAT_CHECK_RECORD), { force: true });
  return result;
}

export async function formatProject(directory) {
  const root = fs.realpathSync(directory);
  const result = spawnSync(process.execPath, [cli, ...formatRoots(root), '--list-different', '--ignore-unknown'], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (![0, 1].includes(result.status))
    throw new Error(result.stderr.trim() || 'Prettier could not inspect the source tree.');
  const pending = result.stdout.split(/\r?\n/).filter(Boolean);
  const temporary = path.join(root, '.paqvilo', 'format');
  fs.mkdirSync(temporary, { recursive: true });
  for (const name of pending) {
    const target = path.resolve(root, name);
    const metadata = fs.lstatSync(target);
    if (metadata.isSymbolicLink()) throw new Error(`Refusing to format a source link: ${name}`);
    const original = readLocalFileSync(target, { root, encoding: 'utf8' });
    const config = await prettier.resolveConfig(target, { editorconfig: true });
    const formatted = await prettier.format(original, { ...config, filepath: target });
    const staging = path.join(temporary, `${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(staging, formatted, { flag: 'wx', mode: metadata.mode });
      // Creation permissions are masked by umask; replacement keeps the source mode exactly.
      fs.chmodSync(staging, metadata.mode);
      if (readLocalFileSync(target, { root, encoding: 'utf8' }) !== original)
        throw new Error(`Source changed while formatting: ${name}`);
      fs.renameSync(staging, target);
    } finally {
      fs.rmSync(staging, { force: true });
    }
  }
  return pending.length;
}

if (isEntryPoint(import.meta.url)) {
  const args = process.argv.slice(2);
  answerHelp(args, {
    name: 'format',
    options: ['--check'],
    usage: `Usage: npm run format         (node scripts/format.mjs)
       npm run format:check   (node scripts/format.mjs --check)
Rewrites every file Prettier reports as unformatted in this checkout, staging each through .paqvilo/format and
refusing source links. Offline.
  --check   report unformatted files without rewriting any (exit 1); formatted files are remembered by content in
            .paqvilo/prettier/format-check.json, which a run that could not read or parse a file (exit 2) deletes
  --help    print this help`,
  });
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  if (args.length > 1 || (args.length === 1 && args[0] !== '--check')) {
    console.error(`format: unexpected argument ${args.find((arg) => arg !== '--check') ?? args[1]} (see --help).`);
    process.exit(1);
  }
  if (args[0] === '--check') {
    const result = checkFormat(root);
    if (result.error) throw result.error;
    process.exit(result.status ?? 1);
  }
  const count = await formatProject(root);
  console.log(`Prettier formatted ${count} file${count === 1 ? '' : 's'}.`);
}
