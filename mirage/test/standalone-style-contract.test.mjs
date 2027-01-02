// @test-kind contract: the stylesheets that stand in for the platform's are served as documented, per Bootstrap build
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { bundleSourcesFor, platformBundleFor } from '../lib/platform-manifest.mjs';

test('the form stylesheet and the utilities of the progressive web app stylesheet are separate files', async () => {
  const [form, utilities] = await Promise.all(
    ['platform-chrome.css', 'platform-chrome-utilities.css'].map((name) =>
      fs.readFile(new URL(`../lib/${name}`, import.meta.url), 'utf8'),
    ),
  );
  // A page links both bundles, so each rule has one place: the form stylesheet holds no copy of the utilities.
  assert.match(utilities, /\.sr-only\s*\{/);
  assert.match(utilities, /#offlineNotificationBar\s*\{/);
  assert.doesNotMatch(form, /#offlineNotificationBar\s*\{/);
  assert.deepEqual(bundleSourcesFor(platformBundleFor('/dist/pwa-style.bundle-0123456789.css'), ''), [
    'platform-chrome-utilities.css',
  ]);
});

test('each Bootstrap build adds its own rules after the shared stand-in of the platform form stylesheet', async () => {
  const sourcesOf = (name) => {
    const path = `/resource/powerappsportal/dist/${name}`;
    return bundleSourcesFor(platformBundleFor(path), path);
  };
  assert.deepEqual(sourcesOf('preform.bundle-0123456789.css'), [
    'platform-chrome.css',
    'platform-chrome-bootstrap3.css',
  ]);
  assert.deepEqual(sourcesOf('preform.BootstrapV5.bundle-0123456789.css'), [
    'platform-chrome.css',
    'platform-chrome-bootstrap5.css',
  ]);
  for (const name of ['platform-chrome-bootstrap3.css', 'platform-chrome-bootstrap5.css'])
    assert.ok((await fs.readFile(new URL(`../lib/${name}`, import.meta.url), 'utf8')).length > 0);
});
