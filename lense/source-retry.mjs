// Saved files that cannot be read yet. Used by Lense and both Mirage hosts.
//
// An editor, a virus scanner or a synchronisation client can hold a file for a moment after a save, and letting go of it
// raises no file event. So a reload that could not read its files asks again by itself.
import fsSync from 'node:fs';
import fs from 'node:fs/promises';

const HELD = new Set(['EBUSY', 'EPERM', 'EACCES']);
const RETRY_DELAYS_MS = [250, 500, 1000, 2000, 4000];
// Afterwards only the held files are looked at, not the sources.
const HELD_CHECK_MS = 30_000;
const FILES_AT_ONCE = 32;
// A named pipe is opened without waiting for the program that writes it. Windows has no such flag.
const READ_AT_ONCE = fsSync.constants.O_RDONLY | (fsSync.constants.O_NONBLOCK ?? 0);

// A missing file was removed, which is a change like any other. Windows refuses to open a folder with the code of a held file.
function holdFrom(file, error) {
  if (!HELD.has(error.code)) return null;
  try {
    if (!fsSync.statSync(file).isFile()) return null;
  } catch {
    /* its folder refuses to be read */
  }
  return { file, code: error.code };
}

async function holdOf(file) {
  let handle;
  try {
    handle = await fs.open(file, READ_AT_ONCE);
    if (!(await handle.stat()).isFile()) return null;
    // A lock on a part of the file lets it be opened, but not read.
    await handle.read(Buffer.alloc(1), 0, 1, 0);
    return null;
  } catch (error) {
    return holdFrom(file, error);
  } finally {
    await handle?.close();
  }
}

/** Those of `files` that exist and cannot be read now, as `{ file, code }`. */
export async function heldFiles(files) {
  const held = [];
  for (let index = 0; index < files.length; index += FILES_AT_ONCE)
    held.push(...(await Promise.all(files.slice(index, index + FILES_AT_ONCE).map(holdOf))).filter(Boolean));
  return held;
}

function holdOfSync(file) {
  let descriptor;
  try {
    descriptor = fsSync.openSync(file, READ_AT_ONCE);
    if (!fsSync.fstatSync(descriptor).isFile()) return null;
    fsSync.readSync(descriptor, Buffer.alloc(1), 0, 1, 0);
    return null;
  } catch (error) {
    return holdFrom(file, error);
  } finally {
    if (descriptor !== undefined) fsSync.closeSync(descriptor);
  }
}

/** The same at once, for a caller that starts its work in the turn it was asked to. */
export const heldFilesSync = (files) => files.map(holdOfSync).filter(Boolean);

export function heldFileError([{ file, code }, ...others]) {
  const more = others.length ? ` and ${others.length} more` : '';
  return Object.assign(
    new Error(
      `${file}${more} cannot be read now (${code}): another program holds it, or its permissions refuse it. The previous sources stay in force.`,
    ),
    { status: 409, code: 'SOURCE_FILE_HELD' },
  );
}

/**
 * Asks for another reload after one that failed: `run()` after each of `delays`, then no more, except that `files()`
 * (what the reload has still to read) are checked every `heldDelay` while one of them is held.
 */
export function createSourceRetry({ run, files, delays = RETRY_DELAYS_MS, heldDelay = HELD_CHECK_MS }) {
  let attempts = 0,
    timer = null,
    turn = 0,
    looking = null,
    lastFailure = null,
    closed = false;
  const stop = () => {
    turn++;
    clearTimeout(timer);
    timer = null;
  };
  const after = (delay, work) => {
    timer = setTimeout(() => {
      timer = null;
      work();
    }, delay);
    timer.unref?.();
  };
  const checkLater = () => after(heldDelay, () => look((held) => (held ? checkLater() : run())));
  /**
   * Looks at the files and does `next(held)`. Until then the look is what is still to come. A reload that began
   * meanwhile decides what comes next instead.
   */
  const look = async (next) => {
    const mine = turn;
    looking = mine;
    try {
      const held = await heldFiles(files());
      if (!closed && mine === turn) next(held.length > 0);
    } finally {
      if (looking === mine) looking = null;
    }
  };
  return {
    /** A held file still delays the reload. Later the others are read without it, so it cannot block them for good. */
    get waits() {
      return attempts < delays.length;
    },
    /** Another reload will come by itself. */
    get pending() {
      return timer !== null || looking === turn;
    },
    /** A reload begins: it is the one that was still to come. */
    started: stop,
    /** `held`: what heldFiles() found when the reload began. */
    async failed(held = []) {
      stop();
      if (closed) return;
      if (attempts < delays.length) after(delays[attempts++], run);
      else if (held.length) checkLater();
      else await look((isHeld) => isHeld && checkLater());
    },
    /** With `held` files left out, those are still to be read: the attempts go on. */
    succeeded(held = []) {
      if (held.length) return;
      stop();
      attempts = 0;
      lastFailure = null;
    },
    /** False for a further attempt that failed as the one before did: that is said once. */
    isNews(error) {
      const news = lastFailure !== error.message;
      lastFailure = error.message;
      return news;
    },
    close() {
      closed = true;
      stop();
    },
  };
}
