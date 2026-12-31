// @test-kind contract: Paqvilo's runtime tells its administration listener from the portal's by the port a request arrived on, and keeps that port only while the listener listens on it: a listener that stops and listens again elsewhere is recognised on its new port.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSimulator } from '../api.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { writeFixtureFiles } from './support/pcf-fixture-files.mjs';

async function site(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'listener-port-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const files = {
    'portal/website.yml': 'adx_websiteid: invented-site\nadx_name: Invented widgets',
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    'portal/Home.webpage.copy.html': '<p>Invented widgets</p>',
  };
  await writeFixtureFiles(dir, files);
  const app = await createSimulator({ sourceDir: path.join(dir, 'portal'), projectRoot: dir, watch: false });
  ownedFixture(t).add(() => app.close());
  return app;
}

// GET / on a connection of its own to `port`, under the Host name the runtime gave the administration at start.
const root = (port, host) =>
  new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: '/', agent: false, headers: { host, connection: 'close' } }, (response) => {
        response.resume();
        response.on('end', () => resolve([response.statusCode, response.headers.location ?? null]));
      })
      .on('error', reject);
  });

// Takes `port` of the loopback address until the test ends, so that the system gives it to no listener that starts
// meanwhile. A port that something else has taken by then is as taken.
async function keepTaken(t, port) {
  const holder = net.createServer();
  ownedFixture(t).add(() => new Promise((resolve) => holder.close(() => resolve())));
  holder.listen({ host: '127.0.0.1', port });
  await once(holder, 'listening').catch((error) => {
    if (error.code !== 'EADDRINUSE') throw error;
  });
}

test('the administration listener is recognised by its port each time it starts to listen', async (t) => {
  const app = await site(t);
  const admin = app.adminServer,
    host = new URL(app.adminOrigin).host,
    first = admin.address().port;
  // The administration sends its root to the portal; the portal answers its own root with the home page.
  const administration = [302, `${app.url}/`];
  assert.deepEqual(await root(first, host), administration);
  assert.deepEqual(await root(first, host), administration, 'the port the runtime kept');
  assert.equal((await root(new URL(app.url).port, new URL(app.url).host))[0], 200);

  // Stopped, then listening on another port.
  admin.close();
  admin.closeAllConnections();
  await once(admin, 'close');
  await keepTaken(t, first);
  admin.listen({ host: '127.0.0.1', port: 0 });
  await once(admin, 'listening');
  const second = admin.address().port;
  assert.notEqual(second, first);
  assert.deepEqual(await root(second, host), administration, 'after it stopped and started');
  assert.deepEqual(await root(second, host), administration);

  // Told to stop and to listen again at once, without waiting for the end of the earlier listening.
  admin.close();
  // The earlier port is asked for before the listener asks for its new one, and both requests take the same steps: it is
  // taken first.
  const secondTaken = keepTaken(t, second);
  admin.listen({ host: '127.0.0.1', port: 0 });
  await Promise.all([secondTaken, once(admin, 'listening')]);
  const third = admin.address().port;
  assert.notEqual(third, second);
  assert.deepEqual(await root(third, host), administration, 'after it stopped and started at once');
  assert.deepEqual(await root(third, host), administration);
});
