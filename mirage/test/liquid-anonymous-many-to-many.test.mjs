// @test-kind contract: the default pipeline gives the visitor the rows that the replay cases portal-dataverse-query/upstream-anonymous-joins, upstream-deeper-joins and upstream-scoped-first-joins record for native-classic, and the findings name the joined tables
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { lookupTable } from './portal-webapi-site-fixture.mjs';

const id = (tail) => `20000000-0000-4000-8000-0000000000${tail}`;
const [ME, OTHER] = [id('01'), id('02')];
const [FIRM, OTHER_FIRM] = [id('05'), id('06')];
const BOTH = ['Anonymous Users', 'Authenticated Users'];
const PIPELINES = { default: {}, 'native-classic': { tablePermissionQueryPipeline: 'native-classic' } };
const KEYS = ['N1', 'N2', 'N3', 'N4', 'T1', 'T2', 'T3', 'K1', 'K2', 'K3', 'P1', 'P2', 'A1', 'A2', 'A3', 'A4', 'A5'];
const key = (name) => id(String(KEYS.indexOf(name) + 10));

const text = { dataverseType: 'nvarchar' };
const table = (name, lookups) => ({ logicalName: name, ...lookupTable(name, lookups) });
/** `declared`: whether the metadata names the many-to-many relationship, or only the intersect table is known. */
const mappings = (declared) => {
  const found = {
    contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname', fields: { fullname: text } },
    x_area: table('x_area', { x_notice: 'x_notice', x_tag: 'x_tag' }),
    account: { entitySet: 'accounts', idColumn: 'accountid', nameColumn: 'name', fields: { name: text } },
    x_notice: table('x_notice', { x_tag: 'x_tag', x_person: 'contact' }),
    x_tag: table('x_tag', { x_person: 'contact', x_account: 'account' }),
    x_topic: table('x_topic', { x_person: 'contact' }),
    x_part: table('x_part', { x_notice: 'x_notice' }),
    x_notice_topic: {
      entitySet: 'x_notice_topicset',
      idColumn: 'x_notice_topicid',
      intersect: true,
      fields: { x_noticeid: text, x_topicid: text },
    },
    x_notice_role: {
      entitySet: 'x_notice_roleset',
      idColumn: 'x_notice_roleid',
      intersect: true,
      fields: { x_noticeid: text, adx_webroleid: text },
    },
  };
  if (declared)
    found.x_notice.relationships.x_topics = {
      entity: 'x_topic',
      from: 'x_noticeid',
      to: 'x_topicid',
      many: true,
      intersect: { entity: 'x_notice_topic', from: 'x_noticeid', to: 'x_topicid' },
    };
  return found;
};
const row = (entity, name, lookups = {}) => ({
  [`${entity}id`]: key(name),
  x_name: name,
  ...Object.fromEntries(
    Object.entries(lookups)
      .filter(([, value]) => value)
      .map(([column, value]) => [column, value.logical_name ? value : { id: key(value), logical_name: column }]),
  ),
});
// The first row of each table is the contact's, the second another contact's. The third notice has no tag and no topic, and
// the fifth area no notice.
const person = (contactid) => contactid && { id: contactid, logical_name: 'contact' };
const firm = (accountid) => accountid && { id: accountid, logical_name: 'account' };
const TABLES = {
  account: [FIRM, OTHER_FIRM].map((accountid) => ({ accountid, name: 'Firm' })),
  contact: [ME, OTHER].map((contactid) => ({
    contactid,
    fullname: 'Person',
    statecode: 0,
    ...(contactid === ME && { parentcustomerid: firm(FIRM) }),
  })),
  x_tag: [[ME, FIRM], [OTHER, OTHER_FIRM], []].map(([contact, account], at) =>
    row('x_tag', `T${at + 1}`, { x_person: person(contact), x_account: firm(account) }),
  ),
  x_topic: [ME, OTHER, null].map((x_person, at) => row('x_topic', `K${at + 1}`, { x_person: person(x_person) })),
  x_notice: [
    row('x_notice', 'N1', { x_tag: 'T1', x_person: person(ME) }),
    row('x_notice', 'N2', { x_tag: 'T2', x_person: person(OTHER) }),
    row('x_notice', 'N3', { x_person: person(ME) }),
    row('x_notice', 'N4', { x_tag: 'T3' }),
  ],
  x_part: [row('x_part', 'P1', { x_notice: 'N1' }), row('x_part', 'P2', { x_notice: 'N2' })],
  x_area: [1, 2, 3, 4, 5].map((at) =>
    row('x_area', `A${at}`, { x_notice: at < 5 && `N${at}`, x_tag: [null, 'T1', 'T2', null, 'T3'][at] }),
  ),
  x_notice_topic: [
    ['N1', 'K1'],
    ['N2', 'K1'],
    ['N2', 'K2'],
    ['N4', 'K3'],
  ].map(([notice, topic], at) => ({ x_notice_topicid: id(`5${at}`), x_noticeid: key(notice), x_topicid: key(topic) })),
  x_notice_role: [{ x_notice_roleid: id('60'), x_noticeid: key('N2'), adx_webroleid: id('04') }],
};

const NAME = '<attribute name="x_name"/>';
const link = (name, from, to, type, alias, inner) =>
  `<link-entity name="${name}" from="${from}" to="${to}" link-type="${type}" alias="${alias}">${inner}</link-entity>`;
const fetchOf = (root, joins) =>
  `<fetch><entity name="${root}">${NAME}<order attribute="x_name"/>${joins}</entity></fetch>`;
const notice = (type, inner) => link('x_notice', 'x_noticeid', 'x_notice', type, 'n', NAME + inner);
const tag = (type) => link('x_tag', 'x_tagid', 'x_tag', type, 'b', NAME);
const part = (type, inner = '') => link('x_part', 'x_notice', 'x_noticeid', type, 'b', NAME + inner);
const topic = (type, far = type, { own = '', behind = '' } = {}) =>
  link(
    'x_notice_topic',
    'x_noticeid',
    'x_noticeid',
    type,
    'e',
    own + link('x_topic', 'x_topicid', 'x_topicid', far, 'b', NAME + behind),
  );
/** The set that a query reads through the portal Web API. */
const setOf = (xml) => `${/<entity name="(\w+)"/.exec(xml)[1]}s`;
/** The recorded queries. */
const QUERIES = {
  'outer lookup of the first table': fetchOf('x_area', tag('outer')),
  'inner lookup of the first table': fetchOf('x_area', tag('inner')),
  'outer lookup in an inner join': fetchOf('x_area', notice('inner', tag('outer'))),
  'inner lookup in an inner join': fetchOf('x_area', notice('inner', tag('inner'))),
  'outer lookup in an outer join': fetchOf('x_area', notice('outer', tag('outer'))),
  'outer child rows in an inner join': fetchOf('x_area', notice('inner', part('outer'))),
  'outer pair in an inner join': fetchOf('x_area', notice('inner', topic('outer'))),
  'inner pair in an inner join': fetchOf('x_area', notice('inner', topic('inner'))),
  'outer pair in an outer join': fetchOf('x_area', notice('outer', topic('outer'))),
  'outer pair with its own column': fetchOf(
    'x_area',
    notice('inner', topic('outer', 'outer', { own: '<attribute name="x_topicid"/>' })),
  ),
  'outer pair of the listed table': fetchOf('x_notice', topic('outer')),
  'inner pair of the listed table': fetchOf('x_notice', topic('inner')),
};
/** Forms that were recorded later, behind a joined table under a Global permission. */
const IN_JOINS = {
  // pair_iio, pair_oii, lookup_oi, child_ii and child_oo of the family joins-deep
  'mixed pair in a join': fetchOf('x_area', notice('inner', topic('inner', 'outer'))),
  'inner pair in an outer join': fetchOf('x_area', notice('outer', topic('inner'))),
  'inner lookup in an outer join': fetchOf('x_area', notice('outer', tag('inner'))),
  'inner child rows': fetchOf('x_area', notice('inner', part('inner'))),
  'outer child rows in an outer join': fetchOf('x_area', notice('outer', part('outer'))),
};
const PERSON = link('contact', 'contactid', 'x_person', 'outer', 'c', '<attribute name="fullname"/>');
// itemnear:rootpairlookup_ooo of upstream-scoped-first-joins
const BEHIND_PAIR = { 'join behind a pair': fetchOf('x_notice', topic('outer', 'outer', { behind: PERSON })) };
const TAGS = 'A1 N1 T1;A2 N2 T2;A3 N3 -;A4 N4 T3;';
const TOPICS = 'A1 N1 K1;A2 N2 K1;A2 N2 K2;A3 N3 -;A4 N4 K3;';
/** What they show without a permission of the visitor on the tag, the topic, the part and the pair. */
const OPEN = {
  'outer lookup of the first table': 'A1 - T1;A2 - T2;A3 - -;A4 - T3;A5 - -;',
  'inner lookup of the first table': 'A1 - T1;A2 - T2;A4 - T3;',
  'outer lookup in an inner join': TAGS,
  'inner lookup in an inner join': 'A1 N1 T1;A2 N2 T2;A4 N4 T3;',
  'outer lookup in an outer join': `${TAGS}A5 - -;`,
  'outer child rows in an inner join': 'A1 N1 P1;A2 N2 P2;A3 N3 -;A4 N4 -;',
  'outer pair in an inner join': TOPICS,
  'inner pair in an inner join': 'A1 N1 K1;A2 N2 K1;A2 N2 K2;A4 N4 K3;',
  'outer pair in an outer join': `${TOPICS}A5 - -;`,
  'outer pair with its own column': TOPICS,
  'outer pair of the listed table': 'N1 - K1;N2 - K1;N2 - K2;N3 - -;N4 - K3;',
  'inner pair of the listed table': 'N1 - K1;N2 - K1;N2 - K2;N4 - K3;',
};
/** The same for a visitor whose own Contact permission on the tag and the topic gives no row. The pairs stay. */
const EMPTY_TOPICS = 'A1 N1 -;A2 N2 -;A2 N2 -;A3 N3 -;A4 N4 -;';
const GUARDED = {
  'outer lookup of the first table': 'A1 - -;A2 - -;A3 - -;A4 - -;A5 - -;',
  'inner lookup of the first table': '',
  'outer lookup in an inner join': 'A1 N1 -;A2 N2 -;A3 N3 -;A4 N4 -;',
  'inner lookup in an inner join': '',
  'outer lookup in an outer join': 'A1 N1 -;A2 N2 -;A3 N3 -;A4 N4 -;A5 - -;',
  'outer child rows in an inner join': OPEN['outer child rows in an inner join'],
  'outer pair in an inner join': EMPTY_TOPICS,
  'inner pair in an inner join': '',
  'outer pair in an outer join': `${EMPTY_TOPICS}A5 - -;`,
  'outer pair with its own column': EMPTY_TOPICS,
  'outer pair of the listed table': 'N1 - -;N2 - -;N2 - -;N3 - -;N4 - -;',
  'inner pair of the listed table': '',
};
/** The same for the contact who owns the first tag and the first topic. */
const OWN_TOPICS = 'A1 N1 K1;A2 N2 -;A2 N2 K1;A3 N3 -;A4 N4 -;';
const GUARDED_SIGNED_IN = {
  'outer lookup of the first table': 'A1 - T1;A2 - -;A3 - -;A4 - -;A5 - -;',
  'inner lookup of the first table': 'A1 - T1;',
  'outer lookup in an inner join': 'A1 N1 T1;A2 N2 -;A3 N3 -;A4 N4 -;',
  'inner lookup in an inner join': 'A1 N1 T1;',
  'outer lookup in an outer join': 'A1 N1 T1;A2 N2 -;A3 N3 -;A4 N4 -;A5 - -;',
  'outer child rows in an inner join': OPEN['outer child rows in an inner join'],
  'outer pair in an inner join': OWN_TOPICS,
  'inner pair in an inner join': 'A1 N1 K1;A2 N2 K1;',
  'outer pair in an outer join': `${OWN_TOPICS}A5 - -;`,
  'outer pair with its own column': OWN_TOPICS,
  'outer pair of the listed table': 'N1 - K1;N2 - -;N2 - K1;N3 - -;N4 - -;',
  'inner pair of the listed table': 'N1 - K1;N2 - K1;',
};

const grant = (entity, scope = 'global', extra = {}) => ({
  id: `${entity}-${scope}`,
  entity,
  roles: BOTH,
  operations: ['read'],
  scope,
  ...(scope === 'contact' && { field: 'x_person' }),
  ...(scope === 'account' && { field: 'x_account' }),
  ...extra,
});
const [AREA, NOTICE] = [grant('x_area'), grant('x_notice')];
const BELOW_TAG = grant('x_notice', 'parent', {
  parentPermissionId: 'x_tag-global',
  relationship: { entity: 'x_tag', from: 'x_tag', to: 'x_tagid' },
});
const GUARDS = Object.fromEntries(
  ['contact', 'account'].map((scope) => [scope, [grant('x_tag', scope), grant('x_topic', 'contact')]]),
);

/** A running site with one page for each query. */
async function site(
  t,
  permissions,
  { queries = QUERIES, observed = {}, declared = true, signedIn = false, enhanced = false, printed = 'b.x_name' } = {},
) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-anonymous-pairs-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const names = Object.keys(queries);
  const files = {
    'website.yml': 'adx_websiteid: 00000000-0000-4000-8000-000000000001\nadx_name: Contoso',
    'webrole.yml': `- adx_webroleid: ${id('03')}\n  adx_name: Anonymous Users\n  adx_anonymoususersrole: true\n- adx_webroleid: ${id('04')}\n  adx_name: Authenticated Users\n  adx_authenticatedusersrole: true`,
    'sitesetting.yml': Object.entries(mappings(declared))
      .map(
        ([name, { idColumn, fields }]) =>
          `- adx_name: Webapi/${name}/enabled\n  adx_value: 'true'\n- adx_name: Webapi/${name}/fields\n  adx_value: '${[idColumn, ...Object.keys(fields)].join(',')}'`,
      )
      .join('\n'),
    'home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: t0',
  };
  for (const [at, name] of names.entries()) {
    files[`p${at}.webpage.yml`] =
      `adx_webpageid: p${at}\nadx_name: P${at}\nadx_partialurl: p${at}\nadx_parentpageid: home\nadx_isroot: true\nadx_pagetemplateid: t${at}`;
    files[`p${at}.pagetemplate.yml`] =
      `adx_pagetemplateid: t${at}\nadx_webtemplateid: w${at}\nadx_usewebsiteheaderandfooter: false`;
    files[`p${at}.webtemplate.yml`] = `adx_webtemplateid: w${at}\nadx_name: P${at}`;
    files[`p${at}.webtemplate.source.html`] =
      `{% fetchxml q %}${queries[name]}{% endfetchxml %}[{% for r in q.results.entities %}{{ r.x_name }} {{ r['n.x_name'] | default: '-' }} {{ r['${printed}'] | default: '-' }};{% endfor %}]{{ q.permission_granted }}`;
  }
  // One row of each table through the entities object.
  files['w-entities.webtemplate.yml'] = 'adx_webtemplateid: we\nadx_name: Entities';
  files['w-entities.webtemplate.source.html'] = Object.entries({ x_tag: 'T1', x_topic: 'K1', x_part: 'P1' })
    .map(([entity, row]) => `${entity}<{{ entities.${entity}['${key(row)}'].x_name }}>`)
    .join('');
  files['w-entities.pagetemplate.yml'] =
    'adx_pagetemplateid: te\nadx_webtemplateid: we\nadx_usewebsiteheaderandfooter: false';
  files['entities.webpage.yml'] =
    'adx_webpageid: pe\nadx_name: Entities\nadx_partialurl: entities\nadx_parentpageid: home\nadx_isroot: true\nadx_pagetemplateid: te';
  for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(directory, name), content);
  const app = await createSimulator({
    sourceDir: directory,
    port: 0,
    watch: false,
    observed: { evidence: 'Invented site of the many-to-many joins', ...observed },
    initial: {
      version: 1,
      settings: { permissionMode: 'enforce' },
      permissions: structuredClone(permissions),
      mappings: mappings(declared),
      tables: structuredClone(TABLES),
    },
  });
  ownedFixture(t).add(() => app.close());
  if (enhanced) app.store.portalAuthorization = { ...app.store.portalAuthorization, customAccessEnabled: () => true };
  const headers = { cookie: signedIn ? app.signIn(ME, { roles: [] }).cookieHeader : '' };
  const answerOf = async (name) => (await fetch(`${app.url}/p${names.indexOf(name)}/`, { headers })).text();
  const read = async (name) => {
    const answer = await answerOf(name);
    const [, rows, granted] = /\[([^\]]*)\](true|false)/.exec(answer);
    // Rows of one area or notice have no fixed order.
    return {
      rows: rows
        .split(';')
        .toSorted()
        .join(';')
        .replace(/^;(.+)$/, '$1;'),
      granted,
    };
  };
  return {
    read,
    entity: async (table) => {
      const printed = await (await fetch(`${app.url}/entities/`, { headers })).text();
      return new RegExp(`${table}<([^>]*)>`).exec(printed)[1];
    },
    all: async () => Object.fromEntries(await Promise.all(names.map(async (name) => [name, (await read(name)).rows]))),
    api: async (route) => {
      const response = await fetch(`${app.url}/_api/${route}`, { headers });
      const body = await response.json();
      return [response.status, body.error?.code, body.value?.length];
    },
    told: async (code) => {
      const { diagnostics } = await (await fetch(`${app.url}/_sim/api/diagnostics`)).json();
      return [...new Set(diagnostics.filter((entry) => entry.code === code).map((entry) => entry.table))].toSorted();
    },
  };
}

// The rows and queries under native-classic, signed in and not, are the replay cases of
// portal-dataverse-query/upstream-anonymous-joins (recorded 2026-12-31, two runs). Here stands what they cannot express: the
// default pipeline, a relationship that the metadata does not declare, the findings, and what stays closed.
test('the default pipeline shows the rows that native-classic shows, also without a declared relationship', async (t) => {
  for (const declared of [true, false])
    for (const signedIn of [false, true]) {
      const open = await site(t, [AREA, NOTICE], { declared, signedIn });
      assert.deepEqual(await open.all(), OPEN, `${declared}, ${signedIn}`);
      for (const guards of Object.values(GUARDS)) {
        const guarded = await site(t, [AREA, NOTICE, ...guards], { declared, signedIn });
        assert.deepEqual(await guarded.all(), signedIn ? GUARDED_SIGNED_IN : GUARDED, `${declared}, ${signedIn}`);
      }
    }
});

test('without a sign-in the default pipeline shows them behind a table without a permission, and none behind an own Contact one', async (t) => {
  const behind = await site(t, [AREA]);
  const guarded = await site(t, [AREA, ...GUARDS.account]);
  const near = await site(t, [AREA, grant('x_notice', 'contact')]);
  for (const name of Object.keys(QUERIES)) {
    const ofListed = name.endsWith('of the listed table');
    assert.deepEqual(await behind.read(name), { rows: ofListed ? '' : OPEN[name], granted: String(!ofListed) }, name);
    assert.equal((await guarded.read(name)).rows, ofListed ? '' : GUARDED[name], name);
    let expected = '';
    if (name.endsWith('of the first table')) expected = OPEN[name];
    if (name.endsWith('in an outer join')) expected = 'A1 - -;A2 - -;A3 - -;A4 - -;A5 - -;';
    assert.equal((await near.read(name)).rows, expected, name);
  }
});

for (const [pipeline, observed] of Object.entries(PIPELINES)) {
  test(`the finding names each joined table that Liquid shows without a permission (${pipeline})`, async (t) => {
    const contact = grant('x_notice', 'contact');
    const ofNotice = Object.fromEntries(
      Object.entries(QUERIES).filter(([name]) => name.endsWith('of the listed table')),
    );
    for (const [permissions, queries, tables] of [
      // The pair needs no permission of its own; it is named where the query returns its column.
      [[AREA, NOTICE], QUERIES, ['x_notice_topic', 'x_part', 'x_tag', 'x_topic']],
      [[AREA, contact], QUERIES, ['x_notice_topic', 'x_part', 'x_tag', 'x_topic']],
      [[contact], ofNotice, ['x_topic']],
    ])
      for (const signedIn of [false, true]) {
        const page = await site(t, permissions, { queries, observed, signedIn });
        await page.all();
        assert.deepEqual(await page.told('PERMISSION_JOIN_NOT_RECORDED'), []);
        assert.deepEqual(await page.told('PERMISSION_JOIN_WITHOUT_READ'), tables);
      }
  });

  test(`a query of a listed table without a permission reports no join (${pipeline})`, async (t) => {
    const page = await site(t, [grant('x_topic', 'contact')], { observed });
    assert.equal((await page.read('outer pair of the listed table')).rows, '');
    for (const code of ['PERMISSION_JOIN_NOT_RECORDED', 'PERMISSION_JOIN_WITHOUT_READ'])
      assert.deepEqual(await page.told(code), []);
  });

  // @test-kind security: what Liquid shows without a permission, the portal Web API and the entities object keep closed; the refusals of the Web API are recorded in portal-dataverse-query/upstream-anonymous-joins
  test(`the portal Web API and entities open none of these tables (${pipeline})`, async (t) => {
    const near = grant('x_notice', 'contact');
    assert.equal(await (await site(t, [grant('x_tag')], { observed })).entity('x_tag'), 'T1');
    for (const permissions of [[AREA], [AREA, NOTICE], [AREA, near], [near], [NOTICE], [AREA, ...GUARDS.contact]])
      for (const signedIn of [false, true]) {
        const page = await site(t, permissions, { observed, signedIn });
        const held = new Set(permissions.map(({ entity }) => entity));
        for (const [name, xml] of Object.entries(QUERIES)) {
          const read = [...xml.matchAll(/<(?:link-)?entity name="(\w+)"/g)].map(([, table]) => table);
          if (read.every((table) => held.has(table) || table === 'x_notice_topic')) continue;
          const refused = await page.api(`${setOf(xml)}?fetchXml=${encodeURIComponent(xml)}`);
          assert.deepEqual(refused.slice(0, 2), [403, '90040120'], name);
        }
        for (const [set, table] of [
          ['x_tags', 'x_tag'],
          ['x_topics', 'x_topic'],
          ['x_parts', 'x_part'],
          ['x_notice_topicset', 'x_notice_topic'],
        ])
          if (!held.has(table)) {
            assert.deepEqual((await page.api(set)).slice(0, 2), [403, '90040120'], set);
            if (table !== 'x_notice_topic') assert.equal(await page.entity(table), '', table);
          }
      }
  });

  // @test-kind observation: read 2026-12-31 on a hosted Power Pages site with the standard data model, one run, not signed in: an outer pair to the web roles inside an inner lookup join to a table with a Global permission, no permission on the pair or the web roles
  test(`without a sign-in Liquid shows the web roles that a joined row is linked to (${pipeline})`, async (t) => {
    const roles = link(
      'x_notice_role',
      'x_noticeid',
      'x_noticeid',
      'outer',
      'e',
      link('adx_webrole', 'adx_webroleid', 'adx_webroleid', 'outer', 'b', '<attribute name="adx_name" alias="role"/>'),
    );
    const queries = { roles: fetchOf('x_area', notice('inner', roles)) };
    const page = await site(t, [AREA, NOTICE], { queries, observed, printed: 'role' });
    assert.equal((await page.read('roles')).rows, 'A1 N1 -;A2 N2 Authenticated Users;A3 N3 -;A4 N4 -;');
    const refused = await page.api(`x_areas?fetchXml=${encodeURIComponent(queries.roles)}`);
    assert.deepEqual(refused.slice(0, 2), [403, '90040120']);
  });

  // The recorded forms are the replay cases of portal-dataverse-query/upstream-deeper-joins, named beside each query.
  test(`without a sign-in the deeper and mixed forms show the joined rows behind a Global permission (${pipeline})`, async (t) => {
    const page = await site(t, [AREA, NOTICE], { queries: IN_JOINS, observed });
    assert.deepEqual(await page.all(), {
      'mixed pair in a join': OPEN['inner pair in an inner join'],
      'inner pair in an outer join': OPEN['inner pair in an inner join'],
      'inner lookup in an outer join': OPEN['inner lookup in an inner join'],
      'inner child rows': 'A1 N1 P1;A2 N2 P2;',
      'outer child rows in an outer join': `${OPEN['outer child rows in an inner join']}A5 - -;`,
    });
    assert.deepEqual(await page.told('PERMISSION_JOIN_NOT_RECORDED'), []);
    assert.deepEqual(await page.told('PERMISSION_JOIN_WITHOUT_READ'), ['x_part', 'x_tag', 'x_topic']);
  });

  // @test-kind security+observation: recorded 2027-01-01 on a Power Pages site, two runs, not signed in: Global Read on the listed table, an outer many-to-many join and an outer lookup behind it without a permission; replay case itemnear:rootpairlookup_ooo of portal-dataverse-query/upstream-scoped-first-joins
  test(`without a sign-in a lookup behind the pair of the listed table shows the joined rows (${pipeline})`, async (t) => {
    const page = await site(t, [NOTICE], { queries: BEHIND_PAIR, observed, printed: 'c.fullname' });
    // The third topic names no person, and the third notice has no topic.
    assert.equal((await page.read('join behind a pair')).rows, 'N1 - Person;N2 - Person;N2 - Person;N3 - -;N4 - -;');
    assert.deepEqual(await page.told('PERMISSION_JOIN_NOT_RECORDED'), []);
    assert.deepEqual(await page.told('PERMISSION_JOIN_WITHOUT_READ'), ['contact', 'x_topic']);
  });

  // @test-kind security+observation: recorded 2027-01-01 on a Power Pages site, two runs, not signed in: a scoped permission on the first joined table filters that link only; replay cases pair_iio, pair_oii, lookup_oi, child_ii, child_oo and pair_ooo of nearcontact and nearparent, and the lookup and child ones of nearaccount, in portal-dataverse-query/upstream-scoped-first-joins
  test(`without a sign-in a permission on the first joined table filters that link only (${pipeline})`, async (t) => {
    const empty = 'A1 - -;A2 - -;A3 - -;A4 - -;A5 - -;';
    const closed = Object.fromEntries(Object.keys(IN_JOINS).map((name) => [name, '']));
    closed['outer child rows in an outer join'] = empty;
    const ofAccount = Object.entries(IN_JOINS).filter(([name]) => !name.includes('pair'));
    const outerPair = { 'outer pair in an outer join': QUERIES['outer pair in an outer join'] };
    for (const [permissions, queries, expected, tables] of [
      [[AREA, grant('x_notice', 'contact')], IN_JOINS, closed, ['x_part', 'x_tag', 'x_topic']],
      [
        [AREA, grant('x_notice', 'account', { field: 'x_person' })],
        Object.fromEntries(ofAccount),
        Object.fromEntries(ofAccount.map(([name]) => [name, closed[name]])),
        ['x_part', 'x_tag'],
      ],
      [
        // The third notice names no tag, so its Parent permission hides it.
        [AREA, grant('x_tag'), BELOW_TAG],
        { ...IN_JOINS, ...outerPair },
        {
          'mixed pair in a join': 'A1 N1 K1;A2 N2 K1;A2 N2 K2;A4 N4 K3;',
          'inner pair in an outer join': 'A1 N1 K1;A2 N2 K1;A2 N2 K2;A4 N4 K3;',
          'inner lookup in an outer join': 'A1 N1 T1;A2 N2 T2;A4 N4 T3;',
          'inner child rows': 'A1 N1 P1;A2 N2 P2;',
          'outer child rows in an outer join': 'A1 N1 P1;A2 N2 P2;A3 - -;A4 N4 -;A5 - -;',
          'outer pair in an outer join': 'A1 N1 K1;A2 N2 K1;A2 N2 K2;A3 - -;A4 N4 K3;A5 - -;',
        },
        ['x_part', 'x_topic'],
      ],
    ]) {
      const page = await site(t, permissions, { queries, observed });
      assert.deepEqual(await page.all(), expected);
      assert.deepEqual(await page.told('PERMISSION_JOIN_NOT_RECORDED'), []);
      assert.deepEqual(await page.told('PERMISSION_JOIN_WITHOUT_READ'), tables);
    }
  });

  // @test-kind security+observation: recorded 2027-01-01 on a Power Pages site without enhanced authorization, two runs, not signed in: a Self permission on contacts that the listed table joins by a lookup adds no condition, in Liquid and the portal Web API (replay cases nearself:lookup_oo and lookup_ii of portal-dataverse-query/upstream-scoped-first-joins); child rows behind the contact are open in Liquid and refused by the Web API (upstream-evidence.md)
  test(`without a sign-in a Self permission does not filter joined contacts (${pipeline})`, async (t) => {
    const person = (type, behind) =>
      fetchOf('x_notice', link('contact', 'contactid', 'x_person', type, 'n', `<attribute name="fullname"/>${behind}`));
    const company = (type) => link('account', 'accountid', 'parentcustomerid', type, 'c', '<attribute name="name"/>');
    const tags = (type) => link('x_tag', 'x_person', 'contactid', type, 'b', NAME);
    const queries = {
      company: person('outer', company('outer')),
      inner: person('inner', company('outer')),
      tags: person('outer', tags('outer')),
      'inner tags': person('inner', tags('inner')),
    };
    const SELF = grant('contact', 'self');
    const page = await site(t, [NOTICE, SELF, grant('account')], { queries, observed, printed: 'n.fullname' });
    const everyone = 'N1 - Person;N2 - Person;N3 - Person;N4 - -;';
    const people = 'N1 - Person;N2 - Person;N3 - Person;';
    assert.deepEqual(await page.all(), { company: everyone, inner: people, tags: everyone, 'inner tags': people });
    assert.deepEqual(await page.told('PERMISSION_JOIN_SELF_UNFILTERED'), ['contact']);
    assert.deepEqual(await page.told('PERMISSION_JOIN_WITHOUT_READ'), ['x_tag']);
    const api = (name) => page.api(`x_notices?fetchXml=${encodeURIComponent(queries[name])}`);
    assert.deepEqual(await api('company'), [200, undefined, 4]);
    assert.deepEqual(await api('inner'), [200, undefined, 3]);
    assert.deepEqual((await api('tags')).slice(0, 2), [403, '90040120']);
    const behind = await site(t, [NOTICE, SELF], { queries: { tags: queries.tags }, observed });
    assert.equal((await behind.read('tags')).rows, 'N1 - T1;N2 - T2;N3 - T1;N4 - -;');
  });

  // @test-kind security+unproven: what a Self permission does to joined contacts was recorded for a visitor who is not signed in and a lookup of a listed table under a Global permission; for a signed-in contact it is recorded in permission-joined-contact.test.mjs (rec-joined-columns, 2027-01-01) and filters on the standard data model, which this site has; behind another join, beside a Contact permission and with enhanced authorization it keeps the filter, and a plain read has no row
  test(`a Self permission filters joined contacts in every other case (${pipeline})`, async (t) => {
    const person = link('contact', 'contactid', 'x_person', 'outer', 'b', '<attribute name="fullname"/>');
    const queries = { listed: fetchOf('x_notice', person), deeper: fetchOf('x_area', notice('outer', person)) };
    const SELF = grant('contact', 'self');
    const contact = (permissions, options = {}) =>
      site(t, [AREA, ...permissions], { queries, observed, printed: 'b.fullname', ...options });
    const signedIn = await contact([NOTICE, SELF], { signedIn: true });
    assert.equal((await signedIn.read('listed')).rows, 'N1 - Person;N2 - -;N3 - Person;N4 - -;');
    assert.deepEqual(await signedIn.told('PERMISSION_JOIN_SELF_UNFILTERED'), []);
    const page = await contact([NOTICE, SELF]);
    assert.doesNotMatch((await page.read('deeper')).rows, /Person/);
    assert.deepEqual(await page.api('contacts'), [200, undefined, 0]);
    const ownContact = grant('contact', 'contact', { field: 'contactid' });
    const beside = await contact([NOTICE, SELF, ownContact]);
    assert.doesNotMatch((await beside.read('listed')).rows, /Person/);
    const enhanced = await contact([NOTICE, SELF], { enhanced: true });
    assert.doesNotMatch((await enhanced.read('listed')).rows, /Person/);
  });

  // @test-kind security+unproven: a pair of two link types was recorded inside an inner join only, and a join behind the pair of a listed table under a Contact permission was not recorded, so they stay closed
  test(`without a sign-in the forms that were not recorded show no value (${pipeline})`, async (t) => {
    const mixed = {
      'mixed pair of the listed table': fetchOf('x_notice', topic('outer', 'inner')),
      'mixed pair in an outer join': fetchOf('x_area', notice('outer', topic('outer', 'inner'))),
    };
    for (const [near, queries, tables] of [
      [NOTICE, mixed, ['x_topic']],
      [grant('x_notice', 'contact'), { ...mixed, ...BEHIND_PAIR }, ['contact', 'x_topic']],
    ]) {
      const page = await site(t, [AREA, near], { queries, observed });
      for (const [name, rows] of Object.entries(await page.all())) assert.doesNotMatch(rows, /[TKP]\d/, name);
      assert.deepEqual(await page.told('PERMISSION_JOIN_NOT_RECORDED'), tables);
    }
  });

  // @test-kind security+unproven: a table under a Global permission between a listed table under a Contact one and the join, a many-to-many join directly behind a joined table under an Account permission, and the pair of a listed table under an Account permission were not recorded for this visitor
  test(`without a sign-in the scopes that were not recorded keep the finding (${pipeline})`, async (t) => {
    const inJoin = { pair: fetchOf('x_area', notice('outer', topic('outer'))) };
    const byAccount = grant('x_notice', 'account', { field: 'x_person' });
    for (const [permissions, queries, tables] of [
      [[grant('x_area', 'contact', { field: 'x_notice' }), NOTICE], inJoin, ['x_topic']],
      [[AREA, byAccount], inJoin, ['x_topic']],
      [[byAccount], { pair: QUERIES['outer pair of the listed table'] }, ['x_topic']],
    ]) {
      const page = await site(t, permissions, { queries, observed });
      for (const rows of Object.values(await page.all())) assert.doesNotMatch(rows, /[TKP]\d/);
      assert.deepEqual(await page.told('PERMISSION_JOIN_NOT_RECORDED'), tables);
    }
  });
}
