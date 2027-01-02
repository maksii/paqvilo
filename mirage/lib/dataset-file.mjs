// A startup dataset in a JSON file, in the form of a data pack's fragment: `tables`, `mappings` and `provenance`.
// compare-data writes such files, and a start reads them.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { DATASET_ERRORS, datasetError } from './dataset-error.mjs';

/** What a receipt names instead of a data pack. */
export const FILE_PACK = 'dataset-file';

const shortHash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

/** The version of a dataset follows from all that a state takes of it, so that an edit by hand is another version too. */
export const contentVersion = ({ provenance: _provenance, ...content }) => shortHash(content);

/** Says whether a generated file is as it was written: of everything in it but this value itself. */
export const fileFingerprint = ({ provenance: { fingerprint: _fingerprint, ...provenance } = {}, ...content }) =>
  shortHash([provenance, content]);

/** The fragment in the file of a startup dataset, as `{ slice, version }`. */
export function readDatasetFile({ id, file }) {
  const refuse = (why, cause) =>
    Object.assign(datasetError(DATASET_ERRORS.invalid, `Dataset '${id}': the file ${file} ${why}`), { cause });
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw refuse(`cannot be read: ${error.code}.`, error);
    throw refuse('does not exist. paqvilo mirage compare-data --draft writes the file of a hostedData entry.', error);
  }
  let slice;
  try {
    slice = JSON.parse(text);
  } catch (error) {
    throw refuse(`is not JSON: ${error.message}`, error);
  }
  if (slice === null || typeof slice !== 'object' || Array.isArray(slice)) throw refuse('must hold one object.');
  return { slice, version: contentVersion(slice) };
}
