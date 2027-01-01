// @test-kind contract: `dataverse.languagePacks` is the Mirage setting that names the installed language packs of the simulated organization (language packs cannot be installed through the API); the language messages read it beside what the state holds
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimulator } from '../server.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { clientCredentialsCall } from './support/web-api.mjs';

const APP = '11111111-2222-4333-8444-555555555556';
const SECRET_VARIABLE = 'PAQVILO_TEST_LANGUAGE_PACKS_SECRET';

async function organization(t, settings = {}) {
  process.env[SECRET_VARIABLE] = 'invented';
  const simulator = await createSimulator({
    port: 0,
    watch: false,
    runtime: { kind: 'dataverse-api' },
    dataverse: {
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
      ...settings,
    },
  });
  ownedFixture(t).add(() => simulator.close());
  const send = await clientCredentialsCall(simulator.dataverse, APP, 'invented');
  const installed = async () => {
    const answer = await send('GET', 'RetrieveInstalledLanguagePacks()');
    assert.equal(answer.status, 200, await answer.clone().text());
    return (await answer.json()).RetrieveInstalledLanguagePacks;
  };
  return { simulator, send, installed };
}

test('dataverse.languagePacks installs language packs beside the base language, and ProvisionLanguage accepts them', async (t) => {
  const { simulator, send, installed } = await organization(t, { languagePacks: [1036, 1031] });
  assert.deepEqual(await installed(), [1033, 1036, 1031]);
  const available = await send('GET', 'RetrieveAvailableLanguages()');
  assert.deepEqual((await available.json()).LocaleIds, [1033, 1036, 1031]);
  const provisioned = await send('POST', 'ProvisionLanguage', { Language: 1036 });
  assert.equal(provisioned.status, 204, await provisioned.text());
  const refused = await send('POST', 'ProvisionLanguage', { Language: 1040 });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /The language pack 1040 is not installed\./);
  // The setting still counts once the state holds the languages of the organization.
  assert.deepEqual(simulator.store.state.dataverse.languages.provisioned, [1036]);
  assert.deepEqual(await installed(), [1033, 1036, 1031]);
  const second = await send('POST', 'ProvisionLanguage', { Language: 1031 });
  assert.equal(second.status, 204, await second.text());
});

test('without dataverse.languagePacks only the base language is installed', async (t) => {
  const { send, installed } = await organization(t);
  assert.deepEqual(await installed(), [1033]);
  const refused = await send('POST', 'ProvisionLanguage', { Language: 1036 });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /The language pack 1036 is not installed\./);
});

test('a language pack that the state holds as installed stays installed beside the setting', async (t) => {
  const { simulator, installed } = await organization(t, { languagePacks: [1036] });
  await simulator.store.transact(() => {
    simulator.store.state.dataverse.languages = { installed: [1033, 1043], provisioned: [], deprovisioned: [] };
  });
  assert.deepEqual(await installed(), [1033, 1036, 1043]);
});

test('dataverse.languagePacks is an array of different language codes', () => {
  assert.deepEqual(dataverseSettings({ languagePacks: [1036] }).languagePacks, [1036]);
  assert.deepEqual(dataverseSettings({ languagePacks: [] }).languagePacks, []);
  // Present only when configured.
  assert.equal(Object.hasOwn(dataverseSettings({}), 'languagePacks'), false);
  assert.throws(() => dataverseSettings({ languagePacks: 1036 }), /dataverse\.languagePacks must be an array/);
  assert.throws(
    () => dataverseSettings({ languagePacks: ['1036'] }),
    /dataverse\.languagePacks\[0\] must be an integer from 1 to 65535/,
  );
  assert.throws(
    () => dataverseSettings({ languagePacks: [1036, 0] }),
    /dataverse\.languagePacks\[1\] must be an integer from 1 to 65535/,
  );
  assert.throws(
    () => dataverseSettings({ languagePacks: [1036, 1036] }),
    /dataverse\.languagePacks must not repeat a language code/,
  );
});
