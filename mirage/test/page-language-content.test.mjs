// @test-kind unproven: the order in which a page picks a content snippet between languages is a local model without a recording; these tests hold the page, the source index and the reports to one choice
import test from 'node:test';
import assert from 'node:assert/strict';
import { effectiveSnippetRecords } from '../lib/page-snippets.mjs';
import { localizedSnippet, snippetNames } from '../lib/portal-languages.mjs';
import { client, LOCAL_PROVIDER, simulator } from './support/external-sign-in.mjs';
import { createSourceInspector } from '../../lense/source-inspection.mjs';

const LANGUAGES = {
  'websitelanguage.yml': [
    '- adx_websitelanguageid: lang-en\n  adx_name: English',
    '- adx_websitelanguageid: lang-fr\n  adx_name: French - France',
    '- adx_websitelanguageid: lang-de\n  adx_name: German - Germany',
  ].join('\n'),
};
const SETTINGS = [...LOCAL_PROVIDER, ['MultiLanguage/DisplayLanguageCodeInURL', 'true']];
const snippet = (file, name, language, value) => ({
  [`content-snippets/${file}.contentsnippet.yml`]: [
    `adx_contentsnippetid: ${file}`,
    `adx_name: ${name}`,
    ...(language ? [`adx_contentsnippetlanguageid: lang-${language}`] : []),
    `adx_value: ${JSON.stringify(value)}`,
  ].join('\n'),
});
const header = (source) => ({ 'web-templates/Header.webtemplate.source.html': `<header>${source}</header>` });
const headerOf = (html) => /<header[^>]*>(.*?)<\/header>/s.exec(html)[1];
const textOf = (html) => html.split(/<[^>]+>/).join('');

test('the page, the page resources, the source index and Lense name the same snippet record', async (t) => {
  const script = (text) => `<b>${text}</b><script>window.shown = '${text}';</script>`;
  const files = {
    ...LANGUAGES,
    ...header("{{ snippets['Notice'] }}|{{ snippets['French only'] }}|{{ snippets['All'] }}"),
    ...snippet('notice', 'Notice', null, script('notice')),
    ...snippet('notice-en', 'Notice', 'en', script('notice-en')),
    ...snippet('only-fr', 'French only', 'fr', script('only-fr')),
    ...snippet('all', 'All', null, script('all')),
    ...snippet('all-en', 'All', 'en', script('all-en')),
    ...snippet('all-fr', 'All', 'fr', script('all-fr')),
    ...snippet('bootstrap-en', 'Head/Bootstrap', 'en', '<link rel="stylesheet" href="/en.css">'),
    ...snippet('bootstrap-fr', 'Head/Bootstrap', 'fr', '<link rel="stylesheet" href="/fr.css">'),
  };
  const settings = [...SETTINGS, ['HTTP/Content-Security-Policy', "script-src 'self' 'nonce'"]];
  const { app } = await simulator(t, settings, undefined, { files });
  const lense = createSourceInspector({ sourceDir: app.portal.sourceDir });
  const browser = client(app);
  for (const [code, names, bootstrap] of [
    ['en-US', ['notice-en', 'only-fr', 'all-en'], 'en'],
    ['fr-FR', ['notice-en', 'only-fr', 'all-fr'], 'fr'],
    ['de-DE', ['notice-en', 'only-fr', 'all-en'], 'en'],
  ]) {
    const page = await browser.request(`/${code}/`, { headers: { 'sec-fetch-dest': 'document' } });
    const html = await page.text();
    const shown = headerOf(html);
    assert.deepEqual(
      [...shown.matchAll(/window\.shown = '([^']+)'/g)].map((match) => match[1]),
      names,
      code,
    );
    // Each script is proved from the record that wrote it, so it gets the nonce of the policy.
    assert.equal(shown.match(/<script[^>]* nonce="/g)?.length, 3, code);
    assert.match(html, new RegExp(`href="/${bootstrap}\\.css"`), code);
    const report = await (await browser.request(`/_sim/api/page-resources?path=/${code}/`)).json();
    const { report: inspected } = await lense.inspect(`/${code}/`);
    for (const { snippets } of [report, inspected]) {
      const files = Object.fromEntries(snippets.map((row) => [row.name, row.sourceFile.split(/[\\/]/).at(-1)]));
      assert.deepEqual(
        ['Notice', 'French only', 'All'].map((name) => files[name]),
        names.map((name) => `${name}.contentsnippet.yml`),
        code,
      );
      assert.equal(files['Head/Bootstrap'], `bootstrap-${bootstrap}.contentsnippet.yml`, code);
    }
  }
  const { diagnostics } = await (await fetch(`${app.adminOrigin}/__sim/api/diagnostics`)).json();
  assert.ok(!diagnostics.some((item) => item.code === 'PORTAL_CSP_NONCE_WITHHELD'));
});

test('snippet names that differ only in letter case show the text of the page language', async (t) => {
  const files = {
    ...LANGUAGES,
    ...header("{{ snippets['Terms'] }}|{{ snippets['terms'] }}|{{ snippets['TERMS'] }}"),
    ...snippet('terms-en', 'Terms', 'en', 'English'),
    ...snippet('terms-fr', 'terms', 'fr', 'French'),
  };
  const { app } = await simulator(t, SETTINGS, undefined, { files });
  const browser = client(app);
  for (const [code, text, file] of [
    ['en-US', 'English', 'terms-en'],
    ['fr-FR', 'French', 'terms-fr'],
    ['de-DE', 'English', 'terms-en'],
  ]) {
    const shown = textOf(headerOf(await (await browser.request(`/${code}/`)).text()));
    assert.equal(shown, [text, text, text].join('|'), code);
    const report = await (await browser.request(`/_sim/api/page-resources?path=/${code}/`)).json();
    const rows = report.snippets.filter((row) => /^terms$/i.test(row.name));
    assert.deepEqual(
      rows.map((row) => row.sourceFile.split(/[\\/]/).at(-1)),
      [`${file}.contentsnippet.yml`],
      code,
    );
  }
});

test('a lookup keeps exact spellings within a language, renamed snippets and overrides', () => {
  const portal = {
    selectedLanguageId: 'en',
    snippets: { Terms: 'one', TERMS: 'two', Other: 'neutral', Added: 'override' },
    snippetTranslations: {
      en: { Terms: 'one', TERMS: 'two', Added: 'override' },
      fr: { other: 'autre', Added: 'override' },
    },
  };
  const values = (language) =>
    ['Terms', 'TERMS', 'terms', 'Other', 'OTHER', 'added', 'Missing', 'constructor'].map((name) =>
      localizedSnippet(portal, name, language),
    );
  assert.deepEqual(values('en'), ['one', 'two', 'one', 'neutral', 'neutral', 'override', undefined, undefined]);
  assert.deepEqual(values('fr'), ['one', 'two', 'one', 'autre', 'autre', 'override', undefined, undefined]);
  assert.equal(localizedSnippet(undefined, 'Terms', 'en'), undefined);
  assert.equal(snippetNames({ snippets: { A: '1' } }, null)('a'), 'A');
  const record = (id, name, language, original) => ({
    kind: 'contentsnippet',
    id,
    name,
    contentsnippetlanguageid: language,
    ...(original ? { _originalName: original } : {}),
  });
  const records = [
    record('fr', 'terms', 'fr'),
    record('en', 'Terms', 'en'),
    record('new', 'Renamed', 'en', 'Exported'),
  ];
  const found = effectiveSnippetRecords(records, 'en', 'en');
  assert.deepEqual(
    ['TERMS', 'terms', 'Terms', 'Renamed', 'exported'].map((name) => found.resolve(name).id),
    ['en', 'en', 'en', 'new', 'new'],
  );
});

// @test-kind compatibility: a shortcut without a title shows the title or name of its target (https://learn.microsoft.com/power-pages/configure/place-child-nodes#manage-shortcuts); that the target's title is the one of the page language is inferred
test('a shortcut without a title shows its target title in the page language', async (t) => {
  const page = (id, title, extra) => `adx_webpageid: ${id}\nadx_name: ${title}\nadx_title: ${title}\n${extra}`;
  const copy = (language) => `adx_isroot: false\nadx_rootwebpageid: guides\nadx_webpagelanguageid: lang-${language}`;
  const shortcut = (id, fields) =>
    [`- adx_shortcutid: ${id}`, `  adx_name: ${id}`, '  adx_parentpage_webpageid: home', ...fields].join('\n');
  const files = {
    ...LANGUAGES,
    ...header(
      '{% for child in sitemap.root.children %}{% if child.internalName or child.entity.logical_name == "adx_shortcut" %}{{ child.title }}={{ child.name }};{% endif %}{% endfor %}',
    ),
    'web-pages/guides/Guides.webpage.yml': page(
      'guides',
      'Guides',
      'adx_partialurl: guides\nadx_parentpageid: home\nadx_pagetemplateid: main',
    ),
    'web-pages/guides/content-pages/Guides.en-US.webpage.yml': page('guides-en', 'Guides', copy('en')),
    'web-pages/guides/content-pages/Guides.fr-FR.webpage.yml': page('guides-fr', 'Aides', copy('fr')),
    'shortcut.yml': [
      shortcut('untitled', ['  adx_webpageid: guides', '  adx_displayorder: 1']),
      shortcut('titled', ['  adx_webpageid: guides', '  adx_title: My guides', '  adx_displayorder: 2']),
      shortcut('external', ['  adx_externalurl: https://contoso.example.test/', '  adx_displayorder: 3']),
    ].join('\n'),
  };
  const { app } = await simulator(t, SETTINGS, undefined, { files });
  const browser = client(app);
  for (const [code, title] of [
    ['en-US', 'Guides'],
    ['fr-FR', 'Aides'],
    ['de-DE', 'Guides'],
  ]) {
    const shown = textOf(headerOf(await (await browser.request(`/${code}/`)).text()));
    assert.equal(shown, `${title}=${title};My guides=My guides;external=external;`, code);
  }
});
