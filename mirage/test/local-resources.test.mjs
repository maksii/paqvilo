// @test-kind contract: Paqvilo's own localResources setting, documented in mirage/docs/platform-resources.md
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { createSimulator } from '../server.mjs';
import { createLocalResources, localResourceSettings } from '../lib/local-resources.mjs';
import { profileFixture } from './fixtures/deployment-profiles.mjs';

const PAGE = `<html><head>
<script src="https://cdn.contoso.test/lib.js?v=2" integrity="sha256-AAAA" crossorigin="anonymous"></script>
<link rel="stylesheet" href="//cdn.contoso.test/site.css">
<script src="https://www.googletagmanager.com/gtag/js?id=G-1"></script>
</head><body><iframe title="Report" src="https://reports.contoso.test/embed?id=1&amp;page=2"></iframe>
<script src="https://other.contoso.test/kept.js"></script><p>https://cdn.contoso.test/lib.js</p></body></html>`;

async function site(t, localResources, options = {}) {
  const fixture = await profileFixture(t);
  await fs.writeFile(path.join(fixture.sourceDir, 'web-templates/Main.webtemplate.source.html'), PAGE);
  await fs.mkdir(path.join(fixture.root, 'local'));
  await fs.writeFile(path.join(fixture.root, 'local/lib.js'), 'window.lib = "local";');
  await fs.writeFile(path.join(fixture.root, 'local/site.css'), 'h1 { color: red }');
  await fs.writeFile(
    path.join(fixture.root, 'local/report.html'),
    '<html><body>Local report<script src="https://cdn.contoso.test/lib.js"></script></body></html>',
  );
  const app = await createSimulator({
    sourceDir: fixture.sourceDir,
    projectRoot: fixture.root,
    port: 0,
    watch: false,
    contentPolicyDefaults: { confinePortalPages: true },
    localResources,
    ...options,
  });
  fixture.onCleanup(() => app.close());
  const diagnostics = async () => (await (await fetch(app.url + '/_sim/api/diagnostics')).json()).diagnostics;
  return { ...fixture, app, diagnostics };
}
const MAP = [
  { url: 'https://cdn.contoso.test/lib.js', file: 'local/lib.js' },
  { url: 'https://cdn.contoso.test/site.css', file: 'local/site.css' },
  { url: 'https://reports.contoso.test/embed', file: 'local/report.html' },
  { standIn: 'telemetry' },
];

test('the client precedes the first script of a document with an implied head and leaves fragments alone', () => {
  const { localize } = createLocalResources([{ standIn: 'telemetry' }], {});
  const fragment = '<p title="<head>">Example</p><!-- </body> --><script>window.note = "</body>"</script>';
  assert.equal(localize(fragment), fragment);
  const prefix = '<html><body>';
  const client = '<script data-sim-local-only="resources" src="/_sim-local/resources/client.js"></script>';
  const document = localize(prefix + fragment + '</body></html>');
  assert.equal(document, prefix + client + fragment + '</body></html>');
  assert.equal(localize(document), document);
});

test('mapped scripts, style sheets and frames load from the runtime under the unchanged policy', async (t) => {
  const { app, diagnostics } = await site(t, MAP);
  const response = await fetch(app.url + '/');
  const html = await response.text();
  assert.match(html, /<script src="\/_sim-local\/resources\/0\/script\?v=2" +crossorigin="anonymous">/);
  assert.match(html, /href="\/_sim-local\/resources\/1\/link"/);
  assert.match(html, /src="\/_sim-local\/resources\/2\/iframe\?id=1&amp;page=2"/);
  assert.match(html, /src="\/_sim-local\/resources\/3\/script\?id=G-1"/);
  assert.match(html, /src="https:\/\/other\.contoso\.test\/kept\.js"/);
  assert.match(html, /<p>https:\/\/cdn\.contoso\.test\/lib\.js<\/p>/);
  const policy = response.headers.get('content-security-policy');
  assert.doesNotMatch(policy, /contoso|https:/);
  const script = await fetch(app.url + '/_sim-local/resources/0/script?v=2');
  assert.equal(await script.text(), 'window.lib = "local";');
  assert.match(script.headers.get('content-type'), /javascript/);
  const frame = await fetch(app.url + '/_sim-local/resources/2/iframe');
  assert.equal(frame.headers.get('content-security-policy'), policy, 'a framed file is confined as its page is');
  assert.match(await frame.text(), /Local report<script src="\/_sim-local\/resources\/0\/script">/);
  const quiet = await fetch(app.url + '/_sim-local/resources/3/script');
  assert.match(await quiet.text(), /Local stand-in/);
  const found = await diagnostics();
  assert.deepEqual(
    found
      .filter((item) => item.code === 'LOCAL_RESOURCE_REPLACED')
      .map((item) => [item.url, item.file])
      .sort(),
    [
      ['https://cdn.contoso.test/lib.js', 'local/lib.js'],
      ['https://cdn.contoso.test/site.css', 'local/site.css'],
      ['https://reports.contoso.test/embed', 'local/report.html'],
    ],
  );
  assert.equal(found.filter((item) => item.code === 'LOCAL_RESOURCE_STAND_IN').length, 1);
  const { localResources } = await (await fetch(app.url + '/_sim/api/status')).json();
  assert.deepEqual(localResources[0], {
    url: 'https://cdn.contoso.test/lib.js',
    file: 'local/lib.js',
    available: true,
  });
});

test('a URL with the default port of its scheme is the URL without it, and a configured content type is sent', async (t) => {
  const { app, sourceDir } = await site(t, [
    { url: 'http://cdn.contoso.test/lib.js', file: 'local/lib.js', contentType: 'text/plain; charset=utf-8' },
    { url: 'https://cdn.contoso.test:443/site.css', file: 'local/site.css' },
  ]);
  const sources = [
    'http://cdn.contoso.test:80/lib.js',
    'https://cdn.contoso.test:443/lib.js',
    '//cdn.contoso.test/lib.js',
    'http://cdn.contoso.test:8080/lib.js',
  ];
  await fs.writeFile(
    path.join(sourceDir, 'web-templates/Main.webtemplate.source.html'),
    `<html><head>${sources.map((source) => `<script src="${source}"></script>`).join('')}<link href="https://cdn.contoso.test/site.css"></head><body></body></html>`,
  );
  await app.reload();
  const html = await (await fetch(app.url + '/')).text();
  assert.equal(html.match(/src="\/_sim-local\/resources\/0\/script"/g).length, 3);
  assert.match(html, /src="http:\/\/cdn\.contoso\.test:8080\/lib\.js"/, 'another port is another resource');
  assert.match(html, /href="\/_sim-local\/resources\/1\/link"/);
  const answer = await fetch(app.url + '/_sim-local/resources/0/script');
  assert.equal(answer.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(await answer.text(), 'window.lib = "local";');
});

test('every telemetry service gets its own stand-in, and only named scripts are answered', async (t) => {
  const { app, sourceDir } = await site(t, [
    { url: 'https://cdn.contoso.test/lib.js', file: 'local/lib.js' },
    { standIn: 'telemetry' },
  ]);
  const scripts = {
    'js.monitor.azure.com/scripts/b/ai.3.gbl.min.js': '/application-insights',
    'js.cdn.applicationinsights.io/scripts/b/ai.3.gbl.min.js': '/application-insights',
    'js.cdn.monitor.azure.com/scripts/b/ai.3.gbl.min.js': '/application-insights',
    'js0.cdn.applicationinsights.io/scripts/b/ai.3.gbl.min.js': '/application-insights',
    'js0.cdn.monitor.azure.com/scripts/b/ai.3.gbl.min.js': '/application-insights',
    'js2.cdn.applicationinsights.io/scripts/b/ai.3.gbl.min.js': '/application-insights',
    'js2.cdn.monitor.azure.com/scripts/b/ai.3.gbl.min.js': '/application-insights',
    'az416426.vo.msecnd.net/scripts/a/ai.0.js': '/application-insights',
    'www.googletagmanager.com/gtag/js?id=G-1': '?id=G-1',
    'www.google-analytics.com/analytics.js': '/google-analytics',
    'ssl.google-analytics.com/ga.js': '/google-analytics',
    'www.clarity.ms/tag/contoso': '/clarity',
  };
  await fs.writeFile(
    path.join(sourceDir, 'web-templates/Main.webtemplate.source.html'),
    `<html><head>${Object.keys(scripts)
      .map((source) => `<script src="https://${source}"></script>`)
      .join('')}</head><body></body></html>`,
  );
  await app.reload();
  const html = await (await fetch(app.url + '/')).text();
  assert.deepEqual(
    Array.from(html.matchAll(/src="\/_sim-local\/resources\/1\/script([^"]*)"/g), (match) => match[1]),
    Object.values(scripts),
  );
  const answer = async (name) => {
    const response = await fetch(app.url + '/_sim-local/resources/' + name);
    return [response.status, response.headers.get('content-type'), await response.text()];
  };
  assert.match((await answer('1/script/application-insights'))[2], /^\/\* Local stand-in/);
  assert.deepEqual(await answer('1/data'), [200, 'application/json; charset=utf-8', '{}\n']);
  for (const name of ['1/script/other', '1/script/constructor', '1/link/clarity', '0/script/clarity', '0/data'])
    assert.equal((await answer(name))[0], 404, name);
});

// The page's side runs here on the few element members it uses; test-browser/local-resources.test.mjs runs it in a browser.
test('an element a page script creates is mapped by its property, setAttribute and setAttributeNS', async (t) => {
  const { app } = await site(t, MAP);
  class Element {
    attributes = {};
    constructor(localName) {
      this.localName = localName;
    }
    setAttribute(name, value) {
      this.attributes[name.toLowerCase()] = value;
    }
    setAttributeNS(namespace, name, value) {
      this.attributes[namespace ? `${namespace} ${name}` : name] = value;
    }
    removeAttribute(name) {
      delete this.attributes[name];
    }
    getAttribute(name) {
      return this.attributes[name] ?? null;
    }
  }
  // The client also replaces these; the browser test uses them.
  const markupType = (...names) => {
    const type = class {};
    for (const name of names) Object.defineProperty(type.prototype, name, { configurable: true, set() {} });
    return type;
  };
  for (const name of ['innerHTML', 'outerHTML'])
    Object.defineProperty(Element.prototype, name, { configurable: true, set() {} });
  const elementType = (...names) => {
    const type = class extends Element {};
    for (const name of names)
      Object.defineProperty(type.prototype, name, {
        configurable: true,
        set(value) {
          this.attributes[name] = value;
        },
      });
    return type;
  };
  const HTMLScriptElement = elementType('src', 'integrity');
  const page = {
    Element,
    HTMLScriptElement,
    HTMLLinkElement: elementType('href', 'integrity'),
    HTMLIFrameElement: elementType('src'),
    ShadowRoot: markupType('innerHTML'),
    ...Object.fromEntries(
      ['Node', 'CharacterData', 'DocumentFragment', 'Range', 'Document'].map((name) => [name, markupType()]),
    ),
    document: { implementation: { createHTMLDocument() {} }, addEventListener() {} },
    URL,
    fetch() {},
    XMLHttpRequest: markupType(),
    Navigator: markupType(),
  };
  vm.runInNewContext(await (await fetch(app.url + '/_sim-local/resources/client.js')).text(), page);
  const url = 'https://cdn.contoso.test/lib.js',
    local = { src: '/_sim-local/resources/0/script' };
  const script = (set) => {
    const element = new HTMLScriptElement('script');
    set(element);
    return element.attributes;
  };
  assert.deepEqual(
    script((element) => Object.assign(element, { integrity: 'sha256-AAAA', src: url })),
    local,
  );
  assert.deepEqual(
    script((element) => {
      element.setAttribute('SRC', url);
      element.setAttribute('integrity', 'sha256-AAAA');
    }),
    local,
  );
  assert.deepEqual(
    script((element) => {
      element.setAttributeNS(null, 'integrity', 'sha256-AAAA');
      element.setAttributeNS(null, 'src', url);
      element.setAttributeNS('', 'integrity', 'sha256-AAAA');
    }),
    local,
  );
  // An attribute of another namespace loads nothing.
  assert.deepEqual(
    script((element) => element.setAttributeNS('urn:contoso', 'src', url)),
    { 'urn:contoso src': url },
  );
});

test('a missing file is reported at the start, answers 404 and is no longer reported once it exists', async (t) => {
  const { app, root, diagnostics } = await site(t, [
    { url: 'https://cdn.contoso.test/lib.js?key=private', file: 'local/absent.js' },
  ]);
  const missing = async () => (await diagnostics()).filter((item) => item.code === 'LOCAL_RESOURCE_MISSING');
  const [finding] = await missing();
  assert.equal(finding.file, 'local/absent.js');
  assert.doesNotMatch(JSON.stringify(finding), /private/);
  assert.equal((await fetch(app.url + '/_sim-local/resources/0/script')).status, 404);
  assert.equal((await missing()).length, 1);
  await app.reload();
  assert.equal((await missing()).length, 1, 'a reload keeps reporting it');
  await fs.writeFile(path.join(root, 'local/absent.js'), 'window.lib = 1;');
  assert.equal((await fetch(app.url + '/_sim-local/resources/0/script')).status, 200);
  assert.deepEqual(await missing(), []);
});

const REPORT = '<iframe title="Dashboard" src="https://app.powerbi.com/reportEmbed?reportId=1"></iframe>';

test('confinement answers the known services locally for a project that states no localResources, and says so once', async (t) => {
  const { app, sourceDir, diagnostics } = await site(t, undefined);
  await fs.writeFile(
    path.join(sourceDir, 'web-templates/Main.webtemplate.source.html'),
    PAGE.replace('</body>', REPORT + '</body>'),
  );
  await app.reload();
  const read = async () => {
    const response = await fetch(app.url + '/');
    return { html: await response.text(), policy: response.headers.get('content-security-policy') };
  };
  const { html, policy } = await read();
  assert.match(html, /<script src="\/_sim-local\/resources\/0\/script\?id=G-1">/);
  assert.match(html, /<iframe title="Dashboard" src="\/_sim-local\/resources\/1\/iframe\?reportId=1">/);
  // Every other external address stays, and the policy blocks it as before.
  assert.match(html, /src="https:\/\/cdn\.contoso\.test\/lib\.js\?v=2" integrity="sha256-AAAA"/);
  assert.doesNotMatch(policy, /https:/);
  await read();
  const found = (await diagnostics()).filter(({ code }) => code === 'LOCAL_RESOURCE_STAND_IN');
  assert.deepEqual(
    found.map(({ severity, standIn }) => [severity, standIn]),
    [['info', 'telemetry, report-embed']],
  );
  for (const service of ['Application Insights', 'Google Tag Manager', 'Google Analytics', 'Clarity', 'Power BI'])
    assert.match(found[0].message, new RegExp(service));
  assert.match(found[0].message, /a stand-in, not the service.*localResources: \[\]/);
  const status = await (await fetch(app.url + '/_sim/api/status')).json();
  assert.deepEqual(status.localResources, [
    { standIn: 'telemetry', derived: true },
    { standIn: 'report-embed', derived: true },
  ]);
});

test('the derived stand-ins need confinement and leave admitted external content alone', async (t) => {
  for (const contentPolicyDefaults of [
    { confinePortalPages: false },
    {},
    { confinePortalPages: true, externalAssets: true },
  ]) {
    const { app } = await site(t, undefined, { contentPolicyDefaults });
    const html = await (await fetch(app.url + '/')).text();
    assert.match(html, /src="https:\/\/www\.googletagmanager\.com\/gtag\/js\?id=G-1"/);
    assert.doesNotMatch(html, /_sim-local\/resources/);
    assert.notEqual((await fetch(app.url + '/_sim-local/resources/0/script')).status, 200);
  }
  const { app } = await site(t, undefined, {
    contentPolicyDefaults: { confinePortalPages: true, externalFrameOrigins: ['https://app.powerbi.com'] },
  });
  const status = await (await fetch(app.url + '/_sim/api/status')).json();
  assert.deepEqual(status.localResources, [{ standIn: 'telemetry', derived: true }]);
  // A stated list is the whole choice.
  const stated = await site(t, [{ standIn: 'report-embed' }]);
  const html = await (await fetch(stated.app.url + '/')).text();
  assert.match(html, /src="https:\/\/www\.googletagmanager\.com/);
});

const FILE = { url: 'https://cdn.contoso.test/lib.js', file: 'local/lib.js' };

test('mapping files keeps the derived stand-ins; a mapped file wins over the stand-in of its address', async (t) => {
  const tag = { url: 'https://www.googletagmanager.com/gtag/js', file: 'local/lib.js' };
  const { app, diagnostics } = await site(t, [FILE, tag]);
  const html = await (await fetch(app.url + '/')).text();
  assert.match(html, /src="\/_sim-local\/resources\/0\/script\?v=2"/);
  assert.match(html, /<script src="\/_sim-local\/resources\/1\/script\?id=G-1">/);
  const { localResources } = await (await fetch(app.url + '/_sim/api/status')).json();
  assert.deepEqual(
    localResources.map(({ url, standIn, derived }) => url ?? [standIn, derived]),
    [FILE.url, tag.url, ['telemetry', true], ['report-embed', true]],
  );
  // Page scripts get the derived stand-ins too. Nothing derived was needed by this page, so nothing is reported.
  const client = await (await fetch(app.url + '/_sim-local/resources/client.js')).text();
  assert.match(client, /js\.monitor\.azure\.com/);
  assert.equal((await diagnostics()).filter(({ code }) => code === 'LOCAL_RESOURCE_STAND_IN').length, 0);
});

test('a derived stand-in that answers beside mapped files is reported with its own switch', async (t) => {
  const { app, diagnostics } = await site(t, [FILE]);
  const html = await (await fetch(app.url + '/')).text();
  assert.match(html, /<script src="\/_sim-local\/resources\/1\/script\?id=G-1">/);
  const found = (await diagnostics()).filter(({ code }) => code === 'LOCAL_RESOURCE_STAND_IN');
  assert.deepEqual(
    found.map(({ standIn }) => standIn),
    ['telemetry, report-embed'],
  );
  assert.match(found[0].message, /\{ standIn: none \} entry in localResources switches it off/);
});

test('an empty list or a stand-in entry is the whole choice, and nothing is listed twice', async (t) => {
  for (const [stated, expected] of [
    [[], []],
    [[{ standIn: 'none' }], []],
    [[FILE, { standIn: 'none' }], [FILE.url]],
    [
      [FILE, { standIn: 'telemetry' }],
      [FILE.url, 'telemetry'],
    ],
  ]) {
    const { app } = await site(t, stated);
    const html = await (await fetch(app.url + '/')).text();
    const { localResources } = await (await fetch(app.url + '/_sim/api/status')).json();
    assert.deepEqual(
      localResources.map(({ url, standIn, derived }) => url ?? (derived ? 'derived' : standIn)),
      expected,
      JSON.stringify(stated),
    );
    assert.equal(/src="https:\/\/www\.googletagmanager\.com/.test(html), !expected.includes('telemetry'));
  }
  assert.throws(
    () => localResourceSettings([{ standIn: 'none' }, { standIn: 'telemetry' }]),
    /none cannot be listed with another stand-in/,
  );
});

test('a page without mapped resources is served unchanged', async (t) => {
  const { app } = await site(t, []);
  const html = await (await fetch(app.url + '/')).text();
  assert.match(html, /src="https:\/\/cdn\.contoso\.test\/lib\.js\?v=2" integrity="sha256-AAAA"/);
  assert.doesNotMatch(html, /_sim-local\/resources/);
});

// @test-kind security: a request selects a configured entry and cannot name a file; a link out of the file's folder is refused
test('requests cannot reach a file the setting does not name', async (t) => {
  // Without stand-ins, so that no other entry answers at any number.
  const { app, root } = await site(t, [
    { url: 'https://cdn.contoso.test/lib.js', file: 'local/linked.js' },
    { standIn: 'none' },
  ]);
  await fs.writeFile(path.join(root, 'secret.txt'), 'secret text');
  await fs.symlink(path.join(root, 'secret.txt'), path.join(root, 'local/linked.js')).catch((error) => {
    // Windows lets only some users make a link to a file; the names are checked without it.
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    t.diagnostic('the link was not made: this user may not create one');
  });
  for (const name of ['0/script', '1/script', '0/other', '0/script/..%2f..%2fsecret.txt', '..%2fsecret.txt']) {
    const response = await fetch(`${app.url}/_sim-local/resources/${name}`);
    assert.ok([400, 404].includes(response.status), `${name}: ${response.status}`);
    assert.doesNotMatch(await response.text(), /secret text/, name);
  }
});

test('the setting refuses unclear entries', () => {
  const file = 'local/lib.js';
  for (const [entry, message] of [
    [{ url: '/lib.js', file }, /absolute HTTP\(S\) URL/],
    [{ url: 'file:///etc/hosts', file }, /absolute HTTP\(S\) URL/],
    [{ url: 'https://user:pass@cdn.contoso.test/', file }, /without credentials/],
    [{ url: 'http://127.0.0.1:9/lib.js', file }, /external URL/],
    [{ url: 'https://cdn.contoso.test/lib.js' }, /file must be a file path/],
    [{ url: 'https://cdn.contoso.test/lib.js', file: '../outside.js' }, /must stay inside the folder/],
    [{ url: 'https://cdn.contoso.test/lib.js', file, contentType: 'text/html\r\nx: y' }, /content type/],
    [{ url: 'https://cdn.contoso.test/lib.js', file, other: 1 }, /must be \{ url, file, contentType \}/],
    [{ standIn: 'everything' }, /must be telemetry or report-embed/],
  ])
    assert.throws(() => localResourceSettings([entry], 'localResources', '/project'), message);
  assert.throws(() => localResourceSettings({}), /must be an array/);
});
