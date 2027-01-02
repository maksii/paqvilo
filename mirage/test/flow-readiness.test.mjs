// @test-kind contract: inspect says for each cloud flow of the export, activated or Draft, whether it runs, what it needs or why it cannot (mirage/docs/operations.md, "What an exported flow needs"), and that configuration makes it run; the Solution is invented
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { runMirageCommand } from '../cli-command.mjs';
import { DataStore } from '../lib/data.mjs';
import { happyPathActions } from '../lib/flow-reachability.mjs';
import { checkConfiguration } from '../lib/preflight.mjs';
import { emptyState } from '../lib/state-import.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const id = (n) => `7a5e0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [LOG, OUTSIDE, DRAFT, NIGHTLY, UNSET, PARENT] = [1, 2, 3, 4, 5, 6].map(id);
const OWNER = id(20);
const DATAVERSE = '/providers/Microsoft.PowerApps/apis/shared_commondataserviceforapps';
const references = {
  dv: {
    api: { name: 'shared_commondataserviceforapps' },
    connection: { connectionReferenceLogicalName: 'x_shareddataverse' },
  },
  writer: {
    api: { name: 'shared_commondataserviceforapps' },
    connection: { connectionReferenceLogicalName: 'x_sharedwriter' },
  },
  sql: { api: { name: 'shared_sql' }, connection: { connectionReferenceLogicalName: 'x_sharedsql' } },
};
const call = (operationId, parameters, apiId = DATAVERSE, connectionName = 'dv') => ({
  type: 'OpenApiConnection',
  inputs: { host: { apiId, operationId, connectionName }, parameters },
});
const rowTrigger = {
  created: {
    ...call('SubscribeWebhookTrigger', {
      'subscriptionRequest/message': 1,
      'subscriptionRequest/entityname': 'x_request',
      'subscriptionRequest/scope': 4,
    }),
    type: 'OpenApiConnectionWebhook',
  },
};
const variable = (schemaName, more = {}) => ({ type: 'String', metadata: { schemaName }, ...more });
const addLog = (value) => ({ Log: call('CreateRecord', { entityName: 'x_logs', 'item/x_name': value }) });

const flow = (key, name, definition, state = 1) => ({
  [`Workflows/${name}.json`]: JSON.stringify({ properties: { connectionReferences: references, definition } }),
  [`Workflows/${name}.json.data.xml`]: `<Workflow WorkflowId="{${key}}" Name="${name}" Category="5" StateCode="${state}" JsonFileName="/Workflows/${name}.json" />`,
});
const attribute = (name, type) =>
  `<attribute PhysicalName="${name}"><Type>${type}</Type><Name>${name}</Name><LogicalName>${name}</LogicalName></attribute>`;
const table = (name) => ({
  [`Entities/${name}/Entity.xml`]: `<Entity><Name>${name}</Name><EntityInfo><entity Name="${name}"><EntitySetName>${name}s</EntitySetName><OwnershipTypeMask>UserOwned</OwnershipTypeMask><attributes>${attribute(name + 'id', 'primarykey')}${attribute('x_name', 'nvarchar')}</attributes></entity></EntityInfo></Entity>`,
});
const role = (key, name, privileges, level = 'Global') => ({
  [`Roles/${name}.xml`]: `<Role id="{${key}}" name="${name}"><RolePrivileges>${privileges.map((item) => `<RolePrivilege name="${item}" level="${level}" />`).join('')}</RolePrivileges></Role>`,
});
const SOLUTION = {
  'Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>InventedRequests</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  ...table('x_request'),
  ...table('x_log'),
  ...role(id(30), 'Request processor', ['prvReadx_request', 'prvCreatex_log', 'prvReadx_log', 'prvAppendx_log']),
  ...role(id(31), 'Request reader', ['prvReadx_request']),
  ...role(id(32), 'Request cleaner', ['prvReadx_request', 'prvDeletex_log']),
  ...role(id(33), 'Log writer', ['prvCreatex_log', 'prvReadx_log', 'prvAppendx_log']),
  'environmentvariabledefinitions/x_prefix/environmentvariabledefinition.xml':
    '<environmentvariabledefinition schemaname="x_prefix"><type>100000000</type><defaultvalue>Seen</defaultvalue></environmentvariabledefinition>',
  ...flow(LOG, 'Log a request', {
    parameters: { 'Prefix (x_prefix)': variable('x_prefix') },
    triggers: rowTrigger,
    actions: addLog("@concat(parameters('Prefix (x_prefix)'), ' ', triggerOutputs()?['body/x_name'])"),
  }),
  ...flow(OUTSIDE, 'Outside', {
    triggers: rowTrigger,
    actions: { Query: call('ExecuteProcedure', {}, '/providers/Microsoft.PowerApps/apis/shared_sql', 'sql') },
  }),
  ...flow(DRAFT, 'Draft', { triggers: rowTrigger, actions: addLog('draft') }, 0),
  ...flow(NIGHTLY, 'Nightly', {
    triggers: { nightly: { type: 'Recurrence', recurrence: { frequency: 'Day', interval: 1 } } },
    actions: { Fetch: { type: 'Http', inputs: { method: 'GET', uri: 'https://api.example.test/items' } } },
  }),
  ...flow(UNSET, 'Unset variable', {
    parameters: { Lost: variable('x_lost'), Kept: variable('x_kept', { defaultValue: 'kept' }) },
    triggers: rowTrigger,
    actions: addLog("@parameters('Lost')"),
  }),
  ...flow(PARENT, 'Parent', {
    triggers: { nightly: { type: 'Recurrence', recurrence: { frequency: 'Day', interval: 1 } } },
    actions: {
      Good: { type: 'Workflow', inputs: { host: { workflowReferenceName: NIGHTLY }, body: {} } },
      Bad: {
        type: 'Workflow',
        runAfter: { Good: ['Succeeded'] },
        inputs: { host: { workflowReferenceName: DRAFT }, body: {} },
      },
    },
  }),
};
const IDENTITY = (roleName) => ({
  dataverse: {
    enabled: true,
    tls: false,
    tds: { enabled: false },
    users: [
      { domainname: 'processor@example.test', fullname: 'Invented processor', objectId: OWNER, roles: [roleName] },
    ],
  },
  connections: { x_shareddataverse: { provider: 'dataverse', principal: { objectId: OWNER } } },
});

async function workspace(t, added = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'flow-readiness-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries({ ...SOLUTION, ...added })) {
    const file = path.join(root, 'solution', name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  }
  const report = async (settings = {}, name = 'paqvilo.config.yml') => {
    const mirage = { runtime: { kind: 'dataverse-api' }, solutionRoots: ['solution'], ...settings };
    await fs.writeFile(path.join(root, name), JSON.stringify({ sites: { requests: { mirage } } }));
    let text = '';
    const write = (part) => (text += part);
    const args = ['inspect', '--config', path.join(root, name), '--site', 'requests', '--runtime', 'dataverse-api'];
    const code = await runMirageCommand(args, { cwd: root, stdout: { write }, stderr: { write } });
    assert.equal(code, 0, text);
    return JSON.parse(text);
  };
  const rows = (list) => new Map(list.map((row) => [row.processId, row]));
  const inspect = async (...args) => rows((await report(...args)).flowReadiness);
  const inspectDrafts = async (...args) => rows((await report(...args)).draftFlowReadiness);
  return { root, report, inspect, inspectDrafts };
}
const kinds = (row) => row.needs.map((need) => need.kind);

test('each activated flow has a verdict with what it needs or what stops it', async (t) => {
  const { inspect } = await workspace(t);
  const flows = await inspect();
  assert.deepEqual([...flows.keys()].sort(), [LOG, OUTSIDE, NIGHTLY, UNSET, PARENT].sort());

  const log = flows.get(LOG);
  assert.deepEqual(
    [log.verdict, log.trigger, log.mode, log.blockers],
    ['needs-configuration', 'dataverse', 'placeholder', []],
  );
  assert.deepEqual(
    log.needs.map(({ kind, reference }) => [kind, reference]),
    [['identity', 'x_shareddataverse']],
  );
  assert.match(log.needs[0].message, /connections\.x_shareddataverse with provider dataverse/);
  assert.deepEqual(log.grants, [
    { entity: 'x_log', operations: ['create'] },
    { entity: 'x_request', operations: ['read'] },
  ]);

  const outside = flows.get(OUTSIDE);
  assert.equal(outside.verdict, 'unsupported');
  assert.deepEqual(outside.blockers, [
    'Unsupported action Query (OpenApiConnection): no local provider serves shared_sql/ExecuteProcedure; configure an explicit action mock or disable it.',
  ]);

  const nightly = flows.get(NIGHTLY);
  assert.deepEqual([nightly.verdict, kinds(nightly)], ['needs-configuration', ['http-service', 'operation-mode']]);

  const unset = flows.get(UNSET);
  assert.deepEqual(kinds(unset), ['identity', 'environment-variable']);
  assert.match(unset.needs[1].message, /^Environment variable x_lost is not defined by the selected Solutions\./);
  assert.match(unset.notes[0], /^Environment variable x_kept is not defined .* default value of its parameter Kept\.$/);

  const parent = flows.get(PARENT);
  assert.equal(parent.verdict, 'unsupported');
  const refused = 'cannot run: A child flow needs a manual (Button) or an HTTP Request trigger.';
  assert.deepEqual(parent.blockers, [
    `Child flow Nightly of action Good ${refused}`,
    `Child flow Draft of action Bad ${refused}`,
  ]);
  assert.deepEqual(kinds(parent), ['operation-mode']);
});

test('the configured identity is checked against what the flow does', async (t) => {
  const { inspect } = await workspace(t);
  const lacking = (await inspect(IDENTITY('Request reader'))).get(LOG);
  assert.equal(lacking.verdict, 'needs-configuration');
  assert.deepEqual(lacking.needs, [
    {
      kind: 'privileges',
      grants: [{ entity: 'x_log', operations: ['create'] }],
      message: 'The configured identity of the flow lacks: create on x_log.',
    },
  ]);
  const ready = (await inspect(IDENTITY('Request processor'), 'ready.yml')).get(LOG);
  assert.deepEqual([ready.verdict, ready.mode, ready.needs, ready.blockers], ['runs', 'exported', [], []]);
});

// Runs the project as the processing identity, creates one request and answers the names that the flows logged.
async function loggedAfterRequest(t, root) {
  const app = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    simulation: { level: 'dry-run' },
    solutionRoots: [path.join(root, 'solution')],
    projectRoot: root,
    port: 0,
    ...IDENTITY('Request processor'),
  });
  ownedFixture(t).add(() => app.close());
  await app.store.create('x_request', { x_name: 'First request' }, { admin: true });
  await app.settle();
  return app.store.state.tables.x_log.map((row) => row.x_name);
}

test('the flow then runs from the export, with configuration only', async (t) => {
  const { root } = await workspace(t);
  assert.deepEqual(await loggedAfterRequest(t, root), ['Seen First request']);
});

// @test-kind contract: a flow that stays a placeholder does not run, and its need names the mode that activates it (mirage/docs/operations.md, What an exported flow needs)
test('a flow that the operation list leaves a placeholder needs its mode, activated or Draft', async (t) => {
  const log = writeLog();
  delete log.inputs.host.connectionName;
  const { root, inspect, inspectDrafts } = await workspace(t, {
    ...caller({ Log: log }),
    ...flow(CHILD, 'Draft without a connection', { triggers: rowTrigger, actions: { Log: log } }, 0),
  });
  const need = (processId) => ({
    kind: 'operation-mode',
    message: `The flow stays a placeholder, because an action names no connection and only the identity of the trigger could run it. Set operations.cloud-flow:${processId}.mode to exported to run the export.`,
  });
  const facts = (row) => [row.mode, row.verdict, row.needs];
  assert.deepEqual(facts((await inspect(READY)).get(CALLER)), ['placeholder', 'needs-configuration', [need(CALLER)]]);
  const draft = (await inspectDrafts(READY)).get(CHILD);
  assert.deepEqual(facts(draft), ['placeholder', 'needs-configuration', [need(CHILD)]]);
  assert.deepEqual(await callerRuns(t, root), []);

  const activated = { ...READY, operations: { [`cloud-flow:${CALLER}`]: { mode: 'exported' } } };
  assert.deepEqual(facts((await inspect(activated, 'activated.yml')).get(CALLER)), ['exported', 'runs', []]);
  assert.equal((await callerRuns(t, root, activated))[0].status, 'Succeeded');

  // The mode is asked beside a privilege, and a connection for every such action makes it unnecessary.
  const reader = (await inspect(IDENTITY('Request reader'), 'reader.yml')).get(CALLER);
  assert.deepEqual(kinds(reader), ['privileges', 'operation-mode']);
  const { connections } = READY;
  const bound = {
    ...READY,
    connections: { ...connections, shared_commondataserviceforapps: connections.x_shareddataverse },
  };
  assert.deepEqual(facts((await inspect(bound, 'bound.yml')).get(CALLER)), ['exported', 'runs', []]);
  assert.equal((await callerRuns(t, root, bound))[0].status, 'Succeeded');
});

// @test-kind contract: flows that share the name of a data pack handler stay placeholders, and one of them runs as a child (mirage/docs/operations.md, What an exported flow needs)
test('flows that share the name of a pack handler need their mode, and one of them runs as a child all the same', async (t) => {
  // Another file, with the display name of the child.
  const twin = flow(id(50), 'Twin', { triggers: rowTrigger, actions: addLog('twin') });
  const sameName = Object.fromEntries(
    Object.entries(twin).map(([file, text]) => [file, text.replace('Name="Twin"', 'Name="Report an error"')]),
  );
  const { root, inspect } = await workspace(t, {
    ...caller({ Report: startChild() }),
    ...child(1),
    ...sameName,
  });
  const file = path.join(root, 'pack.mjs');
  await fs.writeFile(
    file,
    `export default { id: 'invented-handler', name: 'Invented', description: 'Invented', matches: () => true, presets: () => ({}),
      cloudFlows: { 'Report an error': () => ({}) } };\n`,
  );
  const settings = { ...READY, dataPacks: [file] };
  const flows = await inspect(settings);
  for (const [processId, state] of [
    // A flow with a Button trigger needs the mode in any case.
    [CHILD, 'The flow has the mode placeholder'],
    [id(50), 'The flow stays a placeholder, because a data pack handler has its name and another flow has it too'],
  ]) {
    const row = flows.get(processId);
    assert.deepEqual([row.mode, row.verdict], ['placeholder', 'needs-configuration']);
    assert.deepEqual(row.needs, [
      {
        kind: 'operation-mode',
        message: `${state}. Set operations.cloud-flow:${processId}.mode to exported to run the export.`,
      },
    ]);
  }
  assert.deepEqual([flows.get(CALLER).verdict, flows.get(CALLER).needs], ['runs', []]);
  assert.deepEqual(
    (await callerRuns(t, root, settings)).map((run) => run.status),
    ['Succeeded'],
  );
});

test('a portal reports the flows of its Solutions, from a project and from a source folder', async (t) => {
  const { root } = await workspace(t);
  const files = {
    'portal/website.yml': `adx_websiteid: ${id(40)}\nadx_name: Requests\n`,
    'portal/page-templates/Default.pagetemplate.yml': `adx_name: Default\nadx_pagetemplateid: ${id(41)}\nadx_type: 756150000\nadx_rewriteurl: ~/Pages/Page.aspx\n`,
    'portal/web-pages/home/Home.webpage.yml': `adx_name: Home\nadx_webpageid: ${id(42)}\nadx_partialurl: /\nadx_pagetemplateid: ${id(41)}\nadx_isroot: true\n`,
    'project.yml': JSON.stringify({
      version: 2,
      portals: [
        { id: 'main', path: './portal' },
        { id: 'second', path: './portal' },
      ],
      solutions: ['./solution'],
    }),
  };
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
  }
  const inspect = async (...args) => {
    let text = '';
    const write = (part) => (text += part);
    const code = await runMirageCommand(['inspect', ...args], { cwd: root, stdout: { write }, stderr: { write } });
    assert.equal(code, 0, text);
    return JSON.parse(text);
  };
  const verdicts = (flows) => Object.fromEntries(flows.map((row) => [row.processId, row.verdict]));
  const expected = {
    [LOG]: 'needs-configuration',
    [OUTSIDE]: 'unsupported',
    [NIGHTLY]: 'needs-configuration',
    [UNSET]: 'needs-configuration',
    [PARENT]: 'unsupported',
  };
  const project = await inspect('--project', 'project.yml');
  assert.deepEqual(
    project.portals.map((portal) => verdicts(portal.flowReadiness)),
    [expected, expected],
  );
  const source = await inspect('--source', 'portal', '--solution-root', 'solution');
  assert.deepEqual(verdicts(source.flowReadiness), expected);
});

const [CALLER, CHILD, MISSING] = [7, 8, 9].map(id);
const button = { manual: { type: 'Request', kind: 'Button', inputs: { schema: { type: 'object', properties: {} } } } };
const answer = { Answer: { type: 'Response', kind: 'PowerApp', inputs: { statusCode: 200, body: {} } } };
const startChild = (runAfter = {}, target = CHILD) => ({
  type: 'Workflow',
  runAfter,
  inputs: { host: { workflowReferenceName: target }, body: {} },
});
const caller = (actions) => flow(CALLER, 'Caller', { triggers: rowTrigger, actions });
const child = (state, actions = answer) => flow(CHILD, 'Report an error', { triggers: button, actions }, state);
const READY = IDENTITY('Request processor');
// Deletes a row that does not exist, so it fails.
const failing = call('DeleteRecord', { entityName: 'x_logs', recordId: id(99) });
const notFound = 'The child flow has no exported definition in the selected sources.';
const missingChild = (action) => `Child flow ${MISSING} of action ${action} cannot run: ${notFound}`;

/** Writes a data pack that activates a Draft flow. */
const activatingPack = (root, processId) =>
  fs.writeFile(
    path.join(root, 'pack.mjs'),
    `export default { id: 'invented-flows', name: 'Invented', description: 'Invented', matches: () => true, presets: () => ({}),
      operationDefaults: { 'cloud-flow:${processId}': { mode: 'exported', activation: 'local-enabled' } } };\n`,
  );

/** The runs of the flow Caller after a row starts it. */
async function callerRuns(t, root, settings = READY, rows = {}) {
  const app = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    simulation: { level: 'dry-run' },
    solutionRoots: [path.join(root, 'solution')],
    projectRoot: root,
    port: 0,
    ...settings,
  });
  ownedFixture(t).add(() => app.close());
  for (const [name, list] of Object.entries(rows))
    for (const row of list) await app.store.create(name, row, { admin: true });
  await app.store.create('x_request', { x_name: 'First request' }, { admin: true });
  await app.settle();
  return app.flowRuns({ processId: CALLER });
}

test('a child flow that cannot run stops the flow on its normal path', async (t) => {
  const { inspect } = await workspace(t, caller({ Report: startChild({}, MISSING) }));
  const row = (await inspect(READY)).get(CALLER);
  assert.deepEqual([row.verdict, row.blockers], ['unsupported', [missingChild('Report')]]);
  assert.equal('errorBranchBlockers' in row, false);
});

test('one that only a failure reaches does not, and the run names the same action when it is reached', async (t) => {
  const report = { Report: startChild({ Log: ['Failed', 'TimedOut'] }, MISSING) };
  const expected = ['runs', 'exported', [], [{ action: 'Report', message: missingChild('Report') }]];
  const facts = (row) => [row.verdict, row.mode, row.blockers, row.errorBranchBlockers];

  const works = await workspace(t, caller({ ...addLog('Seen'), ...report }));
  assert.deepEqual(facts((await works.inspect(READY)).get(CALLER)), expected);
  const [succeeded] = await callerRuns(t, works.root);
  assert.deepEqual([succeeded.status, succeeded.failedAction], ['Succeeded', null]);

  const fails = await workspace(t, caller({ Log: failing, ...report }));
  const cleaner = IDENTITY('Request cleaner');
  const row = (await fails.inspect(cleaner)).get(CALLER);
  assert.deepEqual(row.errorBranchBlockers, expected[3]);
  const [failed] = await callerRuns(t, fails.root, cleaner);
  assert.equal(failed.status, 'Failed');
  assert.equal(failed.failedAction.action, row.errorBranchBlockers[0].action);
  assert.equal(failed.failedAction.code, 'ChildFlowNotFound');
  assert.ok(row.errorBranchBlockers[0].message.endsWith(failed.failedAction.message));
});

test('a scope that only a failure reaches makes what it holds error handling', async (t) => {
  const scope = (runAfter) => ({ type: 'Scope', runAfter, actions: { Report: startChild({}, MISSING) } });
  const { inspect } = await workspace(t, {
    ...caller({ ...addLog('Seen'), Handle: scope({ Log: ['Failed', 'Skipped', 'TimedOut'] }) }),
    ...flow(CHILD, 'Always', {
      triggers: rowTrigger,
      actions: { ...addLog('Seen'), Handle: scope({ Log: ['Succeeded', 'Failed'] }) },
    }),
  });
  const flows = await inspect(READY);
  const handled = flows.get(CALLER);
  assert.deepEqual([handled.verdict, handled.blockers], ['runs', []]);
  assert.deepEqual(handled.errorBranchBlockers, [{ action: 'Handle/Report', message: missingChild('Handle/Report') }]);
  const always = flows.get(CHILD);
  assert.deepEqual([always.verdict, always.blockers], ['unsupported', [missingChild('Handle/Report')]]);
});

test('an action without local support stops the flow wherever it is, because the runtime refuses the flow', async (t) => {
  const query = call('ExecuteProcedure', {}, '/providers/Microsoft.PowerApps/apis/shared_sql', 'sql');
  const { root, inspect } = await workspace(
    t,
    caller({ ...addLog('Seen'), Query: { ...query, runAfter: { Log: ['Failed'] } } }),
  );
  const row = (await inspect(READY)).get(CALLER);
  assert.deepEqual([row.verdict, row.blockers.length], ['unsupported', 1]);
  assert.deepEqual(await callerRuns(t, root), []);
});

test('a Draft child runs, and a note says so until the configuration activates it', async (t) => {
  const { root, inspect } = await workspace(t, { ...caller({ Report: startChild() }), ...child(0) });
  const row = (await inspect(READY)).get(CALLER);
  assert.deepEqual([row.verdict, row.blockers, row.needs], ['runs', [], []]);
  assert.deepEqual(row.notes, [
    'Child flow Report an error of action Report is not activated in the export. The local run starts it all the same.',
  ]);
  assert.deepEqual(
    (await callerRuns(t, root)).map((run) => run.status),
    ['Succeeded'],
  );
  await activatingPack(root, CHILD);
  const activated = (await inspect({ ...READY, dataPacks: ['./pack.mjs'] }, 'pack.yml')).get(CALLER);
  assert.deepEqual([activated.verdict, activated.notes], ['runs', undefined]);
});

// @test-kind observation: recorded in hosted environments, 2026-12-24 in two runs for a child without a Response action and 2027-01-01 in three runs for a child with the connections of its caller: the parent cannot be turned on
test('a parent that its child flow keeps off does not run, and the verdict says why', async (t) => {
  const refused = (reason) =>
    `The workflow with id '${CHILD}', name Report an error cannot be used as a child workflow because ${reason}.`;
  const silent = child(1, {});
  const invoker = Object.fromEntries(
    Object.entries(child(1)).map(([name, text]) => {
      if (!name.endsWith('.json')) return [name, text];
      const exported = JSON.parse(text);
      for (const reference of Object.values(exported.properties.connectionReferences))
        reference.runtimeSource = 'invoker';
      return [name, JSON.stringify(exported)];
    }),
  );
  const onFailure = { ...addLog('Seen'), Report: startChild({ Log: ['Failed'] }) };
  for (const [actions, files, reason] of [
    [{ Report: startChild() }, silent, 'it is missing a response action'],
    [onFailure, silent, 'it is missing a response action'],
    [{ Report: startChild() }, invoker, 'child workflows only support embedded connections'],
  ]) {
    const { root, inspect } = await workspace(t, { ...caller(actions), ...files });
    const row = (await inspect(READY)).get(CALLER);
    assert.deepEqual([row.verdict, row.mode, row.blockers], ['unsupported', 'placeholder', [refused(reason)]]);
    assert.deepEqual(await callerRuns(t, root), []);
  }
});

test('a child that is mocked needs configuration', async (t) => {
  const { inspect } = await workspace(t, { ...caller({ Report: startChild() }), ...child(1) });
  const operations = { [`cloud-flow:${CHILD}`]: { mode: 'mock', status: 200, body: {} } };
  const mocked = (await inspect({ ...READY, operations }, 'mocked.yml')).get(CALLER);
  assert.deepEqual([mocked.verdict, kinds(mocked)], ['needs-configuration', ['child-flow']]);
});

test('the Draft flows of the export are listed apart, with the verdict of an activated flow', async (t) => {
  const { root, inspect, inspectDrafts } = await workspace(t, child(0));
  assert.equal((await inspect(READY)).has(DRAFT), false);
  const drafts = await inspectDrafts(READY);
  assert.deepEqual([...drafts.keys()].sort(), [DRAFT, CHILD].sort());
  const facts = (row) => [row.state, row.activatedBy, row.verdict, kinds(row)];
  assert.deepEqual(facts(drafts.get(DRAFT)), ['Draft', null, 'runs', []]);
  assert.deepEqual(facts(drafts.get(CHILD)), ['Draft', null, 'needs-configuration', ['operation-mode']]);

  await activatingPack(root, DRAFT);
  const activated = (await inspectDrafts({ ...READY, dataPacks: ['./pack.mjs'] }, 'pack.yml')).get(DRAFT);
  assert.deepEqual([...facts(activated), activated.mode], ['Draft', 'pack', 'runs', [], 'exported']);
});

const WRITER = id(21);
/** Two users: the one of x_shareddataverse, which the trigger reads with, and the one of x_sharedwriter. */
const TWO = (readerRole, writerRole) => {
  const { dataverse, connections } = IDENTITY(readerRole);
  const writer = {
    domainname: 'writer@example.test',
    fullname: 'Invented writer',
    objectId: WRITER,
    roles: [writerRole],
  };
  return {
    dataverse: { ...dataverse, users: [...dataverse.users, writer] },
    connections: { ...connections, x_sharedwriter: { provider: 'dataverse', principal: { objectId: WRITER } } },
  };
};
const writeLog = (runAfter = {}) => ({
  ...call('CreateRecord', { entityName: 'x_logs', 'item/x_name': 'Seen' }, DATAVERSE, 'writer'),
  runAfter,
});
const lacks = (reference, entity, operation) => ({
  kind: 'privileges',
  reference,
  grants: [{ entity, operations: [operation] }],
  message: `The configured identity of connection reference ${reference} lacks: ${operation} on ${entity}.`,
});

test('each step is checked against the identity of its own connection', async (t) => {
  const { root, inspect } = await workspace(t, caller({ Log: writeLog() }));
  const separate = TWO('Request reader', 'Log writer');
  const row = (await inspect(separate)).get(CALLER);
  assert.deepEqual([row.verdict, row.needs, row.blockers], ['runs', [], []]);
  const [run] = await callerRuns(t, root, separate);
  assert.deepEqual([run.status, run.failedAction], ['Succeeded', null]);

  const swapped = (await inspect(TWO('Log writer', 'Request reader'), 'swapped.yml')).get(CALLER);
  assert.equal(swapped.verdict, 'needs-configuration');
  assert.deepEqual(swapped.needs, [
    lacks('x_shareddataverse', 'x_request', 'read'),
    lacks('x_sharedwriter', 'x_log', 'create'),
  ]);
});

test('two connections of one user are one identity', async (t) => {
  const { inspect } = await workspace(t, caller({ Log: writeLog() }));
  const { dataverse, connections } = IDENTITY('Request reader');
  const shared = { dataverse, connections: { ...connections, x_sharedwriter: connections.x_shareddataverse } };
  assert.deepEqual((await inspect(shared)).get(CALLER).needs, [
    {
      kind: 'privileges',
      grants: [{ entity: 'x_log', operations: ['create'] }],
      message: 'The configured identity of the flow lacks: create on x_log.',
    },
  ]);
});

test('a row trigger needs an identity for its own connection', async (t) => {
  const { root, inspect } = await workspace(t, caller({ Log: writeLog() }));
  const settings = TWO('Request reader', 'Log writer');
  delete settings.connections.x_shareddataverse;
  const row = (await inspect(settings)).get(CALLER);
  assert.deepEqual(
    [row.verdict, row.needs.map(({ kind, reference }) => [kind, reference])],
    ['needs-configuration', [['identity', 'x_shareddataverse']]],
  );
  assert.deepEqual(await callerRuns(t, root, settings), []);
});

// The trigger's principal ran every action before. The connection of a trigger decides only the trigger, as for local users.
// @test-kind unproven: the check binds each action to the identity of its own connection, as the local run does; no hosted run of a flow with two connections is recorded
test('the check of two pack principals agrees with the run', async (t) => {
  const { root, inspect } = await workspace(t, caller({ Log: writeLog() }));
  const principal = (userId, entity, operations) => ({
    userId,
    evidence: 'Invented backend',
    grants: [{ entity, operations }],
  });
  const principals = {
    reader: principal(id(22), 'x_request', ['read']),
    writer: principal(id(23), 'x_log', ['read', 'create']),
  };
  await fs.writeFile(
    path.join(root, 'pack.mjs'),
    `export default { id: 'invented-owners', name: 'Invented', description: 'Invented', matches: () => true, presets: () => ({}),
      connectionPrincipals: ${JSON.stringify(principals)} };\n`,
  );
  const settings = {
    dataPacks: [path.join(root, 'pack.mjs')],
    connections: {
      x_shareddataverse: { provider: 'dataverse', principal: 'reader' },
      x_sharedwriter: { provider: 'dataverse', principal: 'writer' },
    },
  };
  const row = (await inspect(settings)).get(CALLER);
  const [run] = await callerRuns(t, root, settings);
  assert.deepEqual([row.verdict, row.needs], ['runs', []]);
  assert.deepEqual([run.status, run.failedAction], ['Succeeded', null]);

  const { x_shareddataverse: reads, x_sharedwriter: writes } = settings.connections;
  const swapped = { ...settings, connections: { x_shareddataverse: writes, x_sharedwriter: reads } };
  assert.deepEqual((await inspect(swapped, 'swapped.yml')).get(CALLER).needs, [
    lacks('x_shareddataverse', 'x_request', 'read'),
    lacks('x_sharedwriter', 'x_log', 'create'),
  ]);
  const unbound = { ...settings, connections: { x_shareddataverse: reads } };
  assert.deepEqual(
    (await inspect(unbound, 'unbound.yml')).get(CALLER).needs.map(({ kind, reference }) => [kind, reference]),
    [['identity', 'x_sharedwriter']],
  );
});

// @test-kind contract: an action that names no connection has the identity of the trigger (mirage/docs/operations.md, Connections and connectors)
test('an action that names no connection is checked against the identity of the trigger', async (t) => {
  const log = writeLog();
  delete log.inputs.host.connectionName;
  const { root, inspect } = await workspace(t, caller({ Log: log }));
  const grants = ['x_request', 'x_log'].map((entity) => ({ entity, operations: ['read', 'create'] }));
  const trigger = { userId: id(22), evidence: 'Invented backend', grants };
  const file = path.join(root, 'pack.mjs');
  await fs.writeFile(
    file,
    `export default { id: 'invented-owner', name: 'Invented', description: 'Invented', matches: () => true, presets: () => ({}),
      connectionPrincipals: ${JSON.stringify({ trigger, reader: { ...trigger, grants: grants.slice(0, 1) } })} };\n`,
  );
  const as = (principal) => ({
    dataPacks: [file],
    // The operation list does not count the identity of the trigger, so without a mode the flow is a placeholder.
    operations: { [`cloud-flow:${CALLER}`]: { mode: 'exported' } },
    connections: { x_shareddataverse: { provider: 'dataverse', principal } },
  });
  const row = (await inspect(as('trigger'))).get(CALLER);
  assert.deepEqual([row.verdict, row.needs], ['runs', []]);
  assert.equal((await callerRuns(t, root, as('trigger')))[0].status, 'Succeeded');

  const { needs } = (await inspect(as('reader'), 'reader.yml')).get(CALLER);
  assert.deepEqual(
    needs.map(({ kind, grants: lacking }) => [kind, lacking]),
    [['privileges', [{ entity: 'x_log', operations: ['create'] }]]],
  );
  assert.equal((await callerRuns(t, root, as('reader')))[0].status, 'Failed');
});

test('what only a failure needs is listed apart and does not change the verdict', async (t) => {
  const outside = { type: 'Http', inputs: { method: 'GET', uri: 'https://api.example.test/items' } };
  const handling = (first) => ({
    Handle: {
      type: 'Scope',
      runAfter: { [first]: ['Failed', 'TimedOut'] },
      actions: {
        Nested: {
          type: 'Scope',
          actions: { Remove: call('DeleteRecord', { entityName: 'x_logs', recordId: id(99) }) },
        },
        Tell: outside,
        Report: startChild(),
      },
    },
  });
  // The child needs configuration on its normal path.
  const { root, inspect } = await workspace(t, {
    ...caller({ ...addLog('Seen'), ...handling('Log') }),
    ...child(1, { Ask: outside, Answer: { ...answer.Answer, runAfter: { Ask: ['Succeeded'] } } }),
  });
  const row = (await inspect(READY)).get(CALLER);
  assert.deepEqual([row.verdict, row.needs, row.blockers], ['runs', [], []]);
  assert.deepEqual(
    row.errorBranchNeeds.map(({ kind, action, flow: started, grants }) => [kind, action ?? started ?? grants]),
    [
      ['privileges', [{ entity: 'x_log', operations: ['delete'] }]],
      ['http-service', 'Handle/Tell'],
      ['child-flow', CHILD],
    ],
  );
  assert.deepEqual(
    (await callerRuns(t, root)).map((run) => run.status),
    ['Succeeded'],
  );
});

const CLOSED = id(72);
const customApi = (name, { bound = false, isFunction = false, privilege = '' } = {}) => ({
  [`customapis/${name}/customapi.xml`]: `<customapi uniquename="${name}"><bindingtype>${bound ? 1 : 0}</bindingtype>${bound ? '<boundentitylogicalname>x_log</boundentitylogicalname>' : ''}<isfunction>${isFunction ? 1 : 0}</isfunction><name>${name}</name>${privilege ? `<executeprivilegename>${privilege}</executeprivilegename>` : ''}</customapi>`,
  [`customapis/${name}/customapiresponseproperties/${name}.Result/customapiresponseproperty.xml`]: `<customapiresponseproperty uniquename="Result"><name>${name}.Result</name><type>10</type></customapiresponseproperty>`,
});
const MESSAGES = {
  ...customApi('x_Lookup'),
  ...customApi('x_Close', { bound: true }),
  ...customApi('x_Count', { isFunction: true }),
  // Any privilege can guard a custom API. This one is in a role of the Solution.
  ...customApi('x_Guarded', { privilege: 'prvDeletex_log' }),
};
const execute = (message) => ({ message, operations: ['execute'] });
const perform = (actionName, { connection = 'writer', runAfter = {} } = {}) => {
  const isBound = actionName.endsWith('x_Close');
  const row = isBound ? { entityName: 'x_logs', recordId: CLOSED } : {};
  const action = call(isBound ? 'PerformBoundAction' : 'PerformUnboundAction', { ...row, actionName }, DATAVERSE);
  if (connection) action.inputs.host.connectionName = connection;
  else delete action.inputs.host.connectionName;
  return { ...action, runAfter };
};
const READS = [
  { entity: 'x_request', operations: ['read'] },
  { entity: 'x_log', operations: ['read'] },
];
const person = (key) => ({ systemuserid: id(key), fullname: `User ${key}`, domainname: `user${key}@example.test` });
/**
 * What inspect says of the flow Caller and how its run ends, with these grants for the trigger and for its second connection.
 * `people` are the users and `apis` the custom APIs that the startup preset declares, and `start` names other options of a start instead of that preset.
 * Those of a startup profile or a state file are no settings of a site, so the check that inspect makes takes them itself.
 */
async function messageOutcome(
  t,
  actions,
  { trigger = [], writer = [], people = [22, 23], apis = [], start, added = {} },
) {
  const { root, inspect } = await workspace(t, { ...caller(actions), ...MESSAGES, ...added });
  const principal = (userId, grants) => ({ userId, evidence: 'Invented backend', grants: [...READS, ...grants] });
  const principals = { trigger: principal(id(22), trigger), writer: principal(id(23), writer) };
  await fs.writeFile(
    path.join(root, 'pack.mjs'),
    `const answer = async () => ({ outputs: { Result: 'done' } });
    const tables = ${JSON.stringify({ systemuser: people.map(person), ...(apis.length ? { customapi: apis } : {}) })};
    export default { id: 'invented-owners', name: 'Invented', description: 'Invented', matches: () => true,
      presets: () => ({ people: { name: 'People', tables }, generated: { name: 'Generated', load: () => ({ tables }) } }),
      datasets: { declared: { tables }, made: () => ({ tables }) },
      customApis: { x_Lookup: answer, x_Close: answer, x_Count: answer, x_Guarded: answer, x_Undefined: answer, x_Extra: answer },
      connectionPrincipals: ${JSON.stringify(principals)} };\n`,
  );
  const settings = {
    dataPacks: [path.join(root, 'pack.mjs')],
    operations: { [`cloud-flow:${CALLER}`]: { mode: 'exported' } },
    connections: {
      x_shareddataverse: { provider: 'dataverse', principal: 'trigger' },
      x_sharedwriter: { provider: 'dataverse', principal: 'writer' },
    },
  };
  const options = { ...settings, ...(start ? start(root) : { preset: 'people' }) };
  const checked = async () => {
    const source = {
      runtime: { kind: 'dataverse-api' },
      solutionRoots: [path.join(root, 'solution')],
      projectRoot: root,
    };
    const { flows } = await checkConfiguration({
      ...source,
      ...options,
      dataPacks: [{ module: settings.dataPacks[0] }],
    });
    return new Map(flows.flowReadiness.map((item) => [item.processId, item]));
  };
  const direct = options.startupProfile || options.stateFile;
  const row = (await (direct ? checked() : inspect(options))).get(CALLER);
  const rows = { x_log: [{ x_logid: CLOSED, x_name: 'Open' }] };
  const [run] = await callerRuns(t, root, options, rows);
  return { row, run };
}

test('a message needs its execute grant for the identity of its own action, and the run agrees', async (t) => {
  for (const message of ['x_Lookup', 'x_Close', 'x_Count', 'Microsoft.Dynamics.CRM.x_Lookup']) {
    const name = message.replace('Microsoft.Dynamics.CRM.', '');
    for (const connection of ['writer', null]) {
      const [own, other] = connection ? ['writer', 'trigger'] : ['trigger', 'writer'];
      const label = `${message} ${own}`;
      const actions = { Ask: perform(message, { connection }) };
      const refused = await messageOutcome(t, actions, { [other]: [execute(name)] });
      assert.equal(refused.row.verdict, 'needs-configuration', label);
      assert.deepEqual(
        refused.row.needs.map(({ kind, grants }) => [kind, grants]),
        [['privileges', [execute(name)]]],
        label,
      );
      assert.match(refused.row.needs[0].message, new RegExp(`lacks: run ${name}\\.$`), label);
      const { action, code } = refused.run.failedAction;
      assert.deepEqual([refused.run.status, action, code], ['Failed', 'Ask', 'LocalBackendPermissionDenied'], label);

      const granted = await messageOutcome(t, actions, { [own]: [execute(name.toUpperCase())] });
      assert.deepEqual([granted.row.verdict, granted.row.needs], ['runs', []], label);
      assert.deepEqual([granted.run.status, granted.run.failedAction], ['Succeeded', null], label);
    }
  }
});

test('a message that only a failure reaches is a need of the error branch', async (t) => {
  const handled = (first) => ({ First: first, Ask: perform('x_Lookup', { runAfter: { First: ['Failed'] } }) });
  const passing = call('GetItem', { entityName: 'x_logs', recordId: CLOSED });
  const quiet = await messageOutcome(t, handled(passing), {});
  assert.deepEqual([quiet.row.verdict, quiet.row.needs], ['runs', []]);
  assert.deepEqual(
    quiet.row.errorBranchNeeds.map(({ kind, reference, grants }) => [kind, reference, grants]),
    [['privileges', 'x_sharedwriter', [execute('x_Lookup')]]],
  );
  assert.deepEqual([quiet.run.status, quiet.run.failedAction], ['Succeeded', null]);

  const missing = call('GetItem', { entityName: 'x_logs', recordId: id(99) });
  const { action, code } = (await messageOutcome(t, handled(missing), {})).run.failedAction;
  assert.deepEqual([action, code], ['Ask', 'LocalBackendPermissionDenied']);
  const granted = await messageOutcome(t, handled(missing), { writer: [execute('x_Lookup')] });
  assert.equal('errorBranchNeeds' in granted.row, false);
  assert.equal(granted.run.status, 'Succeeded');

  // The normal path needs the same message, so it is no second need of the branch, however each action writes the name.
  const both = { Early: perform('x_lookup'), Ask: perform('x_Lookup', { runAfter: { Early: ['Failed'] } }) };
  const { row } = await messageOutcome(t, both, {});
  const privileges = row.needs.filter(({ kind }) => kind === 'privileges');
  assert.deepEqual([privileges.length, 'errorBranchNeeds' in row], [1, false]);
});

test('a message that nothing handles is named, as the run refuses it', async (t) => {
  const plugin = '<plugintypeid><plugintypeexportkey>x</plugintypeexportkey></plugintypeid>';
  const original = customApi('x_Original');
  const definition = 'customapis/x_Original/customapi.xml';
  original[definition] = original[definition].replace('</customapi>', `${plugin}</customapi>`);
  const missing = (name) => `Resource not found for the segment '${name}'.`;
  for (const [message, code, reason] of [
    ['x_Lost', 'UnknownEntity', missing('x_Lost')],
    ['x_Undefined', 'UnknownEntity', `${missing('x_Undefined')} A data pack has a customApis handler of that name`],
    // A bound custom API has no unbound operation, and an operation is found by the case of its name.
    ['x_lookup', 'UnknownEntity', missing('x_lookup')],
    [
      'x_Original',
      'LocalPluginMainOperationUnavailable',
      "Custom API 'x_Original' names an original main-operation plug-in with no trusted local",
    ],
  ]) {
    const grants = { writer: [execute(message)], added: original };
    const { row, run } = await messageOutcome(t, { Ask: perform(message) }, grants);
    assert.equal(row.verdict, 'needs-configuration', message);
    assert.deepEqual(
      row.needs.map(({ kind, action, name }) => [kind, action, name]),
      [['message', 'Ask', message]],
    );
    const text = row.needs[0].message;
    assert.ok(text.startsWith(`Nothing handles the message ${message} of action Ask: ${reason}`), text);
    assert.deepEqual([run.status, run.failedAction.action, run.failedAction.code], ['Failed', 'Ask', code], message);
    assert.ok(text.includes(run.failedAction.message), text);
  }

  const first = call('GetItem', { entityName: 'x_logs', recordId: CLOSED });
  const later = { First: first, Ask: perform('x_Lost', { runAfter: { First: ['Failed'] } }) };
  const quiet = await messageOutcome(t, later, { writer: [execute('x_Lost')] });
  assert.deepEqual([quiet.row.verdict, quiet.row.needs], ['runs', []]);
  assert.deepEqual(
    quiet.row.errorBranchNeeds.map(({ kind, name }) => [kind, name]),
    [['message', 'x_Lost']],
  );
  assert.equal(quiet.run.status, 'Succeeded');
});

test('the requests of a changeset need their grants for the identity of the batch, and the run agrees', async (t) => {
  const request = (operationId, parameters) => ({ name: operationId, operationId, parameters });
  const batch = (requests) => ({ Batch: call('ExecuteChangeset', { requests }, DATAVERSE, 'writer') });
  const add = request('CreateRecord', { entityName: 'x_logs', 'item/x_name': 'Seen' });
  const change = request('UpdateOnlyRecord', { entityName: 'x_logs', recordId: CLOSED, 'item/x_name': 'Seen' });
  const grant = { entity: 'x_log', operations: ['create', 'update'] };
  // The grants of the trigger do not help: the batch runs as its own connection.
  const refused = await messageOutcome(t, batch([add, change]), { trigger: [grant] });
  assert.deepEqual(
    [refused.row.verdict, refused.row.needs.map(({ kind, reference, grants }) => [kind, reference, grants])],
    ['needs-configuration', [['privileges', 'x_sharedwriter', [grant]]]],
  );
  assert.deepEqual(
    [refused.run.failedAction.action, refused.run.failedAction.code],
    ['Batch', 'LocalBackendPermissionDenied'],
  );
  const granted = await messageOutcome(t, batch([add, change]), { writer: [grant] });
  assert.deepEqual([granted.row.verdict, granted.row.needs], ['runs', []]);
  assert.deepEqual([granted.run.status, granted.run.failedAction], ['Succeeded', null]);

  const fixed = [
    `@json('${JSON.stringify([add])}')`,
    [`@json('${JSON.stringify(add)}')`],
    [{ ...add, operationId: "@concat('Create', 'Record')" }],
    [{ ...add, parameters: `@json('${JSON.stringify(add.parameters)}')` }],
  ];
  for (const requests of fixed) {
    const label = JSON.stringify(requests);
    const known = await messageOutcome(t, batch(requests), { writer: [grant] });
    assert.deepEqual([known.row.verdict, known.run.status], ['runs', 'Succeeded'], label);
    const lacks = await messageOutcome(t, batch(requests), { writer: [] });
    assert.deepEqual([lacks.row.verdict, kinds(lacks.row)], ['needs-configuration', ['privileges']], label);
    assert.equal(lacks.run.status, 'Failed', label);
  }
  // Only the run knows its own name, also when it takes nothing of it.
  const built = (value) => `@json(concat(substring(workflow()['run']['name'], 0, 0), '${JSON.stringify(value)}'))`;
  for (const requests of [
    built([add]),
    [built(add)],
    [{ ...add, operationId: "@concat('CreateRecord', substring(workflow()['run']['name'], 0, 0))" }],
    [{ ...add, parameters: built(add.parameters) }],
  ])
    for (const [writer, status] of [
      [[grant], 'Succeeded'],
      [[], 'Failed'],
    ]) {
      const label = JSON.stringify(requests);
      const { row, run } = await messageOutcome(t, batch(requests), { writer });
      assert.deepEqual([row.verdict, row.needs], ['runs-when', []], label);
      assert.deepEqual(
        row.runsWhen.map(({ kind, action }) => [kind, action]),
        [['changeset', 'Batch']],
        label,
      );
      assert.equal(run.status, status, label);
    }

  const first = call('GetItem', { entityName: 'x_logs', recordId: CLOSED });
  const later = { First: first, Batch: { ...batch('@variables()').Batch, runAfter: { First: ['Failed'] } } };
  const quiet = await messageOutcome(t, later, {});
  assert.deepEqual([quiet.row.verdict, 'runsWhen' in quiet.row], ['runs', false]);
  assert.deepEqual(
    quiet.row.errorBranchNeeds.map(({ kind }) => kind),
    ['changeset'],
  );
});

test('a row trigger whose subscription fails never starts its flow, and the verdict says why', async (t) => {
  const fault = 'To use FilteringAttributes, your trigger must include an Update event';
  for (const [message, verdict, runs] of [
    [1, 'unsupported', 0],
    [4, 'runs', 1],
  ]) {
    const trigger = structuredClone(rowTrigger);
    Object.assign(trigger.created.inputs.parameters, {
      'subscriptionRequest/message': message,
      'subscriptionRequest/filteringattributes': 'x_name',
    });
    const { root, inspect } = await workspace(
      t,
      flow(CALLER, 'Caller', { triggers: trigger, actions: addLog('Seen') }),
    );
    const settings = IDENTITY('Request processor');
    const row = (await inspect(settings)).get(CALLER);
    assert.equal(row.verdict, verdict);
    assert.deepEqual(
      row.blockers.map((text) => text.includes(`"${fault}"`)),
      verdict === 'runs' ? [] : [true],
    );
    assert.equal((await callerRuns(t, root, settings)).length, runs);
  }

  // A lookup by the name of its value column, and a table that the Solutions do not have.
  const entity = 'Entities/x_request/Entity.xml';
  const added = {
    [entity]: SOLUTION[entity].replace('</attributes>', `${attribute('x_parent', 'lookup')}</attributes>`),
  };
  for (const [name, blocked] of [
    ['x_request', [true]],
    ['x_unknown', []],
  ]) {
    const trigger = structuredClone(rowTrigger);
    Object.assign(trigger.created.inputs.parameters, {
      'subscriptionRequest/message': 3,
      'subscriptionRequest/entityname': name,
      'subscriptionRequest/filteringattributes': '_x_parent_value',
    });
    const definition = { triggers: trigger, actions: addLog('Seen') };
    const { inspect } = await workspace(t, { ...added, ...flow(CALLER, 'Caller', definition) });
    const { blockers } = (await inspect(IDENTITY('Request processor'))).get(CALLER);
    assert.deepEqual(
      blockers.map((text) => text.includes('not valid in entity x_request: _x_parent_value')),
      blocked,
      name,
    );
  }
});

test('a site with startup profiles is judged for each of them', async (t) => {
  const preset = (people) => ({ name: 'Invented', tables: { systemuser: people.map(person) } });
  const principal = { userId: id(23), evidence: 'Invented backend', grants: [...READS, execute('x_Lookup')] };
  const { root, report, inspect } = await workspace(t, {
    ...caller({ Ask: perform('x_Lookup', { connection: 'dv' }) }),
    ...MESSAGES,
  });
  const pack = path.join(root, 'pack.mjs');
  await fs.writeFile(
    pack,
    `export default { id: 'invented-owners', name: 'Invented', description: 'Invented', matches: () => true,
      presets: () => (${JSON.stringify({ full: preset([22, 23]), other: preset([23]), bare: preset([22]) })}),
      customApis: { x_Lookup: async () => ({ outputs: { Result: 'done' } }) },
      connectionPrincipals: { owner: ${JSON.stringify(principal)} } };\n`,
  );
  const settings = {
    dataPacks: [pack],
    operations: { [`cloud-flow:${CALLER}`]: { mode: 'exported' } },
    connections: { x_shareddataverse: { provider: 'dataverse', principal: 'owner' } },
  };
  const judged = async (profiles) => (await inspect({ ...settings, profiles })).get(CALLER);

  // A start without a profile lacks the row, but the site has profiles and each of them brings it.
  const all = await judged({ team: { preset: 'full' }, review: { preset: 'other' } });
  assert.deepEqual([all.verdict, all.needs], ['runs', []]);
  for (const field of ['startupProfiles', 'otherProfiles']) assert.equal(field in all, false, field);

  const some = await judged({
    team: { preset: 'full' },
    review: { preset: 'bare' },
    empty: {},
    demo: { preset: 'other' },
  });
  assert.deepEqual(
    [some.verdict, some.startupProfiles, kinds(some)],
    ['needs-configuration', ['review', 'empty'], ['systemuser']],
  );
  assert.deepEqual(
    some.otherProfiles.map(({ startupProfiles, verdict, needs }) => [startupProfiles, verdict, needs]),
    [[['team', 'demo'], 'runs', []]],
  );
  for (const [name, status] of [
    ['full', 'Succeeded'],
    ['other', 'Succeeded'],
    ['bare', 'Failed'],
  ])
    assert.equal((await callerRuns(t, root, { ...settings, preset: name }))[0].status, status, name);

  // A profile that cannot start is no verdict about a flow.
  const broken = await report({ ...settings, profiles: { team: { preset: 'full' }, broken: { preset: 'absent' } } });
  assert.equal(broken.flowReadiness.find(({ processId }) => processId === CALLER).verdict, 'runs');
  const refused = broken.diagnostics.filter(({ code }) => code === 'STARTUP_PROFILE_REFUSED');
  assert.deepEqual(
    refused.map(({ severity, profile: name }) => [severity, name]),
    [['warning', 'broken']],
  );
  assert.match(refused[0].message, /absent/);

  const denied = await report({ ...settings, profiles: { broken: { preset: 'absent' } } });
  assert.deepEqual(denied.flowReadiness, []);
  assert.deepEqual(denied.draftFlowReadiness, []);
  assert.deepEqual(
    denied.diagnostics.filter(({ code }) => code === 'STARTUP_PROFILE_REFUSED').map(({ profile }) => profile),
    ['broken'],
  );

  const none = await judged({ review: { preset: 'bare' }, empty: {} });
  assert.deepEqual([none.verdict, 'startupProfiles' in none], ['needs-configuration', false]);
});

// The host of a portal applies the datasets of a startup profile.
const profile = (root, datasets) => {
  const sourceDir = path.join(root, 'portal');
  mkdirSync(path.join(sourceDir, 'web-pages', 'home'), { recursive: true });
  const page = `adx_webpageid: ${id(61)}\nadx_name: Home\nadx_partialurl: /\n`;
  writeFileSync(path.join(sourceDir, 'web-pages', 'home', 'Home.webpage.yml'), page);
  writeFileSync(path.join(sourceDir, 'website.yml'), `adx_websiteid: ${id(60)}\nadx_name: Invented requests`);
  return { runtime: { kind: 'power-pages' }, sourceDir, startupProfile: { datasets } };
};

test('profiles share query checks for the same start rows but keep their own dataset findings', async (t) => {
  const fetchXml = '<fetch><entity name="x_log"><attribute name="x_lost"/></entity></fetch>';
  const { root } = await workspace(t, caller({ List: call('ListRecords', { entityName: 'x_logs', fetchXml }) }));
  profile(root, []);
  const pack = path.join(root, 'pack.mjs');
  await fs.writeFile(
    pack,
    `export default { id: 'samples', name: 'Samples', description: 'Invented', matches: () => true,
      presets: () => ({}), dataset: () => { throw new Error('an inspection runs no dataset factory'); },
      datasets: { declared: { mappings: { x_log: { fields: { x_lost: { type: 'string' } } } } } } };`,
  );
  const profiles = {
    one: { datasets: ['first'] },
    two: { datasets: ['second'] },
    three: { datasets: ['declared'] },
    four: {
      datasets: ['first'],
      operations: { [`cloud-flow:${CALLER}`]: { mode: 'exported', steps: { List: { mode: 'disabled' } } } },
    },
  };
  const mirage = { ...READY, dataPacks: [pack], solutionRoots: ['solution'], profiles };
  const config = path.join(root, 'sites.config.json');
  const site = { mirage, source: './portal', environments: { dev: 'https://requests.example.invalid' } };
  await fs.writeFile(config, JSON.stringify({ sites: { requests: site } }));
  const fetch = DataStore.prototype.fetchXml;
  const queried = new Set();
  t.mock.method(DataStore.prototype, 'fetchXml', function (xml, ...args) {
    if (this.recordPipeline?.organizationApi && xml.includes('x_lost')) queried.add(this);
    return fetch.call(this, xml, ...args);
  });
  let text = '';
  const out = { write: (part) => (text += part) };
  const args = ['inspect', '--config', config, '--site', 'requests'];
  assert.equal(await runMirageCommand(args, { cwd: root, stdout: out, stderr: out }), 0, text);
  const row = JSON.parse(text).flowReadiness.find(({ processId }) => processId === CALLER);
  assert.deepEqual(
    [row, ...row.otherProfiles].map(({ startupProfiles, verdict }) => [startupProfiles, verdict]),
    [
      [['one'], 'runs-when'],
      [['two'], 'runs-when'],
      [['three'], 'runs'],
      [['four'], 'runs'],
    ],
  );
  assert.match(row.runsWhen[0].message, /dataset first/);
  assert.match(row.otherProfiles[0].runsWhen[0].message, /dataset second/);
  assert.deepEqual(row.otherProfiles[2].grants, [{ entity: 'x_request', operations: ['read'] }]);
  assert.equal(queried.size, 2, 'the base and two generated datasets share one check, the new mapping needs another');
});

test('a dataset fills the row of a custom API that a file has, in the report as in the run', async (t) => {
  const extra = { customapiid: id(73), uniquename: 'x_Extra', name: 'x_Extra', bindingtype: 0, isfunction: false };
  const actions = { Then: perform('x_Extra') };
  for (const [options, verdict, status] of [
    [{}, 'runs', 'Succeeded'],
    // The rows of a temporary file are left as they are, so the custom API has no name.
    [{ temporary: true }, 'needs-configuration', 'Failed'],
  ]) {
    const { row, run } = await messageOutcome(t, actions, {
      writer: [execute('x_Extra')],
      apis: [extra],
      start: (root) => {
        const file = path.join(root, 'apis.json');
        const hosted = { customapiid: id(73), description: 'Hosted' };
        writeFileSync(file, JSON.stringify({ tables: { customapi: [hosted] } }));
        return profile(root, [{ id: 'apis', file, ...options }, { id: 'declared' }]);
      },
    });
    assert.deepEqual([row.verdict, run.status], [verdict, status]);
  }
});

test('a custom API that the startup preset defines is handled beside those of the Solution', async (t) => {
  const extra = { customapiid: id(73), uniquename: 'x_Extra', name: 'x_Extra', bindingtype: 0, isfunction: false };
  const actions = { Ask: perform('x_Lookup'), Then: perform('x_Extra', { runAfter: { Ask: ['Succeeded'] } }) };
  const outcome = (apis, start) =>
    messageOutcome(t, actions, { writer: [execute('x_Lookup'), execute('x_Extra')], apis, start });
  const declared = await outcome([extra]);
  assert.deepEqual([declared.row.verdict, declared.row.needs], ['runs', []]);
  assert.deepEqual([declared.run.status, declared.run.failedAction], ['Succeeded', null]);

  for (const [apis, status] of [
    [[extra], 'Succeeded'],
    [[], 'Failed'],
  ]) {
    const { row, run } = await outcome(apis, () => ({ preset: 'generated' }));
    assert.equal(row.verdict, 'runs-when');
    const conditions = row.runsWhen.filter(({ kind }) => kind === 'message');
    assert.deepEqual(
      conditions.map(({ action, name }) => [action, name]),
      [['Then', 'x_Extra']],
    );
    assert.match(conditions[0].message, /^Action Then runs when a custom API x_Extra exists\./);
    assert.equal(run.status, status);
  }

  // The condition of a child flow is one of its parent.
  const parent = await messageOutcome(
    t,
    { Start: startChild() },
    {
      writer: [execute('x_Lookup')],
      start: () => ({ preset: 'generated' }),
      added: child(1, { Ask: perform('x_Lookup'), Answer: { ...answer.Answer, runAfter: { Ask: ['Succeeded'] } } }),
    },
  );
  assert.deepEqual([parent.row.verdict, parent.row.needs], ['runs-when', []]);
  assert.deepEqual(
    parent.row.runsWhen.map(({ kind, flow: started }) => [kind, started]),
    [['child-flow', CHILD]],
  );
  assert.equal(parent.run.status, 'Succeeded');
});

test('a message needs the systemuser of its pack identity in the rows of the start', async (t) => {
  const actions = { Ask: perform('x_Lookup') };
  const outcome = (more) => messageOutcome(t, actions, { writer: [execute('x_Lookup')], ...more });
  const absent = async (more, label) => {
    const { row, run } = await outcome(more);
    assert.equal(row.verdict, 'needs-configuration', label);
    assert.deepEqual(
      row.needs.map(({ kind, action, reference, userId }) => [kind, action, reference, userId]),
      [['systemuser', 'Ask', 'x_sharedwriter', id(23)]],
      label,
    );
    assert.match(
      row.needs[0].message,
      /no source of the inspected start has that row\. Add it to the startup preset or a dataset/,
    );
    assert.deepEqual([run.failedAction.action, run.failedAction.code], ['Ask', 'LocalBackendIdentityRequired'], label);
  };
  // Nothing asks for the user of the trigger, which runs no message.
  await absent({ people: [22] }, 'a preset without the row');
  await absent({ start: () => ({}) }, 'no preset');

  const file = (root) => {
    const at = path.join(root, 'people.json');
    writeFileSync(at, JSON.stringify({ tables: { systemuser: [person(23)] } }));
    return profile(root, [{ id: 'people', file: at }]);
  };
  for (const [label, start] of [
    ['a dataset of the pack', (root) => profile(root, [{ id: 'declared' }])],
    ['a dataset file', file],
  ]) {
    const { row, run } = await outcome({ start });
    assert.deepEqual([row.verdict, row.needs, 'runsWhen' in row], ['runs', [], false], label);
    assert.equal(run.status, 'Succeeded', label);
  }

  // Only a start runs the function of a pack, so the same report stands for a run that succeeds and for one that does not.
  for (const [source, start] of [
    ['the startup preset generated', () => ({ preset: 'generated' })],
    ['the dataset made', (root) => profile(root, [{ id: 'made' }])],
  ])
    for (const [people, status] of [
      [[22, 23], 'Succeeded'],
      [[22], 'Failed'],
    ]) {
      const { row, run } = await outcome({ start, people });
      assert.deepEqual([row.verdict, row.needs], ['runs-when', []], source);
      assert.deepEqual(
        row.runsWhen.map(({ kind, userId }) => [kind, userId]),
        [['systemuser', id(23)]],
      );
      assert.ok(row.runsWhen[0].message.startsWith('Action Ask runs when the row of systemuser '), source);
      assert.ok(row.runsWhen[0].message.endsWith(`${source} generates its rows.`), row.runsWhen[0].message);
      assert.equal(run.status, status, source);
    }
});

test('the rows of a saved state decide as those of the start that restores it', async (t) => {
  const stateFile = (root) => path.join(root, 'state', 'state.json');
  for (const [people, verdict, status] of [
    [[23], 'runs', 'Succeeded'],
    [[22], 'needs-configuration', 'Failed'],
  ]) {
    const start = (root) => {
      mkdirSync(path.dirname(stateFile(root)), { recursive: true });
      const saved = { ...emptyState(), tables: { systemuser: people.map(person) } };
      writeFileSync(stateFile(root), JSON.stringify(saved));
      return { stateFile: stateFile(root), simulation: undefined };
    };
    const { row, run } = await messageOutcome(
      t,
      { Ask: perform('x_Lookup') },
      { writer: [execute('x_Lookup')], start },
    );
    assert.equal(row.verdict, verdict);
    assert.equal(run.status, status);
  }
});

test('a local user needs no grant for a message, only the privilege that a custom API names', async (t) => {
  for (const [message, roleName, needs, status] of [
    ['x_Lookup', 'Request reader', [], 'Succeeded'],
    ['x_Guarded', 'Request cleaner', [], 'Succeeded'],
    ['x_Guarded', 'Request reader', [[{ ...execute('x_Guarded'), privilege: 'prvDeletex_log' }]], 'Failed'],
  ]) {
    const { root, inspect } = await workspace(t, {
      ...caller({ Ask: perform(message, { connection: 'dv' }) }),
      ...MESSAGES,
    });
    await fs.writeFile(
      path.join(root, 'pack.mjs'),
      `const answer = async () => ({ outputs: { Result: 'done' } });
      export default { id: 'invented-messages', name: 'Invented', description: 'Invented', matches: () => true, presets: () => ({}),
        customApis: { x_Lookup: answer, x_Guarded: answer } };\n`,
    );
    const settings = { ...IDENTITY(roleName), dataPacks: [path.join(root, 'pack.mjs')] };
    const row = (await inspect(settings)).get(CALLER);
    const label = `${message} ${roleName}`;
    assert.deepEqual(
      row.needs.map(({ grants }) => grants),
      needs,
      label,
    );
    assert.equal(row.verdict, needs.length ? 'needs-configuration' : 'runs', label);
    if (needs.length) assert.match(row.needs[0].message, /lacks: run x_Guarded \(prvDeletex_log\)\.$/);
    assert.equal((await callerRuns(t, root, settings))[0].status, status, label);
  }
});

test('"Update a row" needs create only when its row is missing, and the run agrees', async (t) => {
  const update = (recordId) => ({
    Log: call('UpdateRecord', { entityName: 'x_logs', recordId, 'item/x_name': 'Changed' }),
  });
  const principal = (userId, operations) => ({
    userId,
    evidence: 'Invented backend',
    grants: [
      { entity: 'x_request', operations: ['read'] },
      { entity: 'x_log', operations },
    ],
  });
  const principals = {
    updater: principal(id(22), ['read', 'update']),
    reader: principal(id(23), ['read']),
    upserter: principal(id(24), ['read', 'update', 'create']),
  };
  for (const [recordId, status] of [
    [id(70), 'Succeeded'],
    [id(71), 'Failed'],
  ]) {
    const { root, inspect } = await workspace(t, caller(update(recordId)));
    await fs.writeFile(
      path.join(root, 'pack.mjs'),
      `export default { id: 'invented-owner', name: 'Invented', description: 'Invented', matches: () => true, presets: () => ({}),
        connectionPrincipals: ${JSON.stringify(principals)} };\n`,
    );
    const as = (name) => ({
      dataPacks: [path.join(root, 'pack.mjs')],
      operations: { [`cloud-flow:${CALLER}`]: { mode: 'exported' } },
      connections: { x_shareddataverse: { provider: 'dataverse', principal: name } },
    });
    const rows = { x_log: [{ x_logid: id(70), x_name: 'Before' }] };
    const row = (await inspect(as('updater'))).get(CALLER);
    assert.deepEqual([row.verdict, row.needs, 'errorBranchNeeds' in row], ['runs', [], false]);
    assert.deepEqual(row.onlyWhenMissing, [
      {
        kind: 'privileges',
        grants: [{ entity: 'x_log', operations: ['create'] }],
        message: 'The configured identity of the flow lacks: create on x_log.',
      },
    ]);
    assert.equal((await callerRuns(t, root, as('updater'), rows))[0].status, status);

    const upserter = (await inspect(as('upserter'), 'upserter.yml')).get(CALLER);
    assert.deepEqual([upserter.verdict, 'onlyWhenMissing' in upserter], ['runs', false]);
    assert.equal((await callerRuns(t, root, as('upserter'), rows))[0].status, 'Succeeded');

    const reader = (await inspect(as('reader'), 'reader.yml')).get(CALLER);
    assert.deepEqual(
      [reader.verdict, reader.needs.map(({ grants }) => grants)],
      ['needs-configuration', [[{ entity: 'x_log', operations: ['update'] }]]],
    );
    assert.equal((await callerRuns(t, root, as('reader'), rows))[0].status, 'Failed');
  }
});

const LINKS = {
  'Entities/x_log/Entity.xml': table('x_log')['Entities/x_log/Entity.xml'].replace(
    '</attributes>',
    `${attribute('x_requestid', 'lookup')}</attributes>`,
  ),
  'Other/Relationships/x_request.xml': `<EntityRelationships><EntityRelationship Name="x_request_logs"><EntityRelationshipType>OneToMany</EntityRelationshipType><ReferencingEntityName>x_log</ReferencingEntityName><ReferencedEntityName>x_request</ReferencedEntityName><ReferencingAttributeName>x_requestid</ReferencingAttributeName></EntityRelationship><EntityRelationship Name="x_log_requests"><EntityRelationshipType>ManyToMany</EntityRelationshipType><FirstEntityName>x_log</FirstEntityName><SecondEntityName>x_request</SecondEntityName><IntersectEntityName>x_log_request</IntersectEntityName><Entity1IntersectAttribute>x_logid</Entity1IntersectAttribute><Entity2IntersectAttribute>x_requestid</Entity2IntersectAttribute></EntityRelationship></EntityRelationships>`,
};
const REQUEST = "x_requests(@{triggerOutputs()?['body/x_requestid']})";
const MAIL_TO = (operationId, more = {}) =>
  call(operationId, {
    entityName: 'emails',
    'item/subject': 'Hello',
    'item/activitypointer_activity_parties': [
      { participationtypemask: 2, 'partyid@odata.bind': `contacts(${id(80)})` },
    ],
    ...more,
  });
const ACTIVITY = ['Create', 'Read', 'Write', 'Append', 'AppendTo'].map((name) => `prv${name}Activity`);
const CONTACT = ['prvReadContact', 'prvAppendToContact'];
const CONTACTS = { contact: [{ contactid: id(80), lastname: 'Reader' }] };
const DRAFTED = { ...CONTACTS, email: [{ activityid: id(81), subject: 'Draft' }] };
const LOGGED = { x_log: [{ x_logid: id(70), x_name: 'Before' }] };
const needed = (entity, ...operations) => [{ entity, operations }];
// Each case: the action, the stored rows, the privileges that suffice, and the needs without one of them.
const LINKED = {
  'a bind': [
    call('CreateRecord', { entityName: 'x_logs', 'item/x_name': 'Seen', 'item/x_requestid@odata.bind': REQUEST }),
    {},
    ['prvCreatex_log', 'prvReadx_log', 'prvAppendx_log', 'prvAppendTox_request'],
    { prvAppendx_log: needed('x_log', 'append'), prvAppendTox_request: needed('x_request', 'appendto') },
  ],
  'an email with parties': [
    MAIL_TO('CreateRecord'),
    CONTACTS,
    [...ACTIVITY, ...CONTACT],
    {
      prvAppendToActivity: needed('email', 'appendto'),
      prvAppendActivity: needed('email', 'append'),
      prvAppendToContact: needed('contact', 'appendto'),
    },
  ],
  'new parties of an email': [
    MAIL_TO('UpdateOnlyRecord', { recordId: id(81) }),
    DRAFTED,
    ['prvReadActivity', 'prvWriteActivity', 'prvAppendActivity', 'prvAppendToActivity', ...CONTACT],
    {
      prvAppendToActivity: needed('email', 'appendto'),
      prvAppendActivity: needed('email', 'append'),
      prvAppendToContact: needed('contact', 'appendto'),
    },
  ],
  'a many-to-many relationship': [
    call('AssociateEntities', {
      entityName: 'x_logs',
      recordId: id(70),
      associationEntityRelationship: 'x_log_requests',
      '@odata.id': REQUEST,
    }),
    LOGGED,
    ['prvReadx_log', 'prvAppendx_log', 'prvAppendTox_log', 'prvAppendx_request', 'prvAppendTox_request'],
    { prvAppendx_log: needed('x_log', 'append'), prvAppendx_request: needed('x_request', 'append') },
  ],
};
for (const [name, [action, rows, privileges, refused]] of Object.entries(LINKED))
  test(`the check of the roles of a user agrees with the run for ${name}`, async (t) => {
    const roles = [null, ...Object.keys(refused)];
    const { root, inspect } = await workspace(t, {
      ...LINKS,
      ...caller({ Link: action }),
      ...Object.assign(
        {},
        ...roles.map((dropped, n) =>
          role(id(90 + n), `Linker ${n}`, ['prvReadx_request', ...privileges.filter((item) => item !== dropped)]),
        ),
      ),
    });
    for (const [n, dropped] of roles.entries()) {
      const settings = {
        ...IDENTITY(`Linker ${n}`),
        operations: { [`cloud-flow:${CALLER}`]: { mode: 'exported' } },
      };
      const row = (await inspect(settings, `linker-${n}.yml`)).get(CALLER);
      const [run] = await callerRuns(t, root, settings, rows);
      const needs = row.needs.map(({ grants }) => grants);
      if (dropped === null) assert.deepEqual([row.verdict, needs, run.status], ['runs', [], 'Succeeded']);
      else
        assert.deepEqual(
          [dropped, row.verdict, needs, run.status],
          [dropped, 'needs-configuration', [refused[dropped]], 'Failed'],
        );
    }
  });

test('"Update a row" of an email asks a user for the link of its parties whether the email exists or not', async (t) => {
  const { root, inspect } = await workspace(t, {
    ...caller({ Mail: MAIL_TO('UpdateRecord', { recordId: id(81) }) }),
    ...role(id(90), 'Mail updater', [
      'prvReadx_request',
      ...ACTIVITY.filter((name) => !['prvCreateActivity', 'prvAppendToActivity'].includes(name)),
      ...CONTACT,
    ]),
    ...role(id(91), 'Mail linker', [
      'prvReadx_request',
      ...ACTIVITY.filter((name) => name !== 'prvCreateActivity'),
      ...CONTACT,
    ]),
  });
  for (const [name, verdict, needs, stored] of [
    ['Mail updater', 'needs-configuration', [needed('email', 'appendto')], 'Failed'],
    ['Mail linker', 'runs', [], 'Succeeded'],
  ]) {
    const settings = {
      ...IDENTITY(name),
      operations: { [`cloud-flow:${CALLER}`]: { mode: 'exported' } },
    };
    const row = (await inspect(settings, `${name.replace(' ', '-')}.yml`)).get(CALLER);
    assert.deepEqual([row.verdict, row.needs.map(({ grants }) => grants)], [verdict, needs], name);
    assert.deepEqual(
      row.onlyWhenMissing.map(({ grants }) => grants),
      [needed('email', 'create')],
      name,
    );
    assert.equal((await callerRuns(t, root, settings, DRAFTED))[0].status, stored, name);
    assert.equal((await callerRuns(t, root, settings, CONTACTS))[0].status, 'Failed', name);
  }
});

const SUCCESSOR = id(22);
const TEAM = id(85);
const OWNED = ['prvReadx_request', 'prvReadx_log', 'prvCreatex_log', 'prvWritex_log', 'prvReadUser', 'prvReadTeam'];
/** The user of the flow with a role, and a second user and a team, who hold another one. */
const PEOPLE = (roleName, otherRole = 'Log reader') => {
  const settings = IDENTITY(roleName);
  const other = { domainname: 'successor@example.test', fullname: 'Invented successor', objectId: SUCCESSOR };
  settings.dataverse.users.push({ ...other, roles: [otherRole] });
  return { ...settings, operations: { [`cloud-flow:${CALLER}`]: { mode: 'exported' } } };
};
// The team is made on the running organization, since a user of the settings cannot be one.
async function ownerRun(t, root, settings, { owner, ownerOfLog, teamRole = id(91) }) {
  const app = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    simulation: { level: 'dry-run' },
    solutionRoots: [path.join(root, 'solution')],
    projectRoot: root,
    port: 0,
    ...settings,
  });
  ownedFixture(t).add(() => app.close());
  const admin = { admin: true };
  const rows = app.store.tableRows('systemuser');
  const users = Object.fromEntries(
    ['processor', 'successor'].map((name) => [
      name,
      { id: rows.find((row) => row.domainname === `${name}@example.test`).systemuserid, logical_name: 'systemuser' },
    ]),
  );
  const { businessunitid } = app.store.tableRows('businessunit').find((unit) => !unit.parentbusinessunitid);
  await app.store.create('team', { teamid: TEAM, name: 'Invented team', teamtype: 0, businessunitid }, admin);
  if (teamRole) await app.store.create('teamroles', { teamid: TEAM, roleid: teamRole }, admin);
  if (ownerOfLog)
    await app.store.create('x_log', { x_logid: id(70), x_name: 'Before', ownerid: users[ownerOfLog] }, admin);
  await app.store.create('x_request', { x_name: owner === 'team' ? TEAM : users[owner].id }, admin);
  await app.settle();
  const [run] = await app.flowRuns({ processId: CALLER });
  const log = app.store.tableRows('x_log')[0];
  const { journal } = await (await fetch(`${app.url}/_sim/api/flow-runs/${run.id}`)).json();
  return { status: run.status, error: JSON.stringify(journal), owner: log?.ownerid?.id, users };
}
const ownerBind = (set) => ({ 'item/ownerid@odata.bind': `${set}(@{triggerOutputs()?['body/x_name']})` });
const createFor = (set) => ({
  Own: call('CreateRecord', { entityName: 'x_logs', 'item/x_name': 'Seen', ...ownerBind(set) }),
});
const updateFor = (set, operationId = 'UpdateOnlyRecord') => ({
  Own: call(operationId, { entityName: 'x_logs', recordId: id(70), 'item/x_name': 'Seen', ...ownerBind(set) }),
});
const LOG_ROLES = {
  ...role(id(91), 'Log reader', ['prvReadx_log']),
  ...role(id(92), 'Log owner', OWNED),
  ...role(id(93), 'Log assigner', [...OWNED, 'prvAssignx_log']),
};
const ownerNote = 'Action Own names the owner of a row: that user or team needs Read on x_log.';

test('the owner of a new row asks no Assign', async (t) => {
  for (const [set, owner] of [
    ['systemusers', 'successor'],
    ['teams', 'team'],
  ]) {
    const { root, inspect } = await workspace(t, { ...LOG_ROLES, ...caller(createFor(set)) });
    const settings = PEOPLE('Log owner');
    const row = (await inspect(settings)).get(CALLER);
    assert.deepEqual([row.verdict, row.needs, row.notes], ['runs', [], [ownerNote]]);
    assert.equal('onlyWhenOwnerChanges' in row, false);
    const run = await ownerRun(t, root, settings, { owner });
    assert.equal(run.status, 'Succeeded', run.error);
    assert.equal(run.owner, owner === 'team' ? TEAM : run.users[owner].id);
  }
});

test('another owner on an update asks Assign, and the owner that the row has does not', async (t) => {
  for (const [set, owner] of [
    ['systemusers', 'successor'],
    ['teams', 'team'],
  ])
    for (const operationId of ['UpdateOnlyRecord', 'UpdateRecord']) {
      const { root, inspect } = await workspace(t, { ...LOG_ROLES, ...caller(updateFor(set, operationId)) });
      const without = PEOPLE('Log owner');
      const row = (await inspect(without)).get(CALLER);
      assert.deepEqual([row.verdict, row.needs, row.notes], ['runs', [], [ownerNote]]);
      assert.deepEqual(row.onlyWhenOwnerChanges, [
        {
          kind: 'privileges',
          grants: needed('x_log', 'assign'),
          message: 'The configured identity of the flow lacks: assign on x_log.',
        },
      ]);
      const refused = await ownerRun(t, root, without, { owner, ownerOfLog: 'processor' });
      assert.equal(refused.status, 'Failed');
      assert.match(refused.error, /prvAssignx_log/);
      assert.equal(refused.owner, refused.users.processor.id);

      const assigner = PEOPLE('Log assigner');
      assert.equal('onlyWhenOwnerChanges' in (await inspect(assigner, 'assigner.yml')).get(CALLER), false);
      const changed = await ownerRun(t, root, assigner, { owner, ownerOfLog: 'processor' });
      assert.equal(changed.status, 'Succeeded', changed.error);
      assert.equal(changed.owner, owner === 'team' ? TEAM : changed.users.successor.id);
      if (owner === 'team') continue;
      const kept = await ownerRun(t, root, without, { owner, ownerOfLog: owner });
      assert.equal(kept.status, 'Succeeded', kept.error);
    }
});

test('the note on a new owner names what the run refuses', async (t) => {
  const { root } = await workspace(t, { ...LOG_ROLES, ...caller(createFor('teams')) });
  const run = await ownerRun(t, root, PEOPLE('Log owner'), { owner: 'team', teamRole: null });
  assert.equal(run.status, 'Failed');
  assert.match(run.error, /prvReadx_log/);
});

test('explicit grants ask for an owner what they ask for any bound row', async (t) => {
  const { root, inspect } = await workspace(t, { ...LOG_ROLES, ...caller(updateFor('systemusers')) });
  const as = async (name, tables) => {
    const grants = Object.entries(tables).map(([entity, operations]) => ({ entity, operations }));
    const principal = { userId: id(25), evidence: 'Invented backend', grants };
    await fs.writeFile(
      path.join(root, `${name}.mjs`),
      `export default { id: 'invented-${name}', name: 'Invented', description: 'Invented', matches: () => true, presets: () => ({}),
        connectionPrincipals: { ${name}: ${JSON.stringify(principal)} } };\n`,
    );
    const settings = PEOPLE('Log owner');
    settings.dataPacks = [path.join(root, `${name}.mjs`)];
    settings.connections = { x_shareddataverse: { provider: 'dataverse', principal: name } };
    return settings;
  };
  const tables = { x_request: ['read'], x_log: ['update'] };
  const full = await as('full', { ...tables, systemuser: ['read'] });
  const row = (await inspect(full)).get(CALLER);
  assert.deepEqual([row.verdict, row.needs], ['runs', []]);
  for (const field of ['onlyWhenOwnerChanges', 'dependsOnRow', 'notes']) assert.equal(field in row, false, field);
  const changed = await ownerRun(t, root, full, { owner: 'successor', ownerOfLog: 'processor' });
  assert.equal(changed.status, 'Succeeded', changed.error);
  assert.equal(changed.owner, changed.users.successor.id);

  const less = await as('less', tables);
  const lacking = (await inspect(less, 'less.yml')).get(CALLER);
  assert.deepEqual(
    [lacking.verdict, lacking.needs.map(({ grants }) => grants)],
    ['needs-configuration', [needed('systemuser', 'read')]],
  );
  assert.equal((await ownerRun(t, root, less, { owner: 'successor', ownerOfLog: 'processor' })).status, 'Failed');
});

test('a privilege below Organization level is listed with its depth and does not change the verdict', async (t) => {
  const change = (ownerColumns = {}) => ({
    Own: call('UpdateOnlyRecord', { entityName: 'x_logs', recordId: id(70), 'item/x_name': 'Seen' }),
    Add: {
      ...call('CreateRecord', { entityName: 'x_logs', 'item/x_name': 'New', ...ownerColumns }),
      runAfter: { Own: ['Succeeded'] },
    },
  });
  const levels = (level) => ({
    ...role(id(91), 'Log reader', ['prvReadx_log']),
    ...role(id(92), 'Log owner', OWNED, level),
    ...role(id(94), 'Trigger reader', ['prvReadx_request', 'prvReadUser']),
  });
  const settings = PEOPLE('Log owner');
  settings.dataverse.users[0].roles.push('Trigger reader');
  const reach = (row) => row.dependsOnRow?.map(({ grants }) => grants);

  const basic = await workspace(t, { ...levels('Basic'), ...caller(change()) });
  const row = (await basic.inspect(settings)).get(CALLER);
  assert.deepEqual([row.verdict, row.needs], ['runs', []]);
  // The new row belongs to the user itself, so its create depends on no row.
  assert.deepEqual(row.dependsOnRow, [
    {
      kind: 'privileges',
      grants: [{ entity: 'x_log', operations: ['update'], depth: 'Basic' }],
      message: 'The configured identity of the flow holds for a part of the rows only: update on x_log (Basic).',
    },
  ]);
  const run = (ownerOfLog) => ownerRun(t, basic.root, settings, { owner: 'successor', ownerOfLog });
  assert.equal((await run('processor')).status, 'Succeeded');
  assert.equal((await run('successor')).status, 'Failed');

  const named = await workspace(t, { ...levels('Local'), ...caller(change(ownerBind('systemusers'))) });
  assert.deepEqual(reach((await named.inspect(settings)).get(CALLER)), [
    [{ entity: 'x_log', operations: ['create', 'update'], depth: 'Local' }],
  ]);
  const global = await workspace(t, { ...levels('Global'), ...caller(change()) });
  assert.equal(reach((await global.inspect(settings)).get(CALLER)), undefined);
});

// @test-kind contract: the reach of explicit grants with a predicate (mirage/docs/operations.md, What an exported flow needs)
test('a grant with a predicate depends on the row', async (t) => {
  const { root, inspect } = await workspace(t, caller(addLog('Seen')));
  await fs.writeFile(
    path.join(root, 'pack.mjs'),
    `const grants = [{ entity: 'x_request', operations: ['read'], predicate: (row) => row.x_name === 'First request' }, { entity: 'x_log', operations: ['create'] }];
    export default { id: 'invented-owner', name: 'Invented', description: 'Invented', matches: () => true, presets: () => ({}),
      connectionPrincipals: { limited: { userId: '${id(25)}', evidence: 'Invented backend', grants } } };\n`,
  );
  const settings = {
    dataPacks: [path.join(root, 'pack.mjs')],
    operations: { [`cloud-flow:${CALLER}`]: { mode: 'exported' } },
    connections: { x_shareddataverse: { provider: 'dataverse', principal: 'limited' } },
  };
  const row = (await inspect(settings)).get(CALLER);
  assert.deepEqual(
    [row.verdict, row.dependsOnRow.map(({ grants }) => grants)],
    ['runs', [[{ entity: 'x_request', operations: ['read'], depth: 'Predicate' }]]],
  );
});

test('what both paths need is a need of the normal path', async (t) => {
  const again = { ...addLog('Again').Log, runAfter: { Log: ['Failed'] } };
  const { inspect } = await workspace(t, caller({ ...addLog('Seen'), Again: again }));
  const row = (await inspect(IDENTITY('Request reader'))).get(CALLER);
  assert.deepEqual(
    [row.verdict, kinds(row), 'errorBranchNeeds' in row],
    ['needs-configuration', ['privileges'], false],
  );
});

test('the error handling of a child flow does not stop its parent', async (t) => {
  const nested = {
    Work: { type: 'Scope', actions: { Log: writeLog() } },
    Report: startChild({ Work: ['Failed'] }, MISSING),
    Remove: {
      ...call('DeleteRecord', { entityName: 'x_logs', recordId: id(99) }, DATAVERSE, 'writer'),
      runAfter: { Work: ['Failed'] },
    },
    Answer: { ...answer.Answer, runAfter: { Work: ['Succeeded'] } },
  };
  const { root, inspect } = await workspace(t, { ...caller({ Start: startChild() }), ...child(1, nested) });
  const settings = TWO('Request reader', 'Log writer');
  const flows = await inspect(settings);
  const parent = flows.get(CALLER);
  assert.deepEqual([parent.verdict, parent.needs, parent.blockers], ['runs', [], []]);
  const started = flows.get(CHILD);
  assert.deepEqual(started.errorBranchBlockers, [{ action: 'Report', message: missingChild('Report') }]);
  assert.deepEqual(
    started.errorBranchNeeds.map(({ grants }) => grants),
    [[{ entity: 'x_log', operations: ['delete'] }]],
  );
  const [run] = await callerRuns(t, root, settings);
  assert.deepEqual([run.status, run.failedAction], ['Succeeded', null]);
});

test('the normal path of a flow is what runs while no action fails', () => {
  const step = (runAfter, more = {}) => ({ type: 'Compose', runAfter, ...more });
  const actions = {
    First: step({}),
    Report: step({ First: ['Failed'] }),
    AfterReport: step({ Report: ['Succeeded', 'Skipped'] }),
    OnlyAfterReport: step({ Report: ['Succeeded'] }),
    Choice: step(
      { First: ['Succeeded'] },
      { type: 'If', actions: { Yes: step({}) }, else: { actions: { No: step({}) } } },
    ),
  };
  const normal = ['First', 'AfterReport', 'Choice', 'Choice/Yes', 'Choice/else/No'];
  assert.deepEqual([...happyPathActions(actions)].sort(), [...normal].sort());
  const failed = happyPathActions(actions, { First: { mode: 'mock', status: 'Failed' } });
  assert.deepEqual([...failed].sort(), ['AfterReport', 'First', 'OnlyAfterReport', 'Report']);
});

// What inspect says of the flow Caller beside the codes of the diagnostics and the runs of a start in which one x_request is
// created and then updated.
async function judgedAndRun(t, definition, { settings = IDENTITY('Request processor'), added = {}, rows = {} } = {}) {
  const { root, report } = await workspace(t, { ...added, ...flow(CALLER, 'Caller', definition) });
  const row = (await report(settings)).flowReadiness.find(({ processId }) => processId === CALLER);
  const app = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    simulation: { level: 'dry-run' },
    solutionRoots: [path.join(root, 'solution')],
    projectRoot: root,
    port: 0,
    ...settings,
  });
  ownedFixture(t).add(() => app.close());
  for (const [name, list] of Object.entries(rows))
    for (const entry of list) await app.store.create(name, entry, { admin: true });
  const made = await app.store.create('x_request', { x_name: 'First request' }, { admin: true });
  await app.store.update('x_request', made.x_requestid, { x_name: 'Second' }, { admin: true });
  await app.settle();
  const admin = async (path) => (await fetch(`${app.url}/_sim/api/${path}`)).json();
  const { diagnostics: notes } = await admin('diagnostics');
  const hosts = await admin('flow-triggers');
  return { row, runs: app.flowRuns({ processId: CALLER }), notes, hosts };
}
const triggerWith = (parameters, more = {}) => {
  const trigger = structuredClone(rowTrigger);
  for (const [name, value] of Object.entries(parameters))
    trigger.created.inputs.parameters[`subscriptionRequest/${name}`] = value;
  Object.assign(trigger.created, more);
  return trigger;
};

const named = (list = []) => list.map(({ kind, action, name }) => [kind, action, name]);
const failures = (runs) => runs.map(({ status, failedAction }) => [status, failedAction?.action, failedAction?.code]);
// A branch that only a failure of the first action reaches.
const afterFailure = (action) => ({
  First: call('GetItem', { entityName: 'x_requests', recordId: "@triggerOutputs()?['body/x_requestid']" }),
  ...Object.fromEntries(
    Object.entries(action).map(([key, value]) => [key, { ...value, runAfter: { First: ['Failed'] } }]),
  ),
});

test('a trigger that reads what the start does not have starts no run, and the verdict names it', async (t) => {
  const reasons = (notes) =>
    notes.flatMap(({ code, message, error }) =>
      code.startsWith('FLOW_TRIGGER_') ? [`${message ?? error.message}`] : [],
    );
  for (const [parameters, verdict, needs, blockers, reason] of [
    [
      { entityname: 'x_unknown' },
      'needs-configuration',
      [['metadata', undefined, 'x_unknown']],
      [],
      'The source trigger table cannot be bound to the imported schema.',
    ],
    [
      { message: 3, filteringattributes: 'x_name,x_lost' },
      'needs-configuration',
      [['metadata', undefined, 'x_lost']],
      [],
      'The following filtering attributes are not valid in entity x_request: x_lost',
    ],
    [
      { filterexpression: 'x_name eq' },
      'unsupported',
      [],
      ['The filter rows of the trigger cannot be read: Incomplete OData filter'],
      'Incomplete OData filter',
    ],
  ]) {
    const definition = { triggers: triggerWith(parameters), actions: addLog('Seen') };
    const { row, runs, notes } = await judgedAndRun(t, definition);
    const label = JSON.stringify(parameters);
    assert.deepEqual([row.verdict, named(row.needs), row.blockers, runs], [verdict, needs, blockers, []], label);
    assert.ok(
      reasons(notes).some((text) => text.includes(reason)),
      label,
    );
  }
  // Deleted rows are not filtered, and select columns that the table has count for modified rows only.
  const unread = { message: 2, filterexpression: 'x_name eq', filteringattributes: 'x_name' };
  const { row } = await judgedAndRun(t, { triggers: triggerWith(unread), actions: addLog('Seen') });
  assert.equal(row.verdict, 'runs');
  const good = { message: 4, filterexpression: "x_name eq 'Second'", filteringattributes: 'x_name' };
  const works = await judgedAndRun(t, { triggers: triggerWith(good), actions: addLog('Seen') });
  assert.deepEqual([works.row.verdict, failures(works.runs)], ['runs', [['Succeeded', undefined, undefined]]]);
});

test('an action on a table that no source has needs its metadata, as the run does', async (t) => {
  const lost = { Lost: call('CreateRecord', { entityName: 'x_unknowns', 'item/x_name': 'Seen' }) };
  const { row, runs } = await judgedAndRun(t, { triggers: rowTrigger, actions: lost });
  assert.deepEqual([row.verdict, named(row.needs)], ['needs-configuration', [['metadata', 'Lost', 'x_unknowns']]]);
  assert.deepEqual(failures(runs), [['Failed', 'Lost', 'UnknownEntity']]);

  const quiet = await judgedAndRun(t, { triggers: rowTrigger, actions: afterFailure(lost) });
  assert.deepEqual(
    [quiet.row.verdict, named(quiet.row.errorBranchNeeds)],
    ['runs', [['metadata', 'Lost', 'x_unknowns']]],
  );
  assert.equal(quiet.runs[0].status, 'Succeeded');
});

test('a table that the startup preset maps is known, and one that it may generate is a condition', async (t) => {
  const pack = path.join(await makeTemporaryDirectory(path.join(os.tmpdir(), 'flow-readiness-pack-')), 'pack.mjs');
  ownedFixture(t).remove(() => fs.rm(path.dirname(pack), { recursive: true, force: true }));
  const principal = {
    userId: id(23),
    evidence: 'Invented backend',
    grants: [...READS, { entity: 'x_extra', operations: ['create', 'read'] }],
  };
  await fs.writeFile(
    pack,
    `const body = { mappings: { x_extra: { entitySet: 'x_extras', idColumn: 'x_extraid' } }, tables: { x_extra: [] } };
    export default { id: 'invented-tables', name: 'Invented', description: 'Invented', matches: () => true,
      presets: () => ({ mapped: { name: 'Mapped', ...body }, generated: { name: 'Generated', load: () => body } }),
      connectionPrincipals: { owner: ${JSON.stringify(principal)} } };\n`,
  );
  const actions = { Extra: call('CreateRecord', { entityName: 'x_extras', 'item/x_name': 'Seen' }) };
  for (const [preset, verdict, conditions] of [
    ['mapped', 'runs', []],
    ['generated', 'runs-when', [['metadata', 'Extra', 'x_extras']]],
  ]) {
    const connections = { x_shareddataverse: { provider: 'dataverse', principal: 'owner' } };
    const settings = { dataPacks: [pack], connections, preset };
    const { row, runs } = await judgedAndRun(t, { triggers: rowTrigger, actions }, { settings });
    assert.deepEqual([row.verdict, row.needs, named(row.runsWhen)], [verdict, [], conditions], preset);
    assert.equal(runs[0].status, 'Succeeded', preset);
  }
});

test('a trigger that a host starts needs its local activation beside the mode', async (t) => {
  const triggers = { nightly: { type: 'Recurrence', recurrence: { frequency: 'Day', interval: 1 } } };
  const key = `cloud-flow:${CALLER}`;
  for (const [operation, state, asked] of [
    [undefined, 'inactive', [`operations.${key}.mode to exported`, `operations.${key}.activation to local-enabled`]],
    [{ mode: 'exported' }, 'inactive', [`operations.${key}.activation to local-enabled`]],
    [{ mode: 'exported', activation: 'local-enabled' }, 'scheduled', null],
  ]) {
    const settings = { ...IDENTITY('Request processor'), operations: operation ? { [key]: operation } : {} };
    const { row, hosts } = await judgedAndRun(t, { triggers, actions: addLog('Seen') }, { settings });
    const label = JSON.stringify(operation);
    assert.deepEqual(
      [row.verdict, kinds(row)],
      asked ? ['needs-configuration', ['operation-mode']] : ['runs', []],
      label,
    );
    for (const text of asked ?? []) assert.ok(row.needs[0].message.includes(text), label);
    assert.equal(hosts.find(({ operationKey }) => operationKey === key).state, state, label);
  }
});

test('a variable without a value is a need of what the normal path reads, else a note', async (t) => {
  const parameters = { Lost: variable('x_lost') };
  const outcome = (actions, more) => judgedAndRun(t, { parameters, triggers: rowTrigger, actions, ...more });
  const scope = (actions) => ({ Part: { type: 'Scope', actions } });
  for (const [actions, status] of [
    [addLog('Seen'), 'Succeeded'],
    [afterFailure(addLog("@parameters('Lost')")), 'Succeeded'],
  ]) {
    const { row, runs } = await outcome(actions);
    assert.deepEqual([row.verdict, row.needs, runs[0].status], ['runs', [], status]);
    assert.match(
      row.notes[0],
      /^Environment variable x_lost is not defined .*nothing on the normal path reads its parameter Lost\.$/,
    );
  }
  for (const actions of [
    addLog("@parameters('lost')"),
    addLog("Seen @{concat('a', parameters('Lost'))}"),
    addLog("@parameters(concat('Lo', 'st'))"),
    scope(addLog("@parameters('Lost')")),
  ]) {
    const { row, runs } = await outcome(actions);
    const label = JSON.stringify(actions);
    assert.deepEqual(
      [row.verdict, named(row.needs)],
      ['needs-configuration', [['environment-variable', undefined, 'x_lost']]],
      label,
    );
    assert.equal(runs[0].status, 'Failed', label);
  }
  const triggers = triggerWith({}, { conditions: [{ expression: "@equals(parameters('Lost'), 'go')" }] });
  const { row, runs } = await outcome(addLog('Seen'), { triggers });
  assert.deepEqual([row.verdict, kinds(row), runs], ['needs-configuration', ['environment-variable'], []]);
});

test('an expanded many-to-many relationship is unsupported, as the run answers', async (t) => {
  const refusal = 'Expanding the many-to-many relationship x_log_requests is not run by local flow actions.';
  const list = { List: call('ListRecords', { entityName: 'x_logs', $expand: 'x_log_requests($select=x_name)' }) };
  const more = { added: LINKS, rows: { x_log: [{ x_logid: id(70), x_name: 'Open' }] } };
  const { row, runs } = await judgedAndRun(t, { triggers: rowTrigger, actions: list }, more);
  assert.deepEqual([row.verdict, row.blockers], ['unsupported', [`Action List: ${refusal}`]]);
  assert.deepEqual(
    [failures(runs), runs[0].failedAction.message],
    [[['Failed', 'List', 'LocalFlowUnsupported']], refusal],
  );

  const quiet = await judgedAndRun(t, { triggers: rowTrigger, actions: afterFailure(list) }, more);
  assert.deepEqual(
    [quiet.row.verdict, quiet.row.errorBranchBlockers, quiet.runs[0].status],
    ['runs', [{ action: 'List', message: `Action List: ${refusal}` }], 'Succeeded'],
  );
});

test('a trigger condition with a function that the language does not have starts no run', async (t) => {
  const triggers = triggerWith({}, { conditions: [{ expression: "@unheardOf('x')" }] });
  const { row, runs } = await judgedAndRun(t, { triggers, actions: addLog('Seen') });
  assert.deepEqual([row.verdict, runs], ['unsupported', []]);
  assert.match(row.blockers[0], /no function unheardOf \(trigger condition\)/);
});

test('a flow reads a table that the site itself supplies, and one that it does not have is missing', async (t) => {
  for (const [table, needs, verdict, status] of [
    ['adx_webrole_contact', [], 'runs', 'Succeeded'],
    ['adx_webpages', [], 'runs', 'Succeeded'],
    // The page tables of the other data model.
    ['mspp_webpages', [['metadata', 'List', 'mspp_webpages']], 'needs-configuration', 'Failed'],
  ]) {
    const { row, run } = await messageOutcome(
      t,
      { List: call('ListRecords', { entityName: table }) },
      {
        trigger: [{ entity: table.replace(/pages$/, 'page'), operations: ['read'] }],
        start: (root) => profile(root, []),
      },
    );
    assert.deepEqual([named(row.needs), row.verdict, run.status], [needs, verdict, status], table);
  }
});

test('an action that calls a function which the language does not have fails its run, and the verdict says so', async (t) => {
  for (const [value, text] of [
    ["@unheardOf('x')", 'Workflow expressions have no function unheardOf'],
    ['@listCallbackUrl()', 'The inputs of an action do not take the function listCallbackUrl'],
  ]) {
    const message = `Action Log: ${text}. It fails when it runs, as in Power Automate.`;
    const { row, runs } = await judgedAndRun(t, { triggers: rowTrigger, actions: addLog(value) });
    assert.deepEqual([row.verdict, row.blockers], ['unsupported', [message]]);
    assert.deepEqual([runs[0].status, runs[0].failedAction.action], ['Failed', 'Log']);

    const quiet = await judgedAndRun(t, { triggers: rowTrigger, actions: afterFailure(addLog(value)) });
    assert.deepEqual(
      [quiet.row.verdict, quiet.row.errorBranchBlockers, quiet.runs[0].status],
      ['runs', [{ action: 'Log', message }], 'Succeeded'],
    );
  }
});

test('filter rows with a name that the schema does not have start no run, whatever the rest of them says', async (t) => {
  const outcome = (filterexpression) =>
    judgedAndRun(
      t,
      { triggers: triggerWith({ message: 4, filterexpression }), actions: addLog('Seen') },
      { added: LINKS },
    );
  for (const [filter, missing] of [
    ["x_lost eq 'go'", 'x_lost'],
    ["x_lost ne 'go'", 'x_lost'],
    ['x_lost eq null', 'x_lost'],
    ["not (x_lost eq 'go')", 'x_lost'],
    ["not startswith(x_lost,'a')", 'x_lost'],
    ['x_name eq x_lost', 'x_lost'],
    ["x_name eq 'Second' or x_lost eq 'go'", 'x_lost'],
    ["x_name eq 'Second' and x_lost ne 'go'", 'x_lost'],
    ["x_name eq 'Second' or x_lostid/x_name eq 'a'", 'x_lostid'],
    ["x_losts/any(o:o/x_name eq 'a')", 'x_losts'],
  ]) {
    const { row, runs, notes } = await outcome(filter);
    assert.equal(runs.length, 0, filter);
    assert.deepEqual(
      [row.verdict, named(row.needs)],
      ['needs-configuration', [['metadata', undefined, missing]]],
      filter,
    );
    assert.match(row.needs[0].message, /cannot subscribe without it, so no change starts the flow/, filter);
    assert.equal(notes.filter(({ code }) => code === 'FLOW_TRIGGER_SUBSCRIPTION_FAILED').length, 1, filter);
  }
  // Columns that the platform gives every table, and a collection that the Solutions have.
  for (const [filter, count] of [
    ['createdon ne null and statecode eq null', 2],
    ["not x_request_logs/any(o:o/x_name eq 'a')", 2],
  ]) {
    const { row, runs } = await outcome(filter);
    assert.deepEqual([row.verdict, row.notes, runs.length], ['runs', undefined, count], filter);
  }
});

test('a relationship or table that an action names and no source has needs its metadata, as the run does', async (t) => {
  const more = {
    added: {
      ...LINKS,
      ...role(
        id(30),
        'Request processor',
        ['Read', 'Create', 'Write', 'Append', 'AppendTo'].flatMap((name) => [`prv${name}x_request`, `prv${name}x_log`]),
      ),
    },
    rows: { x_log: [{ x_logid: id(70), x_name: 'Open' }] },
  };
  const list = (parameters) => call('ListRecords', { entityName: 'x_logs', ...parameters });
  const relate = (operationId, related) =>
    call(operationId, {
      entityName: 'x_requests',
      recordId: "@triggerOutputs()?['body/x_requestid']",
      associationEntityRelationship: 'x_lost_link',
      [related]: `x_logs(${id(70)})`,
    });
  const fetchXml = '<fetch><entity name="x_lost"><attribute name="x_name" /></entity></fetch>';
  for (const [action, missing] of [
    [list({ $expand: 'x_lostid($select=x_name)' }), 'x_lostid'],
    [list({ $expand: 'x_requestid($select=x_name;$expand=x_losts)' }), 'x_losts'],
    [list({ fetchXml }), 'x_lost'],
    [relate('AssociateEntities', '@odata.id'), 'x_lost_link'],
    [relate('DisassociateEntities', '$id'), 'x_lost_link'],
    [call('CreateRecord', { entityName: 'x_logs', 'item/x_requestid@odata.bind': `x_losts(${id(1)})` }), 'x_losts'],
  ]) {
    const label = JSON.stringify(action.inputs.parameters);
    const needs = [['metadata', 'Step', missing]];
    const { row, runs } = await judgedAndRun(t, { triggers: rowTrigger, actions: { Step: action } }, more);
    assert.deepEqual([row.verdict, named(row.needs)], ['needs-configuration', needs], label);
    assert.deepEqual([runs[0].status, runs[0].failedAction.action], ['Failed', 'Step'], label);

    const quiet = await judgedAndRun(t, { triggers: rowTrigger, actions: afterFailure({ Step: action }) }, more);
    assert.deepEqual([quiet.row.verdict, named(quiet.row.errorBranchNeeds)], ['runs', needs], label);
    assert.equal(quiet.runs[0].status, 'Succeeded', label);
  }
  // Only the run knows what an expression names.
  const { row } = await judgedAndRun(
    t,
    {
      triggers: rowTrigger,
      actions: { Step: list({ $expand: "@concat('x_requestid', substring(workflow()['run']['name'], 0, 0))" }) },
    },
    more,
  );
  assert.deepEqual([row.verdict, row.unresolvedGrants.map(({ action }) => action)], ['runs', ['Step']]);
});

test('a flow reads a table that only another site of its organization names', async (t) => {
  const sites = ['first', 'second'];
  const { root } = await workspace(
    t,
    flow(CALLER, 'Caller', {
      triggers: rowTrigger,
      actions: { List: call('ListRecords', { entityName: 'x_shareds' }) },
    }),
  );
  const write = async (name, text) => {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
  };
  for (const [index, site] of sites.entries()) {
    await write(`${site}/website.yml`, `adx_websiteid: ${id(60 + index)}\nadx_name: Invented ${site}`);
    await write(
      `${site}/web-pages/home/Home.webpage.yml`,
      `adx_webpageid: ${id(65 + index)}\nadx_name: Home\nadx_partialurl: /\n`,
    );
  }
  await write(
    'second/sitesetting.yml',
    `- adx_sitesettingid: ${id(68)}\n  adx_name: Webapi/x_shared/enabled\n  adx_value: true\n`,
  );
  const settings = IDENTITY('Site reader');
  await write(
    'solution/Roles/Site reader.xml',
    role(id(34), 'Site reader', ['prvReadx_request', 'prvReadx_shared'])['Roles/Site reader.xml'],
  );
  const config = path.join(root, 'sites.config.json');
  const inspected = async (portals) => {
    const mirage = { solutionRoots: ['solution'], ...settings };
    const entry = (site) => [site, { source: `./${site}`, environments: { dev: `https://${site}.example.invalid` } }];
    const organizations = portals.length > 1 ? { organizations: { shared: { portals } } } : {};
    await fs.writeFile(
      config,
      JSON.stringify({ defaults: { mirage }, ...organizations, sites: Object.fromEntries(portals.map(entry)) }),
    );
    let text = '';
    const out = { write: (part) => (text += part) };
    const args = ['inspect', '--config', config, '--site', 'first'];
    assert.equal(await runMirageCommand(args, { cwd: root, stdout: out, stderr: out }), 0, text);
    return JSON.parse(text).flowReadiness.find(({ processId }) => processId === CALLER);
  };
  const start = async (level, [own, ...others]) => {
    const app = await createSimulator({
      simulation: { level },
      ...(level === 'dry-run' ? {} : { stateFile: path.join(root, 'state', `${level}-${own}.json`) }),
      sourceDir: path.join(root, own),
      additionalPortals: others.map((site) => ({ sourceDir: path.join(root, site), port: 0 })),
      solutionRoots: [path.join(root, 'solution')],
      projectRoot: root,
      port: 0,
      ...settings,
    });
    ownedFixture(t).add(() => app.close());
    return app;
  };
  const ran = async (portals) => {
    const app = await start('dry-run', portals);
    await app.store.create('x_request', { x_name: 'First request' }, { admin: true });
    await app.settle();
    const [{ status, failedAction }] = app.flowRuns({ processId: CALLER });
    return [status, failedAction?.code];
  };
  const alone = await inspected(['first']);
  assert.deepEqual([alone.verdict, named(alone.needs)], ['needs-configuration', [['metadata', 'List', 'x_shareds']]]);
  assert.deepEqual(await ran(['first']), ['Failed', 'UnknownEntity']);
  const shared = await inspected(sites);
  assert.deepEqual([shared.verdict, shared.needs], ['runs', []]);
  assert.deepEqual(await ran(sites), ['Succeeded', undefined]);
  // The role gets its privilege on the table of the other site at the end of the start. That is no schema change of a user, at
  // every level and in every order of the sites.
  for (const level of ['dry-run', 'simulation', 'deep'])
    for (const portals of [sites, sites.toReversed()]) {
      const app = await start(level, portals);
      const has = Object.hasOwn(app.store.state.mappings, 'x_shared');
      assert.deepEqual([app.additionalPortals.length, has], [1, true], `${level} ${portals}`);
      await app.close();
    }
});

const compose = (inputs) => ({ type: 'Compose', inputs });
const after = (action, ...names) => ({
  ...action,
  runAfter: Object.fromEntries(names.map((name) => [name, ['Succeeded']])),
});
const initialize = (name, type, more = {}) => ({
  type: 'InitializeVariable',
  inputs: { variables: [{ name, type, ...more }] },
});
const change = (type, name, value) => ({ type, inputs: { name, value } });
const loop = (actions, foreach = '@createArray(1, 2)') => ({ type: 'Foreach', foreach, actions });
const NO_LOOP = 'item() requires a foreach context.';
const NO_RESULT = 'Action output is unavailable.';
const NO_VARIABLE = 'Unknown flow variable.';

test('an action that fails by its definition alone is unsupported, as the run does', async (t) => {
  const wait = { type: 'Wait', inputs: { interval: { count: 1, unit: 'Eon' } } };
  const twoOperands = { and: [{ equals: [1, 1] }, { equals: ['@item()', 1] }] };
  for (const [label, actions, reason, at = 'Step'] of [
    ['item', { Step: compose('@item()') }, NO_LOOP],
    ['item in a text', { Step: compose('Row @{item()}') }, NO_LOOP],
    ['item in a write', addLog('@{item()}'), NO_LOOP, 'Log'],
    ['item of another loop', { Step: loop({ In: compose("@items('Other')") }) }, 'Unknown foreach context.', 'Step/In'],
    ['item as the source of a loop', { Step: loop({}, '@item()') }, NO_LOOP],
    ['item as the source of a Select', { Step: { type: 'Select', inputs: { from: '@item()', select: 'a' } } }, NO_LOOP],
    ['item in a condition', { Step: { type: 'If', expression: twoOperands, actions: {} } }, NO_LOOP],
    ['item in an Until', { Step: { type: 'Until', expression: '@item()', actions: { In: compose('a') } } }, NO_LOOP],
    ['item in a Switch', { Step: { type: 'Switch', expression: '@item()', cases: {} } }, NO_LOOP],
    ['no end of the call', { Step: compose("@concat('a'") }, 'Flow expression argument separator is missing.'],
    ['no end of the text', { Step: compose("@{triggerBody()?['a'] b") }, 'Unterminated interpolated flow expression.'],
    ['argument count', { Step: compose("@length('a', 'b')") }, 'Invalid argument count for length'],
    ['argument value', { Step: compose('@div(1, sub(1, 1))') }, 'Division by zero.'],
    ['parameter', { Step: compose("@parameters('Lost')") }, 'Unknown flow parameter.'],
    ['own result', { Step: compose("@outputs('Step')") }, NO_RESULT],
    ['variable of a loop', { Step: loop({}, "@variables('Lost')") }, NO_VARIABLE],
    ['variable to set', { Step: change('SetVariable', 'Lost', 1) }, NO_VARIABLE],
    ['value of a variable', { Step: initialize('v', 'integer', { value: 'abc' }) }, 'has an invalid type.'],
    [
      'variable of another type',
      { First: initialize('v', 'string'), Step: after(change('IncrementVariable', 'v', 1), 'First') },
      'Numeric variable required.',
    ],
    ['condition without a yes or no', { Step: { type: 'If', expression: "@concat('a')", actions: {} } }, "'if'"],
    ['loop over a text', { Step: loop({}, "@concat('a')") }, "'foreach'"],
    ['unit of a wait', { Step: wait }, 'A Wait action needs interval'],
    ['status of the end', { Step: { type: 'Terminate', inputs: { runStatus: 'Done' } } }, 'Terminate runStatus'],
    ['content', { Step: { type: 'ParseJson', inputs: { content: 'text' } } }, 'ParseJson content is not valid JSON.'],
  ]) {
    const { row, runs } = await judgedAndRun(t, { triggers: rowTrigger, actions });
    assert.deepEqual([row.verdict, row.needs, row.blockers.length], ['unsupported', [], 1], label);
    assert.ok(row.blockers[0].startsWith(`Action ${at} fails when it runs: `), label);
    assert.ok(row.blockers[0].includes(reason), `${label}: ${row.blockers[0]}`);
    assert.deepEqual([runs[0].status, runs[0].failedAction.action], ['Failed', at], label);
    assert.ok(runs[0].failedAction.message.includes(reason), label);
  }

  const quiet = await judgedAndRun(t, { triggers: rowTrigger, actions: afterFailure({ Step: compose('@item()') }) });
  assert.deepEqual(
    [quiet.row.verdict, quiet.row.errorBranchBlockers.map(({ action }) => action), quiet.runs[0].status],
    ['runs', ['Step'], 'Succeeded'],
  );
});

test('an expression that only the run can tell, or that works, leaves the verdict at runs', async (t) => {
  const increase = change('IncrementVariable', 'n', 1);
  for (const [label, definition] of Object.entries({
    loops: {
      actions: {
        Outer: loop({ Inner: loop({ Step: compose("@concat(string(items('Outer')), string(item()))") }) }),
        Next: after(compose("@outputs('step')"), 'Outer'),
      },
    },
    operations: {
      actions: {
        Map: { type: 'Select', inputs: { from: '@createArray(1, 2)', select: { a: '@item()' } } },
        Filter: after({ type: 'Query', inputs: { from: "@body('Map')", where: "@greater(item()?['a'], 1)" } }, 'Map'),
        Table: after(
          {
            type: 'Table',
            inputs: { from: "@body('Filter')", format: 'CSV', columns: [{ header: 'A', value: "@item()['a']" }] },
          },
          'Filter',
        ),
      },
    },
    branches: {
      actions: {
        First: compose('a'),
        Choose: after(
          {
            type: 'If',
            expression: { and: [{ equals: ["@outputs('First')", 'a'] }] },
            actions: { Yes: compose("@body('first')") },
            else: { actions: { No: compose('b') } },
          },
          'First',
        ),
        Next: after(compose("@concat(string(actions('No')?['status']), string(result('Choose')))"), 'Choose'),
        // The run stops at the first operand, so it never reads the second.
        Stops: after(
          {
            type: 'If',
            expression: { and: [{ equals: ["@outputs('First')", 'b'] }, { equals: ['@item()', 1] }] },
            actions: {},
          },
          'Next',
        ),
      },
    },
    variables: {
      actions: {
        Number: initialize('n', 'integer'),
        Text: after(initialize('t', 'string'), 'Number'),
        Repeat: after(
          { type: 'Until', expression: "@greater(variables('N'), 1)", limit: { count: 3 }, actions: { increase } },
          'Text',
        ),
        Add: after(change('AppendToStringVariable', 't', "@string(variables('n'))"), 'Repeat'),
      },
    },
    run: { actions: { Step: compose("@concat(workflow()['run']['name'], guid(), utcNow(), string(trigger()))") } },
    parameter: {
      parameters: { Limit: { type: 'String', defaultValue: '5' } },
      actions: { Step: compose("@int(parameters('limit'))") },
    },
  })) {
    const { row, runs } = await judgedAndRun(t, { triggers: rowTrigger, ...definition });
    assert.deepEqual([row.verdict, row.blockers, runs[0].status], ['runs', [], 'Succeeded'], label);
  }
});

test('a trigger condition that fails for every call is unsupported, and no call starts a run', async (t) => {
  for (const [expression, reason] of [
    ['@equals(item(), 1)', NO_LOOP],
    ["@equals(body('Log'), 1)", NO_RESULT],
  ]) {
    const triggers = triggerWith({}, { conditions: [{ expression }] });
    const { row, runs } = await judgedAndRun(t, { triggers, actions: addLog('Seen') });
    const message = `The trigger starts no run, because its condition fails: ${reason}`;
    assert.deepEqual([row.verdict, row.blockers, runs], ['unsupported', [message], []]);
  }
  const triggers = triggerWith({}, { conditions: [{ expression: "@not(empty(triggerOutputs()?['body/x_name']))" }] });
  const { row, runs } = await judgedAndRun(t, { triggers, actions: addLog('Seen') });
  assert.deepEqual([row.verdict, runs.length], ['runs', 1]);
});

test('a bind, an association and a query are judged as the run reads them', async (t) => {
  const privileges = ['Read', 'Create', 'Write', 'Append', 'AppendTo'].flatMap((name) => [
    `prv${name}x_request`,
    `prv${name}x_log`,
  ]);
  const more = {
    added: { ...LINKS, ...role(id(30), 'Request processor', privileges) },
    rows: { x_log: [{ x_logid: id(70), x_name: 'Open' }] },
  };
  const stored = `x_logs(${id(70)})`;
  const write = (parameters, operationId = 'CreateRecord') =>
    call(operationId, {
      entityName: 'x_logs',
      ...(operationId === 'CreateRecord' ? {} : { recordId: id(70) }),
      ...parameters,
    });
  const list = (parameters) => call('ListRecords', { entityName: 'x_logs', ...parameters });
  const relate = (schemaName, link) =>
    call('AssociateEntities', {
      entityName: 'x_requests',
      recordId: "@triggerOutputs()?['body/x_requestid']",
      associationEntityRelationship: schemaName,
      '@odata.id': link,
    });
  const named = "'@{triggerOutputs()?['body/x_name']}'";
  const fetch = (inside) => ({ fetchXml: `<fetch><entity name="x_log">${inside}</entity></fetch>` });
  const judged = async (action) => {
    const { row, runs } = await judgedAndRun(t, { triggers: rowTrigger, actions: { Step: action } }, more);
    return { row, run: runs[0], label: JSON.stringify(action.inputs.parameters) };
  };
  for (const [action, missing] of [
    [write({ 'item/x_lost@odata.bind': REQUEST }), 'x_lost'],
    [write({ 'item/x_lost@odata.bind': REQUEST }, 'UpdateOnlyRecord'), 'x_lost'],
    [write({ 'item/x_lost@odata.bind': null }), 'x_lost'],
    [write({ 'item/X_requestid@odata.bind': REQUEST }), 'X_requestid'],
    [write({ 'item/x_name@odata.bind': REQUEST }), 'x_name'],
    [write({ 'item/x_lost': [{ x_name: 'Related' }] }), 'x_lost'],
    [relate('x_request_logs', `x_losts(${id(1)})`), 'x_losts'],
    [list({ $select: 'x_name,x_lost' }), 'x_lost'],
    [list({ $filter: `x_lost eq ${named}` }), 'x_lost'],
    [list({ $orderby: 'x_lost desc' }), 'x_lost'],
    [list(fetch('<attribute name="x_lost"/>')), 'x_lost'],
    [list({ $select: 'x_lost', ...fetch('') }), 'x_lost'],
    [list({ $filter: `x_lost eq ${named}`, ...fetch('') }), 'x_lost'],
    [list(fetch(`<filter><condition attribute="x_lost" operator="eq" value="@{1}"/></filter>`)), 'x_lost'],
  ]) {
    const { row, run, label } = await judged(action);
    const names = row.needs.map(({ kind, action: step, name }) => [kind, step, name]);
    assert.deepEqual([row.verdict, names], ['needs-configuration', [['metadata', 'Step', missing]]], label);
    assert.equal(run.status, 'Failed', label);
  }
  for (const action of [
    write({ 'item/x_log_requests@odata.bind': REQUEST }),
    write({ 'item/x_requestid@odata.bind': 'no link' }),
    write({ 'item/ownerid@odata.bind': REQUEST }),
    relate('x_request_logs', REQUEST),
    relate('x_request_logs', 'no link'),
    list({ $filter: 'x_name eq' }),
    list({ $top: 'many' }),
    list({ $select: 'x_name', $filter: 'x_name eq', ...fetch('') }),
    list(fetch('<filter><condition attribute="x_name" operator="lost"/></filter>')),
  ]) {
    const { row, run, label } = await judged(action);
    assert.deepEqual([row.verdict, row.needs], ['unsupported', []], label);
    assert.deepEqual([run.status, row.blockers], ['Failed', [`Action Step: ${run.failedAction.message}`]], label);
  }
  for (const action of [
    write({ 'item/x_requestid@odata.bind': REQUEST }),
    write({ 'item/x_log_requests@odata.bind': [REQUEST] }),
    relate('x_request_logs', stored),
    relate('X_Log_Requests', stored),
    list({ $select: 'x_name,_x_requestid_value', $filter: `x_name eq ${named}`, $orderby: 'x_name desc', $top: 5 }),
    list({ $select: 'x_name', ...fetch('') }),
    list({ $select: 'x_name', $filter: `x_name eq ${named}`, ...fetch('') }),
    list(fetch(`<filter><condition attribute="x_name" operator="eq" value="@{1}"/></filter>`)),
  ]) {
    const { row, run, label } = await judged(action);
    assert.deepEqual([row.verdict, row.needs, run.status], ['runs', [], 'Succeeded'], label);
  }
});

test('the host of an Http address decides, also when the run builds the rest of it', async (t) => {
  const site = 'https://api.example.invalid/';
  for (const [uri, rewrites, reached] of [
    ["http://127.0.0.1:9/@{workflow()['name']}", {}, true],
    [`${site}@{workflow()['name']}`, { [site]: 'http://127.0.0.1:9/' }, true],
    [`${site}@{workflow()['name']}`, { 'https://other.example.invalid/': 'http://127.0.0.1:9/' }, false],
  ]) {
    const settings = IDENTITY('Request processor');
    settings.connections.http = { provider: 'http', settings: { rewrites } };
    const actions = { Step: { type: 'Http', inputs: { method: 'GET', uri } } };
    const { row, runs } = await judgedAndRun(t, { triggers: rowTrigger, actions }, { settings });
    assert.deepEqual(
      row.needs.map(({ kind }) => kind),
      reached ? [] : ['http-service'],
    );
    // No service listens there: an address that is reached answers that, and another host is no service at all.
    assert.equal(runs[0].failedAction.code, reached ? 'ProviderUnavailable' : 'UnresolvableHostName');
  }
});

test('fixed values, related rows and names of a Dataverse action are judged by the checks of the run', async (t) => {
  const columns = [
    attribute('x_count', 'int'),
    attribute('x_due', 'datetime'),
    attribute('x_done', 'bit'),
    attribute('x_amount', 'decimal'),
  ].join('');
  const privileges = ['Read', 'Create', 'Write', 'Delete', 'Append', 'AppendTo'].flatMap((name) => [
    `prv${name}x_request`,
    `prv${name}x_log`,
  ]);
  const entity = 'Entities/x_log/Entity.xml';
  const added = {
    ...LINKS,
    [entity]: LINKS[entity].replace('</attributes>', `${columns}</attributes>`),
    ...role(id(30), 'Request processor', [...privileges, ...ACTIVITY, ...CONTACT]),
  };
  const rows = { ...DRAFTED, x_log: [{ x_logid: id(70), x_name: 'Open' }] };
  const stored = { entityName: 'x_logs', recordId: id(70) };
  const log = (item) => call('CreateRecord', { entityName: 'x_logs', ...item });
  // The form in which Power Automate takes related rows: the whole row as one expression.
  const withChild = { item: `@json('{"x_name":"Parent","x_request_logs":[{"x_name":"Child"}]}')` };
  const many = { 'item/x_log_requests@odata.bind': [REQUEST] };
  const fails = {
    'a text in a number': log({ 'item/x_count': 'five' }),
    'a number in a text': log({ 'item/x_name': 5 }),
    'a text in a date': log({ 'item/x_due': 'soon' }),
    'a text in a yes or no': log({ 'item/x_done': 'yes' }),
    'a list in a text': log({ 'item/x_name': ['Seen'] }),
    'a value of an update': call('UpdateOnlyRecord', { ...stored, 'item/x_count': 'five' }),
    'a collection bind of an update': call('UpdateOnlyRecord', { ...stored, ...many }),
    'no table': call('ListRecords', {}),
    'an empty table': call('ListRecords', { entityName: '' }),
    'no message': call('PerformUnboundAction', {}),
    'no relationship': call('AssociateEntities', { ...stored, '@odata.id': REQUEST }),
  };
  for (const [label, action] of Object.entries(fails)) {
    const { row, runs } = await judgedAndRun(t, { triggers: rowTrigger, actions: { A: action } }, { added, rows });
    assert.equal(row.verdict, 'unsupported', label);
    assert.deepEqual(row.blockers, [`Action A: ${runs[0].failedAction.message}`], label);
  }
  // The run names the row that it did not find, here none.
  for (const operationId of ['GetItem', 'UpdateOnlyRecord', 'DeleteRecord']) {
    const actions = { A: call(operationId, { entityName: 'x_logs' }) };
    const { row, runs } = await judgedAndRun(t, { triggers: rowTrigger, actions }, { added, rows });
    assert.deepEqual([row.verdict, row.blockers], ['unsupported', ['Action A: The row ID is missing.']], operationId);
    assert.deepEqual(failures(runs), [['Failed', 'A', 'NotFound']], operationId);
  }
  const works = {
    Values: log({ 'item/x_count': '5', 'item/x_due': '2027-01-01', 'item/x_done': true, 'item/x_amount': 1.5 }),
    Empty: log({ 'item/x_count': null, 'item/x_name': '@@Seen' }),
    Built: log({ 'item/x_count': '@{5}' }),
    Related: call('CreateRecord', { entityName: 'x_requests', ...withChild }),
    Collection: log(many),
    Parties: MAIL_TO('UpdateOnlyRecord', { recordId: id(81) }),
    NewRow: call('UpdateRecord', { entityName: 'x_logs', 'item/x_name': 'Seen' }),
  };
  // The flow creates a request itself, so it starts when one is modified.
  const triggers = triggerWith({ message: 3 });
  const { row, runs } = await judgedAndRun(t, { triggers, actions: works }, { added, rows });
  assert.deepEqual([row.verdict, row.blockers], ['runs', []]);
  assert.deepEqual(failures(runs), [['Succeeded', undefined, undefined]]);
});

// @test-kind observation: recorded 2027-01-01 in a hosted environment, two runs each: the flow cannot be turned on while "Add a new row", "Update a row" or "Upsert a row" gives related rows in a field of their own; "Add a new row" runs with the whole item as one expression
test('related rows in a field of their own keep a flow from running, and the verdict says why', async (t) => {
  const more = {
    added: {
      ...LINKS,
      ...role(
        id(30),
        'Request processor',
        ['Read', 'Create', 'Write', 'Append', 'AppendTo'].flatMap((name) => [`prv${name}x_request`, `prv${name}x_log`]),
      ),
    },
  };
  const child = (name, value) =>
    call('CreateRecord', { entityName: 'x_requests', 'item/x_name': 'Parent', [name]: value });
  const refusal = (name) =>
    `Flow save failed with code 'WorkflowOperationParametersExtraParameter' and message 'The API operation does not contain a definition for parameter '${name}'.'.`;
  const field = 'item/x_request_logs';
  for (const [label, action, blockers] of [
    ['a list', child(field, [{ x_name: 'Child' }]), [refusal(field)]],
    ['an expression', child(field, `@json('[{"x_name":"Child"}]')`), [refusal(field)]],
    [
      'a single row',
      call('CreateRecord', { entityName: 'x_logs', 'item/x_requestid': `@json('{"x_name":"Parent"}')` }),
      [refusal('item/x_requestid')],
    ],
    ...['UpdateOnlyRecord', 'UpdateRecord'].flatMap((operationId) => [
      [
        `a list of ${operationId}`,
        call(operationId, { entityName: 'x_requests', recordId: id(70), [field]: [{ x_name: 'Child' }] }),
        [refusal(field), 'Action Add: Deep update of navigation properties is not allowed.'],
      ],
      [
        `a single row of ${operationId}`,
        call(operationId, { entityName: 'x_logs', recordId: id(70), 'item/x_requestid': `@json('{"x_name":"A"}')` }),
        [refusal('item/x_requestid'), 'Action Add: Deep update of navigation properties is not allowed.'],
      ],
    ]),
    [
      'the whole item',
      call('CreateRecord', {
        entityName: 'x_requests',
        item: `@json('{"x_name":"Parent","x_request_logs":[{"x_name":"Child"}]}')`,
      }),
      [],
    ],
  ]) {
    const { row, runs, notes } = await judgedAndRun(
      t,
      { triggers: triggerWith({ message: 3 }), actions: { Add: action } },
      more,
    );
    assert.deepEqual([row.verdict, row.blockers], [blockers.length ? 'unsupported' : 'runs', blockers], label);
    if (blockers.length) {
      assert.deepEqual(runs, [], label);
      assert.ok(
        notes.some(({ code }) => code === 'FLOW_TRIGGER_PLACEHOLDER'),
        label,
      );
    } else assert.deepEqual(failures(runs), [['Succeeded', undefined, undefined]], label);
  }
});

// @test-kind observation: recorded 2027-01-01 in a hosted environment, two runs each: a literal item creates the row, a single field wins over the same column of the whole item, and a column that the table does not have fails the action
test('the whole item of a create may be an object, and its columns are those of the table', async (t) => {
  const triggers = triggerWith({ message: 1 });
  const create = (item) => ({ Add: call('CreateRecord', { entityName: 'x_logs', ...item }) });
  // Ends the run as Cancelled when the expression has another value.
  const expecting = (expression, value, runAfter) => {
    const stop = { Stop: { type: 'Terminate', inputs: { runStatus: 'Cancelled' } } };
    const differs = { not: { equals: ["@outputs('Read')", value] } };
    return {
      Read: { ...compose(expression), runAfter: { Add: [runAfter] } },
      Check: after({ type: 'If', expression: differs, actions: stop }, 'Read'),
    };
  };
  const name = "@outputs('Add')?['body/x_name']";
  for (const [label, item, rest, verdict = 'runs'] of [
    ['literal', { item: { x_name: "@concat('lit','eral')" } }, expecting(name, 'literal', 'Succeeded')],
    [
      'single',
      { item: `@json('{"x_name":"whole"}')`, 'item/x_name': 'single' },
      expecting(name, 'single', 'Succeeded'),
    ],
    [
      'unknown',
      { item: `@json('{"x_lost":"a"}')` },
      expecting("@outputs('Add')?['body/error/code']", '0x80048d19', 'Failed'),
      // The definition fixes the column, so it is a need as in a literal item, whatever handles the failure.
      'needs-configuration',
    ],
  ]) {
    const { row, runs } = await judgedAndRun(t, { triggers, actions: { ...create(item), ...rest } });
    assert.deepEqual([row.verdict, row.blockers], [verdict, []], label);
    assert.deepEqual(failures(runs), [['Succeeded', undefined, undefined]], label);
  }
  const { runs } = await judgedAndRun(t, { triggers, actions: create({ item: `@json('{"x_lost":"a"}')` }) });
  assert.equal(runs[0].failedAction.statusCode, 400);
  assert.match(
    runs[0].failedAction.message,
    /^Error identified in Payload provided by the user for Entity :'x_logs', .* Invalid property 'x_lost' was found in entity 'Microsoft\.Dynamics\.CRM\.x_log'\./,
  );
});

// @test-kind contract: a column that no inspected source defines is asked for as metadata, as one of a trigger is
test('a column that a create names and no source has is a metadata need', async (t) => {
  for (const item of [{ 'item/x_lost': 'a' }, { 'item/x_lost': ['a'] }, { item: { x_lost: 'a' } }]) {
    const actions = { Add: call('CreateRecord', { entityName: 'x_logs', ...item }) };
    const { row, runs } = await judgedAndRun(t, { triggers: triggerWith({ message: 1 }), actions });
    assert.deepEqual(
      [row.verdict, named(row.needs), row.blockers],
      ['needs-configuration', [['metadata', 'Add', 'x_lost']], []],
    );
    assert.deepEqual(failures(runs), [['Failed', 'Add', 'InvalidRequest']]);
  }
});

// @test-kind observation: recorded 2027-01-01 in a hosted environment, two runs each: the flow cannot be turned on while an action reads body(), outputs() or actions() of an action in a parallel branch or of a later one in the same loop, also in a condition, or while one variable is initialized twice in any letter case
test('a flow that Power Automate does not turn on does not run, and the verdict says why', async (t) => {
  const offPath = (name, read) =>
    `The template validation failed: 'The inputs of template action '${name}' cannot reference action '${read}'. Action '${read}' must either be in 'runAfter' path or within a scope action on the 'runAfter' path of action '${name}', or be a Trigger.'.`;
  const parse = { type: 'ParseJson', inputs: { content: { v: 1 } } };
  const first = initialize('total', 'integer', { value: 1 });
  const second = after(initialize('total', 'integer', { value: 2 }), 'First');
  const read = compose("@body('Other')");
  for (const [label, actions, blockers] of [
    [
      'a parallel branch',
      { Start: compose('start'), Other: after(parse, 'Start'), Reader: after(read, 'Start') },
      [offPath('Reader', 'Other')],
    ],
    [
      'later in the loop',
      { Each: loop({ Reader: read, Other: after(parse, 'Reader') }) },
      [offPath('Reader', 'Other')],
    ],
    [
      'outputs() of a parallel branch',
      { Start: compose('start'), Other: after(parse, 'Start'), Reader: after(compose("@outputs('Other')"), 'Start') },
      [offPath('Reader', 'Other')],
    ],
    [
      'a later action',
      { Reader: compose("@outputs('Other')"), Other: after(parse, 'Reader') },
      [offPath('Reader', 'Other')],
    ],
    [
      'an action that the flow does not have',
      { Reader: read },
      [
        "The template validation failed: 'The action(s) 'Other' referenced by 'inputs' in action 'Reader' are not defined in the template.'.",
      ],
    ],
    [
      'a condition beside it',
      {
        Start: compose('start'),
        Other: after(parse, 'Start'),
        Reader: after({ type: 'If', expression: { equals: ["@body('Other')?['v']", 1] }, actions: {} }, 'Start'),
      },
      [offPath('Reader', 'Other')],
    ],
    [
      'two spellings of a variable',
      { First: first, Second: after(initialize('Total', 'integer'), 'First') },
      [
        "A variable must only be initialized once. The variables 'Total' are initialized in two or more of these actions ''.",
      ],
    ],
    [
      'a variable twice',
      { First: first, Second: second, Read: after(compose("@variables('total')"), 'Second') },
      [
        "A variable must only be initialized once. The variables 'total' are initialized in two or more of these actions ''.",
      ],
    ],
    // The same reads in the order that Power Automate takes.
    ['before in the loop', { Each: loop({ Other: parse, Reader: after(read, 'Other') }) }, []],
    ['in a scope before', { Group: { type: 'Scope', actions: { Other: parse } }, Reader: after(read, 'Group') }, []],
    ['before the scope', { Other: parse, Group: after({ type: 'Scope', actions: { Reader: read } }, 'Other') }, []],
    ['two variables', { First: first, Second: after(initialize('rest', 'integer'), 'First') }, []],
  ]) {
    const { row, runs, notes } = await judgedAndRun(t, { triggers: rowTrigger, actions });
    assert.deepEqual([row.verdict, row.blockers], [blockers.length ? 'unsupported' : 'runs', blockers], label);
    if (blockers.length) {
      assert.deepEqual(runs, [], label);
      assert.ok(
        notes.some(
          ({ code, operationKey }) => code === 'FLOW_TRIGGER_PLACEHOLDER' && operationKey === `cloud-flow:${CALLER}`,
        ),
        label,
      );
    } else assert.deepEqual(failures(runs), [['Succeeded', undefined, undefined]], label);
  }
});

// @test-kind contract: a fault in judging one flow is that flow's verdict, which names the flow and the action; every other flow is judged and runs (mirage/docs/operations.md, What an exported flow needs)
test('a definition that cannot be judged stops its own flow only, not the inspection or the start', async (t) => {
  // Objects that cannot become a text, and nulls where an object belongs.
  const odd = { toString: 1, valueOf: 1 };
  const faulty = [
    ['Odd status', 'Reply', { Reply: { type: 'Response', inputs: { statusCode: odd } } }],
    ['Odd filter', 'List', { List: call('ListRecords', { entityName: 'x_logs', $filter: odd }) }],
    ['Odd address', 'Fetch', { Fetch: { type: 'Http', inputs: { method: 'GET', uri: odd } } }],
    ['Odd name', 'Init', { Init: { type: 'InitializeVariable', inputs: { variables: [{ name: odd }] } } }],
    ['Null trigger', null, {}, { created: null }],
  ].map(([name, action, actions, triggers = rowTrigger], index) => {
    return { name, action, key: id(40 + index), definition: { triggers, actions } };
  });
  const { root, inspect } = await workspace(
    t,
    Object.assign({}, ...faulty.map(({ key, name, definition }) => flow(key, name, definition))),
  );
  const flows = await inspect(IDENTITY('Request processor'));
  assert.equal(flows.get(LOG).verdict, 'runs');
  for (const { key, name, action } of faulty) {
    const row = flows.get(key);
    const at = action ? ` at action ${action}` : '';
    assert.equal(row.verdict, 'unsupported', name);
    assert.ok(row.blockers[0].startsWith(`Flow ${name} cannot be judged${at}: `), row.blockers[0]);
  }
  assert.deepEqual(await loggedAfterRequest(t, root), ['Seen First request']);
});

// A flow that initializes a variable, changes it and logs it.
const changing = (type, change, value) => ({
  triggers: rowTrigger,
  actions: {
    Init: { type: 'InitializeVariable', inputs: { variables: [{ name: 'v', type }] } },
    Change: { type: change, runAfter: { Init: ['Succeeded'] }, inputs: { name: 'v', value } },
    Log: {
      ...call('CreateRecord', { entityName: 'x_logs', 'item/x_name': `${type} @{variables('v')}` }),
      runAfter: { Change: ['Succeeded'] },
    },
  },
});

// @test-kind compatibility: Microsoft writes the type of Initialize variable with a capital first letter (Integer, String, Boolean, Array: learn.microsoft.com/power-automate/create-variable-store-values; Integer, String, Array, Object: learn.microsoft.com/azure/logic-apps/logic-apps-data-operations-code-samples); Float follows the same rule
test('a variable type with a capital first letter is judged and runs as the type', async (t) => {
  const cases = [
    ['Integer', 'IncrementVariable', 2, 'Integer 2'],
    ['Float', 'DecrementVariable', 1.5, 'Float -1.5'],
    ['Boolean', 'SetVariable', true, 'Boolean true'],
    ['String', 'AppendToStringVariable', 'x', 'String x'],
    ['Array', 'AppendToArrayVariable', 'x', 'Array ["x"]'],
    ['Object', 'SetVariable', { a: 1 }, 'Object {"a":1}'],
  ].map(([type, change, value, logged], index) => ({ key: id(50 + index), type, change, value, logged }));
  const added = cases.map(({ key, type, change, value }) => flow(key, `${type} total`, changing(type, change, value)));
  const { root, inspect } = await workspace(t, Object.assign({}, ...added));
  const flows = await inspect(IDENTITY('Request processor'));
  for (const { key, type } of cases)
    assert.deepEqual([flows.get(key).verdict, flows.get(key).blockers], ['runs', []], type);
  assert.deepEqual(
    (await loggedAfterRequest(t, root)).sort(),
    [...cases.map(({ logged }) => logged), 'Seen First request'].sort(),
  );
});

// @test-kind contract: a variable of a type that no variable has fails its actions, and the flow is judged so (mirage/docs/operations.md, What an exported flow needs)
test('changing a variable of an unknown type is a verdict of that flow, not an abort', async (t) => {
  const key = id(60);
  const { inspect } = await workspace(t, flow(key, 'Unknown type', changing('number', 'IncrementVariable', 1)));
  const flows = await inspect(IDENTITY('Request processor'));
  assert.deepEqual(flows.get(LOG).verdict, 'runs');
  assert.deepEqual(flows.get(key).blockers, ['Action Init fails when it runs: Unsupported variable type.']);
});

const RUN_NAME = "workflow()['run']['name']";
// A list of `count` numbers whose length only the run knows.
const builtList = (count) => `range(1, int(concat('${count}', substring(${RUN_NAME}, 0, 0))))`;
const select = (from, map = '@item()') => ({ type: 'Select', inputs: { from, select: map } });
const branch = (expression, actions, otherwise = {}) => ({
  type: 'If',
  expression,
  actions,
  else: { actions: otherwise },
});
/** Checks verdict and status of the run for each case: [label, actions, verdict, status, text in a blocker or condition]. */
async function agree(t, cases, more) {
  for (const [label, actions, verdict, status, text] of cases) {
    const { row, runs } = await judgedAndRun(t, { triggers: rowTrigger, actions }, more);
    assert.deepEqual([row.verdict, runs[0]?.status], [verdict, status], `${label}: ${JSON.stringify(row)}`);
    const said = [...row.blockers, ...(row.runsWhen ?? []).map(({ message }) => message)].join(' ');
    assert.ok(said.includes(text ?? ''), `${label}: ${said}`);
    if (!text) assert.equal(said, '', label);
  }
}

test('a Foreach checks its fixed items and a failing body requires an empty list when the run builds it', async (t) => {
  const divide = { Divide: compose('@div(1, item())') };
  const fails = { Divide: compose('@div(1, 0)') };
  const reason = 'Division by zero.';
  await agree(t, [
    ['one fixed item', { Each: loop(divide, '@createArray(0)') }, 'unsupported', 'Failed', reason],
    ['later fixed item', { Each: loop(divide, '@createArray(1, 0)') }, 'unsupported', 'Failed', reason],
    ['good items', { Each: loop(divide) }, 'runs', 'Succeeded'],
    ['empty', { Each: loop(fails, `@take(${builtList(3)}, 0)`) }, 'runs-when', 'Succeeded', 'is empty'],
    ['nonempty', { Each: loop(fails, `@${builtList(3)}`) }, 'runs-when', 'Failed', 'is empty'],
    ['error branch', { Each: loop(afterFailure(fails), `@${builtList(3)}`) }, 'runs-when', 'Succeeded', 'at most'],
  ]);
});

test('a fixed Foreach passes only the items that reach an action through its scopes and branches', async (t) => {
  const divide = { Divide: compose('@div(1, item())') };
  const scope = (actions) => ({ type: 'Scope', actions });
  const each = (step, list = '@createArray(0)') => ({ Each: loop({ Step: step }, list) });
  const choose = (value) => ({
    type: 'Switch',
    expression: '@item()',
    cases: { Chosen: { case: value, actions: divide } },
    default: { actions: {} },
  });
  const reason = 'Division by zero.';
  const both = '@createArray(1, 0)';
  await agree(t, [
    ['scope', each(scope(divide)), 'unsupported', 'Failed', reason],
    ['always taken', each(branch('@equals(1, 1)', divide)), 'unsupported', 'Failed', reason],
    ['never taken', each(branch('@equals(1, 2)', divide)), 'runs', 'Succeeded'],
    ['later item', each(scope({ Test: branch('@equals(item(), 0)', divide) }), both), 'unsupported', 'Failed', reason],
    ['other item', each(branch('@equals(item(), 1)', { Inner: scope(divide) }), both), 'runs', 'Succeeded'],
    ['else', each(branch('@equals(item(), 1)', {}, divide), both), 'unsupported', 'Failed', reason],
    ['selected case', each(choose(0), both), 'unsupported', 'Failed', reason],
    ['other case', each(choose(1), both), 'runs', 'Succeeded'],
    [
      'default',
      each({ ...choose(1), default: { actions: { Other: scope(divide) } } }, both),
      'unsupported',
      'Failed',
      reason,
    ],
    ['named item', each(scope({ Named: compose("@div(1, items('Each'))") })), 'unsupported', 'Failed', reason],
    ['unknown condition', each(branch(OPEN, divide)), 'runs', 'Succeeded'],
    ['unknown enclosing condition', { Check: branch(OPEN, each(scope(divide))) }, 'runs', 'Succeeded'],
  ]);
});

test('a nested Foreach keeps the named outer item through branches and scopes', async (t) => {
  const divide = { Divide: compose("@div(item(), items('Outer'))") };
  const nested = (actions, outer = [1, 0], inner = [1]) => ({ Outer: loop({ Inner: loop(actions, inner) }, outer) });
  const guarded = (value) => ({
    Guard: branch(`@equals(items('Outer'), ${value})`, { Group: { type: 'Scope', actions: divide } }),
  });
  const choose = (value) => ({
    Choice: {
      type: 'Switch',
      expression: "@items('Outer')",
      cases: { One: { case: value, actions: divide } },
      default: { actions: {} },
    },
  });
  const reason = 'Division by zero.';
  await agree(t, [
    ['outer item', nested(divide), 'unsupported', 'Failed', reason],
    ['inner item', nested(divide, [1], [0]), 'runs', 'Succeeded'],
    ['outer guard', nested(guarded(1)), 'runs', 'Succeeded'],
    ['outer guard matches', nested(guarded(0)), 'unsupported', 'Failed', reason],
    [
      'outer guard before inner',
      { Outer: loop({ Guard: branch('@equals(item(), 1)', { Inner: loop(divide) }) }, [0, 1]) },
      'runs',
      'Succeeded',
    ],
    ['other case', nested(choose(1)), 'runs', 'Succeeded'],
    ['selected case', nested(choose(0)), 'unsupported', 'Failed', reason],
    ['open guard', nested({ Guard: branch(OPEN, divide) }), 'runs', 'Succeeded'],
    ['open outer', nested(divide, `@${builtList(2)}`), 'runs-when', 'Succeeded', 'at most 100 items'],
    ['empty inner', nested(divide, [0], []), 'runs', 'Succeeded'],
    ['empty outer', nested(divide, []), 'runs', 'Succeeded'],
  ]);
});

test('inspection bounds the turns of nested Foreach actions and still judges the first turn', async (t) => {
  let actions = { Divide: compose("@div(item(), items('Each0'))") };
  for (let i = 5; i >= 0; i--) actions = { [`Each${i}`]: loop(actions, '@range(0, 100)') };
  const { inspect } = await workspace(t, flow(CALLER, 'Caller', { triggers: rowTrigger, actions }));
  const row = (await inspect(IDENTITY('Request processor'))).get(CALLER);
  assert.equal(row.verdict, 'unsupported');
  assert.match(row.blockers[0], /Each0\/Each1\/Each2\/Each3\/Each4\/Each5\/Divide .*Division by zero/);
});

test('a nested Foreach evaluates its list for each enclosing item', async (t) => {
  const nested = (outer) => ({
    Outer: loop({ Inner: loop({ Divide: compose('@div(1, item())') }, '@item()') }, outer),
  });
  const open = (inner) => ({
    Outer: loop({ Inner: loop({ Divide: compose("@div(1, items('Outer'))") }, inner) }, [0]),
  });
  await agree(t, [
    ['lists', nested([[1], [2]]), 'runs', 'Succeeded'],
    ['later list', nested([[], [0]]), 'unsupported', 'Failed', 'Division by zero.'],
    ['long list', nested(['@range(1, 101)']), 'unsupported', 'Failed', 'within the iteration limit'],
    ['open empty', open(`@take(${builtList(3)}, 0)`), 'runs-when', 'Succeeded', 'Inner runs while its list is empty'],
    ['open nonempty', open(`@${builtList(3)}`), 'runs-when', 'Failed', 'Inner runs while its list is empty'],
  ]);
});

test('a fixed inner failure is conditional on an enclosing Foreach reaching its body', async (t) => {
  const inner = { Inner: loop({ Divide: compose('@div(1, item())') }, '@createArray(0)') };
  const empty = `@take(${builtList(3)}, 0)`;
  const nonempty = `@${builtList(3)}`;
  const condition = 'Action Outer runs while its list is empty';
  await agree(t, [
    ['outer empty', { Outer: loop(inner, empty) }, 'runs-when', 'Succeeded', condition],
    ['outer nonempty', { Outer: loop(inner, nonempty) }, 'runs-when', 'Failed', condition],
    ['fixed middle', { Outer: loop({ Middle: loop(inner) }, empty) }, 'runs-when', 'Succeeded', condition],
    ['fixed outer', { Outer: loop(inner) }, 'unsupported', 'Failed', 'Division by zero.'],
    [
      'nested branch',
      { Outer: loop({ Check: branch('@equals(item(), 0)', inner) }, nonempty) },
      'runs-when',
      'Succeeded',
      'no item reaches action Outer/Check/Inner/Divide',
    ],
    [
      'nearest open loop',
      { Outer: loop({ Middle: loop(inner, empty) }, nonempty) },
      'runs-when',
      'Succeeded',
      'Action Outer/Middle runs while its list is empty',
    ],
  ]);
});

test('a variable can read earlier initializers of its action and the result of a fixed assignment', async (t) => {
  const read = compose("@div(1, variables('b'))");
  const pair = (value) => ({
    type: 'InitializeVariable',
    inputs: {
      variables: [
        { name: 'a', type: 'Integer', value },
        { name: 'b', type: 'Integer', value: "@variables('a')" },
      ],
    },
  });
  const fixed = { Init: pair(1), Divide: after(read, 'Init') };
  const changed = { Init: pair(1), Set: after(change('SetVariable', 'b', 0), 'Init'), Divide: after(read, 'Set') };
  await agree(t, [
    ['earlier value', fixed, 'runs', 'Succeeded'],
    ['earlier zero', { ...fixed, Init: pair(0) }, 'unsupported', 'Failed', 'Division by zero.'],
    ['assigned zero', changed, 'unsupported', 'Failed', 'Division by zero.'],
    ['later variable', { Init: pair("@variables('b')") }, 'unsupported', 'Failed', 'Unknown flow variable.'],
  ]);
});

test('a list over the local limit fails, an empty one evaluates nothing, and one that the run builds is a condition', async (t) => {
  const most = 'has at most 100 items';
  const over = 'the local iteration limit';
  const query = (from) => ({ type: 'Query', inputs: { from, where: '@equals(div(1, 0), 1)' } });
  const inside = { In: compose('a') };
  await agree(t, [
    ['empty Select', { Step: select([], '@div(1, 0)') }, 'runs', 'Succeeded'],
    ['empty Query', { Step: query([]) }, 'runs', 'Succeeded'],
    ['Select with an item', { Step: select([1], '@div(1, 0)') }, 'unsupported', 'Failed', 'Division by zero.'],
    ['Select of 100', { Step: select('@range(1, 100)') }, 'runs', 'Succeeded'],
    ['Select of 101', { Step: select('@range(1, 101)') }, 'unsupported', 'Failed', over.replace('the ', '')],
    ['Foreach of 101', { Step: loop(inside, '@range(1, 101)') }, 'unsupported', 'Failed', 'within the iteration limit'],
    ['built Select of 3', { Step: select(`@${builtList(3)}`) }, 'runs-when', 'Succeeded', most],
    ['built Select of 101', { Step: select(`@${builtList(101)}`) }, 'runs-when', 'Failed', most],
    ['built Foreach of 101', { Step: loop(inside, `@${builtList(101)}`) }, 'runs-when', 'Failed', most],
    ['built Query that is empty', { Step: query(`@take(${builtList(3)}, 0)`) }, 'runs-when', 'Succeeded', 'is empty'],
    ['built Query with items', { Step: query(`@${builtList(3)}`) }, 'runs-when', 'Failed', 'is empty'],
    [
      'list of a mapped one',
      { Map: select('@range(1, 3)', `@${RUN_NAME}`), Step: after(loop(inside, "@body('Map')"), 'Map') },
      'runs',
      'Succeeded',
    ],
  ]);
  const { row } = await judgedAndRun(t, {
    triggers: rowTrigger,
    actions: afterFailure({ Step: loop(inside, `@${builtList(3)}`) }),
  });
  assert.deepEqual([row.verdict, kinds({ needs: row.errorBranchNeeds })], ['runs', ['list']]);
});

test('a whole-number variable takes no fraction, and the verdict says so', async (t) => {
  const first = initialize('n', 'integer', { value: 2 });
  const step = (type, value) => ({ First: first, Step: after(change(type, 'n', value), 'First') });
  await agree(t, [
    ['add 1.5', step('IncrementVariable', 1.5), 'unsupported', 'Failed', 'has an invalid type.'],
    ['take 1.5', step('DecrementVariable', 1.5), 'unsupported', 'Failed', 'has an invalid type.'],
    ['add 2', step('IncrementVariable', 2), 'runs', 'Succeeded'],
  ]);
});

test('the parameters of a row action, a changeset and a query are judged by the checks of the run', async (t) => {
  const item = (operationId, value) =>
    call(operationId, {
      entityName: 'x_logs',
      item: value,
      ...(operationId === 'CreateRecord' ? {} : { recordId: id(70) }),
    });
  const get = ($select) => call('GetItem', { entityName: 'x_logs', recordId: id(70), $select });
  const list = (parameters) => call('ListRecords', { entityName: 'x_logs', ...parameters });
  const batch = (requests) => call('ExecuteChangeset', { requests });
  const named = "'@{triggerOutputs()?['body/x_name']}'";
  const condition = `@{concat('x_name ne null', substring(${RUN_NAME}, 0, 0))}`;
  const fetch = (inside) => ({ fetchXml: `<fetch><entity name="x_log">${inside}</entity></fetch>` });
  const added = role(
    id(30),
    'Request processor',
    ['Read', 'Create', 'Write'].flatMap((name) => [`prv${name}x_request`, `prv${name}x_log`]),
  );
  const fails = {
    'text as a new row': item('CreateRecord', 'text'),
    'text as a changed row': item('UpdateOnlyRecord', 'text'),
    'an expression that is no row': item('CreateRecord', "@json('5')"),
    'malformed select': get('x_name x_other'),
    'select that is no text': get(['x_name']),
    'top beside a built filter': list({ $top: -1, $filter: `x_name eq ${named}` }),
    'operator beside a built value': list({ $filter: `x_name eqq ${named}` }),
    'unfinished filter': list({ $filter: `x_name eq ${named} and` }),
    'malformed select beside a built filter': list({ $select: 'x_name x_other', $filter: `x_name eq ${named}` }),
    'FetchXML beside a malformed select': list({ $select: 'x_name x_other', ...fetch(`<!-- ${named} -->`) }),
    'operator of a built FetchXML': list(
      fetch(`<filter><condition attribute="x_name" operator="lost" value="@{${RUN_NAME}}"/></filter>`),
    ),
    'no requests': batch([]),
    'a read request': batch([{ operationId: 'GetItem', parameters: { entityName: 'x_logs', recordId: id(70) } }]),
  };
  const works = {
    row: item('CreateRecord', `@json('{"x_name":"Seen"}')`),
    select: get('x_name'),
    'built condition': list({ $filter: `${condition} and x_name ne 'a'` }),
    'FetchXML beside a select': list({ $select: 'x_name', ...fetch(`<!-- ${named} -->`) }),
    'null FetchXML beside a select': list({ fetchXml: null, $select: 'x_name' }),
    'fixed null FetchXML beside a filter': list({ fetchXml: '@null', $filter: `x_name eq ${named}` }),
    'built group': list({ $filter: `(${condition}) and x_name ne 'a'` }),
    'built operator': list({ $filter: `x_name @{concat('ne', substring(${RUN_NAME}, 0, 0))} 'a'` }),
    'built column': list({ $filter: `@{concat('x_name', substring(${RUN_NAME}, 0, 0))} ne 'a'` }),
    'built direction': list({ $orderby: `x_name @{concat('desc', substring(${RUN_NAME}, 0, 0))}` }),
    'built part of FetchXML': list(fetch(`@{concat('<attribute name="x_name"/>', substring(${RUN_NAME}, 0, 0))}`)),
  };
  const more = { added, rows: { x_log: [{ x_logid: id(70), x_name: 'Open' }] } };
  await agree(
    t,
    [
      ...Object.entries(fails).map(([label, Step]) => [label, { Step }, 'unsupported', 'Failed', 'Action Step: ']),
      ...Object.entries(works).map(([label, Step]) => [label, { Step }, 'runs', 'Succeeded']),
    ],
    more,
  );
  const missing = { Step: list({ $filter: `${condition} and x_lost eq 'a'` }) };
  const { row, runs } = await judgedAndRun(t, { triggers: rowTrigger, actions: missing }, more);
  assert.deepEqual(
    [row.needs.map(({ kind, name }) => [kind, name]), runs[0].status],
    [[['metadata', 'x_lost']], 'Failed'],
  );
});

test('what never runs decides nothing of the verdict, as the run does', async (t) => {
  const end = { type: 'Terminate', inputs: { runStatus: 'Succeeded' } };
  const open = `@equals(${RUN_NAME}, 'a')`;
  for (const [label, Bad] of Object.entries({
    failure: compose('@div(1, 0)'),
    child: startChild({}, MISSING),
    privilege: call('DeleteRecord', { entityName: 'x_logs', recordId: id(70) }),
  }))
    await agree(
      t,
      [
        ['If', { Step: branch('@equals(1, 2)', { Bad }) }],
        ['else', { Step: branch('@equals(1, 1)', {}, { Bad }) }],
        [
          'Switch',
          { Step: { type: 'Switch', expression: 'b', cases: { One: { case: 'a', actions: { Bad } } }, default: {} } },
        ],
        ['Foreach', { Step: loop({ Bad }, []) }],
        ['Terminate', { End: end, Bad: after(Bad, 'End') }],
        ['Terminate in a scope', { Step: { type: 'Scope', actions: { End: end } }, Bad: after(Bad, 'Step') }],
        ['Terminate in both branches', { Step: branch(open, { End: end }, { Other: end }), Bad: after(Bad, 'Step') }],
      ].map(([where, actions]) => [`${label} in ${where}`, actions, 'runs', 'Succeeded']),
    );
  await agree(t, [
    ['taken', { Step: branch('@equals(1, 1)', { Bad: compose('@div(1, 0)') }) }, 'unsupported', 'Failed', 'Step/Bad'],
  ]);
  // The run refuses a flow with an unknown action before its first one, wherever that action is.
  const { row, runs } = await judgedAndRun(t, {
    triggers: rowTrigger,
    actions: { Step: branch('@equals(1, 2)', { Bad: { type: 'Lost' } }) },
  });
  assert.deepEqual([row.verdict, runs], ['unsupported', []]);
});

test('a child that starts no run or gives no good answer stops its parent', async (t) => {
  const response = (statusCode, runAfter = {}) => ({
    Answer: { type: 'Response', kind: 'PowerApp', runAfter, inputs: { statusCode, body: {} } },
  });
  const when = (expression) => ({ manual: { ...button.manual, conditions: [{ expression }] } });
  const built = (value) => `@equals(concat('a', substring(${RUN_NAME}, 0, 0)), '${value}')`;
  const first = { First: compose('a') };
  for (const [label, triggers, actions, verdict, status, text] of [
    ['false condition', when('@equals(1, 2)'), response(200), 'unsupported', 'Failed', 'is never true'],
    ['true condition', when('@equals(1, 1)'), response(200), 'runs', 'Succeeded'],
    ['status 400', button, response(400), 'unsupported', 'Failed', 'answers with status 400'],
    [
      'answer to a failure',
      button,
      { ...first, ...response(200, { First: ['Failed'] }) },
      'unsupported',
      'Failed',
      'status 502',
    ],
    ['built status', button, response(`@int(concat('200', substring(${RUN_NAME}, 0, 0)))`), 'runs', 'Succeeded'],
    [
      'one good answer',
      button,
      { Step: branch(built('b'), response(400), { Good: response(200).Answer }) },
      'runs',
      'Succeeded',
    ],
  ])
    await agree(t, [[label, { Report: startChild() }, verdict, status, text]], {
      added: flow(CHILD, 'Child', { triggers, actions }),
    });
  const open = when("@equals(triggerBody()?['a'], 'b')");
  await agree(t, [['open condition', { Report: startChild() }, 'runs-when', 'Failed', 'trigger condition']], {
    added: flow(CHILD, 'Child', { triggers: open, actions: response(200) }),
  });
});

test('a mocked or disabled writer needs no identity, also inside a scope', async (t) => {
  const write = call('CreateRecord', { entityName: 'x_logs', 'item/x_name': 'Seen' }, DATAVERSE, 'writer');
  const Group = { type: 'Scope', actions: { Write: write } };
  for (const mode of ['disabled', 'mock'])
    for (const [key, actions] of [
      ['Write', { Write: write }],
      ['Group', { Group }],
    ]) {
      const configured = (steps) => ({
        ...IDENTITY('Request processor'),
        operations: { [`cloud-flow:${CALLER}`]: { mode: 'exported', steps } },
      });
      const settings = configured({ [key]: { mode, ...(mode === 'mock' ? { status: 'Succeeded' } : {}) } });
      await agree(t, [[`${mode} ${key}`, actions, 'runs', 'Succeeded']], { settings });
      const { row } = await judgedAndRun(t, { triggers: rowTrigger, actions }, { settings: configured({}) });
      assert.deepEqual([row.verdict, kinds(row)], ['needs-configuration', ['identity']]);
    }
});

test('a row that the run builds is a condition, and one that the definition fixes is judged', async (t) => {
  const row = JSON.stringify({ x_name: 'Seen', 'x_requestid@odata.bind': `x_requests(${id(71)})` });
  const text = `concat('${row}', substring(${RUN_NAME}, 0, 0))`;
  const create = (item) => call('CreateRecord', { entityName: 'x_logs', item });
  const Row = compose(JSON.parse(row));
  const more = {
    added: {
      ...LINKS,
      ...role(id(30), 'Request processor', [
        'prvReadx_request',
        'prvAppendTox_request',
        'prvCreatex_log',
        'prvReadx_log',
      ]),
    },
    rows: { x_request: [{ x_requestid: id(71), x_name: 'Open' }] },
  };
  for (const [label, actions, verdict] of [
    ['fixed', { Step: create(`@json('${row}')`) }, 'needs-configuration'],
    ['of a Compose', { Row, Step: after(create("@outputs('Row')"), 'Row') }, 'needs-configuration'],
    ['built', { Step: create(`@json(${text})`) }, 'runs-when'],
    [
      'of a Compose in a branch',
      { If: branch(`@not(equals(${RUN_NAME}, 'a'))`, { Row }), Step: after(create("@outputs('Row')"), 'If') },
      'runs-when',
    ],
  ]) {
    const judged = await judgedAndRun(t, { triggers: rowTrigger, actions }, more);
    assert.deepEqual([judged.row.verdict, judged.runs[0].status], [verdict, 'Failed'], label);
    assert.match(judged.runs[0].failedAction.message, /prvAppendx_log/, label);
    const said = (judged.row.runsWhen ?? judged.row.needs).map(({ kind }) => kind);
    assert.deepEqual(said, [verdict === 'runs-when' ? 'row' : 'privileges'], label);
  }
});

test('a bind that an expression builds asks Append only when it names a row, as the run does', async (t) => {
  const more = {
    added: {
      ...LINKS,
      ...role(id(30), 'Request processor', [
        'prvReadx_request',
        'prvAppendTox_request',
        'prvCreatex_log',
        'prvReadx_log',
      ]),
    },
  };
  const key = "triggerOutputs()?['body/x_requestid']";
  const link = `concat('x_requests(', ${key}, ')')`;
  for (const [bind, verdict, status] of [
    [`@if(equals(${RUN_NAME}, 'a'), ${link}, null)`, 'runs', 'Succeeded'],
    [`@if(equals(${RUN_NAME}, 'a'), null, ${link})`, 'runs', 'Failed'],
    ["@triggerOutputs()?['body/x_other']", 'runs', 'Succeeded'],
    [`@${link}`, 'needs-configuration', 'Failed'],
    [null, 'runs', 'Succeeded'],
  ]) {
    const actions = { Step: call('CreateRecord', { entityName: 'x_logs', 'item/x_requestid@odata.bind': bind }) };
    const { row, runs } = await judgedAndRun(t, { triggers: rowTrigger, actions }, more);
    assert.deepEqual([row.verdict, runs[0].status], [verdict, status], bind);
    const asked = verdict === 'runs' ? row.onlyWhenBound : row.needs;
    assert.deepEqual(
      (asked ?? []).flatMap(({ grants }) => grants),
      bind === null ? [] : [{ entity: 'x_log', operations: ['append'] }],
      bind,
    );
  }
});

const terminate = (runStatus) => ({ type: 'Terminate', inputs: { runStatus } });
const OPEN = `@equals(${RUN_NAME}, 'a')`;
const DIVIDES = compose('@div(1, 0)');

test('a condition on a variable that stays as it starts, or on a fixed Compose, decides what runs', async (t) => {
  const off = initialize('on', 'boolean', { value: false });
  const on = initialize('on', 'boolean', { value: true });
  const Bad = DIVIDES;
  const isOn = branch("@variables('on')", { Bad });
  const set = (value) => change('SetVariable', 'on', value);
  const by = (expression) => ({
    type: 'Switch',
    expression,
    cases: { One: { case: 'a', actions: { Bad } } },
    default: { actions: {} },
  });
  const noList = initialize('list', 'array');
  const divided = 'Division by zero.';
  await agree(t, [
    ['excluded', { Init: off, Step: after(isOn, 'Init') }, 'runs', 'Succeeded'],
    [
      'taken',
      { Init: on, Step: after(isOn, 'Init') },
      'unsupported',
      'Failed',
      `Step/Bad fails when it runs: ${divided}`,
    ],
    [
      'other letter case in an object condition',
      { Init: off, Step: after(branch({ equals: ["@variables('ON')", true] }, { Bad }), 'Init') },
      'runs',
      'Succeeded',
    ],
    [
      'without a value',
      { Init: initialize('s', 'String'), Step: after(branch("@empty(variables('s'))", {}, { Bad }), 'Init') },
      'runs',
      'Succeeded',
    ],
    ['empty list', { Init: noList, Step: after(loop({ Bad }, "@variables('list')"), 'Init') }, 'runs', 'Succeeded'],
    [
      'Compose of a variable',
      {
        Init: initialize('mode', 'string', { value: 'b' }),
        Mode: after(compose({ mode: "@variables('mode')" }), 'Init'),
        Step: after(by("@outputs('mode')['mode']"), 'Mode'),
      },
      'runs',
      'Succeeded',
    ],
    [
      'Terminate that always runs',
      {
        Init: on,
        Step: after(branch("@variables('on')", { End: terminate('Succeeded') }), 'Init'),
        Bad: after(Bad, 'Step'),
      },
      'runs',
      'Succeeded',
    ],
    [
      'beside a variable that only the run knows',
      {
        Init: {
          type: 'InitializeVariable',
          inputs: {
            variables: [
              { name: 'on', type: 'boolean', value: false },
              { name: 'run', type: 'string', value: `@${RUN_NAME}` },
            ],
          },
        },
        Step: after(isOn, 'Init'),
      },
      'runs',
      'Succeeded',
    ],
    [
      'Compose in a Scope before it',
      {
        Settings: { type: 'Scope', actions: { One: compose('b'), Two: after(compose("@outputs('One')"), 'One') } },
        Step: after(by("@outputs('Two')"), 'Settings'),
      },
      'runs',
      'Succeeded',
    ],
    [
      'Compose that is skipped',
      {
        First: branch('@equals(1, 2)', { Mode: compose('a') }),
        Step: after(branch("@equals(outputs('Mode'), 'a')", { Bad }), 'First'),
      },
      'runs',
      'Succeeded',
    ],
    [
      'changed in an excluded branch',
      { Init: off, First: after(branch('@equals(1, 2)', { Set: set(true) }), 'Init'), Step: after(isOn, 'First') },
      'runs',
      'Succeeded',
    ],
    ['changed after it', { Init: off, Step: after(isOn, 'Init'), Set: after(set(true), 'Step') }, 'runs', 'Succeeded'],
    [
      'changed before it',
      { Init: off, Set: after(set(true), 'Init'), Step: after(isOn, 'Set') },
      'unsupported',
      'Failed',
      divided,
    ],
    [
      'changed in an earlier turn',
      { Init: off, Each: after(loop({ Step: isOn, Set: after(set(true), 'Step') }), 'Init') },
      'unsupported',
      'Failed',
      divided,
    ],
    [
      'changed in the turn that an Until reads',
      {
        Init: off,
        Turns: after(
          { type: 'Until', expression: "@variables('on')", limit: { count: 2 }, actions: { Set: set(true) } },
          'Init',
        ),
      },
      'runs',
      'Succeeded',
    ],
  ]);
});

test('a parent needs of its child only what comes before the answer', async (t) => {
  const response = (statusCode = 200) => ({ type: 'Response', kind: 'PowerApp', inputs: { statusCode, body: {} } });
  const Bad = DIVIDES;
  const Denied = call('DeleteRecord', { entityName: 'x_logs', recordId: id(70) });
  const Long = loop({ In: compose('a') }, `@${builtList(101)}`);
  const gone = startChild({}, MISSING);
  const answered = (action) => ({ Answer: response(), Next: after(action, 'Answer') });
  const first = (action) => ({ Next: action, Answer: after(response(), 'Next') });
  for (const [label, actions, verdict, status, text] of [
    ['failure after', answered(Bad), 'runs', 'Succeeded'],
    ['failure beside', { Bad, Answer: response() }, 'runs', 'Succeeded'],
    ['failure after in a scope', { Step: { type: 'Scope', actions: answered(Bad) } }, 'runs', 'Succeeded'],
    ['privilege after', answered(Denied), 'runs', 'Succeeded'],
    ['list after', answered(Long), 'runs', 'Succeeded'],
    ['child after', answered(gone), 'runs', 'Succeeded'],
    ['Terminate after', answered(terminate('Failed')), 'runs', 'Succeeded'],
    [
      'no answer in one branch',
      { Step: branch(OPEN, { Answer: response() }) },
      'runs-when',
      'Failed',
      'some of its paths',
    ],
    [
      'answer in the other branch',
      { Step: branch(OPEN, {}, { Answer: response() }) },
      'runs-when',
      'Succeeded',
      'some of',
    ],
    [
      'Terminate in a branch before',
      first(branch(OPEN, { End: terminate('Succeeded') })),
      'runs-when',
      'Succeeded',
      'some of its paths',
    ],
    ['failure before', first(Bad), 'unsupported', 'Failed', 'Action Next fails when it runs'],
    [
      'failure before the scope of the answer',
      { Bad, Step: after({ type: 'Scope', actions: { Answer: response() } }, 'Bad') },
      'unsupported',
      'Failed',
      'Action Bad fails when it runs',
    ],
    [
      'failure in a scope before',
      first({ type: 'Scope', actions: { Bad } }),
      'unsupported',
      'Failed',
      'Action Next/Bad fails when it runs',
    ],
    ['list before', first(Long), 'runs-when', 'Failed', 'under a condition of its own'],
    ['Terminate before', first(terminate('Failed')), 'unsupported', 'Failed', 'status 502'],
    [
      'answer 400, then 200',
      { Answer: response(400), Next: after(response(), 'Answer') },
      'unsupported',
      'Failed',
      '400',
    ],
    ['answer 200, then 400', { Answer: response(), Next: after(response(400), 'Answer') }, 'runs', 'Succeeded'],
  ])
    await agree(t, [[label, { Report: startChild() }, verdict, status, text]], {
      added: flow(CHILD, 'Child', { triggers: button, actions }),
    });
  const { row, runs } = await judgedAndRun(
    t,
    { triggers: rowTrigger, actions: { Report: startChild() } },
    { added: flow(CHILD, 'Child', { triggers: button, actions: first(Denied) }) },
  );
  assert.deepEqual([row.verdict, kinds(row), runs[0].status], ['needs-configuration', ['child-flow'], 'Failed']);
});

test('a flow that a Terminate always ends as Failed is unsupported, as its run fails', async (t) => {
  const Fail = terminate('Failed');
  const always = (keys) => `Terminate action ${keys} ends every run with the status Failed.`;
  await agree(t, [
    ['on the path', { First: compose('a'), Fail: after(Fail, 'First') }, 'unsupported', 'Failed', always('Fail')],
    ['in a scope', { Step: { type: 'Scope', actions: { Fail } } }, 'unsupported', 'Failed', always('Step/Fail')],
    [
      'in both branches',
      { Step: branch(OPEN, { Fail }, { Other: Fail }) },
      'unsupported',
      'Failed',
      always('Step/Fail or Step/else/Other'),
    ],
    ['in one branch', { Step: branch(OPEN, { Fail }) }, 'runs', 'Succeeded'],
    [
      'behind another end',
      { Step: branch(OPEN, {}, { End: terminate('Succeeded') }), Fail: after(Fail, 'Step') },
      'runs',
      'Succeeded',
    ],
    [
      'after a failure',
      { First: compose('a'), Fail: { ...Fail, runAfter: { First: ['Failed'] } } },
      'runs',
      'Succeeded',
    ],
  ]);
});

test('a second Response fails, and the verdict says so', async (t) => {
  const Answer = { type: 'Response', kind: 'PowerApp', inputs: { statusCode: 200, body: {} } };
  await agree(t, [
    ['one', { Answer }, 'runs', 'Succeeded'],
    ['after another', { Answer, Again: after(Answer, 'Answer') }, 'unsupported', 'Failed', 'Action Again fails'],
    ['after an open one', { Step: branch(OPEN, { Answer }), Again: after(Answer, 'Step') }, 'runs', 'Succeeded'],
  ]);
});

test('a fixed $top of at most 100 bounds the list that an action goes through', async (t) => {
  const rows = { x_log: Array.from({ length: 101 }, (_, index) => ({ x_name: `Log ${index}` })) };
  const read = (parameters, value = "@outputs('List')?['body/value']") => ({
    List: call('ListRecords', { entityName: 'x_logs', ...parameters }),
    Step: after(loop({ In: compose('a') }, value), 'List'),
  });
  const most = 'has at most 100 items';
  await agree(
    t,
    [
      ['$top 100', read({ $top: 100 }), 'runs', 'Succeeded'],
      ['$top as a fixed expression', read({ $top: '@add(50, 50)' }, "@body('List')?['value']"), 'runs', 'Succeeded'],
      ['$top 101', read({ $top: 101 }), 'runs-when', 'Failed', most],
      ['no $top', read({}), 'runs-when', 'Failed', most],
    ],
    { rows },
  );
});

test('a variable of an unknown type is one blocker, whatever changes it later', async (t) => {
  for (const type of ['SetVariable', 'IncrementVariable', 'AppendToStringVariable']) {
    const { row, runs } = await judgedAndRun(t, changing('number', type, 'a'));
    assert.deepEqual(row.blockers, ['Action Init fails when it runs: Unsupported variable type.'], type);
    assert.deepEqual([runs[0].status, runs[0].failedAction.action], ['Failed', 'Init'], type);
  }
});

test('a null case of a Switch is refused by its name, before the flow runs', async (t) => {
  const cases = { one: null, two: { case: 'a', actions: {} } };
  const Choose = { type: 'Switch', expression: 'a', cases };
  const { row, runs } = await judgedAndRun(t, {
    triggers: rowTrigger,
    actions: { Step: { type: 'Scope', actions: { Choose } } },
  });
  assert.deepEqual(row.blockers, [
    'Case one of Switch Step/Choose is null: a case is an object with its value (case) and its actions. Correct it or remove it.',
  ]);
  assert.deepEqual([row.verdict, runs], ['unsupported', []]);
  // A disabled Switch does not look at its cases, also when its scope is skipped.
  const Skipped = { type: 'Scope', runAfter: { First: ['Failed'] }, actions: { Choose } };
  await agree(t, [['disabled', { First: compose('a'), Skipped }, 'runs', 'Succeeded']], {
    settings: {
      ...IDENTITY('Request processor'),
      operations: { [`cloud-flow:${CALLER}`]: { mode: 'exported', steps: { 'Skipped/Choose': { mode: 'disabled' } } } },
    },
  });
});
