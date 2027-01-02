// @test-kind unproven: how Mirage answers today for notes behind two joined tables without a permission. The replay cases portal-dataverse-query/upstream-deeper-joins (enhanced data model) prove that a Parent permission with the visitor's web role, below another table, hides the notes that the listed table or one under a Global permission joins. Open question: on one hosted site of the standard data model (2026-12-31, one read, not signed in) the joined note columns were filled although the visitor's web role has a Parent permission on notes below a Global one on another table; which part of that setup opens the join was not recorded
import test from 'node:test';
import assert from 'node:assert/strict';
import { lookupTable as table, startPortalSite } from './portal-webapi-site-fixture.mjs';

const id = (number) => `40000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const text = { dataverseType: 'nvarchar' };
const mappings = {
  x_entry: table('x_entry', { x_book: 'x_book' }),
  x_book: table('x_book'),
  x_chapter: table('x_chapter', { x_book: 'x_book' }),
  adx_portalcomment: table('adx_portalcomment', {}, 'activityid'),
  annotation: {
    entitySet: 'annotations',
    idColumn: 'annotationid',
    nameColumn: 'subject',
    fields: { subject: text, objectid: { dataverseType: 'lookup', targets: ['x_chapter', 'adx_portalcomment'] } },
    relationships: {
      objectid_x_chapter: { entity: 'x_chapter', from: 'objectid', to: 'x_chapterid', many: false },
      objectid_adx_portalcomment: { entity: 'adx_portalcomment', from: 'objectid', to: 'activityid', many: false },
    },
  },
};
const refers = (logical_name, number) => ({ id: id(number), logical_name });
const tables = {
  x_entry: [{ x_entryid: id(1), x_name: 'Entry', x_book: refers('x_book', 2) }],
  x_book: [{ x_bookid: id(2), x_name: 'Book' }],
  x_chapter: [{ x_chapterid: id(3), x_name: 'Chapter', x_book: refers('x_book', 2) }],
  adx_portalcomment: [{ activityid: id(4), x_name: 'Comment' }],
  annotation: [
    { annotationid: id(5), subject: 'on chapter', objectid: refers('x_chapter', 3) },
    { annotationid: id(6), subject: 'on comment', objectid: refers('adx_portalcomment', 4) },
  ],
};
const TEMPLATE = `{% fetchxml q %}<fetch><entity name="x_entry"><attribute name="x_name"/>
<link-entity name="x_book" from="x_bookid" to="x_book" link-type="inner" alias="b">
<link-entity name="x_chapter" from="x_book" to="x_bookid" link-type="inner" alias="c"><attribute name="x_name"/>
<link-entity name="annotation" from="objectid" to="x_chapterid" link-type="outer" alias="n"><attribute name="subject"/></link-entity>
</link-entity></link-entity></entity></fetch>{% endfetchxml %}
[{% for r in q.results.entities %}{{ r['c.x_name'] }}: {{ r['n.subject'] | default: '-' }}{% endfor %}]`;
const [ANONYMOUS, EDITORS] = ['anonymous', 'editors'];
const GLOBAL = 756150000;
const PARENT = 756150003;
const permission = (key, entity, scope, roles, extra = {}) => ({
  [`${key}.tablepermission.yml`]: JSON.stringify({
    adx_entitypermissionid: key,
    adx_entityname: key,
    adx_entitylogicalname: entity,
    adx_scope: scope,
    adx_read: true,
    adx_entitypermission_webrole: roles,
    ...extra,
  }),
});
/** A Parent permission on notes without a web role of its own, below a Global one on comments. */
const noteBelowComment = (roles) => ({
  ...permission('comment', 'adx_portalcomment', GLOBAL, roles),
  ...permission('note', 'annotation', PARENT, [], {
    adx_parententitypermission: 'comment',
    adx_parentrelationship: 'adx_portalcomment_Annotations',
  }),
});

/** The same with a relationship that Mirage knows, and with the web role on the permission itself. */
const KNOWN_NOTE = [
  { id: 'comment', entity: 'adx_portalcomment', scope: 'global' },
  {
    id: 'note',
    entity: 'annotation',
    scope: 'parent',
    parentPermissionId: 'comment',
    relationship: { entity: 'adx_portalcomment', from: 'objectid', to: 'activityid' },
  },
].map((rule) => ({ ...rule, roles: ['Anonymous Users'], operations: ['read'] }));

async function joined(t, permissions, observed, known = []) {
  const { url } = await startPortalSite(t, {
    name: 'note-join',
    observed,
    files: {
      'webrole.yml': `- adx_webroleid: ${ANONYMOUS}\n  adx_name: Anonymous Users\n  adx_anonymoususersrole: true\n- adx_webroleid: ${EDITORS}\n  adx_name: Editors`,
      'home.webpage.yml':
        'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: t',
      'home.pagetemplate.yml': 'adx_pagetemplateid: t\nadx_webtemplateid: w\nadx_usewebsiteheaderandfooter: false',
      'home.webtemplate.yml': 'adx_webtemplateid: w\nadx_name: Entries',
      'home.webtemplate.source.html': TEMPLATE,
      ...permission('entry', 'x_entry', GLOBAL, [ANONYMOUS]),
      ...permissions,
    },
    initial: {
      version: 1,
      settings: { permissionMode: 'enforce' },
      permissions: structuredClone(known),
      mappings,
      tables,
      simulator: {
        mode: 'local',
        pageMode: 'local',
        permissionSource: 'combined',
        identityScope: 'configured',
        live: {},
        endpoints: [],
      },
    },
  });
  const [, rows] = /\[([^\]]*)\]/.exec(await (await fetch(url)).text());
  const { diagnostics } = await (await fetch(`${url}/_sim/api/diagnostics`)).json();
  return [
    rows,
    diagnostics.some(({ code, table: name }) => code === 'PERMISSION_JOIN_NOT_RECORDED' && name === 'annotation'),
  ];
}

test('a Parent permission of the visitor on notes, below another table, filters the joined notes', async (t) => {
  for (const observed of [null, { tablePermissionQueryPipeline: 'native-classic', evidence: 'invented test site' }]) {
    assert.deepEqual(await joined(t, {}, observed), ['Chapter: on chapter', false]);
    assert.deepEqual(await joined(t, noteBelowComment([EDITORS]), observed), ['Chapter: on chapter', false]);
    // The open question: the hosted site showed the note here. The export of this fixture does not define the relationship,
    // so Mirage closes the join and the finding names the table; with a known one the permission filters the notes.
    assert.deepEqual(await joined(t, noteBelowComment([ANONYMOUS]), observed), ['Chapter: -', true]);
    assert.deepEqual(await joined(t, {}, observed, KNOWN_NOTE), ['Chapter: -', false]);
  }
});
