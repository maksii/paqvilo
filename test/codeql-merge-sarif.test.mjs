// @test-kind tooling: the Security workflow uploads the results of its two JavaScript CodeQL query jobs as one complete analysis or not at all
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  SarifMergeError,
  checkQuerySplit,
  listedQueryIds,
  main,
  mergeSarif,
} from '../.github/scripts/codeql-merge-sarif.mjs';
import { tempDirSync } from './fixture.mjs';

const script = fileURLToPath(new URL('../.github/scripts/codeql-merge-sarif.mjs', import.meta.url));
const category = '/language:javascript-typescript';

// Invented data in the shape the CodeQL CLI writes for the pinned action (`--sarif-group-rules-by-pack`): the queries
// are rules of their pack, the tool itself describes the notifications of the database and the CLI, and results,
// notifications and metrics name a rule, a notification or a file by identifier and by position.
const rule = (id, level = 'error') => ({
  id,
  name: id,
  shortDescription: { text: `About ${id}` },
  defaultConfiguration: { enabled: true, level },
  properties: { id, kind: 'path-problem', precision: 'high', 'security-severity': '7.5' },
});
const notice = (id) => ({ id, name: id, shortDescription: { text: id }, defaultConfiguration: { enabled: true } });
const at = (uri, index, startLine) => ({
  physicalLocation: {
    artifactLocation: { uri, uriBaseId: '%SRCROOT%', index },
    ...(startLine ? { region: { startLine, startColumn: 3, endColumn: 9 } } : {}),
  },
});
/** A result of the rule at `ruleIndex` of the pack, in the file at `fileIndex` of the part. */
const finding = (ruleId, ruleIndex, uri, fileIndex, line) => ({
  ruleId,
  rule: { id: ruleId, index: ruleIndex, toolComponent: { index: 0 } },
  message: { text: `${ruleId} depends on a [user-provided value](1).` },
  locations: [at(uri, fileIndex, line)],
  partialFingerprints: { primaryLocationLineHash: `${ruleId}-${line}:1`, primaryLocationStartColumnFingerprint: '2' },
  codeFlows: [{ threadFlows: [{ locations: [{ location: at(uri, fileIndex, line - 1) }] }] }],
  relatedLocations: [{ id: 1, ...at(uri, fileIndex, line - 1), message: { text: 'user-provided value' } }],
});
const expectedFile = (uri, index) => ({
  locations: [at(uri, index)],
  message: { text: '' },
  level: 'none',
  descriptor: { id: 'js/baseline/expected-extracted-files', index: 0 },
  properties: { formattedMessage: { text: '' } },
});
const platform = (timeUtc, milliseconds) => ({
  message: { text: '' },
  level: 'none',
  timeUtc,
  descriptor: { id: 'cli/platform', index: 1 },
  properties: { attributes: { durationMilliseconds: milliseconds }, visibility: { statusPage: false } },
});

function log({ files, rules, results, packNotifications, notifications, properties = {} }) {
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'CodeQL',
            organization: 'GitHub',
            semanticVersion: '9.9.9',
            notifications: [notice('js/baseline/expected-extracted-files'), notice('cli/platform')],
            rules: [],
          },
          extensions: [
            {
              name: 'invented/javascript-queries',
              semanticVersion: '1.2.3+abc',
              ...(packNotifications ? { notifications: packNotifications } : {}),
              rules,
              // Where the pack was on the runner of the job: not a part of what names it.
              locations: [{ uri: `file:///runner-${files.length}/qlpacks/invented/javascript-queries/` }],
            },
            { name: 'invented/javascript-all', semanticVersion: '4.5.6+abc' },
          ],
        },
        invocations: [{ toolExecutionNotifications: notifications, executionSuccessful: true }],
        artifacts: files.map((uri, index) => ({ location: { uri, uriBaseId: '%SRCROOT%', index } })),
        results,
        automationDetails: { id: `${category}/` },
        columnKind: 'utf16CodeUnits',
        properties: {
          'semmle.formatSpecifier': 'sarif-latest',
          codeqlConfigSummary: { disableDefaultQueries: false, queries: [{ type: 'builtinSuite', uses: 'extended' }] },
          ...properties,
        },
      },
    ],
  };
}

/** The job of the remaining queries: three queries, the diagnostic query of the pack and the metric query. */
const remainingLog = () =>
  log({
    files: ['app/server.js', 'app/second.js', 'app/broken.js'],
    rules: [rule('js/invented-xss'), rule('js/invented-path', 'warning'), rule('js/summary/invented-lines')],
    packNotifications: [notice('js/diagnostics/extracted-files')],
    results: [
      finding('js/invented-path', 1, 'app/second.js', 1, 8),
      finding('js/invented-xss', 0, 'app/server.js', 0, 5),
    ],
    notifications: [
      {
        locations: [at('app/server.js', 0)],
        message: { text: '' },
        level: 'none',
        descriptor: { id: 'js/diagnostics/extracted-files', index: 0, toolComponent: { index: 0 } },
      },
      expectedFile('app/server.js', 0),
      expectedFile('app/second.js', 1),
      expectedFile('app/broken.js', 2),
      platform('2026-01-02T03:04:05.000Z', 174),
    ],
    properties: {
      jobRunUuid: 'job-of-the-remaining-queries',
      metricResults: [
        {
          rule: { id: 'js/summary/invented-lines', index: 2, toolComponent: { index: 0 } },
          ruleId: 'js/summary/invented-lines',
          value: 36,
        },
      ],
    },
  });

/** The job of the listed queries: two other queries over the same database, whose files it numbers differently. */
const listedLog = () =>
  log({
    files: ['app/second.js', 'app/server.js', 'app/broken.js', 'app/third.js'],
    rules: [rule('js/invented-redirect'), rule('js/invented-forgery')],
    results: [
      finding('js/invented-forgery', 1, 'app/third.js', 3, 12),
      finding('js/invented-redirect', 0, 'app/second.js', 0, 4),
    ],
    notifications: [
      expectedFile('app/server.js', 1),
      expectedFile('app/broken.js', 2),
      expectedFile('app/second.js', 0),
      platform('2026-01-02T03:14:15.000Z', 335),
    ],
    properties: { jobRunUuid: 'job-of-the-listed-queries' },
  });

const parts = (remaining = remainingLog(), listed = listedLog()) => [
  { name: 'the remaining queries', log: remaining },
  { name: 'the listed queries', log: listed },
];
const listed = ['js/invented-forgery', 'js/invented-redirect'];
const mergeError = (pattern) => (error) => error instanceof SarifMergeError && pattern.test(error.message);

/** What a result, notification or metric refers to, by identifier: checks every position it carries on the way. */
function resolved(run, entry) {
  const components = [run.tool.driver, ...run.tool.extensions];
  const files = [];
  const visit = (node) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== 'object') return undefined;
    if (node.artifactLocation) {
      assert.equal(run.artifacts[node.artifactLocation.index].location.uri, node.artifactLocation.uri);
      files.push(node.artifactLocation.uri);
    }
    return Object.values(node).forEach(visit);
  };
  visit(entry);
  const reference = entry.rule ?? entry.descriptor;
  const component = components[(reference.toolComponent?.index ?? -1) + 1];
  const described = (entry.rule ? component.rules : component.notifications)[reference.index];
  assert.equal(described.id, reference.id);
  return { id: reference.id, component: component.name, files: [...new Set(files)] };
}

test('two parts become the one run of a single analysis, with every position rewritten', () => {
  const merged = mergeSarif(parts(), { category });
  assert.deepEqual(Object.keys(merged), ['$schema', 'version', 'runs']);
  assert.equal(merged.runs.length, 1, 'code scanning rejects two runs of one tool and category');
  const [run] = merged.runs;
  assert.deepEqual(run.automationDetails, { id: `${category}/` });
  assert.equal(run.columnKind, 'utf16CodeUnits');

  // The tool and the packs once, with the rules of both parts.
  assert.deepEqual(
    [run.tool.driver, ...run.tool.extensions].map((component) => [
      component.name,
      component.semanticVersion,
      component.rules?.map((entry) => entry.id),
      component.notifications?.map((entry) => entry.id),
    ]),
    [
      ['CodeQL', '9.9.9', [], ['js/baseline/expected-extracted-files', 'cli/platform']],
      [
        'invented/javascript-queries',
        '1.2.3+abc',
        [
          'js/invented-xss',
          'js/invented-path',
          'js/summary/invented-lines',
          'js/invented-redirect',
          'js/invented-forgery',
        ],
        ['js/diagnostics/extracted-files'],
      ],
      ['invented/javascript-all', '4.5.6+abc', undefined, undefined],
    ],
  );
  assert.deepEqual(run.tool.extensions[0].rules[3], rule('js/invented-redirect'));

  // Every file once, each numbered by its place.
  assert.deepEqual(
    run.artifacts.map((artifact) => [artifact.location.uri, artifact.location.index]),
    [
      ['app/server.js', 0],
      ['app/second.js', 1],
      ['app/broken.js', 2],
      ['app/third.js', 3],
    ],
  );

  // The results of both parts, each still naming its rule and its files.
  assert.deepEqual(
    run.results.map((result) => resolved(run, result)),
    [
      { id: 'js/invented-path', component: 'invented/javascript-queries', files: ['app/second.js'] },
      { id: 'js/invented-xss', component: 'invented/javascript-queries', files: ['app/server.js'] },
      { id: 'js/invented-forgery', component: 'invented/javascript-queries', files: ['app/third.js'] },
      { id: 'js/invented-redirect', component: 'invented/javascript-queries', files: ['app/second.js'] },
    ],
  );
  assert.deepEqual(
    run.results.map((result) => [result.rule.index, result.locations[0].physicalLocation.artifactLocation.index]),
    [
      [1, 1],
      [0, 0],
      [4, 3],
      [3, 1],
    ],
  );
  const forgery = run.results[2];
  assert.equal(forgery.codeFlows[0].threadFlows[0].locations[0].location.physicalLocation.artifactLocation.index, 3);
  assert.equal(forgery.relatedLocations[0].physicalLocation.artifactLocation.index, 3);
  assert.deepEqual(forgery.partialFingerprints, listedLog().runs[0].results[0].partialFingerprints);

  // One successful invocation. What both parts report about the same database is there once; the event of the
  // analysis itself is that of the first part.
  assert.equal(run.invocations.length, 1);
  const [invocation] = run.invocations;
  assert.equal(invocation.executionSuccessful, true);
  assert.deepEqual(
    invocation.toolExecutionNotifications.map((notification) => {
      const { id, component, files } = resolved(run, notification);
      return [id, component, files.join()];
    }),
    [
      ['js/diagnostics/extracted-files', 'invented/javascript-queries', 'app/server.js'],
      ['js/baseline/expected-extracted-files', 'CodeQL', 'app/server.js'],
      ['js/baseline/expected-extracted-files', 'CodeQL', 'app/second.js'],
      ['js/baseline/expected-extracted-files', 'CodeQL', 'app/broken.js'],
      ['cli/platform', 'CodeQL', ''],
    ],
  );
  assert.equal(invocation.toolExecutionNotifications[4].timeUtc, '2026-01-02T03:04:05.000Z');

  // The metric with its rule, the properties both parts agree on, and no property of one job.
  assert.deepEqual(Object.keys(run.properties), ['semmle.formatSpecifier', 'codeqlConfigSummary', 'metricResults']);
  assert.deepEqual(resolved(run, run.properties.metricResults[0]).id, 'js/summary/invented-lines');
  assert.equal(run.properties.metricResults[0].value, 36);
  // The parts are not changed.
  const input = parts();
  const before = JSON.stringify(input);
  mergeSarif(input, { category });
  assert.equal(JSON.stringify(input), before);
});

test('rules that the tool itself holds are merged by position as well', () => {
  // Without grouping by pack the CLI writes the rules into the tool and numbers results with `ruleIndex`.
  const flat = (source) => {
    const [run] = source.runs;
    const [pack] = run.tool.extensions;
    run.tool.driver.rules = pack.rules;
    pack.rules = [];
    for (const result of run.results) {
      result.ruleIndex = result.rule.index;
      result.rule = { id: result.ruleId, index: result.rule.index };
    }
    for (const metric of run.properties.metricResults ?? []) {
      metric.ruleIndex = metric.rule.index;
      delete metric.rule;
    }
    return source;
  };
  const [run] = mergeSarif(parts(flat(remainingLog()), flat(listedLog())), { category }).runs;
  assert.deepEqual(
    run.tool.driver.rules.map((entry) => entry.id),
    ['js/invented-xss', 'js/invented-path', 'js/summary/invented-lines', 'js/invented-redirect', 'js/invented-forgery'],
  );
  for (const result of run.results) {
    assert.equal(run.tool.driver.rules[result.ruleIndex].id, result.ruleId);
    assert.equal(result.rule.index, result.ruleIndex);
    assert.equal(result.rule.toolComponent, undefined);
  }
  assert.deepEqual(
    run.results.map((result) => result.ruleIndex),
    [1, 0, 4, 3],
  );
  assert.equal(run.properties.metricResults[0].ruleIndex, 2);
});

test('a rule that both files hold is one rule, and the same result of both is one result', () => {
  const again = listedLog();
  const [run] = again.runs;
  // The second file also holds a rule of the first, at another position, with the same result and a new one.
  run.tool.extensions[0].rules.push(rule('js/invented-xss'));
  run.results.push(
    finding('js/invented-xss', 2, 'app/server.js', 1, 5),
    finding('js/invented-xss', 2, 'app/third.js', 3, 30),
  );
  const [merged] = mergeSarif(parts(remainingLog(), again), { category }).runs;
  const ids = merged.tool.extensions[0].rules.map((entry) => entry.id);
  assert.equal(ids.filter((id) => id === 'js/invented-xss').length, 1);
  assert.equal(ids.length, 5);
  const xss = merged.results.filter((result) => result.ruleId === 'js/invented-xss');
  assert.deepEqual(
    xss.map((result) => [result.rule.index, resolved(merged, result).files.join()]),
    [
      [0, 'app/server.js'],
      [0, 'app/third.js'],
    ],
  );
  assert.equal(merged.results.length, 5);

  // One identifier with two definitions is not one rule.
  const other = listedLog();
  other.runs[0].tool.extensions[0].rules.push(rule('js/invented-xss', 'note'));
  assert.throws(
    () => mergeSarif(parts(remainingLog(), other), { category }),
    mergeError(/the listed queries: js\/invented-xss is defined differently/),
  );
});

test('a file without results adds its rules and nothing else', () => {
  const empty = listedLog();
  empty.runs[0].results = [];
  const [run] = mergeSarif(parts(remainingLog(), empty), { category }).runs;
  assert.equal(run.results.length, 2);
  assert.equal(run.tool.extensions[0].rules.length, 5);
  assert.deepEqual(
    run.artifacts.map((artifact) => artifact.location.uri),
    ['app/server.js', 'app/second.js', 'app/broken.js', 'app/third.js'],
  );
  // Also as the first part, and when neither part found anything.
  const none = remainingLog();
  none.runs[0].results = [];
  const [reversed] = mergeSarif(
    [
      { name: 'the listed queries', log: empty },
      { name: 'the remaining queries', log: none },
    ],
    { category },
  ).runs;
  assert.deepEqual(reversed.results, []);
  assert.equal(reversed.tool.extensions[0].rules.length, 5);
  assert.equal(reversed.invocations[0].executionSuccessful, true);
});

test('a part that is not a complete analysis of the same tool and category is not merged', () => {
  const changed = (change) => {
    const part = listedLog();
    change(part.runs[0], part);
    return () => mergeSarif(parts(remainingLog(), part), { category });
  };
  for (const [change, pattern] of [
    [(run) => (run.invocations[0].executionSuccessful = false), /the listed queries: the analysis did not complete/],
    [(run) => delete run.invocations[0].executionSuccessful, /the analysis did not complete/],
    [(run) => (run.invocations = []), /0 invocations/],
    [(run) => delete run.invocations, /0 invocations/],
    [(run) => delete run.results, /no results array/],
    [(run, part) => part.runs.push(structuredClone(run)), /2 runs/],
    [(run, part) => (part.runs = []), /0 runs/],
    [(run, part) => delete part.runs, /not a SARIF log/],
    [(run) => (run.automationDetails = { id: '/language:csharp/' }), /category "\/language:csharp\/", expected/],
    [(run) => delete run.automationDetails, /category undefined, expected/],
    [(run) => (run.tool.driver.semanticVersion = '9.9.8'), /the tool differs from that of the remaining queries/],
    [(run) => (run.tool.driver.name = 'Other'), /the tool differs/],
    [(run) => (run.tool.extensions[0].semanticVersion = '1.2.4'), /pack invented\/javascript-queries differs/],
    [(run, part) => (part.version = '2.2.0'), /the log's version differs/],
    [(run) => (run.columnKind = 'unicodeCodePoints'), /the run's columnKind differs/],
    [(run) => (run.properties.codeqlConfigSummary = { queries: [] }), /the run property codeqlConfigSummary differs/],
    [(run) => (run.results[0].rule.index = 7), /points to position 7, which the run does not have/],
    [(run) => (run.results[0].rule.index = 0), /names js\/invented-forgery and points to js\/invented-redirect/],
    [(run) => (run.results[0].locations[0].physicalLocation.artifactLocation.index = 9), /points to file 9/],
    [
      (run) => (run.results[0].locations[0].physicalLocation.artifactLocation.index = 0),
      /names app\/third.js and points to app\/second.js/,
    ],
    [(run) => (run.results[0].rule.toolComponent.index = 5), /points to a pack the run does not have/],
  ])
    assert.throws(changed(change), mergeError(pattern), String(change));
  // A field this merge does not know is kept when one part has it or both agree on it, and refused when they differ.
  const withExitCode = (source, exitCode) => {
    source.runs[0].invocations[0].exitCode = exitCode;
    return source;
  };
  const exitCode = (...pair) => mergeSarif(parts(...pair), { category }).runs[0].invocations[0].exitCode;
  assert.equal(exitCode(remainingLog(), withExitCode(listedLog(), 0)), 0);
  assert.equal(exitCode(withExitCode(remainingLog(), 0), withExitCode(listedLog(), 0)), 0);
  assert.throws(
    () => exitCode(withExitCode(remainingLog(), 0), withExitCode(listedLog(), 1)),
    mergeError(/the listed queries: the invocation's exitCode differs from that of the remaining queries/),
  );
  assert.throws(() => mergeSarif([parts()[0]], { category }), mergeError(/at least two analyses/));
  // The category is matched with or without its closing slash.
  assert.equal(mergeSarif(parts(), { category: `${category}/` }).runs.length, 1);
  assert.throws(() => mergeSarif(parts(), { category: '/language:javascript' }), mergeError(/expected/));
});

test('each job must have run its side of the query split', () => {
  const check =
    (remaining, listedPart, ids = listed) =>
    () =>
      checkQuerySplit({ listed: ids, listedLog: listedPart, remainingLog: remaining });
  assert.doesNotThrow(check(remainingLog(), listedLog()));
  assert.throws(
    check(remainingLog(), listedLog(), [...listed, 'js/invented-bomb']),
    mergeError(/listed queries did not run js\/invented-bomb/),
  );
  assert.throws(
    check(remainingLog(), listedLog(), ['js/invented-forgery']),
    mergeError(/listed queries also ran js\/invented-redirect/),
  );
  // The job of the remaining queries ran without its filter.
  const everything = remainingLog();
  everything.runs[0].tool.extensions[0].rules.push(rule('js/invented-redirect'));
  assert.throws(check(everything, listedLog()), mergeError(/remaining queries also ran js\/invented-redirect/));
  const nothing = remainingLog();
  nothing.runs[0].tool.extensions[0].rules = [];
  assert.throws(check(nothing, listedLog()), mergeError(/remaining queries ran no query/));
});

test('the listed queries are read from their configuration as a YAML parser reads them', () => {
  const text = [
    '# A comment that names - js/not-this',
    'paths-ignore:',
    '  - test',
    'query-filters:',
    '  - exclude:',
    '      id: /.*/',
    '  - include:',
    '      id:',
    '        - js/invented-forgery',
    '        # between two entries',
    '',
    '        - js/invented-redirect',
    'other:',
    '        - js/not-this-either',
    '',
  ];
  assert.deepEqual(listedQueryIds(text.join('\n')), listed);
  assert.deepEqual(listedQueryIds(text.join('\r\n')), listed);
  const lines = (change) => () => listedQueryIds(change([...text]).join('\n'));
  assert.throws(
    lines((copy) => copy.toSpliced(6, 1, '  - exclude:')),
    mergeError(/no `include` filter/),
  );
  assert.throws(
    lines((copy) => copy.toSpliced(7, 1, '      kind:')),
    mergeError(/no `include` filter/),
  );
  assert.throws(
    lines((copy) => copy.toSpliced(8, 4)),
    mergeError(/lists no query id/),
  );
  assert.throws(
    lines((copy) => copy.toSpliced(11, 1, '        - js/invented-forgery')),
    mergeError(/twice/),
  );
});

test('the command writes the merged file only when both jobs completed their side of the split', (t) => {
  const directory = tempDirSync('paqvilo-codeql-merge-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = (name, contents) => {
    const target = path.join(directory, name);
    fs.writeFileSync(target, typeof contents === 'string' ? contents : JSON.stringify(contents));
    return target;
  };
  const queries = file(
    'listed.yml',
    [
      'query-filters:',
      '  - exclude:',
      '      id: /.*/',
      '  - include:',
      '      id:',
      ...listed.map((id) => `        - ${id}`),
      '',
    ].join('\n'),
  );
  const output = path.join(directory, 'merged', 'javascript.sarif');
  const args = (overrides = {}) =>
    Object.entries({
      category,
      queries,
      listed: file('listed.sarif', listedLog()),
      remaining: file('remaining.sarif', remainingLog()),
      output,
      ...overrides,
    }).flatMap(([name, value]) => [`--${name}`, value]);

  // As the workflow runs it: a process of its own, in a folder that does not exist yet.
  const run = spawnSync(process.execPath, [script, ...args()], { encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^Merged 5 rules and 4 results into /);
  assert.deepEqual(JSON.parse(fs.readFileSync(output, 'utf8')), mergeSarif(parts(), { category }));

  // A failed analysis in one job: the process fails, names the job, and the file of the earlier merge is gone.
  const failedLog = listedLog();
  failedLog.runs[0].invocations[0].executionSuccessful = false;
  const failed = spawnSync(process.execPath, [script, ...args({ listed: file('failed.sarif', failedLog) })], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /^::error::the listed queries: the analysis did not complete successfully\.$/m);
  assert.equal(failed.stdout, '');
  assert.equal(fs.existsSync(output), false, 'nothing is left to upload');

  // Every other way of not having two complete parts, without a process each.
  const everything = remainingLog();
  everything.runs[0].tool.extensions[0].rules.push(rule('js/invented-redirect'));
  for (const [overrides, pattern] of [
    [{ listed: path.join(directory, 'absent.sarif') }, /The result of the listed queries is missing .*ENOENT/],
    [{ remaining: path.join(directory, 'absent.sarif') }, /The result of the remaining queries is missing/],
    [{ remaining: file('cut.sarif', '{"runs":[') }, /The result of the remaining queries is not JSON/],
    [{ queries: path.join(directory, 'absent.yml') }, /The configuration of the listed queries is missing/],
    [{ remaining: file('everything.sarif', everything) }, /remaining queries also ran js\/invented-redirect/],
    [{ listed: file('remaining-again.sarif', remainingLog()) }, /listed queries did not run/],
    [{ category: '/language:csharp' }, /expected "\/language:csharp\/"/],
  ]) {
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, 'the merge of an earlier attempt');
    assert.throws(() => main(args(overrides)), mergeError(pattern), JSON.stringify(overrides));
    assert.equal(fs.existsSync(output), false, JSON.stringify(overrides));
  }
  assert.match(main(args()), /^Merged 5 rules and 4 results/);
  assert.equal(fs.existsSync(output), true);
  for (const [bad, pattern] of [
    [['--category', category], /Option --queries is required/],
    [[...args(), '--upload', 'yes'], /Unknown option --upload/],
    [[...args(), '--output', output], /Option --output takes one value, once/],
    [['--output'], /Option --output takes one value, once/],
  ])
    assert.throws(() => main(bad), mergeError(pattern));
  const help = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8', windowsHide: true });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage: node \.github\/scripts\/codeql-merge-sarif\.mjs /);
});
