// @test-kind contract: the preStart runner runs argument lists without a shell, once each, and ends an interrupted tree.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { preStartReport } from '../lense/pre-start-steps.mjs';
import { PRE_START_INTERRUPTED, preStartRunner } from '../lense/pre-start.mjs';
import { isAlive } from '../lense/process-identity.mjs';
import { atSourceRoot, preStartSetting } from '../mirage/lib/launch-settings.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';

async function fixture(t, options = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-pre-start-'));
  ownedFixture(t).remove(() => fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  let logs = 0;
  const run = preStartRunner({ openLog: async () => path.join(directory, `${logs++}.log`), ...options });
  const file = path.join(directory, 'notes.txt');
  const node = (source) => ({ command: [process.execPath, '-e', source], cwd: directory });
  const notes = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  return { directory, run, node, notes, logs: () => logs };
}
const note = (text) => `require('fs').appendFileSync('notes.txt', ${JSON.stringify(text)});`;

test('commands run in order in their folder, a shared one once, and shell syntax stays an argument', async (t) => {
  const { run, node, notes, logs, directory } = await fixture(t);
  const shared = node(note('a'));
  const literal = {
    command: [process.execPath, '-e', "require('fs').appendFileSync('notes.txt', process.argv[1])", '$HOME;"%PATH%"'],
    cwd: directory,
  };
  assert.ok((await run([shared, literal])) > 0);
  await run([shared, node(note('b'))]);
  assert.equal(notes(), 'a$HOME;"%PATH%"b');
  assert.equal(logs(), 3);
});

test('a failure shows the output, stops the later commands and stays failed for another site', async (t) => {
  const { run, node, notes, directory } = await fixture(t);
  const failing = node("console.log('on stdout'); console.error('on stderr'); process.exitCode = 3");
  const expected = (error) => {
    assert.match(error.message, /mirage\.preStart command failed \(exit code 3\)/);
    assert.match(error.message, /--no-pre-start/);
    assert.match(error.message, /on stdout\non stderr$/);
    assert.deepEqual(error.writesFiles, [path.join(directory, '0.log')]);
    return true;
  };
  await assert.rejects(run([failing, node(note('late'))]), expected);
  await assert.rejects(run([failing]), expected);
  assert.equal(notes(), '');
  await assert.rejects(run([{ command: ['no-such-command-x'], cwd: directory }]), /could not start: .*ENOENT/);
});

test(
  'an interrupt ends the command and its children',
  { skip: process.platform === 'win32' && 'process groups are POSIX; Windows ends the wrapper tree with taskkill' },
  async (t) => {
    const source = Object.assign(new EventEmitter(), { stdin: null });
    const { run, node, notes } = await fixture(t, { source });
    const running = run([
      node(
        `const child = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
         require('fs').writeFileSync('notes.txt', process.pid + ' ' + child.pid + '.'); setInterval(() => {}, 1000);`,
      ),
      node(note('late')),
    ]);
    const outcome = assert.rejects(running, { code: PRE_START_INTERRUPTED });
    while (!notes().endsWith('.')) await delay(20);
    const pids = notes().slice(0, -1).split(' ').map(Number);
    source.emit('SIGINT');
    await outcome;
    while (pids.some((pid) => isAlive(pid))) await delay(20);
    assert.doesNotMatch(notes(), /late/);
    assert.equal(source.listenerCount('SIGINT'), 0);
  },
);

test('an interrupted command is stopped once it has exited, whatever still answers for its group', async (t) => {
  // On Linux a group answers signal 0 while an ended process that nobody collects is left in it. Which of its processes
  // still run is judged by the stop (code-app-dev-stop.mjs), so nothing here may wait for that answer.
  const probes = [];
  t.mock.method(process, 'kill', (pid, signal) => {
    probes.push([pid, signal]);
    throw Object.assign(new Error('Invented end of the group'), { code: 'ESRCH' });
  });
  const source = Object.assign(new EventEmitter(), { stdin: null });
  const child = Object.assign(new EventEmitter(), { pid: 4321, connected: false });
  const stopped = [];
  const { run, directory } = await fixture(t, {
    platform: 'linux',
    source,
    spawnChild: () => {
      setImmediate(() => source.emit('SIGINT'));
      return child;
    },
    stop: async (given, ended) => {
      child.emit('exit', null, 'SIGTERM');
      stopped.push(given.pid, await ended);
    },
  });
  await assert.rejects(run([{ command: ['tool', 'a'], cwd: directory }]), { code: PRE_START_INTERRUPTED });
  assert.deepEqual(stopped, [4321, { code: null, signal: 'SIGTERM' }]);
  assert.deepEqual(probes, []);
});

test('on Windows the wrapper runs the command and is released when it reports the end', async (t) => {
  const sent = [];
  let options;
  const child = Object.assign(new EventEmitter(), {
    pid: 4321,
    connected: true,
    disconnect: () => (child.connected = false),
    send: (message) => {
      sent.push(message);
      setImmediate(() => child.emit('message', { type: 'exit', code: 5, signal: null }));
    },
  });
  const { run, directory } = await fixture(t, {
    platform: 'win32',
    spawnChild: (file, args, given) => {
      options = { file, args, ...given };
      return child;
    },
  });
  await assert.rejects(run([{ command: ['tool.exe', 'a b'], cwd: directory }]), /exit code 5/);
  assert.equal(options.file, process.execPath);
  assert.match(options.args[0], /code-app-dev-wrapper\.mjs$/);
  assert.equal(options.shell, false);
  assert.equal(options.detached, true, 'the wrapper outlives a killed start, so it can end the command');
  assert.equal(options.stdio.at(-1), 'ipc');
  assert.deepEqual(sent, [{ command: ['tool.exe', 'a b'], verbatim: false, cwd: directory }]);
  assert.equal(child.connected, false);
});

test('preStart accepts lists of arguments only', () => {
  const base = path.resolve('site');
  assert.deepEqual(preStartSetting([['npm', 'run', 'build']], 'preStart', base), [
    { command: ['npm', 'run', 'build'], cwd: base },
  ]);
  assert.deepEqual(preStartSetting([], 'preStart', base), []);
  for (const value of ['npm run build', ['npm run build'], [[]], [['']], [['node', 1]], [['node', 'a\nb']]])
    assert.throws(() => preStartSetting(value, 'mirage.preStart', base), /^Error: mirage\.preStart/);
});

test('a command with inputs and outputs runs only when their content asks for it', async (t) => {
  const { directory, node, notes } = await fixture(t);
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
    fs.writeFileSync(path.join(directory, name), text);
  };
  write('src/a.txt', 'one');
  write('src/node_modules/x.txt', 'left out');
  const { command } = node(
    note('r') +
      "fs.mkdirSync('src/out', { recursive: true }); fs.writeFileSync('src/out/a.txt', String(Math.random()));",
  );
  const [step] = preStartSetting(
    [{ command, inputs: ['src', '!src/**/*.md'], outputs: ['src/out'] }],
    'preStart',
    directory,
  );
  const start = async () => {
    const steps = [];
    const [planned] = await preStartReport([step]);
    const run = preStartRunner({
      openLog: async () => path.join(directory, 'step.log'),
      onStep: (result) => steps.push(result),
    });
    await run([step]);
    // What inspect says beforehand is what the start does.
    assert.equal(planned.status, steps[0].status === 'ran' ? 'needed' : 'current');
    assert.equal(planned.reason, steps[0].reason);
    return `${steps[0].status}: ${steps[0].reason}`;
  };
  const current = 'current: its inputs are unchanged and its outputs exist';
  assert.equal(await start(), 'ran: its output src/out is missing');
  assert.equal(await start(), current);
  fs.utimesSync(path.join(directory, 'src/a.txt'), new Date(), new Date(Date.now() + 60_000));
  write('src/notes.md', 'excluded');
  write('src/node_modules/x.txt', 'changed');
  assert.equal(await start(), current);
  write('src/a.txt', 'two');
  assert.equal(await start(), 'ran: its inputs changed');
  write('src/b.txt', 'new');
  assert.equal(await start(), 'ran: its inputs changed');
  fs.rmSync(path.join(directory, 'src/out/a.txt'));
  assert.equal(await start(), 'ran: its output src/out is missing');
  assert.equal(await start(), current);
  assert.equal(notes(), 'rrrr');
});

test('a failed or incomplete run is never taken as finished, and a missing input is an error', async (t) => {
  const { directory, node, run, notes } = await fixture(t);
  fs.writeFileSync(path.join(directory, 'in.txt'), 'x');
  const step = (source, inputs = ['in.txt'], outputs = ['out.txt']) => ({ ...node(source), inputs, outputs });
  const half = step(`${note('h')} require('fs').writeFileSync('out.txt', 'half'); process.exitCode = 1;`);
  await assert.rejects(run([half]), /exit code 1/);
  assert.deepEqual(
    (await preStartReport([half])).map(({ status, reason }) => [status, reason]),
    [['needed', 'no finished run is recorded']],
  );
  await assert.rejects(run([step('0', ['in.txt'], ['never.txt'])]), /ended without its output never\.txt/);
  await assert.rejects(run([step(note('late'), ['in.txt', 'typo/*.txt'])]), /name typo\/\*\.txt, but no file is there/);
  assert.equal((await preStartReport([step('0', ['typo.txt'])]))[0].status, 'unknown');
  assert.equal(notes(), 'h');
});

test('two starts that need the same outputs run the command once, and the waiting one can be interrupted', async (t) => {
  const { directory, node, notes } = await fixture(t);
  fs.writeFileSync(path.join(directory, 'in.txt'), 'x');
  // The command ends when the test says so, so both other starts are known to wait for it.
  const step = {
    ...node(`${note('r')} const fs = require('fs'); const timer = setInterval(() => {
      if (fs.existsSync('go')) { clearInterval(timer); fs.writeFileSync('out.txt', 'whole'); } }, 20);`),
    inputs: ['in.txt'],
    outputs: ['out.txt'],
  };
  const starting = (source = new EventEmitter()) => {
    const steps = [];
    let waits;
    const waiting = new Promise((resolve) => (waits = resolve));
    const run = preStartRunner({
      source: Object.assign(source, { stdin: null }),
      openLog: async () => path.join(directory, `${Math.random()}.log`),
      progress: { phase: (_name, text) => text.includes('waiting for another start') && waits() },
      onStep: ({ status, reason }) => steps.push([status, reason]),
    });
    return { done: run([step]), steps, waiting };
  };
  const first = starting();
  while (!notes()) await delay(20);
  const second = starting();
  const source = new EventEmitter();
  const third = starting(source);
  const interrupted = assert.rejects(third.done, { code: PRE_START_INTERRUPTED });
  await Promise.all([second.waiting, third.waiting]);
  source.emit('SIGINT');
  await interrupted;
  fs.writeFileSync(path.join(directory, 'go'), '');
  await Promise.all([first.done, second.done]);
  assert.equal(notes(), 'r');
  assert.deepEqual(first.steps, [['ran', 'its output out.txt is missing']]);
  assert.deepEqual(second.steps, [['current', 'another start has just run it']]);
});

test('passEnv takes values from the environment or .env, and masks them in the log and the error', async (t) => {
  const { directory, run } = await fixture(t);
  fs.writeFileSync(
    path.join(directory, '.env'),
    'INVENTED_STEP_SECRET=file-secret-value\nINVENTED_STEP_MODE=nightly-mode\nINVENTED_STEP_OTHER=undeclared\n',
  );
  const names = ['INVENTED_STEP_SECRET', 'INVENTED_STEP_MODE', 'INVENTED_STEP_OTHER'];
  const source = `console.log(${JSON.stringify(names)}.map((name) => process.env[name]).join(' ')); process.exitCode = 1;`;
  const [step] = preStartSetting(
    [{ command: [process.execPath, '-e', source], passEnv: names.slice(0, 2), plainEnv: names.slice(1, 2) }],
    'preStart',
    directory,
  );
  await assert.rejects(run([step]), (error) => {
    const log = fs.readFileSync(path.join(directory, '0.log'), 'utf8');
    for (const text of [error.message, log]) {
      assert.doesNotMatch(text, /file-secret-value/);
      assert.match(text, /nightly-mode/);
      assert.doesNotMatch(text, /undeclared/);
    }
    return true;
  });
});

const MARKER = 'invented-marker-value';
const markerStep = (directory, source) => {
  fs.writeFileSync(path.join(directory, '.env'), `INVENTED_STEP_SECRET=${MARKER}\n`);
  return { command: [process.execPath, '-e', source], cwd: directory, passEnv: ['INVENTED_STEP_SECRET'] };
};
const textOf = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');

// @test-kind security: a value of passEnv never reaches the startup log, however the start ends.
test('a start that is killed while a command runs leaves no value of passEnv in the log', async (t) => {
  const { directory } = await fixture(t);
  const log = path.join(directory, 'killed.log');
  // Half a line and then the rest: a value is masked although it arrives in two parts. The command ends when nobody reads.
  const step = markerStep(
    directory,
    `const value = process.env.INVENTED_STEP_SECRET;
     process.stdout.write('first ' + value.slice(0, 9));
     setTimeout(() => process.stdout.write(value.slice(9) + '\\n'), 50);
     setInterval(() => console.error('again ' + value), 20);`,
  );
  const start = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { preStartRunner } from ${JSON.stringify(new URL('../lense/pre-start.mjs', import.meta.url).href)};
       await preStartRunner({ openLog: async () => ${JSON.stringify(log)} })([${JSON.stringify(step)}]);`,
    ],
    { stdio: 'ignore' },
  );
  ownedFixture(t).add(() => start.kill('SIGKILL'));
  const seen = [];
  while (!/first .*\n/.test(seen.at(-1) ?? '') || !/again .*\n/.test(seen.at(-1))) {
    seen.push(textOf(log));
    assert.equal(start.exitCode, null);
    await delay(5);
  }
  start.kill('SIGKILL');
  await once(start, 'exit');
  seen.push(textOf(log));
  for (const text of seen) assert.doesNotMatch(text, /invented-/);
  assert.match(seen.at(-1), /^first \[redacted\]$/m);
  assert.match(seen.at(-1), /^again \[redacted\]$/m);
});

// @test-kind security: a value of passEnv never reaches the startup log, also from a process that outlives its command.
test('a process that a command leaves running neither holds the start nor writes a value of passEnv to the log', async (t) => {
  const { directory, run } = await fixture(t);
  const late = `const fs = require('fs'); const timer = setInterval(() => {
    if (!fs.existsSync('go')) return;
    clearInterval(timer);
    console.log('late ' + process.env.INVENTED_STEP_SECRET); }, 20);`;
  const step = markerStep(
    directory,
    `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(late)}], { stdio: 'inherit', detached: true }).unref();
     console.log('early ' + process.env.INVENTED_STEP_SECRET);`,
  );
  await run([step]);
  const log = path.join(directory, '0.log');
  assert.equal(textOf(log), 'early [redacted]\n');
  fs.writeFileSync(path.join(directory, 'go'), '');
  while (!textOf(log).includes('late')) await delay(20);
  assert.equal(textOf(log), 'early [redacted]\nlate [redacted]\n');
});

test('the object form of a command is checked', () => {
  const parse = (step) => () => preStartSetting([step], 'preStart', '/invented');
  const command = ['node', 'x.mjs'];
  assert.deepEqual(parse({ command, inputs: null })(), [{ command, cwd: path.resolve('/invented') }]);
  assert.throws(parse({ command, inputs: ['a'] }), /preStart\[0\] needs both inputs and outputs/);
  assert.throws(parse({ command, inputs: ['!a'], outputs: ['b'] }), /not only exclusions/);
  assert.throws(parse({ command, inputs: ['a'], outputs: ['b/*'] }), /not patterns/);
  assert.throws(parse({ command, inputs: ['a'], outputs: ['.'] }), /the whole folder/);
  assert.throws(parse({ command, input: ['a'] }), /did you mean 'inputs'/);
  assert.throws(parse({ inputs: ['a'], outputs: ['b'] }), /preStart\[0\]\.command must be/);
  for (const name of ['NODE_OPTIONS', 'Path', 'PAQVILO_REPO', '1X'])
    assert.throws(parse({ command, passEnv: [name] }), /non-reserved environment names/);
  assert.throws(parse({ command, plainEnv: ['MODE'] }), /this command does not declare/);
});

test('a { sourceRoot } input follows the checkout of each developer and never leads outside the folder it names', async (t) => {
  const { directory, node } = await fixture(t);
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
    fs.writeFileSync(path.join(directory, name), text);
  };
  // Two developers keep the checkout in different places; the project declares one step for both.
  for (const checkout of ['alex/portal', 'sam/work/portal-worktree']) {
    write(`${checkout}/plugins/Orders.cs`, 'one');
    write(`${checkout}/plugins/obj/built.cs`, 'generated');
    write(`${checkout}/../shared/Common.cs`, 'common');
  }
  const project = path.join(directory, 'project');
  fs.mkdirSync(project);
  const { command } = node("require('fs').writeFileSync('built.txt', 'x')");
  const inputs = [{ sourceRoot: 'plugins/**/*.cs' }, { sourceRoot: '!plugins/obj' }, { sourceRoot: '../shared' }];
  const declared = preStartSetting([{ command, inputs, outputs: ['built.txt'] }], 'preStart', project);
  const at = (checkout) => atSourceRoot(declared, path.join(directory, checkout))[0];
  const state = async (step) => (await preStartReport([step]))[0];
  const runAt = async (checkout) =>
    preStartRunner({ openLog: async () => path.join(project, 'step.log') })([at(checkout)]);
  for (const checkout of ['alex/portal', 'sam/work/portal-worktree']) {
    await runAt(checkout);
    assert.equal((await state(at(checkout))).status, 'current');
    write(`${checkout}/plugins/obj/built.cs`, 'generated again');
    assert.equal((await state(at(checkout))).status, 'current');
    write(`${checkout}/plugins/Orders.cs`, 'two');
    assert.equal((await state(at(checkout))).reason, 'its inputs changed');
    write(`${checkout}/plugins/Orders.cs`, 'one');
    write(`${checkout}/../shared/Common.cs`, 'changed');
    assert.equal((await state(at(checkout))).reason, 'its inputs changed');
    write(`${checkout}/../shared/Common.cs`, 'common');
  }
  assert.match(
    (await state(declared[0])).reason,
    /name \{ sourceRoot: plugins\/\*\*\/\*\.cs \}, but no source root is selected/,
  );
  assert.match((await state(at('nobody'))).reason, /\{ sourceRoot: plugins\/\*\*\/\*\.cs \}, but no file is there/);
  write('elsewhere/Secret.cs', 'not named');
  fs.symlinkSync(path.join(directory, 'elsewhere'), path.join(directory, 'alex/portal/plugins/linked'), 'junction');
  const led = await state(at('alex/portal'));
  assert.equal(led.status, 'unknown');
  assert.match(led.reason, /is a link that leads outside it/);
});

// @test-kind security: a { sourceRoot } input is a relative path that cannot climb out after a pattern.
test('a { sourceRoot } input takes a relative path only', () => {
  const parse = (inputs) => () =>
    preStartSetting([{ command: ['node'], inputs, outputs: ['out.txt'] }], 'preStart', '/invented');
  for (const value of ['', '!', '/etc', 'C:\\data', 'C:data', '\\\\server\\share', 'plugins/*/../..', 7])
    assert.throws(parse([{ sourceRoot: value }]), /sourceRoot must be a relative path/, String(value));
  assert.throws(parse([{ sourceRoot: 'a', other: true }]), /preStart\[0\]\.inputs\[0\]/);
  assert.throws(parse([{ sourceRoot: '!a' }]), /must name a path, not only exclusions/);
  assert.throws(parse([null]), /list of paths or \{ sourceRoot: <path> \}/);
  assert.throws(
    () => preStartSetting([{ command: ['node'], inputs: ['a'], outputs: [{ sourceRoot: 'a' }] }], 'preStart'),
    /outputs must be a list of paths/,
  );
});
