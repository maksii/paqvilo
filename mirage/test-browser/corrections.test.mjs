// @test-kind contract: /_sim/ shows the local corrections and their switch, and the reports of browser runs say which applied (mirage/docs/corrections.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { observeContext, runAcceptance } from '../acceptance-api.mjs';
import { resolveCorrections } from '../lib/corrections-settings.mjs';
import { createSimulator } from '../server.mjs';
import { correctionsSite, entry } from '../test/support/corrections-site.mjs';
import { ACCEPTANCE_HANG_GUARD_MS, sharedBrowser } from './shared-browser.mjs';

const shared = sharedBrowser({ headless: true });
// The template calls a function that no script defines, so the page has an error until it is corrected.
const call = entry({
  id: 'show-call',
  target: { webtemplate: 'Orders - Reports' },
  replace: [{ find: 'show(title);', with: 'document.title = title;' }],
});
const stale = entry({ id: 'mode', target: { sitesetting: 'Orders/Mode' }, expect: 'full', set: 'simple' });

async function runtime(t, apply) {
  const site = await correctionsSite(t);
  await site.writeCorrections([call, stale]);
  const app = await createSimulator({
    sourceDir: site.sourceDir,
    projectRoot: site.root,
    solutionRoots: [],
    corrections: { ...resolveCorrections('corrections/site.yml', site.root), ...(apply ? { apply } : {}) },
    port: 0,
    watch: false,
  });
  site.onCleanup(() => app.close());
  return { ...site, app };
}

test('Environment lists the corrections and applies another choice', async (t) => {
  const { app } = await runtime(t);
  const page = await shared.page(t);
  await page.goto(`${app.url}/_sim/#environment`);
  const panel = page.locator('[data-panel="corrections"]');
  await panel.waitFor();
  const row = panel.getByRole('row').filter({ hasText: 'show-call' });
  for (const text of ['Applied', 'Fixes a defect', call.reason, 'webtemplate Orders - Reports', 'site.yml'])
    assert.ok((await row.textContent()).includes(text), text);
  assert.match(await panel.getByRole('row').filter({ hasText: 'Orders/Mode' }).textContent(), /No longer needed/);
  await panel.locator('#corrections-apply').selectOption('none');
  await panel.getByRole('button', { name: 'Apply corrections' }).click();
  await page.getByText('Choice of corrections pinned locally.', { exact: true }).waitFor();
  assert.equal(app.state().status.corrections.apply, 'none');
  assert.match(await panel.textContent(), /Corrections \(none\): 0 applied/);
});

test('an expected error ends while its correction applies, in both kinds of browser runs', async (t) => {
  const expectedPageErrors = [
    {
      id: 'show',
      message: 'show is not defined',
      page: '/',
      sourceFile: 'Orders - Reports.webtemplate.source.html',
      evidence: 'Invented.',
      correctedBy: 'show-call',
    },
  ];
  const run = async (apply) => {
    const { app, root } = await runtime(t, apply);
    const acceptance = await runAcceptance({
      browser: shared.browser,
      localUrl: app.url,
      outputDir: path.join(root, 'out'),
      timeout: ACCEPTANCE_HANG_GUARD_MS,
      flows: [{ name: 'Home', steps: [{ action: 'navigate', path: '/' }, { action: 'settle' }] }],
      corrections: apply ?? 'all',
      expectedPageErrors,
    });
    const context = await shared.context(t);
    const observation = await observeContext(context, { origin: app.url, expectedPageErrors });
    const page = await context.newPage();
    await page.goto(app.url, { waitUntil: 'load' });
    const observed = await observation.result();
    await observation.close();
    return [acceptance, observed];
  };
  const left = [{ id: 'show', list: 'expectedPageErrors', correctedBy: 'show-call' }];
  for (const result of await run()) {
    assert.deepEqual(result.corrections, { apply: 'all', configured: 2, applied: ['show-call'] });
    assert.deepEqual(result.allowancesCorrected, left);
    assert.equal(result.passed, true, JSON.stringify(result.failures ?? result.flows));
  }
  for (const result of await run('none')) {
    assert.deepEqual(result.corrections, { apply: 'none', configured: 2, applied: [] });
    assert.equal(result.allowancesCorrected, undefined);
    assert.equal(result.passed, true, JSON.stringify(result.failures ?? result.flows));
  }
});
