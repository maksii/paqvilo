// @test-kind contract: a comparison command never writes over a file that it reads, and a draft leaves the file of a dataset alone when the capture has nothing of it (mirage/docs/hosted-data.md, docs/cli.md)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { smallPortal } from '../../test/helpers/small-portal.mjs';
import { hostedSite, recordId } from './support/hosted-site.mjs';

const CAPTURED = '.paqvilo/hosted-configuration/contoso/dev.json';
const ROWS = '.paqvilo/hosted-data/contoso/dev.json';
const columns = { columns: ['x_name'] };
const table = (name, number) => ({
  ...{ set: `${name}s`, id: `${name}id`, name: 'x_name', columns: { x_name: 'String' } },
  rows: [{ [`${name}id`]: recordId(number), x_name: `Row ${number}` }],
});
const siteOf = (t, options = {}) =>
  hostedSite(t, {
    data: { x_town: table('x_town', 1), x_road: table('x_road', 2), x_shop: table('x_shop', 3) },
    mirage: {
      hostedData: {
        places: { file: 'data/places.json', tables: { x_town: columns, x_road: columns } },
        shops: { file: 'data/shops.json', tables: { x_shop: columns } },
      },
    },
    ...options,
  });
const read = ({ file }, name) => fs.readFileSync(file(name), 'utf8');

test('a renamed dataset with a dropped table keeps its file, and a valid one of the same run is drafted', async (t) => {
  const site = siteOf(t);
  await site.captureData();
  await site.compareData('--draft');
  const places = read(site, 'data/places.json');
  const shops = read(site, 'data/shops.json');
  fs.rmSync(site.file('data/shops.json'));
  const catalogue = JSON.parse(read(site, 'paqvilo.config.yml'));
  const { hostedData } = catalogue.sites.contoso.mirage;
  hostedData.towns = { file: hostedData.places.file, tables: { x_town: columns } };
  delete hostedData.places;
  site.write('paqvilo.config.yml', catalogue);

  const { status, comparison } = await site.compareData('--draft');
  assert.equal(status, 1);
  assert.ok(comparison.findings.some(({ code, key }) => code === 'HOSTED_CAPTURE_MISSING' && key === 'towns'));
  assert.deepEqual(
    comparison.draft.map(({ dataset, captured, written, rows }) => [dataset, captured, written, rows]),
    [
      ['shops', true, true, { x_shop: 1 }],
      ['towns', false, false, { x_town: 1, x_road: 1 }],
    ],
  );
  assert.equal(read(site, 'data/places.json'), places);
  assert.equal(read(site, 'data/shops.json'), shops);
});

test('a dataset whose tables all changed after the capture keeps a table that is no longer declared', async (t) => {
  const site = siteOf(t);
  await site.captureData();
  await site.compareData('--draft');
  const places = read(site, 'data/places.json');
  const catalogue = JSON.parse(read(site, 'paqvilo.config.yml'));
  catalogue.sites.contoso.mirage.hostedData.places.tables = { x_town: { ...columns, limit: 7 } };
  site.write('paqvilo.config.yml', catalogue);
  const { comparison } = await site.compareData('--draft');
  assert.deepEqual([comparison.draft[0].captured, comparison.draft[0].written], [false, false]);
  assert.equal(read(site, 'data/places.json'), places);
});

/** A refusal that names the output, after which the input has the same bytes. */
async function assertRefused(site, { command, option, output, input }) {
  const before = read(site, input);
  const { status, stdout } = await site[command](option, output);
  const { error } = JSON.parse(stdout);
  assert.deepEqual([status, error?.code], [1, 'invalid_argument'], `${command} ${option} ${output}`);
  assert.ok(error.message.includes(site.file(path.normalize(output))), error.message);
  assert.equal(read(site, input), before);
}

test('compare-hosted and compare-data refuse an output that is a capture or a dataset file', async (t) => {
  const site = siteOf(t, { records: [['contentsnippet', recordId(9), 'Title', { value: 'Orders' }]] });
  await site.capture();
  await site.captureData();
  await site.compareData('--draft');
  for (const [name, target] of [
    ['hosted.md', CAPTURED],
    ['hosted.yml', CAPTURED],
    ['rows.md', ROWS],
    ['rows.yml', ROWS],
    ['dataset.md', 'data/places.json'],
  ])
    fs.symlinkSync(site.file(target), site.file(name));
  fs.linkSync(site.file(ROWS), site.file('hard.json'));
  const hosted = { command: 'compare', input: CAPTURED };
  const data = { command: 'compareData', input: ROWS };
  for (const run of [
    { ...hosted, option: '--report', output: CAPTURED },
    { ...hosted, option: '--report', output: `data/../${CAPTURED}` },
    { ...hosted, option: '--report', output: 'hosted.md' },
    { ...hosted, option: '--draft', output: 'hosted.yml' },
    { ...data, option: '--report', output: ROWS },
    { ...data, option: '--report', output: 'rows.md' },
    { ...data, option: '--report', output: 'hard.json' },
    { ...data, option: '--draft-corrections', output: 'rows.yml' },
    { ...data, option: '--report', output: 'dataset.md', input: 'data/places.json' },
  ])
    await assertRefused(site, run);
  // Another name beside the capture stays possible.
  assert.equal((await site.compare('--report', 'out/hosted.md')).status, 0);
  assert.equal((await site.compareData('--report', 'out/rows.md')).status, 0);
});

const tool = (site, script, ...args) =>
  spawnSync(process.execPath, [fileURLToPath(new URL(`../${script}.mjs`, import.meta.url)), ...args], {
    cwd: site.directory,
    encoding: 'utf8',
    windowsHide: true,
  });

test('the suites with an output folder refuse one whose report or capture is a file that they read', (t) => {
  const site = smallPortal(t);
  const matrix = { version: 1, scenarios: [{ id: 'one', steps: [{ goto: '/' }] }] };
  site.write('matrix.json', matrix);
  site.write('out/report.json', { version: 1, entries: [] });
  site.write('out/one/diff.json', matrix);
  site.write('out/run-native.json', {});
  site.write('out/one/native/meta.json', {});
  site.write('out/scenarios/one/root-1.live.json', {});
  site.write('out/reference-parity.json', [{ id: 'home', path: '/' }]);
  const compare = ['baseline-suite', 'compare', '--out', 'out'];
  const capture = ['baseline-suite', 'capture', '--out', 'out', '--side', 'mirage', '--label', 'native'];
  // Nothing listens there: a run that is not refused fails later, with another message.
  const local = ['--local', 'http://127.0.0.1:9', '--origin', 'https://example.invalid'];
  for (const [input, args] of [
    ['out/report.json', [...compare, '--matrix', 'matrix.json', '--allowlist', 'out/report.json']],
    ['out/one/diff.json', [...compare, '--matrix', 'out/one/diff.json']],
    ['out/run-native.json', [...capture, '--matrix', 'matrix.json', '--ids', 'out/run-native.json']],
    ['out/one/native/meta.json', [...capture, '--matrix', 'matrix.json', '--ids', 'out/one/native/meta.json']],
    ['out/report.json', ['parity-suite', ...local, '--out', 'out', '--ids', 'out/report.json']],
    [
      'out/scenarios/one/root-1.live.json',
      ['parity-suite', ...local, '--out', 'out', '--ids', 'out/scenarios/one/root-1.live.json'],
    ],
    [
      'out/reference-parity.json',
      [
        ...['reference-parity', ...local, '--cdp', 'http://127.0.0.1:9'],
        ...['--output', 'out', '--plan', 'out/reference-parity.json'],
      ],
    ],
  ]) {
    const before = read(site, input);
    const { status, stdout, stderr } = tool(site, ...args);
    assert.notEqual(status, 0, args.join(' '));
    assert.ok((stdout + stderr).includes(`The output ${site.file(path.normalize(input))} would replace`), stderr);
    assert.equal(read(site, input), before, args.join(' '));
  }
});
