// The plug-in registrations of an imported Solution archive: read from its files as those of a Solution source are, and handed
// to the import as rows. An import runs no code; a registered step or type runs when it is called, like an uploaded one.
import { importSolutionPlugins } from './solution-plugin-metadata.mjs';
import { assertImportedAssembly, solutionPluginRows } from './dataverse-plugin-registration.mjs';
import {
  addAssemblyContent,
  assemblyFileName,
  readExportedAssembly,
  reportAssemblyProblem,
} from './solution-assembly-content.mjs';
import { RECORD_COMPONENT_TYPE } from './solution-component-types.mjs';

/**
 * The facts of importSolutionPlugins for one archive, with the bytes of its assemblies. `documents` are its parsed XML files,
 * `entries` all its files (`{ name, data }`).
 */
export function archivePlugins(documents = [], entries = [], observed = null) {
  const layer = { documents };
  const files = new Map(entries.map(({ name, data }) => [name.toLowerCase(), { size: data.length, read: () => data }]));
  const { sdkMessages, businessLogicOwnership } = observed ?? {};
  const plugins = importSolutionPlugins([layer], { sdkMessages, businessLogicOwnership });
  plugins.fileSizes = new Map();
  for (const assembly of plugins.assemblies) {
    const name = assemblyFileName(assembly);
    if (!name) continue;
    plugins.fileSizes.set(assembly.id, files.get(name.toLowerCase())?.size);
    const { problem, bytes, facts } = readExportedAssembly([layer], () => files, assembly, name);
    if (problem) reportAssemblyProblem(plugins, assembly, problem);
    else addAssemblyContent(plugins, assembly, { bytes, facts, name });
  }
  return plugins;
}

/**
 * The rows of the registrations as components of the Solution. Refuses an assembly that an upload refuses. A file holds no state
 * of a step: `publishWorkflows` decides it for every step of the file (recorded 2026-12-24, two runs).
 */
export function pluginComponents(plugins, organizationId, publishWorkflows) {
  const rows = solutionPluginRows(plugins, { organizationId });
  for (const row of rows.pluginassembly) assertImportedAssembly(row, plugins.fileSizes.get(row.pluginassemblyid));
  const state = publishWorkflows ? { statecode: 0, statuscode: 1 } : { statecode: 1, statuscode: 2 };
  for (const row of rows.sdkmessageprocessingstep) Object.assign(row, state);
  return Object.entries(rows).flatMap(([logical, list]) =>
    list.map((row) => ({ kind: logical, logical, id: row[`${logical}id`], type: RECORD_COMPONENT_TYPE[logical], row })),
  );
}
