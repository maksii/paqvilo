// @test-kind contract: Paqvilo's pack connector outbox hook: a pack stand-in for a messaging connector (Outlook, Teams) records what it would send as a capture-only outbox entry; nothing is sent
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { createOutbox } from '../lib/outbox.mjs';

const pack = {
  id: 'x-mail',
  connectors: {
    shared_office365: {
      operations: {
        // An invented stand-in for Send an email (V2): it records the message and answers as the connector would.
        SendEmailV2: async ({ parameters }, context) => {
          const entry = await context.outbox.capture({
            channel: 'outlook',
            to: String(parameters['emailMessage/To']).split(';'),
            subject: parameters['emailMessage/Subject'],
            body: parameters['emailMessage/Body'],
            bodyType: 'html',
          });
          return { statusCode: 200, body: { id: entry.id } };
        },
      },
    },
  },
};

test('a pack connector records an e-mail in the outbox with its connector source and the call correlation', async () => {
  const store = await new DataStore({ state: emptyState() }).init();
  const outbox = createOutbox({ store });
  const runtime = createConnectorRuntime({
    store,
    packs: [pack],
    outbox,
    connections: { shared_office365: { provider: 'pack:x-mail' } },
  });
  const answer = await runtime.invoke({
    connectorId: 'shared_office365',
    operationId: 'SendEmailV2',
    parameters: {
      'emailMessage/To': 'a@example.test;b@example.test',
      'emailMessage/Subject': 'Invented subject',
      'emailMessage/Body': '<p>Hello</p>',
    },
    context: { caller: 'flow', correlationId: 'corr-mail-1', actionPath: 'Send_an_email' },
  });
  assert.equal(answer.statusCode, 200);
  const [entry] = outbox.list({ channel: 'outlook' });
  assert.equal(answer.body.id, entry.id);
  assert.deepEqual(entry.to, ['a@example.test', 'b@example.test']);
  assert.equal(entry.subject, 'Invented subject');
  assert.equal(entry.bodyType, 'html');
  assert.equal(entry.correlationId, 'corr-mail-1');
  assert.deepEqual(entry.source, { kind: 'connector', id: 'shared_office365/SendEmailV2' });
  assert.equal(entry.state, 'queued');
});

test('without an outbox the pack connector context has none', async () => {
  let seen;
  const runtime = createConnectorRuntime({
    packs: [
      {
        id: 'x-none',
        connectors: {
          x_mail: {
            operations: {
              Send: (request, context) => {
                seen = context.outbox;
                return { statusCode: 200, body: {} };
              },
            },
          },
        },
      },
    ],
    connections: { x_mail: { provider: 'pack:x-none' } },
  });
  await runtime.invoke({ connectorId: 'x_mail', operationId: 'Send', context: { caller: 'flow' } });
  assert.equal(seen, null);
});
