// Explicit organization-local action provider for https://learn.microsoft.com/en-us/connectors/azurequeues/.
// Queue Storage hides received messages. Unlike Service Bus, the last receipt still works after
// the visibility timeout until another receive replaces it, the message expires or it is deleted.
import { addMessage, heldMessage, liveMessages, receivable, takeMessages, WEEK_SECONDS } from './azure-queue-store.mjs';
import { validateQueueConnection } from './connection-settings.mjs';
import { DataError } from './data-error.mjs';

const fields = new Map([
  ['PutQueue', ['queueName']],
  ['ListQueues', []],
  ['PutMessage', ['queueName', 'message']],
  ['GetMessages', ['queueName', 'numofmessages', 'visibilitytimeout']],
  ['DeleteMessage', ['queueName', 'messageId', 'popreceipt']],
]);
const READS = new Set(['ListQueues', 'GetMessages']);
const operations = [...fields.keys()].flatMap((name) => [name, name + '_V2']);
const invalid = () => new DataError('Invalid Azure Queues action parameters.');
const date = (ms) => new Date(ms).toUTCString();

function actionName(binding, operationId, p) {
  if (!operations.includes(operationId) || !p || typeof p !== 'object' || Array.isArray(p)) throw invalid();
  const name = operationId.replace(/_V2$/, '');
  const allowed = [...fields.get(name)];
  if (name !== operationId) {
    allowed.push('storageAccountName');
    if (!binding.accounts.includes(p.storageAccountName))
      throw new DataError('Account outside the local queue connection.', 403, 'PermissionDenied');
  }
  if (Object.keys(p).some((key) => !allowed.includes(key))) throw invalid();
  if (name !== 'ListQueues' && p.queueName !== binding.queue)
    throw new DataError('Queue outside the local queue connection.', 403, 'PermissionDenied');
  return name;
}

function positive(value, maximum) {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  if (!Number.isInteger(value) || value < 1 || value > maximum) throw invalid();
  return value;
}

function putMessage(messages, message, now, ids) {
  if (typeof message !== 'string' || message.length === 0 || !message.isWellFormed()) throw invalid();
  addMessage(messages, { text: message, now, ids });
  return { statusCode: 201, body: null };
}

function receive(messages, { numofmessages = 1, visibilitytimeout = 30 }, now, ids) {
  const count = positive(numofmessages, 32);
  const visibilitySeconds = positive(visibilitytimeout, WEEK_SECONDS);
  const rows = takeMessages(messages, { count, visibilitySeconds, now, ids }).map(({ row, receipt }) => ({
    MessageId: row.id,
    InsertionTime: date(row.inserted),
    ExpirationTime: date(row.expires),
    PopReceipt: receipt,
    TimeNextVisible: date(row.visible),
    MessageText: row.text,
  }));
  return { statusCode: 200, body: { QueueMessagesList: { QueueMessage: rows } } };
}

function remove(messages, { messageId, popreceipt }) {
  if (typeof messageId !== 'string' || !messageId || typeof popreceipt !== 'string' || !popreceipt) throw invalid();
  messages.splice(heldMessage(messages, messageId, popreceipt), 1);
  return { statusCode: 204, body: null };
}

// The answer of an action that changes nothing now, or null. A flow that waits for messages runs these again and again.
function look(store, { key, queue }, name, p) {
  const messages = store.state.simulator?.azureQueues?.[key];
  if (name === 'ListQueues') return { statusCode: 200, body: messages ? [{ Name: queue }] : [] };
  if (name === 'GetMessages' && messages && !receivable(messages, store.clock.now())) return receive([], p);
  return null;
}
function act(store, { key, queue }, name, p) {
  const simulator = (store.state.simulator ??= {});
  const queues = (simulator.azureQueues ??= {});
  const existing = queues[key];
  if (name === 'PutQueue') {
    queues[key] ??= [];
    return { statusCode: existing ? 204 : 201, body: queue };
  }
  if (!existing) throw new DataError('Queue not found.', 404, 'QueueNotFound');
  const now = store.clock.now();
  const messages = (queues[key] = liveMessages(existing, now));
  switch (name) {
    case 'PutMessage':
      return putMessage(messages, p.message, now, store.ids);
    case 'GetMessages':
      return receive(messages, p, now, store.ids);
    case 'DeleteMessage':
      return remove(messages, p);
    default:
      throw invalid();
  }
}

export function azureQueueConnectors(connections, store) {
  const entries = new Map();
  for (const [id, entry] of Object.entries(connections ?? {})) {
    if (entry?.provider !== 'azure-queues') continue;
    validateQueueConnection(entry, 'connection');
    const { account, queue } = entry.settings.parameters;
    const endpoint = 'https://' + account + '.queue.core.windows.net';
    entries.set(id, { key: account + '/' + queue, queue, accounts: [account, endpoint, endpoint + '/'] });
  }
  if (!entries.size) return [];
  return [
    {
      id: 'azure-queues',
      connectors: ['shared_azurequeues'],
      operations,
      capability: {
        name: 'azure-queues',
        version: 1,
        kind: 'provider',
        level: 'behaviour',
        operations: [
          ...operations.map((name) => ({ name, level: 'behaviour' })),
          { name: 'nativeQueueParity', level: 'contract' },
        ],
        requires: ['store'],
        principal: 'none',
        stateOwner: 'state:simulator.azureQueues',
        lifecycle: 'per-call',
      },
      async invoke({ operationId, parameters = {} }, { connectionId, signal }) {
        const binding = entries.get(connectionId);
        if (!binding) throw new DataError('A local queue connection is required.', 409, 'ConnectionNotBound');
        if (!store?.transact) throw new DataError('A local store is required.', 503, 'ProviderUnavailable');
        const name = actionName(binding, operationId, parameters);
        signal?.throwIfAborted();
        const run = (work, options) =>
          store.transact(
            () => {
              signal?.throwIfAborted();
              return work(store, binding, name, parameters);
            },
            { nested: true, ...options },
          );
        const unchanged = READS.has(name)
          ? await run(look, { skipSaveIfUnchanged: true, lazyReadSnapshot: true })
          : null;
        return unchanged ?? run(act);
      },
    },
  ];
}
