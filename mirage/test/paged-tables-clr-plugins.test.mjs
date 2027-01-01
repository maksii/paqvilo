// @test-kind contract: Paqvilo's own paged record storage (docs/state-storage.md): the runtime behaves the same when every table is paged, and never copies a paged row or table with a cloner that does not know it
import { describe, test } from 'node:test';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';
import { PAGED_AREA, SUITE_LIMIT, checkPagedSuites, pagedSuiteTitle } from './support/paged-suites.mjs';

const area = 'C# plug-ins';
const suites = ['classic-workflow-clr', 'plugin-clr-run-as', 'plugin-bulk-target-shape'];

describe(`${area}: paged tables`, PAGED_AREA, () => {
  for (const suite of suites)
    test(pagedSuiteTitle(area, suite), { skip: CLR_SKIP, timeout: SUITE_LIMIT }, (t) => checkPagedSuites(t, [suite]));
});
