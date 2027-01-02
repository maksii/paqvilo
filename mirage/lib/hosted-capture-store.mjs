// The captures of `paqvilo mirage capture-configuration`: one file per site and environment in the ignored .paqvilo folder
// of the catalogue. A capture holds no secret. It holds a hash of each one, made with a key that lies in a file beside it.
import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readIfPresent } from '../../lense/local-file.mjs';

const FOLDER = 'hosted-configuration';
const KEY_FILE = 'hash.key';
const KEY_BYTES = 32;
// The version of a configuration capture. It holds of each record what is compared and what a new one needs, which lists
// are complete, and the links of page rules and website access in both data models. A secret, also one that only the export
// declares, is a hash, and the capture names the key of its hashes. Raise the version when what a capture holds or how a
// secret is told changes: a capture of another version is taken again.
export const CAPTURE_VERSION = 10;
/** The captures of `capture-configuration`, and those of the rows that `capture-data` reads. */
const CONFIGURATION = Object.freeze({
  folder: FOLDER,
  version: CAPTURE_VERSION,
  parts: ['records', 'fields', 'variables'],
  command: 'capture-configuration',
});
export const ROWS = Object.freeze({
  folder: 'hosted-data',
  // The version of a capture of rows, whose values are judged by the name of their row, declared or not. Raise it when what
  // the capture holds or how a secret is told changes.
  version: 3,
  parts: ['datasets', 'notReadable'],
  command: 'capture-data',
});

const fileName = (name) => encodeURIComponent(name).replace(/^\./, '%2E');
/** The file of the capture of one environment; `stateDir` is the .paqvilo folder of the catalogue. */
const captureFile = (stateDir, { folder }, site, environment) =>
  path.join(stateDir, folder, fileName(site), `${fileName(environment)}.json`);

/** Every file that a comparison of these environments can read here: both captures of each, and the key of the hashes. */
export const captureFiles = (stateDir, site, environments) => [
  path.join(stateDir, FOLDER, KEY_FILE),
  ...environments.flatMap((environment) =>
    [CONFIGURATION, ROWS].map((store) => captureFile(stateDir, store, site, environment)),
  ),
];

function writePrivate(file, content) {
  const staged = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(staged, content, { mode: 0o600 });
    fs.renameSync(staged, file);
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

/**
 * The key of this folder, or null when it has none: `hash(text)` hashes a text with it, and `id` tells it from another
 * key. A capture names the key of its hashes by that.
 */
export function valueHash(stateDir, { create = false } = {}) {
  const file = path.join(stateDir, FOLDER, KEY_FILE);
  let key = readIfPresent(file);
  if (key?.length !== KEY_BYTES) {
    if (!create) return null;
    key = randomBytes(KEY_BYTES);
    writePrivate(file, key);
  }
  const hash = (text) => createHmac('sha256', key).update(text).digest('hex');
  return { hash, id: hash('paqvilo: the key of this capture').slice(0, 16) };
}

export function writeCapture(stateDir, capture, store = CONFIGURATION) {
  const file = captureFile(stateDir, store, capture.site, capture.environment);
  writePrivate(file, JSON.stringify(capture, null, 2) + '\n');
  return file;
}

const unusable = (message) => Object.assign(new Error(message), { code: 'unusable_capture' });

/** The origin of the portal of each environment of a selected site, as a capture of it states it. */
export const portalOrigins = ({ site, envName, origin }) => ({
  ...Object.fromEntries(Object.entries(site.environments).map(([name, { url }]) => [name, new URL(url).origin])),
  [envName]: origin,
});

/**
 * Why a website is not that of the selected environment, or null: it has the ID that the export states, or the address of
 * the environment. An export without an ID rules nothing out.
 */
export function otherWebsite({ id, domain }, { portal, exportedId }) {
  const host = domain && URL.parse(/^https?:\/\//i.test(domain) ? domain : `https://${domain}`)?.host;
  if (!exportedId || id === exportedId || host === new URL(portal).host) return null;
  return `the website ${id}, which is neither that of the export (${exportedId}) nor one with the address ${portal}`;
}

/** Refuses a capture of another website than that of its environment (otherWebsite). */
export function assertOwnWebsite({ website, portal, file }, exportedId, { command } = CONFIGURATION) {
  const other = otherWebsite(website, { portal, exportedId });
  if (other) throw unusable(`The capture ${file} is of ${other}. Take it again with ${command}.`);
}

/**
 * The capture of an environment, or null when none was taken. One of another site, environment or portal address is
 * refused: two environments can share a file where letter case does not count, and an address can have changed since.
 */
export function readCapture(stateDir, { site, environment, portal }, store = CONFIGURATION) {
  const file = captureFile(stateDir, store, site, environment);
  const bytes = readIfPresent(file);
  if (!bytes) return null;
  let capture;
  try {
    capture = JSON.parse(bytes.toString('utf8'));
  } catch {
    capture = null;
  }
  const isWhole =
    capture?.version === store.version &&
    Number.isFinite(Date.parse(capture.capturedAt)) &&
    ['website', ...store.parts].every((part) => capture[part] && typeof capture[part] === 'object');
  if (!isWhole)
    throw unusable(`The capture ${file} is damaged or of another version. Take it again with ${store.command}.`);
  if (capture.site !== site || capture.environment !== environment || capture.portal !== portal)
    throw unusable(
      `The capture ${file} is of ${capture.site}/${capture.environment} at ${capture.portal}, not of ${site}/${environment} at ${portal}. Take it again with ${store.command}.`,
    );
  return { ...capture, file };
}
