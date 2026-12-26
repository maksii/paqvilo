import { AsyncLocalStorage } from 'node:async_hooks';

const operations = new AsyncLocalStorage();
const defaults = new WeakMap();

export const storeOperationFields = [
  'pluginInTransaction',
  'pluginRollbackBoundary',
  'pluginReadOnly',
  'pluginParentContext',
  'pluginExecutionUserId',
  // The user a platform main operation's delegated write runs as (Assign's owner Update as SYSTEM); changes UserId only.
  'pluginPlatformUserId',
  'pluginSdkTag',
  // A named message's main operation, the SDK wrapper and the SDK request count belong to the request that runs them.
  'pluginMainOperation',
  'pluginSdkWrapper',
  'pluginSdkRequests',
  'pluginRequestId',
  'pluginReadLane',
  'rowTransaction',
  'stateTracker',
  'committedEventCandidates',
  'flowChain',
  // The write that started the running real-time workflow: the parent context of the workflow's own writes.
  'workflowOperation',
  'pluginODataChangeset',
];

// Work the operation started keeps this frame for as long as it lives (a timer, a worker): a closed frame lets go of the
// values, which hold the rollback copy and the row journal of a transaction.
const close = (frame) => {
  frame.closed = true;
  frame.values = null;
};
// The nearest operation that still runs. A timer that arms the next one inside its own operation (a flow that polls)
// would otherwise add one closed ancestor each time.
const running = () => {
  let frame = operations.getStore();
  while (frame?.closed) frame = frame.parent;
  return frame;
};
const active = (store) => {
  for (let frame = running(); frame; frame = frame.parent) if (frame.store === store && !frame.closed) return frame;
  return null;
};
const values = (store) => {
  const frame = active(store);
  if (frame) return frame.values;
  if (!defaults.has(store)) defaults.set(store, {});
  return defaults.get(store);
};

export const hasStoreOperationContext = (store) => Boolean(active(store));
export const storeOperationValue = (store, name) => values(store)[name];
export const setStoreOperationValue = (store, name, value) => {
  values(store)[name] = value;
};

/** Runs work that belongs to no operation of its caller. */
export const outsideStoreOperations = (fn) => operations.run(null, fn);

/** Each operation owns its mutable pipeline capabilities. A nested SDK call
 * joins its caller; a queued transaction opens a fresh child after its turn
 * starts. Closed asynchronous ancestors never supply a later request's state. */
export function withStoreOperationContext(store, fn, { fresh = false } = {}) {
  if (!fresh && active(store)) return fn();
  const frame = { store, parent: running(), values: { ...values(store) }, closed: false };
  let result;
  try {
    result = operations.run(frame, fn);
    if (typeof result?.then === 'function')
      return Promise.resolve(result).finally(() => {
        close(frame);
      });
    return result;
  } catch (error) {
    close(frame);
    throw error;
  } finally {
    if (typeof result?.then !== 'function') close(frame);
  }
}
