// @test-kind contract: the static analysis budget: default ceilings, raising them (--analysis-limit, sites.<id>.analysis.limits) up to a fixed maximum, and reporting both
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyzeProject } from '../lense/analysis/index.mjs';
import { ANALYSIS_LIMITS, ANALYSIS_LIMIT_MAXIMUMS } from '../lense/analysis/limits.mjs';
import { createFixture, tempDirSync } from './fixture.mjs';
import { writeSolutionAssetEntries } from '../mirage/lib/dataverse-solution-assets.mjs';
import { withProcessSlot } from '../mirage/test/process-slots.mjs';

const cli = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PAQVILO_')));
const run = (cwd, ...args) =>
  withProcessSlot(
    () =>
      new Promise((resolve) => {
        execFile(
          process.execPath,
          [cli, ...args],
          { cwd, env, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
          (error, stdout, stderr) => resolve({ status: error?.code ?? 0, stdout, stderr }),
        );
      }),
  );

/** An invented source with `count` small pages, one more than the default files ceiling by default. */
function pages(t, count = ANALYSIS_LIMITS.files + 1) {
  const root = tempDirSync('paq-analysis-budget-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (let index = 0; index < count; index++) fs.writeFileSync(path.join(root, `p${index}.html`), '<p>invented</p>');
  return root;
}

test('a source over the default files ceiling is incomplete and names it; a raised ceiling completes and is reported', (t) => {
  const root = pages(t);
  const bounded = analyzeProject(root);
  assert.equal(bounded.complete, false);
  assert.equal(bounded.verdict, 'incomplete');
  assert.equal(bounded.coverage.files, ANALYSIS_LIMITS.files);
  assert.deepEqual(bounded.coverage.exhaustedLimits, ['files']);
  assert.deepEqual(bounded.coverage.limitOverrides, []);
  const raised = analyzeProject(root, {
    limits: { files: ANALYSIS_LIMITS.files + 1 },
    limitSources: { files: '--analysis-limit' },
  });
  assert.equal(raised.complete, true);
  assert.equal(raised.coverage.files, ANALYSIS_LIMITS.files + 1);
  assert.deepEqual(raised.coverage.exhaustedLimits, []);
  assert.deepEqual(raised.coverage.limitOverrides, [
    { limit: 'files', value: ANALYSIS_LIMITS.files + 1, default: ANALYSIS_LIMITS.files, source: '--analysis-limit' },
  ]);
});

test('a raised ceiling that the source still exceeds is incomplete and names it', (t) => {
  const root = pages(t, 12);
  const analysis = analyzeProject(root, { limits: { files: 11 } });
  assert.equal(analysis.complete, false);
  assert.deepEqual(analysis.coverage.exhaustedLimits, ['files']);
  assert.equal(analysis.coverage.limitOverrides[0].source, 'caller');
});

test('no ceiling can be raised past its maximum, through the API, the command line or the catalogue', async (t) => {
  const root = pages(t, 1);
  for (const [key, maximum] of Object.entries(ANALYSIS_LIMIT_MAXIMUMS)) {
    assert.equal(analyzeProject(root, { limits: { [key]: maximum } }).coverage.limits[key], maximum);
    assert.throws(() => analyzeProject(root, { limits: { [key]: maximum + 1 } }), /Invalid static analysis limit/);
  }
  // The catalogue's site budget is checked when the catalogue loads, before any source is read.
  const config = path.join(root, 'paqvilo.config.yml');
  fs.writeFileSync(
    config,
    `sites:\n  example:\n    source: .\n    environments:\n      local:\n        url: http://127.0.0.1:9\n    analysis:\n      limits:\n        files: ${ANALYSIS_LIMIT_MAXIMUMS.files + 1}\n`,
  );
  const catalogue = await run(root, 'analyze', '--config', config, '--json');
  assert.equal(catalogue.status, 1, catalogue.stdout);
  assert.match(
    catalogue.stdout,
    new RegExp(
      `sites\\.example\\.analysis\\.limits files must be an integer from 1 to ${ANALYSIS_LIMIT_MAXIMUMS.files}`,
    ),
  );
  const refused = await run(
    root,
    'analyze',
    '--source',
    root,
    '--analysis-limit',
    `files=${ANALYSIS_LIMIT_MAXIMUMS.files + 1}`,
    '--json',
  );
  assert.equal(refused.status, 1, refused.stderr);
  assert.equal(JSON.parse(refused.stdout).error.code, 'invalid_argument');
  for (const value of ['files', 'files=', 'files=0', 'unknown=5', 'files=1.5']) {
    const result = await run(root, 'analyze', '--source', root, '--analysis-limit', value, '--json');
    assert.equal(result.status, 1, `${value}: ${result.stdout}`);
    assert.equal(JSON.parse(result.stdout).error.code, 'invalid_argument', value);
  }
});

test('analyze and doctor take the budget from the catalogue site, and --analysis-limit over it', async (t) => {
  const fx = createFixture();
  t.after(() => fx.cleanup());
  const config = path.join(fx.dir, 'paqvilo.config.yml');
  fs.writeFileSync(
    config,
    'sites:\n  example:\n    source: .\n    environments:\n      local:\n        url: http://127.0.0.1:9\n    analysis:\n      limits:\n        directories: 20000\n        totalBytes: 134217728\n',
  );
  const analyzed = await run(
    fx.dir,
    'analyze',
    '--config',
    config,
    '--analysis-limit',
    'totalBytes=268435456',
    '--fail-on',
    'none',
    '--json',
  );
  const overrides = JSON.parse(analyzed.stdout).reports[0].analysis.coverage.limitOverrides;
  assert.deepEqual(overrides, [
    { limit: 'directories', value: 20000, default: 50000, source: 'sites.example.analysis.limits' },
    { limit: 'totalBytes', value: 268435456, default: ANALYSIS_LIMITS.totalBytes, source: '--analysis-limit' },
  ]);
  const doctor = await run(fx.dir, 'lense', 'doctor', '--config', config, '--analysis-limit', 'files=20000', '--json');
  const report = JSON.parse(doctor.stdout);
  const reported = (report.reports?.[0] ?? report).analysis.coverage.limitOverrides;
  assert.deepEqual(
    reported.map(({ limit, source }) => [limit, source]),
    [
      ['files', '--analysis-limit'],
      ['directories', 'sites.example.analysis.limits'],
      ['totalBytes', 'sites.example.analysis.limits'],
    ],
  );
});

test('a total budget raised past the archive reader ceiling still inspects Solution packages', (t) => {
  const root = tempDirSync('paq-analysis-budget-archive-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'Other'), { recursive: true });
  fs.mkdirSync(path.join(root, 'CanvasApps'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'Other', 'Solution.xml'),
    '<ImportExportXml><SolutionManifest><UniqueName>Invented</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  );
  fs.writeFileSync(
    path.join(root, 'CanvasApps', 'x_app_DocumentUri.msapp'),
    writeSolutionAssetEntries([
      { name: 'Src/App.pa.yaml', data: Buffer.from('App:\n  Properties:\n    OnStart: =1\n') },
    ]),
  );
  for (const totalBytes of [ANALYSIS_LIMITS.totalBytes, ANALYSIS_LIMIT_MAXIMUMS.totalBytes]) {
    const analysis = analyzeProject(root, { limits: { totalBytes } });
    assert.deepEqual(analysis.coverage.skipped, [], `totalBytes ${totalBytes}`);
    assert.equal(analysis.complete, true, `totalBytes ${totalBytes}`);
  }
});

/** An invented Solution root holding one packed Canvas app with the given members. */
function packedApp(t, members) {
  const root = tempDirSync('paq-analysis-budget-member-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'Other'), { recursive: true });
  fs.mkdirSync(path.join(root, 'CanvasApps'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'Other', 'Solution.xml'),
    '<ImportExportXml><SolutionManifest><UniqueName>Invented</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  );
  const file = path.join(root, 'CanvasApps', 'x_DocumentUri.msapp');
  fs.writeFileSync(file, Buffer.isBuffer(members) ? members : writeSolutionAssetEntries(members));
  return root;
}
const archiveSkips = (analysis) => analysis.coverage.skipped.filter((skip) => skip.file.endsWith('.msapp'));

test('a package member past the file ceiling names the ceiling; raising it inspects the package', (t) => {
  const root = packedApp(t, [{ name: 'DataSources.json', data: Buffer.from(`[${' '.repeat(3 * 1024 * 1024)}]`) }]);
  const bounded = analyzeProject(root);
  assert.deepEqual(archiveSkips(bounded), [{ file: 'CanvasApps/x_DocumentUri.msapp', reason: 'file-size-limit' }]);
  assert.deepEqual(bounded.coverage.exhaustedLimits, ['fileBytes']);
  const raised = analyzeProject(root, { limits: { fileBytes: 4 * 1024 * 1024 } });
  assert.deepEqual(archiveSkips(raised), []);
});

test('a package member past the file maximum says to supply unpacked sources; a malformed package stays unreadable', async (t) => {
  const maximum = ANALYSIS_LIMIT_MAXIMUMS.fileBytes;
  const root = packedApp(t, [{ name: 'DataSources.json', data: Buffer.alloc(maximum + 1, 0x20) }]);
  const analysis = analyzeProject(root, { limits: { fileBytes: maximum } });
  assert.deepEqual(archiveSkips(analysis), [{ file: 'CanvasApps/x_DocumentUri.msapp', reason: 'file-size-limit' }]);
  assert.deepEqual(analysis.coverage.exhaustedLimits, ['fileBytes']);
  const text = await run(root, 'analyze', '--source', root, '--analysis-limit', `fileBytes=${maximum}`);
  assert.match(
    text.stdout,
    /x_DocumentUri\.msapp: file-size-limit \(the fileBytes ceiling is at its maximum \d+; supply unpacked/,
  );
  const malformed = packedApp(t, Buffer.from('PK\u0003\u0004 not a complete archive'));
  const unreadable = analyzeProject(malformed);
  assert.deepEqual(archiveSkips(unreadable), [
    { file: 'CanvasApps/x_DocumentUri.msapp', reason: 'unreadable-or-unsupported-archive' },
  ]);
  assert.deepEqual(unreadable.coverage.exhaustedLimits, []);
});

test('a package with more members than the budget or the archive reader accepts names that ceiling', (t) => {
  const members = Array.from({ length: 50 }, (_, index) => ({ name: `m/${index}.json`, data: Buffer.from('{}') }));
  const budget = analyzeProject(packedApp(t, members), { limits: { entries: 30 } });
  assert.deepEqual(archiveSkips(budget), [{ file: 'CanvasApps/x_DocumentUri.msapp', reason: 'entry-count-limit' }]);
  assert.deepEqual(budget.coverage.exhaustedLimits, ['entries']);
  // An end-of-directory record declaring more members than the reader's own ceiling; raising the budget cannot help.
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(10001, 8);
  end.writeUInt16LE(10001, 10);
  const reader = analyzeProject(packedApp(t, end), { limits: { entries: 200000 } });
  assert.deepEqual(archiveSkips(reader), [{ file: 'CanvasApps/x_DocumentUri.msapp', reason: 'archive-reader-limit' }]);
  assert.deepEqual(reader.coverage.exhaustedLimits, []);
});

test('a catalogue can raise separate XML and Canvas limits without changing default scans', async (t) => {
  const { randomBytes } = await import('node:crypto');
  const { scanSolutionSources } = await import('../mirage/lib/solution-schema.mjs');
  const { loadConfig } = await import('../lense/config.mjs');
  const { runtimeOptions } = await import('../mirage/lib/config-keys.mjs');
  const MiB = 1024 * 1024;
  const root = packedApp(t, [
    { name: 'Src/App.pa.yaml', data: Buffer.from('App:\n  Properties:\n    OnStart: =1\n') },
    { name: 'Src/Home.pa.yaml', data: Buffer.from('Screens:\n  Home:\n    Properties:\n      Fill: =Color.White\n') },
    ...Array.from({ length: 7 }, (_, i) => ({ name: 'opaque/' + i + '.bin', data: randomBytes(5 * MiB) })),
  ]);
  fs.writeFileSync(
    path.join(root, 'Other', 'Customizations.xml'),
    '<ImportExportXml>' + ' '.repeat(20 * MiB) + '</ImportExportXml>',
  );
  fs.mkdirSync(path.join(root, 'web-pages'));
  const limits = { fileBytes: 24 * MiB, archiveBytes: 36 * MiB, totalBytes: 128 * MiB };
  const config = path.join(root, 'paqvilo.config.yml');
  fs.writeFileSync(
    config,
    JSON.stringify({
      defaults: { analysis: { limits } },
      sites: { example: { source: '.', environments: { local: { url: 'http://127.0.0.1:9' } } } },
    }),
  );
  const bounded = analyzeProject(root);
  assert.equal(bounded.complete, false);
  assert.equal(bounded.coverage.skipped.filter((skip) => /Customizations.xml|\.msapp/.test(skip.file)).length, 2);
  const initial = await scanSolutionSources([root]);
  assert.ok(initial.diagnostics.some((d) => d.code === 'SOLUTION_CANVAS_MSAPP_TOO_LARGE'));
  const cliResult = await run(root, 'analyze', '--config', config, '--json');
  assert.equal(cliResult.status, 0, cliResult.stdout.slice(0, 1000));
  const { analysis } = JSON.parse(cliResult.stdout).reports[0];
  assert.equal(analysis.complete, true, JSON.stringify(analysis.coverage));
  assert.ok(analysis.coverage.domains.some((d) => d.domain === 'canvas' && d.recognized > 0));
  const legacy = analyzeProject(root, { limits: { fileBytes: limits.archiveBytes, totalBytes: limits.totalBytes } });
  assert.equal(legacy.complete, true, 'An existing fileBytes override still covers archives');
  assert.equal(legacy.coverage.limits.archiveBytes, limits.archiveBytes);
  const { mirageConfig } = await loadConfig({ config });
  const { analysisLimits } = runtimeOptions({ catalogue: mirageConfig });
  assert.deepEqual(analysisLimits, limits);
  const raised = await scanSolutionSources([root], { previous: initial, cache: initial.cache, analysisLimits });
  assert.deepEqual(raised.inventory.find((i) => i.component === 'canvasapp').canvas.screens, ['Home']);
  assert.ok(!raised.diagnostics.some((d) => d.code === 'SOLUTION_CANVAS_MSAPP_TOO_LARGE'));
  const restored = await scanSolutionSources([root], { previous: raised, cache: initial.cache });
  assert.ok(restored.diagnostics.some((d) => d.code === 'SOLUTION_CANVAS_MSAPP_TOO_LARGE'));
});

test('doctor and analyze distinguish an empty PAC component from invalid content', async (t) => {
  const root = tempDirSync('paq-component-doctor-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = '11111111-1111-4111-8111-111111111111';
  const file = path.join(root, 'powerpagecomponents', id, 'powerpagecomponent.xml');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const config = path.join(root, 'paqvilo.config.yml');
  fs.writeFileSync(
    config,
    JSON.stringify({
      sites: { example: { source: '.', environments: { local: { url: 'http://127.0.0.1:9' } } } },
    }),
  );
  for (const content of ['', 'bad-json', '<broken>']) {
    fs.writeFileSync(
      file,
      `<powerpagecomponent powerpagecomponentid="${id}"><powerpagecomponenttype>8</powerpagecomponenttype><content>${content}</content></powerpagecomponent>`,
    );
    for (const args of [['lense', 'doctor'], ['analyze']]) {
      const result = await run(root, ...args, '--config', config, '--json');
      const report = JSON.parse(result.stdout);
      const analysis = (report.reports?.[0] ?? report).analysis;
      assert.equal(analysis.complete, !content, result.stdout.slice(0, 1000));
      assert.equal(
        analysis.findings.some((f) => f.ruleId === 'PAQ-SOURCE-001'),
        Boolean(content),
      );
    }
  }
});
