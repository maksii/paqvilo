// @test-kind security: page code that replaces built-ins in a frame's initial empty window before a same-origin document commits there learns nothing of the provenance registries: no registry is installed in that window, nothing is claimed in it, and the lost provenance is reported
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../mirage/lib/browser-launch.mjs';
import { isRegistryCall, scriptProvenancePage } from './helpers/script-provenance-page.mjs';

let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

const source =
  'window.makeWidget=function(id){const node=document.createElement("button");node.id=id;document.body.append(node);};\n' +
  'makeWidget("created");\n';
const html = '<!doctype html><html><body><script src="/widget.js"></script></body></html>';

test("built-ins a page replaced in a frame's window before its document commits never see a registry", async (t) => {
  // What each transport sent to a registry (claim secrets), what page code captured, and the reported losses.
  const seen = { calls: [], captured: [], reports: [] };
  const fx = await scriptProvenancePage(t, browser, {
    html,
    source,
    onSession(cdp, transport) {
      const original = cdp.send.bind(cdp);
      cdp.send = (method, params) =>
        original(method, params).then((answer) => {
          if ([transport.domSlot, transport.slot].some((slot) => isRegistryCall(method, params, slot)))
            seen.calls.push(params.arguments[0].value);
          return answer;
        });
    },
    onError: (error) => seen.reports.push(error.message),
  });
  await fx.context.exposeBinding('inventedCaptured', (_source, value) => seen.captured.push(value));
  await fx.page.goto(fx.origin);
  assert.equal((await fx.verdict('created')).sourceRefs[0]?.relationship, 'created-by');
  // The page touches the frame's window before its document commits and replaces Object.defineProperty there, so it
  // would see every property a later install defined on that window.
  await fx.page.evaluate(() => {
    const frame = document.createElement('iframe');
    frame.src = '/child';
    document.body.append(frame);
    const inner = frame.contentWindow;
    const original = inner.Object.defineProperty;
    window.inventedStolen = [];
    inner.Object.defineProperty = function (target, key, descriptor) {
      if (typeof key === 'string' && /^__paqvilo|^(claim|release|publish|resolve)$/.test(key)) {
        window.inventedStolen.push(key);
        window.inventedCaptured(JSON.stringify({ planted: key }));
      }
      return original(target, key, descriptor);
    };
  });
  const lost = (kind) =>
    `a document took over the window of its frame's initial empty document, so its ${kind} provenance is not recorded`;
  for (const deadline = Date.now() + 30_000; Date.now() < deadline;) {
    if (seen.calls.length > 2 || seen.captured.length) break;
    if (['script', 'page'].every((kind) => seen.reports.some((message) => message.includes(lost(kind))))) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const child = fx.page.frames().find((frame) => frame !== fx.page.mainFrame());
  await child.waitForURL(fx.origin + '/child');
  assert.deepEqual(
    {
      stolen: await fx.page.evaluate(() => window.inventedStolen),
      captured: seen.captured,
      calls: seen.calls.length,
      registries: await child.evaluate(
        ({ dom, portal }) => [Object.hasOwn(window, dom), Object.hasOwn(window, portal)],
        { dom: fx.transport.domSlot, portal: fx.transport.slot },
      ),
    },
    { stolen: [], captured: [], calls: 2, registries: [false, false] },
    'only the top document was claimed; the prepared window holds no registry',
  );
  for (const kind of ['script', 'page'])
    assert.ok(
      seen.reports.some((message) => message.includes(lost(kind))),
      `the lost ${kind} provenance is reported: ${JSON.stringify(seen.reports)}`,
    );
});
