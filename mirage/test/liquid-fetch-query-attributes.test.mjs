// @test-kind observation: recorded live 2026-12-22, two equal runs: q.xml of Liquid fetchxml under a Global and a scoped permission, with no count, page or top in the query, and with the operator neq
import assert from 'node:assert/strict';
import test from 'node:test';
import { DataStore } from '../lib/data.mjs';
import { observedConfig } from '../lib/project-config.mjs';

const text = { dataverseType: 'nvarchar' };
const reader = { contactId: 'person', roles: ['Reader'] };
const liquid = { portalRequest: true, liquidTag: true };
const nativeClassic = observedConfig({
  tablePermissionQueryPipeline: 'native-classic',
  liquidFetchExecution: 'lazy-query-drop',
  evidence: 'Invented site with the deferred Liquid query and the classic permission pipeline',
});

function siteStore({ scope = 'global', observed } = {}) {
  const permission = (entity, extra) => ({ id: entity, entity, roles: ['Reader'], operations: ['read'], ...extra });
  const store = new DataStore({
    state: {
      mappings: {
        widget: { entitySet: 'widgets', idColumn: 'widgetid', fields: { name: text, owner: text } },
        part: { entitySet: 'parts', idColumn: 'partid', fields: { widgetref: text } },
      },
      tables: {
        widget: [
          { widgetid: 'w1', name: 'Alpha', owner: 'person' },
          { widgetid: 'w2', name: null, owner: 'person' },
        ],
        part: [
          { partid: 'p1', widgetref: 'w1' },
          { partid: 'p2', widgetref: 'w1' },
        ],
      },
      permissions: [
        permission('widget', scope === 'global' ? { scope } : { scope, field: 'owner' }),
        permission('part', { scope: 'global' }),
      ],
      settings: { permissionMode: 'enforce' },
    },
  });
  if (observed) store.setObserved(observed);
  return store;
}
const query = (attributes = '', inner = '') =>
  `<fetch${attributes}><entity name="widget"><attribute name="name"/><order attribute="name"/>${inner}</entity></fetch>`;
const fetchTag = (xml) => /<fetch[^>]*>/.exec(xml)[0];
const parts = '<link-entity name="part" from="widgetref" to="widgetid" alias="p"/>';

test('a granted Liquid query names its page, and distinct only when the permission is scoped', () => {
  for (const observed of [undefined, nativeClassic])
    for (const [scope, expected] of [
      ['global', '<fetch mapping="logical" count="5000" page="1">'],
      ['contact', '<fetch mapping="logical" count="5000" page="1" distinct="true">'],
    ]) {
      const store = siteStore({ scope, observed });
      const result = store.fetchXml(query(), reader, liquid);
      assert.equal(fetchTag(result.xml), expected);
      assert.equal(store.previewPermissionFetchXml(query(), reader, liquid).xml, result.xml);
      assert.equal(result.entities.length, 2);
    }
});

test('neq reaches Dataverse as ne and keeps the row without a value', () => {
  const store = siteStore({ observed: nativeClassic });
  const filter = '<filter><condition attribute="name" operator="neq" value="zzz"/></filter>';
  const result = store.fetchXml(query('', filter), reader, liquid);
  assert.match(result.xml, /<condition attribute="name" operator="ne" value="zzz" \/>/);
  assert.equal(result.entities.length, 2);
});

// @test-kind unproven: the recorded Global queries have no join; that a joined one returns a row per match follows from the distinct attribute the portal leaves out
test('a joined Liquid query under a Global permission returns a row per match unless it asks for distinct', () => {
  const store = siteStore({ observed: nativeClassic });
  assert.equal(store.fetchXml(query('', parts), reader, liquid).entities.length, 2);
  assert.equal(store.fetchXml(query(' distinct="true"', parts), reader, liquid).entities.length, 1);
});

// @test-kind contract: a count, page or top the author wrote stays as written, and only a granted query of the Liquid tag gets the page
test('authored paging, refused queries and other portal reads keep their attributes', () => {
  const store = siteStore();
  for (const attributes of [' count="1"', ' count="0"', ' page="2"', ' top="1"'])
    assert.equal(
      fetchTag(store.fetchXml(query(attributes), reader, liquid).xml),
      `<fetch mapping="logical"${attributes}>`,
    );
  const refused = store.previewPermissionFetchXml(query(), { contactId: 'other', roles: [] }, liquid);
  assert.equal(refused.permissionGranted, false);
  assert.equal(fetchTag(refused.xml), '<fetch mapping="logical">');
  assert.doesNotMatch(store.fetchXml(query(), reader, { portalRequest: true }).xml, /count=|page=/);
});
