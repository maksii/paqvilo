/**
 * Runs the test files of a package script with node:test, as `node --test <flags> <files>` does, but with the files
 * that can share a process in groups: a group is one process that loads the modules once and runs its files one after
 * another (test-group-entry.mjs). `node --test` still starts, limits, reports and times every process; a group is one
 * more file to it, and a file that needs a process of its own is passed to it as before.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isEntryPoint } from '../lense/entry-point.mjs';
import { answerHelp } from './script-help.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const posix = (file) => file.replaceAll('\\', '/');
const byName = (a, b) => (a < b ? -1 : Number(a > b));

const OPTIONS = [
  '--test-concurrency',
  '--test-timeout',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-only',
  '--import',
  '--plan',
];

/** The groups of a package (`.` is the toolkit root) in scripts/test-groups.json, or null: every file runs alone. */
export function groupSettings(directory, file = path.join(root, 'scripts/test-groups.json')) {
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'))[posix(directory) || '.'];
  if (!settings) return null;
  const { files, seconds, isolated = {}, moduleGlobals = {} } = settings;
  if (!(Number.isInteger(files) && files > 1 && seconds > 0))
    throw new Error(`scripts/test-groups.json: ${directory || '.'} needs files (at least 2) and seconds per group.`);
  return { files, seconds, isolated, moduleGlobals };
}

const PROCESS_LISTENER = /^process\.(?:on|once|prependListener|prependOnceListener)\(/m;
const ARGV_SCRIPT = /process\.argv\[1\]/;
const PROCESS_CONTENT =
  /\b(?:registerHooks|moduleLoadList|getActiveResourcesInfo|_getActiveHandles|_getActiveRequests)\b/;
const AWAITED_TEST = /^await (?:test|it|describe|suite)\b/m;
// The marker a test file, or a helper module, asks for a process of its own with (CONTRIBUTING.md).
const OWN_PROCESS = /^\/\/ @test-process own: *(\S.*)$/m;
const TEST_FOLDER = /(?:^|\/)(?:test|testing|test-[^/]+)\//;

function importsTestHooks(text) {
  for (const [, names] of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]node:test['"]/g))
    if (/\b(?:after|afterEach|before|beforeEach)\b/.test(names)) return true;
  return false;
}

/** Why the text of a test file, or of a helper module its tests import, cannot share a process; else undefined. */
function textReason(text, helper) {
  const marked = OWN_PROCESS.exec(text);
  if (marked) return `asks for a process of its own: ${marked[1].trim()}`;
  if (ARGV_SCRIPT.test(text)) return 'reads process.argv[1], the script its process was started with';
  if (PROCESS_LISTENER.test(text)) return 'adds a process listener when it is loaded';
  if (helper && importsTestHooks(text))
    return 'imports node:test hooks: registered while it loads, they would belong to the first file of a group only';
  if (!helper && AWAITED_TEST.test(text))
    return 'awaits a test at its top level: in a group that wait ends before the test ran';
  // A helper too: a file that watches through it which modules an import loads sees none that a file before it loaded.
  return PROCESS_CONTENT.test(text) ? 'looks at the modules or handles of its process' : undefined;
}

/**
 * The test files that keep a process of their own, each with the reason: a file named in `isolated` (path or glob from
 * the package folder, with its reason), a file that asks for it (`// @test-process own: <reason>`), a file whose text
 * shows that it depends on its process, and a file that imports a helper module that asks or does. Helpers are the modules in test folders of the package (test, testing, test-*),
 * followed through relative imports; any other module is the product, which a group loads once on purpose.
 */
export function isolatedFiles(files, { cwd, isolated = {} }) {
  const read = (file) => {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  };
  const relativeImports = (file, text) =>
    [...text.matchAll(/(?:\bfrom|\bimport)\s*(?:\(\s*)?['"](\.[^'"\n]+)['"]/g)].map(([, specifier]) =>
      path.resolve(path.dirname(file), specifier),
    );
  // Each helper module is read once: its own reason and the modules it imports.
  const helpers = new Map();
  const helper = (file) => {
    let known = helpers.get(file);
    if (!known) {
      const text = TEST_FOLDER.test(posix(path.relative(cwd, file))) ? read(file) : null;
      known =
        text === null ? { imports: [] } : { reason: textReason(text, true), imports: relativeImports(file, text) };
      helpers.set(file, known);
    }
    return known;
  };
  // The reason of the first helper with one among those the imports reach; `seen` ends import cycles.
  const importedReason = (imports) => {
    const seen = new Set();
    const queue = [...imports];
    while (queue.length) {
      const file = queue.shift();
      if (seen.has(file)) continue;
      seen.add(file);
      const { reason, imports: next } = helper(file);
      if (reason) return `its helper ${posix(path.relative(cwd, file))} ${reason}`;
      queue.push(...next);
    }
    return undefined;
  };
  const reasons = new Map();
  for (const file of files) {
    const listed = Object.entries(isolated).find(([pattern]) => path.matchesGlob(posix(file), pattern));
    if (listed) {
      reasons.set(file, listed[1]);
      continue;
    }
    const absolute = path.resolve(cwd, file);
    const text = read(absolute);
    if (text === null) continue;
    const reason = textReason(text, false) || importedReason(relativeImports(absolute, text));
    if (reason) reasons.set(file, reason);
  }
  return reasons;
}

/**
 * Groups of files that share a process: the files by recorded seconds (scripts/shard-weights.json), longest first, a
 * group closing at `files` files or `seconds` recorded seconds. Long files so end up alone or with few others, and the
 * many short ones fill whole groups. The same files and weights give the same groups on every system.
 */
export function dealGroups(files, { weights = {}, files: size, seconds }) {
  const weight = (file) => {
    const recorded = weights[posix(file)];
    return recorded > 0 && Number.isFinite(recorded) ? recorded : 0;
  };
  const groups = [];
  let current;
  for (const file of files.toSorted((a, b) => weight(b) - weight(a) || byName(a, b))) {
    if (!current || current.files.length >= size || current.seconds + weight(file) > seconds) {
      current = { files: [], seconds: 0 };
      groups.push(current);
    }
    current.files.push(file);
    current.seconds += weight(file);
  }
  return groups;
}

/** What `node --test` is given: the groups, and the files that run alone with the reasons. A group of one is its file. */
export function testPlan(files, { cwd, settings, weights = {} }) {
  const names = files.map(posix);
  const isolated = settings ? isolatedFiles(names, { cwd, isolated: settings.isolated }) : null;
  const shared = isolated ? names.filter((file) => !isolated.has(file)) : [];
  const dealt = dealGroups(shared, { weights, ...settings });
  const groups = dealt.filter((group) => group.files.length > 1).map((group) => group.files);
  const alone = names.filter((file) => !groups.some((group) => group.includes(file)));
  return { groups, alone, isolated: Object.fromEntries(isolated ?? []) };
}

const entrySource = (files, index, total, options) =>
  `// Test group ${index + 1} of ${total} (scripts/test-groups.mjs): each file runs as a suite of this process.\n` +
  `import { runGroup } from ${JSON.stringify(pathToFileURL(path.join(root, 'scripts/test-group-entry.mjs')).href)};\n` +
  `await runGroup(${JSON.stringify(files)}, ${JSON.stringify(options)});\n`;

/** One entry file per group; `moduleGlobals` are the names (globs) of the globals that modules register and keep. */
function writeEntries(directory, groups, moduleGlobals) {
  const width = String(groups.length).length;
  return groups.map((files, index) => {
    const number = String(index + 1).padStart(width, '0');
    const entry = path.join(directory, `test-group-${number}-of-${groups.length}.mjs`);
    fs.writeFileSync(entry, entrySource(files, index, groups.length, { moduleGlobals }));
    return { entry, files };
  });
}

/**
 * The record of a run (test-groups-reporter.mjs): its `lines`, each an object, and what could not be read. A run that
 * ended while it wrote leaves its last line without an end: `cut`. The lines before it stand, and a file the missing
 * ones would have named has none. A line that ends and is no object is not expected: `damaged` counts them, and what
 * such a line could have said is not taken as unsaid (groupOutcomes, secondRunReport). No record is an empty one.
 */
export function readRecord(file) {
  const record = { lines: [], cut: false, damaged: 0 };
  let rows;
  try {
    rows = fs.readFileSync(file, 'utf8').split('\n');
  } catch {
    return record;
  }
  // What follows the last line end: nothing, when the last line was written whole.
  const last = rows.length - 1;
  rows.forEach((row, index) => {
    if (!row) return;
    let line = null;
    try {
      line = JSON.parse(row);
    } catch {
      // Counted below.
    }
    if (line !== null && typeof line === 'object' && !Array.isArray(line)) record.lines.push(line);
    else if (index === last) record.cut = true;
    else record.damaged += 1;
  });
  return record;
}

/**
 * What a run left to do, from the lines of its record: for each group the files without a suite line (`unreached`: the
 * process ended before or while they ran), the files whose suite failed (`failed`), and whether the process failed
 * although every file ended and none failed (`unexplained`: an exit code a file set, or something left open).
 * node:test reports the exit of a process only when no top-level test of it failed. `unreadable` says that the run
 * failed and its record has a damaged line: that line may be the exit of any group none of whose tests failed, so each
 * such group counts as unexplained. A lost suite line leaves its file unreached, and a lost failure a failed suite.
 */
export function groupOutcomes(entries, lines, { unreadable = false } = {}) {
  const same = (a, b) => path.resolve(a) === path.resolve(b);
  return entries.map(({ entry, files }) => {
    const own = lines.filter((line) => line.entry !== undefined && same(line.entry, entry));
    const suites = new Map(own.filter((line) => line.suite !== undefined).map((line) => [line.suite, line.failed]));
    const unreached = files.filter((file) => !suites.has(file));
    const failed = files.filter((file) => suites.get(file) === true);
    const ended =
      own.some((line) => line.exit !== undefined) || (unreadable && !own.some((line) => line.failure !== undefined));
    return { entry, files, unreached, failed, unexplained: ended && !unreached.length };
  });
}

// Set when this process was told to stop: the run under way is ended and none is started after it.
let stopped = false;

// The mark of the second run in the environment: the test process that finds it takes it out (test-group-alone.mjs).
const SECOND_RUN = 'PAQ_TEST_GROUPS_SECOND_RUN';

function runNode(args, cwd, env = process.env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: 'inherit', windowsHide: true });
    const end = () => {
      stopped = true;
      child.kill();
    };
    process.on('SIGINT', end);
    process.on('SIGTERM', end);
    child.once('error', (error) => {
      console.error(`test-groups: cannot start node --test: ${error.message}`);
      resolve(1);
    });
    child.once('close', (code) => {
      process.off('SIGINT', end);
      process.off('SIGTERM', end);
      resolve(code ?? 1);
    });
  });
}

/** The reporter that writes the record, after the caller's own: node wants a destination for each of several. */
function reporterFlags(flags, record) {
  const own = [];
  // Naming a reporter replaces node's default, and a single reporter may leave its destination, stdout, unnamed.
  if (!flags.some((flag) => flag.startsWith('--test-reporter='))) own.push('--test-reporter=spec');
  if (!flags.some((flag) => flag.startsWith('--test-reporter-destination=')))
    own.push('--test-reporter-destination=stdout');
  return [
    ...own,
    `--test-reporter=${pathToFileURL(path.join(root, 'scripts/test-groups-reporter.mjs')).href}`,
    `--test-reporter-destination=${record}`,
  ];
}

const say = (line) => console.log(`[test-groups] ${line}`);

/** One failed test of a run's record, as the report of a second pass lists it. */
function failedTestLine({ failure, at, message, exit }) {
  const place = at ? ` (${at})` : '';
  const ended = exit === undefined ? '' : ` [ended with ${exit}]`;
  return `  ✖ ${failure}${place}${ended} ${message}`;
}

const UNKNOWN = 'whether it fails alone is not known: the record of the second run has a line that cannot be read';

/**
 * What the second run says of a file: 'failed', 'passed', or null where it cannot say. A file without a failed test in
 * the record of that run passed alone only when the run passed (`alone`, its exit code, is 0) or the record is whole: a
 * line that was cut off or cannot be read may be the file's failure.
 */
function aloneVerdicts(second, alone, cwd) {
  const failed = new Set(
    second.lines
      .filter((line) => line.failure !== undefined && line.entry !== undefined)
      .map((line) => path.resolve(line.entry)),
  );
  const passed = alone === 0 || !(second.cut || second.damaged) ? 'passed' : null;
  return (file) => (failed.has(path.resolve(cwd, file)) ? 'failed' : passed);
}

/** What the files of one group that ran again did in the group and alone. */
function groupReport({ entry, files, unreached, failed, unexplained }, verdict) {
  const group = path.basename(entry);
  const aloneIt = (file) => (verdict(file) ? `alone it ${verdict(file)}` : UNKNOWN);
  const failedInGroup = (file) => {
    if (verdict(file) === 'failed') return `${file} failed in ${group} and alone.`;
    if (verdict(file) === null) return `${file} failed in ${group}; ${UNKNOWN}.`;
    return (
      `${file} failed in ${group} and passed alone: a file before it in the group changed their process, or ` +
      `the failure comes and goes. The group: ${files.join(', ')}.`
    );
  };
  return [
    ...failed.map(failedInGroup),
    ...unreached.map((file) => `${file} was not reached or did not end in ${group}; ${aloneIt(file)}.`),
    ...(unexplained ? files : []).map((file) => `${file} passed in ${group}, whose process failed; ${aloneIt(file)}.`),
  ];
}

/**
 * After a second run, as lines to say: what each of its files did in its group and alone, and every failed test of both
 * runs. `first` and `second` are the records, `alone` the exit code of the second run. A record that lost a line says
 * so, and what the second run cannot say of a file is said as not known (aloneVerdicts).
 */
export function secondRunReport(outcomes, again, { cwd, first, second, alone }) {
  const verdict = aloneVerdicts(second, alone, cwd);
  const report = outcomes.flatMap((outcome) => groupReport(outcome, verdict));
  const failures = [...first.lines, ...second.lines].filter((line) => line.failure !== undefined);
  if (failures.length)
    report.push(`Failed tests of both runs (${again.length} files ran again, each in its own process):`);
  report.push(...failures.map(failedTestLine));
  const lost = Object.entries({ first, second }).filter(([, record]) => record.cut || record.damaged);
  for (const [run] of lost)
    report.push(`The record of the ${run} run has a line that cannot be read: a failed test of it may be missing.`);
  return report;
}

// CreateProcessW takes 32,767 characters, quotes and terminator included.
const fitsCommandLine = (args) =>
  process.platform !== 'win32' ||
  [process.execPath, ...args].reduce((total, argument) => total + argument.length + 3, 0) <= 32767;

// A name or skip pattern is matched against a test's name with its suites, and a group adds the file's suite.
const selectsTests = (flag) => /^--test-(?:name-pattern|skip-pattern|only)(?:=|$)/.test(flag);

/**
 * Whether PAQ_TEST_GROUPS=off asks for one process per file; any other value of it is refused. Not a PAQVILO_ name:
 * the toolkit refuses an unknown PAQVILO_ setting in every CLI that a test starts.
 */
export function groupsOff(env = process.env) {
  const value = env.PAQ_TEST_GROUPS;
  if (value === undefined || value === '') return false;
  if (value !== 'off') throw new Error(`PAQ_TEST_GROUPS is "${value}": the only value is "off".`);
  return true;
}

/**
 * Runs the files (paths from `cwd`, the package folder) and resolves with the exit code. A group process that ends
 * before all its files ended, or fails, has those files run again, each in its own process: the first run decides
 * whether the lane failed, the second says which file fails alone. Only a group that ended early with exit code 0
 * leaves the verdict on its unreached files to the second run, as their own processes always had it.
 *
 * Without groups this is `node --test <flags> <patterns>`, the files as the caller named them: a package without
 * settings, a run that selects tests by name, a run with PAQ_TEST_GROUPS=off in `env`, and a Windows command line
 * the files and groups would not fit.
 */
export async function runTests(
  files,
  flags,
  { cwd = process.cwd(), settings, weights, patterns = files, temporary = os.tmpdir(), env = process.env } = {},
) {
  const grouped = settings && !flags.some(selectsTests) && !groupsOff(env);
  const plan = testPlan(files, { cwd, settings: grouped ? settings : null, weights });
  if (!plan.groups.length) return runNode(['--test', ...flags, ...patterns], cwd);
  const directory = fs.mkdtempSync(path.join(temporary, 'paqvilo-test-groups-'));
  try {
    const entries = writeEntries(directory, plan.groups, Object.keys(settings.moduleGlobals ?? {}));
    const record = path.join(directory, 'first.jsonl');
    // node:test runs what it is given in the order of the paths, whatever the order here.
    const args = [
      '--test',
      ...flags,
      ...reporterFlags(flags, record),
      ...plan.alone,
      ...entries.map(({ entry }) => entry),
    ];
    if (!fitsCommandLine(args)) {
      say(`${files.length} test files and ${entries.length} groups do not fit a command line: every file runs alone.`);
      return await runNode(['--test', ...flags, ...patterns], cwd);
    }
    say(
      `${files.length} test files: ${files.length - plan.alone.length} in ${entries.length} group processes, ${plan.alone.length} in a process of their own.`,
    );
    const code = await runNode(args, cwd);
    const first = readRecord(record);
    const outcomes = groupOutcomes(entries, first.lines, { unreadable: first.damaged > 0 && code !== 0 });
    const again = outcomes.flatMap(({ files: own, unreached, failed, unexplained }) =>
      unexplained ? own : [...failed, ...unreached],
    );
    if (!again.length || stopped) return code;
    say(
      `${again.length} files failed in a group process or were not reached by it. They run again, each in its own process:`,
    );
    const repeat = path.join(directory, 'second.jsonl');
    // A file that left something open would keep its own process for ever: test-group-alone.mjs ends and names it,
    // in the processes that find the mark.
    const guard = `--import=${pathToFileURL(path.join(root, 'scripts/test-group-alone.mjs')).href}`;
    const marked = { ...process.env, [SECOND_RUN]: '1' };
    const alone = await runNode(['--test', ...flags, guard, ...reporterFlags(flags, repeat), ...again], cwd, marked);
    for (const line of secondRunReport(outcomes, again, { cwd, first, second: readRecord(repeat), alone })) say(line);
    return code || alone;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function main(args) {
  const flags = args.filter((arg) => arg.startsWith('--') && arg !== '--plan');
  const cwd = process.cwd();
  const patterns = args.filter((arg) => !arg.startsWith('-'));
  const files = patterns
    .flatMap((arg) => (/[*?[{]/.test(arg) ? fs.globSync(arg, { cwd }).sort(byName) : [arg]))
    .map(posix);
  if (!files.length) throw new Error('no test files: name files or a glob from the package folder.');
  const directory = posix(path.relative(root, cwd));
  const settings = groupSettings(directory);
  const weights =
    JSON.parse(fs.readFileSync(path.join(root, 'scripts/shard-weights.json'), 'utf8'))[directory || '.'] ?? {};
  if (args.includes('--plan')) {
    console.log(JSON.stringify(testPlan(files, { cwd, settings: groupsOff() ? null : settings, weights }), null, 2));
    return;
  }
  process.exitCode = await runTests(files, flags, { cwd, settings, weights, patterns });
}

if (isEntryPoint(import.meta.url)) {
  answerHelp(process.argv.slice(2), {
    name: 'test-groups',
    options: OPTIONS,
    usage: `Usage: node <toolkit>/scripts/test-groups.mjs [node:test options] [--plan] <test files or globs>
Runs the test files with \`node --test\` from the package folder it is started in. Files that can share a process run
in groups, one process per group, one file after another, each as a suite named after the file; the others keep a
process of their own. scripts/test-groups.json holds, per package folder, the size of a group (files and recorded
seconds), the files that run alone with the reason, and the globals that its modules register for their process (a
registered symbol as Symbol.for(<key>)); a package without an entry runs every file alone. A file also runs alone when it, or a helper module its tests import,
has a line \`// @test-process own: <reason>\`, reads process.argv[1], adds a process listener while it loads or looks at
the modules or handles of its process, when a helper registers node:test hooks, and when the file awaits a test at its
top level. \`node --test <file>\` runs one file as before, and with PAQ_TEST_GROUPS=off in the environment every
file runs alone. Between the files of a group the environment, the working directory, node:test mocks and the globals
are put back; a file that left a global removed, replaced or added fails under its own name. A registered symbol
(Symbol.for) that is there when the file has loaded stays, and so does a listed global whenever its module registers it.
  --test-concurrency=<n>, --test-timeout=<ms>, --test-reporter=<name>, --test-reporter-destination=<path>,
  --test-name-pattern=<text>, --test-skip-pattern=<text>, --test-only, --import=<module>
                 passed to node --test; the concurrency counts processes, a group being one. A run with a name
                 pattern, a skip pattern or --test-only has no groups: every file runs alone
  --plan         print the groups and the files that run alone, with the reasons, as JSON; runs nothing
A group process that fails, or ends before all its files ended, has those files run again in processes of their own,
and the output says for each whether it also fails alone. The exit code is not 0 when either run failed. With
--test-timeout, a file that is still loading after that time fails and ends its group, and a process that something
keeps alive that long after its last test ended, in either run, says so and ends. A child or a worker that a test file
starts is started as under \`node --test <file>\` in both runs.`,
  });
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`test-groups: ${error.message}`);
    process.exitCode = 1;
  }
}
