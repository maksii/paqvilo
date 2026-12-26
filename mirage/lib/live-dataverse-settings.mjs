import path from 'node:path';
import { organizationAllowsTds } from './organization-settings.mjs';

/** Read admin environment values live; own null/false values intentionally override defaults. */
export function dataverseEnvironmentValue(store, key, fallback) {
  const environment = store().state.dataverse?.environment ?? {};
  return Object.hasOwn(environment, key) ? environment[key] : fallback;
}

const withKeysFile = (name, { [name]: value }, projectRoot) =>
  value?.keysFile ? { [name]: { ...value, keysFile: path.resolve(projectRoot, value.keysFile) } } : {};

/** Compose host-independent API settings while retaining a live store accessor. */
export function liveDataverseSettings(settings, projectRoot, store) {
  const value = (key, fallback) => dataverseEnvironmentValue(store, key, fallback);
  return {
    ...settings,
    gitRemoteDirectory: settings.gitRemoteDirectory && path.resolve(projectRoot, settings.gitRemoteDirectory),
    ...withKeysFile('authorityFor', settings, projectRoot),
    ...withKeysFile('trustedAuthority', settings, projectRoot),
    // Off when either the local setting or the organization row says so.
    tds: {
      ...settings.tds,
      enabled: () => value('tdsEnabled', settings.tds?.enabled) !== false && organizationAllowsTds(store()),
    },
    serviceProtection: {
      ...settings.serviceProtection,
      requestsPer300s: () => value('requestsPer300s', settings.serviceProtection?.requestsPer300s ?? null),
      executionMsPer300s: () => value('executionMsPer300s', settings.serviceProtection?.executionMsPer300s ?? null),
      concurrentRequests: () => value('concurrentRequests', settings.serviceProtection?.concurrentRequests ?? null),
    },
    faults: () => value('faults', settings.faults ?? []),
  };
}
