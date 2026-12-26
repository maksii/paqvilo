// @test-kind contract: administration changes beside each other and beside background writes, on both loopback hosts
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { DataStore } from '../lib/data.mjs';
import { startAdminHosts } from './support/admin-hosts.mjs';

const initial = () => ({
  version: 1,
  mappings: {
    contact: { entitySet: 'contacts', idColumn: 'contactid' },
    x_item: { entitySet: 'x_items', idColumn: 'x_itemid' },
  },
  tables: {
    contact: [{ contactid: 'alex', fullname: 'Alex Contoso' }],
    x_item: [{ x_itemid: 'first', x_name: 'First' }],
  },
  permissions: [],
  plugins: [],
  presets: { mine: { name: 'Mine', tables: { contact: [{ contactid: 'blair', fullname: 'Blair Contoso' }] } } },
  settings: {},
  simulator: { mode: 'local', pageMode: 'local', identity: { roles: [] }, live: {}, endpoints: [] },
});
const PORTAL_FILES = {
  'webrole.yml': '- adx_webroleid: member\n  adx_name: Member',
  'sitesetting.yml': '- adx_sitesettingid: s1\n  adx_name: Feature/Banner\n  adx_value: on',
};
const hosts = (t) =>
  startAdminHosts(t, {
    portalFiles: PORTAL_FILES,
    portal: { initial: initial(), simulation: { level: 'dry-run' } },
    standalone: { initial: initial() },
  });

/** Sends the head and half of the body, and answers once the runtime handles the request; `finish()` sends the rest. */
async function halfSent(sim, method, route, body) {
  const text = JSON.stringify(body);
  const request = http.request(`${sim.url}/_sim${route}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(text),
      'x-sim-csrf': sim.csrf,
      expect: '100-continue',
    },
  });
  request.flushHeaders();
  await once(request, 'continue');
  request.write(text.slice(0, 1));
  return async () => {
    const answered = once(request, 'response');
    request.end(text.slice(1));
    const [response] = await answered;
    response.resume();
    return response.statusCode;
  };
}

// Hang guard only: before the bodies were read first, the second change waited until the first body had arrived.
const HANG_GUARD_MS = 30_000;
async function whileBodyArrives({ sim, call, name }, [method, route, body], expected = 200) {
  const finish = await halfSent(sim, method, route, body);
  const guard = Promise.withResolvers();
  const timer = setTimeout(() => guard.reject(new Error(`${name} ${route}: another change waited`)), HANG_GUARD_MS);
  try {
    const other = call('PATCH', '/api/records/x_item/first', { body: { x_name: route } });
    assert.equal((await Promise.race([other, guard.promise])).status, 200);
  } finally {
    clearTimeout(timer);
    assert.equal(await finish(), expected, `${name} ${method} ${route}`);
  }
  assert.equal((await call('GET', '/api/records/x_item/first')).body.x_name, route, 'the other change is kept');
}

test('a change whose body is still arriving holds up no other change', async (t) => {
  const [portal, standalone] = await hosts(t);
  for (const host of [portal, standalone]) {
    await whileBodyArrives(host, ['POST', '/api/records/x_item', { x_itemid: 'sent', x_name: 'Sent' }], 201);
    await whileBodyArrives(host, ['PATCH', '/api/platform-settings', {}]);
  }
  await whileBodyArrives(portal, ['PATCH', '/api/portal-settings/Feature%2FBanner', { value: 'off' }]);
  await whileBodyArrives(portal, ['POST', '/api/scenarios', { id: 's', name: 'S', persona: null }], 201);
  await whileBodyArrives(portal, ['POST', '/api/personas', { lastname: 'Contoso' }], 201);
});

/** Commits a record right after a change was prepared and before it is stored, once per administration change. */
function commitDuring(store) {
  let number = 0;
  let armed = false;
  for (const name of ['transact', 'replaceState']) {
    const original = store[name];
    store[name] = async function (...args) {
      if (armed) {
        armed = false;
        await this.create('x_item', { x_itemid: `background-${++number}` }, { admin: true });
      }
      return original.apply(this, args);
    };
  }
  return {
    arm: () => (armed = true),
    get armed() {
      return armed;
    },
    get rows() {
      return Array.from({ length: number }, (_, index) => `background-${index + 1}`);
    },
  };
}

test('a record committed while a change was prepared keeps both the record and the change', async (t) => {
  const [{ sim, call }] = await hosts(t);
  const background = commitDuring(sim.store);
  const change = async (method, route, body, status = 200) => {
    background.arm();
    const answer = await call(method, `/api${route}`, body === undefined ? {} : { body });
    assert.equal(answer.status, status, `${method} ${route}: ${JSON.stringify(answer.body)}`);
    const rows = sim.store.state.tables.x_item.map((row) => row.x_itemid);
    for (const id of background.rows) assert.ok(rows.includes(id), `${method} ${route} keeps ${id}`);
    return answer.body;
  };
  await change('PATCH', '/portal-settings/Feature%2FBanner', { value: 'off' });
  assert.deepEqual(
    (await call('GET', '/api/portal-settings')).body.map(({ name, value }) => [name, value]),
    [['Feature/Banner', 'off']],
  );
  await change('POST', '/portal-roles', { value: { name: 'Reviewers' } }, 201);
  await change('POST', '/experiments', { id: 'e', name: 'E', platformOverrides: {}, portalOverrides: {} }, 201);
  await change('POST', '/experiments/e/apply', {});
  await change('POST', '/personas/select', { contactId: 'alex' });
  await change('POST', '/environment/reference', { origin: 'https://contoso.example.test' });
  await change('POST', '/scenarios', { id: 's', name: 'S', permissionMode: 'enforce' }, 201);
  await change('POST', '/scenarios/s/apply', {});
  assert.ok(background.rows.length >= 6, 'the changes were met by a background write');
  const { simulator } = sim.store.state;
  assert.equal(simulator.identity.contactId, 'alex');
  assert.equal(simulator.permissionMode ?? sim.store.state.settings.permissionMode, 'enforce');
});

test('an existing or missing item is still refused when a background write meets the change', async (t) => {
  const [{ sim, call }] = await hosts(t);
  const experiment = { id: 'e', name: 'E', platformOverrides: {}, portalOverrides: {} };
  assert.equal((await call('POST', '/api/experiments', { body: experiment })).status, 201);
  commitDuring(sim.store).arm();
  assert.equal((await call('POST', '/api/experiments', { body: experiment })).status, 409);
  assert.equal((await call('POST', '/api/experiments/none/apply', { body: {} })).status, 404);
  assert.equal((await call('DELETE', '/api/scenarios/none')).status, 404);
});

test('the refusal names a few of the changed tables, and none when a change of the whole state is among them', async () => {
  const tables = ['f', 'e', 'd', 'c', 'b', 'a'].map((name) => `x_${name}`);
  const refusal = async (between) => {
    const store = new DataStore({
      state: {
        mappings: Object.fromEntries(
          tables.map((table) => [table, { entitySet: `${table}s`, idColumn: `${table}id` }]),
        ),
        tables: Object.fromEntries(tables.map((table) => [table, []])),
      },
    });
    const prepared = store.snapshot();
    const expectedRevision = store.revision;
    for (const table of tables) await store.create(table, { [`${table}id`]: 'one' }, { admin: true });
    await between(store);
    return store.replaceState(prepared, { expectedRevision }).then(
      () => assert.fail('The replacement was accepted.'),
      ({ status, code, message }) => [status, code, message.split(' changed')[0]],
    );
  };
  assert.deepEqual(await refusal(() => {}), [409, 'StateConflict', 'Records of x_a, x_b, x_c, x_d, x_e and 1 more']);
  assert.deepEqual(await refusal((store) => store.replaceState(store.snapshot())), [409, 'StateConflict', 'Records']);
});

test('a preset that replaces tables refuses when a record changed meanwhile and changes nothing', async (t) => {
  const [{ sim, call }] = await hosts(t);
  commitDuring(sim.store).arm();
  const refused = await call('POST', '/api/presets/mine/apply', { body: {} });
  assert.deepEqual(
    [refused.status, refused.body.error.code, refused.body.error.message],
    [
      409,
      'StateConflict',
      'Records of x_item changed while this change was prepared; nothing was applied. Repeat the action to use the current records.',
    ],
  );
  assert.equal(sim.store.state.tables.contact[0].contactid, 'alex');
  assert.equal((await call('POST', '/api/presets/mine/apply', { body: {} })).status, 200);
  assert.equal(sim.store.state.tables.contact[0].contactid, 'blair');
});
