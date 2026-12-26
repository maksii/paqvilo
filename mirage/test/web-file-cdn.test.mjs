// @test-kind unproven+security: bounded local CDN model for synthetic files, without a hosted production edge.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWebFileCdn } from '../lib/web-file-cdn.mjs';
import { observedConfig } from '../lib/project-config.mjs';

const observed = { siteVisibility: 'public', contentDeliveryNetwork: 'enabled', evidence: 'invented CDN' };
const anonymous = { req: { method: 'GET', headers: {} }, local: true, identity: {}, now: 0 };

function fixture(settings = {}, site = observed) {
  const cache = createWebFileCdn();
  const portal = { observed: site, settings };
  const asset = {};
  let calls = 0;
  const load = async () => Buffer.from(String(++calls));
  const read = (options, record = asset, name = 'logo.PNG') =>
    cache(portal, record, name, { ...anonymous, ...options }).read(load);
  return { cache, portal, asset, read, load };
}

test('the CDN observation is explicit', () => {
  const { evidence, ...parsed } = observed;
  assert.ok(evidence);
  assert.deepEqual(observedConfig(observed), parsed);
  assert.deepEqual(observedConfig({ ...observed, evidence: '' }), parsed);
  assert.throws(() => observedConfig({ ...observed, contentDeliveryNetwork: true }), /disabled or enabled/);
});

test('the Front Door static profile uses request paths, seven-day expiry and independent GET variants', async () => {
  const { read } = fixture(
    { 'ContentDeliveryNetwork/FileExtensions': 'txt' },
    { ...observed, contentDeliveryNetwork: 'azure-front-door-static' },
  );
  const request = { pathname: '/theme/site.css', search: '?v=1&q=a&q=b' };
  const first = await read(request);
  assert.equal(first.headers['x-cache'], 'TCP_MISS');
  const week = 7 * 24 * 3600000;
  const hit = await read({ ...request, now: week - 1 });
  assert.equal(hit.headers['x-cache'], 'TCP_HIT');
  assert.equal(hit.headers.age, '604799');
  assert.equal((await read({ ...request, now: week })).headers['x-cache'], 'TCP_MISS');
  assert.equal((await read({ ...request, search: '?v=1&q=a', now: week })).headers['x-cache'], 'TCP_MISS');
  for (const variant of [
    { pathname: '/theme/site.txt' },
    { pathname: '/theme/site.css/' },
    { req: { method: 'HEAD', headers: {} } },
    { req: { method: 'GET', headers: { 'cache-control': 'no-cache' } } },
    { revalidate: true },
  ]) {
    const bypassed = await read({ ...request, ...variant, now: week });
    assert.equal(bypassed.headers, undefined);
  }
  assert.equal((await read({ ...request, now: week })).headers['x-cache'], 'TCP_HIT');
});

test('a hit does not renew the one-hour lifetime and moving the simulator clock backwards drops the entry', async () => {
  const { read } = fixture();
  assert.equal((await read()).body.toString(), '1');
  const hit = await read({ now: 3599999 });
  assert.equal(hit.body.toString(), '1');
  assert.deepEqual(hit.headers, { 'x-cache': 'TCP_HIT', age: '3599' });
  assert.equal((await read({ now: 3600000 })).body.toString(), '2');
  assert.equal((await read({ now: 1 })).body.toString(), '3');
});

test('a site extension list replaces the default and matching is by file extension alone', async () => {
  const { read, asset } = fixture({ 'contentdeliverynetwork/fileextensions': { value: ' WEBP; .TTF, *.css' } });
  for (const name of ['logo.png', 'doc', 'dot.', 'style.css', 'image.webp.txt']) {
    await read({}, asset, name);
    assert.equal((await read({}, asset, name)).headers, undefined);
  }
  for (const name of ['image.WebP', 'custom.ttf']) {
    const record = {};
    await read({}, record, name);
    assert.equal((await read({}, record, name)).headers['x-cache'], 'TCP_HIT');
  }
});

test('personalized, live, preview and revalidation requests neither use nor replace anonymous bytes', async () => {
  const { read } = fixture();
  await read();
  for (const request of [
    { identity: { contactId: 'invented' } },
    { identity: { authenticated: true } },
    { local: false },
    { preview: true },
    { revalidate: true },
    { search: '?v=2' },
    { req: { method: 'POST', headers: {} } },
    ...[{ authorization: 'invented' }, { range: 'bytes=0-2' }, { 'cache-control': 'max-age=0' }].map((headers) => ({
      req: { method: 'GET', headers },
    })),
  ]) {
    const result = await read(request);
    assert.equal(result.headers, undefined);
    assert.notEqual(result.body.toString(), '1');
  }
  assert.equal((await read()).body.toString(), '1');
});

test('a failed read never seeds the cache and concurrent reads stay scoped to the requesting site and generation', async () => {
  const { read, load, asset, portal, cache } = fixture();
  const old = cache(portal, asset, 'a.png', anonymous);
  await assert.rejects(
    old.read(async () => {
      throw new Error('provider failure');
    }),
    /provider failure/,
  );
  const pending = Promise.withResolvers();
  const inflight = old.read(() => pending.promise);
  const current = cache({ ...portal }, asset, 'a.png', anonymous);
  assert.equal((await current.read(load)).body.toString(), '1');
  pending.resolve(Buffer.from('old generation'));
  await inflight;
  assert.equal((await read({}, asset, 'a.png')).body.toString(), 'old generation');
  assert.equal((await current.read(load)).body.toString(), '1');
  assert.equal((await createWebFileCdn()(portal, asset, 'a.png', anonymous).read(load)).body.toString(), '2');
});

test('the entry budget evicts the oldest file and oversized content bypasses admission', async () => {
  const { read, cache, portal } = fixture();
  await read();
  for (let index = 0; index < 256; index++) await read({}, {});
  assert.equal((await read()).headers, undefined);
  const file = cache(portal, {}, 'large.mp4', anonymous);
  const large = Buffer.alloc(32 * 1024 * 1024 + 1);
  assert.equal((await file.read(() => large)).body, large);
  assert.equal((await file.read(() => Buffer.from('fresh'))).body.toString(), 'fresh');
});
