// @test-kind contract: a refused preview action of /_setup/ stays readable after the next status readings
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { startSetupServer } from '../lense/setup/server.mjs';
import { browserLaunchOptions } from '../mirage/lib/browser-launch.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('a refused start keeps its reason after the page has read the preview status again', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-setup-refusal-'));
  const owner = ownedFixture(t);
  owner.remove(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  await fs.cp(path.join(root, 'examples/project/portal'), path.join(directory, 'site'), { recursive: true });
  await fs.writeFile(
    path.join(directory, 'paqvilo.config.yml'),
    'sites:\n  a:\n    source: site\n    environments:\n      local: http://127.0.0.1:8787\n    mirage:\n      port: 0\n',
  );
  // The lock of an operation that is just beginning: every start is refused while it is there.
  await fs.mkdir(path.join(directory, '.paqvilo', 'setup'), { recursive: true });
  await fs.writeFile(path.join(directory, '.paqvilo', 'setup', 'preview-operation.json.lock'), '');
  const server = await startSetupServer({ directory, processEnv: {} });
  owner.add(() => server.close());
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  owner.add(() => browser.close());
  const page = await browser.newPage();
  await page.goto(server.url);
  const run = page.locator('#quick-run');
  await run.getByRole('button', { name: 'Start preview' }).click();
  const reason = run.getByRole('alert').filter({ hasText: 'Another preview operation is beginning.' });
  await reason.waitFor();
  // Two readings later the page has painted the first of them.
  for (let reading = 0; reading < 2; reading++)
    await page.waitForResponse(
      (response) => response.url().endsWith('/_setup/api/preview') && response.request().method() === 'GET',
    );
  assert.equal(await reason.count(), 1);
});
