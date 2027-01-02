// @test-kind observation: recorded on every layout page of six Power Pages sites, each opened signed in: the globals the platform defines ahead of the site's header
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { parse } from 'parse5';
import { ticketSite } from './support/ticket-forms-site.mjs';

const scriptsOf = (html) => {
  const found = [];
  const visit = (node) => {
    if (node.nodeName === 'script') found.push((node.childNodes ?? []).map(({ value }) => value).join(''));
    for (const child of node.childNodes ?? []) visit(child);
  };
  visit(parse(html));
  return found;
};
const SITE = { liquid: '<script>window.x_seen = isPortalUserLoggedIn;</script>' };
const isGlobals = (body) => body.includes('var isPortalUserLoggedIn');

/** Runs the globals and the authored script of a page; `stored` is what the session storage holds before. */
function run(html, stored = {}) {
  const scripts = scriptsOf(html);
  const at = scripts.findIndex(isGlobals);
  assert.equal(scripts.filter(isGlobals).length, 1, 'one definition');
  assert.ok(at < scripts.findIndex((body) => body.includes('x_seen')), 'ahead of the authored scripts');
  const storage = Object.defineProperty({ ...stored }, 'removeItem', {
    value(key) {
      delete this[key];
    },
  });
  const context = vm.createContext({ sessionStorage: storage, document: { currentScript: { nonce: 'x-nonce' } } });
  context.window = context;
  for (const body of [scripts[at], 'window.x_seen = isPortalUserLoggedIn;']) vm.runInContext(body, context);
  return { context, storage };
}

test('a signed-in page defines the platform globals, which authored scripts read', async (t) => {
  const site = await ticketSite(t, SITE);
  const { context, storage } = run(await site.page('/'));
  assert.equal(context.x_seen, 'True');
  assert.equal(context.DisableCkEditor.Value, 'False');
  assert.equal(context.enableOmniChannelWidgetWithSiteCopilot, 'False');
  assert.equal(
    vm.runInContext('enableOmniChannelSessionRefreshSetting', context),
    undefined,
    'declared, without a value',
  );
  assert.equal(context.isPvaBotAuthenticated, undefined);
  assert.equal(context.CSPSettings.nonce, 'x-nonce');
  assert.equal(context.FabricConfig.mergeStyles.cspSettings, context.CSPSettings);
  assert.deepEqual({ ...storage }, { isPvaBotAuthenticated: 'True' });
});

test('a changed sign-in state clears what the chat widget keeps for the session', async (t) => {
  const site = await ticketSite(t, SITE);
  const html = await site.page('/');
  const kept = { c2Token: 'a', conversation_Id: 'b', bot_c2Token: 'c', botdirectLinetoken: 'd', x_own: 'e' };
  assert.deepEqual(
    { ...run(html, { ...kept, isPvaBotAuthenticated: 'False' }).storage },
    { x_own: 'e', isPvaBotAuthenticated: 'True', triggerPvaBotSignOut: true },
  );
  assert.deepEqual(
    { ...run(html, { ...kept, isPvaBotAuthenticated: 'True' }).storage },
    { ...kept, isPvaBotAuthenticated: 'True' },
  );
});

// @test-kind observation: recorded 2027-01 on two Power Pages sites, two runs each: a page opened signed out writes var isPortalUserLoggedIn = 'False', signed in 'True'
test("a page of a visitor who is not signed in says 'False'", async (t) => {
  const site = await ticketSite(t, SITE);
  const html = await (await fetch(site.app.url + '/', { headers: { accept: 'text/html' } })).text();
  assert.equal(run(html).context.x_seen, 'False');
});
