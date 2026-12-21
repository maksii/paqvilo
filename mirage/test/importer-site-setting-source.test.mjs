// @test-kind contract: the adx_ alias follows the enhanced site setting source choices in Mirage.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { importPortal } from '../lib/importer.mjs';
import { bindPortalEnvironment } from '../lib/portal-overrides.mjs';
import { createSecretResolver } from '../lib/secret-resolver.mjs';
import { solutionSeedRows } from '../lib/solution-data.mjs';
import { runExportedServerLogic } from '../lib/exported-operations.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

test('a site setting with a lookup and no source keeps its static value', async (t) => {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'site-setting-source-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'website.yml'), 'adx_websiteid: site\nadx_name: Source default');
  await fs.writeFile(
    path.join(dir, 'sitesetting.yml'),
    [
      '- adx_sitesettingid: s1',
      '  adx_name: Api/NoSource',
      '  adx_value: static-value',
      '  adx_environmentvariable: def-url',
      '- adx_sitesettingid: s2',
      '  adx_name: Api/Bound',
      '  adx_value: static-value',
      '  adx_environmentvariable: def-url',
      '  adx_source: 1',
    ].join('\n'),
  );
  const portal = await importPortal(dir);
  assert.deepEqual(portal.settingEnvironmentVariables, { 'Api/Bound': 'def-url' });
  assert.equal(portal.settings['Api/NoSource'], 'static-value');
});

// @test-kind compatibility+security: Microsoft Learn mspp_sitesetting source and envvar_schema, Power Pages environment variables for site settings. Only a permitted portal principal resolves a bound secret.
test('enhanced site settings bind Solution variables by schema when the original lookup is absent or local IDs differ', async (t) => {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'site-setting-schema-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'website.yml'), 'mspp_websiteid: site\nmspp_name: Enhanced settings');
  await fs.writeFile(
    path.join(dir, 'sitesetting.yml'),
    `
- mspp_sitesettingid: s1
  mspp_name: Api/Key
  mspp_value: stale
  mspp_environmentvariable: 77777777-7777-4777-8777-777777777700
  mspp_envvar_schema: Fx_Key
  mspp_source: 1
- mspp_sitesettingid: s2
  mspp_name: Api/Url
  mspp_envvar_schema: fx_Url
  mspp_source: 1
- mspp_sitesettingid: s3
  mspp_name: Api/Static
  mspp_value: static
  mspp_envvar_schema: fx_key
  mspp_source: 0
- mspp_sitesettingid: s4
  mspp_name: Api/Data
  mspp_value: stale
  mspp_envvar_schema: fx_Data
  mspp_source: 1
`,
  );
  const source = await importPortal(dir);
  const state = {
    tables: solutionSeedRows({
      environmentVariables: [
        { schemaName: 'fx_Key', type: 100000005, defaultValue: 'https://fx-vault.vault.azure.net/secrets/key' },
        { schemaName: 'fx_Url', type: 100000000, defaultValue: 'https://default.example.test' },
        { schemaName: 'fx_Data', type: 100000004, value: 'data-source' },
      ],
    }),
  };
  const principalId = '77777777-7777-4777-8777-777777777777';
  const resolver = createSecretResolver({
    secrets: { 'fx-vault/key': { variable: 'FX_KEY', allow: [principalId] } },
    env: { FX_KEY: 'invented' },
  });
  const diagnostics = [];
  const portal = await bindPortalEnvironment(source, state, {
    resolver,
    principalId,
    diagnostic: (d) => diagnostics.push(d),
  });
  assert.deepEqual(portal.secretSettingNames, ['Api/Key']);
  assert.deepEqual(portal.settings, {
    'Api/Key': 'invented',
    'Api/Url': 'https://default.example.test',
    'Api/Static': 'static',
  });
  assert.deepEqual(
    diagnostics.map((d) => d.code),
    ['SITE_SETTING_ENVIRONMENT_VARIABLE_UNSUPPORTED'],
  );
  const file = path.join(dir, 'logic.js');
  await fs.writeFile(
    file,
    "function get() {return [Server.SiteSetting.Get('Api/Key') === 'invented', Server.EnvironmentVariable.get('fx_Key')];}",
  );
  const result = await runExportedServerLogic({
    record: { name: 'check', file: await fs.realpath(file) },
    portal,
    store: { state },
    method: 'GET',
  });
  assert.deepEqual(JSON.parse(result), [true, null]);
  const denied = await bindPortalEnvironment(source, state, { resolver });
  assert.equal(Object.hasOwn(denied.settings, 'Api/Key'), false);
});
