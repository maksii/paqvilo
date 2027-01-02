// @test-kind security: publicOrigins opens the pages of a site under exactly the listed names, and nothing of the runtime; no native capture is cited
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createSimulator, readStateFile } from '../api.mjs';
import { publicOriginFindings, runtimeOptions } from '../lib/config-keys.mjs';
import { loadProjectConfig } from '../lib/project-config.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { AUTHORITY, LOCAL_PROVIDER, hiddenFields, decode, simulator } from './support/external-sign-in.mjs';

const SITE = 'https://portal.contoso.test',
  SECOND = 'https://www.contoso.test:8443',
  UNLISTED = 'https://other.contoso.test',
  ALLOWED = 'https://identity.example.test';
const ALEX = 'c0000000-0000-4000-8000-000000000001',
  MEMBER = '77777777-7777-4777-8777-777777777701',
  WEBSITE = '77777777-7777-4777-8777-777777777777';
const SETTINGS = {
  'Webapi/x_item/enabled': 'true',
  'Webapi/x_item/fields': '*',
  'HTTP/Access-Control-Allow-Origin': ALLOWED,
};
const page = (id, partial, template, extra = '') =>
  `adx_webpageid: ${id}\nadx_name: ${id}\nadx_partialurl: ${partial}\nadx_pagetemplateid: ${template}\n${extra}`;
const FILES = {
  'website.yml': `adx_websiteid: ${WEBSITE}\nadx_name: Contoso`,
  'webrole.yml': `- adx_webroleid: ${MEMBER}\n  adx_name: Member\n  adx_authenticatedusersrole: true`,
  'sitesetting.yml': Object.entries(SETTINGS)
    .map(([name, value], index) => `- adx_sitesettingid: s${index}\n  adx_name: ${name}\n  adx_value: "${value}"`)
    .join('\n'),
  'web-pages/Home.webpage.yml': page('home', '/', 'links', 'adx_isroot: true'),
  'web-pages/Layout.webpage.yml': page('layout', 'layout', 'plain', 'adx_parentpageid: home'),
  'web-pages/Members.webpage.yml': page('members', 'members', 'plain', 'adx_parentpageid: home'),
  'webpagerule.yml': `- adx_webpageaccesscontrolruleid: rule\n  adx_name: Members\n  adx_webpageid: members\n  adx_right: 2\n  adx_webpageaccesscontrolrule_webrole:\n    - ${MEMBER}`,
  'Links.pagetemplate.yml':
    'adx_pagetemplateid: links\nadx_name: Links\nadx_webtemplateid: links\nadx_usewebsiteheaderandfooter: false',
  'Links.webtemplate.yml': 'adx_webtemplateid: links\nadx_name: Links',
  'Links.webtemplate.source.html':
    '<html><head><link rel="canonical" href="{{ request.url }}"></head><body>{{ website.url }}</body></html>',
  'Plain.pagetemplate.yml':
    'adx_pagetemplateid: plain\nadx_name: Plain\nadx_webtemplateid: plain\nadx_usewebsiteheaderandfooter: false',
  'Plain.webtemplate.yml': 'adx_webtemplateid: plain\nadx_name: Plain',
  'Plain.webtemplate.source.html': '<html><head></head><body>Contoso layout</body></html>',
};
const initial = () => ({
  version: 1,
  mappings: {
    contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
    x_item: { entitySet: 'x_items', idColumn: 'x_itemid', nameColumn: 'x_name' },
  },
  tables: { contact: [{ contactid: ALEX, fullname: 'Alex Contoso', statecode: 0 }], x_item: [] },
  permissions: [{ id: 'items', entity: 'x_item', operations: ['read', 'create'], roleIds: [MEMBER], scope: 'global' }],
  settings: { permissionMode: 'enforce' },
});

async function site(t, options = {}, files = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'portal-public-'));
  const owner = ownedFixture(t);
  owner.remove(() => fs.rm(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries({ ...FILES, ...files })) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
  }
  const sim = await createSimulator({
    sourceDir: root,
    stateFile: null,
    port: 0,
    watch: false,
    initial: initial(),
    observed: { corsPages: ['/layout/'], siteVisibility: 'public', evidence: 'Invented observation' },
    publicOrigins: [SITE, SECOND],
    ...options,
  });
  owner.add(() => sim.close());
  return Object.assign(sim, { root });
}

/** One request to the portal listener under the name of `origin`, with the path exactly as written. */
function send(sim, origin, target, { method = 'GET', headers = {}, body, port = new URL(sim.url).port } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: target,
        headers: { host: new URL(origin).host, ...headers },
        agent: false,
      },
      async (response) => {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve({
          status: response.statusCode,
          headers: response.headers,
          cookies: response.headers['set-cookie'] ?? [],
          text: Buffer.concat(chunks).toString('utf8'),
        });
      },
    );
    request.on('error', reject);
    request.end(body);
  });
}
const cookieHeader = (...answers) =>
  answers
    .flatMap(({ cookies }) => cookies)
    .map((cookie) => cookie.split(';')[0])
    .join('; ');
const browser = (origin, extra = {}) => ({ origin, 'sec-fetch-site': 'same-origin', ...extra });
/** Asks under every name at the same moment, so an answer kept for one name would reach another. */
const atOnce = async (names, ask) =>
  Object.fromEntries(await Promise.all(names.map(async (name) => [name, await ask(name)])));

/** The sign-in page under a name, its token and the session after its post. */
async function signIn(sim, origin, { headers = {} } = {}) {
  const form = await send(sim, origin, '/SignIn?ReturnUrl=%2Fmembers%2F', { headers: { 'sec-fetch-site': 'none' } });
  const token = /name="__RequestVerificationToken" type="hidden" value="([^"]+)"/.exec(form.text)?.[1];
  const answer = await send(sim, origin, '/SignIn', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      cookie: cookieHeader(form),
      ...browser(origin),
      ...headers,
    },
    body: new URLSearchParams({
      contactId: ALEX,
      ReturnUrl: '/members/',
      __RequestVerificationToken: token,
    }).toString(),
  });
  return { form, answer, token, cookie: cookieHeader(form, answer) };
}

test('the pages answer under loopback and the listed names, and under no other', async (t) => {
  const sim = await site(t);
  const answers = await atOnce([sim.url, SITE, SECOND, UNLISTED], (name) => send(sim, name, '/'));
  assert.deepEqual(
    Object.values(answers).map(({ status }) => status),
    [200, 200, 200, 403],
  );
  assert.match(answers[UNLISTED].text, /Invalid Host header/);
  for (const host of [
    'portal.contoso.test.evil.test',
    'xportal.contoso.test',
    'portal.contoso.test.',
    'portal.contoso.test:8443',
    'www.contoso.test',
    'contoso.test',
    'portal.contoso.test@evil.test',
    'evil.test#portal.contoso.test',
    'p\u00f6rtal.contoso.test',
  ]) {
    const { status } = await send(sim, SITE, '/', { headers: { host } }).catch(({ code }) => ({ status: code }));
    assert.notEqual(status, 200, host);
  }
  const forwarded = { 'x-forwarded-host': 'portal.contoso.test', forwarded: 'host=portal.contoso.test' };
  assert.equal((await send(sim, UNLISTED, '/', { headers: forwarded })).status, 403, 'a forwarded name says nothing');
  for (const target of ['http://evil.test/', 'http://portal.contoso.test/', `${SECOND}/`, `${sim.url}/`])
    assert.equal((await send(sim, SITE, target)).status, 403, `${target} is not the site of the Host header`);
  assert.equal((await send(sim, SITE, `${SITE}/`)).status, 200);
  assert.equal((await send(sim, SITE, `${SITE}/_sim/`)).status, 403);
});

test('each request of a kept connection is judged by its own Host header', async (t) => {
  const sim = await site(t);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  ownedFixture(t).add(() => agent.destroy());
  const ports = new Set();
  const ask = (origin, target) =>
    new Promise((resolve, reject) => {
      const { hostname, port } = new URL(sim.url);
      const headers = { host: new URL(origin).host };
      const request = http.get({ hostname, port, path: target, headers, agent }, (response) => {
        ports.add(request.socket.localPort);
        let text = '';
        response.on('data', (chunk) => (text += chunk));
        response.on('end', () => resolve([response.statusCode, text]));
      });
      request.on('error', reject);
    });
  const canonical = (text) => /rel="canonical" href="([^"]+)"/.exec(text)?.[1];
  for (const [origin, target, expected] of [
    [sim.url, '/_sim/api/state?summary=1', 200],
    [SITE, '/_sim/api/state?summary=1', 403],
    [SITE, '/', 200],
    [UNLISTED, '/', 403],
    [SECOND, '/', 200],
    [sim.url, '/', 200],
  ]) {
    const [status, text] = await ask(origin, target);
    assert.equal(status, expected, `${origin}${target}`);
    if (target === '/' && status === 200) assert.equal(canonical(text), `${origin}/`);
  }
  assert.equal(ports.size, 1, 'all on one connection');
});

test('two Host headers name no site', async (t) => {
  const sim = await site(t);
  const answer = await new Promise((resolve, reject) => {
    const socket = net.connect(new URL(sim.url).port, '127.0.0.1');
    let text = '';
    socket.on('data', (chunk) => (text += chunk));
    socket.on('end', () => resolve(text));
    socket.on('error', reject);
    socket.write('GET / HTTP/1.1\r\nHost: portal.contoso.test\r\nHost: evil.test\r\nConnection: close\r\n\r\n');
  });
  assert.match(answer, /^HTTP\/1\.1 40[03] /);
});

test('by default only loopback answers', async (t) => {
  const sim = await site(t, { publicOrigins: undefined });
  assert.equal((await send(sim, SITE, '/')).status, 403);
  assert.equal((await send(sim, sim.url, '/')).status, 200);
});

test('the setting takes the exact origins of dataverse.publicOrigins', async (t) => {
  for (const entry of [
    'http://mirage:8787',
    'https://*.contoso.test',
    'https://portal.contoso.test/',
    'portal.contoso.test',
  ])
    await assert.rejects(site(t, { publicOrigins: [entry] }), /publicOrigins\[0\] must be an exact origin/, entry);
});

test('absolute links name the origin of their request', async (t) => {
  const sim = await site(t);
  for (let round = 0; round < 2; round++) {
    const names = [sim.url, SITE, SECOND];
    const pages = await atOnce(names, (name) => send(sim, name, '/?q=1'));
    const redirects = await atOnce(names, (name) => send(sim, name, '/members/'));
    for (const name of names) {
      const others = names.filter((other) => other !== name).map((other) => new URL(other).host);
      assert.ok(pages[name].text.includes(`rel="canonical" href="${name}/?q=1"`), pages[name].text);
      const target = new URL(redirects[name].headers.location, name);
      assert.deepEqual(
        [redirects[name].status, target.origin, target.pathname, target.searchParams.get('ReturnUrl')],
        [302, name, '/SignIn', '/members/'],
      );
      for (const other of others)
        for (const text of [pages[name].text, JSON.stringify(redirects[name].headers)])
          assert.equal(text.includes(`${other}/`), false, `${name} names ${other}`);
    }
  }
});

test('a sign-in under a listed name sets Secure cookies of that host only, and loopback keeps its own', async (t) => {
  const sim = await site(t);
  const names = [sim.url, SITE, SECOND];
  const sessions = await atOnce(names, (name) => signIn(sim, name));
  for (const name of names) {
    const { form, answer, cookie } = sessions[name];
    assert.equal(answer.status, 302, answer.text);
    assert.equal(new URL(answer.headers.location, name).href, `${name}/members/`);
    const cookies = [...form.cookies, ...answer.cookies];
    assert.ok(cookies.length >= 2);
    for (const line of cookies) {
      assert.equal(/;\s*Secure(?:;|$)/i.test(line), name.startsWith('https:'), line);
      assert.match(line, /;\s*SameSite=(?:Lax|Strict)/i);
      assert.doesNotMatch(line, /;\s*Domain=/i);
    }
    assert.match((await send(sim, name, '/members/', { headers: { cookie } })).text, /Contoso layout/);
    assert.equal(form.text.includes(new URL(sim.adminUrl ?? sim.adminOrigin ?? 'http://none.invalid').host), false);
  }
  const refused = await send(sim, UNLISTED, '/SignIn');
  assert.deepEqual([refused.status, refused.cookies], [403, []]);
});

test('the token service names the origin of its request, for the sign-in address and for the issuer', async (t) => {
  const sim = await site(t);
  const answers = await atOnce([sim.url, SITE, SECOND], async (name) => {
    const ask = (cookie = '') =>
      send(sim, name, '/_services/auth/token', { method: 'POST', headers: { cookie, ...browser(name) } });
    const visitor = await ask();
    const { status, text } = await ask((await signIn(sim, name)).cookie);
    assert.equal(status, 200, name);
    const claims = JSON.parse(Buffer.from(text.split('.')[1], 'base64url').toString('utf8'));
    return { visitor: visitor.headers.location, issuer: claims.iss };
  });
  for (const [name, { visitor, issuer }] of Object.entries(answers)) {
    assert.equal(new URL(visitor).origin, name);
    assert.equal(issuer, new URL(name).host);
  }
});

test('without paired tokens, a page of a listed name still has a token of its browser alone', async (t) => {
  const sim = await site(t, { identityProvider: { pairedBrowserTokens: false } });
  const create = async (name, token, cookie) =>
    (
      await send(sim, name, '/_api/x_items', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, __RequestVerificationToken: token, ...browser(name) },
        body: JSON.stringify({ x_name: name }),
      })
    ).status;
  const open = async (name) => {
    const { cookie } = await signIn(sim, name);
    const answer = await send(sim, name, '/_layout/tokenhtml', { headers: { cookie, ...browser(name) } });
    return {
      cookie: [cookie, cookieHeader(answer)].filter(Boolean).join('; '),
      token: /value="([^"]+)"/.exec(answer.text)[1],
    };
  };
  const [one, two, own] = [await open(SITE), await open(SITE), await open(sim.url)];
  assert.notEqual(one.token, two.token);
  assert.equal(own.token, sim.portalToken, 'loopback pages share the token of the setting');
  assert.ok(![one.token, two.token].includes(sim.portalToken));
  assert.equal(await create(SITE, one.token, one.cookie), 204);
  assert.equal(await create(SITE, two.token, one.cookie), 401, 'the token of another browser');
  assert.equal(await create(SITE, sim.portalToken, one.cookie), 401, 'the shared token');
  assert.equal(await create(sim.url, sim.portalToken, own.cookie), 204);
});

test('a kept header names the origin of its request', async (t) => {
  const sim = await site(
    t,
    {},
    {
      'website.yml': `${FILES['website.yml']}\nadx_headerwebtemplateid: head`,
      'sitesetting.yml': `${FILES['sitesetting.yml']}\n- adx_sitesettingid: cache\n  adx_name: Header/OutputCache/Enabled\n  adx_value: "true"`,
      'Links.pagetemplate.yml': FILES['Links.pagetemplate.yml'].replace(
        'headerandfooter: false',
        'headerandfooter: true',
      ),
      'Head.webtemplate.yml': 'adx_webtemplateid: head\nadx_name: Head',
      'Head.webtemplate.source.html': '<nav>{{ request.url }} {{ website.url }}</nav>',
    },
  );
  const nav = async (name, target) => /<nav>(.*?)<\/nav>/s.exec((await send(sim, name, target)).text)[1];
  const first = {};
  for (const name of [sim.url, SITE, SECOND]) {
    first[name] = await nav(name, '/?first=1');
    assert.ok(first[name].startsWith(`${new URL(name).origin}/?first=1`), first[name]);
    for (const other of [sim.url, SITE, SECOND].filter((item) => item !== name))
      assert.ok(!first[name].includes(new URL(other).origin), first[name]);
  }
  for (const name of [sim.url, SITE, SECOND])
    assert.equal(await nav(name, '/?second=1'), first[name], 'and it is kept');
});

test('a page of a listed name shows no file of the computer', async (t) => {
  const script = "<script>window.example = 'inline';</script>";
  const sim = await site(
    t,
    {},
    {
      'Links.webtemplate.source.html': `<html><head></head><body>${script}</body></html>`,
      'web-files/app.js': "window.example = 'file';",
      'web-files/app.js.webfile.yml':
        'adx_webfileid: app\nadx_name: app.js\nadx_partialurl: app.js\nadx_parentpageid: home',
      'web-files/app.css': 'body { color: black }',
      'web-files/app.css.webfile.yml':
        'adx_webfileid: css\nadx_name: app.css\nadx_partialurl: app.css\nadx_parentpageid: home',
    },
  );
  const comment = /source(?:Mapping)?URL=/;
  for (const target of ['/', '/app.js', '/app.css'])
    for (const [name, shown] of [
      [sim.url, true],
      [SITE, false],
      [sim.url, true],
    ]) {
      const { status, text } = await send(sim, name, target);
      assert.equal(status, 200, target);
      assert.equal(comment.test(text), shown, `${name} ${target}`);
      if (!shown) assert.doesNotMatch(text, /file:|portal-public-/);
    }
});

test('an error under a listed name names no file of the computer', async (t) => {
  const sim = await site(
    t,
    {},
    {
      'web-files/app.js': "window.example = 'file';",
      'web-files/app.js.webfile.yml':
        'adx_webfileid: app\nadx_name: app.js\nadx_partialurl: app.js\nadx_parentpageid: home',
    },
  );
  await fs.rm(path.join(sim.root, 'web-files/app.js'));
  for (const accept of ['text/html', 'application/json']) {
    const [own, listed] = [
      await send(sim, sim.url, '/app.js', { headers: { accept } }),
      await send(sim, SITE, '/app.js', { headers: { accept } }),
    ];
    assert.deepEqual([own.status, listed.status], [404, 404]);
    assert.match(own.text, /portal-public-/, 'loopback names the file');
    assert.doesNotMatch(listed.text, /portal-public-|_sim/);
    assert.match(listed.text, /over loopback/);
  }
});

test('an anti-forgery token counts for its browser, under a page of its own name', async (t) => {
  const sim = await site(t);
  const names = [sim.url, SITE, SECOND];
  const sessions = await atOnce(names, async (name) => {
    const { cookie } = await signIn(sim, name);
    const answer = await send(sim, name, '/_layout/tokenhtml', {
      headers: { cookie, 'sec-fetch-site': 'same-origin' },
    });
    return {
      cookie: [cookie, cookieHeader(answer)].filter(Boolean).join('; '),
      token: /value="([^"]+)"/.exec(answer.text)[1],
    };
  });
  const create = (name, { cookie, token }, origin = name, headers = {}) =>
    send(sim, name, '/_api/x_items', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie,
        ...(token && { __RequestVerificationToken: token }),
        ...(origin && browser(origin)),
        ...headers,
      },
      body: JSON.stringify({ x_name: name }),
    });
  const written = await atOnce(names, (name) => create(name, sessions[name]));
  assert.deepEqual(
    Object.values(written).map(({ status }) => status),
    [204, 204, 204],
  );
  for (const name of [SITE, SECOND]) {
    const own = sessions[name];
    const rest = names.filter((other) => other !== name);
    for (const origin of [...rest, UNLISTED, 'null', sim.adminUrl && new URL(sim.adminUrl).origin].filter(Boolean))
      assert.equal((await create(name, own, origin)).status, 403, `${name} from ${origin}`);
    const [without, onLoopback] = await Promise.all(
      [name, sim.url].map((at) => create(at, { ...sessions[at], token: null })),
    );
    assert.deepEqual([without.status, onLoopback.status], [401, 401], 'no token');
    assert.equal(
      (await create(name, { ...own, token: sessions[rest[1]].token })).status,
      401,
      'the token of another browser',
    );
    assert.equal((await create(name, { ...own, token: sim.csrf })).status, 401, 'the token of the tools');
    assert.equal(
      (await create(name, { ...own, token: sim.csrf }, null)).status,
      401,
      'the same without browser headers',
    );
    assert.equal((await create(name, own, name, { 'sec-fetch-site': 'cross-site' })).status, 403);
  }
  assert.equal(
    (await create(sim.url, sessions[sim.url], SITE)).status,
    403,
    'a listed name is another site for loopback',
  );
});

test('the administration, the setup, the apps and the identity never answer under a listed name', async (t) => {
  const sim = await site(t);
  const targets = [
    '/_sim',
    '/_sim/',
    '/__sim/',
    '/_sim/api/state?summary=1',
    '/_sim/api/personas',
    '/_sim/events',
    '/__sim/events?channels=logs',
    '/__sim/persona-picker.css',
    '/__sim/session-token/x',
    '/_sim/api/flow-triggers/a/triggers/b/paths/invoke',
    '/_setup/',
    '/_apps/',
    '/_apps/code/',
    '/_apps/api/x',
    '/main.aspx',
    '/api/data/v9.2/contacts',
    '/.well-known/paqvilo',
    // Other spellings of the same paths.
    '//_sim/api/state',
    '/%5fsim/api/state',
    '/%5Fsim%2Fapi%2Fstate',
    '/%255fsim/api/state',
    '/x/../_sim/api/state',
    '/x/%2e%2e/_sim/api/state',
    '/\\_sim/api/state',
    '/_SIM/api/state',
    '/.//_sim/',
    '/%5fapps/',
    '/_sim/sign-in',
    '/_sim/sign-in?persona=any',
    '/__sim/sign-in?persona=any',
    '/__sim/sign-in/../api/state',
    '/__sim/sign-in/x',
    '/__sim/forms/entityform/x/submit/../../../../api/state',
  ];
  const headerSets = [
    {},
    browser(SITE),
    browser(sim.adminUrl ? new URL(sim.adminUrl).origin : sim.url),
    { 'x-sim-csrf': sim.csrf },
  ];
  for (const target of targets)
    for (const method of ['GET', 'POST', 'DELETE', 'OPTIONS'])
      for (const headers of headerSets) {
        const { status, cookies, text } = await send(sim, SITE, target, { method, headers });
        assert.deepEqual(
          [status, cookies],
          [403, []],
          `${method} ${target} ${JSON.stringify(headers)}: ${text.slice(0, 80)}`,
        );
      }
  assert.equal(sim.store.state.tables.contact.length, 1, 'nothing was reset');
  const [own, listed, unlisted] = await Promise.all(
    [sim.url, SITE, UNLISTED].map((name) => send(sim, name, '/_sim/api/state?summary=1')),
  );
  assert.deepEqual([own.status, listed.status, unlisted.status], [200, 403, 403]);
  assert.deepEqual(JSON.parse(own.text).links.publicOrigins, [SITE, SECOND], 'the status names them');
});

test('a language prefix leads to no runtime path, and a form post reaches its form', async (t) => {
  const sim = await site(t);
  for (const target of ['/en-US/_sim/api/state', '/en-us/__sim/api/state?summary=1', '/en-US/%5fsim/'])
    for (const method of ['GET', 'POST']) {
      const { status, text } = await send(sim, SITE, target, { method, headers: { 'x-sim-csrf': sim.csrf } });
      assert.notEqual(status, 200, `${method} ${target}`);
      assert.equal(text.includes(sim.csrf), false);
    }
  const submit = (name) =>
    send(sim, name, '/__sim/forms/entityform/invented/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...browser(name) },
      body: '{}',
    });
  const [listed, loopback] = await Promise.all([submit(SITE), submit(sim.url)]);
  assert.deepEqual([listed.status, JSON.parse(listed.text).error], [loopback.status, JSON.parse(loopback.text).error]);
  assert.match(listed.text, /verification token/, 'the form route answers, not the gate');
});

test('the listeners of the administration and the apps know no public name', async (t) => {
  const sim = await site(t);
  for (const server of [sim.adminServer, sim.appsServer]) {
    const { port } = server.address();
    for (const target of ['/', '/_sim/', '/_apps/', '/members/'])
      assert.equal((await send(sim, SITE, target, { port })).status, 403, target);
  }
});

test('another site reads only an observed CORS page, under each name alike', async (t) => {
  const sim = await site(t);
  const names = [sim.url, SITE, SECOND];
  const headers = { origin: ALLOWED, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' };
  const [shared, home, other] = await Promise.all([
    atOnce(names, (name) => send(sim, name, '/layout/', { headers })),
    atOnce(names, (name) => send(sim, name, '/', { headers })),
    atOnce(names, (name) => send(sim, name, '/layout/', { headers: { ...headers, origin: UNLISTED } })),
  ]);
  for (const name of names) {
    assert.deepEqual([shared[name].status, shared[name].headers['access-control-allow-origin']], [200, ALLOWED], name);
    assert.equal(shared[name].headers['access-control-allow-credentials'], undefined);
    for (const answer of [home[name], other[name]])
      assert.deepEqual(
        [answer.status, answer.headers['access-control-allow-origin'], answer.cookies],
        [403, undefined, []],
      );
  }
  assert.equal((await send(sim, UNLISTED, '/layout/', { headers })).status, 403);
});

test('a persona of the catalogue and a connected real site stay on loopback', async (t) => {
  const sim = await site(t);
  const { form, token } = await signIn(sim, SITE);
  const persona = await send(sim, SITE, '/SignIn', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader(form), ...browser(SITE) },
    body: new URLSearchParams({ personaKey: 'any', __RequestVerificationToken: token }).toString(),
  });
  assert.equal(persona.status, 403);
  await sim.store.transact(() => {
    sim.store.state.simulator.pageMode = 'live';
  });
  assert.equal((await send(sim, SITE, '/')).status, 403);
});

test('each portal of a project answers under its own names only', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'portal-public-project-'));
  const owner = ownedFixture(t);
  owner.remove(() => fs.rm(root, { recursive: true, force: true }));
  for (const id of ['first', 'second']) {
    const files = {
      'website.yml': `adx_websiteid: 77777777-7777-4777-8777-77777777777${id.length}\nadx_name: ${id}`,
      'Home.webpage.yml': page(`${id}-home`, '/', `${id}-plain`, 'adx_isroot: true'),
      'Plain.pagetemplate.yml': `adx_pagetemplateid: ${id}-plain\nadx_name: Plain\nadx_webtemplateid: ${id}-plain\nadx_usewebsiteheaderandfooter: false`,
      'Plain.webtemplate.yml': `adx_webtemplateid: ${id}-plain\nadx_name: Plain`,
      'Plain.webtemplate.source.html': '<html><body>Contoso</body></html>',
    };
    await fs.mkdir(path.join(root, id));
    for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(root, id, name), text);
  }
  const file = path.join(root, 'paqvilo.project.json');
  const portals = Object.entries({ first: SITE, second: SECOND }).map(([id, origin]) => ({
    id,
    path: `./${id}`,
    publicOrigins: [origin],
  }));
  await fs.writeFile(file, JSON.stringify({ version: 2, portals }));
  const project = await loadProjectConfig(file);
  const options = project.portals.map((portal) => runtimeOptions({ project, portal }));
  assert.deepEqual(
    options.map(({ publicOrigins }) => publicOrigins),
    [[SITE], [SECOND]],
  );
  const sources = project.portals.map(({ sourceDir }) => sourceDir);
  const sim = await createSimulator({
    sourceDir: sources[0],
    publicOrigins: options[0].publicOrigins,
    additionalPortals: [{ sourceDir: sources[1], port: 0, publicOrigins: options[1].publicOrigins }],
    stateFile: null,
    port: 0,
    watch: false,
    initial: initial(),
  });
  owner.add(() => sim.close());
  const statuses = async (host) =>
    Promise.all([SITE, SECOND].map(async (name) => (await send(host, name, '/')).status));
  assert.deepEqual(await statuses(sim), [200, 403]);
  assert.deepEqual(await statuses(sim.additionalPortals[0]), [403, 200]);
});

test('a name of the Dataverse API opens no page, and a name of the site opens no Dataverse API', async (t) => {
  const api = 'https://org.crm.contoso.test';
  const dataverse = { enabled: true, port: 0, tls: false, tds: { enabled: false }, publicOrigins: [api] };
  const sim = await site(t, { dataverse });
  const { port } = new URL(sim.dataverse.origin);
  const statuses = async (target, at) =>
    Promise.all([api, SITE].map(async (name) => (await send(sim, name, target, at)).status));
  assert.deepEqual(await statuses('/'), [403, 200]);
  assert.deepEqual(await statuses('/api/data/v9.2/'), [403, 403]);
  assert.deepEqual(await statuses('/api/data/v9.2/', { port }), [401, 403], 'on the listener of the API');
  for (const server of [sim.adminServer, sim.appsServer])
    assert.deepEqual(await statuses('/_sim/', { port: server.address().port }), [403, 403]);
});

test('the preflight of a running site names its public origins', async (t) => {
  const sim = await site(t, { webhookOrigins: ['http://backend:8080'] });
  const report = await (await fetch(`${sim.url}/_sim/api/preflight`)).json();
  const found = JSON.stringify(report);
  assert.match(found, /PORTAL_PUBLIC_ORIGINS/);
  assert.match(found, /WEBHOOK_ORIGINS/);
});

test('a preflight names the public origins', () => {
  const [finding] = publicOriginFindings([SITE]);
  assert.deepEqual([finding.code, finding.severity], ['PORTAL_PUBLIC_ORIGINS', 'info']);
  assert.match(finding.message, new RegExp(`also answers under ${RegExp.escape(SITE)}\\. `));
  assert.deepEqual(publicOriginFindings([]), []);
});

/** A browser: it keeps cookies by host, and follows redirects with the SameSite, Secure and Sec-Fetch-Site rules. */
function browserFor(sim, names) {
  const jar = new Map(),
    received = [];
  const relation = (from, to) => {
    if (!from) return 'none';
    if (from.origin === to.origin) return 'same-origin';
    return from.protocol === to.protocol && from.hostname === to.hostname ? 'same-site' : 'cross-site';
  };
  const cookiesFor = (to, method, crossSite) =>
    [...(jar.get(to.hostname) ?? [])]
      .filter(([, { sameSite, secure }]) => {
        if (secure && to.protocol !== 'https:') return false;
        return !crossSite || sameSite === 'none' || (sameSite === 'lax' && method === 'GET');
      })
      .map(([name, { value }]) => `${name}=${value}`)
      .join('; ');
  const keep = (to, lines) => {
    if (!jar.has(to.hostname)) jar.set(to.hostname, new Map());
    const own = jar.get(to.hostname);
    received.push(...lines.map((line) => ({ origin: to.origin, line })));
    for (const line of lines) {
      const [pair, ...rest] = line.split(';').map((part) => part.trim());
      const attributes = new Map(rest.map((part) => part.toLowerCase().split('=')));
      assert.equal(attributes.has('domain'), false, line);
      const cookie = { sameSite: attributes.get('samesite') ?? 'lax', secure: attributes.has('secure') };
      assert.ok(cookie.sameSite !== 'none' || cookie.secure, `a browser refuses ${line}`);
      const at = pair.indexOf('=');
      if (attributes.get('max-age') === '0') own.delete(pair.slice(0, at));
      else own.set(pair.slice(0, at), { ...cookie, value: pair.slice(at + 1) });
    }
  };
  /** Opens an address, or posts a form to it, from the page `from`; answers the last page and every address on the way. */
  const open = async (address, { from = null, form = null } = {}) => {
    const trail = [];
    let to = new URL(address),
      method = form ? 'POST' : 'GET',
      fetchSite = relation(from && new URL(from), to);
    for (let hop = 0; hop < 12; hop++) {
      trail.push(to.href);
      const cookie = cookiesFor(to, method, fetchSite === 'cross-site');
      const answer = await send(sim, to.origin, to.pathname + to.search, {
        method,
        port: names.includes(to.origin) ? new URL(sim.url).port : to.port,
        headers: {
          'sec-fetch-site': fetchSite,
          'sec-fetch-mode': 'navigate',
          ...(cookie && { cookie }),
          ...(method === 'POST' && {
            origin: new URL(from).origin,
            'content-type': 'application/x-www-form-urlencoded',
          }),
        },
        body: method === 'POST' ? new URLSearchParams(form).toString() : undefined,
      });
      keep(to, answer.cookies);
      if (answer.status !== 302) return { ...answer, url: to.href, trail };
      const next = new URL(answer.headers.location, to);
      if (fetchSite !== 'cross-site') fetchSite = relation(to, next) === 'same-origin' ? fetchSite : relation(to, next);
      [to, method] = [next, 'GET'];
    }
    throw new Error(`Too many redirects: ${trail.join(' ')}`);
  };
  return { open, received };
}

const ON = [
  ['Authentication/Registration/ExternalLoginEnabled', 'true'],
  ['Authentication/Registration/LocalLoginEnabled', 'false'],
];
const under = (prefix, entries) => Object.entries(entries).map(([name, value]) => [`${prefix}/${name}`, value]);
const PROVIDERS = {
  'OpenID Connect with a form post': [
    AUTHORITY,
    [...LOCAL_PROVIDER, ['Authentication/OpenIdConnect/Local/ExternalLogoutEnabled', 'true']],
  ],
  'OpenID Connect with a code': [
    'https://code.example.test/',
    [
      ...ON,
      ...under('Authentication/OpenIdConnect/Code', {
        Authority: 'https://code.example.test/',
        ClientId: 'invented-client',
        ClientSecret: 'invented-secret',
        ResponseType: 'code',
        ExternalLogoutEnabled: 'true',
      }),
    ],
  ],
  'SAML 2.0': [
    'urn:invented:partner-idp',
    [
      ...ON,
      ...under('Authentication/SAML2/Partner', {
        AuthenticationType: 'urn:invented:partner-idp',
        ServiceProviderRealm: 'urn:invented:portal',
        AssertionConsumerServiceUrl: 'https://portal.example.test/signin-saml2',
        MetadataAddress: 'https://partner.example.test/federationmetadata.xml',
        ExternalLogoutCertThumbprint: '0123456789ABCDEF0123456789ABCDEF01234567',
      }),
    ],
  ],
  'WS-Federation': [
    'urn:invented:sts',
    [
      ...ON,
      ...under('Authentication/WsFederation/Sts', {
        AuthenticationType: 'urn:invented:sts',
        Wtrealm: 'urn:invented:portal',
        Wreply: 'https://portal.example.test/signin-wsfed',
        SignOutWreply: 'https://portal.example.test/',
        ExternalLogoutEnabled: 'true',
      }),
    ],
  ],
  'OAuth 2.0': [
    'Google',
    [
      ...ON,
      ...under('Authentication/OpenAuth/Google', { ClientId: 'invented-client', ClientSecret: 'invented-secret' }),
    ],
  ],
  'OAuth 1.0a': [
    'Twitter',
    [
      ...ON,
      ...under('Authentication/OpenAuth/Twitter', { ConsumerKey: 'invented-key', ConsumerSecret: 'invented-secret' }),
    ],
  ],
};
for (const [kind, [provider, settings]] of Object.entries(PROVIDERS))
  test(`an external sign-in and sign-out stay under the name where they began: ${kind}`, async (t) => {
    const { app, idp } = await simulator(t, settings, undefined, { publicOrigins: [SITE, SECOND] });
    const signedInAs = (page) => /<p id="user">([^<]*)</.exec(page.text)?.[1];
    await atOnce([app.url, SITE, SECOND], async (name) => {
      const browser = browserFor(app, [SITE, SECOND]);
      const token = /value="([^"]+)"/.exec((await browser.open(`${name}/_layout/tokenhtml`)).text)[1];
      const chooser = await browser.open(`${name}/Account/Login/ExternalLogin?returnUrl=%2Fmembers%2F`, {
        from: name,
        form: { __RequestVerificationToken: token, provider },
      });
      assert.equal(new URL(chooser.url).origin, idp.origin, `${name}: ${chooser.text}`);
      assert.equal(chooser.status, 200, `${name}: ${chooser.text}`);
      const { origin, pathname, searchParams } = new URL(chooser.url);
      const subject = /data-subject="([^"]+)" data-contact-id="alex"/.exec(chooser.text)[1];
      const chosen = { from: idp.origin, form: { ...Object.fromEntries(searchParams), subject } };
      let page = await browser.open(origin + pathname, chosen);
      const trail = [...chooser.trail, ...page.trail];
      const action = /<form method="post" action="([^"]+)">/.exec(page.text)?.[1];
      if (action) {
        page = await browser.open(decode(action), { from: idp.origin, form: hiddenFields(page.text) });
        trail.push(...page.trail);
      }
      assert.deepEqual([page.status, page.url], [200, `${name}/members/`], page.text);
      assert.equal(signedInAs(page), 'Alex Local', name);
      const signOut = await browser.open(`${name}/Account/Login/LogOff?returnUrl=%2F`, { from: name });
      assert.deepEqual([signOut.url, signedInAs(signOut)], [`${name}/`, 'anonymous']);
      trail.push(...signOut.trail);
      // Each address on the way is the provider's own or the name's, also inside a query.
      for (const address of trail) {
        const text = decodeURIComponent(address).replaceAll(idp.origin, '');
        for (const other of [app.url, SITE, SECOND])
          if (other !== name) assert.equal(text.includes(other), false, `${name}: ${address}`);
      }
      const cookies = browser.received.filter(({ origin: from }) => from === name).map(({ line }) => line);
      assert.ok(cookies.length, name);
      if (name !== app.url) for (const line of cookies) assert.match(line, /; Secure(?:;|$)/i);
      // On loopback the cookies of the sign-in are as before: the provider is no other site there.
      else
        for (const line of cookies.filter((item) => /^(?:paqvilo-|OpenIdConnect\.nonce)/.test(item))) {
          assert.match(line, /; SameSite=Lax/);
          assert.doesNotMatch(line, /; Secure/i);
        }
    });
  });

test('the local identity provider answers to no address that is not listed', async (t) => {
  const settings = [
    ...LOCAL_PROVIDER,
    ['Authentication/OpenIdConnect/Local/RedirectUri', 'https://portal.example.test/signin-oidc_local'],
  ];
  const { app, idp } = await simulator(t, settings, undefined, { publicOrigins: [SITE] });
  const authorize = (origin) => {
    const query = new URLSearchParams({
      client_id: 'local-client',
      redirect_uri: `${origin}/signin-oidc_local`,
      response_type: 'code id_token',
      response_mode: 'form_post',
      scope: 'openid',
      nonce: 'invented',
      state: 'invented',
    });
    return fetch(`${idp.origin}/oidc-local/oauth2/authorize?${query}`);
  };
  for (const [origin, status] of [
    [app.url, 200],
    [SITE, 200],
    [SECOND, 400],
    [UNLISTED, 400],
  ])
    assert.equal((await authorize(origin)).status, status, origin);
  const signOut = (origin) =>
    fetch(`${idp.origin}/oidc-local/oauth2/logout?post_logout_redirect_uri=${encodeURIComponent(`${origin}/`)}`, {
      redirect: 'manual',
    });
  assert.equal((await signOut(SITE)).headers.get('location'), `${SITE}/`);
  assert.equal((await signOut(UNLISTED)).headers.get('location'), null);
  // The provider's own origin may post to a reply address only.
  const post = (target, from) =>
    send(app, SITE, target, {
      method: 'POST',
      headers: {
        origin: from,
        'sec-fetch-site': 'cross-site',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: 'state=invented',
    });
  assert.equal((await post('/', idp.origin)).status, 403);
  for (const from of [UNLISTED, 'null']) assert.equal((await post('/signin-oidc_local', from)).status, 403, from);
});

test('a page calls the endpoints of a pack under a listed name as its visitor, and they open nothing else', async (t) => {
  const answer = ({ res, identity }) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ visitor: identity.contactId ?? identity.id ?? null }));
  };
  const pack = {
    id: 'invented-endpoints',
    name: 'Invented endpoints',
    description: 'Invented endpoints of a site',
    matches: () => true,
    presets: () => ({}),
    endpoints: [
      { id: 'who', methods: ['GET'], pattern: /^\/__sim\/unit\/who$/, handle: answer },
      { id: 'who-api', methods: ['GET'], pattern: /^\/__sim\/api\/unit\/who$/, handle: answer },
      // A pattern that is too wide: it also matches the session route of the apps.
      { id: 'wide', methods: ['GET', 'POST'], pattern: /^\/__sim\/api\/dataverse\//, handle: answer },
      {
        id: 'add',
        methods: ['POST'],
        pattern: /^\/__sim\/unit\/add$/,
        writes: ({ body }) => [{ entity: 'x_item', operation: 'create', values: { x_name: body.name } }],
        handle: ({ body, transaction }) => transaction((records) => records.create('x_item', { x_name: body.name })),
      },
    ],
  };
  const state = initial();
  // The identity that the administration acts as; no visitor may get it.
  state.simulator = { identity: { contactId: ALEX, roleSource: 'memberships', roles: [] } };
  const sim = await site(t, { packs: [pack], initial: state });
  const names = [sim.url, SITE, SECOND];
  await atOnce(names, async (name) => {
    const visitor = async (target, cookie = '') => {
      const { status, text } = await send(sim, name, target, { headers: { cookie, ...browser(name) } });
      assert.equal(status, 200, `${name}${target}: ${text}`);
      return JSON.parse(text).visitor;
    };
    const { cookie } = await signIn(sim, name);
    assert.deepEqual([await visitor('/_sim/unit/who'), await visitor('/__sim/unit/who', cookie)], [null, ALEX], name);
    // On loopback such a path belongs to the tools, which act as the configured identity.
    assert.equal(await visitor('/__sim/api/unit/who'), name === sim.url ? ALEX : null, name);
    const page = await send(sim, name, '/_layout/tokenhtml', { headers: { cookie, 'sec-fetch-site': 'same-origin' } });
    const token = /value="([^"]+)"/.exec(page.text)[1];
    const add = (value, extra = {}) =>
      send(sim, name, '/_sim/unit/add', {
        method: 'POST',
        headers: {
          cookie: `${cookie}; ${cookieHeader(page)}`,
          'content-type': 'application/json',
          __requestverificationtoken: value,
          ...browser(name),
          ...extra,
        },
        body: JSON.stringify({ name }),
      });
    const added = await add(token);
    assert.equal(added.status, 200, `${name}: ${added.text}`);
    for (const refused of [
      await add('wrong'),
      await add(token, { origin: UNLISTED }),
      await add(token, { origin: UNLISTED, 'sec-fetch-site': 'cross-site' }),
      ...(name === sim.url ? [] : [await add(sim.csrf), await add('', { 'x-sim-csrf': sim.csrf })]),
    ])
      assert.ok([401, 403].includes(refused.status), `${name}: ${refused.status}`);
  });
  assert.deepEqual(
    sim.store
      .tableRows('x_item')
      .map((row) => row.x_name)
      .sort(),
    [...names].sort(),
  );
  assert.equal((await send(sim, SITE, '/__sim/unit/who', { method: 'DELETE' })).status, 405);
  assert.equal((await send(sim, UNLISTED, '/__sim/unit/who')).status, 403);
  for (const target of [
    '/__sim/',
    '/__sim/unit/',
    '/__sim/unit/other',
    '/__sim/api/state',
    '/__sim/unit/../api/state',
    '/__sim/unit/%2e%2e/api/state',
    '/__sim/unit/who/../../api/state',
    '/__sim/unit%2f..%2fapi/state',
    '/__sim/unit/who%2f..%2f..%2fapi/state',
    '//__sim/unit/who',
    '/__sim//unit/who',
    '/__sim/api/dataverse/session',
    '/_sim/api/dataverse/session/',
  ])
    for (const method of ['GET', 'POST']) {
      const { status, text } = await send(sim, SITE, target, { method, headers: { 'x-sim-csrf': sim.csrf } });
      assert.equal(status, 403, `${method} ${target}`);
      assert.equal(text.includes(sim.csrf), false);
    }
});

test('a start that fails writes no file and leaves the state as it is', async (t) => {
  const running = await site(t);
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'portal-public-failed-'));
  const owner = ownedFixture(t);
  owner.remove(() => fs.rm(root, { recursive: true, force: true }));
  const stateOf = async (directory) => {
    const entries = await fs.readdir(directory, { recursive: true, withFileTypes: true });
    const files = entries.map((entry) => [path.join(entry.parentPath, entry.name), entry.isFile()]).sort();
    return Promise.all(
      files.map(async ([file, isFile]) => {
        if (!isFile) return [file];
        await using handle = await fs.open(file);
        return [file, (await handle.stat()).mtimeMs, await handle.readFile('utf8')];
      }),
    );
  };
  const saved = path.join(root, 'saved');
  await fs.mkdir(saved);
  const first = await site(t, { stateFile: path.join(saved, 'state.json') });
  await first.close();
  assert.equal((await readStateFile(path.join(saved, 'state.json'))).tables.contact[0].contactid, ALEX);
  // A file of a user, which a start that succeeds brings to the present form.
  const own = path.join(root, 'own');
  await fs.mkdir(own);
  await fs.writeFile(path.join(own, 'state.json'), JSON.stringify({ ...initial(), version: undefined }));
  const none = path.join(root, 'none');
  await fs.mkdir(none);
  const busy = Number(new URL(running.url).port);
  for (const directory of [none, own, saved]) {
    const before = await stateOf(directory);
    for (const [options, message] of [
      [{ publicOrigins: ['http://mirage:8787'] }, /publicOrigins\[0\] must be an exact origin/],
      [{ publicOrigins: [SITE, `${SITE}/path`] }, /publicOrigins\[1\] must be an exact origin/],
      [{ port: busy }, /EADDRINUSE/],
    ])
      await assert.rejects(site(t, { stateFile: path.join(directory, 'state.json'), ...options }), message);
    assert.deepEqual(await stateOf(directory), before, directory);
  }
});
