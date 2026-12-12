// @test-kind contract: Lense's out-of-process frame watch (lense/frame-targets.mjs) on a scripted DevTools session: non-flat child commands and events, a frame always resumed, other targets left alone
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { watchFrameTargets } from '../lense/frame-targets.mjs';
import { liveTimers } from './helpers/live-timers.mjs';

// A parent session that records what it is sent and answers each child command through receivedMessageFromTarget.
function parentSession({ answer = () => ({}) } = {}) {
  const session = new EventEmitter();
  session.sent = [];
  session.send = async (method, params) => {
    session.sent.push({ method, params });
    if (method === 'Target.sendMessageToTarget') {
      const message = JSON.parse(params.message);
      session.sent.at(-1).child = message;
      const result = answer(message);
      queueMicrotask(() =>
        session.emit('Target.receivedMessageFromTarget', {
          sessionId: params.sessionId,
          message: JSON.stringify(result?.error ? { id: message.id, error: result.error } : { id: message.id, result }),
        }),
      );
    }
    return {};
  };
  return session;
}
const childCommands = (session, sessionId) =>
  session.sent.filter((item) => item.params?.sessionId === sessionId && item.child).map((item) => item.child.method);
const frameInfo = { type: 'iframe', targetId: 'frame-target', url: '' };

test('a frame target is instrumented through its non-flat session, then resumed', async () => {
  const parent = parentSession();
  const seen = [];
  let resolveDone;
  const done = new Promise((resolve) => (resolveDone = resolve));
  await watchFrameTargets(parent, async (child, info) => {
    seen.push(info.targetId);
    const tree = await child.send('Page.getFrameTree');
    assert.deepEqual(tree, {});
    // An event of the child target reaches the child session only.
    const events = [];
    child.on('Fetch.requestPaused', (params) => events.push(params.requestId));
    parent.emit('Target.receivedMessageFromTarget', {
      sessionId: 'child-1',
      message: JSON.stringify({ method: 'Fetch.requestPaused', params: { requestId: 'r1' } }),
    });
    parent.emit('Target.receivedMessageFromTarget', {
      sessionId: 'other',
      message: JSON.stringify({ method: 'Fetch.requestPaused', params: { requestId: 'r2' } }),
    });
    assert.deepEqual(events, ['r1']);
    resolveDone();
  });
  assert.deepEqual(parent.sent[0], {
    method: 'Target.setAutoAttach',
    params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: false, filter: [{ type: 'iframe' }] },
  });
  parent.emit('Target.attachedToTarget', { sessionId: 'child-1', targetInfo: frameInfo, waitingForDebugger: true });
  await done;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(seen, ['frame-target']);
  // Set up first, run last.
  assert.deepEqual(childCommands(parent, 'child-1'), ['Page.getFrameTree', 'Runtime.runIfWaitingForDebugger']);
});

test('a frame is resumed when its setup fails, and the failure is reported', async () => {
  const parent = parentSession({
    answer: (message) => (message.method === 'Fetch.enable' ? { error: { message: 'refused' } } : {}),
  });
  const errors = [];
  let resumed;
  const ran = new Promise((resolve) => (resumed = resolve));
  const send = parent.send;
  parent.send = async (method, params) => {
    const answer = await send(method, params);
    if (
      method === 'Target.sendMessageToTarget' &&
      JSON.parse(params.message).method === 'Runtime.runIfWaitingForDebugger'
    )
      resumed();
    return answer;
  };
  await watchFrameTargets(
    parent,
    async (child) => {
      await child.send('Fetch.enable', {});
    },
    { onError: (error) => errors.push(error.message) },
  );
  parent.emit('Target.attachedToTarget', { sessionId: 'child-2', targetInfo: frameInfo, waitingForDebugger: true });
  await ran;
  assert.deepEqual(errors, ['refused']);
});

test('a target that is not a frame is resumed and left; a detached frame session rejects its commands', async () => {
  const parent = parentSession();
  let child;
  const attached = new Promise((resolve) =>
    watchFrameTargets(parent, async (session) => {
      child = session;
      resolve();
    }),
  );
  parent.emit('Target.attachedToTarget', {
    sessionId: 'worker-1',
    targetInfo: { type: 'worker', targetId: 'worker' },
    waitingForDebugger: true,
  });
  parent.emit('Target.attachedToTarget', { sessionId: 'child-3', targetInfo: frameInfo, waitingForDebugger: false });
  await attached;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(childCommands(parent, 'worker-1'), ['Runtime.runIfWaitingForDebugger']);
  assert.ok(
    parent.sent.some((item) => item.method === 'Target.detachFromTarget' && item.params.sessionId === 'worker-1'),
  );
  // A frame that was not waiting is not asked to run.
  assert.deepEqual(childCommands(parent, 'child-3'), []);
  parent.emit('Target.detachedFromTarget', { sessionId: 'child-3' });
  assert.equal(child.closed, true);
  await assert.rejects(child.send('Page.enable'), /detached/);
});

const attachFrame = (parent, sessionId) =>
  parent.emit('Target.attachedToTarget', { sessionId, targetInfo: frameInfo, waitingForDebugger: false });
const deliver = (parent, sessionId, data) =>
  parent.emit('Target.receivedMessageFromTarget', { sessionId, message: JSON.stringify(data) });

test('sibling frames share one dispatch listener and isolate events and overlapping command IDs', async () => {
  const parent = new EventEmitter();
  const commands = [];
  parent.send = async (method, params) => {
    if (method === 'Target.sendMessageToTarget') commands.push(params);
  };
  const children = [];
  const seen = [];
  const stop = await watchFrameTargets(parent, async (child) => {
    children.push(child);
    child.on('Network.dataReceived', ({ requestId }) => seen.push([child.sessionId, requestId]));
  });
  for (let i = 0; i < 8; i++) attachFrame(parent, 'frame-' + i);
  assert.equal(parent.listenerCount('Target.receivedMessageFromTarget'), 1);
  assert.equal(parent.listenerCount('Target.detachedFromTarget'), 1);
  const replies = children.map((child) => child.send('Page.getFrameTree'));
  for (const { sessionId, message } of commands.reverse()) {
    deliver(parent, sessionId, { id: JSON.parse(message).id, result: { frame: sessionId } });
  }
  assert.deepEqual(
    await Promise.all(replies),
    children.map((child) => ({ frame: child.sessionId })),
  );
  parent.emit('Target.detachedFromTarget', { sessionId: 'frame-3' });
  for (const id of ['frame-3', 'frame-4', 'unknown'])
    deliver(parent, id, { method: 'Network.dataReceived', params: { requestId: 'request' } });
  assert.deepEqual(seen, [['frame-4', 'request']]);
  assert.equal(children[3].closed, true);
  assert.equal(children[4].closed, false);
  await stop();
});

test('disabling the watch keeps replies flowing until acknowledged, then ends outstanding child commands locally', async (t) => {
  const timers = liveTimers(t, import.meta.resolve('../lense/frame-targets.mjs'));
  const parent = new EventEmitter();
  const disabled = Promise.withResolvers();
  parent.send = async (method, params) => {
    if (method === 'Target.setAutoAttach' && !params.autoAttach) await disabled.promise;
  };
  let child;
  const stop = await watchFrameTargets(parent, async (session) => {
    child = session;
  });
  attachFrame(parent, 'child');
  const answered = child.send('Page.enable');
  const abandoned = child.send('Network.enable');
  assert.equal(timers.size, 2);
  const stopping = stop();
  deliver(parent, 'child', { id: 1, result: { ok: true } });
  assert.deepEqual(await answered, { ok: true });
  assert.equal(timers.size, 1);
  disabled.resolve();
  await stopping;
  assert.equal(child.closed, true);
  await assert.rejects(abandoned, /detached/);
  assert.equal(timers.size, 0);
  assert.deepEqual(parent.eventNames(), []);
});

test('a refused watch leaves no listeners and a refused disable keeps the live child reachable until detach', async () => {
  const parent = new EventEmitter();
  parent.send = async () => {
    throw new Error('refused');
  };
  await assert.rejects(
    watchFrameTargets(parent, async () => {}),
    /refused/,
  );
  assert.deepEqual(parent.eventNames(), []);
  parent.send = async (method, params) => {
    if (method === 'Target.setAutoAttach' && !params.autoAttach) throw new Error('refused');
  };
  let child;
  const stop = await watchFrameTargets(parent, async (session) => {
    child = session;
  });
  attachFrame(parent, 'child');
  const reply = child.send('Page.enable');
  await stop();
  assert.equal(child.closed, false);
  deliver(parent, 'child', { id: 1, result: { enabled: true } });
  assert.deepEqual(await reply, { enabled: true });
  parent.emit('Target.detachedFromTarget', { sessionId: 'child' });
  assert.equal(child.closed, true);
  assert.deepEqual(parent.eventNames(), []);
});

test('a parent session closing ends even nested watches without detaching the browser or another session', async () => {
  const parent = parentSession();
  const nested = Promise.withResolvers();
  await watchFrameTargets(parent, async (child) => {
    await watchFrameTargets(child, async (grandchild) => nested.resolve(grandchild));
  });
  attachFrame(parent, 'child');
  deliver(parent, 'child', {
    method: 'Target.attachedToTarget',
    params: { sessionId: 'grandchild', targetInfo: frameInfo, waitingForDebugger: false },
  });
  const grandchild = await nested.promise;
  const sent = parent.sent.length;
  parent.emit('close');
  assert.equal(grandchild.closed, true);
  assert.equal(parent.sent.length, sent);
  assert.deepEqual(parent.eventNames(), []);
});

test('a frame arriving during a refused disable is resumed and released without instrumentation', async () => {
  const parent = parentSession();
  const disabled = Promise.withResolvers();
  const send = parent.send;
  parent.send = async (method, params) => {
    if (method === 'Target.setAutoAttach' && !params.autoAttach) await disabled.promise;
    return send(method, params);
  };
  const seen = [];
  const stop = await watchFrameTargets(parent, async (child) => seen.push(child.sessionId));
  const stopping = stop();
  parent.emit('Target.attachedToTarget', { sessionId: 'late', targetInfo: frameInfo, waitingForDebugger: true });
  disabled.reject(new Error('refused'));
  await stopping;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(seen, []);
  assert.deepEqual(childCommands(parent, 'late'), ['Runtime.runIfWaitingForDebugger']);
  assert.deepEqual(
    parent.sent.filter(({ method }) => method === 'Target.detachFromTarget').map(({ params }) => params.sessionId),
    ['late'],
  );
  assert.deepEqual(parent.eventNames(), []);
});

test('parent detach during disable clears a late frame resume without awaiting a protocol reply', async (t) => {
  const timers = liveTimers(t, import.meta.resolve('../lense/frame-targets.mjs'));
  const parent = new EventEmitter();
  const disabled = Promise.withResolvers();
  const sent = [];
  parent.send = async (method, params) => {
    sent.push(method);
    if (method === 'Target.setAutoAttach' && !params.autoAttach) await disabled.promise;
  };
  const stop = await watchFrameTargets(parent, async () => {});
  const stopping = stop();
  parent.emit('Target.attachedToTarget', { sessionId: 'late', targetInfo: frameInfo, waitingForDebugger: true });
  assert.equal(timers.size, 1);
  parent.emit('close');
  assert.equal(timers.size, 0);
  assert.deepEqual(parent.eventNames(), []);
  disabled.reject(new Error('detached'));
  await stopping;
  assert.deepEqual(sent, ['Target.setAutoAttach', 'Target.setAutoAttach', 'Target.sendMessageToTarget']);
});
