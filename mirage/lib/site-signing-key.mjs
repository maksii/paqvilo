// The generated key that signs a portal site's implicit grant tokens (auth-token.mjs) while no key is configured. Every
// site has its own, also when several portals share one organization, as every hosted site has its own site certificate. It
// is created with the first request that needs it and kept at implicit-grant/<website id>.pem in the state directory,
// readable by the current user only; without a state directory it lives in this process. It is never in the state, so a reset
// or an import keeps it, and a copy of a state (state-copy.mjs) gets keys of its own.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { generateSigningKey, keyFileError, readSigningKey } from './auth-token.mjs';
import { restrictKeyFile } from './dataverse-tls.mjs';
import { GUID_PATTERN } from './dataverse-values.mjs';
import { restrictToCurrentUserAsync } from './flow-vault.mjs';
import { NO_LINKS } from './record-file-lease.mjs';

/** The folder of the key files in the state directory. */
export const SITE_KEY_FOLDER = 'implicit-grant';

const fileName = (site) =>
  `${GUID_PATTERN.test(site) ? site.toLowerCase() : createHash('sha256').update(site).digest('hex')}.pem`;

async function restrict(file) {
  try {
    if (process.platform === 'win32') return await restrictToCurrentUserAsync(file);
  } catch {
    // restrictKeyFile has another way, and warns when the folder has no permissions.
  }
  return restrictKeyFile(file);
}

/** Puts `pem` at `file` whole, unless another process was first: the file that exists stays. */
async function createKeyFile(file, pem) {
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    // The key exists only in a file that is private already.
    await fs.writeFile(temporary, '', { flag: 'wx', mode: 0o600 });
    await restrict(temporary);
    await fs.writeFile(temporary, pem);
    await fs.link(temporary, file).catch((error) => {
      if (!NO_LINKS.has(error.code)) throw error;
      return fs.copyFile(temporary, file, fs.constants.COPYFILE_EXCL);
    });
  } catch (error) {
    if (error.code !== 'EEXIST') throw keyFileError(file, `cannot be written (${error.code ?? 'error'}).`);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function storedKey(file) {
  if (!existsSync(file)) {
    const { privateKey } = await generateSigningKey();
    await createKeyFile(file, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  }
  try {
    return readSigningKey(file);
  } catch (error) {
    // Mirage does not replace it by itself: an API may trust the public key of what the file held.
    throw keyFileError(file, `${error.reason} Delete the file, and the next request creates a new key.`);
  }
}

/**
 * `keyOf(site)` answers { privateKey, publicKeyPem } of a site: its website id, or another text that names it for good. An
 * unusable file rejects with IMPLICIT_GRANT_SIGNING_KEY_INVALID, and the next call reads it again.
 */
export function createSiteSigningKeys(stateDirectory = null) {
  const keys = new Map();
  return (site) => {
    const name = fileName(String(site));
    if (!keys.has(name)) {
      const key = stateDirectory ? storedKey(path.join(stateDirectory, SITE_KEY_FOLDER, name)) : generateSigningKey();
      keys.set(name, key);
      key.catch(() => keys.delete(name));
    }
    return keys.get(name);
  };
}
