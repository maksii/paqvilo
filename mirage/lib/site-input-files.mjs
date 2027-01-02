import fs from 'node:fs';
import path from 'node:path';
import { assertKeepsInputs } from './report-output.mjs';

const fileOf = (entry) =>
  entry?.file ?? entry?.module ?? entry?.source ?? entry?.sourceRoot ?? entry?.privateKeyFile ?? entry;
const isFilePath = (file) => typeof file === 'string' && path.isAbsolute(file);

const filesOf = ({
  deploymentProfiles,
  corrections,
  hostedData,
  dataPacks,
  localResources,
  profiles,
  implicitGrant,
  pcf,
}) =>
  [
    ...Object.values(deploymentProfiles?.profiles ?? {}).flatMap((sections) => Object.values(sections ?? {}).flat()),
    ...(corrections?.files ?? []),
    ...Object.values(hostedData ?? {}),
    ...(dataPacks ?? []),
    ...(localResources ?? []),
    ...Object.values(profiles ?? {}).flatMap((profile) => profile?.datasets ?? []),
    ...(implicitGrant?.signingKeys ?? []),
    ...(pcf?.platformLibraries ?? []),
  ]
    .map(fileOf)
    .filter(isFilePath);

const configurationsOf = ({ configFile, catalogueFile, project, inheritedSite }) =>
  [configFile, catalogueFile, project, inheritedSite?.file].filter(isFilePath);

/** The personal files that are read with a catalogue or a project file, as far as they are there. */
function personalFiles(file) {
  const { dir, name } = path.parse(file);
  return ['.env', 'paqvilo.config.local.yml', ...['yml', 'yaml', 'json'].map((type) => `${name}.local.${type}`)]
    .map((personal) => path.join(dir, personal))
    .filter((personal) => fs.existsSync(personal));
}

const isLoadedProject = (settings) => isFilePath(settings?.configFile) && Array.isArray(settings.portals);

/** The project that this file holds; none of a file that is missing or that nobody can start. */
async function projectOf(file) {
  const { loadProjectConfig } = await import('./project-config.mjs');
  try {
    return await loadProjectConfig(file, { checkSources: false });
  } catch {
    return null;
  }
}

/**
 * The files that the settings of a site, of a portal of a project or of a report name: their own file (`configFile`,
 * `catalogueFile`) with the personal files beside it, the linked project with the files that it names, deployment
 * profiles, corrections, dataset files, data packs, local resources, signing keys and platform libraries. An output of a
 * command must not replace one (assertKeepsInputs). The settings have absolute paths; a package name and a path inside
 * the export are left out. A project that the command has loaded (loadProjectConfig) belongs to the settings, also as the
 * `project` of an entry: only a linked project file that is not among them is read here.
 */
export async function siteInputFiles(...settings) {
  const own = settings.filter(Boolean);
  const loaded = [...own, ...own.map(({ project }) => project)].filter(isLoadedProject);
  const known = new Set(loaded.map(({ configFile }) => configFile));
  const linked = new Set(own.map(({ project }) => project).filter((file) => isFilePath(file) && !known.has(file)));
  const projects = [...loaded, ...(await Promise.all([...linked].map(projectOf))).filter(Boolean)];
  const all = [...own, ...projects.flatMap((project) => [project, ...project.portals])];
  const configurations = [...new Set(all.flatMap(configurationsOf))];
  return [...new Set([...configurations, ...configurations.flatMap(personalFiles), ...all.flatMap(filesOf)])];
}

/**
 * Refuses a state file that is a file which the settings name: a run would write its state over it, and a reset delete
 * it. Returns the files of the settings (siteInputFiles), or null without reading anything when there is no state file.
 */
export async function assertOwnState(stateFile, ...settings) {
  if (!fs.existsSync(stateFile)) return null;
  const files = await siteInputFiles(...settings);
  await assertKeepsInputs(stateFile, files);
  return files;
}
