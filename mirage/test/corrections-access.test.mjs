// @test-kind security: a correction that changes who may read or write is refused unless it says so, however it is written (mirage/docs/corrections.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { resolveCorrections } from '../lib/corrections-settings.mjs';
import { sourceRecordId } from '../lib/source-record-id.mjs';
import { checkSharedVariableCorrections } from '../lib/shared-organization.mjs';
import { correctionsSite, entry, id, ID, LAYOUTS, record, siteRecords } from './support/corrections-site.mjs';

const REFUSAL = { code: 'InvalidCorrections', message: /'sample'.*changes who may read or write.*changesAccess: true/ };
const STAFF = id(80);
const page = { pagetemplateid: ID.pageTemplate, isroot: true };
const inStaff = { parentpageid: STAFF };
const RECORDS = [
  ...siteRecords(),
  record('webrole', id(90), 'Staff role'),
  record('webpage', STAFF, 'Staff', { ...page, partialurl: 'staff', parentpageid: ID.home }),
  record('webpage', id(81), 'Salaries', { ...page, ...inStaff, partialurl: 'salaries' }),
  record('webpageaccesscontrolrule', id(91), 'Staff only', {
    right: 2,
    webpageid: STAFF,
    scope: 1,
    webpageaccesscontrolrule_webrole: [id(90)],
  }),
  record('webfile', id(92), 'plan.css', { ...inStaff, partialurl: 'plan.css' }, { filecontent: 'plan' }),
  record('sitemarker', id(93), 'Page Not Found', { pageid: ID.home }),
  record('sitemarker', id(94), 'Start', { pageid: ID.home }),
  record('sitesetting', id(95), 'Site/EnableDefaultHtmlEncoding', { value: 'true' }),
  record('sitesetting', id(96), 'webapi/X_Order/enabled', { value: 'false', statecode: 1 }),
  record('list', id(97), 'Orders', { entityname: 'x_order', odata_enabled: true, views: 'own' }),
  record('list', id(98), 'Drafts', { entityname: 'x_order', views: 'own' }),
];

const mode = { target: { sitesetting: 'Orders/Mode' }, field: 'name' };
const move = (target, from = STAFF) => ({ target, field: 'parentpageid', expect: from, set: ID.home });
/** Changes that open or close something, each in a way that its table and field alone do not always show. */
const OPENING = {
  'a rename by replace': { ...mode, replace: [{ find: 'Orders/Mode', with: 'Webapi/x_order/enabled' }] },
  'a rename by parts': {
    ...mode,
    replace: [
      { find: 'Orders', with: 'Webapi' },
      { find: 'Mode', with: 'x_order/enabled' },
    ],
  },
  'a rename from a file': { ...mode, expect: 'Orders/Mode', set: { file: 'name.txt' } },
  'a rename away from an access setting': {
    target: { sitesetting: ID.fields },
    field: 'name',
    replace: [{ find: 'Webapi', with: 'Off' }],
  },
  'a page moved out of a restricted one': move({ webpage: 'Salaries' }),
  'a file moved out of a restricted page': move({ webfile: 'plan.css' }),
  'a file with an earlier release': {
    target: { webfile: 'plan.css' },
    field: 'releasedate',
    expect: '',
    set: '2020-01-01T00:00:00Z',
  },
  'a prefix in another case': {
    target: { webpage: 'Salaries' },
    field: 'ADX_PublishingStateId',
    expect: '',
    set: id(99),
  },
  'the page that everybody reads': {
    target: { sitemarker: 'Page Not Found' },
    field: 'pageid',
    expect: ID.home,
    set: STAFF,
  },
  'a marker renamed to the page that everybody reads': {
    target: { sitemarker: 'Start' },
    field: 'name',
    replace: [{ find: 'Start', with: 'Access Denied' }],
  },
  'a new marker for the page that everybody reads': {
    target: { sitemarker: 'Access Denied' },
    create: { pageid: STAFF },
  },
  'an encoding switch': {
    target: { sitesetting: 'site/enabledefaulthtmlencoding' },
    create: { value: 'false' },
  },
  'an inactive Web API setting switched on': { target: { sitesetting: 'webapi/X_Order/enabled' }, active: true },
  'a new permission': {
    target: { tablepermission: 'All orders' },
    create: { entitylogicalname: 'x_order', scope: 756150000, read: true },
  },
  'the views of an OData feed': { target: { list: 'Orders' }, field: 'views', expect: 'own', set: 'all' },
  'the start of an OData feed': { target: { list: 'Drafts' }, field: 'odata_enabled', expect: '', set: true },
  'a list without table permissions': {
    target: { list: 'Drafts' },
    field: 'entitypermissionsenabled',
    expect: '',
    set: false,
  },
};

for (const layout of Object.keys(LAYOUTS))
  test(`a correction that opens something is refused without changesAccess and marked with it: ${layout}`, async (t) => {
    const site = await correctionsSite(t, {
      layout,
      records: RECORDS,
      files: { 'corrections/name.txt': 'Webapi/x_order/enabled' },
    });
    for (const [title, given] of Object.entries(OPENING)) {
      await assert.rejects(site.load([entry(given)]), REFUSAL, title);
      const { row } = await site.load([entry({ ...given, changesAccess: true })]);
      assert.deepEqual([row('sample').status, row('sample').changesAccess], ['applied', true], title);
    }
  });

test('a correction that opens nothing needs no changesAccess', async (t) => {
  const site = await correctionsSite(t, { records: RECORDS });
  const harmless = {
    'another setting': { target: { sitesetting: 'Orders/Mode' }, expect: 'simple', set: 'full' },
    'a rename': { ...mode, replace: [{ find: 'Mode', with: 'View' }] },
    'another marker': { target: { sitemarker: 'Start' }, field: 'pageid', expect: ID.home, set: STAFF },
    'the views of a list': { target: { list: 'Drafts' }, field: 'views', expect: 'own', set: 'all' },
    'the title of a page': { target: { webpage: 'Salaries' }, field: 'title', expect: '', set: 'Pay' },
    'a new page': {
      target: { webpage: 'News' },
      create: { partialurl: 'news', parentpageid: ID.home, pagetemplateid: ID.pageTemplate },
    },
  };
  for (const [title, given] of Object.entries(harmless))
    assert.equal((await site.load([entry(given)])).row('sample').status, 'applied', title);
});

test('a field with two prefixes is refused, so that no spelling hides its column', async (t) => {
  const site = await correctionsSite(t);
  const given = { target: { webpage: ID.home }, field: 'adx_mspp_publishingstateid', expect: '', set: id(99) };
  await assert.rejects(site.load([entry(given)]), /has two prefixes/);
});

const region = (given) => entry({ target: { environmentVariable: 'x_Region' }, expect: null, set: 'true', ...given });
const bound = (binding) => record('sitesetting', id(42), 'Webapi/x_order/enabled', { source: 1, ...binding });

test('a variable that an access setting reads is refused, by schema name in any case and by id', async (t) => {
  const definitions = [{ schemaName: 'x_Region' }];
  const bindings = {
    'schema name': { envvar_schema: 'X_REGION', environmentvariable: id(99) },
    'local id': { environmentvariable: sourceRecordId('environmentvariabledefinition', 'x_Region') },
  };
  for (const [title, binding] of Object.entries(bindings)) {
    const site = await correctionsSite(t, { records: [...siteRecords(), bound(binding)] });
    await assert.rejects(
      site.load([region()], { definitions }),
      /the setting Webapi\/x_order\/enabled takes its value from this variable/,
      title,
    );
    const { rows } = await site.load([region({ changesAccess: true })], { definitions });
    assert.deepEqual(
      rows.map(({ status, changesAccess }) => [status, changesAccess]),
      [['applied', true]],
      title,
    );
    assert.equal((await site.load([region()], { definitions, apply: 'none' })).row('sample').status, 'not-selected');
  }
});

test('a run whose variable opens the Web API does not start', async (t) => {
  const records = [...siteRecords(), bound({ envvar_schema: 'x_Region', environmentvariable: id(99) })];
  const site = await correctionsSite(t, { records });
  await site.writeCorrections([region()]);
  const start = async () => {
    const app = await createSimulator({
      sourceDir: site.sourceDir,
      projectRoot: site.root,
      solutionRoots: [path.join(site.root, 'solution')],
      corrections: resolveCorrections('corrections/site.yml', site.root),
      port: 0,
      watch: false,
    });
    await app.close();
  };
  await assert.rejects(start(), /changes who may read or write/);
});

test('in a shared organization a variable is checked with the settings of every portal', async (t) => {
  const definitions = [{ schemaName: 'x_Region' }];
  const own = await correctionsSite(t);
  const other = await correctionsSite(t, { records: [...siteRecords(), bound({ envvar_schema: 'x_Region' })] });
  const { active, portal } = await own.load([region()], { definitions });
  const { portal: sibling } = await other.load([], { definitions });
  assert.doesNotThrow(() => checkSharedVariableCorrections([() => active], [() => portal]));
  assert.throws(() => checkSharedVariableCorrections([() => active], [() => portal, () => sibling]), REFUSAL);
});
