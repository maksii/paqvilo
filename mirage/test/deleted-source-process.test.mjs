// @test-kind contract: the guide's rule of a deleted component of a Solution source (Components that a request adds), here for a process: it stays deleted until a reset, does not run and is not exported
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readSolutionAssetEntries } from '../lib/dataverse-solution-assets.mjs';
import { generatedProject } from './support/generated-project.mjs';
import { sourceDirectory, sourceOrganization, writeFiles } from './support/source-organization.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

const idOf = (n) => `77777777-7777-4777-8777-e0000000000${n}`;
const [CLASSIC, ROW, HTTP, TICK, YAML, KEPT, VIEW] = [1, 2, 3, 4, 5, 6, 7].map(idOf);
const FLOWS = [ROW, HTTP, TICK];
const DATAVERSE = '/providers/Microsoft.PowerApps/apis/shared_commondataserviceforapps';
const TRIGGERS = {
  [ROW]: {
    type: 'OpenApiConnectionWebhook',
    inputs: {
      host: { apiId: DATAVERSE, operationId: 'SubscribeWebhookTrigger' },
      parameters: {
        'subscriptionRequest/message': 1,
        'subscriptionRequest/entityname': 'xx_box',
        'subscriptionRequest/scope': 4,
      },
    },
  },
  [HTTP]: { type: 'Request', kind: 'Http', inputs: { schema: {} } },
  [TICK]: { type: 'Recurrence', recurrence: { frequency: 'Second', interval: 1 } },
};
const flowText = (trigger) =>
  JSON.stringify({
    properties: {
      definition: { triggers: { start: trigger }, actions: { Note: { type: 'Compose', runAfter: {}, inputs: 'x' } } },
      connectionReferences: {},
    },
  });
const processXml = (id, name, category, member) =>
  `<Workflow WorkflowId="{${id}}" Name="${name}"><${member}FileName>/Workflows/${name}.${member.toLowerCase()}</${member}FileName><Type>1</Type><Category>${category}</Category><Mode>0</Mode><Scope>4</Scope><OnDemand>1</OnDemand><StateCode>${category === 5 ? 1 : 0}</StateCode><StatusCode>${category === 5 ? 2 : 1}</StatusCode><PrimaryEntity>${category === 5 ? 'none' : 'xx_box'}</PrimaryEntity></Workflow>`;
const ROOTS = [CLASSIC, KEPT, ...FLOWS].map((id) => `<RootComponent type="29" id="{${id}}" behavior="0" />`).join('');
const FILES = {
  'Other/Solution.xml': `<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version><Managed>0</Managed><Publisher><UniqueName>contoso</UniqueName><CustomizationPrefix>xx</CustomizationPrefix></Publisher><RootComponents>${ROOTS}</RootComponents></SolutionManifest></ImportExportXml>`,
  'Entities/xx_box/Entity.xml':
    '<Entity><Name>xx_box</Name><EntityInfo><entity Name="xx_box"><EntitySetName>xx_boxes</EntitySetName><PrimaryIdAttribute>xx_boxid</PrimaryIdAttribute><PrimaryNameAttribute>xx_name</PrimaryNameAttribute><attributes><attribute PhysicalName="xx_boxid"><Name>xx_boxid</Name><Type>primarykey</Type></attribute><attribute PhysicalName="xx_name"><Name>xx_name</Name><Type>nvarchar</Type><MaxLength>100</MaxLength></attribute></attributes></entity></EntityInfo></Entity>',
  [`Entities/xx_box/SavedQueries/{${VIEW}}.xml`]: `<savedqueries><savedquery><savedqueryid>{${VIEW}}</savedqueryid><querytype>0</querytype><fetchxml><fetch><entity name="xx_box"><attribute name="xx_name" /></entity></fetch></fetchxml><LocalizedNames><LocalizedName description="View" languagecode="1033" /></LocalizedNames></savedquery></savedqueries>`,
  'Workflows/Classic.xaml': '<Activity />',
  'Workflows/Classic.xaml.data.xml': processXml(CLASSIC, 'Classic', 0, 'Xaml'),
  'Workflows/Kept.xaml': '<Activity />',
  'Workflows/Kept.xaml.data.xml': processXml(KEPT, 'Kept', 0, 'Xaml'),
  ...Object.fromEntries(
    Object.entries({ [ROW]: 'Row', [HTTP]: 'Http', [TICK]: 'Tick' }).flatMap(([id, name]) => [
      [`Workflows/${name}.json`, flowText(TRIGGERS[id])],
      [`Workflows/${name}.json.data.xml`, processXml(id, name, 5, 'Json')],
    ]),
  ),
};
// The row flow reads the row that starts it as this user.
const IDENTITY = { userId: idOf(8), evidence: 'Invented', grants: [{ entity: 'xx_box', operations: ['read'] }] };
const PACK = `export default { id: 'contoso-pack', name: 'Contoso', description: 'Invented', matches: () => true, presets: () => ({}), flowIdentities: ${JSON.stringify({ [ROW]: IDENTITY })} };`;
const YAML_FILES = {
  'solutions/ContosoYaml/solution.yml': 'SolutionManifest:\n  UniqueName: ContosoYaml\n  Version: 1.0.0.0\n',
  'solutions/ContosoYaml/solutioncomponents.yml': '- Path: modernflows/xx_yamlflow\n',
  'publishers/Contoso/publisher.yml': 'Publisher:\n  UniqueName: contoso\n  CustomizationPrefix: xx\n',
};

const directory = (t, folders = { solution: FILES }) => sourceDirectory(t, { ...folders, pack: { 'pack.mjs': PACK } });

/** Mirage on the Solution folders `folders` of `root`; every flow of FLOWS may run here. */
async function start(t, root, folders = ['solution']) {
  const { sim, admin, call } = await sourceOrganization(t, root, {
    solutionRoots: folders.map((folder) => path.join(root, folder)),
    dataPacks: [{ id: 'contoso-pack', module: path.join(root, 'pack', 'pack.mjs') }],
    operations: Object.fromEntries(
      FLOWS.map((id) => [`cloud-flow:${id}`, { mode: 'exported', activation: 'local-enabled' }]),
    ),
  });
  return {
    sim,
    admin,
    call,
    async names() {
      const { value } = await call('GET', 'workflows?$select=name&$filter=type eq 1');
      return value.map((row) => row.name).filter((name) => names.includes(name)).sort(); // prettier-ignore
    },
    /** Deletes a process as a person does: a flow is switched off first. */
    async remove(id) {
      if (FLOWS.includes(id)) await call('PATCH', `workflows(${id})`, { statecode: 0, statuscode: 1 }, 204);
      await call('DELETE', `workflows(${id})`, undefined, 204);
    },
    async export() {
      const body = { SolutionName: 'Contoso', Managed: false };
      return (await call('POST', 'ExportSolution', body)).ExportSolutionFile;
    },
  };
}
const names = ['Classic', 'Http', 'Kept', 'Row', 'Tick'];

test('a deleted workflow and a deleted flow stay deleted after a reload, a restart and a change of their source', async (t) => {
  const root = await directory(t);
  let org = await start(t, root);
  assert.deepEqual(await org.names(), names);
  for (const id of [CLASSIC, HTTP]) await org.remove(id);
  await org.call('DELETE', `savedqueries(${VIEW})`, undefined, 204);
  const left = ['Kept', 'Row', 'Tick'];
  await org.sim.reload();
  assert.deepEqual(await org.names(), left, 'a reload');
  const restart = async () => {
    await org.sim.close();
    org = await start(t, root);
    return org.names();
  };
  assert.deepEqual(await restart(), left, 'a restart');

  // The rule of a deleted view: a change of the source does not bring it back.
  const changed = (name) => ({ [name]: FILES[name].replace(/"(View|Classic|Http)"/, '"New $1"') });
  const files = [`Entities/xx_box/SavedQueries/{${VIEW}}.xml`, ...['Classic.xaml', 'Http.json'].map((name) => `Workflows/${name}.data.xml`)]; // prettier-ignore
  for (const name of files) await writeFiles(path.join(root, 'solution'), changed(name));
  await org.sim.reload();
  assert.deepEqual(await restart(), left);
  for (const id of [CLASSIC, HTTP]) await org.call('GET', `workflows(${id})`, undefined, 404);
  await org.call('GET', `savedqueries(${VIEW})`, undefined, 404);

  // One that a request creates again is a process as any other.
  await org.call('POST', 'workflows', { workflowid: CLASSIC, name: 'Classic', type: 1, category: 0, primaryentity: 'xx_box' }, 204); // prettier-ignore
  await restart();
  await org.call('GET', `workflows(${CLASSIC})`);
});

test('a reset brings the deleted processes back, also for the starts after it', async (t) => {
  const app = await generatedProject(t, { workflows: 2 });
  await writeFiles(app.solutionRoot, {
    'Workflows/Http.json': FILES['Workflows/Http.json'],
    'Workflows/Http.json.data.xml': FILES['Workflows/Http.json.data.xml'],
  });
  let runtime = await app.startPortal();
  const idsNow = () => runtime.store.state.tables.workflow.filter((row) => row.type === 1).map((row) => row.workflowid).sort(); // prettier-ignore
  const restart = async () => {
    await runtime.close();
    runtime = await app.startPortal();
  };
  const all = idsNow();
  assert.ok(all.includes(HTTP));
  const deleted = [HTTP, all.find((id) => id !== HTTP)];
  for (const id of deleted) await runtime.store.remove('workflow', id, { admin: true });
  const left = all.filter((id) => !deleted.includes(id));
  await runtime.reload();
  assert.deepEqual(idsNow(), left);
  await restart();
  assert.deepEqual(idsNow(), left);
  const headers = { 'x-sim-csrf': runtime.csrf };
  assert.equal((await fetch(`${runtime.url}/_sim/api/reset`, { method: 'POST', headers })).status, 200);
  assert.deepEqual(idsNow(), all);
  await restart();
  assert.deepEqual(idsNow(), all);
});

test(
  'a flow that is switched off and deleted is no flow any more, and none of its triggers starts it',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const root = await directory(t, { solution: FILES, yaml: YAML_FILES });
    const yaml = `workflowid: ${YAML}\nname: Yaml flow\nstatecode: 1\nclientdata:\n  properties:\n    definition:\n      triggers:\n        start:\n          type: Request\n          kind: Http\n          inputs:\n            schema: {}\n      actions:\n        Note:\n          type: Compose\n          runAfter: {}\n          inputs: x\n`;
    await writeFiles(path.join(root, 'yaml'), { 'modernflows/xx_yamlflow/xx_yamlflow.yml': yaml });
    const org = await start(t, root, ['solution', 'yaml']);
    const listed = async () => {
      const { body } = await org.admin('GET', '/operations');
      const found = JSON.stringify(body);
      return [...FLOWS, YAML].filter((id) => found.includes(`cloud-flow:${id}`));
    };
    const runs = (id) => (org.sim.store.state.tables.flowrun ?? []).filter((row) => String(row.workflowid).toLowerCase() === id).length; // prettier-ignore
    const started = async (id) => (await org.admin('POST', `/flow-triggers/${id}`, {})).status;
    const until = async (met) => {
      while (!(await met())) await new Promise((resolve) => setTimeout(resolve, 50));
    };
    const createBox = async () => {
      await org.call('POST', 'xx_boxes', { xx_name: 'Box' }, 204);
      await org.sim.settle();
    };
    assert.deepEqual(await listed(), [...FLOWS, YAML]);
    await createBox();
    const { body: address } = await org.admin('POST', `/flow-triggers/${HTTP}/callback-url`);
    const post = async () => (await fetch(address.value ?? address.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status; // prettier-ignore
    assert.deepEqual([await started(HTTP), await post(), runs(ROW)], [202, 202, 1]);
    await until(() => runs(TICK) > 0);

    for (const id of FLOWS) await org.remove(id);
    await org.sim.settle();
    assert.deepEqual(await listed(), [YAML]);
    const before = FLOWS.map(runs);
    await createBox();
    // The address answers as the one of a flow that never existed: no signature is valid for it.
    assert.deepEqual([await started(HTTP), await post()], [404, 401]);
    // The next occurrence of the schedule finds no flow; on a flow that still runs, a run comes instead.
    const stopped = async () =>
      JSON.stringify((await org.admin('GET', '/diagnostics')).body).includes('FLOW_TRIGGER_STOPPED');
    await until(async () => (await stopped()) || runs(TICK) > before[2]);
    assert.deepEqual(FLOWS.map(runs), before);
    await org.sim.reload();
    assert.deepEqual(await listed(), [YAML]);
  },
);

test('an export leaves a deleted process out, with its file and its root component, and can be imported', async (t) => {
  const org = await start(t, await directory(t));
  const parts = async () => {
    const zip = await org.export();
    const files = new Map(readSolutionAssetEntries(Buffer.from(zip, 'base64')).map(({ name, data }) => [name, data.toString('utf8')])); // prettier-ignore
    const idsIn = (name, pattern) => [...files.get(name).matchAll(pattern)].map(([, id]) => id.toLowerCase()).sort();
    return {
      zip,
      nodes: idsIn('customizations.xml', /<Workflow [^>]*WorkflowId="\{([^}]+)\}"/g),
      roots: idsIn('solution.xml', /<RootComponent type="29" id="\{([^}]+)\}"/g),
      files: [...files.keys()].filter((name) => name.startsWith('Workflows/')).sort(),
    };
  };
  const all = [CLASSIC, ROW, HTTP, TICK, KEPT];
  const { zip: full, ...before } = await parts();
  const fileNames = ['Classic.xaml', 'Http.json', 'Kept.xaml', 'Row.json', 'Tick.json'].map((name) => `Workflows/${name}`); // prettier-ignore
  assert.deepEqual(before, { nodes: all, roots: all, files: fileNames });
  for (const id of [CLASSIC, HTTP]) await org.remove(id);
  const { zip, ...after } = await parts();
  const left = [ROW, TICK, KEPT];
  const expected = { nodes: left, roots: left, files: fileNames.filter((name) => !/Classic|Http/.test(name)) };
  assert.deepEqual(after, expected);
  await org.sim.reload();
  const { zip: _again, ...later } = await parts();
  assert.deepEqual(later, expected, 'after a reload');

  const other = await start(t, await directory(t, { solution: { 'Other/Solution.xml': FILES['Other/Solution.xml'].replace('>Contoso<', '>Empty<').replace(ROOTS, '') } })); // prettier-ignore
  await other.call('POST', 'ImportSolution', { CustomizationFile: zip, OverwriteUnmanagedCustomizations: true, PublishWorkflows: false, ImportJobId: idOf(9) }, 204); // prettier-ignore
  assert.deepEqual(await other.names(), ['Kept', 'Row', 'Tick']);

  // An import brings a deleted process back, at once and for the starts after it.
  await org.call('POST', 'ImportSolution', { CustomizationFile: full, OverwriteUnmanagedCustomizations: true, PublishWorkflows: false, ImportJobId: idOf(9) }, 204); // prettier-ignore
  assert.deepEqual(await org.names(), names);
  const { zip: _now, ...back } = await parts();
  assert.deepEqual(back, before);
  await org.sim.reload();
  assert.deepEqual(await org.names(), names);
});

// ---- A row that is missing without a deletion

test('a process whose row is missing for another reason comes from its source', async (t) => {
  const root = await directory(t);
  let org = await start(t, root);
  const restart = async () => {
    await org.sim.close();
    org = await start(t, root);
    return org.names();
  };
  const change = (edit) => org.sim.store.transact(() => edit(org.sim.store.state), { isolated: true });
  await change((state) => {
    state.tables.workflow = [];
  });
  assert.deepEqual(await org.names(), []);
  await org.sim.reload();
  assert.deepEqual(await org.names(), names, 'an emptied table, at a reload');
  await change((state) => {
    state.tables.workflow = [];
  });
  assert.deepEqual(await restart(), names, 'an emptied table, at a restart');
  await change((state) => {
    state.tables.workflow = state.tables.workflow.filter((row) => row.workflowid !== CLASSIC);
    delete state.dataverse.sourceSeeded.workflow;
  });
  assert.deepEqual(await restart(), names, 'a state that does not say what the source wrote');
});

test('a preset and an imported state without the rows leave the processes to their source', async (t) => {
  const app = await generatedProject(t, { workflows: 2 });
  let runtime = await app.startPortal();
  const count = () => (runtime.store.state.tables.workflow ?? []).filter((row) => row.type === 1).length;
  const admin = async (method, route, body) => {
    const headers = { 'x-sim-csrf': runtime.csrf, 'content-type': 'application/json' };
    const response = await fetch(`${runtime.url}/_sim/api${route}`, { method, headers, body: body && JSON.stringify(body) }); // prettier-ignore
    const text = await response.text();
    assert.ok(response.ok, `${route}: ${text}`);
    return text ? JSON.parse(text) : null;
  };
  const restart = async () => {
    await runtime.close();
    runtime = await app.startPortal();
    return count();
  };
  assert.equal(count(), 2);
  const state = await admin('GET', '/state/export');
  const preset = await admin('POST', '/presets', { name: 'No processes', tables: { workflow: [] } });
  await admin('POST', `/presets/${preset.id}/apply`, {});
  await runtime.reload();
  assert.deepEqual([count(), await restart()], [2, 2], 'a preset');
  state.tables.workflow = [];
  await admin('POST', '/state/import', state);
  await runtime.reload();
  assert.deepEqual([count(), await restart()], [2, 2], 'an imported state');
});
