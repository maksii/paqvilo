// A port chosen here is released before another process binds it (a companion service, a browser's debugging port).
// The system hands every listen(0) and outgoing connection a port from its ephemeral range (Windows and macOS
// 49152-65535, Linux 32768-60999), so a released port of that range can belong to another socket before the consumer
// binds it. Ports below the range are only taken by programs that name them.
import fs from 'node:fs/promises';
import net from 'node:net';
import { randomInt } from 'node:crypto';

const FIRST = 20_000;
const END = 32_000;
const ATTEMPTS = 50;
// EACCES: Windows reserves port ranges (Hyper-V, WSL) that refuse a bind; such a port is skipped like a used one.
const UNAVAILABLE = new Set(['EADDRINUSE', 'EACCES']);

/** Why Windows refuses a port that no program uses, from the `code` of the failed listen; '' for any other failure. */
export const windowsRefusal = (port, code, platform = process.platform) =>
  platform === 'win32' && code === 'EACCES'
    ? `Windows refuses port ${port} (EACCES): it is often in a range reserved for Hyper-V, WSL or Docker, which "netsh int ipv4 show excludedportrange protocol=tcp" lists.`
    : '';

/** The code a listen on `port` fails with now, or null. */
async function listenError(port) {
  try {
    const server = await listen(port);
    await new Promise((resolve) => server.close(resolve));
    return null;
  } catch (error) {
    return error.code;
  }
}

/** windowsRefusal for a port that was found not available. */
export const askWindowsRefusal = async (port, { platform = process.platform, codeOf = listenError } = {}) =>
  platform === 'win32' ? windowsRefusal(port, await codeOf(port), platform) : '';

/** The first port of the Linux ephemeral range; null on other systems, which keep theirs above END. */
async function ephemeralStart() {
  try {
    return Number.parseInt(await fs.readFile('/proc/sys/net/ipv4/ip_local_port_range', 'utf8'), 10);
  } catch {
    return null;
  }
}

async function listen(port) {
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return server;
}

/**
 * Listens on an unused loopback port and returns the server, which holds the port until the caller closes it. A
 * container that moves its ephemeral range publishes that range, so the system chooses the port there.
 */
export async function holdLoopbackPort({ rangeStart = ephemeralStart, pick = () => randomInt(FIRST, END) } = {}) {
  const start = await rangeStart();
  if (start !== null && start < END) return listen(0);
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    try {
      return await listen(pick());
    } catch (error) {
      if (!UNAVAILABLE.has(error.code)) throw error;
    }
  }
  throw new Error(`No free loopback port found in ${FIRST}-${END - 1}.`);
}
