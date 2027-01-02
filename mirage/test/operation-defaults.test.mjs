// @test-kind contract: packs and the operations setting give operations a default mode; a startup profile and then an administration choice win; named groups fill profiles and companion services (mirage/docs/operations.md, Default modes)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runtimeIdentity, runtimeOptions, resolveCatalogueSettings, parseSetting } from '../lib/config-keys.mjs';
import { resolveProjectConfig } from '../lib/project-config.mjs';
import { validatePackExports } from '../lib/pack-exports.mjs';
import { sharedStartupSettings } from '../lib/shared-organization.mjs';
import { preflight } from '../api.mjs';
import {
  DRAFT,
  STEP,
  activeFlow,
  contoso,
  draftFlow,
  enabled,
  linkedRule,
  operationFixture,
  otherFlow,
  step,
} from './fixtures/operation-defaults.mjs';

const placeholder = { mode: 'placeholder' },
  disabled = { mode: 'disabled' };
const defaults = { [draftFlow]: enabled, [step]: placeholder };
const profile = (settings) => ({ name: 'work', datasets: [], companionServices: [], ...settings });
const notesOf = async (app, code) =>
  (await app.call('/diagnostics')).value.diagnostics.filter((note) => note.code === code);
const item = async (app, key) => (await app.call('/operations')).value.items.find((entry) => entry.key === key);

for (const [name, options, source] of [
  ['pack', { packs: [contoso({ operationDefaults: defaults })] }, 'pack'],
  ['operations setting', { packs: [contoso()], operations: defaults }, 'site'],
])
  test(`without a profile the ${name} activates a Draft flow and leaves a step to its linked rule`, async (t) => {
    const { start } = await operationFixture(t);
    const app = await start(options);
    const flow = await item(app, draftFlow);
    assert.deepEqual([flow.mode, flow.configuration, flow.configurationSource], ['exported', enabled, source]);
    assert.equal(await app.mode(step), 'placeholder');
    const { note, logs } = await app.order();
    assert.equal(note, 'from the linked rule');
    assert.deepEqual(logs, ['Active', 'Draft']);
    // A default is no choice of the administrator: nothing is stored.
    assert.equal(app.store.state.simulator?.operations?.[draftFlow], undefined);
  });

test('the setting wins over the pack, the profile over the setting and an administration choice over all', async (t) => {
  const { root, start } = await operationFixture(t);
  const stateFile = path.join(root, 'state.json');
  const packs = [contoso({ operationDefaults: { [draftFlow]: enabled, [activeFlow]: disabled, [step]: disabled } })];
  const operations = { [activeFlow]: { mode: 'exported' }, [step]: placeholder };
  const startupProfile = profile({ operations: { [step]: { mode: 'mock' } } });
  const app = await start({ packs, operations, startupProfile, stateFile });
  const modes = async (runtime) => [
    await runtime.mode(draftFlow),
    await runtime.mode(activeFlow),
    await runtime.mode(step),
  ];
  assert.deepEqual(await modes(app), ['exported', 'exported', 'mock']);
  assert.equal((await item(app, step)).configurationSource, 'profile');
  for (const [key, body] of [
    [draftFlow, disabled],
    [step, disabled],
  ])
    assert.equal((await app.call('/operations/' + encodeURIComponent(key), 'PATCH', body)).status, 200);
  assert.deepEqual(await modes(app), ['disabled', 'exported', 'disabled']);
  assert.equal((await item(app, step)).configurationSource, undefined);
  assert.deepEqual((await app.order()).logs, ['Active']);
  await app.close();
  const again = await start({ packs, operations, startupProfile, stateFile, initial: undefined });
  assert.deepEqual(await modes(again), ['disabled', 'exported', 'disabled']);
  // Taking the choice back returns to the profile, then to the pack.
  for (const key of [draftFlow, step]) await again.call('/operations/' + encodeURIComponent(key), 'DELETE');
  assert.deepEqual(await modes(again), ['exported', 'exported', 'mock']);
});

test('a default for an unknown operation is a warning; one an operation cannot run is refused in the setting and ignored in a pack', async (t) => {
  const { start } = await operationFixture(t);
  const unknown = 'cloud-flow:d6200000-0000-4000-8000-0000000000ff';
  const app = await start({
    packs: [contoso({ operationDefaults: { [activeFlow]: { mode: 'handler' }, [unknown]: enabled } })],
    operations: { 'server-logic:contoso-missing': disabled },
  });
  assert.equal(await app.mode(activeFlow), 'exported');
  const [refused] = await notesOf(app, 'OPERATION_DEFAULT_UNAVAILABLE');
  assert.equal(refused.severity, 'warning');
  assert.match(refused.message, /from a data pack is not used: No trusted project handler/);
  assert.deepEqual((await notesOf(app, 'OPERATION_DEFAULT_UNKNOWN')).map((note) => note.operationKey).sort(), [
    unknown,
    'server-logic:contoso-missing',
  ]);
  await app.close();
  await assert.rejects(start({ packs: [contoso()], operations: { [activeFlow]: { mode: 'handler' } } }), (error) => {
    assert.match(error.message, new RegExp(`operations\\.${activeFlow}: No trusted project handler`));
    return true;
  });
});

test('operation keys of a pack and the setting are read without case and braces, and invalid entries are refused', () => {
  const spelled = `cloud-flow:{${DRAFT.toUpperCase()}}`;
  assert.deepEqual(Object.keys(parseSetting('operations', { [spelled]: enabled })), [draftFlow]);
  assert.deepEqual(validatePackExports(contoso({ operationDefaults: { [spelled]: enabled } })), []);
  assert.throws(() => parseSetting('operations', { [DRAFT]: enabled }), /operations\..* must start with cloud-flow:/);
  assert.throws(() => parseSetting('operations', { [draftFlow]: {} }), /\.mode is required/);
  assert.throws(
    () => validatePackExports(contoso({ operationDefaults: { [draftFlow]: 'exported' } })),
    /Data pack contoso: operationDefaults\.cloud-flow:.* must be a mapping/,
  );
});

test('a standalone organization uses the setting and the pack defaults the same way', async (t) => {
  const { start } = await operationFixture(t);
  const app = await start({
    runtime: { kind: 'dataverse-api' },
    dataverse: { enabled: true, port: 0 },
    sourceDir: undefined,
    packs: [contoso({ operationDefaults: { [draftFlow]: disabled, [step]: placeholder } })],
    operations: { [draftFlow]: enabled },
  });
  assert.deepEqual([await app.mode(draftFlow), await app.mode(step)], ['exported', 'placeholder']);
  const { note, logs } = await app.order();
  assert.equal(note, 'from the linked rule');
  assert.deepEqual(logs, ['Active', 'Draft']);
  await app.call('/operations/' + encodeURIComponent(draftFlow), 'PATCH', disabled);
  assert.equal(await app.mode(draftFlow), 'disabled');
});

for (const [host, options] of [
  ['portal', {}],
  ['standalone', { runtime: { kind: 'dataverse-api' }, dataverse: { enabled: true, port: 0 }, sourceDir: undefined }],
])
  test(`changing several operations of a ${host} runtime keeps the default modes of the others`, async (t) => {
    const { start } = await operationFixture(t);
    const app = await start({ ...options, packs: [contoso()], operations: defaults });
    const change = (operations) => app.call('/operations', 'PATCH', { operations });
    assert.equal((await change({ [activeFlow]: disabled })).status, 200);
    // `logs` names the flows of every order so far.
    const first = await app.order();
    assert.equal(first.note, 'from the linked rule');
    assert.deepEqual(first.logs, ['Draft'], 'only the changed flow stops');
    assert.equal((await change({ [activeFlow]: null, [draftFlow]: disabled })).status, 200);
    assert.deepEqual((await app.order()).logs, ['Active', 'Draft'], 'the active flow runs, the draft flow does not');
    assert.equal((await change({ [draftFlow]: null })).status, 200);
    assert.deepEqual(
      (await app.order()).logs,
      ['Active', 'Active', 'Draft', 'Draft'],
      'a reset returns to the default',
    );
  });

const clr = { mode: 'clr' },
  clrCase = { mode: 'placeholder', cases: [{ when: "x_name eq 'Order'", mode: 'clr' }] };
const assemblyFile = (root) => path.join(root, 'solution/PluginAssemblies/Contoso.Orders/Contoso.Orders.dll');
const preparationFailures = async (app) =>
  (await notesOf(app, 'PLUGIN_CLR_PREPARATION_FAILED')).map((note) => [note.stepId, note.message]);
// A trusted descriptor of the step whose assembly file does not exist, so preparing it fails.
const unreadable = (root) => ({
  trust: 'execute-local-assembly',
  root,
  assembly: 'Contoso.Missing.dll',
  typeName: 'Contoso.Orders.Stamp',
  sdkRoot: root,
  sdkAssembly: 'Contoso.Sdk.dll',
  cacheRoot: path.join(root, 'cache'),
  timeoutMs: 1000,
  context: { initiatingUserId: STEP, organizationId: STEP, businessUnitId: STEP },
  serviceProfile: { userId: STEP, evidence: 'Invented', grants: [] },
});

for (const [host, options] of [
  ['portal', {}],
  ['standalone', { runtime: { kind: 'dataverse-api' }, dataverse: { enabled: true, port: 0 }, sourceDir: undefined }],
]) {
  test(`a ${host} start reports no step of an uploaded assembly that a setting or a saved choice runs in clr`, async (t) => {
    const { root, start: startWith } = await operationFixture(t);
    const start = (settings) => startWith({ ...options, ...settings });
    const packs = [contoso()];
    for (const entry of [clr, clrCase]) {
      const app = await start({ packs, operations: { [step]: entry } });
      const { mode, clrAvailable } = await item(app, step);
      assert.deepEqual([mode, clrAvailable], [entry.mode, true]);
      assert.deepEqual(await preparationFailures(app), []);
      if (host === 'portal') {
        await app.reload();
        assert.deepEqual(await preparationFailures(app), [], 'after a reload of the sources');
      }
      await app.close();
    }
    const stateFile = path.join(root, 'state.json');
    const app = await start({ packs, stateFile });
    assert.equal((await app.call('/operations/' + encodeURIComponent(step), 'PATCH', clr)).status, 200);
    await app.close();
    const again = await start({ packs, stateFile, initial: undefined });
    assert.equal(await again.mode(step), 'clr');
    assert.deepEqual(await preparationFailures(again), [], 'on the kept state');
    await again.close();
    // The same choice without the assembly is reported, once.
    await fs.rm(assemblyFile(root));
    const without = await start({ packs, stateFile, initial: undefined });
    assert.equal((await item(without, step)).clrAvailable, false);
    assert.deepEqual(await preparationFailures(without), [[STEP, 'No exact trusted descriptor']]);
  });

  test(`a ${host} start names a clr step whose assembly is missing, and prepares a trusted descriptor once`, async (t) => {
    const { root, start: startWith } = await operationFixture(t);
    const start = (settings) => startWith({ ...options, ...settings });
    const described = await start({
      packs: [contoso({ pluginRuntimes: { [STEP]: unreadable(root) } })],
      operations: { [step]: clr },
    });
    const failures = await preparationFailures(described);
    assert.equal(failures.length, 1, 'the descriptor is used at the start, and tried once');
    assert.equal(failures[0][0], STEP);
    assert.doesNotMatch(failures[0][1], /No exact trusted descriptor/);
    await described.close();
    await fs.rm(assemblyFile(root));
    const refused = [clr, clrCase].map((entry) => ({ operations: { [step]: entry } }));
    if (host === 'portal') refused.push({ startupProfile: profile({ operations: { [step]: clr } }) });
    for (const settings of refused)
      await assert.rejects(start({ packs: [contoso()], ...settings }), {
        status: 409,
        message: /No explicitly trusted CLR descriptor/,
      });
    const app = await start({ packs: [contoso({ operationDefaults: { [step]: clr } })] });
    assert.equal(await app.mode(step), 'placeholder');
    assert.equal((await notesOf(app, 'OPERATION_DEFAULT_UNAVAILABLE')).length, 1);
  });
}

test('preflight reports the modes the runtime would start with', async (t) => {
  const { root } = await operationFixture(t);
  const report = await preflight({
    sourceDir: path.join(root, 'portal'),
    solutionRoots: [path.join(root, 'solution')],
    projectRoot: root,
    loadedPacks: [contoso({ operationDefaults: { [step]: placeholder } })],
    operations: { [activeFlow]: disabled },
    uploadedAssemblies: 'clr',
  });
  const mode = (key) => report.requirements.find((row) => row.id === key)?.resolution?.mode;
  assert.deepEqual([mode(step), mode(activeFlow)], ['placeholder', 'disabled']);
});

const where = { configDir: '/contoso', sourceRoot: '/contoso' };
const quiet = { operations: { [step]: placeholder }, pluginRules: { 'stamp-order': true, second: false } };
const resolved = (settings) => resolveCatalogueSettings(settings, where);

test('two profiles and a companion service that name one group get the same operations and rules', () => {
  const companion = { name: 'worker', command: ['node', 'worker.mjs'], port: 0, operationGroups: ['quiet'] };
  const { profiles } = resolved({
    operationGroups: { quiet, drafts: { operations: { [draftFlow]: enabled } } },
    profiles: {
      one: { operationGroups: ['quiet', 'drafts'] },
      two: { operationGroups: ['quiet', 'drafts'], companionServices: [companion] },
      // An own entry wins over the group.
      three: { extends: 'one', operations: { [step]: disabled }, pluginRules: { second: true } },
    },
  });
  assert.deepEqual(profiles.one.operations, { [step]: placeholder, [draftFlow]: enabled });
  assert.deepEqual(profiles.one.pluginRules, quiet.pluginRules);
  assert.deepEqual(profiles.two.operations, profiles.one.operations);
  assert.deepEqual(profiles.two.pluginRules, profiles.one.pluginRules);
  const [service] = profiles.two.companionServices;
  assert.deepEqual([service.operations, service.pluginRules], [quiet.operations, quiet.pluginRules]);
  assert.deepEqual(profiles.three.operations, { [step]: disabled, [draftFlow]: enabled });
  assert.deepEqual(profiles.three.pluginRules, { 'stamp-order': true, second: true });
});

test('a standalone project file gives its companion services the groups they name', async () => {
  const file = path.resolve('/contoso/mirage.project.yml');
  const project = (names) =>
    resolveProjectConfig(
      {
        version: 2,
        runtime: { kind: 'dataverse-api' },
        operations: { [draftFlow]: enabled },
        operationGroups: { quiet },
        companionServices: [{ name: 'worker', command: ['node', 'worker.mjs'], port: 0, operationGroups: names }],
      },
      file,
      { checkSources: false },
    );
  const settings = await project(['quiet']);
  const [service] = settings.companionServices;
  assert.deepEqual([service.operations, service.pluginRules], [quiet.operations, quiet.pluginRules]);
  assert.deepEqual(runtimeOptions({ project: settings }).operations, { [draftFlow]: enabled });
  await assert.rejects(project(['loud']), /project\.companionServices\[0\]\.operationGroups .*'loud'.*quiet/);
});

test('an unknown group, disagreeing groups and invalid groups are named', () => {
  const groups = { quiet, loud: { operations: { [step]: disabled } } };
  const one = (settings) => () => resolved({ operationGroups: groups, profiles: { one: settings } });
  assert.throws(one({ operationGroups: ['missing'] }), /profiles\.one\.operationGroups .*'missing'.*quiet, loud/);
  assert.throws(one({ operationGroups: ['quiet', 'loud'] }), /'quiet' and 'loud' set operations 'plugin-step:/);
  assert.doesNotThrow(one({ operationGroups: ['quiet', 'loud'], operations: { [step]: placeholder } }));
  assert.throws(one({ operationGroups: 'quiet' }), /must be a list/);
  assert.throws(() => resolved({ operationGroups: { quiet: { rules: {} } } }), /Unknown setting .*quiet\.rules/);
  assert.throws(
    () => resolved({ operationGroups: { quiet: { pluginRules: { second: 'off' } } } }),
    /must map rule IDs to booleans/,
  );
});

test('the setting is a createSimulator option and part of the runtime identity', () => {
  const options = (operations) => runtimeOptions({ catalogue: resolved({ operations }) });
  assert.deepEqual(options(defaults).operations, defaults);
  assert.notDeepEqual(runtimeIdentity(options(defaults)), runtimeIdentity(options({ [step]: disabled })));
});

test('sites of one organization share their settings and rule switches, and conflicting ones are refused', () => {
  const site = (operations, pluginRules) => ({ operations, startupProfile: { pluginRules } });
  const shared = sharedStartupSettings(site({ [step]: placeholder }, { second: false }), [
    site({ [draftFlow]: enabled, [step]: placeholder }, { 'stamp-order': true }),
  ]);
  assert.deepEqual(shared.operationSetting, defaults);
  assert.deepEqual(shared.pluginRules, { second: false, 'stamp-order': true });
  assert.throws(
    () => sharedStartupSettings(site({ [step]: placeholder }), [site({ [step]: disabled })]),
    /Conflicting shared setting operations\.plugin-step:/,
  );
  assert.throws(
    () => sharedStartupSettings(site({}, { second: false }), [site({}, { second: true })]),
    /Conflicting shared startup profile setting pluginRules\.second/,
  );
});

test('a profile switches rules without storing it, and an administration choice wins until it is undone', async (t) => {
  const { root, start } = await operationFixture(t);
  const stateFile = path.join(root, 'state.json');
  const packs = [contoso({ operationDefaults: { [step]: placeholder } })];
  const startupProfile = profile({ pluginRules: { second: false, 'stamp-order': false } });
  const app = await start({ packs, startupProfile, stateFile });
  assert.deepEqual((await app.call('/state?summary=1')).value.config.ruleSwitches, startupProfile.pluginRules);
  const plain = await app.order();
  assert.deepEqual([plain.name, plain.note], ['Order', null]);
  assert.equal(app.store.state.plugins.find((rule) => rule.id === 'second').enabled, undefined);
  const { value } = await app.call('/plugins', 'PATCH', { rules: { second: true } });
  await app.call('/plugins/stamp-order', 'PATCH', { enabled: true });
  const chosen = await app.order();
  assert.deepEqual([chosen.name, chosen.note], ['second rule', 'from the linked rule']);
  assert.equal((await app.call('/plugins', 'PATCH', { undo: value.batchId })).status, 200);
  assert.equal((await app.order()).name, 'Order');
  await app.close();
  const again = await start({ packs, startupProfile, stateFile, initial: undefined });
  const kept = await again.order();
  assert.deepEqual([kept.name, kept.note], ['Order', 'from the linked rule']);
  await again.close();
  // Another start without the profile finds the rules' own flags.
  const without = await start({ packs, stateFile, initial: undefined });
  assert.equal((await without.order()).name, 'second rule');
});

test('applying a preset with rules takes the administration choices for the replaced rules back', async (t) => {
  const { start } = await operationFixture(t);
  const app = await start({
    packs: [contoso({ presets: () => ({ rules: { name: 'Rules', plugins: [linkedRule] } }) })],
    startupProfile: profile({ pluginRules: { 'stamp-order': false } }),
    operations: { [step]: placeholder },
  });
  await app.call('/plugins/stamp-order', 'PATCH', { enabled: true });
  assert.equal((await app.order()).note, 'from the linked rule');
  assert.equal((await app.call('/presets/rules/apply', 'POST', {})).status, 200);
  assert.equal((await app.order()).note, null);
});

const service = `import http from 'node:http';
http.createServer((request, response) => response.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');`;

test('a companion service applies its group over the profile while it runs', async (t) => {
  const { root, start } = await operationFixture(t);
  await fs.writeFile(path.join(root, 'service.mjs'), service);
  const { profiles } = resolveCatalogueSettings(
    {
      operationGroups: { loud: { operations: { [activeFlow]: disabled }, pluginRules: { second: true } } },
      profiles: {
        work: {
          pluginRules: { second: false },
          companionServices: [
            { name: 'worker', command: [process.execPath, 'service.mjs'], port: 0, operationGroups: ['loud'] },
          ],
        },
      },
    },
    { configDir: root, sourceRoot: root },
  );
  const packs = [contoso({ operationDefaults: { [step]: placeholder, [activeFlow]: { mode: 'exported' } } })];
  const app = await start({ packs, startupProfile: profiles.work });
  assert.equal(await app.mode(activeFlow), 'disabled');
  assert.deepEqual((await app.call('/state?summary=1')).value.config.ruleSwitches, {});
  const { name, logs } = await app.order();
  assert.deepEqual([name, logs], ['second rule', []]);
});

test('sites of one organization run with the defaults and switches of all of them', async (t) => {
  const { root, start } = await operationFixture(t);
  const other = path.join(root, 'other');
  await fs.cp(path.join(root, 'portal'), other, { recursive: true });
  for (const file of ['website.yml', 'web-pages/home/Home.webpage.yml'].map((name) => path.join(other, name)))
    await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace(/1111|4444/g, '2222'));
  const app = await start({
    packs: [contoso({ operationDefaults: { [step]: placeholder } })],
    operations: { [activeFlow]: { mode: 'exported' }, 'server-logic:contoso-other': disabled },
    startupProfile: profile({}),
    additionalPortals: [
      {
        sourceDir: other,
        port: 0,
        operations: { [draftFlow]: enabled },
        startupProfile: profile({ operations: { [activeFlow]: disabled }, pluginRules: { second: false } }),
      },
    ],
  });
  assert.deepEqual(
    [await app.mode(draftFlow), await app.mode(activeFlow), await app.mode(step)],
    ['exported', 'disabled', 'placeholder'],
  );
  const { name, note, logs } = await app.order();
  assert.deepEqual([name, note, logs], ['Order', 'from the linked rule', ['Draft']]);
  // A server logic of the setting can belong to the other site.
  assert.deepEqual(await notesOf(app, 'OPERATION_DEFAULT_UNKNOWN'), []);
});

test('an unknown rule or operation of a group is named the same way for a profile and a companion service', async (t) => {
  const { root, start } = await operationFixture(t);
  await fs.writeFile(path.join(root, 'service.mjs'), service);
  const missing = activeFlow + 'f';
  const cases = [
    [
      { pluginRules: { 'stamp-orders': false } },
      "pluginRules names an unknown rule 'stamp-orders'. Close matches: stamp-order.",
    ],
    [
      { operations: { [missing]: disabled } },
      `operations names an unknown operation '${missing}'. Close matches: ${activeFlow}`,
    ],
  ];
  const named = { operationGroups: ['typo'] };
  const worker = { name: 'worker', command: [process.execPath, 'service.mjs'], port: 0, ...named };
  for (const [typo, message] of cases)
    for (const [settings, owner] of [
      [named, 'Startup profile work: '],
      [{ companionServices: [worker] }, 'Companion service worker: '],
    ]) {
      const { profiles } = resolveCatalogueSettings(
        { operationGroups: { typo }, profiles: { work: settings } },
        { configDir: root, sourceRoot: root },
      );
      await assert.rejects(start({ packs: [contoso()], startupProfile: profiles.work }), (error) => {
        assert.ok(error.message.includes(owner + message), error.message);
        return true;
      });
    }
});

// @test-kind contract+security: a flow whose identity names a user has that user's security roles only, and no fallback identity
test('a flow identity can name a user: the flow runs with the roles of that user and no other flow is bound', async (t) => {
  const { start } = await operationFixture(t);
  const user = (n, name, roles, extra) => ({
    objectId: `d6200000-0000-4000-8000-0000000001${n}`,
    domainname: `${name}@example.test`,
    fullname: name,
    roles,
    ...extra,
  });
  const users = [user('01', 'maker', ['System Administrator']), user('02', 'guest', [])];
  const run = async (objectId) => {
    const app = await start({
      packs: [contoso({ flowIdentities: { [activeFlow.split(':')[1]]: { objectId } } })],
      operations: { [step]: placeholder },
      dataverse: { enabled: true, port: 0, users },
    });
    const { logs } = await app.order();
    const [log] = app.store.tableRows('x_log');
    const items = (await app.call('/operations')).value.items;
    return { app, logs, log, active: items.find((entry) => entry.key === activeFlow), items };
  };
  const maker = await run(users[0].objectId);
  assert.deepEqual(maker.logs, ['Active']);
  const { principals } = maker.app.store.recordPipeline.organizationApi;
  assert.equal(
    String(maker.log._createdby_value ?? maker.log.createdby?.id ?? maker.log.createdby).toLowerCase(),
    principals.byObjectId(users[0].objectId).systemuserid.toLowerCase(),
  );
  // The other activated flow shares the connection reference and stays unbound; the Draft one stays off.
  assert.deepEqual(
    [otherFlow, draftFlow].map((key) => maker.items.find((entry) => entry.key === key).mode),
    ['placeholder', 'placeholder'],
  );
  await maker.app.close();

  const guest = await run(users[1].objectId);
  assert.equal(guest.active.mode, 'exported');
  assert.deepEqual(guest.logs, []);
  const failed = await notesOf(guest.app, 'FLOW_TRIGGER_FAILED');
  assert.match(JSON.stringify(failed), /privilege|permission/i);
  await guest.app.close();

  const missing = await run('d6200000-0000-4000-8000-000000000199');
  assert.equal(missing.active.mode, 'placeholder');
  const reason = /flowIdentities names for flow .* is not in the local organization/;
  assert.match(missing.active.contract.identityError, reason);
  const [note] = await notesOf(missing.app, 'FLOW_IDENTITY_USER_MISSING');
  assert.deepEqual([note.severity, reason.test(note.message)], ['warning', true]);
  assert.deepEqual(missing.logs, []);
});

test('a flow identity that names a user takes no grants', async (t) => {
  const { start } = await operationFixture(t);
  for (const entry of [{ objectId: STEP, grants: [] }, { objectId: 'maker' }])
    await assert.rejects(start({ packs: [contoso({ flowIdentities: { [DRAFT]: entry } })] }), /takes objectId .* only/);
});
