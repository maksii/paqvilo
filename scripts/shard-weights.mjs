// Measures how long each test file of a package script takes and records it for the shard deal (shardFiles in ci.mjs).
import { isEntryPoint } from '../lense/entry-point.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { answerHelp } from './script-help.mjs';
import { packageTests } from './ci.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SUITES = { lense: '', mirage: 'mirage' };
const byName = ([a], [b]) => (a < b ? -1 : Number(a > b));

/**
 * The table with the measured seconds of one package's files added. `files` are the files its script runs now: a
 * record in their folder for a file that no longer exists is dropped. Other folders and packages stay as they are.
 */
export function recordWeights(table, directory, measured, files = null) {
  const key = directory || '.';
  const posix = (file) => file.replaceAll('\\', '/');
  const current = files && new Set(files.map(posix));
  const folders = new Set((files ?? []).map((file) => posix(file).split('/')[0]));
  const kept = Object.entries(table[key] ?? {}).filter(
    ([file]) => !current || current.has(file) || !folders.has(file.split('/')[0]),
  );
  const added = Object.entries(measured).map(([file, seconds]) => [
    posix(file),
    Math.max(0.1, Math.round(seconds * 10) / 10),
  ]);
  const packages = { ...table, [key]: Object.fromEntries([...new Map([...kept, ...added])].sort(byName)) };
  return Object.fromEntries(Object.entries(packages).sort(byName));
}

/** Runs each selected file alone under node:test, `jobs` at a time, and answers the seconds of those that passed. */
export async function measureFiles(directory, script, { only = '', jobs } = {}) {
  const { flags, files, deal } = packageTests(directory, script);
  const selected = files.filter((file) => file.replaceAll('\\', '/').includes(only));
  // The file runs with the flags of its script; the reporters and the file concurrency belong to the whole run.
  const args = flags.filter((flag) => !/^--test-(?:concurrency|reporter|reporter-destination)=/.test(flag));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const measured = {};
  const failed = [];
  const queue = [...selected];
  const worker = async () => {
    for (let file = queue.shift(); file; file = queue.shift()) {
      const started = performance.now();
      const code = await new Promise((resolve) => {
        const child = spawn(process.execPath, ['--test', ...args, file], {
          cwd: path.join(root, directory),
          env,
          stdio: 'ignore',
          windowsHide: true,
        });
        child.on('error', () => resolve(1));
        child.on('close', resolve);
      });
      if (code === 0) measured[file] = (performance.now() - started) / 1000;
      else failed.push(file);
    }
  };
  await Promise.all(Array.from({ length: jobs || deal.concurrency }, worker));
  return { files, measured, failed };
}

/** The recorded table, empty while there is none: the read itself says so, nothing asks first whether it exists. */
function readTable(table) {
  try {
    return JSON.parse(fs.readFileSync(table, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return {};
  }
}

async function main(args) {
  const { values } = parseArgs({
    args,
    options: {
      suite: { type: 'string' },
      unit: { type: 'boolean' },
      browser: { type: 'boolean' },
      only: { type: 'string' },
      jobs: { type: 'string' },
      table: { type: 'string' },
    },
  });
  const jobs = values.jobs === undefined ? undefined : Number(values.jobs);
  if (!Object.hasOwn(SUITES, values.suite ?? '') || Boolean(values.unit) === Boolean(values.browser))
    throw new Error('Name one suite (--suite lense|mirage) and one lane (--unit or --browser).');
  if (jobs !== undefined && !(Number.isInteger(jobs) && jobs > 0)) throw new Error('--jobs takes a positive integer.');
  const directory = SUITES[values.suite];
  const table = path.resolve(values.table ?? path.join(root, 'scripts/shard-weights.json'));
  const { files, measured, failed } = await measureFiles(directory, values.unit ? 'test' : 'test:browser', {
    only: values.only,
    jobs,
  });
  const before = readTable(table);
  // A partial run adds to the table; only a run of the whole script knows which records are stale.
  const after = recordWeights(before, directory, measured, values.only ? null : files);
  fs.writeFileSync(table, `${JSON.stringify(after, null, 2)}\n`);
  console.log(`Recorded ${Object.keys(measured).length} files in ${path.relative(process.cwd(), table)}.`);
  if (failed.length) {
    console.error(`Not recorded, the file failed: ${failed.join(', ')}`);
    process.exitCode = 1;
  }
}

if (isEntryPoint(import.meta.url)) {
  answerHelp(process.argv.slice(2), {
    name: 'shard-weights',
    options: ['--suite', '--unit', '--browser', '--only', '--jobs', '--table'],
    usage: `Usage: node scripts/shard-weights.mjs --suite <lense|mirage> (--unit | --browser) [--only <text>] [--jobs <n>]
Runs each test file of the lane alone, as many at once as its script runs, and records the seconds each one takes in
scripts/shard-weights.json. CI shards and the shards of local validation are levelled with these records; a file
without a record takes turns with the other new files. Prepare the lane first (npm run ci:prepare). Runs tests
(local processes and browsers); writes the table only.
  --only <text>    measure the files whose path contains the text and keep every other record
  --jobs <n>       files measured at once (default: the file concurrency of the lane's script)
  --table <path>   the table to update (default: scripts/shard-weights.json)
A failed file keeps its earlier record and the script exits 1.`,
  });
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`shard-weights: ${error.message}`);
    process.exitCode = 1;
  }
}
