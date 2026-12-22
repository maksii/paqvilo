// @test-kind contract: Lense Mirage inspect keeps the runtime CLI's inspection reports, exit statuses and failure reasons.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanSolutionSources } from '../mirage/lib/solution-schema.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../mirage/testing/owned-fixture.mjs';
import { createFixture, FILES } from './fixture.mjs';
import { runToolkit, runToolkitIn } from './toolkit-cli.mjs';
import { settledClockEnv } from '../mirage/test/support/file-times.mjs';
import { inspectProcessResult } from '../lense/commands/mirage.mjs';

test('Lense Mirage inspect retains invalid-source diagnostic reports and the failing exit status', async (t) => {
  const fixture = createFixture();
  t.after(fixture.cleanup);
  fixture.write('broken.sitesetting.yml', 'adx_name: [unterminated\n');
  const config = fixture.file('inspect-catalogue.yml');
  fs.writeFileSync(
    config,
    JSON.stringify({
      sourceRoot: fixture.dir,
      sites: { invented: { source: '.', environments: { local: 'http://127.0.0.1:8787' } } },
    }),
  );
  // runToolkit's hang guard leaves room for a loaded machine, where one inspect has taken longer than 15 s.
  const run = (...args) => runToolkit('mirage', 'inspect', '--config', config, ...args);
  const [result, human] = await Promise.all([run('--json'), run()]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.command, 'mirage');
  assert.equal(report.action, 'inspect');
  assert.equal(report.ok, false);
  assert.equal(report.offline, true);
  assert.deepEqual(report.writesFiles, []);
  assert.deepEqual(
    report.pages.map((page) => page.url).sort(),
    ['/', '/', '/about-us/', '/scripts/'],
    'the fixture pages are still reported beside the diagnostic',
  );
  assert.ok(
    report.diagnostics.some(
      (item) => item.code === 'invalid-yaml' && path.basename(item.file) === 'broken.sitesetting.yml',
    ),
  );
  assert.ok(report.errors.some((item) => item.code === 'invalid-yaml' && typeof item.message === 'string'));
  assert.equal(human.status, 1, `stdout: ${human.stdout}\nstderr: ${human.stderr}`);
  assert.ok(human.stdout, `inspect returned no report (status ${human.status}); stderr: ${human.stderr}`);
  assert.ok(JSON.parse(human.stdout).diagnostics.some((item) => item.code === 'invalid-yaml'));
  fs.unlinkSync(fixture.file('broken.sitesetting.yml'));
  const healthy = await run('--json');
  assert.equal(healthy.status, 0, healthy.stdout + healthy.stderr);
  assert.equal(JSON.parse(healthy.stdout).ok, true);
  assert.deepEqual(JSON.parse(healthy.stdout).errors, []);
});

test('inspect parses a Solution file once, or not at all when a start has stored its result, and writes no file', async (t) => {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-inspect-cache-'));
  ownedFixture(t).add(() => removeFixtureDirectory(dir));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  // The Solution lies beside the repository of the portal, where inspect finds it.
  fs.mkdirSync(path.join(dir, 'site', '.git'), { recursive: true });
  for (const [file, text] of Object.entries(FILES)) write(path.join('site/portal', file), text);
  write(
    'solution/Other/Solution.xml',
    '<ImportExportXml><SolutionManifest><UniqueName>InventedInspect</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  );
  write(
    'solution/Entities/x_item/Entity.xml',
    '<Entity><Name>x_item</Name><EntityInfo><entity Name="x_item"><EntitySetName>x_items</EntitySetName><attributes><attribute PhysicalName="x_itemid"><Name>x_itemid</Name><LogicalName>x_itemid</LogicalName><Type>primarykey</Type></attribute></attributes></entity></EntityInfo></Entity>',
  );
  write(
    'catalogue.yml',
    JSON.stringify({
      sourceRoot: '.',
      sites: { invented: { source: 'site/portal', environments: { local: 'http://127.0.0.1:8787' } } },
    }),
  );
  const files = () =>
    fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .sort()
      .map((file) => [file, fs.statSync(file).mtimeMs, fs.readFileSync(file, 'utf8')]);
  const inspect = async () => {
    const before = files();
    // The files count as settled: one written less than two seconds ago is always read again.
    const command = ['mirage', 'inspect', '--config', path.join(dir, 'catalogue.yml'), '--json'];
    const result = await runToolkitIn(settledClockEnv, ...command);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(files(), before, 'inspect writes no file');
    const { cache, ...solutionData } = JSON.parse(result.stdout).solutionData;
    return { cache, report: { ...JSON.parse(result.stdout), solutionData } };
  };
  const first = await inspect();
  assert.equal(first.report.solutionLayers[0], 'InventedInspect');
  assert.equal(first.cache.misses, 0, 'the search for the Solution already parsed its files');

  // What a start stores: here a result the source does not have, to see which of the two is read.
  const cacheFile = path.join(dir, '.paqvilo/simulator/invented/cache/solution-sources.json');
  const scan = await scanSolutionSources([path.join(dir, 'solution')], { cacheFile });
  await scan.cache.save();
  assert.deepEqual((await inspect()).report, first.report);
  const stored = fs.readFileSync(cacheFile, 'utf8');
  assert.match(stored, /InventedInspect/);
  fs.writeFileSync(cacheFile, stored.replaceAll('InventedInspect', 'StoredInspect'));
  assert.equal((await inspect()).report.solutionLayers[0], 'StoredInspect');

  // A stored result of another version of the file, or a file that is no cache, is not used.
  const manifest = path.join(dir, 'solution/Other/Solution.xml');
  fs.writeFileSync(manifest, fs.readFileSync(manifest, 'utf8').replace('InventedInspect', 'ChangedInspect'));
  assert.equal((await inspect()).report.solutionLayers[0], 'ChangedInspect');
  fs.writeFileSync(cacheFile, 'not a cache');
  assert.equal((await inspect()).report.solutionLayers[0], 'ChangedInspect');
});

test('inspection report parsing distinguishes source diagnostics from crashes and corrupt output', () => {
  const report = {
    sourceDir: 'invented',
    pages: [{ id: 'home' }],
    diagnostics: [{ code: 'invalid-yaml', message: 'Broken source' }],
  };
  assert.equal(inspectProcessResult({ status: 1, stdout: JSON.stringify(report), stderr: '' }).exitCode, 1);
  const project = { configFile: 'invented.yml', portals: [report] };
  assert.equal(
    inspectProcessResult({ status: 1, stdout: JSON.stringify(project), stderr: '' }).errors[0].code,
    'invalid-yaml',
  );
  assert.throws(
    () => inspectProcessResult({ status: 1, stdout: '', stderr: 'Runtime unavailable' }),
    /Runtime unavailable/,
  );
  assert.throws(
    () =>
      inspectProcessResult({
        status: 1,
        stdout: JSON.stringify({ ...report, diagnostics: [] }),
        stderr: 'Runtime unavailable after inspection',
      }),
    /Runtime unavailable after inspection/,
  );
  assert.throws(() => inspectProcessResult({ status: 0, stdout: 'not json' }), /invalid JSON/);
  assert.throws(() => inspectProcessResult({ status: 0, stdout: 'null' }), /invalid inspection report/);
  assert.throws(
    () => inspectProcessResult({ status: 0, stdout: JSON.stringify({ configFile: 'invented', portals: [null] }) }),
    /invalid inspection report/,
  );
  assert.throws(
    () => inspectProcessResult({ status: null, signal: 'SIGTERM', stdout: JSON.stringify(report) }),
    /terminated by SIGTERM/,
  );
});

// @test-kind contract: a failed inspection names the runtime CLI's own JSON-reported reason, not only its exit status
test('a failed inspection surfaces the reason the runtime CLI reported in its JSON failure document', () => {
  const reason = '"invented/sources/portal" (source of site "portal") does not exist';
  const stdout = JSON.stringify({ schemaVersion: 1, ok: false, error: { code: 'command_failed', message: reason } });
  assert.throws(
    () => inspectProcessResult({ status: 1, stdout, stderr: '' }),
    (error) => error.message === reason,
  );
  // A reason on stderr still wins, and without any reason the exit status is named.
  assert.throws(
    () => inspectProcessResult({ status: 1, stdout, stderr: 'Runtime unavailable' }),
    /^Error: Runtime unavailable$/,
  );
  assert.throws(
    () => inspectProcessResult({ status: 1, stdout: '{}', stderr: '' }),
    /^Error: Mirage inspect exited with 1$/,
  );
});
