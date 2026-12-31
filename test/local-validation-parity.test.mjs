// @test-kind tooling: local validation steps and the hosted CI wiring they mirror, on repository scripts only
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { ENV_SETTINGS, readEnvSettings } from '../lense/config.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { ciLanes, classifyChanges, createChangeClassifier } from '../.github/scripts/change-scope.mjs';
import { acquireCiWorkspaceLease } from '../scripts/ci-workspace-lease.mjs';
import {
  GUIDE_TESTS,
  WORKFLOW_ENVIRONMENT,
  changedTests,
  localBrowserChannels,
  mirageUnitExtraCommands,
  packageTests,
  runSteps,
  runnerTemporaryDirectory,
  shardFiles,
  stepEnvironment,
  stepLogTail,
  unpushedFiles,
  validationRepeat,
  validationSteps,
  windowsPowerShellEnvironment,
} from '../scripts/ci.mjs';
import {
  CODEQL_BUNDLE,
  CODEQL_QUERY_SPLIT,
  codeqlConfig,
  codeqlLanguages,
  dismissedKeys,
  securitySuite,
  undismissedResults,
} from '../scripts/codeql.mjs';
import { groupsOff } from '../scripts/test-groups.mjs';

const classifyCheckout = createChangeClassifier();
// Plans compared here must not depend on this machine's free memory: the scan budget is asserted in ci-receipts.
const local = { PAQ_CI_OVERLAP_CODEQL: '0' };
const steps = (scope, suites, options = {}, platform = 'win32') =>
  validationSteps(scope, suites, { env: local, ...options }, platform);
const labels = (list) => list.map((step) => step.label);

test('parallel full validation distributes the files of every long lane once and keeps all other commands', () => {
  const scope = classifyChanges([], { full: true });
  const suites = ['mirage', 'lense', 'examples'];
  const whole = steps(scope, suites);
  const parallel = steps(scope, suites, { jobs: 5 });
  const lanes = [];
  for (const suite of ['mirage', 'lense'])
    for (const [kind, channels] of [
      ['unit', [null]],
      ['browser', ['chromium', 'msedge']],
    ])
      for (const channel of channels) {
        const label = [suite, kind, ...(channel === 'msedge' ? [channel] : [])].join(' ');
        lanes.push({ suite, kind, channel, label });
      }
  const split = (label) =>
    parallel.filter(
      ({ label: step }) => step.startsWith(label + ' ') && /^\d+\/\d+$/.test(step.slice(label.length + 1)),
    );
  const unsplit = (plan) =>
    plan.filter((step) => !lanes.some(({ label }) => step.label === label || split(label).includes(step)));
  assert.deepEqual(unsplit(parallel), unsplit(whole), 'every other step is the same and in the same order');
  for (const { suite, kind, channel, label } of lanes) {
    const expected = ciLanes(kind, [suite], 'local').map((lane) => `${label} ${lane.shard}`);
    assert.ok(expected.length > 1, `${label} is split locally`);
    const shards = split(label);
    assert.deepEqual(labels(shards), expected);
    const [lane] = whole.filter((step) => step.label === label);
    const directory = suite === 'mirage' ? 'mirage' : '';
    const { files, deal } = packageTests(directory, kind === 'unit' ? 'test' : 'test:browser');
    const partitions = shards.map(({ commands, ...step }) => {
      assert.equal(commands.length, 1);
      const [command] = commands;
      // A shard is its whole lane's command with a shard, under the same environment and process budget.
      const { commands: wholeCommands, ...wholeStep } = lane;
      assert.deepEqual({ ...step, label }, wholeStep);
      assert.deepEqual({ ...command, args: command.args.slice(0, -4) }, wholeCommands[0]);
      assert.equal(command.coverage, kind === 'unit' ? true : undefined);
      assert.equal(command.env.PAQ_CI_BROWSER, channel ?? 'chromium');
      assert.equal(command.args.at(-4), '--shard');
      // The shard is handed its share of the one list this run dealt, so it does not list the files again.
      assert.equal(command.args.at(-2), '--shard-files');
      assert.equal(command.args.at(-1), shardFiles(files, command.args.at(-3), deal).join(','));
      // Windows limits a command line to 32,767 characters.
      const line = [process.execPath, ...command.args].reduce((total, word) => total + word.length + 3, 0);
      assert.ok(line <= 32767, `${label} ${command.args.at(-3)}: ${line} characters`);
      return command.args.at(-3);
    });
    assert.deepEqual(partitions.flatMap((part) => shardFiles(files, part, deal)).sort(), files, label);
    assert.deepEqual(
      shards.flatMap(({ commands: [command] }) => command.args.at(-1).split(',')).sort(),
      files,
      `${label}: every file is handed to one shard`,
    );
    if (suite === 'mirage' && kind === 'unit')
      assert.deepEqual(partitions.flatMap(mirageUnitExtraCommands), mirageUnitExtraCommands());
  }
  assert.deepEqual(steps(scope, suites, { jobs: 2 }), whole);
  assert.deepEqual(steps(scope, suites, { jobs: 3 }), whole);
  const changed = [path.posix.join('mirage', packageTests('mirage', 'test').files[0].replaceAll('\\', '/'))];
  const repeated = steps(scope, suites, { jobs: 5, changed, repeat: 2 });
  assert.equal(repeated.find((step) => step.label === 'mirage unit').commands.length, 3);
  assert.deepEqual(
    steps(scope, suites, { jobs: 5, env: { GITHUB_ACTIONS: 'true' } }),
    steps(scope, suites, { env: { GITHUB_ACTIONS: 'true' } }),
  );
});

test('local fixture budgets account for the actual file concurrency without multiplying the CPU pool', async () => {
  const { fixtureSlots } = await import('../scripts/ci.mjs');
  const plan = steps(classifyChanges([], { full: true }), ['mirage', 'lense']);
  const GiB = 2 ** 30;
  for (const suite of ['mirage', 'lense']) {
    const manifest = new URL(suite === 'mirage' ? '../mirage/package.json' : '../package.json', import.meta.url);
    const { scripts } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    assert.match(scripts.test, / --test-concurrency=4 /);
    assert.match(scripts['test:browser'], / --test-concurrency=2 /);
    const unit = plan.find((step) => step.label === `${suite} unit`);
    assert.equal(fixtureSlots(unit, 5, 20, 96 * GiB), 1);
    for (const lane of plan.filter((step) => step.label.startsWith(`${suite} browser`))) {
      assert.equal(fixtureSlots(lane, 5, 20, 96 * GiB), 2);
      assert.equal(fixtureSlots(lane, 5, 20, 16 * GiB), 1, 'memory constrained');
      assert.equal(fixtureSlots(lane, 5, 12, 96 * GiB), 1, 'CPU constrained');
      assert.equal(fixtureSlots(lane, 5, 20, 96 * GiB, '1'), 1, 'inherited cap');
      assert.equal(fixtureSlots(lane, 1, 16, 96 * GiB), 4, 'preserve existing serial budget');
    }
  }
});

test('hosted Mirage browser shards budget their two files without changing test flags or inherited limits', async () => {
  const { shardEnvironment } = await import('../scripts/ci.mjs');
  const { scripts } = JSON.parse(fs.readFileSync(new URL('../mirage/package.json', import.meta.url), 'utf8'));
  const flags = scripts['test:browser'].split(' ').slice(2, -1);
  const env = Object.freeze({ GITHUB_ACTIONS: 'true', NODE_V8_COVERAGE: 'raw', PAQ_CI_BROWSER: 'chromium' });
  const slots = (cpus, freeGiB) =>
    shardEnvironment('mirage', 'test:browser', flags, env, cpus, freeGiB * 2 ** 30).PAQ_TEST_PROCESS_SLOTS;
  assert.deepEqual(shardEnvironment('mirage', 'test:browser', flags, env, 4, 8 * 2 ** 30), {
    ...env,
    PAQ_TEST_PROCESS_SLOTS: '2',
  });
  assert.equal(slots(3, 16), '1');
  assert.equal(slots(4, 7), '1');
  assert.equal(slots(16, 16), '4');
  for (const other of [{}, { ...env, PAQ_TEST_PROCESS_SLOTS: '1' }, { ...env, PAQ_TEST_PROCESS_SLOTS: 'bad' }])
    assert.equal(shardEnvironment('mirage', 'test:browser', flags, other), other);
  assert.equal(shardEnvironment('', 'test:browser', flags, env), env);
  assert.equal(shardEnvironment('mirage', 'test', flags, env), env);
  assert.equal(shardEnvironment('mirage', 'test:browser', ['--test-concurrency=4'], env), env);
  assert.equal(shardEnvironment('mirage', 'test:browser', [...flags, '--test-concurrency=4'], env), env);
});

test('local Windows validation runs every hosted browser channel of each lane, Linux only Chromium', () => {
  assert.deepEqual(localBrowserChannels('win32'), ['chromium', 'msedge']);
  assert.deepEqual(localBrowserChannels('linux'), ['chromium']);
  const scope = classifyChanges([], { full: true });
  const windows = steps(scope, ['mirage', 'lense', 'examples']);
  for (const suite of ['mirage', 'lense']) {
    const chromium = windows.find((step) => step.label === `${suite} browser`);
    const edge = windows.find((step) => step.label === `${suite} browser msedge`);
    assert.deepEqual(chromium.commands[0].env, { PAQ_CI_BROWSER: 'chromium' });
    assert.deepEqual(edge.commands[0].env, { PAQ_CI_BROWSER: 'msedge' });
    assert.deepEqual(edge.commands[0].args, ['scripts/ci.mjs', 'verify', '--suite', suite, '--browser', '--prepared']);
  }
  // The examples share one installed project, so Edge runs after Chromium inside the same ordered step.
  const examples = windows.find((step) => step.label === 'examples');
  assert.deepEqual(
    examples.commands.map((command) => [command.args.slice(3).join(' '), command.env.PAQ_CI_BROWSER]),
    [
      ['examples --unit --prepared', 'chromium'],
      ['examples --browser --prepared', 'chromium'],
      ['examples --browser --prepared', 'msedge'],
    ],
  );
  const linux = steps(scope, ['mirage', 'lense', 'examples'], {}, 'linux');
  assert.equal(
    labels(linux).some((label) => label.includes('msedge')),
    false,
  );
  assert.equal(linux.find((step) => step.label === 'examples').commands.length, 2);
});

test('local unit lanes run under Node coverage as the hosted SonarQube lanes do; browser and hosted lanes do not', () => {
  const changed = ['test/local-validation-parity.test.mjs'];
  const scope = classifyChanges([], { full: true });
  const covered = (list) =>
    list.flatMap((step) =>
      step.commands
        .filter((command) => command.coverage)
        .map((command) =>
          command.args[0] === 'scripts/ci.mjs'
            ? command.args.slice(3, 5).join(' ')
            : command.args.at(-1).replaceAll('\\', '/'),
        ),
    );
  const all = ['mirage', 'lense', 'examples'];
  assert.deepEqual(covered(steps(scope, all, { changed, repeat: 1 })), [
    'mirage --unit',
    'lense --unit',
    'test/local-validation-parity.test.mjs',
    'examples --unit',
  ]);
  assert.deepEqual(covered(steps(scope, all, { changed, repeat: 1, env: { GITHUB_ACTIONS: 'true' } })), []);
  const ci = YAML.parse(fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  assert.equal(JSON.stringify(ci).includes('NODE_V8_COVERAGE'), false, 'hosted CI lanes keep the plain mode');
});

test('a coverage command gets its own directory in the temporary folder of the run, outside the checkout, never the caller value, removed on failure', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paq-ci-coverage-'));
  ownedFixture(t).remove(() => fs.promises.rm(directory, { recursive: true, force: true }));
  // The temporary folder of the run: os.tmpdir() of the validation process, on local Windows runnerTemporaryDirectory.
  const temporary = path.join(directory, 'runner-temporary');
  const checkout = path.join(directory, 'checkout');
  for (const folder of [temporary, checkout]) fs.mkdirSync(folder);
  const record = path.join(directory, 'record.mjs');
  fs.writeFileSync(
    record,
    `import fs from 'node:fs'; const value = process.env.NODE_V8_COVERAGE ?? ''; fs.appendFileSync(${JSON.stringify(path.join(directory, 'seen.txt'))}, value + '|' + (value && fs.existsSync(value)) + String.fromCharCode(10)); process.exitCode = Number(process.argv[2]);`,
  );
  const caller = path.join(directory, 'caller-coverage');
  const inherited = process.env.NODE_V8_COVERAGE;
  process.env.NODE_V8_COVERAGE = caller;
  t.after(() => {
    if (inherited === undefined) delete process.env.NODE_V8_COVERAGE;
    else process.env.NODE_V8_COVERAGE = inherited;
  });
  const logs = path.join(checkout, 'run', 'logs');
  await assert.rejects(
    runSteps(
      [
        {
          label: 'unit',
          commands: [
            { args: [record, '0'], coverage: true },
            { args: [record, '1'], coverage: true },
          ],
        },
        { label: 'plain', commands: [[record, '0']] },
      ],
      1,
      { cwd: checkout, logs, temporary },
    ),
    /Validation failed: unit\./,
  );
  const seen = fs
    .readFileSync(path.join(directory, 'seen.txt'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => line.split('|'));
  assert.equal(seen.length, 3);
  for (const [value, existed] of seen.slice(0, 2)) {
    assert.equal(path.dirname(value), temporary, 'in the temporary folder, not in the checkout');
    assert.match(path.basename(value), /^paqvilo-v8-coverage-[0-9a-f]{12}-[A-Za-z0-9]{6}$/, 'named for its checkout');
    assert.equal(existed, 'true', 'the directory exists while the command runs');
    assert.equal(fs.existsSync(value), false, 'and is gone when it ends, also after a failure');
  }
  assert.notEqual(seen[0][0], seen[1][0], 'each command has a directory of its own');
  assert.deepEqual(seen[2], [caller, 'false'], 'a plain command is left as the caller started it');
  assert.deepEqual(fs.readdirSync(temporary), []);
  const written = fs.readdirSync(checkout, { recursive: true }).filter((name) => name.includes('v8-coverage'));
  assert.deepEqual(written, [], 'the checkout holds no coverage data');
});

test('a coverage run first removes the coverage directories earlier runs of its checkout left behind, and nothing else', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paq-ci-coverage-leftover-'));
  ownedFixture(t).remove(() => fs.promises.rm(directory, { recursive: true, force: true }));
  const temporary = path.join(directory, 'runner-temporary');
  const checkout = path.join(directory, 'checkout');
  // Checkouts share the temporary folder: the directory of another checkout's run, and an entry of something else.
  const other = path.join(temporary, 'paqvilo-v8-coverage-000000000000-AbCdEf');
  for (const folder of [checkout, other, path.join(temporary, 'v8-coverage-notes')])
    fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(other, 'coverage-1.json'), '{}');
  // Where earlier versions wrote coverage: inside a run folder of the checkout.
  const earlier = path.join(checkout, '.paqvilo', 'ci', 'runs', 'run-1-AbCdEf');
  fs.mkdirSync(path.join(earlier, 'v8-coverage-left'), { recursive: true });
  fs.writeFileSync(path.join(earlier, 'v8-coverage-left', 'coverage-1.json'), '{}');
  fs.mkdirSync(path.join(earlier, 'logs'));
  fs.writeFileSync(path.join(earlier, 'logs', 'unit.log'), 'evidence');
  const lane = [{ label: 'unit', commands: [{ args: ['-e', ''], coverage: true }] }];
  // An interrupted run leaves its directory: here one whose removal fails.
  const left = [];
  const interrupted = (target) => {
    left.push(target);
    throw Object.assign(new Error('Invented interruption'), { code: 'EBUSY' });
  };
  // A run that does not hold the checkout's lease removes nothing that earlier runs left.
  await runSteps(lane, 1, { cwd: checkout, temporary, removeDirectory: interrupted });
  assert.deepEqual(left.map(path.dirname), [temporary], 'one leftover, in the temporary folder');
  await runSteps(lane, 1, { cwd: checkout, temporary });
  assert.equal(fs.existsSync(left[0]), true, 'a run without the lease leaves the leftover');
  assert.equal(fs.existsSync(path.join(earlier, 'v8-coverage-left')), true);
  // Only the process that holds the checkout's lease removes leftovers, so the next runs are made as that owner.
  const environment = {};
  const release = await acquireCiWorkspaceLease(checkout, environment);
  try {
    await runSteps([{ label: 'plain', commands: [['-e', '']] }], 1, { cwd: checkout, temporary, environment });
    assert.equal(fs.existsSync(left[0]), true, 'a run without coverage leaves them');
    await runSteps(lane, 1, { cwd: checkout, temporary, environment });
  } finally {
    await release();
  }
  assert.deepEqual(
    fs.readdirSync(temporary).sort(),
    [path.basename(other), 'v8-coverage-notes'],
    'the leftover of this checkout is gone; the other checkout and other entries stay',
  );
  assert.equal(fs.readFileSync(path.join(other, 'coverage-1.json'), 'utf8'), '{}');
  assert.deepEqual(fs.readdirSync(earlier), ['logs'], 'the coverage data in the run folder is gone, its logs stay');
  assert.equal(fs.readFileSync(path.join(earlier, 'logs', 'unit.log'), 'utf8'), 'evidence');
});

test('a coverage directory that cannot be removed is left to the next run and does not fail a passed lane', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paq-ci-coverage-busy-'));
  ownedFixture(t).remove(() => fs.promises.rm(directory, { recursive: true, force: true }));
  const attempts = [];
  const busy = (target) => {
    attempts.push(target);
    throw Object.assign(new Error('Invented busy directory'), { code: 'EBUSY' });
  };
  const lane = [{ label: 'unit', commands: [{ args: ['-e', ''], coverage: true }] }];
  const temporary = path.join(directory, 'runner-temporary');
  fs.mkdirSync(temporary);
  const environment = {};
  const release = await acquireCiWorkspaceLease(directory, environment);
  try {
    await runSteps(lane, 1, { cwd: directory, temporary, removeDirectory: busy, environment });
    assert.equal(attempts.length, 1);
    assert.equal(fs.existsSync(attempts[0]), true, 'the directory stays for the next run');
    await runSteps(lane, 1, { cwd: directory, temporary, environment });
    assert.equal(fs.existsSync(attempts[0]), false, 'the next coverage run removes it');
  } finally {
    await release();
  }
});

test('Linux and macOS test lanes without coverage share one Node compile cache per run, outside the checkout, removed when the run ends', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paq-ci-compiled-'));
  ownedFixture(t).remove(() => fs.promises.rm(directory, { recursive: true, force: true }));
  const temporary = path.join(directory, 'runner-temporary');
  const checkout = path.join(directory, 'checkout');
  for (const folder of [temporary, path.join(checkout, 'scripts')]) fs.mkdirSync(folder, { recursive: true });
  // The lanes of the real plan start `scripts/ci.mjs verify` in the checkout: here a stand-in that records what it got.
  const seenFile = path.join(directory, 'seen.jsonl');
  fs.writeFileSync(
    path.join(checkout, 'scripts', 'ci.mjs'),
    `import fs from 'node:fs'; const value = process.env.NODE_COMPILE_CACHE ?? ''; fs.appendFileSync(${JSON.stringify(seenFile)}, JSON.stringify({ kind: process.argv[5], value, existed: Boolean(value) && fs.existsSync(value) }) + String.fromCharCode(10));`,
  );
  const plan = steps(classifyChanges([], { full: true }), ['lense'], {}, 'linux').filter((step) =>
    ['lense unit', 'lense browser'].includes(step.label),
  );
  assert.deepEqual(labels(plan), ['lense unit', 'lense browser']);
  assert.deepEqual(
    plan.map((step) => step.commands.map((command) => [command.args.slice(0, 2).join(' '), Boolean(command.coverage)])),
    [[['scripts/ci.mjs verify', true]], [['scripts/ci.mjs verify', false]]],
    'the unit lane collects coverage, the browser lane does not',
  );
  const caller = path.join(directory, 'caller-cache');
  const inherited = process.env.NODE_COMPILE_CACHE;
  process.env.NODE_COMPILE_CACHE = caller;
  t.after(() => {
    if (inherited === undefined) delete process.env.NODE_COMPILE_CACHE;
    else process.env.NODE_COMPILE_CACHE = inherited;
  });
  const seen = async (options) => {
    fs.rmSync(seenFile, { force: true });
    await runSteps(plan, 1, { cwd: checkout, temporary, environment: {}, platform: 'linux', ...options });
    const lines = fs.readFileSync(seenFile, 'utf8').trim().split('\n');
    return Object.fromEntries(lines.map((line) => JSON.parse(line)).map((entry) => [entry.kind, entry]));
  };
  const shared = await seen();
  assert.equal(shared['--unit'].value, caller, 'a lane that collects coverage is left as the caller started it');
  const { value, existed } = shared['--browser'];
  assert.equal(path.dirname(value), temporary, 'in the temporary folder, not in the checkout');
  assert.match(path.basename(value), /^paqvilo-compile-cache-[0-9a-f]{12}-[A-Za-z0-9]{6}$/, 'named for its checkout');
  assert.equal(existed, true, 'the folder exists while the lane runs');
  assert.deepEqual(fs.readdirSync(temporary), [], 'and is gone when the run ends, with what the lane wrote into it');
  const written = fs.readdirSync(checkout, { recursive: true }).filter((name) => name.includes('compile-cache'));
  assert.deepEqual(written, [], 'the checkout holds no compile cache');
  // No folder on Windows, in a hosted job (its workflow sets one), or when the caller chose one or disabled the cache.
  for (const options of [
    { platform: 'win32' },
    { environment: { GITHUB_ACTIONS: 'true' } },
    { environment: { NODE_COMPILE_CACHE: caller } },
    { environment: { NODE_DISABLE_COMPILE_CACHE: '1' } },
  ]) {
    assert.equal((await seen(options))['--browser'].value, caller, JSON.stringify(options));
    assert.deepEqual(fs.readdirSync(temporary), [], JSON.stringify(options));
  }
  // A lane process that outlives its run writes the folder again: the next run that holds the lease removes it.
  const left = path.join(temporary, path.basename(value).slice(0, -6) + 'AbCdEf');
  const other = path.join(temporary, 'paqvilo-compile-cache-000000000000-AbCdEf');
  for (const folder of [left, other]) fs.mkdirSync(folder);
  await seen();
  assert.equal(fs.existsSync(left), true, 'a run without the lease leaves the leftover');
  const environment = {};
  const release = await acquireCiWorkspaceLease(checkout, environment);
  try {
    await seen({ environment });
  } finally {
    await release();
  }
  assert.deepEqual(fs.readdirSync(temporary), [path.basename(other)], 'another checkout keeps its folder');
});

test('hosted Linux and macOS test jobs share one Node compile cache per job in the runner temporary folder; Windows and coverage jobs have none', () => {
  const workflow = (name) =>
    YAML.parse(fs.readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
  const ci = workflow('ci');
  const sharing = 'echo "NODE_COMPILE_CACHE=$RUNNER_TEMP/paqvilo-compile-cache" >> "$GITHUB_ENV"';
  const sharedBefore = (job, tests) => {
    const { steps: list } = ci.jobs[job];
    const at = list.findIndex((step) => step.run === sharing);
    const testing = list.findIndex((step) => step.run?.startsWith(tests));
    assert.ok(at >= 0 && testing > at, `${job} shares the cache before its tests`);
    assert.equal(list.filter((step) => step.run?.includes('NODE_COMPILE_CACHE')).length, 1, job);
    return list[at];
  };
  assert.equal(sharedBefore('test', 'npm run ci:verify -- ').if, undefined);
  assert.equal(ci.jobs.test['runs-on'], 'ubuntu-26.04');
  assert.equal(sharedBefore('browser', 'npm run ci:verify -- ').if, "runner.os != 'Windows'");
  assert.equal(sharedBefore('lense-rendering', 'npm run "test:lense:').if, undefined);
  assert.equal(ci.jobs['lense-rendering']['runs-on'], 'macos-26');
  const others = Object.entries(ci.jobs).filter(([name]) => !['test', 'browser', 'lense-rendering'].includes(name));
  for (const [name, job] of [...others, ...Object.entries(workflow('sonarqube').jobs)])
    assert.equal(JSON.stringify(job).includes('NODE_COMPILE_CACHE'), false, `${name} runs without a compile cache`);
});

test('explicit local source validation runs CodeQL first and hosted Security still scans documentation PRs', () => {
  const scope = classifyCheckout(['mirage/lib/dataverse-soap.mjs']);
  assert.equal(labels(steps(scope, []))[0], 'codeql');
  assert.deepEqual(steps(scope, [])[0].commands, [['scripts/codeql.mjs']]);
  assert.equal(labels(steps(scope, [], { env: { GITHUB_ACTIONS: 'true' } })).includes('codeql'), false);
  const docs = classifyCheckout(['docs/faq.md']);
  assert.equal(docs.codeql, true);
  assert.equal(labels(steps(docs, [])).includes('codeql'), false);
});

test('local validation checks test kinds against the default branch, as the hosted change scope does', () => {
  const scope = classifyCheckout(['docs/faq.md']);
  const kinds = (options) => steps(scope, [], options).find((step) => step.label === 'test kinds');
  assert.deepEqual(kinds({}).commands, [['scripts/check-test-tags.mjs', '--base', 'origin/main']]);
  assert.deepEqual(kinds({ base: 'origin/0.9.8' }).commands, [
    ['scripts/check-test-tags.mjs', '--base', 'origin/0.9.8'],
  ]);
  assert.equal(labels(steps(scope, [], { env: { GITHUB_ACTIONS: 'true' } })).includes('test kinds'), false);
  const ci = YAML.parse(fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  assert.ok(ci.jobs.changes.steps.some((step) => step.run === 'node scripts/check-test-tags.mjs --event'));
});

test('a scoped local run checks the samples of a changed guide, unless the Lense suite does', () => {
  const guides = (files, suites = []) => steps(classifyCheckout(files), suites).find((step) => step.label === 'guides');
  for (const file of ['mirage/docs/service-fixtures.md', 'mirage/docs/dataverse-api.md', 'README.md'])
    assert.deepEqual(guides([file])?.commands, [['--test', ...GUIDE_TESTS]], file);
  assert.equal(guides(['docs/lense.md'], ['lense']), undefined);
  assert.equal(guides(['site/style.css']), undefined);
  assert.equal(labels(steps(classifyChanges([], { full: true }), ['lense'])).includes('guides'), false);
});

test('local validation approximates the SonarQube rules on changes from the default branch, hosted CI does not', () => {
  const scope = classifyCheckout(['lense/panel-ui.mjs']);
  const sonar = (options) => steps(scope, [], options).find((step) => step.label === 'sonar rules');
  assert.deepEqual(sonar({}).commands, [['scripts/sonar-rules.mjs', '--base', 'origin/main']]);
  assert.deepEqual(sonar({ base: 'origin/0.9.8' }).commands, [['scripts/sonar-rules.mjs', '--base', 'origin/0.9.8']]);
  assert.equal(labels(steps(scope, [], { env: { GITHUB_ACTIONS: 'true' } })).includes('sonar rules'), false);
  assert.equal(labels(steps(classifyCheckout(['docs/faq.md']), [])).includes('sonar rules'), false);
  // Hosted runs reach the SonarQube server itself, so no workflow runs the approximation.
  for (const name of ['ci', 'security', 'sonarqube']) {
    const workflow = fs.readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
    assert.doesNotMatch(workflow, /sonar-rules/, `${name}.yml`);
  }
  const sonarqube = YAML.parse(fs.readFileSync(new URL('../.github/workflows/sonarqube.yml', import.meta.url), 'utf8'));
  assert.ok(
    Object.values(sonarqube.jobs).some((job) =>
      job.steps?.some((step) => step.uses?.startsWith('SonarSource/sonarqube-scan-action@')),
    ),
    'the hosted gate is the server analysis',
  );
});

test('the package smoke starts from an empty npm cache, as a hosted runner would', () => {
  const smoke = steps(classifyCheckout(['bin/paqvilo.mjs']), []).find((step) => step.label === 'package smoke');
  assert.match(smoke.env.npm_config_cache, /[\\/]\.paqvilo[\\/]ci[\\/]npm-cache-smoke$/);
  assert.equal(smoke.commands[0][0], '-e');
  assert.match(smoke.commands[0][1], /rmSync\(process\.env\.npm_config_cache/);
  assert.deepEqual(
    smoke.commands.slice(1).map((command) => command.at(-1)),
    ['cache:package', 'release:smoke'],
  );
});

test('Windows npm cache aliases cannot redirect smoke cleanup or subsequent installs', async (t) => {
  const cwd = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paq-ci-cache-'));
  ownedFixture(t).remove(() => fs.promises.rm(cwd, { recursive: true, force: true }));
  const caller = path.join(cwd, 'caller');
  const cache = path.join(cwd, 'smoke');
  fs.mkdirSync(caller);
  fs.mkdirSync(cache);
  const smoke = steps({ smoke: true }, []).find((step) => step.label === 'package smoke');
  const [flag, cleanup, target] = smoke.commands[0];
  const env = { NPM_CONFIG_CACHE: caller, Npm_Config_Cache: caller, npm_config_cache: cache };
  const probe = `require('node:assert/strict').deepEqual(
    Object.keys(process.env).filter(key => key.toLowerCase() === 'npm_config_cache'), ['npm_config_cache'])`;
  const commands = [
    [flag, probe],
    [flag, cleanup, cache],
  ];
  await runSteps([{ label: smoke.label, env, commands }], 1, { cwd });
  assert.equal(target, smoke.env.npm_config_cache);
  assert.equal(fs.existsSync(cache), false);
  const refused = spawnSync(process.execPath, [flag, cleanup, cache], {
    cwd,
    env: { npm_config_cache: caller },
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Unexpected smoke cache/);
  assert.ok(fs.existsSync(caller));
});

test('changed test files rerun after their own lane with the package flags, and only when changed', () => {
  const changed = ['test/local-validation-parity.test.mjs', 'mirage/test/temp-directory.test.mjs', 'docs/faq.md'];
  assert.deepEqual(changedTests(changed, 0, 'lense'), []);
  const lense = changedTests(changed, 2, 'lense');
  assert.equal(lense.length, 2);
  assert.equal(lense[0].cwd, path.resolve(import.meta.dirname, '..'));
  assert.ok(lense[0].args.includes('--test-timeout=180000'));
  assert.equal(lense[0].args.at(-1).replaceAll('\\', '/'), 'test/local-validation-parity.test.mjs');
  const mirage = changedTests(changed, 1, 'mirage');
  assert.equal(mirage[0].cwd, path.join(lense[0].cwd, 'mirage'));
  assert.equal(mirage[0].args.at(-1).replaceAll('\\', '/'), 'test/temp-directory.test.mjs');
  assert.deepEqual(changedTests(changed, 2, 'mirage', true), [], 'no changed Mirage browser test');
  const lane = steps(classifyCheckout(changed), ['mirage', 'lense'], { changed, repeat: 2 }).find(
    (step) => step.label === 'lense unit',
  );
  assert.equal(lane.commands.length, 3, 'the lane, then two repeated runs');
  assert.ok(
    steps(classifyCheckout(changed), ['mirage', 'lense'], { changed, repeat: 2 })
      .filter((step) => step.label.endsWith('msedge'))
      .every((step) => step.commands.length === 1),
  );
});

test('repeated tests come from commits no remote branch contains, not from the whole base diff', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paq-ci-unpushed-'));
  ownedFixture(t).remove(() => fs.promises.rm(directory, { recursive: true, force: true }));
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith('GIT_')) delete env[name];
  const git = (...args) => {
    const result = spawnSync(
      'git',
      ['-c', 'core.hooksPath=.no-hooks', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
      { cwd: directory, env, encoding: 'utf8', windowsHide: true },
    );
    assert.equal(result.status, 0, result.stderr);
  };
  const commit = (file, message) => {
    fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
    fs.writeFileSync(path.join(directory, file), message);
    git('add', '.');
    git('commit', '-qm', message);
  };
  git('init', '-q');
  commit('test/base.test.mjs', 'base');
  commit('test/release.test.mjs', 'release work already on the remote');
  git('update-ref', 'refs/remotes/origin/release', 'HEAD');
  assert.deepEqual(unpushedFiles(directory), []);
  commit('test/pushed-next.test.mjs', 'this push');
  commit('mirage/test/also.test.mjs', 'this push too');
  assert.deepEqual(unpushedFiles(directory).sort(), ['mirage/test/also.test.mjs', 'test/pushed-next.test.mjs']);
});

test('a Windows PowerShell child runs without the caller PSModulePath, whatever its casing', () => {
  assert.deepEqual(windowsPowerShellEnvironment({ PATH: 'p', PSModulePath: 'x', psmodulepath: 'y' }), { PATH: 'p' });
});

// @test-kind tooling: a full run has every script the commit hook selects as a step, so its receipt can answer the hook
test('a full local run runs every script of the commit hook, each under the scope the hook selects it by', () => {
  const quality = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    .scripts.quality.split('&&')
    .map((part) => part.trim().replace(/^npm run /, ''));
  assert.ok(quality.length > 1 && quality.every((script) => /^[\w:]+$/.test(script)));
  const full = classifyChanges([], { full: true });
  const plan = steps(full, []);
  // The hook selects `quality`, `release:check` and `site:build` by these scope flags (preCommitScripts).
  for (const [flag, scripts] of [
    ['quality', quality],
    ['package', ['release:check']],
    ['site', ['site:build']],
  ]) {
    assert.equal(full[flag], true, flag);
    const without = labels(steps({ ...full, [flag]: false }, []));
    for (const script of scripts) {
      const step = plan.find(({ label }) => label === script);
      assert.deepEqual(
        step?.commands.map((command) => command.at(-1)),
        [script],
      );
      assert.equal(without.includes(script), false, `${script} follows ${flag}`);
    }
  }
});

test('the changed-test repeat count is configured like the job count', () => {
  assert.equal(validationRepeat({}, null), 2);
  assert.equal(validationRepeat({}, '0'), 0);
  assert.equal(validationRepeat({ PAQ_CI_REPEAT: '3' }, '0'), 3);
  for (const value of ['-1', 'two', '1.5']) assert.throws(() => validationRepeat({ PAQ_CI_REPEAT: value }), /integer/);
});

test(
  'Windows validation exposes TEMP through a short alias whose real path differs, as hosted runners do',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const base = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-short-temp-'));
    ownedFixture(t).remove(() => fs.promises.rm(base, { recursive: true, force: true }));
    assert.equal(runnerTemporaryDirectory({ platform: 'win32', env: { GITHUB_ACTIONS: 'true' }, base }), null);
    assert.equal(runnerTemporaryDirectory({ platform: 'linux', env: {}, base }), null);
    const temporary = runnerTemporaryDirectory({ platform: 'win32', env: {}, base });
    const physical = fs.realpathSync.native(temporary);
    assert.equal(physical, path.join(base, 'paqvilo-validation-temporary'));
    // Volumes without 8.3 names keep the long path; with them the alias differs, reproducing RUNNER~1.
    if (temporary !== physical) assert.match(path.basename(temporary), /~\d$/);
  },
);

test('a local step runs under the workflow-level environment of the hosted jobs', () => {
  const workflowEnvironment = (name) =>
    YAML.parse(fs.readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8')).env ?? {};
  // The lanes of ci.yml are the ones a local run mirrors: every key of its workflow-level env, with its value.
  const hosted = workflowEnvironment('ci.yml');
  assert.ok(Object.keys(hosted).length, 'ci.yml has a workflow-level env');
  assert.deepEqual({ ...WORKFLOW_ENVIRONMENT }, hosted);
  // The SonarQube lanes run the same unit tests: a workflow-level value there may not differ from the local one.
  for (const [key, value] of Object.entries(workflowEnvironment('sonarqube.yml')))
    assert.equal(WORKFLOW_ENVIRONMENT[key], value, `sonarqube.yml sets ${key}`);

  const caller = {
    Path: process.env.PATH ?? process.env.Path,
    SystemRoot: process.env.SystemRoot,
    force_color: '0',
    Npm_Config_Fund: 'true',
    NO_COLOR: '1',
    NODE_DISABLE_COLORS: '1',
    KEPT: 'caller',
  };
  const local = stepEnvironment({ PAQ_TEST_PROCESS_SLOTS: '1' }, { PAQ_CI_BROWSER: 'chromium' }, caller);
  for (const [key, value] of Object.entries(hosted)) assert.equal(local[key], value, key);
  // Windows passes only the first spelling of a key, and Node warns when colours are forced and refused at once.
  assert.deepEqual(
    Object.keys(local)
      .filter((key) => /^(?:force_color|npm_config_fund|no_color|node_disable_colors)$/i.test(key))
      .sort(),
    Object.keys(hosted).sort(),
  );
  assert.deepEqual(
    { KEPT: local.KEPT, slots: local.PAQ_TEST_PROCESS_SLOTS, browser: local.PAQ_CI_BROWSER },
    { KEPT: 'caller', slots: '1', browser: 'chromium' },
  );
  // A step or a command may still decide for itself.
  assert.equal(stepEnvironment({ FORCE_COLOR: '0' }, {}, caller).FORCE_COLOR, '0');
  assert.equal(stepEnvironment({}, { NPM_CONFIG_FUND: 'true' }, caller).NPM_CONFIG_FUND, 'true');
  assert.equal(stepEnvironment({}, { NO_COLOR: '1' }, caller).NO_COLOR, '1');
  // A hosted job has the environment its workflow gives it, and nothing is added or removed.
  const job = { GITHUB_ACTIONS: 'true', NO_COLOR: '1', force_color: '0' };
  assert.deepEqual(stepEnvironment({ STEP: 's' }, { COMMAND: 'c' }, job), { ...job, STEP: 's', COMMAND: 'c' });

  // What the environment changes: a number printed to a pipe is coloured, and nothing is written beside it.
  const printed = spawnSync(process.execPath, ['-e', 'console.log(5)'], {
    env: local,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.deepEqual([printed.stdout, printed.stderr], ['\u001b[33m5\u001b[39m\n', '']);

  // The tail of a failed step's log keeps its colours only where this process's output shows them.
  const log = `${'line\n'.repeat(250)}\u001b[31m✖ failed\u001b[39m\n`;
  assert.equal(stepLogTail(log, true).split('\n').length, 200);
  assert.ok(stepLogTail(log, true).endsWith('\u001b[31m✖ failed\u001b[39m\n'));
  assert.ok(stepLogTail(log, false).endsWith('line\n✖ failed\n'));
});

// The toolkit refuses a PAQVILO_ variable that is neither a setting nor a tool variable, in every CLI a test starts.
test('no workflow gives a job a PAQVILO_ variable that the toolkit refuses, on a push run either', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paq-workflow-env-'));
  ownedFixture(t).remove(() => fs.promises.rm(directory, { recursive: true, force: true }));
  const refuses = (name) =>
    name.startsWith('PAQVILO_') &&
    !Object.hasOwn(ENV_SETTINGS, name) &&
    Object.hasOwn(readEnvSettings(directory, { [name]: 'x' }).values, name);
  assert.equal(refuses('PAQVILO_TEST_GROUPS'), true, 'the check sees a name outside the known ones');
  assert.equal(refuses('PAQVILO_BROWSER'), false);

  const workflows = new URL('../.github/workflows/', import.meta.url);
  const refused = [];
  const look = (where, env) => {
    for (const name of Object.keys(env ?? {})) if (refuses(name)) refused.push(`${where}: ${name}`);
  };
  let unitJob;
  for (const file of fs.readdirSync(workflows).filter((name) => /\.ya?ml$/.test(name))) {
    const workflow = YAML.parse(fs.readFileSync(new URL(file, workflows), 'utf8'));
    look(file, workflow.env);
    for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
      look(`${file} ${id}`, job.env);
      for (const [index, step] of (job.steps ?? []).entries()) look(`${file} ${id} step ${index + 1}`, step.env);
    }
    if (file === 'ci.yml') unitJob = { ...workflow.env, ...workflow.jobs.test.env };
  }
  assert.deepEqual(refused, []);
  // A script of a step can set a variable too (a line for GITHUB_ENV, an assignment): every such name, wherever a file
  // under .github writes it, is one the toolkit takes.
  const named = new Set();
  const folder = fileURLToPath(new URL('../.github/', import.meta.url));
  for (const entry of fs.readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const text = fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8');
    for (const [name] of text.matchAll(/\bPAQVILO_[A-Z0-9_]+/g)) named.add(name);
  }
  assert.ok(named.has('PAQVILO_BROWSER'), 'the names of the workflow folder are read');
  assert.deepEqual([...named].filter(refuses), []);

  // The unit job as a push run has it: a value is a literal, or chosen by the event in this one form.
  const onPush = (value) => {
    const chosen = /^\$\{\{ github\.event_name == 'push' && '([^']+)' \|\| '[^']*' \}\}$/.exec(String(value));
    if (chosen) return chosen[1];
    assert.doesNotMatch(String(value), /\$\{\{/, 'an expression of the unit job that this test does not evaluate');
    return String(value);
  };
  const env = { ...process.env };
  for (const [name, value] of Object.entries(unitJob)) env[name] = onPush(value);
  assert.equal(groupsOff(env), true, 'the unit job of a push run turns the groups off');

  // What every test that starts the CLI depends on: a command reads its catalogue under that environment.
  const config = path.join(directory, 'catalogue.json');
  const source = path.join(directory, 'portal');
  fs.mkdirSync(path.join(source, 'web-pages'), { recursive: true });
  fs.writeFileSync(
    config,
    JSON.stringify({ sites: { invented: { source, environments: { dev: 'https://invented.example.test' } } } }),
  );
  const cli = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
  const listed = spawnSync(process.execPath, [cli, 'lense', 'list', '--config', config, '--json'], {
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(listed.status, 0, listed.stdout + listed.stderr);
  assert.match(listed.stdout, /"invented"/);
});

test('a step command may carry its own environment and working directory', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paq-ci-command-'));
  ownedFixture(t).remove(() => fs.promises.rm(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.join(directory, 'nested'));
  fs.writeFileSync(
    path.join(directory, 'nested', 'record.mjs'),
    `import fs from 'node:fs'; fs.writeFileSync('record.txt', process.env.STEP + ':' + process.env.COMMAND);`,
  );
  await runSteps(
    [
      {
        label: 'record',
        env: { STEP: 'step', COMMAND: 'step' },
        commands: [{ args: ['record.mjs'], env: { COMMAND: 'command' }, cwd: path.join(directory, 'nested') }],
      },
    ],
    1,
    { cwd: directory },
  );
  assert.equal(fs.readFileSync(path.join(directory, 'nested', 'record.txt'), 'utf8'), 'step:command');
});

test('the local CodeQL bundle and suites follow the pinned Security workflow action', () => {
  const security = YAML.parse(fs.readFileSync(new URL('../.github/workflows/security.yml', import.meta.url), 'utf8'));
  const actionSteps = (job) =>
    security.jobs[job].steps.filter((step) => step.uses?.startsWith('github/codeql-action/'));
  const steps = [...actionSteps('codeql'), ...actionSteps('codeql-javascript')];
  assert.equal(steps.length, 5, 'init and analyze of both jobs, and the upload of the merged JavaScript results');
  // A Dependabot bump of the action changes its bundle; update CODEQL_BUNDLE from its src/defaults.json.
  for (const step of steps) assert.equal(step.uses.split('@')[1], CODEQL_BUNDLE.action, step.uses);
  const inits = steps.filter((step) => step.uses.includes('/init@')).map((step) => step.with);
  for (const init of inits) assert.equal(init.queries, 'security-extended');
  // Only the JavaScript analysis has a configuration file. The local scan passes the CLI the file itself and runs
  // the suite in one analysis; the workflow's two query jobs each pass that file with the query filter of the job
  // added, and together run the same queries, each once (test/codeql-query-split.test.mjs).
  assert.deepEqual(
    inits.map((init) => init['config-file']),
    [undefined, './.github/codeql/javascript-${{ matrix.queries }}.yml'],
  );
  assert.deepEqual(Object.keys(CODEQL_QUERY_SPLIT), codeqlLanguages().filter(codeqlConfig));
  const configuration = (file) => YAML.parse(fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'));
  const local = configuration(codeqlConfig('javascript-typescript'));
  assert.deepEqual(Object.keys(local), ['paths-ignore']);
  for (const [queries, file] of Object.entries(CODEQL_QUERY_SPLIT['javascript-typescript'])) {
    assert.equal(file, `.github/codeql/javascript-${queries}.yml`);
    const { 'query-filters': filters, ...hosted } = configuration(file);
    assert.ok(Array.isArray(filters), file);
    assert.deepEqual(hosted, local, `${file} is the local configuration with a query filter`);
  }
  assert.deepEqual(codeqlLanguages(), ['actions', 'csharp', 'javascript-typescript']);
  assert.deepEqual(codeqlLanguages().filter(codeqlConfig), ['javascript-typescript']);
  assert.equal(
    securitySuite('javascript-typescript'),
    'codeql/javascript-queries:codeql-suites/javascript-security-extended.qls',
  );
  for (const [, digest] of Object.values(CODEQL_BUNDLE.assets)) assert.match(digest, /^[a-f0-9]{64}$/);
});

test('only results whose fingerprint GitHub dismissed on the analysed commit are accepted', () => {
  const result = (rule, uri, startLine, lineHash, startColumn = 5) => ({
    ruleId: rule,
    message: { text: 'Invented finding' },
    locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine, startColumn } } }],
    partialFingerprints: { primaryLocationLineHash: lineHash },
  });
  const sarif = (...results) => ({ runs: [{ results }] });
  const alert = (state, rule, path, start_line, commit_sha = 'analysed') => ({
    state,
    rule: { id: rule },
    most_recent_instance: { commit_sha, location: { path, start_line, start_column: 5 } },
  });
  const analysis = sarif(
    result('js/invented-a', 'lib/a.mjs', 10, 'aaaa:1'),
    result('js/invented-b', 'lib/b.mjs', 20, 'bbbb:1'),
    result('js/invented-c', 'lib/c.mjs', 30, 'cccc:1'),
  );
  const keys = dismissedKeys(
    analysis,
    [
      alert('dismissed', 'js/invented-a', 'lib/a.mjs', 10),
      alert('open', 'js/invented-b', 'lib/b.mjs', 20),
      alert('dismissed', 'js/invented-c', 'lib/c.mjs', 30, 'older-commit'),
    ],
    'analysed',
  );
  assert.equal(keys.size, 1, 'open alerts and instances of another commit are not dismissals');
  // A dismissed result keeps its fingerprint when its line moves; a new result, rule or file does not match.
  const open = undismissedResults(
    sarif(
      result('js/invented-a', 'lib/a.mjs', 42, 'aaaa:1'),
      result('js/invented-a', 'lib/a.mjs', 43, 'aaaa:2'),
      result('js/invented-other', 'lib/a.mjs', 10, 'aaaa:1'),
      result('js/invented-a', 'lib/moved.mjs', 10, 'aaaa:1'),
      { ...result('js/invented-a', 'lib/a.mjs', 10, 'aaaa:1'), partialFingerprints: {} },
    ),
    keys,
  );
  assert.deepEqual(
    open.map(({ rule, file, line }) => [rule, file, line]),
    [
      ['js/invented-a', 'lib/a.mjs', 43],
      ['js/invented-other', 'lib/a.mjs', 10],
      ['js/invented-a', 'lib/moved.mjs', 10],
      ['js/invented-a', 'lib/a.mjs', 10],
    ],
  );
});
