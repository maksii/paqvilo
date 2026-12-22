// A Web API call that names a platform message without a handler answers 404, as recorded for the messages a hosted Web API
// was asked for. A mistyped name answers the same, so the diagnostics list names the message as not simulated.
import { PLATFORM_OPERATIONS } from './dataverse-operation-contracts.mjs';
import {
  PLATFORM_MESSAGES_UNRECORDED,
  PLATFORM_SDK_MESSAGES,
  PRIVATE_PLATFORM_MESSAGES_UNRECORDED,
} from './dataverse-sdk-message-catalogue.mjs';
import { CRM_FUNCTIONS } from './dataverse-conditions.mjs';
import { SOAP_MESSAGES } from './dataverse-soap.mjs';

const OVER_SOAP = new Set(SOAP_MESSAGES);
const PLATFORM_NAMES = new Set([
  ...PLATFORM_OPERATIONS.map(([, { Name }]) => Name),
  ...Object.keys(PLATFORM_SDK_MESSAGES),
  ...PLATFORM_MESSAGES_UNRECORDED,
  ...PRIVATE_PLATFORM_MESSAGES_UNRECORDED,
  ...SOAP_MESSAGES,
]);
// These contracts are functions of $filter, not operations to call.
for (const name of Object.keys(CRM_FUNCTIONS)) PLATFORM_NAMES.delete(name);
// The names each store has reported.
const reported = new WeakMap();

function report(store, name) {
  if (!reported.has(store)) reported.set(store, new Set());
  if (reported.get(store).has(name)) return;
  reported.get(store).add(name);
  store.onFinding?.({
    code: 'OPERATION_NOT_SIMULATED',
    severity: 'warning',
    operation: name,
    status: 404,
    message:
      `The Dataverse message '${name}' is not simulated as a Web API operation; the call answered 404.` +
      (OVER_SOAP.has(name) ? ' Mirage runs it over SOAP.' : ''),
  });
}

/**
 * Runs the request that calls the operation `name` (null: none) and reports a 404 when the platform has a message of that
 * name and `simulated(name)` is false. The answer stays as it is.
 */
export async function reportOperationGap(store, name, simulated, run) {
  if (!name || !PLATFORM_NAMES.has(name) || simulated(name)) return run();
  try {
    const answer = await run();
    if (answer?.status === 404) report(store, name);
    return answer;
  } catch (error) {
    if (error?.status === 404) report(store, name);
    throw error;
  }
}
