// @test-kind tooling: the test-only browser bootstrap keeps pinned defaults, caller choices and explicit timeouts
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { EventEmitter, once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tempDirSync } from './fixture.mjs';
import {
  PLAYWRIGHT_VERSION,
  DEFAULT_DISABLED_FEATURES,
  backportLaunchOptions,
  installExitSweep,
  installTestTimeouts,
  leftBehindChildren,
  requirePinnedBrowserProcess,
  requirePinnedDefaults,
  requirePinnedTimeoutDefaults,
} from './browser-backport.mjs';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));

test('upstream launch defaults preserve caller options and do not replace ownership APIs', () => {
  const args = Object.freeze(['--invented-option=retained', '--enable-features=InventedEnabled']);
  const ignoreDefaultArgs = Object.freeze(['--mute-audio']);
  const options = Object.freeze({ args, ignoreDefaultArgs, channel: 'msedge', timeout: 1734, env: { INVENTED: '1' } });
  for (const platform of ['win32', 'linux', 'darwin']) {
    assert.equal(backportLaunchOptions(options, platform), options);
    for (const invalid of [
      null,
      false,
      'invalid options',
      [],
      { args: '--invalid' },
      { args: null },
      { args: [12] },
      { ignoreDefaultArgs: '--invalid' },
      { ignoreDefaultArgs: null },
      { ignoreDefaultArgs: [false] },
    ])
      assert.equal(backportLaunchOptions(invalid, platform), invalid);
    for (const ignored of [true, [DEFAULT_DISABLED_FEATURES]]) {
      const explicit = { ...options, ignoreDefaultArgs: ignored };
      assert.equal(backportLaunchOptions(explicit, platform), explicit);
    }
    for (const explicit of [
      { args: ['--disable-features=InventedCallerOverride'] },
      { args: [DEFAULT_DISABLED_FEATURES] },
      { ignoreDefaultArgs: false },
    ])
      assert.equal(backportLaunchOptions(explicit, platform), explicit);
  }
  assert.deepEqual(backportLaunchOptions(), {});
  const method = () => {};
  const type = () => ({
    launch: method,
    launchPersistentContext: method,
    launchServer: method,
    connect: method,
    connectOverCDP: method,
  });
  const playwright = { chromium: type(), firefox: type(), webkit: type() };
  const directory = path.dirname(require.resolve('playwright-core/package.json'));
  installTestTimeouts(playwright, directory);
  for (const browser of [playwright.chromium, playwright.firefox, playwright.webkit])
    for (const name of ['launch', 'launchPersistentContext', 'launchServer', 'connect'])
      assert.equal(browser[name], method, name);
});

test('pinned package version and the complete upstream default list fail closed on drift', (t) => {
  for (const file of ['package.json', 'mirage/package.json', 'examples/project/package.json'])
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')).dependencies?.['playwright-core'] ??
        JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')).devDependencies?.['playwright-core'],
      PLAYWRIGHT_VERSION,
    );
  const original = path.dirname(require.resolve('playwright-core/package.json'));
  requirePinnedDefaults(original);
  const directory = tempDirSync('paq-browser-defaults-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.join(directory, 'lib'));
  const manifest = path.join(directory, 'package.json');
  const source = fs.readFileSync(path.join(original, 'lib/coreBundle.js'), 'utf8');
  fs.writeFileSync(manifest, JSON.stringify({ name: 'playwright-core', version: PLAYWRIGHT_VERSION }));
  fs.writeFileSync(
    path.join(directory, 'lib/coreBundle.js'),
    source.replace('"OptimizationHints",', '"InventedChangedDefault",'),
  );
  assert.throws(() => requirePinnedDefaults(directory), /disabledFeatures changed/);
  fs.writeFileSync(manifest, JSON.stringify({ name: 'playwright-core', version: '1.65.0' }));
  assert.throws(() => requirePinnedDefaults(directory), /changing pinned Playwright/);
  fs.writeFileSync(manifest, JSON.stringify({ name: 'invented-other-package', version: PLAYWRIGHT_VERSION }));
  assert.throws(() => requirePinnedDefaults(directory), /changing pinned Playwright/);
});

test('test bootstrap stays lazy in an ordinary process and propagates only its explicit preload', () => {
  const bootstrap = new URL('./browser-bootstrap.mjs', import.meta.url).href;
  const env = { ...process.env, NODE_OPTIONS: '--trace-warnings' };
  const nestedSource = `
    const assert=require('node:assert/strict');
    const {chromium}=require('playwright-core');
    let calls=0;
    chromium._channel={launch:async options=>{
      calls++;
      assert.equal(options.args?.some(arg=>arg.startsWith('--disable-features='))||false,false);
      throw new Error('invented launch interception');
    }};
    assert.equal(process.env.NODE_OPTIONS.split(/\\s+/).filter(v=>v===${JSON.stringify('--import=' + bootstrap)}).length,1);
    assert.rejects(chromium.launch(),/invented launch interception/).then(()=>{assert.equal(calls,1);console.log('inherited activation verified')});
  `;
  const child = spawnSync(
    process.execPath,
    [
      '--import',
      bootstrap,
      '-e',
      `
    const assert=require('node:assert/strict');
    assert.equal(Object.keys(require.cache).some(p=>/[\\\\/]playwright-core[\\\\/]/.test(p)),false);
    assert.ok(process.env.NODE_OPTIONS.startsWith('--trace-warnings '));
    const {spawnSync}=require('node:child_process');
    const nested=spawnSync(process.execPath,['-e',${JSON.stringify(nestedSource)}],{encoding:'utf8'});
    assert.equal(nested.status,0,nested.stderr); assert.equal(nested.stdout.trim(),'inherited activation verified');
    console.log('lazy descendants verified');
  `,
    ],
    { cwd: root, env, encoding: 'utf8', windowsHide: true },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /lazy descendants verified/);
});

test('actual version CLI retains its ordinary module graph with test activation', () => {
  const bootstrap = new URL('./browser-bootstrap.mjs', import.meta.url).href;
  const cli = new URL('../bin/paqvilo.mjs', import.meta.url).href;
  const script = `
    import {registerHooks} from 'node:module';
    const loaded=[];
    registerHooks({load(url,context,next){if(url.startsWith('file:'))loaded.push(url);return next(url,context)}});
    process.on('exit',()=>process.stderr.write('__CLI_GRAPH__'+JSON.stringify(loaded)));
    process.argv=[process.execPath,${JSON.stringify(fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url)))},'--version'];
    await import(${JSON.stringify(cli)});
  `;
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const run = (activated) => {
    const child = spawnSync(
      process.execPath,
      [...(activated ? ['--import', bootstrap] : []), '--input-type=module', '-e', script],
      { cwd: root, env, encoding: 'utf8', windowsHide: true },
    );
    assert.equal(child.status, 0, child.stderr);
    return { stdout: child.stdout, graph: JSON.parse(child.stderr.split('__CLI_GRAPH__')[1]) };
  };
  const baseline = run(false),
    activated = run(true);
  assert.deepEqual(activated, baseline);
  assert.ok(activated.graph.some((url) => url.endsWith('/bin/paqvilo.mjs')));
  assert.equal(
    activated.graph.some((url) => url.includes('/playwright-core/')),
    false,
  );
});

test('installTestTimeouts sets the defaults once and keeps an explicit timeout', (t) => {
  const directory = path.dirname(require.resolve('playwright-core/package.json'));
  const type = () => ({
    connectOverCDP(target, options) {
      return [this, target, options];
    },
  });
  const playwright = { chromium: type(), firefox: type(), webkit: type() };
  installTestTimeouts(playwright, directory);
  assert.equal(playwright._defaultContextTimeout, 0);
  // Navigation falls back to the context's own default, then to the action default.
  assert.equal(playwright._defaultContextNavigationTimeout, undefined);
  assert.equal(playwright._defaultLaunchOptions.timeout, 0);
  const { chromium } = playwright;
  assert.deepEqual(chromium.connectOverCDP('https://x'), [chromium, 'https://x', { timeout: 0 }]);
  assert.deepEqual(chromium.connectOverCDP('https://x', { timeout: 9 }), [chromium, 'https://x', { timeout: 9 }]);
  assert.deepEqual(chromium.connectOverCDP({ endpointURL: 'https://x' }), [
    chromium,
    { timeout: 0, endpointURL: 'https://x' },
    undefined,
  ]);
  assert.deepEqual(chromium.connectOverCDP({ wsEndpoint: 'ws://x' }), [
    chromium,
    { timeout: 0, wsEndpoint: 'ws://x' },
    undefined,
  ]);
  // A ConnectionTransport has no endpoint keys: it is passed unchanged and the options carry the timeout.
  const transport = { send() {}, close() {} };
  const [self, passed, options] = chromium.connectOverCDP(transport);
  assert.equal(self, chromium);
  assert.equal(passed, transport);
  assert.deepEqual(options, { timeout: 0 });
  const wrapped = chromium.connectOverCDP;
  installTestTimeouts(playwright, directory);
  assert.equal(chromium.connectOverCDP, wrapped, 'a second install does not wrap again');
  assert.deepEqual(chromium.connectOverCDP('https://x'), [chromium, 'https://x', { timeout: 0 }]);

  const pinned = tempDirSync('paq-browser-timeouts-');
  t.after(() => fs.rmSync(pinned, { recursive: true, force: true }));
  fs.mkdirSync(path.join(pinned, 'lib'));
  const manifest = path.join(pinned, 'package.json');
  fs.writeFileSync(manifest, JSON.stringify({ name: 'playwright-core', version: PLAYWRIGHT_VERSION }));
  fs.writeFileSync(path.join(pinned, 'lib/coreBundle.js'), 'x');
  assert.throws(() => requirePinnedTimeoutDefaults(pinned), /Pinned Playwright timeout defaults changed/);
  // The version is pinned on every platform, not only where the Windows backport checks it.
  fs.copyFileSync(path.join(directory, 'lib/coreBundle.js'), path.join(pinned, 'lib/coreBundle.js'));
  requirePinnedTimeoutDefaults(pinned);
  for (const drifted of [
    { name: 'playwright-core', version: '1.65.0' },
    { name: 'invented-other-package', version: PLAYWRIGHT_VERSION },
  ]) {
    fs.writeFileSync(manifest, JSON.stringify(drifted));
    assert.throws(
      () => requirePinnedTimeoutDefaults(pinned),
      /Review the test timeout hook after changing pinned Playwright/,
    );
  }
});

// A stand-in for the server side of Playwright: it hands every listener a browser that was launched.
function sweepHost() {
  const listeners = [];
  return {
    listeners,
    playwright: {
      _connection: { toImpl: () => ({ instrumentation: { addListener: (listener) => listeners.push(listener) } }) },
    },
    open: (browserProcess) => listeners.forEach((listener) => listener.onBrowserOpen({ options: { browserProcess } })),
  };
}

test('only the children an exited browser left behind are selected', () => {
  const program = 'C:\\Invented Programs\\browser.exe';
  const child = (pid, parent, created, commandLine) => ({ pid, parent, created, commandLine });
  const own = child(11, 7, '20260102030405.000002+060', `"${program}" --type=utility --utility-sub-type=invented`);
  const rows = [
    own,
    child(12, 7, '20260102030405.000003+060', 'C:\\Invented\\BROWSER.EXE --type=renderer --no-sandbox'),
    // A browser of its own, another program, a process without a type, and a child of another process stay.
    child(13, 7, '20260102030405.000004+060', `"${program}" --no-sandbox --remote-debugging-pipe`),
    child(14, 7, '20260102030405.000005+060', '"C:\\Invented Programs\\other.exe" --type=utility'),
    child(15, 7, '20260102030405.000006+060', null),
    child(16, 8, '20260102030405.000007+060', `"${program}" --type=utility`),
  ];
  assert.deepEqual(
    leftBehindChildren(rows, { pid: 7, program }).map((row) => row.pid),
    [11, 12],
  );
  // Another process has the browser's number now: only what is older than it was the browser's.
  const holder = child(7, 3, '20260102030405.000003+060', `"${program}" --no-sandbox`);
  assert.deepEqual(leftBehindChildren([...rows, holder], { pid: 7, program }), [own]);
  assert.deepEqual(leftBehindChildren([], { pid: 7, program }), []);
});

test('the children of a browser that got the number of the exited one are told by the instant they were created', () => {
  const program = 'C:\\Invented Programs\\browser.exe';
  const child = (pid, created) => ({ pid, parent: 7, created, commandLine: `"${program}" --type=renderer` });
  const selected = (rows) => leftBehindChildren(rows, { pid: 7, program }).map((row) => row.pid);
  // The next browser has the number 7 and started at 00:59:59 UTC, one second before the clocks went back an hour.
  // Its child started four seconds later, which reads as an earlier time of the day: it is not the exited browser's.
  const next = { pid: 7, parent: 3, created: '20261025025959.000000+120', commandLine: `"${program}" --no-sandbox` };
  const ofNext = child(21, '20261025020003.000000+060');
  // What the exited browser left was created before the next browser, whatever the time of the day reads.
  const left = child(22, '20261025025958.999999+120');
  assert.deepEqual(selected([next, ofNext, left]), [22]);
  assert.deepEqual(
    selected([{ ...next, created: '20261025020001.000000+060' }, child(23, '20261025025959.500000+120')]),
    [23],
  );
  // Without a creation time of both that can be read, the order is not known and nothing is selected.
  for (const created of ['', null, undefined, '2026-10-25T00:59:59Z', '20261025025959.000000'])
    assert.deepEqual(selected([{ ...next, created }, ofNext, left]), [], String(created));
  assert.deepEqual(selected([next, child(24, ''), child(25, 'earlier')]), []);
});

test('nothing is ended while a process this test started has the number of the exited browser', async (t) => {
  const directory = path.dirname(require.resolve('playwright-core/package.json'));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ended = [];
  // A reading that names two children of the number, as the table does when the next browser has it: the table alone
  // would give both to the exited browser.
  const read = async (pid) => ({
    rows: [21, 22].map((child) => ({
      pid: child,
      parent: pid,
      created: `2026010203040${child - 20}.000000+060`,
      commandLine: 'C:\\Invented\\browser.exe --type=renderer',
    })),
    end: (pids) => ended.push(pids),
  });
  const host = sweepHost();
  installExitSweep(host.playwright, directory, { platform: 'win32', main: 'invented.test.mjs', read });
  const exitOf = async (pid) => {
    const browser = Object.assign(new EventEmitter(), {
      pid,
      exitCode: null,
      signalCode: null,
      spawnfile: 'C:\\Invented\\browser.exe',
    });
    host.open({ process: browser });
    browser.emit('exit', 0, null);
    t.mock.timers.runAll();
    await new Promise((resolve) => setImmediate(resolve));
  };
  // The next process of this test, which stands for its next browser: started after the sweep was installed.
  const next = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => next.kill());
  await once(next, 'spawn');
  await exitOf(next.pid);
  assert.deepEqual(ended, [[]], 'the number is in use by a process of this test: none of its children is ended');
  // Once that process has exited, the number is free again and the table decides as before.
  const gone = once(next, 'exit');
  next.kill();
  await gone;
  await exitOf(next.pid);
  assert.deepEqual(ended, [[], [21, 22]]);
});

test('the exit sweep reads the process table only for a browser whose output stays open after its exit', async (t) => {
  const directory = path.dirname(require.resolve('playwright-core/package.json'));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const browserProcess = (pid) =>
    Object.assign(new EventEmitter(), {
      pid,
      exitCode: null,
      signalCode: null,
      spawnfile: 'C:\\Invented\\browser.exe',
    });
  const read = [];
  const ended = [];
  const options = {
    platform: 'win32',
    main: 'C:\\Invented\\invented.test.mjs',
    read: async (pid) => {
      read.push(pid);
      return {
        rows: [
          ...(pid === 33
            ? [
                { pid: 21, parent: pid, created: '1', commandLine: 'C:\\Invented\\browser.exe --type=utility' },
                { pid: 22, parent: pid, created: '2', commandLine: 'C:\\Invented\\browser.exe --type=gpu-process' },
              ]
            : []),
          { pid: 23, parent: pid, created: '3', commandLine: 'C:\\Invented\\other.exe --type=utility' },
        ],
        end: (pids) => ended.push(pids),
      };
    },
  };
  for (const skipped of [
    { ...options, platform: 'linux' },
    { ...options, main: 'C:\\Invented\\bin\\command.mjs' },
    { ...options, main: '' },
  ]) {
    const host = sweepHost();
    installExitSweep(host.playwright, directory, skipped);
    assert.equal(host.listeners.length, 0);
  }
  const host = sweepHost();
  installExitSweep(host.playwright, directory, options);
  installExitSweep(host.playwright, directory, options);
  assert.equal(host.listeners.length, 1, 'a second install adds no listener');

  // Its output closed with the exit: nothing is read.
  const closed = browserProcess(31);
  host.open({ process: closed });
  closed.emit('exit', 0, null);
  closed.emit('close', 0, null);
  t.mock.timers.runAll();
  // A browser that was attached to has no process, and one that already exited announces no exit.
  host.open({ close() {} });
  host.open({ process: Object.assign(browserProcess(32), { exitCode: 0 }) });
  t.mock.timers.runAll();
  assert.deepEqual(read, []);

  // Its output stays open: the children are read once, and the reading is told once which of them to end.
  const open = browserProcess(33);
  host.open({ process: open });
  t.mock.timers.runAll();
  assert.deepEqual(read, [], 'nothing is read while the browser runs');
  open.emit('exit', 3, null);
  t.mock.timers.runAll();
  assert.deepEqual(read, [33]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ended, [[21, 22]]);
  assert.equal(open.listenerCount('exit'), 0);

  // A browser that left nothing behind still finishes its reading.
  const alone = browserProcess(34);
  host.open({ process: alone });
  alone.emit('exit', 0, null);
  t.mock.timers.runAll();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(read, [33, 34]);
  assert.deepEqual(ended, [[21, 22], []]);

  const pinned = tempDirSync('paq-browser-process-');
  t.after(() => fs.rmSync(pinned, { recursive: true, force: true }));
  fs.mkdirSync(path.join(pinned, 'lib'));
  fs.writeFileSync(
    path.join(pinned, 'package.json'),
    JSON.stringify({ name: 'playwright-core', version: PLAYWRIGHT_VERSION }),
  );
  fs.writeFileSync(path.join(pinned, 'lib/coreBundle.js'), 'x');
  assert.throws(() => requirePinnedBrowserProcess(pinned), /Pinned Playwright browser process handling changed/);
  assert.throws(() => installExitSweep(sweepHost().playwright, pinned, options), /browser process handling changed/);
  fs.copyFileSync(path.join(directory, 'lib/coreBundle.js'), path.join(pinned, 'lib/coreBundle.js'));
  requirePinnedBrowserProcess(pinned);
  fs.writeFileSync(path.join(pinned, 'package.json'), JSON.stringify({ name: 'playwright-core', version: '1.65.0' }));
  assert.throws(
    () => requirePinnedBrowserProcess(pinned),
    /Review the browser exit sweep after changing pinned Playwright/,
  );
});

test(
  'a child that holds the output of an exited browser is ended, and the exit code stays',
  { skip: process.platform !== 'win32' && 'the exit sweep is installed on Windows only' },
  async (t) => {
    const directory = path.dirname(require.resolve('playwright-core/package.json'));
    const host = sweepHost();
    installExitSweep(host.playwright, directory, { main: 'invented.test.mjs' });
    // The stand-in browser starts a child of its own program with a --type argument, which inherits its output, and
    // exits with a code of its own. Without the sweep the child keeps that output open and no close arrives. The child
    // is detached because Node otherwise ends its children with itself on Windows, which a browser does not.
    const standIn = `
      const child = require('node:child_process').spawn(
        process.execPath,
        ['-e', 'setInterval(() => {}, 1000)', '--', '--type=left-behind'],
        { stdio: ['ignore', 'inherit', 'inherit'], detached: true, windowsHide: true },
      );
      child.unref();
      process.stdout.write(String(child.pid));
      process.exitCode = 7;
    `;
    const browser = spawn(process.execPath, ['-e', standIn], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let printed = '';
    browser.stdout.setEncoding('utf8').on('data', (chunk) => (printed += chunk));
    const alive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    t.after(() => {
      const left = Number(printed.trim());
      if (left && alive(left)) process.kill(left);
    });
    host.open({ process: browser });
    const exited = once(browser, 'exit');
    const closed = once(browser, 'close');
    assert.deepEqual(await exited, [7, null]);
    const left = Number(printed.trim());
    assert.ok(Number.isInteger(left) && left > 0, printed);
    assert.equal(alive(left), true, 'the child outlives the stand-in browser');
    assert.deepEqual(await closed, [7, null]);
    assert.equal(alive(left), false);
  },
);
