// @test-kind contract: Paqvilo's own simulator administration, CLI, configuration and runtime behaviour
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MIRAGE_CORE_COMMANDS,
  MIRAGE_DATA_USAGE,
  MIRAGE_TOOLS,
  mirageToolHelp,
  mirageToolUsage,
} from '../tool-registry.mjs';
import { assertReportOutput } from '../lib/report-output.mjs';
import { runMirageCommand } from '../cli-command.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { operationBudget } from '../../test/helpers/operation-budget.mjs';
import { hostedCli } from '../../test/helpers/cli-host.mjs';

// hang guard only: a blocked synchronous child cannot be ended by the test runner
const CLI_HANG_GUARD_MS = 170_000;
const root = fileURLToPath(new URL('../../', import.meta.url));
const ownProcess = (program, ...args) =>
  spawnSync(process.execPath, [path.join(root, program), ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: CLI_HANG_GUARD_MS,
  });
// A tool started as `node mirage/<tool>.mjs` is read here by its exit status and what it prints: it runs in the CLI host
// of this file (test/helpers/cli-host.mjs), which test/cli-host.test.mjs holds to a process of its own. The launcher's
// own help stays a process (ownProcess).
const run = (program, ...args) => hostedCli(args, { entry: path.join(root, program), cwd: root });
// Every child has its own hang guard. An asynchronous test that runs several of them declares their finite budget: on a
// loaded slow host each is slow but none hung, and the lane's 180 s hang guard would otherwise fail the test at its
// next await. A synchronous test cannot be interrupted, so it needs none.
const commandBatch = (commands) => ({ timeout: operationBudget(commands, CLI_HANG_GUARD_MS) });
const fixture = path.join(root, 'mirage/test/fixtures/wet-boew-bilingual');
// The Mirage command's entry function with its output captured, shaped like the spawnSync result the assertions read.
const runMirage = async (...args) => {
  const captured = { stdout: '', stderr: '' };
  const stream = (name) => ({
    write: (chunk) => {
      captured[name] += String(chunk);
      return true;
    },
  });
  const status = await runMirageCommand(args, { stdout: stream('stdout'), stderr: stream('stderr'), cwd: root });
  return { status, stdout: captured.stdout, stderr: captured.stderr };
};

// @test-kind tooling: a command name must not be both a core command and a public tool with two different usages
test('core command names and public tool names are disjoint and mirage help prints each usage once', async () => {
  const tools = Object.keys(MIRAGE_TOOLS);
  assert.deepEqual(
    MIRAGE_CORE_COMMANDS.filter((name) => tools.includes(name)),
    [],
  );
  const help = ownProcess('bin/paqvilo.mjs', 'mirage', '--help');
  assert.equal(help.status, 0, help.stderr);
  const usages = [...help.stdout.matchAll(/^Usage: paqvilo mirage (\S+)/gm)].map((match) => match[1]);
  assert.deepEqual(
    usages.filter((name, index) => usages.indexOf(name) !== index),
    [],
  );
});

test('core commands reject extra positionals and retain preflight invocation exit code', async () => {
  for (const [command, code] of [
    ['inspect', 1],
    ['preflight', 2],
  ]) {
    const result = await runMirage(command, 'unexpected', '--source', fixture, '--json');
    assert.equal(result.status, code, result.stderr);
    assert.match(JSON.parse(result.stdout).error.message, /Unexpected positional argument: unexpected/);
    assert.equal(result.stderr, '');
  }
  const help = await runMirage('-h');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Commands:/);
});

test('Solution order is validated even when inspection or standalone preflight skips root resolution', async () => {
  for (const [command, ...args] of [
    ['inspect', '--source', fixture],
    ['inspect', '--runtime', 'dataverse-api', '--solution-root', fixture],
    ['preflight', '--runtime', 'dataverse-api', '--solution-root', fixture],
  ]) {
    const result = await runMirage(command, ...args, '--solution-order', 'bogus', '--json');
    assert.equal(result.status, command === 'preflight' ? 2 : 1, command);
    assert.equal(result.stderr, '');
    assert.equal(JSON.parse(result.stdout).error.message, '--solution-order must be derived or explicit');
  }
});

test('render and matrix limits reject invalid values before running', async () => {
  for (const value of ['nope', '0', '1.5', '1e3', '9007199254740992']) {
    for (const tool of ['render-sweep', 'portal-matrix']) {
      const result = await run(`mirage/${tool}.mjs`, '--limit', value);
      assert.equal(result.status, 2, `${tool}: ${result.stderr}`);
      assert.match(result.stderr, /--limit must be a positive integer/);
      assert.equal(result.stdout, '');
    }
  }
});

test('manual tool parsers reject missing option values and invalid timeouts', commandBatch(7), async () => {
  const query = await run('mirage/query-inventory.mjs', '--portal', '--json');
  assert.equal(query.status, 1);
  assert.match(JSON.parse(query.stdout).error.message, /--portal/);
  const missing = await run('mirage/liquid-conformance.mjs', '--suite', '--json');
  assert.equal(missing.status, 2);
  assert.match(JSON.parse(missing.stdout).error.message, /--suite/);
  for (const value of ['nope', '0', '-1', '2147483648']) {
    const result = await run('mirage/liquid-conformance.mjs', '--suite', 'unused', `--timeout=${value}`);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--timeout must be an integer/);
  }
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-тест-'));
  try {
    const suite = path.join(dir, 'suite.json');
    await fs.writeFile(suite, JSON.stringify({ tests: [] }));
    const result = await run('mirage/liquid-conformance.mjs', '--suite', suite, '--json', '--timeout', '100');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    const report = JSON.parse(result.stdout);
    assert.equal(report.counts.total, 0);
    assert.deepEqual(report.differences, []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('baseline suite rejects extra actions before reading or writing files', async () => {
  const result = await run(
    'mirage/baseline-suite.mjs',
    'capture',
    'unexpected',
    '--matrix',
    'absent',
    '--out',
    'absent',
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage:/);
});

test('parity-suite rejects invalid delays before reading a plan or connecting', async () => {
  for (const value of ['nope', '-1', '1.5', '2147483648']) {
    const result = await run('mirage/parity-suite.mjs', `--delay-ms=${value}`);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /--delay-ms must be an integer/);
  }
});

test('verify-storage rejects unexpected arguments before starting the large check', async () => {
  for (const args of [['--bogus'], ['unexpected']]) {
    const result = await run('mirage/verify-storage.mjs', ...args);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /--bogus|unexpected/);
    assert.equal(result.stdout, '');
  }
});

test('every public Mirage tool rejects unknown flags with an error and empty stdout', async () => {
  for (const name of Object.keys(MIRAGE_TOOLS)) {
    const result = await run(`mirage/${name}.mjs`, '--bogus');
    assert.ok(result.status > 0, `${name}: ${result.stderr}`);
    assert.match(result.stderr, /--bogus/, name);
    assert.equal(result.stdout, '', name);
  }
});

test('core commands reject options belonging to another command with JSON errors when requested', async () => {
  for (const [command, flag] of [
    ['inspect', '--rows=2'],
    ['preflight', '--port=42'],
    ['serve', '--scenario=file'],
    ['data', '--no-watch'],
  ]) {
    const result = await runMirage(command, flag, '--json');
    assert.equal(result.status, command === 'preflight' ? 2 : 1);
    assert.match(JSON.parse(result.stdout).error.message, /not supported/);
    assert.equal(result.stderr, '');
  }
  const result = await runMirage('preflight', '--unknown', '--json');
  assert.equal(result.status, 2);
  assert.match(JSON.parse(result.stdout).error.message, /--unknown/);
  assert.equal(result.stderr, '');
});

test('JSON-capable tools return one structured error for invalid flags', async () => {
  for (const name of [
    'bootstrap-report',
    'render-sweep',
    'liquid-inventory',
    'webapi-inventory',
    'portal-matrix',
    'liquid-conformance',
    'query-inventory',
    'capture-shell',
    'verify-storage',
    'trace',
  ]) {
    const result = await run(`mirage/${name}.mjs`, '--bogus', '--json');
    assert.ok(result.status > 0, name);
    assert.match(JSON.parse(result.stdout).error.message, /--bogus/, name);
    assert.equal(result.stderr, '', name);
  }
});

test('unknown core command does not become successful help', async () => {
  const result = await runMirage('inspekt', '--help');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown command: inspekt/);
  assert.equal(result.stdout, '');
});

test('JSON and preflight detection respect option values and the terminator', async () => {
  const positional = await runMirage('inspect', '--', '--json');
  assert.equal(positional.status, 1);
  assert.equal(positional.stdout, '');
  assert.match(positional.stderr, /Unexpected positional/);
  const value = await runMirage('render', '--path', 'preflight', '--bogus');
  assert.equal(value.status, 1);
  const tool = await run('mirage/query-inventory.mjs', '--', '--json');
  assert.equal(tool.status, 1);
  assert.equal(tool.stdout, '');
});

test('JSON tools report missing inputs without reading a configured site', commandBatch(9), async () => {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-cli-empty-'));
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PAQVILO_')));
    for (const name of [
      'bootstrap-report',
      'render-sweep',
      'liquid-inventory',
      'webapi-inventory',
      'portal-matrix',
      'liquid-conformance',
      'query-inventory',
      'capture-shell',
      'trace',
    ]) {
      const result = spawnSync(process.execPath, [path.join(root, `mirage/${name}.mjs`), '--json'], {
        cwd: dir,
        env,
        encoding: 'utf8',
        timeout: CLI_HANG_GUARD_MS,
        windowsHide: true,
      });
      assert.ok(result.status > 0, `${name}: ${result.stderr}`);
      assert.equal(JSON.parse(result.stdout).ok, false, name);
      assert.equal(result.stderr, '', name);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('core rejects explicitly empty option values before source resolution', async () => {
  for (const option of ['--source=', '--project=', '--site=', '--port=']) {
    const result = await runMirage('inspect', option, '--json');
    assert.equal(result.status, 1);
    assert.match(JSON.parse(result.stdout).error.message, /requires a nonempty value|not supported/);
    assert.equal(result.stderr, '');
  }
});

test('missing selectors write usage to stderr while help succeeds on stdout', async () => {
  for (const name of ['render-sweep', 'liquid-inventory', 'portal-matrix']) {
    const missing = await run(`mirage/${name}.mjs`);
    assert.equal(missing.status, 2, name);
    assert.match(missing.stderr, /Usage:/, name);
    assert.equal(missing.stdout, '', name);
    const help = await run(`mirage/${name}.mjs`, '--help');
    assert.equal(help.status, 0, name);
    assert.match(help.stdout, /Usage:/, name);
    assert.equal(help.stderr, '', name);
  }
});

test('explicit source selectors and data flags are validated before source reads', async () => {
  for (const args of [
    ['inspect', '--source', fixture, '--portal', 'missing'],
    ['inspect', '--project', 'missing-project', '--source', fixture],
    ['data', 'scaffold', '--pack', 'ignored'],
    ['data', 'scaffold', 'unexpected'],
  ]) {
    const result = await runMirage(...args, '--json');
    assert.equal(result.status, 1, args.join(' '));
    const message = JSON.parse(result.stdout).error.message;
    assert.match(
      message,
      /--portal selects|either --project or --source|supported only by data generate|data takes one action: generate or scaffold/,
    );
    assert.doesNotMatch(message, /ENOENT|portal extract/);
    assert.equal(result.stderr, '');
  }
});

test('public tool option tables reject empty string values', async () => {
  for (const [name, option] of [
    ['portal-matrix', '--only='],
    ['liquid-inventory', '--out='],
    ['webapi-inventory', '--portal='],
    ['render-sweep', '--path='],
  ]) {
    const result = await run(`mirage/${name}.mjs`, option, '--json');
    assert.ok(result.status > 0, name);
    assert.match(JSON.parse(result.stdout).error.message, /requires a nonempty value/, name);
    assert.equal(result.stderr, '', name);
  }
});

test('data counts fail before resolving a missing catalogue', async () => {
  for (const args of [
    ['scaffold', '--rows', 'invalid'],
    ['generate', '--materialize-persona-memberships', '--count', 'items=invalid'],
    ['generate', '--materialize-persona-memberships', '--count', 'items=1', '--count', 'items=2'],
  ]) {
    const result = await runMirage('data', ...args, '--config', 'missing-catalogue.yml', '--json');
    assert.equal(result.status, 1);
    assert.match(JSON.parse(result.stdout).error.message, /--rows|--count/);
    assert.equal(result.stderr, '');
  }
});

// @test-kind contract+security: conformance output cannot replace its inputs through direct or hard-linked paths
test(
  'conformance output cannot replace suite or rules through direct or hard-linked paths',
  commandBatch(3),
  async () => {
    const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-conformance-'));
    try {
      const suite = path.join(dir, 'suite.json'),
        rules = path.join(dir, 'rules.json'),
        alias = path.join(dir, 'alias.json');
      const suiteData = JSON.stringify({ tests: [] }),
        rulesData = JSON.stringify({ rules: [] });
      await fs.writeFile(suite, suiteData);
      await fs.writeFile(rules, rulesData);
      await fs.link(suite, alias);
      for (const out of [suite, rules, alias]) {
        const result = await run(
          'mirage/liquid-conformance.mjs',
          '--suite',
          suite,
          '--rules',
          rules,
          '--out',
          out,
          '--json',
        );
        assert.equal(result.status, 2);
        assert.match(JSON.parse(result.stdout).error.message, /--out must not refer to the suite or rules/);
        assert.equal(await fs.readFile(suite, 'utf8'), suiteData);
        assert.equal(await fs.readFile(rules, 'utf8'), rulesData);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  'bootstrap and Liquid report outputs preserve portal sources and catalogue aliases',
  commandBatch(10),
  async () => {
    const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-report-boundary-'));
    try {
      const source = path.join(dir, 'portal');
      await fs.cp(fixture, source, { recursive: true });
      const sourceFile = path.join(source, 'website.yml');
      const sourceBytes = await fs.readFile(sourceFile);
      const sourceLink = path.join(dir, 'source-link.yml');
      await fs.link(sourceFile, sourceLink);
      const config = path.join(dir, 'catalogue.yml');
      await fs.writeFile(
        config,
        JSON.stringify({
          sourceRoot: dir,
          defaultSite: 'sample',
          sites: { sample: { source: 'portal', environments: { dev: 'https://invented.example.invalid' } } },
        }),
      );
      const configBytes = await fs.readFile(config);
      const configLink = path.join(dir, 'config-link.yml');
      await fs.link(config, configLink);
      for (const [tool, selector, outputFlag] of [
        ['bootstrap-report', ['--config', config, '--site', 'sample'], '--output'],
        ['liquid-inventory', ['--config', config, '--site', 'sample'], '--out'],
      ]) {
        for (const output of [sourceFile, sourceLink, config, configLink]) {
          const result = await run(`mirage/${tool}.mjs`, ...selector, outputFlag, output, '--json');
          assert.ok(result.status > 0, `${tool}: ${output}`);
          assert.match(JSON.parse(result.stdout).error.message, /Report output must/);
          assert.equal(result.stderr, '');
          assert.deepEqual(await fs.readFile(sourceFile), sourceBytes);
          assert.deepEqual(await fs.readFile(config), configBytes);
        }
        const output = path.join(dir, `${tool}.json`);
        const good = await run(`mirage/${tool}.mjs`, ...selector, outputFlag, output, '--json');
        assert.equal(good.status, 0, good.stderr || good.stdout);
        assert.equal(good.stderr, '');
        const report = JSON.parse(good.stdout);
        if (tool === 'bootstrap-report') {
          assert.equal(report.inputs.format, 'standard');
          assert.ok(report.summary.pages > 0);
        }
        const written = await fs.readFile(output, 'utf8');
        assert.deepEqual(JSON.parse(written), report);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  },
);

// @test-kind contract+security: render never overwrites portal sources or linked workspace state
test('render refuses to overwrite a portal source or linked workspace state before startup', async () => {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-render-boundary-'));
  try {
    const source = path.join(dir, 'portal');
    await fs.cp(fixture, source, { recursive: true });
    const sourceFile = path.join(source, 'website.yml');
    const original = await fs.readFile(sourceFile);
    const linked = path.join(dir, 'linked.yml');
    await fs.link(sourceFile, linked);
    const state = path.join(dir, 'state.json');
    await fs.writeFile(state, '{"invented":true}');
    const stateLink = path.join(dir, 'state-link.json');
    await fs.link(state, stateLink);
    for (const output of [sourceFile, linked, stateLink]) {
      const result = await runMirage('render', '--source', source, '--state', state, '--output', output);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Report output must/);
      assert.doesNotMatch(result.stderr, /runtime-startup/);
      assert.deepEqual(await fs.readFile(sourceFile), original);
      assert.equal(await fs.readFile(state, 'utf8'), '{"invented":true}');
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('missing optional source roots do not prevent external report output', async () => {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-missing-root-'));
  try {
    const missing = path.join(dir, 'missing-solution');
    await assert.doesNotReject(assertReportOutput(path.join(dir, 'report.json'), { sourceRoots: [missing] }));
    await assert.rejects(
      assertReportOutput(path.join(missing, 'report.json'), { sourceRoots: [missing] }),
      /outside portal and solution sources/,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// @test-kind contract+security: report output never writes through a dangling symbolic link
test('report output rejects dangling symbolic links instead of writing through them', async () => {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-dangling-output-'));
  try {
    const source = path.join(dir, 'portal');
    await fs.cp(fixture, source, { recursive: true });
    const link = path.join(dir, 'report-link');
    const target = path.join(source, process.platform === 'win32' ? 'new-dir' : 'new-report.json');
    const output = process.platform === 'win32' ? path.join(link, 'report.json') : link;
    await fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'file');
    const result = await run('mirage/liquid-inventory.mjs', '--portal', source, '--out', output, '--json');
    assert.notEqual(result.status, 0);
    assert.match(JSON.parse(result.stdout).error.message, /dangling symbolic link/);
    await assert.rejects(fs.stat(target), { code: 'ENOENT' });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// Each start below holds every required option of its usage line; a test removes or corrupts one at a time.
const requiredStarts = [
  ['mirage/acceptance.mjs', { local: 'http://127.0.0.1:9', plan: 'absent-plan.json' }],
  [
    'mirage/reference-parity.mjs',
    {
      local: 'http://127.0.0.1:9',
      origin: 'https://live.invalid',
      cdp: 'http://127.0.0.1:9222',
      plan: 'absent-plan.json',
      output: 'absent-output',
    },
  ],
  [
    'mirage/enrich-reference.mjs',
    {
      state: 'absent-state.json',
      origin: 'https://live.invalid',
      cdp: 'http://127.0.0.1:9222',
      plan: 'absent-plan.json',
    },
  ],
];
const flagsOf = (values) => Object.entries(values).flatMap(([key, value]) => [`--${key}`, value]);

test('file-reading tools name a missing required option or a malformed URL before reading any input', async () => {
  for (const [program, values] of requiredStarts) {
    for (const option of Object.keys(values)) {
      const missing = Object.fromEntries(Object.entries(values).filter(([key]) => key !== option));
      const result = await run(program, ...flagsOf(missing));
      assert.equal(result.status, 1, program);
      assert.match(result.stderr, new RegExp(`--${option} is required`), program);
      assert.equal(result.stdout, '', program);
    }
    for (const option of Object.keys(values).filter((key) => ['local', 'origin', 'cdp'].includes(key))) {
      const result = await run(program, ...flagsOf({ ...values, [option]: 'not a url' }));
      assert.equal(result.status, 1, program);
      assert.match(result.stderr, new RegExp(`--${option} must be a valid URL`), program);
    }
  }
});

test('baseline suite names a missing side and prints the registry usage before reading the matrix', async () => {
  const result = await run(
    'mirage/baseline-suite.mjs',
    'capture',
    '--matrix',
    'absent-matrix.json',
    '--out',
    'absent-out',
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--side must be live or mirage/);
  assert.match(result.stderr, /Usage: paqvilo mirage baseline-suite capture\|compare/);
  assert.doesNotMatch(result.stderr, /ENOENT/);
});

// @test-kind tooling: render-sweep applies the report output confinement before any sweep or write
test('render-sweep refuses an output folder inside the swept portal before writing anything', async () => {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-sweep-output-'));
  try {
    const source = path.join(dir, 'portal');
    await fs.cp(fixture, source, { recursive: true });
    const out = path.join(source, 'report');
    const result = await run('mirage/render-sweep.mjs', '--source', source, '--out', out);
    assert.equal(result.status, 2, result.stderr || result.stdout);
    assert.match(result.stderr, /outside portal and solution sources/);
    await assert.rejects(fs.stat(out), { code: 'ENOENT' });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// A directory link needs no symbolic-link privilege on Windows (a junction), so the link runs on every host.
const DIRECTORY_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

async function assertSweepRefusesSourceLink(name) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-sweep-link-'));
  try {
    const source = path.join(dir, 'portal');
    await fs.cp(fixture, source, { recursive: true });
    const sourceFile = path.join(source, 'linked-source.txt');
    await fs.writeFile(sourceFile, 'source bytes\n');
    const linkedFolder = path.join(source, 'linked-dir');
    await fs.mkdir(linkedFolder);
    const out = path.join(dir, 'report');
    await fs.mkdir(out);
    await fs.symlink(linkedFolder, path.join(out, name), DIRECTORY_LINK_TYPE);
    const result = await run('mirage/render-sweep.mjs', '--source', source, '--out', out);
    assert.equal(result.status, 2, result.stderr || result.stdout);
    assert.match(result.stderr, /outside portal and solution sources/);
    assert.equal(await fs.readFile(sourceFile, 'utf8'), 'source bytes\n');
    assert.deepEqual(await fs.readdir(linkedFolder), []);
    assert.deepEqual(await fs.readdir(out), [name]);
    return result;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// @test-kind security: a symbolic link at summary.json into the sources is refused before any sweep report is written
test('render-sweep refuses a symbolic link at summary.json into the sources before writing any report', async () => {
  const result = await assertSweepRefusesSourceLink('summary.json');
  assert.equal(result.status, 2);
});

// @test-kind security: a symbolic link at render-sweep.txt into the sources is refused before any sweep report is written
test('render-sweep refuses a symbolic link at render-sweep.txt into the sources before writing any report', async () => {
  const result = await assertSweepRefusesSourceLink('render-sweep.txt');
  assert.equal(result.status, 2);
});

test(
  'tool usage errors show the paqvilo mirage form that mirage --help prints, never a node mirage/ path',
  commandBatch(3),
  async () => {
    for (const name of ['query-inventory', 'liquid-conformance']) {
      const result = await run(`mirage/${name}.mjs`);
      assert.ok(result.status > 0, name);
      assert.ok(result.stderr.includes(mirageToolUsage(name)), `${name}: ${result.stderr}`);
      assert.doesNotMatch(result.stderr, /node mirage\//);
    }
    const help = await run('mirage/bootstrap-report.mjs', '--help');
    assert.equal(help.stdout, mirageToolHelp('bootstrap-report'));
    const data = await runMirage('data', 'bogus');
    assert.equal(data.status, 1);
    // An unknown data action is one line naming it and the valid ones; the usage is for --help.
    assert.equal(
      data.stderr.trim(),
      'Unknown data action "bogus"; use generate or scaffold. Run paqvilo mirage data --help for options.',
    );
    // No action is named as missing, in the same form; a positional was not given.
    const bare = await runMirage('data');
    assert.equal(bare.status, 1);
    assert.equal(
      bare.stderr.trim(),
      'Missing data action; use generate or scaffold. Run paqvilo mirage data --help for options.',
    );
    assert.ok((await runMirage('--help')).stdout.includes(`  ${MIRAGE_DATA_USAGE}\n`));
  },
);
