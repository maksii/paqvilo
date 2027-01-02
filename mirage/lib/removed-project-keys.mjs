// Keys that a Mirage project file no longer has. A file that still uses one is refused in every version, also in version 1,
// which ignores unknown keys: without its settings it would run as another project.

/** What to do about a removed key in a project document, or null when it uses none. `name` is the file to name. */
export function removedProjectKey(document, name = '') {
  if (document?.catalogue === undefined) return null;
  const place = name ? ` in ${name}` : '';
  return `The project key 'catalogue'${place} was removed: rename it to 'extends' and keep its value.`;
}

/** Refuses a project document that uses a removed key and names the key to use. */
export function refuseRemovedProjectKeys(document, name) {
  const message = removedProjectKey(document, name);
  if (message) throw new Error(message);
}
