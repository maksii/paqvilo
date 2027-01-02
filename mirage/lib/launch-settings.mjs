// Settings of the command that starts a runtime: how long start-up may be silent, the commands to run first and the
// heap of the runtime's process. The runtime itself does not read them, except the .NET builds its companions need.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateCommand } from './code-app-settings.mjs';
import { nameChoices } from './close-matches.mjs';
import { assertKnownOptions } from './known-options.mjs';

const integerSetting = (min, max, unit) => (value, label) => {
  if (value != null && (!Number.isInteger(value) || value < min || value > max))
    throw new Error(`${label} must be an integer from ${min} to ${max} ${unit}`);
  return value;
};
const HEAP_MIN_MB = 256;
const HEAP_MAX_MB = 1_048_576;

/** startupTimeout when nothing states it: the longest start-up silence allowed, in milliseconds. */
export const STARTUP_TIMEOUT_DEFAULT = 120_000;
export const startupTimeoutSetting = integerSetting(1000, 600_000, 'milliseconds');
export const nodeHeapSetting = integerSetting(HEAP_MIN_MB, HEAP_MAX_MB, 'MB');

/** The value of --node-heap in MB; undefined when the option was not given. */
export function nodeHeapOption(value) {
  if (value === undefined) return undefined;
  return nodeHeapSetting(/^\d+$/.test(value) ? Number(value) : Number.NaN, '--node-heap');
}

/** A serve receives only startup profiles. A browser-facing dev may also have a browser profile. */
export function setupLaunchFlags(args, devTarget) {
  const startup = !devTarget || Object.hasOwn(devTarget.mirageConfig?.profiles ?? {}, args.profile);
  return {
    startupProfileName: startup ? args.profile : undefined,
    launchPortals: args.portals,
    dataverseEnabled: args['dataverse-enabled'],
    dataversePort: args['dataverse-port'],
  };
}

// `passEnv` and `plainEnv`, for companion services and preStart commands: which names a configuration may forward from the
// environment or the .env file beside it, and which of the values stay readable in logs.
// Compare ignoring case on every platform so the same profile also works on Windows.
const reservedPrefix = /^(?:PAQVILO|MIRAGE|LD|DYLD|COMPLUS|DOTNET_STARTUP|NODE)_/i;
const reservedName =
  /^(?:PORT|__proto__|constructor|prototype|ENV|BASH_ENV|PYTHONPATH|RUBYOPT|PERL5OPT|JAVA_TOOL_OPTIONS|PATH|PATHEXT|COMSPEC|SYSTEMROOT)$/i;

const list = (value, label) => {
  if (!Array.isArray(value)) throw new Error(label + ' must be a list.');
  return value;
};

/** The checked `{ passEnv, plainEnv }` of a service or command (`owner`) that also declares `env`. */
export function passedNames({ passEnv = [], plainEnv = [], env }, field, owner = 'service') {
  const taken = new Set(Object.keys(env ?? {}).map((key) => key.toUpperCase()));
  for (const key of list(passEnv, field + '.passEnv')) {
    if (
      typeof key !== 'string' ||
      !/^[a-z_][a-z0-9_]*$/i.test(key) ||
      reservedPrefix.test(key) ||
      reservedName.test(key)
    )
      throw new Error(field + '.passEnv requires valid, non-reserved environment names.');
    if (taken.has(key.toUpperCase()))
      throw new Error(field + '.passEnv names must be distinct and cannot also be declared in env.');
    taken.add(key.toUpperCase());
  }
  const declared = [...Object.keys(env ?? {}), ...passEnv];
  for (const key of list(plainEnv, field + '.plainEnv'))
    if (!declared.includes(key))
      throw new Error(
        `${field}.plainEnv names ${JSON.stringify(key)}, which this ${owner} does not declare. ` +
          nameChoices(key, declared, 'names in env and passEnv'),
      );
  return { passEnv: [...passEnv], plainEnv: [...plainEnv] };
}

const STEP_KEYS = ['command', 'inputs', 'outputs', 'passEnv', 'plainEnv'];

const namedPath = (item) => typeof item === 'string' && item.trim() && !/[\0\r\n]/.test(item);

function pathList(value, label) {
  if (!Array.isArray(value) || !value.length || !value.every(namedPath))
    throw new Error(`${label} must be a list of paths`);
  return [...value];
}

/** `{ sourceRoot: <path> }`, as a string starts with `!` to leave files out. It is resolved when the checkout is known. */
function checkoutInput(value, label) {
  assertKnownOptions(label, value, ['sourceRoot']);
  const text = value.sourceRoot;
  const name = typeof text === 'string' && text.startsWith('!') ? text.slice(1) : text;
  const parts = namedPath(name) ? name.split(/[\\/]/) : [];
  const wildcard = parts.findIndex((part) => /[*?]/.test(part));
  // `..` may lead to a checkout beside the source root; after a pattern it would leave the folder that the entry names.
  if (
    !parts.length ||
    path.win32.isAbsolute(name) ||
    /^[a-z]:/i.test(name) ||
    (wildcard >= 0 && parts.slice(wildcard).includes('..'))
  )
    throw new Error(`${label}.sourceRoot must be a relative path, without .. after a pattern`);
  return { sourceRoot: text };
}

const isExclusion = (item) => (item.sourceRoot ?? item).startsWith('!');

function inputList(value, label) {
  if (!Array.isArray(value) || !value.length) throw new Error(`${label} must be a list of paths`);
  return value.map((item, index) => {
    if (item !== null && typeof item === 'object' && !Array.isArray(item))
      return checkoutInput(item, `${label}[${index}]`);
    if (!namedPath(item)) throw new Error(`${label} must be a list of paths or { sourceRoot: <path> }`);
    return item;
  });
}

/** The steps with the checkout that their `{ sourceRoot: <path> }` inputs start at; other steps are unchanged. */
export const atSourceRoot = (steps, sourceRoot) =>
  steps.map((step) =>
    sourceRoot && step.inputs?.some((item) => typeof item !== 'string') ? { ...step, sourceRoot } : step,
  );

function preStartStep(value, label, cwd) {
  if (Array.isArray(value)) {
    validateCommand(value, label);
    return { command: [...value], cwd };
  }
  if (value === null || typeof value !== 'object')
    throw new Error(`${label} must be a command (a list of arguments) or an object with a command`);
  assertKnownOptions(label, value, STEP_KEYS);
  // As everywhere in the configuration, null is a setting that is not there.
  value = Object.fromEntries(Object.entries(value).filter(([, setting]) => setting !== null));
  validateCommand(value.command, `${label}.command`);
  if ((value.inputs === undefined) !== (value.outputs === undefined))
    throw new Error(`${label} needs both inputs and outputs, or neither`);
  const step = { command: [...value.command], cwd };
  if (value.inputs !== undefined) {
    step.inputs = inputList(value.inputs, `${label}.inputs`);
    if (step.inputs.every(isExclusion)) throw new Error(`${label}.inputs must name a path, not only exclusions`);
    step.outputs = pathList(value.outputs, `${label}.outputs`);
    if (step.outputs.some((item) => /[*?]/.test(item) || path.resolve(cwd, item) === cwd))
      throw new Error(`${label}.outputs must name files or folders, not patterns or the whole folder of this file`);
  }
  const { passEnv, plainEnv } = passedNames(value, label, 'command');
  return { ...step, ...(passEnv.length && { passEnv }), ...(plainEnv.length && { plainEnv }) };
}

/**
 * Trusted commands, each an argument list or `{ command, inputs, outputs, passEnv, plainEnv }`. They run without a shell, in
 * the folder of the file that declares them.
 */
export function preStartSetting(value, label, base = '.') {
  if (value == null) return null;
  if (!Array.isArray(value)) throw new Error(`${label} must be a list of commands`);
  return value.map((step, index) => preStartStep(step, `${label}[${index}]`, path.resolve(base)));
}

const ID = /^[a-z0-9][a-z0-9._-]*$/i;
const BUILD_KEYS = ['project', 'root', 'configuration', 'framework', 'output', 'inputs'];

/** Refuses anything but a path below the folder it starts at. */
function pathBelow(value, label) {
  const parts = namedPath(value) ? value.split(/[\\/]/) : [];
  if (!parts.length || path.win32.isAbsolute(value) || /^[a-z]:/i.test(value) || parts.includes('..'))
    throw new Error(`${label} must be a relative path without ..`);
  return value;
}

/** The folder a build reads, as `{ folder, variable }`: the variable wins where the machine sets it. */
function buildRoot(value, label, base, sourceRoot) {
  if (value == null) return { folder: path.resolve(base) };
  if (typeof value === 'string') {
    if (!namedPath(value)) throw new Error(`${label} must name a folder`);
    return { folder: path.resolve(base, value) };
  }
  if (typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${label} must be a folder, { sourceRoot: <path> } or { variable: <name> }`);
  assertKnownOptions(label, value, ['sourceRoot', 'variable']);
  const { sourceRoot: below, variable } = value;
  if (below == null && variable == null) throw new Error(`${label} needs sourceRoot, variable or both`);
  if (below != null && (!namedPath(below) || path.win32.isAbsolute(below) || /^[a-z]:/i.test(below)))
    throw new Error(`${label}.sourceRoot must be a relative path`);
  if (variable != null && (typeof variable !== 'string' || !/^[a-z_]\w*$/i.test(variable)))
    throw new Error(`${label}.variable must be the name of an environment variable`);
  return {
    ...(below != null && { folder: path.resolve(sourceRoot, below) }),
    ...(variable != null && { variable }),
  };
}

function dotnetBuild(name, value, label, { base, sourceRoot }) {
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be a mapping with a project`);
  assertKnownOptions(label, value, BUILD_KEYS);
  const { project, root, configuration, framework, output, inputs } = value;
  if (!/\.(?:\w+proj|slnx?)$/i.test(pathBelow(project, `${label}.project`)))
    throw new Error(`${label}.project must be a project file (.csproj) or a solution file (.sln, .slnx)`);
  for (const [key, text] of Object.entries({ configuration, framework }))
    if (text != null && (typeof text !== 'string' || !/^\w[\w.-]*$/.test(text)))
      throw new Error(`${label}.${key} must be a name such as ${key === 'framework' ? 'net10.0' : 'Release'}`);
  if (framework != null && /\.slnx?$/i.test(project))
    throw new Error(`${label}.framework belongs to a project file, not to a solution`);
  const folder = path.resolve(base, pathBelow(output ?? `.paqvilo/build/${name}`, `${label}.output`));
  if (folder === path.resolve(base)) throw new Error(`${label}.output must be a folder of its own`);
  return {
    name,
    project,
    dir: path.resolve(base),
    ...buildRoot(root, `${label}.root`, base, sourceRoot),
    configuration: configuration ?? 'Release',
    ...(framework != null && { framework }),
    output: folder,
    ...(inputs != null && {
      inputs: pathList(inputs, `${label}.inputs`).map((item, index) => pathBelow(item, `${label}.inputs[${index}]`)),
    }),
  };
}

/**
 * `dotnetBuilds`: the .NET projects that companion services run, by name. Paths are relative to the file that declares them
 * (`output`) or to the build's own `root`. Nothing is read here, also not the variable that names a root.
 */
export function dotnetBuildSettings(value, label, base = '.', sourceRoot = base) {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must map names to builds`);
  const builds = Object.entries(value)
    .filter(([, build]) => build !== null)
    .map(([name, build]) => {
      if (!ID.test(name)) throw new Error(`${label} requires names of letters, digits, dots, hyphens and underscores.`);
      return dotnetBuild(name, build, `${label}.${name}`, { base, sourceRoot });
    });
  const places = builds.map(({ name, output }) => ({ name, folder: output.toLowerCase() + path.sep }));
  for (const [index, { name, folder }] of places.entries()) {
    const other = places.find((place, at) => at !== index && folder.startsWith(place.folder));
    if (other) throw new Error(`${label}.${name}.output must not be the output folder of ${other.name} or inside it`);
  }
  return Object.fromEntries(builds.map((build) => [build.name, build]));
}

/** The checked `builds` of a companion service: names of `dotnetBuilds`. */
export function buildNames(value, label) {
  const names = list(value, label);
  if (!names.every((name) => typeof name === 'string' && ID.test(name)) || new Set(names).size !== names.length)
    throw new Error(`${label} requires distinct names of dotnetBuilds.`);
  return [...names];
}

/** Resolved settings whose companion services hold the builds they name, in place of the names. */
export function withCompanionBuilds(settings, label) {
  const known = settings.dotnetBuilds ?? {};
  const buildOf = (name, at) => {
    if (Object.hasOwn(known, name)) return known[name];
    throw new Error(
      `${at}.builds names the unknown build '${name}'. dotnetBuilds: ${Object.keys(known).join(', ') || 'none'}.`,
    );
  };
  const filled = (holder, at) =>
    holder?.companionServices?.some(({ builds }) => builds?.some((build) => typeof build === 'string'))
      ? {
          ...holder,
          companionServices: holder.companionServices.map(({ builds, ...service }, index) => ({
            ...service,
            ...(builds && {
              builds: builds.map((build) =>
                typeof build === 'string' ? buildOf(build, `${at}.companionServices[${index}]`) : build,
              ),
            }),
          })),
        }
      : holder;
  const { profiles } = settings;
  return {
    ...filled(settings, label),
    ...(profiles && {
      profiles: Object.fromEntries(
        Object.entries(profiles).map(([name, profile]) => [name, filled(profile, `${label}.profiles.${name}`)]),
      ),
    }),
  };
}

export const buildCommand = (names) => [
  'paqvilo',
  'mirage',
  'dotnet-builds',
  'build',
  ...names.flatMap((name) => ['--name', name]),
];
const BUILD_PROCESS = fileURLToPath(new URL('./dotnet-build-process.mjs', import.meta.url));

/**
 * The start steps that build what these services need, after the preStart commands. `command` is what a user would type;
 * `launch` builds the same definition without reading the configuration again.
 */
export const buildSteps = (services = []) =>
  [
    ...new Map(services.flatMap(({ builds = [] }) => builds).map((build) => [JSON.stringify(build), build])).values(),
  ].map((build) => ({
    command: buildCommand([build.name]),
    launch: [process.execPath, BUILD_PROCESS, JSON.stringify(build)],
    cwd: build.dir,
    build,
  }));

/** The record of the last build, inside its output folder. */
export const buildRecordFile = ({ output }) => path.join(output, '.paqvilo', 'dotnet-build.json');

/** What the last build of a definition produced, as a hash, or null. A running companion still has the older files. */
export function builtResult(build) {
  try {
    return JSON.parse(fs.readFileSync(buildRecordFile(build), 'utf8')).builds[build.name.toLowerCase()].result;
  } catch {
    return null;
  }
}

const largest = (choices, key) => {
  const values = choices.map((choice) => choice[key]).filter((value) => value !== null);
  return values.length ? Math.max(...values) : null;
};

/** One process serves every site of a shared organization, so the sites' settings are combined. */
export function combinedLaunchSettings(choices) {
  const commands = new Map(
    choices.flatMap((choice) => choice.preStart).map((command) => [JSON.stringify(command), command]),
  );
  return {
    startupTimeout: largest(choices, 'startupTimeout'),
    nodeHeapMb: largest(choices, 'nodeHeapMb'),
    preStart: [...commands.values()],
  };
}
