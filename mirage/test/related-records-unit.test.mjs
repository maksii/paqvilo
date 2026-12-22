// @test-kind contract: one associate or disassociate request of a dialog or subgrid is one local unit, so a refused row leaves the others unchanged; the hosted service was not recorded
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { assemblyXml, pluginId, stepXml } from './plugin-fixture.mjs';
import { ticketSite, rowId } from './support/ticket-forms-site.mjs';

const CUSTOMER = rowId('a', 1);
const request = (relationship, table, ids) => ({
  Target: { LogicalName: 'x_customer', Id: CUSTOMER },
  Relationship: { SchemaName: relationship },
  RelatedEntities: ids.map((id) => id && { LogicalName: table, Id: id }),
});
const at = (position, bad, good) => good.toSpliced(position, 0, bad);

test('associate and disassociate change all rows of a request or none', async (t) => {
  const site = await ticketSite(t);
  const call = (action, ...args) => site.api(`/_services/${action}/site`, 'POST', request(...args));
  const tags = () => site.rows('x_customer_x_tag').map((row) => row.x_tagid);
  const customers = () => site.rows('x_ticket').map((row) => row.x_customerref?.id ?? null);
  const customersBefore = customers();
  const good = [rowId('b', 1), rowId('b', 2)];

  for (const position of [0, 1, 2]) {
    assert.equal(
      (await call('entity-lookup-associate', 'x_customer_tag', 'x_tag', at(position, rowId('b', 9), good))).status,
      404,
    );
    for (const malformed of ['not-a-guid', null, '']) {
      const refused = await call('entity-lookup-associate', 'x_customer_tag', 'x_tag', at(position, malformed, good));
      assert.equal(refused.status, 400, `${malformed} at ${position}`);
      assert.equal(refused.json.InnerError?.Code ?? refused.json.Code, 'Invalid_Request');
    }
    assert.deepEqual(tags(), [], `no link is left with the refused row at ${position}`);
  }
  assert.equal((await call('entity-lookup-associate', 'x_customer_tag', 'x_tag', good)).status, 204);
  assert.deepEqual(tags().toSorted(), good);

  assert.notEqual(
    (await call('entity-grid-disassociate', 'x_customer_tag', 'x_tag', [good[0], 'not-a-guid'])).status,
    204,
  );
  assert.deepEqual(tags().toSorted(), good);
  assert.equal((await call('entity-grid-disassociate', 'x_customer_tag', 'x_tag', good)).status, 204);
  assert.deepEqual(tags(), []);

  // One-to-many: the related rows' lookups.
  const tickets = [rowId('d', 2), rowId('d', 9)];
  assert.equal((await call('entity-lookup-associate', 'x_customer_tickets', 'x_ticket', tickets)).status, 404);
  assert.equal((await call('entity-grid-disassociate', 'x_customer_tickets', 'x_ticket', tickets)).status, 404);
  assert.deepEqual(customers(), customersBefore);
  assert.equal((await call('entity-lookup-associate', 'x_customer_tickets', 'x_ticket', [rowId('d', 2)])).status, 204);
  assert.deepEqual(customers(), [CUSTOMER, CUSTOMER]);
});

test('a row the visitor may not change leaves the other rows of the request unchanged', async (t) => {
  const site = await ticketSite(t, {
    mutate: (initial) => {
      Object.assign(initial.tables.x_ticket[0], { x_party: { id: rowId('c', 1), logical_name: 'contact' } });
      const grant = initial.permissions.find((rule) => rule.entity === 'x_ticket');
      Object.assign(grant, { scope: 'contact', field: 'x_party' });
    },
  });
  const before = site.rows('x_ticket');
  const refused = await site.api(
    '/_services/entity-grid-disassociate/site',
    'POST',
    request('x_customer_tickets', 'x_ticket', [rowId('d', 1), rowId('d', 2)]),
  );
  assert.equal(refused.status, 403);
  assert.deepEqual(site.rows('x_ticket'), before);
  // Alone, the first row may be changed.
  const allowed = await site.api(
    '/_services/entity-grid-disassociate/site',
    'POST',
    request('x_customer_tickets', 'x_ticket', [rowId('d', 1)]),
  );
  assert.equal(allowed.status, 204, allowed.text);
  assert.equal(site.rows('x_ticket')[0].x_customerref ?? null, null);
});

test('the live bridge changes the rows in order and stops at the first refusal', async (t) => {
  const requests = [];
  const liveBridge = {
    origin: 'https://portal.example.test',
    configure() {},
    status: () => ({ connected: true }),
    async close() {},
    async request(url, { method = 'GET' } = {}) {
      requests.push(`${method} ${url}`);
      return { status: url.includes(rowId('d', 2)) ? 403 : 204, headers: {}, body: Buffer.from('{}') };
    },
  };
  const site = await ticketSite(t, {
    options: { liveBridge, allowLiveWrites: true },
    mutate: (initial) => {
      initial.settings.permissionMode = 'permissive';
      Object.assign(initial.simulator, {
        mode: 'live',
        identity: { id: rowId('c', 1), contactId: rowId('c', 1), roles: [] },
        live: { origin: 'https://portal.example.test', allowWrites: true },
      });
    },
  });
  const change = (ids) =>
    site.api('/_services/entity-lookup-associate/site', 'POST', request('x_customer_tickets', 'x_ticket', ids));
  assert.equal((await change([rowId('d', 1), 'not-a-guid'])).status, 400);
  assert.deepEqual(requests, []);
  assert.equal((await change([rowId('d', 1), rowId('d', 2), rowId('d', 3)])).status, 403);
  assert.deepEqual(requests, [`PATCH /_api/x_tickets(${rowId('d', 1)})`, `PATCH /_api/x_tickets(${rowId('d', 2)})`]);
});

test('a plug-in that throws at a later row takes back the earlier rows and their queued steps', async (t) => {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'related-records-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const calls = { refuse: '', later: [] };
  const hook = `paqvilo.test.related-records.${path.basename(dir)}`;
  globalThis[Symbol.for(hook)] = calls;
  t.after(() => delete globalThis[Symbol.for(hook)]);
  const step = (number, mode) => stepXml(number, { message: 'Update', entity: 'x_ticket', stage: 40, mode });
  for (const [name, body] of Object.entries({
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>InventedTickets</UniqueName></SolutionManifest></ImportExportXml>',
    'solution/PluginAssemblies/Invented.WidgetRules/Invented.WidgetRules.xml': assemblyXml,
    [`solution/SdkMessageProcessingSteps/${pluginId(3)}.xml`]: step(3, 0),
    [`solution/SdkMessageProcessingSteps/${pluginId(4)}.xml`]: step(4, 1),
    'pack.mjs': `const calls = globalThis[Symbol.for('${hook}')];
const id = ({ record }) => record.x_ticketid;
export default { id: 'tickets', name: 'Tickets', description: 'Invented steps', matches: () => true, presets: () => ({}),
  pluginSteps: {
    '${pluginId(3)}': (context) => { if (id(context) === calls.refuse) throw new Error('Refused by the step'); },
    '${pluginId(4)}': (context) => { calls.later.push(id(context)); },
  } };\n`,
  })) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), body);
  }
  const site = await ticketSite(t, {
    mutate: (initial) => {
      for (const row of initial.tables.x_ticket) row.x_customerref = null;
    },
    options: {
      solutionRoots: [path.join(dir, 'solution')],
      dataPacks: [{ id: 'tickets', module: path.join(dir, 'pack.mjs') }],
      dataverse: { enabled: true, port: 0, asyncStartDelayMs: 0 },
    },
  });
  const tickets = [rowId('d', 1), rowId('d', 2)];
  const change = () =>
    site.api('/_services/entity-lookup-associate/site', 'POST', request('x_customer_tickets', 'x_ticket', tickets));
  const linked = () => site.rows('x_ticket').map((row) => row.x_customerref?.id ?? null);

  calls.refuse = tickets[1];
  assert.notEqual((await change()).status, 204);
  assert.deepEqual(linked(), [null, null]);

  // The same request without the refusal runs both queued steps, and none is left from the refused one.
  calls.refuse = '';
  assert.equal((await change()).status, 204);
  assert.deepEqual(linked(), [CUSTOMER, CUSTOMER]);
  const deadline = Date.now() + 60_000;
  while (calls.later.length < 2 && Date.now() < deadline) await new Promise((done) => setTimeout(done, 25));
  await site.app.settle?.();
  assert.deepEqual(calls.later.toSorted(), tickets);
});

test('a repeated row and an existing link answer as one row does', async (t) => {
  const site = await ticketSite(t);
  const tag = rowId('b', 1);
  const call = (ids) =>
    site.api('/_services/entity-lookup-associate/site', 'POST', request('x_customer_tag', 'x_tag', ids));
  const links = () => site.rows('x_customer_x_tag').map((row) => row.x_tagid);
  assert.equal((await call([tag])).status, 204);
  const single = await call([tag]);
  const several = await call([rowId('b', 2), tag]);
  assert.equal(several.status, single.status);
  assert.deepEqual(links(), single.status === 204 ? [tag, rowId('b', 2)] : [tag]);
});
