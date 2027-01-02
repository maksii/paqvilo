// @test-kind contract: a row write of a flow does the same work whatever else the organization holds, and what it keeps follows every change of the definitions (mirage/docs/runtime-performance.md)
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DataStore, emptyState } from '../lib/data.mjs';
import { standardSchema } from '../lib/dataverse-standard.mjs';
import { workflowsWithActivation } from '../lib/dataverse-workflows.mjs';
import { COMPONENT_KINDS } from '../lib/portal-component-types.mjs';
import { createDefinitionsMemo } from '../lib/revision-memo.mjs';
import { clonePrivateState, cloneStateData, writableOverlays } from '../lib/state-clone.mjs';
import { makeTemporaryDirectory, ownedClose, ownedFixture } from '../testing/owned-fixture.mjs';
import { entityXml, FLOW, flowWriteSite, workflowFiles, WRITES } from './support/flow-write-site.mjs';

const WORK = fileURLToPath(new URL('./support/flow-write-work.mjs', import.meta.url));

async function folder(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'flow-write-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}
async function site(t, options) {
  const opened = await flowWriteSite(await folder(t), options);
  ownedClose(t, opened.app);
  return opened;
}
const send = async ({ app }, method, route, body) => {
  const answer = await fetch(`${app.url}/_sim/api${route}`, {
    method,
    headers: { 'x-sim-csrf': app.csrf, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await answer.text();
  assert.ok(answer.ok, `${method} ${route}: ${answer.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
};
// The own columns that a write of `table` reads, outside and inside a transaction.
const columnsOf = async ({ app: { store } }, table) => {
  const read = () => Object.keys(store.recordPipeline.readFields(table)).filter((name) => /^x_\w$/.test(name));
  const outside = read();
  assert.deepEqual(await store.transact(read), outside);
  return outside;
};

/** What a run of the flow does in an organization of `size` (support/flow-write-work.mjs), in a process of its own. */
async function work(t, size) {
  const { NODE_V8_COVERAGE: _coverage, ...env } = process.env;
  const root = await folder(t);
  const { stdout } = await promisify(execFile)(process.execPath, [WORK, root, JSON.stringify(size)], { env });
  return JSON.parse(stdout);
}

test('a write of a flow derives nothing again, however many other tables, views and flows there are', async (t) => {
  const small = await work(t, {}),
    large = await work(t, { tables: 60, views: 4, flows: 20 });
  // What is built or compared as a whole, with how often each written row may ask for it: the same in both sizes.
  for (const [name, each] of [
    ['operation-catalogue operationCatalogue', 0],
    ['dataverse-plugin-registration overlayRegisteredSteps', 0],
    ['dataverse-workflows workflowsWithActivation', 0],
    ['dataverse-business-rules indexRules', 0],
    ['dataverse-records buildReadFields', 3],
    ['dataverse-metadata recordFieldsOf', 5],
    ['dataverse-solution-metadata mappingsUnchanged', 1],
  ]) {
    assert.ok(small.cold[name] > 0, `${name} is a function that ran`);
    const [few, many] = [small, large].map(({ warm }) => warm[name] ?? 0);
    assert.equal(many, few, name);
    assert.ok(many <= each * WRITES, `${name}: ${many} calls`);
  }
  assert.ok(small.cloned > 0);
  assert.equal(large.cloned, small.cloned, 'the objects that were copied');
});

for (const file of [false, true])
  test(`a write of a flow copies and compares nothing of the large sections it does not touch, ${file ? 'with' : 'without'} a state file`, async (t) => {
    // At 1 the state holds 15,000 security diagnostics, 600 permissions and other lists of a large organization.
    const small = await work(t, { sections: 0.02, file }),
      large = await work(t, { sections: 1, file });
    assert.equal(large.cloned, small.cloned, 'the objects that were copied');
    // The recorded times and durations differ in length from run to run.
    if (file) assert.ok(small.written > 0);
    assert.ok(
      Math.abs(large.written - small.written) <= small.written / 100,
      `${small.written} bytes added to the state files beside small sections, ${large.written} beside large ones`,
    );
    // The steps of a comparison of two values, which grow with what is compared.
    const compared = ({ warm }) => warm['record-clone pair'] ?? 0;
    assert.ok(compared(small) > 0);
    assert.ok(
      compared(large) <= compared(small) * 1.05,
      `${compared(small)} values compared beside small sections, ${compared(large)} beside large ones`,
    );
  });

test('rows and records of runs keep the definitions, and every other change is a new revision of them', async (t) => {
  const opened = await site(t),
    { store } = opened.app;
  await opened.order();
  const changes = async (change) => {
    const before = store.definitionsRevision();
    await change();
    return store.definitionsRevision() !== before;
  };
  assert.equal(await changes(() => opened.order()), false);
  assert.equal(await changes(() => store.create('contact', { lastname: 'Invented' }, { admin: true })), false);
  for (const change of [
    () => store.create('team', { name: 'Invented' }, { admin: true }),
    () => store.update('workflow', FLOW, { description: 'Invented' }, { admin: true }),
    () => store.transact(() => (store.state.mappings.x_memo.fields.x_new = { type: 'string' })),
    () => store.transact(() => (store.state.simulator.invented = true)),
    // Rows of business data beside something else.
    () =>
      store.transact(() => {
        store.state.tables.x_line.pop();
        store.state.settings.currencySymbol = 'kr';
      }),
  ])
    assert.equal(await changes(change), true, String(change));
});

// A table that joins this list keeps every definition although its rows changed. Add one only after proving that nothing
// reads a definition from its rows: no table, form, view, role, flow, step, setting or site record.
const BUSINESS_ROWS = [
  ...['account', 'activityparty', 'activitypointer', 'annotation', 'appointment', 'asyncoperation', 'contact'],
  ...['customeraddress', 'email', 'flowrun', 'incident', 'lead', 'letter', 'opportunity', 'phonecall'],
  ...['plugintracelog', 'task', 'workflowlog'],
];
// The standard tables, those that the runtime reads itself, by the name its sources write, and those of a site in both data models.
async function definitionTables() {
  const lib = fileURLToPath(new URL('../lib/', import.meta.url));
  const names = new Set([...Object.keys(standardSchema().tables), ...BUSINESS_ROWS]);
  for (const file of await fs.readdir(lib, { recursive: true }))
    if (file.endsWith('.mjs'))
      for (const [, name] of (await fs.readFile(path.join(lib, file), 'utf8')).matchAll(
        /(?:tableRows\('|\btables\??\.)([a-z]\w*)/g,
      ))
        names.add(name);
  for (const kind of ['website', 'websitelanguage', ...Object.values(COMPONENT_KINDS)])
    for (const prefix of ['adx_', 'mspp_']) names.add(prefix + kind);
  for (const name of ['powerpagecomponent', 'powerpagesite', 'powerpagesitelanguage', 'msdyn_solutioncomponentsummary'])
    names.add(name);
  return names;
}

test('a row of any table that is not known to hold business data is a new revision of the definitions', async (t) => {
  const { store } = (await site(t)).app;
  const kept = [];
  const names = await definitionTables();
  for (const name of [
    'role',
    'savedquery',
    'systemform',
    'workflow',
    'environmentvariablevalue',
    'sdkmessageprocessingstep',
  ])
    assert.ok(names.has(name), name);
  for (const name of [...names, 'x_line']) {
    const before = store.definitionsRevision();
    const write = () => store.insertRow(name, (store.state.tables[name] ??= []), { x_probe: name });
    await store.transact(write, { incremental: true });
    if (store.definitionsRevision() === before) kept.push(name);
  }
  assert.deepEqual(kept.toSorted(), [...BUSINESS_ROWS, 'x_line']);
});

test('a flow that is turned off, on or deleted counts for the next write', async (t) => {
  const opened = await site(t),
    { store } = opened.app;
  const turn = (statecode, statuscode) => store.update('workflow', FLOW, { statecode, statuscode }, { admin: true });
  assert.equal(await opened.order(), WRITES);
  await turn(0, 1);
  assert.equal(await opened.order(), 0);
  await turn(1, 2);
  assert.equal(await opened.order(), WRITES);
  await store.remove('workflow', FLOW, { admin: true });
  assert.equal(await opened.order(), 0);
  await send(opened, 'POST', '/reset');
  assert.equal(await opened.order(), WRITES);
});

test('what a transaction derives of its own changes serves nobody after it', async (t) => {
  const { store } = (await site(t)).app;
  let built = 0;
  const flows = createDefinitionsMemo(store, () => {
    built++;
    return store.tableRows('workflow', { readOnly: true }).filter((row) => row.statecode === 1).length;
  });
  const active = flows();
  const exported = new Map([[FLOW, { name: 'Lines', active: true }]]),
    exportedActive = () => workflowsWithActivation(exported, store).get(FLOW).active;
  const turnOff = () => {
    for (const row of store.state.tables.workflow) row.statecode = 0;
    assert.equal(exportedActive(), false);
    return flows();
  };
  // Asked first inside a transaction, which may change what was read: built again afterwards, and then kept.
  await store.transact(() => (store.state.settings.currencySymbol = 'kr'));
  built = 0;
  await assert.rejects(
    store.transact(() => {
      assert.equal(turnOff(), 0);
      throw new Error('taken back');
    }),
    /taken back/,
  );
  assert.equal(exportedActive(), true);
  assert.equal(flows(), active);
  assert.equal(await store.transact(flows), active);
  assert.equal(built, 2);
  await store.transact(turnOff);
  assert.equal(flows(), 0);
});

test('a flow that is added while the organization runs counts for the next write', async (t) => {
  const added = '7a5e0000-0000-4000-8000-000000000023';
  const opened = await site(t, { later: [added] });
  for (let warm = 0; warm < 3; warm++) assert.equal(await opened.order(), WRITES);
  await opened.write(workflowFiles('More', added, 'x_order'));
  await opened.app.reload();
  assert.equal(await opened.order(), 2 * WRITES);
});

/** A loopback web hook that counts its calls. */
async function hook(t) {
  const calls = { count: 0 };
  const server = http.createServer((request, response) => {
    calls.count++;
    request.resume();
    request.on('end', () => response.writeHead(200).end());
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { url: `http://127.0.0.1:${server.address().port}/hook`, calls };
}

test('a plug-in step that is added, disabled or moved counts for the next write', async (t) => {
  const { url, calls } = await hook(t);
  const opened = await site(t),
    { store } = opened.app;
  const message = (name) => store.tableRows('sdkmessage').find((row) => row.name === name).sdkmessageid;
  const filter = (name, table) =>
    store
      .tableRows('sdkmessagefilter')
      .find((row) => row.sdkmessageid === message(name) && row.primaryobjecttypecode === table).sdkmessagefilterid;
  const on = (name, table) => ({ sdkmessageid: message(name), sdkmessagefilterid: filter(name, table) });
  const endpoint = '7a5e0000-0000-4000-8000-000000000041',
    step = '7a5e0000-0000-4000-8000-000000000042';
  const called = async () => {
    const before = calls.count;
    assert.equal(await opened.order(), WRITES);
    return calls.count - before;
  };
  for (let warm = 0; warm < 3; warm++) assert.equal(await called(), 0);
  await store.create(
    'serviceendpoint',
    { serviceendpointid: endpoint, name: 'Invented hook', url, authtype: 5, contract: 8 },
    { admin: true },
  );
  await store.create(
    'sdkmessageprocessingstep',
    {
      sdkmessageprocessingstepid: step,
      name: 'Invented step',
      ...on('Create', 'x_order'),
      eventhandler: { id: endpoint, logical_name: 'serviceendpoint' },
      stage: 40,
      mode: 0,
      rank: 1,
      statecode: 0,
      supporteddeployment: 0,
    },
    { admin: true },
  );
  const change = (values) => store.update('sdkmessageprocessingstep', step, values, { admin: true });
  assert.equal(await called(), 1, 'added');
  await change({ statecode: 1, statuscode: 2 });
  assert.equal(await called(), 0, 'disabled');
  await change({ statecode: 0, statuscode: 1 });
  assert.equal(await called(), 1, 'enabled');
  await change(on('Update', 'x_order'));
  assert.equal(await called(), 0, 'another message');
  // The rows that the flow writes now have the step, and the order no longer has one.
  await change(on('Create', 'x_line'));
  assert.equal(await called(), WRITES, 'another table');
  await store.remove('sdkmessageprocessingstep', step, { admin: true });
  assert.equal(await called(), 0, 'deleted');
});

async function plainStore() {
  const state = emptyState();
  state.tables.workflow = [{ workflowid: FLOW, name: 'Kept' }];
  return new DataStore({ state }).init();
}

test('what a transaction took back serves no later one, also when it could not be derived between them', async () => {
  const store = await plainStore();
  let fails = false;
  const names = createDefinitionsMemo(store, () => {
    if (fails) throw new Error('not now');
    return store.state.tables.workflow.map((row) => row.name);
  });
  await assert.rejects(
    store.transact(() => {
      store.state.tables.workflow[0].name = 'Taken back';
      assert.deepEqual(names(), ['Taken back']);
      fails = true;
      throw new Error('taken back');
    }),
    /taken back/,
  );
  const next = await store.transact(() => {
    fails = false;
    return names();
  });
  assert.deepEqual(next, ['Kept']);
});

test('a state that replaces the committed one has other definitions, without any commit', async () => {
  const store = await plainStore();
  const before = store.definitionsKey();
  assert.equal(store.definitionsKey(), before);
  store.state = structuredClone(store.state);
  assert.notEqual(store.definitionsKey(), before);
});

test('a changed operation mode counts for the next write', async (t) => {
  const opened = await site(t),
    route = `/operations/${encodeURIComponent(`cloud-flow:${FLOW}`)}`;
  assert.equal(await opened.order(), WRITES);
  await send(opened, 'PATCH', route, { mode: 'disabled' });
  assert.equal(await opened.order(), 0);
  await send(opened, 'DELETE', route);
  assert.equal(await opened.order(), WRITES);
});

test('a column that the administration, an import, a reset or the sources change is read by the next write', async (t) => {
  const opened = await site(t, { columns: ['x_a'] });
  const { store } = opened.app;
  // Each step finds everything derived and kept by a run of the flow before it.
  const after = async (table, columns) => {
    assert.deepEqual(await columnsOf(opened, table), columns);
    assert.equal(await opened.order(), WRITES);
  };
  await after('x_memo', ['x_a']);
  const exported = await send(opened, 'GET', '/state/export');
  const { fields } = store.state.mappings.x_memo;
  await send(opened, 'PATCH', '/mappings/x_memo', { fields: { ...fields, x_b: { type: 'string' } } });
  await after('x_memo', ['x_a', 'x_b']);
  await send(opened, 'POST', '/state/import', exported);
  await after('x_memo', ['x_a']);
  const add = (name) => {
    store.state.mappings.x_memo.fields[name] = { type: 'string' };
    assert.ok(store.recordPipeline.readFields('x_memo')[name], 'read where it was changed');
  };
  await assert.rejects(
    store.transact(() => {
      add('x_c');
      throw new Error('taken back');
    }),
    /taken back/,
  );
  await after('x_memo', ['x_a']);
  await store.transact(() => add('x_d'));
  await after('x_memo', ['x_a', 'x_d']);
  await send(opened, 'POST', '/reset');
  await after('x_memo', ['x_a']);
  await after('x_line', ['x_a']);
  const changed = entityXml('x_line', ['x_a', 'x_e']);
  await opened.write({ [path.join('solution', 'Entities', 'x_line', 'Entity.xml')]: changed });
  await opened.app.reload();
  await after('x_line', ['x_a', 'x_e']);
});

test('two runtimes of one process keep their own definitions', async (t) => {
  const first = await site(t, { columns: ['x_a'] }),
    second = await site(t, { columns: ['x_b'] });
  for (let round = 0; round < 2; round++)
    for (const [opened, columns] of [
      [first, ['x_a']],
      [second, ['x_b']],
    ]) {
      assert.equal(await opened.order(), WRITES);
      assert.deepEqual(await columnsOf(opened, 'x_line'), columns);
    }
});

test('private copies of a state share the recorded source components until one of them writes', () => {
  const components = () => ({ baseline: { a: { values: { name: 'A' } } }, overlays: { a: null }, version: 2 });
  for (const wrap of [
    (part) => ({ tables: { x: [{ id: 1 }] }, dataverse: { other: 1, sourceSolutionComponents: part, last: [] } }),
    (part) => ({ other: 1, sourceSolutionComponents: part, last: [] }),
  ]) {
    const state = wrap(components()),
      copy = clonePrivateState(state),
      partOf = (value) => (value.dataverse ?? value).sourceSolutionComponents;
    assert.equal(JSON.stringify(copy), JSON.stringify(state), 'the same content in the same order');
    assert.notEqual(partOf(copy), partOf(state));
    assert.equal(partOf(copy).baseline, partOf(state).baseline);
    assert.throws(() => (partOf(copy).baseline.a.values.name = 'B'), TypeError);
    writableOverlays(partOf(copy)).b = null;
    assert.deepEqual([Object.keys(partOf(state).overlays), Object.keys(partOf(copy).overlays)], [['a'], ['a', 'b']]);
    // An entry that records a change belongs to each copy, and so does the list that names it.
    const edited = wrap({
        ...components(),
        overlays: { a: { values: { name: 'Own' }, unset: [], from: { name: 'A' } } },
      }),
      another = clonePrivateState(edited);
    delete partOf(another).overlays.a.from;
    partOf(another).overlays.b = null;
    assert.deepEqual(partOf(edited).overlays, { a: { values: { name: 'Own' }, unset: [], from: { name: 'A' } } });
    // A copy for a caller outside the store is its own to change.
    const own = cloneStateData(state);
    partOf(own).baseline.a.values.name = 'B';
    assert.equal(partOf(state).baseline.a.values.name, 'A');
  }
});
