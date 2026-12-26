// The plug-in type an exported custom API names as its main operation: the <plugintypeid> element of customapi.xml. An export
// writes a nested <plugintypeexportkey>, which is the id of the plug-in type; a nested <plugintypeid> is read too
// (https://learn.microsoft.com/power-apps/developer/data-platform/create-custom-api-solution).
import path from 'node:path';
import { child, childText, parseSolutionXml, serializeXml } from './solution-xml.mjs';
import { solutionLayerFiles } from './solution-content-fingerprint.mjs';
import { parsePluginDocument } from './exported-plugins.mjs';
import { DataError } from './data-error.mjs';

const UNKNOWN = 'CUSTOM_API_PLUGIN_TYPE_UNKNOWN';
const canonical = (value) =>
  String(value ?? '')
    .trim()
    .replace(/[{}]/g, '')
    .toLowerCase();

/**
 * How `root` (the customapi element) names its plug-in type: `{ id }` for a nested <plugintypeid>, which wins over a key,
 * or the element's own text; `{ key }` for an export key, as written. Null when it names none. An empty key names none here:
 * the platform binds such a custom API to an unrelated plug-in type, which is deliberately not copied.
 */
function pluginTypeReference(root) {
  const node = child(root, 'plugintypeid');
  if (!node) return null;
  const id = canonical(childText(node, 'plugintypeid') || (node.children.length ? '' : node.text));
  if (id) return { id };
  const key = childText(node, 'plugintypeexportkey');
  return key ? { key } : null;
}

/** The id of the plug-in type `root` (the customapi element) names, or null when it names none. */
export function customApiPluginTypeId(root) {
  const reference = pluginTypeReference(root);
  return reference && (reference.id ?? canonical(reference.key));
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
    const pluginTypeId = customApiPluginTypeId(root);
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

const CUSTOM_API_FILE = /^customapis\/[^/]+\/customapi\.xml$/i;
const PLUGIN_TYPE_FILE = /^(?:customizations\.xml|PluginAssemblies\/.+\.xml)$/i;
const PLUGIN_PACKAGE_FILE = /^pluginpackages\//i;
const PLUGIN_TYPE_COMPONENT = '90';
const FAULT_TYPE = 'System.ServiceModel.FaultException`1[Microsoft.Xrm.Sdk.OrganizationServiceFault]';

/**
 * The ids of the plug-in types that the files of Solution archives (`{ name, data }`) register, or null when the files do not
 * tell: a plug-in package names its types only in its assemblies.
 */
export function archivePluginTypeIds(entries) {
  if (entries.some((entry) => PLUGIN_PACKAGE_FILE.test(entry.name))) return null;
  return entries
    .filter((entry) => PLUGIN_TYPE_FILE.test(entry.name))
    .flatMap((entry) => {
      try {
        return parsePluginDocument(entry.data.toString('utf8')).types.map((type) => type.id);
      } catch {
        // The import has already refused a malformed file with plug-in registrations; another one registers no type.
        return [];
      }
    });
}

// An import refused as recorded. The message of a failed import job names the exception; the fault detail that follows it on
// the platform is not reproduced.
function refusal(text, status, code, innerCode) {
  const error = new DataError(text, status, code, { innerCode });
  error.jobMessage = `Exception type: ${FAULT_TYPE}\r\nMessage: ${text}`;
  return error;
}

const emptyElement = ({ name, attrs }) =>
  serializeXml({ name, attrs, text: '', children: [] }).replace(`></${name}>`, ' />');

// The <MissingDependency> elements of solution.xml in which a custom API requires a plug-in type that is not `known`.
function missingPluginTypes(manifest, known) {
  const listed = child(child(manifest, 'SolutionManifest') ?? manifest, 'MissingDependencies')?.children ?? [];
  return listed
    .map((node) => ({ required: child(node, 'Required'), dependent: child(node, 'Dependent') }))
    .filter(
      ({ required, dependent }) =>
        required?.attrs.type === PLUGIN_TYPE_COMPONENT &&
        dependent?.attrs.type?.toLowerCase() === 'customapi' &&
        !known.has(canonical(required.attrs.id)),
    );
}

/**
 * Refuses an import whose custom APIs name a plug-in type that is not `known` (a Set of ids), with the recorded answers: the
 * missing dependencies solution.xml lists come first, then each reference. `entries` are the files of the archive.
 */
export function assertImportedPluginTypes({ solution, manifest, entries, known }) {
  const missing = missingPluginTypes(manifest, known);
  if (missing.length) {
    const rows = missing.map(
      ({ required, dependent }) =>
        `<MissingDependency canResolveMissingDependency="False">${emptyElement(required)}${emptyElement(dependent)}</MissingDependency>`,
    );
    throw refusal(
      `Solution manifest import: FAILURE: The following solution cannot be imported: ${solution}. Some dependencies are missing. The missing dependencies are : <MissingDependencies canResolveAllMissingDependencies="False">${rows.join('')}</MissingDependencies> , ProductUpdatesOnly : False`,
      500,
      'InvalidRequest',
      '0x80048033',
    );
  }
  for (const file of entries.filter((entry) => CUSTOM_API_FILE.test(entry.name))) {
    const root = customApiRoot({ read: () => file.data });
    const reference = root && pluginTypeReference(root);
    if (!reference || known.has(reference.id ?? canonical(reference.key))) continue;
    if (reference.id)
      throw refusal(`Entity 'PluginType' With Id = ${reference.id} Does Not Exist`, 404, 'NotFound', '0x80040217');
    throw refusal(
      `Lookup value <plugintypeexportkey>${reference.key}</plugintypeexportkey> is not resolvable`,
      400,
      'InvalidRequest',
      '0x80040216',
    );
  }
}
