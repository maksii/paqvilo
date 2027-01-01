import http from 'node:http';
import { once } from 'node:events';
import { drainFixture } from '../../mirage/testing/owned-fixture.mjs';

/**
 * Starts loopback HTTP servers for a test: the returned function takes a request handler and resolves with the origin
 * of its server. `owner` (ownedFixture(t)) closes them all, with their connections, when the test ends.
 */
export function loopbackServers(owner) {
  const servers = [];
  owner.add(() =>
    drainFixture(
      servers.map((server) => async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }),
    ),
  );
  return async (handler) => {
    const server = http.createServer(handler);
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return `http://127.0.0.1:${server.address().port}`;
  };
}
