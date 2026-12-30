/** A scene ID is one pack-defined path segment, never a dot segment or a URL. */
export const SCENE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export function checkedSceneId(id) {
  if (typeof id !== 'string' || !SCENE_ID.test(id))
    throw new TypeError('Expected a scene ID from paqvilo mirage scene list.');
  return id;
}
