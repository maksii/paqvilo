// @test-kind contract: portal Web API FetchXML returns a listed lookup's wire value and annotations
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { signInHeaders } from '../testing/session.mjs';

const id = (n) => `00200000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const site = id(1);
const visitor = id(2);
const target = id(3);
const card = id(4);
const empty = id(5);

async function startPortal(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'portal-fetch-lookup-projection-'));
  const owned = ownedFixture(t);
  owned.remove(() => fs.rm(directory, { recursive: true, force: true }));
  const sourceDir = path.join(directory, 'site');
  await fs.mkdir(sourceDir);
  const files = {
    'website.yml': `adx_websiteid: ${site}\nadx_name: FetchXML lookup projection fixture`,
    'home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_pagetemplateid: page',
    'home.pagetemplate.yml': 'adx_pagetemplateid: page\nadx_webtemplateid: template',
    'home.webtemplate.yml': 'adx_webtemplateid: template\nadx_name: Home',
    'home.webtemplate.source.html': 'Home',
    // The list names the lookup by its logical name only, as exported site settings usually do.
    'sitesetting.yml': [
      '- adx_name: Webapi/card/enabled\n  adx_value: "true"',
      '- adx_name: Webapi/card/fields\n  adx_value: "cardid,title,categoryid,Card_CategoryId"',
    ].join('\n'),
  };
  await Promise.all(Object.entries(files).map(([file, value]) => fs.writeFile(path.join(sourceDir, file), value)));
  const app = await createSimulator({
    sourceDir,
    watch: false,
    projectRoot: directory,
    observed: {
      tablePermissionQueryPipeline: 'native-classic',
      evidence: 'Invented FetchXML fixture for lookup projection',
    },
    initial: {
      mappings: {
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
        card: {
          entitySet: 'cards',
          idColumn: 'cardid',
          fields: {
            categoryid: { dataverseType: 'lookup', target: 'contact' },
            viewerid: { dataverseType: 'lookup', target: 'contact' },
            title: { dataverseType: 'nvarchar' },
          },
          relationships: {
            Card_CategoryId: { entity: 'contact', from: 'categoryid', to: 'contactid', many: false },
          },
        },
      },
      tables: {
        contact: [
          { contactid: visitor, fullname: 'Visitor' },
          { contactid: target, fullname: 'Entry Alpha' },
        ],
        card: [
          { cardid: card, title: 'With lookup', viewerid: visitor, categoryid: target },
          { cardid: empty, title: 'Without lookup', viewerid: visitor, categoryid: null },
        ],
      },
      permissions: [
        { id: 'card', entity: 'card', scope: 'contact', field: 'viewerid', roles: ['Reader'], operations: ['read'] },
      ],
      settings: { permissionMode: 'enforce', fetchColumnValidation: 'strict' },
      simulator: { permissionSource: 'configured' },
    },
  });
  owned.add(() => app.close());
  const headers = { ...signInHeaders(app, visitor, { roles: ['Reader'] }), accept: 'application/json' };
  return { app, get: (suffix) => fetch(app.url + suffix, { headers }) };
}

test('FetchXML returns a lookup listed by its logical name as its wire value with annotations', async (t) => {
  const { app, get } = await startPortal(t);
  const xml =
    '<fetch top="10"><entity name="card"><attribute name="cardid"/><attribute name="title"/>' +
    '<attribute name="categoryid"/><order attribute="title"/></entity></fetch>';
  const response = await get(`/_api/cards?fetchXml=${encodeURIComponent(xml)}`);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const body = JSON.parse(text);
  assert.equal(
    body['@odata.context'],
    `${app.url}/_api/$metadata#cards(cardid,title,_categoryid_value,Card_CategoryId,Card_CategoryId())`,
  );
  const [withLookup, withoutLookup] = body.value;
  assert.equal(withLookup.cardid, card);
  assert.equal(withLookup._categoryid_value, target);
  assert.equal(withLookup['_categoryid_value@OData.Community.Display.V1.FormattedValue'], 'Entry Alpha');
  assert.equal(withLookup['_categoryid_value@Microsoft.Dynamics.CRM.lookuplogicalname'], 'contact');
  assert.equal(withLookup['_categoryid_value@Microsoft.Dynamics.CRM.associatednavigationproperty'], 'Card_CategoryId');
  // A null lookup is omitted, as the other null columns are.
  assert.equal(withoutLookup.cardid, empty);
  assert.equal(Object.hasOwn(withoutLookup, '_categoryid_value'), false);
  // An unlisted lookup stays refused in FetchXML, and the wire name stays unlisted for OData $select.
  const unlisted = await get(
    `/_api/cards?fetchXml=${encodeURIComponent('<fetch><entity name="card"><attribute name="viewerid"/></entity></fetch>')}`,
  );
  assert.equal(unlisted.status, 403, await unlisted.clone().text());
  const selected = await get('/_api/cards?$select=_categoryid_value');
  assert.equal(selected.status, 403, await selected.clone().text());
});
