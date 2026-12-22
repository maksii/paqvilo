// @test-kind contract: preflight compares the state file that a start of the same selection uses, --site given or not (mirage/docs/data-packs.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { smallPortal } from './helpers/small-portal.mjs';
import { ownStartedRuntimes } from './helpers/mirage-runtimes.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';

const environments = { local: 'http://127.0.0.1:8787' };
const site = (mirage = {}) => ({ source: 'portal', environments, mirage: { port: 0, ...mirage } });
const pack = (version) => `export default {
  id: 'contoso', name: 'Contoso', description: 'Invented', matches: () => true,
  presets: () => ({ base: { name: 'Base', description: 'Rules',
    mappings: { x_item: { idColumn: 'x_itemid', entitySet: 'x_items' } }, tables: { x_item: [] } } }),
  datasets: { items: () => ({ provenance: { version: ${version} }, tables: { x_item: [{ x_itemid: 'v${version}' }] } }) },
};`;

test('preflight reads the state file of the site it selected', { timeout: SCENARIO_HANG_GUARD_MS }, async (t) => {
  const { directory, file, write, run } = smallPortal(t, {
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
    const state = JSON.parse(before);
    state.plugins = [{ id: 'gone', entity: 'x_item', operations: ['create'], set: { name: { op: 'contosoGone' } } }];
    fs.writeFileSync(stateFile, JSON.stringify(state));
    const refused = await run('mirage', 'preflight', '--profile', 'review');
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stdout, /BLOCKING unsupported state:pack-rules/);
  },
);
