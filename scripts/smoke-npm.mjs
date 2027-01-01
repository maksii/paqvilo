import { spawnSync } from 'node:child_process';
import { CHILD_HANG_GUARD_MS, runSmokeProcess } from './smoke-process.mjs';

/** Force the offline smoke settings without inherited npm configuration aliases. */
export function offlineSmokeEnv(source = process.env) {
  const env = { ...source };
  const settings = {
    npm_config_offline: 'true',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
  };
  for (const key of Object.keys(env)) if (Object.hasOwn(settings, key.toLowerCase())) delete env[key];
  return Object.assign(env, settings);
}

const smokeNpmEnv = (args) => (args.includes('--offline') ? offlineSmokeEnv() : { ...process.env });
function smokeNpmOutput(args, result) {
  if (result.status !== 0 || result.error) {
    const detail = result.error?.message ?? `${result.stdout}\n${result.stderr}`;
    throw new Error(`npm ${args[0]} failed: ${detail}`, {
      cause: result.error,
    });
  }
  return result.stdout;
}

/** Run the configured npm CLI and report its output or failure. */
export function runSmokeNpm(npm, args, cwd, timeout = CHILD_HANG_GUARD_MS) {
  const result = spawnSync(process.execPath, [npm, ...args], {
    cwd,
    env: smokeNpmEnv(args),
    encoding: 'utf8',
    windowsHide: true,
    timeout,
    maxBuffer: 4 * 1024 * 1024,
  });
  return smokeNpmOutput(args, result);
}

/** The same without blocking, for smoke checks that run side by side. */
export async function runSmokeNpmAsync(npm, args, cwd, timeout = CHILD_HANG_GUARD_MS) {
  return smokeNpmOutput(
    args,
    await runSmokeProcess(process.execPath, [npm, ...args], { cwd, env: smokeNpmEnv(args), timeout }),
  );
}
