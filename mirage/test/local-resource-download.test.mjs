// @test-kind contract: blocked external URLs become localResources entries, and one of them is downloaded only on request (mirage/docs/platform-resources.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { createSimulator } from '../server.mjs';
import { BLOCKED_REPORT, localResourceSettings } from '../lib/local-resources.mjs';
import { downloadResources, entryLines, suggestedResources } from '../lib/local-resource-download.mjs';
import { runLocalResourcesCommand } from '../local-resources-command.mjs';
import { connectRuntime } from '../testing/runtime.mjs';
import { profileFixture } from './fixtures/deployment-profiles.mjs';
import { externalHost } from './support/external-host.mjs';

const LIB = 'https://cdn.contoso.test/lib@1.2.3/lib.min.js';
const hash = (bytes, algorithm = 'sha256', encoding = 'hex') => createHash(algorithm).update(bytes).digest(encoding);

async function runtime(t, options = {}) {
  const fixture = await profileFixture(t);
  await fs.promises.writeFile(
    path.join(fixture.sourceDir, 'web-templates/Main.webtemplate.source.html'),
    '<html><head></head><body>Home</body></html>',
  );
  const app = await createSimulator({
    sourceDir: fixture.sourceDir,
    projectRoot: fixture.root,
    port: 0,
    watch: false,
    contentPolicyDefaults: { confinePortalPages: true },
    ...options,
  });
  fixture.onCleanup(() => app.close());
  const report = async (body, headers = {}) =>
    (
      await fetch(app.url + BLOCKED_REPORT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      })
    ).status;
  const listed = async () => connectRuntime({ origin: app.url }).then((client) => client.localResources());
  return { ...fixture, app, report, listed };
}
const script = (extra = {}) => ({ url: LIB, element: 'script', directive: 'script-src-elem', page: '/', ...extra });

test('a runtime records what its pages report as blocked, without query values', async (t) => {
  const { report, listed } = await runtime(t);
  assert.equal(await report(script({ url: `${LIB}?key=invented-secret`, query: true })), 204);
  assert.equal(await report(script({ page: '/orders', integrity: 'sha256-AAAA' })), 204);
  assert.equal(await report({ url: 'https://fonts.contoso.test/a.woff2', directive: 'font-src', page: '/' }), 204);
  const answer = await listed();
  assert.equal(answer.recording, true);
  assert.doesNotMatch(JSON.stringify(answer), /invented-secret/);
  assert.deepEqual(answer.blocked, [
    {
      url: LIB,
      query: true,
      element: 'script',
      directive: 'script-src-elem',
      integrity: 'sha256-AAAA',
      pages: ['/', '/orders'],
    },
    {
      url: 'https://fonts.contoso.test/a.woff2',
      query: false,
      element: null,
      directive: 'font-src',
      integrity: null,
      pages: ['/'],
    },
  ]);
});

// @test-kind security: the endpoint takes short, well-formed records of this runtime's own pages, and a bounded number of them
test('the report endpoint refuses other sites and unexpected records', async (t) => {
  const { report, listed } = await runtime(t);
  assert.equal(await report(script(), { origin: 'https://evil.example.invalid' }), 403);
  for (const body of [
    script({ url: 'file:///etc/hosts' }),
    script({ url: 'https://user:invented@cdn.contoso.test/a.js' }),
    script({ url: 7 }),
    script({ directive: '<script>' }),
    script({ page: 'x'.repeat(9000) }),
  ])
    assert.equal(await report(body), 400, JSON.stringify(body).slice(0, 80));
  assert.deepEqual((await listed()).blocked, []);
  await report(script({ element: 'constructor', integrity: 'javascript:1', page: '/a?token=invented' }));
  const [entry] = (await listed()).blocked;
  assert.deepEqual([entry.element, entry.integrity, entry.pages], [null, null, []]);
  for (let index = 0; index < 205; index++) await report(script({ url: `https://cdn.contoso.test/${index}.js` }));
  assert.equal((await listed()).blocked.length, 200);
});

test('pages report only while confinement blocks external content, and an empty list leaves them unchanged', async (t) => {
  const client = async ({ app }) => {
    const response = await fetch(app.url + '/_sim-local/resources/client.js');
    return response.status === 200 ? response.text() : null;
  };
  const confined = await runtime(t);
  assert.match(await client(confined), /securitypolicyviolation/);
  const open = await runtime(t, {
    contentPolicyDefaults: { confinePortalPages: false },
    localResources: [{ standIn: 'telemetry' }],
  });
  assert.doesNotMatch(await client(open), /securitypolicyviolation/);
  assert.equal((await open.listed()).recording, false);
  const empty = await runtime(t, { localResources: [] });
  assert.equal(await client(empty), null);
  assert.equal((await empty.listed()).recording, false);
});

test('suggested entries are valid settings', async (t) => {
  const { root } = await profileFixture(t);
  const at = { folder: path.join(root, 'local-resources'), base: root };
  const blocked = [
    script({ pages: ['/'] }),
    { url: 'https://fonts.contoso.test/css2', element: 'link', directive: 'style-src-elem', pages: [] },
    { url: 'https://cdn.contoso.test/con/..%2f..%2fx.js', element: 'script', directive: 'script-src-elem', pages: [] },
    { url: 'https://img.contoso.test/a.png', element: null, directive: 'img-src', pages: [] },
  ];
  const suggested = suggestedResources(blocked, at);
  assert.equal(suggested.at(-1).entry, null);
  const { localResources } = parse(entryLines(suggested.flatMap(({ entry }) => entry ?? [])).join('\n'));
  assert.deepEqual(localResources, [
    { url: LIB, file: './local-resources/cdn.contoso.test/lib@1.2.3/lib.min.js' },
    {
      url: 'https://fonts.contoso.test/css2',
      file: './local-resources/fonts.contoso.test/css2',
      contentType: 'text/css',
    },
    {
      url: 'https://cdn.contoso.test/con/..%2f..%2fx.js',
      file: localResources[2].file,
    },
  ]);
  assert.match(localResources[2].file, /^\.\/local-resources\/cdn\.contoso\.test\/_con\/__\.\._x\.[\da-f]{8}\.js$/);
  const folder = path.join(root, 'local-resources') + path.sep;
  for (const { file } of localResourceSettings(localResources, 'localResources', root))
    assert.ok(file.startsWith(folder), file);
});

test('a download is stored once with its hash, and nothing else is requested', async (t) => {
  const { root } = await profileFixture(t);
  const at = { folder: path.join(root, 'local-resources'), base: root };
  const body = 'window.lib = 1;';
  const js = { 'content-type': 'text/javascript' };
  const host = await externalHost(t, { '/lib@1.2.3/lib.min.js?key=invented-secret': [200, js, body] });
  const blocked = [script({ integrity: `sha256-AAAA sha384-${hash(body, 'sha384', 'base64')}` })];
  const get = (url, options) => downloadResources([url], { blocked, ...at, request: host.request, ...options });
  const [first] = await get(`${LIB}?key=invented-secret`);
  assert.deepEqual([first.status, first.sha256, first.notes], ['downloaded', hash(body), []]);
  assert.equal(fs.readFileSync(path.resolve(root, first.entry.file), 'utf8'), body);
  const manifest = fs.readFileSync(path.join(at.folder, 'local-resources.json'), 'utf8');
  assert.ok(manifest.includes(hash(body)));
  assert.doesNotMatch(manifest, /invented-secret/);
  assert.equal((await get(`${LIB}?key=invented-secret`))[0].status, 'kept');
  assert.equal(host.requests.length, 1);
  // A mapped URL is not blocked any more, and can still be read again.
  const again = await get(`${LIB}?key=invented-secret`, { blocked: [], refresh: true });
  assert.equal(again[0].status, 'unchanged');
  assert.equal(fs.readFileSync(path.join(at.folder, 'local-resources.json'), 'utf8'), manifest);
  assert.deepEqual(
    fs.readdirSync(at.folder).sort(),
    ['cdn.contoso.test', 'local-resources.json'],
    'no lock or staged file is left',
  );
});

test('two URLs never share a file, and each keeps its extension', async (t) => {
  const { root } = await profileFixture(t);
  const at = { folder: path.join(root, 'local-resources'), base: root };
  const long = 'x'.repeat(130);
  const pairs = [
    ['/a@1.0.0,b.js', '/a@1.0.0;b.js'],
    [`/${long}1.js`, `/${long}2.js`],
    ['/Lib.js', '/lib.js'],
    ['/V1/x.js', '/v1/x.js'],
    ['/con.js', '/_con.js'],
    ['/a//b.js', '/a/b.js'],
  ];
  for (const pair of pairs) {
    const urls = pair.map((name) => `https://cdn.contoso.test${name}`);
    const js = { 'content-type': 'text/javascript' };
    const host = await externalHost(t, Object.fromEntries(pair.map((name) => [name, [200, js, `// ${name}`]])));
    const options = { blocked: urls.map((url) => script({ url })), ...at, request: host.request };
    for (const refresh of [false, true]) {
      const results = await downloadResources(urls, { ...options, refresh });
      const files = results.map(({ entry }) => path.resolve(root, entry.file));
      assert.deepEqual(
        files.map((file) => fs.readFileSync(file, 'utf8')),
        pair.map((name) => `// ${name}`),
      );
      assert.ok(files.every((file) => file.endsWith('.js') && path.basename(file).length < 140));
      assert.equal(new Set(files.map((file) => file.toLowerCase())).size, 2);
    }
    // The download of one URL does not show that a page requested the other.
    fs.rmSync(at.folder, { recursive: true });
    await downloadResources([urls[0]], options);
    await assert.rejects(downloadResources([urls[1]], { ...options, blocked: [] }), /was not blocked in this run/);
  }
});

test('a file that the manifest gives to another URL is neither used nor replaced', async (t) => {
  const { root } = await profileFixture(t);
  const at = { folder: path.join(root, 'local-resources'), base: root };
  const js = { 'content-type': 'text/javascript' };
  const host = await externalHost(t, { '/lib@1.2.3/lib.min.js': [200, js, 'first'] });
  const options = { blocked: [script()], ...at, request: host.request };
  const [{ entry }] = await downloadResources([LIB], options);
  const manifestFile = path.join(at.folder, 'local-resources.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const [[name, record]] = Object.entries(manifest.files);
  manifest.files = { [name.toUpperCase()]: { ...record, url: 'https://other.contoso.test/lib.js' } };
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  for (const refresh of [false, true]) {
    const [result] = await downloadResources([LIB], { ...options, refresh });
    assert.deepEqual([result.status, result.entry], ['failed', null]);
    assert.match(result.reason, /holds the download of https:\/\/other\.contoso\.test\/lib\.js/);
  }
  assert.equal(fs.readFileSync(path.resolve(root, entry.file), 'utf8'), 'first');
  assert.equal(host.requests.length, 1);
});

test('a file that no record names as a download is never replaced', async (t) => {
  const { root } = await profileFixture(t);
  const js = { 'content-type': 'text/javascript' };
  const host = await externalHost(t, { '/lib@1.2.3/lib.min.js': [200, js, 'download'] });
  const options = { blocked: [script()], base: root, request: host.request };
  const folder = path.join(root, 'local-resources');
  const own = path.join(folder, 'cdn.contoso.test/lib@1.2.3/lib.min.js');
  fs.mkdirSync(path.dirname(own), { recursive: true });
  fs.writeFileSync(own, 'own file');
  const [result] = await downloadResources([LIB], { ...options, folder, refresh: true });
  assert.deepEqual([result.status, result.entry], ['failed', null]);
  assert.ok(result.reason.includes(own), result.reason);
  assert.equal(fs.readFileSync(own, 'utf8'), 'own file');
  const other = path.join(root, 'other');
  const record = path.join(other, 'local-resources.json');
  fs.mkdirSync(other);
  for (const text of ['{"name":"notes"}', 'notes']) {
    fs.writeFileSync(record, text);
    await assert.rejects(downloadResources([LIB], { ...options, folder: other }), (error) =>
      error.message.includes(`The output ${record} would replace`),
    );
    assert.equal(fs.readFileSync(record, 'utf8'), text);
  }
  assert.deepEqual(fs.readdirSync(other), ['local-resources.json']);
  assert.equal(host.requests.length, 0);
});

// @test-kind security: a download is https only, was requested by a page, has the page's hash and follows no redirect
test('a download that is not what the page requested is refused and stores nothing', async (t) => {
  const { root } = await profileFixture(t);
  const at = { folder: path.join(root, 'local-resources'), base: root };
  const file = (name) => `https://cdn.contoso.test/${name}`;
  const host = await externalHost(t, {
    '/moved.js': [302, { location: 'https://evil.example.invalid/x.js?key=invented-secret' }, ''],
    '/page.js': [200, { 'content-type': 'text/html' }, '<html></html>'],
    '/other.js': [200, { 'content-type': 'text/javascript' }, 'other'],
    '/large.js': [200, { 'content-type': 'text/javascript', 'content-length': String(33 * 1024 * 1024) }, ''],
    '/empty.js': [200, { 'content-type': 'text/javascript' }, ''],
  });
  const names = ['moved.js', 'page.js', 'other.js', 'large.js', 'empty.js', 'gone.js'];
  const blocked = [
    ...names.map((name) => script({ url: file(name), integrity: name === 'other.js' ? 'sha256-AAAA' : null })),
    { url: file('font.woff2'), element: null, directive: 'font-src' },
    script({ url: 'http://cdn.contoso.test/plain.js' }),
  ];
  const options = { blocked, ...at, request: host.request };
  const results = await downloadResources(names.map(file), options);
  assert.deepEqual(
    results.map(({ status }) => status),
    names.map(() => 'failed'),
  );
  const reasons = results.map(({ reason }) => reason);
  for (const [index, expected] of [
    /redirects to https:\/\/evil\.example\.invalid\/x\.js;/,
    /HTML page/,
    /integrity/,
    /larger than 32 MiB/,
    /empty/,
    /HTTP 404/,
  ].entries())
    assert.match(reasons[index], expected);
  assert.deepEqual(fs.readdirSync(at.folder), []);
  const before = host.requests.length;
  for (const [url, message] of [
    ['http://cdn.contoso.test/plain.js', /Only https/],
    ['https://user:invented@cdn.contoso.test/other.js', /credentials/],
    [file('unseen.js'), /was not blocked in this run/],
    [file('font.woff2'), /scripts, style sheets and frames only/],
  ])
    await assert.rejects(downloadResources([url], options), message);
  assert.equal(host.requests.length, before, 'a refused URL is not requested');
});

test('notes name a floating address and a style sheet that loads other files', async (t) => {
  const { root } = await profileFixture(t);
  const css = [200, { 'content-type': 'text/css' }, '@font-face { src: url(a.woff2) }'];
  const host = await externalHost(t, { '/latest/site.css': css });
  const url = 'https://cdn.contoso.test/latest/site.css';
  const [{ notes }] = await downloadResources([url], {
    blocked: [{ url, element: 'link', directive: 'style-src-elem' }],
    folder: path.join(root, 'files'),
    base: root,
    request: host.request,
  });
  assert.match(notes[0], /no fixed version/);
  assert.match(notes[1], /loads other files/);
});

test('the command lists ready-to-paste entries of a running runtime', async (t) => {
  const { app, report } = await runtime(t);
  await report(script());
  await report({ url: 'https://fonts.contoso.test/a.woff2', directive: 'font-src', page: '/' });
  const command = async (...args) => {
    let out = '',
      err = '';
    const code = await runLocalResourcesCommand([...args, '--origin', app.url], {
      stdout: { write: (text) => (out += text) },
      stderr: { write: (text) => (err += text) },
    });
    return { code, out, err };
  };
  const listed = await command('list');
  assert.equal(listed.code, 0, listed.err);
  assert.match(listed.out, /# font-src: https:\/\/fonts\.contoso\.test\/a\.woff2/);
  assert.equal(parse(listed.out).localResources[0].url, LIB);
  const json = JSON.parse((await command('list', '--json')).out);
  assert.deepEqual([json.ok, json.recording, json.resources.length], [true, true, 2]);
  assert.match((await command('fetch')).err, /needs a URL/);
  assert.match((await command('fetch', 'https://cdn.contoso.test/unseen.js')).err, /was not blocked in this run/);
});

// @test-kind security: a download is written into the chosen folder only, never through a link out of it or into the sources
test('a download leaves its folder through no link', async (t) => {
  const { root } = await profileFixture(t);
  const js = { 'content-type': 'text/javascript' };
  const host = await externalHost(t, { '/lib@1.2.3/lib.min.js': [200, js, 'lib'] });
  const elsewhere = path.join(root, 'elsewhere');
  const manifest = 'local-resources.json';
  const get = (folder, options) =>
    downloadResources([LIB], { blocked: [script()], folder, base: root, request: host.request, ...options });
  fs.mkdirSync(elsewhere);
  // A junction needs no privilege on Windows; other systems ignore the type.
  const linked = path.join(root, 'linked');
  fs.mkdirSync(linked);
  fs.symlinkSync(elsewhere, path.join(linked, 'cdn.contoso.test'), 'junction');
  for (const refresh of [false, true]) {
    const [result] = await get(linked, { refresh });
    assert.deepEqual([result.status, result.entry], ['failed', null]);
    assert.match(result.reason, /leads through a link out of/);
  }
  const recorded = path.join(root, 'recorded');
  fs.mkdirSync(recorded);
  fs.symlinkSync(elsewhere, path.join(recorded, manifest), 'junction');
  await assert.rejects(get(recorded));
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  assert.equal(host.requests.length, 0, 'nothing is requested for a file that cannot be stored');
  // The folder itself can be a link to a place outside the sources.
  const alias = path.join(root, 'alias');
  fs.symlinkSync(elsewhere, alias, 'junction');
  assert.equal((await get(alias))[0].status, 'downloaded');
});

// @test-kind security: the command never writes into the portal source or a Solution folder of the runtime
test('fetch refuses a folder in the portal source or a Solution, also through a link', async (t) => {
  const solution = (root) => path.join(root, 'solution');
  const fixture = await profileFixture(t);
  const app = await createSimulator({
    sourceDir: fixture.sourceDir,
    solutionRoots: [solution(fixture.root)],
    projectRoot: fixture.root,
    port: 0,
    watch: false,
    contentPolicyDefaults: { confinePortalPages: true },
  });
  fixture.onCleanup(() => app.close());
  const linked = path.join(fixture.root, 'linked');
  fs.symlinkSync(fixture.sourceDir, linked, 'junction');
  for (const folder of [
    path.join(fixture.sourceDir, 'web-files'),
    path.join(solution(fixture.root), 'files'),
    path.join(linked, 'files'),
  ]) {
    let err = '';
    const code = await runLocalResourcesCommand(['fetch', LIB, '--out', folder, '--origin', app.url], {
      stdout: { write: () => {} },
      stderr: { write: (text) => (err += text) },
    });
    assert.equal(code, 1);
    assert.match(err, /must be outside portal and solution sources/, folder);
    assert.equal(fs.existsSync(folder), false);
  }
});

// @test-kind security: the command never writes into the source of another portal of a shared organization
test('fetch refuses a folder in the source of any portal of a shared organization', async (t) => {
  const fixture = await profileFixture(t);
  const second = path.join(fixture.root, 'portal-two');
  await fs.promises.mkdir(path.join(second, 'web-pages'), { recursive: true });
  await fs.promises.writeFile(path.join(second, 'website.yml'), 'adx_websiteid: site-two\nadx_name: Second site\n');
  await fs.promises.writeFile(
    path.join(second, 'web-pages/Home.webpage.yml'),
    'adx_webpageid: home-two\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\n',
  );
  const app = await createSimulator({
    sourceDir: fixture.sourceDir,
    additionalPortals: [{ sourceDir: second }],
    projectRoot: fixture.root,
    port: 0,
    watch: false,
  });
  fixture.onCleanup(() => app.close());
  // The runtime of each portal refuses the folder of the other one.
  for (const [origin, other] of [
    [app.url, second],
    [app.additionalPortals[0].url, fixture.sourceDir],
  ]) {
    const folder = path.join(other, 'web-files', 'downloaded');
    let err = '';
    const code = await runLocalResourcesCommand(['fetch', LIB, '--out', folder, '--origin', origin], {
      stdout: { write: () => {} },
      stderr: { write: (text) => (err += text) },
    });
    assert.equal(code, 1);
    assert.match(err, /must be outside portal and solution sources/, folder);
    assert.equal(fs.existsSync(folder), false);
  }
});
