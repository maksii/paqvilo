// @test-kind tooling: Sonar coverage artifacts exactly partition the real package test globs and preserve all logical lanes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import {
  PULL_REQUEST_ANALYSIS_JOBS,
  analysingPullRequest,
  awaitedPullRequestAnalysis,
  ciLanes,
  coverageLanes,
  pullRequestAnalysis,
  pullRequestBases,
} from '../.github/scripts/change-scope.mjs';

const CLI_HANG_GUARD_MS = 170_000; // hang guard only: a blocked synchronous child cannot be ended by the test runner

const root = process.cwd();
const workflowFile = path.join(root, '.github/workflows/sonarqube.yml');
const ciModule = await import(pathToFileURL(path.join(root, 'scripts/ci.mjs')));
const { shardFiles, SHARD_WEIGHTS } = ciModule;
const artifactName = ({ suite, lane, shard = '' }) =>
  `${suite}-${lane}${shard ? `-${shard.replace('/', '-of-')}` : ''}`;
// The coverage lanes have their own shard counts (the `coverage` target of ciLanes): the workflow's matrix, its report
// check and both scanners list exactly these lanes.
const coverageShards = (kind, suite) => ciLanes(kind, [suite], 'coverage').map((row) => row.shard ?? '');
const expected = ['lense', 'mirage', 'examples'].flatMap((suite) =>
  ['unit', 'browser'].flatMap((lane) =>
    coverageShards(lane, suite).map((shard) => [suite, lane, shard, artifactName({ suite, lane, shard })]),
  ),
);
const reportPath = (artifact) => `coverage/sonar-coverage-${artifact}/lcov.info`;
function matrix(workflow) {
  return workflow.jobs.coverage.strategy.matrix.include;
}
// The files of a package script and what ci.mjs deals them with: the recorded weights of the package and the number
// of files its script runs at once.
function scriptGlob(directory, name) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, directory, 'package.json'), 'utf8'));
  const words = pkg.scripts[name].split(' ');
  const flags = words.slice(2, -1);
  const concurrency = Number(flags.find((flag) => flag.startsWith('--test-concurrency='))?.split('=')[1]);
  assert.ok(concurrency >= 2, `${directory || 'root'} ${name} states its file concurrency`);
  return {
    flags,
    files: fs.globSync(words.at(-1), { cwd: path.join(root, directory) }).sort(),
    deal: { weights: SHARD_WEIGHTS[directory || '.'] ?? {}, concurrency },
  };
}
const shardsOf = (total) => Array.from({ length: total }, (_, index) => `${index + 1}/${total}`);
function assertPartition(directory, script, lanes) {
  const { files, deal } = scriptGlob(directory, script);
  const shards = lanes.map((shard) => (shard ? shardFiles(files, shard, deal) : files));
  assert.ok(
    shards.every((filesForShard) => filesForShard.length > 0),
    `${directory} ${script} has a nonempty shard`,
  );
  assert.equal(new Set(shards.flat()).size, files.length, `${directory} ${script} has no duplicate assignments`);
  assert.deepEqual(shards.flat().sort(), files, `${directory} ${script} shards cover the complete real glob`);
}

test('Sonar workflow maps its physical coverage jobs to the unchanged six logical suite/lane pairs', async () => {
  const workflow = parse(fs.readFileSync(workflowFile, 'utf8'));
  const jobs = matrix(workflow);
  assert.deepEqual(
    jobs.map(({ suite, lane, shard, artifact }) => [suite, lane, shard, artifact]),
    expected,
  );
  assert.deepEqual(
    coverageLanes().map(({ suite, lane, shard, artifact }) => [suite, lane, shard, artifact]),
    expected,
    'the script names the matrix the workflow lists',
  );
  assert.equal(jobs.length, 13);
  assert.equal(new Set(jobs.map((job) => job.artifact)).size, jobs.length);
  assert.ok(jobs.every((job) => !job.artifact.includes('/')));
  const logical = new Set(jobs.map(({ suite, lane }) => `${suite}/${lane}`));
  assert.deepEqual([...logical].sort(), [
    'examples/browser',
    'examples/unit',
    'lense/browser',
    'lense/unit',
    'mirage/browser',
    'mirage/unit',
  ]);
  const coverage = workflow.jobs.coverage;
  const prepare = coverage.steps.find((step) => step.name === 'Prepare the existing test lane').run;
  const verify = coverage.steps.find((step) => step.name === 'Run the existing test lane with Node coverage').run;
  assert.match(prepare, /ci:prepare.*matrix\.shard.*--shard/);
  assert.match(verify, /ci:verify.*matrix\.shard.*--shard/);
  assert.equal(coverage.strategy['fail-fast'], false);
});

const SCAN_ACTION = /^SonarSource\/sonarqube-scan-action@([0-9a-f]{40})$/;
const scanJobs = (workflow) =>
  Object.entries(workflow.jobs).filter(([, job]) => job.steps.some((step) => SCAN_ACTION.test(step.uses ?? '')));

test('both scanners require exactly the nonempty artifact reports of every coverage job', async () => {
  const workflow = parse(fs.readFileSync(workflowFile, 'utf8'));
  // The source branch and the pull request are analysed by two jobs, each with one scanner.
  assert.deepEqual(
    scanJobs(workflow).map(([name]) => name),
    ['full-source', 'analysis'],
  );
  const expectedPaths = expected.map((row) => reportPath(row[3])).sort();
  for (const [name, job] of scanJobs(workflow)) {
    assert.deepEqual(job.needs, ['changes', 'coverage'], name);
    const scans = job.steps.filter((step) => SCAN_ACTION.test(step.uses ?? ''));
    assert.equal(scans.length, 1, name);
    const download = job.steps.findIndex((step) => step.uses?.startsWith('actions/download-artifact@'));
    assert.deepEqual(job.steps[download].with, { pattern: 'sonar-coverage-*', path: 'coverage' }, name);
    const gate = job.steps.findIndex((step) => step.name === 'Verify every coverage shard produced a report');
    assert.ok(download >= 0 && download < gate && gate < job.steps.indexOf(scans[0]), name);
    assert.equal(job.steps[gate].if, undefined, name);
    const gateLabels = job.steps[gate].run
      .match(/for report in \\\n([\s\S]*?); do/)[1]
      .match(/[a-z]+-[a-z]+(?:-\d-of-\d)?/g);
    assert.deepEqual(gateLabels.map(reportPath).sort(), [...expectedPaths].sort(), name);
    const match = scans[0].with.args.match(/-Dsonar\.javascript\.lcov\.reportPaths=([^\s]+)/);
    assert.ok(match, name);
    assert.deepEqual(match[1].split(',').sort(), expectedPaths, name);
    assert.ok(scans[0].with.args.includes('-Dsonar.qualitygate.wait=true'), name);
    assert.equal(scans[0].if, undefined, `${name}: the job condition selects the scan`);
  }
  const full = workflow.jobs['full-source'];
  const scan = full.steps.findIndex((step) => SCAN_ACTION.test(step.uses ?? ''));
  assert.match(full.steps[scan].with.args, /-Dsonar\.branch\.name=\$\{\{ github\.head_ref \}\}/);
  assert.doesNotMatch(full.steps[scan].with.args, /sonar\.pullrequest/);
  assert.equal(full.steps[scan + 1].run, 'node scripts/verify-sonar-branch.mjs', 'the branch gate follows its scan');
  assert.equal(full.steps[scan + 1].if, undefined);
  const target = workflow.jobs.analysis.steps.find((step) => step.id === 'target');
  assert.match(
    target.run,
    /"\$EVENT" = pull_request[\s\S]*-Dsonar\.pullrequest\.key=\$PR_NUMBER[\s\S]*else\n\s+args="-Dsonar\.branch\.name=\$BRANCH"/,
  );
  const analysisScan = workflow.jobs.analysis.steps.find((step) => SCAN_ACTION.test(step.uses ?? ''));
  assert.ok(analysisScan.with.args.includes('${{ steps.target.outputs.args }}'));
});

test('Sonar requires a trusted scope decision before starting any coverage or analysis', () => {
  const workflow = parse(fs.readFileSync(workflowFile, 'utf8'));
  const { changes, coverage, analysis } = workflow.jobs;
  const sameRepository =
    "github.event.pull_request.head.repo.full_name == github.repository && github.actor != 'dependabot[bot]'";
  const trusted = `github.event_name != 'pull_request' || (${sameRepository})`;
  const applicable = "needs.changes.outputs.sonar == 'true'";
  assert.equal(changes.if, trusted);
  assert.equal(changes.steps[0].with.ref, '${{ github.event.pull_request.head.sha || github.sha }}');
  assert.equal(changes.steps[0].with['fetch-depth'], 0);
  assert.equal(changes.steps[0].with['persist-credentials'], false);
  assert.equal(changes.outputs.sonar, '${{ steps.scope.outputs.sonar }}');
  assert.equal(changes.steps.find((step) => step.id === 'scope').run, 'node .github/scripts/change-scope.mjs');
  assert.equal(coverage.needs, 'changes');
  assert.equal(coverage.if, applicable);
  assert.equal(analysis.if, `${applicable} && (${trusted})`);
  // Only a pull request has a source branch to analyse beside its new code.
  assert.equal(
    workflow.jobs['full-source'].if,
    `${applicable} && github.event_name == 'pull_request' && ${sameRepository}`,
  );
  assert.equal(workflow.jobs.gate.if, `always() && (${trusted})`);
  // Server credentials reach only the scan jobs.
  for (const [name, job] of Object.entries(workflow.jobs)) {
    const secrets = JSON.stringify(job).includes('secrets.');
    assert.equal(secrets, ['full-source', 'analysis'].includes(name), name);
  }
});

test('the Sonar gate rejects missing scope and skipped or failed applicable checks', () => {
  const workflow = parse(fs.readFileSync(workflowFile, 'utf8'));
  const { gate } = workflow.jobs;
  assert.equal(gate.name, 'Sonar gate');
  assert.deepEqual(gate.needs, ['changes', 'coverage', 'full-source', 'analysis']);
  assert.deepEqual(gate.steps[0].env, {
    SCOPE_RESULT: '${{ needs.changes.result }}',
    SONAR: '${{ needs.changes.outputs.sonar }}',
    COVERAGE: '${{ needs.coverage.result }}',
    FULL_SOURCE: '${{ needs.full-source.result }}',
    ANALYSIS: '${{ needs.analysis.result }}',
    PULL_REQUEST: "${{ github.event_name == 'pull_request' }}",
  });
  const script = /^node -e "(.*)"$/.exec(gate.steps[0].run)?.[1];
  assert.ok(script);
  // Scope result, sonar output, coverage, analysis: a push has no full-source job, a pull request requires it.
  for (const [SCOPE_RESULT, SONAR, COVERAGE, ANALYSIS, status] of [
    ['success', 'true', 'success', 'success', 0],
    ['success', 'false', 'skipped', 'skipped', 0],
    ['success', '', 'skipped', 'skipped', 1],
    ['failure', 'false', 'skipped', 'skipped', 1],
    ['success', 'true', 'failure', 'skipped', 1],
    ['success', 'true', 'skipped', 'skipped', 1],
    ['success', 'true', 'success', 'cancelled', 1],
    ['success', 'false', 'success', 'skipped', 1],
  ])
    for (const PULL_REQUEST of ['false', 'true']) {
      const applicable = SONAR === 'true' && PULL_REQUEST === 'true';
      for (const FULL_SOURCE of ['success', 'skipped', 'failure', 'cancelled']) {
        const required = applicable ? 'success' : 'skipped';
        const values = { SCOPE_RESULT, SONAR, COVERAGE, FULL_SOURCE, ANALYSIS, PULL_REQUEST };
        const result = spawnSync(process.execPath, ['-e', script], {
          env: { ...process.env, ...values },
          encoding: 'utf8',
        });
        assert.equal(result.status, FULL_SOURCE === required ? status : 1, JSON.stringify(values));
      }
    }
});

test('both scan jobs restore the scanner downloads and save them only when their set changed', () => {
  const workflow = parse(fs.readFileSync(workflowFile, 'utf8'));
  for (const [name, job] of scanJobs(workflow)) {
    const scan = job.steps.findIndex((step) => SCAN_ACTION.test(step.uses ?? ''));
    // The key names the scanner version (the pinned scan action) and, when saved, the downloads the cache holds.
    const prefix = `sonar-scanner-\${{ runner.os }}-${SCAN_ACTION.exec(job.steps[scan].uses)[1]}-`;
    const restore = job.steps.findIndex((step) => step.id === 'scanner-cache');
    assert.ok(restore >= 0 && restore < scan, `${name} restores before the scan`);
    assert.match(job.steps[restore].uses, /^actions\/cache\/restore@[0-9a-f]{40}$/);
    assert.equal(job.steps[restore].if, undefined, name);
    assert.deepEqual(job.steps[restore].with, { path: '~/.sonar/cache', key: prefix, 'restore-keys': prefix }, name);
    const named = job.steps.findIndex((step) => step.id === 'scanner-downloads');
    const save = job.steps.findIndex((step) => /^actions\/cache\/save@[0-9a-f]{40}$/.test(step.uses ?? ''));
    assert.ok(scan < named && named + 1 === save, `${name} names and saves the cache after the scan`);
    assert.equal(job.steps[named].if, '${{ !cancelled() }}', `${name} keeps the downloads of a failed quality gate`);
    assert.ok(
      job.steps[named].run.includes(`echo "key=${prefix.replace('${{ runner.os }}', '$RUNNER_OS')}$downloads"`),
    );
    assert.match(job.steps[named].run, /find "\$HOME\/\.sonar\/cache" -mindepth 1 -maxdepth 1 ! -name _tmp /);
    assert.equal(
      job.steps[save].if,
      "${{ !cancelled() && steps.scanner-downloads.outputs.key != '' && steps.scanner-downloads.outputs.key != steps.scanner-cache.outputs.cache-matched-key }}",
      name,
    );
    assert.deepEqual(
      job.steps[save].with,
      { path: '~/.sonar/cache', key: '${{ steps.scanner-downloads.outputs.key }}' },
      name,
    );
    assert.equal(job.steps[save].uses.split('@')[1], job.steps[restore].uses.split('@')[1], name);
    // The cache carries downloads only: no step reads credentials or the analysis result from it.
    for (const index of [restore, named, save]) assert.equal(job.steps[index].env, undefined, name);
  }
});

test('Mirage unit and browser shards and Lense coverage shards are nonempty, disjoint, and cover their actual package globs', () => {
  for (const [directory, suite] of [
    ['mirage', 'mirage'],
    ['', 'lense'],
  ]) {
    assertPartition(directory, 'test', coverageShards('unit', suite));
    assertPartition(directory, 'test:browser', coverageShards('browser', suite));
  }
  assert.ok(coverageShards('unit', 'mirage').length > 1 && coverageShards('browser', 'mirage').length > 1);
  // One c8 merge cannot hold the reports of the whole Lense unit suite.
  assert.ok(coverageShards('unit', 'lense').length > 1);
});

test('any shard count runs every file of the real package scripts exactly once, with and without weights', () => {
  for (const [directory, script] of [
    ['', 'test'],
    ['', 'test:browser'],
    ['mirage', 'test'],
    ['mirage', 'test:browser'],
  ]) {
    for (let total = 1; total <= 12; total++) assertPartition(directory, script, shardsOf(total));
    // The recorded table balances this script: most of its files have a record.
    const { files, deal } = scriptGlob(directory, script);
    const recorded = files.filter((file) => deal.weights[file.replaceAll('\\', '/')] > 0);
    assert.ok(recorded.length * 2 > files.length, `${directory || 'root'} ${script} has recorded durations`);
  }
  assert.deepEqual(Object.keys(SHARD_WEIGHTS).sort(), ['.', 'mirage']);
  for (const [file, seconds] of Object.values(SHARD_WEIGHTS).flatMap(Object.entries)) {
    assert.match(file, /^(?:test|test-browser)\/[\w.-]+\.test\.mjs$/);
    assert.ok(Number.isFinite(seconds) && seconds > 0, file);
  }
  // Invented lists: the deal is a partition for any weights, order and count, and repeats itself. Records of files
  // that no longer exist, files without a record and unusable values cost balance only.
  const files = Array.from({ length: 23 }, (_, index) => `test/file-${String(index).padStart(2, '0')}.test.mjs`);
  for (const weights of [
    {},
    { 'test/file-07.test.mjs': 40 },
    { 'test/file-07.test.mjs': 5, 'test/file-19.test.mjs': 5, 'test/file-02.test.mjs': 2.5 },
    {
      'test/removed.test.mjs': 900,
      'test/file-03.test.mjs': 0,
      'test/file-04.test.mjs': -3,
      'test/file-05.test.mjs': 'long',
    },
    {
      'test/file-11.test.mjs': Number.POSITIVE_INFINITY,
      'test/file-12.test.mjs': Number.NaN,
      'test/file-13.test.mjs': null,
    },
    Object.fromEntries(files.map((file, index) => [file, index + 1])),
    Object.fromEntries(files.map((file, index) => [file, ((index * 7) % 5) + 0.5])),
  ])
    for (const concurrency of [1, 2, 4])
      for (let total = 1; total <= files.length + 2; total++) {
        const shards = shardsOf(total).map((shard) => shardFiles(files, shard, { weights, concurrency }));
        assert.deepEqual(shards.flat().sort(), files, `${total} shards run every file once`);
        for (const shard of shards) assert.deepEqual(shard, shard.toSorted(), 'a shard keeps the given order');
        assert.deepEqual(
          shardsOf(total).map((shard) => shardFiles(files, shard, { weights, concurrency })),
          shards,
        );
      }
});

test('without weights a shard is every nth file, and Windows separators name the same weights', () => {
  const files = Array.from({ length: 11 }, (_, index) => `test/file-${String(index).padStart(2, '0')}.test.mjs`);
  for (const options of [undefined, {}, { concurrency: 4 }, { weights: {}, concurrency: 2 }])
    for (let total = 1; total <= 5; total++)
      for (const [index, shard] of shardsOf(total).entries())
        assert.deepEqual(
          shardFiles(files, shard, options),
          files.filter((_, position) => position % total === index),
          `${shard} ${JSON.stringify(options)}`,
        );
  const weights = { 'test/file-09.test.mjs': 6, 'test/file-02.test.mjs': 4, 'test/file-05.test.mjs': 3 };
  const windows = files.map((file) => file.replaceAll('/', '\\'));
  for (const shard of shardsOf(3))
    assert.deepEqual(
      shardFiles(windows, shard, { weights }).map((file) => file.replaceAll('\\', '/')),
      shardFiles(files, shard, { weights }),
    );
  // Recorded files go longest first to the lightest shard; the others then take turns, lightest shard first.
  const name = (...numbers) => numbers.map((number) => `test/file-${String(number).padStart(2, '0')}.test.mjs`);
  assert.deepEqual(shardFiles(files, '1/3', { weights }), name(3, 7, 9));
  assert.deepEqual(shardFiles(files, '2/3', { weights }), name(1, 2, 6, 10));
  assert.deepEqual(shardFiles(files, '3/3', { weights }), name(0, 4, 5, 8));
});

test('recorded durations level the shards, and a file that outlasts a share keeps its shard', () => {
  // Invented durations: one file of 800 s among 60 files of 1 to 20 s, as a script that runs four files at once.
  const files = Array.from({ length: 61 }, (_, index) => `test/file-${String(index).padStart(2, '0')}.test.mjs`);
  const weights = Object.fromEntries(files.map((file, index) => [file, index === 30 ? 800 : (index % 20) + 1]));
  const sum = (shard) => shard.reduce((total, file) => total + weights[file], 0);
  const deal = (total, concurrency) =>
    shardsOf(total).map((shard) => shardFiles(files, shard, { weights, concurrency }));
  // Three slots stay free beside the long file, so a shard that holds it is no longer than the file itself until
  // its sum passes four times its duration.
  const alone = deal(4, 4);
  assert.deepEqual(alone[0], [files[30]]);
  const rest = alone.slice(1).map(sum);
  assert.ok(Math.max(...rest) - Math.min(...rest) <= 20, `the other shards differ by at most one file: ${rest}`);
  // One file at a time the sums alone count: the long file shares nothing either, because it exceeds every share.
  assert.deepEqual(deal(4, 1)[0], [files[30]]);
  // Without the long file every shard gets the same sum within one file, for any count.
  const even = files.filter((_, index) => index !== 30);
  for (let total = 2; total <= 8; total++) {
    const sums = shardsOf(total).map((shard) => sum(shardFiles(even, shard, { weights, concurrency: 4 })));
    assert.ok(Math.max(...sums) - Math.min(...sums) <= 20, `${total} level shards: ${sums}`);
  }
  // The two longest files never share a shard, whatever their names: by sorted index both could.
  const pair = { ...weights, [files[30]]: 20, [files[58]]: 300, [files[59]]: 200 };
  for (let total = 2; total <= 6; total++) {
    const holders = [files[58], files[59]].map((file) =>
      shardsOf(total).findIndex((shard) => shardFiles(files, shard, { weights: pair, concurrency: 2 }).includes(file)),
    );
    assert.notEqual(holders[0], holders[1], `${total} shards`);
  }
});

test('files without a record that are neighbours by name go to different shards', () => {
  // A long file was split into parts after the last measurement: the parts have no record, the old file still has.
  const parts = Array.from({ length: 7 }, (_, index) => `test/parity-replay-${index + 1}.test.mjs`);
  const others = Array.from({ length: 40 }, (_, index) => `test/file-${String(index).padStart(2, '0')}.test.mjs`);
  const files = [...others, ...parts, 'test/zone.test.mjs'].sort();
  const weights = {
    'test/parity-replay.test.mjs': 800,
    ...Object.fromEntries(others.map((file, index) => [file, index === 0 ? 300 : (index % 9) + 1])),
  };
  for (const concurrency of [1, 2, 4])
    for (let total = 2; total <= 9; total++) {
      const holder = (file) =>
        shardsOf(total).findIndex((shard) => shardFiles(files, shard, { weights, concurrency }).includes(file));
      const holders = parts.map(holder);
      for (const [index, shard] of holders.entries())
        if (index) assert.notEqual(shard, holders[index - 1], `${total} shards: parts ${index} and ${index + 1}`);
      assert.equal(new Set(holders).size, Math.min(total, parts.length), `${total} shards spread the parts`);
    }
});

test('the hosted, coverage and local shards of the real suites are level by the recorded durations', () => {
  for (const [directory, suite] of [
    ['', 'lense'],
    ['mirage', 'mirage'],
  ])
    for (const [kind, script] of [
      ['unit', 'test'],
      ['browser', 'test:browser'],
    ]) {
      const { files, deal } = scriptGlob(directory, script);
      const seconds = (file) => deal.weights[file.replaceAll('\\', '/')] ?? 0;
      const targets =
        kind === 'unit'
          ? ['local', 'ubuntu-26.04', 'windows-2025', 'coverage']
          : ['ubuntu-26.04/chromium', 'windows-2025/chromium', 'windows-2025/msedge', 'coverage'];
      for (const target of targets) {
        const lanes = ciLanes(kind, [suite], target);
        if (lanes.length === 1) continue;
        const shards = lanes.map(({ shard }) => shardFiles(files, shard, deal));
        // What the deal levels: the summed seconds, or for a shard with one long file that file on all slots.
        const loads = shards.map((shard) =>
          Math.max(
            shard.reduce((sum, file) => sum + seconds(file), 0),
            deal.concurrency * Math.max(...shard.map(seconds)),
          ),
        );
        const longest = Math.max(...files.map(seconds));
        const floor = Math.max(
          files.reduce((sum, file) => sum + seconds(file), 0) / lanes.length,
          deal.concurrency * longest,
        );
        assert.ok(
          Math.max(...loads) <= floor + longest,
          `${suite} ${kind} on ${target}: ${loads.map(Math.round)} against ${Math.round(floor)}`,
        );
        const counts = shards.map((shard) => shard.filter((file) => !seconds(file)).length);
        assert.ok(Math.max(...counts) - Math.min(...counts) <= 1, 'files without a record are spread evenly');
      }
    }
});

/**
 * A copy of the CI script in a folder of its own with marker tests as its Mirage unit files. `lane(shard)` runs the real
 * verify lane of that shard there; each marker test adds its label to the file `marker`.
 */
function mirageLaneFixture(t) {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-mirage-shard-fixture-'));
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  for (const directory of [
    'scripts',
    '.github/scripts',
    'mirage/test',
    'mirage/test-volume',
    'mirage/test-sdk/toolkit-client',
    'mirage/test-sdk/tds/node_modules/tedious/lib',
  ])
    fs.mkdirSync(path.join(fixtureRoot, directory), { recursive: true });
  for (const file of [
    'scripts/ci.mjs',
    'scripts/ensure-dependencies.mjs',
    'scripts/verified-download.mjs',
    'scripts/ci-workspace-lease.mjs',
    'scripts/npm-cli.mjs',
    'scripts/locked-install.mjs',
    'scripts/smoke-process.mjs',
    'scripts/work-folders.mjs',
    'scripts/release-version.mjs',
    'scripts/script-help.mjs',
    '.github/scripts/change-scope.mjs',
    // The lense leaves scripts/ci.mjs imports.
    'lense/process-identity.mjs',
    'lense/child-output.cjs',
    'lense/child-output.mjs',
    'lense/process-tree.mjs',
    'lense/child-groups.mjs',
    'lense/code-app-dev-stop.mjs',
    'lense/signal-forwarding.mjs',
    'lense/cli-contract.mjs',
    'lense/cli-options.mjs',
    'lense/entry-point.mjs',
  ]) {
    fs.mkdirSync(path.dirname(path.join(fixtureRoot, file)), { recursive: true });
    fs.copyFileSync(path.join(root, file), path.join(fixtureRoot, file));
  }
  fs.copyFileSync(path.join(root, 'global.json'), path.join(fixtureRoot, 'global.json'));
  fs.writeFileSync(
    path.join(fixtureRoot, 'mirage/package.json'),
    JSON.stringify({ scripts: { test: 'node --test ./test/*.test.mjs' } }),
  );
  fs.writeFileSync(path.join(fixtureRoot, 'mirage/test-sdk/tds/node_modules/tedious/lib/tedious.js'), '');
  const marker = path.join(fixtureRoot, 'markers.txt');
  const markerTestSource = String.raw`import test from 'node:test';
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const label = readFileSync(fileURLToPath(new URL(import.meta.url + '.name')), 'utf8');
test(label, () => appendFileSync(process.env.MARKER, label + '\n'));
`;
  const markerFixtures = [
    ['mirage/test/ordinary-a.test.mjs', 'ordinary-a'],
    ['mirage/test/ordinary-b.test.mjs', 'ordinary-b'],
    ['mirage/test/ordinary-c.test.mjs', 'ordinary-c'],
    ['mirage/test-volume/write-volume.test.mjs', 'volume-extra'],
    ['mirage/test-sdk/toolkit-client/gate.test.mjs', 'toolkit-extra'],
  ];
  for (const [relative, label] of markerFixtures) {
    const fixtureFile = path.join(fixtureRoot, relative);
    fs.writeFileSync(fixtureFile, markerTestSource);
    fs.writeFileSync(`${fixtureFile}.name`, label, 'utf8');
  }
  const entry = path.join(fixtureRoot, 'run-lane.mjs');
  fs.writeFileSync(
    entry,
    `import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const originalSpawnSync = childProcess.spawnSync;
childProcess.spawnSync = (command, args, options) => command === 'dotnet' && args?.[0] === '--version'
  ? { status: 0, stdout: '11.0.100\\n', stderr: '', pid: process.pid }
  : originalSpawnSync(command, args, options);
syncBuiltinESMExports();
Object.defineProperty(process, 'platform', { value: 'linux' });
const { verifyLane } = await import('./scripts/ci.mjs');
verifyLane('mirage', { unit: true, browser: false, shard: process.argv[2] });
`,
  );
  const recorded = () => fs.readFileSync(marker, 'utf8').trim().split(/\r?\n/).sort();
  const lane = (shard) => {
    const env = { ...process.env, MARKER: marker };
    delete env.NODE_TEST_CONTEXT;
    // The lane names the ecosystem fixtures to its test processes itself.
    delete env.PAQ_TEST_ECOSYSTEM_FIXTURES;
    return spawnSync(process.execPath, [entry, shard], {
      cwd: fixtureRoot,
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: CLI_HANG_GUARD_MS,
    });
  };
  return { fixtureRoot, marker, recorded, lane };
}

test('the real Mirage verify lane executes volume and toolkit files once, beside the last shard', (t) => {
  const { recorded, lane } = mirageLaneFixture(t);
  for (const shard of ['1/3', '2/3', '3/3']) {
    const result = lane(shard);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    // The first shards hold the heavy files and any remainder, so the extra files wait for the last one.
    if (shard !== '3/3')
      assert.ok(
        recorded().every((label) => label.startsWith('ordinary-')),
        shard,
      );
  }
  assert.deepEqual(recorded(), ['ordinary-a', 'ordinary-b', 'ordinary-c', 'toolkit-extra', 'volume-extra'].sort());
  assert.deepEqual(ciModule.mirageUnitExtraCommands('1/1'), ciModule.mirageUnitExtraCommands());
  for (const shard of ['1/2', '1/7', '6/7', '1/10', '1/11'])
    assert.deepEqual(ciModule.mirageUnitExtraCommands(shard), [], shard);
  for (const shard of ['2/2', '7/7', '10/10', '11/11'])
    assert.deepEqual(ciModule.mirageUnitExtraCommands(shard), ciModule.mirageUnitExtraCommands(), shard);
});

// mirage/test/short-key-fixtures.test.mjs asserts what the pinned copies hold and skips every check without
// PAQ_TEST_ECOSYSTEM_FIXTURES: a lane that started without the copies, or did not name them, would pass without them.
test('the Mirage unit shard with the ecosystem import checks refuses to run without the pinned copies and names them to its tests', (t) => {
  const { fixtureRoot, marker, lane } = mirageLaneFixture(t);
  fs.writeFileSync(
    path.join(fixtureRoot, 'mirage/test/short-key-fixtures.test.mjs'),
    `import test from 'node:test';
import { appendFileSync } from 'node:fs';
test('ecosystem', () => appendFileSync(process.env.MARKER, 'ecosystem=' + (process.env.PAQ_TEST_ECOSYSTEM_FIXTURES ?? '') + '\\n'));
`,
  );
  const named = () =>
    fs.existsSync(marker)
      ? fs
          .readFileSync(marker, 'utf8')
          .split(/\r?\n/)
          .filter((line) => line.startsWith('ecosystem='))
          .map((line) => line.slice('ecosystem='.length))
      : [];
  const shards = ['1/3', '2/3', '3/3'];
  const results = shards.map((shard) => lane(shard));
  const refused = shards.filter((shard, index) => results[index].status !== 0);
  assert.equal(refused.length, 1, results.map((result) => result.stderr || result.stdout).join('\n'));
  assert.match(
    results[shards.indexOf(refused[0])].stderr,
    /Incomplete CI validation: public ecosystem fixtures missing; use npm run ci:prepare\./,
  );
  assert.deepEqual(named(), [], 'no shard runs the import checks without the pinned copies');
  const prepared = path.join(fixtureRoot, '.paqvilo/ci/ecosystem');
  for (const member of ciModule.ecosystemMembers()) fs.mkdirSync(path.join(prepared, member), { recursive: true });
  const result = lane(refused[0]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.deepEqual(
    named().map((folder) => fs.realpathSync.native(folder)),
    [fs.realpathSync.native(prepared)],
  );
});

test('the weight table is recorded in one canonical form and a measurement only adds to it', async () => {
  const { recordWeights } = await import(pathToFileURL(path.join(root, 'scripts/shard-weights.mjs')));
  const text = fs.readFileSync(path.join(root, 'scripts/shard-weights.json'), 'utf8');
  assert.equal(`${JSON.stringify(recordWeights(JSON.parse(text), '', {}), null, 2)}\n`, text);
  const table = { mirage: { 'test/kept.test.mjs': 3 }, '.': { 'test/b.test.mjs': 9, 'test-browser/c.test.mjs': 4 } };
  const partial = recordWeights(table, '', { 'test\\a.test.mjs': 1.26, 'test/b.test.mjs': 0.001 });
  assert.deepEqual(partial, {
    '.': { 'test-browser/c.test.mjs': 4, 'test/a.test.mjs': 1.3, 'test/b.test.mjs': 0.1 },
    mirage: { 'test/kept.test.mjs': 3 },
  });
  assert.deepEqual(Object.keys(partial['.']), ['test-browser/c.test.mjs', 'test/a.test.mjs', 'test/b.test.mjs']);
  // A run of the whole script drops the records of files its folder no longer has, and only those.
  const whole = recordWeights(table, '', { 'test/a.test.mjs': 2 }, ['test\\a.test.mjs', 'test\\new.test.mjs']);
  assert.deepEqual(whole['.'], { 'test-browser/c.test.mjs': 4, 'test/a.test.mjs': 2 });
  assert.deepEqual(whole.mirage, table.mirage);
  assert.deepEqual(table['.'], { 'test/b.test.mjs': 9, 'test-browser/c.test.mjs': 4 }, 'the input is not changed');
});

test('the weight recorder measures a file of the real script and keeps every other record', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-shard-weights-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const table = path.join(directory, 'table.json');
  fs.writeFileSync(table, JSON.stringify({ mirage: { 'test/kept.test.mjs': 3 }, '.': { 'test/gone.test.mjs': 9 } }));
  const run = (...args) =>
    spawnSync(process.execPath, [path.join(root, 'scripts/shard-weights.mjs'), ...args], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      timeout: CLI_HANG_GUARD_MS,
    });
  const measured = run('--suite', 'lense', '--unit', '--only', 'test/entry-point.test.mjs', '--table', table);
  assert.equal(measured.status, 0, measured.stderr);
  const written = JSON.parse(fs.readFileSync(table, 'utf8'));
  assert.deepEqual(Object.keys(written['.']), ['test/entry-point.test.mjs', 'test/gone.test.mjs']);
  assert.ok(written['.']['test/entry-point.test.mjs'] >= 0.1);
  assert.equal(written['.']['test/gone.test.mjs'], 9, 'a partial run cannot tell which records are stale');
  assert.deepEqual(written.mirage, { 'test/kept.test.mjs': 3 });
  for (const args of [
    ['--suite', 'lense'],
    ['--suite', 'examples', '--unit'],
    ['--suite', 'lense', '--unit', '--jobs', '0'],
  ]) {
    const refused = run(...args, '--table', table);
    assert.equal(refused.status, 1, args.join(' '));
    assert.equal(refused.stderr.trim().split('\n').length, 1, refused.stderr);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(table, 'utf8')), written, 'a refused run writes nothing');
  const help = run('--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage: node scripts\/shard-weights\.mjs --suite/);
});

// An invented toolkit checkout: the base commit, a head that changes an analysed source, and the Sonar workflow.
function pushedBranchFixture(t) {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-sonar-push-'));
  t.after(() => fs.rmSync(checkout, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(checkout, 'absent-gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of Object.keys(env)) if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE)$/.test(key)) delete env[key];
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: checkout, env, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(checkout, file)), { recursive: true });
    fs.writeFileSync(path.join(checkout, file), content);
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'invented@example.test');
  git('config', 'user.name', 'Invented');
  git('config', 'commit.gpgsign', 'false');
  write('package.json', JSON.stringify({ name: 'invented-toolkit', version: '1.0.0', type: 'module' }));
  write(
    '.github/workflows/sonarqube.yml',
    'on:\n  push:\n    branches:\n      - main\n      - release-line\n  pull_request:\n    branches:\n      - main\n    types:\n      - opened\n',
  );
  git('add', '.');
  git('commit', '-qm', 'test: base');
  const base = git('rev-parse', 'HEAD');
  git('checkout', '-q', '-b', 'release-line');
  write('lense/runtime.mjs', 'export const value = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'test: analysed source');
  const head = git('rev-parse', 'HEAD');
  const repository = 'invented/toolkit';
  const pushEnv = {
    GITHUB_REPOSITORY: repository,
    GITHUB_REF: 'refs/heads/release-line',
    GITHUB_REF_NAME: 'release-line',
    GITHUB_SHA: head,
    GITHUB_ACTOR: 'invented-maintainer',
  };
  const pull = (changes = {}) => ({
    number: 7,
    state: 'open',
    mergeable: true,
    head: { ref: 'release-line', sha: head, repo: { full_name: repository } },
    base: { ref: 'main', sha: base },
    ...changes,
  });
  const event = { before: base, repository: { default_branch: 'main' } };
  // A pull request run of the workflow for the pushed head, and the jobs of a run that analysed.
  const pullRequestRun = (changes = {}) => ({
    id: 41,
    path: '.github/workflows/sonarqube.yml',
    event: 'pull_request',
    head_sha: head,
    head_branch: 'release-line',
    head_repository: { full_name: repository },
    status: 'completed',
    conclusion: 'success',
    ...changes,
  });
  const runsOf = (...runs) => ({ total_count: runs.length, workflow_runs: runs });
  const job = (name, changes = {}) => ({
    name,
    head_sha: head,
    status: 'completed',
    conclusion: 'success',
    ...changes,
  });
  const analysedJobs = (changes = {}) => ({
    jobs: ['Sonar analysis scope', 'Coverage (lense, unit 1/2)', ...PULL_REQUEST_ANALYSIS_JOBS].map((name) =>
      job(name, changes[name]),
    ),
  });
  const runsPath = `/repos/${repository}/actions/workflows/sonarqube.yml/runs?event=pull_request&head_sha=${head}&per_page=100`;
  const jobsPath = (id) => `/repos/${repository}/actions/runs/${id}/jobs?filter=latest&per_page=100`;
  return {
    checkout,
    env,
    base,
    head,
    repository,
    pushEnv,
    pull,
    event,
    pullRequestRun,
    runsOf,
    job,
    analysedJobs,
    runsPath,
    jobsPath,
  };
}

test('the pull request bases are read from the workflow text as its parser reads them', () => {
  for (const name of ['sonarqube', 'ci', 'security']) {
    const text = fs.readFileSync(path.join(root, `.github/workflows/${name}.yml`), 'utf8');
    const branches = parse(text).on.pull_request.branches.map(String);
    assert.ok(branches.includes('main'), name);
    assert.deepEqual(pullRequestBases(text), branches, name);
  }
  const text = [
    'on:',
    '  push:',
    '    branches:',
    '      - pushed-only',
    '  pull_request:',
    '    types:',
    '      - opened',
    '    branches:',
    '      # A comment between the entries.',
    "      - 'quoted'",
    '      - "1.0"',
    '      - plain/name',
    '    paths:',
    '      - not-a-branch',
    '  workflow_dispatch:',
    'jobs:',
    '  pull_request:',
    '    branches:',
    '      - not-a-trigger',
  ].join('\r\n');
  assert.deepEqual(pullRequestBases(text), ['quoted', '1.0', 'plain/name']);
  assert.deepEqual(pullRequestBases(text), parse(text).on.pull_request.branches);
  assert.deepEqual(pullRequestBases('on:\n  push:\n    branches:\n      - main\n'), []);
});

test('a push run expects the analysis of an open pull request only when that pull request analyses the commit', async (t) => {
  const { checkout, base, head, repository, pushEnv, pull, event } = pushedBranchFixture(t);
  const asked = [];
  const answer = async (detail, { env = pushEnv, eventName = 'push', listed = [detail], payload = event } = {}) => {
    asked.length = 0;
    let pauses = 0;
    const details = Array.isArray(detail) ? [...detail] : null;
    const number = await analysingPullRequest({
      event: payload,
      eventName,
      env,
      root: checkout,
      request: async (pathname) => {
        asked.push(pathname);
        if (pathname.includes('/pulls?')) return listed.flat();
        return details ? (details.length > 1 ? details.shift() : details[0]) : detail;
      },
      pause: async () => {
        pauses += 1;
      },
    });
    return { number, pauses, asked: [...asked] };
  };
  const analysed = await answer(pull());
  assert.equal(analysed.number, 7);
  assert.deepEqual(analysed.asked, [
    `/repos/${repository}/pulls?state=open&head=invented%3Arelease-line&per_page=100`,
    `/repos/${repository}/pulls/7`,
  ]);
  // GitHub decides mergeability after the push: an undecided answer is asked again, and never counts as a yes.
  const late = await answer([pull({ mergeable: null }), pull({ mergeable: null }), pull()]);
  assert.deepEqual([late.number, late.pauses], [7, 2]);
  const undecided = await answer(pull({ mergeable: null }));
  assert.deepEqual([undecided.number, undecided.pauses, undecided.asked.length], [undefined, 5, 7]);
  // No pull request run starts, or it analyses nothing: the push run keeps its analysis.
  for (const [reason, detail] of [
    ['merge conflicts', pull({ mergeable: false })],
    ['closed meanwhile', pull({ state: 'closed' })],
    ['a newer head', pull({ head: { ref: 'release-line', sha: base, repo: { full_name: repository } } })],
    ['a fork', pull({ head: { ref: 'release-line', sha: head, repo: { full_name: 'other/toolkit' } } })],
    ['another head branch', pull({ head: { ref: 'other', sha: head, repo: { full_name: repository } } })],
    ['a base the workflow does not analyse', pull({ base: { ref: 'release-line', sha: base } })],
    ['no analysed change against its base', pull({ base: { ref: 'main', sha: head } })],
  ])
    assert.equal((await answer(detail)).number, undefined, reason);
  assert.equal((await answer(pull(), { listed: [] })).number, undefined, 'no open pull request');
  // Nothing is asked where the answer cannot matter.
  for (const [reason, options] of [
    ['a pull request event', { eventName: 'pull_request' }],
    ['the default branch', { env: { ...pushEnv, GITHUB_REF: 'refs/heads/main', GITHUB_REF_NAME: 'main' } }],
    ['a renamed default branch', { payload: { ...event, repository: { default_branch: 'release-line' } } }],
    ['a tag', { env: { ...pushEnv, GITHUB_REF: 'refs/tags/release-line' } }],
    ['a Dependabot push', { env: { ...pushEnv, GITHUB_ACTOR: 'dependabot[bot]' } }],
    ['no commit', { env: { ...pushEnv, GITHUB_SHA: '' } }],
  ]) {
    const result = await answer(pull(), options);
    assert.deepEqual([result.number, result.asked], [undefined, []], reason);
  }
  await assert.rejects(
    analysingPullRequest({
      event,
      eventName: 'push',
      env: pushEnv,
      root: checkout,
      request: async () => {
        throw new Error('GitHub answered HTTP 502');
      },
    }),
    /HTTP 502/,
  );
});

test('the scope step skips a repeated push analysis, and any doubt or failure keeps it', async (t) => {
  const fixture = pushedBranchFixture(t);
  const { checkout, env: gitEnv, head, repository, pushEnv, pull, event } = fixture;
  const { pullRequestRun, runsOf, analysedJobs, runsPath, jobsPath } = fixture;
  const token = 'invented-read-token';
  const seen = [];
  let respond;
  const server = http.createServer((request, response) => {
    seen.push({ url: request.url, authorization: request.headers.authorization });
    respond(request, response);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const json = (response, body, status = 200) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  };
  const eventFile = path.join(checkout, 'event.json');
  fs.writeFileSync(eventFile, JSON.stringify(event));
  const run = async (extra) => {
    seen.length = 0;
    const output = path.join(checkout, 'output.txt');
    fs.writeFileSync(output, '');
    const env = {
      ...gitEnv,
      ...pushEnv,
      GITHUB_EVENT_NAME: 'push',
      GITHUB_EVENT_PATH: eventFile,
      GITHUB_OUTPUT: output,
      GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
      ...extra,
    };
    delete env.NODE_TEST_CONTEXT;
    const result = await new Promise((resolve) => {
      execFile(
        process.execPath,
        [path.join(root, '.github/scripts/change-scope.mjs')],
        { cwd: checkout, env, encoding: 'utf8', windowsHide: true, timeout: CLI_HANG_GUARD_MS },
        (error, stdout, stderr) => resolve({ status: error ? (error.code ?? 1) : 0, stdout, stderr }),
      );
    });
    const sonar = /^sonar=(.*)$/m.exec(fs.readFileSync(output, 'utf8'))?.[1];
    if (result.status === 0)
      assert.equal(String(JSON.parse(result.stdout).sonar), sonar, 'the printed scope is the written one');
    assert.ok(
      !`${result.stdout}${result.stderr}${fs.readFileSync(output, 'utf8')}`.includes(token),
      'no token in output',
    );
    return { status: result.status, sonar, stderr: result.stderr, requests: [...seen] };
  };
  // The stand-in answers the open pull request, and the pull request runs of the workflow and their jobs.
  const github = (runs, jobs = analysedJobs()) => {
    respond = (request, response) => {
      if (request.url.includes('/pulls?')) return json(response, [pull()]);
      if (request.url.includes('/pulls/')) return json(response, pull());
      if (request.url.includes('/jobs?')) return json(response, jobs);
      return json(response, runsOf(...runs));
    };
  };
  const pulls = [
    `/repos/${repository}/pulls?state=open&head=invented%3Arelease-line&per_page=100`,
    `/repos/${repository}/pulls/7`,
  ];
  const link = 'https://github.invalid/invented/toolkit/actions/runs/41';
  const pushed = { OPEN_PULL_REQUESTS_TOKEN: token, GITHUB_SERVER_URL: 'https://github.invalid' };
  // The pull request run analysed the commit and passed: this run repeats nothing, and says which run it relies on.
  github([pullRequestRun()]);
  const skipped = await run(pushed);
  assert.deepEqual([skipped.status, skipped.sonar], [0, 'false']);
  assert.ok(skipped.stderr.includes(`${link} analysed this commit and its branch and passed`), skipped.stderr);
  assert.deepEqual(
    skipped.requests.map((request) => request.url),
    [...pulls, runsPath, jobsPath(41)],
  );
  assert.ok(skipped.requests.every((request) => request.authorization === `Bearer ${token}`));
  // Its analysis failed: the step fails, so the gate of this run cannot pass, and nothing is written.
  for (const conclusion of ['failure', 'timed_out']) {
    github([pullRequestRun({ conclusion })]);
    const failed = await run(pushed);
    assert.deepEqual([failed.status, failed.sonar], [1, undefined], conclusion);
    assert.ok(failed.stderr.includes(`The pull request run ${link} analysed this commit and did not pass.`));
  }
  // It was cancelled, or it had nothing to analyse: an open pull request alone is no analysis, and this run analyses.
  for (const [reason, runs, jobs] of [
    ['cancelled', [pullRequestRun({ conclusion: 'cancelled' })]],
    ['skipped', [pullRequestRun({ conclusion: 'skipped' })]],
    [
      'scans skipped',
      [pullRequestRun()],
      analysedJobs({ 'Sonar gate': {}, [PULL_REQUEST_ANALYSIS_JOBS[0]]: { conclusion: 'skipped' } }),
    ],
    [
      'cancelled, beside a run for a fork that passed',
      [
        pullRequestRun({ id: 40, conclusion: 'cancelled' }),
        pullRequestRun({ head_repository: { full_name: 'other/toolkit' } }),
      ],
    ],
  ]) {
    github(runs, jobs);
    const analysed = await run(pushed);
    assert.deepEqual([analysed.status, analysed.sonar], [0, 'true'], reason);
    assert.match(analysed.stderr, /No pull request run analysed this commit; this run analyses it\./, reason);
  }
  // Without the token (every other workflow and event) the script asks nothing and analyses.
  github([pullRequestRun()]);
  const untouched = await run({});
  assert.deepEqual([untouched.sonar, untouched.requests, untouched.stderr], ['true', [], '']);
  respond = (request, response) => json(response, []);
  const none = await run(pushed);
  assert.deepEqual([none.sonar, none.requests.length], ['true', 1], 'no open pull request: no run is asked for');
  respond = (request, response) => json(response, { message: 'invented outage' }, 503);
  const failed = await run(pushed);
  assert.deepEqual([failed.status, failed.sonar], [0, 'true']);
  assert.match(
    failed.stderr,
    /Could not learn whether a pull request run analyses this commit: GitHub answered HTTP 503\. This run analyses it\./,
  );
  respond = (request, response) => response.end('not json');
  assert.equal((await run(pushed)).sonar, 'true', 'an unreadable answer');
  // The default branch is analysed by its own push run even when a pull request has it as head.
  github([pullRequestRun()]);
  const main = await run({ ...pushed, GITHUB_REF: 'refs/heads/main', GITHUB_REF_NAME: 'main' });
  assert.deepEqual([main.sonar, main.requests], ['true', []]);
  assert.equal(head.length, 40);
});

test('only a pull request run that ended and analysed exactly the pushed head counts as its analysis', async (t) => {
  const { head, base, repository, pullRequestRun, runsOf, job, analysedJobs, runsPath, jobsPath } =
    pushedBranchFixture(t);
  const asked = [];
  const state = async (runs, jobs = analysedJobs()) => {
    asked.length = 0;
    return pullRequestAnalysis({
      repository,
      branch: 'release-line',
      sha: head,
      request: async (pathname) => {
        asked.push(pathname);
        if (pathname === runsPath) return Array.isArray(runs) ? runsOf(...runs) : runs;
        return typeof jobs === 'function' ? jobs(pathname) : jobs;
      },
    });
  };
  // No pull request run.
  assert.deepEqual(await state([]), { state: 'none', absent: true });
  assert.deepEqual(asked, [runsPath]);
  // Successful: the run ended, and both scans and the gate succeeded for this head.
  assert.deepEqual(await state([pullRequestRun()]), { state: 'passed', run: 41 });
  assert.deepEqual(asked, [runsPath, jobsPath(41)]);
  // Queued, waiting or in progress, which a run that is being run again also is.
  for (const status of ['queued', 'requested', 'waiting', 'pending', 'in_progress'])
    assert.deepEqual(
      await state([pullRequestRun({ status, conclusion: null })]),
      { state: 'running', run: 41 },
      status,
    );
  assert.deepEqual(await state([pullRequestRun({ status: 'in_progress', conclusion: null, run_attempt: 2 })]), {
    state: 'running',
    run: 41,
  });
  // Failed.
  for (const conclusion of ['failure', 'timed_out', 'startup_failure'])
    assert.deepEqual(await state([pullRequestRun({ conclusion })]), { state: 'failed', run: 41 }, conclusion);
  // Cancelled or superseded, or skipped as the runs of Dependabot pull requests are: never an analysis.
  for (const conclusion of ['cancelled', 'skipped', 'stale', 'neutral', 'action_required', null])
    assert.deepEqual(
      await state([pullRequestRun({ conclusion })]),
      { state: 'none', absent: false },
      String(conclusion),
    );
  assert.deepEqual(asked, [runsPath], 'a run that did not succeed is not asked for its jobs');
  // A successful run that analysed nothing, or whose jobs do not show one analysis of this head.
  const [fullSource, newCode, gate] = PULL_REQUEST_ANALYSIS_JOBS;
  for (const [reason, jobs] of [
    [
      'nothing to analyse',
      analysedJobs({ [fullSource]: { conclusion: 'skipped' }, [newCode]: { conclusion: 'skipped' } }),
    ],
    ['no full-source analysis', analysedJobs({ [fullSource]: { conclusion: 'skipped' } })],
    ['a failed new-code analysis', analysedJobs({ [newCode]: { conclusion: 'failure' } })],
    ['a gate that has not ended', analysedJobs({ [gate]: { status: 'in_progress', conclusion: null } })],
    ['a cancelled gate', analysedJobs({ [gate]: { conclusion: 'cancelled' } })],
    ['jobs of another commit', analysedJobs({ [fullSource]: { head_sha: base } })],
    ['a job listed twice', { jobs: [...analysedJobs().jobs, job(gate)] }],
    ['a job that is missing', { jobs: analysedJobs().jobs.filter((listed) => listed.name !== gate) }],
    ['no jobs', { jobs: [] }],
  ])
    assert.deepEqual(await state([pullRequestRun()], jobs), { state: 'none', absent: false }, reason);
  // Runs that are not the pull request run of this head of this branch of this repository: a fork, another branch,
  // another commit, the push run of this workflow, another workflow.
  for (const [reason, changes] of [
    ['a fork', { head_repository: { full_name: 'other/toolkit' } }],
    ['no head repository', { head_repository: null }],
    ['another branch', { head_branch: 'other' }],
    ['another commit', { head_sha: base }],
    ['a push run', { event: 'push' }],
    ['another workflow', { path: '.github/workflows/ci.yml' }],
    ['no run id', { id: undefined }],
  ])
    assert.deepEqual(await state([pullRequestRun(changes)]), { state: 'none', absent: true }, reason);
  assert.deepEqual(asked, [runsPath]);
  // Several runs for the head (a second pull request from the branch, a run that replaced a cancelled one): one that
  // passed is the analysis, else one that has not ended is waited for, else a failure counts, else nothing does.
  const cancelled = pullRequestRun({ id: 40, conclusion: 'cancelled' });
  const failed = pullRequestRun({ id: 42, conclusion: 'failure' });
  const queued = pullRequestRun({ id: 43, status: 'queued', conclusion: null });
  const passed = pullRequestRun({ id: 44 });
  const nothing = pullRequestRun({ id: 45 });
  const jobsOf = (pathname) => (pathname === jobsPath(44) ? analysedJobs() : { jobs: [] });
  assert.deepEqual(await state([cancelled, failed, queued, passed], jobsOf), { state: 'passed', run: 44 });
  assert.deepEqual(await state([passed, failed], jobsOf), { state: 'passed', run: 44 });
  assert.deepEqual(await state([cancelled, failed, queued, nothing], jobsOf), { state: 'running', run: 43 });
  assert.deepEqual(await state([queued, failed], jobsOf), { state: 'running', run: 43 });
  assert.deepEqual(await state([cancelled, nothing, failed], jobsOf), { state: 'failed', run: 42 });
  assert.deepEqual(await state([cancelled, nothing], jobsOf), { state: 'none', absent: false });
  // An answer that may leave a run out is no answer.
  for (const listed of [{ total_count: 2, workflow_runs: [pullRequestRun()] }, { workflow_runs: [] }, {}, null, 'none'])
    await assert.rejects(state(listed), /did not list every pull request run/);
  await assert.rejects(state([pullRequestRun()], {}), /did not list the jobs/);
  // The names are those of the workflow's own jobs.
  const { jobs } = parse(fs.readFileSync(workflowFile, 'utf8'));
  assert.deepEqual(PULL_REQUEST_ANALYSIS_JOBS, [jobs['full-source'].name, jobs.analysis.name, jobs.gate.name]);
});

test('a push run waits for the pull request run of its commit and takes no cancelled or missing run for an analysis', async (t) => {
  const { head, repository, pullRequestRun, runsOf, analysedJobs, runsPath } = pushedBranchFixture(t);
  const queued = (id = 41) => pullRequestRun({ id, status: 'queued', conclusion: null });
  const running = (id = 41) => pullRequestRun({ id, status: 'in_progress', conclusion: null });
  const outage = new Error('GitHub answered HTTP 502');
  // Each poll takes the next answer; the last answer repeats.
  const wait = async (answers, options = {}) => {
    const left = [...answers];
    const followed = [];
    let pauses = 0;
    const result = await awaitedPullRequestAnalysis({
      repository,
      branch: 'release-line',
      sha: head,
      request: async (pathname) => {
        if (pathname !== runsPath) return analysedJobs();
        const answer = left.length > 1 ? left.shift() : left[0];
        if (answer instanceof Error) throw answer;
        return runsOf(...answer);
      },
      pause: async () => {
        pauses += 1;
      },
      running: (run) => followed.push(run),
      ...options,
    });
    return { ...result, pauses, followed };
  };
  // The run starts some time after the push, waits, runs and passes.
  assert.deepEqual(await wait([[], [], [queued()], [queued()], [running()], [pullRequestRun()]]), {
    state: 'passed',
    run: 41,
    pauses: 5,
    followed: [41],
  });
  assert.deepEqual(await wait([[pullRequestRun()]]), { state: 'passed', run: 41, pauses: 0, followed: [] });
  // It fails: that is the result.
  assert.deepEqual(await wait([[queued()], [running()], [pullRequestRun({ conclusion: 'failure' })]]), {
    state: 'failed',
    run: 41,
    pauses: 2,
    followed: [41],
  });
  // A failed run that is run again is waited for, and its new result counts.
  assert.deepEqual(
    await wait([
      [pullRequestRun({ status: 'in_progress', conclusion: null, run_attempt: 2 })],
      [pullRequestRun({ run_attempt: 2 })],
    ]),
    {
      state: 'passed',
      run: 41,
      pauses: 1,
      followed: [41],
    },
  );
  // No run ever starts: after the polls a run has to appear in, this run analyses.
  assert.deepEqual(await wait([[]], { appears: 4 }), { state: 'none', pauses: 3, followed: [] });
  assert.deepEqual(await wait([[]], { appears: 1 }), { state: 'none', pauses: 0, followed: [] });
  // It is cancelled while it waits (a newer run of its group replaced it), or it is gone: no further waiting.
  const cancelled = pullRequestRun({ conclusion: 'cancelled' });
  assert.deepEqual(await wait([[queued()], [queued()], [cancelled]]), { state: 'none', pauses: 2, followed: [41] });
  assert.deepEqual(await wait([[queued()], []]), { state: 'none', pauses: 1, followed: [41] });
  assert.deepEqual(await wait([[cancelled]]), { state: 'none', pauses: 0, followed: [] });
  // A second pull request from the branch replaced the pending run with its own run for the same head: that one is
  // followed, and what it finds is the analysis.
  assert.deepEqual(await wait([[queued()], [cancelled, queued(42)], [cancelled, pullRequestRun({ id: 42 })]]), {
    state: 'passed',
    run: 42,
    pauses: 2,
    followed: [41, 42],
  });
  // A run that has nothing to analyse ends successfully with its scans skipped.
  const skippedScans = async (pathname) =>
    pathname === runsPath
      ? runsOf(pullRequestRun())
      : analysedJobs(
          Object.fromEntries(PULL_REQUEST_ANALYSIS_JOBS.slice(0, 2).map((name) => [name, { conclusion: 'skipped' }])),
        );
  assert.deepEqual(
    await awaitedPullRequestAnalysis({ repository, branch: 'release-line', sha: head, request: skippedScans }),
    { state: 'none' },
  );
  // A run that has not ended when the wait is over is neither a pass nor a reason to analyse a second time.
  assert.deepEqual(await wait([[queued()], [running()]], { ends: 6 }), {
    state: 'unfinished',
    run: 41,
    pauses: 5,
    followed: [41],
  });
  // A question without an answer is asked again; five in a row end the wait with the last error.
  assert.deepEqual(await wait([[queued()], outage, outage, outage, outage, [pullRequestRun()]]), {
    state: 'passed',
    run: 41,
    pauses: 5,
    followed: [41],
  });
  assert.deepEqual(
    await wait([outage, outage, outage, outage, [queued()], outage, outage, outage, outage, [pullRequestRun()]]),
    { state: 'passed', run: 41, pauses: 9, followed: [41] },
  );
  await assert.rejects(wait([[queued()], outage]), /HTTP 502/);
  await assert.rejects(wait([outage]), /HTTP 502/);
});

test('push and pull request runs of the Sonar workflow never replace each other, and one job at a time analyses a Sonar branch', () => {
  const workflow = parse(fs.readFileSync(workflowFile, 'utf8'));
  // A newer run replaces a pending run of its own group only, so the groups keep the two kinds of run apart.
  assert.deepEqual(workflow.concurrency, {
    group:
      "${{ github.event_name == 'pull_request' && format('sonarqube-pull-request-{0}', github.event.pull_request.head.label) || format('sonarqube-branch-{0}', github.ref_name) }}",
    'cancel-in-progress': false,
  });
  // The scans that write a Sonar branch take turns: the full-source job of a pull request and the analysis of a push.
  assert.deepEqual(workflow.jobs['full-source'].concurrency, {
    group: 'sonarqube-branch-analysis-${{ github.head_ref }}',
    'cancel-in-progress': false,
  });
  assert.deepEqual(workflow.jobs.analysis.concurrency, {
    group:
      "${{ github.event_name == 'pull_request' && format('sonarqube-pull-request-analysis-{0}', github.event.pull_request.number) || format('sonarqube-branch-analysis-{0}', github.ref_name) }}",
    'cancel-in-progress': false,
  });
  for (const [name, job] of Object.entries(workflow.jobs))
    if (!['full-source', 'analysis'].includes(name)) assert.equal(job.concurrency, undefined, name);
  // Only a push run waits in the scope job; every other event keeps the short limit.
  assert.equal(workflow.jobs.changes['timeout-minutes'], "${{ github.event_name == 'push' && 350 || 5 }}");
  assert.equal(workflow.jobs.gate['timeout-minutes'], 5);
  // The gate takes a failed scope job for a failure, which is how a failed pull request analysis reaches it.
  assert.ok(workflow.jobs.gate.steps[0].run.includes("e.SCOPE_RESULT !== 'success'"));
});

test('only the scope step of a Sonar push run can read the open pull requests and the runs of the workflow', () => {
  const text = fs.readFileSync(workflowFile, 'utf8');
  const workflow = parse(text);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.deepEqual(workflow.jobs.changes.permissions, { contents: 'read', 'pull-requests': 'read', actions: 'read' });
  const scope = workflow.jobs.changes.steps.find((step) => step.id === 'scope');
  assert.deepEqual(scope.env, { OPEN_PULL_REQUESTS_TOKEN: "${{ github.event_name == 'push' && github.token || '' }}" });
  assert.equal(text.split('github.token').length - 1, 1, 'no other step receives the workflow token');
  assert.equal(text.split('OPEN_PULL_REQUESTS_TOKEN').length - 1, 1);
  for (const [name, job] of Object.entries(workflow.jobs))
    if (name !== 'changes') assert.equal(job.permissions, undefined, `${name} keeps the read-only default`);
  // The push runs this is about: release lines keep theirs, and the tagged default branch is never skipped.
  assert.ok(workflow.on.push.branches.includes('main'));
  for (const name of ['ci', 'security', 'docker']) {
    const other = fs.readFileSync(path.join(root, `.github/workflows/${name}.yml`), 'utf8');
    assert.ok(!other.includes('OPEN_PULL_REQUESTS_TOKEN'), `${name}.yml classifies without the lookup`);
  }
});
