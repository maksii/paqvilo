// @test-kind contract: every documented entry of the package can be the first module a program loads
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const { exports } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
// The client files of a code app run in a page.
const entries = Object.entries(exports).filter(
  ([name, { default: file }]) => file?.endsWith('.mjs') && !name.includes('*'),
);

test('each entry loads as the first module of a process', async () => {
  assert.ok(entries.length > 6);
  await Promise.all(
    entries.map(async ([name]) => {
      const script = `await import(${JSON.stringify(name.replace('.', 'paqvilo'))}); process.exit(0);`;
      await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { cwd: root });
    }),
  );
});

/** The modules a module imports statically, directly or through others; `through` tells who asked for each. */
function importedBy(file) {
  const through = new Map([[file, null]]);
  for (const from of through.keys())
    for (const [, name] of fs
      .readFileSync(from, 'utf8')
      .matchAll(/^(?:import|export)\b[^;'"]*?['"](\.[^'"]+)['"]/gms)) {
      const target = path.resolve(path.dirname(from), name);
      if (!through.has(target) && fs.existsSync(target)) through.set(target, from);
    }
  return through;
}

// presets.mjs calls the registry while it loads. In a cycle it would do so before the registry is ready, in whichever
// program happens to load the registry first: a data pack, for example.
test('the preset registry does not import the presets that are built with it', () => {
  const lib = path.join(root, 'mirage/lib');
  const through = importedBy(path.join(lib, 'preset-registry.mjs'));
  assert.ok(through.has(path.join(lib, 'exported-plugins.mjs')), 'imports are followed');
  const chain = [];
  for (let file = path.join(lib, 'presets.mjs'); through.has(file); file = through.get(file))
    chain.unshift(path.basename(file));
  assert.deepEqual(chain, []);
});
