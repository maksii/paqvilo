import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { renameThroughSharingHoldsAsync } from '../mirage/lib/record-file-lease.mjs';

/** Prism's local state folders: `.paqvilo/prism` in the working directory unless `state` names another folder. */
export function prismPaths({ state, cwd = process.cwd() } = {}) {
  const root = path.resolve(cwd, state ?? path.join('.paqvilo', 'prism'));
  return {
    root,
    connections: path.join(root, 'connections.json'),
    approvals: path.join(root, 'approvals.json'),
    session: path.join(root, 'session.json'),
    stop: path.join(root, 'stop'),
    refractData: path.join(root, 'refract'),
    run: path.join(root, 'run'),
    logs: path.join(root, 'logs'),
  };
}

/** Reads a JSON document, or `fallback` when the file does not exist. Malformed content is an error, never ignored. */
export async function readJson(file, fallback) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error(`${path.basename(file)} is not valid JSON. Fix or remove ${file}.`), {
      code: 'prism_state_invalid',
    });
  }
}

/** Writes a JSON document atomically with owner-only permissions; state files may name credential sources. */
export async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await renameThroughSharingHoldsAsync(fs, temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true });
    throw error;
  }
}

/** A plain error with a stable lower-snake `code` and an HTTP-equivalent `status`. */
export const prismError = (message, code, status = 400, details = null) =>
  Object.assign(new Error(message), { code, status, details });
