// @test-kind contract: a table permission with a field of another shape is refused before anything is written
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { runDataCommand } from '../lib/data-generation.mjs';
import { assertPermissionShape } from '../lib/permission-shape.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { readStateFile } from '../lib/state-storage.mjs';

const RULE = { id: 'notes', entity: 'x_note', operations: ['read'], scope: 'global', roles: ['Member'] };
const LISTS = ['operations', 'roles', 'roleIds', 'ownRoleIds', 'unresolvedRoleIds', 'disabledReasons'];
const FLAGS = ['enabled', 'imported', 'inheritedRoles', 'switchedOff', 'userConfigured'];
const TEXTS = [
  'entity',
  'name',
  'field',
  'relationshipName',
  'parentPermissionId',
  'permissionFetchXml',
  'disabledReason',
  'disabledCode',
];
const JOINS = ['relationship', 'identityRelationship'];
const OBJECTS = ['provenance', 'observedOrphanParent', 'observedOrphanAncestor', 'observedUnlinkedParent'];
/** Every field with values of another shape: [field, value]. */
const WRONG = [
  ...LISTS.flatMap((name) => ['read', { read: true }, true, 7, [7], [null]].map((value) => [name, value])),
  ...FLAGS.flatMap((name) => ['false', 0, [], {}].map((value) => [name, value])),
  ...TEXTS.flatMap((name) => [true, ['x'], { name: 'x' }].map((value) => [name, value])),
  ...JOINS.flatMap((name) => ['x_a_b', [], { entity: 7 }, { intersect: 'x' }, { many: 1 }].map((v) => [name, v])),
  ...OBJECTS.flatMap((name) => ['x', true, []].map((value) => [name, value])),
  ...['Global', 'everything', 7, ['global'], { read: true }].map((value) => ['scope', value]),
  ['operations', ['everything']],
  ['operations', ['Read']],
];

/** The first value of each field: a request for every value takes too long, and the check of the values is one function. */
const FIRST = WRONG.filter(([name], index) => WRONG.findIndex(([other]) => other === name) === index);

async function fixture(t, options = () => ({})) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-permission-shape-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const sourceDir = path.join(directory, 'portal');
  await fs.mkdir(sourceDir);
  await fs.writeFile(path.join(sourceDir, 'website.yml'), 'adx_websiteid: 40000000-0000-4000-8000-000000000001\n');
  await fs.writeFile(
    path.join(sourceDir, 'webrole.yml'),
    '- adx_webroleid: 40000000-0000-4000-8000-000000000070\n  adx_name: Member\n',
  );
  const app = await createSimulator({
    ...(await options(directory)),
    sourceDir,
    port: 0,
    watch: false,
    stateFile: path.join(directory, 'state.json'),
    initial: {
      version: 1,
      permissions: [RULE],
      mappings: { x_note: { logicalName: 'x_note', entitySet: 'x_notes', idColumn: 'x_noteid', fields: {} } },
      tables: { x_note: [] },
      simulator: { mode: 'local', pageMode: 'local', identity: { roles: [] }, endpoints: [] },
    },
  });
  ownedFixture(t).add(() => app.close());
  const send = async (method, route, body) => {
    const response = await fetch(`${app.url}/_sim/api${route}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
      ...(body && { body: JSON.stringify(body) }),
    });
    const answer = await response.text();
    return { status: response.status, body: answer && JSON.parse(answer) };
  };
  const state = () => structuredClone(app.store.state);
  /** Sends the request, which has to answer 400 with the name of the field, and leave the state as it was. */
  const refused = async (label, parameter, ...request) => {
    const before = state();
    const { status, body } = await send(...request);
    assert.equal(status, 400, `${label}: ${JSON.stringify(body)}`);
    assert.equal(body.error.parameter, parameter, `${label}: ${body.error.message}`);
    assert.deepEqual(state(), before, label);
  };
  return { app, send, state, refused, directory, sourceDir };
}

test('an update or a new permission with a field of another shape is refused', async (t) => {
  const { app, send, refused } = await fixture(t);
  await refused('the operations as text', 'operations', 'PATCH', '/permissions/notes', { operations: 'read' });
  for (const [name, value] of FIRST) {
    const label = `${name}: ${JSON.stringify(value)}`;
    await refused(`PATCH ${label}`, name, 'PATCH', '/permissions/notes', { [name]: value });
    await refused(`POST ${label}`, name, 'POST', '/permissions', { ...RULE, id: 'new', [name]: value });
  }
  assert.equal((await send('PATCH', '/permissions/notes', { operations: ['read', 'update'] })).status, 200);
  assert.deepEqual(app.store.state.permissions[0].operations, ['read', 'update']);
});

test('an imported state, a preset and the rules it keeps are checked the same way', async (t) => {
  const { send, refused } = await fixture(t);
  const { body: exported } = await send('GET', '/state/export');
  for (const [name, value] of FIRST.filter(([field]) =>
    ['operations', 'enabled', 'relationship', 'scope'].includes(field),
  )) {
    const label = `${name}: ${JSON.stringify(value)}`;
    const rules = [RULE, { ...RULE, id: 'second', [name]: value }];
    await refused(`import ${label}`, name, 'POST', '/state/import', { ...exported, permissions: rules });
    await refused(`preset ${label}`, name, 'POST', '/presets', { id: 'wrong', permissions: rules });
  }
  const wrong = [{ ...RULE, operations: 'read' }];
  await refused('kept rules', 'operations', 'POST', '/state/import', { ...exported, configuredPermissions: wrong });
  await refused('a dataset', 'operations', 'POST', '/state/import', {
    ...exported,
    datasetPermissions: { 'x:y': { websiteId: 'x', permissions: wrong } },
  });
  // A state of an earlier release can hold such a preset: it is refused when it is applied.
  const presets = { ...exported.presets, old: { permissions: wrong } };
  assert.equal((await send('POST', '/state/import', { ...exported, presets })).status, 200);
  await refused('an applied preset', 'operations', 'POST', '/presets/old/apply', {});
  for (const permissions of [{}, 'all'])
    await refused('no list', 'permissions', 'POST', '/presets', { id: 'wrong', permissions });
  const { body } = await send('POST', '/state/import', { ...exported, permissions: [{ ...RULE, roles: 'Member' }] });
  assert.match(body.error.message, /roles must be a list of text \(permission "notes" of the state\)/);
});

test('each value of another shape is refused with the name of its field', () => {
  for (const [name, value] of WRONG)
    assert.throws(
      () => assertPermissionShape({ ...RULE, [name]: value }),
      { status: 400, parameter: name },
      `${name}: ${JSON.stringify(value)}`,
    );
});

test('an absent field is no field of another shape', () => {
  for (const name of [...LISTS, ...FLAGS, ...TEXTS, ...JOINS, ...OBJECTS, 'scope'])
    for (const value of [null, undefined]) assertPermissionShape({ ...RULE, [name]: value });
  assertPermissionShape({ ...RULE, name: 7, parentPermissionId: { id: 'parent' } });
  assertPermissionShape({ ...RULE, scope: 'unresolved', enabled: false });
  assert.throws(() => assertPermissionShape({ ...RULE, scope: 'unresolved' }), { status: 400, parameter: 'scope' });
});

test('a dataset file with a permission of another shape is refused at a refresh, by the data command and at a start', async (t) => {
  let file, module;
  const write = (permissions) => fs.writeFile(file, JSON.stringify({ version: String(Math.random()), permissions }));
  const second = { ...RULE, id: 'second' };
  const { app, send, refused, directory, sourceDir } = await fixture(t, async (root) => {
    file = path.join(root, 'items.json');
    module = path.join(root, 'contoso-pack.mjs');
    await write([second]);
    await fs.writeFile(
      module,
      `import fs from 'node:fs/promises';
const items = async () => JSON.parse(await fs.readFile(new URL('./items.json', import.meta.url), 'utf8'));
export default { id: 'contoso', name: 'Contoso', description: 'Invented pack', matches: () => true, presets: () => ({}), datasets: { items }, profiles: { smoke: {} }, dataset: items };
`,
    );
    return {
      dataPacks: [{ module }],
      startupProfile: { name: 'team', datasets: [{ id: 'items', pack: 'contoso' }] },
    };
  });
  const ids = () => app.store.state.permissions.map(({ id }) => id);
  assert.deepEqual(ids(), ['notes', 'second']);
  const { body: exported } = await send('GET', '/state/export');
  const stateFile = path.join(directory, 'copy.json');
  await fs.writeFile(stateFile, JSON.stringify(exported));
  const generate = () =>
    runDataCommand(['generate'], {
      pack: 'contoso',
      profile: 'smoke',
      state: stateFile,
      source: sourceDir,
      'pack-module': [module],
    });
  for (const [name, value] of FIRST) {
    await write([second, { ...RULE, id: 'third', [name]: value }]);
    await refused(`refresh ${name}`, name, 'POST', '/datasets/items/refresh', {});
    const before = await fs.readFile(stateFile, 'utf8');
    await assert.rejects(generate(), { status: 400, parameter: name }, `data generate ${name}`);
    assert.equal(await fs.readFile(stateFile, 'utf8'), before);
  }
  const started = createSimulator({
    sourceDir,
    port: 0,
    watch: false,
    stateFile: path.join(directory, 'new.json'),
    dataPacks: [{ module }],
    startupProfile: { name: 'team', datasets: [{ id: 'items', pack: 'contoso' }] },
  });
  await assert.rejects(started, /Permission \w+ must be .*\(permission "third" of Dataset items\)/);
  await write([second, { ...RULE, id: 'third' }]);
  assert.equal((await send('POST', '/datasets/items/refresh', {})).status, 200);
  assert.deepEqual(ids(), ['notes', 'second', 'third']);
  await generate();
  assert.ok((await readStateFile(stateFile)).permissions.some(({ id }) => id === 'third'));
});
