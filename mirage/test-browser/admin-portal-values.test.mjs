// @test-kind contract: the Mirage admin tables preserve full portal values and keyboard position across user actions.
import assert from 'node:assert/strict';
import test from 'node:test';
import { loopbackServer, serveAdminFile, sharedAdminBrowser, workspaceSettled } from './shared-browser.mjs';

const adminPage = sharedAdminBrowser();
const prefix = 'x'.repeat(159) + '🪄';
const source = 'y'.repeat(297) + '&';
const markup = '\n<em>literal</em> "quoted" & ' + 'z'.repeat(1200);
const rows = ['Zulu', 'Alpha'].map((name) => ({
  id: name,
  name,
  value: prefix + name + markup,
  sourceValue: source + name + markup,
  overridden: true,
}));
const focused = (locator) => locator.evaluate((node) => document.activeElement === node);

async function workspace(t, view, width, values, rulesReady, portalRoles = []) {
  const writes = [];
  const errors = [];
  const { origin } = await loopbackServer(t, async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method !== 'GET') writes.push(req.method);
    if (!url.pathname.startsWith('/__sim/api/')) return serveAdminFile(res, url);
    let body = {};
    if (url.pathname.endsWith('/portal-access-rules')) {
      await rulesReady;
      body = [];
    }
    if (url.pathname.endsWith('/state'))
      body = {
        config: { portalSettings: values, portalSnippets: values, portalRoles },
        data: {},
        status: { pages: [], scenarios: [] },
      };
    if (url.pathname.endsWith('/status')) body = { routes: ['/state', '/status', '/page-resources'] };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  const page = await adminPage(t, origin, { viewport: { width, height: 740 }, hasTouch: width <= 360 });
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(origin + '/__sim/#' + view);
  const key = view === 'portal' ? 'portal-settings' : 'portal-snippets';
  const table = page.locator(`[data-data-table="${key}"]`);
  await table.waitFor();
  if (!rulesReady) await workspaceSettled(page);
  t.after(() => {
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
  });
  return { page, table, key };
}

for (const [view, width] of [
  ['portal', 360],
  ['overrides', 1440],
]) {
  test(`${view} previews whole characters and opens complete read-only values at ${width}px`, async (t) => {
    const { page, table } = await workspace(t, view, width, [
      ...rows,
      { id: 'empty', name: 'Empty', value: '', sourceValue: null, overridden: true },
      { id: 'gone', name: 'Removed', value: null, sourceValue: '&'.repeat(66), overridden: true, deleted: true },
    ]);
    const cells = table.locator('tbody tr').first().locator('td');
    assert.equal(await cells.nth(1).textContent(), 'x'.repeat(159) + '…');
    assert.equal(await cells.nth(2).textContent(), source + 'Zu…');
    const empty = table.locator('tbody tr').nth(2);
    assert.match(await empty.innerText(), /Empty string/);
    assert.match(await empty.innerText(), /Not in source/);
    const deleted = table.locator('tbody tr').last();
    assert.match(await deleted.innerText(), /Removed locally/);
    assert.equal(await deleted.locator('td').nth(2).textContent(), '&'.repeat(66));
    const read = table.getByRole('button', { name: 'View values for Zulu' });
    assert.equal(await read.count(), 1);
    await read.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Zulu' });
    assert.equal(await dialog.count(), 1);
    const content = dialog.locator('pre');
    assert.deepEqual(await content.allTextContents(), [rows[0].value, rows[0].sourceValue]);
    assert.equal(await dialog.locator('em, input, textarea').count(), 0);
    assert.equal(
      await dialog.evaluate(
        (node) => node.scrollWidth <= node.clientWidth && node.getBoundingClientRect().right <= innerWidth,
      ),
      true,
    );
    assert.equal(
      await content.evaluateAll((nodes) => nodes.every((node) => node.scrollWidth <= node.clientWidth)),
      true,
    );
    await page.keyboard.press('Tab');
    assert.equal(await focused(content.first()), true);
    await page.keyboard.press('Tab');
    assert.equal(await focused(content.last()), true);
    await page.keyboard.press('Escape');
    assert.equal(await focused(read), true);
    await read.press('Space');
    await dialog.getByRole('button', { name: 'Close' }).press('Enter');
    assert.equal(await focused(read), true);
  });

  test(`${view} sorts and filters hidden tails, then returns focus to Filters`, async (t) => {
    const { page, table, key } = await workspace(t, view, width, rows);
    const names = () => table.locator('tbody tr td:first-child').allTextContents();
    const toggle = table.locator('[data-filter-toggle]');
    for (const field of ['value', 'sourceValue']) {
      const header = table.locator(`[data-sort-key="${field}"]`);
      await header.press('Enter');
      assert.deepEqual(await names(), ['Alpha', 'Zulu']);
      await header.press('Enter');
      assert.deepEqual(await names(), ['Zulu', 'Alpha']);
      await toggle.press('Enter');
      const form = page.locator(`[data-table-filters="${key}"]`);
      await form.locator(`[name="${field}"]`).fill('Alpha');
      await form.getByRole('button', { name: 'Apply filters' }).press('Enter');
      assert.deepEqual(await names(), ['Alpha']);
      assert.equal(await focused(toggle), true);
      await table.locator('[data-table-unfilter]').press('Enter');
      assert.equal(await focused(toggle), true);
      assert.deepEqual(await names(), ['Zulu', 'Alpha']);
    }
  });

  test(`${view} keeps keyboard focus across page boundaries and page size changes`, async (t) => {
    const values = Array.from({ length: 21 }, (_, i) => ({
      id: String(i),
      name: 'Row ' + i,
      value: 'Text',
      sourceValue: 'Text',
    }));
    const { table } = await workspace(t, view, width, values);
    const next = table.locator('[data-table-page][data-delta="1"]');
    const previous = table.locator('[data-table-page][data-delta="-1"]');
    const size = table.locator('[data-table-size]');
    await next.press('Enter');
    assert.equal(await focused(next), true);
    await next.press('Enter');
    assert.equal(await table.locator('tbody tr').count(), 1);
    assert.equal(await focused(previous), true);
    assert.equal(
      await previous.evaluate((node) => {
        const box = node.getBoundingClientRect();
        return box.top >= 0 && box.bottom <= innerHeight;
      }),
      true,
    );
    await previous.press('Enter');
    await previous.press('Enter');
    assert.equal(await focused(next), true);
    // macOS opens the native menu on ArrowDown. Type the leading digit to change size by keyboard.
    await size.press(process.platform === 'darwin' ? '2' : 'ArrowDown');
    assert.equal(await size.inputValue(), '20');
    assert.equal(await focused(size), true);
  });
}

test('a search finds the last setting by its hidden suffix and web role values remain readable', async (t) => {
  const values = Array.from({ length: 5000 }, (_, id) => ({
    id: 'k' + id,
    name: 'Setting ' + id,
    value: 'p'.repeat(180) + 'only-' + id + '-target',
    sourceValue: 'original-' + id,
  }));
  const role = {
    id: 'r',
    name: 'Site <visitor>',
    value: { anonymousUsersRole: true },
    sourceValue: { anonymousUsersRole: false },
  };
  const { page, table } = await workspace(t, 'portal', 320, values, undefined, [role]);
  const search = table.locator('[data-table-search]');
  assert.equal(await search.getAttribute('aria-label'), 'Search site settings');
  assert.equal(await table.getByRole('group', { name: 'Pages of site settings' }).count(), 1);
  assert.equal(await page.getByRole('group', { name: 'Pages of web roles' }).count(), 1);
  await search.fill('only-4999-target');
  await table.getByRole('button', { name: 'View values for Setting 4999', exact: true }).waitFor();
  assert.equal(await table.locator('tbody tr').count(), 1);
  assert.ok(await focused(search));
  const view = page.getByRole('button', { name: 'View values for Site <visitor>', exact: true });
  await view.press('Enter');
  const dialog = page.getByRole('dialog', { name: role.name });
  assert.deepEqual(await dialog.locator('pre').allTextContents(), [
    JSON.stringify(role.value),
    JSON.stringify(role.sourceValue),
  ]);
  await page.keyboard.press('Escape');
  assert.ok(await focused(view));
});

test('portal search accepts typed phrases and matches the labels people see', async (t) => {
  const { page, table } = await workspace(t, 'portal', 1280, [
    { name: 'Site heading', id: 'title', value: 'Alpha', sourceValue: 'Alpha' },
    { name: 'Site name', id: 'name', value: 'Beta', sourceValue: 'Alpha', overridden: true },
  ]);
  const input = table.locator('[data-table-search]');
  await input.focus();
  await page.keyboard.type('Site heading');
  assert.equal(await input.inputValue(), 'Site heading');
  const names = table.locator('tbody tr td:first-child');
  assert.deepEqual(await names.allTextContents(), ['Site heading']);
  await input.fill('Local override');
  assert.deepEqual(await names.allTextContents(), ['Site name']);
});

test('touch inspection distinguishes whitespace, empty and absent values from literal status text', async (t) => {
  const { page, table } = await workspace(t, 'portal', 320, [
    { id: 'a', name: 'Space', value: ' \t\n', sourceValue: 'Empty string' },
    { id: 'b', name: 'New', value: '', sourceValue: null, overridden: true },
    { id: 'c', name: 'Gone', value: null, deleted: true, sourceValue: 'Removed locally', overridden: true },
  ]);
  const read = table.locator('[data-portal-read]');
  const dialog = page.getByRole('dialog');
  assert.match(await table.locator('tbody tr').first().innerText(), /Whitespace only/);
  await read.first().tap();
  assert.deepEqual(await dialog.locator('.badge').allTextContents(), ['Whitespace only']);
  assert.deepEqual(await dialog.locator('pre').allTextContents(), [' \t\n', 'Empty string']);
  await dialog.getByRole('button', { name: 'Close' }).tap();
  await read.nth(1).tap();
  assert.deepEqual(await dialog.locator('.badge').allTextContents(), ['Empty string', 'Not in source']);
  assert.equal(await dialog.locator('pre').count(), 0);
  await dialog.getByRole('button', { name: 'Close' }).tap();
  await read.last().tap();
  assert.deepEqual(await dialog.locator('.badge').allTextContents(), ['Removed locally']);
  assert.deepEqual(await dialog.locator('pre').allTextContents(), ['Removed locally']);
});

test('a focused row action survives a late access-rule response before activation', async (t) => {
  const gate = Promise.withResolvers();
  const { page, table } = await workspace(t, 'portal', 320, rows, gate.promise);
  const view = table.getByRole('button', { name: 'View values for Zulu' });
  try {
    await view.focus();
  } finally {
    gate.resolve();
  }
  await workspaceSettled(page);
  assert.ok(await focused(view));
  await page.keyboard.press('Enter');
  assert.equal(await page.getByRole('dialog', { name: 'Zulu' }).count(), 1);
});

test('View survives a late access-rule response and closes when leaving the portal', async (t) => {
  const gate = Promise.withResolvers();
  const { page, table } = await workspace(t, 'portal', 768, rows, gate.promise);
  const read = table.getByRole('button', { name: 'View values for Zulu' });
  const dialog = page.getByRole('dialog', { name: 'Zulu' });
  try {
    assert.equal(await page.locator('#content').getAttribute('aria-busy'), 'true');
    await read.press('Enter');
    assert.equal(await dialog.count(), 1);
  } finally {
    gate.resolve();
  }
  await workspaceSettled(page);
  assert.equal(await dialog.count(), 1);
  assert.equal(await focused(dialog.getByRole('button', { name: 'Close' })), true);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement.dataset.portalRead === 'portalSettings');
  assert.equal(await focused(read), true);
  await read.press('Enter');
  await page.evaluate(() => {
    location.hash = 'overrides';
  });
  await page.locator('#configuration-presets-panel').waitFor();
  assert.equal(await dialog.count(), 0);
});

test('The row name and all actions stay reachable beside a Boolean toggle', async (t) => {
  const flag = { id: 'Flag', name: 'Flag', value: 'True', sourceValue: 'False', overridden: true };
  const { page, table } = await workspace(t, 'portal', 320, [...rows, flag]);
  const edit = table.locator('[data-edit]').nth(1);
  await edit.focus();
  await page.keyboard.press('ArrowDown');
  assert.equal(await focused(table.locator('[data-edit]').last()), true);
  for (const width of [320, 768, 1440]) {
    await page.setViewportSize({ width, height: 740 });
    assert.equal(
      await table.evaluate((node) => {
        const frame = node.querySelector('.ui-table-wrap');
        frame.scrollLeft = 0;
        const outer = frame.getBoundingClientRect();
        const first = node.querySelector('tbody tr');
        const label = first.cells[0].getBoundingClientRect();
        const actions = first.cells[4].getBoundingClientRect();
        const values = [first.cells[1], first.cells[2]];
        return (
          label.right <= actions.left + 1 &&
          actions.right <= outer.right &&
          (innerWidth > 1024 ||
            (frame.scrollWidth <= frame.clientWidth &&
              values.every((cell) => cell.getBoundingClientRect().top >= actions.bottom - 1) &&
              getComputedStyle(values[0], '::before').content.includes('Effective value') &&
              getComputedStyle(values[1], '::before').content.includes('Source value'))) &&
          document.documentElement.scrollWidth <= innerWidth
        );
      }),
      true,
      String(width),
    );
    for (const control of await table.locator('th button').all()) {
      await control.focus();
      assert.equal(
        await control.evaluate((node) => {
          const frame = node.closest('.ui-table-wrap').getBoundingClientRect();
          const box = node.getBoundingClientRect();
          return box.left >= frame.left && box.right <= frame.right;
        }),
        true,
        width + 'px ' + (await control.innerText()),
      );
    }
  }
});
