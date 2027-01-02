// The companion services that a configuration starts, without starting them: for tests and tools that check what will run.
import path from 'node:path';
import { companionOptions } from './companion-options.mjs';
import { PLACEHOLDER } from './startup-profiles.mjs';
import { looksSecret } from './companion-redaction.mjs';
import { assertKnownOptions } from './known-options.mjs';
import { SELECTION_OPTIONS } from './runtime-option-names.mjs';

const DESCRIBED = [...SELECTION_OPTIONS, 'companionOverrides', 'pluginRules'];

/** A placeholder is no secret, whatever the name of its variable: only the text around it can be one. */
const shown = (values = {}, plain = []) =>
  Object.fromEntries(
    Object.entries(values).map(([name, value]) => [
      name,
      !plain.includes(name) && looksSecret(name, value.replaceAll(PLACEHOLDER, '')) ? '[redacted]' : value,
    ]),
  );

function described(service) {
  const { name, dir, devServer, localAppUrl, dynamic, readinessTemplate, builds, ...settings } = service;
  delete settings.config;
  const { command, cwd = '.', env, timeoutMs } = devServer;
  const address = readinessTemplate?.text ?? localAppUrl;
  return structuredClone({
    ...settings,
    name,
    command,
    cwd: path.resolve(dir, cwd),
    env: shown(env, service.plainEnv),
    environmentVariables: shown(service.environmentVariables),
    ...(builds && { builds: builds.map((build) => build.name) }),
    // Mirage chooses the port at the start, so only the path is known.
    ...(dynamic && !readinessTemplate
      ? { readinessPath: new URL(address).pathname + new URL(address).search }
      : { [readinessTemplate?.setting ?? 'readinessUrl']: address }),
    ...(timeoutMs !== undefined && { timeoutMs }),
  });
}

/** The services that createSimulator would start with the same options, in their order. Nothing is started. */
export async function loadCompanionServices(options) {
  const call = 'loadCompanionServices(options)';
  assertKnownOptions(call, options, DESCRIBED);
  if (options?.config == null && options?.projectFile == null)
    throw new TypeError(`${call} requires config and site, or projectFile.`);
  const { expandConfiguredOptions } = await import('./configured-runtime.mjs');
  const resolved = companionOptions(await expandConfiguredOptions(call, options, { allowMissingSolutions: true }));
  const services = resolved.companionServices ?? resolved.startupProfile?.companionServices ?? [];
  return services.map(described);
}
