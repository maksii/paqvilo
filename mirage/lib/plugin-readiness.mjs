// What the registered plug-in assemblies need from this machine before a step can run them: the toolchain that builds
// the CLR host, and usable, current local builds. Preflight adds each unmet need as a requirement row; bootstrap-report
// lists the same findings.
import fs from 'node:fs';
import path from 'node:path';
import { DOTNET_MIN_MAJOR, clrToolchain } from './clr-toolchain.mjs';
import { possibleModes } from './operation-keys.mjs';

// Build findings a strict preflight blocks on: the configured build is unusable, or nobody can tell that it is current.
// The others are warnings only: the exported file runs instead, or timestamps replaced the comparison by content, or
// only a build can tell whether the project compiles a newer file.
const UNMET_BUILD = new Set([
  'PLUGIN_ASSEMBLY_BUILD_STALE',
  'PLUGIN_ASSEMBLY_SOURCES_UNAVAILABLE',
  'PLUGIN_ASSEMBLY_BUILD_INVALID',
  'PLUGIN_ASSEMBLY_BUILDS_UNAVAILABLE',
]);
const BUILD_MISSING = 'PLUGIN_ASSEMBLY_BUILD_MISSING';
const WARNED_BUILD = new Set([
  BUILD_MISSING,
  'PLUGIN_ASSEMBLY_SOURCE_HASHES_UNAVAILABLE',
  'PLUGIN_ASSEMBLY_BUILD_UNCERTAIN',
]);

/** Whether pluginBuildFindings answers for this finding, so a report lists it from there only. */
export const isPluginBuildFinding = (item) => UNMET_BUILD.has(item.code) || WARNED_BUILD.has(item.code);

const isFolder = (folder) => fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory() === true;

/** The findings about the `pluginAssemblyBuilds` folder and its files; a missing folder is one finding, not one per file. */
export function pluginBuildFindings(plugins, folder = null) {
  const findings = (plugins?.diagnostics ?? []).filter(isPluginBuildFinding);
  if (!folder || !plugins?.assemblies?.length || isFolder(folder)) return findings;
  return [
    {
      code: 'PLUGIN_ASSEMBLY_BUILDS_UNAVAILABLE',
      severity: 'warning',
      file: folder,
      message: `The pluginAssemblyBuilds folder ${folder} does not exist, so the exported assembly files are used. Build the plug-ins into it or correct the setting.`,
    },
    ...findings.filter((item) => item.code !== BUILD_MISSING),
  ];
}

const runsInClr = (item) => possibleModes(item).includes('clr') && item.enabled !== false && !item.unsupported;

/** The unmet need for the CLR host's toolchain, or null when it is installed or no operation runs in the CLR. */
function toolchainRequirement(operations, toolchain) {
  const steps = operations.filter(runsInClr);
  if (!steps.length) return null;
  const current = toolchain();
  // The Framework compiler path is a convention. A returned SDK was found on disk.
  if (current && (current.launcher || fs.existsSync(current.compiler))) return null;
  const need =
    current?.kind === 'netfx'
      ? 'the .NET Framework compiler on Windows.'
      : `the .NET ${DOTNET_MIN_MAJOR} SDK or later (https://dot.net). Check DOTNET_ROOT or PATH.`;
  return {
    id: 'toolchain:dotnet-sdk',
    kind: 'toolchain',
    status: 'missing',
    reason: 'CLR_TOOLCHAIN_MISSING',
    message: `${steps.length} plug-in ${steps.length === 1 ? 'operation runs' : 'operations run'} in the local CLR host, which needs ${need} Set uploadedAssemblies: placeholder to start without running them.`,
    requiredBy: steps.map((item) => item.key),
  };
}

/** Names each finding once: a file or folder with several findings gets a number from the second on. */
function buildRowIds() {
  const used = new Map();
  return (item) => {
    const id = `plugin-build:${item.assemblyId ? path.basename(item.file) : (item.file ?? item.sourceRoot)}`;
    const count = (used.get(id) ?? 0) + 1;
    used.set(id, count);
    return count === 1 ? id : `${id}#${count}`;
  };
}

/** Requirement rows for the unmet needs; `requiredBy` names the operations whose scope a row shares. */
export function pluginReadinessRequirements(operations, findings, { toolchain = clrToolchain } = {}) {
  const needed = toolchainRequirement(operations, toolchain);
  const rowId = buildRowIds();
  const steps = operations.filter((item) => item.kind === 'plugin-step' && item.enabled !== false);
  return [
    ...(needed ? [needed] : []),
    ...findings
      .filter((item) => UNMET_BUILD.has(item.code))
      .map((item) => ({
        id: rowId(item),
        kind: 'plugin-build',
        source: { file: item.file ?? item.sourceRoot },
        status: 'missing',
        reason: item.code,
        message: item.message,
        requiredBy: steps
          .filter((step) => !item.assemblyId || step.assemblyId === item.assemblyId)
          .map((step) => step.key),
      })),
  ];
}
