// @test-kind contract: the runtime loads the HTML sanitizer, the PNG codec, the file watcher, the standard tables, the YAML library, the TDS endpoint, Node's fetch and name lookup with their first use, and one copy of the YAML library and of the HTML parser.
// Every process that starts a runtime pays for each module the import loads. These packages serve single features, so
// they load when the feature runs; the results are those of the packages called directly.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire, registerHooks } from 'node:module';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const require = createRequire(import.meta.url);

/**
 * The packages (`<folder of node_modules>/<name>`) a process loads from now on, whether imported or required, and with
 * `copies.module(name)` whether it loaded the module `name` of this package.
 */
function trackPackages(t) {
  const loaded = new Set();
  const modules = new Set();
  const hooks = registerHooks({
    load(url, context, next) {
      const at = url.lastIndexOf('/node_modules/');
      if (at !== -1) loaded.add(url.slice(0, at) + '/node_modules/' + url.slice(at + 14).split('/')[0]);
      else modules.add(url);
      return next(url, context);
    },
  });
  t.after(() => hooks.deregister());
  const copies = (name) => [...loaded].filter((entry) => entry.endsWith('/node_modules/' + name));
  copies.module = (name) => modules.has(new URL(name, new URL('../', import.meta.url)).href);
  return copies;
}

// Node's fetch implementation and its name lookup, as the process lists the builtin modules it has loaded.
const builtinLoaded = (name) => process.moduleLoadList.includes('NativeModule ' + name);

test('the runtime import leaves single-feature packages unloaded until the feature runs', async (t) => {
  const copies = trackPackages(t);
  const standardReads = t.mock.method(syncFs, 'readFileSync').mock;
  const standardRead = () =>
    standardReads.calls.filter(({ arguments: [file] }) => String(file).endsWith('dataverse-standard-tables.json'))
      .length;
  // What this process has before the import: the assertions after it are about the import alone.
  assert.equal(builtinLoaded('internal/deps/undici/undici'), false, 'the test runner itself loads no fetch');
  assert.equal(builtinLoaded('dns'), false, 'the test runner itself loads no name lookup');
  const collators = t.mock.method(Intl, 'Collator').mock;
  // The awaited reads that the module of the setup workspace's store starts while it is evaluated.
  const storeReads = [];
  const readFile = fs.readFile;
  const reads = t.mock.method(fs, 'readFile', function (...args) {
    if (new Error().stack.includes('/lense/setup/store.mjs')) storeReads.push(String(args[0]));
    return readFile.apply(this, args);
  }).mock;
  await import('../server.mjs');
  // node:http read as an ES module loads fetch (lib/node-builtins.mjs); node:dns is the default of an injectable lookup.
  assert.equal(builtinLoaded('http'), true);
  assert.equal(builtinLoaded('internal/deps/undici/undici'), false, 'fetch is loaded by the import');
  assert.equal(builtinLoaded('dns'), false, 'the name lookup is loaded by the import');
  // The first collator of a process costs some milliseconds; the modules that sort build theirs with the first sort.
  assert.equal(collators.callCount(), 0, 'a collator is built by the import');
  collators.restore();
  // The setup workspace reads the package manifest without an awaited read at the top level of its module.
  assert.equal(copies.module('../lense/setup/store.mjs'), true);
  assert.deepEqual(storeReads, []);
  reads.restore();
  assert.equal(copies.module('server.mjs'), true, 'a loaded module is seen by this test');
  assert.equal(copies.module('lib/dataverse-tds.mjs'), false, 'the TDS endpoint is loaded by the import');
  assert.equal(standardRead(), 0, 'the standard tables are read and frozen with the first request that needs them');
  const { standardTableDef } = await import('../lib/dataverse-standard.mjs');
  const view = standardTableDef('activitypointer');
  assert.equal(standardRead(), 1);
  assert.ok(Object.isFrozen(view.attributes) && Object.isFrozen(view.attributes.activityid));
  assert.equal(view.primaryIdAttribute, 'activityid');
  assert.equal(standardTableDef('activitypointer'), view);
  assert.equal(standardRead(), 1);
  // sanitize-html with its parser and postcss, the PNG codec and chokidar with its directory reader.
  for (const name of ['sanitize-html', 'htmlparser2', 'postcss', 'pngjs', 'chokidar', 'readdirp'])
    assert.deepEqual(copies(name), [], `${name} is loaded by the import`);
  // The YAML library loads with the first document that is parsed or written (lense/yaml-lazy.mjs): none by the import,
  // and then one copy for mirage/lib, the toolkit and the modules that import the library statically.
  assert.deepEqual(copies('yaml'), [], 'the YAML library is loaded by the import');
  const { yamlComponentFile } = await import('../lib/solution-yaml.mjs');
  assert.equal(yamlComponentFile('role.yml', 'Role:\n  name: Invented').name, 'Role');
  assert.equal(copies('yaml').length, 1, 'a document read by mirage/lib loads the library');
  const { default: lazyYaml } = await import('../../lense/yaml-lazy.mjs');
  const staticYaml = await import('../../test/helpers/yaml.mjs');
  assert.deepEqual(lazyYaml.parse('a: [1, 2]'), { a: [1, 2] });
  assert.equal(lazyYaml.Document, staticYaml.Document, 'the lazy members are the values of the library');
  assert.ok(lazyYaml.parseDocument('a: 1').contents instanceof staticYaml.YAMLMap);
  assert.equal(copies('yaml').length, 1, 'the toolkit and mirage/lib share one YAML library');
  // lense/ reads HTML with the parser that mirage/lib loads (lib/parse5.mjs).
  assert.equal(copies('parse5').length, 1, 'the runtime loads one HTML parser');
  for (const name of ['analysis/content-rules', 'element-provenance', 'response-alignment'])
    await import(`../../lense/${name}.mjs`);
  assert.equal(copies('parse5').length, 1, 'the toolkit and mirage/lib share one HTML parser');

  const sanitize = require('sanitize-html');
  assert.equal(copies('sanitize-html').length, 1, 'a required package is seen by this test');
  const { renderFormLabel } = await import('../lib/form-labels.mjs');
  const { sanitizeNoteHtml, sanitizeActivityHtml, richTextIsEmpty } = await import('../lib/portal-timeline.mjs');
  const { createFilters } = await import('../lib/liquid-filters.mjs');
  const markup =
    '<p onclick="x()">Note <a href="https://example.test/a">link</a> <img src="data:image/png;base64,AA==" alt="i">' +
    '<script>alert(1)</script><strong class="c" style="color: red">bold</strong></p>';
  assert.equal(
    renderFormLabel(markup),
    sanitize(markup, {
      allowedTags: ['span', 'strong', 'em', 'b', 'i', 'br', 'small', 'p', 'div', 'h2', 'h3', 'h4', 'h5', 'h6', 'a'],
      allowedAttributes: { '*': ['class', 'id', 'title', 'role', 'aria-label', 'aria-hidden'], a: ['href', 'rel'] },
      allowedSchemes: ['http', 'https', 'mailto', 'tel'],
    }),
  );
  assert.equal(
    renderFormLabel(markup),
    '<p>Note <a href="https://example.test/a">link</a> <strong class="c">bold</strong></p>',
  );
  assert.equal(
    sanitizeNoteHtml(markup),
    '<p>Note <a href="https://example.test/a" rel="noopener noreferrer">link</a> <img src="data:image/png;base64,AA==" alt="i" /><strong>bold</strong></p>',
  );
  assert.equal(
    sanitizeActivityHtml(markup),
    '<p>Note <a href="https://example.test/a" rel="noopener noreferrer">link</a> <strong>bold</strong></p>',
  );
  assert.equal(richTextIsEmpty('<p>&nbsp;<br></p>'), true);
  assert.equal(richTextIsEmpty(markup), false);
  assert.equal(
    createFilters().html_safe_escape(markup),
    '<p>Note <a href="https://example.test/a">link</a> <img alt="i" /><strong class="c" style="color:red">bold</strong></p>',
  );

  const { PNG } = require('pngjs');
  const { pngThumbnail } = await import('../lib/portal-png.mjs');
  const image = new PNG({ width: 200, height: 160 });
  for (let offset = 0; offset < image.data.length; offset += 4) image.data.set([40, 90, 200, 255], offset);
  const thumbnail = PNG.sync.read(pngThumbnail(PNG.sync.write(image)));
  assert.deepEqual([thumbnail.width, thumbnail.height], [144, 144]);
  assert.deepEqual([...thumbnail.data.subarray(0, 4)], [40, 90, 200, 255]);

  const { chokidarWatch } = await import('../../lense/watch-files.mjs');
  const { watchSources } = await import('../lib/source-watcher.mjs');
  const folder = await makeTemporaryDirectory(path.join(os.tmpdir(), 'server-loading-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  // The toolkit's copy, which lense/ resolves.
  const { FSWatcher } = createRequire(new URL('../../lense/watch-files.mjs', import.meta.url))('chokidar');
  const direct = chokidarWatch(folder, { ignoreInitial: true });
  // The watcher of the other systems, which Windows falls back to.
  const sources = watchSources([folder], { ignoreInitial: true }, { platform: 'linux' });
  try {
    assert.ok(direct instanceof FSWatcher);
    assert.deepEqual(copies('chokidar').length, 1, 'both sides watch with one chokidar');
  } finally {
    await direct.close();
    await sources.close();
  }
});
