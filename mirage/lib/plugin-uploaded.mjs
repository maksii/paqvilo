// Registered plug-in assemblies whose bytes were uploaded through the registration API (pluginassembly.content, directly or
// from a pluginpackage) run in the CLR host by default, as the platform runs registered plug-ins (user decision C08, docs:
// mirage/docs/dataverse-plugins.md "Uploaded assemblies run by default"). The runtime is built from the stored bytes only:
// the assembly and, for a package, the other lib/ assemblies of the same target framework are written into an owned
// directory under the cache root, next to the toolchain's Microsoft.Xrm.Sdk.dll, and the host is compiled there
// (plugin-clr.mjs buildClrRuntime). A trusted pluginSandboxAssemblies folder replaces the classic sandbox's
// built-in Newtonsoft.Json dependency. A step whose assembly cannot be loaded fails the way a
// platform plug-in that cannot load fails: a 400 0x80040224 fault naming the type and assembly; its operation rolls back.
import fs from 'node:fs';
import os from 'node:os';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DataError } from './data-error.mjs';
import { nugetPackageFiles } from './clr-nuget.mjs';
import { InvalidAssembly, inspectAssembly, inspectPackage } from './clr-assembly-reader.mjs';
import { readLocalFileSync } from '../../lense/local-file.mjs';
import { buildFailureNote, clrRuntime } from './clr-toolchain.mjs';
import { buildClrRuntime, releaseClrRuntime } from './plugin-clr.mjs';
import { organizationRecord } from './organization-context.mjs';

const EMPTY = '00000000-0000-0000-0000-000000000000';
// Native plug-in execution and its message operation are limited to 2 minutes (Learn: Analyze plug-in performance).
const TIMEOUT_MS = 120_000;
const SDK_NAME = 'Microsoft.Xrm.Sdk.dll';
// The sandbox supplies these; a package copy of them is not a dependency of the plug-in.
const PLATFORM_ASSEMBLIES = new Set(['microsoft.xrm.sdk.dll', 'microsoft.crm.sdk.proxy.dll']);
// The verified CI fixture `npm run ci:prepare` restores in a toolkit checkout.
const CI_SDK = fileURLToPath(
  new URL('../../.paqvilo/ci/sdk-reference/reference/lib/net462/Microsoft.Xrm.Sdk.dll', import.meta.url),
);

const idOf = (value) => (value !== null && typeof value === 'object' ? value.id : value);
const canon = (value) =>
  String(idOf(value) ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
const rowOf = (store, logical, id) =>
  id == null ? null : (store.tableRows(logical).find((row) => canon(row[`${logical}id`]) === canon(id)) ?? null);
const versionParts = (name) => name.split('.').map((part) => Number.parseInt(part, 10) || 0);
const newestFirst = (a, b) => {
  const [x, y] = [versionParts(a), versionParts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++)
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
  return 0;
};

/**
 * The Microsoft.Xrm.Sdk.dll uploaded assemblies compile and run against: the explicit `sdkAssembly` option, else the
 * PAQVILO_XRM_SDK environment variable (an explicit path that does not exist fails rather than falling through), else the
 * newest microsoft.crmsdk.coreassemblies/<version>/lib/net462 in the NuGet global packages folder (NUGET_PACKAGES, else
 * ~/.nuget/packages), else the toolkit's CI `fixture`. Throws when none exists.
 */
export function resolveXrmSdk({ sdkAssembly, env = process.env, fixture = CI_SDK } = {}) {
  const explicit = sdkAssembly ?? env.PAQVILO_XRM_SDK;
  if (explicit) {
    const file = path.resolve(explicit);
    if (!fs.existsSync(file))
      throw new Error(
        `${SDK_NAME} was not found at the configured ${sdkAssembly ? 'sdkAssembly' : 'PAQVILO_XRM_SDK'} path.`,
      );
    return file;
  }
  const packages = path.join(
    env.NUGET_PACKAGES || path.join(os.homedir(), '.nuget', 'packages'),
    'microsoft.crmsdk.coreassemblies',
  );
  let versions = [];
  try {
    versions = fs.readdirSync(packages).sort(newestFirst);
  } catch {
    /* No NuGet copy; the CI fixture is the last candidate. */
  }
  for (const version of versions) {
    const file = path.join(packages, version, 'lib', 'net462', SDK_NAME);
    if (fs.existsSync(file)) return file;
  }
  if (fs.existsSync(fixture)) return fixture;
  const unusable = versions.length ? ` The restored ${versions.join(', ')} has no lib/net462/${SDK_NAME}.` : '';
  throw new Error(
    `${SDK_NAME} was not found: set PAQVILO_XRM_SDK, or restore the microsoft.crmsdk.coreassemblies NuGet package, version 9.0.2.49 or later.${unusable}`,
  );
}

/** The registered assembly with uploaded content that holds plug-in type typeId, else null. */
export function uploadedAssemblyOfType(store, typeId) {
  const type = rowOf(store, 'plugintype', typeId);
  const assembly = type ? rowOf(store, 'pluginassembly', type.pluginassemblyid) : null;
  return typeof assembly?.content === 'string' && assembly.content !== '' ? assembly : null;
}

// The stored bytes of an uploaded assembly and, for a package-owned one, its package's other lib/ assemblies.
function uploadedSource(store, assemblyId) {
  const assembly = rowOf(store, 'pluginassembly', assemblyId);
  if (typeof assembly?.content !== 'string' || !assembly.content)
    throw new Error('The plug-in assembly has no uploaded content.');
  const packageRow = assembly.packageid != null ? rowOf(store, 'pluginpackage', assembly.packageid) : null;
  return { assembly, packageContent: typeof packageRow?.content === 'string' ? packageRow.content : null };
}

// The other lib/ assemblies of the package folder (target framework) that holds the plug-in assembly.
function packageDependencies(packageContent, assemblyName) {
  if (!packageContent) return [];
  const entries = inspectPackage(Buffer.from(packageContent, 'base64')).assemblies;
  const own = entries.find((entry) => entry.name.toLowerCase() === String(assemblyName).toLowerCase());
  if (!own) return [];
  const folder = path.posix.dirname(own.path);
  return entries
    .filter((entry) => entry !== own && path.posix.dirname(entry.path) === folder)
    .map((entry) => ({
      name: path.posix.basename(entry.path).replace(/\.dll$/i, '.dll'),
      bytes: entry.bytes,
      anyVersion: true,
    }))
    .filter((entry) => !PLATFORM_ASSEMBLIES.has(entry.name.toLowerCase()));
}

// The pluginSandboxAssemblies folder: assemblies the platform sandbox supplies to every plug-in (a classic assembly that
// references a library the sandbox provides runs online without carrying it). Trusted project content, read once per host.
const SANDBOX_FILES = 100;
const SANDBOX_BYTES = 32 * 1024 * 1024;

/**
 * The top-level *.dll files of a pluginSandboxAssemblies folder (at most 100, each a .NET assembly of at most 32 MiB, no
 * links): { folder, files: [{ name, bytes, sha256 }], signature, diagnostics }. A missing folder is the warning
 * PLUGIN_SANDBOX_ASSEMBLIES_MISSING, an unusable file PLUGIN_SANDBOX_ASSEMBLY_INVALID and files past the limit
 * PLUGIN_SANDBOX_ASSEMBLIES_LIMIT; none of them stops the host. The signature (null without files) covers names and bytes.
 */
export function readSandboxAssemblies(folder) {
  const result = { folder: folder ?? null, files: [], signature: null, diagnostics: [] };
  if (folder == null) return result;
  const warn = (code, message, extra = {}) =>
    result.diagnostics.push({ code, severity: 'warning', folder, ...extra, message });
  let entries;
  try {
    entries = fs.readdirSync(folder, { withFileTypes: true });
  } catch (error) {
    warn(
      'PLUGIN_SANDBOX_ASSEMBLIES_MISSING',
      `The pluginSandboxAssemblies folder ${folder} cannot be read (${error.code ?? error.message}); uploaded plug-in assemblies get no sandbox assemblies.`,
    );
    return result;
  }
  const dlls = entries
    .filter((entry) => /\.dll$/i.test(entry.name) && !entry.isDirectory())
    .sort((a, b) => {
      if (a.name < b.name) return -1;
      return a.name > b.name ? 1 : 0;
    });
  if (dlls.length > SANDBOX_FILES)
    warn(
      'PLUGIN_SANDBOX_ASSEMBLIES_LIMIT',
      `The pluginSandboxAssemblies folder ${folder} has ${dlls.length} assemblies; only the first ${SANDBOX_FILES} by name are supplied.`,
    );
  const digest = createHash('sha256');
  for (const entry of dlls.slice(0, SANDBOX_FILES)) {
    const file = path.join(folder, entry.name);
    const invalid = (reason) =>
      warn('PLUGIN_SANDBOX_ASSEMBLY_INVALID', `The sandbox assembly ${file} ${reason}; it is not supplied.`, { file });
    if (!entry.isFile()) {
      invalid(entry.isSymbolicLink() ? 'is a link' : 'is not a file');
      continue;
    }
    let bytes;
    try {
      bytes = readLocalFileSync(file, { root: folder, maxBytes: SANDBOX_BYTES });
      inspectAssembly(bytes);
    } catch (error) {
      invalid(error instanceof InvalidAssembly ? 'is not a .NET assembly' : `cannot be read (${error.message})`);
      continue;
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    result.files.push({ name: entry.name, bytes, sha256 });
    digest.update(`${entry.name.toLowerCase()}\0${sha256}\n`);
  }
  if (result.files.length) result.signature = digest.digest('hex');
  return result;
}

// Resolve lazily. A classic assembly without a JSON reference needs no new NuGet package or SDK on Windows.
// An explicitly configured folder (including an empty one) replaces the default. Packaged assemblies carry their own DLLs.
function classicSandbox(bytes, env) {
  if (
    !bytes.includes('Newtonsoft.Json') ||
    !inspectAssembly(bytes, { references: true }).references.includes('Newtonsoft.Json')
  )
    return [];
  const name = 'Newtonsoft.Json.dll';
  const target = clrRuntime() === 'netfx' ? 'net45' : 'net6.0';
  const [file] = nugetPackageFiles('Newtonsoft.Json', '13.0.4', [`lib/${target}/${name}`], { env });
  return [{ name, bytes: readLocalFileSync(file, { root: path.dirname(file), maxBytes: SANDBOX_BYTES }) }];
}

// The sandbox assemblies a plug-in gets: not the plug-in itself, the SDK, or a file name its own package supplies. The
// folder states the versions the sandbox has, so .NET Framework binds a strong-named one in its exact version only.
function sandboxDependencies(sandbox, assemblyName, packaged) {
  const taken = new Set([
    `${assemblyName}.dll`.toLowerCase(),
    SDK_NAME.toLowerCase(),
    ...PLATFORM_ASSEMBLIES,
    ...packaged.map((entry) => entry.name.toLowerCase()),
  ]);
  return (sandbox?.files ?? [])
    .filter((file) => !taken.has(file.name.toLowerCase()))
    .map(({ name, bytes }) => ({ name, bytes, exactVersion: true }));
}

// The organization facts a native context carries when no caller supplies them; the caller's identity wins at execution.
function organizationContext(store) {
  const organizationId =
    canon(organizationRecord(store)?.organizationid ?? store.state?.dataverse?.organizationId) || EMPTY;
  const system = store.tableRows('systemuser').find((row) => row.fullname === 'SYSTEM');
  const root = store.tableRows('businessunit').find((row) => idOf(row.parentbusinessunitid) == null);
  return {
    organizationId,
    businessUnitId: canon(root?.businessunitid) || EMPTY,
    initiatingUserId: canon(system?.systemuserid) || EMPTY,
  };
}

const sameSource = (runtime, assembly, packageContent, sandbox, item) =>
  runtime.uploaded.workflow === item.workflow &&
  canon(runtime.uploaded.assemblyId) === canon(assembly.pluginassemblyid) &&
  runtime.uploaded.content === assembly.content &&
  runtime.uploaded.packageContent === packageContent &&
  (runtime.uploaded.sandbox ?? null) === (sandbox?.signature ?? null);

function loadFault(item, assemblyName, cause) {
  return new DataError(
    `Unable to load plug-in type '${item.typeName}' from assembly '${assemblyName ?? item.assemblyName ?? 'unknown'}': ${cause.message}`,
    400,
    'PluginValidation',
    { innerCode: '0x80040224', loadFailure: cause.code ?? null },
  );
}

/**
 * The prepared runtime of an uploaded step, prepared on first use and again when the stored content changed. Steps of the
 * same uploaded content share one prepared directory. `uploads` = { cacheRoot, sdkAssembly, env, sandbox } (sandbox:
 * readSandboxAssemblies output). A failure is the 0x80040224 load fault.
 */
export function uploadedClrRuntime({ store, item, runtimes, uploads = {}, diagnostic = () => {} }) {
  let assembly = null;
  try {
    const source = uploadedSource(store, item.uploadedAssemblyId);
    assembly = source.assembly;
    const current = runtimes.get(item.id);
    if (
      current?.uploaded &&
      sameSource(current, assembly, source.packageContent, uploads?.sandbox, item) &&
      current.descriptor.typeName === item.typeName
    )
      return current;
    // The plug-in pipeline runs synchronously: the old directory's removal continues; the map's owner awaits it at close.
    if (current?.uploaded) releaseUploadedRuntime(runtimes, item.id, diagnostic);
    const shared = [...runtimes.values()].find(
      (runtime) => runtime.uploaded && sameSource(runtime, assembly, source.packageContent, uploads?.sandbox, item),
    );
    const runtime = shared
      ? {
          ...shared,
          descriptor: { ...shared.descriptor, typeName: item.typeName },
          provenance: { ...shared.provenance, typeName: item.typeName },
        }
      : prepareUploaded({ store, item, assembly, packageContent: source.packageContent, uploads });
    runtimes.set(item.id, runtime);
    return runtime;
  } catch (error) {
    diagnostic({
      code: 'PLUGIN_CLR_LOAD_FAILED',
      stepId: item.id,
      typeName: item.typeName,
      assemblyName: assembly?.name ?? item.assemblyName ?? null,
      message: buildFailureNote(error),
    });
    throw loadFault(item, assembly?.name, error);
  }
}

function prepareUploaded({ store, item, assembly, packageContent, uploads }) {
  const sdk = resolveXrmSdk(uploads);
  const cacheRoot = path.resolve(uploads.cacheRoot ?? path.join('.paqvilo', 'plugin-assemblies'));
  const dependencies = packageDependencies(packageContent, assembly.name);
  const bytes = Buffer.from(assembly.content, 'base64');
  const sandbox =
    uploads.sandbox || packageContent
      ? sandboxDependencies(uploads.sandbox, assembly.name, dependencies)
      : classicSandbox(bytes, uploads.env);
  const context = organizationContext(store);
  const descriptor = {
    trust: 'execute-local-assembly',
    root: cacheRoot,
    cacheRoot,
    assembly: `${assembly.name}.dll`,
    ...(dependencies.length ? { dependencies: dependencies.map((entry) => entry.name) } : {}),
    sdkRoot: path.dirname(sdk),
    sdkAssembly: path.basename(sdk),
    typeName: item.typeName,
    timeoutMs: TIMEOUT_MS,
    // One long-lived host per uploaded content, as one native sandbox worker serves the assembly's steps.
    persistentHost: true,
    context,
    // The SDK service's identities are the organization's users (plugin-clr.mjs dispatchSdkCallCore): SYSTEM for
    // CreateOrganizationService(null), the caller's security roles otherwise.
    serviceProfile: {
      userId: context.initiatingUserId,
      evidence: `Registered pluginassembly ${canon(assembly.pluginassemblyid)} uploaded content`,
      grants: [],
    },
  };
  const read = (file) => fs.readFileSync(file);
  const proxy = path.join(path.dirname(sdk), 'Microsoft.Crm.Sdk.Proxy.dll');
  const runtime = buildClrRuntime(
    descriptor,
    {
      assembly: { name: descriptor.assembly, bytes },
      sdk: { path: sdk, bytes: read(sdk) },
      // Sandbox assemblies are snapshotted by bytes: the folder is read once per host start, so a change applies on restart.
      dependencies: [
        ...dependencies,
        ...sandbox,
        ...(fs.existsSync(proxy) ? [{ path: proxy, bytes: read(proxy) }] : []),
      ],
    },
    {
      kind: 'uploaded-plugin-assembly',
      workflow: item.workflow,
      securityModel:
        'Registered uploaded assembly bytes run as the platform runs them; the native process is not a sandbox',
    },
  );
  runtime.uploaded = {
    ...(item.workflow ? { workflow: true } : {}),
    assemblyId: canon(assembly.pluginassemblyid),
    content: assembly.content,
    packageContent,
    sandbox: uploads.sandbox?.signature ?? null,
  };
  return runtime;
}

/** Closes a step's uploaded runtime as releaseClrRuntime closes any prepared runtime: its prepared directory goes once no
 * other step shares it and its hosts are verified stopped; otherwise it is kept and PLUGIN_CLR_CLEANUP is reported.
 * Returns releaseClrRuntime's promise; `runtimes` owns it, so its owner's close awaits it (plugin-clr.mjs settleClrReleases). */
export function releaseUploadedRuntime(runtimes, stepId, diagnostic = () => {}, { closeHostPool } = {}) {
  const runtime = runtimes.get(stepId);
  if (!runtime?.uploaded) return Promise.resolve();
  runtimes.delete(stepId);
  return releaseClrRuntime(runtime, {
    liveRuntimes: [...runtimes.values()],
    diagnostic,
    closeHostPool,
    owner: runtimes,
  });
}

/** Closes the uploaded runtimes whose step (or custom API main operation) is gone, no longer uploaded, or whose stored
 * content changed. Synchronous (the plug-in catalogue calls it): the removals continue (settleClrReleases). */
export function releaseStaleUploadedRuntimes(store, runtimes, steps, diagnostic = () => {}) {
  const byId = new Map(steps.map((step) => [step.id, step]));
  /* NOSONAR: snapshot copy guards against mutation while iterating */ for (const [id, runtime] of [...runtimes]) {
    if (!runtime.uploaded) continue;
    const step = byId.get(id);
    const api = step ? null : rowOf(store, 'customapi', id);
    let assembly = null;
    if (step?.uploadedAssemblyId) assembly = rowOf(store, 'pluginassembly', step.uploadedAssemblyId);
    else if (runtime.uploaded.workflow) assembly = uploadedAssemblyOfType(store, id.slice('workflow-activity:'.length));
    else if (api?.plugintypeid) assembly = uploadedAssemblyOfType(store, api.plugintypeid);
    if (
      !assembly ||
      canon(assembly.pluginassemblyid) !== runtime.uploaded.assemblyId ||
      assembly.content !== runtime.uploaded.content
    )
      releaseUploadedRuntime(runtimes, id, diagnostic);
  }
}
