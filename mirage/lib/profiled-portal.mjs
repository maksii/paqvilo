// The one way to import a portal as a run of its configuration sees it: with the deployment profile and the corrections.
// Every caller goes through here, so that none of them reads the portal without what the others apply.
import { importPortal } from './importer.mjs';
import { pagesFilesOf } from './deployment-profiles.mjs';

/**
 * Imports the portal in `sourceDir` with what `active` (loadPortalProfile) selects. `profileName` is the exported
 * profile that the `deploymentProfile` option names. Only a plan that `active` carries brings corrections, so a comparison
 * with the hosted site passes a selection without them.
 */
export async function importProfiledPortal(sourceDir, active, { profileName, ...options } = {}) {
  const hasPages = pagesFilesOf(active).length > 0;
  const profile = hasPages ? active.profile : profileName;
  const portal = await importPortal(sourceDir, {
    ...options,
    ...(profile ? { deploymentProfile: profile } : {}),
    ...(hasPages ? { deploymentProfileFile: active.pagesFile } : {}),
    ...(active?.corrections ? { corrections: active.corrections } : {}),
  });
  active?.corrections?.checkVariables(active.corrections, portal.settingEnvironmentVariables);
  return portal;
}
