// A plug-in's SDK Execute cannot wait for a Web API operation that answers a promise: it is refused (501), and a refused
// request writes nothing, neither in the plug-in's transaction nor after it.
// @test-kind contract: Paqvilo's refusal of an operation without a synchronous handler; Dataverse itself runs these messages
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { createOrganizationRuntime } from '../lib/dataverse-organization.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { dispatchSdkCall } from '../lib/plugin-clr.mjs';
import { pluginCatalogue } from '../lib/exported-plugins.mjs';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { createScheduler, fixedClock } from '../lib/runtime-clock.mjs';

const ADMIN = '77200000-0000-4000-8000-000000000001';
const REFUSED = /^The (\w+) operation is asynchronous; a plug-in's synchronous SDK Execute cannot wait for it\.$/;
const guid = (value) => ({ $type: 'Guid', value });

// Operations of an invented module: each writes the name of a row in another way.
const probes = (seen) => ({
  name: 'async-operation-probes',
  install(api) {
    const rename = (name) => () => {
      api.store.state.tables.x_item[0].x_name = name;
    };
    const operations = {
      x_WriteInTransaction: async () => {
        await api.change(() => api.store.transact(rename('in a transaction'), { isolated: true }));
      },
      x_WriteAfterWait: async () => {
        await Promise.resolve();
        await api.change(() => api.store.transact(rename('after a wait')));
      },
      x_WriteWithoutAnswer: () => {
        api.change(() => api.store.transact(rename('without an answer')));
        return { status: 204 };
      },
      x_RecordWriteAfterWait: async (c) => {
        await Promise.resolve();
        await api.records.updateInternal(
          c,
          'x_item',
          api.store.state.tables.x_item[0].x_itemid,
          { x_name: 'a record write' },
          { authorized: true },
        );
      },
      x_Synchronous: () => ({ status: 200, body: { Answer: 'now' } }),
    };
    for (const [name, handle] of Object.entries(operations))
      api.registry.register({
        name,
        kind: 'action',
        binding: 'unbound',
        csdl: { params: [], response: [['Answer', 'Edm.String']] },
        handle: (c) => {
          const answer = handle(c);
          if (answer?.then)
            seen.push(
              answer.then(
                () => name,
                () => null,
              ),
            );
          return answer;
        },
      });
    api.registry.register({
      name: 'x_WriteBeforeWait',
      kind: 'action',
      binding: 'unbound',
      csdl: { params: [], response: [] },
      handle: async () => {
        rename('before a wait')();
        await Promise.resolve();
      },
    });
  },
});
// A PreOperation step of the Send message of an email that counts its runs.
const SEND_STEP = {
  id: '77200000-0000-4000-8000-000000000002',
  enabled: true,
  entity: 'email',
  message: 'Send',
  stage: 20,
  rank: 1,
  mode: 0,
  supportedDeployment: 0,
  filteringAttributes: [],
  images: [],
  typeName: 'Invented.BeforeSend',
  assemblyId: 'invented',
};

async function organization(t, seen = [], onSend = () => {}) {
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    ownership: 'UserOwned',
    fields: { x_name: { dataverseType: 'nvarchar' } },
  };
  state.tables.x_item = [];
  const clock = fixedClock(Date.parse('2026-11-02T08:00:00.000Z'));
  const store = await new DataStore({ state, clock }).init();
  const scheduler = createScheduler({ clock, manual: true });
  const runtime = await createOrganizationRuntime({
    store,
    clock,
    scheduler,
    extensions: [...EXTENSIONS, probes(seen)],
    settings: dataverseSettings({
      enabled: true,
      users: [
        {
          objectId: ADMIN,
          domainname: 'admin@invented.test',
          fullname: 'Invented admin',
          roles: ['System Administrator'],
        },
      ],
    }),
  });
  const handlers = new Map([[SEND_STEP.id, onSend]]);
  const items = pluginCatalogue({ plugins: { steps: [SEND_STEP] }, handlers });
  const backend = await createOrganizationBackend({ store, scheduler, items: () => items, handlers });
  ownedFixture(t).add(async () => {
    await backend.close();
    await runtime.close();
  });
  const user = store.tableRows('systemuser').find((row) => row.fullname === 'Invented admin').systemuserid;
  const create = (table, data) => store.create(table, data, { admin: true, systemUserId: user });
  await create('x_item', { x_name: 'first' });
  const execute = (requestName, values = {}) =>
    dispatchSdkCall({
      store,
      profile: { userId: user, evidence: 'Invented asynchronous operation step', grants: [] },
      invokingUserId: user,
      initiatingUserId: user,
      message: {
        method: 'Execute',
        userId: user,
        arguments: [
          { $type: 'OrganizationRequest', requestName, parameters: { $type: 'ParameterCollection', values } },
        ],
      },
    });
  // The request as a plug-in that catches its fault sends it: the write it runs in still commits.
  const caught = async (requestName, values) => {
    let refusal;
    await store.transact(async () => {
      try {
        execute(requestName, values);
      } catch (error) {
        refusal = error;
      }
    });
    await Promise.all(seen);
    await backend.settle();
    return refusal;
  };
  return { store, create, execute, caught };
}
const refused = (error, name) => {
  assert.equal(error?.status, 501, error?.message);
  assert.equal(REFUSED.exec(error.message)?.[1], name);
};

test('SendEmail refused to a plug-in leaves the email a draft, inside and after its transaction', async (t) => {
  let steps = 0;
  const { store, create, caught } = await organization(t, [], () => void steps++);
  const email = await create('email', { subject: 'Invented' });
  const before = structuredClone(store.state.tables.email);
  for (const send of [true, false]) {
    refused(
      await caught('SendEmail', { EmailId: guid(email.activityid), IssueSend: send, TrackingToken: '' }),
      'SendEmail',
    );
    assert.deepEqual(store.state.tables.email, before);
  }
  assert.equal(steps, 0, 'the message is refused before its steps run');
});

test('AddPrincipalToQueue refused to a plug-in adds no member', async (t) => {
  const { store, create, caught } = await organization(t);
  const queue = await create('queue', { name: 'Invented' });
  const principal = store.tableRows('systemuser')[0].systemuserid;
  const answer = await caught('AddPrincipalToQueue', {
    QueueId: guid(queue.queueid),
    Principal: { $type: 'Entity', logicalName: 'systemuser', id: principal, attributes: {} },
  });
  assert.equal(answer?.status, 501, answer?.message);
  assert.deepEqual(store.tableRows('queuemembership'), []);
});

test('no way of writing outlives the refusal of an asynchronous operation', async (t) => {
  const seen = [];
  const { store, caught, execute } = await organization(t, seen);
  const names = ['x_WriteInTransaction', 'x_WriteAfterWait', 'x_WriteWithoutAnswer', 'x_RecordWriteAfterWait'];
  for (const name of [...names, 'x_WriteBeforeWait']) {
    refused(await caught(name), name);
    assert.equal(store.tableRows('x_item')[0].x_name, 'first', name);
  }
  assert.deepEqual(await Promise.all(seen), [null, null, null], 'each operation was stopped');
  assert.equal(store.withOperationContext(() => execute('x_Synchronous')).results.Answer, 'now');
});
