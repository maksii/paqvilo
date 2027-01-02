// @test-kind contract: compare-hosted checks each correction that claims to match the hosted site by the field that it names, also where the export and the hosted site are equal (mirage/docs/hosted-comparison.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { COMPARISON_CODES } from '../compare-hosted.mjs';
import { hostedSite, recordId } from './support/hosted-site.mjs';

const BANNER = { contentsnippet: 'Orders/Banner' };
const correction = (entry) => ({
  id: 'entry',
  purpose: 'matches-live',
  evidence: 'the hosted site',
  reason: 'An invented reason.',
  ...entry,
});

/** A site with a snippet, a template, a setting and a role on both sides, equal but for what `hosted` says. */
function site(t, corrections, { hosted = {}, mirage = {}, variables } = {}) {
  const values = { banner: 'A', source: 'one\ntwo\n', fields: 'x_name,x_total', ...hosted };
  const made = hostedSite(t, {
    variables,
    records: [
      ['contentsnippet', recordId(1), 'Orders/Banner', { value: values.banner }],
      ['webtemplate', recordId(2), 'Orders', { source: values.source }],
      ['sitesetting', recordId(3), 'Webapi/x_order/fields', { value: values.fields }],
    ],
    mirage: { corrections: 'corrections.yml', ...mirage },
  });
  made.write(
    'portal/content-snippets/banner.contentsnippet.yml',
    `adx_contentsnippetid: ${recordId(1)}\nadx_name: Orders/Banner\nadx_value: A\n`,
  );
  made.write(
    'portal/web-templates/orders/Orders.webtemplate.yml',
    `adx_webtemplateid: ${recordId(2)}\nadx_name: Orders\n`,
  );
  made.write('portal/web-templates/orders/Orders.webtemplate.source.html', 'one\ntwo\n');
  made.write('portal/sitesetting.yml', [
    { adx_sitesettingid: recordId(3), adx_name: 'Webapi/x_order/fields', adx_value: 'x_name,x_total' },
  ]);
  made.write('corrections.yml', { corrections: corrections.map(correction) });
  return made;
}
const outcomes = ({ comparison }) => Object.fromEntries(comparison.corrections.map(({ id, outcome }) => [id, outcome]));
const toB = { id: 'banner', target: BANNER, field: 'value', expect: 'A', set: 'B' };

test('a correction of a value that is equal on both sides contradicts the hosted site', async (t) => {
  const made = site(t, [toB]);
  await made.capture();
  const result = await made.compare('--fail-on', 'warning');
  assert.equal(result.comparison.counts.differs, 0, 'the profile and the hosted site are equal');
  assert.deepEqual(outcomes(result), { banner: 'contradicted' });
  const [finding] = result.comparison.findings.filter(({ kind }) => kind === 'correction');
  assert.deepEqual(
    [finding.code, finding.severity, finding.key],
    ['HOSTED_CORRECTION_CONTRADICTED', 'warning', 'banner'],
  );
  assert.equal(result.status, 1, result.stdout);
  const text = await made.hosted('mirage', 'compare-hosted', '--env', 'dev');
  assert.match(text.stdout, /contradicted {2}correction banner \(contentsnippet Orders\/Banner, value\)/);
  assert.match(text.stdout, /claim to match the hosted site: 0 confirmed, 1 contradicted/);
});

test('--fail-on-rule fails for exactly the findings with its code', async (t) => {
  const RULE = ['--fail-on-rule', 'HOSTED_CORRECTION_CONTRADICTED'];
  const made = site(t, [toB]);
  const uncaptured = await made.compare('--fail-on', 'none', ...RULE);
  assert.equal(uncaptured.status, 1, 'nothing was compared, so nobody looked');
  await made.capture();
  assert.equal((await made.compare()).status, 0, 'the default exit code stays');
  for (const severity of [[], ['--fail-on', 'none'], ['--fail-on', 'error']]) {
    const { status, comparison, ...rest } = await made.compare(...severity, ...RULE);
    assert.equal(status, 1, severity.join(' '));
    assert.equal(comparison.findings.length, 1);
    assert.deepEqual(JSON.parse(rest.stdout).failOnRules, { HOSTED_CORRECTION_CONTRADICTED: 1 });
  }
  const text = await made.hosted('mirage', 'compare-hosted', '--env', 'dev', ...RULE);
  assert.match(text.stdout, /^Findings with a code of --fail-on-rule: HOSTED_CORRECTION_CONTRADICTED 1\.$/m);
  const refused = await made.hosted('mirage', 'compare-hosted', '--env', 'dev', '--fail-on-rule', 'HOSTED_CORRECTION');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /--fail-on-rule HOSTED_CORRECTION is no finding of this command/);

  const other = site(t, [toB], { hosted: { banner: 'B', fields: 'x_name' } });
  await other.capture();
  const unrelated = await other.compare(...RULE);
  assert.deepEqual(outcomes(unrelated), { banner: 'confirmed' });
  const open = unrelated.comparison.findings.filter(({ severity }) => severity === 'warning');
  assert.deepEqual(
    open.map(({ code }) => code),
    ['HOSTED_VALUE_DIFFERS'],
  );
  assert.equal(unrelated.status, 0);
  assert.equal((await other.compare('--fail-on', 'warning', ...RULE)).status, 1, '--fail-on still counts');
});

test('--fail-on-rule knows every documented finding', () => {
  const docs = fs.readFileSync(new URL('../docs/hosted-comparison.md', import.meta.url), 'utf8');
  const documented = [...docs.matchAll(/^\| `(HOSTED_\w+)`/gm)].map(([, code]) => code);
  assert.deepEqual(documented.toSorted(), COMPARISON_CODES.toSorted());
});

test('each change is checked by what it claims, and an entry with another purpose is not', async (t) => {
  const fields = { target: { sitesetting: 'Webapi/x_order/fields' }, field: 'value', changesAccess: true };
  const template = { target: { webtemplate: 'Orders' }, field: 'source' };
  const made = site(
    t,
    [
      { ...toB, purpose: 'local-only', evidence: undefined, id: 'own' },
      { ...fields, id: 'less', exclude: ['x_total'] },
      { ...template, id: 'line', replace: [{ find: 'two', with: 'three' }] },
      { id: 'off', target: { webpage: 'Home' }, active: false, changesAccess: true },
    ],
    { hosted: { fields: 'x_name', source: 'zero\none\nthree\n' } },
  );
  await made.capture();
  assert.deepEqual(outcomes(await made.compare()), { less: 'confirmed', line: 'confirmed', off: 'contradicted' });

  const other = site(t, [
    { ...fields, id: 'more', include: ['x_note'] },
    { ...template, id: 'line', replace: [{ find: 'two', with: 'three' }] },
  ]);
  await other.capture();
  assert.deepEqual(outcomes(await other.compare()), { more: 'contradicted', line: 'contradicted' });
});

test('a value that the capture lacks is not confirmed by other fields of the record', async (t) => {
  const made = site(t, [
    { id: 'line', target: { webtemplate: 'Orders' }, field: 'source', replace: [{ find: 'two', with: 'three' }] },
    { id: 'title', target: { webpage: 'Home' }, field: 'title', expect: 'Home', set: 'Start' },
    { ...toB, expect: 'of long ago' },
  ]);
  const { file } = await made.capture();
  const capture = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete capture.records.webtemplate[0].values.source;
  delete capture.records.webpage[0].values.title;
  fs.writeFileSync(file, JSON.stringify(capture));
  const first = await made.compare('--fail-on', 'warning');
  assert.deepEqual(outcomes(first), { line: 'not-captured', title: 'not-captured', banner: 'not-applied' });
  assert.equal(first.status, 0, first.stdout);

  capture.records.contentsnippet = [];
  capture.completeKinds = capture.completeKinds.filter((kind) => kind !== 'contentsnippet');
  capture.records.webtemplate = undefined;
  capture.notReadable.webtemplate = 'the person may not read it';
  fs.writeFileSync(file, JSON.stringify(capture));
  made.write('corrections.yml', {
    corrections: [
      correction(toB),
      correction({
        id: 'line',
        target: { webtemplate: 'Orders' },
        field: 'source',
        replace: [{ find: 'two', with: 'three' }],
      }),
    ],
  });
  assert.deepEqual(outcomes(await made.compare()), { banner: 'not-readable', line: 'not-readable' });
});

test('a correction of a variable is checked against its hosted value', async (t) => {
  const variables = [
    { name: 'x_Mode', hosted: 'true' },
    { name: 'x_Hint', hosted: 'true' },
  ];
  const set = (id, name, value) => ({ id, target: { environmentVariable: name }, expect: null, set: value });
  const made = site(t, [set('mode', 'x_Mode', 'true'), set('hint', 'x_Hint', 'false')], { variables });
  await made.capture();
  assert.deepEqual(outcomes(await made.compare()), { mode: 'confirmed', hint: 'contradicted' });
});

test('a profile that only the export has keeps the corrections that name it', async (t) => {
  const made = site(t, [{ ...toB, profiles: ['dev'] }], {
    hosted: { banner: 'B' },
    mirage: { deploymentProfiles: undefined },
  });
  made.write('portal/deployment-profiles/dev.deployment.yml', {});
  const catalogue = JSON.parse(fs.readFileSync(made.file('paqvilo.config.yml'), 'utf8'));
  catalogue.sites.contoso.environments = { dev: { url: 'https://dev.example.test', deploymentProfile: 'dev' } };
  made.write('paqvilo.config.yml', catalogue);
  await made.capture();
  const { comparison } = await made.compare();
  assert.equal(comparison.profile, 'exported:dev');
  assert.deepEqual([comparison.counts.corrected, comparison.counts.open], [1, 0]);
  assert.deepEqual(outcomes({ comparison }), { banner: 'confirmed' });
});
