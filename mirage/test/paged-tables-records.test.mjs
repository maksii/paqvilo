// @test-kind contract: Paqvilo's own paged record storage (docs/state-storage.md): the runtime behaves the same when every table is paged, and never copies a paged row or table with a cloner that does not know it
import test from 'node:test';
import { checkPagedSuites, SUITE_LIMIT } from './support/paged-suites.mjs';

const areas = {
  datasets: ['dataset-slices', 'dataset-permissions', 'data-generation-validation'],
  'page refresh and reload': ['source-refresh-visitor-render', 'source-reload-extensions'],
  'records and memberships': [
    'dataverse-cascade-ownership',
    'dataverse-virtual-providers',
    'dataverse-activity-parties-r10-live',
    'service-endpoint-delivery',
    'portal-webrole-membership',
    'customapi-plugin-pipeline',
  ],
  Solutions: ['dataverse-solutions', 'dataverse-addon-git'],
};

// Each test runs a whole suite in its own process, so the limit is one for a suite and not for a single test.
for (const [area, suites] of Object.entries(areas))
  for (const suite of suites)
    test(
      `${area}, ${suite}: every table can be paged, and no paged row is copied as plain data`,
      { timeout: SUITE_LIMIT },
      (t) => checkPagedSuites(t, [suite]),
    );
