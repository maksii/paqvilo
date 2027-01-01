// @test-kind tooling: the two hosted JavaScript CodeQL query jobs together run the suite of the local scan, each query in exactly one job, and their results are uploaded once
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import YAML from 'yaml';
import { listedQueryIds } from '../.github/scripts/codeql-merge-sarif.mjs';
import {
  CODEQL_BUNDLE,
  CODEQL_CONFIG,
  CODEQL_QUERY_SPLIT,
  codeqlLanguages,
  installedCodeql,
  securitySuite,
} from '../scripts/codeql.mjs';
import { tempDirSync } from './fixture.mjs';

const repository = new URL('../', import.meta.url);
const read = (file) => fs.readFileSync(new URL(file, repository), 'utf8');
const language = 'javascript-typescript';
const category = `/language:${language}`;
const split = CODEQL_QUERY_SPLIT[language];
const security = YAML.parse(read('.github/workflows/security.yml'));
const queryJob = security.jobs['codeql-javascript'];
const uploadJob = security.jobs.codeql;
const javascriptLeg = `matrix.language == '${language}'`;
const step = (job, action) => job.steps.find((entry) => entry.uses?.startsWith(`${action}@`));

/** The query filters of the two hosted configurations and the one list both are written from. */
function hostedFilters() {
  const listed = YAML.parse(read(split.listed))['query-filters'];
  const remaining = YAML.parse(read(split.remaining))['query-filters'];
  return { listed, remaining, ids: listed[1].include.id };
}

/**
 * A query suite that selects what an analysis with a code scanning configuration runs: the suite of the workflow's
 * `queries` input, then the configuration's query filters as the suite instructions they are. CodeQL 2.27.7 ran
 * exactly the queries such a suite resolves to, for both configurations, on an invented source tree
 * (`database create --codescanning-config`, then `database run-queries` without a query argument).
 */
function suiteWithFilters(suite, filters) {
  const [pack, file] = suite.split(':');
  return YAML.stringify([file ? { import: file, from: pack } : { queries: suite }, ...filters]);
}

/** The script of a step that runs `node -e "<script>"` and nothing else. */
function inlineScript(run) {
  const script = /^node -e "([^"]+)"\s*$/.exec(run)?.[1];
  assert.ok(script, run);
  return script;
}

/**
 * Fails unless the two jobs together run exactly the queries of the suite, each query once: the remaining side is
 * the suite without the listed side. The order of the three lists does not count.
 */
function assertSplit({ suite, listed, remaining }) {
  const ran = new Set([...listed, ...remaining]);
  const twice = (queries) => queries.filter((query, index) => queries.indexOf(query) !== index);
  assert.deepEqual(
    {
      'in both jobs': listed.filter((query) => remaining.includes(query)),
      'in neither job': suite.filter((query) => !ran.has(query)),
      'not in the suite': [...ran].filter((query) => !suite.includes(query)),
      'twice in one list': [...twice(suite), ...twice(listed), ...twice(remaining)],
    },
    { 'in both jobs': [], 'in neither job': [], 'not in the suite': [], 'twice in one list': [] },
  );
  assert.equal(listed.length + remaining.length, suite.length);
  assert.deepEqual(
    remaining.toSorted(),
    suite.filter((query) => !listed.includes(query)).toSorted(),
    'the remaining side is the suite without the listed side',
  );
}

test('the hosted configurations are the local one plus one query list, selected by one job and left out by the other', () => {
  assert.deepEqual(CODEQL_QUERY_SPLIT, {
    [language]: {
      listed: '.github/codeql/javascript-listed.yml',
      remaining: '.github/codeql/javascript-remaining.yml',
    },
  });
  // The local scan runs its suite unfiltered: its configuration only leaves out paths.
  const local = YAML.parse(read(CODEQL_CONFIG[language]));
  assert.deepEqual(Object.keys(local), ['paths-ignore']);
  for (const file of Object.values(split)) {
    const hosted = YAML.parse(read(file));
    assert.deepEqual(Object.keys(hosted), ['paths-ignore', 'query-filters'], file);
    assert.deepEqual(hosted['paths-ignore'], local['paths-ignore'], `${file} analyses the files of the local scan`);
  }
  const { listed, remaining, ids } = hostedFilters();
  assert.ok(Array.isArray(ids) && ids.length > 0);
  assert.equal(new Set(ids).size, ids.length, 'a listed query id is repeated');
  assert.deepEqual(ids, ids.toSorted(), 'the list is kept in order');
  for (const id of ids) assert.match(id, /^js\/[a-z0-9]+(?:[/-][a-z0-9]+)*$/);
  // One job: nothing of the suite, then exactly the list. The other: the suite without exactly the list. Whatever
  // the suite holds, each of its queries is then selected by exactly one job: a query that is not listed, such as
  // one a pack update adds, by the second.
  assert.deepEqual(listed, [{ exclude: { id: '/.*/' } }, { include: { id: ids } }]);
  assert.deepEqual(remaining, [{ exclude: { id: ids } }]);
  // The merge step reads the list without a YAML parser.
  assert.deepEqual(listedQueryIds(read(split.listed)), ids);
});

test('the check of a split names a query that no job runs, that both run, or that the suite does not have', () => {
  const suite = ['a', 'b', 'c'];
  assert.doesNotThrow(() => assertSplit({ suite, listed: ['a'], remaining: ['b', 'c'] }));
  assert.doesNotThrow(() => assertSplit({ suite, listed: [], remaining: suite }));
  const failure = (sets) => {
    try {
      assertSplit({ suite, ...sets });
    } catch (error) {
      return error.actual;
    }
    return null;
  };
  // A query the pack gained that neither job names.
  assert.deepEqual(failure({ listed: ['a'], remaining: ['b'] })['in neither job'], ['c']);
  assert.deepEqual(failure({ listed: ['a', 'b'], remaining: ['b', 'c'] })['in both jobs'], ['b']);
  assert.deepEqual(failure({ listed: ['a', 'd'], remaining: ['b', 'c'] })['not in the suite'], ['d']);
  // A query counted twice on one side hides one that is missing from the sum of the two sides.
  assert.deepEqual(failure({ listed: ['a', 'a'], remaining: ['b'] }), {
    'in both jobs': [],
    'in neither job': ['c'],
    'not in the suite': [],
    'twice in one list': ['a'],
  });
  assert.deepEqual(failure({ listed: ['a'], remaining: ['b', 'c', 'c'] })['twice in one list'], ['c']);
  // The order in which a side or the suite is listed is no difference.
  assert.doesNotThrow(() => assertSplit({ suite: ['c', 'a', 'b'], listed: ['a'], remaining: ['c', 'b'] }));
});

test('the Security workflow runs both query jobs on the local suite and uploads their results as one analysis', () => {
  // The two jobs: the suite and options of the single analysis, one configuration each, and no upload.
  assert.equal(queryJob.name, 'CodeQL JavaScript (${{ matrix.queries }} queries)');
  assert.equal(queryJob.if, "needs.changes.outputs.codeql == 'true'");
  assert.equal(queryJob.needs, 'changes');
  assert.deepEqual(queryJob.strategy, { 'fail-fast': false, matrix: { queries: Object.keys(split) } });
  assert.deepEqual(queryJob.permissions, { contents: 'read', 'security-events': 'read', actions: 'read' });
  assert.deepEqual(step(queryJob, 'github/codeql-action/init').with, {
    languages: language,
    'build-mode': 'none',
    queries: 'security-extended',
    'trap-caching': false,
    'config-file': './.github/codeql/javascript-${{ matrix.queries }}.yml',
  });
  for (const [queries, file] of Object.entries(split))
    assert.equal(`./.github/codeql/javascript-${queries}.yml`, `./${file}`);
  assert.equal(securitySuite(language), 'codeql/javascript-queries:codeql-suites/javascript-security-extended.qls');
  assert.deepEqual(step(queryJob, 'github/codeql-action/analyze').with, {
    category,
    upload: 'never',
    'upload-database': false,
    'post-processed-sarif-path': '${{ runner.temp }}/codeql-upload',
  });
  assert.deepEqual(step(queryJob, 'actions/upload-artifact').with, {
    name: 'codeql-javascript-${{ matrix.queries }}',
    path: '${{ runner.temp }}/codeql-upload/upload.sarif',
    'if-no-files-found': 'error',
    'retention-days': 1,
  });
  assert.equal(queryJob.steps.at(-1), step(queryJob, 'actions/upload-artifact'));
  for (const entry of queryJob.steps) assert.equal(entry.if, undefined, 'a failed analysis publishes no result');

  // The job that code scanning knows the three configurations by. Its JavaScript leg analyses nothing: it uploads.
  assert.equal(uploadJob.name, 'CodeQL (${{ matrix.language }})');
  assert.deepEqual(uploadJob.needs, ['changes', 'codeql-javascript']);
  assert.equal(uploadJob.if, "${{ !cancelled() && needs.changes.outputs.codeql == 'true' }}");
  assert.deepEqual(uploadJob.strategy.matrix, { language: '${{ fromJSON(needs.changes.outputs.languages) }}' });
  assert.ok(codeqlLanguages().includes(language));
  assert.deepEqual(uploadJob.permissions, { contents: 'read', 'security-events': 'write', actions: 'read' });
  const writers = Object.entries(security.jobs).filter(([, job]) => job.permissions?.['security-events'] === 'write');
  assert.deepEqual(
    writers.map(([name]) => name),
    ['codeql'],
    'only the uploading job writes security events',
  );
  assert.deepEqual(security.permissions, { contents: 'read' });
  const [checkout, init, analyze, require, download, merge, upload] = uploadJob.steps;
  assert.equal(uploadJob.steps.length, 7);
  assert.match(checkout.uses, /^actions\/checkout@[0-9a-f]{40}$/);
  assert.equal(checkout.if, undefined);
  for (const analysis of [init, analyze]) assert.equal(analysis.if, `matrix.language != '${language}'`);
  assert.deepEqual(init.with, {
    languages: '${{ matrix.language }}',
    'build-mode': 'none',
    queries: 'security-extended',
    'trap-caching': false,
  });
  assert.deepEqual(analyze.with, { category: '/language:${{ matrix.language }}', 'wait-for-processing': true });
  for (const entry of [require, download, merge, upload]) assert.equal(entry.if, javascriptLeg);

  // Nothing is downloaded, merged or uploaded unless both query jobs succeeded.
  assert.deepEqual(require.env, { QUERY_JOBS: '${{ needs.codeql-javascript.result }}' });
  const requirement = inlineScript(require.run);
  for (const [result, status] of [
    ['success', 0],
    ['failure', 1],
    ['cancelled', 1],
    ['skipped', 1],
    ['', 1],
  ]) {
    const run = spawnSync(process.execPath, ['-e', requirement], {
      env: { ...process.env, QUERY_JOBS: result },
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(run.status, status, `${result}: ${run.stderr}`);
    assert.equal(run.stdout.startsWith(`::error::The JavaScript query jobs ended with ${result}, `), status === 1);
  }
  assert.match(download.uses, /^actions\/download-artifact@[0-9a-f]{40}$/);
  assert.deepEqual(download.with, { pattern: 'codeql-javascript-*', path: '${{ runner.temp }}/codeql-javascript' });
  assert.deepEqual(merge.env, {
    PARTS: '${{ runner.temp }}/codeql-javascript',
    MERGED: '${{ runner.temp }}/codeql-merged/javascript.sarif',
  });
  // Each artifact is downloaded into a folder of its name, with the one file its job uploaded.
  assert.equal(
    merge.run,
    [
      'node .github/scripts/codeql-merge-sarif.mjs',
      `--category ${category}`,
      `--queries ${split.listed}`,
      '--listed "$PARTS/codeql-javascript-listed/upload.sarif"',
      '--remaining "$PARTS/codeql-javascript-remaining/upload.sarif"',
      '--output "$MERGED"',
    ].join(' '),
  );
  assert.deepEqual(upload.with, { sarif_file: merge.env.MERGED, category, 'wait-for-processing': true });
  assert.equal(upload.uses, `github/codeql-action/upload-sarif@${CODEQL_BUNDLE.action}`);
  // One action version analyses and uploads.
  for (const job of [queryJob, uploadJob])
    for (const entry of job.steps.filter((row) => row.uses?.startsWith('github/codeql-action/')))
      assert.equal(entry.uses.split('@')[1], CODEQL_BUNDLE.action, entry.uses);
});

test('the Security gate fails unless both query jobs and the upload job succeeded when CodeQL applies', () => {
  const { gate } = security.jobs;
  assert.equal(gate.name, 'Security gate');
  assert.equal(gate.if, 'always()');
  assert.deepEqual(gate.needs, ['changes', 'dependency-review', 'codeql-javascript', 'codeql']);
  const [require] = gate.steps;
  assert.deepEqual(require.env, {
    SCOPE_RESULT: '${{ needs.changes.result }}',
    RUNTIME: '${{ needs.changes.outputs.codeql }}',
    DEPENDENCIES: '${{ needs.changes.outputs.dependencies }}',
    REVIEW: '${{ needs.dependency-review.result }}',
    JAVASCRIPT: '${{ needs.codeql-javascript.result }}',
    CODEQL: '${{ needs.codeql.result }}',
    EVENT: '${{ github.event_name }}',
  });
  const code = inlineScript(require.run);
  const passes = (values) => {
    const env = {
      ...process.env,
      SCOPE_RESULT: 'success',
      RUNTIME: 'true',
      DEPENDENCIES: 'false',
      REVIEW: 'skipped',
      JAVASCRIPT: 'success',
      CODEQL: 'success',
      EVENT: 'push',
      ...values,
    };
    return spawnSync(process.execPath, ['-e', code], { env, windowsHide: true }).status === 0;
  };
  assert.equal(passes({}), true);
  for (const result of ['failure', 'cancelled', 'skipped']) {
    assert.equal(passes({ JAVASCRIPT: result }), false, `a query job ${result}`);
    assert.equal(passes({ CODEQL: result }), false, `the upload job ${result}`);
  }
  // A change that needs no analysis: both are skipped, and neither may have run.
  assert.equal(passes({ RUNTIME: 'false', JAVASCRIPT: 'skipped', CODEQL: 'skipped' }), true);
  assert.equal(passes({ RUNTIME: 'false', JAVASCRIPT: 'success', CODEQL: 'skipped' }), false);
  assert.equal(passes({ RUNTIME: 'false', JAVASCRIPT: 'skipped', CODEQL: 'success' }), false);
  assert.equal(passes({ SCOPE_RESULT: 'failure', RUNTIME: '', JAVASCRIPT: 'skipped', CODEQL: 'skipped' }), false);
  // The dependency review of a pull request, as before.
  const review = { EVENT: 'pull_request', DEPENDENCIES: 'true' };
  assert.equal(passes({ ...review, REVIEW: 'success' }), true);
  assert.equal(passes({ ...review, REVIEW: 'failure' }), false);
  assert.equal(passes({ ...review, REVIEW: 'skipped' }), false);
});

/**
 * The query files a suite resolves to with the CodeQL CLI, sorted. The CLI lists them as the file system lists the
 * folders of a pack, which is by name on some systems and not on others, and nothing here or in the scan reads
 * that order: the scan and the hosted jobs pass the suite to the CLI and never list its queries.
 */
function resolveQueries(codeql, suite) {
  const result = spawnSync(codeql, ['resolve', 'queries', '--format=json', suite], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).toSorted();
}

// The number of queries the suite of the local scan has in the query pack of a bundle, by bundle version: a fact of
// that bundle. A new pinned bundle gets its number here, read from the diagnostic of the test below.
const SUITE_QUERIES = { '2.27.7': 105 };

// Hosted unit lanes have no CodeQL CLI of the scan: there the tests above hold the two configurations to one list.
const NO_CLI =
  'no CodeQL CLI is installed (scripts/codeql.mjs installs the pinned bundle), so the suite was not resolved. Checked without it: ' +
  'the two configurations filter by one list, one selecting it and one leaving it out. Not checked: that every listed id ' +
  'is a query of the suite, that the CLI applies the two filters as each query of the suite in exactly one job, and ' +
  'how many queries the suite has';

test('with the CodeQL CLI: the two hosted jobs resolve to the queries of the local suite, each query in one job', async (t) => {
  const codeql = await installedCodeql();
  if (!codeql) return t.skip(NO_CLI);
  const directory = tempDirSync('paqvilo-codeql-split-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { listed, remaining, ids } = hostedFilters();
  // The hosted `queries` input names the suite the local scan passes to the CLI.
  const suite = resolveQueries(codeql, securitySuite(language));
  const resolved = (name, filters) => {
    const file = path.join(directory, `${name}.qls`);
    fs.writeFileSync(file, suiteWithFilters(securitySuite(language), filters));
    return resolveQueries(codeql, file);
  };
  const sides = { listed: resolved('listed', listed), remaining: resolved('remaining', remaining) };
  assert.ok(suite.length > ids.length);
  assertSplit({ suite, ...sides });
  // The listed side is the list: every listed id is a query of the suite, and nothing else is selected with it.
  const id = (file) => /^\s*\*\s*@id\s+(\S+)\s*$/m.exec(fs.readFileSync(file, 'utf8'))?.[1];
  assert.deepEqual(sides.listed.map(id).toSorted(), ids);
  assert.equal(sides.remaining.length, suite.length - ids.length);
  // The two sides, told from the suite by the ids its query files declare: the queries of the list, and all others.
  const isListed = (file) => ids.includes(id(file));
  assert.deepEqual(sides.listed, suite.filter(isListed));
  assert.deepEqual(
    sides.remaining,
    suite.filter((file) => !isListed(file)),
  );
  t.diagnostic(`${suite.length} queries: ${sides.listed.length} listed, ${sides.remaining.length} remaining`);
  // PAQ_CODEQL names a CLI of the pinned version whose query packs need not be those of the bundle.
  if (process.env.PAQ_CODEQL) return;
  assert.equal(
    suite.length,
    SUITE_QUERIES[CODEQL_BUNDLE.version],
    `the suite of bundle ${CODEQL_BUNDLE.version} has ${suite.length} queries: SUITE_QUERIES records another number or none`,
  );
});

test('with the CodeQL CLI: a query that a pack gains runs in the job of the remaining queries', async (t) => {
  const codeql = await installedCodeql();
  if (!codeql) return t.skip(NO_CLI);
  // An invented pack, filtered the way the two configurations filter the suite.
  const pack = tempDirSync('paqvilo-codeql-pack-');
  t.after(() => fs.rmSync(pack, { recursive: true, force: true }));
  fs.writeFileSync(path.join(pack, 'qlpack.yml'), 'name: invented/split-queries\nversion: 0.0.1\n');
  const add = (name) =>
    fs.writeFileSync(
      path.join(pack, `${name}.ql`),
      `/**\n * @name Invented ${name}\n * @description Invented.\n * @kind problem\n * @id invented/${name}\n */\n\nselect 1, "invented"\n`,
    );
  const { listed, remaining } = hostedFilters();
  const invented = ['invented/first'];
  // The filters of the two configurations, with the invented list in place of the listed ids.
  const filtersFor = (filters) =>
    filters.map((filter) =>
      Object.fromEntries(
        Object.entries(filter).map(([kind, by]) => [kind, Array.isArray(by.id) ? { id: invented } : by]),
      ),
    );
  const sides = () =>
    Object.fromEntries(
      Object.entries({ listed, remaining }).map(([name, filters]) => {
        const file = path.join(pack, `${name}.qls`);
        fs.writeFileSync(file, suiteWithFilters('.', filtersFor(filters)));
        return [name, resolveQueries(codeql, file).map((query) => path.basename(query))];
      }),
    );
  const whole = () => {
    fs.writeFileSync(path.join(pack, 'whole.qls'), suiteWithFilters('.', []));
    return resolveQueries(codeql, path.join(pack, 'whole.qls')).map((query) => path.basename(query));
  };
  for (const name of ['first', 'second']) add(name);
  assert.deepEqual(sides(), { listed: ['first.ql'], remaining: ['second.ql'] });
  assertSplit({ suite: whole(), ...sides() });
  add('third');
  assert.deepEqual(sides(), { listed: ['first.ql'], remaining: ['second.ql', 'third.ql'] });
  assertSplit({ suite: whole(), ...sides() });
});
