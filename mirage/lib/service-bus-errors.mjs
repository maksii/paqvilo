// Every failure the local Service Bus endpoint reports, in one table: the AMQP condition a link or an outcome carries and the
// status code of a management reply. The SDKs derive their failure reason from the condition.
import { CODE, described, sym } from './amqp-client.mjs';

const FAILURES = Object.freeze({
  // Codes of the local message bus (message-bus.mjs)
  MessageLockLost: { condition: 'com.microsoft:message-lock-lost', status: 410 },
  MessageNotFound: { condition: 'com.microsoft:message-not-found', status: 500 },
  InvalidRequest: { condition: 'amqp:invalid-field', status: 400 },
  InvalidEntity: { condition: 'amqp:invalid-field', status: 400 },
  InvalidOperation: { condition: 'amqp:not-allowed', status: 400 },
  SessionLockLost: { condition: 'com.microsoft:session-lock-lost', status: 410 },
  SessionCannotBeLocked: { condition: 'com.microsoft:session-cannot-be-locked', status: 410 },
  // Codes of the endpoint itself
  AuthFailed: { condition: 'com.microsoft:auth-failed', status: 401 }, // a refused $cbs token
  NoMessages: { condition: 'com.microsoft:message-not-found', status: 204 }, // a peek past the last message
  NoSessions: { condition: 'com.microsoft:session-not-found', status: 204 }, // a list past the last session
  Timeout: { condition: 'com.microsoft:timeout', status: 408 },
  EntityExists: { condition: 'com.microsoft:entity-already-exists', status: 409 },
  EntityNotFound: { condition: 'amqp:not-found', status: 404 },
  Unauthorized: { condition: 'amqp:unauthorized-access', status: 401 },
  NotAllowed: { condition: 'amqp:not-allowed', status: 400 },
  NotImplemented: { condition: 'amqp:not-implemented', status: 501 },
  MessageTooLarge: { condition: 'amqp:link:message-size-exceeded', status: 400 },
  // Codes of the connection
  HandleInUse: { condition: 'amqp:session:handle-in-use', status: 400 },
  Framing: { condition: 'amqp:connection:framing-error', status: 400 },
  Closing: { condition: 'amqp:connection:forced', status: 503 },
});
const INTERNAL = Object.freeze({ condition: 'amqp:internal-error', status: 500 });

/** A failure the peer may read: a code of the table above and a message without secrets. */
export class ServiceBusError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ServiceBusError';
    this.code = code;
  }
}

/** { condition, status, message } for any error; one that is not in the table keeps its detail out of the reply. */
export function failureOf(error) {
  const known = Object.hasOwn(FAILURES, error?.code ?? '') ? FAILURES[error.code] : null;
  if (known) return { ...known, message: error.message };
  return { ...INTERNAL, message: 'The local endpoint could not process the request.' };
}
export function errorValue(error) {
  const { condition, message } = failureOf(error);
  return described(CODE.error, [sym(condition), message]);
}
