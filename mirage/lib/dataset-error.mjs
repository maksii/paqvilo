// Stable codes of the errors that selecting, generating and merging a dataset raises (mirage/docs/data-packs.md).
export const DATASET_ERRORS = Object.freeze({
  packUnknown: 'DATASET_PACK_UNKNOWN',
  sliceUnknown: 'DATASET_SLICE_UNKNOWN',
  profileUnknown: 'DATASET_PROFILE_UNKNOWN',
  ambiguous: 'DATASET_PACK_AMBIGUOUS',
  invalid: 'DATASET_INVALID',
  keyMissing: 'DATASET_KEY_MISSING',
  lookup: 'DATASET_LOOKUP_UNRESOLVED',
  schema: 'DATASET_SCHEMA_VIOLATION',
  conflict: 'DATASET_SLICE_CONFLICT',
  membership: 'DATASET_MEMBERSHIP_INVALID',
});

export const datasetError = (code, message, details) =>
  Object.assign(new Error(message), { code, ...(details ? { details } : {}) });

/** Run a merge; an error without a code of its own (a malformed fragment) gets DATASET_INVALID. */
export function withDatasetCode(run) {
  try {
    return run();
  } catch (error) {
    if (error instanceof Error && error.code === undefined) error.code = DATASET_ERRORS.invalid;
    throw error;
  }
}

/** A readable list for a message: the names, or "none". */
export const nameList = (names) => names.join(', ') || 'none';
