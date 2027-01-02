// @test-kind observation: 498 web file answers of six hosted template sites (Enhanced data model) without Last-Modified, and a recording of 2026-12-31 on a hosted site with the Standard data model (three signed-out runs, 15 files; two files with 20 conditional requests each)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { observedRedundancies } from '../lib/observed-settings.mjs';
import { webFileLastModified, webFileNotModified } from '../lib/response-headers.mjs';
import { makeTemporaryDirectory, ownedClose, ownedFixture } from '../testing/owned-fixture.mjs';

const CSS = 'body { color: teal; }';
const SAVED = Date.UTC(2026, 2, 4, 5, 6, 7);
const date = (seconds = 0) => new Date(SAVED + seconds * 1000).toUTCString();
const HOME = 'aaaaaaaa-0000-4000-8000-000000000001';
const FILE = 'bbbbbbbb-0000-4000-8000-000000000001';

// The Standard data model as `pac pages download` writes it. The export does not record the model, so the project declares it.
const STANDARD = {
  options: { dataModel: 'standard' },
  source: 'web-files/site.css',
  files: {
    'website.yml': 'adx_name: Sample\nadx_websiteid: site',
    'web-pages/home/Home.webpage.yml': `adx_webpageid: ${HOME}\nadx_name: Home\nadx_partialurl: /`,
    'web-files/site.css.webfile.yml': `adx_webfileid: ${FILE}\nadx_name: site.css\nadx_partialurl: site.css\nadx_parentpageid: ${HOME}\nannotationid: cccccccc-0000-4000-8000-000000000001\nfilename: site.css\nisdocument: true\nmimetype: text/css`,
  },
};
const component = (id, type, name, content, extra = '') =>
  `<powerpagecomponent powerpagecomponentid="${id}"><content>${JSON.stringify(content).replaceAll('"', '&quot;')}</content>${extra}<name>${name}</name><powerpagecomponenttype>${type}</powerpagecomponenttype><statecode>0</statecode></powerpagecomponent>`;
// The Enhanced data model as an unpacked Solution.
const ENHANCED = {
  source: `powerpagecomponents/${FILE}/filecontent/site.css`,
  files: {
    [`powerpagecomponents/${HOME}/powerpagecomponent.xml`]: component(HOME, 2, 'Home', { partialurl: '/' }),
    [`powerpagecomponents/${FILE}/powerpagecomponent.xml`]: component(
      FILE,
      3,
      'site.css',
      { parentpageid: HOME, partialurl: 'site.css' },
      '<filecontent mimetype="text/css">site.css</filecontent>',
    ),
  },
};

// Without the additions of fetch, which sends Cache-Control: no-cache beside a conditional header.
const send = (url, headers = {}, method = 'GET') =>
  new Promise((resolve, reject) => {
    const request = http.request(url, { method, headers, agent: false }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () =>
        resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString() }),
      );
    });
    request.on('error', reject);
    request.end();
  });

async function site(t, layout, options = {}) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-web-file-dates-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  for (const [name, body] of Object.entries({ ...layout.files, [layout.source]: CSS })) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), body);
  }
  /** Saves the file; the part of a second never reaches the header. */
  const save = async (body, seconds = 0) => {
    await fs.writeFile(path.join(dir, layout.source), body);
    await fs.utimes(path.join(dir, layout.source), new Date(), new Date(SAVED + seconds * 1000 + 400));
  };
  await save(CSS);
  // Without source maps the served bytes are the bytes of the file, as on a hosted site.
  const app = ownedClose(
    t,
    await createSimulator({ sourceDir: dir, port: 0, watch: false, sourceMaps: false, ...layout.options, ...options }),
  );
  return { app, save, get: (headers, method) => send(`${app.url}/site.css`, headers, method) };
}

const etagOf = (body) => createHash('sha256').update(body).digest('base64');
const ETAG = etagOf(CSS);

/** [If-Modified-Since in seconds from Last-Modified, If-None-Match, recorded standard, enhanced (a local model)]. */
const MATRIX = [
  [0, null, 304, 200],
  [0, ETAG, 304, 304],
  [0, `"${ETAG}"`, 304, 304],
  [0, '"nomatch"', 304, 200],
  [-1, null, 200, 200],
  [-1, ETAG, 304, 304],
  [-1, `"${ETAG}"`, 200, 304],
  [-1, '"nomatch"', 200, 200],
  [1, null, 304, 200],
  [1, ETAG, 304, 304],
  [1, `"${ETAG}"`, 304, 304],
  [1, '"nomatch"', 304, 200],
  [null, ETAG, 304, 304],
  [null, `"${ETAG}"`, 200, 304],
  [null, `W/"${ETAG}"`, 200, 304],
  [null, `W/${ETAG}`, 200, 304],
  [null, '"nomatch"', 200, 200],
  [null, '*', 200, 304],
  [10 * 86400, null, 304, 200],
  ['nonsense', null, 200, 200],
];
async function answers(get) {
  const statuses = [];
  for (const [since, tag] of MATRIX) {
    const response = await get({
      ...(since === null ? {} : { 'if-modified-since': typeof since === 'string' ? since : date(since) }),
      ...(tag === null ? {} : { 'if-none-match': tag }),
    });
    assert.equal(response.body, response.status === 304 ? '' : CSS, `${since} ${tag}`);
    statuses.push(response.status);
  }
  return statuses;
}
const RECORDED = MATRIX.map(([, , standard]) => standard);
const ENHANCED_MODEL = MATRIX.map(([, , , enhanced]) => enhanced);

/** What the setting does not change. */
function assertOtherHeaders({ headers }) {
  assert.equal(headers.etag, ETAG);
  assert.equal(headers['cache-control'], 'public, max-age=3600');
  assert.ok(Date.parse(headers.expires));
  assert.equal(headers['content-disposition'], "inline;filename*=UTF-8''site.css");
  assert.equal(headers['content-type'], 'text/css; charset=utf-8');
  assert.equal(headers.vary, 'Accept-Encoding');
  assert.equal(headers['accept-ranges'], undefined);
}

test('a Standard data model site dates a web file and answers conditional requests as recorded', async (t) => {
  const { get } = await site(t, STANDARD);
  const requests = [
    [{}],
    [{}, 'HEAD'],
    [{ 'accept-encoding': 'gzip, br' }],
    [{ range: 'bytes=0-3' }],
    [{ 'if-modified-since': date(-1) }],
  ];
  for (const [headers, method] of requests) {
    const response = await get(headers, method);
    assert.equal(response.status, 200);
    assert.equal(response.headers['last-modified'], date());
    assert.equal(response.headers['content-length'], String(CSS.length));
    assert.equal(response.body, method === 'HEAD' ? '' : CSS);
    assertOtherHeaders(response);
  }
  assert.deepEqual(await answers(get), RECORDED);
  const unchanged = await get({ 'if-modified-since': date() });
  assert.equal(unchanged.headers['last-modified'], date());
  assert.equal(unchanged.headers['content-length'], undefined);
  assertOtherHeaders(unchanged);
});

// @test-kind observation+unproven: 498 answers of six Enhanced data model sites have no Last-Modified; no conditional request was recorded there, so the 304 rules are the local model
test('an Enhanced data model site sends no Last-Modified and keeps its conditional answers', async (t) => {
  // PAC also writes adx_ keys for an Enhanced data model site; the project then states the data model.
  for (const [layout, options] of [
    [ENHANCED, {}],
    [STANDARD, { dataModel: 'enhanced' }],
  ]) {
    const { get } = await site(t, layout, options);
    for (const [headers, method] of [[{}], [{}, 'HEAD'], [{ range: 'bytes=0-3' }], [{ 'if-none-match': ETAG }]]) {
      const response = await get(headers, method);
      assert.equal(response.headers['last-modified'], undefined);
      assertOtherHeaders(response);
    }
    assert.deepEqual(await answers(get), ENHANCED_MODEL);
  }
});

// @test-kind contract: observed.webFileLastModified wins over the default of the data model, and a value that states this default is reported
test('observed.webFileLastModified overrides the data model in each direction', async (t) => {
  const declared = (dataModel) => ({
    dataModel,
    settings: {},
    platformFacts: { dataModel: { value: dataModel, source: 'configured' } },
  });
  const none = await site(t, STANDARD, { observed: { webFileLastModified: 'none' } });
  assert.equal((await none.get()).headers['last-modified'], undefined);
  assert.deepEqual(await answers(none.get), ENHANCED_MODEL);
  const content = await site(t, ENHANCED, { observed: { webFileLastModified: 'content' } });
  assert.equal((await content.get()).headers['last-modified'], date());
  assert.deepEqual(await answers(content.get), RECORDED);
  await assert.rejects(
    createSimulator({ sourceDir: '.', port: 0, observed: { webFileLastModified: 'note' } }),
    /webFileLastModified must be none or content/,
  );
  assert.deepEqual(
    ['standard', 'enhanced'].map((dataModel) => webFileLastModified(declared(dataModel))),
    ['content', 'none'],
  );
  const reported = (dataModel, webFileLastModified) =>
    observedRedundancies({ webFileLastModified }, declared(dataModel)).map(({ setting }) => setting);
  assert.deepEqual(reported('standard', 'content'), ['webFileLastModified']);
  assert.deepEqual(reported('standard', 'none'), []);
  assert.deepEqual(reported('enhanced', 'none'), ['webFileLastModified']);
  assert.deepEqual(reported('enhanced', 'content'), []);
});

// @test-kind contract: the local date is the time of the source file, and a browser that holds other content always gets the edited file
test('an edited web file is never answered 304 to a browser that holds the former content', async (t) => {
  const { app, get, save } = await site(t, STANDARD);
  const held = await get();
  const conditional = { 'if-none-match': held.headers.etag, 'if-modified-since': held.headers['last-modified'] };
  assert.equal((await get(conditional)).status, 304);
  assert.equal((await get()).headers['last-modified'], held.headers['last-modified'], 'the date is stable');
  // Saved later, saved again within the same second, and replaced by an older copy.
  for (const [body, seconds] of [
    ['a { color: red; }', 60],
    ['a { color: navy; }', 0],
    ['a { color: gray; }', -86400],
  ]) {
    await save(body, seconds);
    const edited = await get(conditional);
    assert.deepEqual([edited.status, edited.body], [200, body]);
    assert.equal(edited.headers['last-modified'], date(seconds));
    assert.equal(edited.headers.etag, etagOf(body));
  }
  // The same holds when the browser asks on every reload.
  const snapshot = app.store.snapshot();
  await app.store.replaceState({ ...snapshot, settings: { ...snapshot.settings, webFileCaching: 'revalidate' } });
  const revalidated = await get(conditional);
  assert.deepEqual([revalidated.status, revalidated.headers['cache-control']], [200, 'no-cache']);
  const now = {
    'if-none-match': revalidated.headers.etag,
    'if-modified-since': revalidated.headers['last-modified'],
  };
  assert.equal((await get(now)).status, 304);
  await save(CSS, 120);
  assert.equal((await get(now)).body, CSS);
});

// @test-kind unproven: a web file without a note has no recorded date, so only its ETag answers 304
test('a web file without a date is matched by its ETag only', () => {
  const headers = { etag: ETAG };
  assert.equal(webFileNotModified({ 'if-none-match': ETAG }, headers, 'content'), true);
  assert.equal(webFileNotModified({ 'if-modified-since': date() }, headers, 'content'), false);
});

// @test-kind contract+unproven: a local model of the two networks; the date of a file that a network answers from its cache is not recorded
test('a network that answers from its cache sends the date of the bytes it holds', async (t) => {
  const SECOND = 'body { color: navy; }';
  for (const contentDeliveryNetwork of ['enabled', 'azure-front-door-static']) {
    const observed = { contentDeliveryNetwork, siteVisibility: 'public', evidence: 'invented network' };
    const { get, save } = await site(t, STANDARD, { observed });
    await get({});
    await save(SECOND, 60);
    const hit = await get({});
    assert.equal(hit.headers['x-cache'], 'TCP_HIT', contentDeliveryNetwork);
    assert.deepEqual([hit.body, hit.headers['last-modified']], [CSS, date()], contentDeliveryNetwork);
    // The browser asks again past the cache with the date it was given: the newer file is sent, not a 304.
    const again = await get({ 'cache-control': 'no-cache', 'if-modified-since': hit.headers['last-modified'] });
    assert.deepEqual(
      [again.status, again.body, again.headers['last-modified']],
      [200, SECOND, date(60)],
      contentDeliveryNetwork,
    );
    // A conditional request that the cache answers is compared with the held bytes too.
    const held = await get({ 'if-modified-since': date() });
    assert.deepEqual([held.status, held.headers['last-modified']], [304, date()], contentDeliveryNetwork);
  }
});
