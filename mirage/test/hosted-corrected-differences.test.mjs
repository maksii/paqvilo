// @test-kind contract: compare-hosted counts a difference as corrected only for a correction that is applied and gives the hosted value, and capture-configuration names an unproved organisation (mirage/docs/hosted-comparison.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { hostedSite, recordId } from './support/hosted-site.mjs';

const EXPORTED = 'Exported banner';
const HOSTED = 'Hosted banner';

/** The site with one snippet that differs, and one correction of it. */
function bannerSite(t, entry, mirage = {}) {
  const site = hostedSite(t, {
    records: [['contentsnippet', recordId(1), 'Orders/Banner', { value: HOSTED }]],
    mirage: { corrections: 'corrections.yml', ...mirage },
  });
  site.write(
    'portal/content-snippets/banner.contentsnippet.yml',
    `adx_contentsnippetid: ${recordId(1)}\nadx_name: Orders/Banner\nadx_value: ${EXPORTED}\n`,
  );
  site.write('corrections.yml', {
    corrections: [
      {
        id: 'banner',
        purpose: 'matches-live',
        evidence: 'the hosted site',
        reason: 'The banner was changed there.',
        target: { contentsnippet: 'Orders/Banner' },
        field: 'value',
        expect: EXPORTED,
        set: HOSTED,
        ...entry,
      },
    ],
  });
  return site;
}

const bannerOf = ({ comparison }) => comparison.findings.find(({ key }) => key === 'Orders/Banner');

test('an applied correction that gives the hosted value marks the difference as corrected', async (t) => {
  const site = bannerSite(t, {});
  await site.capture();
  const result = await site.compare('--draft', 'draft.yml', '--fail-on', 'warning');
  assert.equal(result.status, 0, result.stdout);
  assert.equal(result.comparison.counts.corrected, 1);
  assert.deepEqual([bannerOf(result).severity, bannerOf(result).correction], ['info', 'banner']);
  assert.ok(!fs.readFileSync(site.file('draft.yml'), 'utf8').includes(HOSTED));
});

const TWO_PROFILES = {
  deploymentProfiles: {
    default: 'dev',
    profiles: {
      dev: { pages: { source: 'deployment-profiles/dev.yml' } },
      test: { pages: { source: 'deployment-profiles/dev.yml' } },
    },
  },
};
for (const [name, { entry, mirage, unrepaired }] of Object.entries({
  'whose expected value is not in the source': {
    entry: { expect: 'A text of long ago' },
    unrepaired: { id: 'banner', status: 'source-changed' },
  },
  'that gives another value': { entry: { set: 'A third banner' }, unrepaired: { id: 'banner', status: 'applied' } },
  'of another profile': { entry: { profiles: ['test'] }, mirage: TWO_PROFILES },
  'of another record': { entry: { target: { contentsnippet: 'Orders/Missing' } } },
}))
  test(`a correction ${name} leaves the difference open and in the draft`, async (t) => {
    const site = bannerSite(t, entry, mirage);
    await site.capture();
    const result = await site.compare('--draft', 'draft.yml', '--fail-on', 'warning');
    assert.equal(result.status, 1, 'the difference still counts');
    assert.equal(result.comparison.counts.corrected, 0);
    const finding = bannerOf(result);
    assert.deepEqual([finding.severity, finding.correction], ['warning', undefined]);
    assert.deepEqual(finding.unrepaired, unrepaired);
    assert.match(fs.readFileSync(site.file('draft.yml'), 'utf8'), /Hosted banner/);
  });

test('a drafted change of a list that opens its records states that it changes access', async (t) => {
  const site = hostedSite(t, {
    records: [['list', recordId(7), 'Orders list', { odata_enabled: true, pagesize: 50 }]],
  });
  site.write(
    'portal/lists/Orders.list.yml',
    `adx_entitylistid: ${recordId(7)}\nadx_name: Orders list\nadx_odata_enabled: true\nadx_pagesize: 10\nadx_entityname: x_order\n`,
  );
  site.write('portal/deployment-profiles/dev.yml', {
    adx_entitylist: [{ adx_entitylistid: recordId(7), adx_pagesize: 20 }],
  });
  await site.capture();
  const { stdout } = await site.compare('--draft', 'draft.yml');
  assert.match(fs.readFileSync(site.file('draft.yml'), 'utf8'), /changesAccess: true/, stdout);
  const catalogue = JSON.parse(fs.readFileSync(site.file('paqvilo.config.yml'), 'utf8'));
  catalogue.sites.contoso.mirage.corrections = 'draft.yml';
  site.write('paqvilo.config.yml', catalogue);
  const checked = await site.hosted('mirage', 'corrections', '--check');
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
});

test('a website without an address is named, because nothing shows whose organisation it is', async (t) => {
  const { notices } = await hostedSite(t).capture();
  assert.match(notices.join('\n'), /states no address/);
  assert.deepEqual((await hostedSite(t, { domain: 'dev.example.test' }).capture()).notices, []);
});

// @test-kind security: a capture that can be of real data is not stored
test('a website without an address is not captured for a site that has an environment with real data', async (t) => {
  const environments = {
    dev: 'https://dev.example.test',
    live: { url: 'https://live.example.test', caution: true },
  };
  const site = hostedSite(t, { environments });
  await assert.rejects(site.capture(), { code: 'caution_environment' });
  assert.equal(fs.existsSync(site.file('.paqvilo/hosted-configuration/contoso/dev.json')), false);
  const named = await hostedSite(t, { environments, domain: 'dev.example.test' }).capture();
  assert.ok(fs.existsSync(named.file));
});
