// @test-kind tooling: the replay entry files and their partition of the recorded case inventory
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { REPLAY_PARTS, replayEntryFile, replayPartOf, replayPartOptions } from './support/parity-replay-parts.mjs';

const testDir = fileURLToPath(new URL('./', import.meta.url));
const parts = Array.from({ length: REPLAY_PARTS }, (_, index) => index + 1);
const optionsOf = (part) => replayPartOptions(pathToFileURL(path.join(testDir, replayEntryFile(part))));
// The whole runner: what an entry file holds besides its comments.
const RUNNER = [
  "import { replayParityDirectory } from '../testing/parity-cases.mjs';",
  "import { replayPartOptions } from './support/parity-replay-parts.mjs';",
  'await replayParityDirectory(replayPartOptions(import.meta.url));',
];

// The case files below a directory with their case ids. Listed here, not by the replay runner, with the names the
// runner takes from a path: the folder is the surface and the file name the suite.
function inventory(casesDir) {
  return fs
    .readdirSync(casesDir, { recursive: true })
    .filter((name) => name.endsWith('.json'))
    .map((name) => {
      const file = path.join(casesDir, name);
      return {
        surface: path.basename(path.dirname(file)),
        suite: path.basename(file, '.json'),
        ids: JSON.parse(fs.readFileSync(file, 'utf8')).cases.map((item) => item.id),
      };
    });
}

// Every case that is not replayed by exactly one part, with the parts that replay it.
function wronglyReplayed(caseFiles, selects) {
  return caseFiles.flatMap(({ surface, suite, ids }) => {
    const by = selects.flatMap((select, index) => (select({ surface, suite }) ? [index + 1] : []));
    return by.length === 1 ? [] : ids.map((id) => `${surface}/${suite}#${id} in parts [${by.join(', ')}]`);
  });
}

test('mirage/test holds one entry file for each part and no other', () => {
  // The same names as the pattern in sonar-project.properties, which expects files without a test call of their own.
  const found = fs
    .readdirSync(testDir)
    .filter((name) => /^parity-replay.*[.]test[.]mjs$/.test(name))
    .sort();
  assert.deepEqual(found, parts.map(replayEntryFile).sort());
});

test('every entry file is the same runner under the same parity tag', () => {
  const texts = parts.map((part) => fs.readFileSync(path.join(testDir, replayEntryFile(part)), 'utf8').split(/\r?\n/));
  for (const [index, lines] of texts.entries()) {
    const name = replayEntryFile(index + 1);
    assert.match(lines[0], /^[/][/] @test-kind parity: \S/, name);
    assert.equal(lines[0], texts[0][0], name);
    assert.deepEqual(
      lines.filter((line) => line !== '' && !line.startsWith('//')),
      RUNNER,
      name,
    );
  }
});

test('every recorded case is replayed by exactly one entry file', () => {
  const options = parts.map(optionsOf);
  for (const [key, folder] of [
    ['cases', 'cases'],
    ['adapters', 'adapters'],
    ['knownGaps', 'known-gaps'],
  ])
    for (const [index, item] of options.entries())
      assert.equal(item[key].href, new URL(`./parity/${folder}/`, import.meta.url).href, replayEntryFile(index + 1));
  const caseFiles = inventory(fileURLToPath(options[0].cases));
  assert.ok(caseFiles.length > 0);
  assert.deepEqual(
    caseFiles.filter(({ ids }) => ids.length === 0),
    [],
  );
  assert.deepEqual(
    wronglyReplayed(
      caseFiles,
      options.map((item) => item.select),
    ),
    [],
  );
  for (const caseFile of caseFiles) assert.equal(options[replayPartOf(caseFile) - 1].select(caseFile), true);
  // A part without a case file would be an entry file that registers no test.
  for (const [index, { select }] of options.entries())
    assert.ok(caseFiles.some(select), `${replayEntryFile(index + 1)} replays no case file`);
});

test('a case that no part replays, or that two parts replay, is named', () => {
  const caseFiles = [
    { surface: 'invented', suite: 'first', ids: ['a', 'b'] },
    { surface: 'invented', suite: 'second', ids: ['c'] },
    { surface: 'invented', suite: 'third', ids: ['d'] },
  ];
  const selects = [({ suite }) => suite !== 'first', ({ suite }) => suite === 'third'];
  assert.deepEqual(wronglyReplayed(caseFiles, selects), [
    'invented/first#a in parts []',
    'invented/first#b in parts []',
    'invented/third#d in parts [1, 2]',
  ]);
});

test('a file that is not the entry file of a part gets no options', () => {
  for (const name of [
    `parity-replay-${REPLAY_PARTS + 1}.test.mjs`,
    'parity-replay-1.test.mjs',
    'parity-replay-0.test.mjs',
    'replay-parts.test.mjs',
  ])
    assert.throws(() => replayPartOptions(pathToFileURL(path.join(testDir, name))), /is not a replay entry file/, name);
});
