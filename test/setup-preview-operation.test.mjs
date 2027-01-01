// @test-kind contract: Setup reports a preview operation as it is: a long start keeps running, can be ended, never blocks the next operation once its runner is gone, and later saves ask for a restart.
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { previewOperation, runPreviewOperation } from '../lense/setup/preview.mjs';
import {
  commandReport,
  endStart,
  failureReason,
  runCommand,
  stopSelectedPreview,
} from '../lense/setup/preview-command.mjs';
import { runStep, targetOf } from '../lense/setup/quick.mjs';
import { startSetupServer } from '../lense/setup/server.mjs';
import { SetupStore } from '../lense/setup/store.mjs';
import { isAlive, lockHost, processIdentity } from '../lense/process-identity.mjs';
import { whenFilesShow } from './helpers/file-waits.mjs';

// `paqvilo mirage dev|start` exports MIRAGE_SETUP_RUNTIME to its child; inherited here it would rename restart commands.
delete process.env.MIRAGE_SETUP_RUNTIME;

const CONFIG = 'paqvilo.config.yml';
const site = (more = '') => `    mirage:
      port: 0
      runtime: { kind: dataverse-api }
      simulation: { level: dry-run }
${more}`;
/** The recorded identity of a process that has ended. */
const OTHER_PROCESS = process.platform === 'win32' ? `token:${'0'.repeat(32)}` : 'another start';
const PRE_START = '      preStart: [[node, build.mjs]]\n';

async function workspace(t, files) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-setup-operation-'));
  const owner = ownedFixture(t);
  owner.remove(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 25, retryDelay: 100 }));
  const at = (name) => path.join(directory, name);
  for (const [name, text] of Object.entries(files)) await fs.writeFile(at(name), text);
  const store = new SetupStore({ directory, processEnv: {} });
  const configuration = {
    identity: (id) => store.runtimeIdentity(id),
    revision: async () => (await store.files()).revision,
  };
  return { directory, at, owner, store, configuration, file: at(CONFIG) };
}
/**
 * Repeats a read until it answers; the test's own time limit ends a wait for something that never comes. For what no
 * file shows: a runner that ends, and an operation that is over because its runner is gone.
 */
async function until(read) {
  for (;;) {
    const value = await read();
    if (value) return value;
    await delay(50);
  }
}
/** The answer of `read` once the files of the workspace `directory`, the operation record among them, give one. */
const onceShown = (directory, read) =>
  whenFilesShow(
    ['.', '.paqvilo', '.paqvilo/setup'].map((folder) => path.join(directory, folder)),
    read,
  );
const numberIn = (file) => fs.readFile(file, 'utf8').then(Number, () => 0);
/** A preStart command that never ends by itself; it notes its process ID in build.txt. */
const ENDLESS =
  "import fs from 'node:fs';\nfs.writeFileSync('build.tmp', String(process.pid));\nfs.renameSync('build.tmp', 'build.txt');\nsetInterval(() => {}, 1000);\n";

// A stop can release the PID before teardown. Remember the identity while the fixture is still running.
function ownStart(owner, pid, { identify = processIdentity, end = endStart } = {}) {
  const recorded = identify(pid);
  owner.add(async () => {
    if (isAlive(pid)) await end({ pid, process: recorded });
  });
}

/**
 * The process ID of the running ENDLESS command, which ends with the test even when no stop ends it. A start that ends
 * without the command fails the test with its reason.
 */
async function endlessBuild({ at, owner }, operation, processes) {
  const build = await onceShown(at('.'), async () => {
    const value = await operation();
    const pid = await numberIn(at('build.txt'));
    assert.ok(pid || value?.state !== 'failed', value?.message);
    return pid;
  });
  ownStart(owner, build, processes);
  return build;
}

// @test-kind tooling: the build fixture may outlive its assertion, but a reused PID belongs to another test.
test('preview cleanup keeps the build identity from before the stop', async (t) => {
  const pid = 123456789;
  const { at } = await workspace(t, { 'build.txt': String(pid) });
  const cleanups = [],
    requests = [];
  let identity = 'fixture';
  t.mock.method(process, 'kill', (id, signal) => {
    if (signal !== 0) requests.push({ pid: id, process: identity });
    return true;
  });
  const owner = { add: (close) => cleanups.push(close) };
  await endlessBuild({ at, owner }, () => null, {
    identify: () => identity,
    end: (record) => requests.push(record),
  });
  identity = 'later test';
  for (const close of cleanups) await close();
  assert.deepEqual(requests, [{ pid, process: 'fixture' }]);
});

/** A setup server: its status, its preview operation, requests for one, and the Run it step that its page shows. */
async function setupPage({ directory, owner }, options) {
  const server = await startSetupServer({ directory, processEnv: {}, ...options });
  owner.add(() => server.close());
  const state = await (await fetch(new URL('api/status', server.url))).json();
  const operation = async () => (await (await fetch(new URL('api/preview', server.url))).json()).operation;
  return {
    operation,
    post: (body) =>
      fetch(new URL('api/preview', server.url), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: new URL(server.url).origin,
          'X-Paqvilo-Setup-CSRF': state.csrf,
        },
        body: JSON.stringify(body),
      }),
    async shown(id) {
      const html = runStep({ state, esc: String, target: targetOf(state, id), operation: await operation() });
      return Array.from(html.matchAll(/>([^<>]+)</g), ([, text]) => text);
    },
  };
}
/** The operation of the workspace once it can be cancelled: its runner has recorded itself. */
const cancellable = ({ directory }, operation) =>
  onceShown(directory, async () => {
    const value = await operation();
    return value?.cancellable && value;
  });
/** The operation once it no longer runs. */
const settled = (operation) =>
  until(async () => {
    const value = await operation();
    return value && value.state !== 'running' && value;
  });

/** Runs `code` first in each operation runner that this test starts, and in no other process. */
async function inRunner({ at, owner }, code) {
  await fs.writeFile(
    at('in-runner.mjs'),
    `import fs from 'node:fs';
import child_process from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
if (/preview-runner/.test(process.argv[1] ?? '')) {
  ${code}
}
`,
  );
  const options = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `${options ?? ''} --import=${pathToFileURL(at('in-runner.mjs'))}`.trim();
  owner.add(() => {
    if (options === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = options;
  });
}
const operationOf = ({ file, configuration }, action) =>
  runPreviewOperation({ kind: 'catalogue', file, site: 'api', action, configuration });

test('a runner that fails to launch leaves the prior operation intact and releases its lock', async (t) => {
  const { at, file } = await workspace(t, { [CONFIG]: `sites:\n  api:\n${site()}` });
  const target = at('.paqvilo/setup/preview-operation.json');
  const previous = JSON.stringify({ action: 'stop', site: 'api', state: 'done', at: new Date().toISOString() });
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, previous);
  const executable = process.execPath;
  try {
    process.execPath = at('missing-node.exe');
    await assert.rejects(runPreviewOperation({ kind: 'catalogue', file, site: 'api', action: 'start' }), {
      code: 'ENOENT',
    });
  } finally {
    process.execPath = executable;
  }
  assert.equal(await fs.readFile(target, 'utf8'), previous);
  assert.deepEqual(await fs.readdir(path.dirname(target)), [path.basename(target)]);
});

test('a start can be ended although its runner was faster than the setup process', async (t) => {
  const work = await workspace(t, { [CONFIG]: `sites:\n  api:\n${site(PRE_START)}`, 'build.mjs': ENDLESS });
  const target = work.at('.paqvilo/setup/preview-operation.json');
  await inRunner(
    work,
    `const stdin = Object.getOwnPropertyDescriptor(process, 'stdin');
  Object.defineProperty(process, 'stdin', {
    ...stdin,
    get() {
      fs.writeFileSync(${JSON.stringify(work.at('waits'))}, '');
      return stdin.get.call(this);
    },
  });`,
  );
  // The setup process is held before its first record until the runner has recorded itself or waits for that record.
  const { rename } = fs;
  const recordedItself = () =>
    fs.readFile(target, 'utf8').then(
      (text) => Boolean(JSON.parse(text).process),
      () => false,
    );
  let held = false;
  fs.rename = async (from, to) => {
    if (to === target) {
      held = true;
      await onceShown(work.directory, async () => (await recordedItself()) || fsSync.existsSync(work.at('waits')));
    }
    return rename(from, to);
  };
  try {
    await operationOf(work, 'start');
  } finally {
    fs.rename = rename;
  }
  assert.ok(held, 'the setup process was held before its record');
  const operation = () => previewOperation(work.file, work.configuration);
  const build = await endlessBuild(work, operation);
  const running = await operation();
  ownStart(work.owner, running.pid);
  assert.equal(running.cancellable, true, 'the runner is recorded with its identity');
  await operationOf(work, 'stop');
  const ended = await settled(operation);
  assert.deepEqual([ended.action, ended.state], ['stop', 'done'], ended.message);
  assert.deepEqual([running.pid, build].filter(isAlive), []);
});

test(
  'a stop also ends the command that a start began while the stop listed its processes',
  { skip: process.platform === 'win32' && 'Windows ends the tree of the runner by itself' },
  async (t) => {
    const work = await workspace(t, { [CONFIG]: `sites:\n  api:\n${site(PRE_START)}`, 'build.mjs': ENDLESS });
    const [held, listed, began] = ['held', 'listed', 'began'].map((name) => JSON.stringify(work.at(name)));
    // The runner of the start is held before its command until the runner of the stop has read the process list, and the
    // stop goes on with that list once the command runs.
    await inRunner(
      work,
      `const { processIdentity } = await import(${JSON.stringify(new URL('../lense/process-identity.mjs', import.meta.url).href)});
  const { spawn, execFile } = child_process, { readdirSync } = fs;
  const until = (file) => { while (!fs.existsSync(file)) pause(); };
  const commandBegins = () => {
    if (fs.existsSync(${listed})) return;
    fs.writeFileSync(${listed}, '');
    until(${began});
  };
  if (process.argv[3] === 'start')
    child_process.spawn = (...args) => {
      fs.writeFileSync(${held}, '');
      until(${listed});
      const child = spawn(...args);
      const record = { pid: child.pid, process: processIdentity(child.pid) };
      fs.writeFileSync(${began} + '.tmp', JSON.stringify(record));
      fs.renameSync(${began} + '.tmp', ${began});
      return child;
    };
  else {
    fs.readdirSync = (folder, ...rest) => {
      const names = readdirSync(folder, ...rest);
      if (folder === '/proc') commandBegins();
      return names;
    };
    child_process.execFile = (file, args, options, done) =>
      execFile(file, args, options, (...answer) => {
        if (file === 'ps' && args.includes('-A')) commandBegins();
        done(...answer);
      });
  }
  syncBuiltinESMExports();`,
    );
    const operation = () => previewOperation(work.file, work.configuration);
    await operationOf(work, 'start');
    await onceShown(work.directory, () => fsSync.existsSync(work.at('held')));
    const { pid } = await cancellable(work, operation);
    await operationOf(work, 'stop');
    const record = await onceShown(work.directory, () =>
      fs.readFile(work.at('began'), 'utf8').then(JSON.parse, () => null),
    );
    const command = record.pid;
    work.owner.add(() => endStart(record));
    const ended = await settled(operation);
    assert.deepEqual([ended.action, ended.state], ['stop', 'done'], ended.message);
    assert.deepEqual([pid, command].filter(isAlive), [], 'the runner and its command have ended');
  },
);

test('a start that still builds is ended by a stop of its site, with the command it runs', async (t) => {
  const work = await workspace(t, {
    [CONFIG]: `defaultSite: api\nsites:\n  api:\n${site(PRE_START)}  other:\n${site()}`,
    'build.mjs': ENDLESS,
  });
  const { operation, post } = await setupPage(work);
  assert.equal((await post({ action: 'start', site: 'api' })).status, 202);
  const build = await endlessBuild(work, operation);
  const running = await cancellable(work, operation);
  for (const key of ['identity', 'revision', 'process']) assert.equal(Object.hasOwn(running, key), false, key);
  assert.equal((await post({ action: 'stop', site: 'other' })).status, 409, 'another site waits');
  assert.equal((await post({ action: 'start', site: 'api' })).status, 409, 'a second start waits');
  assert.equal((await post({ action: 'stop', site: 'api' })).status, 202);
  const ended = await settled(operation);
  assert.deepEqual([ended.action, ended.state], ['stop', 'done'], ended.message);
  assert.equal(isAlive(build), false, 'the preStart command has ended');
  assert.equal(isAlive(running.pid), false, 'the runner of the start has ended');
  assert.equal((await post({ action: 'stop', site: 'other' })).status, 202, 'the next operation may run');
  assert.equal((await settled(operation)).state, 'done');
});

test('setup of another project file in the folder names a running start and leaves it alone', async (t) => {
  const project = { version: 2, portals: [{ path: 'portal' }], solutions: [] };
  const work = await workspace(t, {
    'a.project.json': JSON.stringify({ ...project, preStart: [['node', 'build.mjs']] }),
    'b.project.json': JSON.stringify(project),
    'build.mjs': ENDLESS,
  });
  const a = await setupPage(work, { project: 'a.project.json' });
  const b = await setupPage(work, { project: 'b.project.json' });
  assert.equal((await a.post({ action: 'start' })).status, 202);
  const build = await endlessBuild(work, a.operation);
  const { pid } = await cancellable(work, a.operation);
  assert.deepEqual(await a.shown(), ['Starting the preview… this can take a minute.', 'Cancel start']);
  assert.deepEqual(await b.shown(), ['Starting the preview of a.project.json… this can take a minute.']);
  const waiting = await b.operation();
  assert.deepEqual([waiting.pid, waiting.configuration, waiting.cancellable], [pid, 'a.project.json', false]);
  for (const action of ['stop', 'start', 'restart']) assert.equal((await b.post({ action })).status, 409, action);
  assert.ok([pid, build].every(isAlive), 'the start of the other project goes on');
  assert.equal((await a.post({ action: 'stop' })).status, 202);
  const ended = await settled(a.operation);
  assert.deepEqual([ended.action, ended.state], ['stop', 'done'], ended.message);
  assert.deepEqual([pid, build].filter(isAlive), []);
  assert.equal(await b.operation(), null, 'a finished operation is shown only for its own file');
});

test('setup of a catalogue names the start of another site, and only its own site ends it', async (t) => {
  const work = await workspace(t, { [CONFIG]: `sites:\n  alpha:\n${site()}  beta:\n${site()}` });
  const page = await setupPage(work);
  // This process has the PID of the record, but not its identity: the runner has ended, so a stop ends nothing here.
  const running = {
    site: 'alpha',
    state: 'running',
    pid: process.pid,
    process: OTHER_PROCESS,
    began: new Date().toISOString(),
    at: new Date().toISOString(),
  };
  // A record of an earlier version names no file.
  for (const configuration of [undefined, CONFIG]) {
    await recorded(work, { ...running, configuration });
    assert.deepEqual(await page.shown('alpha'), ['Starting the preview… this can take a minute.', 'Cancel start']);
    assert.deepEqual(await page.shown('beta'), ['Starting the preview of alpha… this can take a minute.']);
    assert.equal((await page.post({ action: 'stop', site: 'beta' })).status, 409);
    assert.equal((await page.operation()).state, 'running');
    assert.equal((await page.post({ action: 'stop', site: 'alpha' })).status, 202);
    const ended = await settled(page.operation);
    assert.deepEqual([ended.site, ended.action, ended.state], ['alpha', 'stop', 'done'], ended.message);
  }
  await recorded(work, { ...running, configuration: 'other.config.yml' });
  assert.deepEqual(await page.shown('alpha'), [
    'Starting the preview of alpha in other.config.yml… this can take a minute.',
  ]);
});

test('of two operations requested at once only one begins', async (t) => {
  const { file, configuration } = await workspace(t, { [CONFIG]: `sites:\n  api:\n${site()}` });
  const stop = () => runPreviewOperation({ kind: 'catalogue', file, site: 'api', action: 'stop', configuration });
  const [first, second] = await Promise.allSettled([stop(), stop()]);
  assert.equal(first.value?.state, 'running');
  assert.equal(second.reason?.status, 409);
  const ended = await settled(() => previewOperation(file, configuration));
  assert.deepEqual([ended.state, ended.pid], ['done', first.value.pid], ended.message);
});

test('a start that finishes while a stop ends it leaves the record of the stop alone', async (t) => {
  const work = await workspace(t, {
    [CONFIG]: `sites:\n  api:\n${site()}`,
    'command.mjs': `import fs from 'node:fs';
setInterval(() => {
  if (fs.existsSync('command.mjs') && !fs.existsSync('finish')) return;
  console.log('{"ok":true}');
  process.exit();
}, 10);
`,
  });
  const [command, go] = ['command.mjs', 'go'].map((name) => JSON.stringify(work.at(name)));
  // The command of the start ends when the test says so, and the runner of the stop is held before its first record.
  await inRunner(
    work,
    `const { spawn } = child_process, { writeFile } = fs.promises;
  if (process.argv[3] === 'start')
    child_process.spawn = (node, args, options) => spawn(node, [${command}], options);
  else
    fs.promises.writeFile = (...args) => {
      while (fs.existsSync(${command}) && !fs.existsSync(${go})) pause();
      return writeFile(...args);
    };
  syncBuiltinESMExports();`,
  );
  const operation = () => previewOperation(work.file, work.configuration);
  await operationOf(work, 'start');
  const { pid } = await cancellable(work, operation);
  await operationOf(work, 'stop');
  await fs.writeFile(work.at('finish'), '');
  await until(() => !isAlive(pid));
  const running = await operation();
  assert.deepEqual([running.action, running.state], ['stop', 'running']);
  await assert.rejects(operationOf(work, 'start'), { status: 409 });
  await fs.writeFile(work.at('go'), '');
  const ended = await settled(operation);
  assert.deepEqual([ended.action, ended.state], ['stop', 'done'], ended.message);
});

/**
 * Another setup process that requests a stop. It is held where it has found no running operation, until `go` exists or
 * its folder is gone. `answer`: what the request gave, as text.
 */
async function otherSetupProcess({ at, owner, file }) {
  await fs.writeFile(
    at('other.mjs'),
    `import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { runPreviewOperation } from ${JSON.stringify(new URL('../lense/setup/preview.mjs', import.meta.url).href)};
const identity = async () => {
  fs.writeFileSync('held', '');
  while (fs.existsSync('held') && !fs.existsSync('go')) await delay(10);
  return null;
};
const request = { kind: 'catalogue', file: ${JSON.stringify(file)}, site: 'api', action: 'stop' };
const { state, status, message } = await runPreviewOperation({
  ...request,
  configuration: { identity, revision: async () => null },
}).catch((error) => error);
console.log(state ?? \`\${status} \${message}\`);
`,
  );
  const child = spawn(process.execPath, [at('other.mjs')], { cwd: at('.'), stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = once(child, 'close');
  owner.add(async () => {
    child.kill('SIGKILL');
    await closed;
  });
  let answer = '';
  child.stdout.setEncoding('utf8').on('data', (text) => (answer += text));
  await whenFilesShow([at('.')], () => fsSync.existsSync(at('held')), child);
  assert.equal(child.exitCode, null, answer);
  return { child, closed, answer: () => closed.then(() => answer.trim()) };
}

test('of two setup processes on one folder that get a request at once only one begins its operation', async (t) => {
  const work = await workspace(t, { [CONFIG]: `sites:\n  api:\n${site()}` });
  const other = await otherSetupProcess(work);
  await assert.rejects(operationOf(work, 'stop'), {
    status: 409,
    message: /^Another preview operation is beginning\. Retry shortly/,
  });
  await fs.writeFile(work.at('go'), '');
  assert.equal(await other.answer(), 'running');
  const ended = await settled(() => previewOperation(work.file, work.configuration));
  assert.deepEqual([ended.action, ended.state], ['stop', 'done'], ended.message);
});

test('what a killed setup process or runner left never blocks the next operation, and goes with it', async (t) => {
  const work = await workspace(t, { [CONFIG]: `sites:\n  api:\n${site()}` });
  const target = work.at('.paqvilo/setup/preview-operation.json');
  const next = async () => {
    await fs.writeFile(`${target}.6d1f4a52-0c1e-4b7e-9a53-1f0c2b7d9e11.tmp`, '{"action":');
    await operationOf(work, 'stop');
    const ended = await settled(() => previewOperation(work.file, work.configuration));
    assert.deepEqual([ended.action, ended.state], ['stop', 'done'], ended.message);
    assert.deepEqual(await fs.readdir(path.dirname(target)), [path.basename(target)]);
  };
  const { child, closed } = await otherSetupProcess(work);
  child.kill('SIGKILL');
  await closed;
  assert.equal(JSON.parse(await fs.readFile(`${target}.lock`, 'utf8')).pid, child.pid);
  await next();
  // Another program has the PID of the ended process now: it started after the lock was taken.
  const reused = { pid: process.pid, at: 0, ticks: '1', host: lockHost() };
  await fs.writeFile(`${target}.lock`, JSON.stringify(reused));
  await next();
});

test('an operation whose record is half written is still running, and no other one begins', async (t) => {
  const work = await workspace(t, { [CONFIG]: `sites:\n  api:\n${site()}` });
  const [target, half, whole] = ['.paqvilo/setup/preview-operation.json', 'half', 'whole'].map(work.at);
  work.owner.add(() => fs.writeFile(whole, ''));
  // The runner is held in the middle of its first record, whichever file it writes it to, at most as long as this folder
  // exists.
  await inRunner(
    work,
    `const { writeFileSync } = fs;
  const inTwoParts = (file, text, ...rest) => {
    if (String(file).startsWith(${JSON.stringify(target)}) && !fs.existsSync(${JSON.stringify(half)})) {
      writeFileSync(file, text.slice(0, text.length / 2));
      writeFileSync(${JSON.stringify(half)}, '');
      while (fs.existsSync(${JSON.stringify(half)}) && !fs.existsSync(${JSON.stringify(whole)})) pause();
      fs.rmSync(file);
    }
    return writeFileSync(file, text, ...rest);
  };
  fs.writeFileSync = inTwoParts;
  fs.promises.writeFile = async (...args) => inTwoParts(...args);
  syncBuiltinESMExports();`,
  );
  await operationOf(work, 'stop');
  await onceShown(work.directory, () => fsSync.existsSync(half));
  const operation = () => previewOperation(work.file, work.configuration);
  const running = await operation();
  assert.deepEqual([running?.action, running?.state], ['stop', 'running']);
  await assert.rejects(operationOf(work, 'start'), { status: 409 });
  await fs.writeFile(whole, '');
  const ended = await settled(operation);
  assert.deepEqual([ended.action, ended.state], ['stop', 'done'], ended.message);
  assert.deepEqual(await fs.readdir(path.dirname(target)), [path.basename(target)], 'nothing else is left');
});

test('a record that Windows refuses to open while it is replaced is read again', async (t) => {
  const work = await workspace(t, { [CONFIG]: `sites:\n  api:\n${site()}` });
  await recorded(work);
  const { readFile } = fs;
  const refusals = ['EPERM', 'EBUSY', 'EACCES'];
  fs.readFile = async (file, ...rest) => {
    const code = file === work.at('.paqvilo/setup/preview-operation.json') && refusals.shift();
    if (code) throw Object.assign(new Error(code), { code });
    return readFile(file, ...rest);
  };
  t.after(() => {
    fs.readFile = readFile;
  });
  const operation = await previewOperation(work.file, work.configuration, { platform: 'win32' });
  assert.deepEqual([operation?.state, refusals], ['done', []]);
});

test('a start may take longer than the limit of a stop', async (t) => {
  const { at, file, configuration, owner } = await workspace(t, {
    [CONFIG]: `sites:\n  api:\n${site(PRE_START)}`,
    // Ends once the runner has noted that the limit of a stop is over for the command it started, or with the workspace.
    'build.mjs':
      "import fs from 'node:fs';\nwhile (!fs.existsSync('limit-over.txt') && fs.existsSync('build.mjs')) await new Promise((resolve) => setTimeout(resolve, 10));\nprocess.stderr.write('Invented build error\\n');\nprocess.exit(3);\n",
  });
  // Three minutes pass in a millisecond for the runner alone. It notes that they are over with a later timer of its
  // own, set after the command started: a limit on that command would have ended it before the build reads the note.
  await inRunner(
    { at, owner },
    `const real = globalThis.setTimeout, { spawn } = child_process;
  globalThis.setTimeout = (run, ms, ...rest) => real(run, ms === 180_000 ? 1 : ms, ...rest);
  child_process.spawn = (...args) => {
    const child = spawn(...args);
    real(() => fs.writeFileSync(${JSON.stringify(at('limit-over.txt'))}, ''), 50);
    return child;
  };
  syncBuiltinESMExports();`,
  );
  await runPreviewOperation({ kind: 'catalogue', file, site: 'api', action: 'start', configuration });
  const failed = await settled(() => previewOperation(file, configuration));
  assert.equal(failed.state, 'failed');
  assert.match(failed.message, /preStart.*\b3\b/s, 'the command ended by itself');
  assert.doesNotMatch(failed.message, /has not stopped yet|"type"/);
});

test('a preview command that exited does not wait for another process to close its output', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: t.mock.fn(),
  });
  const answer = runCommand([], { spawnChild: () => child, limitMs: 1000 });
  child.stdout.write('ready');
  child.stderr.write('starting');
  child.emit('exit', 0, null);
  t.mock.timers.tick(1001);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(child.kill.mock.callCount(), 0);
  assert.ok(child.stdout.destroyed && child.stderr.destroyed);
  child.emit('close', 0, null);
  assert.deepEqual(await answer, { status: 0, signal: null, stdout: 'ready', stderr: 'starting' });
});

test('the reason of a failed command is its error, its limit or its last line, never a progress record', async () => {
  const progress = JSON.stringify({ type: 'startup', status: 'waiting', phase: 'preStart' });
  const result = (more) => ({ status: 1, signal: null, stdout: '', stderr: '', ...more });
  const reported = JSON.stringify({ ok: false, errors: [{ message: 'Port 8787 is in use.' }] });
  assert.equal(failureReason('start', result({ stdout: reported, stderr: progress })), 'Port 8787 is in use.');
  assert.equal(failureReason('start', result({ stderr: `Cannot read x.yml\r\n${progress}\r\n` })), 'Cannot read x.yml');
  assert.equal(
    failureReason('start', result({ stderr: progress })),
    'paqvilo mirage start failed in the phase "preStart".',
  );
  const url = 'http://127.0.0.1:8787';
  assert.equal(commandReport(result({ stdout: JSON.stringify({ ok: true, url }), stderr: progress })).url, url);
  assert.match(failureReason('start', result({ status: null, signal: 'SIGKILL' })), /was ended \(SIGKILL\)/);
  const node = (code, options) => runCommand(['-e', code], { cwd: os.tmpdir(), ...options });
  const limited = await node('setInterval(() => {}, 1000)', { limitMs: 100 });
  assert.equal(limited.limitMs, 100);
  // `mirage stop` handles SIGTERM and SIGINT by ending the runtime it waits for.
  const handled =
    "for (const name of ['SIGTERM', 'SIGINT']) process.on(name, () => process.stdout.write('ended the runtime', () => process.exit(0)));";
  const waiting = await node(`${handled} setInterval(() => {}, 1000)`, { limitMs: 1500 });
  assert.deepEqual([waiting.limitMs, waiting.status === 0, waiting.stdout], [1500, false, '']);
  const loud = await node("process.stdout.write('x'.repeat(20 * 1024 * 1024) + 'end')");
  assert.equal(loud.status, 0, 'much output does not end the command');
  assert.ok(loud.stdout.endsWith('end'));
});

test('a stop that takes too long ends the wait with a readable reason, not the preview', async () => {
  const limited = {
    status: null,
    signal: 'SIGTERM',
    limitMs: 180_000,
    stdout: '',
    stderr: 'Waiting for the runtime\n',
  };
  assert.equal(
    failureReason('stop', limited),
    'The preview has not stopped yet: it is still finishing its work. Check its status again in a moment.',
  );
  const file = path.resolve(CONFIG);
  const identity = { env: 'test', scope: { configFile: file, siteName: 'sample' } };
  const startedAt = new Date().toISOString();
  const stops = [];
  const lifecycle = {
    miragePaths: () => ({}),
    ownedSessions: async () => [{ pid: 4321, url: 'http://127.0.0.1:8787', identity, startedAt }],
    stopOwnedSessions(options) {
      stops.push(options);
      return new Promise(() => {});
    },
  };
  const stop = (selected) =>
    stopSelectedPreview({ env: 'test', ...selected }, { file, site: 'sample', limit: Promise.resolve(), lifecycle });
  await assert.rejects(stop({ pid: 4321, port: '8787' }), /has not stopped yet/);
  await assert.rejects(stop({ since: startedAt }), /has not stopped yet/, 'what an ended start left running');
  const asked = { paths: {}, pids: [4321] };
  assert.deepEqual(stops, [asked, asked], 'an aborted stop would end the preview while it saves');
  await assert.rejects(stop({ pid: 4321, port: '8788' }), /The selected preview changed/);
  await stop({ since: new Date(Date.parse(startedAt) + 1).toISOString() });
  assert.equal(stops.length, 2, 'a preview started before the ended start stays');
});

test('an operation whose runner died is failed, also when Windows gave its PID to another program', async (t) => {
  const work = await workspace(t, {});
  const written = Date.now() - 3_600_000;
  // The shared answer is remembered per PID and record time, so each case has a record of its own.
  const shown = async (index, startTimeOf, platform = 'win32') => {
    await recorded(work, { state: 'running', pid: process.pid, at: new Date(written + index).toISOString() });
    return (await previewOperation(work.file, null, { platform, startTimeOf })).state;
  };
  assert.equal(await shown(1, async () => written - 5_000), 'running', 'the runner itself');
  assert.equal(await shown(2, async () => null), 'running', 'an unreadable start time proves nothing');
  assert.equal(await shown(3, async () => written + 60_000), 'failed', 'a later program has the PID');
  assert.equal(await shown(4, async () => written + 60_000, 'linux'), 'running');
});

test(
  'a system process with the PID of an ended runner is not the runner',
  { skip: process.platform !== 'win32' && 'only Windows refuses a signal to PID 4, its System process' },
  async (t) => {
    const work = await workspace(t, {});
    const read = await recorded(work, { action: 'stop', state: 'running', step: 'stop', pid: 4 });
    assert.equal((await read()).state, 'failed');
  },
);

test('a page that polls asks Windows once whether an ended runner lost its PID', async (t) => {
  const work = await workspace(t, {});
  const written = Date.now() - 7_200_000;
  await recorded(work, { state: 'running', pid: process.pid, at: new Date(written).toISOString() });
  let asked = 0;
  const startTimeOf = async () => {
    asked += 1;
    return written + 60_000;
  };
  for (let poll = 0; poll < 3; poll += 1)
    assert.equal((await previewOperation(work.file, null, { platform: 'win32', startTimeOf })).state, 'failed');
  assert.equal(asked, 1);
});

test('a runner that records its end while its process is asked about has ended, not failed', async (t) => {
  const work = await workspace(t, {});
  const written = Date.now() - 10_800_000;
  const stop = { action: 'stop', step: 'stop', pid: process.pid };
  await recorded(work, { ...stop, state: 'running', at: new Date(written).toISOString() });
  let asked = 0;
  // The runner writes its last record and ends after its running record was read: when its process is looked at, it is
  // gone, and here another program already has its PID.
  const startTimeOf = async () => {
    asked += 1;
    await recorded(work, { ...stop, state: 'done', at: new Date(written + 1_000).toISOString() });
    return written + 60_000;
  };
  const shown = await previewOperation(work.file, null, { platform: 'win32', startTimeOf });
  assert.deepEqual([shown.action, shown.state, shown.message], ['stop', 'done', undefined]);
  assert.equal(asked, 1);
  // A runner that is gone and left its running record did fail.
  await recorded(work, { ...stop, state: 'running', at: new Date(written + 2_000).toISOString() });
  const left = await previewOperation(work.file, null, {
    platform: 'win32',
    startTimeOf: async () => written + 60_000,
  });
  assert.deepEqual([left.state, left.message], ['failed', 'The preview operation stopped unexpectedly.']);
});

test('a stop ends only the recorded runner of a start, and never another stop', async (t) => {
  const work = await workspace(t, { [CONFIG]: `sites:\n  api:\n${site()}` });
  const stop = (more) =>
    runPreviewOperation({
      kind: 'catalogue',
      file: work.file,
      site: 'api',
      action: 'stop',
      configuration: work.configuration,
      ...more,
    });
  const running = { action: 'restart', state: 'running', pid: process.pid, process: OTHER_PROCESS };
  let read = await recorded(work, { ...running, step: 'stop' });
  await assert.rejects(stop(), { status: 409 });
  assert.equal((await read()).state, 'running', 'the stop goes on');
  read = await recorded(work, { ...running, process: null });
  assert.equal((await read()).cancellable, false, 'no identity');
  await assert.rejects(stop(), { status: 409 });
  await recorded(work, { state: 'done' });
  await assert.rejects(stop({ selection: { env: 'test', profile: 'default' } }), {
    status: 409,
    message: 'The start has just finished. Refresh, then stop the preview.',
  });
  // This process has the PID, but not the identity: the runner has ended, and nothing is ended here.
  await endStart({ pid: process.pid, process: OTHER_PROCESS });
  await assert.rejects(
    endStart({ pid: process.pid, process: null }),
    new RegExp(`could not be ended\\. End process ${process.pid} yourself`),
  );
});

test('a record whose PID no runner can have ends nothing, and names no process to end by hand', async () => {
  // The identity that every PID answers with is the recorded one: only the PID keeps a tree from being ended.
  const identity = 'an identity no process has';
  const asked = [];
  const system = (platform) => ({
    platform,
    identityOf: async (pid) => {
      asked.push(['identity', pid]);
      return identity;
    },
    alive: (pid) => {
      asked.push(['alive', pid]);
      return true;
    },
    endTree: async (pid) => {
      asked.push(['tree', pid]);
    },
    endWindowsTree: async (pid) => {
      asked.push(['windows tree', pid]);
      return 'ended';
    },
  });
  for (const platform of ['linux', 'darwin', 'win32'])
    for (const pid of [1, 0, -1, -4321, 1.5, '4321', Number.NaN, 2 ** 53, null, undefined, {}]) {
      const ending = endStart({ pid, process: identity }, system(platform));
      await assert.rejects(
        ending,
        (error) => {
          assert.match(error.message, /names no process that can be ended, so nothing was ended/);
          assert.doesNotMatch(error.message, /End process/);
          return true;
        },
        `${platform} ${String(pid)}`,
      );
    }
  assert.deepEqual(asked, [], 'neither an identity is read nor a tree ended');
  // A PID a runner can have is ended as before, on either kind of system.
  await endStart({ pid: 4321, process: identity }, system('linux'));
  await endStart({ pid: 4321, process: identity }, system('win32'));
  assert.deepEqual(asked, [
    ['identity', 4321],
    ['tree', 4321],
    ['windows tree', 4321],
  ]);
});

/** Records an operation as its runner leaves it, by default one that has ended, and returns a read of it. */
async function recorded(work, more) {
  const record = {
    identity: await work.configuration.identity('api').catch(() => null),
    revision: await work.configuration.revision(),
    action: 'start',
    site: 'api',
    state: 'done',
    step: 'start',
    at: new Date(Date.now() + 60_000).toISOString(),
    ...more,
  };
  await fs.mkdir(work.at('.paqvilo/setup'), { recursive: true });
  await fs.writeFile(work.at('.paqvilo/setup/preview-operation.json'), JSON.stringify(record));
  return () => previewOperation(work.file, work.configuration);
}
const LINKED = {
  [CONFIG]: 'sites:\n  api:\n    mirage: { port: 0, runtime: { kind: dataverse-api }, project: ./api.yml }\n',
  'api.yml': 'version: 2\nruntime: { kind: dataverse-api }\n',
};

test('settings saved to any layer after a start ask for a restart, and other edits do not', async (t) => {
  const work = await workspace(t, LINKED);
  const read = await recorded(work);
  assert.equal((await read()).settingsChanged, false);
  await fs.appendFile(work.file, '# a note\n');
  assert.equal((await read()).settingsChanged, false, 'a comment changes nothing that runs');
  for (const [name, text] of [
    ['paqvilo.config.local.yml', 'sites: { api: { mirage: { personaContexts: { maxInstances: 2 } } } }\n'],
    ['api.yml', LINKED['api.yml'] + 'lcid: 1031\n'],
  ]) {
    const again = await recorded(work);
    await fs.writeFile(work.at(name), text);
    assert.equal((await again()).settingsChanged, true, name);
  }
});

test('a failed start is forgotten once any layer of the configuration changed', async (t) => {
  const work = await workspace(t, LINKED);
  const read = await recorded(work, { state: 'failed', message: 'Port 8787 is in use.' });
  assert.equal((await read()).message, 'Port 8787 is in use.');
  await fs.writeFile(work.at('paqvilo.config.local.yml'), 'sites: { api: { mirage: { port: 0 } } }\n');
  assert.equal(await read(), null);
});

test('an operation of another configuration in the same folder is waited for and otherwise left out', async (t) => {
  const work = await workspace(t, { ...LINKED, 'other.yml': LINKED[CONFIG] });
  const store = new SetupStore({ directory: work.directory, config: 'other.yml', processEnv: {} });
  const configuration = {
    identity: (id) => store.runtimeIdentity(id),
    revision: async () => (await store.files()).revision,
  };
  const other = () => previewOperation(work.at('other.yml'), configuration);
  const own = await recorded(work, { configuration: CONFIG });
  assert.equal((await own()).settingsChanged, false);
  assert.equal(await other(), null);
  await recorded(work, { configuration: CONFIG, state: 'failed', message: 'Port 8787 is in use.' });
  assert.equal(await other(), null);
  await recorded(work, { configuration: CONFIG, state: 'running', pid: process.pid, process: 'token:0' });
  assert.equal((await own()).cancellable, true);
  const waiting = await other();
  assert.deepEqual([waiting.state, waiting.configuration, waiting.cancellable], ['running', CONFIG, false]);
  await assert.rejects(
    runPreviewOperation({ kind: 'catalogue', file: work.at('other.yml'), site: 'api', action: 'stop', configuration }),
    { status: 409 },
  );
});

test('Quick setup offers to cancel the start of its own project only', () => {
  const target = { id: 'api', parts: {} };
  const step = (operation) =>
    runStep({
      state: {},
      esc: String,
      target,
      operation: { state: 'running', step: 'start', site: 'api', ...operation },
    });
  assert.match(step({ cancellable: true }), /data-preview="stop">Cancel start</);
  for (const operation of [{ cancellable: false }, { cancellable: true, site: 'other' }])
    assert.doesNotMatch(step(operation), /data-preview/);
});
