import { stripVTControlCharacters } from 'node:util';
import { settingsMask } from './companion-redaction.mjs';
import { auditText } from './audit-log.mjs';

const BUFFER_CHARS = 8192;
const REPORT_CHARS = 1000;
const REPORT_LINES = 5;

// Values Mirage itself gives a service that are no secrets: addresses and IDs of this local runtime.
const ASSIGNED =
  /^MIRAGE_(?:COMPANION_ORIGIN|ORIGIN|PORTAL_ORIGIN|DATAVERSE_ORIGIN|AUTHORITY_URL|TENANT_ID|CLIENT_ID)$/;

// Every variable Mirage sets for a service, its credentials included.
const ISSUED = 'MIRAGE_';

/** What the configuration states openly about a process: its name, its portal and its command. */
export const openTexts = ({ name, owner, devServer }) => [name, owner?.site, ...(devServer.command ?? [])];

/**
 * The mask for the output of `apps`: the credentials of the runtime, every forwarded value (passEnv) and the declared ones
 * that can be a secret (maskingOf), without those a service names in `plainEnv`: their values stay masked only where they
 * are also the value of another setting that is masked. A log is read with its addresses, so `known` leaves out those that
 * Mirage assigns.
 */
export function outputSecrets(apps, portals, { known = false } = {}) {
  const issued = portals.map((portal) => portal.csrf);
  const declared = [];
  const assigned = new Set();
  for (const { devServer, plainEnv = [], passEnv = [] } of apps)
    for (const [name, value] of Object.entries(devServer.env)) {
      if (name === 'PORT') continue;
      if (ASSIGNED.test(name)) assigned.add(value);
      else if (name.startsWith(ISSUED)) issued.push(value);
      else if (!plainEnv.includes(name)) declared.push([name, value, passEnv.includes(name)]);
    }
  const shown = apps.flatMap(openTexts);
  if (!known) return settingsMask(declared, [...issued, ...assigned], shown);
  return settingsMask(
    declared.filter(([, value]) => !assigned.has(value)),
    issued,
    shown,
  );
}

/** One line of output without its secrets: what `mask` (valueMask) finds and the common forms of credentials. */
export function safeLine(input, mask) {
  const line = stripVTControlCharacters(input);
  const labeled = auditText(line)
    .replace(/\b(?:csrf|authorization|cookie)\s*[:=].*/gi, '[redacted]')
    .replace(/(https?:\/\/)[^\s/]*@/gi, '$1[redacted]@')
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[redacted]');
  // Matching a label can consume only part of a declared value. Replacing a short declared value first can
  // also break a label such as "Bearer". Suppress the whole line when both kinds of redaction apply.
  if (labeled !== line) return mask.found(line) ? '[redacted]' : labeled;
  return mask.apply(line);
}

export function captureCompanionStderr(app, stream, apps = [app], portals = []) {
  if (!app.captureStderr) return null;
  let buffer = '',
    clipped = false;
  const receive = (chunk) => {
    buffer += chunk;
    if (buffer.length > BUFFER_CHARS) {
      clipped = true;
      buffer = buffer.slice(-BUFFER_CHARS);
    }
  };
  stream.setEncoding('utf8');
  stream.on('data', receive);
  return {
    text() {
      const lines = buffer.split(/\r\n|[\r\n]/);
      while (lines.at(-1) === '') lines.pop();
      // The discarded prefix may include a credential label or the beginning of a secret.
      if (clipped) lines.shift();
      const mask = outputSecrets(apps, portals);
      return lines
        .slice(-REPORT_LINES)
        .map((line) => safeLine(line, mask))
        .join('\n')
        .slice(-REPORT_CHARS);
    },
    detach() {
      stream.off('data', receive);
      buffer = '';
    },
  };
}
