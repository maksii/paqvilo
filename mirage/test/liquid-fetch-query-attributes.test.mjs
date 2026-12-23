// @test-kind observation: recorded live 2026-12-22, two equal runs: q.xml and rows of Liquid fetchxml and /_api fetchXml under Global, Contact and Parent permissions, with and without a join, distinct and an aggregate, and with the operator neq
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
        part: { entitySet: 'parts', idColumn: 'partid', fields: { widgetref: text, kind: text } },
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

// W1 has three parts, W2 one, W3 none; W4 has one and belongs to another contact.
const joined = (permissions) => {
  const store = siteStore();
  const permission = (entity, extra) => ({ id: entity, entity, roles: ['Reader'], operations: ['read'], ...extra });
  const contact = permission('widget', { scope: 'contact', field: 'owner' });
  const child = {
    scope: 'parent',
    parentPermissionId: 'widget',
    relationship: { entity: 'widget', from: 'widgetref', to: 'widgetid' },
  };
  store.state.permissions = {
    global: [permission('widget', { scope: 'global' }), permission('part', { scope: 'global' })],
    contact: [contact, permission('part', { scope: 'global' })],
    parent: [contact, permission('part', child)],
  }[permissions];
  store.state.tables.widget = ['W1', 'W2', 'W3', 'W4'].map((name) => ({
    widgetid: name,
    name,
    owner: name === 'W4' ? 'other' : 'person',
  }));
  store.state.tables.part = ['W1', 'W1', 'W1', 'W2', 'W4'].map((widgetref, n) => ({
    partid: `p${n}`,
    widgetref,
    kind: 'aabbc'[n],
  }));
  return store;
};
const webApi = { portalRequest: true, profile: 'webapi' };

test('a join returns the root row per match under a Global permission and once under a scoped one', () => {
  const outer = parts.replace('<link-entity', '<link-entity link-type="outer"');
  for (const [permissions, attributes, link, expected] of [
    ['global', '', parts, 'W1,W1,W1,W2,W4'],
    ['global', ' distinct="false"', parts, 'W1,W1,W1,W2,W4'],
    ['global', ' distinct="true"', parts, 'W1,W2,W4'],
    ['global', '', outer, 'W1,W1,W1,W2,W3,W4'],
    ...['contact', 'parent'].flatMap((scoped) => [
      [scoped, '', parts, 'W1,W2'],
      [scoped, ' distinct="false"', parts, 'W1,W2'],
      [scoped, ' distinct="true"', parts, 'W1,W2'],
    ]),
  ])
    for (const lane of [liquid, webApi]) {
      const result = joined(permissions).fetchXml(query(attributes, link), reader, lane);
      const label = `${permissions}${attributes}`;
      assert.equal(result.entities.map((row) => row.name).join(','), expected, label);
      if (permissions !== 'global') assert.match(fetchTag(result.xml), / distinct="true"/, label);
      else assert.equal(/distinct="[^"]*"/.exec(result.xml)?.[0], attributes.trim() || undefined, label);
    }
});

test('an aggregate names its page, takes distinct from a scoped table and counts every joined row', () => {
  const count = (entity, link = '') =>
    `<fetch aggregate="true"><entity name="${entity}"><attribute name="${entity}id" aggregate="count" alias="n"/>${link}</entity></fetch>`;
  const run = (permissions, xml) => {
    const result = joined(permissions).fetchXml(xml, reader, liquid);
    assert.match(fetchTag(result.xml), / count="5000" page="1"/);
    return [result.entities.map((row) => row.n?.value ?? row.n).join(','), / distinct="true"/.test(result.xml)];
  };
  assert.deepEqual(run('global', count('widget', parts)), ['5', false]);
  assert.deepEqual(run('contact', count('widget', parts)), ['4', true]);
  assert.deepEqual(run('parent', count('widget', parts)), ['4', true]);
  assert.deepEqual(run('contact', count('part')), ['5', false], 'only the Global table takes part');
  assert.deepEqual(run('parent', count('part')), ['4', true]);
  const byKind = parts.replace('/>', '><attribute name="kind" groupby="true" alias="g"/></link-entity>');
  assert.deepEqual(run('global', count('widget', byKind)), ['2,2,1', false]);
});

const PARENT_FILTER =
  '<filter type="and"><filter type="or"><link-entity name="widget" from="widgetid" to="widgetref" link-type="any">' +
  '<link-entity name="contact" from="contactid" to="owner" link-type="inner"><filter>' +
  '<condition attribute="contactid" operator="eq" value="person" /></filter></link-entity></link-entity></filter></filter>';
function withContact(permissions) {
  const store = joined(permissions);
  store.state.mappings.contact = { entitySet: 'contacts', idColumn: 'contactid', fields: {} };
  store.state.tables.contact = [{ contactid: 'person' }];
  return store;
}
const linkOf = (xml) =>
  /<link-entity name="part"[^>]*?(?:\/>|>.*<\/link-entity>)/s.exec(xml)[0].replaceAll(/>\s+</g, '><');

test('q.xml writes the Parent permission of a joined table into its link, and the rows stay', () => {
  const store = withContact('parent');
  const written = `${parts.replace('/>', '>')}${PARENT_FILTER}</link-entity>`;
  const result = store.fetchXml(query('', parts), reader, liquid);
  assert.equal(linkOf(result.xml), written);
  assert.equal(linkOf(store.previewPermissionFetchXml(query('', parts), reader, liquid).xml), written);
  assert.equal(result.entities.map((row) => row.name).join(','), 'W1,W2');
  const count = `<fetch aggregate="true"><entity name="widget"><attribute name="widgetid" aggregate="count" alias="n"/>${parts}</entity></fetch>`;
  const [counted] = store.fetchXml(count, reader, liquid).entities;
  assert.equal(counted.n?.value ?? counted.n, 4);
});

const parent =
  '<link-entity name="widget" from="widgetid" to="widgetref" alias="w"><attribute name="name" /></link-entity>';
const partsWithParent = (type) =>
  `<fetch><entity name="part"><attribute name="partid"/><order attribute="partid"/>${parent.replace(' alias', ` link-type="${type}" alias`)}</entity></fetch>`;
const OWNER_FILTER =
  '<filter type="and"><filter type="or"><link-entity name="contact" from="contactid" to="owner" link-type="any">' +
  '<filter><condition attribute="contactid" operator="eq" value="person" /></filter></link-entity></filter></filter>';
const parentRows = (result) => result.entities.map((row) => `${row.partid}/${row['w.name'] ?? ''}`).join(' ');

test('q.xml writes the Contact permission of a joined table into its link, and the rows stay', () => {
  for (const observed of [undefined, nativeClassic])
    for (const type of ['inner', 'outer']) {
      const store = withContact('parent');
      if (observed) store.setObserved(observed);
      const result = store.fetchXml(partsWithParent(type), reader, liquid);
      const [written] = /<link-entity name="widget"[^>]*alias="w".*?<\/filter><\/filter><\/link-entity>/s.exec(
        result.xml.replaceAll(/>\s+</g, '><'),
      );
      assert.equal(
        written,
        `<link-entity name="widget" from="widgetid" to="widgetref" alias="w" link-type="${type}"><attribute name="name" />${OWNER_FILTER}</link-entity>`,
      );
      assert.equal(parentRows(result), 'p0/W1 p1/W1 p2/W1 p3/W2');
    }
});

// @test-kind unproven: the recorded filter under a Global permission on the queried table, which has no recording of its own; both pipelines then hide the parents of other contacts
test('a joined table with a Contact permission shows no row of another contact under a Global root', () => {
  for (const observed of [undefined, nativeClassic]) {
    const store = withContact('contact');
    if (observed) store.setObserved(observed);
    const rows = (type) => parentRows(store.fetchXml(partsWithParent(type), reader, liquid));
    assert.equal(rows('inner'), 'p0/W1 p1/W1 p2/W1 p3/W2');
    assert.equal(rows('outer'), 'p0/W1 p1/W1 p2/W1 p3/W2 p4/');
  }
});

const childCount = (inner = '') =>
  `<fetch aggregate="true"><entity name="part"><attribute name="partid" aggregate="count" alias="n"/>${inner}</entity></fetch>`;
const counts = (result) => result.entities.map((row) => row.n?.value ?? row.n);

test('a visitor who owns no parent gets the same filter, no rows and zero counts', () => {
  const store = withContact('parent');
  store.state.tables.contact.push({ contactid: 'nobody' });
  const nobody = { contactId: 'nobody', roles: ['Reader'] };
  const filter = PARENT_FILTER.replace('"person"', '"nobody"');
  for (const link of [parts, parts.replace(' alias', ' link-type="outer" alias')]) {
    const result = store.fetchXml(query('', link), nobody, liquid);
    assert.ok(linkOf(result.xml).endsWith(`>${filter}</link-entity>`), result.xml);
    assert.equal(result.entities.length, 0, link);
  }
  const joinedCount = `<fetch aggregate="true"><entity name="widget"><attribute name="widgetid" aggregate="count" alias="n"/>${parts}</entity></fetch>`;
  assert.deepEqual(counts(store.fetchXml(childCount(), nobody, liquid)), [0]);
  assert.deepEqual(counts(store.fetchXml(joinedCount, nobody, liquid)), [0]);
  const grouped = childCount('<attribute name="kind" groupby="true" alias="g"/>');
  assert.deepEqual(store.fetchXml(grouped, nobody, liquid).entities, []);
});

test('a child table as the root of the query reaches its parent through an outer link at the end', () => {
  const store = withContact('parent');
  const xml = '<fetch><entity name="part"><attribute name="kind"/><order attribute="partid"/></entity></fetch>';
  const result = store.fetchXml(xml, reader, liquid);
  assert.equal(
    result.xml.replaceAll(/>\s+</g, '><'),
    '<fetch mapping="logical" count="5000" page="1" distinct="true"><entity name="part"><attribute name="kind" />' +
      '<order attribute="partid" /><filter type="and"><filter type="or" hint="union">' +
      '<condition entityname="generated_alias_widget_0" attribute="owner" operator="eq" value="person" /></filter></filter>' +
      '<link-entity name="widget" from="widgetid" to="widgetref" alias="generated_alias_widget_0" link-type="outer" />' +
      '</entity></fetch>',
  );
  assert.equal(store.previewPermissionFetchXml(xml, reader, liquid).xml, result.xml);
  assert.deepEqual(
    result.entities.map((row) => row.kind),
    ['a', 'a', 'b', 'b'],
  );
});

// @test-kind contract: only the recorded shape is written: a joined table under a Global permission and the portal Web API keep their link, and so does a visitor whose contact has no row, because the filter would hide rows the permissions allow
test('the link of a joined table stays as written outside the recorded case', () => {
  for (const [permissions, lane] of [
    ['global', liquid],
    ['contact', liquid],
    ['parent', webApi],
  ]) {
    const { xml } = withContact(permissions).fetchXml(query('', parts), reader, lane);
    assert.doesNotMatch(linkOf(xml), /<filter/, permissions);
  }
  const alone = joined('parent').fetchXml(query('', parts), reader, liquid);
  assert.doesNotMatch(linkOf(alone.xml), /<filter/);
  assert.equal(alone.entities.map((row) => row.name).join(','), 'W1,W2');
});

// @test-kind contract+observation: a count or page the author wrote stays as written, a top is replaced by the page (recorded live 2026-12-22, two equal runs), and only a granted query of the Liquid tag gets the page
test('authored paging, refused queries and other portal reads keep their attributes', () => {
  const store = siteStore();
  for (const attributes of [' count="1"', ' count="0"', ' page="2"'])
    assert.equal(
      fetchTag(store.fetchXml(query(attributes), reader, liquid).xml),
      `<fetch mapping="logical"${attributes}>`,
    );
  assert.equal(
    fetchTag(store.fetchXml(query(' top="1"'), reader, liquid).xml),
    '<fetch mapping="logical" count="5000" page="1">',
  );
  const refused = store.previewPermissionFetchXml(query(), { contactId: 'other', roles: [] }, liquid);
  assert.equal(refused.permissionGranted, false);
  assert.equal(fetchTag(refused.xml), '<fetch mapping="logical">');
  assert.doesNotMatch(store.fetchXml(query(), reader, { portalRequest: true }).xml, /count=|page=/);
});
