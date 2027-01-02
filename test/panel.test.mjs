// @test-kind unproven: the checks in this file exercise panel with local fixtures; no native capture establishes the behaviour they assert.
import { makeTemporaryDirectorySync } from '../mirage/testing/owned-fixture.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OverlaySession } from '../lense/session.mjs';
import { interceptOrigin } from '../lense/intercept.mjs';
import { enablePanel, comparison, openInEditor, panelVisibilityNotice } from '../lense/panel.mjs';
import { panelUi } from '../lense/panel-ui.mjs';
import { createFixture, SITE, SCRIPTS_ID } from './fixture.mjs';
import { fakeBrowser } from './fake-browser.mjs';
import { resolveDeploymentProfiles } from '../mirage/lib/deployment-profiles.mjs';
import { calledFrom } from '../mirage/test/support/timer-origin.mjs';

const ORIGIN = 'https://portal.example.com';
const PANEL = import.meta.resolve('../lense/panel.mjs');
const fx = createFixture();
const stateDir = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-panel-'));
const panels = [];
after(() => {
  panels.forEach((panel) => panel.dispose());
  fx.cleanup();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

/** Resolves with the data of the first evaluation in `page` that `accept` admits. */
const evaluation = (page, accept) =>
  new Promise((resolve) => {
    const evaluate = page.evaluate;
    page.evaluate = async (fn, data) => {
      const result = await evaluate(fn, data);
      if (accept(fn, data)) {
        page.evaluate = evaluate;
        resolve(data);
      }
      return result;
    };
  });
// The panel redraws a tab after every state change it schedules, so the first
// draw whose state satisfies `ready` is the event a test waits for.
const drawn = (page, ready = () => true) => evaluation(page, (_fn, data) => Array.isArray(data?.items) && ready(data));
const settled = (state) => state.inspection != null && state.inspection.loading === false;
const sessionFlow = (page) => evaluation(page, (fn) => fn?.name === 'runSessionFlow');

/** A dev loop with one tab on the portal, and a way to press the buttons of its panel. */
async function setup(online = {}, overrides = {}, panelOptions = {}) {
  const b = fakeBrowser(online);
  const origin = overrides.origin ?? ORIGIN;
  const tab = b.openTab(`${origin}/scripts/`);
  const session = new OverlaySession({
    origin: ORIGIN,
    sourceDir: fx.dir,
    site: structuredClone(SITE),
    sourceMaps: false,
    siteName: 'test',
    envName: 'dev',
    stateDir,
    ...overrides,
  });
  const opened = [];
  const panel = enablePanel(b.context, session, {
    open: async (...args) => {
      opened.push(args);
      return null;
    },
    ...panelOptions,
  });
  await panel.ready;
  panels.push(panel);
  await interceptOrigin(b.context, origin, session.route);
  const { token } = panel.stateFor(tab.page);
  const pendingByCdp = new WeakMap();
  const request = (from, id, url, options) => {
    let pending = pendingByCdp.get(from.cdp);
    if (!pending) {
      pending = new Map();
      pendingByCdp.set(from.cdp, pending);
      const send = from.cdp.send;
      from.cdp.send = async (method, params) => {
        const result = await send(method, params);
        if (method.startsWith('Fetch.')) pending.get(params?.requestId)?.();
        return result;
      };
    }
    assert.equal(pending.has(id), false, 'request IDs must identify one pending answer');
    const answered = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Intercepted request ${id} did not answer within the panel API deadline`));
      }, 60_000);
      pending.set(id, () => {
        clearTimeout(timer);
        pending.delete(id);
        resolve(b.answers(id));
      });
    });
    from.pause(id, url, options);
    return answered;
  };
  let n = 0;
  const call = async (name, body, headers = { 'x-paqvilo-token': token }) => {
    const id = `api${++n}`;
    const answers = await request(tab, id, `${origin}/__paqvilo/api/${name}`, {
      type: 'Fetch',
      method: 'POST',
      headers,
      postData: JSON.stringify(body ?? {}),
    });
    assert.equal(answers.length, 1, 'panel API ' + name + ' must answer once');
    assert.equal(answers[0].method, 'Fetch.fulfillRequest', 'a request of the panel is never sent to the portal');
    return { status: answers[0].responseCode, ...JSON.parse(Buffer.from(answers[0].body, 'base64').toString()) };
  };
  return { b, tab, session, panel, call, opened, request };
}

// @test-kind security+contract: evidence editor links revalidate identity and revisions and ignore a forged file or line
test('evidence editor links revalidate identity and revisions and ignore a forged file or line', async (t) => {
  const { session, call, opened, tab } = await setup();
  await call('inspect');
  const index = await session.sourceInspector.sourceIndexFor('/scripts/');
  const source = [...index.sources.values()].find(
    (item) => item.file && item.text && item.fieldPath?.includes('customcss'),
  );
  assert.ok(source, 'fixture has an exported page field identity');
  const body = {
    sourceKey: source.key,
    sourceRevision: source.sourceRevision,
    contentRevision: source.contentRevision,
    rel: '../unrelated.txt',
    line: 999999,
    col: 999999,
  };
  const result = await call('open', body);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(opened.length, 1);
  assert.equal(fs.realpathSync.native(opened[0][1]), fs.realpathSync.native(source.file));
  assert.notEqual(opened[0][2], body.line);
  assert.notEqual(opened[0][3], body.col);
  const evaluate = tab.page.evaluate;
  let selectionChecks = 0;
  t.mock.method(tab.page, 'evaluate', async (read, argument) =>
    argument?.scope?.documentId ? ++selectionChecks === 1 : evaluate(read, argument),
  );
  const replaced = await call('open', {
    ...body,
    scope: { documentId: 'document-a', frameId: 'top', uiEpoch: 1, sourceRevision: source.sourceRevision },
    anchorGeneration: 1,
  });
  assert.equal(replaced.code, 'SOURCE_SELECTION_STALE');
  assert.equal(selectionChecks, 2, 'selection is checked again after asynchronous metadata verification');
  assert.equal(opened.length, 1);
  const bytes = fs.readFileSync(source.file);
  t.after(() => fs.writeFileSync(source.file, bytes));
  fs.appendFileSync(source.file, '\n<!-- changed local definition -->\n');
  const stale = await call('open', body);
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'SOURCE_STALE');
  assert.equal(opened.length, 1, 'a stale definition never invokes the editor');
});

// @test-kind contract: the panel function is self-contained: it is sent to the browser as text
test('the panel function is self-contained: it is sent to the browser as text', () => {
  // must compile on its own, without this module around it
  assert.doesNotThrow(() => new Function(`return (${panelUi.toString()})`));
});

// @test-kind contract: a redraw sends the panel and X-ray in one evaluation with one copy of their shared code
test('the panel and X-ray share a single browser copy of the kit and evidence renderer', async (t) => {
  const { tab, panel } = await setup();
  const evaluate = t.mock.method(tab.page, 'evaluate');
  await panel.draw(tab.page);
  assert.equal(evaluate.mock.callCount(), 1);
  const source = evaluate.mock.calls[0].arguments[0].toString();
  for (const name of ['panelBrowserImpl', 'xrayBrowserImpl', 'lenseUiKit', 'renderInspectionEvidenceImpl'])
    assert.equal(source.split(`function ${name}(`).length - 1, 1, name);
});

// @test-kind security+contract: selected-source editor admission rechecks a source edited during the final browser round trip
test('selected-source editor admission rechecks a source edited during the final browser round trip', async (t) => {
  const { session, call, opened, tab } = await setup();
  await call('inspect');
  const index = await session.sourceInspector.sourceIndexFor('/scripts/');
  const source = [...index.sources.values()].find(
    (item) => item.file && item.text && item.fieldPath?.includes('customcss'),
  );
  assert.ok(source);
  const bytes = fs.readFileSync(source.file);
  t.after(() => fs.writeFileSync(source.file, bytes));
  const evaluate = tab.page.evaluate;
  let selectionChecks = 0;
  t.mock.method(tab.page, 'evaluate', async (read, argument) => {
    if (!argument?.scope?.documentId) return evaluate(read, argument);
    if (++selectionChecks === 2) fs.appendFileSync(source.file, '\n/* changed during browser check */\n');
    return true;
  });
  const result = await call('open', {
    sourceKey: source.key,
    sourceRevision: source.sourceRevision,
    contentRevision: source.contentRevision,
    scope: { documentId: 'document-a', frameId: 'top', uiEpoch: 1, sourceRevision: source.sourceRevision },
    anchorGeneration: 1,
  });
  assert.equal(selectionChecks, 2);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'SOURCE_STALE');
  assert.equal(opened.length, 0, 'a source changed during the browser check never invokes the editor');
});

// @test-kind security+contract: editor admission checks open only the selected external deployment profile and refuse neighboring files
test('guarded editor admission opens only the selected external deployment profile and refuses neighboring files', async (t) => {
  const directory = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-panel-profile-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const selected = path.join(directory, 'selected.yml'),
    neighbor = path.join(directory, 'neighbor.yml');
  const profile = `adx_webpage:\n  - adx_webpageid: ${SCRIPTS_ID}\n    adx_customjavascript: 'window.invented=1;'\n`;
  fs.writeFileSync(selected, profile);
  fs.writeFileSync(neighbor, profile);
  const deploymentProfiles = resolveDeploymentProfiles(
    { default: 'external', profiles: { external: { pages: selected } } },
    directory,
  );
  const { session, call, opened } = await setup({}, { mirageConfig: { deploymentProfiles } });
  await call('inspect');
  const index = await session.sourceInspector.sourceIndexFor('/scripts/');
  const source = [...index.sources.values()].find(
    (ref) => ref.profileId === 'external' && ref.fieldPath?.includes('customjavascript'),
  );
  assert.ok(source, 'actual selected profile yields a semantic exported field');
  const body = {
    sourceKey: source.key,
    sourceRevision: source.sourceRevision,
    contentRevision: source.contentRevision,
    rel: neighbor,
    line: 999,
    externalProfile: true,
  };
  const openedResult = await call('open', body);
  assert.equal(openedResult.ok, true, JSON.stringify(openedResult));
  assert.equal(fs.realpathSync.native(opened[0][1]), fs.realpathSync.native(selected));
  const refused = await call('open', { rel: neighbor, externalProfile: true });
  assert.equal(refused.ok, false);
  assert.equal(opened.length, 1);
  fs.writeFileSync(selected, profile.replace('invented=1', 'invented=2'));
  assert.equal((await call('open', body)).code, 'SOURCE_STALE');
  assert.equal(opened.length, 1);
});

// @test-kind security+contract: JSON request failures retain bounded distinct causes and redact query values without reading large or non-JSON bodies
test('JSON request failures retain bounded distinct causes and redact query values without reading large or non-JSON bodies', async () => {
  const { tab, panel } = await setup();
  let reads = 0;
  const bodies = new Map();
  let sequence = 0;
  const send = tab.cdp.send;
  tab.cdp.send = async (method, params) => {
    if (method === 'Network.getResponseBody') {
      reads++;
      return { body: JSON.stringify(bodies.get(params.requestId)), base64Encoded: false };
    }
    return send(method, params);
  };
  const response = (message, headers = { 'content-type': 'application/json', 'content-length': '100' }) => {
    const requestId = String(++sequence);
    bodies.set(requestId, { error: { message, innererror: { message: 'See /detail?token=private' } } });
    tab.cdp.emit('Network.requestWillBeSent', { requestId, request: { method: 'POST' } });
    tab.cdp.emit('Network.responseReceived', {
      requestId,
      response: { status: 400, url: ORIGIN + '/_api/items?secret=private', headers },
    });
    tab.cdp.emit('Network.loadingFinished', { requestId });
  };
  const reported = drawn(tab.page, (state) => state.problems.filter((item) => item.where).length >= 2);
  response('<img src=x onerror=alert(1)> Missing lookup');
  response('Different lookup');
  response('Large', { 'content-type': 'application/json', 'content-length': '40000' });
  response('HTML', { 'content-type': 'text/html', 'content-length': '100' });
  await reported;
  const issues = panel.stateFor(tab.page).problems;
  assert.equal(reads, 2);
  assert.equal(issues.filter((item) => item.where).length, 2);
  assert.ok(issues.some((item) => item.where.includes('<img src=x onerror=alert(1)> Missing lookup')));
  assert.ok(issues.every((item) => !JSON.stringify(item).includes('private')));
});

// @test-kind security+contract: URL-less browser console errors name only the page path
test('URL-less browser console errors name only the page path', async () => {
  const { tab, panel } = await setup();
  tab.page.emit('console', {
    type: () => 'error',
    text: () => 'Blocked by CORS policy',
    location: () => ({ url: '', lineNumber: 0, columnNumber: 0 }),
  });
  assert.equal(panel.stateFor(tab.page).problems.find((row) => row.type === 'console').where, '/scripts/');
});

// @test-kind contract: page source buttons distinguish root and language layers without changing a single-layer label
test('page source buttons distinguish root and language layers without changing a single-layer label', async () => {
  const own = createFixture();
  try {
    fs.writeFileSync(own.file('web-pages/about/About.webpage.custom_javascript.js'), 'console.log("root");');
    const root = own.file('web-pages/about/About.webpage.yml');
    const rootId = /adx_webpageid: (\S+)/.exec(fs.readFileSync(root, 'utf8'))[1];
    fs.appendFileSync(root, '\nadx_title: About Contoso\n');
    fs.writeFileSync(
      own.file('web-pages/about/content-pages/About.en-US.webpage.yml'),
      `adx_webpageid: about-en\nadx_name: About\nadx_rootwebpageid: ${rootId}\nadx_title: About Contoso\n`,
    );
    const b = fakeBrowser(),
      tab = b.openTab(ORIGIN + '/about-us/');
    const session = new OverlaySession({
      origin: ORIGIN,
      sourceDir: own.dir,
      site: { ...SITE, markup: { ...SITE.markup, kinds: [...SITE.markup.kinds, 'metadata-markup'] } },
      sourceMaps: false,
    });
    const panel = enablePanel(b.context, session);
    panels.push(panel);
    const labels = (named) =>
      panel
        .stateFor(tab.page)
        .page.sources.filter((row) => row.rel.endsWith(named))
        .map((row) => row.label)
        .sort();
    assert.deepEqual(labels('.js'), ['JavaScript (en-US)', 'JavaScript (root)']);
    assert.deepEqual(labels('#adx_title'), ['Page title (en-US)', 'Page title (root)']);
    const home = b.openTab(ORIGIN + '/');
    assert.ok(panel.stateFor(home.page).page.sources.some((row) => row.label === 'CSS (en-US)'));
    await panel.dispose();
  } finally {
    own.cleanup();
  }
});

// @test-kind contract: panel persistence separates actual browser roots and named profiles, and headless starts collapsed
test('panel persistence separates actual browser roots and named profiles, and headless starts collapsed', async () => {
  const first = await setup({}, { browser: { profile: 'shared', profileDir: 'browser-one' } });
  await first.call('ui', { open: true, tab: 'issues' });
  const second = await setup({}, { browser: { profile: 'shared', profileDir: 'browser-two' } });
  assert.notEqual(second.panel.stateFor(second.tab.page).ui.open, true);
  const resumed = await setup({}, { browser: { profile: 'shared', profileDir: 'browser-one' } });
  assert.equal(resumed.panel.stateFor(resumed.tab.page).ui.open, true);
  const automated = await setup({}, { browser: { profile: 'shared', profileDir: 'browser-one', headless: true } });
  assert.equal(automated.panel.stateFor(automated.tab.page).ui.open, false);
  assert.equal(first.panel.stateFor(first.tab.page).ui.open, true);
});

// @test-kind contract: default profile namespaces follow selected site and environment; attached sessions and launch overrides stay isolated
test('default profile namespaces follow selected site and environment; attached sessions and launch overrides stay isolated', async () => {
  const base = { browser: { profileDir: 'default-audit-profiles', headless: false } };
  const first = await setup({}, base);
  await first.call('ui', { open: true, tab: 'issues' });
  const otherEnv = await setup({}, { ...base, envName: 'other' });
  assert.notEqual(otherEnv.panel.stateFor(otherEnv.tab.page).ui.open, true);
  const resumed = await setup({}, base);
  assert.equal(resumed.panel.stateFor(resumed.tab.page).ui.open, true);
  const verification = await setup({}, base, { headless: true });
  assert.equal(
    verification.panel.stateFor(verification.tab.page).ui.open,
    false,
    'actual headless launch overrides configured headed defaults',
  );
  const temporary = await setup({}, base, { profileDir: path.join(stateDir, 'temporary-audit-browser') });
  assert.notEqual(temporary.panel.stateFor(temporary.tab.page).ui.open, true);
  const attached = { browser: { profileDir: 'default-audit-profiles', cdpUrl: 'http://127.0.0.1:9222' } };
  const before = fs.readdirSync(path.join(stateDir, 'panels')).sort();
  const attachedOne = await setup({}, attached);
  await attachedOne.call('ui', { open: true });
  const attachedTwo = await setup({}, attached);
  assert.notEqual(attachedTwo.panel.stateFor(attachedTwo.tab.page).ui.open, true);
  assert.deepEqual(
    fs.readdirSync(path.join(stateDir, 'panels')).sort(),
    before,
    'attached sessions without profile identity leave no state files',
  );
});

// @test-kind contract: selective CSS refresh preserves an unrelated tab's earlier pending save and baseline banner
test("selective CSS refresh preserves an unrelated tab's earlier pending save and baseline banner", async () => {
  const { b, tab, session, panel } = await setup();
  const home = b.openTab(`${ORIGIN}/`);
  const script = fx.file('web-pages/about/content-pages/About.en-US.webpage.custom_javascript.js');
  const asset = fx.file('web-files/app.js');
  session.emit('refreshed', { files: [asset], how: 'none', baselineChanged: true });
  const css = fx.file('web-pages/home/content-pages/Home.en-US.webpage.custom_css.css');
  session.emit('refreshed', {
    files: [css],
    how: 'css',
    pageResults: new Map([
      [home.page, { how: 'css', files: [css] }],
      [tab.page, { how: 'skipped', files: [] }],
    ]),
  });
  assert.deepEqual(panel.stateFor(tab.page).pending, [session.rel(asset)]);
  assert.equal(panel.stateFor(tab.page).pendingBaseline, true);
  assert.equal(panel.stateFor(tab.page).lastChange.how, 'skipped', 'an unrelated tab must not announce a reload');
  assert.deepEqual(
    panel.stateFor(home.page).pending,
    [session.rel(asset)],
    'CSS does not apply an earlier pending script save',
  );
  session.emit('refreshed', { files: [script], how: 'none' });
  assert.deepEqual(panel.stateFor(home.page).pending, [session.rel(asset)], 'paused reload only marks affected pages');
  session.emit('refreshed', { files: [], how: 'none', baselineChanged: true });
  assert.equal(panel.stateFor(home.page).pendingBaseline, true);
});

// @test-kind contract: a comparison lists changed lines with a little context and folds the rest
test('a comparison lists changed lines with a little context and folds the rest', () => {
  const before = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
  const changed = before.replace('line 15', 'line fifteen').replace('line 30', 'line 30\nline 31');
  const c = comparison(before, changed);
  assert.equal(c.added, 2);
  assert.equal(c.removed, 1);
  assert.deepEqual(
    c.lines.filter((l) => l[0] === '-'),
    [['-', 15, null, 'line 15']],
  );
  assert.deepEqual(
    c.lines.filter((l) => l[0] === '+'),
    [
      ['+', null, 15, 'line fifteen'],
      ['+', null, 31, 'line 31'],
    ],
  );
  assert.deepEqual(c.lines[0], ['@', null, null, '11 unchanged lines']);
  assert.deepEqual(c.lines[1], [' ', 12, 12, 'line 12']);
  assert.equal(comparison('a\r\nb\r\n', 'a\nb\n').lines.length, 0, 'line endings are not a difference');
});

// @test-kind contract: what a tab served from local sources is what its panel lists
test('what a tab served from local sources is what its panel lists', async () => {
  const { tab, panel, request } = await setup();
  const redrawn = drawn(tab.page, (state) => state.items.length > 0);
  await Promise.all([
    request(tab, 'r1', `${ORIGIN}/scripts/app.js`, { type: 'Script' }),
    request(tab, 'r2', `${ORIGIN}/scripts/app.js`, { type: 'Script' }),
  ]);
  await redrawn;
  const [item, ...more] = panel.stateFor(tab.page).items;
  assert.equal(more.length, 0);
  assert.deepEqual(
    { rel: item.rel, url: item.url, group: item.group, count: item.count, edited: item.edited },
    { rel: 'web-files/app.js', url: '/scripts/app.js', group: 'js', count: 2, edited: false },
  );
  assert.equal(panel.stateFor(tab.page).page.path, '/scripts');
  assert.equal(tab.page.drawn.items.length, 1, 'the tab was redrawn');
});

// @test-kind security+contract: the buttons only work for the panel itself
test('the buttons only work for the panel itself', async () => {
  const { call, session } = await setup();
  const refused = await call('mode', { online: true }, {});
  assert.equal(refused.status, 403);
  assert.equal(session.bypass, false);
  assert.equal((await call('nothing-like-this', {})).status, 403);
});

// @test-kind security+contract: a file opens in the editor at the line asked for, and only files of the sources do
test('a file opens in the editor at the line asked for, and only files of the sources do', async () => {
  const { call, opened } = await setup();
  assert.equal((await call('open', { rel: 'web-files/app.js', line: 7, col: 3 })).ok, true);
  assert.deepEqual(opened, [['code', fx.file('web-files/app.js'), 7, 3]]);
  assert.equal((await call('open', { rel: '../../outside.txt' })).ok, false);
  assert.equal((await call('open', { rel: 'web-files/missing.js' })).ok, false);
  assert.equal(opened.length, 1);
});

// @test-kind contract: a paused override shows the online file until it is switched back on
test('a paused override shows the online file until it is switched back on', async () => {
  const { b, tab, call, panel, request } = await setup();
  assert.equal((await call('toggle', { rel: 'web-files/app.js', off: true })).ok, true);
  await request(tab, 'r1', `${ORIGIN}/scripts/app.js`, { type: 'Script' });
  assert.deepEqual(
    b.answers('r1').map((a) => a.method),
    ['Fetch.continueRequest'],
  );
  assert.deepEqual(
    panel.stateFor(tab.page).paused.map((p) => p.rel),
    ['web-files/app.js'],
  );
  await call('toggle', { rel: 'web-files/app.js', off: false });
  await request(tab, 'r2', `${ORIGIN}/scripts/app.js`, { type: 'Script' });
  assert.equal(b.answers('r2')[0].method, 'Fetch.fulfillRequest');
});

// @test-kind contract: a panel request waits for the actual browser answer while script-source inspection is held
test('a panel request waits for the actual browser answer while script-source inspection is held', async (t) => {
  const { b, tab, session, request } = await setup();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const held = Promise.withResolvers();
  const entered = Promise.withResolvers();
  t.after(() => held.resolve());
  const sourceIndexFor = session.sourceInspector.sourceIndexFor.bind(session.sourceInspector);
  t.mock.method(session.sourceInspector, 'sourceIndexFor', async (...args) => {
    entered.resolve();
    await held.promise;
    return sourceIndexFor(...args);
  });
  let completed = false;
  const answer = request(tab, 'held-script', `${ORIGIN}/scripts/app.js`, { type: 'Script' }).then((answers) => {
    completed = true;
    return answers;
  });
  await entered.promise;
  // Reproduce the old fixed wait without allowing the asynchronous proof to finish.
  t.mock.timers.tick(30);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(completed, false, 'starting asynchronous source inspection is not a browser answer');
  assert.deepEqual(b.answers('held-script'), []);
  held.resolve();
  const answers = await answer;
  assert.equal(answers.length, 1);
  assert.equal(answers[0].method, 'Fetch.fulfillRequest');
  assert.equal(Buffer.from(answers[0].body, 'base64').toString(), fs.readFileSync(fx.file('web-files/app.js'), 'utf8'));
});

// @test-kind contract: online mode overrides nothing, and the panel still answers
test('online mode overrides nothing, and the panel still answers', async () => {
  const { b, tab, call, panel, request } = await setup();
  await call('mode', { online: true });
  await Promise.all([
    request(tab, 'r1', `${ORIGIN}/scripts/app.js`, { type: 'Script' }),
    request(tab, 'r2', `${ORIGIN}/`, { type: 'Document' }),
  ]);
  assert.deepEqual(
    b.answers('r1').map((a) => a.method),
    ['Fetch.continueRequest'],
  );
  assert.deepEqual(
    b.answers('r2').map((a) => a.method),
    ['Fetch.continueRequest'],
  );
  assert.equal(panel.stateFor(tab.page).online, true);
  await call('mode', { online: false });
  await request(tab, 'r3', `${ORIGIN}/scripts/app.js`, { type: 'Script' });
  assert.equal(b.answers('r3')[0].method, 'Fetch.fulfillRequest');
});

// @test-kind contract: a web file is compared with what the environment serves
test('a web file is compared with what the environment serves', async () => {
  const { call } = await setup({ [`${ORIGIN}/scripts/app.js`]: { body: 'console.log("online app");\n' } });
  const diff = await call('diff', { rel: 'web-files/app.js', url: '/scripts/app.js' });
  assert.equal(diff.ok, true);
  assert.equal(diff.against, 'deployed');
  assert.deepEqual(
    diff.lines.filter((l) => l[0] !== ' '),
    [
      ['-', 1, null, 'console.log("online app");'],
      ['+', null, 1, 'console.log("app");'],
    ],
  );
});

// @test-kind contract: scope and live reload are switched while the loop runs; the position is remembered
test('scope and live reload are switched while the loop runs; the position is remembered', async () => {
  const { call, session, panel, tab } = await setup();
  await call('scope', { scope: 'changed' });
  assert.equal(session.cfg.site.scope, 'changed');
  assert.equal(session.resolver.resolve('/scripts/app.js'), null, 'nothing is changed against the baseline');
  assert.equal((await call('scope', { scope: 'everything' })).ok, false);
  await call('live', { on: false });
  assert.equal(session.liveReload, false);
  await call('ui', { pos: { h: 'right', v: 'top', dx: 20, dy: 30 }, hidden: true, somethingElse: 1 });
  assert.deepEqual(panel.stateFor(tab.page).ui, { pos: { h: 'right', v: 'top', dx: 20, dy: 30 }, hidden: true });
  const restarted = await setup();
  assert.equal(panelVisibilityNotice(restarted.panel), null, 'a fresh session starts independently');
  assert.equal(panel.stateFor(tab.page).ui.hidden, true);
});

// @test-kind security+contract: lookalike portal origins receive neither the panel nor its token
test('lookalike portal origins receive neither the panel nor its token', async () => {
  const { b, panel } = await setup();
  for (const url of [`${ORIGIN}.evil.test/`, `${ORIGIN}:444/`, 'about:blank']) {
    const tab = b.openTab(url);
    await panel.draw(tab.page);
    assert.equal(tab.page.drawn, null);
  }
});

// @test-kind contract: panel state exposes configured destinations while retaining the active session identity
test('panel state exposes configured destinations while retaining the active session identity', async () => {
  const { session, tab, panel } = await setup();
  session.cfg.devTargets = [
    {
      siteName: 'other',
      envName: 'test',
      origin: 'https://other.example',
      startPath: '/home/',
      caution: true,
      privateConfig: 'excluded',
    },
  ];
  const state = panel.stateFor(tab.page);
  assert.equal(state.origin, ORIGIN);
  assert.equal(state.site, 'test');
  assert.equal(state.env, 'dev');
  assert.deepEqual(state.targets, [
    { siteName: 'other', envName: 'test', origin: 'https://other.example', startPath: '/home/', caution: true },
  ]);
});

/** A Mirage answering the panel's admin requests from a synthetic report. */
function fakeMirage(b, { report, status = {}, personas = null, onWrite } = {}) {
  const calls = [];
  const response = (value, code = 200) => ({ ok: () => code < 400, status: () => code, json: async () => value });
  b.context.request.get = async (url) => {
    calls.push(['GET', String(url)]);
    if (String(url).includes('/page-resources?')) return response(structuredClone(report));
    if (String(url).includes('/personas'))
      return personas ? response(personas) : response({ error: { message: 'missing' } }, 404);
    if (String(url).includes('/status'))
      return response({
        csrf: 'panel-csrf',
        site: 'Test',
        format: 'standard',
        sourceDir: fx.dir,
        revision: 7,
        sourceFingerprint: 'f'.repeat(64),
        diagnostics: { total: 3 },
        identity: { name: 'Anonymous', roles: [] },
        permissionMode: 'enforce',
        presets: [{ id: 'demo', name: 'Demo' }],
        scenarios: [{ id: 'reviewer', name: 'Reviewer' }],
        ...status,
      });
    return response({}, 404);
  };
  b.context.request.fetch = async (url, options = {}) => {
    calls.push([options.method, String(url), options.headers?.['x-sim-csrf'], options.data]);
    const result = onWrite
      ? await onWrite(String(url), options)
      : { status: 200, body: { identity: { name: 'Switched' } } };
    return response(result.body, result.status);
  };
  return calls;
}

// @test-kind contract: the panel reads a Mirage status from the one documented route (mirage/docs/sim-administration.md)
test('a Mirage that does not answer the status route is asked no other one', async () => {
  const { b, call } = await setup({}, { origin: 'http://127.0.0.1:8910', mirage: true });
  const asked = [];
  b.context.request.get = async (url) => {
    asked.push(new URL(url).pathname);
    return { ok: () => false, status: () => 404, json: async () => ({}) };
  };
  await call('tweaks');
  assert.ok(asked.includes('/_sim/api/status'));
  assert.deepEqual(
    asked.filter((route) => route.startsWith('/__sim/') || route.endsWith('/state')),
    [],
  );
});

// @test-kind contract: panel requests release Playwright responses even on malformed JSON or a write retry, and each admin read asks one address once.
test('the local panel releases admin responses while the browser context stays open', async () => {
  const { b, call } = await setup({}, { origin: 'http://127.0.0.1:8910', mirage: true });
  let writes = 0;
  const history = [];
  function response(pathname, status, body) {
    const record = { pathname, disposed: 0 };
    history.push(record);
    return {
      status: () => status,
      ok: () => status === 200,
      json: async () => {
        assert.equal(record.disposed, 0, 'body read before disposal');
        if (body === undefined) throw new SyntaxError('invalid JSON');
        return body;
      },
      dispose: async () => record.disposed++,
    };
  }
  b.context.request.get = async (url) => {
    const { pathname } = new URL(url);
    if (pathname.endsWith('/status'))
      return response(pathname, 200, { csrf: 'panel-csrf', sceneCount: 1, presets: [{ id: 'demo', name: 'Demo' }] });
    if (pathname.endsWith('/scenes')) return response(pathname, 200, { scenes: [] });
    if (pathname.endsWith('/personas')) return response(pathname, 200, { enabled: false, contacts: [] });
    if (pathname.endsWith('/session/preview')) return response(pathname, 200);
    if (pathname === '/_sim/api/session') return response(pathname, 200, { signedIn: true });
    return response(pathname, 404);
  };
  b.context.request.fetch = async (url) =>
    ++writes === 1
      ? response(url, 403, { error: 'CSRF expired' })
      : response(url, 409, { error: 'Configuration changed' });
  const first = await call('tweaks');
  assert.equal(first.session.signedIn, true);
  assert.equal(first.preview, null);
  const reads = history.map(({ pathname }) => pathname);
  assert.deepEqual(
    reads.filter((pathname) => !pathname.startsWith('/_sim/api/')),
    [],
  );
  assert.deepEqual((await call('scenes', { refresh: true })).scenes, []);
  assert.equal((await call('permissions', { mode: 'enforce' })).error, 'Configuration changed');
  assert.equal(writes, 2);
  assert.equal((await call('preset', { id: 'demo' })).ok, false);
  assert.equal(writes, 3);
  assert.deepEqual(
    history.filter(({ disposed }) => disposed !== 1),
    [],
  );
});

test('Mirage inspection: redraws carry a compact summary; the Inspect report arrives on request with openable portal and Solution sources', async () => {
  const { b, tab, session, panel, call, opened } = await setup();
  const solution = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-solution-'));
  const outside = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-unlisted-'));
  try {
    const entity = path.join(solution, 'Entities', 'contact', 'Entity.xml');
    fs.mkdirSync(path.dirname(entity), { recursive: true });
    fs.writeFileSync(
      entity,
      '<Entity>\n  <attributes>\n    <attribute>\n      <LogicalName>fullname</LogicalName>\n    </attribute>\n  </attributes>\n</Entity>\n',
    );
    fs.writeFileSync(path.join(outside, 'secret.xml'), '<secret/>');
    session.cfg.mirage = true;
    session.cfg.mirageSourceRoots = [fx.dir, solution];
    const report = {
      path: '/scripts',
      sourceRoots: [fx.dir, solution, outside],
      page: {
        name: 'Scripts',
        pageName: 'Scripts',
        url: '/scripts/',
        sourceFile: fx.file('web-pages/scripts/Scripts.webpage.yml'),
        access: { allowed: true, rules: [] },
      },
      pageTemplate: null,
      webTemplates: [
        { kind: 'web-template', name: 'Header', relativePath: 'web-templates/header/Header.webtemplate.yml' },
      ],
      snippets: [],
      siteSettings: [],
      forms: [],
      views: [],
      columns: [{ entity: 'contact', name: 'fullname', sourceFile: entity }],
      tables: [
        {
          kind: 'table',
          name: 'contact',
          logicalName: 'contact',
          sourceFile: entity,
          sourceFiles: [entity, path.join(outside, 'secret.xml')],
        },
      ],
      components: [],
      usages: [],
      dependencies: [],
      unresolved: [],
      templateChain: [],
      related: {
        weblinks: [],
        sitemarkers: [],
        redirects: [],
        shortcuts: [{ name: 'Elsewhere', sourceFile: path.join(outside, 'secret.xml') }],
      },
    };
    fakeMirage(b, { report });
    const loaded = drawn(tab.page, settled);
    session.emit('hit', { page: tab.page, navigation: true });
    await loaded;
    const state = panel.stateFor(tab.page);
    assert.equal(state.mirage.active, true);
    assert.equal(state.git, null, 'Mirage pages do not advertise a Git deployment baseline');
    assert.equal(state.mirage.counts.templates, 1);
    assert.equal(state.mirage.counts.tables, 1);
    assert.equal(state.mirage.status.revision, 7);
    assert.equal(state.mirage.status.diagnostics, 3);
    assert.equal(state.mirage.report, undefined, 'the full report is not part of every redraw');
    assert.equal(JSON.stringify(state).includes('panel-csrf'), false, 'the admin token never reaches the page state');
    const inspected = await call('inspect');
    assert.equal(inspected.ok, true);
    assert.equal(inspected.version, state.mirage.version);
    assert.equal(inspected.report.webTemplates[0].ref, 'web-templates/header/Header.webtemplate.yml');
    const table = inspected.report.tables[0];
    assert.equal(table.ref, `@${path.basename(solution)}/Entities/contact/Entity.xml`);
    assert.equal(table.sourceRefs.length, 1, 'layers outside the launched roots get no reference');
    assert.equal(inspected.report.related.shortcuts[0].ref, undefined);
    assert.equal(JSON.stringify(inspected).includes('panel-csrf'), false);
    assert.equal((await call('open', { rel: 'web-templates/header/Header.webtemplate.yml' })).ok, true);
    assert.equal(opened.at(-1)[1], fx.file('web-templates/header/Header.webtemplate.yml'));
    assert.equal((await call('open', { rel: table.ref, find: '<LogicalName>fullname</LogicalName>' })).ok, true);
    assert.deepEqual(
      opened.at(-1).slice(1, 3),
      [fs.realpathSync.native(entity), 4],
      'a Solution file opens at the reported column',
    );
    assert.equal(
      (await call('open', { rel: 'web-pages/about/About.webpage.yml' })).ok,
      false,
      'opening is limited to descriptors reported for this page',
    );
    assert.equal(
      (await call('open', { rel: `@${path.basename(outside)}/secret.xml` })).ok,
      false,
      'unlaunched roots stay closed even when the report names them',
    );
  } finally {
    fs.rmSync(solution, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('Mirage tweaks read personas lazily and write through the CSRF-protected admin API, retrying once for a restarted runtime', async () => {
  const { b, tab, session, call } = await setup({}, { origin: 'http://127.0.0.1:8765' });
  assert.equal((await call('persona', { contactId: 'alex' })).ok, false, 'overlay sessions have no Mirage tweaks');
  session.cfg.mirage = true;
  let rejectOnce = true;
  const calls = fakeMirage(b, {
    report: {
      path: '/scripts',
      page: null,
      webTemplates: [],
      snippets: [],
      siteSettings: [],
      forms: [],
      views: [],
      tables: [{ logicalName: 'contact' }],
      columns: [],
      components: [],
      unresolved: [],
    },
    personas: {
      identity: { contactId: null, name: 'Anonymous', roles: [] },
      personas: [
        { contactId: 'alex', name: 'Alex Local', roles: ['Member'], active: true, accountId: 'secret-account' },
      ],
      permissionMode: 'enforce',
    },
    onWrite: async (url) => {
      if (url.endsWith('/personas/select') && rejectOnce) {
        rejectOnce = false;
        return { status: 403, body: { error: { message: 'Missing simulator CSRF token.' } } };
      }
      if (url.includes('/presets/missing/')) return { status: 404, body: { error: { message: 'Preset not found.' } } };
      return { status: 200, body: { identity: { name: 'Alex Local' } } };
    },
  });
  const loaded = drawn(tab.page, settled);
  session.emit('hit', { page: tab.page, navigation: true });
  await loaded;
  const tweaks = await call('tweaks');
  assert.equal(tweaks.ok, true);
  assert.deepEqual(tweaks.personas, [
    { contactId: 'alex', name: 'Alex Local', roles: ['Member'], active: true, group: '__other' },
  ]);
  await call('tweaks', { allPersonaGroups: true });
  assert.deepEqual(
    calls.filter(([, url]) => url.includes('/personas')).map(([, url]) => new URL(url).search),
    ['', '?personaGroups=all'],
    'the list of the startup profile, then the one of every group',
  );
  assert.equal(tweaks.personas[0].accountId, undefined, 'unstructured legacy internals stay out of the picker payload');
  assert.deepEqual(
    tweaks.presets.map((preset) => preset.id),
    ['demo'],
  );
  assert.deepEqual(
    tweaks.scenarios.map((scenario) => scenario.id),
    ['reviewer'],
  );
  assert.deepEqual(tweaks.tables, ['contact']);
  assert.equal(JSON.stringify(tweaks).includes('panel-csrf'), false);
  const switched = await call('persona', { contactId: 'alex' });
  assert.equal(switched.ok, true);
  const writes = calls.filter(([method]) => method && method !== 'GET');
  assert.deepEqual(
    writes.slice(0, 2).map(([method, url, csrf, data]) => [method, new URL(url).pathname, csrf, data]),
    [
      ['POST', '/_sim/api/personas/select', 'panel-csrf', '{"contactId":"alex"}'],
      ['POST', '/_sim/api/personas/select', 'panel-csrf', '{"contactId":"alex"}'],
    ],
  );
  assert.equal((await call('persona', { contactId: null })).ok, true, 'anonymous is a valid persona');
  assert.equal((await call('persona', { contactId: 42 })).ok, false);
  assert.equal((await call('permissions', { mode: 'permissive' })).ok, true);
  assert.equal((await call('permissions', { mode: 'everything' })).ok, false);
  assert.equal((await call('preset', { id: 'demo' })).ok, true);
  const missing = await call('preset', { id: 'missing' });
  assert.deepEqual([missing.ok, missing.error], [false, 'Preset not found.']);
  assert.equal((await call('preset', { id: '../escape' })).ok, false);
  assert.equal((await call('scenario', { id: 'reviewer' })).ok, true);
  const routes = calls
    .filter(([method]) => method && method !== 'GET')
    .map(([method, url, , data]) => `${method} ${new URL(url).pathname} ${data ?? ''}`);
  assert.ok(routes.includes('PATCH /_sim/api/config {"permissionMode":"permissive"}'));
  assert.ok(routes.includes('POST /_sim/api/presets/demo/apply {}'));
  assert.ok(routes.includes('POST /_sim/api/scenarios/reviewer/apply {}'));
});

const presetOrigin = 'http://127.0.0.1:8910';
const presetStatus = () => ({
  presetRevision: 'private-runtime:1:0',
  startupPreset: { name: 'orders', mode: 'bootstrap', applied: false, extra: 'secret-field' },
  lastAppliedPreset: { id: 'orders', via: 'manual', configurationPreset: 'staff', token: 'secret-field' },
  simulation: { level: 'simulation', recordPersistence: 'pack-data-files' },
  presets: [
    {
      id: 'orders',
      name: 'Sales',
      description: 'Review returns. token=hidden-value',
      source: 'builtin',
      pack: 'orders-pack',
      configurationPreset: 'staff',
      tables: ['secret-field'],
    },
    { id: 'gone', name: 'Sales', source: 'stored', unavailable: true, unavailableReason: 'Module missing' },
    { id: 'disabled', available: false },
    { id: 'duplicate', name: 'First' },
    { id: 'duplicate', name: 'Second' },
    { id: 'odd', name: { text: 'secret-field' }, configurationPreset: { token: 'secret-field' } },
    { id: 'panel-csrf', name: 'Do not publish' },
    { id: 'bad-link', configurationPreset: 'panel-csrf' },
  ],
});

// @test-kind security+contract: the picker receives descriptive metadata only and verifies the reviewed target on apply.
test('preset discovery preserves unavailable choices, redacts metadata and rejects stale or ambiguous writes', async () => {
  const { b, call } = await setup({}, { origin: presetOrigin, mirage: true });
  const status = presetStatus();
  const calls = fakeMirage(b, {
    status,
    onWrite: async () => ({
      status: 200,
      body: {
        lastAppliedPreset: { id: 'orders', via: 'manual', configurationPreset: 'staff' },
        presetRevision: 'next',
        tables: ['secret-field'],
      },
    }),
  });
  const choices = await call('tweaks');
  assert.equal(choices.ok, true);
  assert.equal(choices.presets.find((item) => item.id === 'gone')?.reason, 'Module missing');
  assert.equal(choices.presets.find((item) => item.id === 'orders').pack, 'orders-pack');
  assert.equal(choices.presets.find((item) => item.id === 'orders').configurationPreset, 'staff');
  assert.equal(
    choices.presets.some((item) => item.id === 'duplicate' && !item.unavailable),
    false,
  );
  assert.doesNotMatch(JSON.stringify(choices), /panel-csrf|secret-field|hidden-value|private-runtime/);
  const { version, target, persistence, startupPreset, lastAppliedPreset } = choices.presetContext;
  assert.match(target, /Test.*127\.0\.0\.1:8910/);
  assert.match(persistence, /DATA/);
  assert.deepEqual(startupPreset, { name: 'orders', mode: 'bootstrap', applied: false });
  assert.equal(lastAppliedPreset.applyConfiguration, true);
  const write = (body) => call('preset', { id: 'orders', version, ...body });
  for (const bad of [
    { id: 'duplicate' },
    { id: 'gone' },
    { id: 'disabled' },
    { id: '..' },
    { id: 'odd', applyConfiguration: true },
    { applyConfiguration: 'false' },
    { version: undefined },
    { version: 'other' },
  ])
    assert.equal((await write(bad)).ok, false);
  status.presetRevision = 'changed';
  assert.equal((await write({})).ok, false);
  assert.equal(
    calls.some(([method]) => method === 'POST'),
    false,
  );
  const fresh = await call('tweaks');
  const result = await write({ version: fresh.presetContext.version, applyConfiguration: true });
  assert.equal(result.ok, true);
  assert.doesNotMatch(JSON.stringify(result), /secret-field/);
  const writes = calls.filter(([method]) => method === 'POST');
  assert.equal(writes.length, 1);
  const [, url, csrf, raw] = writes[0];
  assert.equal(csrf, 'panel-csrf');
  assert.equal(new URL(url).searchParams.get('summary'), '1');
  assert.equal(new URL(url).searchParams.get('receipt'), '1');
  assert.deepEqual(JSON.parse(raw), { presetRevision: 'changed', applyConfiguration: true });
});

// @test-kind security: a panel cannot send a preset to a remote origin, retry against a restarted runtime or return admin errors verbatim.
test('preset actions stay local, do not replay on CSRF rejection and report failed reads safely', async () => {
  const live = await setup();
  const external = fakeMirage(live.b);
  assert.equal((await live.call('preset', { id: 'demo' })).ok, false);
  live.session.cfg.mirage = true;
  assert.equal((await live.call('preset', { id: 'demo' })).ok, false);
  assert.equal(external.length, 0);
  const { b, call } = await setup({}, { origin: presetOrigin, mirage: true });
  const status = presetStatus();
  const writes = fakeMirage(b, {
    status,
    onWrite: async () => ({ status: 403, body: { error: { message: 'Missing simulator CSRF token. panel-csrf' } } }),
  });
  const { presetContext } = await call('tweaks');
  const result = await call('preset', { id: 'orders', version: presetContext.version });
  assert.equal(result.ok, false);
  assert.doesNotMatch(result.error, /panel-csrf/);
  assert.equal(writes.filter(([method]) => method === 'POST').length, 1);
  b.context.request.get = async () => {
    throw new Error('secret-field');
  };
  const read = await call('preset', { id: 'orders', version: presetContext.version });
  assert.equal(read.ok, false);
  assert.doesNotMatch(read.error, /secret-field/);
  assert.equal(writes.filter(([method]) => method === 'POST').length, 1);
  const failed = await call('tweaks');
  assert.equal(failed.ok, false);
  assert.doesNotMatch(JSON.stringify(failed), /secret-field/);
});

// @test-kind security: reusing the same address for a different profile never retargets a running panel.
test('preset review remains bound to the launched Mirage instance even after a refresh', async () => {
  const { b, call } = await setup(
    {},
    {
      origin: presetOrigin,
      mirage: true,
      mirageSession: { pid: 7, instanceId: 'first' },
      sourceSelection: { name: 'dev' },
    },
  );
  const status = { ...presetStatus(), instance: { pid: 7, id: 'first' } };
  const calls = fakeMirage(b, { status });
  const initial = await call('tweaks');
  assert.equal(initial.presets.find((item) => item.id === 'orders').unavailable, undefined);
  status.instance.id = 'second';
  const refreshed = await call('tweaks');
  assert.match(refreshed.presets.find((item) => item.id === 'orders').reason, /reopen/i);
  assert.equal((await call('preset', { id: 'orders', version: refreshed.presetContext.version })).ok, false);
  assert.equal(
    calls.some(([method]) => method === 'POST'),
    false,
  );
  assert.match(initial.presetContext.target, /dev/);
});

// @test-kind security: older launch records may identify a process without an instance ID.
test('a legacy launch cannot apply to a different process advertising the same presets', async () => {
  const { b, call } = await setup({}, { origin: presetOrigin, mirage: true, mirageSession: { pid: 7 } });
  const status = { ...presetStatus(), instance: { pid: 8, id: 'new' } };
  const calls = fakeMirage(b, { status });
  const refreshed = await call('tweaks');
  assert.match(refreshed.presets.find((item) => item.id === 'orders').reason, /reopen/i);
  assert.equal((await call('preset', { id: 'orders', version: refreshed.presetContext.version })).ok, false);
  assert.equal(
    calls.some(([method]) => method === 'POST'),
    false,
  );
});

// @test-kind contract: unknown history is distinct from no startup selection and unverifiable replies never report success.
test('preset history distinguishes missing metadata and a missing receipt from an empty selection', async () => {
  const { b, call } = await setup({}, { origin: presetOrigin, mirage: true });
  const status = {};
  fakeMirage(b, { status, onWrite: async () => ({ status: 200, body: { ok: false } }) });
  const legacy = (await call('tweaks')).presetContext;
  assert.equal(legacy.startupPreset, undefined);
  assert.equal(legacy.lastAppliedPreset, undefined);
  assert.equal((await call('preset', { id: 'demo', version: legacy.version })).ok, false);
  fakeMirage(b, { status });
  status.startupPreset = { name: null, mode: 'always', applied: false };
  status.lastAppliedPreset = null;
  status.presetRevision = 'current';
  const empty = (await call('tweaks')).presetContext;
  assert.equal(empty.startupPreset, null);
  assert.equal(empty.lastAppliedPreset, null);
  const result = await call('preset', { id: 'demo', version: empty.version });
  assert.equal(result.ok, false);
  assert.match(result.error, /confirm/);
  status.startupPreset = { name: 'demo', mode: { value: 'secret-field' } };
  status.lastAppliedPreset = { id: 'demo', via: 'secret-field' };
  assert.doesNotMatch(JSON.stringify(await call('tweaks')), /secret-field/);
  status.presets = {};
  assert.equal((await call('tweaks')).ok, false);
});

// @test-kind contract: a Mirage reset applies the startup preset again, and the picker names that
test('the preset picker shows a preset that a reset applied', async () => {
  const { b, call } = await setup({}, { origin: presetOrigin, mirage: true });
  fakeMirage(b, { status: { ...presetStatus(), lastAppliedPreset: { id: 'orders', via: 'reset' } } });
  const { presetContext } = await call('tweaks');
  assert.deepEqual([presetContext.lastAppliedPreset.id, presetContext.lastAppliedPreset.via], ['orders', 'reset']);
});

// @test-kind contract: Mirage administration pages are neither decorated nor inspected
test('Mirage administration pages are neither decorated nor inspected', async () => {
  const { b, tab, session, panel } = await setup();
  session.cfg.mirage = true;
  const calls = fakeMirage(b, { report: { path: '/', page: null } });
  const admin = b.openTab(`${ORIGIN}/_sim/#records`);
  session.emit('hit', { page: admin.page, navigation: true });
  assert.equal(calls.length, 0);
  // A portal tab hit afterwards bounds the admin hit: any redraw or inspection
  // the admin hit had scheduled would have run before this tab's settled draw.
  const control = drawn(tab.page, settled);
  session.emit('hit', { page: tab.page, navigation: true });
  await control;
  await panel.draw(admin.page);
  assert.equal(admin.page.drawn, null);
  assert.deepEqual(
    calls.filter(([, url]) => url.includes('/page-resources?')).map(([, url]) => new URL(url).searchParams.get('path')),
    ['/scripts/'],
    'only the portal tab is inspected',
  );
});

// @test-kind contract: Mirage inspections of one tab coalesce while a request is running
test('Mirage inspections of one tab coalesce while a request is running', async () => {
  const { b, tab, session, panel } = await setup();
  session.cfg.mirage = true;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const calls = fakeMirage(b, { report: { path: '/scripts', page: null } });
  const get = b.context.request.get;
  b.context.request.get = async (url, options) => {
    await gate;
    return get(url, options);
  };
  const loaded = drawn(tab.page, settled);
  for (let n = 0; n < 5; n++) session.emit('hit', { page: tab.page, navigation: true });
  release();
  await loaded;
  assert.equal(
    calls.filter(([, url]) => url.includes('/page-resources?')).length,
    2,
    'one running request plus one rerun',
  );
  assert.equal(panel.stateFor(tab.page).mirage.active, true);
});

// @test-kind contract: a runtime read that fails every immediate attempt must be read again by the next navigation, not stay inactive
test('a Mirage runtime read that fails every immediate attempt is read again by the next navigation', async () => {
  const { b, tab, session } = await setup();
  session.cfg.mirage = true;
  fakeMirage(b, { report: { path: '/scripts', page: null } });
  const get = b.context.request.get;
  let failing = true;
  let statusReads = 0;
  b.context.request.get = async (url, options) => {
    if (failing && String(url).includes('/status')) {
      statusReads += 1;
      throw new Error('socket hang up');
    }
    return get(url, options);
  };
  const stored = drawn(tab.page, (state) => state.mirage?.active === false);
  session.emit('hit', { page: tab.page, navigation: true });
  await stored;
  assert.equal(statusReads, 3, 'the immediate attempts all failed and stored an inactive runtime');
  failing = false;
  const recovered = drawn(tab.page, (state) => state.mirage?.active === true);
  session.emit('hit', { page: tab.page, navigation: true });
  await recovered;
  assert.equal(statusReads, 3, 'the next navigation reached the status read without another failure');
});

// @test-kind contract: a runtime read that fails once is read again at once, and no inactive runtime is ever drawn
test('a Mirage runtime read that fails once is read again at once and stores the runtime', async () => {
  const { b, tab, session } = await setup();
  session.cfg.mirage = true;
  fakeMirage(b, { report: { path: '/scripts', page: null } });
  const get = b.context.request.get;
  let statusReads = 0;
  b.context.request.get = async (url, options) => {
    if (String(url).includes('/status')) {
      statusReads += 1;
      if (statusReads === 1) throw new Error('socket hang up');
    }
    return get(url, options);
  };
  const shown = [];
  const recovered = drawn(tab.page, (state) => {
    shown.push(state.mirage?.active);
    return state.mirage?.active === true;
  });
  session.emit('hit', { page: tab.page, navigation: true });
  await recovered;
  assert.deepEqual(
    shown.filter((active) => active === false),
    [],
    'no drawn state showed the failed read as an inactive runtime',
  );
  assert.equal(statusReads, 2, 'the failed read was read again once');
});

// @test-kind contract: a runtime read that used up the read guard period is not read again but stored as the failure
test('a Mirage runtime read that used up its guard is not read again', async (t) => {
  const { b, tab, session } = await setup();
  session.cfg.mirage = true;
  t.mock.timers.enable({ apis: ['Date'] });
  fakeMirage(b, { report: { path: '/scripts', page: null } });
  const get = b.context.request.get;
  let statusReads = 0;
  b.context.request.get = async (url, options) => {
    if (String(url).includes('/status')) {
      statusReads += 1;
      t.mock.timers.tick(60_000);
      throw new Error('socket hang up');
    }
    return get(url, options);
  };
  const stored = drawn(tab.page, (state) => state.mirage?.active === false);
  session.emit('hit', { page: tab.page, navigation: true });
  await stored;
  assert.equal(statusReads, 1, 'the read that used up the guard period was not read again');
});

// @test-kind contract: a pending Mirage status read stores no inactive runtime, and its answer stores the runtime
test('a pending Mirage status read stores no inactive runtime, and its answer stores the runtime', async () => {
  const { b, tab, session, panel } = await setup();
  session.cfg.mirage = true;
  fakeMirage(b, { report: { path: '/scripts', page: null } });
  const get = b.context.request.get;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  b.context.request.get = async (url, options) => {
    if (String(url).includes('/status')) await gate;
    return get(url, options);
  };
  const stored = drawn(tab.page, (state) => state.mirage?.loading === false);
  const pendingDraw = drawn(tab.page, (state) => state.mirage?.loading === true);
  session.emit('hit', { page: tab.page, navigation: true });
  const shown = await pendingDraw;
  assert.notEqual(shown.mirage.active, false, 'a pending read stores no inactive runtime');
  release();
  await stored;
  assert.equal(panel.stateFor(tab.page).mirage.active, true, 'the answer stores the runtime');
});

// @test-kind contract: a failed Mirage status read stores the failure in place of the runtime the page had
test('a Mirage status read that fails replaces the runtime the page had with the failure', async () => {
  const { b, tab, session, panel } = await setup();
  session.cfg.mirage = true;
  fakeMirage(b, { report: { path: '/scripts', page: null } });
  const get = b.context.request.get;
  const loaded = drawn(tab.page, (state) => state.mirage?.loading === false && state.mirage?.active === true);
  session.emit('hit', { page: tab.page, navigation: true });
  await loaded;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  b.context.request.get = async (url, options) => {
    if (String(url).includes('/status')) {
      await gate;
      throw new Error('socket hang up');
    }
    return get(url, options);
  };
  const failed = drawn(tab.page, (state) => state.mirage?.loading === false);
  session.emit('hit', { page: tab.page, navigation: true });
  release();
  await failed;
  const runtime = panel.stateFor(tab.page).mirage;
  assert.equal(runtime.active, false, 'a failed read replaces the stored runtime with an inactive one');
  assert.equal(typeof runtime.error, 'string', 'the failure is stored as the error of the runtime');
});

// @test-kind contract: inspection summaries expose cold loading and clear progress after a failed metadata read
test('inspection summaries expose cold loading and clear progress after a failed metadata read', async () => {
  const { b, session, panel } = await setup();
  session.cfg.mirage = true;
  const tab = b.openTab(`${ORIGIN}/about-us/`);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  b.context.request.get = async () => {
    await gate;
    throw new Error('Metadata unavailable');
  };
  const loaded = drawn(tab.page, settled);
  session.emit('hit', { page: tab.page, navigation: true });
  const pending = panel.stateFor(tab.page).inspection;
  assert.equal(pending.loading, true);
  assert.ok(pending.loadingId > 0);
  assert.equal(pending.version, 0, 'a pending report must not advertise a usable version');
  assert.match(pending.phase, /Reading local runtime metadata/);
  release();
  await loaded;
  const failed = panel.stateFor(tab.page).inspection;
  assert.equal(failed.loading, false);
  assert.equal(failed.active, false);
  assert.match(failed.error, /Metadata unavailable/);
  assert.equal(failed.phase, null);
  assert.equal(failed.loadingId, null);
});

// @test-kind contract: detailed inspection publishes progress while matching the DOM and clears it on success or failure
test('detailed inspection publishes progress while matching the DOM and clears it on success or failure', async () => {
  const { b, tab, session, panel, call } = await setup();
  session.cfg.mirage = true;
  fakeMirage(b, { report: { path: '/scripts', page: null } });
  const loaded = drawn(tab.page, settled);
  session.emit('hit', { page: tab.page, navigation: true });
  await loaded;
  const evaluate = tab.page.evaluate;
  for (const fail of [false, true]) {
    let release, entered;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const matching = new Promise((resolve) => {
      entered = resolve;
    });
    tab.page.evaluate = async (fn, data) => {
      if (fn?.name === 'inspectRenderedPage') {
        entered();
        await gate;
        if (fail) throw new Error('Page context changed');
        return { assets: [], controls: [] };
      }
      return evaluate(fn, data);
    };
    const request = call('inspect');
    await matching;
    assert.equal(panel.stateFor(tab.page).inspection.loading, true);
    assert.match(panel.stateFor(tab.page).inspection.phase, /Matching rendered elements/);
    const loadingId = panel.stateFor(tab.page).inspection.loadingId;
    release();
    const answer = await request;
    assert.equal(answer.ok, true, 'unavailable DOM evidence can fall back to local source evidence');
    assert.equal(
      answer.report.inputLimits.renderedReadFailed,
      fail,
      'the report says whether the page itself was read',
    );
    assert.equal(answer.loadingId, loadingId, 'the completed response identifies its loading operation');
    assert.equal(panel.stateFor(tab.page).inspection.loading, false);
    assert.equal(panel.stateFor(tab.page).inspection.phase, null);
  }
  tab.page.evaluate = evaluate;
});

// @test-kind contract: a page error keeps a bounded text and the place of its first call
test('a page error with a very long message is bounded and keeps the place it was thrown', async () => {
  const { tab, panel } = await setup();
  const problems = () => panel.stateFor(tab.page).problems;
  const thrown = (message, calls) => Object.assign(new Error(message), { stack: `Error: ${message}${calls}` });
  const answer = `answer of https://other.example/service:1:2 ${'x'.repeat(100_000)}`;
  tab.page.emit('pageerror', thrown(answer, '\n    at load (https://portal.example.com/pages/home.js:12:34)'));
  assert.deepEqual([problems()[0].text.length, problems()[0].where], [2000, '/pages/home.js:12']);
  // Without a call, the address the message names is still the place.
  tab.page.emit('pageerror', thrown('Failed in https://portal.example.com/pages/late.js:7:1', ''));
  assert.equal(problems()[1].where, '/pages/late.js:7');
});

// @test-kind security+contract: panels ignore foreign console errors and avoid scheduling foreign tab redraws
test('panels ignore foreign console errors and avoid scheduling foreign tab redraws', async () => {
  const { b, tab, panel } = await setup();
  const other = b.openTab('https://other.example/');
  // A tab opened in the context is watched like any other; only its origin is foreign.
  b.context.emit('page', other.page);
  assert.ok(other.page.listenerCount('console') > 0, 'the panel observes the foreign tab');
  other.page.emit('pageerror', new Error('foreign problem'));
  other.page.emit('console', {
    type: () => 'error',
    text: () => {
      throw new Error('foreign console must not be read');
    },
  });
  other.page.emit('domcontentloaded');
  other.page.emit('load');
  // The same event on a portal tab, emitted later, bounds any redraw the
  // foreign events had scheduled: redraw timers share one delay and fire in order.
  const control = drawn(tab.page);
  tab.page.emit('load');
  await control;
  assert.deepEqual(panel.stateFor(other.page).problems, []);
  assert.equal(other.page.drawn, null);
});

// @test-kind security+contract: comparison refuses unrelated and authority-changing URLs without any request
test('comparison refuses unrelated and authority-changing URLs without any request', async () => {
  const { b, call } = await setup();
  for (const url of [
    '@evil.test/source',
    '//evil.test/source',
    'https://evil.test/source',
    '/_api/data',
    '/Logo.svg',
  ]) {
    const result = await call('diff', { rel: 'web-files/app.js', url });
    assert.equal(result.ok, false, url);
  }
  assert.equal(b.fetched.length, 0);
});

// @test-kind security+contract: the panel refuses sources reached through a directory junction escaping the extract
test('the panel refuses sources reached through a directory junction escaping the extract', async () => {
  const outside = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-outside-'));
  const linked = fx.file('outside-link');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside');
  fs.symlinkSync(outside, linked, 'junction');
  try {
    const { call, opened } = await setup();
    assert.equal((await call('open', { rel: 'outside-link/secret.txt' })).ok, false);
    assert.equal(opened.length, 0);
  } finally {
    fs.unlinkSync(linked);
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// @test-kind contract: comparison totals include hidden hunks and output allocation stays bounded
test('comparison totals include hidden hunks and output allocation stays bounded', () => {
  const before = Array.from({ length: 20 }, (_, n) => `old ${n}`).join('\n');
  const after = Array.from({ length: 20 }, (_, n) => `new ${n}`).join('\n');
  const diff = comparison(before, after, 3, 5);
  assert.equal(diff.lines.length, 5);
  assert.equal(diff.removed, 20);
  assert.equal(diff.added, 20);
  assert.equal(diff.truncated, true);
  const exact = comparison('old', 'new', 3, 2);
  assert.equal(exact.truncated, false);
});

// @test-kind contract: a navigation only clears pending changes for the tab that loaded them
test('a navigation only clears pending changes for the tab that loaded them', async () => {
  const { b, tab, session, panel } = await setup();
  const other = b.openTab(`${ORIGIN}/about-us/`);
  const changed = fx.file('web-pages/about/content-pages/About.en-US.webpage.custom_javascript.js');
  session.emit('refreshed', { files: [changed], how: 'none' });
  session.emit('hit', { page: tab.page, navigation: true });
  assert.deepEqual(panel.stateFor(tab.page).pending, []);
  assert.deepEqual(panel.stateFor(other.page).pending, [session.rel(changed)]);
});

// @test-kind security+contract: malformed UI settings and oversized API input are safely rejected
test('malformed UI settings and oversized API input are safely rejected', async () => {
  const { call, panel, tab } = await setup();
  await call('ui', { tab: 'issues', open: true });
  const valid = structuredClone(panel.stateFor(tab.page).ui);
  await call('ui', { tab: '<invalid>', pos: 'broken', open: 'yes', collapsed: [] });
  assert.deepEqual(panel.stateFor(tab.page).ui, valid, 'malformed settings change nothing');
  assert.equal((await call('mode', { online: true, padding: 'x'.repeat(32768) })).status, 413);
});

// @test-kind contract: disposing the panel clears scheduled work and releases session listeners
test('disposing the panel clears scheduled work and releases session listeners', async (t) => {
  const { b, tab, session, panel } = await setup();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  session.emit('hit', { page: tab.page });
  await panel.dispose();
  // Fire every timer that is still scheduled, including any redraw the hit queued.
  t.mock.timers.runAll();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(tab.page.drawn, { token: panel.stateFor(tab.page).token }, 'only the UI cleanup is evaluated');
  assert.equal(session.listenerCount('refreshed'), 0);
  assert.equal(session.api, null);
  assert.equal(b.context.listenerCount('page'), 1, 'only interception remains');
});

/** Holds the removal evaluation of `page` until the test answers it, and counts the panel's live timers. */
function heldRemoval(t, page) {
  const held = Promise.withResolvers(),
    asked = Promise.withResolvers(),
    live = new Set();
  const evaluate = page.evaluate;
  page.evaluate = (fn, data) => {
    if (fn?.name !== 'removePanelUi') return evaluate(fn, data);
    asked.resolve();
    return held.promise.then(() => evaluate(fn, data));
  };
  const set = globalThis.setTimeout,
    clear = globalThis.clearTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...rest) => {
    if (!calledFrom(PANEL, import.meta.url)) return set(callback, delay, ...rest);
    const handle = set(
      (...args) => {
        live.delete(handle);
        callback(...args);
      },
      delay,
      ...rest,
    );
    live.add(handle);
    return handle;
  });
  t.mock.method(globalThis, 'clearTimeout', (handle) => {
    live.delete(handle);
    return clear(handle);
  });
  return { held, asked: asked.promise, live };
}

// @test-kind contract: disposing the panel means it was removed from every tab, however late a tab answers
test('dispose resolves once a tab confirms the removal, however late it answers, and leaves nothing armed', async (t) => {
  const { tab, panel } = await setup();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const removal = heldRemoval(t, tab.page);
  let settled = false;
  const disposal = panel.dispose().then(() => {
    settled = true;
  });
  await removal.asked;
  t.mock.timers.tick(2_001);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, 'the removal is still awaited past the old 2 s deadline');
  removal.held.resolve();
  await disposal;
  assert.deepEqual(tab.page.drawn, { token: panel.stateFor(tab.page).token }, 'the removal ran in the tab');
  assert.equal(removal.live.size, 0, 'no removal guard remains armed');
});

// @test-kind contract: a closed tab ends the panel removal at once
test('a tab that closes during the removal ends dispose at once', async (t) => {
  const closing = await setup();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const closed = heldRemoval(t, closing.tab.page);
  let settled = false;
  const disposal = closing.panel.dispose().then(() => {
    settled = true;
  });
  await closed.asked;
  closing.tab.page.isClosed = () => true;
  closing.tab.page.emit('close');
  for (let i = 0; i < 20 && !settled; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, true, 'no timer had to fire');
  await disposal;
  assert.equal(closed.live.size, 0);
});

// @test-kind contract: a panel removal that a tab never answers is reported, not resolved as removed
test('a tab that never answers the removal makes dispose report it', async (t) => {
  const silent = await setup();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const unanswered = heldRemoval(t, silent.tab.page);
  const reported = assert.rejects(
    silent.panel.dispose(),
    /could not be confirmed removed from 1 tab\(s\): a tab did not answer within 30000 ms/,
  );
  await unanswered.asked;
  t.mock.timers.tick(30_000);
  await reported;
  assert.equal(unanswered.live.size, 0);
});

/** Answers each removal ask of `page` with the next of `answers`: a function run when the ask arrives. */
function scriptedRemoval(page, answers) {
  const evaluate = page.evaluate;
  let asks = 0;
  page.evaluate = (fn, data) => {
    if (fn?.name !== 'removePanelUi') return evaluate(fn, data);
    const answer = answers[asks++];
    return answer ? answer() : evaluate(fn, data);
  };
  return { asks: () => asks };
}

// @test-kind contract: a removal ask that a committed document replaced is asked again in each new document
test('dispose asks again in every document a tab commits during the removal', async (t) => {
  const { tab, panel } = await setup();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const main = tab.page.mainFrame();
  const replaced = () => Promise.reject(new Error('Execution context was destroyed'));
  const removal = scriptedRemoval(tab.page, [
    // The first document is replaced, and its commit is reported after the failed ask.
    () =>
      replaced().finally(() =>
        setImmediate(() => {
          tab.page.emit('framenavigated', {});
          tab.page.emit('framenavigated', main);
        }),
      ),
    // The second document is replaced too, its commit reported before the failed ask.
    () => {
      tab.page.emit('framenavigated', main);
      return replaced();
    },
  ]);
  await panel.dispose();
  assert.equal(removal.asks(), 3, 'each committed document was asked once');
  assert.deepEqual(tab.page.drawn, { token: panel.stateFor(tab.page).token }, 'the removal ran in the last document');
});

// @test-kind contract: a removal ask that fails without a new document is reported once the guard ends the wait
test('a removal ask that fails without a new document is reported with its reason', async (t) => {
  const { tab, panel } = await setup();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let asked;
  const failedAsk = new Promise((resolve) => {
    asked = resolve;
  });
  const removal = scriptedRemoval(tab.page, [
    () => {
      asked();
      return Promise.reject(new Error('invented evaluation failure'));
    },
  ]);
  const reported = assert.rejects(
    panel.dispose(),
    /could not be confirmed removed from 1 tab\(s\): invented evaluation failure/,
  );
  await failedAsk;
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(30_000);
  await reported;
  assert.equal(removal.asks(), 1);
});

// @test-kind contract: a tab that crashes during the removal ends the wait at once and is reported with the ask's reason
test('a tab that crashes during the removal makes dispose report it at once', async (t) => {
  const { tab, panel } = await setup();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // A crashed tab rejects the ask and emits `crash`, never `close`; the crash may be reported after the failed ask.
  scriptedRemoval(tab.page, [
    () =>
      Promise.reject(new Error('page.evaluate: Target crashed')).finally(() =>
        setImmediate(() => tab.page.emit('crash', tab.page)),
      ),
  ]);
  await assert.rejects(
    panel.dispose(),
    /could not be confirmed removed from 1 tab\(s\): page\.evaluate: Target crashed/,
  );
  assert.equal(tab.page.listenerCount('crash'), 0, 'the removal released its crash listener');
});

// @test-kind contract: a tab that crashed before the removal is reported at once, with no wait for a document or the guard
test('a tab that had crashed before the removal makes dispose report it without waiting for the guard', async (t) => {
  const { tab, panel } = await setup();
  // The renderer ended while the session ran: `crash` was reported then, and nothing reports it again.
  tab.page.emit('crash', tab.page);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const removal = scriptedRemoval(tab.page, [() => Promise.reject(new Error('page.evaluate: Target crashed'))]);
  // No timer is advanced: a removal that waited for its 30 s guard would never settle here.
  await assert.rejects(
    panel.dispose(),
    /could not be confirmed removed from 1 tab\(s\): page\.evaluate: Target crashed/,
  );
  assert.equal(removal.asks(), 1);
});

// @test-kind contract: a crashed tab that was reloaded is asked like any other tab
test('a tab that crashed and then loaded a new document is waited for as a live tab is', async (t) => {
  const { tab, panel } = await setup();
  const main = tab.page.mainFrame();
  tab.page.emit('crash', tab.page);
  tab.page.emit('framenavigated', main);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let asked;
  const failedAsk = new Promise((resolve) => {
    asked = resolve;
  });
  scriptedRemoval(tab.page, [
    () => {
      asked();
      return Promise.reject(new Error('invented evaluation failure'));
    },
  ]);
  const reported = assert.rejects(
    panel.dispose(),
    /could not be confirmed removed from 1 tab\(s\): invented evaluation failure/,
  );
  await failedAsk;
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(30_000);
  await reported;
});

test('closing a tab immediately releases its panel listeners', async () => {
  const { tab } = await setup();
  assert.ok(tab.page.listenerCount('console') > 0);
  tab.page.emit('close');
  assert.equal(tab.page.listenerCount('console'), 0);
  assert.equal(tab.page.listenerCount('pageerror'), 0);
});

// @test-kind security+contract: editor shell syntax is rejected before starting any process
test('editor shell syntax is rejected before starting any process', async () => {
  assert.match(await openInEditor('code & unexpected-command', fx.file('web-files/app.js')), /executable/);
  assert.match(await openInEditor('code', fx.file('web-files/unsafe%NAME%.js')), /file name/);
});

// @test-kind security+contract: unindexed files under the extract are not exposed through panel actions
test('unindexed files under the extract are not exposed through panel actions', async () => {
  fx.write('private-local-settings.txt', 'sensitive local data');
  try {
    const { call, opened } = await setup();
    assert.equal((await call('open', { rel: 'private-local-settings.txt' })).ok, false);
    assert.equal((await call('diff', { rel: 'private-local-settings.txt' })).ok, false);
    assert.equal(opened.length, 0);
  } finally {
    fs.rmSync(fx.file('private-local-settings.txt'));
  }
});

// @test-kind contract: unchanged panel redraws reuse page/source metadata without filesystem reads
test('unchanged panel redraws reuse page/source metadata without filesystem reads', async (t) => {
  const { b, panel, session } = await setup();
  const tab = b.openTab(`${ORIGIN}/about-us/`);
  const read = t.mock.method(fs, 'readFileSync');
  const first = panel.stateFor(tab.page);
  const initialReads = read.mock.callCount();
  assert.ok(initialReads > 0);
  for (let n = 0; n < 100; n++) assert.equal(panel.stateFor(tab.page).page, first.page);
  assert.equal(read.mock.callCount(), initialReads);
  session.emit('refreshed', { files: [], how: 'none' });
  panel.stateFor(tab.page);
  assert.ok(read.mock.callCount() > initialReads, 'a source refresh invalidates the page metadata');
});

// @test-kind contract: a paused page has at most one panel evaluation pending and receives the latest update afterwards
test('a paused page has at most one panel evaluation pending and receives the latest update afterwards', async () => {
  const { panel, tab, session } = await setup();
  const finish = Promise.withResolvers(),
    started = Promise.withResolvers(),
    redrawn = Promise.withResolvers();
  let calls = 0;
  tab.page.evaluate = async (_fn, state) => {
    calls++;
    tab.page.drawn = state;
    if (calls === 1) {
      started.resolve();
      await finish.promise;
    } else redrawn.resolve();
  };
  const draws = Array.from({ length: 50 }, () => panel.draw(tab.page));
  await started.promise;
  assert.equal(calls, 1);
  session.bypass = true;
  finish.resolve();
  await Promise.all(draws);
  await redrawn.promise;
  assert.equal(calls, 2);
  assert.equal(tab.page.drawn.online, true);
});

test('Mirage navigation fetches a page summary; the full Inspect report is fetched once, on request', async () => {
  const { b, tab, session, panel, call } = await setup();
  session.cfg.mirage = true;
  const full = {
    path: '/scripts',
    view: undefined,
    page: { name: 'Scripts', url: '/scripts/', access: { allowed: true, rules: [] } },
    webTemplates: [{ name: 'Header', relativePath: 'web-templates/header/Header.webtemplate.yml' }],
    snippets: [],
    siteSettings: [],
    forms: [],
    views: [],
    tables: [{ logicalName: 'contact' }],
    columns: [],
    components: [],
    usages: [],
    unresolved: [],
    templateChain: [],
    related: {},
    dependencies: [{ kind: 'web-template', relativePath: 'web-templates/header/Header.webtemplate.yml' }],
  };
  const summary = {
    path: '/scripts',
    view: 'summary',
    sourceRoots: [fx.dir],
    page: { name: 'Scripts', url: '/scripts/', access: { allowed: true } },
    tables: ['contact'],
    counts: {
      templates: 1,
      snippets: 0,
      settings: 0,
      forms: 0,
      views: 0,
      tables: 1,
      columns: 0,
      usages: 0,
      related: 0,
      unresolved: 0,
      accessRules: 0,
    },
  };
  const calls = fakeMirage(b, { report: full });
  const get = b.context.request.get;
  b.context.request.get = async (url, options) =>
    String(url).includes('&view=summary')
      ? (calls.push(['GET', String(url)]),
        { ok: () => true, status: () => 200, json: async () => structuredClone(summary) })
      : get(url, options);
  const loaded = drawn(tab.page, settled);
  session.emit('hit', { page: tab.page, navigation: true, url: '/scripts/' });
  await loaded;
  const pageRequests = () => calls.filter(([, url]) => url.includes('/page-resources?'));
  assert.deepEqual(
    pageRequests().map(([, url]) => url.includes('view=summary')),
    [true],
    'navigation asks only for the summary',
  );
  const state = panel.stateFor(tab.page);
  assert.equal(state.mirage.counts.total, 2);
  assert.equal(state.mirage.page.allowed, true);
  const first = await call('inspect');
  assert.equal(first.report.webTemplates[0].ref, 'web-templates/header/Header.webtemplate.yml');
  assert.equal(first.report.dependencies, undefined, 'the flat dependency list is not sent to the page');
  await call('inspect');
  assert.deepEqual(
    pageRequests().map(([, url]) => url.includes('view=summary')),
    [true, false],
    'the full report is fetched once per page version',
  );
  assert.equal((await call('open', { rel: 'web-templates/header/Header.webtemplate.yml' })).ok, true);
  assert.deepEqual((await call('tweaks')).tables, ['contact']);
});

test("Mirage browser sessions: Tweaks show this browser's session and identity provider; sign-in and sign-out run the portal's own flow in the page", async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const deadline = Date.now() + 120_000;
  const { b, tab, session, panel, call, request } = await setup();
  session.cfg.mirage = true;
  let signedIn = null;
  let override = null;
  const external = {
    available: true,
    origin: 'http://127.0.0.1:61234',
    port: 61234,
    providers: [
      {
        id: 'https://idp.example.test/local/',
        name: 'Local',
        type: 'OpenIdConnect',
        caption: 'Local IdP',
        callbackPath: '/signin-local',
        authority: 'https://idp.example.test/local/',
        localAuthority: 'http://127.0.0.1:61234/local/',
        default: true,
      },
    ],
  };
  let identityProvider = external;
  const people = [
    { contactId: 'alex', name: 'Alex Local', roles: ['Member'], active: true },
    { contactId: 'blair', name: 'Blair Default', roles: ['Member'], active: true },
  ];
  const fakeStatus = {
    scenarios: [
      { id: 'anon', name: 'Anonymous', persona: null },
      { id: 'as-alex', name: 'Alex', persona: { contactId: 'alex' } },
      { id: 'keep', name: 'Keep persona' },
    ],
  };
  const calls = fakeMirage(b, {
    report: { path: '/scripts', view: 'summary', page: null, tables: [], counts: { templates: 0 } },
    personas: { identity: { contactId: 'blair', name: 'Blair Default', roles: ['Member'] }, personas: people },
    status: fakeStatus,
    onWrite: async () => ({ status: 200, body: {} }),
  });
  const get = b.context.request.get;
  b.context.request.get = async (url, options) => {
    if (!new URL(String(url)).pathname.endsWith('/session')) return get(url, options);
    calls.push(['GET', String(url)]);
    const person = people.find((item) => item.contactId === signedIn);
    const body = person
      ? {
          signedIn: true,
          contactId: person.contactId,
          name: person.name,
          roles: override ?? person.roles,
          roleSource: override ? 'override' : 'contact',
          accountId: 'account-1',
          identityProvider,
        }
      : { signedIn: false, contactId: null, name: null, roles: ['Anonymous Users'], accountId: null, identityProvider };
    return { ok: () => true, status: () => 200, json: async () => body };
  };
  const cookieWrites = () => calls.filter(([method, url]) => method === 'POST' && /\/session\//.test(url));
  const flows = tab.page.flows;

  const loaded = drawn(tab.page, settled);
  session.emit('hit', { page: tab.page, navigation: true });
  await loaded;
  const shown = panel.stateFor(tab.page).mirage.session;
  assert.deepEqual(
    [shown.supported, shown.signedIn, shown.contactId, shown.roles],
    [true, false, null, ['Anonymous Users']],
  );
  assert.deepEqual(shown.identityProvider, {
    available: true,
    reason: null,
    port: 61234,
    provider: {
      id: 'https://idp.example.test/local/',
      name: 'Local',
      caption: 'Local IdP',
      type: 'OpenIdConnect',
      callbackPath: '/signin-local',
    },
    callbackPaths: ['/signin-local'],
  });
  const tweaks = await call('tweaks');
  assert.equal(tweaks.session.signedIn, false, "Tweaks report this browser's session ...");
  assert.equal(tweaks.identity.name, 'Blair Default', '... separately from the Mirage default persona');

  // Sign in as: the page posts the portal's ExternalLogin form with a login_hint (the local
  // identity provider answers it without a click) and comes back to this page.
  const signed = await call('signin', { contactId: 'alex' });
  assert.deepEqual(
    [signed.ok, signed.navigating, signed.via, signed.returnUrl, signed.contactId],
    [true, true, 'Local IdP', '/scripts/', 'alex'],
  );
  assert.deepEqual(flows.at(-1), {
    origin: ORIGIN,
    scope: panel.stateFor(tab.page).token,
    deadline,
    logOff: null,
    token: '/_layout/tokenhtml',
    action: '/Account/Login/ExternalLogin?returnUrl=%2Fscripts%2F',
    fields: { provider: 'https://idp.example.test/local/', login_hint: 'alex' },
  });
  assert.ok(
    panel.stateFor(tab.page).activity.some((item) => item.text === 'Signing in as Alex Local through Local IdP'),
  );
  signedIn = 'alex';
  // Another persona: the current session ends first, because an external login made while signed
  // in would link to that account instead of switching.
  await call('signin', { contactId: 'blair' });
  assert.deepEqual(
    [flows.at(-1).logOff, flows.at(-1).fields.login_hint],
    ['/Account/Login/LogOff?returnUrl=%2F', 'blair'],
  );
  // A simulation override set in _sim is reported with the session.
  override = ['Reader'];
  const overridden = (await call('tweaks')).session;
  assert.deepEqual([overridden.roleSource, overridden.roles], ['override', ['Reader']]);
  override = null;
  // Sign out goes to the portal's LogOff, which ends the session through the provider's end-session.
  const out = await call('signout');
  assert.deepEqual([out.ok, out.navigating], [true, true]);
  assert.deepEqual(flows.at(-1), {
    origin: ORIGIN,
    scope: panel.stateFor(tab.page).token,
    deadline,
    navigate: '/Account/Login/LogOff?returnUrl=%2Fscripts%2F',
  });
  signedIn = null;
  const idle = await call('signout');
  assert.deepEqual([idle.ok, idle.navigating], [true, false], 'an anonymous browser has nothing to sign out');
  assert.equal((await call('signin', {})).ok, false, 'a persona is required');

  // From a sign-in page the flow returns to its ReturnUrl; from a provider callback, home.
  let n = 0;
  const callFrom = async (from, name, body) => {
    const id = `session-api${++n}`;
    const answers = await request(from, id, `${ORIGIN}/__paqvilo/api/${name}`, {
      type: 'Fetch',
      method: 'POST',
      headers: { 'x-paqvilo-token': panel.stateFor(from.page).token },
      postData: JSON.stringify(body ?? {}),
    });
    assert.equal(answers.length, 1, 'panel API ' + name + ' must answer once');
    assert.equal(answers[0].method, 'Fetch.fulfillRequest', 'a request of the panel is never sent to the portal');
    return JSON.parse(Buffer.from(answers[0].body, 'base64').toString());
  };
  const returnsTo = async (cases) => {
    for (const [url, target] of cases) {
      const opened = b.openTab(url);
      // Interception enables Fetch on a tab only after its paused-request handler is attached.
      const intercepted = Promise.withResolvers(),
        send = opened.cdp.send;
      opened.cdp.send = async (method, params) => {
        const result = await send(method, params);
        if (method === 'Fetch.enable') intercepted.resolve();
        return result;
      };
      b.context.emit('page', opened.page);
      await intercepted.promise;
      const result = await callFrom(opened, 'signin', { contactId: 'blair' });
      assert.equal(result.returnUrl, target, url);
      assert.equal(
        opened.page.flows.at(-1).action,
        `/Account/Login/ExternalLogin?returnUrl=${encodeURIComponent(target)}`,
        url,
      );
    }
  };
  await returnsTo([
    [`${ORIGIN}/SignIn?ReturnUrl=%2Fsecure%2F%3Fid%3D1`, '/secure/?id=1'],
    [`${ORIGIN}/en-US/signin?returnUrl=/secure/`, '/secure/'],
    [`${ORIGIN}/SignIn?ReturnUrl=%2F%2Fexample.test%2F`, '/'],
    [`${ORIGIN}/SignIn`, '/'],
    [`${ORIGIN}/Account/Login/Login?ReturnUrl=%2Fsecure%2F`, '/secure/'],
    [`${ORIGIN}/signin-local`, '/'],
    [`${ORIGIN}/secure/page?id=2&paqvilo=abc`, '/secure/page?id=2'],
  ]);
  // A site with another sign-in path (exported or observed): the Mirage status names it.
  fakeStatus.signInPath = '/Custom/Login';
  await call('tweaks');
  await returnsTo([
    [`${ORIGIN}/Custom/Login?ReturnUrl=%2Fsecure%2F`, '/secure/'],
    [`${ORIGIN}/en-US/custom/login/?ReturnUrl=%2Fsecure%2F`, '/secure/'],
    [`${ORIGIN}/SignIn?ReturnUrl=%2Fsecure%2F`, '/SignIn?ReturnUrl=%2Fsecure%2F'],
  ]);
  delete fakeStatus.signInPath;
  await call('tweaks');

  // Without an external identity provider the portal's sign-in is the local persona page.
  identityProvider = { available: false, reason: 'No external identity provider is configured.', providers: [] };
  const local = await call('signin', { contactId: 'alex' });
  assert.deepEqual([local.ok, local.via], [true, 'the local sign-in page']);
  assert.deepEqual(flows.at(-1), {
    origin: ORIGIN,
    scope: panel.stateFor(tab.page).token,
    deadline,
    logOff: null,
    token: '/_layout/tokenhtml',
    action: '/SignIn?ReturnUrl=%2Fscripts%2F',
    fields: { contactId: 'alex' },
  });
  assert.equal((await call('tweaks')).session.identityProvider.reason, 'No external identity provider is configured.');
  identityProvider = external;

  // A scenario persona applies to this browser through the same flow, once the page has taken the
  // Mirage's reload; "keep" and an unchanged persona leave the session alone.
  signedIn = 'alex';
  const before = flows.length;
  const anonymous = await call('scenario', { id: 'anon' });
  assert.deepEqual([anonymous.ok, anonymous.navigating, anonymous.contactId], [true, true, null]);
  assert.equal(flows.length, before, 'nothing runs before the reload');
  let flow = sessionFlow(tab.page);
  tab.page.emit('load');
  await flow;
  assert.deepEqual(flows.at(-1), {
    origin: ORIGIN,
    scope: panel.stateFor(tab.page).token,
    deadline,
    navigate: '/Account/Login/LogOff?returnUrl=%2Fscripts%2F',
  });
  signedIn = null;
  const asAlex = await call('scenario', { id: 'as-alex' });
  assert.deepEqual([asAlex.ok, asAlex.navigating, asAlex.contactId], [true, true, 'alex']);
  flow = sessionFlow(tab.page);
  tab.page.emit('load');
  await flow;
  assert.deepEqual([flows.at(-1).logOff, flows.at(-1).fields.login_hint], [null, 'alex']);
  signedIn = 'alex';
  const kept = flows.length,
    loadListeners = tab.page.listenerCount('load');
  assert.deepEqual(
    [(await call('scenario', { id: 'keep' })).navigating, (await call('scenario', { id: 'as-alex' })).navigating],
    [undefined, undefined],
  );
  // A session change waits for the reload through a load listener registered
  // before its answer; an unchanged persona registers none, so a reload runs nothing.
  assert.equal(tab.page.listenerCount('load'), loadListeners, 'no session flow waits for the reload');
  tab.page.emit('load');
  assert.equal(flows.length, kept);
  assert.deepEqual(cookieWrites(), [], 'the panel never sets the session cookie itself');
});

/** A Mirage dev loop whose browser is anonymous, with one scenario that signs it in as a persona. */
async function sessionLoop() {
  const loop = await setup();
  loop.session.cfg.mirage = true;
  fakeMirage(loop.b, {
    report: { path: '/scripts', view: 'summary', page: null, tables: [], counts: { templates: 0 } },
    personas: { personas: [{ contactId: 'alex', name: 'Alex Local', roles: ['Member'], active: true }] },
    status: { scenarios: [{ id: 'as-alex', name: 'Alex', persona: { contactId: 'alex' } }] },
    onWrite: async () => ({ status: 200, body: {} }),
  });
  const get = loop.b.context.request.get;
  // The personas read of a sign-in is held when the test sets `loop.personas`, and announced through `loop.asked`.
  loop.asked = Promise.withResolvers();
  loop.b.context.request.get = async (url, options) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname.endsWith('/session'))
      return { ok: () => true, status: () => 200, json: async () => ({ signedIn: false, contactId: null, roles: [] }) };
    if (pathname.endsWith('/personas') && loop.personas) {
      loop.asked.resolve();
      await loop.personas.promise;
    }
    return get(url, options);
  };
  return loop;
}

// @test-kind contract: a dev loop stopped while a sign-in still reads the persona starts no portal sign-in in the page
test('a sign-in whose persona read outlasts the dev loop starts no session flow in the page', async () => {
  const loop = await sessionLoop();
  loop.personas = Promise.withResolvers();
  const answer = loop.call('signin', { contactId: 'alex' });
  await loop.asked.promise;
  const disposal = loop.panel.dispose();
  loop.personas.resolve();
  const result = await answer;
  await disposal;
  assert.deepEqual([result.ok, result.error], [false, 'The dev loop has stopped.']);
  assert.deepEqual(loop.tab.page.flows, [], 'the stopped dev loop ran no sign-in in the page');
});

// @test-kind contract: the browser's request budget includes the host's session and persona reads
test('a sign-in that runs out of time while reading the persona cannot start in the page', async (t) => {
  const loop = await sessionLoop();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  loop.personas = Promise.withResolvers();
  const answer = loop.call(
    'signin',
    { contactId: 'alex' },
    {
      'x-paqvilo-token': loop.panel.stateFor(loop.tab.page).token,
      'x-paqvilo-deadline': String(Date.now() + 1_000),
    },
  );
  await loop.asked.promise;
  t.mock.timers.tick(1_001);
  loop.personas.resolve();
  const result = await answer;
  assert.equal(result.ok, false);
  assert.match(result.error, /timed out/);
  assert.deepEqual(loop.tab.page.flows, []);
});

// @test-kind contract: a persona chosen on one portal belongs to that portal even if the tab switches before the read finishes
test('a sign-in ends when its tab switches portals during the persona read', async () => {
  const loop = await sessionLoop();
  loop.personas = Promise.withResolvers();
  const answer = loop.call('signin', { contactId: 'alex' });
  await loop.asked.promise;
  loop.tab.page.url = () => 'http://127.0.0.1:8123/';
  loop.personas.resolve();
  const result = await answer;
  assert.equal(result.ok, false);
  assert.match(result.error, /left the portal/);
  assert.deepEqual(loop.tab.page.flows, []);
});

// @test-kind contract: an outstanding sign-in or scenario reload cannot retain a closed tab
test('closing a tab releases its outstanding sign-in and scenario reload listeners', async () => {
  for (const [action, body] of [
    ['signin', { contactId: 'alex' }],
    ['scenario', { id: 'as-alex' }],
  ]) {
    const { tab, call } = await sessionLoop();
    const before = tab.page.listenerCount('load');
    assert.equal((await call(action, body)).navigating, true);
    assert.equal(tab.page.listenerCount('load'), before + 1);
    tab.page.isClosed = () => true;
    tab.page.emit('close');
    assert.equal(tab.page.listenerCount('load'), 0, action);
  }
});

// @test-kind contract: disposing a panel during a post-navigation session read prevents a new load listener
test('a session check that finishes after panel disposal cannot start another wait', async () => {
  const { b, tab, panel, call } = await sessionLoop();
  assert.equal((await call('signin', { contactId: 'alex' })).navigating, true);
  const started = Promise.withResolvers(),
    answer = Promise.withResolvers();
  const get = b.context.request.get;
  b.context.request.get = async (url, options) => {
    if (new URL(url).pathname.endsWith('/session')) {
      started.resolve();
      await answer.promise;
    }
    return get(url, options);
  };
  tab.page.url = () => ORIGIN + '/Account/Login/ExternalLogin';
  tab.page.emit('load');
  await started.promise;
  await panel.dispose();
  answer.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(tab.page.listenerCount('load'), 0);
});

// @test-kind contract: a scenario cannot start a write after its request expired
test('an expired scenario request never starts the apply write', async () => {
  const { b, tab, panel, call } = await sessionLoop();
  let writes = 0;
  b.context.request.fetch = async () => {
    writes++;
    throw new Error('unexpected write');
  };
  const result = await call(
    'scenario',
    { id: 'as-alex' },
    {
      'x-paqvilo-token': panel.stateFor(tab.page).token,
      'x-paqvilo-deadline': String(Date.now() - 1),
    },
  );
  assert.equal(writes, 0);
  assert.match(result.error, /timed out/);
});

// @test-kind contract: retries must respect the same request deadline as the first scenario write
test('a scenario write that expires while refreshing its token never retries', async (t) => {
  const { b, tab, panel, call } = await sessionLoop();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let writes = 0;
  b.context.request.fetch = async () => {
    writes++;
    t.mock.timers.tick(1_001);
    return { ok: () => false, status: () => 403, json: async () => ({ error: 'CSRF' }) };
  };
  const result = await call(
    'scenario',
    { id: 'as-alex' },
    {
      'x-paqvilo-token': panel.stateFor(tab.page).token,
      'x-paqvilo-deadline': String(Date.now() + 1_000),
    },
  );
  assert.equal(writes, 1);
  assert.match(result.error, /timed out/);
});

// @test-kind contract: a failed session lookup cannot establish whether a scenario needs a sign-in or sign-out
test('a scenario that sets a persona needs a readable browser session before applying', async () => {
  const { b, tab, session, call } = await setup();
  session.cfg.mirage = true;
  const calls = fakeMirage(b, {
    status: {
      scenarios: [{ id: 'anon', persona: null }, { id: 'as-alex', persona: { contactId: 'alex' } }, { id: 'keep' }],
    },
  });
  const get = b.context.request.get;
  b.context.request.get = async (url, options) =>
    String(url).endsWith('/session') ? { ok: () => false, status: () => 503 } : get(url, options);
  const before = tab.page.listenerCount('load');
  for (const id of ['anon', 'as-alex']) {
    const result = await call('scenario', { id });
    assert.equal(result.ok, false, id);
    assert.match(result.error, /503/);
  }
  assert.equal(tab.page.listenerCount('load'), before);
  assert.equal(
    calls.some(([method]) => method === 'POST'),
    false,
  );
  assert.equal((await call('scenario', { id: 'keep' })).ok, true);
});

// @test-kind contract: a scenario that was applied before a dropped session read reports the unfinished sign-in
test('a failed session request after a scenario reload is visible in the activity log', async () => {
  const { b, tab, panel, call } = await sessionLoop();
  assert.equal((await call('scenario', { id: 'as-alex' })).navigating, true);
  b.context.request.get = async () => {
    throw new Error('session request failed');
  };
  tab.page.emit('load');
  await new Promise((resolve) => setImmediate(resolve));
  const activity = panel.stateFor(tab.page).activity;
  assert.ok(activity.some((entry) => entry.failed && /Scenario applied.*session request failed/.test(entry.text)));
  assert.deepEqual(tab.page.flows, []);
});

// @test-kind contract: failed scenario writes must leave a tab ready for a new scenario
test('a dropped scenario write cancels its pending reload', async () => {
  const { b, tab, call } = await sessionLoop();
  const before = tab.page.listenerCount('load');
  b.context.request.fetch = async () => {
    throw new Error('dropped scenario');
  };
  const result = await call('scenario', { id: 'as-alex' });
  assert.equal(result.error, 'dropped scenario');
  assert.equal(tab.page.listenerCount('load'), before);
});

// @test-kind contract: a catalogue scenario must not switch a tab that has already left the requesting portal
test('a delayed catalogue scenario does not replace a newly selected portal', async (t) => {
  const { b, tab, call } = await sessionLoop();
  fakeMirage(b, {
    personas: { scenarios: [{ id: 'as-alex' }] },
    onWrite: async () => ({
      status: 200,
      body: { origin: 'http://127.0.0.1:8124', path: '/orders/', contactId: 'alex' },
    }),
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const go = t.mock.method(tab.page, 'goto');
  const result = await call('scenario', { id: 'as-alex', catalogue: true });
  assert.equal(result.navigating, true);
  tab.page.url = () => 'http://127.0.0.1:8123/';
  t.mock.timers.tick(100);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(go.mock.callCount(), 0);
  assert.deepEqual(tab.page.flows, []);
  assert.equal(result.contactId, 'alex', 'the confirmation describes a sign-in');
});

// @test-kind contract: a scenario sign-in in another local runtime is cancelled on disposal without forwarding the source panel's token
test('a panel retires its own outstanding sign-in in a separate scenario runtime', async (t) => {
  const { b, tab, panel, call } = await sessionLoop();
  const origin = 'http://127.0.0.1:8124';
  const persona = { origin, path: '/orders/', contactId: 'alex' };
  const get = b.context.request.get;
  fakeMirage(b, {
    personas: { scenarios: [{ id: 'as-alex' }] },
    onWrite: async () => ({ status: 200, body: persona }),
  });
  const catalogue = b.context.request.get;
  b.context.request.get = (url, options) =>
    new URL(url).origin === origin ? get(url, options) : catalogue(url, options);
  tab.page.goto = async (url) => {
    tab.page.url = () => url;
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = await call('scenario', { id: 'as-alex', catalogue: true });
  assert.equal(result.contactId, 'alex');
  const received = sessionFlow(tab.page);
  t.mock.timers.tick(100);
  const flow = await received;
  assert.equal(flow.origin, origin);
  await panel.dispose();
  assert.ok(flow.scope, 'the scenario has a separate cancellation id');
  assert.notEqual(flow.scope, panel.stateFor(tab.page).token);
  assert.deepEqual(tab.page.drawn, { token: flow.scope });
});

// @test-kind contract: check a completed login even when the previous page's session answer is still in flight
for (const timing of ['before', 'after']) {
  test(`a stale identity-provider session answer ${timing} the return load does not hide success`, async () => {
    const { b, tab, panel, call } = await sessionLoop();
    assert.equal((await call('signin', { contactId: 'alex' })).navigating, true);
    const started = Promise.withResolvers(),
      answer = Promise.withResolvers();
    let reads = 0;
    b.context.request.get = async () => {
      const signedIn = ++reads > 1;
      if (!signedIn) {
        started.resolve();
        await answer.promise;
      }
      return {
        ok: () => true,
        status: () => 200,
        json: async () => ({ signedIn, contactId: signedIn ? 'alex' : null }),
      };
    };
    tab.page.url = () => 'http://127.0.0.1:8123/scripts/';
    tab.page.emit('load');
    await started.promise;
    tab.page.url = () => ORIGIN + '/scripts/';
    if (timing === 'before') {
      answer.resolve();
      await new Promise((resolve) => setImmediate(resolve));
    }
    tab.page.emit('load');
    if (timing === 'after') answer.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    const activity = panel.stateFor(tab.page).activity.filter(({ type }) => type === 'signin');
    assert.equal(activity[0].text, 'Signed in as Alex Local');
    assert.equal(
      activity.some(({ failed }) => failed),
      false,
    );
  });
}

// @test-kind contract: a failed read cannot establish that the visitor is anonymous
test('a failed Mirage session read cannot confirm a sign-out', async () => {
  const { b, tab, panel, call } = await sessionLoop();
  const failure = async () => ({ ok: () => false, status: () => 503 });
  b.context.request.get = async () => ({
    ok: () => true,
    status: () => 200,
    json: async () => ({ signedIn: true, contactId: 'alex' }),
  });
  assert.equal((await call('signout')).navigating, true);
  b.context.request.get = failure;
  tab.page.emit('load');
  await new Promise((resolve) => setImmediate(resolve));
  const activity = panel.stateFor(tab.page).activity.filter(({ type }) => type === 'signin');
  assert.equal(activity[0].failed, true);
  assert.match(activity[0].text, /503/);
  const unavailable = await call('signout');
  assert.equal(unavailable.ok, false);
  assert.match(unavailable.error, /503/);
});

// @test-kind contract: the browser's confirmation cannot revive a disposed sign-in
test('a deferred sign-in that outlasts the panel does not report a started flow', async () => {
  const { tab, panel, call } = await sessionLoop();
  const started = Promise.withResolvers(),
    answer = Promise.withResolvers();
  const evaluate = tab.page.evaluate;
  tab.page.evaluate = async (fn, data) => {
    if (fn.name !== 'runSessionFlow') return evaluate(fn, data);
    started.resolve();
    return answer.promise;
  };
  const result = call('signin', { contactId: 'alex' });
  await started.promise;
  await panel.dispose();
  answer.resolve(true);
  assert.equal((await result).ok, false);
});

// @test-kind contract: a scenario sign-in that waits for the reload is dropped with its load listener when the dev loop stops
test('a scenario sign-in waiting for the reload leaves no load listener once the dev loop stops', async () => {
  const { tab, panel, call } = await sessionLoop();
  const watching = tab.page.listenerCount('load');
  const applied = await call('scenario', { id: 'as-alex' });
  assert.deepEqual([applied.ok, applied.navigating, applied.contactId], [true, true, 'alex']);
  assert.equal(tab.page.listenerCount('load'), watching + 1, 'the session flow waits for the reload');
  await panel.dispose();
  assert.equal(tab.page.listenerCount('load'), 0, 'the stopped dev loop listens for no load');
  tab.page.emit('load');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(tab.page.flows, []);
});

// Regression: the session flow waited for the Mirage's reload for at most 4 s, then ran in the document that a slower
// reload destroyed. Virtual time passes every deadline here; only the load itself starts the flow.
// @test-kind contract: a scenario sign-in starts at the page's load and at no deadline before it
test('a scenario sign-in starts at the reload itself, however long the reload takes', async (t) => {
  const { tab, call } = await sessionLoop();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const applied = await call('scenario', { id: 'as-alex' });
  assert.deepEqual([applied.ok, applied.navigating], [true, true]);
  t.mock.timers.tick(3_600_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(tab.page.flows, [], 'no deadline stands in for the reload');
  const flow = sessionFlow(tab.page);
  tab.page.emit('load');
  await flow;
  assert.equal(tab.page.flows.at(-1).deadline, Date.now() + 120_000);
  assert.deepEqual(tab.page.flows.at(-1).fields, { contactId: 'alex' });
});

// @test-kind contract: the Mirage tab needs runtime policy and table names without loading the persona catalogue
test('Mirage tab details read status alone and reuse the page summary for records', async () => {
  const { b, tab, session, call } = await setup();
  session.cfg.mirage = true;
  const calls = fakeMirage(b, {
    report: { path: '/scripts', view: 'summary', page: null, tables: ['sample_entry'], counts: {} },
    status: { confinePortalPages: true },
    personas: { personas: [{ name: 'Sample', contactId: 'sample' }] },
  });
  const loaded = drawn(tab.page, settled);
  session.emit('hit', { page: tab.page, navigation: true });
  await loaded;
  calls.length = 0;
  const details = await call('tweaks', { runtimeOnly: true });
  assert.deepEqual(
    calls.map(([, url]) => new URL(url).pathname),
    ['/_sim/api/status'],
  );
  assert.equal(details.ok, true);
  assert.equal(details.status.confinePortalPages, true);
  assert.deepEqual(details.tables, ['sample_entry']);
  assert.equal(details.personas, undefined);
  assert.equal(details.status.csrf, undefined);
  fakeMirage(b, { status: { presets: {} } });
  assert.equal((await call('tweaks', { runtimeOnly: true })).ok, true, 'unusable presets do not hide records');
  assert.equal((await call('tweaks')).ok, false, 'full Tweaks still validates the preset catalogue');
});

// @test-kind contract: Mirage Tweaks report whether local pages are confined to loopback, with the exceptions
test('Mirage Tweaks report whether local pages are confined to loopback, with the exceptions', async () => {
  const { b, tab, session, call } = await setup();
  session.cfg.mirage = true;
  fakeMirage(b, {
    report: { path: '/scripts', view: 'summary', page: null, tables: [], counts: {} },
    status: { confinePortalPages: true, externalAssets: false, externalFrameOrigins: 2 },
  });
  const loaded = drawn(tab.page, settled);
  session.emit('hit', { page: tab.page, navigation: true });
  await loaded;
  const tweaks = await call('tweaks');
  assert.deepEqual(
    [tweaks.status.confinePortalPages, tweaks.status.externalAssets, tweaks.status.externalFrameOrigins],
    [true, false, 2],
  );
});

// @test-kind contract: a route the page requests reaches the source inspector as observed evidence, and another origin's route does not
test('a route the page requests reaches the source inspector as observed evidence', async (t) => {
  const { tab, call, session } = await setup();
  const inspect = t.mock.method(session.sourceInspector, 'inspect');
  const mainFrame = tab.page.mainFrame();
  const requestOf = (url) => ({ url: () => url, isNavigationRequest: () => false, frame: () => mainFrame });
  tab.page.emit('request', requestOf(`${ORIGIN}/_api/serverlogics/orders`));
  tab.page.emit('request', requestOf('https://other.invalid/_api/serverlogics/billing'));
  // A request from a subframe of the same origin is not a route of the page.
  tab.page.emit('request', {
    url: () => `${ORIGIN}/_api/serverlogics/sub`,
    isNavigationRequest: () => false,
    frame: () => ({}),
  });
  const result = await call('inspect');
  assert.equal(result.ok, true, JSON.stringify(result));
  const [, rendered] = inspect.mock.calls.at(-1).arguments;
  assert.deepEqual(rendered.serverLogicPaths, ['/_api/serverlogics/orders']);
});

// @test-kind contract: the main frame's commit of the navigation it requested clears the routes of the replaced document, and a same-document navigation keeps them
test('the committed main-frame navigation clears the routes of the replaced document and a same-document one keeps them', async (t) => {
  const { tab, call, session } = await setup();
  const inspect = t.mock.method(session.sourceInspector, 'inspect');
  const mainFrame = tab.page.mainFrame();
  const serverLogicAfter = async () => {
    assert.equal((await call('inspect')).ok, true);
    return inspect.mock.calls.at(-1).arguments[1].serverLogicPaths;
  };
  tab.page.emit('request', {
    url: () => `${ORIGIN}/_api/serverlogics/orders`,
    isNavigationRequest: () => false,
    frame: () => mainFrame,
  });
  tab.page.emit('framenavigated', mainFrame);
  assert.deepEqual(
    await serverLogicAfter(),
    ['/_api/serverlogics/orders'],
    'a same-document navigation keeps the routes',
  );
  tab.page.emit('request', { url: () => `${ORIGIN}/next`, isNavigationRequest: () => true, frame: () => mainFrame });
  // A subframe navigation does not replace the document that the main frame requested.
  tab.page.emit('request', { url: () => `${ORIGIN}/frame`, isNavigationRequest: () => true, frame: () => ({}) });
  t.mock.method(mainFrame, 'url', () => `${ORIGIN}/next`);
  tab.page.emit('framenavigated', mainFrame);
  assert.equal(
    await serverLogicAfter(),
    undefined,
    'the committed navigation clears the routes of the replaced document',
  );
});

// @test-kind security+contract: only registered local scenes can start and a stop names exactly the active run.
test('scene controls pin the preview and run, redact metadata and send only registered commands', async () => {
  const { b, call } = await setup({}, { origin: presetOrigin, mirage: true, mirageSession: { instanceId: 'first' } });
  const status = { instance: { id: 'first' }, sceneCount: 1 };
  const scene = {
    id: 'morning',
    name: 'Morning',
    description: 'panel-csrf',
    packId: 'test-pack',
    script: 'private implementation',
    run: null,
  };
  const writes = [];
  let refused = false;
  fakeMirage(b, {
    status,
    onWrite: (url, options) => {
      writes.push({ url, ...options });
      if (refused) return { status: 403, body: { error: { message: 'panel-csrf' } } };
      scene.run = {
        runId: 'run-1',
        status: url.endsWith('/start') ? 'running' : 'stopping',
        completed: 2,
        total: 4,
        message: 'Update panel-csrf',
        secret: 'private value',
      };
      return { status: 200, body: { scene, csrf: 'panel-csrf' } };
    },
  });
  const get = b.context.request.get;
  const reads = [];
  b.context.request.get = async (url, options) => {
    if (!url.endsWith('/scenes')) return get(url, options);
    reads.push({ url, ...options });
    return { ok: () => true, status: () => 200, json: async () => ({ scenes: [scene], csrf: 'panel-csrf' }) };
  };
  assert.equal((await call('tweaks')).sceneCount, 1);
  assert.equal(reads.length, 0);
  const list = await call('scenes');
  assert.equal(list.ok, true);
  assert.doesNotMatch(JSON.stringify(list), /panel-csrf|private implementation/);
  assert.equal(reads[0].maxRedirects, 0);
  const start = { action: 'start', id: scene.id, version: list.scenes[0].version };
  assert.equal((await call('scene', start, {})).status, 403);
  for (const bad of [
    { id: '../reset' },
    { id: 'unknown' },
    { script: 'test' },
    { url: 'https://example.invalid' },
    { action: 'clear' },
  ])
    assert.equal((await call('scene', { ...start, ...bad })).ok, false);
  status.instance.id = 'another';
  assert.equal((await call('scene', start)).ok, false);
  status.instance.id = 'first';
  scene.name = 'Another morning';
  assert.equal((await call('scene', start)).ok, false);
  scene.name = 'Morning';
  assert.equal(writes.length, 0);
  const started = await call('scene', start);
  assert.equal(started.scene.run.status, 'running');
  assert.doesNotMatch(JSON.stringify(started), /panel-csrf|private value/);
  const stop = { action: 'stop', id: scene.id, version: started.scene.version, runId: started.scene.run.runId };
  assert.equal((await call('scene', { ...stop, runId: 'other' })).ok, false);
  assert.equal((await call('scene', start)).ok, false);
  assert.equal((await call('scene', stop)).scene.run.status, 'stopping');
  assert.deepEqual(
    writes.map(({ url, method, headers, data, maxRedirects }) => [
      url,
      method,
      headers['x-sim-csrf'],
      JSON.parse(data),
      maxRedirects,
    ]),
    [
      [presetOrigin + '/_sim/api/scenes/morning/start', 'POST', 'panel-csrf', { expectedRunId: null }, 0],
      [presetOrigin + '/_sim/api/scenes/morning/stop', 'POST', 'panel-csrf', { runId: 'run-1' }, 0],
    ],
  );
  scene.run = null;
  refused = true;
  const failed = await call('scene', start);
  assert.equal(failed.ok, false);
  assert.doesNotMatch(JSON.stringify(failed), /panel-csrf/);
  assert.equal(writes.length, 3, 'no CSRF retry on a different runtime');
});

// @test-kind compatibility+security: older previews and remote origins never receive speculative scene requests.
test('scene controls are absent on older runtimes and reject remote destinations', async () => {
  const live = await setup({}, { mirage: true });
  const calls = fakeMirage(live.b, { status: { sceneCount: 1 } });
  assert.equal((await live.call('scenes')).ok, false);
  assert.equal((await live.call('scene', { id: 'test', action: 'start' })).ok, false);
  assert.equal(calls.length, 0);
  const { b, call } = await setup({}, { origin: presetOrigin, mirage: true });
  const local = fakeMirage(b);
  assert.equal((await call('tweaks')).sceneCount, 0);
  assert.deepEqual((await call('scenes')).scenes, []);
  assert.equal(
    local.some(([, url]) => url.includes('/scenes')),
    false,
  );
});
