// @test-kind tooling: the packaged guide's visible tour numbers must select their own control at each layout.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../mirage/lib/browser-launch.mjs';

test('the active number in each guide panel stays visible and clickable beside the other controls', async (t) => {
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  await page.goto(new URL('../site/guide.html', import.meta.url).href);
  const tabs = page.getByRole('tab');
  const count = await tabs.count();
  assert.ok(count > 0);
  for (const width of [360, 768, 1366]) {
    await page.setViewportSize({ width, height: 900 });
    for (let index = 0; index < count; index++) {
      await tabs.nth(index).click();
      const panel = page.getByRole('tabpanel');
      const hits = await panel.evaluate(async (view) => {
        const image = view.querySelector('img');
        image.loading = 'eager';
        await image.decode();
        return [...view.querySelectorAll('.spot')].map((spot) => {
          spot.focus({ preventScroll: true });
          spot.scrollIntoView({ block: 'center', behavior: 'instant' });
          const { left, top, width, height } = spot.querySelector('span').getBoundingClientRect();
          const hit = document.elementFromPoint(left + width / 2, top + height / 2);
          return { marker: spot.hash, target: hit?.closest('.spot')?.hash };
        });
      });
      assert.ok(hits.length > 0);
      for (const { marker, target } of hits) assert.equal(target, marker, `${marker} at ${width}px`);
    }
  }
});
