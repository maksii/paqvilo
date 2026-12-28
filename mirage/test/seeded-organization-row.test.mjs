// A seeded organization row carries organization settings (the facts-org read of the developer environment seeds
// isexternalsearchindexenabled false and the sample data import); the runtime adds only the columns the row lacks.
// @test-kind observation: facts-org of the developer environment read with GETs of organizations; searchstatus.empty answers notprovisioned there
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { createOrganizationRuntime } from '../lib/dataverse-organization.mjs';

const ORGANIZATION_ID = '5a1d0c3e-7b2f-4e6a-9c8d-1f2e3d4c5b6a';

test('a seeded organization row keeps its columns and gets the defaults it lacks', async (t) => {
  const state = emptyState();
  state.tables.organization = [
    { organizationid: ORGANIZATION_ID, isexternalsearchindexenabled: false, localeid: 1031 },
  ];
  const store = await new DataStore({ state }).init();
  const runtime = await createOrganizationRuntime({
    store,
    providers: {},
    diagnostic: () => {},
    settings: dataverseSettings({ enabled: true, organizationId: ORGANIZATION_ID, uniqueName: 'orgcontoso' }),
  });
  ownedFixture(t).add(() => runtime.close());
  const rows = store.tableRows('organization');
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.isexternalsearchindexenabled, false, 'the seeded setting stays');
  assert.equal(row.localeid, 1031, 'a seeded column wins over the default');
  assert.equal(row.uniquename, 'orgcontoso', 'a missing column gets the default');
  assert.equal(row.isduplicatedetectionenabled, true);
});
