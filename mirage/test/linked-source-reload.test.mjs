// @test-kind contract: Mirage's own source reload reads a changed Solution file whatever spelling the watcher reports for its folder
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createSimulator } from '../server.mjs';
import { onlyPortalPaths } from '../lib/portal-content-reload.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { editAndSettle } from './support/content-reload-site.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

const guid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const HOME = `powerpagecomponents/${guid(2)}/powerpagecomponent.xml`;
const home = (text) =>
  `<powerpagecomponent powerpagecomponentid="${guid(2)}"><content>${JSON.stringify({ partialurl: '/', isroot: true, copy: text })}</content><name>Home</name><powerpagecomponenttype>2</powerpagecomponenttype><powerpagesiteid><powerpagesiteid>${guid(1)}</powerpagesiteid></powerpagesiteid><statecode>0</statecode></powerpagecomponent>`;
const table = (name, entitySet = `${name}s`) =>
  `<Entity><Name>${name}</Name><EntityInfo><entity Name="${name}"><EntitySetName>${entitySet}</EntitySetName><attributes><attribute PhysicalName="${name}id"><Name>${name}id</Name><LogicalName>${name}id</LogicalName><Type>primarykey</Type></attribute></attributes></entity></EntityInfo></Entity>`;
const FILES = {
  'Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  'Entities/x_item/Entity.xml': table('x_item'),
  'Controls/x_Contoso.Box/ControlManifest.xml':
    '<manifest><control namespace="Contoso" constructor="Box" version="1.0.0" control-type="standard"><property name="value" of-type="SingleLine.Text" usage="bound"/><resources><code path="bundle.js" order="1"/></resources></control></manifest>',
  'Controls/x_Contoso.Box/bundle.js': '/* first */',
  [HOME]: home('first'),
};

// The Solution folder `site` is the portal source; `real` and `link` name the folder it lies in.
async function linkedSolution(t) {
  const dir = await fs.realpath(await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-linked-source-')));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const real = path.join(dir, 'real'),
    link = path.join(dir, 'link');
  for (const [name, text] of Object.entries(FILES)) {
    await fs.mkdir(path.dirname(path.join(real, 'site', name)), { recursive: true });
    await fs.writeFile(path.join(real, 'site', name), text);
  }
  await fs.symlink(real, link, 'junction');
  return { real, link };
}

for (const spelling of ['real', 'link'])
  for (const root of ['site', '.'])
    test(
      `Solution edits are applied when the portal is a Solution below ${root === '.' ? 'its' : 'the same'} root (${spelling} path)`,
      { timeout: SCENARIO_HANG_GUARD_MS },
      async (t) => {
        const folders = await linkedSolution(t);
        const site = path.join(folders[spelling], 'site');
        let watcher;
        const app = await createSimulator({
          sourceDir: site,
          solutionRoots: [path.join(folders[spelling], root)],
          port: 0,
          // The watcher reports a file below the folder it was given.
          sourceWatcher: () => {
            watcher = Object.assign(new EventEmitter(), { close: async () => {} });
            queueMicrotask(() => watcher.emit('ready'));
            return watcher;
          },
        });
        ownedFixture(t).add(() => app.close());
        const change = (event, name, text) =>
          editAndSettle(app, async () => {
            const file = path.join(site, name);
            await fs.mkdir(path.dirname(file), { recursive: true });
            await (text === undefined ? fs.rm(file) : fs.writeFile(file, text));
            watcher.emit('all', event, file);
          });
        const added = 'Entities/x_added/Entity.xml';
        assert.equal((await change('add', added, table('x_added'))).scope, 'full');
        assert.equal(app.store.state.mappings.x_added.entitySet, 'x_addeds');
        assert.equal((await change('change', added, table('x_added', 'x_addedset'))).scope, 'full');
        assert.equal(app.store.state.mappings.x_added.entitySet, 'x_addedset');
        assert.equal((await change('unlink', added)).scope, 'full');
        const bundle = 'Controls/x_Contoso.Box/bundle.js';
        assert.equal((await change('change', bundle, '/* second */')).scope, 'code-components');
        // A page component is a file of the Solution as well.
        assert.equal((await change('change', HOME, home('second'))).scope, 'full');
        assert.equal(app.portal.pages[0].html, 'second');
      },
    );

test('a changed path counts as portal content only when no spelling of it lies in another source', async (t) => {
  const { real, link } = await linkedSolution(t);
  const only = (file, sourceDir, otherSources) => onlyPortalPaths([file], { sourceDir, otherSources });
  const page = ['site', 'web-pages', 'Home.webpage.yml'];
  for (const given of [real, link])
    for (const reported of [real, link]) {
      assert.equal(only(path.join(reported, ...page), given, []), true);
      assert.equal(only(path.join(reported, ...page), given, [path.join(given, 'site')]), false);
      assert.equal(only(path.join(reported, 'gone', 'x.yml'), given, [path.join(given, 'gone')]), false);
      assert.equal(only(path.join(reported, 'site-2', 'x.yml'), given, [path.join(given, 'site')]), true);
    }
});
