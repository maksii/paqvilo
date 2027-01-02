// @test-kind security: a write in one persona copy reaches neither the runtime that opened it nor another copy, by any write path (mirage/docs/persona-catalog.md)
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSimulator } from '../api.mjs';
import { DataStore } from '../lib/data.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { entityXml, FLOW, workflowFiles } from './support/flow-write-site.mjs';

const guid = (n) => `7a5e0002-0000-4000-8000-${String(n).padStart(12, '0')}`;
const STEP = guid(1),
  OWNER = guid(2),
  PERSON = guid(3);
const order = (n) => ({
  x_orderid: guid(100 + n),
  x_name: `Order ${n}`,
  x_note: `A longer invented note of order ${n}`,
  // A lookup is an object inside the row; every second row has other columns.
  ...(n % 2 ? { x_parent: { id: guid(100), logical_name: 'x_order', name: 'Order 0' } } : { x_extra: `Extra ${n}` }),
});
const step = `<SdkMessageProcessingStep SdkMessageProcessingStepId="{${STEP}}"><Name>Orders get a line</Name><PluginTypeId>${guid(4)}</PluginTypeId><SdkMessageName>Create</SdkMessageName><PrimaryEntity>x_order</PrimaryEntity><Stage>40</Stage><Rank>1</Rank><Mode>0</Mode><SupportedDeployment>0</SupportedDeployment><StateCode>0</StateCode></SdkMessageProcessingStep>`;
const assembly = `<PluginAssembly PluginAssemblyId="{${guid(6)}}"><Name>Invented.Steps</Name><Version>1.0.0.0</Version><IsolationMode>2</IsolationMode><SourceType>0</SourceType><PluginTypes><PluginType PluginTypeId="{${guid(4)}}"><TypeName>Invented.Steps.AddLine</TypeName></PluginType></PluginTypes></PluginAssembly>`;

/** A runtime with two open persona copies: { owner, first, second }, each with its store and its own `call`. */
async function site(t, options = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'persona-copy-'));
  const fixture = ownedFixture(t);
  fixture.remove(() => fs.rm(root, { recursive: true, force: true }));
  const files = {
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>Invented</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    'solution/Entities/x_order/Entity.xml': entityXml('x_order', ['x_note', 'x_extra', 'x_ruled']),
    'solution/Entities/x_line/Entity.xml': entityXml('x_line'),
    'solution/PluginAssemblies/Invented.Steps/Invented.Steps.xml': assembly,
    [`solution/SdkMessageProcessingSteps/${STEP}.xml`]: step,
    ...workflowFiles('Lines', FLOW, 'x_order'),
    'portal/enabled.sitesetting.yml': 'adx_name: Webapi/x_order/enabled\nadx_value: true',
    'portal/fields.sitesetting.yml': "adx_name: Webapi/x_order/fields\nadx_value: '*'",
    'portal/website.yml': `adx_websiteid: ${guid(5)}\nadx_name: Invented`,
  };
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), content);
  }
  // Every store in the order the runtimes load theirs: the owner, then the copies.
  const stores = [],
    { init } = DataStore.prototype;
  t.mock.method(DataStore.prototype, 'init', function (...args) {
    stores.push(this);
    return init.apply(this, args);
  });
  const pack = {
    id: 'x',
    name: 'x',
    description: 'x',
    matches: () => true,
    presets: () => ({}),
    pluginSteps: {
      [STEP]: ({ organizationService }) =>
        void organizationService(null).create('x_line', { x_name: 'Line of the step' }),
    },
    operationDefaults: {
      [`cloud-flow:${FLOW}`]: { mode: 'exported' },
      [`plugin-step:${STEP}`]: { mode: 'handler' },
    },
    flowIdentities: {
      [FLOW]: {
        userId: OWNER,
        evidence: 'invented',
        grants: [
          { entity: 'x_order', operations: ['read'] },
          { entity: 'x_line', operations: ['create', 'read'] },
        ],
      },
    },
  };
  const app = await createSimulator({
    sourceDir: path.join(root, 'portal'),
    solutionRoots: [path.join(root, 'solution')],
    projectRoot: root,
    stateFile: path.join(root, 'state', 'state.json'),
    port: 0,
    watch: false,
    log: () => {},
    packs: [pack],
    initial: {
      version: 1,
      mappings: {},
      settings: { permissionMode: 'permissive' },
      plugins: [{ id: 'ruled', entity: 'x_order', operations: ['create', 'update'], set: { x_ruled: 'By the rule' } }],
      tables: {
        x_order: Array.from({ length: 12 }, (_, n) => order(n)),
        x_line: [{ x_lineid: guid(50), x_name: 'First line' }],
        contact: [{ contactid: PERSON, fullname: 'Invented Person', statecode: 0 }],
        systemuser: [{ systemuserid: OWNER, fullname: 'Flow owner', isdisabled: false }],
      },
      personaCatalog: {
        version: 1,
        groups: [{ id: 'g', label: 'G' }],
        personas: [{ key: 'person', contactId: PERSON, label: 'Person', group: 'g', context: 'ctx' }],
        contexts: [{ id: 'ctx', label: 'Ctx' }],
      },
    },
    ...options,
  });
  fixture.add(() => app.close());
  const caller = async (origin, cookie) => {
    const { csrf } = await (await fetch(`${origin}/_sim/api/state?summary=1`)).json();
    return async (method, route, body) => {
      const response = await fetch(origin + route, {
        method,
        headers: {
          cookie,
          'content-type': 'application/json',
          'x-sim-csrf': csrf,
          __RequestVerificationToken: csrf,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      assert.ok(response.ok, `${method} ${route}: ${response.status} ${text.slice(0, 300)}`);
      return text && JSON.parse(text);
    };
  };
  const owner = { store: app.store, call: await caller(app.url, '') };
  const open = async (instanceKey) => {
    const opened = await owner.call('POST', '/_sim/api/personas/launch', { personaKey: 'person', instanceKey });
    return { store: stores.at(-1), call: await caller(opened.origin, opened.cookieHeader) };
  };
  return { root, owner, first: await open('first'), second: await open('second') };
}

const objectsOf = (value) => {
  const found = new Set([value]);
  for (const object of found)
    for (const key of Reflect.ownKeys(object)) {
      const member = Object.getOwnPropertyDescriptor(object, key).value;
      if (member !== null && typeof member === 'object') found.add(member);
    }
  return found;
};
const textOf = ({ store }) => JSON.stringify(store.snapshot());
const lines = ({ store }, name) =>
  store.snapshot({ tables: ['x_line'] }).tables.x_line.filter((row) => row.x_name === name);

test('persona copies hold the data of their owner and no object of its state', async (t) => {
  const { owner, first, second } = await site(t);
  assert.notEqual(first.store, owner.store);
  assert.notEqual(first.store, second.store);
  for (const copy of [first, second]) {
    assert.deepEqual(copy.store.snapshot().tables, owner.store.snapshot().tables);
    assert.equal(JSON.stringify(copy.store.state.tables), JSON.stringify(owner.store.state.tables));
  }
  const [parent, one, two] = [owner, first, second].map(({ store }) => objectsOf(store.state));
  // What all runtimes of a process hold in common is frozen: a constant of Mirage.
  for (const [name, left, right] of [
    ['owner and copy', parent, one],
    ['two copies', one, two],
  ]) {
    const common = [...left.intersection(right)].filter((object) => !Object.isFrozen(object));
    assert.deepEqual(common, [], name);
  }
});

// Each of the `count` new orders starts the flow, which goes on writing after the answer: the next write path waits for it.
const flowsEnded = async (runtime, count) => {
  const ended = async () => (await runtime.call('GET', '/_sim/api/flow-runs?status=Succeeded')).length;
  while ((await ended()) < count) await new Promise((resolve) => setTimeout(resolve, 20));
};

const WRITES = {
  'the portal Web API': async (copy) => {
    const { call } = copy;
    await call('POST', '/_api/x_orders', { x_name: 'From the Web API' });
    await call('PATCH', `/_api/x_orders(${guid(101)})`, { x_name: 'Changed by the Web API' });
    await call('DELETE', `/_api/x_orders(${guid(102)})`);
    await flowsEnded(copy, 1);
  },
  'the administration': async (copy) => {
    const { call } = copy;
    await call('POST', '/_sim/api/records/x_order', { x_name: 'From the administration' });
    await call('PATCH', `/_sim/api/records/x_order/${guid(103)}`, { x_note: 'Changed by the administration' });
    await call('DELETE', `/_sim/api/records/x_order/${guid(104)}`);
    await call('PATCH', '/_sim/api/config', { portalOverrides: { snippets: { Greeting: 'Changed' } } });
    await flowsEnded(copy, 2);
  },
  'the organization service, a plug-in step, a rule and a flow': async (copy) => {
    await copy.store.create('x_order', { x_name: 'From the service' }, { admin: true });
    await copy.store.update('x_order', guid(105), { x_note: 'Changed by the service' }, { admin: true });
    await flowsEnded(copy, 3);
    assert.equal(lines(copy, 'Line of the step').length, 3, 'the step ran');
    assert.equal(lines(copy, 'Line 10').length, 3, 'the flow ran');
    const [created] = copy.store.snapshot().tables.x_order.filter((row) => row.x_name === 'From the service');
    assert.equal(created.x_ruled, 'By the rule');
  },
  'code that changes rows, mappings and settings where they are': ({ store }) =>
    store.transact(() => {
      const { tables, mappings, simulator } = store.state;
      const row = tables.x_order.find((item) => item.x_parent);
      row.x_parent.name = 'Changed in place';
      row.x_note += ' and more';
      tables.x_order.reverse();
      mappings.x_order.label = 'Changed in place';
      simulator.changedInPlace = true;
    }),
  'a change outside a transaction': ({ store }) => {
    store.state.tables.x_order.find((item) => item.x_parent).x_parent.name = 'Changed outside';
    store.state.tables.x_order.pop();
    store.state.dataverse.changedOutside = true;
  },
  'an import of a state': async ({ call }) => {
    const state = await call('GET', '/_sim/api/state/export');
    state.tables.x_order = [{ x_orderid: guid(900), x_name: 'Imported' }];
    await call('POST', '/_sim/api/state/import', state);
  },
};

for (const from of ['first', 'second', 'owner'])
  test(`a write of ${from === 'owner' ? 'the owner' : `the ${from} copy`} stays there, whichever way it is made`, async (t) => {
    const runtimes = await site(t),
      others = Object.keys(runtimes).filter((name) => !['root', from].includes(name)),
      file = path.join(runtimes.root, 'state', 'state.json');
    const before = Object.fromEntries(others.map((name) => [name, textOf(runtimes[name])])),
      saved = await fs.readFile(file, 'utf8');
    for (const [name, write] of Object.entries(WRITES)) {
      const own = textOf(runtimes[from]);
      await write(runtimes[from]);
      assert.notEqual(textOf(runtimes[from]), own, `${name} wrote`);
      for (const other of others) assert.equal(textOf(runtimes[other]), before[other], `${name}: ${other}`);
    }
    if (from !== 'owner') assert.equal(await fs.readFile(file, 'utf8'), saved, 'the state file of the owner');
  });
