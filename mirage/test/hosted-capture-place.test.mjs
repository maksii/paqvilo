// @test-kind security: a capture reads nothing of a website that can be one with real data, and one of another site, environment, address or website is never compared (mirage/docs/hosted-comparison.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { hostedSite, recordId } from './support/hosted-site.mjs';

const STORES = ['.paqvilo/hosted-configuration/contoso', '.paqvilo/hosted-data/contoso'];
const LIVE = { url: 'https://live.example.test', caution: true };
const DEV = 'https://dev.example.test';
const WEBSITE = '11111111-1111-4111-8111-111111111111';
const OTHER_WEBSITE = recordId(900);
const TABLES = {
  x_region: {
    set: 'x_regions',
    id: 'x_regionid',
    name: 'x_name',
    columns: { x_name: 'String' },
    rows: [{ x_regionid: recordId(50), x_name: 'North' }],
  },
};
const MIRAGE = {
  hostedData: { regions: { file: 'data/regions.json', tables: { x_region: { columns: ['x_name'] } } } },
};
const siteOf = (t, options) =>
  hostedSite(t, {
    data: TABLES,
    mirage: MIRAGE,
    records: [['sitesetting', recordId(1), 'Orders/Mode', { value: 'true' }]],
    ...options,
  });
const TAKES = { 'capture-configuration': 'capture', 'capture-data': 'captureData' };
const COMPARISONS = { 'capture-configuration': 'compare-hosted', 'capture-data': 'compare-data' };

for (const [command, take] of Object.entries(TAKES))
  for (const [name, domain] of [
    ['with the address of real data', 'live.example.test'],
    ['with an address that no environment has', 'contoso.example'],
    ['without an address', undefined],
  ])
    test(`${command} reads nothing but the website of a site ${name}`, async (t) => {
      const site = siteOf(t, { domain, environments: { dev: DEV, live: LIVE } });
      await assert.rejects(site[take](), { code: 'caution_environment', message: /contoso\/live/ });
      assert.deepEqual([...new Set(site.requests.map(({ url }) => url.pathname.replace(/\(.*/, '')))].toSorted(), [
        '/api/data/v9.2/adx_websites',
        '/api/data/v9.2/powerpagesites',
      ]);
      for (const folder of STORES) assert.equal(fs.existsSync(site.file(folder)), false);
    });

test('a website with an unknown address is captured with a note where no environment has real data', async (t) => {
  const { notices } = await siteOf(t, { domain: 'contoso.example' }).capture();
  assert.match(notices.join('\n'), /address is contoso\.example, and contoso\/dev names dev\.example\.test/);
  const named = siteOf(t, { domain: 'dev.example.test', environments: { dev: DEV, live: LIVE } });
  assert.deepEqual((await named.capture()).notices, []);
});

test('a site with a second address is captured once its environment has the primary one, which the refusal names', async (t) => {
  const site = siteOf(t, { domain: 'orders.contoso.example', environments: { dev: DEV, live: LIVE } });
  // An export without the ID of its website.
  site.write('portal/website.yml', 'adx_name: Contoso\n');
  for (const take of Object.values(TAKES))
    await assert.rejects(site[take]({ website: WEBSITE }), {
      code: 'caution_environment',
      message:
        /also answers at dev\.example\.test, set environments\.dev\.url to https:\/\/orders\.contoso\.example: .* If not, name the organisation/,
    });
  withCatalogue(site, ({ environments }) => (environments.dev = 'https://orders.contoso.example'));
  for (const [command, take] of Object.entries(TAKES)) {
    assert.deepEqual((await site[take]({ website: WEBSITE })).notices, []);
    assert.equal(await refusal(site, COMPARISONS[command]), null);
  }
});

/** The code and the message with which a command refuses, or null. */
async function refusal(site, command, env = 'dev') {
  const { stdout } = await site.hosted('mirage', command, '--env', env, '--json');
  return JSON.parse(stdout).error ?? null;
}

/** Changes the catalogue of the site. */
function withCatalogue(site, change) {
  const catalogue = JSON.parse(fs.readFileSync(site.file('paqvilo.config.yml'), 'utf8'));
  change(catalogue.sites.contoso);
  site.write('paqvilo.config.yml', catalogue);
}

for (const [command, take] of Object.entries(TAKES)) {
  const comparison = COMPARISONS[command];
  test(`${comparison} refuses a capture of another address, website, environment or site`, async (t) => {
    const site = siteOf(t);
    const { file } = await site[take]();
    assert.equal(await refusal(site, comparison), null);

    withCatalogue(site, ({ environments }) => (environments.dev = 'https://moved.example.test'));
    const moved = await refusal(site, comparison);
    assert.equal(moved.code, 'unusable_capture');
    assert.match(
      moved.message,
      /at https:\/\/dev\.example\.test, not of contoso\/dev at https:\/\/moved\.example\.test/,
    );
    assert.ok(moved.message.endsWith(`Take it again with ${command}.`), moved.message);
    withCatalogue(site, ({ environments }) => (environments.dev = DEV));

    const website = fs.readFileSync(site.file('portal/website.yml'), 'utf8');
    site.write('portal/website.yml', `adx_name: Fabrikam\nadx_websiteid: ${OTHER_WEBSITE}\n`);
    const other = await refusal(site, comparison);
    assert.equal(other.code, 'unusable_capture');
    assert.match(other.message, new RegExp(`neither that of the export \\(${OTHER_WEBSITE}\\)`));
    site.write('portal/website.yml', website);

    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    // Where letter case does not count, the environments Dev and dev share a file.
    for (const change of [{ environment: 'Dev' }, { site: 'fabrikam' }]) {
      fs.writeFileSync(file, JSON.stringify({ ...stored, ...change }));
      assert.equal((await refusal(site, comparison)).code, 'unusable_capture', JSON.stringify(change));
    }
    fs.writeFileSync(file, JSON.stringify(stored));
    assert.equal(await refusal(site, comparison), null);
  });
}

test('doctor does not count the differences of a capture of another address', async (t) => {
  const site = siteOf(t);
  await site.capture();
  withCatalogue(site, ({ environments }) => (environments.dev = 'https://moved.example.test'));
  const { stdout } = await site.hosted('lense', 'doctor', '--mirage');
  assert.match(stdout, /not of contoso\/dev at https:\/\/moved\.example\.test/);
  assert.doesNotMatch(stdout, /dev captured/);
});

test('--website names another website only when it has the address of the environment', async (t) => {
  const own = siteOf(t, { domain: 'dev.example.test', website: OTHER_WEBSITE });
  await own.capture({ website: OTHER_WEBSITE });
  assert.equal(await refusal(own, 'compare-hosted'), null);

  const foreign = siteOf(t, { domain: 'contoso.example', website: OTHER_WEBSITE });
  await assert.rejects(foreign.capture({ website: OTHER_WEBSITE }), {
    code: 'unusable_capture',
    message: /no comparison could use it/,
  });
  assert.ok(!foreign.requests.some(({ url }) => url.pathname.endsWith('/powerpagecomponents')));
  assert.equal(fs.existsSync(foreign.file(STORES[0])), false);
});
