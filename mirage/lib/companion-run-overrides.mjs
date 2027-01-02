// What the caller of createSimulator changes in the declared companion services for one run (docs/public-api.md). The
// services are parsed already, so each changed one passes the checks of the parser again.
import { mergeEnvironments } from '../../lense/environment-names.mjs';
import { nameChoices } from './close-matches.mjs';
import { companionLogFile } from './companion-log.mjs';
import { assertKnownOptions } from './known-options.mjs';
import { assertManagedIdentity, companionProcessOptions, launchEnvironment, serviceApps } from './startup-profiles.mjs';

const FIELDS = [
  'env',
  'environmentVariables',
  'command',
  'args',
  'passEnv',
  'plainEnv',
  'captureStderr',
  'logFile',
  'timeoutMs',
];
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function entriesOf(value, at) {
  if (value === undefined) return { set: {}, removed: [] };
  if (!isMap(value)) throw new TypeError(`${at} must map names to values, or to null to remove them.`);
  const entries = Object.entries(value).filter(([, entry]) => entry !== undefined);
  return {
    set: Object.fromEntries(entries.filter(([, entry]) => entry !== null)),
    removed: entries.filter(([, entry]) => entry === null).map(([name]) => name),
  };
}

const spelled = (name) => (process.platform === 'win32' ? name.toUpperCase() : name);
const without = (values, names) => {
  const left = new Set(names.map(spelled));
  return Object.fromEntries(Object.entries(values).filter(([name]) => !left.has(spelled(name))));
};

function command(service, { command: replaced, args = [] }, at) {
  if (!Array.isArray(args)) throw new TypeError(`${at}.args must be an array of strings.`);
  if (replaced !== undefined && !Array.isArray(replaced))
    throw new TypeError(`${at}.command must be an array of strings.`);
  return [...(replaced ?? service.devServer.command), ...args];
}

function processSettings(service, override, env, at) {
  const { set, removed } = env;
  const { devServer } = service;
  const merged = mergeEnvironments([without(devServer.env ?? {}, removed), set]);
  // The parser takes a list of services and names the entry by its index.
  const [app] = withPlainLabel(at, () =>
    serviceApps(
      [
        {
          name: service.name,
          dir: '.',
          localAppUrl: service.localAppUrl,
          devServer: {
            ...devServer,
            command: command(service, override, at),
            env: merged,
            timeoutMs: override.timeoutMs ?? devServer.timeoutMs,
          },
        },
      ],
      at,
    ),
  );
  return app.devServer;
}
function withPlainLabel(at, run) {
  try {
    return run();
  } catch (error) {
    error.message = error.message.replace(`${at}[0]`, at);
    throw error;
  }
}

function overridden(service, override, at) {
  assertKnownOptions(at, override, FIELDS);
  const env = entriesOf(override.env, `${at}.env`);
  const variables = entriesOf(override.environmentVariables, `${at}.environmentVariables`);
  const devServer = processSettings(service, override, env, at);
  // A variable that this run sets or removes is no longer forwarded from the caller's own environment.
  const changed = new Set([...Object.keys(env.set), ...env.removed].map((name) => name.toUpperCase()));
  const passEnv = override.passEnv ?? service.passEnv.filter((name) => !changed.has(name.toUpperCase()));
  const declared = Array.isArray(passEnv) ? [...Object.keys(devServer.env), ...passEnv] : [];
  const settings = {
    ...service,
    passEnv,
    plainEnv: override.plainEnv ?? service.plainEnv.filter((name) => declared.includes(name)),
    captureStderr: override.captureStderr ?? service.captureStderr,
    env: devServer.env,
  };
  assertManagedIdentity({ ...settings, passEnv: Array.isArray(passEnv) ? passEnv : [] }, at);
  return {
    ...service,
    devServer,
    ...companionProcessOptions(settings, at),
    logFile: override.logFile === undefined ? service.logFile : companionLogFile(override.logFile, `${at}.logFile`),
    environmentVariables: {
      ...without(service.environmentVariables, variables.removed),
      ...launchEnvironment(variables.set, `${at}.environmentVariables`),
    },
  };
}

/** `holder` with `overrides`, a map of service names to changes, applied to its parsed `companionServices`. */
export function withCompanionOverrides(holder, overrides, at) {
  if (overrides === undefined || overrides === null) return holder;
  if (!isMap(overrides)) throw new TypeError(`${at} must map names of companion services to their changes.`);
  const services = holder?.companionServices ?? [];
  const names = services.map((service) => service.name);
  for (const name of Object.keys(overrides))
    if (!names.includes(name))
      throw new TypeError(
        `${at} names an unknown companion service '${name}'. ${nameChoices(name, names, 'companion services')}`,
      );
  if (!services.length) return holder;
  return {
    ...holder,
    companionServices: services.map((service) =>
      overrides[service.name] === undefined || !Object.hasOwn(overrides, service.name)
        ? service
        : overridden(service, overrides[service.name], `${at}.${service.name}`),
    ),
  };
}

/** `holder` whose services switch the rules in `choices` as the caller says: a service's own switch would win otherwise. */
export function withRuleChoices(holder, choices) {
  if (!choices || !holder?.companionServices?.length) return holder;
  const chosen = (rules = {}) =>
    Object.fromEntries(Object.entries(rules).map(([id, on]) => [id, Object.hasOwn(choices, id) ? choices[id] : on]));
  return {
    ...holder,
    companionServices: holder.companionServices.map((service) => ({
      ...service,
      pluginRules: chosen(service.pluginRules),
    })),
  };
}
