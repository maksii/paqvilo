// @test-kind tooling: local CodeQL driver concurrency, installation locks and SARIF evidence
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { once } from 'node:events';
import { tempDirSync } from './fixture.mjs';
import {
  codeqlGate,
  codeqlLanguages,
  securitySuite,
  ensureCodeqlBundle,
  languagePlan,
  publishSarifCache,
  runBeside,
} from '../scripts/codeql.mjs';

const gate = () => Promise.withResolvers();
function directory(t) {
  const root = tempDirSync('paq-codeql-concurrent-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
// With the CLI's own thread default, one CPU keeps the languages one after another, whatever machine runs the test.
function analysis(checkout, tag, { created = () => {}, analyzed = () => {}, findings = [], env = {}, cpus = 1 } = {}) {
  const commands = [],
    reports = [];
  const options = {
    checkout,
    env,
    cpus,
    executable: async () => path.join(checkout, 'tools', 'codeql', 'codeql'),
    dismissals: () => new Set(),
    log: () => {},
    report: (text) => reports.push(text),
    snapshot: (source) => {
      fs.writeFileSync(path.join(source, 'snapshot.txt'), tag);
      return `invented-index-${tag}`;
    },
    execute: async (_command, args, options) => {
      commands.push(args);
      const database = args[2],
        language = path.basename(database).slice(3);
      if (args[1] === 'create') {
        assert.equal(fs.readFileSync(path.join(options.cwd, 'snapshot.txt'), 'utf8'), tag);
        fs.mkdirSync(database, { recursive: true });
        fs.writeFileSync(path.join(database, 'owner.txt'), tag);
        await created(language, database);
      } else {
        assert.equal(
          fs.readFileSync(path.join(database, 'owner.txt'), 'utf8'),
          tag,
          'A concurrent invocation must not remove or replace this database',
        );
        assert.equal(args[3], securitySuite(language));
        assert.ok(args.includes(`--sarif-category=/language:${language}`));
        const output = args.find((arg) => arg.startsWith('--output=')).slice('--output='.length);
        fs.writeFileSync(output, JSON.stringify({ runs: [{ results: language === 'csharp' ? findings : [] }] }));
        await analyzed(language);
      }
      return '';
    },
  };
  return { run: () => codeqlGate(options), commands, reports };
}

test('concurrent CodeQL stage drivers keep both source/database/SARIF sets across legacy work cleanup', async (t) => {
  const root = directory(t),
    ready = gate(),
    resume = gate();
  const legacy = path.join(root, '.paqvilo', 'ci', 'codeql');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'prior'), 'legacy output');
  const first = analysis(root, 'first', {
    created: async (language) => {
      if (language === 'csharp') {
        ready.resolve();
        await resume.promise;
      }
    },
  });
  const running = first.run();
  await Promise.race([
    ready.promise,
    running.then(() => {
      throw new Error('First analysis missed its stage gate');
    }),
  ]);
  let second;
  try {
    // The older, independent CLI resets this exact directory before analysis.
    fs.rmSync(legacy, { recursive: true });
    second = await analysis(root, 'second').run();
  } finally {
    resume.resolve();
  }
  const completed = await running;
  assert.notEqual(completed.work, second.work);
  for (const [result, tag] of [
    [completed, 'first'],
    [second, 'second'],
  ]) {
    assert.equal(path.basename(path.dirname(result.work)), 'codeql-runs');
    assert.equal(fs.readFileSync(path.join(result.work, 'source', 'snapshot.txt'), 'utf8'), tag);
    const report = JSON.parse(fs.readFileSync(path.join(result.work, 'report.json'), 'utf8'));
    assert.equal(report.status, 'complete');
    assert.equal(report.sourceTree, `invented-index-${tag}`);
    assert.deepEqual(report.languages, ['actions', 'csharp', 'javascript-typescript']);
    assert.deepEqual(
      report.analyses.map((item) => item.language),
      codeqlLanguages(),
    );
    for (const item of report.analyses) {
      assert.equal(item.status, 'complete');
      assert.equal(item.suite, securitySuite(item.language));
      assert.ok(fs.existsSync(path.join(result.work, item.database, 'owner.txt')));
      assert.ok(fs.existsSync(path.join(result.work, item.sarif)));
    }
  }
  assert.equal(first.commands.filter((args) => args[1] === 'analyze').length, 3);
  assert.ok(first.commands.every((args) => args.includes('--threads=0')));
  assert.ok(first.commands.every((args) => !args.some((arg) => arg.startsWith('--ram='))));
  assert.ok(
    first.commands.filter((args) => args[1] === 'analyze').every((args) => args.includes('--expect-discarded-cache')),
  );
});

test('the CodeQL report distinguishes database creation and analysis time for each language', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const { work } = await analysis(directory(t), 'timing', {
    created(language) {
      now += language === 'csharp' ? 12 : 3;
    },
    analyzed(language) {
      now += language === 'javascript-typescript' ? 57 : 8;
    },
  }).run();
  const report = JSON.parse(fs.readFileSync(path.join(work, 'report.json'), 'utf8'));
  assert.deepEqual(
    report.analyses.map(({ language, createMs, analyzeMs, elapsedMs }) => [language, createMs, analyzeMs, elapsedMs]),
    [
      ['actions', 3, 8, 11],
      ['csharp', 12, 8, 20],
      ['javascript-typescript', 3, 57, 60],
    ],
  );
});

test('local CodeQL resource overrides keep every configured language and the full suite', async (t) => {
  const driver = analysis(directory(t), 'resources', {
    env: { PAQ_CODEQL_THREADS: '8', PAQ_CODEQL_RAM_MIB: '45056' },
  });
  const { work, manifest } = await driver.run();
  assert.deepEqual(manifest.resources, { threads: 8, ramMiB: 45056 });
  assert.deepEqual(
    manifest.analyses.map(({ language, suite }) => [language, suite]),
    [
      ['actions', securitySuite('actions')],
      ['csharp', securitySuite('csharp')],
      ['javascript-typescript', securitySuite('javascript-typescript')],
    ],
  );
  assert.deepEqual(
    manifest.analyses.map(({ language, config }) => [language, config]),
    [
      ['actions', undefined],
      ['csharp', undefined],
      ['javascript-typescript', '.github/codeql/javascript.yml'],
    ],
  );
  assert.ok(driver.commands.filter((args) => args[1] === 'analyze').every((args) => args.includes('--ram=45056')));
  assert.ok(driver.commands.filter((args) => args[1] === 'create').every((args) => !args.includes('--ram=45056')));
  // The eight threads are shared: JavaScript works with seven while the one left creates the other databases, and
  // the analyses of the others, which follow the JavaScript one, take all eight. The memory limit is never divided.
  const threads = {
    actions: { create: 1, analyze: 8 },
    csharp: { create: 1, analyze: 8 },
    'javascript-typescript': { create: 7, analyze: 7 },
  };
  for (const language of ['actions', 'csharp', 'javascript-typescript']) {
    const database = path.join(work, `db-${language}`);
    const pack = language === 'javascript-typescript' ? 'javascript' : language;
    assert.deepEqual(
      driver.commands.filter((args) => args[2] === database),
      [
        [
          'database',
          'create',
          database,
          `--language=${language}`,
          '--build-mode=none',
          `--source-root=${path.join(work, 'source')}`,
          `--threads=${threads[language].create}`,
          '--overwrite',
          // Only JavaScript has a configuration, read from the analysed tree.
          ...(language === 'javascript-typescript'
            ? [`--codescanning-config=${path.join(work, 'source', '.github', 'codeql', 'javascript.yml')}`]
            : []),
        ],
        [
          'database',
          'analyze',
          database,
          `codeql/${pack}-queries:codeql-suites/${pack}-security-extended.qls`,
          '--expect-discarded-cache',
          '--format=sarif-latest',
          `--output=${path.join(work, language + '.sarif')}`,
          `--sarif-category=/language:${language}`,
          `--threads=${threads[language].analyze}`,
          '--ram=45056',
        ],
      ],
    );
  }
  assert.equal(driver.commands.length, 6);
});

test('invalid CodeQL resource overrides fail before running any command', async (t) => {
  const root = directory(t);
  for (const [name, value] of [
    ['PAQ_CODEQL_THREADS', '8.5'],
    ['PAQ_CODEQL_THREADS', '2147483648'],
    ['PAQ_CODEQL_RAM_MIB', ''],
    ['PAQ_CODEQL_RAM_MIB', '0'],
  ]) {
    const driver = analysis(root, 'invalid-resource', { env: { [name]: value } });
    await assert.rejects(driver.run(), new RegExp(name));
    assert.deepEqual(driver.commands, []);
  }
});

test('CodeQL findings fail after all language configurations and retain their exact run evidence', async (t) => {
  const root = directory(t);
  const driver = analysis(root, 'failure', {
    findings: [
      {
        ruleId: 'cs/invented',
        message: { text: 'Invented finding' },
        locations: [{ physicalLocation: { artifactLocation: { uri: 'invented.cs' }, region: { startLine: 7 } } }],
      },
    ],
  });
  await assert.rejects(driver.run(), /CodeQL reports 1 finding.*CodeQL evidence:/);
  assert.equal(driver.commands.filter((args) => args[1] === 'analyze').length, 3);
  assert.deepEqual(driver.reports, ['invented.cs:7: cs/invented: Invented finding']);
  const parent = path.join(root, '.paqvilo', 'ci', 'codeql-runs'),
    work = path.join(parent, fs.readdirSync(parent)[0]);
  const manifest = JSON.parse(fs.readFileSync(path.join(work, 'report.json'), 'utf8'));
  assert.equal(manifest.status, 'failed');
  assert.equal(manifest.analyses.length, 3);
  assert.ok(manifest.analyses.every((entry) => entry.status === 'complete'));
  assert.ok(fs.existsSync(path.join(work, 'csharp.sarif')));
});

test('cold CodeQL cache installation is exclusive and a warm bundle performs no shared writes', async (t) => {
  const cache = directory(t),
    executable = path.join(cache, 'codeql', 'tool'),
    started = gate(),
    resume = gate(),
    waiting = gate();
  let installations = 0;
  const install = async () => {
    installations++;
    fs.mkdirSync(path.dirname(executable), { recursive: true });
    fs.writeFileSync(executable, 'complete bundle bytes');
    started.resolve();
    await resume.promise;
  };
  const first = ensureCodeqlBundle({ cache, executable, digest: 'verified archive digest', install });
  await started.promise;
  const second = ensureCodeqlBundle({
    cache,
    executable,
    digest: 'verified archive digest',
    install,
    wait: async () => {
      waiting.resolve();
      await resume.promise;
    },
  });
  await waiting.promise;
  try {
    assert.equal(installations, 1);
    assert.equal(fs.existsSync(path.join(cache, '.complete')), false);
  } finally {
    resume.resolve();
  }
  assert.deepEqual(await Promise.all([first, second]), [executable, executable]);
  assert.equal(installations, 1);
  const witness = '{"type":"commonjs","witness":"warm cache is immutable"}';
  fs.writeFileSync(path.join(cache, 'package.json'), witness);
  await ensureCodeqlBundle({
    cache,
    executable,
    digest: 'verified archive digest',
    install: () => {
      throw new Error('Unexpected reinstall');
    },
  });
  assert.equal(fs.readFileSync(path.join(cache, 'package.json'), 'utf8'), witness);
  assert.equal(fs.readFileSync(executable, 'utf8'), 'complete bundle bytes');
});

test('failed CodeQL installation publishes no completion and releases only its own installer lock', async (t) => {
  const cache = directory(t),
    executable = path.join(cache, 'tool');
  await assert.rejects(
    ensureCodeqlBundle({
      cache,
      executable,
      digest: 'digest',
      install: () => {
        throw new Error('Invented extraction failure');
      },
    }),
    /Invented extraction failure/,
  );
  assert.equal(fs.existsSync(path.join(cache, '.complete')), false);
  assert.equal(fs.existsSync(path.join(cache, '.install.lock')), false);
  await ensureCodeqlBundle({
    cache,
    executable,
    digest: 'digest',
    install: () => fs.writeFileSync(executable, 'recovered'),
  });
  assert.equal(fs.readFileSync(executable, 'utf8'), 'recovered');
});

test('an abandoned CodeQL installer is retained for inspection instead of deleting unqualified tool files', async (t) => {
  const cache = directory(t),
    lock = path.join(cache, '.install.lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner.json'), 'unqualified installer');
  await assert.rejects(
    ensureCodeqlBundle({
      cache,
      executable: path.join(cache, 'tool'),
      digest: 'digest',
      timeoutMs: 0,
      install: () => {
        throw new Error('Must not enter an owned installer');
      },
    }),
    /inspect its installer/,
  );
  assert.equal(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8'), 'unqualified installer');
});

test('a failed analysis stage retains its database and evidence without changing a concurrent completed run', async (t) => {
  const root = directory(t),
    ready = gate(),
    resume = gate();
  const first = analysis(root, 'failed-stage', {
    created: async (language) => {
      if (language === 'csharp') {
        ready.resolve();
        await resume.promise;
        throw new Error('Invented CSharp extraction failure');
      }
    },
  });
  const running = first.run();
  const failure = assert.rejects(running, /Invented CSharp extraction failure.*CodeQL evidence:/);
  await ready.promise;
  let second;
  try {
    second = await analysis(root, 'completed-stage').run();
  } finally {
    resume.resolve();
  }
  await failure;
  const parent = path.dirname(second.work),
    failed = fs
      .readdirSync(parent)
      .map((name) => path.join(parent, name))
      .find((work) => work !== second.work);
  const manifest = JSON.parse(fs.readFileSync(path.join(failed, 'report.json'), 'utf8'));
  assert.equal(manifest.status, 'failed');
  assert.deepEqual(manifest.languages, codeqlLanguages());
  assert.match(manifest.failure, /CSharp extraction failure/);
  const interrupted = manifest.analyses.find((item) => item.language === 'csharp');
  assert.ok(interrupted.createMs >= 0 && interrupted.elapsedMs >= interrupted.createMs);
  assert.equal(interrupted.analyzeMs, undefined);
  assert.equal(fs.readFileSync(path.join(failed, 'db-csharp', 'owner.txt'), 'utf8'), 'failed-stage');
  assert.equal(JSON.parse(fs.readFileSync(path.join(second.work, 'report.json'), 'utf8')).status, 'complete');
  assert.ok(fs.existsSync(path.join(second.work, 'javascript-typescript.sarif')));
});

test('shared dismissal SARIF publication keeps a complete old file visible until the atomic replacement', (t) => {
  const root = directory(t),
    file = path.join(root, 'analysis-1.sarif');
  const prior = JSON.stringify({ runs: [{ results: [], invocation: 'prior' }] });
  const next = JSON.stringify({ runs: [{ results: [], invocation: 'next' }] });
  fs.writeFileSync(file, prior);
  const rename = fs.renameSync;
  let observed;
  fs.renameSync = (source, destination) => {
    if (destination === file) observed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return rename(source, destination);
  };
  try {
    publishSarifCache(file, next);
  } finally {
    fs.renameSync = rename;
  }
  assert.deepEqual(observed, JSON.parse(prior));
  assert.equal(fs.readFileSync(file, 'utf8'), next);
  assert.throws(() => publishSarifCache(file, '{incomplete'), SyntaxError);
  assert.equal(fs.readFileSync(file, 'utf8'), next);
  assert.deepEqual(fs.readdirSync(root), ['analysis-1.sarif']);
});

/**
 * A scan whose stand-in CLI records when each command starts and ends, and behaves as `behave(name, signal)` says
 * between the two. `seen(event)` resolves once the event was recorded: tests order the commands with it, not by time.
 */
function recordedScan(checkout, { env, behave = () => {}, cpus = 4 }) {
  const events = [],
    waiters = [],
    logs = [],
    threads = new Map();
  const note = (event) => {
    events.push(event);
    for (const waiter of waiters.filter((entry) => entry.event === event)) waiter.resolve();
  };
  const seen = (event) =>
    events.includes(event) ? Promise.resolve() : new Promise((resolve) => waiters.push({ event, resolve }));
  const running = codeqlGate({
    checkout,
    env,
    cpus,
    executable: async () => path.join(checkout, 'tools', 'codeql', 'codeql'),
    dismissals: () => new Set(),
    log: (text) => logs.push(text),
    report: () => {},
    snapshot: () => 'invented-index',
    execute: async (_command, args, options) => {
      const name = `${args[1]} ${path.basename(args[2]).slice(3)}`;
      threads.set(name, Number(args.find((arg) => arg.startsWith('--threads=')).slice('--threads='.length)));
      note(`start ${name}`);
      try {
        await behave(name, options.signal);
        if (args[1] === 'create') fs.mkdirSync(args[2], { recursive: true });
        else {
          const output = args.find((arg) => arg.startsWith('--output=')).slice('--output='.length);
          fs.writeFileSync(output, JSON.stringify({ runs: [{ results: [] }] }));
        }
      } finally {
        note(`end ${name}`);
      }
      return '';
    },
  });
  return { running, events, logs, threads, seen };
}
// Every pending step of the scan has run once this resolves: the stand-in commands wait only for the test.
const settled = () => new Promise((resolve) => setImmediate(resolve));
/** The most threads the commands held at once, and the most analyses that ran at once, over the recorded events. */
function mostAtOnce(events, threads) {
  const open = new Set();
  let most = 0,
    analyses = 0;
  for (const event of events) {
    const name = event.replace(/^(?:start|end) /, '');
    if (event.startsWith('start ')) open.add(name);
    else open.delete(name);
    const held = [...open].reduce((sum, command) => sum + threads.get(command), 0);
    most = Math.max(most, held);
    analyses = Math.max(analyses, [...open].filter((command) => command.startsWith('analyze ')).length);
  }
  return { threads: most, analyses };
}

// @test-kind tooling: which commands of a local CodeQL scan run side by side, by their recorded starts and ends
test('the other databases are created beside the JavaScript work and their analyses follow it, within the budget', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const gates = Object.fromEntries(
    ['create javascript-typescript', 'create csharp', 'analyze javascript-typescript'].map((name) => [name, gate()]),
  );
  const spent = {
    'create actions': 3,
    'create javascript-typescript': 5,
    'create csharp': 12,
    'analyze javascript-typescript': 57,
    'analyze actions': 8,
    'analyze csharp': 9,
  };
  const scan = recordedScan(directory(t), {
    env: { PAQ_CODEQL_THREADS: '4', PAQ_CODEQL_RAM_MIB: '32768' },
    behave: async (name) => {
      await gates[name]?.promise;
      now += spent[name];
    },
  });
  const { events, seen } = scan;
  const at = (event) => events.indexOf(event);

  // The Actions database is created while the JavaScript one is. The C# extractor writes into the tree it reads,
  // so it waits until nothing else reads that tree.
  await seen('end create actions');
  await settled();
  assert.deepEqual(events, ['start create javascript-typescript', 'start create actions', 'end create actions']);

  gates['create javascript-typescript'].resolve();
  await Promise.all([seen('start analyze javascript-typescript'), seen('start create csharp')]);
  assert.ok(at('start create csharp') > at('end create javascript-typescript'));
  gates['create csharp'].resolve();
  await seen('end create csharp');
  await settled();
  // Both other databases exist, and no analysis of theirs starts while the JavaScript analysis runs.
  assert.equal(at('end analyze javascript-typescript'), -1);
  assert.deepEqual(
    events.filter((event) => /^start analyze /.test(event)),
    ['start analyze javascript-typescript'],
  );

  gates['analyze javascript-typescript'].resolve();
  const { work, manifest } = await scan.running;
  assert.deepEqual(events.slice(at('end analyze javascript-typescript')), [
    'end analyze javascript-typescript',
    'start analyze actions',
    'end analyze actions',
    'start analyze csharp',
    'end analyze csharp',
  ]);
  assert.deepEqual(Object.fromEntries(scan.threads), {
    'create javascript-typescript': 3,
    'create actions': 1,
    'analyze javascript-typescript': 3,
    'create csharp': 1,
    'analyze actions': 4,
    'analyze csharp': 4,
  });
  assert.deepEqual(mostAtOnce(events, scan.threads), { threads: 4, analyses: 1 });
  // The report lists the languages in their own order, and a language's elapsed time leaves out its wait.
  assert.equal(manifest.status, 'complete');
  assert.deepEqual(
    manifest.analyses.map(({ language, status, createMs, analyzeMs, elapsedMs }) => [
      language,
      status,
      createMs,
      analyzeMs,
      elapsedMs,
    ]),
    [
      ['actions', 'complete', 3, 8, 11],
      ['csharp', 'complete', 12, 9, 21],
      ['javascript-typescript', 'complete', 8, 69, 77],
    ],
  );
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(work, 'report.json'), 'utf8')), manifest);
  for (const language of codeqlLanguages()) assert.ok(fs.existsSync(path.join(work, `${language}.sarif`)));
});

// @test-kind tooling: a failing language of a shared local CodeQL scan fails the scan and ends the command beside it
test('a language that fails beside the JavaScript analysis fails the scan, which first ends that analysis', async (t) => {
  const root = directory(t);
  const owner = (work) => JSON.parse(fs.readFileSync(path.join(work, 'owner.json'), 'utf8'));
  let work, ownedWhenEnded;
  const scan = recordedScan(root, {
    env: { PAQ_CODEQL_THREADS: '8', PAQ_CODEQL_RAM_MIB: '32768' },
    behave: async (name, signal) => {
      if (name === 'analyze javascript-typescript') {
        const { promise, reject } = gate();
        signal.addEventListener('abort', () => {
          // The scan still owns its folder while a command of it runs.
          ownedWhenEnded = owner(work).ended !== true;
          reject(new Error('Invented end of the JavaScript analysis'));
        });
        await promise;
      }
      if (name === 'create csharp') {
        await scan.seen('start analyze javascript-typescript');
        [work] = fs.readdirSync(path.join(root, '.paqvilo', 'ci', 'codeql-runs'));
        work = path.join(root, '.paqvilo', 'ci', 'codeql-runs', work);
        throw new Error('Invented C# extraction failure');
      }
    },
  });
  await assert.rejects(scan.running, (error) => {
    assert.match(error.message, /^Invented C# extraction failure CodeQL evidence: /);
    return true;
  });
  const { events, logs } = scan;
  assert.ok(events.indexOf('end analyze javascript-typescript') > events.indexOf('end create csharp'));
  assert.equal(events.at(-1), 'end analyze javascript-typescript', 'nothing starts after the failure');
  assert.equal(
    events.some((event) => /^start analyze (?:actions|csharp)$/.test(event)),
    false,
  );
  assert.equal(ownedWhenEnded, true);
  assert.equal(owner(work).ended, true, 'the folder is released once every command has ended');
  assert.ok(logs.includes('[codeql] csharp: database create failed'));
  assert.ok(logs.includes('[codeql] javascript-typescript: database analyze ended with the failed scan'));
  const report = JSON.parse(fs.readFileSync(path.join(work, 'report.json'), 'utf8'));
  assert.equal(report.status, 'failed');
  assert.equal(report.failure, 'Invented C# extraction failure');
  assert.deepEqual(
    report.analyses.map(({ language, status }) => [language, status]),
    [
      ['actions', 'creating'],
      ['csharp', 'creating'],
      ['javascript-typescript', 'analyzing'],
    ],
  );
  // No result of the failed scan is kept for reuse.
  assert.deepEqual(fs.readdirSync(path.join(root, '.paqvilo', 'ci', 'codeql-results')), []);
});

// @test-kind tooling: a failing JavaScript database of a shared local CodeQL scan lets no waiting language start
test('a failed JavaScript database creation fails the scan before the waiting C# extraction starts', async (t) => {
  const failing = gate();
  const scan = recordedScan(directory(t), {
    env: { PAQ_CODEQL_THREADS: '8' },
    behave: async (name) => {
      if (name !== 'create javascript-typescript') return;
      await failing.promise;
      throw new Error('Invented JavaScript extraction failure');
    },
  });
  await scan.seen('end create actions');
  failing.resolve();
  await assert.rejects(scan.running, /^Error: Invented JavaScript extraction failure CodeQL evidence: /);
  assert.deepEqual(scan.events, [
    'start create javascript-typescript',
    'start create actions',
    'end create actions',
    'end create javascript-typescript',
  ]);
  assert.ok(scan.logs.includes('[codeql] javascript-typescript: database create failed'));
});

// @test-kind tooling: how the fresh languages of a local CodeQL scan share its thread budget
test('languages share a thread budget of two or more, and only beside a fresh JavaScript analysis', () => {
  const all = codeqlLanguages();
  assert.deepEqual(all, ['actions', 'csharp', 'javascript-typescript']);
  assert.deepEqual(languagePlan(8, all, 20), { large: 7, beside: 1 });
  assert.deepEqual(languagePlan(2, all, 20), { large: 1, beside: 1 });
  assert.equal(languagePlan(1, all, 20), null, 'one thread cannot be shared');
  // The CLI's own counts: zero is every core, a negative number leaves that many unused.
  assert.deepEqual(languagePlan(0, all, 20), { large: -1, beside: 1 });
  assert.deepEqual(languagePlan(-18, all, 20), { large: -19, beside: 1 });
  assert.equal(languagePlan(-19, all, 20), null);
  assert.equal(languagePlan(0, all, 1), null);
  // C# is analysed in every scan; JavaScript and Actions can have a stored result.
  assert.deepEqual(languagePlan(8, ['csharp', 'javascript-typescript'], 20), { large: 7, beside: 1 });
  assert.equal(languagePlan(8, ['actions', 'csharp'], 20), null, 'the JavaScript result is reused');
  assert.equal(languagePlan(8, ['javascript-typescript'], 20), null, 'nothing runs beside it');
});

// @test-kind tooling: the scan's own command runner, with node as the stand-in command
test('a command of the scan runs without blocking, fails as the blocking runner does and ends with its children', async (t) => {
  assert.equal(await runBeside(process.execPath, ['-e', 'console.log("out"); console.error("err")']), 'out\n');
  await assert.rejects(
    runBeside(process.execPath, ['-e', 'console.error("  the reason  "); process.exit(3)']),
    new Error(`${path.basename(process.execPath)} -e failed: the reason`),
  );
  await assert.rejects(runBeside(path.join(import.meta.dirname, 'no-such-command'), ['database']), {
    message: /^no-such-command database failed: .*ENOENT/,
  });
  // A command that starts a child, as the CLI starts its evaluator: both end when the scan ends its commands.
  const stop = new AbortController();
  const started = path.join(directory(t), 'child.pid');
  const child = 'setInterval(() => {}, 1000)';
  const parent = `const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: 'inherit' });
    child.once('spawn', () => require('node:fs').writeFileSync(${JSON.stringify(started)}, String(child.pid)));
    setInterval(() => {}, 1000);`;
  const running = runBeside(process.execPath, ['-e', parent], { signal: stop.signal });
  const failure = assert.rejects(running, new Error(`${path.basename(process.execPath)} -e failed: `));
  // The command and its child run for ever: only the abort ends them. It comes once the child runs.
  const { promise: childRuns, resolve } = gate();
  const poll = setInterval(() => fs.existsSync(started) && fs.readFileSync(started, 'utf8') && resolve(), 20);
  await childRuns;
  clearInterval(poll);
  const pid = Number(fs.readFileSync(started, 'utf8'));
  assert.doesNotThrow(() => process.kill(pid, 0), 'the child of the command runs');
  // A child the stop left running is ended with the test.
  t.after(() => {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* Ended, as it should have. */
    }
  });
  stop.abort();
  await failure;
  // The child is no child of this process. It was signalled with the command and has let go of the command's output,
  // but on POSIX its number stays in the process table until the system has finished its end and its new parent has
  // taken its exit. A child the stop left running never leaves the table: the test's time limit then ends this wait.
  const listed = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
      return false;
    }
  };
  while (listed()) await new Promise((resolve) => setTimeout(resolve, 20));
});

/**
 * An invented CodeQL CLI, as a program the system starts: it creates a database folder and writes an empty SARIF file.
 * The JavaScript analysis starts an evaluator, which starts a second one, and none of the three ends by itself; the C#
 * extraction fails once the test tells it to. Each of those processes tells the test, on the port in the file beside
 * the program, who it is, and a process that runs answers whatever the test then writes to it.
 */
const INVENTED_CLI = `#!${process.execPath}
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const [group, command, target, ...options] = process.argv.slice(2);
const tell = (role) => {
  const socket = net.connect(Number(fs.readFileSync(path.join(__dirname, 'port'), 'utf8')), '127.0.0.1');
  socket.write(role + '\\n');
  return socket;
};
const stay = (role) => {
  const socket = tell(role);
  socket.on('data', () => socket.write('runs\\n'));
};
const evaluator = (name) => spawn(process.execPath, [__filename, 'evaluator', name], { stdio: 'inherit' });
const language = group === 'evaluator' ? null : path.basename(target).slice(3);
if (group === 'evaluator') {
  if (command === 'first') evaluator('second');
  stay('evaluator ' + command);
} else if (command === 'create' && language === 'csharp') {
  const socket = tell('extractor');
  socket.once('data', () => {
    console.error('Invented C# extraction failure');
    process.exitCode = 3;
    socket.destroy();
  });
} else if (command === 'create') fs.mkdirSync(target, { recursive: true });
else if (language === 'javascript-typescript') {
  evaluator('first');
  stay('cli');
} else {
  const output = options.find((option) => option.startsWith('--output=')).slice('--output='.length);
  fs.writeFileSync(output, JSON.stringify({ runs: [{ results: [] }] }));
}
`;

// @test-kind tooling: how a failed local CodeQL scan ends the process tree of a command on POSIX, with an invented CLI
test(
  'a failed scan ends the CLI of the analysis beside it with every process that CLI started',
  { skip: process.platform === 'win32' && 'the POSIX end of a process tree; Windows ends it with taskkill (above)' },
  async (t) => {
    const root = directory(t);
    const cli = path.join(root, 'tools', 'codeql', 'codeql');
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.writeFileSync(cli, INVENTED_CLI, { mode: 0o755 });
    // Each process of the invented CLI is a connection: `state` is 'ended' once the system closed it, which it does
    // when the process ends, and 'runs' when the process answered.
    const told = new Map();
    const said = (role) => {
      if (!told.has(role)) told.set(role, Promise.withResolvers());
      return told.get(role).promise;
    };
    const connections = new Set();
    const server = net.createServer((socket) => {
      const state = Promise.withResolvers();
      connections.add(socket);
      socket.setEncoding('utf8');
      socket.on('error', () => {}); // a reset connection closes too
      socket.once('close', () => state.resolve('ended'));
      socket.once('data', (role) => {
        socket.on('data', () => state.resolve('runs'));
        said(role.trim());
        told.get(role.trim()).resolve({ socket, state: state.promise });
      });
    });
    // Only its connection keeps a process of the invented CLI running: one the scan left ends when the test does.
    t.after(() => {
      for (const socket of connections) socket.destroy();
      server.close();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    fs.writeFileSync(path.join(path.dirname(cli), 'port'), String(server.address().port));

    const logs = [];
    const scan = codeqlGate({
      checkout: root,
      env: { PAQ_CODEQL_THREADS: '4' },
      cpus: 4,
      executable: async () => cli,
      dismissals: () => new Set(),
      log: (text) => logs.push(text),
      report: () => {},
      snapshot: () => 'invented-index',
    });
    const failure = assert.rejects(
      scan,
      /^Error: codeql database failed: Invented C# extraction failure CodeQL evidence: /,
    );
    const tree = ['cli', 'evaluator first', 'evaluator second'];
    // The C# extraction fails while the JavaScript analysis and both its evaluators run. A scan that fails before
    // that fails the test with its own failure.
    const [extractor] = await Promise.race([
      Promise.all(['extractor', ...tree].map(said)),
      failure.then(() => assert.fail('the scan failed before its commands ran')),
    ]);
    extractor.socket.write('fail');
    await failure;
    for (const role of tree) {
      const { socket, state } = await said(role);
      // A process that still runs answers; one that has ended closed its connection, or closes it now.
      if (!socket.destroyed) socket.write('still there?');
      assert.equal(await state, 'ended', `the ${role} of the JavaScript analysis has ended`);
    }
    assert.ok(logs.includes('[codeql] csharp: database create failed'));
    assert.ok(logs.includes('[codeql] javascript-typescript: database analyze ended with the failed scan'));
  },
);
