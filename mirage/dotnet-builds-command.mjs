// paqvilo mirage dotnet-builds: builds the .NET projects that companion services run (`dotnetBuilds`), or checks which are
// missing or out of date. It runs the projects' own build with the local .NET SDK; nothing is deployed or uploaded.
import { reportResult, unknownNameError } from '../lense/cli-contract.mjs';
import { printableText } from '../lense/printable.mjs';
import { buildLines, buildProgress } from './lib/dotnet-build-text.mjs';
import { runtimeCommand } from './runtime-command.mjs';
import { assertToolPaths, toolAction } from './tool-options.mjs';

/** The `dotnetBuilds` of a project file or a catalogue site. No portal source is read, so none has to be there. */
async function declaredBuilds({ config, site, repo, project }) {
  const { loadProjectConfig } = await import('./lib/project-config.mjs');
  const ofProject = async (file) => (await loadProjectConfig(file, { checkSources: false })).dotnetBuilds;
  if (project) {
    if (site || config || repo) throw new Error('Use --project or a catalogue site, not both.');
    return (await ofProject(project)) ?? {};
  }
  const { catalogueFolders, loadCatalogue, resolveMirageConfig, unknownSiteError } =
    await import('../lense/config.mjs');
  const catalogue = loadCatalogue({ ...(config && { config }), ...(repo && { repo }) });
  const { sites, root, settings } = catalogue;
  const name = site ?? settings.values.PAQVILO_SITE ?? root.defaultSite ?? Object.keys(sites)[0];
  if (!Object.hasOwn(sites, name)) throw unknownSiteError(name, catalogue);
  const mirage = resolveMirageConfig(sites[name].mirage, catalogueFolders(catalogue));
  // As for every setting, the project file of a site wins.
  return (mirage.project && (await ofProject(mirage.project))) || mirage.dotnetBuilds || {};
}

function selected(builds, names) {
  if (!names) return Object.values(builds);
  return [...new Set(names)].map((name) => {
    if (Object.hasOwn(builds, name)) return builds[name];
    const known = Object.keys(builds);
    throw unknownNameError(`dotnetBuilds has no build ${name}. Builds: ${known.join(', ') || 'none'}.`, {
      kind: 'build',
      name,
      names: known,
    });
  });
}

/**
 * Builds or checks with the parsed options of the command (`action`: `build` or `check`) and resolves with its JSON
 * report. The library entry `buildDotnetProjects` calls it too.
 */
export async function dotnetBuildReport(values, action, onProgress) {
  const definitions = selected(await declaredBuilds(values), values.name);
  const { buildDotnetDefinitions } = await import('./lib/dotnet-project-build.mjs');
  const report = await buildDotnetDefinitions(definitions, {
    force: values.force,
    check: action === 'check',
    onProgress,
  });
  const ok = report.builds.every(({ status }) => ['built', 'current'].includes(status));
  return reportResult({ command: action, ...report }, ok);
}

async function run({ values, positionals }, print) {
  const action = toolAction('dotnet-builds', positionals);
  if (positionals.length > 1) throw new Error(`Unexpected argument "${positionals[1]}"; use --name NAME.`);
  if (action === 'check' && values.force) throw new Error('--force is supported only by dotnet-builds build.');
  assertToolPaths('dotnet-builds', values);
  const report = await dotnetBuildReport(
    values,
    action,
    (event) => values.json || print(printableText(buildProgress(event))),
  );
  if (values.json) print(JSON.stringify(report, null, 2));
  else for (const line of buildLines(report)) print(printableText(line));
  return report.ok ? 0 : 1;
}

/** Runs `paqvilo mirage dotnet-builds` with these arguments and resolves to its exit code. */
export const runDotnetBuildsCommand = (args, streams) =>
  runtimeCommand('dotnet-builds', run, args, { ...streams, ownCode: true });
