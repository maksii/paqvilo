// @test-kind contract: an explicitly registered CSDL document is served unchanged at its own metadata version; the schema is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  collectDataverseMetadataDocument,
  currentMetadataDocument,
  documentPropertyOrder,
  importedServiceDocument,
  validateDataverseMetadataDocument,
} from '../lib/dataverse-metadata-document.mjs';
import { validatePack } from '../lib/preset-registry.mjs';

const document =
  '<?xml version="1.0" encoding="utf-8"?><edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">' +
  '<edmx:DataServices><Schema Namespace="Microsoft.Dynamics.CRM"><EntityType Name="sample_widget" />' +
  '<EntityContainer Name="System"><EntitySet Name="sample_widgets" EntityType="Microsoft.Dynamics.CRM.sample_widget" />' +
  '<EntitySet Name="accounts" EntityType="Microsoft.Dynamics.CRM.account" /></EntityContainer></Schema></edmx:DataServices></edmx:Edmx>';
const value = (overrides) => ({
  version: 1,
  evidence: 'Invented document',
  metadataVersion: '4711',
  sha256: createHash('sha256').update(document).digest('hex'),
  document,
  ...overrides,
});

test('the service document lists the entity sets in declaration order', () => {
  const imported = validateDataverseMetadataDocument(value());
  assert.equal(imported.document, document);
  assert.deepEqual(importedServiceDocument(imported, 'http://local.test', 'v9.2'), {
    '@odata.context': 'http://local.test/api/data/v9.2/$metadata',
    value: [
      { name: 'sample_widgets', kind: 'EntitySet', url: 'sample_widgets' },
      { name: 'accounts', kind: 'EntitySet', url: 'accounts' },
    ],
  });
});

// @test-kind observation: December 2026 rows: a user lists _parentsystemuserid_value where the organization's own rows put it
// (open24 owner.022), and an organization row holds number counters its document does not declare (open24 star.010)
test('a row property order read from the organization ranks its properties, undeclared ones too, before the declared order', () => {
  const typed = document.replace(
    '<EntityType Name="sample_widget" />',
    '<EntityType Name="sample_widget"><Property Name="sample_a" /><Property Name="sample_b" /><Property Name="sample_c" /></EntityType>',
  );
  const sha256 = createHash('sha256').update(typed).digest('hex');
  const plain = validateDataverseMetadataDocument(value({ document: typed, sha256 }));
  assert.deepEqual(documentPropertyOrder(plain)('sample_widget'), ['sample_a', 'sample_b', 'sample_c']);
  const read = validateDataverseMetadataDocument(
    value({
      document: typed,
      sha256,
      rowPropertyOrders: { sample_widget: ['sample_c', 'sample_undeclared', 'sample_a'] },
    }),
  );
  assert.deepEqual(documentPropertyOrder(read)('sample_widget'), [
    'sample_c',
    'sample_undeclared',
    'sample_a',
    'sample_b',
  ]);
  const below = validateDataverseMetadataDocument(
    value({
      document: typed,
      sha256,
      rowPropertyOrders: { sample_widget: ['sample_c', 'sample_a'] },
      expandedPropertyOrders: { sample_widget: ['sample_b', 'sample_hidden'] },
    }),
  );
  assert.deepEqual(documentPropertyOrder(below)('sample_widget'), ['sample_c', 'sample_a', 'sample_b']);
  assert.deepEqual(documentPropertyOrder(below)('sample_widget', { expanded: true }), [
    'sample_b',
    'sample_hidden',
    'sample_a',
    'sample_c',
  ]);
  assert.throws(
    () => validateDataverseMetadataDocument(value({ rowPropertyOrders: { sample_widget: ['sample_a', 'sample_a'] } })),
    /distinct property names/,
  );
});

test('the document applies only at the metadata version it was captured at', () => {
  const imported = validateDataverseMetadataDocument(value());
  assert.equal(currentMetadataDocument(imported, '"4711"'), imported);
  assert.equal(currentMetadataDocument(imported, '"4712"'), null);
  assert.equal(currentMetadataDocument(null, '"4711"'), null);
});

test('a document without evidence, its own hash, a version or entity sets is refused', () => {
  for (const overrides of [
    { version: 2 },
    { evidence: ' ' },
    { metadataVersion: 4711 },
    { sha256: '0'.repeat(64) },
    { document: document + ' ' },
    { extra: true },
    { document: 'plain', sha256: createHash('sha256').update('plain').digest('hex') },
  ])
    assert.throws(() => validateDataverseMetadataDocument(value(overrides)), /dataverseMetadataDocument/);
});

test('matching packs register at most one document, as plain data', () => {
  const pack = {
    id: 'one',
    name: 'One',
    description: 'Invented',
    matches: () => true,
    presets: () => ({}),
    dataverseMetadataDocument: value(),
  };
  assert.equal(collectDataverseMetadataDocument([pack]).document, document);
  assert.equal(collectDataverseMetadataDocument([{ id: 'none' }]), null);
  assert.throws(() => collectDataverseMetadataDocument([pack, { ...pack, id: 'two' }]), /more than one/);
  const lazy = Object.defineProperty({ id: 'lazy' }, 'dataverseMetadataDocument', { get: () => value() });
  assert.throws(() => collectDataverseMetadataDocument([lazy]), /explicit data property/);
  assert.doesNotThrow(() => validatePack(pack));
  assert.throws(() => validatePack({ ...pack, dataverseMetadataDocument: value({ sha256: 'x' }) }), /sha256/);
});
