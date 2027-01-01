// @test-kind contract+security: Owned loopback browser interception preserves user drafts and user-owned browser state.
import { ownedFixture, makeTemporaryDirectory } from '../mirage/testing/owned-fixture.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { openBrowser } from '../lense/browser.mjs';
import { interceptOrigin } from '../lense/intercept.mjs';
import { browserLaunchOptions } from '../mirage/lib/browser-launch.mjs';
import { PROFILE_RELEASE_RETRIES } from './helpers/profile-cleanup.mjs';
import { startOnFreePort } from './helpers/debug-port.mjs';

// Late-inspection tests share one browser; each test owns its contexts and loopback server.
let sharedBrowser;
before(async () => {
  sharedBrowser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => sharedBrowser?.close());

async function lateInspectionFixture(t, html, cleanup) {
  const server = http.createServer((_request, response) =>
    response.writeHead(200, { 'content-type': 'text/html' }).end(html),
  );
  const contexts = [];
  t.after(async () => {
    try {
      await cleanup();
    } finally {
      await Promise.allSettled(contexts.map((context) => context.close()));
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  // Contexts opened through this view close with the test, before its server.
  const browser = {
    async newContext(options) {
      const context = await sharedBrowser.newContext(options);
      contexts.push(context);
      return context;
    },
  };
  return { browser, origin };
}

test('CDP debugger conflicts leave the intended browser untouched and disconnect preserves its pages', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-cdp-ownership-'));
  const fixture = http.createServer((_request, response) =>
    response
      .writeHead(200, { 'content-type': 'text/html' })
      .end('<!doctype html><title>Owned fixture</title><p id="value">original</p>'),
  );
  fixture.on('connect', (_request, socket) => {
    socket.on('error', () => {});
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  let owner, attachment;
  ownedFixture(t).add(async () => {
    await Promise.allSettled([attachment?.close(), owner?.close()]);
    fixture.closeAllConnections();
    await new Promise((resolve) => fixture.close(resolve));
    await fs.rm(directory, { recursive: true, force: true, ...PROFILE_RELEASE_RETRIES });
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const origin = `http://127.0.0.1:${fixture.address().port}`;
  const launch = chromium.launchPersistentContext;
  t.mock.method(chromium, 'launchPersistentContext', function (profile, options) {
    return launch.call(this, profile, {
      ...options,
      proxy: { server: origin, bypass: '127.0.0.1,localhost' },
      args: [
        ...options.args,
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-sync',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
      ],
    });
  });
  owner = await startOnFreePort((debugPort) =>
    openBrowser(
      {
        configDir: directory,
        siteName: 'fixture',
        envName: 'local',
        browser: {
          channel: process.env.PAQVILO_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium'),
          profileDir: 'profiles',
          headless: true,
        },
      },
      { debugPort },
    ),
  );
  const { debugPort } = owner;
  const page = owner.context.pages()[0];
  await page.goto(origin);
  const cfg = { browser: { cdpUrl: `http://127.0.0.1:${debugPort}`, debugPort } };
  await assert.rejects(openBrowser(cfg), /browser.debugPort.*cannot be combined with browser.cdpUrl/);
  assert.equal(await page.textContent('#value'), 'original');
  attachment = await openBrowser(cfg, { debugPort: 0 });
  assert.equal(attachment.attached, true);
  const attachedPage = attachment.context.pages().find((candidate) => candidate.url() === page.url());
  assert.ok(attachedPage, 'the transport attaches to the intended browser');
  await attachedPage.evaluate(() => {
    document.querySelector('#value').textContent = 'attached';
  });
  await attachment.close();
  attachment = null;
  assert.equal(await page.textContent('#value'), 'attached', 'disconnect keeps the original page alive');
  await page.goto(origin);
  assert.equal(await page.textContent('#value'), 'original', 'the browser remains usable after detachment');
});

test('late inspection preserves an edited initial document and manual reload applies local sources', async (t) => {
  let detach, release;
  const { browser, origin } = await lateInspectionFixture(
    t,
    '<!doctype html><input id="draft"><div id="editor" contenteditable>default</div>',
    async () => {
      release?.();
      await detach?.();
    },
  );
  for (const kind of ['text', 'contenteditable', 'shadow', 'open-shadow']) {
    const editor = kind === 'contenteditable',
      shadow = kind === 'shadow' || kind === 'open-shadow';
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    // The attachment is held open (onAttach awaits `gate`) for as long as this test's own steps take on the host. Its
    // hang guards start counting at the release, so they still end a setup that never answers, but a slow host cannot
    // turn the deliberately held attachment into a setup failure.
    const clock = {
      setTimeout(callback, ms, ...args) {
        const timer = { id: null, cleared: false };
        // A timer is armed at once, as setTimeout arms it: its count starts when the gate opens.
        void gate.then(() => {
          if (!timer.cleared) timer.id = setTimeout(callback, ms, ...args);
        });
        return timer;
      },
      clearTimeout(timer) {
        if (!timer) return;
        timer.cleared = true;
        clearTimeout(timer.id);
      },
    };
    let entered, reported;
    const installing = new Promise((resolve) => {
      entered = resolve;
    });
    const warning = new Promise((resolve) => {
      reported = resolve;
    });
    let documents = 0;
    detach = await interceptOrigin(
      context,
      origin,
      (route) => {
        if (route.request().isNavigationRequest()) documents++;
        return route.fulfill({
          headers: { 'content-type': 'text/html' },
          body: '<!doctype html><input id="draft"><script>window.localPreview = true</script>',
        });
      },
      {
        async onAttach({ configure }) {
          entered();
          await gate;
          await configure('Page.enable');
          await configure('Page.addScriptToEvaluateOnNewDocument', { source: 'window.inspectionReady = true;' });
        },
        onError: reported,
        clock,
      },
    );
    const page = await context.newPage();
    await installing;
    await page.goto(origin);
    if (shadow) {
      await page.evaluate(
        (mode) => {
          const host = document.createElement('div'),
            input = document.createElement('input');
          host.id = 'fixture-shadow';
          document.body.appendChild(host);
          host.attachShadow({ mode }).appendChild(input);
          window.fixtureShadowInput = input;
          input.focus();
        },
        kind === 'open-shadow' ? 'open' : 'closed',
      );
      if (kind === 'open-shadow') await page.locator('#fixture-shadow input').fill('keep my draft');
      else await page.keyboard.type('keep my draft');
    } else await page.locator(editor ? '#editor' : '#draft').fill('keep my draft');
    if (editor || shadow) await page.locator('#draft').focus();
    release();
    const diagnostic = await warning;
    assert.equal(diagnostic.code, 'reload_required');
    assert.doesNotMatch(diagnostic.message, /keep my draft|127\.0\.0\.1/);
    assert.equal(page.isClosed(), false);
    assert.equal(
      shadow
        ? await page.evaluate(() => window.fixtureShadowInput.value)
        : await page.locator(editor ? '#editor' : '#draft')[editor ? 'textContent' : 'inputValue'](),
      'keep my draft',
    );
    assert.equal(documents, 0, 'draft preservation does not start a corrective navigation');
    await page.goto(origin);
    assert.equal(documents, 1, 'manual reload restores the complete local overlay');
    assert.equal(await page.evaluate(() => window.inspectionReady && window.localPreview), true);
    await detach();
    detach = null;
    await context.close();
  }
});

test('a same-address navigation supersedes a pending late-document repair', async (t) => {
  let detach, release;
  const { browser, origin } = await lateInspectionFixture(t, '<!doctype html><input id="draft">', async () => {
    release?.();
    await detach?.();
  });
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const page = await context.newPage();
  await page.goto(origin);
  let entered;
  const pending = new Promise((resolve) => {
    entered = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const attach = context.newCDPSession.bind(context);
  t.mock.method(context, 'newCDPSession', async (...args) => {
    const cdp = await attach(...args),
      send = cdp.send.bind(cdp);
    cdp.send = async (method, params) => {
      if (
        method === 'Runtime.callFunctionOn' &&
        params.functionDeclaration?.startsWith('function repairLateDocument')
      ) {
        entered();
        await gate;
      }
      return send(method, params);
    };
    return cdp;
  });
  let documents = 0;
  const diagnostics = [];
  const attaching = interceptOrigin(
    context,
    origin,
    (route) => {
      if (route.request().isNavigationRequest()) documents++;
      return route.fulfill({ headers: { 'content-type': 'text/html' }, body: '<!doctype html><input id="draft">' });
    },
    { onError: (error) => diagnostics.push(error) },
  );
  await pending;
  await page.goto(origin);
  await page.locator('#draft').fill('new document draft');
  release();
  detach = await attaching;
  assert.equal(documents, 1, 'the obsolete repair cannot navigate the replacement document');
  assert.deepEqual(diagnostics, [], 'an intercepted replacement needs no manual reload warning');
  assert.equal(await page.locator('#draft').inputValue(), 'new document draft');
});

async function pendingResponseEdit(t, { delayRequestObservation = false, releaseWithEdit = false } = {}) {
  let detach, release, attaching, releaseObservation;
  // Names the step a cut or failed run was waiting on; a run that reaches its end reports nothing.
  let stage = 'fixture',
    crashed = false,
    repairResult,
    repairOutcome;
  const { browser, origin } = await lateInspectionFixture(t, '<!doctype html><input id="draft">', async () => {
    if (stage !== 'done')
      t.diagnostic(
        `pending-response edit stopped at: ${stage}; page crashed: ${crashed}; repairLateDocument returned: ${JSON.stringify(repairResult) ?? 'not observed'}; repair navigation: ${repairOutcome ?? 'pending'}`,
      );
    releaseObservation?.();
    release?.();
    if (attaching) detach = await attaching;
    await detach?.();
  });
  stage = 'new context';
  const context = await browser.newContext({ serviceWorkers: 'block' });
  // Observes the answer of the repair call only; every command and answer passes through unchanged.
  const attach = context.newCDPSession.bind(context);
  t.mock.method(context, 'newCDPSession', async (...args) => {
    const cdp = await attach(...args),
      send = cdp.send.bind(cdp);
    cdp.send = async (method, params) => {
      const answer = await send(method, params);
      if (method === 'Runtime.callFunctionOn' && params.functionDeclaration?.startsWith('function repairLateDocument'))
        repairResult = answer.exceptionDetails ? 'exception' : answer.result?.value;
      return answer;
    };
    return cdp;
  });
  stage = 'new page';
  const page = await context.newPage();
  page.on('crash', () => {
    crashed = true;
  });
  stage = 'initial goto';
  await page.goto(origin);
  stage = 'initial focus';
  await page.locator('#draft').focus();
  // Input.insertText reaching the browser before the corrective response does not order them in the renderer: a
  // commit processed first replaces the document, the edit never reaches it, and Chromium never answers the command.
  // The page's first beforeinput listener holds the renderer in a synchronous request until the browser has
  // accepted the response, so the edit is applied, and cancels, with the answered response pending in the browser.
  const editApplying = Promise.withResolvers(),
    accepted = Promise.withResolvers();
  if (releaseWithEdit)
    await page.evaluate(() =>
      addEventListener(
        'beforeinput',
        () => {
          const request = new XMLHttpRequest();
          request.open('GET', '/edit-applying', false);
          request.send();
        },
        { capture: true, once: true },
      ),
    );
  stage = 'interception setup';
  let requested, reported, settled, repairRequest;
  const held = new Promise((resolve) => {
      requested = resolve;
    }),
    warning = new Promise((resolve) => {
      reported = resolve;
    }),
    completed = new Promise((resolve) => {
      settled = (outcome) => {
        repairOutcome ??= outcome;
        resolve(outcome);
      };
    });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const observed = Promise.withResolvers(),
    observationHeld = Promise.withResolvers();
  if (delayRequestObservation) {
    const emit = page.emit.bind(page);
    t.mock.method(page, 'emit', (event, ...args) => {
      if (event === 'request' && args[0].isNavigationRequest() && !releaseObservation) {
        releaseObservation = () => {
          releaseObservation = () => {};
          return emit(event, ...args);
        };
        observationHeld.resolve();
        return false;
      }
      return emit(event, ...args);
    });
  }
  page.on('request', (request) => {
    if (request.isNavigationRequest() && !repairRequest) {
      repairRequest = request;
      observed.resolve();
    }
  });
  page.on('requestfailed', (request) => {
    if (request === repairRequest) settled('cancelled');
  });
  page.on('load', () => settled('committed'));
  attaching = interceptOrigin(
    context,
    origin,
    async (route) => {
      const navigation = route.request().isNavigationRequest();
      if (new URL(route.request().url()).pathname === '/edit-applying') {
        editApplying.resolve();
        await accepted.promise;
      } else if (navigation) {
        requested();
        await gate;
      }
      const acknowledged = await route.fulfill({
        headers: { 'content-type': 'text/html' },
        body: '<!doctype html><input id="draft"><script>window.localPreview=true</script>',
      });
      if (navigation) accepted.resolve(acknowledged);
    },
    { onError: reported },
  );
  let editingStarted = false;
  const editing = (async () => {
    // Fetch and Playwright observe this navigation through separate CDP sessions.
    // Cancellation can only be asserted through Playwright after it knows the request.
    stage = 'Fetch pause and Playwright request (held: false, observed: false)';
    // Both only note in `stage` which of the two has arrived; they are awaited together right below.
    void held.then(() => {
      if (!editingStarted) stage = stage.replace('held: false', 'held: true');
    });
    void observed.promise.then(() => {
      if (!editingStarted) stage = stage.replace('observed: false', 'observed: true');
    });
    await Promise.all([held, observed.promise]);
    editingStarted = true;
    stage = 'insertText';
    const typing = page.keyboard.insertText('draft entered after repair started');
    if (releaseWithEdit) {
      stage = 'edit applying in the old document';
      await editApplying.promise;
      release();
      stage = 'corrective response accepted';
      assert.equal(
        await accepted.promise,
        true,
        'the browser accepts the corrective response before the edit cancels it',
      );
      stage = 'insertText';
    }
    await typing;
    stage = 'insertText answered';
  })();
  if (delayRequestObservation) {
    await Promise.all([held, observationHeld.promise]);
    assert.equal(repairRequest, undefined, 'the Fetch pause does not imply Playwright request observation');
    assert.equal(editingStarted, false, 'editing waits for both navigation observation channels');
    releaseObservation();
  }
  await editing;
  release();
  stage = 'attaching';
  detach = await attaching;
  stage = 'requestfailed or load of the repair';
  assert.equal(await completed, 'cancelled', 'the old document cannot commit a replacement after accepting an edit');
  stage = 'inputValue';
  assert.equal(await page.locator('#draft').inputValue(), 'draft entered after repair started');
  stage = 'draft warning';
  assert.equal((await warning).code, 'reload_required');
  assert.equal(page.url(), origin + '/');
  stage = 'final goto';
  await page.goto(origin);
  stage = 'final evaluate';
  assert.equal(
    await page.evaluate(() => window.localPreview),
    true,
    'explicit navigation still applies the complete overlay',
  );
  stage = 'done';
}

test('editing while a corrective response is pending cancels only that repair and preserves the draft', async (t) => {
  await pendingResponseEdit(t);
});

test('pending-response editing waits for Playwright request delivery after the Fetch pause', async (t) => {
  await pendingResponseEdit(t, { delayRequestObservation: true });
});

test('a corrective response answered together with the cancelling edit still reports the reload warning', async (t) => {
  await pendingResponseEdit(t, { releaseWithEdit: true });
});

test('late repair distinguishes pristine native controls from edited form state', async (t) => {
  let detach;
  const html =
    '<!doctype html><input id="text"><input id="check" type="checkbox"><input id="range" type="range"><input id="color" type="color"><input id="file" type="file"><div id="editor" contenteditable>default</div><textarea id="notes">default</textarea><select id="pick"><option>A</option><option>B</option></select><select size="2"><option>A</option><option>B</option></select>';
  const { browser, origin } = await lateInspectionFixture(t, html, () => detach?.());
  const edits = [
    ['pristine controls', null],
    [
      'missing Navigation API',
      (page) =>
        page.evaluate(() => Object.defineProperty(window, 'navigation', { value: undefined, configurable: true })),
    ],
    [
      'overridden stop',
      (page) =>
        page.evaluate(() => {
          window.appStopCalls = 0;
          window.stop = () => {
            window.appStopCalls++;
          };
        }),
    ],
    [
      'bound stop override',
      (page) =>
        page.evaluate(() => {
          window.appStopCalls = 0;
          window.stop = (() => {
            window.appStopCalls++;
          }).bind(window);
        }),
    ],
    [
      'customized control',
      (page) =>
        page.evaluate(() => {
          window.customConstructed = 0;
          customElements.define(
            'draft-input',
            class extends HTMLInputElement {
              constructor() {
                super();
                window.customConstructed++;
              }
            },
            { extends: 'input' },
          );
          document.body.appendChild(document.createElement('input', { is: 'draft-input' }));
        }),
    ],
    ['text', (page) => page.locator('#text').fill('synthetic draft')],
    ['checkbox', (page) => page.locator('#check').check()],
    ['range', (page) => page.locator('#range').fill('70')],
    ['color', (page) => page.locator('#color').fill('#123456')],
    ['textarea', (page) => page.locator('#notes').fill('synthetic draft')],
    ['contenteditable', (page) => page.locator('#editor').fill('synthetic draft')],
    ['select', (page) => page.locator('#pick').selectOption({ label: 'B' })],
    [
      'file',
      (page) =>
        page
          .locator('#file')
          .setInputFiles({ name: 'invented.txt', mimeType: 'text/plain', buffer: Buffer.from('invented fixture') }),
    ],
  ];
  for (const [label, edit] of edits) {
    const context = await browser.newContext({ serviceWorkers: 'block' }),
      page = await context.newPage();
    await page.goto(origin);
    await edit?.(page);
    let documents = 0;
    const diagnostics = [];
    detach = await interceptOrigin(
      context,
      origin,
      (route) => {
        if (route.request().isNavigationRequest()) documents++;
        return route.fulfill({
          headers: { 'content-type': 'text/html' },
          body: html + '<script>window.localPreview=true</script>',
        });
      },
      { onError: (error) => diagnostics.push(error) },
    );
    if (edit) {
      assert.equal(documents, 0, label + ' must not be discarded by corrective navigation');
      assert.equal(diagnostics.length, 1, label);
      assert.equal(diagnostics[0].code, 'reload_required', label);
    } else {
      await page.waitForFunction(() => window.localPreview === true);
      assert.equal(documents, 1, 'pristine native defaults retain automatic overlay application');
      assert.deepEqual(diagnostics, []);
    }
    if (label === 'customized control')
      assert.equal(
        await page.evaluate(() => window.customConstructed),
        1,
        'inspection never invokes an application constructor',
      );
    if (label.includes('stop'))
      assert.equal(
        await page.evaluate(() => window.appStopCalls),
        0,
        'inspection never invokes an application stop override',
      );
    await detach();
    detach = null;
    await context.close();
  }
});

test('late inspection restores and cleans its current cancellation binding', async (t) => {
  for (const edited of [false, true])
    await t.test(edited ? 'edited document' : 'pristine document', async (t) => {
      let detach, bindingName;
      const { browser, origin } = await lateInspectionFixture(t, '<!doctype html><input id="draft">', () => detach?.());
      const context = await browser.newContext({ serviceWorkers: 'block' }),
        page = await context.newPage();
      await page.goto(origin);
      const attach = context.newCDPSession.bind(context);
      t.mock.method(context, 'newCDPSession', async (...args) => {
        const cdp = await attach(...args),
          send = cdp.send.bind(cdp);
        let binding,
          delayed = false;
        cdp.send = async (method, params) => {
          if (method === 'Runtime.addBinding' && !delayed) {
            delayed = true;
            binding = params;
            bindingName = params.name;
            return {};
          }
          const answer = await send(method, params);
          if (
            method === 'Page.addScriptToEvaluateOnNewDocument' &&
            params.runImmediately &&
            params.source?.includes('function installLateDraftTracker') &&
            binding
          ) {
            await send('Runtime.addBinding', binding);
            await send('Runtime.evaluate', { expression: `delete window[${JSON.stringify(binding.name)}]` });
            if (edited) await page.locator('#draft').fill('keep early draft');
            binding = null;
          }
          return answer;
        };
        return cdp;
      });
      const diagnostics = [];
      detach = await interceptOrigin(
        context,
        origin,
        (route) =>
          route.fulfill({
            headers: { 'content-type': 'text/html' },
            body: '<!doctype html><input id="draft"><script>window.localPreview=true</script>',
          }),
        { onError: (error) => diagnostics.push(error) },
      );
      if (edited) {
        assert.equal(diagnostics.length, 1);
        assert.equal(diagnostics[0].code, 'reload_required');
        assert.equal(await page.locator('#draft').inputValue(), 'keep early draft');
        assert.equal(await page.evaluate(() => window.localPreview), undefined);
      } else {
        assert.deepEqual(diagnostics, [], 'the restored cancellation binding must admit a pristine repair');
        await page.waitForFunction(() => window.localPreview === true);
      }
      await detach();
      detach = null;
      assert.equal(await page.evaluate((name) => typeof window[name], bindingName), 'undefined');
    });
});

test('cancelled and superseded repairs release their navigation ownership', async (t) => {
  for (const mode of ['superseded', 'aborted'])
    await t.test(mode, async (t) => {
      let detach, attaching, control;
      const held = Promise.withResolvers(),
        repairGate = Promise.withResolvers(),
        otherHeld = Promise.withResolvers(),
        otherGate = Promise.withResolvers();
      const { browser, origin } = await lateInspectionFixture(t, '<!doctype html><input id="draft">', async () => {
        repairGate.resolve();
        otherGate.resolve();
        if (attaching) detach = await attaching;
        await detach?.();
        await control?.detach();
      });
      const context = await browser.newContext({ serviceWorkers: 'block' }),
        page = await context.newPage();
      await page.goto(origin);
      await page.locator('#draft').focus();
      control = await context.newCDPSession(page);
      const diagnostics = [];
      let first = true;
      attaching = interceptOrigin(
        context,
        origin,
        async (route) => {
          const pathname = new URL(route.request().url()).pathname;
          if (route.request().isNavigationRequest() && first) {
            first = false;
            held.resolve();
            await repairGate.promise;
          } else if (pathname === '/next' || pathname === '/slow-asset') {
            otherHeld.resolve();
            await otherGate.promise;
          }
          await route.fulfill({
            headers: { 'content-type': pathname === '/slow-asset' ? 'text/plain' : 'text/html' },
            body: pathname === '/slow-asset' ? 'fixture asset' : '<!doctype html><input id="draft">',
          });
        },
        { onError: (error) => diagnostics.push(error) },
      );
      await held.promise;
      if (mode === 'superseded') {
        const next = page.goto(origin + '/next');
        await otherHeld.promise;
        await page.keyboard.insertText('an explicit navigation owns this transition');
        otherGate.resolve();
        await next;
        assert.equal(page.url(), origin + '/next', 'an edit cannot cancel a user-requested replacement navigation');
      } else {
        await control.send('Page.stopLoading');
        await page.evaluate(() => {
          window.fixtureAsset = fetch('/slow-asset').then((response) => response.text());
        });
        await otherHeld.promise;
        await page.keyboard.insertText('draft after cancelled repair');
        otherGate.resolve();
        assert.equal(
          await page.evaluate(() => window.fixtureAsset),
          'fixture asset',
          'editing after repair cancellation cannot stop a later request',
        );
        assert.equal(await page.locator('#draft').inputValue(), 'draft after cancelled repair');
      }
      repairGate.resolve();
      detach = await attaching;
      assert.deepEqual(diagnostics, [], 'an externally cancelled or superseded repair needs no draft warning');
      await detach();
      detach = null;
      assert.deepEqual(
        await page.evaluate(() =>
          Object.getOwnPropertyNames(window).filter((name) => name.startsWith('__paqviloLateDraft_')),
        ),
        [],
        'owned tracker and binding globals are removed',
      );
    });
});

test('a draft tracker whose installation answer is outstanding when setup ends is removed from the page', async (t) => {
  const installed = Promise.withResolvers(),
    gate = Promise.withResolvers();
  let opening;
  const { browser, origin } = await lateInspectionFixture(t, '<!doctype html><input id="draft">', async () => {
    gate.resolve();
    await opening?.then(
      (detach) => detach(),
      () => {},
    );
  });
  const context = await browser.newContext({ serviceWorkers: 'block' }),
    page = await context.newPage();
  await page.goto(origin);
  // Setup guards fire only when the test fires them; release guards are never fired.
  const guards = new Set();
  const clock = {
    setTimeout: (fire, ms, ...args) => {
      const guard = { fire: () => fire(...args), ms };
      guards.add(guard);
      return guard;
    },
    clearTimeout: (guard) => guards.delete(guard),
  };
  const attach = context.newCDPSession.bind(context);
  const removed = [];
  let registration;
  t.mock.method(context, 'newCDPSession', async (...args) => {
    const cdp = await attach(...args),
      send = cdp.send.bind(cdp);
    cdp.send = async (method, params) => {
      if (method === 'Page.removeScriptToEvaluateOnNewDocument') removed.push(params.identifier);
      const answer = await send(method, params);
      if (
        method === 'Page.addScriptToEvaluateOnNewDocument' &&
        params.runImmediately &&
        params.source?.includes('function installLateDraftTracker')
      ) {
        // The browser has registered and installed the tracker; only its answer is withheld.
        registration = answer.identifier;
        installed.resolve();
        await gate.promise;
      }
      return answer;
    };
    return cdp;
  });
  const trackerGlobals = () =>
    page.evaluate(() => Object.getOwnPropertyNames(window).filter((name) => name.startsWith('__paqviloLateDraft_')));
  opening = interceptOrigin(context, origin, (route) => route.fallback(), { onError: () => {}, clock });
  await installed.promise;
  assert.notDeepEqual(await trackerGlobals(), [], 'the tracker is installed while its answer is outstanding');
  // The setup stops waiting for the answer, and its release starts before the answer arrives.
  const waiting = [...guards].filter(({ ms }) => ms === 30_000);
  assert.equal(waiting.length, 1, 'only the installation command is awaited');
  waiting[0].fire();
  gate.resolve();
  await assert.rejects(opening, /Page\.addScriptToEvaluateOnNewDocument did not answer within 30000 ms/);
  assert.deepEqual(await trackerGlobals(), [], 'the tracker and its binding global are removed from the document');
  assert.deepEqual(removed, [registration], 'the tracker registration is removed');
});
