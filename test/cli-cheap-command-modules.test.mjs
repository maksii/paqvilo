// @test-kind contract: help, an unknown command and a refused command line of the paqvilo command answer without the modules a command runs with; a command that runs loads them
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { tempDirSync } from './fixture.mjs';
import { boundedCommand } from './helpers/bounded-command.mjs';

const CLI = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));

// What a Mirage command runs with once its arguments are accepted (mirage/cli-command.mjs loadCommandRuntime).
const MIRAGE_RUNTIME = [
  'mirage/lib/runtime-shutdown',
  'mirage/lib/shared-organization',
  'mirage/lib/auth-token',
  'mirage/lib/solution-cache',
  'mirage/lib/source-state',
  'mirage/lib/state-file-claim',
  'mirage/lib/running-summary',
  'mirage/lib/source-dialect',
];
// What the setup workspace is served with (lense/commands/setup.mjs).
const SETUP_WORKSPACE = ['lense/setup/server', 'lense/setup/store', 'lense/config'];
// What a Lense command reads its catalogue and repository with.
const LENSE_COMMAND = ['lense/config', 'lense/git', 'lense/commands/mirage'];
// What inserts into and rewrites a rendered document, and the toolkit's import of the HTML parser.
const DOCUMENT_REWRITING = [
  'mirage/lib/local-overrides',
  'mirage/lib/local-resources',
  'mirage/lib/document-injection',
  'mirage/lib/parse5',
];

/** A folder with a one-page portal, and a preload that reports which toolkit modules a process resolved. */
function fixture(t) {
  const directory = tempDirSync('paqvilo-cheap-commands-');
  ownedFixture(t).remove(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  fs.mkdirSync(path.join(directory, 'portal'));
  fs.writeFileSync(
    path.join(directory, 'portal', 'Home.webpage.yml'),
    'adx_webpageid: home\nadx_name: Invented home\nadx_partialurl: /\n',
  );
  const preload = path.join(directory, 'record-resolves.mjs');
  fs.writeFileSync(
    preload,
    `import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { isMainThread } from 'node:worker_threads';
const seen = new Set();
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    const name = /\\/((?:lense|mirage)\\/(?:[\\w-]+\\/)*[\\w-]+)\\.mjs$/.exec(resolved.url)?.[1];
    if (name) seen.add(name);
    return resolved;
  },
});
process.on('exit', () => {
  if (isMainThread) fs.appendFileSync(process.env.CHEAP_COMMANDS_TEST_RESOLVED, JSON.stringify([...seen]) + '\\n');
});
`,
  );
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PAQVILO|GIT)_/i.test(key)));
  let runs = 0;
  /** Runs `paqvilo <args>`; `loaded` are the modules of `watched` that any process of the command resolved. */
  const run = async (args, watched) => {
    const resolvedFile = path.join(directory, `resolved-${++runs}.txt`);
    const result = await boundedCommand(t, process.execPath, [CLI, ...args], {
      cwd: directory,
      env: {
        ...env,
        NODE_OPTIONS: `--import ${pathToFileURL(preload).href}`,
        CHEAP_COMMANDS_TEST_RESOLVED: resolvedFile,
      },
      maxBuffer: 64 * 1024 * 1024,
    });
    const processes = fs.readFileSync(resolvedFile, 'utf8').split('\n').filter(Boolean);
    const seen = new Set(processes.flatMap((line) => JSON.parse(line)));
    return { ...result, processes: processes.length, loaded: watched.filter((name) => seen.has(name)) };
  };
  return { directory, run };
}

test('Mirage help, an unknown command and a refused command line load nothing a command runs with', async (t) => {
  const { run } = fixture(t);
  const cheap = [
    [['mirage', '--help'], 0, /paqvilo mirage/],
    [['mirage', 'serve', '--help'], 0, /paqvilo mirage serve/],
    [['mirage', 'data', '--help'], 0, /paqvilo mirage data/],
    [['mirage', 'no-such-command'], 1, /Unknown command: no-such-command/],
    [['mirage', 'data', '--source', 'portal', '--not-an-option'], 1, /Unknown option/],
    [['mirage', 'render', '--source', 'missing-folder', '--path', '/'], 1, /missing-folder/],
  ];
  for (const [args, status, text] of cheap) {
    const result = await run(args, MIRAGE_RUNTIME);
    const name = `paqvilo ${args.join(' ')}`;
    assert.equal(result.status, status, `${name}\n${result.stdout}${result.stderr}`);
    assert.match(result.stdout + result.stderr, text, name);
    assert.deepEqual(result.loaded, [], name);
    assert.equal(result.processes, 1, `${name} answers in the launcher's process`);
  }

  // A command that runs loads all of them: the list above names what is left out, not what no longer exists.
  const rendered = await run(['mirage', 'render', '--source', 'portal', '--path', '/'], MIRAGE_RUNTIME);
  assert.equal(rendered.status, 0, rendered.stdout + rendered.stderr);
  assert.deepEqual(rendered.loaded, MIRAGE_RUNTIME);
});

test('setup --help and a refused setup command line load no setup workspace; the launcher and Lense help load no command', async (t) => {
  const { run } = fixture(t);
  const help = await run(['setup', '--help'], SETUP_WORKSPACE);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: paqvilo setup/);
  assert.deepEqual(help.loaded, []);
  const both = await run(['setup', '--config', 'a.yml', '--project', 'b.json'], SETUP_WORKSPACE);
  assert.equal(both.status, 1);
  assert.match(both.stderr, /are alternatives/);
  assert.deepEqual(both.loaded, []);
  const port = await run(['setup', '--port', '70000'], SETUP_WORKSPACE);
  assert.equal(port.status, 1);
  assert.match(port.stderr, /--port must be an integer between 0 and 65535/);
  assert.deepEqual(port.loaded, []);

  for (const args of [
    ['--help'],
    ['--version'],
    ['lense', '--help'],
    ['lense', 'doctor', '--help'],
    ['no-such-command'],
  ]) {
    const result = await run(args, [...LENSE_COMMAND, ...MIRAGE_RUNTIME, ...SETUP_WORKSPACE]);
    assert.deepEqual(result.loaded, [], `paqvilo ${args.join(' ')}`);
    assert.equal(result.processes, 1, `paqvilo ${args.join(' ')}`);
  }
  // A Lense report loads its catalogue and repository readers.
  // Reading a catalogue checks the settings of local head assets and local resources without the modules that rewrite a
  // rendered document, and so without the HTML parser.
  const list = await run(['lense', 'list', '--json'], [...LENSE_COMMAND, ...DOCUMENT_REWRITING]);
  assert.deepEqual(list.loaded, ['lense/config', 'lense/git']);
});
