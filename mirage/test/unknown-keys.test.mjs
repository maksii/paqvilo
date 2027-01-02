// @test-kind contract: the refusal of an unknown key names the accepted keys, ending in "; expected a, b" (mirage/docs/data-packs.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadCatalogue } from '../../lense/config.mjs';
import { checkProject } from '../../lense/project-check.mjs';
import { codeAppSettings } from '../lib/code-app-settings.mjs';
import { connectionSettings } from '../lib/connection-settings.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { observedFirewall } from '../lib/edge-access.mjs';
import { identityProviderSettings } from '../lib/identity-provider-settings.mjs';
import { messagingSettings } from '../lib/messaging-settings.mjs';
import { validateOperationOverrides } from '../lib/operation-catalogue.mjs';
import { validatePackDataFiles } from '../lib/pack-data-files.mjs';
import { validatePlatformOverrides } from '../lib/platform-setting-definitions.mjs';
import { validatePortalOverrides } from '../lib/portal-overrides.mjs';
import { loadProjectConfig, observedConfig } from '../lib/project-config.mjs';
import { compileFormattedTimeZone } from '../lib/formatted-time-zone.mjs';
import { validateRichTextConfiguration } from '../lib/richtext-config.mjs';
import { webApiReaderTemplateKey } from '../lib/webapi-error-templates.mjs';
import { runtimeSettings } from '../lib/runtime-config.mjs';
import { secretSettings } from '../lib/secret-settings.mjs';
import { storageSettings } from '../lib/storage-settings.mjs';
import { traceSettings } from '../lib/trace-settings.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { personaFixture } from './fixtures/persona-catalog.mjs';

async function catalogue(t, mirage) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-unknown-keys-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const sites = { contoso: { source: 'portal', environments: { dev: 'https://contoso.example.test' }, mirage } };
  await fs.writeFile(path.join(root, 'paqvilo.config.yml'), JSON.stringify({ sites }));
  return root;
}

test('a catalogue names the accepted keys below providers and in a profile', async (t) => {
  const topic = { subscriptions: { west: { filters: [{ subject: 'orders' }] } } };
  const cases = [
    [{ azureEndpoints: { blob: true } }, /providers\.azureEndpoints key 'blob'; expected key, storage, serviceBus$/],
    [{ azure: true }, /Unknown setting \S+\.providers\.azure; expected (?=.*azureEndpoints)(?=.*messaging)[\w, ]+$/],
    [
      { messaging: { local: { kind: 'local-queue', topics: { events: topic } } } },
      /subscriptions\.west\.filters\[0\] key 'subject'; expected [\w, ]+$/,
    ],
  ];
  for (const [providers, message] of cases) {
    const root = await catalogue(t, { profiles: { team: { providers } } });
    assert.throws(() => loadCatalogue({ config: path.join(root, 'paqvilo.config.yml') }, {}), { message });
  }
});

test('the project check still finds the field of a refused setting', async (t) => {
  const root = await catalogue(t, { porf: 4100 });
  const [problem] = checkProject(root, { config: path.join(root, 'paqvilo.config.yml'), processEnv: {} }).todo.filter(
    (entry) => entry.kind === 'schema',
  );
  assert.match(problem.text, /Unknown setting sites\.contoso\.mirage\.porf; expected /);
  assert.equal(problem.line, 1);
});

test('each settings contract names what it accepts where it refuses a key', () => {
  const x_key = { x_key: 1 };
  const cases = [
    [() => runtimeSettings(x_key), 'kind, defaultApp'],
    [() => traceSettings(x_key), 'level, '],
    [() => dataverseSettings(x_key), 'enabled, '],
    [() => identityProviderSettings(x_key), 'newUser, presentation, '],
    [() => secretSettings({ 'contoso/key': x_key }), 'source, '],
    [() => storageSettings({ storage: { local: x_key } }), 'kind, '],
    [() => messagingSettings({ local: { kind: 'local-queue', ...x_key } }), 'kind, '],
    [() => connectionSettings({ contoso: x_key }), 'connector, provider, principal, settings'],
    [() => connectionSettings({ contoso: { settings: x_key } }), 'rewrites, auth, parameters'],
    [() => codeAppSettings([{ name: 'contoso', ...x_key }]), 'name, dir, localAppUrl, config, devServer'],
    [() => observedFirewall({ ...x_key, customRules: [] }, 'observed.firewall'), 'mode, customRules, addressFacts'],
    [() => observedConfig({ evidence: 'recorded for Contoso', ...x_key }), 'loginPath, '],
  ];
  for (const [refused, expected] of cases)
    assert.throws(refused, (error) => {
      assert.match(error.message, /x_key/);
      assert.ok(error.message.includes(`; expected ${expected}`), error.message);
      return true;
    });
});

test('a combined refusal of a configuration names the accepted keys', () => {
  const x_key = { x_key: 1 };
  const observed = (entry) => () => observedConfig({ evidence: 'recorded for Contoso', ...entry });
  const id = '11111111-1111-4111-8111-111111111111';
  const cases = [
    [observed({ webApiFetchXmlTransport: x_key }), 'encoding, maxHeaderXmlBytes, maxUrlXmlBytes, maxConstructed'],
    [observed({ tablePermissionGrantOrder: x_key }), 'normalizedGraphHash, tables'],
    [observed({ sdkMessages: { [id]: x_key } }), 'name, availability, filterAvailability'],
    [observed({ pluginSources: { 'Contoso.Plugin': x_key } }), 'path, root'],
    [observed({ canvasDisplay: { contoso: x_key } }), 'designWidth, '],
    [() => compileFormattedTimeZone(x_key), 'evidence, rules'],
    [() => validateRichTextConfiguration(JSON.stringify(x_key)), 'defaultSupportedProps'],
    [() => validatePortalOverrides({ roles: { contoso: x_key } }), 'name, authenticatedUsersRole, '],
    [() => validatePackDataFiles([{ file: 'x.json', tables: { x_table: x_key } }]), 'path, idColumn'],
    [() => webApiReaderTemplateKey({ kind: 'count-select', ...x_key }), 'kind'],
    [
      () =>
        validateOperationOverrides({
          'cloud-flow:contoso': { mode: 'exported', steps: { Act: { mode: 'mock', ...x_key } } },
        }),
      'mode, status, outputs',
    ],
    [
      () => validateOperationOverrides({ 'plugin-step:contoso': { mode: 'mock', body: x_key } }),
      'target, targets, query, collection, entityResult, error',
    ],
    [() => validateOperationOverrides({ 'plugin-step:contoso': { mode: 'mock', body: { error: x_key } } }), 'message'],
  ];
  for (const [refused, expected] of cases)
    assert.throws(refused, (error) => {
      assert.ok(error.message.includes(`; expected ${expected}`), error.message);
      return true;
    });
});

test('an unknown platform setting names the closest ones and where all are listed', () => {
  assert.throws(() => validatePlatformOverrides({ QueryLinkEntityLimt: 1 }), {
    message:
      'Unknown platform setting: QueryLinkEntityLimt; close matches: QueryLinkEntityLimit. ' +
      'GET /_sim/api/platform-settings and schemas/catalogue.schema.json (platform) list all of them.',
  });
  assert.throws(() => validatePlatformOverrides({ x_contoso: 1 }), {
    message: /^Unknown platform setting: x_contoso\. GET /,
  });
});

test('the administration names the accepted keys of what it refuses', async (t) => {
  const { app, call } = await personaFixture(t);
  const refused = async (route, method, body, message) => {
    const { response, value } = await call(route, method, body);
    assert.ok(response.status >= 400, route);
    assert.match(value.error.message, message);
  };
  await refused('/scenarios', 'POST', { x_key: 1 }, /^Unknown scenario field: x_key; expected id, name, /);
  await refused('/config', 'PATCH', { x_key: 1 }, /^Unknown configuration field: x_key; expected mode, pageMode, /);
  await refused('/personas/launch', 'POST', { x_key: 1 }, /; expected personaKey, scenario, instanceKey, returnUrl\.$/);
  await refused('/platform-settings/FetchLinkDept', 'DELETE', undefined, /close matches: FetchLinkDepth\. GET /);
  assert.ok(app.url);
});

test('the warning of an unknown project key names the keys its version reads', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-unknown-keys-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const file = path.join(root, 'mirage.project.yml');
  const portals = [{ id: 'web', source: 'portal' }];
  await fs.writeFile(file, JSON.stringify({ version: 1, portals, port: 8791 }));
  const project = await loadProjectConfig(file, { checkSources: false });
  const [warning] = project.diagnostics;
  assert.match(warning.message, /^Unknown project configuration key 'port' is ignored; expected .*portals.*\.$/);
  assert.doesNotMatch(warning.message.split('; expected ')[1], /\bport\b|stateFile|browser/);
});

test('observed under an environment names the deployment profile key to write', async (t) => {
  const environments = (entry) => ({ dev: { url: 'https://contoso.example.test', ...entry } });
  const cases = [
    [
      { mirage: { observed: {} } },
      /environments\.dev\.mirage\.observed: .*sites\.contoso\.mirage\.observed\.profiles\.<deployment profile> and name that profile in sites\.contoso\.environments\.dev\.deploymentProfile$/,
    ],
    [
      { deploymentProfile: 'staging', observed: {} },
      /environments\.dev\.observed: .*sites\.contoso\.mirage\.observed\.profiles\.staging$/,
    ],
  ];
  for (const [entry, message] of cases) {
    const root = await catalogue(t, {});
    await fs.writeFile(
      path.join(root, 'paqvilo.config.yml'),
      JSON.stringify({ sites: { contoso: { source: 'portal', environments: environments(entry) } } }),
    );
    assert.throws(() => loadCatalogue({ config: path.join(root, 'paqvilo.config.yml') }, {}), { message });
  }
});
