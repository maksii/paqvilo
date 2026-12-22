// @test-kind contract: the platform's account pages render in the language that selects every other page of the request; no localized hosted sign-in page has been captured, and Mirage's own sign-in labels stay English.
import assert from 'node:assert/strict';
import test from 'node:test';
import { LOCAL_PROVIDER, client, formBody, initialState, simulator } from './support/external-sign-in.mjs';

const snippet = (id, name, language, value) =>
  `adx_contentsnippetid: ${id}\nadx_name: ${name}\nadx_contentsnippetlanguageid: lang-${language}\nadx_value: ${value}`;
const content = (page, language, title, copy) =>
  [
    `adx_webpageid: ${page}-${language}`,
    `adx_name: ${title}`,
    `adx_title: ${title}`,
    'adx_isroot: false',
    `adx_rootwebpageid: ${page}`,
    `adx_webpagelanguageid: lang-${language}`,
    ...(copy ? [`adx_copy: ${copy}`] : []),
  ].join('\n');
const languages = {
  'websitelanguage.yml': [
    '- adx_websitelanguageid: lang-en\n  adx_name: English',
    '- adx_websitelanguageid: lang-fr\n  adx_name: French - France\n  adx_portallanguageid: portal-fr',
    '- adx_websitelanguageid: lang-de\n  adx_name: German - Germany',
  ].join('\n'),
  'web-templates/Header.webtemplate.source.html':
    "<header>{{ website.selected_language.code }}: {{ snippets['Greeting'] }}</header>",
  'content-snippets/Greeting.en-US.contentsnippet.yml': snippet('greeting-en', 'Greeting', 'en', 'Hello'),
  'content-snippets/Greeting.fr-FR.contentsnippet.yml': snippet('greeting-fr', 'Greeting', 'fr', 'Bonjour'),
};
const copySnippets = {
  'content-snippets/Copy.en-US.contentsnippet.yml': snippet('copy-en', 'Account/SignIn/PageCopy', 'en', 'Copy EN'),
  'content-snippets/Copy.fr-FR.contentsnippet.yml': snippet('copy-fr', 'Account/SignIn/PageCopy', 'fr', 'Copie FR'),
  'web-pages/home/content-pages/Home.en-US.webpage.yml': content('home', 'en', 'Home'),
  'web-pages/home/content-pages/Home.fr-FR.webpage.yml': content('home', 'fr', 'Accueil'),
};
const inUrl = ['MultiLanguage/DisplayLanguageCodeInURL', 'true'];

const shown = async (response) => {
  const html = await response.text();
  return {
    status: response.status,
    lang: /<html[^>]*\slang="([^"]*)"/.exec(html)?.[1],
    header: /<header>(.*?)<\/header>/.exec(html)?.[1],
    copy: /Copy EN|Copie FR/.exec(html)?.[0] ?? null,
    title: /<title[^>]*>\s*([^<]*?)\s*<\/title>/.exec(html)?.[1],
    html,
  };
};
const seen = async (response) => {
  const { html: _html, ...rest } = await shown(response);
  return rest;
};
const french = { status: 200, lang: 'fr-FR', header: 'fr-FR: Bonjour', copy: 'Copie FR' };
const english = { status: 200, lang: 'en-US', header: 'en-US: Hello', copy: 'Copy EN' };

test('the language code of the URL selects the sign-in and invitation pages, a refused sign-in included', async (t) => {
  const { app } = await simulator(
    t,
    [...LOCAL_PROVIDER, inUrl, ['Authentication/Registration/InvitationEnabled', 'true']],
    initialState(),
    { files: { ...languages, ...copySnippets } },
  );
  // Each request is a first visit: only its address names the language.
  const visit = async (target, options) => seen(await client(app).request(target, options));
  const [home, signIn] = [await visit('/fr-FR/'), await visit('/fr-FR/SignIn')];
  assert.deepEqual(signIn, { ...french, title: home.title });
  assert.match(home.title, /Accueil/);
  assert.deepEqual(await visit('/en-US/SignIn'), { ...english, title: (await visit('/en-US/')).title });
  const invitation = await visit('/fr-FR/Account/Login/RedeemInvitation');
  assert.deepEqual([invitation.lang, invitation.header], [french.lang, french.header]);
  const refused = await visit('/fr-FR/SignIn', formBody({ contactId: 'nobody' }));
  assert.deepEqual(
    [refused.status, refused.lang, refused.header, refused.copy],
    [400, 'fr-FR', french.header, french.copy],
  );
  // A language without its own copy and title keeps the default ones.
  const german = await visit('/de-DE/SignIn');
  assert.deepEqual([german.lang, german.header, german.copy], ['de-DE', 'de-DE: Hello', 'Copy EN']);
  assert.equal((await visit('/de-DE/')).title, german.title);
});

test('the language cookie selects the account pages and the registration message without a language code in the URL', async (t) => {
  const settings = [...LOCAL_PROVIDER, ['Authentication/Registration/InvitationEnabled', 'false']];
  const { app } = await simulator(t, settings, initialState(), {
    files: {
      ...languages,
      ...copySnippets,
      'content-snippets/Disabled.contentsnippet.yml':
        'adx_contentsnippetid: disabled\nadx_name: Account/Register/RegistrationDisabledMessage\nadx_contentsnippetlanguageid: lang-en',
      'content-snippets/Closed.fr-FR.contentsnippet.yml': snippet(
        'disabled-fr',
        'Account/Register/RegistrationDisabledMessage',
        'fr',
        'Les inscriptions sont closes.',
      ),
    },
  });
  const visit = async (target, language) =>
    shown(
      await client(app).request(target, language ? { headers: { cookie: `ContextLanguageCode=${language}` } } : {}),
    );
  for (const [language, expected] of [
    ['fr-FR', french],
    [null, english],
  ]) {
    const { status, lang, header, copy } = await visit('/SignIn', language);
    assert.deepEqual({ status, lang, header, copy }, expected);
  }
  // Invitations are off for this site: the redemption page answers the registration message.
  const closed = await visit('/Account/Login/RedeemInvitation', 'fr-FR');
  assert.deepEqual([closed.status, closed.lang], [403, 'fr-FR']);
  assert.match(closed.html, /Les inscriptions sont closes\./);
  assert.match((await visit('/Account/Login/RedeemInvitation')).html, /New accounts are closed\./);
});

test('the sign-in site marker page shows the title and copy of its content page in the language', async (t) => {
  const { app, csrf } = await simulator(t, [...LOCAL_PROVIDER, inUrl], initialState(), {
    files: {
      ...languages,
      'sitemarker.yml':
        '- adx_sitemarkerid: m-home\n  adx_name: Home\n  adx_pageid: home\n- adx_sitemarkerid: m-login\n  adx_name: Login\n  adx_pageid: login',
      'web-pages/login/Login.webpage.yml':
        'adx_webpageid: login\nadx_name: Login\nadx_partialurl: login-copy\nadx_parentpageid: home\nadx_pagetemplateid: main',
      'web-pages/login/content-pages/Login.en-US.webpage.yml': content('login', 'en', 'Welcome', '<p>Copy EN</p>'),
      'web-pages/login/content-pages/Login.fr-FR.webpage.yml': content('login', 'fr', 'Bienvenue', '<p>Copie FR</p>'),
    },
  });
  // A document request also carries the page's provenance: the copy is the content page's of that language.
  const document = { headers: { 'sec-fetch-dest': 'document' } };
  for (const [code, title, copy, source] of [
    ['fr-FR', 'Bienvenue', 'Copie FR', 'login-fr'],
    ['en-US', 'Welcome', 'Copy EN', 'login-en'],
  ]) {
    const response = await client(app).request(`/${code}/SignIn`, document);
    const page = await shown(response);
    assert.deepEqual([page.status, page.lang, page.copy], [200, code, copy]);
    assert.match(page.title, new RegExp(title));
    assert.ok(page.html.includes('external-login-heading'), 'the sign-in content is in the page');
    const proof = await fetch(
      `${app.url}/_sim/api/page-provenance?proof=${encodeURIComponent(response.headers.get('x-paqvilo-provenance'))}`,
      {
        headers: {
          'x-sim-csrf': csrf,
          'x-paqvilo-provenance-access': response.headers.get('x-paqvilo-provenance-access'),
        },
      },
    );
    const copies = (await proof.json()).sourceRefs.filter((ref) => ref.fieldPath?.[0] === 'copy');
    assert.deepEqual(
      copies.map((ref) => ref.recordId),
      [source],
    );
  }
});

test('the preferred language of a signed-in contact selects an account page', async (t) => {
  const state = initialState();
  state.tables.contact[0].adx_preferredlanguageid = { id: 'portal-fr' };
  const { app } = await simulator(
    t,
    [
      ...LOCAL_PROVIDER,
      ['Authentication/Registration/LocalLoginEnabled', 'true'],
      ['Authentication/Registration/InvitationEnabled', 'true'],
    ],
    state,
    { files: { ...languages, ...copySnippets } },
  );
  const browser = client(app);
  await browser.request('/SignIn', formBody({ contactId: 'alex', __RequestVerificationToken: await browser.token() }));
  const redeem = await seen(await browser.request('/Account/Login/RedeemInvitation'));
  assert.deepEqual([redeem.lang, redeem.header], ['fr-FR', 'fr-FR: Bonjour']);
  assert.equal((await seen(await client(app).request('/Account/Login/RedeemInvitation'))).lang, 'en-US');
});

test('the default search page names all record types with the snippet of the language', async (t) => {
  const { app } = await simulator(
    t,
    [...LOCAL_PROVIDER, inUrl, ['Search/Filters', 'Contacts:contact']],
    initialState(),
    {
      files: {
        ...languages,
        'content-snippets/All.en-US.contentsnippet.yml': snippet(
          'all-en',
          'Search/Default/FilterText',
          'en',
          'Everything',
        ),
        'content-snippets/All.fr-FR.contentsnippet.yml': snippet('all-fr', 'Search/Default/FilterText', 'fr', 'Tout'),
      },
    },
  );
  for (const [code, label] of [
    ['fr-FR', 'Tout'],
    ['en-US', 'Everything'],
  ])
    assert.match(
      await (await client(app).request(`/${code}/search/?q=alex`)).text(),
      new RegExp(`<select name="logicalNames" aria-label="${label}">`),
    );
});

test('a first visit to a protected page signs in in the language of its address', async (t) => {
  const { app } = await simulator(t, [...LOCAL_PROVIDER, inUrl], initialState(), {
    files: { ...languages, ...copySnippets },
  });
  const refused = await client(app).request('/fr-FR/members/');
  assert.equal(refused.status, 302);
  const { status, lang, header, copy } = await seen(await client(app).request(refused.headers.get('location')));
  assert.deepEqual({ status, lang, header, copy }, french);
});

test('the snippets that the document shell and a refused form write are those of the language', async (t) => {
  const denied = 'EntitySecurity/Record/';
  const names = [
    'Browser Title Suffix',
    'Head/Bottom',
    'Tracking Code',
    `${denied}ReadAccessDeniedMessage`,
    `${denied}CreateAccessDeniedMessage`,
  ];
  const files = Object.fromEntries(
    names.flatMap((name, index) =>
      ['en-US', 'fr-FR'].map((code) => [
        `content-snippets/Shell${index}.${code}.contentsnippet.yml`,
        snippet(`shell-${index}-${code}`, name, code.slice(0, 2), `"<meta name='mark' content='${name} ${code}'>"`),
      ]),
    ),
  );
  const form = (id, mode) =>
    `adx_entityformid: ${id}\nadx_name: ${id}\nadx_entityname: contact\nadx_formname: Contact\nadx_mode: ${mode}\nadx_entitypermissionsenabled: true\nadx_recordsourcetype: 756150001\nadx_recordidquerystringparametername: id\nadx_primarykeyname: contactid`;
  const [siteId, formId] = ['a1000000-0000-4000-8000-000000000001', 'a1000000-0000-4000-8000-000000000002'];
  const { app, csrf } = await simulator(t, [...LOCAL_PROVIDER, inUrl], initialState(), {
    files: {
      ...languages,
      ...files,
      'website.yml': `adx_name: Sign-in Site\nadx_websiteid: ${siteId}\nadx_headerwebtemplateid: header\nadx_defaultlanguage: lang-en`,
      'web-pages/home/content-pages/Home.en-US.webpage.yml': content('home', 'en', 'Home'),
      'web-pages/home/content-pages/Home.fr-FR.webpage.yml': content('home', 'fr', 'Accueil'),
      'basic-forms/modal/modal.basicform.yml': form(formId, 100000000),
      'basic-forms/create/create.basicform.yml': form('create', 100000000),
      'basic-forms/read/read.basicform.yml': form('read', 100000002),
      'web-templates/Bare.webtemplate.source.html':
        "{% if request.params.form == 'create' %}{% entityform name: 'create' %}{% else %}{% entityform name: 'read' %}{% endif %}",
    },
  });
  const text = async (target) => (await client(app).request(target)).text();
  // The markers of each language in a document; the title writes the suffix encoded.
  const marks = (html) => [
    ...new Set([...html.matchAll(/content=(?:'|&#39;)([^'&]* (?:en-US|fr-FR))(?:'|&#39;)/g)].map(([, mark]) => mark)),
  ];
  for (const code of ['fr-FR', 'en-US']) {
    const shell = names.slice(0, 3).map((name) => `${name} ${code}`);
    for (const target of [`/${code}/`, `/${code}/SignIn`])
      assert.deepEqual(marks(await text(target)).sort(), shell, target);
    assert.deepEqual(marks(await text(`/${code}/ajax/?form=create`)), [`${names[4]} ${code}`]);
    assert.deepEqual(marks(await text(`/${code}/ajax/?form=read&id=alex`)), [`${names[3]} ${code}`]);
    // A form that opens in a dialog is a document of its own, with the same head snippet and the home page's title.
    const modal = await client(app).request(`/_portal/modal-form-template-path/${siteId}?entityformid=${formId}`, {
      headers: { 'sec-fetch-dest': 'iframe', cookie: `ContextLanguageCode=${code}` },
    });
    const document = await modal.text();
    assert.equal(modal.status, 200);
    assert.deepEqual(marks(document).sort(), [`${names[4]} ${code}`, `${names[1]} ${code}`]);
    assert.equal(/<title[^>]*>([^<]*)</.exec(document)?.[1], code === 'fr-FR' ? 'Accueil' : 'Home');
    const access = modal.headers.get('x-paqvilo-provenance-access');
    const proof = await fetch(
      `${app.url}/_sim/api/page-provenance?proof=${encodeURIComponent(modal.headers.get('x-paqvilo-provenance'))}`,
      { headers: { 'x-sim-csrf': csrf, 'x-paqvilo-provenance-access': access } },
    );
    assert.equal(proof.status, 200);
    const heads = (await proof.json()).sourceRefs.filter((ref) => ref.kind === 'contentsnippet');
    assert.deepEqual(
      heads.map((ref) => ref.recordId),
      [`shell-1-${code.toLowerCase()}`],
      'the head snippet of the language is the source of its element',
    );
  }
});
