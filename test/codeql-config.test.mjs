// @test-kind tooling: the JavaScript CodeQL configuration of the local scan, whose paths the Security workflow's query jobs repeat, leaves out test code only
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { CODEQL_CONFIG, CODEQL_QUERY_SPLIT, codeqlConfig, codeqlLanguages, configIgnores } from '../scripts/codeql.mjs';

const repository = new URL('../', import.meta.url);
const read = (file) => fs.readFileSync(new URL(file, repository), 'utf8');

function trackedFiles() {
  const inventory = spawnSync('git', ['--no-optional-locks', 'ls-files', '-z'], {
    cwd: fileURLToPath(repository),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  assert.equal(inventory.status, 0, inventory.stderr);
  return inventory.stdout.split('\0').filter(Boolean);
}

const literal = (text) => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
// The scan's own reading of a `paths-ignore` entry. CodeQL 2.27.7 leaves out exactly these files for the entry forms
// the configuration uses (checked with `codeql database create --codescanning-config` on an invented tree).
const ignoreMatcher = (entry) => configIgnores([entry]);
// The forms package.json "files" uses: a folder (`lense/`), one file, or names of one folder (`mirage/*.mjs`).
function shippedMatcher(entries) {
  const matchers = entries.map((entry) => {
    assert.match(
      entry,
      /^[\w.-]+(?:\/(?:[\w.-]|\*(?!\*))+)*\/?$/,
      `extend shippedMatcher for the "files" entry ${entry}`,
    );
    if (entry.endsWith('/')) return (file) => file.startsWith(entry);
    if (!entry.includes('*')) return (file) => file === entry || file.startsWith(`${entry}/`);
    const pattern = new RegExp(`^${entry.split('*').map(literal).join('[^/]*')}$`);
    return (file) => pattern.test(file);
  });
  return (file) => matchers.some((matches) => matches(file));
}
const testFolder = /^(?:tests?|test-[a-z0-9-]+)$/i;
const testFileName = /(?:^test\.[cm]?[jt]s$|\.test\.)/;
// Test code by its place in the repository: any file below a test folder, a `*.test.*` file or a `test.mjs` runner.
function isTestCode(file) {
  const parts = file.split('/');
  return parts.slice(0, -1).some((part) => testFolder.test(part)) || testFileName.test(parts.at(-1));
}

test('the Security workflow and the local scan analyse the same files of each language', () => {
  const security = YAML.parse(read('.github/workflows/security.yml'));
  const initialise = (job) =>
    security.jobs[job].steps.find((step) => step.uses?.startsWith('github/codeql-action/init@')).with;
  // The action merges an inline `config` input with the file; the file alone must describe the analysis.
  // `trap-caching` turns the action's cache of extracted files off and selects nothing of the analysis.
  // The languages without a configuration file are analysed by the job of every language, as the local scan does.
  const init = initialise('codeql');
  assert.deepEqual(Object.keys(init).sort(), ['build-mode', 'languages', 'queries', 'trap-caching']);
  assert.equal(init['trap-caching'], false);
  assert.equal(init.languages, '${{ matrix.language }}');
  assert.equal(init.queries, 'security-extended');
  // The language with one is analysed by two jobs, each with that configuration and the query filter of the job:
  // the files repeat the `paths-ignore` list of the local scan's file (test/codeql-query-split.test.mjs holds the
  // filters to one list).
  const split = initialise('codeql-javascript');
  assert.deepEqual(Object.keys(split).sort(), ['build-mode', 'config-file', 'languages', 'queries', 'trap-caching']);
  assert.equal(split['trap-caching'], false);
  assert.equal(split.queries, 'security-extended');
  assert.deepEqual(Object.keys(CODEQL_QUERY_SPLIT), Object.keys(CODEQL_CONFIG));
  assert.deepEqual(Object.keys(CODEQL_QUERY_SPLIT), [split.languages]);
  for (const [language, files] of Object.entries(CODEQL_QUERY_SPLIT)) {
    assert.deepEqual(security.jobs['codeql-javascript'].strategy.matrix.queries, Object.keys(files));
    const local = YAML.parse(read(CODEQL_CONFIG[language]))['paths-ignore'];
    for (const [queries, file] of Object.entries(files)) {
      assert.equal(split['config-file'].replace('${{ matrix.queries }}', queries), `./${file}`);
      assert.deepEqual(YAML.parse(read(file))['paths-ignore'], local, file);
    }
  }
  assert.deepEqual(
    codeqlLanguages().map((language) => [language, codeqlConfig(language)]),
    [
      ['actions', null],
      ['csharp', null],
      ['javascript-typescript', '.github/codeql/javascript.yml'],
    ],
  );
  for (const file of Object.values(CODEQL_CONFIG)) assert.ok(fs.statSync(new URL(file, repository)).isFile(), file);
});

test('the JavaScript CodeQL configuration leaves out test code and nothing the package ships besides it', () => {
  const config = YAML.parse(read(CODEQL_CONFIG['javascript-typescript']));
  // No queries, packs, query filters or include list: the workflow's suite applies unchanged to everything else.
  assert.deepEqual(Object.keys(config), ['paths-ignore']);
  const entries = config['paths-ignore'];
  assert.ok(Array.isArray(entries) && entries.length > 0);
  assert.equal(new Set(entries).size, entries.length, 'duplicate paths-ignore entry');
  const tracked = trackedFiles();
  const shipped = shippedMatcher(JSON.parse(read('package.json')).files);
  for (const product of [
    'bin/paqvilo.mjs',
    'lense/cli.mjs',
    'mirage/cli.mjs',
    'mirage/testing.mjs',
    'mirage/testing/session.mjs',
    'mirage/lib/data.mjs',
    'mirage/admin/app.mjs',
    'examples/project/cli.mjs',
    'scripts/ensure-dependencies.mjs',
  ])
    assert.ok(tracked.includes(product) && shipped(product) && !isTestCode(product), product);

  const ignored = new Set();
  for (const entry of entries) {
    assert.match(entry, /^(?:\*\*\/\*\.test\.\*|[\w.-]+(?:\/[\w.-]+)*)$/, `unsupported paths-ignore form: ${entry}`);
    const covered = tracked.filter(ignoreMatcher(entry));
    assert.ok(covered.length > 0, `${entry} matches no tracked file`);
    for (const file of covered) ignored.add(file);
    // An entry is test code, or it lies outside what package.json "files" ships.
    if (covered.every(isTestCode)) continue;
    assert.deepEqual(covered.filter(shipped), [], `${entry} is not test code and covers shipped files`);
  }
  // Shipped code that is not test code is always analysed, whatever the entries are.
  assert.deepEqual(
    tracked.filter((file) => ignored.has(file) && shipped(file) && !isTestCode(file)),
    [],
  );
  // Every test folder and test file of the repository is left out.
  assert.deepEqual(
    tracked.filter((file) => isTestCode(file) && !ignored.has(file)),
    [],
  );
  for (const file of [
    'test/codeql-concurrency.test.mjs',
    'mirage/test/parity-replay.test.mjs',
    'examples/implicit-grant/run-local.test.mjs',
    'examples/company-operations/portal-harness/test.mjs',
  ])
    assert.ok(ignored.has(file), file);
});

test('the configuration check tells shipped files, ignored paths and test code apart', () => {
  const shipped = shippedMatcher(['lense/', 'mirage/*.mjs', 'mirage/testing/', 'scripts/ensure-dependencies.mjs']);
  const shippedFiles = [
    'lense/cli.mjs',
    'mirage/cli.mjs',
    'mirage/testing/session.mjs',
    'scripts/ensure-dependencies.mjs',
  ];
  assert.deepEqual(shippedFiles.filter(shipped), shippedFiles);
  assert.deepEqual(
    ['mirage/lib/data.mjs', 'mirage/test/a.test.mjs', 'scripts/ci.mjs', 'site/app.js'].filter(shipped),
    [],
  );
  assert.throws(() => shippedMatcher(['lense/**']), /extend shippedMatcher/);
  assert.throws(() => shippedMatcher(['!lense/private']), /extend shippedMatcher/);
  const files = [
    'mirage/test/a.mjs',
    'mirage/testing/session.mjs',
    'mirage/testing.mjs',
    'mirage/lib/x.test.mjs',
    'examples/p/harness/test.mjs',
    'examples/p/harness/attest.mjs',
    'examples/p/latest/run.mjs',
    'root.test.js',
  ];
  assert.deepEqual(files.filter(ignoreMatcher('mirage/test')), ['mirage/test/a.mjs']);
  assert.deepEqual(files.filter(ignoreMatcher('examples/p/harness/test.mjs')), ['examples/p/harness/test.mjs']);
  assert.deepEqual(files.filter(ignoreMatcher('**/*.test.*')), ['mirage/lib/x.test.mjs', 'root.test.js']);
  assert.deepEqual(files.filter(isTestCode), [
    'mirage/test/a.mjs',
    'mirage/lib/x.test.mjs',
    'examples/p/harness/test.mjs',
    'root.test.js',
  ]);
});
