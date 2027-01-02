// @test-kind contract: paqvilo mirage capture-web-files stores the web files an export lists without content beside the state, where a runtime serves them (mirage/docs/platform-resources.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import YAML from '../../lense/yaml-lazy.mjs';
import { createSimulator } from '../server.mjs';
import { captureMissingWebFiles, listMissingWebFiles, withCapturedWebFiles } from '../lib/captured-web-files.mjs';
import { importPortal } from '../lib/importer.mjs';
import { copyState } from '../lib/state-copy.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { contosoCatalogue, smallPortal } from '../../test/helpers/small-portal.mjs';

const PDF = Buffer.from('%PDF-1.7 invented');
const HOME = '44444444-4444-4444-8444-444444444444';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const webFile = (id, name, extra = '') =>
  `adx_webfileid: ${id}\nadx_name: ${name}\nadx_partialurl: ${name}\nadx_parentpageid: ${HOME}\n${extra}`;

/** A reference site on loopback: `answers[path]` is [status, headers, body]; every request is recorded. */
async function referenceSite(t, answers) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, cookie: req.headers.cookie ?? null });
    const [status, headers, body] = answers[req.url] ?? [404, { 'content-type': 'text/html' }, '<html></html>'];
    res.writeHead(status, headers).end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(() => new Promise((resolve) => server.close(resolve)));
  return { origin: `http://127.0.0.1:${server.address().port}`, requests, answers };
}

/** A browser's request context that answers every address with the PDF. */
const answering = (reads = []) => ({
  fetch: async (url, options) => {
    reads.push([url, options.method, options.maxRedirects]);
    return { status: () => 200, headers: () => ({ 'content-type': 'application/pdf' }), body: async () => PDF };
  },
});

async function site(t, { environment = (url) => url } = {}) {
  const reference = await referenceSite(t, {
    '/guide.pdf': [200, { 'content-type': 'application/pdf', 'set-cookie': 'session=invented-secret' }, PDF],
    '/member.pdf': [302, { location: '/SignIn?returnUrl=%2Fmember.pdf' }, ''],
    '/form.pdf': [200, { 'content-type': 'text/html; charset=utf-8' }, '<!DOCTYPE html><title>Sign in</title>'],
  });
  const portal = smallPortal(t, {
    catalogue: contosoCatalogue({ port: 0 }, { test: environment(reference.origin) }),
  });
  portal.write('portal/web-files/guide.pdf.webfile.yml', webFile('guide', 'guide.pdf', 'mimetype: application/pdf\n'));
  portal.write('portal/web-files/present.txt.webfile.yml', webFile('present', 'present.txt'));
  portal.write('portal/web-files/present.txt', 'exported');
  const command = async (...args) => {
    const result = await portal.hosted('mirage', 'capture-web-files', ...args, '--json');
    return { ...result, report: JSON.parse(result.stdout) };
  };
  return { ...portal, reference, command };
}

test('the command reads only the listed files, once, and records address, size and hash', async (t) => {
  const { reference, command, directory } = await site(t);
  const exported = () =>
    fs.readdirSync(path.join(directory, 'portal'), { recursive: true }).sort((a, b) => a.localeCompare(b));
  const before = exported();
  const listed = await command('--list');
  assert.deepEqual(
    listed.report.files.map(({ path, status }) => [path, status]),
    [['/guide.pdf', 'missing']],
  );
  assert.deepEqual(reference.requests, [], '--list sends nothing');

  const { status, report } = await command();
  assert.equal(status, 0, JSON.stringify(report));
  assert.equal(report.files[0].status, 'captured');
  assert.deepEqual(reference.requests, [{ method: 'GET', url: '/guide.pdf', cookie: null }]);
  assert.ok(report.folder.includes(`${path.sep}.paqvilo${path.sep}`), report.folder);
  const text = fs.readFileSync(path.join(report.folder, 'manifest.json'), 'utf8');
  const [entry] = Object.values(JSON.parse(text).files);
  assert.deepEqual(
    [entry.origin, entry.path, entry.bytes, entry.sha256, entry.contentType, entry.signedIn],
    [reference.origin, '/guide.pdf', PDF.length, sha256(PDF), 'application/pdf', false],
  );
  assert.doesNotMatch(text, /invented-secret|cookie/i);
  assert.deepEqual(fs.readFileSync(path.join(report.folder, entry.file)), PDF);
  assert.deepEqual(exported(), before, 'the export is not written');

  assert.equal((await command()).report.files[0].status, 'kept');
  assert.equal(reference.requests.length, 1, 'a captured file is not read again');
  assert.equal((await command('--refresh')).report.files[0].status, 'unchanged');
  assert.equal(fs.readFileSync(path.join(report.folder, 'manifest.json'), 'utf8'), text);
  reference.answers['/guide.pdf'][2] = Buffer.from('%PDF-1.7 second');
  assert.equal((await command('--refresh')).report.files[0].status, 'updated');
});

test('a runtime serves a capture as the web file, and only for its own reference address', async (t) => {
  const { file } = await site(t);
  const stateFile = file('.paqvilo/state.json');
  // A runtime takes an HTTPS reference address only, so a stand-in answers for it.
  const origin = 'https://contoso.example.invalid';
  await captureMissingWebFiles(await importPortal(file('portal')), { stateFile, origin, request: answering() });
  const start = async (origin) => {
    const app = await createSimulator({
      sourceDir: file('portal'),
      stateFile,
      origin,
      port: 0,
      watch: false,
    });
    ownedFixture(t).add(() => app.close());
    return app;
  };
  const app = await start(origin);
  const response = await fetch(`${app.url}/guide.pdf`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/pdf');
  assert.ok(response.headers.get('etag'));
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), PDF);
  await app.close();
  const other = await start('https://fabrikam.example.invalid');
  assert.equal((await fetch(`${other.url}/guide.pdf`)).status, 404);
});

test('a page, a redirect to the sign-in and a missing file are failures and store nothing', async (t) => {
  const { command, write, reference } = await site(t);
  for (const name of ['member.pdf', 'form.pdf', 'gone.pdf'])
    write(`portal/web-files/${name}.webfile.yml`, webFile(name.split('.')[0], name));
  const { status, report } = await command('--path', '/member.pdf', '--path', '/form.pdf', '--path', '/gone.pdf');
  assert.equal(status, 1);
  assert.equal(report.ok, false);
  const reasons = Object.fromEntries(report.files.map((item) => [item.path, item.reason]));
  assert.match(reasons['/member.pdf'], /redirect \(HTTP 302\).*--cdp/);
  assert.match(reasons['/form.pdf'], /HTML page/);
  assert.match(reasons['/gone.pdf'], /not online/);
  assert.ok(!fs.existsSync(path.join(report.folder, 'manifest.json')));
  assert.ok(!reference.requests.some(({ url }) => /SignIn|guide/.test(url)), 'no redirect and no other file is read');
  const unknown = await command('--path', '/present.txt');
  assert.match(unknown.report.error.message, /\/present\.txt is not a web file without content/);
});

test('a caution environment is refused before any request', async (t) => {
  const { command, reference } = await site(t, { environment: (url) => ({ url, caution: true }) });
  const { status, report } = await command();
  assert.equal(status, 1);
  assert.match(report.error.message, /refuses the caution environment contoso\/test/);
  assert.deepEqual(reference.requests, []);
});

// @test-kind security: an address that a catalogue marks as real data is not read for a project file either
test('a project file is checked against the catalogue, and says so when there is none', async (t) => {
  // Nothing listens on this port, so a request that is sent fails at once.
  const origin = 'https://127.0.0.1:1';
  const { hosted, file, write } = await site(t, { environment: () => ({ url: `${origin}/start`, caution: true }) });
  write('project/mirage.yml', { version: 2, portals: [{ id: 'main', sourceDir: '../portal', origin }] });
  const command = (...args) => hosted('mirage', 'capture-web-files', '--project', 'project/mirage.yml', ...args);
  const refused = JSON.parse((await command('--json')).stdout);
  assert.match(refused.error.message, /refuses the caution environment contoso\/test/);
  fs.renameSync(file('paqvilo.config.yml'), file('other.yml'));
  assert.match((await command('--config', 'other.yml')).stderr, /refuses the caution environment contoso\/test/);
  fs.renameSync(file('other.yml'), file('project/paqvilo.config.yml'));
  assert.match((await command()).stderr, /refuses the caution environment contoso\/test/);
  fs.rmSync(file('project/paqvilo.config.yml'));
  const alone = await command();
  assert.match(
    alone.stdout,
    /^Note: A project file has no caution setting and no catalogue was found, .*127\.0\.0\.1:1/,
  );
  assert.match(alone.stdout, /\/guide\.pdf: failed/);
  assert.match(JSON.parse((await command('--list', '--json')).stdout).notice, /no caution setting/);
});

test('a signed-in read uses the given browser context and is recorded as such', async (t) => {
  const { file, reference } = await site(t);
  const stateFile = file('.paqvilo/state.json');
  const portal = await importPortal(file('portal'));
  const reads = [];
  const options = { stateFile, origin: reference.origin, request: answering(reads) };
  const [result] = await captureMissingWebFiles(portal, options);
  assert.equal(result.status, 'captured');
  assert.deepEqual(reads, [[`${reference.origin}/guide.pdf`, 'GET', 0]]);
  assert.deepEqual(reference.requests, []);
  const manifest = JSON.parse(fs.readFileSync(file('.paqvilo/captured-web-files/manifest.json'), 'utf8'));
  assert.equal(Object.values(manifest.files)[0].signedIn, true);
});

test('captured content replaces the finding, and an exported file replaces the capture', async (t) => {
  const { file, write, reference } = await site(t);
  const options = { stateFile: file('.paqvilo/state.json'), origin: reference.origin };
  const portal = await importPortal(file('portal'));
  const codes = ({ diagnostics }) =>
    diagnostics.map(({ code }) => code).filter((code) => /^(?:webfile|WEB_FILE)/.test(code));
  assert.deepEqual(codes(portal), ['webfile-missing']);
  assert.equal(withCapturedWebFiles(portal, options), portal);
  await captureMissingWebFiles(portal, options);
  const served = withCapturedWebFiles(portal, options);
  assert.deepEqual(codes(served), ['WEB_FILE_CONTENT_CAPTURED']);
  assert.deepEqual(served.webFilesWithoutContent, []);
  assert.deepEqual(codes(portal), ['webfile-missing'], 'the imported portal is not changed');
  write('portal/web-files/guide.pdf', 'exported now');
  const again = withCapturedWebFiles(await importPortal(file('portal')), options);
  assert.equal(again.webFiles.find(({ id }) => id === 'guide').root, undefined);
  // A damaged copy counts as missing.
  const [entry] = Object.values(
    JSON.parse(fs.readFileSync(file('.paqvilo/captured-web-files/manifest.json'), 'utf8')).files,
  );
  fs.appendFileSync(file(`.paqvilo/captured-web-files/${entry.file}`), 'x');
  assert.equal(withCapturedWebFiles(portal, options), portal);
  assert.equal(listMissingWebFiles(portal, options)[0].status, 'missing');
});

test('addresses that differ have files of their own, and each serves the content it reports', async (t) => {
  const { file } = await site(t);
  const stateFile = file('.paqvilo/state.json');
  const portal = await importPortal(file('portal'));
  const host = 'contoso.example.invalid';
  const origins = [
    `http://${host}`,
    `https://${host}`,
    `https://${host}.`,
    `https://${host}:8443`,
    `http://${host}:8443`,
    `https://${host}_8443`,
    `https://http_${host}`,
  ];
  // All have one length, which alone would not tell them apart.
  const bodyOf = (origin) => Buffer.from(`%PDF-${origins.indexOf(origin)}`);
  for (const origin of origins) {
    const request = {
      fetch: async () => ({
        status: () => 200,
        headers: () => ({ 'content-type': 'application/pdf' }),
        body: async () => bodyOf(origin),
      }),
    };
    const [{ status }] = await captureMissingWebFiles(portal, { stateFile, origin, request });
    assert.equal(status, 'captured', origin);
  }
  const served = new Set();
  for (const origin of origins) {
    const [listed] = listMissingWebFiles(portal, { stateFile, origin });
    assert.deepEqual([listed.status, listed.sha256], ['captured', sha256(bodyOf(origin))], origin);
    const { file: stored } = withCapturedWebFiles(portal, { stateFile, origin }).webFiles.find(
      ({ id }) => id === 'guide',
    );
    assert.deepEqual(fs.readFileSync(stored), bodyOf(origin), origin);
    served.add(stored);
  }
  assert.equal(served.size, origins.length);
});

test('a capture verifies its bytes through the handle opened for the recorded file', async (t) => {
  const { file, reference } = await site(t);
  const options = { stateFile: file('.paqvilo/state.json'), origin: reference.origin };
  const portal = await importPortal(file('portal'));
  await captureMissingWebFiles(portal, options);
  const { file: stored } = withCapturedWebFiles(portal, options).webFiles.find(({ id }) => id === 'guide');
  const read = fs.readFileSync;
  let verified = false;
  t.mock.method(fs, 'readFileSync', (handle, ...args) => {
    assert.notEqual(handle, stored);
    const bytes = read(handle, ...args);
    if (typeof handle === 'number' && PDF.equals(bytes)) verified = true;
    return bytes;
  });
  assert.equal(listMissingWebFiles(portal, options)[0].status, 'captured');
  assert.ok(verified);
});

test('an interrupted refresh leaves the previously verified file intact and closes the temporary file', async (t) => {
  const { file, reference } = await site(t);
  const options = { stateFile: file('.paqvilo/state.json'), origin: reference.origin };
  const portal = await importPortal(file('portal'));
  await captureMissingWebFiles(portal, options);
  const { file: stored } = withCapturedWebFiles(portal, options).webFiles.find(({ id }) => id === 'guide');
  const next = Buffer.from('%PDF-1.7 replacement');
  reference.answers['/guide.pdf'][2] = next;
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (handle, data, ...rest) => {
    if (Buffer.isBuffer(data) && data.equals(next)) {
      assert.equal(typeof handle, 'number');
      write(handle, data.subarray(0, 4));
      throw new Error('interrupted write');
    }
    return write(handle, data, ...rest);
  });
  await assert.rejects(captureMissingWebFiles(portal, { ...options, refresh: true }), /interrupted write/);
  assert.deepEqual(fs.readdirSync(path.dirname(stored)), [path.basename(stored)]);
  assert.deepEqual(fs.readFileSync(stored), PDF);
  assert.equal(listMissingWebFiles(portal, options)[0].status, 'captured');
});

test('a capture whose content is not the recorded one is missing, and the next capture reads it again', async (t) => {
  const { file, reference } = await site(t);
  const options = { stateFile: file('.paqvilo/state.json'), origin: reference.origin };
  const portal = await importPortal(file('portal'));
  await captureMissingWebFiles(portal, options);
  const { file: stored } = withCapturedWebFiles(portal, options).webFiles.find(({ id }) => id === 'guide');
  fs.writeFileSync(stored, Buffer.alloc(PDF.length, 'x'));
  assert.equal(withCapturedWebFiles(portal, options), portal);
  assert.equal(listMissingWebFiles(portal, options)[0].status, 'missing');
  assert.equal((await captureMissingWebFiles(portal, options))[0].status, 'captured');
  assert.deepEqual(fs.readFileSync(stored), PDF);
});

test('a file with 0 bytes in the export is listed as empty, and its capture fills it', async (t) => {
  const { command, write, file, reference } = await site(t);
  for (const name of ['site.css', 'blank.css']) {
    write(`portal/web-files/${name}.webfile.yml`, webFile(name.split('.')[0], name));
    write(`portal/web-files/${name}`, '');
  }
  const css = { 'content-type': 'text/css' };
  reference.answers['/site.css'] = [200, css, 'a { color: red }'];
  reference.answers['/blank.css'] = [200, css, ''];
  const statuses = ({ report }) => Object.fromEntries(report.files.map((item) => [item.path, item.status]));
  const listed = await command('--list');
  assert.deepEqual(statuses(listed), { '/guide.pdf': 'missing', '/site.css': 'empty', '/blank.css': 'empty' });
  assert.deepEqual(
    listed.report.files.filter(({ empty }) => empty).map((item) => item.path),
    ['/blank.css', '/site.css'],
  );
  const captured = await command('--path', '/site.css', '--path', '/blank.css');
  assert.equal(captured.status, 0, JSON.stringify(captured.report));
  // The hosted file has no content either, so the export is right.
  assert.deepEqual(statuses(captured), { '/site.css': 'captured', '/blank.css': 'unchanged' });
  assert.equal(fs.readFileSync(file('portal/web-files/site.css'), 'utf8'), '', 'the export is not written');

  const portal = await importPortal(file('portal'));
  const { origin } = reference;
  const stateFile = path.join(path.dirname(captured.report.folder), 'state.json');
  const served = withCapturedWebFiles(portal, { stateFile, origin });
  const content = (id) => fs.readFileSync(served.webFiles.find((item) => item.id === id).file, 'utf8');
  assert.deepEqual([content('site'), content('blank')], ['a { color: red }', '']);
  assert.equal(served.webFiles.length, portal.webFiles.length, 'the file is served once');
  write('portal/web-files/site.css', 'b {}');
  const repaired = await importPortal(file('portal'));
  assert.equal(withCapturedWebFiles(repaired, { stateFile, origin }), repaired);
});

test('a file that a correction supplies stays listed with the correction, and a refresh compares the hosted file with it', async (t) => {
  const { command, hosted, write, file, reference } = await site(t);
  const css = { 'content-type': 'text/css' };
  write('portal/web-files/site.css.webfile.yml', webFile('site', 'site.css'));
  write('portal/web-files/site.css', '');
  reference.answers['/site.css'] = [200, css, 'a { color: red }\n'];
  reference.answers['/news.css'] = [200, css, 'p {}'];
  // A capture that was made before the correction is neither served nor changed any more.
  const first = await command('--path', '/site.css');
  assert.equal(first.report.files[0].status, 'captured');
  const captured = () => fs.readFileSync(path.join(first.report.folder, 'manifest.json'), 'utf8');
  const before = captured();

  const entry = (id, given) => ({ id, purpose: 'local-only', reason: 'An invented reason.', ...given });
  const supplies = (webfile, name) => ({ target: { webfile }, expect: '', set: { file: name } });
  write(
    'corrections.yml',
    JSON.stringify({
      corrections: [
        entry('guide-content', supplies('guide.pdf', 'guide-copy.pdf')),
        entry('site-content', supplies('site.css', 'site-copy.css')),
        entry('present-content', { target: { webfile: 'present.txt' }, expect: 'exported', set: 'mine' }),
        entry('news', {
          target: { webfile: 'news.css' },
          create: { partialurl: 'news.css', parentpageid: HOME, filecontent: 'p {}' },
        }),
      ],
    }),
  );
  write('guide-copy.pdf', PDF.toString());
  write('site-copy.css', 'a { color: red }\r\n');
  const catalogue = file('paqvilo.config.yml');
  const configured = YAML.parse(fs.readFileSync(catalogue, 'utf8'));
  configured.sites.contoso.mirage.corrections = 'corrections.yml';
  fs.writeFileSync(catalogue, YAML.stringify(configured));
  const sent = reference.requests.length;
  const shown = ({ report }) =>
    report.files.map((item) => [item.path, item.status, item.correction?.id]).sort(([a], [b]) => a.localeCompare(b));
  const supplied = (...statuses) => [
    ['/guide.pdf', statuses[0], 'guide-content'],
    ['/news.css', statuses[1], 'news'],
    ['/site.css', statuses[2], 'site-content'],
  ];

  const listed = await command('--list');
  assert.deepEqual(shown(listed), supplied('supplied', 'supplied', 'supplied'));
  const [guide] = listed.report.files.filter(({ id }) => id === 'guide');
  assert.equal(guide.correction.file, fs.realpathSync(file('corrections.yml')));
  assert.deepEqual([guide.bytes, guide.sha256], [PDF.length, sha256(PDF)]);
  assert.equal(listed.report.files.find(({ id }) => id === 'site').empty, true);
  const { stdout } = await hosted('mirage', 'capture-web-files', '--list');
  assert.match(
    stdout,
    /^\/guide\.pdf: supplied by the correction guide-content \(.*corrections\.yml\), 17 B, sha256 /m,
  );
  assert.deepEqual(shown(await command()), supplied('supplied', 'supplied', 'supplied'));
  assert.equal(reference.requests.length, sent, 'without --refresh nothing is read');

  assert.deepEqual(shown(await command('--refresh')), supplied('unchanged', 'unchanged', 'unchanged'));
  const second = Buffer.from('%PDF-1.7 second');
  reference.answers['/guide.pdf'][2] = second;
  reference.answers['/site.css'][2] = '';
  const refreshed = await command('--refresh');
  assert.equal(refreshed.status, 0);
  assert.deepEqual(shown(refreshed), supplied('differs', 'unchanged', 'differs'));
  const differing = refreshed.report.files.find(({ id }) => id === 'guide');
  assert.deepEqual(differing.hosted, { bytes: second.length, sha256: sha256(second) });
  assert.equal(differing.sha256, sha256(PDF), 'the run keeps the content of the correction');
  assert.equal(captured(), before, 'nothing is stored');
  reference.answers['/guide.pdf'] = [302, { location: '/SignIn' }, ''];
  const refused = await command('--refresh', '--path', '/guide.pdf');
  assert.deepEqual([refused.status, refused.report.files[0].status], [1, 'failed']);
});

test('a refresh compares a supplied binary file byte for byte, and only a text file apart from line ends', async (t) => {
  const { command, write, file, reference } = await site(t);
  const names = ['tool.wasm', 'logo.png', 'notes.css', 'data.css'];
  const supplied = {
    'tool.wasm': [0, 10, 255],
    'logo.png': [65, 10, 66],
    'notes.css': [65, 10, 66],
    'data.css': [0, 10, 255],
  };
  for (const name of names) {
    write(`portal/web-files/${name}.webfile.yml`, webFile(name.split('.')[0], name));
    fs.writeFileSync(file(`copy-${name}`), Buffer.from(supplied[name]));
    const hosted = Buffer.from(supplied[name].flatMap((byte) => (byte === 10 ? [13, 10] : [byte])));
    reference.answers[`/${name}`] = [200, { 'content-type': 'application/octet-stream' }, hosted];
  }
  const corrections = names.map((name) => ({
    id: name.replace('.', '-'),
    purpose: 'local-only',
    reason: 'An invented reason.',
    target: { webfile: name },
    expect: '',
    set: { file: `copy-${name}` },
  }));
  write('corrections.yml', JSON.stringify({ corrections }));
  const catalogue = file('paqvilo.config.yml');
  const configured = YAML.parse(fs.readFileSync(catalogue, 'utf8'));
  configured.sites.contoso.mirage.corrections = 'corrections.yml';
  fs.writeFileSync(catalogue, YAML.stringify(configured));
  const paths = names.flatMap((name) => ['--path', `/${name}`]);
  const { report } = await command('--refresh', ...paths);
  assert.deepEqual(Object.fromEntries(report.files.map((item) => [item.path, item.status])), {
    '/tool.wasm': 'differs',
    '/logo.png': 'differs',
    '/notes.css': 'unchanged',
    '/data.css': 'differs',
  });
});

test('a manifest cannot name a file outside its folder', async (t) => {
  const { file, write, reference } = await site(t);
  const options = { stateFile: file('.paqvilo/state.json'), origin: reference.origin };
  const portal = await importPortal(file('portal'));
  await captureMissingWebFiles(portal, options);
  const manifestFile = '.paqvilo/captured-web-files/manifest.json';
  const manifest = JSON.parse(fs.readFileSync(file(manifestFile), 'utf8'));
  write('.paqvilo/secret.txt', 'x'.repeat(PDF.length));
  Object.values(manifest.files)[0].file = '../secret.txt';
  write(manifestFile, manifest);
  assert.equal(withCapturedWebFiles(portal, options), portal);
});

/** Everything below a folder, links not followed. */
const contents = (folder) => fs.readdirSync(folder, { recursive: true }).sort((a, b) => a.localeCompare(b));

// @test-kind security: the file of a capture follows from the export's record, and neither a record nor an answer leads the write out of the capture folder
test('no record and no answer chooses a place outside the capture folder', async (t) => {
  const { file } = await site(t);
  const stateFile = file('inner/.paqvilo/state.json');
  const folder = file('inner/.paqvilo/captured-web-files');
  const records = [
    ['../../../escape', '/a/..%2F..%2F..%2Fescape.txt'],
    ['/absolute', '/%2Fetc%2Fescape.txt'],
    ['..', '/con'],
  ].map(([id, url]) => ({ id, url, name: '../../escape.txt', metadata: {} }));
  const request = {
    fetch: async () => ({
      status: () => 200,
      headers: () => ({
        'content-type': 'application/pdf; name="../../escape.txt"',
        'content-disposition': 'attachment; filename="../../escape.txt"',
        'content-location': '/../../escape.txt',
      }),
      body: async () => PDF,
    }),
  };
  const capture = (origin) =>
    captureMissingWebFiles({ webFilesWithoutContent: records }, { stateFile, origin, request });
  await capture('https://contoso.example.invalid');
  assert.deepEqual(fs.readdirSync(file('inner')), ['.paqvilo']);
  assert.deepEqual(fs.readdirSync(file('inner/.paqvilo')), ['captured-web-files']);
  const { files } = JSON.parse(fs.readFileSync(path.join(folder, 'manifest.json'), 'utf8'));
  for (const { file: stored } of Object.values(files)) {
    assert.match(stored, /^contoso\.example\.invalid\/[\w-]+\/[\w.-]+$/);
    assert.deepEqual(fs.readFileSync(path.join(folder, stored)), PDF);
  }
  // An address with an encoded backslash is not even requested.
  const encoded = { ...records[0], url: '/..%5C..%5Cescape.txt' };
  await assert.rejects(
    captureMissingWebFiles({ webFilesWithoutContent: [encoded] }, { stateFile, origin: 'https://b.invalid', request }),
    /Invalid resource path segment/,
  );
  // A host of dots only would name the parent folder.
  const before = contents(file('inner'));
  for (const { status, reason } of await capture('https://..'))
    assert.deepEqual([status, reason], ['failed', 'its address or its record gives no safe file name']);
  assert.deepEqual(contents(file('inner')), before);
});

// @test-kind security: a link that lies in the capture folder neither receives a capture nor is served as one
test('a capture is not written or served through a link', async (t) => {
  const { file, write } = await site(t);
  const stateFile = file('.paqvilo/state.json');
  const origin = 'https://contoso.example.invalid';
  const options = { stateFile, origin, request: answering() };
  const portal = await importPortal(file('portal'));
  const host = file('.paqvilo/captured-web-files/contoso.example.invalid');
  write('elsewhere/keep.txt', 'kept');
  fs.mkdirSync(path.dirname(host), { recursive: true });
  const refused = async () => {
    const [result] = await captureMissingWebFiles(portal, options);
    assert.deepEqual(
      [result.status, result.reason],
      ['failed', 'its place in the capture folder is a link or not a file'],
    );
    assert.deepEqual(contents(file('elsewhere')), ['keep.txt']);
    assert.equal(fs.readFileSync(file('elsewhere/keep.txt'), 'utf8'), 'kept');
  };
  // A junction on Windows, where a link to a folder needs no right.
  fs.symlinkSync(file('elsewhere'), host, 'junction');
  await refused();
  fs.rmSync(host);
  fs.mkdirSync(host);
  fs.symlinkSync(file('elsewhere'), path.join(host, 'guide'), 'junction');
  await refused();
  fs.rmSync(path.join(host, 'guide'));
  fs.mkdirSync(path.join(host, 'guide', 'guide.pdf'), { recursive: true });
  await refused();
  fs.rmSync(path.join(host, 'guide'), { recursive: true });

  const [captured] = await captureMissingWebFiles(portal, options);
  assert.equal(captured.status, 'captured');
  assert.equal(withCapturedWebFiles(portal, options).webFilesWithoutContent.length, 0);
  // The same file behind a link is not served.
  fs.renameSync(path.join(host, 'guide'), file('elsewhere/guide'));
  fs.symlinkSync(file('elsewhere/guide'), path.join(host, 'guide'), 'junction');
  assert.equal(withCapturedWebFiles(portal, options), portal);
});

test('a copied state takes the captures with it', async (t) => {
  const { file, reference } = await site(t);
  const stateFile = file('.paqvilo/state.json');
  const portal = await importPortal(file('portal'));
  const app = await createSimulator({ sourceDir: file('portal'), stateFile, port: 0, watch: false });
  await app.close();
  await captureMissingWebFiles(portal, { stateFile, origin: reference.origin });
  const copy = file('copy/state.json');
  await copyState(stateFile, copy);
  const served = withCapturedWebFiles(portal, { stateFile: copy, origin: reference.origin });
  assert.deepEqual(served.webFilesWithoutContent, []);
});

// @test-kind contract: a failed manifest commit must not invalidate previously captured content
test('a failed manifest replacement preserves the previous capture and leaves no temporary files', async (t) => {
  const { file, reference } = await site(t);
  const options = { stateFile: file('.paqvilo/state.json'), origin: reference.origin };
  const portal = await importPortal(file('portal'));
  await captureMissingWebFiles(portal, options);
  const folder = file('.paqvilo/captured-web-files');
  const manifest = path.join(folder, 'manifest.json');
  const before = fs.readFileSync(manifest);
  const files = contents(folder);
  reference.answers['/guide.pdf'][2] = Buffer.from('%PDF-1.7 replacement');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === fs.realpathSync(manifest)) throw new Error('manifest unavailable');
    return rename(from, to);
  });
  await assert.rejects(captureMissingWebFiles(portal, { ...options, refresh: true }), /manifest unavailable/);
  assert.deepEqual(fs.readFileSync(manifest), before);
  assert.deepEqual(contents(folder), files);
  assert.equal(listMissingWebFiles(portal, options)[0].status, 'captured');
  const restored = withCapturedWebFiles(portal, options).webFiles.find(({ id }) => id === 'guide');
  assert.deepEqual(fs.readFileSync(restored.file), PDF);
});
