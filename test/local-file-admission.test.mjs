// @test-kind security: one admission resolves a source root once and still confines every read to it; no root is trusted in the next admission or after an await
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readLocalFileSync, withRootAdmission } from '../lense/local-file.mjs';
import { collectAnalysisInputs } from '../lense/analysis/inventory.mjs';
import { tempDirSync } from './fixture.mjs';

const windows = process.platform === 'win32';
const linkFolder = (target, link) => fs.symlinkSync(target, link, windows ? 'junction' : 'dir');
const unlinkFolder = (link) => (windows ? fs.rmdirSync(link) : fs.unlinkSync(link));

/** A root with files and a folder beside it that no read below the root may reach. */
function fixture(t, names = ['one.txt', 'two.txt', 'three.txt']) {
  const container = tempDirSync('paqvilo-admission-');
  t.after(() => fs.rmSync(container, { recursive: true, force: true }));
  const root = path.join(container, 'root'),
    outside = path.join(container, 'outside');
  fs.mkdirSync(path.join(root, 'folder'), { recursive: true });
  fs.mkdirSync(outside);
  for (const name of names) {
    fs.writeFileSync(path.join(root, name), `inside ${name}`);
    fs.writeFileSync(path.join(outside, name), `outside ${name}`);
  }
  fs.writeFileSync(path.join(root, 'folder', 'file.txt'), 'inside folder');
  fs.writeFileSync(path.join(outside, 'file.txt'), 'outside folder');
  return { container, root, outside, files: names.map((name) => path.join(root, name)) };
}

/** Every path the synchronous resolvers and the path stat are asked for from now on, in order. */
function countedCalls(t) {
  const resolver = fs.realpathSync,
    native = fs.realpathSync.native,
    stat = fs.statSync,
    calls = { realpath: [], stat: [] };
  t.mock.method(fs, 'realpathSync', (target, ...rest) => {
    calls.realpath.push(String(target));
    return resolver(target, ...rest);
  });
  fs.realpathSync.native = (target, ...rest) => {
    calls.realpath.push(String(target));
    return native(target, ...rest);
  };
  t.mock.method(fs, 'statSync', (target, ...rest) => {
    calls.stat.push(String(target));
    return stat(target, ...rest);
  });
  const times = (list, target) => list.filter((name) => name === target).length;
  return {
    realpaths: (target) => times(calls.realpath, target),
    stats: (target) => times(calls.stat, target),
    reset: () => {
      calls.realpath.length = 0;
      calls.stat.length = 0;
    },
  };
}

const read = (file, root, options = {}) => readLocalFileSync(file, { root, encoding: 'utf8', ...options });

test('an admission resolves its root once and checks each file as often as a single read does', (t) => {
  const { root, files } = fixture(t);
  const calls = countedCalls(t);
  for (const file of files) read(file, root);
  assert.equal(calls.realpaths(root), files.length, 'outside an admission each read resolves the root');
  calls.reset();
  const texts = withRootAdmission(() => files.map((file) => read(file, root)));
  assert.deepEqual(texts, ['inside one.txt', 'inside two.txt', 'inside three.txt']);
  assert.equal(calls.realpaths(root), 1, 'one admission resolves the root once');
  for (const file of files) {
    assert.equal(calls.realpaths(file), 3, 'the file is resolved before opening, before its bytes and after them');
    assert.equal(calls.stats(file), 2, 'the identity at the path is compared before the bytes and after them');
  }
});

test('a root is resolved again by the next admission, by a nested one and after an await', async (t) => {
  const { root, files } = fixture(t);
  const calls = countedCalls(t);
  withRootAdmission(() => read(files[0], root));
  withRootAdmission(() => read(files[1], root));
  assert.equal(calls.realpaths(root), 2, 'each admission resolves the root for itself');
  calls.reset();
  withRootAdmission(() => {
    read(files[0], root);
    withRootAdmission(() => read(files[1], root));
    read(files[2], root);
  });
  assert.equal(calls.realpaths(root), 2, 'a nested admission resolves the root, the outer one keeps its own');
  calls.reset();
  await withRootAdmission(async () => {
    read(files[0], root);
    read(files[1], root);
    await null;
    read(files[2], root);
    read(files[0], root);
  });
  assert.equal(calls.realpaths(root), 3, 'after the first await no admission is running: every read resolves');
  calls.reset();
  read(files[0], root);
  read(files[1], root);
  assert.equal(calls.realpaths(root), 2, 'an ended admission leaves nothing behind');
});

test('a root that cannot be resolved is not remembered by its admission', (t) => {
  const { container, root, files } = fixture(t);
  const later = path.join(container, 'later');
  withRootAdmission(() => {
    assert.throws(() => read(files[0], later), /ENOENT/);
    fs.renameSync(root, later);
    assert.equal(read(path.join(later, 'one.txt'), later), 'inside one.txt');
  });
});

test('an admission refuses every path that leaves its root', (t) => {
  const { container, root, outside, files } = fixture(t);
  linkFolder(outside, path.join(root, 'link'));
  const refused = () =>
    [
      [path.join(root, 'link', 'one.txt'), 'through a link in the root'],
      [path.join(root, '..', 'outside', 'one.txt'), 'through the parent folder'],
      [path.join(root, 'folder', '..', '..', 'outside', 'one.txt'), 'through the parent of a folder in the root'],
      [path.join(outside, 'one.txt'), 'by its own path'],
      [path.join(container, 'ROOT-other', 'one.txt'), 'in a folder whose name begins like the root'],
    ].forEach(([file, how]) => {
      if (how.startsWith('in a folder')) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'outside');
      }
      assert.throws(() => read(file, root), /outside its source root/, `a file outside the root ${how}`);
    });
  refused();
  withRootAdmission(() => {
    // The root is admitted first, so the refusals below come from the admission's remembered root.
    assert.equal(read(files[0], root), 'inside one.txt');
    refused();
    assert.equal(read(path.join(root, 'folder', '..', 'two.txt'), root), 'inside two.txt');
  });
});

test('an admission reads through a root that is a link and through another spelling of it', (t) => {
  const { container, root } = fixture(t);
  const alias = path.join(container, 'alias');
  linkFolder(root, alias);
  withRootAdmission(() => {
    assert.equal(read(path.join(alias, 'one.txt'), alias), 'inside one.txt');
    assert.equal(read(path.join(alias, 'two.txt'), alias), 'inside two.txt');
    assert.equal(read(path.join(root, 'three.txt'), alias), 'inside three.txt', 'the real path is inside the link');
  });
  if (!windows) return;
  // Windows finds the folder under another letter case. Both spellings resolve to the one real path.
  const upper = root.toUpperCase();
  withRootAdmission(() => {
    assert.equal(read(path.join(upper, 'ONE.TXT'), upper), 'inside one.txt');
    assert.equal(read(path.join(root, 'two.txt'), upper), 'inside two.txt');
    assert.throws(() => read(path.join(upper, '..', 'OUTSIDE', 'ONE.TXT'), upper), /outside its source root/);
  });
});

test('a folder replaced by a link during an admission is refused by the next read', (t) => {
  const { root, outside } = fixture(t);
  const folder = path.join(root, 'folder'),
    file = path.join(folder, 'file.txt');
  withRootAdmission(() => {
    assert.equal(read(file, root), 'inside folder');
    fs.renameSync(folder, folder + '-original');
    linkFolder(outside, folder);
    assert.throws(() => read(file, root), /outside its source root/);
    assert.throws(() => read(file, root, { expectedRealPath: file }), /changed before reading/);
  });
});

test('a file swapped for another after an admission opened it never gives the other bytes', (t) => {
  const { root, outside, files } = fixture(t);
  const [first, second] = files;
  const openSync = fs.openSync;
  withRootAdmission(() => {
    assert.equal(read(first, root), 'inside one.txt');
    const opened = t.mock.method(fs, 'openSync', (...args) => {
      const descriptor = openSync(...args);
      // The path now names other bytes; the descriptor still names the admitted file.
      fs.renameSync(second, second + '.admitted');
      fs.copyFileSync(path.join(outside, 'two.txt'), second);
      return descriptor;
    });
    assert.throws(() => read(second, root), /changed before reading/);
    opened.mock.restore();
  });
});

test('a link that points out of the root after an admission opened a file through it is refused before the bytes', (t) => {
  const { root, outside } = fixture(t);
  // Windows renames no folder that holds an open file, so the path reaches the file through a link inside the root.
  const current = path.join(root, 'current'),
    file = path.join(current, 'file.txt');
  linkFolder(path.join(root, 'folder'), current);
  const openSync = fs.openSync;
  withRootAdmission(() => {
    assert.equal(read(file, root), 'inside folder');
    const opened = t.mock.method(fs, 'openSync', (...args) => {
      const descriptor = openSync(...args);
      unlinkFolder(current);
      linkFolder(outside, current);
      return descriptor;
    });
    const readSync = t.mock.method(fs, 'readSync', () => assert.fail('no bytes are read after the path changed'));
    assert.throws(() => read(file, root), /changed before reading/);
    opened.mock.restore();
    readSync.mock.restore();
  });
});

test('a root that points elsewhere is followed by the next admission and never by the running one', (t) => {
  const { container, root, outside } = fixture(t);
  const alias = path.join(container, 'alias'),
    file = path.join(alias, 'one.txt');
  linkFolder(root, alias);
  withRootAdmission(() => {
    assert.equal(read(file, alias), 'inside one.txt');
    unlinkFolder(alias);
    linkFolder(outside, alias);
    // The admission admitted the first folder: what the root names now is outside it.
    assert.throws(() => read(file, alias), /outside its source root/);
  });
  withRootAdmission(() => {
    assert.equal(read(file, alias), 'outside one.txt', 'the next admission resolves the root as it is now');
    assert.throws(
      () => read(path.join(root, 'one.txt'), alias),
      /outside its source root/,
      'the folder the root named in the last admission is outside it now',
    );
  });
  assert.throws(() => read(path.join(root, 'one.txt'), alias), /outside its source root/);
});

test('an analysis inventory resolves each of its roots once, whatever the number of files', (t) => {
  const container = tempDirSync('paqvilo-admission-inventory-');
  t.after(() => fs.rmSync(container, { recursive: true, force: true }));
  const roots = ['first', 'second'].map((name) => path.join(container, name, 'web-templates'));
  const files = [];
  for (const root of roots) {
    fs.mkdirSync(root, { recursive: true });
    for (let index = 0; index < 6; index++) {
      files.push(path.join(root, `template-${index}.liquid`));
      fs.writeFileSync(files.at(-1), `{% assign invented = ${index} %}`);
    }
  }
  const selected = roots.map((root, index) => ({ path: root, id: `root-${index}` }));
  const calls = countedCalls(t);
  const first = collectAnalysisInputs(selected);
  assert.equal(first.stats.files, files.length);
  assert.equal(first.complete, true);
  for (const root of roots) {
    const fileReads = 6;
    // The inventory itself resolves a root to label and to walk it, and checks the folder before and after opening it.
    assert.ok(
      calls.realpaths(root) < fileReads,
      `${calls.realpaths(root)} resolutions of a root with ${fileReads} files`,
    );
  }
  for (const file of files) assert.equal(calls.realpaths(file), 3, 'each file keeps its three checks');
  const perRoot = roots.map((root) => calls.realpaths(root));
  // Twice the files, the same number of root resolutions: none of them belongs to a file.
  for (const root of roots)
    for (let index = 6; index < 12; index++)
      fs.writeFileSync(path.join(root, `template-${index}.liquid`), `{% assign invented = ${index} %}`);
  calls.reset();
  const second = collectAnalysisInputs(selected);
  assert.equal(second.stats.files, 2 * files.length);
  assert.deepEqual(
    roots.map((root) => calls.realpaths(root)),
    perRoot,
  );
  assert.notEqual(second.sourceDigest, first.sourceDigest);
});
