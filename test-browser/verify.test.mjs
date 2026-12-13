import { ownedFixture, makeTemporaryDirectorySync } from '../mirage/testing/owned-fixture.mjs';
// @test-kind contract: verify is Paqvilo's own CLI behaviour, checked end to end against disposable loopback fixtures.
// Exercises the real verify command against disposable fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import verify, { diagnosticSnapshot } from '../lense/commands/verify.mjs';
import { OverlaySession } from '../lense/session.mjs';
import { editSource } from '../lense/source-edit.mjs';
import { createFixture, HOME_ID, SITE } from '../test/fixture.mjs';
import { PROFILE_RELEASE_RETRIES } from './helpers/profile-cleanup.mjs';
import { syntheticEvidencePath } from '../scripts/collect-evidence.mjs';
import { finalizeVerifyFixtureEvidence } from './helpers/verify-evidence.mjs';

const CLI_HANG_GUARD_MS = 170_000; // hang guard only: a blocked synchronous child cannot be ended by the test runner
const PAGE_JS = 'window.fixturePage = "original";\n';
const PAGE_CSS = '.fixture-page { color: rgb(10, 20, 30); }\n';
const FORM_JS = 'window.fixtureForm = "original";\n';
const ADVANCED_JS = 'window.fixtureAdvancedStep = "original";\n';
const LIST_JS = 'window.fixtureList = "original";\n';
const TEMPLATE = '<header id="fixture-header">Fixture header content</header>\n';
const UNUSED_TEMPLATE =
  '{% if request.params.id %}\n<div class="fixture-shared-container">\n<p>Conditional content that is absent from the fixture page</p>\n</div>\n{% endif %}\n';
const SNIPPET = 'All fixture content remains isolated on this computer.';
const WEB_JS =
  'window.fixtureWebFile = "original";\nqueueMicrotask(() => { if (window.__paqviloVerifyJs) console.error("fixture-post-edit-console-observation"); });\n';
const WEB_CSS = '.fixture-web { color: rgb(40, 50, 60); }\n';
const IMAGE =
  '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="blue"/></svg>';
const CSS_URL = '/theme space.css';
const IMAGE_URL = '/Badge mark.svg';
const FONT_URL = '/fixture.woff2';
const FONT_BYTES = 'fixture font-response bytes';
const CONFIGURATION_SNIPPET = 'a11b2222-c333-4444-5555-666666666666';
const JS_URL = '/scripts/app.js';
const HELD_JS_URL = '/scripts/held.js';
const escapeXml = (value) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function write(dir, rel, content) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function component(dir, id, type, name, content, attachment) {
  const rel = `powerpagecomponents/${id}/powerpagecomponent.xml`;
  write(
    dir,
    rel,
    `<powerpagecomponent powerpagecomponentid="${id}">\n<content>${escapeXml(JSON.stringify(content))}</content>\n<name>${escapeXml(name)}</name>\n<powerpagecomponenttype>${type}</powerpagecomponenttype>\n${attachment ? `<filecontent mimetype="${attachment.mime}">${escapeXml(attachment.name)}</filecontent>\n` : ''}</powerpagecomponent>`,
  );
  if (attachment) write(dir, `powerpagecomponents/${id}/filecontent/${attachment.name}`, attachment.text);
}

// heldScript, when given, adds a parser-blocking script in front of the page's failing script. It is called for each
// request of that script and the answer waits for the promise it returns, so the document stays in parsing until then.
// documentGate, when given, is called with each request of the start page and its answer waits for the same.
async function fixture(
  t,
  layout,
  uncommittedInline = false,
  startHeadMarkup = '',
  heldScript = null,
  documentGate = null,
) {
  const work = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'pp-verify-acceptance-'));
  const classic = layout === 'classic' ? createFixture() : null;
  const sourceDir = classic?.dir ?? path.join(work, 'enhanced-source');
  const sourceFiles = [];
  if (classic) {
    for (const [rel, text] of [
      ['web-pages/home/content-pages/Home.en-US.webpage.custom_javascript.js', PAGE_JS],
      ['web-pages/home/content-pages/Home.en-US.webpage.custom_css.css', PAGE_CSS],
      ['basic-forms/contact/Contact.basicform.custom_javascript.js', FORM_JS],
      ['advanced-forms/application/steps/details/Details.advancedformstep.custom_javascript.js', ADVANCED_JS],
      ['lists/records/Records.list.custom_javascript.js', LIST_JS],
      ['web-templates/header/Header.webtemplate.source.html', TEMPLATE],
      ['web-templates/a-unused/Unused.webtemplate.source.html', UNUSED_TEMPLATE],
      ['content-snippets/footer-text/Footer-Text.en-US.contentsnippet.value.html', SNIPPET],
      ['content-snippets/a-instrumentation/Instrumentation.en-US.contentsnippet.value.html', CONFIGURATION_SNIPPET],
      ['content-snippets/a-instrumentation/Instrumentation.en-US.contentsnippet.yml', 'adx_name: InstrumentationKey\n'],
      ['web-files/app.js', WEB_JS],
      ['web-files/theme space.css', WEB_CSS],
      ['web-files/Badge.svg', IMAGE],
      ['web-files/fixture.woff2', FONT_BYTES],
      [
        'web-files/fixture.woff2.webfile.yml',
        `adx_name: Fixture Font\nadx_partialurl: fixture.woff2\nadx_parentpageid: ${HOME_ID}\nfilename: fixture.woff2\n`,
      ],
      [
        'web-files/theme space.css.webfile.yml',
        `adx_name: theme space.css\nadx_partialurl: theme space.css\nadx_parentpageid: ${HOME_ID}\nfilename: theme space.css\n`,
      ],
      [
        'web-files/Badge.svg.webfile.yml',
        `adx_name: Badge\nadx_partialurl: Badge mark.svg\nadx_parentpageid: ${HOME_ID}\nfilename: Badge.svg\n`,
      ],
    ])
      sourceFiles.push([write(sourceDir, rel, text), text]);
  } else {
    component(sourceDir, 'home', 2, 'Home', {
      isroot: true,
      partialurl: '/',
      customjavascript: PAGE_JS,
      customcss: PAGE_CSS,
    });
    component(sourceDir, 'form', 15, 'Contact form', { customjavascript: FORM_JS, entityname: 'fixture_synthetic' });
    component(sourceDir, 'scripts', 2, 'Scripts', { isroot: true, partialurl: 'scripts', parentpageid: 'home' });
    component(sourceDir, 'template', 8, 'Header', { source: TEMPLATE });
    component(sourceDir, 'a-unused-template', 8, 'Unused conditional template', { source: UNUSED_TEMPLATE });
    component(sourceDir, 'snippet', 7, 'Footer/Text', { value: SNIPPET });
    component(sourceDir, 'a-instrumentation', 7, 'InstrumentationKey', { value: CONFIGURATION_SNIPPET });
    component(
      sourceDir,
      'js',
      3,
      'App',
      { partialurl: 'app.js', parentpageid: 'scripts' },
      { name: 'app.js', mime: 'application/javascript', text: WEB_JS },
    );
    component(
      sourceDir,
      'css',
      3,
      'Theme',
      { partialurl: 'theme space.css', parentpageid: 'home' },
      { name: 'theme space.css', mime: 'text/css', text: WEB_CSS },
    );
    component(
      sourceDir,
      'image',
      3,
      'Badge',
      { partialurl: 'Badge mark.svg', parentpageid: 'home' },
      { name: 'Badge.svg', mime: 'image/svg+xml', text: IMAGE },
    );
    for (const id of [
      'home',
      'form',
      'scripts',
      'template',
      'a-unused-template',
      'snippet',
      'a-instrumentation',
      'js',
      'css',
      'image',
    ]) {
      const file = path.join(sourceDir, 'powerpagecomponents', id, 'powerpagecomponent.xml');
      sourceFiles.push([file, fs.readFileSync(file, 'utf8')]);
    }
  }
  const inlineFile =
    layout === 'classic'
      ? path.join(sourceDir, 'web-pages/home/content-pages/Home.en-US.webpage.custom_css.css')
      : path.join(sourceDir, 'powerpagecomponents/home/powerpagecomponent.xml');
  const editCss = (text) =>
    editSource({ file: inlineFile, ...(layout === 'enhanced' ? { field: 'customcss' } : {}) }, () => text);
  if (uncommittedInline) editCss('');
  if (classic) classic.commit();
  else if (uncommittedInline) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
    const git = (...args) =>
      execFileSync(
        'git',
        ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=', '-c', 'commit.gpgsign=false', ...args],
        { cwd: sourceDir, env, stdio: 'ignore', windowsHide: true, timeout: CLI_HANG_GUARD_MS },
      );
    git('init', '-q');
    git('add', '-A');
    git('-c', 'user.name=fixture', '-c', 'user.email=fixture@localhost', 'commit', '-q', '-m', 'online baseline');
  }
  if (uncommittedInline) {
    editCss(PAGE_CSS + 'html { --fixture-working-copy: yes; }\n');
    const jsFile =
      layout === 'classic'
        ? path.join(sourceDir, 'web-pages/home/content-pages/Home.en-US.webpage.custom_javascript.js')
        : inlineFile;
    editSource(
      { file: jsFile, ...(layout === 'enhanced' ? { field: 'customjavascript' } : {}) },
      () => PAGE_JS + 'window.fixtureWorkingInline = "yes";\n',
    );
    for (const entry of sourceFiles) entry[1] = fs.readFileSync(entry[0], 'utf8');
  }
  write(sourceDir, '.git/verify-copy-sentinel', 'original Git data must never be copied');
  write(sourceDir, 'node_modules/verify-copy-sentinel', 'dependencies must never be copied');
  write(sourceDir, '.paqvilo/verify-copy-sentinel', 'state must never be copied');
  const outside = path.join(work, 'outside');
  write(outside, 'private.txt', 'linked files must never be copied');
  fs.symlinkSync(outside, path.join(sourceDir, 'linked-outside'), process.platform === 'win32' ? 'junction' : 'dir');
  const html = `<!doctype html><html><head><title>Verification fixture</title>${startHeadMarkup}
<link rel="stylesheet" href="${encodeURI(CSS_URL)}">${uncommittedInline ? '' : `<style>${PAGE_CSS}</style>`}
<script>${PAGE_JS}</script><script src="${JS_URL}"></script>
${classic ? `<script>fetch(${JSON.stringify(FONT_URL)}).then((response) => response.arrayBuffer());</script>` : ''}
<script>window.instrumentationKey = "${CONFIGURATION_SNIPPET}"; document.addEventListener('DOMContentLoaded', () => { const display = document.createElement('p'); display.textContent = window.instrumentationKey; document.body.append(display); });</script>
</head><body>
<div class="fixture-shared-container">
${TEMPLATE}<p class="fixture-page fixture-web">Temporary content only</p>
</div>
<img src="${encodeURI(IMAGE_URL)}" alt="Fixture badge">
<script>${FORM_JS}</script>${classic ? `<script>${ADVANCED_JS}</script><script>${LIST_JS}</script>\n` : ''}<footer>${SNIPPET}</footer>
${heldScript ? `<script src="${HELD_JS_URL}"></script>` : ''}<script>throw new Error("fixture-existing-runtime-error");</script>
</body></html>`;
  const requests = [];
  const server = http.createServer((request, response) => {
    if (!request.url.startsWith('/')) {
      response.writeHead(403).end();
      return;
    }
    const pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);
    requests.push({ pathname, method: request.method });
    if (pathname === '/frame-hop') return response.writeHead(302, { location: '/frame-target' }).end();
    if (pathname === '/frame-target')
      return response.writeHead(200, { 'content-type': 'text/html' }).end('<p>Frame</p>');
    if (pathname === '/return-home') return response.writeHead(302, { location: '/' }).end();
    const assets = {
      [JS_URL]: ['application/javascript', WEB_JS],
      [CSS_URL]: ['text/css', WEB_CSS],
      [IMAGE_URL]: ['image/svg+xml', IMAGE],
      [FONT_URL]: ['font/woff2', FONT_BYTES],
    };
    if (heldScript && pathname === HELD_JS_URL) {
      void Promise.resolve(heldScript()).then(() =>
        response.writeHead(200, { 'content-type': 'application/javascript', 'cache-control': 'no-store' }).end(''),
      );
      return;
    }
    const content = assets[pathname] ?? (pathname === '/' ? ['text/html; charset=utf-8', html] : null);
    if (content && pathname === '/' && documentGate) {
      void Promise.resolve(documentGate(request)).then(() =>
        response.writeHead(200, { 'content-type': content[0], 'cache-control': 'no-store' }).end(content[1]),
      );
    } else if (content)
      response.writeHead(200, { 'content-type': content[0], 'cache-control': 'no-store' }).end(content[1]);
    else response.writeHead(404).end('fixture only');
  });
  server.on('connect', (_request, socket) => {
    // Chromium may reset a denied background TLS connection before reading our response.
    socket.on('error', () => {});
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  ownedFixture(t).add(async () => {
    // Fixture teardown also runs after a failed test, before the lab can inspect its temporary directory.
    let published = false;
    try {
      const evidence = finalizeVerifyFixtureEvidence(
        {
          fixtureRoot: work,
          outputRoot: fileURLToPath(new URL('../.paqvilo/', import.meta.url)),
        },
        t.signal,
      );
      published = evidence.canRemove;
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      if (classic) {
        fs.unlinkSync(path.join(sourceDir, 'linked-outside'));
        classic.cleanup();
      }
      if (published) fs.rmSync(work, { recursive: true, force: true, ...PROFILE_RELEASE_RETRIES });
    }
  });
  return {
    work,
    sourceDir,
    sourceFiles,
    requests,
    cfg: {
      sourceDir,
      origin: `http://127.0.0.1:${server.address().port}`,
      siteName: layout,
      envName: 'loopback-only',
      sourceMaps: true,
      site: structuredClone(SITE),
      stateDir: path.join(work, 'state'),
      configDir: work,
      browser: {
        channel: process.env.PAQVILO_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium'),
        headless: true,
        bypassCSP: false,
        profileDir: 'profiles',
      },
    },
  };
}

function reportFor(cfg) {
  const dir = path.join(cfg.stateDir, 'verify');
  const names = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
  assert.equal(names.length, 1);
  return {
    report: JSON.parse(fs.readFileSync(path.join(dir, names[0]), 'utf8')),
    screenshot: path.join(dir, names[0].replace(/\.json$/, '.png')),
  };
}

function assertCopyIsolation(work) {
  const copied = path.join(work, 'source');
  assert.ok(fs.existsSync(path.join(copied, '.git')), 'verify creates its own fresh Git baseline');
  for (const rel of ['.git/verify-copy-sentinel', '.paqvilo', 'node_modules', 'linked-outside']) {
    assert.equal(fs.existsSync(path.join(copied, rel)), false, `${rel} must not enter the verification copy`);
  }
}

for (const layout of ['classic', 'enhanced'])
  for (const uncommittedInline of [false, true]) {
    test(`verify command exercises ${layout} resources${uncommittedInline ? ' with uncommitted inline CSS/JS and an empty deployed CSS baseline' : ' with structured/strict reporting'} on loopback`, async (t) => {
      const fx = await fixture(t, layout, uncommittedInline);
      const strict = layout === 'classic' && !uncommittedInline;
      if (layout === 'classic') {
        fx.cfg.sourceDir = path.join(fx.work, 'source-root-junction');
        fs.symlinkSync(fx.sourceDir, fx.cfg.sourceDir, process.platform === 'win32' ? 'junction' : 'dir');
      }
      const launch = chromium.launchPersistentContext;
      let temporaryWork;
      let opened;
      chromium.launchPersistentContext = async function (profileDir, options) {
        temporaryWork = path.dirname(profileDir);
        assertCopyIsolation(temporaryWork);
        opened = await launch.call(this, profileDir, {
          ...options,
          proxy: { server: fx.cfg.origin, bypass: '127.0.0.1,localhost' },
          args: [
            ...options.args,
            '--disable-background-networking',
            '--disable-component-update',
            '--disable-sync',
            '--disable-domain-reliability',
            '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
          ],
        });
        if (uncommittedInline) {
          const close = opened.close.bind(opened);
          opened.close = async (...args) => {
            try {
              const page = opened.pages().find((page) => page.url().startsWith(fx.cfg.origin));
              assert.ok(page, 'verification reached the fixture page');
              assert.deepEqual(
                await page.evaluate(() => ({
                  css: getComputedStyle(document.documentElement).getPropertyValue('--fixture-working-copy').trim(),
                  js: window.fixtureWorkingInline,
                })),
                { css: 'yes', js: 'yes' },
                'selected edits preserve original working-copy content as well as the verification marker',
              );
            } finally {
              await close(...args);
            }
          };
        }
        opened.once('close', () => {
          closed = true;
        });
        return opened;
      };
      let closed = false;
      const stdout = [];
      const log = console.log;
      if (layout === 'enhanced') console.log = (line) => stdout.push(line);
      let result;
      try {
        result = await verify(fx.cfg, { strict, json: layout === 'enhanced' });
      } finally {
        chromium.launchPersistentContext = launch;
        console.log = log;
        const report = reportFor(fx.cfg).report;
        fs.writeFileSync(
          syntheticEvidencePath(
            fileURLToPath(new URL('../.paqvilo/', import.meta.url)),
            'extended-round',
            `verify-${layout}-${uncommittedInline ? 'working-copy' : 'baseline'}.json`,
          ),
          JSON.stringify(report, null, 2),
        );
      }
      assert.equal(result, strict ? 1 : 0);
      const { report, screenshot } = reportFor(fx.cfg);
      assert.equal(report.passed, !strict, 'strict mode fails the newly observed post-edit console error');
      assert.equal(report.inlineBaseline.available, layout === 'classic' || uncommittedInline);
      if (uncommittedInline) {
        assert.equal(report.inlineBaseline.strategy, 'selected-git-reference');
        assert.equal(report.inlineBaseline.seededSources.length, 2);
        assert.equal(report.checks.find((check) => check.name === 'nothing is overridden before any edit').ok, true);
      } else if (layout === 'enhanced') {
        assert.equal(report.inlineBaseline.strategy, 'working-copy');
        assert.match(report.inlineBaseline.fallbackReason, /Cannot read baseline/);
      }
      if (layout === 'enhanced') {
        assert.equal(stdout.length, 1, 'JSON mode writes exactly one JSON document to stdout');
        assert.deepEqual(JSON.parse(stdout[0]), report);
      }
      assert.ok(fs.statSync(screenshot).size > 0);
      const required = [
        'web file (CSS)',
        'web file (JS)',
        'web file (image)',
        'page custom CSS',
        'page custom JS',
        'web template',
        'content snippet',
      ];
      required.push('basic-form-js');
      if (layout === 'classic') required.push('advanced-form-step-js', 'list-js', 'web file (font)');
      for (const prefix of required) {
        const check = report.checks.find((entry) => entry.name.startsWith(prefix));
        assert.ok(check, `missing coverage: ${prefix}`);
        assert.equal(check.ok, true, `${prefix}: ${check.detail}`);
      }
      const skipped = report.checks.filter((entry) => entry.ok === null).map((entry) => entry.name);
      assert.deepEqual(skipped, []);
      assert.equal(report.coverage, 'complete');
      const templateCheck = report.checks.find((entry) => entry.name.startsWith('web template'));
      assert.ok(
        !templateCheck.name.includes('a-unused'),
        'generic shared containers never attribute an unused conditional template',
      );
      assert.match(templateCheck.detail, /server-side template execution is not inferred/);
      assert.ok(
        !report.checks.find((entry) => entry.name.startsWith('content snippet')).name.includes('instrumentation'),
        'a configuration GUID occurring only in original JavaScript is never edited, even if JavaScript later prints it in the page',
      );
      assert.ok(
        report.diagnostics.baseline.problems.some(
          (problem) => problem.type === 'error' && problem.text === 'fixture-existing-runtime-error',
        ),
      );
      assert.ok(
        report.diagnostics.afterEdits.problems.some((problem) => problem.text === 'fixture-existing-runtime-error'),
      );
      assert.ok(report.diagnostics.comparison.problems.existingCount >= 1);
      assert.ok(
        !report.diagnostics.comparison.problems.newObservations.some(
          (problem) => problem.text === 'fixture-existing-runtime-error',
        ),
        'shifted line numbers do not reclassify a baseline error',
      );
      assert.ok(
        report.diagnostics.comparison.problems.newObservations.some(
          (problem) => problem.type === 'console' && problem.text === 'fixture-post-edit-console-observation',
        ),
      );
      assert.ok(!JSON.stringify(report.diagnostics).includes('sourceDir'));
      assert.ok(!JSON.stringify(report.diagnostics).includes('"token"'));
      assert.equal(closed, true, 'verify closes its browser');
      assert.equal(fs.existsSync(temporaryWork), false, 'verify deletes its temporary source and profile');
      assert.ok(
        fx.requests.every((request) => request.method === 'GET'),
        'the fixture receives only reads',
      );
      assert.ok(fx.requests.some((request) => request.pathname === CSS_URL));
      assert.ok(fx.requests.some((request) => request.pathname === IMAGE_URL));
      for (const [file, original] of fx.sourceFiles)
        assert.equal(fs.readFileSync(file, 'utf8'), original, 'the caller source stays unchanged');
    });
  }

// A request notification of the browser can trail the document it reports (lense/intercept.mjs answers documents on
// a DevTools session of its own). `trail` delivers the page's request notifications that many milliseconds later, or,
// as 'commit', each main-frame document's only once the page has committed it. `gated` holds the replacement document
// until verify waits for it. 'body' starts the reload when Verify reads the first
// response and holds that read until the replacement is released.
for (const [name, trail, gated] of [
  ['verify reads the displayed document when the start page reloads itself after its first document', 0, true],
  ['verify waits for the replacement when the request notifications trail the documents they report', 400, true],
  ['verify follows a replacement while the previous response body is still pending', 'body', true],
  [
    'verify reads the reloaded start page when its request notification trails the commit of its document',
    'commit',
    false,
  ],
])
  test(name, async (t) => {
    const reload =
      trail === 'body'
        ? `window.bodyRequested().then(() => {
      const frame = document.createElement('iframe');
      frame.onload = () => location.replace('/return-home');
      frame.src = '/frame-hop';
      document.body.append(frame);
    })`
        : 'location.reload()';
    const reloadOnce = `<script>addEventListener('load', () => { if (!sessionStorage.getItem('reloaded')) { sessionStorage.setItem('reloaded', '1'); ${reload}; } });</script>`;
    const secondRequested = Promise.withResolvers();
    const secondResponse = Promise.withResolvers();
    const navigationReturned = Promise.withResolvers();
    let documentRequests = 0;
    let replacementReleased = false;
    let replacementWaits = 0;
    const fx = await fixture(t, 'classic', false, reloadOnce, null, () => {
      documentRequests++;
      if (documentRequests === 2) {
        secondRequested.resolve();
        if (gated) return secondResponse.promise;
      }
    });
    fx.cfg.sourceDir = path.join(fx.work, 'source-root-junction');
    fs.symlinkSync(fx.sourceDir, fx.cfg.sourceDir, process.platform === 'win32' ? 'junction' : 'dir');
    const launch = chromium.launchPersistentContext;
    chromium.launchPersistentContext = async function (profileDir, options) {
      assertCopyIsolation(path.dirname(profileDir));
      const context = await launch.call(this, profileDir, {
        ...options,
        proxy: { server: fx.cfg.origin, bypass: '127.0.0.1,localhost' },
        args: [
          ...options.args,
          '--disable-background-networking',
          '--disable-component-update',
          '--disable-sync',
          '--disable-domain-reliability',
          '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
        ],
      });
      const page = context.pages()[0];
      if (trail === 'body') {
        const reading = Promise.withResolvers();
        // Release the fixture's gates on cancellation too, so Verify can close its browser.
        t.signal.addEventListener(
          'abort',
          () => {
            reading.resolve();
            navigationReturned.resolve();
            secondResponse.resolve();
          },
          { once: true },
        );
        // The listener reads eagerly. Release the browser only after goto has
        // returned to Verify and its continuation is waiting for those bytes.
        await page.exposeFunction('bodyRequested', async () => {
          await Promise.all([reading.promise, navigationReturned.promise]);
          await new Promise(setImmediate);
        });
        const holdFirstBody = (response) => {
          if (!response.request().isNavigationRequest() || response.frame() !== page.mainFrame()) return;
          page.off('response', holdFirstBody);
          response.text = async () => {
            reading.resolve();
            await secondResponse.promise;
            // Only the replacement contains the resources asserted below.
            return '<!doctype html><title>Superseded document</title>';
          };
        };
        page.on('response', holdFirstBody);
      } else if (trail) {
        const on = page.on.bind(page);
        const committed = () =>
          new Promise((resolve) => {
            const navigated = (frame) => {
              if (frame !== page.mainFrame()) return;
              page.off('framenavigated', navigated);
              resolve();
            };
            on('framenavigated', navigated);
          });
        const mainDocument = (request) => {
          try {
            return request.isNavigationRequest() && request.frame() === page.mainFrame();
          } catch {
            return false;
          }
        };
        const later = (listener) => (request) => {
          if (trail !== 'commit') setTimeout(() => listener(request), trail);
          else if (mainDocument(request)) committed().then(() => listener(request));
          else listener(request);
        };
        page.on = (type, listener) => on(type, type === 'request' ? later(listener) : listener);
      }
      const goto = page.goto.bind(page);
      const load = page.waitForLoadState.bind(page);
      let initialGoto = true;
      let initialLoad = true;
      page.goto = (...args) => {
        if (!initialGoto && !replacementReleased) throw new Error('verify replaced a pending observed navigation');
        initialGoto = false;
        if (trail === 'body')
          return goto(...args).then((response) => {
            navigationReturned.resolve();
            return response;
          });
        return goto(...args);
      };
      page.waitForLoadState = async (...args) => {
        if (initialLoad && args[0] === 'load') {
          initialLoad = false;
          await secondRequested.promise;
          return;
        }
        return load(...args);
      };
      return context;
    };
    const output = [];
    const log = console.log;
    const logError = console.error;
    console.log = (...values) => output.push(values.join(' '));
    console.error = (...values) => output.push(values.join(' '));
    let result;
    try {
      result = await verify(
        fx.cfg,
        { strict: true },
        {
          onPhase: (phase) => {
            if (phase === 'start-page-document-wait') {
              replacementWaits++;
              replacementReleased = true;
              secondResponse.resolve();
            }
          },
        },
      );
    } finally {
      secondResponse.resolve();
      chromium.launchPersistentContext = launch;
      console.log = log;
      console.error = logError;
    }
    const { report } = reportFor(fx.cfg);
    assert.equal(replacementWaits, 1, 'verification waits for the already requested replacement document');
    if (trail === 'body') {
      assert.deepEqual(
        fx.requests
          .map(({ pathname }) => pathname)
          .filter((p) => ['/frame-hop', '/frame-target', '/return-home'].includes(p)),
        ['/frame-hop', '/frame-target', '/return-home'],
      );
    }
    assert.doesNotMatch(output.join('\n'), /Response body is not available/);
    assert.doesNotMatch(String(report.error ?? ''), /Response body is not available/);
    assert.ok(
      fx.requests.filter((request) => request.pathname === '/').length >= 2,
      'the start page really reloaded itself',
    );
    assert.equal(result, 1);
    assert.equal(report.passed, false, 'strict mode fails the newly observed post-edit console error');
    assert.equal(report.checks.find((check) => check.name === 'page loads through the overlay')?.ok, true);
    const required = [
      'web file (CSS)',
      'web file (JS)',
      'web file (image)',
      'page custom CSS',
      'page custom JS',
      'web template',
      'content snippet',
      'basic-form-js',
      'advanced-form-step-js',
      'list-js',
    ];
    for (const prefix of required) {
      const check = report.checks.find((entry) => entry.name.startsWith(prefix));
      assert.ok(check, `missing coverage: ${prefix}`);
      assert.equal(check.ok, true, `${prefix}: ${check.detail}`);
    }
  });

test('verify writes failure evidence and removes its temporary copy when browser setup fails', async (t) => {
  const fx = await fixture(t, 'classic');
  const launch = chromium.launchPersistentContext;
  let temporaryWork;
  chromium.launchPersistentContext = async (profileDir) => {
    temporaryWork = path.dirname(profileDir);
    assertCopyIsolation(temporaryWork);
    throw new Error('deliberate browser setup failure in loopback acceptance');
  };
  const stdout = [];
  const log = console.log;
  console.log = (line) => stdout.push(line);
  try {
    assert.equal(await verify(fx.cfg, { json: true }), 1);
  } finally {
    chromium.launchPersistentContext = launch;
    console.log = log;
  }
  assert.equal(stdout.length, 1);
  assert.deepEqual(JSON.parse(stdout[0]), reportFor(fx.cfg).report);
  assert.equal(reportFor(fx.cfg).report.coverage, 'incomplete');
  assert.equal(reportFor(fx.cfg).report.passed, false);
  assert.match(reportFor(fx.cfg).report.error, /deliberate browser setup failure/);
  assert.equal(reportFor(fx.cfg).report.diagnostics.baseline, null);
  assert.equal(reportFor(fx.cfg).report.diagnostics.afterEdits, null);
  assert.equal(fs.existsSync(temporaryWork), false);
  assert.equal(fx.requests.length, 0);
});

test(
  'verify keeps its event loop running while a busy profile file blocks temporary-copy removal',
  {
    // Exclusive (non-shared) file handles that block deletion are a Windows capability.
    skip: process.platform !== 'win32' && 'mandatory file locks exist only on Windows',
  },
  async (t) => {
    const fx = await fixture(t, 'classic');
    const launch = chromium.launchPersistentContext;
    let temporaryWork, holder;
    ownedFixture(t).add(() => holder?.kill());
    chromium.launchPersistentContext = async (profileDir) => {
      temporaryWork = path.dirname(profileDir);
      const busy = path.join(profileDir, 'Default', 'chrome_debug.log');
      fs.mkdirSync(path.dirname(busy), { recursive: true });
      // Another process holds a profile file without sharing delete access, as an exiting browser
      // or a scanner can. It lets go only when this process's event loop runs again.
      holder = spawn(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `$f=[IO.File]::Open('${busy}','OpenOrCreate','ReadWrite','None'); 'held'; [Console]::In.ReadLine() | Out-Null; $f.Close()`,
        ],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] },
      );
      await once(holder.stdout, 'data');
      setImmediate(() => holder.stdin.end());
      throw new Error('deliberate browser setup failure with a busy profile file');
    };
    const log = console.log;
    console.log = () => {};
    try {
      assert.equal(await verify(fx.cfg, { json: true }), 1);
    } finally {
      chromium.launchPersistentContext = launch;
      console.log = log;
    }
    const { report } = reportFor(fx.cfg);
    assert.match(report.error, /deliberate browser setup failure/);
    assert.doesNotMatch(report.error, /Cleanup incomplete/);
    assert.deepEqual(report.cleanup.errors, []);
    assert.equal(report.cleanup.temporarySourceRemoved, true);
    assert.equal(fs.existsSync(temporaryWork), false);
  },
);

test('diagnostic snapshots copy bounded fields without panel secrets or source bodies', () => {
  const state = {
    token: 'never-save-this-session-token',
    sourceDir: 'never-save-this-source-dir',
    items: [{ online: 'never-save-this-source-body' }],
    problems: [
      {
        type: 'error',
        text: 'existing failure',
        count: 2,
        where: 'https://user:password@example.test/script.js?secret=token#fragment',
        line: 7,
        online: 'never-save-this-source-body',
      },
    ],
    notes: Array.from({ length: 250 }, (_, i) => ({
      rel: `source-${i}`,
      reason: 'x'.repeat(1200),
      source: 'never-save-this-source-body',
    })),
    needsDeploy: [{ rel: 'unresolved-page.js', reason: 'page URL cannot be resolved' }],
  };
  const snapshot = diagnosticSnapshot(state);
  state.problems[0].text = 'mutated later';
  state.needsDeploy[0].reason = 'mutated later';
  assert.equal(snapshot.problems[0].text, 'existing failure');
  assert.equal(snapshot.problems[0].where, 'https://example.test/script.js');
  assert.equal(snapshot.needsDeploy[0].reason, 'page URL cannot be resolved');
  assert.equal(snapshot.notes.length, 200);
  assert.equal(snapshot.notes[0].reason.length, 1000);
  assert.equal(snapshot.counts.notes, 250);
  assert.equal(snapshot.truncated.notes, true);
  assert.ok(!JSON.stringify(snapshot).includes('never-save'));
});

test('verify writes failure evidence and removes a partial copy when copying sources fails', async (t) => {
  const fx = await fixture(t, 'classic');
  const copy = fs.cpSync;
  let temporaryWork;
  fs.cpSync = (_source, target) => {
    temporaryWork = path.dirname(target);
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'partial.txt'), 'incomplete copy');
    throw new Error('deliberate copy failure in loopback acceptance');
  };
  try {
    await assert.rejects(verify(fx.cfg, {}), /deliberate copy failure.*\nVerification report:/);
  } finally {
    fs.cpSync = copy;
  }
  assert.equal(reportFor(fx.cfg).report.passed, false);
  assert.match(reportFor(fx.cfg).report.error, /deliberate copy failure/);
  assert.equal(fs.existsSync(temporaryWork), false);
  assert.equal(fx.requests.length, 0);
});

test('verify reads the after-edit diagnostics once the document reloaded for the last edit has loaded', async (t) => {
  let temporaryWork, release;
  const loadAwaited = new Promise((resolve) => {
    release = resolve;
  });
  // The last edit verify saves is the second marker in the web file script. A document requested after it stays in
  // parsing, in front of its failing script, until verify reports that it waits for the document to load.
  const lastEditSaved = () =>
    Boolean(temporaryWork) &&
    fs.readFileSync(path.join(temporaryWork, 'source/web-files/app.js'), 'utf8').split('__paqviloVerifyJs=').length ===
      3;
  const fx = await fixture(t, 'classic', false, '', () => (lastEditSaved() ? loadAwaited : null));
  ownedFixture(t).add(async () => {
    release();
  });
  fx.cfg.sourceDir = path.join(fx.work, 'source-root-junction');
  fs.symlinkSync(fx.sourceDir, fx.cfg.sourceDir, process.platform === 'win32' ? 'junction' : 'dir');
  const launch = chromium.launchPersistentContext;
  chromium.launchPersistentContext = async function (profileDir, options) {
    temporaryWork = path.dirname(profileDir);
    return launch.call(this, profileDir, {
      ...options,
      proxy: { server: fx.cfg.origin, bypass: '127.0.0.1,localhost' },
      args: [
        ...options.args,
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-sync',
        '--disable-domain-reliability',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
      ],
    });
  };
  const phases = [];
  const log = console.log;
  console.log = () => {};
  try {
    await verify(
      fx.cfg,
      {},
      {
        onPhase: (phase) => {
          phases.push(phase);
          if (phase === 'after-edits-load') release();
        },
      },
    );
  } finally {
    chromium.launchPersistentContext = launch;
    console.log = log;
  }
  const { report } = reportFor(fx.cfg);
  assert.deepEqual(phases, ['inline-script-edits', 'edits-saved', 'after-edits-load']);
  assert.equal(
    fx.requests.filter((request) => request.pathname === HELD_JS_URL).length >= 2,
    true,
    'the page was reloaded for the edits',
  );
  assert.equal(report.checks.find((check) => check.name === 'second JS edit reloads the page and runs')?.ok, true);
  assert.ok(
    report.diagnostics.afterEdits.problems.some(
      (problem) => problem.type === 'error' && problem.text === 'fixture-existing-runtime-error',
    ),
    'the error of the reloaded document is in the after-edit diagnostics',
  );
});

test('verify waits for the recorded inline replacement when the edited script already ran from disk', async (t) => {
  // With source maps an unchanged inline script is served from the file on disk. The watcher's reload for the first
  // edits is held until the inline script edits are saved, so it runs the edited scripts before their sources were
  // refreshed. Every later reload is held until the run has read the page custom JS marker once, so the reload that
  // records the replacements cannot start before that read.
  const firstReload = Promise.withResolvers();
  const editsSaved = Promise.withResolvers();
  const markerRead = Promise.withResolvers();
  let markerBeforeReplacement = null;
  let armed = false;
  let reloads = 0;
  ownedFixture(t).add(async () => {
    firstReload.resolve();
    editsSaved.resolve();
    markerRead.resolve();
  });
  const fx = await fixture(t, 'classic');
  const launch = chromium.launchPersistentContext;
  chromium.launchPersistentContext = async function (profileDir, options) {
    const context = await launch.call(this, profileDir, {
      ...options,
      proxy: { server: fx.cfg.origin, bypass: '127.0.0.1,localhost' },
      args: [
        ...options.args,
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-sync',
        '--disable-domain-reliability',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
      ],
    });
    const page = context.pages()[0];
    const goto = page.goto.bind(page);
    const evaluate = page.evaluate.bind(page);
    // the watcher reloads with waitUntil 'commit'; verify's own start page navigation waits for the DOM
    page.goto = async (url, options) => {
      if (armed && options?.waitUntil === 'commit') {
        reloads++;
        if (reloads === 1) {
          firstReload.resolve();
          await editsSaved.promise;
        } else await markerRead.promise;
      }
      return goto(url, options);
    };
    page.evaluate = async (fn, ...rest) => {
      const result = await evaluate(fn, ...rest);
      if (markerBeforeReplacement === null && String(fn).includes('__paqviloVerifyInlineJs')) {
        markerBeforeReplacement = result;
        markerRead.resolve();
      }
      return result;
    };
    return context;
  };
  const log = console.log;
  console.log = () => {};
  try {
    await verify(
      fx.cfg,
      {},
      {
        onPhase: (phase) => {
          if (phase === 'edits-saved') editsSaved.resolve();
          if (phase !== 'inline-script-edits') return undefined;
          armed = true;
          return firstReload.promise;
        },
      },
    );
  } finally {
    chromium.launchPersistentContext = launch;
    console.log = log;
  }
  const { report } = reportFor(fx.cfg);
  assert.equal(markerBeforeReplacement, true, 'the edited page script ran before its replacement was recorded');
  assert.ok(reloads >= 2, 'the inline script edits were applied by a later reload');
  for (const prefix of ['page custom JS', 'basic-form-js', 'advanced-form-step-js', 'list-js']) {
    const check = report.checks.find((entry) => entry.name.startsWith(prefix));
    assert.ok(check, `missing coverage: ${prefix}`);
    assert.deepEqual({ ok: check.ok, detail: check.detail }, { ok: true, detail: 'replaced inline block' }, prefix);
  }
});

// @test-kind contract: verify reads the online page only after the watcher has applied every save it made.
test('verify asks whether the page is still online only after the refresh for its later saves has reloaded it', async (t) => {
  // An enhanced component XML save reloads the whole model from disk. The watcher's first refresh is held until every
  // edit is saved, so its reload shows all of them. The later saves then wait in a second refresh, which is held until
  // the content snippet check, the last edit check, has passed. The online check's request of the page is answered
  // only once the reload of that second refresh has committed, so a run that sends it earlier loses its page.
  const homeRefresh = Promise.withResolvers();
  const editsSaved = Promise.withResolvers();
  const snippetChecked = Promise.withResolvers();
  const laterReloadCommitted = Promise.withResolvers();
  const stage = { armed: false, first: 'waiting', second: 'waiting' };
  let laterReloads = 0;
  let onlineRequests = 0;
  let onlineRequestsBeforeCommit = 0;
  ownedFixture(t).add(async () => {
    homeRefresh.resolve();
    editsSaved.resolve();
    snippetChecked.resolve();
    laterReloadCommitted.resolve();
  });
  const fx = await fixture(t, 'enhanced', false, '', null, (request) => {
    // a document navigation accepts HTML first; the online check's fetch from the page accepts anything
    if (/^text\/html/.test(request.headers.accept ?? '') || stage.second === 'waiting') return null;
    onlineRequests++;
    if (stage.committed !== true) onlineRequestsBeforeCommit++;
    return laterReloadCommitted.promise;
  });
  const refreshAsync = OverlaySession.prototype.refreshAsync;
  const homeXml = path.join('powerpagecomponents', 'home', 'powerpagecomponent.xml');
  OverlaySession.prototype.refreshAsync = async function (files, options) {
    if (stage.armed && stage.first === 'waiting' && files.some((file) => path.resolve(file).endsWith(homeXml))) {
      stage.first = 'held';
      homeRefresh.resolve();
      await editsSaved.promise;
      try {
        return await refreshAsync.call(this, files, options);
      } finally {
        stage.first = 'applied';
      }
    }
    if (stage.first === 'applied' && stage.second === 'waiting') {
      stage.second = 'held';
      await snippetChecked.promise;
      stage.second = 'released';
    }
    return refreshAsync.call(this, files, options);
  };
  const launch = chromium.launchPersistentContext;
  chromium.launchPersistentContext = async function (profileDir, options) {
    const context = await launch.call(this, profileDir, {
      ...options,
      proxy: { server: fx.cfg.origin, bypass: '127.0.0.1,localhost' },
      args: [
        ...options.args,
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-sync',
        '--disable-domain-reliability',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
      ],
    });
    const page = context.pages()[0];
    const goto = page.goto.bind(page);
    // the watcher reloads with waitUntil 'commit' and returns once the new document has committed
    page.goto = async (url, options) => {
      const later = options?.waitUntil === 'commit' && stage.second === 'released';
      const response = await goto(url, options);
      if (later) {
        laterReloads++;
        stage.committed = true;
        laterReloadCommitted.resolve();
      }
      return response;
    };
    return context;
  };
  const output = [];
  const log = console.log;
  const logError = console.error;
  const capture = (...values) => {
    const line = values.join(' ');
    output.push(line);
    if (/^\s*PASS\s+content snippet\b/.test(line)) snippetChecked.resolve();
  };
  console.log = capture;
  console.error = capture;
  let result;
  try {
    result = await verify(
      fx.cfg,
      {},
      {
        onPhase: (phase) => {
          if (phase === 'edits-saved') editsSaved.resolve();
          if (phase !== 'inline-script-edits') return undefined;
          stage.armed = true;
          return homeRefresh.promise;
        },
      },
    );
  } finally {
    OverlaySession.prototype.refreshAsync = refreshAsync;
    chromium.launchPersistentContext = launch;
    console.log = log;
    console.error = logError;
  }
  const { report } = reportFor(fx.cfg);
  assert.equal(stage.first, 'applied', 'the first refresh read the component sources after every edit was saved');
  assert.equal(stage.second, 'released', 'the later saves waited in a second refresh until the last edit check');
  assert.ok(laterReloads >= 1, 'the second refresh reloaded the page');
  assert.equal(onlineRequests, 1, 'the online check asked for the page once');
  assert.equal(onlineRequestsBeforeCommit, 0, 'the online check asked for the page after the later reload committed');
  assert.equal(report.error, undefined);
  assert.equal(result, 0);
  assert.equal(
    report.checks.find((check) => check.name === 'the rest of the page still comes from the online site')?.ok,
    true,
  );
});
