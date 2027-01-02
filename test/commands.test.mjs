// @test-kind contract: Lense CLI commands produce the designed JSON and text output for catalogues and settings.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { createFixture, SITE, tempDirSync } from './fixture.mjs';
import { inspectCheckout } from '../lense/commands/doctor.mjs';
import { paqviloPrefix } from '../lense/command-hint.mjs';
import { runMirage } from './helpers/mirage-in-process.mjs';
import { withProcessSlot } from '../mirage/test/process-slots.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { COMMAND_HANG_GUARD_MS, SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';
import { hostedCli } from './helpers/cli-host.mjs';
import { operationBudget, countOperations } from './helpers/operation-budget.mjs';
import { ownStartedRuntimes } from './helpers/mirage-runtimes.mjs';
import { ownedChildren } from './helpers/owned-children.mjs';

let fx;
before(() => {
  fx = createFixture();
});
// A command still running when its test was stopped holds files of the fixture: it is ended, and its exit observed,
// before the fixture is removed.
const children = ownedChildren();
after(
  async () => {
    await children.end();
    fx.cleanup();
  },
  // Hang guard only: ending the children of a stopped test and removing the fixture.
  { timeout: SCENARIO_HANG_GUARD_MS },
);
const cli = fileURLToPath(new URL('../lense/cli.mjs', import.meta.url));
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('PAQVILO_') && !key.startsWith('GIT_')),
);
// A child is ended by the running test's signal when the runner stops that test, never by a timer of its own. Tests in
// this file run one at a time, so the signal recorded before each test is that test's. A cleanup that runs after its
// test was stopped (a `mirage stop` in an after hook) still runs to completion.
const ownExecFile = (...args) => children.own(execFile(...args));
let testSignal;
beforeEach((t) => {
  testSignal = t.signal;
});
const childSignal = () => (testSignal?.aborted ? undefined : testSignal);
// The batches of reports and refusals below (countOperations) are read by what they print: they run in the CLI host of
// this file (helpers/cli-host.mjs, held to a process of its own by test/cli-host.test.mjs). `run` starts a process.
// Asynchronous so that independent invocations of one test run concurrently.
function run(...args) {
  return withProcessSlot(
    () =>
      new Promise((resolve) =>
        ownExecFile(
          process.execPath,
          [cli, ...args],
          { env, encoding: 'utf8', windowsHide: true, signal: childSignal(), maxBuffer: 64 << 20 },
          (error, stdout, stderr) =>
            resolve({
              status: error ? (typeof error.code === 'number' ? error.code : null) : 0,
              stdout,
              stderr,
              error: error && typeof error.code !== 'number' ? error : undefined,
            }),
        ),
      ),
  );
}
const runWithEnv = (extra, ...args) =>
  withProcessSlot(
    () =>
      new Promise((resolve) =>
        ownExecFile(
          process.execPath,
          [cli, ...args],
          {
            env: { ...env, ...extra },
            encoding: 'utf8',
            windowsHide: true,
            signal: childSignal(),
            maxBuffer: 64 << 20,
          },
          (error, stdout, stderr) =>
            resolve({ status: error ? (typeof error.code === 'number' ? error.code : null) : 0, stdout, stderr }),
        ),
      ),
  );

// Hang guard only: it drives a runtime, the CLI or child processes through this file's fixtures; on a loaded slow host that is slow, not hung.
test(
  'doctor Mirage gate diagnoses an invalid default profile and names every catalogue-relative file',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async () => {
    const config = fx.file('profile-doctor.json'),
      first = fx.file('profile-first.json'),
      second = fx.file('profile-second.json');
    fs.writeFileSync(first, JSON.stringify({ EnvironmentVariables: [{ SchemaName: 'sample_one', Value: 'one' }] }));
    fs.writeFileSync(second, JSON.stringify({ EnvironmentVariables: [{ SchemaName: 'sample_two', Value: 'two' }] }));
    fs.writeFileSync(
      config,
      JSON.stringify({
        sites: {
          test: {
            source: '.',
            environments: { dev: 'https://portal.example.test' },
            mirage: {
              port: 0,
              deploymentProfiles: {
                default: 'dev',
                profiles: { dev: { environmentVariables: ['profile-first.json', 'profile-second.json'] } },
              },
            },
          },
        },
      }),
    );
    const valid = await run('doctor', '--config', config, '--mirage', '--json');
    assert.equal(valid.status, 0, valid.stdout + valid.stderr);
    fs.writeFileSync(second, '{invalid');
    const [plain, gated] = await Promise.all([
      run('doctor', '--config', config),
      run('doctor', '--config', config, '--mirage', '--json'),
    ]);
    assert.equal(plain.status, 0, plain.stdout + plain.stderr);
    assert.match(
      plain.stdout,
      /environmentVariables profile-first.json: found, environmentVariables profile-second.json: found/,
    );
    assert.equal(gated.status, 1, gated.stdout + gated.stderr);
    const report = JSON.parse(gated.stdout);
    assert.equal(report.ready, false);
    assert.equal(report.reports[0].lenseReady, true);
    assert.equal(report.reports[0].mirage.ready, false);
    const [profile] = report.reports[0].mirage.deploymentProfiles.profiles;
    assert.deepEqual(
      profile.files.map((item) => [path.basename(item.file), item.exists]),
      [
        ['profile-first.json', true],
        ['profile-second.json', true],
      ],
    );
    assert.deepEqual(
      [profile.valid, profile.error.file, profile.error.parserCode],
      [false, 'profile-second.json', 'JSON_SYNTAX_ERROR'],
    );
  },
);

test('offline doctor diagnoses the extract and unavailable baseline without fetch', (t) => {
  t.mock.method(globalThis, 'fetch', () => {
    throw new Error('Network access is forbidden in offline diagnostics');
  });
  const cfg = {
    siteName: 'test',
    envName: 'dev',
    origin: 'https://portal.example',
    sourceDir: fx.dir,
    site: structuredClone(SITE),
  };
  const report = inspectCheckout(cfg);
  assert.equal(report.ready, true);
  assert.equal(report.counts.mappedWebFiles, 2);
  assert.ok(report.warnings.some((w) => w.includes('orphan')));
  cfg.site.markup.baseline = 'nonexistent-ref';
  assert.equal(inspectCheckout(cfg).ready, false);
});

test('offline doctor skips the baseline with a note in a repository without commits', (t) => {
  const dir = tempDirSync('paqvilo-unborn-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  fs.cpSync(fx.dir, dir, { recursive: true, filter: (source) => path.basename(source) !== '.git' });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  execFileSync('git', ['init', '-q'], {
    cwd: dir,
    env,
    stdio: 'ignore',
    windowsHide: true,
    timeout: COMMAND_HANG_GUARD_MS,
  });
  const cfg = {
    siteName: 'test',
    envName: 'dev',
    origin: 'https://portal.example',
    sourceDir: dir,
    site: structuredClone(SITE),
  };
  cfg.site.markup.enabled = true;
  const report = inspectCheckout(cfg);
  assert.equal(report.ready, true, JSON.stringify(report.errors));
  assert.ok(report.warnings.some((w) => /has no commits yet/.test(w)));
  cfg.site.scope = 'changed';
  assert.equal(inspectCheckout(cfg).ready, false, 'changed scope still needs a baseline');
});

test('standalone CLI resolves the baseline in the portal repository and discovers its extracts', async () => {
  const file = fx.file('standalone-catalogue.yml');
  fs.writeFileSync(
    file,
    // Port 0: doctor then takes no port of this machine to see whether the default one is free.
    'sourceRoot: missing-checkout\nsites:\n  test:\n    source: .\n    environments:\n      dev: https://portal.example\n    mirage:\n      port: 0\n',
  );
  const [result, listed] = await Promise.all([
    run('doctor', '--config', file, '--repo', fx.dir, '--all', '--json'),
    run('list', '--config', file, '--repo', fx.dir, '--settings', '--json'),
  ]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.reports[0].source, fx.dir);
  assert.equal(
    report.reports[0].baseline.commit,
    // Without inherited GIT_* variables: a Git hook's GIT_DIR would name the toolkit repository instead.
    execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: fx.dir,
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: COMMAND_HANG_GUARD_MS,
    }).trim(),
  );
  assert.equal(listed.status, 0, listed.stdout + listed.stderr);
  assert.equal(JSON.parse(listed.stdout).sourceRoot, fx.dir);
  assert.match(JSON.parse(listed.stdout).supportedSettings.PAQVILO_REPO, /worktree/);
});

test('CLI errors are concise and invalid list selections fail in JSON mode', async () => {
  const file = fx.file('catalogue.yml');
  // Port 0: doctor then takes no port of this machine to see whether the default one is free.
  fs.writeFileSync(
    file,
    `sites:\n  test:\n    source: .\n    environments:\n      dev: https://portal.example\n    mirage:\n      port: 0\n`,
  );
  const [typo, invalid, doctor, map] = await Promise.all([
    run('list', '--typo'),
    run('list', '--config', file, '--site', 'missing', '--json'),
    run('doctor', '--config', file, '--all', '--json'),
    run('map', 'unexpected'),
  ]);
  assert.equal(typo.status, 1);
  assert.match(typo.stderr, /paqvilo:/);
  assert.doesNotMatch(typo.stderr, /node:internal/);
  assert.equal(invalid.status, 1);
  assert.match(JSON.parse(invalid.stdout).problem, /Unknown site/);
  assert.equal(doctor.status, 0, doctor.stderr);
  assert.equal(JSON.parse(doctor.stdout).offline, true);
  assert.equal(map.status, 1);
  assert.match(map.stderr, /paqvilo:/);
  assert.doesNotMatch(map.stderr, /node:internal/);
});

test('Mirage status is available as a structured toolkit command', async () => {
  const config = fx.file('mirage-catalogue.yml');
  fs.writeFileSync(
    config,
    `defaultSite: test\nsites:\n  test:\n    source: .\n    environments:\n      dev: https://portal.example.com\n`,
  );
  const result = await run('mirage', 'status', '--config', config, '--repo', fx.dir, '--json');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.command, 'mirage');
  assert.equal(report.ok, true);
  assert.deepEqual(report.sessions, [], 'no runtime of this fixture is running');
});

// Hang guard only: one scenario of a real runtime start, two status commands and the stop of that runtime.
test(
  'Mirage start waits for runtime readiness and exposes page dependency context',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const config = fx.file('mirage-runtime-catalogue.yml');
    fs.writeFileSync(
      config,
      `defaultSite: test\nsites:\n  test:\n    source: .\n    environments:\n      dev: https://portal.example.com\n    mirage:\n      observed:\n        loginPath: /SignIn\n        evidence: notes/observed-signin.json\n`,
    );
    let stopped;
    const stop = () => (stopped ??= run('mirage', 'stop', '--config', config, '--repo', fx.dir, '--json'));
    // Register before starting: readiness and hint assertions must not leak the
    // owned runtime or leave the shared fixture locked if they fail.
    ownedFixture(t).add(async () => {
      const result = await stop();
      assert.equal(result.status, 0, result.stdout + result.stderr);
    });
    // The command's own startup timeout ends a start that never becomes ready, so a failed start stops its runtime.
    const started = await run(
      'mirage',
      'start',
      '--config',
      config,
      '--repo',
      fx.dir,
      '--port',
      '0',
      '--startup-timeout',
      '120000',
      '--json',
    );
    assert.equal(started.status, 0, started.stdout + started.stderr);
    const startupEvents = started.stderr
      .trim()
      .split(/\r?\n/)
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line))
      .filter((event) => event.type === 'startup');
    assert.equal(startupEvents[0].phase, 'configuration');
    assert.equal(startupEvents[0].status, 'started');
    assert.equal(startupEvents.at(-1).status, 'complete');
    assert.match(startupEvents.at(-1).detail, /runtime listening/);
    assert.ok(
      startupEvents.every(
        (event, index) => index === 0 || event.totalElapsedMs >= startupEvents[index - 1].totalElapsedMs,
      ),
    );
    const session = JSON.parse(started.stdout);
    assert.equal(session.ok, true);
    assert.equal(session.ready, true);
    assert.equal(session.owned, true);
    assert.equal(session.started, true);
    // The printed administration address is the one the runtime reports on its own admin port, not the portal port.
    const reported = await (await fetch(new URL('/_sim/api/status', session.url))).json();
    assert.equal(session.adminUrl, reported.adminUrl);
    assert.notEqual(new URL(session.adminUrl).port, new URL(session.url).port);
    assert.ok(path.isAbsolute(session.stateFile));
    assert.ok(session.stateFile.startsWith(path.join(path.dirname(config), '.paqvilo') + path.sep));
    // The hint starts the way paqvilo runs where the command ran (lense/command-hint.mjs): here the toolkit checkout.
    assert.ok(session.stop.startsWith(`${paqviloPrefix().join(' ')} mirage stop --config `), session.stop);
    assert.ok(session.stop.includes(config), 'the hint retains the exact selected catalogue');
    assert.ok(session.stop.includes('--site test'));
    assert.ok(session.stop.includes('--port ' + new URL(session.url).port));
    assert.equal(
      session.runtime.liveWrites,
      'disabled',
      'without --allow-live-writes no live write can leave the runtime',
    );
    try {
      const response = await fetch(new URL('/_sim/api/page-resources?path=/', session.url));
      assert.equal(response.status, 200, response.body);
      const resources = await response.json();
      assert.equal(resources.path, '/');
      assert.ok(Array.isArray(resources.dependencies));
      assert.ok(Array.isArray(resources.sourceRoots));
      // The Mirage reads the catalogue this command resolved (--config), so the site's
      // observed behaviour reaches the runtime.
      const state = await (await fetch(new URL('/_sim/api/state?summary=1', session.url))).json();
      assert.deepEqual(state.status.bootstrap.observed, { loginPath: '/SignIn' });
      assert.deepEqual(
        [state.status.bootstrap.signInPath.path, state.status.bootstrap.signInPath.source],
        ['/SignIn', 'observed'],
      );
      // One status at a time: each asks the runtime for its facts, and two askers at once delay each other's answer.
      // The status command asks the runtime with its interactive limit. A runtime that answers later than that on a
      // loaded host stays listed as ready, without the details of an answer (test/mirage-status-probe.test.mjs): the
      // commands are asserted on the listing, and the details on the same status command run in process without the
      // limit (the host's probeTimeout).
      const statusJson = await run('mirage', 'status', '--config', config, '--repo', fx.dir, '--json');
      const statusText = await run('mirage', 'status', '--config', config, '--repo', fx.dir);
      assert.equal(statusText.status, 0, statusText.stdout + statusText.stderr);
      assert.match(statusText.stdout, new RegExp(String.raw`^ready · toolkit managed .*\n.* pid ${session.pid}$`, 'm'));
      const listed = JSON.parse(statusJson.stdout).sessions.find((item) => item.pid === session.pid);
      assert.equal(listed.owned, true);
      assert.equal(listed.ready, true);
      assert.equal(listed.stateFile, session.stateFile);
      assert.equal(listed.adminUrl, session.adminUrl);
      assert.ok(Object.hasOwn(listed, 'project') && Object.hasOwn(listed, 'portal'));
      const unlimited = { host: { probeTimeout: null } };
      const answeredJson = await runMirage(
        ['mirage', 'status', '--config', config, '--repo', fx.dir, '--json'],
        unlimited,
      );
      const answeredText = await runMirage(['mirage', 'status', '--config', config, '--repo', fx.dir], unlimited);
      assert.equal(answeredJson.status, 0, answeredJson.stdout + answeredJson.stderr);
      assert.equal(answeredText.status, 0, answeredText.stdout + answeredText.stderr);
      const answered = JSON.parse(answeredJson.stdout).sessions.find((item) => item.pid === session.pid);
      assert.equal(answered.ready, true);
      assert.equal(answered.runtime.liveWrites, 'disabled');
      assert.match(answeredText.stdout, /live writes disabled/);
    } finally {
      const result = await stop();
      assert.equal(result.status, 0, result.stdout + result.stderr);
    }
    const report = JSON.parse((await stopped).stdout);
    assert.deepEqual(
      report.stopped.map((item) => item.pid),
      [session.pid],
    );
    assert.equal(report.stopped[0].graceful, true);
    assert.equal(report.remaining.length, 0);
  },
);

// Nine CLI commands: help, agent help and seven rejected invocations.
test(
  'machine-readable CLI failures reject ignored options and interactive JSON workflows',
  { timeout: operationBudget(9, COMMAND_HANG_GUARD_MS) },
  async (t) => {
    const runBudgeted = countOperations(t, 9, (...args) =>
      hostedCli(args, { entry: cli, env, cwd: process.cwd(), signal: t.signal }),
    );
    const cases = [
      [['resources', '--check', '--json'], 'unsupported_option', /--check is not supported by resources/],
      [['map', '--limit', '10', '--json'], 'unsupported_option', /--limit is not supported by map/],
      [['list', '--pick', '--json'], 'unsupported_option', /--pick is not supported by list/],
      [['resources', '--unknown-option', '--json'], 'unsupported_option', /Unknown option '--unknown-option'/],
      [['doctor', '--all', '--site', 'sample', '--json'], 'invalid_argument', /--all cannot be combined with --site/],
      [
        ['verify', '--headless', '--headed', '--json'],
        'invalid_argument',
        /--headless and --headed cannot be used together/,
      ],
      [['agent', 'pages', 'extra'], 'invalid_argument', /agent accepts only one action/],
    ];
    const [help, agentHelp, ...results] = await Promise.all([
      runBudgeted('--help', '--json'),
      runBudgeted('agent', '--help'),
      ...cases.map(([args]) => runBudgeted(...args)),
    ]);
    for (const [index, [args, code, message]] of cases.entries()) {
      const result = results[index];
      assert.equal(result.status, 1, args.join(' '));
      const report = JSON.parse(result.stdout);
      assert.deepEqual(
        [report.ok, report.schemaVersion, report.command, report.error.code],
        [false, 1, args[0], code],
        args.join(' '),
      );
      assert.match(report.error.message, message);
      assert.equal(result.stderr, '');
    }
    assert.equal(JSON.parse(help.stdout).command, 'help');
    assert.equal(JSON.parse(agentHelp.stdout).command, 'help', 'agent commands consistently produce JSON');
  },
);

test('JSON setting discovery includes descriptions and resolved disabled agent access', async () => {
  const file = fx.file('agent-catalogue.yml');
  fs.writeFileSync(
    file,
    'agent:\n  enabled: false\nsites:\n  test:\n    source: .\n    environments:\n      dev: https://portal.example\n',
  );
  const [result, plain] = await Promise.all([
    run('list', '--config', file, '--settings', '--json'),
    run('list', '--config', file, '--json'),
  ]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.inEffect.agent, { enabled: false });
  assert.match(report.supportedSettings.PAQVILO_AGENT, /disable/);
  assert.equal(typeof report.supportedSettings['PAQVILO_<SITE>_SOURCE'], 'string');
  assert.equal(typeof report.supportedSettings['PAQVILO_<SITE>_ENV_<NAME>'], 'string');
  assert.deepEqual(report.settings, {});
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(Object.hasOwn(JSON.parse(plain.stdout), 'supportedSettings'), false);
});

// @test-kind security: credentials embedded in configured URLs are never printed by the settings listing.
test('list settings never prints credentials embedded in configured URLs', async () => {
  const file = fx.file('credential-catalogue.yml');
  fs.writeFileSync(file, 'sites:\n  test:\n    source: .\n    environments:\n      dev: https://portal.example.test\n');
  const extra = {
    PAQVILO_CDP_URL: 'ws://user:INVENTEDPW@127.0.0.1:9222/devtools/browser/X?token=Q',
    PAQVILO_URL: 'https://user:INVENTEDPW2@portal.example.test/x?code=Q2',
  };
  const [json, text] = await Promise.all([
    runWithEnv(extra, 'list', '--config', file, '--settings', '--json'),
    runWithEnv(extra, 'list', '--config', file, '--settings'),
  ]);
  for (const result of [json, text]) {
    assert.doesNotMatch(result.stdout + result.stderr, /INVENTEDPW|user:/);
    assert.match(result.stdout, /127\.0\.0\.1:9222/);
    assert.match(result.stdout, /portal\.example\.test/);
  }
});

// Six CLI commands: four coverage queries and two refused all-mode origins.
test(
  'list exposes configured portal coverage and refuses ambiguous all-mode origins',
  { timeout: operationBudget(6, COMMAND_HANG_GUARD_MS) },
  async (t) => {
    const runBudgeted = countOperations(t, 6, (...args) =>
      hostedCli(args, { entry: cli, env, cwd: process.cwd(), signal: t.signal }),
    );
    const file = fx.file('coverage-catalogue.yml');
    fs.writeFileSync(
      file,
      'sites:\n  first:\n    source: .\n    environments:\n      dev: https://first.example\n      test: https://first-test.example\n  second:\n    source: .\n    environments:\n      dev: https://second.example\n',
    );
    const [selectedRun, all, text, resources] = await Promise.all([
      runBudgeted('list', '--config', file, '--json'),
      runBudgeted('list', '--config', file, '--portals', 'all', '--site', 'second', '--json'),
      runBudgeted('list', '--config', file, '--portals', 'all'),
      runBudgeted('resources', '--portals', 'all', '--json'),
    ]);
    const selected = JSON.parse(selectedRun.stdout);
    assert.equal(selected.inEffect.portals, 'selected');
    assert.equal(selected.coverage.configuredTargetCount, 3);
    assert.equal(selected.coverage.targets.length, 1);
    assert.equal(all.status, 0, all.stderr);
    const report = JSON.parse(all.stdout);
    assert.equal(report.coverage.mode, 'all');
    assert.equal(report.coverage.ready, true);
    assert.equal(report.coverage.targets.length, 3);
    assert.deepEqual(
      report.coverage.targets.filter((target) => target.initial).map((target) => target.site),
      ['second'],
    );
    assert.match(text.stdout, /dev coverage: all, 3 target\(s\)/);
    assert.match(text.stdout, /second @ dev\s+https:\/\/second.example/);
    assert.equal(resources.status, 1, 'the switch is specific to dev and its list preview');
    assert.match(JSON.parse(resources.stdout).error.message, /--portals is not supported by resources/);
    fs.appendFileSync(
      file,
      '  duplicate:\n    source: .\n    environments:\n      extra: https://SECOND.example:443/path\n',
    );
    const [duplicate, conflict] = await Promise.all([
      runBudgeted('list', '--config', file, '--portals', 'all', '--json'),
      runBudgeted('list', '--config', file, '--portals', 'all', '--url', 'https://custom.example', '--json'),
    ]);
    assert.equal(duplicate.status, 1);
    const invalid = JSON.parse(duplicate.stdout);
    assert.equal(invalid.coverage.ready, false);
    assert.deepEqual(invalid.coverage.targets, []);
    assert.match(invalid.problem, /Duplicate portal origin/);
    assert.equal(conflict.status, 1);
    assert.match(JSON.parse(conflict.stdout).problem, /portals=all cannot be combined with --url/);
  },
);

// Thirteen CLI commands: seven profile and browser queries, two endpoints and four unsupported options.
test(
  'browser/profile CLI choices are discoverable offline and incompatible commands reject them',
  { timeout: operationBudget(13, COMMAND_HANG_GUARD_MS) },
  async (t) => {
    const runBudgeted = countOperations(t, 13, (...args) =>
      hostedCli(args, { entry: cli, env, cwd: process.cwd(), signal: t.signal }),
    );
    const file = fx.file('profile-catalogue.yml');
    // Port 0: doctor then takes no port of this machine to see whether the default one is free.
    fs.writeFileSync(
      file,
      'sites:\n  test:\n    source: .\n    environments:\n      dev: https://portal.example\n    mirage:\n      port: 0\n',
    );
    const unsupported = [
      ['map', '--profile', 'work'],
      ['resources', '--browser', 'chrome'],
      ['verify', '--cdp-url', 'http://127.0.0.1:9222'],
      ['agent', 'sessions', '--user-data-dir', 'test-browser-root'],
    ];
    const endpoints = ['http://127.0.0.1:9222', 'ws://127.0.0.1:9333/devtools/browser/invented'];
    const [named, external, attach, conflict, doctor, invalidDev, text, ...rest] = await Promise.all([
      runBudgeted('list', '--config', file, '--browser', 'chrome', '--profile', 'Team-Work', '--settings', '--json'),
      runBudgeted(
        'list',
        '--config',
        file,
        '--user-data-dir',
        'test-browser-root',
        '--profile-directory',
        'Profile 1',
        '--json',
      ),
      runBudgeted('list', '--config', file, '--cdp-url', 'http://127.0.0.1:9222', '--json'),
      runBudgeted('list', '--config', file, '--profile', 'work', '--user-data-dir', 'test-browser-root', '--json'),
      runBudgeted('doctor', '--config', file, '--browser', 'chromium', '--profile', 'diagnostics', '--json'),
      runBudgeted('dev', '--config', file, '--profile', '../escape'),
      runBudgeted('list', '--config', file, '--profile', 'work'),
      ...endpoints.map((endpoint) =>
        runBudgeted('dev', '--config', file, '--cdp-url', endpoint, '--debug-port', '9222'),
      ),
      ...unsupported.map((args) => runBudgeted(...args, '--json')),
    ]);
    assert.equal(named.status, 0, named.stderr);
    const report = JSON.parse(named.stdout);
    assert.equal(report.inEffect.browser.channel, 'chrome');
    assert.equal(report.inEffect.browser.profile, 'team-work');
    assert.equal(report.inEffect.browser.profileMode, 'named');
    assert.equal(report.inEffect.browser.userDataDir, null);
    assert.deepEqual(report.inEffect.browser.profileInfo, {
      kind: 'toolkit',
      name: 'team-work',
      channel: 'chrome',
      userDataDir: path.join(fx.dir, '.paqvilo', 'profiles', 'named', 'chrome', 'team-work'),
      profileDirectory: 'Default',
    });
    for (const setting of ['PAQVILO_PROFILE', 'PAQVILO_USER_DATA_DIR', 'PAQVILO_PROFILE_DIRECTORY'])
      assert.equal(typeof report.supportedSettings[setting], 'string', setting);
    assert.equal(external.status, 0, external.stderr);
    const externalReport = JSON.parse(external.stdout);
    assert.equal(externalReport.inEffect.browser.profileMode, 'external');
    assert.equal(externalReport.inEffect.browser.userDataDir, path.resolve('test-browser-root'));
    assert.equal(externalReport.inEffect.browser.profileDirectory, 'Profile 1');
    assert.equal(externalReport.inEffect.browser.profileInfo.userDataDir, path.resolve('test-browser-root'));
    // list reports a selection that dev could not launch, and nothing for one it could.
    assert.match(externalReport.inEffect.browser.profileProblem, /^Existing browser user-data directory not found/);
    assert.equal(report.inEffect.browser.profileProblem, null);
    assert.equal(attach.status, 0, attach.stderr);
    assert.equal(JSON.parse(attach.stdout).inEffect.browser.mode, 'attach');
    assert.equal(JSON.parse(attach.stdout).inEffect.browser.profileMode, 'attached');
    assert.deepEqual(JSON.parse(attach.stdout).inEffect.browser.profileInfo, {
      kind: 'attached',
      name: null,
      channel: null,
      userDataDir: null,
      profileDirectory: null,
    });
    for (const invalid of rest.slice(0, endpoints.length)) {
      assert.equal(invalid.status, 1, [invalid.error?.message, invalid.stderr].filter(Boolean).join('\n'));
      assert.match(invalid.stderr, /browser.debugPort.*cannot be combined with browser.cdpUrl/);
      assert.match(invalid.stderr, /--debug-port 0/);
    }
    assert.equal(conflict.status, 1);
    assert.match(JSON.parse(conflict.stdout).problem, /cannot be combined/);
    assert.equal(doctor.status, 0, doctor.stderr);
    assert.equal(JSON.parse(doctor.stdout).offline, true);
    for (const [index, args] of unsupported.entries()) {
      const invalid = rest[endpoints.length + index];
      assert.equal(invalid.status, 1);
      assert.deepEqual(JSON.parse(invalid.stdout).error, {
        code: 'unsupported_option',
        message: `${args.at(-2)} is not supported by ${args[0]}`,
      });
    }
    assert.equal(invalidDev.status, 1);
    assert.match(invalidDev.stderr, /browser.profile/);
    assert.match(text.stdout, /named toolkit profile work/);
  },
);

test('mirage init writes a validated project file from the catalogue site and refuses silent overwrites', async () => {
  const solutions = tempDirSync('paqvilo-init-solutions-');
  try {
    fs.mkdirSync(path.join(solutions, 'Example.Solutions.BaseLayer'));
    fs.mkdirSync(path.join(solutions, 'Example.Solutions.BusinessLayer'));
    const config = fx.file('mirage-init-catalogue.yml');
    fs.writeFileSync(
      config,
      [
        'defaultSite: test',
        'sites:',
        '  test:',
        '    source: .',
        '    defaultEnv: dev',
        '    environments:',
        '      prod: { url: https://prod.example.com, caution: true }',
        '      dev: https://portal.example.com',
        '      loopback: http://127.0.0.1:9000',
        '    mirage:',
        `      solutionRoots: [${JSON.stringify(path.join(solutions, 'Example.Solutions.BaseLayer'))}, ${JSON.stringify(path.join(solutions, 'Example.Solutions.BusinessLayer'))}]`,
        '',
      ].join('\n'),
    );
    const out = path.join(solutions, 'projects', 'test.project.yml');
    const first = await run('mirage', 'init', '--config', config, '--repo', fx.dir, '--out', out, '--json');
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const report = JSON.parse(first.stdout);
    assert.equal(report.action, 'init');
    assert.equal(report.file, out);
    assert.equal(report.catalogued, false);
    assert.ok(report.next.startsWith(`${paqviloPrefix().join(' ')} mirage dev --config`), report.next);
    assert.ok(report.next.includes('--project'));
    assert.ok(report.next.includes(config) && report.next.includes(fx.dir));
    assert.ok(
      report.notes.some((note) => note.includes('loopback')),
      'non-HTTPS environments are reported, not recorded',
    );
    const { loadProjectConfig } = await import('../mirage/lib/project-config.mjs');
    const project = await loadProjectConfig(out);
    assert.equal(project.defaultPortal, 'test');
    assert.equal(project.portals.length, 1);
    assert.equal(project.portals[0].sourceDir, fs.realpathSync.native(fx.dir));
    assert.equal(project.portals[0].origin, 'https://portal.example.com');
    assert.deepEqual(
      project.solutionRoots,
      ['Example.Solutions.BaseLayer', 'Example.Solutions.BusinessLayer'].map((name) => path.join(solutions, name)),
      'catalogue order is the load order',
    );
    assert.deepEqual(
      project.references.map((item) => item.id),
      ['dev', 'prod'],
      'the selected environment comes first',
    );
    assert.match(project.references[1].name, /real data/);
    const text = fs.readFileSync(out, 'utf8');
    assert.ok(
      text.includes('path: ../Example.Solutions.BaseLayer'),
      'nearby sources are written relative to the project file',
    );
    assert.ok(!text.includes(solutions.split(path.sep).join('/')), 'no absolute path for nearby sources');
    fs.writeFileSync(out, '# edited by hand\n' + text);
    const [again, misplaced] = await Promise.all([
      run('mirage', 'init', '--config', config, '--repo', fx.dir, '--out', out, '--json'),
      run('mirage', 'status', '--config', config, '--repo', fx.dir, '--out', out, '--json'),
    ]);
    assert.equal(again.status, 1);
    assert.match(JSON.parse(again.stdout).error.message, /already exists.*--force/);
    assert.equal(
      fs.readFileSync(out, 'utf8'),
      '# edited by hand\n' + text,
      'a refused init leaves the existing file untouched',
    );
    assert.equal(misplaced.status, 1);
    assert.match(JSON.parse(misplaced.stdout).error.message, /only to mirage init/);
    const forced = await run('mirage', 'init', '--config', config, '--repo', fx.dir, '--out', out, '--force', '--json');
    assert.equal(forced.status, 0, forced.stdout + forced.stderr);
    assert.equal(fs.readFileSync(out, 'utf8'), text, '--force replaces the file');
    const missing = path.join(solutions, 'missing.project.yml');
    fs.appendFileSync(config, `      project: ${JSON.stringify(missing)}\n`);
    const unavailable = await run('mirage', 'start', '--config', config, '--repo', fx.dir, '--port', '0', '--json');
    assert.equal(unavailable.status, 1);
    const unavailableMessage = JSON.parse(unavailable.stdout).error.message;
    assert.match(unavailableMessage, /missing\.project\.yml, which does not exist/);
    assert.ok(
      unavailableMessage.includes(`Create it with: ${paqviloPrefix().join(' ')} mirage init`),
      unavailableMessage,
    );
    // Init matches packs with provider validation. The settings-only shape check would accept this object.
    const pack = path.join(solutions, 'actions.mjs');
    fs.writeFileSync(
      pack,
      "export default { id: 'actions', name: 'Actions', description: 'Test', matches: () => true, presets: () => ({}), flowActions: { SampleAction: {} } };",
    );
    fs.appendFileSync(config, `      dataPacks: [${JSON.stringify(pack)}]\n`);
    const catalogued = await run('mirage', 'init', '--config', config, '--repo', fx.dir, '--json');
    assert.equal(catalogued.status, 0, catalogued.stdout + catalogued.stderr);
    assert.equal(JSON.parse(catalogued.stdout).file, missing, 'without --out the catalogued project path is written');
    assert.equal(JSON.parse(catalogued.stdout).catalogued, true);
    assert.match(JSON.parse(catalogued.stdout).packs.reason, /flowActions\.SampleAction must be a function/);
    assert.equal((await loadProjectConfig(missing)).portals[0].id, 'test');
  } finally {
    fs.rmSync(solutions, { recursive: true, force: true });
  }
});

const CATALOGUE_COMMANDS = 6;

test(
  'list and doctor expose catalogue Mirage settings and offline readiness without changing overlay readiness',
  { timeout: operationBudget(CATALOGUE_COMMANDS, COMMAND_HANG_GUARD_MS) },
  async (t) => {
    const roots = tempDirSync('paqvilo-mirage-roots-');
    ownedFixture(t).remove(() => fs.rmSync(roots, { recursive: true, force: true }));
    const runCatalogue = countOperations(t, CATALOGUE_COMMANDS, (...args) =>
      hostedCli(args, { entry: cli, env, cwd: process.cwd(), signal: t.signal }),
    );
    fs.mkdirSync(path.join(roots, 'Base'));
    const config = fx.file('mirage-settings-catalogue.yml');
    fs.writeFileSync(
      config,
      [
        'defaultSite: test',
        'defaults:',
        '  mirage: { port: 0 }',
        'sites:',
        '  test:',
        '    source: .',
        '    environments:',
        '      dev: https://portal.example.com',
        '    mirage:',
        `      solutionRoots: [${JSON.stringify(path.join(roots, 'Base'))}]`,
        '      preset: open-sandbox',
        '  broken:',
        '    source: .',
        '    environments:',
        '      dev: https://broken.example.com',
        '    mirage:',
        `      solutionRoots: [${JSON.stringify(path.join(roots, 'Missing'))}]`,
        '',
      ].join('\n'),
    );
    const [listed, listText, doctor, gated, doctorText, brokenText] = await Promise.all([
      runCatalogue('list', '--config', config, '--repo', fx.dir, '--json'),
      runCatalogue('list', '--config', config, '--repo', fx.dir),
      runCatalogue('doctor', '--config', config, '--repo', fx.dir, '--all', '--json'),
      runCatalogue('doctor', '--config', config, '--repo', fx.dir, '--all', '--mirage', '--json'),
      runCatalogue('doctor', '--config', config, '--repo', fx.dir, '--all'),
      runCatalogue('doctor', '--config', config, '--repo', fx.dir, '--site', 'broken'),
    ]);
    assert.equal(listed.status, 0, listed.stdout + listed.stderr);
    const list = JSON.parse(listed.stdout);
    const site = list.sites.find((item) => item.name === 'test');
    assert.deepEqual(site.mirage.configured, {
      port: 0,
      solutionRoots: [path.join(roots, 'Base')],
      preset: 'open-sandbox',
    });
    assert.deepEqual(site.mirage.resolved, {
      project: null,
      solutionRoots: [path.join(roots, 'Base')],
      solutionOrder: 'derived',
      dataPacks: [],
      port: 0,
      preset: 'open-sandbox',
      observed: null,
    });
    assert.deepEqual(list.inEffect.mirage, site.mirage.resolved);
    assert.match(listText.stdout, /mirage: 1 Solution root\(s\), preset open-sandbox/);
    assert.equal(doctor.status, 0, doctor.stdout + doctor.stderr);
    const reports = JSON.parse(doctor.stdout).reports;
    assert.equal(gated.status, 1, gated.stdout + gated.stderr);
    assert.equal(JSON.parse(gated.stdout).ready, false);
    assert.deepEqual(JSON.parse(gated.stdout).checks, ['lense', 'sources', 'mirage']);
    assert.equal(JSON.parse(gated.stdout).reports.find((item) => item.site === 'broken').lenseReady, true);
    assert.match(doctorText.stdout, /Mirage NOT READY \(use --mirage to gate Sources and Mirage\)/);
    const ready = reports.find((item) => item.site === 'test').mirage;
    assert.equal(ready.ready, true, JSON.stringify(ready));
    assert.equal(ready.dependencies.ready, true);
    assert.equal(ready.project.configured, false);
    assert.deepEqual(ready.solutionRoots, {
      source: 'catalogue',
      order: 'derived',
      roots: [{ path: path.join(roots, 'Base'), exists: true }],
    });
    assert.equal(ready.stateDir.writable, true);
    assert.deepEqual(ready.port, { port: 0, available: true });
    const broken = reports.find((item) => item.site === 'broken');
    assert.equal(broken.ready, true, 'Mirage readiness is reported beside the overlay verdict');
    assert.equal(broken.mirage.ready, false);
    assert.ok(broken.mirage.errors.some((error) => /Solution root does not exist/.test(error.message)));
    assert.match(brokenText.stdout, /mirage NOT READY[\s\S]*MIRAGE ERROR: Mirage Solution root does not exist/);
  },
);

// Hang guard only: it runs real child processes; on a loaded slow host that is slow, not hung.
test(
  'mirage stop ends owned starting processes, prunes stale records and never touches other programs',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const { stopOwnedSessions, mirageStatus, ownedSessions, processIdentity } =
      await import('../lense/commands/mirage.mjs');
    const root = tempDirSync('paqvilo-mirage-owned-');
    const paths = {
      discoveryRoot: path.join(root, 'simulator'),
      ownershipFile: path.join(root, 'mirage', 'sessions.json'),
      logRoot: path.join(root, 'logs'),
    };
    fs.mkdirSync(paths.discoveryRoot, { recursive: true });
    fs.mkdirSync(path.dirname(paths.ownershipFile), { recursive: true });
    const idle = () =>
      spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    // Another program on a PID a record names: it answers a line on its input for as long as it runs. Whether a PID is
    // in use says nothing about which process holds it, so the test asks the process itself.
    const answering = () =>
      spawn(
        process.execPath,
        ['-e', "process.stdin.on('data', () => console.log('here')); setInterval(() => {}, 1000)"],
        {
          stdio: ['pipe', 'pipe', 'ignore'],
          windowsHide: true,
        },
      );
    const answers = async (child) => {
      const answer = once(child.stdout, 'data');
      child.stdin.write('\n');
      return String((await Promise.race([answer, once(child, 'exit').then(() => ['exited'])]))[0]).trim();
    };
    const starting = idle(),
      unrelated = answering(),
      finished = idle();
    // The exit of the starting process is observed as the event of this child.
    const startingExit = once(starting, 'exit');
    let identityGuard;
    ownedFixture(t).add(() =>
      Promise.all(
        [starting, unrelated, finished, identityGuard].filter(Boolean).map(async (child) => {
          if (child.exitCode !== null || child.signalCode !== null) return;
          const closed = once(child, 'close');
          child.kill();
          await closed;
        }),
      ),
    );
    ownedFixture(t).remove(() => fs.rmSync(root, { recursive: true, force: true }));
    await Promise.all([starting, unrelated, finished].map((child) => once(child, 'spawn')));
    if (process.platform === 'win32') {
      // Windows can recycle a terminated PID into a concurrent process probe. Retaining
      // process handles keeps these two fixture PIDs reserved until the death assertions finish.
      const guardScript = [
        `$fixtures = @(Get-Process -Id ${starting.pid},${finished.pid} -ErrorAction Stop)`,
        'foreach ($fixture in $fixtures) { $null = $fixture.Handle }',
        "[Console]::Out.WriteLine('retained')",
        '$null = [Console]::In.ReadLine()',
        'foreach ($fixture in $fixtures) { $fixture.Dispose() }',
      ].join('; ');
      identityGuard = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', guardScript], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
      const reader = createInterface({ input: identityGuard.stdout, crlfDelay: Infinity });
      try {
        const [ready] = await Promise.race([
          once(reader, 'line', { signal: t.signal }),
          once(identityGuard, 'exit').then(([code]) => {
            throw new Error(`Fixture process-handle guard exited before readiness (${code})`);
          }),
        ]);
        assert.equal(ready, 'retained');
      } finally {
        reader.close();
      }
    }
    finished.kill();
    await once(finished, 'exit');
    const sourceDir = path.join(root, 'portal');
    const discovery = (pid) => path.join(paths.discoveryRoot, `session-${pid}.json`);
    fs.writeFileSync(
      paths.ownershipFile,
      JSON.stringify({
        version: 1,
        sessions: [
          {
            pid: starting.pid,
            processIdentity: processIdentity(starting.pid),
            sourceDir,
            discovery: discovery(starting.pid),
            url: null,
            ready: false,
          },
          {
            pid: finished.pid,
            processIdentity: 'start-time-of-an-exited-mirage',
            sourceDir,
            discovery: discovery(finished.pid),
            url: 'http://127.0.0.1:9/',
            ready: true,
          },
          {
            pid: unrelated.pid,
            processIdentity: 'start-time-of-an-earlier-process-with-this-pid',
            sourceDir,
            discovery: discovery(unrelated.pid),
            url: 'http://127.0.0.1:9/',
            ready: true,
          },
        ],
      }),
    );
    const status = await mirageStatus(paths);
    assert.deepEqual(
      status.map((item) => [item.pid, item.starting, item.owned]),
      [[starting.pid, true, true]],
      'an owned process that has not announced itself is listed as starting',
    );
    fs.writeFileSync(
      discovery(finished.pid),
      JSON.stringify({ pid: finished.pid, url: 'http://127.0.0.1:9/', sourceDir }),
    );
    fs.writeFileSync(
      discovery(unrelated.pid),
      JSON.stringify({ pid: unrelated.pid, url: 'http://127.0.0.1:9/', sourceDir }),
    );
    const report = await stopOwnedSessions({ paths, sourceDir });
    assert.deepEqual(
      report.stopped.map((item) => [item.pid, item.graceful, item.wasReady]),
      [[starting.pid, false, false]],
    );
    assert.deepEqual(report.remaining, []);
    assert.deepEqual(
      report.pruned.map((item) => item.pid).sort((a, b) => a - b),
      [finished.pid, unrelated.pid].sort((a, b) => a - b),
    );
    assert.equal(report.pruned.find((item) => item.pid === finished.pid).reason, 'process exited');
    assert.match(report.pruned.find((item) => item.pid === unrelated.pid).reason, /another program/);
    await startingExit;
    assert.equal(await answers(unrelated), 'here', 'a reused PID belongs to another program and is never signalled');
    assert.equal(fs.existsSync(discovery(finished.pid)), false, 'discovery files of exited processes are removed');
    assert.equal(fs.existsSync(discovery(unrelated.pid)), true, 'a live process keeps its discovery file');
    assert.deepEqual(await ownedSessions(paths), []);
    const repeated = await stopOwnedSessions({ paths, pids: [unrelated.pid] });
    assert.deepEqual([repeated.stopped, repeated.pruned, repeated.remaining], [[], [], []]);
    assert.equal(await answers(unrelated), 'here');
  },
);

test('mirage start refuses a port held by another program before spawning anything', async (t) => {
  const { createServer } = await import('node:net');
  const blocker = createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(() => new Promise((resolve) => blocker.close(resolve)));
  const config = fx.file('mirage-port-catalogue.yml');
  fs.writeFileSync(
    config,
    `defaultSite: test\nsites:\n  test:\n    source: .\n    environments:\n      dev: https://portal.example.com\n    mirage:\n      port: ${blocker.address().port}\n`,
  );
  const busy = await run('mirage', 'start', '--config', config, '--repo', fx.dir, '--json');
  ownStartedRuntimes(t, busy.stdout);
  assert.equal(busy.status, 1);
  assert.match(
    JSON.parse(busy.stdout).error.message,
    new RegExp(`Port ${blocker.address().port} is already in use.*--port 0`),
  );
  const status = await run('mirage', 'status', '--config', config, '--repo', fx.dir, '--json');
  assert.deepEqual(JSON.parse(status.stdout).sessions, [], 'no runtime was spawned or recorded');
});

test('mirage takes the shutdown guard from signal-forwarding, so the standalone dev path never loads dev.mjs for it', () => {
  // Source assertion: the set-up runs under the browser doubles of the standalone tests, so loaded modules are not observable here.
  const mirageSource = fs.readFileSync(new URL('../lense/commands/mirage.mjs', import.meta.url), 'utf8');
  const devSource = fs.readFileSync(new URL('../lense/commands/dev.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(mirageSource, /guardShutdownSignals\s*\}\s*=\s*await import\(['"]\.\/dev\.mjs['"]\)/);
  assert.match(
    mirageSource,
    /import \{ guardShutdownSignals, onShutdownSignals \} from '\.\.\/signal-forwarding\.mjs';/,
  );
  assert.doesNotMatch(devSource, /export \{ guardShutdownSignals \}/);
});
