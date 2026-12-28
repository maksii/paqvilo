// @test-kind contract: a request body over its limit is answered with 413 on both hosts, and its kept-alive connection serves the next request
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createSimulator } from '../api.mjs';
import { readRawBody } from '../lib/http-body.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

// One connection for every request of a client, as a keep-alive client uses it.
function client(t, origin) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const sockets = new Set();
  const send = (method, route, { headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const request = http.request(new URL(route, origin), { agent, method, headers, signal: t.signal }, (response) => {
        let text = '';
        response.setEncoding('utf8').on('data', (chunk) => (text += chunk));
        response.on('end', () => resolve({ status: response.statusCode, text })).on('error', reject);
      });
      request.on('socket', (socket) => sockets.add(socket)).on('error', reject);
      request.end(body);
    });
  return { send, sockets };
}

for (const host of ['Power Pages', 'standalone'])
  test(`${host}: writes after a refused body are answered on the same connection`, { timeout: 60_000 }, async (t) => {
    const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'refused-body-'));
    const owned = ownedFixture(t);
    owned.remove(() => fs.rm(root, { recursive: true, force: true }));
    await fs.mkdir(path.join(root, 'portal', 'web-pages'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'portal', 'website.yml'),
      'adx_name: Contoso\nadx_websiteid: 11111111-1111-4111-8111-111111111111\n',
    );
    const app = await createSimulator({
      ...(host === 'standalone'
        ? { runtime: { kind: 'dataverse-api' }, projectRoot: root, dataverse: { enabled: true, port: 0, tls: false } }
        : { sourceDir: path.join(root, 'portal') }),
      port: 0,
      watch: false,
    });
    owned.add(() => app.close());
    const { send, sockets } = client(t, app.url);
    const { csrf } = JSON.parse((await send('GET', '/_sim/api/status')).text);
    const headers = { 'content-type': 'application/json', 'x-sim-csrf': csrf };
    const large = JSON.stringify({ name: 'x'.repeat(9 * 1024 * 1024) });
    // Each route has a body reader of its own.
    for (const [method, route] of [
      ['PATCH', '/_sim/api/config'],
      ['PUT', '/_sim/api/trace/settings'],
      ['PATCH', '/_sim/api/config'],
    ]) {
      const refused = await send(method, route, { headers, body: large });
      assert.equal(refused.status, 413, refused.text);
      assert.equal(JSON.parse(refused.text).error.code, 'PayloadTooLarge');
      assert.equal((await send('GET', '/_sim/api/status')).status, 200);
    }
    assert.equal(sockets.size, 1, 'the connection was kept');
  });

test('the rest of a refused body is dropped while the sender still writes it', { timeout: 60_000 }, async (t) => {
  let received = 0;
  const server = http.createServer(async (request, response) => {
    try {
      const bytes = await readRawBody(request, { maximum: 1024, tooLarge: () => new Error('too large') });
      response.end(String(bytes.length));
    } catch (error) {
      request.on('data', (chunk) => (received += chunk.length));
      response.writeHead(413).end(error.message);
    }
  });
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const { send, sockets } = client(t, origin);
  const answered = await send('POST', '/', { body: Buffer.alloc(8 * 1024 * 1024) });
  assert.deepEqual([answered.status, answered.text], [413, 'too large']);
  assert.equal((await send('POST', '/', { body: 'four' })).text, '4');
  assert.equal(sockets.size, 1);
  assert.ok(received > 0);
});
