// @test-kind contract: the administration page for time, its header, and pages that read the server's time (mirage/docs/time.md)
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { checkboxBesideLabel } from './readability.mjs';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { FLOW_KEY, startAdminHosts } from '../test/support/admin-hosts.mjs';

const YEAR_END = '2026-12-31T22:00:00.000Z';
const HOUR = 3_600_000;
let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

async function opened(t, url, options) {
  const context = await browser.newContext(options);
  t.after(() => context.close());
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (error) => problems.push(error.message));
  await page.goto(url);
  return { page, problems };
}
const pageTime = (page) => page.evaluate(() => [Date.now(), Number(new Date()), new Date(0).toISOString()]);

test('with pages: server a page reads the server time and follows a change without a reload', async (t) => {
  const time = { server: { at: YEAR_END, frozen: true }, pages: 'server' };
  const hosts = await startAdminHosts(t, { portal: { time }, standalone: { time, runtime: { kind: 'model-driven' } } });
  const portal = hosts[0].sim;
  const { page, problems } = await opened(t, portal.url);
  assert.deepEqual(await pageTime(page), [Date.parse(YEAR_END), Date.parse(YEAR_END), '1970-01-01T00:00:00.000Z']);
  assert.deepEqual(
    await page.evaluate(() => {
      class Later extends Date {}
      const day = new Date();
      return [
        day instanceof Date,
        day.constructor === Date,
        new Later() instanceof Later,
        typeof Date(),
        Date.UTC(1970, 0),
      ];
    }),
    [true, true, true, 'string', 0],
  );
  await page.evaluate(() => (globalThis.stays = true));
  await portal.time.shift('+1h');
  await page.waitForFunction((at) => Date.now() === at, Date.parse(YEAR_END) + HOUR);
  await portal.time.reset();
  await portal.time.set('-2h');
  await page.waitForFunction((at) => Math.abs(Date.now() - at) < 5000, Date.now() - 2 * HOUR);
  assert.equal(await page.evaluate(() => globalThis.stays), true, 'the page was not loaded again');
  assert.deepEqual(problems, []);

  const app = await opened(t, `${hosts[1].sim.url}/main.aspx`);
  assert.equal((await pageTime(app.page))[0], Date.parse(YEAR_END), 'the page of the model-driven apps');
  assert.deepEqual(app.problems, []);
});

test('without the setting a page keeps the time of the browser', async (t) => {
  const [{ sim }] = await startAdminHosts(t, { portal: { time: { server: '+1y' } } });
  const { page } = await opened(t, sim.url);
  assert.ok(Math.abs((await pageTime(page))[0] - Date.now()) < 5000);
  assert.equal(await page.evaluate(() => /pageClock/.test(document.documentElement.innerHTML)), false);
});

test('the administration page previews, sets, freezes, advances and resets the time', async (t) => {
  const situations = { 'quarter-end': { server: { at: '2026-12-31T16:00:00Z', frozen: true } } };
  for (const { name, sim } of await startAdminHosts(t, {
    portal: { time: { situations } },
    standalone: { time: { situations } },
  })) {
    const { page, problems } = await opened(t, `${sim.adminUrl}#time`);
    const outcome = page.locator('[data-time-outcome] h2');
    await page.locator('#time-set-at').fill('2026-12-31T22:00:00Z');
    assert.ok(
      await page.locator('#time-set-frozen').evaluate(checkboxBesideLabel),
      'the checkbox sits beside its single-line label',
    );
    await page.locator('#time-set-frozen').check();
    await page.locator('#time-set-form [data-time-preview]').click();
    await outcome.filter({ hasText: 'Preview: nothing changed' }).waitFor();
    assert.equal(sim.time.status().moved, false, name);
    assert.equal(await page.locator('#moved-time').isVisible(), false);
    assert.equal(await page.locator('#time-set-at').inputValue(), '2026-12-31T22:00:00Z', 'the input stays');

    await page.locator('#time-set-form [data-time-apply]').click();
    await page.locator('#moved-time', { hasText: 'Server time 2026-12-31 22:00 UTC, frozen' }).waitFor();
    assert.equal(sim.time.status().server, YEAR_END);
    await page.locator('#time-advance-by').fill('2h');
    await page.locator('#time-advance-form [data-time-apply]').click();
    await page.locator('#moved-time', { hasText: '2027-01-01 00:00' }).waitFor();
    await page.getByRole('button', { name: 'Let it run' }).click();
    await page.getByRole('button', { name: 'Freeze', exact: true }).waitFor();

    await page.locator('#time-situation-form [data-time-apply]').click();
    await page.locator('#moved-time', { hasText: '2026-12-31 16:00' }).waitFor();
    await page.locator('#time-set-at').fill('someday');
    await page.locator('#time-set-form [data-time-apply]').click();
    await page.locator('#notification', { hasText: '"someday" is not a time' }).waitFor();
    await page.getByRole('button', { name: 'Back to the settings' }).click();
    await page.locator('#moved-time').waitFor({ state: 'hidden' });
    assert.equal(sim.time.status().moved, false);
    assert.deepEqual(problems, []);
  }
});

test('the administration page previews, makes and undoes a move of record dates, and names the date of a pack', async (t) => {
  const field = (dataverseType) => ({ dataverseType });
  const mappings = {
    x_task: {
      entitySet: 'x_tasks',
      idColumn: 'x_taskid',
      nameColumn: 'x_name',
      fields: { x_name: field('nvarchar'), createdon: field('datetime') },
    },
  };
  const row = (number, createdon) => ({
    x_taskid: `11111111-1111-4111-8111-00000000000${number}`,
    x_name: `Task ${number}`,
    createdon,
  });
  const tables = { x_task: [row(1, '2026-06-01T08:00:00Z'), row(2, '2026-06-02T08:00:00Z')] };
  const pack = {
    id: 'contoso',
    name: 'Contoso',
    description: 'Invented rows',
    personas: [],
    plugins: [],
    matches: () => true,
    generators: {},
    time: { asOf: '2026-06-10' },
    presets: () => ({ tasks: { name: 'Tasks', description: 'Invented rows', mappings, tables } }),
  };
  const options = {
    packs: [pack],
    preset: 'tasks',
    presetMode: 'bootstrap',
    time: { server: { at: '2026-06-15T12:00:00Z', frozen: true } },
  };
  for (const { name, sim } of await startAdminHosts(t, { portal: options, standalone: options })) {
    const created = () => sim.store.tableRows('x_task').map(({ createdon }) => createdon);
    const seeded = ['2026-06-06T08:00:00Z', '2026-06-07T08:00:00Z'];
    assert.deepEqual(created(), seeded, name);
    const { page, problems } = await opened(t, `${sim.adminUrl}#time`);
    await page.getByText('2026-06-10, moved at each start').waitFor();
    const fill = async () => {
      await page.locator('#time-records-kind').selectOption('newest');
      await page.locator('#time-records-value').fill('5m');
      await page.locator('#time-records-table').fill('x_task');
      await page.locator('#time-records-column').fill('createdon');
    };
    await fill();
    await page.locator('#time-records-form [data-time-preview]').click();
    await page.locator('[data-time-outcome] h2', { hasText: 'Preview: nothing changed' }).waitFor();
    assert.deepEqual(created(), seeded);
    await fill();
    await page.locator('#time-records-form [data-time-apply]').click();
    const undo = page.getByRole('button', { name: 'Undo m1', exact: true });
    await undo.waitFor();
    assert.deepEqual(created(), ['2026-06-14T11:55:00Z', '2026-06-15T11:55:00Z']);
    await undo.click();
    await undo.waitFor({ state: 'detached' });
    assert.deepEqual(created(), seeded);
    assert.deepEqual(problems, []);
  }
});

// @test-kind contract: two runs at the same hour on different dates are distinguishable in the list and details
test('a clock advance of 14 days is visible on the flow runs before and after it', async (t) => {
  const [, { sim, call }] = await startAdminHosts(t, {
    standalone: { time: { server: { at: '2026-12-31T23:30:00Z', frozen: true } } },
  });
  const enable = await call('PATCH', '/api/config', {
    body: { operations: { [FLOW_KEY]: { mode: 'exported', activation: 'local-enabled' } } },
  });
  assert.equal(enable.status, 200);
  const start = async () => {
    const run = await call('POST', '/api/flow-runs', { body: { processId: FLOW_KEY.split(':')[1] } });
    assert.equal(run.status, 201);
    assert.equal(run.body.status, 'Succeeded');
    return run.body.id;
  };
  const first = await start();
  await sim.time.advance('14d');
  const second = await start();
  const { page, problems } = await opened(t, `${sim.adminUrl}#flows`, { timezoneId: 'Europe/Amsterdam' });
  const rows = page.locator('table[data-table="flow-runs"] tbody tr');
  await rows.nth(1).waitFor();
  for (const [id, day] of [
    [first, '2027-01-01'],
    [second, '2027-01-15'],
  ]) {
    const row = rows.filter({ hasText: id });
    const dateTime = `${day} 00:30:00.000`;
    assert.deepEqual(await row.locator('time').allTextContents(), [dateTime, dateTime]);
    await row.getByRole('button', { name: `Details of run ${id}` }).click();
    await page.locator('#flow-run-detail', { hasText: id }).waitFor();
    assert.deepEqual(await page.locator('dl.ui-kv time').allTextContents(), [dateTime, dateTime]);
    await page.getByRole('button', { name: 'Close run' }).click();
  }
  assert.deepEqual(problems, []);
});
