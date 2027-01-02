// @test-kind contract: PP-API-006 reports the portal's own field list; its correction loads and applies, and a correction that the project already has is named instead of a second one.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import { siteCorrections } from '../lense/analysis/settings-corrections.mjs';
import {
  analysisOverview,
  analyzeConfigured,
  printAnalysisCoverage,
  printAnalysisHeading,
} from '../lense/commands/analyze.mjs';
import { readCorrections } from '../mirage/lib/corrections.mjs';
import { correctionsReport } from '../mirage/lib/corrections-report.mjs';
import { resolveCorrections } from '../mirage/lib/corrections-settings.mjs';
import { loadPortalProfile, resolveDeploymentProfiles } from '../mirage/lib/deployment-profiles.mjs';
import { importProfiledPortal } from '../mirage/lib/profiled-portal.mjs';

const id = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const LIST = 'x_orderid,x_name';
const FILES = {
  'portal/website.yml': `adx_name: Orders\nadx_websiteid: ${id(100)}\n`,
  'portal/sitesetting.yml': stringify([
    { adx_name: 'Webapi/x_order/enabled', adx_sitesettingid: id(1), adx_value: 'true' },
    { adx_name: 'Webapi/x_order/fields', adx_sitesettingid: id(2), adx_value: LIST },
  ]),
  'portal/web-pages/home/Home.webpage.yml': `adx_name: Home\nadx_webpageid: ${id(20)}\nadx_partialurl: /\nadx_isroot: true\n`,
  'portal/web-templates/orders/Orders.webtemplate.yml': `adx_name: Orders\nadx_webtemplateid: ${id(10)}\n`,
  'portal/web-templates/orders/Orders.webtemplate.source.html':
    "<script>fetch('/_api/x_orders?$select=x_name,x_total,x_code');</script>\n",
  'profiles/dev.yml': 'adx_sitesetting: []\n',
  'profiles/full.yml': stringify({
    adx_sitesetting: [{ adx_sitesettingid: id(2), adx_value: 'x_orderid,x_name,x_total,x_code' }],
  }),
  'profiles/computed.mjs': 'throw new Error("not run");\n',
};

function site(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'paq-field-corrections-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  };
  for (const [name, text] of Object.entries(FILES)) write(name, text);
  const deploymentProfiles = resolveDeploymentProfiles(
    {
      profiles: {
        dev: { pages: 'profiles/dev.yml' },
        test: { pages: 'profiles/dev.yml' },
        full: { pages: 'profiles/full.yml' },
        computed: { pages: 'profiles/computed.mjs' },
      },
    },
    root,
  );
  const corrections = resolveCorrections('corrections.yml', root);
  const configuration = (mirage) => ({
    sourceDir: path.join(root, 'portal'),
    sourceRoot: root,
    configDir: root,
    envName: 'live',
    mirageConfig: { deploymentProfiles, ...mirage },
  });
  const analyse = async (mirage = {}, deploymentProfile = undefined, options = {}) => {
    const cfg = configuration(mirage);
    const { analysis } = analyzeConfigured(
      cfg,
      options.failOn ?? 'none',
      {},
      { deploymentProfile, corrections: await siteCorrections(cfg) },
    );
    return {
      analysis,
      finding: analysis.findings.find((item) => item.ruleId === 'PP-API-006'),
      messages: analysis.findings.filter((item) => item.ruleId === 'PP-API-006').map((item) => item.message),
    };
  };
  const corrected = async (entries, options, profile) => {
    write('corrections.yml', stringify({ corrections: entries }));
    return (await analyse({ corrections: { ...corrections, ...options } }, profile)).messages[0];
  };
  return { root, write, corrections, deploymentProfiles, configuration, analyse, corrected };
}
const suggested = (message) => parse(message.slice(message.indexOf('- { id:')))[0];
const include = (columns, more = {}) => ({
  id: 'orders',
  purpose: 'fixes-defect',
  reason: 'The list lacks columns.',
  defect: '101',
  changesAccess: true,
  target: { sitesetting: 'Webapi/x_order/fields' },
  include: columns,
  ...more,
});

test('the suggested correction is refused until its defect is filled in, then loads and applies', async (t) => {
  const { root, write, corrections, deploymentProfiles, analyse } = site(t);
  const { messages } = await analyse();
  assert.equal(messages.length, 1);
  const suggestion = suggested(messages[0]);
  const read = (entry) => {
    write('corrections.yml', stringify({ corrections: [entry] }));
    return readCorrections(corrections, { profileConfig: deploymentProfiles });
  };
  await assert.rejects(read(suggestion), /defect/);
  const { entries } = await read({ ...suggestion, reason: 'The list lacks columns.', defect: '101' });
  assert.deepEqual(entries[0].include, ['x_total', 'x_code']);

  const active = await loadPortalProfile({ deploymentProfiles, corrections }, { profile: 'dev' });
  const portal = await importProfiledPortal(path.join(root, 'portal'), active);
  assert.deepEqual(
    correctionsReport(active, portal).entries.map(({ id: entry, status }) => [entry, status]),
    [[suggestion.id, 'applied']],
  );
  const list = portal.settings['Webapi/x_order/fields'];
  assert.equal(list, 'x_orderid,x_name,x_total,x_code');
  // A source that holds the corrected list has no finding.
  write('profiles/dev.yml', stringify({ adx_sitesetting: [{ adx_sitesettingid: id(2), adx_value: list }] }));
  assert.deepEqual((await analyse({}, 'dev')).messages, []);
});

test('a finding that the project corrects stays and names the correction with its status', async (t) => {
  const { corrected } = site(t);
  const both = include(['x_total', 'x_code']);
  const applied = await corrected([both]);
  assert.match(applied, /^.*column: x_total \(\$select\), x_code/s);
  assert.match(applied, /correction 'orders' \(corrections\.yml\) already adds x_total and x_code .*status: applied/);
  assert.doesNotMatch(applied, /- \{ id:/, 'no second correction is suggested');
  const byId = include(['x_total', 'x_code'], { target: { sitesetting: `{${id(2)}}` } });
  assert.match(await corrected([byId]), /status: applied/);
  const split = [include(['x_total']), include(['x_code'], { id: 'code' })];
  assert.match(await corrected(split), /'orders' .* and 'code' .*status: applied/);
  assert.match(
    await corrected([both], { default: 'faithful' }),
    /status: not-selected, because the project applies faithful/,
  );
});

test('a correction that covers the finding in part, for another profile or no longer is named as such', async (t) => {
  const { corrected } = site(t);
  assert.match(
    await corrected([include(['x_total'])]),
    /'orders' .* changes this setting without x_code: add it there/,
  );
  const forTest = include(['x_total', 'x_code'], { profiles: ['test'] });
  assert.match(await corrected([forTest], {}, 'dev'), /only for test: extend it/);
  assert.match(await corrected([forTest], {}, 'test'), /status: applied/);
  const set = (expect) => {
    const { include: columns, ...entry } = include(['x_total', 'x_code']);
    return { ...entry, expect, set: [LIST, ...columns].join(',') };
  };
  assert.match(await corrected([set(LIST)]), /status: applied/);
  assert.match(await corrected([set('x_orderid')]), /status: source-changed/);
  const { include: _, ...replaced } = { ...include([]), replace: [{ find: 'x_name', with: 'x_name,x_total,x_code' }] };
  assert.match(await corrected([replaced]), /already adds x_total and x_code .*status: applied/);
  const { include: _none, ...fromModule } = { ...include([]), expect: LIST, set: { profile: 'computed' } };
  assert.match(await corrected([fromModule]), /not read here: check that it adds x_total and x_code/);
  const other = include(['x_total'], { target: { sitesetting: 'Webapi/x_line/fields' } });
  assert.equal(suggested(await corrected([other])).id, 'x-order-fields');
});

test('a corrected finding stays in the report and in the counts, and does not fail the check', async (t) => {
  const { write, corrections, analyse } = site(t);
  const run = async (entries, { apply, profile } = {}) => {
    write('corrections.yml', stringify({ corrections: entries }));
    const configured = { corrections: { ...corrections, ...(apply ? { apply } : {}) } };
    return analyse(configured, profile, { failOn: 'warning' });
  };
  const both = include(['x_total', 'x_code']);
  const { analysis, finding } = await run([both]);
  assert.deepEqual(finding.correctedBy, ['orders']);
  assert.match(finding.message, /Corrected locally by orders\. .* The defect stays in the portal's source/);
  assert.match(finding.remediation, /portal's owner must add the column/);
  assert.deepEqual([analysis.verdict, analysis.counts.warning, analysis.correctedCounts.warning], ['ready', 1, 1]);
  const lines = [];
  printAnalysisHeading(analysis, (line) => lines.push(line));
  assert.match(lines[0], /1 warning, 0 hints, 1 of them corrected locally \(fail on warning\)/);
  assert.equal(analysisOverview(analysis).correctedCounts.warning, 1);

  const open = async (entries, options) => {
    const result = await run(entries, options);
    assert.deepEqual([result.finding.correctedBy, result.analysis.correctedCounts], [undefined, undefined]);
    assert.equal(result.analysis.verdict, 'error');
  };
  await open([include(['x_total'])]);
  await open([both], { apply: 'faithful' });
  await open([both], { apply: 'none' });
  const forTest = { ...both, profiles: ['test'] };
  await open([forTest], { profile: 'dev' });
  assert.equal((await run([forTest], { profile: 'test' })).analysis.verdict, 'ready');
});

test('a value of the export or of another profile and a changed code are read as a run applies them', async (t) => {
  const { corrected, write, corrections, analyse } = site(t);
  const { include: _, ...entry } = include([]);
  const borrowed = { ...entry, expect: { export: true }, set: { profile: 'full' } };
  assert.match(await corrected([borrowed]), /already adds x_total and x_code .*status: applied/);
  assert.match(await corrected([{ ...borrowed, expect: { profile: 'full' } }]), /status: source-changed/);

  const { changesAccess: _access, ...code } = {
    ...entry,
    id: 'code',
    target: { webtemplate: 'Orders' },
    replace: [{ find: 'x_name,x_total,x_code', with: 'x_name' }],
  };
  const run = async (entries) => {
    write('corrections.yml', stringify({ corrections: entries }));
    return (await analyse({ corrections })).finding;
  };
  const fixed = await run([code]);
  assert.deepEqual(fixed.correctedBy, ['code']);
  assert.match(fixed.message, /'code' \(corrections\.yml\) changes the code that asks \(status: applied\)/);
  const partly = { ...code, replace: [{ find: ',x_code', with: '' }] };
  const half = await run([partly]);
  assert.equal(half.correctedBy, undefined);
  assert.deepEqual(suggested(half.message).include, ['x_total'], 'only what is left is suggested');
  assert.deepEqual((await run([partly, include(['x_total'])])).correctedBy, ['code', 'orders']);
  assert.equal((await run([{ ...code, replace: [{ find: 'x_gone', with: 'x_name' }] }])).correctedBy, undefined);
  assert.equal((await run([{ ...code, target: { webtemplate: 'Other' } }])).correctedBy, undefined);
});

test('corrections of the project file count, and refused ones are said to be unread', async (t) => {
  const { root, write, analyse } = site(t);
  write('corrections.yml', stringify({ corrections: [include(['x_total', 'x_code'])] }));
  const project = path.join(root, 'mirage.project.yml');
  write(
    'mirage.project.yml',
    stringify({ version: 2, corrections: 'corrections.yml', portals: [{ id: 'orders', path: 'portal' }] }),
  );
  assert.match((await analyse({ project })).messages[0], /status: applied/);
  write('corrections.yml', stringify({ corrections: [include(['x_total'], { reason: '' })] }));

  // The files of the portal add to those of the project, as at a start; { replace } leaves the project's out.
  const ofPortal = (files) =>
    write(
      'mirage.project.yml',
      stringify({
        version: 2,
        corrections: 'corrections.yml',
        portals: [{ id: 'orders', path: 'portal', corrections: files }],
      }),
    );
  write('corrections.yml', stringify({ corrections: [include(['x_total'])] }));
  write('portal.yml', stringify({ corrections: [include(['x_code'], { id: 'code' })] }));
  ofPortal('portal.yml');
  assert.deepEqual((await analyse({ project })).finding.correctedBy, ['orders', 'code']);
  ofPortal({ replace: 'portal.yml' });
  const alone = await analyse({ project });
  assert.equal(alone.finding.correctedBy, undefined);
  assert.match(alone.messages[0], /'code' \(portal\.yml\) changes this setting without x_total/);
  ofPortal(null);
  assert.match((await analyse({ project })).messages[0], /Local correction/);

  ofPortal('portal.yml');
  write('corrections.yml', stringify({ corrections: [include(['x_total'], { reason: '' })] }));
  const { analysis, messages } = await analyse({ project });
  assert.match(messages[0], /Local correction/);
  const lines = [];
  printAnalysisCoverage(analysis, new Map(), (line) => lines.push(line));
  assert.match(lines.join('\n'), /NOT READ: the corrections of the project\. .*needs a reason/);
});

test('an optional file that is not there resolves nothing until it is added', async (t) => {
  const { write, corrections, analyse } = site(t);
  const entry = {
    id: 'own-code',
    purpose: 'local-only',
    reason: 'An invented reason.',
    optional: true,
    target: { webtemplate: 'Orders' },
    expect: 'any',
    set: { file: 'own.html' },
  };
  write('corrections.yml', stringify({ corrections: [entry] }));
  assert.equal((await analyse({ corrections })).finding.correctedBy, undefined);
  write('own.html', "<script>fetch('/_api/x_orders?$select=x_name');</script>");
  assert.deepEqual((await analyse({ corrections })).finding.correctedBy, ['own-code']);
});

const CODE = 'portal/web-templates/orders/Orders.webtemplate.source.html';
const inPage = (...requests) => `<script>${requests.map((url) => `fetch('/_api/${url}');`).join('\n')}</script>\n`;
const changedCode = (find, text) => {
  const { include: _, changesAccess: _access, ...entry } = include([]);
  return { ...entry, id: 'code', target: { webtemplate: 'Orders' }, replace: [{ find, with: text }] };
};
const changedList = (change) => {
  const { include: _, ...entry } = include([]);
  return { ...entry, ...change };
};
/** The finding and the gate of PP-API-006 for a page and corrections; `files` are further files of the site. */
async function gate({ write, corrections, configuration }, { page, entries, files = {} }) {
  write(CODE, page);
  write('corrections.yml', stringify({ corrections: entries }));
  for (const [name, text] of Object.entries(files)) write(name, text);
  const cfg = configuration({ corrections });
  const { analysis } = analyzeConfigured(
    cfg,
    'none',
    { failOnRules: ['PP-API-006'] },
    { corrections: await siteCorrections(cfg) },
  );
  const findings = analysis.findings.filter((item) => item.ruleId === 'PP-API-006');
  return { ready: analysis.ready, findings, finding: findings[0] };
}
const LINES = {
  'portal/sitesetting.yml': stringify([
    ...parse(FILES['portal/sitesetting.yml']),
    { adx_name: 'Webapi/x_line/enabled', adx_sitesettingid: id(3), adx_value: 'true' },
    { adx_name: 'Webapi/x_line/fields', adx_sitesettingid: id(4), adx_value: 'x_lineid' },
  ]),
};
const TOTAL = 'x_orders?$select=x_name,x_total';

test('a correction that takes away a listed column of the same requests resolves nothing', async (t) => {
  const given = site(t);
  const swapped = changedList({ replace: [{ find: 'x_name', with: 'x_total' }] });
  for (const page of [inPage(TOTAL), inPage('x_orders?$select=x_total', 'x_orders?$select=x_name')]) {
    const { ready, finding } = await gate(given, { page, entries: [swapped] });
    assert.deepEqual([ready, finding.correctedBy, finding.columns], [false, undefined, ['x_total']]);
    assert.match(finding.message, /'orders' \(corrections\.yml\) changes this setting without x_name: add it there/);
  }
  const set = changedList({ expect: LIST, set: 'x_total' });
  assert.equal((await gate(given, { page: inPage(TOTAL), entries: [set] })).ready, false);
  const whole = changedList({ expect: LIST, set: 'x_total,x_name' });
  const { ready, finding } = await gate(given, { page: inPage(TOTAL), entries: [whole] });
  assert.deepEqual([ready, finding.correctedBy], [true, ['orders']]);
  // Code that nothing uses does not run, so what it loses keeps no finding of the other code open.
  const unused = `<script>fetch('/_api/x_orders?$select=x_total');\nfunction loadOld() { fetch('/_api/x_orders?$select=x_name'); }</script>`;
  assert.equal((await gate(given, { page: unused, entries: [swapped] })).ready, true);
});

test('corrected code that asks for another unlisted column resolves nothing until the list has it', async (t) => {
  const given = site(t);
  const other = changedCode('x_total', 'x_code');
  const { ready, finding } = await gate(given, { page: inPage(TOTAL), entries: [other] });
  assert.deepEqual([ready, finding.correctedBy, finding.columns], [false, undefined, ['x_total']]);
  assert.match(finding.message, /'code' .* The corrected code asks for x_code, which Webapi\/x_order\/fields does not/);
  assert.deepEqual(suggested(finding.message).include, ['x_code']);
  const complete = await gate(given, { page: inPage(TOTAL), entries: [other, include(['x_code'])] });
  assert.deepEqual([complete.ready, complete.finding.correctedBy], [true, ['code', 'orders']]);
  // The list loses what only the corrected code still asks for.
  const entries = [changedCode(',x_total', ''), changedList({ exclude: ['x_name'] })];
  const lost = await gate(given, { page: inPage(TOTAL), entries });
  assert.equal(lost.ready, false);
  assert.match(lost.finding.message, /changes this setting without x_name: add it there/);
});

test('corrected code that asks another table is held against the list of that table', async (t) => {
  const given = site(t);
  const moved = changedCode(TOTAL, 'x_lines?$select=x_amount');
  const { ready, finding } = await gate(given, { page: inPage(TOTAL), entries: [moved], files: LINES });
  assert.deepEqual([ready, finding.correctedBy, finding.table], [false, undefined, 'x_order']);
  assert.match(finding.message, /still fails: Webapi\/x_line\/fields does not name x_amount\.$/);
  const lines = include(['x_amount'], { id: 'lines', target: { sitesetting: 'Webapi/x_line/fields' } });
  const complete = await gate(given, { page: inPage(TOTAL), entries: [moved, lines] });
  assert.deepEqual([complete.ready, complete.finding.correctedBy], [true, ['code']]);
  // What the source already lacks there is another finding, and a text that is only sent as data is none.
  const data = `<script>fetch('/_api/${TOTAL}');const text = { query: '/_api/x_orders?$select=x_gone' };fetch('/_api/cloudflow/v1.0/trigger/1', { method: 'POST', body: JSON.stringify(text) });</script>`;
  const fixed = await gate(given, { page: data, entries: [changedCode('x_name,x_total', 'x_name')] });
  assert.deepEqual([fixed.ready, fixed.findings.length], [true, 1]);
  const page = inPage(TOTAL, 'x_lines?$select=x_amount');
  const both = await gate(given, { page, entries: [changedCode('x_name,x_total', 'x_name')] });
  assert.deepEqual(both.findings.map(({ table, correctedBy }) => [table, correctedBy]).toSorted(), [
    ['x_line', undefined],
    ['x_order', ['code']],
  ]);
});

test('a star beside other names is no wildcard, and no finding is resolved without an entry that applies', async (t) => {
  const given = site(t);
  const withList = (value) => ({
    'portal/sitesetting.yml': FILES['portal/sitesetting.yml'].replace(LIST, JSON.stringify(value)),
  });
  const page = inPage(TOTAL);
  for (const list of ['x_name,*', '*,x_name']) {
    const files = withList(list);
    const added = await gate(given, { page, entries: [include(['x_total'])], files });
    assert.deepEqual([added.ready, added.finding.correctedBy], [true, ['orders']], list);
    for (const entry of [
      include(['x_name']),
      changedList({ exclude: ['x_name'] }),
      changedList({ exclude: ['x_gone'] }),
    ]) {
      const open = await gate(given, { page, entries: [entry], files });
      assert.deepEqual([open.ready, open.finding.correctedBy], [false, undefined], list);
      assert.match(open.finding.message, /changes this setting without x_total: add it there/);
    }
  }
});

const ofSetting = (name, change) => ({
  id: 'switch',
  purpose: 'fixes-defect',
  reason: 'An invented reason.',
  defect: '102',
  changesAccess: true,
  target: { sitesetting: name },
  ...change,
});
const ENABLED = 'Webapi/x_order/enabled';
const withSettings = (...more) => ({
  'portal/sitesetting.yml': stringify([...parse(LINES['portal/sitesetting.yml']), ...more]),
});
const patchOf = (column) =>
  `<script>fetch('/_api/x_orders(${id(50)})', { method: 'PATCH', body: JSON.stringify({ ${column}: 1 }) });</script>\n`;

test('a list that a correction sets to * resolves writes only, as the local run refuses the reads of its table', async (t) => {
  const given = site(t);
  const star = changedList({ expect: LIST, set: '*' });
  const isOpen = async (page, more = {}) => {
    const { ready, finding } = await gate(given, { page, entries: [star], ...more });
    assert.deepEqual([ready, finding.correctedBy], [false, undefined], page);
    return finding.message;
  };
  const read = await isOpen(inPage(TOTAL));
  assert.match(
    read,
    /'orders' \(corrections\.yml\) applies, so Webapi\/x_order\/fields is \* and the local run refuses/,
  );
  assert.match(read, /every read of x_order \(403 90040122, WebApiWildcardDeprecated\)\. Name the columns instead\.$/);
  await isOpen(
    '<script>fetch(`/_api/x_orders?fetchXml=<fetch><entity name="x_order"><attribute name="x_total"/></entity></fetch>`);</script>',
  );
  const written = await gate(given, { page: patchOf('x_total'), entries: [star] });
  assert.deepEqual([written.ready, written.finding.correctedBy], [true, ['orders']]);
  // A read elsewhere of the same table breaks with the star, also one that the portal answers.
  await isOpen(patchOf('x_total') + inPage('x_orders?$select=x_name'));
});

test('a site that is observed to answer reads of a * list resolves them, until the observed end', async (t) => {
  const given = site(t);
  const correctedBy = async (observed, profile) => {
    given.write(CODE, inPage(TOTAL));
    given.write('corrections.yml', stringify({ corrections: [changedList({ expect: LIST, set: '*' })] }));
    return (await given.analyse({ corrections: given.corrections, observed }, profile)).finding.correctedBy;
  };
  const exempt = { webApiWildcard: 'exempt' };
  assert.deepEqual(await correctedBy(exempt), ['orders']);
  assert.deepEqual(await correctedBy({ ...exempt, webApiWildcardExpiresAt: '2999-01-01T00:00:00Z' }), ['orders']);
  assert.equal(await correctedBy({ ...exempt, webApiWildcardExpiresAt: '2020-01-01T00:00:00Z' }), undefined);
  assert.equal(await correctedBy({ webApiWildcard: 'enforced' }), undefined);
  const inTest = { profiles: { test: exempt } };
  assert.deepEqual(await correctedBy(inTest, 'test'), ['orders']);
  assert.equal(await correctedBy(inTest, 'dev'), undefined);
  // The project file states it for all its portals or for one.
  const project = path.join(given.root, 'mirage.project.yml');
  const inProject = async (settings, portal) => {
    const portals = [{ id: 'orders', path: 'portal', ...portal }];
    given.write('mirage.project.yml', stringify({ version: 2, corrections: 'corrections.yml', ...settings, portals }));
    return (await given.analyse({ project })).finding.correctedBy;
  };
  assert.deepEqual(await inProject({ observed: exempt }), ['orders']);
  assert.deepEqual(await inProject({}, { observed: exempt }), ['orders']);
  assert.equal(await inProject({ observed: { webApiWildcard: 'unknown' } }), undefined);
});

test('a correction that disables the table or switches a setting off leaves the finding open', async (t) => {
  const given = site(t);
  const added = include(['x_total']);
  const page = inPage(TOTAL);
  assert.equal((await gate(given, { page, entries: [added] })).ready, true);
  for (const [entry, text] of [
    [ofSetting(ENABLED, { expect: 'true', set: 'false' }), /refuses every request to x_order \(404 9004010C\)/],
    [ofSetting(ENABLED, { active: false }), /enabled does not enable the table/],
    [ofSetting('Webapi/x_order/fields', { active: false }), /fields is not active and the local run lets no column/],
  ]) {
    const { ready, finding } = await gate(given, { page, entries: [added, entry] });
    assert.deepEqual([ready, finding.correctedBy], [false, undefined], JSON.stringify(entry));
    assert.match(finding.message, text);
  }
});

test('a correction that lets a table take its columns from a view leaves open what the view must have', async (t) => {
  const given = site(t);
  const page = inPage(TOTAL);
  const files = withSettings({
    adx_name: 'Webapi/x_order/UseFieldsFromView',
    adx_sitesettingid: id(5),
    adx_value: 'false',
  });
  const view = ofSetting('Webapi/x_order/UseFieldsFromView', { expect: 'false', set: 'true' });
  const { ready, finding } = await gate(given, { page, entries: [view], files });
  assert.deepEqual([ready, finding.correctedBy], [false, undefined]);
  assert.match(finding.message, /view Power Pages Web API Columns of x_order, .*: check that it has x_total\.$/);
  // The list of the table counts beside the view.
  const both = await gate(given, { page, entries: [view, include(['x_total'])] });
  assert.deepEqual([both.ready, both.finding.correctedBy], [true, ['orders']]);
});

test('a correction that switches a setting on or adds one counts for the local run', async (t) => {
  const given = site(t);
  const page = inPage(TOTAL);
  const added = include(['x_total']);
  const view = { adx_name: 'Webapi/x_order/UseFieldsFromView', adx_sitesettingid: id(5), adx_value: 'true' };
  const files = withSettings({ ...view, statecode: 1 });
  const on = ofSetting(view.adx_name, { active: true });
  const switched = await gate(given, { page, entries: [on], files });
  assert.match(switched.finding.message, /'switch' .* adds the columns of the view/);
  const made = ofSetting(view.adx_name, { create: { value: 'true' } });
  const isNew = await gate(given, { page, entries: [made], files: withSettings() });
  assert.match(isNew.finding.message, /'switch' .* adds the columns of the view/);
  // A moved request is refused by a table that a correction disables.
  const moved = changedCode(TOTAL, 'x_lines?$select=x_lineid');
  assert.equal((await gate(given, { page, entries: [moved] })).ready, true);
  const closed = ofSetting('Webapi/x_line/enabled', { expect: 'true', set: 'false' });
  const refused = await gate(given, { page, entries: [moved, closed, added] });
  assert.deepEqual([refused.ready, refused.finding.correctedBy], [false, undefined]);
  assert.match(refused.finding.message, /refuses every request to x_line \(404 9004010C\)/);
});
