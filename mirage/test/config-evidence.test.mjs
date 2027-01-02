// @test-kind contract: a configuration needs no evidence text; a file that still has one loads, and one information finding names the places
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createSimulator } from '../server.mjs';
import { runMirageCommand } from '../cli-command.mjs';
import { collectDoctor } from '../../lense/commands/doctor.mjs';
import { readyProject } from '../../lense/project-readiness.mjs';
import { configEvidenceFindings } from '../lib/config-evidence.mjs';
import { runtimeIdentity } from '../lib/config-keys.mjs';
import { connectionSettings } from '../lib/connection-settings.mjs';
import { importSolutionPlugins } from '../lib/solution-plugin-metadata.mjs';
import { parsePluginDocument } from '../lib/solution-plugin-document.mjs';
import { platformConfig } from '../lib/platform-config.mjs';
import { pluginBypassOwnership, pluginStepBypassed, projectOwnership } from '../lib/plugin-bypass.mjs';
import { loadProjectConfig, observedConfig, projectSummary } from '../lib/project-config.mjs';
import { ownedClose } from '../testing/owned-fixture.mjs';
import { createFixture, tempDirSync, withoutToolkitEnvironment } from '../../test/fixture.mjs';

const CLI = path.join(import.meta.dirname, '../../bin/paqvilo.mjs');
const UNUSED = 'CONFIG_EVIDENCE_UNUSED';
const TEXT = 'I did not check anything';
const MESSAGE = '10000000-0000-4000-8000-000000000001';
const STEP = '30000000-0000-4000-8000-000000000001';
const TYPE = 'Contoso.Plugins.Stamp';

// Every place that could have a text, with the same settings when `evidence` is undefined.
const observedWith = (evidence) => ({
  loginPath: '/SignIn',
  evidence,
  sdkMessages: { [MESSAGE]: { name: 'x_Approve', evidence } },
  pluginSources: { [TYPE]: { path: 'plugins/Stamp.cs', evidence } },
  businessLogicOwnership: { [STEP]: { kind: 'microsoft', evidence } },
});
const platformWith = (evidence) => ({ QueryLinkEntityLimit: 75, evidence });
const connectionsWith = (evidence) => ({ x_files: { connector: 'x_files', evidence } });
const OBSERVED_PLACES = [
  'observed',
  `observed.sdkMessages.${MESSAGE}`,
  `observed.pluginSources.${TYPE}`,
  `observed.businessLogicOwnership.${STEP}`,
];

const unused = (diagnostics) => diagnostics.filter((entry) => entry.code === UNUSED);
const diagnosticsOf = async (app) => (await (await fetch(`${app.url}/_sim/api/diagnostics`)).json()).diagnostics;

function folder(t, prefix) {
  const directory = tempDirSync(prefix);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function portalFolder(t) {
  withoutToolkitEnvironment(t);
  const portal = createFixture();
  t.after(() => portal.cleanup());
  return portal.dir;
}

for (const [key, value] of Object.entries({
  observed: { loginPath: '/login' },
  platform: { QueryLinkEntityLimit: 75 },
}))
  for (const evidence of [undefined, 'x', TEXT])
    test(`a runtime starts with ${key} settings and the evidence ${JSON.stringify(evidence)}`, async (t) => {
      const options = { sourceDir: portalFolder(t), port: 0, watch: false, [key]: { ...value, evidence } };
      const app = ownedClose(t, await createSimulator(options));
      const diagnostics = await diagnosticsOf(app);
      assert.deepEqual(
        unused(diagnostics).map(({ severity, places }) => [severity, places]),
        evidence ? [['info', [key]]] : [],
      );
      assert.doesNotMatch(JSON.stringify(diagnostics), new RegExp(TEXT));
    });

test('each place takes its settings with and without a text, and keeps none', () => {
  const nested = observedConfig(observedWith(undefined));
  assert.equal(nested.sdkMessages[MESSAGE].name, 'x_Approve');
  assert.equal(nested.pluginSources[TYPE].path, 'plugins/Stamp.cs');
  assert.deepEqual(nested.businessLogicOwnership[STEP], { kind: 'microsoft' });
  assert.deepEqual(observedConfig(observedWith(TEXT)), nested);
  for (const name of ['sdkMessages', 'pluginSources', 'businessLogicOwnership'])
    for (const evidence of [undefined, TEXT, '', 7, null])
      assert.deepEqual(observedConfig({ [name]: observedWith(evidence)[name] }), { [name]: nested[name] }, name);
  assert.deepEqual(platformConfig({ QueryLinkEntityLimit: 75 }), { QueryLinkEntityLimit: 75 });
  assert.equal(connectionSettings({ x_files: { connector: 'x_files' } }).x_files.connector, 'x_files');
});

test('the settings beside a text stay validated in each place', () => {
  const observed = observedWith(TEXT);
  const refused = (name, id, entry, pattern) =>
    assert.throws(() => observedConfig({ [name]: { [id]: { ...observed[name][id], ...entry } } }), pattern);
  refused('sdkMessages', MESSAGE, { evidnce: TEXT }, /sdkMessages/);
  refused('pluginSources', TYPE, { evidnce: TEXT }, /pluginSources/);
  refused('businessLogicOwnership', STEP, { evidnce: TEXT }, /businessLogicOwnership/);
  refused('businessLogicOwnership', STEP, { kind: 'vendor' }, /businessLogicOwnership/);
  assert.throws(() => platformConfig({ evidnce: TEXT }), /evidnce/);
  assert.throws(() => connectionSettings({ x_files: { connector: 'x_files', evidnce: TEXT } }), /evidnce/);
});

test('an old project file and its local file load, with one finding for each file', async (t) => {
  withoutToolkitEnvironment(t);
  const directory = folder(t, 'config-evidence-');
  const write = (name, value) => fs.writeFileSync(path.join(directory, name), JSON.stringify(value));
  const shared = (evidence) => ({
    version: 2,
    portals: [{ id: 'web', path: './portal', observed: observedWith(evidence), platform: platformWith(evidence) }],
    connections: connectionsWith(evidence),
  });
  const load = () => loadProjectConfig(path.join(directory, 'project.json'), { checkSources: false });
  write('project.json', shared(undefined));
  const plain = await load();
  assert.deepEqual(unused(plain.diagnostics), []);

  write('project.json', shared(TEXT));
  const old = await load();
  const [finding, ...more] = unused(old.diagnostics);
  assert.deepEqual(more, []);
  const places = [
    'connections.x_files',
    ...OBSERVED_PLACES.map((place) => `portals[0].${place}`),
    'portals[0].platform',
  ];
  assert.deepEqual([finding.severity, path.basename(finding.file), finding.places], ['info', 'project.json', places]);
  assert.equal(
    finding.message,
    `The evidence text has no effect in ${places.join(', ')}. Delete it, or keep it as a YAML comment.`,
  );
  assert.deepEqual(
    { ...projectSummary(old, 'web'), diagnostics: [] },
    { ...projectSummary(plain, 'web'), diagnostics: [] },
  );

  write('project.local.json', { platform: { evidence: 'Contoso note' } });
  const local = await load();
  assert.deepEqual(
    unused(local.diagnostics).map((entry) => [path.basename(entry.file), entry.places.length]),
    [
      ['project.json', places.length],
      ['project.local.json', 1],
    ],
  );
});

test('a finding names ten places and counts the others', () => {
  const connections = Object.fromEntries(
    Array.from({ length: 12 }, (_, index) => [`x_${index}`, { connector: 'x_files', evidence: TEXT }]),
  );
  const [finding, ...more] = configEvidenceFindings({ connections });
  assert.deepEqual([more, finding.places.length], [[], 12]);
  assert.match(finding.message, /connections\.x_9 and 2 more\. Delete it/);
  assert.deepEqual(configEvidenceFindings({ observed: { loginPath: '/SignIn', evidence: null } }), []);
});

test('a catalogue with every text is reported once by preflight and by inspect', async (t) => {
  const directory = folder(t, 'config-evidence-catalogue-');
  const config = path.join(directory, 'paqvilo.config.json');
  const mirage = { observed: observedWith(TEXT), platform: platformWith(TEXT), connections: connectionsWith(TEXT) };
  const site = { source: portalFolder(t), environments: { dev: 'https://portal.example.com' }, mirage };
  fs.writeFileSync(config, JSON.stringify({ sites: { contoso: site } }));
  for (const command of ['preflight', 'inspect']) {
    let out = '';
    const stdout = { write: (chunk) => (out += chunk) };
    const io = { stdout, stderr: { write: () => {} }, cwd: directory };
    await runMirageCommand([command, '--config', config, '--site', 'contoso', '--json'], io);
    const [finding, ...more] = unused(JSON.parse(out).diagnostics);
    assert.deepEqual(more, [], command);
    assert.deepEqual(finding.places, [...OBSERVED_PLACES, 'platform', 'connections.x_files'], command);
  }
});

test('doctor reports the texts of a catalogue and of its project file; readiness stays as it is', async (t) => {
  const directory = folder(t, 'config-evidence-doctor-');
  const config = path.join(directory, 'paqvilo.config.json');
  const project = path.join(directory, 'project.json');
  const portal = portalFolder(t);
  const report = async (evidence, linked) => {
    // A declared data model, so that the finding about an undeclared one stays out.
    const dataModel = 'standard';
    const mirage = { port: 0, dataModel, ...(linked ? { project } : { platform: platformWith(evidence) }) };
    const site = { source: portal, environments: { dev: 'https://portal.example.com' }, mirage };
    fs.writeFileSync(config, JSON.stringify({ sites: { contoso: site } }));
    const portals = [{ id: 'web', path: portal, dataModel, platform: platformWith(evidence) }];
    fs.writeFileSync(project, JSON.stringify({ version: 2, portals, solutions: [] }));
    const doctor = await collectDoctor({ config, site: 'contoso', mirage: true }, { processEnv: {} });
    const checked = await readyProject(directory, { config, processEnv: {} });
    return { item: doctor.report.reports[0], checked };
  };
  for (const linked of [false, true]) {
    const before = await report(TEXT, linked);
    const after = await report(undefined, linked);
    const [finding, ...more] = before.item.mirage.findings;
    assert.deepEqual([more, after.item.mirage.findings], [[], []]);
    assert.equal(finding.code, UNUSED);
    assert.deepEqual(finding.places, [linked ? 'portals[0].platform' : 'platform']);
    assert.equal(finding.file && path.basename(finding.file), linked ? 'project.json' : undefined);
    const { errors, warnings, ready } = after.item.mirage;
    assert.deepEqual([before.item.mirage.errors, before.item.mirage.warnings], [errors, warnings]);
    assert.deepEqual([before.item.ready, before.item.mirage.ready, ready], [true, true, true]);
    // The settings workspace lists what blocks a project: the finding is not among it.
    assert.deepEqual(before.checked.doctor, after.checked.doctor);
  }
});

test('a changed text is no reason for a new process', () => {
  const identity = (evidence) =>
    runtimeIdentity({ platform: platformWith(evidence), connections: connectionsWith(evidence) });
  assert.deepEqual(identity(TEXT), identity('another text'));
  assert.deepEqual(identity(TEXT), identity(undefined));
  assert.doesNotMatch(JSON.stringify(identity(TEXT)), new RegExp(TEXT));
  assert.notDeepEqual(identity(TEXT), runtimeIdentity({ platform: { QueryLinkEntityLimit: 74 } }));
});

test('a text of a connection still may not contain a credential', () => {
  const connections = { x_files: { connector: 'x_files', evidence: { password: 'invented' } } };
  assert.throws(() => connectionSettings(connections), /evidence\.password must not hold a credential/);
});

test('an ownership without a text protects the step from a bypass; a row that only claims an owner does not', () => {
  const document = parsePluginDocument(
    `<SdkMessageProcessingStep SdkMessageProcessingStepId="${STEP}" Name="Contoso step" SdkMessageName="Create" PrimaryEntity="x_item" Stage="20" Rank="1" Mode="0" SupportedDeployment="0" CustomizationLevel="0"/>`,
  );
  const sources = [{ documents: [{ file: '/contoso/step.xml', facts: { plugins: document } }] }];
  const stepWith = (kind) =>
    importSolutionPlugins(sources, observedConfig({ businessLogicOwnership: { [STEP]: { kind } } })).steps[0];
  const bypassed = (item) => pluginStepBypassed(item, { bypassCustomPlugins: true });
  for (const kind of ['microsoft', 'system']) {
    assert.equal(pluginBypassOwnership(stepWith(kind)).kind, kind);
    assert.equal(bypassed(stepWith(kind)), false);
    assert.equal(bypassed({ id: STEP, bypassOwnership: { kind } }), true);
    assert.equal(bypassed({ id: STEP, bypassOwnership: projectOwnership({ [STEP]: { kind } }, STEP) }), false);
  }
  assert.equal(bypassed(stepWith('custom')), true);
  assert.equal(projectOwnership({ [STEP]: { kind: 'system' } }, MESSAGE), undefined);
});

test('the texts of a site are reported beside those of its project file, each once', async (t) => {
  withoutToolkitEnvironment(t);
  const directory = folder(t, 'config-evidence-both-');
  const config = path.join(directory, 'paqvilo.config.json');
  const source = portalFolder(t);
  const project = { version: 2, portals: [{ id: 'contoso', source }], platform: platformWith(TEXT) };
  const mirage = { project: 'app.json', observed: { loginPath: '/SignIn', evidence: TEXT } };
  fs.writeFileSync(path.join(directory, 'app.json'), JSON.stringify(project));
  const site = { source, environments: { dev: 'https://portal.example.com' }, mirage };
  fs.writeFileSync(config, JSON.stringify({ sites: { contoso: site } }));
  // Both read the project file that the site links, as a start does.
  for (const command of ['preflight', 'inspect']) {
    const args = [CLI, 'mirage', command, '--config', config, '--site', 'contoso', '--json'];
    const { stdout } = await promisify(execFile)(process.execPath, args, { cwd: directory });
    const places = unused(JSON.parse(stdout).diagnostics).map((finding) => finding.places);
    assert.deepEqual(places.sort(), [['observed'], ['platform']], command);
  }
});
