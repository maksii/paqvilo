// @test-kind observation: recorded on a hosted Power Pages site with the enhanced data model, 2026-12-24, two agreeing runs, a page for each title: the text of <title> and what page.title, page.adx_title and sitemap.current.title print
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { importPortal } from '../lib/importer.mjs';
import { createPortalRenderer } from '../lib/liquid.mjs';

const id = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const TITLES = {
  markup: 'Contoso <b>bold</b>',
  characters: `a & b "c" 'd' > e < f`,
  closing: 'Contoso </title><i>it</i>',
  entities: '&amp; &lt;b&gt; &#60; &nbsp;',
  lines: 'one\ntwo   three\tfour',
  symbols: 'é ü — ✓ 😀',
  letters: 'Łž Ω Ж 中 \u00a0 ` + = / \\',
  empty: '',
  liquid: 'Contoso {{ 1 | plus: 1 }} {% assign z = 1 %}',
  output: '[{{ params.q }}]',
  assigned: '[{% assign a = params.q | upcase %}{{ a }}]',
  escaped: '[{{ params.q | escape }}]',
  included: "Contoso {% include 'x_part' %}",
  missing: "Contoso {% include 'missing' %}",
  decoded: '[{{ params.w | url_decode }}]',
  failing: "{{ 5 | format: 'N2', params.q }}",
  script: 'Contoso <script>window.contoso = 1;</script>',
};
const BODY =
  'T[{{ page.title }}]T A[{{ page.adx_title }}]A N[{{ page.adx_name }}]N E[{{ page.title | escape }}]E S[{{ sitemap.current.title }}]S';

let renderer;
before(async () => {
  const files = {
    'website.yml': `adx_websiteid: ${id(1)}\nadx_name: Contoso`,
    'web-pages/home/Home.webpage.yml': `adx_webpageid: ${id(2)}\nadx_name: Home\nadx_title: Home\nadx_partialurl: /\nadx_pagetemplateid: ${id(3)}`,
    'page-templates/Main.pagetemplate.yml': `adx_pagetemplateid: ${id(3)}\nadx_name: Main\nadx_usewebsiteheaderandfooter: true\nadx_webtemplateid: ${id(4)}`,
    'web-templates/main/Main.webtemplate.yml': `adx_webtemplateid: ${id(4)}\nadx_name: Main`,
    'web-templates/main/Main.webtemplate.source.html': BODY,
    'web-templates/part/Part.webtemplate.yml': `adx_webtemplateid: ${id(5)}\nadx_name: x_part`,
    'web-templates/part/Part.webtemplate.source.html': 'part <i>',
  };
  files['web-pages/untitled/untitled.webpage.yml'] =
    `adx_webpageid: ${id(6)}\nadx_name: Untitled\nadx_partialurl: untitled\nadx_parentpageid: ${id(2)}\nadx_pagetemplateid: ${id(3)}`;
  for (const [index, [key, title]] of Object.entries(TITLES).entries())
    files[`web-pages/${key}/${key}.webpage.yml`] =
      `adx_webpageid: ${id(20 + index)}\nadx_name: name of ${key}\nadx_title: ${JSON.stringify(title)}\nadx_partialurl: ${key}\nadx_parentpageid: ${id(2)}\nadx_pagetemplateid: ${id(3)}`;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paqvilo-page-title-'));
  after(() => fs.rm(root, { recursive: true, force: true }));
  for (const [relative, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await fs.writeFile(path.join(root, relative), text);
  }
  renderer = createPortalRenderer(await importPortal(root));
});

const page = (key, query = { q: 'a&b' }) => renderer.renderPage(`/${key}/?${new URLSearchParams(query)}`, {});
const documentTitle = (html) => /<title>([\s\S]*?)<\/title>/.exec(html)[1];
/** What the page prints for the object of a letter in BODY. */
const printed = (html, letter) => new RegExp(String.raw`${letter}\[([\s\S]*?)\]${letter}`).exec(html)[1];

test('<title> holds the title encoded once more, and an output prints it as it is stored', async () => {
  for (const [key, expected] of [
    ['markup', 'Contoso &lt;b&gt;bold&lt;/b&gt;'],
    ['characters', 'a &amp; b &quot;c&quot; &#39;d&#39; &gt; e &lt; f'],
    ['closing', 'Contoso &lt;/title&gt;&lt;i&gt;it&lt;/i&gt;'],
    ['entities', '&amp;amp; &amp;lt;b&amp;gt; &amp;#60; &amp;nbsp;'],
    ['lines', 'one&#10;two   three&#9;four'],
    ['symbols', 'é ü &#8212; &#10003; &#128512;'],
    ['letters', 'Łž &#937; &#1046; &#20013; &#160; ` + = / \\'],
  ]) {
    const { html } = await page(key);
    assert.equal(documentTitle(html), expected, key);
    for (const letter of 'TAS') assert.equal(printed(html, letter), TITLES[key], `${key} ${letter}`);
  }
});

test('Liquid in a title runs for <title> only, and its result is encoded', async () => {
  for (const [key, expected] of [
    ['liquid', 'Contoso 2 '],
    ['output', '[a&amp;amp;b]'],
    ['assigned', '[A&amp;AMP;B]'],
    ['escaped', '[a&amp;amp;b]'],
    ['included', 'Contoso part &lt;i&gt;'],
    ['missing', 'Contoso Template &quot;missing&quot; not found.'],
  ]) {
    const { html } = await page(key);
    assert.equal(documentTitle(html), expected, key);
    for (const letter of 'TAS') assert.equal(printed(html, letter), TITLES[key], `${key} ${letter}`);
  }
});

test('an empty title leaves <title> blank, and the page shows its name', async () => {
  const { html } = await page('empty');
  assert.equal(documentTitle(html).trim(), '');
  assert.equal(printed(html, 'A'), '');
  for (const letter of 'TNS') assert.equal(printed(html, letter), 'name of empty', letter);
});

// @test-kind observation: live captures of default pages without a title column (Search, Page Not Found, Access Denied) on five hosted sites
test('a page without a title shows its name in <title> too', async () => {
  const { html } = await page('untitled');
  assert.equal(documentTitle(html).trim(), 'Untitled');
  for (const letter of 'TNS') assert.equal(printed(html, letter), 'Untitled', letter);
});

test('a script tag in a title carries the nonce of the page, except behind escape', async () => {
  const rendered = await page('script');
  for (const everyScript of [false, true]) {
    const { html } = renderer.scriptNoncesFor(rendered, { nonce: 'n0', pending: 'data-pending', everyScript });
    const script = (nonce) => `Contoso <script${nonce}>window.contoso = 1;</script>`;
    for (const letter of 'TAS') assert.equal(printed(html, letter), script(' nonce="n0"'), letter);
    assert.equal(documentTitle(html), 'Contoso &lt;script nonce=&quot;n0&quot;&gt;window.contoso = 1;&lt;/script&gt;');
    assert.equal(printed(html, 'E'), 'Contoso &lt;script&gt;window.contoso = 1;&lt;/script&gt;');
  }
});

// @test-kind security: a text the visitor sends reaches a page title only as encoded text of <title>: it ends no element, starts none, and no other output shows it
test('a text of the visitor in a title stays text inside <title>', async () => {
  const attacks = [
    '</title><script>window.sent = 1;</script>',
    '</TITLE ><img src=x onerror=sent()>',
    '<!--</title><svg onload=sent()>',
    '{{ 7 | times: 6 }}</title>',
    '"\'><b>sent</b>',
  ];
  for (const sent of attacks)
    for (const key of ['output', 'assigned', 'escaped', 'decoded', 'failing']) {
      const rendered = await page(key, { q: sent, w: encodeURIComponent(sent) });
      const { html } = renderer.scriptNoncesFor(rendered, { nonce: 'n0', pending: 'data-pending', everyScript: true });
      const title = documentTitle(html);
      assert.doesNotMatch(title, /[<>"']/, `${key} ${sent}`);
      assert.doesNotMatch(title, /42/, `${key} ${sent}`);
      assert.match(title, /sent|times/i, `${key} ${sent}`);
      assert.equal(html.match(/<title/gi).length, 1, `${key} ${sent}`);
      // Nothing of it stands behind the element: the page prints the title's source.
      const rest = html.slice(html.indexOf('</title>'));
      assert.doesNotMatch(rest, /window\.sent|sent\(\)|>sent</, `${key} ${sent}`);
      assert.equal(printed(html, 'T'), TITLES[key], `${key} ${sent}`);
    }
});
