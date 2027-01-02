import { stripCsprojSuffix } from './strip-csproj-suffix.mjs';
// C# custom code of a custom connector (script.csx) run through the local .NET SDK
// (https://learn.microsoft.com/connectors/custom-connectors/write-code): a class `Script : ScriptBase` whose
// ExecuteAsync() answers the HttpResponseMessage; Context carries CorrelationId, OperationId, Request and Logger, and
// Context.SendAsync sends a request. The code replaces the backend request and runs within 2 minutes.
//
// One console host per script hash is generated under <state directory>/connector-scripts/<hash>/ (the OS temporary directory
// for a memory-only runtime) and built once with `dotnet build`; later calls reuse the build. Each call starts the host,
// writes the request as one JSON line, answers every Context.SendAsync line through the connector's own sender (connection
// rewrites, pack http fixtures, loopback only) and reads the final response line. Without an SDK (dotnetCommand) nothing is
// generated: available() is false and run() refuses with CONNECTOR_SCRIPT_SDK_MISSING.
//
// Trust: a script is project code that runs with the user's rights, so it runs only when the project registers it, as pack
// modules are registered (AGENTS.md): the connectorScripts setting names the connector and the SHA-256 of its script.csx text
// (scriptHash). Any other script is refused with CONNECTOR_SCRIPT_UNTRUSTED before anything is generated, built or started.
// A trusted host is built and started with a minimal environment (ENV_ALLOWED, never process.env, so no other connection's
// env: secret reaches it) in its folder under the state directory. It is not sandboxed: unlike the platform host (the
// supported namespaces only, .NET Standard 2.0, 2 minutes, 1 MB), it can use any .NET API, read the user's
// files and open its own HttpClient, which is not confined to loopback. The first build restores Newtonsoft.Json and
// Microsoft.Extensions.Logging.Abstractions from nuget.org (or the user's NuGet configuration); offline it fails.
// Assumption: the native host's split of request and response headers. System.Drawing is not referenced (it needs a
// Windows-only package on current .NET).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { buildEnvironment } from './clr-dotnet.mjs';
import { DOTNET_MIN_MAJOR, dotnetToolchain } from './clr-toolchain.mjs';
import os from 'node:os';
import path from 'node:path';
import { DataError } from './data-error.mjs';
import { stringifyExactJson } from './exact-numeric.mjs';
import { headerValue, readContent } from './http-content.mjs';
import { releaseOutputAtExit, runSync } from '../../lense/child-output.mjs';
import { readLocalFileSync } from '../../lense/local-file.mjs';
import { keepOriginalSync } from './start-writes.mjs';

// The probe answers of a command, kept per probe function: the default runSync has one entry, an injected probe its own.
const probeCaches = new WeakMap();
const probeCacheOf = (spawnSyncImpl) => {
  if (!probeCaches.has(spawnSyncImpl)) probeCaches.set(spawnSyncImpl, { versions: new Map(), failures: new Map() });
  return probeCaches.get(spawnSyncImpl);
};
// A failed probe is not run again for this long; a missing command is not run again at all. The injected clock is the
// caller's.
const PROBE_RETRY_MS = 30000;
// The longest a `dotnet --version` probe may take: a hang guard for a cold start on a loaded machine, not a deadline.
export const DOTNET_PROBE_GUARD_MS = 120_000;
// A build's process group that is still running this long after it was asked to end is killed. A hang guard: the cancelled
// caller is rejected with its reason either way.
const BUILD_KILL_ESCALATION_MS = 10_000;
// The reason a probe the guard ended is reported with: the probe did not answer, so the SDK may be present.
const guardReason = (error, probeGuardMs) =>
  error.code === 'ETIMEDOUT'
    ? `the probe did not answer within the ${probeGuardMs} ms guard (probeGuardMs option)`
    : error.message;
// Whether no folder of the search path holds a file of this name. The system answers EACCES, not ENOENT, for a command
// no folder holds when one folder of the path cannot be searched (execvp), so the folders decide which it was: a file that
// exists but cannot be run is a different failure from a command that is absent.
const absentFromSearchPath = (command, searchPath) =>
  path.basename(command) === command &&
  String(searchPath ?? '')
    .split(path.delimiter)
    .filter(Boolean)
    .every((folder) => !fs.existsSync(path.join(folder, command)));
// The code of a failed spawn: EACCES for a command that is in no folder of the search path is ENOENT.
const spawnFailureCode = (error, command, searchPath) =>
  error.code === 'EACCES' && absentFromSearchPath(command, searchPath) ? 'ENOENT' : error.code;
// `dotnet --version` of a command: { version } when it reports an SDK version, else { version: null, code, reason }.
function probeVersion(
  command,
  spawnSyncImpl = runSync,
  probeGuardMs = DOTNET_PROBE_GUARD_MS,
  searchPath = process.env.PATH,
) {
  let answer;
  try {
    answer = spawnSyncImpl(command, ['--version'], {
      env: buildEnvironment(),
      encoding: 'utf8',
      timeout: probeGuardMs,
      windowsHide: true,
    }); // NOSONAR: fixed tool name resolved through PATH by developer tooling
  } catch (error) {
    return { version: null, code: spawnFailureCode(error, command, searchPath), reason: error.message };
  }
  if (answer.error)
    return {
      version: null,
      code: spawnFailureCode(answer.error, command, searchPath),
      reason: guardReason(answer.error, probeGuardMs),
    };
  if (answer.status !== 0) return { version: null, code: null, reason: `exit status ${answer.status}` };
  const version = answer.stdout.trim();
  return /^\d+\.\d+/.test(version)
    ? { version, code: null, reason: null }
    : { version: null, code: null, reason: 'no SDK version in its output' };
}
const DOTNET = 'dotnet';
/**
 * The dotnet command that runs the scripts: that of the SDK which the builds use (clr-toolchain.mjs). Without one it is
 * `dotnet` on PATH, whose SDK can be older than the builds need.
 */
const dotnetCommand = (env = process.env) => dotnetToolchain({ env })?.dotnet ?? DOTNET;
/**
 * The .NET SDK version of a dotnet command (`dotnet --version`), or null when it does not answer with one. A version is
 * cached per command; a failure is recorded for missing() and probed again after PROBE_RETRY_MS.
 */
export function dotnetSdk(
  command = dotnetCommand(),
  { now = Date.now, spawnSyncImpl = runSync, probeGuardMs = DOTNET_PROBE_GUARD_MS, searchPath = process.env.PATH } = {},
) {
  const cache = probeCacheOf(spawnSyncImpl);
  if (cache.versions.has(command)) return cache.versions.get(command);
  const failure = cache.failures.get(command);
  if (failure && (failure.probe.code === 'ENOENT' || now() - failure.at < PROBE_RETRY_MS)) return null;
  const probe = probeVersion(command, spawnSyncImpl, probeGuardMs, searchPath);
  if (probe.version !== null) {
    cache.failures.delete(command);
    cache.versions.set(command, probe.version);
    return probe.version;
  }
  // Every failed probe is held, a timed-out one included, so a hung command is not run on every check. Its reason still
  // names the failure in missing().
  cache.failures.set(command, { probe, at: now() });
  return null;
}
export const SDK_MISSING = 'CONNECTOR_SCRIPT_SDK_MISSING';
export const UNTRUSTED = 'CONNECTOR_SCRIPT_UNTRUSTED';
/** The SHA-256 (hex) of a script's text: the value connectorScripts registers. */
export const scriptHash = (text) => createHash('sha256').update(String(text), 'utf8').digest('hex');
const untrusted = (connector, script) =>
  new DataError(
    `${UNTRUSTED}: the custom connector ${connector} runs C# custom code (script.csx, sha256 ${scriptHash(script.text)}) that the project does not trust; a script runs with your user rights only when connectorScripts names { connector: ${connector}, sha256 } of its text.`,
    501,
    'OperationUnsupported',
  );
// The environment of a script host: these names (case-insensitive) and DOTNET_*/NUGET_* variables only. The build also gets
// the folder variables NuGet resolves its configuration and caches from (dotnet build fails "Value cannot be null (path1)"
// without them on Windows); none of them carries a value of the user's.
const ENV_ALLOWED = /^(?:PATH|SYSTEMROOT|TEMP|TMP|HOME|USERPROFILE|DOTNET_\w*|NUGET_\w*)$/i;
const BUILD_ALLOWED = /^(?:APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\))$/i;
const hostEnvironment = (source = process.env, { build = false } = {}) => ({
  ...Object.fromEntries(
    Object.entries(buildEnvironment(source)).filter(
      ([name]) => ENV_ALLOWED.test(name) || (build && BUILD_ALLOWED.test(name)),
    ),
  ),
  DOTNET_CLI_TELEMETRY_OPTOUT: '1',
  DOTNET_NOLOGO: '1',
});
const NOT_INSTALLED = `and no standard install folder has a .NET SDK ${DOTNET_MIN_MAJOR} or later. Install one, or set DOTNET_ROOT to the folder that has it`;
// Names the last probe failure of the command: "not on PATH" only when the command does not exist (ENOENT).
const missing = (command, spawnSyncImpl) => {
  const failure = probeCacheOf(spawnSyncImpl).failures.get(command)?.probe ?? {};
  const hint = command === DOTNET ? `, ${NOT_INSTALLED}` : '';
  const cause =
    failure.code === 'ENOENT'
      ? `'${command}' is not on PATH${hint}`
      : `'${command} --version' failed: ${failure.reason ?? 'no SDK version was reported'}`;
  return new DataError(
    `${SDK_MISSING}: the custom connector runs C# custom code (script.csx), which needs the .NET SDK; ${cause}.`,
    501,
    'OperationUnsupported',
  );
};

// The namespaces the platform supports, as global usings of the generated host (System.Drawing excepted, see above).
const USINGS = [
  'System',
  'System.Collections',
  'System.Collections.Generic',
  'System.Diagnostics',
  'System.IO',
  'System.IO.Compression',
  'System.Linq',
  'System.Net',
  'System.Net.Http',
  'System.Net.Http.Headers',
  'System.Net.Security',
  'System.Security.Authentication',
  'System.Security.Cryptography',
  'System.Text',
  'System.Text.RegularExpressions',
  'System.Threading',
  'System.Threading.Tasks',
  'System.Web',
  'System.Xml',
  'System.Xml.Linq',
  'Microsoft.Extensions.Logging',
  'Newtonsoft.Json',
  'Newtonsoft.Json.Linq',
];
const HOST = `
public interface IScriptContext {
  string CorrelationId { get; }
  string OperationId { get; }
  HttpRequestMessage Request { get; }
  ILogger Logger { get; }
  Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken);
}
public abstract class ScriptBase {
  public IScriptContext Context { get; internal set; }
  public CancellationToken CancellationToken { get; internal set; }
  public static StringContent CreateJsonContent(string serializedJson) => new StringContent(serializedJson ?? "", Encoding.UTF8, "application/json");
  public abstract Task<HttpResponseMessage> ExecuteAsync();
}
internal static class Wire {
  static readonly object Gate = new object();
  internal static JObject Read() { var line = Console.In.ReadLine(); if (line == null) throw new IOException("The connector host closed the channel."); return JObject.Parse(line); }
  internal static void Write(JObject value) { lock (Gate) { Console.Out.WriteLine(value.ToString(Newtonsoft.Json.Formatting.None)); Console.Out.Flush(); } }
  internal static HttpRequestMessage Request(JObject r) {
    var message = new HttpRequestMessage(new HttpMethod((string)r["method"]), (string)r["url"]);
    var body = (string)r["body"];
    if (body != null) message.Content = new ByteArrayContent(Convert.FromBase64String(body));
    foreach (var h in (JObject)r["headers"] ?? new JObject()) {
      var value = (string)h.Value;
      if (!message.Headers.TryAddWithoutValidation(h.Key, value) && message.Content != null) message.Content.Headers.TryAddWithoutValidation(h.Key, value);
    }
    return message;
  }
  internal static async Task<JObject> Describe(HttpRequestMessage m) {
    var headers = new JObject();
    foreach (var h in m.Headers) headers[h.Key] = string.Join(",", h.Value);
    byte[] bytes = null;
    if (m.Content != null) { foreach (var h in m.Content.Headers) headers[h.Key] = string.Join(",", h.Value); bytes = await m.Content.ReadAsByteArrayAsync(); }
    return new JObject { ["method"] = m.Method.Method, ["url"] = m.RequestUri?.ToString(), ["headers"] = headers, ["body"] = bytes == null ? null : Convert.ToBase64String(bytes) };
  }
  internal static async Task<JObject> Describe(HttpResponseMessage m) {
    var headers = new JObject();
    foreach (var h in m.Headers) headers[h.Key] = string.Join(",", h.Value);
    byte[] bytes = null;
    if (m.Content != null) { foreach (var h in m.Content.Headers) headers[h.Key] = string.Join(",", h.Value); bytes = await m.Content.ReadAsByteArrayAsync(); }
    return new JObject { ["type"] = "result", ["status"] = (int)m.StatusCode, ["headers"] = headers, ["body"] = bytes == null ? null : Convert.ToBase64String(bytes) };
  }
}
internal sealed class LocalContext : IScriptContext {
  public string CorrelationId { get; set; }
  public string OperationId { get; set; }
  public HttpRequestMessage Request { get; set; }
  public ILogger Logger { get; } = Microsoft.Extensions.Logging.Abstractions.NullLogger.Instance;
  static readonly SemaphoreSlim Channel = new SemaphoreSlim(1, 1);
  public async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) {
    var described = await Wire.Describe(request);
    described["type"] = "send";
    await Channel.WaitAsync(cancellationToken);
    JObject answer;
    try { Wire.Write(described); answer = Wire.Read(); } finally { Channel.Release(); }
    if (answer["error"] != null) throw new HttpRequestException((string)answer["error"]);
    var response = new HttpResponseMessage((HttpStatusCode)(int)answer["status"]) { RequestMessage = request };
    var body = (string)answer["body"];
    response.Content = new ByteArrayContent(body == null ? new byte[0] : Convert.FromBase64String(body));
    foreach (var h in (JObject)answer["headers"] ?? new JObject()) {
      var value = (string)h.Value;
      if (!response.Headers.TryAddWithoutValidation(h.Key, value)) response.Content.Headers.TryAddWithoutValidation(h.Key, value);
    }
    return response;
  }
}
public static class Program {
  public static async Task<int> Main() {
    try {
      var input = Wire.Read();
      var context = new LocalContext { CorrelationId = (string)input["correlationId"], OperationId = (string)input["operationId"], Request = Wire.Request((JObject)input["request"]) };
      using var cancel = new CancellationTokenSource(TimeSpan.FromMilliseconds((double?)input["timeoutMs"] ?? 120000));
      var script = new Script { Context = context, CancellationToken = cancel.Token };
      var response = await script.ExecuteAsync();
      Wire.Write(await Wire.Describe(response));
      return 0;
    } catch (Exception error) {
      Wire.Write(new JObject { ["type"] = "error", ["message"] = error.GetType().Name + ": " + error.Message });
      return 1;
    }
  }
}
`;
const project = (sdk) => `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net${sdk.split('.')[0]}.0</TargetFramework>
    <Nullable>disable</Nullable>
    <ImplicitUsings>disable</ImplicitUsings>
    <AssemblyName>ConnectorScriptHost</AssemblyName>
    <NoWarn>CS1998;CS8632;CS0168</NoWarn>
  </PropertyGroup>
  <ItemGroup>
    <PackageReference Include="Newtonsoft.Json" Version="13.0.4" />
    <PackageReference Include="Microsoft.Extensions.Logging.Abstractions" Version="11.0.1" />
  </ItemGroup>
</Project>
`;

// The shared builds by host assembly path: { controller, promise, waiters }, the waiters being the callers still waiting.
const builds = new Map();
const sendSignal = (pid, signal) => process.kill(pid, signal);
let temporaryRoot;
// ponytail: one host process per call (about 100 ms start); a resident host per script is the upgrade if calls get frequent.
/**
 * createScriptHost({ stateDirectory, command }): { available(), prepare(script), run({ script, operationId, correlationId,
 * request, timeoutMs, signal, send }) } where request is { method, url, headers, body (string | Uint8Array | undefined) } and
 * send(request) answers { statusCode, headers, body } for a Context.SendAsync request (its body a Buffer or undefined).
 * run answers { statusCode, headers, body } with the body readContent (http-content.mjs) makes of the response; exact keeps
 * the digits of its large numbers.
 */
export function createScriptHost({
  stateDirectory = null,
  command: given,
  trusted = [],
  now = Date.now,
  spawnImpl = spawn,
  spawnSyncImpl = runSync,
  probeGuardMs = DOTNET_PROBE_GUARD_MS,
  platform = process.platform,
  killImpl = sendSignal,
  killEscalationMs = BUILD_KILL_ESCALATION_MS,
  env = process.env,
  searchPath = process.env.PATH,
} = {}) {
  // Memory-only runtimes never share a predictable, pre-creatable OS temp path.
  // Allocate only after trust and SDK checks, as for state-backed runtimes.
  let root = stateDirectory ? path.join(stateDirectory, 'connector-scripts') : null;
  const probing = { now, spawnSyncImpl, probeGuardMs, searchPath };
  const tree = { platform, spawnSyncImpl, killImpl, killEscalationMs, env };
  // Looked up at the first use: most runtimes have no script. A missing SDK is looked up again, as it can be installed.
  let found = given;
  const commandOf = () => {
    if (found) return found;
    const command = dotnetCommand(env);
    if (command !== DOTNET) found = command;
    return command;
  };
  const available = () => dotnetSdk(commandOf(), probing) !== null;
  /** Whether connectorScripts registers this connector's script text. */
  const trusts = (connector, script) =>
    Boolean(script) &&
    trusted.some((entry) => entry.connector === connector && entry.sha256 === scriptHash(script.text));
  function prepare(script, connector, signal = null) {
    if (!trusts(connector, script)) return Promise.reject(untrusted(connector, script));
    const command = commandOf();
    const sdk = dotnetSdk(command, probing);
    if (!sdk) return Promise.reject(missing(command, spawnSyncImpl));
    try {
      root ??= temporaryRoot ??= fs.mkdtempSync(path.join(os.tmpdir(), 'mirage-connector-scripts-'));
    } catch (error) {
      return Promise.reject(error);
    }
    const hash = createHash('sha256')
        .update(sdk + '\n' + script.text)
        .digest('hex')
        .slice(0, 32),
      dir = path.join(root, hash),
      dll = path.join(dir, 'out', 'ConnectorScriptHost.dll');
    if (signal?.aborted) return Promise.reject(signal.reason);
    const previous = builds.get(dll);
    if (previous && !previous.controller.signal.aborted) return joinBuild(previous, signal);
    const shared = { controller: new AbortController(), promise: null, waiters: 0 };
    // A start that fails ends the builds it began.
    if (stateDirectory)
      keepOriginalSync(dir, {
        ending: () => {
          shared.controller.abort();
          return shared.promise?.catch(() => {});
        },
      });
    const build = () =>
      buildHost({ dir, dll, sdk, script, command, spawnImpl, tree, signal: shared.controller.signal });
    // A killed build may still be exiting in this folder, so a new build starts only once it has settled.
    shared.promise = previous ? previous.promise.catch(() => {}).then(build) : build();
    builds.set(dll, shared);
    shared.promise.catch(() => {
      if (builds.get(dll) === shared) builds.delete(dll);
    });
    return joinBuild(shared, signal);
  }
  async function run({
    connector,
    script,
    operationId,
    correlationId = null,
    request,
    timeoutMs = 120000,
    signal = null,
    exact = false,
    send,
  }) {
    if (!trusts(connector, script)) throw untrusted(connector, script);
    const command = commandOf();
    if (!available()) throw missing(command, spawnSyncImpl);
    const dll = await prepare(script, connector, signal);
    const limit = Math.max(1, Math.min(timeoutMs, 120000));
    const body =
      request.body === undefined || request.body === null ? null : Buffer.from(request.body).toString('base64');
    const child = spawnImpl(command, [dll], {
      cwd: path.dirname(path.dirname(dll)),
      env: hostEnvironment(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    releaseOutputAtExit(child);
    const stop = () => child.kill();
    const timer = setTimeout(stop, limit + 5000);
    signal?.addEventListener('abort', stop, { once: true });
    const write = (value) => child.stdin.write(JSON.stringify(value) + '\n');
    let buffer = '',
      result = null,
      failure = null,
      chain = Promise.resolve();
    const decode = (answer) => ({
      statusCode: answer.status,
      headers: answer.headers ?? {},
      body: answer.body == null ? null : Buffer.from(answer.body, 'base64'),
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.type === 'result') result = decode(message);
        else if (message.type === 'error') failure = message.message;
        else if (message.type === 'send')
          chain = chain.then(async () => {
            try {
              const answer = await send({
                method: message.method,
                url: message.url,
                headers: message.headers ?? {},
                body: message.body == null ? undefined : Buffer.from(message.body, 'base64'),
              });
              let bytes = null;
              if (Buffer.isBuffer(answer.body)) bytes = answer.body;
              else if (answer.body != null)
                bytes = Buffer.from(typeof answer.body === 'string' ? answer.body : stringifyExactJson(answer.body));
              write({
                status: answer.statusCode,
                headers: answer.headers ?? {},
                body: bytes ? bytes.toString('base64') : null,
              });
            } catch (error) {
              write({ error: error.message });
            }
          });
      }
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    const exited = new Promise((resolve) => {
      child.on('close', resolve);
      child.on('error', () => resolve(-1));
    });
    write({
      operationId,
      correlationId,
      timeoutMs: limit,
      request: { method: request.method, url: request.url, headers: request.headers ?? {}, body },
    });
    await exited;
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    if (signal?.aborted)
      throw signal.reason instanceof DataError
        ? signal.reason
        : new DataError('The connector call was cancelled.', 409, 'FlowRunCancelled');
    if (!result)
      throw new DataError(
        'The custom connector script failed: ' +
          (failure ?? (stderr.trim().split(/\r?\n/).at(-1) || 'the host ended without a response.')),
        502,
        'ProviderFailed',
      );
    let answer;
    try {
      answer = readContent(result.body, headerValue(result.headers, 'content-type'), { exact });
    } catch {
      throw new DataError('The custom connector script answered invalid JSON.', 502, 'ProviderFailed');
    }
    return { statusCode: result.statusCode, headers: result.headers, body: answer };
  }
  return {
    available,
    trusts,
    prepare,
    run,
    missing: () => missing(commandOf(), spawnSyncImpl).message,
    untrusted: (connector, script) => untrusted(connector, script).message,
  };
}

// A caller waiting on a shared build. While another caller still waits, an abort rejects only this caller, with its own
// reason, at once. When this caller is the last one waiting, the build is killed and this caller is rejected once the
// build has settled, that is after its process has closed.
function joinBuild(shared, signal) {
  shared.waiters += 1;
  if (!signal) return shared.promise;
  return new Promise((resolve, reject) => {
    const abort = () => {
      shared.waiters -= 1;
      if (shared.waiters > 0) reject(signal.reason);
      else shared.controller.abort(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    shared.promise.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}
// Builds the host assembly of one folder. A failed or aborted build removes its out folder, so a partial assembly is never
// accepted by a later call.
async function buildHost({ dir, dll, sdk, script, command, spawnImpl, tree, signal }) {
  if (fs.existsSync(dll)) return dll;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeHostSources(dir, sdk, script);
  // No worker node and no compiler server stays behind. It would answer the user's later builds with the trimmed
  // environment of this one.
  const alone = ['-nodeReuse:false', '-p:UseSharedCompilation=false'];
  let output;
  try {
    output = await execute(command, ['build', '-c', 'Release', '-o', 'out', '--nologo', '-v', 'q', ...alone], dir, {
      signal,
      spawnImpl,
      tree,
    });
  } catch (error) {
    removeOutput(dir);
    throw error;
  }
  if (output.code !== 0 || !fs.existsSync(dll)) {
    removeOutput(dir);
    throw buildFailure(output.text, dir);
  }
  return dll;
}
// Writes the generated host sources into dir. A file that already exists is kept only when it holds the same text.
function writeHostSources(dir, sdk, script) {
  for (const [name, content] of Object.entries({
    'ConnectorScriptHost.csproj': project(sdk),
    'GlobalUsings.cs': USINGS.map((n) => `global using ${n};`).join('\n') + '\n',
    'Host.cs': HOST,
    'Script.cs': script.text,
  })) {
    const file = path.join(dir, name);
    try {
      fs.writeFileSync(file, content, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      // A failed build may leave the exact sources for a retry. Never
      // truncate a pre-existing file or follow a link outside this cache.
      if (error.code !== 'EEXIST' || readLocalFileSync(file, { root: dir, encoding: 'utf8' }) !== content) throw error;
    }
  }
}
const removeOutput = (dir) => fs.rmSync(path.join(dir, 'out'), { recursive: true, force: true });
// The DataError of a build that did not produce its host assembly, named by its first error lines.
function buildFailure(text, dir) {
  const errors = [
    ...new Set(
      text
        .split(/\r?\n/)
        .filter((line) => /error/i.test(line))
        .map((line) =>
          stripCsprojSuffix(line.split(dir).join(''))
            .replace(/^[\\/]*Script\.cs/, 'script.csx')
            .trim(),
        ),
    ),
  ].slice(0, 5);
  return new DataError(
    'The custom connector script did not build: ' + (errors.join(' | ') || 'dotnet build failed.'),
    502,
    'ProviderFailed',
  );
}

// Ends a build's process tree. The MSBuild worker nodes are children of the dotnet driver, so the driver alone is not
// enough: on Windows taskkill /T ends the children with it; elsewhere the build runs as a process group (spawned detached)
// and the group gets SIGTERM. A build that already exited is not an error (taskkill's 128, ESRCH); any other failure throws.
// The result is true when the tree was there to be ended and false when it had already exited.
export function killProcessTree(
  child,
  { platform = process.platform, spawnSyncImpl = runSync, killImpl = sendSignal, env = process.env } = {},
) {
  if (!isBuildPid(child.pid))
    throw new TypeError(`refusing to end the process tree of pid ${child.pid}: the pid must be an integer above 1`);
  if (platform === 'win32') {
    // taskkill is named by the Windows folder, not resolved through PATH, so a trimmed PATH cannot lose it.
    const taskkill = path.join(env.SystemRoot ?? String.raw`C:\Windows`, 'System32', 'taskkill.exe');
    const answer = spawnSyncImpl(taskkill, ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    if (answer.error) throw answer.error;
    if (answer.status !== 0 && answer.status !== 128)
      throw new Error(`taskkill of the build (pid ${child.pid}) failed with exit status ${answer.status}`);
    return answer.status === 0;
  }
  try {
    killImpl(-child.pid, 'SIGTERM');
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
}

// A pid of 0, 1 or a negative number names a process group or every process of a user; it is never a build.
function isBuildPid(pid) {
  return Number.isInteger(pid) && pid > 1;
}

// Arms the forceful end of a POSIX build group that did not end on SIGTERM. Windows ends the tree with taskkill /F instead,
// so it arms nothing. The group may already be gone when the timer fires, which is the outcome wanted, so that error is ignored.
function armKillEscalation(child, tree) {
  if (tree.platform === 'win32') return undefined;
  const timer = setTimeout(() => {
    try {
      tree.killImpl(-child.pid, 'SIGKILL');
    } catch {
      // The group already exited, so there is nothing left to kill.
    }
  }, tree.killEscalationMs);
  timer.unref?.();
  return timer;
}

// Runs a build in dir with no deadline of its own: the caller's signal is the bound. An abort ends the build's process tree.
// The build settles only when its process has closed (or failed to spawn): an aborted build then rejects with the abort
// reason, or with the failure of the kill.
function execute(command, args, cwd, { signal = null, spawnImpl = spawn, tree } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const child = spawnImpl(command, args, {
      cwd,
      windowsHide: true,
      detached: tree.platform !== 'win32',
      env: { ...hostEnvironment(process.env, { build: true }), MSBUILDDISABLENODEREUSE: '1' },
    });
    releaseOutputAtExit(child);
    let failure = null,
      escalation;
    const stop = () => {
      try {
        // A spawn that failed has no pid, so there is no process tree to end.
        if (child.pid !== undefined && killProcessTree(child, tree)) escalation = armKillEscalation(child, tree);
      } catch (error) {
        failure = error;
        // A failed request may leave the group running, so it is still escalated unless the pid was refused.
        if (isBuildPid(child.pid)) escalation = armKillEscalation(child, tree);
      } finally {
        child.kill();
      }
    };
    const settle = (outcome) => {
      signal?.removeEventListener('abort', stop);
      clearTimeout(escalation);
      if (signal?.aborted) reject(failure ?? signal.reason);
      else resolve(outcome);
    };
    signal?.addEventListener('abort', stop, { once: true });
    let text = '';
    child.stdout.on('data', (c) => {
      text = (text + c).slice(-20000);
    });
    child.stderr.on('data', (c) => {
      text = (text + c).slice(-20000);
    });
    child.on('close', (code) => settle({ code, text }));
    child.on('error', (error) => settle({ code: -1, text: error.message }));
  });
}
