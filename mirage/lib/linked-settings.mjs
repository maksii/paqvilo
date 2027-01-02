// The settings a start of a catalogue site has when a Mirage project file may be linked. The checks that do not start the
// site (Doctor, Setup) read them here, so that they judge the values that its runtime uses.
import { runtimeOptions } from './config-keys.mjs';
import { configuredFacts } from './platform-facts.mjs';

/** The portal at which a start of a site enters a linked project: the one of the site's source, else the default one. */
export const enteredPortal = (project, sourceDir) =>
  project.portals.find((portal) => portal.sourceDir === sourceDir) ??
  project.portals.find(({ id }) => id === project.defaultPortal) ??
  project.portals[0] ??
  null;

/**
 * `portal` is where the site enters the project, null for a standalone runtime and without a project. The settings are the
 * ones in force, whichever file holds them. `observedSource` is `project`, `catalogue` or null. `at` names another portal.
 */
export function linkedSettings({ project = null, catalogue = null, sourceDir, at }) {
  const kind = (project?.runtime ?? catalogue?.runtime)?.kind ?? 'power-pages';
  const portal = at ?? (project && kind === 'power-pages' ? enteredPortal(project, sourceDir) : null);
  const { observed, deploymentProfiles, corrections, platform } = runtimeOptions({ project, portal, catalogue });
  const stated = portal?.observed ?? project?.observed ?? null;
  return {
    portal,
    sourceDir: portal?.sourceDir ?? sourceDir,
    facts: configuredFacts({ portal, catalogue }),
    observed: observed ?? null,
    observedSource: observedSourceOf(stated, observed),
    deploymentProfiles,
    deploymentProfile: portal?.deploymentProfile,
    corrections,
    platform,
  };
}

function observedSourceOf(stated, observed) {
  if (stated) return 'project';
  return observed ? 'catalogue' : null;
}

/**
 * The platform facts of the portal that these settings (linkedSettings) select, read from its export with the deployment
 * profile and the corrections: `platformFacts`, the finding about an undeclared data model (`undeclared`), and a finding
 * for each declaration that the export contradicts (`ignored`), the findings about `observed` values that change nothing
 * (`observedFindings`, as preflight has them), `observedChanges(before, after)` for a profile switch, and
 * `withoutEffect(setting)` for why a setting does nothing on this portal. Null without a readable source.
 * `pin` selects another deployment profile than the default one;
 * `activeProfile` is the one that the findings name.
 */
export async function readPortalFacts(
  settings,
  { observed = settings.observed, sourceCache, pin = null, activeProfile = null } = {},
) {
  if (!settings.sourceDir) return null;
  const { importProfiledPortal } = await import('./profiled-portal.mjs');
  const { factWithoutEffect, platformFactsReport, undeclaredFactFindings } = await import('./portal-facts.mjs');
  const { observedChanges, observedFindings } = await import('./observed-export-findings.mjs');
  const { loadPortalProfile } = await import('./deployment-profiles.mjs');
  try {
    const portal = await importProfiledPortal(settings.sourceDir, await loadPortalProfile(settings, pin), {
      ...settings.facts,
      profileName: settings.deploymentProfile,
      sources: sourceCache,
    });
    return {
      platformFacts: platformFactsReport(portal, observed),
      undeclared: undeclaredFactFindings(portal, observed),
      ignored: portal.diagnostics.filter(({ code }) => code.endsWith('_OVERRIDE_IGNORED')),
      observedFindings: observedFindings(portal, observed, activeProfile),
      observedChanges: (before, after) => observedChanges(before, after, portal),
      withoutEffect: (setting) => factWithoutEffect(portal, setting),
    };
  } catch {
    return null;
  }
}
