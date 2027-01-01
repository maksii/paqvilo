// @test-kind tooling: test-harness workspace reaper never leaves Mirage runtimes behind
// The stop-scope workspace never leaves a runtime behind: not when a test fails or times out while
// a CLI is still starting one, and not when the test process itself ends abruptly.
import { START_CHANNEL_ENV, startChannelReporter } from '../lense/start-channel.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  codeAppInterrupt,
  endSessionOnRuntimeExit,
  isAlive,
  miragePaths,
  processIdentity,
  start,
  stopDevelopmentSession,
  stopOwnedSessions,
  stopStarted,
  updateOwnedSessions,
} from '../lense/commands/mirage.mjs';
import { newStartIdentity, recordedIdentityNow, startTokenOf } from '../lense/process-identity.mjs';
import { guardShutdownSignals } from '../lense/signal-forwarding.mjs';
import { workspace, cli, stopped } from './mirage-stop-workspace.mjs';
import { processesNaming, stopRecordedRuntimes, trackedCliEnded } from './mirage-reaper.mjs';
import { captureConsoleOutput, readyRuntime } from './helpers/mirage-session-doubles.mjs';
import { listenerBehindOpenHandles, portBinding } from './helpers/mirage-runtimes.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';
import { isRunning } from './helpers/process-state.mjs';

const standalone = (directory) => [
  'mirage',
  'start',
  '--runtime',
  'model-driven',
  '--state',
  path.join(directory, 'standalone.json'),
  '--port',
  '0',
  '--simulation',
  'dry-run',
  '--json',
];

// @test-kind tooling: a closed CLI stays ended when its PID is reused
test('a closed CLI stays ended when its PID is reused', () => {
  const occupied = () => true;
  assert.equal(trackedCliEnded(1234, true, occupied), true);
  assert.equal(trackedCliEnded(1234, false, occupied), false);
  assert.equal(
    trackedCliEnded(1234, false, () => false),
    true,
  );
});

// @test-kind tooling: workspace cleanup on a failed or timed-out test ends a CLI still starting and the runtime it launched
// Hang guard only: it runs real CLI commands and the runtimes they start; on a loaded slow host that is slow, not hung.
test(
  'workspace cleanup on a failed or timed-out test ends a CLI still starting and the runtime it launched',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const work = await workspace(t);
    // The CLI launches and records its runtime, reports it on stdout, then blocks before answering,
    // as a CLI does when the test times out during its start.
    const formatter = pathToFileURL(fileURLToPath(new URL('../lense/stop-command.mjs', import.meta.url))).href;
    // A standalone start records its runtime under <cwd>/.paqvilo/mirage/sessions.json.
    const replacement = `import fs from 'node:fs';import path from 'node:path';export {listenerPort} from ${JSON.stringify(formatter + '?original')};function hang(){const sessions=JSON.parse(fs.readFileSync(path.join(process.cwd(),'.paqvilo','mirage','sessions.json'),'utf8')).sessions;fs.writeSync(1,JSON.stringify(sessions.map(({pid,url,processIdentity})=>({pid,url,processIdentity})))+'\\n');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0)}export {hang as mirageCommandHint,hang as mirageStopCommand};`;
    const hooks = path.join(work.directory, 'hang-after-launch.mjs');
    fs.writeFileSync(
      hooks,
      `import {registerHooks} from 'node:module';registerHooks({resolve(specifier,context,next){const result=next(specifier,context);return result.url===${JSON.stringify(formatter)}?{url:${JSON.stringify('data:text/javascript,' + encodeURIComponent(replacement))},shortCircuit:true}:result}});`,
    );
    const { child, result } = work.launchCli(standalone(work.directory), {
      NODE_OPTIONS: '--import=' + pathToFileURL(hooks).href,
    });
    const [line] = await once(readline.createInterface({ input: child.stdout }), 'line');
    // A line other than the recorded runtime is the output of a start that did not reach its hint: the failure shows that
    // line, and the CLI is not awaited, because a hung CLI never ends.
    if (!line.startsWith('[{"pid":'))
      assert.fail(`The start did not report one recorded runtime before its hint: ${line}`);
    const [session] = JSON.parse(line);
    // The identity the start recorded, not the PID alone, says whether that runtime runs: the PID of an ended process
    // is given to another program later.
    const recorded = () => recordedIdentityNow(session.pid, session.processIdentity);
    assert.equal(await recorded(), session.processIdentity, 'the hung CLI has a running runtime');
    // What the owned fixture runs after a failure or timeout.
    await work.dispose();
    assert.notEqual((await result).status, 0, 'the hung CLI was ended');
    assert.equal(child.exitCode !== null || child.signalCode !== null, true);
    assert.notEqual(await recorded(), session.processIdentity, 'its runtime was stopped');
    await stopped(session);
  },
);

// `after start`: the test process dies once its CLI has started and recorded a runtime.
// `during start`: it dies while the CLI is still starting. On Windows the CLI then dies with it (a
// libuv child joins its parent's kill-on-close job), so a runtime it launched has no record.
// @test-kind tooling: cancellation and cleanup for each authored lifecycle case
for (const moment of ['after start', 'during start'])
  // Hang guard only: it runs real CLI commands and the runtimes they start; on a loaded slow host that is slow, not hung.
  test(
    `an abruptly ended test process leaves its workspace to the reaper (${moment})`,
    { timeout: SCENARIO_HANG_GUARD_MS },
    async (t) => {
      const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-reaped-')));
      t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
      const reaper = new URL('./mirage-reaper.mjs', import.meta.url).href;
      // A stand-in test process: it starts the reaper and a tracked CLI that launches a runtime, and is
      // then killed. The reaper inherits its stdout, so the stream ends only once the reaper finished.
      const script = `import {startReaper} from ${JSON.stringify(reaper)};import {execFile} from 'node:child_process';import {once} from 'node:events';import fs from 'node:fs';const [directory,cli,args,moment]=process.argv.slice(1);const reaper=startReaper(directory);let output='';const child=execFile(process.execPath,[cli,...JSON.parse(args)],{cwd:directory,windowsHide:true},(error,stdout)=>{output=stdout});await reaper.track(child);let cliClosed=false;if(moment==='after start'){await once(child,'close');cliClosed=true;output=JSON.parse(output).pid}fs.writeSync(1,JSON.stringify({cli:child.pid,cliClosed,runtime:output||null})+'\\n');process.kill(process.pid,'SIGKILL');`;
      const stand = spawn(
        process.execPath,
        ['--input-type=module', '-e', script, directory, cli, JSON.stringify(standalone(directory)), moment],
        { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true },
      );
      let written = '';
      stand.stdout.setEncoding('utf8').on('data', (chunk) => (written += chunk));
      await once(stand.stdout, 'end');
      const [started, report] = written.trim().split('\n').map(JSON.parse);
      t.diagnostic(JSON.stringify(report));
      if (moment === 'after start') assert.equal(started.cliClosed, true, 'the CLI was observed to close');
      // Once a child closes, Windows can reuse its PID for an unrelated process. Match the unique workspace instead.
      const named = await processesNaming(directory);
      assert.equal(
        trackedCliEnded(started.cli, started.cliClosed, (pid) => named.includes(pid)),
        true,
        'the tracked CLI ended',
      );
      assert.equal(named.includes(started.cli), false, 'the reaper waited for the CLI belonging to this workspace');
      if (moment === 'after start') {
        assert.equal(typeof started.runtime, 'number', 'the CLI started a runtime');
        assert.deepEqual(report.reaped, [started.runtime], 'the reaper stopped the recorded runtime');
      }
      assert.deepEqual(report.left, []);
      for (const pid of [...report.reaped, ...report.strays])
        assert.equal(named.includes(pid), false, 'the stopped workspace process is no longer present');
      assert.deepEqual(named, [], 'no process names the workspace any longer');
      assert.equal(fs.existsSync(directory), false, 'the reaper removed the workspace');
    },
  );

// A service runs as `node service.mjs`, so its command line does not name the workspace.
const SERVICE = "import fs from 'node:fs';fs.writeFileSync('ready.txt',String(process.pid));setInterval(()=>{},1000);";
const NO_WRAPPER = process.platform === 'win32' && 'on Windows the launch wrapper ends the service with its owner';

/** Runs `script` as an owner of `service.mjs` in `directory` until it kills itself; returns its output and the service. */
async function killedOwner(t, directory, script) {
  await fsp.writeFile(path.join(directory, 'service.mjs'), SERVICE);
  const owner = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: directory,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = once(owner, 'exit');
  let output = '';
  owner.stdout.setEncoding('utf8').on('data', (chunk) => (output += chunk));
  await once(owner.stdout, 'end');
  assert.deepEqual(await exited, [null, 'SIGKILL'], 'the owner was killed');
  const pid = Number(/^service (\d+)$/m.exec(output)[1]);
  // Ended here only when the code under test left it running.
  t.after(() => {
    if (isAlive(pid)) process.kill(pid, 'SIGKILL');
  });
  return { output, pid };
}
const startService = `
import {spawn} from 'node:child_process';import fs from 'node:fs';import {setTimeout as delay} from 'node:timers/promises';
const service=(env={})=>spawn(process.execPath,['service.mjs'],{detached:true,stdio:'ignore',env:{...process.env,...env}});
const die=async(child)=>{while(!fs.existsSync('ready.txt'))await delay(20);fs.writeSync(1,'service '+child.pid+'\\n');process.kill(process.pid,'SIGKILL')};`;

// @test-kind tooling: the reaper ends a companion service whose command line does not name the workspace
test('the reaper ends a service that an abruptly ended test process had started', { skip: NO_WRAPPER }, async (t) => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-reaped-service-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const reaper = new URL('./mirage-reaper.mjs', import.meta.url).href;
  const { output, pid } = await killedOwner(
    t,
    directory,
    `import {startReaper} from ${JSON.stringify(reaper)};${startService}startReaper(${JSON.stringify(directory)});await die(service());`,
  );
  const report = JSON.parse(output.split('\n').find((line) => line.startsWith('{')));
  assert.deepEqual(report, { reaped: [], strays: [pid], left: [] });
  assert.equal(await isRunning(pid), false, 'the service was ended');
  assert.equal(fs.existsSync(directory), false, 'the reaper removed the workspace');
});

// @test-kind tooling: the workspace cleanup ends the recorded services of a killed runtime that no start recorded
test(
  'the workspace cleanup ends the recorded service of a killed foreground runtime',
  { skip: NO_WRAPPER },
  async (t) => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-recorded-service-')));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const groups = new URL('../lense/child-groups.mjs', import.meta.url).href;
    const { pid } = await killedOwner(
      t,
      directory,
      `import {childGroupRecorder} from ${JSON.stringify(groups)};${startService}const recorder=childGroupRecorder('.paqvilo',{watchdog:()=>({announce(){},watch(){},release(){}})});const launch=recorder.launch();const child=service(launch.env);recorder.add(child,'worker',launch);await die(child);`,
    );
    assert.equal(isAlive(pid), true, 'the killed owner could not end its service');
    assert.deepEqual(await stopRecordedRuntimes(directory), []);
    assert.equal(await isRunning(pid), false, 'the service was ended');
  },
);

// @test-kind tooling: a live unrelated process does not count as a workspace CLI when a PID is reused
test('a live unrelated process does not count as a workspace CLI when a PID is reused', async (t) => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-reaper-identity-')));
  const script = "process.stdout.write('ready\\n');process.stdin.resume()";
  const start = (args) =>
    spawn(process.execPath, ['-e', script, ...args], {
      stdio: ['pipe', 'pipe', 'inherit'],
      windowsHide: true,
    });
  const child = start([]),
    matching = start([directory]);
  const closed = [once(child, 'close'), once(matching, 'close')];
  t.after(async () => {
    child.stdin.end();
    matching.stdin.end();
    await Promise.all(closed);
    fs.rmSync(directory, { recursive: true, force: true });
  });
  await Promise.all([once(child.stdout, 'data'), once(matching.stdout, 'data')]);
  assert.equal(isAlive(child.pid), true);
  assert.equal(isAlive(matching.pid), true);
  const named = await processesNaming(directory);
  assert.equal(named.includes(matching.pid), true, 'a live process naming the workspace is found');
  assert.equal(named.includes(child.pid), false, 'a live unrelated process is excluded');
  assert.equal(
    trackedCliEnded(child.pid, false),
    false,
    'raw numeric liveness alone cannot prove that a reused PID belongs to the tracked CLI',
  );
  assert.equal(
    trackedCliEnded(child.pid, false, (pid) => named.includes(pid)),
    true,
    'a live unrelated process cannot revive the ended workspace CLI',
  );
  assert.equal(
    trackedCliEnded(matching.pid, false, (pid) => named.includes(pid)),
    false,
    'an actual live workspace CLI must still be reported as running',
  );
});

// @test-kind contract: a start prunes start-up logs beyond the newest 20 that no owned record names, and keeps the one a live record names
test('a start prunes start-up logs beyond the newest 20 that no owned record names, and keeps the one a live record names', async (t) => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-log-prune-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const cfg = { stateDir: directory, runtime: { kind: 'model-driven' }, siteName: 'invented' };
  const paths = miragePaths(cfg);
  await fsp.mkdir(paths.logRoot, { recursive: true });
  // Ascending start times: the last twenty are the newest.
  const seeded = Array.from(
    { length: 30 },
    (_, index) => `startup-${1000 + index}-a${String(index).padStart(3, '0')}.log`,
  );
  const referenced = 'startup-500-ffff.log';
  for (const name of [...seeded, referenced]) await fsp.writeFile(path.join(paths.logRoot, name), '');
  // The live record belongs to another state file, so the start under test is not refused for sharing one.
  const stateFile = path.join(directory, 'other.json');
  await updateOwnedSessions(paths, () => [
    {
      pid: process.pid,
      stateFile,
      log: path.join(paths.logRoot, referenced),
      identity: { stateFile, runtime: { kind: 'model-driven' } },
    },
  ]);
  let created;
  await assert.rejects(
    start(
      cfg,
      { port: '0', state: path.join(directory, 'state.json') },
      {
        paths,
        spawnRuntime() {
          throw new Error('invented spawn failure');
        },
      },
    ),
    (error) => {
      created = path.basename(/Startup log: (.+)$/.exec(error.message)[1]);
      return /invented spawn failure/.test(error.message);
    },
  );
  const remaining = (await fsp.readdir(paths.logRoot))
    .filter((name) => name !== created)
    .toSorted((a, b) => a.localeCompare(b));
  assert.deepEqual(
    remaining,
    [referenced, ...seeded.slice(10)].toSorted((a, b) => a.localeCompare(b)),
  );
});

// @test-kind contract: a stop removes the start-up log of a ready runtime that acknowledged its shutdown
test('a stop removes the start-up log of a ready runtime that acknowledged its shutdown', async (t) => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-log-stop-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const cfg = { stateDir: directory, runtime: { kind: 'model-driven' }, siteName: 'invented' };
  const paths = miragePaths(cfg);
  await fsp.mkdir(paths.logRoot, { recursive: true });
  const log = path.join(paths.logRoot, 'startup-1000-abc.log');
  await fsp.writeFile(log, '');
  // A stand-in runtime: a pid double that is alive until it acknowledges the shutdown request.
  const pid = 424242;
  const { url, alive } = await acknowledgingRuntime(t, pid);
  const stateFile = path.join(directory, 'state.json');
  await updateOwnedSessions(paths, () => [
    {
      pid,
      processIdentity: 'invented identity',
      url,
      stateFile,
      log,
      ready: true,
      identity: { stateFile, runtime: { kind: 'model-driven' } },
    },
  ]);
  const identityOf = (candidate) => (candidate === pid ? 'invented identity' : null);
  const report = await stopOwnedSessions({ paths, pids: [pid], identityOf, alive });
  assert.deepEqual(report.remaining, []);
  assert.equal(report.stopped[0].graceful, true);
  await assert.rejects(fsp.access(log), { code: 'ENOENT' });
});

// @test-kind contract: stop describes a runtime that answered at its published URL as status does, not as starting
test('a stop reports the URL of a serving runtime whose ownership record still holds the start-up placeholder', async (t) => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-placeholder-stop-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const paths = miragePaths({ stateDir: directory, runtime: { kind: 'model-driven' }, siteName: 'invented' });
  const pid = 424243;
  const { url, alive } = await acknowledgingRuntime(t, pid);
  const stateFile = path.join(directory, 'state.json');
  const discovery = path.join(paths.discoveryRoot, `session-${pid}.json`);
  await fsp.mkdir(paths.discoveryRoot, { recursive: true });
  // The runtime published its URL; its ownership record was never moved past the record written before readiness.
  await fsp.writeFile(discovery, JSON.stringify({ pid, url, stateFile }));
  await updateOwnedSessions(paths, () => [
    {
      pid,
      processIdentity: 'invented identity',
      discovery,
      url: null,
      stateFile,
      ready: false,
      identity: { stateFile, runtime: { kind: 'model-driven' } },
    },
  ]);
  const identityOf = (candidate) => (candidate === pid ? 'invented identity' : null);
  const report = await stopOwnedSessions({ paths, pids: [pid], identityOf, alive });
  assert.deepEqual(report.remaining, []);
  assert.deepEqual(
    report.stopped.map((item) => [item.pid, item.url, item.graceful, item.wasReady]),
    [[pid, url, true, true]],
  );
});

// @test-kind contract: a stop that reports a runtime stopped has released the runtime's port
test('a stop that had to end a runtime which refused its shutdown returns after the port is released', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-stop-forced-'));
  ownedFixture(t).remove(() => fsp.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  // Recorded as a start records a runtime: by its start token where one is issued, by its start time elsewhere.
  const token = newStartIdentity();
  const { child, port } = await listenerBehindOpenHandles(t, { startToken: startTokenOf(token) });
  const paths = miragePaths({ stateDir: directory });
  const identity = token ?? processIdentity(child.pid);
  assert.ok(identity, 'the identity of the started process was read');
  await updateOwnedSessions(paths, () => [
    { pid: child.pid, processIdentity: identity, url: `http://127.0.0.1:${port}/`, ready: true },
  ]);
  const report = await stopOwnedSessions({ paths, pids: [child.pid] });
  assert.deepEqual(
    report.stopped.map(({ pid, graceful }) => ({ pid, graceful })),
    [{ pid: child.pid, graceful: false }],
  );
  assert.deepEqual(report.remaining, []);
  const binding = await portBinding(port);
  assert.equal(binding.free, true, `the port of the stopped runtime can be bound (${binding.code ?? 'bound'})`);
});

// A stand-in runtime for a pid double that is alive until it acknowledges the shutdown request.
async function acknowledgingRuntime(t, pid) {
  let running = true;
  const { url } = await standInRuntime(t, (request, response) => {
    if (request.method === 'POST') {
      running = false;
      response.writeHead(202).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ csrf: 'invented-csrf' }));
  });
  return { url, alive: (candidate) => candidate === pid && running };
}

// A stand-in runtime at a loopback URL that answers each request with `respond`.
async function standInRuntime(t, respond) {
  const server = http.createServer(respond);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${server.address().port}` };
}

// @test-kind contract: a stop whose runtime never answers its shutdown request ends it once interrupted
test('a stop whose runtime never answers its shutdown request ends it once interrupted', async (t) => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-unanswered-stop-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const paths = miragePaths({ stateDir: directory });
  const pid = 424243;
  let running = true;
  let requested;
  const requestSeen = new Promise((resolve) => {
    requested = resolve;
  });
  const { url } = await standInRuntime(t, () => requested());
  await updateOwnedSessions(paths, () => [{ pid, processIdentity: 'invented identity', url, ready: true }]);
  const identityOf = (candidate) => (candidate === pid ? 'invented identity' : null);
  const alive = (candidate) => candidate === pid && running;
  const signals = [];
  const kill = (candidate, name) => {
    signals.push(name);
    if (name === 'SIGKILL') running = false;
  };
  const interrupted = new AbortController();
  const stopping = stopOwnedSessions({
    paths,
    pids: [pid],
    identityOf,
    alive,
    kill,
    deadline: 0,
    interrupt: interrupted.signal,
  });
  await requestSeen;
  interrupted.abort(new Error('stop interrupted'));
  const report = await stopping;
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.deepEqual(
    report.stopped.map((item) => ({ pid: item.pid, graceful: item.graceful })),
    [{ pid, graceful: false }],
  );
  assert.deepEqual(report.remaining, []);
});

// @test-kind contract: an interrupted stop gives the signalled runtime its grace before SIGKILL
test('an interrupted stop gives the signalled runtime its grace before SIGKILL', async (t) => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-interrupted-grace-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const paths = miragePaths({ stateDir: directory });
  const pid = 424245;
  // The runtime exits on its third poll after SIGTERM; the stop ends the wait then, never on the deadline.
  let terminated = false;
  let polls = 0;
  let requested;
  const requestSeen = new Promise((resolve) => {
    requested = resolve;
  });
  const { url } = await standInRuntime(t, () => requested());
  await updateOwnedSessions(paths, () => [{ pid, processIdentity: 'invented identity', url, ready: true }]);
  const identityOf = (candidate) => (candidate === pid ? 'invented identity' : null);
  const alive = (candidate) => candidate === pid && (!terminated || ++polls < 3);
  const signals = [];
  const kill = (candidate, name) => {
    signals.push(name);
    if (name === 'SIGTERM') terminated = true;
  };
  const interrupted = new AbortController();
  const stopping = stopOwnedSessions({
    paths,
    pids: [pid],
    identityOf,
    alive,
    kill,
    deadline: 60000,
    interrupt: interrupted.signal,
  });
  await requestSeen;
  interrupted.abort(new Error('stop interrupted'));
  const report = await stopping;
  assert.deepEqual(signals, ['SIGTERM']);
  assert.deepEqual(report.remaining, []);
});

// @test-kind contract: an acknowledged shutdown is not killed while the runtime is still closing
test('an acknowledged shutdown is not killed while the runtime is still closing', async (t) => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-closing-stop-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const paths = miragePaths({ stateDir: directory });
  const pid = 424244;
  let running = true;
  let acknowledged = false;
  let exitWaited;
  const waitingForExit = new Promise((resolve) => {
    exitWaited = resolve;
  });
  const { url } = await standInRuntime(t, (request, response) => {
    if (request.method === 'POST') {
      acknowledged = true;
      response.writeHead(202).end();
    } else
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ csrf: 'invented-csrf' }));
  });
  await updateOwnedSessions(paths, () => [{ pid, processIdentity: 'invented identity', url, ready: true }]);
  const identityOf = (candidate) => (candidate === pid ? 'invented identity' : null);
  // The runtime stays alive until the stop has polled it once after the acknowledgement.
  const alive = (candidate) => {
    if (candidate !== pid) return false;
    if (running && acknowledged) exitWaited();
    return running;
  };
  const signals = [];
  const report = stopOwnedSessions({
    paths,
    pids: [pid],
    identityOf,
    alive,
    kill: (candidate, name) => signals.push(name),
    deadline: 0,
  });
  await waitingForExit;
  running = false;
  const result = await report;
  assert.deepEqual(signals, []);
  assert.equal(result.stopped[0].graceful, true);
});

// @test-kind contract: a repeated Ctrl+C while the owned sessions are stopped must not end the process before the stop settles
test('a repeated stop signal during shutdown is absorbed until the owned sessions are stopped', async () => {
  const source = new EventEmitter();
  const notices = [];
  let finishStop,
    stops = 0;
  const stopping = new Promise((resolve) => {
    finishStop = resolve;
  });
  const shutdown = guardShutdownSignals(
    () => {
      stops++;
      return stopping;
    },
    (line) => notices.push(line),
    { source },
  );
  source.emit('SIGINT');
  source.emit('SIGTERM');
  assert.ok(source.listenerCount('SIGINT') > 0, 'the stop must keep a SIGINT listener while it is pending');
  assert.equal(stops, 1);
  finishStop();
  await shutdown;
  assert.deepEqual(notices, ['stopping…']);
  assert.equal(source.listenerCount('SIGINT'), 0);
});

// Guards a cleanup that stays pending until finishCleanup is called, and records the notices and exit codes it produces.
function guardedCleanup() {
  const source = new EventEmitter();
  const notices = [];
  const exits = [];
  let finishCleanup;
  const cleanup = new Promise((resolve) => {
    finishCleanup = resolve;
  });
  const shutdown = guardShutdownSignals(
    () => cleanup,
    (line) => notices.push(line),
    {
      exit: (code) => exits.push(code),
      source,
    },
  );
  return { source, notices, exits, finishCleanup, shutdown };
}

// @test-kind contract: one and two stop signals during cleanup neither exit the process nor cut the cleanup short
test('one and two stop signals during cleanup neither exit nor end the cleanup early', async () => {
  const { source, notices, exits, finishCleanup, shutdown } = guardedCleanup();
  source.emit('SIGINT');
  source.emit('SIGTERM');
  assert.deepEqual(exits, []);
  finishCleanup('cleaned');
  assert.equal(await shutdown, 'cleaned');
  assert.deepEqual(notices, ['stopping…']);
  assert.deepEqual(exits, []);
  assert.equal(source.listenerCount('SIGINT'), 0);
  assert.equal(source.listenerCount('SIGTERM'), 0);
});

// @test-kind contract: a third Ctrl+C during cleanup forces exit 130 exactly once and removes the listeners
test('a third Ctrl+C during cleanup forces exit 130 once and removes the listeners', async () => {
  const { source, notices, exits, finishCleanup, shutdown } = guardedCleanup();
  source.emit('SIGINT');
  source.emit('SIGINT');
  source.emit('SIGINT');
  assert.deepEqual(exits, [130]);
  source.emit('SIGINT');
  assert.deepEqual(exits, [130]);
  assert.deepEqual(notices, ['stopping…', 'Forced exit: cleanup did not finish.']);
  finishCleanup();
  await shutdown;
  assert.equal(source.listenerCount('SIGINT'), 0);
  assert.equal(source.listenerCount('SIGTERM'), 0);
});

// @test-kind contract: a third stop signal that is SIGTERM forces exit 143, the code of the signal that arrived third
test('a third SIGTERM during cleanup forces exit 143', async () => {
  const source = new EventEmitter();
  const exits = [];
  let finishCleanup;
  const cleanup = new Promise((resolve) => {
    finishCleanup = resolve;
  });
  const shutdown = guardShutdownSignals(
    () => cleanup,
    () => {},
    { exit: (code) => exits.push(code), source },
  );
  source.emit('SIGINT');
  source.emit('SIGTERM');
  assert.deepEqual(exits, []);
  source.emit('SIGTERM');
  assert.deepEqual(exits, [143]);
  finishCleanup();
  await shutdown;
});

// @test-kind contract: a repeated Ctrl+C while a started Mirage is being stopped must not end the process before the stop settles
test('a repeated stop signal while a started Mirage stops is absorbed until the stop settles', async () => {
  const source = new EventEmitter();
  const { output, restore } = captureConsoleOutput();
  let finishStop;
  try {
    const stopping = new Promise((resolve) => {
      finishStop = resolve;
    });
    let stops = 0;
    const stop = () => {
      stops++;
      return stopping.then(() => ({ stopped: [{ pid: 4321 }], remaining: [] }));
    };
    const portals = [{ site: 'alpha', session: { started: true, pid: 4321, url: 'http://127.0.0.1:4100/' } }];
    const run = stopStarted(portals, {}, stop, { source });
    source.emit('SIGINT');
    source.emit('SIGTERM');
    assert.ok(source.listenerCount('SIGINT') > 0, 'the stop must keep a SIGINT listener while it is pending');
    assert.equal(stops, 1);
    finishStop();
    await run;
    assert.equal(stops, 1);
    assert.deepEqual(output.errors, ['stopping…']);
    assert.equal(source.listenerCount('SIGINT'), 0);
    assert.equal(source.listenerCount('SIGTERM'), 0);
  } finally {
    finishStop?.();
    restore();
  }
});

// @test-kind contract: a development session whose Mirage cannot be stopped must fail the command, not only print a line
test('a development session whose Mirage could not be stopped reports once on stderr and fails the command', async (t) => {
  const saved = process.exitCode;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-dev-stop-'));
  t.after(() => {
    process.exitCode = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.exitCode = undefined;
  const reported = [];
  await stopDevelopmentSession(
    null,
    { started: true, pid: 4321, url: 'http://127.0.0.1:4100/' },
    miragePaths({ stateDir: dir }),
    'hint',
    {
      stopSessions: async () => ({ stopped: [], remaining: [{ pid: 4321 }] }),
      report: (line) => reported.push(line),
    },
  );
  assert.equal(reported.length, 1);
  assert.match(reported[0], /could not stop pid 4321/);
  assert.equal(process.exitCode, 1);
});

// @test-kind contract: a Code App dev interrupt is its own abort reason, not a message text
test('only the Ctrl+C reason of a Code App dev session counts as its interrupt', async () => {
  const { codeAppInterrupt } = await import('../lense/commands/mirage.mjs');
  const first = codeAppInterrupt();
  assert.equal(first.interrupted(), false, 'nothing was requested yet');
  first.interrupt();
  assert.equal(first.controller.signal.aborted, true);
  assert.equal(first.interrupted(), true);
  assert.equal(first.interrupted(first.controller.signal.reason), true);
  const failed = codeAppInterrupt();
  failed.controller.abort(new Error('Code App development stopped.'));
  assert.equal(failed.interrupted(), false, 'another error with the same text is a failure');
  assert.equal(failed.interrupted(new Error('Code App development stopped.')), false);
});

// @test-kind contract: the runtime-ended reason counts as a dev interrupt and is distinguishable from Ctrl+C
test('the runtime-ended reason of a Code App dev session is an interrupt apart from Ctrl+C', async () => {
  const { codeAppInterrupt } = await import('../lense/commands/mirage.mjs');
  const ended = codeAppInterrupt();
  ended.runtimeEnded();
  assert.equal(ended.controller.signal.aborted, true);
  assert.equal(ended.interrupted(), true);
  assert.equal(ended.runtimeStopped(), true);
  const ctrlC = codeAppInterrupt();
  ctrlC.interrupt();
  assert.equal(ctrlC.interrupted(), true);
  assert.equal(ctrlC.runtimeStopped(), false);
  const failed = codeAppInterrupt();
  failed.controller.abort(new Error('The Mirage runtime of this development session stopped.'));
  assert.equal(failed.interrupted(), false, 'another error with the same text is a failure');
  assert.equal(failed.runtimeStopped(), false);
});

// @test-kind contract: a development session whose runtime already exited reports it stopped and keeps status 0
test('a development session whose runtime already exited reports it stopped and keeps status 0', async (t) => {
  const saved = process.exitCode;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-dev-gone-'));
  t.after(() => {
    process.exitCode = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.exitCode = undefined;
  const reported = [];
  const { output, restore } = captureConsoleOutput();
  try {
    await stopDevelopmentSession(
      null,
      { started: true, pid: 4321, url: 'http://127.0.0.1:4100/' },
      miragePaths({ stateDir: dir }),
      'hint',
      {
        stopSessions: async () => ({ stopped: [], remaining: [] }),
        alive: () => false,
        report: (line) => reported.push(line),
      },
    );
  } finally {
    restore();
  }
  assert.deepEqual(reported, []);
  assert.deepEqual(output.logs, ['mirage   http://127.0.0.1:4100/ (pid 4321) already stopped']);
  assert.equal(process.exitCode, undefined);
});

// @test-kind contract: a multi-portal development session whose runtime already exited reports it stopped and keeps status 0
test('a stop of started portals whose runtime already exited reports it stopped and keeps status 0', async (t) => {
  const saved = process.exitCode;
  t.after(() => {
    process.exitCode = saved;
  });
  process.exitCode = undefined;
  const { output, restore } = captureConsoleOutput();
  try {
    await stopStarted(
      [{ site: 'alpha', session: { started: true, pid: 4321, url: 'http://127.0.0.1:4100/' } }],
      {},
      async () => ({ stopped: [], remaining: [] }),
      { source: new EventEmitter(), alive: () => false },
    );
  } finally {
    restore();
  }
  assert.deepEqual(output.errors, []);
  assert.deepEqual(output.logs, ['mirage   alpha http://127.0.0.1:4100/ (pid 4321) already stopped']);
  assert.equal(process.exitCode, undefined);
});

// A started runtime whose exit the test controls. `exited` is what start() attaches to the session it returns.
function startedRuntime() {
  const child = new EventEmitter();
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  return {
    child,
    session: { started: true, pid: 4321, url: 'http://127.0.0.1:4100/', log: 'invented-startup.log', exited },
  };
}

// @test-kind contract: a runtime that exits by itself ends its development session through the abort, and a zero exit keeps status 0
test('a runtime that exits by itself ends its development session and keeps status 0', async (t) => {
  const saved = process.exitCode;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-dev-self-exit-'));
  t.after(() => {
    process.exitCode = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.exitCode = undefined;
  const { child, session } = startedRuntime();
  const { controller, runtimeEnded, runtimeStopped } = codeAppInterrupt();
  const runtime = endSessionOnRuntimeExit(session, controller, runtimeEnded);
  const { output, restore } = captureConsoleOutput();
  try {
    child.emit('exit', 0, null);
    await session.exited;
  } finally {
    restore();
  }
  assert.equal(controller.signal.aborted, true, 'the development run ends through its abort signal');
  assert.equal(runtimeStopped(), true);
  assert.deepEqual(runtime.exit, { code: 0, signal: null });
  assert.deepEqual(output.logs, [
    'mirage   http://127.0.0.1:4100/ (pid 4321) stopped; ending this development session',
  ]);
  assert.deepEqual(output.errors, []);
  assert.equal(process.exitCode, undefined);
  // The session's cleanup then runs for the ended runtime and reports it already stopped.
  const reported = [];
  const cleanup = captureConsoleOutput();
  try {
    await stopDevelopmentSession(null, session, miragePaths({ stateDir: dir }), 'hint', {
      runtime,
      stopSessions: async () => ({ stopped: [], remaining: [] }),
      alive: () => false,
      report: (line) => reported.push(line),
    });
  } finally {
    cleanup.restore();
  }
  assert.deepEqual(reported, []);
  assert.deepEqual(cleanup.output.logs, ['mirage   http://127.0.0.1:4100/ (pid 4321) already stopped']);
  assert.equal(process.exitCode, undefined);
});

// @test-kind contract: the exit of a started runtime decides, not a liveness check of a PID the system gave to another program
test('a started runtime that exited is reported stopped when its PID belongs to another program', async (t) => {
  const saved = process.exitCode;
  t.after(() => {
    process.exitCode = saved;
  });
  process.exitCode = undefined;
  const nothing = async () => ({ stopped: [], remaining: [] });
  const teardown = async (session, reported) => {
    const { output, restore } = captureConsoleOutput();
    try {
      await stopDevelopmentSession(null, session, {}, 'hint', {
        stopSessions: nothing,
        alive: () => true,
        report: (line) => reported.push(line),
      });
      await stopStarted([{ site: 'alpha', session }], {}, nothing, { source: new EventEmitter(), alive: () => true });
    } finally {
      restore();
    }
    return output;
  };
  const { child, session } = startedRuntime();
  child.emit('exit', 0, null);
  const reported = [];
  const output = await teardown(session, reported);
  assert.deepEqual(reported, []);
  assert.deepEqual(output.errors, []);
  assert.deepEqual(output.logs, [
    'mirage   http://127.0.0.1:4100/ (pid 4321) already stopped',
    'mirage   alpha http://127.0.0.1:4100/ (pid 4321) already stopped',
  ]);
  assert.equal(process.exitCode, undefined);
  // Without a reported exit, a live process that no stop selected still fails the command.
  await stopDevelopmentSession(null, startedRuntime().session, {}, 'hint', {
    stopSessions: nothing,
    alive: () => true,
    report: (line) => reported.push(line),
  });
  assert.deepEqual(reported, ['mirage   could not stop pid 4321; run: hint']);
  assert.equal(process.exitCode, 1);
});

// @test-kind contract: a runtime that exits by itself with a failure reports its log and makes the development session fail
for (const exit of [
  { code: 3, signal: null },
  { code: null, signal: 'SIGTERM' },
])
  test(`a runtime that exits by itself with ${exit.signal ?? `code ${exit.code}`} reports its log and fails the development session`, async (t) => {
    const saved = process.exitCode;
    t.after(() => {
      process.exitCode = saved;
    });
    process.exitCode = undefined;
    const { child, session } = startedRuntime();
    const { controller, runtimeEnded, runtimeStopped } = codeAppInterrupt();
    endSessionOnRuntimeExit(session, controller, runtimeEnded);
    const { output, restore } = captureConsoleOutput();
    try {
      child.emit('exit', exit.code, exit.signal);
      await session.exited;
    } finally {
      restore();
    }
    assert.equal(controller.signal.aborted, true);
    assert.equal(runtimeStopped(), true);
    assert.deepEqual(output.logs, [
      `mirage   http://127.0.0.1:4100/ (pid 4321) exited (${exit.signal ?? `code ${exit.code}`}); ending this development session`,
      'mirage   see the runtime log: invented-startup.log',
    ]);
    assert.equal(process.exitCode, 1);
  });

// @test-kind contract: a runtime that exits during the development session's own teardown is expected, so it prints nothing and keeps status 0
test('a runtime that exits during the development teardown prints nothing and keeps status 0', async (t) => {
  const saved = process.exitCode;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-dev-teardown-exit-'));
  t.after(() => {
    process.exitCode = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.exitCode = undefined;
  const { child, session } = startedRuntime();
  const { controller, runtimeEnded } = codeAppInterrupt();
  const runtime = endSessionOnRuntimeExit(session, controller, runtimeEnded);
  const reported = [];
  const { output, restore } = captureConsoleOutput();
  try {
    await stopDevelopmentSession(null, session, miragePaths({ stateDir: dir }), 'hint', {
      runtime,
      // The stop ends the runtime with SIGTERM, a non-zero exit, and the stop reports only after that exit is seen.
      stopSessions: async () => {
        child.emit('exit', null, 'SIGTERM');
        await session.exited;
        return { stopped: [{ pid: 4321 }], remaining: [] };
      },
      alive: () => false,
      report: (line) => reported.push(line),
    });
  } finally {
    restore();
  }
  assert.deepEqual(reported, []);
  assert.deepEqual(output.errors, []);
  assert.deepEqual(output.logs, ['mirage   stopped http://127.0.0.1:4100/ (pid 4321)']);
  assert.equal(controller.signal.aborted, false, 'the teardown does not end the run as a runtime stop');
  assert.equal(process.exitCode, undefined);
});

async function startRuntimeDouble(t, onRequest = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-dev-started-exit-'));
  // The start runs in this process: from an empty folder of the test, never the checkout, where a start notes its
  // record folder and every status and stop of another test process run there would read it.
  const cwd = path.join(dir, 'empty');
  fs.mkdirSync(cwd);
  const previous = process.cwd();
  process.chdir(cwd);
  t.after(() => {
    process.chdir(previous);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const paths = miragePaths({ stateDir: dir });
  fs.mkdirSync(paths.discoveryRoot, { recursive: true });
  const url = await readyRuntime(t, onRequest);
  const child = Object.assign(new EventEmitter(), {
    pid: 4343,
    exitCode: null,
    signalCode: null,
    unref() {},
    kill() {},
  });
  const session = await start(
    { stateDir: dir, runtime: { kind: 'model-driven' }, siteName: 'invented' },
    { port: '0' },
    {
      paths,
      identityOf: async () => 'injected identity',
      spawnRuntime(_command, _args, options) {
        // The runtime publishes its discovery record and announces it to the command that started it.
        fs.writeFileSync(path.join(paths.discoveryRoot, 'session-4343.json'), JSON.stringify({ pid: 4343, url }));
        startChannelReporter(options.env[START_CHANNEL_ENV])({ phase: 'ready', elapsedMs: 0 });
        return child;
      },
    },
  );
  return { paths, session, child };
}

// @test-kind contract: a session that start() returns for a started runtime carries the runtime's exit as a non-enumerable promise
test('a session started by start() carries the runtime exit as a non-enumerable promise', async (t) => {
  const { session, child } = await startRuntimeDouble(t);
  assert.equal(session.started, true);
  assert.equal(Object.keys(session).includes('processIdentity'), false);
  assert.equal(Object.keys(session).includes('exited'), false);
  assert.equal(typeof session.exited?.then, 'function');
  child.emit('exit', 0, null);
  assert.deepEqual(await session.exited, { code: 0, signal: null });
});

// @test-kind contract: self-cleanup targets the runtime started by this command even after its PID is reassigned.
for (const group of [false, true])
  test(`${group ? 'group' : 'single'} development cleanup leaves a replacement runtime with the same PID running`, async (t) => {
    let requests = 0;
    const { paths, session, child } = await startRuntimeDouble(t, () => requests++);
    child.emit('exit', 0, null);
    await session.exited;
    const replacement = { pid: session.pid, url: session.url, processIdentity: 'replacement' };
    await updateOwnedSessions(paths, () => [replacement]);
    let running = true;
    const alive = () => running;
    const stop = (options) =>
      stopOwnedSessions({
        ...options,
        alive,
        identityOf: () => replacement.processIdentity,
        kill: () => {
          running = false;
        },
      });
    requests = 0;
    const { output, restore } = captureConsoleOutput();
    try {
      if (group) await stopStarted([{ site: 'alpha', session }], paths, stop, { source: new EventEmitter(), alive });
      else await stopDevelopmentSession(null, session, paths, 'hint', { stopSessions: stop, alive });
    } finally {
      restore();
    }
    assert.equal(requests, 0);
    assert.equal(running, true);
    assert.deepEqual(JSON.parse(await fsp.readFile(paths.ownershipFile, 'utf8')).sessions, [replacement]);
    assert.match(output.logs[0], /already stopped/);
  });
