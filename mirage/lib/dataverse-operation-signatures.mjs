// The declared parameters of the platform's functions and actions, checked before a message runs: an action's body goes
// through the typed parameter reader, a function's names have to match the declaration. Custom APIs read their own
// parameters (dataverse-customapi.mjs), and operations a project registers are not checked here.
import { DataError } from './data-error.mjs';
import { createPayloadReader, payloadEntitySet } from './dataverse-payload-reader.mjs';
import { PLATFORM_OPERATIONS, PLATFORM_TYPES } from './dataverse-operation-contracts.mjs';
import { CRM_FUNCTIONS } from './dataverse-conditions.mjs';
import { globalMetadataVersion } from './metadata-version.mjs';

const COLLECTION = /^Collection\((.*)\)$/;
const bindingOf = (type) => (COLLECTION.test(type) ? 'collection' : 'entity');
const tableOf = (type) => type.replace(COLLECTION, '$1').replace(/^mscrm\./, '');
const STRUCTURED = new Set(PLATFORM_TYPES.filter(([tag]) => tag !== 'EntityType').map(([, { Name }]) => Name));
const QUERY_FUNCTIONS = new Set(Object.keys(CRM_FUNCTIONS));

// The fields the SDK request of a message requires although its Web API parameter is nullable (or a collection of rows,
// which the reader does not list as missing): [field, parameter]. The message refuses the call before it reads a row
// (recorded native operations-actions and operations-functions, *.absent and *.empty).
const MESSAGE_FIELDS = {
  AddMembersTeam: [['MemberIds', 'Members']],
  RemoveMembersTeam: [['MemberIds', 'Members']],
  GrantAccess: [
    ['Target', 'Target'],
    ['PrincipalAccess', 'PrincipalAccess'],
  ],
  ModifyAccess: [
    ['Target', 'Target'],
    ['PrincipalAccess', 'PrincipalAccess'],
  ],
  RevokeAccess: [
    ['Target', 'Target'],
    ['Revokee', 'Revokee'],
  ],
  FullTextSearchKnowledgeArticle: [['QueryExpression', 'QueryExpression']],
  QueryExpressionToFetchXml: [['Query', 'Query']],
  RetrieveDuplicates: [['PagingInfo', 'PagingInfo']],
  RetrieveParsedDataImportFile: [['PagingInfo', 'PagingInfo']],
  Rollup: [
    ['Target', 'Target'],
    ['Query', 'Query'],
  ],
  Search: [['AppointmentRequest', 'AppointmentRequest']],
};

// Parses one declaration: the first parameter of a bound operation is its binding.
function signatureOf([kind, attributes, ...members]) {
  const parameters = members
    .filter(([tag]) => tag === 'Parameter')
    .map(([, { Name, Type, Nullable }, ...annotations]) => ({
      name: Name,
      type: Type,
      required: Nullable === 'false',
      optional: annotations.some(([, { Term } = {}]) => Term === 'Org.OData.Core.V1.OptionalParameter'),
    }));
  const bound = attributes.IsBound === 'true' ? parameters.shift() : null;
  return {
    name: attributes.Name,
    kind: kind.toLowerCase(),
    binding: bound ? bindingOf(bound.type) : 'unbound',
    entity: bound ? tableOf(bound.type) : null,
    parameters,
    returns: members.find(([tag]) => tag === 'ReturnType')?.[1].Type ?? null,
  };
}
const SIGNATURES = Map.groupBy(PLATFORM_OPERATIONS.map(signatureOf), (signature) => signature.name);

/** The declaration a call addresses, or null: { name, kind, binding, entity, parameters: [{ name, type, required }], returns }. */
export const platformSignature = ({ name, kind, binding, entity }) =>
  SIGNATURES.get(name)?.find(
    (item) =>
      item.kind === kind &&
      item.binding === binding &&
      (binding === 'unbound' || item.entity === entity || item.entity === 'crmbaseentity'),
  ) ?? null;

/** The refusal of a message that lacks a field it needs. */
export const requiredField = (field, message) =>
  new DataError(
    message === 'UpsertMultiple'
      ? `'${field}' should be one of the parameters for UpsertMultiple.`
      : `Required field '${field}' is missing for RequestName='${message}'`,
    400,
    'InvalidRequest',
    { innerCode: '0x80040203' },
  );

/**
 * The organization's refusal of a table name it does not know, as the metadata cache words it: by logical name
 * ('Logical') or by the platform's internal name ('Platform'); the lazy cache adds the metadata version.
 */
export function metadataCacheMiss(store, name, { mapping = 'Logical', lazy = true } = {}) {
  const version = globalMetadataVersion(store);
  const cache = lazy
    ? `MetadataCache.LazyDynamicMetadataCache with version ${version} and timestamp ${version}`
    : 'MetadataCache.';
  return new DataError(
    `The entity with a name = '${name}' with namemapping = '${mapping}' was not found in the ${cache}`,
    400,
    'InvalidRequest',
    { innerCode: '0x80041102' },
  );
}

/** The refusal of a message for a table it has no processor for. */
export const unsupportedTable = (message, table) =>
  new DataError(
    `The '${message}' method does not support entities of type '${table}'. MessageProcessorCache returned MessageProcessor.Empty. `,
    400,
    'InvalidRequest',
    { innerCode: '0x80040800', pipelineRefusal: 'SdkEntityDoesNotSupportMessage' },
  );

// The bound form (the last path segment, no closing dot) repeats REQ_ID; the unbound one does not (live
// operations-functions *.empty.absent, *.unknown against In.root, CheckIncomingEmail.absent).
export const segmentNotFound = (segment, dot = '.') =>
  new DataError(`Resource not found for the segment '${segment}'${dot}`, 404, 'UnknownEntity', {
    httpStatus: 404,
    innerCode: '0x80060888',
    route: true,
    ...(dot ? {} : { repeatRequestId: true }),
  });

/** A query function (In, LastXDays, ...) is a $filter operator, no resource at the service root. */
export function assertNoQueryFunction(name) {
  if (QUERY_FUNCTIONS.has(name)) throw segmentNotFound(name);
}

// The end of the literal a parameter value starts with: a quoted string, a JSON object or array, or a bare token.
function quotedEnd(value, start) {
  for (let i = start + 1; i < value.length; i++)
    if (value[i] === "'") {
      if (value[i + 1] !== "'") return i + 1;
      i++;
    }
  return value.length;
}

// The end of a JSON object or array literal: after the bracket that closes the first one.
function bracketedEnd(value) {
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quoted) {
      if (ch === '\\') i++;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === '{' || ch === '[') depth++;
    else if ((ch === '}' || ch === ']') && --depth === 0) return i + 1;
  }
  return value.length;
}

function literalEnd(value) {
  if (value.startsWith("'")) return quotedEnd(value, 0);
  if (value.startsWith('{') || value.startsWith('[')) return bracketedEnd(value);
  // A typed literal (an enum member Namespace.Type'Member', guid'...') continues with its quoted part.
  const end = /^[\w.:+-]*/.exec(value)[0].length;
  return end > 0 && value[end] === "'" ? quotedEnd(value, end) : end;
}

/**
 * A parameter alias whose value goes on after its literal (a second '?' in the URL leaves the query options inside the
 * last alias) is a syntax error of the URI parser, before the operation is looked up.
 */
export function assertAliasValues(paramsText, searchParams) {
  for (const [, alias] of String(paramsText ?? '').matchAll(/=\s*(@[A-Za-z_]\w*)/g)) {
    const value = searchParams?.get?.(alias)?.trim();
    if (!value) continue;
    const end = literalEnd(value);
    if (end < value.length)
      throw new DataError(`Syntax error at position ${end + 1} in '${value}'.`, 400, 'InvalidQuery', {
        innerCode: '0x80060888',
        route: true,
      });
  }
}

// A parameter that names a parameter alias: name=@alias.
const ALIASED_PARAMETER = /([A-Za-z_]\w*)\s*=\s*(@[A-Za-z_]\w*)/g; // NOSONAR: one request's parameter text; a lookbehind that kept the leftmost names (a digit may precede one) costs as much
/**
 * An alias in an unbound function's parentheses that the query does not give: the routing's path reader refuses the call
 * before the operation runs, in its own error body (live cov-operations alias-declared-missing-value).
 */
export function assertAliasesGiven(operation, paramsText, searchParams) {
  for (const [, name, alias] of String(paramsText ?? '').matchAll(ALIASED_PARAMETER)) {
    if (searchParams?.get?.(alias) != null) continue;
    throw new DataError(
      `Missing the value of the parameter '${name}' in the function '${operation}' calling.`,
      400,
      'InvalidRequest',
      {
        innerCode: '0x80060888',
        routing: true,
        exception: 'System.InvalidOperationException',
        stack: 'functionImport',
      },
    );
  }
}

// A quoted literal binds only to a string parameter: the URI parser refuses it for any other primitive type. URI parser
// errors answer one REQ_ID and no nosniff (live operations-functions RetrieveMissingComponents.absent).
function assertLiteralTypes(signature, paramsText, searchParams) {
  for (const piece of String(paramsText ?? '').split(',')) {
    const eq = piece.indexOf('=');
    if (eq < 0) continue;
    const parameter = signature.parameters.find(({ name }) => name === piece.slice(0, eq).trim());
    if (!parameter?.type.startsWith('Edm.') || parameter.type === 'Edm.String') continue;
    const raw = piece.slice(eq + 1).trim();
    const value = raw.startsWith('@') ? searchParams?.get?.(raw)?.trim() : raw;
    if (value?.startsWith("'"))
      throw new DataError(
        `Expression of type 'Edm.String' cannot be converted to type '${parameter.type}'.`,
        400,
        'InvalidQuery',
        { innerCode: '0x80060888', route: true },
      );
  }
}

// An enumeration parameter takes a member of its type: a number or a name the type lacks is refused by the URI parser (live
// cov-operations current-org-enum-number, current-org-enum-unknown-member).
function assertEnumLiterals(signature, paramsText, searchParams) {
  for (const piece of String(paramsText ?? '').split(',')) {
    const eq = piece.indexOf('=');
    if (eq < 0) continue;
    const parameter = signature.parameters.find(({ name }) => name === piece.slice(0, eq).trim());
    const type = parameter?.type.replace(/^mscrm\./, '');
    const members = parameter && !parameter.type.startsWith('Edm.') ? structureOf(type).enumeration : undefined;
    if (!members) continue;
    const raw = piece.slice(eq + 1).trim();
    const value = raw.startsWith('@') ? searchParams?.get?.(raw)?.trim() : raw;
    if (/^-?\d+$/.test(value ?? ''))
      throw new DataError(
        `Expression of type 'Edm.Int32' cannot be converted to type 'Microsoft.Dynamics.CRM.${type}'.`,
        400,
        'InvalidQuery',
        { innerCode: '0x80060888', route: true },
      );
    const named = /^[\w.]+'(.*)'$/.exec(value ?? '')?.[1];
    if (named?.split(',').some((member) => !members.has(member.trim())))
      throw new DataError(`The string '${value}' is not a valid enumeration type constant.`, 400, 'InvalidQuery', {
        innerCode: '0x80060888',
        route: true,
      });
  }
}

// The first missing parameter in declaration order, whether the declaration or the message requires it, then the message's
// fields that are not declared (live operations-functions Rollup.empty names Target before RollupType).
function assertRequired(signature, names, given = names) {
  const fields = MESSAGE_FIELDS[signature.name] ?? [];
  for (const { name, required } of signature.parameters) {
    const field = fields.find(([, parameter]) => parameter === name);
    if (field ? !given.includes(name) : required && !names.includes(name))
      throw requiredField(field?.[0] ?? name, signature.name);
  }
  for (const [field, parameter] of fields) if (!given.includes(parameter)) throw requiredField(field, signature.name);
}

// The URL reader finds an operation by its name and the exact set of names in its parentheses: a named call has to name
// every parameter that is not annotated optional. A call with no names at all reaches the message.
function assertFunctionNames(signature, names, url) {
  const { name, binding, parameters } = signature;
  const unknown = names.some((given) => !parameters.some((parameter) => parameter.name === given));
  const unmatched =
    names.length > 0 && parameters.some((parameter) => !parameter.optional && !names.includes(parameter.name));
  if (binding === 'unbound' && !unknown && !unmatched) return assertRequired(signature, names);
  if (!unknown && !unmatched && !parameters.some((parameter) => parameter.required && !names.includes(parameter.name)))
    return;
  if (binding === 'collection')
    throw new DataError('Bad Request - Error in query syntax.', 400, 'InvalidRequest', {
      innerCode: '0x80060888',
      route: true,
    });
  if (binding === 'entity') throw segmentNotFound(decodeURIComponent(url.pathname.split('/').at(-1)), '');
  throw segmentNotFound(name);
}

// Only a collection of rows may be left out of a body: the reader lists every other required parameter.
const parameterSpec = ({ name, type, required }) => {
  const collection = COLLECTION.exec(type);
  const item = collection?.[1] ?? type;
  const edm = item.startsWith('Edm.') ? item.slice('Edm.'.length) : null;
  const rows = Boolean(collection) && !edm && !STRUCTURED.has(item.replace(/^mscrm\./, ''));
  return {
    name,
    type: edm,
    collection: Boolean(collection),
    required: required && !rows,
    ...(edm ? {} : structureOf(item.replace(/^mscrm\./, ''))),
  };
};
/** The query types the platform's $metadata declares besides QueryExpression (live gaps metadata.csdl-annotations). */
const QUERY_TYPES = [
  [
    'ComplexType',
    { Name: 'QueryByAttribute', BaseType: 'mscrm.QueryBase' },
    ['Property', { Name: 'EntityName', Type: 'Edm.String', Unicode: 'false' }],
    ['Property', { Name: 'Attributes', Type: 'Collection(Edm.String)', Unicode: 'false' }],
    ['Property', { Name: 'Values', Type: 'Collection(mscrm.Object)' }],
    ['Property', { Name: 'PageInfo', Type: 'mscrm.PagingInfo' }],
    ['Property', { Name: 'ColumnSet', Type: 'mscrm.ColumnSet' }],
    ['Property', { Name: 'Orders', Type: 'Collection(mscrm.OrderExpression)' }],
    ['Property', { Name: 'TopCount', Type: 'Edm.Int32' }],
  ],
  [
    'ComplexType',
    { Name: 'FetchExpression', BaseType: 'mscrm.QueryBase' },
    ['Property', { Name: 'Query', Type: 'Edm.String', Unicode: 'false' }],
  ],
];
const TYPES = new Map([...PLATFORM_TYPES, ...QUERY_TYPES].map((type) => [type[1].Name, type]));
// The structure of `type` (a qualified name) when it is `name` or derives from it.
function derivedStructure(type, name) {
  const short = type.replace(/^Microsoft\.Dynamics\.CRM\./, '');
  for (let at = short; at; at = TYPES.get(at)?.[1].BaseType?.replace(/^mscrm\./, ''))
    if (at === name) return structureOf(short).structure;
  return undefined;
}
// What a type's values hold: an enumeration its names, a complex type its members (those of its base included), any other
// type is a table.
function structureOf(name) {
  const [tag, { BaseType: base } = {}, ...members] = TYPES.get(name) ?? ['EntityType'];
  if (tag === 'EnumType') return { enumeration: new Set(members.map(([, { Name }]) => Name)) };
  if (tag === 'EntityType') return { structure: { table: name } };
  return {
    structure: {
      name,
      derive: (type) => derivedStructure(type, name),
      get members() {
        const inherited = base ? structureOf(base.replace(/^mscrm\./, '')).structure.members : undefined;
        const own = members
          .filter(([kind]) => kind === 'Property' || kind === 'NavigationProperty')
          .map(([, { Name, Type, Nullable }]) => [
            Name,
            parameterSpec({ name: Name, type: Type, required: Nullable === 'false' }),
          ]);
        return new Map([...(inherited ?? []), ...own]);
      },
    },
  };
}
// The function parameters that take a row's data rather than a reference to a row: a typed object needs no key (live
// operations-functions RetrieveDuplicates.success).
// Parameters that carry a row's values (an SDK Entity, not an EntityReference), so they need no key (Microsoft Learn
// RetrieveDuplicatesRequest.BusinessEntity, CheckIncomingEmailRequest.ExtraProperties).
const ROW_DATA = {
  RetrieveDuplicates: new Set(['BusinessEntity']),
  CheckIncomingEmail: new Set(['ExtraProperties']),
};
// A parameter that names a row: its type is a table, not a structure or an enumeration.
const rowParameter =
  (signature) =>
  ({ name, type }) =>
    !ROW_DATA[signature.name]?.has(name) &&
    String(type).startsWith('mscrm.') &&
    Boolean(structureOf(type.replace(/^mscrm\./, '')).structure?.table);
// The messages that take a row as a reference: a row that names no key is no reference.
const REFERENCE_MESSAGES = new Set(['GrantAccess', 'ModifyAccess', 'RevokeAccess']);
const namesKey = (value) => Object.keys(value).some((key) => key === '@odata.id' || !key.includes('@'));

/**
 * Checks a call against its declaration, as the service does before the message runs.
 * call: { method, route, url, body, payload, model, names, paramsText, ieee754Compatible, now }.
 */
export function assertOperationParameters(signature, call) {
  if (signature.kind === 'function') {
    assertFunctionNames(signature, call.names, call.url);
    assertLiteralTypes(signature, call.paramsText, call.url.searchParams);
    assertEnumLiterals(signature, call.paramsText, call.url.searchParams);
    // The rows the aliases name are read with the URI (dataverse-function-references.mjs).
    return call.references?.(signature.parameters.filter(rowParameter(signature)));
  }
  if (!call.payload) return undefined;
  // The rows of a bulk message are read with its table, in the order the body names them (dataverse-payload-reader.mjs).
  if (
    /^(?:Create|Update|Upsert|Delete)Multiple$/.test(signature.name) &&
    call.payload.root?.type === 'object' &&
    call.payload.root.properties.some(([name, node]) => name === 'Targets' && node.type !== 'null')
  )
    return undefined;
  const reader = createPayloadReader(call.model ?? null, {
    set: call.route.kind === 'boundAction' ? payloadEntitySet(call.method, call.route) : '',
    ieee754Compatible: call.ieee754Compatible,
    now: call.now,
  });
  const body = reader.parameters(call.payload, signature.name, signature.parameters.map(parameterSpec));
  const present = Object.keys(body).filter(
    (key) =>
      body[key] !== null &&
      body[key] !== undefined &&
      !(REFERENCE_MESSAGES.has(signature.name) && key !== 'PrincipalAccess' && !namesKey(body[key])),
  );
  return assertRequired(signature, Object.keys(body), present);
}

/**
 * The @odata.context fragment of a platform operation's JSON answer, from its declared return type: the <Name>Response
 * complex type, or the entity set of the rows it returns. Null when the declaration does not name one.
 */
export function operationContext(signature, entitySetOf) {
  const type = signature?.returns;
  if (!type) return null;
  const collection = COLLECTION.exec(type);
  const item = (collection?.[1] ?? type).replace(/^mscrm\./, '');
  if (item.startsWith('Edm.')) return null;
  if (STRUCTURED.has(item))
    return collection ? `Collection(Microsoft.Dynamics.CRM.${item})` : `Microsoft.Dynamics.CRM.${item}`;
  if (item === 'crmbaseentity') return null;
  const set = entitySetOf(item);
  if (!set) return null;
  return collection ? set : `${set}/$entity`;
}
