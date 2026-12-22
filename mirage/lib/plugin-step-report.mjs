// The verdict on each registered plug-in step, read from the resolved operation catalogue (organization-host.mjs):
// uploaded assemblies, pack handlers, CLR descriptors and service endpoints decide whether a step runs. The importer
// sees the Solution files alone, so its step findings are replaced wherever a catalogue exists.
import { operationMessage, operationStatus } from './capability-report.mjs';
import { runtimeOptions, startupPresetChoice } from './config-keys.mjs';
import { projectSummary } from './project-config.mjs';

const UNSUPPORTED = 'PLUGIN_STEP_UNSUPPORTED';
const pluginSteps = (operations) => operations.filter((item) => item.kind === 'plugin-step');

/** One row for each registered step, with the status and text its preflight requirement carries. */
export function pluginStepRows(operations) {
  return pluginSteps(operations).map((item) => {
    const status = operationStatus(item);
    return {
      id: item.id,
      name: item.name ?? null,
      typeName: item.typeName ?? null,
      sdkMessage: item.message ?? null,
      entity: item.entity ?? null,
      status,
      mode: item.mode,
      message: operationMessage(item, status),
      sourceFile: item.sourceFile ?? null,
    };
  });
}

/**
 * A finding for each step no configuration of this runtime can run. A step whose type is missing from its assembly has
 * its own finding (PLUGIN_TYPE_NOT_IN_ASSEMBLY), and a disabled step has none.
 */
export const stepVerdicts = (operations) =>
  pluginSteps(operations)
    .filter((item) => operationStatus(item) === 'unsupported' && !item.typeMissingFrom)
    .map((item) => ({
      code: UNSUPPORTED,
      stepId: item.id,
      sourceFile: item.sourceFile,
      message: String(item.unsupported),
    }));

/** The importer's `diagnostics` with its step findings replaced by the catalogue's verdicts. */
export const withStepVerdicts = (diagnostics, operations) => [
  ...diagnostics.filter((item) => item.code !== UNSUPPORTED),
  ...stepVerdicts(operations),
];

/** What a runtime of these settings resolves its steps with: data packs, startup preset, assembly and mode settings. */
export function hostInputs(args, { project = null, portal = null, catalogue = null, projectRoot }) {
  // A startup profile belongs to a catalogue site; its operation modes win over the setting and the packs.
  const { dataPacks, uploadedAssemblies, operations, startupProfile, dataverse, modelDriven } = runtimeOptions({
    project,
    portal,
    catalogue,
    args: catalogue && args.profile ? { profile: args.profile } : {},
  });
  return {
    project: project && projectSummary(project, portal?.id),
    projectRoot,
    dataPacks,
    uploadedAssemblies,
    operations,
    profileOperations: startupProfile?.operations,
    dataverse,
    modelDriven,
    preset: startupPresetChoice(args, { project, catalogue }).preset,
  };
}

/**
 * The operation catalogue a fresh runtime of these sources starts with, composed without listeners or state as preflight
 * composes it. A pack or definition that cannot be loaded is a finding of the report: the steps are then judged from the
 * Solution files alone.
 */
export async function resolvedOperations({
  sources,
  portal = null,
  runtime,
  project = null,
  projectRoot,
  ...settings
}) {
  const [{ composeHostDescription }, { discoverPacks }, { pluginCatalogue }] = await Promise.all([
    import('./organization-host.mjs'),
    import('./preset-registry.mjs'),
    import('./exported-plugins.mjs'),
  ]);
  const { dataPacks = [], preset = null, ...config } = settings;
  try {
    const packs = await discoverPacks({ project, portal, explicit: dataPacks });
    const description = await composeHostDescription({ sources, portal, packs, runtime, projectRoot, preset, config });
    await description.close();
    return { operations: description.operations, diagnostics: [] };
  } catch (error) {
    return {
      operations: pluginCatalogue({ plugins: sources.metadata.plugins, uploadedAssemblies: config.uploadedAssemblies }),
      diagnostics: [
        {
          code: 'PLUGIN_STEP_HANDLERS_UNRESOLVED',
          severity: 'warning',
          message: `The data packs and registrations of this configuration could not be loaded, so plug-in steps are judged from the Solution files alone: ${error.message}`,
        },
      ],
    };
  }
}
