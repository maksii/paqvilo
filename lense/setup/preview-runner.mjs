// Detached runner of a /_setup/ preview operation (lense/setup/preview.mjs): runs `paqvilo mirage stop` and/or
// `paqvilo mirage start` for one configuration and site, and records progress in the operation file.
// Arguments: <operation file> <start|stop|restart> <--config|--project> <file> [site] [resolved selection]
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [target, action, flag, file, site, encoded] = process.argv.slice(2);
const selection = JSON.parse(encoded ?? 'null');
const bin = fileURLToPath(new URL('../../bin/paqvilo.mjs', import.meta.url));
const record = (value) =>
  fs.writeFileSync(
    target,
    JSON.stringify({ action, site: site || null, pid: process.pid, at: new Date().toISOString(), ...value }),
  );
const report = (text) => {
  try {
    return JSON.parse(text.slice(text.indexOf('{')));
  } catch {
    return null;
  }
};
const lastLine = (text) =>
  String(text ?? '')
    .trim()
    .split(/\r?\n/)
    .findLast(Boolean) ?? '';

// Recheck the exact owner after detaching. A catalogue-wide CLI stop would also
// stop siblings sharing this folder. The ordinary ownership and PID checks still apply.
async function stopSelected({ pid, env, profile, port }) {
  const { miragePaths, ownedSessions, stopOwnedSessions } = await import('../commands/mirage.mjs');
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
  const result = await stopOwnedSessions({ paths, pids: [pid] });
  if (!result.stopped.some((item) => item.pid === pid))
    throw new Error('The selected preview could not be stopped. Refresh and check its status.');
}

const steps = action === 'restart' ? ['stop', 'start'] : [action];
for (const step of steps) {
  record({ state: 'running', step });
  if (selection && step === 'stop') {
    try {
      await stopSelected(selection.stop);
    } catch (error) {
      record({ state: 'failed', step, message: error.message });
      process.exit(1);
    }
    continue;
  }
  const options = selection ? ['--portals', 'selected', '--source-profile', selection.profile] : [];
  if (selection?.env) options.push('--env', selection.env);
  const result = spawnSync(
    process.execPath,
    [bin, 'mirage', step, flag, file, ...(site ? ['--site', site] : []), ...options, '--json'],
    { cwd: path.dirname(file), encoding: 'utf8', timeout: 180_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
  );
  const json = report(result.stdout ?? '');
  if (result.status !== 0 || json?.ok === false) {
    record({
      state: 'failed',
      step,
      message:
        json?.errors?.[0]?.message ??
        (lastLine(result.stderr) || result.error?.message || `paqvilo mirage ${step} failed.`),
    });
    process.exit(1);
  }
  if (step === 'start') record({ state: 'running', step, url: json?.url ?? null });
}
record({ state: 'done', step: steps.at(-1) });
