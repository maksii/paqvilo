// The `content` of a web resource that came from a solution. Its row holds no bytes: a read takes them from the imported
// solution or the Solution source, so state stays small and a changed source file is read as it is now. A write stores
// its own content in the row, which then wins.
import fs from 'node:fs';
import path from 'node:path';
import { readSolutionAssetEntries } from './dataverse-solution-assets.mjs';

const lower = (value) => String(value ?? '').toLowerCase();

// An exported solution names the file after the web resource and its id. An unpacked one keeps the web resource's own name,
// and a YAML repository a folder per id.
function isContentOf(row, name) {
  const file = lower(name);
  const id = lower(row.webresourceid);
  if (!file.startsWith('webresources/')) return false;
  if (file.startsWith(`webresources/${id}/`)) return !/\.ya?ml$/.test(file);
  return file === `webresources/${lower(row.name)}` || file.endsWith(id);
}

function* filesBelow(dir, relative) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(dir, relative), { withFileTypes: true });
  } catch {
    return; // a source without web resources
  }
  for (const entry of entries) {
    const name = `${relative}/${entry.name}`;
    if (entry.isDirectory()) yield* filesBelow(dir, name);
    else if (entry.isFile()) yield name;
  }
}

// The content of each of `rows` that the source `layer` has a file for, as [row, base64].
function contentsIn(layer, rows) {
  try {
    if (layer.type === 'zip') {
      const entries = readSolutionAssetEntries(fs.readFileSync(layer.dir), {
        include: (name) => rows.some((row) => isContentOf(row, name)),
      });
      return rows
        .map((row) => [row, entries.find(({ name }) => isContentOf(row, name))])
        .filter(([, entry]) => entry)
        .map(([row, entry]) => [row, entry.data.toString('base64')]);
    }
    if (!fs.statSync(layer.dir).isDirectory()) return [];
    const folder = fs.readdirSync(layer.dir).find((name) => lower(name) === 'webresources');
    const names = folder ? [...filesBelow(layer.dir, folder)] : [];
    return rows
      .map((row) => [row, names.find((name) => isContentOf(row, name))])
      .filter(([, name]) => name)
      .map(([row, name]) => [row, fs.readFileSync(path.join(layer.dir, name)).toString('base64')]);
  } catch {
    return []; // the source moved or is being written: the row reads without content, as before
  }
}

/** The content (base64) of the web resources `rows` in the files of the source `layers`, by id; the last layer wins. */
export function sourceContents(layers, rows) {
  const found = new Map();
  for (const layer of (layers ?? []).toReversed()) {
    const missing = rows.filter((row) => !found.has(lower(row.webresourceid)));
    if (!missing.length) break;
    for (const [row, content] of contentsIn(layer, missing)) found.set(lower(row.webresourceid), content);
  }
  return found;
}

/** The content (base64) of a web resource whose row holds none, or null. */
export function contentOf(api, row) {
  for (const layer of (api.store.state.dataverse?.solutionAssets?.layers ?? []).toReversed()) {
    const entry = layer.entries.find(({ name }) => isContentOf(row, name));
    if (entry) return entry.content;
  }
  const schema = typeof api.schema === 'function' ? api.schema() : api.schema;
  return sourceContents(schema?.layers, [row]).get(lower(row.webresourceid)) ?? null;
}

export const EXTENSION = {
  name: 'dataverse-web-resource-content',
  install(api) {
    api.recordHooks?.add('project', (_c, mapping, formatted) => {
      if (mapping.logicalName !== 'webresource' || formatted.content !== null) return;
      const id = lower(formatted.webresourceid);
      const row = api.store.tableRows('webresource').find((item) => lower(item.webresourceid) === id);
      if (row?.name) formatted.content = contentOf(api, row);
    });
  },
  describe: () => ({
    name: 'dataverse-web-resource-content',
    version: 1,
    kind: 'dataverse-extension',
    level: 'behaviour',
    requires: [],
    principal: 'caller',
    stateOwner: 'store',
    lifecycle: 'per-request',
  }),
};
