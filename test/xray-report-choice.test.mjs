// @test-kind contract: which inspection report X-ray holds after a panel draw is Paqvilo's own rule (a report given through setReport stays while its inspection version is current); invented reports only
import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseXrayReport } from '../lense/xray-report-choice.mjs';

const given = { page: { id: 'invented-page' }, sourceRevision: 'rev-1' };
const panels = { page: { id: 'invented-page' }, sourceRevision: 'rev-1' };
const state = (extra = {}) => ({
  report: given,
  given: { report: given, version: 3 },
  nextReport: null,
  inspection: { active: true, version: 3 },
  scopeRevision: 'rev-1',
  ...extra,
});

test('a panel with no report of its own keeps a given report of the current inspection version', () => {
  assert.deepEqual(chooseXrayReport(state()), { report: given, given: { report: given, version: 3 } });
  const unversioned = { ...given, sourceRevision: undefined };
  assert.equal(
    chooseXrayReport(state({ report: unversioned, given: { report: unversioned, version: 3 } })).report,
    unversioned,
    'a report without a source revision is kept too',
  );
});

test('a given report ends at a new version, an inactive inspection, an error or another source revision', () => {
  assert.deepEqual(chooseXrayReport(state({ inspection: { active: true, version: 4 } })), {
    report: null,
    given: null,
  });
  assert.deepEqual(chooseXrayReport(state({ inspection: { active: false, version: 3 } })), {
    report: null,
    given: null,
  });
  assert.deepEqual(chooseXrayReport(state({ inspectionError: 'invented failure' })), { report: null, given: null });
  assert.deepEqual(chooseXrayReport(state({ scopeRevision: 'rev-2' })), { report: null, given: null });
});

test("the panel's own report replaces a given one; an undefined report leaves the choice alone", () => {
  assert.deepEqual(chooseXrayReport(state({ nextReport: panels })), { report: panels, given: null });
  assert.deepEqual(chooseXrayReport(state({ nextReport: { ...panels, sourceRevision: 'rev-9' } })), {
    report: null,
    given: null,
  });
  assert.deepEqual(chooseXrayReport(state({ nextReport: undefined })), {
    report: undefined,
    given: { report: given, version: 3 },
  });
});

test('without a given report a null from the panel clears what X-ray held', () => {
  assert.deepEqual(chooseXrayReport(state({ given: null })), { report: null, given: null });
  assert.deepEqual(chooseXrayReport(state({ given: { report: { other: true }, version: 3 } })), {
    report: null,
    given: null,
  });
});
