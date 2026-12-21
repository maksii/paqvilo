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
