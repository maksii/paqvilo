// @test-kind contract+security: Cross-platform source selection, shared hard budgets and in-memory packages never execute project code or inspect hidden state.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tempDirSync } from './fixture.mjs';
import { analyzeProject, analysisRules } from '../lense/analysis/index.mjs';
import { collectAnalysisInputs } from '../lense/analysis/inventory.mjs';
import { configuredAnalysisSources } from '../lense/analysis/project.mjs';
import { analysisCapabilities } from '../lense/analysis/capabilities.mjs';
import { writeSolutionAssetEntries } from '../mirage/lib/dataverse-solution-assets.mjs';

const configuredAnalysisRoots = (cfg) => configuredAnalysisSources(cfg).sourceRoots;

function fixture(t, files = {}) {
  const root = tempDirSync('paq-platform-quality-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
  return root;
}
const archive = (files) =>
  writeSolutionAssetEntries(
    Object.entries(files).map(([name, data]) => ({ name, data: Buffer.isBuffer(data) ? data : Buffer.from(data) })),
  );

test('the owned registry includes platform adapters and keeps every rule identity unique', () => {
  assert.equal(new Set(analysisRules.map((rule) => rule.id)).size, analysisRules.length);
  for (const prefix of ['PP-', 'DV-', 'APP-', 'FLOW-', 'CONN-', 'MCP-', 'NATIVE-', 'MOBILE-'])
    assert.ok(
      analysisRules.some((rule) => rule.id.startsWith(prefix)),
      prefix,
    );
  for (const domain of [
    'dataverse',
    'model-driven',
    'alm',
    'pcf',
    'canvas',
    'code-apps',
    'flows',
    'connectors',
    'mobile-apps',
    'mobile-extension',
    'mcp-apps',
    'governance',
    'process-intelligence',
  ])
    assert.ok(
      analysisCapabilities.some((capability) => capability.domains.includes(domain)),
      domain,
    );
  assert.ok(analysisCapabilities.every((capability) => capability.execution === 'not-performed'));
});

test('one project reports real recognized coverage across application, data and automation domains', (t) => {
  const root = fixture(t, {
    'solution/Other/Solution.xml': '<SolutionManifest><Version>1.0.0.0</Version></SolutionManifest>',
    'solution/Entities/sample/FormXml/main/sample.xml': '<form><tabs /></form>',
    'pcf/ControlManifest.Input.xml':
      '<manifest><control namespace="Example" constructor="Sample" version="1.0.0" display-name-key="Sample" control-type="standard"><resources><code path="index.ts" order="1" /></resources></control></manifest>',
    'pcf/index.ts': 'export {};',
    'canvas/Src/App.pa.yaml': 'App:\n  Properties:\n    StartScreen: =Sample\n',
    'code/power.config.json': '{"environmentId":"00000000-0000-0000-0000-000000000001"}',
    'code/package.json': JSON.stringify({
      scripts: { build: 'vite build' },
      dependencies: { '@microsoft/power-apps': '1.0.0' },
      devDependencies: { '@microsoft/power-apps-cli': '1.0.0' },
    }),
    'code/yarn.lock': '# invented lock',
    'code/src/main.ts': 'import { initialize } from "@microsoft/power-apps/app"; await initialize();',
    'flows/sample.json': JSON.stringify({
      definition: { triggers: { manual: { type: 'Request', kind: 'Http', inputs: {} } }, actions: {} },
    }),
    'connector/swagger.json': JSON.stringify({
      swagger: '2.0',
      info: { title: 'Invented', version: '1.0' },
      paths: { '/records': { get: { operationId: 'ReadRecords', responses: { 200: { description: 'OK' } } } } },
    }),
    'tools/read.tool.json': JSON.stringify({
      name: 'read',
      description: 'Read invented data',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: 'object', properties: {} },
    }),
    'tools/read.tool.js': 'throw new Error("TOOL-IMPLEMENTATION-MUST-NOT-RUN")',
    'mobile/package.json': JSON.stringify({
      dependencies: { '@microsoft/power-apps-native-host': '1.0.0', 'react-native': '1.0.0' },
    }),
    'mobile/yarn.lock': '# invented lock',
    'extension/manifest.json': JSON.stringify({
      name: 'sample',
      version: '1.0.0',
      abi: { compatibleShells: '>=1.0.0', builtAgainst: '1.0.0' },
      entrypoints: { android: { dex: 'Sample.dex', packageClass: 'sample.SamplePackage' } },
      receivers: [{ name: 'sample', nativeModule: 'SampleModule', methods: ['read'] }],
    }),
  });
  const report = analyzeProject(root);
  for (const name of [
    'dataverse',
    'model-driven',
    'alm',
    'pcf',
    'canvas',
    'code-apps',
    'flows',
    'connectors',
    'mcp-apps',
    'mobile-apps',
    'mobile-extension',
  ]) {
    const domain = report.coverage.domains.find((item) => item.domain === name);
    assert.ok(domain.recognized > 0, name);
    assert.equal(typeof domain.recognized, 'number', name);
  }
  assert.ok(
    report.capabilities.some(
      (capability) => capability.id === 'pcf-push' && capability.applicable && capability.execution === 'not-performed',
    ),
  );
  assert.doesNotMatch(JSON.stringify(report), /TOOL-IMPLEMENTATION-MUST-NOT-RUN/);
});

test('declared project, Solution, app and Canvas roots are selected without importing data packs', (t) => {
  const root = fixture(t, {
    'project.json': JSON.stringify({
      version: 2,
      solutions: [{ path: 'solution' }],
      codeApps: [{ name: 'invented', dir: 'code' }],
      canvas: { sources: ['canvas.msapp'] },
      dataPacks: [{ module: './throw.mjs' }],
    }),
    'throw.mjs': 'throw new Error("PROJECT-CODE-MUST-NOT-RUN")',
  });
  const roots = configuredAnalysisRoots({
    configDir: root,
    sourceDir: path.join(root, 'portal'),
    mirageConfig: { project: path.join(root, 'project.json') },
  });
  assert.deepEqual(
    roots.map((entry) => entry.kind),
    ['portal', 'project', 'solution', 'code-app', 'canvas'],
  );
  assert.deepEqual(
    roots.map((entry) => entry.path),
    ['portal', 'project.json', 'solution', 'code', 'canvas.msapp'].map((name) => path.join(root, name)),
  );
});

test('inherited source kinds use the declaring folder, explicit lists replace defaults and project links cannot loop', (t) => {
  const project = 'version: 2\nextends: ../settings/catalogue.yml\nruntime: { kind: model-driven }\n';
  const root = fixture(t, {
    'settings/catalogue.yml': `sourceRoot: ../checkout
defaultSite: direct
defaults:
  mirage:
    solutionRoots: [schema]
    codeApps: [{ name: invented, dir: code }]
    canvas: { sources: [canvas] }
sites:
  linked:
    mirage: { project: ../linked/project.yml }
  direct:
    source: site
    mirage: { project: ../launch/direct.yml }
`,
    'launch/direct.yml': project,
    'launch/linked.yml': project + 'site: linked\ncanvas: { enabled: true }\n',
    'launch/custom.yml': project + 'solutions: [own]\nportals: []\ncodeApps: []\ncanvas: { sources: [pictures] }\n',
    'linked/project.yml': 'version: 2\nportals: [{ path: portal }]\ncodeApps: [{ name: app, dir: app }]\n',
  });
  const selection = (file) =>
    configuredAnalysisRoots({ configDir: root, mirageConfig: { project: path.join(root, 'launch', file) } }).map(
      (entry) => [entry.kind, path.relative(root, entry.path).replaceAll('\\', '/')],
    );
  assert.deepEqual(selection('direct.yml'), [
    ['project', 'launch/direct.yml'],
    ['portal', 'checkout/site'],
    ['solution', 'checkout/schema'],
    ['code-app', 'settings/code'],
    ['canvas', 'settings/canvas'],
  ]);
  assert.deepEqual(selection('linked.yml'), [
    ['project', 'launch/linked.yml'],
    ['portal', 'linked/portal'],
    ['solution', 'checkout/schema'],
    ['code-app', 'linked/app'],
    ['canvas', 'settings/canvas'],
  ]);
  assert.deepEqual(selection('custom.yml'), [
    ['project', 'launch/custom.yml'],
    ['solution', 'launch/own'],
    ['canvas', 'launch/pictures'],
  ]);
});

test('an inherited catalogue must be local and identify an existing site unambiguously', (t) => {
  const root = fixture(t, {
    'catalogue.yml': 'sites: { sample: {} }\n',
    'broken.yml': 'sites: [VERY-PRIVATE-CANARY\n',
  });
  const project = path.join(root, 'project.yml');
  for (const [metadata, message] of [
    ['extends: catalogue.yml\nsite: missing', /Unknown site/],
    ['catalogue: catalogue.yml', /'catalogue' was removed: rename it to 'extends'/],
    ['extends: https://unreachable.invalid/private', /local file/],
    ['extends: broken.yml', /not valid YAML/],
  ]) {
    fs.writeFileSync(project, 'version: 2\nruntime: { kind: dataverse-api }\n' + metadata + '\n');
    assert.throws(
      () => configuredAnalysisRoots({ configDir: root, mirageConfig: { project } }),
      (error) => message.test(error.message) && !/VERY-PRIVATE-CANARY|unreachable\.invalid/.test(error.message),
    );
  }
});

test('a project can raise the inherited root budget and a lower command limit labels only inspected roots', async (t) => {
  const { analyzeConfigured } = await import('../lense/commands/analyze.mjs');
  const names = Array.from({ length: 128 }, (_, index) => 'schema' + index);
  const root = fixture(t, {
    'catalogue.yml': `sites:
  sample:
    analysis: { limits: { roots: 129 } }
    mirage: { solutionRoots: [${names.join(', ')}] }
`,
    'project.yml': 'version: 2\nextends: catalogue.yml\nsite: sample\nruntime: { kind: dataverse-api }\n',
    ...Object.fromEntries(
      names.map((name) => [
        name + '/Other/Solution.xml',
        '<SolutionManifest><Version>1.0.0.0</Version></SolutionManifest>',
      ]),
    ),
  });
  const cfg = { configDir: root, mirageConfig: { project: path.join(root, 'project.yml') } };
  const { analysis } = analyzeConfigured(cfg, 'error');
  assert.equal(analysis.complete, true);
  assert.equal(analysis.coverage.roots.length, 129);
  const limited = analyzeConfigured(cfg, 'error', { limits: { roots: 2 } });
  assert.deepEqual(limited.analysis.coverage.exhaustedLimits, ['roots']);
  assert.equal(limited.labelRoots.length, 2);
});

test('a project cannot bypass the metadata size limit through a catalogue, personal YAML or .env', (t) => {
  const root = fixture(t, {
    'catalogue.yml': 'sites: { sample: {} }\n',
    'project.yml': 'version: 2\nextends: catalogue.yml\nsite: sample\nruntime: { kind: model-driven }\n',
  });
  const cfg = { configDir: root, mirageConfig: { project: path.join(root, 'project.yml') } };
  for (const name of ['.env', 'paqvilo.config.local.yml', 'catalogue.yml']) {
    const file = path.join(root, name);
    fs.appendFileSync(file, '# ' + 'x'.repeat(2 * 1024 * 1024));
    assert.throws(() => configuredAnalysisRoots(cfg), /read limit/, name);
    fs.unlinkSync(file);
  }
});

test('source roots share byte and directory budgets and disclose every uninspected root', (t) => {
  const root = fixture(t, { 'first/a.html': 'aa', 'second/b.html': 'bb' });
  const roots = ['first', 'second'].map((id) => ({ id, path: path.join(root, id) }));
  const bytes = collectAnalysisInputs(roots, { totalBytes: 3 });
  assert.equal(bytes.complete, false);
  assert.equal(bytes.stats.bytes, 2);
  assert.deepEqual(bytes.skipped, [{ file: 'second/b.html', reason: 'total-size-limit' }]);
  const directories = collectAnalysisInputs(roots, { directories: 1 });
  assert.equal(directories.complete, false);
  assert.ok(directories.skipped.some((entry) => entry.reason === 'directory-limit'));
  const limited = collectAnalysisInputs(roots, { roots: 1 });
  assert.equal(limited.complete, false);
  assert.ok(limited.skipped.some((entry) => entry.reason === 'root-count-limit'));
  assert.throws(
    () =>
      collectAnalysisInputs([
        { id: 'same', path: root },
        { id: 'same', path: root },
      ]),
    /unique/,
  );
});

test('overlapping roots do not consume file budgets twice or produce duplicate content', (t) => {
  const root = fixture(t, { 'child/a.html': '<img>' });
  const result = collectAnalysisInputs(
    [
      { id: 'outer', path: root },
      { id: 'inner', path: path.join(root, 'child') },
    ],
    { files: 1 },
  );
  assert.equal(result.complete, true);
  assert.equal(result.stats.files, 1);
  assert.equal(result.inputs.length, 1);
});

test('an explicitly selected root alias cannot cross into ignored private state', (t) => {
  const root = fixture(t, { '.paqvilo/power.config.json': '{"bearer":"INVENTED-PRIVATE-STATE"}' });
  const alias = path.join(root, 'alias');
  fs.symlinkSync(path.join(root, '.paqvilo'), alias, process.platform === 'win32' ? 'junction' : 'dir');
  const result = collectAnalysisInputs([{ id: 'alias', path: alias }]);
  assert.equal(result.complete, false);
  assert.equal(result.stats.bytes, 0);
  assert.deepEqual(result.inputs, []);
  assert.ok(result.skipped.some((entry) => entry.reason === 'ignored-root'));
});

test('Solution packages and nested Canvas packages are read in memory with isolated archive identities', (t) => {
  const first = archive({ 'Src/App.pa.yaml': 'App:\n  Properties:\n    StartScreen: =Screen1\n' });
  const second = archive({ 'Src/App.pa.yaml': 'App:\n  Properties:\n    StartScreen: =Screen2\n' });
  const root = fixture(t, {
    'solution.zip': archive({ 'CanvasApps/first.msapp': first, 'CanvasApps/second.msapp': second }),
  });
  const input = collectAnalysisInputs([{ id: 'solution', path: path.join(root, 'solution.zip') }]);
  assert.equal(input.complete, true);
  const sources = input.inputs.filter((entry) => !entry.archive);
  assert.equal(sources.length, 2);
  assert.notEqual(sources[0].rootId, sources[1].rootId);
  assert.ok(sources.every((entry) => entry.file.includes('.msapp!/Src/App.pa.yaml')));
  assert.equal(fs.existsSync(path.join(root, 'CanvasApps')), false);
});

test('archive and filesystem hidden state are excluded and excessive nested archives are incomplete', (t) => {
  let nested = archive({ 'body.html': '<img>' });
  for (let index = 0; index < 3; index++) nested = archive({ 'nested.zip': nested });
  const root = fixture(t, {
    'safe.zip': archive({ '.paqvilo/discovery.json': '{"bearer":"MUST-NOT-READ"}', 'body.html': '<img>' }),
    'nested.zip': nested,
  });
  const result = collectAnalysisInputs([{ id: 'safe', path: path.join(root, 'safe.zip') }]);
  const sources = result.inputs.filter((entry) => !entry.archive);
  assert.equal(sources.length, 1);
  assert.equal(sources[0].text, '<img>');
  assert.equal(result.stats.entries, 2, 'excluded member metadata still consumes the shared entry budget');
  const limited = collectAnalysisInputs([{ id: 'nested', path: path.join(root, 'nested.zip') }]);
  assert.equal(limited.complete, false);
  assert.ok(limited.skipped.some((entry) => entry.reason === 'archive-depth-limit'));
});

test('archive metadata consumes one shared entry budget across separately selected packages', (t) => {
  const zip = archive({ 'body.html': '<img>', 'unused.bin': Buffer.from([1]) });
  const root = fixture(t, { 'first.zip': zip, 'second.zip': zip });
  const input = collectAnalysisInputs(
    ['first', 'second'].map((id) => ({ id, path: path.join(root, id + '.zip') })),
    { entries: 3 },
  );
  assert.equal(input.complete, false);
  assert.equal(input.inputs.filter((entry) => !entry.archive).length, 1);
  assert.equal(input.stats.entries, 2);
  assert.ok(input.skipped.length > 0);
});

test('actual read bytes cannot escape the aggregate budget after the preliminary stat', (t) => {
  const root = fixture(t, { 'body.html': 'larger than the remaining budget' });
  const file = path.join(root, 'body.html');
  const original = fs.lstatSync;
  fs.lstatSync = function (candidate, ...args) {
    if (candidate === file) return { ...original.call(this, candidate, ...args), size: 1 };
    return original.call(this, candidate, ...args);
  };
  try {
    const result = collectAnalysisInputs([{ id: 'source', path: root }], { totalBytes: 2 });
    assert.equal(result.complete, false);
    assert.equal(result.stats.bytes, 0);
    assert.ok(result.skipped.some((entry) => entry.reason === 'total-size-limit'));
  } finally {
    fs.lstatSync = original;
  }
});

test('explicit project parser errors are redacted and alias-backed source selection is rejected', (t) => {
  const root = fixture(t, {
    'project.json': '{"version":2,"secret":PRIVATE-PARSER-CANARY}',
    'project.yml': 'version: 2\nsolutions: &shared [solution]\ncodeApps: *shared\n',
  });
  for (const name of ['project.json', 'project.yml'])
    assert.throws(
      () => configuredAnalysisRoots({ configDir: root, mirageConfig: { project: path.join(root, name) } }),
      (error) => !/PRIVATE-PARSER-CANARY|shared/.test(error.message),
    );
});

test('top-level analysis works without a portal catalogue and never executes local app configuration', (t) => {
  const root = fixture(t, {
    'package.json': JSON.stringify({
      dependencies: { '@microsoft/power-apps-native-host': '1.0.0', 'react-native': '1.0.0' },
    }),
    'app.config.js': 'throw new Error("SOURCE-CONFIG-EXECUTED")',
  });
  const cli = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [cli, 'analyze', '--source', root, '--json'], {
    cwd: root,
    windowsHide: true,
    encoding: 'utf8',
  });
  const report = JSON.parse(output);
  assert.equal(report.ok, true);
  assert.ok(
    report.reports[0].analysis.coverage.domains.some(
      (domain) => domain.domain === 'mobile-apps' && domain.recognized > 0,
    ),
  );
  assert.doesNotMatch(output, /SOURCE-CONFIG-EXECUTED/);
});

test('a standalone Dataverse catalogue and direct project analyze declared Solution sources in Doctor too', (t) => {
  const root = fixture(t, {
    'solution/Other/Solution.xml': '<SolutionManifest><Version>1.0.0.0</Version></SolutionManifest>',
    'project.json': JSON.stringify({
      version: 2,
      runtime: { kind: 'dataverse-api' },
      solutions: [{ id: 'schema', path: 'solution' }],
    }),
    'catalogue.json': JSON.stringify({
      sourceRoot: '.',
      defaultSite: 'organization',
      sites: { organization: { mirage: { runtime: { kind: 'dataverse-api' }, project: './project.json', port: 0 } } },
    }),
  });
  const cli = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
  const execute = (args) =>
    JSON.parse(
      execFileSync(process.execPath, [cli, ...args, '--json'], { cwd: root, windowsHide: true, encoding: 'utf8' }),
    );
  const results = [
    execute(['analyze', '--project', path.join(root, 'project.json')]),
    execute(['analyze', '--config', path.join(root, 'catalogue.json')]),
    execute(['lense', 'doctor', '--config', path.join(root, 'catalogue.json'), '--fail-on', 'error']),
  ];
  for (const result of results) {
    const report = result.reports[0];
    assert.equal(report.analysis.complete, true);
    assert.equal(report.analysis.ready, true);
    assert.ok(report.analysis.coverage.roots.some((entry) => entry.kind === 'solution'));
    assert.ok(report.analysis.coverage.domains.some((entry) => entry.domain === 'alm' && entry.recognized > 0));
    assert.ok(
      report.analysis.coverage.domains.some(
        (entry) => entry.domain === 'governance' && entry.status === 'separate-evidence-required',
      ),
    );
  }
});

test('whole-project analysis includes declared portals while catalogue source selection stays bounded', (t) => {
  const root = fixture(t, {
    'portal/sitesetting.yml': '- name: Webapi/sample/fields\n  value: "*"\n',
    'project.json': JSON.stringify({ version: 2, portals: [{ path: 'portal' }] }),
  });
  const roots = configuredAnalysisRoots({
    configDir: root,
    mirageConfig: { project: path.join(root, 'project.json') },
  });
  assert.ok(roots.some((entry) => entry.kind === 'portal'));
  const report = analyzeProject(null, { sourceRoots: roots });
  assert.ok(report.findings.some((finding) => finding.ruleId === 'PP-API-001'));
  const selected = configuredAnalysisRoots({
    configDir: root,
    sourceDir: path.join(root, 'selected'),
    mirageConfig: { project: path.join(root, 'project.json') },
  });
  assert.equal(selected.filter((entry) => entry.kind === 'portal').length, 1);
  assert.ok(!selected.some((entry) => entry.path === path.join(root, 'portal')));
});

test('separate portal roots never borrow settings or default roles from one another', (t) => {
  const role =
    '- name: Invented default\n  anonymoususersrole: true\n  websiteid: 00000000-0000-0000-0000-000000000001\n';
  const root = fixture(t, {
    'first/sitesetting.yml': '- name: Webapi/sample/enabled\n  value: true\n',
    'first/webrole.yml': role,
    'second/sitesetting.yml': '- name: Webapi/sample/fields\n  value: sample_column\n',
    'second/webrole.yml': role,
  });
  const report = analyzeProject(null, {
    sourceRoots: ['first', 'second'].map((id) => ({ id, path: path.join(root, id) })),
  });
  assert.ok(report.findings.some((finding) => finding.ruleId === 'PP-API-002' && finding.file.startsWith('first/')));
  assert.ok(!report.findings.some((finding) => finding.ruleId === 'PP-ROLE-001' || finding.ruleId === 'PP-CONFIG-001'));
});

// @test-kind contract: file labels do not depend on how sources were selected, and a project file does not move them
test('file labels do not depend on how sources were selected', (t) => {
  const manifest = '<SolutionManifest><Version>1.0.0.0</Version></SolutionManifest>';
  const step =
    '<SdkMessageProcessingStep><SdkMessageName>Update</SdkMessageName><FilteringAttributes>inv_name</FilteringAttributes><Stage>20</Stage><Mode>1</Mode></SdkMessageProcessingStep>';
  const stepFiles = (report) =>
    report.findings.filter(({ ruleId }) => ruleId === 'DV-PLUGIN-003').map(({ file }) => file);
  const expected = ['solution/sdkmessageprocessingsteps/step.xml'];
  const root = fixture(t, {
    'web-files/a.html': '<p>Invented content</p>',
    'solution/Other/Solution.xml': manifest,
    'solution/sdkmessageprocessingsteps/step.xml': step,
  });
  assert.deepEqual(stepFiles(analyzeProject(root)), expected);
  const portal = { id: 'portal-1', kind: 'portal', path: root };
  const solution = { id: 'solution-2', kind: 'solution', path: path.join(root, 'solution') };
  assert.deepEqual(stepFiles(analyzeProject(null, { sourceRoots: [portal, solution] })), expected);
  assert.deepEqual(stepFiles(analyzeProject(null, { sourceRoots: [solution, portal] })), expected);
  const sibling = fixture(t, {
    'portal/web-files/a.html': '<p>Invented content</p>',
    'solution/Other/Solution.xml': manifest,
    'solution/sdkmessageprocessingsteps/step.xml': step,
  });
  const siblingRoots = [
    { id: 'portal-1', kind: 'portal', path: path.join(sibling, 'portal') },
    { id: 'solution-2', kind: 'solution', path: path.join(sibling, 'solution') },
  ];
  assert.deepEqual(stepFiles(analyzeProject(null, { sourceRoots: siblingRoots })), expected);
  const project = fixture(t, {
    'mirage.project.yml': 'version: 2\n',
    'sources/portal/web-files/a.html': '<p>Invented content</p>',
    'sources/solution/Other/Solution.xml': manifest,
    'sources/solution/sdkmessageprocessingsteps/step.xml': step,
  });
  const projectRoots = [
    { id: 'project-1', kind: 'project', path: path.join(project, 'mirage.project.yml') },
    { id: 'portal-2', kind: 'portal', path: path.join(project, 'sources', 'portal') },
    { id: 'solution-3', kind: 'solution', path: path.join(project, 'sources', 'solution') },
  ];
  assert.deepEqual(stepFiles(analyzeProject(null, { sourceRoots: projectRoots })), expected);
  assert.ok(
    collectAnalysisInputs(projectRoots)
      .inputs.map(({ file }) => file)
      .includes('project-1/mirage.project.yml'),
  );
});

test('a declared Canvas package cannot borrow web-source completeness from an unrelated file', (t) => {
  const root = fixture(t, {
    'app.msapp': archive({ 'unsupported.json': '{"unknown":true}' }),
    'body.html': '<p>Valid unrelated content</p>',
  });
  const report = analyzeProject(root);
  assert.equal(report.complete, false);
  assert.equal(report.coverage.domains.find((domain) => domain.domain === 'canvas').status, 'partial');
  assert.ok(report.capabilities.find((capability) => capability.id === 'canvas-compile').applicable);
});

// @test-kind contract: an unpacked Canvas source supersedes the packed Solution copy of the same unique name
test('a Solution Canvas package is not inspected when its unpacked source of the same name is analysed', (t) => {
  const screen =
    'Screens:\n  Home:\n    Children:\n      - Go:\n          Control: Classic/Button@2.2.0\n          Properties:\n            Text: ="Go"\n';
  const manifest = '<SolutionManifest><Version>1.0.0.0</Version></SolutionManifest>';
  const packed = 'solution/CanvasApps/inv_app_abcde_DocumentUri.msapp';
  const root = fixture(t, {
    'canvas/inv_app_abcde/Src/Home.pa.yaml': screen,
    [packed]: archive({ 'Src/Home.pa.yaml': screen }),
    'solution/Other/Solution.xml': manifest,
  });
  const report = analyzeProject(root, { failOn: 'none' });
  const canvas = report.coverage.domains.find((domain) => domain.domain === 'canvas');
  const hints = (result) => result.findings.filter(({ ruleId }) => ruleId === 'APP-CANVAS-009').map(({ file }) => file);
  assert.deepEqual(hints(report), ['canvas/inv_app_abcde/Src/Home.pa.yaml']);
  assert.deepEqual(canvas.superseded, [{ file: packed, source: 'canvas/inv_app_abcde' }]);
  const alone = fixture(t, {
    'canvas/inv_app_abcde/Src/Home.pa.yaml': screen,
    'solution/Other/Solution.xml': manifest,
  });
  assert.equal(report.complete, analyzeProject(alone, { failOn: 'none' }).complete);

  const renamed = fixture(t, {
    'canvas/inv_other/Src/Home.pa.yaml': screen,
    [packed]: archive({ 'Src/Home.pa.yaml': screen }),
    'solution/Other/Solution.xml': manifest,
  });
  const both = analyzeProject(renamed, { failOn: 'none' });
  assert.deepEqual(hints(both).sort(), [packed + '!/Src/Home.pa.yaml', 'canvas/inv_other/Src/Home.pa.yaml'].sort());
  assert.equal(both.coverage.domains.find((domain) => domain.domain === 'canvas').superseded, undefined);

  const appFolder = fixture(t, {
    'canvas/inv_app_abcde/Src/Home.pa.yaml': screen,
    [packed]: archive({ 'Src/Home.pa.yaml': screen }),
    'solution/Other/Solution.xml': manifest,
  });
  const byRoot = analyzeProject(null, {
    failOn: 'none',
    sourceRoots: [
      { id: 'canvas-1', kind: 'canvas', path: path.join(appFolder, 'canvas', 'inv_app_abcde') },
      { id: 'solution-2', kind: 'solution', path: path.join(appFolder, 'solution') },
    ],
  });
  assert.deepEqual(hints(byRoot), ['canvas/inv_app_abcde/Src/Home.pa.yaml']);
  assert.deepEqual(byRoot.coverage.domains.find((domain) => domain.domain === 'canvas').superseded, [
    { file: 'solution/CanvasApps/inv_app_abcde_DocumentUri.msapp', source: 'canvas/inv_app_abcde' },
  ]);
});

test('unreadable declared domains remain partial and retain their operation requirements', (t) => {
  const root = fixture(t, { 'Workflows/broken.json': '{', 'body.html': '<p>Invented</p>' });
  const report = analyzeProject(root);
  assert.equal(report.complete, false);
  assert.equal(report.coverage.domains.find((entry) => entry.domain === 'flows').status, 'partial');
  assert.ok(report.capabilities.find((entry) => entry.id === 'flow-validation').applicable);
  assert.ok(report.coverage.notPerformed.includes('complete-wdl-type-checking'));
  assert.ok(report.coverage.notPerformed.includes('mcp-implementation-dataflow'));
});

test('native packages cannot pass without their exact root manifest even when they contain JavaScript', (t) => {
  const root = fixture(t, {
    'sample.PPMPLUGIN': archive({
      'wrong/manifest.json': '{}',
      'index.js': 'throw new Error("NEVER-EXECUTE-PACKAGE")',
    }),
  });
  const report = analyzeProject(root);
  assert.equal(report.complete, false);
  assert.ok(report.findings.some((finding) => finding.ruleId === 'NATIVE-EXT-004'));
  assert.ok(report.coverage.domains.find((domain) => domain.domain === 'mobile-extension').recognized > 0);
  assert.doesNotMatch(JSON.stringify(report), /NEVER-EXECUTE-PACKAGE/);
});

test('Doctor readiness never echoes malformed project JSON through an independent readiness path', (t) => {
  const root = fixture(t, {
    'project.json': '{"version":2,"secret":PRIVATE-READINESS-CANARY}',
    'catalogue.json': JSON.stringify({
      sourceRoot: '.',
      defaultSite: 'organization',
      sites: { organization: { mirage: { runtime: { kind: 'dataverse-api' }, project: './project.json', port: 0 } } },
    }),
  });
  const cli = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
  const output = execFileSync(
    process.execPath,
    [cli, 'lense', 'doctor', '--config', path.join(root, 'catalogue.json'), '--json'],
    { cwd: root, encoding: 'utf8', windowsHide: true },
  );
  assert.doesNotMatch(output, /PRIVATE|Unexpected token/);
  assert.equal(JSON.parse(output).reports[0].mirage.project.ready, false);
});

// @test-kind observation: recorded 2026-12-22, two runs: with only x_region in Webapi/<table>/fields, a correct x_Region@odata.bind answers 403 90040101
test('a field list that names a bound navigation only in another letter case is reported', (t) => {
  const script = 'const body = { "x_Region@odata.bind": "/x_regions(1)", "x_parent@odata.bind": null };\n';
  const setting = (table, value) => `- name: Webapi/${table}/fields\n  value: ${value}\n`;
  const root = fixture(t, {
    'other/sitesetting.yml': setting('x_order', 'x_name,x_region,x_parent'),
    'other/page.js': script,
    'exact/sitesetting.yml': setting('x_order', 'x_name,x_region,x_Region,x_parent'),
    'exact/page.js': script,
    'elsewhere/sitesetting.yml': setting('x_order', 'x_name,x_region') + setting('x_stop', 'x_Region'),
    'elsewhere/page.js': script,
    'unresolved/sitesetting.yml': setting('x_order', 'x_name,x_region') + setting('x_stop', '${FIELDS}'),
    'unresolved/page.js': script,
    'unbound/sitesetting.yml': setting('x_order', 'x_name,x_region'),
    'view/sitesetting.yml':
      setting('x_order', 'x_name,x_region') + '- name: Webapi/x_order/UseFieldsFromView\n  value: true\n',
    'view/page.js': script,
  });
  const { findings } = analyzeProject(null, {
    sourceRoots: ['other', 'exact', 'elsewhere', 'unresolved', 'unbound', 'view'].map((id) => ({
      id,
      path: path.join(root, id),
    })),
  });
  const reported = findings.filter((finding) => finding.ruleId === 'PP-API-005');
  assert.deepEqual(
    reported.map(({ file, field }) => ({ file, field })),
    [{ file: 'other/sitesetting.yml', field: 'value' }],
  );
  assert.match(reported[0].message, /Listed: x_region; sent: x_Region\.$/);
});

// @test-kind unproven: the table of a binding is read from the page code; the refusal of another letter case itself is the observation above
test('a bound navigation counts only for the table that its request addresses', (t) => {
  const setting = (table, value) => `- name: Webapi/${table}/fields\n  value: ${value}\n`;
  const send = (set, body) =>
    `fetch("/_api/${set}", { method: "POST", body: JSON.stringify({ ${body} }) }).then(() => {});\n`;
  const lower = '"x_contact@odata.bind": "/contacts(1)"';
  const upper = '"x_Contact@odata.bind": "/contacts(1)"';
  const cases = {
    // The member list holds the name as the member request sends it; the note list does not name the column at all.
    'other-table': [
      setting('x_member', 'x_name,x_contact') + setting('x_note', 'x_name'),
      send('x_members', lower) + send('x_notes', upper),
    ],
    'own-table': [setting('x_member', 'x_name,x_contact') + setting('x_note', 'x_name'), send('x_members', upper)],
    // What another list holds says nothing of a request whose table is known.
    'unresolved-other': [
      setting('x_member', 'x_name,x_contact') + setting('x_note', '${FIELDS}'),
      send('x_members', upper),
    ],
    'constant-name': [
      setting('x_member', 'x_name,x_contact') + setting('x_note', 'x_name'),
      `const OWNER = "x_Contact@odata.bind";\n` + send('x_members', '[OWNER]: "/contacts(1)"'),
    ],
    'unknown-table': [
      setting('x_member', 'x_name,x_contact') + setting('x_note', 'x_name'),
      `export const body = { ${upper} };\n`,
    ],
  };
  const files = Object.entries(cases).flatMap(([id, [settings, code]]) => [
    [`${id}/sitesetting.yml`, settings],
    [`${id}/page.js`, code],
  ]);
  const root = fixture(t, Object.fromEntries(files));
  const { findings } = analyzeProject(null, {
    sourceRoots: Object.keys(cases).map((id) => ({ id, path: path.join(root, id) })),
  });
  const reported = findings.filter(({ ruleId }) => ruleId === 'PP-API-005');
  assert.deepEqual(reported.map(({ file }) => file.split('/')[0]).toSorted(), [
    'constant-name',
    'own-table',
    'unknown-table',
    'unresolved-other',
  ]);
  for (const { message } of reported) assert.match(message, /Listed: x_contact; sent: x_Contact\.$/);
});
