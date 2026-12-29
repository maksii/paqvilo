// @test-kind contract: Prism navigation, catalogue actions and recovery use the bundled styles and synthetic API replies.
import assert from 'node:assert/strict';
import test from 'node:test';
import { shell } from '../test/helpers/prism-shell.mjs';

test('popular tool links focus the selected release and expose a distinct install action and test report', async (t) => {
  const page = await shell(t, { connections: [] }, 'home');
  await page.getByRole('link', { name: /Ribbon Workbench/ }).click();
  const featured = page.locator('#featured-ribbon-workbench:focus');
  await featured.waitFor();
  await featured.getByRole('link', { name: 'Test report for Ribbon Workbench' }).waitFor();
  await featured.getByRole('button', { name: 'Install Ribbon Workbench' }).click();
  const licence = page.locator('#confirm a');
  assert.ok((await licence.getAttribute('href')).startsWith('https://www.nuget.org/packages/'));
});

test('the catalogue keeps the selected repository, query and keyboard focus after installation', async (t) => {
  const tool = { name: 'Example Tool', packageId: 'Example.Tool', version: '1.2.0' };
  const calls = [];
  const refresh = Promise.withResolvers();
  const data = {
    installed: [],
    connections: [],
    respond: async (path, request) => {
      assert.equal(path, '/api/refract/rpc');
      const { method, params } = request.postDataJSON();
      if (method === 'refract/store/list') {
        if (data.installed.length) await refresh.promise;
        return {
          json: {
            result: ['One', 'Two']
              .map((repositoryName) => ({
                ...tool,
                repositoryName,
                installAction: data.installed.length ? 'none' : 'install',
              }))
              .concat(
                Array.from({ length: 48 }, (_, index) => ({
                  ...tool,
                  packageId: 'Extra.' + index,
                  name: 'Extra ' + index,
                  repositoryName: 'Two',
                  installAction: 'unavailable',
                })),
              ),
          },
        };
      }
      calls.push({ method, params });
      data.installed.push({ ...tool, repositoryName: params.repository, approved: true });
      return { json: { result: tool } };
    },
  };
  const page = await shell(t, data, 'tools');
  const search = page.getByRole('searchbox');
  await search.fill('Example');
  await search.press('Enter');
  await page.getByRole('button', { name: 'Install Example Tool Two' }).click();
  const focused = page.locator('.prism-installed-list .prism-split button:focus');
  await focused.waitFor();
  refresh.resolve();
  assert.equal(await search.inputValue(), 'Example');
  await page.getByText('Installed v1.2.0 from Two').waitFor();
  assert.equal(await page.locator('.prism-catalogue-list .prism-split').count(), 1);
  assert.ok(
    await focused.evaluate((button) => {
      const bounds = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
    }),
  );
  assert.deepEqual(calls, [
    {
      method: 'refract/plugins/install',
      params: { packageId: tool.packageId, version: tool.version, repository: 'Two', acceptLicense: false },
    },
  ]);
  await page.locator('[data-view="home"]').first().click();
  await page.locator('.prism-steps').waitFor();
  assert.deepEqual(
    await page.locator('.prism-steps li').evaluateAll((items) => items.map((item) => item.dataset.done)),
    ['false', 'true', 'false'],
  );
});

test('Prism fits a narrow window, including the connection chooser and long installed names', async (t) => {
  const page = await shell(
    t,
    { connections: [], installed: [{ packageId: 'Example.' + 'LongName'.repeat(6), version: '1.0' }] },
    'home',
  );
  await page.setViewportSize({ width: 320, height: 660 });
  for (const view of ['home', 'tools', 'settings', 'workbench', 'connections']) {
    await page.locator(`#navigation [data-view="${view}"]`).click();
    await page.locator(`body[data-view="${view}"]`).waitFor();
    if (view === 'workbench') await page.locator('#workbench-empty h2').waitFor();
    else if (view !== 'home')
      await page.getByRole('heading', { name: view[0].toUpperCase() + view.slice(1), exact: true, level: 1 }).waitFor();
    const dimensions = await page.evaluate(() => [
      document.documentElement.scrollWidth,
      document.querySelector('.sidebar').offsetHeight,
    ]);
    assert.ok(dimensions[0] <= 320 && dimensions[1] <= 80, `${view}: ${dimensions}`);
  }
  await page.getByRole('button', { name: 'New connection' }).click();
  const editor = page.locator('#editor');
  await editor.locator('.prism-source').first().waitFor();
  assert.ok(await editor.evaluate((node) => node.scrollWidth <= node.clientWidth));
});

test('a disconnect while editing brings keyboard focus to recovery and prevents interaction behind it', async (t) => {
  const page = await shell(t, { connections: [] }, 'connections');
  await page.clock.install();
  await page.reload();
  await page.getByRole('button', { name: 'New connection' }).click();
  await page.route('**/api/prism/status', (route) => route.fulfill({ status: 503, json: {} }));
  await page.clock.fastForward(10000);
  const retry = page.locator('#retry-runtime:focus');
  await retry.waitFor();
  await page.keyboard.press('Escape');
  assert.ok(await retry.isVisible());
  await retry.click();
  await page.getByText('Still disconnected').waitFor();
});

test('startup errors offer a working retry and keep unavailable navigation inactive', async (t) => {
  const page = await shell(t, { connections: [] }, 'home');
  await page.route('**/api/prism/status', (route) => route.fulfill({ status: 503, json: { message: 'Offline' } }), {
    times: 1,
  });
  await page.reload();
  await page
    .getByRole('alert')
    .getByText(/Offline/)
    .waitFor();
  assert.ok(await page.locator('#connection-chip').isDisabled());
  assert.ok(await page.locator('#navigation').evaluate((node) => node.inert));
  await page.getByRole('button', { name: 'Retry' }).click();
  await page.getByRole('heading', { name: 'Get started' }).waitFor();
});

test('manifest-only licence requests need explicit approval before a single retry', async (t) => {
  const attempts = [];
  const page = await shell(
    t,
    {
      connections: [],
      respond: (path, request) => {
        const { method, params } = request.postDataJSON();
        assert.equal(method, 'refract/plugins/install');
        attempts.push(params.acceptLicense);
        return { status: 409, json: { code: 'license_acceptance_required', message: 'A licence is required.' } };
      },
    },
    'tools',
  );
  const install = page.getByRole('button', { name: 'Install FetchXML Builder' });
  await install.click();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByText('Installation cancelled.').waitFor();
  assert.deepEqual(attempts, [false]);
  await install.click();
  await page.getByRole('button', { name: 'Accept and install' }).click();
  await page.getByText('A licence is required.').waitFor();
  assert.deepEqual(attempts, [false, false, true]);
});
