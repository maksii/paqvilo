// The plug-in type an exported custom API names as its main operation: the <plugintypeid> element of customapi.xml, which
// holds a nested <plugintypeexportkey> or a nested <plugintypeid>
// (https://learn.microsoft.com/power-apps/developer/data-platform/create-custom-api-solution).
import path from 'node:path';
import { child, childText, parseSolutionXml } from './solution-xml.mjs';
import { solutionLayerFiles } from './solution-content-fingerprint.mjs';

const UNKNOWN = 'CUSTOM_API_PLUGIN_TYPE_UNKNOWN';
const canonical = (value) =>
  String(value ?? '')
    .trim()
    .replace(/[{}]/g, '')
    .toLowerCase();

/**
 * The id of the plug-in type `root` (the customapi element) names, or null when it names none. An export key is looked
 * up in `types` (importSolutionPlugins); a key no type states is taken as the id of the type.
 */
export function customApiPluginTypeId(root, types = []) {
  const node = child(root, 'plugintypeid');
  if (!node) return null;
  const key = canonical(childText(node, 'plugintypeexportkey'));
  if (key) return types.find((type) => type.exportKey === key)?.id ?? key;
  return canonical(childText(node, 'plugintypeid') || (node.children.length ? '' : node.text)) || null;
}

function customApiFiles(layer) {
  try {
    return solutionLayerFiles(layer, /^customapis$/i).filter((file) =>
      /^[^/]+\/[^/]+\/customapi\.xml$/i.test(file.name),
    );
  } catch {
    // The reader of the custom APIs reports a layer it cannot open (SOLUTION_LAYER_COMPONENTS_UNREADABLE).
    return [];
  }
}

function customApiRoot(file) {
  try {
    return parseSolutionXml(file.read().toString('utf8'));
  } catch {
    // The start refuses a definition that cannot be read, and names it.
    return null;
  }
}

/** One finding for each custom API of the Solution `layers` whose plug-in type is not among `types`; the last layer wins. */
export function unknownPluginTypeFindings(layers, types = []) {
  const known = new Set(types.map((type) => type.id));
  const apis = new Map();
  for (const layer of layers)
    for (const file of customApiFiles(layer)) {
      const root = customApiRoot(file);
      const customApi = root?.attrs.uniquename ?? file.name.split('/')[1];
      if (root) apis.set(customApi.toLowerCase(), { customApi, file, layer, root });
    }
  return [...apis.values()].flatMap(({ customApi, file, layer, root }) => {
    const pluginTypeId = customApiPluginTypeId(root, types);
    if (!pluginTypeId || known.has(pluginTypeId)) return [];
    return [
      {
        code: UNKNOWN,
        severity: 'warning',
        customApi,
        pluginTypeId,
        sourceFile: layer.type === 'zip' ? `${layer.dir}!/${file.name}` : path.join(layer.dir, file.name),
        message: `The custom API ${customApi} names the plug-in type ${pluginTypeId}, which no selected Solution holds. A call answers 501 until a Solution or data pack adds the type, or a customApis handler implements the custom API.`,
      },
    ];
  });
}

/** Whether a finding says that a custom API names an unknown plug-in type. */
export const isUnknownPluginType = (finding) => finding.code === UNKNOWN;

/**
 * The findings without those about a custom API that the organization answers all the same: a `plugintype` row (`types`)
 * supplies the type, or a pack handler (`handlers`, by custom API name) replaces the main operation.
 */
export function withoutAnsweredApis(diagnostics, { types = [], handlers = new Map() }) {
  if (!diagnostics.some(isUnknownPluginType)) return diagnostics;
  const supplied = new Set(types.map((row) => canonical(row.plugintypeid)));
  const handled = new Set([...handlers.keys()].map((name) => name.toLowerCase()));
  return diagnostics.filter(
    (finding) =>
      !isUnknownPluginType(finding) ||
      !(supplied.has(finding.pluginTypeId) || handled.has(finding.customApi.toLowerCase())),
  );
}
