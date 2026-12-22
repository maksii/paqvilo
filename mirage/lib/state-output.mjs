// What Mirage writes beside a state file. The watchers of both hosts leave exactly these paths out, so sources in the
// same folder are watched and a save never starts a reload.
import fs from 'node:fs';
import path from 'node:path';
import { VAULT_KEY_FILE } from './flow-vault.mjs';
import { SESSION_FILE } from './offline-state.mjs';

// Folders that hold nothing but runtime data: file bytes, endpoint keys, built scripts and traces.
const FOLDERS = new Set(['blobs', 'azure-endpoints', 'connector-scripts', 'traces']);
// Folders that an export may have as well (an enhanced site keeps its records in Assets/): only the files of the caches.
const CACHE_FILE = /^cache[\\/](?:solution-sources|portal-sources|solution-discovery)\.json(?:\.|$)/;
const ASSET_FILE =
  /^assets[\\/](?:manifest\.json$|[\da-f]{64}\.bin$|[\da-f-]{36}\.tmp$|staging-[\da-f-]{36}(?:[\\/]|$))/;
const EVIDENCE = /^evidence[\\/]latest(?:[\\/]|$)/;
// The vault key and the local certificate, with their temporary files.
const KEY_FILES = [VAULT_KEY_FILE, 'dataverse-ca.pem', 'dataverse-ca.crt'];
// What a storage root holds (storage-local-disk.mjs). The root itself may be the state folder or one with sources.
const STORAGE_ROOT_CONTENT = ['objects', 'staging', 'tmp', 'index.json'];

const key = (file) => path.resolve(file).toLowerCase();
/** The file as given and with its folder resolved: a watcher reports either spelling. */
function spellings(file) {
  const given = path.resolve(file);
  try {
    return [
      ...new Set([key(given), key(path.join(fs.realpathSync.native(path.dirname(given)), path.basename(given)))]),
    ];
  } catch {
    return [key(given)];
  }
}
const below = (file, folder) => file.startsWith(folder + path.sep);
/** The file itself and its companions: record pages, lock, journal and temporary files are named `<file>.<suffix>`. */
const isOrBeside = (file, written) => file === written || file.startsWith(written + '.');

function besideState(relative) {
  const [first] = relative.split(path.sep);
  return (
    FOLDERS.has(first) ||
    CACHE_FILE.test(relative) ||
    ASSET_FILE.test(relative) ||
    EVIDENCE.test(relative) ||
    KEY_FILES.some((name) => isOrBeside(relative, name)) ||
    SESSION_FILE.test(relative)
  );
}

/**
 * Whether Mirage writes `file` itself: the state file and the pack DATA files (`files`) with their companions, the
 * content of the storage roots (relative to the state folder), and the caches, keys and run data in the folder of the state file.
 */
export function stateOutputFilter({ stateFile = null, files = [], storageRoots = [] }) {
  const written = [stateFile, ...files].filter(Boolean).flatMap(spellings);
  const folders = stateFile ? spellings(stateFile).map((file) => path.dirname(file)) : [];
  const stored = storageRoots.flatMap((root) =>
    STORAGE_ROOT_CONTENT.flatMap((name) => spellings(path.resolve(path.dirname(stateFile), root, name))),
  );
  return (candidate) => {
    const file = key(candidate);
    if (written.some((item) => isOrBeside(file, item))) return true;
    if (stored.some((item) => file === item || below(file, item))) return true;
    const folder = folders.find((item) => below(file, item));
    return Boolean(folder) && besideState(file.slice(folder.length + 1));
  };
}
