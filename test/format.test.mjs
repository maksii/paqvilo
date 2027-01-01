// @test-kind unproven: the checks in this file exercise format with local fixtures; no native capture establishes the behaviour they assert.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as prettier from 'prettier';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { checkFormat, formatCheckArguments, formatProject, formatRoots } from '../scripts/format.mjs';
import { tempDir } from './fixture.mjs';

// @test-kind tooling: atomic formatting retains CLI ignores and configuration and is idempotent
test('atomic formatting retains CLI ignores and configuration and is idempotent', async (t) => {
  const root = await tempDir('paqvilo-format-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, '.prettierrc.json'), '{"singleQuote":true,"tabWidth":4}\n');
  await fs.writeFile(path.join(root, '.prettierignore'), '.paqvilo/\nignored.mjs\n');
  await fs.writeFile(path.join(root, '.editorconfig'), 'root = true\n[*]\nend_of_line = crlf\n');
  const source = 'const result={name:"Invented",values:[1,2]};\n';
  const target = path.join(root, 'source.mjs');
  await fs.writeFile(target, source);
  await fs.writeFile(path.join(root, 'ignored.mjs'), source);
  await fs.mkdir(path.join(root, '.paqvilo'));
  const ignored = path.join(root, '.paqvilo', 'private.mjs');
  await fs.writeFile(ignored, source);
  const expected = await prettier.format(source, {
    ...(await prettier.resolveConfig(target, { editorconfig: true })),
    filepath: target,
  });
  // The expectation itself must carry the project's Prettier and EditorConfig choices, not Prettier defaults.
  assert.equal(expected, "const result = { name: 'Invented', values: [1, 2] };\r\n");
  await formatProject(root);
  assert.equal(await fs.readFile(target, 'utf8'), expected);
  assert.equal(await fs.readFile(path.join(root, 'ignored.mjs'), 'utf8'), source);
  assert.equal(await fs.readFile(ignored, 'utf8'), source);
  assert.equal(await formatProject(root), 0);
  assert.deepEqual(await fs.readdir(path.join(root, '.paqvilo', 'format')), []);
});

// @test-kind tooling: atomic formatting preserves permissions even under a restrictive umask
test(
  'atomic formatting preserves permissions even under a restrictive umask',
  { skip: process.platform === 'win32' },
  async (t) => {
    const root = await tempDir('paqvilo-format-mode-');
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const target = path.join(root, 'source.mjs');
    await fs.writeFile(target, 'const value={x:1};\n');
    await fs.chmod(target, 0o755);
    const previous = process.umask(0o077);
    try {
      await formatProject(root);
    } finally {
      process.umask(previous);
    }
    assert.equal((await fs.stat(target)).mode & 0o777, 0o755);
  },
);

// @test-kind tooling: formatting preserves a concurrent source save instead of overwriting it
test('formatting preserves a concurrent source save instead of overwriting it', async (t) => {
  const root = await tempDir('paqvilo-format-concurrent-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'source.mjs');
  await fs.writeFile(target, 'const value={x:1};\n');
  const chmod = fsSync.chmodSync;
  t.mock.method(fsSync, 'chmodSync', (file, mode) => {
    // Model an editor save while the formatter prepares its replacement.
    if (file.startsWith(path.join(root, '.paqvilo', 'format'))) fsSync.writeFileSync(target, '// concurrent save\n');
    return chmod(file, mode);
  });
  await assert.rejects(formatProject(root), /Source changed while formatting/);
  assert.equal(await fs.readFile(target, 'utf8'), '// concurrent save\n');
  assert.deepEqual(await fs.readdir(path.join(root, '.paqvilo', 'format')), []);
});

const prettierCli = fileURLToPath(import.meta.resolve('prettier/bin/prettier.cjs'));
// Unformatted text per parser, so that `--list-different` names every file Prettier reads.
const UNFORMATTED = {
  babel: 'const a = "x"\n',
  json: '{"a":1}\n',
  'json-stringify': '{"a":1}\n',
  markdown: '*   item\n',
  yaml: 'a:   1\n',
  css: 'a{color:red}\n',
};
/** The files Prettier reports for `patterns` in `root`: every file it reads there, as all of them are unformatted. */
function listed(root, patterns) {
  const result = spawnSync(process.execPath, [prettierCli, ...patterns, '--list-different', '--ignore-unknown'], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr, '');
  return result.stdout.split(/\r?\n/).filter(Boolean).sort();
}

// @test-kind tooling: the roots format:check hands Prettier, against Prettier's own selection from `.` on an invented tree
test('the format roots name exactly the files Prettier selects from the whole directory', async (t) => {
  const root = await tempDir('paqvilo-format-roots-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const write = async (file, text) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
  };
  await write(
    '.prettierignore',
    [
      '# Only named top-level entries are formatted.',
      '/*',
      '!/*.md',
      '!/*.json',
      '!/*.mjs',
      '!/.github/',
      '!/src/',
      '!/docs/',
      '!/Mixed/',
      '!/absent/',
      '',
      '**/fixtures/',
      '**/*.min.js',
      '/docs/assets/',
      '/locked.json',
      '',
    ].join('\n'),
  );
  await write('.gitignore', '.paqvilo/\nbuild/\n/src/generated/\n');
  const selected = {
    '.github/workflows/ci.yml': UNFORMATTED.yaml,
    '.hidden.json': UNFORMATTED.json,
    'README.md': UNFORMATTED.markdown,
    'config.json': UNFORMATTED.json,
    'docs/guide.md': UNFORMATTED.markdown,
    'mixed/f.mjs': UNFORMATTED.babel,
    'src/a.mjs': UNFORMATTED.babel,
    'src/nested/deep/d.css': UNFORMATTED.css,
    'tool.mjs': UNFORMATTED.babel,
  };
  const left = {
    // Top-level entries the ignore file does not name again.
    'other.yml': UNFORMATTED.yaml,
    'other/g.mjs': UNFORMATTED.babel,
    'notes.txt': 'plain\n',
    Dockerfile: 'FROM scratch\n',
    // Ignored again below a root, by either ignore file, or never walked.
    'locked.json': UNFORMATTED.json,
    'src/fixtures/b.mjs': UNFORMATTED.babel,
    'src/x.min.js': UNFORMATTED.babel,
    'src/generated/c.mjs': UNFORMATTED.babel,
    'src/node_modules/pkg/index.js': UNFORMATTED.babel,
    'docs/assets/e.json': UNFORMATTED.json,
    '.paqvilo/h.mjs': UNFORMATTED.babel,
    'build/i.mjs': UNFORMATTED.babel,
    // No parser: skipped without an error below a directory, and as a named file with --ignore-unknown.
    'src/data.bin': 'x',
  };
  for (const [file, text] of Object.entries({ ...selected, ...left })) await write(file, text);

  const roots = formatRoots(root);
  assert.deepEqual(roots, [
    '.github',
    '.hidden.json',
    'README.md',
    'config.json',
    'docs',
    'locked.json',
    'mixed',
    'src',
    'tool.mjs',
  ]);
  const whole = listed(root, ['.']);
  assert.deepEqual(whole, Object.keys(selected).sort());
  assert.deepEqual(listed(root, roots), whole);

  // The check reads the same files, keeps the formatted ones by content and still reports a later change.
  const check = () =>
    spawnSync(process.execPath, [prettierCli, ...formatCheckArguments(root)], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
    });
  const warned = (result) =>
    [...stripVTControlCharacters(result.stderr).matchAll(/^\[warn\] (\S+)$/gm)].map((match) => match[1]).sort();
  const first = check();
  assert.equal(first.status, 1);
  assert.deepEqual(warned(first), whole);
  assert.equal(await formatProject(root), whole.length);
  assert.equal(check().status, 0);
  const record = path.join(root, '.paqvilo', 'prettier', 'format-check.json');
  assert.ok(fsSync.existsSync(record), 'formatted files are kept under .paqvilo');
  await write('src/a.mjs', UNFORMATTED.babel);
  await write('other/g.mjs', 'const still = "ignored"\n');
  const changed = check();
  assert.equal(changed.status, 1);
  assert.deepEqual(warned(changed), ['src/a.mjs']);

  // Any other shape of ignore file keeps Prettier's own walk of the whole directory.
  for (const text of ['.paqvilo/\n', '/*\n!/src/\n!keep.md\n', '/*\n!/src/**\n', '!/src/\n/*\n']) {
    await write('.prettierignore', text);
    assert.deepEqual(formatRoots(root), ['.'], JSON.stringify(text));
  }
  await fs.rm(path.join(root, '.prettierignore'));
  assert.deepEqual(formatRoots(root), ['.']);
});

// @test-kind tooling: the format roots against Prettier's own selection from `.`, on invented top-level names that an ignore line matches in an unusual way
test('the format roots name the files Prettier selects when a directory is named like a file pattern', async (t) => {
  const root = await tempDir('paqvilo-format-odd-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const write = async (file, text) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
  };
  await write('.prettierignore', '/*\n!/*.md\n!/*.json\n!/src/\n!/tool/\n');
  const selected = {
    // A directory that a file line names: Prettier enters it from the whole directory.
    'notes.md/inner.mjs': UNFORMATTED.babel,
    'notes.md/deep/more.yml': UNFORMATTED.yaml,
    'data.json/x.css': UNFORMATTED.css,
    'UPPER.MD': UNFORMATTED.markdown,
    'spaced name.md': UNFORMATTED.markdown,
    'with[bracket].md': UNFORMATTED.markdown,
    '!bang.md': UNFORMATTED.markdown,
    '#hash.json': UNFORMATTED.json,
    'SRC/a.mjs': UNFORMATTED.babel,
  };
  const left = {
    // A file that a directory line names is not named again, though Prettier would read its text as JavaScript.
    tool: '#!/usr/bin/env node\nconst a = "x"\n',
    'plain/x.md': UNFORMATTED.markdown,
    'other.md.txt': 'plain\n',
    'md/y.json': UNFORMATTED.json,
  };
  for (const [file, text] of Object.entries({ ...selected, ...left })) await write(file, text);
  const whole = listed(root, ['.']);
  assert.deepEqual(whole, Object.keys(selected).sort());
  const roots = formatRoots(root);
  assert.ok(roots.includes('notes.md') && roots.includes('data.json'), roots.join(' '));
  assert.deepEqual(listed(root, roots), whole);

  // A name Prettier would read as an option cannot be a root: the whole directory is checked instead.
  await write('-dash.md', UNFORMATTED.markdown);
  assert.deepEqual(formatRoots(root), ['.']);
  assert.deepEqual(listed(root, formatRoots(root)), [...whole, '-dash.md'].sort());
});

// @test-kind tooling: format:check with its record against an uncached Prettier run of the same invented tree, after a file stops parsing
test('a file that stops parsing fails every later format check, as it does without the record', async (t) => {
  const root = await tempDir('paqvilo-format-broken-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const write = async (file, text) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
  };
  await write('.prettierignore', '/*\n!/lib/\n!/docs/\n');
  const sound = {
    'lib/a.mjs': 'export const a = 1;\n',
    'lib/b.yml': 'a: 1\n',
    'lib/c.json': '{ "a": 1 }\n',
    'docs/d.md': '---\na: 1\n---\n\n# Title\n',
  };
  const broken = {
    'lib/a.mjs': 'export const a = ;\n',
    'lib/b.yml': 'a: [1\n',
    'lib/c.json': '{ "a": }\n',
    // Prettier leaves front matter it cannot parse as it is and reports nothing, with or without a record.
    'docs/d.md': '---\na: [1\n---\n\n# Title\n',
  };
  const record = path.join(root, '.paqvilo', 'prettier', 'format-check.json');
  const check = () => checkFormat(root, { stdio: 'pipe', encoding: 'utf8' });
  const uncached = () =>
    spawnSync(process.execPath, [prettierCli, ...formatRoots(root), '--check', '--ignore-unknown'], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
    });
  const reported = (result) =>
    [...stripVTControlCharacters(result.stderr).matchAll(/^\[(warn|error)\] ([^\s:]+)(?=:|$)/gm)]
      .map((match) => `${match[1]} ${match[2]}`)
      .filter((line, index, lines) => lines.indexOf(line) === index)
      .sort();
  const restore = async () => {
    for (const [file, text] of Object.entries(sound)) await write(file, text);
    const result = check();
    assert.equal(result.status, 0, result.stderr);
    assert.ok(fsSync.existsSync(record), 'a passing check keeps its record');
  };

  for (const file of Object.keys(broken)) {
    await restore();
    await write(file, broken[file]);
    const expected = uncached();
    if (file !== 'docs/d.md') {
      assert.equal(expected.status, 2, `${file}: ${expected.stderr}`);
      assert.deepEqual(reported(expected), [`error ${file}`]);
    }
    for (const run of ['second', 'third']) {
      const result = check();
      assert.equal(result.status, expected.status, `${run} check of ${file}: ${result.stdout}${result.stderr}`);
      assert.deepEqual(reported(result), reported(expected), `${run} check of ${file}`);
    }
    if (expected.status === 2) assert.ok(!fsSync.existsSync(record), 'a check that failed leaves no record');
  }

  // An unformatted file is dropped from the record by Prettier itself, so the record stays and the file is reported
  // again; with a file that does not parse beside it the check fails as a whole, every time.
  await restore();
  await write('lib/a.mjs', 'export const a = "x"\n');
  for (const run of ['second', 'third']) {
    const result = check();
    assert.equal(result.status, 1, `${run}: ${result.stderr}`);
    assert.deepEqual(reported(result), ['warn lib/a.mjs']);
    assert.ok(fsSync.existsSync(record), 'the record of the formatted files is kept');
  }
  await write('lib/b.yml', broken['lib/b.yml']);
  for (const run of ['second', 'third']) {
    const result = check();
    assert.equal(result.status, 2, `${run}: ${result.stderr}`);
    assert.deepEqual(reported(result), ['error lib/b.yml', 'warn lib/a.mjs']);
  }
  await restore();
});

// @test-kind tooling: the roots of this checkout against Prettier's own selection, on a copy of its top level
test("this checkout's format roots are every top-level entry Prettier enters from the whole directory", async (t) => {
  const checkout = fileURLToPath(new URL('..', import.meta.url));
  const root = await tempDir('paqvilo-format-top-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const configuration = ['.prettierignore', '.gitignore', '.prettierrc.json', '.editorconfig'];
  // Every top-level entry under its own name: a directory holds one unformatted module, a file unformatted text for
  // the parser Prettier infers from its name. The ignore files and the configuration are the checkout's own.
  for (const entry of await fs.readdir(checkout, { withFileTypes: true })) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) {
      await fs.mkdir(target);
      await fs.writeFile(path.join(target, 'probe.mjs'), UNFORMATTED.babel);
    } else if (entry.isFile()) {
      if (configuration.includes(entry.name)) {
        await fs.copyFile(path.join(checkout, entry.name), target);
        continue;
      }
      const { inferredParser } = await prettier.getFileInfo(path.join(checkout, entry.name), { resolveConfig: true });
      if (inferredParser)
        assert.ok(UNFORMATTED[inferredParser], `add unformatted ${inferredParser} text for ${entry.name}`);
      await fs.writeFile(target, UNFORMATTED[inferredParser] ?? 'x\n');
    }
  }
  const roots = formatRoots(root);
  assert.deepEqual(roots, formatRoots(checkout), 'the copy has the top level of the checkout');
  assert.notDeepEqual(roots, ['.'], 'the ignore file of this checkout names its formatted entries');
  const whole = listed(root, ['.']);
  for (const name of ['scripts/probe.mjs', 'package.json', 'README.md', '.github/probe.mjs'])
    assert.ok(whole.includes(name), `${name} in ${whole.join(' ')}`);
  assert.deepEqual(listed(root, roots), whole);
  // What the check script runs is these roots.
  assert.deepEqual(formatCheckArguments(checkout).slice(0, roots.length), roots);
  const { scripts } = JSON.parse(await fs.readFile(path.join(checkout, 'package.json'), 'utf8'));
  assert.equal(scripts['format:check'], 'node scripts/format.mjs --check');
});
