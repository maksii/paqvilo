// Detached runner of a /_setup/ preview operation (lense/setup/preview.mjs): runs `paqvilo mirage stop` and/or
// `paqvilo mirage start` for one configuration and site, and records progress in the operation file.
// Arguments: <operation file> <start|stop|restart> <--config|--project> <file> <site> <resolved selection> <carried
// record fields and the start to end first> [--start-token <token>], which identifies this process on Windows
// (lense/process-identity.mjs).
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitOutSharingHold } from '../../mirage/lib/record-file-lease.mjs';
import { replaceBytes } from '../../mirage/lib/start-writes.mjs';
import { processIdentity, START_TOKEN_OPTION } from '../process-identity.mjs';
import { exitStatus } from '../signal-forwarding.mjs';
import {
  commandReport,
  END_START_GRACE_MS,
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
/** Whether the record names another runner: a stop that ends this start has written its own. */
const replaced = () =>
  waitOutSharingHold(target, () => fs.readFile(target, 'utf8')).then(
    (text) => JSON.parse(text).pid !== process.pid,
    () => false,
  );
let began;
let recorded = false;
const record = async (value) => {
  // A stop that writes its record between this read and the rename below is still overwritten.
  if (recorded && (await replaced())) process.exit(exitStatus(null, 'SIGTERM'));
  await replaceBytes(target, {
    bytes: JSON.stringify({
      ...carried,
      action,
      site: site || null,
      pid: process.pid,
      process: recordedProcess,
      began,
      at: new Date().toISOString(),
      ...value,
    }),
  });
  recorded = true;
};

// A stop lists the processes of this start and then ends them. A command that began in between is not in that list: it is
// found as the child of this process, which therefore stays until its command has ended. A signal to this process alone is
// passed on after the time in which a stop ends all of them.
let command = null;
let ending = false;
process.on('SIGTERM', () => {
  if (!command) process.exit(exitStatus(null, 'SIGTERM'));
  if (!ending) setTimeout(() => command.kill('SIGTERM'), END_START_GRACE_MS);
  ending = true;
});

// Setup writes the first record and then a line. The end of the setup process, or a lost connection to it, counts as well.
await once(process.stdin, 'readable').catch(() => {});
process.stdin.destroy();

const steps = action === 'restart' ? ['stop', 'start'] : [action];
for (const step of steps) {
  began = new Date().toISOString();
  await record({ state: 'running', step });
  if (step === 'stop' && (cancel || selection?.stop)) {
    try {
      if (cancel) await endStart(cancel);
      // A start that finished at this moment has left a running preview; one started before it stays.
      if (selection) await stopSelectedPreview(selection.stop ?? { ...selection, since: cancel.began }, { file, site });
    } catch (error) {
      await record({ state: 'failed', step, message: error.message });
      process.exit(1);
    }
    if (selection) continue;
  }
  const options = selection && site ? ['--portals', 'selected'] : [];
  if (selection?.profile) options.push('--source-profile', selection.profile);
  if (selection?.env) options.push('--env', selection.env);
  // A restart can carry launch flags without a source selection (a project, or a single checkout).
  // They were checked against this site by Setup, and apply only to the new process.
  if (step === 'start' && action === 'restart' && selection?.launchFlags) options.push(...selection.launchFlags);
  const result = await runCommand(
    [bin, 'mirage', step, flag, file, ...(site ? ['--site', site] : []), ...options, '--json'],
    {
      cwd: path.dirname(file),
      limitMs: step === 'stop' ? STOP_LIMIT_MS : null,
      started: (child) => {
        command = child;
      },
    },
  );
  // The record belongs to the stop that ended this start.
  if (ending) process.exit(exitStatus(null, 'SIGTERM'));
  command = null;
  const json = commandReport(result);
  if (result.limitMs || result.status !== 0 || json?.ok === false) {
    await record({ state: 'failed', step, message: failureReason(step, result) });
    process.exit(1);
  }
  if (step === 'start') await record({ state: 'running', step, url: json?.url ?? null });
}
await record({ state: 'done', step: steps.at(-1) });
