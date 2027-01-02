// The processes of a Solution source. An unpacked Solution has a Workflows/<name>.data.xml for each, a Solution ZIP a
// <Workflow> element in customizations.xml. The readers of processes get both as files beside the XAML and JSON files.
import { solutionLayerFiles } from './solution-content-fingerprint.mjs';
import { childText, descendants, serializeXml } from './solution-xml.mjs';

/** The processes that a customizations document holds, for the facts of the document `source`: { file, source, xml }. */
export function processesIn(root, source) {
  // A definition with a file of its own is read from there.
  if (root.name !== 'ImportExportXml') return [];
  return descendants(root, 'Workflow').map((node) => {
    const member = childText(node, 'JsonFileName') || childText(node, 'XamlFileName') || node.attrs.WorkflowId;
    return { file: String(member).split(/[\\/]/).pop(), source, xml: serializeXml(node) };
  });
}

/** The processes in the documents of a scanned layer, or those that a layer of a schema carries; undefined without one. */
export function processesOf(layer) {
  if (!Array.isArray(layer.documents)) return layer.processes;
  const found = layer.documents.flatMap(({ facts }) => facts?.processes ?? []);
  return found.length ? found : undefined;
}

/**
 * The files of the Workflows folder of a layer, and before them the definitions of its customizations document, each with
 * the name that its own file would have and that document as `source`. Throws for a layer that cannot be read.
 */
export function processFiles(layer) {
  const files = [
    ...(processesOf(layer) ?? []).map(({ file, source, xml }) => ({
      name: `Workflows/${file}.data.xml`,
      source,
      read: () => Buffer.from(xml),
    })),
    ...solutionLayerFiles(layer, /^workflows$/i).filter((file) => /^[^/]+\/[^/]+$/.test(file.name)),
  ];
  return layer.correctedFlows ? files.map((file) => correctedFile(layer, file)) : files;
}

const baseName = (file) => String(file).split(/[\\/]/).pop().toLowerCase();

/** A flow definition with the text that a correction gave it (corrections-solution.mjs); the file stays as it is. */
function correctedFile(layer, file) {
  const corrected = Object.values(layer.correctedFlows).find((flow) => baseName(flow.file) === baseName(file.name));
  return corrected ? { ...file, read: () => Buffer.from(corrected.text) } : file;
}
