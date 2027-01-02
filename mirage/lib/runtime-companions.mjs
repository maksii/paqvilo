// Both hosts launch services only after their local listeners can answer readiness requests.
import { startCompanions } from './companion-services.mjs';
import { attachCompanionOverrides, companionPolicy } from './companion-overrides.mjs';
import { editRuleBatch } from './plugin-rule-batch.mjs';

export async function launchRuntimeCompanions(
  portals,
  {
    dataverse,
    applications,
    store,
    host,
    saveState,
    error,
    change,
    diagnostic,
    onShutdown,
    startupPhase,
    stateDir,
    signal,
  },
) {
  const services = portals.flatMap((entry) => entry.services);
  if (!services.length) return;
  startupPhase('companion-services');
  const companions = await startCompanions(services, {
    portals,
    stateDir,
    signal,
    dataverse,
    applications,
    azure: host.providers?.azureEndpoints?.environment() ?? {},
    outboundPolicy: (plan) => companionPolicy(host.pluginOutbound(), plan),
    managedIdentity: host.managedIdentity,
    diagnostic,
    attach: (plan) =>
      change(() =>
        attachCompanionOverrides(plan, {
          store,
          host,
          saveState,
          editRuleBatch: (state, patch) => editRuleBatch(state, patch, error),
          error,
          change,
        }),
      ),
    onRestoreFailure: () =>
      diagnostic({
        code: 'COMPANION_SERVICE_RESTORE_FAILED',
        message: 'Could not restore the runtime after a companion service exited.',
      }),
    handleSignals: Boolean(onShutdown),
    onFailure: (failure) => {
      for (const entry of portals) {
        entry.browserOrigins = [];
        if (portals.length > 1) entry.startupPreset.organizationCompanions = 'stopped';
        if (entry.services.length) entry.startupPreset.companionServices = 'stopped';
      }
      diagnostic({
        code: 'COMPANION_SERVICE_EXITED',
        message: `A companion service stopped unexpectedly. ${failure.message}`,
      });
    },
  });
  for (const entry of portals) {
    if (portals.length > 1) entry.startupPreset.organizationCompanions ??= 'ready';
    if (entry.services.length) entry.startupPreset.companionServices ??= 'ready';
    if (companions.running()) entry.browserOrigins = companions.browserOrigins(entry);
    const logs = companions.logFiles(entry);
    if (Object.keys(logs).length) entry.startupPreset.companionLogs = logs;
  }
  return companions;
}
