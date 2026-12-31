// A Lense overlay session with its panel, in a headless browser that reaches the invented loopback portal only.
import { after } from 'node:test';
import { chromium } from 'playwright-core';
import { ownedFixture } from '../../mirage/testing/owned-fixture.mjs';
import { browserChannel } from '../../mirage/lib/browser-launch.mjs';
import { OverlaySession } from '../../lense/session.mjs';
import { attachSession } from '../../lense/browser.mjs';
import { enablePanel } from '../../lense/panel.mjs';
import { SITE } from '../../test/fixture.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

// The browsers of the test file that uses this helper, one for each set of switches its tests ask for: the first test
// that needs one starts it, and all close after the file's last test. Hang guard only, as for every hook that closes a
// browser.
const fileBrowsers = new Map();
function fileBrowser(args) {
  const key = JSON.stringify(args);
  if (!fileBrowsers.has(key)) {
    const channel = browserChannel();
    fileBrowsers.set(
      key,
      chromium.launch({
        channel: channel === 'chromium' ? undefined : channel,
        headless: true,
        args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', ...args],
      }),
    );
  }
  return fileBrowsers.get(key);
}
after(
  async () => {
    for (const starting of fileBrowsers.values()) await (await starting.catch(() => {}))?.close();
  },
  { timeout: SCENARIO_HANG_GUARD_MS },
);

/**
 * Opens `fx` (a fixture of test/fixture.mjs) as the sources of the portal that `start()` brings up; `start` resolves
 * to the portal's origin and runs after every cleanup is registered. The panel, the session, the browser context and
 * then the `close` callbacks are released in that order, and the fixture is removed last. `allow` names other origins
 * the page may reach, `args` adds browser switches and `session` adds session options.
 *
 * Every call has a browser context of its own in a browser of the test file: the one that was started with the same
 * `args`, so calls with other switches never share a browser.
 */
export async function overlayPanel(
  t,
  fx,
  start,
  { allow = () => [], args = [], session: extra = {}, close = [] } = {},
) {
  let context, panel, detach;
  ownedFixture(t).add(async () => {
    await panel?.dispose();
  });
  ownedFixture(t).add(async () => {
    await detach?.();
  });
  ownedFixture(t).add(async () => {
    await context?.close();
  });
  for (const release of close) ownedFixture(t).add(release);
  ownedFixture(t).remove(async () => {
    fx.cleanup();
  });
  const origin = await start();
  const reachable = new Set([origin, ...allow()]);
  const browser = await fileBrowser(args);
  context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 } });
  await context.route('**/*', (route) =>
    reachable.has(new URL(route.request().url()).origin) ? route.fallback() : route.abort(),
  );
  const session = new OverlaySession({
    sourceDir: fx.dir,
    origin,
    site: structuredClone(SITE),
    sourceMaps: false,
    siteName: 'Invented',
    envName: 'loopback',
    stateDir: fx.dir,
    browser: {},
    ...extra,
  });
  const page = await context.newPage();
  detach = await attachSession(context, session);
  panel = enablePanel(context, session);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return { origin, context, session, page, panel, errors };
}
