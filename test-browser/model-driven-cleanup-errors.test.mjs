// @test-kind contract: Lense model-driven ownership and cleanup: owned resources disposed, external browsers kept, failures reported
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { chromium } from 'playwright-core';
import run from '../lense/commands/model-driven.mjs';

import { createStandaloneRuntime } from '../mirage/lib/standalone-runtime.mjs';
import { modelDrivenActionAvailability } from '../lense/model-driven-action-runner.mjs';
import { servesAgentSession } from './helpers/agent-endpoint.mjs';
import { PROFILE_RELEASE_RETRIES } from './helpers/profile-cleanup.mjs';
import { ANY_DEBUG_PORT_ARGS, devToolsPort } from './helpers/debug-port.mjs';
import { manualClock } from '../test/helpers/startup-page.mjs';

// The startup deadline of scenarios whose target phase stalls until cleanup. Each of them gives the run a clock that
// only the test moves (`startupClock`), so no real guard is armed: the deadline ends the start when the test expires
// it, never because the earlier phases (browser launch or CDP connection) took long on a slow host.
const STALLED_STARTUP_DEADLINE_MS = 30_000;

async function fixture(t, { resetDocument = false } = {}) {
  const owner = ownedFixture(t);
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-model-close-'));
  // Owned and external browser profiles live in this directory.
  owner.remove(() => fs.rm(directory, { recursive: true, force: true, ...PROFILE_RELEASE_RETRIES }));
  const solution = path.join(directory, 'solution');
  await fs.mkdir(path.join(solution, 'Other'), { recursive: true });
  await fs.mkdir(path.join(solution, 'WebResources'));
  await fs.writeFile(
    path.join(solution, 'Other/Solution.xml'),
    '<ImportExportXml><SolutionManifest><UniqueName>Invented</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  );
  await fs.writeFile(
    path.join(solution, 'WebResources/x_script.js.data.xml'),
    '<WebResource><Name>x_script.js</Name><WebResourceType>3</WebResourceType><FileName>WebResources/x_script.js</FileName></WebResource>',
  );
  await fs.writeFile(
    path.join(solution, 'WebResources/x_script.js'),
    'document.querySelector("h1").textContent="local";fetch("/observed");',
  );
  const project = path.join(directory, 'project.yml');
  await fs.writeFile(
    project,
    'version: 2\nruntime:\n  kind: model-driven\nmodelDriven:\n  trustedExtensions: true\nsolutions:\n  - id: invented\n    path: ./solution\n',
  );
  let releaseDocument, documentRequested, observed;
  const documentGate = new Promise((resolve) => {
    releaseDocument = resolve;
  });
  const requested = new Promise((resolve) => {
    documentRequested = resolve;
  });
  const applied = new Promise((resolve) => {
    observed = resolve;
  });
  const methods = [];
  // This fixture deliberately resets its document and rejects CONNECT traffic.
  // Closing those owned streams can report a peer reset on Windows. Keep the
  // allowance at this transport boundary; every other stream error still fails.
  const streamError = (cause) => {
    if (!['ECONNRESET', 'EPIPE'].includes(cause.code)) server.emit('error', cause);
  };
  const server = http.createServer((request, response) => {
    request.on('error', streamError);
    response.on('error', streamError);
    if (!request.url.startsWith('/')) return response.writeHead(403).end();
    methods.push(request.method);
    if (request.url.startsWith('/observed')) {
      observed();
      return response.writeHead(200).end('ok');
    }
    if (request.url.startsWith('/WebResources/x_script.js'))
      return response.writeHead(200, { 'content-type': 'text/javascript' }).end('window.native=true;');
    if (resetDocument && request.url.startsWith('/main.aspx')) {
      documentRequested();
      void documentGate.then(() => response.destroy());
      return;
    }
    response
      .writeHead(200, { 'content-type': 'text/html' })
      .end(
        '<!doctype html><title>Owned model close</title><h1>Initial</h1><script src="/WebResources/x_script.js"></script>',
      );
  });
  server.on('connection', (socket) => socket.on('error', streamError));
  server.on('connect', (_request, socket) => socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  owner.add(async () => {
    releaseDocument();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const channel = process.env.PAQVILO_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium');
  const network = {
    proxy: { server: origin, bypass: '127.0.0.1,localhost' },
    args: [
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
    ],
  };
  const agents = path.join(directory, '.paqvilo/agents');
  const blockDiscovery = async () => {
    const names = await fs.readdir(agents);
    const file = path.join(
      agents,
      names.find((name) => name.endsWith('.json')),
    );
    const discovery = JSON.parse(await fs.readFile(file, 'utf8'));
    await fs.unlink(file);
    await fs.mkdir(file);
    return { file, discovery };
  };
  return {
    owner,
    directory,
    project,
    origin,
    channel,
    network,
    requested,
    applied,
    releaseDocument,
    methods,
    agents,
    blockDiscovery,
  };
}

test('model-driven startup deadline disposes a late owned browser context before the run returns and leaves its sibling usable', async (t) => {
  const setup = await fixture(t);
  const browser = await chromium.launch({
    channel: setup.channel === 'chromium' ? undefined : setup.channel,
    headless: true,
  });
  setup.owner.add(() => browser.close());
  const sibling = await browser.newContext(),
    siblingPage = await sibling.newPage();
  await siblingPage.setContent('<input value="sibling draft">');
  // The test, not the host's speed, decides when the silence guard fires: the run's deadline reads this clock.
  const clock = manualClock();
  let late,
    lateClosed = false;
  t.mock.method(chromium, 'launchPersistentContext', async () => {
    // The silence guard ends the start while this owned launch is in flight; the launch then completes late.
    clock.expire(STALLED_STARTUP_DEADLINE_MS);
    late = await browser.newContext();
    late.once('close', () => {
      lateClosed = true;
    });
    return late;
  });
  const running = run(null, {
    project: setup.project,
    url: setup.origin,
    headless: true,
    browser: setup.channel,
    'startup-timeout': String(STALLED_STARTUP_DEADLINE_MS),
    startupClock: clock,
  });
  assert.equal(clock.armed, 1, 'run must create exactly one configured startup deadline timer');
  await assert.rejects(running, (error) => error.code === 'startup_timeout' && error.phase === 'browser setup');
  assert.ok(late, 'the owned launch completed after the deadline ended the start');
  assert.equal(lateClosed, true, 'the run returns only after its late owned context is closed');
  assert.equal(await siblingPage.locator('input').inputValue(), 'sibling draft');
  assert.equal(browser.isConnected(), true);
});

test('paired local-simulation panel opens on Mirage and stops without owning the underlying runtime', async (t) => {
  const setup = await fixture(t);
  const appId = '77777777-7777-4777-8777-777777777777';
  const solution = path.join(setup.directory, 'solution');
  for (const [relative, content] of [
    [
      'AppModules/x_workspace/AppModule.xml',
      `<AppModule><AppModuleId>${appId}</AppModuleId><UniqueName>x_workspace</UniqueName><AppModuleComponents><AppModuleComponent type="1" schemaName="x_item"/></AppModuleComponents></AppModule>`,
    ],
    [
      'Entities/x_item/Entity.xml',
      '<Entity><Name>x_item</Name><EntityInfo><entity Name="x_item"><EntitySetName>x_items</EntitySetName><PrimaryIdAttribute>x_itemid</PrimaryIdAttribute><PrimaryNameAttribute>x_name</PrimaryNameAttribute><attributes><attribute PhysicalName="x_itemid"><Name>x_itemid</Name><Type>primarykey</Type></attribute><attribute PhysicalName="x_name"><Name>x_name</Name><Type>nvarchar</Type></attribute></attributes></entity></EntityInfo></Entity>',
    ],
  ]) {
    const file = path.join(solution, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
  const runtime = await createStandaloneRuntime({
    runtime: { kind: 'model-driven', defaultApp: appId },
    simulation: { level: 'dry-run' },
    solutionRoots: [path.join(setup.directory, 'solution')],
    modelDriven: { trustedExtensions: true },
    projectRoot: setup.directory,
  });
  setup.owner.add(() => runtime.close());
  const launch = chromium.launchPersistentContext.bind(chromium);
  let opened;
  const requests = [];
  const browserOpened = new Promise((resolve) => {
    opened = resolve;
  });
  t.mock.method(chromium, 'launchPersistentContext', async (profile, options) => {
    const context = await launch(profile, { ...options, ...setup.network });
    context.on('request', (request) => requests.push(request.url()));
    opened(context);
    return context;
  });
  const running = run(null, {
    project: setup.project,
    url: runtime.url,
    headless: true,
    browser: setup.channel,
    'local-simulation': true,
  });
  running.catch(() => {});
  const context = await browserOpened;
  setup.owner.add(() => context.close());
  const page = context.pages()[0];
  await page.waitForSelector('#paqvilo-panel', { state: 'attached' });
  // The collapsed pill names the site; the environment is in its tooltip.
  await page.waitForFunction(() =>
    document
      .querySelector('#paqvilo-panel')
      ?.shadowRoot?.querySelector('.pill .lbl')
      ?.getAttribute('title')
      ?.includes('Local simulation'),
  );
  const availability = await page.evaluate(modelDrivenActionAvailability, {
    origin: runtime.url,
    localSimulation: true,
    actions: [
      { id: 'environment', requirements: ['environment'] },
      { id: 'privileges', requirements: ['privileges'] },
    ],
  });
  assert.equal(availability[0].available, false);
  assert.match(availability[0].reason, /local simulation has none/);
  assert.equal(availability[1].available, false);
  assert.match(availability[1].reason, /security role privileges/);
  // Closing the dedicated browser is the user's stop; a session lifetime could instead
  // end before these checks on a slow host.
  await context.close();
  assert.equal(await running, 0);
  assert.equal((await fetch(runtime.url + '/_sim/api/status')).status, 200);
  assert.ok(requests.length > 0);
  assert.ok(requests.every((value) => new URL(value).origin === runtime.url));
});

test('startup cancellation closes its owned page before draining stalled inspector initialization', async (t) => {
  const setup = await fixture(t),
    launch = chromium.launchPersistentContext.bind(chromium);
  let frameTrees = 0,
    stalled = false,
    closed = false;
  const runnerListeners = new Set(process.rawListeners('SIGINT'));
  t.mock.method(chromium, 'launchPersistentContext', async (profile, options) => {
    // Playwright's own SIGINT handler would end the process; the command's handlers are what is under test.
    const context = await launch(profile, { ...options, ...setup.network, handleSIGINT: false });
    context.once('close', () => {
      closed = true;
    });
    const attach = context.newCDPSession.bind(context);
    context.newCDPSession = async (page) => {
      const cdp = await attach(page),
        send = cdp.send.bind(cdp);
      cdp.send = (method, params) => {
        if (method === 'Page.getFrameTree' && ++frameTrees === 2) {
          stalled = true;
          // Cancel startup as Ctrl+C does once inspector setup is observed stalling, not at a deadline. Only the
          // command's own listeners receive it: the test runner's SIGINT handling stays out of this.
          setImmediate(() => {
            for (const listener of process.rawListeners('SIGINT'))
              if (!runnerListeners.has(listener)) listener('SIGINT');
          });
          return new Promise((_, reject) =>
            page.once('close', () => reject(new Error('Owned page closed during inspector setup'))),
          );
        }
        return send(method, params);
      };
      return cdp;
    };
    return context;
  });
  await assert.rejects(
    run(null, {
      project: setup.project,
      url: setup.origin,
      headless: true,
      browser: setup.channel,
    }),
    (error) => error.code === 'startup_cancelled' && error.phase === 'interception and inspector setup',
  );
  assert.equal(stalled, true);
  assert.equal(closed, true);
});

test('initial document deadline detaches an external CDP browser and preserves its existing draft', async (t) => {
  const setup = await fixture(t, { resetDocument: true });
  const profile = path.join(setup.directory, 'external-profile');
  const external = await chromium.launchPersistentContext(profile, {
    channel: setup.channel === 'chromium' ? undefined : setup.channel,
    headless: true,
    ...setup.network,
    args: [...setup.network.args, ...ANY_DEBUG_PORT_ARGS],
  });
  setup.owner.add(() => external.close());
  const port = await devToolsPort(profile);
  const sibling = external.pages()[0];
  await sibling.setContent('<input value="external draft">');
  // The owner and Lense use independent CDP connections. Delay only the
  // owner's close notification: the browser can already have closed the new
  // target while this connection still reports both pages (hosted Edge).
  let releaseOwnerClose;
  const ownerCloseGate = new Promise((resolve) => {
    releaseOwnerClose = resolve;
  });
  const ownedPage = new Promise((resolve) =>
    external.once('page', (page) => {
      const close = page._onClose.bind(page);
      t.mock.method(page, '_onClose', () => {
        void ownerCloseGate.then(close);
      });
      const closed = page.waitForEvent('close', { timeout: 0 }).then(
        () => null,
        (error) => error,
      );
      resolve({ page, closed });
    }),
  );
  // The run's deadline reads a clock that only this test moves: the silence guard fires when the test expires it.
  const clock = manualClock();
  const fireDeadline = () => clock.expire(STALLED_STARTUP_DEADLINE_MS);
  const running = run(null, {
    project: setup.project,
    url: setup.origin,
    headless: true,
    'cdp-url': `http://127.0.0.1:${port}`,
    'startup-timeout': String(STALLED_STARTUP_DEADLINE_MS),
    startupClock: clock,
  });
  const settled = running.then(
    (value) => ({ status: 'fulfilled', value }),
    (error) => ({ status: 'rejected', error }),
  );
  const armed = clock.armed;
  try {
    assert.equal(armed, 1, 'run must create exactly one configured startup deadline timer');
    const first = await Promise.race([
      setup.requested.then(() => ({ kind: 'document-requested' })),
      settled.then((result) => ({ kind: 'run-settled', result })),
    ]);
    assert.equal(
      first.kind,
      'document-requested',
      first.kind === 'run-settled'
        ? `run settled before the document request: ${first.result.status === 'rejected' ? first.result.error : first.result.status}`
        : 'document request was not observed',
    );
    const target = await ownedPage;
    assert.notEqual(target.page, sibling);
    fireDeadline();
    const result = await settled;
    assert.equal(result.status, 'rejected', 'the actual deadline callback must reject the pending navigation');
    assert.equal(result.error.code, 'startup_timeout');
    assert.equal(result.error.phase, 'document navigation');
    assert.equal(external.pages().length, 2, 'the controlled owner notification delay reproduces the stale page view');
    releaseOwnerClose();
    assert.ifError(await target.closed);
    assert.equal(external.pages().length, 1);
    assert.equal(await sibling.locator('input').inputValue(), 'external draft');
  } finally {
    releaseOwnerClose();
    setup.releaseDocument();
    fireDeadline();
    try {
      await external.close();
    } finally {
      await settled;
    }
  }
});

test('actual model-driven CLI reports unsuccessful cleanup while preserving its final overlay receipt', async (t) => {
  const setup = await fixture(t);
  const { owner, directory, project, origin, channel } = setup;
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/^(?:PAQVILO_|GIT_)/.test(key) &&
        !['NODE_OPTIONS', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NODE_USE_ENV_PROXY'].includes(key),
    ),
  );
  const outputFile = path.join(directory, 'overlay.json');
  const child = spawn(
    process.execPath,
    [
      '--import',
      new URL('./helpers/browser-loopback-preload.mjs', import.meta.url).href,
      fileURLToPath(new URL('../lense/cli.mjs', import.meta.url)),
      'model-driven',
      'dev',
      '--project',
      project,
      '--url',
      origin,
      '--browser',
      channel,
      '--headless',
      '--debug-port',
      '0',
      '--output',
      outputFile,
    ],
    {
      windowsHide: true,
      signal: t.signal,
      env: { ...env, PAQVILO_TEST_LOOPBACK_PROXY: origin },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let output = '',
    blocker;
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => {
      output = (output + chunk).slice(-32000);
    });
  child.on('error', () => {}); // The test deadline owns Abort; still await stdio close.
  const closed = new Promise((resolve) => child.once('close', (code) => resolve(code)));
  owner.add(async () => {
    if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill();
    await closed;
    if (blocker) await fs.rmdir(blocker.file);
  });
  const ended = await Promise.race([setup.applied, closed.then((code) => ({ code }))]);
  assert.equal(ended, undefined, `the session ended with ${ended?.code} before its overlay applied:\n${output}`);
  blocker = await setup.blockDiscovery();
  assert.equal(blocker.discovery.pid, child.pid);
  // Stop this exact CLI through its own agent API once the fault is installed, not at an elapsed session timeout.
  // The token goes only to that loopback agent endpoint; no fixture credential is sent and browser signal defaults stay intact.
  const stopping = await fetch(blocker.discovery.endpoint + '/v1/stop', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + blocker.discovery.token, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(stopping.status, 200);
  assert.equal(await closed, 1, 'filesystem cleanup failure must not produce a successful CLI exit');
  const report = JSON.parse(await fs.readFile(outputFile, 'utf8'));
  assert.ok(report.applied >= 1);
  assert.equal(output.includes(blocker.discovery.token), false);
  assert.match(output, /stopped with cleanup failures/);
  const endpoint = new URL(blocker.discovery.endpoint);
  assert.equal(endpoint.protocol, 'http:');
  assert.equal(endpoint.hostname, '127.0.0.1');
  const port = Number(endpoint.port);
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  // The CLI process has exited, so its listener is gone. Probing the released port would
  // only observe whichever process the busy host gives that port next.
  assert.ok(setup.methods.every((method) => method === 'GET'));
});

test('model-driven navigation and real filesystem cleanup failures both survive after every owner drains', async (t) => {
  const setup = await fixture(t, { resetDocument: true });
  const { owner, directory, project, origin, channel, network } = setup;
  const contexts = [];
  const launch = chromium.launchPersistentContext;
  t.mock.method(chromium, 'launchPersistentContext', async function (profile, options) {
    const context = await launch.call(this, profile, {
      ...options,
      proxy: network.proxy,
      args: [...options.args, ...network.args],
    });
    contexts.push(context);
    return context;
  });
  let blocker, settled;
  owner.add(async () => {
    setup.releaseDocument();
    for (const context of contexts) await context.close();
    await settled;
    if (blocker) await fs.rmdir(blocker.file);
  });
  const running = run(
    null,
    {
      project,
      url: origin,
      browser: channel,
      headless: true,
      'debug-port': '0',
      timeout: '20000',
      // The document is held until this test releases it: on a clock nobody moves, the start-up silence guard
      // cannot end that wait first.
      startupClock: manualClock(),
      output: path.join(directory, 'overlay.json'),
    },
    ['dev'],
  );
  settled = running.then(
    () => null,
    (cause) => cause,
  );
  // A run that ends before the document request reports its own failure; it must not leave this wait open.
  const early = await Promise.race([setup.requested, settled.then((cause) => ({ cause }))]);
  assert.equal(early, undefined, inspect(early?.cause, { depth: 4 }));
  blocker = await setup.blockDiscovery();
  setup.releaseDocument();
  const failure = await settled;
  assert.ok(failure instanceof AggregateError);
  assert.match(failure.message, /Could not open the model-driven app/);
  assert.equal(failure.errors.length, 2);
  assert.match(failure.errors[0].message, /Could not open the model-driven app/);
  // The filesystem failure may arrive alone or inside the inspector's own
  // cleanup AggregateError when another teardown step also lost the browser.
  const leaves = (error) => (error instanceof AggregateError ? error.errors.flatMap(leaves) : [error]);
  assert.ok(
    leaves(failure.errors[1]).some((error) => /EISDIR|EPERM/.test(error.code ?? '')),
    inspect(failure.errors[1], { depth: 4 }),
  );
  assert.ok(
    contexts.every((context) => context.pages().length === 0),
    'owned browser contexts close after inspector failure',
  );
  // This process's agent listener no longer serves the session, even if the port was reused.
  assert.equal(await servesAgentSession(blocker.discovery), false);
  assert.ok(setup.methods.every((method) => method === 'GET'));
});

// @test-kind contract: model-driven dev leaves native dialogs to the person and says what --no-reload does; Paqvilo's own designed behaviour on the invented loopback app.
test('a headed model-driven session leaves a native confirm open for the person and says live reload is paused', async (t) => {
  const setup = await fixture(t);
  const browser = await chromium.launch({
    channel: setup.channel === 'chromium' ? undefined : setup.channel,
    headless: true,
  });
  setup.owner.add(() => browser.close());
  const context = await browser.newContext({ proxy: setup.network.proxy });
  // The run owns this context as it would own a headed browser it launched: the configuration is not headless.
  const open = async () => ({
    context,
    attached: false,
    debugPort: null,
    profile: { kind: 'named', name: 'invented' },
    close: () => context.close(),
  });
  const logs = [];
  let installed;
  const ready = new Promise((resolve) => {
    installed = resolve;
  });
  const original = { log: console.log, error: console.error };
  console.log = (line) => {
    logs.push(String(line));
    if (/overlay installed/.test(line)) installed();
  };
  console.error = () => {};
  setup.owner.add(() => Object.assign(console, original));
  const startup = { phase() {}, complete() {}, fail() {}, close() {} };
  const settled = run(null, { project: setup.project, url: setup.origin, 'no-reload': true, startup }, ['dev'], {
    open,
  }).then(
    () => null,
    (error) => error,
  );
  await Promise.race([ready, settled]);
  const page = context.pages()[0];
  assert.ok(page, 'the session opened its app tab');
  const cdp = await context.newCDPSession(page);
  await cdp.send('Page.enable');
  const opening = new Promise((resolve) => cdp.once('Page.javascriptDialogOpening', resolve));
  const answer = page.evaluate(() => confirm('Discard the invented draft?'));
  assert.equal((await opening).message, 'Discard the invented draft?');
  // The person's answer: without a dialog listener Playwright dismissed the dialog itself and confirm() returned false.
  await cdp.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
  assert.equal(await answer, true, 'the confirm waits for and returns the answer given in the browser');
  await context.close();
  assert.equal(await settled, null);
  Object.assign(console, original);
  assert.equal(context.listenerCount('dialog'), 0, 'the dialog policy is removed when the session stops');
  assert.ok(
    logs.some((line) => /Live reload is paused \(--no-reload\)/.test(line) && !/to reload\.$/.test(line)),
    JSON.stringify(logs),
  );
});
