// @test-kind contract: a given-up quick view is proven only by its own address, completed through a page script or the verified refresh, or by the removal of its frame.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  reconcileQuickViewLoadedAgain,
  reconcileQuickViewMove,
  reconcileQuickViewReload,
  reconcileQuickViewRemoval,
  reconcileQuickViewReplacement,
} from '../lib/quick-view-replacements.mjs';

// The rows, events and ticks are those Chromium reported to mirage/test-browser/acceptance-quick-view-page-scripts.test.mjs
// (frame, loader and request names shortened, clocks relative to the page).
const origin = 'http://127.0.0.1:3000';
const REFRESH =
  '/_portal/quickform-template-path/7c1f2f0e-52c7-4c0b-8a35-5b8b7b1f9d10?entityid=first&entityname=publisher&entityprimarykeyname=publisherid&formname=Publisher&controlid=publisher-view';
const ADDRESS = REFRESH + '&isprofilepage=false&lang=en-US';
const ABORTED = 'net::ERR_ABORTED';
const MOVED = 'page-quick-view-moved';
const AGAIN = 'page-quick-view-loaded-again';
const REFRESHED = 'bound-quick-view-replaced';
const REMOVED = 'page-quick-view-removed';

const load = (n, frameId, observedTicks, startedTimestamp, more) => ({
  type: 'Document',
  method: 'GET',
  path: ADDRESS,
  requestId: `request-${n}`,
  loaderId: `loader-${n}`,
  frameId,
  observedTicks,
  startedTimestamp,
  ...more,
});
const html = { status: 200, mimeType: 'text/html' };
const unanswered = (failedTimestamp, failedObservedTicks) => ({
  failure: ABORTED,
  playwrightFailure: ABORTED,
  failedTimestamp,
  failedObservedTicks,
});
// A committed document whose body never ended: the browser's protocol reports no end for it.
const streaming = { ...html, playwrightFailure: ABORTED, responseTiming: '1 2' };
const refreshed = { path: REFRESH, quickViewRefresh: 'e'.repeat(64) };
const attached = (frameId, observedTicks) => ({
  event: 'frameAttached',
  frameId,
  parentFrameId: 'page',
  observedTicks,
});
const removed = (frameId, observedTicks) => ({ event: 'frameDetached', frameId, reason: 'remove', observedTicks });
const asked = (frameId, observedTicks, reason = 'initialFrameNavigation', path = ADDRESS) => ({
  event: 'frameRequestedNavigation',
  frameId,
  reason,
  path,
  observedTicks,
});
const commit = (frameId, n, observedTicks) => ({
  event: 'frameNavigated',
  frameId,
  parentFrameId: 'page',
  loaderId: `loader-${n}`,
  observedTicks,
});
const given = (cdpFrameId, startedTicks, endedTicks, status) => ({
  method: 'GET',
  path: ADDRESS,
  type: 'document',
  finished: false,
  cdpFrameId,
  startedTicks,
  endedTicks,
  status,
  ...(status ? { responseTiming: streaming.responseTiming } : {}),
});

// `aborts`: the given-up requests in the order of the page, with the classification each of them gets.
const RECORDED = {
  // Playwright cannot name the frame of the first request any more, and neither load had a response.
  'moved, then refreshed': () => ({
    rows: [
      load(1, 'a', 10.2, 0.0096, unanswered(0.0128, 15.1)),
      load(2, 'b', 15.9, 0.0133, unanswered(0.0181, 17.8)),
      load(3, 'b', 18, 0.0183, { ...html, ...refreshed, finishedTimestamp: 0.0194 }),
    ],
    events: [
      attached('a', 9.7),
      asked('a', 9.71),
      removed('a', 15.4),
      attached('b', 15.41),
      asked('b', 15.42),
      asked('b', 17.5, 'scriptInitiated', REFRESH),
      commit('b', 3, 19.6),
    ],
    aborts: [
      [given(undefined, 9.8, 15.1), MOVED],
      [given('b', 15.85, 17.8), REFRESHED],
    ],
  }),
  'moved, then refreshed after the commit': () => ({
    rows: [
      load(1, 'a', 4.4, 0.0039, unanswered(0.0098, 10.5)),
      load(2, 'b', 11, 0.0104, streaming),
      load(3, 'b', 14, 0.0142, { ...html, ...refreshed, finishedTimestamp: 0.0152 }),
    ],
    events: [
      attached('a', 4.2),
      asked('a', 4.35),
      removed('a', 10.8),
      attached('b', 10.81),
      asked('b', 10.82),
      commit('b', 2, 12.4),
      asked('b', 13.8, 'scriptInitiated', REFRESH),
      commit('b', 3, 16.1),
    ],
    aborts: [
      [given(undefined, 4.4, 10.5), MOVED],
      [given('b', 11, 16, 200), REFRESHED],
    ],
  }),
  'loaded again': () => ({
    rows: [
      load(1, 'a', 8.1, 0.0077, unanswered(0.0104, 10.8)),
      load(2, 'a', 10.9, 0.0106, { ...html, finishedTimestamp: 0.012 }),
    ],
    events: [attached('a', 7.9), asked('a', 7.91), asked('a', 10.7, 'scriptInitiated'), commit('a', 2, 12.8)],
    aborts: [[given('a', 8.1, 10.8), AGAIN]],
  }),
  'loaded again after the commit': () => ({
    rows: [load(1, 'a', 7.9, 0.0077, streaming), load(2, 'a', 11.1, 0.0112, { ...html, finishedTimestamp: 0.0122 })],
    events: [
      attached('a', 7.6),
      asked('a', 7.7),
      commit('a', 1, 10.3),
      asked('a', 10.8, 'scriptInitiated'),
      commit('a', 2, 12.9),
    ],
    aborts: [[given('a', 7.8, 12.9, 200), AGAIN]],
  }),
  'loaded again, then refreshed': () => ({
    rows: [
      load(1, 'a', 8.2, 0.0079, unanswered(0.0106, 10.7)),
      load(2, 'a', 10.9, 0.0108, unanswered(0.0128, 12.7)),
      load(3, 'a', 12.8, 0.0129, { ...html, ...refreshed, finishedTimestamp: 0.0136 }),
    ],
    events: [
      attached('a', 7.9),
      asked('a', 8.1),
      asked('a', 10.6, 'scriptInitiated'),
      asked('a', 12.69, 'scriptInitiated', REFRESH),
      commit('a', 3, 14.3),
    ],
    aborts: [
      [given('a', 8.2, 10.7), AGAIN],
      [given('a', 10.9, 12.7), REFRESHED],
    ],
  }),
  'loaded again, then moved': () => ({
    rows: [
      load(1, 'a', 7.8, 0.0077, streaming),
      load(2, 'a', 11, 0.0111, unanswered(0.0122, 12.4)),
      load(3, 'b', 12.95, 0.0128, { ...html, finishedTimestamp: 0.0137 }),
    ],
    events: [
      attached('a', 7.6),
      asked('a', 7.7),
      commit('a', 1, 10.3),
      asked('a', 10.7, 'scriptInitiated'),
      removed('a', 12.9),
      attached('b', 12.91),
      asked('b', 12.92),
      commit('b', 3, 14.1),
    ],
    aborts: [
      [given('a', 7.7, 12.8, 200), AGAIN],
      [given('a', 11, 12.4), MOVED],
    ],
  }),
};

// A page that does what a hosted one was recorded to do (2027-01-01, Bootstrap 3 site, standard data model): it moves
// the iframe and removes its container about 50 ms later.
const RECORDED_REMOVALS = {
  'moved, then removed while the document arrives': () => ({
    rows: [load(1, 'a', 9.4, 0.0095, streaming), load(2, 'b', 14.25, 0.0127, streaming)],
    events: [
      attached('a', 9),
      asked('a', 9.1),
      commit('a', 1, 11.9),
      removed('a', 14.2),
      attached('b', 14.21),
      asked('b', 14.22),
      commit('b', 2, 16.2),
      removed('b', 68.8),
    ],
    aborts: [
      [given('a', 9.4, 14, 200), MOVED],
      [given('b', 14.2, 69, 200), REMOVED],
    ],
  }),
  'moved, then removed before any answer': () => ({
    rows: [load(1, 'a', 4.7, 0.0041, unanswered(0.0098, 10.8)), load(2, 'b', 11.2, 0.0103, unanswered(0.0637, 63.9))],
    events: [
      attached('a', 4.3),
      asked('a', 4.31),
      removed('a', 10.9),
      attached('b', 10.91),
      asked('b', 10.92),
      removed('b', 64),
    ],
    aborts: [
      [given(undefined, 4.6, 10.8), MOVED],
      [given(undefined, 11.2, 63.8), REMOVED],
    ],
  }),
  'loaded again, then removed': () => ({
    rows: [load(1, 'a', 8.4, 0.0082, streaming), load(2, 'a', 11.95, 0.0112, unanswered(0.0133, 13.5))],
    events: [
      attached('a', 8.1),
      asked('a', 8.3),
      commit('a', 1, 10.9),
      asked('a', 11.9, 'scriptInitiated'),
      removed('a', 13.8),
    ],
    aborts: [
      [given('a', 8.4, 13.7, 200), AGAIN],
      [given('a', 11.9, 13.5), REMOVED],
    ],
  }),
};

/** The proofs of the given-up requests in turn, each by the one rule that accepts it. */
function proofsOf({ rows, events, aborts }) {
  const requests = aborts.map(([request]) => request);
  // The load that completed is a request of the page as well.
  const finished = rows.filter((row) => row.finishedTimestamp !== undefined && row.path === ADDRESS);
  requests.push(...finished.map(({ path, method }) => ({ path, method, type: 'document' })));
  return aborts.map(([request], index) => {
    const failure = { method: 'GET', errorText: ABORTED, requestKey: String(index), status: request.status };
    const evidence = { request, requests, rows, events, origin };
    const accepted = [
      reconcileQuickViewReplacement,
      reconcileQuickViewMove,
      reconcileQuickViewLoadedAgain,
      reconcileQuickViewReload,
      reconcileQuickViewRemoval,
    ]
      .map((reconcile) => reconcile(failure, evidence))
      .filter(Boolean);
    assert.ok(accepted.length <= 1, 'only one rule accepts a given-up load');
    return accepted[0] ?? null;
  });
}
const classifications = (observed) => proofsOf(observed).map((proof) => proof?.classification ?? null);

test('each given-up load is proven by the load of its own address that completed in the end', () => {
  for (const [name, recorded] of Object.entries(RECORDED)) {
    const observed = recorded();
    assert.deepEqual(
      classifications(observed),
      observed.aborts.map(([, classification]) => classification),
      name,
    );
    const last = observed.rows.at(-1);
    proofsOf(observed).forEach((proof, index) => {
      assert.equal(proof.requestId, observed.rows[index].requestId, name);
      assert.equal(proof.replacement.requestId, last.requestId, name);
      assert.equal(proof.replacement.compatibilitySha256, last.quickViewRefresh, name);
    });
  }
});

/** Every change leaves the first given-up load of the recording without a proof. */
function refuses(name, changes) {
  for (const [reason, change] of Object.entries(changes)) {
    const observed = RECORDED[name]();
    assert.ok(proofsOf(observed)[0], name);
    change(observed);
    assert.equal(classifications(observed)[0], null, `${name}: ${reason}`);
  }
}

/** Loads of one address in several iframes: `steps` are the frames in the order they go (`-a`) and come (`b`). */
function movedFrames(frames, steps, { gap = 0.01 } = {}) {
  const rows = frames.map((frameId, index) =>
    load(index + 1, frameId, 5 + index / 10, 0.005 + index / 1e4, unanswered(0.01, 10)),
  );
  const events = frames.map((frameId, index) => attached(frameId, 4 + index / 10));
  steps.forEach((step, index) => {
    const ticks = 10 + index * gap;
    if (step.startsWith('-')) return events.push(removed(step.slice(1), ticks));
    events.push(attached(step, ticks), asked(step, ticks), commit(step, rows.length + 1, ticks + 200));
    rows.push(
      load(rows.length + 1, step, ticks + 0.1, ticks / 1000 + 0.001, {
        ...html,
        finishedTimestamp: ticks / 1000 + 0.002,
      }),
    );
  });
  events.sort((a, b) => a.observedTicks - b.observedTicks);
  const aborts = frames.map((_, index) => [given(undefined, 5 + index / 10, 10)]);
  return proofsOf({ rows, events, aborts }).map((proof) => proof?.replacement?.frameId ?? null);
}

test('one new frame takes the place of one removed frame', () => {
  const both = ['a', 'b'];
  assert.deepEqual(movedFrames(both, ['-a', 'c', '-b', 'd']), ['c', 'd'], 'moved one after the other');
  assert.deepEqual(movedFrames(both, ['-a', '-b', 'c', 'd']), ['c', 'd'], 'moved together');
  assert.deepEqual(movedFrames(both, ['-a', '-b', 'c']), [null, null], 'one new frame cannot tell whose place it took');
  assert.deepEqual(movedFrames(both, ['-a', 'c', '-b']), ['c', null], 'the second one got no new frame');
  assert.deepEqual(movedFrames(['a', 'b', 'e'], ['-a', '-b', '-e', 'c', 'd']), [null, null, null]);
  // Removals further apart than one receipt are not one move, and a late frame belongs to none of them.
  assert.deepEqual(movedFrames(['a'], ['-a', 'c'], { gap: 5000 }), [null]);
  // Steps that reach from the first to the last, but not to all others, still give each new frame to one removal.
  const spread = movedFrames(['a', 'b', 'e'], ['-a', '-b', '-e', 'c', 'd', 'f'], { gap: 60 }).filter(Boolean);
  assert.equal(new Set(spread).size, spread.length);
});

test('a moved quick view needs the whole proof of the refresh that replaced its new frame', () => {
  const unproven = {
    'the refresh is not the verified script': ({ rows }) => {
      rows[2].quickViewRefresh = undefined;
    },
    'the refresh still loads': ({ rows }) => delete rows[2].finishedTimestamp,
    'the refresh failed': ({ rows }) => (rows[2].status = 503),
    'the refresh was redirected': ({ rows }) => (rows[2].redirected = true),
    'the refresh is no HTML': ({ rows }) => (rows[2].mimeType = 'application/json'),
    'the refresh shows another record': ({ rows, events }) => {
      rows[2].path = REFRESH.replace('entityid=first', 'entityid=second');
      events.find(({ path }) => path === REFRESH).path = rows[2].path;
    },
    'the refresh never committed': ({ events }) => events.pop(),
    'the refresh was not what the frame asked for': ({ events }) =>
      (events.find(({ path }) => path === REFRESH).path = null),
    'the frame was removed before the refresh committed': ({ events }) =>
      events.splice(-1, 0, removed('b', events.at(-1).observedTicks - 0.5)),
    'the frame asked for more before the refresh committed': ({ events }) =>
      events.splice(-1, 0, asked('b', events.at(-1).observedTicks - 0.5, 'scriptInitiated', null)),
    'another document loaded between': ({ rows }) =>
      rows.splice(2, 0, load('x', 'b', rows[2].observedTicks - 0.1, rows[2].startedTimestamp - 0.00005)),
    'the second load failed by itself': ({ rows }) => (rows[1].failure = 'net::ERR_CONNECTION_RESET'),
    'the iframe got another parent': ({ events }) =>
      (events.find((event) => event.event === 'frameAttached' && event.frameId === 'b').parentFrameId = 'other'),
    'the refresh committed below another parent': ({ events }) => (events.at(-1).parentFrameId = 'other'),
  };
  refuses('moved, then refreshed', {
    ...unproven,
    'the second load ended at another time': ({ rows }) => (rows[1].failedObservedTicks += 5000),
  });
  refuses('moved, then refreshed after the commit', unproven);
});

test('a quick view loaded again needs the same address, the same frame and nothing in between', () => {
  const unproven = {
    'no other load': ({ rows }) => rows.pop(),
    'in another frame': ({ rows }) => (rows[1].frameId = 'sibling'),
    'still loading': ({ rows }) => delete rows[1].finishedTimestamp,
    'the new load failed': ({ rows }) => (rows[1].status = 503),
    'the new load was given up': ({ rows }) => (rows[1].failure = ABORTED),
    'the new load is no HTML': ({ rows }) => (rows[1].mimeType = 'application/json'),
    'the new load was redirected': ({ rows }) => (rows[1].redirected = true),
    'the same document': ({ rows, events }) => {
      rows[1].loaderId = rows[0].loaderId;
      events.at(-1).loaderId = rows[0].loaderId;
    },
    'the user followed a link': ({ events }) => (events.at(-2).reason = 'anchorClick'),
    'the frame asked for another address': ({ events }) => (events.at(-2).path = null),
    'the frame was emptied in between': ({ events }) =>
      events.splice(-2, 0, asked('a', events.at(-2).observedTicks - 0.1, 'scriptInitiated', null)),
    'another document was shown in between': ({ events }) =>
      events.splice(-2, 0, commit('a', 'x', events.at(-2).observedTicks - 0.1)),
    'never committed': ({ events }) => events.pop(),
    'the frame was removed before the commit': ({ events }) =>
      events.splice(-1, 0, removed('a', events.at(-1).observedTicks - 0.5)),
    'the load ended at another time': ({ aborts }) => (aborts[0][0].endedTicks += 5000),
    'the load failed by itself': ({ rows }) => (rows[0].failure = 'net::ERR_CONNECTION_RESET'),
    'the first response was an error': ({ rows }) => Object.assign(rows[0], html, { status: 500 }),
  };
  refuses('loaded again', unproven);
  refuses('loaded again after the commit', {
    ...unproven,
    'the load ended before it was loaded again': ({ aborts }) => (aborts[0][0].endedTicks = 10.5),
  });
});

test('another address is a change of address, and the same address again is none', () => {
  for (const name of ['loaded again', 'loaded again after the commit']) {
    const observed = RECORDED[name]();
    observed.rows[1].path = ADDRESS.replace('en-US', 'de-DE');
    observed.events.at(-2).path = observed.rows[1].path;
    assert.deepEqual(classifications(observed), ['page-quick-view-reloaded'], name);
  }
  // The first load ends between the second request and its commit, but long after the request that would have ended it.
  const late = RECORDED['loaded again']();
  late.rows[1].finishedTimestamp = 2;
  late.events.at(-1).observedTicks = 2000;
  late.aborts[0][0].endedTicks = 900;
  late.rows[0].failedObservedTicks = 900;
  assert.deepEqual(classifications(late), [null]);
  // Two loads of the same address, and then another record: the frame was given another address in the end.
  const changed = RECORDED['loaded again']();
  const other = ADDRESS.replace('entityid=first', 'entityid=second');
  changed.aborts[0][0].endedTicks = 60;
  changed.rows[0].failedObservedTicks = 60;
  changed.aborts.push([given('a', 10.9, 150)]);
  changed.rows[1] = load(2, 'a', 10.9, 0.0106, unanswered(0.15, 150));
  changed.rows.push(load(3, 'a', 150.2, 0.1502, { ...html, path: other, finishedTimestamp: 0.16 }));
  changed.events.splice(-1, 1, asked('a', 149.9, 'scriptInitiated', other), commit('a', 3, 161));
  assert.deepEqual(classifications(changed), ['page-quick-view-reloaded', 'page-quick-view-reloaded']);
});

test('each given-up load of a removed quick view has its own proof, and all of them name the removal', () => {
  for (const [name, recorded] of Object.entries(RECORDED_REMOVALS)) {
    const observed = recorded();
    const expected = observed.aborts.map(([, classification]) => classification);
    assert.deepEqual(classifications(observed), expected, name);
    const last = observed.rows.at(-1);
    proofsOf(observed).forEach((proof, index) => {
      assert.equal(proof.requestId, observed.rows[index].requestId, name);
      assert.equal(proof.replacement, undefined, name);
      assert.deepEqual([proof.removal.requestId, proof.removal.frameId], [last.requestId, last.frameId], name);
      assert.equal(proof.parentFrameId, 'page', name);
    });
  }
});

test('the removal of a quick view explains no other end of its load', () => {
  const refused = {
    'no removal': ({ events }) => events.pop(),
    'the frame changed its process': ({ events }) => (events.at(-1).reason = 'swap'),
    'the frame was emptied before': ({ events }) => events.splice(-1, 0, asked('b', 60, 'scriptInitiated', null)),
    'the frame showed another document before': ({ events }) => events.splice(-1, 0, commit('b', 'x', 60)),
    'the startup refresh had started': ({ events }) => events.splice(-1, 0, asked('b', 60, 'scriptInitiated', REFRESH)),
    'another document was requested': ({ rows }) => rows.push(load('x', 'b', 60, 0.06)),
    'the load ended long before the removal': ({ rows, aborts }) => {
      aborts[1][0].endedTicks -= 5000;
      rows[1].failedObservedTicks = aborts[1][0].endedTicks;
    },
    'the document was an error': ({ rows }) => (rows[1].status = 503),
    'the document was no HTML': ({ rows }) => Object.assign(rows[1], { status: 200, mimeType: 'application/json' }),
    'the load failed by itself': ({ rows }) => (rows[1].failure = 'net::ERR_CONNECTION_RESET'),
    'the load was complete': ({ rows }) => (rows[1].finishedTimestamp = 0.05),
    'an earlier document of the frame was an error': ({ rows }) =>
      rows.unshift(load('x', 'b', 2, 0.002, { ...html, status: 503, finishedTimestamp: 0.003 })),
    'an earlier load of the frame failed by itself': ({ rows }) =>
      rows.unshift(load('x', 'b', 2, 0.002, { failure: 'net::ERR_CONNECTION_RESET' })),
    'another frame took its place': ({ rows, events }) => {
      events.push(attached('c', 69));
      rows.push(load(3, 'c', 69.2, 0.069, { ...html, path: ADDRESS.replace('entityid=first', 'entityid=second') }));
    },
    'another frame shows the control already': ({ rows, events }) => {
      events.splice(-1, 0, attached('c', 30));
      rows.push(load(3, 'c', 30.2, 0.03, { ...html, path: ADDRESS.replace('entityid=first', 'entityid=second') }));
    },
  };
  for (const name of ['moved, then removed while the document arrives', 'moved, then removed before any answer'])
    for (const [reason, change] of Object.entries(refused)) {
      const observed = RECORDED_REMOVALS[name]();
      change(observed);
      assert.deepEqual(classifications(observed), [null, null], `${name}: ${reason}`);
    }
  // Another control in the same page, and the same control long after the removal, are other quick views.
  for (const [at, path] of [
    [30, ADDRESS.replace('controlid=publisher-view', 'controlid=contact-view')],
    [5000, ADDRESS],
  ]) {
    const observed = RECORDED_REMOVALS['moved, then removed while the document arrives']();
    observed.events.push(attached('c', at));
    observed.events.sort((a, b) => a.observedTicks - b.observedTicks);
    observed.rows.push(load(3, 'c', at + 0.2, at / 1000, { ...html, path }));
    assert.deepEqual(classifications(observed), [MOVED, REMOVED], path);
  }
});

test('loads of one address without a response stay unproven when the two records of the page disagree', () => {
  const observed = RECORDED['loaded again, then refreshed']();
  observed.rows.splice(1, 0, load('x', 'other', 9, 0.009));
  assert.deepEqual(classifications(observed), [null, null]);
});

test('a refresh after another record of the frame stays unproven', () => {
  const observed = RECORDED['loaded again, then refreshed']();
  observed.rows[0].path = ADDRESS.replace('entityid=first', 'entityid=second');
  assert.equal(classifications(observed)[1], null);
});
