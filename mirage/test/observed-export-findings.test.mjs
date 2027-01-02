// @test-kind contract: an observed stylesheet or header that the export already decides is reported once, and every value that changes an answer is not
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { preflight } from '../lib/preflight.mjs';
import { observedChanges, observedFindings } from '../lib/observed-export-findings.mjs';
import { observedRedundancies } from '../lib/observed-settings.mjs';
import { PLATFORM_FACTS } from '../lib/platform-facts.mjs';
import { OBSERVED_CHOICES, OBSERVED_KEYS, observedConfig, observedForProfile } from '../lib/project-config.mjs';
import { deepMerge } from '../lib/merge-settings.mjs';
import { ownedClose } from '../testing/owned-fixture.mjs';
import { ABOUT_ID, HOME_ID, createFixture, withoutToolkitEnvironment } from '../../test/fixture.mjs';

const REDUNDANT = 'OBSERVED_VALUE_REDUNDANT';
const pages = [
  { id: 'home', url: '/' },
  { id: 'child', url: '/child/', parentId: 'home' },
];
const bootstrapBelow = (parent) => ({
  url: parent === 'home' ? '/bootstrap.min.css' : '/child/bootstrap.min.css',
  name: 'bootstrap.min.css',
  metadata: { adx_partialurl: 'bootstrap.min.css', adx_parentpageid: parent },
});
const portal = (more = {}) => ({ pages, webFiles: [], settings: {}, snippets: {}, ...more });
/** The findings that follow from the export and its facts: those about a fixed default come first. */
const exportRedundancies = (site, observed, profile) =>
  observedFindings(site, observed, profile).slice(observedRedundancies(observed, site).length);
const settingsOf = (site, observed) => exportRedundancies(site, observedConfig(observed)).map(({ setting }) => setting);

test('bootstrapStylesheet is redundant exactly when every page links the same file without it', () => {
  const stylesheet = (webFiles, value) =>
    settingsOf(portal({ webFiles }), { bootstrapStylesheet: value }).includes('bootstrapStylesheet');
  const [home, child] = ['home', 'child'].map(bootstrapBelow);
  assert.deepEqual(
    [
      [[home], 'web-file'],
      [[home], 'platform'],
      [[], 'platform'],
      [[], 'web-file'],
      // Without the setting only a file below the home page counts, so here `web-file` changes the page below it.
      [[child], 'platform'],
      [[child], 'web-file'],
    ].map(([files, value]) => stylesheet(files, value)),
    [true, false, true, true, true, false],
  );
  const empty = { settings: { 'Site/BootstrapV5Enabled': 'true' }, webFilesWithoutContent: [home] };
  assert.deepEqual(settingsOf(portal(empty), { bootstrapStylesheet: 'platform' }), []);
  assert.deepEqual(settingsOf(portal(empty), { bootstrapStylesheet: 'web-file' }), ['bootstrapStylesheet']);
});

test('an observed header is redundant when a site setting or a default decides it', () => {
  const site = portal({ settings: { 'HTTP/Access-Control-Allow-Origin': 'https://reports.example.invalid' } });
  const headers = { 'access-control-allow-origin': 'https://reports.example.invalid', 'x-edge': 'west' };
  assert.deepEqual(settingsOf(portal(), { headers: { page: headers, webFile: headers, webApi: headers } }), []);
  assert.deepEqual(settingsOf(site, { headers: { page: headers, webFile: headers, webApi: headers } }), [
    'headers.page.access-control-allow-origin',
    'headers.webFile.access-control-allow-origin',
    'headers.webApi.access-control-allow-origin',
  ]);
  // Another value is not sent on a page or a web file, and is sent on a Web API answer.
  const other = { 'access-control-allow-origin': 'https://other.example.invalid' };
  assert.deepEqual(settingsOf(site, { headers: { page: other, webApi: other } }), [
    'headers.page.access-control-allow-origin',
  ]);
  const [frame] = exportRedundancies(portal(), observedConfig({ headers: { page: { 'x-frame-options': 'DENY' } } }));
  assert.match(frame.message, /x-frame-options "DENY" changes nothing: .* x-frame-options "SAMEORIGIN"/);
});

test('a value that replaces another one of a shared layer is not reported', () => {
  const { observed } = deepMerge(
    { observed: { bootstrapStylesheet: 'web-file' } },
    { observed: { bootstrapStylesheet: 'platform' } },
  );
  assert.deepEqual(exportRedundancies(portal(), observed), []);
  assert.deepEqual(exportRedundancies(null, observed), []);
});

// @test-kind contract: a report can judge a variable-backed setting only after the runtime reads it
test('bound header and scrolling settings cannot prove an observation redundant offline', () => {
  const grid = 'Grid/MobileView/EnableHorizontalScroll';
  const header = 'HTTP/X-Edge';
  const site = portal({
    settings: { [grid]: 'true', [header]: 'stale' },
    settingEnvironmentVariables: { [grid]: 'x_scroll', [header]: 'x_edge' },
  });
  const observed = {
    pageControlListMobileView: 'fold',
    headers: { page: { 'x-edge': 'west', 'x-frame-options': 'DENY' } },
  };
  const independent = ['headers.page.x-frame-options'];
  assert.deepEqual(settingsOf(site, observed), independent);
  const bound = { ...site, settings: { [grid]: 'false', [header]: 'west' }, secretSettingNames: [] };
  assert.deepEqual(settingsOf(bound, observed), ['headers.page.x-edge', ...independent, 'pageControlListMobileView']);
  assert.deepEqual(settingsOf({ ...bound, secretSettingNames: [grid, header] }, observed), independent);
});

test('preflight and a runtime report a redundant value of each kind once, and keep a value that is needed', async (t) => {
  withoutToolkitEnvironment(t);
  const site = createFixture();
  t.after(() => site.cleanup());
  const write = (name, text) => fs.writeFileSync(path.join(site.dir, name), text);
  write('web-files/bootstrap.min.css', 'body { margin: 0 }');
  const describe = (parent) =>
    write(
      'web-files/bootstrap.min.css.webfile.yml',
      `adx_name: bootstrap.min.css\nadx_partialurl: bootstrap.min.css\nadx_parentpageid: ${parent}\nfilename: bootstrap.min.css\nmimetype: text/css\n`,
    );
  describe(HOME_ID);
  const defaults = {
    gridDisableSorting: 'honoured',
    odataGlobalGrantParentPaths: 'unbound',
    webApiRequestBody: 'strict',
    bootstrapStylesheet: 'web-file',
    headers: { page: { 'x-frame-options': 'SAMEORIGIN' } },
  };
  const needed = {
    gridDisableSorting: 'ignored',
    odataGlobalGrantParentPaths: 'nested-lookup-error',
    webApiRequestBody: 'portal-classic',
    bootstrapStylesheet: 'platform',
    headers: { page: { 'x-edge': 'west' } },
  };
  const names = [
    'bootstrapStylesheet',
    'gridDisableSorting',
    'headers.page.x-frame-options',
    'odataGlobalGrantParentPaths',
    'webApiRequestBody',
  ];
  const reported = (diagnostics) =>
    diagnostics
      .filter(({ code }) => code === REDUNDANT)
      .map(({ setting }) => setting)
      .sort();
  const checked = async (observed) => reported((await preflight({ sourceDir: site.dir, observed })).diagnostics);
  assert.deepEqual(await checked(defaults), names);
  assert.deepEqual(await checked(needed), []);
  const app = ownedClose(t, await createSimulator({ sourceDir: site.dir, watch: false, observed: defaults }));
  const listed = async () => reported((await (await fetch(`${app.url}/_sim/api/diagnostics`)).json()).diagnostics);
  assert.deepEqual(await listed(), names);
  // The file moves below another page: the home page then has none, so the setting is needed for that page.
  describe(ABOUT_ID);
  await app.reload();
  assert.deepEqual(
    await listed(),
    names.filter((name) => name !== 'bootstrapStylesheet'),
  );
});

const UNUSED = 'OBSERVED_VALUE_NOT_USED';
const grants = [{ webRoleId: '11111111-1111-4111-8111-111111111111', privilege: 'prvReadx_item', state: 'missing' }];

test('a horizontal scrolling site setting overrides a mobile layout observation across profiles', () => {
  const site = portal({ settings: { 'Grid/MobileView/EnableHorizontalScroll': 'true' } });
  const observed = { pageControlListMobileView: 'fold' };
  assert.deepEqual(settingsOf(site, observed), ['pageControlListMobileView']);
  assert.deepEqual(observedChanges({}, observed, site), []);
  assert.deepEqual(observedChanges({}, observed, portal()), ['pageControlListMobileView']);
});

// @test-kind contract: a profile switch needs no restart when the export forces the keyword search page
test('a change of searchPage matters only when the export leaves the page open', () => {
  const keyword = { searchPage: 'keyword' };
  const summary = { searchPage: 'summary' };
  for (const dataModel of ['standard', 'enhanced']) {
    const site = portal({ dataModel, format: dataModel, settings: { 'Search/EnableGenerativeAI': 'false' } });
    assert.deepEqual(observedChanges(null, summary, site), []);
    assert.deepEqual(observedChanges(summary, null, site), []);
    assert.deepEqual(observedChanges(keyword, summary, site), []);
    assert.deepEqual(observedChanges(summary, keyword, site), []);
    site.settings['Search/EnableGenerativeAI'] = 'true';
    assert.deepEqual(observedChanges(keyword, summary, site), ['searchPage']);
  }
});

test('every setting that needs a platform fact is reported under the other value of the fact only', () => {
  const values = { enhancedReadGrants: grants, recordFilterDelaySeconds: 60, pageControlListMobileView: 'fold' };
  const gated = Object.values(PLATFORM_FACTS).flatMap(({ onlyWith = {} }) => Object.keys(onlyWith));
  assert.deepEqual(gated.sort(), Object.keys(values).sort(), 'a new row of the table needs a value here');
  for (const [fact, { onlyWith = {}, settings, values: known }] of Object.entries(PLATFORM_FACTS))
    for (const [setting, needs] of Object.entries(onlyWith)) {
      const bootstrap = fact === 'bootstrapVersion';
      const keys = bootstrap ? Object.keys(OBSERVED_CHOICES) : OBSERVED_KEYS;
      assert.ok(keys.includes(setting) && settings.includes(setting) && known.includes(needs), setting);
      const found = (enabled) => {
        const website = { adx_enhancedauthorization: enabled ? 3 : 0 };
        const settings = { 'Site/BootstrapV5Enabled': !enabled };
        return exportRedundancies(
          portal(bootstrap ? { settings } : { website }),
          observedConfig({ [setting]: values[setting] }),
        );
      };
      assert.deepEqual(found(true), []);
      const [finding, ...others] = found(false);
      assert.deepEqual(others, []);
      assert.deepEqual(
        [finding.code, finding.setting, finding.fact.name, finding.fact.needs],
        [UNUSED, setting, fact, needs],
      );
      const other = bootstrap ? 5 : 'standard';
      assert.match(finding.message, new RegExp(`^observed\\.${setting} has no effect in this run: .*${fact} ${other}`));
      assert.doesNotMatch(finding.message, /delete|remove/i);
    }
  assert.deepEqual(exportRedundancies(portal(), observedConfig({ recordFilterDelaySeconds: 0 })), []);
});

test('the finding names the place of the value, the active profile and where the fact comes from', () => {
  const deploymentProfiles = { profiles: { dev: {}, test: {} } };
  const site = (source) =>
    portal({ website: {}, platformFacts: { authorizationModel: { value: 'standard', source } } });
  const message = (observed, source) => {
    const values = observedForProfile(observedConfig(observed), deploymentProfiles, 'dev');
    const [finding] = exportRedundancies(site(source), values, 'dev');
    assert.equal(finding.profile, 'dev');
    return finding.message;
  };
  const delay = { recordFilterDelaySeconds: 60 };
  assert.match(
    message({ profiles: { dev: delay } }, 'configured'),
    /^observed\.profiles\.dev\.recordFilterDelaySeconds has no effect with deployment profile dev: .*the configuration declares it/,
  );
  assert.match(
    message({ ...delay, profiles: { test: {} } }, 'default'),
    /^observed\.recordFilterDelaySeconds has no effect with deployment profile dev: .*neither the export nor/,
  );
});

test('preflight and a runtime report a value without effect under the authorization model of the site', async (t) => {
  withoutToolkitEnvironment(t);
  const site = createFixture();
  t.after(() => site.cleanup());
  const options = { sourceDir: site.dir, observed: { enhancedReadGrants: grants, recordFilterDelaySeconds: 60 } };
  const reported = (diagnostics) =>
    diagnostics
      .filter(({ code }) => code === UNUSED)
      .map(({ setting }) => setting)
      .sort();
  assert.deepEqual(reported((await preflight(options)).diagnostics), [
    'enhancedReadGrants',
    'recordFilterDelaySeconds',
  ]);
  assert.deepEqual(reported((await preflight({ ...options, authorizationModel: 'enhanced' })).diagnostics), []);
  const app = ownedClose(t, await createSimulator({ ...options, watch: false }));
  const { diagnostics } = await (await fetch(`${app.url}/_sim/api/diagnostics`)).json();
  assert.deepEqual(reported(diagnostics), ['enhancedReadGrants', 'recordFilterDelaySeconds']);
});
