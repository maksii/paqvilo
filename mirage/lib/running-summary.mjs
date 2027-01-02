// What a runtime runs: the part of its status that `paqvilo mirage status` and `whoami` print. It names a profile, a
// persona, modes and services, never a setting's value, a command, an environment value or a token.
import { correctionFindings, correctionsStamp } from './corrections-report.mjs';
import { toolkitVersion } from './runtime-identity.mjs';

/** The handle key under which a runtime answers its summary to the command that started it; not part of the API. */
export const RUNNING = Symbol('paqvilo.running');

// How a plug-in step runs now: an administration choice can switch one step while the setting stays the same.
function stepMode(item) {
  if (item.enabled === false) return 'disabled';
  if (item.unsupported) return 'unsupported';
  return item.cases ? 'by record' : item.mode;
}

function pluginSummary(uploadedAssemblies, operations) {
  const steps = {};
  for (const item of operations) {
    if (item.kind !== 'plugin-step') continue;
    const mode = stepMode(item);
    steps[mode] = (steps[mode] ?? 0) + 1;
  }
  return { uploadedAssemblies: uploadedAssemblies ?? 'clr', steps };
}

// Null without companion services. The state is the receipt of their launch (runtime-companions.mjs).
function companionSummary(services, startupPreset) {
  if (!services?.length) return null;
  const receipts = [startupPreset?.companionServices, startupPreset?.organizationCompanions];
  const state = receipts.includes('stopped') ? 'stopped' : (receipts.find(Boolean) ?? 'starting');
  return { state, services: services.map((service) => service.name) };
}

const timeSummary = ({ server, frozen, offset, source }) => ({ server, frozen, offset, source });

export function runningSummary({
  instance,
  stateFile = null,
  startupPreset = null,
  persona = null,
  uploadedAssemblies,
  operations,
  services,
  emptySolutionRoots = [],
  unsetSecrets = [],
  corrections = null,
  time = null,
}) {
  const warnings = [...unsetSecrets, ...correctionFindings(corrections)].map(({ message }) => message);
  return {
    version: toolkitVersion(),
    startedAt: instance.startedAt,
    uptimeSeconds: instance.uptimeSeconds,
    profile: startupPreset?.profile ?? null,
    persona,
    plugins: pluginSummary(uploadedAssemblies, operations),
    companions: companionSummary(services, startupPreset),
    stateFile,
    ...(time?.moved ? { time: timeSummary(time) } : {}),
    ...(emptySolutionRoots.length ? { emptySolutionRoots } : {}),
    ...(corrections?.configured ? { corrections: { ...correctionsStamp(corrections), line: corrections.line } } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}
