// The source files of lense/ and mirage/ for tests that read them all. Folders that are no sources are not entered: the
// plug-in cache in mirage/.paqvilo gets and loses files while other tests run.
import fs from 'node:fs';
import path from 'node:path';

const root = path.join(import.meta.dirname, '..');
// mirage/testing is part of the package, mirage/test and mirage/test-* are not.
const NOT_SOURCES = /^(?:\..+|node_modules|docs|test|test-.*)$/;

/** The absolute paths of the files with one of the `extensions` in `folder`. */
export const sourceFiles = (folder, extensions) =>
  fs
    .globSync(
      extensions.map((extension) => `**/*.${extension}`),
      {
        cwd: path.join(root, folder),
        withFileTypes: true,
        exclude: (entry) => NOT_SOURCES.test(entry.name),
      },
    )
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
