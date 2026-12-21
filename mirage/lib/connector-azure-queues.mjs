// Explicit organization-local action provider for https://learn.microsoft.com/en-us/connectors/azurequeues/.
// Queue Storage hides received messages. Unlike Service Bus, the last receipt still works after
// the visibility timeout until another receive replaces it, the message expires or it is deleted.
import { createHash } from 'node:crypto';
import { validateQueueConnection } from './connection-settings.mjs';
import { DataError } from './data-error.mjs';

const weekSeconds = 7 * 24 * 60 * 60;
const fields = new Map([
  ['PutQueue', ['queueName']],
  ['ListQueues', []],
  ['PutMessage', ['queueName', 'message']],
  ['GetMessages', ['queueName', 'numofmessages', 'visibilitytimeout']],
  ['DeleteMessage', ['queueName', 'messageId', 'popreceipt']],
]);
const operations = [...fields.keys()].flatMap((name) => [name, name + '_V2']);
const invalid = () => new DataError('Invalid Azure Queues action parameters.');
const digest = (value) => createHash('sha256').update(value).digest('hex');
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
  if (Buffer.byteLength(message) > 64 * 1024)
    throw new DataError('A queue message cannot exceed 64 KiB.', 400, 'MessageTooLarge');
  messages.push({ id: ids.uuid(), text: message, inserted: now, expires: now + weekSeconds * 1000, visible: now });
  return { statusCode: 201, body: null };
}

function receive(messages, { numofmessages = 1, visibilitytimeout = 30 }, now, ids) {
  const count = positive(numofmessages, 32);
  const timeout = positive(visibilitytimeout, weekSeconds);
  const rows = [];
  for (const row of messages) {
    if (row.visible > now) continue;
    const receipt = ids.uuid();
    row.receiptDigest = digest(receipt);
    row.visible = now + timeout * 1000;
    rows.push({
      MessageId: row.id,
      InsertionTime: date(row.inserted),
      ExpirationTime: date(row.expires),
      PopReceipt: receipt,
      TimeNextVisible: date(row.visible),
      MessageText: row.text,
    });
    if (rows.length === count) break;
  }
  return { statusCode: 200, body: { QueueMessagesList: { QueueMessage: rows } } };
}

function remove(messages, { messageId, popreceipt }) {
  if (typeof messageId !== 'string' || !messageId || typeof popreceipt !== 'string' || !popreceipt) throw invalid();
  const index = messages.findIndex((row) => row.id === messageId);
  if (index === -1) throw new DataError('Queue message not found.', 404, 'MessageNotFound');
  if (messages[index].receiptDigest !== digest(popreceipt))
    throw new DataError('A current pop receipt is required.', 400, 'PopReceiptMismatch');
  messages.splice(index, 1);
  return { statusCode: 204, body: null };
}

function act(store, { key, queue }, name, p) {
  const simulator = (store.state.simulator ??= {});
  const queues = (simulator.azureQueues ??= {});
  const existing = queues[key];
  if (name === 'ListQueues') return { statusCode: 200, body: existing ? [{ Name: queue }] : [] };
  if (name === 'PutQueue') {
    queues[key] ??= [];
    return { statusCode: existing ? 204 : 201, body: queue };
  }
  if (!existing) throw new DataError('Queue not found.', 404, 'QueueNotFound');
  const now = store.clock.now();
  const messages = existing.filter((row) => row.expires > now);
  queues[key] = messages;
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
        return store.transact(
          () => {
            signal?.throwIfAborted();
            return act(store, binding, name, parameters);
          },
          { nested: true },
        );
      },
    },
  ];
}
