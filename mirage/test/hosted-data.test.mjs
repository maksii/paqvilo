// @test-kind contract: capture-data reads the declared rows of a hosted environment, compare-data writes them as a dataset file, and a start applies that file as it applies any startup dataset (mirage/docs/hosted-data.md)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { captureOutcome } from '../lib/hosted-data-report.mjs';
import { createSimulator } from '../server.mjs';
import { HOME, hostedSite, recordId } from './support/hosted-site.mjs';

const NORTH = recordId(21);
const SWITCH = recordId(31);
const OTHER = recordId(32);
const NAME_OF = '@OData.Community.Display.V1.FormattedValue';
const TABLE_OF = '@Microsoft.Dynamics.CRM.lookuplogicalname';

const switchRow = (id, name, enabled, region = NORTH) => ({
  '@odata.etag': 'W/"1"',
  x_featureswitchid: id,
  x_name: name,
  x_enabled: enabled,
  _x_region_value: region,
  [`_x_region_value${NAME_OF}`]: 'North',
  [`_x_region_value${TABLE_OF}`]: 'x_region',
});
const tables = () => ({
  x_featureswitch: {
    ...{ set: 'x_featureswitches', id: 'x_featureswitchid', name: 'x_name' },
    columns: { x_name: 'String', x_enabled: 'Boolean', x_region: 'Lookup' },
    targets: { x_region: ['x_region'] },
    rows: [switchRow(OTHER.toUpperCase(), 'New basket', false), switchRow(SWITCH, 'Quick order', true)],
  },
  x_region: {
    ...{ set: 'x_regions', id: 'x_regionid', name: 'x_name', columns: { x_name: 'String' } },
    rows: [{ x_regionid: NORTH, x_name: 'North' }],
  },
});
const declared = () => ({
  switches: {
    file: 'data/switches.json',
    tables: {
      x_featureswitch: { columns: ['x_name', 'x_enabled', 'x_region'], filter: "x_name ne 'a&b'" },
      x_region: { columns: ['x_name'] },
    },
  },
});
const FILE = 'data/switches.json';

function siteOf(t, { mirage, ...options } = {}) {
  const data = tables();
  return { data, site: hostedSite(t, { data, mirage: { hostedData: declared(), ...mirage }, ...options }) };
}
const readFile = (site, name = FILE) => fs.readFileSync(site.file(name), 'utf8');
const start = (site, options) =>
  createSimulator({ config: site.file('paqvilo.config.yml'), site: 'contoso', port: 0, watch: false, ...options });
/** Starts with the same state file, and gives what `read` answers. */
async function started(site, options, read = () => null) {
  const simulator = await start(site, { stateFile: site.file('state.json'), ...options });
  try {
    return await read(simulator);
  } finally {
    await simulator.close();
  }
}
const names = ({ store }) => store.state.tables.x_featureswitch.map(({ x_name: name }) => name);

test('the declared columns are captured, and the draft is a dataset with a header, ordered rows and stable IDs', async (t) => {
  const { site } = siteOf(t);
  const { capture } = await site.captureData();
  assert.deepEqual(capture.notReadable, {});
  const first = await site.compareData();
  assert.equal(first.status, 0, first.stdout);
  assert.deepEqual(first.comparison.datasets[0].counts, { equal: 0, differs: 0, localOnly: 0, hostedOnly: 3 });
  assert.equal(fs.existsSync(site.file(FILE)), false, 'a comparison writes nothing');

  const { status, comparison } = await site.compareData('--draft');
  assert.equal(status, 0);
  assert.deepEqual(comparison.draft[0].rows, { x_featureswitch: 2, x_region: 1 });
  assert.deepEqual(comparison.draft[0].openLookups, []);
  const { provenance, mappings, tables: rows } = JSON.parse(readFile(site));
  const region = { id: NORTH, logical_name: 'x_region', name: 'North' };
  assert.deepEqual(rows, {
    x_featureswitch: [
      { x_featureswitchid: SWITCH, x_name: 'Quick order', x_enabled: true, x_region: region },
      { x_featureswitchid: OTHER, x_name: 'New basket', x_enabled: false, x_region: region },
    ],
    x_region: [{ x_regionid: NORTH, x_name: 'North' }],
  });
  assert.deepEqual(mappings.x_featureswitch, {
    entitySet: 'x_featureswitches',
    idColumn: 'x_featureswitchid',
    nameColumn: 'x_name',
  });
  const { site: name, environment, capturedAt, toolkit, tables: about } = provenance;
  assert.deepEqual([name, environment, capturedAt], ['contoso', 'dev', capture.capturedAt]);
  assert.match(toolkit, /^\d+\.\d+\.\d+/);
  assert.deepEqual(about.x_featureswitch, {
    columns: ['x_name', 'x_enabled', 'x_region'],
    filter: "x_name ne 'a&b'",
    rows: 2,
  });
});

test('a second capture of unchanged data gives an identical file, and a changed row a small difference', async (t) => {
  const { data, site } = siteOf(t);
  await site.captureData({ now: new Date(Date.now() - 60_000) });
  await site.compareData('--draft');
  const before = readFile(site);
  data.x_featureswitch.rows.reverse();
  await site.captureData();
  const again = await site.compareData('--draft');
  assert.equal(again.comparison.draft[0].written, false);
  assert.equal(readFile(site), before);

  data.x_featureswitch.rows.find(({ x_name: name }) => name === 'New basket').x_enabled = true;
  await site.captureData();
  const { comparison } = await site.compareData('--draft', '--report', 'out/owner.md');
  assert.deepEqual(
    comparison.datasets[0].rows.map(({ name, column, local, hosted }) => [name, column, local, hosted]),
    [['New basket', 'x_enabled', false, true]],
  );
  const lines = (text) => text.split('\n').filter((line) => !/"(?:capturedAt|version|fingerprint)"/.test(line));
  const changed = lines(readFile(site)).filter((line, index) => line !== lines(before)[index]);
  assert.deepEqual(changed, ['        "x_enabled": true,']);
  assert.match(readFile(site, 'out/owner.md'), /x_featureswitch New basket x_enabled[^]*Dataset false, hosted true/);
});

test('rows on one side only are named, and --fail-on decides the exit code', async (t) => {
  const { data, site } = siteOf(t);
  await site.captureData();
  await site.compareData('--draft');
  data.x_featureswitch.rows = [switchRow(SWITCH, 'Quick order', true), switchRow(recordId(33), 'Late fee', true)];
  await site.captureData();
  const { status, comparison } = await site.compareData('--fail-on', 'warning');
  assert.equal(status, 1);
  assert.deepEqual(
    comparison.findings.map(({ code, key }) => [code, key]),
    [
      ['HOSTED_RECORD_MISSING', 'x_featureswitch New basket'],
      ['HOSTED_RECORD_ONLY_HOSTED', 'x_featureswitch Late fee'],
    ],
  );
  assert.equal((await site.compareData()).status, 0);
  assert.equal((await site.compareData('--fail-on-rule', 'HOSTED_RECORD_MISSING')).status, 1);
  assert.equal((await site.compareData('--fail-on-rule', 'HOSTED_VALUE_DIFFERS,DATASET_ROW_COLLISION')).status, 0);
});

test('a table that cannot be read, or reads as empty, is reported and keeps its rows in the file', async (t) => {
  const { data, site } = siteOf(t);
  await site.captureData();
  await site.compareData('--draft');
  const before = readFile(site);
  data.x_region.status = 403;
  data.x_featureswitch.rows = [];
  const { capture } = await site.captureData();
  assert.deepEqual(capture.notReadable, { switches: { x_region: 'the signed-in person may not read this table' } });
  const { comparison } = await site.compareData('--draft');
  assert.deepEqual(
    comparison.findings.map(({ code, key }) => [code, key]),
    [
      ['HOSTED_VALUE_NOT_READABLE', 'x_featureswitch'],
      ['HOSTED_VALUE_NOT_READABLE', 'x_region'],
    ],
  );
  assert.equal(readFile(site), before);
});

test('a file that was edited, a stale capture and a changed declaration give no wrong draft', async (t) => {
  const { site } = siteOf(t);
  const missing = await site.compareData('--draft');
  assert.deepEqual([missing.status, missing.comparison.error.code], [1, 'nothing_compared']);
  await site.captureData({ now: new Date(Date.now() - 9 * 86_400_000) });
  const stale = await site.compareData('--draft');
  assert.deepEqual([stale.status, stale.comparison.error.code], [1, 'stale_capture']);
  await site.captureData();
  await site.compareData('--draft');
  const own = readFile(site).replace('Quick order', 'My own name');
  site.write(FILE, own);
  const edited = await site.compareData('--draft');
  assert.deepEqual([edited.status, edited.comparison.error.code], [1, 'edited_dataset']);
  assert.equal(readFile(site), own);

  const catalogue = JSON.parse(readFile(site, 'paqvilo.config.yml'));
  catalogue.sites.contoso.mirage.hostedData.switches.tables.x_region.limit = 7;
  site.write('paqvilo.config.yml', catalogue);
  const { comparison } = await site.compareData();
  assert.match(
    JSON.stringify(comparison.findings),
    /x_region: not compared: its declaration changed after the capture/,
  );
});

test('a dataset that the capture lacks is said to be missing, with and without a file, and fails the command', async (t) => {
  const { site } = siteOf(t);
  await site.captureData();
  await site.compareData('--draft');
  const before = readFile(site);
  const catalogue = JSON.parse(readFile(site, 'paqvilo.config.yml'));
  const { hostedData } = catalogue.sites.contoso.mirage;
  hostedData.places = { file: 'data/places.json', tables: { x_region: { columns: ['x_name'] } } };
  hostedData.moved = { ...hostedData.switches, file: 'data/moved.json' };
  delete hostedData.switches;
  site.write('paqvilo.config.yml', catalogue);
  site.write('data/moved.json', before);
  const moved = readFile(site, 'data/moved.json');

  const { status, comparison } = await site.compareData('--draft');
  assert.equal(status, 1);
  assert.equal(comparison.ok, false);
  assert.deepEqual(
    comparison.findings.map(({ severity, code, key, message }) => [severity, code, key, message]),
    ['places', 'moved'].map((id) => [
      'error',
      'HOSTED_CAPTURE_MISSING',
      id,
      `The capture has no dataset ${id}: run capture-data again.`,
    ]),
  );
  assert.deepEqual(
    comparison.draft.map(({ dataset, written, notCompared }) => [dataset, written, notCompared]),
    [
      ['places', false, ['x_region']],
      ['moved', false, ['x_featureswitch', 'x_region']],
    ],
  );
  assert.equal(fs.existsSync(site.file('data/places.json')), false);
  assert.equal(readFile(site, 'data/moved.json'), moved);

  const { stdout } = await site.hosted('mirage', 'compare-data', '--env', 'dev', '--draft');
  assert.doesNotMatch(stdout, /up to date|--draft writes it/);
  assert.match(stdout, /places\.json is not written: nothing of it was captured\./);
  assert.match(stdout, /moved\.json stays as it is: nothing of it was captured\./);
});

test('a draft names the tables that it could not compare instead of calling the file up to date', async (t) => {
  const { data, site } = siteOf(t);
  await site.captureData();
  await site.compareData('--draft');
  const draft = async () => (await site.hosted('mirage', 'compare-data', '--env', 'dev', '--draft')).stdout;
  assert.match(await draft(), /switches\.json is up to date\./);
  data.x_region.status = 403;
  await site.captureData();
  const text = await draft();
  assert.match(text, /switches\.json is unchanged\. Not compared: x_region\./);
  assert.doesNotMatch(text, /up to date/);
});

test('every generated field counts as an edit, not only the rows', async (t) => {
  const { site } = siteOf(t);
  await site.captureData();
  await site.compareData('--draft');
  const written = readFile(site);
  for (const [name, edit] of Object.entries({
    mapping: (dataset) => (dataset.mappings.x_region.nameColumn = 'x_code'),
    header: (dataset) => (dataset.provenance.tables.x_region.columns = ['x_code']),
    section: (dataset) => (dataset.personaRoles = []),
  })) {
    const dataset = JSON.parse(written);
    edit(dataset);
    site.write(FILE, dataset);
    const own = readFile(site);
    const { status, comparison } = await site.compareData('--draft');
    assert.deepEqual([status, comparison.error?.code], [1, 'edited_dataset'], name);
    assert.equal(readFile(site), own, name);
  }
});

test('no file is written when one of them is refused', async (t) => {
  const records = [['contentsnippet', recordId(1), 'Orders/Title', { value: 'Your orders' }]];
  const hostedData = { ...declared(), texts: { records: { contentsnippet: ['Orders/*'] } } };
  const { site } = siteOf(t, { records, mirage: { hostedData } });
  await site.captureData();
  await site.capture();
  site.write('texts.yml', 'other: true\n');
  const refused = await site.compareData('--draft', '--draft-corrections', 'texts.yml', '--report', 'report.md');
  assert.deepEqual([refused.status, refused.comparison.error.code], [1, 'invalid_argument']);
  for (const name of [FILE, 'report.md']) assert.equal(fs.existsSync(site.file(name)), false, name);
  const report = await site.compareData('--draft', '--report', FILE);
  assert.deepEqual([report.status, report.comparison.error.code], [1, 'invalid_argument']);
  assert.equal(fs.existsSync(site.file(FILE)), false);
});

test('a start applies the file, keeps local rows when it changes, and takes the new ones with a refresh', async (t) => {
  const { data, site } = siteOf(t);
  await started(site, {}, ({ store }) => assert.equal(store.state.tables.x_featureswitch, undefined));
  await site.captureData();
  await site.compareData('--draft');
  assert.deepEqual(await started(site, {}, names), ['Quick order', 'New basket']);

  data.x_featureswitch.rows[1].x_name = 'Fast order';
  await site.captureData();
  await site.compareData('--draft');
  await started(site, {}, (simulator) => {
    assert.deepEqual(names(simulator), ['Quick order', 'New basket']);
    assert.match(JSON.stringify(simulator.status().startupPreset.drift), /DATASET_DRIFT.*--refresh-dataset switches/);
  });
  assert.deepEqual(await started(site, { refreshDatasets: ['switches'] }, names), ['Fast order', 'New basket']);
});

test('a startup profile names a dataset that is not for every start, and a file of its own', async (t) => {
  const hostedData = declared();
  hostedData.switches.atStart = false;
  const profiles = {
    plain: {},
    switched: { datasets: ['switches'] },
    own: { datasets: [{ id: 'mine', file: 'data/mine.json' }] },
  };
  const { site } = siteOf(t, { mirage: { hostedData, profiles } });
  const memory = { stateFile: undefined };
  await assert.rejects(
    started(site, { ...memory, profile: 'switched' }),
    /switches\.json does not exist.*compare-data/,
  );
  await site.captureData();
  await site.compareData('--draft');
  site.write('data/mine.json', {
    mappings: { x_region: { entitySet: 'x_regions', idColumn: 'x_regionid' } },
    tables: { x_region: [{ x_regionid: recordId(22), x_name: 'South' }] },
  });
  await started(site, { ...memory, profile: 'plain' }, ({ store }) =>
    assert.equal(store.state.tables.x_featureswitch, undefined),
  );
  assert.deepEqual(await started(site, { ...memory, profile: 'switched' }, names), ['Quick order', 'New basket']);
  await started(site, { ...memory, profile: 'own' }, ({ store }) =>
    assert.deepEqual(
      store.state.tables.x_region.map(({ x_name: name }) => name),
      ['South'],
    ),
  );
});

test('declared portal records are compared by name and drafted as corrections, which make them render', async (t) => {
  const copy = "T[{{ snippets['Orders/Title'] }}] H[{{ snippets['Orders/Hint'] }}]";
  const records = [
    ['webpage', HOME, 'Home', { copy }],
    ['contentsnippet', recordId(1), 'Orders/Title', { value: 'Your orders' }],
    ['contentsnippet', recordId(2), 'Orders/Hint', { value: 'Pick <b>one</b>' }],
    ['contentsnippet', recordId(3), 'Footer', { value: 'Not declared' }],
  ];
  const hostedData = { texts: { records: { contentsnippet: ['Orders/*'] } } };
  const { site } = siteOf(t, { records, mirage: { hostedData } });
  site.write('portal/web-pages/home/Home.webpage.copy.html', copy);
  await site.capture();
  const { status, stdout, comparison } = await site.compareData('--draft-corrections', 'corrections/texts.yml');
  assert.equal(status, 0, stdout);
  assert.deepEqual(
    comparison.records.rows.map(({ key, result }) => [key, result]),
    [
      ['Orders/Hint', 'hosted-only'],
      ['Orders/Title', 'hosted-only'],
    ],
  );
  assert.doesNotMatch(readFile(site, 'corrections/texts.yml'), /Footer/);
  const catalogue = JSON.parse(readFile(site, 'paqvilo.config.yml'));
  catalogue.sites.contoso.mirage.corrections = 'corrections/texts.yml';
  site.write('paqvilo.config.yml', catalogue);
  const html = await started(site, {}, async ({ url }) => (await fetch(url)).text());
  assert.match(html, /T\[Your orders\] H\[Pick <b>one<\/b>\]/);
});

/** The site with `count` regions instead of one, and the `limit` of that table. */
function largeSite(t, { count, limit, filter, aggregate }) {
  const hostedData = declared();
  Object.assign(hostedData.switches.tables.x_region, { limit, ...(filter && { filter }) });
  const made = siteOf(t, { mirage: { hostedData } });
  const regions = Array.from({ length: count }, (_, index) => ({
    x_regionid: recordId(1000 + index),
    x_name: `Region ${index}`,
  }));
  Object.assign(made.data.x_region, { rows: regions, aggregate });
  return made;
}
const askedRegions = ({ requests }) => requests.filter(({ url }) => url.pathname.endsWith('/x_regions'));

test('a table above its limit is left out after one request, and the other tables are captured', async (t) => {
  const { data, site } = largeSite(t, { count: 1, limit: 5000 });
  await site.captureData();
  await site.compareData('--draft');
  const before = JSON.parse(readFile(site));

  site.requests.length = 0;
  data.x_region.rows = Array.from({ length: 5600 }, (_, index) => ({
    x_regionid: recordId(1000 + index),
    x_name: 'R',
  }));
  data.x_featureswitch.rows[0].x_name = 'Renamed';
  const { capture } = await site.captureData();
  assert.equal(askedRegions(site).length, 1);
  assert.deepEqual(Object.keys(capture.datasets.switches), ['x_featureswitch']);
  assert.deepEqual(capture.tooLarge, { switches: { x_region: { limit: 5000, rows: 5000, more: true } } });
  assert.equal(
    capture.notReadable.switches.x_region,
    'it has more than 5000 rows, and its limit is 5000. Raise its limit, up to 50000, or give it a filter',
  );
  const { comparison } = await site.compareData('--draft');
  assert.match(JSON.stringify(comparison.findings), /x_region: not compared: it has more than 5000 rows/);
  const after = JSON.parse(readFile(site));
  assert.deepEqual(after.tables.x_region, before.tables.x_region, 'the rows of the file stay');
  assert.ok(after.tables.x_featureswitch.some(({ x_name: name }) => name === 'Renamed'));
});

test('the size of a table is told as far as the organisation counts it, with advice that can be followed', async (t) => {
  const cases = [
    // A count with the first page.
    [{ count: 700, limit: 500 }, 1, [700, false], /has 700 rows, .* 500\. Raise its limit to 700 or more, up to 50000/],
    [{ count: 5600, limit: 600 }, 1, [5000, true], /more than 5000 rows/],
    // A second request counts up to 50,000.
    [{ count: 5600, limit: 5500, filter: 'statecode eq 0' }, 2, [5600, false], /to 5600 or more, .*narrow its filter$/],
    [
      { count: 5600, limit: 50_000, aggregate: '0x8004E023' },
      2,
      [50_000, true],
      /No limit can be above 50000: give it a/,
    ],
    // An organisation that does not count them: 11 pages to 5,500 rows, and the one that exceeds it.
    [{ count: 5600, limit: 5500, aggregate: '0x80060888' }, 13, [5500, true], /more than 5500 rows/],
  ];
  for (const [given, requests, [rows, more], message] of cases) {
    const { site } = largeSite(t, given);
    const { capture } = await site.captureData();
    assert.equal(askedRegions(site).length, requests, JSON.stringify(given));
    assert.deepEqual(capture.tooLarge.switches.x_region, { limit: given.limit, rows, more });
    assert.match(capture.notReadable.switches.x_region, message);
  }
  const { site } = largeSite(t, { count: 5600, limit: 5500, filter: 'statecode eq 0' });
  await site.captureData();
  assert.equal(
    askedRegions(site)[1].url.searchParams.get('$apply'),
    'filter(statecode eq 0)/aggregate($count as total)',
  );
});

test('a table with as many rows as its limit, or more than the first count, is captured in full', async (t) => {
  for (const [given, requests] of [
    [{ count: 500, limit: 500 }, 1],
    [{ count: 5000, limit: 5000 }, 10],
    [{ count: 5600, limit: 5600 }, 13],
  ]) {
    const { site } = largeSite(t, given);
    const { capture } = await site.captureData();
    assert.deepEqual([capture.tooLarge, capture.notReadable], [{}, {}]);
    assert.equal(capture.datasets.switches.x_region.rows.length, given.count);
    assert.equal(askedRegions(site).length, requests);
  }
});

test('capture-data fails for a table above its limit, in text and JSON, and not for one that nobody may read', async (t) => {
  const { data, site } = largeSite(t, { count: 700, limit: 500 });
  const large = await site.captureData();
  const { ok, text } = captureOutcome(large);
  assert.equal(ok, false);
  assert.match(text, /switches: x_featureswitch: 2 rows/);
  assert.match(text, /NOT CAPTURED: switches: x_region: it has 700 rows/);
  assert.match(text, /1 table above the limit not captured\. compare-data keeps the rows that the dataset has\./);
  const report = JSON.parse(captureOutcome(large, { json: true }).text);
  assert.deepEqual([report.ok, report.tooLarge], [false, large.capture.tooLarge]);
  assert.deepEqual(report.datasets.switches, { x_featureswitch: { rows: 2, withheld: [] } });

  data.x_region.status = 403;
  const unread = captureOutcome(await site.captureData());
  assert.equal(unread.ok, true);
  assert.match(unread.text, /not readable: switches: x_region: the signed-in person may not read this table/);
});
