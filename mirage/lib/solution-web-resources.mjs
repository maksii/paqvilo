import { readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';

/** The entry of a folder with this name; Dataverse finds a web resource by its name in any letter case. */
function entryNamed(folder, name) {
  let entries;
  try {
    entries = readdirSync(folder);
  } catch {
    return null;
  }
  const entry = entries.includes(name)
    ? name
    : entries.find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return entry ? path.join(folder, entry) : null;
}

function fileIn(folder, segments) {
  const top = entryNamed(folder, 'WebResources');
  const file = top && segments.reduce((current, segment) => current && entryNamed(current, segment), top);
  if (!file) return null;
  try {
    const relative = path.relative(realpathSync(top), realpathSync(file));
    return relative.startsWith('..') || path.isAbsolute(relative) ? null : file;
  } catch {
    return null;
  }
}

/**
 * The unpacked source file of a Solution web resource, or null. A selected root can hold several Solutions; of the
 * Solutions that carry the resource the last one wins, as for every other component. A packed Solution (ZIP) has no file.
 */
export function solutionWebResourceFile(metadata, name) {
  const segments = String(name ?? '')
    .replace(/^\/+/, '')
    .split('/');
  if (segments.some((segment) => !segment || segment.startsWith('.') || /[\\:\0]/.test(segment))) return null;
  const layers = (metadata?.layers ?? []).filter(({ type }) => type === 'directory').map(({ dir }) => dir);
  const roots = (metadata?.roots ?? []).filter((root) => !layers.includes(root));
  for (const folder of [...roots, ...layers].toReversed()) {
    const file = fileIn(folder, segments);
    if (file) return file;
  }
  return null;
}

/** The name in an address of a web resource: /WebResources/name (forms), /_webresource/name (portal) or $webresource:name. */
export const webResourceName = (address) =>
  /^(?:\/?(?:_webresource|webresources)\/|\$webresource:)([^?#]+)/i.exec(String(address ?? '').trim())?.[1] ?? null;
