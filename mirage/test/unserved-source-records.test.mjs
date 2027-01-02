// @test-kind contract: a page or web file the import leaves out is named once, with the reason and that it is not served.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { importPortal } from '../lib/importer.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const page = (id, name, parent, extra = []) =>
  [
    `adx_webpageid: ${id}`,
    ...(name ? [`adx_name: ${name}`] : []),
    `adx_partialurl: ${id === 'home' ? '/' : id}`,
    ...(parent ? [`adx_parentpageid: ${parent}`] : []),
    ...extra,
  ].join('\n');
const webFile = (id, fields) => [`adx_webfileid: ${id}`, `adx_name: ${id}.txt`, ...fields].join('\n');

test('a page or web file that is not served names itself, its file and the reason', async (t) => {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'unserved-source-records-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const pages = {
    home: page('home', 'Home', null),
    orders: page('orders', 'Orders', 'gone'),
    lines: page('lines', 'Order lines', 'orders'),
    unnamed: page('unnamed', '', 'gone'),
    own: page('own', 'Own parent', 'own'),
    first: page('first', 'First', 'second'),
    second: page('second', 'Second', 'first'),
    below: page('below', 'Below', 'first'),
    retired: page('retired', 'Retired', 'home', ['statecode: 1']),
    archive: page('archive', 'Archive', 'retired'),
    copy: page('copy', 'Copy', 'home', ['adx_isroot: false', 'adx_rootwebpageid: lost']),
    translated: page('translated', 'Translated', 'copy'),
    // Content pages whose record does not say so (no adx_isroot).
    stray: page('stray', 'Stray', 'home', ['adx_rootwebpageid: lost']),
    variant: page('variant', 'Variant', 'home', ['adx_rootwebpageid: orders']),
  };
  const files = {
    'website.yml': 'adx_websiteid: site\nadx_name: Contoso',
    ...Object.fromEntries(Object.entries(pages).map(([id, text]) => [`web-pages/${id}.webpage.yml`, text])),
    'web-files/note.txt.webfile.yml': webFile('note', ['adx_partialurl: note.txt', 'adx_parentpageid: home']),
    'web-files/order.txt.webfile.yml': webFile('order', ['adx_partialurl: order.txt', 'adx_parentpageid: orders']),
    'web-files/order.txt': 'order',
    'web-files/lone.txt.webfile.yml': webFile('lone', ['adx_parentpageid: gone']),
    'web-files/lone.txt': 'lone',
  };
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), text);
  }
  const portal = await importPortal(dir);
  assert.deepEqual(
    portal.pages.map((item) => item.id),
    ['home'],
  );
  const hierarchy = portal.diagnostics.filter((item) => item.code === 'page-hierarchy');
  const missing = 'is not in the export; download the whole site or correct the parent page.';
  assert.deepEqual(Object.fromEntries(hierarchy.map((item) => [item.pageId, item.message])), {
    orders: `Web page 'Orders' (orders) is not served: its parent page gone ${missing}`,
    lines: `Web page 'Order lines' (lines) is not served: the page 'Orders' (orders) above it is not served: its parent page gone ${missing}`,
    unnamed: `Web page unnamed is not served: its parent page gone ${missing}`,
    own: "Web page 'Own parent' (own) is not served: it is its own parent page.",
    first:
      "Web page 'First' (first) is not served: its parent pages form a cycle ('First' (first) > 'Second' (second) > 'First' (first)).",
    second:
      "Web page 'Second' (second) is not served: its parent pages form a cycle ('Second' (second) > 'First' (first) > 'Second' (second)).",
    below:
      "Web page 'Below' (below) is not served: its parent pages form a cycle ('First' (first) > 'Second' (second) > 'First' (first)).",
    archive: "Web page 'Archive' (archive) is not served: its parent page 'Retired' (retired) is inactive.",
    translated: `Web page 'Translated' (translated) is not served: the root page of its parent page copy, lost ${missing}`,
    stray: `Web page 'Stray' (stray) is not served: its root page lost is not in the export; download the whole site or correct the root page.`,
    variant: `Web page 'Variant' (variant) is not served: its root page 'Orders' (orders) is not served: its parent page gone ${missing}`,
  });
  assert.equal(hierarchy.length, 11, 'one diagnostic for each page');
  assert.deepEqual(
    hierarchy.map((item) => path.basename(item.file)),
    hierarchy.map((item) => `${item.pageId}.webpage.yml`),
  );
  assert.deepEqual(
    portal.diagnostics
      .filter((item) => item.code === 'webfile-missing')
      .map((item) => [path.basename(item.file), item.message])
      .sort(),
    [
      [
        'lone.txt.webfile.yml',
        `Web file 'lone.txt' (lone) is not served: its parent page gone is not in the export; download the whole site or correct the parent page; it has no partial URL.`,
      ],
      [
        'note.txt.webfile.yml',
        "Web file 'note.txt' (note) is not served: its attachment file is not in the export. paqvilo mirage capture-web-files can copy it from the reference site.",
      ],
      [
        'order.txt.webfile.yml',
        `Web file 'order.txt' (order) is not served: its parent page 'Orders' (orders) is not served: its parent page gone ${missing}`,
      ],
    ],
  );
});
