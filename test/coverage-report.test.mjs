// @test-kind tooling: verifies inherited process coverage merges into LCOV with resolvable source paths.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { captureBrowserUiCoverage, injectedCoverage } from './helpers/browser-ui-coverage.mjs';
import { modelDrivenActionsUi } from '../lense/model-driven-actions-ui.mjs';
import { modelDrivenActionAvailability, runModelDrivenAction } from '../lense/model-driven-action-runner.mjs';

const c8 = fileURLToPath(new URL('../node_modules/c8/bin/c8.js', import.meta.url));

test('the hosted LCOV command overrides a constrained heap for the reporter and preserves every process hit', async (t) => {
  const workflow = parse(await fs.readFile(new URL('../.github/workflows/sonarqube.yml', import.meta.url), 'utf8'));
  const step = workflow.jobs.coverage.steps.find(({ run }) => run?.includes('c8/bin/c8.js report'));
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'paqvilo-coverage-heap-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const raw = path.join(dir, 'raw');
  await fs.mkdir(raw);
  // Load built-ins as a real test process does, so a modest number of reports exercises the heap limit.
  await fs.writeFile(
    path.join(dir, 'sample.mjs'),
    "import 'node:https';\nimport 'node:test';\nfunction hit() { return 1; }\nhit();\n",
  );
  const child = spawnSync(process.execPath, ['sample.mjs'], {
    cwd: dir,
    env: { ...process.env, NODE_V8_COVERAGE: raw },
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr);
  const [file] = await fs.readdir(raw);
  const original = path.join(raw, file);
  // Reuse the same bytes on disk. Each directory entry represents another process with one hit.
  const heap = 64;
  const count = Math.ceil((heap * 2 * 1024 * 1024) / (await fs.stat(original)).size);
  for (let index = 1; index < count; index++) await fs.link(original, path.join(raw, 'coverage-' + index + '.json'));
  const limit = /^node --max-old-space-size=(\d+) node_modules\/c8\/bin\/c8\.js report /.exec(step.run);
  const flags = limit ? ['--max-old-space-size=' + Number(limit[1])] : [];
  // Model a smaller runner default. Without the workflow's Node flag c8 exhausts this heap.
  const report = spawnSync(
    process.execPath,
    [...flags, c8, 'report', '--temp-directory', raw, '--report-dir', 'coverage', '--reporter', 'lcov'],
    {
      env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=' + heap },
      cwd: dir,
      encoding: 'utf8',
    },
  );
  assert.equal(report.status, 0, report.stderr);
  assert.ok(Number(limit[1]) > 4096, 'the hosted reports exhausted the default 4 GiB heap');
  const lines = (await fs.readFile(path.join(dir, 'coverage', 'lcov.info'), 'utf8')).split(/\r?\n/);
  assert.ok(lines.includes('SF:sample.mjs'));
  assert.ok(lines.includes('FNDA:' + count + ',hit'));
  assert.ok(lines.includes('DA:4,' + count));
});

test('injected Lense coverage moves only exact function ranges, including nested calls and missed branches', async () => {
  const file = new URL('../lense/model-driven-actions-ui.mjs', import.meta.url);
  const text = await fs.readFile(file, 'utf8');
  const body = modelDrivenActionsUi.toString();
  const wrapper = '(() => { /* 🔍 */ const run = (';
  const source = wrapper + body + '); run({}); })()';
  const inner = 'function renderIdentity()';
  const nested = body.indexOf(inner);
  assert.ok(nested > 0);
  const nestedEnd = body.indexOf('\n  }', nested) + 4;
  const rangesAt = (offset) => [
    {
      functionName: modelDrivenActionsUi.name,
      ranges: [
        { startOffset: offset, endOffset: offset + body.length, count: 1 },
        { startOffset: offset + nested, endOffset: offset + body.length - 1, count: 0 },
      ],
    },
    {
      functionName: 'renderIdentity',
      ranges: [{ startOffset: offset + nested, endOffset: offset + nestedEnd, count: 0 }],
    },
  ];
  const entry = {
    scriptId: '7',
    url: '',
    source,
    functions: [
      { functionName: '', ranges: [{ startOffset: 0, endOffset: source.length, count: 1 }] },
      ...rangesAt(wrapper.length),
    ],
  };
  assert.deepEqual(await injectedCoverage(entry), [
    {
      url: file.href,
      scriptId: '7',
      functions: [
        { functionName: '', isBlockCoverage: false, ranges: [{ startOffset: 0, endOffset: text.length, count: 0 }] },
        ...rangesAt(text.indexOf(body)),
      ],
    },
  ]);
  assert.deepEqual(await injectedCoverage({ ...entry, source: source.replace(inner, inner.toUpperCase()) }), []);
  assert.deepEqual(await injectedCoverage({ ...entry, url: 'http://127.0.0.1/host.js' }), []);
  const root = entry.functions[1];
  const coincident = { functionName: '', ranges: [root.ranges[0]], isBlockCoverage: true };
  assert.deepEqual(
    await injectedCoverage({ ...entry, functions: [coincident, ...entry.functions] }),
    await injectedCoverage(entry),
  );
  for (const endOffset of [nestedEnd, body.length + 1]) {
    const partial = { ...root, ranges: [{ startOffset: 0, endOffset, count: 1 }] };
    assert.deepEqual(await injectedCoverage({ ...entry, source: body, functions: [partial] }), []);
  }
});

test('c8 leaves a missed branch and untouched sibling at zero with browser-only and merged coverage', async (t) => {
  // Match the physical working directory c8 sees even when the temporary root is a symlink.
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'paqvilo-function-coverage-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const raw = path.join(dir, 'raw');
  await fs.mkdir(raw);
  const source = await fs.readFile(new URL('../lense/model-driven-action-runner.mjs', import.meta.url), 'utf8');
  const copy = path.join(dir, 'runner.mjs');
  await fs.writeFile(copy, source);
  const body = runModelDrivenAction.toString();
  const missed = body.indexOf('const logical =');
  assert.ok(missed > 0);
  const result = await injectedCoverage({
    scriptId: '11',
    url: '',
    source: '(' + body + ')',
    functions: [
      {
        functionName: runModelDrivenAction.name,
        isBlockCoverage: true,
        ranges: [
          { startOffset: 1, endOffset: 1 + body.length, count: 1 },
          { startOffset: 1 + missed, endOffset: body.length, count: 0 },
        ],
      },
    ],
  });
  result[0].url = pathToFileURL(copy).href;
  await fs.writeFile(path.join(raw, 'coverage-browser.json'), JSON.stringify({ result }));
  // Evaluating a function declaration twice without calling it must not count as either call.
  const unused = modelDrivenActionAvailability.toString();
  const span = { startOffset: 0, endOffset: unused.length };
  for (const scriptId of ['12', '13']) {
    const records = await injectedCoverage({
      scriptId,
      url: '',
      source: unused,
      functions: [
        { functionName: '', isBlockCoverage: true, ranges: [{ ...span, count: 1 }] },
        { functionName: modelDrivenActionAvailability.name, isBlockCoverage: false, ranges: [{ ...span, count: 0 }] },
      ],
    });
    records[0].url = pathToFileURL(copy).href;
    await fs.writeFile(path.join(raw, 'coverage-' + scriptId + '.json'), JSON.stringify({ result: records }));
  }
  const lineOf = (text) => source.slice(0, source.indexOf(text)).split('\n').length;
  for (const merge of [false, true]) {
    if (merge) {
      const child = spawnSync(process.execPath, [copy], {
        cwd: dir,
        env: { ...process.env, NODE_V8_COVERAGE: raw },
        encoding: 'utf8',
      });
      assert.equal(child.status, 0, child.stderr);
    }
    const report = spawnSync(
      process.execPath,
      [c8, 'report', '--temp-directory', raw, '--report-dir', 'coverage', '--reporter', 'lcov'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(report.status, 0, report.stderr);
    const lines = (await fs.readFile(path.join(dir, 'coverage', 'lcov.info'), 'utf8')).split(/\r?\n/);
    assert.ok(lines.includes('DA:' + lineOf('const ack =') + ',1'));
    assert.ok(lines.includes('FNDA:0,modelDrivenActionAvailability'));
    assert.ok(lines.includes('DA:' + lineOf('const REQUIREMENT_TEXT =') + ',0'));
    assert.ok(lines.includes('DA:' + lineOf('const guid =') + ',0'));
    assert.ok(lines.some((line) => line.startsWith('BRDA:' + lineOf('const logical =') + ',') && line.endsWith(',0')));
    assert.ok(
      lines.includes('DA:' + lineOf('delete host.__paqModelActionState;') + ',0'),
      'never ran disposeModelDrivenActions',
    );
  }
});

test('c8 merges inherited V8 coverage from independent child processes into source-addressed LCOV', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paqvilo-coverage-'));
  try {
    const raw = path.join(dir, 'raw');
    await fs.mkdir(raw);
    const source = path.join(dir, 'invented-source.mjs');
    await fs.writeFile(source, 'export function hit(value) {\n  if (value) return 1;\n  return 2;\n}\n');
    const sourceUrl = JSON.stringify(pathToFileURL(source).href);
    const bridge = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { spawnSync } from 'node:child_process';
         for (const value of ['true', 'false']) {
           const child = spawnSync(process.execPath, ['--input-type=module', '-e',
             'import { hit } from ' + ${JSON.stringify(sourceUrl)} + '; hit(' + value + ');'], { encoding: 'utf8' });
           if (child.status !== 0) throw new Error(child.stderr || 'Coverage child failed');
         }`,
      ],
      {
        cwd: dir,
        env: { ...process.env, NODE_V8_COVERAGE: raw },
        encoding: 'utf8',
      },
    );
    assert.equal(bridge.status, 0, bridge.stderr);
    const report = spawnSync(
      process.execPath,
      [c8, 'report', '--temp-directory', raw, '--report-dir', 'coverage', '--reporter', 'lcov'],
      {
        cwd: dir,
        encoding: 'utf8',
      },
    );
    assert.equal(report.status, 0, report.stderr);
    const lcov = await fs.readFile(path.join(dir, 'coverage', 'lcov.info'), 'utf8');
    assert.match(lcov, /SF:invented-source\.mjs\r?\n/);
    assert.match(lcov, /DA:2,[1-9]\d*/);
    assert.match(lcov, /DA:3,[1-9]\d*/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('browser coverage reports only same-origin scripts matching shipped UI sources', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paqvilo-browser-coverage-'));
  const directory = path.join(root, 'raw');
  const inherited = process.env.NODE_V8_COVERAGE;
  process.env.NODE_V8_COVERAGE = directory;
  t.after(async () => {
    if (inherited === undefined) delete process.env.NODE_V8_COVERAGE;
    else process.env.NODE_V8_COVERAGE = inherited;
    await fs.rm(root, { recursive: true, force: true });
  });
  const origin = 'http://127.0.0.1:12345';
  const file = new URL('../lense/setup/quick.mjs', import.meta.url);
  const source = await fs.readFile(file, 'utf8');
  const entry = { url: `${origin}/_setup/quick.mjs`, scriptId: '1', source, functions: [] };
  const admin = new URL('../mirage/admin/app.mjs', import.meta.url);
  const adminEntry = {
    url: `${origin}/_sim/app.mjs`,
    scriptId: '2',
    source: await fs.readFile(admin, 'utf8'),
    functions: [],
  };
  const coverage = {
    startJSCoverage: t.mock.fn(),
    stopJSCoverage: async () => [
      entry,
      adminEntry,
      { ...adminEntry, source: 'modified admin payload' },
      { ...adminEntry, url: `${origin}/__sim/missing-module.mjs` },
      { ...entry, url: 'http://127.0.0.1:23456/_setup/quick.mjs' },
      { ...entry, url: `${origin}/outside/quick.mjs` },
      { ...entry, source: `${source}\n// modified browser payload` },
    ],
  };
  const stop = await captureBrowserUiCoverage({ coverage }, origin);
  await stop();
  assert.deepEqual(
    coverage.startJSCoverage.mock.calls.map((call) => call.arguments),
    [[{ resetOnNavigation: false }]],
  );
  const reports = await fs.readdir(directory);
  assert.equal(reports.length, 1);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory, reports[0]), 'utf8')), {
    result: [
      { url: file.href, scriptId: '1', functions: [] },
      { url: admin.href, scriptId: '2', functions: [] },
    ],
  });
});
