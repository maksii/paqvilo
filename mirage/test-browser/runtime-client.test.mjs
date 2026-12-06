// @test-kind contract: running-runtime session clients and owned shell-capture lifecycle.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { createSimulator } from '../server.mjs';
import { connectRuntime } from '../testing.mjs';
import { captureShell } from '../capture-shell.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

test('running-runtime client signs a Playwright context in and out with the configured persona', async () => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-runtime-client-'));
  let simulator, browser;
  try {
    await fs.writeFile(path.join(root, 'website.yml'), 'adx_name: Invented\nadx_websiteid: invented\n');
    simulator = await createSimulator({
      sourceDir: root,
      watch: false,
      initial: {
        mappings: { contact: { idColumn: 'contactid' } },
        tables: { contact: [{ contactid: 'synthetic', fullname: 'Synthetic' }] },
        simulator: { identity: { contactId: 'synthetic', roles: ['Tester'], roleSource: 'override' } },
      },
    });
    browser = await chromium.launch(browserLaunchOptions({ headless: true }));
    const context = await browser.newContext();
    try {
      const client = await connectRuntime({ origin: simulator.url, timeoutMs: 0 });
      await client.signIn(context, { configuredPersona: true });
      let session = await (await context.request.get(simulator.url + '/_sim/api/session')).json();
      assert.equal(session.contactId, 'synthetic');
      assert.deepEqual(session.roles, ['Tester']);
      await client.signOut(context);
      session = await (await context.request.get(simulator.url + '/_sim/api/session')).json();
      assert.equal(session.signedIn, false);
    } finally {
      await context.close();
    }
  } finally {
    try {
      await browser?.close();
      await simulator?.close();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

// @test-kind contract+security: the owned anonymous browser starts without cookies and its CDP listener closes after capture.
test('shell capture owns an anonymous temporary CDP browser and closes it after local capture', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-owned-capture-'));
  const echo = http.createServer((request, response) => {
    if (request.url === '/issue') response.setHeader('set-cookie', 'invented-session=owned; Path=/; HttpOnly');
    response.setHeader('content-type', 'application/json');
    response.end(
      JSON.stringify({ cookie: request.headers.cookie ?? null, authorization: request.headers.authorization ?? null }),
    );
  });
  await new Promise((resolve) => echo.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(
    () =>
      new Promise((resolve) => {
        echo.closeAllConnections();
        echo.close(resolve);
      }),
  );
  const echoUrl = `http://127.0.0.1:${echo.address().port}`;
  let attached, endpoint, browserSocket;
  const bridge = {
    origin: 'https://invented.example.test',
    context: null,
    configure(value) {
      this.origin = value.origin;
    },
    status() {
      return { connected: Boolean(this.context), origin: this.origin };
    },
    async connect(cdp) {
      endpoint = cdp;
      browserSocket = (await (await fetch(new URL('/json/version', cdp))).json()).webSocketDebuggerUrl;
      const browser = await chromium.connectOverCDP(cdp);
      attached = browser;
      // Resolves with the browser when its connection ends; close() clears the reference to it.
      this.disconnected = new Promise((resolve) => browser.once('disconnected', () => resolve(browser)));
      assert.equal(browser.contexts().length, 1);
      this.context = attached.contexts()[0];
      // Preserve the zero-cookie assertion without dumping credentials if Edge implicitly signs the profile in.
      assert.equal((await this.context.cookies()).length, 0, 'the owned capture browser must begin without cookies');
      assert.deepEqual(await (await this.context.request.get(echoUrl)).json(), { cookie: null, authorization: null });
      await this.context.request.get(echoUrl + '/issue');
      assert.deepEqual(await (await this.context.request.get(echoUrl)).json(), {
        cookie: 'invented-session=owned',
        authorization: null,
      });
      return this.status();
    },
    async close() {
      await attached?.close();
      attached = null;
      this.context = null;
    },
    async request(route) {
      return route === '/'
        ? {
            status: 200,
            headers: { 'content-type': 'text/html' },
            body: Buffer.from(
              '<html><head><link rel="stylesheet" href="/theme.css"><script src="/jquery.min.js"></script></head><body>Invented</body></html>',
            ),
          }
        : {
            status: 200,
            headers: { 'content-type': route.endsWith('.css') ? 'text/css' : 'text/javascript' },
            body: Buffer.from(route.endsWith('.css') ? 'body{color:blue}' : 'window.jQuery={};'),
          };
    },
  };
  try {
    await fs.mkdir(path.join(root, 'portal/web-pages'), { recursive: true });
    await fs.writeFile(path.join(root, 'portal/website.yml'), 'adx_name: Invented\nadx_websiteid: invented\n');
    await fs.writeFile(
      path.join(root, 'portal/web-pages/home.webpage.yml'),
      'adx_name: Home\nadx_webpageid: home\nadx_partialurl: /\n',
    );
    await fs.writeFile(
      path.join(root, 'paqvilo.config.yml'),
      'sourceRoot: .\nsites:\n  invented:\n    source: portal\n    environments: { dev: https://invented.example.test }\n    mirage: { port: 0 }\n',
    );
    const report = await captureShell({
      config: path.join(root, 'paqvilo.config.yml'),
      site: 'invented',
      createLocalSimulator: (options) => createSimulator({ ...options, liveBridge: bridge }),
    });
    assert.equal(report.complete, true);
    assert.equal(bridge.context, null);
    // The owned browser no longer listens on its CDP port: the raw socket is refused, judged by error code. The freed
    // port can be handed to another listener of the machine at once (Windows reuses an ephemeral port, and other
    // browsers of the test run listen on one): whatever answers there then is not that browser.
    const port = Number(new URL(endpoint).port);
    const outcome = await new Promise((resolve) => {
      const socket = net.connect(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.destroy();
        resolve('connected');
      });
      socket.once('error', (error) => {
        socket.destroy();
        resolve(error.code);
      });
    });
    if (outcome === 'connected') {
      const answer = await fetch(new URL('/json/version', endpoint))
        .then((response) => response.json())
        .catch(() => null);
      assert.notEqual(answer?.webSocketDebuggerUrl, browserSocket, 'the owned browser still listens on its CDP port');
    } else assert.equal(outcome, 'ECONNREFUSED', 'the owned browser no longer listens on its CDP port');
    // The bridge's connection to the owned browser has ended.
    const closed = await bridge.disconnected;
    assert.equal(closed.isConnected(), false);
  } finally {
    await bridge.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
