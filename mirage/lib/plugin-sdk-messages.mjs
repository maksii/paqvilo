// Organization messages a CLR plug-in issues through IOrganizationService.Execute beyond the record, platform and custom API
// messages plugin-clr.mjs routes itself: WhoAmI, RetrieveVersion, ExecuteMultiple, ExecuteTransaction and the metadata
// reads the SOAP Organization service answers synchronously (dataverse-soap-metadata.mjs). Each answer is an SDK response
// wire value the CLR host decodes into the message's own response class (Microsoft.Xrm.Sdk.Messages or the Proxy's
// Microsoft.Crm.Sdk.Messages); metadata answers travel as the SOAP Execute XML the official DataContractSerializer reads.
// Also: the OrganizationServiceFault an SDK caller receives for an organization failure (sdkFault).
import { awaitPluginIo, drivePluginIo } from './plugin-io.mjs';
import { DataError } from './data-error.mjs';
import { organizationRecord } from './organization-context.mjs';
import { encodeValue, envelope } from './dataverse-soap-xml.mjs';
import { xmlEscapeAttribute } from './fetchxml-engine.mjs';
import { sdkRootOperationParent } from './plugin-sdk-parent.mjs';
import { systemIds } from './runtime-clock.mjs';

// The organization modules load after this one: a static import would close a module cycle through plugin-clr.mjs
// (exported-plugins.mjs and the settings registry load it while they initialize). SDK calls run long after startup.
let dataverseError, missingRowDetails, metadataRequests, notifyServiceEndpoint;
void Promise.all([
  import('./dataverse-odata.mjs'),
  import('./dataverse-soap-metadata.mjs'),
  import('./dataverse-webhooks.mjs'),
]).then(([odata, metadata, webhooks]) => /* NOSONAR: module-level promise chain must not block evaluation */ {
  ({ dataverseError, missingRowDetails } = odata);
  ({ metadataRequests } = metadata);
  ({ notifyServiceEndpoint } = webhooks);
});

const fail = (message, code = 'LocalPluginSdkUnsupported', status = 501, details) => {
  throw new DataError(message, status, code, details);
};
const invalid = (message) => fail(message, 'InvalidArgument', 400, { innerCode: '0x80040203' });
const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
const refId = (value) => (value && typeof value === 'object' ? value.id : value) ?? null;
const guid = (value) => (value == null ? null : { $type: 'Guid', value });
// ExecuteMultiple runs at most this many requests (SDK documentation: the default batch size limit of 1,000).
const MAX_BATCH = 1000;
const OPTIONAL = new Set([
  'tag',
  'BypassCustomPluginExecution',
  'BypassBusinessLogicExecution',
  'BypassBusinessLogicExecutionStepIds',
]);
const response = (responseName, results = {}) => ({ $type: 'OrganizationResponse', responseName, results });
const sdkObject = (type, members) => ({ $type: 'Object', type, members });
const sdkCollection = (type, values) => ({ $type: 'Collection', type, values });

/** The organization API behind a store (its record entries carry it), or null for a store without an organization. */
export const organizationApiOf = (store) => store.recordPipeline?.organizationApi ?? null;

/**
 * The OrganizationServiceFault a plug-in's FaultException<OrganizationServiceFault> carries for an organization failure:
 * the Dataverse error code the Web API answers for the same failure (its innerCode, else the code its status maps to).
 * null for a local adapter gap (501) or an error that is not a DataError: those stay NotSupportedException in the host.
 * `now`: the server's time. `retrieve` ({ depth, requestId }) is given for a Retrieve: the fault of a missing row then has the platform's details.
 */
export function sdkFault(cause, retrieve = null, now = Date.now()) {
  if (!(cause instanceof DataError) || cause.status === 501) return null;
  const inner = cause.details?.innerCode ?? (cause.code === 'NotFound' ? '0x80040217' : null);
  const hex = /^0x[a-f\d]{1,8}$/i.test(inner ?? '') ? inner : dataverseError(cause).body?.error?.code;
  if (!/^0x[a-f\d]{1,8}$/i.test(hex ?? '')) return null;
  return {
    $type: 'OrganizationServiceFault',
    errorCode: Number.parseInt(hex, 16) | 0, // NOSONAR: bitwise coercion wraps to signed 32 bits on purpose
    message: cause.message,
    timestamp: new Date(now).toISOString(),
    errorDetails: {
      ...(retrieve && hex === '0x80040217' ? missingRowDetails({ ...retrieve, message: cause.message }) : {}),
      ...cause.details?.sourceException?.exceptionDetails,
      ...cause.details?.errorDetails,
    },
    ...(Number.isInteger(cause.faultedRequestIndex) ? { faultedRequestIndex: cause.faultedRequestIndex } : {}),
    provenance: 'Local modeled SDK fault; native timestamp/correlation/stack are not available',
  };
}

const onlyParameters = (name, parameters, allowed) => {
  const extra = Object.keys(parameters).find((key) => !allowed.includes(key) && !OPTIONAL.has(key));
  if (extra) fail(`Unsupported SDK ${name} parameter: ${extra}`);
};
const requestsOf = (value, name) => {
  if (value?.$type !== 'Collection' || !Array.isArray(value.values))
    invalid(`${name} requires an OrganizationRequestCollection of Requests.`);
  if (value.values.some((request) => request?.$type !== 'OrganizationRequest'))
    invalid(`${name} Requests must be requests.`);
  return value.values;
};
const memberOf = (value, name) => (value?.$type === 'Object' ? value.members?.[name] : undefined);
// A boolean request input: absent or nil is false, as the SDK's default(bool) member is.
const flag = (value, name) => {
  if (value == null) return false;
  if (typeof value !== 'boolean') invalid(`${name} requires a Boolean value.`);
  return value;
};

// The metadata messages the SOAP service answers synchronously, with their request values in the SOAP decoder's shape.
function soapParameter(value) {
  if (value == null) return null;
  if (typeof value === 'string') return { type: 'string', value };
  if (typeof value === 'boolean') return { type: 'boolean', value };
  if (typeof value === 'number') return { type: 'int', value };
  if (value.$type === 'Guid') return { type: 'guid', value: value.value };
  if (value.$type === 'Enum') return { type: 'Enum', value: Number(value.value) };
  fail('Unsupported SDK metadata request value: ' + (value.$type ?? typeof value));
}
function metadataResponse(api, name, parameters) {
  const handler = metadataRequests(api).get(name);
  // Metadata writes go through the asynchronous Web API metadata routes; the synchronous SDK drive cannot await them.
  if (!handler || handler.constructor.name === 'AsyncFunction') return null;
  if (name === 'RetrieveMetadataChanges' && parameters.Query != null)
    fail('RetrieveMetadataChanges with an EntityQueryExpression is not read on the plug-in SDK drive.');
  const params = new Map(
    Object.entries(parameters)
      .filter(([key]) => !OPTIONAL.has(key))
      .map(([key, value]) => [key, soapParameter(value)]),
  );
  const descriptor = handler(params, { api });
  const results = [...descriptor.results]
    .map(
      ([key, value]) =>
        value?.rawValueXml ??
        `<a:KeyValuePairOfstringanyType><b:key>${xmlEscapeAttribute(key)}</b:key>${encodeValue('b:value', value)}</a:KeyValuePairOfstringanyType>`,
    )
    .join('');
  return {
    $type: 'OrganizationResponseXml',
    xml: envelope(
      `<svc:ExecuteResponse><svc:ExecuteResult xmlns:r="${descriptor.namespace}" i:type="r:${descriptor.responseType}">` +
        `<a:ResponseName>${xmlEscapeAttribute(descriptor.name)}</a:ResponseName><a:Results>${results}</a:Results>` +
        `</svc:ExecuteResult></svc:ExecuteResponse>`,
    ),
  };
}

// Each request of an ExecuteMultiple a plug-in issues is a new root operation two levels below the caller, with its own
// correlation and without the request tag or FromSandbox (native and native-r2 bulkRequests). The parent context
// and the request tag are restored when run() returns; the transaction and its savepoints are not changed here.
function* asRootOperation(store, run) {
  const previous = store.pluginParentContext,
    previousTag = store.pluginSdkTag;
  store.pluginParentContext = sdkRootOperationParent(previous, (store.ids ?? systemIds).uuid()) ?? previous;
  store.pluginSdkTag = undefined;
  try {
    return yield* awaitPluginIo(run());
  } finally {
    store.pluginParentContext = previous;
    store.pluginSdkTag = previousTag;
  }
}
// Each request of an ExecuteTransaction a plug-in issues runs at the caller's depth under the caller's chain, in its
// transaction and correlation, with the request tag only in its shared variables (native and native-r2 bulkRequests:
// Create/10/d1 < Update/40/d1 < Update/30/d1, InputParameters [Target]). exported-plugins.mjs runPluginPhase reads the
// wrapper; a nested SDK call clears it (plugin-clr.mjs dispatchSdkCall).
function* inCallerOperation(store, run) {
  const previous = store.pluginSdkWrapper,
    depth = store.pluginParentContext?.values?.Depth;
  store.pluginSdkWrapper = { depth: depth === undefined ? undefined : Number(depth) };
  try {
    return yield* awaitPluginIo(run());
  } finally {
    store.pluginSdkWrapper = previous;
  }
}

/**
 * Answers one Execute request whose message plugin-clr.mjs does not route itself, or returns undefined when the local
 * organization has no synchronous answer for it. userId is the service's user; dispatch(request) executes one nested
 * request wire value exactly as the plug-in's own Execute would and returns its response wire value.
 */
export function executeSdkOrganizationMessage({ store, userId, request, parameters, dispatch, awaitIo }) {
  const name = request.requestName;
  switch (name) {
    case 'WhoAmI':
      return whoAmIResponse(name, store, userId, parameters);
    case 'RetrieveVersion':
      return retrieveVersionResponse(name, store, parameters);
    case 'ExecuteMultiple':
      return drivePluginIo(executeMultipleResponse(name, store, parameters, dispatch));
    case 'ExecuteTransaction':
      return drivePluginIo(executeTransactionResponse(name, store, parameters, dispatch, awaitIo));
    default: {
      const api = organizationApiOf(store);
      return api ? (metadataResponse(api, name, parameters) ?? undefined) : undefined;
    }
  }
}

function whoAmIResponse(name, store, userId, parameters) {
  onlyParameters(name, parameters, []);
  const user = store.tableRows('systemuser').find((row) => same(row.systemuserid, userId));
  if (!user) fail(`systemuser With Id = ${userId} Does Not Exist`, 'NotFound', 404, { innerCode: '0x80040217' });
  const organizationId = refId(user.organizationid) ?? organizationRecord(store)?.organizationid ?? null;
  return response(name, {
    UserId: guid(user.systemuserid),
    BusinessUnitId: guid(refId(user.businessunitid)),
    OrganizationId: guid(organizationId),
  });
}

function retrieveVersionResponse(name, store, parameters) {
  onlyParameters(name, parameters, []);
  const api = organizationApiOf(store);
  if (!api) return undefined;
  return response(name, { Version: String(api.settings?.version ?? '') });
}

function* executeMultipleResponse(name, store, parameters, dispatch) {
  onlyParameters(name, parameters, ['Requests', 'Settings']);
  const requests = requestsOf(parameters.Requests, name);
  if (requests.length > MAX_BATCH)
    fail(
      `The ExecuteMultiple request has ${requests.length} requests; the maximum is ${MAX_BATCH}.`,
      'InvalidArgument',
      400,
      {
        innerCode: '0x80040203',
        sourceException: { exceptionDetails: { MaxBatchSize: MAX_BATCH } },
      },
    );
  const settings = parameters.Settings;
  const continueOnError = flag(memberOf(settings, 'ContinueOnError'), 'ContinueOnError');
  const returnResponses = flag(memberOf(settings, 'ReturnResponses'), 'ReturnResponses');
  const items = [];
  let faulted = false;
  for (const [index, inner] of requests.entries()) {
    const { answer, fault } = yield* executeMultipleItem(store, inner, dispatch);
    if (fault) faulted = true;
    if (fault || returnResponses)
      items.push(
        sdkObject('Microsoft.Xrm.Sdk.ExecuteMultipleResponseItem', {
          RequestIndex: index,
          ...(fault ? { Fault: fault } : { Response: answer }),
        }),
      );
    // Without ContinueOnError processing stops at the faulted item, which is still returned.
    if (fault && !continueOnError) break;
  }
  return response(name, {
    IsFaulted: faulted,
    Responses: sdkCollection('Microsoft.Xrm.Sdk.ExecuteMultipleResponseItemCollection', items),
  });
}

function* executeMultipleItem(store, inner, dispatch) {
  let answer, fault;
  try {
    if (inner.requestName === 'ExecuteMultiple')
      invalid('An ExecuteMultiple request cannot contain another ExecuteMultiple request.');
    answer = yield* asRootOperation(store, () => dispatch(inner, { sdkFromSandbox: false }));
  } catch (error) {
    fault = sdkFault(error, null, store.clock.now());
    if (!fault) throw error;
  }
  return { answer, fault };
}

function* executeTransactionResponse(name, store, parameters, dispatch, awaitIo) {
  onlyParameters(name, parameters, ['Requests', 'ReturnResponses']);
  const requests = requestsOf(parameters.Requests, name);
  const returnResponses = flag(parameters.ReturnResponses, 'ReturnResponses');
  // One savepoint: a failed request rolls back the requests before it and faults with its index. Its requests run
  // inside that transaction (they join it instead of committing on their own, and their steps see IsInTransaction).
  const run = () => drivePluginIo(transactionItems(store, requests, dispatch));
  const responses = awaitIo ? yield store.sdkMutationAsync(run) : store.sdkMutation(run);
  return response(name, {
    Responses: sdkCollection('Microsoft.Xrm.Sdk.OrganizationResponseCollection', returnResponses ? responses : []),
  });
}

function* transactionItems(store, requests, dispatch) {
  const previous = store.pluginInTransaction;
  store.pluginInTransaction = true;
  try {
    const answers = [];
    for (const [index, inner] of requests.entries())
      answers.push(yield* executeTransactionItem(store, inner, index, dispatch));
    return answers;
  } finally {
    store.pluginInTransaction = previous;
  }
}

function* executeTransactionItem(store, inner, index, dispatch) {
  if (['ExecuteMultiple', 'ExecuteTransaction'].includes(inner.requestName))
    invalid('An ExecuteTransaction cannot contain another ExecuteMultiple or ExecuteTransaction.');
  try {
    return yield* inCallerOperation(store, () => dispatch(inner, { sdkFromSandbox: false }));
  } catch (error) {
    if (error && typeof error === 'object') error.faultedRequestIndex = index;
    throw error;
  }
}

// Resolve only the host's registration. The internal overload's GUID is compared against that binding, never used
// to inspect arbitrary identities. No row contents, identifiers or scopes go into the diagnostic or back to the CLR.
function managedIdentityBinding(store, assemblyId, args) {
  const tables = store.state?.tables;
  const find = (table, id) => id && tables?.[table]?.find((row) => same(row[table + 'id'], id));
  const assembly = find('pluginassembly', assemblyId);
  if (!assembly) return { reason: 'assembly-unavailable' };
  const pkg = find('pluginpackage', refId(assembly.packageid));
  const direct = refId(assembly.managedidentityid);
  const inherited = refId(pkg?.managedidentityid);
  if (direct && inherited && !same(direct, inherited)) return { reason: 'conflicting-bindings' };
  const id = direct ?? inherited;
  if (!id) return { reason: 'unbound' };
  const binding = direct ? 'assembly' : 'package';
  if (args.length === 2 && !same(args[0]?.value, id)) return { binding, reason: 'different-identity' };
  const row = find('managedidentity', id);
  if (!row) return { binding, reason: 'missing-row' };
  if (row.statecode !== 0) return { binding, reason: 'inactive' };
  if (row.credentialsource !== 2) return { binding, reason: 'credential-source' };
  return { binding, reason: 'bound' };
}

/**
 * The plug-in services besides the organization service (IServiceProvider.GetService), as the host's RPC names them
 * ("<interface>.<method>"): IServiceEndpointNotificationService posts to a web hook or mapped local queue/topic, IFeatureControlService has no feature
 * controls locally (null), and IManagedIdentityService cannot acquire a token: a local process has no Azure managed identity
 * federated to the plug-in package.
 */
export function executePluginServiceCall({ store, method, args = [], diagnostic, assemblyId }) {
  switch (method) {
    case 'IServiceEndpointNotificationService.Execute': {
      const [endpoint, body] = args;
      if (endpoint?.$type !== 'EntityReference' || typeof body !== 'string')
        invalid('IServiceEndpointNotificationService.Execute requires a service endpoint reference and a context.');
      return notifyServiceEndpoint(store, endpoint.id, body, diagnostic);
    }
    case 'IFeatureControlService.GetFeatureControl':
      return null;
    case 'IManagedIdentityService.AcquireToken':
      diagnostic?.({
        code: 'PLUGIN_CLR_MANAGED_IDENTITY',
        message: 'Azure token acquisition is unavailable in the local plug-in host.',
        ...managedIdentityBinding(store, assemblyId, args),
      });
      fail(
        'IManagedIdentityService.AcquireToken needs the Azure managed identity federated to the plug-in package; a local process has none.',
        'LocalPluginManagedIdentityUnavailable',
      );
      break;
    default:
      fail('Unsupported plug-in service call: ' + method);
  }
}
