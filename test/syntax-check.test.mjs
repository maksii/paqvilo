// @test-kind tooling: the syntax check of scripts/check.mjs against node --check itself, on invented modules
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { firstPartyModules, syntaxErrors } from '../scripts/check.mjs';
import { tempDir } from './fixture.mjs';

const checkout = path.resolve(import.meta.dirname, '..');

// A warning of Node names the process that printed it.
const unnumbered = (reports) => reports.map((report) => report?.replaceAll(/\(node:\d+\)/g, '(node)') ?? null);
/** What Node itself says of each file, worded as the check words it. */
const ownReports = (root, files) =>
  files.map((file) => {
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', windowsHide: true });
    return result.status === 0 ? null : `${path.relative(root, file)}: ${result.stderr}`;
  });

test('a file the compile thread cannot be certain of gets the verdict of its own node --check', async (t) => {
  const root = await tempDir('paqvilo-syntax-edge-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const BOM = '\uFEFF';
  const nested = (depth) => `export const a = ${'['.repeat(depth)}${']'.repeat(depth)};\n`;
  const sources = {
    'package.json': '{}\n',
    // Manifests Node refuses: the valid script beside each is not passed.
    'refused/type-number/package.json': '{"type":5}',
    'refused/type-number/tool.js': 'const a = 1;\n',
    'refused/type-null/package.json': '{"type":null}',
    'refused/type-null/tool.js': 'const a = 1;\n',
    'refused/name-number/package.json': '{"name":5,"type":"module"}',
    'refused/name-number/tool.js': 'export const a = 1;\n',
    'refused/array/package.json': '[]',
    'refused/array/tool.js': 'const a = 1;\n',
    'refused/number/package.json': '5',
    'refused/number/tool.js': 'const a = 1;\n',
    'refused/empty/package.json': '',
    'refused/empty/tool.js': 'const a = 1;\n',
    'refused/trailing/package.json': '{"type":"module",}',
    'refused/trailing/tool.js': 'export const a = 1;\n',
    // Manifests whose meaning is Node's to decide: a type it does not know, one given twice, a byte order mark.
    'unsure/unknown-type/package.json': '{"type":"Module"}',
    'unsure/unknown-type/await.js': 'await 1;\n',
    'unsure/unknown-type/script.js': 'module.exports = 1;\n',
    'unsure/twice/package.json': '{"type":"module","type":"commonjs"}',
    'unsure/twice/await.js': 'await 1;\n',
    'unsure/twice-reversed/package.json': '{"type":"commonjs","type":"module"}',
    'unsure/twice-reversed/await.js': 'await 1;\n',
    'unsure/marked/package.json': `${BOM}{"type":"commonjs"}`,
    'unsure/marked/await.js': 'await 1;\n',
    'unsure/in-modules/package.json': '{"type":"module"}',
    'unsure/in-modules/node_modules/pkg/lib/await.js': 'await 1;\nexport {};\n',
    'unsure/in-modules/node_modules/pkg/lib/script.js': 'return 1;\n',
    // A package of type "module".
    'module/package.json': '{"type":"module"}',
    'module/hashbang.js': "#!/usr/bin/env node\nimport fs from 'node:fs';\nexport default fs;\n",
    'module/marked.js': `${BOM}export const a = 1;\n`,
    'module/marked-hashbang.js': `${BOM}#!/usr/bin/env node\nexport const a = 1;\n`,
    'module/await.js': "export const names = await import('node:fs');\n",
    'module/import.cjs': "import fs from 'node:fs';\nmodule.exports = fs;\n",
    'module/await.cjs': 'await 1;\n',
    'module/script.cjs': "#!/usr/bin/env node\nconst fs = require('node:fs');\nif (!fs) return;\n",
    'module/data.json': '{"a":1}\n',
    'module/list.json': '[1]\n',
    'module/notes.txt': 'const a = (;\n',
    // No type: the root manifest has none.
    'plain/await.mjs': "export const names = await import('node:fs');\n",
    'plain/hashbang.mjs': '#!/usr/bin/env node\nexport const a = 1;\n',
    'plain/marked.mjs': `${BOM}export const a = 1;\n`,
    'plain/import.cjs': "import fs from 'node:fs';\n",
    'plain/data.json': '{"a":1}\n',
    // Sources nested until the compiler runs out of stack, which is not a syntax error; the depth at which it does
    // is the host's, so the depths surround it.
    ...Object.fromEntries(
      [500, 1500, 2500, 3500, 5000, 8000, 12000].map((depth) => [`deep/nested-${depth}.mjs`, nested(depth)]),
    ),
  };
  for (const [file, text] of Object.entries(sources)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  // A manifest that is there and cannot be read as a file.
  fs.mkdirSync(path.join(root, 'unsure/directory/package.json'), { recursive: true });
  fs.writeFileSync(path.join(root, 'unsure/directory/script.js'), 'module.exports = 1;\n');
  const names = [
    ...Object.keys(sources).filter((file) => !file.endsWith('package.json')),
    'unsure/directory/script.js',
    // Not a file at all.
    'plain/missing.mjs',
    'unsure/directory/package.json',
  ];
  // A link is checked as the file it names, in that file's package; where links cannot be made the case is left out.
  fs.mkdirSync(path.join(root, 'commonjs'));
  fs.writeFileSync(path.join(root, 'commonjs/package.json'), '{"type":"commonjs"}');
  fs.writeFileSync(path.join(root, 'commonjs/await.js'), 'await 1;\n');
  try {
    fs.symlinkSync(path.join(root, 'commonjs/await.js'), path.join(root, 'module/linked.js'), 'file');
    names.push('module/linked.js');
  } catch (error) {
    t.diagnostic(`no file link on this host (${error.code}): the linked script is not part of the comparison`);
  }
  const files = names.map((name) => path.join(root, name));

  const own = ownReports(root, files);
  const errors = await syntaxErrors(files, root);
  assert.deepEqual(unnumbered(errors), unnumbered(own));

  const report = (name) => errors[names.indexOf(name)];
  for (const name of names.filter((file) => file.startsWith('refused/')))
    assert.match(report(name) ?? 'passed', /Invalid package config/, name);
  assert.match(report('module/import.cjs'), /SyntaxError: Cannot use import statement outside a module/);
  assert.match(report('module/await.cjs'), /SyntaxError/);
  assert.match(report('module/data.json'), /SyntaxError/);
  assert.match(report('plain/import.cjs'), /SyntaxError/);
  assert.match(report('unsure/twice/await.js'), /SyntaxError/);
  assert.ok(report('plain/missing.mjs'), 'a file that is not there is reported');
  assert.match(report('deep/nested-12000.mjs'), /RangeError: Maximum call stack size exceeded/);
  if (names.includes('module/linked.js')) assert.match(report('module/linked.js'), /SyntaxError/);
  for (const name of [
    'module/hashbang.js',
    'module/marked.js',
    'module/await.js',
    'module/script.cjs',
    'plain/await.mjs',
    'plain/hashbang.mjs',
    'plain/marked.mjs',
    'unsure/twice-reversed/await.js',
    'unsure/directory/script.js',
    'deep/nested-500.mjs',
  ])
    assert.equal(report(name), null, name);
});

test('every module gets the verdict and the report of its own node --check', async (t) => {
  const root = await tempDir('paqvilo-syntax-check-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sources = {
    'package.json': '{ "type": "module" }\n',
    // Modules by extension and by the package type.
    'lense/ok.mjs':
      "#!/usr/bin/env node\nimport fs from 'node:fs';\nexport const names = await fs.promises.readdir('.');\n",
    'lense/broken.mjs': 'export const a = ;\n',
    'lense/inner.mjs': 'export function outer() {\n  function inner() {\n    return (;\n  }\n  return inner;\n}\n',
    'lense/twice.mjs': 'export const a = 1;\nexport const a = 2;\n',
    'lense/by-package.js': "import fs from 'node:fs';\nexport default fs;\n",
    'lense/by-package-broken.js': 'export default {;\n',
    // Scripts of a CommonJS package.
    'scripts/package.json': '{ "type": "commonjs" }\n',
    'scripts/ok.js': "#!/usr/bin/env node\nconst fs = require('node:fs');\nif (!fs) return;\nmodule.exports = fs;\n",
    'scripts/module.js': "import fs from 'node:fs';\nexport default fs;\n",
    'scripts/await.js': "await require('node:fs').promises.readdir('.');\n",
    'scripts/broken.js': 'const a = (;\n',
    // A package without a type: Node reads the format from the text.
    'mirage/package.json': '{ "name": "invented" }\n',
    'mirage/detected.js': "import fs from 'node:fs';\nexport default fs;\n",
    'mirage/script.js': "module.exports = require('node:fs');\n",
    'mirage/broken.js': 'module.exports = {;\n',
    // A package.json that cannot be read as one.
    'examples/damaged/package.json': '{\n',
    'examples/damaged/any.js': 'module.exports = 1;\n',
    // Not first-party modules.
    'examples/demo/fixtures/broken.mjs': 'export const a = ;\n',
    'examples/demo/node_modules/pkg/broken.js': 'const a = (;\n',
    'examples/demo/test/broken.test.mjs': 'export const a = ;\n',
    'mirage/test-browser/broken.mjs': 'export const a = ;\n',
    'lense/notes.txt': 'const a = (;\n',
    'elsewhere/broken.mjs': 'export const a = ;\n',
    // The two test directories at the top are checked.
    'test/ok.test.mjs': 'export const a = 1;\n',
    'test-browser/broken.test.mjs': 'export const a = 1;\nexport const b = ];\n',
  };
  for (const directory of ['bin', 'docker']) fs.mkdirSync(path.join(root, directory));
  for (const [file, text] of Object.entries(sources)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  // The command and the two modules it imports, so that it checks the invented tree.
  const copied = ['scripts/check.mjs', 'scripts/script-help.mjs', 'lense/entry-point.mjs'];
  for (const file of copied) fs.copyFileSync(path.join(checkout, file), path.join(root, file));

  const files = firstPartyModules(root);
  const names = files.map((file) => path.relative(root, file).replaceAll('\\', '/'));
  assert.deepEqual(
    names.toSorted(),
    [...Object.keys(sources), ...copied]
      .filter((file) => /^(?:lense|scripts|mirage|examples\/damaged|test|test-browser)\/[^/]*\.m?js$/.test(file))
      .toSorted(),
  );

  const own = ownReports(root, files);
  const errors = await syntaxErrors(files, root);
  assert.deepEqual(unnumbered(errors), unnumbered(own));

  const failing = new Set(names.filter((_name, index) => errors[index]));
  for (const name of [
    'lense/broken.mjs',
    'lense/inner.mjs',
    'lense/twice.mjs',
    'lense/by-package-broken.js',
    'scripts/module.js',
    'scripts/broken.js',
    'mirage/broken.js',
    'test-browser/broken.test.mjs',
  ])
    assert.ok(failing.has(name), `${name} is reported`);
  for (const name of [
    'lense/ok.mjs',
    'lense/by-package.js',
    'scripts/ok.js',
    'mirage/detected.js',
    'mirage/script.js',
    'test/ok.test.mjs',
  ])
    assert.ok(!failing.has(name), `${name} passes`);
  const broken = errors[names.indexOf('lense/broken.mjs')];
  assert.match(broken, /^lense[\\/]broken\.mjs: /);
  assert.match(broken, /export const a = ;\r?\n\s+\^\r?\n\r?\nSyntaxError: Unexpected token ';'/);

  assert.deepEqual(await syntaxErrors([], root), []);

  // The command, run from the copy of it in the invented tree, reports the same in file order and fails.
  const command = spawnSync(process.execPath, [path.join(root, 'scripts/check.mjs')], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(
    unnumbered([command.stderr])[0],
    unnumbered(errors.filter(Boolean))
      .map((error) => `${error}\n`)
      .join(''),
  );
  assert.equal(command.stdout, `Syntax checked ${files.length} JavaScript modules.\n`);
  assert.equal(command.status, 1);
  for (const name of names.filter((_name, index) => errors[index])) fs.rmSync(path.join(root, name));
  const passing = spawnSync(process.execPath, [path.join(root, 'scripts/check.mjs')], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(passing.stderr, '');
  assert.equal(passing.stdout, `Syntax checked ${files.length - failing.size} JavaScript modules.\n`);
  assert.equal(passing.status, 0);
});
