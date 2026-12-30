// @test-kind contract: local Tweaks starts registered scenes, follows progress and stops the selected run without a navigation.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createSimulator } from '../mirage/server.mjs';
import { fixture, initial } from '../mirage/test/fixtures/platform-experiments.mjs';
import { tempDirSync } from '../test/fixture.mjs';
import { overlayPanel } from './helpers/overlay-panel.mjs';

test('Scenes in narrow Tweaks run independently, report progress, stop and show a safe failure', async (t) => {
  const work = tempDirSync('scene-panel-');
  const dir = path.join(work, 'portal');
  const gates = new Map();
  const scene = (name) => ({
    name,
    description: 'Update <local> records',
    async run({ progress, signal }) {
      const gate = Promise.withResolvers();
      gates.set(name, gate);
      signal.addEventListener('abort', () => gate.resolve(), { once: true });
      progress(1, 2, 'First update');
      await gate.promise;
      if (!signal.aborted) progress(2, 2, 'All done');
    },
  });
  const pack = {
    id: 'local-samples',
    name: 'Sample data',
    description: 'Synthetic scenes',
    matches: () => true,
    scenes: {
      first: scene('First task'),
      second: scene('Second task'),
      broken: {
        name: 'Broken task',
        run() {
          throw new Error('private details');
        },
      },
    },
  };
  let app;
  const { page, panel, errors } = await overlayPanel(
    t,
    { dir, cleanup: () => fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) },
    async () => {
      await fixture(dir);
      app = await createSimulator({ sourceDir: dir, initial: initial(), port: 0, watch: false, packs: [pack] });
      return app.url;
    },
    {
      allow: () => [app.adminOrigin],
      close: [() => app?.close()],
      session: { mirage: true, mirageSourceRoots: [dir], stateDir: work },
    },
  );
  await panel.ready;
  await page.setViewportSize({ width: 360, height: 720 });
  await page.goto(app.url + '/');
  const root = page.locator('#paqvilo-panel');
  await root.locator('.pill:visible, .wrap.open').first().waitFor();
  if (await root.locator('.pill').isVisible()) await root.locator('.pill').click();
  await root.locator('.tabs [data-v=tweaks]').click();
  const card = root.locator('.pp-scene');
  const choose = card.getByRole('combobox', { name: 'Scene' });
  const start = card.getByRole('button', { name: 'Start scene', disabled: false });
  const stop = card.getByRole('button', { name: 'Stop scene', disabled: false });
  const focused = (button) => button.evaluate((node) => node.getRootNode().activeElement === node);
  await card.getByText(/Update <local> records/).waitFor();
  assert.equal(await card.evaluate((node) => node.scrollWidth <= node.clientWidth), true);
  assert.equal(gates.size, 0);
  await start.press('Enter');
  const inProgress = card.locator('[role=status]').filter({ hasText: 'Running · 1 / 2 · First update' });
  await inProgress.or(card.getByRole('alert')).waitFor();
  assert.equal(await inProgress.isVisible(), true, await card.innerText());
  assert.equal(await focused(stop), true, 'starting a scene keeps focus on its action');
  assert.equal(await card.getByRole('progressbar').getAttribute('value'), '1');
  await choose.selectOption('second');
  await start.click();
  await card.getByText('Scenes · 2 active').waitFor();
  await inProgress.waitFor();
  await stop.press('Enter');
  await card.locator('[role=status]').filter({ hasText: 'Stopped' }).waitFor();
  assert.equal(await focused(start), true, 'stopping a scene keeps focus through cancellation');
  await choose.selectOption('first');
  await inProgress.waitFor();
  gates.get('First task').resolve();
  await card.locator('[role=status]').filter({ hasText: 'Completed · 2 / 2 · All done' }).waitFor();
  await choose.selectOption('broken');
  await start.click();
  await card.getByRole('alert').filter({ hasText: 'Failed' }).waitFor();
  assert.doesNotMatch(await card.innerText(), /private details/);
  assert.deepEqual(errors, []);
});
