// Detached runner of a /_setup/ preview operation (lense/setup/preview.mjs): runs `paqvilo mirage stop` and/or
// `paqvilo mirage start` for one configuration and site, and records progress in the operation file.
// Arguments: <operation file> <start|stop|restart> <--config|--project> <file> <site> <resolved selection>
// [--start-token <token>], which identifies this process on Windows (lense/process-identity.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { processIdentity } from '../process-identity.mjs';
import { runMirageStep, stopSelectedPreview } from './preview-step.mjs';

const [target, action, flag, file, site, encoded, , token] = process.argv.slice(2);
const identity = token ? `token:${token}` : processIdentity(process.pid);
const selection = JSON.parse(encoded ?? 'null');
const owner = { site: site || null, file: path.basename(file) };
const record = (value) =>
  fs.writeFileSync(
    target,
    JSON.stringify({ action, ...owner, pid: process.pid, identity, at: new Date().toISOString(), ...value }),
  );

const options = selection ? ['--portals', 'selected', '--source-profile', selection.profile] : [];
if (selection?.env) options.push('--env', selection.env);
const selectors = [flag, file, ...(site ? ['--site', site] : []), ...options];

const steps = action === 'restart' ? ['stop', 'start'] : [action];
for (const step of steps) {
  record({ state: 'running', step });
  try {
    if (selection && step === 'stop') await stopSelectedPreview(selection.stop, { file, site });
    else {
      const result = runMirageStep(step, selectors, { cwd: path.dirname(file) });
      if (step === 'start') record({ state: 'running', step, url: result?.url ?? null });
    }
  } catch (error) {
    record({ state: 'failed', step, message: error.message });
    process.exit(1);
  }
}
record({ state: 'done', step: steps.at(-1) });
