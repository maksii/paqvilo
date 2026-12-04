// @test-kind contract: a tool that reads parsed scripts through the DevTools debugger never pauses the page at an authored `debugger` statement
import assert from 'node:assert/strict';
import test from 'node:test';
import { createDomProvenanceTransport } from '../lense/dom-provenance-transport.mjs';
import { createPortalProvenanceTransport } from '../lense/portal-provenance-transport.mjs';
import { observeBrowserPolicyDiagnostics } from '../mirage/acceptance-api.mjs';
import { observeQuickViewCompatibility } from '../mirage/lib/quick-view-replacements.mjs';
import { loopbackServer, sharedBrowser } from '../mirage/test-browser/shared-browser.mjs';

const browser = sharedBrowser({ headless: true });

const attachTransport = (create) => async (page, origin) => {
  const cdp = await page.context().newCDPSession(page);
  const attachment = await create({ request: page.context().request }, [{ origin }]).onAttach({
    cdp,
    configure: (method, params) => cdp.send(method, params),
    report: () => {},
  });
  return () => attachment.dispose();
};
const observers = {
  'Lense script provenance': attachTransport(createDomProvenanceTransport),
  'Lense response provenance': attachTransport(createPortalProvenanceTransport),
  'browser policy diagnostics': async (page, origin) => {
    const observer = await observeBrowserPolicyDiagnostics(page, { origin });
    return () => observer.dispose();
  },
  'quick view compatibility': async (page, origin) => {
    const observer = observeQuickViewCompatibility(await page.context().newCDPSession(page), origin);
    observer.consider(origin + '/xrm-adx/js/crmentityformview.js');
    await observer.verify([]);
  },
};

for (const [name, observe] of Object.entries(observers))
  test(`${name} keeps the page running through a debugger statement`, async (t) => {
    const { origin } = await loopbackServer(t, (_req, res) =>
      res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><h1>Invented page</h1>'),
    );
    const page = await browser.page(t);
    await page.goto(origin);
    const context = page.context();
    const author = await context.newCDPSession(page);
    const newSession = context.newCDPSession.bind(context);
    let statements = 0,
      pauses = 0;
    // The authored statement runs the moment the debugger is on, before the tool's next command can be answered.
    context.newCDPSession = async (target) => {
      const session = await newSession(target);
      const send = session.send.bind(session);
      session.on('Debugger.paused', () => {
        pauses++;
        void send('Debugger.resume');
      });
      session.send = async (method, params) => {
        const answer = await send(method, params);
        if (method === 'Debugger.enable') {
          await author.send('Runtime.evaluate', { expression: 'debugger;' });
          statements++;
        }
        return answer;
      };
      return session;
    };
    const dispose = await observe(page, origin);
    assert.equal(statements, 1);
    assert.equal(pauses, 0);
    await dispose?.();
  });
