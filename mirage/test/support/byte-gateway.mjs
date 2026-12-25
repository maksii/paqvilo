// The user's own TLS gateway as a test needs it: it ends TLS and forwards the bytes as they are, the Host header included.
// It rewrites nothing, so every public address in an answer comes from the runtime.
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { ownedFixture } from '../../testing/owned-fixture.mjs';
import { createSelfSignedCertificate } from '../../lib/dataverse-tls.mjs';
import { jsonOf } from './signed-in-dataverse.mjs';

/** routes: { host name: loopback port }. Answers send(method, url, { token, body, headers, host }) for https URLs. */
export async function byteGateway(t, routes) {
  const certificate = createSelfSignedCertificate({ hosts: Object.keys(routes) });
  const sockets = new Set();
  const server = tls.createServer({ key: certificate.key, cert: certificate.cert }, (client) => {
    const target = net.connect(routes[client.servername], '127.0.0.1');
    for (const [socket, other] of [
      [client, target],
      [target, client],
    ]) {
      sockets.add(socket);
      socket.on('error', () => other.destroy());
      socket.on('close', () => other.destroy());
      socket.pipe(other);
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address();
  const send = (method, address, { token, body, headers = {} } = {}) => {
    const url = new URL(address);
    const content =
      body && typeof body === 'object' && !(body instanceof URLSearchParams) ? JSON.stringify(body) : body;
    return new Promise((resolve, reject) => {
      const request = https.request(
        {
          host: '127.0.0.1',
          port,
          servername: url.hostname,
          ca: certificate.cert,
          agent: false,
          method,
          path: url.pathname + url.search,
          headers: {
            host: url.host,
            ...(token && { authorization: `Bearer ${token}` }),
            ...(body instanceof URLSearchParams && { 'content-type': 'application/x-www-form-urlencoded' }),
            ...(content && typeof content === 'string' && content !== body && { 'content-type': 'application/json' }),
            ...headers,
          },
        },
        async (response) => {
          let text = '';
          for await (const chunk of response.setEncoding('utf8')) text += chunk;
          resolve({ status: response.statusCode, headers: response.headers, text, json: jsonOf(text) });
        },
      );
      request.on('error', reject);
      request.end(content === undefined ? undefined : String(content));
    });
  };
  return { port, send };
}
