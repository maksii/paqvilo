// The folder of the single-use key files that the Arc managed identity challenge names (dataverse-managed-identity.mjs).
import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { privateSocketFolder } from './socket-path.mjs';

// The Arc challenge names its key file in a header. Clients read a header as Latin-1 and take the realm as a literal
// path, and Node refuses the characters outside Latin-1, so only printable ASCII arrives as it was written.
const headerSafe = (path) => /^[\x20-\x7e]+$/.test(path);

function insideFolder(folder, parent) {
  try {
    const below = relative(realpathSync.native(parent), realpathSync.native(folder));
    return below !== '' && below.split(sep)[0] !== '..' && !isAbsolute(below);
  } catch {
    return false; // a folder that does not exist holds nothing
  }
}

/**
 * A folder with an ASCII path that only this account can read, for the key files of a project whose own path is not
 * ASCII; null without one. On Windows a file mode protects nothing, so only a folder of the user profile qualifies.
 */
export function privateKeyFolder({
  platform = process.platform,
  shared = privateSocketFolder,
  home = homedir(),
  folders = [tmpdir(), process.env.LOCALAPPDATA],
} = {}) {
  if (platform === 'win32')
    return folders.find((folder) => folder && headerSafe(folder) && insideFolder(folder, home)) ?? null;
  try {
    return shared();
  } catch {
    return null; // another account holds the name, or /tmp cannot be written
  }
}

/** Where the Arc key files are written: the project's state folder, else a folder of this runtime in a private one. */
export function arcKeyFolder(projectFolder, privateFolder, randomBytes) {
  if (headerSafe(projectFolder))
    return {
      open() {
        mkdirSync(projectFolder, { recursive: true });
        return projectFolder;
      },
      problem: () => null,
      close() {},
    };
  const name = `arc-${randomBytes(6).toString('hex')}`;
  // What the user can put right: the shared folder is refused only when another account holds it or its mode is open.
  const missing =
    process.platform === 'win32'
      ? 'Neither TEMP nor LOCALAPPDATA is a folder of your user profile with an ASCII path.'
      : `The folder /tmp/paqvilo-${process.getuid?.() ?? '<uid>'} cannot be used instead: it must be yours and closed to other accounts (mode 700).`;
  let created = null;
  return {
    /** The folder, created when it is missing; null when no folder has a path that the challenge can name. */
    open() {
      const parent = privateFolder();
      if (!parent) return null;
      created = join(parent, name);
      mkdirSync(created, { recursive: true, mode: 0o700 });
      return created;
    },
    problem: () =>
      privateFolder()
        ? null
        : `Arc managed identity cannot issue tokens: its challenge names a key file in a header, which carries only ASCII, and the path ${projectFolder} has other characters. ${missing} Move the project to a folder with an ASCII path, or set dataverse.managedIdentity.mode to appservice or imds.`,
    close() {
      if (created) rmSync(created, { recursive: true, force: true });
      created = null;
    },
  };
}
