// The bytes of the plug-in assemblies that a Solution registers: read from its files, checked against the registration and
// added to the facts of importSolutionPlugins. A Solution source and an imported archive use the same functions.
import { InvalidAssembly, inspectAssembly } from './clr-assembly-reader.mjs';
import { pluginUnsupported } from './plugin-message-admission.mjs';

export const ASSEMBLY_LIMIT = 16 * 1024 * 1024;

/** The file that a registration names for its assembly, relative to the Solution; empty without one. */
export const assemblyFileName = (assembly) =>
  String(assembly.binaryPath ?? '')
    .replaceAll('\\', '/')
    .replace(/^\/+/, '');

/** The exported file: { bytes, facts } or { problem: [code, message] }. `layerFiles(layer)` maps lower-case names to files. */
export function readExportedAssembly(layers, layerFiles, assembly, name) {
  const key = name.toLowerCase();
  const owner = layers.find((layer) => layer.documents?.some((document) => document.file === assembly.sourceFile));
  const entry = (owner ? [owner] : [...layers].reverse()).map((layer) => layerFiles(layer).get(key)).find(Boolean);
  if (!entry)
    return {
      problem: [
        'PLUGIN_ASSEMBLY_CONTENT_MISSING',
        `The exported assembly file ${name} is not in the Solution source; its steps need uploaded content or a trusted descriptor to run.`,
      ],
    };
  let bytes, facts;
  try {
    bytes = entry.read(ASSEMBLY_LIMIT);
    facts = inspectAssembly(bytes);
  } catch (error) {
    const reason = error instanceof InvalidAssembly ? 'is not a .NET assembly' : `cannot be read (${error.message})`;
    return { problem: ['PLUGIN_ASSEMBLY_CONTENT_INVALID', `The exported assembly file ${name} ${reason}.`] };
  }
  if (
    String(facts.name).toLowerCase() !== String(assembly.name).toLowerCase() ||
    (assembly.version && facts.version !== assembly.version)
  )
    return {
      problem: [
        'PLUGIN_ASSEMBLY_CONTENT_INVALID',
        `The exported assembly file ${name} is ${facts.name} ${facts.version}, not the registered ${assembly.name} ${assembly.version ?? ''}.`.trimEnd(),
      ],
    };
  return { bytes, facts };
}

export const stepTypeName = (step) =>
  String(step.typeName ?? '')
    .split(',')[0]
    .trim();

// A registration whose type the file does not define (the exported file is older than its step registrations) could only
// fail to load at its first run; it is unsupported from the start, with the reason, so mode selection skips it.
function markStepsMissingFromAssembly(plugins, assembly, { facts, local, name }) {
  const defined = new Set(facts.types.map((type) => type.fullName));
  for (const step of plugins.steps ?? []) {
    const typeName = stepTypeName(step);
    if (step.assemblyId !== assembly.id || !typeName || defined.has(typeName)) continue;
    step.typeMissingFrom = local ? local.file : name;
    if (local) step.typeMissingBuild = true;
    step.unsupported = pluginUnsupported(step);
    plugins.diagnostics.push({
      code: 'PLUGIN_TYPE_NOT_IN_ASSEMBLY',
      stepId: step.id,
      assemblyId: assembly.id,
      sourceFile: step.sourceFile ?? null,
      message: step.unsupported,
    });
  }
}

/** Adds the bytes of an assembly to its registration and marks the steps whose type they do not define. */
export function addAssemblyContent(plugins, assembly, { bytes, facts, local, name }) {
  assembly.content = Buffer.from(bytes).toString('base64');
  markStepsMissingFromAssembly(plugins, assembly, { facts, local, name });
}

export function reportAssemblyProblem(plugins, assembly, [code, message]) {
  plugins.diagnostics.push({ code, assemblyId: assembly.id, sourceFile: assembly.sourceFile ?? null, message });
}
