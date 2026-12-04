// @test-kind security: GET /.well-known/paqvilo answers any client that reaches a listener, so these tests pin that it keeps the Host rule, holds no token or absolute path and cannot be read or embedded by another site.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { IDENTITY_PATH, createRuntimeIdentity, identityRequest } from '../lib/runtime-identity.mjs';
import {
  emptyLocalState,
  makeFixtureDirectory,
  send,
  startDryRunSimulator,
  startLocalSimulator,
  writeFixtureFiles,
} from './support/origin-requests.mjs';
import { connectRuntime } from '../testing/runtime.mjs';

const COMMIT = 'a'.repeat(40);

const HOST = { platform: 'darwin' };
const nameOf = (value) =>
  createRuntimeIdentity({ kind: 'power-pages', env: { PAQVILO_MIRAGE_NAME: value }, ...HOST }).name;

test('an instance name is an optional short printable label', () => {
  assert.equal(createRuntimeIdentity({ kind: 'power-pages', env: {}, ...HOST }).name, null);
  assert.equal(nameOf('  '), null);
  assert.equal(nameOf(' regression feature/login #2 '), 'regression feature/login #2');
  for (const value of ['-leading', 'line\nbreak', '<script>', 'x'.repeat(81)])
    assert.throws(() => nameOf(value), /PAQVILO_MIRAGE_NAME must be/);
});

const files = (entries) => ({
  exists: (file) => Object.hasOwn(entries, file),
  read: (file) => {
    if (!Object.hasOwn(entries, file)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return entries[file];
  },
});
const containerOf = (platform, entries, env = {}) =>
  createRuntimeIdentity({ kind: 'power-pages', env, platform, files: files(entries) }).instance().container;
const IMAGE = '/opt/paqvilo-container/image.json';

test('a container is named by its engine marker and the Paqvilo image record, and a host by none', () => {
  assert.deepEqual(
    containerOf('linux', { '/.dockerenv': '', [IMAGE]: '{"name":"paqvilo","variant":"browser","revision":"abcdef0"}' }),
    { engine: 'docker', image: { name: 'paqvilo', variant: 'browser', revision: 'abcdef0' } },
  );
  assert.deepEqual(containerOf('linux', { '/run/.containerenv': '' }), { engine: 'podman', image: null });
  assert.deepEqual(containerOf('linux', {}, { KUBERNETES_SERVICE_HOST: '10.0.0.1' }), {
    engine: 'kubernetes',
    image: null,
  });
  assert.equal(containerOf('linux', {}), null);
  assert.equal(containerOf('darwin', { '/.dockerenv': '' }), null);
});

test('the image record keeps only the fields the Docker image writes, with valid values', () => {
  const imageOf = (text) => containerOf('linux', { '/.dockerenv': '', [IMAGE]: text }).image;
  assert.deepEqual(imageOf('{"name":"paqvilo","variant":"slim","revision":"0123abcd","token":"x"}'), {
    name: 'paqvilo',
    variant: 'slim',
    revision: '0123abcd',
  });
  assert.deepEqual(imageOf('{"name":"paqvilo","variant":"other","revision":"not hex"}'), {
    name: 'paqvilo',
    variant: null,
    revision: null,
  });
  assert.equal(imageOf('{"name":"another"}'), null);
  assert.equal(imageOf('not json'), null);
});

test('the document names folders and files, never their absolute paths, and reuses a Git answer for a while', async () => {
  let clock = Date.parse('2026-01-01T00:00:00Z');
  let reads = 0;
  const identity = createRuntimeIdentity({
    kind: 'power-pages',
    site: 'portal',
    sourceDir: path.join(path.sep, 'secret', 'user', 'portal-export'),
    projectRoot: path.join(path.sep, 'secret', 'user', 'project'),
    configFile: path.join(path.sep, 'secret', 'user', 'project', 'paqvilo.config.yml'),
    env: { PAQVILO_MIRAGE_NAME: 'branch-a' },
    now: () => clock,
    id: 'instance-1',
    ...HOST,
    hostname: 'box',
    head: async (folder) => {
      reads += 1;
      return folder.endsWith('portal-export')
        ? { commit: COMMIT, branch: 'feature/a', detached: false }
        : { commit: 'b'.repeat(40), branch: null, detached: true };
    },
  });
  clock += 61_000;
  const document = await identity.document({ listener: 'portal', origins: { portal: 'http://127.0.0.1:1' } });
  assert.equal(document.schemaVersion, 1);
  assert.equal(document.service, 'mirage');
  assert.match(document.toolkit.version, /^\d+\.\d+\.\d+/);
  assert.deepEqual(document.instance, {
    id: 'instance-1',
    name: 'branch-a',
    startedAt: '2026-01-01T00:00:00.000Z',
    hostname: 'box',
    pid: process.pid,
    container: null,
    uptimeSeconds: 61,
  });
  assert.deepEqual(document.runtime, {
    kind: 'power-pages',
    site: 'portal',
    listener: 'portal',
    origins: { portal: 'http://127.0.0.1:1' },
  });
  assert.deepEqual(document.sources, { folder: 'portal-export', git: { branch: 'feature/a', commit: COMMIT } });
  assert.deepEqual(document.project, {
    folder: 'project',
    config: 'paqvilo.config.yml',
    git: { branch: null, commit: 'b'.repeat(40) },
  });
  assert.doesNotMatch(JSON.stringify(document), /secret/);
  await identity.document();
  assert.equal(reads, 2, 'a second document within ten seconds reuses both Git answers');
  clock += 11_000;
  await identity.document();
  assert.equal(reads, 4);
});

test('a Git read that fails or is slow leaves the branch unknown instead of failing the request', async () => {
  const failing = createRuntimeIdentity({
    kind: 'model-driven',
    sourceDir: '/x/solution',
    ...HOST,
    head: async () => {
      throw new Error('no git');
    },
  });
  assert.equal((await failing.document()).sources.git, null);
  const hanging = createRuntimeIdentity({
    kind: 'model-driven',
    sourceDir: '/x/solution',
    ...HOST,
    head: () => new Promise(() => {}),
  });
  const started = Date.now();
  assert.equal((await hanging.document()).sources.git, null);
  assert.ok(Date.now() - started < 5000);
});

test('only the exact well-known path is the identity request', () => {
  assert.equal(identityRequest({ url: IDENTITY_PATH }), true);
  assert.equal(identityRequest({ url: `${IDENTITY_PATH}?x=1` }), true);
  for (const url of [`${IDENTITY_PATH}/`, `${IDENTITY_PATH}.json`, '/.well-known/paqvilo2', '/'])
    assert.equal(identityRequest({ url }), false, url);
});

const tokensOf = (app) => [app.csrf, app.portalToken, app.appsToken].filter(Boolean);

async function powerPages(t) {
  const dir = await makeFixtureDirectory(t, 'runtime-identity-');
  return startLocalSimulator(t, dir, emptyLocalState());
}

test('every Power Pages listener answers which runtime it is, without any of its tokens', async (t) => {
  const app = await powerPages(t);
  const expected = { [app.url]: 'portal', [app.adminOrigin]: 'administration', [app.appsOrigin]: 'apps' };
  for (const [origin, listener] of Object.entries(expected)) {
    const response = await send(origin, { target: IDENTITY_PATH });
    assert.equal(response.status, 200, origin);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['cross-origin-resource-policy'], 'same-origin');
    assert.equal(response.headers['access-control-allow-origin'], undefined);
    const document = response.json;
    assert.equal(document.service, 'mirage');
    assert.equal(document.runtime.kind, 'power-pages');
    assert.equal(document.runtime.listener, listener);
    assert.equal(document.instance.id, app.instance.id);
    assert.equal(document.runtime.origins.portal, app.url);
    assert.equal(document.runtime.origins.administration, app.adminOrigin);
    assert.equal(document.runtime.origins.apps, app.appsOrigin);
    assert.equal(document.runtime.features.powerPages, true);
    for (const token of tokensOf(app)) assert.equal(response.text.includes(token), false, 'no token in the answer');
  }
});

test('the identity keeps the listener Host rule, answers HEAD without a body and refuses writes', async (t) => {
  const app = await powerPages(t);
  const foreign = await send(app.url, { target: IDENTITY_PATH, headers: { host: 'mirage.example:8787' } });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.json.error.code, 'INVALID_REQUEST');
  const head = await send(app.url, { method: 'HEAD', target: IDENTITY_PATH });
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
  const post = await send(app.url, { method: 'POST', target: IDENTITY_PATH, body: {} });
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, 'GET, HEAD');
});

test('a browser of another site gets the answer without the headers that would let its page read it', async (t) => {
  const app = await powerPages(t);
  const response = await send(app.url, {
    target: IDENTITY_PATH,
    headers: { origin: 'https://attacker.example', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' },
  });
  assert.equal(response.headers['access-control-allow-origin'], undefined);
  assert.equal(response.headers['cross-origin-resource-policy'], 'same-origin');
});

test('the status names the same instance as the identity', async (t) => {
  const app = await powerPages(t);
  const status = await send(app.adminOrigin, { target: '/__sim/api/status' });
  assert.equal(status.json.instance.id, app.instance.id);
  assert.equal((await app.identity()).instance.id, app.instance.id);
});

test('a connected runtime client reads the identity of the runtime it reached', async (t) => {
  const app = await powerPages(t);
  const runtime = await connectRuntime({ origin: app.url });
  const identity = await runtime.identity();
  assert.equal(identity.instance.id, app.instance.id);
  assert.equal(identity.runtime.listener, 'portal');
});

test('both standalone listeners answer which runtime they are', async (t) => {
  const root = await makeFixtureDirectory(t, 'runtime-identity-standalone-');
  await writeFixtureFiles(path.join(root, 'solution'), {
    'Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>InventedIdentity</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  });
  const sim = await startDryRunSimulator(t, root, { runtime: { kind: 'model-driven' } });
  for (const [origin, listener] of [
    [sim.url, 'apps'],
    [sim.adminOrigin, 'administration'],
  ]) {
    const response = await send(origin, { target: IDENTITY_PATH });
    assert.equal(response.status, 200, origin);
    assert.equal(response.json.runtime.kind, 'model-driven');
    assert.equal(response.json.runtime.listener, listener);
    assert.equal(response.json.instance.id, sim.instance.id);
    assert.equal(response.json.sources.folder, 'solution');
    assert.equal(response.json.runtime.features.powerPages, false);
    for (const token of tokensOf(sim)) assert.equal(response.text.includes(token), false);
  }
  assert.equal((await send(sim.url, { target: IDENTITY_PATH, headers: { host: 'other:1' } })).status, 403);
});
