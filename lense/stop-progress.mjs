// What a graceful stop still waits for, said on stderr: once after a short delay, then rarely. A quick stop says nothing.
//
// A runtime of `mirage start` or `mirage dev` writes its notice to its own log, where the command that stops it reads it.
import fs from 'node:fs/promises';

const DELAY_MS = 3000;
// The stopping command looks a little later than the runtime writes, so its notice is never one round old.
const RELAY_DELAY_MS = DELAY_MS + 1000;
const REPEAT_MS = 30_000;
const TAIL_BYTES = 64 * 1024;
const NOTICE = 'stopping: waiting for ';

const KINDS = [
  ['requests', 'request', 'requests'],
  ['jobs', 'background job', 'background jobs'],
  ['saves', 'save', 'saves'],
  ['companions', 'companion service', 'companion services'],
  ['devServers', 'dev server', 'dev servers'],
  ['pluginHosts', 'plug-in host', 'plug-in hosts'],
];

/** The pending work of several counts ({ jobs: 2, saves: 1 }) in words: "2 background jobs, 1 save". */
function pendingWorkText(counts) {
  const parts = KINDS.map(([kind, one, many]) => {
    const count = counts.reduce((sum, entry) => sum + (entry?.[kind] ?? 0), 0);
    const name = count === 1 ? one : many;
    return count ? `${count} ${name}` : null;
  }).filter(Boolean);
  return parts.join(', ') || 'the last connections and files to close';
}

/** The notice of a stopping runtime. */
export const stopNotice = (counts, hint = '') =>
  [`${NOTICE}${pendingWorkText(counts)}.`, hint].filter(Boolean).join(' ');

/** What the runtime that writes to `log` said last that its stop waits for, or null. */
async function loggedPendingWork(log) {
  let file;
  try {
    file = await fs.open(log, 'r');
    const { size } = await file.stat();
    const length = Math.min(size, TAIL_BYTES);
    const { buffer } = await file.read(Buffer.alloc(length), 0, length, size - length);
    const line = buffer
      .toString('utf8')
      .split('\n')
      .findLast((text) => text.startsWith(NOTICE));
    return line ? line.slice(NOTICE.length).split('.', 1)[0] : null;
  } catch {
    return null;
  } finally {
    await file?.close();
  }
}

/**
 * Settles as `work` does. While it takes longer than `delayMs`, writes the line `describe()` gives, then again every
 * `repeatMs`; no line, no output. The timer never keeps the process running.
 */
export async function announceWaiting(
  work,
  describe,
  { write = (line) => console.error(line), delayMs = DELAY_MS, repeatMs = REPEAT_MS } = {},
) {
  let timer,
    settled = false;
  const later = (ms) => {
    timer = setTimeout(announce, ms);
    timer.unref();
  };
  const announce = async () => {
    // A count that cannot be read must not end the process that is stopping.
    const line = await Promise.resolve()
      .then(describe)
      .catch(() => null);
    if (settled) return;
    if (line) write(line);
    later(repeatMs);
  };
  later(delayMs);
  try {
    return await work;
  } finally {
    settled = true;
    clearTimeout(timer);
  }
}

/**
 * announceWaiting for a command that waits for runtimes it has told to stop: [{ pid, log, unanswered }] still running.
 * `unanswered`: the runtime has not answered the request to stop, so it may not know of it.
 */
export const announceStoppingRuntimes = (work, running, { hint = '', delayMs = RELAY_DELAY_MS, ...options } = {}) =>
  announceWaiting(
    work,
    async () => {
      const lines = await Promise.all(
        running().map(async ({ pid, log, unanswered }) => {
          if (unanswered) return `mirage   pid ${pid} has not answered the request to stop.`;
          const waits = log ? await loggedPendingWork(log) : null;
          const reason = waits ? `: waiting for ${waits}` : '';
          return `mirage   pid ${pid} is still stopping${reason}.`;
        }),
      );
      return lines.length ? [...lines, ...(hint ? [`         ${hint}`] : [])].join('\n') : null;
    },
    { delayMs, ...options },
  );
