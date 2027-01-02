// @test-kind contract: Doctor and mirage inspect name the .NET SDK of a configuration that needs one, and say nothing otherwise (docs/lense.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from '../lense/config.mjs';
import { mirageReadiness } from '../lense/mirage-readiness.mjs';
import { findDotnetSdk } from '../mirage/api.mjs';
import { dotnetSdkReadiness } from '../mirage/lib/dotnet-sdk-readiness.mjs';
import { sourceFixture } from '../mirage/test/fixtures/source-site.mjs';
import { withoutToolkitEnvironment } from './fixture.mjs';
import { hostedCli } from './helpers/cli-host.mjs';
import { contosoCatalogue } from './helpers/small-portal.mjs';

const MISSING = { ok: false, minimumMajor: 10, version: null, command: null, root: null, reason: 'None was found.' };
const FOUND = { ok: true, minimumMajor: 10, version: '10.0.100', command: '/sdk/dotnet', root: '/sdk' };
const builds = { pluginAssemblyBuilds: '/builds', pluginAssemblySources: { folders: ['/src'] } };
const scripts = { connectorScripts: [{ connector: 'x_sample', sha256: 'a'.repeat(64) }] };
const dotnetBuilds = { dotnetBuilds: { orders: {} } };

test('only the settings that build or run .NET code ask for the SDK', async () => {
  const asked = [];
  const find = async () => {
    asked.push('find');
    return FOUND;
  };
  const neededBy = async (catalogue, project = null) =>
    (await dotnetSdkReadiness({ project, catalogue }, { find }))?.neededBy ?? null;
  const none = { dotnetBuilds: {}, connectorScripts: [], pluginAssemblyBuilds: '/builds' };
  assert.deepEqual([await neededBy(none), await neededBy({}), await neededBy(null)], [null, null, null]);
  assert.deepEqual(asked, [], 'nothing is looked up');
  assert.deepEqual(await neededBy({ ...builds, ...scripts }), ['pluginAssemblySources', 'connectorScripts']);
  assert.deepEqual(await neededBy({}, dotnetBuilds), ['dotnetBuilds']);
  assert.deepEqual(await dotnetSdkReadiness({ catalogue: dotnetBuilds }, { find }), {
    ...FOUND,
    neededBy: ['dotnetBuilds'],
  });
});

test('an older SDK on PATH is enough for connector scripts, and not for the builds', async () => {
  const answer = (catalogue, version) =>
    dotnetSdkReadiness({ catalogue }, { find: async () => MISSING, onPath: async () => version });
  assert.deepEqual(await answer(scripts, '8.0.100'), {
    ok: true,
    minimumMajor: 10,
    version: '8.0.100',
    command: 'dotnet',
    root: null,
    neededBy: ['connectorScripts'],
  });
  assert.deepEqual(await answer({ ...scripts, ...dotnetBuilds }, '8.0.100'), {
    ...MISSING,
    neededBy: ['dotnetBuilds'],
  });
  assert.deepEqual(await answer(scripts, null), { ...MISSING, neededBy: ['connectorScripts'] });
});

async function site(t, mirage) {
  withoutToolkitEnvironment(t);
  const { root } = await sourceFixture(t, {
    prefix: 'paqvilo-sdk-readiness-',
    files: {
      'portal/website.yml': 'adx_name: Contoso\nadx_websiteid: 11111111-1111-4111-8111-111111111111\n',
      'portal/web-pages/home/Home.webpage.yml':
        'adx_name: Home\nadx_partialurl: /\nadx_webpageid: 22222222-2222-4222-8222-222222222222\n',
      'services/Orders/Orders.csproj': '<Project Sdk="Microsoft.NET.Sdk" />',
      'paqvilo.config.yml': JSON.stringify(contosoCatalogue({ port: 0, ...mirage })),
    },
  });
  return root;
}
const configured = { dotnetBuilds: { orders: { project: 'Orders/Orders.csproj', root: './services' } } };

test('readiness warns with what to do when a configured build has no SDK', async (t) => {
  const root = await site(t, configured);
  const cfg = await loadConfig({ config: path.join(root, 'paqvilo.config.yml'), site: 'contoso' }, {});
  const readiness = (found) =>
    mirageReadiness(cfg, { sdkReadiness: (settings) => dotnetSdkReadiness(settings, { find: async () => found }) });
  const missing = await readiness(MISSING);
  assert.deepEqual(missing.dotnetSdk, { ...MISSING, neededBy: ['dotnetBuilds'] });
  assert.ok(missing.warnings.includes('None was found. Needed by: dotnetBuilds.'), missing.warnings.join('\n'));
  const found = await readiness(FOUND);
  assert.equal(found.dotnetSdk.version, '10.0.100');
  assert.ok(!found.warnings.some((message) => message.includes('dotnetBuilds')));
});

test('doctor and inspect answer as findDotnetSdk does, and a site without .NET code has no entry', async (t) => {
  const expected = { ...(await findDotnetSdk()), neededBy: ['dotnetBuilds'] };
  const root = await site(t, configured);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PAQVILO_')));
  const run = async (...args) => {
    const { stdout, stderr } = await hostedCli([...args, '--site', 'contoso'], { cwd: root, env, signal: t.signal });
    return stdout || stderr;
  };
  const doctor = async () => JSON.parse(await run('lense', 'doctor', '--json')).reports[0].mirage;
  assert.deepEqual((await doctor()).dotnetSdk, expected);
  const text = await run('lense', 'doctor');
  assert.match(text, expected.ok ? /\.NET SDK: \d+\.\d+\.\d+\S* \(/ : /\.NET SDK: not found, needed by dotnetBuilds/);
  const inspect = async () => JSON.parse(await run('mirage', 'inspect', '--json'));
  assert.deepEqual((await inspect()).dotnetSdk, expected);
  await fs.writeFile(path.join(root, 'paqvilo.config.yml'), JSON.stringify(contosoCatalogue({ port: 0 })));
  assert.equal(Object.hasOwn(await doctor(), 'dotnetSdk'), false);
  assert.equal(Object.hasOwn(await inspect(), 'dotnetSdk'), false);
  assert.doesNotMatch(await run('lense', 'doctor'), /\.NET SDK/);
});
