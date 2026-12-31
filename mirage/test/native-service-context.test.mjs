// @test-kind contract: which requests read the model metadata and the component schemas of the native services is Paqvilo's own design: a service route reads each once as it starts, and a request that is no service route reads neither
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { handleNativeService } from '../lib/native-services.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const SITE = 'a0000000-0000-4000-8000-000000000001';
const ITEM = 'a0000000-0000-4000-8000-000000000101';

/** A service context whose model metadata and component schemas are computed on their first read, as mirage/server.mjs passes them. */
async function services(t) {
  const events = [];
  const context = {
    portal: { website: { id: SITE }, settings: {}, webFiles: [] },
    store: {
      traces: {
        start: () => {
          events.push('span');
          return null;
        },
      },
    },
    config: { mode: 'local', pageMode: 'local' },
    identity: null,
    csrf: 'expected',
    get schemas() {
      events.push('schemas');
      return {};
    },
    get metadata() {
      events.push('metadata');
      return { entities: {} };
    },
    origin: 'http://127.0.0.1',
  };
  const server = http.createServer(async (req, res) => {
    const handled = await handleNativeService(req, res, new URL(req.url, 'http://127.0.0.1'), context);
    if (!handled) res.writeHead(404, { 'x-passed': '1' }).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const request = async (method, url) => {
    events.length = 0;
    const response = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
      method,
      ...(method === 'GET' ? {} : { headers: { 'content-type': 'application/json' }, body: '{}' }),
    });
    await response.arrayBuffer();
    return { passed: response.headers.get('x-passed') === '1', status: response.status, events: [...events] };
  };
  return { request, context };
}

test('a request that is no service route reads neither the model metadata nor the component schemas', async (t) => {
  const { request } = await services(t);
  for (const [method, url] of [
    ['GET', '/'],
    ['GET', '/site.js'],
    ['GET', '/css/site.css'],
    ['GET', '/_api/x_items'],
    ['PATCH', `/_api/x_items(${ITEM})`],
    ['GET', '/_odata/items'],
    ['POST', `/_services/unknown-service/${SITE}`],
    ['POST', '/_services/entity-grid-data.json/b0000000-0000-4000-8000-000000000009'],
    ['GET', '/_webresource/'],
  ]) {
    const answer = await request(method, url);
    assert.deepEqual(
      { passed: answer.passed, events: answer.events },
      { passed: true, events: [] },
      `${method} ${url}`,
    );
  }
  // The token routes answer without them.
  for (const url of ['/_services/auth/token', `/_portal/${SITE}/Layout/GetAntiForgeryToken`]) {
    const answer = await request('GET', url);
    assert.deepEqual({ passed: answer.passed, events: answer.events }, { passed: false, events: [] }, url);
  }
});

test('a service route reads the model metadata and the component schemas once, before it does anything', async (t) => {
  const { request } = await services(t);
  // No anti-forgery token: the service refuses, and has read both as it started, before its span.
  const grid = await request('POST', `/_services/entity-grid-data.json/${SITE}`);
  assert.equal(grid.passed, false);
  assert.deepEqual(grid.events, ['schemas', 'metadata', 'span']);
  for (const url of [
    `/_portal/${SITE}/EntityActivity/GetActivities`,
    `/_portal/${SITE}/EntityActivity/AddPortalComment`,
  ]) {
    const answer = await request('POST', url);
    assert.equal(answer.passed, false, url);
    assert.deepEqual(answer.events, ['schemas', 'metadata', 'span'], url);
  }
  const note = await request('GET', `/_entity/annotation/${ITEM}`);
  assert.equal(note.passed, false);
  assert.deepEqual(note.events, ['schemas', 'metadata']);
});

test('a page, a web file and a script file do not compare the model metadata with the state; a service does', async (t) => {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-native-service-context-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const files = {
    'website.yml': `adx_websiteid: ${SITE}\nadx_name: Contoso\n`,
    'Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_title: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: home\n',
    'home.pagetemplate.yml':
      'adx_pagetemplateid: home\nadx_webtemplateid: home\nadx_usewebsiteheaderandfooter: false\n',
    'home.webtemplate.yml': 'adx_webtemplateid: home\nadx_name: home\n',
    'home.webtemplate.source.html': '<h1>{{ page.title }}</h1>',
    'site.css': 'body { margin: 0; }\n',
    'site.css.webfile.yml':
      'adx_webfileid: a0000000-0000-4000-8000-000000000201\nadx_name: site.css\nadx_partialurl: site.css\nadx_parentpageid: home\nfilename: site.css\nmimetype: text/css\n',
    'site.js': 'window.site = 1;\n',
    'site.js.webfile.yml':
      'adx_webfileid: a0000000-0000-4000-8000-000000000202\nadx_name: site.js\nadx_partialurl: site.js\nadx_parentpageid: home\nfilename: site.js\nmimetype: text/javascript\n',
  };
  for (const [name, source] of Object.entries(files)) await fs.writeFile(path.join(dir, name), source);
  const app = await createSimulator({
    sourceDir: dir,
    port: 0,
    watch: false,
    initial: {
      version: 1,
      settings: { permissionMode: 'permissive' },
      mappings: {
        x_item: { entitySet: 'x_items', idColumn: 'x_itemid', nameColumn: 'x_name', fields: { x_name: {} } },
      },
      tables: { x_item: [{ x_itemid: ITEM, x_name: 'One' }] },
    },
  });
  ownedFixture(t).add(() => app.close());
  // Every comparison of the model metadata with the state reads the Solution payloads of the state
  // (lib/dataverse-solution-metadata.mjs); nothing else of these requests does.
  const { dataverse } = app.store.state;
  const payloads = Object.getOwnPropertyDescriptor(dataverse, 'solutionPayloads');
  let comparisons = 0;
  Object.defineProperty(dataverse, 'solutionPayloads', {
    enumerable: true,
    configurable: true,
    get() {
      comparisons++;
      return payloads?.value;
    },
    set() {
      throw new Error('no request of this test replaces the Solution payloads');
    },
  });
  const during = async (url, init) => {
    comparisons = 0;
    const response = await fetch(app.url + url, init);
    await response.arrayBuffer();
    return { status: response.status, comparisons };
  };
  try {
    assert.deepEqual(await during('/site.js'), { status: 200, comparisons: 0 });
    assert.deepEqual(await during('/site.css'), { status: 200, comparisons: 0 });
    assert.deepEqual(await during('/'), { status: 200, comparisons: 0 });
    // The seam sees a route that reads the model: a grid request without an anti-forgery token, refused after its start.
    const grid = await during(`/_services/entity-grid-data.json/${SITE}`, { method: 'POST', body: '{}' });
    assert.equal(grid.status, 403);
    assert.ok(grid.comparisons > 0, 'a service route compares the model metadata with the state');
  } finally {
    if (payloads) Object.defineProperty(dataverse, 'solutionPayloads', payloads);
    else delete dataverse.solutionPayloads;
  }
});
