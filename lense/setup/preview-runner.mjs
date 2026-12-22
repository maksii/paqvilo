// Detached runner of a /_setup/ preview operation (lense/setup/preview.mjs): runs `paqvilo mirage stop` and/or
// `paqvilo mirage start` for one configuration and site, and records progress in the operation file.
// Arguments: <operation file> <start|stop|restart> <--config|--project> <file> <site> <resolved selection> <carried
// record fields and the start to end first> [--start-token <token>]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { processIdentity, START_TOKEN_OPTION } from '../process-identity.mjs';
import { commandReport, endStart, failureReason, runCommand } from './preview-command.mjs';

const [target, action, flag, file, site, encoded, encodedState, tokenOption, token] = process.argv.slice(2);
const selection = JSON.parse(encoded ?? 'null');
const { cancel, ...carried } = JSON.parse(encodedState ?? '{}');
const bin = fileURLToPath(new URL('../../bin/paqvilo.mjs', import.meta.url));
// A stop is short; a start may build for as long as its preStart commands need, and the CLI ends a silent one itself.
const STOP_LIMIT_MS = 180_000;
// A later stop ends this process only while it is still the recorded one.
const recordedProcess = tokenOption === START_TOKEN_OPTION ? `token:${token}` : processIdentity(process.pid);
let began;
const record = (value) =>
  fs.writeFileSync(
    target,
    JSON.stringify({
      ...carried,
      action,
      site: site || null,
      pid: process.pid,
      process: recordedProcess,
      began,
      at: new Date().toISOString(),
      ...value,
    }),
  );

// Recheck the exact owner after detaching. A catalogue-wide CLI stop would also
// stop siblings sharing this folder. The ordinary ownership and PID checks still apply.
async function stopSelected({ pid, env, profile, port, since }) {
  const { miragePaths, ownedSessions, stopOwnedSessions } = await import('../commands/mirage.mjs');
  const paths = miragePaths(null, { config: file });
  const selected = ({ pid: owner, url, identity, startedAt }) => {
    const scope = identity?.scope;
    return (
      (since ? Date.parse(startedAt) >= Date.parse(since) : owner === pid && URL.parse(url)?.port === port) &&
      scope?.configFile &&
      path.relative(file, scope.configFile) === '' &&
      (scope.catalogueSite ?? scope.siteName) === site &&
      identity.env === env &&
      (identity.sourceSelection?.name ?? 'default') === (profile ?? 'default')
    );
  };
  const pids = (await ownedSessions(paths)).filter(selected).map((owner) => owner.pid);
  if (!pids.length) {
    // The start that was ended has left no preview.
    if (since) return;
    throw new Error('The selected preview changed. Refresh before stopping it.');
  }
  const { stopped } = await stopOwnedSessions({ paths, pids });
  if (!pids.every((id) => stopped.some((item) => item.pid === id)))
    throw new Error('The selected preview could not be stopped. Refresh and check its status.');
}

const steps = action === 'restart' ? ['stop', 'start'] : [action];
for (const step of steps) {
  began = new Date().toISOString();
  record({ state: 'running', step });
  if (step === 'stop' && (cancel || selection)) {
    try {
      if (cancel) await endStart(cancel);
      // A start that finished at this moment has left a running preview; one started before it stays.
      if (selection) await stopSelected(selection.stop ?? { ...selection, since: cancel.began });
    } catch (error) {
      record({ state: 'failed', step, message: error.message });
      process.exit(1);
    }
    if (selection) continue;
  }
  const options = selection ? ['--portals', 'selected', '--source-profile', selection.profile] : [];
  if (selection?.env) options.push('--env', selection.env);
  const result = await runCommand(
    [bin, 'mirage', step, flag, file, ...(site ? ['--site', site] : []), ...options, '--json'],
    { cwd: path.dirname(file), limitMs: step === 'stop' ? STOP_LIMIT_MS : null },
  );
  const json = commandReport(result);
  if (result.status !== 0 || json?.ok === false) {
    record({ state: 'failed', step, message: failureReason(step, result) });
    process.exit(1);
  }
  if (step === 'start') record({ state: 'running', step, url: json?.url ?? null });
}
record({ state: 'done', step: steps.at(-1) });
