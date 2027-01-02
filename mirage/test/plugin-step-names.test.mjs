// @test-kind contract: a configuration names a registered plug-in step by type, message and table instead of its GUID, a name of several steps is refused, and inspect reports the rule switches that the step modes already imply (mirage/docs/operations.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runMirageCommand } from '../cli-command.mjs';
import { parseSetting, resolveCatalogueSettings } from '../lib/config-keys.mjs';
import { stepNameOf, withStepKeys } from '../lib/plugin-step-names.mjs';
import { STEP, contoso, linkedRule, operationFixture, step } from './fixtures/operation-defaults.mjs';

const NAME = 'Contoso.Orders.Stamp/Create/x_order';
const named = `plugin-step:${NAME}`;
const TWIN = 'd6200000-0000-4000-8000-000000000033';
const placeholder = { mode: 'placeholder' },
  disabled = { mode: 'disabled' },
  mock = { mode: 'mock' };
const profile = (settings) => ({ name: 'work', datasets: [], companionServices: [], ...settings });

/** Registers the step of the fixture a second time, in another stage. */
async function addTwin(root) {
  const folder = path.join(root, 'solution/SdkMessageProcessingSteps');
  const text = await fs.readFile(path.join(folder, `${STEP}.xml`), 'utf8');
  await fs.writeFile(
    path.join(folder, `${TWIN}.xml`),
    text.replaceAll(STEP, TWIN).replace('Stamp order', 'Stamp order again').replace('<Stage>20<', '<Stage>40<'),
  );
}
const ambiguous = new RegExp(`means 2 registered plug-in steps: .*${STEP} \\(Stamp order, stage 20\\).*${TWIN}`);

test('the name of a step is its class, message and table', () => {
  const registered = { typeName: 'Contoso.A, Contoso, Version=1.0.0.0', message: 'Create', entity: 'x_order' };
  assert.equal(stepNameOf(registered), 'Contoso.A/Create/x_order');
  assert.equal(stepNameOf({ ...registered, entity: null }), 'Contoso.A/Create/none');
  assert.equal(stepNameOf({ ...registered, typeName: null }), null);
  const steps = [{ ...registered, id: STEP }];
  const refused = [];
  assert.deepEqual(withStepKeys({ 'plugin-step:contoso.a/create/X_ORDER': mock }, steps), { [step]: mock });
  assert.deepEqual(withStepKeys({ 'plugin-step:Contoso.B/Create/x_order': mock }, steps), {
    'plugin-step:Contoso.B/Create/x_order': mock,
  });
  withStepKeys({ 'plugin-step:Contoso.A/Create/x_order': mock, [step]: disabled }, steps, (key) => refused.push(key));
  assert.deepEqual(refused, ['plugin-step:Contoso.A/Create/x_order']);
});

test('the setting, a pack, a profile and the administration routes take the name', async (t) => {
  const { start } = await operationFixture(t);
  const bySetting = await start({
    packs: [contoso()],
    operations: parseSetting('operations', { [named]: placeholder }),
  });
  assert.equal(await bySetting.mode(step), 'placeholder');
  assert.equal((await bySetting.order()).note, 'from the linked rule');
  const item = async () => (await bySetting.call('/operations')).value.items.find(({ key }) => key === step);
  assert.deepEqual([(await item()).namedKey, (await item()).configurationSource], [named, 'site']);
  // A choice is stored under the id, however the request names the step.
  assert.equal((await bySetting.call('/operations/' + encodeURIComponent(named), 'PATCH', disabled)).status, 200);
  assert.deepEqual(bySetting.store.state.simulator.operations, { [step]: disabled });
  const bulk = await bySetting.call('/operations', 'PATCH', { operations: { [named]: mock } });
  assert.deepEqual(bulk.value.applied, [{ key: step, mode: 'mock' }]);
  assert.equal((await bySetting.call('/operations/' + encodeURIComponent(named), 'DELETE')).status, 200);
  assert.equal(await bySetting.mode(step), 'placeholder');
  await bySetting.close();

  // The sources of a mode keep their order, whichever way each of them names the step.
  const packs = [contoso({ operationDefaults: { [named]: disabled } })];
  const byPack = await start({ packs });
  assert.equal(await byPack.mode(step), 'disabled');
  await byPack.close();
  const byProfile = await start({
    packs,
    operations: { [step]: placeholder },
    startupProfile: profile({ operations: { [named.toLowerCase()]: mock } }),
  });
  assert.equal(await byProfile.mode(step), 'mock');
});

test('a rule names the step it models, and an unknown name in a rule or a profile is reported', async (t) => {
  const { start } = await operationFixture(t);
  const preset = (pluginSteps) => ({
    packs: [contoso({ presets: () => ({ orders: { name: 'Orders', plugins: [{ ...linkedRule, pluginSteps }] } }) })],
    preset: 'orders',
  });
  const app = await start({ ...preset([NAME]), operations: { [step]: mock } });
  assert.equal(app.store.state.plugins[0].pluginSteps[0], NAME);
  assert.equal((await app.order()).note, null, 'the rule stands aside while the step runs');
  await app.call('/operations/' + encodeURIComponent(step), 'PATCH', placeholder);
  assert.equal((await app.order()).note, 'from the linked rule');
  await app.close();

  const typo = await start(preset(['Contoso.Orders.Stmp/Create/x_order']));
  const { diagnostics } = (await typo.call('/diagnostics')).value;
  assert.match(diagnostics.find(({ code }) => code === 'PLUGIN_RULE_STEP_UNKNOWN').message, /stamp-order .*Stmp/);
  await typo.close();
  await assert.rejects(
    start({ packs: [contoso()], startupProfile: profile({ operations: { [`${named}x`]: mock } }) }),
    /operations names an unknown operation/,
  );
});

test('a companion service names a step, and a whole configuration takes the keys alone', async (t) => {
  const { root, start } = await operationFixture(t);
  await fs.writeFile(
    path.join(root, 'service.mjs'),
    "import http from 'node:http'; http.createServer((_req, res) => res.end('ok')).listen(process.env.PORT, '127.0.0.1');",
  );
  const worker = {
    name: 'worker',
    command: [process.execPath, 'service.mjs'],
    port: 0,
    operations: { [named]: disabled },
  };
  const { profiles } = resolveCatalogueSettings(
    { profiles: { work: { companionServices: [worker] } } },
    { configDir: root, sourceRoot: root },
  );
  const app = await start({ packs: [contoso()], startupProfile: profiles.work, operations: { [step]: placeholder } });
  assert.equal(await app.mode(step), 'disabled');
  await app.close();
  const plain = await start({ packs: [contoso()] });
  const refused = await plain.call('/config', 'PATCH', { operations: { [named]: disabled } });
  assert.equal(refused.status, 400);
  assert.match(JSON.stringify(refused.value), new RegExp(`Use the key ${step}`));
});

test('a name of several steps is refused wherever it is used, with the candidates', async (t) => {
  const { root, start } = await operationFixture(t);
  await addTwin(root);
  const packs = [contoso()];
  const rule = { ...linkedRule, pluginSteps: [NAME] };
  for (const options of [
    { packs, operations: { [named]: placeholder } },
    { packs: [contoso({ operationDefaults: { [named]: placeholder } })] },
    { packs, startupProfile: profile({ operations: { [named]: placeholder } }) },
    { packs: [contoso({ presets: () => ({ orders: { name: 'Orders', plugins: [rule] } }) })], preset: 'orders' },
  ])
    await assert.rejects(start(options), ambiguous);
  const app = await start({ packs, operations: { [step]: placeholder } });
  const answer = await app.call('/operations/' + encodeURIComponent(named), 'PATCH', disabled);
  assert.equal(answer.status, 409);
  assert.match(JSON.stringify(answer.value), ambiguous);
});

test('inspect reports the rule switches that the step modes imply, and only those', async (t) => {
  const { root } = await operationFixture(t);
  const rules = [
    linkedRule,
    { ...linkedRule, id: 'by-name', pluginSteps: [NAME] },
    { id: 'plain', entity: 'x_order', operations: ['create'], set: { x_note: 'plain' } },
  ];
  await fs.writeFile(
    path.join(root, 'pack.mjs'),
    `export default { id: 'contoso-rules', name: 'Contoso', description: 'Invented', matches: () => true,
      presets: () => ({ orders: { name: 'Orders', plugins: ${JSON.stringify(rules)} } }) };`,
  );
  const off = { 'stamp-order': false, 'by-name': false, plain: false };
  const findings = async (profiles) => {
    const settings = {
      solutionRoots: ['solution'],
      dataPacks: [{ id: 'contoso-rules', module: './pack.mjs' }],
      preset: 'orders',
      operationGroups: { quiet: { operations: { [named]: mock }, pluginRules: off } },
      profiles,
    };
    const site = { source: 'portal', environments: { dev: 'https://contoso.example.invalid' }, mirage: settings };
    const config = path.join(root, 'paqvilo.config.yml');
    // JSON is YAML.
    await fs.writeFile(config, JSON.stringify({ sites: { contoso: site } }));
    let text = '';
    const stdout = { write: (chunk) => (text += chunk) };
    await runMirageCommand(['inspect', '--config', config, '--site', 'contoso', '--json'], { stdout, stderr: stdout });
    return JSON.parse(text).diagnostics.filter(
      ({ code, message }) => code === 'SETTING_WITHOUT_EFFECT' && message.startsWith('pluginRules'),
    );
  };
  const [found, ...others] = await findings({ a: { operationGroups: ['quiet'] }, b: { operationGroups: ['quiet'] } });
  assert.deepEqual(others, []);
  assert.deepEqual(found.settings, [
    { setting: 'pluginRules.stamp-order', places: ['startup profile a', 'startup profile b'] },
    { setting: 'pluginRules.by-name', places: ['startup profile a', 'startup profile b'] },
  ]);
  // The group still needs the entries when they matter in one of its profiles.
  const needed = {
    a: { operationGroups: ['quiet'] },
    b: { operationGroups: ['quiet'], operations: { [named]: placeholder } },
  };
  assert.deepEqual(await findings(needed), []);
});
