// The opt-in log file of a companion service: its standard output and error, line by line, with secrets masked.
import fs from 'node:fs';
import path from 'node:path';
import { outputSecrets, safeLine } from './companion-stderr.mjs';

const MAX_LINE_CHARS = 64 * 1024;
const MAX_FILE_BYTES = 10 * 1024 * 1024;

/** `logFile`: true, or a relative path of a .log file, so that it can never replace a state or session file. */
export function companionLogFile(value, label) {
  if (value === undefined || typeof value === 'boolean') return value || undefined;
  const parts = typeof value === 'string' ? value.split(/[\\/]/) : [];
  if (!/^[\w. -]+\.log$/i.test(parts.at(-1)) || !parts.every((part) => /^[\w. -]+$/.test(part) && !/^\.+$/.test(part)))
    throw new Error(label + ' must be true, or the relative path of a .log file in the state directory.');
  return parts.join('/');
}

const inside = (root, file) => {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};

function existingFolder(folder) {
  while (!fs.existsSync(folder)) folder = path.dirname(folder);
  return folder;
}

// Opened at launch, so an earlier run's output is gone and a file that cannot be written fails the start.
function openLog(stateDir, file, name) {
  fs.mkdirSync(stateDir, { recursive: true });
  const folder = path.dirname(file);
  if (!inside(fs.realpathSync(stateDir), fs.realpathSync(existingFolder(folder))))
    throw new Error('Companion service ' + name + ': logFile leaves the state directory.');
  fs.mkdirSync(folder, { recursive: true });
  // A link in place of the file is refused, so the output cannot replace a file somewhere else.
  const { O_WRONLY, O_CREAT, O_TRUNC, O_NOFOLLOW = 0 } = fs.constants;
  return fs.openSync(file, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0o600);
}

/** Splits the chunks of one stream into complete lines; a line without an end is given up at MAX_LINE_CHARS. */
export function lineReader(write) {
  let rest = '',
    skipping = false;
  return {
    push(chunk) {
      const lines = (rest + chunk).split(/\r\n|\n/);
      rest = lines.pop();
      if (skipping && lines.length) {
        lines.shift();
        skipping = false;
      }
      // A cut line could show part of a value that is masked only as a whole.
      if (rest.length > MAX_LINE_CHARS) {
        if (!skipping) lines.push(null);
        skipping = true;
        rest = '';
      } else if (skipping) rest = '';
      if (lines.length) write(lines);
    },
    end() {
      if (rest && !skipping) write([rest]);
      rest = '';
    },
  };
}

/** Writes lines to an open, empty log file, each masked before it reaches the file. */
export function logWriter(descriptor, mask, maxBytes = Infinity) {
  let size = 0,
    open = true;
  const append = (text) => {
    const bytes = Buffer.from(text);
    if (size + bytes.length > maxBytes) {
      fs.ftruncateSync(descriptor, 0);
      size = 0;
      const note = Buffer.from('[earlier output was removed at the size limit]\n');
      size += fs.writeSync(descriptor, note, 0, note.length, 0);
    }
    size += fs.writeSync(descriptor, bytes, 0, bytes.length, size);
  };
  return {
    write(lines) {
      if (!open) return;
      try {
        for (const line of lines)
          append((line === null ? '[a line without an end was omitted]' : safeLine(line, mask)) + '\n');
      } catch {
        // A full disk ends the log, not the service.
        this.close();
      }
    },
    close() {
      if (!open) return;
      open = false;
      fs.closeSync(descriptor);
    },
  };
}

/**
 * The log files of one group of services in `stateDir`, truncated now. `capture(app, child)` writes the output of a
 * started child; `close()` releases the files of children that never started. Services without `logFile` are ignored.
 */
export function companionLogs(apps, portals, stateDir, { maxBytes = MAX_FILE_BYTES } = {}) {
  const logs = new Map();
  const close = () => {
    for (const log of logs.values()) log.close();
  };
  const mask = outputSecrets(apps, portals, { known: true });
  const files = new Set();
  try {
    for (const app of apps) {
      if (!app.logFile) continue;
      if (!stateDir)
        throw new Error(
          'Companion service ' +
            app.name +
            ': logFile needs the stateDir option of createSimulator, or a stateFile that the runtime writes.',
        );
      const file = path.resolve(stateDir, app.logPath);
      if (files.has(file.toLowerCase()))
        throw new Error('Two companion services write the same logFile ' + app.logPath);
      files.add(file.toLowerCase());
      logs.set(app, logWriter(openLog(stateDir, file, app.name), mask, maxBytes));
    }
  } catch (error) {
    close();
    throw error;
  }
  return {
    capture(app, child) {
      const log = logs.get(app);
      if (!log) return;
      for (const stream of [child.stdout, child.stderr]) {
        const reader = lineReader((lines) => log.write(lines));
        stream.setEncoding('utf8').on('data', reader.push);
        stream.once('end', reader.end);
      }
      child.once('close', () => log.close());
    },
    close,
  };
}
