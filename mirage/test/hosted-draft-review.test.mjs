// @test-kind contract: compare-hosted drafts and reports only what a reviewer can decide: no second record of a name, no flag in other letters, no text that no page shows, and changed lines instead of a whole text (mirage/docs/hosted-comparison.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import YAML from 'yaml';
import { HOME, hostedSite, recordId } from './support/hosted-site.mjs';

const KINDS = {
  contentsnippet: { id: 'adx_contentsnippetid', folder: 'content-snippets' },
  sitesetting: { id: 'adx_sitesettingid', folder: 'site-settings' },
  sitemarker: { id: 'adx_sitemarkerid', folder: 'site-markers' },
  webtemplate: { id: 'adx_webtemplateid', folder: 'web-templates' },
  webrole: { id: 'adx_webroleid', folder: 'web-roles' },
  webfile: { id: 'adx_webfileid', folder: 'web-files' },
};
const exported = (site, kind, number, name, fields = {}) =>
  site.write(
    `portal/${KINDS[kind].folder}/r${number}.${kind}.yml`,
    YAML.stringify({ [KINDS[kind].id]: recordId(number), adx_name: name, ...fields }),
  );

/** Captures and compares, with the draft and both forms of the report. */
async function reviewed(site) {
  await site.capture();
  const { comparison, stdout, status } = await site.compare('--draft', 'draft.yml', '--report', 'owner.md');
  assert.equal(status, 0, stdout);
  const again = await site.compare('--report', 'owner.json');
  assert.equal(again.status, 0, again.stdout);
  const text = fs.readFileSync(site.file('draft.yml'), 'utf8');
  return {
    comparison,
    text,
    entries: YAML.parse(text).corrections,
    report: fs.readFileSync(site.file('owner.md'), 'utf8'),
    items: JSON.parse(fs.readFileSync(site.file('owner.json'), 'utf8')).profiles[0].items,
  };
}

const findingsOf = ({ findings }) =>
  findings.filter(({ code }) => code !== 'HOSTED_VALUE_NOT_READABLE').map(({ code, key }) => `${code} ${key}`);

test('a second hosted record of a name is named with both IDs and never created', async (t) => {
  const fields = {
    contentsnippet: { value: 'Title' },
    sitesetting: { value: 'true' },
    sitemarker: { pageid: HOME },
    webtemplate: { source: 'Title' },
    webrole: {},
  };
  for (const [kind, values] of Object.entries(fields)) {
    const site = hostedSite(t, {
      records: [
        [kind, recordId(2), 'Contoso/Title', values],
        [kind, recordId(1), 'Contoso/Title', values],
      ],
    });
    const local = Object.fromEntries(Object.entries(values).map(([name, value]) => [`adx_${name}`, value]));
    exported(site, kind, 1, 'Contoso/Title', local);
    const { comparison, entries, report, items, text } = await reviewed(site);
    assert.deepEqual(findingsOf(comparison), ['HOSTED_RECORD_TWICE Contoso/Title'], kind);
    const [finding] = comparison.findings;
    assert.deepEqual(finding.twice, [recordId(1), recordId(2)], kind);
    assert.ok(finding.twice.every((id) => finding.message.includes(id) && report.includes(id) && text.includes(id)));
    assert.deepEqual(items[0].twice, finding.twice, kind);
    assert.deepEqual(entries, [], kind);
  }
});

test('two hosted records of a name that the export has with a third ID leave the exported one alone', async (t) => {
  const site = hostedSite(t, {
    records: [1, 2].map((number) => ['contentsnippet', recordId(number), 'Contoso/Title', { value: 'Title' }]),
  });
  exported(site, 'contentsnippet', 3, 'Contoso/Title', { adx_value: 'Title' });
  const { comparison, entries } = await reviewed(site);
  assert.deepEqual(findingsOf(comparison), ['HOSTED_RECORD_TWICE Contoso/Title']);
  assert.match(
    comparison.rows.find(({ recordId: id }) => id === recordId(3)).why,
    /several records have this name, and no ID tells/,
  );
  assert.deepEqual(entries, []);
});

test('an inactive record of the name is no second one', async (t) => {
  const site = hostedSite(t, {
    records: [
      ['contentsnippet', recordId(1), 'Contoso/Title', { value: 'Title' }],
      ['contentsnippet', recordId(2), 'Contoso/Title', { value: 'Old' }, { statecode: 1 }],
      // Neither ID is the exported one: the active record is the one that shows.
      ['contentsnippet', recordId(4), 'Contoso/Hint', { value: 'Old' }, { statecode: 1 }],
      ['contentsnippet', recordId(5), 'Contoso/Hint', { value: 'Hint' }],
    ],
  });
  exported(site, 'contentsnippet', 1, 'Contoso/Title', { adx_value: 'Title' });
  exported(site, 'contentsnippet', 6, 'Contoso/Hint', { adx_value: 'Hint' });
  const { comparison, entries } = await reviewed(site);
  assert.deepEqual([findingsOf(comparison), entries], [[], []]);
});

test('a hosted record with the name of another exported one is not drafted as a new one', async (t) => {
  const site = hostedSite(t, {
    records: [
      ['contentsnippet', recordId(1), 'Contoso/Renamed', { value: 'Title' }],
      ['contentsnippet', recordId(2), 'Contoso/Title', { value: 'Other' }],
    ],
  });
  exported(site, 'contentsnippet', 1, 'Contoso/Title', { adx_value: 'Title' });
  const { comparison, entries, text } = await reviewed(site);
  assert.deepEqual(findingsOf(comparison), ['HOSTED_RECORD_ONLY_HOSTED Contoso/Title']);
  assert.deepEqual(entries, []);
  assert.match(
    text,
    /Left out: contentsnippet Contoso\/Title \(the export has this name on a record with another ID\)/,
  );
});

test('files that share a name below different pages are not taken for the same one', async (t) => {
  const site = hostedSite(t, {
    records: [1, 2].map((number) => ['webfile', recordId(number), 'logo.png', {}]),
  });
  exported(site, 'webfile', 1, 'logo.png', { adx_partialurl: 'logo.png', adx_parentpageid: HOME });
  const { comparison } = await reviewed(site);
  assert.deepEqual(findingsOf(comparison), ['HOSTED_RECORD_ONLY_HOSTED logo.png']);
});

test('a flag in other letters is equal where the platform or YAML reads a flag, and a text stays a text', async (t) => {
  const settings = [
    // name, exported value, hosted value, whether they differ
    ['Contoso/Feature/Enabled', true, 'True', false],
    ['Search/Enabled', 'true', 'True', false],
    ['Webapi/x_order/enabled', 'FALSE', 'false', false],
    ['Contoso/Feature/Mode', 'true', 'True', true],
    ['Contoso/Feature/Other', true, 'False', true],
    ['Site/BootstrapV5Enabled', 'true', 'false', true],
    ['Search/Title', 'On', 'on', true],
  ];
  const site = hostedSite(t, {
    records: settings.map(([name, , value], index) => ['sitesetting', recordId(index + 1), name, { value }]),
  });
  for (const [index, [name, value]] of settings.entries())
    exported(site, 'sitesetting', index + 1, name, { adx_value: value });
  const { comparison, entries } = await reviewed(site);
  const expected = settings.filter(([, , , differs]) => differs).map(([name]) => name);
  assert.deepEqual(comparison.findings.map(({ key }) => key).toSorted(), expected.toSorted());
  assert.deepEqual(entries.map(({ target }) => target.sitesetting).toSorted(), expected.toSorted());
});

const HEADER = Array.from({ length: 40 }, (_, index) => `<p>Line ${index}</p>`).join('\n');
const HOSTED_HEADER = HEADER.replace('Line 20<', 'Row 20<');

test('a changed line of a template is shown and drafted alone, and the draft repairs it', async (t) => {
  const site = hostedSite(t, {
    records: [['webtemplate', recordId(1), 'Header', { source: HOSTED_HEADER }]],
    mirage: { corrections: 'corrections.yml' },
  });
  exported(site, 'webtemplate', 1, 'Header', { adx_source: HEADER });
  site.write('corrections.yml', { corrections: [] });
  const { comparison, entries, report, items } = await reviewed(site);
  const { difference } = comparison.rows.find(({ key, field }) => key === 'Header' && field === 'source');
  assert.deepEqual(
    difference.lines.filter((line) => /^[-+]/.test(line)),
    ['- <p>Line 20</p>', '+ <p>Row 20</p>'],
  );
  assert.deepEqual(items[0].difference, difference);
  assert.match(report, /Difference \(1 line only here, 1 only hosted\)/);
  assert.ok(!report.includes('Line 30'), 'the report holds the changed lines and their context only');
  const [{ replace, expect, set }] = entries;
  assert.deepEqual([replace, expect, set], [[{ find: '<p>Line 20</p>', with: '<p>Row 20</p>' }], undefined, undefined]);
  const plain = await site.hosted('mirage', 'compare-hosted', '--env', 'dev');
  assert.match(plain.stdout, /^ {6}- <p>Line 20<\/p>\n {6}\+ <p>Row 20<\/p>$/m);

  fs.copyFileSync(site.file('draft.yml'), site.file('corrections.yml'));
  const repaired = await site.compare();
  assert.deepEqual([repaired.comparison.counts.corrected, repaired.comparison.counts.open], [1, 0]);
});

test('a template that changed in most lines is drafted as a whole', async (t) => {
  const source = HEADER.replaceAll('Line', 'Row');
  const site = hostedSite(t, { records: [['webtemplate', recordId(1), 'Header', { source }]] });
  exported(site, 'webtemplate', 1, 'Header', { adx_source: HEADER });
  const { entries } = await reviewed(site);
  assert.deepEqual([entries[0].set, Object.keys(entries[0].expect)], [source, ['sha256']]);
});

// @test-kind security: no changed line, and no step of a draft, shows a text that the comparison hides
test('a text that is hidden has no difference and no steps', async (t) => {
  const secret = 'dGhpc2lzYVNlY3JldGtleQ12';
  const unproven = 'north side of the river';
  for (const [value, setting] of [
    [secret, 'Authentication/OpenIdConnect/Sample/ClientSecret'],
    [unproven, 'Orders/Region'],
  ])
    for (const isHosted of [true, false]) {
      // The value stands in a line that is equal on both sides, next to the changed one.
      const near = HEADER.replace('Line 21<', () => `Line ${value}<`);
      const changed = near.replace('Line 20<', 'Row 20<');
      const site = hostedSite(t, {
        records: [
          ['webtemplate', recordId(1), 'Header', { source: changed }],
          ...(isHosted ? [['sitesetting', recordId(2), setting, { value }]] : []),
        ],
      });
      exported(site, 'webtemplate', 1, 'Header', { adx_source: near });
      if (!isHosted) exported(site, 'sitesetting', 2, setting, { adx_value: value });
      const { comparison, text, report, items } = await reviewed(site);
      const row = comparison.rows.find(({ key, field }) => key === 'Header' && field === 'source');
      assert.deepEqual([row.result, 'difference' in row], ['differs', false], setting);
      const { stdout } = await site.hosted('mirage', 'compare-hosted', '--env', 'dev');
      for (const output of [JSON.stringify(comparison), text, report, JSON.stringify(items), stdout])
        assert.ok(!output.includes(value) && !output.includes('Row 20'), setting);
    }
});

const ROOT = recordId(20);
const CONTENT = recordId(21);
/** A page with its root record and, unless `content` is null, one content page with these fields. */
function pageSite(t, { content = {}, hosted = {} } = {}) {
  const site = hostedSite(t, {
    records: [
      ['webpage', ROOT, 'Orders', { copy: 'Hosted root', customcss: 'p {}', ...hosted }],
      ...(content ? [['webpage', CONTENT, 'Orders', { copy: 'Hosted content' }]] : []),
    ],
  });
  const page = (file, fields) =>
    site.write(`portal/web-pages/orders/${file}.webpage.yml`, YAML.stringify({ adx_name: 'Orders', ...fields }));
  page('Orders', {
    adx_webpageid: ROOT,
    adx_isroot: true,
    adx_partialurl: 'orders',
    adx_parentpageid: HOME,
    adx_copy: 'Root',
    adx_customcss: 'p {}',
  });
  if (content)
    page('content-pages/Orders.en-US', {
      adx_webpageid: CONTENT,
      adx_isroot: false,
      adx_rootwebpageid: ROOT,
      adx_copy: 'Content',
      ...content,
    });
  return site;
}

test('a text of a root page that its content page replaces is reported without an effect and not drafted', async (t) => {
  const { comparison, entries, items, report, text } = await reviewed(pageSite(t));
  const byRecord = Object.fromEntries(comparison.findings.map((finding) => [finding.recordId, finding]));
  assert.deepEqual([byRecord[ROOT].code, byRecord[ROOT].severity], ['HOSTED_VALUE_NOT_SHOWN', 'info']);
  assert.equal(byRecord[CONTENT].code, 'HOSTED_VALUE_DIFFERS');
  assert.equal(comparison.counts.open, 1);
  assert.equal(
    comparison.rows.find(({ recordId: id, result }) => id === ROOT && result === 'differs').hiddenBy,
    CONTENT,
  );
  assert.deepEqual(
    entries.map(({ target, set }) => [target.webpage, set]),
    [[CONTENT, 'Hosted content']],
  );
  assert.equal(items.find(({ recordId: id }) => id === ROOT).noVisibleEffect, true);
  assert.match(report, /No visible effect: the content page of this page decides what shows/);
  assert.match(text, /Left out: webpage Orders .*no visible effect/);
});

test('a root page without an active content page shows its own text, and the difference counts', async (t) => {
  for (const content of [null, { statecode: 1 }]) {
    const { comparison, entries } = await reviewed(pageSite(t, { content }));
    const finding = comparison.findings.find(({ recordId: id, field }) => id === ROOT && field === 'copy');
    assert.deepEqual([finding.code, finding.severity], ['HOSTED_VALUE_DIFFERS', 'warning']);
    assert.ok(entries.some(({ set }) => set === 'Hosted root'));
  }
});

test('the state of a root page counts with a content page too', async (t) => {
  const site = pageSite(t);
  site.write(
    'portal/web-pages/orders/Orders.webpage.yml',
    YAML.stringify({ adx_webpageid: ROOT, adx_name: 'Orders', adx_isroot: true, statecode: 1 }),
  );
  const { comparison } = await reviewed(site);
  assert.equal(comparison.findings.find(({ recordId: id }) => id === ROOT).code, 'HOSTED_STATE_DIFFERS');
});
