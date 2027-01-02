// What a running Mirage was started with, in the form that decides whether it still fits its configuration files: the
// settings as they act (effective-settings.mjs), the reference origin of its environment, and the other websites of a
// shared organization. Setup and status compare this form; a start compares the same parts with its command line.
import { createHash } from 'node:crypto';
import { runtimeSources, startedEnvironment } from '../../lense/setup/source-profiles.mjs';
import { portalSettings, runtimeIdentity, runtimeOptions, startupPresetChoice } from './config-keys.mjs';
import { effectiveSettings } from './effective-settings.mjs';
import { enteredPortal } from './linked-settings.mjs';
import { isPlainObject } from './merge-settings.mjs';
import { projectOrigin, projectPort, projectStateFile } from './project-settings.mjs';
import { httpsOrigin } from './runtime-origin.mjs';

/** What a start reads from a project file beside the options of its runtime. */
function launchedProject(project, portals) {
  const targets = project.runtime.kind === 'power-pages' ? portals.map(({ id }) => id) : ['organization'];
  return {
    startup: startupPresetChoice({}, { project }),
    stateFiles: targets.map((id) => projectStateFile(project, id, '')),
    portalSources: portals.map((portal) => ({
      origin: projectOrigin(project, portal),
      deploymentProfile: portal.deploymentProfile,
    })),
    defaultPortal: project.defaultPortal,
    solutionRoots: project.solutionRoots,
    solutionOrder: project.solutionOrder,
    dataPacks: project.dataPacks,
    environmentVariables: project.environmentVariables,
    references: project.references,
    lcid: project.lcid,
    watch: project.watch,
    nodeHeapMb: project.nodeHeapMb,
  };
}

/** What a start reads from the `mirage` settings of a catalogue site beside the options of its runtime. */
const launchedSite = (mirage) => ({
  startup: startupPresetChoice({}, { catalogue: mirage }),
  solutionRoots: mirage.solutionRoots,
  solutionOrder: mirage.solutionOrder,
  dataPacks: mirage.dataPacks,
  port: mirage.port,
  project: mirage.project,
  nodeHeapMb: mirage.nodeHeapMb,
  // How a profile is started changes nothing that a running preview serves.
  profiles: Object.entries(mirage.profiles ?? {}).map(([name, { startupTimeout, preStart, ...profile }]) => [
    name,
    profile,
  ]),
});

/** The options of a runtime, complete, with the parts of runtimeIdentity that come from the environment. */
function launchedOptions(sources) {
  const options = effectiveSettings(runtimeOptions(sources));
  return { identity: runtimeIdentity(options), settings: portalSettings(options) };
}

/** The reference origin that a start gives the site in this environment. */
const referenceOrigin = (catalogue, id, environment) =>
  httpsOrigin(catalogue.sites[id].environments?.[environment]?.url);

/** Another website of the group. A named profile can span sites; one without that profile keeps its own defaults. */
function organizationMember(catalogue, id, profileName) {
  const { site, mirage } = runtimeSources(catalogue, id);
  const args = Object.hasOwn(mirage.profiles ?? {}, profileName ?? '') ? { profile: profileName } : {};
  return {
    id,
    sourceDir: site.sourceDir,
    port: mirage.port ?? 0,
    origin: referenceOrigin(catalogue, id, startedEnvironment(catalogue, id)),
    ...launchedOptions({ catalogue: mirage, args }),
  };
}

/** The other websites that one runtime serves together with this one. */
function organizationMembers(catalogue, id, profileName) {
  const portals = catalogue.sites[id].organization?.portals ?? [];
  return portals.filter((name) => name !== id).map((name) => organizationMember(catalogue, name, profileName));
}

/**
 * The form of one catalogue site. `project` is the resolved project file of the start, or null; `selection` names the
 * environment, source and startup profile it was started with.
 */
export function startedSite(catalogue, id, { project = null, selection = {} } = {}) {
  const { site, mirage: settings, sourceSelection } = runtimeSources(catalogue, id, selection);
  const name = selection.startupProfileName;
  const profile = name && settings.profiles?.[name];
  // Compare the services this profile actually launches, including an explicit empty list. A runtime reads no profile that
  // it was not started with.
  const mirage = profile
    ? { ...settings, profiles: { [name]: profile }, companionServices: profile.companionServices }
    : { ...settings, profiles: {} };
  const environment = selection.customOrigin ? null : startedEnvironment(catalogue, id, selection);
  const portal = project && enteredPortal(project, site.sourceDir);
  return {
    site: id,
    environment,
    sourceProfile: sourceSelection?.name,
    sourceDir: site.sourceDir,
    ...launchedSite(mirage),
    ...launchedOptions({ project, portal, catalogue: mirage }),
    // A project file names its own references, and its runtime serves one website alone.
    ...(project
      ? {
          linked: {
            ...launchedProject(project, portal ? [portal] : []),
            sourceDir: portal?.sourceDir,
            portalSolutionRoots: portal?.solutionRoots,
            port: projectPort(project, mirage.port),
          },
        }
      : {
          origin: referenceOrigin(catalogue, id, environment),
          members: organizationMembers(catalogue, id, name),
        }),
  };
}

/** The form of a project file that is started on its own. One preview can serve each of its websites. */
export const startedProject = (project) => ({
  ...launchedProject(project, project.portals),
  portals: project.portals.map((portal) => ({
    id: portal.id,
    sourceDir: portal.sourceDir,
    solutionRoots: portal.solutionRoots,
    ...launchedOptions({ project, portal }),
  })),
  ...launchedOptions({ project }),
  port: projectPort(project),
});

/** The digest of a form. The order of keys in a file does not matter to a runtime. */
export const startedDigest = (value) =>
  createHash('sha256')
    .update(
      JSON.stringify(value, (_key, item) => {
        if (item instanceof RegExp) return String(item);
        if (item instanceof Map || item instanceof Set) return [...item];
        return isPlainObject(item)
          ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
          : item;
      }),
    )
    .digest('hex');
