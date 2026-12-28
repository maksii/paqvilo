// @test-kind contract: the setup page's preview status says "running" for a preview that has answered and is alive, and "starting" only before its first answer
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { previewSessions } from '../lense/setup/preview.mjs';
import { startSetupServer } from '../lense/setup/server.mjs';
import { miragePaths, processIdentity } from '../lense/commands/mirage.mjs';
import { tempDirSync } from './fixture.mjs';
import { sourceProfileWorkspace } from './helpers/setup-source-profiles.mjs';

/** A loopback stand-in for a preview runtime: it answers its status read, or holds it while `hold` is set. */
async function runtime(t, views = {}) {
  const state = { hold: false, fail: false, asked: null };
  const server = http.createServer((request, response) => {
    if (Object.hasOwn(views, request.url)) {
      response.writeHead(200, { 'content-type': 'application/json' });
      return response.end(JSON.stringify(views[request.url]));
    }
    if (!request.url.startsWith('/_sim/api/status')) return response.writeHead(404).end();
    if (state.fail) return response.writeHead(500).end();
    if (state.hold) return state.asked?.();
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ site: 'fixture', pageCount: 1, links: { website: '/' } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  ownedFixture(t).add(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { state, url: `http://127.0.0.1:${server.address().port}` };
}

// @test-kind security: the preset relay requires a uniquely owned, answering loopback preview of this project.
test('standalone project discovery restricts preset reads to the same project and target', async (t) => {
  const directory = tempDirSync('pp-preview-presets-');
  const owner = ownedFixture(t);
  owner.remove(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const project = path.join(directory, 'mirage.project.yml');
  fs.writeFileSync(project, 'version: 2\nruntime:\n  kind: dataverse-api\n');
  const { url } = await runtime(t, {
    '/_sim/api/status': {
      csrf: 'private fixture',
      presetRevision: 'private fixture',
      presets: [
        {
          id: 'demo',
          name: 'Example',
          description: 'token=private',
          configurationPreset: { secret: 'private' },
          tables: { example: ['private'] },
        },
      ],
      startupPreset: { name: 'demo', applied: true, extra: 'private' },
    },
    '/_sim/api/packs': { packs: [{ id: 'example', name: 'Test', module: 'private' }], library: [{ body: 'private' }] },
  });
  const paths = miragePaths(null, { project });
  fs.mkdirSync(paths.discoveryRoot, { recursive: true });
  fs.mkdirSync(path.dirname(paths.ownershipFile), { recursive: true });
  const pid = process.pid;
  const discovery = path.join(paths.discoveryRoot, `session-${pid}.json`);
  const publish = (extra = {}) => fs.writeFileSync(discovery, JSON.stringify({ pid, url, project, ...extra }));
  const server = await startSetupServer({ directory, project, processEnv: {} });
  owner.add(server.close);
  const get = (view) => fetch(new URL('api/runtime/' + view, server.url));
  publish();
  assert.equal((await get('status')).status, 404, 'unowned session');
  fs.writeFileSync(
    paths.ownershipFile,
    JSON.stringify({ sessions: [{ pid, project, url, discovery, processIdentity: processIdentity(pid) }] }),
  );
  assert.equal((await get('status')).status, 200);
  const status = await (await get('status')).json();
  assert.deepEqual(status.startupPreset, { name: 'demo', applied: true });
  assert.equal(status.presets[0].name, 'Example');
  assert.equal(status.presets[0].configurationPreset, undefined);
  assert.doesNotMatch(JSON.stringify(status), /private/);
  assert.deepEqual(await (await get('packs')).json(), { packs: [{ id: 'example', name: 'Test' }] });
  assert.equal((await get('status?site=other')).status, 404);
  assert.equal((await get('dashboard')).status, 404);
  publish({ project: path.join(directory, 'other.project.yml') });
  assert.equal((await get('status')).status, 404, 'different project in the same folder');
  publish({
    portals: [
      { id: 'one', url },
      { id: 'two', url },
    ],
  });
  assert.equal((await get('status')).status, 404, 'ambiguous project preview');
});

// @test-kind security: multiple project portals can share one catalogue site, and project-only launches stay separate.
test('project previews use portal IDs even when launched from a shared catalogue site', async (t) => {
  const directory = tempDirSync('pp-preview-portals-');
  ownedFixture(t).remove(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const project = path.join(directory, 'mirage.project.yml');
  const configFile = path.join(directory, 'example.yml');
  const paths = miragePaths(null, { project });
  fs.mkdirSync(paths.discoveryRoot, { recursive: true });
  fs.mkdirSync(path.dirname(paths.ownershipFile), { recursive: true });
  const pid = process.pid;
  const discovery = path.join(paths.discoveryRoot, 'session-' + pid + '.json');
  const sourceDir = path.join(directory, 'shared');
  const portals = [
    { id: 'one', sourceDir, url: (await runtime(t)).url },
    { id: 'two', sourceDir, url: (await runtime(t)).url },
  ];
  fs.writeFileSync(discovery, JSON.stringify({ pid, project, portals }));
  const record = (scope) =>
    fs.writeFileSync(
      paths.ownershipFile,
      JSON.stringify({
        sessions: [{ pid, project, discovery, processIdentity: processIdentity(pid), identity: { scope } }],
      }),
    );
  const read = () => previewSessions({ kind: 'project', file: project, sites: portals });
  record({ version: 1, catalogueSite: 'one', configFile });
  assert.deepEqual(
    (await read()).map((item) => item.site),
    ['one', 'two'],
  );
  record(null);
  assert.deepEqual(
    (await read()).map((item) => item.site),
    ['one', 'two'],
  );
  assert.deepEqual(await previewSessions({ kind: 'config', file: configFile, sites: portals }), []);
});

// @test-kind security: a discovery folder or website can be shared by different profiles, sites and catalogues.
test('Setup relays only a unique matching source profile, site and catalogue', async (t) => {
  const { directory, config, main } = await sourceProfileWorkspace(t);
  const site = 'example';
  const sourceDir = path.join(main, 'export');
  const paths = miragePaths(null, { config });
  fs.mkdirSync(paths.discoveryRoot, { recursive: true });
  fs.mkdirSync(path.dirname(paths.ownershipFile), { recursive: true });
  const pid = process.pid;
  const processKey = processIdentity(pid);
  const records = [];
  const add = async (id, { profile, catalogueSite = site, configFile = config } = {}) => {
    const { url } = await runtime(t, {
      '/_sim/api/status': { presets: [{ id }] },
      '/_sim/api/packs': { packs: [{ id }] },
    });
    const discovery = path.join(paths.discoveryRoot, 'session-' + (records.length + 1) + '.json');
    fs.writeFileSync(discovery, JSON.stringify({ pid, url, sourceDir }));
    records.push({
      pid,
      url,
      discovery,
      processIdentity: processKey,
      identity: {
        env: 'test',
        scope: { version: 1, catalogueSite, configFile },
        ...(profile ? { sourceSelection: { name: profile } } : {}),
      },
    });
    fs.writeFileSync(paths.ownershipFile, JSON.stringify({ sessions: records }));
  };
  const server = await startSetupServer({ directory, config, processEnv: {} });
  ownedFixture(t).add(server.close);
  const read = (view) => fetch(new URL('api/runtime/' + view + '?site=' + site, server.url));
  await add('other-profile', { profile: 'release' });
  await add('other-site', { catalogueSite: 'other' });
  await add('other-catalogue', { configFile: path.join(directory, 'another.yml') });
  assert.equal((await read('status')).status, 404);
  await add('chosen');
  assert.equal((await (await read('status')).json()).presets[0].id, 'chosen');
  assert.equal((await (await read('packs')).json()).packs[0].id, 'chosen');
  await add('other-default');
  assert.equal((await read('status')).status, 404);
  assert.equal((await read('packs')).status, 404);
});

test('reading another catalogue in the same directory preserves the previous preview links during a held probe', async (t) => {
  const directory = tempDirSync('pp-preview-catalogues-');
  ownedFixture(t).remove(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const file = path.join(directory, 'example.yml');
  const paths = miragePaths(null, { config: file });
  const { url, state } = await runtime(t);
  const pid = process.pid;
  const discovery = path.join(paths.discoveryRoot, 'session-' + pid + '.json');
  fs.mkdirSync(paths.discoveryRoot, { recursive: true });
  fs.mkdirSync(path.dirname(paths.ownershipFile), { recursive: true });
  fs.writeFileSync(discovery, JSON.stringify({ pid, url }));
  const scope = { version: 1, configFile: file, catalogueSite: 'one' };
  fs.writeFileSync(
    paths.ownershipFile,
    JSON.stringify({ sessions: [{ pid, url, discovery, processIdentity: processIdentity(pid), identity: { scope } }] }),
  );
  const read = () => previewSessions({ kind: 'config', file });
  const [original] = await read();
  assert.deepEqual(original.links, { website: '/' });
  assert.deepEqual(await previewSessions({ kind: 'config', file: path.join(directory, 'other.yml') }), []);
  t.mock.timers.enable({ apis: ['AbortSignal.timeout'] });
  const asked = Promise.withResolvers();
  state.hold = true;
  state.asked = asked.resolve;
  const pending = read();
  await asked.promise;
  t.mock.timers.tick(2500);
  const [busy] = await pending;
  assert.equal(busy.ready, true);
  assert.deepEqual(busy.links, original.links);
});

test('a running preview whose status read gets no answer in time stays running; one that never answered is starting', async (t) => {
  const dir = tempDirSync('pp-preview-ready-');
  ownedFixture(t).remove(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const config = path.join(dir, 'paqvilo.config.yml');
  const answering = await runtime(t);
  const silent = await runtime(t);
  silent.state.hold = true;
  const discovery = path.join(dir, '.paqvilo', 'simulator');
  fs.mkdirSync(discovery, { recursive: true });
  // The recorded process is this test, which is alive; the recorded addresses are the two stand-ins.
  fs.writeFileSync(
    path.join(discovery, `session-${process.pid}.json`),
    JSON.stringify({
      pid: process.pid,
      portals: [
        { id: 'answering', url: answering.url },
        { id: 'silent', url: silent.url },
      ],
    }),
  );
  // The probe's own limit is the only clock: the test moves it, so no answer "in time" is the test's decision.
  t.mock.timers.enable({ apis: ['AbortSignal.timeout'] });
  const read = async (held) => {
    const asked = held.map(
      (stand) =>
        new Promise((resolve) => {
          stand.state.asked = resolve;
        }),
    );
    const pending = previewSessions({ kind: 'config', file: config });
    // The portals are asked one after the other: each held read ends when the limit passes.
    for (const wait of asked) {
      await wait;
      t.mock.timers.tick(2500);
    }
    return Object.fromEntries((await pending).map((session) => [session.url, session]));
  };
  const first = await read([silent]);
  assert.equal(first[answering.url].ready, true);
  assert.deepEqual(first[answering.url].links, { website: '/' });
  assert.equal(first[silent.url].ready, false, 'a preview that has not answered yet is starting');
  // The same live process gets no answer to one later status read.
  answering.state.hold = true;
  const second = await read([answering, silent]);
  assert.equal(second[answering.url].ready, true, 'a preview that answered before is still running');
  assert.deepEqual(second[answering.url].links, { website: '/' }, 'and keeps the links it reported');
  assert.equal(second[silent.url].ready, false);
  // The first answer of the other one makes it running.
  silent.state.hold = false;
  answering.state.hold = false;
  const third = await read([]);
  assert.equal(third[silent.url].ready, true);
  assert.equal(third[answering.url].ready, true);
});

// @test-kind contract: a running preview whose status read answers with an error is no longer running
test('a running preview that answers its status read with an error is no longer running', async (t) => {
  const dir = tempDirSync('pp-preview-refused-');
  ownedFixture(t).remove(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const config = path.join(dir, 'paqvilo.config.yml');
  const answering = await runtime(t);
  const discovery = path.join(dir, '.paqvilo', 'simulator');
  fs.mkdirSync(discovery, { recursive: true });
  fs.writeFileSync(
    path.join(discovery, `session-${process.pid}.json`),
    JSON.stringify({ pid: process.pid, portals: [{ id: 'answering', url: answering.url }] }),
  );
  const first = await previewSessions({ kind: 'config', file: config });
  assert.equal(first[0].ready, true);
  answering.state.fail = true;
  const second = await previewSessions({ kind: 'config', file: config });
  assert.equal(second[0].ready, false, 'an error status is not a running preview');
  assert.equal(second[0].probe, 'refused');
});
