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
import { observedConfig } from '../lib/project-config.mjs';
import { runtimeSettings } from '../lib/runtime-config.mjs';
import { secretSettings } from '../lib/secret-settings.mjs';
import { storageSettings } from '../lib/storage-settings.mjs';
import { traceSettings } from '../lib/trace-settings.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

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
    [() => connectionSettings({ contoso: x_key }), 'connector, provider, principal, evidence, settings'],
    [() => connectionSettings({ contoso: { settings: x_key } }), 'rewrites, auth, parameters'],
    [() => codeAppSettings([{ name: 'contoso', ...x_key }]), 'name, dir, localAppUrl, config, devServer'],
    [() => observedFirewall({ ...x_key, customRules: [] }, 'observed.firewall'), 'mode, customRules, addressFacts'],
    [() => observedConfig({ evidence: 'recorded for Contoso', ...x_key }), 'evidence, loginPath, '],
  ];
  for (const [refused, expected] of cases)
    assert.throws(refused, (error) => {
      assert.match(error.message, /x_key/);
      assert.ok(error.message.includes(`; expected ${expected}`), error.message);
      return true;
    });
});
