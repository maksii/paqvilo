// @test-kind observation+security: recorded on a hosted Power Pages site, 2026-12-24, two agreeing runs for each way to an unreadable page: the way up from a page ends below it
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPortalRenderer } from '../lib/liquid.mjs';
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
function site({ rules = [], draft, source = WAY('page') } = {}) {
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
    webFiles: [],
    weblinks: {},
    weblinkSets: [],
    sitemarkers: {},
    pages: NAMES.map((name, index) => ({
      id: name,
      name,
      title: name,
      parentId: NAMES[index - 1] ?? null,
      url: `/${NAMES.slice(1, index + 1).join('/')}/`.replace('//', '/'),
      pageTemplateId: 'layout',
      metadata: name === draft ? { adx_publishingstateid: DRAFT } : {},
    })),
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

// @test-kind unproven+security: only page was recorded; the nodes of the site map must not name a page that the visitor may not read either
test('the nodes of the site map end at the same page, and so do the ancestors of the site map', async () => {
  const [, , , p3, p4] = await ways({ draft: 'p2', source: WAY('sitemap.current') }, visitor());
  assert.deepEqual([p3, p4], BELOW);
  const source =
    'C[{% for b in sitemap.ancestors %}{{ b.title }};{% endfor %}] N[] P[{{ sitemap.current.parent.parent.title }}]';
  const [, , , , below] = await ways({ draft: 'p2', source }, visitor());
  assert.equal(below, 'C[p3;] N[] P[]');
});
