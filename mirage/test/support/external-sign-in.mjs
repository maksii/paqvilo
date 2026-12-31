import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createSimulator } from '../../server.mjs';
import { adminServes } from '../../lib/admin-origin.mjs';
import { ownedFixture } from '../../testing/owned-fixture.mjs';

export const AUTHORITY = 'https://idp.example.test/local/';
// The text of an HTML attribute value or text node: the five entities the portal's markup escapes.
export const decode = (value) =>
  value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
export const hiddenFields = (html) =>
  Object.fromEntries(
    [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map(([, name, value]) => [
      name,
      decode(value),
    ]),
  );
export const formBody = (fields) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields),
});
export const claimsOf = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));

const page = (id, name, partial, parent = 'home', template = 'main') =>
  [
    `adx_webpageid: ${id}`,
    `adx_name: ${name}`,
    `adx_partialurl: ${partial}`,
    ...(parent ? [`adx_parentpageid: ${parent}`] : []),
    `adx_pagetemplateid: ${template}`,
  ].join('\n');

function portalFiles(settings) {
  return {
    'website.yml':
      'adx_name: Sign-in Site\nadx_websiteid: site\nadx_headerwebtemplateid: header\nadx_footerwebtemplateid: footer\nadx_defaultlanguage: lang-en\nadx_website_language: 1033',
    'websitelanguage.yml': '- adx_websitelanguageid: lang-en\n  adx_name: English',
    'web-pages/home/Home.webpage.yml': page('home', 'Home', '/', null),
    'web-pages/members/Members.webpage.yml': page('members', 'Members', 'members'),
    'web-pages/ajax/Ajax.webpage.yml': page('ajax', 'Ajax', 'ajax', 'home', 'bare'),
    'page-templates/Main.pagetemplate.yml': 'adx_pagetemplateid: main\nadx_webtemplateid: main',
    'page-templates/Bare.pagetemplate.yml':
      'adx_pagetemplateid: bare\nadx_webtemplateid: bare\nadx_usewebsiteheaderandfooter: false',
    'web-templates/Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'web-templates/Main.webtemplate.source.html':
      '<h1 id="title">{{ page.title }}</h1><p id="user">{% if user %}{{ user.fullname }}{% else %}anonymous{% endif %}</p>',
    'web-templates/Bare.webtemplate.yml': 'adx_webtemplateid: bare\nadx_name: Bare',
    'web-templates/Bare.webtemplate.source.html': '<p id="posted">{{ request.params.a }}</p>',
    'web-templates/Header.webtemplate.yml': 'adx_webtemplateid: header\nadx_name: Header',
    'web-templates/Header.webtemplate.source.html':
      '<header>{% if user %}<a id="sign-out" href="{{ website.sign_out_url_substitution }}">Sign out</a>{% else %}<a id="sign-in" href="{{ website.sign_in_url_substitution }}">Sign in</a>{% endif %}</header>',
    'web-templates/Footer.webtemplate.yml': 'adx_webtemplateid: footer\nadx_name: Footer',
    'web-templates/Footer.webtemplate.source.html': '<footer>Footer</footer>',
    'webrole.yml': [
      '- adx_webroleid: member\n  adx_name: Member',
      '- adx_webroleid: reviewer\n  adx_name: Reviewer',
      '- adx_webroleid: signedin\n  adx_name: Authenticated Users\n  adx_authenticatedusersrole: true',
    ].join('\n'),
    'webpagerule.yml':
      '- adx_webpageaccesscontrolruleid: lock\n  adx_name: Members only\n  adx_webpageid: members\n  adx_right: 2\n  adx_scope: 1\n  adx_webpageaccesscontrolrule_webrole:\n  - member',
    'sitemarker.yml': '- adx_sitemarkerid: m-home\n  adx_name: Home\n  adx_pageid: home',
    'content-snippets/Disabled.contentsnippet.yml':
      'adx_contentsnippetid: disabled\nadx_name: Account/Register/RegistrationDisabledMessage',
    'content-snippets/Disabled.contentsnippet.value.html': '<p>New accounts are <b>closed</b>.</p>',
    'sitesetting.yml': settings
      .map(([name, value], index) => `- adx_sitesettingid: s${index}\n  adx_name: ${name}\n  adx_value: "${value}"`)
      .join('\n'),
  };
}

export const LOCAL_PROVIDER = [
  ['Authentication/Registration/ExternalLoginEnabled', 'true'],
  ['Authentication/Registration/LocalLoginEnabled', 'false'],
  ['Authentication/OpenIdConnect/Local/Authority', AUTHORITY],
  ['Authentication/OpenIdConnect/Local/ClientId', 'local-client'],
  ['Authentication/OpenIdConnect/Local/Caption', 'Local IdP'],
];

export function initialState({ tables = {}, mappings = {} } = {}) {
  return {
    version: 1,
    mappings: {
      contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
      account: { entitySet: 'accounts', idColumn: 'accountid', nameColumn: 'name' },
      ...mappings,
    },
    tables: {
      contact: [
        {
          contactid: 'alex',
          fullname: 'Alex Local',
          firstname: 'Alex',
          lastname: 'Local',
          emailaddress1: 'alex@example.test',
          statecode: 0,
        },
        {
          contactid: 'blair',
          fullname: 'Blair Local',
          firstname: 'Blair',
          lastname: 'Local',
          emailaddress1: 'blair@example.test',
          statecode: 0,
        },
        { contactid: 'carol', fullname: 'Carol Inactive', emailaddress1: 'carol@example.test', statecode: 1 },
        {
          contactid: 'casey',
          fullname: 'Casey Invited',
          firstname: 'Casey',
          lastname: 'Invited',
          emailaddress1: 'casey@example.test',
          statecode: 0,
        },
      ],
      account: [{ accountid: 'helios', name: 'Helios' }],
      ...tables,
    },
    permissions: [],
    settings: { permissionMode: 'enforce' },
    simulator: {
      mode: 'local',
      pageMode: 'local',
      permissionSource: 'configured',
      identity: { contactId: null, roleSource: 'memberships', roles: [] },
      contactRoles: [{ contactId: 'alex', roleId: 'member' }],
      live: { allowWrites: false },
      endpoints: [],
    },
  };
}

export async function simulator(
  t,
  settings = LOCAL_PROVIDER,
  state = initialState(),
  // files: extra or replaced source files of the invented site (name -> body). stateFile: true keeps the state in a file
  // beside the site, for a test that restarts the simulator or reads the file; a path names the file.
  { fixturePack, files = {}, stateFile = false, ...options } = {},
) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pp-external-')));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  for (const [name, body] of Object.entries({ ...portalFiles(settings), ...files })) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), body);
  }
  const module = path.join(dir, 'fixture-pack.mjs');
  if (fixturePack) await fs.writeFile(module, fixturePack);
  const app = await createSimulator({
    sourceDir: dir,
    ...(fixturePack ? { projectRoot: dir, dataPacks: [{ module }] } : {}),
    ...(stateFile ? { stateFile: stateFile === true ? path.join(dir, 'state.json') : stateFile } : {}),
    port: 0,
    watch: false,
    initial: state,
    ...options,
  });
  let closed = false;
  ownedFixture(t).add(() => (closed ? undefined : app.close()));
  const { csrf } = await (await fetch(app.adminOrigin + '/__sim/api/state?summary=1')).json();
  return { app, csrf, idp: app.identityProvider, close: async () => ((closed = true), app.close()) };
}

/** A browser-like client: one cookie jar for the host (browsers share cookies across ports). */
export function client(app) {
  const jar = new Map();
  const remember = (response) => {
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const index = pair.indexOf('=');
      if (/;\s*max-age=0/i.test(line)) jar.delete(pair.slice(0, index));
      else jar.set(pair.slice(0, index), pair.slice(index + 1));
    }
    return response;
  };
  // The administration's pages and API answer on its own origin; the portal's pages keep the portal origin.
  // A same-origin browser write to the administration also carries its Origin.
  const originFor = (target) => (adminServes(new URL(target, app.url).pathname) ? app.adminOrigin : app.url);
  const request = async (target, { headers = {}, ...init } = {}) => {
    const base = originFor(target);
    const write = !['GET', 'HEAD'].includes(init.method ?? 'GET');
    return remember(
      await fetch(new URL(target, base), {
        redirect: 'manual',
        ...init,
        headers: {
          'sec-fetch-site': 'same-origin',
          ...(write && base === app.adminOrigin ? { origin: base } : {}),
          ...(jar.size ? { cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; ') } : {}),
          ...headers,
        },
      }),
    );
  };
  // The request token this browser's pages carry for its current sign-in (tokens pair with the browser by default).
  const token = async () => /value="([^"]+)"/.exec(await (await request('/_layout/tokenhtml')).text())?.[1] ?? null;
  return { jar, request, token };
}

/** The portal's provider form: POST ExternalLogin with the token /_layout/tokenhtml hands out. */
export async function startSignIn(browser, { provider = AUTHORITY, returnUrl = '/', extra = {} } = {}) {
  const token = /value="([^"]+)"/.exec(await (await browser.request('/_layout/tokenhtml')).text())[1];
  const response = await browser.request(
    `/Account/Login/ExternalLogin?returnUrl=${encodeURIComponent(returnUrl)}`,
    formBody({ __RequestVerificationToken: token, provider, ...extra }),
  );
  assert.equal(response.status, 302, await response.clone().text());
  return response;
}
/** The chooser's choice: a preset contact, or the "New user" form. */
export async function choose(browser, authorize, { contactId = null, newUser = null } = {}) {
  const chooser = await browser.request(authorize, { headers: { 'sec-fetch-site': 'cross-site' } });
  const html = await chooser.text();
  assert.equal(chooser.status, 200, html);
  const subject = contactId
    ? new RegExp(`data-subject="([^"]+)" data-contact-id="${contactId}"`).exec(html)?.[1]
    : 'new';
  assert.ok(subject, `the chooser lists ${contactId}`);
  const target = new URL(authorize);
  const answer = await browser.request(
    target.origin + target.pathname,
    formBody({ ...Object.fromEntries(target.searchParams), subject, ...(newUser ?? {}) }),
  );
  assert.equal(answer.status, 200);
  return answer.text();
}
/** The auto-submitted form post of the provider's answer to the portal's reply URL. */
export async function postBack(browser, html, idpOrigin) {
  const action = decode(/<form method="post" action="([^"]+)">/.exec(html)[1]);
  return browser.request(action, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: idpOrigin, 'sec-fetch-site': 'same-site' },
    body: new URLSearchParams(hiddenFields(html)),
  });
}
/** A complete external sign-in; returns the ExternalLoginCallback response. */
export async function signInThrough(browser, idp, options) {
  const challenge = await startSignIn(browser, options);
  const html = await choose(browser, challenge.headers.get('location'), options);
  const response = await postBack(browser, html, idp.origin);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('x-sim-route'), 'external-login-response');
  return browser.request(response.headers.get('location'));
}
