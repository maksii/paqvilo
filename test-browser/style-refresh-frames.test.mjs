// @test-kind contract: saved styles reach the same-origin frames and open components of a page without a reload, designed by Paqvilo and exercised on an invented loopback portal
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createFixture } from '../test/fixture.mjs';
import { refreshPages } from '../lense/browser.mjs';
import { overlayPanel } from './helpers/overlay-panel.mjs';
import { listenOwnedServer } from './helpers/owned-server.mjs';

const LINK = '<link rel="stylesheet" href="/scripts/theme.css">';
const colour = (value) => `#x{color:rgb(${value})}`;

test('a saved stylesheet and custom page CSS reach frames and components, and only an import reloads the page', async (t) => {
  const fx = createFixture();
  fx.write('web-files/theme.css', colour('1,0,0'));
  fx.write(
    'web-files/theme.css.webfile.yml',
    fs
      .readFileSync(fx.file('web-files/app.js.webfile.yml'), 'utf8')
      .replaceAll('app.js', 'theme.css')
      .replace('text/javascript', 'text/css'),
  );
  const frame = (address, id = 'inner') => `<iframe id="${id}" src="${address}"></iframe>`;
  const component = `<div id="component"></div><script>component.attachShadow({ mode: 'open' }).innerHTML = '${LINK}<p id="x">component</p>';</script>`;
  let external = '';
  const pages = {
    '/leaf': `${LINK}<p id="x">leaf</p>`,
    '/middle': `${LINK}<p id="x">middle</p>${frame('/leaf')}`,
    '/linked': () => `${LINK}<p id="x">page</p>${frame('/middle')}${component}<iframe src="${external}/"></iframe>`,
    '/imported': `<style>@import url("/scripts/theme.css");</style><p id="x">page</p>${frame('/leaf')}`,
    '/framed': `<p id="x">page</p>${frame('/leaf')}`,
    '/custom': `<style id="own">#x{color:rgb(9,0,0)}</style><p id="x">page</p>`,
    '/host': `<p id="x">page</p>${frame('/custom')}`,
  };
  const loads = [];
  const server = http.createServer((request, response) => {
    const { pathname } = new URL(request.url, 'http://portal');
    loads.push(pathname);
    const body = pages[pathname] ?? '';
    response
      .writeHead(200, { 'content-type': 'text/html' })
      .end(`<!doctype html><title>Invented styles</title>${typeof body === 'function' ? body() : body}`);
  });
  const other = http.createServer((_request, response) =>
    response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Elsewhere</title>'),
  );
  const { origin, page, context, session } = await overlayPanel(
    t,
    fx,
    async () => {
      external = await listenOwnedServer(t, other);
      return listenOwnedServer(t, server);
    },
    { allow: () => [external] },
  );
  // The colours of #x in the page, its frames (outermost first) and its component.
  const colours = () =>
    page.evaluate(() => {
      const read = (tree) => getComputedStyle(tree.getElementById('x')).color;
      const found = [read(document)];
      for (let inner = document.getElementById('inner'); inner; inner = inner.contentDocument.getElementById('inner'))
        found.push(read(inner.contentDocument));
      if (document.getElementById('component')) found.push(read(document.getElementById('component').shadowRoot));
      return found;
    });
  const shows = async (expected) => {
    while (JSON.stringify(await colours().catch(() => null)) !== JSON.stringify(expected)) {
      // A test that ran out of time ends its polling with it.
      t.signal.throwIfAborted();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const css = fx.file('web-files/theme.css');
  let shade = 1;
  const save = async () => {
    fs.writeFileSync(css, colour(`${++shade},0,0`));
    session.refresh([css]);
    loads.length = 0;
    return refreshPages(context, session, [css]);
  };
  const now = () => `rgb(${shade}, 0, 0)`;

  await page.goto(`${origin}/linked`);
  await shows(Array(4).fill(now()));
  assert.equal(await save(), 'css');
  await shows(Array(4).fill(now()));
  assert.deepEqual(loads, [], 'no document was loaded again');

  // A frame's link does not stand for the page's own import: the page still reloads.
  await page.goto(`${origin}/imported`);
  await shows(Array(2).fill(now()));
  assert.equal(await save(), 'reload');
  await shows(Array(2).fill(now()));

  await page.goto(`${origin}/framed`);
  await shows(['rgb(0, 0, 0)', now()]);
  assert.equal(await save(), 'reload');
  await shows(['rgb(0, 0, 0)', now()]);

  // Custom CSS of the page a frame shows, while the tab itself shows another page.
  await page.goto(`${origin}/host`);
  await shows(['rgb(0, 0, 0)', 'rgb(9, 0, 0)']);
  const source = { file: 'custom.css', rel: 'custom.css', kind: 'page-css', pageUrl: '/custom' };
  const changed = new Map([['custom.css', { before: '#x{color:rgb(9,0,0)}', after: '#x{color:rgb(10,0,0)}' }]]);
  const custom = {
    cfg: session.cfg,
    disabled: new Set(),
    rel: (file) => file,
    model: { webFiles: [], inlineSources: [source] },
    rewriter: { blockChanges: changed },
  };
  assert.equal(await refreshPages(context, custom, ['custom.css']), 'css');
  await shows(['rgb(0, 0, 0)', 'rgb(10, 0, 0)']);
  assert.equal(
    await refreshPages(context, custom, ['custom.css']),
    'skipped',
    'no document of the tab holds the old text',
  );
});
