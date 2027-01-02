// @test-kind contract: compare-data and compare-hosted report what a start and their own drafts do, and no gate passes when nothing was read (mirage/docs/hosted-data.md, mirage/docs/hosted-comparison.md)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import YAML from 'yaml';
import { correctionOutcomes } from '../lib/correction-outcomes.mjs';
import { createSimulator } from '../server.mjs';
import { HOME, hostedSite, recordId } from './support/hosted-site.mjs';

const NORTH = recordId(21);
const mappings = { x_region: { entitySet: 'x_regions', idColumn: 'x_regionid', nameColumn: 'x_name' } };
const region = (row = {}) => ({
  x_region: {
    ...{ set: 'x_regions', id: 'x_regionid', name: 'x_name', columns: { x_name: 'String', x_code: 'String' } },
    rows: [{ x_regionid: NORTH, x_name: 'North', ...row }],
  },
});
const declared = (entry = {}) => ({
  regions: { file: 'data/regions.json', tables: { x_region: { columns: ['x_name'] } }, ...entry },
});
const extraRow = { mappings, tables: { x_region: [{ x_regionid: NORTH, x_name: 'Sample', x_code: 'P1' }] } };
const PACK = `export default { id: 'contoso', name: 'Contoso', description: 'Invented rows', matches: () => true,
  presets: () => ({ base: { name: 'Base', description: 'Rows', mappings: ${JSON.stringify(mappings)},
    tables: { x_region: [{ x_regionid: '${NORTH}', x_name: 'Preset North' }] } } }) };\n`;

const readYaml = (site, name) => YAML.parse(fs.readFileSync(site.file(name), 'utf8')).corrections;
function changeMirage(site, change) {
  const catalogue = JSON.parse(fs.readFileSync(site.file('paqvilo.config.yml'), 'utf8'));
  change(catalogue.sites.contoso.mirage);
  site.write('paqvilo.config.yml', catalogue);
}
async function datasetCodes(site, options) {
  const config = site.file('paqvilo.config.yml');
  const simulator = await createSimulator({ config, site: 'contoso', port: 0, watch: false, ...options });
  try {
    const url = `${simulator.url}/_sim/api/diagnostics`;
    const { diagnostics } = await (await fetch(url, { headers: { 'x-sim-csrf': simulator.csrf } })).json();
    return diagnostics.map(({ code }) => code).filter((code) => code.startsWith('DATASET_'));
  } finally {
    await simulator.close();
  }
}
const correction = (entry) => ({
  purpose: 'matches-live',
  evidence: 'an invented capture',
  reason: 'Invented.',
  ...entry,
});
const outcomes = ({ comparison }) => comparison.corrections.map(({ id, outcome }) => [id, outcome]);

test('no gate passes when no declared table or record kind could be read', async (t) => {
  const data = region();
  data.x_region.status = 403;
  const rows = hostedSite(t, { data, mirage: { hostedData: declared() } });
  await rows.captureData();
  const records = hostedSite(t, {
    standard: { unreadable: 'adx_contentsnippet' },
    mirage: { hostedData: { texts: { records: { contentsnippet: ['*'] } } } },
  });
  await records.capture();
  for (const site of [rows, records]) {
    for (const gate of [[], ['--fail-on-rule', 'HOSTED_VALUE_DIFFERS'], ['--fail-on', 'error']]) {
      const { status, comparison } = await site.compareData(...gate);
      assert.deepEqual([status, comparison.ok], [1, false], gate.join(' '));
    }
    assert.equal((await site.compareData('--fail-on', 'none')).status, 0);
  }
});

test('a dataset file collides with a preset only in a start that applies it', async (t) => {
  const site = hostedSite(t, {
    data: region(),
    mirage: { hostedData: declared({ atStart: false }), dataPacks: ['./pack.mjs'], preset: 'base' },
  });
  site.write('pack.mjs', PACK);
  await site.captureData();
  await site.compareData('--draft');
  const RULE = ['--fail-on-rule', 'DATASET_ROW_COLLISION'];
  assert.equal((await site.compareData(...RULE)).status, 0);
  changeMirage(site, (mirage) => (mirage.profiles = { team: { datasets: ['regions'] } }));
  const { status, comparison } = await site.compareData(...RULE);
  assert.deepEqual([status, comparison.failOnRules], [1, { DATASET_ROW_COLLISION: 1 }]);
});

test('columns that a file hides are reported without a preset, as the start reports them', async (t) => {
  const datasets = [{ id: 'extra', file: './data/extra.json', temporary: true }];
  const site = hostedSite(t, { data: region(), mirage: { hostedData: declared(), profiles: { team: { datasets } } } });
  site.write('data/extra.json', extraRow);
  await site.captureData();
  await site.compareData('--draft');
  const { status, comparison } = await site.compareData('--fail-on-rule', 'DATASET_COLUMNS_LOST');
  assert.deepEqual([status, comparison.failOnRules], [1, { DATASET_COLUMNS_LOST: 1 }]);
  const started = await datasetCodes(site, { profile: 'team', stateFile: site.file('state.json') });
  assert.deepEqual(started, ['DATASET_COLUMNS_LOST']);
});

test('an empty hosted value that the file does not have yet is a difference until the draft wrote it', async (t) => {
  const site = hostedSite(t, { data: region({ x_code: null }), mirage: { hostedData: declared() } });
  await site.captureData();
  await site.compareData('--draft');
  changeMirage(site, ({ hostedData }) => hostedData.regions.tables.x_region.columns.push('x_code'));
  await site.captureData();
  const RULE = ['--fail-on-rule', 'HOSTED_VALUE_DIFFERS'];
  const { status, comparison } = await site.compareData(...RULE);
  assert.equal(status, 1);
  const [row, ...others] = comparison.datasets[0].rows;
  assert.deepEqual([row.column, row.hosted, Object.hasOwn(row, 'local'), others], ['x_code', null, false, []]);
  assert.match(comparison.findings[0].message, /x_code: dataset without this column, hosted null\.$/);
  assert.equal((await site.compareData('--draft')).comparison.draft[0].written, true);
  const after = await site.compareData(...RULE);
  assert.deepEqual([after.status, after.comparison.datasets[0].counts.equal], [0, 2]);
});

const BANNER = recordId(1);
const FIELDS = recordId(2);
/** A snippet and a list on both sides: `local` is what the export has, `hosted` what the hosted site has. */
function textSite(t, { local = {}, hosted = {}, corrections }) {
  const site = hostedSite(t, {
    records: [
      ['contentsnippet', BANNER, 'x_Banner', { value: hosted.banner ?? 'First' }],
      ['sitesetting', FIELDS, 'Webapi/x_order/fields', { value: hosted.fields ?? 'x_name' }],
    ],
    mirage: corrections ? { corrections: 'corrections.yml' } : {},
  });
  site.write(
    'portal/content-snippets/banner.contentsnippet.yml',
    `adx_contentsnippetid: ${BANNER}\nadx_name: x_Banner\nadx_value: ${local.banner ?? 'First'}\n`,
  );
  site.write('portal/sitesetting.yml', [
    { adx_sitesettingid: FIELDS, adx_name: 'Webapi/x_order/fields', adx_value: 'x_name' },
  ]);
  if (corrections) site.write('corrections.yml', { corrections: corrections.map(correction) });
  return site;
}

test('a correction is not confirmed by a value that another correction made', async (t) => {
  const banner = { target: { contentsnippet: 'x_Banner' }, field: 'value' };
  const corrections = [
    { id: 'second', ...banner, replace: [{ find: 'First', with: 'Second' }] },
    { id: 'final', ...banner, purpose: 'local-only', replace: [{ find: 'Second', with: 'Final' }] },
  ];
  for (const [hosted, outcome] of [
    ['Final', 'contradicted'],
    ['Second', 'confirmed'],
  ]) {
    const site = textSite(t, { hosted: { banner: hosted }, corrections });
    await site.capture();
    assert.deepEqual(outcomes(await site.compare()), [['second', outcome]], hosted);
  }
});

test('the claim about a web file is checked on the text that the run has, not on its hash', () => {
  const record = { kind: 'webfile', id: NORTH, _suppliedFile: { content: Buffer.from('two\nlast\n') } };
  const row = { kind: 'webfile', field: 'filecontent', record, values: { export: 'a hash' } };
  const entry = (id, find, wanted) => ({
    ...{ id, purpose: 'matches-live', status: 'applied', change: 'replace', field: 'filecontent' },
    ...{ target: { table: 'webfile', record: 'x_Notes.txt' }, record: { id: NORTH } },
    claim: { rows: [row], replace: [{ find, with: wanted, count: 1 }] },
  });
  const context = {
    unreadable: () => null,
    hostedOf: () => ({ hosted: { values: { filecontent: { text: 'a hash' } } } }),
    compareField: () => ({ result: 'equal' }),
  };
  const found = correctionOutcomes(
    [entry('kept', 'one', 'two'), entry('replaced', 'old', 'middle'), entry('last', 'middle', 'last')],
    context,
  );
  assert.deepEqual(
    found.map(({ id, outcome }) => [id, outcome]),
    [
      ['kept', 'confirmed'],
      ['replaced', 'contradicted'],
      ['last', 'confirmed'],
    ],
  );
});

test('only a list that is nothing but a star has every item', async (t) => {
  const corrections = [
    { id: 'add', changesAccess: true, target: { sitesetting: 'Webapi/x_order/fields' }, include: ['x_total'] },
  ];
  for (const [fields, outcome] of [
    ['*,x_name', 'contradicted'],
    ['*', 'confirmed'],
  ]) {
    const site = textSite(t, { hosted: { fields }, corrections });
    await site.capture();
    assert.deepEqual(outcomes(await site.compare()), [['add', outcome]], fields);
  }
});

test('a role is the active one of its name in the comparison as in the run, whatever file comes first', async (t) => {
  const [MEMBERS, PERMISSION, OLD, ACTIVE] = [4, 5, 6, 7].map(recordId);
  const table = { entitylogicalname: 'x_order', scope: 756150000, read: true };
  const site = hostedSite(t, {
    records: [
      ['webrole', MEMBERS, 'x_Members', {}],
      ['webrole', OLD, 'x_Reviewers', {}, { statecode: 1 }],
      ['webrole', ACTIVE, 'x_Reviewers', {}],
      ['tablepermission', PERMISSION, 'x_Orders', { ...table, adx_entitypermission_webrole: [MEMBERS, ACTIVE] }],
    ],
    mirage: { corrections: 'corrections.yml' },
  });
  const write = (name, fields) => site.write(`portal/${name}`, YAML.stringify(fields));
  write('web-roles/A-old.webrole.yml', { adx_webroleid: OLD, adx_name: 'x_Reviewers', statecode: 1 });
  write('web-roles/B-active.webrole.yml', { adx_webroleid: ACTIVE, adx_name: 'x_Reviewers' });
  write('web-roles/Members.webrole.yml', { adx_webroleid: MEMBERS, adx_name: 'x_Members' });
  write('table-permissions/Orders.tablepermission.yml', {
    ...{ adx_entitypermissionid: PERMISSION, adx_entityname: 'x_Orders', adx_entitylogicalname: 'x_order' },
    ...{ adx_scope: 756150000, adx_read: true, adx_entitypermission_webrole: [MEMBERS] },
  });
  const target = { tablepermission: PERMISSION };
  const entry = { id: 'add', changesAccess: true, target, field: 'entitypermission_webrole', include: ['x_Reviewers'] };
  site.write('corrections.yml', { corrections: [correction(entry)] });
  await site.capture();
  assert.deepEqual(outcomes(await site.compare()), [['add', 'confirmed']]);
});

test('a drafted entry for the text any is one that the corrections take', async (t) => {
  const site = textSite(t, { local: { banner: 'any' }, hosted: { banner: 'members' } });
  await site.capture();
  await site.compare('--draft', 'draft.yml');
  changeMirage(site, (mirage) => (mirage.corrections = ['draft.yml']));
  const { status, comparison } = await site.compare();
  assert.deepEqual([status, comparison?.counts.corrected, comparison?.counts.open], [0, 1, 0]);
});

test('a draft of the declared records creates the new records that they need, and a text of two brackets', async (t) => {
  const [ENGLISH, TEMPLATE, PUBLISHED, CASES, DETAIL, MARKER, SNIPPET] = [1, 2, 3, 13, 14, 40, 41].map(recordId);
  const page = (partialurl, parentpageid) => ({
    ...{ partialurl, parentpageid, pagetemplateid: TEMPLATE, publishingstateid: PUBLISHED, isroot: true },
  });
  const site = hostedSite(t, {
    records: [
      ['sitemarker', MARKER, 'x_Detail marker', { pageid: DETAIL }],
      ['webpage', DETAIL, 'x_Detail', page('x-detail', CASES)],
      ['webpage', CASES, 'x_Cases', page('x-cases', HOME)],
      ['webpage', recordId(15), 'x_Other', page('x-other', HOME)],
      ['contentsnippet', SNIPPET, 'x_Empty list', { value: '[]' }],
    ],
    mirage: { hostedData: { marks: { records: { sitemarker: ['x_*'], contentsnippet: ['x_*'] } } } },
  });
  const write = (name, fields) => site.write(`portal/${name}`, YAML.stringify(fields));
  write('websitelanguage.yml', [
    { adx_websitelanguageid: ENGLISH, adx_name: 'English', adx_languagecode: 'en-US', adx_lcid: 1033 },
  ]);
  write('publishingstate.yml', [
    { adx_publishingstateid: PUBLISHED, adx_name: 'Published', adx_isdefault: true, adx_isvisible: true },
  ]);
  write('page-templates/Plain.pagetemplate.yml', {
    adx_pagetemplateid: TEMPLATE,
    adx_name: 'Plain',
    adx_type: 756150001,
  });
  await site.capture();
  const { comparison } = await site.compareData('--draft-corrections', 'draft.yml');
  assert.deepEqual(
    comparison.records.rows.map(({ kind }) => kind),
    ['contentsnippet', 'sitemarker'],
    'the comparison itself names only what is declared',
  );
  const entries = readYaml(site, 'draft.yml');
  const targets = entries.map(({ target }) => Object.values(target)[0]).filter((name) => name !== 'x_Empty list');
  assert.deepEqual(targets, ['x_Cases', 'x_Detail', 'x_Detail marker']);
  assert.equal(entries.find(({ target }) => target.contentsnippet).create.value, '[]');
  changeMirage(site, (mirage) => (mirage.corrections = ['draft.yml']));
  const { stdout } = await site.hosted('mirage', 'corrections', '--env', 'dev', '--json');
  assert.deepEqual(JSON.parse(stdout).counts, { applied: 4 });
});
