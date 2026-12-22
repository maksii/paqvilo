// Detached runner of a /_setup/ preview operation (lense/setup/preview.mjs): runs `paqvilo mirage stop` and/or
// `paqvilo mirage start` for one configuration and site, and records progress in the operation file.
// Arguments: <operation file> <start|stop|restart> <--config|--project> <file> <site> <resolved selection> <carried
// record fields and the start to end first> [--start-token <token>], which identifies this process on Windows
// (lense/process-identity.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { processIdentity, START_TOKEN_OPTION } from '../process-identity.mjs';
import {
  commandReport,
  endStart,
  failureReason,
  runCommand,
  STOP_LIMIT_MS,
  stopSelectedPreview,
} from './preview-command.mjs';

const [target, action, flag, file, site, encoded, encodedState, tokenOption, token] = process.argv.slice(2);
const selection = JSON.parse(encoded ?? 'null');
const { cancel, ...carried } = JSON.parse(encodedState ?? '{}');
const bin = fileURLToPath(new URL('../../bin/paqvilo.mjs', import.meta.url));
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

const steps = action === 'restart' ? ['stop', 'start'] : [action];
for (const step of steps) {
  began = new Date().toISOString();
  record({ state: 'running', step });
  if (step === 'stop' && (cancel || selection)) {
    try {
      if (cancel) await endStart(cancel);
      // A start that finished at this moment has left a running preview; one started before it stays.
      if (selection) await stopSelectedPreview(selection.stop ?? { ...selection, since: cancel.began }, { file, site });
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
  if (result.limitMs || result.status !== 0 || json?.ok === false) {
    record({ state: 'failed', step, message: failureReason(step, result) });
    process.exit(1);
  }
  if (step === 'start') record({ state: 'running', step, url: json?.url ?? null });
}
record({ state: 'done', step: steps.at(-1) });
