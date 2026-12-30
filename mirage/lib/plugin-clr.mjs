import { awaitPluginIo, drivePluginIo } from './plugin-io.mjs';
export { drivePluginIo };
import { initializePluginOperation } from './plugin-operation-context.mjs';
import { designedWait } from './project-code-watch.mjs';
import { cloneStateData } from './state-clone.mjs';
import { companionReader } from './companion-credentials.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker, MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import { DataError } from './data-error.mjs';
import { customMessageRows } from './custom-process-actions.mjs';
import { letOutFault, pluginFailure, SANDBOX_WORKER_CRASH } from './plugin-fault.mjs';
import { pluginAssemblyName } from './plugin-trace.mjs';
import { currentRequest } from './request-context.mjs';
import { bypassStepIds as parseBypassStepIds } from './plugin-bypass.mjs';
import { pluginInvocationDepth, pluginInvocationSdkParent } from './plugin-execution-lifetime.mjs';
import {
  asyncMultipleJobParent,
  asynchronousParentChain,
  clrSdkEntryContext,
  mainOperationParent,
  observedParentChain,
  selectSdkEntryParent,
  asyncOriginParent,
  workflowOperationParent,
} from './plugin-sdk-parent.mjs';
import { delegatedPluginParent } from './plugin-delegation.mjs';
import { internalStageContext, internalStageSource, internalStepReference } from './plugin-internal-stage.mjs';
import { standardFieldDefinition } from './dataverse-standard.mjs';
import { fileColumnKind } from './dataverse-file-columns.mjs';
import { collectPackExport } from './pack-exports.mjs';
import { workflowAssemblies } from './clr-workflow-assemblies.mjs';
import { inspectAssembly } from './clr-assembly-reader.mjs';
import { buildFailure, clrToolchain, DOTNET_MIN_MAJOR } from './clr-toolchain.mjs';
import {
  dotnetBuildInputs,
  dotnetCompile,
  writeDotnetDependencyManifest,
  writeDotnetRuntimeConfig,
} from './clr-dotnet.mjs';
import { buildClrCompatAssemblies, CLR_COMPAT_ASSEMBLIES } from './clr-compat.mjs';
import { runSync } from '../../lense/child-output.mjs';
import { systemLink } from './system-link.mjs';
import { compileCached, compileCacheKey, compilerIdentity } from './compile-cache.mjs';
import { makeClrDirectory, releaseClrDirectory } from './clr-cache-owner.mjs';
import {
  localOrganizationService,
  validateServiceProfile,
  sdkValueToRecord,
  sdkFetchTables,
} from './local-organization-service.mjs';
import {
  queryExpressionToFetch,
  prepareFetchForSdk,
  fetchResultToSdkCollection,
  sdkReadColumns,
} from './plugin-sdk-query.mjs';
import { labelledSdkAnswer } from './plugin-sdk-labels.mjs';
import { isExactNumeric } from './exact-numeric.mjs';
import { dateTimeBehavior } from './dataverse-values.mjs';
import {
  BUSINESS_ENTITY_IMAGE,
  PRIMARY_NAME_IMAGE,
  imageAttributes,
  isPrivateRowColumn,
  primaryNameAttributes,
  primaryNameSide,
  stageImageSet,
} from './plugin-images.mjs';
import { captureSdkResponse, captureSdkResponseAsync, upsertOutputs, upsertResponse } from './plugin-response.mjs';
import { convertSdkQuery } from './plugin-query-conversion.mjs';
import { CRM_FUNCTIONS } from './dataverse-conditions.mjs';
import { runtimeConstructorSettings } from './plugin-constructor-configuration.mjs';
import { validateSdkTag, canonicalTagParent } from './plugin-request-tag.mjs';
import {
  executeOperationSdkMessage,
  executePlatformSdkMessage,
  isPlatformSdkMessage,
} from './plugin-platform-messages.mjs';
import {
  executePluginServiceCall,
  executeSdkOrganizationMessage,
  organizationApiOf,
  sdkFault,
} from './plugin-sdk-messages.mjs';
import { formatPipelineTargets, pipelineFormattedValues } from './plugin-formatted-values.mjs';
import { assertUserEnabled, privilegeDeniedError } from './dataverse-security.mjs';
import { bridgeTargetInputs, bulkTargetsCollection, writesTargets } from './plugin-single-multiple.mjs';
const sha = (value) => createHash('sha256').update(value).digest('hex'),
  uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const fail = (message, code = 'LocalPluginClrConfiguration', status = 409) => {
  throw new DataError(message, status, code);
};
const canon = (id) =>
  String(id ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
const hostSource = fileURLToPath(new URL('./plugin-clr-host.cs', import.meta.url));
const sandboxCulturesSource = fileURLToPath(new URL('./clr-sandbox-cultures.json', import.meta.url));
const executionDepths = new AsyncLocalStorage();
const rootDepth = { value: 0 };
const executionDepth = () => executionDepths.getStore() ?? rootDepth;
// The nested plug-in Depth cap. Native depth39 and asyncLoop (two captures each): synchronous and asynchronous Create
// chains run to Depth 12, and the operation that would start Depth 13 fails with 0x80044182 (the whole synchronous
// chain rolls back).
export const PLUGIN_MAX_DEPTH = 12;
// Inside a background workflow job, its synchronous plug-ins and real-time children included, an operation at Depth 16
// runs and one at Depth 17 is refused (hosted workflow depth, two captures).
export const WORKFLOW_JOB_MAX_DEPTH = 16;
// An invocation's deadline includes its nested SDK calls (and their plug-ins). Native plug-in execution and the whole
// message operation are limited to 2 minutes (Learn: Analyze plug-in performance), so a descriptor may ask up to that.
const CLR_MAX_TIMEOUT_MS = 120_000;
// Explicit local source debugging needs time to attach, inspect and step. Native timing remains the default.
const CLR_DEBUG_TIMEOUT_MS = 30 * 60_000;
// A hang guard: after its host exited, another process (an antivirus or indexer scan) can still hold a snapshot file;
// past this the removal fails and its caller reports PLUGIN_CLR_CLEANUP. Never shorter than the time a host may
// legitimately run (CLR_MAX_TIMEOUT_MS, 120 s).
const CLR_SNAPSHOT_RELEASE_GUARD_MS = CLR_MAX_TIMEOUT_MS;
// A hang guard: a CLR host that was not ready to serve this long after its worker started.
const CLR_HOST_START_GUARD_MS = 120_000;
// Learn (Troubleshoot Dataverse plug-ins): a context above 116.85 MB fails "Message size exceeded when sending context to
// Sandbox" (-2147220970). ponytail: measured on the local wire JSON, not the platform's serialization.
const SANDBOX_MESSAGE_LIMIT = Math.floor(116.85 * 1024 * 1024);
const PLUGIN_DEPTH_MESSAGE =
  'This workflow job was canceled because the workflow that started it included an infinite loop. Correct the workflow logic and try again. For information about workflow logic, see Help.';
/** The platform's infinite-loop fault for an operation past the Depth limit (code LocalPluginDepth for local callers). */
export const pluginDepthFault = () =>
  new DataError(PLUGIN_DEPTH_MESSAGE, 400, 'LocalPluginDepth', { innerCode: '0x80044182' });
const pooledHosts = new Map();
// Hosts a stop could not verify stopped, by runtime directory. A close of that runtime stays unverified while one may still
// run: a pid the system no longer has (ESRCH) is forgotten; a host without a known pid is never forgotten. The directory is
// kept until the system reports no process with that pid, so a reused pid keeps it until that process ends.
const unverifiedHosts = new Map();
function rememberUnverifiedHost(session) {
  const pids = unverifiedHosts.get(session.runtimeDirectory) ?? new Set();
  pids.add(session.pid ?? null);
  unverifiedHosts.set(session.runtimeDirectory, pids);
}
function unverifiedHostRemains(directory) {
  const pids = unverifiedHosts.get(directory);
  if (!pids) return false;
  for (const pid of pids) {
    if (pid === null) continue;
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') pids.delete(pid);
    }
  }
  if (pids.size === 0) unverifiedHosts.delete(directory);
  return pids.size > 0;
}
// Numbers each pooled session as it is created, so a host that replaces another one is a different session.
let pooledSessionCount = 0;
// Pooled hosts are not signalled when this process exits: a host exits by itself when its input closes, and only this
// process holds the input's write end (plugin-clr-host.cs).
// One Depth per synchronous execution chain, shared by CLR steps and JavaScript handlers (exported-plugins.mjs), so an
// alternating JS/CLR chain is capped at PLUGIN_MAX_DEPTH in total and each side reports the same contiguous Depth. The CLR driver
// carries the counter through awaited SDK calls without sharing it with unrelated requests.
export const pluginExecutionDepth = () => executionDepth().value;
export const enterPluginExecution = () => ++executionDepth().value;
export const leavePluginExecution = () => {
  executionDepth().value--;
};
/** The Depth of a record operation or message that starts here: 1 for a request, one more below a plug-in step or workflow run. */
export const pluginOperationDepth = (store) =>
  Math.max(
    pluginExecutionDepth(),
    pluginInvocationDepth(store),
    Number((store.pluginParentContext ?? pluginInvocationSdkParent(store))?.values?.Depth ?? 0),
  ) + 1;
/** The highest Depth of an operation here. */
export const pluginDepthLimit = () => executionDepth().limit ?? PLUGIN_MAX_DEPTH;
/** pluginOperationDepth of an operation that starts here; one past the limit is refused, whether or not a step runs on it. */
export function nextOperationDepth(store) {
  const depth = pluginOperationDepth(store);
  if (depth > pluginDepthLimit()) throw pluginDepthFault();
  return depth;
}
/** Runs `fn`, whose operations start one below `depth` (a classic workflow run at that Depth), also after it awaits. */
export const atPluginExecutionDepth = (depth, fn, limit = executionDepth().limit) =>
  executionDepths.run({ value: depth, limit }, fn);
function clrTimeout(descriptor) {
  const value = descriptor.timeoutMs;
  if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0))
    fail('CLR timeoutMs must be a positive safe integer in milliseconds.');
  return descriptor.debug === true || descriptor.debuggedHost === true
    ? CLR_DEBUG_TIMEOUT_MS
    : Math.max(100, Math.min(value ?? CLR_MAX_TIMEOUT_MS, CLR_MAX_TIMEOUT_MS));
}

function validateClrRootPaths(value) {
  for (const key of ['root', 'sdkRoot', 'cacheRoot'])
    if (typeof value[key] !== 'string' || !path.isAbsolute(value[key]))
      fail('CLR ' + key + ' must be an explicit absolute project/toolchain path.');
}

function validateClrAssemblyPaths(value) {
  for (const key of ['assembly', 'sdkAssembly'])
    if (
      typeof value[key] !== 'string' ||
      path.isAbsolute(value[key]) ||
      !value[key].toLowerCase().endsWith('.dll') ||
      value[key]
        .replaceAll('\\', '/')
        .split('/')
        .some((p) => !p || p === '.' || p === '..' || p.includes(':'))
    )
      fail('CLR ' + key + ' must be a confined relative DLL path.');
}

function validateClrDependencies(value) {
  if (
    value.dependencies !== undefined &&
    (!Array.isArray(value.dependencies) ||
      value.dependencies.length > 100 ||
      value.dependencies.some(
        (p) =>
          typeof p !== 'string' ||
          path.isAbsolute(p) ||
          !p.endsWith('.dll') ||
          p
            .replaceAll('\\', '/')
            .split('/')
            .some((p) => !p || p === '.' || p === '..' || p.includes(':')),
      ))
  )
    fail('CLR dependencies must be at most 100 confined relative DLL paths.');
}

function validateClrContextIdentity(value) {
  if (
    !uuid.test(value.context?.initiatingUserId ?? '') ||
    !uuid.test(value.context?.organizationId ?? '') ||
    !uuid.test(value.context?.businessUnitId ?? '')
  )
    fail('Explicit initiating user, organization and business unit context GUIDs are required.');
}

function validateClrContextOptions(value) {
  if (value.context.interfaceVersion !== undefined && ![4, 7].includes(value.context.interfaceVersion))
    fail('CLR context interfaceVersion supports only 4 or explicitly observed 7.');
  for (const field of ['executionUserId', 'tenantId'])
    if (value.context[field] !== undefined && !uuid.test(value.context[field]))
      fail('CLR context ' + field + ' must be a GUID.');
  validateMainOperationStep(value);
  validateContext7(value);
}

function validateMainOperationStep(value) {
  if (
    (value.context.mainOperationStepId !== undefined || value.context.mainOperationStepEvidence !== undefined) &&
    (!uuid.test(value.context.mainOperationStepId ?? '') ||
      typeof value.context.mainOperationStepEvidence !== 'string' ||
      !value.context.mainOperationStepEvidence.trim() ||
      value.context.mainOperationStepEvidence.length > 2048)
  )
    fail('A custom API main-operation step requires a GUID and bounded source evidence.');
}

function validateContext7(value) {
  if (
    value.context.interfaceVersion === 7 &&
    (typeof value.context.environmentId !== 'string' ||
      typeof value.context.isApplicationUser !== 'boolean' ||
      typeof value.context.initiatingUserAgentPresent !== 'boolean' ||
      !uuid.test(value.context.tenantId ?? ''))
  )
    fail('Context7 requires explicit environment, tenant, application-user and user-agent-presence observations.');
}

function validPortalInputEntry([key, item]) {
  return (
    !['AppModuleId', 'IsAppModuleContext', 'IncludeAnnotations'].includes(key) ||
    (key === 'AppModuleId' && (item?.$type !== 'Guid' || !uuid.test(item.value ?? ''))) ||
    (['IsAppModuleContext', 'IncludeAnnotations'].includes(key) && typeof item !== 'boolean')
  );
}

function validatePortalInputParameters(value) {
  if (value.context.portalInputParameters !== undefined) {
    const values = value.context.portalInputParameters;
    if (
      !values ||
      typeof values !== 'object' ||
      Array.isArray(values) ||
      Object.keys(values).length > 16 ||
      Object.entries(values).some(validPortalInputEntry)
    )
      fail('Portal input observations support only a typed AppModuleId and Boolean app-module/annotation flags.');
  }
}

function validateOperationCreatedOn(value) {
  if (value.context.operationCreatedOn !== undefined) {
    const clock = value.context.operationCreatedOn,
      evidence = value.context.operationCreatedOnEvidence;
    if (
      typeof clock !== 'string' ||
      !/^(?!0000)\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?Z$/.test(clock) ||
      !Number.isFinite(Date.parse(clock)) ||
      new Date(Date.parse(clock)).toISOString().slice(0, 19) !== clock.slice(0, 19) ||
      typeof evidence !== 'string' ||
      !evidence.trim() ||
      evidence.length > 2048
    )
      fail(
        'Observed framework operationCreatedOn requires a valid canonical UTC timestamp and bounded source evidence.',
      );
  }
}

function isClrSymbolPath(file) {
  if (typeof file !== 'string' || path.isAbsolute(file) || !file.endsWith('.pdb')) return false;
  return !file
    .replaceAll('\\', '/')
    .split('/')
    .some((part) => !part || part === '.' || part === '..' || part.includes(':'));
}
function validateClrExecutionOptions(value) {
  if (value.defaultMode !== undefined && !['clr', 'placeholder'].includes(value.defaultMode))
    fail('CLR defaultMode must be clr or placeholder.');
  if (value.debug !== undefined && typeof value.debug !== 'boolean')
    fail('CLR debug must be an explicit Boolean opt-in.');
  if (
    value.symbols !== undefined &&
    (!Array.isArray(value.symbols) ||
      value.symbols.length > 100 ||
      value.symbols.some((file) => !isClrSymbolPath(file)))
  )
    fail('CLR symbols must be at most 100 confined relative PDB paths.');
}
export function validateClrDescriptor(value) {
  if (!value || typeof value !== 'object' || value.trust !== 'execute-local-assembly')
    fail('CLR execution requires an explicit trusted project assembly descriptor.');
  clrTimeout(value);
  validateClrExecutionOptions(value);
  validateClrRootPaths(value);
  validateClrAssemblyPaths(value);
  if (value.debug === true && !value.symbols?.includes(value.assembly.replace(/\.dll$/i, '.pdb')))
    fail('CLR debugging requires the original assembly matching PDB in symbols.');
  if (typeof value.typeName !== 'string' || !/^[_a-z][\w.+`]{0,249}$/i.test(value.typeName))
    fail('An exact original CLR typeName is required.');
  if (value.persistentHost !== undefined && typeof value.persistentHost !== 'boolean')
    fail('CLR persistentHost must be an explicit Boolean opt-in.');
  validateClrDependencies(value);
  validateClrContextIdentity(value);
  if (value.sdkCallerProfiles !== undefined) {
    if (
      !Array.isArray(value.sdkCallerProfiles) ||
      value.sdkCallerProfiles.length > 32 ||
      new Set(value.sdkCallerProfiles.map((profile) => canon(profile?.userId))).size !== value.sdkCallerProfiles.length
    )
      fail('SDK caller profiles require a bounded unique list of explicitly authorized identities.');
    for (const profile of value.sdkCallerProfiles) validateServiceProfile(profile);
  }
  validateClrContextOptions(value);
  validatePortalInputParameters(value);
  validateOperationCreatedOn(value);
  if (value.context.emptyFetchPagingCookie !== undefined)
    fail('Empty Fetch paging cookies must be derived from the executed query, not a CLR context override.');
  validateServiceProfile(value.serviceProfile);
  return value;
}
function pathParts(file) {
  const absolute = path.resolve(file),
    anchor = path.parse(absolute).root;
  let current = anchor;
  return absolute
    .slice(anchor.length)
    .split(path.sep)
    .filter(Boolean)
    .map((part) => (current = path.join(current, part)));
}
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
const CLR_FILE_LIMIT = 32 * 1024 * 1024;
async function readClrBytes(handle) {
  const chunks = [];
  let total = 0;
  for (;;) {
    const buffer = Buffer.allocUnsafe(Math.min(65536, CLR_FILE_LIMIT - total + 1));
    const { bytesRead } = await handle.read({ buffer, offset: 0, length: buffer.length, position: null });
    if (!bytesRead) break;
    total += bytesRead;
    if (total > CLR_FILE_LIMIT) fail('CLR dependency must be a regular DLL of at most 32 MiB.');
    chunks.push(buffer.subarray(0, bytesRead));
  }
  return Buffer.concat(chunks, total);
}
/** The bytes of an open file of `size` bytes, read into one buffer: every call of a plug-in reads its files again. */
function readClrBytesSync(fd, size) {
  // One byte more, so a file that grew since is noticed.
  const buffer = Buffer.allocUnsafe(size + 1);
  let total = 0;
  for (;;) {
    const bytesRead = syncFs.readSync(fd, buffer, total, buffer.length - total, null);
    if (!bytesRead) return buffer.subarray(0, total);
    total += bytesRead;
    if (total > size) fail('Trusted CLR bytes changed after preparation.', 'LocalPluginSourceChanged', 409);
  }
}
/** Canonical spelling may differ on Windows; link components other than system links remain forbidden. */
export async function canonicalClrDirectory(directory) {
  for (const part of pathParts(directory)) {
    const stat = await fs.lstat(part);
    if (systemLink(part, stat)) continue;
    if (stat.isSymbolicLink() || !stat.isDirectory()) refuseCacheLink(part);
  }
  return fs.realpath(directory);
}
/** Names the folder only: the local path stays out of responses. */
function refuseCacheLink(part) {
  fail(`CLR cache root cannot use a symlink: "${path.basename(part)}" is a link or no folder.`);
}
function refuseChangedDirectory() {
  fail('CLR cache directory or dependencies changed.', 'LocalPluginSourceChanged', 409);
}
function canonicalClrDirectorySync(directory, refuse = refuseChangedDirectory) {
  for (const part of pathParts(directory)) {
    const stat = syncFs.lstatSync(part);
    if (systemLink(part, stat)) continue;
    if (stat.isSymbolicLink() || !stat.isDirectory()) refuse(part);
  }
  return syncFs.realpathSync(directory);
}
/** Validate and read the opened object, rather than reopening a checked pathname. */
export async function readClrDependency(root, relative) {
  const realRoot = await fs.realpath(root),
    // A descriptor written on Windows separates folders with a backslash; its check accepts one on every system.
    candidate = path.resolve(realRoot, relative.replaceAll('\\', '/'));
  const rel = path.relative(realRoot, candidate);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))
    fail('CLR source escaped its declared root.');
  // The relative name only: the local path stays out of configuration responses.
  const handle = await fs
    .open(candidate, 'r')
    .catch((error) => fail(`CLR dependency ${relative} cannot be read (${error.code ?? 'error'}).`));
  try {
    const stat = await handle.stat({ bigint: true });
    let current = realRoot;
    for (const part of rel.split(path.sep)) {
      current = path.join(current, part);
      if ((await fs.lstat(current)).isSymbolicLink()) fail('CLR source symlinks are not executable dependencies.');
    }
    const named = await fs.lstat(candidate, { bigint: true });
    if (!stat.isFile() || stat.size > CLR_FILE_LIMIT || !sameFile(stat, named))
      fail('CLR dependency must be a regular DLL of at most 32 MiB.');
    const bytes = await readClrBytes(handle),
      actual = await fs.realpath(candidate);
    const after = await fs.lstat(candidate, { bigint: true }),
      actualRelative = path.relative(realRoot, actual);
    if (
      after.isSymbolicLink() ||
      !sameFile(stat, after) ||
      actualRelative === '..' ||
      actualRelative.startsWith('..' + path.sep) ||
      path.isAbsolute(actualRelative)
    )
      fail('CLR dependency changed during preparation.');
    return { path: actual, bytes };
  } finally {
    await handle.close();
  }
}
function readClrFileSync(file) {
  return withClrFileSync(file, (fd, stat) => readClrBytesSync(fd, Number(stat.size)));
}
function withClrFileSync(file, use) {
  const fd = syncFs.openSync(file, 'r');
  try {
    const stat = syncFs.fstatSync(fd, { bigint: true }),
      named = syncFs.lstatSync(file, { bigint: true });
    if (named.isSymbolicLink() || !stat.isFile() || stat.size > CLR_FILE_LIMIT || !sameFile(stat, named))
      fail('Trusted CLR bytes changed after preparation.', 'LocalPluginSourceChanged', 409);
    return use(fd, stat);
  } finally {
    syncFs.closeSync(fd);
  }
}
const FILE_STATE = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'];
const sameFileState = (a, b) => FILE_STATE.every((name) => a[name] === b[name]);
// The coarsest file time in use (FAT) is 2 s: a file written that shortly before it was read can change again with the
// same times.
const FILE_TIME_STEP_NS = 2_000_000_000n;
// A file system that reports no identity or change time cannot say that a file is unchanged.
const isSettledFile = (stat, readAtNs) =>
  stat.ino > 0n &&
  stat.ctimeNs > 0n &&
  [stat.mtimeNs, stat.ctimeNs].every((time) => time < readAtNs - FILE_TIME_STEP_NS);
// The digests read for one owner (a runtime's file list, a pooled session), by path, with the file's state at that time.
const clrDigests = new WeakMap();
/** A host start always reads the bytes for its new copy, seeding only the digest for later calls.
 * A running host checks the change time too, so a rewrite that restores the size and modification time is read again. */
function clrDigestSync(owner, file, needBytes = false) {
  if (!clrDigests.has(owner)) clrDigests.set(owner, new Map());
  const known = clrDigests.get(owner);
  return withClrFileSync(file, (fd, stat) => {
    const last = known.get(file);
    if (!needBytes && last && sameFileState(last.stat, stat)) return last;
    const readAtNs = BigInt(Date.now()) * 1_000_000n,
      bytes = readClrBytesSync(fd, Number(stat.size)),
      checked = { stat, sha256: sha(bytes) };
    known.delete(file);
    if (isSettledFile(stat, readAtNs) && sameFileState(stat, syncFs.fstatSync(fd, { bigint: true })))
      known.set(file, checked);
    return needBytes ? { bytes, sha256: checked.sha256 } : checked;
  });
}
// A snapshot whose host is not verified stopped is kept, and this note names it.
function snapshotKeptNote(directory) {
  return {
    code: 'PLUGIN_CLR_CLEANUP',
    message: 'CLR host not verified stopped; snapshot kept: ' + path.basename(directory),
  };
}
// The codes a removal fails with while another process still holds a file in the directory.
const HELD_FILE_CODES = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY']);
// Process absence may precede Windows releasing the owning worker's file handles: a removal a held file refuses is
// tried again until CLR_SNAPSHOT_RELEASE_GUARD_MS has passed. Snapshots are removed on the synchronous execution path.
function removeWhileReleased(remove) {
  const deadline = Date.now() + CLR_SNAPSHOT_RELEASE_GUARD_MS,
    signal = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      return remove();
    } catch (cause) {
      if (!HELD_FILE_CODES.has(cause.code) || Date.now() >= deadline) throw cause;
      Atomics.wait(signal, 0, 0, 25);
    }
  }
}
// Informational only: a removal refused continuously for this long is reported once as held by another process. It
// changes no result; the removal goes on until CLR_SNAPSHOT_RELEASE_GUARD_MS.
const CLR_RELEASE_HELD_NOTICE_MS = 2000;
// The same retry for a released runtime directory, without holding the event loop: other work runs between attempts.
// `remove` is one attempt and `now` the clock; `held` is called once when the refusals have lasted the notice interval.
async function removeReleasedDirectory(directory, { remove, now, held }) {
  const start = now(),
    deadline = start + CLR_SNAPSHOT_RELEASE_GUARD_MS;
  let firstRefusal = null;
  for (;;) {
    try {
      return await remove(directory);
    } catch (cause) {
      const at = now();
      if (!HELD_FILE_CODES.has(cause.code) || at >= deadline) throw cause;
      firstRefusal ??= at;
      if (held && at - firstRefusal >= CLR_RELEASE_HELD_NOTICE_MS) {
        held();
        held = null;
      }
      await delay(25);
    }
  }
}
// A diagnostic callback that throws is reported as a process warning, so a release never rejects because of it.
function reportSafely(diagnostic, note) {
  try {
    diagnostic(note);
  } catch (error) {
    process.emitWarning('A CLR release diagnostic callback failed: ' + (error?.message ?? error), 'PluginClrWarning');
  }
}
// The unsettled releases started for each owner (the runtime map a release was taken out of): its close awaits them.
const ownedReleases = new WeakMap();
/** Settles once every release started for `owner` (releaseClrRuntime's `owner`) has settled; never rejects. */
export function settleClrReleases(owner) {
  return Promise.all(ownedReleases.get(owner) ?? []).then(() => {});
}
const removeDirectoryOnce = (directory) => fs.rm(directory, { recursive: true, force: true });
// Released runtime directories whose removal is pending or failed, with the release that removes them. A shared preparer
// never returns a runtime on one of them, and a second release of one waits for the first.
const releasedDirectories = new Map();
function removeClrSnapshot(directory, files) {
  removeWhileReleased(() => {
    for (const file of files) {
      try {
        syncFs.unlinkSync(path.join(directory, file.name));
      } catch (cause) {
        if (cause.code !== 'ENOENT') throw cause;
      }
    }
    syncFs.rmdirSync(directory);
  });
  releaseClrDirectory(directory);
}
/** A trusted project descriptor names its original assembly on disk; its bytes are read and checked here. Registered
 * uploaded assembly bytes take the synchronous route instead (plugin-uploaded.mjs, buildClrRuntime). */
export async function prepareClrRuntime(descriptor, { compiler } = {}) {
  validateClrDescriptor(descriptor);
  requireClrPlatform();
  const assembly = await readClrDependency(descriptor.root, descriptor.assembly),
    sdk = await readClrDependency(descriptor.sdkRoot, descriptor.sdkAssembly),
    dependencies = await Promise.all(
      (descriptor.dependencies ?? []).map(async (relative) => ({
        ...(await readClrDependency(descriptor.root, relative)),
        anyVersion: true,
      })),
    );
  const symbols = await Promise.all(
    (descriptor.symbols ?? []).map((relative) => readClrDependency(descriptor.root, relative)),
  );
  // The sandbox supplies Microsoft.Crm.Sdk.Proxy with the SDK: a plug-in that does not ship it still binds the
  // Microsoft.Crm.Sdk.Messages request classes (WhoAmIRequest, AssignRequest) when the SDK folder carries it.
  const proxyName = 'Microsoft.Crm.Sdk.Proxy.dll';
  if (!dependencies.some((file) => path.basename(file.path).toLowerCase() === proxyName.toLowerCase())) {
    const proxy = await fs
      .access(path.join(descriptor.sdkRoot, proxyName))
      .then(() => readClrDependency(descriptor.sdkRoot, proxyName))
      .catch(() => null);
    if (proxy) dependencies.push(proxy);
  }
  await fs.mkdir(path.resolve(descriptor.cacheRoot), { recursive: true });
  await canonicalClrDirectory(descriptor.cacheRoot);
  return buildClrRuntime(descriptor, { assembly, sdk, dependencies, symbols }, { compiler });
}
/**
 * The preparer of one simulator (organization host and backend, custom API main operations): steps whose descriptors
 * name the same assembly files share one prepared runtime, so they run in one long-lived host as natively one sandbox
 * worker runs every step of an assembly. A descriptor opts out with persistentHost: false (a fresh host per execution).
 */
export function sharedClrRuntimePreparer() {
  const sharedRuntimes = new Map();
  return (descriptor, options) => prepareSharedClrRuntime(sharedRuntimes, descriptor, options);
}
const CLR_RUNTIME_FILE_FIELDS = ['root', 'assembly', 'dependencies', 'sdkRoot', 'sdkAssembly', 'cacheRoot'];
function clrRuntimeFilesKey(descriptor, { symbols = false } = {}) {
  return JSON.stringify(
    [...CLR_RUNTIME_FILE_FIELDS, ...(symbols ? ['symbols'] : [])].map((name) => descriptor?.[name] ?? null),
  );
}
async function prepareSharedClrRuntime(sharedRuntimes, descriptor, options) {
  const shared = { ...descriptor, persistentHost: descriptor.persistentHost ?? true };
  if (!shared.persistentHost) return prepareClrRuntime(shared, options);
  const key = clrRuntimeFilesKey(shared, { symbols: true });
  const base = sharedRuntimes.get(key);
  let current = false;
  try {
    current =
      Boolean(base) &&
      !releasedDirectories.has(base.directory) &&
      syncFs.existsSync(base.directory) &&
      base.files.every((file) => !file.sourcePath || sha(readClrFileSync(file.sourcePath)) === file.sha256);
  } catch {
    /* A changed or missing source prepares again. */
  }
  if (current)
    return {
      ...base,
      descriptor: validateClrDescriptor(shared),
      provenance: { ...base.provenance, typeName: shared.typeName },
    };
  const runtime = await prepareClrRuntime(shared, options);
  sharedRuntimes.set(key, runtime);
  return runtime;
}
// The command that starts a runtime's host: the one it was prepared with, else (a runtime assembled elsewhere) the
// installed toolchain's.
const hostLauncher = (runtime) =>
  runtime.launcher !== undefined ? runtime.launcher : (clrToolchain()?.launcher ?? null);
/** The toolchain that builds and starts the host. Windows defaults to .NET Framework. */
function requireClrPlatform() {
  const toolchain = clrToolchain();
  if (!toolchain)
    fail(
      `The selected CLR host needs the .NET ${DOTNET_MIN_MAJOR} SDK or later (https://dot.net). Check DOTNET_ROOT or PATH.`,
      'LocalPluginClrUnavailable',
      501,
    );
  return toolchain;
}
function validateClrSymbolFiles(descriptor, symbols) {
  const nameOf = (file) => file.name ?? path.basename(file.path);
  if (
    (descriptor.symbols ?? []).some((file) => !symbols.some((symbol) => nameOf(symbol) === path.win32.basename(file)))
  )
    fail('Declared CLR symbols were not supplied.');
  if (descriptor.debug === true) {
    const pdb = symbols.find(
      (file) => nameOf(file) === path.win32.basename(descriptor.assembly).replace(/\.dll$/i, '.pdb'),
    );
    if (pdb?.bytes.subarray(0, 4).toString() !== 'BSJB')
      fail('VS Code CLR debugging requires a portable PDB. Build with DebugType=portable.');
  }
}
/**
 * Writes each original (assembly, SDK, dependencies, symbols) into the new runtime directory: its runtime file entries. A
 * source keeps its real path, since every execution refuses a link in it: a NuGet folder is often moved by a link.
 */
function snapshotClrOriginals(directory, originals, nameOf) {
  return originals.map((original) => {
    const destination = path.join(directory, nameOf(original));
    syncFs.writeFileSync(destination, original.bytes, { flag: 'wx' });
    return {
      path: destination,
      ...(original.path ? { sourcePath: syncFs.realpathSync(original.path) } : {}),
      sha256: sha(original.bytes),
    };
  });
}
/**
 * The plug-in's dependencies without those the .NET toolchain supplies itself (macOS, Linux): its package assemblies and
 * the compatible .NET Framework ones. A plug-in's .NET Framework build of them does not work on modern .NET
 * (System.Security.Cryptography.ProtectedData only forwards to the framework's System.Security, which forwards back).
 */
function withoutToolchainAssemblies(dependencies, nameOf, inputs) {
  if (!inputs) return dependencies;
  const supplied = new Set(
    [...inputs.runtime.map((file) => path.basename(file)), ...CLR_COMPAT_ASSEMBLIES.map((name) => name + '.dll')].map(
      (name) => name.toLowerCase(),
    ),
  );
  return dependencies.filter((file) => !supplied.has(nameOf(file).toLowerCase()));
}
/**
 * .NET (macOS, Linux): copies the package assemblies the host binds (the WCF client of the SDK's fault types) beside it,
 * registered and verified against their NuGet source like every other runtime file, and marked as the toolchain's rather
 * than the plug-in's. The write is exclusive: a plug-in assembly of the same name is never replaced.
 */
function copyClrToolchainAssemblies(directory, inputs, files) {
  // A package assembly that a compatible assembly replaces (ProtectedData) is not copied.
  const replaced = new Set(CLR_COMPAT_ASSEMBLIES.map((name) => name.toLowerCase() + '.dll'));
  for (const file of inputs?.runtime ?? []) {
    if (replaced.has(path.basename(file).toLowerCase())) continue;
    const destination = path.join(directory, path.basename(file)),
      bytes = readClrFileSync(file);
    try {
      syncFs.writeFileSync(destination, bytes, { flag: 'wx' });
    } catch (error) {
      if (error.code === 'EEXIST') fail('CLR dependency filenames must be unique.');
      throw error;
    }
    files.push({ path: destination, sourcePath: syncFs.realpathSync(file), sha256: sha(bytes), toolchain: true });
  }
}
/**
 * The sandbox's culture data (clr-sandbox-cultures.json, recorded by a sandbox probe) beside the host, which applies it at
 * startup on either runtime (plugin-clr-host.cs SandboxCultures).
 */
function copyClrSandboxCultures(directory, files) {
  const destination = path.join(directory, 'paqvilo-sandbox-cultures.json'),
    bytes = readClrFileSync(sandboxCulturesSource);
  try {
    syncFs.writeFileSync(destination, bytes, { flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') fail('CLR dependency filenames must be unique.');
    throw error;
  }
  files.push({ path: destination, sourcePath: sandboxCulturesSource, sha256: sha(bytes), toolchain: true });
}
/**
 * .NET (macOS, Linux): compiles the compatible .NET Framework assemblies modern .NET lacks (clr-compat.mjs) beside the
 * host, registered by their bytes and marked as the toolchain's. A plug-in assembly of the same name is never replaced.
 * They are real builds whatever compiler a caller injects for the host, so they use the toolkit's compile cache.
 */
function buildClrCompat(directory, toolchain, inputs, files, { compileGuardMs }) {
  if (!inputs) return;
  const names = new Set(syncFs.readdirSync(directory).map((name) => name.toLowerCase()));
  if (CLR_COMPAT_ASSEMBLIES.some((name) => names.has(name.toLowerCase() + '.dll')))
    fail('CLR dependency filenames must be unique.');
  const built = buildClrCompatAssemblies(toolchain, inputs, {
    into: directory,
    run: runSync,
    timeout: compileGuardMs,
  });
  for (const file of built) files.push({ path: file.path, sha256: sha(readClrFileSync(file.path)), toolchain: true });
}
/** The identity of a runtime file, or null when the reader understands no managed assembly there. */
function clrFileIdentity(file) {
  try {
    return inspectAssembly(readClrFileSync(file.path));
  } catch {
    return null;
  }
}
/**
 * The assemblies of a runtime directory for its dependency manifest: the host and every DLL but the plug-in itself
 * (files[0]). The toolchain's have their versions, which place them above the shared framework's copies; a plug-in's
 * dependency has none, so the framework's own copy is bound before a .NET Framework build of it. The host loads the
 * plug-in by path; Dataverse loads it from bytes, so a lookup by its name (a BinaryFormatter type of the plug-in,
 * Assembly.Load) fails there as here (recorded by a sandbox probe).
 */
function clrManifestAssemblies(files, hostName) {
  const assemblies = [{ file: hostName, version: null }];
  for (const file of files.slice(1)) {
    const name = path.basename(file.path);
    if (!/\.dll$/i.test(name)) continue;
    // One without an identity is listed without a version, as the folder probe would load it.
    assemblies.push({ file: name, version: (file.toolchain && clrFileIdentity(file)?.version) || null });
  }
  return assemblies;
}
const SANDBOX_SDK = ['Microsoft.Xrm.Sdk', 'Microsoft.Xrm.Sdk.Workflow', 'Microsoft.Crm.Sdk.Proxy'];
// A package's own SDK assemblies are not used, and its System.Net.Http must not replace the one the HTTP check covers.
const HOST_ASSEMBLIES = new Set([...SANDBOX_SDK, 'System.Net.Http'].map((name) => name.toLowerCase()));
const anyVersionNames = (dependencies, nameOf) =>
  dependencies
    .filter((file) => file.anyVersion)
    .map((file) => path.parse(nameOf(file)).name)
    .filter((name) => !HOST_ASSEMBLIES.has(name.toLowerCase()));
/**
 * .NET Framework: writes the configuration file beside `executable`, which sends an older reference to an SDK assembly to
 * the one in the runtime directory (Learn: "Redirect assembly versions"). The host's objects have the types of these
 * assemblies, and a second copy of them would fit none of these objects. The redirect applies before .NET Framework looks
 * for another copy beside the referencing assembly or asks a handler of the plug-in.
 */
function writeSdkRedirects(executable, files) {
  const redirects = SANDBOX_SDK.flatMap((name) => {
    const file = files.find((entry) => path.basename(entry.path).toLowerCase() === `${name}.dll`.toLowerCase());
    const { version, publicKeyToken } = (file && clrFileIdentity(file)) ?? {};
    // Without a strong name .NET Framework ignores the version.
    if (!publicKeyToken) return [];
    return [
      `<dependentAssembly><assemblyIdentity name="${name}" publicKeyToken="${publicKeyToken}" culture="neutral" />` +
        `<bindingRedirect oldVersion="0.0.0.0-${version}" newVersion="${version}" /></dependentAssembly>`,
    ];
  });
  const config = executable + '.config';
  syncFs.writeFileSync(
    config,
    `<configuration><runtime><assemblyBinding xmlns="urn:schemas-microsoft-com:asm.v1">${redirects.join('')}</assemblyBinding></runtime></configuration>\n`,
    { flag: 'wx' },
  );
  return config;
}
/**
 * Removes a folder of this process. One that another process still reads (an antivirus or indexer scan) stays, and the
 * first start after this process ended removes it (clr-cache-owner.mjs): it changes no result.
 */
function discardClrDirectory(directory) {
  try {
    syncFs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
    releaseClrDirectory(directory);
  } catch {
    /* The caller's own result or failure stays the reported one. */
  }
}
/**
 * Runs `compile(names, cwd)` in a private folder of the cache with copies of `files`, whose bare names it gets. The .NET
 * Framework compiler splits the value of /reference at a comma or a semicolon and reads `name=` as an alias, and quotes
 * do not change that: a bare name keeps the project path out of it. The folder holds nothing else, because the compiler
 * looks for the framework's own references in its working folder first.
 */
function inCompileFolder(cacheParent, files, compile) {
  const cwd = makeClrDirectory(cacheParent, 'clr-run-');
  try {
    const names = files.map((file) => path.basename(file));
    for (const [index, file] of files.entries()) syncFs.copyFileSync(file, path.join(cwd, names[index]));
    return compile(names, cwd);
  } finally {
    discardClrDirectory(cwd);
  }
}
/** The host compiler run for `defines` into `folder`: the SDK's csc under .NET, else the .NET Framework compiler. */
function clrHostCompiler({
  toolchain,
  inputs,
  compilerFile,
  run,
  timeout,
  sourceFile,
  sdkFile,
  hostName,
  workflow,
  cacheParent,
}) {
  if (inputs)
    return (defines, folder) =>
      dotnetCompile({ ...toolchain, dotnet: compilerFile }, inputs, {
        out: path.join(folder, hostName),
        target: 'exe',
        sources: [sourceFile],
        references: [sdkFile, ...workflow],
        defines: ['PAQVILO_CORECLR', ...defines],
        run,
        timeout,
      });
  return (defines, folder) =>
    inCompileFolder(cacheParent, [sourceFile, sdkFile, ...workflow], ([source, ...references], cwd) =>
      run(
        compilerFile,
        [
          '/nologo',
          '/target:exe',
          ...defines.map((name) => '/define:' + name),
          '/out:' + path.join(folder, hostName),
          ...references.map((name) => '/reference:' + name),
          ...(workflow.length ? ['/reference:System.Activities.dll', '/reference:System.Xaml.dll'] : []),
          '/reference:System.Web.Extensions.dll',
          '/reference:System.Runtime.Serialization.dll',
          '/reference:System.ServiceModel.dll',
          source,
        ],
        { shell: false, windowsHide: true, encoding: 'utf8', maxBuffer: 256 * 1024, timeout, cwd },
      ),
    );
}
/** The compile-cache key of a host: the compiler, its references, the host source, the SDK bytes and its services. */
function clrHostCacheKey({ toolchain, inputs, compilerFile, source, sdkSha256, services }) {
  return compileCacheKey(
    inputs
      ? [
          'clr-plugin-host-dotnet/1',
          compilerIdentity(inputs.csc),
          toolchain.sdkVersion,
          ...inputs.compile,
          sha(source),
          sdkSha256,
          services.join(','),
        ]
      : ['clr-plugin-host/1', compilerIdentity(compilerFile), sha(source), sdkSha256, services.join(',')],
  );
}
/**
 * The cached build of a host: IPluginExecutionContext7 when the installed SDK declares it (current online contract),
 * else the Context4 class. Returns the context interface version.
 */
function buildClrHostVersion(compile, services, { compilerFile, compileGuardMs, hostName }) {
  return (folder) => {
    let version = 7,
      build = compile(['PAQVILO_CONTEXT7', ...services], folder);
    if (!build.error && build.status !== 0 && /IPluginExecutionContext7/.test(String(build.stdout))) {
      version = 4;
      build = compile(services, folder);
    }
    if (build.error || build.status !== 0) {
      const { message, cause } = clrCompileFailure(build, compilerFile, compileGuardMs, path.join(folder, hostName));
      throw Object.assign(new DataError(message, 501, 'LocalPluginClrBuild'), { cause });
    }
    return version;
  };
}
// A hang guard, not a deadline: the compiler runs synchronously, so a compiler that never exits is stopped after this long.
const CLR_COMPILE_GUARD_MS = 600_000;
/**
 * Snapshots already-read bytes into a new owned directory under descriptor.cacheRoot and compiles the host there. Each file is
 * { bytes, path } (read from disk: path is re-verified on every execution) or { bytes, name } (registered content the
 * caller holds). A dependency with `exactVersion` serves only references to its own version, one with `anyVersion` (a file
 * of the plug-in's package) every reference to its name, as recorded. Synchronous, so the plug-in pipeline can prepare a
 * registered uploaded assembly when its step first runs.
 */
export function buildClrRuntime(descriptor, { assembly, sdk, dependencies = [], symbols = [] }, options = {}) {
  validateClrDescriptor(descriptor);
  const toolchain = requireClrPlatform();
  syncFs.mkdirSync(path.resolve(descriptor.cacheRoot), { recursive: true });
  // No link components; the native spelling is the canonical one (as prepareClrRuntime's fs.realpath gives it).
  canonicalClrDirectorySync(descriptor.cacheRoot, refuseCacheLink);
  const cacheParent = syncFs.realpathSync.native(descriptor.cacheRoot);
  const {
    compiler,
    kind = 'original-clr-assembly',
    securityModel,
    compileGuardMs = CLR_COMPILE_GUARD_MS,
    run = runSync,
    // The host executable depends only on its source, the SDK it binds and the compiler: one build serves every
    // snapshot of them (compile-cache.mjs). An injected compiler run is used as given unless it names a cache folder.
    compileCache = run === runSync ? undefined : false,
  } = options;
  const nameOf = (file) => file.name ?? path.basename(file.path);
  const sdkTypes = declaredTypes(sdk.bytes);
  requireHostContext(sdkTypes, nameOf(sdk));
  validateClrSymbolFiles(descriptor, symbols);
  const names = [assembly, sdk, ...dependencies, ...symbols].map((f) => nameOf(f).toLowerCase());
  if (new Set(names).size !== names.length) fail('CLR dependency filenames must be unique.');
  // An injected compiler or run replaces the host compilation only; the .NET build inputs are always resolved.
  const dotnet = toolchain.kind === 'dotnet',
    inputs = dotnet ? dotnetBuildInputs(toolchain) : null,
    workflow = options.workflow ? workflowAssemblies() : [],
    reserved = new Set(workflow.map((file) => path.basename(file).toLowerCase())),
    originals = [
      assembly,
      sdk,
      ...withoutToolchainAssemblies(dependencies, nameOf, inputs).filter(
        (file) => !reserved.has(nameOf(file).toLowerCase()),
      ),
      ...symbols,
    ];
  const source = readClrFileSync(hostSource),
    signature = sha(Buffer.concat([source, ...originals.map((f) => f.bytes)]));
  const directory = makeRuntimeDirectory(cacheParent, `clr-${signature.slice(0, 32)}-`);
  try {
    const files = snapshotClrOriginals(directory, originals, nameOf);
    const executable = path.join(directory, 'paqvilo-plugin-host.exe'),
      sourceFile = path.join(directory, 'paqvilo-plugin-host.cs');
    if (!dotnet && descriptor.persistentHost !== true) requireStartablePath(executable);
    syncFs.writeFileSync(sourceFile, source, { flag: 'wx' });
    const hostName = path.basename(executable),
      compilerFile = compiler ?? toolchain.compiler;
    copyClrToolchainAssemblies(directory, inputs, files);
    const workflowFiles = [];
    copyClrToolchainAssemblies(directory, { runtime: workflow }, workflowFiles);
    files.push(...workflowFiles);
    copyClrSandboxCultures(directory, files);
    buildClrCompat(directory, toolchain, inputs, files, { compileGuardMs });
    const compile = clrHostCompiler({
      toolchain,
      inputs,
      compilerFile,
      run,
      timeout: compileGuardMs,
      sourceFile,
      sdkFile: files[1].path,
      workflow: workflowFiles.map((file) => file.path),
      hostName,
      cacheParent,
    });
    // The ILogger, IFeatureControlService(2) and IManagedIdentityService classes compile when the SDK declares them.
    const services = clrServiceDefines(sdkTypes);
    if (workflow.length) services.push('PAQVILO_WORKFLOW');
    const { meta: contextInterfaceVersion } = compileCached({
      ...(compileCache === undefined ? {} : { root: compileCache }),
      key: clrHostCacheKey({
        toolchain,
        inputs,
        compilerFile,
        source,
        sdkSha256: files[1].sha256,
        services: [...services, ...workflowFiles.map((file) => file.sha256)],
      }),
      files: [hostName],
      into: directory,
      build: buildClrHostVersion(compile, services, { compilerFile, compileGuardMs, hostName }),
    });
    // dotnet starts the host with .NET 10 or any later runtime, binding the assemblies its manifest lists.
    const config = dotnet ? writeDotnetRuntimeConfig(executable) : writeSdkRedirects(executable, files);
    files.push({ path: config, sha256: sha(readClrFileSync(config)), toolchain: true });
    if (dotnet) {
      const manifest = writeDotnetDependencyManifest(executable, clrManifestAssemblies(files, hostName));
      files.push({ path: manifest, sha256: sha(readClrFileSync(manifest)), toolchain: true });
    }
    // The compiled host is always the last runtime file.
    files.push({ path: executable, sha256: sha(readClrFileSync(executable)) });
    const allowed = new Set([...files.map((f) => path.basename(f.path)), path.basename(sourceFile)]);
    if (syncFs.readdirSync(directory).some((name) => !allowed.has(name)))
      fail('CLR cache has unregistered sidecar dependencies.');
    return {
      descriptor,
      executable,
      // The command that starts the executable (dotnet), or null when it runs on its own.
      launcher: toolchain.launcher,
      assembly: files[0].path,
      files,
      directory,
      allowedFiles: [...allowed],
      // The dependencies of which a reference binds the exact version only, and those it binds in any version
      // (plugin-clr-host.cs ResolveSupplied).
      exactAssemblies: dependencies.filter((file) => file.exactVersion).map((file) => path.parse(nameOf(file)).name),
      anyVersionAssemblies: anyVersionNames(dependencies, nameOf),
      provenance: {
        kind,
        typeName: descriptor.typeName,
        assemblySha256: files[0].sha256,
        sdkSha256: files[1].sha256,
        hostSourceSha256: sha(source),
        contextInterfaceVersion,
        trusted: true,
        securityModel:
          securityModel ?? 'Explicit project backend profile; native process is trusted code, not a security sandbox',
      },
    };
  } catch (cause) {
    // This newly created directory belongs only to this preparation attempt.
    // Preserve the original preparation failure if Windows delays handle release.
    const relative = path.relative(cacheParent, directory);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) discardClrDirectory(directory);
    throw cause;
  }
}
/**
 * A fresh host runs from the runtime folder (a pooled one from a copy with a shorter path). .NET Framework ends a program
 * without a word when the path of its configuration file reaches the Windows limit, so the length is reported here.
 */
function requireStartablePath(executable) {
  if (`${executable}.config`.length < 260) return;
  fail(
    `The CLR host cannot start: its path is ${executable.length} characters long. Use a shorter project or cache path.`,
  );
}
/** A new runtime directory; a cache path too long for one is reported by its length. */
function makeRuntimeDirectory(cacheParent, prefix) {
  try {
    return makeClrDirectory(cacheParent, prefix);
  } catch (error) {
    // The cache folder exists, so a missing path (ENOENT) is Windows' other answer to a name that is too long.
    if (error.syscall !== 'mkdtemp' || !['ENAMETOOLONG', 'ENOENT'].includes(error.code)) throw error;
    fail(
      `The CLR runtime folder cannot be created: its path is ${error.path.length} characters long. Use a shorter project or cache path.`,
    );
  }
}
// A compiler the guard stopped names itself and the option; every other failure reports the compiler's own output, and
// csc's CS1619 (it cannot create a temporary file near the Windows path limit) and CS2021 (a file name past it) also name
// the output path's length.
function clrCompileFailure(build, compilerFile, compileGuardMs, executable) {
  const { text, cause } = buildFailure(build, compilerFile),
    output = text.slice(0, 4000),
    failed = (reason) => ({ message: `CLR host compilation failed: ${reason}`, cause });
  if (build.error?.code === 'ETIMEDOUT')
    return failed(
      `the compiler ${path.basename(compilerFile)} did not exit within the ${compileGuardMs} ms guard (compileGuardMs option).`,
    );
  if (!/CS(?:1619|2021)/.test(output)) return failed(output);
  return failed(
    `${output.trimEnd()} The runtime cache path is ${executable.length} characters long; the C# compiler fails near the Windows 260-character path limit. Use a shorter project or cache path.`,
  );
}
const CLR_SERVICE_TYPES = [
  ['PAQVILO_LOGGER', 'Microsoft.Xrm.Sdk.PluginTelemetry.ILogger'],
  ['PAQVILO_FEATURE', 'Microsoft.Xrm.Sdk.IFeatureControlService'],
  ['PAQVILO_FEATURE2', 'Microsoft.Xrm.Sdk.IFeatureControlService2'],
  ['PAQVILO_IDENTITY', 'Microsoft.Xrm.Sdk.IManagedIdentityService'],
];
const PLUGIN_INTERFACE = 'Microsoft.Xrm.Sdk.IPlugin';
// The host always implements it, as buildClrHostVersion's fallback.
const OLDEST_CONTEXT = 'Microsoft.Xrm.Sdk.IPluginExecutionContext4';
/** The type names an SDK declares, or null when it is not a readable image: the host build reports that. */
function declaredTypes(sdkBytes) {
  try {
    return new Set(inspectAssembly(sdkBytes).types.map((type) => type.fullName));
  } catch {
    return null;
  }
}
/** Refuses an SDK that is older than the plug-in context the host always implements. */
function requireHostContext(sdkTypes, sdkName) {
  if (sdkTypes?.has(PLUGIN_INTERFACE) && !sdkTypes.has(OLDEST_CONTEXT))
    fail(
      `${sdkName} is too old for the plug-in host: it declares no IPluginExecutionContext4. Restore Microsoft.CrmSdk.CoreAssemblies 9.0.2.49 or later, or name its ${sdkName} in PAQVILO_XRM_SDK (sdkRoot in a descriptor).`,
      'LocalPluginClrBuild',
      501,
    );
}
const clrServiceDefines = (sdkTypes) =>
  CLR_SERVICE_TYPES.filter(([, name]) => sdkTypes?.has(name)).map(([define]) => define);
export function pluginRuntimeDescriptors(packs = []) {
  let collected;
  try {
    collected = collectPackExport(packs, 'pluginRuntimes');
  } catch (error) {
    fail(error.message);
  }
  const descriptors = new Map([...collected].map(([key, { value }]) => [key, value]));
  const groups = new Map();
  for (const entry of descriptors) {
    const key = clrRuntimeFilesKey(entry[1]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  for (const entries of groups.values())
    for (const [key, value] of sharedDebugging(entries)) descriptors.set(key, value);
  return descriptors;
}
/**
 * The descriptors of the steps of one assembly that change because one of them declares symbols. One step's symbol
 * declaration must not split the shared assembly/static state of its other steps, and a breakpoint of one step holds
 * every step in their host: the deadline of another one must not end the debugged process.
 */
function sharedDebugging(entries) {
  const symbols = [
    ...new Set(entries.flatMap(([, value]) => (Array.isArray(value?.symbols) ? value.symbols : []))),
  ].sort((left, right) => left.localeCompare(right));
  if (!symbols.length) return [];
  const sharesHost = (value) => value?.persistentHost !== false;
  const debugged = entries.some(([, value]) => value?.debug === true && sharesHost(value));
  return entries
    .filter(([, value]) => value && (value.symbols === undefined || Array.isArray(value.symbols)))
    .map(([key, value]) => [
      key,
      { ...value, symbols, ...(debugged && sharesHost(value) ? { debuggedHost: true } : {}) },
    ]);
}
const typed = (type, value) => ({ $type: type, value });
// The stored row of a mapping whose primary key is `id` (case- and brace-insensitive), through the store's row index.
const storedRowById = (store, mapping, id, partitionId) => {
  const rows = store.tableRows(mapping.logicalName, { readOnly: true });
  return rows[store.rowIndex(mapping, rows, canon(id), { partitionId })];
};
/* NOSONAR */ export function recordToSdkEntity(store, entity, row, columns) {
  if (columns === undefined) columns = { allColumns: true };
  const mapping = store.resolveMapping(entity),
    attributes = {},
    formattedValues = {};
  let platform;
  const platformField = (name) => {
    platform ??= store.platformFields?.(mapping.logicalName) ?? {};
    return platform[name];
  };
  const reference = (logicalName, id, suppliedName, partitionId, key) => {
    let target;
    try {
      target = store.resolveMapping(logicalName);
    } catch (error) {
      if (error.code !== 'UnknownEntity') throw error;
    }
    const primaryName =
        target &&
        (target.nameColumn ??
          target.primaryNameColumn ??
          Object.entries(target.fields ?? target.fieldMetadata ?? {}).find(
            ([, definition]) => definition.isPrimaryName,
          )?.[0]),
      record = primaryName ? storedRowById(store, target, id, partitionId) : null,
      name = suppliedName ?? record?.[primaryName] ?? null;
    // A message Target's references carry no resolved names (native Create/Update Targets: Name null), unless the
    // Target also carries the lookup's yominame (Assign's ownerid and owneridyominame); retrieved rows and images name them.
    const namedTarget = key != null && Object.hasOwn(row ?? {}, key + 'yominame') && row[key + 'yominame'] != null;
    return { $type: 'EntityReference', logicalName, id, name: columns.target && !namedTarget ? null : name };
  };
  for (const [key, value] of Object.entries(row ?? {})) {
    if (isPrivateRowColumn(key)) continue;
    if (!columns.allColumns && !(columns.columns ?? []).includes(key)) continue;
    // Native plug-in entities carry the row version only as Entity.RowVersion: all-column and Target/image projections
    // omit the versionnumber attribute; an explicit ColumnSet that names it keeps it.
    if (key === 'versionnumber' && (columns.allColumns || columns.target || columns.image)) continue;
    // An image omits a column the table marks unreadable (native mergeAccount images: no isprivate; Targets keep it).
    if (
      columns.image &&
      (standardFieldDefinition(store, mapping.logicalName, key) ?? store.fieldDefinition(mapping.logicalName, key))
        ?.validForRead === false
    )
      continue;
    if (value == null) {
      attributes[key] = null;
      continue;
    }
    // Platform columns a Solution export omits (createdon, transactioncurrencyid, exchangerate, <money>_base)
    // are typed from the organization's attribute metadata.
    let field = store.fieldDefinition(mapping.logicalName, key);
    if (field == null) field = platformField(key);
    field ??= {};
    const type = String(field.dataverseType ?? field.type ?? '').toLowerCase();
    if (value && typeof value === 'object' && value.id && value.logical_name)
      attributes[key] = reference(value.logical_name, value.id, value.name, value.partitionid ?? row[`${key}pid`], key);
    else if (
      Array.isArray(value) &&
      (type === 'partylist' || (type === '' && value.length > 0 && value.every((item) => item?.partyid)))
    )
      // A party list in a Target is an Entity[] of activityparty entities (hosted F2 basic form Create Target).
      attributes[key] = {
        $type: 'SdkArray',
        elementType: 'Entity',
        values: value.map((party) =>
          recordToSdkEntity(store, 'activityparty', party, { allColumns: true, target: true }),
        ),
      };
    else if (['lookup', 'customer', 'owner'].includes(type) && typeof value === 'string') {
      // A thin mapping field ({ dataverseType } only, a standard table's stand-in) takes its targets from the
      // organization's attribute metadata (account masterid: account, native mergeAccount read-back).
      let targets = field.targets;
      if (targets == null) targets = platformField(key)?.targets;
      if (targets === undefined && type === 'lookup') {
        const relationships = Object.values(mapping.relationships ?? {}).filter(
          (relationship) => relationship?.many === false && canon(relationship.from) === canon(key),
        );
        const declared = [];
        for (const relationship of relationships) {
          let related;
          try {
            related = store.resolveMapping(relationship.entity);
          } catch (error) {
            if (error.code !== 'UnknownEntity') throw error;
          }
          if (!related || canon(relationship.to) !== canon(related.idColumn)) {
            declared.push(null);
            break;
          }
          declared.push(related.logicalName);
        }
        targets = declared.includes(null) ? [] : [...new Set(declared)];
      }
      // A polymorphic lookup (customer, owner, regarding) stored as a bare GUID names its table in the row's type
      // column (<column>type, as owneridtype); without one the target stays ambiguous (never guessed from row presence).
      const companion = row[key + 'type'];
      if (uuid.test(value) && typeof companion === 'string' && !(Array.isArray(targets) && targets.length === 1)) {
        let known = null;
        try {
          known = store.resolveMapping(companion);
        } catch (error) {
          if (error.code !== 'UnknownEntity') throw error;
        }
        if (known && (!targets?.length || targets.includes(known.logicalName))) targets = [known.logicalName];
      }
      if (
        !uuid.test(value) ||
        !Array.isArray(targets) ||
        targets.length !== 1 ||
        typeof targets[0] !== 'string' ||
        !/^[a-z]\w*$/i.test(targets[0])
      )
        fail('SDK lookup GUID requires one exact source-declared target table.', 'LocalPluginSdkUnsupported', 501);
      attributes[key] = reference(targets[0], canon(value), undefined, row[`${key}pid`], key);
    } else if (['money', 'decimal'].includes(type)) {
      let text = String(value?.value ?? value);
      // A stored decimal (an image row, or a value only the platform writes) carries its storage scale: ten
      // places, or the column's precision when larger (native images: 1.5000000000; exchangerate 1.000000000000).
      const scale = Math.max(10, Number.isInteger(field.precision) ? field.precision : 0),
        match = /^-?\d+(?:\.(\d*))?$/.exec(text);
      if (type === 'decimal' && (columns.image || field.validForCreate === false) && match)
        text = (match[1] === undefined ? text + '.' : text) + '0'.repeat(Math.max(0, scale - (match[1] ?? '').length));
      attributes[key] = typed(type === 'money' ? 'Money' : 'Decimal', text);
    } else if (type === 'bigint') attributes[key] = typed('Int64', String(value?.value ?? value));
    else if (['double', 'float'].includes(type)) {
      const raw = isExactNumeric(value) ? value.value : value;
      let number = Number.NaN;
      if (typeof raw === 'number') number = raw;
      else if (typeof raw === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw))
        number = Number(raw);
      if (!Number.isFinite(number))
        fail('SDK Double requires a finite numeric source value.', 'LocalPluginSdkUnsupported', 501);
      attributes[key] = typed('Double', String(number));
    } else if (['choice', 'picklist', 'state', 'status', 'optionset'].includes(type)) {
      const option = value?.value ?? value;
      attributes[key] = typed('OptionSetValue', option);
      const label = value?.label ?? field.options?.find((entry) => Number(entry.value) === Number(option))?.label;
      if (typeof label === 'string') formattedValues[key] = label;
    } else if (type === 'multiselectpicklist') {
      const parsed =
        typeof value === 'string' && /^\s*\[/.test(value)
          ? (() => {
              try {
                return JSON.parse(value).map((item) =>
                  item && typeof item === 'object' ? (item.Value ?? item.value) : item,
                );
              } catch {
                return null;
              }
            })()
          : value;
      let values = null;
      if (Array.isArray(parsed)) values = parsed;
      else if (typeof parsed === 'string') values = parsed.split(',').filter((part) => part.trim() !== '');
      if (!values) fail('SDK choices require stored option values.', 'LocalPluginSdkUnsupported', 501);
      attributes[key] = {
        $type: 'OptionSetValueCollection',
        values: values.map((item) => {
          const raw = item?.value ?? item;
          let number = Number.NaN;
          if (typeof raw === 'number') number = raw;
          else if (typeof raw === 'string' && /^[+-]?\d+$/.test(raw.trim())) number = Number(raw.trim());
          if (!Number.isInteger(number) || number < -2147483648 || number > 2147483647)
            fail('SDK choices require Int32 option values.', 'LocalPluginSdkUnsupported', 501);
          return typed('OptionSetValue', number);
        }),
      };
    } else if (['datetime', 'date'].includes(type))
      // DateOnly and TimeZoneIndependent values carry no time zone: their SDK DateTime kind is Unspecified. Only the
      // Create/CreateMultiple PreValidation Target (columns.submitted) keeps a TimeZoneIndependent value as sent.
      attributes[key] = typed(
        'DateTime',
        typeof value === 'string' &&
          (dateTimeBehavior(field) === 'dateonly' ||
            (dateTimeBehavior(field) === 'timezoneindependent' && !columns.submitted))
          ? value.replace(/(?:Z|[+-]\d{2}:\d{2})$/i, '')
          : value,
      );
    // A Target shows an uploaded file by its id (recorded 2026-12-24, two runs).
    else if (type === 'uniqueidentifier' || key === mapping.idColumn || (type === 'file' && columns.target))
      attributes[key] = typed('Guid', value);
    else attributes[key] = cloneStateData(value);
    if (attributes[key]?.$type === 'EntityReference' && typeof attributes[key].name === 'string')
      formattedValues[key] = attributes[key].name;
  }
  // An image carries the phonetic-name companion of a lookup whose metadata declares one
  // (native images: createdbyyominame, owneridyominame), valued from the referenced row.
  // A lookup without a name companion (owninguser, owningteam) is unnamed in an image.
  if (columns.image)
    for (const [key, value] of Object.entries(attributes)) {
      const companion = `${key}yominame`,
        declared = (name) => store.fieldDefinition(mapping.logicalName, name) ?? platformField(name);
      if (value?.$type !== 'EntityReference') continue;
      if (store.platformFields && !declared(`${key}name`)) {
        value.name = null;
        delete formattedValues[key];
      }
      if (Object.hasOwn(attributes, companion) || !declared(companion)) continue;
      if (!columns.allColumns && !(columns.columns ?? []).includes(companion)) continue;
      let related;
      try {
        related = store.resolveMapping(value.logicalName);
      } catch (error) {
        if (error.code !== 'UnknownEntity') throw error;
      }
      const source = related && storedRowById(store, related, value.id, row?.[`${key}pid`]);
      const yomi = source?.yomifullname ?? value.name;
      if (yomi != null) attributes[companion] = yomi;
    }
  const id = row?.[mapping.idColumn] ?? '00000000-0000-0000-0000-000000000000',
    versionColumn = mapping.sdkRowVersionColumn;
  const sourceVersion = versionColumn && storedRowById(store, mapping, id, row?.partitionid)?.[versionColumn];
  const rowVersion = sourceVersion == null ? null : String(sourceVersion?.value ?? sourceVersion);
  if (rowVersion !== null && !/^\d+$/.test(rowVersion))
    fail('Source SDK RowVersion column requires an unsigned integral value.', 'LocalPluginSdkUnsupported', 501);
  return {
    $type: 'Entity',
    logicalName: mapping.logicalName,
    id,
    attributes,
    ...(versionColumn ? { rowVersion } : {}),
    // A message Target carries formatted values only once PostOperation runs (native PreValidation/PreOperation: none).
    ...(Object.keys(formattedValues).length && !(columns.target && !columns.postOperation) ? { formattedValues } : {}),
  };
}
export function recordToSdkReadEntity(store, entity, row, columns) {
  // A Web API projection names a lookup _<column>_value; the SDK attribute is the column itself.
  const physical = (name) => /^_(.+)_value$/.exec(name)?.[1] ?? name;
  const present = Object.fromEntries(
    Object.entries(row ?? {})
      .filter(([, value]) => value != null)
      .map(([name, value]) => [physical(name), value]),
  );
  if (Array.isArray(columns?.columns)) columns = { ...columns, columns: columns.columns.map(physical) };
  // Image-only facts (storage-scale decimals, phonetic companions) are not applied: the corpus proves them for
  // pre/post images, not for SDK Retrieve results.
  const result = recordToSdkEntity(store, entity, present, sdkReadColumns(store, entity, columns));
  // A retrieved Dataverse row reports its stored row version as Entity.RowVersion (native Retrieve/RetrieveMultiple).
  if (result.rowVersion == null && store.platformFields) {
    const mapping = store.resolveMapping(entity),
      stored = storedRowById(store, mapping, result.id, row?.partitionid)?.versionnumber;
    const version = stored == null ? null : String(stored?.value ?? stored);
    if (version !== null && /^\d+$/.test(version)) result.rowVersion = version;
  }
  return result;
}
function sdkQueryName(value) {
  if (typeof value !== 'string' || !/^[a-z]\w*$/i.test(value))
    fail('Unsupported SDK query column.', 'LocalPluginSdkUnsupported', 501);
  return value;
}

function sdkQueryLiteral(value) {
  value = sdkValueToRecord(value);
  if (value === null) return 'null';
  if (isExactNumeric(value)) return value.value;
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (typeof value === 'string') return "'" + value.replaceAll("'", "''") + "'";
  fail('Unsupported SDK query value.', 'LocalPluginSdkUnsupported', 501);
}

function simpleSdkCondition(c, attribute, values) {
  const ops = { Equal: 'eq', NotEqual: 'ne', GreaterThan: 'gt', GreaterEqual: 'ge', LessThan: 'lt', LessEqual: 'le' };
  if (ops[c.operatorName] && values.length === 1)
    return `${attribute} ${ops[c.operatorName]} ${c.compareColumns ? sdkQueryName(values[0]) : sdkQueryLiteral(values[0])}`;
  return setSdkCondition(c, attribute, values);
}

function setSdkCondition(c, attribute, values) {
  if (['Null', 'NotNull'].includes(c.operatorName) && !values.length)
    return `${attribute} ${c.operatorName === 'Null' ? 'eq' : 'ne'} null`;
  if (['In', 'NotIn'].includes(c.operatorName) && values.length)
    return (
      '(' +
      values
        .map((v) => `${attribute} ${c.operatorName === 'In' ? 'eq' : 'ne'} ${sdkQueryLiteral(v)}`)
        .join(c.operatorName === 'In' ? ' or ' : ' and ') +
      ')'
    );
  return undefined;
}

function supportedLikePattern(inner) {
  return !['%', '_', '['].some((character) => inner.replace(/\[\[\]|\[%\]|\[_\]/g, '').includes(character));
}

function likePredicate(leading, trailing, attribute, decoded) {
  if (leading && trailing) return `contains(${attribute},${sdkQueryLiteral(decoded)})`;
  if (leading) return `endswith(${attribute},${sdkQueryLiteral(decoded)})`;
  if (trailing) return `startswith(${attribute},${sdkQueryLiteral(decoded)})`;
  return `${attribute} eq ${sdkQueryLiteral(decoded)}`;
}

function likeSdkCondition(c, attribute, values) {
  if (['Like', 'NotLike'].includes(c.operatorName) && values.length === 1 && typeof values[0] === 'string') {
    const value = values[0];
    const leading = value.startsWith('%'),
      trailing = value.endsWith('%');
    const inner = value.slice(leading ? 1 : 0, trailing ? -1 : value.length);
    const decoded = inner.replace(/\[\[\]|\[%\]|\[_\]/g, (match) => ({ '[[]': '[', '[%]': '%', '[_]': '_' })[match]);
    if (supportedLikePattern(inner)) {
      const predicate = likePredicate(leading, trailing, attribute, decoded);
      return c.operatorName === 'NotLike' ? `not (${predicate})` : predicate;
    }
  }
  return undefined;
}

function functionSdkCondition(c, attribute, values) {
  const fn = CRM_FUNCTIONS[c.operatorName];
  if (!fn) return undefined;
  const parameters = [`PropertyName=${sdkQueryLiteral(attribute)}`];
  if (fn.values === 'list') parameters.push(`PropertyValues=[${values.map(sdkQueryLiteral).join(',')}]`);
  else if (fn.values === 'pair' && values.length === 2)
    parameters.push(`PropertyValue1=${sdkQueryLiteral(values[0])}`, `PropertyValue2=${sdkQueryLiteral(values[1])}`);
  else if (fn.values === 'one' && values.length === 1) parameters.push(`PropertyValue=${sdkQueryLiteral(values[0])}`);
  else if (fn.values !== 'none' || values.length)
    fail('Unsupported SDK condition values.', 'LocalPluginSdkUnsupported', 501);
  return `Microsoft.Dynamics.CRM.${c.operatorName}(${parameters.join(',')})`;
}

function sdkCondition(c) {
  if (c.entityName) fail('SDK alias conditions require a configured mock.', 'LocalPluginSdkUnsupported', 501);
  const attribute = sdkQueryName(c.attributeName),
    values = c.values ?? [];
  const simple = simpleSdkCondition(c, attribute, values);
  if (simple !== undefined) return simple;
  if (
    ['BeginsWith', 'DoesNotBeginWith', 'EndsWith', 'DoesNotEndWith'].includes(c.operatorName) &&
    values.length === 1
  ) {
    const predicate = `${c.operatorName.includes('Begin') ? 'startswith' : 'endswith'}(${attribute},${sdkQueryLiteral(values[0])})`;
    return c.operatorName.startsWith('DoesNot') ? `not (${predicate})` : predicate;
  }
  const like = likeSdkCondition(c, attribute, values);
  if (like !== undefined) return like;
  const fn = functionSdkCondition(c, attribute, values);
  if (fn !== undefined) return fn;
  fail('Unsupported SDK condition operator: ' + c.operatorName, 'LocalPluginSdkUnsupported', 501);
}

function sdkFilter(f) {
  if (f.anyAllFilterLinkEntity)
    fail('Collection criteria require the typed FetchXML execution adapter.', 'LocalPluginSdkUnsupported', 501);
  if (!['And', 'Or'].includes(f.operatorName ?? 'And'))
    fail('Unsupported SDK filter operator.', 'LocalPluginSdkUnsupported', 501);
  return [...(f.conditions ?? []).map(sdkCondition), ...(f.filters ?? []).map(sdkFilter).filter(Boolean)]
    .map((v) => '(' + v + ')')
    .join(f.operatorName === 'Or' ? ' or ' : ' and ');
}

function assertSdkQueryContinuation(query) {
  if (query.distinct || query.pageInfo?.pageNumber > 1 || query.pageInfo?.pagingCookie)
    fail('SDK distinct/continuation requires an explicit adapter.', 'LocalPluginSdkUnsupported', 501);
}

function sdkOrderParameter(order) {
  return sdkQueryName(order.attributeName) + (order.descending ? ' desc' : ' asc');
}

export function sdkQueryParameters(query) {
  if (query.pageInfo?.returnTotalRecordCount === true)
    fail('SDK total counts require the Fetch/QueryExpression execution adapter.', 'LocalPluginSdkUnsupported', 501);
  if (query.linkEntities?.length)
    fail('Linked QueryExpression requires the typed FetchXML execution adapter.', 'LocalPluginSdkUnsupported', 501);
  const params = {};
  assertSdkQueryContinuation(query);
  if (query.orders?.length) params.$orderby = query.orders.map(sdkOrderParameter).join(',');
  if (query.$type === 'QueryByAttribute') {
    if (query.attributes?.length !== query.values?.length)
      fail('SDK attribute query length mismatch.', 'LocalPluginSdkUnsupported', 501);
    params.$filter = (query.attributes ?? [])
      .map((attributeName, i) => sdkCondition({ attributeName, operatorName: 'Equal', values: [query.values[i]] }))
      .join(' and ');
  } else {
    assertSdkQueryContinuation(query);
    params.$filter = sdkFilter(query.criteria ?? {});
    if (query.orders?.length) params.$orderby = query.orders.map(sdkOrderParameter).join(',');
  }
  if (query.topCount != null) params.$top = query.topCount;
  else if (query.pageInfo?.count > 0) params.$top = query.pageInfo.count;
  if (!query.columnSet?.allColumns && query.columnSet?.columns?.length)
    params.$select = query.columnSet.columns.map(sdkQueryName).join(',');
  return params;
}
export function dispatchSdkCall(args) {
  // The other plug-in services the host binds (IServiceProvider.GetService) name their calls "<interface>.<method>".
  if (String(args.message?.method).includes('.')) {
    const call = () =>
      executePluginServiceCall({
        store: args.store,
        assemblyId: args.assemblyId,
        method: args.message.method,
        args: args.message.arguments,
        diagnostic: args.diagnostic,
      });
    return args.store.traces?.enabled ? args.store.traces.wrap(sdkCallSpan(args.message, args.store), call) : call();
  }
  return drivePluginIo(sdkCallSteps(args));
}

// Hold the SDK request's parent, user, tag and response token until all nested steps finish.
function* sdkCallSteps(args) {
  const { store, message } = args,
    previous = store.pluginParentContext,
    previousRequestMetadata = store.pluginRequestId,
    previousMainOperation = store.pluginMainOperation,
    previousWrapper = store.pluginSdkWrapper,
    previousWorkflowOperation = store.workflowOperation;
  // A plug-in's SDK request is its own operation, never part of a named message's main operation or of the
  // ExecuteTransaction its caller runs in (plugin-sdk-messages.mjs).
  store.pluginMainOperation = null;
  store.pluginSdkWrapper = null;
  store.workflowOperation = null;
  // A plug-in that itself runs inside an SDK-issued pipeline (Depth 2 and deeper) keeps the depth-1 sandbox step as the
  // ParentContext of its own SDK requests; Depth still counts every level (native depth: Create/10/dN < Create/40/d1
  // < Create/30/d1 for N 3..10).
  const sdkParent = previous
    ? null
    : (args.sdkParentContext ?? message.parentContext ?? pluginInvocationSdkParent(store));
  if (sdkParent) {
    if (sdkParent.$type !== 'ExecutionContext') fail('SDK ParentContext is invalid.', 'LocalPluginInputLimit', 413);
    store.pluginParentContext = asyncOriginParent(canonicalTagParent(cloneStateData(sdkParent), store.pluginSdkTag));
  }
  store.pluginRequestId = message.method === 'Execute' ? message.arguments?.[0]?.requestId : undefined;
  // Collections the caller's operation starts after a plug-in request report no Accept-Language
  // (exported-plugins.mjs runPluginPhase).
  store.pluginSdkRequests = (store.pluginSdkRequests ?? 0) + 1;
  try {
    nextOperationDepth(store);
    if (!store.traces?.enabled) return yield* dispatchSdkCallCore(args);
    const result = store.traces.wrap(sdkCallSpan(message, store), (span) => drivePluginIo(tracedSdkCall(args, span)));
    return yield* awaitPluginIo(result);
  } catch (error) {
    const method = message.method === 'Execute' ? message.arguments?.[0]?.requestName : message.method;
    if (
      error.code !== 'LocalPluginTagDuplicate' &&
      ([
        'Create',
        'Update',
        'Delete',
        'Associate',
        'Disassociate',
        'CreateMultiple',
        'UpdateMultiple',
        'Assign',
        'SetState',
        'SetStateDynamicEntity',
        'GrantAccess',
        'ModifyAccess',
        'RevokeAccess',
        'Upsert',
      ].includes(method) ||
        customMessageRows(store).some((row) => row.uniquename === method && !row.isfunction))
    )
      store.markPluginTransactionFailure?.(error);
    throw error;
  } finally {
    store.pluginParentContext = previous;
    store.pluginRequestId = previousRequestMetadata;
    store.pluginMainOperation = previousMainOperation;
    store.pluginSdkWrapper = previousWrapper;
    store.workflowOperation = previousWorkflowOperation;
  }
}
// The sdk-call span of one CLR RPC (tracing): it runs on the main thread inside the plugin-step span, so the record entries it
// calls nest under it. The arguments are captured only at level full.
// A record id of an SDK call, or null: the empty GUID an unsaved Entity carries names no record.
const EMPTY_GUID = /^\{?0{8}-0{4}-0{4}-0{4}-0{12}\}?$/;
const sdkId = (value) => {
  const id = value && typeof value === 'object' ? value.value : value;
  return typeof id === 'string' && id && !EMPTY_GUID.test(id) ? id : null;
};
// The id a Create answers: the Guid of IOrganizationService.Create, or the id result of an Execute CreateResponse.
const createdIdOf = (value) => {
  if (value?.$type === 'Guid') return sdkId(value);
  if (value?.$type === 'OrganizationResponse' && value.responseName === 'Create') return sdkId(value.results?.id);
  return null;
};
function sdkCallSpan(message, store) {
  // Identity arguments can contain caller-selected scopes. Record the operation only.
  const args = message.method === 'IManagedIdentityService.AcquireToken' ? [] : (message.arguments ?? []);
  const [first, second] = args;
  const request = first?.$type === 'OrganizationRequest' ? first : null;
  const target = request ? request.parameters?.values?.Target : first;
  const name = request?.requestName ?? String(message.method ?? 'Call');
  return {
    kind: 'sdk-call',
    name,
    module: 'clr',
    operation: name,
    entity: typeof target === 'string' ? target : (target?.logicalName ?? null),
    recordId: typeof target === 'string' ? sdkId(second) : sdkId(target?.id),
    attributes: {
      method: message.method ?? null,
      userId: message.userId ?? null,
      parentContext: message.parentContext ? true : undefined,
    },
    input: () => companionReader(store.companionScope)?.traceInput(args) ?? args,
  };
}
const sdkAnswerSummary = (value) =>
  value && typeof value === 'object'
    ? {
        type: value.$type ?? null,
        id: createdIdOf(value) ?? sdkId(value.id),
        ...(Array.isArray(value.entities) ? { count: value.entities.length } : {}),
      }
    : (value ?? null);
// The user a plug-in's organization service runs as: null is SYSTEM, Guid.Empty the step's executing user.
function sdkRunAsUserId(requested, system, profile, invokingUserId) {
  if (requested === null) return system?.systemuserid ?? profile.userId;
  if (canon(requested) === canon('00000000-0000-0000-0000-000000000000')) return invokingUserId ?? profile.userId;
  return requested;
}
function* tracedSdkCall(args, span) {
  const value = yield* dispatchSdkCallCore(args);
  // A create names its new record (D-R3-23): the span's record id and the output id.
  const created = createdIdOf(value);
  if (created && span.recordId == null) span.setEntity(span.entity, created);
  span.output(() => sdkAnswerSummary(value));
  return value;
}
function* dispatchSdkCallCore({
  store,
  awaitIo,
  profile,
  message,
  callerProfiles = [],
  diagnostic,
  sdkFromSandbox = false,
  invokingUserId,
  initiatingUserId,
  run = null,
}) {
  // IOrganizationServiceFactory.CreateOrganizationService (Learn): null is the organization's SYSTEM user, Guid.Empty the
  // step's executing user (context.UserId), any other id that system user. With an organization the calls are authorized by
  // that user's Dataverse security roles, as the Web API authorizes its callers (SYSTEM is not checked; a missing privilege
  // is the native 0x80040220 fault). A store without a Dataverse security model has no roles: there the descriptor's
  // grants (or a caller profile of that user) authorize the call. So do they for the descriptor's own identities (its
  // profile user, the step's executing user) when the organization has no such systemuser: those are project-configured
  // stand-ins, not users the plug-in chose.
  const system = store.tableRows('systemuser').find((row) => row.fullname === 'SYSTEM');
  const runAs = sdkRunAsUserId(message.userId, system, profile, invokingUserId);
  const principals = organizationApiOf(store)?.principals,
    user = principals?.byId(runAs),
    configured = [profile.userId, invokingUserId].some((id) => id && canon(id) === canon(runAs));
  let selected;
  if (principals && (user || !configured)) {
    if (!user)
      throw new DataError(`Entity 'systemuser' With Id = ${runAs} Does Not Exist`, 404, 'NotFound', {
        innerCode: '0x80040217',
      });
    // The factory throws for neither; the first request of the service does (recorded).
    assertUserEnabled(store, user, { impersonating: system?.systemuserid });
    selected = {
      userId: user.systemuserid,
      evidence: profile.evidence,
      grants: [],
      ...(profile.bulkTables ? { bulkTables: profile.bulkTables } : {}),
      dataverseSecurity: system && canon(user.systemuserid) === canon(system.systemuserid) ? 'system' : user,
    };
  } else
    selected = {
      ...([profile, ...callerProfiles].find((candidate) => canon(candidate.userId) === canon(runAs)) ?? profile),
      userId: runAs,
    };
  // A service that runs as another user than the step's user stamps the step's initiating user as on-behalf-of
  // (recorded native sdkSurface: SYSTEM and another user's writes; the context user and Guid.Empty stamp none).
  if (initiatingUserId && canon(runAs) !== canon(invokingUserId ?? profile.userId))
    selected.onBehalfOfUserId = initiatingUserId;
  validateServiceProfile(selected);
  const previousExecutionUser = store.pluginExecutionUserId;
  store.pluginExecutionUserId = selected.userId;
  try {
    // A JavaScript handler's service (pluginHandlerServices) runs its plain-record call with the selected profile.
    if (run) return run(selected);
    return yield* authorizedSdkSteps({ store, profile: selected, message, diagnostic, sdkFromSandbox, awaitIo });
  } finally {
    store.pluginExecutionUserId = previousExecutionUser;
  }
}
/** The organization service of a trusted JavaScript plug-in handler (exported-plugins.mjs): IOrganizationServiceFactory
 * semantics over plain records. `organizationService(userId)` runs as that system user, `null` as SYSTEM, and with no
 * argument as the step's UserId (Guid.Empty); `service` is the latter. Each call is one SDK request of the step, as a CLR
 * plug-in's call is (dispatchSdkCall): the user's security roles authorize it, it runs the record pipeline (rules,
 * synchronous steps, asynchronous jobs at the next depth) and, in a synchronous step, the caller's transaction. Values
 * are store records (a lookup is `{ id, logical_name }`). The service needs an organization (its security model) and
 * refuses calls once the handler has returned (`active()` false). */
export function pluginHandlerServices({ store, invokingUserId, initiatingUserId, diagnostic, active }) {
  const factory = (requested) => {
    const userId = requested === undefined ? '00000000-0000-0000-0000-000000000000' : requested;
    const call = (method, entity, id, work) => {
      if (!active())
        fail(
          'The plug-in handler has returned; its organization service is closed.',
          'LocalPluginExecutionExpired',
          409,
        );
      if (!organizationApiOf(store)?.principals)
        fail(
          'A plug-in handler organization service needs an organization security model.',
          'LocalPluginSdkUnsupported',
          501,
        );
      const profile = {
        userId: invokingUserId ?? '00000000-0000-0000-0000-000000000000',
        evidence: 'Trusted pack plug-in handler',
        grants: [],
      };
      return dispatchSdkCall({
        store,
        profile,
        diagnostic,
        sdkFromSandbox: true,
        invokingUserId,
        initiatingUserId,
        message: { method, userId, arguments: [entity, id] },
        run: (selected) => {
          // Only a Dataverse user (or SYSTEM) runs a handler's call; no project grant stands in for a missing user.
          if (!selected.dataverseSecurity)
            throw new DataError(
              `systemuser With Id = ${selected.userId} Does Not Exist: the plug-in handler's run-as user is not a system user of this organization (a portal visitor's contact when the site has no host application user). Use organizationService(null) for SYSTEM or organizationService(<systemuserid>).`,
              404,
              'NotFound',
              { innerCode: '0x80040217' },
            );
          if (store.pluginReadOnly && !['Retrieve', 'RetrieveMultiple'].includes(method)) store.openReadLane();
          return work(
            localOrganizationService(store, selected, undefined, {
              diagnostic,
              requestOptions: { sdkFromSandbox: true },
            }),
          );
        },
      });
    };
    const idOf = (service, entity, row) => row[service.mapping(entity).idColumn];
    return {
      create: (entity, values) =>
        call('Create', entity, undefined, (service) =>
          idOf(service, entity, service.create(entity, withoutFileColumns(store, entity, values ?? {}))),
        ),
      update: (entity, id, values) =>
        void call('Update', entity, id, (service) =>
          service.update(entity, id, withoutFileColumns(store, entity, values ?? {})),
        ),
      remove: (entity, id) => void call('Delete', entity, id, (service) => service.remove(entity, id)),
      retrieve: (entity, id) => call('Retrieve', entity, id, (service) => service.get(entity, id)),
      fetch: (xml) =>
        call('RetrieveMultiple', sdkFetchTables(xml)[0], undefined, (service) =>
          cloneStateData(service.fetch(xml).entities ?? []),
        ),
      uploadFile: (entity, id, column, fileName, bytes, { contentType } = {}) =>
        void call('Update', entity, id, (service) =>
          service.file('upload', entity, id, column, { fileName, bytes, contentType }),
        ),
      downloadFile: (entity, id, column) => {
        const file = call('Retrieve', entity, id, (service) => service.file('download', entity, id, column));
        if (!file) return null;
        const { content, ...facts } = file;
        return { ...facts, bytes: Buffer.from(content, 'base64') };
      },
      deleteFile: (entity, id, column) =>
        void call('Update', entity, id, (service) => service.file('delete', entity, id, column)),
    };
  };
  return { organizationService: factory, service: factory() };
}
const SDK_BYPASS_PARAMETERS = [
  'BypassCustomPluginExecution',
  'BypassBusinessLogicExecution',
  'BypassBusinessLogicExecutionStepIds',
];
function sdkBypassOptions(parameters, profile, store) {
  if (
    parameters.BypassCustomPluginExecution !== undefined &&
    typeof parameters.BypassCustomPluginExecution !== 'boolean'
  )
    fail('SDK BypassCustomPluginExecution requires a boolean.', 'LocalPluginSdkUnsupported', 501);
  if (
    parameters.BypassBusinessLogicExecution !== undefined &&
    typeof parameters.BypassBusinessLogicExecution !== 'string'
  )
    fail('SDK BypassBusinessLogicExecution requires a comma-separated string.', 'LocalPluginSdkUnsupported', 501);
  const logic = String(parameters.BypassBusinessLogicExecution ?? '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  const bypassStepIds = parseBypassStepIds(store, parameters.BypassBusinessLogicExecutionStepIds);
  if (logic.some((value) => !['customsync', 'customasync'].includes(value)))
    fail('SDK BypassBusinessLogicExecution accepts CustomSync and CustomAsync.', 'LocalPluginSdkUnsupported', 501);
  // A run-as user holds a bypass privilege through its roles (System Administrator holds both, as on the Web API).
  const security = profile.dataverseSecurity,
    principals = security && security !== 'system' ? organizationApiOf(store)?.principals : null;
  const holds = (privilege) =>
    security === 'system' ||
    (principals
      ? principals.privileges(security).get(privilege) > 0 || principals.holdsRole(security, 'System Administrator')
      : profile.privileges?.includes(privilege));
  for (const [requested, privilege] of [
    [parameters.BypassCustomPluginExecution === true, 'prvBypassCustomPlugins'],
    [logic.length > 0 || bypassStepIds.length > 0, 'prvBypassCustomBusinessLogic'],
  ])
    if (requested && !holds(privilege))
      throw principals
        ? privilegeDeniedError(security, privilege, 'systemuser')
        : new DataError('The local backend profile lacks ' + privilege + '.', 403, 'LocalBackendPermissionDenied');
  return {
    bypassCustomPlugins: parameters.BypassCustomPluginExecution === true || logic.includes('customsync'),
    bypassCustomAsync: logic.includes('customasync'),
    bypassStepIds,
    systemParameters: Object.fromEntries(
      SDK_BYPASS_PARAMETERS.filter((key) => Object.hasOwn(parameters, key)).map((key) => [key, parameters[key]]),
    ),
  };
}
const SDK_READ_REQUESTS = new Set([
  'Retrieve',
  'RetrieveMultiple',
  'FetchXmlToQueryExpression',
  'QueryExpressionToFetchXml',
  'WhoAmI',
  'RetrieveVersion',
  'RetrieveEntity',
  'RetrieveAttribute',
  'RetrieveAllEntities',
  'RetrieveAllOptionSets',
  'RetrieveOptionSet',
  'RetrieveRelationship',
  'RetrieveMetadataChanges',
]);
function isSdkRead(message) {
  return SDK_READ_REQUESTS.has(message.method === 'Execute' ? message.arguments?.[0]?.requestName : message.method);
}

// A mode-1 step receives an SDK answer only after this request's writes, traces and events commit.
// Use the normal lazy read boundary for queries that may have read steps of their own.
function independentSdkRequest(store, message, call) {
  if (isSdkRead(message)) return store.readOperation(call);
  return store.transact(call, {
    isolated: true,
    pluginVisible: false,
    sdkRequest: true,
    skipSaveIfUnchanged: true,
    cloneResult: false,
  });
}

/* NOSONAR */ function* authorizedSdkSteps({ store, profile, message, diagnostic, sdkFromSandbox, awaitIo }) {
  // A read step's SDK write outside any transaction commits in its own (data.mjs openReadLane; native readNested).
  if (
    store.pluginReadOnly &&
    ['Create', 'Update', 'Delete', 'Associate', 'Disassociate', 'Execute'].includes(message.method) &&
    !isSdkRead(message)
  )
    store.openReadLane();
  // The organization's internal entries (store.recordPipeline): an SDK call runs the Web API write rules and read projection.
  const service = localOrganizationService(store, profile, undefined, {
    diagnostic,
    requestOptions: { sdkFromSandbox },
  });
  if (message.method !== 'Execute') return yield* sdkMethodSteps({ store, service, message, awaitIo }, false);
  const request = message.arguments?.[0],
    parameters = request?.parameters?.values;
  if (
    request?.$type !== 'OrganizationRequest' ||
    (request.typed !== undefined && typeof request.typed !== 'boolean') ||
    (request.requestId != null && (typeof request.requestId !== 'string' || !uuid.test(request.requestId))) ||
    request.parameters?.$type !== 'ParameterCollection' ||
    !parameters ||
    typeof parameters !== 'object' ||
    Array.isArray(parameters)
  )
    fail('SDK Execute requires a typed OrganizationRequest and ParameterCollection.', 'LocalPluginSdkUnsupported', 501);
  const bypass = sdkBypassOptions(parameters, profile, store);
  if (['FetchXmlToQueryExpression', 'QueryExpressionToFetchXml'].includes(request.requestName)) {
    const parameter = request.requestName === 'FetchXmlToQueryExpression' ? 'FetchXml' : 'Query';
    if (
      Object.keys(parameters).some((key) => key !== parameter && !SDK_BYPASS_PARAMETERS.includes(key)) ||
      !Object.hasOwn(parameters, parameter)
    )
      fail('Query conversion requires exactly ' + parameter + '.', 'LocalPluginSdkUnsupported', 501);
    return {
      $type: 'OrganizationResponse',
      responseName: request.requestName,
      results: convertSdkQuery(store, request.requestName, parameters),
    };
  }
  if (isPlatformSdkMessage(request.requestName)) {
    validateSdkTag(parameters, store.pluginSdkTag);
    const previousTag = store.pluginSdkTag;
    store.pluginSdkTag = Object.hasOwn(parameters, 'tag') ? parameters.tag : previousTag;
    const options = { ...bypass, sdkFromSandbox, awaitIo },
      // Only Upsert takes SolutionUniqueName; executePlatformSdkMessage refuses it for the other messages.
      headers = { 'mscrm.solutionuniquename': parameters.SolutionUniqueName },
      requestOptions = { ...options, headers },
      scoped = localOrganizationService(store, profile, undefined, { diagnostic, requestOptions });
    try {
      return yield* awaitPluginIo(
        executePlatformSdkMessage({
          store,
          profile,
          service: scoped,
          request,
          parameters,
          options,
          invoke: (method, args) =>
            drivePluginIo(
              sdkMethodSteps(
                { store, service: scoped, awaitIo, message: { ...message, method, arguments: args } },
                false,
              ),
            ),
        }),
      );
    } finally {
      store.pluginSdkTag = previousTag;
    }
  }
  const shapes = {
      Create: ['Target'],
      Update: ['Target'],
      Delete: ['Target'],
      Retrieve: ['Target', 'ColumnSet'],
      RetrieveMultiple: ['Query'],
      CreateMultiple: ['Targets'],
      UpdateMultiple: ['Targets'],
      Associate: ['Target', 'Relationship', 'RelatedEntities'],
      Disassociate: ['Target', 'Relationship', 'RelatedEntities'],
    },
    shape = shapes[request.requestName];
  const customMessage =
    !shape &&
    customMessageRows(store).find(
      (row) => String(row.uniquename).toLowerCase() === String(request.requestName).toLowerCase(),
    );
  if (customMessage) {
    // The Target names the record a bound message runs on; an unbound message may declare a parameter of that name.
    const ref = parameters.Target;
    const bound = ref?.$type === 'EntityReference' && Number(customMessage.bindingtype) === 1;
    const target = bound ? { entity: ref.logicalName, id: ref.id } : null;
    const input = {
      $type: 'ParameterCollection',
      values: Object.fromEntries(
        Object.entries(parameters).filter(([key]) => !SDK_BYPASS_PARAMETERS.includes(key) && key !== 'tag'),
      ),
    };
    const previousTag = store.pluginSdkTag;
    validateSdkTag(parameters, store.pluginSdkTag);
    store.pluginSdkTag = Object.hasOwn(parameters, 'tag') ? parameters.tag : previousTag;
    try {
      const scoped = localOrganizationService(store, profile, undefined, {
        diagnostic,
        requestOptions: { ...bypass, sdkFromSandbox },
      });
      const answer = awaitIo
        ? yield scoped.executeMessageAsync(request.requestName, target, input)
        : scoped.executeMessageSync(request.requestName, target, input);
      return {
        $type: 'OrganizationResponse',
        responseName: request.requestName,
        custom: true,
        results: answer.outputs?.values ?? {},
      };
    } finally {
      store.pluginSdkTag = previousTag;
    }
  }
  if (!shape) {
    const answer = executeSdkOrganizationMessage({
      store,
      awaitIo,
      userId: profile.userId,
      request,
      parameters,
      dispatch: (inner, overrides = {}) =>
        drivePluginIo(
          authorizedSdkSteps({
            store,
            profile,
            message: { ...message, method: 'Execute', arguments: [inner] },
            diagnostic,
            sdkFromSandbox,
            awaitIo,
            ...overrides,
          }),
        ),
    });
    if (answer !== undefined) return yield* awaitPluginIo(answer);
    // A registered Web API action or function of the same name (its Microsoft.Crm.Sdk.Messages request).
    const options = { ...bypass, sdkFromSandbox, awaitIo },
      previousTag = store.pluginSdkTag;
    validateSdkTag(parameters, store.pluginSdkTag);
    store.pluginSdkTag = Object.hasOwn(parameters, 'tag') ? parameters.tag : previousTag;
    try {
      const operation = executeOperationSdkMessage({ store, profile, request, parameters, options });
      if (operation !== undefined) return yield* awaitPluginIo(operation);
    } finally {
      store.pluginSdkTag = previousTag;
    }
  }
  // UnMaskedData (Learn optional-parameters#return-unmasked-data): Retrieve and RetrieveMultiple only, exact case, a boolean.
  // ConcurrencyBehavior (Update, Delete), SuppressDuplicateDetection and SolutionUniqueName (Create, Update): the
  // documented optional parameters (Microsoft.Xrm.Sdk.Messages request members and Learn optional-parameters).
  const optional = new Set([
    'tag',
    'partitionId',
    'SessionToken',
    ...SDK_BYPASS_PARAMETERS,
    ...(['Retrieve', 'RetrieveMultiple'].includes(request.requestName) ? ['UnMaskedData'] : []),
    ...(['Update', 'Delete'].includes(request.requestName) ? ['ConcurrencyBehavior'] : []),
    ...(request.requestName === 'Retrieve' ? ['RelatedEntitiesQuery'] : []),
    ...(['Create', 'Update'].includes(request.requestName) ? ['SuppressDuplicateDetection', 'SolutionUniqueName'] : []),
  ]);
  if (
    !shape ||
    Object.keys(parameters).some((key) => !shape.includes(key) && !optional.has(key)) ||
    shape.some((key) => !Object.hasOwn(parameters, key))
  )
    fail('Unsupported SDK Execute request or parameters: ' + request.requestName, 'LocalPluginSdkUnsupported', 501);
  if (parameters.UnMaskedData != null && typeof parameters.UnMaskedData !== 'boolean')
    fail('SDK UnMaskedData requires a boolean.', 'LocalPluginSdkUnsupported', 501);
  for (const key of ['partitionId', 'SessionToken', 'SolutionUniqueName'])
    if (parameters[key] != null && typeof parameters[key] !== 'string')
      fail('SDK ' + key + ' requires a string.', 'LocalPluginSdkUnsupported', 501);
  if (parameters.SuppressDuplicateDetection != null && typeof parameters.SuppressDuplicateDetection !== 'boolean')
    fail('SDK SuppressDuplicateDetection requires a boolean.', 'LocalPluginSdkUnsupported', 501);
  const concurrency = sdkConcurrency(request.requestName, parameters);
  validateSdkTag(parameters, store.pluginSdkTag);
  const method = request.requestName;
  let arguments_ = shape.map((key) => parameters[key]);
  if (['Associate', 'Disassociate'].includes(method)) {
    const target = parameters.Target;
    if (target?.$type !== 'EntityReference') fail('SDK relationship request requires an EntityReference Target.');
    arguments_ = [target.logicalName, typed('Guid', target.id), parameters.Relationship, parameters.RelatedEntities];
  }
  if (['CreateMultiple', 'UpdateMultiple'].includes(method)) {
    const targets = parameters.Targets;
    if (targets?.$type !== 'EntityCollection' || !Array.isArray(targets.entities))
      fail('Bulk SDK request requires a typed Targets EntityCollection.');
    arguments_ = [targets];
  }
  if (['Delete', 'Retrieve'].includes(method)) {
    const target = parameters.Target;
    if (target?.$type !== 'EntityReference') fail('SDK ' + method + 'Request requires an EntityReference.');
    arguments_ = [target.logicalName, target, ...(method === 'Retrieve' ? [parameters.ColumnSet] : [])];
  }
  const previousTag = store.pluginSdkTag;
  store.pluginSdkTag = Object.hasOwn(parameters, 'tag') ? parameters.tag : previousTag;
  try {
    return yield* sdkMethodSteps(
      {
        store,
        awaitIo,
        service: localOrganizationService(store, profile, undefined, {
          diagnostic,
          requestOptions: {
            ...bypass,
            sdkFromSandbox,
            headers: { 'mscrm.solutionuniquename': parameters.SolutionUniqueName },
          },
        }),
        message: {
          ...message,
          method,
          arguments: arguments_,
          requestOptions: {
            partitionId: parameters.partitionId,
            sessionToken: parameters.SessionToken,
            ...bypass,
            ...(parameters.UnMaskedData === true ? { unmask: true } : {}),
            ...concurrency,
            ...(parameters.RelatedEntitiesQuery ? { relatedEntitiesQuery: parameters.RelatedEntitiesQuery } : {}),
          },
        },
      },
      true,
    );
  } finally {
    store.pluginSdkTag = previousTag;
  }
}
// ConcurrencyBehavior (Microsoft.Xrm.Sdk.ConcurrencyBehavior: Default 0, IfRowVersionMatches 1, AlwaysOverwrite 2): with
// IfRowVersionMatches the write applies only when the target's RowVersion is the stored row version (else 0x80060882), and
// a missing RowVersion faults 0x80060883 (Learn "Optimistic concurrency"); the other values overwrite.
function sdkConcurrency(name, parameters) {
  if (!Object.hasOwn(parameters, 'ConcurrencyBehavior')) return {};
  const behavior = parameters.ConcurrencyBehavior;
  if (behavior?.$type !== 'ConcurrencyBehavior' || ![0, 1, 2].includes(behavior.value))
    fail('SDK ConcurrencyBehavior requires a ConcurrencyBehavior value.', 'LocalPluginSdkUnsupported', 501);
  if (behavior.value !== 1) return { concurrencyBehavior: behavior.value };
  const version = parameters.Target?.rowVersion;
  if (version == null || version === '')
    throw new DataError(
      'The RowVersion property must be provided when the value of ConcurrencyBehavior is IfVersionMatches.',
      400,
      'ConcurrencyVersionNotProvided',
      { innerCode: '0x80060883' },
    );
  return { concurrencyBehavior: 1, ifMatch: 'W/"' + String(version).replaceAll('"', '') + '"' };
}
// The relationship a deep insert or a RelatedEntitiesQuery names, from the table's relationships (schema name and related table).
function relatedBinding(store, entity, relationship, rows, table) {
  if (relationship?.$type !== 'Relationship' || typeof relationship.schemaName !== 'string' || !rows?.length || !table)
    throw new DataError('SDK related rows require a Relationship and related rows.', 400, 'InvalidArgument', {
      innerCode: '0x80040203',
    });
  const rel = Object.values(store.relationshipsFor(store.resolveMapping(entity), { dataverse: true })).find(
    (candidate) =>
      candidate.schemaName?.toLowerCase() === relationship.schemaName.toLowerCase() && candidate.entity === table,
  );
  if (!rel)
    throw new DataError(
      'The relationship ' + relationship.schemaName + ' does not relate ' + entity + ' to ' + table + '.',
      400,
      'InvalidArgument',
      { innerCode: '0x80040203' },
    );
  return { rel, relationship, entities: rows };
}
// An attribute the table's Solution schema does not declare: native refuses an SDK Create or Update with 0x80041103 before
// anything is written (recorded native sdkSurface: Create with an unknown column, caught, the operation still succeeds).
// Tables without Solution attributes (and platform columns) are not checked.
function assertKnownAttributes(store, entity) {
  const logical = store.resolveMapping(entity.logicalName).logicalName,
    schema = store.recordPipeline?.organizationApi?.schema?.(),
    attributes = schema?.tables?.[logical]?.attributes;
  if (!attributes || !Object.keys(attributes).length) return;
  const mapping = store.resolveMapping(logical),
    platform = store.platformFields?.(logical) ?? {};
  for (const key of Object.keys(entity.attributes ?? {}))
    if (
      !Object.hasOwn(attributes, key) &&
      !Object.hasOwn(platform, key) &&
      key !== mapping.idColumn &&
      !store.fieldDefinition(logical, key)
    )
      throw new DataError(
        `'${logical}' entity doesn't contain attribute with Name = '${key}' and NameMapping = 'Logical' (look up attribute by name is case-sensitive).`,
        400,
        'InvalidArgument',
        { innerCode: '0x80041103', refusedBeforeWrite: true },
      );
}

function sdkMethodTable(message, args) {
  const method = message.method;
  if (['Create', 'Update', 'Upsert'].includes(method)) return args[0]?.logicalName;
  if (['CreateMultiple', 'UpdateMultiple'].includes(method)) return args[0]?.entities?.[0]?.logicalName;
  if (method === 'RetrieveMultiple')
    return args[0]?.entityName ?? (args[0]?.query ? sdkFetchTables(args[0].query)[0] : undefined);
  return args[0];
}

function sdkMethodDefaults(method, value) {
  const defaults = {};
  if (method === 'Create') defaults.id = value;
  else if (method === 'Retrieve') defaults.BusinessEntity = value;
  else if (method === 'RetrieveMultiple') defaults.BusinessEntityCollection = value;
  else if (method === 'CreateMultiple') defaults.Ids = value;
  else if (method === 'Upsert') Object.assign(defaults, value);
  return defaults;
}

function sdkNamedResponse(method, results) {
  const mapped = cloneStateData(results);
  let aliases = [];
  if (method === 'Retrieve') aliases = [['BusinessEntity', 'Entity']];
  else if (method === 'RetrieveMultiple') aliases = [['BusinessEntityCollection', 'EntityCollection']];
  for (const [from, to] of aliases)
    if (Object.hasOwn(mapped, from)) {
      if (Object.hasOwn(mapped, to))
        fail(
          'Plugin output contains conflicting context and SDK response result aliases.',
          'LocalPluginResponseUnsupported',
          501,
        );
      mapped[to] = mapped[from];
      delete mapped[from];
    }
  return { $type: 'OrganizationResponse', responseName: method, results: mapped };
}

function sdkMethodResult(method, results, captured) {
  if (method === 'Create')
    return Object.hasOwn(results, 'id') ? results.id : typed('Guid', '00000000-0000-0000-0000-000000000000');
  if (method === 'Retrieve') return results.BusinessEntity ?? null;
  if (method === 'RetrieveMultiple') return results.BusinessEntityCollection ?? null;
  if (method === 'Upsert') return results;
  return captured.value;
}

// A PostOperation step's response replaces the entity the Retrieve built; the related rows the request asked for stay on it.
function withRelatedEntities(method, captured, results) {
  const related = captured.value?.relatedEntities;
  if (method !== 'Retrieve' || !related || results.BusinessEntity?.$type !== 'Entity') return results;
  return { ...results, BusinessEntity: { ...results.BusinessEntity, relatedEntities: related } };
}

const SDK_ROW_RESULTS = { Retrieve: 'BusinessEntity', RetrieveMultiple: 'BusinessEntityCollection' };
function labelledResults(store, method, results) {
  const key = SDK_ROW_RESULTS[method];
  return key && results[key] ? { ...results, [key]: labelledSdkAnswer(store, results[key]) } : results;
}

function* sdkMethodSteps({ store, service, message, awaitIo }, namedResponse) {
  const args = message.arguments ?? [],
    method = message.method;
  const table = sdkMethodTable(message, args);
  const entity = typeof table === 'string' ? store.resolveMapping(table).logicalName : null;
  const execute = (responseToken) =>
    drivePluginIo(executeSdkMethod({ store, service, message, responseToken, awaitIo }));
  const captured = awaitIo
    ? yield captureSdkResponseAsync(store, method.toLowerCase(), entity, execute)
    : captureSdkResponse(store, method.toLowerCase(), entity, execute);
  const defaults = sdkMethodDefaults(method, captured.value),
    results = labelledResults(store, method, withRelatedEntities(method, captured, captured.results ?? defaults));
  if (namedResponse) return sdkNamedResponse(method, results);
  // These defaults mirror the installed SDK response getters; original-DLL tests
  // qualify the missing-key behavior separately from native organization faults.
  return sdkMethodResult(method, results, captured);
}
// A RelatedEntitiesQuery reads its lookup from the stored row: the caller's ColumnSet may omit the lookup column. The row is
// read once, when the first query needs it; the projected row answers when the store has no row for the key.
function storedLookups(store, entity, row) {
  let stored;
  return (column) => {
    stored ??= store.get(entity, row[store.resolveMapping(entity).idColumn], { admin: true }, { skipPluginRead: true });
    return (stored ?? row)[column];
  };
}
const hasCollectionCriteria = (filter) =>
  Boolean(filter?.anyAllFilterLinkEntity || filter?.filters?.some(hasCollectionCriteria));
// A file column is left out of an SDK write, whatever its value: only the file messages change a file (recorded 2026-12-22,
// two runs: another row's file id, an unknown id and null).
function withoutFileColumns(store, logicalName, values) {
  const mapping = store.resolveMapping(logicalName);
  return Object.fromEntries(Object.entries(values).filter(([name]) => fileColumnKind(mapping, name) !== 'file'));
}
const withoutFileValues = (store, entity) =>
  entity?.$type === 'Entity' && entity.attributes
    ? { ...entity, attributes: withoutFileColumns(store, entity.logicalName, entity.attributes) }
    : entity;
/* NOSONAR */ function* executeSdkMethod({ store, service, message, responseToken, awaitIo }) {
  const args = message.arguments ?? [];
  switch (message.method) {
    case 'CreateMultiple':
    case 'UpdateMultiple': {
      const targets = args[0].entities?.map((entity) => withoutFileValues(store, entity));
      const bulk = service.bulk(message.method.toLowerCase(), targets, { responseToken, awaitIo });
      const result = awaitIo ? yield bulk : bulk;
      return message.method === 'CreateMultiple'
        ? { $type: 'GuidArray', values: result.ids.map((value) => typed('Guid', value)) }
        : null;
    }
    case 'Create': {
      const entity = args[0];
      if (entity?.$type !== 'Entity') fail('SDK Create requires an Entity.');
      // Deep insert (Entity.RelatedEntities, Learn "create related table rows in one operation"): a row the new row looks up
      // (N:1) is created first; rows that look the new row up (1:N) are created with that lookup; N:N rows are created and
      // then associated. Each related row is an ordinary SDK Create (its own pipeline, its own related rows).
      const related = (entity.relatedEntities ?? []).map((item) =>
          relatedBinding(
            store,
            entity.logicalName,
            item.relationship,
            item.entities?.entities,
            item.entities?.entities?.[0]?.logicalName,
          ),
        ),
        create = function* (child) {
          const created = yield* executeSdkMethod({
            store,
            service,
            awaitIo,
            message: { ...message, method: 'Create', arguments: [child] },
          });
          return created.value;
        };
      assertKnownAttributes(store, entity);
      const values = sdkValueToRecord(withoutFileValues(store, entity));
      for (const { rel, entities } of related.filter((binding) => binding.rel.many === false)) {
        if (entities.length !== 1)
          throw new DataError('A many-to-one deep insert takes exactly one related row.', 400, 'InvalidArgument', {
            innerCode: '0x80040203',
          });
        values[rel.from] = { id: yield* create(entities[0]), logical_name: rel.entity };
      }
      const options = { responseToken, sdkCreateId: entity.id };
      const row = awaitIo
        ? yield service.createAsync(entity.logicalName, values, options)
        : service.create(entity.logicalName, values, options);
      const id = row[service.mapping(entity.logicalName).idColumn];
      for (const { rel, relationship, entities } of related.filter((binding) => binding.rel.many !== false)) {
        if (rel.intersect) {
          const ids = [];
          for (const child of entities) ids.push(yield* create(child));
          const relatedRows = {
            $type: 'EntityReferenceCollection',
            values: ids.map((value) => ({ $type: 'EntityReference', logicalName: rel.entity, id: value })),
          };
          if (awaitIo) yield service.associateAsync(entity.logicalName, id, relationship, relatedRows);
          else service.associate(entity.logicalName, id, relationship, relatedRows);
        } else
          for (const child of entities)
            yield* create({
              ...child,
              attributes: {
                ...child.attributes,
                [rel.to]: { $type: 'EntityReference', logicalName: entity.logicalName, id },
              },
            });
      }
      return typed('Guid', id);
    }
    case 'Update': {
      const entity = args[0];
      if (entity?.$type !== 'Entity') fail('SDK Update requires an Entity.');
      assertKnownAttributes(store, entity);
      const values = sdkValueToRecord(withoutFileValues(store, entity));
      const options = {
        responseToken,
        ifMatch: message.requestOptions?.ifMatch,
        concurrencyBehavior: message.requestOptions?.concurrencyBehavior,
      };
      if (awaitIo) yield service.updateAsync(entity.logicalName, entity, values, options);
      else service.update(entity.logicalName, entity, values, options);
      return null;
    }
    // An Upsert of an elastic row has steps of its own; that of another row is a Create or an Update (plugin-platform-messages.mjs).
    case 'Upsert': {
      const entity = args[0];
      assertKnownAttributes(store, entity);
      const values = sdkValueToRecord(withoutFileValues(store, entity));
      const written = service.elasticUpsert(entity.logicalName, entity, values, {
        responseToken,
        awaitIo,
      });
      const { created, row } = awaitIo ? yield written : written;
      return upsertResponse(entity.logicalName, { created, id: row[service.mapping(entity.logicalName).idColumn] });
    }
    case 'Delete':
      if (awaitIo) yield service.removeAsync(args[0], args[1], { responseToken, ...message.requestOptions });
      else service.remove(args[0], args[1], { responseToken, ...message.requestOptions });
      return null;
    case 'Associate':
    case 'Disassociate':
      if (awaitIo) {
        const run = message.method === 'Associate' ? service.associateAsync : service.disassociateAsync;
        return yield run(args[0], sdkValueToRecord(args[1]), args[2], args[3], { responseToken });
      }
      return service.associate(args[0], sdkValueToRecord(args[1]), args[2], args[3], message.method === 'Associate', {
        responseToken,
      });
    case 'Retrieve': {
      if (args[2] === null)
        throw new DataError('SandboxFault.ThrowIfNull: columnSet', 400, 'InvalidArgument', { innerCode: '0x80040203' });
      const row = yield* awaitPluginIo(
          service.get(args[0], args[1], args[2], { responseToken, awaitIo, ...message.requestOptions }),
        ),
        result = recordToSdkReadEntity(store, args[0], row, args[2]);
      // RetrieveRequest.RelatedEntitiesQuery: each relationship's query, restricted to the rows related to this one.
      const queries = message.requestOptions?.relatedEntitiesQuery?.values ?? [];
      if (queries.length) {
        const storedLookup = storedLookups(store, args[0], row);
        result.relatedEntities = [];
        for (const { relationship, query } of queries) {
          if (query?.$type !== 'QueryExpression') fail('SDK RelatedEntitiesQuery requires QueryExpression values.');
          const { rel } = relatedBinding(store, args[0], relationship, [query], query.entityName),
            mapping = service.mapping(args[0]),
            criteria = query.criteria ?? { operatorName: 'And', conditions: [], filters: [] },
            key = (value) => (value && typeof value === 'object' ? value.id : value) ?? null;
          const equal = (attributeName, value) => ({
            operatorName: 'And',
            conditions: [
              {
                attributeName,
                operatorName: value == null ? 'Null' : 'Equal',
                values: value == null ? [] : [typed('Guid', value)],
              },
            ],
            filters: [],
          });
          const scoped = rel.intersect
            ? {
                ...query,
                linkEntities: [
                  ...(query.linkEntities ?? []),
                  {
                    $type: 'LinkEntity',
                    linkFromEntityName: query.entityName,
                    linkToEntityName: rel.intersect.entity,
                    linkFromAttributeName: rel.to,
                    linkToAttributeName: rel.intersect.to,
                    joinOperator: 'Inner',
                    columns: { $type: 'ColumnSet', allColumns: false, columns: [] },
                    linkCriteria: equal(rel.intersect.from, key(row[rel.from])),
                    linkEntities: [],
                    orders: [],
                  },
                ],
              }
            : {
                ...query,
                criteria: {
                  ...criteria,
                  filters: [
                    ...(criteria.filters ?? []),
                    // N:1: the row this one looks up; 1:N: the rows that look this one up.
                    rel.many === false
                      ? equal(rel.to, key(storedLookup(rel.from)) ?? '00000000-0000-0000-0000-000000000000')
                      : equal(rel.to, row[mapping.idColumn]),
                  ],
                },
              };
          const entities = yield* executeSdkMethod({
            store,
            service,
            awaitIo,
            message: { ...message, method: 'RetrieveMultiple', arguments: [scoped] },
          });
          result.relatedEntities.push({ relationship, entities });
        }
      }
      return result;
    }
    case 'RetrieveMultiple': {
      const query = args[0];
      let rows;
      const entity = query.entityName;
      const structured = ['QueryExpression', 'QueryByAttribute'].includes(query.$type);
      const mapping = structured ? service.mapping(entity) : null;
      const provider = structured ? store.recordPipeline?.virtualProviders?.status?.(entity) : null;
      // Every structured query of a table Mirage stores runs on the one FetchXML engine, with or without TopCount, so an
      // operator or shape answers the same either way; a virtual table answers through its provider's OData query.
      const defaultPaging =
        structured &&
        !mapping.isVirtual &&
        !/^virtual$/i.test(mapping.tableType ?? '') &&
        !mapping.dataSourceId &&
        !provider?.virtual;
      if (
        query.$type === 'FetchExpression' ||
        (['QueryExpression', 'QueryByAttribute'].includes(query.$type) &&
          (defaultPaging ||
            query.linkEntities?.length ||
            query.pageInfo?.count > 0 ||
            query.pageInfo?.returnTotalRecordCount === true ||
            query.distinct ||
            query.pageInfo?.pageNumber > 1 ||
            query.pageInfo?.pagingCookie ||
            query.dataSource ||
            query.queryHints ||
            query.columnSet?.attributeExpressions?.length ||
            query.orders?.some((order) => order.alias) ||
            hasCollectionCriteria(query.criteria)))
      ) {
        const expression =
          query.$type === 'QueryByAttribute'
            ? {
                ...query,
                $type: 'QueryExpression',
                linkEntities: [],
                criteria: {
                  operatorName: 'And',
                  filters: [],
                  conditions: (query.attributes ?? []).map((attributeName, index) => ({
                    attributeName,
                    operatorName: 'Equal',
                    values: [query.values?.[index]],
                  })),
                },
              }
            : query;
        if (query.$type === 'QueryByAttribute' && query.attributes?.length !== query.values?.length)
          fail('SDK attribute query length mismatch.', 'LocalPluginSdkUnsupported', 501);
        const xml = query.$type === 'FetchExpression' ? query.query : queryExpressionToFetch(expression, store);
        const answer = yield* awaitPluginIo(
          service.fetch(xml, {
            awaitIo,
            sdkResult: true,
            sdkQuery: query,
            sdkResponseToken: responseToken,
            unmask: message.requestOptions?.unmask === true,
          }),
        );
        return (
          answer.sdkCollection ??
          fetchResultToSdkCollection(store, answer.entity_name ?? entity, answer, recordToSdkEntity, {
            hiddenId: answer.sdkHiddenId,
            rootColumns: query.columnSet,
          })
        );
      } else if (['QueryExpression', 'QueryByAttribute'].includes(query.$type)) {
        const params = sdkQueryParameters(query),
          primary = service.mapping(entity).idColumn;
        if (!query.columnSet?.allColumns && !query.columnSet?.columns?.length) params.$select = primary;
        if (params.$select && !params.$select.split(',').includes(primary)) params.$select += ',' + primary;
        const answer = yield* awaitPluginIo(
          service.query(entity, params, {
            awaitIo,
            responseToken,
            sdkQuery: query,
            unmask: message.requestOptions?.unmask === true,
          }),
        );
        if (answer.sdkCollection) return answer.sdkCollection;
        rows = answer.value;
      } else fail('Unsupported SDK query structure.', 'LocalPluginSdkUnsupported', 501);
      return {
        $type: 'EntityCollection',
        entities: rows.map((row) =>
          recordToSdkReadEntity(store, entity, row, query.columnSet ?? { allColumns: false, columns: [] }),
        ),
        entityName: entity,
        minActiveRowVersion: '-1',
        moreRecords: false,
        totalRecordCount: -1,
        pagingCookie: null,
      };
    }
    default:
      fail('Unsupported SDK service method: ' + message.method, 'LocalPluginSdkUnsupported', 501);
  }
}
export function executeSdkFetch(store, xml, execute) {
  const prepared = prepareFetchForSdk(xml, store),
    answer = execute(prepared.xml);
  Object.defineProperty(answer, 'sdkHiddenId', { value: prepared.hiddenId, configurable: true });
  return answer;
}

// A missing or inaccessible file says nothing about its digest. Keep the local path in the diagnostic only.
function accessHostFile(file, diagnostic, access, kind = 'file') {
  try {
    return access(file);
  } catch (error) {
    if (error instanceof DataError || !error.code) throw error;
    const message = (name) =>
      `Cannot access CLR host ${kind} ${name} (${error.code}). Check file permissions, application control and antivirus logs.`;
    reportSafely(diagnostic, { code: 'PLUGIN_CLR_HOST_REFUSED', severity: 'error', message: message(file) });
    throw workerFault(error, message(path.basename(file)));
  }
}

const accessHostDirectory = (directory, diagnostic, access) =>
  accessHostFile(directory, diagnostic, access, 'directory');
const makeExecutionDirectory = (runtime, prefix, diagnostic) =>
  accessHostDirectory(path.dirname(runtime.directory), diagnostic, (root) => makeClrDirectory(root, prefix));
const writeExecutionCopy = (directory, file, diagnostic) =>
  accessHostFile(path.join(directory, file.name), diagnostic, (name) =>
    syncFs.writeFileSync(name, file.bytes, { flag: 'wx' }),
  );

function verifyClrFolders(runtime, diagnostic) {
  accessHostDirectory(runtime.directory, diagnostic, (directory) => {
    if (
      path.relative(canonicalClrDirectorySync(directory), path.resolve(directory)) !== '' ||
      syncFs.readdirSync(directory).some((name) => !runtime.allowedFiles.includes(name))
    )
      refuseChangedDirectory();
  });
  // Each check walks every parent folder, and most files share one: a folder is checked once per call.
  const checked = new Set([runtime.directory]);
  return (file) => {
    const folder = path.dirname(file);
    if (!checked.has(folder)) accessHostDirectory(folder, diagnostic, canonicalClrDirectorySync);
    checked.add(folder);
  };
}

/** Check the prepared files, their sources and the host source. Only a running session can reuse a digest. */
function verifyClrRuntimeFiles(runtime, diagnostic, session) {
  const changed = () => fail('Trusted CLR bytes changed after preparation.', 'LocalPluginSourceChanged', 409);
  const checkFolderOf = verifyClrFolders(runtime, diagnostic);
  const pooled = runtime.descriptor.persistentHost === true;
  const verify = (file) => {
    if (pooled) return clrDigestSync(runtime.files, file, !session);
    const bytes = readClrFileSync(file);
    return { bytes, sha256: sha(bytes) };
  };
  const verified = [];
  for (const file of runtime.files) {
    checkFolderOf(file.path);
    const { bytes, sha256 } = accessHostFile(file.path, diagnostic, verify);
    if (sha256 !== file.sha256) changed();
    if (file.sourcePath) {
      checkFolderOf(file.sourcePath);
      if (verify(file.sourcePath).sha256 !== file.sha256) changed();
    }
    verified.push({ name: path.basename(file.path), bytes, sha256: file.sha256, toolchain: file.toolchain === true });
  }
  if (verify(hostSource).sha256 !== runtime.provenance.hostSourceSha256)
    fail('CLR host source changed; restart to prepare the new host.', 'LocalPluginSourceChanged', 409);
  return verified;
}

export function executeClrPlugin(runtime, input, options) {
  return atPluginExecutionDepth(pluginExecutionDepth(), () => drivePluginIo(clrSteps(runtime, input, options)));
}

function* clrSteps(runtime, input, options) {
  const { diagnostic = () => {} } = options;
  options = { hostExitGuardMs: CLR_HOST_EXIT_GUARD_MS, ...options, diagnostic };
  clrTimeout(runtime.descriptor);
  const pooled = runtime.descriptor.persistentHost === true;
  const session = pooled && pooledHosts.get(runtime.directory);
  const verified = verifyClrRuntimeFiles(runtime, diagnostic, session);
  const contextBytes = Buffer.byteLength(JSON.stringify(input));
  if (contextBytes > SANDBOX_MESSAGE_LIMIT)
    throw new DataError(
      `Message size exceeded when sending context to Sandbox. Message size: ${(contextBytes / 1024 / 1024).toFixed(2)} Mb`,
      400,
      'LocalPluginInputLimit',
      { innerCode: '0x80040216' },
    );
  if (pooled) return yield* executePooledClr(runtime, input, options, session, verified);
  // The host starts from the runtime's own executable, verified above: a newly written executable image costs its first
  // execution (an on-access scan) on every call. The plug-in assembly loads from the call's snapshot. The SDK, which the
  // host itself loads from that runtime directory before any plug-in, is not copied; dependencies are, as a dependency
  // whose runtime file no longer matches the plug-in's reference binds from the copy beside the plug-in.
  const directory = makeExecutionDirectory(runtime, 'clr-run-', diagnostic),
    snapshot = {
      directory,
      executable: runtime.executable,
      assembly: path.join(directory, path.basename(runtime.assembly)),
    };
  try {
    // The fresh host runs from the runtime directory: its snapshot holds the plug-in's files, not the host, its toolchain
    // files or the SDK.
    for (const file of verified)
      if (
        file.name !== path.basename(runtime.executable) &&
        !file.toolchain &&
        file.sha256 !== runtime.provenance.sdkSha256
      )
        writeExecutionCopy(directory, file, diagnostic);
    return yield* executeClrSnapshot(runtime, input, options, snapshot);
  } finally {
    try {
      if (snapshot.hostStopped === false) diagnostic(snapshotKeptNote(directory));
      else removeClrSnapshot(directory, verified);
    } catch (cause) {
      // Cleanup diagnostics must not replace an original plugin exception.
      try {
        diagnostic({
          code: 'PLUGIN_CLR_CLEANUP',
          message: 'Owned CLR snapshot cleanup failed: ' + cause.code + ' (' + cause.syscall + ')',
        });
      } catch {
        /* Best-effort diagnostics and teardown must not mask the primary plugin result. */
      }
    }
  }
}
function stopClrHost(session, diagnostic = () => {}, { failed = false, guardMs = CLR_HOST_EXIT_GUARD_MS } = {}) {
  if (session.active && !failed) fail('An active CLR host cannot be closed.', 'LocalPluginHostBusy', 409);
  // Callers still waiting in this host (outer invocations of a nested one) fail as a crashed worker.
  session.dead = new DataError(SANDBOX_WORKER_CRASH.message, 400, 'LocalPluginHostExited', {
    innerCode: SANDBOX_WORKER_CRASH.code,
  });
  const report = (note) => {
    try {
      diagnostic(note);
    } catch {
      /* Best-effort diagnostics and teardown must not mask the primary plugin result. */
    }
  };
  pooledHosts.delete(session.key);
  // The worker kills its host through the process handle it holds; a process id may name another process once the host
  // has exited, so it is never signalled from here.
  session.port1.postMessage({ kind: 'cancel' });
  const absent = awaitHostProcessExit(session, guardMs);
  if (!absent) rememberUnverifiedHost(session);
  closePooledPort(session);
  if (session.pid) report({ code: 'PLUGIN_CLR_HOST_STOPPED', pid: session.pid, absenceVerified: absent });
  if (!absent) {
    report(snapshotKeptNote(session.snapshot.directory));
    return absent;
  }
  removePooledSnapshot(session.snapshot.directory, session.files, report);
  return absent;
}

// A denied copy may also prevent removal. Keep the original failure visible to the caller.
function removePooledSnapshot(directory, files, diagnostic) {
  try {
    removeClrSnapshot(directory, files);
  } catch (cause) {
    reportSafely(diagnostic, {
      code: 'PLUGIN_CLR_CLEANUP',
      message: 'Owned pooled CLR snapshot cleanup failed: ' + cause.code,
    });
  }
}

// A hang guard: a host that has not exited this long after it was killed is reported as not verified stopped. Never
// shorter than the time a host may legitimately run (CLR_MAX_TIMEOUT_MS, 120 s).
const CLR_HOST_EXIT_GUARD_MS = CLR_MAX_TIMEOUT_MS;
// Absence is verified by the worker's report of its child's own exit, not by polling the process. A channel is a pooled
// session, or a fresh invocation's { port1, flags }: on a channel without a backlog, other messages are skipped.
function awaitHostProcessExit(channel, guardMs = CLR_HOST_EXIT_GUARD_MS) {
  const deadline = Date.now() + guardMs;
  for (;;) {
    if (drainSessionPackets(channel, 'host-process-exited')) return true;
    // A failed worker cannot verify a child's exit. Preserve the snapshot if it reported a child.
    if (channel.workerError || channel.workerExitCode !== undefined) return !channel.pid;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    designedWait(() => Atomics.wait(channel.flags, 0, 0, remaining));
    Atomics.store(channel.flags, 0, 0);
  }
}
// A fresh host is verified stopped only by its worker's exit report. Without an owned child there is nothing to await.
function closeFreshHostPort(channel, diagnostic, guardMs) {
  const absent = !channel.pid || awaitHostProcessExit(channel, guardMs);
  channel.port1.close();
  if (channel.pid) diagnostic({ code: 'PLUGIN_CLR_HOST_STOPPED', pid: channel.pid, absenceVerified: absent });
  return absent;
}
// The worker ends by itself after its child exits; it is unref'd, so a host that outlived the guard holds nothing here.
function closePooledPort(session) {
  session.port1.close();
}

function verifyPooledSnapshot(session, verified, diagnostic) {
  const { directory } = session.snapshot;
  const digest = (name) => clrDigestSync(session, name).sha256;
  const changed = () => fail('Pooled CLR execution bytes changed.', 'LocalPluginSourceChanged', 409);
  try {
    const count = accessHostDirectory(directory, diagnostic, syncFs.readdirSync).length;
    // Check each expected file even if one disappeared, so its name and the read failure reach the caller.
    for (const file of verified) {
      const sha256 = accessHostFile(path.join(directory, file.name), diagnostic, digest);
      if (sha256 !== file.sha256) changed();
    }
    if (count !== verified.length) changed();
  } catch (error) {
    stopClrHost(session, diagnostic, { failed: true });
    throw error;
  }
}
/** Stop only hosts created by this process. Campaigns must close their pool in
 * finally; default runtimes never enter the pool. `hostExitGuardMs` bounds the wait for each host's exit report. */
export function closeClrHostPool({ runtime, diagnostic = () => {}, hostExitGuardMs = CLR_HOST_EXIT_GUARD_MS } = {}) {
  const selected = [...pooledHosts.values()].filter(
    (session) => !runtime || session.runtimeDirectory === runtime.directory,
  );
  if (selected.some((session) => session.active))
    fail('An active CLR host cannot be closed.', 'LocalPluginHostBusy', 409);
  const stops = selected.map((session) => stopClrHost(session, diagnostic, { guardMs: hostExitGuardMs }));
  return {
    closed: selected.length,
    allAbsenceVerified: stops.every(Boolean) && !(runtime && unverifiedHostRemains(runtime.directory)),
  };
}
/**
 * Closes a prepared runtime and removes its cache directory. liveRuntimes are the runtimes that remain in use after this
 * release: the caller leaves out the entry being released, and a runtime still mapped under another id counts as live.
 * A directory any of them shares (a shared preparer returns copies of one runtime) is kept, and its hosts with it, until
 * the last of them is released. A directory is removed only when it is a clr- child of the canonical cache root, and only
 * when its pooled hosts are verified stopped: otherwise the directory is kept and PLUGIN_CLR_CLEANUP is reported.
 * The hosts stop before this returns (a busy host throws, unless `owner` is given: it then finishes the steps it runs and
 * stops after the last one, and only then is the directory removed); the returned promise settles once the directory is removed or
 * its removal failed (reported as PLUGIN_CLR_CLEANUP), and never rejects. A removal a held file refuses is retried while
 * other work runs; refusals lasting CLR_RELEASE_HELD_NOTICE_MS are reported once as PLUGIN_CLR_CLEANUP_HELD. A caller that
 * must not wait (a request) passes `owner`, the runtime map the runtime left; the owner's close awaits settleClrReleases.
 * `removeDirectory` is one removal attempt and `now` the clock.
 */
export function releaseClrRuntime(
  runtime,
  {
    liveRuntimes = [],
    diagnostic = () => {},
    closeHostPool = closeClrHostPool,
    removeDirectory = removeDirectoryOnce,
    now = Date.now,
    owner,
  } = {},
) {
  const release = startRelease(runtime, { liveRuntimes, diagnostic, closeHostPool, removeDirectory, now, owner });
  if (owner) {
    if (!ownedReleases.has(owner)) ownedReleases.set(owner, new Set());
    const pending = ownedReleases.get(owner);
    pending.add(release);
    release.then(() => pending.delete(release));
  }
  return release;
}
function startRelease(runtime, { liveRuntimes, owner, ...options }) {
  const directory = runtime.directory;
  if (liveRuntimes.some((other) => other.directory === directory)) return Promise.resolve();
  if (releasedDirectories.has(directory)) return releasedDirectories.get(directory);
  if (!owner || !pooledHosts.get(directory)?.active) return closeAndRemove(runtime, options);
  // A step still runs in the host: it keeps its version, as natively, and the last one to return closes the host. Until
  // then the directory is listed as released, so a new registration of the same bytes prepares its own.
  const { promise, resolve } = Promise.withResolvers();
  releasedDirectories.set(directory, promise);
  const closeWhenIdle = () => {
    const host = pooledHosts.get(directory);
    if (host?.active) {
      host.onIdle = closeWhenIdle;
      return;
    }
    releasedDirectories.delete(directory);
    try {
      resolve(closeAndRemove(runtime, options));
    } catch (error) {
      reportSafely(options.diagnostic, {
        code: 'PLUGIN_CLR_CLEANUP',
        message: 'CLR host of a released runtime was not closed: ' + error.message,
      });
      resolve();
    }
  };
  closeWhenIdle();
  return promise;
}
function closeAndRemove(runtime, { diagnostic, closeHostPool, removeDirectory, now }) {
  const directory = runtime.directory;
  const { allAbsenceVerified } = closeHostPool({ runtime, diagnostic });
  if (!allAbsenceVerified) {
    diagnostic({
      code: 'PLUGIN_CLR_CLEANUP',
      message: 'CLR host not verified stopped; runtime cache directory kept: ' + path.basename(directory),
    });
    return Promise.resolve();
  }
  if (!isOwnedCacheDirectory(runtime)) return Promise.resolve();
  // A directory whose removal failed stays listed, so it is never used again.
  const held = () =>
    reportSafely(diagnostic, {
      code: 'PLUGIN_CLR_CLEANUP_HELD',
      message:
        'CLR runtime cache directory held by another process; removal is retried until the guard: ' +
        path.basename(directory),
    });
  const removal = removeReleasedDirectory(directory, { remove: removeDirectory, now, held }).then(
    () => {
      releasedDirectories.delete(directory);
      releaseClrDirectory(directory);
    },
    (error) =>
      reportSafely(diagnostic, {
        code: 'PLUGIN_CLR_CLEANUP',
        message: 'CLR runtime cache cleanup failed: ' + error.code,
      }),
  );
  releasedDirectories.set(directory, removal);
  return removal;
}
function isOwnedCacheDirectory(runtime) {
  try {
    const directory = syncFs.realpathSync.native(runtime.directory);
    const cacheRoot = syncFs.realpathSync.native(runtime.descriptor.cacheRoot);
    return path.dirname(directory) === cacheRoot && path.basename(directory).startsWith('clr-');
  } catch {
    return false; // A directory that is already gone, or that cannot be resolved, is not removed.
  }
}
// A host reports its exit as a session-level `host-exited` packet. Per-invocation lines stay in their backlog; a session
// whose exit was reported is stopped and leaves the pool.
function drainSessionPackets(session, kind = 'host-exited') {
  const flag = kind === 'host-exited' ? 'hostExited' : 'hostProcessExited';
  while (!session[flag]) {
    const packet = receiveMessageOnPort(session.port1);
    if (!packet) return false;
    keepSessionPacket(session, packet.message);
  }
  return true;
}
// Session-level packets carry no invocation id: they are kept on the session, so the stop that follows still sees them.
function keepSessionPacket(session, message) {
  if (message.kind === 'host-exited') Object.assign(session, { hostExited: true, startFailure: message.startFailure });
  else if (message.kind === 'worker-failed') session.workerError ??= message;
  else if (message.kind === 'ready') session.ready = true;
  else if (message.kind === 'host-process-exited') session.hostProcessExited = true;
  else session.backlog?.get(message.invocationId)?.push(message);
}
function pooledHostGone({ pid, startFailure }) {
  if (startFailure?.code === 'LocalPluginParentUnavailable')
    return new DataError(startFailure.message, 409, startFailure.code);
  if (startFailure?.code === 'LocalPluginHostUnavailable')
    return new DataError(startFailure.message, 503, startFailure.code);
  return pid
    ? new DataError(SANDBOX_WORKER_CRASH.message, 400, 'LocalPluginHostExited', {
        innerCode: SANDBOX_WORKER_CRASH.code,
      })
    : new DataError('Owned pooled CLR host could not start.', 503, 'LocalPluginHostUnavailable');
}
function drainPooledSessions(diagnostic = () => {}) {
  const sessions = [...pooledHosts.values()];
  // An active listener owns the startup packets and the individual failure (including a timeout).
  // Another request checking the pool must not consume them before the invocation resumes.
  for (const session of sessions)
    if (
      !session.active &&
      (drainSessionPackets(session) || session.workerError || session.workerExitCode !== undefined)
    )
      stopClrHost(session, diagnostic, { failed: true });
}
/** The number of pooled hosts that run one of `runtimes`. */
export function clrHostCount(runtimes) {
  const directories = new Set([...runtimes].map((runtime) => runtime.directory));
  return [...pooledHosts.values()].filter((session) => directories.has(session.runtimeDirectory)).length;
}
export function clrHostPoolStatus() {
  drainPooledSessions();
  return [...pooledHosts.values()].map((session) => ({
    pid: session.pid ?? null,
    session: session.serial,
    active: session.active > 0,
  }));
}
function workerFault(cause, message = cause?.message ?? String(cause)) {
  const fault = new DataError(message, 503, 'LocalPluginHostUnavailable');
  if (cause?.stack) fault.stack += '\nCaused by: ' + cause.stack;
  return fault;
}
// How a start that a policy or an antivirus forbids fails; the system's error names no program.
const REFUSED_START_CODES = new Set(['EACCES', 'EPERM', 'UNKNOWN']);
/**
 * The fault of a worker that failed. A host the system did not start names the program: the launcher (dotnet), or the
 * compiled .NET Framework host, which is a new, unsigned program that a policy can block. The fault reaches API callers,
 * and Node puts the whole path into some of these errors (`spawn <path> EACCES`): it is worded from the code, and only the
 * diagnostic has the path.
 */
function hostWorkerFault(cause, { executable, launcher }, diagnostic) {
  if (!cause?.code || !String(cause.syscall).startsWith('spawn')) return workerFault(cause);
  const program = launcher ?? executable,
    blocked = !launcher && REFUSED_START_CODES.has(cause.code);
  const message = (name) =>
    `spawn ${cause.code}: the system ${blocked ? 'refused to' : 'did not'} start ${name}.` +
    (blocked ? ' An application control policy or an antivirus may block this program.' : '');
  diagnostic({ code: 'PLUGIN_CLR_HOST_REFUSED', severity: 'error', message: message(program) });
  return workerFault(cause, message(path.basename(program)));
}

function startClrWorker(pooled, data) {
  const { port1, port2 } = new MessageChannel();
  const flags = new Int32Array(new SharedArrayBuffer(4));
  const channel = { port1, flags };
  const wake = () => {
    Atomics.store(flags, 0, 1);
    Atomics.notify(flags, 0);
  };
  try {
    const monitor = new URL('./plugin-clr-worker-monitor.mjs', import.meta.url);
    syncFs.accessSync(monitor, syncFs.constants.R_OK);
    const options = {
      execArgv: ['--import', monitor.href],
      workerData: { ...data, parentProcessId: process.pid, port: port2, signal: flags.buffer },
      transferList: [port2],
    };
    channel.worker = pooled
      ? new Worker(new URL('./plugin-clr-pool-worker.mjs', import.meta.url), options)
      : new Worker(new URL('./plugin-clr-worker.mjs', import.meta.url), options);
    channel.worker.on('error', (error) => {
      channel.workerError ??= error;
      wake();
    });
    channel.worker.once('exit', (code) => {
      // The child's own exit or a result can still be queued. Drain those before interpreting the worker exit.
      channel.workerExitCode = code;
      wake();
    });
    return channel;
  } catch (error) {
    port1.close();
    port2.close();
    throw workerFault(error);
  }
}
/** One long-lived host per prepared runtime, shared by its types, steps, messages and depths: assembly static state
 * survives between executions as in the native sandbox worker (native sandbox constructedInDomain under one
 * domainStamp; depth: nested steps run in the caller's process). Each execution constructs a new plug-in instance. */
function* executePooledClr(runtime, input, options, checkedSession, verified) {
  const key = runtime.directory;
  if (pluginExecutionDepth() + 1 > pluginDepthLimit()) throw pluginDepthFault();
  drainPooledSessions(options.diagnostic);
  let session = pooledHosts.get(key);
  // Draining can retire a stale host. Its cached digests cannot supply a new host's execution copy.
  if (session !== checkedSession) verified = verifyClrRuntimeFiles(runtime, options.diagnostic, session);
  if (!session) {
    // ponytail: past 32 hosts an idle one is replaced; active hosts are bounded by the depth cap, so none waits.
    if (pooledHosts.size >= 32) {
      const idle = [...pooledHosts.values()].find((host) => !host.active);
      if (idle) stopClrHost(idle, options.diagnostic);
    }
    const directory = makeExecutionDirectory(runtime, 'clr-pool-', options.diagnostic);
    const snapshot = {
      directory,
      executable: path.join(directory, path.basename(runtime.executable)),
      assembly: path.join(directory, path.basename(runtime.assembly)),
    };
    try {
      for (const file of verified) writeExecutionCopy(directory, file, options.diagnostic);
      session = startClrWorker(true, {
        executable: snapshot.executable,
        launcher: hostLauncher(runtime),
        label: runtime.hostLabel?.() ?? null,
      });
    } catch (error) {
      removePooledSnapshot(directory, verified, options.diagnostic);
      throw error;
    }
    session.worker.unref();
    session.port1.unref();
    pooledSessionCount += 1;
    Object.assign(session, {
      key,
      serial: pooledSessionCount,
      runtimeDirectory: runtime.directory,
      snapshot,
      files: verified.map((file) => ({ name: file.name })),
      ready: false,
      active: 0,
      backlog: new Map(),
    });
    pooledHosts.set(key, session);
  }
  // The opened execution copy remains immutable and gets checked independently
  // of the source/compiled runtime checks above on every reused invocation.
  verifyPooledSnapshot(session, verified, options.diagnostic);
  return yield* executeClrSnapshot(runtime, input, options, session.snapshot, session);
}
const requestNameOf = (message) =>
  message.method === 'Execute' ? message.arguments?.[0]?.requestName : message.method;

// What a missing row's fault says of the call that a plug-in at this Depth made; null for another call than a Retrieve.
const retrieveFacts = (message, context) =>
  requestNameOf(message) === 'Retrieve'
    ? {
        depth: Number(context?.Depth ?? 1) + 1,
        requestId: currentRequest()?.requestId ?? context?.RequestId?.value,
      }
    : null;

// The error details, trace text and annotations a failed run answers with, as a JavaScript handler's fault carries them
// (plugin-fault.mjs). A fault of a service call that the plug-in lets out keeps the details the call gave.
function failureAnswer(message, innerCode, plugin, asynchronous) {
  const authored =
    message.pluginException === true || message.exceptionType === 'Microsoft.Xrm.Sdk.InvalidPluginExecutionException';
  const text = message.message;
  if (!authored && Number.isInteger(message.errorCode)) {
    const letOut = letOutFault({ code: innerCode, message: text, errorDetails: message.exceptionDetails }, plugin);
    if (letOut || innerCode !== '0x80040265') return letOut;
  }
  if (innerCode === '0x80040265') {
    const { errorCode, operationStatus } = message;
    return pluginFailure(
      {
        message: text,
        errorCode,
        operationStatus,
        pluginFault: 'InvalidPluginExecutionException',
        // The status of an asynchronous step's exception is not recorded: its job keeps the code of any other one.
        httpStatus: asynchronous ? null : message.httpStatus,
      },
      plugin,
      0,
    ).details;
  }
  return innerCode === '0x80040224' && message.duringPluginExecute === true
    ? pluginFailure({ message: text }, plugin, 0).details
    : null;
}

/* NOSONAR */ function* executeClrSnapshot(
  runtime,
  input,
  { store, diagnostic, constructorConfiguration, hostExitGuardMs, awaitIo, independentSdkCalls, assemblyId },
  snapshot,
  session,
) {
  // Checked before any host is started: a call past the depth limit must not start one.
  if (pluginExecutionDepth() + 1 > pluginDepthLimit()) throw pluginDepthFault();
  const sdkParentContext = selectSdkEntryParent(clrSdkEntryContext(input), input.sdkFrameworkSource);
  const timeout = clrTimeout(runtime.descriptor);
  const credentials = companionReader(store?.companionScope);
  const invocationId = session ? randomUUID() : null;
  const invocation = {
    ...input,
    inputParameters: input.inputParameters ?? { $type: 'ParameterCollection', values: {} },
    outputParameters: input.outputParameters ?? { $type: 'ParameterCollection', values: {} },
    sharedVariables: input.sharedVariables ?? { $type: 'ParameterCollection', values: {} },
    outboundRewrites: store?.pluginOutbound?.rewrites ?? [],
    assembly: snapshot.assembly,
    exactAssemblies: runtime.exactAssemblies ?? [],
    anyVersionAssemblies: runtime.anyVersionAssemblies ?? [],
    typeName: runtime.descriptor.typeName,
    debug: runtime.descriptor.debug === true,
    ...runtimeConstructorSettings(
      store,
      input.context?.OwningExtension?.id,
      constructorConfiguration,
      runtime.descriptor,
      { mainOperation: Number(input.context?.Stage) === 30 },
    ),
  };
  const channel =
    session ??
    startClrWorker(false, {
      executable: snapshot.executable,
      launcher: hostLauncher(runtime),
      input: invocation,
      timeout,
      label: runtime.hostLabel?.() ?? null,
    });
  const { worker, port1, flags } = channel;
  if (session) {
    session.active++;
    session.backlog.set(invocationId, []);
    port1.postMessage({
      kind: 'invoke',
      invocationId,
      input: invocation,
      timeout,
      debuggedHost: runtime.descriptor.debuggedHost === true,
    });
  }
  // The step's time starts when its host is ready to serve (the worker arms its own timer then), not while it starts.
  let ready = session ? session.ready : false;
  let deadline = ready ? Date.now() + timeout + 1000 : Date.now() + CLR_HOST_START_GUARD_MS;
  // A step that outlives its deadline is the platform's unhandled timeout fault (400 0x80040224, the message names the type),
  // as for a custom API (plugin-fault.mjs); the code stays LocalPluginTimeout for local callers.
  const traces = [];
  const faultedPlugin = () => {
    const owner = input.context?.OwningExtension;
    return {
      name: owner?.name,
      id: owner?.id,
      type: runtime.descriptor.typeName,
      assembly:
        pluginAssemblyName(store, { assemblyId, assemblyName: input.expectedAssemblyName }) ??
        path.win32.basename(runtime.descriptor.assembly ?? '', '.dll'),
      traces,
      label: owner?.name ?? '',
      stage: input.context?.Stage,
      depth: input.context?.Depth,
    };
  };
  const timedOut = () => {
    const failure = pluginFailure({ timedOut: true }, faultedPlugin(), timeout);
    failure.code = 'LocalPluginTimeout';
    return failure;
  };
  let calls = 0,
    result,
    ownedPid = session?.pid,
    completed = false,
    answered = false;
  // A shared host carries the lines of every invocation in flight: the nested one reads them all and keeps an outer
  // invocation's lines (from threads it left running) for that invocation's own loop.
  const next = () => {
    const own = session?.backlog.get(invocationId);
    if (own?.length) return { message: own.shift() };
    for (;;) {
      const packet = receiveMessageOnPort(port1);
      if (!packet) break;
      const id = packet.message.invocationId;
      if (packet.message.kind === 'worker-failed') {
        keepSessionPacket(channel, packet.message);
        break;
      }
      if (!session || ['owned-child', 'ready'].includes(packet.message.kind) || id === invocationId) return packet;
      keepSessionPacket(channel, packet.message);
    }
    return undefined;
  };
  enterPluginExecution();
  if (awaitIo && session) worker.ref();
  try {
    if (awaitIo && !independentSdkCalls) store?.isolatePluginTransaction?.();
    while (!result) {
      // Concurrent calls can enter while one host starts. Whichever receives the session's startup
      // packets publishes them for the other invocations before it yields again.
      ownedPid ??= session?.pid;
      if (!ready && session?.ready) {
        ready = true;
        deadline = Date.now() + timeout + 1000;
      }
      let packet;
      while ((packet = next())) {
        const message = credentials ? credentials.redact(packet.message) : packet.message;
        if (message.kind === 'owned-child') {
          if (!Number.isInteger(message.pid) || message.pid <= 0)
            fail('Invalid owned CLR process.', 'LocalPluginProtocol', 500);
          ownedPid = message.pid;
          channel.pid = ownedPid;
          diagnostic({ code: 'PLUGIN_CLR_HOST_STARTED', pid: ownedPid, pooled: Boolean(session) });
        } else if (message.kind === 'ready') {
          ready = true;
          deadline = Date.now() + timeout + 1000;
          if (session) session.ready = true;
          diagnostic({ code: 'PLUGIN_CLR_HOST_READY', pid: ownedPid, pooled: Boolean(session) });
        } else if (message.kind === 'debug-wait') {
          if (runtime.descriptor.debug !== true || message.pid !== ownedPid)
            fail('Unexpected CLR debugger gate.', 'LocalPluginProtocol', 500);
          diagnostic({ code: 'PLUGIN_CLR_DEBUG_WAIT', pid: ownedPid, typeName: runtime.descriptor.typeName });
          const label = runtime.hostLabel?.() ?? null;
          const labelArgument = label ? ` --label ${label}` : '';
          process.stderr.write(
            `Mirage plug-in debugger: attach to paqvilo-plugin-host.exe PID ${ownedPid}${labelArgument} (${runtime.descriptor.typeName}). Waiting before plug-in construction; local debug deadline is 30 minutes.\n`,
          );
        } else if (message.kind === 'rpc') {
          let value, error;
          try {
            calls++;
            const call = () =>
              dispatchSdkCall({
                store,
                awaitIo,
                assemblyId: assemblyId ?? runtime.uploaded?.assemblyId,
                sdkParentContext,
                profile: runtime.descriptor.serviceProfile,
                callerProfiles: runtime.descriptor.sdkCallerProfiles,
                sdkFromSandbox: true,
                invokingUserId: input.context?.UserId?.value,
                initiatingUserId: input.context?.InitiatingUserId?.value,
                message,
                diagnostic,
              });
            value = yield* awaitPluginIo(independentSdkCalls ? independentSdkRequest(store, message, call) : call());
            if (credentials) value = credentials.sdkValue(message, value);
          } catch (cause) {
            error = { code: cause.code ?? 'LocalPluginSdkError', message: cause.message };
            if (cause.code === 'LocalPluginTagDuplicate') error.clrExceptionType = 'System.ArgumentException';
            else {
              const fault = sdkFault(cause, retrieveFacts(message, input.context), store.clock.now());
              if (fault) error.organizationServiceFault = fault;
            }
          }
          port1.postMessage({ kind: 'rpc-answer', call: message.call, value, error, invocationId });
        } else if (message.kind === 'trace') {
          if (typeof message.message !== 'string') fail('CLR trace is not text.', 'LocalPluginOutputLimit', 413);
          traces.push(message.message);
          diagnostic({ code: 'PLUGIN_CLR_TRACE', severity: 'info', message: message.message });
          // ITracingService: an event on the current (plugin-step) span.
          store?.traces?.current()?.event('trace', { message: message.message });
        } else if (message.kind === 'outbound-denied') {
          const owner = input.context?.OwningExtension;
          diagnostic({
            code: 'PLUGIN_CLR_OUTBOUND_DENIED',
            stepId: owner?.id,
            typeName: runtime.descriptor.typeName,
            message: (owner?.name || runtime.descriptor.typeName) + ': ' + message.message,
          });
        } else if (message.kind === 'telemetry') {
          // ILogger entries (native SandboxPluginEmptyLogger): local telemetry, never the plug-in trace log.
          if (typeof message.message !== 'string') fail('CLR telemetry is not text.', 'LocalPluginOutputLimit', 413);
          diagnostic({
            code: 'PLUGIN_CLR_TELEMETRY',
            severity: 'info',
            level: String(message.level ?? ''),
            message: message.message,
          });
          store?.traces
            ?.current()
            ?.event('telemetry', { level: String(message.level ?? ''), message: message.message });
        } else if (message.kind === 'failure') {
          if (message.code === 'LocalPluginTimeout') throw timedOut();
          if (message.code === 'LocalPluginParentUnavailable') fail(message.message, message.code);
          if (message.code === 'LocalPluginHostUnavailable') throw new DataError(message.message, 503, message.code);
          // A plug-in's own failure leaves its host healthy; a worker failure (exit, protocol) has already closed it.
          answered = !String(message.code).startsWith('LocalPlugin') || message.code === 'LocalPluginSdkUnsupported';
          if (message.code === 'LocalPluginHostExited')
            throw new DataError(SANDBOX_WORKER_CRASH.message, 400, 'LocalPluginHostExited', {
              innerCode: SANDBOX_WORKER_CRASH.code,
            });
          const details = {
            sourceException: {
              type: message.exceptionType ?? null,
              duringPluginExecute: message.duringPluginExecute === true,
              errorCode: message.errorCode ?? null,
              operationStatus: message.operationStatus ?? null,
              exceptionDetails: message.exceptionDetails ?? null,
            },
          };
          // An InvalidPluginExecutionException is 0x80040265 whatever code (12345, 0x80040216, a coded Delete step fault, a
          // coded custom API fault for its caller and a calling plug-in) or OperationStatus it authors (native faults,
          // catchCoded and traceFaults captures); the authored code stays in sourceException. A rethrown
          // OrganizationServiceFault keeps its own code.
          if (Number.isInteger(message.errorCode))
            details.innerCode =
              message.pluginException === true ||
              message.exceptionType === 'Microsoft.Xrm.Sdk.InvalidPluginExecutionException'
                ? '0x80040265'
                : '0x' + (message.errorCode >>> 0).toString(16).padStart(8, '0');
          else if (
            message.duringPluginExecute === true &&
            message.code === 'PluginValidation' &&
            message.pluginException !== true
          )
            details.innerCode = '0x80040224';
          // An uploaded assembly whose type cannot be loaded or constructed fails as a plug-in that cannot load
          // (plugin-uploaded.mjs): the unhandled 0x80040224 fault naming the type and assembly.
          else if (
            runtime.uploaded &&
            message.duringPluginExecute !== true &&
            message.code === 'PluginValidation' &&
            message.pluginException !== true
          ) {
            details.innerCode = '0x80040224';
            message.message = `Unable to load plug-in type '${runtime.descriptor.typeName}' from assembly '${path.win32.basename(runtime.descriptor.assembly, '.dll')}': ${message.message}`;
          }
          Object.assign(details, failureAnswer(message, details.innerCode, faultedPlugin(), input.context?.Mode === 1));
          throw new DataError(
            message.message,
            400,
            details.innerCode === '0x8009000c' ? 'PluginTransactionAborted' : (message.code ?? 'PluginValidation'),
            details,
          );
        } else if (message.kind === 'result') {
          result = message;
          break;
        } else fail('Unknown CLR protocol result.', 'LocalPluginProtocol', 500);
      }
      if (result) break;
      if (channel.workerError)
        throw hostWorkerFault(
          channel.workerError,
          { executable: snapshot.executable, launcher: hostLauncher(runtime) },
          diagnostic,
        );
      if (session?.dead) throw session.dead;
      // A pooled host gone before its process was reported never started: as for a fresh host, that is 503.
      if (session?.hostExited) throw pooledHostGone(session);
      if (channel.workerExitCode !== undefined)
        throw workerFault(new Error(`CLR worker ended unexpectedly (exit code ${channel.workerExitCode}).`));
      if (Date.now() > deadline)
        throw ready ? timedOut() : new DataError('Owned CLR host did not start.', 503, 'LocalPluginHostUnavailable');
      if (awaitIo) {
        const waiting = Atomics.waitAsync(flags, 0, 0, 20);
        if (waiting.async) yield waiting.value;
      } else designedWait(() => Atomics.wait(flags, 0, 0, 20));
      Atomics.store(flags, 0, 0);
    }
    completed = true;
  } finally {
    leavePluginExecution();
    if (session) {
      session.active--;
      if (!session.active) worker.unref();
      session.backlog.delete(invocationId);
      if (!completed && !answered && !session.dead) stopClrHost(session, diagnostic, { failed: true });
      if (!session.active) session.onIdle?.();
    } else {
      // The worker kills its host through the process handle it holds, as for a pooled host.
      port1.postMessage({ kind: 'cancel' });
      snapshot.hostStopped = closeFreshHostPort(channel, diagnostic, hostExitGuardMs);
      // The host runs from the runtime's own executable: its runtime is kept while it may still run.
      if (!snapshot.hostStopped) rememberUnverifiedHost({ runtimeDirectory: runtime.directory, pid: ownedPid });
    }
  }
  return {
    ...result,
    provenance: runtime.provenance,
    sdkCalls: calls,
    executionMode: session ? 'pooled-fresh-instance' : 'fresh-host',
  };
}
/** A registered image of a row as a step receives it, with the formatted values of formatUserId. */
export function pluginImage(store, entity, row, registration, formatUserId) {
  if (!row) return null;
  /* NOSONAR */ const { formattedValues: _, ...value } = recordToSdkEntity(store, entity, imageAttributes(row), {
    // PreBusinessEntity names its attributes exactly, also none.
    allColumns: !registration.exact && !registration.attributes?.length,
    columns: registration.attributes ?? [],
    image: true,
  });
  const formattedValues = pipelineFormattedValues(store, entity, value, {
    userId: formatUserId,
    retrieved: true,
    currencyId: row.transactioncurrencyid,
  });
  return Object.keys(formattedValues).length ? { ...value, formattedValues } : value;
}
/**
 * The SYSTEM user a native Delete executes as: its main operation and its PreOperation, PostOperation and asynchronous
 * steps. PreValidation (stage 10) runs as the caller, and so does a Delete a plug-in issued. Null when the caller applies.
 * Shared by the CLR, JavaScript handler and web hook contexts.
 */
export function deleteExecutionUser(store, operation, stage) {
  if (operation !== 'delete' || stage === 10 || store.pluginParentContext || pluginInvocationSdkParent(store))
    return null;
  return store.tableRows('systemuser').find((row) => row.fullname === 'SYSTEM')?.systemuserid ?? null;
}
/* NOSONAR: single-pass routine, splitting it would change shared state */ export function clrContext({
  runtime,
  store,
  step,
  entity,
  operation,
  stage,
  target,
  record,
  previous,
  frame,
  depth,
  bridged = false,
}) {
  // A message an internal platform stage issues (plugin-internal-stage.mjs) sees the issuing operation's PreOperation
  // context, as a PreOperation step would see it then, reported as that stage: built once, kept for later stages.
  const internal = !frame.internalParentBuilt && internalStageSource(record);
  if (internal) {
    const issuing = clrContext({
      runtime,
      store,
      step: internal.step ?? { ...internalStepReference(internal.owner, internal.message), contract: { mode: 0 } },
      entity: internal.entity,
      operation: internal.operation,
      stage: 20,
      target: internal.target,
      record: internal.record,
      previous: internal.previous ?? null,
      frame: internal.frame,
      depth,
    });
    let parentContext = internalStageContext(clrSdkEntryContext(issuing), internal.stage, internal.userId);
    // A CreateMultiple's issuing record context sits under the bulk message's PreOperation context reported as stage
    // 25 (native currency): the last CreateMultiple/20 step's view, with the request's Targets, as the caller's user.
    if (internal.bulk) {
      const bulkIssuing = clrContext({
        runtime,
        store,
        step: internal.bulk.step ?? {
          ...internalStepReference(internal.owner, 'CreateMultiple'),
          contract: { mode: 0 },
        },
        entity: internal.entity,
        operation: 'createmultiple',
        stage: 20,
        target: {},
        record: internal.bulk.record,
        previous: null,
        frame: internal.bulk.frame,
        depth,
      });
      parentContext = {
        ...parentContext,
        values: { ...parentContext.values, ParentContext: internalStageContext(clrSdkEntryContext(bulkIssuing), 25) },
      };
    }
    frame.delegatedParentContext = parentContext;
    frame.internalParentBuilt = true;
  }
  const descriptor = runtime.descriptor,
    context = descriptor.context,
    parent = frame.delegatedParentContext ?? store.pluginParentContext ?? pluginInvocationSdkParent(store),
    primary = entity && !(frame.customApi && entity === 'none') ? store.resolveMapping(entity).idColumn : null;
  let contextDepth;
  if (frame.exactDepth) contextDepth = frame.delegatedDepth;
  else if (frame.delegatedParentContext)
    contextDepth = Math.max(
      depth,
      pluginInvocationDepth(store) + 1,
      frame.delegatedDepth ?? 0,
      frame.operationDepth ?? 0,
    );
  else
    contextDepth = Math.max(
      depth,
      pluginInvocationDepth(store) + 1,
      frame.operationDepth ?? 0,
      parent ? Number(parent.values.Depth) + 1 : 0,
    );
  const workflowParent = frame.delegatedParentContext ? null : workflowOperationParent(store, contextDepth),
    // An asynchronous step's SDK request has no ParentContext (asyncOriginParent).
    chainParent = workflowParent ?? (parent?.rootOrigin ? null : parent || null);
  // An asynchronous step is no operation: the write that queued it has passed the limit of its own chain.
  if ((step.contract?.mode ?? 0) !== 1 && contextDepth > pluginDepthLimit()) throw pluginDepthFault();
  const preValidationParent =
    stage !== 10 &&
    (step.contract?.mode ?? 0) === 0 &&
    ['create', 'update', 'delete', 'createmultiple', 'updatemultiple'].includes(operation) &&
    frame.preValidationContext;
  if (preValidationParent && !frame.preValidationSharedDetached) {
    const prior = frame.sharedVariables?.values ?? {};
    frame.sharedVariables = {
      $type: 'ParameterCollection',
      values: Object.hasOwn(prior, 'tag') ? { tag: prior.tag } : {},
    };
    frame.preValidationSharedDetached = true;
  }
  // FormattedValues are the calling user's (plugin-formatted-values.mjs).
  const formatUserId =
    store.pluginExecutionUserId ??
    frame.callerIdentity?.systemUserId ??
    context.executionUserId ??
    descriptor.serviceProfile.userId;
  const image = (row, registration) => pluginImage(store, entity, row, registration, formatUserId);
  const asynchronous = (step.contract?.mode ?? 0) === 1,
    crud = ['create', 'update', 'delete'].includes(operation),
    bulk = writesTargets(operation),
    primaryNameOn = primaryNameSide(operation),
    nameColumn = primary ? store.resolveMapping(entity).nameColumn : null;
  // The platform's own image for asynchronous registrations: the row's primary name and key, from the row before the
  // operation for Delete and Assign (native crud, sdkMessages).
  const asyncPrimaryName = (row) => {
    if (!row || !nameColumn) return null;
    const columns = [nameColumn, primary];
    return recordToSdkEntity(store, entity, primaryNameAttributes(row, nameColumn, primary), {
      allColumns: false,
      columns,
    });
  };
  // The row a registered image holds: the record of its message property (Merge SubordinateId: the subordinate row,
  // native mergeAccount), else the message's own record (Target).
  const imageRow = (registration, row, post) => {
    const rows = registration.messagePropertyName && frame.imageRows?.[registration.messagePropertyName];
    if (!rows) return row;
    if (post) return rows.record;
    return rows.previous;
  };
  const collectImages = (registrations, post, target) => {
    for (const registration of registrations) {
      const row = imageRow(registration, post ? record : previous, post);
      if ((post ? [1, 2] : [0, 2]).includes(registration.type) && row)
        target[registration.alias || registration.name] = image(row, registration);
    }
    return target;
  };
  const postAvailable = stage === 40 && operation !== 'delete';
  const preImages = collectImages(step.images ?? [], false, {}),
    postImages = postAvailable ? collectImages(step.images ?? [], true, {}) : {};
  // A bulk-origin *Multiple step's own collections hold no primary-name image (native bulk); its Context4 sets do.
  // A single-origin *Multiple lane names its one target's row (native crud ev 1648/1653).
  const laneRow = () => {
    const id = frame.targets?.[0]?.id ?? record?.bulkIds?.[0];
    return (
      (primaryNameOn === 'pre' ? frame.previousRecords?.[0] : frame.records?.[0]) ??
      store.tableRows(entity).find((row) => canon(row[primary]) === canon(id))
    );
  };
  if (asynchronous && primaryNameOn && !(bulk && frame.bulkOrigin)) {
    let sourceRow;
    if (bulk) sourceRow = laneRow();
    else if (primaryNameOn === 'pre') sourceRow = previous;
    else sourceRow = record;
    const name = asyncPrimaryName(sourceRow);
    if (name) (primaryNameOn === 'pre' ? preImages : postImages)[PRIMARY_NAME_IMAGE] = name;
  }
  // IPluginExecutionContext4 collections: the stage's image set as this step sees it (runPluginPhase stageImages,
  // plugin-images.mjs stageImageSet); without one, the step's own registrations. Each entry is rendered from the row
  // before the operation (pre) or the saved row (post, PostOperation only).
  const stageSet = (viewStage) =>
    frame.stageImages?.[viewStage] ??
    (viewStage === stage
      ? stageImageSet({
          stage,
          steps: [{ images: step.images ?? [], asynchronous }],
          primaryName: primaryNameOn,
        })
      : { pre: {}, post: {} });
  const renderImage = (source, row, post) => {
    if (!row) return null;
    if (source.platform === PRIMARY_NAME_IMAGE) return asyncPrimaryName(row);
    if (source.platform === BUSINESS_ENTITY_IMAGE) return image(row, { attributes: source.attributes, exact: true });
    return image(imageRow(source, row, post), source);
  };
  const renderImages = (entries, row, post = false) =>
    Object.fromEntries(
      Object.entries(entries ?? {})
        .map(([alias, source]) => [alias, renderImage(source, row, post)])
        .filter(([, value]) => value),
    );
  // One collection per record: a single-record message has one, a *Multiple message one per target; none when every
  // set is empty (native crud and bulk: [] before PostOperation and without registered or platform images).
  const imageArray = (sets) => ({
    $type: 'EntityImageCollectionArray',
    values: sets.some((values) => Object.keys(values).length)
      ? sets.map((values) => ({ $type: 'EntityImageCollection', values }))
      : [],
  });
  const stageCollection = (viewStage, post) => {
    const set = stageSet(viewStage),
      postRows = viewStage === 40 && operation !== 'delete';
    if (bulk)
      return imageArray(
        (frame.targets ?? []).map((_, index) => {
          if (!post) return renderImages(set.pre, frame.previousRecords?.[index]);
          if (!postRows) return {};
          return renderImages(set.post, frame.records?.[index], true);
        }),
      );
    if (!post) return imageArray([renderImages(set.pre, previous)]);
    if (!postRows) return imageArray([{}]);
    return imageArray([renderImages(set.post, record, true)]);
  };
  const messageName =
    frame.customApi?.name ??
    {
      retrievemultiple: 'RetrieveMultiple',
      createmultiple: 'CreateMultiple',
      updatemultiple: 'UpdateMultiple',
      upsertmultiple: 'UpsertMultiple',
      onexternalcreated: 'OnExternalCreated',
      onexternalupdated: 'OnExternalUpdated',
      onexternaldeleted: 'OnExternalDeleted',
    }[operation] ??
    // A bridged step runs the single message's pipeline under its own multiple message name.
    (bridged ? operation[0].toUpperCase() + operation.slice(1) + 'Multiple' : null) ??
    operation[0].toUpperCase() + operation.slice(1);
  const externalParameters = frame.externalEvent
    ? {
        PreImage: frame.externalEvent.previous ? recordToSdkEntity(store, entity, frame.externalEvent.previous) : null,
        ChangedFields: {
          $type: 'PrimitiveArray',
          elementType: 'String',
          values: frame.externalEvent.changedAttributes,
        },
      }
    : {};
  // A nested context clears the portal facts, except a real-time workflow's operation, which keeps its portal call's.
  const portalRequest = frame.portalRequest === true && (!parent || frame.portalInherited === true),
    portalContactId =
      portalRequest && uuid.test(frame.portalContactId ?? '')
        ? frame.portalContactId
        : '00000000-0000-0000-0000-000000000000';
  // Identities as the platform reports them. UserId is the executing principal: an impersonating step, a nested
  // SDK service's user, else the Dataverse caller (a portal request's is the site's host application user when it
  // exists; the descriptor's identity stands in for replay callers and a portal without one). The initiating/authenticated values belong to the original caller and pass down nested contexts.
  const caller = frame.callerIdentity?.dataverse ? frame.callerIdentity : null,
    user = (id) =>
      id
        ? store
            .tableRows('systemuser')
            .find((row) => String(row.systemuserid).toLowerCase() === String(id).toLowerCase())
        : null,
    inherited = (key) => parent?.values?.[key],
    guidOf = (value) => value?.value ?? value ?? null,
    empty = '00000000-0000-0000-0000-000000000000';
  const callerUserId =
      deleteExecutionUser(store, operation, stage) ??
      store.pluginPlatformUserId ??
      store.pluginExecutionUserId ??
      caller?.systemUserId ??
      // A portal request: the site's host application user (plugin-portal-caller.mjs, hosted F2).
      frame.portalCallerUserId ??
      context.executionUserId ??
      descriptor.serviceProfile.userId,
    executionUserId = step.impersonatingUserId ?? callerUserId,
    // A plug-in's SDK call runs as its service's user, which is also the nested contexts' InitiatingUserId (recorded native
    // sdkSurface and readNested: SYSTEM for CreateOrganizationService(null), the caller for Guid.Empty).
    initiatingUserId =
      store.pluginExecutionUserId ??
      guidOf(inherited('InitiatingUserId')) ??
      caller?.systemUserId ??
      frame.portalCallerUserId ??
      context.initiatingUserId ??
      executionUserId,
    authenticatedUserId = guidOf(inherited('AuthenticatedUserId')) ?? caller?.dataverse?.callerId ?? initiatingUserId,
    businessUnitId =
      guidOf(inherited('BusinessUnitId')) ??
      (caller || frame.portalCallerUserId
        ? guidOf(user(initiatingUserId)?.businessunitid?.id ?? user(initiatingUserId)?.businessunitid)
        : null) ??
      context.businessUnitId,
    objectId = (id) => user(id)?.azureactivedirectoryobjectid ?? empty,
    sameUser = (a, b) => a != null && b != null && String(a).toLowerCase() === String(b).toLowerCase();
  // The initiating user's application: a nested context initiated by its parent's initiating user keeps the parent's
  // (CreateOrganizationService(Guid.Empty)); the request's own acting user (also an impersonated one) reports the
  // caller's application; any other initiating user (SYSTEM, another user) its own application id, else Guid.Empty
  // (native bypassHeaders MSCRMCallerID, readNested and sdkSurface run-as contexts).
  const initiatingApplicationId =
    (sameUser(guidOf(inherited('InitiatingUserId')), initiatingUserId)
      ? inherited('InitiatingUserApplicationId')
      : undefined) ??
    typed(
      'Guid',
      (sameUser(caller?.systemUserId, initiatingUserId) ? caller?.dataverse?.appId : null) ??
        user(initiatingUserId)?.applicationid ??
        empty,
    );
  const identityFacts = {
    UserAzureActiveDirectoryObjectId: typed('Guid', objectId(executionUserId)),
    InitiatingUserAzureActiveDirectoryObjectId: typed('Guid', objectId(initiatingUserId)),
    InitiatingUserApplicationId: initiatingApplicationId,
    AuthenticatedUserId: typed('Guid', authenticatedUserId),
    // A request a plug-in issues through its IOrganizationService, and the asynchronous jobs it queues, report no user
    // agent (native depth, faults, sdkMessages and customApi, also at Depth 1); others report the caller's.
    InitiatingUserAgent:
      (frame.sdkIssued ?? Boolean(store.pluginParentContext || pluginInvocationSdkParent(store)))
        ? ''
        : (inherited('InitiatingUserAgent') ?? caller?.dataverse?.userAgent ?? null),
    EnvironmentId: context.environmentId ?? store.state?.dataverse?.environmentId ?? null,
    TenantId: typed('Guid', context.tenantId ?? store.state?.dataverse?.tenantId ?? empty),
    // True exactly when the initiating user is an application user (native: every context of native-r2).
    IsApplicationUser: context.isApplicationUser ?? Boolean(user(initiatingUserId)?.applicationid),
  };
  // The main operation populates system results once. Keep custom values and
  // subsequent PostOperation replacements across ranks for every message shape.
  frame.outputParameters ??= { $type: 'ParameterCollection', values: {} };
  initializePluginOperation(frame, store, parent, { createdOn: context.operationCreatedOn });
  // Create's PreOperation/PostOperation collection carries the platform's telemetry root (a JSON string).
  // A bulk CreateMultiple's collections have none (native bulk); each delegated Create's have.
  if (operation === 'create' && stage !== 10 && !asynchronous && !frame.telemetryRootSeeded) {
    frame.sharedVariables ??= { $type: 'ParameterCollection', values: {} };
    frame.sharedVariables.values.telemetryrootcontext ??= JSON.stringify({
      serviceRequestId: frame.requestId,
      correlationId: frame.correlationId,
      activityVector: '00',
      clientCorrelation: {
        clientPrincipalId: identityFacts.InitiatingUserAzureActiveDirectoryObjectId.value,
        clientTenantId: identityFacts.TenantId.value,
        clientAppIdId: guidOf(identityFacts.InitiatingUserApplicationId),
        organizationId: context.organizationId ?? store.state?.dataverse?.organizationId ?? empty,
      },
    });
    frame.telemetryRootSeeded = true;
  }
  if (stage === 40 && !frame.systemOutputsPopulated) {
    let values;
    if (operation === 'create') values = { id: typed('Guid', record[primary]) };
    else if (operation === 'createmultiple')
      values = { Ids: { $type: 'GuidArray', values: record.bulkIds.map((value) => typed('Guid', value)) } };
    else if (operation === 'retrieve') values = { BusinessEntity: frame.entity };
    else if (operation === 'retrievemultiple') values = { BusinessEntityCollection: frame.collection };
    else values = upsertOutputs({ store, entity, operation, record, previous, frame });
    frame.outputParameters = { $type: 'ParameterCollection', values: { ...frame.outputParameters.values, ...values } };
    frame.systemOutputsPopulated = true;
  }
  // Reads requested outside a plug-in carry the client's app-module and annotation inputs (Web API reads natively;
  // the app module is empty outside a model-driven app).
  // Explicit descriptor observations (portalInputParameters) keep precedence.
  const outsidePlugin = !store.pluginParentContext && !pluginInvocationSdkParent(store);
  // The platform's own reads (an Upsert's existence query, an N:N intersect check; frame.internalRead) carry the
  // app-module inputs, also inside a plug-in, and never IncludeAnnotations (recorded native crud, associate, sdkMessages).
  /** @type {Record<string, unknown>} */
  const readRequestParameters = Object.fromEntries(
    Object.entries(
      !outsidePlugin && !frame.internalRead
        ? {}
        : {
            ...(frame.delegatedParentContext || frame.internalRead ? {} : { IncludeAnnotations: false }),
            ...(operation === 'retrievemultiple'
              ? { AppModuleId: typed('Guid', empty), IsAppModuleContext: false }
              : {}),
          },
    ).filter(([key]) => !(portalRequest && Object.hasOwn(context.portalInputParameters ?? {}, key))),
  );
  // A Retrieve an SDK request or a platform main operation issues has the SDK input shape (recorded native async Depth 2
  // and mergeAccount reads): RelatedEntitiesQuery null, ReturnNotifications false, no IncludeAnnotations.
  const sdkShapedRead =
    operation === 'retrieve' && (frame.sdkIssued === true || !outsidePlugin || frame.platformRead === true);
  /* NOSONAR: single-pass routine, splitting it would change shared state */ const buildInputValues = () => {
    const inputValues = {
      ...(frame.requestTag === undefined || frame.inputTagConsumed ? {} : { tag: frame.requestTag }),
      ...(portalRequest ? (context.portalInputParameters ?? {}) : {}),
      ...frame.inputParameters?.values,
    };
    let operationInputs;
    if (frame.customApi) operationInputs = frame.inputParameters?.values ?? {};
    else if (frame.associationParameters != null) operationInputs = frame.associationParameters;
    else if (bulk) {
      const targets =
        stage === 40 &&
        frame.inputParametersStage === 40 &&
        frame.inputParameters?.values?.Targets?.$type === 'EntityCollection'
          ? frame.inputParameters.values.Targets.entities
          : frame.targets;
      operationInputs = {
        Targets: bulkTargetsCollection(entity, targets, { submitted: stage === 10 && !asynchronous }),
      };
    } else if (operation === 'retrievemultiple') operationInputs = { Query: frame.query, ...readRequestParameters };
    else if (operation === 'retrieve') {
      let relatedEntitiesQuery;
      if (Object.hasOwn(frame.inputParameters?.values ?? {}, 'RelatedEntitiesQuery'))
        relatedEntitiesQuery = frame.inputParameters.values.RelatedEntitiesQuery;
      else if (sdkShapedRead) relatedEntitiesQuery = null;
      else
        relatedEntitiesQuery = cloneStateData(
          frame.relatedEntitiesQuery ?? { $type: 'RelationshipQueryCollection', values: [] },
        );
      operationInputs = {
        Target: frame.retrieveTarget ?? {
          $type: 'EntityReference',
          logicalName: entity,
          id: record[primary],
        },
        ColumnSet: { $type: 'ColumnSet', ...frame.columns },
        RelatedEntitiesQuery: relatedEntitiesQuery,
      };
      if (sdkShapedRead) operationInputs.ReturnNotifications = false;
      else if (readRequestParameters.IncludeAnnotations !== undefined) {
        operationInputs.IncludeAnnotations = false;
        operationInputs.ReturnNotifications = false;
      }
    } else {
      let requestTarget;
      if (operation === 'delete') {
        requestTarget = {
          $type: 'EntityReference',
          logicalName: entity,
          id: record[primary],
        };
        if (stage === 10 && frame.targetKeyAttributes)
          requestTarget.keyAttributes = cloneStateData(frame.targetKeyAttributes);
      } else if (
        stage === 40 &&
        frame.inputParametersStage === 40 &&
        frame.inputParameters?.values?.Target?.$type === 'Entity'
      )
        requestTarget = frame.inputParameters.values.Target;
      else {
        const targetRecord = {
          ...target,
          ...(operation === 'create' && stage === 10 && Object.hasOwn(target, primary)
            ? {}
            : { [primary]: record[primary] }),
        };
        let targetColumns;
        if (operation === 'create' && stage === 10)
          targetColumns = {
            allColumns: false,
            columns: Object.keys(target ?? {}),
            submitted: true,
            target: true,
          };
        else
          targetColumns = {
            allColumns: true,
            submitted: stage === 10 && operation === 'create',
            target: true,
            postOperation: stage === 40,
          };
        requestTarget = {
          ...recordToSdkEntity(store, entity, targetRecord, targetColumns),
          id: frame.inputParameters?.values?.Target?.id ?? record[primary],
        };
      }
      operationInputs = { Target: requestTarget };
    }
    return { ...inputValues, ...operationInputs, ...externalParameters };
  };
  const primaryEntityId = () => {
    if (
      (asynchronous && frame.customApi && !frame.customApi.platformMessage) ||
      ['associate', 'disassociate'].includes(operation) ||
      (bridged && asynchronous && operation === 'delete')
    )
      return '00000000-0000-0000-0000-000000000000';
    if (primary) return record[primary] ?? '00000000-0000-0000-0000-000000000000';
    return '00000000-0000-0000-0000-000000000000';
  };
  const buildContext = () => {
    const values = {
      InterfaceVersion: runtime.provenance?.contextInterfaceVersion ?? 7,
      ...identityFacts,
      IsPortalsClientCall: portalRequest,
      PortalsContactId: typed('Guid', portalContactId),
    };
    frame.requestId ??= parent?.values?.RequestId?.value ?? randomUUID();
    values.RequestId = typed('Guid', frame.requestId);
    // Native reports 'none' for every message observed (CRUD, reads, bulk, association, named messages).
    values.SecondaryEntityName = context.secondaryEntityName ?? 'none';
    values.Stage = stage;
    values.Mode = step.contract?.mode ?? 0;
    values.Depth = contextDepth;
    values.MessageName = messageName;
    values.PrimaryEntityName = ['associate', 'disassociate'].includes(operation) ? 'none' : entity;
    values.PrimaryEntityId = typed('Guid', primaryEntityId());
    values.UserId = typed('Guid', executionUserId);
    values.InitiatingUserId = typed('Guid', initiatingUserId);
    values.OrganizationId = typed('Guid', context.organizationId ?? store.state?.dataverse?.organizationId);
    values.OrganizationName = context.organizationName ?? store.state?.dataverse?.uniqueName ?? '';
    values.BusinessUnitId = typed('Guid', businessUnitId);
    frame.correlationId ??= parent?.values.CorrelationId?.value ?? randomUUID();
    values.CorrelationId = typed('Guid', frame.correlationId);
    values.OperationId = typed('Guid', frame.operationId);
    values.OperationCreatedOn = cloneStateData(frame.createdOnWire);
    // An ExecuteMultiple request's PreValidation runs outside the caller's transaction (sdkRootOperationParent).
    values.IsInTransaction =
      stage === 10 && parent?.ownTransaction && contextDepth === Number(parent.values.Depth) + 1
        ? false
        : store.pluginInTransaction === true;
    values.IsExecutingOffline = false;
    values.IsOfflinePlayback = false;
    values.IsolationMode = step.isolationMode ?? 2;
    // Native asynchronous contexts do not name their step.
    values.OwningExtension = {
      $type: 'EntityReference',
      logicalName: 'sdkmessageprocessingstep',
      id: step.id,
      name: asynchronous ? null : step.name,
    };
    values.ParentContext = chainParent;
    values.PreEntityImagesCollection = stageCollection(stage, false);
    values.PostEntityImagesCollection = stageCollection(stage, true);
    return values;
  };
  const answer = {
    ...(frame.sdkFrameworkSource ? { sdkFrameworkSource: frame.sdkFrameworkSource } : {}),
    expectedAssemblyName: step.assemblyName ?? null,
    context: buildContext(),
    inputParameters: {
      $type: 'ParameterCollection',
      values: buildInputValues(),
    },
    outputParameters: frame.outputParameters,
    sharedVariables: frame.sharedVariables ?? { $type: 'ParameterCollection', values: {} },
    preImages,
    postImages,
  };
  if (frame.delegatedSourceOperation) {
    const source = frame.delegatedSourceOperation;
    const caller =
      store.pluginExecutionUserId ??
      source.identity?.systemUserId ??
      (source.identity?.admin ? source.identity.id : null) ??
      context.initiatingUserId ??
      descriptor.serviceProfile.userId;
    // An asynchronous job of a delegated record keeps the chain its synchronous step saw above the delegating frames
    // (native sdkSurface: Update/40 < UpdateMultiple/40 < UpdateMultiple/30 < Update/40 < Update/30 for an SDK
    // UpdateMultiple a PostOperation step issued).
    // Natively those caller frames lose their Context4 image collections in the job (native and native-r2 sdkSurface:
    // Update/40 < UpdateMultiple/40 < UpdateMultiple/30 < Update/40 [] < Update/30 []).
    const callerChain = (node) =>
      node?.values
        ? {
            $type: 'ExecutionContext',
            values: {
              ...node.values,
              PreEntityImagesCollection: { $type: 'EntityImageCollectionArray', values: [] },
              PostEntityImagesCollection: { $type: 'EntityImageCollectionArray', values: [] },
              ParentContext: callerChain(node.values.ParentContext),
            },
          }
        : null;
    answer.context.ParentContext = delegatedPluginParent(
      source,
      asynchronous
        ? { ...answer.context, ParentContext: answer.context.ParentContext ?? callerChain(frame.asyncCallerParent) }
        : answer.context,
      caller,
    );
    // A delegated record's job sees the UpsertMultiple main operation without its Targets, as the bulk frames
    // (native bulk: Create/40 < Create/30 [] < Create/30 [tag], the last the relabelled UpsertMultiple/30).
    if (asynchronous) answer.context.ParentContext = cloneStateData(answer.context.ParentContext);
    if (asynchronous)
      for (let level = answer.context.ParentContext; level?.values; level = level.values.ParentContext)
        if (level.values.MessageName === 'UpsertMultiple' && level.values.InputParameters?.values?.Targets) {
          const { Targets: _, ...inputs } = level.values.InputParameters.values; // NOSONAR: binding is excluded from the rest object or is a placeholder
          level.values.InputParameters = { $type: 'ParameterCollection', values: inputs };
        }
    // A single-origin *Multiple lane's parent is the single message's main operation with its image set (native crud
    // UpdateMultiple PreOperation/PostOperation: Update/30 [pre, PreBusinessEntity]).
    if (bulk && source.operation === operation.replace(/multiple$/, '') && frame.mainImages)
      answer.context.ParentContext.values.PreEntityImagesCollection = imageArray([
        renderImages(frame.mainImages.pre, frame.previousRecords?.[0]),
      ]);
  }
  // PreOperation and PostOperation (and the asynchronous copies) see the main operation as their parent. A record
  // operation a named message's main operation delegates sees that message's stage-30 context instead (native
  // sdkMessages: Update/20/d2 < Assign/30/d2 < Update/40/d1).
  // A bulk CreateMultiple/UpdateMultiple has its own main operation too (native bulk: CreateMultiple/30).
  if ((crud || bulk) && stage !== 10 && !frame.delegatedSourceOperation && !frame.namedMainOperation)
    answer.context.ParentContext = mainOperationParent({
      frame,
      // A bridged multiple step's parent is the single message's main operation.
      context: bridged
        ? { ...answer.context, MessageName: operation[0].toUpperCase() + operation.slice(1) }
        : answer.context,
      parent: asynchronous ? (frame.mainOuterParent ?? frame.asyncCallerParent ?? null) : chainParent,
      userId: executionUserId,
      objectId,
      inputs: () =>
        bulk
          ? { ...cloneStateData(frame.mainOperationInputs ?? {}), Targets: cloneStateData(frame.mainOperationTargets) }
          : {
              ...cloneStateData(frame.mainOperationInputs ?? {}),
              Target:
                operation === 'delete'
                  ? {
                      $type: 'EntityReference',
                      logicalName: entity,
                      id: record[primary],
                      // The main operation's Target is the PreValidation one, alternate key included (recorded native upsert).
                      ...(frame.targetKeyAttributes
                        ? { keyAttributes: cloneStateData(frame.targetKeyAttributes) }
                        : {}),
                    }
                  : {
                      ...recordToSdkEntity(
                        store,
                        entity,
                        operation === 'create' && Object.hasOwn(frame.mainOperationTarget ?? {}, primary)
                          ? frame.mainOperationTarget
                          : { ...frame.mainOperationTarget, [primary]: record[primary] },
                        operation === 'create'
                          ? { allColumns: false, columns: Object.keys(frame.mainOperationTarget ?? {}) }
                          : { allColumns: true },
                      ),
                      id: record[primary],
                    },
            },
      // The main operation's set: the final PreValidation images plus PreBusinessEntity (runPluginPhase mainImages).
      images: imageArray([renderImages((frame.mainImages ?? stageSet(10)).pre, previous)]),
    });
  // The Create main operation's Target names the key it allocated after PreValidation (native upsert and
  // nested-SDK creates: the Create/30 parent Target carries the primary-key attribute).
  const mainParentTarget = answer.context.ParentContext?.values?.InputParameters?.values?.Target;
  if (
    operation === 'create' &&
    crud &&
    stage !== 10 &&
    !frame.delegatedSourceOperation &&
    mainParentTarget?.$type === 'Entity' &&
    record[primary] != null &&
    !Object.hasOwn(mainParentTarget.attributes ?? {}, primary)
  )
    mainParentTarget.attributes = {
      ...mainParentTarget.attributes,
      ...recordToSdkEntity(store, entity, { [primary]: record[primary] }).attributes,
    };
  if (!asynchronous && (crud || bulk) && stage !== 10)
    frame.mainOuterParent ??= chainParent ? cloneStateData(chainParent) : null;
  // An asynchronous job sees the synchronous step parent chain as its own operation (plugin-sdk-parent.mjs).
  if (asynchronous)
    answer.context.ParentContext = asynchronousParentChain(
      answer.context.ParentContext ?? frame.asyncCallerParent,
      answer.context,
    );
  answer.context.ParentContext =
    asyncMultipleJobParent(frame, operation, entity, answer.context) ?? answer.context.ParentContext;
  // A named message's main operation reports the user its delegated record operation runs as (native sdkMessages:
  // Assign/30 carries the SYSTEM user of its owner Update, and an impersonating step's user, as Update/30 does).
  if (frame.namedMainOperation && !asynchronous && answer.context.ParentContext?.values)
    answer.context.ParentContext = {
      $type: 'ExecutionContext',
      values: {
        ...answer.context.ParentContext.values,
        UserId: typed('Guid', executionUserId),
        UserAzureActiveDirectoryObjectId: typed('Guid', objectId(executionUserId)),
      },
    };
  // A new root operation of an earlier request (asyncOriginParent, sdkRootOperationParent) does not show that request's
  // root changes (native asyncLoop and bulkRequests: their Create/30 roots have no ChangedEntityTypes).
  if (parent?.rootOrigin) frame.ownRoot = true;
  const requestRoot = () => {
    if (frame.ownRoot) return undefined;
    if (asynchronous) return { get: () => frame.requestRootAtPostOperation ?? null };
    return store.pluginRequestRoots;
  };
  answer.context.ParentContext = observedParentChain(
    answer.context.ParentContext,
    answer.context,
    objectId,
    // A new root operation hides the originating request's root changes; otherwise a job reports the request root as
    // it stood when its operation's PostOperation began (requestRootSnapshot).
    requestRoot(),
  );
  formatPipelineTargets(store, {
    entity,
    operation,
    stage,
    frame,
    userId: formatUserId,
    values: answer.inputParameters.values,
    currencyId: bulk ? undefined : record?.transactioncurrencyid,
  });
  answer.inputParameters.values = nativeInputOrder(answer.inputParameters.values);
  if (bridged) {
    answer.inputParameters.values = bridgeTargetInputs(answer.inputParameters.values, entity);
    // A bridged DeleteMultiple names its Targets before ConcurrencyBehavior (native crud, depth, async).
    if (operation === 'delete' && Object.hasOwn(answer.inputParameters.values, 'ConcurrencyBehavior')) {
      const { ConcurrencyBehavior: behavior, ...rest } = answer.inputParameters.values;
      answer.inputParameters.values = { ...rest, ConcurrencyBehavior: behavior };
    }
  }
  if (answer.sharedVariables?.values)
    answer.sharedVariables = { ...answer.sharedVariables, values: nativeSharedOrder(answer.sharedVariables.values) };
  for (let level = answer.context.ParentContext; level?.values; level = level.values.ParentContext) {
    const { InputParameters: inputs, SharedVariables: shared } = level.values;
    if (inputs?.values) inputs.values = nativeInputOrder(inputs.values);
    if (shared?.values) shared.values = nativeSharedOrder(shared.values);
  }
  return answer;
}

// Native ParameterCollections enumerate as the platform fills them (native and native-r2: no order difference between
// the captures): the request's own parameters, the request tag and FromSandbox, then the parameters the platform adds
// (a bridged multiple message's Targets replaces its Target last); SharedVariables start with IsAutoTransact,
// AcceptLang, tag and DefaultsAddedFlag, then the entries steps and the main operation add.
const LATE_INPUTS = [
  'ConcurrencyBehavior',
  'IncludeAnnotations',
  'ReturnNotifications',
  'AppModuleId',
  'IsAppModuleContext',
  'UpdateContent',
  'BypassCustomPluginExecution',
  'BypassBusinessLogicExecution',
  'BypassBusinessLogicExecutionStepIds',
];
function nativeInputOrder(values) {
  // An SDK Retrieve's RelatedEntitiesQuery is the platform's (after the tag); a Web API Retrieve names it.
  const late = Object.hasOwn(values, 'IncludeAnnotations') ? LATE_INPUTS : ['RelatedEntitiesQuery', ...LATE_INPUTS];
  const keys = Object.keys(values),
    order = [
      ...keys.filter((key) => key !== 'tag' && key !== 'FromSandbox' && !late.includes(key)),
      ...['tag', 'FromSandbox'].filter((key) => Object.hasOwn(values, key)),
      ...keys.filter((key) => late.includes(key)),
    ];
  return Object.fromEntries(order.map((key) => [key, values[key]]));
}
function nativeSharedOrder(values) {
  const first = ['IsAutoTransact', 'AcceptLang', 'tag', 'DefaultsAddedFlag'].filter((key) =>
    Object.hasOwn(values, key),
  );
  return Object.fromEntries(
    [...first, ...Object.keys(values).filter((key) => !first.includes(key))].map((key) => [key, values[key]]),
  );
}
