// @test-kind contract: files that localResources maps and the checkout lacks are downloaded to the paths that the entries name (mirage/docs/platform-resources.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { stringify } from 'yaml';
import { createSimulator } from '../server.mjs';
import { runLocalResourcesCommand } from '../local-resources-command.mjs';
import { localResourceSettings } from '../lib/local-resources.mjs';
import { downloadMissingResources, downloadResources, mappedResource } from '../lib/local-resource-download.mjs';
import { profileFixture } from './fixtures/deployment-profiles.mjs';
import { externalHost } from './support/external-host.mjs';

const CDN = 'https://cdn.example.test';
const js = { 'content-type': 'text/javascript' };
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

async function checkout(t, entries, answers = {}) {
  const { root, sourceDir } = await profileFixture(t);
  const host = await externalHost(t, answers);
  const mapped = localResourceSettings(entries, 'localResources', root);
  const at = {
    folder: path.join(root, 'local-resources'),
    base: root,
    sourceRoots: [sourceDir],
    request: host.request,
  };
  return { root, sourceDir, host, mapped, at };
}

test('every mapped but missing file is fetched to its own path, and one that is there stays', async (t) => {
  const own = './.paqvilo/captures/own.js';
  const { root, host, mapped, at } = await checkout(
    t,
    [
      { url: `${CDN}/lib@1.0.0/lib.js`, file: './.paqvilo/captures/lib.js' },
      { url: `${CDN}/css2?family=Invented`, file: './.paqvilo/captures/font.css' },
      { url: `${CDN}/own.js`, file: own },
      { url: 'http://cdn.example.test/plain.js', file: './.paqvilo/captures/plain.js' },
      { standIn: 'telemetry' },
    ],
    {
      '/lib@1.0.0/lib.js': [200, js, 'window.lib = 1;'],
      '/css2?family=Invented': [200, { 'content-type': 'text/css' }, 'a {}'],
    },
  );
  fs.mkdirSync(path.join(root, '.paqvilo/captures'), { recursive: true });
  fs.writeFileSync(path.join(root, own), 'mine');
  const results = await downloadMissingResources(mapped, at);
  assert.deepEqual(
    results.map(({ url, status, mapped: isMapped }) => [url, status, isMapped]),
    [
      [`${CDN}/lib@1.0.0/lib.js`, 'downloaded', true],
      [`${CDN}/css2`, 'downloaded', true],
      ['http://cdn.example.test/plain.js', 'failed', true],
    ],
  );
  assert.match(results[2].reason, /Only https/);
  assert.equal(results[0].entry.file, './.paqvilo/captures/lib.js');
  assert.equal(results[0].sha256, sha256('window.lib = 1;'));
  assert.equal(fs.readFileSync(mapped[0].file, 'utf8'), 'window.lib = 1;');
  assert.equal(fs.readFileSync(mapped[1].file, 'utf8'), 'a {}');
  assert.equal(fs.existsSync(at.folder), false, 'no folder of downloads for files that lie elsewhere');
  assert.deepEqual(host.requests, ['/lib@1.0.0/lib.js', '/css2?family=Invented']);
  assert.deepEqual(
    (await downloadMissingResources(mapped, at)).map(({ status }) => status),
    ['failed'],
    'only what is missing is asked for again',
  );
});

test('fetch takes the address of a mapped file, and never replaces a file that is there', async (t) => {
  const url = `${CDN}/lib@1.0.0/lib.js`;
  const { mapped, at, host } = await checkout(t, [{ url, file: './vendor/lib.js' }], {
    '/lib@1.0.0/lib.js': [200, js, 'lib'],
  });
  const get = async (options) => (await downloadResources([url], { mapped, ...at, ...options }))[0];
  assert.deepEqual([(await get()).status, fs.readFileSync(mapped[0].file, 'utf8')], ['downloaded', 'lib']);
  fs.writeFileSync(mapped[0].file, 'mine');
  assert.deepEqual([(await get()).status, (await get()).sha256], ['kept', sha256('mine')]);
  const refreshed = await get({ refresh: true });
  assert.equal(refreshed.status, 'failed');
  assert.match(refreshed.reason, /delete that file/);
  assert.equal(fs.readFileSync(mapped[0].file, 'utf8'), 'mine');
  assert.equal(host.requests.length, 1);
  await assert.rejects(
    downloadResources([`${CDN}/other.js`], { mapped, ...at }),
    /other\.js was not blocked in this run/,
  );
});

test('a mapped address is found as a page finds it', () => {
  const mapped = [
    { url: `${CDN}/lib.js`, file: '/a/lib.js' },
    { url: `${CDN}/css2?family=A`, file: '/a/a.css' },
    { url: `${CDN}/two?x=1`, file: '/a/1.js' },
    { url: `${CDN}/two?x=2`, file: '/a/2.js' },
  ];
  const found = (url) => {
    const item = mappedResource(url, mapped);
    return item && [item.entry.file, item.url.href];
  };
  assert.deepEqual(found(`${CDN}/lib.js?v=3#top`), ['/a/lib.js', `${CDN}/lib.js?v=3`]);
  assert.deepEqual(found(`${CDN}/css2`), ['/a/a.css', `${CDN}/css2?family=A`]);
  assert.equal(found(`${CDN}/css2?family=B`), null);
  assert.deepEqual(found(`${CDN}/two?x=2`), ['/a/2.js', `${CDN}/two?x=2`]);
  assert.equal(found(`${CDN}/two`), null, 'two entries, and nothing tells which');
});

test('a committed record of the download checks the file that a clone fetches again', async (t) => {
  const url = `${CDN}/lib@1.0.0/lib.js`;
  const body = 'lib';
  const { mapped, at, root } = await checkout(
    t,
    [{ url, file: './local-resources/cdn.example.test/lib@1.0.0/lib.js' }],
    { '/lib@1.0.0/lib.js': [200, js, body] },
  );
  const integrity = `sha256-${createHash('sha256').update(body).digest('base64')}`;
  const blocked = [{ url, element: 'script', integrity }];
  await downloadResources([url], { blocked, ...at });
  const manifestFile = path.join(root, 'local-resources/local-resources.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const [record] = Object.values(manifest.files);
  const again = async (change) => {
    fs.rmSync(mapped[0].file);
    Object.assign(record, change);
    fs.writeFileSync(manifestFile, JSON.stringify(manifest));
    return (await downloadMissingResources(mapped, at))[0];
  };
  assert.deepEqual([(await again({})).status, (await again({})).notes], ['downloaded', []]);
  assert.match((await again({ sha256: sha256('old') })).notes[0], /not the file that local-resources\.json recorded/);
  assert.match((await again({ integrity: 'sha256-AAAA' })).reason, /integrity/);
  assert.equal(fs.existsSync(mapped[0].file), false);
});

// @test-kind security: a mapped file is fetched under the same refusals as any other, and never into a source or through a link
test('a mapped file in a source, through a link or with a refused answer is not written', async (t) => {
  const { root, sourceDir, host, at } = await checkout(t, [], {
    '/page.js': [200, { 'content-type': 'text/html' }, '<html></html>'],
    '/moved.js': [302, { location: 'https://evil.example.invalid/x.js' }, ''],
    '/large.js': [200, { ...js, 'content-length': String(33 * 1024 * 1024) }, ''],
  });
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  const outside = await profileFixture(t);
  fs.symlinkSync(outside.root, path.join(root, 'linked'), 'junction');
  const fetched = async (name, file) =>
    (await downloadMissingResources([{ url: `${CDN}/${name}`, file: path.join(root, file) }], at))[0];
  const inSource = await fetched('lib.js', path.relative(root, path.join(sourceDir, 'web-files/lib.js')));
  assert.match(inSource.reason, /outside portal and solution sources/);
  assert.match((await fetched('lib.js', 'linked/lib.js')).reason, /leads through a link out of/);
  assert.deepEqual(host.requests, [], 'nothing is requested for a file that cannot be stored');
  assert.match((await fetched('page.js', 'vendor/page.js')).reason, /HTML page/);
  assert.match((await fetched('moved.js', 'vendor/moved.js')).reason, /redirects/);
  assert.match((await fetched('large.js', 'vendor/large.js')).reason, /larger than 32 MiB/);
  assert.equal(fs.existsSync(path.join(root, 'vendor')), false);
});

/** Runs the command and answers its exit code and output. */
async function run(...args) {
  let out = '',
    err = '';
  const code = await runLocalResourcesCommand(args, {
    stdout: { write: (text) => (out += text) },
    stderr: { write: (text) => (err += text) },
  });
  return { code, out, err };
}

test('list names the mapped files that are missing', async (t) => {
  const { options, onCleanup } = await profileFixture(t);
  const app = await createSimulator({
    ...options,
    port: 0,
    watch: false,
    localResources: [{ url: `${CDN}/lib.js?key=invented-secret`, file: './vendor/lib.js' }],
  });
  onCleanup(() => app.close());
  const { code, out } = await run('list', '--origin', app.url);
  assert.equal(code, 0);
  assert.match(
    out,
    /# 1 mapped file is missing; .*fetch --missing downloads:\n# {3}https:\S+\/lib\.js -> vendor\/lib\.js/,
  );
  assert.doesNotMatch(out, /invented-secret/);
});

test('the command reads the configuration, without a running runtime', async (t) => {
  const { root } = await profileFixture(t);
  const second = path.join(root, 'second');
  fs.mkdirSync(second);
  const project = path.join(root, 'project.yml');
  const write = (localResources) =>
    fs.writeFileSync(
      project,
      stringify({
        version: 2,
        localResources,
        portals: [
          { id: 'main', path: 'portal' },
          { id: 'second', path: 'second' },
        ],
      }),
    );
  const command = (...args) => run(...args, '--project', project);
  // Every request of this test would be refused before it is sent.
  write([{ url: `${CDN}/a.js`, file: './second/web-files/a.js' }]);
  for (const args of [
    ['fetch', '--missing'],
    ['fetch', `${CDN}/a.js`],
  ]) {
    const { code, out, err } = await command(...args);
    assert.equal(code, 1, err);
    assert.match(
      out,
      /cdn\.example\.test\/a\.js: failed \(Report output must be outside portal and solution sources\)/,
    );
  }
  assert.match((await command('fetch', `${CDN}/a.js`, '--out', 'files')).err, /so --out does not go with it/);
  assert.match((await command('fetch', '--missing', '--refresh')).err, /takes no --refresh/);
  assert.match((await command('fetch', `${CDN}/a.js`, '--missing')).err, /takes no URL/);
  write([{ url: `${CDN}/a.js`, file: './project.yml' }]);
  const all = await command('fetch', '--missing', '--json');
  assert.deepEqual([all.code, JSON.parse(all.out).resources, JSON.parse(all.out).origin], [0, [], null]);
  assert.match((await command('fetch', '--missing')).out, /Every file that localResources maps is there/);
});
