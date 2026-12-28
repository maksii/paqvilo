// @test-kind contract: Paqvilo's own simulator administration, CLI, configuration and runtime behaviour
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveReportInputs, bootstrapReport } from '../bootstrap-report.mjs';
import { resolveTarget } from '../render-sweep.mjs';
import { TOOL_OPTIONS, parseToolArgs } from '../tool-options.mjs';
import { mirageToolHelp } from '../tool-registry.mjs';
import { assertProjectOutput } from '../lib/project-output.mjs';
import { withProcessSlot } from './process-slots.mjs';
import { settleFileTimes } from './support/file-times.mjs';

const bin = fileURLToPath(new URL('../../bin/paqvilo.mjs', import.meta.url));
// Resolves with the exit status and signal instead of rejecting, so callers can assert failures too. The test's own
// signal ends the child when the runner's --test-timeout ends the test; nothing else bounds it.
const runMirage = (args, t) =>
  withProcessSlot(
    () =>
      new Promise((resolve) =>
        execFile(
          process.execPath,
          [bin, 'mirage', ...args],
          { cwd: os.tmpdir(), encoding: 'utf8', windowsHide: true, signal: t.signal },
          (error, stdout, stderr) =>
            resolve({ status: error ? error.code : 0, signal: error?.signal ?? null, stdout, stderr }),
        ),
      ),
  );

async function fixture(t) {
  // The real path: reports name cache and state files as the OS resolves them (8.3 aliases expanded).
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'paqvilo-tool-project-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const files = {
    'portal/web-pages/home/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\n',
    'portal/web-pages/home/Home.webpage.copy.html':
      '<html><head></head><body><p>{{ "Fixture" | upcase }}</p></body></html>',
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>Synthetic</UniqueName></SolutionManifest></ImportExportXml>',
    'solution/Entities/sample_item/Entity.xml':
      '<Entity><Name>sample_item</Name><EntityInfo><entity Name="sample_item"><attributes><attribute PhysicalName="sample_name"><Type>nvarchar</Type><LogicalName>sample_name</LogicalName></attribute></attributes></entity></EntityInfo></Entity>',
    'paqvilo.config.yml':
      'sourceRoot: .\nsites:\n  synthetic:\n    source: portal\n    environments: { dev: https://synthetic.example.test }\n    mirage:\n      solutionRoots: [./solution]\n',
  };
  for (const [name, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), body);
  }
  return { root, config: path.join(root, 'paqvilo.config.yml') };
}

test('catalogue reports reuse their project cache and sweep selects the same project state', async (t) => {
  // The reuse assertions below concern files written moments ago.
  settleFileTimes(t);
  const { root, config } = await fixture(t);
  const input = await resolveReportInputs({ config, site: 'synthetic' });
  assert.equal(input.cacheFile, path.join(root, '.paqvilo/simulator/synthetic/cache/solution-sources.json'));
  const first = await bootstrapReport(input);
  const second = await bootstrapReport(await resolveReportInputs({ config, site: 'synthetic' }));
  assert.ok(first.summary.timings.cache.misses > 0);
  assert.ok(second.summary.timings.cache.hits > 0);
  assert.equal(second.summary.timings.cache.misses, 0);
  assert.deepEqual(second.tables, first.tables);
  const target = await resolveTarget({ config, site: 'synthetic' });
  assert.equal(target.stateFile, path.join(root, '.paqvilo/simulator/synthetic/state.json'));
  const uncached = await bootstrapReport(input, { noCache: true });
  assert.equal(uncached.summary.timings.cache.file, null);
  assert.equal(uncached.summary.timings.cache.hits, 0);
});

// @test-kind contract+security: generated output stays out of the installed package, also through a junction
test('generated output rejects the installed package and a junction back into it', async (t) => {
  const { root } = await fixture(t);
  const installed = path.join(root, 'node_modules/paqvilo');
  await fs.mkdir(installed, { recursive: true });
  assert.throws(
    () => assertProjectOutput(path.join(installed, '.paqvilo/cache.json'), installed),
    /inside the installed package/,
  );
  assert.doesNotThrow(() => assertProjectOutput(path.join(root, '.paqvilo/cache.json'), installed));
  const alias = path.join(root, 'aliased-package');
  await fs.symlink(installed, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(
    () => assertProjectOutput(path.join(alias, '.paqvilo/cache.json'), installed),
    /inside the installed package/,
  );
});

// @test-kind contract: catalogue option tables produce registry help accepted by each parser and execute outside the project cwd
test('catalogue option tables produce registry help accepted by each parser and execute outside the project cwd', async (t) => {
  const { root, config } = await fixture(t);
  const runs = [];
  for (const [name, definitions] of Object.entries(TOOL_OPTIONS)) {
    const help = mirageToolHelp(name);
    for (const [key, definition] of Object.entries(definitions)) {
      if (key === 'help') continue;
      assert.ok(help.includes(`--${key}`), `${name}: ${key}`);
      const value =
        definition.label === 'SITE=ENV'
          ? 'synthetic=dev'
          : definition.label === 'PORTAL=NAME'
            ? 'synthetic=fixture'
            : 'fixture';
      assert.doesNotThrow(() => parseToolArgs(name, [`--${key}`, ...(definition.type === 'string' ? [value] : [])]));
    }
    // trace reads a running runtime's /_sim/api/trace, not the catalogue: its parser and help are checked above, and
    // cli-contract.test.mjs covers its structured errors without a runtime.
    if (name === 'trace') continue;
    const args = [name, '--config', config, '--json'];
    if (name !== 'portal-matrix') args.push('--site', 'synthetic');
    if (name === 'portal-matrix') args.push('--only', 'import,bootstrap,liquid,webapi');
    runs.push(runMirage(args, t).then((result) => ({ name, result })));
  }
  for (const { name, result } of await Promise.all(runs)) {
    assert.deepEqual(
      { status: result.status, signal: result.signal },
      { status: 0, signal: null },
      `${name}: ${result.stdout}\n${result.stderr}`,
    );
    if (name !== 'portal-matrix') assert.equal(result.stderr, '', name);
    const report = JSON.parse(result.stdout);
    if (name === 'liquid-inventory') {
      assert.equal(report.format, 'standard');
      assert.equal(report.sources.total, 1);
      assert.equal(report.totals.filters, 1);
      assert.deepEqual(report.syntaxErrors, []);
    } else if (name === 'webapi-inventory') {
      assert.equal(report.format, 'standard');
      assert.ok(report.sourceCount > 0);
      assert.equal(report.fetchXml.blocksAnalysed, 0);
    } else if (name === 'render-sweep') {
      assert.equal(report.portal, 'synthetic');
      assert.equal(report.summary[0].pages, 1);
      assert.equal(report.summary[0].failures, 0);
    } else {
      assert.equal(name, 'portal-matrix');
      assert.deepEqual(report.stages, ['import', 'bootstrap', 'liquid', 'webapi']);
      const progress = result.stderr
        .trim()
        .split('\n')
        .map((line) => line.replace(/ [\d.]+ s$/, ''));
      assert.deepEqual(
        progress,
        report.stages.flatMap((stage) => [
          `[portal-matrix] synthetic: ${stage}…`,
          `[portal-matrix] synthetic: ${stage}`,
        ]),
      );
      assert.equal(report.portals.length, 1);
      assert.deepEqual(report.problems, []);
    }
  }
  assert.ok((await fs.readdir(path.join(root, '.paqvilo/portal-matrix'))).length);
});

// @test-kind contract: parity and conformance help name their real required plan options
test('parity and conformance help name their real required plan options', async (t) => {
  const { root, config } = await fixture(t);
  const missing = path.join(root, 'missing-plan.json');
  assert.ok(mirageToolHelp('parity-suite').includes('--scenarios FILE'));
  assert.ok(!mirageToolHelp('parity-suite').includes('--plan'));
  assert.ok(mirageToolHelp('liquid-conformance').includes('--suite FILE'));
  const results = await Promise.all(
    [
      [
        'parity-suite',
        '--config',
        config,
        '--site',
        'synthetic',
        '--out',
        path.join(root, '.paqvilo/parity'),
        '--scenarios',
        missing,
      ],
      ['liquid-conformance', '--suite', missing, '--json'],
    ].map((args) => runMirage(args, t)),
  );
  for (const [index, result] of results.entries()) {
    // parity-suite reports the failure on stderr with exit 1; liquid-conformance --json answers MIRAGE_FAILED with 2.
    assert.deepEqual(
      { status: result.status, signal: result.signal },
      { status: index === 1 ? 2 : 1, signal: null },
      result.stdout + result.stderr,
    );
    const message = index === 1 ? JSON.parse(result.stdout).error.message : result.stderr;
    if (index === 1) assert.equal(result.stderr, '');
    // One line naming the option and the missing file, never the raw ENOENT text.
    assert.match(message, /^--(?:scenarios|suite) file not found: .*missing.*\. Pass an existing file\.\n?$/);
    assert.doesNotMatch(message, /ENOENT/);
    assert.doesNotMatch(message, /Unknown (?:argument|option)|ERR_PARSE_ARGS/);
  }
});

test('render-sweep --strict with a path that matches no page exits 2 and shows zero pages', async (t) => {
  const { config } = await fixture(t);
  const result = await runMirage(
    [
      'render-sweep',
      '--config',
      config,
      '--site',
      'synthetic',
      '--persona',
      'anonymous',
      '--path',
      '/nothing',
      '--strict',
    ],
    t,
  );
  assert.deepEqual({ status: result.status, signal: result.signal }, { status: 2, signal: null }, result.stderr);
  assert.match(result.stdout, /Pages: 0,/);
  assert.match(result.stderr, /no page/);
});

// @test-kind contract: a local-only catalogue site (loopback http environment) sweeps locally without a live origin, as mirage serve treats it
test('render-sweep --site sweeps a local-only site whose environment is a loopback http URL', async (t) => {
  const { config } = await fixture(t);
  const text = await fs.readFile(config, 'utf8');
  await fs.writeFile(
    config,
    text.replace('{ dev: https://synthetic.example.test }', '{ local: http://127.0.0.1:8787 }'),
  );
  assert.equal((await resolveTarget({ config, site: 'synthetic' })).origin, null);
  const result = await runMirage(
    ['render-sweep', '--config', config, '--site', 'synthetic', '--persona', 'anonymous', '--json'],
    t,
  );
  assert.deepEqual({ status: result.status, signal: result.signal }, { status: 0, signal: null }, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /Live origin must be an HTTPS origin/);
});
