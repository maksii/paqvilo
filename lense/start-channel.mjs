// The channel on which a starting Mirage runtime tells the toolkit command that started it what happens: its start-up
// phases, that its event loop turns, and that it is ready. The command waits for these announcements instead of
// looking at files at intervals, so a start costs no polling and a slow host only delays the announcement.
//
// The command listens on a local endpoint of its own (a named pipe on Windows, a socket in a private temporary folder
// elsewhere) and names it to the runtime in START_CHANNEL_ENV. An announcement carries no authority: `ready` only makes
// the command read the discovery record and ask the runtime's status, which decide. Only Node built-ins are imported.
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { runtimeStartupEvent } from './startup-progress.mjs';
import { unixSocketFolder } from '../mirage/lib/socket-path.mjs';

/** The environment variable that names the command's endpoint to the runtime it starts. */
export const START_CHANNEL_ENV = 'MIRAGE_START_CHANNEL';
/** The one that names the folder where the command was given; the runtime itself runs in the folder of its catalogue. */
export const START_FOLDER_ENV = 'MIRAGE_START_FOLDER';

/**
 * Opens the command's endpoint. `next()` resolves with the next announcement ({ phase, elapsedMs }); repeated calls
 * before one arrives share the same wait, so a caller may race it against other events and ask again. `close()`
 * removes the endpoint; announcements a runtime still makes are then dropped on its side. With `keepConnections` the
 * connected runtime stays connected while this process runs, so it can follow it (launcher-link.mjs).
 * @returns {Promise<{address: string, next: () => Promise<{phase: string, elapsedMs: number}>, close: (options?: { keepConnections?: boolean }) => Promise<void>}>}
 */
export async function openStartChannel({ platform = process.platform, tmpdir = os.tmpdir() } = {}) {
  let directory = null,
    address;
  if (platform === 'win32') address = String.raw`\\.\pipe\paqvilo-start-${randomBytes(16).toString('hex')}`;
  else {
    // mkdtemp creates the folder for this user only, so no other account can reach the socket in it. The folder and
    // socket name must fit sun_path: a long TMPDIR falls back to /tmp.
    const tail = 'paqvilo-start-XXXXXX/channel.sock'.length;
    directory = await fs.mkdtemp(path.join(unixSocketFolder(tail, { platform, tmpdir }), 'paqvilo-start-'));
    address = path.join(directory, 'channel.sock');
  }
  const queue = [];
  let pending = null,
    wake = null;
  const announce = (event) => {
    if (!wake) {
      queue.push(event);
      return;
    }
    const resolve = wake;
    wake = null;
    pending = null;
    resolve(event);
  };
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding('utf8');
    let rest = '';
    socket.on('data', (chunk) => {
      const lines = (rest + chunk).split('\n');
      // A line is bounded like a progress line of the start-up log.
      rest = lines.pop().slice(-2048);
      for (const line of lines) {
        const event = runtimeStartupEvent(line);
        if (event) announce(event);
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(address, resolve);
    });
  } catch (error) {
    if (directory) await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  // The command's own work keeps it running; a forgotten endpoint must not.
  server.unref();
  let closed = null;
  return {
    address,
    next() {
      if (queue.length) return Promise.resolve(queue.shift());
      pending ??= new Promise((resolve) => {
        wake = resolve;
      });
      return pending;
    },
    close({ keepConnections = false } = {}) {
      closed ??= (async () => {
        for (const socket of sockets)
          if (keepConnections) socket.unref();
          else socket.destroy();
        // Closing completes with the last connection: a kept one is not waited for.
        const stopped = new Promise((resolve) => server.close(resolve));
        if (!keepConnections) await stopped;
        if (directory) await fs.rm(directory, { recursive: true, force: true });
      })();
      return closed;
    },
  };
}

/**
 * The runtime's side: returns `report(event)`, which sends one announcement to the command named by `address` and
 * does nothing when no command waits (a runtime started by hand) or the command has gone. Announcements made before
 * the connection is established are sent once it is. The connection never keeps the runtime running.
 */
export function startChannelReporter(address = process.env[START_CHANNEL_ENV]) {
  if (typeof address !== 'string' || !address) return () => {};
  let socket = net.connect(address);
  const gone = () => {
    socket = null;
  };
  socket.on('error', gone);
  socket.on('close', gone);
  socket.unref();
  return (event) => {
    socket?.write(`${JSON.stringify({ type: 'runtime-startup', ...event })}\n`);
  };
}
