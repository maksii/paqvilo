// @test-kind observation: hosted Bootstrap 3 lookup dialog captured 2026-12-05 headed the standard account column address1_composite (not described by the site's exported Solution) "Address 1", the label the Microsoft Learn standard table reference gives it
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLayout } from '../lib/native-services.mjs';

test('a view column the exported Solution does not describe takes its standard table label', () => {
  const view = {
    id: 'v1',
    name: 'Accounts',
    fetchXml:
      '<fetch><entity name="account"><attribute name="name"/><attribute name="address1_composite"/><attribute name="x_unknown"/></entity></fetch>',
    fields: [{ name: 'name' }, { name: 'address1_composite' }, { name: 'x_unknown' }],
  };
  // The export customizes the table (its own name label) but leaves the standard address column out.
  const metadata = { entities: { account: { fields: { name: { label: 'Company', dataverseType: 'nvarchar' } } } } };
  const layout = buildLayout({
    view,
    entity: 'account',
    idColumn: 'accountid',
    primaryName: 'name',
    metadata,
    configuration: {},
    secure: { t: 'query' },
  });
  assert.deepEqual(
    layout.Columns.map((column) => [column.Name, column.Metadata.DisplayName.UserLocalizedLabel.Label]),
    [
      ['Company', 'Company'],
      ['Address 1', 'Address 1'],
      ['x_unknown', 'x_unknown'],
    ],
  );
});
