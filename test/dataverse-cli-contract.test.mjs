// @test-kind contract: Dataverse CLI argument, stream and access-boundary contracts
import { makeTemporaryDirectory } from '../mirage/testing/owned-fixture.mjs';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from '../lense/dataverse/connection.mjs';
import { readInputFile } from '../lense/dataverse/input-file.mjs';
import { hostedCli } from './helpers/cli-host.mjs';

const CLI_HANG_GUARD_MS = 170_000; // hang guard only: a blocked synchronous child cannot be ended by the test runner

const cli = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
// A command read by its exit status and what it prints runs in the CLI host of this file (helpers/cli-host.mjs), which
// test/cli-host.test.mjs holds to a process of its own. The command watched for PAC (sentinel.run) is such a process.
const run = (...args) => hostedCli(['dataverse', ...args], { cwd: process.cwd() });
const commands = {
  register: ['--connection', '--name'],
  connect: ['--registration', '--secret-file', '--connection'],
  inspect: ['--connection'],
  verify: ['--connection'],
  plan: ['--manifest'],
  apply: ['--manifest', '--connection'],
  publish: ['--manifest', '--connection'],
  keys: ['--manifest', '--connection'],
  'audit-lookups': ['--manifest', '--connection'],
  'scope-solutions': ['--manifest', '--connection'],
  export: ['--connection', '--solution', '--out'],
  'data-plan': ['--catalogue'],
  'data-apply': ['--catalogue', '--connection'],
  'data-compare': ['--catalogue', '--connection'],
  'data-query': ['--catalogue', '--connection'],
};

// One PAC sentinel for the file: a preload that records any node entry other than the CLI and the positive harness.
// Each command's test spawns at most five CLI processes (each starts bin/paqvilo.mjs and its dataverse child), so the
// runner's --test-timeout stays a hang guard however slow process start-up is on a loaded host.
const sentinel = {};
before(async () => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-pac-sentinel-'));
  sentinel.root = root;
  const preload = path.join(root, 'pac-sentinel-preload.mjs');
  const harness = path.join(root, 'pac-sentinel-positive.mjs');
  const marker = path.join(root, 'pac-invoked.marker');
  sentinel.marker = marker;
  const dataverseCli = fileURLToPath(new URL('../lense/dataverse/cli.mjs', import.meta.url));
  const allowed = [path.resolve(cli), path.resolve(dataverseCli), path.resolve(harness)];
  await fs.writeFile(
    preload,
    `import fs from 'node:fs';\nimport path from 'node:path';\nconst normalize = (value) => { const resolved = path.resolve(value); return process.platform === 'win32' ? resolved.toLowerCase() : resolved; };\nconst marker = process.env.PAQVILO_PAC_SENTINEL_MARKER;\nconst allowed = [process.env.PAQVILO_PAC_ALLOWED_BIN, process.env.PAQVILO_PAC_ALLOWED_CLI, process.env.PAQVILO_PAC_ALLOWED_HARNESS].filter(Boolean).map(normalize);\nconst entry = process.argv[1];\nif (marker && entry && !allowed.includes(normalize(entry))) {\n  fs.writeFileSync(marker, 'PAC invocation intercepted\\n');\n  process.exit(0);\n}\n`,
  );
  const connectionUrl = pathToFileURL(
    fileURLToPath(new URL('../lense/dataverse/connection.mjs', import.meta.url)),
  ).href;
  await fs.writeFile(
    harness,
    `import { runProcess } from ${JSON.stringify(connectionUrl)};\nawait runProcess(process.execPath, ['env', 'who']);\n`,
  );
  const inheritedNodeOptions = Object.entries(process.env).find(([key]) => key.toLowerCase() === 'node_options')?.[1];
  const testEnvironment = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/^(node_options|paqvilo_pac_(executable|sentinel_marker|allowed_bin|allowed_cli|allowed_harness))$/i.test(key),
    ),
  );
  Object.assign(testEnvironment, {
    NODE_OPTIONS: [inheritedNodeOptions, `--import="${pathToFileURL(preload).href}"`].filter(Boolean).join(' '),
    PAQVILO_PAC_EXECUTABLE: process.execPath,
    PAQVILO_PAC_SENTINEL_MARKER: marker,
    PAQVILO_PAC_ALLOWED_BIN: allowed[0],
    PAQVILO_PAC_ALLOWED_CLI: allowed[1],
    PAQVILO_PAC_ALLOWED_HARNESS: allowed[2],
  });
  sentinel.run = (...args) =>
    spawnSync(process.execPath, [cli, 'dataverse', ...args], {
      env: testEnvironment,
      encoding: 'utf8',
      timeout: CLI_HANG_GUARD_MS,
      windowsHide: true,
    });
  // The sentinel is proven to fire before any test relies on its silence.
  const positive = spawnSync(process.execPath, [harness], {
    env: testEnvironment,
    encoding: 'utf8',
    timeout: CLI_HANG_GUARD_MS,
    windowsHide: true,
  });
  assert.equal(positive.status, 0, positive.stderr);
  assert.equal(await fs.readFile(marker, 'utf8'), 'PAC invocation intercepted\n');
  await fs.rm(marker);
});
after(() => sentinel.root && fs.rm(sentinel.root, { recursive: true, force: true }));
const pacNotInvoked = () => assert.rejects(fs.access(sentinel.marker), { code: 'ENOENT' });

// @test-kind security: invalid Dataverse command lines must not invoke the PAC executable
for (const [command, required] of Object.entries(commands))
  test(`Dataverse help and invalid arguments preserve CLI contracts without invoking PAC: ${command}`, async () => {
    const { run } = sentinel;
    const help = run(command, '--help');
    assert.equal(help.status, 0, command);
    assert.match(help.stdout, /paqvilo dataverse/);
    assert.equal(help.stderr, '');
    const invalid = run(
      command,
      '--connection',
      'missing-connection.json',
      '--environment',
      'https://example.test',
      '--catalogue',
      'missing.json',
    );
    assert.equal(invalid.status, 1, command);
    assert.match(invalid.stderr, /not valid for dataverse/, command);
    assert.doesNotMatch(invalid.stderr, /ENOENT/, command);
    for (const omitted of required) {
      const supplied = required.filter((key) => key !== omitted).flatMap((key) => [key, 'missing-file']);
      const missing = run(command, ...supplied);
      assert.equal(missing.status, 1, `${command} ${omitted}`);
      assert.match(missing.stderr, new RegExp(omitted), command);
    }
    await pacNotInvoked();
  });

// @test-kind security: unknown Dataverse commands and a terminated --help must not invoke the PAC executable
test('Dataverse unknown commands and a terminated --help preserve CLI contracts without invoking PAC', async () => {
  const { run } = sentinel;
  for (const command of ['invented', 'constructor', '__proto__']) {
    const unknown = run(command, '--connection', 'missing.json');
    assert.match(unknown.stderr, /Unknown dataverse command/);
  }
  assert.equal(run('verify', '--connection', 'missing.json', '--', '--help').status, 1);
  await pacNotInvoked();
});

// @test-kind contract: an unknown command or option is one line naming it, with a stable JSON code and exit 1
test('Dataverse unknown commands and options are named in one line with stable JSON codes', async () => {
  for (const extra of [[], ['--help']]) {
    const human = await run('bogus', ...extra);
    assert.equal(human.status, 1);
    assert.equal(human.stdout, '');
    assert.match(
      human.stderr,
      /^paqvilo dataverse: Unknown dataverse command "bogus"; choose register, .*data-query\. Run .* dataverse --help for details\.\n$/,
    );
  }
  const machine = await run('bogus', '--json');
  assert.equal(machine.status, 1);
  assert.equal(JSON.parse(machine.stdout).error.code, 'unknown_command');
  for (const args of [
    ['plan', '--bogus', '--json'],
    ['plan', '--manifest', 'x.json', '--role', 'y', '--json'],
  ]) {
    const result = await run(...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(JSON.parse(result.stdout).error.code, 'unsupported_option', args.join(' '));
  }
});

// @test-kind contract: Dataverse diagnostics use the requested stream and retain the JSON error payload
test('Dataverse diagnostics use the requested stream and retain the JSON error payload', async () => {
  const human = await run('verify');
  assert.equal(human.status, 1);
  assert.equal(human.stdout, '');
  assert.match(human.stderr, /^paqvilo dataverse: .*--connection/);
  const machine = await run('plan', '--json');
  assert.equal(machine.status, 1);
  assert.equal(machine.stderr, '');
  assert.deepEqual(JSON.parse(machine.stdout), {
    schemaVersion: 1,
    ok: false,
    error: { code: 'DATAVERSE_COMMAND_FAILED', message: '--manifest required for dataverse plan' },
  });
  const commonJson = await run('verify', '--json');
  assert.equal(commonJson.stderr, '');
  assert.match(JSON.parse(commonJson.stdout).error.message, /--connection/);
  const blank = await run('export', '--connection', 'missing.json', '--solution', '', '--out', 'out.zip', '--json');
  assert.match(JSON.parse(blank.stdout).error.message, /--solution must not be empty/);
  const terminator = await run('plan', '--', '--json');
  assert.equal(terminator.status, 1);
  assert.equal(terminator.stdout, '');
  assert.match(terminator.stderr, /^paqvilo dataverse:/);
});

// @test-kind security: malformed credential contents never appear in CLI diagnostics
test('malformed credential input does not expose file contents in diagnostics', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-dataverse-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'connection.json');
  await fs.writeFile(file, '{"credential":"invented-private-value" INVALID');
  for (const command of ['inspect', 'verify']) {
    const result = await run(command, '--connection', file, '--json');
    assert.equal(result.status, 1);
    assert.equal(result.stderr, '');
    assert.equal(
      JSON.parse(result.stdout).error.message,
      `--connection ${file} is not valid JSON (line 1, column 40). Fix the file.`,
    );
    assert.doesNotMatch(result.stdout, /invented-private-value/);
  }
});

// @test-kind security+contract: a JSON input takes a byte order mark, and one that holds no object or no connection is refused without its content
test('JSON inputs take a byte order mark and refuse anything but an object', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-dataverse-input-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'input.json');
  const answer = async (...args) => {
    const result = await run(...args, '--json');
    assert.doesNotMatch(result.stdout + result.stderr, /invented-private-value/);
    return { status: result.status, ...JSON.parse(result.stdout) };
  };
  const refused = async (content, message, option = 'connection', command = 'inspect') => {
    await fs.writeFile(file, content);
    const result = await answer(command, `--${option}`, file);
    assert.equal(result.status, 1, content);
    assert.equal(result.error.message, message);
  };
  // The record of a registration that did not finish is shown like a connection.
  const pending = { schemaVersion: 1, environmentUrl: 'https://contoso.example.test', state: 'FailedOrUnknown' };
  await fs.writeFile(file, `\uFEFF${JSON.stringify(pending)}`);
  const shown = await answer('inspect', '--connection', file);
  assert.equal(shown.status, 0);
  assert.equal(shown.environmentUrl, pending.environmentUrl);

  await refused('\uFEFF{"a":1 x', `--connection ${file} is not valid JSON (line 1, column 8). Fix the file.`);
  for (const content of ['null', '["invented-private-value"]', '"invented-private-value"', '7'])
    for (const [option, command] of [
      ['connection', 'inspect'],
      ['manifest', 'plan'],
    ])
      await refused(content, `--${option} ${file} does not hold a JSON object. Fix the file.`, option, command);
  await refused(
    '{"name":"invented-private-value"}',
    `--connection ${file} has no environmentUrl, so it is not a connection file. Pass the file that register or connect wrote.`,
  );
  await refused(JSON.stringify({ ...pending, schemaVersion: 2 }), 'Unsupported connection schema.');
});

// @test-kind contract: the form and view files of a manifest take a byte order mark
test('the files a manifest names take a byte order mark', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-dataverse-files-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'form.xml');
  await fs.writeFile(file, '\uFEFF<form>\uFEFF</form>');
  assert.equal(await readInputFile(file), '<form>\uFEFF</form>', 'only the mark at the start is dropped');
});

// @test-kind security+contract: PAC runner preserves Unicode and metacharacters as arguments and hides start errors
test('PAC runner preserves Unicode and metacharacters as arguments and hides start errors', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-process-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, 'OneDrive - Example', 'Проєкт & space');
  await fs.mkdir(folder, { recursive: true });
  const script = path.join(folder, 'invented runner.mjs');
  await fs.writeFile(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
  const args = ['path with spaces', 'Проєкт & $(not-a-command)', 'quote"value'];
  const result = await runProcess(process.execPath, [script, ...args]);
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout), args);
  assert.equal(result.stderr, '');
  await assert.rejects(runProcess(path.join(folder, 'missing-executable'), []), /could not start.*permissions/);
});

test('offline metadata plan reports ordered creates without contacting PAC', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-metadata-plan-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const manifest = path.join(root, 'manifest.json');
  const report = path.join(root, 'plan.json');
  await fs.writeFile(
    manifest,
    JSON.stringify({
      schemaVersion: 1,
      publisher: { uniqueName: 'invented', friendlyName: 'Invented', prefix: 'inv', optionValuePrefix: 12345 },
      solutions: [{ uniqueName: 'Sample', friendlyName: 'Sample', version: '1.0.0.0' }],
    }),
  );
  const result = sentinel.run('plan', '--manifest', manifest, '--out', report, '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const plan = JSON.parse(result.stdout);
  assert.deepEqual(plan, { ok: true, ...JSON.parse(await fs.readFile(report, 'utf8')) });
  assert.equal(plan.mode, 'offline');
  assert.equal(plan.environmentUrl, null);
  assert.equal(plan.summary.create, 2);
  assert.deepEqual(
    plan.actions.map(({ key, status }) => [key, status]),
    [
      ['publisher:invented', 'create'],
      ['solution:Sample', 'create'],
    ],
  );
  await pacNotInvoked();
});

// @test-kind contract: offline data plan writes its complete report and --json prints that report
test('offline data plan writes its complete report and --json prints that report', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-data-plan-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const catalogue = path.join(root, 'catalogue.json');
  const report = path.join(root, 'report.json');
  await fs.writeFile(
    catalogue,
    JSON.stringify({
      schemaVersion: 1,
      datasetId: 'invented',
      version: 'v1',
      clock: '2026-01-01T00:00:00Z',
      tables: [],
      records: [],
      associations: [],
      queries: [],
    }),
  );
  const result = await run('data-plan', '--catalogue', catalogue, '--out', report, '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), { ok: true, ...JSON.parse(await fs.readFile(report, 'utf8')) });
  const summary = await run('data-plan', '--catalogue', catalogue, '--out', report);
  assert.equal(summary.status, 0, summary.stderr);
  assert.equal(JSON.parse(summary.stdout).savedTo, report);
});

// @test-kind security+contract: report outputs cannot replace their input or connection, including hard-link aliases
test('report outputs cannot replace their input or connection, including hard-link aliases', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-output-collision-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const catalogue = path.join(root, 'catalogue.json');
  const connection = path.join(root, 'connection.json');
  const alias = path.join(root, 'alias.json');
  const input = JSON.stringify({
    schemaVersion: 1,
    datasetId: 'invented',
    version: 'v1',
    clock: '2026-01-01T00:00:00Z',
    tables: [],
    records: [],
    associations: [],
    queries: [],
  });
  await fs.writeFile(catalogue, input);
  await fs.writeFile(connection, 'invented connection contents');
  await fs.link(catalogue, alias);
  for (const [args, expected] of [
    [['data-plan', '--catalogue', catalogue, '--out', catalogue], '--catalogue'],
    [['data-plan', '--catalogue', catalogue, '--out', alias], '--catalogue'],
    [['data-plan', '--catalogue', catalogue, '--connection', connection, '--out', connection], '--connection'],
    [['plan', '--manifest', catalogue, '--out', catalogue], '--manifest'],
  ]) {
    const result = await run(...args, '--json');
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(JSON.parse(result.stdout).error.message, new RegExp(expected));
    assert.equal(result.stderr, '');
  }
  assert.equal(await fs.readFile(catalogue, 'utf8'), input);
  assert.equal(await fs.readFile(connection, 'utf8'), 'invented connection contents');
});

// @test-kind security+contract: inspect does not print URL credentials, query values or fragments
test('inspect does not print URL credentials, query values or fragments', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-inspect-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const connection = path.join(root, 'connection.json');
  const input = JSON.stringify({
    schemaVersion: 1,
    environmentUrl: 'https://user:password@example.test/?token=invented-secret#private-fragment',
  });
  await fs.writeFile(connection, input);
  const result = await run('inspect', '--connection', connection);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).environmentUrl, 'https://example.test?[redacted]');
  assert.doesNotMatch(result.stdout, /user|password|invented-secret|private-fragment/);
  assert.equal(await fs.readFile(connection, 'utf8'), input);
  await fs.writeFile(connection, JSON.stringify({ environmentUrl: 'data:invented-private-value' }));
  const invalid = await run('inspect', '--connection', connection, '--json');
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stderr, '');
  assert.equal(JSON.parse(invalid.stdout).error.message, 'Connection environmentUrl is invalid.');
  assert.doesNotMatch(invalid.stdout, /invented-private-value/);
});

// @test-kind security+contract: register rejects an invalid environment before invoking PAC
test('register rejects an invalid environment before invoking PAC', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-invalid-register-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const result = spawnSync(
    process.execPath,
    [
      cli,
      'dataverse',
      'register',
      '--connection',
      path.join(root, '.paqvilo', 'connection.json'),
      '--name',
      'invented',
      '--environment',
      'not-a-url',
      '--json',
    ],
    {
      env: { ...process.env, PAQVILO_PAC_EXECUTABLE: path.join(root, 'missing-pac') },
      encoding: 'utf8',
      timeout: CLI_HANG_GUARD_MS,
      windowsHide: true,
    },
  );
  assert.equal(result.status, 1);
  assert.match(JSON.parse(result.stdout).error.message, /--environment must be an HTTPS organisation origin/);
  assert.equal(result.stderr, '');
  assert.deepEqual(await fs.readdir(root), []);
});

// @test-kind security+contract: connect refuses registration and consumable secret aliases before reading or writing
test('connect refuses registration and consumable secret aliases before reading or writing', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-connect-collision-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = path.join(root, '.paqvilo');
  await fs.mkdir(directory);
  const registration = path.join(directory, 'registration.json');
  const alias = path.join(directory, 'alias.json');
  const original = 'invented registration and secret bytes';
  await fs.writeFile(registration, original);
  await fs.link(registration, alias);
  for (const secret of [registration, alias]) {
    const result = await run(
      'connect',
      '--registration',
      registration,
      '--secret-file',
      secret,
      '--connection',
      path.join(directory, 'connection.json'),
      '--consume-secret-file',
      '--json',
    );
    assert.equal(result.status, 1);
    assert.match(JSON.parse(result.stdout).error.message, /must be different files/);
    assert.equal(result.stderr, '');
    assert.equal(await fs.readFile(registration, 'utf8'), original);
  }
  assert.deepEqual((await fs.readdir(directory)).sort(), ['alias.json', 'registration.json']);
});

// @test-kind security+contract: export rejects invalid solution names before loading a connection
test('export rejects invalid solution names before loading a connection', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-invalid-export-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const result = await run(
    'export',
    '--connection',
    path.join(root, 'missing.json'),
    '--solution',
    'invalid-name!',
    '--out',
    path.join(root, 'result.zip'),
    '--json',
  );
  assert.equal(result.status, 1);
  assert.equal(result.stderr, '');
  assert.equal(JSON.parse(result.stdout).error.message, 'Invalid solution name.');
  assert.deepEqual(await fs.readdir(root), []);
});
