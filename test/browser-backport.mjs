import fs from 'node:fs';
import path from 'node:path';
import { ChildProcess, spawn } from 'node:child_process';
import {
  CHROMIUM_DISABLED_FEATURES as DISABLED_FEATURES,
  CHROMIUM_DEFAULT_DISABLED_FEATURES as DEFAULT_DISABLED_FEATURES,
} from '../mirage/lib/browser-launch.mjs';

// The Windows loopback fix is now an upstream default. Keep a reviewed test
// snapshot so a future Playwright upgrade still requires an explicit review.
export { windowsLaunchOptions as backportLaunchOptions } from '../mirage/lib/browser-launch.mjs';
export const PLAYWRIGHT_VERSION = '1.66.1';
export { DISABLED_FEATURES, DEFAULT_DISABLED_FEATURES };

function requirePinnedVersion(directory, reviewed) {
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
  if (manifest.name !== 'playwright-core' || manifest.version !== PLAYWRIGHT_VERSION)
    throw new Error(`Review ${reviewed} after changing pinned Playwright`);
}

export function requirePinnedDefaults(directory) {
  requirePinnedVersion(directory, 'the upstream browser defaults');
  const source = fs.readFileSync(path.join(directory, 'lib/coreBundle.js'), 'utf8');
  const block = /\n\s+disabledFeatures = \[([\s\S]*?)\n\s+\]\.filter\(Boolean\);/.exec(source)?.[1];
  if (!block) throw new Error('Cannot verify pinned Playwright disabledFeatures');
  const features = JSON.parse(
    '[' +
      block
        .replace(/\/\/[^\r\n]*/g, '')
        .trim()
        .replace(/,$/, '') +
      ']',
  );
  if (JSON.stringify(features) !== JSON.stringify(DISABLED_FEATURES))
    throw new Error('Pinned Playwright disabledFeatures changed; review the upstream browser defaults');
}

const timeoutsInstalled = new WeakSet();

/** Fails when the pinned Playwright no longer resolves its default timeouts the way installTestTimeouts relies on. */
export function requirePinnedTimeoutDefaults(directory) {
  requirePinnedVersion(directory, 'the test timeout hook');
  const source = fs.readFileSync(path.join(directory, 'lib/coreBundle.js'), 'utf8');
  for (const needle of [
    'context.setDefaultTimeout(this._browserType._playwright._defaultContextTimeout);',
    'context.setDefaultNavigationTimeout(this._browserType._playwright._defaultContextNavigationTimeout);',
    'options = { ...this._playwright._defaultLaunchOptions, ...options };',
  ])
    if (!source.includes(needle))
      throw new Error('Pinned Playwright timeout defaults changed; review the test timeout hook');
}

/**
 * Tests carry no real timer on steps they do not assert: the runner's --test-timeout is the only hang guard. This removes
 * Playwright's default action, navigation, launch and connectOverCDP timeouts in the test process. An explicit per-call
 * timeout and an explicit page or context setDefaultTimeout or setDefaultNavigationTimeout still win: a navigation uses
 * the first default that is set of its page's navigation and action defaults, then its context's (0 here).
 */
export function installTestTimeouts(playwright, directory) {
  if (timeoutsInstalled.has(playwright)) return;
  requirePinnedTimeoutDefaults(directory);
  // Browser._setupBrowserContext applies these to every context of every launch and connection path.
  playwright._defaultContextTimeout = 0;
  playwright._defaultLaunchOptions = { ...playwright._defaultLaunchOptions, timeout: 0 };
  for (const type of [playwright.chromium, playwright.firefox, playwright.webkit]) {
    // connectOverCDP resolves its own 30 s default, outside the context settings.
    const connectOverCDP = type.connectOverCDP;
    type.connectOverCDP = function (target, options) {
      if (target && typeof target === 'object' && ('endpointURL' in target || 'wsEndpoint' in target))
        return connectOverCDP.call(this, { timeout: 0, ...target }, options);
      return connectOverCDP.call(this, target, { timeout: 0, ...options });
    };
  }
  timeoutsInstalled.add(playwright);
}

const exitSweepsInstalled = new WeakSet();
// The browser's children normally end with it, and its output then closes by itself. This is only how long that is
// awaited before the process table is read, which costs a process start; nothing is decided by it.
const CHILD_END_GRACE_MS = 500;

/** Fails when the pinned Playwright no longer hands out a launched browser's process the way installExitSweep relies on. */
export function requirePinnedBrowserProcess(directory) {
  requirePinnedVersion(directory, 'the browser exit sweep');
  const source = fs.readFileSync(path.join(directory, 'lib/coreBundle.js'), 'utf8');
  for (const needle of [
    'spawnedProcess.once("close", (exitCode, signal) => {',
    'this.instrumentation.onBrowserOpen(this);',
    'return dispatcherConnection._dispatcherByGuid.get(x._guid)._object;',
    'process: launchedProcess,',
  ])
    if (!source.includes(needle))
      throw new Error('Pinned Playwright browser process handling changed; review the browser exit sweep');
}

/**
 * The instant of a creation time of the process table ("yyyymmddHHMMSS.mmmmmm±UUU", local time and its offset from UTC
 * in minutes) in microseconds, or NaN for any other text. Two such texts do not compare as text once the offset
 * differs, as it does across a daylight-saving change.
 */
function createdAt(created) {
  const parts = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\.(\d{6})([+-]\d{3})$/.exec(created ?? '');
  if (!parts) return NaN;
  const [year, month, day, hour, minute, second, micro, offset] = parts.slice(1).map(Number);
  return (Date.UTC(year, month - 1, day, hour, minute, second) - offset * 60_000) * 1000 + micro;
}

/**
 * Of `rows` ({ pid, parent, created, commandLine }, one reading of the process table), the child processes that the
 * exited browser `pid` left behind. Only a Chromium child (`--type=`) of the browser's program counts. A process that
 * has the browser's number now was started after the browser's children, so only rows created before it were the
 * browser's; its own children are never selected. Where that order cannot be read from the table (a creation time
 * that is missing or has another form), nothing is selected.
 */
export function leftBehindChildren(rows, { pid, program }) {
  const holder = rows.find((row) => row.pid === pid);
  const name = path.win32.basename(program).toLowerCase();
  return rows.filter((row) => {
    if (row.parent !== pid || row.pid === pid) return false;
    if (holder && !(createdAt(row.created) < createdAt(holder.created))) return false;
    const [executable = '', ...rest] = String(row.commandLine ?? '').match(/"[^"]*"|\S+/g) ?? [];
    return (
      path.win32.basename(executable.replaceAll('"', '')).toLowerCase() === name &&
      rest.some((argument) => argument.startsWith('--type='))
    );
  });
}

/**
 * One reading of the Windows process table: `rows` for the process with this number and the processes it started, and
 * `end(pids)` to end some of those and finish the reading. Windows gives a process number to a new process as soon as
 * the old one is gone, so a number from a reading may belong to another process a moment later. The reader therefore
 * opens every child before it lists it, which keeps the number from being given away, lists it only when the opened
 * process is the one of the table (same start time), and ends through what it opened. The process that has the asked
 * number is listed whatever the table says of it, because its row is what keeps its children from being selected.
 */
function readChildProcesses(pid) {
  const script =
    `$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; $held = @{}; ` +
    `foreach ($p in ([wmisearcher]'SELECT ProcessId, ParentProcessId, CreationDate, CommandLine FROM Win32_Process ` +
    `WHERE ParentProcessId=${pid} OR ProcessId=${pid}').Get()) { ` +
    `if ($p.ProcessId -ne ${pid}) { try { ` +
    `$open = [Diagnostics.Process]::GetProcessById([int]$p.ProcessId); $null = $open.Handle; ` +
    `$made = [Management.ManagementDateTimeConverter]::ToDateTime($p.CreationDate); ` +
    `if ([math]::Abs(($open.StartTime - $made).TotalMilliseconds) -ge 1) { continue }; ` +
    `$held[[string]$p.ProcessId] = $open } catch { continue } }; ` +
    `[Console]::Out.WriteLine('{0}|{1}|{2}|{3}', $p.ProcessId, $p.ParentProcessId, $p.CreationDate, $p.CommandLine) }; ` +
    `[Console]::Out.WriteLine('.'); ` +
    `while ($null -ne ($id = [Console]::In.ReadLine())) { try { $held[$id].Kill() } catch { } }`;
  return new Promise((resolve) => {
    // A table that cannot be read selects nothing: the browser's close then waits for its children as it did before.
    const unread = () => resolve({ rows: [], end() {} });
    const reader = spawn(
      path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] },
    );
    reader.once('error', unread);
    reader.once('close', unread);
    reader.stdin.on('error', () => {}); // The reader ended before it was answered.
    let text = '';
    reader.stdout.setEncoding('utf8').on('data', (chunk) => {
      text += chunk;
      const lines = text.split(/\r?\n/);
      if (!lines.includes('.')) return;
      resolve({
        rows: lines
          .map((line) => /^(\d+)\|(\d+)\|([^|]*)\|(.*)$/.exec(line))
          .filter(Boolean)
          .map(([, own, parent, created, commandLine]) => ({
            pid: Number(own),
            parent: Number(parent),
            created,
            commandLine,
          }))
          .filter((row) => row.pid === pid || !Number.isNaN(createdAt(row.created))),
        // The reader ends when its input does, also when nothing is to be ended.
        end: (pids) => reader.stdin.end(pids.map((ended) => `${ended}\n`).join('')),
      });
    });
  });
}

// The processes this process started, from the moment each has its number.
let startedHere;
function watchStartedProcesses() {
  if (startedHere) return;
  startedHere = new Set();
  const start = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function spawn(...options) {
    try {
      return start.apply(this, options);
    } finally {
      for (const child of startedHere)
        if (child.exitCode !== null || child.signalCode !== null) startedHere.delete(child);
      if (this.pid) startedHere.add(this);
    }
  };
}

/** Whether a process that this process started, and that has not exited, has the number `pid`. */
function runsHere(pid) {
  for (const child of startedHere ?? [])
    if (child.pid === pid && child.exitCode === null && child.signalCode === null) return true;
  return false;
}

function endLeftBehindChildren(browserProcess, read, running) {
  if (!browserProcess?.pid || browserProcess.exitCode !== null || browserProcess.signalCode !== null) return;
  const browser = { pid: browserProcess.pid, program: browserProcess.spawnfile };
  browserProcess.once('exit', () => {
    const timer = setTimeout(async () => {
      const { rows, end } = await read(browser.pid);
      // Windows may have given the exited browser's number to a process this test started since, the next browser of
      // the same test included. The children of that number are then no longer told apart by the test's own knowledge,
      // only by the creation times of the table, so none is ended: the close waits for them as it would without a sweep.
      end(running(browser.pid) ? [] : leftBehindChildren(rows, browser).map((child) => child.pid));
    }, CHILD_END_GRACE_MS);
    browserProcess.once('close', () => clearTimeout(timer));
  });
}

/**
 * Windows only. On Windows a Chromium child does not end itself when it loses its browser: the sandbox's job object
 * is what ends it (content/child/child_thread_impl.cc; a child ends itself on a lost connection only on POSIX).
 * Playwright starts browsers without the sandbox, and with it the crash handler and the GPU process still stay. A
 * child that is left keeps running until it notices by itself, and one that was still starting never got its
 * connection and ends only at Chromium's 15 s connection timeout (kConnectionTimeoutS). Each of them holds the
 * browser's output pipes, and Playwright settles close() only when those have closed, so close() waits for the child
 * and the temporary profile stays in use.
 *
 * For every browser that Playwright launches in a test file's own process, the children still running after the
 * browser has exited are ended, which closes the pipes. Nothing else changes: close() still waits for the exit and for
 * the pipes (a child that is already ending closes them when it is gone), and the exit code and signal reach
 * Playwright as before. A command that a test starts is not a test file: it closes its browsers the way it does for a
 * user.
 *
 * A process of another browser that still runs is never ended. Its children have another parent number, except when
 * Windows gave the exited browser's number to it: then that browser is a process this test process started and that
 * runs (`running`, known without the process table from the moment it has its number), and nothing is ended.
 */
export function installExitSweep(
  playwright,
  directory,
  { platform = process.platform, main = process.argv[1], read = readChildProcesses, running = runsHere } = {},
) {
  if (platform !== 'win32' || !/\.test\.[cm]?js$/.test(main ?? '') || exitSweepsInstalled.has(playwright)) return;
  requirePinnedBrowserProcess(directory);
  if (running === runsHere) watchStartedProcesses();
  // The server-side Playwright announces every browser it launched; a browser it attached to has no process here.
  playwright._connection
    .toImpl(playwright)
    .instrumentation.addListener(
      { onBrowserOpen: (browser) => endLeftBehindChildren(browser.options.browserProcess?.process, read, running) },
      null,
    );
  exitSweepsInstalled.add(playwright);
}
