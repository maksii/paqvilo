// @test-kind tooling: scripts/ci.mjs validation receipts, sharding, concurrency and revocation
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { tempDirSync } from './fixture.mjs';
import { boundedCommand, COMMAND_HANG_GUARD_MS } from './helpers/bounded-command.mjs';
import { operationBudget, countOperations } from './helpers/operation-budget.mjs';

function ciFixture(t) {
  const directory = tempDirSync('paq-ci-receipt-command-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const write = (relative, content) => {
    const file = path.join(directory, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  for (const file of [
    'scripts/ci.mjs',
    'scripts/ci-workspace-lease.mjs',
    'scripts/npm-cli.mjs',
    'scripts/locked-install.mjs',
    'scripts/smoke-process.mjs',
    'scripts/work-folders.mjs',
    'scripts/release-version.mjs',
    'scripts/script-help.mjs',
    '.github/scripts/change-scope.mjs',
    // The lane stop and signal helpers that scripts/ci.mjs imports.
    'lense/child-groups.mjs',
    'lense/process-tree.mjs',
    'lense/code-app-dev-stop.mjs',
    'lense/signal-forwarding.mjs',
    'lense/cli-contract.mjs',
    'lense/cli-options.mjs',
    'lense/entry-point.mjs',
  ])
    write(file, fs.readFileSync(new URL(`../${file}`, import.meta.url)));
  // Identity reads start PowerShell on Windows. Every lease and lane identity here is a fixture value, because the
  // subject of this file is the receipt and lane sequencing, not the identity of a process.
  write(
    'lense/process-identity.mjs',
    `export function isAlive(pid) { if (!Number.isInteger(pid) || pid <= 0) return false;
     try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } }
   export const processIdentity = (pid) => (isAlive(pid) ? 'fixture:' + pid : null);
   export const processIdentityAsync = async (pid) => processIdentity(pid);
   export const listProcesses = async () => null;
   export async function endRecordedWindowsProcess() { return 'refused'; }
   export const lockHost = () => 'fixture';
   export const isForeignHost = () => false;
   export const START_TOKEN_OPTION = '--start-token';`,
  );
  write(
    'scripts/ensure-dependencies.mjs',
    'export const dependencyReadiness = () => ({ ready: true }); export const browserExecutable = async () => ({ path: null });',
  );
  write(
    'scripts/verified-download.mjs',
    'export function ensureVerifiedArchive() { throw new Error("Unexpected download"); } export function extractZipOnWindows() { throw new Error("Unexpected extraction"); }',
  );
  const env = { ...process.env, GITHUB_ACTIONS: 'false' };
  for (const name of Object.keys(env)) if (name.startsWith('GIT_')) delete env[name];
  delete env.PAQ_TEST_XRM_SDK;
  // Inherited, this makes a nested `node --test` skip every file and still exit 0.
  delete env.NODE_TEST_CONTEXT;
  return { directory, write, env };
}

function commitReceiptFixture({ directory, env }, message) {
  const git = (...args) => {
    const gitConfig = [
      '-c',
      'core.hooksPath=.no-hooks',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      '-c',
      'commit.gpgsign=false',
    ];
    const result = spawnSync('git', ['--no-optional-locks', ...gitConfig, ...args], {
      cwd: directory,
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: COMMAND_HANG_GUARD_MS,
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', message);
  return git;
}

function receiptFixtureIdentity({ directory, env }, git) {
  const dotnet = spawnSync('dotnet', ['--version'], {
    cwd: directory,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: COMMAND_HANG_GUARD_MS,
  });
  return {
    tree: git('rev-parse', 'HEAD^{tree}'),
    node: process.version,
    npm: '1.0.0',
    platform: process.platform,
    arch: process.arch,
    nodeOptions: env.NODE_OPTIONS ?? '',
    playwright: '1.0.0',
    browserChannel: 'chromium',
    browserExecutable: null,
    browserHeadlessShell: null,
    localBrowsers: (process.platform === 'win32' ? ['chromium', 'msedge'] : ['chromium'])
      .map((channel) => `${channel}:null:null`)
      .join('|'),
    tedious: null,
    clrSdk: null,
    dotnet: dotnet.status === 0 ? dotnet.stdout.trim() : null,
  };
}

test('a scoped CodeQL pass covers the same push, never the reverse or another range or repeat plan', async () => {
  const { matchingVerification } = await import('../scripts/ci.mjs');
  const identity = { tree: 'source' };
  const push = { lense: true, comparisonBase: 'base', localCodeql: false, repeat: 2, changedDigest: 'tests' };
  const explicit = { ...push, localCodeql: true };
  const receipt = { identity, scope: explicit };
  assert.equal(matchingVerification(receipt, identity, push), true);
  const pushed = { ...push, changedDigest: null };
  assert.equal(matchingVerification(receipt, identity, pushed), true);
  assert.equal(matchingVerification({ identity, scope: pushed }, identity, push), false);
  assert.equal(matchingVerification({ identity, scope: push }, identity, explicit), false);
  for (const change of [{ comparisonBase: 'other' }, { repeat: 3 }, { changedDigest: 'more' }, { sdk: true }])
    assert.equal(matchingVerification(receipt, identity, { ...push, ...change }), false);
  assert.equal(matchingVerification(receipt, { tree: 'other' }, push), false);
});

test('a scoped Lense pass covers the policy push only when its unit glob includes every policy test', async () => {
  const { matchingVerification } = await import('../scripts/ci.mjs');
  const { classifyChanges, validationPolicyTests } = await import('../.github/scripts/change-scope.mjs');
  const identity = { tree: 'policy' };
  const scope = { ...classifyChanges(['scripts/ci.mjs']), comparisonBase: 'base', changedDigest: 'test' };
  const push = {
    ...scope,
    policyTests: true,
    localCodeql: false,
    lense: false,
    mirage: false,
    examples: false,
    sdk: false,
    smoke: false,
    changedDigest: null,
  };
  const receipt = { identity, scope };
  assert.equal(matchingVerification(receipt, identity, push), true);
  assert.equal(matchingVerification(receipt, identity, { ...push, comparisonBase: 'other' }), false);
  assert.equal(matchingVerification({ identity, scope: { ...scope, lense: false } }, identity, push), false);
  assert.equal(matchingVerification({ identity, scope: push }, identity, scope), false);
  assert.ok(validationPolicyTests.length > 0);
  assert.equal(matchingVerification(receipt, identity, push, ['test/ci-receipts.test.mjs']), false);
  const full = { identity, full: true, scope: classifyChanges([], { full: true }) };
  assert.equal(matchingVerification(full, identity, push), true);
  assert.equal(matchingVerification(full, identity, push, []), false);
});

function localReceiptFixture(t) {
  const fixture = ciFixture(t);
  const { directory, write, env } = fixture;
  write('.gitignore', '.paqvilo/\nnode_modules/\n');
  write(
    'package.json',
    JSON.stringify({
      scripts: { test: 'node --test test/*.test.mjs', 'test:browser': 'node --test test-browser/*.test.mjs' },
    }),
  );
  write('node_modules/playwright-core/package.json', '{"name":"playwright-core","version":"1.0.0"}');
  write('node_modules/playwright-core/index.js', 'exports.chromium = { executablePath: () => "missing-browser" };');
  write('scripts/check-test-tags.mjs', 'console.log("checked test kinds");');
  write('scripts/sonar-rules.mjs', 'console.log("checked sonar"); if (process.env.FAIL_SONAR) process.exitCode = 1;');
  write(
    '.github/scripts/change-scope.mjs',
    `
    export const classifyChanges = () => ({ lense: true, localCodeql: true, sonar: true });
    export const suitesForScope = () => ['lense'];
    export const classificationBase = (_root, base) => base;
    export const validationPolicyTests = []; export const ciLanes = () => [];`,
  );
  env.npm_execpath = write(
    'fake-npm.mjs',
    `import fs from 'node:fs';
    if (process.argv[2] === '--version') {
      fs.appendFileSync('.paqvilo/probes', 'v');
      console.log('1.0.0');
    } else console.log('ran suite');`,
  );
  env.PAQ_CI_BROWSER = 'chromium';
  env.PAQ_CI_JOBS = '1';
  env.PAQ_CI_REPEAT = '2';
  env.TEMP = env.TMP = path.join(directory, '.paqvilo', 'temporary');
  fs.mkdirSync(env.TEMP, { recursive: true });
  const git = commitReceiptFixture(fixture, 'test: receipt base');
  write(
    'test/probe.test.mjs',
    `
    import fs from 'node:fs';
    if (!process.env.NODE_V8_COVERAGE) throw new Error('missing coverage');
    fs.appendFileSync('.paqvilo/repeats', 'unit\\n');
    if (process.env.FAIL_REPEAT) throw new Error('invented repeat failure');`,
  );
  write(
    'test-browser/probe.test.mjs',
    `
    import fs from 'node:fs';
    if (process.env.PAQVILO_BROWSER !== 'chromium') throw new Error('wrong browser');
    fs.appendFileSync('.paqvilo/repeats', 'browser\\n');`,
  );
  git('add', '.');
  git('commit', '-qm', 'test: change two tests');
  const verify = (extra) =>
    boundedCommand(t, process.execPath, ['scripts/ci.mjs', 'verify', '--base', 'HEAD~1', '--prepared'], {
      cwd: directory,
      env: { ...env, ...extra },
    });
  const receipt = path.join(directory, '.paqvilo/ci/runs/verification.json');
  return { ...fixture, git, verify, receipt };
}

test('hosted-mode verification cannot supply a receipt to a later local run', async (t) => {
  const { verify, receipt, directory } = localReceiptFixture(t);
  const result = await verify({ GITHUB_ACTIONS: 'true', PAQ_CI_REPEAT: '0' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /ran suite/);
  assert.doesNotMatch(result.stdout, /checked test kinds|checked sonar/);
  assert.equal(
    fs.readFileSync(path.join(directory, '.paqvilo/probes'), 'utf8'),
    'vv',
    'only the parent checks for toolchain drift',
  );
  assert.equal(fs.existsSync(receipt), false);
});

test('full receipt reuse executes only missing repeats and revokes a pass on repeat failure', async (t) => {
  const fixture = localReceiptFixture(t);
  const { verify, receipt, git, directory } = fixture;
  const seed = () =>
    fs.writeFileSync(receipt, JSON.stringify({ full: true, identity: receiptFixtureIdentity(fixture, git) }));
  fs.mkdirSync(path.dirname(receipt), { recursive: true });
  seed();
  const result = await verify({});
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /reused full/);
  assert.match(result.stdout, /checked sonar/);
  assert.doesNotMatch(result.stdout, /ran suite/);
  const repeats = path.join(directory, '.paqvilo/repeats');
  assert.deepEqual(fs.readFileSync(repeats, 'utf8').trim().split('\n'), ['unit', 'unit', 'browser', 'browser']);
  const again = await verify({});
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.doesNotMatch(again.stdout, /checked test kinds|checked sonar/);
  const pass = JSON.parse(fs.readFileSync(receipt, 'utf8'));
  assert.equal(pass.scope.comparisonBase, 'HEAD~1');
  pass.scope.comparisonBase = 'another range';
  fs.writeFileSync(receipt, JSON.stringify(pass));
  const changedRange = await verify({});
  assert.equal(changedRange.status, 0, changedRange.stdout + changedRange.stderr);
  assert.match(changedRange.stdout, /checked test kinds/);
  assert.match(changedRange.stdout, /checked sonar/);
  assert.equal(fs.readFileSync(repeats, 'utf8').trim().split('\n').length, 4);
  seed();
  const failed = await verify({ FAIL_REPEAT: '1' });
  assert.equal(failed.status, 1);
  assert.match(failed.stdout + failed.stderr, /invented repeat failure/);
  assert.equal(fs.existsSync(receipt), false);
});

test('staged validation rechecks committed tags and reuses Sonar only for the identical base', async (t) => {
  const fixture = localReceiptFixture(t);
  const { receipt, git, verify } = fixture;
  const identity = receiptFixtureIdentity(fixture, git);
  fs.mkdirSync(path.dirname(receipt), { recursive: true });
  for (const [stagedSonarBase, sonar] of [
    ['HEAD~1', true],
    ['different', true],
    ['HEAD~1', false],
  ]) {
    fs.writeFileSync(receipt, JSON.stringify({ full: true, identity, scope: { stagedSonarBase, sonar } }));
    const result = await verify({ PAQ_CI_REPEAT: '0' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /checked test kinds/);
    assert.equal(result.stdout.includes('checked sonar'), !sonar || stagedSonarBase !== 'HEAD~1');
    const { scope } = JSON.parse(fs.readFileSync(receipt, 'utf8'));
    assert.equal(scope.comparisonBase, 'HEAD~1');
    assert.equal(scope.stagedSonarBase, undefined);
  }
});

test('parallel range failure revokes a full receipt even when changed tests pass both rounds', async (t) => {
  const fixture = localReceiptFixture(t);
  const { directory, receipt, git, verify } = fixture;
  fs.mkdirSync(path.dirname(receipt), { recursive: true });
  fs.writeFileSync(receipt, JSON.stringify({ full: true, identity: receiptFixtureIdentity(fixture, git) }));
  const result = await verify({ PAQ_CI_JOBS: '4', FAIL_SONAR: '1' });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /sonar rules failed/);
  const repeats = fs.readFileSync(path.join(directory, '.paqvilo/repeats'), 'utf8');
  assert.deepEqual(repeats.trim().split('\n').sort(), ['browser', 'browser', 'unit', 'unit']);
  assert.equal(fs.existsSync(receipt), false);
});

test('a redirected receipt directory is rejected before even invalid verification can delete its receipt', async (t) => {
  const { directory, env } = ciFixture(t),
    outside = tempDirSync('paq-external-receipt-');
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const receipt = path.join(outside, 'verification.json');
  fs.writeFileSync(receipt, 'other checkout');
  fs.mkdirSync(path.join(directory, '.paqvilo/ci'), { recursive: true });
  fs.symlinkSync(outside, path.join(directory, '.paqvilo/ci/runs'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = await boundedCommand(
    t,
    process.execPath,
    [path.join(directory, 'scripts/ci.mjs'), 'verify', '--unknown-option'],
    {
      cwd: directory,
      env,
    },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /CI state must stay inside/);
  assert.equal(fs.readFileSync(receipt, 'utf8'), 'other checkout');
});

test('a failed prepared suite revokes an earlier full receipt through the CI command', async (t) => {
  const { directory, write, env } = ciFixture(t);
  const npmCli = write(
    'fake-npm.mjs',
    `import assert from 'node:assert/strict';
    assert.deepEqual(process.argv.slice(2), ['run', 'test']);
    console.error('Invented suite failure');
    process.exit(37);
  `,
  );
  const receipt = write(
    '.paqvilo/ci/runs/verification.json',
    JSON.stringify({ identity: { tree: 'previously-passing-tree' }, scope: { lense: true }, full: true }),
  );
  env.npm_execpath = npmCli;
  const result = await boundedCommand(
    t,
    process.execPath,
    [path.join(directory, 'scripts/ci.mjs'), 'verify', '--suite', 'lense', '--unit', '--prepared'],
    { cwd: directory, env },
  );
  assert.equal(result.status, 1, result.error?.message ?? result.stderr);
  assert.match(result.stderr, /Invented suite failure/);
  assert.match(result.stderr, /failed \(37\)/);
  assert.doesNotMatch(result.stdout, /reused|completed without errors/);
  assert.equal(fs.existsSync(receipt), false, 'a previous full pass cannot survive a failed suite rerun');
});

// Eleven CI commands: 2 shards, 2 overshards, 1 empty glob and 6 invalid arguments.
test(
  'unit shards run the package test script over disjoint files that together cover the suite',
  { timeout: operationBudget(11, COMMAND_HANG_GUARD_MS) },
  async (t) => {
    const { directory, write, env } = ciFixture(t);
    write('package.json', JSON.stringify({ scripts: { test: 'node --test --test-concurrency=1 test/*.test.mjs' } }));
    for (const name of ['a', 'b', 'c', 'd', 'e'])
      write(
        `test/${name}.test.mjs`,
        `import fs from 'node:fs'; fs.appendFileSync(process.env.SHARD_LOG, ${JSON.stringify(name + '\n')});`,
      );
    write(
      'test/nested/default-discovery-sentinel.test.mjs',
      `import fs from 'node:fs'; fs.appendFileSync(process.env.SHARD_LOG, 'DEFAULT-DISCOVERY-RAN\\n');`,
    );
    env.npm_execpath = write('fake-npm.mjs', 'process.exit(99);');
    const ci = countOperations(t, 11, (...args) =>
      boundedCommand(t, process.execPath, [path.join(directory, 'scripts/ci.mjs'), ...args], { cwd: directory, env }),
    );
    const ran = [];
    for (const shard of ['1/2', '2/2']) {
      env.SHARD_LOG = path.join(directory, `shard-${shard[0]}.log`);
      const result = await ci('verify', '--suite', 'lense', '--unit', '--prepared', '--shard', shard);
      assert.equal(result.status, 0, result.stderr);
      ran.push(fs.readFileSync(env.SHARD_LOG, 'utf8').trim().split('\n').sort());
    }
    // Shards own sorted file indexes 0, 2, 4 and 1, 3.
    assert.deepEqual(ran, [
      ['a', 'c', 'e'],
      ['b', 'd'],
    ]);
    for (const shard of ['6/6', '1/6']) {
      env.SHARD_LOG = path.join(directory, `overshard-${shard.replace('/', '-')}.log`);
      const result = await ci('verify', '--suite', 'lense', '--unit', '--prepared', '--shard', shard);
      const executedFixtures = fs.existsSync(env.SHARD_LOG)
        ? fs.readFileSync(env.SHARD_LOG, 'utf8').trim().split(/\r?\n/).filter(Boolean)
        : [];
      if (result.status !== 1 || executedFixtures.length)
        t.diagnostic(JSON.stringify({ shard, exit: result.status, executedFixtures }));
      assert.equal(result.status, 1, `${shard}: ${result.stderr}`);
      assert.match(result.stderr, /shards exceed the 5 matched test files/);
      assert.doesNotMatch(result.stdout, /^> .*\btest\b/m, 'an invalid shard must not launch the test script');
      assert.equal(fs.existsSync(env.SHARD_LOG), false, 'an invalid shard must not fall through to default discovery');
    }
    write('package.json', JSON.stringify({ scripts: { test: 'node --test --test-concurrency=1 missing/*.test.mjs' } }));
    env.SHARD_LOG = path.join(directory, 'empty-glob.log');
    const empty = await ci('verify', '--suite', 'lense', '--unit', '--prepared', '--shard', '1/1');
    assert.equal(empty.status, 1, empty.stderr);
    assert.match(empty.stderr, /test glob matched no files/);
    assert.doesNotMatch(empty.stdout, /^> .*\btest\b/m, 'an empty glob must be rejected before Node starts');
    assert.equal(fs.existsSync(env.SHARD_LOG), false);
    for (const args of [
      ['--suite', 'lense', '--unit', '--shard', '3/2'],
      ['--suite', 'lense', '--unit', '--shard', '0/2'],
      ['--suite', 'lense', '--unit', '--shard', 'x'],
      ['--suite', 'examples', '--unit', '--shard', '1/2'],
      ['--suite', 'lense', '--shard', '1/2'],
      ['--full', '--shard', '1/2'],
    ]) {
      const result = await ci('verify', '--prepared', ...args);
      assert.equal(result.status, 1, args.join(' '));
      assert.match(result.stderr, /--shard|--full/, args.join(' '));
    }
  },
);

test('Chromium system libraries are installed only where root is available without a prompt', async () => {
  const { chromiumInstallArguments } = await import('../scripts/ci.mjs');
  assert.deepEqual(
    chromiumInstallArguments('linux', () => true),
    ['node_modules/playwright-core/cli.js', 'install', '--with-deps', 'chromium'],
  );
  assert.deepEqual(
    chromiumInstallArguments('linux', () => false),
    ['node_modules/playwright-core/cli.js', 'install', 'chromium'],
  );
  assert.deepEqual(
    chromiumInstallArguments('win32', () => true),
    ['node_modules/playwright-core/cli.js', 'install', 'chromium'],
  );
});

// Seven CI commands: 2 shards handed their files, 1 with a file that is gone, 1 without files and 3 invalid arguments.
test(
  'a shard that is handed its files runs that share, whatever files appear after the run dealt them',
  { timeout: operationBudget(7, COMMAND_HANG_GUARD_MS) },
  async (t) => {
    const { directory, write, env } = ciFixture(t);
    write('package.json', JSON.stringify({ scripts: { test: 'node --test --test-concurrency=1 test/*.test.mjs' } }));
    const test = (name) =>
      write(
        `test/${name}.test.mjs`,
        `import fs from 'node:fs'; fs.appendFileSync(process.env.SHARD_LOG, ${JSON.stringify(name + '\n')});`,
      );
    for (const name of ['a', 'b', 'c', 'd', 'e']) test(name);
    env.npm_execpath = write('fake-npm.mjs', 'process.exit(99);');
    const ci = countOperations(t, 7, (...args) =>
      boundedCommand(t, process.execPath, [path.join(directory, 'scripts/ci.mjs'), ...args], { cwd: directory, env }),
    );
    const shard = (index, files, log = index) => {
      env.SHARD_LOG = path.join(directory, `given-${log}.log`);
      return ci(
        ...['verify', '--suite', 'lense', '--unit', '--prepared', '--shard', `${index}/2`],
        ...['--shard-files', files.map((name) => path.join('test', `${name}.test.mjs`)).join(',')],
      );
    };
    const ran = (index) =>
      fs
        .readFileSync(path.join(directory, `given-${index}.log`), 'utf8')
        .trim()
        .split('\n');
    // The run dealt a, c, e and b, d. A file that appears between the two shards, first by name, would make the
    // second shard deal the files it finds to aa, c, e: b and d would run in no shard.
    const first = await shard(1, ['a', 'c', 'e']);
    assert.equal(first.status, 0, first.stderr);
    test('aa');
    const second = await shard(2, ['b', 'd']);
    assert.equal(second.status, 0, second.stderr);
    assert.deepEqual(
      [ran(1), ran(2)],
      [
        ['a', 'c', 'e'],
        ['b', 'd'],
      ],
    );
    // A shard without the list deals what it finds, as a hosted shard does on its own checkout.
    env.SHARD_LOG = path.join(directory, 'given-3.log');
    const found = await ci('verify', '--suite', 'lense', '--unit', '--prepared', '--shard', '2/2');
    assert.equal(found.status, 0, found.stderr);
    assert.deepEqual(ran(3), ['aa', 'c', 'e']);
    // A file of the share that is gone fails the shard before any test runs.
    fs.rmSync(path.join(directory, 'test/d.test.mjs'));
    const gone = await shard(2, ['b', 'd'], 4);
    assert.equal(gone.status, 1, gone.stdout);
    assert.match(gone.stderr, /Cannot run shard 2\/2[^\n]*test[\\/]d\.test\.mjs is not one of its test files/);
    assert.equal(fs.existsSync(path.join(directory, 'given-4.log')), false);
    for (const args of [
      ['verify', '--suite', 'lense', '--unit', '--prepared', '--shard-files', 'test/a.test.mjs'],
      ['verify', '--suite', 'lense', '--unit', '--shard', '1/2', '--shard-files', 'test/a.test.mjs'],
      ['prepare', '--suite', 'lense', '--unit', '--shard', '1/2', '--shard-files', 'test/a.test.mjs'],
    ]) {
      const result = await ci(...args);
      assert.equal(result.status, 1, args.join(' '));
      assert.match(result.stderr, /--shard-files names the files of a --shard of verify --prepared/, args.join(' '));
    }
  },
);

test(
  'explicit full validation executes fresh steps even with an identical earlier full receipt',
  { timeout: operationBudget(2, COMMAND_HANG_GUARD_MS) },
  async (t) => {
    const { directory, write, env } = ciFixture(t);
    // The full run reaches the validation lanes, where local Windows validation creates paqvilo-validation-temporary
    // under its temporary directory (runnerTemporaryDirectory in scripts/ci.mjs). The commands get a temporary
    // directory inside the fixture, ignored by its .gitignore, so the fixture's removal covers what they create.
    env.TEMP = env.TMP = path.join(directory, '.paqvilo', 'temporary');
    fs.mkdirSync(env.TEMP, { recursive: true });
    // Keep the command fixture small: its full plan has the CodeQL and SDK gates,
    // with readiness supplied by invented fixtures. Production lane selection is
    // independently covered by the contribution-gate and parity suites.
    write(
      '.github/scripts/change-scope.mjs',
      'export const classifyChanges = (_files, { full = false } = {}) => ({ full, localCodeql: true }); export const suitesForScope = () => []; export const classificationBase = (_root, base) => base; export const validationPolicyTests = []; export const ciLanes = () => [];',
    );
    write('scripts/sdk-preparation.mjs', 'export function requireSdkFixtures() {}');
    write(
      'scripts/check-test-tags.mjs',
      'import assert from "node:assert/strict"; assert.deepEqual(process.argv.slice(2), ["--base", "HEAD"]); console.log("checked new range");',
    );
    write(
      'scripts/codeql.mjs',
      'import fs from "node:fs"; fs.writeFileSync(".paqvilo/fresh-full-step", "executed"); console.error("Invented fresh full-gate failure"); process.exitCode = 42;',
    );
    write('.gitignore', '.paqvilo/\nnode_modules/\n');
    write('package.json', '{}');
    write('node_modules/playwright-core/package.json', JSON.stringify({ name: 'playwright-core', version: '1.0.0' }));
    write(
      'node_modules/playwright-core/index.js',
      'exports.chromium = { executablePath: () => require("node:path").join(__dirname, "missing-browser") };',
    );
    env.npm_execpath = write(
      'fake-npm.mjs',
      'if(process.argv[2]==="--version") console.log("1.0.0"); else if(process.argv.slice(2).join(" ")!=="run audit:dependencies"&&process.argv.slice(2,4).join(" ")!=="audit signatures") process.exit(99);',
    );
    env.PAQ_CI_BROWSER = 'chromium';
    env.PAQ_CI_REPEAT = '0';
    env.PAQ_CI_JOBS = '1';
    const git = commitReceiptFixture({ directory, env }, 'test: full receipt fixture');
    const receipt = write(
      '.paqvilo/ci/runs/verification.json',
      JSON.stringify({
        full: true,
        identity: receiptFixtureIdentity({ directory, env }, git),
      }),
    );
    const ci = countOperations(t, 2, (...args) =>
      boundedCommand(t, process.execPath, [path.join(directory, 'scripts/ci.mjs'), ...args], { cwd: directory, env }),
    );
    const cached = await ci('verify', '--base', 'HEAD', '--prepared');
    assert.equal(cached.status, 0, cached.error?.message ?? cached.stdout + cached.stderr);
    assert.match(cached.stdout, /reused full deterministic validation/);
    assert.match(cached.stdout, /checked new range/);
    assert.equal(fs.existsSync(path.join(directory, '.paqvilo/fresh-full-step')), false);
    assert.equal(fs.existsSync(receipt), true, 'the same identity qualifies for scoped reuse');
    const result = await ci('verify', '--full', '--prepared');
    assert.equal(result.status, 1, result.error?.message ?? result.stderr);
    assert.match(result.stdout + result.stderr, /Invented fresh full-gate failure/);
    assert.equal(fs.readFileSync(path.join(directory, '.paqvilo/fresh-full-step'), 'utf8'), 'executed');
    assert.doesNotMatch(result.stdout, /reused .*deterministic validation/);
    assert.equal(fs.existsSync(receipt), false, 'a failed explicit full run revokes the earlier qualifying receipt');
  },
);

test('cached validation cannot restore a receipt after source changes during dependency audits', async (t) => {
  const { directory, write, env } = ciFixture(t);
  write(
    '.github/scripts/change-scope.mjs',
    'export const classifyChanges = (files) => ({dependencies: files.includes("package.json")}); export const suitesForScope = () => []; export const classificationBase = (_root, base) => base; export const validationPolicyTests = []; export const ciLanes = () => [];',
  );
  write('.gitignore', '.paqvilo/\nnode_modules/\n');
  write('README.md', 'Previously verified source');
  write('package.json', '{}');
  write('node_modules/playwright-core/package.json', JSON.stringify({ name: 'playwright-core', version: '1.0.0' }));
  write(
    'node_modules/playwright-core/index.js',
    'exports.chromium = { executablePath: () => require("node:path").join(__dirname, "missing-browser") };',
  );
  env.npm_execpath = write(
    'fake-npm.mjs',
    `import fs from 'node:fs';
    if (process.argv[2] === '--version') console.log('1.0.0');
    else if (process.argv.slice(2).join(' ') === 'run audit:dependencies') fs.writeFileSync('README.md', 'Changed during audit');
    else if (process.argv.slice(2, 4).join(' ') !== 'audit signatures') process.exit(99);
  `,
  );
  const git = commitReceiptFixture({ directory, env }, 'test: receipt fixture');
  write('package.json', '{"dependencies":{"loopback-fixture":"1.0.0"}}');
  git('add', 'package.json');
  git('commit', '-qm', 'test: change fixture dependency');
  const receipt = write(
    '.paqvilo/ci/runs/verification.json',
    JSON.stringify({
      identity: receiptFixtureIdentity({ directory, env }, git),
      full: true,
    }),
  );
  const result = await boundedCommand(
    t,
    process.execPath,
    [path.join(directory, 'scripts/ci.mjs'), 'verify', '--base', 'HEAD~1', '--prepared'],
    { cwd: directory, env },
  );
  assert.equal(result.status, 1, result.error?.message ?? result.stderr);
  assert.match(result.stderr, /changed during dependency audits/);
  assert.equal(fs.readFileSync(path.join(directory, 'README.md'), 'utf8'), 'Changed during audit');
  assert.equal(fs.existsSync(receipt), false, 'a source change during audit revokes previous qualifying evidence');
});

test(
  'full validation prepares an executable linked CLI in a clean Unix checkout and rejects preparation drift',
  {
    skip: process.platform === 'win32',
  },
  async (t) => {
    const { npmCliPath } = await import('../scripts/ci.mjs');
    const { directory, write, env } = ciFixture(t);
    const toolkit = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const mode = await boundedCommand(
      t,
      'git',
      ['--no-optional-locks', 'ls-files', '--stage', '--', toolkit.bin.paqvilo],
      {
        cwd: new URL('..', import.meta.url),
        env,
      },
    );
    assert.equal(mode.status, 0, mode.error?.message ?? mode.stderr);
    assert.match(mode.stdout, /^100[0-7]{3} /);
    const bin = write(toolkit.bin.paqvilo, '#!/usr/bin/env node\nconsole.log("Linked CLI");\n');
    fs.chmodSync(bin, Number.parseInt(mode.stdout.slice(3, 6), 8));
    write('.gitignore', '.paqvilo/\nnode_modules/\n');
    write('tracked.txt', 'original');
    write(
      'package.json',
      JSON.stringify({
        name: 'linked-cli-fixture',
        bin: toolkit.bin,
        scripts: { quality: 'npm run check-linked-cli' },
      }),
    );
    write('examples/project/package.json', JSON.stringify({ dependencies: { 'linked-cli-fixture': 'file:../..' } }));
    write(
      '.github/scripts/change-scope.mjs',
      'export const classifyChanges = () => ({quality: true}); export const suitesForScope = () => []; export const classificationBase = (_root, base) => base; export const validationPolicyTests = []; export const ciLanes = () => [];',
    );
    write('scripts/check-test-tags.mjs', '');
    write('scripts/sonar-rules.mjs', '');
    write('node_modules/playwright-core/package.json', '{"version":"1.0.0"}');
    write('node_modules/playwright-core/index.js', '');
    env.npm_execpath = write(
      'fixture-npm.mjs',
      `
    import fs from 'node:fs';
    import { execFileSync } from 'node:child_process';
    const args = process.argv.slice(2);
    if (args[0] === '--version') console.log('1.0.0');
    if (args.includes('examples/project')) {
      execFileSync(process.execPath, [${JSON.stringify(npmCliPath())}, ...args, '--offline'], {stdio: 'inherit'});
      if (process.env.FIXTURE_EDIT) fs.writeFileSync('tracked.txt', 'changed during preparation');
      if (process.env.FIXTURE_EDIT === 'staged') execFileSync('git', ['add', 'tracked.txt']);
    }
    if (args[1] === 'check-linked-cli') fs.writeFileSync('.paqvilo/lane-ran', 'yes');
  `,
    );
    env.PAQ_CI_BROWSER = 'chromium';
    env.PAQ_CI_JOBS = '1';
    const git = commitReceiptFixture({ directory, env }, 'test: executable link fixture');
    const validate = (edit) =>
      boundedCommand(t, process.execPath, [path.join(directory, 'scripts/ci.mjs'), 'verify', '--full'], {
        cwd: directory,
        env: { ...env, FIXTURE_EDIT: edit },
      });
    const result = await validate('');
    assert.equal(result.status, 0, result.error?.message + '\n' + result.stdout + result.stderr);
    assert.match(result.stdout, /✔ check-linked-cli/);
    assert.equal(git('diff', '--exit-code'), '');
    assert.equal(git('diff', '--cached', '--exit-code'), '');
    const linked = path.join(directory, 'examples/project/node_modules');
    assert.equal(fs.realpathSync(path.join(linked, 'linked-cli-fixture')), fs.realpathSync(directory));
    const version = await boundedCommand(t, path.join(linked, '.bin/paqvilo'), [], { cwd: directory, env });
    assert.equal(version.status, 0, version.error?.message ?? version.stderr);
    assert.equal(version.stdout.trim(), 'Linked CLI');
    const marker = path.join(directory, '.paqvilo/lane-ran');
    assert.equal(fs.readFileSync(marker, 'utf8'), 'yes');
    fs.unlinkSync(marker);

    for (const edit of ['unstaged', 'staged']) {
      const rejected = await validate(edit);
      assert.equal(rejected.status, 1, edit);
      assert.match(rejected.stderr, /Source or toolchain changed during preparation/);
      assert.equal(fs.existsSync(marker), false);
      assert.equal(git('status', '--porcelain'), edit === 'staged' ? 'M  tracked.txt' : 'M tracked.txt');
      git('restore', '--staged', '--worktree', 'tracked.txt');
    }
  },
);

test('local shards preserve npm hooks, custom test commands and Windows command-length limits', async (t) => {
  const { directory, write } = ciFixture(t);
  const { validationSteps } = await import(pathToFileURL(path.join(directory, 'scripts/ci.mjs')));
  const { ciLanes } = await import(pathToFileURL(path.join(directory, '.github/scripts/change-scope.mjs')));
  const lanes = (scripts, platform, kind) => {
    write('mirage/package.json', JSON.stringify({ scripts }));
    const prefix = `mirage ${kind}`;
    return validationSteps({ full: true }, ['mirage'], { jobs: 5, env: {}, browser: kind === 'browser' }, platform)
      .filter((step) => step.label === prefix || step.label.startsWith(prefix + ' '))
      .map((step) => step.label);
  };
  const plan = (scripts, platform = 'win32') => lanes(scripts, platform, 'unit');
  const normal = { test: 'node --test --test-concurrency=4 test/*.test.mjs' };
  const whole = ['mirage unit'];
  const shards = (kind) => ciLanes(kind, ['mirage'], 'local').map((lane) => lane.shard);
  const split = shards('unit').map((shard) => `mirage unit ${shard}`);
  assert.ok(split.length > 1);
  for (const [index] of split.entries()) write(`mirage/test/file-${index}.test.mjs`, '');
  assert.deepEqual(plan(normal), split);
  // A browser script splits per channel under the same rules, with its own glob, file concurrency and hooks.
  const browser = {
    ...normal,
    'test:browser': 'node --test --import=../test/browser-bootstrap.mjs --test-concurrency=2 test-browser/*.test.mjs',
  };
  const browserSplit = shards('browser');
  for (const [index] of browserSplit.entries()) write(`mirage/test-browser/file-${index}.test.mjs`, '');
  assert.deepEqual(lanes(browser, 'win32', 'browser'), [
    ...browserSplit.map((shard) => `mirage browser ${shard}`),
    ...browserSplit.map((shard) => `mirage browser msedge ${shard}`),
  ]);
  assert.deepEqual(
    lanes(browser, 'linux', 'browser'),
    browserSplit.map((shard) => `mirage browser ${shard}`),
  );
  for (const changed of [
    { 'pretest:browser': 'node setup.mjs' },
    { 'test:browser': browser['test:browser'].replace('=2', '=3') },
    { 'test:browser': browser['test:browser'].replace('test-browser/', 'other/') },
    { 'test:browser': browser['test:browser'] + ' && node extra.mjs' },
  ])
    assert.deepEqual(
      lanes({ ...browser, ...changed }, 'linux', 'browser'),
      ['mirage browser'],
      JSON.stringify(changed),
    );
  fs.rmSync(path.join(directory, 'mirage/test/file-0.test.mjs'));
  assert.deepEqual(plan(normal), whole, 'fewer files than shards run as one lane');
  write('mirage/test/file-0.test.mjs', '');
  for (const hook of ['pretest', 'posttest']) assert.deepEqual(plan({ ...normal, [hook]: 'node setup.mjs' }), whole);
  assert.deepEqual(plan({ test: normal.test + ' && node extra.mjs' }), whole);
  assert.deepEqual(
    plan({ test: normal.test.replace('--test ', '--test --test-reporter-destination=result.xml ') }),
    whole,
  );
  const glob = t.mock.method(fs, 'globSync', () =>
    // About 300 names of 125 characters in every shard: more than one Windows command line holds.
    Array.from({ length: 300 * split.length }, (_, i) => `test/${'a'.repeat(110)}${i}.test.mjs`),
  );
  assert.deepEqual(plan(normal), whole);
  assert.deepEqual(plan(normal, 'linux'), split);
  glob.mock.restore();
});

test('validation concurrency follows the contributor setting, else the machine, and stays serial on hosted CI', async () => {
  const { validationJobs } = await import('../scripts/ci.mjs');
  const GiB = 2 ** 30;
  assert.equal(validationJobs({}, null, { cpus: 20, memory: 96 * GiB }), 5);
  assert.equal(validationJobs({}, null, { cpus: 4, memory: 16 * GiB }), 1);
  assert.equal(validationJobs({}, null, { cpus: 32, memory: 8 * GiB }), 2, 'memory bounds a many-core machine');
  assert.equal(validationJobs({ GITHUB_ACTIONS: 'true' }, null, { cpus: 20, memory: 96 * GiB }), 1);
  assert.equal(validationJobs({}, '3'), 3);
  assert.equal(validationJobs({ PAQ_CI_JOBS: '2' }, '3'), 2, 'the environment overrides Git configuration');
  for (const value of ['0', '-1', 'two', '1.5'])
    assert.throws(() => validationJobs({ PAQ_CI_JOBS: value }), /positive integer/, value);
});

// @test-kind tooling: real validation subprocesses share the machine budget rather than each multiplying its process pool.
test('parallel validation budgets fixture processes across every lane and command', async (t) => {
  const { runSteps } = await import('../scripts/ci.mjs');
  const directory = tempDirSync('paq-ci-process-budget-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const helper = new URL('../mirage/test/process-slots.mjs', import.meta.url).href;
  fs.writeFileSync(
    path.join(directory, 'probe.mjs'),
    `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { withProcessSlot, PROCESS_SLOTS } from ${JSON.stringify(helper)};
    assert.equal(process.env.PAQ_TEST_PROCESS_SLOTS, '1');
    assert.equal(PROCESS_SLOTS, 1);
    const gate = Promise.withResolvers(), starts = [];
    const first = withProcessSlot(() => { starts.push('first'); return gate.promise; });
    const second = withProcessSlot(() => { starts.push('second'); });
    const beforeRelease = [...starts];
    gate.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(beforeRelease, ['first']);
    assert.deepEqual(starts, ['first', 'second']);
    fs.writeFileSync(process.argv[2], 'finished');
  `,
  );
  const steps = ['alpha', 'beta'].map((label) => ({
    label,
    commands: [1, 2].map((command) => ['probe.mjs', `${label}-${command}.done`]),
  }));
  await runSteps(steps, 2, {
    cwd: directory,
    logs: path.join(directory, 'logs'),
    cpus: 8,
    laneIdentity: async (pid) => 'fixture:' + pid,
  });
  for (const label of ['alpha', 'beta'])
    for (const command of [1, 2])
      assert.equal(fs.readFileSync(path.join(directory, `${label}-${command}.done`), 'utf8'), 'finished');
});

// @test-kind tooling: the validation runner preserves parallel execution, all lanes and failure diagnostics.
test('parallel validation runs every step concurrently and reports each failure with its log', async (t) => {
  const { runSteps } = await import('../scripts/ci.mjs');
  const directory = tempDirSync('paq-ci-steps-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const script = (name, body) => {
    fs.writeFileSync(path.join(directory, name), body);
    return [name];
  };
  // `waits` finishes only once `starts` has begun, however long a loaded host takes to start it; a serial run of the two
  // never finishes and is reported by the runner's hang guard. It ends with this test process, so a lane left behind
  // by an abandoned test does not outlive it.
  const waits = script(
    'waits.mjs',
    `import fs from 'node:fs';
    while (!fs.existsSync('started')) {
      try { process.kill(Number(process.argv[2]), 0); } catch { process.exit(3); }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }`,
  );
  const starts = script('starts.mjs', `import fs from 'node:fs'; fs.writeFileSync('started', '');`);
  const fails = script('fails.mjs', `console.error('Invented step failure'); process.exit(7);`);
  const after = script('after.mjs', `import fs from 'node:fs'; fs.writeFileSync('after', '');`);
  const unreached = script('unreached.mjs', `import fs from 'node:fs'; fs.writeFileSync('unreached', '');`);
  const logs = path.join(directory, 'logs');
  await assert.rejects(
    runSteps(
      [
        { label: 'waits', commands: [[...waits, String(process.pid)]] },
        { label: 'starts', commands: [starts] },
        { label: 'fails', commands: [fails, unreached] },
        { label: 'after failure', commands: [after] },
      ],
      2,
      { cwd: directory, logs, laneIdentity: async (pid) => 'fixture:' + pid },
    ),
    { message: 'Validation failed: fails.' },
  );
  assert.ok(fs.existsSync(path.join(directory, 'after')), 'a failed step does not stop the remaining steps');
  assert.equal(fs.existsSync(path.join(directory, 'unreached')), false, 'a failed command ends its own step');
  assert.match(fs.readFileSync(path.join(logs, 'fails.log'), 'utf8'), /Invented step failure/);
});

test('a deleted failed-step log cannot prevent collecting the remaining lane results', async (t) => {
  const { runSteps } = await import('../scripts/ci.mjs');
  const directory = tempDirSync('paq-ci-missing-log-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const logs = path.join(directory, 'logs');
  fs.writeFileSync(
    path.join(directory, 'fail.mjs'),
    `import fs from 'node:fs';fs.unlinkSync(${JSON.stringify(path.join(logs, 'failed.log'))});process.exit(7);`,
  );
  fs.writeFileSync(
    path.join(directory, 'pass.mjs'),
    `import fs from 'node:fs';fs.writeFileSync(process.argv[2],'finished');`,
  );
  await assert.rejects(
    runSteps(
      [
        { label: 'failed', commands: [['fail.mjs']] },
        { label: 'peer', commands: [['pass.mjs', 'peer.done']] },
        { label: 'remaining', commands: [['pass.mjs', 'remaining.done']] },
      ],
      2,
      { cwd: directory, logs, laneIdentity: async (pid) => 'fixture:' + pid },
    ),
    /Validation failed: failed/,
  );
  assert.equal(fs.readFileSync(path.join(directory, 'peer.done'), 'utf8'), 'finished');
  assert.equal(fs.readFileSync(path.join(directory, 'remaining.done'), 'utf8'), 'finished');
});

test('an unavailable step log still runs every command and collects every lane result', async (t) => {
  const { runSteps } = await import('../scripts/ci.mjs');
  const directory = tempDirSync('paq-ci-log-open-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const logs = path.join(directory, 'logs');
  fs.mkdirSync(path.join(logs, 'blocked.log'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'pass.mjs'),
    `import fs from 'node:fs';fs.writeFileSync(process.argv[2],'finished');`,
  );
  await assert.rejects(
    runSteps(
      [
        { label: 'blocked', commands: [['pass.mjs', 'blocked.ran']] },
        { label: 'peer', commands: [['pass.mjs', 'peer.ran']] },
        { label: 'remaining', commands: [['pass.mjs', 'remaining.ran']] },
      ],
      2,
      { cwd: directory, logs, laneIdentity: async (pid) => 'fixture:' + pid },
    ),
    /Validation failed: blocked/,
  );
  for (const name of ['blocked', 'peer', 'remaining'])
    assert.equal(fs.readFileSync(path.join(directory, name + '.ran'), 'utf8'), 'finished');
});

test('default parallel logs belong to separate invocations and retain earlier evidence', async (t) => {
  const { runSteps } = await import('../scripts/ci.mjs');
  const directory = tempDirSync('paq-ci-owned-logs-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, 'pass.mjs'), `console.log('owned evidence');`);
  const steps = [
    { label: 'one', commands: [['pass.mjs']] },
    { label: 'two', commands: [['pass.mjs']] },
  ];
  const laneIdentity = async (pid) => 'fixture:' + pid;
  await Promise.all([
    runSteps(steps, 2, { cwd: directory, laneIdentity }),
    runSteps(steps, 2, { cwd: directory, laneIdentity }),
  ]);
  const parent = path.join(directory, '.paqvilo/ci/runs'),
    runs = fs.readdirSync(parent);
  assert.equal(runs.length, 2);
  for (const run of runs)
    for (const label of ['one', 'two'])
      assert.match(fs.readFileSync(path.join(parent, run, 'logs', label + '.log'), 'utf8'), /owned evidence/);
});

/**
 * A committed checkout whose full validation has one step of its own, the quality script `step`: it does what
 * FIXTURE_STEP names to the tracked file `tracked.txt`. The file was last written an hour before the run.
 */
function steppedValidationFixture(t) {
  const fixture = ciFixture(t);
  const { directory, write, env } = fixture;
  write('.gitignore', '.paqvilo/\nnode_modules/\n');
  const tracked = write('tracked.txt', 'original');
  const anHourAgo = new Date(Date.now() - 3_600_000);
  fs.utimesSync(tracked, anHourAgo, anHourAgo);
  write('package.json', JSON.stringify({ scripts: { quality: 'npm run step' } }));
  write(
    '.github/scripts/change-scope.mjs',
    'export const classifyChanges = () => ({quality: true}); export const suitesForScope = () => []; export const classificationBase = (_root, base) => base; export const validationPolicyTests = []; export const ciLanes = () => [];',
  );
  write('scripts/check-test-tags.mjs', '');
  write('node_modules/playwright-core/package.json', '{"version":"1.0.0"}');
  write('node_modules/playwright-core/index.js', '');
  env.npm_execpath = write(
    'fixture-npm.mjs',
    `
    import fs from 'node:fs';
    import { execFileSync } from 'node:child_process';
    const args = process.argv.slice(2);
    if (args[0] === '--version') console.log('1.0.0');
    if (args[1] === 'step') {
      const step = process.env.FIXTURE_STEP;
      fs.mkdirSync('.paqvilo', { recursive: true });
      fs.appendFileSync('.paqvilo/steps', step + ' read ' + fs.readFileSync('tracked.txt', 'utf8') + '\\n');
      if (step !== 'reads') fs.writeFileSync('tracked.txt', 'edited by the step');
      if (step === 'stages') execFileSync('git', ['add', 'tracked.txt']);
      if (step === 'restores') fs.writeFileSync('tracked.txt', 'original');
    }
  `,
  );
  env.PAQ_CI_BROWSER = 'chromium';
  env.PAQ_CI_JOBS = '1';
  const git = commitReceiptFixture(fixture, 'test: stepped validation fixture');
  const validate = (step) =>
    boundedCommand(t, process.execPath, [path.join(directory, 'scripts/ci.mjs'), 'verify', '--full', '--prepared'], {
      cwd: directory,
      env: { ...env, FIXTURE_STEP: step },
    });
  const receipt = path.join(directory, '.paqvilo/ci/runs/verification.json');
  const steps = () => fs.readFileSync(path.join(directory, '.paqvilo/steps'), 'utf8');
  return { ...fixture, git, validate, receipt, steps, tracked };
}

test('a step that edits or stages a tracked file fails full validation and leaves no receipt', async (t) => {
  for (const [step, status] of [
    ['edits', 'M tracked.txt'],
    ['stages', 'M  tracked.txt'],
  ]) {
    const { validate, receipt, steps, git } = steppedValidationFixture(t);
    const result = await validate(step);
    assert.equal(steps(), `${step} read original\n`, `${step}: the step ran`);
    assert.equal(result.status, 1, `${step}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /Source, toolchain or fixtures changed during validation/, step);
    assert.doesNotMatch(result.stdout, /completed without errors/, step);
    assert.equal(fs.existsSync(receipt), false, `${step}: no receipt is written`);
    assert.equal(git('status', '--porcelain'), status, `${step}: the change is left for review`);
  }
});

test('a step that edits a tracked file and puts it back byte for byte fails full validation; one that only reads passes', async (t) => {
  const restoring = steppedValidationFixture(t);
  const result = await restoring.validate('restores');
  assert.equal(restoring.steps(), 'restores read original\n');
  assert.equal(restoring.git('status', '--porcelain'), '', 'the tree is the one the run began with');
  assert.equal(fs.readFileSync(restoring.tracked, 'utf8'), 'original');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /Tracked files were written during validation .*\(tracked\.txt\)/);
  assert.doesNotMatch(result.stdout, /completed without errors/);
  assert.equal(fs.existsSync(restoring.receipt), false, 'no receipt is written for a tree the step did not read');

  // A step that reads the tracked files and writes ignored state is an honest run: it passes and is receipted.
  const reading = steppedValidationFixture(t);
  const passed = await reading.validate('reads');
  assert.equal(reading.steps(), 'reads read original\n');
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  assert.match(passed.stdout, /completed without errors/);
  assert.equal(JSON.parse(fs.readFileSync(reading.receipt, 'utf8')).identity.tree, reading.git('write-tree'));
});

test('the stamps of the tracked files change with a write and with nothing else a run does', async (t) => {
  const { trackedFileStamps, rewrittenFiles } = await import('../scripts/ci.mjs');
  const fixture = ciFixture(t);
  const { directory, write } = fixture;
  write('.gitignore', 'ignored/\n');
  const tracked = write('folder/tracked.txt', 'original');
  const anHourAgo = new Date(Date.now() - 3_600_000);
  fs.utimesSync(tracked, anHourAgo, anHourAgo);
  const git = commitReceiptFixture(fixture, 'test: stamps fixture');
  const before = trackedFileStamps(directory);
  assert.equal(before.has('folder/tracked.txt'), true);
  // Reading a file, writing ignored and untracked files and a Git command that refreshes the index write no tracked file.
  fs.readFileSync(tracked);
  write('ignored/state.json', '{}');
  write('folder/untracked.txt', 'new');
  spawnSync('git', ['status'], { cwd: directory, env: fixture.env, windowsHide: true, timeout: COMMAND_HANG_GUARD_MS });
  assert.deepEqual(rewrittenFiles(before, trackedFileStamps(directory)), []);
  // The same bytes written again are a write: the content in between is not known.
  fs.writeFileSync(tracked, 'original');
  assert.equal(git('status', '--porcelain', '--untracked-files=no'), '');
  assert.deepEqual(rewrittenFiles(before, trackedFileStamps(directory)), ['folder/tracked.txt']);
  // A file removed and one staged since the first reading are named too.
  fs.rmSync(path.join(directory, '.gitignore'));
  git('add', 'folder/untracked.txt');
  assert.deepEqual(rewrittenFiles(before, trackedFileStamps(directory)), [
    '.gitignore',
    'folder/tracked.txt',
    'folder/untracked.txt',
  ]);
});

test('SDK preparation command installs every npm client and invokes fixture preparation', async (t) => {
  const { directory, write, env } = ciFixture(t);
  const shared = path.dirname(write('shared/keep', 'shared dependencies'));
  const linked = (project) => {
    const modules = path.join(directory, project, 'node_modules');
    fs.mkdirSync(path.dirname(modules), { recursive: true });
    fs.symlinkSync(shared, modules, process.platform === 'win32' ? 'junction' : 'dir');
    return modules;
  };
  linked('mirage/test-sdk/tds');
  const untouched = linked('examples/implicit-grant/functions');
  write('global.json', JSON.stringify({ sdk: { version: '10.0.114' } }));
  const preload = write(
    'pinned-dotnet.mjs',
    `import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const original = cp.spawnSync;
    cp.spawnSync = (command, args, options) => command === 'dotnet' && args[0] === '--version'
      ? { status: 0, stdout: '10.0.114\\n' } : original(command, args, options);
    syncBuiltinESMExports();`,
  );
  env.npm_execpath = write(
    'fake-npm.mjs',
    `import fs from 'node:fs';
    if (process.argv.includes('mirage/test-sdk/tds') && fs.existsSync('mirage/test-sdk/tds/node_modules'))
      throw new Error('SDK preparation must unlink a shared node_modules before npm ci');
    fs.appendFileSync('prepared-npm.jsonl', JSON.stringify(process.argv.slice(2)) + '\\n');`,
  );
  write(
    'scripts/sdk-preparation.mjs',
    `import fs from 'node:fs';
    export async function prepareSdkFixtures({ root, execute }) {
      if (root !== process.cwd() || typeof execute !== 'function') throw new Error('Preparation lost its owner');
      fs.writeFileSync('sdk-fixtures-prepared', 'complete');
    }`,
  );
  const result = await boundedCommand(
    t,
    process.execPath,
    ['--import', pathToFileURL(preload).href, path.join(directory, 'scripts/ci.mjs'), 'sdk-prepare'],
    { cwd: directory, env },
  );
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.equal(fs.realpathSync(untouched), fs.realpathSync(shared));
  assert.equal(fs.readFileSync(path.join(untouched, 'keep'), 'utf8'), 'shared dependencies');
  const calls = fs
    .readFileSync(path.join(directory, 'prepared-npm.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  // These installs do not read one another's folder: a local run starts them side by side, so they end in any order.
  assert.deepEqual(
    calls
      .filter(([command]) => command === 'ci')
      .map((args) => (args.includes('--prefix') ? args[args.indexOf('--prefix') + 1] : '.'))
      .sort(),
    ['.', 'mirage', 'mirage/test-sdk/cert-auth', 'mirage/test-sdk/dynamics-web-api', 'mirage/test-sdk/tds'],
  );
  // Besides them npm is asked only for the configuration the install records name.
  assert.deepEqual(
    calls.filter(([command]) => command !== 'ci'),
    [['config', 'list', '--json']],
  );
  assert.equal(fs.readFileSync(path.join(directory, 'sdk-fixtures-prepared'), 'utf8'), 'complete');
});

// @test-kind tooling: local preparation leaves out only installs it can prove, and a hosted job installs every project in turn
test('local preparation runs again only the install whose folder or lockfile changed; a hosted job installs each in turn', async (t) => {
  const { directory, write, env } = ciFixture(t);
  const projects = [
    '',
    'mirage',
    'mirage/test-sdk/tds',
    'mirage/test-sdk/dynamics-web-api',
    'mirage/test-sdk/cert-auth',
  ];
  for (const project of projects) {
    write(path.join(project, 'package.json'), JSON.stringify({ name: 'invented', private: true }));
    write(path.join(project, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }));
  }
  // As npm ci does: the folder is deleted and written again from the lockfile.
  env.npm_execpath = write(
    'fake-npm.mjs',
    `import fs from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    fs.appendFileSync('prepared-npm.jsonl', JSON.stringify(args) + '\\n');
    if (args[0] === 'ci') {
      const project = args.includes('--prefix') ? args[args.indexOf('--prefix') + 1] : '.';
      const modules = path.join(project, 'node_modules');
      fs.rmSync(modules, { recursive: true, force: true });
      fs.mkdirSync(path.join(modules, 'invented'), { recursive: true });
      fs.writeFileSync(path.join(modules, 'invented', 'index.js'), fs.readFileSync(path.join(project, 'package-lock.json')));
    }`,
  );
  write('scripts/sdk-preparation.mjs', 'export async function prepareSdkFixtures() {}');
  write('global.json', JSON.stringify({ sdk: { version: '10.0.114' } }));
  const preload = write(
    'pinned-dotnet.mjs',
    `import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const original = cp.spawnSync;
    cp.spawnSync = (command, args, options) => command === 'dotnet' && args[0] === '--version'
      ? { status: 0, stdout: '10.0.114\\n' } : original(command, args, options);
    syncBuiltinESMExports();`,
  );
  const command = ['--import', pathToFileURL(preload).href, path.join(directory, 'scripts/ci.mjs'), 'sdk-prepare'];
  const installed = async (extra = {}) => {
    fs.rmSync(path.join(directory, 'prepared-npm.jsonl'), { force: true });
    const result = await boundedCommand(t, process.execPath, command, { cwd: directory, env: { ...env, ...extra } });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return fs
      .readFileSync(path.join(directory, 'prepared-npm.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter(([command]) => command === 'ci')
      .map((args) => (args.includes('--prefix') ? args[args.indexOf('--prefix') + 1] : ''));
  };
  const records = path.join(directory, '.paqvilo', 'ci', 'installs');
  assert.deepEqual((await installed()).sort(), projects.toSorted());
  assert.equal(fs.readdirSync(records).length, projects.length);
  // Nothing changed: no install runs. A folder a tool left empty is removed, as the install would remove it.
  const left = path.join(directory, 'node_modules', '.tool-temp', 'inner');
  fs.mkdirSync(left, { recursive: true });
  assert.deepEqual(await installed(), []);
  assert.equal(fs.existsSync(path.dirname(left)), false);
  // A changed installed file, an added one, a missing one and another lockfile: each of these installs runs again.
  fs.writeFileSync(path.join(directory, 'node_modules', 'invented', 'index.js'), 'edited');
  fs.writeFileSync(path.join(directory, 'mirage', 'node_modules', 'added.js'), '');
  fs.rmSync(path.join(directory, 'mirage/test-sdk/tds/node_modules/invented/index.js'));
  write('mirage/test-sdk/cert-auth/package-lock.json', JSON.stringify({ lockfileVersion: 3, packages: { '': {} } }));
  assert.deepEqual((await installed()).sort(), ['', 'mirage', 'mirage/test-sdk/cert-auth', 'mirage/test-sdk/tds']);
  assert.equal(fs.existsSync(path.join(directory, 'mirage', 'node_modules', 'added.js')), false);
  assert.deepEqual(await installed(), []);
  // A hosted job reads no record and writes none: every project is installed, one after another in the listed order.
  const kept = fs.readdirSync(records).map((name) => fs.readFileSync(path.join(records, name), 'utf8'));
  assert.deepEqual(await installed({ GITHUB_ACTIONS: 'true' }), projects);
  assert.deepEqual(
    fs.readdirSync(records).map((name) => fs.readFileSync(path.join(records, name), 'utf8')),
    kept,
  );
});

test('receipt browser identity follows the selected channel and changes when its executable changes', async (t) => {
  const { verificationBrowser, matchingVerification } = await import('../scripts/ci.mjs');
  const directory = tempDirSync('paq-ci-browser-receipt-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const executable = path.join(directory, 'invented-edge');
  fs.writeFileSync(executable, 'invented browser v1');
  const locate = async (channel) => ({ path: channel === 'msedge' ? executable : null });
  const headless = path.join(directory, 'invented-headless-shell');
  fs.writeFileSync(headless, 'invented headless browser v1');
  const locateHeadless = () => headless;
  const chromium = await verificationBrowser({ env: {}, platform: 'win32', locate, locateHeadless });
  const edge = await verificationBrowser({ env: { PAQ_CI_BROWSER: 'msedge' }, platform: 'win32', locate });
  assert.equal(chromium.channel, 'chromium');
  assert.equal(edge.channel, 'msedge');
  assert.notEqual(chromium.executable, edge.executable);
  const scope = { lense: true };
  fs.appendFileSync(headless, ' changed headless bytes');
  const headlessChanged = await verificationBrowser({ env: {}, platform: 'win32', locate, locateHeadless });
  assert.notEqual(headlessChanged.headlessShell, chromium.headlessShell);
  assert.equal(matchingVerification({ identity: chromium, scope }, headlessChanged, scope), false);
  assert.equal(edge.headlessShell, null);
  const receipt = { identity: chromium, scope };
  assert.equal(matchingVerification(receipt, edge, scope), false, 'another channel cannot reuse the receipt');
  fs.appendFileSync(executable, ' changed browser bytes');
  const updated = await verificationBrowser({ env: { PAQ_CI_BROWSER: 'msedge' }, platform: 'win32', locate });
  assert.notEqual(updated.executable, edge.executable);
  assert.equal(matchingVerification({ identity: edge, scope }, updated, scope), false);
});

// Three verify commands, one per rejected argument set.
test(
  'verification rejected before identity qualification revokes earlier successful evidence',
  { timeout: operationBudget(3, COMMAND_HANG_GUARD_MS) },
  async (t) => {
    const { directory, write, env } = ciFixture(t);
    const verify = countOperations(t, 3, (...args) =>
      boundedCommand(t, process.execPath, [path.join(directory, 'scripts/ci.mjs'), 'verify', ...args], {
        cwd: directory,
        env,
      }),
    );
    for (const args of [['--unknown-verification-option'], ['--full', '--unit'], ['--full', '--prepared']]) {
      const receipt = write(
        '.paqvilo/ci/runs/verification.json',
        JSON.stringify({ full: true, identity: { tree: 'earlier-pass' } }),
      );
      const result = await verify(...args);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(
        fs.existsSync(receipt),
        false,
        'even an early validation failure revokes the old pass: ' + args.join(' '),
      );
    }
  },
);

test('matching cached receipts lose qualification when an SDK fixture disappears or TLS tools stop working', async (t) => {
  const { verificationFixturesReady, matchingVerification } = await import('../scripts/ci.mjs');
  const directory = tempDirSync('paq-ci-mutable-fixture-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const fixture = path.join(directory, 'prepared-sdk-fixture.json');
  fs.writeFileSync(fixture, JSON.stringify({ prepared: true }));
  const scope = { mirage: true, sdk: true },
    identity = { tree: 'unchanged-source-tree' };
  const receipt = { full: true, identity };
  let tlsAvailable = true;
  const checks = {
    suite() {},
    sdk() {
      assert.equal(JSON.parse(fs.readFileSync(fixture, 'utf8')).prepared, true);
    },
    tls() {
      if (!tlsAvailable) throw new Error('Required TLS tools unavailable');
    },
  };
  const qualified = async () =>
    matchingVerification(receipt, identity, scope) &&
    (await verificationFixturesReady(scope, ['mirage'], { platform: 'linux' }, checks));
  assert.equal(await qualified(), true);
  fs.rmSync(fixture);
  assert.equal(matchingVerification(receipt, identity, scope), true, 'the old source receipt alone still matches');
  assert.equal(await qualified(), false, 'missing SDK fixture invalidates receipt reuse');
  fs.writeFileSync(fixture, JSON.stringify({ prepared: false }));
  assert.equal(await qualified(), false, 'corrupt SDK fixture invalidates receipt reuse');
  fs.writeFileSync(fixture, JSON.stringify({ prepared: true }));
  tlsAvailable = false;
  assert.equal(await qualified(), false, 'missing TLS clients invalidate receipt reuse');
  for (const [unrelatedScope, suites] of [
    [{ lense: true }, ['lense']],
    [{}, []],
  ]) {
    assert.equal(
      await verificationFixturesReady(
        unrelatedScope,
        suites,
        {},
        {
          suite() {},
          sdk() {
            assert.fail('unrelated verification cannot require SDK clients');
          },
          tls() {
            assert.fail('unrelated verification cannot require TLS clients');
          },
        },
      ),
      true,
    );
  }
});

test('a local scan shares workers only with a capped budget and CPU and memory headroom', async () => {
  const { codeqlBudget, codeqlOverlap, validationSteps } = await import('../scripts/ci.mjs');
  const GiB = 2 ** 30;
  const limits = (threads, ram) => ({ PAQ_CODEQL_THREADS: String(threads), PAQ_CODEQL_RAM_MIB: String(ram) });
  const alone = (ram, threads) => ({
    overlap: 0,
    env: {
      ...(threads ? { PAQ_CODEQL_THREADS: String(threads) } : {}),
      ...(ram ? { PAQ_CODEQL_RAM_MIB: String(ram) } : {}),
    },
  });
  // Without settings the scan has two fifths of the CPUs as threads, eight at most, and counts as four CPUs beside
  // lanes of four. A lane takes 8 GiB and 4 GiB stay free; the scan needs 32 GiB beside lanes and gets what they leave,
  // up to 48 GiB. Alone it has the free memory beside the headroom and the CPUs, up to eight threads.
  for (const [jobs, cpus, free, expected, reason] of [
    [5, 20, 96 * GiB, { overlap: 4, env: limits(8, 48 * 1024) }, 'four lanes and the most the scan takes'],
    [5, 20, 80 * GiB, { overlap: 4, env: limits(8, 44 * 1024) }, 'four lanes: 80 - 4 - 4 x 8'],
    [5, 20, 68 * GiB, { overlap: 4, env: limits(8, 32 * 1024) }, 'the least free memory with a fourth lane'],
    [5, 20, 68 * GiB - 1, { overlap: 3, env: limits(8, 40 * 1024 - 1) }, 'one byte less: three lanes'],
    [5, 20, 60 * GiB, { overlap: 3, env: limits(8, 32 * 1024) }, 'three lanes'],
    [5, 20, 53 * GiB, { overlap: 2, env: limits(8, 33 * 1024) }, 'two lanes, and the scan gets the rest'],
    [5, 20, 44 * GiB, { overlap: 1, env: limits(8, 32 * 1024) }, 'the least free memory beside a lane'],
    [5, 20, 44 * GiB - 1, alone(40 * 1024 - 1, 8), 'beside a lane the scan would get less than 32 GiB'],
    [5, 20, 40 * GiB, alone(36 * 1024, 8), 'alone, with the free memory beside the headroom'],
    [5, 20, 200 * GiB, { overlap: 4, env: limits(8, 48 * 1024) }, 'one worker is the scan itself'],
    [5, 32, 200 * GiB, { overlap: 4, env: limits(8, 48 * 1024) }, 'more CPUs give no more than eight threads'],
    [8, 32, 200 * GiB, { overlap: 7, env: limits(8, 48 * 1024) }, 'and room for more lanes'],
    [2, 10, 80 * GiB, { overlap: 1, env: limits(4, 48 * 1024) }, 'ten CPUs: four threads beside one lane'],
    [5, 10, 80 * GiB, { overlap: 1, env: limits(4, 48 * 1024) }, 'ten CPUs have room for one lane only'],
    [2, 9, 80 * GiB, alone(48 * 1024, 8), 'two fifths of nine CPUs are fewer than four threads: alone, with eight'],
    [2, 8, 80 * GiB, alone(48 * 1024), 'eight CPUs: alone, with the threads of the scanner'],
    [4, 8, 10 * GiB, alone(), 'a 16 GiB machine keeps the defaults of the scanner'],
    [5, 20, 20 * GiB, alone(16 * 1024, 8), 'the least memory the scan is given'],
    [5, 20, 20 * GiB - 1, alone(), 'less: the defaults of the scanner'],
    [1, 20, 80 * GiB, alone(48 * 1024, 8), 'one job'],
    [1, 20, 30 * GiB, alone(26 * 1024, 8), 'one job with less free memory'],
  ])
    assert.deepEqual(codeqlBudget({}, jobs, cpus, free), expected, reason);
  // Switched off, the scan runs alone with the scanner's own defaults, whatever the machine has.
  for (const value of ['0', 'yes'])
    for (const jobs of [1, 5])
      assert.deepEqual(codeqlBudget({ PAQ_CI_OVERLAP_CODEQL: value }, jobs, 20, 80 * GiB), alone(), value);
  assert.deepEqual(codeqlBudget({ PAQ_CI_OVERLAP_CODEQL: '1' }, 5, 20, 80 * GiB), codeqlBudget({}, 5, 20, 80 * GiB));
  // A set limit is taken as given, and the other stays automatic. Set threads are reserved whole.
  for (const [environment, jobs, free, expected, reason] of [
    [{ PAQ_CODEQL_THREADS: '4' }, 5, 80 * GiB, { overlap: 4, env: limits(4, 44 * 1024) }, 'four threads'],
    [{ PAQ_CODEQL_THREADS: '8' }, 5, 80 * GiB, { overlap: 3, env: limits(8, 48 * 1024) }, 'eight CPUs reserved'],
    [{ PAQ_CODEQL_THREADS: '8' }, 1, 80 * GiB, alone(48 * 1024), 'alone, the scanner reads the threads itself'],
    [{ PAQ_CODEQL_THREADS: '17' }, 5, 80 * GiB, alone(48 * 1024), 'no CPUs left for a lane'],
    [{ PAQ_CODEQL_THREADS: '0' }, 5, 80 * GiB, alone(48 * 1024), 'every CPU, as set: alone'],
    [{ PAQ_CODEQL_RAM_MIB: '8192' }, 5, 80 * GiB, { overlap: 4, env: limits(8, 8192) }, 'neither raised'],
    [{ PAQ_CODEQL_RAM_MIB: '57344' }, 5, 80 * GiB, { overlap: 2, env: limits(8, 57344) }, 'nor lowered'],
    [{ PAQ_CODEQL_RAM_MIB: '24576' }, 5, 53 * GiB, { overlap: 3, env: limits(8, 24576) }, 'below 32 GiB as well'],
    [{ PAQ_CODEQL_RAM_MIB: '8192' }, 1, 80 * GiB, alone(), 'alone, the scanner reads the memory itself'],
    [{ PAQ_CODEQL_RAM_MIB: '57344' }, 5, 60 * GiB, alone(), 'no memory left for a lane'],
  ])
    assert.deepEqual(codeqlBudget(environment, jobs, 20, free), expected, reason);
  const env = { PAQ_CI_OVERLAP_CODEQL: '1', PAQ_CODEQL_THREADS: '8', PAQ_CODEQL_RAM_MIB: '49152' };
  assert.deepEqual(codeqlBudget(env, 5, 20, 80 * GiB), { overlap: 3, env: limits(8, 49152) });
  assert.equal(codeqlOverlap(env, 5, 20, 80 * GiB), 3);
  assert.equal(codeqlOverlap(env, 5, 20, 68 * GiB), 2);
  assert.equal(codeqlOverlap(env, 2, 20, 80 * GiB), 1);
  assert.equal(codeqlOverlap({ ...env, PAQ_CODEQL_THREADS: '28' }, 2, 32, 80 * GiB), 0);
  assert.equal(codeqlOverlap(env, 5, 20, 60 * GiB - 1), 0);
  assert.equal(codeqlOverlap(env, 5, 11, 80 * GiB), 0);
  assert.equal(codeqlOverlap(env, 1, 20, 80 * GiB), 0);
  for (const name of Object.keys(env)) {
    for (const value of ['0', '-1', '1.5', '1e0', '0x1000', 'invalid'])
      assert.equal(codeqlOverlap({ ...env, [name]: value }, 5, 20, 80 * GiB), 0, `${name}=${value}`);
  }
  assert.equal(codeqlOverlap({ ...env, PAQ_CODEQL_RAM_MIB: '128' }, 5, 20, 80 * GiB), 0);
  // With the memory set, a plan does not depend on this machine: the scanner reads the limit itself.
  const full = validationSteps({ localCodeql: true, full: true }, [], { env, jobs: 1 });
  assert.equal(full[0].exclusive, true, 'a serial full run scans alone');
  assert.equal(full[0].env, undefined, 'and leaves the scanner the limits that are set');
  const plan = validationSteps({ localCodeql: true }, [], { env, jobs: 5 });
  assert.equal(plan[0].exclusive, true, 'scoped validation stays exclusive');
  assert.equal(plan[0].env, undefined);
});

test('the scan step of a local run carries the budget this machine gives it', async (t) => {
  const os = await import('node:os');
  const { syncBuiltinESMExports } = await import('node:module');
  const GiB = 2 ** 30;
  let free = 53 * GiB;
  t.mock.method(os.default, 'freemem', () => free);
  t.mock.method(os.default, 'availableParallelism', () => 20);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const { validationSteps } = await import('../scripts/ci.mjs');
  const step = (scope, options) => validationSteps({ localCodeql: true, ...scope }, [], options)[0];
  const commands = [['scripts/codeql.mjs']];
  assert.deepEqual(step({ full: true }, { env: {}, jobs: 5 }), {
    label: 'codeql',
    overlap: 2,
    env: { PAQ_CODEQL_THREADS: '8', PAQ_CODEQL_RAM_MIB: String(33 * 1024) },
    commands,
  });
  // Alone, the scan has eight threads and the free memory beside the headroom: in a serial full run and in a scoped
  // one.
  const limits = (ram) => ({ PAQ_CODEQL_THREADS: '8', PAQ_CODEQL_RAM_MIB: String(ram) });
  const alone = { label: 'codeql', exclusive: true, env: limits(48 * 1024), commands };
  assert.deepEqual(step({ full: true }, { env: {}, jobs: 1 }), alone);
  assert.deepEqual(step({}, { env: {}, jobs: 5 }), alone);
  free = 40 * GiB;
  assert.deepEqual(step({ full: true }, { env: {}, jobs: 5 }), {
    ...alone,
    env: limits(36 * 1024),
  });
  assert.deepEqual(step({ full: true }, { env: { PAQ_CI_OVERLAP_CODEQL: '0' }, jobs: 5 }), {
    label: 'codeql',
    exclusive: true,
    commands,
  });
  free = 12 * GiB;
  assert.deepEqual(step({ full: true }, { env: {}, jobs: 5 }), { label: 'codeql', exclusive: true, commands });
});

test('capped scan releases reserved workers on completion and never crosses an exclusive barrier', async () => {
  const { runStepBatches } = await import('../scripts/ci.mjs');
  const releaseScan = Promise.withResolvers();
  const releaseLanes = Promise.withResolvers();
  const promoted = Promise.withResolvers();
  const started = [];
  const running = runStepBatches(
    [
      { label: 'scan', overlap: 1 },
      { label: 'one' },
      { label: 'two' },
      { label: 'three' },
      { label: 'alone', exclusive: true },
    ],
    3,
    async ({ label }) => {
      started.push(label);
      if (label === 'scan') return releaseScan.promise;
      if (label === 'three') promoted.resolve();
      await releaseLanes.promise;
    },
  );
  assert.deepEqual(started, ['scan', 'one']);
  releaseScan.resolve();
  await promoted.promise;
  assert.deepEqual(started, ['scan', 'one', 'two', 'three']);
  releaseLanes.resolve();
  await running;
  assert.deepEqual(started, ['scan', 'one', 'two', 'three', 'alone']);
});

test('a worker error waits for the remaining scan before the lease can be released', async () => {
  const { runStepBatches } = await import('../scripts/ci.mjs');
  const release = Promise.withResolvers();
  let settled = false;
  const running = runStepBatches([{ label: 'scan', overlap: 1 }, { label: 'broken' }], 2, async ({ label }) => {
    if (label === 'scan') return release.promise;
    throw new Error('worker interrupted');
  });
  const check = assert.rejects(running, /worker interrupted/).then(() => {
    settled = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  release.resolve();
  await check;
});

test('a job count that is not a positive integer is refused before a step runs or a folder is made', async (t) => {
  const { runStepBatches, runSteps } = await import('../scripts/ci.mjs');
  const directory = tempDirSync('paq-ci-job-count-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const refused = { name: 'TypeError', message: /must be a positive integer/ };
  for (const jobs of [0, -1, 1.5, Number.NaN, Infinity, '2', null, undefined]) {
    const ran = [];
    // An exclusive step runs outside the workers, so it would run with any count.
    const steps = [{ label: 'queued' }, { label: 'alone', exclusive: true }, { label: 'last' }];
    await assert.rejects(
      runStepBatches(steps, jobs, async (step) => ran.push(step.label)),
      refused,
      String(jobs),
    );
    assert.deepEqual(ran, [], String(jobs));
    const command = ['-e', 'require("node:fs").writeFileSync("ran", "")'];
    await assert.rejects(
      runSteps([{ label: 'never', commands: [command] }], jobs, { cwd: directory }),
      refused,
      String(jobs),
    );
  }
  assert.deepEqual(fs.readdirSync(directory), [], 'no step ran and no run folder was made');
  const ran = [];
  await runStepBatches([{ label: 'one' }, { label: 'two' }], 1, async (step) => ran.push(step.label));
  assert.deepEqual(ran, ['one', 'two'], 'one job still runs every step');
});

test('all-CPU analysis drains other work and runs alone while ordinary lanes retain concurrency', async () => {
  const { runStepBatches, validationSteps } = await import('../scripts/ci.mjs');
  const plan = validationSteps({ localCodeql: true }, [], { browser: false, env: { GITHUB_ACTIONS: 'false' } });
  assert.equal(plan.find((step) => step.label === 'codeql').exclusive, true);
  const before = Promise.withResolvers(),
    beforeRelease = Promise.withResolvers();
  const scanner = Promise.withResolvers(),
    scannerRelease = Promise.withResolvers();
  const tails = Promise.withResolvers(),
    tailsRelease = Promise.withResolvers();
  const active = new Set(),
    completed = [];
  let tailCount = 0;
  const running = runStepBatches(
    [{ label: 'before' }, { label: 'scanner', exclusive: true }, { label: 'one' }, { label: 'two' }],
    2,
    async (step) => {
      active.add(step.label);
      if (step.label === 'before') {
        before.resolve();
        await beforeRelease.promise;
      } else if (step.label === 'scanner') {
        assert.deepEqual([...active], ['scanner']);
        scanner.resolve();
        await scannerRelease.promise;
      } else {
        assert.equal(active.has('scanner'), false);
        if (++tailCount === 2) tails.resolve();
        await tailsRelease.promise;
      }
      active.delete(step.label);
      completed.push(step.label);
    },
  );
  await before.promise;
  assert.deepEqual([...active], ['before']);
  beforeRelease.resolve();
  await scanner.promise;
  assert.deepEqual(completed, ['before']);
  assert.equal(tailCount, 0);
  scannerRelease.resolve();
  await tails.promise;
  assert.deepEqual([...active].sort(), ['one', 'two']);
  tailsRelease.resolve();
  await running;
  assert.deepEqual(completed.slice(0, 2), ['before', 'scanner']);
  assert.deepEqual(completed.slice(2).sort(), ['one', 'two']);
});

test('a failed exclusive analysis still runs the remaining functional lanes and reports failure', async (t) => {
  const { runSteps } = await import('../scripts/ci.mjs');
  const directory = tempDirSync('paq-ci-exclusive-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, 'fail.mjs'), 'process.exit(7);');
  fs.writeFileSync(path.join(directory, 'after.mjs'), "import fs from 'node:fs';fs.writeFileSync('after', '');");
  await assert.rejects(
    runSteps(
      [
        { label: 'scanner', exclusive: true, commands: [['fail.mjs']] },
        { label: 'functional', commands: [['after.mjs']] },
      ],
      2,
      { cwd: directory, laneIdentity: async (pid) => 'fixture:' + pid },
    ),
    { message: 'Validation failed: scanner.' },
  );
  assert.equal(fs.existsSync(path.join(directory, 'after')), true);
});

test('queued steps run longest first by their last recorded time, around exclusive and overlapped steps', async () => {
  const { longestFirst } = await import('../scripts/ci.mjs');
  const labels = (steps) => steps.map(({ label }) => label);
  const steps = [
    { label: 'scan', overlap: 2 },
    { label: 'short' },
    { label: 'new' },
    { label: 'long' },
    { label: 'alone', exclusive: true },
    { label: 'tail-short' },
    { label: 'tail-long' },
  ];
  const times = { short: 5, long: 900, 'tail-short': 1, 'tail-long': 2, alone: 4000, scan: 1 };
  // A step without a record keeps its listed place ahead of the recorded ones; a batch boundary is never crossed.
  assert.deepEqual(labels(longestFirst(steps, times)), [
    'scan',
    'new',
    'long',
    'short',
    'alone',
    'tail-long',
    'tail-short',
  ]);
  assert.deepEqual(labels(longestFirst(steps, {})), labels(steps), 'no record keeps the listed order');
  assert.deepEqual(
    labels(longestFirst(steps, { short: 'slow', long: -1, new: Number.NaN })),
    labels(steps),
    'a malformed record orders nothing',
  );
});

test('the lease owner records passed step times, and a failed step keeps its earlier one', async (t) => {
  const { runSteps, recordedStepTimes } = await import('../scripts/ci.mjs');
  const { acquireCiWorkspaceLease } = await import('../scripts/ci-workspace-lease.mjs');
  const directory = tempDirSync('paq-ci-step-times-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const runs = path.join(directory, '.paqvilo', 'ci', 'runs');
  const options = { cwd: directory, laneIdentity: async (pid) => 'fixture:' + pid };
  const steps = (code) => [
    { label: 'passes', commands: [['-e', '']] },
    { label: 'varies', commands: [['-e', `process.exit(${code})`]] },
  ];
  // A run that does not hold the checkout's lease shares another run's folder and records nothing.
  await runSteps(steps(0), 2, options);
  assert.deepEqual(recordedStepTimes(runs), {});
  const environment = {};
  const release = await acquireCiWorkspaceLease(directory, environment);
  try {
    await runSteps(steps(0), 2, { ...options, environment });
    const first = recordedStepTimes(runs);
    assert.deepEqual(Object.keys(first).sort(), ['passes', 'varies']);
    assert.ok(Object.values(first).every((seconds) => Number.isFinite(seconds) && seconds >= 0));
    fs.writeFileSync(path.join(runs, 'step-times.json'), JSON.stringify({ ...first, varies: 4321 }));
    await assert.rejects(runSteps(steps(7), 2, { ...options, environment }), {
      message: 'Validation failed: varies.',
    });
    assert.equal(recordedStepTimes(runs).varies, 4321);
    fs.writeFileSync(path.join(runs, 'step-times.json'), '[1, 2');
    assert.deepEqual(recordedStepTimes(runs), {}, 'an unreadable record is no record');
    await runSteps(steps(0), 2, { ...options, environment });
    assert.deepEqual(Object.keys(recordedStepTimes(runs)).sort(), ['passes', 'varies']);
  } finally {
    await release();
  }
});

/** A runs folder as earlier validation runs leave it: seven run folders, oldest first, beside what must stay. */
function earlierRuns(t) {
  const directory = tempDirSync('paq-ci-run-folders-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const runs = path.join(directory, '.paqvilo', 'ci', 'runs');
  const outside = path.join(directory, 'outside');
  fs.mkdirSync(path.join(outside, 'deep'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'deep', 'keep.txt'), 'outside the run state');
  const names = ['AAAAAA', 'BBBBBB', 'CCCCCC', 'DDDDDD', 'EEEEEE', 'FFFFFF', 'GGGGGG'].map(
    (suffix, index) => `run-${index + 1}-${suffix}`,
  );
  const folders = names.map((name) => path.join(runs, name));
  for (const folder of folders) {
    fs.mkdirSync(path.join(folder, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'logs', 'unit.log'), `evidence of ${path.basename(folder)}`);
  }
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  // The oldest folder holds a link, the newest but one coverage data of the version that wrote it there.
  fs.symlinkSync(outside, path.join(folders[0], 'linked'), linkType);
  fs.mkdirSync(path.join(folders[5], 'v8-coverage-left'));
  fs.writeFileSync(path.join(folders[5], 'v8-coverage-left', 'coverage-1.json'), '{}');
  // Each run changed its folder a minute after the one before it.
  const base = Date.now() / 1000 - 3600;
  folders.forEach((folder, index) => fs.utimesSync(folder, base + index * 60, base + index * 60));
  // What is not a run folder stays: the receipt, the step times, the serial logs and entries of other names.
  const kept = {
    'verification.json': '{"full":true}',
    'step-times.json': '{"unit":12}',
    'serial-logs/unit.log': 'serial evidence',
    'notes/triage.md': 'notes',
    'run-notes/triage.md': 'not a run folder',
    'run-9-IIIIII': 'a file with the name of a run folder',
  };
  for (const [relative, content] of Object.entries(kept)) {
    fs.mkdirSync(path.dirname(path.join(runs, relative)), { recursive: true });
    fs.writeFileSync(path.join(runs, relative), content);
  }
  const assertKept = ({ except = [] } = {}) => {
    for (const [relative, content] of Object.entries(kept))
      if (!except.includes(relative))
        assert.equal(fs.readFileSync(path.join(runs, relative), 'utf8'), content, relative);
    assert.equal(fs.readFileSync(path.join(outside, 'deep', 'keep.txt'), 'utf8'), 'outside the run state');
    assert.deepEqual(fs.readdirSync(outside), ['deep']);
  };
  return { directory, runs, outside, folders, linkType, assertKept };
}

test('run folders keep the logs of the five newest runs; older ones, coverage data and links go, receipts stay', async (t) => {
  const { pruneRunFolders } = await import('../scripts/ci.mjs');
  const { runs, outside, folders, linkType, assertKept } = earlierRuns(t);
  // A lane the reaper could not end keeps its record: its run folder stays whole, however old.
  fs.writeFileSync(
    path.join(folders[1], 'lanes.json'),
    JSON.stringify([{ pid: process.pid, identity: 'x', label: 'unit' }]),
  );
  fs.mkdirSync(path.join(folders[1], 'v8-coverage-live'));
  const link = path.join(runs, 'run-8-HHHHHH');
  fs.symlinkSync(outside, link, linkType);
  const expected = [folders[0], path.join(folders[5], 'v8-coverage-left'), link].sort();
  assert.deepEqual(pruneRunFolders(runs, { list: true }).sort(), expected);
  assert.equal(fs.existsSync(folders[0]), true, 'listing removes nothing');
  assert.deepEqual(pruneRunFolders(runs).sort(), expected);
  assert.deepEqual(
    fs
      .readdirSync(runs)
      .filter((name) => /^run-\d+-[A-Z]{6}$/.test(name))
      .sort(),
    [...folders.slice(1).map((folder) => path.basename(folder)), 'run-9-IIIIII'],
  );
  for (const folder of folders.slice(1))
    assert.equal(
      fs.readFileSync(path.join(folder, 'logs', 'unit.log'), 'utf8'),
      `evidence of ${path.basename(folder)}`,
    );
  assert.deepEqual(fs.readdirSync(folders[5]), ['logs'], 'a kept run folder loses only its coverage data');
  assert.deepEqual(fs.readdirSync(folders[1]).sort(), ['lanes.json', 'logs', 'v8-coverage-live']);
  assertKept();
  assert.deepEqual(pruneRunFolders(runs), [], 'nothing is left to remove');
});

test('only the run that holds the checkout lease removes earlier run folders', async (t) => {
  const { runSteps } = await import('../scripts/ci.mjs');
  const { acquireCiWorkspaceLease } = await import('../scripts/ci-workspace-lease.mjs');
  const { directory, runs, folders, assertKept } = earlierRuns(t);
  const steps = [
    { label: 'one', commands: [['-e', '']] },
    { label: 'two', commands: [['-e', '']] },
  ];
  const options = { cwd: directory, laneIdentity: async (pid) => 'fixture:' + pid };
  const earlier = () => folders.filter((folder) => fs.existsSync(folder)).map((folder) => path.basename(folder));
  // A run without the lease may share the checkout with the run that holds it: it removes nothing.
  await runSteps(steps, 2, options);
  assert.equal(earlier().length, 7);
  assert.equal(fs.existsSync(path.join(folders[5], 'v8-coverage-left')), true);
  const environment = {};
  const release = await acquireCiWorkspaceLease(directory, environment);
  try {
    await runSteps(steps, 2, { ...options, environment });
  } finally {
    await release();
  }
  // The folder of the run without the lease is the newest; with it the four newest earlier ones stay.
  assert.deepEqual(
    earlier(),
    folders.slice(3).map((folder) => path.basename(folder)),
  );
  assert.deepEqual(fs.readdirSync(folders[5]), ['logs']);
  assert.equal(fs.readdirSync(runs).filter((name) => /^run-\d+-[A-Za-z0-9]{6}$/.test(name)).length, 4 + 1 + 1 + 1);
  // The run with the lease adds its own step times to the record it found.
  assertKept({ except: ['step-times.json'] });
  assert.equal(JSON.parse(fs.readFileSync(path.join(runs, 'step-times.json'), 'utf8')).unit, 12);
});

// @test-kind tooling: the commit hook leaves out the scripts of a full pass only for the same staged tree, toolchain and ready dependencies
test('a full receipt covers the commit hook for its own tree, toolchain and scripts only, and is not consumed', async (t) => {
  const { fullPassCovers } = await import('../scripts/ci.mjs');
  const directory = tempDirSync('paq-ci-hook-receipt-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'verification.json');
  const identity = { tree: 'staged-tree', node: 'v26.15.1', npm: '12.2.3', platform: 'invented', dotnet: null };
  const scope = { full: true, quality: true, package: true, site: true };
  const save = (receipt) => fs.writeFileSync(file, typeof receipt === 'string' ? receipt : JSON.stringify(receipt));
  const all = ['quality', 'release:check', 'site:build'];
  const asked = [];
  const covers = (tree, scripts, checks = {}) =>
    fullPassCovers(tree, scripts, {
      file,
      identity: async () => {
        asked.push('identity');
        return identity;
      },
      ready: () => {
        asked.push('ready');
        return true;
      },
      ...checks,
    });

  assert.equal(await covers('staged-tree', all), false, 'no receipt');
  save({ identity, scope, full: true });
  assert.equal(await covers('staged-tree', all), true);
  assert.deepEqual(asked, ['identity', 'ready']);
  assert.equal(await covers('staged-tree', ['site:build']), true);

  // Another staged tree is refused before the toolchain is read.
  asked.length = 0;
  assert.equal(await covers('another-tree', all), false);
  assert.equal(await covers('', all), false);
  assert.deepEqual(asked, []);
  // The working tree no longer equals the index, the staged tree or a tool changed since, or dependencies are not ready.
  for (const [reason, checks] of [
    ['no identity', { identity: async () => null }],
    ['another tree now', { identity: async () => ({ ...identity, tree: 'another-tree' }) }],
    ['another Node.js', { identity: async () => ({ ...identity, node: 'v26.16.0' }) }],
    ['a tool the pass did not record', { identity: async () => ({ ...identity, browser: 'new' }) }],
    ['a .NET SDK installed since', { identity: async () => ({ ...identity, dotnet: '11.0.101' }) }],
    ['dependencies not ready', { ready: () => false }],
  ])
    assert.equal(await covers('staged-tree', all, checks), false, reason);

  // Only a full pass has every script as a step, and only for the scopes it ran.
  assert.equal(await covers('staged-tree', ['quality', 'unknown']), false);
  save({ identity, scope: { ...scope, site: false }, full: true });
  assert.equal(await covers('staged-tree', all), false);
  assert.equal(await covers('staged-tree', ['quality', 'release:check']), true);
  for (const receipt of [
    { identity, scope, full: false },
    { identity, scope },
    { scope, full: true },
    '{"identity":',
  ]) {
    save(receipt);
    assert.equal(await covers('staged-tree', all), false, JSON.stringify(receipt));
  }
  // The receipt stays for the push of the committed tree.
  save({ identity, scope, full: true });
  const kept = fs.readFileSync(file, 'utf8');
  assert.equal(await covers('staged-tree', all), true);
  assert.equal(fs.readFileSync(file, 'utf8'), kept);
});
