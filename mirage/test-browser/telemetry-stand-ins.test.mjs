// @test-kind contract: the telemetry stand-in of localResources gives each published loader the script it expects, which sends nothing (mirage/docs/platform-resources.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { profileFixture } from '../test/fixtures/deployment-profiles.mjs';
import { sharedBrowser } from './shared-browser.mjs';

// One browser for the file; every test gets a context of its own.
const browser = sharedBrowser({ headless: true });

const { loaders } = JSON.parse(
  await fs.readFile(new URL('fixtures/application-insights-loaders.json', import.meta.url), 'utf8'),
);
const loader = (version) => loaders.find((entry) => entry.version === version).html;
/** The loader with more options, given before its own `cfg`. */
const withOptions = (version, options) => loader(version).replace(/^(\s*)cfg: \{/m, `$1${options},\n$1cfg: {`);
// The callback gets the instance that the page uses, once the SDK is there and before anything else runs.
const onInit = `onInit: function (sdk) {
  sdk.addTelemetryInitializer(function () { return false; });
  sdk.config.customHeaders = [];
  sdk.context.application.ver = '1.0';
  window.initialized = [sdk === window[window.appInsightsSDK || 'appInsights'], sdk.core.isInitialized(), sdk.config.connectionString || sdk.config.instrumentationKey];
}`;

/** One page per name, each with the markup of `pages` in its head; all share one runtime and one browser. */
async function openPages(t, pages, lead = '') {
  const fixture = await profileFixture(t);
  const cases = Object.entries(pages).map(([name, html]) => `{% when '${name}' %}{% raw %}${html}{% endraw %}`);
  await fs.writeFile(
    path.join(fixture.sourceDir, 'web-templates/Main.webtemplate.source.html'),
    `${lead}<html><head>{% case request.params['page'] %}${cases.join('')}{% endcase %}</head><body><h1>Contoso</h1></body></html>`,
  );
  const app = await createSimulator({
    sourceDir: fixture.sourceDir,
    projectRoot: fixture.root,
    stateFile: path.join(fixture.root, 'state.json'),
    port: 0,
    watch: false,
    contentPolicyDefaults: { confinePortalPages: true },
    localResources: [{ standIn: 'telemetry' }],
  });
  fixture.onCleanup(() => app.close());
  const opened = await Promise.all(
    Object.keys(pages).map(async (name) => {
      const page = await browser.page(t);
      const problems = [];
      await page.route('**/*', (route) => {
        const url = new URL(route.request().url());
        if (url.hostname === '127.0.0.1') return route.continue();
        problems.push(`request ${url.href}`);
        return route.abort();
      });
      page.on('pageerror', (error) => problems.push(`page error ${error}`));
      page.on('console', (message) => {
        if (['error', 'warning'].includes(message.type())) problems.push(`console ${message.text()}`);
      });
      await page.goto(`${app.url}/?page=${name}`);
      return [name, { page, problems }];
    }),
  );
  // A loader checks its SDK 500 ms after the script has loaded, and then reports the failure.
  const checked = () => {
    const { loadEventEnd } = performance.getEntriesByType('navigation')[0];
    return loadEventEnd > 0 && performance.now() - loadEventEnd >= 2000;
  };
  await Promise.all(opened.map(([, { page }]) => page.waitForFunction(checked)));
  return Object.fromEntries(opened);
}

test('every published Application Insights loader finds its SDK and reports nothing', async (t) => {
  const pages = await openPages(t, Object.fromEntries(loaders.map(({ version, html }) => [version, html])));
  for (const [version, { page, problems }] of Object.entries(pages)) {
    await t.test(`loader version ${version}`, async () => {
      assert.deepEqual(problems, []);
      const state = await page.evaluate(() => {
        const sdk = globalThis.appInsights;
        for (const name of ['trackEvent', 'trackPageView', 'trackException', 'trackTrace', 'trackMetric'])
          sdk[name]({ name: 'later' });
        sdk.setAuthenticatedUserContext('someone');
        sdk.clearAuthenticatedUserContext();
        globalThis.onerror?.('Contoso', '/', 1, 1, new Error('Contoso'));
        return { initialized: sdk.core.isInitialized(), queued: sdk.queue?.length ?? 0 };
      });
      assert.deepEqual(state, { initialized: true, queued: 0 });
      assert.deepEqual(problems, []);
    });
  }
});

test('a telemetry loader stays local when the page writes markup before the doctype', async (t) => {
  const { search } = await openPages(t, { search: loader('5') }, '<div id="results"></div><!DOCTYPE html>');
  assert.deepEqual(search.problems, []);
  assert.equal(await search.page.evaluate(() => globalThis.appInsights.core.isInitialized()), true);
});

test('the loader options keep their effect: instance name, onInit, load delay, integrity check and script policy', async (t) => {
  const enforced = `<meta http-equiv="Content-Security-Policy" content="require-trusted-types-for 'script'">`;
  const cases = {};
  for (const version of ['5', '6', '7', '8', '10'])
    cases[`named-${version}`] = withOptions(version, `name: 'contosoInsights', ${onInit}`);
  for (const version of ['8', '10']) {
    cases[`integrity-${version}`] = withOptions(version, `sri: true, ${onInit}`);
    cases[`integrity-xhr-${version}`] = withOptions(version, `sri: true, useXhr: 1, ${onInit}`);
    cases[`in-head-${version}`] = withOptions(version, `ld: -1, ${onInit}`);
  }
  cases['policy-10'] = withOptions('10', `pl: true, ${onInit}`);
  cases['enforced-policy-10'] = enforced + withOptions('10', `pl: true, ${onInit}`);
  // Only the loader's own policy, or the one that the browser asks for plain strings, may create a script address.
  const only = (name) => enforced.replace(`'script'`, `'script'; trusted-types ${name}`);
  cases['named-policy-10'] = only('aiPolicy') + withOptions('10', `pl: true, sri: true, ${onInit}`);
  cases['default-policy-8'] = `${only('default')}<script>trustedTypes.createPolicy('default', {
  createScriptURL: (url) => (new URL(url).host === 'js.monitor.azure.com' ? url : null) });</script>${withOptions('8', onInit)}`;
  const pages = await openPages(t, cases);
  for (const [name, { page, problems }] of Object.entries(pages))
    await t.test(name, async () => {
      assert.deepEqual(problems, []);
      const state = await page.evaluate(() => {
        globalThis[globalThis.appInsightsSDK ?? 'appInsights'].trackEvent({ name: 'later' });
        return [globalThis.initialized, typeof globalThis.contosoInsights, typeof globalThis.appInsights];
      });
      const named = /^named-\d/.test(name);
      const key = /-5$/.test(name) ? 'INSTRUMENTATION_KEY' : 'YOUR_CONNECTION_STRING';
      assert.deepEqual(state, [[true, true, key], named ? 'object' : 'undefined', named ? 'undefined' : 'object']);
      assert.deepEqual(problems, []);
    });
});

test('two named instances of one page both find their SDK', async (t) => {
  const named = (name) => withOptions('8', `name: '${name}', onInit: () => (window.ready ??= []).push('${name}')`);
  const { two } = await openPages(t, { two: named('first') + named('second') });
  assert.deepEqual(two.problems, []);
  assert.deepEqual((await two.page.evaluate(() => globalThis.ready)).toSorted(), ['first', 'second']);
});

test('a page that creates the SDK and its plug-ins itself works', async (t) => {
  const source = 'https://js.monitor.azure.com/scripts/b';
  const { plugin, sdk } = await openPages(t, {
    plugin: `<script src="${source}/ext/ai.clck.2.min.js"></script><script>
var clickPluginInstance = new Microsoft.ApplicationInsights.ClickAnalyticsPlugin();
window.pluginName = clickPluginInstance.identifier;
var behaviorValidator = Microsoft.ApplicationInsights.BehaviorMapValidator({ APPLY: 4 });</script>${withOptions('8', onInit)}`,
    sdk: `<script src="${source}/ai.2.min.js"></script><script>
var init = new Microsoft.ApplicationInsights.ApplicationInsights({ config: { connectionString: 'InstrumentationKey=0' } });
var insights = init.loadAppInsights();
insights.trackPageView();
insights.getCookieMgr().set('contoso', 'value');
insights.onCfgChange(function (details) { window.connection = details.cfg.connectionString; });
insights.flush(true, function () { window.flushed = true; });
insights.unload().then(function () { window.unloaded = true; });</script>`,
  });
  assert.deepEqual([plugin.problems, sdk.problems], [[], []]);
  assert.equal(await plugin.page.evaluate(() => globalThis.pluginName), 'ClickAnalyticsPlugin');
  assert.deepEqual(await plugin.page.evaluate(() => globalThis.initialized), [true, true, 'YOUR_CONNECTION_STRING']);
  assert.deepEqual(await sdk.page.evaluate(() => [globalThis.connection, globalThis.flushed, globalThis.unloaded]), [
    'InstrumentationKey=0',
    true,
    true,
  ]);
});

// The loaders of the other services, as their providers publish them.
const GTAG = (
  layer = 'dataLayer',
) => `<script async src="https://www.googletagmanager.com/gtag/js?id=G-CONTOSO${layer === 'dataLayer' ? '' : '&l=' + layer}"></script>
<script>window.${layer} = window.${layer} || [];
function gtag(){${layer}.push(arguments);}
gtag('js', new Date()); gtag('config', 'G-CONTOSO');`;
const TAG_MANAGER = `<script>(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':
new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],
j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src=
'https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);
})(window,document,'script','dataLayer','GTM-CONTOSO');`;
const ANALYTICS = `<script>(function(i,s,o,g,r,a,m){i['GoogleAnalyticsObject']=r;i[r]=i[r]||function(){
(i[r].q=i[r].q||[]).push(arguments)},i[r].l=1*new Date();a=s.createElement(o),
m=s.getElementsByTagName(o)[0];a.async=1;a.src=g;m.parentNode.insertBefore(a,m)
})(window,document,'script','https://www.google-analytics.com/analytics.js','ga');`;
const CLARITY = `<script>(function(c,l,a,r,i,t,y){c[a]=c[a]||function(){(c[a].q=c[a].q||[]).push(arguments)};
t=l.createElement(r);t.async=1;t.src="https://www.clarity.ms/tag/"+i;
y=l.getElementsByTagName(r)[0];y.parentNode.insertBefore(t,y);
})(window, document, "clarity", "script", "contoso");`;

test('the other telemetry services call back what a page waits for and send nothing', async (t) => {
  const log = `window.calls = []; const call = (name) => (value) => calls.push([name, value ?? null]);`;
  const pages = await openPages(t, {
    gtag: `${GTAG()}${log}
gtag('event', 'click', { event_callback: call('queued') });
gtag('set', { campaign_name: 'contoso' });
gtag('get', 'G-CONTOSO', 'campaign_name', call('campaign'));
gtag('get', 'G-CONTOSO', 'client_id', call('client'));</script>`,
    renamed: `${GTAG('contosoLayer')}${log}gtag('event', 'click', { event_callback: call('queued') });</script>`,
    manager: `${TAG_MANAGER}${log}
dataLayer.push({ event: 'click', eventCallback: call('queued') });
dataLayer.push(function () { this.set('plan', 'a'); call('model')(this.get('plan')); });</script>`,
    both: `${GTAG()}</script>${TAG_MANAGER}${log}gtag('event', 'click', { event_callback: call('queued') });</script>`,
    analytics: `${ANALYTICS}${log}ga('create', 'UA-1', 'auto');
ga('send', 'event', 'a', 'b', { hitCallback: call('queued') });
ga((tracker) => call('ready')(typeof tracker.get));</script>`,
    legacy: `<script>${log}
var _gaq = _gaq || []; _gaq.push(['_trackPageview']); _gaq.push(() => call('queued')());
(function() { var ga = document.createElement('script'); ga.async = true;
ga.src = 'https://ssl.google-analytics.com/ga.js';
var s = document.getElementsByTagName('script')[0]; s.parentNode.insertBefore(ga, s); })();</script>`,
    clarity: `${CLARITY}window.clarity('set', 'plan', 'a');</script>`,
    module: `${GTAG().replace('async', 'type="module"')}${log}gtag('event', 'click', { event_callback: call('queued') });</script>`,
    failing: `${GTAG()}${log}dataLayer.push(function () { throw new Error('Contoso'); });
gtag('event', 'click', { event_callback: call('tag') });</script>${ANALYTICS}ga(() => { throw new Error('Contoso'); });
ga(() => call('analytics')());</script>`,
    beacon: `<script>${log}call('sent')(navigator.sendBeacon('https://www.google-analytics.com/collect', 'v=1'));</script>`,
  });
  for (const { problems } of Object.values(pages)) assert.deepEqual(problems, []);
  const calls = (name) => pages[name].page.evaluate(() => globalThis.calls);
  assert.deepEqual(await calls('gtag'), [
    ['queued', 'G-CONTOSO'],
    ['campaign', 'contoso'],
    ['client', null],
  ]);
  assert.deepEqual(await calls('renamed'), [['queued', 'G-CONTOSO']]);
  assert.deepEqual((await calls('manager')).toSorted(), [
    ['model', 'a'],
    ['queued', 'GTM-CONTOSO'],
  ]);
  // The two services of one page share its data layer; one of them answers.
  assert.equal((await calls('both')).length, 1);
  assert.deepEqual((await calls('analytics')).toSorted(), [
    ['queued', null],
    ['ready', 'function'],
  ]);
  assert.deepEqual(await calls('module'), [['queued', null]]);
  assert.deepEqual((await calls('failing')).toSorted(), [
    ['analytics', null],
    ['tag', 'G-CONTOSO'],
  ]);
  assert.deepEqual(await calls('beacon'), [['sent', true]]);
  await pages.legacy.page.evaluate(() =>
    globalThis._gaq.push(['_trackEvent', 'a'], () => globalThis.calls.push('later')),
  );
  assert.deepEqual(await calls('legacy'), [['queued', null], 'later']);
  // Later calls too.
  const later = await pages.gtag.page.evaluate(
    () => new Promise((resolve) => globalThis.gtag('event', 'leave', { event_callback: () => resolve('left') })),
  );
  assert.equal(later, 'left');
  const hit = await pages.analytics.page.evaluate(
    () =>
      new Promise((resolve) => globalThis.ga('send', 'pageview', { hitCallback: () => resolve(globalThis.ga.loaded) })),
  );
  assert.equal(hit, true);
  assert.equal(
    await pages.clarity.page.evaluate(() => (globalThis.clarity('event', 'later'), globalThis.clarity.q ?? null)),
    null,
  );
  for (const { problems } of Object.values(pages)) assert.deepEqual(problems, []);
});
