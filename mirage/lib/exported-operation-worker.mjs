import { parentPort, workerData } from 'node:worker_threads';
import vm from 'node:vm';

// This is an execution boundary for explicitly trusted project code, not a
// security sandbox for arbitrary downloads. The worker ends by itself after its answer; the parent
// terminates it only when it has not answered at its limit.
// One RPC channel (Atomics.wait over a SharedArrayBuffer) carries every bridge to the parent
// (exported-operations.mjs runExportedServerLogic): Dataverse CRUD, custom APIs, cloud flows and HTTP.
class ConnectorTimeout extends Error {}
// Server logic can answer the stack of an error: it names the lines of the logic and no file of this computer.
const LOGIC_FILE = 'exported-server-logic.js';
const logicStack = (error, frames) =>
  [
    String(error),
    ...frames.filter((frame) => frame.getFileName() === LOGIC_FILE).map((frame) => `    at ${frame}`),
  ].join('\n');
Error.prepareStackTrace = logicStack;
const rpc = (kind, args) => {
  const bytes = new SharedArrayBuffer(1024 * 1024);
  const control = new SharedArrayBuffer(8);
  const flags = new Int32Array(control);
  parentPort.postMessage({ kind, ...args, bytes, control });
  if (Atomics.wait(flags, 0, 0, workerData.timeout) === 'timed-out')
    throw new ConnectorTimeout(`Local ${kind} operation timed out`);
  const answer = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 0, flags[1])));
  if (answer.error) throw new Error(answer.error);
  return JSON.stringify(answer.value);
};
const connectorCall = (kind, entitySet, id, options, payload) => rpc(kind, { entitySet, id, options, payload });
const text = (value) => {
  if (value == null) return null;
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
};
const connector = {
  RetrieveMultipleRecords: (entitySet, options = '') => connectorCall('query', entitySet, null, options),
  RetrieveRecord: (entitySet, id, options = '') => connectorCall('get', entitySet, id, options),
  CreateRecord: (entitySet, payload) => connectorCall('create', entitySet, null, '', payload),
  UpdateRecord: (entitySet, id, payload) => connectorCall('update', entitySet, id, '', payload),
  DeleteRecord: (entitySet, id) => connectorCall('delete', entitySet, id),
  InvokeCustomApi: (httpMethod, url, payload = null) =>
    rpc('customApi', { method: String(httpMethod ?? ''), url: String(url ?? ''), payload: text(payload) }),
};
// HttpClient methods and CloudFlow.TriggerAsync are asynchronous and answer the response envelope.
const http =
  (method) =>
  (url, ...rest) => {
    const [body, headers, contentType] = ['GET', 'DELETE'].includes(method) ? [null, rest[0], null] : rest;
    return Promise.resolve().then(() =>
      rpc('http', {
        method,
        url: String(url ?? ''),
        body: text(body),
        headers: headers ?? {},
        contentType: contentType ?? null,
      }),
    );
  };
const HttpClient = {
  GetAsync: http('GET'),
  PostAsync: http('POST'),
  PutAsync: http('PUT'),
  PatchAsync: http('PATCH'),
  DeleteAsync: http('DELETE'),
};
const CloudFlow = {
  TriggerAsync: (flowId, payload = null) =>
    Promise.resolve().then(() => rpc('flow', { flowId: String(flowId ?? ''), payload: text(payload) })),
};
const log =
  (level) =>
  (...values) =>
    parentPort.postMessage({
      kind: 'log',
      level,
      message: values
        .map((value) => (typeof value === 'string' ? value : JSON.stringify(value)))
        .join(' ')
        .slice(0, 4000),
    });
const siteSettings = workerData.settings;
// workerData.environmentVariables (secret-resolver.mjs environmentVariablePayload): lower-case schema name → text, or
// { secret: true }. Secret types are never handed to server logic: Power Pages routes them through bound site settings.
const environmentVariables = workerData.environmentVariables ?? {};
const environmentVariable = (name) => {
  const key = String(name ?? '').toLowerCase();
  // Own keys only: 'constructor' or '__proto__' must not reach Object.prototype.
  const value = Object.hasOwn(environmentVariables, key) ? environmentVariables[key] : null;
  if (value !== null && typeof value === 'object') {
    parentPort.postMessage({
      kind: 'diagnostic',
      code: 'SECRET_NOT_EXPOSED_TO_SERVER_LOGIC',
      message: `Secret environment variable ${String(name).slice(0, 200)} is not exposed to server logic; bind it to a site setting.`,
    });
    return null;
  }
  return value ?? null;
};
const Server = {
  Context: workerData.context,
  User: workerData.user,
  Website: workerData.website,
  SiteSetting: {
    Get: (name) => (siteSettings && Object.hasOwn(siteSettings, name) ? siteSettings[name] : null) ?? null,
  },
  EnvironmentVariable: { get: environmentVariable, Get: environmentVariable },
  Connector: { Dataverse: connector, HttpClient, CloudFlow },
  Logger: { Log: log('Log'), Info: log('Log'), Warn: log('Warn'), Error: log('Error') },
};
// Set before the answer (result or failure) is posted: the host leaves a limit that falls due while the answer is still
// queued to that answer. A caller that passes no flag (a direct test of this worker) gets the answer alone.
const answered = () => {
  if (workerData.answered) Atomics.store(new Int32Array(workerData.answered), 0, 1);
};
parentPort.postMessage({ kind: 'ready' });
try {
  const context = vm.createContext(
    { Server, console: { log() {}, warn() {}, error() {} } },
    { codeGeneration: { strings: false, wasm: false } },
  );
  vm.runInContext('Error', context).prepareStackTrace = logicStack; // NOSONAR: a constant that names the context's Error
  const name = workerData.operation;
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) throw new Error('Invalid server-logic operation');
  /* NOSONAR */ new vm.Script(workerData.code, { filename: LOGIC_FILE }).runInContext(context, {
    timeout: workerData.timeout,
  });
  /* NOSONAR: intentional local script execution or generated handler */ const result = await new vm.Script(
    `if(typeof ${name} !== 'function') throw new Error('The exported operation is not defined'); ${name}();`,
  ).runInContext(context, { timeout: workerData.timeout });
  const raw = typeof result === 'string' ? result : JSON.stringify(result ?? null);
  if (Buffer.byteLength(raw) > 1024 * 1024) throw new Error('Server-logic result exceeds the local limit');
  answered();
  parentPort.postMessage({ kind: 'result', raw });
} catch (error) {
  answered();
  // Report VM and connector limits explicitly so the host never classifies a timeout by its message text.
  parentPort.postMessage({
    kind: 'failure',
    timeout: error instanceof ConnectorTimeout || error?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT',
    message: String(error?.message).slice(0, 1000),
  });
}
