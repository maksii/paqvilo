// @test-kind observation+security: recorded on a hosted Power Pages site, 2026-12-24, two agreeing runs for each way to an unreadable page: the way up from a page ends below it
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPortalRenderer } from '../lib/liquid.mjs';
import { lookupMember } from '../lib/liquid-engine.mjs';
import { visitorAccess } from '../lib/page-access.mjs';

const id = (n) => `50000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ROLES = { Members: id(1), Readers: id(2), Previewers: id(3), 'Authenticated Users': id(4) };
const DRAFT = id(5);
const NAMES = ['Home', 'x', 'p1', 'p2', 'p3', 'p4'];
const visitor = (...roles) => ({ id: id(9), contactId: id(9), roles: ['Authenticated Users', ...roles] });

const rule = (n, page, right, role) => ({
  kind: 'webpageaccesscontrolrule',
  id: id(n),
  adx_webpageid: page,
  adx_right: right,
  adx_scope: 1,
  adx_webpageaccesscontrolrule_webrole: [ROLES[role]],
});
const RESTRICT = 2;
const GRANT_CHANGE = 1;

const WAY = (of) =>
  `C[{% for b in ${of}.breadcrumbs %}({{ b.title }}|{{ b.url }}){% endfor %}] N[{{ ${of}.breadcrumbs.size }}] P[{{ ${of}.parent.title }}]`;

/** Home and /x/p1/p2/p3/p4/, each page printing its way up; `draft` names a page in the Draft state. */
function site({ rules = [], draft, source = WAY('page'), services = [], columns = {}, webFiles = [] } = {}) {
  return {
    format: 'standard',
    website: { id: 'invented-site' },
    settings: {},
    snippets: {},
    records: [
      ...Object.entries(ROLES).map(([name, role]) => ({
        kind: 'webrole',
        id: role,
        name,
        metadata: { adx_authenticatedusersrole: name === 'Authenticated Users' },
      })),
      ...rules,
    ],
    websiteAccess: [{ id: 'preview', roleIds: [ROLES.Previewers], previewUnpublishedEntities: true }],
    publishingStates: [{ id: DRAFT, name: 'Draft', isVisible: false }],
    webFiles,
    weblinks: {},
    weblinkSets: [],
    sitemarkers: {},
    siteMarkers: services.map((name) => ({ name, pageId: name })),
    pages: [
      ...NAMES.map((name, index) => ({
        id: name,
        name,
        title: name,
        parentId: NAMES[index - 1] ?? null,
        url: `/${NAMES.slice(1, index + 1).join('/')}/`.replace('//', '/'),
        pageTemplateId: 'layout',
        ...columns[name],
        metadata: { ...columns[name]?.metadata, ...(name === draft ? { adx_publishingstateid: DRAFT } : {}) },
      })),
      ...services.map((name) => ({
        id: name,
        name,
        title: name,
        parentId: 'Home',
        url: `/${name.toLowerCase().replaceAll(' ', '-')}/`,
        pageTemplateId: 'layout',
        metadata: {},
      })),
    ],
    pageTemplates: [
      { id: 'layout', name: 'Layout', webTemplateId: 'body', metadata: { adx_usewebsiteheaderandfooter: false } },
    ],
    templates: { body: { id: 'body', name: 'Body', source, metadata: {} } },
  };
}

/** What each page prints for the user, from x to p4: its text, or the status that refuses it. */
async function ways(options, user) {
  const portal = site(options);
  const renderer = createPortalRenderer(portal);
  const access = visitorAccess(portal, user);
  const answers = [];
  for (let depth = 2; depth <= NAMES.length; depth++) {
    const page = portal.pages[depth - 1];
    const { allowed, status } = access.target(page);
    const { html } = await renderer.renderPage(page.url, { user });
    answers.push(allowed ? /C\[.*\] N\[.*\] P\[.*?\]/.exec(html)[0] : status);
  }
  return answers;
}

const FULL = [
  'C[(Home|/)] N[1] P[Home]',
  'C[(Home|/)(x|/x/)] N[2] P[x]',
  'C[(Home|/)(x|/x/)(p1|/x/p1/)] N[3] P[p1]',
  'C[(Home|/)(x|/x/)(p1|/x/p1/)(p2|/x/p1/p2/)] N[4] P[p2]',
  'C[(Home|/)(x|/x/)(p1|/x/p1/)(p2|/x/p1/p2/)(p3|/x/p1/p2/p3/)] N[5] P[p3]',
];
const BELOW = ['C[] N[0] P[]', 'C[(p3|/x/p1/p2/p3/)] N[1] P[p3]'];
const RESTRICTED = [rule(11, 'p2', RESTRICT, 'Readers'), rule(12, 'p3', GRANT_CHANGE, 'Members')];

test('page.breadcrumbs ends below a draft, and a role with preview sees the full list', async () => {
  const [x, p1, , p3, p4] = await ways({ draft: 'p2' }, visitor());
  assert.deepEqual([x, p1, p3, p4], [...FULL.slice(0, 2), ...BELOW]);
  assert.deepEqual(await ways({ draft: 'p2' }, visitor('Previewers')), FULL);
});

test('page.breadcrumbs ends below a restricted page that a Grant Change rule passes', async () => {
  assert.deepEqual(await ways({ rules: RESTRICTED }, visitor('Members')), [...FULL.slice(0, 2), 403, ...BELOW]);
  assert.deepEqual(await ways({ rules: RESTRICTED }, visitor()), [...FULL.slice(0, 2), 403, 403, 403]);
  assert.deepEqual(await ways({ rules: RESTRICTED }, visitor('Readers')), FULL);
});

test('a Restrict Read rule of its own does not open a page below a restricted page', async () => {
  const rules = [rule(11, 'p2', RESTRICT, 'Readers'), rule(12, 'p3', RESTRICT, 'Authenticated Users')];
  assert.deepEqual(await ways({ rules }, visitor()), [...FULL.slice(0, 2), 403, 403, 403]);
});

// @test-kind unproven+security: sitemap.current is recorded, sitemap.ancestors is not; neither may name a page that the visitor may not read
test('the nodes of the site map end at the same page, and so do the ancestors of the site map', async () => {
  const [, , , p3, p4] = await ways({ draft: 'p2', source: WAY('sitemap.current') }, visitor());
  assert.deepEqual([p3, p4], BELOW);
  const source =
    'C[{% for b in sitemap.ancestors %}{{ b.title }};{% endfor %}] N[] P[{{ sitemap.current.parent.parent.title }}]';
  const [, , , , below] = await ways({ draft: 'p2', source }, visitor());
  assert.equal(below, 'C[p3;] N[] P[]');
});

const SERVICES = ['Access Denied', 'Page Not Found'];
const NODE = (of) =>
  `{{ ${of}.title }}|{{ ${of}.url }}|{{ ${of}.parent.title }}|{% for b in ${of}.breadcrumbs %}({{ b.title }}){% endfor %}|{% for c in ${of}.children %}<{{ c.title }}>{% endfor %}`;
const at = (path) => NODE(`sitemap['${path}']`);
/** What the page `url` prints for `source`. */
async function printed(url, source, options, user = visitor('Members')) {
  const portal = site({ services: SERVICES, ...options, source: `[[${source}]]` });
  return /\[\[(.*)\]\]/s.exec((await createPortalRenderer(portal).renderPage(url, { user })).html)[1];
}
const DENIED = 'Access Denied|/access-denied/|Home|(Home)|';
const MISSING = 'Page Not Found|/page-not-found/|Home|(Home)|';
const P3 = '/x/p1/p2/p3/';
const P4 = '/x/p1/p2/p3/p4/';
const UNREADABLE = { draft: { draft: 'p2' }, restricted: { rules: RESTRICTED } };

for (const [name, options] of Object.entries(UNREADABLE)) {
  test(`the current page and its node end below an unreadable page: ${name}`, async () => {
    const ancestor = (...paths) => paths.map((path) => `{{ '${path}' | is_sitemap_ancestor }}`).join();
    const source = `${NODE('page')} ${NODE('sitemap.current')} ${ancestor('/x/p1/', '/x/p1/p2/', P3)}`;
    assert.equal(await printed(P3, source, options), 'p3|/x/p1/p2/p3/|||<p4> p3|/x/p1/p2/p3/|||<p4> false,false,false');
    const p4 = 'p4|/x/p1/p2/p3/p4/|p3|(p3)|';
    assert.equal(await printed(P4, source, options), `${p4} ${p4} false,false,true`);
    assert.equal(await printed('/x/', source), 'x|/x/|Home|(Home)|<p1> x|/x/|Home|(Home)|<p1> false,false,false');
  });

  test(`the site map answers a path with the node that the visitor may read: ${name}`, async () => {
    const paths = ['/x/p1/p2/', '/access-denied/', '/x/none/', '/page-not-found/', P3, P4, '/x/p1/'];
    for (const page of ['/x/', P4])
      assert.deepEqual((await printed(page, paths.map(at).join('\n'), options)).split('\n'), [
        ...[DENIED, DENIED, MISSING, MISSING],
        `p3|${P3}|||<p4>`,
        `p4|${P4}|p3|(p3)|`,
        'p1|/x/p1/|x|(Home)(x)|',
      ]);
  });
}

const SECRET = {
  p2: {
    name: 'Secret name',
    title: 'Secret title',
    summary: 'Secret summary',
    html: 'Secret copy',
    metadata: { adx_description: 'Secret description', adx_x_note: 'Secret column' },
  },
  p3: { metadata: { adx_parentpageid: 'p2' } },
};
/** Every text that Liquid can reach from `values`, in the members of each object and in the objects below them. */
function reachable(...values) {
  const texts = new Set();
  const seen = new Set();
  const visit = (value) => {
    if (typeof value === 'string') texts.add(value);
    if (value === null || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    Object.values(value).forEach(visit);
  };
  values.forEach(visit);
  return [...texts];
}

// @test-kind security: no text of a page that the visitor may not read is reached from page or sitemap; the name of a page that a lookup column names is not recorded and stays hidden too
for (const [name, options] of Object.entries(UNREADABLE))
  for (const services of [SERVICES, []])
    test(`page and sitemap reach nothing of an unreadable page: ${name}, ${services.length} service pages`, async () => {
      const portal = site({ ...options, services, columns: SECRET });
      const renderer = createPortalRenderer(portal);
      const secrets = async (user, url) => {
        const page = portal.pages.find((found) => found.url === url);
        const { page: current, sitemap } = renderer.contextForPage(page, url, { user });
        const nodes = ['/x/p1/p2/', '/x/p1/p2', '/X/P1/P2/', '/x/p1/', P3, P4].map((path) =>
          lookupMember(sitemap, path),
        );
        return reachable(current, sitemap, await Promise.all(nodes)).filter((text) =>
          /Secret|^\/x\/p1\/p2\/?$/i.test(text),
        );
      };
      const reader = visitor('Members', name === 'draft' ? 'Previewers' : 'Readers');
      for (const url of ['/', '/x/p1/', P3, P4]) {
        assert.deepEqual(await secrets(visitor('Members'), url), [], url);
        assert.ok((await secrets(reader, url)).includes('Secret title'), 'a visitor who may read the page');
      }
    });

// @test-kind unproven: a site without the service pages, a file, a path with a query and a path with a language code were not recorded; the site map has no node there
test('the site map has no node where nothing was recorded', async () => {
  const none = '||||';
  const source = [at('/x/p1/p2/'), at('/x/none/')].join('\n');
  assert.equal(await printed('/x/', source, { draft: 'p2', services: [] }), `${none}\n${none}`);
  const paths = ['/x/logo.png', '/x/none/?a=1', 'none'];
  const webFiles = [{ id: id(40), name: 'logo.png', url: '/x/logo.png' }];
  assert.equal(await printed('/x/', paths.map(at).join('\n'), { webFiles }), paths.map(() => none).join('\n'));
});

// @test-kind contract: a path finds its page in any letter case and without the last slash
test('the site map finds a page in any letter case', async () => {
  assert.equal(await printed('/', `${at('/X/P1')} ${at('/x/p1/')}`), 'p1|/x/p1/|x|(Home)(x)|<p2> '.repeat(2).trim());
});
