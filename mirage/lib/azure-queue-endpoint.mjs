// The Queue service REST operations over the messages the flow Queues connector uses (azure-queue-store.mjs).
// https://learn.microsoft.com/rest/api/storageservices/queue-service-rest-api
import { isDeepStrictEqual } from 'node:util';
import { AzureStorageError } from './azure-storage-errors.mjs';
import {
  addMessage,
  heldMessage,
  liveMessages,
  receivable,
  takeMessages,
  updateMessage,
  WEEK_SECONDS,
} from './azure-queue-store.mjs';
import {
  bodyOf,
  integerParameter,
  metadataHeaders,
  metadataOf,
  xml,
  xmlReply,
  xmlText,
  xmlValues,
} from './azure-storage-http.mjs';
import { validBlobContainer } from './storage-settings.mjs';

const MAX_BODY = 512 * 1024; // 64 KiB of text, escaped
const fail = (code, detail) => new AzureStorageError(code, detail);
const date = (ms) => new Date(ms).toUTCString();

function existing(queues, key) {
  if (!Object.hasOwn(queues, key)) throw fail('QueueNotFound');
  return queues[key];
}
async function textOf(req) {
  const body = (await bodyOf(req, MAX_BODY)).toString('utf8');
  if (!body) return undefined;
  if (!/<QueueMessage>/.test(body)) throw fail('InvalidXmlDocument');
  return xmlValues(body, 'MessageText')[0] ?? '';
}
// A client tells a receipt that is no longer current (404) from text that never was one (400).
const RECEIPT = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
function indexOfHeld(messages, id, receipt) {
  if (!receipt) throw fail('InvalidQueryParameterValue', 'popreceipt is required.');
  if (!RECEIPT.test(receipt)) throw fail('PopReceiptMismatch');
  try {
    return heldMessage(messages, id, receipt);
  } catch (error) {
    throw error.code === 'PopReceiptMismatch' ? fail('MessageNotFound') : error;
  }
}

/** route(request) of the Queue service; origin() is the endpoint's own address, for listings. */
export function queueRoutes({ store, origin }) {
  const change = (fn) =>
    store.transact(
      () => {
        const simulator = (store.state.simulator ??= {});
        simulator.azureQueues ??= {};
        simulator.azureQueueMetadata ??= {};
        return fn(simulator.azureQueues, simulator.azureQueueMetadata);
      },
      { incremental: true, nested: true },
    );
  const stateOf = (section) => store.state.simulator?.[section] ?? {};
  // Whether a request has anything to write. While a transaction is queued or running, a flow's for example, the answer can
  // still change, so the look takes its place behind it. It commits nothing.
  const look = async (fn) => {
    const answer = () => fn(stateOf('azureQueues'), stateOf('azureQueueMetadata'));
    if (!store.transactionPending()) return answer();
    return store.transact(answer, {
      nested: true,
      skipSaveIfUnchanged: true,
      cloneResult: false,
      lazyReadSnapshot: true,
    });
  };
  const withMessages = (key, fn) =>
    change((queues) => {
      const now = store.clock.now();
      const messages = (queues[key] = liveMessages(existing(queues, key), now));
      return fn(messages, now);
    });

  const messageXml = (row, { receipt, text = true } = {}) =>
    xml('QueueMessage', [
      xml('MessageId', row.id),
      xml('InsertionTime', date(row.inserted)),
      xml('ExpirationTime', date(row.expires)),
      receipt ? xml('PopReceipt', receipt) + xml('TimeNextVisible', date(row.visible)) : '',
      text ? xml('DequeueCount', row.dequeued ?? 0) + xml('MessageText', row.text) : '',
    ]);
  const messageList = (status, items) => xmlReply(status, xml('QueueMessagesList', items));

  function list({ account, query }) {
    const prefix = query.get('prefix') ?? '',
      after = Buffer.from(query.get('marker') ?? '', 'base64url').toString(),
      size = Math.min(integerParameter(query, 'maxresults', { min: 1, max: 1e9, fallback: 5000 }), 5000);
    const names = Object.keys(stateOf('azureQueues'))
      .filter((key) => key.startsWith(`${account}/`))
      .map((key) => key.slice(account.length + 1))
      .filter((name) => name.startsWith(prefix) && name > after)
      .sort((a, b) => (a < b ? -1 : 1));
    const page = names.slice(0, size);
    const metadata = (name) => {
      const values = (query.get('include') ?? '').includes('metadata')
        ? stateOf('azureQueueMetadata')[`${account}/${name}`]
        : null;
      return values
        ? xml(
            'Metadata',
            Object.entries(values).map(([key, value]) => xml(key, value)),
          )
        : '';
    };
    const content = [
      xml('Prefix', prefix),
      xml(
        'Queues',
        page.map((name) => xml('Queue', [xml('Name', name), metadata(name)])),
      ),
      xml('NextMarker', names.length > size ? Buffer.from(page.at(-1)).toString('base64url') : ''),
    ];
    return xmlReply(
      200,
      `<EnumerationResults ServiceEndpoint="${xmlText(origin())}/${account}/">${content.join('')}</EnumerationResults>`,
    );
  }
  const create = async (_request, key, req) => {
    const metadata = metadataOf(req);
    const held = (queues, all) => {
      if (!Object.hasOwn(queues, key)) return null;
      if (!isDeepStrictEqual({ ...all[key] }, metadata)) throw fail('QueueAlreadyExists');
      return { status: 204 };
    };
    // Clients repeat this before they send; a queue that is there is not written again.
    return (
      (await look(held)) ??
      change((queues, all) => {
        const found = held(queues, all);
        if (found) return found;
        queues[key] = [];
        all[key] = metadata;
        return { status: 201 };
      })
    );
  };
  const remove = (_request, key) =>
    change((queues, all) => {
      existing(queues, key);
      delete queues[key];
      delete all[key];
      return { status: 204 };
    });
  const properties = (_request, key) => {
    const messages = liveMessages(existing(stateOf('azureQueues'), key), store.clock.now());
    return {
      status: 200,
      headers: {
        ...metadataHeaders(stateOf('azureQueueMetadata')[key]),
        'x-ms-approximate-messages-count': messages.length,
      },
    };
  };
  const setMetadata = (_request, key, req) =>
    change((queues, all) => {
      existing(queues, key);
      all[key] = metadataOf(req);
      return { status: 204 };
    });

  const seconds = (query, name, fallback, min = 0) =>
    integerParameter(query, name, { min, max: name === 'messagettl' ? 999_999_999 : WEEK_SECONDS, fallback });
  async function put({ query }, key, req) {
    const text = (await textOf(req)) ?? '';
    const delaySeconds = seconds(query, 'visibilitytimeout', 0),
      ttlSeconds = seconds(query, 'messagettl', WEEK_SECONDS, -1);
    if (ttlSeconds === 0 || (ttlSeconds > 0 && delaySeconds >= ttlSeconds)) throw fail('InvalidVisibilityTimeout');
    return withMessages(key, (messages, now) => {
      const { row, receipt } = addMessage(messages, { text, ttlSeconds, delaySeconds, now, ids: store.ids });
      return messageList(201, [messageXml(row, { receipt, text: false })]);
    });
  }
  async function get({ query }, key) {
    const count = integerParameter(query, 'numofmessages', { min: 1, max: 32, fallback: 1 });
    if (query.get('peekonly') === 'true') {
      const now = store.clock.now();
      const visible = liveMessages(existing(stateOf('azureQueues'), key), now).filter((row) => row.visible <= now);
      return messageList(
        200,
        visible.slice(0, count).map((row) => messageXml(row)),
      );
    }
    const visibilitySeconds = seconds(query, 'visibilitytimeout', 30, 1);
    // An idle worker polls all the time: only a receive that changes something is a commit.
    if (!(await look((queues) => receivable(existing(queues, key), store.clock.now())))) return messageList(200, []);
    return withMessages(key, (messages, now) =>
      messageList(
        200,
        takeMessages(messages, { count, visibilitySeconds, now, ids: store.ids }).map(({ row, receipt }) =>
          messageXml(row, { receipt }),
        ),
      ),
    );
  }
  const clear = async (_request, key) =>
    (await look((queues) => existing(queues, key).length))
      ? withMessages(key, (messages) => {
          messages.length = 0;
          return { status: 204 };
        })
      : { status: 204 };
  const removeMessage = ({ query, path }, key) =>
    withMessages(key, (messages) => {
      messages.splice(indexOfHeld(messages, path[2], query.get('popreceipt')), 1);
      return { status: 204 };
    });
  async function update({ query, path }, key, req) {
    const text = await textOf(req),
      visibilitySeconds = seconds(query, 'visibilitytimeout', 0);
    return withMessages(key, (messages, now) => {
      const row = messages[indexOfHeld(messages, path[2], query.get('popreceipt'))];
      const receipt = updateMessage(row, { text, visibilitySeconds, now, ids: store.ids });
      return { status: 204, headers: { 'x-ms-popreceipt': receipt, 'x-ms-time-next-visible': date(row.visible) } };
    });
  }

  // Operations by `<method> <level>:<comp>`: [SAS resource type, permission letters, run(request, key, req)].
  const operations = {
    'GET service:list': ['s', 'l', list],
    'GET service:properties': ['s', 'r', () => xmlReply(200, xml('StorageServiceProperties', [xml('Cors', [])]))],
    'PUT queue:': ['c', 'cw', create],
    'DELETE queue:': ['c', 'd', remove],
    'GET queue:metadata': ['c', 'r', properties],
    'HEAD queue:metadata': ['c', 'r', properties],
    'PUT queue:metadata': ['c', 'w', setMetadata],
    'POST messages:': ['o', 'a', put],
    'GET messages:': ['o', 'pr', get],
    'DELETE messages:': ['o', 'd', clear],
    'PUT message:': ['o', 'u', update],
    'DELETE message:': ['o', 'p', removeMessage],
  };
  const LEVELS = ['service', 'queue', 'messages', 'message'];

  return function route(request) {
    const { method, query, account } = request;
    const path = request.path.filter(Boolean),
      [queue, messages] = path;
    const level = LEVELS[path.length] ?? 'other';
    const id = `${method} ${level}:${query.get('comp') ?? ''}`;
    const known = Object.hasOwn(operations, id) && (messages === undefined || messages === 'messages');
    const [type, listed, run] = known ? operations[id] : ['o', 'rwdlacup'];
    // Peeking needs the read permission and receiving the process permission.
    const receiving = query.get('peekonly') === 'true' ? 'r' : 'p';
    return {
      access: { type, permission: id === 'GET messages:' ? receiving : listed, queue },
      async run(req) {
        if (!known) throw fail('NotImplemented', `The local Queue endpoint does not support ${id}.`);
        if (queue !== undefined && !validBlobContainer(queue)) throw fail('InvalidResourceName');
        return run({ ...request, path }, `${account}/${queue}`, req);
      },
    };
  };
}
