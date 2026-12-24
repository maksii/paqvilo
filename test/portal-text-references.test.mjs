// @test-kind observation: hosted pages write a page title into <title> with numeric references for every character from U+0370 up, the no-break space, line breaks and tabs, and their server controls write a web link's name into title="…" with &#32; for a space and a snippet's line break as &#13;&#10; (recorded on hosted sites; the texts here are invented).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { PortalModel } from '../lense/portal-model.mjs';
import { GitBaseline } from '../lense/git.mjs';
import { HtmlRewriter } from '../lense/html-rewriter.mjs';
import { editSource } from '../lense/source-edit.mjs';
import { createSourceInspector } from '../lense/source-inspection.mjs';
import { createFixture, SITE, HOME_ID } from './fixture.mjs';

const site = { ...SITE, markup: { ...SITE.markup, kinds: [...SITE.markup.kinds, 'metadata-markup'] } };
let fx;
beforeEach(() => {
  fx = createFixture();
});
afterEach(() => fx.cleanup());

const TITLE_FILE = 'web-pages/contact/content-pages/Contact.en-US.webpage.yml';
const LINK_FILE = 'weblink-sets/profile/Profile.en-US.weblinkset.weblink.yml';
const SNIPPET_FILE = 'content-snippets/security-title/Security-Title.en-US.contentsnippet.value.html';

const page = (head, body = '<main>Contact</main>') =>
  `<!DOCTYPE html>\n<html><head>${head}</head><body>\n${body}\n</body></html>\n`;
/** The hosted <title> element around a title as it stands in the page. */
const title = (written) => `<title>\r\n\t\r\n\t\t${written}\r\n\t\t\r\n</title>`;

/** Commits a page with the title `before` and changes it to `after`. */
function changedTitle(before, after) {
  fx.write(
    'web-pages/contact/Contact.webpage.yml',
    `adx_webpageid: contact-root\nadx_name: Contact\nadx_partialurl: contact\nadx_parentpageid: ${HOME_ID}\n`,
  );
  fx.write(
    TITLE_FILE,
    `adx_webpageid: contact-en\nadx_name: Contact\nadx_rootwebpageid: contact-root\nadx_partialurl: contact\nadx_title: ${JSON.stringify(before)}\n`,
  );
  fx.commit();
  changeField(TITLE_FILE, 'adx_title', after);
}
const changeField = (file, field, after) =>
  editSource(
    new PortalModel(fx.dir).inlineSources.find((item) => item.file === fx.file(file) && item.field === field),
    () => after,
  );
const rewriter = () =>
  new HtmlRewriter({ model: new PortalModel(fx.dir), site, baseline: new GitBaseline(fx.dir, 'HEAD') });
const rewrite = (html, options) => rewriter().rewrite(html, '/contact/', options);

// [what, title in the export, the same in the page, new title, the same in the page]
const RECORDED_FORMS = [
  ['a dash', 'Contact — Contoso', 'Contact &#8212; Contoso', 'Write — Contoso', 'Write &#8212; Contoso'],
  ['Greek', 'Επαφή', '&#917;&#960;&#945;&#966;&#942;', 'Ω', '&#937;'],
  ['Cyrillic', 'Контакт', '&#1050;&#1086;&#1085;&#1090;&#1072;&#1082;&#1090;', 'Ж', '&#1046;'],
  ['accented Latin letters, which stay', 'Łódź é — ü', 'Łódź é &#8212; ü', 'ž — Ł', 'ž &#8212; Ł'],
  ['an emoji', 'Hello 😀 there', 'Hello &#128512; there', 'Bye 😀', 'Bye &#128512;'],
  ['a no-break space', 'Contact\u00a0us', 'Contact&#160;us', 'Write\u00a0us', 'Write&#160;us'],
  ['a line break and a tab', 'one\ntwo\tthree', 'one&#10;two&#9;three', 'uno\ntwo\tthree', 'uno&#10;two&#9;three'],
  [
    'markup beside a dash',
    '<b>A</b> — "B"',
    '&lt;b&gt;A&lt;/b&gt; &#8212; &quot;B&quot;',
    "D's — <i>",
    'D&#39;s &#8212; &lt;i&gt;',
  ],
  [
    'a reference spelled out',
    'A &amp; &#8212; —',
    'A &amp;amp; &amp;#8212; &#8212;',
    'B &#8212; —',
    'B &amp;#8212; &#8212;',
  ],
  ['a new dash in a plain title', 'Contact us', 'Contact us', 'Write — us', 'Write &#8212; us'],
];
for (const [what, before, served, after, written] of RECORDED_FORMS)
  test(`a title edit is laid over the <title> of a hosted page: ${what}`, () => {
    changedTitle(before, after);
    const result = rewrite(page(title(served)));
    assert.equal(result.html, page(title(written)));
    assert.deepEqual(
      result.applied.map((entry) => entry.rel),
      [`${TITLE_FILE}#adx_title`],
    );
  });

test('a short title is found between the line breaks and tabs of <title>, and only when it stands alone', () => {
  changedTitle('Home', 'Start');
  const suffix = '\n\t\t‧  Contoso Portal';
  assert.equal(rewrite(page(title('Home' + suffix))).html, page(title('Start' + suffix)));
  for (const other of ['Home page', 'My Home', 'Home &#8212; Contoso', '&#8212; Home'])
    assert.equal(rewrite(page(title(other))).html, page(title(other)));
  const elsewhere = page('<title>Contoso</title>', '<p>\n\t\tHome\n</p>');
  assert.equal(rewrite(elsewhere).html, elsewhere);
});

// @test-kind contract: <title> holds the title and nothing else on its line, so a title too short to look for in a page is found there and only there.
test('a title of one or two characters is found in <title> and nowhere else', () => {
  const suffix = '\n\t\t‧  Contoso Portal';
  const body = '<nav><a href="/">QA</a></nav><h1>QA</h1><p title="QA">\n\tQA\n</p><svg><title>QA</title></svg>';
  changedTitle('QA', 'Q — A');
  assert.deepEqual(rewriter().unsupported, []);
  assert.equal(rewrite(page(title('QA'), body)).html, page(title('Q &#8212; A'), body));
  assert.equal(rewrite(page(title('QA' + suffix), body)).html, page(title('Q &#8212; A' + suffix), body));
  for (const other of ['QA team', 'Our QA', 'QA &#8212; Contoso', 'FAQA'])
    assert.equal(rewrite(page(title(other), body)).html, page(title(other), body));
});

for (const [before, served, after, written] of [
  ['首页', '&#39318;&#39029;', '主页', '&#20027;&#39029;'],
  ['Ω', '&#937;', '<b>', '&lt;b&gt;'],
])
  test(`a title as short as ${before} is found in its references`, () => {
    changedTitle(before, after);
    assert.equal(rewrite(page(title(served))).html, page(title(written)));
  });

test('with the export index the title edit lands in a <title> with references', async () => {
  changedTitle('Contact — Contoso', 'Write — Contoso');
  const sourceIndex = await createSourceInspector({ sourceDir: fx.dir }).sourceIndexFor('/contact/');
  const result = rewrite(page(title('Contact &#8212; Contoso')), { isDocument: true, sourceIndex });
  assert.match(result.html, /<title[^>]*>\r\n\t\r\n\t\tWrite &#8212; Contoso\r\n/);
});

test('a heading keeps its raw form beside the <title> of the same page', () => {
  changedTitle('Contact — Contoso', 'Write — Ω');
  const result = rewrite(page(title('Contact &#8212; Contoso'), '<h1>Contact — Contoso</h1>'));
  assert.equal(result.html, page(title('Write &#8212; &#937;'), '<h1>Write — Ω</h1>'));
});

test('a heading that escapes the title keeps the references of the escape filter', () => {
  changedTitle('Café & menu', "Thé — <i>Ada's</i>");
  const result = rewrite(page(title('Café &amp; menu'), '<h1>Caf&#233; &amp; menu</h1>'));
  assert.equal(
    result.html,
    page(title('Thé &#8212; &lt;i&gt;Ada&#39;s&lt;/i&gt;'), '<h1>Th&#233; — &lt;i&gt;Ada&#39;s&lt;/i&gt;</h1>'),
  );
});

test('a heading that prints a title with markup characters as they are is left alone', () => {
  changedTitle('Food & drink', 'Food <b>first</b>');
  const heading = '<h1>Food & drink</h1>';
  assert.equal(
    rewrite(page(title('Food &amp; drink'), heading)).html,
    page(title('Food &lt;b&gt;first&lt;/b&gt;'), heading),
  );
});

// @test-kind contract: named and hexadecimal references, in either case, name the same characters as decimal ones (HTML standard); a title with a raw dash keeps it.
test('every spelling of a reference is the character it names', () => {
  changedTitle('Contact — "Ω"', 'Write — "Ω"');
  for (const served of [
    'Contact &mdash; &#34;&Omega;&#x22;',
    'Contact &#x2014; &quot;&#x3a9;&quot;',
    'Contact &#X2014; &quot;&#x3A9;&quot;',
    'Contact &#08212; &#x0022;&#0937;&#034;',
  ])
    assert.equal(rewrite(page(title(served))).html, page(title('Write &#8212; &quot;&#937;&quot;')), served);
  assert.equal(rewrite(page(title('Contact — &quot;Ω&quot;'))).html, page(title('Write — &quot;Ω&quot;')));
  // An unknown name and a number that is no character are the text they are.
  const other = page(title('Contact &dash8212; &quot;Ω&quot; &#1114112;'));
  assert.equal(rewrite(other).html, other);
});

// @test-kind security: a page title is text: whatever it holds, no element, attribute or script comes out of it in the page.
test('no markup comes out of a title', () => {
  const attack = '</title><script>alert(1)</script><img src=x onerror="alert(2)"> — \' &lt;b&gt; &#60;i&#62;';
  changedTitle('Contact — Contoso', attack);
  const heading = '<h1 title="Contact &#8212; Contoso">Contact — Contoso</h1><p>Contact&#32;&#8212;&#32;Contoso</p>';
  const { html } = rewrite(page(title('Contact &#8212; Contoso'), heading));
  assert.ok(!html.includes('Contoso'));
  assert.ok(!/<script|<img|<i>|<b>/i.test(html));
  assert.equal(html.match(/<\/title>/gi).length, 1);
  assert.equal(html.match(/<[a-z!/][^>]*>/gi).length, page(title(''), heading).match(/<[a-z!/][^>]*>/gi).length);
  assert.match(html, /&lt;\/title&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  // A reference spelled out in the title stays spelled out.
  assert.match(html, /&amp;lt;b&amp;gt; &amp;#60;i&amp;#62;/);
  assert.match(html, /<h1 title="&lt;\/title&gt;[^"]*">/);
});

const linkRecord = (name) =>
  `- adx_displayorder: 1\n  adx_name: ${JSON.stringify(name)}\n  adx_weblinkid: link-profile\n  adx_weblinksetid: set-profile\n`;
const link = (tooltip, name) =>
  `<a class="weblink&#32;list-group-item" href="/profile/" title="${tooltip}"><span class="weblink-name">${name}</span></a>`;

test("a web link's new name reaches the tooltip a server control writes with references", () => {
  fx.write(LINK_FILE, linkRecord('My profile'));
  fx.commit();
  changeField(LINK_FILE, 'adx_name', 'My <own> "page"');
  const result = rewrite(page('<title>Contact</title>', link('My&#32;profile', 'My profile')));
  assert.equal(
    result.html,
    page('<title>Contact</title>', link('My&#32;&lt;own&gt;&#32;&quot;page&quot;', 'My <own> "page"')),
  );
  assert.deepEqual(
    result.applied.map(({ rel, action }) => [rel, action]),
    [[`${LINK_FILE}#0.adx_name`, 'patched 2 changes']],
  );
});

test('a snippet that a server control writes as text is matched in its references', () => {
  fx.write(SNIPPET_FILE, 'Security\n');
  fx.write(SNIPPET_FILE.replace('.value.html', '.yml'), 'adx_name: Security Title\n');
  fx.commit();
  fx.write(SNIPPET_FILE, 'Safety — first\n');
  const result = rewrite(page('<title>Contact</title>', '<span>Security&#13;&#10;</span>'));
  assert.equal(result.html, page('<title>Contact</title>', '<span>Safety &#8212; first&#13;&#10;</span>'));
});
