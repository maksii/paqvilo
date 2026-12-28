// @test-kind unproven: local model; plug-in SDK reads check columns against the Solution-declared schema as Mirage's Web API does, no native capture of the empty-table case
// SDK reads from a plug-in check the queried columns against the organization's Solution schema, as the Dataverse Web API
// does: a column the Solution declares on a table without stored rows (and whose mapping carries no field metadata, as for a
// table the portal Web API does not expose) answers an empty result; an undeclared column still faults 0x80041103.
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { createOrganizationRuntime } from '../lib/dataverse-organization.mjs';
import { dispatchSdkCall } from '../lib/plugin-clr.mjs';

async function organization(t) {
  const state = emptyState();
  // A Solution table the pack maps without field definitions and without rows.
  state.mappings.x_template = { entitySet: 'x_templates', idColumn: 'x_templateid' };
  state.tables.x_template = [];
  const store = await new DataStore({ state }).init();
  const runtime = await createOrganizationRuntime({
    store,
    settings: dataverseSettings({ enabled: true }),
    schema: () => ({
      targets: {},
      optionSets: {},
      tables: {
        x_template: {
          logicalName: 'x_template',
          attributes: {
            x_templateid: { name: 'x_templateid', type: 'primarykey' },
            x_name: { name: 'x_name', type: 'nvarchar' },
            x_subject: { name: 'x_subject', type: 'nvarchar' },
          },
        },
      },
    }),
  });
  ownedFixture(t).add(() => runtime.close());
  const system = store.tableRows('systemuser').find((row) => row.fullname === 'SYSTEM').systemuserid;
  const profile = { userId: system, evidence: 'Invented reading step', grants: [] };
  const retrieveMultiple = (query) =>
    dispatchSdkCall({
      store,
      profile,
      sdkParentContext: { $type: 'ExecutionContext', values: { MessageName: 'Create', Stage: 40, Depth: 1 } },
      message: { method: 'RetrieveMultiple', userId: null, arguments: [query] },
    });
  return { retrieveMultiple };
}

const fetch = (column) => ({
  $type: 'FetchExpression',
  query: `<fetch><entity name="x_template"><attribute name="x_name"/><attribute name="${column}"/><filter><condition attribute="x_name" operator="eq" value="Invented"/></filter></entity></fetch>`,
});
const queryExpression = (column) => ({
  $type: 'QueryExpression',
  entityName: 'x_template',
  columnSet: { allColumns: false, columns: ['x_name', column] },
  criteria: {
    operatorName: 'And',
    filters: [],
    conditions: [{ attributeName: column, operatorName: 'Equal', values: ['Invented'] }],
  },
  linkEntities: [],
  orders: [],
});

test('an SDK FetchExpression selecting a Solution-declared column of an empty table answers no rows', async (t) => {
  const { retrieveMultiple } = await organization(t);
  const result = await retrieveMultiple(fetch('x_subject'));
  assert.equal(result.$type, 'EntityCollection');
  assert.deepEqual(result.entities, []);
});

test('an SDK QueryExpression filtering a Solution-declared column of an empty table answers no rows', async (t) => {
  const { retrieveMultiple } = await organization(t);
  const result = await retrieveMultiple(queryExpression('x_subject'));
  assert.deepEqual(result.entities, []);
});

test('an SDK query naming a column the Solution does not declare still faults 0x80041103', async (t) => {
  const { retrieveMultiple } = await organization(t);
  await assert.rejects(
    async () => retrieveMultiple(fetch('x_nosuch')),
    (error) => error.details?.innerCode === '0x80041103' && error.details?.attribute === 'x_nosuch',
  );
});
