// What the local Functions host needs to know about a built isolated-worker project: how its worker starts, its settings,
// its host.json, and the startup hook compiled against its own assemblies.
import { hash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSync } from '../../lense/child-output.mjs';
import { compileCached, compileCacheKey, fileDigest } from './compile-cache.mjs';
import { buildEnvironment } from './clr-dotnet.mjs';
import { maskingOf, valueMask } from './companion-redaction.mjs';
import { safeLine } from './companion-stderr.mjs';
import { dotnetToolchain } from './clr-toolchain.mjs';

const HOOK_SOURCE = fileURLToPath(new URL('./functions-startup-hook.cs', import.meta.url));
const HOOK = 'Paqvilo.Functions.Hook.dll';
// hang guard only: the compiler runs synchronously
const COMPILE_GUARD_MS = 600_000;

const read = (file) => fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
/** host.json and local.settings.json may hold comments and trailing commas, which the Functions host accepts. */
export function parseSettingsJson(text) {
  const tokens = /("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[^]*?\*\//g;
  const plain = text.replaceAll(tokens, (_, string) => string ?? ' ');
  return JSON.parse(plain.replaceAll(/("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/g, (_, string) => string ?? ''));
}
function settingsFile(directory, name) {
  const file = path.join(directory, name);
  if (!fs.existsSync(file)) return {};
  try {
    return parseSettingsJson(read(file));
  } catch {
    // The parser's own message quotes the text around the mistake, which can be a secret.
    throw new Error(`${name} of the Functions project is not valid JSON.`);
  }
}

const SHELL_FOLDER = /^(?:old)?pwd$/i; // the shell's working directory, not a password
/**
 * Returns the function that masks secrets in output text: values of settings that sound or look secret, connection strings
 * and the keys inside them, and the values in `more`. `settings` includes the whole environment of the host, where a short
 * value under such a name is often a number, so those count only for the names in `declared`, the project's own.
 */
export function outputMask(settings, { declared = {}, more = [] } = {}) {
  const texts = [...more],
    words = [];
  for (const [name, setting] of Object.entries(settings)) {
    const value = String(setting);
    const kind = SHELL_FOLDER.test(name) ? null : maskingOf(name, value);
    if (kind === 'text') texts.push(value);
    else if (kind === 'word' && Object.hasOwn(declared, name)) words.push(value);
  }
  const mask = valueMask(texts, words);
  return (text) =>
    String(text)
      .split(/\r?\n/)
      .map((line) => safeLine(line, mask))
      .join('\n');
}

/** Reads the build output `directory` of an isolated-worker project. */
export function functionsApp(directory) {
  const root = path.resolve(directory);
  const configuration = path.join(root, 'worker.config.json');
  if (!fs.existsSync(configuration))
    throw new Error(
      `No built isolated-worker project in ${root}: worker.config.json is missing. ` +
        'Build the project and pass its output folder, such as bin/Release/net10.0.',
    );
  const { language, defaultExecutablePath, defaultWorkerPath } = JSON.parse(read(configuration)).description;
  if (language !== 'dotnet-isolated')
    throw new Error(`The local Functions host runs .NET isolated-worker projects, not ${language}.`);
  const rooted = (value) => value.replace('{WorkerRoot}', root + path.sep);
  const settings = settingsFile(root, 'local.settings.json');
  return {
    root,
    executable: rooted(defaultExecutablePath),
    worker: path.resolve(root, rooted(defaultWorkerPath)),
    host: settingsFile(root, 'host.json'),
    values: Object.fromEntries(Object.entries(settings.Values ?? {}).map(([key, value]) => [key, String(value)])),
    cors: { origins: String(settings.Host?.CORS ?? ''), credentials: settings.Host?.CORSCredentials === true },
  };
}

const versionOrder = (a, b) => a.localeCompare(b, 'en', { numeric: true });
/** The shared framework folder the runtime would choose with major roll-forward: the requested major, else the next one. */
function sharedFramework(dotnetRoot, { name, version }) {
  const folder = path.join(dotnetRoot, 'shared', name);
  const major = (item) => Number.parseInt(item, 10);
  const installed = fs.existsSync(folder)
    ? fs.readdirSync(folder).filter((item) => /^\d+\.\d+\.\d+$/.test(item) && major(item) >= major(version))
    : [];
  const chosen = Math.min(...installed.map(major));
  const newest = installed
    .filter((item) => major(item) === chosen)
    .sort(versionOrder)
    .at(-1);
  if (!newest)
    throw new Error(`The project needs ${name} ${version}, which is not installed under ${path.dirname(folder)}.`);
  return path.join(folder, newest);
}
// Native libraries sit beside the managed assemblies; the compiler takes only files with a CLR header.
function managedAssembly(bytes) {
  if (bytes.length < 256 || bytes.readUInt16LE(0) !== 0x5a4d) return false;
  const header = bytes.readUInt32LE(0x3c);
  const optional = header + 24;
  if (optional + 232 > bytes.length) return false;
  const directories = optional + (bytes.readUInt16LE(optional) === 0x20b ? 112 : 96);
  return bytes.readUInt32LE(directories + 14 * 8) !== 0;
}

/** The shared frameworks of the project as this machine has them, and whether the project itself accepts a later major. */
function frameworksOf(app, dotnetRoot) {
  const config = JSON.parse(read(app.worker.replace(/\.(?:dll|exe)$/i, '') + '.runtimeconfig.json')).runtimeOptions;
  const wanted = config.frameworks ?? (config.framework ? [config.framework] : []);
  return {
    rollsForward: /^(?:Latest)?Major$/i.test(config.rollForward ?? ''),
    found: wanted.map((item) => ({ ...item, folder: sharedFramework(dotnetRoot, item) })),
  };
}
/** The first framework that only a later major version serves here, unless the project already accepts one. */
function laterFramework({ rollsForward, found }) {
  if (rollsForward) return null;
  const later = found.find(
    ({ version, folder }) => Number.parseInt(path.basename(folder), 10) > Number.parseInt(version, 10),
  );
  return later ? { name: later.name, version: later.version, found: path.basename(later.folder) } : null;
}

function hookReferences(app, frameworks) {
  const byName = new Map();
  for (const folder of [...frameworks.map((item) => item.folder), app.root])
    for (const file of fs.readdirSync(folder))
      // The project's own copy of an assembly wins over the framework's, as it does at run time when it is newer.
      if (/\.dll$/i.test(file)) byName.set(file.toLowerCase(), path.join(folder, file));
  byName.delete(path.basename(app.worker).toLowerCase());
  const references = [],
    digests = [];
  for (const file of byName.values()) {
    const bytes = fs.readFileSync(file);
    if (!managedAssembly(bytes)) continue;
    references.push(file);
    digests.push(`${path.basename(file)}:${hash('sha256', bytes)}`);
  }
  return { references, digests };
}

/**
 * Compiles the startup hook for this project, or takes it from the compile cache, into `into`. Returns its `file`, the
 * `dotnet` that runs the worker and, when the project's .NET version is not installed, the `later` one that takes its place.
 */
export function buildStartupHook(app, into, { toolchain = dotnetToolchain(), run = runSync, cacheRoot } = {}) {
  if (!toolchain)
    throw new Error('The local Functions host needs a .NET SDK, version 10 or later, to prepare the worker.');
  const frameworks = frameworksOf(app, toolchain.root);
  const { references, digests } = hookReferences(app, frameworks.found);
  const has = (name) => references.some((file) => path.basename(file).toLowerCase() === name);
  const defines = [
    ...(has('azure.messaging.servicebus.dll') ? ['SERVICE_BUS'] : []),
    ...(has('microsoft.extensions.azure.dll') ? ['AZURE_CLIENTS'] : []),
  ];
  compileCached({
    root: cacheRoot,
    key: compileCacheKey(['functions-hook/1', toolchain.sdkVersion, fileDigest(HOOK_SOURCE), ...defines, ...digests]),
    files: [HOOK],
    into,
    build(folder) {
      const response = path.join(folder, 'hook.rsp');
      const lines = [
        '/nologo /noconfig /nostdlib+ /target:library /optimize+ /deterministic+ /langversion:latest /nowarn:1701,1702,8632',
        `/out:"${path.join(folder, HOOK)}"`,
        ...defines.map((name) => `/define:${name}`),
        ...references.map((file) => `/reference:"${file}"`),
        `"${HOOK_SOURCE}"`,
      ];
      fs.writeFileSync(response, lines.join('\n'));
      const compiler = path.join(toolchain.sdkDirectory, 'Roslyn', 'bincore', 'csc.dll');
      const build = run(toolchain.dotnet, ['exec', compiler, '/noconfig', '@' + response], {
        cwd: folder,
        encoding: 'utf8',
        windowsHide: true,
        timeout: COMPILE_GUARD_MS,
        env: buildEnvironment(),
      });
      if (build.error || build.status !== 0)
        throw new Error(
          'The Functions startup hook did not compile against this project: ' +
            String(build.error?.message ?? build.stdout + build.stderr).slice(0, 2000),
        );
      return null;
    },
  });
  return { file: path.join(into, HOOK), dotnet: toolchain.dotnet, later: laterFramework(frameworks) };
}
