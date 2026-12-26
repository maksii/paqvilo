// @test-kind security: page access decides who may read a page; reading roles and rules once per loaded portal must not change one decision, nor outlive the rules it was read from.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createPortalRenderer } from '../lib/liquid.mjs';
import { pageAccess, shortcutAccess, visitorAccess } from '../lib/page-access.mjs';
import { applyPortalOverrides } from '../lib/portal-overrides.mjs';
import { makeFixtureDirectory, startLocalSimulator, writeFixtureFiles } from './support/origin-requests.mjs';
import { NOW, variedPortal, visitors } from './support/varied-portals.mjs';
import { referenceAccess, referenceShortcut } from './support/page-access-reference.mjs';

const OPTIONS = [
  { now: NOW },
  { now: NOW, languageId: 'de' },
  { now: NOW, previewCookie: false },
  { now: NOW, languageId: 'de', previewCookie: false },
];

// What a decision says, without its status and diagnostics.
const essence = ({ status, diagnostics, ...decision }) => decision;

test('one evaluator per visitor decides every page, file and shortcut as the rules read one by one', () => {
  const seen = new Set();
  for (let seed = 1; seed <= 150; seed++) {
    const portal = variedPortal(seed);
    for (const [visitor, identity] of visitors.entries())
      for (const options of OPTIONS) {
        const access = visitorAccess(portal, identity, options);
        const label = (target) => `seed ${seed}, visitor ${visitor}, ${JSON.stringify(options)}, ${target.id}`;
        for (const target of [...portal.pages, ...portal.webFiles]) {
          const expected = referenceAccess(portal, target, identity, options);
          assert.deepEqual(essence(access.target(target)), expected, label(target));
          assert.deepEqual(essence(pageAccess(portal, target, identity, options)), expected, label(target));
          seen.add(expected.code ?? expected.reason);
        }
        for (const shortcut of portal.shortcuts) {
          const expected = referenceShortcut(portal, shortcut, identity, options);
          assert.deepEqual(essence(access.shortcut(shortcut)), expected, label(shortcut));
          assert.deepEqual(essence(shortcutAccess(portal, shortcut, identity, options)), expected, label(shortcut));
          seen.add(expected.code ?? expected.reason);
        }
      }
  }
  // The portals reach every outcome, so the comparison covers each branch.
  assert.deepEqual([...seen].sort(), [
    'LANGUAGE_UNPUBLISHED',
    'PAGE_ACCESS_DENIED',
    'PAGE_HIERARCHY_UNRESOLVED',
    'PAGE_RULE_UNRESOLVED',
    'PAGE_UNPUBLISHED',
    'SHORTCUT_TARGET_UNRESOLVED',
    'WEB_FILE_NOT_RELEASED',
    'external-url',
    'grant-change',
    'public-or-role',
    'service-page',
  ]);
});

test('a rendered site map lists exactly the pages each visitor may read', async () => {
  const listing = '{% for p in page.children %}{{ p.title }};{% endfor %}';
  for (let seed = 1; seed <= 25; seed++) {
    const portal = variedPortal(seed);
    portal.shortcuts = [];
    portal.pageTemplates = [];
    for (const page of portal.pages) page.html = listing;
    const renderer = createPortalRenderer(portal, { clock: () => NOW });
    for (const [visitor, identity] of visitors.entries())
      for (const parent of portal.pages.slice(0, 5)) {
        const listed = portal.pages.filter(
          (page) =>
            page.parentId === parent.id &&
            !page.metadata.adx_hiddenfromsitemap &&
            referenceAccess(portal, page, identity, { now: NOW, languageId: 'en' }).allowed,
        );
        const { html } = await renderer.renderPage(parent.url, { user: identity });
        const expected = listed.map((page) => `${page.title};`).join('');
        assert.ok(html.includes(expected), `seed ${seed}, visitor ${visitor}, ${parent.id}: ${html}`);
        for (const page of portal.pages)
          assert.equal(html.includes(`${page.title};`), listed.includes(page), `seed ${seed}, ${visitor}, ${page.id}`);
      }
  }
});

test('a second render searches no portal records, however many pages it checks', async () => {
  const visitsPerRender = async (pageCount) => {
    const portal = variedPortal(1);
    const records = Array.from({ length: 200 }, (_, n) => ({ kind: 'contentsnippet', id: `x${n}`, name: `x${n}` }));
    let visits = 0;
    portal.records = [...portal.records, ...records].map((record) => {
      const { kind } = record;
      return Object.defineProperty({ ...record }, 'kind', {
        enumerable: true,
        get() {
          visits++;
          return kind;
        },
      });
    });
    for (let n = 0; n < pageCount; n++)
      portal.pages.push({ id: `q${n}`, title: `Q${n}`, url: `/q-${n}/`, parentId: 'p0', html: '', metadata: {} });
    portal.pages[0].html = '{{ page.children.size }}';
    const renderer = createPortalRenderer(portal, { clock: () => NOW });
    await renderer.renderPage('/', { user: visitors[5] });
    visits = 0;
    await renderer.renderPage('/', { user: visitors[5] });
    return { visits, records: portal.records.length };
  };
  const few = await visitsPerRender(10);
  const many = await visitsPerRender(300);
  assert.equal(many.visits, few.visits);
  assert.ok(many.visits < many.records, `${many.visits} visits of ${many.records} records`);
});

test('a rule, role or page changed in the loaded portal decides the next answer', () => {
  const portal = {
    pages: [
      { id: 'home', url: '/', parentId: null, metadata: {} },
      { id: 'team', url: '/team/', parentId: 'home', metadata: {} },
    ],
    records: [{ kind: 'webrole', id: 'member', name: 'Member' }],
  };
  const rule = {
    kind: 'webpageaccesscontrolrule',
    id: 'members-only',
    adx_webpageid: 'home',
    adx_right: 2,
    adx_webpageaccesscontrolrule_webrole: ['member'],
  };
  const member = { id: 'c1', roles: ['Member'] };
  const allowed = (from, identity) => pageAccess(from, '/team/', identity).allowed;
  assert.equal(allowed(portal, null), true);
  // Added, replaced and removed in place: the array stays the same object.
  portal.records.push(rule);
  assert.deepEqual([allowed(portal, null), allowed(portal, member)], [false, true]);
  portal.records[0] = { ...portal.records[0], statecode: 1 };
  assert.equal(allowed(portal, member), false);
  portal.records[0] = { kind: 'webrole', id: 'member', name: 'Member' };
  portal.records[1] = { ...rule, adx_statecode: 1 };
  assert.equal(allowed(portal, null), true);
  portal.records[1] = rule;
  assert.equal(allowed(portal, null), false);
  // A page moved out of the restricted branch: its record is replaced in the same array.
  portal.pages[1] = { ...portal.pages[1], parentId: null };
  assert.equal(allowed(portal, null), true);
  portal.pages[1] = { ...portal.pages[1], parentId: 'home' };
  assert.equal(allowed(portal, null), false);
  // A partly replaced portal shares its other arrays with the one before; each answers from its own.
  const reloaded = { ...portal, records: portal.records.filter((record) => record !== rule) };
  assert.deepEqual([allowed(reloaded, null), allowed(portal, null)], [true, false]);
  const overridden = applyPortalOverrides(portal, { accessRules: { 'members-only': null } });
  assert.deepEqual([allowed(overridden, null), allowed(portal, null)], [true, false]);
});

async function memberSite(t) {
  const dir = await makeFixtureDirectory(t, 'page-access-index-');
  await writeFixtureFiles(dir, {
    'website.yml': 'adx_websiteid: site\nadx_name: Contoso',
    'webrole.yml': '- adx_webroleid: member\n  adx_name: Member\n- adx_webroleid: partner\n  adx_name: Partner',
    'webpagerule.yml': [
      '- adx_webpageaccesscontrolruleid: members-only',
      '  adx_name: Members only',
      '  adx_right: 2',
      '  adx_scope: 1',
      '  adx_webpageid: team',
      '  adx_webpageaccesscontrolrule_webrole:',
      '  - member',
    ].join('\n'),
    'Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    'Home.webpage.copy.html': '<ul id="pages">{% for p in page.children %}{{ p.title }};{% endfor %}</ul>',
    'Team.webpage.yml':
      'adx_webpageid: team\nadx_name: Team\nadx_title: Team\nadx_partialurl: team\nadx_parentpageid: home',
  });
  const initialState = {
    version: 1,
    mappings: { contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' } },
    tables: { contact: [{ contactid: 'ada', fullname: 'Ada Local', statecode: 0 }] },
    simulator: {
      mode: 'local',
      pageMode: 'local',
      identity: { roles: [] },
      endpoints: [],
      contactRoles: [{ contactId: 'ada', roleId: 'member' }],
    },
  };
  return { dir, sim: await startLocalSimulator(t, dir, initialState) };
}

test('navigation follows a visitor, role, override and source change on the next request', async (t) => {
  const { dir, sim } = await memberSite(t);
  const { csrf } = await fetch(`${sim.adminOrigin}/_sim/api/state?summary=1`).then((response) => response.json());
  const admin = async (method, route, body) => {
    const response = await fetch(`${sim.adminOrigin}/_sim/api/${route}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-sim-csrf': csrf },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, await response.text());
  };
  const listed = async (cookie = '') => {
    const response = await fetch(`${sim.url}/`, { headers: { cookie } });
    return /<ul id="pages">(.*?)<\/ul>/s.exec(await response.text())[1];
  };
  const { cookieHeader: ada } = sim.signIn('ada');
  assert.deepEqual([await listed(), await listed(ada), await listed()], ['', 'Team;', '']);
  await admin('PATCH', 'config', { contactRoles: [{ contactId: 'ada', roleId: 'partner' }] });
  assert.equal(await listed(ada), '');
  await admin('PATCH', 'config', { portalOverrides: { accessRules: { 'members-only': null } } });
  assert.deepEqual([await listed(), await listed(ada)], ['Team;', 'Team;']);
  await admin('PATCH', 'config', { portalOverrides: {} });
  assert.deepEqual([await listed(), await listed(ada)], ['', '']);
  const file = path.join(dir, 'webpagerule.yml');
  await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace('- member', '- partner'));
  await admin('POST', 'reload', {});
  assert.deepEqual([await listed(), await listed(ada)], ['', 'Team;']);
});
