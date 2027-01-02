import { AsyncLocalStorage } from 'node:async_hooks';
import { DataError } from './data-error.mjs';
import { copyPluginValueSource } from './plugin-value-provenance.mjs';
import { cloneStateData } from './state-clone.mjs';
import { asyncOriginParent } from './plugin-sdk-parent.mjs';

// Async callbacks retain their invocation, including after Promise.race has
// returned. A finished invocation must never re-enter the organization store.
const executions = new AsyncLocalStorage();
const storeViews = new WeakMap();
/** What the running operation on a record object keeps between its plug-in stages (exported-plugins.mjs). */
export const executionFrames = new WeakMap();
/** The cases chosen for the record object of the running operation, by step id (plugin-step-cases.mjs). */
export const stepChoices = new WeakMap();
const guardedValues = new WeakMap();

// Internal SDK adapters unwrap only after checking the exposed invocation scope.
export function pluginStoreScope(value) {
  const scope = storeViews.get(value);
  scope?.assertActive();
  return scope;
}

function expired() {
  throw new DataError(
    'The plug-in execution has completed; its asynchronous continuation cannot access the organization.',
    400,
    'LocalPluginExecutionExpired',
    { innerCode: '0x80040224' },
  );
}
const closedExecution = (candidate, invocation) =>
  candidate.closed && !(candidate !== invocation && candidate.recordHook && candidate.closeReason === 'completed');
function assertFrameActive(frame) {
  for (let current = frame; current; current = current.parent) if (closedExecution(current, frame)) expired();
}

function guardedScope(store, frame) {
  const memo = new WeakMap();
  const assertActive = () => assertFrameActive(frame);
  const input = (value) => {
    if (typeof value === 'function')
      return (...args) => {
        assertActive();
        const result = value(...args.map(guard));
        return result?.then
          ? result.then((answer) => guardedValues.get(answer) ?? answer)
          : (guardedValues.get(result) ?? result);
      };
    return guardedValues.get(value) ?? snapshot(value);
  };
  const guard = (value) => {
    if (!value || !['object', 'function'].includes(typeof value)) return value;
    if (memo.has(value)) return memo.get(value);
    // A separate proxy target lets frozen runtime clocks/IDs expose guarded
    // methods without violating non-configurable property invariants.
    let shadow;
    if (typeof value === 'function') shadow = (...args) => args;
    else if (Array.isArray(value)) shadow = [];
    else shadow = Object.create(Object.getPrototypeOf(value));
    const proxy = new Proxy(shadow, {
      apply(_target, receiver, args) {
        assertActive();
        return guard(Reflect.apply(value, guardedValues.get(receiver) ?? receiver, args.map(input)));
      },
      construct(_target, args) {
        assertActive();
        return guard(Reflect.construct(value, args.map(input)));
      },
      get(_target, name) {
        assertActive();
        const member = Reflect.get(value, name, value);
        if (typeof member === 'function')
          return (...args) => {
            assertActive();
            const result = Reflect.apply(member, value, args.map(input));
            return result?.then ? result.then(guard) : guard(result);
          };
        return guard(member);
      },
      set(_target, name, member) {
        assertActive();
        return Reflect.set(value, name, input(member));
      },
      deleteProperty(_target, name) {
        assertActive();
        return Reflect.deleteProperty(value, name);
      },
      defineProperty(_target, name, descriptor) {
        assertActive();
        if (!descriptor.configurable || descriptor.writable === false || descriptor.get || descriptor.set)
          throw new DataError(
            'Exposed plug-in state requires configurable writable data properties.',
            400,
            'LocalPluginStateMutationUnsupported',
          );
        return Reflect.defineProperty(value, name, {
          ...descriptor,
          writable: true,
          ...(Object.hasOwn(descriptor, 'value') ? { value: input(descriptor.value) } : {}),
        });
      },
      getOwnPropertyDescriptor(_target, name) {
        assertActive();
        if (Array.isArray(value) && name === 'length')
          return { value: value.length, writable: true, enumerable: false, configurable: false };
        const descriptor = Reflect.getOwnPropertyDescriptor(value, name);
        return descriptor
          ? {
              ...descriptor,
              configurable: true,
              ...(Object.hasOwn(descriptor, 'value') ? { value: guard(descriptor.value) } : {}),
            }
          : descriptor;
      },
      ownKeys() {
        assertActive();
        return Reflect.ownKeys(value);
      },
      getPrototypeOf() {
        assertActive();
        return Reflect.getPrototypeOf(value);
      },
      setPrototypeOf() {
        assertActive();
        throw new DataError(
          'Exposed plug-in state requires its existing prototype; prototype replacement is unsupported.',
          400,
          'LocalPluginStateMutationUnsupported',
        );
      },
      preventExtensions() {
        assertActive();
        throw new DataError(
          'Exposed plug-in state cannot be made immutable.',
          400,
          'LocalPluginStateMutationUnsupported',
        );
      },
    });
    memo.set(value, proxy);
    copyPluginValueSource(value, proxy);
    guardedValues.set(proxy, value);
    return proxy;
  };
  const snapshot = (value, seen = new WeakMap()) => {
    value = guardedValues.get(value) ?? value;
    if (!value || typeof value !== 'object') return value;
    if (seen.has(value)) return seen.get(value);
    const prototype = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return structuredClone(value);
    const result = Array.isArray(value) ? [] : {};
    copyPluginValueSource(value, result);
    seen.set(value, result);
    for (const key of Object.keys(value))
      Object.defineProperty(result, key, {
        value: snapshot(value[key], seen),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    return result;
  };
  const scope = { store, assertActive, guard, snapshot };
  const view = guard(store);
  storeViews.set(view, scope);
  return { ...scope, view };
}

export function pluginInvocationDepth(store) {
  for (let frame = executions.getStore(); frame; frame = frame.parent) if (frame.store === store) return frame.depth;
  return 0;
}

export function pluginInvocationParent(store) {
  for (let frame = executions.getStore(); frame; frame = frame.parent)
    if (frame.store === store && frame.context)
      return typeof frame.context === 'function' ? frame.context() : frame.context;
  return null;
}

/** An SDK child receives the server's per-step entry snapshot. In-flight
 * edits remain visible to their author and are published only on step return.
 * A step at Depth 2 or deeper keeps the outermost step as the parent of its own
 * requests, as dispatchSdkCall does (native depth: Create/10/dN < Create/40/d1 <
 * Create/30/d1); an asynchronous step's child starts a new root operation
 * (asyncOriginParent). */
export function pluginInvocationSdkParent(store) {
  let outermost = null;
  for (let frame = executions.getStore(); frame; frame = frame.parent)
    if (frame.store === store && frame.sdkContext) outermost = frame.sdkContext;
  return outermost ? asyncOriginParent(structuredClone(outermost)) : null;
}

export function pluginExecutionLifetime(
  store,
  depth = pluginInvocationDepth(store),
  context,
  { recordHook = false, sdkParentContext, refuseTransaction = null } = {},
) {
  const frame = { store, parent: executions.getStore(), closed: false, depth, context, recordHook, refuseTransaction };
  let scope;
  return {
    run: (fn) =>
      executions.run(frame, () => {
        if (!frame.entered) {
          frame.entered = true;
          if (frame.context)
            frame.sdkContext = sdkParentContext ? sdkParentContext() : cloneStateData(pluginInvocationParent(store));
        }
        return fn();
      }),
    assertActive: () => assertFrameActive(frame),
    /** The call has answered: work it queued for later opens its own transactions. */
    answered: () => {
      frame.refuseTransaction = null;
    },
    close: (reason = 'completed') => {
      if (frame.closed) return;
      frame.closed = true;
      frame.closeReason = reason;
    },
    exposed: (api) => {
      scope ??= guardedScope(store, frame);
      return scope.guard(api);
    },
    snapshot: (value) => (scope ? scope.snapshot(value) : value),
  };
}

/** A caller that cannot wait (a plug-in's SDK Execute) refuses a store transaction, whose answer is always a promise,
 * before any of its writes runs: refuseTransaction() is that refusal. */
export function assertTransactionAllowed(store) {
  let frame = executions.getStore();
  while (frame && frame.store !== store) frame = frame.parent;
  if (frame?.refuseTransaction) throw frame.refuseTransaction();
}

export function assertPluginExecutionActive(store) {
  const current = executions.getStore();
  for (let frame = current; frame; frame = frame.parent)
    if (frame.store === store && closedExecution(frame, current))
      throw new DataError(
        'The plug-in execution has completed; its asynchronous continuation cannot access the organization.',
        400,
        'LocalPluginExecutionExpired',
        {
          innerCode: '0x80040224',
        },
      );
}

const executionDepths = new AsyncLocalStorage();
const rootDepth = { value: 0 };
const executionDepth = () => executionDepths.getStore() ?? rootDepth;
// The nested plug-in Depth cap. Native depth39 and asyncLoop (two captures each): synchronous and asynchronous Create
// chains run to Depth 12, and the operation that would start Depth 13 fails with 0x80044182 (the whole synchronous
// chain rolls back).
export const PLUGIN_MAX_DEPTH = 12;
// Inside a background workflow job, its synchronous plug-ins and real-time children included, an operation at Depth 16
// runs and one at Depth 17 is refused (hosted workflow depth, two captures).
export const WORKFLOW_JOB_MAX_DEPTH = 16;
const PLUGIN_DEPTH_MESSAGE =
  'This workflow job was canceled because the workflow that started it included an infinite loop. Correct the workflow logic and try again. For information about workflow logic, see Help.';
/** The platform's infinite-loop fault for an operation past the Depth limit (code LocalPluginDepth for local callers). */
export const pluginDepthFault = () =>
  new DataError(PLUGIN_DEPTH_MESSAGE, 400, 'LocalPluginDepth', { innerCode: '0x80044182' });
// One Depth per synchronous execution chain, shared by CLR steps and JavaScript handlers (exported-plugins.mjs), so an
// alternating JS/CLR chain is capped at PLUGIN_MAX_DEPTH in total and each side reports the same contiguous Depth. The CLR driver
// carries the counter through awaited SDK calls without sharing it with unrelated requests.
export const pluginExecutionDepth = () => executionDepth().value;
export const enterPluginExecution = () => ++executionDepth().value;
export const leavePluginExecution = () => {
  executionDepth().value--;
};
/** The Depth of a record operation or message that starts here: 1 for a request, one more below a plug-in step or workflow run. */
export const pluginOperationDepth = (store) =>
  Math.max(
    pluginExecutionDepth(),
    pluginInvocationDepth(store),
    Number((store.pluginParentContext ?? pluginInvocationSdkParent(store))?.values?.Depth ?? 0),
  ) + 1;
/** The highest Depth of an operation here. */
export const pluginDepthLimit = () => executionDepth().limit ?? PLUGIN_MAX_DEPTH;
/** pluginOperationDepth of an operation that starts here; one past the limit is refused, whether or not a step runs on it. */
export function nextOperationDepth(store) {
  const depth = pluginOperationDepth(store);
  if (depth > pluginDepthLimit()) throw pluginDepthFault();
  return depth;
}
/** Runs `fn`, whose operations start one below `depth` (a classic workflow run at that Depth), also after it awaits. */
export const atPluginExecutionDepth = (depth, fn, limit = executionDepth().limit) =>
  executionDepths.run({ value: depth, limit }, fn);
