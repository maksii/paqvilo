// @test-kind observation: a hosted portal's Web API FetchXML admitted unlisted link-entity join keys and virtual name
// attributes (returning no value for them) while still refusing an unlisted projected or filtered column; invented fixture.
import assert from 'node:assert/strict';
import test from 'node:test';
import { simulatorFixture } from './fixtures/source-site.mjs';
import { signInHeaders } from '../testing/session.mjs';

const id = (n) => `00300000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const visitor = id(2);
const reader = 'Reader';

async function portal(t, observed) {
  const app = await simulatorFixture(t, {
    prefix: 'paqvilo-fetch-fields-',
    watch: false,
    ...(observed ? { observed: { ...observed, evidence: 'Invented fixture for Web API FetchXML field listing' } } : {}),
    files: {
      'website.yml': `adx_websiteid: ${id(1)}\nadx_name: Fields fixture`,
      'webrole.yml': `- adx_webroleid: ${id(3)}\n  adx_name: ${reader}`,
      'sitesetting.yml': [
        '- adx_name: Webapi/card/enabled\n  adx_value: "true"',
        '- adx_name: Webapi/card/fields\n  adx_value: "cardid,title,deckid"',
        '- adx_name: Webapi/deck/enabled\n  adx_value: "true"',
        '- adx_name: Webapi/deck/fields\n  adx_value: "deckid,label"',
      ].join('\n'),
      'home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /',
    },
    initial: {
      mappings: {
        deck: { entitySet: 'decks', idColumn: 'deckid', nameColumn: 'label' },
        card: {
          entitySet: 'cards',
          idColumn: 'cardid',
          fields: {
            title: { dataverseType: 'string' },
            deckid: { dataverseType: 'lookup', targets: ['deck'] },
            boxid: { dataverseType: 'lookup', targets: ['deck'] },
            statecode: { dataverseType: 'state', options: [{ value: 0, label: 'Active' }] },
            modifiedon: { dataverseType: 'datetime' },
          },
          relationships: { boxid: { entity: 'deck', from: 'boxid', to: 'deckid', many: false } },
        },
      },
      tables: {
        contact: [{ contactid: visitor, fullname: 'Visitor' }],
        deck: [{ deckid: id(10), label: 'Main' }],
        card: [
          {
            cardid: id(20),
            title: 'First',
            deckid: { id: id(10), logical_name: 'deck' },
            boxid: { id: id(10), logical_name: 'deck' },
            statecode: 0,
          },
        ],
      },
      permissions: [
        { id: 'card', entity: 'card', scope: 'global', roles: [reader], operations: ['read'] },
        { id: 'deck', entity: 'deck', scope: 'global', roles: [reader], operations: ['read'] },
      ],
      settings: { permissionMode: 'enforce' },
      simulator: { permissionSource: 'configured' },
    },
  });
  const headers = signInHeaders(app, visitor, { roles: [reader] });
  return async (body) => {
    const xml = `<fetch><entity name="card"><attribute name="cardid"/>${body}</entity></fetch>`;
    const response = await fetch(`${app.url}/_api/cards?fetchXml=${encodeURIComponent(xml)}`, { headers });
    const json = await response.json();
    return { status: response.status, code: json.error?.code, row: json.value?.[0] };
  };
}

const join =
  '<link-entity name="deck" from="deckid" to="boxid" link-type="inner" alias="b"><attribute name="label"/></link-entity>';

test('by default an unlisted join key is admitted and an unlisted virtual name attribute is refused', async (t) => {
  const query = await portal(t);
  const joined = await query(join);
  assert.equal(joined.status, 200);
  assert.equal(joined.row['b.label'], 'Main');
  assert.equal((await query('<attribute name="deckidname"/>')).status, 403);
  assert.ok((await query('<attribute name="statecodename"/>')).status >= 400);
});

test('observed listed join keys are checked as columns', async (t) => {
  const query = await portal(t, { webApiFetchJoinFields: 'listed' });
  assert.equal((await query(join)).status, 403);
});

test('observed structural join keys and ignored name attributes admit what the hosted portal admitted', async (t) => {
  const query = await portal(t, { webApiFetchJoinFields: 'structural', webApiFetchNameAttributes: 'ignored' });
  const joined = await query(join);
  assert.equal(joined.status, 200);
  assert.equal(joined.row['b.label'], 'Main');
  for (const name of ['deckidname', 'statecodename']) {
    const named = await query(`<attribute name="${name}"/>`);
    assert.equal(named.status, 200, name);
    assert.equal(Object.hasOwn(named.row, name), false, `${name} is not returned`);
    assert.equal(named.row.cardid, id(20));
  }
  // Projected or filtered unlisted columns stay refused.
  assert.equal((await query('<attribute name="boxid"/>')).status, 403);
  assert.equal((await query('<attribute name="modifiedon"/>')).status, 403);
  assert.equal((await query('<filter><condition attribute="boxid" operator="not-null"/></filter>')).status, 403);
  assert.equal(
    (await query('<filter><condition attribute="deckidname" operator="like" value="%a%"/></filter>')).status,
    403,
  );
});
