// @test-kind contract: shared startup applies each website's profile to one organization and owns all companion processes.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sharedStartupSettings } from '../mirage/lib/shared-organization.mjs';
import { ownedClose } from '../mirage/testing/owned-fixture.mjs';
import { createSimulator } from '../mirage/api.mjs';
import { parseSetting } from '../mirage/lib/config-keys.mjs';
import { companionOrigin, workspace } from './mirage-stop-workspace.mjs';
import { readStateFile } from '../mirage/lib/state-storage.mjs';

const pack = `
import fs from 'node:fs';
export default {
  id: 'samples', name: 'Samples', description: 'Invented slices', matches: () => true, presets: () => ({override:{name:'Override',tables:{contact:[]},permissions:[]}}),
  profiles:{common:{},one:{},two:{}},
  async dataset({profile}) {
    fs.appendFileSync(new URL('./calls.txt',import.meta.url),profile+'\\n');
    const contactid = '11111111-1111-4111-8111-11111111111'+['common','one','two'].indexOf(profile);
    return {tables:{contact:[{contactid,fullname:profile}]}};
  },
};`;

const child = `
import http from 'node:http';
import fs from 'node:fs';
const {PORT, MIRAGE_COMPANION_ORIGIN, MIRAGE_PORTAL_ORIGIN, MIRAGE_ORIGIN, MIRAGE_AUTHORITY_URL,
  MIRAGE_DATAVERSE_ORIGIN, MIRAGE_CSRF, SITE, SELF} = process.env;
const admin = await (await fetch(MIRAGE_ORIGIN+'/_sim/api/state')).json();
const info = {portal:MIRAGE_PORTAL_ORIGIN, admin:MIRAGE_ORIGIN, csrfMatches:Boolean(MIRAGE_CSRF && admin.csrf===MIRAGE_CSRF),
  self:SELF, origin:MIRAGE_COMPANION_ORIGIN, authority:MIRAGE_AUTHORITY_URL, dataverse:MIRAGE_DATAVERSE_ORIGIN};
http.createServer((request,response) => response.end(JSON.stringify(info)))
  .listen(Number(PORT),'127.0.0.1',()=>fs.writeFileSync(SITE+'.txt',PORT));`;

function site(name, source) {
  const billing = {
    datasets: ['common', name === 'two' ? name : { id: name, pack: 'samples' }],
    startPath: '/' + name + '/',
    companionServices: [
      {
        name: 'worker',
        command: [process.execPath, 'service.mjs'],
        port: 0,
        env: { SITE: name, SELF: '${worker.origin}' },
      },
    ],
  };
  return {
    source,
    mirage: { port: 0, profiles: { billing } },
    environments: { dev: 'https://' + name + '.example.invalid' },
  };
}

async function setup(t) {
  const { directory, defaults, start, run } = await workspace(t);
  const config = path.join(directory, 'group.json');
  const catalogue = {
    sourceRoot: defaults,
    organizations: {
      local: {
        portals: ['one', 'two'],
        stateFile: '.paqvilo/org/state.json',
        solutionRoots: ['./solution'],
        dataPacks: ['./pack.mjs'],
        dataverse: { enabled: true, port: 0 },
      },
    },
    sites: {
      one: site('one', 'portal'),
      two: site('two', fileURLToPath(new URL('../test-browser/fixtures/enhanced/', import.meta.url))),
    },
  };
  await fs.mkdir(path.join(defaults, 'solution/Other'), { recursive: true });
  await fs.writeFile(
    path.join(defaults, 'solution/Other/Solution.xml'),
    '<ImportExportXml><SolutionManifest><UniqueName>SharedFixture</UniqueName></SolutionManifest></ImportExportXml>',
  );
  await fs.writeFile(config, JSON.stringify(catalogue));
  await fs.writeFile(path.join(directory, 'pack.mjs'), pack);
  await fs.writeFile(path.join(directory, 'service.mjs'), child);
  const command = async (action, ...args) => {
    const result = await run(['mirage', action, '--config', config, '--json', ...args]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  return { directory, defaults, config, catalogue, start, run, command };
}

test('a default companion of a sibling affects reuse even when the starting site has none', async (t) => {
  const { directory, config, catalogue, start, run, command } = await setup(t);
  const other = catalogue.sites.two.mirage;
  other.companionServices = other.profiles.billing.companionServices;
  await fs.writeFile(config, JSON.stringify(catalogue));
  const args = ['--config', config, '--site', 'one', '--portals', 'selected'];
  const launched = await start(args);
  const origin = await companionOrigin(directory, 'two');
  const status = await command('status');
  const sibling = status.sessions.find((entry) => entry.site === 'two');
  assert.equal(sibling.runtime.startupPreset.companionServices, 'ready');
  assert.equal((await (await fetch(origin)).json()).portal, sibling.url);
  assert.equal((await start(args)).pid, launched.pid);
  const restart = async () => {
    const setup = await (await fetch(new URL('/_setup/api/status', launched.adminUrl))).json();
    const status = await (await fetch(new URL('/_sim/api/status', launched.adminUrl))).json();
    return [setup.runtime.restartRequired, status.running.configuration.changed];
  };
  assert.deepEqual(await restart(), [false, false]);
  other.companionServices[0].env.OTHER = 'updated';
  await fs.writeFile(config, JSON.stringify(catalogue));
  assert.deepEqual(await restart(), [true, true]);
  const stale = await run(['mirage', 'start', ...args, '--json']);
  assert.notEqual(stale.status, 0);
  assert.match(stale.stdout + stale.stderr, /with different settings/);
  await command('stop', '--site', 'one');
  await assert.rejects(fetch(origin));
});

test('a changed platform fact or setting of a sibling affects reuse without a startup profile', async (t) => {
  const { config, catalogue, start, run, command } = await setup(t);
  for (const { mirage } of Object.values(catalogue.sites)) delete mirage.profiles;
  const sibling = catalogue.sites.two.mirage;
  const write = (settings) => {
    catalogue.sites.two.mirage = { ...sibling, ...settings };
    return fs.writeFile(config, JSON.stringify(catalogue));
  };
  const args = ['--config', config, '--site', 'one', '--portals', 'selected'];
  const observed = { loginPath: '/SignIn', evidence: 'first' };
  await write({ bootstrapVersion: 3, observed });
  const launched = await start(args);
  for (const settings of [
    { bootstrapVersion: 5, observed },
    { bootstrapVersion: 3, observed: { loginPath: '/Account/Login' } },
  ]) {
    await write(settings);
    const stale = await run(['mirage', 'start', ...args, '--json']);
    assert.notEqual(stale.status, 0, JSON.stringify(settings));
    assert.match(stale.stdout + stale.stderr, /with different settings/);
  }
  // An evidence text changes nothing that runs.
  await write({ bootstrapVersion: 3, observed: { ...observed, evidence: 'second' } });
  const reused = await start(args);
  assert.deepEqual([reused.started, reused.pid], [false, launched.pid]);
  await command('stop', '--site', 'one');
});

test('the same startup profile selects sibling slices and services, including a restart through the other portal', async (t) => {
  const { directory, config, catalogue, start, run, command } = await setup(t);
  catalogue.organizations.local.dataverse.enabled = false;
  const siblingProfile = catalogue.sites.two.mirage.profiles.billing;
  siblingProfile.dataverse = { enabled: true, port: 0 };
  siblingProfile.environmentVariables = { sample_Group: 'shared' };
  const variable = path.join(catalogue.sourceRoot, 'solution', 'environmentvariabledefinitions', 'sample_Group');
  await fs.mkdir(variable, { recursive: true });
  await fs.writeFile(
    path.join(variable, 'environmentvariabledefinition.xml'),
    '<environmentvariabledefinition schemaname="sample_Group"><type>100000000</type></environmentvariabledefinition>',
  );
  await fs.writeFile(config, JSON.stringify(catalogue));
  let stateFile;
  for (const first of ['one', 'two']) {
    const second = first === 'one' ? 'two' : 'one';
    const args = ['--config', config, '--site', first, '--profile', 'billing', '--portals', 'selected'];
    const launched = await start(args);
    stateFile ??= launched.stateFile;
    assert.equal(launched.stateFile, stateFile);
    const status = await command('status');
    assert.equal(status.sessions.length, 2);
    const services = [];
    for (const entry of status.sessions) {
      const receipt = entry.runtime.startupPreset;
      assert.equal(receipt.profile, 'billing', entry.site);
      const setup = await (await fetch(new URL('/_setup/api/status', entry.adminUrl))).json();
      assert.match(setup.runtime.restartCommand, /--profile billing --portals selected/);
      assert.deepEqual(receipt.datasets, ['common', entry.site]);
      const expected = entry.site === 'one' ? ['common', 'one'] : ['two'];
      assert.deepEqual(receipt.appliedDatasets, first === 'one' ? expected : []);
      assert.equal(receipt.startPath, '/' + entry.site + '/');
      assert.equal(receipt.companionServices, 'ready');
      assert.equal(receipt.organizationCompanions, 'ready');
      const origin = await companionOrigin(directory, entry.site);
      const info = await (await fetch(origin)).json();
      assert.equal(info.self, origin);
      assert.equal(info.origin, origin);
      assert.equal(info.portal, entry.url);
      assert.equal(info.admin, new URL(entry.adminUrl).origin);
      assert.equal(info.csrfMatches, true);
      assert.equal(info.dataverse, entry.runtime.links.dataverseApi);
      assert.ok(info.authority);
      const environment = await (await fetch(entry.url + '/_sim/api/environment')).json();
      assert.equal(
        environment.environmentVariables.definitions.find((item) => item.schemaName === 'sample_Group').effectiveValue,
        'shared',
      );
      services.push(info);
    }
    assert.notEqual(services[0].self, services[1].self);
    assert.equal(services[0].authority, services[1].authority);
    assert.equal(services[0].dataverse, services[1].dataverse);
    const reused = await start(args);
    assert.equal(reused.started, false);
    assert.equal(reused.pid, launched.pid);
    const sibling = await start(['--config', config, '--site', second, '--profile', 'billing']);
    assert.equal(sibling.started, false);
    assert.equal(sibling.pid, launched.pid);
    assert.equal(sibling.url, status.sessions.find((entry) => entry.site === second).url);
    assert.equal(sibling.runtime.startupPreset.startPath, '/' + second + '/');
    if (first === 'one') {
      const changed = structuredClone(catalogue);
      changed.sites.two.mirage.profiles.billing.companionServices[0].env.OTHER = 'updated';
      await fs.writeFile(config, JSON.stringify(changed));
      const stale = await run(['mirage', 'start', ...args, '--json']);
      assert.notEqual(stale.status, 0);
      assert.match(stale.stdout + stale.stderr, /with different settings/);
      await fs.writeFile(config, JSON.stringify(catalogue));
    }
    const stopped = await command('stop', '--site', second);
    assert.deepEqual(
      stopped.stopped.map((s) => s.pid),
      [launched.pid],
    );
    for (const { self } of services) await assert.rejects(fetch(self));
    const state = await readStateFile(stateFile);
    assert.deepEqual(state.provenance.datasetSlices, ['common', 'one', 'two']);
    assert.deepEqual(
      state.tables.contact
        .filter((row) => row.contactid.startsWith('11111111-1111-4111-8111-11111111111'))
        .map((row) => row.fullname),
      ['common', 'one', 'two'],
    );
    assert.equal(await fs.readFile(path.join(directory, 'calls.txt'), 'utf8'), 'common\none\ntwo\n');
  }
});

test('a sibling override failure stops the entire service group and releases the shared state', async (t) => {
  const { directory, config, catalogue, start, run, command } = await setup(t);
  const conflicting = structuredClone(catalogue);
  const target = ['--config', config, '--site', 'one', '--profile', 'billing'];
  const incomplete = structuredClone(catalogue);
  incomplete.sites.two.mirage.profiles.billing.datasets.push({ id: 'broken', pack: 'unregistered' });
  await fs.writeFile(config, JSON.stringify(incomplete));
  const missing = await run(['mirage', 'start', ...target, '--json']);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stdout + missing.stderr, /names the data pack 'unregistered', which is not registered/);
  const stateFile = path.join(directory, '.paqvilo/org/state.json');
  await assert.rejects(fs.stat(stateFile), { code: 'ENOENT' }, 'the failed start leaves no state');
  for (const name of ['one', 'two']) {
    const from = name === 'one' ? 'https://SAMPLE.example.invalid:443/' : 'https://sample.example.invalid/';
    conflicting.sites[name].mirage.profiles.billing.companionServices[0].rewriteFrom = [from];
    catalogue.sites[name].mirage.profiles.billing.companionServices[0].pluginOutbound = {
      rewrites: [{ from, to: 'http://127.0.0.1:49100/' }],
    };
  }
  await fs.writeFile(config, JSON.stringify(conflicting));
  const conflict = await run(['mirage', 'start', ...target, '--json']);
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stdout + conflict.stderr, /Conflicting companion rewrites/);
  for (const name of ['one', 'two'])
    await assert.rejects(fs.access(path.join(directory, name + '.txt')), { code: 'ENOENT' });
  const broken = structuredClone(catalogue);
  broken.sites.two.mirage.profiles.billing.companionServices[0].environmentVariables = { sample_Missing: '${origin}' };
  await fs.writeFile(config, JSON.stringify(broken));
  const failed = await run(['mirage', 'start', ...target, '--json']);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stdout + failed.stderr, /Environment variable definition not found/);
  for (const name of ['one', 'two']) {
    const url = await companionOrigin(directory, name);
    await assert.rejects(fetch(url), /fetch failed/);
  }
  await fs.writeFile(config, JSON.stringify(catalogue));
  const { portals } = await start([...target, '--portals', 'all']);
  assert.deepEqual(
    portals.map((entry) => entry.startupPreset.datasets),
    [
      ['common', 'one'],
      ['common', 'two'],
    ],
  );
  assert.ok(portals.every((entry) => entry.startupPreset.companionServices === 'ready'));
  const state = await (await fetch(portals[1].url + '/_sim/api/state?summary=1')).json();
  assert.deepEqual(state.config.pluginOutbound.rewrites, [
    { from: 'https://sample.example.invalid/', to: 'http://127.0.0.1:49100/' },
  ]);
  await command('stop');
  assert.deepEqual((await readStateFile(stateFile)).provenance.datasetSlices, ['common', 'one', 'two']);
  // A failed start leaves no state, so each of the four starts builds the rows again.
  const built = await fs.readFile(path.join(directory, 'calls.txt'), 'utf8');
  assert.equal(built, 'common\none\ntwo\n'.repeat(4));
});

test('closing a sibling handle closes the group and its sibling-only companion', async (t) => {
  const { directory, defaults, catalogue } = await setup(t);
  const two = catalogue.sites.two;
  const { billing } = parseSetting('profiles', two.mirage.profiles, { base: directory });
  const owner = ownedClose(
    t,
    await createSimulator({
      sourceDir: path.join(defaults, 'portal'),
      projectRoot: directory,
      solutionRoots: [path.join(defaults, 'solution')],
      dataPacks: [{ module: path.join(directory, 'pack.mjs') }],
      port: 0,
      watch: false,
      startupProfile: { name: 'billing', datasets: ['common'] },
      additionalPortals: [{ sourceDir: two.source, startupProfile: { ...billing, datasets: ['common', 'two'] } }],
    }),
  );
  const [member] = owner.additionalPortals;
  const url = await companionOrigin(directory, 'two');
  assert.equal((await (await fetch(url)).json()).portal, member.url);
  const status = async (site) => (await (await fetch(site.url + '/_sim/api/status')).json()).startupPreset;
  assert.equal((await status(owner)).companionServices, undefined);
  assert.equal((await status(owner)).organizationCompanions, 'ready');
  assert.deepEqual((await status(member)).appliedDatasets, ['two']);
  await member.close();
  for (const origin of [url, member.url, owner.url]) await assert.rejects(fetch(origin), /fetch failed/);
});

test('shared profiles agree on one base before the explicit preset override is applied', async (t) => {
  const { config, catalogue, start, run, command } = await setup(t);
  for (const entry of Object.values(catalogue.sites)) {
    entry.mirage.profiles.billing = { preset: 'baseline', datasets: ['common'] };
  }
  catalogue.sites.two.mirage.profiles.billing.preset = 'incompatible';
  await fs.writeFile(config, JSON.stringify(catalogue));
  const args = ['--config', config, '--site', 'one', '--profile', 'billing'];
  const conflict = await run(['mirage', 'start', ...args, '--json']);
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stdout + conflict.stderr, /same base preset/);
  catalogue.sites.two.mirage.profiles.billing.preset = 'baseline';
  catalogue.sites.one.mirage.profiles.billing.dataverse = { enabled: false };
  catalogue.sites.two.mirage.profiles.billing.dataverse = { enabled: true };
  await fs.writeFile(config, JSON.stringify(catalogue));
  const result = await start([...args, '--preset', 'override', '--dataverse-port', '0']);
  assert.ok(result.runtime.links.dataverseApi);
  assert.equal(result.runtime.startupPreset.name, 'override');
  assert.equal(result.runtime.startupPreset.applied, true);
  await command('stop');
  assert.deepEqual((await readStateFile(result.stateFile)).provenance.datasetSlices, ['common']);
});

test('shared profiles reject incompatible organization settings and combine distinct operation defaults', () => {
  const primary = {
    startupProfile: {
      operations: { alpha: { mode: 'disabled' } },
      environmentVariables: { sample_Env: 'one' },
      dataverse: { enabled: false },
    },
  };
  const sibling = { startupProfile: { operations: { beta: { mode: 'disabled' } } } };
  assert.deepEqual(sharedStartupSettings(primary, [sibling]).operations, {
    alpha: { mode: 'disabled' },
    beta: { mode: 'disabled' },
  });
  for (const startupProfile of [
    { operations: { alpha: { mode: 'mock' } } },
    { environmentVariables: { sample_env: 'two' } },
    { dataverse: { enabled: true } },
  ])
    assert.throws(
      () => sharedStartupSettings(primary, [{ startupProfile }]),
      /Conflicting shared startup profile setting/,
    );
});
