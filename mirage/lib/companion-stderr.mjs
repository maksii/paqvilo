import { stripVTControlCharacters } from 'node:util';
import { companionRedactions } from './companion-redaction.mjs';
import { auditText } from './audit-log.mjs';

const BUFFER_CHARS = 8192;
const REPORT_CHARS = 1000;
const REPORT_LINES = 5;

function redactions(apps, portals) {
  const credentials = portals.map((portal) => portal.csrf);
  for (const app of apps) credentials.push(...Object.values(app.devServer.env));
  return companionRedactions(credentials, { lines: true });
}

function safeLine(input, values) {
  let line = stripVTControlCharacters(input);
  const labeled = auditText(line)
    .replace(/\b(?:csrf|authorization|cookie)\s*[:=].*/gi, '[redacted]')
    .replace(/(https?:\/\/)[^\s/]*@/gi, '$1[redacted]@')
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[redacted]');
  // Matching a label can consume only part of a declared value. Replacing a short declared value first can
  // also break a label such as "Bearer". Suppress the whole line when both kinds of redaction apply.
  if (labeled !== line) return values.some((value) => line.includes(value)) ? '[redacted]' : labeled;
  // NUL cannot occur in a process environment value. Use it until all replacements are done so
  // a short value cannot match the replacement text and repeatedly expand the diagnostic.
  for (const value of values) line = line.replaceAll(value, '\0');
  return line.replaceAll('\0', '[redacted]');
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
      const values = redactions(apps, portals);
      return lines
        .slice(-REPORT_LINES)
        .map((line) => safeLine(line, values))
        .join('\n')
        .slice(-REPORT_CHARS);
    },
    detach() {
      stream.off('data', receive);
      buffer = '';
    },
  };
}
