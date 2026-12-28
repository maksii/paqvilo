// @test-kind contract: what Mirage makes of a page's report that its footer covers content (docs/configuration.md, compat.footerSpacing)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { answerFooterOverlap } from '../lib/footer-overlap.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const ROUTE = '/__sim/footer-overlap';
const item = (selector, more) => ({ selector, footer: 'footer', pixels: 20, percent: 50, ...more });

async function site(t, options = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'footer-overlap-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const files = {
    'website.yml': 'adx_websiteid: site\nadx_name: Contoso',
    'web-pages/home/Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_isroot: true\nadx_partialurl: /\nadx_pagetemplateid: main',
    'page-templates/Main.pagetemplate.yml':
      'adx_pagetemplateid: main\nadx_name: Main\nadx_webtemplateid: main\nadx_usewebsiteheaderandfooter: false',
    'web-templates/main/Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'web-templates/main/Main.webtemplate.source.html':
      '<!doctype html><html><head><title>Home</title></head><body><p>Text</p><footer>Contoso</footer></body></html>',
  };
  for (const [name, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), body);
  }
  const app = await createSimulator({
    sourceDir: root,
    stateFile: path.join(root, 'state.json'),
    watch: false,
    ...options,
  });
  ownedFixture(t).add(() => app.close());
  return app;
}
const post = (app, report, headers = {}) =>
  fetch(app.url + ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(report),
  });
const overlaps = async (app) => {
  const { diagnostics } = await (await fetch(app.url + '/_sim/api/diagnostics')).json();
  return diagnostics.filter((entry) => entry.code === 'PAGE_FOOTER_OVERLAP');
};

test('one entry per page and element counts every report, whatever the width', async (t) => {
  const app = await site(t);
  const report = (page, width, items) => ({ __RequestVerificationToken: app.portalToken, page, width, items });
  for (const width of [768, 600])
    assert.equal((await post(app, report('/', width, [item('button#send')]))).status, 204);
  await post(app, report('/', 768, [item('a#help')]));
  await post(app, report('/orders', 768, [item('button#send')]));
  const entries = await overlaps(app);
  assert.deepEqual(entries.map(({ path, selector, width, count }) => [path, selector, width, count]).sort(), [
    ['/', 'a#help', 768, 1],
    ['/', 'button#send', 600, 2],
    ['/orders', 'button#send', 768, 1],
  ]);
  const [entry] = entries;
  assert.equal(entry.severity, 'warning');
  assert.match(entry.message, /^The footer footer covers button#send at the end of \/: 20 pixels .* 600 pixels wide\./);
});

// @test-kind security: only the visitor's own page can add a finding, and it cannot push the other findings out
test('a report needs the request token of the page and the address of the portal, and the list stays bounded', async (t) => {
  const app = await site(t);
  const report = { page: '/', width: 768, items: [item('button#send')] };
  const token = { __RequestVerificationToken: app.portalToken };
  assert.equal((await post(app, report)).status, 403);
  assert.equal((await post(app, { ...report, __RequestVerificationToken: 'invented' })).status, 403);
  assert.equal((await post(app, { ...report, ...token }, { origin: 'https://foreign.invalid' })).status, 403);
  assert.equal((await fetch(app.url + ROUTE)).status, 405);
  assert.equal((await post(app, { ...report, ...token, padding: 'x'.repeat(9000) })).status, 413);
  assert.deepEqual(await overlaps(app), []);
  for (let index = 0; index < 60; index++)
    await post(app, { ...report, ...token, items: [item('p#row' + index), item('a#row' + index)] });
  assert.equal((await overlaps(app)).length, 50);
  await post(app, { ...report, ...token, items: [item('p#row0')] });
  assert.equal((await overlaps(app)).find((entry) => entry.selector === 'p#row0').count, 2);
});

// @test-kind security: text of a visitor's page reaches the lists and terminals of Mirage bounded and without control characters
test('only the known fields of a report are read, as short text and whole numbers', async () => {
  const findingsOf = async (report) => {
    const findings = [];
    await answerFooterOverlap(
      { method: 'POST', headers: {} },
      { writeHead: (status) => assert.equal(status, 204), end() {} },
      {
        accepts: () => true,
        body: async () => report,
        listed: () => findings,
        record: (finding) => findings.push(finding),
      },
    );
    return findings;
  };
  const [finding] = await findingsOf({
    page: '/a\u001b[31m\nb',
    width: 768.4,
    items: [item('p\u202e\u0000#x' + 'y'.repeat(500), { percent: 1e9, pixels: 3.6, message: 'mine', code: 'MINE' })],
  });
  assert.equal(finding.path, '/a [31m b');
  assert.equal(finding.selector.length, 200);
  assert.match(finding.selector, /^p #xy+$/);
  assert.deepEqual([finding.width, finding.coveredPixels, finding.coveredPercent], [768, 4, 100]);
  assert.equal(finding.code, 'PAGE_FOOTER_OVERLAP');
  assert.doesNotMatch(finding.message, /mine/);
  for (const report of [
    null,
    {},
    { page: 'https://foreign.invalid', width: 768, items: [item('p')] },
    { page: '/', width: 768, items: 'p' },
    { page: '/', width: 768, items: [null, 1, item(''), item({}), item('p', { pixels: '20' })] },
  ])
    assert.deepEqual(await findingsOf(report), []);
  assert.equal((await findingsOf({ page: '/', width: 1, items: Array(9).fill(item('p')) })).length, 5);
});

test('compat.footerSpacing selects the check, the repair or neither', async (t) => {
  const scripts = async (compat) => {
    const app = await site(t, compat ? { compat } : {});
    const html = await (await fetch(app.url)).text();
    const bundle = await (await fetch(app.url + '/resource/powerappsportal/dist/app.bundle-123abc.js')).text();
    return ['footer-overlap-check.js', 'footer-spacing-compat.js'].filter((name) => {
      assert.equal(bundle.includes(`Local equivalent part: ${name}`), html.includes(name), name);
      return html.includes(name);
    });
  };
  assert.deepEqual(await scripts(), ['footer-overlap-check.js']);
  assert.deepEqual(await scripts({ footerSpacing: true }), ['footer-spacing-compat.js']);
  assert.deepEqual(await scripts({ footerSpacing: false }), []);
});
