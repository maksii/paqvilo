// The files of an import are kept as a layer, and an update adds one. A former layer of the same Solution is needed only while it
// has something that the new files do not say: a file, a component or a root component. It goes when it has nothing of this, so
// that a Solution can be imported as often as you like within the limits of dataverse-solution-assets.mjs.
import { mergeSolutionXml } from './dataverse-solution-components.mjs';
import { descendants, parseSolutionXml } from './solution-xml.mjs';

const lower = (value) => String(value ?? '').toLowerCase();
const guid = (value) => lower(value).replace(/[{}]/g, '');

// The XML in one form, whatever the order of its elements and attributes.
function plain(node) {
  const attributes = Object.entries(node.attrs)
    .map(([name, value]) => [name, String(value)])
    .toSorted(([left], [right]) => (left < right ? -1 : 1));
  const children = node.children.map(plain).toSorted((left, right) => (left < right ? -1 : 1));
  return JSON.stringify([node.name, attributes, node.text.trim(), children]);
}

// The merge replaces a list of root components as a whole, so these are compared one by one.
const rootKeys = (document) =>
  descendants(document, 'RootComponent').map(
    ({ attrs }) => `${attrs.type}|${guid(attrs.id) || lower(attrs.schemaName)}`,
  );

function saysAll(later, earlier) {
  if (later.equals(earlier)) return true;
  const [now, before] = [later, earlier].map((data) => parseSolutionXml(data.toString('utf8')));
  const roots = new Set(rootKeys(now));
  if (now.name !== before.name || !rootKeys(before).every((key) => roots.has(key))) return false;
  return plain(mergeSolutionXml(before, now)) === plain(now);
}

function isCovered(layer, files) {
  const pairs = layer.entries.map((entry) => [entry, files.get(lower(entry.name))]);
  if (pairs.some(([, file]) => !file)) return false;
  try {
    return pairs.every(
      ([{ name, content }, file]) => !/\.xml$/i.test(name) || saysAll(file, Buffer.from(content, 'base64')),
    );
  } catch {
    return false; // a file that is no XML is kept
  }
}

/** Drops the layers of the Solution that the files `entries` ({ name, data }) of its new import say everything of. */
export function dropCoveredAssetLayers(state, solutionId, entries) {
  const assets = state.dataverse?.solutionAssets;
  if (!assets?.layers.length) return;
  const files = new Map(entries.map(({ name, data }) => [lower(name), Buffer.from(data)]));
  const layers = assets.layers.filter(
    (layer) => guid(layer.ownerSolutionId) !== guid(solutionId) || !isCovered(layer, files),
  );
  if (layers.length < assets.layers.length) state.dataverse.solutionAssets = { ...assets, layers };
}
