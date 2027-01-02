// @test-kind observation: a hosted portal's Web API FetchXML admitted unlisted link-entity join keys and virtual name
// attributes (returning no value for them) while still refusing an unlisted projected or filtered column; invented fixture.
import assert from 'node:assert/strict';
import test from 'node:test';
import { simulatorFixture } from './fixtures/source-site.mjs';
import { signInHeaders } from '../testing/session.mjs';

const id = (n) => `00300000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const visitor = id(2);
const reader = 'Reader';

async function portal(t, observed, cardFields = 'cardid,title,deckid') {
  const app = await simulatorFixture(t, {
    prefix: 'paqvilo-fetch-fields-',
    watch: false,
    ...(observed ? { observed: { ...observed, evidence: 'Invented fixture for Web API FetchXML field listing' } } : {}),
    files: {
      'website.yml': `adx_websiteid: ${id(1)}\nadx_name: Fields fixture`,
      'webrole.yml': `- adx_webroleid: ${id(3)}\n  adx_name: ${reader}`,
      'sitesetting.yml': [
        '- adx_name: Webapi/card/enabled\n  adx_value: "true"',
        `- adx_name: Webapi/card/fields\n  adx_value: "${cardFields}"`,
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
    return {
      status: response.status,
      code: json.error?.code,
      row: json.value?.[0],
      context: String(json['@odata.context'] ?? '').replace(/^.*#/, ''),
    };
  };
}

const join =
  '<link-entity name="deck" from="deckid" to="boxid" link-type="inner" alias="b"><attribute name="label"/></link-entity>';

test('by default an unlisted join key and an unlisted virtual name attribute are admitted', async (t) => {
  const query = await portal(t);
  const joined = await query(join);
  assert.equal(joined.status, 200);
  assert.equal(joined.row['b.label'], 'Main');
  for (const name of ['deckidname', 'statecodename']) {
    const named = await query(`<attribute name="${name}"/>`);
    assert.equal(named.status, 200, name);
    assert.equal(Object.hasOwn(named.row, name), false, `${name} is not returned`);
  }
});

test('observed listed join keys are checked as columns', async (t) => {
  const query = await portal(t, { webApiFetchJoinFields: 'listed' });
  assert.equal((await query(join)).status, 403);
});

test('observed structural join keys and ignored name attributes admit what the hosted portal admitted', async (t) => {
  const query = await portal(t, { webApiFetchJoinFields: 'structural' });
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

// @test-kind observation: a hosted Power Pages site (2026-12-05, three captures of each query) answered a Web API FetchXML attribute naming a virtual display column (<lookup>name, statecodename) with 200, no property for it and a context URL that does not name it, whether or not Webapi/<table>/fields lists the name; a condition or an order on the name answered 200 when the list names it and 403 90040101 when it does not
test('ignored name attributes return no value and stay out of the context URL, listed or not', async (t) => {
  const unlisted = await portal(t);
  for (const name of ['deckidname', 'statecodename']) {
    const named = await unlisted(`<attribute name="title"/><attribute name="${name}"/>`);
    assert.equal(named.status, 200, name);
    assert.equal(named.context, 'cards(cardid,title)', name);
    assert.deepEqual(Object.keys(named.row).sort(), ['@odata.etag', 'cardid', 'title'], name);
  }
  for (const body of [
    '<filter><condition attribute="deckidname" operator="like" value="%a%"/></filter>',
    '<order attribute="deckidname"/>',
  ]) {
    const refused = await unlisted(body);
    assert.equal(refused.status, 403, body);
    assert.equal(refused.code, '90040101', body);
  }
  const listed = await portal(t, undefined, 'cardid,title,deckid,deckidname');
  const named = await listed('<attribute name="title"/><attribute name="deckidname"/>');
  assert.equal(named.status, 200);
  assert.equal(named.context, 'cards(cardid,title)');
  assert.deepEqual(Object.keys(named.row).sort(), ['@odata.etag', 'cardid', 'title']);
  // The lookup itself is answered as before, without its name column.
  const lookup = await listed('<attribute name="deckidname"/><attribute name="deckid"/>');
  assert.equal(lookup.status, 200);
  assert.equal(lookup.context, 'cards(cardid,_deckid_value,deckid,deckid())');
  assert.equal(lookup.row._deckid_value, id(10));
  assert.equal(lookup.row['_deckid_value@OData.Community.Display.V1.FormattedValue'], 'Main');
  assert.equal(Object.hasOwn(lookup.row, 'deckidname'), false);
  for (const body of [
    '<filter><condition attribute="deckidname" operator="eq" value="Main"/></filter>',
    '<order attribute="deckidname"/>',
  ]) {
    const admitted = await listed(body);
    assert.equal(admitted.status, 200, body);
    assert.equal(admitted.row.cardid, id(20), body);
  }
  const missed = await listed('<filter><condition attribute="deckidname" operator="eq" value="Other"/></filter>');
  assert.equal(missed.status, 200);
  assert.equal(missed.row, undefined);
});

// @test-kind security: only a name attribute of the root table without an alias is recorded as ignored; an alias or a linked table is not, so the column list still decides
test('a name attribute with an alias or of a linked table needs a listing', async (t) => {
  const bodies = [
    '<attribute name="deckidname" alias="shown"/>',
    '<attribute name="title"/><attribute name="deckidname" alias="shown"/>',
  ];
  const linked =
    '<link-entity name="card" from="cardid" to="cardid" alias="same"><attribute name="deckidname"/></link-entity>';
  const unlisted = await portal(t);
  for (const body of [...bodies, linked]) {
    const refused = await unlisted(body);
    assert.deepEqual([refused.status, refused.code, refused.row], [403, '90040101', undefined], body);
  }
  const listed = await portal(t, undefined, 'cardid,title,deckid,deckidname');
  for (const body of bodies) assert.equal((await listed(body)).row.shown, 'Main', body);
  assert.equal((await listed(linked)).row['same.deckidname'], 'Main');
});

// @test-kind unproven: assumes that the display column of a choice in a link-entity follows the rule recorded for the queried table (200, no value, no listing needed); no hosted site was asked for one in a link, where 200 with the label and 403 90040101 for an unlisted name are possible too
test('the display column of a choice in a link is accepted without a value, listed or not', async (t) => {
  const link = (attributes) =>
    `<link-entity name="card" from="cardid" to="cardid" alias="same">${attributes}</link-entity>`;
  const body = link('<attribute name="title"/><attribute name="statecodename"/>');
  for (const fields of ['cardid,title', 'cardid,title,statecodename']) {
    const answer = await (await portal(t, undefined, fields))(body);
    assert.equal(answer.status, 200, fields);
    assert.deepEqual(
      Object.keys(answer.row).filter((key) => key.startsWith('same.') && !key.includes('@')),
      ['same.title'],
      fields,
    );
  }
});

// @test-kind unproven: a name attribute with an alias, and a condition on a name in a link, are not recorded; the list decides, as for the condition recorded on the queried table, and a column that Dataverse has is never answered as unknown
test('the display column of a choice with an alias or in a condition needs a listing', async (t) => {
  const condition = '<filter><condition attribute="statecodename" operator="not-null"/></filter>';
  const bodies = [
    '<attribute name="statecodename" alias="shown"/>',
    condition,
    `<link-entity name="card" from="cardid" to="cardid" alias="same">${condition}</link-entity>`,
  ];
  const unlisted = await portal(t);
  for (const body of bodies) {
    const { status, code } = await unlisted(body);
    assert.deepEqual([status, code], [403, '90040101'], body);
  }
  const listed = await portal(t, undefined, 'cardid,title,statecodename');
  for (const body of bodies) assert.equal((await listed(body)).status, 200, body);
});
