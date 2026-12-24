import { cloneStateData } from './state-clone.mjs';
import { systemClock, systemIds } from './runtime-clock.mjs';

// These qualified Unspecified stamps contain UTC clock values. Keep the wire
// representation separate from the internal stamp parsed in any local timezone.
const utcClockStamp = (value) =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value) ? value + 'Z' : value;

/** A nested SDK operation joins its caller's pipeline identity. Authored
 * OrganizationRequest.RequestId stays separate transport metadata. */
export function initializePluginOperation(frame, store, parent, { createdOn, requestId } = {}) {
  const values = parent?.values;
  frame.requestId ??= values?.RequestId?.value ?? requestId ?? (store?.ids ?? systemIds).uuid();
  frame.operationId ??= values?.OperationId?.value ?? frame.requestId;
  // The writes of a classic workflow keep the correlation of the operation that started it.
  frame.correlationId ??=
    values?.CorrelationId?.value ?? store?.flowChain?.correlationId ?? (store?.ids ?? systemIds).uuid();
  // Native OperationCreatedOn is whole seconds in every context (corpus: all 1736 occurrences).
  frame.createdOn ??=
    values?.OperationCreatedOn?.value ??
    createdOn ??
    new Date(Math.floor((store?.clock ?? systemClock).now() / 1000) * 1000).toISOString();
  frame.createdOn = utcClockStamp(frame.createdOn);
  frame.createdOnWire ??=
    values?.OperationCreatedOn?.$type === 'DateTime'
      ? cloneStateData(values.OperationCreatedOn)
      : {
          $type: 'DateTime',
          value: frame.asyncOperation ? frame.createdOn : String(frame.createdOn).replace(/Z$/, ''),
        };
}

/**
 * Runs the record operations of `fn` under the message that the platform sends for a request: they share its correlation
 * id and have it as their parent context. Recorded is its name; its stage and empty parameters are assumed. The message
 * belongs to this request alone, also while its transaction waits for another one.
 */
export const underPlatformMessage = (store, MessageName, fn) =>
  store.withOperationContext(() => runUnderMessage(store, MessageName, fn));

async function runUnderMessage(store, MessageName, fn) {
  const guid = (value) => ({ $type: 'Guid', value });
  const none = () => ({ $type: 'ParameterCollection', values: {} });
  const identity = {};
  initializePluginOperation(identity, store, null);
  const values = {
    MessageName,
    PrimaryEntityName: 'none',
    SecondaryEntityName: 'none',
    PrimaryEntityId: guid('00000000-0000-0000-0000-000000000000'),
    Stage: 30,
    Mode: 0,
    Depth: 1,
    IsInTransaction: true,
    IsolationMode: 2,
    RequestId: guid(identity.requestId),
    OperationId: guid(identity.operationId),
    CorrelationId: guid(identity.correlationId),
    OperationCreatedOn: identity.createdOnWire,
    InputParameters: none(),
    OutputParameters: none(),
    SharedVariables: none(),
    ParentContext: null,
  };
  const previous = store.pluginMainOperation;
  store.pluginMainOperation = { context: { $type: 'ExecutionContext', values }, depth: 1, exactDepth: true };
  try {
    return await fn();
  } finally {
    store.pluginMainOperation = previous;
  }
}
