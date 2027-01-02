// @test-kind contract: Mirage's own grant sources, documented in mirage/docs/bootstrap-and-sources.md
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { initialState } from '../lib/bootstrap.mjs';
import { importPortal } from '../lib/importer.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

const guid = (n) => `00000000-0000-0000-0000-0000000000${n}`;
const ROLE = guid(70);
const permission = (name, id) =>
  `adx_entitypermissionid: ${guid(id)}\nadx_entityname: ${name}\nadx_entitylogicalname: x_item\nadx_scope: 756150000\nadx_read: true\nadx_entitypermission_webrole:\n- ${ROLE}\n`;
const LOCAL = { id: 'local', name: 'Local rule', entity: 'x_item', operations: ['read'], scope: 'global' };
const EXPORT = ['Read items', 'Write items'];
const BOTH = ['Local rule', ...EXPORT];

async function fixture(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-grant-switch-'));
  const owned = ownedFixture(t);
  owned.remove(() => fs.rm(directory, { recursive: true, force: true }));
  const write = async (name, text) => {
    await fs.mkdir(path.dirname(path.join(directory, name)), { recursive: true });
    await fs.writeFile(path.join(directory, name), text);
  };
  await write('portal/website.yml', 'adx_websiteid: contoso\nadx_name: Contoso\n');
  await write(
    'portal/webrole.yml',
    `- adx_webroleid: ${ROLE}\n  adx_name: Anonymous Users\n  adx_anonymoususersrole: true\n`,
  );
  await write('portal/table-permissions/Read.tablepermission.yml', permission('Read items', 80));
  await write('portal/table-permissions/Write.tablepermission.yml', permission('Write items', 81));
  const sourceDir = path.join(directory, 'portal');
  const seeded = initialState(await importPortal(sourceDir));
  let states = 0;
  const stateFile = () => path.join(directory, `state-${++states}`, 'state.json');
  const start = async (options) => {
    const app = await createSimulator({ sourceDir, port: 0, watch: false, ...options });
    owned.add(() => app.close());
    const admin = async (method, route, body = {}) => {
      const response = await fetch(`${app.url}/_sim/api${route}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
        body: JSON.stringify(body),
      });
      const answer = await response.text();
      assert.equal(response.ok, true, `${method} ${route}: ${answer}`);
      return JSON.parse(answer);
    };
    const choose = (permissionSource) => admin('PATCH', '/config', { permissionSource });
    const inForce = () =>
      app.store.state.permissions
        .filter((rule) => rule.enabled !== false)
        .map((rule) => rule.name)
        .sort();
    const findings = () =>
      app
        .state()
        .diagnostics.filter((entry) => entry.code === 'PERMISSION_COPIES_DIFFER')
        .map((entry) => entry.message);
    return { app, admin, choose, inForce, findings };
  };
  return { start, stateFile, seeded };
}

// What the start preset declares, and what is in force with `configured` and `combined` afterwards.
const PRESETS = [
  { name: 'no preset', configured: EXPORT, combined: EXPORT },
  { name: 'exported, no list', preset: { permissionSource: 'exported' }, configured: EXPORT, combined: EXPORT },
  {
    name: 'exported, empty list',
    preset: { permissionSource: 'exported', permissions: [] },
    configured: EXPORT,
    combined: EXPORT,
  },
  {
    name: 'combined, empty list',
    preset: { permissionSource: 'combined', permissions: [] },
    configured: EXPORT,
    combined: EXPORT,
  },
  {
    name: 'exported, local rule',
    preset: { permissionSource: 'exported', permissions: [LOCAL] },
    configured: BOTH,
    combined: BOTH,
  },
  {
    name: 'combined, local rule',
    preset: { permissionSource: 'combined', permissions: [LOCAL] },
    configured: BOTH,
    combined: BOTH,
  },
  // With `configured` the list of the preset is the whole one, as it says.
  {
    name: 'configured, local rule',
    preset: { permissionSource: 'configured', permissions: [LOCAL] },
    configured: ['Local rule'],
    combined: BOTH,
  },
];

test('each grant source keeps its permissions after every switch', { timeout: SCENARIO_HANG_GUARD_MS }, async (t) => {
  const { start, stateFile, seeded } = await fixture(t);
  for (const { name, preset, configured, combined } of PRESETS) {
    const options = {
      stateFile: stateFile(),
      ...(preset && { initial: { ...seeded, presets: { start: preset } }, preset: 'start', presetMode: 'bootstrap' }),
    };
    const expected = { configured, exported: EXPORT, combined };
    let runtime = await start(options);
    assert.deepEqual(runtime.inForce(), expected[preset?.permissionSource ?? 'configured'], `${name}: start`);
    const switches = async (label) => {
      for (const source of ['configured', 'exported', 'configured', 'combined', 'exported', 'combined', 'configured']) {
        await runtime.choose(source);
        assert.deepEqual(runtime.inForce(), expected[source], `${name}: ${label}${source}`);
      }
    };
    await switches('');
    await runtime.admin('POST', '/reset');
    await switches('after a reset, ');
    await runtime.app.close();
    runtime = await start(options);
    await switches('after a restart, ');
    await runtime.app.close();
  }
});

test(
  'a state without a list of kept rules keeps its permissions with `configured`',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const { start, stateFile, seeded } = await fixture(t);
    // A state that a person wrote can hold the permissions in force, with no list beside them.
    for (const source of ['exported', 'combined']) {
      const file = stateFile();
      const permissions = [...seeded.permissions, ...(source === 'combined' ? [LOCAL] : [])];
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(
        file,
        JSON.stringify({ ...seeded, permissions, simulator: { ...seeded.simulator, permissionSource: source } }),
      );
      const runtime = await start({ stateFile: file });
      await runtime.choose('configured');
      assert.deepEqual(runtime.inForce(), source === 'combined' ? BOTH : EXPORT, source);
    }
  },
);

test(
  'a state with no copy of the export says so with `configured`, and a reset copies the export',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const { start, stateFile, seeded } = await fixture(t);
    const NONE = /^No table permission is in force: .*only in the export: Read items, Write items.*reset the state\.$/;
    // A state that holds no copy: the copies were deleted, or an earlier build applied a preset with an empty list.
    const file = stateFile();
    const made = await start({
      stateFile: file,
      initial: { ...seeded, permissions: [], simulator: { ...seeded.simulator, permissionSource: 'exported' } },
    });
    assert.deepEqual(made.inForce(), EXPORT);
    await made.app.close();
    const runtime = await start({ stateFile: file });
    await runtime.choose('configured');
    assert.deepEqual(runtime.inForce(), []);
    assert.equal(runtime.findings().length, 1);
    assert.match(runtime.findings()[0], NONE);
    await runtime.admin('POST', '/reset');
    await runtime.choose('configured');
    assert.deepEqual(runtime.inForce(), EXPORT);
    assert.deepEqual(runtime.findings(), []);
    // Copies that a person deleted stay deleted over another grant source.
    for (const id of [guid(80), guid(81)]) await runtime.admin('DELETE', `/permissions/${id}`);
    await runtime.choose('exported');
    assert.deepEqual(runtime.inForce(), EXPORT);
    await runtime.choose('configured');
    assert.deepEqual(runtime.inForce(), []);
    assert.match(runtime.findings()[0], NONE);
  },
);
