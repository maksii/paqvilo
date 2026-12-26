// @test-kind observation+security: recorded on a hosted Power Pages site, 2026-12-24, two agreeing runs: which right marks an {% editable %} wrapper and sets page.editable, and the bytes of the wrappers
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPortalRenderer } from '../lib/liquid.mjs';

const id = (n) => `60000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ENGLISH = id(1);
const ROLES = { snippets: id(2), pages: id(3), preview: id(4), all: id(5) };
const website = (role, rights) => ({ id: `access-${role}`, roleIds: [ROLES[role]], ...rights });

/** Prints F for false, T for a true value and N for nothing. */
const flag = (name) => `{% if ${name} == false %}F{% elsif ${name} %}T{% else %}N{% endif %}`;
const SOURCE = [
  "{% editable snippets 'x plain' type: 'html' %}",
  "{% editable snippets 'x missing' type: 'text', default: 'd' %}",
  "{% editable page 'adx_copy' type: 'html' %}",
  "{% editable page 'adx_title' type: 'text' %}",
  '{{ page.editable }}',
  '[{{ snippets.editable }}]',
  `${flag('snippets.editable')}${flag('page.editable')}`,
].join('\n');

const page = (name, url, parentId) => ({
  id: name,
  name,
  title: 'x title',
  html: 'copy text',
  parentId,
  url,
  pageTemplateId: 'layout',
  metadata: {},
});
const portal = () => ({
  format: 'standard',
  website: { id: 'invented-site' },
  settings: {},
  snippets: { 'x plain': 'plain text' },
  records: [
    ...Object.entries(ROLES).map(([name, role]) => ({ kind: 'webrole', id: role, name, metadata: {} })),
    { kind: 'contentsnippet', id: id(6), name: 'x plain', adx_contentsnippetlanguageid: ENGLISH },
    {
      kind: 'webpageaccesscontrolrule',
      id: id(7),
      adx_webpageid: 'granted',
      adx_right: 1,
      adx_scope: 1,
      adx_webpageaccesscontrolrule_webrole: [ROLES.pages],
    },
  ],
  websiteLanguages: [{ id: ENGLISH, code: 'en-US', displayName: 'English', isDefault: true }],
  websiteAccess: [
    website('snippets', { manageContentSnippets: true }),
    website('preview', { previewUnpublishedEntities: true }),
    website('all', {
      manageContentSnippets: true,
      manageSiteMarkers: true,
      manageWebLinkSets: true,
      previewUnpublishedEntities: true,
    }),
  ],
  publishingStates: [],
  webFiles: [],
  weblinks: {},
  weblinkSets: [],
  sitemarkers: {},
  pages: [
    page('home', '/', null),
    page('granted', '/granted/', 'home'),
    page('below', '/granted/below/', 'granted'),
    page('other', '/other/', 'home'),
  ],
  pageTemplates: [
    { id: 'layout', name: 'Layout', webTemplateId: 'body', metadata: { adx_usewebsiteheaderandfooter: false } },
  ],
  templates: { body: { id: 'body', name: 'Body', source: `<x-part>${SOURCE}</x-part>`, metadata: {} } },
});

const wrapper = (type, attributes, text) =>
  `<div class="xrm-editable-${type}&#32;xrm-attribute"${attributes}><div class="xrm-attribute-value">${text}</div></div>`;
const EDITS = ' data-encoded="false" data-liquid="true"';
const LANGUAGE = ' data-languageContext="English"';
const snippets = (edits) => [
  wrapper('html', edits ? ` data-encoded="false"${LANGUAGE} data-liquid="true"` : LANGUAGE, 'plain text'),
  wrapper('text', edits ? ` data-default="d" data-encoded="false"${LANGUAGE} data-liquid="true"` : '', 'd'),
];
const copy = (edits) => [
  wrapper('html', edits ? EDITS : '', 'copy text'),
  wrapper('text', edits ? EDITS : '', 'x title'),
  String(edits),
];

// [the roles of the visitor, edits snippets, edits the page with the rule and the page below it]
const STATES = [
  [[], false, false],
  [['snippets'], true, false],
  [['pages'], false, true],
  [['preview'], false, false],
  [['snippets', 'pages'], true, true],
  [['all'], true, false],
  [['all', 'pages'], true, true],
];
for (const [roles, editsSnippets, editsPages] of STATES)
  test(`wrappers and flags of a visitor with the rights: ${roles.join(', ') || 'none'}`, async () => {
    const renderer = createPortalRenderer(portal());
    const user = { id: id(9), contactId: id(9), roles };
    for (const url of ['/granted/', '/granted/below/', '/other/']) {
      const { html } = await renderer.renderPage(url, { user });
      const lines = /<x-part>([\s\S]*)<\/x-part>/.exec(html)[1].split('\n');
      const edits = editsPages && url !== '/other/';
      assert.deepEqual(lines, [...snippets(editsSnippets), ...copy(edits), '[]', edits ? 'NT' : 'NF'], url);
    }
  });
