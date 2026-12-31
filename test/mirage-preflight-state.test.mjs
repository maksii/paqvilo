// @test-kind contract: preflight compares the state file that a start of the same selection uses, --site given or not (mirage/docs/data-packs.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { smallPortal } from './helpers/small-portal.mjs';
import { ownStartedRuntimes } from './helpers/mirage-runtimes.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';
import { readStateFile } from '../mirage/lib/state-storage.mjs';

const environments = { local: 'http://127.0.0.1:8787' };
const site = (mirage = {}) => ({ source: 'portal', environments, mirage: { port: 0, ...mirage } });
const pack = (version) => `export default {
  id: 'contoso', name: 'Contoso', description: 'Invented', matches: () => true,
  presets: () => ({ base: { name: 'Base', description: 'Rules',
    mappings: { x_item: { idColumn: 'x_itemid', entitySet: 'x_items' } }, tables: { x_item: [] } } }),
  datasets: { items: () => ({ provenance: { version: ${version} }, tables: { x_item: [{ x_itemid: 'v${version}' }] } }) },
};`;

test('preflight reads the state file of the site it selected', { timeout: SCENARIO_HANG_GUARD_MS }, async (t) => {
  // Each preflight here ends at the state it cannot read and is read by its message: it runs in the CLI host of this
  // file (helpers/cli-host.mjs). The tests below start and stop runtimes, with processes of their own.
  const {
    directory,
    file,
    write,
    hosted: run,
  } = smallPortal(t, {
    catalogue: {
      defaultSite: 'partner',
      organizations: { shared: { portals: ['member'] } },
      sites: {
        contoso: site(),
        partner: site(),
        member: site(),
        standalone: { mirage: { runtime: { kind: 'dataverse-api' } } },
      },
    },
  });
  write('first.yml', { sites: { contoso: site(), partner: site() } });
  write('shared.yml', { organizations: { shared: { portals: ['member'] } }, sites: { member: site() } });
  write('project.yml', {
    version: 2,
    stateFile: '.paqvilo/simulator/given/state.json',
    portals: [{ id: 'main', path: './portal' }],
  });
  // A state that cannot be read ends preflight, which names the file.
  const reads = async (state, ...args) => {
    const broken = write(path.join('.paqvilo/simulator', state), '{broken');
    const result = await run('mirage', 'preflight', ...args);
    fs.rmSync(broken);
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
    assert.ok(result.stderr.includes(path.normalize(state)), `${args.join(' ')}: ${result.stderr}`);
  };
  await reads('partner/state.json');
  await reads('partner/state.json', '--config', 'paqvilo.config.yml');
  await reads('contoso/state.json', '--config', 'first.yml');
  await reads('contoso/state.json', '--site', 'contoso');
  await reads('organizations/shared/state.json', '--site', 'member');
  await reads('organizations/shared/state.json', '--config', 'shared.yml');
  await reads('given/state.json', '--project', 'project.yml');
  await reads('default/state.json', '--source', 'portal');
  write('.env', 'PAQVILO_SITE=contoso\n');
  await reads('contoso/state.json');
  assert.ok(!fs.existsSync(file('.paqvilo/simulator/partner/state.json')), `no state is written in ${directory}`);
});

test(
  'preflight without --state or --site reports the dataset drift that a start warns about',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const profiles = { review: { preset: 'base', datasets: [{ id: 'items', pack: 'contoso' }] } };
    const { directory, write, run } = smallPortal(t, {
      catalogue: { sites: { contoso: site({ dataPacks: ['./pack.mjs'], profiles }) } },
    });
    ownStartedRuntimes(t, [], { ownershipFile: path.join(directory, '.paqvilo/mirage/sessions.json') });
    write('pack.mjs', pack(1));
    const started = await run('mirage', 'start', '--profile', 'review', '--json');
    assert.equal(started.status, 0, started.stdout + started.stderr);
    assert.equal((await run('mirage', 'stop')).status, 0);
    const { stateFile } = JSON.parse(started.stdout);
    const before = fs.readFileSync(stateFile, 'utf8');
    write('pack.mjs', pack(2));
    for (const selection of [[], ['--site', 'contoso'], ['--config', 'paqvilo.config.yml']]) {
      const { status, stdout, stderr } = await run('mirage', 'preflight', '--profile', 'review', ...selection);
      assert.equal(status, 0, stdout + stderr);
      assert.match(stdout, /DATASET_DRIFT - Dataset 'items' .*stored version 1, current version 2/);
    }
    assert.equal(fs.readFileSync(stateFile, 'utf8'), before, 'preflight never writes the state');
    // A stored rule that the pack no longer supplies stops the start, so preflight blocks.
    const state = await readStateFile(stateFile);
    state.plugins = [{ id: 'gone', entity: 'x_item', operations: ['create'], set: { name: { op: 'contosoGone' } } }];
    fs.writeFileSync(stateFile, JSON.stringify(state));
    const refused = await run('mirage', 'preflight', '--profile', 'review');
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stdout, /BLOCKING unsupported state:pack-rules/);
  },
);

test(
  'preflight and start name the preset whose version differs, until it is applied again',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const { directory, write, run } = smallPortal(t, {
      catalogue: { sites: { contoso: site({ dataPacks: ['./pack.mjs'], preset: 'base', presetMode: 'bootstrap' }) } },
    });
    ownStartedRuntimes(t, [], { ownershipFile: path.join(directory, '.paqvilo/mirage/sessions.json') });
    const versioned = (version) => pack(1).replace("name: 'Base',", `name: 'Base', version: '${version}',`);
    const drift = async (...args) => {
      const { status, stdout, stderr } = await run('mirage', 'preflight', '--json', ...args);
      assert.equal(status, 0, stdout + stderr);
      return JSON.parse(stdout).diagnostics.filter(({ code }) => code === 'PRESET_DRIFT');
    };
    const start = async (...args) => {
      const started = await run('mirage', 'start', ...args);
      assert.equal(started.status, 0, started.stdout + started.stderr);
      assert.equal((await run('mirage', 'stop')).status, 0);
      return started.stdout + started.stderr;
    };
    write('pack.mjs', versioned(1));
    await start();
    assert.deepEqual(await drift(), []);
    write('pack.mjs', versioned(2));
    const [finding, ...others] = await drift();
    assert.equal(others.length, 0);
    assert.deepEqual([finding.preset, finding.stored, finding.current], ['base', '1', '2']);
    assert.match(await start(), /preset 'base' of data pack 'contoso' changed .*stored version 1, current version 2/);
    assert.doesNotMatch(await start('--preset', 'base', '--preset-mode', 'always'), /changed since it was applied/);
    assert.deepEqual(await drift(), []);
  },
);

test('a --state file that is no state is refused and kept', { timeout: SCENARIO_HANG_GUARD_MS }, async (t) => {
  const { write, run } = smallPortal(t, { catalogue: { sites: { contoso: site() } } });
  for (const text of ['[]\n', '{ "name": "contoso", "version": "1.0.0" }\n']) {
    const file = write('settings.json', text);
    for (const command of ['preflight', 'start']) {
      const { status, stdout, stderr } = await run('mirage', command, '--state', 'settings.json');
      assert.notEqual(status, 0, `${command}: ${stdout}`);
      assert.match(stdout + stderr, /settings\.json is not a Mirage state/, command);
      assert.equal(fs.readFileSync(file, 'utf8'), text, command);
    }
  }
});
