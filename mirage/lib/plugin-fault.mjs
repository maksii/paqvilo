// Plug-in fault shape shared by the custom API and the plug-in pipeline. A leaf module: it imports nothing but DataError, so the
// core plug-in code (exported-plugins.mjs) can load it without pulling in the Dataverse modules.
import { DataError } from './data-error.mjs';

// Microsoft Learn, Web service error codes: 0x8004418d SandboxWorkerNotAvailable, a sandbox worker process that crashed.
export const SANDBOX_WORKER_CRASH = {
  code: '0x8004418d',
  message:
    'The plug-in execution failed because the Sandbox Worker process crashed. This is typically due to an error in the plug-in code. Please refer to this document: https://go.microsoft.com/fwlink/?linkid=2189390',
};

// Same URL as dataverse-odata.mjs cdsHelpLink (kept here so this module has no Dataverse import).
export const cdsHelpLink = (code) =>
  `http://go.microsoft.com/fwlink/?LinkID=398563&error=Microsoft.Crm.CrmException%3a${code.slice(2)}&client=platform`;

// Generic CLR SubErrorCode native sends when the plug-in names no errorCode of its own.
const PLUGIN_SUBERROR = -2146233088;
const INVALID_PLUGIN = 'InvalidPluginExecutionException';
// Microsoft.Xrm.Sdk.OperationStatus, the Status of an InvalidPluginExecutionException (Failed unless the plug-in names one).
const OPERATION_STATUS = ['Failed', 'Canceled', 'Retry', 'Suspended', 'Succeeded'];
const pluginErrorType = (source, inner, error) => {
  if (source?.type) return source.type === `Microsoft.Xrm.Sdk.${INVALID_PLUGIN}` ? INVALID_PLUGIN : 'Exception';
  if (inner === '0x80040265' || error.code === 'PluginValidation' || error.pluginFault === INVALID_PLUGIN)
    return INVALID_PLUGIN;
  if (inner === '0x80040224' || !Number.isInteger(error.status)) return 'Exception';
  return null;
};
const pluginErrorCode = (inner, type, error) => {
  if (inner !== null) return inner;
  if (type === INVALID_PLUGIN) return '0x80040265';
  if (type) return '0x80040224';
  return String(error.code ?? 'Error');
};

/**
 * The trace identity of a plug-in fault (docs/design/tracing.md, D-R3-19): { type: 'InvalidPluginExecutionException' |
 * 'Exception', code (the Dataverse code the answer carries: 0x80040265, 0x80040224 or the plug-in's typed code), status (the
 * OperationStatus name), message, pluginType, step, stage, depth }. An error that is no plug-in fault (a simulator refusal, a
 * nested SDK call's own Dataverse error) keeps its own code and has no type. It is kept on the thrown error as the
 * non-enumerable `traceError`, so every span the error fails (step,
 * stage, dispatch, request root) records the same identity; the innermost fault wins when the error crosses nested steps.
 * Returns the identity.
 */
export function notePluginFault(error, { pluginType = null, step = null, stage = null, depth = null } = {}) {
  if (!error || typeof error !== 'object') return null;
  if (error.traceError) return error.traceError;
  const source = error.details?.sourceException ?? null,
    inner = typeof error.details?.innerCode === 'string' ? error.details.innerCode : null;
  const type = pluginErrorType(source, inner, error);
  const identity = {
    ...(type ? { type } : {}),
    code: error.details?.apiAnswer?.code ?? pluginErrorCode(inner, type, error),
    // The CLR host names the OperationStatus member; a number is its value.
    status: OPERATION_STATUS.includes(source?.operationStatus)
      ? source.operationStatus
      : (OPERATION_STATUS[Number(source?.operationStatus ?? 0)] ?? 'Failed'),
    message: String(error.message ?? error),
    pluginType,
    step,
    stage,
    depth,
  };
  Object.defineProperty(error, 'traceError', { value: identity, configurable: true });
  return identity;
}

const PLUGIN_EXECUTION = 'PluginExecution';
// What the Web API and SOAP answer for the PluginHttpStatusCode of an InvalidPluginExecutionException (recorded 2026-12-24, two
// runs, a synchronous Create step). Another status is not recorded and answers as an exception without one.
const HTTP_ANSWERS = { 409: { status: 409, code: '0x80048d08' } };

// Which plug-in ran and what it traced; a run without a trace line ends after the empty line (recorded 2026-12-24, two runs).
function traceText({ name, id, type, traces, assembly, label = `CustomApi '${name}' implementation` }) {
  const owner = assembly ?? (type.includes('.') ? type.slice(0, type.lastIndexOf('.')) : type);
  const lines = traces.length ? `\t\r\n\t${traces.join('\r\n\t')}\r\n\t\r\n` : '';
  return `\r\n[${owner}: ${type}]\r\n[${id}: ${label}]\r\n\r\n${lines}`;
}

// A Boolean detail is written as .NET writes it.
const annotationText = (value) => {
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  return String(value);
};

// The details of a fault that leaves a plug-in: typed for SOAP, and as the annotations of the Web API.
function faultAnswer({ code, message, errorDetails }, plugin) {
  const text = traceText(plugin);
  return {
    errorDetails,
    traceText: text,
    cdsAnnotations: {
      ...Object.fromEntries(
        Object.entries(errorDetails).map(([name, value]) => [
          `Microsoft.PowerApps.CDS.ErrorDetails.${name}`,
          annotationText(value),
        ]),
      ),
      'Microsoft.PowerApps.CDS.HelpLink': cdsHelpLink(code),
      'Microsoft.PowerApps.CDS.TraceText': text,
      'Microsoft.PowerApps.CDS.InnerError.Message': message,
    },
  };
}

const PLATFORM_DETAIL = /^(?:OperationStatus$|SubErrorCode$|Plugin\.|Api)/;
/**
 * The details of a fault of a service call that a plug-in lets out: those the call gave (of the plug-in that threw, or of the
 * platform for a missing row), with the trace text of the plug-in that made the call. null for a fault that names none.
 */
export function letOutFault({ code, message, errorDetails }, plugin) {
  const given = Object.fromEntries(
    Object.entries(errorDetails ?? {}).filter(
      ([name, value]) => PLATFORM_DETAIL.test(name) && typeof value !== 'object',
    ),
  );
  if (!Object.keys(given).length && code !== '0x80040224') return null;
  return faultAnswer({ code, message, errorDetails: given }, plugin);
}

// Native plug-in faults, with the annotations native sends (they appear only when Prefer asks for them). The plug-in's
// own InvalidPluginExecutionException is 0x80040265 with its message; an errorCode it names is not the top-level code but
// the signed SubErrorCode. Any other throw is unhandled (0x80040224), and so is a timeout, whose message names the type.
// Assumed: the timeout annotations are the unhandled ones, and an assembly nobody names has the type's namespace as its name.
// `plugin.label` names a step's own handler in the trace text (a custom API names its implementation).
export function pluginFailure(error, plugin, timeoutMs) {
  const { id, type, traces } = plugin;
  const fault = error?.pluginFault === 'InvalidPluginExecutionException';
  const code = fault ? '0x80040265' : '0x80040224';
  const limit = timeoutMs % 60000 === 0 ? `${timeoutMs / 60000}-minute` : `${timeoutMs / 1000}-second`;
  const message = fault ? String(error.message) : timeoutMessage(error, type, limit);
  const errorDetails = fault
    ? {
        // The OperationStatus value (Failed, 0, unless the plug-in names one: a CLR host sends its member name).
        OperationStatus: OPERATION_STATUS.includes(error.operationStatus)
          ? OPERATION_STATUS.indexOf(error.operationStatus)
          : Number(error.operationStatus ?? 0) | 0, // NOSONAR: bitwise coercion keeps an integer value
        SubErrorCode: error.errorCode == null ? PLUGIN_SUBERROR : Number(error.errorCode) | 0, // NOSONAR: bitwise coercion wraps to signed 32 bits on purpose
        'Plugin.ExceptionFromPluginExecute': type,
        'Plugin.ExceptionRetriable': false,
        'Plugin.ExceptionSource': PLUGIN_EXECUTION,
        'Plugin.OriginalException': PLUGIN_EXECUTION,
        'Plugin.PluginTrace': traces.join('\r\n'),
      }
    : {};
  const apiAnswer = fault ? HTTP_ANSWERS[error.httpStatus] : undefined;
  const failure = new DataError(message, 400, 'InvalidRequest', {
    innerCode: code,
    exceptionSource: PLUGIN_EXECUTION,
    ...(apiAnswer ? { apiAnswer } : {}),
    ...faultAnswer({ code: apiAnswer?.code ?? code, message, errorDetails }, plugin),
  });
  // The connector of a flow stops waiting at the same time and does not see this answer (flow-template-errors.mjs).
  if (error?.timedOut) failure.noAnswer = { kind: 'timeout' };
  notePluginFault(failure, {
    pluginType: type,
    step: id ?? null,
    stage: plugin.stage ?? 30,
    depth: plugin.depth ?? 1,
  });
  return failure;
}

function timeoutMessage(error, type, limit) {
  if (error?.timedOut)
    return `An unexpected error occurred from ISV code. (ErrorType = ClientError) Unexpected exception from plug-in (Execute):  ${type}: System.TimeoutException: Couldn’t complete execution of the ${type} plug-in within the ${limit} limit. Please refer https://go.microsoft.com/fwlink/?linkid=2255411 for more details`;
  return error?.message ?? String(error);
}
