// @test-kind contract: Prism DOM, CSS and browser code with invented loopback data and no daemon.
import assert from 'node:assert/strict';
import { before, after } from 'node:test';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../../mirage/lib/browser-launch.mjs';

const origin = 'http://127.0.0.1:8797';
let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

export async function shell(t, data, view) {
  const page = await browser.newPage();
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    const path = url.pathname;
    if (path === '/') return route.fulfill({ path: 'prism/ui/index.html' });
    if (path.startsWith('/app/')) return route.fulfill({ path: 'prism/ui/' + path.slice(5) });
    if (path.startsWith('/ui-kit/')) return route.fulfill({ path: 'mirage/admin/' + path.slice(8) });
    if (path.startsWith('/kit/'))
      return route.fulfill({
        contentType: path.endsWith('.css') ? 'text/css' : 'text/javascript',
        body: path.endsWith('.css')
          ? ''
          : `
          export class LiveControlView { setPaintingPaused() {} update() {} }
          export class OriginalDialogs { during(operation) { return operation(); } }
          export const originalNavigationAction = () => null;
        `,
      });
    if (path === '/api/prism/status')
      return route.fulfill({
        json: {
          version: 'test',
          state: '/state',
          refract: { kit: true, ready: true, root: '/refract', status: { originalHostAvailable: true } },
        },
      });
    if (path === '/api/prism/browsers') return route.fulfill({ json: [{ id: 'default', name: 'System' }] });
    if (path === '/api/prism/mirage/targets')
      return route.fulfill({ json: { targets: data.targets ?? [], folders: ['/test'], fixedFolders: ['/test'] } });
    if (path === '/api/prism/connections' && request.method() === 'GET')
      return route.fulfill({ json: data.connections });
    if (path === '/api/refract/rpc') {
      const { method } = request.postDataJSON();
      if (method === 'refract/plugins/list') return route.fulfill({ json: { result: data.installed ?? [] } });
      if (method === 'refract/sessions/list') return route.fulfill({ json: { result: data.running ?? [] } });
    }
    if (data.respond) return route.fulfill(await data.respond(path, request));
    errors.push(path);
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto(origin + '/#' + view);
  await page.locator(view === 'workbench' ? '#workbench-tabs .prism-tab-add' : '#content .prism-page').waitFor();
  return page;
}
