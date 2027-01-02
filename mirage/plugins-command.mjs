// paqvilo mirage plugins: builds the C# projects of pluginAssemblySources into the pluginAssemblyBuilds folder, or checks
// which builds are out of date. It runs the project's own build with the local .NET SDK; nothing is deployed or uploaded.
import path from 'node:path';
import { reportResult } from '../lense/cli-contract.mjs';
import { printableText } from '../lense/printable.mjs';
import { runtimeCommand } from './runtime-command.mjs';
import { assertSourceProfileFlags, assertToolPaths, toolAction } from './tool-options.mjs';

const STATUS_TEXT = {
  built: 'built',
  current: 'up to date',
  stale: 'out of date',
  failed: 'FAILED',
  'no-project': 'no project in pluginAssemblySources',
};

/** The Solution roots, builds folder and source folders of a project file or a catalogue site. */
async function pluginInputs(values) {
  if (values.project) {
    assertSourceProfileFlags(values);
    if (values.site || values.config || values.repo || values.env)
      throw new Error('Use --project or a catalogue site, not both.');
    const { loadProjectConfig } = await import('./lib/project-config.mjs');
    const project = await loadProjectConfig(values.project, { allowMissingSolutions: true });
    const portalRoots = (project.portals ?? []).flatMap((portal) => portal.solutionRoots ?? []);
    return {
      solutionRoots: [...new Set([...(project.solutionRoots ?? []), ...portalRoots])],
      order: project.solutionOrder,
      builds: project.pluginAssemblyBuilds,
      sources: project.pluginAssemblySources,
    };
  }
  const { resolveReportInputs } = await import('./bootstrap-report.mjs');
  const inputs = await resolveReportInputs(values, { pluginsOnly: true });
  return {
    solutionRoots: inputs.solutionRoots,
    order: inputs.order,
    builds: inputs.pluginAssemblyBuilds,
    sources: inputs.pluginAssemblySources,
  };
}

function resultLines({ assemblies, diagnostics }) {
  if (!assemblies.length) return ['The Solutions register no plug-in assembly.'];
  return [
    ...diagnostics.map(({ message }) => message),
    ...assemblies.flatMap(({ name, status, reason, output, durationMs }) => [
      `${name}: ${STATUS_TEXT[status]}` +
        (status === 'stale' ? ` (${reason})` : '') +
        (durationMs === undefined ? '' : ` in ${(durationMs / 1000).toFixed(1)} s`),
      ...(output ? output.split(/\r?\n/).map((line) => `  ${line}`) : []),
    ]),
  ];
}

function progressLine({ name, status, reason, pid }) {
  if (status !== 'waiting') return `Building ${name}: ${reason}`;
  return 'Waiting for another plug-in build' + (pid ? ` (process ${pid})` : '');
}

/**
 * Builds or checks with the parsed options of the command (`action`: `build` or `check`) and resolves with its JSON
 * report. The library entry `buildPlugins` calls it too.
 */
export async function pluginReport(values, action, onProgress) {
  const [inputs, { buildPluginAssemblies }] = await Promise.all([
    pluginInputs(values),
    import('./lib/plugin-assembly-build.mjs'),
  ]);
  const report = await buildPluginAssemblies({
    ...inputs,
    ...(inputs.builds && { builds: path.resolve(inputs.builds) }),
    names: values.assembly,
    configuration: values.configuration,
    force: values.force,
    check: action === 'check',
    onProgress,
  });
  // An assembly named with --assembly was asked for, so a missing project is a failure then.
  const failing = values.assembly ? ['failed', 'stale', 'no-project'] : ['failed', 'stale'];
  const ok = !report.assemblies.some(({ status }) => failing.includes(status));
  return reportResult({ command: action, ...report }, ok);
}

async function run({ values, positionals }, print) {
  const action = toolAction('plugins', positionals);
  if (positionals.length > 1) throw new Error(`Unexpected argument "${positionals[1]}"; use --assembly NAME.`);
  if (action === 'check' && values.force) throw new Error('--force is supported only by plugins build.');
  assertToolPaths('plugins', values);
  const report = await pluginReport(
    values,
    action,
    (event) => values.json || print(printableText(progressLine(event))),
  );
  const { ok } = report;
  if (values.json) print(JSON.stringify(report, null, 2));
  else for (const line of resultLines(report)) print(printableText(line));
  return ok ? 0 : 1;
}

/** Runs `paqvilo mirage plugins` with these arguments and resolves to its exit code. */
export const runPluginsCommand = (args, streams) => runtimeCommand('plugins', run, args, { ...streams, ownCode: true });
