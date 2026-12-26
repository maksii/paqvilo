// @test-kind tooling: the parity suite's page capture reports selectors the browser refuses instead of finding nothing
import test from 'node:test';
import assert from 'node:assert/strict';
import { openOwnedBrowser } from '../parity-suite.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { loopbackServer } from './shared-browser.mjs';

test('a page capture names the selectors that are no CSS and reads the page with the others', async (t) => {
  const { origin } = await loopbackServer(t, (_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><title>Sample</title><main><p>Kept</p><nav>Left out</nav></main>');
  });
  const browser = await openOwnedBrowser();
  ownedFixture(t).add(() => browser.close());
  const { page } = browser.pageDriver(origin, 'anonymous');
  const quick = { settleMs: 0, quietMs: 50, settleTimeout: 5000 };
  const invalid = await page('/', { ...quick, roots: ['main', 'main:has-txt(x)'], exclude: ['nav['], facts: ['a['] });
  assert.deepEqual(invalid.snapshot.invalidSelectors, ['main:has-txt(x)', 'nav[']);
  assert.deepEqual(invalid.facts, { 'a[': { invalid: true } });
  assert.deepEqual(
    invalid.snapshot.roots.map(({ selector, count }) => [selector, count]),
    [
      ['main', 1],
      ['main:has-txt(x)', 0],
    ],
  );
  const valid = await page('/', { ...quick, roots: ['main'], exclude: ['nav'] });
  assert.equal(valid.snapshot.invalidSelectors, undefined);
  assert.doesNotMatch(JSON.stringify(valid.snapshot.roots), /Left out/);
});
