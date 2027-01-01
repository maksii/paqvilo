import { DataError } from './data-error.mjs';

/** A scene ID is one pack-defined path segment, never a dot segment or a URL. */
export const SCENE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export function checkedSceneId(id) {
  if (typeof id !== 'string' || !SCENE_ID.test(id))
    throw new TypeError('Expected a scene ID from paqvilo mirage scene list.');
  return id;
}

// A function or symbol would disappear in JSON, turning a conditional start into an unconditional one.
export function assertExpectedRunId(id) {
  if (id != null && (typeof id !== 'string' || !id.trim()))
    throw new DataError('expectedRunId must be a run ID or null.');
}
