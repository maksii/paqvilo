// @test-kind contract: qualify linked view columns only for lookup joins with a known source label.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLayout } from '../lib/native-services.mjs';

test('nested linked columns use the immediate source table and keep explicit and non-lookup labels', () => {
  const view = {
    id: 'view',
    fetchXml: `<fetch><entity name="line">
      <link-entity name="widget" alias="pw" from="widgetid" to="parentwidgetid">
        <link-entity name="vendor" alias="v" from="vendorid" to="vendorid"/>
      </link-entity>
      <link-entity name="widget" alias="samecode" from="code" to="code"/>
      <link-entity name="widget" alias="unknown" from="widgetid" to="otherid"/>
    </entity></fetch>`,
    fields: [
      { name: 'pw.name', label: 'Explicit name' },
      { name: 'v.name' },
      { name: 'samecode.name' },
      { name: 'unknown.name' },
    ],
  };
  const metadata = {
    entities: {
      line: {
        fields: {
          parentwidgetid: { dataverseType: 'lookup', label: 'Parent Widget' },
          vendorid: { dataverseType: 'lookup', label: 'Different Vendor' },
          code: { dataverseType: 'nvarchar', label: 'Line Code' },
        },
      },
      widget: {
        fields: { name: { label: 'Widget Name' }, vendorid: { dataverseType: 'lookup', label: 'Widget Vendor' } },
      },
      vendor: { fields: { name: { label: 'Vendor Name' } } },
    },
  };
  const { Columns } = buildLayout({ view, entity: 'line', metadata, configuration: {}, secure: { t: 'subgrid' } });
  assert.deepEqual(
    Columns.map((column) => column.Name),
    ['Explicit name', 'Vendor Name (Widget Vendor)', 'Widget Name', 'Widget Name'],
  );
});
