// @test-kind unproven: the caller of the Update inside an Associate is recorded for the create dialog of a subgrid only (insert-form-parent-permission.test.mjs); the recordings of the Web API's $ref and collection writes do not name a caller, and Mirage applies the same rule to them
// The sources, tables, names and rows are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ticketSite, rowId, CONTACT } from './support/ticket-forms-site.mjs';
import { pluginCatalogue, pluginPhaseRequiresCheckpoint, runPluginPhase } from '../lib/exported-plugins.mjs';

const RECORDER = 'Invented.Recorder';
const TICKET = rowId('d', 1),
  FIRST = rowId('a', 1),
  SECOND = rowId('a', 2),
  LINK = `x_tickets(${TICKET})/x_customerref/$ref`,
  TICKETS = `x_customers(${FIRST})/x_customer_tickets`;
const step = (message, entity, id) => ({
  id: rowId('9', id),
  enabled: true,
  entity,
  unfiltered: entity === null,
  message,
  stage: 20,
  rank: 1,
  mode: 0,
  supportedDeployment: 0,
  filteringAttributes: [],
  images: [],
  typeName: RECORDER,
  assemblyId: 'invented',
});
const guid = (value) => value?.value ?? value;

/** A site whose steps report each message with its depth and callers, and each stage 10 with the contact of the portal call. */
async function recordedSite(t) {
  const site = await ticketSite(t);
  const { store } = site.app;
  const seen = [],
    contacts = [];
  const handlers = new Map([
    [
      RECORDER,
      ({ context }) =>
        void seen.push({
          message: `${context.MessageName} ${context.Depth}`,
          users: [guid(context.UserId), guid(context.InitiatingUserId)],
        }),
    ],
  ]);
  const steps = [
    step('Create', 'x_ticket', 1),
    step('Update', 'x_ticket', 2),
    step('Update', 'x_customer', 3),
    step('Associate', null, 4),
    step('Disassociate', null, 5),
  ];
  const items = pluginCatalogue({ plugins: { steps }, handlers });
  store.setPluginPipeline(
    async (phase) => {
      const frame = await runPluginPhase({ ...phase, store, items, handlers });
      if (phase.stage === 10 && /^(?:create|update|associate|disassociate)$/.test(phase.operation))
        contacts.push(frame?.portalCallContactId ?? null);
      return frame;
    },
    () => true,
    (phase) => pluginPhaseRequiresCheckpoint(items, phase),
  );
  const send = async (method, path, body) => {
    seen.length = 0;
    contacts.length = 0;
    return (await site.api(`/_api/${path}`, method, body)).status;
  };
  return { site, seen, contacts, send };
}

test('every message of a portal link write runs as the application user in the portal call of the visitor', async (t) => {
  const { site, seen, contacts, send } = await recordedSite(t);
  const customer = (id) => ({ '@odata.id': `${site.app.url}/_api/x_customers(${id})` });
  const ticket = { '@odata.id': `${site.app.url}/_api/x_tickets(${TICKET})` };
  const callers = new Set();
  for (const [method, path, body, messages] of [
    ['PUT', LINK, customer(SECOND), ['Update 1']],
    ['POST', LINK, customer(FIRST), ['Update 1']],
    ['DELETE', LINK, undefined, ['Update 1']],
    ['POST', `${TICKETS}/$ref`, ticket, ['Associate 1', 'Update 2']],
    ['DELETE', `${TICKETS}(${TICKET})/$ref`, undefined, ['Disassociate 1', 'Update 2']],
    ['POST', TICKETS, { x_name: 'made' }, ['Update 1', 'Create 1', 'Associate 1', 'Update 2']],
  ]) {
    const label = `${method} ${path}`;
    assert.equal(await send(method, path, body), 204, label);
    assert.deepEqual(
      seen.map(({ message }) => message),
      messages,
      label,
    );
    assert.deepEqual(
      contacts,
      messages.map(() => CONTACT),
      label,
    );
    for (const { users } of seen) users.forEach((user) => callers.add(user));
  }
  assert.equal(callers.size, 1, 'one caller for every message');
  assert.ok(![undefined, null, CONTACT].includes([...callers][0]), 'the application user, not the contact');
});

// @test-kind contract: a link that the organization's own service writes is no portal call and keeps its caller
test('a link outside a portal request is no portal call', async (t) => {
  const { site, contacts } = await recordedSite(t);
  const { store } = site.app;
  const c = { identity: { admin: true }, portal: false, caller: null, method: 'POST', headers: {} };
  await store.transact(() =>
    store.recordPipeline.associateInternal(c, 'x_customer', SECOND, 'x_customer_tickets', [TICKET], {
      authorized: true,
    }),
  );
  assert.equal(site.ticket('Ticket 1').x_customerref.id, SECOND);
  assert.deepEqual(contacts, [null, null]);
});
