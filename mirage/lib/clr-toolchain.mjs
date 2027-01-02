// Windows defaults to the .NET Framework 4 compiler and standalone host. On macOS, Linux and by explicit choice on
// Windows, the SDK compiles the host and dotnet starts it. Both load the original plug-in and Microsoft.Xrm.Sdk.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** The oldest .NET SDK the host is built with: the current long-term support release. */
export const DOTNET_MIN_MAJOR = 10;

// Where installers put the dotnet command when PATH does not name it: the dotnet-install script, the macOS installer,
// Homebrew (Apple silicon, Intel), and Linux distribution and Microsoft packages. On Windows keep a machine installation
// ahead of the two per-user locations.
const userFolder = (root, ...parts) => (root && path.isAbsolute(root) ? [path.join(root, ...parts)] : []);
const dotnetFolders = (env, platform) =>
  platform === 'win32'
    ? [
        path.join(env.ProgramFiles ?? 'C:/Program Files', 'dotnet'),
        ...userFolder(env.USERPROFILE, '.dotnet'),
        ...userFolder(env.LOCALAPPDATA, 'Microsoft', 'dotnet'),
      ]
    : [
        ...userFolder(env.HOME, '.dotnet'),
        '/usr/local/share/dotnet',
        '/opt/homebrew/opt/dotnet/libexec',
        '/usr/local/opt/dotnet/libexec',
        '/usr/share/dotnet',
        '/usr/lib/dotnet',
        '/usr/lib64/dotnet',
        '/opt/dotnet',
      ];

function executableFile(file) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const versionParts = (name) => name.split(/[.-]/).map((part) => (/^\d+$/.test(part) ? Number(part) : part));
function compareVersions(a, b) {
  const left = versionParts(a),
    right = versionParts(b);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const x = left[index] ?? -1,
      y = right[index] ?? -1;
    if (x === y) continue;
    // A prerelease label sorts before the release it precedes (10.0.100-rc.1 before 10.0.100).
    if (typeof x !== typeof y) return typeof x === 'number' ? 1 : -1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/** The newest SDK under a dotnet root with its C# compiler, of major version DOTNET_MIN_MAJOR or later, or null. */
function newestSdk(root) {
  let names;
  try {
    names = fs.readdirSync(path.join(root, 'sdk'));
  } catch {
    return null;
  }
  const usable = names
    .filter((name) => /^\d+\.\d+\.\d+/.test(name) && Number(name.split('.')[0]) >= DOTNET_MIN_MAJOR)
    .filter((name) => fs.existsSync(path.join(root, 'sdk', name, 'Roslyn', 'bincore', 'csc.dll')))
    .sort(compareVersions);
  const version = usable.at(-1);
  return version ? { version, directory: path.join(root, 'sdk', version) } : null;
}

/** The dotnet command (DOTNET_ROOT, PATH, then the standard install folders) whose root holds a usable SDK, or null. */
function findDotnet(env, folders, platform) {
  const candidates = [
    ...(env.DOTNET_ROOT && path.isAbsolute(env.DOTNET_ROOT) ? [env.DOTNET_ROOT] : []),
    ...String(env.PATH ?? '')
      .split(platform === 'win32' ? ';' : ':')
      .filter((folder) => path.isAbsolute(folder)),
    ...folders,
  ];
  for (const folder of candidates) {
    const file = path.join(folder, platform === 'win32' ? 'dotnet.exe' : 'dotnet');
    if (!executableFile(file)) continue;
    let command;
    try {
      // A dotnet on PATH is usually a link (/usr/bin/dotnet, /opt/homebrew/bin/dotnet) into its root.
      command = fs.realpathSync(file);
    } catch {
      continue;
    }
    const sdk = newestSdk(path.dirname(command));
    if (sdk) return { command, root: path.dirname(command), sdk };
  }
  return null;
}

/** The process-wide plug-in runtime, also used to select the matching dependencies. */
export function clrRuntime({ platform = process.platform, env = process.env } = {}) {
  const choice = env.PAQVILO_CLR_RUNTIME || (platform === 'win32' ? 'netfx' : 'dotnet');
  if (choice === 'dotnet' || (platform === 'win32' && choice === 'netfx')) return choice;
  throw new Error('PAQVILO_CLR_RUNTIME must be dotnet or, on Windows, netfx.');
}

/** The selected compiler and launcher. A missing SDK never changes the selected runtime. */
export function clrToolchain({ platform = process.platform, env = process.env, folders } = {}) {
  if (clrRuntime({ platform, env }) === 'netfx')
    return {
      kind: 'netfx',
      runtime: '.NET Framework',
      compiler: path.join(env.WINDIR ?? 'C:/Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
      compilerArguments: [],
      launcher: null,
    };
  return dotnetToolchain({ platform, env, folders });
}

/**
 * The file the host compiles to. dotnet loads a .dll, so it leaves no program on disk; only the .NET Framework host runs
 * by itself and has to be an .exe.
 */
export const clrHostFileName = (kind) => `paqvilo-plugin-host.${kind === 'netfx' ? 'exe' : 'dll'}`;

/** A .NET SDK of major version DOTNET_MIN_MAJOR or later on any platform, or null. */
export function dotnetToolchain({ platform = process.platform, env = process.env, folders } = {}) {
  const found = findDotnet(env, folders ?? dotnetFolders(env, platform), platform);
  if (!found) return null;
  return {
    kind: 'dotnet',
    runtime: '.NET',
    dotnet: found.command,
    root: found.root,
    sdkVersion: found.sdk.version,
    sdkDirectory: found.sdk.directory,
    compiler: found.command,
    launcher: found.command,
  };
}

/** What to do when dotnetToolchain finds nothing. */
export const NO_DOTNET_SDK = `No .NET SDK ${DOTNET_MIN_MAJOR} or later was found. Install one, or set DOTNET_ROOT to the folder that has it.`;

/**
 * Removes what an ended .NET host left in its temporary folder. At start the runtime creates two debugger pipes and a
 * diagnostics socket there, named after its process id, and removes them only when it exits by itself; a host that was
 * ended (after its result, on a timeout or cancel, when its pool closes) or that crashed leaves all three. The .NET
 * Framework host (`launcher` null) creates none.
 *
 * The socket's path is cut to the length a Unix socket address holds, so in a long temporary folder its name ends
 * early (`dotnet-diagnostic-<pid>-<number>-sock`, `dotnet-diagnostic-<pid>-`). A name cut before the dash that ends
 * the process id is the same for other processes too and is left alone.
 */
export function removeClrHostLeftovers(launcher, pid, env = process.env, platform = process.platform) {
  if (platform === 'win32' || !launcher || !Number.isInteger(pid)) return;
  const folder = env.TMPDIR || '/tmp';
  const pipe = `clr-debug-pipe-${pid}-`,
    socket = `dotnet-diagnostic-${pid}-`;
  // What follows the process id in a socket name, whole or cut anywhere: digits, then the start of "-socket".
  const socketEnd = (rest) => {
    const digits = /^\d*/.exec(rest)[0].length;
    return digits === rest.length || (digits > 0 && '-socket'.startsWith(rest.slice(digits)));
  };
  let names;
  try {
    names = fs.readdirSync(folder);
  } catch {
    return;
  }
  for (const name of names) {
    const own = name.startsWith(pipe)
      ? /^\d+-(?:in|out)$/.test(name.slice(pipe.length))
      : name.startsWith(socket) && socketEnd(name.slice(socket.length));
    if (!own) continue;
    try {
      fs.rmSync(path.join(folder, name), { force: true });
    } catch {
      // A folder that became read-only: nothing this owner can remove.
    }
  }
}

/**
 * What a failed build of `program` says, as `text` for a message that can reach API callers, and the `cause` of the
 * failure. A program that does not start is named with its whole path: by Node, by the loader of the system (a missing
 * shared library) or by the shell that tries a file of another processor. The text has the file name only, and the cause
 * keeps the path.
 */
export function buildFailure({ error, stdout, stderr }, program) {
  const output = error ? error.message : `${stdout ?? ''}${stderr ?? ''}`,
    text = output.split(program).join(path.basename(program));
  return { text, cause: error ?? (text === output ? undefined : { path: program }) };
}

/** The message of a failed build for a diagnostic, with the whole path of the program that gave no result. */
export const buildFailureNote = ({ message, cause }) => (cause?.path ? `${message} (${cause.path})` : message);

// CoreCLR separates the assembly paths in its Windows dependency list with semicolons, including paths from the
// host's own .deps.json. For this one case use the same directory's short name if the volume supplies one.
function dotnetHostPath(executable) {
  if (process.platform !== 'win32' || !executable.includes(';')) return executable;
  const directory = path.dirname(executable);
  // In a worker the environment is case-sensitive, including on Windows.
  const root = Object.entries(process.env).find(([key]) => key.toLowerCase() === 'systemroot')?.[1];
  const unavailable = 'The Windows .NET host needs a cache path without a semicolon on this volume.';
  if (!root || !path.isAbsolute(root)) throw new Error(unavailable);
  const result = spawnSync(
    path.join(root, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '[Console]::OutputEncoding = [Text.Encoding]::UTF8; (New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:PAQ_CLR_DIRECTORY).ShortPath',
    ],
    { env: { ...process.env, PAQ_CLR_DIRECTORY: directory }, windowsHide: true, encoding: 'utf8', timeout: 5000 },
  );
  const short = result.stdout?.trim();
  if (result.status === 0 && short && path.isAbsolute(short) && !short.includes(';')) {
    try {
      if (path.relative(fs.realpathSync.native(short), directory) === '')
        return path.join(short, path.basename(executable));
    } catch {
      // An unavailable path cannot be verified. Do not expose the local cache path to the caller.
    }
  }
  throw new Error(unavailable);
}

/** The command and arguments that start the host `executable` with `args` under `launcher` (null: the executable itself). */
export function clrHostCommand(launcher, executable, args) {
  return launcher ? [launcher, [dotnetHostPath(executable), ...args]] : [executable, args];
}

/**
 * The environment of a host process. On macOS and Linux modern .NET reads TZ for the sandbox's UTC clock.
 * Windows hosts pin UTC in the process. Each host checks the clock before execution.
 * The host formats with cultures, so it never runs in .NET's invariant mode, whatever the calling environment sets.
 *
 * The .NET Framework host pins UTC itself. It gets the environment without the proxy variables: the Azure SDK reads them
 * and sets a proxy of its own, for which .NET Framework does not ask the host's HTTP check about the destination. A
 * proxy on this computer would then forward the request. A plug-in reaches loopback only, so no proxy helps it.
 */
export function clrHostEnvironment(launcher, env = process.env) {
  if (!launcher)
    return Object.fromEntries(Object.entries(env).filter(([key]) => !/^(?:HTTP|HTTPS|ALL)_PROXY$/i.test(key)));
  return {
    ...env,
    TZ: 'UTC',
    DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '0',
    DOTNET_CLI_TELEMETRY_OPTOUT: '1',
    DOTNET_NOLOGO: '1',
  };
}
