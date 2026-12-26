import { AsyncLocalStorage } from 'node:async_hooks';
// The store is `true` (legacy owned flag) or a request context (request-context.mjs). A context owns the host change slot
// only when its inBatch flag is set, so plain request contexts still queue their writes.
export const organizationContext = new AsyncLocalStorage();
const owning = (value) => {
  if (value && typeof value === 'object') return value.inBatch ? value : value.with({ inBatch: true });
  return true;
};
/** Runs fn as the owner of the host change slot ($batch, local administration), keeping the request context. */
export const runOwned = (fn) => organizationContext.run(owning(organizationContext.getStore()), fn);
/** True inside runOwned: a record write must not enter the host change queue again. */
export const ownsChange = () => {
  const value = organizationContext.getStore();
  return value === true || value?.inBatch === true;
};

/**
 * Runs a request's writes beside a write whose CLR step waits for a service: they commit in that step's callback queue
 * (data.mjs runPluginCallback) instead of waiting for the step. Undefined when no step waits, and for background work (no
 * request, or an asynchronous run), which keeps its turn.
 */
export const besideWaitingStep = (store, fn) =>
  organizationContext.getStore()?.mode === 'sync' ? store.runPluginCallback?.(fn) : undefined;

/** pluginVisible false: the boundary is the request's own, invisible to IsInTransaction (data.mjs transact). */
export async function runAtomic(api, fn, { pluginVisible = true } = {}) {
  const revision = api.changes?.current();
  const committedRevision = api.store.revision;
  const elasticSequence = api.store.elasticCommitSequence ?? 0;
  try {
    return await api.store.transact(fn, { isolated: true, cloneResult: false, pluginVisible });
  } catch (error) {
    // The rolled-back writes' committed events must not survive in the change log (a DELETE would read as deleted).
    await api.store.flushCommittedEvents?.();
    // Standard writes roll back. Elastic writes have independent commit semantics;
    // their preserved events are flushed by the store after restoring that state.
    // A request's top-level PreValidation can commit independent SDK writes. Its restored row version
    // includes those events, whereas a changeset rolls back to the original revision.
    // A service called by a CLR step can commit through a separate request before a change set fails.
    // Rewind to the restored committed graph in that case, preserving the independent change log entries.
    if ((api.store.elasticCommitSequence ?? 0) === elasticSequence)
      api.changes?.rewind(pluginVisible && api.store.revision === committedRevision ? revision : api.changes.current());
    throw error;
  }
}
