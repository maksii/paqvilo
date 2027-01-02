// @test-kind contract: Paqvilo's own corrections of an exported portal, documented in mirage/docs/corrections.md
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  DEFECT,
  ID,
  LAYOUTS,
  REPAIRED,
  correctionsSite,
  entry,
  id as guid,
  record,
  siteRecords,
} from './support/corrections-site.mjs';

const dialog = { contentsnippet: 'Site/SignIn/DialogEnabled' };
const setDialog = entry({ id: 'dialog', target: dialog, expect: 'false', set: 'true' });
const reports = entry({
  id: 'quotes',
  target: { webtemplate: 'Orders - Reports' },
  replace: [{ find: DEFECT, with: REPAIRED }],
});
const fields = entry({
  id: 'date-column',
  changesAccess: true,
  target: { sitesetting: 'Webapi/x_order/fields' },
  include: ['x_orderdate'],
});
const theme = entry({ id: 'theme', target: { webfile: 'theme.css' }, active: false });
const hint = entry({ id: 'hint', target: { contentsnippet: 'Orders/Hint' }, create: { value: 'Search' } });
const fileText = (portal, name) => portal.webFiles.find((file) => file.name === name)?.content?.toString();

for (const layout of Object.keys(LAYOUTS)) {
  test(`${layout}: each of the five changes applies and is reported`, async (t) => {
    const site = await correctionsSite(t, { layout });
    const { portal, rows } = await site.load([setDialog, reports, fields, theme, hint]);
    assert.deepEqual(
      rows.map(({ id, status }) => [id, status]),
      [setDialog, reports, fields, theme, hint].map(({ id }) => [id, 'applied']),
    );
    assert.equal(portal.snippets['Site/SignIn/DialogEnabled'], 'true');
    assert.ok(portal.templates['Orders - Reports'].source.includes(REPAIRED));
    assert.equal(portal.settings['Webapi/x_order/fields'], 'x_orderid,x_name,x_orderdate');
    assert.equal(
      portal.webFiles.some((file) => file.name === 'theme.css'),
      false,
    );
    assert.equal(portal.snippets['Orders/Hint'], 'Search');
  });

  test(`${layout}: a source with the wanted state needs none of the five`, async (t) => {
    const records = siteRecords().map((record) => {
      if (record.id === ID.dialog) return { ...record, texts: { value: 'true' } };
      if (record.id === ID.reports) return { ...record, texts: { source: `<script>${REPAIRED}</script>` } };
      if (record.id === ID.fields) return { ...record, fields: { value: 'x_orderid, x_orderdate' } };
      if (record.id === ID.theme) return { ...record, fields: { ...record.fields, statecode: 1 } };
      return record;
    });
    records.push({ kind: 'contentsnippet', id: ID.mode, name: 'Orders/Hint', fields: {}, texts: { value: 'Search' } });
    const site = await correctionsSite(t, { layout, records });
    const { portal, rows } = await site.load([setDialog, reports, fields, theme, hint]);
    assert.deepEqual([...new Set(rows.map(({ status }) => status))], ['not-needed']);
    assert.equal(
      portal.records.some((record) => record._corrections),
      false,
    );
  });

  test(`${layout}: a changed source and a missing record change nothing`, async (t) => {
    const site = await correctionsSite(t, { layout });
    const { portal, rows } = await site.load([
      { ...setDialog, expect: 'other' },
      { ...reports, replace: [{ find: 'no such text', with: 'text' }] },
      { ...fields, target: { sitesetting: 'Webapi/x_none/fields' } },
      { ...theme, target: { webfile: 'none.css' } },
      { ...hint, target: { contentsnippet: 'Orders/Title' } },
    ]);
    assert.deepEqual(
      rows.map(({ status }) => status),
      ['source-changed', 'source-changed', 'target-missing', 'target-missing', 'source-changed'],
    );
    assert.equal(portal.snippets['Site/SignIn/DialogEnabled'], 'false');
    assert.ok(rows.every(({ message }) => message));
  });

  test(`${layout}: a file fills an empty web file, and the guard can be a hash`, async (t) => {
    const site = await correctionsSite(t, { layout, files: { 'corrections/files/orders.css': 'u { color: green }' } });
    const styles = { target: { webfile: 'orders.css' }, set: { file: './files/orders.css' } };
    const filled = await site.load([entry({ ...styles, expect: '' })]);
    assert.equal(filled.row('sample').status, 'applied');
    assert.equal(fileText(filled.portal, 'orders.css'), 'u { color: green }');
    const sha256 = createHash('sha256').update('b { color: red }').digest('hex');
    const replaced = await site.load([entry({ ...styles, target: { webfile: 'theme.css' }, expect: { sha256 } })]);
    assert.equal(fileText(replaced.portal, 'theme.css'), 'u { color: green }');
  });

  test(`${layout}: an optional file with a digest must match it exactly when present`, async (t) => {
    const site = await correctionsSite(t, { layout });
    const text = 'u { color: green }\r\n';
    const sha256 = createHash('sha256').update(text).digest('hex').toUpperCase();
    const set = { file: 'download.css', sha256 };
    const load = () => site.load([entry({ target: { webfile: 'orders.css' }, optional: true, set, expect: '' })]);
    assert.equal((await load()).row('sample').status, 'file-missing');
    await site.write('corrections/download.css', text);
    assert.equal(fileText((await load()).portal, 'orders.css'), text);
    for (const other of ['<html>Sign in</html>', text.replace('\r', ''), '']) {
      await site.write('corrections/download.css', other);
      await assert.rejects(load(), { code: 'InvalidCorrections', message: /'sample'.*download.css.*sha256/ });
    }
  });

  test(`${layout}: a snippet in two languages is corrected in the language that the target names`, async (t) => {
    const site = await correctionsSite(t, { layout });
    const title = (given) =>
      entry({ target: { contentsnippet: 'Orders/Title', ...given }, expect: 'Auftrag', set: 'Aufträge' });
    const { portal, row } = await site.load([title({ language: 'de-DE' })]);
    assert.equal(row('sample').status, 'applied');
    assert.equal(portal.snippetTranslations[ID.german]['Orders/Title'], 'Aufträge');
    assert.equal(portal.snippetTranslations[ID.english]['Orders/Title'], 'Orders');
    for (const language of ['German', 1031, ID.german])
      assert.equal((await site.load([title({ language })])).row('sample').status, 'applied');
    const unnamed = (await site.load([title({})])).row('sample');
    assert.equal(unnamed.status, 'target-missing');
    assert.match(unnamed.message, /2 records contentsnippet Orders\/Title; name one by its id or a language/);
  });
}

test('the profile comes before a correction, and none of them changes the other language or record', async (t) => {
  const site = await correctionsSite(t);
  const onDev = entry({ profiles: ['dev'], target: dialog, expect: 'dev', set: 'corrected' });
  const dev = await site.load([onDev], { profile: 'dev' });
  assert.equal(dev.portal.snippets['Site/SignIn/DialogEnabled'], 'corrected');
  for (const profile of ['test', null]) {
    const other = await site.load([onDev], { profile });
    assert.equal(other.row('sample').status, 'not-selected');
    assert.equal(other.portal.snippets['Site/SignIn/DialogEnabled'], profile ?? 'false');
  }
});

test('a correction for a profile also applies to the profiles that extend it', async (t) => {
  const site = await correctionsSite(t);
  site.deploymentProfiles.profiles.local = { extends: 'dev' };
  site.deploymentProfiles.profiles.further = { extends: 'local' };
  const onDev = entry({ profiles: ['dev'], target: dialog, expect: 'dev', set: 'corrected' });
  for (const profile of ['local', 'further']) {
    const loaded = await site.load([onDev], { profile });
    assert.equal(loaded.row('sample').status, 'applied');
    assert.equal(loaded.portal.snippets['Site/SignIn/DialogEnabled'], 'corrected');
  }
  // The parent does not take what is written for a profile that extends it.
  const onLocal = entry({ profiles: ['local'], target: dialog, expect: 'dev', set: 'corrected' });
  assert.equal((await site.load([onLocal], { profile: 'dev' })).row('sample').status, 'not-selected');
  assert.equal((await site.load([onLocal], { profile: 'further' })).row('sample').status, 'applied');
});

test('a value can come from another profile or from the export', async (t) => {
  const site = await correctionsSite(t);
  const at = async (given, profile) => (await site.load([entry({ target: dialog, ...given })], { profile })).portal;
  const from = async (set) => (await at({ expect: 'dev', set }, 'dev')).snippets['Site/SignIn/DialogEnabled'];
  assert.equal(await from({ profile: 'test' }), 'test');
  assert.equal(await from({ export: true }), 'false');
  assert.equal((await at({ expect: { profile: 'dev' }, set: 'x' }, 'dev')).snippets['Site/SignIn/DialogEnabled'], 'x');
  const styles = await at({ target: { webfile: 'orders.css' }, expect: '', set: { profile: 'test' } }, 'dev');
  assert.equal(fileText(styles, 'orders.css'), 'i { color: blue }');
});

test('a pages module sees the portal without the corrections', async (t) => {
  const site = await correctionsSite(t, {
    files: {
      'profiles/seen.mjs': `export default ({ portal }) => ({ adx_contentsnippet: [{ adx_contentsnippetid: '${ID.dialog}', adx_value: 'seen ' + portal.snippets['Site/SignIn/DialogEnabled'] }] });`,
    },
  });
  site.deploymentProfiles.profiles.dev.pages = 'profiles/seen.mjs';
  const { portal } = await site.load([entry({ target: dialog, expect: 'seen false', set: 'after' })], {
    profile: 'dev',
  });
  assert.equal(portal.snippets['Site/SignIn/DialogEnabled'], 'after');
  assert.deepEqual(
    portal.profileChanges.map(({ recordId, computed }) => [recordId, computed]),
    [[ID.dialog, true]],
    'a computed value is listed as one: it has no guard',
  );
});

test('the switch leaves out the repaired defects or everything', async (t) => {
  const site = await correctionsSite(t);
  const live = { ...theme, purpose: 'matches-live', evidence: 'Seen on dev, 2026-12-31' };
  const statuses = async (apply) => (await site.load([setDialog, live], { apply })).rows.map(({ status }) => status);
  assert.deepEqual(await statuses('all'), ['applied', 'applied']);
  assert.deepEqual(await statuses('faithful'), ['not-selected', 'applied']);
  assert.deepEqual(await statuses('none'), ['not-selected', 'not-selected']);
});

test('a page is corrected on its content page or, for a page setting, on its root', async (t) => {
  const site = await correctionsSite(t);
  const { portal, rows } = await site.load([
    entry({
      id: 'copy',
      target: { webpage: 'Home', language: 'en-US' },
      replace: [{ find: 'English', with: 'British' }],
    }),
    entry({
      id: 'script',
      target: { webpage: ID.homeEnglish },
      field: 'customjavascript',
      expect: 'window.home = 1;',
      set: 'window.home = 2;',
    }),
    entry({ id: 'sitemap', target: { webpage: 'Home' }, field: 'hiddenfromsitemap', expect: '', set: true }),
  ]);
  assert.deepEqual([...new Set(rows.map(({ status }) => status))], ['applied']);
  assert.equal(portal.pages[0].html, '<p>British copy</p>');
  assert.equal(portal.pages[0].js, 'window.home = 2;');
  assert.equal(portal.records.find((record) => record.id === ID.home).hiddenfromsitemap, true);
});

test('replace counts its occurrences, applies as one and keeps the line ends of the file', async (t) => {
  const site = await correctionsSite(t);
  const step = (given) => entry({ target: { webtemplate: 'Orders - Reports' }, replace: given });
  const status = async (given) => (await site.load([step(given)])).row('sample');
  assert.equal((await status([{ find: 'title', with: 'name' }])).status, 'source-changed');
  assert.match((await status([{ find: 'title', with: 'name' }])).message, /occurs 3 times in the source instead of 1/);
  assert.equal((await status([{ find: 'title', with: 'name', count: 3 }])).status, 'applied');
  const mixed = await status([
    { find: 'show(title)', with: 'draw(title)' },
    { find: 'absent', with: '<script>' },
  ]);
  assert.equal(mixed.status, 'source-changed');
  assert.match(mixed.message, /some of the replacements/);
  const file = `webtemplate/${ID.reports.slice(0, 8)}/Orders - Reports.webtemplate.source.html`;
  await site.write(`portal/${file}`, 'one\r\ntwo\r\nthree');
  const { portal } = await site.load([step([{ find: 'one\ntwo', with: 'one\nand two' }])]);
  assert.equal(portal.templates['Orders - Reports'].source, 'one\r\nand two\r\nthree');
});

test('a part of a file that is not UTF-8 is not changed, and the whole file can be', async (t) => {
  const site = await correctionsSite(t);
  const latin = Buffer.from('b { color: red } /* caf\xe9 */', 'latin1');
  await site.write(`portal/web-files/${ID.theme.slice(0, 8)}/theme.css`, latin);
  const content = ({ portal }) => portal.webFiles.find((file) => file.name === 'theme.css').content ?? null;
  const target = { webfile: 'theme.css' };
  for (const change of [{ replace: [{ find: 'red', with: 'blue' }] }, { include: ['x'] }]) {
    const loaded = await site.load([entry({ target, ...change })]);
    assert.equal(loaded.row('sample').status, 'source-changed');
    assert.match(loaded.row('sample').message, /not UTF-8.*Replace the whole file with set/);
    assert.equal(content(loaded), null, 'the file of the export is served');
  }
  await site.write('corrections/theme.css', 'b { color: blue }');
  const sha256 = createHash('sha256').update(latin).digest('hex');
  const whole = await site.load([entry({ target, expect: { sha256 }, set: { file: 'theme.css' } })]);
  assert.equal(whole.row('sample').status, 'applied');
  assert.equal(content(whole).toString(), 'b { color: blue }');
});

test('the bytes of a binary file are compared one by one, and those of a text file apart from line ends', async (t) => {
  const plain = Buffer.from([0, 10, 255]);
  const withReturn = Buffer.from([0, 13, 10, 255]);
  const sha256 = createHash('sha256').update(plain).digest('hex');
  const names = { 'tool.wasm': withReturn, 'logo.png': withReturn, 'notes.css': Buffer.from('a {}\r\nb {}') };
  const site = await correctionsSite(t, {
    records: [
      ...siteRecords(),
      ...Object.entries(names).map(([name, filecontent], index) =>
        record('webfile', guid(80 + index), name, { partialurl: name, parentpageid: ID.home }, { filecontent }),
      ),
    ],
  });
  await site.write('corrections/plain.bin', plain);
  await site.write('corrections/plain.css', 'a {}\nb {}');
  await site.write('corrections/theme.css', 'b {}');
  const setting = (id, webfile, file, expect) => entry({ id, target: { webfile }, expect, set: { file } });
  const { portal, rows } = await site.load([
    setting('tool', 'tool.wasm', 'plain.bin', { sha256: createHash('sha256').update(withReturn).digest('hex') }),
    setting('logo', 'logo.png', 'theme.css', { sha256 }),
    setting('notes', 'notes.css', 'plain.css', { sha256 }),
  ]);
  assert.deepEqual(
    rows.map(({ id, status }) => [id, status]),
    [
      ['tool', 'applied'],
      ['logo', 'source-changed'],
      ['notes', 'not-needed'],
    ],
  );
  assert.deepEqual(portal.webFiles.find(({ name }) => name === 'tool.wasm').content, plain);
});

test('a text to remove that is gone asks to look at the source again', async (t) => {
  const site = await correctionsSite(t);
  const target = { webtemplate: 'Orders - Reports' };
  const status = async (replace) => (await site.load([entry({ target, replace })])).row('sample');
  const gone = await status([{ find: 'debugger;', with: '' }]);
  assert.equal(gone.status, 'source-changed');
  assert.match(gone.message, /no longer has the text to remove/);
  assert.equal((await status([{ find: 'show(title);', with: '' }])).status, 'applied');
  const both = [{ find: 'debugger;', with: '' }];
  assert.equal((await status([...both, { find: 'show(title);', with: '' }])).status, 'source-changed');
  assert.equal((await status([...both, { find: 'draw(title);', with: 'show(title);' }])).status, 'not-needed');
});

test('a replace that adds around its find is not applied to a source that has it', async (t) => {
  const site = await correctionsSite(t);
  const wrap = entry({
    target: { webtemplate: 'Orders - Reports' },
    replace: [{ find: 'show(title);', with: 'if (title) show(title);' }],
  });
  const first = await site.load([wrap]);
  assert.match(first.portal.templates['Orders - Reports'].source, /if \(title\) show\(title\);/);
  await site.write(
    `portal/webtemplate/${ID.reports.slice(0, 8)}/Orders - Reports.webtemplate.source.html`,
    first.portal.templates['Orders - Reports'].source,
  );
  assert.equal((await site.load([wrap])).row('sample').status, 'not-needed');
});

test('an environment variable is corrected after the profile and only when a Solution defines it', async (t) => {
  const site = await correctionsSite(t);
  const definitions = [{ schemaName: 'x_ServiceUrl', value: 'https://export.example' }, { schemaName: 'x_Region' }];
  const url = (given) => entry({ target: { environmentVariable: 'x_ServiceUrl' }, ...given });
  const run = async (given, options = {}) => {
    const { active, row } = await site.load([url(given)], { profile: 'dev', definitions, ...options });
    return [row('sample').status, active.environmentVariables.x_ServiceUrl];
  };
  const expect = 'https://dev.example';
  assert.deepEqual(await run({ expect, set: 'http://localhost:1' }), ['applied', 'http://localhost:1']);
  assert.deepEqual(await run({ expect, set: { profile: 'test' } }), ['applied', 'https://test.example']);
  assert.deepEqual(await run({ expect, set: { export: true } }), ['applied', 'https://export.example']);
  assert.deepEqual(await run({ expect: 'x', set: 'y' }), ['source-changed', expect]);
  assert.deepEqual(await run({ expect: 'x', set: expect }), ['not-needed', expect]);
  const region = { target: { environmentVariable: 'x_Region' }, expect: null, set: 'west' };
  const { active, row } = await site.load([entry(region)], { definitions });
  assert.deepEqual([row('sample').status, active.environmentVariables.x_Region], ['applied', 'west']);
  const missing = await site.load([entry({ ...region, target: { environmentVariable: 'x_None' } })], { definitions });
  assert.equal(missing.row('sample').status, 'target-missing');
});

test('a new record has an id that follows the correction, or the one that is given', async (t) => {
  const site = await correctionsSite(t, { files: { 'corrections/new.css': 'p {}' } });
  const create = { partialurl: 'new.css', parentpageid: ID.home, filecontent: { file: 'new.css' } };
  const file = (given) => entry({ target: { webfile: 'new.css' }, create: { ...create, ...given } });
  const first = await site.load([file({})]);
  const again = await site.load([file({})]);
  assert.equal(first.row('sample').record.id, again.row('sample').record.id);
  assert.deepEqual([first.portal.webFiles.at(-1).url, fileText(first.portal, 'new.css')], ['/new.css', 'p {}']);
  const free = 'ABCDEF70-1111-4111-8111-111111111111';
  const given = await site.load([file({ id: free })]);
  assert.deepEqual([given.row('sample').status, given.row('sample').record.id], ['applied', free.toLowerCase()]);
  assert.equal(given.portal.webFiles.at(-1).id, free.toLowerCase());
  assert.equal((await site.load([file({ id: ID.permission })])).row('sample').status, 'source-changed');
  const german = entry({ target: { contentsnippet: 'Orders/Hint', language: 'de-DE' }, create: { value: 'Suche' } });
  assert.equal((await site.load([german])).portal.snippetTranslations[ID.german]['Orders/Hint'], 'Suche');
});

test('new records of one name are told apart by their id, and the address of a page or file by what has it', async (t) => {
  const site = await correctionsSite(t);
  const access = { changesAccess: true };
  const rights = { entitylogicalname: 'x_case', scope: 756150000, read: true };
  const permission = (number, fields = rights) =>
    entry({
      id: `p${number}`,
      ...access,
      target: { tablepermission: 'Orders' },
      create: { id: guid(number), ...fields },
    });
  const both = await site.load([permission(101), permission(102)]);
  assert.deepEqual([both.row('p101').status, both.row('p102').status], ['applied', 'applied']);
  // The export has the same record under another id.
  const known = { entitylogicalname: 'x_order', scope: 756150000, read: true };
  assert.equal((await site.load([permission(103, known)])).row('p103').status, 'not-needed');
  await assert.rejects(
    site.load([permission(104), { ...permission(104), id: 'again' }]),
    /one of them creates the record/,
  );

  const file = (partialurl) =>
    entry({ target: { webfile: 'Plan' }, create: { id: guid(105), partialurl, parentpageid: ID.home } });
  assert.equal((await site.load([file('/Theme.css')])).row('sample').status, 'source-changed');
  const empty = await site.load([file('plan.pdf')]);
  assert.equal(empty.row('sample').status, 'applied');
  assert.deepEqual(
    empty.portal.webFilesWithoutContent.map(({ id: key, url }) => [key, url]),
    [[guid(105), '/plan.pdf']],
  );
});

test('a new record is created after the one that it names, and not without it', async (t) => {
  const site = await correctionsSite(t);
  const page = (number, name, fields, target = {}) =>
    entry({
      id: `page${number}`,
      changesAccess: true,
      target: { webpage: name, ...target },
      create: { id: guid(number), ...fields },
    });
  const place = { pagetemplateid: ID.pageTemplate };
  const child = page(111, 'Case', { ...place, partialurl: 'case', parentpageid: guid(110) });
  const parent = page(110, 'Cases', { ...place, partialurl: 'cases', parentpageid: ID.home });
  const text = page(
    112,
    'Cases',
    { isroot: false, rootwebpageid: guid(110), copy: '<p>Alle</p>' },
    { language: 'de-DE' },
  );
  const { portal, rows } = await site.load([child, text, parent]);
  assert.deepEqual(
    rows.map(({ id: key, status }) => [key, status]),
    [child, text, parent].map(({ id: key }) => [key, 'applied']),
  );
  assert.ok(portal.pages.some(({ url }) => url.replace(/\/$/, '') === '/cases/case'));
  const cases = portal.pages.find(({ id: key }) => key === guid(110));
  assert.equal(cases.translations[ID.german].html, '<p>Alle</p>');
  const alone = await site.load([child]);
  assert.equal(alone.row('page111').status, 'target-missing');
  assert.match(alone.row('page111').message, /no webpage .*, which create\.parentpageid names/);
  await assert.rejects(site.load([{ ...text, target: { webpage: 'Cases' } }]), /needs target\.language/);
});

test('a new record names every other record by its ID: a name and an unknown ID are refused with what the run has', async (t) => {
  const roles = [80, 81, 82].map((number) =>
    record('webrole', guid(number), number === 80 ? 'Order Editors' : 'Readers', {}),
  );
  const site = await correctionsSite(t, { records: [...siteRecords(), ...roles] });
  const rights = { entitylogicalname: 'x_case', scope: 756150000, read: true };
  const permission = (fields) => [{ tablepermission: 'Cases' }, { ...rights, ...fields }];
  const page = (fields) => [
    { webpage: 'News' },
    { partialurl: 'news', parentpageid: ID.home, pagetemplateid: ID.pageTemplate, ...fields },
  ];
  const other = guid(99);
  const cases = [
    [permission({ entitypermission_webrole: [guid(80)] }), null],
    [permission({ entitypermission_webrole: [] }), null],
    [permission({ parententitypermission: ID.permission }), null],
    [
      permission({ entitypermission_webrole: [guid(80), 'Order Editors'] }),
      `create.entitypermission_webrole takes the ID of a webrole, not 'Order Editors'. The run has Order Editors (${guid(80)}).`,
    ],
    [
      permission({ entitypermission_webrole: ['Readers'] }),
      `not 'Readers'. The run has Readers (${guid(81)}), Readers (${guid(82)}).`,
    ],
    [
      permission({ entitypermission_webrole: ['Order Editor'] }),
      `The run has no webrole Order Editor. Close matches: Order Editors (${guid(80)}).`,
    ],
    [permission({ entitypermission_webrole: ['Nobody at all'] }), 'The run has no webrole Nobody at all.'],
    [permission({ entitypermission_webrole: [other] }), `The run has no webrole ${other}, which`],
    [permission({ parententitypermission: 'Orders' }), `The run has Orders (${ID.permission}).`],
    [page({}), null],
    [page({ parentpageid: 'Home' }), `takes the ID of a webpage, not 'Home'. The run has Home (${ID.home}).`],
    [page({ pagetemplateid: 'Page' }), `takes the ID of a pagetemplate, not 'Page'. The run has Page (`],
    [page({ pagetemplateid: other }), `The run has no pagetemplate ${other}, which create.pagetemplateid names.`],
    [[{ sitemarker: 'News' }, { pageid: 'Home' }], `The run has Home (${ID.home}).`],
    [[{ pagetemplate: 'Plain' }, { webtemplateid: 'Main' }], `The run has Main (${ID.main}).`],
    [[{ weblink: 'News' }, { weblinksetid: other }], `The run has no weblinkset ${other}, which`],
  ];
  for (const [[target, create], message] of cases) {
    const { portal, row } = await site.load([entry({ changesAccess: true, target, create })]);
    const { status, message: told } = row('sample');
    const title = JSON.stringify(create);
    assert.equal(status, message === null ? 'applied' : 'target-missing', title);
    if (message !== null) assert.ok(told.includes(message), `${title}: ${told}`);
    assert.equal(
      portal.records.some((item) => item._created),
      message === null,
      title,
    );
  }
});

test('a setting that takes its value from an environment variable points to the variable', async (t) => {
  const records = siteRecords().map((item) =>
    item.id === ID.mode ? { ...item, fields: { source: 1, envvar_schema: 'x_Region' } } : item,
  );
  const site = await correctionsSite(t, { records });
  const { row } = await site.load([entry({ target: { sitesetting: 'Orders/Mode' }, expect: '', set: 'full' })]);
  assert.equal(row('sample').status, 'source-changed');
  assert.match(row('sample').message, /takes its value from x_Region; correct that environment variable/);
});

test('a wildcard field list needs no include', async (t) => {
  const records = siteRecords().map((item) => (item.id === ID.fields ? { ...item, fields: { value: '*' } } : item));
  const site = await correctionsSite(t, { records });
  assert.equal((await site.load([fields])).row('date-column').status, 'not-needed');
});

test('a star beside other names in a field list is an item like any other', async (t) => {
  const { include: _, ...entryOfList } = fields;
  for (const [change, value, list, status = 'applied'] of [
    [{ include: ['x_orderdate'] }, 'x_name,*', 'x_name,*,x_orderdate'],
    [{ exclude: ['x_name'] }, 'x_orderid,x_name,*', 'x_orderid,*'],
    // What is left would be the wildcard, which lists every column.
    [{ exclude: ['x_name'] }, 'x_name,*', 'x_name,*', 'source-changed'],
  ]) {
    const records = siteRecords().map((item) => (item.id === ID.fields ? { ...item, fields: { value } } : item));
    const site = await correctionsSite(t, { records });
    const { portal, row } = await site.load([{ ...entryOfList, ...change }]);
    assert.equal(row('date-column').status, status);
    assert.equal(portal.settings['Webapi/x_order/fields'], list);
  }
});

test('a corrected field names the corrections file as its source', async (t) => {
  const site = await correctionsSite(t);
  const { portal, row } = await site.load([setDialog]);
  const record = portal.records.find((item) => item.id === ID.dialog);
  assert.deepEqual(record._corrections, { value: { id: 'dialog', file: `${site.root}/corrections/site.yml` } });
  assert.match(row('dialog').sourceFile, /Site-SignIn-DialogEnabled\.contentsnippet\.value\.html$/);
});
