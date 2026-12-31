// @test-kind tooling: validates browser launch options and the release CI configuration.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { spawnSync } from 'node:child_process';
import {
  classifyChanges,
  createChangeClassifier,
  ciLanes,
  browserLanes,
  githubScope,
  preCommitScripts,
} from '../.github/scripts/change-scope.mjs';
import { fullSdkGate, validationSteps, ciBrowser } from '../scripts/ci.mjs';

const classifyCheckout = createChangeClassifier();

test('maintenance PRs retain CI and every main CodeQL configuration', () => {
  for (const name of ['ci', 'security']) {
    const workflow = YAML.parse(fs.readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
    for (const branch of ['main', '0.9.9'])
      assert.ok(workflow.on.pull_request.branches.includes(branch), `${name}: ${branch}`);
    assert.equal(workflow.jobs.gate.name, name === 'ci' ? 'CI gate' : 'Security gate');
  }
  const scope = classifyCheckout(['docs/cli.md']);
  assert.equal(scope.codeql, true);
  assert.deepEqual(JSON.parse(scope.languages), ['actions', 'csharp', 'javascript-typescript']);
});

test('standalone SDK fixture updates retain their audits and Mirage gate without unrelated test suites', () => {
  for (const file of [
    'mirage/test-sdk/tds/package-lock.json',
    'mirage/test-sdk/serviceclient/Gate/packages.lock.json',
    'mirage/test-sdk/azure-clients/Gate/packages.lock.json',
    'mirage/test-sdk/python-dataverse/requirements.lock.txt',
  ]) {
    const scope = classifyCheckout([file]);
    assert.equal(scope.dependencies, true, file);
    assert.equal(scope.mirage, true, file);
    assert.equal(scope.sdk, true, file);
    for (const lane of ['examples', 'lense', 'smoke']) assert.equal(scope[lane], false, `${file}: ${lane}`);
  }
});

test('only irrelevant secondary paths skip Sonar analysis', () => {
  assert.equal(classifyCheckout(['docs/faq.md', 'site/media/screenshot.webp']).sonar, false);
  assert.equal(classifyCheckout(['site/main.js']).sonar, true);
  assert.equal(classifyCheckout(['sonar-project.properties']).sonar, true);
});

test('broad changes skip the dependency graph but retain flags from the whole range', (t) => {
  const reads = t.mock.method(fs, 'readdirSync');
  const shared = classifyChanges(['scripts/ci.mjs']);
  for (const files of [
    ['scripts/ci.mjs', 'docs/repository-admin.md'],
    ['docs/repository-admin.md', 'scripts/ci.mjs'],
  ])
    assert.deepEqual(classifyChanges(files), { ...shared, guides: true });
  assert.deepEqual(classifyChanges(['mirage/lib/data.mjs', 'site/index.html', 'README.md', 'package-lock.json']), {
    ...shared,
    guides: true,
    site: true,
    dependencies: true,
    policyOnly: false,
  });
  assert.equal(reads.mock.callCount(), 0);
});

test('only synchronized Git version changes narrow the release and PR validation lanes', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paq-version-scope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = ['package.json', 'package-lock.json', 'paqvilo-lock.json'];
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const write = (version, dependencies, lockVersion = version) => {
    const manifest = { name: 'paqvilo', version, dependencies };
    for (const file of files) {
      const data =
        file === 'package.json' ? manifest : { ...manifest, packages: { '': { ...manifest, version: lockVersion } } };
      fs.writeFileSync(path.join(root, file), JSON.stringify(data));
    }
    git('add', '--', ...files);
  };
  const commit = () => {
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      '-c',
      'core.hooksPath=.no-hooks',
      'commit',
      '-qm',
      'fixture',
    );
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  write('0.9.9', { example: '1.0.0' });
  const base = commit();
  write('1.0.0', { example: '1.0.0' });
  const staged = git('write-tree');
  assert.deepEqual(preCommitScripts(files, { root, base, head: staged }), ['release:check']);
  const head = commit();
  for (const [event, eventName] of [
    [{ pull_request: { base: { sha: base }, head: { sha: head } } }, 'pull_request'],
    [{ before: base }, 'push'],
  ]) {
    const scope = githubScope(event, eventName, { GITHUB_REF: 'refs/heads/main', GITHUB_SHA: head }, root);
    assert.equal(scope.versionOnly, true);
    assert.equal(scope.package, true);
    assert.equal(scope.codeql, true);
    for (const lane of [
      'quality',
      'dependencies',
      'runtime',
      'lense',
      'mirage',
      'examples',
      'sdk',
      'smoke',
      'sonar',
      'localCodeql',
    ])
      assert.equal(scope[lane], false, lane);
    const steps = validationSteps(scope, [], { env: {} }).map((step) => step.label);
    assert.deepEqual(steps, ['test kinds', 'release:check']);
  }
  const mixed = classifyChanges([...files, 'mirage/lib/dataverse-soap.mjs'], { root, base, head });
  assert.equal(mixed.versionOnly, false);
  assert.equal(mixed.dependencies, false);
  assert.equal(mixed.mirage, true);
  assert.equal(mixed.sdk, true);
  assert.equal(mixed.policyOnly, false);
  const policy = classifyChanges([...files, '.github/workflows/release.yml'], { root, base, head });
  assert.equal(policy.policyOnly, true);
  assert.equal(policy.mirage, true, 'hosted coverage is retained for shared workflow changes');
  for (const [dependencies, lockVersion] of [
    [{ example: '2.0.0' }, '1.1.0'],
    [{ example: '1.0.0' }, '1.0.0'],
  ]) {
    write('1.1.0', dependencies, lockVersion);
    const scope = classifyChanges(files, { root, base: head, head: git('write-tree') });
    assert.equal(scope.versionOnly, false);
    assert.equal(scope.dependencies, true);
    assert.equal(scope.sdk, true);
  }
  write('01.0.0', { example: '1.0.0' });
  assert.equal(classifyChanges(files, { root, base: head, head: git('write-tree') }).versionOnly, false);
  const full = githubScope({ before: base }, 'workflow_dispatch', { GITHUB_SHA: head }, root);
  assert.equal(full.sdk, true);
  assert.equal(full.localCodeql, true);
  const pack = githubScope({}, 'workflow_dispatch', { VALIDATE_PACKAGE_ONLY: 'true' }, root);
  assert.equal(pack.package, true);
  assert.equal(pack.smoke, true);
  assert.equal(pack.sdk, false);
  assert.equal(pack.runtime, false);
});

test(
  'hosted Windows port preparation accepts an already stopped HTTP service and rejects a remaining listener',
  { skip: process.platform !== 'win32' },
  () => {
    const ci = YAML.parse(fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
    const script = ci.jobs['sdk-windows'].steps.find(
      (step) => step.name === 'Release port 80 for the ServiceClient gate',
    ).run;
    const run = (status, held = false, stopExit = 0) =>
      spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `
    $ErrorActionPreference = 'Stop'
    function Get-Service { [pscustomobject]@{Status='${status}'} }
    function Get-NetTCPConnection { ${held ? "[pscustomobject]@{LocalAddress='127.0.0.1';OwningProcess=123}" : ''} }
    function net { ${status === 'Stopped' ? "throw 'Stopping an already stopped service is an error'" : `$global:LASTEXITCODE=${stopExit}`} }
    ${script}
  `,
        ],
        { encoding: 'utf8', windowsHide: true },
      );
    const stopped = run('Stopped');
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.equal(run('Running').status, 0);
    const listener = run('Stopped', true);
    assert.notEqual(listener.status, 0);
    assert.match(listener.stderr, /Port 80 is still held/);
    assert.equal(run('Running', false, 5).status, 5, 'service stop failure remains fatal');
  },
);

const TEMP_STEP = 'Move TEMP to the work drive';

test('every hosted Windows job moves TEMP to the work drive before it prepares, and no Linux job does', () => {
  const ci = YAML.parse(fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  const scripts = new Set();
  for (const [name, job] of Object.entries(ci.jobs)) {
    const index = job.steps.findIndex((step) => step.name === TEMP_STEP);
    const windows = job['runs-on'] === 'windows-2025' || job['runs-on'] === '${{ matrix.os }}';
    assert.equal(index >= 0, windows, name);
    if (!windows) continue;
    const step = job.steps[index];
    // A self-hosted runner keeps the TEMP its owner chose.
    assert.equal(
      step.if,
      `${job['runs-on'] === 'windows-2025' ? '' : "runner.os == 'Windows' && "}runner.environment == 'github-hosted'`,
      name,
    );
    assert.equal(step.shell, 'pwsh', name);
    assert.match(
      job.steps[index + 1].run,
      /^npm run ci:(?:sdk:)?prepare\b/,
      `${name} prepares with the TEMP it tests with`,
    );
    scripts.add(step.run);
  }
  assert.equal(scripts.size, 1, 'one script in every Windows job');
  const [script] = scripts;
  // TEMP changes only after the alias was read back, and the step cannot fail its job.
  assert.ok(script.indexOf('.ShortPath') < script.indexOf('$env:GITHUB_ENV'));
  assert.equal(script.split('GITHUB_ENV').length - 1, 1);
  assert.match(script.trimEnd(), /\nexit 0$/);
});

test(
  'the hosted TEMP step moves TEMP only to a folder with an 8.3 alias and never fails',
  { skip: process.platform !== 'win32' },
  (t) => {
    const ci = YAML.parse(fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
    const script = ci.jobs.windows.steps.find((step) => step.name === TEMP_STEP).run;
    const directory = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'paqvilo-temp-step-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const target = path.join(directory, 'paqvilo-runner-temporary');
    // fsutil is replaced: the test never changes how a volume of this machine names files.
    const run = (temp, fsutil = "$global:LASTEXITCODE = 0; 'set'", runnerTemp = directory) => {
      const environmentFile = path.join(directory, 'github-env.txt');
      fs.writeFileSync(environmentFile, '');
      fs.rmSync(target, { recursive: true, force: true });
      const result = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', `function fsutil { ${fsutil} }\n${script}`],
        {
          encoding: 'utf8',
          windowsHide: true,
          env: { ...process.env, TEMP: temp, RUNNER_TEMP: runnerTemp, GITHUB_ENV: environmentFile },
        },
      );
      const written = fs
        .readFileSync(environmentFile, 'utf8')
        .replace(/^\uFEFF/, '')
        .trim();
      return { ...result, written: written ? written.split(/\r?\n/) : [] };
    };
    const otherVolume = `${path.parse(directory).root.startsWith('Q') ? 'R' : 'Q'}:\\absent\\Temp`;
    const moved = run(otherVolume);
    assert.equal(moved.status, 0, moved.stderr);
    if (moved.written.length) {
      // This volume gives short names, as the system drive of a hosted runner does.
      const [temp, tmp] = moved.written;
      assert.equal(tmp, temp.replace(/^TEMP=/, 'TMP='));
      const alias = temp.slice('TEMP='.length);
      assert.match(path.basename(alias), /~\d$/);
      assert.notEqual(alias.toLowerCase(), target.toLowerCase());
      assert.equal(fs.realpathSync.native(alias).toLowerCase(), target.toLowerCase());
      assert.match(moved.stdout, /TEMP moves to /);
    } else {
      assert.match(moved.stdout, /TEMP stays at .*gives no 8\.3 alias\./);
    }
    // TEMP on the same volume, a volume that refuses the setting, and a failing step all leave TEMP alone.
    const same = run(path.join(directory, 'elsewhere'));
    assert.deepEqual([same.status, same.written], [0, []], same.stderr);
    assert.match(same.stdout, /it is on the work drive already/);
    assert.equal(fs.existsSync(target), false, 'nothing is created for a TEMP that stays');
    const refused = run(otherVolume, "$global:LASTEXITCODE = 1; 'Error: Access is denied.'");
    assert.equal(refused.status, 0, 'a refused volume setting does not fail the job');
    const thrown = run(otherVolume, "throw 'invented failure'");
    assert.deepEqual([thrown.status, thrown.written], [0, []]);
    assert.match(thrown.stdout, /TEMP stays at .*invented failure/);
    fs.writeFileSync(path.join(directory, 'file.txt'), '');
    const blocked = run(otherVolume, undefined, path.join(directory, 'file.txt'));
    assert.deepEqual([blocked.status, blocked.written], [0, []], 'a folder that cannot be created moves nothing');
  },
);

test('every browser partition retains Linux Chromium and adds Windows Chromium and Edge', () => {
  const suites = ['lense', 'mirage', 'examples'];
  const lanes = browserLanes(suites);
  const runners = [
    ['ubuntu-26.04', 'chromium'],
    ['windows-2025', 'chromium'],
    ['windows-2025', 'msedge'],
  ];
  // Each runner and channel has its own shard count, and each of them runs every suite completely.
  for (const suite of suites) {
    assert.deepEqual(
      [...new Set(lanes.filter((lane) => lane.suite === suite).map(({ os, channel }) => `${os}/${channel}`))],
      runners.map((runner) => runner.join('/')),
      suite,
    );
    for (const [os, channel] of runners) {
      const shards = lanes
        .filter((lane) => lane.suite === suite && lane.os === os && lane.channel === channel)
        .map((lane) => lane.shard);
      assert.deepEqual(
        shards,
        ciLanes('browser', [suite], `${os}/${channel}`).map((lane) => lane.shard),
        `${suite} on ${os}/${channel}`,
      );
      assert.deepEqual(
        shards,
        shards.length === 1 ? [undefined] : shards.map((_, index) => `${index + 1}/${shards.length}`),
        `${suite} on ${os}/${channel} keeps every shard exactly once`,
      );
    }
  }
  assert.equal(
    lanes.length,
    runners.reduce((sum, [os, channel]) => sum + ciLanes('browser', suites, `${os}/${channel}`).length, 0),
  );
  assert.equal(ciBrowser({ PAQVILO_BROWSER: 'msedge' }, 'win32'), 'chromium');
  assert.equal(ciBrowser({ PAQ_CI_BROWSER: 'msedge' }, 'win32'), 'msedge');
  for (const [channel, platform] of [
    ['msedge', 'linux'],
    ['chrome', 'win32'],
    ['unknown', 'linux'],
  ])
    assert.throws(() => ciBrowser({ PAQ_CI_BROWSER: channel }, platform));
  const ci = YAML.parse(fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  assert.equal(ci.jobs.browser['runs-on'], '${{ matrix.os }}');
  assert.equal(ci.jobs.browser.env.PAQ_CI_BROWSER, '${{ matrix.channel }}');
});

test('applicable Mirage and shared PRs select the full SDK assertions locally and on both hosted platforms', () => {
  for (const file of ['mirage/lib/dataverse-soap.mjs', 'mirage/test/data.test.mjs', 'scripts/ci.mjs', 'package.json']) {
    const scope = classifyCheckout([file]);
    assert.equal(scope.sdk, true, file);
    for (const platform of ['win32', 'linux', 'darwin']) {
      assert.equal(fullSdkGate(scope, platform), true, `${file}: ${platform}`);
      assert.ok(validationSteps(scope, ['mirage'], {}, platform).some((step) => step.label === 'sdk gates'));
    }
  }
  assert.equal(classifyCheckout(['docs/faq.md']).sdk, false);
  const ci = YAML.parse(fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  for (const job of ['sdk-linux', 'sdk-windows']) {
    assert.equal(ci.jobs[job].if, "needs.changes.outputs.sdk == 'true'", job);
    assert.doesNotMatch(ci.jobs[job].if, /outputs\.full/);
    assert.ok(ci.jobs.gate.needs.includes(job), `the CI gate requires ${job}`);
  }
  const sdk = ci.jobs['sdk-windows'].steps.find(
    (step) => step.name === 'Verify the full Windows SDK clients and storage volume',
  );
  assert.equal(sdk.run, 'node scripts/ci.mjs sdk');
  assert.equal(sdk.if, undefined, 'the job condition selects the gate');
});

test('standalone Linux SDK commands inherit npm executable ownership through lifecycle scripts', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.scripts['ci:sdk:prepare'], 'node scripts/ci.mjs sdk-prepare');
  assert.equal(manifest.scripts['ci:sdk'], 'node scripts/ci.mjs sdk');
  const ci = YAML.parse(fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  const commands = ci.jobs['sdk-linux'].steps
    .filter((step) => step.name?.includes('SDK client'))
    .map((step) => step.run);
  assert.deepEqual(commands, ['npm run ci:sdk:prepare', 'npm run ci:sdk']);
});
