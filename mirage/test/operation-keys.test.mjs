// @test-kind contract: every place that takes operation settings refuses a wrong key or mode alike, naming the place, the key and what is valid (mirage/docs/operations.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { resolveCatalogueSettings } from '../lib/config-keys.mjs';
import { validateOperationOverrides } from '../lib/operation-catalogue.mjs';
import { resolveProjectConfig } from '../lib/project-config.mjs';
import { activeFlow, contoso, operationFixture } from './fixtures/operation-defaults.mjs';

const KEY = 'flow:11111111-1111-4111-8111-111111111111';
const PREFIXES = 'must start with cloud-flow:, plugin-step: or server-logic: and name one.';
const wrongKey = { [KEY]: { mode: 'disabled' } };
const wrongMode = { [activeFlow]: { mode: 'disable' } };
const worker = (operations) => ({ name: 'worker', command: ['node', 'worker.mjs'], port: 0, operations });
const where = { configDir: path.resolve('/contoso'), sourceRoot: path.resolve('/contoso') };

const CATALOGUE = {
  profile: [(operations) => ({ profiles: { team: { operations } } }), /profiles\.team\.operations\./],
  'inherited profile': [
    (operations) => ({ profiles: { base: { operations }, team: { extends: 'base' } } }),
    /profiles\.\w+\.operations\./,
  ],
  group: [(operations) => ({ operationGroups: { quiet: { operations } } }), /operationGroups\.quiet\.operations\./],
  setting: [(operations) => ({ operations }), /operations\./],
  companion: [
    (operations) => ({ profiles: { team: { companionServices: [worker(operations)] } } }),
    /profiles\.team\.companionServices\[0\]\.operations\./,
  ],
};
for (const [name, [settings, place]] of Object.entries(CATALOGUE))
  test(`the configuration refuses a wrong operation key and mode of a ${name}`, () => {
    for (const [operations, key, reason] of [
      [wrongKey, KEY, PREFIXES],
      [wrongMode, activeFlow, 'Operation mode must be placeholder, mock, exported, handler, disabled or clr.'],
    ])
      assert.throws(
        () => resolveCatalogueSettings(settings(operations), where),
        ({ message }) => {
          assert.match(message, place);
          assert.ok(message.includes(key) && message.includes(reason), message);
          return true;
        },
      );
  });

test('a project file refuses the wrong key of its companion service', async () => {
  const file = path.resolve('/contoso/mirage.project.yml');
  const project = { version: 2, runtime: { kind: 'dataverse-api' }, companionServices: [worker(wrongKey)] };
  await assert.rejects(resolveProjectConfig(project, file, { checkSources: false }), {
    message: new RegExp(String.raw`companionServices\[0\]\.operations\.${KEY} must start with cloud-flow:`),
  });
});

test('profile keys are read in any letter case and with braces', () => {
  const [kind, id] = activeFlow.split(':');
  const written = `${kind}:{${id.toUpperCase()}}`;
  const { profiles } = resolveCatalogueSettings(
    { profiles: { team: { operations: { [written]: { mode: 'disabled' } } } } },
    where,
  );
  assert.deepEqual(profiles.team.operations, { [activeFlow]: { mode: 'disabled' } });
});

test('a direct call names the key', () => {
  assert.throws(() => validateOperationOverrides(wrongKey), {
    message: `Invalid operation key '${KEY}': it ${PREFIXES}`,
  });
});

test('the administration names a wrong key on every route, for one operation and for several', async (t) => {
  const { start } = await operationFixture(t);
  const app = await start({ packs: [contoso()] });
  for (const [path, method, body, status] of [
    ['/config', 'PATCH', { operations: wrongKey }, 400],
    ['/operations', 'PATCH', { operations: wrongKey }, 404],
    [`/operations/${encodeURIComponent(KEY)}`, 'PATCH', wrongKey[KEY], 404],
    [`/operations/${encodeURIComponent(KEY)}`, 'DELETE', undefined, 404],
  ]) {
    const { status: answered, value } = await app.call(path, method, body);
    assert.deepEqual([answered, value.error.message], [status, `Invalid operation key '${KEY}': it ${PREFIXES}`]);
  }
});

test('runtime options and packs name the setting and the key', async (t) => {
  const { root, start } = await operationFixture(t);
  const startupProfile = { name: 'team', datasets: [], companionServices: [], operations: wrongKey };
  const refused = (place) => (error) => {
    assert.ok(error.message.includes(place) && error.message.includes(KEY), error.message);
    assert.match(error.message, /cloud-flow:, plugin-step: or server-logic:/);
    return true;
  };
  await assert.rejects(start({ packs: [contoso()], startupProfile }), refused('Startup profile team: operations'));
  await assert.rejects(start({ packs: [contoso()], operations: wrongKey }), refused('operations'));
  await assert.rejects(start({ packs: [contoso({ operationDefaults: wrongKey })] }), refused('operationDefaults'));
  await assert.rejects(
    createSimulator({ runtime: { kind: 'dataverse-api' }, projectRoot: root, operations: wrongKey }),
    refused('operations'),
  );
});
