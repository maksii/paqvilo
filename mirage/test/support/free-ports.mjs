// Loopback ports that were free a moment ago, for runtimes that have to know each other's address before they start.
import { holdLoopbackPort } from '../../lib/loopback-port.mjs';

export async function freePorts(count) {
  const servers = [];
  try {
    while (servers.length < count) servers.push(await holdLoopbackPort());
    return servers.map((server) => server.address().port);
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  }
}
