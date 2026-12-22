// The steps of a /_setup/ preview operation. preview-runner.mjs runs them and records how each one ends.
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../../bin/paqvilo.mjs', import.meta.url));

// A stop waits for the work its runtime finishes, while the page can start no other operation. After this limit only the
// wait ends, never the runtime. A start has no limit here: `mirage start` limits the silence of its runtime, and its
// preStart commands may take as long as they need. The page can cancel a start (cancelPreviewStart in preview.mjs).
const STOP_LIMIT_MS = 180_000;
const STILL_STOPPING =
  'The preview has not stopped yet: it is still finishing its work. Check its status again in a moment.';

const parsed = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** The last line of an error output that is a message, not a progress record of the start. */
const lastMessage = (text) =>
  String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .findLast((line) => line && parsed(line)?.type !== 'startup') ?? '';

/** Runs `paqvilo mirage <step>` with these selectors and returns its JSON result; a failed step throws its reason. */
export function runMirageStep(step, selectors, { cwd, run = spawnSync }) {
  const result = run(process.execPath, [BIN, 'mirage', step, ...selectors, '--json'], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    ...(step === 'stop' ? { timeout: STOP_LIMIT_MS } : {}),
  });
  if (result.error?.code === 'ETIMEDOUT') throw new Error(STILL_STOPPING);
  const output = result.stdout ?? '';
  const json = parsed(output.slice(output.indexOf('{')));
  if (result.status === 0 && json?.ok !== false) return json;
  const reason = json?.errors?.[0]?.message ?? (lastMessage(result.stderr) || result.error?.message);
  throw new Error(reason || `paqvilo mirage ${step} failed.`);
}

/**
 * Stops one preview of a site that has several. The exact owner is checked again after detaching: a catalogue-wide
 * stop would also stop siblings sharing this folder. The ordinary ownership and PID checks still apply.
 */
export async function stopSelectedPreview(
  { pid, env, profile, port },
  { file, site, limit = delay(STOP_LIMIT_MS, undefined, { ref: false }), lifecycle },
) {
  const { miragePaths, ownedSessions, stopOwnedSessions } = lifecycle ?? (await import('../commands/mirage.mjs'));
  const paths = miragePaths(null, { config: file });
  const owner = (await ownedSessions(paths)).find((entry) => entry.pid === pid);
  const identity = owner?.identity;
  const scope = identity?.scope;
  if (
    !scope?.configFile ||
    URL.parse(owner.url)?.port !== port ||
    path.relative(file, scope.configFile) !== '' ||
    (scope.catalogueSite ?? scope.siteName) !== site ||
    identity.env !== env ||
    (identity.sourceSelection?.name ?? 'default') !== (profile ?? 'default')
  )
    throw new Error('The selected preview changed. Refresh before stopping it.');
  const result = await Promise.race([stopOwnedSessions({ paths, pids: [pid] }), limit]);
  if (!result) throw new Error(STILL_STOPPING);
  if (!result.stopped.some((item) => item.pid === pid))
    throw new Error('The selected preview could not be stopped. Refresh and check its status.');
}
