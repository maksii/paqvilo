// @test-kind tooling: the local CodeQL scan reuses a stored result only for identical analysed files, configuration and bundle, only of the pinned bundle, and never for C#
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDirSync } from './fixture.mjs';
import { CODEQL_BUNDLE, codeqlGate, configIgnores, dismissedKeys } from '../scripts/codeql.mjs';

const languages = ['actions', 'csharp', 'javascript-typescript'];
// C# is analysed in every scan; the others reuse a stored result.
const reused = ['actions', 'javascript-typescript'];
const configuration = "paths-ignore:\n  - test\n  - '**/*.test.*'\n";
const invented = () => ({
  '.github/codeql/javascript.yml': configuration,
  '.github/workflows/ci.yml': 'name: invented\n',
  'docs/guide.md': '# Invented guide\n',
  'lense/a.mjs': 'export const a = 1;\n',
  'lense/a.test.mjs': 'import "./a.mjs";\n',
  'plugins/Invented.cs': 'class Invented {}\n',
  'test/a.test.mjs': 'import "../lense/a.mjs";\n',
});
const finding = {
  ruleId: 'js/invented',
  message: { text: 'Invented finding' },
  locations: [
    { physicalLocation: { artifactLocation: { uri: 'lense/a.mjs' }, region: { startLine: 1, startColumn: 1 } } },
  ],
  partialFingerprints: { primaryLocationLineHash: 'invented:1' },
};
// The keys GitHub's dismissal of that finding yields, through the gate's own matching.
const dismissed = () =>
  dismissedKeys(
    { runs: [{ results: [finding] }] },
    [
      {
        state: 'dismissed',
        rule: { id: 'js/invented' },
        most_recent_instance: { commit_sha: 'invented', location: { path: 'lense/a.mjs', start_line: 1 } },
      },
    ],
    'invented',
  );

function checkout(t) {
  const root = tempDirSync('paq-codeql-reuse-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
/** One scan of an invented tree with a recording stand-in for the CodeQL CLI. */
async function scan(root, files, { env = {}, keys = new Set(), results = [], csharp = [], failing, ...options } = {}) {
  const commands = [],
    logs = [],
    asked = [];
  const run = codeqlGate({
    checkout: root,
    env,
    // One CPU: the languages run one after another (codeql-concurrency covers the shared scan).
    cpus: 1,
    executable: async (options) => {
      asked.push(options);
      return path.join(root, 'tools', 'codeql', 'codeql');
    },
    dismissals: () => keys,
    log: (text) => logs.push(text),
    report: () => {},
    snapshot(source) {
      for (const [file, content] of Object.entries(files)) {
        if (content === undefined) continue; // A file the changed tree no longer has.
        fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
        fs.writeFileSync(path.join(source, file), content);
      }
      return 'invented-index';
    },
    execute: async (_command, args) => {
      const language = path.basename(args[2]).slice(3);
      commands.push(`${args[1]} ${language}`);
      if (failing === commands.at(-1)) throw new Error('invented interruption');
      if (args[1] === 'analyze') {
        const output = args.find((arg) => arg.startsWith('--output=')).slice('--output='.length);
        const found = { 'javascript-typescript': results, csharp }[language] ?? [];
        fs.writeFileSync(output, JSON.stringify({ runs: [{ results: found }] }));
      }
      return '';
    },
    ...options,
  });
  let outcome, failure;
  try {
    outcome = await run;
  } catch (error) {
    failure = error;
  }
  const work = outcome?.work ?? /CodeQL evidence: (.*)$/.exec(failure.message)[1];
  const report = JSON.parse(fs.readFileSync(path.join(work, 'report.json'), 'utf8'));
  const analyses = Object.fromEntries(report.analyses.map((analysis) => [analysis.language, analysis]));
  return { commands, logs, work, report, analyses, failure, run: path.basename(work), cli: asked[0] };
}
const fresh = (...names) => names.flatMap((language) => [`create ${language}`, `analyze ${language}`]);
const store = (root) => path.join(root, '.paqvilo', 'ci', 'codeql-results');

test('an unchanged analysed tree reuses the stored result of every reused language and says which run it came from', async (t) => {
  const root = checkout(t);
  const first = await scan(root, invented());
  assert.deepEqual(first.commands, fresh(...languages));
  assert.equal(first.report.reuse, true);
  for (const language of languages) assert.equal(first.analyses[language].reused, undefined);
  for (const language of reused) assert.match(first.analyses[language].inputs.key, /^[a-f0-9]{64}$/);
  // Markdown and the ignored test files are not among the JavaScript inputs.
  assert.equal(first.analyses['javascript-typescript'].inputs.files, 4);
  assert.equal(first.analyses.actions.inputs.files, 6);
  // The next scan removes the folder of this one, so its SARIF files are read now.
  const firstSarif = Object.fromEntries(
    reused.map((language) => [
      language,
      fs.readFileSync(path.join(first.work, first.analyses[language].sarif), 'utf8'),
    ]),
  );

  const second = await scan(root, invented());
  assert.equal(second.failure, undefined);
  assert.deepEqual(second.commands, fresh('csharp'));
  assert.equal(second.report.status, 'complete');
  assert.notEqual(second.run, first.run);
  for (const language of reused) {
    const analysis = second.analyses[language];
    assert.equal(analysis.status, 'complete');
    assert.equal(analysis.reused.run, first.run);
    assert.equal(analysis.inputs.key, first.analyses[language].inputs.key);
    assert.equal(analysis.database, undefined);
    assert.equal(analysis.createMs, undefined);
    assert.equal(analysis.analyzeMs, undefined);
    assert.equal(fs.readFileSync(path.join(second.work, analysis.sarif), 'utf8'), firstSarif[language]);
    assert.ok(
      second.logs.some((line) => line.includes(`${language}: reused the analysis of ${first.run}`)),
      second.logs.join('\n'),
    );
  }
  // The stored result does not depend on the run folder it came from, which the second scan removed.
  assert.equal(fs.existsSync(first.work), false);
  const third = await scan(root, invented());
  assert.deepEqual(third.commands, fresh('csharp'));
  assert.equal(third.analyses.actions.reused.run, first.run);
});

test('a changed analysed file is analysed again and a changed ignored file is not', async (t) => {
  const root = checkout(t);
  await scan(root, invented());

  const product = await scan(root, { ...invented(), 'lense/a.mjs': 'export const a = 2;\n' });
  assert.deepEqual(product.commands, fresh(...languages));

  // Test code is outside the JavaScript analysis; the other languages have no configuration and read the whole tree.
  const tests = { ...invented(), 'test/a.test.mjs': '// changed\n', 'lense/a.test.mjs': '// changed\n' };
  const ignored = await scan(root, { ...tests, 'test/new/helper.mjs': 'export {};\n' });
  assert.deepEqual(ignored.commands, fresh('actions', 'csharp'));
  assert.equal(ignored.analyses['javascript-typescript'].reused.run !== undefined, true);

  const documents = await scan(root, { ...invented(), 'docs/guide.md': '# Changed\n', 'docs/new.md': 'new\n' });
  assert.deepEqual(documents.commands, fresh('csharp'));

  const added = await scan(root, { ...invented(), 'lense/b.mjs': 'export const b = 1;\n' });
  assert.deepEqual(added.commands, fresh(...languages));
  const renamed = await scan(root, { ...invented(), 'lense/a.mjs': undefined, 'lense/c.mjs': 'export const a = 1;\n' });
  assert.deepEqual(renamed.commands, fresh(...languages));
  for (const run of [product, ignored, documents, added, renamed]) assert.equal(run.failure, undefined);
});

test('a changed configuration or bundle is analysed again', async (t) => {
  const root = checkout(t);
  await scan(root, invented());

  const narrowed = { ...invented(), '.github/codeql/javascript.yml': 'paths-ignore:\n  - test\n' };
  assert.deepEqual((await scan(root, narrowed)).commands, fresh(...languages));
  // A file the changed configuration no longer ignores is an input of the new analysis.
  const exposed = await scan(root, { ...narrowed, 'lense/a.test.mjs': '// changed\n' });
  assert.ok(exposed.commands.includes('analyze javascript-typescript'));

  const assets = { ...CODEQL_BUNDLE.assets, [process.platform]: ['invented.tar.gz', 'f'.repeat(64)] };
  const bundled = await scan(root, invented(), { bundle: { ...CODEQL_BUNDLE, assets } });
  assert.deepEqual(bundled.commands, fresh(...languages));
  const versioned = await scan(root, invented(), { bundle: { ...CODEQL_BUNDLE, version: '0.0.0' } });
  assert.deepEqual(versioned.commands, fresh(...languages));
  const platform = await scan(root, invented(), { platform: 'invented-platform' });
  assert.deepEqual(platform.commands, fresh(...languages));
  assert.deepEqual((await scan(root, invented())).commands, fresh('csharp'));
});

test('a missing, truncated or altered stored result is analysed again and replaced', async (t) => {
  const root = checkout(t);
  const first = await scan(root, invented());
  const key = first.analyses['javascript-typescript'].inputs.key;
  const sarif = path.join(store(root), `${key}.sarif`),
    entry = path.join(store(root), `${key}.json`);
  const damage = [
    () => fs.writeFileSync(sarif, '{"runs":'),
    () => fs.writeFileSync(sarif, JSON.stringify({ runs: [{ results: [finding] }] })),
    () => fs.rmSync(sarif),
    () => fs.writeFileSync(entry, '{'),
    () => fs.rmSync(entry),
    () => fs.writeFileSync(entry, JSON.stringify({ ...JSON.parse(fs.readFileSync(entry, 'utf8')), key: 'other' })),
    () =>
      fs.writeFileSync(entry, JSON.stringify({ ...JSON.parse(fs.readFileSync(entry, 'utf8')), language: 'csharp' })),
  ];
  for (const [index, apply] of damage.entries()) {
    apply();
    const repaired = await scan(root, invented());
    assert.deepEqual(repaired.commands, fresh('csharp', 'javascript-typescript'), `damage ${index}`);
    assert.equal(repaired.failure, undefined);
    const again = await scan(root, invented());
    assert.deepEqual(again.commands, fresh('csharp'), `damage ${index}`);
    assert.equal(again.analyses['javascript-typescript'].reused.run, repaired.run);
  }
});

test('a reused result is matched against the dismissals of this run', async (t) => {
  const root = checkout(t);
  // A complete analysis is stored whatever it found: the open finding fails the gate each time it is reused.
  const open = await scan(root, invented(), { results: [finding] });
  assert.match(open.failure.message, /CodeQL reports 1 finding/);
  assert.equal(open.report.status, 'failed');
  const stillOpen = await scan(root, invented(), { results: [finding] });
  assert.deepEqual(stillOpen.commands, fresh('csharp'));
  assert.match(stillOpen.failure.message, /CodeQL reports 1 finding/);
  assert.equal(stillOpen.analyses['javascript-typescript'].undismissed, 1);

  const accepted = await scan(root, invented(), { keys: dismissed() });
  assert.deepEqual(accepted.commands, fresh('csharp'));
  assert.equal(accepted.failure, undefined);
  assert.equal(accepted.analyses['javascript-typescript'].undismissed, 0);

  // The dismissal was withdrawn on GitHub: the same stored result fails again.
  const withdrawn = await scan(root, invented());
  assert.deepEqual(withdrawn.commands, fresh('csharp'));
  assert.match(withdrawn.failure.message, /CodeQL reports 1 finding/);
  assert.equal(withdrawn.report.status, 'failed');
  assert.equal(withdrawn.analyses['javascript-typescript'].reused.run, open.run);
  assert.equal(withdrawn.analyses['javascript-typescript'].undismissed, 1);
});

test('an analysis that did not finish is never stored', async (t) => {
  const root = checkout(t);
  for (const failing of ['create javascript-typescript', 'analyze javascript-typescript']) {
    const interrupted = await scan(root, invented(), { failing });
    assert.match(interrupted.failure.message, /invented interruption/);
    assert.equal(interrupted.report.status, 'failed');
  }
  assert.deepEqual(
    fs.readdirSync(store(root)).filter((name) => name.includes('.tmp-')),
    [],
  );
  // The reused language that completed before the interruption is reused; the interrupted one runs.
  const next = await scan(root, invented());
  assert.deepEqual(next.commands, fresh('csharp', 'javascript-typescript'));
  assert.equal(next.analyses.actions.reused !== undefined, true);
  assert.equal(next.failure, undefined);
});

test('PAQ_CODEQL_REUSE=0 analyses again and the hosted workflow neither reuses nor stores', async (t) => {
  const root = checkout(t);
  const hosted = await scan(root, invented(), { env: { GITHUB_ACTIONS: 'true' } });
  assert.deepEqual(hosted.commands, fresh(...languages));
  assert.equal(hosted.report.reuse, false);
  assert.equal(hosted.analyses.actions.inputs, undefined);
  assert.equal(fs.existsSync(store(root)), false);

  const first = await scan(root, invented());
  assert.deepEqual(first.commands, fresh(...languages));
  const off = await scan(root, invented(), { env: { PAQ_CODEQL_REUSE: '0' } });
  assert.deepEqual(off.commands, fresh(...languages));
  assert.equal(off.report.reuse, false);
  assert.equal(off.analyses.actions.reused, undefined);
  // The forced analysis replaces the stored result.
  const on = await scan(root, invented(), { env: { PAQ_CODEQL_REUSE: '1' } });
  assert.deepEqual(on.commands, fresh('csharp'));
  assert.equal(on.analyses.actions.reused.run, off.run);
  const again = await scan(root, invented(), { env: { GITHUB_ACTIONS: 'true' } });
  assert.deepEqual(again.commands, fresh(...languages));
  assert.equal(again.analyses.actions.reused, undefined);

  for (const value of ['', 'true', 'no', '2']) {
    const commands = [];
    await assert.rejects(
      codeqlGate({
        checkout: root,
        env: { PAQ_CODEQL_REUSE: value },
        executable: async () => 'codeql',
        execute: async (_command, args) => commands.push(args),
        dismissals: () => new Set(),
        log: () => {},
      }),
      /PAQ_CODEQL_REUSE must be 0 or 1/,
    );
    assert.deepEqual(commands, []);
  }
});

test('C# is analysed in every scan, so what its packages and SDK decide is never taken from an earlier one', async (t) => {
  const root = checkout(t);
  // The first scan finds nothing in C# (no package feed, say); nothing of the exported tree changes after it.
  const first = await scan(root, invented());
  assert.equal(first.failure, undefined);
  assert.equal(first.analyses.csharp.inputs, undefined, 'no key names what decides a C# result');
  assert.deepEqual(
    fs.readdirSync(store(root)).filter((name) => name.endsWith('.json')).length,
    languages.length - 1,
    'one stored result per reused language',
  );
  const csharp = { ...finding, ruleId: 'cs/invented' };
  const second = await scan(root, invented(), { csharp: [csharp] });
  assert.deepEqual(second.commands, fresh('csharp'));
  assert.match(second.failure.message, /CodeQL reports 1 finding/);
  assert.equal(second.analyses.csharp.reused, undefined);
  assert.equal(second.analyses.csharp.undismissed, 1);
  assert.equal(second.analyses.actions.reused.run, first.run);
  const third = await scan(root, invented());
  assert.deepEqual(third.commands, fresh('csharp'));
  assert.equal(third.failure, undefined);
});

test('a scan with PAQ_CODEQL neither takes a stored result nor leaves one', async (t) => {
  // Another CLI of the pinned version: its query packs need not be the bundle's.
  const own = (root) => ({ PAQ_CODEQL: path.join(root, 'other', 'codeql') });
  const root = checkout(t);
  const pinned = await scan(root, invented());
  assert.equal(pinned.failure, undefined);
  for (const env of [own(root), { ...own(root), PAQ_CODEQL_REUSE: '1' }]) {
    const other = await scan(root, invented(), { env, results: [finding] });
    assert.equal(other.cli.env, env, 'the CLI is chosen from the environment that decides the reuse');
    assert.deepEqual(other.commands, fresh(...languages), 'the result of the bundle is not taken');
    assert.match(other.failure.message, /CodeQL reports 1 finding/);
    assert.equal(other.report.reuse, false);
    for (const language of languages) {
      assert.equal(other.analyses[language].reused, undefined);
      assert.equal(other.analyses[language].inputs, undefined);
    }
  }
  // Its result did not replace the one of the bundle.
  const again = await scan(root, invented());
  assert.deepEqual(again.commands, fresh('csharp'));
  assert.equal(again.failure, undefined);
  assert.equal(again.analyses['javascript-typescript'].reused.run, pinned.run);

  // The other way round: the other CLI finds nothing first, and the bundle then analyses for itself.
  const second = checkout(t);
  const clean = await scan(second, invented(), { env: own(second) });
  assert.equal(clean.failure, undefined);
  assert.equal(fs.existsSync(store(second)), false);
  const bundle = await scan(second, invented(), { results: [finding] });
  assert.deepEqual(bundle.commands, fresh(...languages));
  assert.match(bundle.failure.message, /CodeQL reports 1 finding/);
});

test('only verified paths-ignore forms leave files out of an analysis key', () => {
  const files = [
    'test/a.mjs',
    'testing/a.mjs',
    'lense/test.mjs',
    'lense/a.test.mjs',
    'lense/a.test.d/b.mjs',
    'lense/attest.mjs',
    'root.test.js',
  ];
  const ignored = (...entries) => files.filter(configIgnores(entries));
  assert.deepEqual(ignored('test'), ['test/a.mjs']);
  assert.deepEqual(ignored('lense/test.mjs'), ['lense/test.mjs']);
  assert.deepEqual(ignored('**/*.test.*'), ['lense/a.test.mjs', 'root.test.js']);
  assert.deepEqual(ignored('test', '**/*.test.*'), ['test/a.mjs', 'lense/a.test.mjs', 'root.test.js']);
  // Forms CodeQL was not observed to apply this way leave every file in, so a change to it is analysed.
  for (const entry of ['lense/**', 'lense/*.mjs', '**/lense/**', '*.mjs', '/test', 'test/', '!test', '**', 7, null])
    assert.deepEqual(ignored(entry), [], String(entry));
  assert.deepEqual(files.filter(configIgnores(undefined)), []);
  assert.deepEqual(files.filter(configIgnores('test')), []);
});
