// The macOS Keychain of a test: a temporary home folder with its own default keychain, so no test reads or writes the
// keychain of whoever runs it. Does nothing on other systems.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeTemporaryDirectorySync } from '../../mirage/testing/owned-fixture.mjs';

export function temporaryKeychain(t) {
  if (process.platform !== 'darwin') return;
  const previous = process.env.HOME;
  const home = fs.realpathSync(makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-keychain-')));
  const file = path.join(home, 'Library', 'Keychains', 'login.keychain-db');
  // Always the whole path: a bare keychain name could resolve to another keychain.
  const security = (...args) =>
    execFileSync('/usr/bin/security', args, { encoding: 'utf8', env: { ...process.env, HOME: home } });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.join(home, 'Library', 'Preferences'));
  t.after(() => {
    process.env.HOME = previous;
    if (fs.existsSync(file)) security('delete-keychain', file);
    fs.rmSync(home, { recursive: true, force: true });
  });
  security('create-keychain', '-p', 'invented', file);
  security('set-keychain-settings', file);
  assert.equal(security('default-keychain').trim(), `"${file}"`, 'the temporary keychain must be the default one');
  process.env.HOME = home;
}
