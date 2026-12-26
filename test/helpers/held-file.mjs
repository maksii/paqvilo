import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Makes `file` answer reads as one that another program holds, until the returned function releases it: no file event
 * comes with either. `at` is where a read fails: opening the file, or reading the opened file.
 */
export function holdFile(t, file, { code = 'EBUSY', at = 'open' } = {}) {
  let held = true;
  const refused = () => Object.assign(new Error(`${code}: resource busy or locked, ${at} '${file}'`), { code });
  const isHeld = (name) => held && path.resolve(String(name)) === path.resolve(file);
  const { open, readFile } = fs;
  t.mock.method(fs, 'open', async function (name, ...rest) {
    if (!isHeld(name)) return open.call(this, name, ...rest);
    if (at === 'open') throw refused();
    const handle = await open.call(this, name, ...rest);
    handle.read = async () => {
      throw refused();
    };
    return handle;
  });
  const { openSync } = fsSync;
  t.mock.method(fsSync, 'openSync', function (name, ...rest) {
    if (at === 'open' && isHeld(name)) throw refused();
    return openSync.call(this, name, ...rest);
  });
  t.mock.method(fs, 'readFile', async function (name, ...rest) {
    if (typeof name === 'string' && isHeld(name)) throw refused();
    return readFile.call(this, name, ...rest);
  });
  return () => {
    held = false;
  };
}
