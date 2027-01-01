// @test-kind contract: CLI validation errors report observed status, diagnostics and filesystem effects
import { makeTemporaryDirectorySync } from '../mirage/testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess, { execFile } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { FILES } from './fixture.mjs';
import { withProcessSlot } from '../mirage/test/process-slots.mjs';
import { cliArgs } from '../lense/commands/mirage.mjs';
import { discoverExtracts } from '../lense/commands/list.mjs';
import { hostedCli } from './helpers/cli-host.mjs';

const cli = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PAQVILO_')));
const runWithEnv = (cwd, overrides, ...args) =>
  withProcessSlot(
    () =>
      new Promise((resolve) => {
        execFile(
          process.execPath,
          [cli, 'lense', ...args],
          { cwd, env: { ...env, ...overrides }, encoding: 'utf8', windowsHide: true },
          (error, stdout, stderr) => resolve({ status: error?.code ?? 0, stdout, stderr }),
        );
      }),
  );
// A command read by its exit status and what it prints runs in the CLI host of this file (helpers/cli-host.mjs), which
// test/cli-host.test.mjs holds to a process of its own. A command with variables of its own (runWithEnv) is a process.
const runBin = (cwd, ...args) => hostedCli(args, { cwd, env });
const run = (cwd, ...args) => runBin(cwd, 'lense', ...args);

test('invalid action arguments return structured errors without reported writes', async (t) => {
  const cwd = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo cli \u00fc '));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const missing = path.join(cwd, 'missing \u00fc.json');
  const cases = [
    ['resources', '--config', missing, '--limit', '0', '--json'],
    ['resources', '--config', missing, '--page', '//elsewhere', '--json'],
    ['agent', 'events', '--session', missing, '--limit', '0'],
    ['agent', 'viewport', '--session', missing, '--page-id', '1', '--width', '0'],
    ['model-driven', 'dev', '--project', missing, '--timeout', 'invalid', '--json'],
    ['mirage', 'start', '--project', missing, '--out', 'invalid.yml', '--json'],
    ['mirage', 'start', '--project', missing, '--port', '65536', '--json'],
    ['mirage', 'start', '--project', missing, '--startup-timeout', '0', '--json'],
  ];
  const messages = [/--limit/, /--page/, /--limit/, /--width/, /--timeout/, /--out/, /--port/, /--startup-timeout/];
  for (const [index, args] of cases.entries()) {
    const result = await run(cwd, ...args);
    assert.equal(result.status, 1, args.join(' '));
    const report = JSON.parse(result.stdout);
    assert.equal(report.error.code, 'invalid_argument', args.join(' '));
    assert.match(report.error.message, messages[index]);
    assert.equal(result.stderr, '');
    assert.deepEqual(report.writesFiles, []);
  }
});

test('action-specific options cannot be silently ignored', async (t) => {
  const cwd = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo cli \u00fc '));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const args of [
    ['mirage', 'status', '--port', '123', '--json'],
    ['mirage', 'inspect', '--port', '0', '--json'],
    ['model-driven', 'inspect', '--project', 'missing.json', '--headless', '--json'],
  ]) {
    const result = await run(cwd, ...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(JSON.parse(result.stdout).error.code, 'unsupported_option');
    assert.equal(result.stderr, '');
  }
});

test('empty options, conflicting use selectors and non-decimal deadlines fail before loading configuration', async (t) => {
  const cwd = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo cli \u00fc '));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const cases = [
    ['list', '--config=', '--json'],
    ['resources', '--source=', '--json'],
    ['resources', '--kind=', '--json'],
    ['use', 'one', 'dev', '--site', 'two'],
    ['use', 'one', 'dev', '--env', 'prod'],
    ['list', '--portals', 'invalid', '--json'],
    ['verify', '--sign-in-timeout', '1e3', '--json'],
    ['mirage', 'start', '--startup-timeout', '1e3', '--json'],
  ];
  for (const args of cases) {
    const result = await run(cwd, ...args);
    assert.equal(result.status, 1, args.join(' '));
    const output = args.includes('--json') ? JSON.parse(result.stdout).error.message : result.stderr;
    assert.match(output, /empty|not both|must be/, args.join(' '));
    assert.equal(fs.existsSync(path.join(cwd, '.env')), false);
  }
});

test('use selections and source paths with Unicode and special characters round-trip', async (t) => {
  const cwd = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo cli \u00fc '));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const repo = path.join(cwd, 'r\u00e9po & space');
  const source = path.join(repo, 'export #1');
  for (const [name, content] of Object.entries(FILES)) {
    const file = path.join(source, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  const config = path.join(cwd, 'catalogue \u00fc.json');
  const site = 'sample';
  const environment = 'stage';
  fs.writeFileSync(
    config,
    JSON.stringify({
      sites: { [site]: { source: 'export #1', environments: { [environment]: 'http://127.0.0.1:8787' } } },
    }),
  );
  const selected = await run(cwd, 'use', site, environment, '--config', config, '--repo', repo);
  assert.equal(selected.status, 0, selected.stderr);
  const settings = parseEnv(fs.readFileSync(path.join(cwd, '.env'), 'utf8'));
  assert.equal(settings.PAQVILO_SITE, site);
  assert.equal(settings.PAQVILO_ENV, environment);
  const result = await run(cwd, 'resources', '--config', config, '--repo', repo, '--source', source, '--json');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.site, site);
  assert.equal(report.environment, environment);
  assert.equal(path.resolve(report.sourceDir), source);
});

test('parse errors respect the option terminator when choosing output format', async (t) => {
  const cwd = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo cli '));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const text = await run(cwd, 'list', '--bogus', '--', '--json');
  assert.equal(text.status, 1);
  assert.equal(text.stdout, '');
  assert.match(text.stderr, /Unknown option/);
  const json = await run(cwd, 'list', '--json', '--bogus', '--', 'anything');
  assert.equal(json.status, 1);
  assert.equal(json.stderr, '');
  assert.equal(JSON.parse(json.stdout).error.code, 'unsupported_option');
});

test('extract discovery searches from the repository root Git reports and fails when Git gives no answer', (t) => {
  const start = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-discover-'));
  t.after(() => fs.rmSync(start, { recursive: true, force: true }));
  const root = path.join(start, 'checkout');
  for (const [name, content] of Object.entries(FILES)) {
    const file = path.join(root, 'portal', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  const below = path.join(start, 'below');
  fs.mkdirSync(below);
  let answer;
  // The product imports execFileSync by name; syncBuiltinESMExports carries the replacement to that binding.
  const replaced = t.mock.method(childProcess, 'execFileSync', (command, args) => {
    assert.deepEqual([command, ...args], ['git', 'rev-parse', '--show-toplevel']);
    if (answer instanceof Error) throw answer;
    return `${answer}\n`;
  });
  syncBuiltinESMExports();
  t.after(() => {
    replaced.mock.restore();
    syncBuiltinESMExports();
  });
  answer = root;
  assert.deepEqual(discoverExtracts(below), [path.join(root, 'portal')]);
  // Exit 128: not a repository, so only the start folder is searched.
  answer = Object.assign(new Error('git exited 128'), { status: 128, signal: null });
  assert.deepEqual(discoverExtracts(below), []);
  // Killed at its hang guard: the root is unknown and nothing is guessed.
  answer = Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT', status: null, signal: 'SIGTERM' });
  assert.throws(() => discoverExtracts(below), /Git did not answer where the repository/);
  // Not started because no git program was found: the message says so, as asking again cannot help.
  answer = Object.assign(new Error('spawnSync git ENOENT'), { code: 'ENOENT', status: null, signal: null });
  assert.throws(() => discoverExtracts(below), /^Error: Git was not found\. Install Git or add it to PATH/);
});

test('extract discovery finds nothing in a checkout folder that does not exist', (t) => {
  const start = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-discover-'));
  t.after(() => fs.rmSync(start, { recursive: true, force: true }));
  assert.deepEqual(discoverExtracts(path.join(start, 'not cloned yet')), []);
});

test('list knows the configured portal of a project opened through a link and names another one below that link', async (t) => {
  const parent = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo cli link '));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const project = path.join(parent, 'project');
  const link = path.join(parent, 'link');
  for (const folder of ['portal', 'spare'])
    for (const [name, content] of Object.entries(FILES)) {
      const file = path.join(project, folder, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
  fs.writeFileSync(
    path.join(project, 'catalogue.json'),
    JSON.stringify({ sites: { sample: { source: 'portal', environments: { dev: 'http://127.0.0.1:8787' } } } }),
  );
  // Git answers with the real path of the repository, not with the link.
  childProcess.execFileSync('git', ['init', '-q'], { cwd: project, windowsHide: true });
  fs.symlinkSync(project, link, 'junction');
  for (const directory of [project, link]) {
    const result = await run(parent, 'list', '--config', path.join(directory, 'catalogue.json'), '--json');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).unconfigured, [path.join(directory, 'spare')]);
  }
});

test('list reports a successfully written optional Solution cache', async (t) => {
  const cwd = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo cli cache '));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(FILES)) {
    const file = path.join(cwd, 'portal', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  const solution = path.join(cwd, 'solution', 'Other');
  fs.mkdirSync(solution, { recursive: true });
  fs.writeFileSync(
    path.join(solution, 'Solution.xml'),
    '<ImportExportXml><SolutionManifest><UniqueName>Sample</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  );
  fs.writeFileSync(path.join(solution, 'Customizations.xml'), '<ImportExportXml><Entities/></ImportExportXml>');
  const config = path.join(cwd, 'catalogue.json');
  fs.writeFileSync(
    config,
    JSON.stringify({
      sourceRoot: cwd,
      sites: {
        sample: {
          source: 'portal',
          environments: { dev: 'http://127.0.0.1:8787' },
          mirage: { solutionRoots: ['solution'] },
        },
      },
    }),
  );
  const result = await run(cwd, 'list', '--config', config, '--json');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  const cache = path.join(cwd, '.paqvilo', 'simulator', 'cache', 'solution-discovery.json');
  assert.deepEqual(report.writesFiles, [cache]);
  assert.ok(fs.existsSync(cache));
});

test('use redacts environment URL queries and shell URL values', async (t) => {
  const cwd = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo cli url '));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const config = path.join(cwd, 'catalogue.json');
  fs.writeFileSync(
    config,
    JSON.stringify({
      sites: { sample: { source: '.', environments: { dev: 'https://example.test/?token=config-secret' } } },
    }),
  );
  const result = await runWithEnv(
    cwd,
    { PAQVILO_URL: 'https://other.test/?token=shell-secret' },
    'use',
    'sample',
    'dev',
    '--config',
    config,
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /PAQVILO_URL.*wins over/);
  assert.match(result.stdout, /\?\[redacted\]/);
  assert.doesNotMatch(result.stdout, /config-secret|shell-secret/);
});

test('offline Mirage inspect forwards source selection and omits inherited runtime-only options', () => {
  const cfg = {
    siteName: 'sample',
    envName: 'dev',
    sourceDir: 'portal',
    origin: 'https://example.test',
    configFile: 'config.json',
    mirageConfig: {},
  };
  const args = {
    port: '1234',
    state: 'state.json',
    preset: 'sample',
    'preset-mode': 'always',
    'apply-configuration': true,
    'allow-live-writes': true,
    runtime: 'power-pages',
    simulation: 'simulation',
  };
  for (const [config, project] of [
    [cfg, null],
    [cfg, { configFile: 'project.json', runtime: { kind: 'power-pages' } }],
    [{ ...cfg, runtime: { kind: 'model-driven' } }, null],
  ]) {
    const values = cliArgs(config, 'inspect', args, project).values;
    for (const option of [
      '--state-dir',
      '--port',
      '--state',
      '--preset',
      '--preset-mode',
      '--apply-configuration',
      '--allow-live-writes',
      '--origin',
    ])
      assert.ok(!values.includes(option), `${option} must not reach inspect`);
    assert.ok(values.includes('--runtime'));
    assert.ok(values.includes('--simulation'));
  }
});

test('Mirage status finds its ownership directory without requiring the project or catalogue to remain present', async (t) => {
  const cwd = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo cli status '));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const option of ['--project', '--config']) {
    const missing = path.join(cwd, 'removed.json');
    const result = await run(cwd, 'mirage', 'status', option, missing, '--json');
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, true);
    assert.deepEqual(report.sessions, []);
  }
});

test('list redacts query and fragment values in configured and selected locations', async (t) => {
  const cwd = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo cli list '));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(FILES)) {
    const file = path.join(cwd, 'portal', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  const config = path.join(cwd, 'catalogue.json');
  fs.writeFileSync(
    config,
    JSON.stringify({
      sourceRoot: cwd,
      sites: {
        sample: {
          source: 'portal',
          environments: {
            dev: {
              url: 'https://example.test/?token=config-secret#fragment-secret',
              startPath: '/page?key=path-secret',
            },
          },
        },
      },
    }),
  );
  for (const extra of [[], ['--json']]) {
    const result = await runWithEnv(
      cwd,
      { PAQVILO_URL: 'https://other.test/?token=shell-secret', PAQVILO_START_PATH: '/page?key=start-secret' },
      'list',
      '--config',
      config,
      ...extra,
    );
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.doesNotMatch(result.stdout, /config-secret|fragment-secret|path-secret|shell-secret|start-secret/);
    assert.match(result.stdout, /redacted/);
    if (extra.length) {
      const report = JSON.parse(result.stdout);
      assert.equal(report.sites[0].environments[0].url, 'https://example.test/?[redacted]');
      assert.equal(report.settings.PAQVILO_URL, 'https://other.test/?[redacted]');
      assert.equal(report.coverage.targets[0].startPath, '/page?[redacted]');
    }
  }
});

test('parse failures identify interleaved commands and actions without treating option values as commands', async (t) => {
  const cwd = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo cli parse '));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const [args, expectedCommand, expectedAction] of [
    [['--json', 'list', '--unknown'], 'list', undefined],
    [['--config', 'agent', '--json', 'list', '--unknown'], 'list', undefined],
    [['--config', 'list', 'agent', 'events', '--unknown'], 'agent', 'events'],
    [['--json', 'agent', '--unknown'], 'agent', 'sessions'],
  ]) {
    const result = await run(cwd, ...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stderr, '');
    const report = JSON.parse(result.stdout);
    assert.equal(report.command, expectedCommand);
    assert.equal(report.action, expectedAction);
    assert.equal(report.error.code, 'unsupported_option');
  }
});

test('command-specific options without a command fail instead of silently printing help', async (t) => {
  const cwd = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo cli no-command '));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const text = await run(cwd, '--config', 'missing.json');
  assert.equal(text.status, 1);
  assert.equal(text.stdout, '');
  assert.match(text.stderr, /command is required.*--config/);
  const json = await run(cwd, '--site', 'sample', '--json');
  assert.equal(json.status, 1);
  assert.equal(json.stderr, '');
  const report = JSON.parse(json.stdout);
  assert.equal(report.command, null);
  assert.equal(report.error.code, 'invalid_argument');
  assert.match(report.error.message, /command is required.*--site/);
  for (const args of [[], ['--json'], ['--site', 'sample', '--help']]) {
    const help = await run(cwd, ...args);
    assert.equal(help.status, 0, args.join(' '));
    assert.match(help.stdout, /Usage:/);
  }
});

test('analyze names an unknown --env in the catalogue instead of a generic source error', async (t) => {
  const cwd = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-analyze-env-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const config = path.join(cwd, 'paqvilo.config.yml');
  fs.writeFileSync(config, 'sites:\n  example:\n    source: .\n    environments:\n      local: http://127.0.0.1:9\n');
  const result = await run(cwd, 'analyze', '--config', config, '--env', 'nope', '--json');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.errors[0].code, 'invalid_argument');
  assert.match(report.errors[0].message, /Unknown environment "nope"/);
});

test('a single-value option given twice is refused with invalid_argument in every parser', async (t) => {
  const cwd = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-repeat-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const cases = [
    [['lense', 'list', '--env', 'a', '--env', 'b', '--json'], '--env'],
    [['lense', 'list', '--env', 'a', '--env', 'b'], '--env'],
    [['mirage', 'start', '--preset', 'a', '--preset', 'b', '--json'], '--preset'],
    [['mirage', 'dev', '--port', '0', '--port', '1'], '--port'],
    [['mirage', 'serve', '--state', 'a.json', '--state=b.json', '--json'], '--state'],
    [['dataverse', 'plan', '--manifest', 'a.json', '--manifest', 'b.json'], '--manifest'],
    [['setup', '--config', 'a.yml', '--config', 'b.yml'], '--config'],
    [['doctor', '--setup', '--config', 'a.yml', '--config', 'b.yml', '--json'], '--config'],
    [['init', '--name', 'a', '--name', 'b', '--json'], '--name'],
    [['analyze', '--env', 'a', '--env', 'b', '--help', '--json'], '--env'],
  ];
  for (const [args, option] of cases) {
    const result = await runBin(cwd, ...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stdout + result.stderr, new RegExp(`${option} may be given only once`), args.join(' '));
    if (args.includes('--json')) assert.equal(JSON.parse(result.stdout).error.code, 'invalid_argument', args.join(' '));
  }
});

test('options the help marks repeatable still take every value', async () => {
  const { parseOptions } = await import('../lense/cli-options.mjs');
  const { values } = parseOptions({
    args: ['--kind', 'page', '--kind', 'form', '--env', 'a'],
    options: { kind: { type: 'string', multiple: true }, env: { type: 'string' } },
  });
  assert.deepEqual(values.kind, ['page', 'form']);
  assert.equal(values.env, 'a');
});

test('analyze reports a --source override that is not a portal extract with the configuration code', async (t) => {
  const cwd = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-analyze-source-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const config = path.join(cwd, 'paqvilo.config.yml');
  fs.writeFileSync(config, 'sites:\n  example:\n    source: .\n    environments:\n      local: http://127.0.0.1:9\n');
  const plainFolder = path.join(cwd, 'plain-folder');
  fs.mkdirSync(plainFolder);
  const result = await run(cwd, 'analyze', '--config', config, '--source', plainFolder, '--json');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.reports[0].errors[0].code, 'source_not_portal_extract');
  assert.equal(report.errors[0].code, 'source_not_portal_extract');
  assert.match(report.errors[0].message, /does not look like a portal extract/);
  assert.doesNotMatch(result.stdout, /analysis_unavailable/);
});

test('a finished command keeps a failure that its cleanup recorded', async () => {
  const { commandExitCode } = await import('../lense/cli-options.mjs');
  assert.equal(commandExitCode(0, undefined), 0);
  assert.equal(commandExitCode(0, 1), 1);
  assert.equal(commandExitCode(2, 1), 2);
  assert.equal(commandExitCode(3, undefined), 3);
  assert.equal(commandExitCode(0, 0), 0);
});

// Replaces lense/commands/list.mjs with the module at the data URL built from `source`; the CLI runs unchanged otherwise.
const listDoubleFlag = (source) => {
  const dataUrl = (text) => `data:text/javascript,${encodeURIComponent(text)}`;
  const hook =
    'export async function resolve(specifier, context, next) {' +
    ' const result = await next(specifier, context);' +
    ` return result.url.endsWith('/lense/commands/list.mjs') ? { url: ${JSON.stringify(dataUrl(source))}, shortCircuit: true } : result; }`;
  const register = `import { register } from 'node:module'; register(${JSON.stringify(dataUrl(hook))});`;
  return `--import=${dataUrl(register)}`;
};
const runListDouble = (cwd, source) =>
  withProcessSlot(
    () =>
      new Promise((resolve) => {
        execFile(
          process.execPath,
          [listDoubleFlag(source), fileURLToPath(new URL('../lense/cli.mjs', import.meta.url)), 'list'],
          { cwd, env, encoding: 'utf8', windowsHide: true },
          (error, stdout, stderr) => resolve({ status: error?.code ?? 0, stdout, stderr }),
        );
      }),
  );

test('the CLI keeps a failure recorded during a command that returns zero', async (t) => {
  const cwd = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo cli exit '));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const failing = await runListDouble(
    cwd,
    "export default async () => { console.log('double ran'); process.exitCode = 1; return 0; };",
  );
  assert.equal(failing.status, 1, failing.stdout + failing.stderr);
  assert.match(failing.stdout, /double ran/);
  assert.doesNotMatch(failing.stderr, /error/i);
  const passing = await runListDouble(cwd, "export default async () => { console.log('double ran'); return 0; };");
  assert.equal(passing.status, 0, passing.stdout + passing.stderr);
  assert.match(passing.stdout, /double ran/);
});
