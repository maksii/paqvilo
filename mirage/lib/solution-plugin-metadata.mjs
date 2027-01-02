// Assemble registrations from selected Solution layers and map source files without loading the execution pipeline.
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PLATFORM_SDK_MESSAGES, SDK_MESSAGES } from './dataverse-sdk-message-catalogue.mjs';
import { assertKnownOptions } from './known-options.mjs';
import { projectOwnership } from './plugin-bypass.mjs';
import { copyStepConstructorSettings } from './plugin-constructor-configuration.mjs';
import { pluginStages as stages, pluginStepOnUpsert, pluginUnsupported } from './plugin-message-admission.mjs';
import { isManagedLayer } from './solution-managed-source.mjs';

// Every platform message with a recorded native sdkmessageid (dataverse-sdk-message-catalogue.mjs), by id.
const PLATFORM_MESSAGE_NAMES = new Map(
  Object.entries(PLATFORM_SDK_MESSAGES).map(([name, message]) => [message.id.toLowerCase(), name]),
);
// Messages whose only native sdkmessagefilter is 'none' (no table filter exists for them).
const NONE_FILTER_ONLY = new Set(['Associate', 'Disassociate']);

function importPluginRecords(records, kind, document, maps, diagnostics) {
  for (const record of records ?? []) {
    if (maps[kind].has(record.id))
      diagnostics.push({
        code: 'PLUGIN_SOURCE_LAYER_SELECTED',
        id: record.id,
        sourceFile: document.file,
        message: 'The last selected solution layer supplies this registration; deployed state is unknown.',
      });
    maps[kind].set(record.id, copyStepConstructorSettings(record, { ...record, sourceFile: document.file }));
  }
}

function importPluginDocument(document, maps, diagnostics, fingerprint) {
  const facts = document.facts.plugins;
  if (!facts) return;
  fingerprint.update(document.file).update(document.hash ?? '');
  for (const kind of Object.keys(maps)) importPluginRecords(facts[kind], kind, document, maps, diagnostics);
}

function importPluginLayer(layer, maps, diagnostics, fingerprint) {
  const prefix = layer.documents?.find((document) => document.facts?.solution?.publisherPrefix)?.facts.solution
    .publisherPrefix;
  const earlier = new Map(maps.messages);
  for (const document of layer.documents ?? []) importPluginDocument(document, maps, diagnostics, fingerprint);
  const files = new Set((layer.documents ?? []).map((document) => document.file));
  for (const message of maps.messages.values()) {
    if (!message.customProcessAction || message.name || !files.has(message.sourceFile)) continue;
    // A layer without a publisher prefix cannot name the message: the name of the earlier layer stays.
    message.name = prefix
      ? `${prefix}_${message.customProcessAction.uniqueName}`
      : (earlier.get(message.id)?.name ?? null);
  }
}

const managedRegistrations = (layers) => [
  ...new Set(
    layers
      .filter(isManagedLayer)
      .flatMap((layer) => (layer.documents ?? []).map((document) => document.facts.plugins))
      .flatMap((facts) => [...(facts?.assemblies ?? []), ...(facts?.types ?? []), ...(facts?.steps ?? [])])
      .map((fact) => fact.id),
  ),
];

// The files alone cannot tell whether a step's images reach a handler, assembly or endpoint; the operation catalogue
// decides that (plugin-step-report.mjs). Only what no configuration can run is a finding here.
function diagnoseUnsupportedPluginSteps(steps, diagnostics) {
  for (const step of steps) {
    if (step.eventHandlerId || step.enabled === false) continue;
    const message = pluginUnsupported(step, { images: true });
    if (message)
      diagnostics.push({ code: 'PLUGIN_STEP_UNSUPPORTED', stepId: step.id, sourceFile: step.sourceFile, message });
    else if (step.unfiltered === true && pluginStepOnUpsert(step))
      diagnostics.push({
        code: 'PLUGIN_STEP_UPSERT_NOT_RUN',
        severity: 'warning',
        stepId: step.id,
        sourceFile: step.sourceFile,
        message: `A step on ${step.message} runs for elastic tables only: an upsert of a standard table runs the steps of Create or Update. Register the step on these messages too, if it must run for a standard table.`,
      });
  }
}

function messageEvidence(step, sourceMessage, observedMessage, sdkMessages) {
  if (step.message) return 'exported-step';
  if (sourceMessage) return 'exported-sdk-message';
  if (!observedMessage) return 'unresolved';
  return sdkMessages[step.messageId] ? 'project-observation' : 'platform-sdk-message';
}

// `Contoso.Plugins.OrderCreate, Contoso.Plugins, Version=1.0.0.0, …`: an export writes the assembly-qualified name in a step
// and the name alone in the plug-in type.
function typeIdentity(typeName) {
  const [name, assembly, ...rest] = String(typeName ?? '')
    .split(',')
    .map((part) => part.trim());
  return {
    name,
    assembly: assembly?.toLowerCase() || null,
    version: /Version=([^,]+)/i.exec(rest.join())?.[1] ?? null,
  };
}

/**
 * The registered types that the name in a step can mean. The assembly in the name counts, and its version only between
 * assemblies of one name: an update of an assembly keeps the version of the first registration in its steps.
 */
function typesNamed(typeName, { types, assemblies }) {
  const wanted = typeIdentity(typeName);
  if (!wanted.name) return [];
  const found = [...types.values()]
    .filter((type) => type.name === wanted.name)
    .filter(({ assemblyId }) => {
      const name = assemblies.get(assemblyId)?.name.trim().toLowerCase();
      return !wanted.assembly || !name || name === wanted.assembly;
    });
  const sameVersion = found.filter(
    ({ assemblyId }) => wanted.version && assemblies.get(assemblyId)?.version === wanted.version,
  );
  return sameVersion.length === 1 ? sameVersion : found;
}

function ambiguousType(step, types, assemblies) {
  const candidates = types.map((type) => {
    const { name, version } = assemblies.get(type.assemblyId) ?? {};
    return `${type.id} (${name ?? 'unknown assembly'}${version ? ' ' + version : ''})`;
  });
  return {
    code: 'PLUGIN_STEP_TYPE_AMBIGUOUS',
    severity: 'warning',
    stepId: step.id,
    sourceFile: step.sourceFile,
    message: `The step names the plug-in type ${step.typeName}, and several registered types can be meant: ${candidates.join(', ')}. Mirage selects none of them. Export the step again with a plug-in type id that the Solution has.`,
  };
}

/** Selected solution layer order wins, with explicit provenance and no inferred deployed state. */
export function importSolutionPlugins(layers = [], { sdkMessages = {}, businessLogicOwnership = {}, ...unknown } = {}) {
  assertKnownOptions('importSolutionPlugins(layers, options)', unknown, ['sdkMessages', 'businessLogicOwnership']);
  const maps = {
    assemblies: new Map(),
    types: new Map(),
    steps: new Map(),
    messages: new Map(),
    messageFilters: new Map(),
  };
  const diagnostics = [],
    fingerprint = createHash('sha256');
  for (const layer of layers) importPluginLayer(layer, maps, diagnostics, fingerprint);
  const managed = managedRegistrations(layers);
  const steps = [...maps.steps.values()].map((exported) => {
    const registered = maps.types.get(exported.typeId);
    const namedTypes = registered ? [] : typesNamed(exported.typeName, maps);
    const type = registered ?? (namedTypes.length === 1 ? namedTypes[0] : null);
    if (namedTypes.length > 1) diagnostics.push(ambiguousType(exported, namedTypes, maps.assemblies));
    // A bare EventHandler that names no exported plug-in type of the selected layers is resolved against the organization's
    // rows (overlayRegisteredSteps: a serviceendpoint row makes it a service endpoint step, a plugintype row a plug-in step).
    // Until then it is unsupported "handler unresolved", so a missing dependency never runs as a silent pass.
    const { eventHandlerOnly, ...step } =
      !type && exported.eventHandlerOnly ? { ...exported, eventHandlerId: exported.typeId, typeId: null } : exported;
    const assembly = type && maps.assemblies.get(type.assemblyId);
    const sourceMessage = maps.messages.get(step.messageId);
    const platformName = SDK_MESSAGES[step.messageId] ?? PLATFORM_MESSAGE_NAMES.get(step.messageId);
    const observedMessage =
      sdkMessages[step.messageId] ??
      (platformName ? { name: platformName, evidence: 'platform SDK message id' } : undefined);
    const message = step.message || sourceMessage?.name || observedMessage?.name || null;
    // A Solution step file names its table in PrimaryEntity; an Associate or Disassociate step has none because those
    // messages have only the 'none' filter, so the missing binding is that filter, not an unresolved one.
    if (!step.entity && !step.messageFilterId && step.unfiltered !== true && NONE_FILTER_ONLY.has(message))
      step.unfiltered = true;
    const sourceFilter = maps.messageFilters.get(step.messageFilterId);
    const ownership = projectOwnership(businessLogicOwnership, step.id);
    const messageAvailability = sourceMessage?.availability ?? observedMessage?.availability;
    const filterAvailability =
      sourceFilter?.availability ?? observedMessage?.filterAvailability?.[step.entity ?? 'none'];
    const resolved = {
      ...step,
      ...(ownership ? { bypassOwnership: ownership } : {}),
      message,
      ...([0, 1, 2].includes(messageAvailability) ? { messageAvailability } : {}),
      ...([0, 1, 2].includes(filterAvailability) ? { filterAvailability } : {}),
      messageEvidence: messageEvidence(step, sourceMessage, observedMessage, sdkMessages),
      messageSourceFile: sourceMessage?.sourceFile ?? null,
      typeName: type?.name ?? step.typeName,
      typeId: type?.id ?? step.typeId,
      assemblyId: assembly?.id ?? type?.assemblyId ?? null,
      assemblyName: assembly?.name ?? null,
      typeSourceFile: type?.sourceFile ?? null,
      assemblySourceFile: assembly?.sourceFile ?? null,
      stageName: stages[step.stage] ?? `Stage ${step.stage ?? 'unknown'}`,
    };
    return copyStepConstructorSettings(exported, { ...resolved, unsupported: pluginUnsupported(resolved) });
  });
  // A pending EventHandler is reported where it is resolved against the organization rows (PLUGIN_STEP_UNSUPPORTED at run time).
  diagnoseUnsupportedPluginSteps(steps, diagnostics);
  fingerprint.update(JSON.stringify(sdkMessages));
  fingerprint.update(JSON.stringify(businessLogicOwnership));
  return {
    assemblies: [...maps.assemblies.values()],
    types: [...maps.types.values()],
    steps,
    // The ids of the registrations that a managed Solution has.
    ...(managed.length ? { managed } : {}),
    ...(maps.messages.size ||
    Object.values(sdkMessages).some((message) => message.availability != null || message.filterAvailability)
      ? {
          messages: [
            ...Object.entries(sdkMessages).map(([id, message]) => ({ id, ...message })),
            ...maps.messages.values(),
          ],
        }
      : {}),
    ...(maps.messageFilters.size ? { messageFilters: [...maps.messageFilters.values()] } : {}),
    diagnostics,
    fingerprint: fingerprint.digest('hex'),
  };
}

/** Resolve only an explicitly mapped, confined regular C# source file. */
export async function resolvePluginSourcePath(mapping, defaultRoot) {
  const relative = String(mapping.path ?? '').replaceAll('\\', '/');
  if (
    !relative.endsWith('.cs') ||
    path.isAbsolute(relative) ||
    relative
      .split('/')
      .some(
        (part) => !part || part === '.' || part === '..' || /^(?:\.git|\.paqvilo|node_modules|bin|obj)$/i.test(part),
      )
  )
    throw new Error('Use a relative .cs path inside the declared source root, excluding local/runtime directories.');
  if (!mapping.root && !defaultRoot) throw new Error('No trusted source root is available for this mapping.');
  const root = await fs.realpath(mapping.root ?? defaultRoot);
  const candidate = path.resolve(root, relative);
  const real = await fs.realpath(candidate);
  const bound = path.relative(root, real);
  if (!bound || bound === '..' || bound.startsWith('..' + path.sep) || path.isAbsolute(bound))
    throw new Error('The mapped C# source resolves outside its declared source root.');
  const stat = await fs.lstat(candidate);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024)
    throw new Error('The mapped C# source must be a regular file of at most 1 MiB.');
  return real;
}

/** Explicit source navigation only: inspect file identity, never parse or execute C#. */
export async function resolvePluginSourceFiles(plugins, mappings = {}, defaultRoot) {
  const sourceRoots = new Set(),
    sourceFiles = new Set();
  const typeSources = new Map();
  for (const [typeName, mapping] of Object.entries(mappings)) {
    let sourceFile = null,
      issue = null;
    try {
      const real = await resolvePluginSourcePath(mapping, defaultRoot);
      if (!plugins.types.some((type) => type.name === typeName))
        throw new Error('This exact plugin type is not present in the selected solution exports.');
      sourceFile = real;
      sourceFiles.add(real);
      sourceRoots.add(path.dirname(real));
    } catch (error) {
      issue = error.message;
      plugins.diagnostics.push({ code: 'PLUGIN_SOURCE_UNRESOLVED', typeName, message: issue });
    }
    typeSources.set(typeName, {
      codeSourceFile: sourceFile,
      ...(issue ? { codeSourceDiagnostic: issue } : {}),
    });
  }
  plugins.types = plugins.types.map((type) => ({ ...type, ...typeSources.get(type.name) }));
  plugins.steps = plugins.steps.map((step) =>
    copyStepConstructorSettings(step, { ...step, ...typeSources.get(step.typeName) }),
  );
  plugins.sourceRoots = [...sourceRoots];
  plugins.sourceFiles = [...sourceFiles];
  plugins.fingerprint = createHash('sha256')
    .update(plugins.fingerprint)
    .update(JSON.stringify([...typeSources]))
    .digest('hex');
  return plugins;
}
