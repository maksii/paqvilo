import path from 'node:path';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

/** True for a `pages` file that computes its record patches (an ES module) instead of listing them (JSON or YAML). */
export const isPagesModule = (file) => /\.mjs$/i.test(file);

const failure = (file, profile, reason, cause) =>
  Object.assign(new Error(`Deployment profile '${profile}' pages module ${path.basename(file)} ${reason}`, { cause }), {
    status: 400,
    code: 'InvalidDeploymentProfile',
  });

/**
 * The function a registered pages module default-exports. Like a data pack, the module is project code that runs with
 * this process's rights: only a path the configuration names is imported. An edited module is imported again.
 */
export async function loadPagesModule(file, profile) {
  let imported;
  try {
    const url = pathToFileURL(file);
    url.searchParams.set(
      'content',
      createHash('sha256')
        .update(await fs.readFile(file))
        .digest('hex')
        .slice(0, 16),
    );
    imported = await import(url.href);
  } catch (error) {
    throw failure(file, profile, `could not be loaded: ${error?.message ?? error}`, error);
  }
  if (typeof imported.default !== 'function')
    throw failure(file, profile, 'must default-export a function that returns the record patches.');
  return imported.default;
}

/**
 * Runs the module on the portal imported so far and answers its patches as plain JSON data, checked by `validate` as
 * the content of a JSON profile is.
 */
export async function pagesModulePatches(file, { profile, portal, validate }) {
  const compute = await loadPagesModule(file, profile);
  try {
    const patches = JSON.parse(JSON.stringify((await compute({ portal, profile })) ?? null));
    if (!patches || typeof patches !== 'object' || Array.isArray(patches))
      throw new TypeError('it must return an object that maps table names to arrays of record patches.');
    validate(patches);
    return patches;
  } catch (error) {
    throw failure(file, profile, `failed: ${error?.message ?? error}`, error);
  }
}
