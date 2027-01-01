// @test-kind contract: the `ids` option is the one source of the ids a runtime stores (runtime-clock.mjs), so two runtimes started with the same clock and id source hold the same state; only secret material (a hash, a salt, a generated secret) comes from the system's random source
// Each shape is started twice with a fixed clock and sequential ids. The complete state of the two runs is held
// against each other, with the order of its tables, rows and columns. The hash and the salt of an application secret
// must differ, and with them only the hint (the first characters) of a secret that the administration generated may.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSimulator } from '../server.mjs';
import { fixedClock, sequentialIds } from '../lib/runtime-clock.mjs';
import { signInHeaders } from '../testing.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { clientCredentialsCall, label, stringColumn, tableBody } from './support/web-api.mjs';
import { writeGeneratedSolution } from './support/generated-solution.mjs';
// A value with its type and the order of its members, as text can hold it.
import { exact } from './support/exact-value.mjs';

const APP = '55555555-5555-4555-8555-555555555555';
const SECRET_VARIABLE = 'PAQVILO_TEST_SEEDED_IDS_SECRET';
const examples = fileURLToPath(new URL('../../examples/project/', import.meta.url));
const id = (tail) => `00000000-0000-4000-8000-${String(tail).padStart(12, '0')}`;
const metadata = (type, body) => ({ '@odata.type': `#Microsoft.Dynamics.CRM.${type}`, ...body });

function portal(directory) {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'website.yml'), 'adx_websiteid: site\nadx_name: Contoso');
  fs.writeFileSync(
    path.join(directory, 'Home.webpage.yml'),
    'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
  );
  return directory;
}
const initial = () => ({
  version: 1,
  plugins: [],
  settings: { permissionMode: 'enforce' },
  mappings: {
    x_box: {
      logicalName: 'x_box',
      entitySet: 'x_boxes',
      idColumn: 'x_boxid',
      nameColumn: 'x_name',
      fields: { x_name: { dataverseType: 'nvarchar' }, x_width: { dataverseType: 'int' } },
    },
  },
  tables: { x_box: [{ x_boxid: id(11), x_name: 'Box', x_width: 3 }] },
  permissions: [],
});
const dataverse = () => ({
  enabled: true,
  port: 0,
  tls: false,
  tds: { enabled: false },
  applications: [
    {
      appId: APP,
      displayName: 'Invented',
      secretEnvironmentVariable: SECRET_VARIABLE,
      roles: ['System Administrator'],
    },
  ],
  users: [{ objectId: id(900), domainname: 'admin@example.test', fullname: 'Admin' }],
});

// Metadata and record writes through the Web API: tables, a column, both kinds of relationship, rows and deletions.
async function apiWrites(simulator) {
  const send = await clientCredentialsCall(simulator.dataverse, APP, 'invented');
  const statuses = [];
  const call = async (method, route, body) => {
    const answer = await send(method, route, body);
    await answer.text();
    statuses.push(`${method} ${route} ${answer.status}`);
  };
  await call('POST', 'EntityDefinitions', tableBody('xx_box'));
  await call('POST', 'EntityDefinitions', tableBody('xx_shelf'));
  await call('POST', "EntityDefinitions(LogicalName='xx_box')/Attributes", stringColumn('xx_colour'));
  await call(
    'POST',
    'RelationshipDefinitions',
    metadata('OneToManyRelationshipMetadata', {
      SchemaName: 'xx_shelf_box',
      ReferencedEntity: 'xx_shelf',
      ReferencingEntity: 'xx_box',
      Lookup: metadata('LookupAttributeMetadata', {
        SchemaName: 'xx_shelfid',
        DisplayName: label('Shelf'),
        RequiredLevel: { Value: 'None' },
      }),
    }),
  );
  await call(
    'POST',
    'RelationshipDefinitions',
    metadata('ManyToManyRelationshipMetadata', {
      SchemaName: 'xx_box_account',
      Entity1LogicalName: 'xx_box',
      Entity2LogicalName: 'account',
      IntersectEntityName: 'xx_box_account',
      Entity1AssociatedMenuConfiguration: {
        Behavior: 'UseLabel',
        Group: 'Details',
        Label: label('Accounts'),
        Order: 10000,
      },
      Entity2AssociatedMenuConfiguration: {
        Behavior: 'UseLabel',
        Group: 'Details',
        Label: label('Boxes'),
        Order: 10000,
      },
    }),
  );
  await call('POST', 'xx_shelfs', { fx_name: 'Shelf' });
  await call('POST', 'xx_boxes', { fx_name: 'Box', xx_colour: 'red' });
  await call('POST', 'accounts', { name: 'Invented account' });
  await call('DELETE', "EntityDefinitions(LogicalName='xx_box')/Attributes(LogicalName='xx_colour')");
  await call('POST', 'PublishAllXml', {});
  await call('DELETE', "RelationshipDefinitions(SchemaName='xx_box_account')");
  await call('DELETE', "EntityDefinitions(LogicalName='xx_shelf')");
  return statuses;
}

// The administration creates an application, a second secret, a managed identity and a user, each without a given id.
async function adminWrites(simulator) {
  const admin = simulator.adminOrigin ?? simulator.url;
  const { csrf } = await (await fetch(`${admin}/_sim/api/status`)).json();
  const statuses = [];
  const post = async (route, body) => {
    const answer = await fetch(`${admin}/_sim/api/dataverse/${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': csrf, origin: admin },
      body: JSON.stringify(body),
    });
    const content = await answer.json();
    statuses.push(`POST ${route} ${answer.status}`);
    assert.ok(answer.status < 300, `${route}: ${answer.status} ${JSON.stringify(content)}`);
    return content;
  };
  const application = await post('applications', { displayName: 'Invented second' });
  const appId = application.appId ?? application.application?.appId;
  assert.match(String(appId), /^[0-9a-f-]{36}$/, JSON.stringify(Object.keys(application)));
  await post(`applications/${appId}/secrets`, {});
  await post('managed-identities', { displayName: 'Invented identity' });
  await post('users', { fullname: 'Invented user', domainname: 'invented@example.test' });
  return statuses;
}

// The administration and the upload route of a portal, in mirage/server.mjs itself: a persona, a web role, a page access
// rule, a plug-in rule and a table permission, each without a given id, and a staged upload, whose id names the upload
// that its continuation token protects. Every stored id and the upload's id come from the id source; the token does not.
const siteInitial = () => ({
  ...initial(),
  mappings: { ...initial().mappings, contact: { entitySet: 'contacts', idColumn: 'contactid' } },
  tables: { ...initial().tables, contact: [{ contactid: id(21), lastname: 'Local', fullname: 'Local' }] },
  simulator: {
    mode: 'local',
    pageMode: 'local',
    permissionSource: 'configured',
    identity: { roles: [] },
    contactRoles: [],
    live: {},
    endpoints: [],
  },
});
const uploadTokens = [];
async function serverWrites(simulator) {
  const made = [];
  const post = async (route, body) => {
    const answer = await fetch(`${simulator.url}/_sim/api/${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': simulator.csrf },
      body: JSON.stringify(body),
    });
    const content = await answer.json();
    assert.ok(answer.status < 300, `${route}: ${answer.status} ${JSON.stringify(content)}`);
    return (generated) => made.push([`POST ${route}`, String(generated(content)), answer.status]);
  };
  (await post('personas', { lastname: 'Invented' }))((body) => body.contact.contactid);
  (await post('portal-roles', { value: { name: 'Invented role' } }))((body) => body.id);
  const rule = { name: 'Invented rule', webPageId: 'home', right: 1, scope: 1, roleIds: [made[1][1]] };
  (await post('portal-access-rules', { value: rule }))((body) => body.id);
  (await post('plugins', { entity: 'x_box', operations: ['create'], set: { x_name: 'Ruled' } }))((body) => body.id);
  (await post('permissions', { entity: 'x_box', roles: ['Anonymous Users'], read: true }))((body) => body.id);
  const started = await fetch(`${simulator.url}/_api/file/InitializeFileUpload/note`, {
    method: 'POST',
    headers: {
      ...signInHeaders(simulator, id(21)),
      __requestverificationtoken: simulator.csrf,
      'x-ms-file-name': 'upload.txt',
      'x-ms-file-size': '10',
      'content-type': 'text/plain',
    },
  });
  const upload = await started.json();
  made.push(['POST InitializeFileUpload', String(upload.AnnotationId), started.status]);
  uploadTokens.push(upload.FileContinuationToken);
  const ids = made.map(([, generated]) => generated);
  assert.equal(new Set(ids).size, ids.length, `every generated id is its own: ${ids.join(' ')}`);
  // The generated ids are part of what the two runs must agree on.
  return made.map((entry) => entry.join(' '));
}

const shapes = {
  portal: (directory) => ({ options: { sourceDir: portal(directory), initial: initial() } }),
  restart: (directory) => ({
    options: {
      sourceDir: portal(path.join(directory, 'site')),
      stateFile: path.join(directory, 'state', 'state.json'),
      initial: initial(),
    },
    twice: true,
  }),
  'server administration': (directory) => ({
    options: { sourceDir: portal(directory), initial: siteInitial() },
    after: serverWrites,
  }),
  api: () => ({ options: { runtime: { kind: 'dataverse-api' }, dataverse: dataverse() } }),
  'api writes': () => ({ options: { runtime: { kind: 'dataverse-api' }, dataverse: dataverse() }, after: apiWrites }),
  administration: () => ({
    options: { runtime: { kind: 'dataverse-api' }, dataverse: dataverse() },
    after: adminWrites,
  }),
  'generated solution': async (directory) => ({
    options: {
      runtime: { kind: 'dataverse-api' },
      solutionRoots: [await writeGeneratedSolution(path.join(directory, 'solution'))],
      dataverse: dataverse(),
    },
    after: apiWrites,
  }),
  project: () => ({
    options: {
      sourceDir: path.join(examples, 'portal'),
      solutionRoots: ['metadata', 'code-solution', 'solution'].map((name) => path.join(examples, name)),
      solutionOrder: 'explicit',
      dataPacks: [{ module: path.join(examples, 'pack/pack.mjs') }],
      preset: 'example-demo',
    },
  }),
};

// One run of a shape in an emptied work folder of its own name: a path that the state keeps is the same in both runs.
async function run(t, work, build) {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  fs.mkdirSync(work, { recursive: true });
  const { options, twice = false, after = null } = await build(work);
  const start = () => createSimulator({ clock: fixedClock(), ids: sequentialIds(), port: 0, watch: false, ...options });
  let simulator = await start();
  if (twice) {
    await simulator.close();
    simulator = await start();
  }
  const owned = ownedFixture(t);
  owned.add(() => simulator.close());
  const statuses = after ? await after(simulator) : [];
  await simulator.settle?.();
  const state = exact(simulator.store.state);
  await simulator.close();
  return { statuses, state };
}

const membersOf = (node) => (node?.[0] === 'Object' ? node[1] : node?.[0] === 'Array' ? node[2] : []);
const member = (node, key) => membersOf(node).find(([name]) => name === key)?.[1];
// The secret material of the applications, taken out of the state: [application, secret, member, value].
function takeSecrets(state) {
  const taken = [];
  for (const [at, application] of membersOf(member(member(state, 'dataverse'), 'applications')))
    for (const [index, secret] of membersOf(member(application, 'secrets')))
      for (const entry of membersOf(secret))
        if (entry[0] === 'hash' || entry[0] === 'salt' || entry[0] === 'hint') {
          taken.push([at, index, entry[0], entry[1]]);
          entry[1] = '(secret)';
        }
  return taken;
}

for (const [name, build] of Object.entries(shapes))
  test(`two runtimes with the same id source hold the same state: ${name}`, async (t) => {
    process.env[SECRET_VARIABLE] = 'invented';
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-seeded-ids-'));
    ownedFixture(t).add(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const work = path.join(root, 'work');
    const first = await run(t, work, build);
    const second = await run(t, work, build);
    assert.deepEqual(second.statuses, first.statuses);
    for (const status of first.statuses) assert.match(status, / 2\d\d$/, status);
    const secrets = [takeSecrets(first.state), takeSecrets(second.state)];
    // The same secrets in the same places, and none with the same hash or salt in both runs.
    assert.deepEqual(
      secrets[1].map(([at, index, kind]) => [at, index, kind]),
      secrets[0].map(([at, index, kind]) => [at, index, kind]),
    );
    for (const [at, [, , kind, value]] of secrets[0].entries())
      if (kind !== 'hint') assert.notEqual(value, secrets[1][at][3], `the ${kind} of a secret is random`);
    if (name === 'api' || name === 'administration')
      assert.ok(secrets[0].length >= 2, 'an application secret is stored');
    assert.equal(JSON.stringify(second.state), JSON.stringify(first.state));
    if (name === 'server administration') {
      assert.equal(uploadTokens.length, 2);
      assert.notEqual(uploadTokens[0], uploadTokens[1], 'the continuation token of an upload is random');
    }
  });
