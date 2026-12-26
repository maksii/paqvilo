// @test-kind contract+security: cache only the bounded static managed-editor preview document at its exact first-party path
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AssetCache } from '../lib/asset-cache.mjs';
import { managedRichTextPreviewPath } from '../lib/managed-preview-resource.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const origin = 'https://portal.example.test';
const html = `<!doctype html><html><head><script>
  window.addEventListener('message', function (event) {
    if (event.data.message === 'setContent') {
      document.body.innerHTML = event.data.content;
      parent.postMessage({message: 'contentLoaded'}, '*');
    }
    if (event.data.message === 'getHeight') parent.postMessage({message: 'setHeight'}, '*');
    if (event.data.message === 'openAttachmentPreviewDialog') return;
  });
</script></head><body></body></html>`;

async function fixture(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'managed-preview-cache-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const cache = await new AssetCache({ directory, origin }).init();
  return { directory, cache };
}

function bridge(content = html, { status = 200, mime = 'text/html; charset=utf-8', location, sourceOrigin } = {}) {
  const calls = [];
  return {
    origin,
    sourceOrigin,
    calls,
    request: async (target, options) => {
      assert.equal(options.method, 'GET');
      calls.push(target);
      return { status, headers: { 'content-type': mime, location }, body: Buffer.from(content) };
    },
  };
}

test('the inert managed preview survives a cache reopen with its exact bytes and UTF-8 MIME', async (t) => {
  const { directory, cache } = await fixture(t);
  const live = bridge();
  const result = await cache.capture(
    [
      managedRichTextPreviewPath,
      '/ordinary-page.html',
      `${managedRichTextPreviewPath}?id=42`,
      '/other.managed-preview',
    ],
    live,
  );
  assert.deepEqual(live.calls, [managedRichTextPreviewPath]);
  assert.equal(result.captured.length, 1);
  assert.equal(result.failures.length, 3);
  const restored = await new AssetCache({ directory, origin }).init();
  const response = await restored.get(managedRichTextPreviewPath);
  assert.equal(response.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(response.body.toString(), html);
  assert.equal(await restored.get(`${managedRichTextPreviewPath}?_=1`), null);
  assert.equal(await restored.get('/ordinary-page.html'), null);
});

test('the preview cache rejects sign-in, dynamic page signals and nonmatching HTML shells', async (t) => {
  const { cache } = await fixture(t);
  const hostile = [
    '<html><head><title>Sign in</title></head><body><form><input type="password"></form></body></html>',
    html.replace('<!doctype html>', '<!doctype html SYSTEM "different">'),
    html.replace('<body>', '<body class="record-page">'),
    html.replace('<head>', '<head><meta name="csrf-token" content="private">'),
    html.replace('</body>', '<p>Draft record</p></body>'),
    html.replace('</body>', '<script src="/script.js"></script></body>'),
    html.replace('</script>', "document.cookie='injected';</script>"),
    html.replace('</script>', "const access_token='private-synthetic-value';</script>"),
    html.replace('</script>', '</script><!-- private comments -->'),
    html.replace('openAttachmentPreviewDialog', 'someOtherInteraction'),
    ' '.repeat(64 * 1024) + html,
  ];
  for (const body of hostile) {
    const result = await cache.capture([managedRichTextPreviewPath], bridge(body));
    assert.equal(result.captured.length, 0);
    assert.equal(result.failures[0].code, 'ASSET_MANAGED_PREVIEW');
  }
  assert.equal(await cache.get(managedRichTextPreviewPath), null);
});

test('preview HTML cannot be substituted through redirects, MIME mismatch or an alternate source origin', async (t) => {
  const { cache } = await fixture(t);
  const redirect = bridge('', { status: 302, location: '/SignIn/' });
  assert.equal((await cache.capture([managedRichTextPreviewPath], redirect)).failures[0].code, 'ASSET_REDIRECT');
  assert.deepEqual(redirect.calls, [managedRichTextPreviewPath]);
  const wrongMime = bridge(html, { mime: 'application/javascript' });
  assert.equal((await cache.capture([managedRichTextPreviewPath], wrongMime)).failures[0].code, 'ASSET_CONTENT_TYPE');
  const otherSource = bridge(html, { sourceOrigin: 'https://content.powerapps.com' });
  assert.equal(
    (await cache.capture([managedRichTextPreviewPath], otherSource)).failures[0].code,
    'ASSET_MANAGED_PREVIEW',
  );
  assert.deepEqual(otherSource.calls, []);
});
