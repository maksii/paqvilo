// @test-kind tooling: scripts/test-groups.mjs runs test files that can share a process in groups and keeps the lane's verdict, names and isolated files
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { tempDirSync } from './fixture.mjs';
import { packageTests } from '../scripts/ci.mjs';
import { lateErrorReport } from '../scripts/test-group-entry.mjs';
import {
  dealGroups,
  groupOutcomes,
  groupSettings,
  groupsOff,
  isolatedFiles,
  readRecord,
  secondRunReport,
  testPlan,
} from '../scripts/test-groups.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const script = (name) => pathToFileURL(path.join(root, 'scripts', name)).href;
const posix = (file) => file.replaceAll('\\', '/');
// Hang guard only: a blocked synchronous child cannot be ended by the test runner.
const HANG_GUARD_MS = 170_000;

/**
 * A package folder with the given files, and `run`: its test files through the groups, as a lane runs them.
 * `moduleGlobals` adds to the globals that the settings of the package list for its modules.
 */
function fixturePackage(t, files, { moduleGlobals = {} } = {}) {
  const directory = tempDirSync('paqvilo-groups-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
    fs.writeFileSync(path.join(directory, name), text);
  }
  fs.writeFileSync(
    path.join(directory, 'run.mjs'),
    `import { runTests } from ${JSON.stringify(script('test-groups.mjs'))};
const [flags, ...files] = process.argv.slice(2);
process.exitCode = await runTests(files, JSON.parse(flags), {
  cwd: process.cwd(),
  settings: { files: 8, seconds: 60, isolated: {}, moduleGlobals: ${JSON.stringify({ 'fixture{Config,Registry*}': 'a module of the fixture', ...moduleGlobals })} },
  weights: {},
});
`,
  );
  // A test run inside a test process reports to its parent instead of the terminal unless this is removed. The
  // switch that turns the groups off belongs to the run that sets it, not to these.
  const { NODE_TEST_CONTEXT: _outer, PAQ_TEST_GROUPS: _switch, ...env } = process.env;
  const spawn = (args, variables = {}) => {
    const result = spawnSync(process.execPath, args, {
      cwd: directory,
      env: { ...env, ...variables },
      encoding: 'utf8',
      windowsHide: true,
      timeout: HANG_GUARD_MS,
    });
    // Without colour: the reporter colours its lines where FORCE_COLOR is set, as it is in CI. A run the guard ended
    // has no status.
    return { status: result.status, output: posix(stripVTControlCharacters(result.stdout + result.stderr)) };
  };
  const tests = Object.keys(files).filter((name) => name.endsWith('.test.mjs'));
  return {
    directory,
    spawn,
    run: (flags = [], variables = {}) =>
      spawn(['run.mjs', JSON.stringify(['--test-reporter=spec', ...flags]), ...tests], variables),
  };
}

const passing = (name) => `import { test } from 'node:test';\ntest('${name}', () => {});\n`;

test('a group closes at its file count or its recorded seconds, the longest files first', () => {
  const weights = { 'test/long.test.mjs': 50, 'test/longer.test.mjs': 70, 'test/mid.test.mjs': 20 };
  const files = [
    'test/b.test.mjs',
    'test/mid.test.mjs',
    'test/a.test.mjs',
    'test/longer.test.mjs',
    'test/long.test.mjs',
  ];
  const groups = dealGroups([...files, 'test/c.test.mjs'], { weights, files: 3, seconds: 60 });
  assert.deepEqual(
    groups.map((group) => group.files),
    [
      // More seconds than a group holds: alone.
      ['test/longer.test.mjs'],
      // The next file would pass the seconds of a group.
      ['test/long.test.mjs'],
      // Files without a record count no seconds; the group closes at three files.
      ['test/mid.test.mjs', 'test/a.test.mjs', 'test/b.test.mjs'],
      ['test/c.test.mjs'],
    ],
  );
  assert.deepEqual(dealGroups([...files, 'test/c.test.mjs'].reverse(), { weights, files: 3, seconds: 60 }), groups);
});

test('a file keeps a process of its own when it is listed, or it or one of its test helpers depends on the process', (t) => {
  const { directory } = fixturePackage(t, {
    'test/plain.test.mjs': passing('plain'),
    'test/listed-one.test.mjs': passing('listed'),
    'test/argv.test.mjs': "import path from 'node:path';\nexport const name = path.basename(process.argv[1]);\n",
    'test/listener.test.mjs':
      "import { test } from 'node:test';\nprocess.on('exit', () => {});\ntest('x', () => {});\n",
    'test/handles.test.mjs': 'export const handles = process.getActiveResourcesInfo();\n',
    'test/awaited.test.mjs':
      "import { test } from 'node:test';\nawait test('first', () => {});\nconsole.log('after it');\n",
    'test/hooked.test.mjs': "import { helper } from './helpers/outer.mjs';\nhelper();\n",
    'test/watched.test.mjs': "import { watch } from './helpers/watch.mjs';\nwatch();\n",
    'test/cycle.test.mjs': "import './helpers/cycle-a.mjs';\n",
    'test/marked.test.mjs': `// A header.\n// @test-process own: reads once what its process knows\n${passing('marked')}`,
    'test/marked-helper.test.mjs': "import './helpers/own.mjs';\n",
    // Not a marker: it does not start its line.
    'test/quoted.test.mjs': "export const text = '// @test-process own: only text';\n",
    'test/helpers/own.mjs': '// @test-process own: holds the one handle of its process\nexport {};\n',
    'test/product.test.mjs': "import '../lib/product.mjs';\nconst lazy = () => import('../lib/product.mjs');\n",
    'test/helpers/outer.mjs': "export { helper } from './inner.mjs';\n",
    'test/helpers/inner.mjs':
      "import { after, test } from 'node:test';\nexport const helper = () => after(() => test);\n",
    'test/helpers/cycle-a.mjs': "import './cycle-b.mjs';\nimport './late.mjs';\n",
    'test/helpers/cycle-b.mjs': "import './cycle-a.mjs';\n",
    'test/helpers/late.mjs': "import { beforeEach } from 'node:test';\nbeforeEach(() => {});\n",
    // A file sees through this helper which modules an import loads: none that a file before it loaded.
    'test/helpers/watch.mjs':
      "import { registerHooks } from 'node:module';\nexport const watch = () => registerHooks({});\n",
    // The product may read what it likes: a group loads it once, as every process does.
    'lib/product.mjs': "import { after } from 'node:test';\nexport const started = process.argv[1] ?? after;\n",
  });
  const files = fs.globSync('test/*.test.mjs', { cwd: directory }).map(posix).sort();
  const isolated = isolatedFiles(files, {
    cwd: directory,
    isolated: { 'test/listed-*.test.mjs': 'the reason this file is listed with' },
  });
  const hooks =
    'imports node:test hooks: registered while it loads, they would belong to the first file of a group only';
  assert.deepEqual(Object.fromEntries(isolated), {
    'test/argv.test.mjs': 'reads process.argv[1], the script its process was started with',
    'test/awaited.test.mjs': 'awaits a test at its top level: in a group that wait ends before the test ran',
    'test/cycle.test.mjs': `its helper test/helpers/late.mjs ${hooks}`,
    'test/handles.test.mjs': 'looks at the modules or handles of its process',
    'test/hooked.test.mjs': `its helper test/helpers/inner.mjs ${hooks}`,
    'test/listed-one.test.mjs': 'the reason this file is listed with',
    'test/listener.test.mjs': 'adds a process listener when it is loaded',
    'test/marked-helper.test.mjs':
      'its helper test/helpers/own.mjs asks for a process of its own: holds the one handle of its process',
    'test/marked.test.mjs': 'asks for a process of its own: reads once what its process knows',
    'test/watched.test.mjs': 'its helper test/helpers/watch.mjs looks at the modules or handles of its process',
  });
  const plan = testPlan(files, { cwd: directory, settings: { files: 8, seconds: 60, isolated: {} } });
  assert.deepEqual(plan.groups, [
    ['test/listed-one.test.mjs', 'test/plain.test.mjs', 'test/product.test.mjs', 'test/quoted.test.mjs'],
  ]);
  // Without settings for the package nothing is grouped.
  assert.deepEqual(testPlan(files, { cwd: directory, settings: null }), { groups: [], alone: files, isolated: {} });
});

test('the files of a group share one process, and each starts with its own hooks, environment and folder', (t) => {
  const { run } = fixturePackage(t, {
    // What a module holds stays for the files after: the module is loaded once in their process.
    'lib/hook-runs.mjs': 'export const hookRuns = { count: 0 };\n',
    'test/a-first.test.mjs': `import { beforeEach, test } from 'node:test';
import { hookRuns } from '../lib/hook-runs.mjs';
process.env.PAQ_GROUP_FIXTURE = 'first';
process.chdir('test');
beforeEach(() => {
  hookRuns.count += 1;
});
test('first runs', () => {});
`,
    'test/b-second.test.mjs': `import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { hookRuns } from '../lib/hook-runs.mjs';
test('second starts clean', () => {
  // The first file's hook ran for its own test only, in this process.
  assert.equal(hookRuns.count, 1);
  assert.equal(process.env.PAQ_GROUP_FIXTURE, undefined);
  assert.equal(path.basename(process.cwd()) === 'test', false);
});
`,
    'test/c-alone.test.mjs': `import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { hookRuns } from '../lib/hook-runs.mjs';
test('alone has its process', () => {
  assert.equal(path.basename(process.argv[1]), 'c-alone.test.mjs');
  assert.equal(hookRuns.count, 0);
});
`,
  });
  const { status, output } = run();
  assert.equal(status, 0, output);
  assert.match(output, /\[test-groups\] 3 test files: 2 in 1 group processes, 1 in a process of their own\./);
  // Each file of the group is a suite with its name; the file alone reports as node --test always did.
  assert.match(output, /▶ test\/a-first\.test\.mjs\n\s+✔ first runs/);
  assert.match(output, /▶ test\/b-second\.test\.mjs\n\s+✔ second starts clean/);
  assert.match(output, /^✔ alone has its process/m);
  assert.match(output, /ℹ tests 3\n/);
  assert.doesNotMatch(output, /run again/);
});

test('a run that selects tests by name has no groups: a pattern means what it means to node --test', (t) => {
  const { run } = fixturePackage(t, {
    'test/a-first.test.mjs': passing('first runs'),
    'test/b-second.test.mjs': passing('second runs'),
  });
  // In a group the name of a test starts with the suite of its file.
  const { status, output } = run(['--test-name-pattern=^first']);
  assert.equal(status, 0, output);
  assert.match(output, /^✔ first runs/m);
  assert.doesNotMatch(output, /\[test-groups\]|▶/);
});

test('a failed test and a failed after hook fail the lane with their file and test named', (t) => {
  const { run } = fixturePackage(t, {
    'test/a-passes.test.mjs': passing('a passes'),
    'test/b-fails.test.mjs':
      "import { test } from 'node:test';\ntest('b breaks', () => {\n  throw new Error('b is broken');\n});\n",
    'test/c-after.test.mjs':
      "import { after, test } from 'node:test';\nafter(() => {\n  throw new Error('c clean-up failed');\n});\ntest('c passes', () => {});\n",
    'test/d-passes.test.mjs': passing('d still runs'),
  });
  const { status, output } = run();
  assert.equal(status, 1, output);
  assert.match(output, /✖ b breaks/);
  assert.match(output, /b is broken/);
  assert.match(output, /b-fails\.test\.mjs:2:1/);
  // The files after a failure run in the same process.
  assert.match(output, /✔ d still runs/);
  // With --test-isolation=none a failed file-level after hook leaves exit code 0; as a suite's hook it fails the file.
  assert.match(output, /✖ test\/c-after\.test\.mjs/);
  assert.match(output, /c clean-up failed/);
  // Only the failed files run again, and the output says what they do alone.
  assert.match(output, /\[test-groups\] 2 files failed in a group process or were not reached by it\./);
  assert.match(output, /\[test-groups\] test\/b-fails\.test\.mjs failed in test-group-1-of-1\.mjs and alone\./);
  assert.match(output, /\[test-groups\] test\/c-after\.test\.mjs failed in test-group-1-of-1\.mjs and alone\./);
  assert.match(output, /\[test-groups\] {3}✖ b breaks \(.*b-fails\.test\.mjs:2:1\) b is broken/);
});

test('a file that ends the process of its group does not hide the files around it', async (t) => {
  await t.test('with exit code 0 the other files decide', (t) => {
    const { run } = fixturePackage(t, {
      'test/a-passes.test.mjs': passing('a passes'),
      'test/b-exits.test.mjs': 'process.exit(0);\n',
      'test/c-passes.test.mjs': passing('c passes'),
    });
    const { status, output } = run();
    assert.equal(status, 0, output);
    // Whether the file before the exit had reported is the reporter's timing: it passes in one run or the other.
    assert.match(output, /\[test-groups\] \d files failed in a group process or were not reached by it\./);
    assert.match(output, /✔ a passes/);
    assert.match(output, /✔ c passes/);
    assert.match(
      output,
      /\[test-groups\] test\/c-passes\.test\.mjs was not reached or did not end in test-group-1-of-1\.mjs; alone it passed\./,
    );
  });
  await t.test('a file it never reached fails the lane when it fails alone', (t) => {
    const { run } = fixturePackage(t, {
      'test/a-exits.test.mjs': 'process.exit(0);\n',
      'test/b-fails.test.mjs':
        "import { test } from 'node:test';\ntest('b breaks', () => {\n  throw new Error('b is broken');\n});\n",
    });
    const { status, output } = run();
    assert.equal(status, 1, output);
    assert.match(output, /✖ b breaks/);
    assert.match(
      output,
      /\[test-groups\] test\/b-fails\.test\.mjs was not reached or did not end in test-group-1-of-1\.mjs; alone it failed\./,
    );
  });
  await t.test('with another exit code the lane fails and the others still report', (t) => {
    const { run } = fixturePackage(t, {
      'test/a-passes.test.mjs': passing('a passes'),
      'test/b-crashes.test.mjs': 'process.exit(7);\n',
      'test/c-passes.test.mjs': passing('c passes'),
    });
    const { status, output } = run();
    assert.equal(status, 1, output);
    assert.match(output, /✔ a passes/);
    assert.match(output, /✔ c passes/);
    assert.match(
      output,
      /test\/b-crashes\.test\.mjs was not reached or did not end in test-group-1-of-1\.mjs; alone it failed\./,
    );
    assert.match(
      output,
      /test\/c-passes\.test\.mjs was not reached or did not end in test-group-1-of-1\.mjs; alone it passed\./,
    );
  });
});

test('a test that never ends is ended by --test-timeout, blamed on its file, and the next file runs', (t) => {
  const { run } = fixturePackage(t, {
    'test/a-hangs.test.mjs': "import { test } from 'node:test';\ntest('never ends', () => new Promise(() => {}));\n",
    'test/b-passes.test.mjs': passing('after the hang'),
  });
  const { status, output } = run(['--test-timeout=1000']);
  assert.equal(status, 1, output);
  assert.match(output, /▶ test\/a-hangs\.test\.mjs\n\s+✖ never ends/);
  assert.match(output, /test timed out after 1000ms/);
  assert.match(output, /▶ test\/b-passes\.test\.mjs\n\s+✔ after the hang/);
  assert.match(output, /\[test-groups\] test\/a-hangs\.test\.mjs failed in test-group-1-of-1\.mjs and alone\./);
});

test('a file that leaves an exit code or a replaced global behind fails under its name', (t) => {
  const { run } = fixturePackage(t, {
    'test/a-exit-code.test.mjs':
      "import { test } from 'node:test';\ntest('sets an exit code', () => {\n  process.exitCode = 3;\n});\n",
    'test/b-global.test.mjs':
      "import { test } from 'node:test';\ntest('replaces the clock', () => {\n  Date.now = () => 0;\n});\n",
    'test/c-passes.test.mjs': passing('c passes'),
  });
  const { status, output } = run();
  assert.equal(status, 1, output);
  assert.match(output, /✖ test\/a-exit-code\.test\.mjs changed its process/);
  assert.match(output, /test\/a-exit-code\.test\.mjs set process\.exitCode to 3\./);
  assert.match(output, /✖ test\/b-global\.test\.mjs changed its process/);
  assert.match(output, /test\/b-global\.test\.mjs replaced Date\.now and did not put it back\./);
  assert.match(output, /✔ c passes/);
});

test('a group process that something keeps alive after its last file says so and ends', (t) => {
  const { spawn } = fixturePackage(t, {
    'test/leaks.test.mjs':
      "import { test } from 'node:test';\ntest('leaves a timer', () => {\n  setInterval(() => {}, 1000);\n});\n",
    'group.mjs': `import { runGroup } from ${JSON.stringify(script('test-group-entry.mjs'))};\nawait runGroup(['test/leaks.test.mjs']);\n`,
  });
  const { status, output } = spawn(['--test', '--test-reporter=spec', '--test-timeout=1000', 'group.mjs']);
  assert.equal(status, 1, output);
  assert.match(output, /✔ leaves a timer/);
  assert.match(
    output,
    /\[test-groups\] This process still runs 1000 ms after its last test file ended \(.*\)\. One of its files left something open: test\/leaks\.test\.mjs\./,
  );
});

test('a file that removes, replaces or adds a global of any name fails under its name, and the next file starts clean', (t) => {
  const { run } = fixturePackage(t, {
    // What a module registers for its process stays, as the module does: under a registered symbol, or under a name
    // that the settings of the package list.
    'lib/registry.mjs': `export const shared = (globalThis[Symbol.for('paqvilo.fixture.shared')] ??= { loads: 0 });
shared.loads += 1;
export const listed = (globalThis.fixtureRegistryOfSchemas ??= {});
globalThis.fixtureConfig ??= listed;
`,
    'test/a-globals.test.mjs': `import { test } from 'node:test';
import '../lib/registry.mjs';
test('changes the globals', () => {
  delete globalThis.FormData;
  globalThis.fixtureAdded = 1;
  globalThis[Symbol('fixture private')] = 1;
  globalThis.performance = { fake: true };
  Object.defineProperty(globalThis, 'navigator', { value: { fake: true }, configurable: true });
});
`,
    'test/b-clean.test.mjs': `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listed, shared } from '../lib/registry.mjs';
test('starts with the globals of a new process', () => {
  assert.equal(globalThis.fixtureRegistryOfSchemas, listed);
  assert.equal(globalThis.fixtureConfig, listed);
  assert.equal(new FormData().has('a'), false);
  assert.equal('fixtureAdded' in globalThis, false);
  assert.equal(typeof performance.now, 'function');
  assert.equal(typeof Object.getOwnPropertyDescriptor(globalThis, 'navigator').get, 'function');
  const symbols = Object.getOwnPropertySymbols(globalThis).filter((symbol) => symbol !== Symbol.toStringTag);
  assert.deepEqual(symbols.filter((symbol) => Symbol.keyFor(symbol) === undefined), []);
  assert.equal(globalThis[Symbol.for('paqvilo.fixture.shared')], shared);
  assert.equal(shared.loads, 1);
});
`,
  });
  const { status, output } = run();
  assert.equal(status, 1, output);
  assert.match(output, /✖ test\/a-globals\.test\.mjs changed its process/);
  assert.match(output, /test\/a-globals\.test\.mjs removed FormData and did not put it back, replaced /);
  assert.match(output, /replaced (?:performance, navigator|navigator, performance) and did not put them back, added /);
  assert.match(output, /added fixtureAdded, Symbol\(fixture private\) to the globals and did not remove them\./);
  assert.match(output, /▶ test\/b-clean\.test\.mjs\n\s+✔ starts with the globals of a new process/);
  assert.doesNotMatch(output, /b-clean\.test\.mjs changed its process/);
});

test('a file whose import never settles fails under its name after --test-timeout, and the files after it run alone', (t) => {
  const { run } = fixturePackage(t, {
    'test/a-passes.test.mjs': passing('a passes'),
    'test/b-stuck.test.mjs':
      "import { test } from 'node:test';\ntest('before the await', () => {});\nawait new Promise(() => {});\ntest('after the await', () => {});\n",
    'test/c-passes.test.mjs': passing('c passes'),
  });
  const { status, output } = run(['--test-timeout=1000']);
  // The run ends by itself: nothing but the import's own limit notices the file.
  assert.equal(status, 1, output);
  assert.match(output, /▶ test\/a-passes\.test\.mjs\n\s+✔ a passes/);
  assert.match(output, /✖ test\/b-stuck\.test\.mjs/);
  assert.match(output, /test\/b-stuck\.test\.mjs is still loading after 1000 ms \(--test-timeout\)/);
  assert.match(output, /\[test-groups\] 2 files failed in a group process or were not reached by it\./);
  assert.match(output, /\[test-groups\] test\/b-stuck\.test\.mjs failed in test-group-1-of-1\.mjs and alone\./);
  assert.match(output, /^✔ c passes/m);
  assert.match(
    output,
    /\[test-groups\] test\/c-passes\.test\.mjs was not reached or did not end in test-group-1-of-1\.mjs; alone it passed\./,
  );
});

test('a group process that fails although its files passed has each file run alone, and that run ends too', (t) => {
  const { run } = fixturePackage(t, {
    'test/a-leaks.test.mjs': `import http from 'node:http';
import { test } from 'node:test';
test('leaves a server listening', async () => {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});
`,
    'test/b-passes.test.mjs': passing('b passes'),
  });
  const { status, output } = run(['--test-timeout=1000']);
  assert.equal(status, 1, output);
  assert.match(output, /▶ test\/a-leaks\.test\.mjs\n\s+✔ leaves a server listening/);
  assert.match(
    output,
    /\[test-groups\] This process still runs 1000 ms after its last test file ended \(.*\)\. One of its files left something open: test\/a-leaks\.test\.mjs, test\/b-passes\.test\.mjs\./,
  );
  // No file failed and none was left out: the exit of the process is all that failed, so every file runs again.
  assert.match(output, /\[test-groups\] 2 files failed in a group process or were not reached by it\./);
  assert.match(
    output,
    /\[test-groups\] This process still runs 1000 ms after the tests of test\/a-leaks\.test\.mjs ended \(.*\)\. test\/a-leaks\.test\.mjs left something open\./,
  );
  assert.match(
    output,
    /\[test-groups\] test\/a-leaks\.test\.mjs passed in test-group-1-of-1\.mjs, whose process failed; alone it failed\./,
  );
  assert.match(
    output,
    /\[test-groups\] test\/b-passes\.test\.mjs passed in test-group-1-of-1\.mjs, whose process failed; alone it passed\./,
  );
});

test('an error that arrives after its file ended fails under that file, not under the file that runs by then', (t) => {
  const { run } = fixturePackage(t, {
    // The files of a group share the modules: the second file opens what the first file waits for.
    'lib/gate.mjs': 'export const gate = Promise.withResolvers();\n',
    'test/a-late.test.mjs': `import { test } from 'node:test';
import { gate } from '../lib/gate.mjs';
test('leaves work that rejects', () => {
  gate.promise.then(() => Promise.reject(new Error('late from a')));
});
`,
    // The rejection exists once this test opens the gate, and nobody handles it before the test goes on.
    'test/b-waits.test.mjs': `import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { gate } from '../lib/gate.mjs';
test('b waits', async () => {
  gate.resolve();
  await nextTurn();
});
`,
  });
  const { status, output } = run();
  assert.equal(status, 1, output);
  assert.match(output, /✖ test\/a-late\.test\.mjs failed outside its tests/);
  assert.match(
    output,
    /An error arrived while test\/b-waits\.test\.mjs ran, outside the tests that ran then, and its stack names test\/a-late\.test\.mjs: Error: late from a/,
  );
  assert.match(output, /▶ test\/b-waits\.test\.mjs\n\s+✔ b waits/);
  assert.match(output, /✔ test\/b-waits\.test\.mjs/);
  assert.doesNotMatch(output, /b-waits\.test\.mjs changed its process/);
  assert.doesNotMatch(output, /set process\.exitCode/);
});

test('a late error belongs to the file its stack names, else to the file that started its code, else to the files so far', () => {
  const files = ['test/a.test.mjs', 'test/b.test.mjs', 'test/c.test.mjs'];
  const cwd = path.join(root, 'mirage');
  const thrownIn = (file) =>
    Object.assign(new Error('late'), {
      stack: `Error: late\n    at Timeout._onTimeout (${pathToFileURL(path.join(cwd, file)).href}:3:9)\n    at listOnTimeout (node:internal/timers:685:17)`,
    });
  const product = Object.assign(new Error('late'), {
    stack: `Error: late\n    at flush (${pathToFileURL(path.join(cwd, 'lib/queue.mjs')).href}:9:3)`,
  });
  // The stack is evidence of the file that threw, also against the file whose code the error arrived in.
  assert.deepEqual(
    lateErrorReport({
      error: thrownIn('test/a.test.mjs'),
      from: 'test/b.test.mjs',
      during: 'test/c.test.mjs',
      files,
      cwd,
    }),
    {
      name: 'test/a.test.mjs failed outside its tests',
      message: `An error arrived while test/c.test.mjs ran, outside the tests that ran then, and its stack names test/a.test.mjs: ${thrownIn('test/a.test.mjs').stack}`,
    },
  );
  assert.deepEqual(
    lateErrorReport({ error: product, from: 'test/a.test.mjs', during: 'test/b.test.mjs', files, cwd }),
    {
      name: 'test/a.test.mjs failed outside its tests',
      message: `An error arrived while test/b.test.mjs ran, from code that test/a.test.mjs started and left running: ${product.stack}`,
    },
  );
  // Nothing names a file: it is the file that runs or one before it, never one after.
  assert.deepEqual(
    lateErrorReport({ error: 'a plain reason', from: undefined, during: 'test/b.test.mjs', files, cwd }),
    {
      name: 'test/b.test.mjs or a file before it failed outside its tests',
      message:
        'An error arrived while test/b.test.mjs ran, outside its tests. Neither its stack nor the code it arrived in ' +
        'names a test file: it comes from one of test/a.test.mjs, test/b.test.mjs: a plain reason',
    },
  );
});

test('a child and a worker that a file starts are started as under node --test, in its group and when it runs alone', (t) => {
  const reads = `let said = '';
  child.stdout.setEncoding('utf8').on('data', (text) => {
    said += text;
  });`;
  const { directory, run, spawn } = fixturePackage(t, {
    'lib/state.mjs': 'export const state = { files: 0 };\n',
    // Its standard output is all its parent reads. What it was started with goes to a file of the package: the exec
    // arguments, the names of the environment and the values a test runner sets.
    'child.mjs': `import fs from 'node:fs';
const env = Object.keys(process.env)
  .sort()
  .map((name) => (/^(?:NODE_OPTIONS$|NODE_TEST|PAQ)/.test(name) ? name + '=' + process.env[name] : name));
fs.appendFileSync('children.jsonl', JSON.stringify({ execArgv: process.execArgv, env }) + '\\n');
process.stdout.write('the child says this only\\n');
`,
    // A worker has the exec arguments its process was started with, whatever the process made of its own since.
    'worker.mjs': `import { fork } from 'node:child_process';
import { parentPort } from 'node:worker_threads';
const child = fork('child.mjs', { stdio: ['ignore', 'pipe', 'inherit', 'ipc'] });
${reads}
child.once('close', (code) => parentPort.postMessage({ code, said }));
`,
    'test/a-first.test.mjs': `import { test } from 'node:test';
import { state } from '../lib/state.mjs';
test('counts itself', () => {
  state.files += 1;
});
`,
    'test/b-starts.test.mjs': `import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { state } from '../lib/state.mjs';
// Fails behind another file, so that this file runs again alone.
test('is the first file of its process', () => {
  assert.equal(state.files, 0);
});
test('reads all that its child writes', async () => {
  const child = fork('child.mjs', { stdio: ['ignore', 'pipe', 'inherit', 'ipc'] });
  ${reads}
  const code = await new Promise((resolve) => child.once('close', resolve));
  assert.deepEqual({ code, said }, { code: 0, said: 'the child says this only\\n' });
});
test('reads all that its worker writes', async () => {
  const worker = new Worker('./worker.mjs', { stdout: true });
  const answered = new Promise((resolve, reject) => worker.once('message', resolve).once('error', reject));
  let written = '';
  for await (const text of worker.stdout.setEncoding('utf8')) written += text;
  assert.deepEqual(
    { answer: await answered, written },
    { answer: { code: 0, said: 'the child says this only\\n' }, written: '' },
  );
});
`,
  });
  const children = () =>
    fs
      .readFileSync(path.join(directory, 'children.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  const plain = spawn(['--test', '--test-reporter=spec', '--test-timeout=60000', 'test/b-starts.test.mjs']);
  assert.equal(plain.status, 0, plain.output);
  const [underNode, ...others] = children();
  assert.equal(others.length, 1);
  assert.ok(underNode.execArgv.includes('--test-timeout=60000'));
  // With --test-timeout the second run has its own module in the exec arguments of the test processes.
  const { status, output } = run(['--test-timeout=60000']);
  assert.equal(status, 1, output);
  assert.match(output, /▶ test\/b-starts\.test\.mjs\n\s+✖ is the first file of its process/);
  assert.match(
    output,
    /\[test-groups\] test\/b-starts\.test\.mjs failed in test-group-1-of-1\.mjs and passed alone: a file before it/,
  );
  // In its group and alone, the child of the file and the child of its worker.
  assert.equal(output.match(/✔ reads all that its child writes/g)?.length, 2, output);
  assert.equal(output.match(/✔ reads all that its worker writes/g)?.length, 2, output);
  const started = children();
  assert.equal(started.length, 6);
  for (const child of started) assert.deepEqual(child, underNode);
});

test('a file that leaves a value in a global whose accessor keeps it fails under its name, and the next file starts clean', (t) => {
  const { run } = fixturePackage(t, {
    // Node keeps what is assigned to these behind the accessor: their descriptors stay as they were.
    'test/a-storage.test.mjs': `import { test } from 'node:test';
test('replaces the storages', () => {
  globalThis.localStorage = { fake: 'local' };
  globalThis.sessionStorage = { fake: 'session' };
});
`,
    'test/b-clean.test.mjs': `import assert from 'node:assert/strict';
import { test } from 'node:test';
test('starts with the storages of a new process', () => {
  assert.equal(globalThis.localStorage?.fake, undefined);
  assert.equal(globalThis.sessionStorage?.fake, undefined);
});
`,
    'test/c-restores.test.mjs': `import assert from 'node:assert/strict';
import { test } from 'node:test';
test('replaces the local storage for its own time', (t) => {
  const fake = { fake: 'local' };
  globalThis.localStorage = fake;
  t.after(() => {
    globalThis.localStorage = undefined;
  });
  assert.equal(globalThis.localStorage, fake);
});
`,
  });
  const { status, output } = run();
  assert.equal(status, 1, output);
  assert.match(output, /✖ test\/a-storage\.test\.mjs changed its process/);
  assert.match(
    output,
    /test\/a-storage\.test\.mjs replaced (?:localStorage, sessionStorage|sessionStorage, localStorage) and did not put them back\./,
  );
  assert.match(output, /▶ test\/b-clean\.test\.mjs\n\s+✔ starts with the storages of a new process/);
  assert.match(output, /▶ test\/c-restores\.test\.mjs\n\s+✔ replaces the local storage for its own time/);
  assert.doesNotMatch(output, /(?:b-clean|c-restores)\.test\.mjs changed its process/);
});

test('a file that replaces what a module registered, or whose tests leave a registered symbol, fails under its name', (t) => {
  const { run } = fixturePackage(
    t,
    {
      // Registers when it loads: under a registered symbol, and under a name that the settings list.
      'lib/registry.mjs': `export const shared = (globalThis[Symbol.for('paqvilo.fixture.shared')] ??= { module: true });
export const listed = (globalThis.fixtureConfig ??= { module: true });
`,
      // Registers when it is first used, as the control registry of a page does: under a listed name and a listed symbol.
      'lib/lazy.mjs': `export const start = () => ({
  name: (globalThis.fixtureRegistryLazy ??= { module: true }),
  symbol: (globalThis[Symbol.for('paqvilo.fixture.lazy')] ??= { module: true }),
});
`,
      'test/a-leaves.test.mjs': `import { test } from 'node:test';
import '../lib/registry.mjs';
test('leaves a hook under a registered symbol', () => {
  globalThis[Symbol.for('paqvilo.fixture.hook')] = () => {};
});
test('replaces what the module registered when it loaded', () => {
  globalThis.fixtureConfig = { fake: true };
  globalThis[Symbol.for('paqvilo.fixture.shared')] = { fake: true };
});
`,
      'test/b-clean.test.mjs': `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { start } from '../lib/lazy.mjs';
import { listed, shared } from '../lib/registry.mjs';
test('starts with what the module registered', () => {
  assert.deepEqual([listed, shared], [{ module: true }, { module: true }]);
  assert.equal(globalThis.fixtureConfig, listed);
  assert.equal(globalThis[Symbol.for('paqvilo.fixture.shared')], shared);
  assert.equal(Symbol.for('paqvilo.fixture.hook') in globalThis, false);
});
test('is the first to use a module that registers then', () => {
  assert.deepEqual(start(), { name: { module: true }, symbol: { module: true } });
});
test('removes the hook it sets', (t) => {
  globalThis[Symbol.for('paqvilo.fixture.hook')] = () => {};
  t.after(() => delete globalThis[Symbol.for('paqvilo.fixture.hook')]);
});
`,
      'test/c-replaces.test.mjs': `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { start } from '../lib/lazy.mjs';
test('replaces what the module registered at its first use', () => {
  const { name, symbol } = start();
  assert.equal(globalThis.fixtureRegistryLazy, name);
  assert.equal(globalThis[Symbol.for('paqvilo.fixture.lazy')], symbol);
  globalThis.fixtureRegistryLazy = { fake: true };
  globalThis[Symbol.for('paqvilo.fixture.lazy')] = { fake: true };
});
`,
      'test/d-clean.test.mjs': `import assert from 'node:assert/strict';
import { test } from 'node:test';
test('finds what the module registered', () => {
  assert.deepEqual(globalThis.fixtureRegistryLazy, { module: true });
  assert.deepEqual(globalThis[Symbol.for('paqvilo.fixture.lazy')], { module: true });
});
`,
    },
    {
      moduleGlobals: {
        'Symbol.for(paqvilo.fixture.lazy)': 'the module of the fixture that registers at its first use',
      },
    },
  );
  const { status, output } = run();
  assert.equal(status, 1, output);
  assert.match(output, /✖ test\/a-leaves\.test\.mjs changed its process/);
  assert.match(
    output,
    /test\/a-leaves\.test\.mjs replaced fixtureConfig, Symbol\(paqvilo\.fixture\.shared\) and did not put them back, added Symbol\(paqvilo\.fixture\.hook\) to the globals and did not remove it\./,
  );
  assert.match(
    output,
    /▶ test\/b-clean\.test\.mjs\n\s+✔ starts with what the module registered .*\n\s+✔ is the first to use a module that registers then .*\n\s+✔ removes the hook it sets/,
  );
  assert.match(output, /✖ test\/c-replaces\.test\.mjs changed its process/);
  assert.match(
    output,
    /test\/c-replaces\.test\.mjs replaced fixtureRegistryLazy, Symbol\(paqvilo\.fixture\.lazy\) and did not put them back\./,
  );
  assert.match(output, /▶ test\/d-clean\.test\.mjs\n\s+✔ finds what the module registered/);
  assert.doesNotMatch(output, /(?:b-clean|d-clean)\.test\.mjs changed its process/);
});

test('a listed global that a test sets before its module, and a registered symbol of the top level of a file, pass for a registration', (t) => {
  // Each leaves what a registration leaves, a module's at its first use or when the file loads: the globals after the
  // file hold nothing that says who set them. CONTRIBUTING.md names both as the test file's to remove.
  const { run } = fixturePackage(t, {
    'lib/lazy.mjs': 'export const start = () => (globalThis.fixtureRegistryLazy ??= { module: true });\n',
    'test/a-sets.test.mjs': `import { test } from 'node:test';
globalThis[Symbol.for('paqvilo.fixture.top')] = { file: true };
test('sets a listed global before its module', () => {
  globalThis.fixtureRegistryLazy = { fake: true };
});
`,
    'test/b-finds.test.mjs': `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { start } from '../lib/lazy.mjs';
test('finds both', () => {
  assert.deepEqual(start(), { fake: true });
  assert.deepEqual(globalThis[Symbol.for('paqvilo.fixture.top')], { file: true });
});
`,
  });
  const { status, output } = run();
  assert.equal(status, 0, output);
  assert.match(output, /▶ test\/b-finds\.test\.mjs\n\s+✔ finds both/);
  assert.doesNotMatch(output, /changed its process/);
});

test('a global that is added and not listed fails its file with both remedies: restore it, or list it for its module', (t) => {
  const { run } = fixturePackage(t, {
    // A module of the package registers it; the file is only the first of its process to load the module.
    'lib/unlisted.mjs': 'export const registry = (globalThis.fixtureUnlisted ??= { module: true });\n',
    'test/a-loads.test.mjs': `import { test } from 'node:test';
import '../lib/unlisted.mjs';
test('loads the module', () => {});
`,
    'test/b-replaces.test.mjs': `import { test } from 'node:test';
test('replaces a global', () => {
  globalThis.structuredClone = () => null;
});
`,
  });
  const { status, output } = run();
  assert.equal(status, 1, output);
  assert.match(output, /✖ test\/a-loads\.test\.mjs changed its process/);
  assert.match(
    output,
    /test\/a-loads\.test\.mjs added fixtureUnlisted to the globals and did not remove it\. The files after it in the group share that process: restore it in the file, or give the file a process of its own in scripts\/test-groups\.json\. A global that a module of the package registers for its process, when it loads or when it is first used, is not the file's to remove: list its name under "moduleGlobals" in scripts\/test-groups\.json with the module, a registered symbol as Symbol\.for\(<key>\)\./,
  );
  // Nothing to list where nothing was added.
  assert.match(
    output,
    /test\/b-replaces\.test\.mjs replaced structuredClone and did not put it back\. The files after it in the group share that process: restore it in the file, or give the file a process of its own in scripts\/test-groups\.json\.\n/,
  );
});

test('a global that is not configurable stays: a listed one silently, any other named as what the runner cannot take back', (t) => {
  const { run } = fixturePackage(
    t,
    {
      // A function of a page: it marks the document it has prepared, once and for good.
      'lib/page-mark.mjs': `export function prepare(binding = 'fixtureMark') {
  const installed = Symbol.for('paqvilo.' + binding);
  if (globalThis[installed]) return false;
  Object.defineProperty(globalThis, installed, { value: true });
  return true;
}
`,
      'test/a-reaches.test.mjs': `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepare } from '../lib/page-mark.mjs';
test('is the first to prepare its process as the document', () => {
  assert.equal(prepare(), true);
});
`,
      'test/b-later.test.mjs': `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepare } from '../lib/page-mark.mjs';
test('finds the document prepared', () => {
  assert.equal(prepare(), false);
});
`,
      'test/c-fixes.test.mjs': `import { test } from 'node:test';
test('defines globals for good', () => {
  Object.defineProperty(globalThis, 'fixtureFixed', { value: 1 });
  Object.defineProperty(globalThis, Symbol.for('paqvilo.fixture.fixed'), { value: 1 });
  Object.defineProperty(globalThis, 'atob', { value: () => 'fixed', writable: false, configurable: false });
});
`,
      'test/d-after.test.mjs': `import assert from 'node:assert/strict';
import { test } from 'node:test';
test('starts with what could not be taken back', () => {
  assert.equal(globalThis.fixtureFixed, 1);
  assert.equal(globalThis[Symbol.for('paqvilo.fixture.fixed')], 1);
  assert.equal(atob('eA=='), 'fixed');
});
`,
    },
    {
      moduleGlobals: { 'Symbol.for(paqvilo.fixtureMark*)': 'the page function of the fixture that marks its document' },
    },
  );
  const { status, output } = run();
  assert.equal(status, 1, output);
  assert.match(output, /▶ test\/a-reaches\.test\.mjs\n\s+✔ is the first to prepare its process as the document/);
  assert.match(output, /▶ test\/b-later\.test\.mjs\n\s+✔ finds the document prepared/);
  assert.match(output, /✖ test\/c-fixes\.test\.mjs changed its process/);
  assert.match(
    output,
    /test\/c-fixes\.test\.mjs replaced atob and did not put it back, added fixtureFixed, Symbol\(paqvilo\.fixture\.fixed\) to the globals and did not remove them, left atob, fixtureFixed, Symbol\(paqvilo\.fixture\.fixed\) so that the runner cannot take them back either \(not configurable\): the files after it in the group start with them\. The files after it/,
  );
  // The file after it is not named for what it started with.
  assert.match(output, /▶ test\/d-after\.test\.mjs\n\s+✔ starts with what could not be taken back/);
  assert.doesNotMatch(output, /(?:a-reaches|b-later|d-after)\.test\.mjs changed its process/);
});

test('a record keeps the lines before a line that was cut off, and one damaged line costs only what it could have said', (t) => {
  const directory = tempDirSync('paqvilo-groups-record-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const entry = path.join(directory, 'test-group-1-of-2.mjs');
  const other = path.join(directory, 'test-group-2-of-2.mjs');
  const entries = [
    { entry, files: ['test/a.test.mjs', 'test/b.test.mjs', 'test/c.test.mjs'] },
    { entry: other, files: ['test/d.test.mjs', 'test/e.test.mjs'] },
  ];
  const suite = (of, name, failed = false) => JSON.stringify({ entry: of, suite: name, failed });
  const failure = (of, name) => JSON.stringify({ entry: of, failure: name, message: 'broke' });
  const record = (name, text) => {
    fs.writeFileSync(path.join(directory, name), text);
    return readRecord(path.join(directory, name));
  };
  const outcomes = (read, unreadable) =>
    groupOutcomes(entries, read.lines, { unreadable }).map(({ unreached, failed, unexplained }) => ({
      unreached,
      failed,
      unexplained,
    }));
  const whole = [
    suite(entry, 'test/a.test.mjs'),
    failure(entry, 'b breaks'),
    suite(entry, 'test/b.test.mjs', true),
    suite(other, 'test/d.test.mjs'),
  ];

  // The run ended while it wrote the line of test/e.test.mjs: the lines before it stand.
  const cut = record('cut.jsonl', `${whole.join('\n')}\n${suite(other, 'test/e.test.mjs').slice(0, 30)}`);
  assert.deepEqual(
    { lines: cut.lines.length, cut: cut.cut, damaged: cut.damaged },
    { lines: 4, cut: true, damaged: 0 },
  );
  assert.deepEqual(outcomes(cut, false), [
    { unreached: ['test/c.test.mjs'], failed: ['test/b.test.mjs'], unexplained: false },
    // test/d.test.mjs passed and does not run again; the file of the cut line has no line.
    { unreached: ['test/e.test.mjs'], failed: [], unexplained: false },
  ]);
  // A last line that is whole but for its end counts.
  assert.equal(record('open.jsonl', whole.join('\n')).lines.length, 4);
  assert.deepEqual(readRecord(path.join(directory, 'none.jsonl')), { lines: [], cut: false, damaged: 0 });

  // A line in the middle that is no record line: the suite line of test/e.test.mjs follows it.
  const garbage = [...whole, '{"entry":"/tmp/x","sui\u0000te', '17', suite(other, 'test/e.test.mjs')].join('\n') + '\n';
  const damaged = record('damaged.jsonl', garbage);
  assert.deepEqual(
    { lines: damaged.lines.length, cut: damaged.cut, damaged: damaged.damaged },
    { lines: 5, cut: false, damaged: 2 },
  );
  // The lost line may be the exit of the group whose files all passed: when the run failed, that group runs again.
  // The group with a failed test has no such line to lose.
  assert.deepEqual(outcomes(damaged, true), [
    { unreached: ['test/c.test.mjs'], failed: ['test/b.test.mjs'], unexplained: false },
    { unreached: [], failed: [], unexplained: true },
  ]);
  assert.deepEqual(outcomes(damaged, false)[1], { unreached: [], failed: [], unexplained: false });

  // The second run: a file without a failed test passed alone only where the record can say so.
  const cwd = directory;
  const alone = (name) => path.join(directory, name);
  const again = ['test/b.test.mjs', 'test/c.test.mjs', 'test/d.test.mjs', 'test/e.test.mjs'];
  const second = (text) => record('second.jsonl', text);
  const report = (read, code) =>
    secondRunReport(groupOutcomes(entries, damaged.lines, { unreadable: true }), again, {
      cwd,
      first: damaged,
      second: read,
      alone: code,
    });
  const failedC = failure(alone('test/c.test.mjs'), 'c breaks');
  const unknown = 'whether it fails alone is not known: the record of the second run has a line that cannot be read';
  assert.deepEqual(report(second(`${failedC}\n`), 1), [
    'test/b.test.mjs failed in test-group-1-of-2.mjs and passed alone: a file before it in the group changed their ' +
      'process, or the failure comes and goes. The group: test/a.test.mjs, test/b.test.mjs, test/c.test.mjs.',
    'test/c.test.mjs was not reached or did not end in test-group-1-of-2.mjs; alone it failed.',
    'test/d.test.mjs passed in test-group-2-of-2.mjs, whose process failed; alone it passed.',
    'test/e.test.mjs passed in test-group-2-of-2.mjs, whose process failed; alone it passed.',
    'Failed tests of both runs (4 files ran again, each in its own process):',
    '  ✖ b breaks broke',
    '  ✖ c breaks broke',
    'The record of the first run has a line that cannot be read: a failed test of it may be missing.',
  ]);
  // The failed second run lost a line, cut off or damaged: it may be the failure of any file without one.
  for (const text of [`${failedC}\n${failure(alone('test/d.test.mjs'), 'd breaks').slice(0, 20)}`, `${failedC}\n{{\n`])
    assert.deepEqual(report(second(text), 1).slice(0, 4), [
      `test/b.test.mjs failed in test-group-1-of-2.mjs; ${unknown}.`,
      'test/c.test.mjs was not reached or did not end in test-group-1-of-2.mjs; alone it failed.',
      `test/d.test.mjs passed in test-group-2-of-2.mjs, whose process failed; ${unknown}.`,
      `test/e.test.mjs passed in test-group-2-of-2.mjs, whose process failed; ${unknown}.`,
    ]);
  // node --test passed the second run: every file passed alone, whatever its record lost.
  assert.deepEqual(report(second('{{\n'), 0).slice(0, 2), [
    'test/b.test.mjs failed in test-group-1-of-2.mjs and passed alone: a file before it in the group changed their ' +
      'process, or the failure comes and goes. The group: test/a.test.mjs, test/b.test.mjs, test/c.test.mjs.',
    'test/c.test.mjs was not reached or did not end in test-group-1-of-2.mjs; alone it passed.',
  ]);
  assert.equal(
    report(second('{{\n'), 0).at(-1),
    'The record of the second run has a line that cannot be read: a failed test of it may be missing.',
  );
});

test('a failing test that is still to do is not a failed test of the second run', (t) => {
  const { run } = fixturePackage(t, {
    'lib/state.mjs': 'export const state = { files: 0 };\n',
    'test/a-first.test.mjs': `import { test } from 'node:test';
import { state } from '../lib/state.mjs';
test('counts itself', () => {
  state.files += 1;
});
`,
    'test/b-todo.test.mjs': `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { state } from '../lib/state.mjs';
// Fails behind another file, so that this file runs again alone.
test('is the first file of its process', () => {
  assert.equal(state.files, 0);
});
test('still to do', { todo: true }, () => {
  throw new Error('not built yet');
});
`,
  });
  const { status, output } = run();
  assert.equal(status, 1, output);
  // node --test reports the failure of such a test and passes its file.
  assert.match(output, /not built yet/);
  assert.match(
    output,
    /\[test-groups\] test\/b-todo\.test\.mjs failed in test-group-1-of-1\.mjs and passed alone: a file before it/,
  );
  assert.match(output, /\[test-groups\] {3}✖ is the first file of its process \(.*b-todo\.test\.mjs:5:1\)/);
  assert.doesNotMatch(output, /\[test-groups\] {3}✖ still to do/);
});

test('PAQ_TEST_GROUPS=off starts one process per file, and another value is refused', (t) => {
  const { run } = fixturePackage(t, {
    'test/a-first.test.mjs': passing('first runs'),
    'test/b-second.test.mjs': passing('second runs'),
  });
  const grouped = run();
  assert.equal(grouped.status, 0, grouped.output);
  assert.match(grouped.output, /\[test-groups\] 2 test files: 2 in 1 group processes/);
  assert.match(grouped.output, /▶ test\/a-first\.test\.mjs\n\s+✔ first runs/);
  const alone = run([], { PAQ_TEST_GROUPS: 'off' });
  assert.equal(alone.status, 0, alone.output);
  assert.match(alone.output, /^✔ first runs/m);
  assert.match(alone.output, /^✔ second runs/m);
  assert.doesNotMatch(alone.output, /\[test-groups\]|▶/);
  const refused = run([], { PAQ_TEST_GROUPS: '0' });
  assert.equal(refused.status, 1, refused.output);
  assert.match(refused.output, /PAQ_TEST_GROUPS is "0": the only value is "off"\./);
  assert.doesNotMatch(refused.output, /first runs/);
  assert.equal(groupsOff({}), false);
  assert.equal(groupsOff({ PAQ_TEST_GROUPS: '' }), false);
  assert.equal(groupsOff({ PAQ_TEST_GROUPS: 'off' }), true);
});

test('the Mirage unit script runs through the groups, the root script one process per file', () => {
  const scripts = (directory) =>
    JSON.parse(fs.readFileSync(path.join(root, directory, 'package.json'), 'utf8')).scripts;
  assert.match(
    scripts('mirage').test,
    /^node \.\.\/scripts\/test-groups\.mjs --test-reporter=spec .* test\/\*\.test\.mjs$/,
  );
  assert.deepEqual(packageTests('mirage', 'test').runner, [path.join(root, 'scripts/test-groups.mjs')]);
  assert.match(scripts('').test, /^node --test /);
  assert.deepEqual(packageTests('', 'test').runner, ['--test']);
  assert.equal(groupSettings(''), null);
  // The browser suites share fixtures between files through their own bootstrap and keep one process per file.
  for (const directory of ['', 'mirage']) assert.match(scripts(directory)['test:browser'], /^node --test /);
});

test('every listed Mirage file exists, and the plan of the suite holds each file once', () => {
  const cwd = path.join(root, 'mirage');
  const settings = groupSettings('mirage');
  const { files } = packageTests('mirage', 'test');
  const names = files.map(posix);
  for (const [pattern, reason] of Object.entries(settings.isolated)) {
    assert.ok(
      names.some((file) => path.matchesGlob(file, pattern)),
      `${pattern} matches no test file`,
    );
    assert.ok(reason.length > 20, `${pattern} needs its reason`);
  }
  for (const [pattern, reason] of Object.entries(settings.moduleGlobals))
    assert.ok(reason.length > 20, `${pattern} needs the module that registers it`);
  const plan = testPlan(names, { cwd, settings });
  assert.deepEqual([...plan.groups.flat(), ...plan.alone].sort(), names.toSorted());
  for (const group of plan.groups) assert.ok(group.length > 1 && group.length <= settings.files);
  for (const file of plan.groups.flat()) assert.equal(file in plan.isolated, false, file);
  // A file that asks for a process of its own has one, and a file listed by name says in its own text why.
  const asks = /^\/\/ @test-process own: \S/m;
  const text = (name) => fs.readFileSync(path.join(cwd, name), 'utf8');
  const asking = names.filter((name) => asks.test(text(name)));
  assert.ok(asking.includes('test/clr-sweep-start-reads.test.mjs'));
  for (const file of asking) assert.ok(plan.alone.includes(file) && file in plan.isolated, file);
  for (const listed of Object.keys(settings.isolated).filter((pattern) => !/[*?[{]/.test(pattern)))
    assert.match(text(listed), asks, `${listed} is listed and does not ask for its process`);
  assert.equal(
    testPlan(names, { cwd, settings: { ...settings, isolated: {} } }).isolated['test/clr-sweep-start-reads.test.mjs'],
    'asks for a process of its own: once a process knows its own start time it never reads it again',
  );
  // The replay runners and the files of the compiled plug-in fixture, whose helper reads the script of its process.
  for (const file of names.filter((name) => /\/parity-replay[^/]*\.test\.mjs$/.test(name)))
    assert.ok(plan.alone.includes(file), file);
  const compiled = names.filter((name) =>
    /from '\.\/fixtures\/clr-sdk\.mjs'/.test(fs.readFileSync(path.join(cwd, name), 'utf8')),
  );
  assert.ok(compiled.length > 0);
  for (const file of compiled) assert.ok(plan.alone.includes(file) && file in plan.isolated, file);
  // The files that watch which modules an import loads, through the helper that registers the module hooks: behind a
  // file that loaded a module, the import loads it no more.
  const watching = names.filter((name) =>
    /from '\.\/module-loading\.mjs'/.test(fs.readFileSync(path.join(cwd, name), 'utf8')),
  );
  assert.ok(watching.length > 0);
  for (const file of watching) assert.ok(plan.alone.includes(file) && file in plan.isolated, file);
});
