// @test-kind contract: a visitor page GET overlapping a local source publication is answered from one complete source revision instead of a conflict; local runtime contract, no hosted capture.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, assertTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

const TEMPLATE = 'web-templates/Main.webtemplate.source.html';
const page = (heading) =>
  `<!doctype html><html><body><h1>${heading}</h1>{% fetchxml rows %}<fetch><entity name="contact"><attribute name="fullname"/></entity></fetch>{% endfetchxml %}<output>{{rows.results.entities[0].fullname}}</output></body></html>`;

async function setup(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-mirage-source-refresh-'));
  const files = {
    'website.yml': 'adx_name: Invented refresh\nadx_websiteid: site',
    'web-pages/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_pagetemplateid: main',
    'page-templates/Main.pagetemplate.yml':
      'adx_pagetemplateid: main\nadx_webtemplateid: main\nadx_usewebsiteheaderandfooter: false',
    'web-templates/Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    [TEMPLATE]: page('Original source'),
  };
  for (const [name, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), body);
  }
  const app = await createSimulator({
    sourceDir: dir,
    stateFile: path.join(dir, 'state.json'),
    port: 0,
    watch: false,
    initial: {
      version: 1,
      mappings: { contact: { entitySet: 'contacts', idColumn: 'contactid' } },
      tables: { contact: [{ contactid: 'one', fullname: 'Visible member' }] },
      permissions: [{ id: 'read', entity: 'contact', roles: ['Reader'], operations: ['read'], scope: 'global' }],
      plugins: [],
      presets: {},
      settings: { permissionMode: 'enforce' },
      simulator: {
        mode: 'local',
        pageMode: 'local',
        identityScope: 'configured',
        identity: { id: 'person', roles: ['Reader'] },
        live: {},
        endpoints: [],
      },
    },
  });
  ownedFixture(t).add(async () => {
    await app.close();
    await fs.rm(await assertTemporaryDirectory(dir), { recursive: true, force: true });
  });
  const baseline = await fetch(app.url + '/');
  assert.equal(baseline.status, 200);
  assert.match(await baseline.text(), /<h1>Original source<\/h1><output>Visible member<\/output>/);
  return { app, dir };
}

// Request the page and hold its first Liquid read (after `first`, when given) until the sources are republished; the
// answer and the number of reads the request made.
async function publishDuringFirstRead(t, { app, dir }, first = null) {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.signal.addEventListener('abort', release.resolve, { once: true });
  const read = app.store.readOperation.bind(app.store);
  let reads = 0;
  t.mock.method(app.store, 'readOperation', async (fn) => {
    if (++reads === 1) {
      await first?.();
      entered.resolve();
      await release.promise;
    }
    return read(fn);
  });
  const pending = fetch(app.url + '/');
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail('The render did not reach its read.'))]);
    await fs.writeFile(path.join(dir, TEMPLATE), page('Published source'));
    await app.reload();
  } finally {
    release.resolve();
  }
  const response = await pending;
  return { response, body: await response.text(), reads };
}

test(
  'a visitor page render admitted before a source publication is answered from the published sources',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    // The render's first Liquid read waits on the gate before it checks its admitted source revision.
    const { response, body } = await publishDuringFirstRead(t, await setup(t));
    assert.equal(response.status, 200, body);
    assert.match(body, /<h1>Published source<\/h1><output>Visible member<\/output>/);
  },
);

test(
  'a visitor page request arriving during a source publication waits for the publication to finish',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const { app, dir } = await setup(t);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.signal.addEventListener('abort', release.resolve, { once: true });
    const transact = app.store.transact.bind(app.store);
    let held = false;
    // The reload's isolated publication transaction waits on the gate: the publication is in progress meanwhile.
    t.mock.method(app.store, 'transact', async (fn, options) => {
      if (!held && options?.isolated) {
        held = true;
        entered.resolve();
        await release.promise;
      }
      return transact(fn, options);
    });
    await fs.writeFile(path.join(dir, TEMPLATE), page('Published source'));
    const reloaded = app.reload();
    let response;
    try {
      await Promise.race([
        entered.promise,
        reloaded.then(() => assert.fail('The reload did not reach its publication.')),
      ]);
      const accepted = Promise.withResolvers();
      app.server.prependOnceListener('request', () => accepted.resolve());
      const pending = fetch(app.url + '/');
      // The listener has accepted the page request while the publication is still held; one turn later its
      // synchronous routing has run, then the publication is released.
      await accepted.promise;
      await new Promise((resolve) => setImmediate(resolve));
      release.resolve();
      response = await pending;
    } finally {
      release.resolve();
      await reloaded;
    }
    const body = await response.text();
    assert.equal(response.status, 200, body);
    assert.match(body, /<h1>Published source<\/h1><output>Visible member<\/output>/);
  },
);

test(
  'a visitor page render that committed data before a source publication is not dispatched again',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const site = await setup(t);
    // The render's first Liquid read commits a write inside the request, then waits on the gate; a second dispatch
    // would repeat the read (and any write the page makes), so the conflict must reach the visitor instead.
    const { response, body, reads } = await publishDuringFirstRead(t, site, () =>
      site.app.store.transact(() => {
        site.app.store.state.tables.contact[0].fullname = 'Written member';
      }),
    );
    assert.equal(response.status, 409, body);
    assert.match(body, /Portal sources changed/);
    assert.equal(reads, 1);
  },
);
