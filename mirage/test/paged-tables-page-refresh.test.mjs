// @test-kind contract: Paqvilo's own paged record storage (docs/state-storage.md): the runtime behaves the same when every table is paged, and never copies a paged row or table with a cloner that does not know it
import { describe, test } from 'node:test';
import { PAGED_AREA, SUITE_LIMIT, checkPagedSuites, pagedSuiteTitle } from './support/paged-suites.mjs';

const area = 'page refresh and reload';
const suites = ['source-refresh-visitor-render', 'source-reload-extensions'];

describe(`${area}: paged tables`, PAGED_AREA, () => {
  for (const suite of suites)
    test(pagedSuiteTitle(area, suite), { timeout: SUITE_LIMIT }, (t) => checkPagedSuites(t, [suite]));
});
