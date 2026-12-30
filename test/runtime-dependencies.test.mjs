// @test-kind tooling: static runtime imports and re-exports must not depend on module initialization order.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { browserSources, runtimeFiles } from '../scripts/code-review.config.mjs';
import { REQUIRED_RELEASE_FILES, validateReleaseFiles } from '../scripts/release-check.mjs';

const root = path.resolve(import.meta.dirname, '..');

function* dependencies(file) {
  const source = browserSources(readFileSync(file, 'utf8'), file);
  const { statements } = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  for (const statement of statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
    const specifier = statement.moduleSpecifier?.text;
    if (specifier?.startsWith('.')) yield path.resolve(path.dirname(file), specifier);
  }
}

const shipped = runtimeFiles(root);
const graph = new Map(
  shipped.map((name) => {
    const file = path.resolve(root, name);
    return [file, [...dependencies(file)]];
  }),
);

function reachableFrom(roots) {
  const active = new Set();
  const visited = new Set();
  function visit(file) {
    if (active.has(file)) {
      const chain = [...active, file];
      assert.fail(
        chain
          .slice(chain.indexOf(file))
          .map((item) => path.relative(root, item))
          .join(' -> '),
      );
    }
    if (visited.has(file)) return;
    active.add(file);
    for (const dependency of graph.get(file)) {
      assert.ok(graph.has(dependency), `${file} imports a missing or non-runtime module ${dependency}`);
      visit(dependency);
    }
    active.delete(file);
    visited.add(file);
  }
  for (const file of roots) visit(file);
  return visited;
}

test('runtime modules have no static dependency cycles', () => {
  reachableFrom(graph.keys());
});

test('a packed release must include the modules imported by worker entry points', () => {
  const packed = [...new Set([...REQUIRED_RELEASE_FILES, ...shipped])].map((path) => ({ path }));
  const dependency = 'mirage/lib/plugin-clr-worker-host.mjs';
  assert.ok(shipped.includes(dependency));
  assert.equal(validateReleaseFiles(packed, root), packed.length);
  const incomplete = packed.filter(({ path }) => path !== dependency);
  assert.throws(() => validateReleaseFiles(incomplete, root), {
    message: `Required release file is missing: ${dependency}`,
  });
});

// @test-kind contract: packs can load the registry before presets are initialized and without the plug-in pipeline.
test('the preset registry does not import the presets that are built with it', () => {
  const lib = path.join(root, 'mirage/lib');
  const through = reachableFrom([path.join(lib, 'preset-registry.mjs')]);
  assert.ok(through.has(path.join(lib, 'solution-fields.mjs')), 'transitive imports are followed');
  assert.ok(!through.has(path.join(lib, 'solution-schema.mjs')), 'seeding uses the supplied schema without a scanner');
  assert.ok(!through.has(path.join(lib, 'exported-plugins.mjs')), 'pack discovery must not load the plug-in pipeline');
  assert.ok(!through.has(path.join(lib, 'presets.mjs')), 'presets call the registry at load time');
});

// @test-kind tooling: metadata readers need registration facts without loading the plug-in execution pipeline.
test('source inspection reads plug-in registrations without loading the CLR host', () => {
  const lib = path.join(root, 'mirage/lib');
  const through = reachableFrom([
    path.join(lib, 'solution-metadata.mjs'),
    path.join(root, 'lense/source-inspection.mjs'),
    path.join(root, 'lense/model-driven.mjs'),
  ]);
  assert.ok(through.has(path.join(lib, 'solution-plugin-document.mjs')));
  assert.ok(through.has(path.join(lib, 'plugin-message-admission.mjs')));
  for (const file of ['exported-plugins.mjs', 'plugin-clr.mjs'])
    assert.ok(!through.has(path.join(lib, file)), `unexpected execution dependency: ${file}`);
});

test('page resolution on an imported portal does not reload the importer or renderer', () => {
  const lib = path.join(root, 'mirage/lib');
  const through = reachableFrom([path.join(lib, 'page-resources.mjs'), path.join(lib, 'page-stylesheets.mjs')]);
  for (const file of ['importer.mjs', 'liquid.mjs'])
    assert.ok(!through.has(path.join(lib, file)), `page resolution loaded ${file}`);
});
