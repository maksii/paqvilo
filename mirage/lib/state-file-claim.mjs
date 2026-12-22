import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { usedOnOtherHost } from './offline-state.mjs';
import { requiredArgument } from './required-argument.mjs';
import { privateSocketFolder, unixSocketFits } from './socket-path.mjs';
import { startsBeside, undoOfStart } from './start-writes.mjs';

/*
 * One runtime writes a state file. The writer lock beside the file is held only while a save runs, and the ownership
 * records of `mirage start` are per project folder and unknown to `mirage serve`, so two runtimes could open one state
 * file and overwrite each other's saves without either being told. A runtime that persists its state therefore claims
 * the file for as long as it runs: it listens on a local endpoint named after the file (a named pipe on Windows, a
 * socket elsewhere). The operating system releases the endpoint when the process ends, however it ends, so a
 * claim never outlives its runtime and no process number has to be judged. A second runtime finds the endpoint taken,
 * reads from it who holds the file, and refuses to start.
 *
 * A killed process leaves the file of its socket behind, which the next claim removes. Between seeing that nobody
 * listens and listening itself, another claim could do the same and lose its new socket, so claims of one account take
 * turns under a kernel lock (`inTurn`), which also ends with the process that holds it.
 */

/** The option under which createSimulator hands a host the claim it took, for the host's close to release. */
export const STATE_CLAIM = Symbol('state file claim');

/**
 * The option that tells createSimulator that a project file names the state file: the runtime then claims its folder too.
 * File bytes, caches and keys lie beside the state file, so two such projects cannot share one folder.
 */
export const OWN_STATE_FOLDER = Symbol('state folder of its own');
// The name whose claim stands for the folder; no file of this name exists.
const STATE_FOLDER_CLAIM = '.state-folder';
const LINGER_MS = 2000; // how long a process that asked for the holder may keep the answer unread once the claim ends

/**
 * The folder of this account's claims: its private folder in /tmp, which does not depend on TMPDIR (two runtimes may have
 * set it differently) and which no other account can enter. Where /tmp cannot be used, the temporary folder.
 */
async function claimFolder(tmpdir, shared) {
  try {
    return shared();
  } catch (error) {
    if ((await fs.realpath(tmpdir).catch(() => tmpdir)) === (await fs.realpath('/tmp').catch(() => '/tmp')))
      throw error;
    return tmpdir;
  }
}

/**
 * The file name as the folder stores it. macOS opens `STATE.json` for `state.json` too, and a save keeps the stored name.
 * Only the letter case is taken over: a link keeps its own name.
 */
async function storedName(file) {
  const name = path.basename(file);
  const stored = path.basename(await fs.realpath(file).catch(() => name));
  return stored.toLowerCase() === name.toLowerCase() ? stored : name;
}

/**
 * The endpoints of the claim on `stateFile`: the same for every spelling of the path that names the same file. Outside
 * Windows the first is the account's own; Mirage 0.9.8 and earlier, and runtimes of other accounts, meet in the temporary
 * folder, so the one there is claimed as well.
 */
export async function stateFileEndpoints(
  stateFile,
  { platform = process.platform, tmpdir = os.tmpdir(), shared = privateSocketFolder } = {},
) {
  const resolved = path.resolve(stateFile);
  // The folder may be reached through a link or another letter case; the file itself may not exist yet.
  const folder = await fs.realpath(path.dirname(resolved)).catch(() => path.dirname(resolved));
  const real = path.join(folder, await storedName(resolved));
  const key = crypto
    .createHash('sha256')
    .update(platform === 'win32' ? real.toLowerCase() : real)
    .digest('hex')
    .slice(0, 32);
  if (platform === 'win32') return [String.raw`\\.\pipe\paqvilo-state-` + key];
  const name = `paqvilo-state-${key}.sock`;
  const own = path.posix.join(await claimFolder(tmpdir, shared), name);
  const earlier = path.posix.join(tmpdir, name);
  return [...new Set([own, ...(unixSocketFits(earlier, platform) ? [earlier] : [])])];
}

/** " (pid N, url)" of the runtime that holds a claim, as far as it said who it is. */
function holderText(holder) {
  if (!holder?.pid) return '';
  return holder.url ? ` (pid ${holder.pid}, ${holder.url})` : ` (pid ${holder.pid})`;
}

const inUse = (stateFile, holder) =>
  Object.assign(
    new Error(
      `The state file ${stateFile} is in use by another Mirage runtime${holderText(holder)}. Two runtimes cannot write one state file: each would overwrite the other's saves. Stop that runtime, or start this one with --state <other file>.`,
    ),
    { status: 409, code: 'StateFileInUse', holder: holder ?? null },
  );

const folderInUse = (stateFile, holder) =>
  Object.assign(
    new Error(
      `The folder of the state file ${stateFile} is in use by another Mirage runtime${holderText(holder)}. File bytes, caches and keys lie beside a state file, so the stateFile of each project needs a folder of its own, such as .paqvilo/<project>/state.json. Stop that runtime, or change stateFile in one of the project files.`,
    ),
    { status: 409, code: 'StateFolderInUse', holder: holder ?? null },
  );

// How a connection fails when nobody listens. Any other failure (another account's socket) is somebody.
const NOBODY = new Set(['ECONNREFUSED', 'ENOENT', 'ENOTSOCK']);

/**
 * What the holder of `endpoint` says about itself, or `{}` when it says nothing readable; null when nobody holds it, and
 * `{ unknown: true }` when no connection came about in time, which a busy holder and a free name have in common.
 */
function askHolder(endpoint, { connect = net.connect, timeoutMs = 2000 } = {}) {
  return new Promise((resolve) => {
    let text = '';
    let connected = false;
    const socket = connect(endpoint);
    const finish = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => finish(connected ? {} : { unknown: true }));
    socket.on('connect', () => {
      connected = true;
    });
    socket.on('data', (chunk) => {
      text += chunk;
    });
    socket.on('error', (error) => finish(connected || !NOBODY.has(error.code) ? {} : null));
    socket.on('close', () => {
      if (!connected) return resolve(null);
      try {
        return resolve(JSON.parse(text));
      } catch {
        return resolve({});
      }
    });
  });
}

/**
 * The running Mirage that holds `file`, as `{ pid, url }`, or null when none does. `url` is null while that runtime still
 * starts or serves no address, and both are null for a holder that does not say who it is. `unknown: true` beside them
 * means that this cannot be told: the holder's address did not answer in time, or a runtime on another host uses the file.
 */
export async function stateFileHolder(file = requiredArgument('stateFileHolder(file)', 'a state file path')) {
  if (typeof file !== 'string' || !file) throw new TypeError('stateFileHolder(file) takes a state file path.');
  for (const endpoint of await stateFileEndpoints(file)) {
    const holder = await askHolder(endpoint);
    if (holder)
      return { pid: holder.pid ?? null, url: holder.url ?? null, ...(holder.unknown ? { unknown: true } : {}) };
  }
  return (await usedOnOtherHost(file)) ? { pid: null, url: null, unknown: true } : null;
}

/** Whether nobody listens on the socket `address`. */
const abandoned = (address) =>
  new Promise((resolve) => {
    const socket = net.connect(address);
    socket.once('connect', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', (error) => resolve(NOBODY.has(error.code)));
  });

/**
 * Runs `work` while no other process of this account runs one. SQLite holds a kernel lock on the file for it (Node has
 * no call for that, and macOS no command), and the kernel releases the lock of a process that is killed.
 */
async function inTurn(work) {
  const { DatabaseSync } = await import('node:sqlite');
  const lock = new DatabaseSync(
    path.posix.join(await claimFolder(os.tmpdir(), privateSocketFolder), 'state-claims.lock'),
  );
  const SQLITE_BUSY = 5;
  // A turn takes milliseconds; only a suspended process keeps one this long.
  const stuck = Date.now() + 60_000;
  try {
    for (let held = false; !held;) {
      try {
        lock.exec('BEGIN EXCLUSIVE');
        held = true;
      } catch (error) {
        if (error.errcode !== SQLITE_BUSY) throw error;
        if (Date.now() > stuck)
          throw new Error(
            'Another Mirage of this account is suspended while it starts; end it, then start this one again.',
            {
              cause: error,
            },
          );
        await delay(5);
      }
    }
    return await work();
  } finally {
    lock.close();
  }
}

/**
 * Claims `stateFile` for this process until `release()`. Rejects with 409 `StateFileInUse`, naming the holder, when
 * another runtime holds it. `describe(info)` sets what this holder tells a later claimant (`{ pid, url }`). With
 * `ownFolder` it claims the folder as well, and rejects with 409 `StateFolderInUse` when another such claim holds that.
 */
export async function claimStateFile(stateFile, { ownFolder = false } = {}) {
  const fileAddresses = await stateFileEndpoints(stateFile);
  const folder = path.join(path.dirname(path.resolve(stateFile)), STATE_FOLDER_CLAIM);
  const addresses = [...fileAddresses, ...(ownFolder ? await stateFileEndpoints(folder) : [])];
  let info = { pid: process.pid };
  const sockets = new Set();
  const listen = (address) =>
    new Promise((resolve, reject) => {
      const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => {});
        socket.end(`${JSON.stringify(info)}\n`);
      });
      server.once('error', reject);
      server.listen(address, () => {
        server.off('error', reject);
        server.on('error', () => {});
        server.unref();
        resolve(server);
      });
    });
  const servers = [];
  const release = async () => {
    const closed = servers.splice(0).map((server) => new Promise((resolve) => server.close(() => resolve())));
    // A process that asked and was suspended since never ends its side, and may not even take the answer.
    for (const socket of sockets) socket.destroySoon();
    let late;
    const cutOff = new Promise((resolve) => {
      late = setTimeout(() => {
        for (const socket of sockets) socket.destroy();
        resolve();
      }, LINGER_MS);
    });
    await Promise.race([Promise.all(closed), cutOff]);
    clearTimeout(late);
  };
  /** Listens on every address, or returns the one that somebody else holds. */
  const take = async () => {
    for (const address of addresses) {
      try {
        // A named pipe ends with its process; a socket leaves its file.
        if (process.platform !== 'win32' && (await abandoned(address))) {
          const removed = await fs.rm(address, { force: true }).then(
            () => true,
            () => false,
          );
          // Another account's leftover in the shared temporary folder: nobody holds the file through it.
          if (!removed && servers.length) continue;
        }
        servers.push(await listen(address));
      } catch (error) {
        await release();
        if (error.code === 'EADDRINUSE') return address;
        throw error;
      }
    }
    return null;
  };
  const held = await (process.platform === 'win32' ? take() : inTurn(take));
  if (held) throw (fileAddresses.includes(held) ? inUse : folderInUse)(stateFile, await askHolder(held));
  return {
    describe: (next) => {
      info = { pid: process.pid, ...next };
    },
    release,
  };
}

/**
 * A claim on `stateFile` that is taken when the runtime first needs the file (`take()`), so a start refused for another
 * reason (an invalid option) says that reason; `describe` and `release` do nothing before it is taken. `prepare` runs
 * under the new claim, before the runtime reads the file; when it fails, the claim is given back. The release of a start
 * that has not succeeded first puts back what that start wrote (start-writes.mjs).
 */
export function deferredStateClaim(stateFile, { prepare, ownFolder } = {}) {
  const undo = undoOfStart();
  let taking = null;
  let info = null;
  return {
    take: () =>
      (taking ??= claimStateFile(stateFile, { ownFolder }).then(async (claim) => {
        if (info) claim.describe(info);
        try {
          await startsBeside(stateFile);
          await prepare?.();
        } catch (error) {
          await undo().finally(claim.release);
          throw error;
        }
        return claim;
      })),
    describe: (next) => {
      info = next;
      void taking?.then(
        (claim) => claim.describe(next),
        () => {},
      );
    },
    release: async () => {
      const claim = await taking?.catch(() => null);
      taking = null;
      // What a start without success wrote goes while nobody else can open the file.
      if (claim) await undo().finally(claim.release);
    },
  };
}
