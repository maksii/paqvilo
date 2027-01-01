// Stat-keyed caches never reuse a file changed within the racy window (lense/file-cache.mjs): a same-size rewrite in
// one file-time tick keeps every stat field. These helpers control that window in tests.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Well past the 2 s racy window of lense/file-cache.mjs (kept private there), with room for slow test hosts.
const SETTLED_OFFSET_MS = 60_000;

/**
 * Fixtures written moments ago are judged as an unchanged tree is once the racy window has passed. Restore the real
 * clock (the returned mock) before an edit the test expects to be detected: under the shifted clock a same-size
 * rewrite in the same file-time tick is indistinguishable from the settled file.
 */
export function settleFileTimes(t) {
  const now = Date.now;
  return t.mock.method(Date, 'now', () => now() + SETTLED_OFFSET_MS).mock;
}

/**
 * Waits until the file system dates a write later than `time` (milliseconds). Linux dates a file with the last tick of
 * its timer, 1 to 10 ms and more before the clock of the process: a file written right after a watcher started then
 * counts as written before it. Pass the real time: a clock that settleFileTimes moved is a minute ahead of the files.
 */
export function passFileClock(time) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-clock-'));
  const written = path.join(dir, 'written');
  try {
    do fs.writeFileSync(written, '');
    while (fs.statSync(written).ctimeMs <= time);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Waits until both clocks have passed the times of the files below `dir`. On Windows the process clock can be up to one
 * tick behind the clock of the file system: a file written just before a watcher starts then counts as changed after it.
 * The file system's clock goes on in ticks: a rewrite with as many bytes in the tick of the write before it keeps every
 * stat field, so no comparison finds it.
 */
export function passFileTimes(dir) {
  const entries = fs.readdirSync(dir, { recursive: true, withFileTypes: true });
  const times = entries
    .filter((entry) => entry.isFile())
    .map((entry) => fs.statSync(path.join(entry.parentPath, entry.name)).ctimeMs);
  const newest = Math.max(0, ...times);
  while (Date.now() < newest);
  passFileClock(newest);
}

/**
 * Waits until the system has reported what was written in `dir`. macOS reports a write some milliseconds late, also to a
 * watch that began after it: a fixture written just before a start then counts as edited. Reports keep their order, so
 * the one about a file written last shows that the others are out.
 */
export async function passFileEvents(dir) {
  const last = path.join(dir, 'last-write.tmp');
  const watcher = fs.watch(dir);
  const reported = new Promise((resolve, reject) => {
    watcher.on('error', reject);
    watcher.on('change', (_event, name) => name === path.basename(last) && resolve());
  });
  // The first write can come before the watch is at work: write until one is reported.
  const writing = setInterval(() => fs.writeFileSync(last, String(Date.now())), 20);
  try {
    await reported;
  } finally {
    clearInterval(writing);
    watcher.close();
  }
}

/** The same for child Node processes, including ones they start: the environment with an --import of a shifted clock. */
export const settledClockEnv = (env = process.env) => ({
  ...env,
  // No spaces: NODE_OPTIONS separates options at spaces.
  NODE_OPTIONS:
    `${env.NODE_OPTIONS ?? ''} --import=data:text/javascript,Date.now=(n=>()=>n()+${SETTLED_OFFSET_MS})(Date.now);`.trim(),
});

/**
 * Every stat reports modification and change time `timeMs`, as if all writes landed in one tick: a regression for
 * same-tick rewrites then fails deterministically on any file system. `timeMs` older than the racy window instead
 * proves that settled files are still reused.
 */
export function freezeFileTimes(t, timeMs = Date.now()) {
  const freeze = (stat) => {
    if (stat && typeof stat.mtimeNs === 'bigint') {
      stat.mtimeMs = stat.ctimeMs = BigInt(timeMs);
      stat.mtimeNs = stat.ctimeNs = BigInt(timeMs) * 1_000_000n;
    } else if (stat) stat.mtimeMs = stat.ctimeMs = timeMs;
    return stat;
  };
  for (const name of ['statSync', 'lstatSync', 'fstatSync']) {
    const original = fs[name];
    t.mock.method(fs, name, (...args) => freeze(original(...args)));
  }
  for (const name of ['stat', 'lstat']) {
    const original = fs.promises[name];
    t.mock.method(fs.promises, name, async (...args) => freeze(await original(...args)));
  }
}

/** freezeFileTimes at a time older than the racy window. */
export const freezeSettledFileTimes = (t) => freezeFileTimes(t, Date.now() - SETTLED_OFFSET_MS);

/** Rewrites `file` in place with as many bytes, which `change` edits, and keeps its times. Answers the bytes it had. */
export async function rewriteWithSameTimes(file, change) {
  const handle = await fs.promises.open(file, 'r+');
  try {
    const { atime, mtime } = await handle.stat();
    const original = await handle.readFile();
    const changed = Buffer.from(original);
    change(changed);
    await handle.write(changed, 0, changed.length, 0);
    await handle.utimes(atime, mtime);
    return original;
  } finally {
    await handle.close();
  }
}
