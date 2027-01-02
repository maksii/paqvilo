// @test-kind contract: delayed quick-view reconciliation requires the browser's consecutive child-document lifecycle.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  reconcileQuickViewAssetReplacement,
  reconcileQuickViewMove,
  reconcileQuickViewReload,
  reconcileQuickViewReplacement,
} from '../lib/quick-view-replacements.mjs';

function observedReplacement() {
  const origin = 'http://127.0.0.1:3000';
  const path = '/_portal/quickform-template-path/ef44fc0f-2cab-46e1-9817-767b0445b22a';
  const binding = '?entityid=fixture&entityname=book&formname=Book&controlid=detail&entityprimarykeyname=bookid';
  const common = { type: 'Document', method: 'GET', frameId: 'child', status: 200, mimeType: 'text/html' };
  const before = {
    ...common,
    path: path + binding + '&isprofilepage=false&lang=en-US',
    requestId: 'request-1',
    loaderId: 'loader-1',
    startedTimestamp: 1,
    observedTicks: 100,
  };
  const successor = {
    ...common,
    path: path + binding,
    requestId: 'request-2',
    loaderId: 'loader-2',
    startedTimestamp: 1.2,
    finishedTimestamp: 1.9,
    observedTicks: 200,
    quickViewRefresh: 'e'.repeat(64),
  };
  const childCommit = { event: 'frameNavigated', frameId: 'child', parentFrameId: 'parent' };
  const events = [
    { ...childCommit, loaderId: before.loaderId, observedTicks: 120 },
    {
      event: 'frameRequestedNavigation',
      frameId: 'child',
      reason: 'scriptInitiated',
      path: successor.path,
      observedTicks: 180,
    },
    { ...childCommit, loaderId: successor.loaderId, observedTicks: 800 },
  ];
  const request = {
    method: 'GET',
    path: before.path,
    type: 'document',
    cdpFrameId: 'child',
    startedTicks: 102,
    endedTicks: 798,
    finished: false,
  };
  const failure = { method: 'GET', errorText: 'net::ERR_ABORTED', requestKey: '1', status: 200 };
  const reconcile = () => reconcileQuickViewReplacement(failure, { origin, request, rows, events });
  const rows = [before, successor];
  return { before, successor, request, rows, events, reconcile };
}

test('the initial document abort must belong to the successor commit', () => {
  const { before, request, events, reconcile } = observedReplacement();
  assert.equal(reconcile()?.replacement.requestId, 'request-2');
  request.endedTicks = 185;
  events[2].observedTicks = 210;
  assert.equal(reconcile(), null, 'abort before the replacement send');
  request.endedTicks = 208;
  before.failure = 'net::ERR_ABORTED';
  before.failedTimestamp = 1.1;
  before.failedObservedTicks = 207;
  assert.equal(reconcile(), null, 'browser network abort before the replacement send');
  before.failedTimestamp = 1.21;
  assert.equal(reconcile()?.replacement.requestId, 'request-2');
  request.endedTicks = 799;
  events[2].observedTicks = 800;
  assert.equal(reconcile(), null, 'browser network abort long before the replacement commit');
  before.failedObservedTicks = 798;
  assert.equal(reconcile()?.replacement.requestId, 'request-2');
  events[0].parentFrameId = 'other-parent';
  assert.equal(reconcile(), null, 'different parent frame');
});

test('an intervening event in the same child frame invalidates a delayed replacement', () => {
  const { successor, rows, events, reconcile } = observedReplacement();
  events.splice(2, 0, { ...events[1], observedTicks: 260 });
  assert.equal(reconcile(), null, 'another requested navigation');
  events[2] = { ...events[3], loaderId: 'another-document', observedTicks: 280 };
  assert.equal(reconcile(), null, 'another committed document');
  events[2] = { event: 'frameDetached', frameId: 'child', observedTicks: 290 };
  assert.equal(reconcile(), null, 'frame detach');
  events.splice(2, 1);
  rows.push({ ...successor, requestId: 'request-3', startedTimestamp: 1.3, observedTicks: 300 });
  assert.equal(reconcile(), null, 'another dispatched document request');
});

test('a configured head asset cancelled in the first completed quick view requires an exact successful reload', () => {
  const { before, successor, rows, events } = observedReplacement();
  before.finishedTimestamp = 1.15;
  const path = '/_sim-local/head/1.js';
  const abort = {
    frameId: before.frameId,
    loaderId: before.loaderId,
    requestId: 'old-asset',
    path,
    type: 'Script',
    method: 'GET',
    startedTimestamp: 1.16,
    observedTicks: 165,
    failure: 'net::ERR_ABORTED',
    failedTimestamp: 1.1998,
    failedObservedTicks: 199,
  };
  const reloaded = {
    frameId: successor.frameId,
    loaderId: successor.loaderId,
    requestId: 'new-asset',
    path,
    type: 'Script',
    method: 'GET',
    status: 200,
    startedTimestamp: 2,
    finishedTimestamp: 2.1,
  };
  const failure = { method: 'GET', errorText: 'net::ERR_ABORTED', requestKey: '2' };
  const request = {
    cdpFrameId: before.frameId,
    path,
    type: 'script',
    finished: false,
    startedTicks: 164,
    endedTicks: 197,
  };
  const reconcile = () =>
    reconcileQuickViewAssetReplacement(failure, {
      origin: 'http://127.0.0.1:3000',
      request,
      rows: [...rows, abort, reloaded],
      events,
    });
  assert.equal(reconcile()?.classification, 'bound-quick-view-asset-reloaded');
  assert.equal(reconcile()?.replacement.requestId, 'new-asset');
  for (const [object, field, value] of [
    [request, 'path', '/unexpected.js'],
    [abort, 'failedTimestamp', 1.17],
    [abort, 'status', 503],
    [before, 'finishedTimestamp', undefined],
    [successor, 'quickViewRefresh', undefined],
    [successor, 'path', successor.path.replace('fixture', 'other-record')],
    [reloaded, 'frameId', 'sibling'],
    [reloaded, 'status', 404],
    [reloaded, 'finishedTimestamp', undefined],
  ]) {
    const previous = object[field];
    object[field] = value;
    assert.equal(reconcile(), null, field);
    object[field] = previous;
  }
  assert.equal(reconcile()?.requestId, 'old-asset');
});

/** A page script gave the frame a new URL while its first document was loading: that document never answered. */
function observedReload() {
  const origin = 'http://127.0.0.1:3000';
  const form = '/_portal/quickform-template-path/ef44fc0f-2cab-46e1-9817-767b0445b22a';
  const binding = (record, control = 'detail') =>
    `?entityid=${record}&entityname=book&formname=Book&controlid=${control}&entityprimarykeyname=bookid`;
  const document = { type: 'Document', method: 'GET', frameId: 'child' };
  const before = {
    ...document,
    path: form + binding('first'),
    requestId: 'request-1',
    loaderId: 'loader-1',
    startedTimestamp: 1,
    observedTicks: 100,
    failure: 'net::ERR_ABORTED',
  };
  const successor = {
    ...document,
    path: form + binding('second'),
    requestId: 'request-2',
    loaderId: 'loader-2',
    status: 200,
    mimeType: 'text/html',
    startedTimestamp: 1.2,
    finishedTimestamp: 1.3,
    observedTicks: 200,
  };
  const requested = (path, observedTicks) => ({
    event: 'frameRequestedNavigation',
    frameId: 'child',
    reason: 'scriptInitiated',
    path,
    observedTicks,
  });
  const commit = {
    event: 'frameNavigated',
    frameId: 'child',
    parentFrameId: 'parent',
    loaderId: successor.loaderId,
    observedTicks: 290,
  };
  const events = [requested(successor.path, 190), commit];
  const request = {
    method: 'GET',
    path: before.path,
    type: 'document',
    cdpFrameId: 'child',
    startedTicks: 101,
    endedTicks: 192,
    finished: false,
  };
  const failure = { method: 'GET', errorText: 'net::ERR_ABORTED', requestKey: '1' };
  const rows = [before, successor];
  const evidence = { origin, request, rows, events };
  return {
    form,
    binding,
    before,
    successor,
    requested,
    commit,
    request,
    failure,
    rows,
    events,
    evidence,
    reload: () => reconcileQuickViewReload(failure, evidence),
  };
}

test('a page reload of the same control in the same frame is recorded with the record it showed', () => {
  const { failure, evidence, reload, successor, events } = observedReload();
  assert.equal(reconcileQuickViewReplacement(failure, evidence), null, 'the strict rule does not accept it');
  const proof = reload();
  assert.equal(proof.classification, 'page-quick-view-reloaded');
  assert.equal(proof.control, 'detail');
  assert.equal(proof.record, 'first');
  assert.equal(proof.requestId, 'request-1');
  assert.equal(proof.replacement.requestId, 'request-2');
  assert.equal(proof.replacement.record, 'second');
  assert.equal(proof.replacement.status, 200);
  events[0].reason = 'reload';
  assert.ok(reload(), 'location.reload() is a page reload too');
  successor.loaderId = 'loader-1';
  assert.equal(reload(), null, 'the same document is no replacement');
});

test('several URL changes in a row end in one completed reload', () => {
  const { form, binding, successor, requested, rows, events, reload } = observedReload();
  const between = {
    type: 'Document',
    method: 'GET',
    frameId: 'child',
    path: form + binding('between'),
    requestId: 'request-1b',
    loaderId: 'loader-1b',
    startedTimestamp: 1.1,
    observedTicks: 150,
    failure: 'net::ERR_ABORTED',
  };
  rows.splice(1, 0, between);
  events.unshift(requested(between.path, 140));
  // The abort of the first document belongs to the first change, and the last change is the one that completed.
  assert.equal(reload().replacement.requestId, successor.requestId);
  between.path = form + binding('between', 'other');
  events[0].path = between.path;
  assert.equal(reload(), null, 'another control was loaded in between');
});

test('a given-up load that had its 200 answer is proven like one without an answer', () => {
  const { before, failure, reload } = observedReload();
  Object.assign(before, { status: 200, mimeType: 'text/html' });
  failure.status = 200;
  assert.equal(reload()?.status, 200);
});

test('an abort without a completed reload of the same control stays a failure', () => {
  const refused = {
    'no successor': ({ rows }) => rows.pop(),
    'successor still loading': ({ successor }) => delete successor.finishedTimestamp,
    'successor failed': ({ successor }) => (successor.status = 503),
    'successor is no HTML': ({ successor }) => (successor.mimeType = 'application/json'),
    'successor was redirected': ({ successor }) => (successor.redirected = true),
    'another control': ({ form, binding, successor, events }) => {
      successor.path = form + binding('second', 'other');
      events[0].path = successor.path;
    },
    'another form path': ({ binding, successor, events }) => {
      successor.path = '/_portal/quickform-template-path/0b0e4a4f-3a52-4c55-9a3d-6f8f0c3f7a11' + binding('second');
      events[0].path = successor.path;
    },
    'another frame': ({ successor }) => (successor.frameId = 'sibling'),
    'the frame was removed': ({ events }) =>
      events.splice(1, 0, { event: 'frameDetached', frameId: 'child', observedTicks: 250 }),
    'the user followed a link': ({ events }) => (events[0].reason = 'anchorClick'),
    'never committed': ({ events }) => events.pop(),
    'a network error instead of an abort': ({ failure }) => (failure.errorText = 'net::ERR_CONNECTION_RESET'),
    'the first document failed': ({ before }) => (before.status = 500),
    'the first load was answered with something else than HTML': ({ before }) =>
      Object.assign(before, { status: 200, mimeType: 'application/json' }),
    'the browser reports another status': ({ failure }) => (failure.status = 500),
    'the last address answered 404': ({ successor }) => (successor.status = 404),
    'a load between failed': ({ rows, form, binding }) =>
      rows.splice(1, 0, {
        ...rows[0],
        path: form + binding('broken'),
        requestId: 'request-1c',
        loaderId: 'loader-1c',
        startedTimestamp: 1.05,
        status: 503,
        failure: undefined,
      }),
    'the last load never finished after an earlier completed one': ({ rows, successor }) =>
      rows.push({
        ...successor,
        requestId: 'request-3',
        loaderId: 'loader-3',
        startedTimestamp: 1.4,
        finishedTimestamp: undefined,
      }),
    'the frame ends on an address nobody set': ({ events, form, binding }) =>
      (events[0].path = form + binding('unset')),
    'no navigation was asked for': ({ events }) => events.shift(),
    'the frame was emptied in between': ({ events, requested }) => events.unshift(requested('about:blank', 185)),
    'the frame was removed after the completed load': ({ events }) =>
      events.push({ event: 'frameDetached', frameId: 'child', observedTicks: 900 }),
    'the last address is no quick view address': ({ successor, events }) => {
      successor.path += '&extra=1';
      events[0].path = successor.path;
    },
  };
  for (const [name, change] of Object.entries(refused)) {
    const observed = observedReload();
    assert.ok(observed.reload(), name);
    change(observed);
    assert.equal(observed.reload(), null, name);
  }
});

/** The iframe moves from its first frame to `count` further ones; the last one completes the same address. */
function observedMove(count = 1) {
  const { before, request, failure, origin } = { ...observedReload(), origin: 'http://127.0.0.1:3000' };
  const attached = (frameId, observedTicks) => ({
    event: 'frameAttached',
    frameId,
    parentFrameId: 'parent',
    observedTicks,
  });
  const rows = [before];
  const events = [attached('child', 90)];
  request.endedTicks = 191;
  for (let index = 1; index <= count; index++) {
    const at = 100 + index * 90;
    const from = rows.at(-1);
    Object.assign(from, { failure: 'net::ERR_ABORTED', finishedTimestamp: undefined });
    events.push({ event: 'frameDetached', frameId: from.frameId, reason: 'remove', observedTicks: at });
    events.push(attached(`moved-${index}`, at + 1));
    rows.push({
      ...before,
      failure: undefined,
      frameId: `moved-${index}`,
      requestId: `request-moved-${index}`,
      loaderId: `loader-moved-${index}`,
      status: 200,
      mimeType: 'text/html',
      startedTimestamp: 1 + index / 10,
      finishedTimestamp: 1.05 + index / 10,
      observedTicks: at + 2,
    });
  }
  const shown = rows.at(-1);
  const commit = { event: 'frameNavigated', frameId: shown.frameId, parentFrameId: 'parent', loaderId: shown.loaderId };
  events.push({ ...commit, observedTicks: 900 });
  const move = () => reconcileQuickViewMove(failure, { request, rows, events, origin });
  return { before, shown, request, failure, rows, events, move };
}

test('a quick view whose iframe a script moved is proven by the same address in the frame that took its place', () => {
  const proof = observedMove().move();
  assert.equal(proof.classification, 'page-quick-view-moved');
  assert.equal(proof.control, 'detail');
  assert.equal(proof.requestId, 'request-1');
  assert.equal(proof.frameId, 'child');
  assert.equal(proof.replacement.requestId, 'request-moved-1');
  assert.equal(proof.replacement.frameId, 'moved-1');
  assert.equal(observedMove(3).move().replacement.requestId, 'request-moved-3', 'moved again while it loaded');
});

test('a removed quick view without the same completed address in its place stays a failure', () => {
  const refused = {
    'the iframe was only removed': ({ rows }) => rows.pop(),
    'another address': ({ shown }) => (shown.path += '&other=1'),
    'still loading': ({ shown }) => delete shown.finishedTimestamp,
    'the new load failed': ({ shown }) => (shown.status = 503),
    'the new load was given up': ({ shown }) => (shown.failure = 'net::ERR_ABORTED'),
    'in another parent': ({ events }) => (events[2].parentFrameId = 'other'),
    'inserted much later': ({ events }) => (events[2].observedTicks += 5000),
    'inserted before the removal': ({ events }) => events.splice(1, 2, events[2], events[1]),
    'the frame changed its process': ({ events }) => (events[1].reason = 'swap'),
    'never committed': ({ events }) => events.pop(),
    'the request ended at another time': ({ request }) => (request.endedTicks = 2000),
    'a network error instead of an abort': ({ failure }) => (failure.errorText = 'net::ERR_CONNECTION_RESET'),
    'the first document failed': ({ before }) => (before.status = 500),
  };
  for (const [name, change] of Object.entries(refused)) {
    const observed = observedMove();
    assert.ok(observed.move(), name);
    change(observed);
    assert.equal(observed.move(), null, name);
  }
});
