// @test-kind observation: a page script changes or removes a quick view while it loads, recorded 2027-01-01, two runs on a standard Bootstrap 3 site and an enhanced Bootstrap 5 site.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { classifyNavigationObservations, observeContext, runAcceptance } from '../acceptance-api.mjs';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { ACCEPTANCE_HANG_GUARD_MS, loopbackServer, sharedBrowser } from './shared-browser.mjs';

const shared = sharedBrowser({ headless: true });
const website = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const child = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const first = 'bbbbbbbb-bbbb-4bbb-8bbb-000000000001';
const other = 'bbbbbbbb-bbbb-4bbb-8bbb-000000000002';
const QUICK = '/_portal/quickform-template-path/';

const pageScript = `<script>
(function () {
  var q = new URLSearchParams(location.search), what = q.get('case'), other = q.get('other');
  function act() {
    // Another frame gives up its own script, by itself.
    if (q.get('stop')) {
      var other_ = document.createElement('iframe');
      other_.src = '/gate-other';
      document.body.append(other_);
      fetch('/gate-other-open').then(function () { other_.contentWindow.stop(); change(); });
      return;
    }
    change();
  }
  function change() {
    var f = document.querySelector('iframe.quickform');
    if (what === 'src') f.src = f.getAttribute('src').replace(/entityid=[0-9a-f-]{36}/i, 'entityid=' + other);
    if (what === 'lookup') {
      document.getElementById('x_parentid_name').value = 'another';
      document.getElementById('x_parentid_entityname').value = 'x_parent';
      var input = document.getElementById('x_parentid');
      input.value = other;
      window.jQuery(input).trigger('change');
    }
    if (what === 'remove') f.remove();
  }
  // With a gate the test decides how far the first load had come: the answer of the gate runs the change.
  if (q.get('gate')) fetch('/gate').then(act);
  // As soon as the parser adds the frame: its load is given up before the browser offers it to a route.
  else if (q.get('unseen')) new MutationObserver(function (records, observer) {
    if (!document.querySelector('iframe.quickform')) return;
    observer.disconnect();
    change();
  }).observe(document, { childList: true, subtree: true });
  // The late cases are run by the test, once the second load of the quick view is open.
  else if (q.get('late')) window.x_act = act;
  else if (what) document.addEventListener('DOMContentLoaded', act);
})();
</script>
{% entityform name: "Child" %}`;

const schema = {
  entity: 'x_child',
  mode: 100000001,
  fields: [
    { name: 'x_name', label: 'Name' },
    { name: 'x_parentid', label: 'Parent', type: 'lookup', targets: ['x_parent'] },
  ],
  layout: [
    {
      name: 'tab',
      columns: [
        {
          sections: [
            {
              name: 'main',
              rows: [
                [{ name: 'x_name' }],
                [{ name: 'x_parentid' }],
                [
                  {
                    type: 'quickform',
                    id: 'quick_parent',
                    lookup: 'x_parentid',
                    entity: 'x_parent',
                    schema: { formName: 'Parent card', fields: [{ name: 'x_name', label: 'Name' }] },
                  },
                ],
              ],
            },
          ],
        },
      ],
    },
  ],
};

async function site(t, bootstrap5) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-quick-changes-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  for (const [file, source] of Object.entries({
    'website.yml': `adx_websiteid: ${website}\nadx_name: Synthetic`,
    'Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: template',
    'Main.pagetemplate.yml':
      'adx_pagetemplateid: template\nadx_name: Main\nadx_webtemplateid: main\nadx_usewebsiteheaderandfooter: true',
    'Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'Main.webtemplate.source.html': pageScript,
    'Bootstrap.sitesetting.yml': `adx_sitesettingid: bootstrap\nadx_name: Site/BootstrapV5Enabled\nadx_value: ${bootstrap5}`,
    'Child.basicform.yml':
      'adx_entityformid: child\nadx_name: Child\nadx_entityname: x_child\nadx_mode: 100000001\nadx_entitysourcetype: 756150001\nadx_recordidquerystringparametername: id',
  }))
    await fs.writeFile(path.join(root, file), source);
  const app = await createSimulator({
    sourceDir: root,
    projectRoot: root,
    watch: false,
    initial: {
      mappings: {
        x_child: {
          idColumn: 'x_childid',
          entitySet: 'x_children',
          relationships: { x_parent: { entity: 'x_parent', from: 'x_parentid', to: 'x_parentid', many: false } },
        },
        x_parent: { idColumn: 'x_parentid', entitySet: 'x_parents', nameColumn: 'x_name' },
      },
      tables: {
        x_child: [{ x_childid: child, x_name: 'Child', x_parentid: first }],
        x_parent: [
          { x_parentid: first, x_name: 'first' },
          { x_parentid: other, x_name: 'other' },
        ],
      },
      permissions: [],
      settings: { permissionMode: 'permissive' },
      simulator: {
        componentSchemas: { child: schema },
        endpoints: [],
        mode: 'local',
        pageMode: 'local',
        live: { origin: null },
      },
    },
  });
  ownedFixture(t).add(() => app.close());
  return app;
}

const record = (url) => (new URL(url).searchParams.get('entityid') === first ? 'first' : 'other');
// The address the server writes into the page names the language; the one the client sets does not.
const request = (url) => `${record(url)}${new URL(url).searchParams.has('isprofilepage') ? ' as served' : ''}`;
const address = ({ what, late }) =>
  `/?id=${child}&other=${other}${what ? `&case=${what}` : ''}${late ? '&late=1' : ''}`;

/**
 * Puts the events of a case in the recorded order without a delay: the client's token is answered once the loads which
 * came before the client's own in the recording are open, and in a late case the client's load is answered only after
 * the page's script has run. Resolves with a function that tells whether the token is released.
 */
async function gate(page, { what, late }) {
  const { promise: opened, resolve } = Promise.withResolvers();
  let released = false;
  // The event, not the route: a load that is given up before it is intercepted has the event only.
  page.on('request', (value) => {
    const url = value.url();
    // A `src` change waits for the script's load.
    if (!url.includes(QUICK) || (what === 'src' && !late && record(url) !== 'other')) return;
    released = true;
    resolve();
  });
  await page.route('**/_layout/tokenhtml*', async (route) => {
    await opened;
    await route.fallback();
  });
  await page.route(`**${QUICK}*`, async (route) => {
    const url = route.request().url();
    if (late && request(url) === 'first') await page.evaluate(() => window.x_act());
    // A load that the script or the client has given up by now cannot be answered.
    await route.fallback().catch(() => {});
  });
  return () => released;
}

const cases = {
  untouched: {},
  'another record by src, at once': { what: 'src' },
  'another record by src, late': { what: 'src', late: true },
  'another record by the lookup, at once': { what: 'lookup' },
  'another record by the lookup, late': { what: 'lookup', late: true },
  'removed, at once': { what: 'remove' },
  'removed, late': { what: 'remove', late: true },
};

const aborted = (load) => [`request ${load}`, `failed ${load} net::ERR_ABORTED`];
const completed = (load) => [`request ${load}`, `response ${load} 200`, `navigated ${load}`, `finished ${load}`];
const start = ['attached', ...aborted('first as served')];
const recorded = {
  untouched: [...start, ...completed('first')],
  'another record by src, at once': [...start, ...aborted('other as served'), ...completed('first')],
  'another record by src, late': [...start, ...aborted('first'), ...completed('other as served')],
  'another record by the lookup, at once': [...start, ...completed('other')],
  'another record by the lookup, late': [...start, ...aborted('first'), ...completed('other')],
  'removed, at once': [...start, 'detached'],
  'removed, late': [...start, ...aborted('first'), 'detached'],
};
// A late `src` keeps the parameters of the address it was derived from, the client's own.
recorded['another record by src, late'] = [...start, ...aborted('first'), ...completed('other')];
const shown = {
  untouched: 'first',
  'another record by src, at once': 'first',
  'another record by src, late': 'other',
  'another record by the lookup, at once': 'other',
  'another record by the lookup, late': 'other',
};

// How many given-up loads the acceptance result lists as reloaded by the page.
const reported = {
  untouched: 0,
  'another record by src, at once': 2,
  'another record by src, late': 2,
  'another record by the lookup, at once': 1,
  'another record by the lookup, late': 2,
  'removed, at once': 0,
  'removed, late': 0,
};

/** Opens the case's page, which has its gate, and waits until its quick view is settled. */
async function load(page, origin, options) {
  const events = [];
  let changed = () => {};
  const add = (event) => {
    events.push(event);
    changed();
  };
  const quick = (value) => value.url().includes(QUICK);
  page.on('frameattached', () => add('attached'));
  page.on('framedetached', () => add('detached'));
  page.on('framenavigated', (frame) => quick(frame) && add(`navigated ${request(frame.url())}`));
  page.on('request', (value) => quick(value) && add(`request ${request(value.url())}`));
  page.on('response', (value) => quick(value) && add(`response ${request(value.url())} ${value.status()}`));
  page.on('requestfinished', (value) => quick(value) && add(`finished ${request(value.url())}`));
  page.on(
    'requestfailed',
    (value) => quick(value) && add(`failed ${request(value.url())} ${value.failure()?.errorText}`),
  );
  const until = (done) =>
    new Promise((resolve) => {
      changed = () => done() && resolve();
      changed();
    });
  const token = page.waitForResponse((value) => value.url().includes('/_layout/tokenhtml'));
  await page.goto(origin + address(options));
  await (await token).finished();
  const count = (kind) => events.filter((event) => event.startsWith(kind + ' ')).length;
  await until(
    () =>
      count('request') === count('failed') + count('finished') &&
      (options.what === 'remove' ? events.includes('detached') : count('finished') > 0),
  );
  return events;
}

for (const [version, bootstrap5] of [
  [3, false],
  [5, true],
]) {
  test(`Bootstrap ${version}: a quick view changed or removed while it loads does as on a hosted page`, async (t) => {
    const app = await site(t, bootstrap5);
    for (const [name, options] of Object.entries(cases)) {
      const page = await shared.page(t);
      await gate(page, options);
      const events = await load(page, app.url, options);
      assert.deepEqual(events, recorded[name], name);
      const frame = page.locator('iframe.quickform');
      if (!shown[name]) {
        assert.equal(await frame.count(), 0, name);
        continue;
      }
      assert.equal(await page.frameLocator('#quick_parent').locator('#x_name').inputValue(), shown[name], name);
      const record = shown[name] === 'first' ? first : other;
      assert.equal(
        await frame.getAttribute('src'),
        `${QUICK}${website}?entityid=${record}&entityname=x_parent&entityprimarykeyname=&formname=Parent card&controlid=quick_parent`,
        name,
      );
    }
  });
}

// @test-kind tooling: the gate of these tests must not hold the token for a load that no route ever gets.
test('the gate releases the token for a quick view load that is given up before it is intercepted', async (t) => {
  const app = await site(t, false);
  const page = await shared.page(t);
  const routed = [];
  const released = await gate(page, { what: 'remove' });
  await page.route(`**${QUICK}*`, (route) => (routed.push(route.request().url()), route.fallback()));
  const failed = page.waitForEvent('requestfailed', (value) => value.url().includes(QUICK));
  await page.goto(`${app.url}${address({ what: 'remove' })}&unseen=1`);
  assert.equal((await failed).failure()?.errorText, 'net::ERR_ABORTED');
  assert.deepEqual(routed, []);
  assert.equal(released(), true);
});

/** A browser whose pages have the gate of the case that they open. */
function gatedBrowser(browser) {
  const newContext = async (contextOptions) => {
    const context = await browser.newContext(contextOptions);
    const newPage = context.newPage.bind(context);
    context.newPage = async () => {
      const page = await newPage();
      const goto = page.goto.bind(page);
      page.goto = async (url, ...rest) => {
        const params = new URL(url).searchParams;
        await gate(page, { what: params.get('case'), late: params.has('late') });
        return goto(url, ...rest);
      };
      return page;
    };
    return context;
  };
  return new Proxy(browser, {
    get(target, name) {
      if (name === 'newContext') return newContext;
      const value = Reflect.get(target, name, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

// What a hosted page does too passes without an option; a changed record stays listed with the one that was shown.
for (const [version, bootstrap5] of [
  [3, false],
  [5, true],
]) {
  test(`Bootstrap ${version}: acceptance passes the recorded quick view pages by default`, async (t) => {
    const app = await site(t, bootstrap5);
    const outputDir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-quick-changes-run-'));
    ownedFixture(t).remove(() => fs.rm(outputDir, { recursive: true, force: true }));
    const names = Object.keys(cases);
    const { flows } = await runAcceptance({
      browser: gatedBrowser(shared.browser),
      localUrl: app.url,
      outputDir,
      timeout: ACCEPTANCE_HANG_GUARD_MS,
      flows: names.map((name) => ({
        name,
        steps: [
          { action: 'navigate', path: address(cases[name]) },
          cases[name].what === 'remove'
            ? { action: 'text', selector: 'label[for=x_name]', value: 'Name' }
            : { action: 'text', frame: '#quick_parent', selector: 'label', value: 'Name' },
        ],
      })),
    });
    assert.equal(flows.length, names.length);
    for (const flow of flows) {
      const { what } = cases[flow.name];
      assert.equal(flow.passed, true, `${flow.name}: ${flow.error}`);
      const reloads = (flow.quickViewReplacements ?? []).filter(
        ({ classification }) => classification === 'page-quick-view-reloaded',
      );
      assert.equal(reloads.length, reported[flow.name], flow.name);
      for (const { replacement } of reloads)
        assert.equal(replacement.record, shown[flow.name] === 'first' ? first : other, flow.name);
      assert.equal(Boolean(flow.quickViewRemovals), what === 'remove', flow.name);
    }
  });
}

test("a script's own recorder explains the given-up quick views with the observation of its context", async (t) => {
  const app = await site(t, false);
  for (const [name, options] of Object.entries(cases)) {
    const context = await shared.context(t);
    const observation = await observeContext(context, { origin: app.url });
    const report = { origin: app.url, failedRequests: [], failedResponses: [], consoleErrors: [], calls: [] };
    context.on('requestfailed', (request) =>
      report.failedRequests.push({ method: request.method(), url: request.url(), error: request.failure()?.errorText }),
    );
    const page = await context.newPage();
    await observation.ready();
    await gate(page, options);
    await load(page, app.url, options);
    await observation.settle();
    const observed = await observation.result();
    assert.equal(observed.passed, true, `${name}: ${JSON.stringify(observed.failures)}`);
    assert.ok(report.failedRequests.length, name);
    assert.equal(classifyNavigationObservations(report).unexpectedFailedRequests.length, report.failedRequests.length);
    const classified = classifyNavigationObservations(report, [], observed);
    assert.deepEqual(classified.unexpectedFailedRequests, [], name);
    assert.equal(
      classified.quickViewReplacements.length + classified.quickViewRemovals.length,
      report.failedRequests.length,
      name,
    );
    await observation.close();
  }
});

// How far the first load of the client had come when the page's script changed the record, and what else went wrong.
const states = {
  // `reloaded`: the server's load, which the client gave up, and the client's own.
  'before the answer': { reloaded: 2 },
  'after the headers': { reloaded: 2 },
  // The document has completed: only its own requests are given up, as those of every replaced document are.
  'after the body, while a script of it loads': { reloaded: 0 },
  'answered 500': { failure: 'failedResponses' },
  'with an asset that answered 404': { failure: 'failedResponses' },
  'with an aborted asset of another frame': { failure: 'failedRequests' },
};
const states_ = Object.keys(states);
// A stylesheet and a script that stay open; the gate opens with the script.
const slow = '<link rel="stylesheet" href="/gate-slow.css"><script src="/gate-slow.js"></script>';
// The second script is asked for only once the first has answered 404.
const missingThenSlow = `<script src="/gate-missing.js" onerror="document.body.append(Object.assign(document.createElement('script'), { src: '/gate-slow.js' }))"></script>`;

/**
 * A server in front of the simulator that holds the client's first load of the quick view in the state of the case and
 * answers the page's gate once the browser is there.
 */
async function gatedSite(t, origin) {
  let state;
  let first;
  let gate;
  let other;
  // The simulator answers its own origin only.
  const forwardedHeaders = (headers, { host }) => ({
    ...Object.fromEntries(
      Object.entries(headers).map(([name, value]) => [
        name,
        name === 'origin' || name === 'referer' ? value.replace(/\/\/[^/]+/, `//${host}`) : value,
      ]),
    ),
    host,
    'accept-encoding': 'identity',
  });
  const upstream = (req, res, answer) => {
    const forwarded = http.request(
      new URL(req.url, origin),
      { method: req.method, headers: forwardedHeaders(req.headers, new URL(origin)) },
      (reply) => (answer ? answer(reply) : (res.writeHead(reply.statusCode, reply.headers), reply.pipe(res))),
    );
    res.on('close', () => forwarded.destroy());
    forwarded.on('error', () => res.destroy());
    req.pipe(forwarded);
  };
  const body = async (reply) => Buffer.concat(await Array.fromAsync(reply)).toString();
  const html = (res, status, headers) => res.writeHead(status, { ...headers, 'content-type': 'text/html' });
  return loopbackServer(t, (req, res) => {
    const url = new URL(req.url, origin);
    if (url.pathname === '/gate') return gate.promise.then(() => res.writeHead(200).end());
    // The script of another frame stays open until that frame is stopped, which the page does before the change.
    if (url.pathname === '/gate-other')
      return html(res, 200).end(
        '<script async src="/gate-other.js"></script><script>addEventListener("DOMContentLoaded",()=>fetch("/gate-other-parsed"))</script>',
      );
    if (url.pathname === '/gate-other.js') return other.script.resolve();
    if (url.pathname === '/gate-other-parsed') return (other.parsed.resolve(), res.end());
    if (url.pathname === '/gate-other-open')
      return Promise.all([other.script.promise, other.parsed.promise]).then(() => res.end());
    if (url.pathname === '/gate-slow.css') return;
    if (url.pathname === '/gate-slow.js') return gate.resolve();
    if (url.pathname === '/gate-missing.js') return res.writeHead(404).end();
    if (url.pathname === '/' && url.searchParams.has('gate')) {
      state = states_[Number(url.searchParams.get('gate'))];
      first = true;
      gate = Promise.withResolvers();
      other = { script: Promise.withResolvers(), parsed: Promise.withResolvers() };
    }
    const clients = url.pathname.startsWith(QUICK) && !url.searchParams.has('isprofilepage');
    if (!clients || !first) return upstream(req, res);
    first = false;
    if (state === 'before the answer') return gate.resolve();
    upstream(req, res, async (reply) => {
      const page = await body(reply);
      const { 'content-length': _length, ...headers } = reply.headers;
      if (state === 'after the headers' || state === 'answered 500') {
        // The headers and a head whose script stays open: the document is given up with its script.
        html(res, state === 'answered 500' ? 500 : 200, headers);
        return res.write(page.split('</head>')[0].replace(/<head[^>]*>/, `$&${slow}`));
      }
      const end = state === 'with an asset that answered 404' ? missingThenSlow : slow;
      html(res, 200, headers).end(page.replace('</body>', `<img src="/gate-slow.css" alt="">${end}</body>`));
    });
  });
}

// @test-kind contract: the proof of a changed quick view does not depend on how far the given-up load had come.
for (const [version, bootstrap5] of [
  [3, false],
  [5, true],
]) {
  test(`Bootstrap ${version}: a changed record passes however far the first load had come`, async (t) => {
    const app = await site(t, bootstrap5);
    const proxy = await gatedSite(t, app.url);
    const outputDir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-quick-states-'));
    ownedFixture(t).remove(() => fs.rm(outputDir, { recursive: true, force: true }));
    const { flows } = await runAcceptance({
      browser: shared.browser,
      localUrl: proxy.origin,
      outputDir,
      timeout: ACCEPTANCE_HANG_GUARD_MS,
      flows: states_.map((name, index) => ({
        name,
        steps: [
          {
            action: 'navigate',
            path: `${address({ what: 'lookup' })}&gate=${index}${name.includes('another frame') ? '&stop=1' : ''}`,
          },
          { action: 'text', frame: '#quick_parent', selector: 'label', value: 'Name' },
          { action: 'value', frame: '#quick_parent', selector: '#x_name', value: 'other' },
        ],
      })),
    });
    // Held answers keep their connections open.
    proxy.server.closeAllConnections();
    const results = [];
    for (const flow of flows) {
      const { failure, reloaded: expected } = states[flow.name];
      const reloaded = (flow.quickViewReplacements ?? []).filter(
        ({ classification }) => classification === 'page-quick-view-reloaded',
      );
      console.log(
        `REPORT ${version}`,
        JSON.stringify({
          name: flow.name,
          passed: flow.passed,
          error: flow.error,
          failed: flow.failedRequests.map(({ url }) => new URL(url).pathname.slice(0, 40)),
          reloaded: reloaded.map(({ path }) => path.slice(0, 40)),
          responses: flow.failedResponses.map(({ url, status }) => `${status} ${new URL(url).pathname.slice(0, 40)}`),
          cancelled: flow.navigationCancelledRequests?.map(({ url }) => new URL(url).pathname.slice(0, 40)),
        }),
      );
      results.push({ flow, failure, expected, reloaded });
    }
    for (const { flow, failure, expected, reloaded } of results) {
      assert.equal(flow.passed, !failure, `${version} ${flow.name}: ${flow.error}`);
      if (!failure) assert.equal(reloaded.length, expected, flow.name);
      else assert.match(flow.error, new RegExp(`Runtime observations failed:.*${failure}`), flow.name);
    }
  });
}
