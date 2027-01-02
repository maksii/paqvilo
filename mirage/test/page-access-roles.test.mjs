// @test-kind observation: on an enhanced site a signed-in visitor with the role got 403 from a page with a Restrict Read rule without the key, with an empty list and with a linked component only, and 200 once the key had the role (two recordings of 2027-01-01, rec-privilege-depth-and-links)
import test from 'node:test';
import assert from 'node:assert/strict';
import { pageAccess } from '../lib/page-access.mjs';

test('a page rule gives its right to the web roles in its content and to nobody without them', () => {
  const reader = { id: 'person', roles: ['Reader'] };
  const statusOf = (fields, right = 2) => {
    const rule = { kind: 'webpageaccesscontrolrule', id: 'own', webpageid: 'child', scope: 1, right, ...fields };
    const portal = {
      format: 'enhanced',
      pages: [
        { id: 'home', url: '/', parentId: null },
        { id: 'child', url: '/child/', parentId: 'home' },
      ],
      records: [{ kind: 'webrole', id: 'reader', name: 'Reader' }, rule],
    };
    return pageAccess(portal, '/child/', reader);
  };
  const linked = { powerpagecomponent_powerpagecomponent: [{ id: 'reader' }] };
  for (const fields of [{}, linked, { adx_webpageaccesscontrolrule_webrole: [] }]) {
    const { status, diagnostics } = statusOf(fields);
    assert.equal(status, 403);
    assert.match(diagnostics[0].message, /names no web role/);
    assert.notEqual(statusOf(fields, 1).reason, 'grant-change');
  }
  assert.equal(statusOf({ adx_webpageaccesscontrolrule_webrole: ['reader'] }).status, 200);
});

// @test-kind observation: recorded 2027-01-01 and 02, two runs on a hosted enhanced Bootstrap 5 site with a visitor who is not an administrator, each with three states of website access: a Restrict Read rule without roles lets nobody in and changes nothing that another rule of the page decides
test('a rule without roles changes nothing that another rule of an enhanced page decides', () => {
  const statusOf = (rules, { roles = ['Reader'], format = 'enhanced', access = [] } = {}) =>
    pageAccess(
      {
        format,
        pages: [
          { id: 'home', url: '/', parentId: null },
          { id: 'child', url: '/child/', parentId: 'home' },
        ],
        records: [
          { kind: 'webrole', id: 'reader', name: 'Reader' },
          { kind: 'webrole', id: 'keeper', name: 'Keeper' },
          ...rules.map((role, index) => ({
            kind: 'webpageaccesscontrolrule',
            id: `rule-${index}`,
            webpageid: 'child',
            scope: 1,
            right: 2,
            adx_webpageaccesscontrolrule_webrole: role ? [role] : [],
          })),
          ...access,
        ],
      },
      '/child/',
      { id: 'person', roles },
    ).status;
  // Website access decides who sees a draft page, not who passes a rule.
  const preview = { kind: 'websiteaccess', id: 'access', adx_previewunpublishedentities: true };
  const states = [[], [preview], [{ ...preview, adx_websiteaccess_webrole: ['reader'] }]];
  for (const access of states) {
    assert.equal(statusOf([], { access }), 200);
    assert.equal(statusOf([null], { access }), 403);
    assert.equal(statusOf(['reader'], { access }), 200);
    assert.equal(statusOf(['keeper'], { access }), 403);
    assert.equal(statusOf([null, 'reader'], { access }), 200);
    assert.equal(statusOf(['reader', null], { access }), 200);
    assert.equal(statusOf([null, 'keeper'], { access }), 403);
    assert.equal(statusOf(['reader', 'keeper'], { access }), 200);
  }
});

// @test-kind unproven: on a hosted standard site only an administrator was recorded with such rules, so the closed page of another visitor is a local model
test('a rule without roles closes the page of a standard site also beside another rule', () => {
  const rule = (id, roles) => ({
    kind: 'webpageaccesscontrolrule',
    id,
    webpageid: 'child',
    scope: 1,
    right: 2,
    adx_webpageaccesscontrolrule_webrole: roles,
  });
  const portal = {
    format: 'standard',
    pages: [
      { id: 'home', url: '/', parentId: null },
      { id: 'child', url: '/child/', parentId: 'home' },
    ],
    records: [{ kind: 'webrole', id: 'reader', name: 'Reader' }, rule('none', []), rule('own', ['reader'])],
  };
  assert.equal(pageAccess(portal, '/child/', { id: 'person', roles: ['Reader'] }).status, 403);
});

// @test-kind security+unproven: a rule whose right or scope cannot be read may restrict more than is known, so it keeps its page closed also beside a rule that the visitor passes
test('an unreadable rule keeps its page closed beside another rule', () => {
  const portal = {
    format: 'enhanced',
    pages: [
      { id: 'home', url: '/', parentId: null },
      { id: 'child', url: '/child/', parentId: 'home' },
    ],
    records: [
      { kind: 'webrole', id: 'reader', name: 'Reader' },
      ...[2, 9].map((right) => ({
        kind: 'webpageaccesscontrolrule',
        id: `rule-${right}`,
        webpageid: 'child',
        scope: 1,
        right,
        adx_webpageaccesscontrolrule_webrole: ['reader'],
      })),
    ],
  };
  assert.equal(pageAccess(portal, '/child/', { id: 'person', roles: ['Reader'] }).status, 403);
});
