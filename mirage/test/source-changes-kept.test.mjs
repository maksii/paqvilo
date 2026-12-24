// @test-kind contract: the guide's one rule for the rows of a Solution source (Components that a request adds): a changed column stays until the source changes that column, and an unchanged row follows its source
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { zipOf } from '../lib/zip-writer.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

const idOf = (n) => `77777777-7777-4777-8777-e0000000000${n}`;
const [SCRIPT, FORM, VIEW, APP, PROCESS, FLOW, OTHER] = [1, 2, 3, 4, 5, 6, 7].map(idOf);
const base64 = (text) => Buffer.from(text).toString('base64');
const names = (text) => `<LocalizedNames><LocalizedName description="${text}" languagecode="1033" /></LocalizedNames>`;
const described = (text) => `<Descriptions><Description description="${text}" languagecode="1033" /></Descriptions>`;
const FILES = {
  'Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version><Managed>0</Managed><Publisher><UniqueName>contoso</UniqueName><CustomizationPrefix>x</CustomizationPrefix></Publisher><RootComponents /></SolutionManifest></ImportExportXml>',
  'Entities/x_box/Entity.xml':
    '<Entity><Name>x_box</Name><EntityInfo><entity Name="x_box"><EntitySetName>x_boxes</EntitySetName><attributes><attribute PhysicalName="x_boxid"><Name>x_boxid</Name><Type>primarykey</Type></attribute><attribute PhysicalName="x_name"><Name>x_name</Name><Type>nvarchar</Type></attribute></attributes></entity></EntityInfo></Entity>',
  'WebResources/x_/hello.js': 'hello();',
  'WebResources/x_/hello.js.data.xml': `<WebResource><WebResourceId>{${SCRIPT}}</WebResourceId><Name>x_/hello.js</Name><DisplayName>Script</DisplayName><WebResourceType>3</WebResourceType></WebResource>`,
  [`Entities/x_box/FormXml/main/{${FORM}}.xml`]: `<forms><systemform><formid>{${FORM}}</formid><FormActivationState>1</FormActivationState><form><tabs /></form>${names('Form')}${described('Form words')}</systemform></forms>`,
  [`Entities/x_box/SavedQueries/{${VIEW}}.xml`]: `<savedqueries><savedquery><savedqueryid>{${VIEW}}</savedqueryid><querytype>0</querytype><fetchxml><fetch><entity name="x_box"><attribute name="x_name" /></entity></fetch></fetchxml>${names('View')}${described('View words')}</savedquery></savedqueries>`,
  'AppModules/x_App/AppModule.xml': `<AppModule><UniqueName>x_App</UniqueName><AppModuleId>{${APP}}</AppModuleId><FormFactor>1</FormFactor><ClientType>4</ClientType>${names('App')}${described('App words')}<AppModuleComponents /></AppModule>`,
  'Workflows/Check.xaml.data.xml': `<Workflow WorkflowId="{${PROCESS}}" Name="Check"><Type>1</Type><Category>0</Category><Mode>0</Mode><OnDemand>1</OnDemand><StateCode>1</StateCode><StatusCode>2</StatusCode><PrimaryEntity>x_box</PrimaryEntity>${described('Check words')}</Workflow>`,
};
// What a person changes: the set, the key and the columns.
const OWN = {
  script: ['webresourceset', SCRIPT, { displayname: 'Own script', content: base64('own();') }],
  form: ['systemforms', FORM, { name: 'Own form', description: 'Own words' }],
  view: ['savedqueries', VIEW, { name: 'Own view', description: 'Own words' }],
  app: ['appmodules', APP, { name: 'Own app', description: 'Own words' }],
  process: ['workflows', PROCESS, { name: 'Own check', description: 'Own words', statecode: 0, statuscode: 1 }],
};

async function directory(t, files) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-source-changes-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, 'solution', name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  }
  return root;
}

/** Mirage on the source `solution` in `root`; `edit` changes a file of it, `rows` reads the columns of OWN. */
async function start(t, root, { solution = path.join(root, 'solution'), watch = false } = {}) {
  const sim = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    solutionRoots: [solution],
    stateFile: path.join(root, 'state', 'state.json'),
    projectRoot: root,
    watch,
    dataverse: { enabled: true, tls: false, tds: { enabled: false } },
  });
  ownedFixture(t).add(() => sim.close());
  const json = { 'content-type': 'application/json' };
  const status = await (await fetch(`${sim.url}/_sim/api/status`)).json();
  const registered = await fetch(`${sim.url}/_sim/api/dataverse/applications`, {
    method: 'POST',
    headers: { ...json, 'x-sim-csrf': status.csrf },
    body: JSON.stringify({ displayName: 'Invented client', roles: ['System Administrator'] }),
  });
  const { appId, secret } = await registered.json();
  const { origin, tenantId } = status.dataverse;
  const form = { grant_type: 'client_credentials', client_id: appId, client_secret: secret };
  const answer = await fetch(`${origin}/${tenantId}/oauth2/v2.0/token`, {
    method: 'POST',
    body: new URLSearchParams({ ...form, scope: `${origin}/.default` }),
  });
  const authorization = `Bearer ${(await answer.json()).access_token}`;
  const call = async (method, query, body, expected = 200) => {
    const headers = body ? { ...json, authorization } : { authorization };
    const response = await fetch(`${origin}/api/data/v9.2/${query}`, { method, headers, body: JSON.stringify(body) });
    const text = await response.text();
    assert.equal(response.status, expected, `${method} ${query}: ${text}`);
    return text ? JSON.parse(text) : null;
  };
  const read = async (set, key, columns) => {
    const row = await call('GET', `${set}(${key})?$select=${columns.join(',')}`);
    return Object.fromEntries(columns.map((column) => [column, row[column]]));
  };
  return {
    sim,
    call,
    read,
    publish: () => call('POST', 'PublishAllXml', {}, 204),
    async rows() {
      const found = {};
      for (const [name, [set, key, changes]] of Object.entries(OWN))
        found[name] = await read(set, key, Object.keys(changes));
      return found;
    },
  };
}
const edit = async (root, name, change) => {
  const file = path.join(root, 'solution', name);
  const text = await fs.readFile(file, 'utf8');
  assert.notEqual(change(text), text, name);
  await fs.writeFile(file, change(text));
};

test('a changed column of every kind stays until the source changes that column', async (t) => {
  const root = await directory(t, FILES);
  let org = await start(t, root);
  const restart = async () => {
    await org.sim.close();
    org = await start(t, root);
    return org.rows();
  };
  const source = await org.rows();
  // An activated process can be changed only after its deactivation.
  await org.call('PATCH', `workflows(${PROCESS})`, { statecode: 0, statuscode: 1 }, 204);
  for (const [set, key, changes] of Object.values(OWN)) await org.call('PATCH', `${set}(${key})`, changes, 204);
  const expected = Object.fromEntries(Object.entries(OWN).map(([name, [, , changes]]) => [name, { ...changes }]));
  await org.publish();
  assert.deepEqual(await org.rows(), expected);
  assert.deepEqual(await restart(), expected);

  // The source changes the descriptions, and the file of the script: only these are its own again.
  const words = (text) => text.replace(/description="(\w+) words"/, 'description="$1 new words"');
  for (const name of Object.keys(FILES).filter((file) => FILES[file].includes('<Descriptions>')))
    await edit(root, name, words);
  await edit(root, 'WebResources/x_/hello.js', () => 'changed();');
  expected.script.content = base64('changed();');
  for (const name of ['form', 'view', 'app', 'process'])
    expected[name].description = source[name].description.replace(' words', ' new words');
  assert.deepEqual(await restart(), expected);
  assert.deepEqual(await restart(), expected, 'a second start');

  // It changes the names, and activates the process with another status.
  const renamed = (text) => text.replace(/(LocalizedName description|<DisplayName>|" Name)(="|)(\w+)/, '$1$2New $3');
  for (const name of Object.keys(FILES).filter((file) => /FormXml|SavedQ|AppModule\.|data\.xml/.test(file)))
    await edit(root, name, renamed);
  expected.script.displayname = 'New Script';
  for (const [name, text] of [
    ['form', 'Form'],
    ['view', 'View'],
    ['app', 'App'],
    ['process', 'Check'],
  ])
    // prettier-ignore
    expected[name].name = `New ${text}`;
  assert.deepEqual(await restart(), expected);
});

test(
  'a source file that changes while Mirage runs shows in an unchanged row, and in the changed column of a changed one',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const second = 'WebResources/x_/other.js';
    const root = await directory(t, {
      ...FILES,
      [second]: 'other();',
      [`${second}.data.xml`]: FILES['WebResources/x_/hello.js.data.xml']
        .replace(SCRIPT, OTHER)
        .replace('hello', 'other'),
    });
    const org = await start(t, root, { watch: true });
    await org.call('PATCH', `webresourceset(${SCRIPT})`, OWN.script[2], 204);
    await org.call('PATCH', `systemforms(${FORM})`, { name: 'Own form' }, 204);
    await org.publish();
    const until = async (read, expected) => {
      while (!Object.is(await read(), expected)) await new Promise((resolve) => setTimeout(resolve, 50));
    };
    const column = (set, key, name) => async () => (await org.read(set, key, [name]))[name];
    await edit(root, second, () => 'saved();');
    await until(column('webresourceset', OTHER, 'content'), base64('saved();'));
    await edit(root, `Entities/x_box/SavedQueries/{${VIEW}}.xml`, (text) => text.replace('"View"', '"Saved view"'));
    await until(column('savedqueries', VIEW, 'name'), 'Saved view');
    await edit(root, `Entities/x_box/FormXml/main/{${FORM}}.xml`, (text) => text.replace('Form words', 'Saved words'));
    await until(column('systemforms', FORM, 'description'), 'Saved words');
    await edit(root, 'Workflows/Check.xaml.data.xml', (text) => text.replace('"Check"', '"Saved check"'));
    await until(column('workflows', PROCESS, 'name'), 'Saved check');
    const kept = async () => [
      ...Object.values(await org.read('webresourceset', SCRIPT, ['content', 'displayname'])),
      await column('systemforms', FORM, 'name')(),
    ];
    assert.deepEqual(await kept(), [base64('own();'), 'Own script', 'Own form']);
    await edit(root, 'WebResources/x_/hello.js', () => 'saved();');
    await until(column('webresourceset', SCRIPT, 'content'), base64('saved();'));
    assert.deepEqual(await kept(), [base64('saved();'), 'Own script', 'Own form']);
  },
);

test('a deleted row of a source stays deleted, and a change of an earlier version stays until the next change of the source', async (t) => {
  const root = await directory(t, FILES);
  let org = await start(t, root);
  await org.call('DELETE', `savedqueries(${VIEW})`, undefined, 204);
  await org.call('PATCH', `systemforms(${FORM})`, { name: 'Own form' }, 204);
  await org.publish();
  // A state of an earlier version has no note of what the source said.
  await org.sim.store.transact((state) => {
    delete (state ?? org.sim.store.state).dataverse.sourceSolutionComponents.overlays[`systemform/${FORM}`].from;
  });
  const restart = async (from, to) => {
    await org.sim.close();
    await edit(root, `Entities/x_box/FormXml/main/{${FORM}}.xml`, (text) => text.replace(from, to));
    await edit(root, `Entities/x_box/SavedQueries/{${VIEW}}.xml`, (text) => text.replace(/words|more/, 'more more'));
    org = await start(t, root);
    await org.call('GET', `savedqueries(${VIEW})`, undefined, 404);
    return (await org.read('systemforms', FORM, ['name'])).name;
  };
  assert.equal(await restart('"Form"', '"Second form"'), 'Own form');
  assert.equal(await restart('"Second form"', '"Third form"'), 'Third form');
});

test('a change that waits for a publish stays, and counts from the publish on', async (t) => {
  const root = await directory(t, FILES);
  let org = await start(t, root);
  const renamed = async (from, to) => {
    await org.sim.close();
    await edit(root, `Entities/x_box/FormXml/main/{${FORM}}.xml`, (text) => text.replace(`"${from}"`, `"${to}"`));
    org = await start(t, root);
    return (await org.read('systemforms', FORM, ['name'])).name;
  };
  await org.call('PATCH', `systemforms(${FORM})`, { name: 'Own form' }, 204);
  assert.equal(await renamed('Form', 'Second form'), 'Second form');
  await org.publish();
  assert.equal(await renamed('Form words', 'New words'), 'Own form');
  assert.equal(await renamed('Second form', 'Third form'), 'Third form');
});

test('a Solution ZIP brings the processes that only its customizations.xml holds', async (t) => {
  const flow = { properties: { definition: { triggers: {}, actions: {} }, connectionReferences: {} } };
  const processes = `<Workflow WorkflowId="{${FLOW}}" Name="Box flow"><JsonFileName>/Workflows/Boxflow-1.json</JsonFileName><Type>1</Type><Category>5</Category><Scope>4</Scope><StateCode>1</StateCode><StatusCode>2</StatusCode><PrimaryEntity>none</PrimaryEntity>${described('Flow words')}</Workflow><Workflow WorkflowId="{${PROCESS}}" Name="Check"><XamlFileName>/Workflows/Check-1.xaml</XamlFileName><Type>1</Type><Category>0</Category><Mode>1</Mode><OnDemand>1</OnDemand><StateCode>0</StateCode><StatusCode>1</StatusCode><PrimaryEntity>x_box</PrimaryEntity></Workflow>`;
  const files = {
    'solution.xml': FILES['Other/Solution.xml'],
    'customizations.xml': `<ImportExportXml><Entities>${FILES['Entities/x_box/Entity.xml']}</Entities><Workflows>${processes}</Workflows></ImportExportXml>`,
    'Workflows/Boxflow-1.json': JSON.stringify(flow),
    'Workflows/Check-1.xaml': '<Activity />',
  };
  const root = await directory(t, {});
  const solution = path.join(root, 'Contoso.zip');
  const pack = (entries) =>
    fs.writeFile(solution, zipOf(Object.entries(entries).map(([name, text]) => ({ name, data: Buffer.from(text) }))));
  await pack(files);
  let org = await start(t, root, { solution });
  const columns = ['name', 'category', 'mode', 'ondemand', 'statecode', 'description', 'clientdata', 'xaml'];
  const both = async () => [await org.read('workflows', FLOW, columns), await org.read('workflows', PROCESS, columns)];
  const expected = [
    { name: 'Box flow', category: 5, mode: 0, ondemand: false, statecode: 1 },
    { name: 'Check', category: 0, mode: 1, ondemand: true, statecode: 0, description: null, clientdata: null },
  ];
  Object.assign(expected[0], { description: 'Flow words', clientdata: JSON.stringify(flow), xaml: null });
  expected[1].xaml = '<Activity />';
  assert.deepEqual(await both(), expected);

  // A process with a file of its own is read from there, and one that the document no longer has goes.
  await org.sim.close();
  const own = `<Workflow WorkflowId="{${PROCESS}}" Name="Own file"><XamlFileName>/Workflows/Check-1.xaml</XamlFileName><Category>0</Category></Workflow>`;
  const [first] = processes.split(/(?<=<\/Workflow>)/);
  await pack({
    ...files,
    'customizations.xml': files['customizations.xml'].replace(first, ''),
    'Workflows/Check-1.xaml.data.xml': own,
  });
  org = await start(t, root, { solution });
  await org.call('GET', `workflows(${FLOW})`, undefined, 404);
  assert.equal((await org.read('workflows', PROCESS, ['name'])).name, 'Own file');
});
