// SOAP Organization service (/XRMServices/2011/Organization.svc/web) answered by the record handlers. Execute carries
// the message; the seven body operations other clients send are accepted too. Each message becomes Web API calls on
// api.records.handle and its result is encoded back. A DataError is a fault whose ErrorCode is the signed inner code.
// Bearer checks and the HTTP socket belong to the router, which passes the resolved user, caller and identity.
import { organizationServiceOrigin } from './dataverse-url.mjs';
import { DataError } from './data-error.mjs';
import { bypassStepIds as parseBypassStepIds } from './plugin-bypass.mjs';
import { assertPluginMessageAdmission } from './plugin-message-admission.mjs';
import { runEntryMessage, sdkRequestContract } from './plugin-platform-messages.mjs';
import { emptyTarget, retrievePrincipalAccess } from './dataverse-principal-access.mjs';

// The service's own built-in messages without a plug-in pipeline (record messages run theirs in the record handlers).
const SOAP_UNPIPELINED = new Set([
  'WhoAmI',
  'RetrieveVersion',
  'RetrieveCurrentOrganization',
  'ExecuteMultiple',
  'ExecuteTransaction',
  'RetrieveTotalRecordCount',
  'RetrieveUserPrivileges',
]);
import { xmlEscapeAttribute } from './fetchxml-engine.mjs';
import {
  NS,
  SOAP_VALUE_TYPES,
  decodeValue,
  encodeValue,
  envelope,
  fault,
  parseEnvelope,
  assertSoapQueryProperties,
  decodeColumnSet,
  decodeDeclaredEntity,
  decodeReference,
} from './dataverse-soap-xml.mjs';
import { fromQueryByAttribute, toFetchXml, toSdkQuery, toSdkValue } from './dataverse-soap-query.mjs';
import { dataverseError, parseDataverseRoute, parsePrefer } from './dataverse-odata.mjs';
import { privilegeDeniedError } from './dataverse-security.mjs';
import { fieldKind, isDateOnlyField } from './dataverse-values.mjs';
import { decimalParts, decimalText, isExactNumeric, parseNumericLiteral } from './exact-numeric.mjs';
import { FORMATTED } from './webapi-format.mjs';
import { fileColumnKind, isFileCompanion } from './dataverse-files.mjs';
import { metadataRequests, solutionHeaders } from './dataverse-soap-metadata.mjs';
import { objectTypeCode } from './dataverse-metadata.mjs';
import { tableTypeCode } from './record-filter.mjs';
import { convertSdkQuery } from './plugin-query-conversion.mjs';
import { queryExpressionXml, recordCountsXml, resultsetXml, rolePrivilegesXml } from './dataverse-soap-query-xml.mjs';
import { managedPropertyName, relationshipsOf } from './dataverse-standard.mjs';
import { parameterTypesOf, resultsOf } from './dataverse-soap-registry.mjs';
import { associationRequestBinding } from './plugin-association.mjs';
import { assertParentCustomer, writtenReferenceTable } from './reference-target.mjs';
import { captureSdkResponseAsync } from './plugin-response.mjs';
import { soapSdkResults } from './dataverse-soap-sdk-values.mjs';
import { withPluginRequestTag } from './plugin-request-tag.mjs';
import { nameCollection } from './plugin-value-provenance.mjs';
import { recordHttpError } from './trace-store.mjs';

const ANNOTATIONS = 'odata.include-annotations="*"';
// ExecuteMultiple faults before running anything past this many requests (SDK docs: "typical" 1,000; a deployment can set its own).
const MAX_BATCH = 1000;
// Same roles as the HTTP bypass header (dataverse-api.mjs BYPASS_ROLES).
const BYPASS_ROLES = new Set(['System Administrator']);
const RETURN_REPRESENTATION = 'return=representation';
const BODY_OPERATIONS = new Set([
  'Create',
  'Retrieve',
  'RetrieveMultiple',
  'Update',
  'Delete',
  'Associate',
  'Disassociate',
]);
const BODY_RESULTS = { Create: 'CreateResult', Retrieve: 'RetrieveResult', RetrieveMultiple: 'RetrieveMultipleResult' };
// Every message runRequestCore answers by name. The metadata messages are answered by dataverse-soap-metadata.mjs.
export const SOAP_MESSAGES = Object.freeze([
  'Create',
  'Retrieve',
  'RetrieveMultiple',
  'Update',
  'Delete',
  'Associate',
  'Disassociate',
  'Upsert',
  'Assign',
  'SetState',
  'WhoAmI',
  'RetrieveVersion',
  'RetrieveCurrentOrganization',
  'ExecuteMultiple',
  'ExecuteTransaction',
  'ExecuteFetch',
  'UpdateMultiple',
  'CreateMultiple',
  'UpsertMultiple',
  'DeleteMultiple',
  'RetrievePrincipalAccess',
  'GrantAccess',
  'ModifyAccess',
  'RevokeAccess',
  'RetrieveTotalRecordCount',
  'RetrieveUserPrivileges',
]);
// Messages whose Target is the declared Entity member (an untyped one is decoded by its shape).
const ENTITY_TARGET_MESSAGES = new Set(['Create', 'Update']);
const LOOKUP_NAME = '@Microsoft.Dynamics.CRM.lookuplogicalname';
const ANNOTATION = (term) => `@Microsoft.Dynamics.CRM.${term}`;
const INT_MIN = -2147483648;
const INT_MAX = 2147483647;
const HEX = /^0x[0-9a-f]+$/i;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const invalid = (message, innerCode = '0x80040203') => new DataError(message, 400, 'InvalidRequest', { innerCode });
const esc = (value) => xmlEscapeAttribute(String(value));
const plain = (name, text) => `<${name}>${esc(text)}</${name}>`;
const refOf = (value) => (value !== null && typeof value === 'object' ? value.id : value) ?? undefined;
const intOrNull = (text) => (text == null ? null : Number(text));
const num = (value) => (value == null ? null : Number(value));
// Everything but the characters that a key predicate's own syntax uses and a URL path carries as they are.
const KEY_PATH_RESERVED = /[^\w='(),.~-]+/g;
const EMPTY_GUID = '00000000-0000-0000-0000-000000000000';
const guid = (value) => ({ type: 'guid', value: value ?? null });
const setOf = (api, logical) => api.store.resolveMapping(logical).entitySet;
const mappingOf = (api, logical) => api.store.resolveMapping(logical);
const primaryOf = (api, logical) => {
  try {
    return api.store.resolveMapping(logical).idColumn;
  } catch {
    return null;
  }
};

// ---- Reading the request tree (dataverse-soap-xml nodes: { ns, name, attrs, children, text, scope })
const kid = (node, ns, name) => node?.children.find((child) => child.ns === ns && child.name === name);
const kids = (node, ns, name) => kid(node, ns, name)?.children ?? [];
const isNilNode = (node) =>
  node.attrs.some((a) => a.ns === NS.i && a.name === 'nil' && ['true', '1'].includes(a.value));
const kidText = (node, ns, name) => {
  const child = kid(node, ns, name);
  return child && !isNilNode(child) ? child.text.trim() : null;
};
// Local-name match, for the few elements whose namespace the SDK does not fix in these tables.
const localText = (node, name) => node?.children.find((child) => child.name === name)?.text.trim() ?? null;
const operatorOf = (text) => {
  if (text == null) return null;
  if (/^\d+$/.test(text)) return Number(text);
  return text;
};

function typeKey(node) {
  const qname = node.attrs.find((a) => a.ns === NS.i && a.name === 'type')?.value;
  if (qname == null) return null;
  const colon = qname.indexOf(':');
  const prefix = colon < 0 ? '' : qname.slice(0, colon);
  const name = qname.slice(colon + 1);
  const uri = node.scope.get(prefix) ?? '';
  const canonicalPrefix = Object.keys(NS).find((key) => NS[key] === uri) ?? prefix;
  return { key: `${canonicalPrefix}:${name}`, name, uri };
}

// OrganizationRequestCollection is xrm/2011 in the Web API docs, xrm/2012 in the SDK's ExecuteMultiple and
// possibly xrm/7.1 for ExecuteTransaction. The SDK's prefix is arbitrary, so the match is by namespace URI and local name.
const REQUEST_COLLECTION_URIS = new Set([NS.a, NS.l, NS.o]);

function valueOf(node) {
  if (!node || isNilNode(node)) return null;
  const type = typeKey(node);
  if (type?.name === 'OrganizationRequestCollection' && REQUEST_COLLECTION_URIS.has(type.uri)) {
    return { type: 'Requests', items: node.children.map(requestOf) };
  }
  switch (type?.key) {
    case 'a:QueryExpression':
      return { type: 'QueryExpression', model: queryModel(node) };
    case 'a:QueryByAttribute':
      return { type: 'QueryByAttribute', model: byAttributeModel(node) };
    case 'a:FetchExpression':
      return { type: 'Fetch', xml: kidText(node, NS.a, 'Query') ?? '' };
    // BulkDeleteRequest.QuerySet: each item is a declared QueryExpression without its own i:type.
    case 'a:ArrayOfQueryExpression':
      return {
        type: 'Array',
        values: node.children.map((item) =>
          isNilNode(item) ? null : { type: 'QueryExpression', model: queryModel(item) },
        ),
      };
    default:
      return decodeValue(node);
  }
}

// The generic OrganizationRequest names its message in RequestName, and WCF omits its i:type when the runtime type is
// the declared one. A typed request carries the message in its type (or element) name.
function messageOf(node) {
  const type = typeKey(node);
  const generic = !type || type.name === 'OrganizationRequest';
  const named = generic ? kidText(node, NS.a, 'RequestName') : null;
  if (type?.name === 'OrganizationRequest') return named;
  return named || (type?.name ?? node.name).replace(/Request$/, '');
}

// An OrganizationRequest (Execute's request, or one item of a collection): the message name and its Parameters.
function requestOf(node) {
  const suppliedId = kid(node, NS.a, 'RequestId');
  const requestId = !suppliedId || isNilNode(suppliedId) ? undefined : suppliedId.text.trim();
  if (requestId !== undefined && !GUID.test(requestId))
    throw invalid('OrganizationRequest.RequestId requires a GUID value.');
  const name = messageOf(node);
  const type = typeKey(node);
  const untyped = [undefined, 'OrganizationRequest'].includes(type?.name);
  const params = new Map();
  for (const pair of kids(node, NS.a, 'Parameters')) {
    const key = kidText(pair, NS.b, 'key');
    const value = kid(pair, NS.b, 'value');
    const declaredEntity = key === 'Target' && ENTITY_TARGET_MESSAGES.has(name);
    params.set(key, declaredEntity ? decodeDeclaredEntity(value) : valueOf(value));
  }
  return { name, params, requestId, untyped, responseClass: responseClassOf(type) };
}

// The SDK's message assembly has a response class for each request class, also for a message without results: a client casts
// the answer of its DeleteOpenInstancesRequest to DeleteOpenInstancesResponse.
const responseClassOf = (type) =>
  type?.uri === NS.g && type.name.endsWith('Request') ? type.name.replace(/Request$/, 'Response') : null;
const withResponseClass = (result, { responseClass }) =>
  responseClass && result.responseType === 'OrganizationResponse'
    ? { ...result, responseType: responseClass, namespace: NS.g }
    : result;

// Body operations: the SDK element children are named after the parameters, so they are mapped to the Execute names.
function bodyRequest(name, node) {
  const get = (local) => valueOf(node.children.find((child) => child.name === local));
  const reference = (logical, id) => ({
    type: 'EntityReference',
    logicalName: logical?.value ?? null,
    id: id?.value ?? null,
  });
  const params = new Map();
  switch (name) {
    case 'Create':
    case 'Update':
      params.set('Target', decodeDeclaredEntity(node.children.find((child) => child.name === 'entity')));
      break;
    case 'Retrieve':
      params.set('Target', reference(get('entityName'), get('id')));
      params.set('ColumnSet', decodeColumnSet(node.children.find((child) => child.name === 'columnSet')));
      break;
    case 'RetrieveMultiple':
      params.set('Query', get('query'));
      break;
    case 'Delete':
      params.set('Target', reference(get('entityName'), get('id')));
      break;
    case 'Associate':
    case 'Disassociate': {
      params.set('Target', reference(get('entityName'), get('entityId')));
      const relationship = node.children.find((child) => child.name === 'relationship');
      params.set('Relationship', { type: 'Relationship', schemaName: localText(relationship, 'SchemaName') });
      const related = node.children.find((child) => child.name === 'relatedEntities');
      params.set('RelatedEntities', {
        type: 'EntityReferenceCollection',
        values: (related?.children ?? []).map((item) => ({
          type: 'EntityReference',
          logicalName: localText(item, 'LogicalName'),
          id: localText(item, 'Id'),
        })),
      });
      break;
    }
    default:
      break;
  }
  return { name, params };
}

function criteriaOf(node) {
  if (!node || isNilNode(node)) return { filterOperator: 'And', conditions: [], filters: [] };
  return {
    filterOperator: kidText(node, NS.a, 'FilterOperator') ?? 'And',
    conditions: kids(node, NS.a, 'Conditions').map(conditionOf),
    filters: kids(node, NS.a, 'Filters').map(criteriaOf),
    filterHint: kidText(node, NS.a, 'FilterHint'),
    isQuickFindFilter: ['true', '1'].includes(kidText(node, NS.a, 'IsQuickFindFilter')),
    anyAllFilterLinkEntity:
      kid(node, NS.a, 'AnyAllFilterLinkEntity') && !isNilNode(kid(node, NS.a, 'AnyAllFilterLinkEntity'))
        ? linkOf(kid(node, NS.a, 'AnyAllFilterLinkEntity'))
        : null,
  };
}

function conditionOf(node) {
  return {
    entityName: kidText(node, NS.a, 'EntityName'),
    attributeName: kidText(node, NS.a, 'AttributeName'),
    operator: operatorOf(kidText(node, NS.a, 'Operator')),
    values: kids(node, NS.a, 'Values').map((item) => valueOf(item)),
    compareColumns: ['true', '1'].includes(kidText(node, NS.a, 'CompareColumns')),
  };
}

const ordersOf = (node) =>
  kids(node, NS.a, 'Orders').map((order) => {
    assertSoapQueryProperties(order, 'OrderExpression', { Alias: 'string' });
    return {
      attributeName: kidText(order, NS.a, 'AttributeName'),
      entityName: kidText(order, NS.a, 'EntityName'),
      orderType: operatorOf(kidText(order, NS.a, 'OrderType')),
    };
  });

function columnSetOf(node, name = 'ColumnSet') {
  const set = kid(node, NS.a, name) ?? (name === 'Columns' ? kid(node, NS.a, 'ColumnSet') : null);
  return set ? decodeColumnSet(set) : undefined;
}

function pageInfoOf(node) {
  const page = kid(node, NS.a, 'PageInfo');
  if (!page) return undefined;
  return {
    count: intOrNull(kidText(page, NS.a, 'Count')),
    pageNumber: intOrNull(kidText(page, NS.a, 'PageNumber')),
    pagingCookie: kidText(page, NS.a, 'PagingCookie'),
    returnTotalRecordCount: ['true', '1'].includes(kidText(page, NS.a, 'ReturnTotalRecordCount')),
  };
}

function linkOf(node) {
  assertSoapQueryProperties(node, 'LinkEntity', { ForceSeek: 'string' });
  return {
    linkFromEntityName: kidText(node, NS.a, 'LinkFromEntityName'),
    linkFromAttributeName: kidText(node, NS.a, 'LinkFromAttributeName'),
    linkToEntityName: kidText(node, NS.a, 'LinkToEntityName'),
    linkToAttributeName: kidText(node, NS.a, 'LinkToAttributeName'),
    joinOperator: operatorOf(kidText(node, NS.a, 'JoinOperator')) ?? 'Inner',
    entityAlias: kidText(node, NS.a, 'EntityAlias'),
    columns: columnSetOf(node, 'Columns'),
    linkCriteria: criteriaOf(kid(node, NS.a, 'LinkCriteria')),
    linkEntities: kids(node, NS.a, 'LinkEntities').map(linkOf),
    orders: ordersOf(node),
  };
}

function queryModel(node) {
  assertSoapQueryProperties(node, 'QueryExpression', { ForceSeek: 'string', SubQueryExpression: 'object' });
  return {
    entityName: kidText(node, NS.a, 'EntityName'),
    columnSet: columnSetOf(node),
    criteria: criteriaOf(kid(node, NS.a, 'Criteria')),
    linkEntities: kids(node, NS.a, 'LinkEntities').map(linkOf),
    orders: ordersOf(node),
    distinct: ['true', '1'].includes(kidText(node, NS.a, 'Distinct')),
    noLock: ['true', '1'].includes(kidText(node, NS.a, 'NoLock')),
    dataSource: kidText(node, NS.a, 'DataSource') || undefined,
    queryHints: kidText(node, NS.a, 'QueryHints') || undefined,
    topCount: intOrNull(kidText(node, NS.a, 'TopCount')),
    pageInfo: pageInfoOf(node),
  };
}

function byAttributeModel(node) {
  return {
    entityName: kidText(node, NS.a, 'EntityName'),
    attributes: kids(node, NS.a, 'Attributes').map((item) => item.text.trim()),
    values: kids(node, NS.a, 'Values').map((item) => valueOf(item)),
    columnSet: columnSetOf(node),
    orders: ordersOf(node),
    distinct: ['true', '1'].includes(kidText(node, NS.a, 'Distinct')),
    noLock: ['true', '1'].includes(kidText(node, NS.a, 'NoLock')),
    dataSource: kidText(node, NS.a, 'DataSource') || undefined,
    topCount: intOrNull(kidText(node, NS.a, 'TopCount')),
    pageInfo: pageInfoOf(node),
  };
}

// ---- Identity: the router's user and caller, or the SOAP CallerId / CallerObjectId impersonation
function actingAs(c, api, headers) {
  const objectId = headers.CallerObjectId;
  const byId = headers.CallerId;
  if (!objectId && !byId) return { user: c.user, caller: c.caller, identity: c.identity };
  const { principals } = api;
  const user = objectId ? principals.byObjectId(objectId) : principals.byId(byId);
  const refusal = user && principals.impersonationRefusal(c.caller, user);
  if (refusal) throw refusal;
  if (!principals.canImpersonate(c.caller))
    throw privilegeDeniedError(c.caller, 'prvActOnBehalfOfAnotherUser', 'systemuser');
  if (!user) throw invalid('Invalid argument.');
  if (user.isdisabled === true)
    throw new DataError(`The specified user(Id = ${user.systemuserid}) is disabled.`, 401, 'Disabled', {
      innerCode: '0x80040225',
    });
  return {
    // As over the Web API: a right counts only when the caller holds it too.
    user: principals.effectivePrincipal(c.caller, user),
    caller: c.caller,
    identity: {
      ...c.identity,
      id: user.systemuserid,
      systemUserId: user.systemuserid,
      businessUnitId: refOf(user.businessunitid),
      dataverse: { ...c.identity?.dataverse, accessMode: user.accessmode, callerId: c.caller.systemuserid },
    },
  };
}

// ---- Web API calls: each message is one call on the record handlers, with the router's context shape
async function web(
  s,
  method,
  path,
  {
    body,
    query = {},
    prefer = '',
    headers = {},
    sdkQuery,
    sdkColumns,
    sdkTarget,
    sdkCreateId,
    sdkOperation,
    sdkEntity,
  } = {},
) {
  const url = new URL(`/api/data/${s.version}/${path}`, s.origin);
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
  const route = parseDataverseRoute(url.pathname);
  if (!route || route.kind === 'unknown' || route.kind === 'invalid')
    throw invalid(`The SOAP message addressed an unknown resource '${path}'.`, '0x8006088a');
  const call = (sdkResponseToken) =>
    s.api.records.handle({
      method,
      route,
      url,
      origin: s.origin,
      version: route.version,
      prefer: parsePrefer(prefer),
      headers: {
        prefer,
        ...(s.suppressDuplicateDetection === undefined
          ? {}
          : { 'mscrm.suppressduplicatedetection': String(s.suppressDuplicateDetection) }),
        ...solutionHeaders(s),
        ...(method === 'GET' && s.sessionToken ? { 'mscrm.sessiontoken': s.sessionToken } : {}),
        ...headers,
      },
      body,
      user: s.user,
      caller: s.caller,
      identity: s.identity,
      requestId: s.requestId,
      bypassCustomPlugins: s.bypassCustomPlugins === true,
      bypassCustomAsync: s.bypassCustomAsync === true,
      bypassStepIds: s.bypassStepIds ?? [],
      systemParameters: s.systemParameters,
      sdkReferences: true,
      sdkOperation,
      sdkQuery,
      sdkColumns,
      sdkTarget,
      sdkCreateId,
      sdkResponseToken,
    });
  const result = sdkOperation ? await captureSoapResponse(s, sdkOperation, sdkEntity, call) : await call(undefined);
  if (result?.headers?.['x-ms-session-token']) s.responseSessionToken = result.headers['x-ms-session-token'];
  return result ?? { status: 204, headers: {} };
}
const sdkRef = (logicalName, id) => ({ $type: 'EntityReference', logicalName, id, name: null });
// A named message's main-operation Update (Assign, SetState): no PreValidation, no ConcurrencyBehavior and no nested
// SetStateDynamicEntity, under the message's stage-30 context; Assign's runs as SYSTEM (recorded native soapMessages,
// sdkMessages). The caller's privileges still decide whether it may write.
async function namedUpdate(s, logical, id, data, system = false, extra = {}) {
  const store = s.api.store,
    previous = store.pluginPlatformUserId;
  if (system)
    store.pluginPlatformUserId =
      store.tableRows('systemuser').find((row) => row.fullname === 'SYSTEM')?.systemuserid ?? previous;
  try {
    await s.api.records.updateInternal(s, logical, id, data, {
      writeOptions: { skipPreValidation: true, omitConcurrencyBehavior: true, stateMessage: false, ...extra },
    });
    return {};
  } finally {
    store.pluginPlatformUserId = previous;
  }
}
// A named message and the Update its main operation delegates commit as one request transaction, so the message's
// asynchronous steps and those of the delegated Update and UpdateMultiple are queued together on commit (recorded native
// soapMessages: Assign/40 or SetStateDynamicEntity/40 with Update/40 and UpdateMultiple/40, all Mode 1, Depth 1).
function namedTransaction(s, fn) {
  const atomic = () => (s.api.runAtomic ? s.api.runAtomic(fn) : s.api.store.transact(fn));
  return s.api.change ? s.api.change(atomic) : atomic();
}
async function captureSoapResponse(s, operation, entity, execute) {
  const captured = await captureSdkResponseAsync(s.api.store, operation, entity, execute);
  s.sdkResults = captured.results;
  return captured.value;
}

// Lookup columns are set through their navigation (the relationship whose lookup is the column).
// A lookup to several tables has a navigation for each: the one to `table` is taken.
function lookupNav(store, mapping, attribute, table) {
  const relationships = relationshipsOf(store, mapping.logicalName, mapping.relationships);
  if (relationships[attribute]?.many === false) return attribute;
  const navigations = Object.keys(relationships).filter(
    (nav) => relationships[nav].many === false && relationships[nav].from === attribute,
  );
  return navigations.find((nav) => relationships[nav].entity === table) ?? navigations[0] ?? attribute;
}

/** The table a lookup reference is looked up in, with the navigation to it; `write` as writtenReferenceTable reads it. */
function lookupReference(s, mapping, name, { logicalName, id }, write) {
  const table = writtenReferenceTable(s.api.store, mapping, name, { name: logicalName, id }, write);
  if (!table) throw invalid(`The lookup ${name} names no entity.`, '0x80048d19');
  assertParentCustomer(mapping, name, mappingOf(s.api, table).logicalName);
  return { table, nav: lookupNav(s.api.store, mapping, name, table) };
}

// A decimal or Money lexeme is parsed as the Web API parses its JSON number: no digit goes through Number.
function exactDecimal(text, name) {
  if (text == null) return null;
  if (!decimalParts(text)) throw invalid(`The value '${text}' is not a valid decimal for ${name}.`);
  return parseNumericLiteral(text);
}

function jsonValue(v, name) {
  switch (v.type) {
    case 'string':
    case 'guid':
    case 'boolean':
    case 'base64':
      return v.value;
    case 'decimal':
    case 'Money':
      return exactDecimal(v.value, name);
    case 'int':
    case 'double':
    case 'OptionSetValue':
      return num(v.value);
    case 'long':
      return typeof v.value === 'string' ? v.value : num(v.value);
    case 'OptionSetValueCollection':
      return v.values.filter((item) => item != null).join(',');
    case 'dateTime':
      if (Number.isNaN(Date.parse(v.value)))
        throw invalid(`The value '${v.value}' is not a valid date-time for ${name}.`);
      return v.value;
    default:
      throw invalid(`Attribute ${name} has a value type '${v.type}' the simulator does not write.`);
  }
}

// Entity attributes as a Web API body: lookups become nav@odata.bind, everything else is a plain property.
function attributesJson(s, entity, operation) {
  if (entity.relatedEntities?.length)
    throw new DataError(
      'SOAP Entity.RelatedEntities requires a qualified graph-write adapter.',
      501,
      'LocalSoapInputUnsupported',
    );
  const mapping = mappingOf(s.api, entity.logicalName);
  const out = {};
  const write = { operation, columns: [...(entity.attributes ?? new Map()).keys()] };
  for (const [name, value] of entity.attributes ?? [])
    if (!isDerivedColumn(s, mapping, name)) writeAttributeJson(s, entity, mapping, out, name, value, write);
  return out;
}

// A column the platform derives and a Solution export does not state: exchangerate, <money>_base, the parts of a file or an
// image. A client that writes a retrieved Entity back sends them: the organization service leaves out what is not valid for
// the write, where the Web API refuses a property it does not know. It leaves out a file column too, whatever its value:
// only the file messages change a file (recorded 2026-12-22, two runs: another row's file id, an unknown id and null).
function isDerivedColumn(s, mapping, name) {
  const { store, metadataFields } = s.api;
  if (fileColumnKind(mapping, name) === 'file') return true;
  if (store.fieldDefinition(mapping.logicalName, name, metadataFields)) return false;
  if (isFileCompanion(mapping, name)) return true;
  if (name === 'exchangerate') return columnOf(s, mapping.logicalName, name) !== undefined;
  const base = /^(.+)_base$/.exec(name)?.[1];
  return base !== undefined && fieldKind(columnOf(s, mapping.logicalName, base)) === 'money';
}

function writeAttributeJson(s, entity, mapping, out, name, value, write) {
  const { store } = s.api;
  if (value?.type === 'EntityReference') {
    if (value.id == null && !value.keyAttributes?.size) out[`${lookupNav(store, mapping, name)}@odata.bind`] = null;
    // An empty name is recorded for the messages that write rows; no name at all is not.
    else if (value.logicalName == null || (value.logicalName === '' && !write.operation))
      throw invalid(`The lookup ${name} names no entity.`, '0x80048d19');
    else {
      const { table, nav } = lookupReference(s, mapping, name, value, write);
      out[`${nav}@odata.bind`] = `/${setOf(s.api, table)}(${recordKey(s, value, 'lookup')})`;
    }
  } else if (value == null) {
    const lookup = fieldKind(columnOf(s, entity.logicalName, name)) === 'lookup';
    if (lookup) out[`${lookupNav(store, mapping, name)}@odata.bind`] = null;
    else out[name] = null;
  } else {
    out[name] = jsonValue(value, name);
    // The SDK has one DateTime: a date-only column takes its date.
    if (value.type === 'dateTime' && isDateOnlyField(columnOf(s, entity.logicalName, name)))
      out[name] = out[name].slice(0, 10);
  }
}

const idFromLocation = (location) => {
  const id = /\(([^()]+)\)$/.exec(location ?? '')?.[1];
  if (!id)
    throw new DataError('The service did not name the record it wrote.', 500, 'Unexpected', {
      innerCode: '0x80040216',
    });
  return id;
};

// The SDK type of a number, by the column's own type: a Double, Decimal, Money or BigInt column keeps its type for a whole
// number too, since GetAttributeValue<T> casts the value it reads.
const COLUMN_NUMBERS = new Map([
  ['double', 'double'],
  ['float', 'double'],
  ['decimal', 'decimal'],
  ['money', 'Money'],
  ['bigint', 'long'],
]);
const columnType = (definition) => String(definition?.dataverseType ?? definition?.type ?? '').toLowerCase();

// A number of a column the metadata does not type, or a computed one (a count, a date part): typed by its size.
function typedNumber(value) {
  if (!Number.isInteger(value)) return { type: 'double', value };
  return value >= INT_MIN && value <= INT_MAX ? { type: 'int', value } : { type: 'long', value: String(value) };
}

// The digits of a number, never with an exponent (xs:decimal has none). A lexeme keeps the scale that the Web API JSON
// shows for the same value (Money's four digits).
const numberText = (value) => value.lexeme ?? decimalText(decimalParts(value));

function typedColumnNumber(value, definition) {
  if (fieldKind(definition) === 'choice') return { type: 'OptionSetValue', value: Number(numberText(value)) };
  const type = COLUMN_NUMBERS.get(columnType(definition));
  if (type === 'double') return { type, value: Number(value.value ?? value) };
  if (type && (type !== 'long' || decimalParts(value).scale === 0)) return { type, value: numberText(value) };
  return isExactNumeric(value) ? { type: 'decimal', value: numberText(value) } : typedNumber(value);
}

// The definition of a column: the mapping's own, else the platform column that a Solution export leaves out (createdon,
// versionnumber, exchangerate, <money>_base, a file's or an image's companions). Read once for each message.
function columnOf(s, logical, key) {
  const columns = (s.columnDefinitions ??= new Map());
  const name = `${logical}.${key}`;
  if (!columns.has(name)) {
    const { store } = s.api;
    columns.set(
      name,
      store.fieldDefinition(logical, key, s.api.metadataFields) ??
        (primaryTable(s.api, logical) ? store.platformFields?.(logical)?.[key] : undefined),
    );
  }
  return columns.get(name);
}

// A managed property column: the stored flag, or the Web API's { Value, CanBeChanged, ManagedPropertyLogicalName }.
const managedProperty = (key, value) => ({
  type: 'BooleanManagedProperty',
  value: typeof value === 'object' ? value.Value : value === true,
  canBeChanged: value.CanBeChanged ?? true,
  logicalName: value.ManagedPropertyLogicalName ?? managedPropertyName(key),
});

function typedText(value, kind, isId) {
  if ((isId || kind === 'guid' || kind === 'file') && GUID.test(value)) return { type: 'guid', value };
  // A date-only column has no time zone: its SDK DateTime is midnight of an unspecified kind.
  if (kind === 'datetime' && /^\d{4}-\d{2}-\d{2}(?:T|$)/.test(value))
    return { type: 'dateTime', value: value.length === 10 ? `${value}T00:00:00` : value };
  if (kind === 'multichoice' && /^-?\d+(?:,-?\d+)*$/.test(value))
    return { type: 'OptionSetValueCollection', values: value.split(',').map(Number) };
  return { type: 'string', value };
}

function typedValue(s, logical, key, value) {
  if (value == null) return null;
  const definition = columnOf(s, logical, key);
  if (isExactNumeric(value) || typeof value === 'number') return typedColumnNumber(value, definition);
  if (definition?.dataverseType === 'managedproperty') return managedProperty(key, value);
  if (typeof value === 'boolean') return { type: 'boolean', value };
  if (value instanceof Date) return { type: 'dateTime', value }; // encoded by dateText, which rejects an invalid Date as a fault
  if (typeof value !== 'string') return { type: 'string', value: String(value) };
  if (columnType(definition) === 'image') return { type: 'base64', value };
  return typedText(value, fieldKind(definition), key === mappingOf(s.api, logical).idColumn);
}

// The table and column behind a FetchXML result key, when the SDK returns it as an AliasedValue: a linked, aliased,
// grouped or aggregated column (`columns` describes the fetch, see fetchxml-engine.mjs). Null for a plain root column.
function aliasedColumn(columns, key) {
  const column = columns?.columns.find((item) => item.key === key);
  if (column) return column.aliased || column.alias != null ? column : null;
  const dot = key.indexOf('.');
  return dot < 0 ? null : { entity: columns?.aliases[key.slice(0, dot)], attribute: key.slice(dot + 1) };
}

// A column that holds a record, and the column name it has in the SDK; null for every other column.
function referenceOf(row, key, value) {
  const lookupName = /^_.+_value$/.test(key) ? key.slice(1, -6) : null;
  const target = row[`${key}${LOOKUP_NAME}`];
  if (lookupName == null && target === undefined) return null;
  const name = row[`${key}${FORMATTED}`] ?? null;
  return {
    lookupName,
    typed: value == null ? null : { type: 'EntityReference', logicalName: target ?? null, id: value, name },
  };
}

// A count is a number whatever the column it counts; every other value keeps the type of its own column.
function typedResult(s, logical, key, value, aliased) {
  if (aliased?.aggregate?.startsWith('count') && typeof value === 'number') return typedNumber(value);
  return typedValue(s, aliased?.entity ?? logical, aliased?.attribute ?? key, value);
}

// A Web API row (annotations requested) as an SDK Entity. `columns` are the column descriptors of a FetchXML page.
function entityFrom(s, logical, row, columns) {
  const attributes = new Map();
  const formattedValues = new Map();
  const { idColumn } = mappingOf(s.api, logical);
  for (const [key, value] of Object.entries(row)) {
    // An SDK Entity holds no attribute for a column without a value (Learn "Null column values are not returned").
    if (key.includes('@') || value == null) continue;
    const reference = referenceOf(row, key, value);
    const name = reference?.lookupName ?? key;
    const aliased = name === key ? aliasedColumn(columns, key) : null;
    const typed = reference ? reference.typed : typedResult(s, logical, key, value, aliased);
    attributes.set(
      name,
      aliased ? { type: 'AliasedValue', entity: aliased.entity, attribute: aliased.attribute, value: typed } : typed,
    );
    // The label of a lookup is its row's name (recorded 2026-12-22, two runs).
    const text = row[`${key}${FORMATTED}`];
    if (text != null) formattedValues.set(name, text);
  }
  return {
    type: 'Entity',
    logicalName: logical,
    id: (aliasedColumn(columns, idColumn) ? null : row[idColumn]) ?? (columns ? EMPTY_GUID : null),
    attributes,
    formattedValues,
  };
}

function collectionFrom(s, logical, body, columns) {
  const annotation = (term) => body[ANNOTATION(term)];
  return {
    type: 'EntityCollection',
    entityName: logical,
    entities: (body.value ?? []).map((row) => entityFrom(s, logical, row, columns)),
    moreRecords: annotation('morerecords') === true,
    pagingCookie: annotation('fetchxmlpagingcookie') ?? null,
    totalRecordCount: annotation('totalrecordcount') ?? -1,
    totalRecordCountLimitExceeded: annotation('totalrecordcountlimitexceeded') === true,
    minActiveRowVersion: '-1',
  };
}

// The row id: the SDK Entity.Id, else the primary-key attribute the Target carries (SDK clients often set only that).
// The record id an entity or reference names: its Id, else its primary-key attribute.
const idOf = (api, entity) =>
  (entity?.id === EMPTY_GUID ? null : entity?.id) ??
  (entity?.logicalName ? entity.attributes?.get?.(mappingOf(api, entity.logicalName).idColumn)?.value : null);
const requireId = (api, entity, what) => {
  const id = idOf(api, entity);
  if (!id) throw invalid(`The ${what} names no record Id.`);
  return id;
};
const recordKey = (s, target, what) =>
  target?.keyAttributes?.size ? keyPredicate(s, target) : requireId(s.api, target, what);
// The URL path of the row a request addresses. A key value is text of the caller's: written as it is, its '#' or '?' would
// end the path and its '%20' would name another row. The links inside a body (recordKey, bulkKey) are not URL-decoded.
const pathKey = (key) => key.replace(KEY_PATH_RESERVED, encodeURIComponent);
const rowPath = (s, target, what) => `${setOf(s.api, target.logicalName)}(${pathKey(recordKey(s, target, what))})`;
const partitionQuery = (s) => (s.partitionId == null ? {} : { partitionId: s.partitionId });

async function createRow(s, entity) {
  const result = await web(s, 'POST', setOf(s.api, entity.logicalName), {
    body: attributesJson(s, entity, 'create'),
    sdkCreateId: entity.id,
    sdkOperation: 'create',
    sdkEntity: entity.logicalName,
  });
  return idFromLocation(result.headers?.['OData-EntityId']);
}

async function retrieveRow(s, target, columnSet) {
  if (columnSet === null)
    throw new DataError(
      'A nil SOAP Retrieve ColumnSet requires a separately qualified input adapter.',
      501,
      'LocalSoapInputUnsupported',
    );
  const select =
    columnSet && !columnSet.allColumns
      ? { $select: columnSet.columns?.length ? columnSet.columns.join(',') : primaryOf(s.api, target.logicalName) }
      : {};
  const result = await web(s, 'GET', rowPath(s, target, 'Retrieve'), {
    query: { ...select, ...partitionQuery(s), ...(s.unmask ? { UnMaskedData: 'true' } : {}) },
    prefer: ANNOTATIONS,
    sdkColumns: columnSet
      ? { allColumns: columnSet.allColumns === true, columns: [...(columnSet.columns ?? [])] }
      : undefined,
    sdkTarget: toSdkValue(target),
    sdkOperation: 'retrieve',
    sdkEntity: target.logicalName,
  });
  return entityFrom(s, target.logicalName, result.body);
}

// The table a RetrieveMultiple query reads: the FetchXML entity name, else the QueryExpression / QueryByAttribute entity.
const queriedTable = (query, model = query?.model) =>
  (query?.type === 'Fetch'
    ? /<entity\b[^>]*?\bname\s*=\s*["']([^"']+)["']/i.exec(query.xml ?? '')?.[1]
    : model?.entityName) ?? null;
// The query kind a message carries (D-R3-8): FetchXML, or a QueryExpression (a QueryByAttribute is one too).
const queryKind = (query) => {
  if (query?.type === 'Fetch') return 'fetchxml';
  if (query?.type === 'QueryExpression' || query?.type === 'QueryByAttribute') return 'queryexpression';
  return undefined;
};

async function retrieveMany(s, query) {
  const model = query.type === 'QueryByAttribute' ? fromQueryByAttribute(query.model) : query.model;
  const fetchXml =
    query.type === 'Fetch' ? query.xml : toFetchXml(model, { primaryIdOf: (name) => primaryOf(s.api, name) });
  const logical = queriedTable(query, model);
  if (!logical) throw invalid('The query names no entity.');
  const result = await web(s, 'GET', setOf(s.api, logical), {
    query: { fetchXml, ...(s.unmask ? { UnMaskedData: 'true' } : {}) },
    prefer: ANNOTATIONS,
    sdkQuery: query.type === 'Fetch' ? undefined : toSdkQuery(query.model, query.type),
    sdkOperation: 'retrievemultiple',
    sdkEntity: logical,
  });
  return collectionFrom(s, logical, result.body, result.fetchColumns);
}

async function updateRow(s, entity) {
  await web(s, 'PATCH', rowPath(s, entity, 'Update'), {
    body: attributesJson(s, entity, 'update'),
    headers: { 'if-match': '*' },
    sdkOperation: 'update',
    sdkEntity: entity.logicalName,
  });
}

// The bulk messages are the Web API actions of the same names, bound to the one table their targets name.
function bulkAction(s, message, targets, rowOf) {
  const tables = new Set(targets.map((target) => target.logicalName));
  if (tables.size !== 1) throw invalid(`${message} requires the parameter Targets with the rows of one table.`);
  const mapping = mappingOf(s.api, targets[0].logicalName);
  return web(s, 'POST', `${mapping.entitySet}/Microsoft.Dynamics.CRM.${message}`, {
    body: { Targets: targets.map((target) => rowOf(mapping, target)) },
    query: partitionQuery(s),
  });
}

const updateRows = (s, entities) =>
  bulkAction(s, 'UpdateMultiple', entities, (mapping, entity) => ({
    ...entityRow(s, entity, 'bulk'),
    [mapping.idColumn]: requireId(s.api, entity, 'UpdateMultiple'),
  }));

// How a bulk target's key attributes name its row. A key holding the primary key (an elastic row's id and partitionid,
// which the SDK sends as strings) is the row's own columns; any other key is addressed as Upsert addresses it.
function bulkKey(s, mapping, target) {
  const keys = target.keyAttributes;
  if (keys.has(mapping.idColumn))
    return Object.fromEntries([...keys].map(([name, item]) => [name, item?.value ?? item]));
  return { '@odata.id': `${mapping.entitySet}(${keyPredicate(s, target)})` };
}

// A row to create or upsert: named by its key attributes, as Upsert, else by its own id when it has one.
function bulkRow(s, mapping, entity) {
  const row = entityRow(s, entity, 'bulk');
  if (entity.keyAttributes?.size) Object.assign(row, bulkKey(s, mapping, entity));
  else if (entity.id && entity.id !== EMPTY_GUID) row[mapping.idColumn] = entity.id;
  return row;
}

async function createRows(s, entities) {
  const result = await bulkAction(s, 'CreateMultiple', entities, (mapping, entity) => bulkRow(s, mapping, entity));
  return writeSoapReply(s, 'CreateMultiple', new Map([['Ids', { type: 'GuidArray', values: result.body.Ids ?? [] }]]));
}

async function upsertRows(s, entities) {
  const result = await bulkAction(s, 'UpsertMultiple', entities, (mapping, entity) => bulkRow(s, mapping, entity));
  const values = result.upserted.map(
    ({ created, id }) =>
      new Map([
        ['RecordCreated', { type: 'boolean', value: created }],
        ['Target', { type: 'EntityReference', logicalName: entities[0].logicalName, id }],
      ]),
  );
  return writeSoapReply(s, 'UpsertMultiple', new Map([['Results', { type: 'UpsertResponses', values }]]));
}

async function deleteRows(s, references) {
  await bulkAction(s, 'DeleteMultiple', references, (mapping, target) =>
    target.keyAttributes?.size
      ? bulkKey(s, mapping, target)
      : { [mapping.idColumn]: requireId(s.api, target, 'DeleteMultiple') },
  );
  // The SDK has no DeleteMultipleResponse class, so the answer is a plain OrganizationResponse.
  return { ...writeSoapReply(s, 'DeleteMultiple'), responseType: 'OrganizationResponse' };
}

async function principalAccessReply(s, target, principal) {
  if (!idOf(s.api, target)) throw emptyTarget(target.logicalName);
  if (!['systemuser', 'team', 'organization'].includes(principal.logicalName))
    throw invalid('RetrievePrincipalAccess requires a Principal that is a user, a team or the organization.');
  const rights = await retrievePrincipalAccess(s.api, {
    logical: mappingOf(s.api, target.logicalName).logicalName,
    rowId: requireId(s.api, target, 'RetrievePrincipalAccess'),
    subjectTable: principal.logicalName,
    subjectId: requireId(s.api, principal, 'RetrievePrincipalAccess principal'),
    context: s,
  });
  // The data contract writes a flags value as space-separated names.
  const value = rights.replaceAll(', ', ' ');
  return reply('RetrievePrincipalAccess', new Map([['AccessRights', { type: 'AccessRights', value }]]), NS.g);
}

// The Web API's sharing actions (dataverse-api.mjs shareAction) answer the SDK requests of the same names: their checks,
// audit row and plug-in pipeline are the message's. PrincipalAccess is a declared member type: AccessMask writes a flags
// value as space-separated names, where None is no right.
async function shareReply(s, name, p) {
  if (!s.share) throw notSimulated(name);
  const link = (reference, what) => {
    const { entitySet, logicalName } = mappingOf(s.api, reference?.logicalName);
    const id = requireId(s.api, reference, `${name} ${what}`);
    return {
      '@odata.id': `${entitySet}(${id})`,
      '@odata.type': `Microsoft.Dynamics.CRM.${logicalName}`,
    };
  };
  const body = { Target: link(p('Target'), 'Target') };
  if (name === 'RevokeAccess') body.Revokee = link(p('Revokee'), 'Revokee');
  else {
    const access = p('PrincipalAccess').node;
    const principal = kid(access, NS.g, 'Principal');
    const mask = kidText(access, NS.g, 'AccessMask');
    body.PrincipalAccess = {
      Principal: principal && !isNilNode(principal) ? link(decodeReference(principal), 'Principal') : null,
      AccessMask: mask && mask !== 'None' ? mask.replaceAll(/\s+/g, ',') : null,
    };
  }
  await s.share(name, body, s);
  return reply(name, new Map(), NS.g);
}

const fetchResultset = (s, rows) =>
  resultsetXml(rows, {
    typeCodeOf: (table) => tableTypeCode(s.api.store, table) ?? objectTypeCode(table),
    isTableName: (table, column) =>
      s.api.store.fieldDefinition(table, column, s.api.metadataFields)?.dataverseType === 'entityname',
  });

async function deleteRow(s, target) {
  await web(s, 'DELETE', rowPath(s, target, 'Delete'), {
    query: partitionQuery(s),
    sdkOperation: 'delete',
    sdkEntity: target.logicalName,
  });
}

// Alternate-key addressing: the Target's KeyAttributes as name='value' pairs.
const KEY_LITERALS = new Set(['guid', 'int', 'long', 'decimal', 'double', 'boolean', 'dateTime']);
function keyPredicate(s, target) {
  const pairs = [...(target.keyAttributes ?? [])];
  if (!pairs.length) throw invalid("Upsert needs the Target's Id or its key attributes.");
  return pairs
    .map(([name, item]) => {
      // A URL names a lookup of a key by its value property.
      if (item?.type === 'EntityReference') return `_${name}_value=${requireId(s.api, item, 'key attribute ' + name)}`;
      const value = String(item?.value ?? item);
      if (!KEY_LITERALS.has(item?.type)) return `${name}='${value.replaceAll("'", "''")}'`;
      const day = item.type === 'dateTime' && isDateOnlyField(columnOf(s, target.logicalName, name));
      return `${name}=${day ? value.slice(0, 10) : value}`;
    })
    .join(',');
}

async function upsertRow(s, target) {
  const mapping = mappingOf(s.api, target.logicalName);
  // The SDK writes an unset Entity.Id as the empty GUID. Key attributes name the row first, and a row created by its key
  // takes the caller's own id; upsertRefusal (upsert-target.mjs) checks the two together. Without a key the row's id names it
  // (Entity.Id or the primary key column); the empty GUID alone creates a row.
  const id = idOf(s.api, target) ?? target.id;
  const keyed = target.keyAttributes?.size > 0;
  const key = keyed || !id ? pathKey(keyPredicate(s, target)) : id;
  const result = await web(s, 'PATCH', `${mapping.entitySet}(${key})`, {
    body: attributesJson(s, target, 'upsert'),
    prefer: RETURN_REPRESENTATION,
    ...(keyed && id ? { sdkCreateId: id } : {}),
  });
  return { created: result.status === 201, id: result.body?.[mapping.idColumn] ?? null };
}

async function relate(s, target, relationship, related, remove) {
  const parameters = {
    Target: {
      $type: 'EntityReference',
      logicalName: target?.logicalName,
      id: requireId(s.api, target, 'Associate'),
      name: target?.name ?? null,
    },
    Relationship: {
      $type: 'Relationship',
      schemaName: relationship?.schemaName,
      primaryEntityRole: relationship?.primaryEntityRole ?? null,
    },
    RelatedEntities: {
      $type: 'EntityReferenceCollection',
      values: (related?.values ?? []).map((ref) => ({
        $type: 'EntityReference',
        logicalName: ref.logicalName,
        id: ref.id,
        name: ref.name ?? null,
      })),
    },
  };
  const binding = associationRequestBinding(s.api.store, parameters, s.identity, { navigationFallback: true });
  const url = new URL(
    `/api/data/${s.version}/${binding.mapping.entitySet}(${binding.id})/${binding.navigation}/$ref`,
    s.origin,
  );
  const context = {
    method: remove ? 'DELETE' : 'POST',
    route: parseDataverseRoute(url.pathname),
    url,
    origin: s.origin,
    version: s.version,
    prefer: parsePrefer(''),
    headers: {},
    user: s.user,
    caller: s.caller,
    identity: s.identity,
    requestId: s.requestId,
    bypassCustomPlugins: s.bypassCustomPlugins === true,
    bypassCustomAsync: s.bypassCustomAsync === true,
    bypassStepIds: s.bypassStepIds ?? [],
    systemParameters: s.systemParameters,
  };
  const write = (sdkResponseToken) =>
    s.api.records[remove ? 'disassociateInternal' : 'associateInternal'](
      context,
      binding.entity,
      binding.id,
      binding.navigation,
      binding.related.values.map((ref) => ref.id),
      {
        associationParameters: { ...parameters, RelatedEntities: binding.related },
        // Disassociate empties the lookup also when it names another row (recorded 2026-12-24, two runs).
        writeOptions: {
          sdkResponseToken,
          clearLookup: remove,
          ...(s.partitionId == null ? {} : { partitionId: s.partitionId }),
        },
      },
    );
  // One SOAP message has one RelatedEntities collection and one atomic main
  // operation, even when a later member or PostOperation step refuses it.
  await captureSoapResponse(s, remove ? 'disassociate' : 'associate', binding.entity, (token) => {
    const atomic = () =>
      s.api.runAtomic
        ? // Its PreValidation runs outside the transaction (native relationsReads: SOAP Associate/10 IsInTransaction false).
          s.api.runAtomic(() => write(token), { pluginVisible: false })
        : s.api.store.transact(() => write(token));
    return s.api.change ? s.api.change(atomic) : atomic();
  });
}

const notSimulated = (name) =>
  new DataError(`The message '${name}' is not simulated by the SOAP service.`, 501, 'NotImplemented', {
    innerCode: '0x80040216',
  });

// ---- Messages: each returns { name, responseType, namespace, results: Map of typed values }
const reply = (name, results = new Map(), namespace = NS.a) => ({
  name,
  responseType: `${name}Response`,
  namespace,
  results,
});

// BypassCustomPluginExecution (a request parameter, per item) needs the privilege the HTTP header needs.
function bypassed(s, params) {
  const plugins = params.get('BypassCustomPluginExecution');
  const businessLogic = params.get('BypassBusinessLogicExecution');
  const bypassStepIds = parseBypassStepIds(s.api.store, params.get('BypassBusinessLogicExecutionStepIds')?.value);
  if (plugins && plugins.type !== 'boolean') throw invalid('BypassCustomPluginExecution requires a Boolean value.');
  if (businessLogic && businessLogic.type !== 'string')
    throw invalid('BypassBusinessLogicExecution requires a String value.');
  const logic = String(businessLogic?.value ?? '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  if (logic.some((value) => !['customsync', 'customasync'].includes(value)))
    throw invalid('BypassBusinessLogicExecution accepts CustomSync and CustomAsync.');
  const { principals } = s.api;
  const held = (privilege) =>
    principals.privileges(s.caller).has(privilege) ||
    principals.roles(s.caller).some((role) => BYPASS_ROLES.has(role.name));
  if (plugins?.value === true && !held('prvBypassCustomPlugins'))
    throw privilegeDeniedError(s.caller, 'prvBypassCustomPlugins', 'systemuser');
  if ((logic.length || bypassStepIds.length) && !held('prvBypassCustomBusinessLogic'))
    throw privilegeDeniedError(s.caller, 'prvBypassCustomBusinessLogic', 'systemuser');
  return {
    ...s,
    bypassCustomPlugins: plugins?.value === true || logic.includes('customsync'),
    bypassCustomAsync: logic.includes('customasync'),
    bypassStepIds,
    systemParameters: Object.fromEntries(
      ['BypassCustomPluginExecution', 'BypassBusinessLogicExecution', 'BypassBusinessLogicExecutionStepIds']
        .filter((key) => params.has(key))
        .map((key) => [key, params.get(key).value]),
    ),
  };
}

// The table a request names, by its target or by its query.
const tableOf = (params) =>
  (params.get('Target') ?? params.get('EntityMoniker'))?.logicalName ?? queriedTable(params.get('Query')) ?? null;

// One dataverse span per SOAP message (D-R3-8), an ExecuteMultiple or ExecuteTransaction item included: named by the
// message and its table, with the SOAP operation, the query kind and the item index; the parameters and the results are
// captured at full. A fault fails the span with its error.
function runRequest(base, request, requestIndex) {
  const traces = base.api.store?.traces;
  if (!traces?.enabled) return runTaggedRequest(base, request);
  const { name, params } = request;
  const target = params.get('Target') ?? params.get('EntityMoniker');
  const query = params.get('Query');
  const entity = tableOf(params);
  let recordId = null;
  try {
    recordId = idOf(base.api, target) ?? null;
  } catch {
    // An unknown table: the message itself refuses it.
  }
  return traces.wrap(
    {
      kind: 'dataverse',
      name: entity ? `${name} ${entity}` : name,
      module: 'dataverse',
      operation: name,
      entity,
      recordId,
      attributes: { message: name, soapOperation: base.soapOperation, query: queryKind(query), requestIndex },
      input: () => Object.fromEntries(params),
    },
    async (span) => {
      const result = await runTaggedRequest(base, request);
      // A Create names the record it created.
      const created = name === 'Create' ? result.results?.get('id')?.value : null;
      if (created) span.setEntity(entity, created);
      span.output(() => Object.fromEntries(result.results ?? []));
      return result;
    },
  );
}

// The request's own operation context and tag (a batch member included).
function runTaggedRequest(base, request) {
  const { store } = base.api;
  // After a wait for a row the message begins again (data.mjs startAgainAfterWait).
  if (!store.startAgainAfterWait) return runTaggedRequestOnce(base, request);
  return store.startAgainAfterWait(() => runTaggedRequestOnce(base, request));
}
function runTaggedRequestOnce(base, request) {
  const tagged = request.params.has('tag') ? { tag: request.params.get('tag')?.value ?? null } : {};
  if (request.params.has('tag') && request.params.get('tag')?.type !== 'string')
    throw invalid('tag requires a String value.');
  const store = base.api.store;
  return store.withOperationContext(
    () => {
      // The batch wrapper and each member own separate request metadata. A nil
      // member RequestId must not inherit its wrapper's authored identifier.
      store.pluginRequestId = request.requestId;
      return withPluginRequestTag(store, tagged, async () =>
        withResponseClass(await runRequestCore(base, request), request),
      );
    },
    { fresh: true },
  );
}

function validateRequestInputs(name, params, inputs, optional) {
  if (inputs)
    for (const key of params.keys())
      if (!inputs.includes(key) && !optional.has(key))
        throw new DataError(`Unsupported SOAP ${name} request parameter: ${key}`, 501, 'LocalSoapInputUnsupported');
}

// The inputs each message cannot run without. A Retrieve without a ColumnSet reads every column.
// A string entry is an input the message cannot run without; an array entry is one of several names it can use instead.
// The metadata reads are listed because their handlers would otherwise answer a not-found fault for an empty name.
const REQUIRED_INPUTS = {
  Create: ['Target'],
  Retrieve: ['Target'],
  RetrieveMultiple: ['Query'],
  Update: ['Target'],
  Delete: ['Target'],
  Associate: ['Target', 'Relationship', 'RelatedEntities'],
  Disassociate: ['Target', 'Relationship', 'RelatedEntities'],
  Upsert: ['Target'],
  Assign: ['Target', 'Assignee'],
  SetState: ['EntityMoniker', 'State'],
  ExecuteMultiple: ['Requests'],
  ExecuteTransaction: ['Requests'],
  ExecuteFetch: ['FetchXml'],
  UpdateMultiple: ['Targets'],
  CreateMultiple: ['Targets'],
  UpsertMultiple: ['Targets'],
  DeleteMultiple: ['Targets'],
  RetrievePrincipalAccess: ['Target', 'Principal'],
  GrantAccess: ['Target', 'PrincipalAccess'],
  ModifyAccess: ['Target', 'PrincipalAccess'],
  RevokeAccess: ['Target', 'Revokee'],
  RetrieveTotalRecordCount: ['EntityNames'],
  RetrieveUserPrivileges: ['UserId'],
  RetrieveEntity: [['LogicalName', 'MetadataId']],
  RetrieveAttribute: ['EntityLogicalName', ['LogicalName', 'MetadataId']],
  RetrieveOptionSet: [['Name', 'MetadataId']],
  RetrieveRelationship: [['Name', 'MetadataId']],
};
// The type a present required input must carry; another type is the same fault as a missing one.
const REQUIRED_TYPES = {
  Create: { Target: 'Entity' },
  Retrieve: { Target: 'EntityReference' },
  RetrieveMultiple: { Query: ['QueryExpression', 'QueryByAttribute', 'Fetch'] },
  UpdateMultiple: { Targets: 'EntityCollection' },
  CreateMultiple: { Targets: 'EntityCollection' },
  UpsertMultiple: { Targets: 'EntityCollection' },
  DeleteMultiple: { Targets: 'EntityReferenceCollection' },
  RetrievePrincipalAccess: { Target: 'EntityReference', Principal: 'EntityReference' },
  GrantAccess: { Target: 'EntityReference' },
  ModifyAccess: { Target: 'EntityReference' },
  RevokeAccess: { Target: 'EntityReference', Revokee: 'EntityReference' },
};

function validateRequiredInputs(name, params) {
  for (const entry of REQUIRED_INPUTS[name] ?? []) {
    const keys = Array.isArray(entry) ? entry : [entry];
    if (!keys.some((key) => params.get(key) != null))
      throw invalid(`The SOAP ${name} request requires the parameter ${keys.join(' or ')}.`);
  }
  for (const [key, types] of Object.entries(REQUIRED_TYPES[name] ?? {})) {
    const allowed = [types].flat();
    if (!allowed.includes(params.get(key)?.type))
      throw invalid(`The SOAP ${name} request requires the parameter ${key} as ${allowed.join(' or ')}.`);
  }
}

// The record messages that take the SolutionUniqueName parameter (Learn "Use optional parameters").
const SOLUTION_RECORD_MESSAGES = new Set(['Create', 'Update', 'Upsert', 'Delete']);
// The operations that take it beside the parameters they declare (the same page).
const SOLUTION_OPERATIONS = new Set([
  'AddPrivilegesRole',
  'CopySystemForm',
  'RemovePrivilegeRole',
  'ReplacePrivilegesRole',
]);

function validateSimpleSettings(params) {
  for (const key of ['partitionId', 'SessionToken', 'SolutionUniqueName'])
    if (params.get(key) != null && params.get(key).type !== 'string') throw invalid(`${key} requires a String value.`);
  if (params.get('UnMaskedData') != null && params.get('UnMaskedData').type !== 'boolean')
    throw invalid('UnMaskedData requires a Boolean value.');
}

function validateSuppression(name, params, suppression) {
  if (!params.has('SuppressDuplicateDetection')) return;
  if (!['Create', 'Update'].includes(name))
    throw new DataError(
      'SuppressDuplicateDetection is supported only for Create and Update.',
      501,
      'LocalSoapInputUnsupported',
    );
  if (suppression?.type !== 'boolean' || typeof suppression.value !== 'boolean')
    throw invalid('SuppressDuplicateDetection requires a Boolean value.');
}

function prepareRequest(base, name, params) {
  const inputs = {
    Create: ['Target'],
    Update: ['Target', 'ConcurrencyBehavior'],
    Delete: ['Target'],
    Retrieve: ['Target', 'ColumnSet'],
    RetrieveMultiple: ['Query'],
    Associate: ['Target', 'Relationship', 'RelatedEntities'],
    Disassociate: ['Target', 'Relationship', 'RelatedEntities'],
    Upsert: ['Target'],
    Assign: ['Target', 'Assignee'],
    SetState: ['EntityMoniker', 'State', 'Status'],
    CreateMultiple: ['Targets'],
    UpsertMultiple: ['Targets'],
    DeleteMultiple: ['Targets'],
    RetrievePrincipalAccess: ['Target', 'Principal'],
    GrantAccess: ['Target', 'PrincipalAccess'],
    ModifyAccess: ['Target', 'PrincipalAccess'],
    RevokeAccess: ['Target', 'Revokee'],
  }[name];
  const optional = new Set([
    'tag',
    'partitionId',
    'SessionToken',
    'BypassCustomPluginExecution',
    'BypassBusinessLogicExecution',
    'BypassBusinessLogicExecutionStepIds',
    'SuppressDuplicateDetection',
    ...(['Retrieve', 'RetrieveMultiple'].includes(name) ? ['UnMaskedData'] : []),
    ...(SOLUTION_RECORD_MESSAGES.has(name) ? ['SolutionUniqueName'] : []),
  ]);
  validateRequestInputs(name, params, inputs, optional);
  validateRequiredInputs(name, params);
  validateSimpleSettings(params);
  const suppression = params.get('SuppressDuplicateDetection');
  validateSuppression(name, params, suppression);
  // UnMaskedData: request["UnMaskedData"] = true asks the clear value of masked columns.
  const unmask = [true, 'true'].includes(params.get('UnMaskedData')?.value);
  return {
    ...bypassed(base, params),
    partitionId: params.get('partitionId')?.value,
    sessionToken: params.get('SessionToken')?.value,
    solutionUniqueName: params.get('SolutionUniqueName')?.value,
    unmask,
    suppressDuplicateDetection: suppression?.value,
  };
}

function assignRequest(s, p) {
  const target = p('Target');
  const assignee = p('Assignee');
  const id = requireId(s.api, target, 'Assign'),
    assigneeId = requireId(s.api, assignee, 'Assign assignee'),
    logical = primaryTable(s.api, target.logicalName) ?? target.logicalName,
    assigneeTable = primaryTable(s.api, assignee.logicalName) ?? assignee.logicalName;
  // Assign runs its own pipeline; its main operation updates the owner as SYSTEM (recorded native soapMessages).
  return namedTransaction(s, () =>
    runEntryMessage(s.api.store, {
      message: 'Assign',
      entity: logical,
      id,
      inputs: { Target: sdkRef(logical, id), Assignee: sdkRef(assigneeTable, assigneeId) },
      context: s,
      main: () => {
        // A row the caller does not read is refused as such, before its Write (recorded).
        const mapping = mappingOf(s.api, logical);
        const row = s.api.store.findByKey(mapping, id, { readOnly: true });
        if (row) s.api.principals.authorize({ user: s.user, entity: logical, operation: 'read', mapping, row });
        const owner = { 'ownerid@odata.bind': `/${setOf(s.api, assigneeTable)}(${assigneeId})` };
        return namedUpdate(s, logical, id, owner, true, { assignOwner: true });
      },
    }),
  );
}

function setStateRequest(s, p) {
  const moniker = p('EntityMoniker');
  const id = requireId(s.api, moniker, 'SetState'),
    logical = primaryTable(s.api, moniker.logicalName) ?? moniker.logicalName,
    state = num(p('State')?.value),
    status = p('Status')?.value == null ? null : num(p('Status').value);
  // SetState runs as SetStateDynamicEntity; its main operation updates the state as the caller (recorded native
  // soapMessages). Registered SetState steps never run.
  return namedTransaction(s, () =>
    runEntryMessage(s.api.store, {
      message: 'SetStateDynamicEntity',
      entity: logical,
      id,
      inputs: {
        EntityMoniker: sdkRef(logical, id),
        State: { $type: 'OptionSetValue', value: state },
        Status: { $type: 'OptionSetValue', value: status ?? -1 },
      },
      context: s,
      main: () =>
        namedUpdate(s, logical, id, {
          statecode: state,
          ...(status == null || status === -1 ? {} : { statuscode: status }),
        }).then(() => ({ IsValid: true })),
    }),
  );
}

function writeSoapReply(s, name, results = new Map()) {
  if (s.sdkResults !== undefined) results = soapSdkResults(s.sdkResults);
  // The bulk messages of an elastic table answer no session token (recorded 2026-12-22).
  if (s.responseSessionToken && !name.endsWith('Multiple'))
    results.set('x-ms-session-token', { type: 'string', value: s.responseSessionToken });
  return reply(name, results);
}

function entityMessageReply(name, s, row, sdkName, entityName) {
  return reply(
    name,
    s.sdkResults === undefined ? new Map([[entityName, row]]) : soapSdkResults(s.sdkResults, [[sdkName, entityName]]),
  );
}

function emptyMessageReply(name, sdkResults) {
  return reply(name, sdkResults === undefined ? new Map() : soapSdkResults(sdkResults));
}

function batchOptions(name, p) {
  const collection = p('Requests')?.items ?? [];
  const settings = p('Settings')?.node;
  const transaction = name === 'ExecuteTransaction';
  if (!transaction && collection.length > MAX_BATCH)
    throw invalid(`The ExecuteMultiple request has ${collection.length} requests; the maximum is ${MAX_BATCH}.`); // ponytail: fixed limit; unverified message text
  const continueOnError = !transaction && ['true', '1'].includes(localText(settings, 'ContinueOnError'));
  const returnResponses = transaction
    ? p('ReturnResponses')?.value === true
    : ['true', '1'].includes(localText(settings, 'ReturnResponses'));
  return { collection, transaction, continueOnError, returnResponses };
}

function batchReply(name, transaction, outcomes, returnResponses) {
  const items = outcomes
    .filter((o) => o.error || returnResponses)
    .map((o) => (transaction ? transactionItem(o) : multipleItem(o)));
  // Both collections are DataContract "OrganizationResponseCollection": xrm/7.1 for ExecuteTransaction, xrm/2012 for ExecuteMultiple.
  const collectionType = transaction ? 'o:OrganizationResponseCollection' : 'l:OrganizationResponseCollection';
  const value = {
    rawValueXml: `<a:KeyValuePairOfstringanyType><b:key>Responses</b:key><b:value i:type="${collectionType}">${items.join('')}</b:value></a:KeyValuePairOfstringanyType>`,
  };
  if (transaction) return reply(name, new Map([['Responses', value]]));
  // ExecuteMultipleResponse.IsFaulted: a fault in the batch is reported in the items, not as a SOAP fault.
  return reply(
    name,
    new Map([
      ['IsFaulted', { type: 'boolean', value: outcomes.some((o) => o.error) }],
      ['Responses', value],
    ]),
  );
}

async function runRequestCore(base, { name, params }) {
  const s = prepareRequest(base, name, params);
  const p = (key) => params.get(key);
  // Requests relayed to a registered operation run its pipeline there (dataverse-operations.mjs), Assign runs its own
  // below; the service's other built-in messages have no pipeline and refuse a step chosen for them.
  if (SOAP_UNPIPELINED.has(name) || metadataRequests(s.api).has(name))
    assertPluginMessageAdmission(s.api.store, name, { ...s, params: Object.fromEntries(params) });
  switch (name) {
    case 'Create': {
      const id = await createRow(s, p('Target'));
      return writeSoapReply(s, name, new Map([['id', guid(id)]]));
    }
    case 'Retrieve': {
      const row = await retrieveRow(s, p('Target'), p('ColumnSet'));
      return entityMessageReply(name, s, row, 'BusinessEntity', 'Entity');
    }
    case 'RetrieveMultiple': {
      const rows = await retrieveMany(s, p('Query'));
      return entityMessageReply(name, s, rows, 'BusinessEntityCollection', 'EntityCollection');
    }
    case 'Update':
      if (params.has('ConcurrencyBehavior'))
        throw new DataError(
          'Authored SDK ConcurrencyBehavior requires a qualified optimistic-concurrency execution adapter.',
          501,
          'LocalSoapInputUnsupported',
        );
      await updateRow(s, p('Target'));
      return writeSoapReply(s, name);
    case 'Delete':
      await deleteRow(s, p('Target'));
      return emptyMessageReply(name, s.sdkResults);
    case 'UpdateMultiple':
      await updateRows(s, p('Targets').entities);
      return reply(name);
    case 'CreateMultiple':
      return createRows(s, p('Targets').entities);
    case 'UpsertMultiple':
      return upsertRows(s, p('Targets').entities);
    case 'DeleteMultiple':
      return deleteRows(s, p('Targets').values);
    case 'RetrievePrincipalAccess':
      return principalAccessReply(s, p('Target'), p('Principal'));
    case 'GrantAccess':
    case 'ModifyAccess':
    case 'RevokeAccess':
      return shareReply(s, name, p);
    case 'ExecuteFetch': {
      // Deprecated: a RetrieveMultiple answered as resultset text.
      const rows = await retrieveMany(s, { type: 'Fetch', xml: p('FetchXml').value });
      return reply(name, new Map([['FetchXmlResult', { type: 'string', value: fetchResultset(s, rows) }]]), NS.g);
    }
    case 'RetrieveTotalRecordCount': {
      const counts = p('EntityNames').values.map((entity) => {
        const { logicalName } = mappingOf(s.api, entity);
        s.api.principals.authorize({ user: s.user, entity: logicalName, operation: 'read' });
        return [logicalName, s.api.store.tableRows(logicalName).length];
      });
      return reply(name, new Map([['EntityRecordCountCollection', recordCountsXml(counts)]]), NS.g);
    }
    case 'RetrieveUserPrivileges': {
      const privileges = s.api.principals.retrieveUserPrivileges(p('UserId').value);
      return reply(name, new Map([['RolePrivileges', rolePrivilegesXml(privileges)]]), NS.g);
    }
    case 'Associate':
    case 'Disassociate':
      await relate(s, p('Target'), p('Relationship'), p('RelatedEntities'), name === 'Disassociate');
      return emptyMessageReply(name, s.sdkResults);
    case 'Upsert': {
      const target = p('Target');
      const { created, id } = await upsertRow(s, target);
      return writeSoapReply(
        s,
        name,
        new Map([
          ['RecordCreated', { type: 'boolean', value: created }],
          ['Target', { type: 'EntityReference', logicalName: target.logicalName, id }],
        ]),
      );
    }
    case 'Assign': {
      await assignRequest(s, p);
      return reply(name, new Map(), NS.g);
    }
    case 'SetState': {
      await setStateRequest(s, p);
      return reply(name, new Map(), NS.g);
    }
    case 'WhoAmI': {
      const dv = s.api.store.state.dataverse ?? {};
      return reply(
        name,
        new Map([
          ['UserId', guid(s.user.systemuserid)],
          ['BusinessUnitId', guid(refOf(s.user.businessunitid))],
          ['OrganizationId', guid(dv.organizationId ?? refOf(s.user.organizationid))],
        ]),
        NS.g,
      );
    }
    case 'RetrieveVersion':
      return reply(name, new Map([['Version', { type: 'string', value: s.api.settings?.version ?? '' }]]), NS.g);
    case 'RetrieveCurrentOrganization': {
      // OrganizationDetail (xrm/2014) members in DataContract order (alphabetical). Unmodelled string members are
      // nil; value-type members (Guid, enums) and Endpoints carry the Web API's values, since SDK clients cannot
      // deserialize a nil value type and read the published endpoints after connecting.
      const dv = s.api.store.state.dataverse ?? {};
      const settings = s.api.settings ?? {};
      const serviceOrigin = (s.api.serviceOrigin ?? organizationServiceOrigin)(s.origin);
      const member = (name, text) => (text == null ? `<x14:${name} i:nil="true"/>` : plain(`x14:${name}`, text));
      const endpoint = (type, url) =>
        `<x14:KeyValuePairOfEndpointTypestringyDL0RVHi>${plain('b:key', type)}${plain('b:value', url)}</x14:KeyValuePairOfEndpointTypestringyDL0RVHi>`;
      const detail =
        `<b:value i:type="x14:OrganizationDetail">` +
        member('DatacenterId', settings.datacenterId ?? '00000000-0000-0000-0000-000000000000') +
        `<x14:Endpoints>` +
        endpoint('OrganizationService', `${serviceOrigin}/XRMServices/2011/Organization.svc`) +
        endpoint('OrganizationDataService', `${serviceOrigin}/XRMServices/2011/OrganizationData.svc`) +
        endpoint('WebApplication', `${s.api.webOriginOf?.(s.origin) ?? s.origin}/`) +
        `</x14:Endpoints>` +
        member('EnvironmentId', dv.environmentId ?? settings.environmentId) +
        member('FriendlyName', dv.friendlyName ?? settings.friendlyName ?? '') +
        member('Geo', settings.geo) +
        member('OrganizationId', dv.organizationId ?? settings.organizationId ?? refOf(s.user.organizationid) ?? '') +
        plain('x14:OrganizationType', 'Default') +
        member('OrganizationVersion', dv.version ?? settings.version ?? '') +
        member('SchemaType', settings.schemaType) +
        plain('x14:State', 'Enabled') +
        member('TenantId', dv.tenantId ?? settings.tenantId) +
        member('UniqueName', dv.uniqueName ?? settings.organizationUniqueName ?? settings.uniqueName ?? '') +
        member('UrlName', settings.urlName) +
        `</b:value>`;
      return reply(
        name,
        new Map([
          [
            'Detail',
            {
              rawValueXml: `<a:KeyValuePairOfstringanyType><b:key>Detail</b:key>${detail}</a:KeyValuePairOfstringanyType>`,
            },
          ],
        ]),
        NS.g,
      );
    }
    case 'ExecuteMultiple':
    case 'ExecuteTransaction': {
      const { collection, transaction, continueOnError, returnResponses } = batchOptions(name, p);
      const outcomes = await runMany(s, collection, { continueOnError, transaction });
      if (!transaction) s.onItems?.(failedItems(s, collection, outcomes));
      return batchReply(name, transaction, outcomes, returnResponses);
    }
    default: {
      const extension = metadataRequests(s.api).get(name);
      if (extension) return extension(params, s);
      const generic = await registryRequest(s, name, params);
      if (generic) return generic;
      throw notSimulated(name);
    }
  }
}

// How an SDK request maps to its Web API operation. A generic request may also name the bound row as Target, with the
// operation's own parameters: then the operation takes them as they are.
function contractOf(name, params) {
  const contract = sdkRequestContract(name);
  const byTarget = contract?.bound && !params.has(contract.bound[1]) && params.has('Target');
  return byTarget ? undefined : contract;
}

const operationHeaders = (s, name) => (SOLUTION_OPERATIONS.has(name) ? solutionHeaders(s) : {});
// The parameters of the operation itself: without the optional ones of any request and the bound record.
const ownParametersOf = (name, params, contract) =>
  [...params].filter(
    ([key]) =>
      !SYSTEM_PARAMETERS.has(key) &&
      key !== contract?.bound?.[1] &&
      (key !== 'SolutionUniqueName' || !SOLUTION_OPERATIONS.has(name)),
  );

// A registered Web API action or function named by RequestName (the generic OrganizationRequest). A request whose Target is an
// entity reference (or a reference collection) runs the operation bound to that table first, as the SDK's bound messages do;
// otherwise the unbound one runs. Actions read the body and functions the parameters, so both carry the values. An entity
// reference carries @odata.id and the typed entity keys, the shapes the record messages accept.
async function registryRequest(s, name, params) {
  const registry = s.api.registry;
  const contract = contractOf(name, params);
  const bound = boundOf(s, params, contract);
  const found = (kind, binding, entity) => registry?.find({ name, kind, binding, entity });
  const bindOp = bound
    ? (found('action', bound.binding, bound.entity) ?? found('function', bound.binding, bound.entity))
    : null;
  const op = bindOp ?? found('action', 'unbound') ?? found('function', 'unbound');
  if (!op) return null;
  const binding = bindOp ? bound.binding : 'unbound';
  const action = op.kind === 'action';
  const types = parameterTypesOf(op);
  const own = ownParametersOf(name, params, contract);
  const plainValues = Object.fromEntries(
    own.map(([key, value]) => [key, declaredValue(key, types.get(key), plainOf(s, value), value)]),
  );
  const values = contract?.body ? contract.body(plainValues) : plainValues;
  let target;
  let path = name;
  if (binding === 'entity') {
    const mapping = s.api.store.resolveMapping(bound.entity);
    const row = s.api.store.get(bound.entity, bound.id, s.identity, { skipPluginRead: true });
    if (!row)
      throw new DataError(`${bound.entity} With Id = ${bound.id} Does Not Exist`, 404, 'NotFound', { id: bound.id });
    target = { mapping, id: bound.id, row };
    path = `${mapping.entitySet}(${bound.id})/Microsoft.Dynamics.CRM.${name}`;
  } else if (binding === 'collection') {
    target = { mapping: s.api.store.resolveMapping(bound.entity) };
    path = `${target.mapping.entitySet}/Microsoft.Dynamics.CRM.${name}`;
  }
  const result = await op.handle({
    method: action ? 'POST' : 'GET',
    url: new URL(`/api/data/${s.version}/${path}`, s.origin),
    origin: s.origin,
    version: s.version,
    headers: operationHeaders(s, name),
    body: values,
    params: values,
    target,
    user: s.user,
    caller: s.caller,
    identity: s.identity,
    requestId: s.requestId,
    bypassCustomPlugins: s.bypassCustomPlugins === true,
    bypassCustomAsync: s.bypassCustomAsync === true,
    bypassStepIds: s.bypassStepIds ?? [],
    systemParameters: s.systemParameters,
    // A decimal keeps the scale it was written with, as a JSON number's does.
    decimalScales: decimalScalesOf(params),
    api: s.api,
  });
  // The Web API's QueryExpression JSON has no SDK value types, so the SDK result is converted from the same FetchXML.
  if (name === 'FetchXmlToQueryExpression') {
    const { Query } = convertSdkQuery(s.api.store, name, values);
    return reply(name, new Map([['Query', queryExpressionXml(Query)]]), NS.g);
  }
  const typedResults = contract?.response
    ? soapSdkResults(contract.response(s.api.store, result?.body ?? {}, values))
    : sdkOnlyResults(s, name, params, result?.body);
  if (typedResults) return reply(name, typedResults, NS.g);
  const { results, responseName } = resultsOf({
    api: s.api,
    registry,
    op,
    body: result?.sdkOutputs === undefined ? result?.body : undefined,
    entityOf: (logical, row) => entityFrom(s, logical, row),
  });
  return {
    name,
    responseType: responseName ?? 'OrganizationResponse',
    namespace: responseName ? NS.g : NS.a,
    results: result?.sdkOutputs === undefined ? results : soapSdkResults(result.sdkOutputs.values),
  };
}

const SYSTEM_PARAMETERS = new Set([
  'BypassCustomPluginExecution',
  'BypassBusinessLogicExecution',
  'BypassBusinessLogicExecutionStepIds',
  'tag',
]);

// The SDK results that the operation's Web API declaration does not describe: RetrieveDuplicates answers rows of the table
// its request names as DuplicateCollection, and a PrincipalAccess holds its Principal as a reference.
function sdkOnlyResults(s, name, params, body) {
  if (name === 'RetrieveDuplicates' && Array.isArray(body?.value)) {
    const { logicalName } = mappingOf(s.api, params.get('MatchingEntityName')?.value);
    return new Map([['DuplicateCollection', collectionFrom(s, logicalName, body)]]);
  }
  if (name !== 'RetrieveSharedPrincipalsAndAccess' || !Array.isArray(body?.PrincipalAccesses)) return null;
  const items = body.PrincipalAccesses.map(({ AccessMask, Principal }) => {
    const logicalName = primaryTable(s.api, Principal['@odata.type'].split('.').pop());
    const principal = { type: 'EntityReference', logicalName, id: Principal.ownerid };
    return `<g:PrincipalAccess>${plain('g:AccessMask', AccessMask.replaceAll(', ', ' '))}${encodeValue('g:Principal', principal)}</g:PrincipalAccess>`;
  });
  const list = `<b:value i:type="g:ArrayOfPrincipalAccess">${items.join('')}</b:value>`;
  return new Map([['PrincipalAccesses', { rawValueXml: kvp('PrincipalAccesses', list) }]]);
}

const isDecimal = (value) => value?.type === 'decimal' || value?.type === 'Money';
const decimalScalesOf = (params) =>
  new Map(
    [...params.values()]
      .filter((value) => isDecimal(value) && /^-?\d+\.\d*0$/.test(value.value ?? ''))
      .map((value) => [Number(value.value), value.value]),
  );

/**
 * A plain parameter value as the Web API body holds one of the operation's declared type: a Decimal or Money is a number, a
 * choice its integer, a collection of rows a list. A value of another type stays as it is, so the operation refuses it.
 */
function declaredValue(name, type, plain, value) {
  if (type === 'Edm.Decimal' && isDecimal(value) && value.value != null && decimalParts(value.value))
    return parseNumericLiteral(value.value);
  if ((type === 'Edm.Int32' || type === 'Edm.Int64') && value?.type === 'OptionSetValue') return value.value;
  if (type?.startsWith('Collection(') && value?.type === 'EntityCollection')
    return type === ANY_ROWS ? namedRows(name, plain.value, value) : plain.value;
  return plain;
}

// An EntityCollection parameter of a custom API or a custom process action, which declares no table for it.
const ANY_ROWS = 'Collection(mscrm.crmbaseentity)';
// Its EntityName as the plug-in reads it: the one sent, else the table of the first row. Without both the request is refused
// (recorded 2026-12-24 on a custom API, two runs).
function namedRows(name, rows, collection) {
  const entityName = collection.entityName || collection.entities[0]?.logicalName;
  if (!entityName) throw invalid(`Required member 'EntityName' missing for field '${name}'`);
  return nameCollection(rows, entityName);
}

// The bound table of a request: an entity reference binds to its row's table (binding "entity"), a reference collection to
// its table's collection operations (binding "collection"). Null when Target is absent or names no table.
// A Microsoft.Crm.Sdk.Messages request whose operation is bound to a row it names by another parameter (AddMembersTeam's
// TeamId) binds to that row.
function boundOf(s, params, contract) {
  if (contract?.bound) {
    const [entity, parameter] = contract.bound;
    const id = params.get(parameter)?.value;
    if (typeof id !== 'string' || !GUID.test(id)) throw invalid(`The request requires the parameter ${parameter}.`);
    return { binding: 'entity', entity, id };
  }
  const target = params.get('Target');
  const first = target?.type === 'EntityReferenceCollection' ? target.values[0] : target;
  const logical = first?.logicalName ? primaryTable(s.api, first.logicalName) : null;
  if (!logical) return null;
  // A reference without an Id (an alternate-key reference) cannot name a row: the request runs the unbound operation.
  if (target?.type === 'EntityReference')
    return idOf(s.api, target) ? { binding: 'entity', entity: logical, id: target.id } : null;
  return target?.type === 'EntityReferenceCollection' ? { binding: 'collection', entity: logical } : null;
}
// The table a logical name or entity set names; null for a name that is no table (an unbound operation's Target may be anything).
const primaryTable = (api, name) => {
  try {
    return api.store.resolveMapping(name).logicalName;
  } catch {
    return null;
  }
};

const entityRow = (s, entity, operation) => ({
  ...attributesJson(s, entity, operation),
  '@odata.type': `Microsoft.Dynamics.CRM.${entity.logicalName}`,
});

// An Entity that is an argument of a message, or a party of one: its row, its key (the SDK writes Entity.Id, which need not
// be a column too) and its party lists (an email's to, an appointment's requiredattendees) as lists of activityparty rows.
function entityArgument(s, entity) {
  const columns = [...(entity.attributes ?? [])];
  const isList = ([, value]) => value?.type === 'EntityCollection';
  const row = entityRow(s, { ...entity, attributes: new Map(columns.filter((column) => !isList(column))) });
  for (const [name, list] of columns.filter(isList)) row[name] = plainOf(s, list).value;
  const id = idOf(s.api, entity);
  if (id) row[mappingOf(s.api, entity.logicalName).idColumn] = id;
  return row;
}

// SOAP parameter value to the plain JSON a registry op reads (the Web API body shape: lookups as @odata.id, rows as columns).
function plainOf(s, value) {
  const { api } = s;
  if (value?.type === 'EntityReference') {
    const mapping = api.store.resolveMapping(value.logicalName);
    const id = idOf(api, value);
    // The SDK writes the empty GUID beside the key attributes that name the row.
    const keyed = id == null && value.keyAttributes?.size > 0;
    return {
      '@odata.id': `${mapping.entitySet}(${keyed ? keyPredicate(s, value) : value.id})`,
      '@odata.type': `Microsoft.Dynamics.CRM.${mapping.logicalName}`,
      ...(keyed ? {} : { [mapping.idColumn]: value.id }),
    };
  }
  if (value?.type === 'OptionSetValue') return { Value: value.value };
  if (value?.type === 'EntityReferenceCollection')
    return value.values.map((r) => plainOf(s, { ...r, type: 'EntityReference' }));
  if (value?.type === 'Entity') return entityArgument(s, value);
  if (value?.type === 'EntityCollection') return { value: value.entities.map((e) => plainOf(s, e)) };
  if (value?.type === 'Array') return value.values.map((item) => (item?.type ? plainOf(s, item) : item));
  if (value?.type === 'Fetch') return { '@odata.type': 'Microsoft.Dynamics.CRM.FetchExpression', Query: value.xml };
  if (value?.type === 'QueryExpression') return queryJson(s, value.model);
  if (value?.type === 'QueryByAttribute') return queryJson(s, fromQueryByAttribute(value.model));
  if (value?.type === 'Raw') return rawPlain(value.node);
  return value?.value ?? null;
}

// A decoded query as the Web API's QueryExpression JSON: the same members under their SDK names.
function queryJson(s, value) {
  if (Array.isArray(value)) return value.map((item) => queryJson(s, item));
  if (value === null || typeof value !== 'object') return value;
  // ConditionExpression.Values is a list of CLR objects. Bare scalars are ignored by QueryExpressionToFetchXml.
  if (SOAP_VALUE_TYPES[value.type]) return { Type: SOAP_VALUE_TYPES[value.type], Value: value.value };
  if (value.type === 'EntityReference') return { Type: 'System.Guid', Value: value.id };
  if (value.type === 'OptionSetValue') return { Type: 'System.Int32', Value: value.value };
  if (value.type === 'Money') return { Type: 'System.Decimal', Value: value.value };
  if (value.type && value.type !== 'ColumnSet') return plainOf(s, value);
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key[0].toUpperCase() + key.slice(1), queryJson(s, item)]),
  );
}

// A complex request value this simulator has no typed decoder for: its children by name (repeated names are an array).
// The shape a registry handler reads from such a value is assumed.
function rawPlain(node) {
  if (isNilNode(node)) return null;
  if (typeKey(node)?.name.startsWith('ArrayOf')) return node.children.map(rawPlain);
  if (!node.children.length) return node.text.trim();
  const names = new Set(node.children.map((c) => c.name));
  if (node.children.length > 1 && names.size === 1) return node.children.map(rawPlain);
  return Object.fromEntries(node.children.map((c) => [c.name, rawPlain(c)]));
}

// Each item runs in order. A transaction runs them as one isolated store transaction (runAtomic): the first failure
// rolls back every write and rewinds the change log, and the faulted index travels with the error. It takes the change slot
// first, as a $batch does: an item that queued for the slot inside the open transaction could wait on its own caller.
async function runMany(s, items, { continueOnError, transaction }) {
  if (!transaction) return runEach(s, items, { continueOnError, transaction });
  const atomic = () => s.api.runAtomic(() => runEach(s, items, { continueOnError, transaction }));
  return s.api.change ? s.api.change(atomic) : atomic();
}

async function runEach(s, items, { continueOnError, transaction }) {
  const outcomes = [];
  for (const [index, request] of items.entries()) {
    rejectNestedTransaction(request, transaction);
    try {
      // An ExecuteMultipleRequest cannot invoke another; that item faults and the batch goes on as ContinueOnError says.
      rejectNestedMultiple(request, transaction);
      outcomes.push({ index, response: await runRequest(s, request, index), untyped: request.untyped });
    } catch (error) {
      if (transaction) throwTransactionFailure(error, index);
      // Without ContinueOnError processing stops at the faulted item, which is still returned.
      outcomes.push({ index, error });
      if (!continueOnError) break;
    }
  }
  return outcomes;
}

function throwTransactionFailure(error, index) {
  if (error && typeof error === 'object') error.faultedRequestIndex = index;
  throw error;
}

function rejectNestedTransaction(request, transaction) {
  if (transaction && (request.name === 'ExecuteMultiple' || request.name === 'ExecuteTransaction'))
    throw invalid('An ExecuteTransaction cannot contain another ExecuteMultiple or ExecuteTransaction.');
}

function rejectNestedMultiple(request, transaction) {
  if (!transaction && request.name === 'ExecuteMultiple')
    throw invalid('An ExecuteMultiple request cannot contain another ExecuteMultiple request.');
}

const prefixOf = (namespace) => (namespace === NS.g ? 'g' : 'a');
// A raw value (rawValueXml) is a whole key/value pair already; every other value is encoded as its b:value.
const kvp = (key, valueXml) =>
  `<a:KeyValuePairOfstringanyType><b:key>${esc(key)}</b:key>${valueXml}</a:KeyValuePairOfstringanyType>`;
const resultsXml = (results) =>
  [...results].map(([key, value]) => value?.rawValueXml ?? kvp(key, encodeValue('b:value', value))).join('');

// Typed fault members for one item or top-level fault (shared by ExecuteMultiple items and the SOAP fault).
function faultParts(error, c) {
  if (!(error instanceof DataError))
    return { code: signed('0x80040216'), hex: '0x80040216', message: 'An unexpected error occurred.' };
  let hex = String(error.details?.apiAnswer?.code ?? error.details?.innerCode ?? '');
  if (!HEX.test(hex))
    hex =
      error.code === 'NotFound'
        ? '0x80040217'
        : (dataverseError(error, { requestId: c.requestId, origin: c.origin }).body?.error?.code ?? '');
  return {
    code: signed(HEX.test(hex) ? hex : '0x80040216'),
    hex: HEX.test(hex) ? hex : '0x80040216',
    message: error.message || 'An unexpected error occurred.',
  };
}

// A fault as the log of the listener names it: its message and table, and its place when it is an item of a batch. The text
// of an unexpected error is the error's own here, which the answer hides. Every fault answers 500, so a refusal that the Web API
// answers with a 4xx says itself that it is a warning.
const faultFacts = (request, error, c, itemIndex) => ({
  ...error?.details?.permissionDiagnostic,
  ...(itemIndex === undefined ? {} : { itemIndex }),
  ...(request ? { operation: request.name, table: tableOf(request.params) } : {}),
  errorCode: faultParts(error, c).hex,
  status: 500,
  ...(error instanceof DataError && error.status < 500 ? { severity: 'warning' } : {}),
  message: error?.message,
});
const failedItems = (c, collection, outcomes) =>
  outcomes.filter((o) => o.error).map(({ index, error }) => faultFacts(collection[index], error, c, index));
// The fault of a whole request. That of a transaction is the fault of its item that failed.
function requestFault(request, error, c) {
  const index = error?.faultedRequestIndex;
  const item = index === undefined ? null : request?.params.get('Requests')?.items?.[index];
  return item ? faultFacts(item, error, c, index) : faultFacts(request, error, c);
}

// Signed 32-bit form of a Dataverse hex code (0x80040217 -> -2147220969).
function signed(hex) {
  const value = Number.parseInt(hex, 16);
  return value >= 0x80000000 ? value - 0x100000000 : value;
}

// The type of one response of a batch. A request without a class of its own is answered with the declared
// OrganizationResponse, which names no type (recorded 2026-12-22).
const itemType = ({ response, untyped }) =>
  untyped ? '' : ` i:type="${prefixOf(response.namespace)}:${response.responseType}"`;

// ExecuteMultipleResponseItem is xrm/2012: its members (Fault, RequestIndex, Response) are in that namespace too.
function multipleItem(o) {
  if (o.error) {
    const { code, message } = faultParts(o.error, {});
    return (
      `<l:ExecuteMultipleResponseItem><l:Fault><a:ErrorCode>${code}</a:ErrorCode><a:Message>${esc(message)}</a:Message></l:Fault>` +
      `<l:RequestIndex>${o.index}</l:RequestIndex><l:Response i:nil="true"/></l:ExecuteMultipleResponseItem>`
    );
  }
  const r = o.response;
  return (
    `<l:ExecuteMultipleResponseItem><l:Fault i:nil="true"/><l:RequestIndex>${o.index}</l:RequestIndex>` +
    `<l:Response${itemType(o)}><a:ResponseName>${esc(r.name)}</a:ResponseName>` +
    `<a:Results>${resultsXml(r.results)}</a:Results></l:Response></l:ExecuteMultipleResponseItem>`
  );
}

// The items of an OrganizationResponseCollection are named in its own namespace, xrm/7.1 (recorded 2026-12-22, and the
// SDK's data contract for every type of response): in another one a client reads an empty collection.
function transactionItem(o) {
  const r = o.response;
  return (
    `<o:OrganizationResponse${itemType(o)}><a:ResponseName>${esc(r.name)}</a:ResponseName>` +
    `<a:Results>${resultsXml(r.results)}</a:Results></o:OrganizationResponse>`
  );
}

// Execute response: the result type in the message's own namespace, with its results as key/value pairs. A request without
// a class of its own is answered with the declared OrganizationResponse, which names no type (recorded 2026-12-22).
function executeXml(result, untyped) {
  const type = untyped ? '' : ` xmlns:r="${result.namespace}" i:type="r:${result.responseType}"`;
  return (
    `<svc:ExecuteResponse><svc:ExecuteResult${type}>` +
    `${plain('a:ResponseName', result.name)}<a:Results>${resultsXml(result.results)}</a:Results></svc:ExecuteResult></svc:ExecuteResponse>`
  );
}

// Body-operation response: the named result element, when the operation returns one.
function bodyXml(result) {
  const resultName = BODY_RESULTS[result.name];
  const key = { Create: 'id', Retrieve: 'Entity', RetrieveMultiple: 'EntityCollection' }[result.name];
  let value;
  if (result.results.has(key)) value = result.results.get(key);
  else if (result.name === 'Create') value = guid('00000000-0000-0000-0000-000000000000');
  else value = null;
  const inner = resultName ? encodeValue(`svc:${resultName}`, value) : '';
  return `<svc:${result.name}Response>${inner}</svc:${result.name}Response>`;
}

// The ErrorDetails of a fault: of the requests of a bulk message that failed, and of a plug-in's exception.
function faultDetails({ bulkApiErrorDetails, errorDetails } = {}) {
  const details = new Map();
  if (bulkApiErrorDetails)
    details.set('Plugin.BulkApiErrorDetails', { type: 'string', value: JSON.stringify(bulkApiErrorDetails) });
  for (const [name, value] of Object.entries(errorDetails ?? {}))
    details.set(name, Number.isInteger(value) ? { type: 'int', value } : value);
  return details;
}

function faultEnvelope(error, c, api) {
  const { code, message } = faultParts(error, c);
  const at = new Date(api.clock?.() ?? Date.now());
  return fault({
    errorCode: code,
    message,
    timestamp: (Number.isNaN(at.getTime()) ? new Date() : at).toISOString(),
    faultedRequestIndex: error?.faultedRequestIndex,
    traceText: error?.details?.traceText,
    exceptionSource: error?.details?.exceptionSource,
    errorDetails: faultDetails(error?.details),
  });
}

/**
 * Answers one SOAP request. `c` carries the router's resolved context: { method, headers, bodyText or bodyBuffer, user, caller, identity,
 * origin, version, requestId, share: (name, body, context) => the sharing action of that name, onMessage(name), onFault(facts) for
 * a request that fails, onItems(facts[]) for the items of an ExecuteMultiple that failed }. Returns { status, headers, body } with an XML body; faults are HTTP 500.
 */
export async function handleSoap(c, api) {
  const xml = (status, body) => ({ status, headers: { 'content-type': 'text/xml; charset=utf-8' }, body });
  if (c.method !== 'POST') {
    return {
      status: 405,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: `The requested resource does not support http method '${c.method}'.`,
    };
  }
  // The span this request runs under (the listener root): it names the SOAP operation, the message and its query kind, and a
  // fault is its error (D-R3-4, D-R3-8).
  const traces = api.store?.traces;
  const root = traces?.enabled ? traces.current() : null;
  let running = null;
  try {
    // The router passes the raw body bytes; a caller with text already decoded passes bodyText instead.
    const bodyText = c.bodyText ?? (c.bodyBuffer ? Buffer.from(c.bodyBuffer).toString('utf8') : '');
    const parsed = parseEnvelope(bodyText);
    const s = {
      api,
      origin: c.origin,
      version: c.version ?? 'v9.2',
      requestId: c.requestId,
      share: c.share,
      soapOperation: parsed.operation,
      onItems: c.onItems,
      ...actingAs(c, api, parsed.headers),
    };
    root?.set({ soapOperation: parsed.operation });
    const named = (request) => {
      running = request;
      c.onMessage?.(request.name);
      root?.set({ message: request.name, query: queryKind(request.params.get('Query')) });
      return request;
    };
    if (parsed.operation === 'Execute') {
      const request = kid(parsed.request, NS.svc, 'request');
      if (!request) throw invalid('Execute has no request element.');
      const message = named(requestOf(request));
      return xml(200, envelope(executeXml(await runRequest(s, message), message.untyped)));
    }
    if (!BODY_OPERATIONS.has(parsed.operation)) {
      throw new DataError(
        `The operation '${parsed.operation}' is not simulated by the SOAP service.`,
        501,
        'NotImplemented',
        { innerCode: '0x80040216' },
      );
    }
    return xml(200, envelope(bodyXml(await runRequest(s, named(bodyRequest(parsed.operation, parsed.request))))));
  } catch (error) {
    if (root) {
      const { code, hex, message } = faultParts(error, c);
      recordHttpError(root, 500, {
        code: hex,
        message,
        details: { errorCode: code, faultedRequestIndex: error?.faultedRequestIndex },
      });
    }
    c.onFault?.(requestFault(running, error, c));
    return xml(500, faultEnvelope(error, c, api));
  }
}
