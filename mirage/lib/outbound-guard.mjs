// The loopback-only guard of a child process and everything it starts: a preload for Node and a startup hook for .NET.
// Both are switched on through environment variables, which children inherit. What they cannot refuse they append to a
// file, which is read here. The guard is for trusted code; it is no sandbox.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSync } from '../../lense/child-output.mjs';
import { environmentValue, mergeEnvironments } from '../../lense/environment-names.mjs';
import { compileCached, compileCacheKey, compilerIdentity } from './compile-cache.mjs';
import { dotnetCompile } from './clr-dotnet.mjs';
import { dotnetToolchain } from './clr-toolchain.mjs';

const NODE_GUARD = fileURLToPath(new URL('./outbound-guard-node.cjs', import.meta.url));
const HOOK_SOURCE = fileURLToPath(new URL('./outbound-guard-hook.cs', import.meta.url));
const HOOK_FILE = 'PaqviloOutboundGuard.dll';
// hang guard only: the compiler needs a second
const COMPILE_GUARD_MS = 120_000;
const REPORT_POLL_MS = 500;
const MAX_REPORTS = 100; // per service
const MAX_REPORT_CHARS = 500;

/** Compiles the startup hook into `into`. The SDK's own netstandard reference needs no package download. */
function buildHook(toolchain, into, run) {
  const compile = [path.join(toolchain.sdkDirectory, 'ref', 'netstandard.dll')];
  const inputs = { csc: path.join(toolchain.sdkDirectory, 'Roslyn', 'bincore', 'csc.dll'), compile };
  compileCached({
    key: compileCacheKey(['outbound-guard/1', compilerIdentity(inputs.csc), fs.readFileSync(HOOK_SOURCE)]),
    files: [HOOK_FILE],
    into,
    build(folder) {
      const out = path.join(folder, HOOK_FILE);
      const build = dotnetCompile(toolchain, inputs, {
        out,
        target: 'library',
        sources: [HOOK_SOURCE],
        run,
        timeout: COMPILE_GUARD_MS,
      });
      if (build.error || build.status !== 0)
        throw new Error(
          'The outbound guard for .NET companion services did not compile: ' +
            String(build.error?.message ?? build.stdout + build.stderr).trim(),
        );
    },
  });
  return path.join(into, HOOK_FILE);
}

const PROXY_VARIABLE = /^(?:(?:https?|all)_proxy|node_use_env_proxy)$/i;
/** The proxy settings in `env` the guard takes away: a proxy, also one on loopback, forwards requests to other hosts. */
export const proxyVariables = (env) =>
  Object.keys(env)
    .filter((name) => PROXY_VARIABLE.test(name) && env[name])
    .sort((a, b) => (a < b ? -1 : 1));

/** Passes each new line of `file` once to `reported`. Returns the end of it, which reads what is left. */
function followReports(file, reported) {
  fs.writeFileSync(file, '');
  const seen = new Set();
  const read = () => {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return; // A temporary folder can be emptied.
    }
    for (const line of text.slice(0, text.lastIndexOf('\n') + 1).split(/\r?\n/)) {
      const entry = line.slice(0, MAX_REPORT_CHARS);
      if (!entry || seen.has(entry) || seen.size >= MAX_REPORTS) continue;
      seen.add(entry);
      reported(entry);
    }
  };
  fs.watchFile(file, { interval: REPORT_POLL_MS, persistent: false }, read);
  return () => {
    fs.unwatchFile(file, read);
    read();
  };
}

const isDotnet = (command) => /^dotnet(?:\.exe)?$/i.test(path.basename(command.replaceAll('\\', '/')));

/**
 * Prepares the guard for a set of child processes. `rewrites` is an ordered list of { from, to } URL prefixes, as
 * pluginOutboundSettings returns it. `environment(env, command, reported)` returns `env` with the guard switched on; startup
 * hooks and Node options that `env` already sets keep running, after the guard. Its proxy settings are left out; the caller
 * reports them (proxyVariables). `reported(text)` receives what the processes do that the guard cannot refuse. `close()` removes the compiled hook once the processes have ended.
 */
export function outboundGuard(rewrites, { toolchain = dotnetToolchain(), run = runSync } = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-outbound-guard-'));
  const followed = [];
  const close = () => {
    for (const end of followed.splice(0)) end();
    try {
      fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      /* a process that is still ending holds the file */
    }
  };
  let hook;
  try {
    // Without an SDK the hook is a missing file: .NET then refuses to start the process instead of running it unguarded.
    hook = toolchain
      ? buildHook(toolchain, folder, run)
      : path.join(folder, 'outbound-loopback-only-needs-a-dotnet-sdk-10-or-later.dll');
  } catch (error) {
    close();
    throw error;
  }
  const rules = rewrites.map(({ from, to }) => `${from} ${to}`).join(' ');
  return {
    close,
    environment(env, command = [], reported = () => {}) {
      if (!toolchain && command[0] && isDotnet(command[0]))
        throw new Error('outbound: loopback-only needs a .NET SDK 10 or later to guard a .NET companion service.');
      const proxies = new Set(proxyVariables(env));
      const reports = path.join(folder, `reports-${followed.length}.txt`);
      followed.push(followReports(reports, reported));
      const after = (guard, name, separator) => [guard, environmentValue(env, name)].filter(Boolean).join(separator);
      return mergeEnvironments([
        Object.fromEntries(Object.entries(env).filter(([name]) => !proxies.has(name))),
        {
          PAQVILO_OUTBOUND_REWRITES: rules,
          PAQVILO_OUTBOUND_REPORT: reports,
          // Quoted: the installation folder may contain spaces.
          NODE_OPTIONS: after('--require ' + JSON.stringify(NODE_GUARD), 'NODE_OPTIONS', ' '),
          DOTNET_STARTUP_HOOKS: after(hook, 'DOTNET_STARTUP_HOOKS', path.delimiter),
        },
      ]);
    },
  };
}
