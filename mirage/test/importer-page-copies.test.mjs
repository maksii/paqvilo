// @test-kind contract: how Mirage's import assigns language content pages, and how much work that is, is Mirage's own
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { importPortal } from '../lib/importer.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const guid = (group, n) => `0000000${group}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const LANGUAGES = [guid(3, 1), guid(3, 2)];

/** A portal of `count` root pages with a content page in each language, all in one file. */
async function portal(t, count) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-page-copies-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const rows = [];
  for (let n = 0; n < count; n++) {
    rows.push(
      `- adx_webpageid: ${guid(1, n)}\n  adx_name: Page ${n}\n  adx_partialurl: page-${n}\n  adx_isroot: true\n`,
    );
    LANGUAGES.forEach((language, index) =>
      rows.push(
        `- adx_webpageid: ${guid(4 + index, n)}\n  adx_name: Page ${n}\n  adx_partialurl: page-${n}\n  adx_isroot: false\n  adx_rootwebpageid: ${guid(1, n).toUpperCase()}\n  adx_webpagelanguageid: ${language}\n  adx_copy: text ${n}-${index}\n`,
      ),
    );
  }
  await fs.writeFile(path.join(dir, 'website.yml'), `adx_websiteid: ${guid(2, 1)}\nadx_name: Contoso\n`);
  await fs.writeFile(path.join(dir, 'webpage.yml'), rows.join(''));
  return dir;
}

test('each root page keeps its own content pages, and the work grows with the number of pages', async (t) => {
  // Every id that is compared is lower-cased, so the calls count the comparisons without a clock.
  const lower = String.prototype.toLowerCase;
  const measure = async (count) => {
    const sourceDir = await portal(t, count);
    let calls = 0;
    const counting = t.mock.method(String.prototype, 'toLowerCase', function () {
      calls++;
      return lower.call(this);
    });
    const imported = await importPortal(sourceDir);
    counting.mock.restore();
    assert.equal(imported.pages.length, count);
    for (const [n, page] of imported.pages.entries()) {
      assert.equal(page.html, `text ${n}-0`);
      assert.deepEqual(
        Object.entries(page.translations).map(([language, translation]) => [language, translation.html]),
        LANGUAGES.map((language, index) => [language, `text ${n}-${index}`]),
      );
    }
    return calls;
  };
  const small = await measure(40);
  const large = await measure(160);
  assert.ok(large < small * 6, `4 times the pages (${small} calls) took ${(large / small).toFixed(1)} times the work`);
});
