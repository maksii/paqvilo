// @test-kind contract: Paqvilo's page lifecycle observer: listener cleanup, attachment failures and its settle deadline
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { observeBrowserPolicyDiagnostics } from '../lib/browser-policy-diagnostics.mjs';
import { observePageLifecycle, observeContextLifecycle } from '../lib/page-lifecycle.mjs';

const options = { origin: 'http://127.0.0.1:8787' };
const listeners = (emitter) => emitter.eventNames().flatMap((name) => emitter.listeners(name));

test('an unsupported page attachment removes all request listeners', async () => {
  const page = new EventEmitter();
  page.context = () => ({
    newCDPSession: async () => {
      throw new Error('unsupported browser');
    },
  });
  await assert.rejects(observePageLifecycle(page, options), /unsupported browser/);
  assert.equal(listeners(page).length, 0);
});

test('document-observation initialization failure cleans lifecycle listeners and its CDP session', async () => {
  const page = new EventEmitter(),
    cdp = new EventEmitter();
  let detached = false;
  cdp.send = async (name) => {
    if (name === 'Page.enable') throw new Error('page closed');
  };
  cdp.detach = async () => {
    detached = true;
  };
  page.exposeBinding = async () => {};
  page.context = () => ({ newCDPSession: async () => cdp });
  await assert.rejects(observePageLifecycle(page, options), /page closed/);
  assert.equal(listeners(page).length, 0);
  assert.equal(listeners(cdp).length, 0);
  assert.equal(detached, true);
});

test('a failed future page attachment stays visible after its asynchronous setup finishes', async () => {
  const context = new EventEmitter();
  context.pages = () => [];
  const observer = await observeContextLifecycle(context, options);
  const page = new EventEmitter();
  page.context = () => ({
    newCDPSession: async () => {
      throw new Error('future attachment failed');
    },
  });
  context.emit('page', page);
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(observer.ready(), /future attachment failed/);
  await assert.rejects(observer.settle(), /future attachment failed/);
  await observer.dispose();
  assert.equal(listeners(context).length, 0);
  assert.equal(listeners(page).length, 0);
});

test('context settling bounds pending attachment by the same deadline as page work', async (t) => {
  // A mocked clock makes the deadline exact: a wall-clock bound fails whenever a busy runner stalls the event loop.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const context = new EventEmitter();
  context.pages = () => [];
  const observer = await observeContextLifecycle(context, options);
  let rejectAttachment;
  const page = new EventEmitter();
  page.context = () => ({
    newCDPSession: () =>
      new Promise((_resolve, reject) => {
        rejectAttachment = reject;
      }),
  });
  context.emit('page', page);
  try {
    const settling = observer.settle({ timeout: 30 });
    t.mock.timers.tick(30);
    const report = await settling;
    assert.equal(report.settled, false);
    assert.equal(report.passed, false);
    assert.equal(report.pendingAttachments, 1);
    assert.equal(report.waitedMs, 30, 'attachment does not escape the caller deadline');
  } finally {
    rejectAttachment(new Error('invented slow attachment failure'));
    await new Promise((resolve) => setImmediate(resolve));
    await observer.dispose();
  }
});

test('disposing a context observation does not wait for a page that never answers', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const context = new EventEmitter();
  context.pages = () => [];
  const observer = await observeContextLifecycle(context, options);
  const session = Promise.withResolvers();
  const page = new EventEmitter();
  page.context = () => ({ newCDPSession: () => session.promise });
  context.emit('page', page);
  let ended = false;
  const disposing = observer.dispose().then(() => (ended = true));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ended, false, 'an attachment that is about to end is still awaited');
  t.mock.timers.tick(3000);
  await disposing;
  // The late answer is still cleaned up.
  session.reject(new Error('invented late failure'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(listeners(page).length, 0);
  assert.equal(listeners(context).length, 0);
});

/** A page whose browser session answers only what `answers` lists; `opened` and `detached` count its sessions. */
function silentPage(answers = []) {
  const counts = { opened: 0, detached: 0 };
  const session = Object.assign(new EventEmitter(), {
    send: (name) => (answers.includes(name) ? Promise.resolve({ product: 'Edg/1.0' }) : new Promise(() => {})),
    detach: () => {
      counts.detached++;
      return new Promise(() => {});
    },
  });
  const page = Object.assign(new EventEmitter(), {
    mainFrame: () => ({}),
    frames: () => [],
    exposeBinding: async () => {},
    addInitScript: async () => {},
    context: () => ({
      newCDPSession: async () => {
        counts.opened++;
        return session;
      },
    }),
  });
  return { page, counts, session };
}

test('attaching to a page that never answers ends with an error, and its session is ended', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  /** Runs the mocked clock until `work` has ended, and tells how it ended and when. */
  const outcome = async (work) => {
    const started = Date.now();
    let ended;
    void work.then(
      () => (ended = 'resolved'),
      (error) => (ended = error.message),
    );
    for (let second = 0; second < 60 && ended === undefined; second++) {
      for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
      if (ended === undefined) t.mock.timers.tick(1000);
    }
    return [ended, Date.now() - started];
  };
  const unanswered = 'A page could not be observed: the browser did not answer.';
  for (const observe of [
    (page) => observePageLifecycle(page, options),
    (page) => observeContextLifecycle(Object.assign(new EventEmitter(), { pages: () => [page] }), options),
    (page) => observeBrowserPolicyDiagnostics(page, options),
  ]) {
    const { page, counts } = silentPage();
    assert.deepEqual(await outcome(observe(page)), [unanswered, 18_000], String(observe));
    assert.deepEqual(counts, { opened: 1, detached: 1 });
    assert.equal(page.listenerCount('request'), 0);

    // The session itself may be what the browser does not give; one that arrives late is ended.
    const late = Promise.withResolvers();
    const pending = silentPage();
    pending.page.context = () => ({ newCDPSession: () => late.promise });
    assert.deepEqual(await outcome(observe(pending.page)), [unanswered, 15_000], String(observe));
    late.resolve(pending.session);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(pending.counts.detached, 1, String(observe));
  }

  const { page } = silentPage([
    'Browser.getVersion',
    'Page.enable',
    'Network.enable',
    'Debugger.setSkipAllPauses',
    'Debugger.enable',
    'Log.enable',
  ]);
  const diagnostics = await observeBrowserPolicyDiagnostics(page, options);
  assert.deepEqual(await outcome(diagnostics.dispose()), ['resolved', 3000]);
});
