// @test-kind observation: recorded live 2026-12-24, two runs that agree: a signed-in contact reads a table whose only permission is a Parent one with Read over a many-to-many relationship, below an active permission with the Account or the Global scope; rows, counts and the queries that the site sends
import test from 'node:test';
import assert from 'node:assert/strict';
import { contact, grant, id, openPathSite, ref } from './support/permission-path-site.mjs';

const ACCOUNT = id('0a');
/** The tags that a visitor of the account 0a reads below each root. `none` has no link and `both` has two. */
const ROOTS = {
  account: { rows: ['both', 'own'], grant: { field: 'x_account' } },
  global: { rows: ['both', 'foreign', 'own'], grant: {} },
};
const PIPELINES = {
  default: undefined,
  'native-classic': { tablePermissionQueryPipeline: 'native-classic', odataPermissionQueryPipeline: 'native-classic' },
};
const FETCH = '<fetch><entity name="x_tag"><attribute name="x_name" /><attribute name="x_tagid" /></entity></fetch>';

function openTagSite(t, scope, observed) {
  const tags = { own: ['1'], foreign: ['2'], both: ['1', '2'], none: [] };
  const names = Object.keys(tags);
  const pairs = names.flatMap((name, index) => tags[name].map((acct) => [id(`d${index}`), id(`a${acct}`)]));
  const relationship = {
    entity: 'x_acct',
    from: 'x_tagid',
    to: 'x_acctid',
    many: true,
    intersect: { entity: 'x_acct_tag', from: 'x_tagid', to: 'x_acctid' },
  };
  const state = {
    mappings: {
      account: { entitySet: 'accounts', idColumn: 'accountid', nameColumn: 'name' },
      contact: { entitySet: 'contacts', idColumn: 'contactid' },
      x_tag: { entitySet: 'x_tags', idColumn: 'x_tagid', nameColumn: 'x_name' },
      x_acct: { entitySet: 'x_accts', idColumn: 'x_acctid', nameColumn: 'x_name' },
      x_acct_tag: { entitySet: 'x_acct_tags', idColumn: 'x_acct_tagid', isIntersect: true },
    },
    tables: {
      account: [{ accountid: ACCOUNT }, { accountid: id('0b') }],
      contact: [{ contactid: contact.id, parentcustomerid: ref('0a', 'account') }],
      x_tag: names.map((x_name, index) => ({ x_tagid: id(`d${index}`), x_name })),
      x_acct: [
        { x_acctid: id('a1'), x_account: ref('0a', 'account') },
        { x_acctid: id('a2'), x_account: ref('0b', 'account') },
      ],
      x_acct_tag: pairs.map(([x_tagid, x_acctid], index) => ({ x_acct_tagid: id(`e${index}`), x_tagid, x_acctid })),
    },
    permissions: [
      grant('accts', 'x_acct', scope, ROOTS[scope].grant),
      grant('tags', 'x_tag', 'parent', { parentPermissionId: 'accts', relationship }),
    ],
  };
  return openPathSite(t, state, { columns: { x_tag: 'x_tagid,x_name' }, observed });
}

for (const [scope, { rows }] of Object.entries(ROOTS))
  for (const [pipeline, observed] of Object.entries(PIPELINES)) {
    test(`reads the linked rows once, and none without a link (${scope}, ${pipeline})`, async (t) => {
      const { api } = await openTagSite(t, scope, observed);
      for (const query of [
        '',
        '?$select=x_name',
        '?$select=x_name&$count=true',
        `?fetchXml=${encodeURIComponent(FETCH)}`,
      ]) {
        const { status, body } = await api(`x_tags${query}`);
        assert.equal(status, 200, query);
        assert.deepEqual(body.value.map((row) => row.x_name).sort(), rows, query);
        if (query.includes('$count')) assert.equal(body['@odata.count'], rows.length);
      }
    });
    test(`sends the recorded queries (${scope}, ${pipeline})`, async (t) => {
      const { api, observe } = await openTagSite(t, scope, observed);
      const sent = observe('x_tag');
      await api('x_tags?$select=x_name');
      await api(`x_tags?fetchXml=${encodeURIComponent(FETCH)}`);
      const [list, fetched, ...more] = sent;
      assert.deepEqual(more, []);
      const own = scope === 'account';
      const listed =
        '<condition attribute="x_acctid" operator="not-null" />' +
        (own ? `<condition attribute="x_account" operator="eq" value="{${ACCOUNT.toUpperCase()}}" />` : '');
      assert.ok(
        list.includes(
          '<filter type="and"><filter type="and"><link-entity name="x_acct_tag" to="x_tagid" from="x_tagid" link-type="any">' +
            '<link-entity name="x_acct" to="x_acctid" from="x_acctid" link-type="inner">' +
            `<filter type="and" anyallalias="x_acct_tag1">${listed}</filter></link-entity></link-entity></filter></filter>`,
        ),
        list,
      );
      const alias = 'entityname="generated_alias_x_acct_0"';
      const condition = own
        ? `<condition ${alias} attribute="x_account" operator="eq" value="${ACCOUNT}" />`
        : `<condition ${alias} attribute="x_acctid" operator="not-null" />`;
      assert.match(fetched, /^<fetch [^>]*distinct="true"/);
      assert.ok(
        fetched.includes(
          `<filter type="and"><filter type="or" hint="union">${condition}</filter></filter>` +
            '<link-entity name="x_acct_tag" from="x_tagid" to="x_tagid" link-type="outer" visible="false" intersect="true">' +
            '<link-entity name="x_acct" from="x_acctid" to="x_acctid" alias="generated_alias_x_acct_0" link-type="outer" /></link-entity>',
        ),
        fetched,
      );
    });
  }
