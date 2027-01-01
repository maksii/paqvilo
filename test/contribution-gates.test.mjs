// @test-kind tooling: git hooks, change-scope gate selection and CI receipts of the contribution workflow
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import YAML from 'yaml';
import { parse } from 'espree';
import { parseSolutionXml, descendants } from '../mirage/lib/solution-xml.mjs';
import { validateCommitMessage } from '../scripts/conventional-commit.mjs';
import {
  checkAbsoluteHooks,
  executableHookMode,
  provenByFullPass,
  releasePrBase,
  runStagedQuality,
  runStagedScript,
} from '../scripts/git-hooks.mjs';
import { selectVerificationScope } from '../scripts/ci.mjs';
import {
  classifyChanges as completeScope,
  createChangeClassifier,
  preCommitScripts,
  githubScope,
  suitesForScope,
  ciLanes,
  browserLanes,
} from '../.github/scripts/change-scope.mjs';
import { tempDirSync } from './fixture.mjs';

const CLI_HANG_GUARD_MS = 170_000; // hang guard only: a blocked synchronous child cannot be ended by the test runner

const classifyCheckout = createChangeClassifier();

const classifyChanges = (files) => {
  const { runtime, package: packaged, dependencies } = classifyCheckout(files);
  return { runtime, package: packaged, dependencies };
};

test('commit gates accept Conventional Commits and reject malformed subjects/bodies', () => {
  for (const message of [
    'feat: add preview',
    'fix(lense)!: change contract\n\nBREAKING CHANGE: explicit identity required',
    'revert: undo change',
    'perf(mirage): speed up rendering',
  ])
    assert.doesNotThrow(() => validateCommitMessage(message));
  for (const message of ['', 'fix bug', 'fix: ', 'fix(scope) change', ' fix: change'])
    assert.throws(() => validateCommitMessage(message), /Use <type>\[optional scope\]\[!\]: <description>/, message);
  assert.throws(() => validateCommitMessage('feat: change\nbody without blank line'), /blank line/);
});

test('secondary edits skip runtime jobs but packaged documentation retains release checks', () => {
  assert.deepEqual(classifyChanges(['docs/coverage.md', 'README.md']), {
    runtime: false,
    package: true,
    dependencies: false,
  });
  for (const file of [
    'mirage/README.md',
    'mirage/docs/liquid-parity.md',
    'examples/company-operations/plugins/README.md',
    'AGENTS.md',
    'LICENSE',
    'NOTICE',
  ]) {
    assert.deepEqual(classifyChanges([file]), { runtime: false, package: true, dependencies: false }, file);
  }
  assert.deepEqual(classifyChanges(['site/index.html', '.github/ISSUE_TEMPLATE/bug.yml']), {
    runtime: false,
    package: false,
    dependencies: false,
  });
  for (const file of [
    'lense/cli.mjs',
    'mirage/lib/server.mjs',
    'test/cli.test.mjs',
    '.github/workflows/ci.yml',
    '.github/scripts/change-scope.mjs',
    'new-runtime/index.mjs',
    '.env.example',
  ])
    assert.equal(classifyChanges([file]).runtime, true, file);
  assert.equal(classifyChanges(['mirage/package-lock.json']).dependencies, true);
  assert.equal(classifyChanges(['paqvilo-lock.json']).dependencies, true);
  for (const project of ['control.pcfproj', 'solution.cdsproj', 'client.fsproj', 'client.vbproj'])
    assert.equal(classifyChanges([`examples/project/${project}`]).dependencies, true, project);
  // Documents that suites assert against (settings tables, documented error codes) select those suites.
  for (const [file, suites] of [
    ['docs/configuration.md', ['mirage']],
    ['mirage/docs/dataverse-api.md', ['mirage']],
    ['docs/lense.md', ['lense']],
  ]) {
    assert.equal(classifyChanges([file]).runtime, true, file);
    assert.deepEqual(suitesForScope(classifyCheckout([file])), suites, file);
  }
  // A document that tests read selects their suite, and it stays packaged documentation.
  const operations = classifyChanges(['mirage/docs/operations.md']);
  assert.equal(operations.runtime, true);
  assert.equal(operations.package, true);
});

// @test-kind tooling: the declaration check of the Lense suite reads its files through package.json, which no import shows
test('a change of a public type declaration selects the suite that compares it with its module', () => {
  const { exports } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const declarations = Object.values(exports).flatMap((entry) => (entry.types ? [entry.types.slice(2)] : []));
  assert.ok(declarations.length > 5);
  for (const file of declarations) {
    const scope = classifyCheckout([file]);
    assert.equal(scope.lense, true, file);
    if (file.startsWith('mirage/')) assert.deepEqual([scope.mirage, scope.sdk], [true, true], file);
  }
  assert.equal(
    classifyCheckout(['mirage/lib/shared-types.d.mts']).lense,
    true,
    'a declaration that a public one imports',
  );
});

test('description, title, base and source events validate the same complete PR diff with a stable required gate', (t) => {
  const { root, env: fixtureEnv, git, write } = fixture(t);
  write('README.md', '# Invented toolkit\n');
  git('add', '.');
  git('commit', '-qm', 'test: initial PR base');
  const base = git('rev-parse', 'HEAD');
  write('package.json', JSON.stringify({ name: 'invented-toolkit', type: 'module' }));
  write('lense/runtime.mjs', 'export const value = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'test: shared runtime change');
  const head = git('rev-parse', 'HEAD');
  const event = {
    action: 'edited',
    pull_request: { base: { sha: base }, head: { sha: head } },
    changes: { body: { from: 'Previous description' } },
  };
  const eventFile = path.join(root, 'event.json'),
    output = path.join(root, 'output');
  const run = (payload) => {
    fs.writeFileSync(eventFile, JSON.stringify(payload));
    fs.writeFileSync(output, '');
    const env = {
      ...fixtureEnv,
      GITHUB_EVENT_PATH: eventFile,
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_OUTPUT: output,
      VALIDATE_ALL: 'false',
    };
    for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('../.github/scripts/change-scope.mjs', import.meta.url))],
      {
        cwd: root,
        encoding: 'utf8',
        windowsHide: true,
        env,
      },
    );
    return { ...result, output: fs.readFileSync(output, 'utf8') };
  };
  const synchronized = run({ ...event, action: 'synchronize' });
  assert.equal(synchronized.status, 0, synchronized.stderr);
  const scope = JSON.parse(synchronized.stdout);
  assert.equal(scope.runtime, true);
  assert.equal(scope.quality, true);
  assert.equal(scope.package, true);
  assert.equal(scope.smoke, true);
  assert.deepEqual(suitesForScope(scope), ['lense', 'mirage', 'examples']);
  const written = Object.fromEntries(
    synchronized.output
      .trimEnd()
      .split('\n')
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
  for (const [key, value] of Object.entries(scope)) assert.equal(written[key], String(value), `GITHUB_OUTPUT ${key}`);
  assert.equal(written.suites, JSON.stringify(suitesForScope(scope)));
  assert.equal(written.units_linux, JSON.stringify(ciLanes('unit', suitesForScope(scope), 'ubuntu-26.04')));
  assert.equal(written.units_windows, JSON.stringify(ciLanes('unit', suitesForScope(scope), 'windows-2025')));
  assert.equal(written.units, undefined, 'each unit job reads the lanes of its own runner');
  assert.equal(written.browsers, JSON.stringify(browserLanes(suitesForScope(scope))));
  // The script's output is a pure function of its scope (the lines written above), so each edit is classified by the
  // function the script calls; the real run above checks that output once.
  for (const edited of [
    event,
    { ...event, changes: {} },
    { ...event, changes: { body: null } },
    { ...event, changes: { title: { from: 'Previous title' } } },
    { ...event, changes: { ...event.changes, title: { from: 'Previous title' } } },
    { ...event, changes: { base: { ref: { from: 'previous' } } } },
    { ...event, changes: { ...event.changes, unknown: {} } },
  ]) {
    assert.deepEqual(
      githubScope(edited, 'pull_request', { VALIDATE_ALL: 'false' }, root),
      scope,
      'every PR edit retains the applicable source lanes',
    );
  }
  const unavailable = run({ ...event, pull_request: { ...event.pull_request, base: { sha: 'a'.repeat(40) } } });
  assert.notEqual(unavailable.status, 0, 'description edits fail closed when the source diff is unavailable');
  assert.match(unavailable.stderr, /Cannot determine changed files/);
  assert.equal(githubScope(event, 'pull_request', { VALIDATE_ALL: 'true' }, root).full, true);
  const ci = YAML.parse(fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  assert.equal(ci.concurrency.group, 'ci-${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}');
  assert.equal(ci.concurrency['cancel-in-progress'], "${{ github.event_name == 'pull_request' }}");
  assert.equal(ci.jobs.gate.name, 'CI gate');
  assert.ok(ci.on.pull_request.types.includes('edited'), 'title and base changes must remain validated');
  const title = ci.jobs.changes.steps.find((step) => step.run === 'node scripts/conventional-commit.mjs --title');
  assert.equal(title.if, "github.event_name == 'pull_request'");
  assert.equal(title.env.PR_TITLE, '${{ github.event.pull_request.title }}');
});

test('the stable required CI gate rejects failed, cancelled or skipped applicable lanes', () => {
  const ci = YAML.parse(fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  assert.equal(ci.jobs.gate.name, 'CI gate');
  assert.equal(ci.jobs.gate.if, 'always()');
  assert.deepEqual(ci.jobs.gate.needs, [
    'changes',
    'checks',
    'test',
    'browser',
    'lense-rendering',
    'windows',
    'sdk-linux',
    'sdk-windows',
    'package',
  ]);
  const gateEnv = ci.jobs.gate.steps.find((step) => step.name === 'Require every job to succeed').env;
  assert.equal(gateEnv.SDK, '${{ needs.sdk-linux.result }}');
  assert.equal(gateEnv.SDK_WINDOWS, '${{ needs.sdk-windows.result }}');
  const rendering = ci.jobs['lense-rendering'];
  assert.equal(rendering.if, "needs.changes.outputs.lense == 'true'");
  assert.deepEqual(rendering.strategy.matrix.engine, ['webkit', 'firefox']);
  const command = ci.jobs.gate.steps.find((step) => step.name === 'Require every job to succeed').run;
  assert.match(command, /^node -e ".*"$/);
  const script = command.slice('node -e "'.length, -1);
  const required = {
    SCOPE_RESULT: 'success',
    QUALITY: 'true',
    PACKAGE: 'true',
    RUNTIME: 'true',
    LENSE_REQUIRED: 'true',
    SMOKE_REQUIRED: 'true',
    SDK_REQUIRED: 'true',
    CHECKS: 'success',
    TESTS: 'success',
    BROWSER: 'success',
    RENDERING: 'success',
    WINDOWS: 'success',
    SDK: 'success',
    SDK_WINDOWS: 'success',
    SMOKE: 'success',
  };
  const node = (env) => {
    const result = spawnSync(process.execPath, ['-e', script], {
      env: { ...process.env, ...env },
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(result.error, undefined);
    return result.status;
  };
  // The script reads its inputs from process.env and its only effect is process.exit, so each combination below is
  // evaluated here with those two supplied; a Node process per combination measured nothing more.
  const run = (env) => {
    const exited = Symbol('exit');
    let status = 0;
    const stub = {
      env,
      exit(code = 0) {
        status = code;
        throw exited;
      },
    };
    try {
      new Function('process', script)(stub);
    } catch (error) {
      if (error !== exited) throw error;
    }
    return status;
  };
  // Node itself runs the workflow's script to both outcomes.
  assert.equal(node(required), 0);
  assert.equal(node({ ...required, CHECKS: 'failure' }), 1);
  assert.equal(run(required), 0);
  for (const lane of [
    'SCOPE_RESULT',
    'CHECKS',
    'TESTS',
    'BROWSER',
    'RENDERING',
    'WINDOWS',
    'SDK',
    'SDK_WINDOWS',
    'SMOKE',
  ])
    for (const result of ['failure', 'cancelled', 'skipped'])
      assert.equal(run({ ...required, [lane]: result }), 1, `${lane} cannot qualify with ${result}`);
  assert.equal(
    run({
      ...required,
      QUALITY: 'false',
      PACKAGE: 'false',
      RUNTIME: 'false',
      LENSE_REQUIRED: 'false',
      SMOKE_REQUIRED: 'false',
      SDK_REQUIRED: 'false',
      CHECKS: 'skipped',
      TESTS: 'skipped',
      BROWSER: 'skipped',
      RENDERING: 'skipped',
      WINDOWS: 'skipped',
      SDK: 'skipped',
      SDK_WINDOWS: 'skipped',
      SMOKE: 'skipped',
    }),
    0,
    'only inapplicable lanes may be skipped',
  );
  const withoutSdk = { ...required, SDK_REQUIRED: 'false', SDK: 'skipped', SDK_WINDOWS: 'skipped' };
  assert.equal(run(withoutSdk), 0);
  for (const lane of ['SDK', 'SDK_WINDOWS'])
    assert.equal(run({ ...withoutSdk, [lane]: 'success' }), 1, `${lane} runs only when the SDK gate applies`);
  assert.equal(run({ ...required, LENSE_REQUIRED: 'false', RENDERING: 'skipped' }), 0);
});

test('pre-commit selection uses staged paths without traversing the source dependency graph', (t) => {
  const { root, write } = fixture(t);
  write('mirage/test/guide.test.mjs', "new URL('../../docs/guide.md', import.meta.url);");
  const reads = t.mock.method(fs, 'readdirSync');
  assert.deepEqual(preCommitScripts(['docs/guide.md'], { root }), ['quality', 'release:check']);
  assert.deepEqual(preCommitScripts([], { root, full: true }), ['quality', 'release:check', 'site:build']);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(completeScope(['docs/guide.md'], { root }).mirage, true);
  assert.ok(reads.mock.callCount() > 0);
});

test('only a fixed checkout shares dependency reads, and each scope starts with fresh flags', (t) => {
  const { root, write } = fixture(t);
  const consumer = 'mirage/test/guide.test.mjs';
  const guide = ['docs/guide.md'];
  write(consumer, "new URL('../../docs/guide.md', import.meta.url);");
  const reads = t.mock.method(fs, 'readdirSync');
  const options = { root };
  const classify = createChangeClassifier(options);
  assert.equal(classify(['package.json']).dependencies, true);
  assert.equal(reads.mock.callCount(), 0, 'the graph is lazy');
  const scope = classify(guide);
  assert.equal(scope.mirage, true);
  assert.equal(scope.dependencies, false);
  const visits = reads.mock.callCount();
  assert.ok(visits > 0);
  options.full = true;
  assert.equal(classify(['docs/unread.md']).runtime, false);
  assert.deepEqual(classify(guide), scope);
  assert.equal(reads.mock.callCount(), visits);
  assert.deepEqual(completeScope(guide, { root }), scope);
  write(consumer, '');
  assert.equal(completeScope(guide, { root }).runtime, false);
  write('test/guide.test.mjs', "new URL('../docs/guide.md', import.meta.url);");
  assert.deepEqual(suitesForScope(completeScope(guide, { root })), ['lense']);
});

test('commits use fast quality checks before scoped pre-push validation', () => {
  assert.deepEqual(preCommitScripts(['README.md']), ['quality', 'release:check']);
  assert.deepEqual(preCommitScripts(['mirage/docs/operations.md', 'docs/faq.md']), ['quality', 'release:check']);
  assert.deepEqual(preCommitScripts(['site/style.css']), ['quality', 'site:build']);
  assert.deepEqual(preCommitScripts(['docs/assets/overview.svg', 'README.md']), [
    'quality',
    'release:check',
    'site:build',
  ]);
  assert.deepEqual(preCommitScripts(['.github/workflows/pages.yml']), ['quality', 'site:build']);
  assert.deepEqual(preCommitScripts(['.github/ISSUE_TEMPLATE/bug.yml', 'SECURITY.md']), ['quality']);
  assert.deepEqual(preCommitScripts([]), []);
  for (const files of [
    ['README.md', 'lense/cli.mjs'],
    ['package.json'],
    ['new-runtime/index.mjs'],
    ['scripts/git-hooks.mjs'],
  ]) {
    assert.deepEqual(preCommitScripts(files), ['quality', 'release:check']);
  }
  assert.deepEqual(preCommitScripts(['lense/cli.mjs', 'site/index.html']), ['quality', 'release:check', 'site:build']);
  assert.deepEqual(preCommitScripts(['scripts/build-site.mjs']), ['quality', 'release:check', 'site:build']);
  assert.deepEqual(preCommitScripts(['templates/project/README.md']), ['quality', 'release:check']);
});

test('documentation CI retains required CodeQL configurations without scheduling runtime suites', () => {
  const read = (name) =>
    YAML.parse(fs.readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
  const ci = read('ci');
  const security = read('security');
  const runtime = "needs.changes.outputs.runtime == 'true'";
  for (const name of ['test', 'windows', 'browser']) assert.equal(ci.jobs[name].if, runtime, name);
  assert.equal(ci.jobs.package.if, "needs.changes.outputs.smoke == 'true'");
  assert.equal(
    ci.jobs.checks.steps.find((step) => step.name === 'Install locked dependencies').if,
    "needs.changes.outputs.quality == 'true' || needs.changes.outputs.dependencies == 'true'",
  );
  // The JavaScript query jobs, and after them the job that reports every language (also when a query job failed).
  assert.equal(security.jobs['codeql-javascript'].if, "needs.changes.outputs.codeql == 'true'");
  assert.equal(security.jobs.codeql.if, "${{ !cancelled() && needs.changes.outputs.codeql == 'true' }}");
  const documentation = classifyCheckout(['docs/faq.md']);
  assert.equal(documentation.runtime, false);
  assert.equal(documentation.quality, true);
  assert.equal(documentation.codeql, true);
  assert.deepEqual(JSON.parse(documentation.languages), ['actions', 'csharp', 'javascript-typescript']);
  assert.match(security.jobs['dependency-review'].if, /needs\.changes\.outputs\.dependencies == 'true'/);
  for (const workflow of [ci, security]) {
    assert.equal(workflow.jobs.gate.if, 'always()');
    assert.equal(workflow.on.pull_request.paths, undefined, 'required gates must report on documentation PRs');
    assert.ok(workflow.on.pull_request.branches.includes('0.9.9'), 'release PRs must receive both gates');
  }
});

function fixture(t) {
  const root = tempDirSync('paqvilo-gates-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith('GIT_')) delete env[name];
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, env, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q');
  // A runner's global identity, hooks, signing or line-ending configuration must not change the fixture's commits.
  // One file append instead of a Git process per setting.
  fs.appendFileSync(
    path.join(root, '.git', 'config'),
    '[user]\n\tname = Fixture\n\temail = fixture@example.test\n[core]\n\thooksPath = .no-hooks\n\tautocrlf = false\n[commit]\n\tgpgsign = false\n',
  );
  const write = (name, contents) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  };
  return { root, env, git, write };
}

test('PR scope excludes unrelated base-branch code but includes both sides of renames', (t) => {
  const { root, env, git, write } = fixture(t);
  const script = fileURLToPath(new URL('../.github/scripts/change-scope.mjs', import.meta.url));
  write('README.md', '# Guide\n');
  write('runtime.mjs', 'export const value = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'initial');
  const initial = git('rev-parse', 'HEAD');
  git('checkout', '-qb', 'topic');
  write('README.md', '# Updated guide\n');
  git('commit', '-qam', 'docs');
  const head = git('rev-parse', 'HEAD');
  git('checkout', '--detach', initial);
  write('runtime.mjs', 'export const value = 2;\n');
  git('commit', '-qam', 'unrelated runtime change');
  const base = git('rev-parse', 'HEAD');
  const classify = (event, extra = {}) => {
    write('event.json', JSON.stringify(event));
    write('output.txt', '');
    const result = spawnSync(process.execPath, [script], {
      cwd: root,
      env: {
        ...env,
        GITHUB_EVENT_PATH: path.join(root, 'event.json'),
        GITHUB_OUTPUT: path.join(root, 'output.txt'),
        GITHUB_EVENT_NAME: 'pull_request',
        VALIDATE_ALL: 'false',
        ...extra,
      },
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.equal(classify({ pull_request: { base: { sha: base }, head: { sha: head } } }).runtime, false);
  git('checkout', 'topic');
  fs.mkdirSync(path.join(root, 'docs'));
  git('mv', 'runtime.mjs', 'docs/runtime.md');
  git('commit', '-qm', 'rename');
  const renamed = git('rev-parse', 'HEAD');
  // The same classification the script runs for each event, called directly: one process per case is not needed.
  const scopeOf = (event, eventName, env = {}) =>
    githubScope(event, eventName, { VALIDATE_ALL: 'false', ...env }, root);
  assert.equal(scopeOf({ before: head }, 'push', { GITHUB_SHA: renamed }).runtime, true);
  assert.equal(
    scopeOf({ pull_request: { base: { sha: head }, head: { sha: renamed } } }, 'pull_request').runtime,
    true,
  );
  assert.equal(scopeOf({}, 'workflow_dispatch').runtime, true);
  assert.equal(scopeOf({ before: head }, 'pull_request', { VALIDATE_ALL: 'true' }).runtime, true);
});

test('a scope job that fetched every commit and tree, and no file content of other commits, decides the same scope', (t) => {
  const { root, env, git, write } = fixture(t);
  const metadata = (version) => {
    write('package.json', JSON.stringify({ name: 'paqvilo', version }));
    for (const lock of ['package-lock.json', 'paqvilo-lock.json'])
      write(lock, JSON.stringify({ name: 'paqvilo', version, packages: { '': { version } } }));
  };
  const commit = (message) => {
    git('add', '.');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  metadata('1.0.0');
  write('README.md', '# Guide\n');
  write('runtime.mjs', 'export const value = 1;\n');
  const initial = commit('initial');
  git('checkout', '-qb', 'topic');
  metadata('1.0.1');
  const version = commit('version');
  write('README.md', '# Updated guide\n');
  const guide = commit('docs');
  write('runtime.mjs', 'export const value = 3;\n');
  const runtime = commit('runtime');
  git('checkout', '-q', '--detach', initial);
  write('runtime.mjs', 'export const value = 2;\n');
  const base = commit('unrelated change of the base branch');
  // What the hosted checkout does with `fetch-depth: 0`, alone and with `filter: blob:none`: a partial clone asks the
  // repository it came from for a file of another commit when Git reads one.
  fs.appendFileSync(
    path.join(root, '.git', 'config'),
    '[uploadpack]\n\tallowFilter = true\n\tallowAnySHA1InWant = true\n',
  );
  const clones = tempDirSync('paqvilo-gates-clones-');
  t.after(() => fs.rmSync(clones, { recursive: true, force: true }));
  const clone = (name, ...options) => {
    const directory = path.join(clones, name);
    const run = (cwd, ...args) => {
      const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    run(clones, 'clone', '-q', '--no-checkout', ...options, pathToFileURL(root).href, directory);
    return { directory, git: (...args) => run(directory, ...args) };
  };
  const complete = clone('complete');
  const partial = clone('partial', '--filter=blob:none');
  const missing = (revision) =>
    partial
      .git('rev-list', '--objects', '--missing=print', revision)
      .split('\n')
      .filter((line) => line.startsWith('?')).length;
  const pullRequest = (head) => [{ pull_request: { base: { sha: base }, head: { sha: head } } }, 'pull_request', {}];
  const push = (before, head) => [{ before }, 'push', { GITHUB_SHA: head }];
  const cases = {
    'pull request, version only': [version, pullRequest(version), { versionOnly: true, runtime: false }],
    'pull request, guide': [guide, pullRequest(guide), { versionOnly: false, runtime: false }],
    'pull request, runtime': [runtime, pullRequest(runtime), { versionOnly: false, runtime: true }],
    'push, version only': [version, push(initial, version), { versionOnly: true, runtime: false }],
    'push, runtime': [runtime, push(guide, runtime), { versionOnly: false, runtime: true }],
    'push of a new branch': [runtime, push('0'.repeat(40), runtime), { full: true }],
    'merge group': [
      runtime,
      [{ merge_group: { base_sha: base, head_sha: runtime } }, 'merge_group', {}],
      { full: true },
    ],
  };
  for (const [label, [head, [event, eventName, variables], expected]] of Object.entries(cases)) {
    for (const { git: inClone } of [complete, partial]) inClone('checkout', '-q', '--detach', head);
    const scopeIn = ({ directory }) =>
      githubScope(event, eventName, { VALIDATE_ALL: 'false', GITHUB_SHA: head, ...variables }, directory);
    const scope = scopeIn(complete);
    for (const [flag, value] of Object.entries(expected))
      assert.equal(Boolean(scope[flag]), value, `${label}: ${flag}`);
    if (label === 'pull request, version only')
      assert.ok(missing(initial) > 0, 'the partial clone starts without the files of the base commit');
    assert.deepEqual(scopeIn(partial), scope, label);
  }
  assert.ok(missing(base) > 0, 'the partial clone still holds no file it was not asked for');
  // When the repository cannot be asked, the version files of the base commit stay unread: nothing is skipped.
  const unreachable = clone('unreachable', '--filter=blob:none');
  unreachable.git('checkout', '-q', '--detach', version);
  unreachable.git('remote', 'set-url', 'origin', pathToFileURL(path.join(clones, 'absent')).href);
  const [event, eventName] = pullRequest(version);
  const cautious = githubScope(event, eventName, { VALIDATE_ALL: 'false', GITHUB_SHA: version }, unreachable.directory);
  assert.equal(cautious.versionOnly, false);
  for (const flag of ['runtime', 'dependencies', 'lense', 'mirage', 'examples'])
    assert.equal(cautious[flag], true, `unreachable repository: ${flag}`);
  // The jobs that only classify fetch that way. The CI scope job also compares each changed test file with its
  // earlier content (check-test-tags --event), so it fetches the files of every commit.
  const scopeJob = (name) =>
    YAML.parse(fs.readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8')).jobs.changes;
  for (const name of ['sonarqube', 'security', 'docker']) {
    const { steps } = scopeJob(name);
    assert.deepEqual(
      steps.flatMap((step) => (step.run?.startsWith('node ') ? [step.run] : [])),
      ['node .github/scripts/change-scope.mjs'],
      `${name}: the scope job runs the classification alone`,
    );
    assert.equal(steps[0].with['fetch-depth'], 0, name);
    assert.equal(steps[0].with.filter, 'blob:none', name);
  }
  const ciScope = scopeJob('ci').steps;
  assert.ok(ciScope.some((step) => step.run === 'node scripts/check-test-tags.mjs --event'));
  assert.equal(ciScope[0].with['fetch-depth'], 0);
  assert.equal(ciScope[0].with.filter, undefined);
});

// The hook executes staged copies, including every local module imported by its selected entry points.
function copyLocalModules(sourceRoot, entries, write) {
  const pending = [...entries],
    seen = new Set();
  while (pending.length) {
    const name = pending.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    const source = fs.readFileSync(path.join(sourceRoot, name), 'utf8');
    write(name, source);
    const nodes = [parse(source, { ecmaVersion: 'latest', sourceType: 'module' })];
    while (nodes.length) {
      const node = nodes.pop();
      const specifier =
        node.type === 'ImportDeclaration' ||
        node.type === 'ExportNamedDeclaration' ||
        node.type === 'ExportAllDeclaration'
          ? node.source?.value
          : node.type === 'ImportExpression'
            ? node.source?.value
            : node.type === 'CallExpression' && node.callee?.name === 'require' && node.arguments.length === 1
              ? node.arguments[0].value
              : undefined;
      if (typeof specifier === 'string' && specifier.startsWith('.')) {
        const resolved = path.resolve(sourceRoot, path.dirname(name), specifier);
        const relative = path.relative(sourceRoot, resolved);
        assert.ok(relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
        pending.push(relative);
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) nodes.push(...value.filter((item) => item?.type));
        else if (value?.type) nodes.push(value);
      }
    }
  }
  return seen;
}

function hookFixture(t, { classifier, readyDependencies = false, quality = false } = {}) {
  const { root, env, git, write } = fixture(t);
  copyLocalModules(
    fileURLToPath(new URL('..', import.meta.url)),
    [
      'scripts/git-hooks.mjs',
      ...(quality ? ['scripts/ci.mjs'] : []),
      'scripts/ensure-dependencies.mjs',
      'scripts/check-test-tags.mjs',
      '.github/scripts/change-scope.mjs',
    ],
    write,
  );
  if (classifier) write('.github/scripts/change-scope.mjs', classifier);
  if (readyDependencies)
    write(
      'scripts/ensure-dependencies.mjs',
      'export const dependencyReadiness = () => ({ ready: true }); export const browserExecutable = async () => ({ path: null });',
    );
  write('package.json', '{"type":"module"}');
  write('README.md', 'original');
  write('SECURITY.md', 'original');
  git('add', '.');
  git('commit', '-qm', 'initial');
  const run = (extra = {}) =>
    spawnSync(process.execPath, [path.join(root, 'scripts/git-hooks.mjs'), 'pre-commit'], {
      cwd: root,
      env: { ...env, npm_execpath: '', ...extra },
      encoding: 'utf8',
      windowsHide: true,
    });
  const assertCleaned = () =>
    assert.deepEqual(fs.readdirSync(path.join(root, '.paqvilo', 'hooks')), [], 'owned snapshots were cleaned');
  return { root, env, git, write, run, assertCleaned };
}

test('hook fixture copies the transitive local module closure without installing dependencies', (t) => {
  const sourceRoot = tempDirSync('paqvilo-hook-modules-');
  t.after(() => fs.rmSync(sourceRoot, { recursive: true, force: true }));
  fs.mkdirSync(path.join(sourceRoot, 'nested'));
  fs.writeFileSync(
    path.join(sourceRoot, 'entry.mjs'),
    "import { value } from './nested/first.mjs'; console.log(value);\n",
  );
  fs.writeFileSync(path.join(sourceRoot, 'nested/first.mjs'), "export { value } from './second.mjs';\n");
  fs.writeFileSync(
    path.join(sourceRoot, 'nested/second.mjs'),
    "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url); const extra = require('./extra.cjs'); const third = await import('./third.mjs'); export const value = third.value + extra;\n",
  );
  fs.writeFileSync(path.join(sourceRoot, 'nested/third.mjs'), "export const value = 'transitive';\n");
  fs.writeFileSync(path.join(sourceRoot, 'nested/extra.cjs'), "module.exports = ' closure';\n");
  const { root, write } = fixture(t);
  const copied = copyLocalModules(sourceRoot, ['entry.mjs'], write);
  assert.deepEqual([...copied].sort(), [
    'entry.mjs',
    path.join('nested', 'extra.cjs'),
    path.join('nested', 'first.mjs'),
    path.join('nested', 'second.mjs'),
    path.join('nested', 'third.mjs'),
  ]);
  assert.equal(fs.existsSync(path.join(root, 'node_modules')), false);
  const result = spawnSync(process.execPath, [path.join(root, 'entry.mjs')], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'transitive closure');
});

test('POSIX hook execution uses the applicable permission class even when another class grants execution', () => {
  const allowed = (mode, user, groups = []) => executableHookMode({ mode, uid: 101, gid: 10 }, user, groups);
  assert.equal(allowed(0o655, 101, [10]), false);
  assert.equal(allowed(0o700, 101), true);
  assert.equal(allowed(0o705, 102, [10]), false);
  assert.equal(allowed(0o750, 102, [10]), true);
  assert.equal(allowed(0o750, 102), false);
  assert.equal(allowed(0o705, 102), true);
  assert.equal(allowed(0o644, 0), false);
  assert.equal(allowed(0o700, 0), true);
});

test('shared hook verification reads the file it inspected even if its path is replaced', (t) => {
  const { root, write } = fixture(t);
  const hooks = path.join(root, '.githooks');
  const linked = path.join(root, 'linked');
  for (const name of ['pre-commit', 'pre-push', 'commit-msg']) {
    write(`.githooks/${name}`, 'expected');
    write(`linked/.githooks/${name}`, 'expected');
    fs.chmodSync(path.join(hooks, name), 0o755);
  }
  const configured = path.join(hooks, 'pre-commit');
  write('.githooks/pre-commit', 'different');
  let replaced = false;
  const replace = () => {
    if (replaced) return;
    fs.renameSync(configured, `${configured}.previous`);
    write('.githooks/pre-commit', 'expected');
    replaced = true;
  };
  const { accessSync, fstatSync } = fs;
  t.mock.method(fs, 'accessSync', (...args) => {
    accessSync(...args);
    if (args[0] === configured) replace();
  });
  t.mock.method(fs, 'fstatSync', (...args) => {
    const stat = fstatSync(...args);
    replace();
    return stat;
  });
  assert.throws(() => checkAbsoluteHooks(hooks, linked, root), /pre-commit/);
  assert.equal(replaced, true);
  assert.equal(fs.readFileSync(configured, 'utf8'), 'expected');
});

test('hook installation recognizes equivalent absolute toolkit hooks without rewriting shared or custom settings', (t) => {
  const { root, git, env, write } = hookFixture(t);
  for (const name of ['pre-commit', 'commit-msg', 'pre-push']) {
    write(`.githooks/${name}`, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(path.join(root, '.githooks', name), 0o755);
    git('add', '--chmod=+x', `.githooks/${name}`);
  }
  git('commit', '-qm', 'test: add hook wrappers');
  const linked = path.join(root, 'linked');
  git('worktree', 'add', '--quiet', '--detach', linked);
  const install = (cwd) =>
    spawnSync(process.execPath, ['scripts/git-hooks.mjs', 'install'], {
      cwd,
      env,
      encoding: 'utf8',
      windowsHide: true,
    });
  const hooks = path.join(root, '.githooks');
  assert.equal(checkAbsoluteHooks(hooks, linked, root), true);
  assert.equal(checkAbsoluteHooks(path.join(linked, '.githooks'), linked, root), true);
  assert.equal(checkAbsoluteHooks(path.join(root, 'custom'), linked, root), false);
  git('config', '--local', 'core.hooksPath', hooks);
  const own = install(root);
  assert.equal(own.status, 0, own.stderr);
  const shared = install(linked);
  assert.equal(shared.status, 0, shared.stderr);
  assert.match(shared.stdout, /shared|absolute/i);
  assert.equal(git('config', '--get', 'core.hooksPath'), hooks);
  if (process.platform !== 'win32') {
    fs.chmodSync(path.join(hooks, 'pre-push'), 0o644);
    assert.throws(() => checkAbsoluteHooks(hooks, linked, root), /executable hook file/);
    fs.chmodSync(path.join(hooks, 'pre-push'), 0o755);
  }
  write('.githooks/pre-push', '#!/bin/sh\nexit 7\n');
  assert.throws(() => checkAbsoluteHooks(hooks, linked, root), /pre-push/);
  const different = install(linked);
  assert.notEqual(different.status, 0);
  assert.match(different.stderr, /pre-push/);
  assert.equal(git('config', '--get', 'core.hooksPath'), hooks);
  const custom = path.join(root, 'custom');
  git('config', '--local', 'core.hooksPath', custom);
  const refused = install(linked);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /core.hooksPath/);
  assert.equal(git('config', '--get', 'core.hooksPath'), custom);
});

test('README-only hook isolates staged sources and gate selection from unstaged edits', (t) => {
  const { root, git, write, run, assertCleaned } = hookFixture(t, { readyDependencies: true });
  write('README.md', 'staged');
  git('add', 'README.md');
  write('README.md', 'unstaged');
  write('.github/scripts/change-scope.mjs', 'export const preCommitScripts = () => [];');
  const npmCli = path.join(root, 'fake-npm.mjs');
  write(
    'fake-npm.mjs',
    `import fs from 'node:fs';
    fs.writeFileSync(process.env.HOOK_RESULT, JSON.stringify({
      args: process.argv.slice(2), readme: fs.readFileSync('README.md', 'utf8'), cwd: process.cwd()
    }));
    if (!['quality', 'release:check'].includes(process.argv[3])) process.exit(1);
  `,
  );
  const resultFile = path.join(root, 'result.json');
  const result = run({ npm_execpath: npmCli, HOOK_RESULT: resultFile });
  assert.equal(result.status, 0, result.stderr);
  const receipt = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  assert.deepEqual(receipt.args, ['run', 'release:check']);
  assert.equal(receipt.readme, 'staged');
  assert.equal(fs.existsSync(receipt.cwd), false, 'owned snapshot was cleaned');
  assert.equal(fs.readFileSync(path.join(root, 'README.md'), 'utf8'), 'unstaged');
  assert.equal(git('show', ':README.md'), 'staged');
  assertCleaned();
});

test('a staged command failure drains its peer and starts no further quality commands', async (t) => {
  const { root, write, env } = fixture(t);
  write('probe.mjs', 'process.exitCode = process.argv[3] === "lint" ? 17 : 0;');
  const cli = path.join(root, 'probe.mjs');
  const toolkit = fileURLToPath(new URL('..', import.meta.url));
  const peer = Promise.withResolvers();
  const started = [];
  let drained = false;
  const run = async (name) => {
    started.push(name);
    if (name === 'format:check') {
      await peer.promise;
      await runStagedScript(root, cli, name, env);
      drained = true;
    } else {
      try {
        await runStagedScript(root, cli, name, env);
      } finally {
        peer.resolve();
      }
    }
  };
  await assert.rejects(runStagedQuality(toolkit, { PAQ_CI_JOBS: '2' }, run), /lint/);
  assert.deepEqual(started, ['format:check', 'lint']);
  assert.equal(drained, true);
  const serial = [];
  await runStagedQuality(toolkit, { PAQ_CI_JOBS: '1' }, (name) => serial.push(name));
  write('package.json', '{"scripts":{"quality":"node custom.mjs"}}');
  await runStagedQuality(root, { PAQ_CI_JOBS: '2' }, (name) => serial.push(name));
  assert.deepEqual(serial, ['quality', 'quality']);
});

test('staged quality overlaps independent checks, waits for both workers and preserves custom npm chains', (t) => {
  const { root, git, write, run, assertCleaned } = hookFixture(t, { readyDependencies: true, quality: true });
  const { scripts } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const stage = (overrides) => {
    write('package.json', JSON.stringify({ type: 'module', scripts: { ...scripts, ...overrides } }));
    git('add', 'package.json');
  };
  stage({});
  // Each of the first two checks waits for the other to start. A serial runner cannot pass this handshake.
  write(
    'fake-npm.mjs',
    `import fs from 'node:fs';
    import { once } from 'node:events';
    const name = process.argv[3];
    const peer = { 'format:check': 'lint', lint: 'format:check' }[name];
    if (peer) {
      const events = fs.watch('.');
      try {
        fs.writeFileSync(name.replace(':', '-') + '.ready', '');
        const signal = AbortSignal.timeout(30000);
        while (!fs.existsSync(peer.replace(':', '-') + '.ready')) await once(events, 'change', { signal });
      } finally { events.close(); }
    }
    console.log('ran ' + name);
    if (name === process.env.FAIL_CHECK) process.exitCode = 1;`,
  );
  const check = (extra) => {
    const result = run({ npm_execpath: path.join(root, 'fake-npm.mjs'), PAQ_CI_JOBS: '8', ...extra });
    assertCleaned();
    return { ...result, ran: [...result.stdout.matchAll(/^ran (.+)$/gm)].map((match) => match[1]) };
  };
  write('package.json', '{}'); // Selection must use the staged package.
  const passed = check();
  assert.equal(passed.status, 0, passed.stderr);
  assert.equal(passed.ran.at(-1), 'release:check');
  assert.deepEqual(passed.ran.slice(0, -1).sort(), ['check:workflows', 'format:check', 'lint', 'review:code']);
  const failed = check({ FAIL_CHECK: 'lint' });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /lint/);
  assert.ok(failed.ran.includes('format:check'));
  assert.ok(!failed.ran.includes('release:check'));
  assert.deepEqual(check({ PAQ_CI_JOBS: '1' }).ran, ['quality', 'release:check']);
  for (const override of [{ prequality: 'node prepare.mjs' }, { lint: 'node custom.mjs' }]) {
    stage(override);
    assert.deepEqual(check().ran, ['quality', 'release:check']);
  }
});

test('staged path leading whitespace remains unknown and receives full validation', (t) => {
  const { root, git, write, run, assertCleaned } = hookFixture(t, { readyDependencies: true });
  // A legitimate directory name, including on Windows. Trimming the NUL output
  // would turn this into the documentation allowlist's docs/ path.
  const unknown = ' docs/runtime.mjs';
  write(unknown, 'export const value = 1;');
  git('add', '--', unknown);
  const resultFile = path.join(root, 'result.jsonl');
  const npmCli = path.join(root, 'fake-npm.mjs');
  write(
    'fake-npm.mjs',
    `import fs from 'node:fs';
    fs.appendFileSync(process.env.HOOK_RESULT, JSON.stringify(process.argv.slice(2)) + '\\n');
  `,
  );
  const result = run({ npm_execpath: npmCli, HOOK_RESULT: resultFile });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    fs
      .readFileSync(resultFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)),
    [
      ['run', 'quality'],
      ['run', 'release:check'],
    ],
  );
  assertCleaned();
});

test('no-check hook needs no npm or dependencies and still removes its snapshot', (t) => {
  const { git, write, run, assertCleaned } = hookFixture(t, {
    classifier: 'export const preCommitScripts = () => [];',
  });
  write('SECURITY.md', 'updated policy');
  git('add', 'SECURITY.md');
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no applicable checks/);
  assertCleaned();
});

test('staged test-kind checks run without installed dependencies', (t) => {
  const { root, git, write, run, assertCleaned } = hookFixture(t, {
    classifier: 'export const preCommitScripts = () => [];',
  });
  const file = 'test/invented.test.mjs';
  const body = "import test from 'node:test';\ntest('invented', () => {});\n";
  assert.equal(fs.existsSync(path.join(root, 'node_modules')), false);
  write(file, body);
  git('add', file);
  const untagged = run();
  assert.equal(untagged.status, 1);
  assert.match(untagged.stderr, /test has no @test-kind/);
  assertCleaned();

  write(file, '// @test-kind tooling: invented isolated hook fixture.\n' + body);
  git('add', file);
  const valid = run();
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(valid.stdout, /no applicable checks/);
  assert.equal(fs.existsSync(path.join(root, 'node_modules')), false);
  assertCleaned();
});

test('staged test-kind checks ignore unstaged legacy entries and checker edits', (t) => {
  const { root, git, write, run, assertCleaned } = hookFixture(t, {
    classifier: 'export const preCommitScripts = () => [];',
  });
  const file = 'test/invented.test.mjs';
  write(file, "import test from 'node:test';\ntest('invented', () => {});\n");
  git('add', file);
  write('scripts/test-kinds-legacy.json', JSON.stringify([file]));
  const legacyEdit = run();
  assert.equal(legacyEdit.status, 1, legacyEdit.stdout + legacyEdit.stderr);
  assert.match(legacyEdit.stderr, /test has no @test-kind/);
  assertCleaned();

  fs.rmSync(path.join(root, 'scripts', 'test-kinds-legacy.json'));
  write('scripts/check-test-tags.mjs', 'process.exit(0);\n');
  const checkerEdit = run();
  assert.equal(checkerEdit.status, 1, checkerEdit.stdout + checkerEdit.stderr);
  assert.match(checkerEdit.stderr, /test has no @test-kind/);
  assertCleaned();
});

test('no-check hook rejects an index changed during staged gate selection', (t) => {
  const classifier = `import { spawnSync } from 'node:child_process';
    export function preCommitScripts() {
      const result = spawnSync('git', ['add', '--', 'late.md'], { windowsHide: true });
      if (result.status !== 0) throw new Error('Fixture could not update the staged index');
      return [];
    }
  `;
  const { git, write, run, assertCleaned } = hookFixture(t, { classifier });
  write('SECURITY.md', 'updated policy');
  write('late.md', 'concurrent edit');
  git('add', 'SECURITY.md');
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /staged index changed during validation/);
  assert.equal(git('show', ':late.md'), 'concurrent edit', 'guard preserves the changed contributor index');
  assertCleaned();
});

test('literal and package imports expand suites while isolated overlays remain Lense-only', (t) => {
  const { root, write } = fixture(t);
  write('package.json', JSON.stringify({ name: 'paqvilo', exports: { './lense': './lense/api.mjs' } }));
  write('lense/private.mjs', 'export const value = 1;');
  write('lense/shared.mjs', 'export const value = 2;');
  write('lense/api.mjs', "export { value } from './shared.mjs';");
  write('mirage/lib/runtime.mjs', "import { value } from '../../lense/shared.mjs';");
  write('examples/project/test/api.test.mjs', "import { value } from 'paqvilo/lense';");
  assert.deepEqual(suitesForScope(completeScope(['lense/private.mjs'], { root })), ['lense']);
  assert.deepEqual(suitesForScope(completeScope(['lense/shared.mjs'], { root })), ['lense', 'mirage', 'examples']);
  assert.deepEqual(suitesForScope(completeScope(['lense/panel-ui.mjs'], { root })), ['lense']);
  assert.deepEqual(suitesForScope(completeScope(['mirage/admin/app.mjs'], { root })), ['lense', 'mirage']);
  assert.deepEqual(suitesForScope(completeScope(['test/panel.test.mjs'], { root })), ['lense']);
  assert.deepEqual(suitesForScope(completeScope(['mirage/test/sdk.test.mjs'], { root })), ['mirage']);
  assert.deepEqual(suitesForScope(completeScope(['unclassified/file.mjs'], { root })), ['lense', 'mirage', 'examples']);
});

test('a package import selects its suite when the entry also names type declarations', (t) => {
  const { root, write } = fixture(t);
  const entry = { types: './lense/api.d.mts', default: './lense/api.mjs' };
  write('package.json', JSON.stringify({ name: 'paqvilo', exports: { './lense': entry } }));
  write('lense/api.mjs', 'export const value = 1;');
  write('examples/project/test/api.test.mjs', "import { value } from 'paqvilo/lense';");
  assert.deepEqual(suitesForScope(completeScope(['lense/api.mjs'], { root })), ['lense', 'examples']);
});

test('the shared browser bootstrap and its dependencies select every browser suite', () => {
  const suites = (file) => suitesForScope(classifyCheckout([file]));
  const all = ['lense', 'mirage', 'examples'];
  assert.deepEqual(['test/browser-bootstrap.mjs', 'test/browser-backport.mjs'].map(suites), [all, all]);
  assert.deepEqual(suites('test/run-lense-rendering.mjs'), ['lense'], 'a launcher that uses the bootstrap stays local');
});

test('quoted file, directory and template references select the suites that read or spawn them', (t) => {
  const { root, write } = fixture(t);
  write('package.json', JSON.stringify({ name: 'paqvilo' }));
  write('mirage/lib/assets/icon.svg', '<svg/>');
  write(
    'mirage/lib/server.mjs',
    "export const icon = new URL('./assets/icon.svg', import.meta.url); export const url = './';",
  );
  write('mirage/lib/other.mjs', 'export {};');
  write('mirage/tool.mjs', 'export {};');
  write('bin/cli.mjs', 'export const run = (tool) => new URL(`../mirage/${tool}.mjs`, import.meta.url);');
  write('test/server.test.mjs', "import '../mirage/lib/server.mjs';");
  write('test/cli.test.mjs', "const cli = new URL('../bin/cli.mjs', import.meta.url);");
  write(
    'examples/project/test/fixture.test.mjs',
    "const fixtures = new URL('../../../mirage/lib/assets/', import.meta.url);",
  );
  write('mirage/test/guide.test.mjs', "const guide = new URL('../../docs/guide.md', import.meta.url);");
  write('docs/guide.md', '# Invented guide\n');
  write('docs/other.md', '# Unread guide\n');
  assert.deepEqual(suitesForScope(completeScope(['mirage/lib/assets/icon.svg'], { root })), [
    'lense',
    'mirage',
    'examples',
  ]);
  assert.deepEqual(suitesForScope(completeScope(['mirage/tool.mjs'], { root })), ['lense', 'mirage']);
  assert.deepEqual(
    suitesForScope(completeScope(['mirage/lib/other.mjs'], { root })),
    ['mirage'],
    "a bare './' is a URL",
  );
  assert.deepEqual(suitesForScope(completeScope(['docs/guide.md'], { root })), ['mirage']);
  assert.equal(completeScope(['docs/guide.md'], { root }).runtime, true);
  assert.deepEqual(suitesForScope(completeScope(['docs/other.md'], { root })), []);
  assert.equal(completeScope(['docs/other.md'], { root }).runtime, false);
});

test('unknown push ranges, explicit full, scheduled and manual runs select every gate', () => {
  for (const [eventName, event, env] of [
    ['push', {}, { GITHUB_REF: 'refs/heads/main' }],
    ['workflow_dispatch', {}, {}],
    ['pull_request', {}, { VALIDATE_ALL: 'true' }],
    ['schedule', {}, {}],
  ]) {
    const scope = githubScope(event, eventName, env);
    assert.equal(scope.full, true);
    assert.deepEqual(suitesForScope(scope), ['lense', 'mirage', 'examples']);
    assert.equal(scope.smoke, true);
  }
});

test('workflow matrices use selected suites on the pinned runtime and shared local commands', () => {
  const ci = YAML.parse(fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  for (const [name, kind, lanes, targets] of [
    ['test', 'unit', 'units_linux', ['ubuntu-26.04']],
    ['windows', 'unit', 'units_windows', ['windows-2025']],
    ['browser', 'browser', 'browsers', ['ubuntu-26.04/chromium', 'windows-2025/chromium', 'windows-2025/msedge']],
  ]) {
    assert.equal(ci.jobs[name].strategy.matrix.include, `\${{ fromJSON(needs.changes.outputs.${lanes}) }}`);
    assert.equal(ci.jobs.changes.outputs[lanes], `\${{ steps.scope.outputs.${lanes} }}`);
    // A unit job runs the lanes counted for its own runner image; browser lanes name their image themselves.
    assert.equal(ci.jobs[name]['runs-on'], kind === 'unit' ? targets[0] : '${{ matrix.os }}');
    for (const step of ['ci:prepare', 'ci:verify'])
      assert.match(
        ci.jobs[name].steps.find((entry) => entry.run?.includes(step)).run,
        new RegExp(
          `--${kind} .*\\$\\{\\{ matrix\\.shard && format\\('--shard \\{0\\}', matrix\\.shard\\) \\|\\| '' \\}\\}`,
        ),
      );
    // Every selected suite keeps its lane on every runner, and a sharded suite keeps every shard exactly once.
    for (const target of [...targets, 'coverage', 'local'])
      for (const suite of ['lense', 'mirage', 'examples']) {
        const shards = ciLanes(kind, [suite], target).map((lane) => [lane.suite, lane.shard]);
        const total = shards.length;
        assert.deepEqual(
          shards,
          total === 1 ? [[suite, undefined]] : shards.map((_, index) => [suite, `${index + 1}/${total}`]),
          `${kind} ${suite} on ${target}`,
        );
      }
  }
  assert.equal(ci.jobs.changes.outputs.units, undefined, 'no job reads one unit matrix for both runner images');
  for (const target of ['ubuntu-26.04', 'windows-2025', 'coverage', 'local'])
    assert.ok(ciLanes('unit', ['mirage'], target).length > 1, `the longest suite is sharded on ${target}`);
  // Full local validation has its own count, so a hosted count never changes the local split.
  assert.deepEqual(ciLanes('unit', ['mirage', 'lense']), ciLanes('unit', ['mirage', 'lense'], 'local'));
  assert.deepEqual(
    ciLanes('unit', ['mirage', 'lense'], 'local').map((lane) => [lane.suite, lane.shard]),
    [
      ...['1/6', '2/6', '3/6', '4/6', '5/6', '6/6'].map((shard) => ['mirage', shard]),
      ...['1/3', '2/3', '3/3'].map((shard) => ['lense', shard]),
    ],
  );
  assert.deepEqual(
    ciLanes('browser', ['mirage', 'lense'], 'local').map((lane) => [lane.suite, lane.shard]),
    [...['1/3', '2/3', '3/3'].map((shard) => ['mirage', shard]), ...['1/2', '2/2'].map((shard) => ['lense', shard])],
  );
  for (const [kind, target] of [
    ['unit', 'macos-26'],
    ['unit', 'windows-2025/msedge'],
    ['browser', 'windows-2025'],
    ['rendering', 'local'],
  ])
    assert.throws(() => ciLanes(kind, ['mirage'], target), { message: `No ${kind} lanes are defined for ${target}.` });
  for (const name of ['test', 'windows', 'browser']) {
    assert.equal(ci.jobs[name].strategy.matrix.node, undefined);
    assert.equal(
      ci.jobs[name].steps.find((step) => step.uses?.startsWith('actions/setup-node@')).with['node-version-file'],
      '.node-version',
    );
    assert.ok(ci.jobs[name].steps.some((step) => step.run?.includes('ci:prepare')));
    assert.ok(ci.jobs[name].steps.some((step) => step.run?.includes('ci:verify')));
  }
  const siteBuild = ci.jobs.checks.steps.find((step) => step.run === 'npm run site:build');
  assert.equal(siteBuild?.if, "needs.changes.outputs.site == 'true'");
  assert.equal(classifyCheckout(['site/style.css']).site, true);
  assert.equal(completeScope([], { full: true }).site, true);
  assert.equal(classifyCheckout(['lense/panel-ui.mjs']).site, false);
  assert.equal(ci.on.workflow_call.inputs.full.default, true);
  assert.equal(ci.on.workflow_dispatch?.inputs?.full, undefined);
  assert.equal(githubScope({ inputs: { full: 'false' } }, 'workflow_dispatch', { GITHUB_SHA: 'abc' }).full, true);
});

test('CI dispatch inputs are exactly the inputs the change scope reads', () => {
  const ci = YAML.parse(
    fs.readFileSync(fileURLToPath(new URL('../.github/workflows/ci.yml', import.meta.url)), 'utf8'),
  );
  const scope = fs.readFileSync(fileURLToPath(new URL('../.github/scripts/change-scope.mjs', import.meta.url)), 'utf8');
  const declared = Object.keys(ci.on.workflow_dispatch?.inputs ?? {});
  const read = [...new Set([...scope.matchAll(/\bevent\.inputs\??\.(\w+)/g)].map((match) => match[1]))];
  assert.deepEqual(
    declared.toSorted((a, b) => a.localeCompare(b)),
    read.toSorted((a, b) => a.localeCompare(b)),
  );
});

test('verification receipts require an identical tree, toolchain, browser, fixtures and selected scope', async () => {
  const { matchingVerification } = await import('../scripts/ci.mjs');
  const identity = {
    tree: 'abc',
    node: 'v26.15.1',
    npm: '12.2.3',
    platform: 'win32',
    arch: 'x64',
    chromium: 'fixture:100:200',
    tedious: '20.3.8',
    clrSdk: 'digest',
    dotnet: '10.0.113',
    nodeOptions: '',
  };
  const scope = { lense: true },
    receipt = { identity, scope, full: false };
  assert.equal(matchingVerification(receipt, identity, scope), true);
  for (const field of Object.keys(identity))
    assert.equal(matchingVerification(receipt, { ...identity, [field]: 'changed' }, scope), false, field);
  assert.equal(matchingVerification(receipt, identity, { mirage: true }), false);
  assert.equal(matchingVerification({ ...receipt, full: true }, identity, { mirage: true }), true);
  assert.equal(
    matchingVerification({ ...receipt, full: true }, identity, { ...scope, full: true }),
    false,
    'an explicit full validation must execute again even for the identical source tree',
  );
  assert.equal(matchingVerification(receipt, null, scope), false);
});

test('starting a validation revokes previous evidence even when the rerun fails', async (t) => {
  const { consumeVerificationReceipt, matchingVerification } = await import('../scripts/ci.mjs');
  const directory = tempDirSync('paq-verification-receipt-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'verification.json');
  const identity = { tree: 'previously-passing-tree' };
  const scope = { lense: true };
  const passed = { identity, scope, full: true };
  fs.writeFileSync(file, JSON.stringify(passed));
  assert.throws(() => {
    assert.deepEqual(consumeVerificationReceipt(file), passed);
    throw new Error('a suite failed during the rerun');
  }, /suite failed/);
  assert.equal(fs.existsSync(file), false);
  assert.equal(matchingVerification(consumeVerificationReceipt(file), identity, scope), false);
});

test('malformed validation evidence is revoked', async (t) => {
  const { consumeVerificationReceipt } = await import('../scripts/ci.mjs');
  const directory = tempDirSync('paq-malformed-receipt-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'verification.json');
  const malformed = fs.openSync(file, 'wx');
  try {
    fs.writeFileSync(malformed, '{incomplete receipt');
  } finally {
    fs.closeSync(malformed);
  }
  assert.equal(consumeVerificationReceipt(file), undefined);
  assert.equal(fs.existsSync(file), false, 'malformed evidence is revoked too');
});

test('every PR retains all main CodeQL configurations regardless of changed languages or an empty diff', () => {
  const main = completeScope([], { full: true });
  assert.equal(main.codeql, true);
  assert.deepEqual(JSON.parse(main.languages), ['actions', 'csharp', 'javascript-typescript']);
  for (const files of [
    ['lense/panel-ui.mjs'],
    ['.github/workflows/ci.yml'],
    ['examples/project/Plugin.cs'],
    ['site/style.css'],
    ['docs/faq.md', 'README.md'],
    [],
  ]) {
    const scope = classifyCheckout(files);
    assert.equal(scope.codeql, true, JSON.stringify(files));
    assert.equal(scope.languages, main.languages, JSON.stringify(files));
  }
  assert.deepEqual(suitesForScope(classifyCheckout(['lense/panel-ui.mjs'])), ['lense']);
  assert.deepEqual(suitesForScope(classifyCheckout(['docs/faq.md'])), []);
  assert.deepEqual(suitesForScope(classifyCheckout([])), []);
  const security = YAML.parse(fs.readFileSync(new URL('../.github/workflows/security.yml', import.meta.url), 'utf8'));
  assert.equal(security.jobs.codeql.strategy.matrix.language, '${{ fromJSON(needs.changes.outputs.languages) }}');
  const analysis = security.jobs.codeql.steps.find((step) => step.uses?.startsWith('github/codeql-action/analyze@'));
  assert.equal(analysis.with.category, '/language:${{ matrix.language }}');
});

test('CI, Security, Sonar, and Docker cover main and all release lines', () => {
  for (const file of ['ci', 'security', 'sonarqube', 'docker']) {
    const workflow = YAML.parse(fs.readFileSync(new URL(`../.github/workflows/${file}.yml`, import.meta.url), 'utf8'));
    for (const branch of ['main', '0.9.9', '1.0.0', '1.0.1'])
      assert.ok(workflow.on.pull_request.branches.includes(branch), `${file}: ${branch}`);
    if (file === 'sonarqube')
      for (const branch of ['1.0.0', '1.0.1']) assert.ok(workflow.on.push.branches.includes(branch));
  }
});

test('the pre-push hook refuses a different pushed commit and allows branch deletions without validating source', (t) => {
  const { root, env, git, write } = hookFixture(t, { readyDependencies: true });
  const resultFile = path.join(root, 'push.json');
  const npmCli = path.join(root, 'fake-npm.mjs');
  write(
    'fake-npm.mjs',
    "import fs from 'node:fs'; fs.writeFileSync(process.env.HOOK_RESULT, JSON.stringify(process.argv.slice(2)));",
  );
  git('add', 'fake-npm.mjs');
  git('commit', '-qm', 'test: prepare fake push command');
  const run = (input) =>
    spawnSync(process.execPath, [path.join(root, 'scripts/git-hooks.mjs'), 'pre-push'], {
      cwd: root,
      input,
      env: { ...env, npm_execpath: npmCli, HOOK_RESULT: resultFile },
      encoding: 'utf8',
      windowsHide: true,
    });
  const other = run(`refs/heads/topic ${'a'.repeat(40)} refs/heads/topic ${'b'.repeat(40)}\n`);
  assert.equal(other.status, 1);
  assert.match(other.stderr, /checked-out commit/);
  assert.equal(fs.existsSync(resultFile), false);
  const deleted = run(`(delete) ${'0'.repeat(40)} refs/heads/topic ${'b'.repeat(40)}\n`);
  assert.equal(deleted.status, 0, deleted.stderr);
  assert.equal(fs.existsSync(resultFile), false);
  const current = run(`refs/heads/topic ${git('rev-parse', 'HEAD')} refs/heads/topic ${'b'.repeat(40)}\n`);
  assert.equal(current.status, 0, current.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(resultFile, 'utf8')), ['run', 'ci:verify', '--', '--pre-push']);
});

test('release targeting rejects detached HEAD, renamed refs, self-comparisons and multiple merge bases', () => {
  const topic = 'refs/heads/topic';
  const select = ({
    local = 'HEAD',
    remote = topic,
    branch = topic,
    version = '1.0.0',
    target = '1.0.0',
    base = 'parent',
  } = {}) => {
    const readGit = ([command]) => ({ 'symbolic-ref': branch, config: target, 'merge-base': base })[command];
    return releasePrBase([`${local} head ${remote} old`], 'head', version, readGit);
  };
  assert.equal(select(), 'parent');
  assert.equal(select({ local: topic }), 'parent');
  for (const options of [
    { branch: null },
    { branch: 'refs/heads/other' },
    { local: 'refs/heads/other' },
    { remote: 'refs/tags/v1.0.0' },
    { remote: 'refs/heads/1.0.0' },
    { version: 'preview' },
    { target: 'main' },
    { base: 'head' },
    { base: 'a\nb' },
    { base: null },
  ])
    assert.equal(select(options), undefined, JSON.stringify(options));
  assert.equal(releasePrBase([], 'head', '1.0.0'), undefined);
});

test('single-branch clones need a comparison even for full local validation', (t) => {
  const { root, git, write } = fixture(t);
  write('README.md', 'base');
  git('add', '.');
  git('commit', '-qm', 'docs: base');
  const base = git('rev-parse', 'HEAD');
  git('branch', '-M', 'main');
  git('checkout', '-qb', 'topic');
  write('README.md', 'topic');
  git('commit', '-qam', 'docs: topic');
  git('clone', '--quiet', '--single-branch', '--branch', 'topic', '.', 'clone');
  const plan = (values, full = false) =>
    selectVerificationScope(undefined, full, values, path.join(root, 'clone')).scope;
  const local = process.env.GITHUB_ACTIONS;
  try {
    process.env.GITHUB_ACTIONS = 'true';
    assert.equal(plan({}, true).full, true);
    delete process.env.GITHUB_ACTIONS;
    const fetch = ['fetch', 'origin', 'refs/heads/main:refs/remotes/origin/main'];
    git('-C', 'clone', 'fetch', 'origin', 'main');
    for (const run of [() => plan({ 'pre-push': true }), () => plan({}, true)]) {
      assert.throws(run, (error) => {
        assert.ok(error.message.includes(`git ${fetch.join(' ')}`), error.message);
        assert.doesNotMatch(error.message, /use --full/);
        return true;
      });
    }
    assert.equal(plan({ base: 'FETCH_HEAD' }, true).comparisonBase, base);
    git('-C', 'clone', ...fetch);
    assert.equal(plan({ 'pre-push': true }).comparisonBase, base);
    assert.equal(plan({}, true).comparisonBase, base);
  } finally {
    if (local === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = local;
  }
});

test('the scoped planner pins the whole topic range independently of the unpushed repeat set', (t) => {
  const { root, git, write } = fixture(t);
  write('README.md', 'initial');
  git('add', '.');
  git('commit', '-qm', 'docs: base');
  const base = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', base);
  write('scripts/ci.mjs', 'export const fixture = 1;');
  git('add', '.');
  git('commit', '-qm', 'test: edit tooling');
  // Use a disposable history while the planner reads the real toolkit package scripts.
  const original = process.env.PAQ_CI_REPEAT;
  process.env.PAQ_CI_REPEAT = '2';
  try {
    const plan = (values, full = false) => selectVerificationScope(undefined, full, values, root).scope;
    const push = { 'pre-push': true };
    assert.throws(() => plan({ base: 'nonexistent' }), /Cannot compare/);
    assert.equal(plan(push).policyTests, true);
    assert.equal(plan({}).localCodeql, true);
    assert.equal(plan({}, true).comparisonBase, base);
    write('test/day-session.test.mjs', 'export const fixture = 1;');
    git('add', '.');
    assert.throws(() => plan(push), /clean checkout/);
    assert.equal(plan({}, true).comparisonBase, undefined);
    assert.equal(plan({}, true).stagedSonarBase, base);
    git('commit', '-qm', 'test: add non-policy change');
    const scope = plan(push);
    assert.equal(scope.comparisonBase, base);
    assert.equal(scope.policyOnly, false);
    assert.equal(scope.localCodeql, false);
    assert.equal(scope.lense, true);
    assert.match(scope.changedDigest, /^[a-f0-9]{64}$/);
    git('update-ref', 'refs/remotes/origin/topic', 'HEAD');
    const pushed = plan(push);
    assert.equal(pushed.changedDigest, null);
    assert.equal(pushed.comparisonBase, base);
    assert.equal(pushed.lense, true);
  } finally {
    if (original === undefined) delete process.env.PAQ_CI_REPEAT;
    else process.env.PAQ_CI_REPEAT = original;
  }
});

test('a feature push uses only its explicit release PR target and keeps ambiguous pushes conservative', (t) => {
  const { root, env, git, write } = hookFixture(t, { readyDependencies: true });
  write('fake-npm.mjs', 'console.log(JSON.stringify(process.argv.slice(2)));');
  write('package.json', '{"name":"paqvilo","version":"1.0.0"}');
  git('add', '.');
  git('commit', '-qm', 'chore: release baseline');
  const release = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/1.0.0', release);
  git('checkout', '-qb', 'topic/feature');
  write('README.md', 'feature');
  git('commit', '-qam', 'docs: feature');
  const head = git('rev-parse', 'HEAD');
  const standard = ['run', 'ci:verify', '--', '--pre-push'];
  const ref = 'refs/heads/topic/feature';
  const push = (...targets) => {
    const result = spawnSync(process.execPath, ['scripts/git-hooks.mjs', 'pre-push'], {
      cwd: root,
      input: targets.map((target) => `${ref} ${head} ${target} ${release}\n`).join(''),
      env: { ...env, npm_execpath: path.join(root, 'fake-npm.mjs') },
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout.trim().split('\n').at(-1));
  };
  const configure = (target) => git('config', 'branch.topic/feature.gh-merge-base', target);
  assert.deepEqual(push(ref), standard, 'release ancestry alone does not establish PR intent');
  configure('1.0.0');
  assert.deepEqual(push(ref), [...standard, '--base', release]);
  assert.deepEqual(push('refs/heads/1.0.0'), standard);
  assert.deepEqual(push(ref, 'refs/heads/other'), standard);
  assert.deepEqual(push('refs/heads/main'), [...standard, '--base', release]);
  configure('HEAD');
  assert.deepEqual(push(ref), standard);
  configure('1.0.0');
  git('update-ref', '-d', 'refs/remotes/origin/1.0.0');
  assert.deepEqual(push(ref), standard, 'a missing remote target cannot narrow validation');
});

test('the pre-push hook qualifies an annotated tag by the commit it peels to', (t) => {
  const { root, env, git, write } = hookFixture(t, { readyDependencies: true });
  const resultFile = path.join(root, 'push.json');
  write(
    'fake-npm.mjs',
    "import fs from 'node:fs'; fs.writeFileSync(process.env.HOOK_RESULT, JSON.stringify(process.argv.slice(2)));",
  );
  git('add', 'fake-npm.mjs');
  git('commit', '-qm', 'test: prepare fake push command');
  git('tag', '-a', 'v-current', '-m', 'current release');
  git('tag', '-a', 'v-previous', '-m', 'previous release', 'HEAD~1');
  const push = (ref, oid) =>
    spawnSync(process.execPath, [path.join(root, 'scripts/git-hooks.mjs'), 'pre-push'], {
      cwd: root,
      input: `${ref} ${oid} ${ref} ${'0'.repeat(40)}\n`,
      env: { ...env, npm_execpath: path.join(root, 'fake-npm.mjs'), HOOK_RESULT: resultFile },
      encoding: 'utf8',
      windowsHide: true,
    });
  const current = push('refs/tags/v-current', git('rev-parse', 'refs/tags/v-current'));
  assert.equal(current.status, 0, current.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(resultFile, 'utf8')), ['run', 'ci:verify', '--', '--pre-push']);
  fs.rmSync(resultFile);
  const previous = push('refs/tags/v-previous', git('rev-parse', 'refs/tags/v-previous'));
  assert.equal(previous.status, 1);
  assert.match(previous.stderr, /checked-out commit/);
  assert.equal(fs.existsSync(resultFile), false);
  const missing = push('refs/tags/v-missing', 'c'.repeat(40));
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /does not peel to a commit/);

  write('package.json', '{"type":"module","version":"1.0.0"}');
  git('add', 'package.json');
  git('commit', '-qm', 'test: prepare versioned release');
  git('tag', '-a', 'v1.0.0', '-m', 'versioned release');
  const release = push('refs/tags/v1.0.0', git('rev-parse', 'refs/tags/v1.0.0'));
  assert.equal(release.status, 0, release.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(resultFile, 'utf8')), ['run', 'release:check']);
});

test('CI command rejects conflicting, incomplete and unknown options before running validation', () => {
  const script = fileURLToPath(new URL('../scripts/ci.mjs', import.meta.url));
  for (const args of [
    ['verify', '--unit', '--browser'],
    ['verify', '--suite'],
    ['verify', '--full', '--suite', 'lense'],
    ['verify', '--unknown'],
  ]) {
    // Rejection precedes any validation; the guard only ends a regression that starts validating this checkout.
    const result = spawnSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: CLI_HANG_GUARD_MS,
    });
    assert.equal(result.status, 1, args.join(' '));
    assert.doesNotMatch(result.stdout, /CI selection|completed without errors/);
  }
});

test('public entrypoints and project scaffolding retain installed-package smoke before merge', () => {
  for (const file of [
    'lense/cli.mjs',
    'lense/api.mjs',
    'lense/project-scaffold.mjs',
    'mirage/api.mjs',
    'mirage/cli.mjs',
    'bin/paqvilo.mjs',
    'test/public-api-contract.mjs',
  ])
    assert.equal(classifyCheckout([file]).smoke, true, file);
  assert.equal(classifyCheckout(['lense/panel-ui.mjs']).smoke, false);
});

test('fully staged validation uses the exact index tree and fails closed on worktree or untracked changes', async (t) => {
  const { validationTree } = await import('../scripts/ci.mjs');
  const { root, git, write } = fixture(t);
  write('tracked.txt', 'first');
  git('add', '.');
  git('commit', '-qm', 'test: initial tree');
  const first = validationTree({ directory: root });
  assert.equal(first, git('rev-parse', 'HEAD^{tree}'));
  write('tracked.txt', 'second');
  assert.equal(validationTree({ directory: root, allowStaged: true }), null, 'unstaged bytes cannot be qualified');
  git('add', 'tracked.txt');
  assert.equal(validationTree({ directory: root }), null, 'ordinary pre-push still requires clean HEAD');
  const staged = validationTree({ directory: root, allowStaged: true });
  assert.equal(staged, git('write-tree'));
  assert.notEqual(staged, first);
  write('untracked.txt', 'untracked');
  assert.equal(validationTree({ directory: root, allowStaged: true }), null);
  fs.unlinkSync(path.join(root, 'untracked.txt'));
  git('commit', '-qm', 'test: committed verified tree');
  assert.equal(
    validationTree({ directory: root }),
    staged,
    'the final logical commit matches the verified staged tree',
  );
});

test('pre-push rejects both unstaged and staged differences from pushed HEAD, including main', (t) => {
  const { root, env, git, write } = hookFixture(t, { readyDependencies: true });
  git('branch', '-M', 'main');
  const cli = path.join(root, 'fake-npm.mjs');
  write('fake-npm.mjs', 'process.exit(99);');
  git('add', 'fake-npm.mjs');
  git('commit', '-qm', 'test: fake npm');
  const run = () =>
    spawnSync(process.execPath, [path.join(root, 'scripts/git-hooks.mjs'), 'pre-push'], {
      cwd: root,
      input: `refs/heads/main ${git('rev-parse', 'HEAD')} refs/heads/main ${'0'.repeat(40)}\n`,
      env: { ...env, npm_execpath: cli },
      encoding: 'utf8',
      windowsHide: true,
    });
  write('README.md', 'updated');
  for (const staged of [false, true]) {
    if (staged) git('add', 'README.md');
    const result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /clean worktree and index/);
  }
});

test('no dotnet restore or build of the CI commands and SDK gates leaves a shared build server behind', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const gates = fs
    .globSync('mirage/test-sdk/*/gate.test.mjs', { cwd: root })
    .filter((file) => /'dotnet'|buildDotnetProject/.test(fs.readFileSync(path.join(root, file), 'utf8')));
  assert.ok(gates.length > 0);
  for (const file of ['scripts/ci.mjs', 'scripts/sdk-preparation.mjs', 'mirage/test-sdk/dotnet-gate.mjs', ...gates]) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    const calls = [...source.matchAll(/'dotnet',\s*\[(?!'--(?:version|list-runtimes)')[^\]]*\]/g)].map(
      ([call]) => call,
    );
    const builds = calls.filter((call) => !/'list'/.test(call));
    if (gates.includes(file)) assert.match(source, /\bbuildDotnetProject\(/, file);
    else assert.ok(builds.length > 0, file);
    for (const call of builds) assert.match(call, /'--disable-build-servers'/, file);
  }
});

test('SDK fixtures reject stale DLL bytes and compiler pinning matches every CLR-capable CI lane', async (t) => {
  const { verifyClrSdk } = await import('../scripts/ci.mjs');
  const { root, write } = fixture(t);
  write('fixture.dll', 'invented stale SDK bytes');
  assert.throws(() => verifyClrSdk(path.join(root, 'fixture.dll')), /DLL digest mismatch/);
  const pin = JSON.parse(fs.readFileSync(new URL('../global.json', import.meta.url), 'utf8'));
  // Servicing patches of the pinned feature band are accepted; another band, minor or major is refused.
  assert.deepEqual(pin.sdk, { version: '11.0.100', rollForward: 'latestPatch', allowPrerelease: false });
  const { dotnetSatisfies } = await import('../scripts/ci.mjs');
  assert.equal(dotnetSatisfies('11.0.100', '11.0.100'), true);
  assert.equal(dotnetSatisfies('11.0.100', '11.0.101'), true);
  for (const other of ['11.0.099', '11.0.200', '11.1.100', '10.0.404', '11.0.100-preview.1', ''])
    assert.equal(dotnetSatisfies('11.0.100', other), false, other);
  const ci = YAML.parse(fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  for (const name of ['test', 'windows', 'browser']) {
    const setup = ci.jobs[name].steps.find((step) => step.uses?.startsWith('actions/setup-dotnet@'));
    assert.equal(setup.if, "matrix.suite != 'lense'");
    assert.equal(setup.with['global-json-file'], 'global.json');
    assert.match(setup.uses, /@[a-f0-9]{40}$/);
  }
});

test('staged fixture imports use staged toolkit sources and locked registry dependencies', (t) => {
  const { root, git, write, run, assertCleaned } = hookFixture(t, { readyDependencies: true });
  write('.gitignore', 'node_modules/\n');
  write(
    'package.json',
    JSON.stringify({ name: 'paqvilo', type: 'module', exports: { './contract': './contract.mjs' } }),
  );
  write('contract.mjs', "export const value = 'staged';");
  for (const project of ['examples/project', 'examples/company-operations']) {
    write(
      project + '/package.json',
      JSON.stringify({ name: 'invented-fixture', type: 'module', dependencies: { paqvilo: 'file:../..' } }),
    );
    write(project + '/check.mjs', "export { value } from 'paqvilo/contract';");
    const modules = path.join(root, project, 'node_modules');
    fs.mkdirSync(modules, { recursive: true });
    fs.symlinkSync(root, path.join(modules, 'paqvilo'), process.platform === 'win32' ? 'junction' : 'dir');
  }
  const registryProjects = ['mirage/test-sdk/dynamics-web-api', 'examples/implicit-grant/functions'];
  for (const sdk of registryProjects) {
    write(
      sdk + '/package.json',
      JSON.stringify({ name: 'invented-sdk', type: 'module', dependencies: { 'invented-registry': '1.0.0' } }),
    );
    write(
      sdk + '/package-lock.json',
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': {},
          'node_modules/invented-registry': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/invented-registry/-/invented-registry-1.0.0.tgz',
          },
        },
      }),
    );
    write(
      sdk + '/node_modules/invented-registry/package.json',
      JSON.stringify({ name: 'invented-registry', version: '1.0.0', type: 'module', exports: './index.mjs' }),
    );
    write(sdk + '/node_modules/invented-registry/index.mjs', "export const vendor = 'invented registry dependency';");
    write(sdk + '/check.mjs', "export { vendor } from 'invented-registry';");
  }
  git('add', '.');
  write('contract.mjs', "export const value = 'UNSTAGED';");
  const cli = path.join(root, 'fake-npm.mjs');
  write(
    'fake-npm.mjs',
    `import fs from 'node:fs'; import path from 'node:path'; import assert from 'node:assert/strict'; import { pathToFileURL } from 'node:url';
    const snapshot = fs.realpathSync('.');
    for (const project of ['examples/project','examples/company-operations']) {
      assert.equal(fs.realpathSync(path.join(project,'node_modules/paqvilo')), snapshot);
      assert.equal((await import(pathToFileURL(path.resolve(project,'check.mjs')).href)).value, 'staged');
    }
    for (const project of ${JSON.stringify(registryProjects)})
      assert.equal((await import(pathToFileURL(path.resolve(project, 'check.mjs')).href)).vendor, 'invented registry dependency');
  `,
  );
  const result = run({ npm_execpath: cli });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(root, 'contract.mjs'), 'utf8'), "export const value = 'UNSTAGED';");
  for (const project of registryProjects)
    assert.equal(
      fs.readFileSync(path.join(root, project, 'node_modules/invented-registry/index.mjs'), 'utf8'),
      "export const vendor = 'invented registry dependency';",
    );
  assertCleaned();
});

test('Mirage lanes on every platform and Windows examples require the verified CLR fixture', async () => {
  const { requiresClrFixture } = await import('../scripts/ci.mjs');
  for (const suite of ['mirage', 'examples', 'all']) assert.equal(requiresClrFixture(suite, 'win32'), true);
  for (const suite of ['lense', 'quality']) assert.equal(requiresClrFixture(suite, 'win32'), false);
  for (const suite of ['mirage', 'all']) assert.equal(requiresClrFixture(suite, 'linux'), true);
  for (const suite of ['examples', 'lense', 'quality']) assert.equal(requiresClrFixture(suite, 'linux'), false);
  const source = fs.readFileSync(new URL('../scripts/ci.mjs', import.meta.url), 'utf8');
  assert.match(source, /if \(requiresClrFixture\(suite\)\) await clrFixture\(\)/);
  assert.match(
    source,
    /if \(requiresClrFixture\(suite\)\) requireClrFixtureFile\(\{ required: process\.platform === 'win32' \}\);/,
  );
  assert.match(
    source,
    /function requireClrFixtureFile\(\{ required = true \} = \{\}\) \{[\s\S]*?if \(!required\) return;[\s\S]*?verifyClrSdk\(sdk\);[\s\S]*?environment\('PAQ_TEST_XRM_SDK', sdk\)/,
  );
});

test('full and applicable scoped PR runs require locked SDK clients on Windows and Linux', async () => {
  const { fullSdkGate } = await import('../scripts/ci.mjs');
  assert.equal(fullSdkGate(completeScope([], { full: true }), 'win32'), true);
  assert.equal(fullSdkGate(completeScope([], { full: true }), 'linux'), true);
  assert.equal(fullSdkGate(completeScope([], { full: true }), 'darwin'), true);
  assert.equal(fullSdkGate(classifyCheckout(['lense/panel-ui.mjs']), 'win32'), false);
  assert.equal(fullSdkGate(classifyCheckout(['package.json']), 'win32'), true);
  const ci = YAML.parse(fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  // Exactly one job per platform prepares and runs the SDK clients, whenever the SDK gate applies.
  const applies = "needs.changes.outputs.sdk == 'true'";
  for (const job of ['sdk-linux', 'sdk-windows']) {
    assert.equal(ci.jobs[job].if, applies, job);
    assert.equal(ci.jobs[job].needs, 'changes', job);
    assert.equal(ci.jobs[job].strategy, undefined, `${job} runs once`);
  }
  const windowsSdk = ci.jobs['sdk-windows'].steps;
  assert.equal(ci.jobs['sdk-windows']['runs-on'], 'windows-2025');
  const step = windowsSdk.find((step) => step.run === 'node scripts/ci.mjs sdk');
  assert.equal(step?.name, 'Verify the full Windows SDK clients and storage volume');
  assert.equal(step.if, undefined, 'the job condition alone decides the gate');
  const prepare = windowsSdk.find((step) => step.name === 'Release port 80 for the ServiceClient gate');
  assert.equal(prepare?.if, "runner.environment == 'github-hosted'");
  assert.equal(prepare.shell, 'pwsh');
  assert.ok(windowsSdk.indexOf(prepare) < windowsSdk.indexOf(step));
  assert.match(prepare.run, /net stop http \/y/);
  assert.match(prepare.run, /Port 80 is still held/);
  // Both platforms prepare the gate alone, without the fixture archives of the Mirage unit lane.
  const prepared = windowsSdk.findIndex((step) => step.run === 'npm run ci:sdk:prepare');
  assert.ok(ci.jobs['sdk-linux'].steps.some((step) => step.run === 'npm run ci:sdk:prepare'));
  assert.ok(prepared >= 0 && prepared < windowsSdk.indexOf(prepare), 'the SDK clients are prepared before the gate');
  assert.equal(windowsSdk[prepared].if, undefined);
  const python = windowsSdk.findIndex((step) => step.uses?.startsWith('actions/setup-python@'));
  assert.ok(python >= 0 && python < prepared, 'the Python client has its interpreter before preparation');
  assert.equal(windowsSdk[python].if, undefined);
  assert.equal(windowsSdk[python].with['python-version'], '3.15');
  // No unit, browser or other job carries the gate or its preparation beside its own work.
  for (const [name, job] of Object.entries(ci.jobs)) {
    if (name === 'sdk-linux' || name === 'sdk-windows') continue;
    for (const entry of job.steps)
      assert.doesNotMatch(entry.run ?? '', /ci\.mjs sdk\b|ci:sdk|--sdk\b/, `${name}: ${entry.name}`);
    assert.ok(!job.steps.some((entry) => entry.uses?.startsWith('actions/setup-python@')), name);
  }
  const { validationSteps } = await import('../scripts/ci.mjs');
  const sdkSteps = (scope, platform) =>
    validationSteps(scope, [], {}, platform).filter((step) => step.label === 'sdk gates');
  assert.deepEqual(sdkSteps(completeScope([], { full: true }), 'win32')[0]?.commands, [['scripts/ci.mjs', 'sdk']]);
  assert.deepEqual(sdkSteps(completeScope([], { full: true }), 'linux')[0]?.commands, [['scripts/ci.mjs', 'sdk']]);
  assert.deepEqual(sdkSteps(classifyCheckout(['lense/panel-ui.mjs']), 'win32'), []);
  const source = fs.readFileSync(new URL('../scripts/ci.mjs', import.meta.url), 'utf8');
  assert.match(source, /cert-auth\/Gate\/Gate\.csproj', '--locked-mode'/);
});

// @test-kind tooling: the order, the limit and the failure report of the SDK gate runner, with invented gates
test('SDK gates run the port 80 gate alone, the others within the limit, and report every failure with its own output', async () => {
  const { runSdkGates, sdkGateLimit } = await import('../scripts/ci.mjs');
  // One gate per two CPUs of the step: two on a 4-vCPU hosted runner and for one validation slot of four CPUs.
  assert.equal(sdkGateLimit({}, 4), 2);
  assert.equal(sdkGateLimit({}, 2), 1);
  assert.equal(sdkGateLimit({}, 1), 1);
  assert.equal(sdkGateLimit({}, 20), 10);
  assert.equal(sdkGateLimit({ PAQ_TEST_PROCESS_SLOTS: '1' }, 20), 2);
  assert.equal(sdkGateLimit({ PAQ_TEST_PROCESS_SLOTS: '2' }, 20), 4);
  assert.equal(sdkGateLimit({ PAQ_TEST_PROCESS_SLOTS: '9' }, 4), 2);
  assert.equal(sdkGateLimit({ PAQ_TEST_PROCESS_SLOTS: '0' }, 4), 2);

  // Each invented command waits for the test to end it, so the test decides what runs at the same time.
  const running = new Map();
  const events = [];
  const waiters = [];
  const started = (names) =>
    new Promise((resolve) => {
      const ready = () => names.every((name) => running.has(name)) && (resolve(), true);
      if (!ready()) waiters.push(ready);
    });
  const start = ([name], output) =>
    new Promise((resolve) => {
      events.push(`start ${name}`);
      output.push(Buffer.from(`${name} out\n`), `${name} err`);
      running.set(name, (status) => {
        running.delete(name);
        events.push(`end ${name}`);
        resolve(status);
      });
      for (const ready of waiters.splice(0)) if (!ready()) waiters.push(ready);
    });
  const end = (name, status = 0) => running.get(name)(status);
  const written = [];
  let audited = 0;
  const audit = async () => {
    assert.deepEqual([...running.keys()], [], 'nothing runs beside the gate that runs alone');
    audited += 1;
  };
  const refuse = async () => {
    throw new Error('advisory found');
  };
  const gates = [
    { label: 'first', commands: [['first-a'], ['first-b']] },
    { label: 'port', alone: true, commands: [['port-a'], audit, ['port-b']] },
    { label: 'second', commands: [['second-a'], ['second-never']] },
    { label: 'third', commands: [refuse, ['third-never']] },
    { label: 'fourth', commands: [['fourth-a']] },
  ];
  const run = runSdkGates(gates, { limit: 2, start, write: (text) => written.push(text) });
  const outcome = run.then(
    () => null,
    (error) => error,
  );

  await started(['port-a']);
  assert.deepEqual([...running.keys()], ['port-a'], 'the gate that runs alone starts first, with nothing beside it');
  end('port-a');
  await started(['port-b']);
  assert.equal(audited, 1);
  assert.deepEqual([...running.keys()], ['port-b']);
  end('port-b');
  await started(['first-a', 'second-a']);
  assert.deepEqual([...running.keys()], ['first-a', 'second-a'], 'two gates at once, in the order given');
  // A failed command ends its gate; the freed place goes to the next gate, whose own failure does not stop the rest.
  end('second-a', 3);
  await started(['first-a', 'fourth-a']);
  assert.deepEqual([...running.keys()], ['first-a', 'fourth-a']);
  end('fourth-a');
  end('first-a');
  await started(['first-b']);
  assert.deepEqual([...running.keys()], ['first-b']);
  end('first-b');

  const error = await outcome;
  assert.equal(error?.message, 'SDK gates failed: second: second-a failed (3); third: refuse failed (advisory found).');
  assert.ok(!events.some((event) => event.includes('never')), 'a gate stops at its first failed command');
  // Each gate's output is one piece: nothing of another gate inside it, and its result on the last line.
  const pieces = written.filter((text) => text.includes(': output\n'));
  assert.deepEqual(
    pieces.map((text) => text.split('\n')[0]),
    ['port', 'second', 'third', 'fourth', 'first'].map((label) => `[ci] sdk gate ${label}: output`),
  );
  const piece = (label) => pieces.find((text) => text.startsWith(`[ci] sdk gate ${label}: output\n`));
  assert.match(
    piece('first'),
    /^\[ci\] sdk gate first: output\nfirst-a out\nfirst-a err\[ci\] first-a \(\d+\.\d s\)\nfirst-b out\nfirst-b err\[ci\] first-b \(\d+\.\d s\)\n\[ci\] ✔ sdk gate first \(\d+\.\d s\)\n$/,
  );
  assert.equal(
    piece('second'),
    '[ci] sdk gate second: output\nsecond-a out\nsecond-a err\n[ci] ✖ sdk gate second: second-a failed (3)\n',
  );
  assert.equal(piece('third'), '[ci] sdk gate third: output\n[ci] ✖ sdk gate third: refuse failed (advisory found)\n');
  assert.match(piece('port'), /port-a out\n[^]*\[ci\] audit \(\d+\.\d s\)\nport-b out\n[^]*\[ci\] ✔ sdk gate port \(/);

  // A run without a failure resolves, and a limit of one runs the gates one after another.
  const order = [];
  await runSdkGates(
    [
      { label: 'a', commands: [['a']] },
      { label: 'b', alone: true, commands: [['b']] },
      { label: 'c', commands: [['c']] },
    ],
    {
      limit: 1,
      start: async ([name]) => {
        order.push(name);
        return 0;
      },
      write: () => {},
    },
  );
  assert.deepEqual(order, ['b', 'a', 'c']);
});

// @test-kind tooling: what the SDK gate runner prints of a gate that has not ended, with invented gates
test('an SDK gate that has not ended shows the output it has so far, after a while and when the run is interrupted', async () => {
  const { runSdkGates, showRunningSdkGates } = await import('../scripts/ci.mjs');
  const written = [];
  const watchers = [];
  const write = (text) => {
    written.push(text);
    for (const watch of watchers.splice(0)) if (!watch(text)) watchers.push(watch);
  };
  const wrote = (pattern) =>
    new Promise((resolve) => watchers.push((text) => pattern.test(text) && (resolve(text), true)));
  const ends = new Map();
  const outputs = new Map();
  const startedAll = new Promise((resolve) => {
    outputs.resolve = resolve;
  });
  const start = ([name], output) =>
    new Promise((resolve) => {
      output.push(`${name} first\n`);
      outputs.set(name, output);
      ends.set(name, resolve);
      if (outputs.has('slow') && outputs.has('quick')) outputs.resolve();
    });
  // The gate that never ends by itself is shown while it runs; the interval is not a limit, so the gate goes on.
  const firstShown = wrote(/^\[ci\] sdk gate slow: output so far \(still running after /);
  const run = runSdkGates(
    [
      { label: 'slow', commands: [['slow']] },
      { label: 'quick', commands: [['quick']] },
    ],
    { limit: 2, start, write, interval: 20 },
  );
  await startedAll;
  assert.match(
    await firstShown,
    /^\[ci\] sdk gate slow: output so far \(still running after \d+\.\d s\)\nslow first\n$/,
  );
  // A later piece holds only what was not shown before, and a piece without news is its heading alone.
  outputs.get('slow').push(Buffer.from('slow second'));
  assert.match(
    await wrote(/^\[ci\] sdk gate slow: output so far [^\n]*\nslow second\n$/),
    /^\[ci\] sdk gate slow: output so far \(still running after \d+\.\d s\)\nslow second\n$/,
  );
  await wrote(/^\[ci\] sdk gate slow: output so far \(still running after \d+\.\d s\)\n$/);

  // An interrupted run shows every gate that is running, each under its own heading, and none that has ended.
  ends.get('quick')(0);
  await wrote(/sdk gate quick \(/);
  outputs.get('slow').push('slow third\n');
  written.length = 0;
  showRunningSdkGates('interrupted');
  assert.deepEqual(written, ['[ci] sdk gate slow: output so far (interrupted)\nslow third\n']);

  outputs.get('slow').push('slow last\n');
  ends.get('slow')(0);
  await run;
  const last = written.findLast((text) => text.startsWith('[ci] sdk gate slow: output'));
  assert.match(
    last,
    /^\[ci\] sdk gate slow: output \(the rest\)\nslow last\n\[ci\] slow \(\d+\.\d s\)\n\[ci\] ✔ sdk gate slow \(\d+\.\d s\)\n$/,
  );
  const all = written.join('');
  assert.equal(all.split('slow last\n').length, 2, 'no output is printed twice');
  written.length = 0;
  showRunningSdkGates('interrupted');
  assert.deepEqual(written, [], 'a gate that ended is no longer shown');
});

// @test-kind tooling: the SDK gate runner with a real command that leaves a process holding its output, and under a real interruption
test('an SDK gate ends with its command, not with a process the command left behind, and an interruption prints its output', async (t) => {
  const { runSdkGates } = await import('../scripts/ci.mjs');
  const directory = tempDirSync('paqvilo-gate-left-');
  const record = path.join(directory, 'pid');
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  t.after(() => {
    for (const name of ['pid', 'hung'])
      try {
        process.kill(Number(fs.readFileSync(path.join(directory, name), 'utf8')));
      } catch {
        // Not started, or already gone.
      }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  // The command ends with status 0 and leaves a process that keeps its output open for ten minutes.
  const leaves = `
    const { spawn } = require('node:child_process');
    const left = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], {
      stdio: ['ignore', 'inherit', 'inherit'],
      detached: true,
      windowsHide: true,
    });
    left.unref();
    require('node:fs').writeFileSync(${JSON.stringify(record)}, String(left.pid));
    console.log('gate done');
  `;
  const command = path.join(directory, 'leaves.cjs');
  fs.writeFileSync(command, leaves);
  const written = [];
  await runSdkGates([{ label: 'left', commands: [[process.execPath, command]] }], {
    limit: 1,
    write: (text) => written.push(text),
  });
  assert.ok(alive(Number(fs.readFileSync(record, 'utf8'))), 'the gate did not wait for the process left behind');
  const piece = written.find((text) => text.startsWith('[ci] sdk gate left: output\n'));
  assert.match(
    piece,
    /^\[ci\] sdk gate left: output\ngate done\n\n\[ci\] [^\n]+ ended; a process it started still holds its output and is not waited for\n\[ci\] [^\n]+ \(\d+\.\d s\)\n\[ci\] ✔ sdk gate left \(\d+\.\d s\)\n$/,
  );

  // A run that is interrupted while a gate hangs: the runner exits, and what the gate printed is in its output.
  const ci = new URL('../scripts/ci.mjs', import.meta.url).href;
  const hung = path.join(directory, 'hung');
  const hangs = `
    const fs = require('node:fs');
    const parent = process.ppid;
    setInterval(() => {
      try { process.kill(parent, 0); } catch { process.exit(0); }
    }, 100);
    setTimeout(() => process.exit(0), 600000);
    console.log('hung gate says hello');
    fs.writeFileSync(${JSON.stringify(hung)}, String(process.pid));
  `;
  const script = `
    import fs from 'node:fs';
    import { endOnShutdown, runSdkGates } from ${JSON.stringify(ci)};
    endOnShutdown(async () => {});
    // The interruption comes once the gate's line was read, which a piece of its output shows.
    const write = (text) => {
      fs.writeSync(1, text);
      if (text.includes('hung gate says hello')) process.emit('SIGINT');
    };
    runSdkGates(
      [{ label: 'hung', commands: [[process.execPath, '-e', ${JSON.stringify(hangs)}]] }],
      { limit: 1, write, interval: 50 },
    ).catch(() => {});
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: CLI_HANG_GUARD_MS,
  });
  assert.equal(result.status, 130, result.stderr);
  assert.match(
    result.stdout,
    /^\[ci\] sdk gate hung: started\n(?:\[ci\] sdk gate hung: output so far \(still running after [^\n]+\)\n)*\[ci\] sdk gate hung: output so far \(still running after [^\n]+\)\nhung gate says hello\n\[ci\] sdk gate hung: output so far \(interrupted\)\n/,
  );
});

// @test-kind tooling: where the dependency audits join the steps of a local run, with invented steps
test('the dependency audits are a step beside the lanes, after a scan that must start the queue', async () => {
  const { withOnlineChecks } = await import('../scripts/ci.mjs');
  const audits = {
    label: 'dependency audits',
    commands: [
      ['npm-cli.js', 'run', 'audit:dependencies'],
      ['npm-cli.js', 'audit', 'signatures'],
      ['npm-cli.js', 'audit', 'signatures', '--prefix', 'mirage'],
      ['npm-cli.js', 'audit', 'signatures', '--prefix', 'examples/implicit-grant/functions'],
    ],
  };
  const lane = { label: 'lense unit', commands: [['scripts/ci.mjs', 'verify']] };
  const kinds = { label: 'test kinds', commands: [['scripts/check-test-tags.mjs']] };
  const steps = [kinds, lane];
  assert.deepEqual(withOnlineChecks(steps, 'npm-cli.js'), [audits, kinds, lane]);
  assert.deepEqual(steps, [kinds, lane], 'the given steps are not changed');
  // Every audit command of the step is fatal: the scheduler stops a step at its first failed command and fails the run.
  const scan = { label: 'codeql', overlap: 2, commands: [['scripts/codeql.mjs']] };
  assert.deepEqual(withOnlineChecks([scan, kinds, lane], 'npm-cli.js'), [scan, audits, kinds, lane]);
  const alone = { label: 'codeql', exclusive: true, commands: [['scripts/codeql.mjs']] };
  assert.deepEqual(withOnlineChecks([alone, lane], 'npm-cli.js'), [alone, audits, lane]);
  assert.deepEqual(withOnlineChecks([alone], 'npm-cli.js'), [alone, audits]);
  assert.deepEqual(withOnlineChecks([], 'npm-cli.js'), [audits]);
  // A reused receipt runs no step, so its audits run before the receipt is accepted.
  const source = fs.readFileSync(new URL('../scripts/ci.mjs', import.meta.url), 'utf8');
  assert.match(
    source,
    /if \(canReuseVerification\([^)]*\)\) \{\s*(?:\/\/[^\n]*\n\s*)*if \(scope\.dependencies\) \{\s*runOnlineChecks\(\);\s*securityChecked = true;\s*\}\s*await recheckReceipt\(/,
  );
  assert.match(
    source,
    /runSteps\(scope\.dependencies && !securityChecked \? withOnlineChecks\(steps\) : steps, jobs\)/,
  );
});

// @test-kind tooling: which example lane prepares and requires the SDK projection driver
test('only the unit lane of the examples builds and requires the SDK projection driver', () => {
  const source = fs.readFileSync(new URL('../scripts/ci.mjs', import.meta.url), 'utf8');
  assert.match(source, /if \(unit && process\.platform === 'win32' && \['examples', 'all'\]\.includes\(suite\)\) \{/);
  assert.match(source, /if \(unit && unitPlatformNeedsSdk\(\)\) requireSdkProjectionDriver\(\);/);
  // Each file is named whole: a folder named here would make every file below it an input of this suite.
  const manifest = new URL('../examples/company-operations/package.json', import.meta.url);
  const harness = new URL('../examples/company-operations/portal-harness/browser.test.mjs', import.meta.url);
  const { scripts } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  assert.equal(scripts['test:browser'], 'node --test --test-timeout=300000 portal-harness/browser.test.mjs');
  assert.doesNotMatch(fs.readFileSync(harness, 'utf8'), /SdkProbes/i);
  for (const file of fs.readdirSync(new URL('../examples/project/test/', import.meta.url)))
    if (file.includes('browser'))
      assert.doesNotMatch(
        fs.readFileSync(new URL(`../examples/project/test/${file}`, import.meta.url), 'utf8'),
        /SdkProbes/i,
        file,
      );
});

test('example preparation removes stale local dependencies without following junctions and prepared imports match the lock', async (t) => {
  const { resetExampleModules, requireExampleBrowserDependency } = await import('../scripts/ci.mjs');
  const directory = tempDirSync('paq-example-deps-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const checkout = path.join(directory, 'checkout'),
    project = path.join(checkout, 'examples/project');
  const outside = path.join(directory, 'outside');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'untouched');
  fs.symlinkSync(outside, path.join(project, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  resetExampleModules(checkout);
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'untouched');
  assert.equal(fs.existsSync(path.join(project, 'node_modules')), false);
  const install = (base, version) => {
    const packageDirectory = path.join(base, 'node_modules/playwright-core');
    fs.mkdirSync(packageDirectory, { recursive: true });
    fs.writeFileSync(path.join(packageDirectory, 'package.json'), JSON.stringify({ name: 'playwright-core', version }));
  };
  fs.writeFileSync(path.join(project, 'package.json'), '{}');
  fs.writeFileSync(
    path.join(checkout, 'paqvilo-lock.json'),
    JSON.stringify({ packages: { 'node_modules/playwright-core': { version: '1.64.1' } } }),
  );
  install(checkout, '1.64.1');
  install(project, '1.63.0');
  assert.throws(() => requireExampleBrowserDependency('examples/project', checkout), /resolved Playwright/);
  resetExampleModules(checkout);
  assert.doesNotThrow(() => requireExampleBrowserDependency('examples/project', checkout));
});

test('Git status probes fail closed without refreshing the index with optional locks', async (t) => {
  const { checkedGitStatus, validationTree } = await import('../scripts/ci.mjs');
  const directory = tempDirSync('paq-git-status-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  assert.throws(() => checkedGitStatus(directory), /Cannot determine Git worktree status/);
  assert.throws(() => checkedGitStatus(path.join(directory, 'missing')), /Cannot determine Git worktree status/);
  assert.equal(validationTree({ directory }), null);
  const init = spawnSync('git', ['init', '--quiet'], { cwd: directory, windowsHide: true });
  assert.equal(init.status, 0);
  assert.equal(checkedGitStatus(directory), '');
  const lock = path.join(directory, '.git/index.lock');
  fs.writeFileSync(lock, 'another operation owns this lock');
  assert.equal(checkedGitStatus(directory), '');
  assert.equal(fs.readFileSync(lock, 'utf8'), 'another operation owns this lock');
  for (const file of ['scripts/ci.mjs', 'scripts/git-hooks.mjs', '.github/scripts/change-scope.mjs']) {
    const source = fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
    const calls = [...source.matchAll(/spawnSync\(\s*'git',(?:[ \t]*\/\/[^\n]*)?\s*([^\n]+)/g)];
    assert.ok(calls.length > 0, file);
    for (const call of calls) assert.match(call[1], /^\['--no-optional-locks'/, file);
  }
});

test('package export targets replace every wildcard using the literal imported subpath', (t) => {
  const { root, write } = fixture(t);
  write(
    'package.json',
    JSON.stringify({ name: 'paqvilo', exports: { './generated/*': './lense/generated/*/copy/*.mjs' } }),
  );
  write('lense/generated/$&/copy/$&.mjs', 'export const value = 1;');
  write('examples/project/test/generated.test.mjs', "import { value } from 'paqvilo/generated/$&';");
  assert.deepEqual(suitesForScope(completeScope(['lense/generated/$&/copy/$&.mjs'], { root })), ['lense', 'examples']);
});

test('workflow tools pin every supported platform and an unsupported platform names that set', async () => {
  const { assets, workflowTools } = await import('../scripts/check-workflows.mjs');
  const expectedNames = {
    actionlint: {
      'win32-x64': 'actionlint_1.7.12_windows_amd64.zip',
      'linux-x64': 'actionlint_1.7.12_linux_amd64.tar.gz',
      'linux-arm64': 'actionlint_1.7.12_linux_arm64.tar.gz',
      'darwin-x64': 'actionlint_1.7.12_darwin_amd64.tar.gz',
      'darwin-arm64': 'actionlint_1.7.12_darwin_arm64.tar.gz',
    },
    shellcheck: {
      'win32-x64': 'shellcheck-v0.12.0.zip',
      'linux-x64': 'shellcheck-v0.12.0.linux.x86_64.tar.gz',
      'linux-arm64': 'shellcheck-v0.12.0.linux.aarch64.tar.gz',
      'darwin-x64': 'shellcheck-v0.12.0.darwin.x86_64.tar.gz',
      'darwin-arm64': 'shellcheck-v0.12.0.darwin.aarch64.tar.gz',
    },
  };
  const platforms = Object.keys(expectedNames.actionlint);
  assert.deepEqual(Object.keys(assets).sort(), [...platforms].sort());
  const versions = { actionlint: '1.7.12', shellcheck: '0.12.0' };
  for (const platform of platforms) {
    const [os, arch] = platform.split('-');
    assert.equal(workflowTools(os, arch), assets[platform], platform);
    for (const tool of ['actionlint', 'shellcheck']) {
      const [version, url, digest, executable, archiveName] = assets[platform][tool];
      const unixPath = tool === 'actionlint' ? 'actionlint' : 'shellcheck-v0.12.0/shellcheck';
      assert.equal(executable, os === 'win32' ? tool + '.exe' : unixPath, `${tool} ${platform} executable`);
      assert.equal(version, versions[tool], `${tool} ${platform} version`);
      // Only the API asset form receives the token, so every platform downloads through it.
      assert.match(
        url,
        /^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/releases\/assets\/\d+$/,
        `${tool} ${platform}`,
      );
      assert.match(digest, /^[a-f0-9]{64}$/, `${tool} ${platform} digest`);
      assert.equal(archiveName, expectedNames[tool][platform], `${tool} ${platform} asset`);
    }
  }
  assert.throws(
    () => workflowTools('freebsd', 'x64'),
    (error) => platforms.every((platform) => error.message.includes(platform)) && !/container/.test(error.message),
  );
});

// An invented tool in a temporary cache: its archive bytes are the pin, so nothing here is an upstream release.
function inventedTool(t) {
  const cache = tempDirSync('paqvilo-tool-cache-');
  t.after(() => fs.rmSync(cache, { recursive: true, force: true }));
  const bytes = Buffer.from('invented workflow tool archive');
  const pin = createHash('sha256').update(bytes).digest('hex');
  const specification = ['1.0.0', 'https://api.github.com/repos/owner/tool/releases/assets/1', pin, 'tool', 'tool.zip'];
  const directory = path.join(cache, `tool-1.0.0-${process.platform}-${process.arch}`);
  const calls = [];
  const replying = (status) => async (url, init) => {
    calls.push({ url, authorization: new Headers(init.headers).get('authorization') });
    return new Response(null, { status });
  };
  return { cache, bytes, specification, directory, calls, replying };
}

test('a provisioned tool with a verified archive and receipt is served without a request', async (t) => {
  const { provision } = await import('../scripts/check-workflows.mjs');
  const { cache, bytes, specification, directory, calls, replying } = inventedTool(t);
  const target = path.join(directory, 'unpacked', 'tool');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(path.join(directory, 'tool.zip'), bytes);
  fs.writeFileSync(target, 'invented executable');
  const binary = createHash('sha256').update('invented executable').digest('hex');
  fs.writeFileSync(path.join(directory, 'verified.json'), JSON.stringify({ archive: specification[2], binary }));
  assert.equal(await provision('tool', specification, { cache, fetchImpl: replying(500) }), target);
  assert.deepEqual(calls, []);
});

// A restored archive is re-verified before any receipt is trusted; one that fails its pin is removed and downloaded once.
test('a cached archive that fails its pin is replaced by a verified download before the tool is served', async (t) => {
  const { provision } = await import('../scripts/check-workflows.mjs');
  const { cache, bytes, specification, directory, calls } = inventedTool(t);
  const target = path.join(directory, 'unpacked', 'tool');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(path.join(directory, 'tool.zip'), 'tampered archive');
  fs.writeFileSync(target, 'invented executable');
  const binary = createHash('sha256').update('invented executable').digest('hex');
  fs.writeFileSync(path.join(directory, 'verified.json'), JSON.stringify({ archive: specification[2], binary }));
  const fetchImpl = async (url, init) => {
    calls.push({ url, authorization: new Headers(init.headers).get('authorization') });
    return new Response(bytes);
  };
  assert.equal(await provision('tool', specification, { cache, fetchImpl }), target);
  assert.deepEqual(fs.readFileSync(path.join(directory, 'tool.zip')), bytes);
  assert.deepEqual(calls, [{ url: specification[1], authorization: null }]);
});

test('a tampered cached archive and a tampered download fail before extraction and leave no archive', async (t) => {
  const { provision } = await import('../scripts/check-workflows.mjs');
  const { cache, specification, directory, calls, replying } = inventedTool(t);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'tool.zip'), 'tampered archive');
  const fetchImpl = async (url, init) => {
    calls.push({ url, authorization: new Headers(init.headers).get('authorization') });
    return new Response('tampered download');
  };
  await assert.rejects(provision('tool', specification, { cache, fetchImpl }), {
    message: 'Archive digest mismatch; no unverified content was saved.',
  });
  // Neither the tampered archive nor anything unpacked from it remains.
  assert.deepEqual(fs.readdirSync(directory), []);
  assert.equal(calls.length, 1);
  // A later run finds nothing to trust and downloads again.
  await assert.rejects(provision('tool', specification, { cache, fetchImpl: replying(403) }), {
    message: 'Archive download failed from api.github.com: HTTP 403 (attempt 1).',
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('--provision provisions and verifies both tools and runs neither of them', async () => {
  const { checkWorkflows, workflowTools } = await import('../scripts/check-workflows.mjs');
  const tools = workflowTools();
  const record = (argv) => {
    const provisioned = [];
    const ran = [];
    const options = {
      argv,
      env: { GITHUB_TOKEN: 'invented-test-token' },
      provisionTool: async (name, specification, settings) => {
        provisioned.push([name, specification, settings]);
        return `/invented/${name}`;
      },
      run: (command) => ran.push(command),
    };
    return { provisioned, ran, options };
  };
  const expected = [
    ['actionlint', tools.actionlint, { token: 'invented-test-token' }],
    ['shellcheck', tools.shellcheck, { token: 'invented-test-token' }],
  ];
  const provisionOnly = record(['node', 'scripts/check-workflows.mjs', '--provision']);
  await checkWorkflows(provisionOnly.options);
  assert.deepEqual(provisionOnly.provisioned, expected);
  assert.deepEqual(provisionOnly.ran, []);
  const check = record(['node', 'scripts/check-workflows.mjs']);
  await checkWorkflows(check.options);
  assert.deepEqual(check.provisioned, expected);
  assert.deepEqual(check.ran, ['/invented/actionlint', '/invented/shellcheck']);
});

test('every pinned archive restore goes through the one verified-cache helper', () => {
  for (const [file, count] of [
    ['ci.mjs', 2],
    ['check-workflows.mjs', 1],
  ]) {
    const source = fs.readFileSync(new URL(`../scripts/${file}`, import.meta.url), 'utf8');
    assert.equal(source.match(/\bensureVerifiedArchive\(/g)?.length, count, file);
    assert.doesNotMatch(source, /downloadVerifiedArchive/, file);
  }
});

test('an absent archive is requested from the API with the token and a 403 stops provisioning', async (t) => {
  const { provision } = await import('../scripts/check-workflows.mjs');
  const { cache, specification, directory, calls, replying } = inventedTool(t);
  await assert.rejects(
    provision('tool', specification, { cache, token: 'invented-test-token', fetchImpl: replying(403) }),
    { message: 'Archive download failed from api.github.com: HTTP 403 (attempt 1).' },
  );
  assert.deepEqual(calls, [{ url: specification[1], authorization: 'Bearer invented-test-token' }]);
  assert.deepEqual(fs.readdirSync(directory), []);
});

// A pinned cache is restored before the step that produces it and saved by the step right after it (only saves
// between), on a miss of that restore and only when the files exist, with the same path and a key from step outputs.
// Only a run that saves caches (the scope job's `cache_saves`) saves: other pull request runs restore.
const CACHE_PIN = /^actions\/cache(?:\/(restore|save))?@([0-9a-f]{40})$/;
const CACHE_SAVES = "needs.changes.outputs.cache_saves == 'true'";
function cachePair(label, steps, path, producer, enabled) {
  const restores = steps.filter(
    (step) => CACHE_PIN.exec(step.uses ?? '')?.[1] === 'restore' && step.with?.path === path,
  );
  const saves = steps.filter((step) => CACHE_PIN.exec(step.uses ?? '')?.[1] === 'save' && step.with?.path === path);
  assert.equal(restores.length, 1, `${label}: one restore of ${path}`);
  assert.equal(saves.length, 1, `${label}: one save of ${path}`);
  const [restore] = restores,
    [save] = saves;
  const restoreAt = steps.indexOf(restore),
    saveAt = steps.indexOf(save);
  assert.ok(restoreAt < producer, `${label}: restores before the producing step`);
  assert.ok(saveAt > producer, `${label}: saves after the producing step`);
  for (const step of steps.slice(producer + 1, saveAt))
    assert.equal(CACHE_PIN.exec(step.uses ?? '')?.[1], 'save', `${label}: only saves between producing and saving`);
  assert.ok(restore.id, `${label}: the restore has an id for its cache-hit output`);
  assert.equal(restore.if, enabled, `${label}: restore condition`);
  assert.equal(
    save.if,
    `${CACHE_SAVES} && ${enabled} && steps.${restore.id}.outputs.cache-hit != 'true' && hashFiles('${path}') != ''`,
    `${label}: saved only by a run that saves caches, on a miss, when the files exist`,
  );
  assert.deepEqual(save.with, restore.with, `${label}: the save uses the restore's path and key`);
  assert.deepEqual(Object.keys(restore.with).sort(), ['key', 'path'], `${label}: no restore-keys`);
  assert.doesNotMatch(restore.with.key, /hashFiles/, `${label}: the key does not hash a whole script`);
  assert.match(
    restore.with.key,
    /\$\{\{ steps\.[\w-]+\.outputs\.\w+ \}\}$/,
    `${label}: the key comes from a step output`,
  );
  return { restore, save };
}

test('the workflow token reaches only the step that provisions the pinned workflow tools', async () => {
  const source = fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const ci = YAML.parse(source);
  const carriesToken = (env) =>
    Object.entries(env ?? {}).some(
      ([name, value]) => /^(GITHUB|GH)_TOKEN$/.test(name) || /github\.token|secrets\.GITHUB_TOKEN/.test(String(value)),
    );
  assert.equal(carriesToken(ci.env), false, 'workflow env');
  const holders = [];
  for (const [job, definition] of Object.entries(ci.jobs)) {
    assert.equal(carriesToken(definition.env), false, `${job} env`);
    for (const step of definition.steps) if (carriesToken(step.env)) holders.push({ job, step });
  }
  assert.deepEqual(
    holders.map(({ job, step }) => [job, step.name, step.run, step.env]),
    [
      [
        'checks',
        'Provision the pinned workflow tools',
        'node scripts/check-workflows.mjs --provision',
        { GITHUB_TOKEN: '${{ github.token }}' },
      ],
    ],
  );
  const steps = ci.jobs.checks.steps;
  const quality = steps.findIndex((step) => step.run === 'npm run quality');
  const provisioning = steps.indexOf(holders[0].step);
  const restore = steps.findIndex((step) => step.name === 'Restore the pinned workflow tool archives');
  const named = steps.findIndex((step) => step.id === 'tools');
  assert.ok(named >= 0 && named < restore, 'the key is printed before the restore');
  assert.equal(steps[named].run, 'node scripts/check-workflows.mjs --cache-key');
  assert.ok(restore >= 0 && restore < provisioning && provisioning < quality, 'restore, provision, then check');
  const pair = cachePair('ci/checks tools', steps, '.paqvilo/tools/*/*.tar.gz', provisioning, steps[quality].if);
  assert.ok(steps.indexOf(pair.save) < quality, 'saved before the checks that may fail');
  assert.ok(
    Object.values(ci.jobs).every((job) =>
      job.steps.every((step) => !step.run?.includes('npm run quality') || !step.env),
    ),
    'no step that runs npm run quality has an env of its own',
  );
  for (const index of [named, restore, provisioning]) assert.equal(steps[index].if, steps[quality].if);
  const cacheAction = [...new Set(source.match(/actions\/cache(?:\/restore|\/save)?@[0-9a-f]{40}\b/g))].map(
    (reference) => reference.split('@')[1],
  );
  assert.equal(new Set(cacheAction).size, 1, 'one pinned actions/cache commit');
  assert.equal(steps[restore].uses, `actions/cache/restore@${cacheAction[0]}`);
  // The job runs on Linux x64 only, where both pinned tool archives are .tar.gz files.
  assert.equal(ci.jobs.checks['runs-on'], 'ubuntu-26.04');
  const { assets } = await import('../scripts/check-workflows.mjs');
  for (const [, , , , archive] of Object.values(assets['linux-x64'])) assert.match(archive, /\.tar\.gz$/);
  assert.deepEqual(steps[restore].with, {
    path: '.paqvilo/tools/*/*.tar.gz',
    key: 'workflow-tools-${{ runner.os }}-${{ runner.arch }}-${{ steps.tools.outputs.key }}',
  });
});

test('the workflow tool cache key is a digest of the platform pins alone and reads nothing else', async (t) => {
  const { assets, workflowToolsCacheKey } = await import('../scripts/check-workflows.mjs');
  const keys = Object.keys(assets).map((platform) => workflowToolsCacheKey(...platform.split('-')));
  for (const key of keys) assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(new Set(keys).size, keys.length, 'each platform has its own key');
  const directory = tempDirSync('paqvilo-tools-key-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const output = path.join(directory, 'output');
  fs.writeFileSync(output, 'earlier=kept\n');
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('../scripts/check-workflows.mjs', import.meta.url)), '--cache-key'],
    {
      // An unreadable tool cache proves the key is computed without touching it.
      env: { ...process.env, GITHUB_OUTPUT: output, PAQVILO_TOOL_CACHE: path.join(directory, 'absent', 'cache') },
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `key=${workflowToolsCacheKey()}\n`);
  assert.equal(fs.readFileSync(output, 'utf8'), `earlier=kept\nkey=${workflowToolsCacheKey()}\n`);
  assert.equal(fs.existsSync(path.join(directory, 'absent')), false);
});

test('every job that prepares fixtures restores the verified fixture archives before preparing', () => {
  const fixtureCaches = {
    ecosystem: {
      path: '.paqvilo/ci/ecosystem/*.tar.gz',
      key: 'ecosystem-fixtures-${{ runner.os }}-${{ steps.fixtures.outputs.ecosystem_key }}',
      output: 'ecosystem',
    },
    sdk: {
      path: '.paqvilo/ci/sdk-reference/sdk.zip',
      key: 'sdk-reference-${{ runner.os }}-${{ steps.fixtures.outputs.sdk_reference_key }}',
      output: 'sdk_reference',
    },
  };
  // Ecosystem archives serve the Linux and Windows unit lanes; the CLR SDK reference serves every Windows lane.
  // `ci:prepare --quality` downloads neither, so the static job needs no fixture cache.
  const expected = {
    'ci/test': ['ecosystem'],
    'ci/browser': ['sdk'],
    'ci/windows': ['ecosystem', 'sdk'],
    'sonarqube/coverage': ['ecosystem'],
  };
  const pins = new Set();
  const found = {};
  for (const name of ['ci', 'security', 'sonarqube']) {
    const source = fs.readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
    for (const reference of source.match(/actions\/cache(?:\/restore|\/save)?@[0-9a-f]{40}\b/g) ?? [])
      pins.add(reference.split('@')[1]);
    for (const [job, definition] of Object.entries(YAML.parse(source).jobs)) {
      const prepare = definition.steps.findIndex(
        (step) => step.run?.includes('ci:prepare') && !step.run.includes('--quality'),
      );
      if (prepare < 0) continue;
      // `ci.mjs fixtures` answers for exactly the arguments the prepare step passes, so each cache follows its answer.
      const select = definition.steps.findIndex((step) => step.id === 'fixtures');
      found[`${name}/${job}`] = definition.steps.flatMap((step, index) => {
        const cache = Object.entries(fixtureCaches).find(([, value]) => value.path === step.with?.path?.trim());
        if (!cache || CACHE_PIN.exec(step.uses)?.[1] === 'save') return [];
        assert.equal(CACHE_PIN.exec(step.uses)?.[1], 'restore', `${name}/${job} ${cache[0]} restores only`);
        cachePair(`${name}/${job} ${cache[0]}`, definition.steps, cache[1].path, prepare, step.if);
        assert.ok(index < prepare, `${name}/${job} restores ${cache[0]} before preparing`);
        assert.equal(step.with.key, cache[1].key, `${name}/${job} ${cache[0]} key`);
        assert.ok(select >= 0 && select < index, `${name}/${job} selects its fixtures before restoring ${cache[0]}`);
        assert.equal(step.if, `steps.fixtures.outputs.${cache[1].output} == 'true'`, `${name}/${job} ${cache[0]} if`);
        assert.equal(
          definition.steps[select].run,
          definition.steps[prepare].run.replace('npm run ci:prepare -- ', 'node scripts/ci.mjs fixtures '),
          `${name}/${job} selects fixtures with the prepare arguments`,
        );
        assert.equal(definition.steps[select].if, undefined, `${name}/${job} always selects its fixtures`);
        return [{ fixture: cache[0], uses: step.uses.split('@')[1] }];
      });
    }
  }
  assert.equal(pins.size, 1, 'every actions/cache step uses the one pinned commit');
  const [pin] = pins;
  assert.deepEqual(
    Object.fromEntries(Object.entries(found).map(([job, caches]) => [job, caches.map((cache) => cache.fixture)])),
    expected,
  );
  for (const caches of Object.values(found)) for (const cache of caches) assert.equal(cache.uses, pin);
});

const workflowJobs = (name) =>
  YAML.parse(fs.readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8')).jobs;
const conditions = (step) =>
  String(step.if ?? '')
    .replace(/^\$\{\{ (.*) \}\}$/, '$1')
    .split(' && ');

test('every cache is saved only by a run that saves caches, and no step restores and saves in one', () => {
  const saved = [];
  for (const name of ['ci', 'security', 'sonarqube', 'docker', 'pages', 'release'])
    for (const [job, definition] of Object.entries(workflowJobs(name)))
      for (const step of definition.steps ?? []) {
        const kind = CACHE_PIN.exec(step.uses ?? '');
        assert.equal(/^actions\/cache\b/.test(step.uses ?? ''), Boolean(kind), `${name}/${job}: a pinned cache step`);
        if (!kind) continue;
        assert.ok(kind[1], `${name}/${job} ${step.name}: restores or saves, never both`);
        if (kind[1] !== 'save') continue;
        saved.push(step.with.path);
        // The scanner cache is saved only when the server changed what the scanner downloads (verify-sonar-sharding).
        if (step.with.path === '~/.sonar/cache') continue;
        assert.ok(conditions(step).includes(CACHE_SAVES), `${name}/${job} ${step.name}: no save in a pull request`);
      }
  assert.deepEqual([...new Set(saved)].sort(), [
    "${{ runner.os == 'Windows' && '~/AppData/Local/ms-playwright' || '~/.cache/ms-playwright' }}",
    '.paqvilo/cache/compile',
    '.paqvilo/ci/ecosystem/*.tar.gz',
    '.paqvilo/ci/sdk-reference/sdk.zip',
    '.paqvilo/tools/*/*.tar.gz',
    '~/.sonar/cache',
  ]);
  // CodeQL would save a cache of extracted files with every analysis of a branch.
  const initialise = Object.values(workflowJobs('security')).flatMap((job) =>
    job.steps.filter((step) => /^github\/codeql-action\/init@[0-9a-f]{40}$/.test(step.uses ?? '')),
  );
  assert.equal(initialise.length, 2, 'the JavaScript query jobs and the job of the other languages');
  for (const step of initialise) assert.equal(step.with['trap-caching'], false);
});

test('a push, a manual run and the pull request of a release line of this repository save caches; other pull requests, forks and Dependabot restore only', () => {
  const repository = 'invented/toolkit';
  const pullRequest = (headRef, { from = repository, actor = 'maintainer' } = {}) => ({
    event_name: 'pull_request',
    repository,
    actor,
    head_ref: headRef,
    event: { pull_request: { head: { repo: { full_name: from } } } },
  });
  const run = (eventName) => ({ event_name: eventName, repository, actor: 'maintainer', head_ref: '', event: {} });
  const expressions = [];
  for (const name of ['ci', 'sonarqube']) {
    const workflow = YAML.parse(fs.readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
    const expression = /^\$\{\{ (.*) \}\}$/.exec(workflow.jobs.changes.outputs.cache_saves)?.[1];
    assert.ok(expression, `${name}: the scope job answers once for the workflow`);
    expressions.push(expression);
    // The release lines are the branches the workflow already names for pull requests, without the default branch.
    const lines = workflow.on.pull_request.branches.filter((branch) => branch !== 'main');
    assert.ok(lines.includes('1.0.1') && lines.every((line) => /^\d+\.\d+\.\d+$/.test(line)), name);
    assert.ok(
      expression.includes(`contains(fromJSON('${JSON.stringify(lines).replaceAll(',', ', ')}'), github.head_ref)`),
    );
    // The expression uses only operators that JavaScript reads the same way for these values.
    const saves = (github) =>
      vm.runInNewContext(expression, { github, fromJSON: JSON.parse, contains: (list, item) => list.includes(item) });
    const cases = {
      'release-line pull request from this repository': [pullRequest('1.0.1'), true],
      'feature-branch pull request': [pullRequest('feature/faster-lanes'), false],
      'fork with a branch named like a release line': [pullRequest('1.0.1', { from: 'someone/toolkit' }), false],
      'fork with a feature branch': [pullRequest('patch-1', { from: 'someone/toolkit' }), false],
      Dependabot: [pullRequest('dependabot/npm_and_yarn/invented-1.2.3', { actor: 'dependabot[bot]' }), false],
      'Dependabot run on a release line': [pullRequest('1.0.1', { actor: 'dependabot[bot]' }), false],
      'push to main': [run('push'), true],
      'push to a release line': [run('push'), true],
      'manual run': [run('workflow_dispatch'), true],
    };
    for (const [label, [github, expected]] of Object.entries(cases))
      assert.equal(saves(github), expected, `${name}: ${label}`);
    // Every job that saves a cache reads that one answer.
    for (const [job, definition] of Object.entries(workflow.jobs)) {
      const saving = (definition.steps ?? []).filter((step) => conditions(step).includes(CACHE_SAVES));
      if (saving.length) assert.ok([definition.needs].flat().includes('changes'), `${name}/${job} needs the scope job`);
      else assert.equal(JSON.stringify(definition.steps ?? []).includes('cache_saves'), false, `${name}/${job}`);
    }
    assert.equal(
      fs.readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8').split('contains(fromJSON(')
        .length,
      2,
      `${name}: defined once`,
    );
  }
  assert.equal(expressions[0], expressions[1], 'CI and SonarQube decide alike');
});

test('browser lanes restore Chromium before preparation installs it and save it right after, on a miss', () => {
  const { steps } = workflowJobs('ci').browser;
  const prepare = steps.findIndex((step) => step.run?.startsWith('npm run ci:prepare -- '));
  const restore = steps.findIndex((step) => step.id === 'chromium-cache');
  const save = steps.findIndex((step) => step.name === 'Save matching Chromium');
  const version = steps.findIndex((step) => step.id === 'playwright');
  assert.ok(version >= 0 && version < restore && restore < prepare, 'the key is known before the restore');
  assert.equal(save, prepare + 1, 'saved before the tests that may fail');
  assert.equal(CACHE_PIN.exec(steps[restore].uses)?.[1], 'restore');
  assert.equal(CACHE_PIN.exec(steps[save].uses)?.[1], 'save');
  assert.equal(steps[restore].if, undefined, 'every browser lane restores');
  assert.equal(steps[save].if, `${CACHE_SAVES} && steps.chromium-cache.outputs.cache-hit != 'true'`);
  assert.deepEqual(steps[save].with, steps[restore].with);
  assert.deepEqual(steps[restore].with, {
    path: "${{ runner.os == 'Windows' && '~/AppData/Local/ms-playwright' || '~/.cache/ms-playwright' }}",
    key: 'playwright-chromium-${{ runner.os }}-${{ steps.playwright.outputs.version }}',
  });
});

test('unit lanes that compile plug-ins restore the compile cache of the checkout and save it when its entries changed', async (t) => {
  const prefix = "plugin-compile-${{ runner.os }}-${{ hashFiles('global.json') }}-";
  const entries = "hashFiles('.paqvilo/cache/compile/*/compile-cache.json')";
  const lanes = {
    'ci/test': ["matrix.suite != 'lense'", `${prefix}unit-\${{ matrix.suite }}-\${{ matrix.shard || 'all' }}-`],
    'ci/windows': ["matrix.suite != 'lense'", `${prefix}unit-\${{ matrix.suite }}-\${{ matrix.shard || 'all' }}-`],
    'sonarqube/coverage': [
      "matrix.suite != 'lense' && matrix.lane == 'unit'",
      `${prefix}coverage-\${{ matrix.artifact }}-`,
    ],
  };
  for (const [lane, [selected, key]] of Object.entries(lanes)) {
    const [name, job] = lane.split('/');
    const { steps } = workflowJobs(name)[job];
    const at = (predicate) => steps.findIndex(predicate);
    const dotnet = at((step) => /^actions\/setup-dotnet@/.test(step.uses ?? ''));
    const restore = at((step) => step.id === 'compile-cache');
    const tests = at((step) => step.run?.includes('npm run ci:verify -- '));
    const drop = at((step) => step.name === 'Drop old entries of the plug-in compile cache');
    const save = at((step) => step.name === 'Save the plug-in compile cache');
    assert.ok(dotnet >= 0 && dotnet < restore && restore < tests && tests < drop, `${lane}: restored before the tests`);
    assert.equal(save, drop + 1, `${lane}: saved after the tests`);
    assert.ok(selected.startsWith(steps[dotnet].if), `${lane}: the lanes that install the .NET SDK`);
    assert.equal(steps[restore].if, selected, lane);
    assert.equal(CACHE_PIN.exec(steps[restore].uses)?.[1], 'restore', lane);
    // The newest cache of this lane, else of another lane of the same system and SDK pin: an entry is named by the
    // hash of everything that decides it, so one from another lane or an earlier commit serves the same build only.
    assert.deepEqual(
      { ...steps[restore].with, 'restore-keys': steps[restore].with['restore-keys'].trim().split('\n') },
      { path: '.paqvilo/cache/compile', key, 'restore-keys': [key, prefix] },
      lane,
    );
    const saving = `!cancelled() && ${CACHE_SAVES} && ${selected}`;
    assert.equal(steps[drop].if, `\${{ ${saving} }}`, lane);
    const dropping =
      '/usr/bin/find .paqvilo/cache/compile -mindepth 1 -maxdepth 1 -type d -mtime +30 -exec rm -rf {} + || echo ';
    assert.ok(steps[drop].run.includes(dropping), `${lane}: old entries are dropped, and a failure fails no lane`);
    assert.equal(
      steps[save].if,
      `\${{ ${saving} && ${entries} != '' && !endsWith(steps.compile-cache.outputs.cache-matched-key, ${entries}) }}`,
      lane,
    );
    assert.equal(CACHE_PIN.exec(steps[save].uses)?.[1], 'save', lane);
    assert.deepEqual(steps[save].with, { path: '.paqvilo/cache/compile', key: `${key}\${{ ${entries} }}` }, lane);
  }
  // The cached folder is the one the toolkit compiles into, and every entry in it has the file the key hashes.
  const source = fs.readFileSync(new URL('../mirage/lib/compile-cache.mjs', import.meta.url), 'utf8');
  assert.ok(source.includes("new URL('../../.paqvilo/cache/compile', import.meta.url)"));
  const { compileCached, compileCacheKey } = await import('../mirage/lib/compile-cache.mjs');
  const directory = tempDirSync('paqvilo-compile-cache-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'cache');
  const key = compileCacheKey(['invented compiler', 'invented source']);
  const build = (folder) => fs.writeFileSync(path.join(folder, 'output.txt'), folder);
  for (const [into, hit] of [
    ['first', false],
    ['second', true],
  ]) {
    fs.mkdirSync(path.join(directory, into));
    const result = compileCached({ root, key, files: ['output.txt'], into: path.join(directory, into), build });
    assert.equal(result.hit, hit);
  }
  assert.deepEqual(fs.readdirSync(root), [key], 'one published entry and no building folder');
  assert.deepEqual(fs.readdirSync(path.join(root, key)).sort(), ['compile-cache.json', 'output.txt']);
  // An entry is built in a folder of another name and then renamed: no output can depend on where it was built.
  assert.notEqual(fs.readFileSync(path.join(root, key, 'output.txt'), 'utf8'), path.join(root, key));
});

test('a browser lane uploads evidence only when a test wrote some', async (t) => {
  const { steps } = workflowJobs('ci').browser;
  const collect = steps.findIndex((step) => step.run === 'node scripts/collect-evidence.mjs');
  const upload = steps[collect + 1];
  assert.equal(steps[collect].if, 'always()');
  assert.match(upload.uses, /^actions\/upload-artifact@[0-9a-f]{40}$/);
  assert.equal(upload.if, "always() && hashFiles('.paqvilo/ci-evidence-*/*/*') != ''");
  assert.equal(upload.with.path, '.paqvilo/ci-evidence-*/');
  // No job downloads the artifact: it is kept for a person who reads a failed lane.
  for (const name of ['ci', 'security', 'sonarqube', 'docker', 'pages', 'release'])
    assert.equal(JSON.stringify(workflowJobs(name)).split('browser-evidence').length, name === 'ci' ? 2 : 1, name);
  // The collector writes its manifest directly into the folder and each evidence file one folder below: the condition
  // is true exactly when a file was collected.
  const { collectSyntheticEvidence } = await import('../scripts/collect-evidence.mjs');
  const state = tempDirSync('paqvilo-evidence-');
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const none = collectSyntheticEvidence(state);
  assert.deepEqual(none.files, []);
  assert.deepEqual(fs.readdirSync(none.output, { recursive: true }), ['manifest.json']);
  fs.mkdirSync(path.join(state, 'canvas-baseline'));
  fs.writeFileSync(path.join(state, 'canvas-baseline', 'player-mobile.png'), 'invented');
  const some = collectSyntheticEvidence(state);
  assert.deepEqual(some.files, ['canvas-baseline/player-mobile.png']);
  assert.equal(path.dirname(some.output), fs.realpathSync.native(state));
  assert.match(path.basename(some.output), /^ci-evidence-[0-9a-f]{32}$/);
  assert.ok(fs.existsSync(path.join(some.output, 'canvas-baseline', 'player-mobile.png')));
});

test('ci.mjs fixtures answers for every CI lane what prepare with the same arguments downloads', async () => {
  const { laneFixtures, needsEcosystem, requiresClrFixture } = await import('../scripts/ci.mjs');
  const { ciLanes, browserLanes, coverageLanes } = await import('../.github/scripts/change-scope.mjs');
  const suites = ['lense', 'mirage', 'examples'];
  const lanes = [
    ...[
      ['ubuntu-26.04', 'linux'],
      ['windows-2025', 'win32'],
    ].flatMap(([target, platform]) =>
      ciLanes('unit', suites, target).map((lane) => ({ ...lane, kind: 'unit', platform })),
    ),
    ...coverageLanes(suites).map(({ suite, lane, shard }) => ({
      suite,
      shard: shard || undefined,
      kind: lane,
      platform: 'linux',
    })),
    ...browserLanes(suites).map((lane) => ({
      ...lane,
      kind: 'browser',
      platform: lane.os.startsWith('windows') ? 'win32' : 'linux',
    })),
  ];
  for (const { suite, shard, kind, platform } of lanes) {
    const args = ['--suite', suite, `--${kind}`, ...(shard ? ['--shard', shard] : [])];
    assert.deepEqual(
      laneFixtures(args, platform),
      {
        ecosystem: needsEcosystem(suite, kind === 'unit', shard ?? null),
        sdk_reference: requiresClrFixture(suite, platform),
      },
      `${args.join(' ')} on ${platform}`,
    );
  }
  // Whatever the count of a target, exactly one of its Mirage unit shards restores and runs the ecosystem import checks.
  for (const target of ['ubuntu-26.04', 'windows-2025', 'coverage', 'local']) {
    const shardsWithEcosystem = ciLanes('unit', ['mirage'], target).filter(
      (lane) => laneFixtures(['--suite', 'mirage', '--unit', '--shard', lane.shard], 'linux').ecosystem,
    );
    assert.equal(shardsWithEcosystem.length, 1, `one Mirage unit shard on ${target} runs the ecosystem import checks`);
  }
  for (let total = 2; total <= 12; total++) {
    const withEcosystem = Array.from({ length: total }, (_, index) => `${index + 1}/${total}`).filter((shard) =>
      needsEcosystem('mirage', true, shard),
    );
    assert.equal(withEcosystem.length, 1, `one of ${total} Mirage unit shards needs the ecosystem fixtures`);
  }
  // Linux Mirage lanes run the original plug-in DLLs on the .NET SDK they install, so they prepare the SDK fixture too.
  assert.deepEqual(laneFixtures(['--suite', 'mirage', '--unit'], 'linux'), { ecosystem: true, sdk_reference: true });
  assert.deepEqual(laneFixtures(['--suite', 'mirage', '--browser', '--shard', '1/2'], 'win32'), {
    ecosystem: false,
    sdk_reference: true,
  });
  // Arguments prepare refuses are refused here too.
  assert.throws(() => laneFixtures(['--suite', 'examples', '--unit', '--shard', '1/2'], 'linux'), /--shard/);
  assert.throws(() => laneFixtures(['--suite', 'none', '--unit'], 'linux'), /^Error: Unknown CI suite: none$/);
  // prepare decides its downloads with the same two functions and the same argument mapping.
  const source = fs.readFileSync(new URL('../scripts/ci.mjs', import.meta.url), 'utf8');
  assert.match(
    source,
    /if \(requiresClrFixture\(suite\)\) await clrFixture\(\);\n\s+if \(needsEcosystem\(suite, unit, shard\)\) await ecosystemFixtures\(\);/,
  );
  assert.match(
    source,
    /if \(command === 'prepare'\) return \{ handled: true, result: prepareLane\(\.\.\.prepareSelection\(values\)\) \};/,
  );
});

test('ci.mjs fixtures appends its answer to the step outputs', async (t) => {
  const directory = tempDirSync('paqvilo-fixtures-output-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const output = path.join(directory, 'output');
  fs.writeFileSync(output, 'earlier=kept\n');
  const script = fileURLToPath(new URL('../scripts/ci.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, 'fixtures', '--suite', 'lense', '--browser'], {
    env: { ...process.env, GITHUB_OUTPUT: output },
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  const { fixtureCacheKeys } = await import('../scripts/ci.mjs');
  const { ecosystem_key: ecosystem, sdk_reference_key: sdk } = fixtureCacheKeys();
  const answer = `ecosystem=false\nsdk_reference=false\necosystem_key=${ecosystem}\nsdk_reference_key=${sdk}\n`;
  assert.equal(result.stdout, answer);
  assert.equal(fs.readFileSync(output, 'utf8'), 'earlier=kept\n' + answer);
});

test('fixture cache keys are digests of the pinned archive URLs and digests alone', async () => {
  const { fixtureCacheKeys } = await import('../scripts/ci.mjs');
  const keys = fixtureCacheKeys();
  assert.deepEqual(Object.keys(keys), ['ecosystem_key', 'sdk_reference_key']);
  for (const key of Object.values(keys)) assert.match(key, /^[0-9a-f]{64}$/);
  // Rebuilt from the pins as written in ci.mjs: the archive URLs and their SHA-256 digests, nothing else.
  const source = fs.readFileSync(new URL('../scripts/ci.mjs', import.meta.url), 'utf8');
  const sha = (pins) => createHash('sha256').update(JSON.stringify(pins)).digest('hex');
  const ecosystem = [
    ...source.matchAll(/^ {4}'([\w-]+\/[\w-]+)',\n {4}'([0-9a-f]{40})',\n {4}'([0-9a-f]{64})',$/gm),
  ].map(([, repository, commit, digest]) => [`https://codeload.github.com/${repository}/tar.gz/${commit}`, digest]);
  assert.equal(ecosystem.length, 5);
  assert.equal(keys.ecosystem_key, sha(ecosystem));
  const version = /const SDK_VERSION = '([\d.]+)'/.exec(source)[1],
    digest = /const SDK_SHA256 = '([0-9a-f]{64})'/.exec(source)[1];
  const url = `https://api.nuget.org/v3-flatcontainer/microsoft.crmsdk.coreassemblies/${version}/microsoft.crmsdk.coreassemblies.${version}.nupkg`;
  assert.equal(keys.sdk_reference_key, sha([[url, digest]]));
});

test('every third-party workflow action is allowed by the repository admin policy', async () => {
  const { selectedActionsPolicy } = await import('../scripts/github-admin.mjs');
  const allowed = selectedActionsPolicy?.patterns_allowed;
  assert.ok(Array.isArray(allowed), 'github-admin exports the selected-actions policy');
  const matches = (pattern, reference) =>
    pattern.endsWith('*') ? reference.startsWith(pattern.slice(0, -1)) : reference === pattern;
  const uses = [];
  const collectUses = (node) => {
    if (Array.isArray(node)) node.forEach(collectUses);
    else if (node && typeof node === 'object')
      for (const [key, value] of Object.entries(node)) {
        if (key === 'uses' && typeof value === 'string') uses.push(value);
        else collectUses(value);
      }
  };
  const githubRoot = fileURLToPath(new URL('../.github', import.meta.url));
  const definitions = [
    ...fs.readdirSync(path.join(githubRoot, 'workflows')).map((name) => path.join(githubRoot, 'workflows', name)),
    ...(fs.existsSync(path.join(githubRoot, 'actions'))
      ? fs
          .readdirSync(path.join(githubRoot, 'actions'), { recursive: true })
          .map((name) => path.join(githubRoot, 'actions', name))
      : []),
  ].filter((file) => /\.ya?ml$/.test(file));
  for (const file of definitions) collectUses(YAML.parse(fs.readFileSync(file, 'utf8')));
  const thirdParty = uses.filter((reference) => !/^(\.\/|actions\/|github\/)/.test(reference));
  assert.ok(thirdParty.includes('SonarSource/sonarqube-scan-action@df8fcbf68e4d0aa897a60b23717c13dec6bfe079'));
  assert.deepEqual(
    thirdParty.filter((reference) => !allowed.some((pattern) => matches(pattern, reference))),
    [],
  );
});

test('the repository admin plan takes the description, homepage and Pages domain from package.json', () => {
  const script = fileURLToPath(new URL('../scripts/github-admin.mjs', import.meta.url));
  // Plan mode only: without --apply the script prints its plan and calls no GitHub API.
  const result = spawnSync(process.execPath, [script], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  const packageJson = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(plan.settings.description, packageJson.description);
  assert.equal(plan.settings.homepage, packageJson.homepage);
  assert.deepEqual(plan.pages, { build_type: 'workflow', cname: new URL(packageJson.homepage).hostname });
});

test('the new hosted runner label remains linted and Windows npm script arguments use bash', () => {
  const config = YAML.parse(fs.readFileSync(new URL('../.github/actionlint.yaml', import.meta.url), 'utf8'));
  assert.deepEqual(config, { 'self-hosted-runner': { labels: ['ubuntu-26.04', 'ubuntu-26.04-arm'] } });
  const ci = YAML.parse(fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  assert.equal(ci.defaults.run.shell, 'bash');
  const port = ci.jobs['sdk-windows'].steps.find((step) => step.name === 'Release port 80 for the ServiceClient gate');
  assert.equal(port.shell, 'pwsh', 'the Windows service operation keeps its explicit PowerShell shell');
  const expectedNpm = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).packageManager;
  for (const job of ['windows', 'sdk-windows']) {
    const npmSetup = ci.jobs[job].steps.find((step) => step.name === 'Install the pinned npm version');
    assert.ok(npmSetup.run.includes(expectedNpm), job);
    assert.equal(npmSetup['working-directory'], '${{ runner.temp }}', job);
    assert.equal(npmSetup.shell, undefined, `${job} runs npm through the default bash shell`);
  }
});

test('every tracked npm lockfile is covered by the dependency vulnerability audit', async () => {
  const { auditedProjects } = await import('../scripts/audit-dependencies.mjs');
  const root = fileURLToPath(new URL('../', import.meta.url));
  const inventory = spawnSync('git', ['ls-files', '-z', '*package-lock.json'], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(inventory.status, 0, inventory.stderr);
  const locks = inventory.stdout.split('\0').filter(Boolean);
  assert.ok(locks.includes('package-lock.json'));
  for (const lock of locks)
    assert.ok(auditedProjects.includes(path.posix.dirname(lock)), `${lock} must have audit coverage`);
});

test('solution Release builds explicitly select the package type declared by their exported metadata', () => {
  const deployment = fileURLToPath(new URL('../examples/project/deployment/', import.meta.url));
  const projects = fs.readdirSync(deployment).filter((name) => name.endsWith('.cdsproj'));
  assert.ok(projects.length > 0);
  for (const project of projects) {
    const definition = parseSolutionXml(fs.readFileSync(path.join(deployment, project), 'utf8'));
    const source = descendants(definition, 'SolutionRootPath')[0]?.text.trim();
    assert.ok(source, `${project} names its source`);
    const metadata = parseSolutionXml(fs.readFileSync(path.resolve(deployment, source, 'Other/Solution.xml'), 'utf8'));
    const managed = descendants(metadata, 'Managed')[0]?.text.trim();
    assert.ok(['0', '1'].includes(managed), `${project} metadata declares its package type`);
    const expected = managed === '1' ? 'Managed' : 'Unmanaged';
    assert.deepEqual(
      descendants(definition, 'SolutionPackageType').map((node) => node.text.trim()),
      [expected],
      project,
    );
  }
});

test('npm CLI resolution finds the npm command in Windows and POSIX Node layouts', async (t) => {
  const ci = await import('../scripts/ci.mjs');
  const audit = await import('../scripts/audit-dependencies.mjs');
  const root = tempDirSync('paqvilo-npm-cli-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const windowsNode = path.join(root, 'windows', 'node.exe');
  const windowsCli = path.join(root, 'windows', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const posixNode = path.join(root, 'posix', 'bin', 'node');
  const posixCli = path.join(root, 'posix', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  for (const cli of [windowsCli, posixCli]) {
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.writeFileSync(cli, '');
  }
  for (const npmCliPath of [ci.npmCliPath, audit.npmCliPath]) {
    assert.equal(npmCliPath(windowsNode, {}), windowsCli);
    assert.equal(npmCliPath(posixNode, {}), posixCli);
    assert.equal(npmCliPath(posixNode, { npm_execpath: '/custom/npm-cli.js' }), '/custom/npm-cli.js');
  }
  // The `npm` command of a Windows install runs a global npm, such as the pinned one, instead of the bundled one.
  const globalPrefix = path.join(root, 'global');
  const globalCli = path.join(globalPrefix, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  fs.writeFileSync(
    path.join(path.dirname(windowsCli), 'npm-prefix.js'),
    `console.log(${JSON.stringify(globalPrefix)});`,
  );
  assert.equal(ci.npmCliPath(windowsNode, {}), windowsCli, 'no global npm is installed');
  fs.mkdirSync(path.dirname(globalCli), { recursive: true });
  fs.writeFileSync(globalCli, '');
  assert.equal(ci.npmCliPath(windowsNode, {}), globalCli);
});

test('package smoke work directory is removed after success and failure without masking the outcome', async (t) => {
  const { withWorkDirectory } = await import('../scripts/package-smoke.mjs');
  const parent = tempDirSync('paqvilo-smoke-parent-');
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const removed = [];
  const reports = [];
  const remove = (directory) => removed.push(directory);
  const report = (message) => reports.push(message);
  const fail = async () => {
    throw new Error('smoke failed');
  };
  assert.equal(await withWorkDirectory(parent, async () => 'ok', { remove, report }), 'ok');
  assert.equal(removed.length, 1, 'success removes the work directory');
  await assert.rejects(withWorkDirectory(parent, fail, { remove, report }), /smoke failed/);
  assert.equal(removed.length, 2, 'failure removes the work directory');
  for (const directory of removed) assert.equal(path.dirname(directory), parent);
  const failingRemove = () => {
    throw new Error('directory is locked');
  };
  await assert.rejects(withWorkDirectory(parent, fail, { remove: failingRemove, report }), /smoke failed/);
  assert.match(reports.at(-1), /directory is locked/);
  await withWorkDirectory(parent, async () => 'kept', { keep: true, remove, report });
  assert.equal(removed.length, 2, 'keep leaves the work directory in place');
  assert.match(reports.at(-1), /Kept smoke work directory/);
});

test('the storage volume lane verifies every functional assertion without wall-clock limits', () => {
  const lane = fileURLToPath(new URL('../mirage/test-volume/state-storage.mjs', import.meta.url));
  const ci = fs.readFileSync(fileURLToPath(new URL('../scripts/ci.mjs', import.meta.url)), 'utf8');
  assert.ok(ci.includes("'mirage/test-volume/state-storage.mjs'"), 'the CI storage lane runs this file');
  const calls = [];
  const visit = (node) => {
    if (
      node.type === 'CallExpression' &&
      node.callee.type === 'Identifier' &&
      node.callee.name === 'verifyStateStorage'
    )
      calls.push(node);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.filter((item) => typeof item?.type === 'string').forEach(visit);
      else if (typeof value?.type === 'string') visit(value);
    }
  };
  visit(parse(fs.readFileSync(lane, 'utf8'), { ecmaVersion: 'latest', sourceType: 'module' }));
  assert.equal(calls.length, 1);
  const [options] = calls[0].arguments;
  assert.equal(options?.type, 'ObjectExpression', 'the lane passes an options object');
  const timeLimits = options.properties.find((property) => property.key?.name === 'timeLimits');
  assert.equal(timeLimits?.value.value, false);
});

test('package cache primer removes its preparation directory after success, failure and with keep', (t) => {
  const script = fileURLToPath(new URL('../scripts/prime-package-cache.mjs', import.meta.url));
  const dir = tempDirSync('paqvilo-prime-cache-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'paqvilo-lock.json'), JSON.stringify({ packages: {} }));
  fs.mkdirSync(path.join(dir, 'examples', 'project'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'examples', 'project', 'package.json'), '{}');
  fs.writeFileSync(
    path.join(dir, 'fake-npm.mjs'),
    [
      "import fs from 'node:fs';",
      'const [command] = process.argv.slice(2);',
      "if (command === 'pack') {",
      '  if (process.env.FAKE_NPM_FAIL_PACK) process.exit(1);',
      "  console.log(JSON.stringify([{ filename: 'paqvilo-0.0.0.tgz' }]));",
      "} else if (command === 'install') fs.writeFileSync('package-lock.json', JSON.stringify({ packages: {} }));",
      'process.exit(0);',
      '',
    ].join('\n'),
  );
  const primer = (env) =>
    spawnSync(process.execPath, [script], {
      cwd: dir,
      env: { ...process.env, PAQVILO_KEEP_WORK: '', npm_execpath: path.join(dir, 'fake-npm.mjs'), ...env },
      encoding: 'utf8',
      windowsHide: true,
    });
  const leftovers = () =>
    fs.readdirSync(path.join(dir, '.paqvilo', 'distribution')).filter((name) => name.startsWith('cache-'));
  const success = primer({});
  assert.equal(success.status, 0, success.stderr);
  assert.deepEqual(leftovers(), []);
  const failure = primer({ FAKE_NPM_FAIL_PACK: '1' });
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /Cannot prepare consumer cache/);
  assert.deepEqual(leftovers(), []);
  const kept = primer({ FAKE_NPM_FAIL_PACK: '1', PAQVILO_KEEP_WORK: '1' });
  assert.equal(kept.status, 1);
  assert.equal(leftovers().length, 1);
  assert.ok(kept.stderr.includes(path.join(dir, '.paqvilo', 'distribution', leftovers()[0])));
});

// @test-kind tooling: the commit hook reads the full validation receipt only when the working tree is the staged tree
test('the commit hook asks for a full pass only when the working tree equals the index, and anything unreadable runs the checks', async () => {
  const calls = [];
  const clean = (args) => {
    calls.push(args[0]);
    return '';
  };
  const answering = (answer) => async () => ({
    fullPassCovers: async (tree, scripts) => {
      calls.push(['covers', tree, scripts]);
      return answer;
    },
  });
  const proven = (scripts, options) => provenByFullPass('staged-tree', scripts, options);
  assert.equal(await proven(['quality'], { readGit: clean, load: answering(true) }), true);
  assert.deepEqual(calls, ['diff', 'ls-files', ['covers', 'staged-tree', ['quality']]]);

  // Nothing was selected: there is nothing to prove, and Git is not asked.
  calls.length = 0;
  assert.equal(await proven([], { readGit: clean, load: answering(true) }), false);
  assert.deepEqual(calls, []);
  // An unstaged edit (git diff --quiet fails), an untracked file and a failed listing: the receipt is not read, since
  // this checkout's scripts may then differ from the staged ones.
  for (const readGit of [
    () => null,
    (args) => (args[0] === 'ls-files' ? 'untracked.mjs\0' : ''),
    (args) => (args[0] === 'ls-files' ? null : ''),
  ])
    assert.equal(await proven(['quality'], { readGit, load: answering(true) }), false);
  assert.deepEqual(calls, []);
  // No proof from the receipt, an answer that is not the proof, and a validation module that cannot be loaded.
  for (const load of [
    answering(false),
    answering('yes'),
    async () => ({}),
    async () => {
      throw new Error('missing');
    },
  ])
    assert.equal(await proven(['quality'], { readGit: clean, load }), false);
});
