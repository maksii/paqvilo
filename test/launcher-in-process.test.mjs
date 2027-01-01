// @test-kind contract: the launcher runs a command in its own process unless the command owns a runtime, and the answer equals that of the program started as a process of its own
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { withProcessSlot } from '../mirage/test/process-slots.mjs';
import { boundedCommand } from './helpers/bounded-command.mjs';
import { contosoCatalogue, smallPortal } from './helpers/small-portal.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const launcher = path.join(root, 'bin/paqvilo.mjs');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PAQVILO_|GIT_|MIRAGE_)/i.test(key)));
// Every Node process of a command appends the script it was started with, and every worker thread its own: a preload
// reaches the programs the launcher starts as well (lense/program-node-options.mjs).
const STARTS = 'LAUNCHER_TEST_STARTS';
const preload =
  'data:text/javascript,' +
  encodeURIComponent(`
    import fs from 'node:fs';
    import { basename } from 'node:path';
    import { isMainThread } from 'node:worker_threads';
    fs.appendFileSync(process.env.${STARTS}, (isMainThread ? '' : 'worker of ') + basename(process.argv[1]) + '\\n');
  `);

/** Runs `node <script> <args>` in the portal's folder; `starts` lists the script of every Node process it started. */
async function started(t, portal, script, args) {
  const record = portal.file(`starts-${Math.random().toString(16).slice(2)}.txt`);
  fs.writeFileSync(record, '');
  const result = await boundedCommand(t, process.execPath, ['--import', preload, script, ...args], {
    cwd: portal.directory,
    env: { ...env, [STARTS]: record },
    maxBuffer: 64 * 1024 * 1024,
  });
  const starts = fs.readFileSync(record, 'utf8').trim().split('\n');
  fs.rmSync(record);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, starts };
}

// Each command, and the program with the arguments the launcher hands it.
const IN_LAUNCHER = [
  [['mirage', '--help'], 'mirage/cli.mjs', ['--help']],
  [['mirage', 'serve', '--help'], 'mirage/cli.mjs', ['serve', '--help']],
  [['mirage', 'serve', '--help', '--json'], 'mirage/cli.mjs', ['serve', '--help', '--json']],
  [['mirage', 'preflight', '--help'], 'mirage/cli.mjs', ['preflight', '--help']],
  [['mirage', 'serve', '--help', '--invented'], 'mirage/cli.mjs', ['serve', '--help', '--invented']],
  [['mirage', 'data', '--help'], 'mirage/cli.mjs', ['data', '--help']],
  [['mirage', 'data', '--json'], 'mirage/cli.mjs', ['data', '--json']],
  [['mirage', 'render', '--invented'], 'mirage/cli.mjs', ['render', '--invented']],
  [['mirage', 'invented', '--json'], 'mirage/cli.mjs', ['invented', '--json']],
  [['mirage', 'trace', 'invented'], 'mirage/trace.mjs', ['invented']],
  [['mirage', 'scene', '--invented', '--json'], 'mirage/scene.mjs', ['--invented', '--json']],
  [['mirage', 'liquid-inventory', '--portal', 'portal'], 'mirage/liquid-inventory.mjs', ['--portal', 'portal']],
  [['mirage', 'liquid-conformance'], 'mirage/liquid-conformance.mjs', []],
  [['dataverse', '--help'], 'lense/dataverse/cli.mjs', ['--help']],
  [['dataverse', 'plan', '--help', '--json'], 'lense/dataverse/cli.mjs', ['plan', '--help', '--json']],
  [['dataverse', 'plan', '--json'], 'lense/dataverse/cli.mjs', ['plan', '--json']],
  [
    ['dataverse', 'inspect', '--connection', 'missing.json'],
    'lense/dataverse/cli.mjs',
    ['inspect', '--connection', 'missing.json'],
  ],
];

test('a command that owns no runtime runs in the launcher and answers as its program does', async (t) => {
  const portal = smallPortal(t);
  for (const [command, program, forwarded] of IN_LAUNCHER) {
    const [inLauncher, direct] = await Promise.all([
      started(t, portal, launcher, command),
      started(t, portal, path.join(root, program), forwarded),
    ]);
    const name = `paqvilo ${command.join(' ')}`;
    assert.deepEqual(inLauncher.starts, ['paqvilo.mjs'], `${name} starts no second Node process and no worker`);
    assert.deepEqual(
      { status: inLauncher.status, stdout: inLauncher.stdout, stderr: inLauncher.stderr },
      { status: direct.status, stdout: direct.stdout, stderr: direct.stderr },
      name,
    );
    assert.ok(inLauncher.stdout || inLauncher.stderr, `${name} answers`);
  }
});

test('preflight loads its sources in a process of its own, with the exit code of that process', async (t) => {
  const portal = smallPortal(t);
  const direct = await started(t, portal, path.join(root, 'mirage/cli.mjs'), ['preflight', '--source', 'missing']);
  const viaLauncher = await started(t, portal, launcher, ['mirage', 'preflight', '--source', 'missing']);
  assert.deepEqual(viaLauncher.starts, ['paqvilo.mjs', 'cli.mjs']);
  assert.equal(direct.status, 2);
  assert.deepEqual(
    [viaLauncher.status, viaLauncher.stdout, viaLauncher.stderr],
    [direct.status, direct.stdout, direct.stderr],
  );
});

// A data pack every command accepts; `before` runs when the module loads.
const pack = (before = '') => `${before}
export default {
  id: 'sample', name: 'Example', description: 'Example', matches: () => true, presets: () => ({}),
  dataset: () => ({ tables: {} }),
};
`;
const PACKS = {
  chatty: pack("console.log('invented pack: loaded');\nconsole.error('invented pack: a note on stderr');"),
  exits: "console.log('x'.repeat(300000));\nprocess.exit(7);\n",
  rejects: pack("Promise.reject(new Error('late rejection of an invented pack'));"),
  throws: pack("setTimeout(() => {\n  throw new Error('late failure of an invented pack');\n}, 0);"),
  // Keeps what it allocates until the heap of its process is full.
  greedy: pack('const kept = [];\nfor (;;) kept.push(Array.from({ length: 10_000 }, () => ({})));'),
  big: pack("for (let i = 0; i < 40; i++) console.log(String(i).padStart(4, '0') + 'y'.repeat(20000));"),
  // Says that it runs, then computes without returning to the event loop.
  busy: pack("import fs from 'node:fs';\nfs.writeSync(2, 'busy\\n');\nfor (;;);"),
};

/** The small portal with every pack above, and a catalogue `<name>.yml` whose site registers that pack. */
function portalWithPacks(t) {
  const portal = smallPortal(t);
  for (const [name, source] of Object.entries(PACKS)) {
    portal.write(`packs/${name}.mjs`, source);
    portal.write(`${name}.yml`, contosoCatalogue({ dataPacks: [{ id: 'sample', module: `./packs/${name}.mjs` }] }));
  }
  return portal;
}

/** `node <options> bin/paqvilo.mjs <args>` in the portal's folder. */
async function paqvilo(t, portal, args, options = []) {
  const result = await boundedCommand(t, process.execPath, [...options, launcher, ...args], {
    cwd: portal.directory,
    env,
    maxBuffer: 64 * 1024 * 1024,
  });
  // Node.js ends the lines of its own reports as the system does, and colours them where colour is forced.
  return {
    status: result.status,
    stdout: String(result.stdout),
    stderr: stripVTControlCharacters(String(result.stderr)).replaceAll('\r\n', '\n'),
  };
}

// Node.js writes to a pipe at once on Windows. Elsewhere it writes as the reader takes it, and a program that ends
// itself (process.exit) leaves the rest unwritten, in one process as in two ("A note on process I/O", Node.js).
const WRITES_PIPES_AT_ONCE = process.platform === 'win32';

/** The envelope `mirage inspect --json` answers with when the process that read the sources failed. */
const failedInspection = (message) => ({
  schemaVersion: 1,
  command: 'mirage',
  offline: true,
  ok: false,
  writesFiles: [],
  error: { code: 'command_failed', message },
  errors: [{ code: 'command_failed', message }],
});

test('mirage inspect reads the sources in a process of its own, which a preload of the command reaches too', async (t) => {
  const portal = smallPortal(t);
  for (const args of [['--source', 'portal', '--json'], ['--source', 'portal'], ['--json']]) {
    const report = await started(t, portal, launcher, ['mirage', 'inspect', ...args]);
    assert.deepEqual(report.starts, ['paqvilo.mjs', 'cli.mjs'], args.join(' '));
    assert.equal(report.status, 0, report.stderr);
    assert.equal(JSON.parse(String(report.stdout)).ok, true);
  }
  // A command line refused before the sources are read starts no second process.
  for (const args of [['--site', 'invented'], ['--invented']]) {
    const refused = await started(t, portal, launcher, ['mirage', 'inspect', ...args]);
    assert.deepEqual(refused.starts, ['paqvilo.mjs'], args.join(' '));
    assert.equal(refused.status, 1);
  }
  // A preload (node --import) runs once for a command that runs in the launcher: it ran a second time in the process
  // the launcher used to start for the same command.
  const generated = await started(t, portal, launcher, ['mirage', 'data', 'generate', '--state', 'state.json']);
  assert.deepEqual(generated.starts, ['paqvilo.mjs']);
});

test('mirage inspect --json answers with a failure envelope and exit code 1 whatever a project module does to its process', async (t) => {
  const portal = portalWithPacks(t);
  const inspect = async (name, ...options) => {
    const result = await paqvilo(t, portal, ['mirage', 'inspect', '--config', `${name}.yml`, '--json'], options);
    return { ...result, report: JSON.parse(result.stdout) };
  };

  // A pack that prints while it loads makes the report of the reading process no JSON.
  const chatty = await inspect('chatty');
  assert.deepEqual(
    [chatty.status, chatty.report, chatty.stderr],
    [1, failedInspection('Mirage inspect returned invalid JSON'), ''],
  );
  const plain = await paqvilo(t, portal, ['mirage', 'inspect', '--config', 'chatty.yml']);
  assert.deepEqual(plain, { status: 1, stdout: '', stderr: 'Mirage inspect returned invalid JSON\n' });

  // A pack that ends its process: the exit code and the output are the reading process's, not the command's.
  const exits = await inspect('exits');
  assert.deepEqual(
    [exits.status, exits.report, exits.stderr],
    [1, failedInspection('Mirage inspect exited with 7'), ''],
  );

  // A pack whose promise is rejected after it loaded ends the reading process with Node's report of it.
  const rejects = await inspect('rejects');
  assert.equal(rejects.status, 1);
  assert.equal(rejects.stderr, '');
  assert.match(rejects.report.error.message, /Error: late rejection of an invented pack/);
  assert.match(rejects.report.error.message, /Node\.js v\d+/);
  assert.deepEqual(rejects.report, failedInspection(rejects.report.error.message));

  // A full heap aborts the process it fills. The command reports it, with the limit its own process was given.
  const greedy = await inspect('greedy', '--max-old-space-size=64');
  assert.equal(greedy.status, 1);
  assert.equal(greedy.stderr, '');
  assert.match(greedy.report.error.message, /JavaScript heap out of memory/);
  assert.deepEqual(greedy.report, failedInspection(greedy.report.error.message));
});

test('an error nothing catches, a rejection nothing handles and an exit inside a command of the launcher end it as Node.js ends a program', async (t) => {
  const portal = portalWithPacks(t);
  const generate = (name) =>
    paqvilo(t, portal, [
      'mirage',
      'data',
      'generate',
      '--pack',
      'sample',
      '--pack-module',
      `./packs/${name}.mjs`,
      '--state',
      `${name}-state.json`,
    ]);
  const thrown = await generate('throws');
  assert.equal(thrown.status, 1);
  assert.match(thrown.stderr, /throws\.mjs:\d+\n\s+throw new Error\('late failure of an invented pack'\);/);
  assert.match(thrown.stderr, /\nError: late failure of an invented pack\n\s+at /);
  assert.match(thrown.stderr, /\n\nNode\.js v\d+\.\d+\.\d+\n$/);

  const rejected = await generate('rejects');
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /\nError: late rejection of an invented pack\n\s+at /);
  assert.match(rejected.stderr, /\n\nNode\.js v\d+\.\d+\.\d+\n$/);

  const exited = await generate('exits');
  assert.deepEqual([exited.status, exited.stderr], [7, '']);
  if (WRITES_PIPES_AT_ONCE) assert.equal(exited.stdout.length, 300001);
  else assert.ok(`${'x'.repeat(300000)}\n`.startsWith(exited.stdout), `${exited.stdout.length} characters`);
});

test('a command the launcher refuses leaves no state folder behind', async (t) => {
  const portal = smallPortal(t);
  const before = fs.readdirSync(portal.directory).sort();
  for (const args of [
    ['mirage', 'render', '--invented'],
    ['mirage', 'render', '--source', 'missing'],
    ['mirage', 'data', 'generate', '--pack', 'x', '--state', 'missing-dir/s.json', '--pack-module', './none.mjs'],
    ['mirage', 'inspect', '--source', 'missing', '--json'],
    ['mirage', 'inspect', '--site', 'invented'],
    ['mirage', 'bootstrap-report', '--invented'],
    ['mirage', 'trace', 'invented'],
    ['dataverse', 'plan', '--manifest', 'missing.yml'],
    ['lense', 'doctor', '--site', 'invented'],
  ]) {
    const refused = await paqvilo(t, portal, args);
    assert.notEqual(refused.status, 0, args.join(' '));
    assert.ok(refused.stdout || refused.stderr, args.join(' '));
    assert.deepEqual(fs.readdirSync(portal.directory).sort(), before, `paqvilo ${args.join(' ')}`);
  }
});

/**
 * Runs `paqvilo <args>` with its output read as `read(stdout, { child, said })` says, where `said(text)` resolves once
 * the command has written `text` to stderr; resolves once the process has closed.
 */
function piped(t, portal, args, read) {
  return withProcessSlot(async () => {
    const child = spawn(process.execPath, [launcher, ...args], {
      cwd: portal.directory,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    ownedFixture(t).add(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (text) => (stderr += text));
    const said = (text) =>
      new Promise((resolve) => {
        const heard = () => stderr.includes(text) && resolve();
        child.stderr.on('data', heard);
        heard();
      });
    const closed = once(child, 'close');
    const output = await read(child.stdout, { child, said });
    const [status, signal] = await closed;
    return { status, signal, output, stderr };
  });
}
/** A stream read to its end, as text; the times a report measured are not part of what is compared. */
async function allOf(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks)
    .toString('utf8')
    .replaceAll(/"(elapsedMs|generationMs)": \d+/g, '"$1": 0');
}

test('much output of a command in the launcher reaches a reader that starts late, and one that leaves ends the command quietly', async (t) => {
  const portal = portalWithPacks(t);
  const generate = (name) => [
    'mirage',
    'data',
    'generate',
    '--pack',
    'sample',
    '--pack-module',
    `./packs/${name}.mjs`,
    '--state',
    `${name}-state.json`,
  ];
  for (const [name, status] of [
    ['big', 0],
    ['exits', 7],
  ]) {
    // The pack that ends its process has all of its output read only where a pipe takes it at once.
    const complete = status === 0 || WRITES_PIPES_AT_ONCE;
    const read = async (stdout) => {
      const output = await allOf(stdout);
      return complete ? output : '';
    };
    const prompt = await piped(t, portal, generate(name), read);
    assert.equal(prompt.status, status, prompt.stderr);
    if (complete) assert.ok(prompt.output.length >= 300_000, `${name} wrote ${prompt.output.length} characters`);
    // The pipe is full long before this reader takes its first byte.
    const late = await piped(t, portal, generate(name), async (stdout) => {
      await delay(1500);
      return read(stdout);
    });
    assert.deepEqual(late, prompt, `${name}, read late`);
    const left = await piped(t, portal, generate(name), async (stdout) => {
      await once(stdout, 'data');
      stdout.destroy();
      return '';
    });
    assert.deepEqual(
      [left.status, left.signal, left.stderr],
      [status, null, prompt.stderr],
      `${name}, reader left: no stack trace and the exit code of the command`,
    );
  }
});

test('a toolkit module that cannot be loaded ends the command with the error of the loader, not as a refused command', async (t) => {
  const portal = smallPortal(t);
  // A module of the installation is missing: the loader finds no file for it.
  const broken = (name) =>
    'data:text/javascript,' +
    encodeURIComponent(`
      import { registerHooks } from 'node:module';
      registerHooks({
        resolve(specifier, context, next) {
          if (!specifier.endsWith(${JSON.stringify(name)})) return next(specifier, context);
          const error = new Error("Cannot find module '" + specifier + "' imported from " + context.parentURL);
          error.code = 'ERR_MODULE_NOT_FOUND';
          throw error;
        },
      });
    `);
  for (const args of [
    ['mirage', 'preflight', '--source', 'portal', '--json'],
    ['mirage', 'data', 'generate', '--state', 'state.json', '--json'],
    ['mirage', 'bootstrap-report', '--source', 'portal', '--json'],
  ]) {
    const result = await paqvilo(t, portal, args, ['--import', broken('/lib/source-dialect.mjs')]);
    const name = `paqvilo ${args.join(' ')}`;
    assert.equal(result.status, 1, name);
    assert.equal(result.stdout, '', `${name}: no answer of the command`);
    assert.match(result.stderr, /Cannot find module '\.\/lib\/source-dialect\.mjs'/, name);
    assert.match(result.stderr, /code: 'ERR_MODULE_NOT_FOUND'/, name);
    assert.match(result.stderr, /\nNode\.js v\d+\.\d+\.\d+\n$/, name);
  }
});

test(
  'Ctrl+C and a termination signal end a command of the launcher that computes at once, with the status of the signal',
  // Windows has no signals: it ends a console program by its own means, in one process as in two.
  { skip: process.platform === 'win32' ? 'POSIX signals: Windows delivers none to a program' : false },
  async (t) => {
    const portal = portalWithPacks(t);
    for (const signal of ['SIGINT', 'SIGTERM']) {
      const ended = await piped(
        t,
        portal,
        ['mirage', 'data', 'generate', '--pack', 'sample', '--pack-module', './packs/busy.mjs', '--state', 's.json'],
        async (stdout, { child, said }) => {
          stdout.resume();
          // The pack says that it runs; from then on the program never returns to its event loop.
          await said('busy');
          child.kill(signal);
          return '';
        },
      );
      // A program ended by the default action of the signal: a shell reports 130 for SIGINT and 143 for SIGTERM.
      assert.deepEqual([ended.status, ended.signal], [null, signal]);
    }
  },
);
