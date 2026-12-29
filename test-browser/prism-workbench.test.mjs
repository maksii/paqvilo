// @test-kind contract: Prism's portable workbench with an invented loopback renderer and worker
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../mirage/lib/browser-launch.mjs';
import { refractMethods } from '../prism/rpc.mjs';
import { featuredTool } from '../prism/ui/tools/catalogue.mjs';

let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

async function workbench(t, options = {}) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('http://127.0.0.1/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<main></main>' });
    if (!/^\/(?:tools|adapters)\/[a-z-]+\.mjs$/.test(path)) return route.abort();
    return route.fulfill({ contentType: 'text/javascript', path: 'prism/ui' + path });
  });
  await page.goto('http://127.0.0.1/');
  const fixture = { ...options, methods: Object.keys(refractMethods({})) };
  await page.evaluate(async (options) => {
    const { mountOriginalTool } = await import(new URL('/tools/original-tool.mjs', location.origin));
    const { prismHost } = await import(new URL('/adapters/prism-host.mjs', location.origin));
    const { FEATURED_TOOLS } = await import(new URL('/tools/catalogue.mjs', location.origin));
    const tool = FEATURED_TOOLS.find((entry) => entry.id === 'data-transporter');
    const identity = {
      packageId: tool.packageId,
      version: tool.version,
      approved: true,
      sha256: 'a'.repeat(64),
      ...options.identity,
    };
    const local = { id: 'one', name: 'Local', environment: 'local', refractConnectionId: 'local' };
    const prod = { id: 'two', name: 'Live', environment: 'prod', refractConnectionId: 'prod' };
    const fx = (window.fx = {
      calls: [],
      confirms: [],
      opened: [],
      polling: [],
      notices: [],
      updates: [],
      accept: Boolean(options.changeDuringPrompt),
      connections: [local, prod],
      local,
      prod,
      files: [],
      state: { kind: 'root', loaded: true, events: ['key'], host: options.host ?? {} },
    });
    const kit = {
      LiveControlView: class {
        constructor(surface, dispatch, trouble, hooks) {
          this.transact = (_, event, value) => dispatch('root', event, value);
          fx.view = this;
          fx.hooks = hooks;
        }
        setPaintingPaused() {}
        update(root, loaded) {
          fx.updates.push({ root, loaded });
        }
      },
      OriginalDialogs: class {
        constructor(read, answer, launch, hooks) {
          fx.dialogHooks = hooks;
          this.read = read;
          fx.launch ??= launch;
        }
        async during(operation) {
          // A late dialog poll is advisory, as in Refract's OriginalDialogs.
          if (options.stalePoll && fx.controller) await this.read().catch(() => {});
          else await this.read();
          return operation();
        }
      },
      originalNavigationAction: (root) => {
        const link = document.createElement('a');
        link.href = '#';
        link.textContent = root.externalNavigation.at(-1).url;
        return link;
      },
    };
    const start = new AbortController();
    const host = prismHost({
      methods: options.methods,
      kit,
      getConnection: () => (options.production ? prod : local),
      connections: () => fx.connections,
      ui: {
        confirm: async (request) => {
          fx.confirms.push(request);
          if (options.changeDuringPrompt) fx.connections[1] = { ...prod, refractConnectionId: 'replacement' };
          return fx.accept;
        },
        notify: (item) => fx.notices.push(item),
        sessionOpened: (item) => fx.opened.push(item),
      },
      theme: { current: () => 'light', onChange() {} },
      onConnectionChange() {},
      request: async (_, path, { method, params }, request) => {
        if (path === '/api/prism/scripted-document') return { url: 'http://127.0.0.1:1234/doc' };
        fx.calls.push({ method, ...params });
        if (method === 'refract/sessions/open' && options.cancelAfterDispatch) {
          start.abort();
          request?.signal?.throwIfAborted();
        }
        if (method === 'refract/plugins/inspect') {
          if (options.cancel) start.abort();
          return { result: identity };
        }
        if (method === 'refract/legacy/inspect')
          return { result: { ...identity, connectionId: local.refractConnectionId } };
        if (method === 'refract/sessions/dialog') fx.polling.push(params.sessionId);
        if (method === 'refract/sessions/dialog' && options.stalePoll && fx.controller)
          throw Object.assign(new Error('Late dialog response.'), { code: 'session_binding_changed' });
        if (method === 'refract/sessions/files') return { result: [...fx.files] };
        if (method === 'refract/sessions/rebind' && params.additional) {
          fx.state.host = { targetConnectionId: params.connectionId };
        }
        if (method === 'refract/sessions/requestClose') {
          if (options.export) fx.files.push({ id: 'f', name: 'saved.txt', length: 1 });
          return { result: { closed: true } };
        }
        if (method === 'refract/sessions/clipboard')
          return { result: { text: 'tool text', fromPlugin: true, version: 1 } };
        if (method === 'refract/sessions/rows') fx.aborted = request?.signal?.aborted;
        if (method === options.failOnce) {
          options.failOnce = null;
          throw new Error('Try later');
        }
        if (method === options.stale)
          throw Object.assign(new Error('Reload Prism to continue.'), { code: 'session_binding_changed' });
        return {
          result: {
            session: { id: params?.newSessionId ?? params?.sessionId, status: options.status ?? 'running' },
            state: fx.state,
          },
        };
      },
    });
    host.clipboard.writeText = async (text) => {
      fx.copied = text;
    };
    fx.mount = async () => {
      fx.controller = await mountOriginalTool(document.querySelector('main'), host, {
        packageId: identity.packageId,
        signal: start.signal,
        attach: options.attach ? { id: 'attached', version: identity.version, packageSha256: identity.sha256 } : null,
      });
    };
    try {
      await fx.mount();
    } catch (error) {
      fx.error = error.code;
    }
  }, fixture);
  return page;
}

// @test-kind security: every unverified package and requested target requires Production consent before opening or binding
test('Production consent covers unknown tools, untested versions and an original target request', async (t) => {
  for (const identity of [
    { packageId: 'Other' },
    { packageId: 'MsCrmTools.MetadataBrowser', version: 'unknown' },
    { packageId: 'MsCrmTools.MetadataBrowser', version: '1.2025.7.27' },
    featuredTool('Cinteros.Xrm.FetchXmlBuilder'),
  ]) {
    const page = await workbench(t, { identity, production: true });
    assert.equal(await page.evaluate(() => window.fx.error), 'declined');
    assert.equal(await page.evaluate(() => window.fx.calls.some((c) => c.method.endsWith('/open'))), false);
  }
  const qualified = await workbench(t, { identity: featuredTool('MsCrmTools.MetadataBrowser'), production: true });
  assert.equal(await qualified.evaluate(() => window.fx.controller.ready), true);
  assert.equal(await qualified.evaluate(() => window.fx.confirms.length), 0);
  const page = await workbench(t, { host: { connectionRequested: true, connectionRequestKind: 'target' } });
  const select = page.getByLabel('Connection for the tool');
  assert.deepEqual(await select.locator('option').allTextContents(), ['Local · Local', 'Live · Production']);
  await select.selectOption('two');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  assert.equal(await page.evaluate(() => window.fx.confirms.length), 1);
  assert.equal(await page.evaluate(() => window.fx.calls.some((c) => c.method.endsWith('/rebind'))), false);
  await page.evaluate(() => {
    window.fx.accept = true;
  });
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  const result = await page.evaluate(() => ({
    connection: window.fx.controller.connection.id,
    call: window.fx.calls.find((c) => c.method.endsWith('/rebind')),
  }));
  assert.equal(result.connection, 'one');
  assert.equal(result.call.connectionId, 'prod');
  assert.equal(result.call.additional, true);
  assert.match(await page.locator('.prism-tool-host').innerText(), /Target.*Production.*Live/s);
});

// @test-kind security: consent belongs to the exact profile the person saw, even when a different tab edits it
test('opening, rebinding and duplicating reject changed connections before dispatch', async (t) => {
  const pending = await workbench(t, { production: true, changeDuringPrompt: true });
  assert.equal(await pending.evaluate(() => window.fx.calls.some((c) => c.method.endsWith('/open'))), false);
  const page = await workbench(t, { host: { supportsDuplication: true, duplicateRequested: true } });
  const error = await page.evaluate(async () => {
    const fx = window.fx;
    fx.connections[0] = { ...fx.local, environment: 'prod' };
    try {
      await fx.controller.rebind(fx.local);
    } catch (error) {
      return error.code;
    }
  });
  assert.equal(error, 'connection_rebind_required');
  await page.getByRole('button', { name: 'Duplicate tab' }).click();
  assert.match(await page.locator('main').innerText(), /connection changed/i);
  assert.deepEqual(
    await page.evaluate(() => window.fx.calls.filter((c) => /\/(rebind|duplicate)$/.test(c.method))),
    [],
  );
});

// @test-kind security: workbench controls cannot continue against another page's changed session
test('a session rebound by another page retires its old controls without closing the new worker', async (t) => {
  const page = await workbench(t, { stale: 'refract/sessions/event' });
  const state = await page.evaluate(async () => {
    const fx = window.fx;
    await fx.view.transact(null, 'click').catch(() => {});
    await fx.view.transact(null, 'click').catch(() => {});
    return {
      ready: fx.controller.ready,
      removed: await fx.controller.close(),
      actions: fx.calls.filter((c) => /\/(event|close|requestClose)$/.test(c.method)).map((c) => c.method),
    };
  });
  assert.deepEqual(state, { ready: false, removed: true, actions: ['refract/sessions/event'] });
  assert.match(await page.getByRole('alert').innerText(), /Reload Prism/);
  assert.equal(await page.locator('.prism-live-surface').isVisible(), false);
});

test('a late poll from the previous binding cannot retire the page switching the worker', async (t) => {
  const page = await workbench(t, { stalePoll: true });
  const state = await page.evaluate(async () => {
    const fx = window.fx;
    fx.accept = true;
    await fx.controller.rebind(fx.prod);
    return [fx.controller.ready, fx.controller.connection.id];
  });
  assert.deepEqual(state, [true, 'two']);
});

test('a session that has already stopped is never reported as reopened', async (t) => {
  const page = await workbench(t, { attach: true, status: 'stopped' });
  assert.equal(await page.evaluate(() => window.fx.controller.ready), false);
  assert.equal(await page.evaluate(() => window.fx.updates.length), 0);
});

test('a tab closed during startup closes a worker registered after the first close request', async (t) => {
  const page = await workbench(t, { cancelAfterDispatch: true });
  const calls = await page.evaluate(() => window.fx.calls.filter((c) => /\/(open|close)$/.test(c.method)));
  assert.deepEqual(
    calls.map((c) => c.method.split('/').pop()),
    ['open', 'close', 'close'],
  );
  assert.equal(new Set(calls.map((c) => c.sessionId)).size, 1);
});

test('a failed attach retries the running session and closes that session', async (t) => {
  const page = await workbench(t, { attach: true, failOnce: 'refract/sessions/state' });
  assert.equal(await page.evaluate(() => window.fx.controller.ready), false);
  await page.getByRole('button', { name: 'Try again' }).click();
  assert.equal(await page.evaluate(() => window.fx.controller.ready), true);
  const result = await page.evaluate(async () => {
    await window.fx.controller.close();
    return window.fx.calls
      .filter((c) => c.method.endsWith('/state') || c.method.endsWith('/open') || c.method.endsWith('/requestClose'))
      .map((c) => c.sessionId);
  });
  assert.deepEqual(result, ['attached', 'attached', 'attached']);
  assert.equal(await page.evaluate(() => window.fx.controller.ready), false);
});

test('pointer motion and keyboard focus skip file enumeration while clicks still discover exports', async (t) => {
  const page = await workbench(t);
  const counts = await page.evaluate(async () => {
    const fx = window.fx;
    const count = () => fx.calls.filter((c) => c.method.endsWith('/files')).length;
    const before = count();
    await fx.view.transact(null, 'focus');
    await fx.view.transact(null, 'surface-pointer', { kind: 'move' });
    await fx.view.transact(null, 'drag', { phase: 'over' });
    const after = count();
    await fx.view.transact(null, 'surface-pointer', { kind: 'click' });
    return [after - before, count() - after];
  });
  assert.deepEqual(counts, [0, 1]);
});

test('rebinding after startup failure starts a new session on the chosen profile', async (t) => {
  const page = await workbench(t, { failOnce: 'refract/sessions/open' });
  const result = await page.evaluate(async () => {
    window.fx.accept = true;
    await window.fx.controller.rebind(window.fx.prod);
    return window.fx.calls.filter((c) => c.method.endsWith('/open')).map((c) => c.connectionId);
  });
  assert.deepEqual(result, ['local', 'prod']);
});

test('renderer hooks preserve load state, shortcuts, cancellation and nested dialog ownership', async (t) => {
  const page = await workbench(t, { host: { commands: { shortcuts: true }, supportsDuplication: true } });
  const result = await page.evaluate(async () => {
    const fx = window.fx;
    document.querySelector('main').dispatchEvent(new KeyboardEvent('keydown', { key: 'F5' }));
    await fx.hooks.readRows('grid', 0, 1, AbortSignal.abort());
    await fx.launch('fixture');
    return {
      loaded: fx.updates.at(-1).loaded,
      action: fx.calls.find((c) => c.method.endsWith('/event'))?.action,
      aborted: fx.aborted,
      poll: fx.polling.includes(fx.opened.at(-1).session.id),
      document: await fx.hooks.scriptedDocumentUrl?.('<p>fixture</p>'),
      dialog: await fx.dialogHooks?.scriptedDocumentUrl?.('<p>fixture dialog</p>'),
    };
  });
  assert.deepEqual(result, {
    loaded: true,
    action: { event: 'key', controlId: 'root', value: { code: 116 }, waitForOperations: false },
    aborted: true,
    poll: true,
    document: 'http://127.0.0.1:1234/doc',
    dialog: 'http://127.0.0.1:1234/doc',
  });
  await page.getByRole('button', { name: /actions/ }).click();
  const duplicate = page.getByRole('menuitem', { name: 'Duplicate tab' });
  assert.equal(await duplicate.count(), 1);
  await duplicate.click();
  assert.equal(await page.evaluate(() => window.fx.polling.includes(window.fx.opened[1].session.id)), true);
});

test('the tool clipboard supports explicit transfers in both directions', async (t) => {
  const page = await workbench(t);
  await page.getByRole('button', { name: /actions/ }).click();
  const clipboard = page.getByRole('menuitem', { name: 'Tool clipboard' });
  assert.equal(await clipboard.count(), 1);
  await clipboard.click();
  await page.getByRole('button', { name: 'Copy tool text' }).click();
  assert.equal(await page.evaluate(() => window.fx.copied), 'tool text');
  await page.getByLabel('Text for the tool').fill('pasted text');
  await page.getByRole('button', { name: 'Send text to tool' }).click();
  assert.equal(
    await page.evaluate(() => window.fx.calls.find((c) => c.method.endsWith('/clipboardWrite')).text),
    'pasted text',
  );
});

test('exports created while closing stay available after the tool tab is removed', async (t) => {
  const page = await workbench(t, { export: true });
  await page.evaluate(async () => {
    await window.fx.controller.close();
    window.fx.controller.destroy();
    document.querySelector('main').remove();
  });
  const file = page.getByRole('link', { name: 'saved.txt' });
  assert.equal(await file.count(), 1);
  assert.match(await file.getAttribute('href'), /\/f\/saved.txt$/);
});

test('a tab closed during inspection never opens an original session', async (t) => {
  const page = await workbench(t, { cancel: true });
  assert.equal(await page.evaluate(() => window.fx.calls.some((c) => c.method.endsWith('/open'))), false);
});

test('several link and file requests in one snapshot are retained and handled once', async (t) => {
  const page = await workbench(t);
  const notices = await page.evaluate(async () => {
    const fx = window.fx;
    fx.files = [{ id: 'one', name: 'z.txt', length: 1 }];
    fx.state.externalNavigation = [
      { sequence: 1, url: 'first' },
      { sequence: 2, url: 'second' },
    ];
    await fx.view.transact(null, 'click');
    fx.files.unshift({ id: 'one', name: 'a.txt', length: 1 });
    await fx.view.transact(null, 'click');
    await fx.view.transact(null, 'click');
    return fx.notices.map((item) => item.body);
  });
  assert.deepEqual(notices, ['z.txt', 'a.txt']);
  assert.deepEqual(await page.getByRole('link').allTextContents(), ['first', 'second']);
});

test('keyboard choices return focus and tabbing out dismisses a popover', async (t) => {
  const page = await workbench(t);
  const trigger = page.getByRole('button', { name: /actions/ });
  await trigger.press('Enter');
  await page.getByRole('menuitem', { name: 'Reload controls' }).press('Enter');
  assert.equal(await trigger.evaluate((node) => document.activeElement === node), true);
  await trigger.press('Enter');
  await page.evaluate(() => document.body.append(document.createElement('button')));
  await page.getByRole('menuitem', { name: 'Reload controls' }).press('Tab');
  assert.equal(await page.getByRole('menu').count(), 0);
});
