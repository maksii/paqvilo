// The lines `paqvilo mirage status`, `start` and `whoami` print for what a runtime runs. The summary comes from a
// loopback server or a discovery record (mirage/lib/running-summary.mjs): every text is printed without control
// characters.
import { printable } from './printable.mjs';

function uptime(seconds) {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

function personaText(persona) {
  return `persona ${persona.key ?? persona.name ?? persona.contactId ?? 'anonymous'}`;
}

function pluginText({ uploadedAssemblies, steps }) {
  const counts = Object.entries(steps ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([mode, count]) => `${count} ${mode}`);
  const detail = counts.length ? ` (steps: ${counts.join(', ')})` : '';
  return `plug-ins ${uploadedAssemblies}${detail}`;
}

function setupLine(running) {
  return [
    `profile ${running.profile ?? 'none'}`,
    running.persona && personaText(running.persona),
    running.plugins && pluginText(running.plugins),
    running.companions && `companions ${running.companions.state} (${running.companions.services.join(', ')})`,
    Number.isInteger(running.uptimeSeconds) && `up ${uptime(running.uptimeSeconds)}`,
    running.version && `paqvilo ${running.version}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** "configuration changed since start …: restart needed", or null. */
function restartText(configuration) {
  if (!configuration?.changed) return null;
  if (configuration.loadable === false)
    return 'configuration changed since start and can no longer be loaded: repair it, then restart';
  return `configuration changed since start (${printable(configuration.settings ?? []).join(', ')}): restart needed`;
}

/** A moved server time and the way back to the real one, or null. */
function timeText(time) {
  if (!time) return null;
  const from = time.source === 'setting' ? 'set by time.server' : 'kept with the state';
  return `server time ${time.server} (${time.frozen ? 'frozen, ' : ''}${time.offset}, ${from}); reset with: paqvilo mirage time reset`;
}

/** The lines for one summary; none without one (an older runtime). */
export function runningLines(running) {
  if (!running) return [];
  const shown = printable(running);
  return [
    setupLine(shown),
    timeText(shown.time),
    restartText(shown.configuration),
    shown.corrections?.line,
    ...(shown.emptySolutionRoots ?? []).map((root) => `warning: no Solution in ${root}`),
    ...(shown.warnings ?? []).map((text) => `warning: ${text}`),
  ].filter(Boolean);
}
