// @test-kind contract: docs/cli.md (Findings): every report prints errors first, --summary keeps full counts and stays small, --min-severity leaves findings out.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkFindingOptions,
  findingSummary,
  sortFindings,
  summarizeSites,
  summaryLines,
  totalLines,
  wrapped,
} from '../lense/findings.mjs';
import { contosoCatalogue, smallPortal } from './helpers/small-portal.mjs';

const LIMIT = 50_000;

const roles = ['2222', '3333']
  .map(
    (id) =>
      `- adx_anonymoususersrole: true\n  adx_name: R${id}\n  adx_webroleid: ${id}2222-2222-4222-8222-222222222222\n`,
  )
  .join('');

// Two errors in webrole.yml and one warning in sitesetting.yml, which sorts before it by file.
function portalWithFindings(t) {
  const portal = smallPortal(t);
  portal.write('portal/webrole.yml', roles);
  portal.write(
    'portal/sitesetting.yml',
    '- adx_name: Webapi/error/innererror\n  adx_value: "true"\n  adx_sitesettingid: 77777777-6666-4666-8666-666666666666\n',
  );
  // The reports are read by what they print: they run in the CLI host of this file (helpers/cli-host.mjs).
  return { ...portal, run: portal.hosted };
}
const ruleSeverities = (stdout) => [...stdout.matchAll(/^ {2}(ERROR|WARNING|HINT) \[/gm)].map(([, name]) => name);

test('findings sort by severity, then file and position; info counts as a hint and an unknown severity as a warning', () => {
  const findings = [
    { severity: 'info', file: 'a' },
    { severity: 'invented', file: 'a' },
    { severity: 'warning', file: 'a', line: 2 },
    { severity: 'error', file: 'b', line: 10 },
    { severity: 'error', file: 'b', line: 9 },
    { severity: 'error', source: 'a' },
  ];
  assert.deepEqual(
    sortFindings(findings).map((finding) => findings.indexOf(finding)),
    [5, 4, 3, 1, 2, 0],
  );
});

test('the summary of a very large report counts everything and stays below 50 KB', () => {
  const severities = ['error', 'warning', 'hint'];
  const findings = Array.from({ length: 13_000 }, (_, index) => ({
    ruleId: `X-RULE-${index % 60}`,
    severity: severities[index % 3],
    file: `web-pages/${'nested/'.repeat(20)}page-${index}.yml`,
    line: index,
    message: 'An invented finding. '.repeat(100),
  }));
  const summary = findingSummary(findings);
  assert.deepEqual(summary.counts, { error: 4334, warning: 4333, hint: 4333 });
  assert.equal(
    Object.values(summary.codes).reduce((sum, count) => sum + count, 0),
    13_000,
  );
  assert.equal(summary.errors.length + summary.omittedErrors, 4334);
  assert.ok(Buffer.byteLength(JSON.stringify(summary, null, 2)) < 50_000);
  assert.match(summaryLines(summary)[0], /^Findings: 4334 errors, 4333 warnings, 4333 hints$/);
});

test('--min-severity refuses an unknown level with a suggestion and does not combine with --summary', () => {
  assert.throws(() => checkFindingOptions({ 'min-severity': 'warnin' }), {
    code: 'invalid_argument',
    suggestion: 'warning',
  });
  assert.throws(() => checkFindingOptions({ 'min-severity': 'error', summary: true }), { code: 'invalid_argument' });
  assert.doesNotThrow(() => checkFindingOptions({ summary: true }));
});

test('a long line breaks at spaces, keeps every word and leaves a long path whole', () => {
  const path = `C:/${'folder/'.repeat(10)}file.yml`;
  const line = `  WARNING: ${'word '.repeat(20)}${path}`;
  const lines = wrapped(line, 40).split('\n');
  assert.ok(lines.length > 2);
  assert.ok(lines.every((part) => part.length <= 40 || part.trim() === path));
  assert.ok(lines.slice(1).every((part) => part.startsWith('      ')));
  assert.equal(lines.map((part) => part.trim()).join(' '), line.trim());
  assert.equal(wrapped(line, 400), line);
});

test('analyze and doctor print every error before a warning, with the exit codes they had', async (t) => {
  const { run } = portalWithFindings(t);
  const [analyzed, doctored] = await Promise.all([
    run('analyze', '--source', 'portal'),
    run('lense', 'doctor', '--mirage'),
  ]);
  assert.equal(analyzed.status, 1, analyzed.stderr);
  assert.deepEqual(ruleSeverities(analyzed.stdout), ['ERROR', 'ERROR', 'WARNING']);
  assert.deepEqual(ruleSeverities(doctored.stdout), ['ERROR', 'ERROR', 'WARNING']);
  const lines = doctored.stdout.split('\n');
  const lastError = lines.findLastIndex((line) => /^ {2}(?:MIRAGE )?ERROR/.test(line));
  const firstWarning = lines.findIndex((line) => /^ {2}(?:MIRAGE )?WARNING/.test(line));
  assert.ok(lastError >= 0 && lastError < firstWarning, doctored.stdout);
});

test('analyze --summary and --min-severity shorten the report but not its counts or exit code', async (t) => {
  const { run } = portalWithFindings(t);
  const analyze = (...args) => run('analyze', '--source', 'portal', ...args);
  const [summary, errors, text, passing] = await Promise.all([
    analyze('--summary', '--json'),
    analyze('--min-severity', 'error', '--json'),
    analyze('--min-severity', 'error'),
    analyze('--summary', '--json', '--fail-on', 'none'),
  ]);
  assert.deepEqual([summary.status, errors.status, text.status, passing.status], [1, 1, 1, 0]);
  const [short] = JSON.parse(summary.stdout).reports;
  assert.deepEqual(short.findingSummary.counts, { error: 2, warning: 1, hint: 0 });
  assert.equal(short.findingSummary.errors.length, 2);
  assert.equal(short.analysis.findings, undefined);
  const filtered = JSON.parse(errors.stdout);
  assert.equal(filtered.minSeverity, 'error');
  assert.deepEqual(filtered.reports[0].analysis.counts, { error: 2, warning: 1, hint: 0 });
  assert.ok(filtered.reports[0].analysis.findings.every(({ severity }) => severity === 'error'));
  assert.match(text.stdout, /1 finding below error not shown/);
});

test('analyze names an accepted-findings file that is missing in every form of its report', async (t) => {
  const portal = smallPortal(t, { catalogue: contosoCatalogue({ port: 0, acceptedFindings: 'missing.yml' }) });
  const message = 'Accepted findings file missing.yml cannot be read (ENOENT).';
  for (const site of [['--all'], ['--site', 'contoso']])
    for (const form of [[], ['--summary'], ['--min-severity', 'error'], ['--summary', '--fail-on', 'none']]) {
      const text = await portal.hosted('analyze', ...site, ...form);
      assert.deepEqual([text.status, text.stderr], [1, ''], form.join(' '));
      assert.match(text.stdout, /^contoso: ERROR\n {2}ERROR: (.+)$/m);
      assert.ok(text.stdout.includes(`  ERROR: ${message}\n`), text.stdout);
      const json = await portal.hosted('analyze', ...site, ...form, '--json');
      const { errors, reports } = JSON.parse(json.stdout);
      assert.equal(json.status, 1);
      assert.deepEqual(errors, [{ code: 'InvalidAcceptedFindings', message }]);
      assert.deepEqual(reports[0].errors, errors);
    }
});

test('doctor, audit and list summaries have the finding counts and leave out the long lists', async (t) => {
  const { run } = portalWithFindings(t);
  const summary = async (command) => JSON.parse((await run('lense', command, '--summary', '--json')).stdout);
  const [doctor, audit, list] = await Promise.all(['doctor', 'audit', 'list'].map(summary));
  assert.equal(doctor.reports[0].analysis.findings, undefined);
  assert.ok(doctor.reports[0].findingSummary.counts.error >= 2);
  assert.equal(audit.reports[0].resources, undefined);
  assert.equal(typeof audit.reports[0].findingSummary.total, 'number');
  assert.equal(list.resolved, undefined);
  assert.deepEqual([list.sites[0].name, list.inEffect.site, list.findingSummary.total], ['contoso', 'contoso', 0]);
});

test('the Mirage reports print errors first and their summaries keep the exit code', async (t) => {
  const { run, write } = portalWithFindings(t);
  write('portal/web-pages/home/Home.webpage.copy.html', "{{ 'x' | invented_filter }}\n{% inventedtag %}\n");
  const [inventory, short, bootstrap, preflight] = await Promise.all([
    run('mirage', 'liquid-inventory', '--portal', 'portal'),
    run('mirage', 'liquid-inventory', '--portal', 'portal', '--summary', '--json'),
    run('mirage', 'bootstrap-report', '--source', 'portal', '--summary', '--json'),
    run('mirage', 'preflight', '--source', 'portal', '--summary', '--json'),
  ]);
  for (const result of [inventory, short, bootstrap, preflight]) assert.equal(result.status, 0, result.stderr);
  const at = (text) => inventory.stdout.indexOf(text);
  assert.ok(at('Unknown tags') > 0 && at('Unknown tags') < at('Unknown filter'), inventory.stdout);
  const { counts, codes } = JSON.parse(short.stdout).findingSummary;
  assert.ok(counts.error >= 1 && counts.warning >= 1);
  assert.equal(codes.LIQUID_FILTER_UNKNOWN, 1);
  assert.equal(JSON.parse(bootstrap.stdout).tables, undefined);
  assert.equal(typeof JSON.parse(bootstrap.stdout).findingSummary.total, 'number');
  assert.equal(JSON.parse(preflight.stdout).requirements, undefined);
  assert.equal(JSON.parse(preflight.stdout).summary.blocking, 0);
});

// @test-kind tooling: the inventory names each use of the json and percent filters, which Power Pages does not have, and says what to write instead
test('the Liquid inventory points at templates that build JSON with a filter', async (t) => {
  const { run, write } = portalWithFindings(t);
  write(
    'portal/web-pages/home/Home.webpage.copy.html',
    "\n{{ 'x' | json }}{{ 'x' | invented_filter }}{{ 1 | percent }}\n",
  );
  const { stdout } = await run('mirage', 'liquid-inventory', '--portal', 'portal');
  assert.match(stdout, /Unknown filter .*: json x1 \(\S.*:2\)\. Power Pages has no json filter: write quotation marks/);
  assert.match(
    stdout,
    /Unknown filter .*: percent x1 \(\S.*:2\)\. Power Pages has no percent filter: write format: 'P0'/,
  );
  assert.match(stdout, /Unknown filter .*: invented_filter x1 \(\S.*:2\)$/m);
});

test('the summary of many sites stays below 50 KB, lists errors of several sites and counts what it leaves out', () => {
  const sites = Array.from({ length: 400 }, (_, index) => ({ site: `contoso-${index}`, failing: index % 2 === 1 }));
  const findingsOf = ({ failing }) =>
    Array.from({ length: 30 }, (_, line) => ({
      code: `X-RULE-${line}`,
      severity: failing ? 'error' : 'hint',
      file: `web-pages/${'папка/'.repeat(80)}page.yml`,
      line,
      message: 'Вигадане повідомлення. '.repeat(100),
    }));
  const { reports, totals } = summarizeSites(sites, findingsOf, ({ site, failing }, found) => ({
    site,
    ready: !failing,
    findingSummary: found,
  }));
  assert.ok(Buffer.byteLength(JSON.stringify({ reports, totals }, null, 2)) < LIMIT);
  assert.deepEqual(totals.counts, { error: 6000, warning: 0, hint: 6000 });
  assert.deepEqual([totals.sites, totals.findings], [400, 12_000]);
  assert.equal(totals.omittedSites, 400 - reports.length);
  const listed = reports.flatMap(({ findingSummary: found }) => found.errors);
  assert.ok(listed.length > 1 && listed.length <= 25);
  assert.equal(totals.omittedFindings, 12_000 - listed.length);
  assert.ok(
    reports.every(({ ready }) => !ready),
    'sites with errors go first when not all fit',
  );
  assert.match(totalLines(totals).join('\n'), /^400 sites: 6000 errors, 0 warnings, 6000 hints$/m);
  assert.match(totalLines(totals).join('\n'), /^ {2}\d+ of 12000 findings counted only: use --site$/m);
  assert.match(totalLines(totals).join('\n'), /^ {2}\d+ sites not listed: use --site$/m);
});

const defaultRoles = (count) =>
  Array.from({ length: count }, (_, index) => {
    const id = `${String(index).padStart(8, '0')}-2222-4222-8222-222222222222`;
    return `- adx_anonymoususersrole: true\n  adx_name: Role ${index} ${'with a long name '.repeat(20)}\n  adx_webroleid: ${id}\n`;
  }).join('');

test('every Lense report over a large catalogue has a summary below 50 KB with full counts and the same exit code', async (t) => {
  const site = contosoCatalogue().sites.contoso;
  const names = Array.from({ length: 60 }, (_, index) => `contoso-${index}`);
  const catalogue = { sites: Object.fromEntries(names.map((name) => [name, site])) };
  const { hosted: run, write } = smallPortal(t, { catalogue });
  write('portal/webrole.yml', defaultRoles(40));
  const commands = [
    ['analyze', '--all'],
    ['lense', 'doctor', '--all', '--mirage'],
    ['lense', 'audit', '--all', '--strict'],
    ['lense', 'list', '--site', 'contoso-59'],
  ];
  for (const command of commands)
    await t.test(command.join(' '), async () => {
      const [short, full, text] = await Promise.all([
        run(...command, '--summary', '--json'),
        run(...command, '--json'),
        run(...command, '--summary'),
      ]);
      const [summary, report] = [JSON.parse(short.stdout), JSON.parse(full.stdout)];
      assert.ok(Buffer.byteLength(short.stdout) < LIMIT, `${Buffer.byteLength(short.stdout)} bytes`);
      assert.ok(Buffer.byteLength(text.stdout) < LIMIT);
      assert.deepEqual([short.status, text.status, summary.ok], [full.status, full.status, report.ok]);
      if (command.includes('list')) {
        assert.equal(summary.sites.length + summary.omittedSites, 60);
        assert.ok(summary.sites.some(({ name }) => name === 'contoso-59'));
        return;
      }
      const { sites, omittedSites, findings, omittedFindings } = summary.totals;
      const listed = summary.reports.flatMap(({ findingSummary: found }) => found.errors).length;
      assert.deepEqual([sites, omittedSites + summary.reports.length], [60, 60]);
      assert.equal(omittedFindings, findings - listed);
      if (command.includes('audit')) return;
      const errors = report.reports.reduce((sum, { analysis }) => sum + analysis.counts.error, 0);
      assert.equal(errors, 60 * 40);
      assert.ok(summary.totals.counts.error >= errors);
      assert.ok(listed <= 25);
      assert.match(text.stdout, /^60 sites: \d+ errors/m);
    });
});

test('the summaries of large Mirage reports stay below 50 KB and keep the counts and the exit code', async (t) => {
  const { hosted: run, write } = smallPortal(t);
  write('portal/webrole.yml', defaultRoles(300));
  for (let index = 0; index < 60; index++) {
    const tags = Array.from({ length: 20 }, (_, tag) => `{% invented${index}x${tag} %}`).join('\n');
    write(
      `portal/web-templates/t${index}/T${index}.webtemplate.yml`,
      `adx_name: T${index}\nadx_webtemplateid: ${String(index).padStart(8, '0')}-5555-4555-8555-555555555555\n`,
    );
    write(
      `portal/web-templates/t${index}/T${index}.webtemplate.source.html`,
      `${tags}\n{{ 'x' | filter${index} }}{{ blogs.posts }}\n`,
    );
  }
  write('scenario.json', {
    id: 'contoso',
    requires: Array.from({ length: 400 }, (_, index) => `x-unknown-capability-${index}`),
  });
  const cases = [
    [['liquid-inventory', '--portal', 'portal', '--strict'], 1, 60],
    [['bootstrap-report', '--source', 'portal'], 0, 0],
    [['preflight', '--source', 'portal', '--scenario', 'scenario.json'], 1, 400],
  ];
  for (const [command, status, errors] of cases)
    await t.test(command[0], async () => {
      const [short, full] = await Promise.all([
        run('mirage', ...command, '--summary', '--json'),
        run('mirage', ...command, '--json'),
      ]);
      const { findingSummary: found, ok } = JSON.parse(short.stdout);
      assert.deepEqual([short.status, full.status, ok], [status, status, status === 0], short.stderr);
      assert.ok(Buffer.byteLength(short.stdout) < LIMIT, `${Buffer.byteLength(short.stdout)} bytes`);
      assert.ok(found.counts.error >= errors, JSON.stringify(found.counts));
      assert.equal(found.errors.length + found.omittedErrors, found.counts.error);
      assert.ok(found.errors.length <= 25);
      if (command[0] === 'liquid-inventory') return;
      const severities = JSON.parse(full.stdout).diagnostics.map(({ severity }) => severity);
      const rank = ['error', 'warning', 'hint', 'info'];
      assert.deepEqual(
        severities,
        severities.toSorted((a, b) => Math.min(2, rank.indexOf(a)) - Math.min(2, rank.indexOf(b))),
      );
    });
});
