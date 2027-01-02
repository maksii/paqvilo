// @test-kind contract: the documented page coverage of a running portal (docs/public-api.md), on an invented export
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { coverageBetween } from '../lib/page-coverage.mjs';
import { connectRuntime } from '../testing.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const guid = (number) => `20000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const TEMPLATES = { Main: "<main>{% include 'Part' %}</main>", Part: 'part', Empty: '', Unused: 'never' };

async function start(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-page-coverage-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const write = async (name, text) => {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
  };
  await write('website.yml', `adx_websiteid: ${guid(1000)}\nadx_name: Orders\n`);
  let number = 70;
  for (const [name, source] of Object.entries(TEMPLATES)) {
    await write(
      `web-templates/${name}/${name}.webtemplate.yml`,
      `adx_webtemplateid: ${guid(number)}\nadx_name: ${name}\n`,
    );
    await write(
      `web-templates/${name}/${name}.webtemplate.source.html`,
      name === 'Main' ? `${source}{% include 'Empty' %}` : source,
    );
    number++;
  }
  await write(
    'page-templates/Main.pagetemplate.yml',
    `adx_pagetemplateid: ${guid(60)}\nadx_name: Main\nadx_usewebsiteheaderandfooter: false\nadx_webtemplateid: ${guid(70)}\n`,
  );
  for (const [index, name] of ['Home', 'Orders', 'Closed'].entries()) {
    const place = index ? `adx_partialurl: ${name.toLowerCase()}\nadx_parentpageid: ${guid(1)}` : 'adx_partialurl: /';
    await write(
      `web-pages/${name}/${name}.webpage.yml`,
      `adx_webpageid: ${guid(index + 1)}\nadx_name: ${name}\n${place}\nadx_pagetemplateid: ${guid(60)}\n`,
    );
  }
  const simulator = await createSimulator({ sourceDir: root, watch: false, port: 0 });
  ownedFixture(t).add(() => simulator.close());
  return simulator;
}
const opened = ({ pages }) => Object.fromEntries(pages.items.map((row) => [row.name, row.opened]));

test('answered pages and the templates they rendered are counted, whoever asked and whatever the address spelling', async (t) => {
  const simulator = await start(t);
  const before = simulator.pageCoverage();
  assert.deepEqual([before.pages.total, before.pages.opened, before.templates.rendered], [3, 0, 0]);
  for (const address of ['/orders/', '/Orders/', '/']) {
    const response = await fetch(simulator.url + address);
    assert.equal(response.status, 200);
    await response.text();
  }
  // Neither a HEAD request nor a missing address opens a page.
  await fetch(`${simulator.url}/closed/`, { method: 'HEAD' });
  await (await fetch(`${simulator.url}/no-such-page/`)).text();

  const after = simulator.pageCoverage();
  assert.deepEqual(opened(after), { Home: 1, Orders: 2, Closed: 0 });
  assert.equal(after.pages.opened, 2);
  assert.deepEqual(
    Object.fromEntries(after.templates.items.map((row) => [row.name, row.rendered])),
    { Main: 3, Part: 3, Empty: 3, Unused: 0 },
    'an included template counts, also when it writes nothing',
  );
  assert.deepEqual(
    after.pages.items.find((row) => row.name === 'Closed'),
    {
      id: guid(3),
      name: 'Closed',
      url: '/closed/',
      published: true,
      opened: 0,
    },
  );
  const client = await connectRuntime({ origin: simulator.url });
  assert.deepEqual(await client.pageCoverage(), after);
  assert.deepEqual(coverageBetween(before, after), {
    pages: { total: 3, opened: 2, notOpened: [{ name: 'Closed', url: '/closed/', published: true }] },
    templates: { total: 4, rendered: 3, notRendered: ['Unused'] },
  });
  assert.equal(coverageBetween(after, after).pages.opened, 0, 'what an earlier run opened does not count');
});
