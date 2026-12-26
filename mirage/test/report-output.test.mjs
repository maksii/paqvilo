// @test-kind security: a report cannot be written into, or through a link over, a source or configuration file.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertReportOutput } from '../acceptance-api.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const OUTSIDE = { message: 'Report output must be outside portal and solution sources' };
const REPLACES = { message: 'Report output must not replace a configuration or source file' };

async function sources(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-report-output-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'portal');
  await fs.mkdir(path.join(root, 'web-pages'), { recursive: true });
  const page = path.join(root, 'web-pages', 'Home.webpage.yml');
  await fs.writeFile(page, 'adx_name: Home');
  const config = path.join(directory, 'sample.config.yml');
  await fs.writeFile(config, 'sites: {}');
  return { directory, root, page, config, options: { sourceRoots: [root], inputFiles: [config] } };
}

test('a report folder or file inside the sources is refused, whether or not it exists', async (t) => {
  const { directory, root, page, config, options } = await sources(t);
  for (const output of [root, page, path.join(root, 'web-pages'), path.join(root, 'new', 'report')])
    await assert.rejects(assertReportOutput(output, options), OUTSIDE);
  await assert.rejects(assertReportOutput(config, options), REPLACES);
  await assertReportOutput(path.join(directory, 'evidence', 'report'), options);
  await assertReportOutput(path.join(directory, 'portal-evidence'), options);
});

test('a path that leads into the sources through a link is refused', async (t) => {
  const { directory, root, options } = await sources(t);
  const linked = path.join(directory, 'linked');
  // A junction needs no privilege on Windows; other systems ignore the type.
  await fs.symlink(root, linked, 'junction');
  await assert.rejects(assertReportOutput(linked, options), OUTSIDE);
  await assert.rejects(assertReportOutput(path.join(linked, 'new', 'report.json'), options), OUTSIDE);
});

test('a hard link to a source file is refused, and an existing report folder is accepted', async (t) => {
  const { directory, page, options } = await sources(t);
  const alias = path.join(directory, 'report.json');
  await fs.link(page, alias);
  await assert.rejects(assertReportOutput(alias, options), REPLACES);
  const evidence = path.join(directory, 'evidence');
  await fs.mkdir(path.join(evidence, 'screenshots'), { recursive: true });
  await assertReportOutput(evidence, options);
});

test('a misspelt option is refused instead of leaving the sources unprotected', async (t) => {
  const { root } = await sources(t);
  await assert.rejects(assertReportOutput(path.join(root, 'report.json'), { sourceRoot: [root] }), {
    name: 'TypeError',
    message: /did you mean 'sourceRoots'/,
  });
  await assert.rejects(assertReportOutput(), { name: 'TypeError', message: /assertReportOutput\(file, options\)/ });
});
