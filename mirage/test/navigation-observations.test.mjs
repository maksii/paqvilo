// @test-kind contract: classifyNavigationObservations is a public function of the acceptance API, and these tests fix what it reports for given observations
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyNavigationObservations } from '../lib/navigation-observations.mjs';

// Which URLs are frame lifecycle requests: navigation-cancellations.test.mjs.
test('an aborted loopback frame lifecycle request is not an unexpected failure', () => {
  const origin = 'http://127.0.0.1:8787',
    route = '/__sim/frame-ready/11111111-1111-4111-8111-111111111111';
  const report = {
    origin,
    failedRequests: [{ url: origin + route, method: 'POST', error: 'net::ERR_ABORTED' }],
    failedResponses: [],
    consoleErrors: [],
    calls: [],
  };
  assert.deepEqual(classifyNavigationObservations(report).unexpectedFailedRequests, []);
  report.failedRequests[0].url = origin + '/__sim/frame-ready/not-a-nonce';
  assert.equal(classifyNavigationObservations(report).unexpectedFailedRequests.length, 1);
});
const url = 'http://127.0.0.1:8787/fetchitemactivities?id=item&type=getParts';
const fixture = () => ({
  origin: 'http://127.0.0.1:8787',
  failedRequests: [
    {
      method: 'GET',
      url,
      error: 'net::ERR_ABORTED',
      startedAt: 1000,
      at: 1600,
    },
  ],
  calls: [{ method: 'GET', url, status: 200, at: 1700 }],
  sourceAborts: [
    {
      method: 'GET',
      url,
      at: 1500,
      stack:
        'at De (http://127.0.0.1:8787/scripts/datatables.min.js:30:400)\nat reloadItemActivityTable (http://127.0.0.1:8787/itemDetail.js:1471:48)',
    },
  ],
  failedResponses: [],
  consoleErrors: [],
});
test('authored cancellation classification needs an observed matching source stack and subsequent successful replacement', () => {
  assert.equal(classifyNavigationObservations(fixture()).sourceSupersededReads.length, 1);
  for (const modify of [
    (r) => (r.sourceAborts = []),
    (r) => (r.calls[0].status = 500),
    (r) => (r.calls[0].at = 1400),
    (r) => (r.sourceAborts[0].at = 500),
    (r) => (r.sourceAborts[0].stack = 'at unrelatedAction'),
    (r) => (r.failedRequests[0].method = 'POST'),
    // The only successful later read is for another record.
    (r) => (r.calls[0].url = url.replace('getParts', 'other')),
    // A cross-origin read is never reconciled.
    (r) => {
      r.failedRequests[0].url =
        r.sourceAborts[0].url =
        r.calls[0].url =
          'http://elsewhere.invalid/fetchitemactivities?type=getParts';
    },
    // An abort observed more than a second after the harness saw the request end is another read's.
    (r) => {
      r.sourceAborts[0].at = r.failedRequests[0].at + 1001;
      r.calls[0].at = r.sourceAborts[0].at + 100;
    },
    // A replacement read more than ten seconds after the abort does not supersede it.
    (r) => (r.calls[0].at = r.sourceAborts[0].at + 10001),
  ]) {
    const report = fixture();
    modify(report);
    assert.equal(classifyNavigationObservations(report).unexpectedFailedRequests.length, 1);
  }
  const edge = fixture();
  edge.sourceAborts[0].at = edge.failedRequests[0].at + 1000;
  edge.calls[0].at = edge.sourceAborts[0].at + 10000;
  assert.equal(
    classifyNavigationObservations(edge).sourceSupersededReads.length,
    1,
    'both windows include their bound',
  );
  const duplicate = fixture();
  duplicate.failedRequests.push({ ...duplicate.failedRequests[0] });
  assert.equal(classifyNavigationObservations(duplicate).unexpectedFailedRequests.length, 1);
});
// @test-kind contract: a context observation distinguishes response headers from a completed replacement.
test('the 200 headers of an aborted DataTables read cannot prove that the browser replaced it', () => {
  const report = fixture();
  const failed = { requestKey: '1', method: 'GET', url, status: 200, errorText: 'net::ERR_ABORTED' };
  const observation = {
    pages: [{ failedRequests: [failed], unexpectedRequests: [failed], sourceCancelledReads: [] }],
  };
  // The recorder logs a response on headers, before the script aborts the unfinished body.
  // Its clock can show the same millisecond as abort(), or a later one.
  for (const delay of [0, 1]) {
    report.calls[0].at = report.sourceAborts[0].at + delay;
    const result = classifyNavigationObservations(report, [], observation);
    assert.deepEqual(result.unexpectedFailedRequests, report.failedRequests);
    assert.deepEqual(result.sourceSupersededReads, []);
  }
});

// @test-kind contract: a completed replacement proves only its own aborted read and recorder-only calls still work.
test('one observed DataTables replacement explains one matching GET', () => {
  const proof = {
    classification: 'source-cancelled-read',
    requestKey: '1',
    method: 'GET',
    url,
    requestId: 'original',
    replacementRequestId: 'replacement',
    replacementStatus: 200,
  };
  const report = fixture();
  const classify = (change) =>
    classifyNavigationObservations(report, [], { pages: [{ sourceCancelledReads: [{ ...proof, ...change }] }] });
  const legacy = classifyNavigationObservations(report);
  assert.equal(legacy.sourceSupersededReads.length, 1);
  assert.deepEqual(classify().sourceSupersededReads, legacy.sourceSupersededReads);
  for (const change of [
    { url: url + '&_=2' },
    { method: 'HEAD' },
    { replacementRequestId: proof.requestId },
    { replacementStatus: 500 },
  ]) {
    assert.deepEqual(classify(change).unexpectedFailedRequests, report.failedRequests);
  }
  report.failedRequests.push({ ...report.failedRequests[0] });
  report.sourceAborts.push({ ...report.sourceAborts[0] });
  assert.deepEqual(classify().unexpectedFailedRequests, [report.failedRequests[1]]);
});

test('authored DataTables polling of any fetch page is superseded by its redirected replacement read', () => {
  const report = fixture();
  const other = 'http://127.0.0.1:8787/fetchorderactivities?id=order';
  // The page observes the abort slightly before the harness records the request start.
  report.failedRequests = [{ method: 'GET', url: other, error: 'net::ERR_ABORTED', startedAt: 1502, at: 1600 }];
  report.sourceAborts = [
    {
      method: 'GET',
      url: other,
      at: 1500,
      stack:
        'Error: Authored XHR abort\nat Object.abort (http://127.0.0.1:8787/scripts/jquery.min.js:2:82791)\nat De (http://127.0.0.1:8787/scripts/datatables.min.js:30:48604)',
    },
  ];
  // The slash-less fetch page answers with a redirect; the replacement completes on the trailing-slash URL.
  report.calls = [
    { method: 'GET', url: other, status: 301, at: 1650 },
    { method: 'GET', url: 'http://127.0.0.1:8787/fetchorderactivities/?id=order', status: 200, at: 1700 },
  ];
  const classified = classifyNavigationObservations(report);
  assert.equal(classified.sourceSupersededReads.length, 1);
  assert.equal(classified.sourceSupersededReads[0].classification, 'observed-authored-datatables-reload');
  assert.equal(classified.unexpectedFailedRequests.length, 0);
});
test('only resolved exported page-role denials can classify matching document403 and exact console resource URL', () => {
  const report = fixture(),
    url = report.origin + '/restricted-list/';
  report.failedResponses = [{ method: 'GET', url, status: 403 }];
  report.consoleErrors = [
    {
      message: 'Failed to load resource: the server responded with a status of 403 (Forbidden)',
      location: url,
    },
    {
      message: 'Failed to load resource: the server responded with a status of 403 (Forbidden)',
      location: report.origin + '/other-resource',
    },
  ];
  const pages = [
    {
      url: '/restricted-list/',
      access: {
        allowed: false,
        code: 'PAGE_ACCESS_DENIED',
        ruleIds: ['exported-rule'],
        diagnostics: [],
      },
    },
  ];
  let result = classifyNavigationObservations(report, pages);
  assert.equal(result.expectedAccessDenials.length, 1);
  assert.equal(result.unexpectedConsoleErrors.length, 1);
  pages[0].access.code = 'PAGE_RULE_UNRESOLVED';
  result = classifyNavigationObservations(report, pages);
  assert.equal(result.unexpectedFailedResponses.length, 1);
  assert.equal(result.unexpectedConsoleErrors.length, 2);
});

test('A blocked read of another origin is hosted content, not a failure; blocked writes stay unexpected', () => {
  const origin = 'http://127.0.0.1:8080';
  const report = {
    origin,
    failedRequests: [
      {
        method: 'GET',
        url: 'https://reports.example.test/view?r=token',
        error: 'net::ERR_FAILED',
        startedAt: 1,
        at: 2,
      },
      { method: 'GET', url: origin + '/missing/', error: 'net::ERR_FAILED', startedAt: 3, at: 4 },
    ],
    blockedRequests: [
      {
        method: 'GET',
        url: 'https://reports.example.test/view?r=token',
        reason: 'External requests are outside the local navigation validation.',
      },
      {
        method: 'POST',
        url: 'https://collector.example.test/track',
        reason: 'External requests are outside the local navigation validation.',
      },
    ],
    failedResponses: [],
    consoleErrors: [],
    sourceAborts: [],
    calls: [],
  };
  const classified = classifyNavigationObservations(report);
  assert.deepEqual(
    classified.hostedRequests.map((item) => [item.url, item.classification]),
    [['https://reports.example.test/view?r=token', 'hosted-external-read']],
  );
  assert.deepEqual(
    classified.unexpectedFailedRequests.map((item) => item.url),
    [origin + '/missing/'],
  );
  assert.deepEqual(
    classified.unexpectedBlockedRequests.map((item) => item.method),
    ['POST'],
  );
});
test("an authored reload with jQuery's cache: false is superseded by the replacement carrying the next `_` value only", () => {
  const sent = 'http://127.0.0.1:8787/fetchorderactivities?id=order&_=1700000000790';
  const scenario = (replacement) => {
    const report = fixture();
    report.failedRequests = [{ method: 'GET', url: sent, error: 'net::ERR_ABORTED', startedAt: 1502, at: 1600 }];
    report.sourceAborts = [
      {
        method: 'GET',
        url: sent,
        at: 1500,
        stack: 'Error: Authored XHR abort\nat De (http://127.0.0.1:8787/scripts/datatables.min.js:30:48604)',
      },
    ];
    report.calls = [{ method: 'GET', url: replacement, status: 200, at: 1700 }];
    return classifyNavigationObservations(report);
  };
  assert.equal(
    scenario('http://127.0.0.1:8787/fetchorderactivities/?id=order&_=1700000000791').sourceSupersededReads.length,
    1,
  );
  for (const other of [
    'http://127.0.0.1:8787/fetchorderactivities/?id=other&_=1700000000791',
    'http://127.0.0.1:8787/fetchorderactivities/?id=order&_=next',
  ])
    assert.equal(scenario(other).unexpectedFailedRequests.length, 1, other);
});

// An invented result of observeContext: the page's observed failed requests and the proofs that name them.
const quickPath = '/_portal/quickform-template-path/7c1f2f0e-52c7-4c0b-8a35-5b8b7b1f9d10';
const quickUrl = (control, record = 'first') =>
  `http://127.0.0.1:8787${quickPath}?entityid=${record}&entityname=x_parent&formname=Parent%20card&controlid=${control}`;
const quickFailure = (control) => ({ method: 'GET', url: quickUrl(control), error: 'net::ERR_ABORTED' });
const observedQuickViews = (lists) => ({
  pages: [
    {
      failedRequests: [
        { requestKey: '1', url: quickUrl('left') },
        { requestKey: '2', url: quickUrl('right') },
      ],
      quickViewReplacements: [],
      quickViewRemovals: [],
      ...lists,
    },
  ],
});
const quickReport = (...failedRequests) => ({ ...fixture(), failedRequests, sourceAborts: [] });

// @test-kind contract: classifyNavigationObservations lets one quick view proof of observeContext explain one failure.
test('a quick view proof of the observed context explains its failure in the list of the acceptance result', () => {
  for (const [list, classification] of [
    ['quickViewReplacements', 'bound-quick-view-replaced'],
    ['quickViewReplacements', 'page-quick-view-reloaded'],
    ['quickViewRemovals', 'page-quick-view-removed'],
  ]) {
    const observation = observedQuickViews({ [list]: [{ classification, requestKey: '1' }] });
    const report = quickReport(quickFailure('left'));
    const classified = classifyNavigationObservations(report, [], observation);
    assert.deepEqual(classified.unexpectedFailedRequests, [], classification);
    assert.deepEqual(classified[list], [{ classification, requestKey: '1', failureIndex: 0 }]);
    assert.equal(classifyNavigationObservations(report).unexpectedFailedRequests.length, 1);
    assert.equal(classifyNavigationObservations(report)[list], undefined);
  }
});

// @test-kind contract: classifyNavigationObservations lets one quick view proof of observeContext explain one failure.
test('a quick view proof explains neither another control nor a second failure', () => {
  const observation = observedQuickViews({
    quickViewReplacements: [{ classification: 'page-quick-view-reloaded', requestKey: '1' }],
  });
  const other = classifyNavigationObservations(quickReport(quickFailure('right')), [], observation);
  assert.equal(other.unexpectedFailedRequests.length, 1);
  assert.deepEqual(other.quickViewReplacements, []);
  const twice = classifyNavigationObservations(
    quickReport(quickFailure('left'), quickFailure('left')),
    [],
    observation,
  );
  assert.deepEqual(twice.unexpectedFailedRequests, [quickFailure('left')]);
  assert.equal(twice.quickViewReplacements.length, 1);
});

// @test-kind contract: a quick view proof of observeContext names one request by its whole address.
test('a quick view proof explains only the address it names, with every parameter in its place', () => {
  const left = quickUrl('left');
  const unexpected = (proven, failed) => {
    const observation = observedQuickViews({
      quickViewReplacements: [{ classification: 'page-quick-view-reloaded', requestKey: '1' }],
    });
    observation.pages[0].failedRequests = [{ requestKey: '1', url: proven }];
    const report = quickReport({ ...quickFailure('left'), url: failed });
    return classifyNavigationObservations(report, [], observation).unexpectedFailedRequests.length;
  };
  const others = [
    left.replace('controlid=left', 'controlid=right&controlid=left'),
    left + '&controlid=left',
    left + '&_=1700000000790',
    left.replace('?', '/?'),
  ];
  assert.equal(unexpected(left, left), 0);
  for (const other of others) {
    assert.equal(unexpected(left, other), 1, other);
    assert.equal(unexpected(other, left), 1, other);
  }
  // The observation holds its addresses as evidence shows them: without the value of a credential.
  assert.equal(unexpected(left + '&token=%5Bredacted%5D', left + '&token=invented'), 0);
});
