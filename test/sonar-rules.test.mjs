// @test-kind tooling: the local SonarQube rule approximation on an invented Git repository fixture
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { Linter } from 'eslint';
import sonarjs from 'eslint-plugin-sonarjs';
import unicorn from 'eslint-plugin-unicorn';
import { makeTemporaryDirectorySync, removeFixtureDirectory } from '../mirage/testing/owned-fixture.mjs';

const script = fileURLToPath(new URL('../scripts/sonar-rules.mjs', import.meta.url));

function gitFixture(t) {
  const directory = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paq-sonar-rules-'));
  t.after(() => removeFixtureDirectory(directory));
  const globalConfig = path.join(directory, 'gitconfig'),
    repository = path.join(directory, 'repository');
  fs.writeFileSync(globalConfig, '');
  fs.mkdirSync(repository);
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig };
  for (const name of Object.keys(env)) if (name.startsWith('GIT_') && !name.startsWith('GIT_CONFIG_')) delete env[name];
  delete env.NODE_TEST_CONTEXT;
  const git = (...args) => {
    const result = spawnSync(
      'git', // NOSONAR: the fixture runs the contributor's Git, as the script under test does
      ['-c', 'core.hooksPath=', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args],
      { cwd: repository, env, encoding: 'utf8', windowsHide: true },
    );
    assert.equal(result.status, 0, result.stderr);
  };
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(repository, file)), { recursive: true });
    fs.writeFileSync(path.join(repository, file), text);
  };
  const commit = (message) => {
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', message);
  };
  // Runs the script in the fixture repository; each run is its own process, as validation runs it. `settings` are
  // extra environment variables; the run's debug report (NODE_DEBUG=paqvilo-sonar-rules) is returned as `work`, its
  // line about the whole test files as `programs`, and the summary with what follows it as `summary`.
  const scanned = async (base, files, settings = {}) => {
    const child = spawn(process.execPath, [script, '--base', base], {
      cwd: repository,
      env: { ...env, NODE_DEBUG: 'paqvilo-sonar-rules', ...settings },
      windowsHide: true,
    });
    let stdout = '',
      stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const [status] = await once(child, 'close');
    const lines = stdout.trim().split(/\r?\n/);
    const summary = lines.findIndex((line) => line.includes('changed JavaScript file(s)'));
    assert.match(lines[summary] ?? '', new RegExp(String.raw`^${files} changed JavaScript file\(s\)`), stdout + stderr);
    const findings = lines.slice(0, summary).map((line) => line.split(' ').slice(0, 2).join(' '));
    assert.equal(status, findings.length ? 1 : 0, stderr);
    // Without colour: Node colours the process number of a debug line where FORCE_COLOR is set, as it is in CI.
    const work = [
      ...stripVTControlCharacters(stderr).matchAll(
        /PAQVILO-SONAR-RULES \d+: (\w+: \d+ \w+ versions kept, \d+ linted on \d+ thread)/g,
      ),
    ];
    const programs = /PAQVILO-SONAR-RULES \d+: (promises: [^\n]+ thread\(s\))/.exec(stripVTControlCharacters(stderr));
    return {
      findings,
      report: lines.slice(0, summary),
      work: work.map((match) => match[1]),
      programs: programs?.[1],
      summary: lines.slice(summary),
    };
  };
  const reported = async (base, files) => (await scanned(base, files)).findings;
  git('init', '-q');
  return { git, write, commit, reported, scanned, repository, env };
}

test('only findings the working tree adds are reported, NOSONAR lines excepted, new files whole', async (t) => {
  const { write, commit, reported } = gitFixture(t);
  write('README.md', 'Fixture\n');
  commit('empty');
  write('lib/numbers.mjs', 'export const kept = isNaN(1);\nexport const moved = isFinite(2);\n');
  commit('base');
  write(
    'lib/numbers.mjs',
    [
      'export const kept = isNaN(1);',
      'export const added = isNaN(3);',
      'export const quiet = isFinite(4); // NOSONAR: fixture keeps the global on purpose',
      'export const moved = isFinite(2);',
      '',
    ].join('\n'),
  );
  write(
    'lib/fresh.mjs',
    'export const fresh = isNaN(5);\nPromise.resolve(6);\nexport const code = text => text.charCodeAt(0);\nexport const point = text => text.codePointAt(0);\n',
  );
  const untracked = [
    'lib/fresh.mjs:1 unicorn/prefer-number-properties',
    'lib/fresh.mjs:2 @typescript-eslint/no-floating-promises',
    'lib/fresh.mjs:3 unicorn/prefer-code-point',
  ];

  // Both scans only read the fixture repository, so they run concurrently.
  const [head, previous] = await Promise.all([reported('HEAD', 2), reported('HEAD~1', 2)]);
  assert.deepEqual(head, [...untracked, 'lib/numbers.mjs:2 unicorn/prefer-number-properties']);
  assert.deepEqual(
    previous,
    [
      ...untracked,
      'lib/numbers.mjs:1 unicorn/prefer-number-properties',
      'lib/numbers.mjs:2 unicorn/prefer-number-properties',
      'lib/numbers.mjs:4 unicorn/prefer-number-properties',
    ],
    'against a base without the file, the kept and moved lines are findings too',
  );
});

test('test files get only test-scope sonarjs rules, sources the main ones, and an unchanged rename is skipped', async (t) => {
  const { git, write, commit, reported } = gitFixture(t);
  write('lib/old.mjs', 'export const old = isNaN(1);\n');
  commit('base');
  git('mv', 'lib/old.mjs', 'lib/renamed.mjs');
  // Six nested conditions exceed the cognitive complexity limit of 15.
  const tangled = [
    'export function tangled(a) {',
    '  if (a > 0) { if (a > 1) { if (a > 2) { if (a > 3) { if (a > 4) { if (a > 5) return a; } } } } }',
    '  return 0;',
    '}',
  ].join('\n');
  write('lib/tangled.mjs', `${tangled}\n`);
  write(
    'test/scope.test.mjs',
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      tangled,
      'export const n = isNaN(1);',
      "test('asserts', () => assert.equal(tangled(0), 0));",
      "test('asserts', () => assert.equal(tangled(1), 0));",
      '',
    ].join('\n'),
  );

  // The unchanged rename is not counted. sonar-project.properties ignores the empty-test-file rule on the replay
  // runners only.
  const empty = "import test from 'node:test';\nexport const none = test;\n";
  write('mirage/test/parity-replay.test.mjs', empty);
  write('mirage/test/parity-replay-2.test.mjs', empty);
  write('test/empty.test.mjs', empty);

  assert.deepEqual(await reported('HEAD', 5), [
    'lib/tangled.mjs:1 sonarjs/cognitive-complexity',
    'test/empty.test.mjs:0 sonarjs/no-empty-test-file',
    'test/scope.test.mjs:9 sonarjs/no-duplicate-test-title',
  ]);
});

test('a test that asserts only through an arrow-function helper is reported, as the server reports it', async (t) => {
  const { write, commit, reported } = gitFixture(t);
  write('README.md', 'Fixture\n');
  commit('base');
  // The rule follows a helper written as a function declaration, not one assigned to a constant or imported.
  write(
    'test/helper.test.mjs',
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      'const expectOne = (value) => assert.equal(value, 1);',
      "test('asserts through a helper', () => {",
      '  expectOne(1);',
      '});',
      'function expectTwo(value) {',
      '  assert.equal(value, 2);',
      '}',
      "test('asserts through a declared helper', () => {",
      '  expectTwo(2);',
      '});',
      '',
    ].join('\n'),
  );

  assert.deepEqual(await reported('HEAD', 1), ['test/helper.test.mjs:4 sonarjs/assertions-in-tests']);
});

test('sources are checked by the sonarjs rules that need type information by the parameter limit and by the rule against an if alone in an else', async (t) => {
  const { write, commit, reported } = gitFixture(t);
  write('README.md', 'Fixture\n');
  commit('base');
  write(
    'lib/typed.mjs',
    [
      'export const total = [1, 2].reduce((sum, value) => sum + value);',
      'export const seven = (a, b, c, d, e, f, g) => [a, b, c, d, e, f, g];',
      'export const eight = (a, b, c, d, e, f, g, h) => [a, b, c, d, e, f, g, h];',
      'export function sign(value) {',
      '  if (value > 0) return 1;',
      '  else {',
      '    if (value < 0) return -1;',
      '  }',
      '  return 0;',
      '}',
      '',
    ].join('\n'),
  );

  assert.deepEqual(await reported('HEAD', 1), [
    'lib/typed.mjs:1 sonarjs/reduce-initial-value',
    'lib/typed.mjs:3 max-params',
    'lib/typed.mjs:7 no-lonely-if',
  ]);
});

// @test-kind tooling: the S3776 and S7778 counterparts report a source as the hosted server reported it (pull request 145: a function of this shape at 20, the plugin counts 14)
test('a function is counted as the server counts it after a function in a conditional expression, and two pushes in a row are reported', async (t) => {
  const { write, commit, scanned } = gitFixture(t);
  write('README.md', 'Fixture\n');
  commit('base');
  // `raised` and `level` differ only in the branch of the conditional expression: a function, or a name.
  write(
    'lib/search.mjs',
    [
      'export function raised(folder, device, ceilings, starts, io) {',
      '  const repository = starts ? () => true : io.repository;',
      '  for (let dir = folder; ;) {',
      '    if (dir !== folder && io.device(dir) !== device) return undefined;',
      '    const taken = io.marker(dir);',
      "    if (taken === 'checkout') return { folder, entry: dir };",
      "    if (taken === 'none') return { folder, entry: null };",
      '    if (io.head(dir) && repository(dir)) return { folder, entry: dir };',
      '    const parent = io.parent(dir);',
      '    if (parent === dir || ceilings.some((ceiling) => io.same(ceiling, parent))) return { folder, entry: null };',
      '    dir = parent;',
      '  }',
      '}',
      'export function level(folder, device, ceilings, starts, io) {',
      '  const repository = starts ? io.always : io.repository;',
      '  for (let dir = folder; ;) {',
      '    if (dir !== folder && io.device(dir) !== device) return undefined;',
      '    const taken = io.marker(dir);',
      "    if (taken === 'checkout') return { folder, entry: dir };",
      "    if (taken === 'none') return { folder, entry: null };",
      '    if (io.head(dir) && repository(dir)) return { folder, entry: dir };',
      '    const parent = io.parent(dir);',
      '    if (parent === dir || ceilings.some((ceiling) => io.same(ceiling, parent))) return { folder, entry: null };',
      '    dir = parent;',
      '  }',
      '}',
      'export function twice(items, more) {',
      '  const all = [];',
      '  all.push(...items);',
      '  all.push(...more);',
      '  return all;',
      '}',
      '',
    ].join('\n'),
  );

  const { report } = await scanned('HEAD', 1);
  assert.deepEqual(report, [
    'lib/search.mjs:1 sonarjs/cognitive-complexity Refactor this function to reduce its Cognitive Complexity from 20 to the 15 allowed.',
    'lib/search.mjs:30 unicorn/prefer-single-call Do not call `Array#push()` multiple times.',
  ]);
});

// @test-kind tooling: the S7763 counterpart reports a source as the hosted server reported it (pull request 145: one name of an import that is only exported again, beside a name the file uses)
test('a name that is only exported again is reported beside names of its import that the file uses', async (t) => {
  const { write, commit, scanned } = gitFixture(t);
  write('README.md', 'Fixture\n');
  write('lib/origin.mjs', 'export const used = 1;\nexport const again = 2;\nexport const both = 3;\n');
  commit('base');
  write(
    'lib/passes.mjs',
    [
      "import { used, again, both } from './origin.mjs';",
      'export const twice = used * 2 + both;',
      'export { again, both };',
      '',
    ].join('\n'),
  );

  // An export with a documentation comment is an export that is not reported: the name beside it is only exported
  // again. A namespace that is also the default export, and a name that a `let` takes, are used.
  write(
    'lib/shapes.mjs',
    [
      "import { documented } from './origin.mjs';",
      "import * as space from './origin.mjs';",
      "import { taken } from './origin.mjs';",
      '/** Kept under its old name. */',
      'export const former = documented;',
      'export { documented };',
      'export default space;',
      'export { space };',
      'export let changing = taken;',
      'export { taken };',
      '',
    ].join('\n'),
  );

  const { report } = await scanned('HEAD', 2);
  assert.deepEqual(report, [
    'lib/passes.mjs:3 unicorn/prefer-export-from Use `export…from` to re-export `again`.',
    'lib/shapes.mjs:6 unicorn/prefer-export-from Use `export…from` to re-export `documented`.',
  ]);
});

/** The findings (`<line> <message>`) of `rule` with `options` in the module `code`. */
function ruleFindings(rule, options, code) {
  const config = {
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
    plugins: { fixture: { rules: { rule } } },
    rules: { 'fixture/rule': ['error', ...options] },
  };
  return new Linter().verify(code, [config], 'lib/fixture.mjs').map(({ line, message }) => `${line} ${message}`);
}

// @test-kind tooling: the S7763 counterpart beside the plugin's rule in both of its modes, on invented modules
test('a name is reported for export…from exactly when the plugin, shown that name alone, reports it', async () => {
  const { exportFrom } = await import('../scripts/sonar-rules.mjs');
  const again = (line, name) => `${line} Use \`export…from\` to re-export \`${name}\`.`;
  // Per shape: the module, then what the plugin reports when it leaves used variables alone, when it checks them, and
  // what the counterpart reports.
  const shapes = [
    ["import { a } from 'x';\nexport { a };", [again(2, 'a')], [again(2, 'a')], [again(2, 'a')]],
    [
      "import { used, a } from 'x';\nexport const twice = used * 2;\nexport { a };",
      [],
      [again(3, 'a')],
      [again(3, 'a')],
    ],
    [
      "import { a } from 'x';\n/** Documented. */\nexport const b = a;\nexport { a };",
      [again(4, 'a')],
      [again(4, 'a')],
      [again(4, 'a')],
    ],
    [
      "import { used, a } from 'x';\n/** Documented. */\nexport const b = a;\nexport { a };\nused();",
      [],
      [again(4, 'a')],
      [again(4, 'a')],
    ],
    ["import { a } from 'x';\n/** Documented. */\nexport const b = a;", [], [], []],
    [
      "import { a } from 'x';\n/* A note. */\nexport const b = a;\nexport { a };",
      [again(3, 'b'), again(4, 'a')],
      [again(3, 'b'), again(4, 'a')],
      [again(3, 'b'), again(4, 'a')],
    ],
    ["import * as ns from 'x';\nexport default ns;\nexport { ns };", [], [again(3, 'ns')], []],
    ["import * as ns from 'x';\nexport { ns };", [again(2, 'ns')], [again(2, 'ns')], [again(2, 'ns')]],
    ["import { a } from 'x';\nexport let b = a;\nexport { a };", [], [again(3, 'a')], []],
    ["import { a } from 'x';\na();\nexport { a };", [], [again(3, 'a')], []],
    ["import d, { used } from 'x';\nused();\nexport default d;", [], [again(3, 'default')], [again(3, 'default')]],
    [
      "import { a } from 'x';\nimport { b } from 'y';\nb();\nexport { a, b };",
      [again(4, 'a')],
      [again(4, 'a'), again(4, 'b')],
      [again(4, 'a')],
    ],
  ];
  const plugin = unicorn.rules['prefer-export-from'];
  for (const [code, leavingUsed, checkingUsed, counterpart] of shapes) {
    assert.deepEqual(ruleFindings(plugin, [{ checkUsedVariables: false }], code), leavingUsed, code);
    assert.deepEqual(ruleFindings(plugin, [{ checkUsedVariables: true }], code), checkingUsed, code);
    assert.deepEqual(ruleFindings(exportFrom(), [], code), counterpart, code);
    // With one name to an import declaration the counterpart is the plugin that leaves used variables alone.
    if (!/import [^;]*,/.test(code)) assert.deepEqual(counterpart, leavingUsed, code);
  }
});

// @test-kind tooling: the S7763 and S3776 counterparts stop when the plugin rule they wrap lost a listener they need
test('a counterpart whose plugin rule lost a listener stops and names exactly what is missing', async () => {
  const { cognitiveComplexity, exportFrom } = await import('../scripts/sonar-rules.mjs');
  const without = (rule, ...selectors) => ({
    meta: rule.meta,
    create(context) {
      const listeners = { ...rule.create(context) };
      for (const selector of selectors) {
        assert.equal(typeof listeners[selector], 'function', `the plugin rule listens to ${selector}`);
        delete listeners[selector];
      }
      return listeners;
    },
  });
  const code = 'export function f(a) {\n  if (a) return 1;\n  return 0;\n}\n';
  const stopped = (rule) => {
    try {
      ruleFindings(rule, [], code);
    } catch (error) {
      return error.message.split('\n').find((line) => line.includes('no longer'));
    }
    return 'not stopped';
  };
  const complexity = sonarjs.rules['cognitive-complexity'];
  const listens = 'sonarjs/cognitive-complexity no longer listens to';
  assert.deepEqual(ruleFindings(cognitiveComplexity(), [], code), []);
  assert.match(
    stopped(cognitiveComplexity(without(complexity, 'IfStatement'))),
    new RegExp(`${listens} IfStatement\\.$`),
  );
  assert.match(
    stopped(cognitiveComplexity(without(complexity, ':function:exit'))),
    new RegExp(`${listens} :function:exit\\.$`),
  );
  assert.match(
    stopped(cognitiveComplexity(without(complexity, ':function', 'ForOfStatement', ':function:exit'))),
    new RegExp(`${listens} :function, ForOfStatement, :function:exit\\.$`),
  );
  assert.deepEqual(ruleFindings(exportFrom(), [], code), []);
  assert.match(
    stopped(exportFrom(without(unicorn.rules['prefer-export-from'], 'Program:exit'))),
    /unicorn\/prefer-export-from no longer reports as the file ends\.$/,
  );
});

// @test-kind tooling: a function passed by name to an array method is reported where SonarQube S7727 reports it
test('an imported function or one of several parameters passed by name to an array method is reported; other receivers and callbacks are not', async (t) => {
  const { write, commit, reported } = gitFixture(t);
  write('README.md', 'Fixture\n');
  commit('base');
  write('lib/keys.mjs', ['export const recordKey = (entry) => `${entry.pid} ${entry.identity}`;', ''].join('\n'));
  write(
    'lib/sessions.mjs',
    [
      "import { recordKey as canonical, recordKey } from './keys.mjs';",
      'const pid = (entry) => entry.pid;',
      'const numbered = (entry, index) => `${index} ${entry.pid}`;',
      'export function sessionKeys(recorded, changedAttributes = []) {',
      '  const mine = [...recorded];',
      '  return [',
      '    mine.map(recordKey),',
      '    changedAttributes.map(canonical),',
      '    mine.map(numbered),',
      '    mine.map(pid),',
      '    mine.map((entry) => recordKey(entry)),',
      '    mine.filter(Boolean),',
      '    recorded.map(recordKey),',
      '    mine.map(recordKey), // NOSONAR: invented exception',
      '  ];',
      '}',
      '',
    ].join('\n'),
  );

  assert.deepEqual(await reported('HEAD', 2), [
    'lib/sessions.mjs:7 paqvilo/no-array-callback-reference',
    'lib/sessions.mjs:8 paqvilo/no-array-callback-reference',
    'lib/sessions.mjs:9 paqvilo/no-array-callback-reference',
  ]);
});

// @test-kind tooling: a bare typeof of window, self or global in a source is reported as SonarQube S7764 reports it
test('a bare typeof of window, self or global in a source is reported; globalThis members and NOSONAR lines are not', async (t) => {
  const { write, commit, reported } = gitFixture(t);
  write('README.md', 'Fixture\n');
  commit('base');
  write(
    'lib/page.mjs',
    [
      "export const a = typeof window !== 'undefined';",
      'export const b = typeof globalThis.window;',
      'export const c = typeof self; // NOSONAR: invented',
      '',
    ].join('\n'),
  );
  write(
    'test/page.test.mjs',
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "export const a = typeof window !== 'undefined';",
      "test('page', () => assert.equal(typeof a, 'boolean'));",
      '',
    ].join('\n'),
  );

  assert.deepEqual(await reported('HEAD', 2), ['lib/page.mjs:1 no-restricted-syntax']);
});

// @test-kind tooling: the S7721, S7737, S7754 and S6557 counterparts report sources as the hosted server reported them
test('a nested declaration that needs nothing of its scope, an object default, find as a test and a prefix regex are reported in sources', async (t) => {
  const { write, commit, reported } = gitFixture(t);
  write('README.md', 'Fixture\n');
  commit('base');
  const source = [
    'export function outer(items, text) {',
    '  function alone(value) {',
    '    return value + 1;',
    '  }',
    '  const arrow = (value) => value * 2;',
    '  function uses() {',
    '    return items.length;',
    '  }',
    '  return [alone(1), arrow(2), uses()];',
    '}',
    'export function options(details = { nosniff: false }, empty = {}) {',
    '  return [details, empty];',
    '}',
    'export const has = (items) => (items.find((item) => item > 1) ? 1 : 0);',
    'export const prefixed = (text) => /^mscrm\\./.test(String(text));',
    'export const thenable = (value) => ({ then: value });',
    '',
  ].join('\n');
  write('lib/scopes.mjs', source);
  // The same lines in a test file are left to the test-scope rules.
  write(
    'test/scopes.test.mjs',
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      source,
      "test('scopes', () => assert.equal(outer([], '').length, 3));",
      '',
    ].join('\n'),
  );

  assert.deepEqual(await reported('HEAD', 2), [
    'lib/scopes.mjs:2 unicorn/consistent-function-scoping',
    'lib/scopes.mjs:11 unicorn/no-object-as-default-parameter',
    'lib/scopes.mjs:14 unicorn/prefer-array-some',
    'lib/scopes.mjs:15 @typescript-eslint/prefer-string-starts-ends-with',
    'lib/scopes.mjs:16 unicorn/no-thenable',
  ]);
});

// @test-kind tooling: the kept findings of the file-local profiles, on an invented Git repository fixture
test('findings of the test and main profiles are kept by text and path, and a kept run reports the same', async (t) => {
  const { write, commit, scanned, repository } = gitFixture(t);
  const record = path.join(repository, '.paqvilo/sonar-rules/findings.json');
  const title = "test('asserts', () => assert.equal(1, 1));";
  const tests = ["import assert from 'node:assert/strict';", "import test from 'node:test';", title, title];
  write('.gitignore', '.paqvilo/\n');
  write('package.json', '{ "name": "fixture", "type": "module" }\n');
  write('lib/numbers.mjs', 'export const kept = isNaN(1);\n');
  write('test/numbers.test.mjs', [...tests, ''].join('\n'));
  commit('one');
  write('lib/numbers.mjs', 'export const kept = isNaN(1);\nexport const second = isNaN(2);\n');
  commit('two');
  write(
    'lib/numbers.mjs',
    'export const kept = isNaN(1);\nexport const second = isNaN(2);\nexport const added = isNaN(3);\n',
  );
  write('test/numbers.test.mjs', [...tests, "test('asserts', () => assert.equal(2, 2));", ''].join('\n'));
  const added = [
    'lib/numbers.mjs:3 unicorn/prefer-number-properties',
    'test/numbers.test.mjs:5 sonarjs/no-duplicate-test-title',
  ];
  // What each file-local profile took from the record and linted itself: its current version, then its base version.
  const versions = ({ work }) =>
    work.filter((line) => !line.startsWith('typed')).map((line) => line.replace(/ on \d+ thread$/, ''));
  const linted = (profile) => ['current', 'base'].map((kind) => `${profile}: 0 ${kind} versions kept, 1 linted`);
  const kept = (profile) => ['current', 'base'].map((kind) => `${profile}: 1 ${kind} versions kept, 0 linted`);

  const cold = await scanned('HEAD', 2);
  assert.deepEqual(cold.findings, added);
  assert.deepEqual(versions(cold), [...linted('tests'), ...linted('main')]);
  const first = JSON.parse(fs.readFileSync(record, 'utf8'));
  assert.match(first.rules, /^[0-9a-f]{64}$/);
  assert.equal(Object.keys(first.entries).length, 4);

  // A kept run, and one against the older base: the same path has another text there, the test file the same text.
  const [warm, older] = await Promise.all([scanned('HEAD', 2), scanned('HEAD~1', 2)]);
  assert.deepEqual(warm.report, cold.report, 'kept findings give the report of a run that linted them');
  assert.deepEqual(versions(warm), [...kept('tests'), ...kept('main')]);
  assert.deepEqual(older.findings, ['lib/numbers.mjs:2 unicorn/prefer-number-properties', ...added]);
  assert.deepEqual(versions(older), [...kept('tests'), kept('main')[0], linted('main')[1]]);
});

// @test-kind tooling: the record of kept findings, on an invented Git repository fixture
test('a kept finding is read only for the same profile, path, text, manifests above it and rule set', async (t) => {
  const { findingCache } = await import('../scripts/sonar-rules.mjs');
  const { write, repository, env } = gitFixture(t);
  // The record asks Git in this process: give it the fixture's Git settings, as the script's own runs have them.
  const mine = Object.entries(process.env).filter(([name]) => name.startsWith('GIT_'));
  const clear = () => {
    for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
  };
  t.after(() => {
    clear();
    Object.assign(process.env, Object.fromEntries(mine));
  });
  clear();
  Object.assign(process.env, Object.fromEntries(Object.entries(env).filter(([name]) => name.startsWith('GIT_'))));
  const record = path.join(repository, '.paqvilo/sonar-rules/findings.json');
  const item = {
    file: 'lib/a.mjs',
    absolute: path.join(repository, 'lib/a.mjs'),
    text: 'export const a = isNaN(1);\n',
  };
  const findings = [{ ruleId: 'unicorn/prefer-number-properties', line: 1, message: 'Prefer `Number.isNaN`.' }];
  write('lib/a.mjs', item.text);
  const keep = () => {
    const cache = findingCache(repository);
    cache.set('main', item, findings);
    cache.save();
  };

  // Git does not ignore .paqvilo here: nothing is written and nothing is read.
  keep();
  assert.equal(fs.existsSync(path.join(repository, '.paqvilo')), false);
  write('.gitignore', '.paqvilo/\n');
  assert.equal(findingCache(repository).get('main', item), undefined, 'no record yet');
  keep();
  const kept = JSON.parse(fs.readFileSync(record, 'utf8'));
  assert.deepEqual(Object.values(kept.entries), [findings]);
  assert.deepEqual(fs.readdirSync(path.dirname(record)), ['findings.json'], 'the temporary file is gone');

  const read = (changes = {}, profile = 'main') => findingCache(repository).get(profile, { ...item, ...changes });
  assert.deepEqual(read(), findings);
  assert.equal(read({}, 'tests'), undefined);
  assert.equal(read({ text: `${item.text}\n` }), undefined);
  assert.equal(read({ file: 'lib/b.mjs', absolute: path.join(repository, 'lib/b.mjs') }), undefined);
  // Rules read the dependency manifests above a file: one that appears or changes there is a miss.
  write('lib/package.json', '{ "type": "module" }\n');
  assert.equal(read(), undefined);
  fs.rmSync(path.join(repository, 'lib/package.json'));
  assert.deepEqual(read(), findings);

  // An unreadable record, one of another rule set, and an entry that is not a list of findings hold nothing.
  for (const damaged of [
    '{"rules":',
    JSON.stringify({ ...kept, rules: 'another rule set' }),
    JSON.stringify({ ...kept, entries: [] }),
    JSON.stringify({
      ...kept,
      entries: Object.fromEntries(Object.keys(kept.entries).map((key) => [key, [{ line: 'x' }]])),
    }),
  ]) {
    fs.writeFileSync(record, damaged);
    assert.equal(read(), undefined, damaged);
  }
  keep();
  assert.deepEqual(JSON.parse(fs.readFileSync(record, 'utf8')).rules, kept.rules);
  assert.deepEqual(read(), findings);
});

// @test-kind tooling: every input of the rule set key of the kept findings changes it, so an older record is not read
test('the rule set of kept findings names the script, lockfile, linter packages, Node.js and the cached rule sets', async () => {
  const { ruleSetKey } = await import('../scripts/sonar-rules.mjs');
  const files = [];
  ruleSetKey({
    read: (file) => {
      files.push(file);
      return '';
    },
  });
  const root = fileURLToPath(new URL('..', import.meta.url));
  assert.deepEqual(
    files.map((file) => path.relative(root, file).replaceAll('\\', '/')),
    [
      'scripts/sonar-rules.mjs',
      'package-lock.json',
      ...['eslint', 'espree', 'eslint-plugin-sonarjs', 'eslint-plugin-unicorn', 'typescript-eslint'].map(
        (name) => `node_modules/${name}/package.json`,
      ),
    ],
  );
  const runtime = ['v26.15.1', 'win32', 'x64'];
  const ruleSets = (name, level = 'error') => [
    { files: [`${name}/**`], linterOptions: {}, languageOptions: { ecmaVersion: 2026 }, rules: { invented: level } },
  ];
  const key = (changes = {}) => ruleSetKey({ read: (file) => `text of ${file}`, runtime, ruleSets, ...changes });
  const keys = [
    key(),
    // Each file by itself: another text, and a file that is not there.
    ...files.map((changed) => key({ read: (file) => (file === changed ? 'another text' : `text of ${file}`) })),
    key({ read: () => 'absent' }),
    key({ runtime: ['v26.16.0', 'win32', 'x64'] }),
    key({ runtime: ['v26.15.1', 'linux', 'x64'] }),
    key({ runtime: ['v26.15.1', 'win32', 'arm64'] }),
    key({ ruleSets: (name) => ruleSets(name, name === 'main' ? 'off' : 'error') }),
    key({ ruleSets: (name) => ruleSets(name, name === 'tests' ? 'off' : 'error') }),
    key({ ruleSets: (name) => ruleSets(name).map((entry) => ({ ...entry, languageOptions: { ecmaVersion: 2025 } })) }),
    key({ ruleSets: (name) => ruleSets(name).map((entry) => ({ ...entry, files: ['other/**'] })) }),
  ];
  assert.equal(new Set(keys).size, keys.length, 'every changed input gives another key');
  assert.equal(key(), keys[0]);
  // This process's key is the one the record carries: its own Node.js is among the inputs.
  assert.notEqual(ruleSetKey(), ruleSetKey({ runtime: ['another Node.js', process.platform, process.arch] }));
  assert.equal(ruleSetKey(), ruleSetKey());
});

// @test-kind tooling: lint threads against one thread, on an invented Git repository fixture
test('lint threads report what one thread reports, a typed base version checked against the base versions before it', async (t) => {
  const { write, commit, scanned, repository } = gitFixture(t);
  const names = Array.from({ length: 26 }, (_, index) => `lib/f${String(index).padStart(2, '0')}.mjs`);
  for (const name of names) write(name, 'export const kept = isNaN(1);\nPromise.resolve(1);\n');
  write('lib/a-work.mjs', 'export function work() {\n  return 1;\n}\nPromise.resolve(0);\n');
  const user = "import { work } from './a-work.mjs';\nexport function run() {\n  work();\n}\nPromise.resolve(0);\n";
  write('lib/z-user.mjs', user);
  commit('base');
  for (const name of names)
    write(
      name,
      'export const kept = isNaN(1);\nPromise.resolve(1);\nexport const added = isNaN(2);\nPromise.resolve(2);\n',
    );
  // Now asynchronous: the unchanged call in z-user.mjs floats, and did not against the base version of a-work.mjs,
  // which is the first base version of the sequence while z-user.mjs is the last: another thread lints it.
  write('lib/a-work.mjs', 'export async function work() {\n  return 1;\n}\nPromise.resolve(0);\n');
  write('lib/z-user.mjs', `${user}export const more = 1;\n`);

  // Both scans only read the fixture repository, so they run concurrently.
  const [single, pooled] = await Promise.all([
    scanned('HEAD', 28, { PAQ_SONAR_RULES_THREADS: '1' }),
    scanned('HEAD', 28, { PAQ_SONAR_RULES_THREADS: '4' }),
  ]);
  assert.deepEqual(single.work, [
    'main: 0 current versions kept, 28 linted on 1 thread',
    'main: 0 base versions kept, 26 linted on 1 thread',
    'typed: 0 base versions kept, 28 linted on 1 thread',
  ]);
  assert.deepEqual(pooled.work, [
    'main: 0 current versions kept, 28 linted on 2 thread',
    'main: 0 base versions kept, 26 linted on 2 thread',
    'typed: 0 base versions kept, 28 linted on 3 thread',
  ]);
  assert.deepEqual(pooled.report, single.report);
  assert.deepEqual(single.findings, [
    ...names.flatMap((name) => [
      `${name}:3 unicorn/prefer-number-properties`,
      `${name}:4 @typescript-eslint/no-floating-promises`,
    ]),
    'lib/z-user.mjs:3 @typescript-eslint/no-floating-promises',
  ]);
  assert.equal(
    fs.existsSync(path.join(repository, '.paqvilo')),
    false,
    'a repository that does not ignore .paqvilo gets no record',
  );
});

// @test-kind tooling: the thread budget of the local SonarQube rule approximation
test('lint threads follow the CPUs a validation step is given, eight at most, and a thread needs enough files', async () => {
  const { threadBudget, threadCount, typedBaseEnds } = await import('../scripts/sonar-rules.mjs');
  assert.equal(threadBudget({}, 20), 8);
  assert.equal(threadBudget({}, 2), 2);
  assert.equal(threadBudget({ PAQ_TEST_PROCESS_SLOTS: '1' }, 20), 4);
  assert.equal(threadBudget({ PAQ_TEST_PROCESS_SLOTS: '1' }, 2), 2);
  assert.equal(threadBudget({ PAQ_TEST_PROCESS_SLOTS: '5' }, 20), 8);
  assert.equal(threadBudget({ PAQ_SONAR_RULES_THREADS: '12', PAQ_TEST_PROCESS_SLOTS: '1' }, 4), 12);
  for (const value of ['0', '', 'auto', '1.5'])
    assert.throws(() => threadBudget({ PAQ_SONAR_RULES_THREADS: value }, 4), /PAQ_SONAR_RULES_THREADS/);
  assert.deepEqual(
    [0, 50, 51, 101, 451].map((files) => threadCount(files, 50, 4)),
    [0, 0, 2, 3, 4],
  );
  assert.deepEqual(
    [8, 9, 18, 164].map((files) => threadCount(files, 8, 4)),
    [0, 2, 3, 4],
  );
  assert.equal(threadCount(451, 50, 1), 0);
  // A typed base thread opens every base version before its own, so each later thread lints fewer.
  assert.deepEqual(typedBaseEnds(76, 3), [46, 67, 76]);
  assert.deepEqual(typedBaseEnds(28, 3), [17, 25, 28]);
  assert.deepEqual(typedBaseEnds(9, 2), [6, 9]);
  assert.deepEqual(typedBaseEnds(3, 3), [1, 2, 3]);
});

const DROPPED = '@typescript-eslint/no-floating-promises';
const WORK = 'export async function work() {\n  return 1;\n}\nexport function plain() {\n  return 1;\n}\n';
const IMPORTS = [
  "import assert from 'node:assert/strict';",
  "import test from 'node:test';",
  "import { plain, work } from '../lib/work.mjs';",
];
// A test file whose line 5 drops a promise.
const DROPS = [...IMPORTS, "test('drops', async () => {", '  work();', '  assert.equal(await work(), plain());', '});'];

// @test-kind tooling: the guard against dropped promises in changed test files, on an invented Git repository fixture
test('a promise that a changed test file starts and drops is reported on any line, a kept or discarded one is not', async (t) => {
  const { write, commit, scanned } = gitFixture(t);
  write('lib/work.mjs', WORK);
  write('test/old.test.mjs', [...DROPS, ''].join('\n'));
  write('test/untouched.test.mjs', [...DROPS, ''].join('\n'));
  commit('base');
  // The dropped promise of the base version stays on its line: the change is the line after the test. The file that
  // is not changed drops the same promise and is not looked at.
  write('test/old.test.mjs', [...DROPS, 'export const changed = true;', ''].join('\n'));
  write(
    'test/shapes.test.mjs',
    [
      ...IMPORTS,
      "test('keeps or discards every promise', async () => {",
      '  await work();',
      '  const kept = work();',
      '  work().catch(() => {});',
      '  work().then(',
      '    () => {},',
      '    () => {},',
      '  );',
      '  void work();',
      '  plain();',
      '  assert.equal(await kept, 1);',
      '  return work();',
      '});',
      "test('drops', async () => {",
      '  work();',
      '  work().then((value) => assert.equal(value, 1));',
      '  work().finally(() => {});',
      '  (async () => {',
      '    await work();',
      '  })();',
      '  work(); // NOSONAR: no server rule, so this does not excuse it',
      '  assert.equal(plain(), 1);',
      '});',
      '',
    ].join('\n'),
  );
  // The test declarations themselves are not reported: without the types of Node.js the checker does not know what
  // they return. Sources keep the rule of the typed profile: only what the change adds, and NOSONAR excuses a line.
  write('lib/source.mjs', "import { work } from './work.mjs';\nwork();\nwork(); // NOSONAR: invented\n");

  const { findings, summary } = await scanned('HEAD', 3);
  assert.deepEqual(findings, [
    `lib/source.mjs:2 ${DROPPED}`,
    `test/old.test.mjs:5 ${DROPPED}`,
    ...[18, 19, 20, 21, 24].map((line) => `test/shapes.test.mjs:${line} ${DROPPED}`),
  ]);
  assert.match(summary[0], /; 1 new finding\(s\) of the local SonarQube rule approximation, 6 dropped promise\(s\) in/);
  assert.match(summary.at(-1), /mark a deliberate one with `void` and a comment that says why \(no NOSONAR\)/);
});

// @test-kind tooling: test helpers count as test files for the guard against dropped promises (invented repository)
test('a dropped promise in a test helper is reported as in a test file', async (t) => {
  const { write, commit, reported } = gitFixture(t);
  write('lib/work.mjs', WORK);
  write('mirage/lib/work.mjs', WORK);
  commit('base');
  const helper = (lib) =>
    `import { work } from '${lib}';\nexport function start() {\n  work();\n}\nexport const started = () => work();\n`;
  write('test/helpers/start.mjs', helper('../../lib/work.mjs'));
  write('mirage/test/support/start.mjs', helper('../../lib/work.mjs'));

  assert.deepEqual(await reported('HEAD', 2), [
    `mirage/test/support/start.mjs:3 ${DROPPED}`,
    `test/helpers/start.mjs:3 ${DROPPED}`,
  ]);
});

// @test-kind tooling: the declarations of node:test are safe calls for the guard where the types of Node.js are present (an invented declaration file stands for them)
test('test, it and describe declarations are not reported as dropped promises where the types of node:test are present', async (t) => {
  const { write, commit, reported } = gitFixture(t);
  write('lib/work.mjs', WORK);
  commit('base');
  // What the types of Node.js declare for these calls: each returns a promise. Without them, as in the fixtures of the
  // tests above, the checker does not know what the calls return.
  write(
    'types/node-test.d.ts',
    [
      "declare module 'node:test' {",
      '  function test(name: string, fn?: () => unknown): Promise<void>;',
      '  namespace test {',
      '    function skip(name: string, fn?: () => unknown): Promise<void>;',
      '    function todo(name: string, fn?: () => unknown): Promise<void>;',
      '    function only(name: string, fn?: () => unknown): Promise<void>;',
      '  }',
      '  function suite(name: string, fn?: () => unknown): Promise<void>;',
      '  export { test as default, test, test as it, suite, suite as describe };',
      '}',
      '',
    ].join('\n'),
  );
  const declarations = [
    '/// <reference path="../types/node-test.d.ts" />',
    "import assert from 'node:assert/strict';",
    "import test, { describe, it, suite } from 'node:test';",
    "import { work } from '../lib/work.mjs';",
    "describe('a suite', () => {",
    "  it('awaits', async () => {",
    '    assert.equal(await work(), 1);',
    '  });',
    "  it('drops', () => {",
    '    work();',
    '    assert.ok(true);',
    '  });',
    '});',
    "suite('another', () => {",
    "  test('top', async () => {",
    '    assert.equal(await work(), 1);',
    '  });',
    '});',
    "test.skip('skipped', () => assert.ok(true));",
    "test.todo('later');",
    "test.only('alone', () => assert.ok(true));",
    '',
  ];
  write('test/typed.test.mjs', declarations.join('\n'));

  // The test rules of SonarQube report the exclusive test and the assertions of a constant: they are not the subject.
  const dropped = (await reported('HEAD', 1)).filter((finding) => finding.endsWith(DROPPED));
  assert.deepEqual(dropped, [`test/typed.test.mjs:10 ${DROPPED}`]);
});

// @test-kind tooling: the programs and threads of the guard against dropped promises, on an invented Git repository fixture
test('many changed test files are checked in several programs, on threads when there are any, with one report', async (t) => {
  const { write, commit, scanned } = gitFixture(t);
  write('lib/work.mjs', WORK);
  commit('base');
  const names = Array.from({ length: 201 }, (_, index) => `test/t${String(index).padStart(3, '0')}.test.mjs`);
  for (const name of names) write(name, [...DROPS, ''].join('\n'));

  // Both scans only read the fixture repository, so they run concurrently. The memory is that of a machine with room
  // for a program on every thread, then that of one with 8 GiB, whose four threads may run two programs at once.
  const large = { PAQ_TEST_SONAR_RULES_MEMORY_MIB: '32768' };
  const [single, pooled] = await Promise.all([
    scanned('HEAD', 201, { ...large, PAQ_SONAR_RULES_THREADS: '1' }),
    scanned('HEAD', 201, { ...large, PAQ_SONAR_RULES_THREADS: '4' }),
  ]);
  const small = await scanned('HEAD', 201, { PAQ_TEST_SONAR_RULES_MEMORY_MIB: '8192', PAQ_SONAR_RULES_THREADS: '4' });
  assert.equal(single.programs, 'promises: 201 whole test files in 2 program(s) on 1 thread(s)');
  assert.equal(pooled.programs, 'promises: 201 whole test files in 3 program(s) on 3 thread(s)');
  assert.equal(small.programs, 'promises: 201 whole test files in 2 program(s) on 2 thread(s)');
  assert.deepEqual(pooled.report, single.report);
  assert.deepEqual(small.report, single.report);

  // A thread that runs out of memory is reported with its profile and its limit. No scan is starved for it: with that
  // little memory V8 at times ends the whole process before the thread can report.
  const { threadFailure } = await import('../scripts/sonar-rules.mjs');
  const starved = Object.assign(new Error('Worker terminated due to reaching memory limit: JS heap out of memory'), {
    code: 'ERR_WORKER_OUT_OF_MEMORY',
  });
  const whatToSet = 'Give every thread a larger heap with NODE_OPTIONS=--max-old-space-size=<MiB>.';
  const limited = threadFailure(starved, 'promises', 48);
  assert.equal(
    limited.message,
    `A lint thread of the promises profile ran out of memory at its heap limit of 48 MiB. ${whatToSet}`,
  );
  assert.equal(limited.cause, starved);
  assert.equal(
    threadFailure(starved, 'typed').message,
    `A lint thread of the typed profile ran out of memory at the heap limit of the process. ${whatToSet}`,
  );
  const other = new Error('another failure');
  assert.equal(threadFailure(other, 'promises', 48), other);
  assert.deepEqual(
    single.findings,
    names.map((name) => `${name}:5 ${DROPPED}`),
  );
});

// @test-kind tooling: the memory bound of the guard against dropped promises
test('the heap limits of the programs at once stay within three quarters of the memory, a thread to each', async () => {
  const { programLimits } = await import('../scripts/sonar-rules.mjs');
  const GIB = 2 ** 30;
  assert.deepEqual(
    [4, 6, 7.6, 8, 12, 16, 34].map((memory) => programLimits(8, memory * GIB)),
    [1, 1, 2, 2, 3, 4, 8].map((atOnce) => ({ heap: 2560, atOnce })),
  );
  assert.deepEqual(programLimits(4, 8 * GIB), { heap: 2560, atOnce: 2 });
  assert.deepEqual(programLimits(4, 64 * GIB), { heap: 2560, atOnce: 4 });
  assert.deepEqual(programLimits(1, 64 * GIB), { heap: 2560, atOnce: 1 });
  // A machine with less to give than one heap limit runs one program with what it has.
  assert.deepEqual(programLimits(4, 2 * GIB), { heap: 1536, atOnce: 1 });
  assert.deepEqual(programLimits(4, 64 * 2 ** 20), { heap: 48, atOnce: 1 });
  assert.deepEqual(programLimits(4, 1), { heap: 1, atOnce: 1 });
  assert.equal(programLimits(1).atOnce, 1, 'this machine runs one program at least');
});

// @test-kind tooling: a test file that does not parse is a finding of the test rules alone (invented repository)
test('a test file that does not parse is reported once, by the test rules, and is no dropped promise', async (t) => {
  const { write, commit, scanned } = gitFixture(t);
  const broken = [...IMPORTS, "test('broken', () => {", '  assert.equal(plain(), 1;', '});'];
  write('lib/work.mjs', WORK);
  write('test/old.test.mjs', [...broken, ''].join('\n'));
  commit('base');
  // The base version of old.test.mjs does not parse either: what a version of the server's rules held is not new.
  write('test/old.test.mjs', [...broken, 'export const changed = true;', ''].join('\n'));
  write('test/new.test.mjs', [...broken, ''].join('\n'));
  write('test/drops.test.mjs', [...DROPS, ''].join('\n'));

  const { findings, summary } = await scanned('HEAD', 3);
  assert.deepEqual(findings, [`test/drops.test.mjs:5 ${DROPPED}`, 'test/new.test.mjs:5 parse']);
  assert.match(summary[0], /; 1 new finding\(s\) of the local SonarQube rule approximation, 1 dropped promise\(s\) in/);
});

// @test-kind tooling: the guard against dropped promises reads a test file that the server analyses as a source
test('a test file outside the test folders keeps the source rules, and the guard reads it whole', async (t) => {
  const { write, commit, scanned } = gitFixture(t);
  const flow = [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { work } from '../../lib/work.mjs';",
    "test('drops', async () => {",
    '  work();',
    '  assert.equal(await work(), 1);',
    '});',
  ];
  write('lib/work.mjs', WORK);
  write('examples/flow/run.test.mjs', [...flow, ''].join('\n'));
  commit('base');
  // Line 5 is the base version's, line 8 carries NOSONAR: the typed profile reports neither in a source. Line 9 is a
  // finding of the rules for sources, which a file of the test folders does not get.
  write(
    'examples/flow/run.test.mjs',
    [...flow, 'work(); // NOSONAR: no server rule, so this does not excuse it', 'export const n = isNaN(1);', ''].join(
      '\n',
    ),
  );
  // A source that is no test file keeps the typed profile's rule: only what the change adds.
  write('examples/flow/run.mjs', "import { work } from '../../lib/work.mjs';\nwork();\n");

  const { findings, summary } = await scanned('HEAD', 2);
  assert.deepEqual(findings, [
    `examples/flow/run.mjs:2 ${DROPPED}`,
    `examples/flow/run.test.mjs:5 ${DROPPED}`,
    `examples/flow/run.test.mjs:8 ${DROPPED}`,
    'examples/flow/run.test.mjs:9 unicorn/prefer-number-properties',
  ]);
  assert.match(summary[0], /; 2 new finding\(s\) of the local SonarQube rule approximation, 2 dropped promise\(s\) in/);
});

// @test-kind tooling: the guard against dropped promises knows the asynchronous assertions of node:assert
test("an asynchronous assertion that is not awaited is a dropped promise; a subtest is the runner's", async (t) => {
  const { write, commit, scanned } = gitFixture(t);
  const assertions = [
    "import assert, { doesNotReject, strict } from 'node:assert';",
    "import * as every from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { work } from '../lib/work.mjs';",
    "test('asserts', async (t) => {",
    '  assert.rejects(work());',
    '  doesNotReject(work());',
    '  strict.rejects(work());',
    '  every.doesNotReject(work());',
    '  await assert.rejects(work());',
    '  assert.equal(await work(), 1);',
    "  t.test('a subtest', async () => {",
    '    assert.equal(await work(), 1);',
    '  });',
    '  return assert.doesNotReject(work());',
    '});',
  ];
  write('lib/work.mjs', WORK);
  write('test/asserts.test.mjs', [...assertions, ''].join('\n'));
  write('test/required.test.cjs', "const assert = require('node:assert/strict');\nassert.rejects(Promise.reject());\n");
  commit('base');
  // The assertions are the base version's: the server's rule for them (S8780, new lines only) is not the subject.
  write('test/asserts.test.mjs', [...assertions, 'export const changed = true;', ''].join('\n'));
  write(
    'test/required.test.cjs',
    "const assert = require('node:assert/strict');\nassert.rejects(Promise.reject());\nmodule.exports = 1;\n",
  );

  const { findings } = await scanned('HEAD', 2);
  assert.deepEqual(findings, [
    ...[6, 7, 8, 9].map((line) => `test/asserts.test.mjs:${line} ${DROPPED}`),
    `test/required.test.cjs:2 ${DROPPED}`,
  ]);
});
