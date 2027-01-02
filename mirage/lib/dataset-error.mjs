// Stable codes of the errors that selecting, generating and merging a dataset raises (mirage/docs/data-packs.md).
export const DATASET_ERRORS = Object.freeze({
  packUnknown: 'DATASET_PACK_UNKNOWN',
  sliceUnknown: 'DATASET_SLICE_UNKNOWN',
  profileUnknown: 'DATASET_PROFILE_UNKNOWN',
  ambiguous: 'DATASET_PACK_AMBIGUOUS',
  invalid: 'DATASET_INVALID',
  keyMissing: 'DATASET_KEY_MISSING',
  keyConflict: 'DATASET_KEY_CONFLICT',
  entitySetConflict: 'DATASET_ENTITY_SET_CONFLICT',
  lookup: 'DATASET_LOOKUP_UNRESOLVED',
  schema: 'DATASET_SCHEMA_VIOLATION',
  conflict: 'DATASET_SLICE_CONFLICT',
  membership: 'DATASET_MEMBERSHIP_INVALID',
});

export const datasetError = (code, message, details) =>
  Object.assign(new Error(message), { code, ...(details ? { details } : {}) });

// Stored rows are plain data. A function, a symbol or a live object has no copy.
function assertCopyable(value, path) {
  try {
    structuredClone(value);
  } catch (error) {
    const inner = value && typeof value === 'object' ? Object.entries(value) : [];
    for (const [key, child] of inner)
      assertCopyable(child, Array.isArray(value) ? `${path}[${key}]` : `${path}${path && '.'}${key}`);
    throw Object.assign(
      datasetError(DATASET_ERRORS.invalid, `Dataset value ${path} is not plain data (${error.message}).`, { path }),
      { cause: error },
    );
  }
}

/** Run a merge of `fragment`; a value of it that cannot be copied is named by its path. */
export function withCopyableFragment(fragment, run) {
  try {
    return run();
  } catch (error) {
    // Looked for only now: a merge that succeeds has copied every value.
    if (error?.name === 'DataCloneError') assertCopyable(fragment, '');
    throw error;
  }
}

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
