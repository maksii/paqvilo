// @test-kind contract: dataset functions get the imported portal and Solution metadata that presets() gets, at startup and in data generate (mirage/docs/data-packs.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { runMirageCommand } from '../cli-command.mjs';
import { readStateFile } from '../lib/state-storage.mjs';
import { makeTemporaryDirectory, ownedClose } from '../testing/owned-fixture.mjs';

const ENTITY =
  '<Entity><Name>x_item</Name><EntityInfo><entity Name="x_item"><EntitySetName>x_items</EntitySetName><PrimaryIdAttribute>x_itemid</PrimaryIdAttribute><PrimaryNameAttribute>x_name</PrimaryNameAttribute><attributes><attribute PhysicalName="x_itemid"><Name>x_itemid</Name><Type>primarykey</Type></attribute><attribute PhysicalName="x_name"><Name>x_name</Name><Type>nvarchar</Type></attribute></attributes></entity></EntityInfo></Entity>';
const SITE = '11111111-1111-4111-8111-111111111111';

// The rows name the imported columns and the website, so they prove what the functions received.
const PACK = `const rows = ({ portal, metadata, profile, seed, counts, ...rest }) => ({
  tables: { x_item: [{ x_itemid: profile, x_name: [portal?.website?.id, ...Object.keys(metadata.schema.tables.x_item.attributes).sort()].join(' ') }] },
  provenance: { seed, counts, extra: Object.keys(rest) },
});
export default { id: 'sample', name: 'Sample', description: 'Invented', matches: () => true,
  presets: () => ({ core: { name: 'Core', description: 'Base', tables: { x_item: [] } } }),
  dataset: rows, datasets: { named: rows, legacy: ({ profile, seed, counts }) => ({ tables: { x_item: [{ x_itemid: profile, x_name: String(seed) + counts.items }] } }) } };`;

async function workspace(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-dataset-context-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const files = {
    'portal/website.yml': `adx_name: Contoso\nadx_websiteid: ${SITE}\n`,
    'portal/web-pages/home/Home.webpage.yml':
      'adx_isroot: true\nadx_name: Home\nadx_partialurl: /\nadx_title: Home\nadx_webpageid: 44444444-4444-4444-8444-444444444444\n',
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    'solution/Entities/x_item/Entity.xml': ENTITY,
    'pack.mjs': PACK,
    'paqvilo.config.yml':
      'sites:\n  contoso:\n    source: portal\n    defaultEnv: local\n    environments: { local: "http://127.0.0.1:8787" }\n    mirage: { solutionRoots: [solution], dataPacks: [./pack.mjs] }\n' +
      '  lab:\n    mirage: { runtime: { kind: dataverse-api }, solutionRoots: [solution], dataPacks: [./pack.mjs] }\n',
  };
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), text);
  }
  return dir;
}

test('a startup slice builds its rows from the imported schema, and an existing function keeps working', async (t) => {
  const dir = await workspace(t);
  const app = ownedClose(
    t,
    await createSimulator({
      sourceDir: path.join(dir, 'portal'),
      solutionRoots: [path.join(dir, 'solution')],
      dataPacks: [path.join(dir, 'pack.mjs')],
      preset: 'core',
      startupProfile: {
        name: 'team',
        datasets: ['named', { id: 'general', pack: 'sample' }, { id: 'legacy', seed: 7, counts: { items: 2 } }],
      },
      port: 0,
      watch: false,
    }),
  );
  const names = Object.fromEntries(app.store.tableRows('x_item').map((row) => [row.x_itemid, row.x_name]));
  assert.match(names.named, new RegExp(`^${SITE} .*x_itemid x_name`));
  assert.equal(names.general, names.named);
  assert.equal(names.legacy, '72');
  assert.deepEqual(app.store.state.provenance.datasetSliceDetails.named.provenance.extra, ['records']);
});

test('data generate passes the selected source, and only the Solution metadata of a standalone site', async (t) => {
  const dir = await workspace(t);
  const generate = async (args, state) => {
    let stdout = '',
      stderr = '';
    const code = await runMirageCommand(
      ['data', 'generate', '--pack', 'sample', '--profile', 'deep', '--state', state, ...args],
      { cwd: dir, stdout: { write: (text) => (stdout += text) }, stderr: { write: (text) => (stderr += text) } },
    );
    return { code, stdout, stderr };
  };
  const nameIn = async (file) => (await readStateFile(path.join(dir, file))).tables.x_item[0].x_name;
  const site = await generate(['--config', 'paqvilo.config.yml', '--site', 'contoso'], 'site.json');
  assert.equal(site.code, 0, site.stderr);
  assert.match(await nameIn('site.json'), new RegExp(`^${SITE} .*x_itemid x_name`));
  const at = (name) => path.join(dir, name);
  const source = ['--source', at('portal'), '--solution-root', at('solution'), '--pack-module', at('pack.mjs')];
  const explicit = await generate(source, 'source.json');
  assert.equal(explicit.code, 0, explicit.stderr);
  assert.equal(await nameIn('source.json'), await nameIn('site.json'));
  const standalone = await generate(['--config', 'paqvilo.config.yml', '--site', 'lab'], 'lab.json');
  assert.equal(standalone.code, 0, standalone.stderr);
  assert.match(await nameIn('lab.json'), /^ .*x_itemid x_name/);
});
