// Saved session cookies on Windows, where a POSIX file mode protects nothing. Each cookie is encrypted with AES-256-GCM
// under a key that the file holds protected by Windows for the current user (DPAPI). Only cookie names stay readable.
// DPAPI starts a process, so a key is protected or opened once per Lense process and every save reuses it. macOS and
// Linux keep plain records in an owner-only file.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { protectSecret } from './dataverse/connection.mjs';

const openedKeys = new Map();
let sealingKey = null;

const isSealed = (record) => typeof record?.sealed === 'string';

async function createKey() {
  const key = randomBytes(32);
  try {
    return { key, protectedKey: await protectSecret(key.toString('base64')) };
  } catch {
    console.error('The portal sign-in is not saved: Windows could not encrypt it. Sign in again at the next start.');
    return null;
  }
}

async function openKey(protectedKey) {
  const key = Buffer.from(await protectSecret(protectedKey, true), 'base64');
  sealingKey ??= Promise.resolve({ key, protectedKey });
  return key;
}

function openedKey(protectedKey) {
  if (!openedKeys.has(protectedKey)) openedKeys.set(protectedKey, openKey(protectedKey));
  return openedKeys.get(protectedKey);
}

function unseal(key, sealed) {
  const bytes = Buffer.from(sealed, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12), { authTagLength: 16 });
  decipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'));
}

/** Starts opening the key of a session file, so that it is ready when the browser is. */
export function prepareCookies(file) {
  try {
    const record = JSON.parse(fs.readFileSync(file, 'utf8')).find(isSealed);
    if (record) openedKey(record.protectedKey).catch(() => {});
  } catch {
    // First run, or an unreadable file: the restore starts signed out.
  }
}

/** Whether the contents of a session file hold cookies that this platform must not leave readable. */
export function holdsPlainCookies(stored) {
  return process.platform === 'win32' && Array.isArray(stored) && stored.some((record) => !isSealed(record));
}

/** The cookies of a session file's contents; those of an earlier version are plain. Rejects when they cannot be opened. */
export async function openCookies(stored) {
  if (!Array.isArray(stored) || !stored.some(isSealed)) return stored;
  const records = stored.filter(isSealed);
  const key = await openedKey(records[0].protectedKey);
  return records.map((record) => unseal(key, record.sealed));
}

/** The session file text of `cookies`, or null when Windows cannot encrypt them (reported once): then nothing is saved. */
export async function sealCookies(cookies) {
  if (process.platform !== 'win32' || !cookies.length) return JSON.stringify(cookies);
  // Assigned before the wait, so saves at the same time share one key.
  sealingKey ??= createKey();
  const sealing = await sealingKey;
  if (!sealing) return null;
  const records = cookies.map((cookie) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', sealing.key, iv, { authTagLength: 16 });
    const data = Buffer.concat([cipher.update(JSON.stringify(cookie), 'utf8'), cipher.final()]);
    return {
      name: cookie.name,
      protectedKey: sealing.protectedKey,
      sealed: Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64'),
    };
  });
  return JSON.stringify(records);
}
