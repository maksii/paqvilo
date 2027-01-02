// `serviceClient: true` of a companion service and `--service-client` of the Functions host: a .NET program reaches the
// local Dataverse API through `new ServiceClient(connectionString)` as it is written for a real organization.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSync } from '../../lense/child-output.mjs';
import { environmentValue, mergeEnvironments } from '../../lense/environment-names.mjs';
import { dotnetToolchain } from './clr-toolchain.mjs';
import { buildDotnetHook } from './dotnet-startup-hook.mjs';
import { isLoopbackOrigin } from './dataverse-settings.mjs';

const HOOK = {
  source: fileURLToPath(new URL('./service-client-hook.cs', import.meta.url)),
  file: 'PaqviloServiceClient.dll',
  label: 'The ServiceClient startup hook',
};

/**
 * `env` with the startup hook, compiled into the folder `into`, and the `origin` of the local Dataverse API. Startup
 * hooks that `env` already names keep running.
 */
export function serviceClientEnvironment(
  env,
  { origin, into, toolchain = dotnetToolchain(), run = runSync, label = 'serviceClient' },
) {
  if (!toolchain) throw new Error(`${label} needs a .NET SDK 10 or later to prepare the .NET program.`);
  const hook = buildDotnetHook(HOOK, { toolchain, into, run });
  return mergeEnvironments([
    env,
    {
      PAQVILO_SERVICE_CLIENT_ORIGIN: origin,
      DOTNET_STARTUP_HOOKS: [hook, environmentValue(env, 'DOTNET_STARTUP_HOOKS')].filter(Boolean).join(path.delimiter),
    },
  ]);
}

/**
 * Adds the hook to the environment of each companion service that asks for it. Returns the `rewrites` that the outbound
 * guard needs, since it sees a request before the hook does, and `close()`, which removes the compiled hook.
 */
export function companionServiceClients(apps, dataverse) {
  const asking = apps.filter((app) => app.serviceClient);
  if (!asking.length) return { rewrites: [], close() {} };
  if (!dataverse?.origin)
    throw new Error(
      `Companion service ${asking[0].name}: serviceClient requires the local Dataverse API. Set dataverse.enabled: true.`,
    );
  const into = fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-service-client-'));
  const close = () => {
    try {
      fs.rmSync(into, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      /* a process that is still ending holds the file */
    }
  };
  try {
    for (const { name, devServer } of asking)
      devServer.env = serviceClientEnvironment(devServer.env, {
        origin: dataverse.origin,
        into,
        label: `Companion service ${name}: serviceClient`,
      });
  } catch (error) {
    close();
    throw error;
  }
  return { rewrites: authorityQuestion(dataverse.authorityOrigin ?? dataverse.origin), close };
}

// MSAL asks login.microsoftonline.com, on the port of the authority, whether it knows an authority.
function authorityQuestion(authority) {
  const { protocol, port } = new URL(authority);
  if (protocol !== 'http:' || !isLoopbackOrigin(authority)) return [];
  const question = '/common/discovery/instance';
  return [{ from: `https://login.microsoftonline.com${port && ':' + port}${question}`, to: authority + question }];
}
