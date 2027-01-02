import { initializePluginOperation } from './plugin-operation-context.mjs';
import { canonicalTagVariables } from './plugin-request-tag.mjs';
import { dataverseScalarCause } from './dataverse-scalar-reader.mjs';
import { createPayloadReader, payloadEntitySet } from './dataverse-payload-reader.mjs';
// Simulated Dataverse custom APIs: the customapi tables, unpacked solution parsing, and registry
// operations for unbound, entity-bound and collection-bound functions and actions. A pack handler answers an API; without
// one, responses carry each response property at its type default.
//
// Power Fx-backed operations (customapi.FxExpressionId):
// - a custom API whose fxexpressionid names an fxexpression row (a Dataverse Function, formerly an instant low-code
//   plug-in) and has no pack handler evaluates that expression through api.providers.powerFx (the core Power Fx engine of
//   power-fx.mjs, or a pack adapter) with the typed inputs as values and the caller's Dataverse tables as data sources
//   (power-fx-dataverse.mjs); the { value } record maps onto the response properties (a lone property may take a scalar);
// - an automated low-code plug-in (an active fxexpression row with messagename Create, Update or Delete and an
//   entitylogicalname, not named by any custom API) runs as a pre-operation record step of that table and message:
//   ThisRecord is the row as written; Set on its columns changes the target (create and update); Error() refuses the write;
// - a Power Fx error value answers the plug-in fault envelope (400 0x80040265 with the error's message);
// - with the engine explicitly disabled a Function answers 501 PowerFxEvaluatorMissing (never default outputs), and an
//   automated plug-in reports POWERFX_AUTOMATED_NOT_EVALUATED once per expression and the write answers the same 501.
// describeCustomApis(api) is their capability record (behaviour while an evaluator answers) and
// powerFxRequirements(store, powerFx) their preflight rows (power-fx:evaluator only while the engine is disabled).
// The fxexpression row carries no stage, so automated plug-ins are assumed to run pre-operation.
// ponytail: automated plug-ins run inside the record write hooks, not as sdkmessageprocessingstep rows of the plug-in
// pipeline; registering them as steps of exported-plugins.mjs is the upgrade path when post-operation timing matters.
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DataError } from './data-error.mjs';
import { assertAliasesGiven, requiredField } from './dataverse-operation-signatures.mjs';
import { stampMs } from './runtime-clock.mjs';
import { isExactNumeric, lexicalNumeric } from './exact-numeric.mjs';
import { cloneStateData } from './state-clone.mjs';
import { collectPackExport } from './pack-exports.mjs';
import { contextUrl } from './dataverse-odata.mjs';
import { fullMetadata } from './dataverse-json-response.mjs';
import { splitTopLevel } from './odata-query.mjs';
import { xmlEscapeAttribute } from './fetchxml-engine.mjs';
import { pluginFailure } from './plugin-fault.mjs';
import { awaitPluginIo } from './plugin-io.mjs';
import {
  pluginExecutionLifetime,
  pluginInvocationDepth,
  pluginInvocationSdkParent,
} from './plugin-execution-lifetime.mjs';
import { pluginMessageParameters, pluginMessageValues } from './plugin-message-values.mjs';
import {
  clrContext,
  executeClrPlugin,
  pluginExecutionDepth,
  prepareClrRuntime,
  releaseClrRuntime,
  nextOperationDepth,
} from './plugin-clr.mjs';
import { pluginAssemblyName, qualifiedTypeName, recordPluginTrace } from './plugin-trace.mjs';
import { buildFailureNote } from './clr-toolchain.mjs';
import { uploadedAssemblyOfType, uploadedClrRuntime } from './plugin-uploaded.mjs';
import { pluginStepBypassed, pluginBypassOwnership, projectOwnership } from './plugin-bypass.mjs';
import { denied } from './dataverse-fls.mjs';
import { changedColumns, dataverseHost } from './power-fx-dataverse.mjs';
import { uuidV5 } from './uuid-v5.mjs';
import {
  authorizeGrant,
  authorizeMessage,
  messageName,
  validateServiceProfile,
} from './local-organization-service.mjs';
import { child, childText, parseSolutionXml } from './solution-xml.mjs';
import { customApiPluginTypeId } from './custom-api-plugin-type.mjs';
import { entityOutputs, holdsRows } from './custom-api-entity-outputs.mjs';
import {
  customMessageRows,
  messageParametersOf as parametersOf,
  messagePropertiesOf as propertiesOf,
} from './custom-process-actions.mjs';

// Dataverse type codes 0-12 (customapirequestparameter.type and customapiresponseproperty.type).
const TYPES = [
  'Boolean',
  'DateTime',
  'Decimal',
  'Entity',
  'EntityCollection',
  'EntityReference',
  'Float',
  'Integer',
  'Money',
  'Picklist',
  'String',
  'StringArray',
  'Guid',
];
const BINDINGS = ['unbound', 'entity', 'collection'];
const EDM = {
  Boolean: 'Edm.Boolean',
  DateTime: 'Edm.DateTimeOffset',
  Decimal: 'Edm.Decimal',
  Float: 'Edm.Double',
  Integer: 'Edm.Int32',
  Money: 'Edm.Decimal',
  Picklist: 'Edm.Int32',
  String: 'Edm.String',
  StringArray: 'Collection(Edm.String)',
  Guid: 'Edm.Guid',
};
// Optional inputs use CLR defaults; missing outputs stay absent until the final response.
const INPUT_DEFAULTS = {
  Boolean: false,
  DateTime: '0001-01-01T00:00:00.0000000',
  Decimal: 0,
  Float: 0,
  Integer: 0,
  Guid: '00000000-0000-0000-0000-000000000000',
};
// ponytail: the Dataverse plug-in timeout (2 minutes); install({ timeoutMs }) overrides it for tests.
const TIMEOUT_MS = 120000;
const executionConfigurations = new WeakMap();
// A call's request, resolved and validated before it was queued as a background operation: its run uses this resolution.
const preparedInvocations = new WeakMap();
// A lone response property of these types is the response itself.
const SINGLE = new Set(['Entity', 'EntityCollection', 'EntityReference']);
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILE_KINDS = {
  'customapi.xml': 'customapi',
  'customapirequestparameter.xml': 'customapirequestparameter',
  'customapiresponseproperty.xml': 'customapiresponseproperty',
};
// Same fixed namespace dataverse-security.mjs uses for its default ids.
const FIXED_NAMESPACE = '6ba7b811-9dad-11d1-80b4-00c04fd430c8';

const key = (value) => String(value ?? '').toLowerCase();
const sameId = (a, b) => key(a?.id ?? a).replace(/[{}]/g, '') === key(b?.id ?? b).replace(/[{}]/g, '');
const typeOf = (code) => TYPES[Number(code)];
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = (v) => typeof v === 'number' && Number.isFinite(v);
const int32 = (v) => Number.isInteger(v) && v >= -2147483648 && v <= 2147483647;
// Assumed: the value check for each type follows the type name; native checks are not known.
const CHECKS = {
  Boolean: (v) => typeof v === 'boolean',
  DateTime: (v) => typeof v === 'string' && !Number.isNaN(Date.parse(v)),
  Decimal: (v) => num(v) || isExactNumeric(v),
  Float: num,
  Money: (v) => num(v) || isExactNumeric(v),
  Integer: int32,
  Picklist: int32,
  String: (v) => typeof v === 'string',
  StringArray: (v) => Array.isArray(v) && v.every((x) => typeof x === 'string'),
  Guid: (v) => typeof v === 'string' && GUID_RE.test(v),
  Entity: isObject,
  EntityReference: isObject,
  EntityCollection: Array.isArray,
};

const httpOutputDefault = (type) => (type === 'StringArray' || type === 'EntityCollection' ? [] : null);
// SDK DateTime roundtrip strings retain Kind/ticks internally. Native declared
// DateTime HTTP outputs omit fractional seconds, unlike String outputs of the
// same CLR value; never round the input or the internal SDK representation.
function httpOutputValue(type, value, scales) {
  if ((type === 'Decimal' || type === 'Money') && scales?.has(value)) return lexicalNumeric(value, scales.get(value));
  if (type !== 'DateTime' || typeof value !== 'string') return value;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,7}))?(Z)?$/.exec(value);
  if (!match || Number.isNaN(Date.parse(value))) return value;
  return match[1] + 'Z';
}
// Assumed: crmbaseentity is the entity type when logicalentityname is empty.
function edmOf(property) {
  const type = typeOf(property.type);
  if (EDM[type]) return EDM[type];
  const entity = `mscrm.${property.logicalentityname ?? 'crmbaseentity'}`;
  return type === 'EntityCollection' ? `Collection(${entity})` : entity;
}

// Native answers an unregistered (or unanswerable) Custom API with 404 0x80060888 and the segment message.
const notFound = (name) =>
  new DataError(`Resource not found for the segment '${name}'.`, 404, 'UnknownEntity', {
    httpStatus: 404,
    innerCode: '0x80060888',
    route: true,
  });
const apiNamed = (store, name) => customMessageRows(store).find((r) => key(r.uniquename) === key(name));
/** The response property types of the custom API named name, by property name (empty for an unknown name). */
export function responsePropertyTypes(store, name) {
  const row = apiNamed(store, name);
  return new Map(row ? propertiesOf(store, row).map((p) => [p.uniquename, typeOf(p.type)]) : []);
}

/**
 * Parses unpacked custom API files. Each file is { path, text } with a path relative to the customapis folder:
 * <api>/customapi.xml, <api>/customapirequestparameters/<name>/customapirequestparameter.xml and
 * <api>/customapiresponseproperties/<name>/customapiresponseproperty.xml. Returns rows keyed by table.
 */
export function parseCustomApiFiles(files, { organizationId, fxexpressions = [] } = {}) {
  const ns = organizationId ?? FIXED_NAMESPACE;
  const rows = { customapi: [], customapirequestparameter: [], customapiresponseproperty: [] };
  const flag = (node, name) => ['1', 'true'].includes(childText(node, name));
  const numberOf = (node, name) => Number(childText(node, name) || 0);
  const textOf = (node, name) => childText(node, name) || null;
  // customapi.FxExpressionId (a Dataverse Function): <fxexpressionid> holds the id, or a nested <fxexpressionid> id or
  // <uniquename> of an fxexpression of the same Solution (fxexpressions/, parseFxExpressionFiles), as <plugintypeid> does
  // for a plug-in type. The exported element layout of this lookup is assumed.
  const fxReference = (root) => {
    const node = child(root, 'fxexpressionid');
    if (!node) return undefined;
    const id = bareId(childText(node, 'fxexpressionid') || (node.children.length ? '' : node.text));
    const name = childText(node, 'uniquename');
    const found =
      id ||
      fxexpressions.find((row) => key(row.uniquename) === key(name))?.fxexpressionid ||
      (name && fxExpressionIdOf(ns, name));
    return found ? { id: found, logical_name: 'fxexpression' } : undefined;
  };
  for (const { path, text } of files) {
    const parts = String(path).split(/[\\/]/);
    const kind = FILE_KINDS[parts.at(-1)];
    if (!kind) continue;
    const root = parseSolutionXml(text);
    const api = parts[0];
    const customapiid = uuidV5(ns, `customapi:${api}`);
    const common = {
      uniquename: root.attrs.uniquename,
      name: textOf(root, 'name'),
      displayname: child(root, 'displayname')?.attrs?.default ?? null,
      description: child(root, 'description')?.attrs?.default ?? null,
    };
    if (kind === 'customapi') {
      const pluginTypeId = customApiPluginTypeId(root);
      rows.customapi.push({
        ...common,
        customapiid,
        bindingtype: numberOf(root, 'bindingtype'),
        boundentitylogicalname: textOf(root, 'boundentitylogicalname'),
        isfunction: flag(root, 'isfunction'),
        isprivate: flag(root, 'isprivate'),
        allowedcustomprocessingsteptype: numberOf(root, 'allowedcustomprocessingsteptype'),
        executeprivilegename: textOf(root, 'executeprivilegename'),
        workflowsdkstepenabled: flag(root, 'workflowsdkstepenabled'),
        ...(pluginTypeId ? { plugintypeid: { id: pluginTypeId, logical_name: 'plugintype' } } : {}),
        ...(fxReference(root) ? { fxexpressionid: fxReference(root) } : {}),
      });
    } else if (kind === 'customapirequestparameter') {
      rows.customapirequestparameter.push({
        ...common,
        customapirequestparameterid: uuidV5(ns, `customapirequestparameter:${api}:${parts[2]}`),
        customapiid,
        type: numberOf(root, 'type'),
        logicalentityname: textOf(root, 'logicalentityname'),
        isoptional: flag(root, 'isoptional'),
      });
    } else {
      rows.customapiresponseproperty.push({
        ...common,
        customapiresponsepropertyid: uuidV5(ns, `customapiresponseproperty:${api}:${parts[2]}`),
        customapiid,
        type: numberOf(root, 'type'),
        logicalentityname: textOf(root, 'logicalentityname'),
      });
    }
  }
  return rows;
}

const bareId = (value) => key(value).replace(/[{}]/g, '').trim();
const fxExpressionIdOf = (ns, name) => uuidV5(ns, `fxexpression:${key(name)}`);

/**
 * Parses the Solution's fxexpression components (the Power Fx of a Dataverse Function or an automated low-code plug-in).
 * Each file is { path, text } relative to the fxexpressions folder: <name>/fxexpression.xml, root <fxexpression uniquename>
 * with the fxexpression columns as child elements. Returns { fxexpression: rows }.
 * The exported folder and file layout is assumed to follow the customapis layout.
 */
export function parseFxExpressionFiles(files, { organizationId } = {}) {
  const ns = organizationId ?? FIXED_NAMESPACE;
  const fxexpression = [];
  for (const { path, text } of files) {
    if (String(path).split(/[\\/]/).at(-1).toLowerCase() !== 'fxexpression.xml') continue;
    const root = parseSolutionXml(text);
    const uniquename = root.attrs.uniquename ?? childText(root, 'uniquename') ?? String(path).split(/[\\/]/)[0];
    const textOf = (name) => childText(root, name) || null;
    fxexpression.push({
      fxexpressionid: bareId(textOf('fxexpressionid')) || fxExpressionIdOf(ns, uniquename),
      uniquename,
      name: textOf('name') ?? uniquename,
      expression: textOf('expression'),
      context: textOf('context'),
      parameters: textOf('parameters'),
      messagename: textOf('messagename'),
      entitylogicalname: textOf('entitylogicalname'),
      statecode: Number(textOf('statecode') ?? 0),
      statuscode: Number(textOf('statuscode') ?? 1),
      customizationlevel: textOf('customizationlevel') == null ? null : Number(textOf('customizationlevel')),
    });
  }
  return { fxexpression };
}

/** Reads an unpacked customapis folder (one folder per custom API) and parses it with parseCustomApiFiles. */
export async function readCustomApiSolution(customApisDir, options) {
  const files = [];
  const walk = async (dir, rel) => {
    // Code-unit order: the parsed rows keep the file order, which differs between file systems.
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort(
      (a, b) => Number(a.name > b.name) - Number(a.name < b.name),
    )) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(join(dir, entry.name), path);
      else if (FILE_KINDS[entry.name]) files.push({ path, text: await readFile(join(dir, entry.name), 'utf8') });
    }
  };
  await walk(customApisDir, '');
  return parseCustomApiFiles(files, options);
}

const field = (fields) =>
  Object.fromEntries(Object.entries(fields).map(([name, type]) => [name, { dataverseType: type }]));
const TEXT = 'nvarchar',
  INT = 'int',
  BOOL = 'bit',
  GUID = 'uniqueidentifier',
  LOOKUP = 'lookup';
// Tables seeded by the simulated Dataverse API (dataverseOnly), as in dataverse-security.mjs.
const SEEDED = {
  customapi: {
    set: 'customapis',
    id: 'customapiid',
    fields: {
      customapiid: GUID,
      uniquename: TEXT,
      name: TEXT,
      displayname: TEXT,
      description: TEXT,
      bindingtype: INT,
      boundentitylogicalname: TEXT,
      isfunction: BOOL,
      isprivate: BOOL,
      allowedcustomprocessingsteptype: INT,
      executeprivilegename: TEXT,
      workflowsdkstepenabled: BOOL,
      fxexpressionid: LOOKUP,
    },
    // Navigation properties of the documented deep insert (CustomAPIRequestParameters, CustomAPIResponseProperties), and the
    // fxexpression lookup of a Dataverse Function (fxexpression_customapi, navigation fxexpression).
    relationships: {
      fxexpression: {
        schemaName: 'fxexpression_customapi',
        entity: 'fxexpression',
        from: 'fxexpressionid',
        to: 'fxexpressionid',
        many: false,
      },
      CustomAPIRequestParameters: {
        schemaName: 'customapi_customapirequestparameter',
        entity: 'customapirequestparameter',
        from: 'customapiid',
        to: 'customapiid',
        many: true,
      },
      CustomAPIResponseProperties: {
        schemaName: 'customapi_customapiresponseproperty',
        entity: 'customapiresponseproperty',
        from: 'customapiid',
        to: 'customapiid',
        many: true,
      },
    },
  },
  // Assumed: entity set names of the two child tables.
  customapirequestparameter: {
    set: 'customapirequestparameters',
    id: 'customapirequestparameterid',
    fields: {
      customapirequestparameterid: GUID,
      uniquename: TEXT,
      name: TEXT,
      displayname: TEXT,
      description: TEXT,
      type: INT,
      logicalentityname: TEXT,
      isoptional: BOOL,
      customapiid: LOOKUP,
    },
    relationships: {
      CustomAPIId: {
        schemaName: 'customapi_customapirequestparameter',
        entity: 'customapi',
        from: 'customapiid',
        to: 'customapiid',
        many: false,
      },
    },
  },
  customapiresponseproperty: {
    set: 'customapiresponseproperties',
    id: 'customapiresponsepropertyid',
    fields: {
      customapiresponsepropertyid: GUID,
      uniquename: TEXT,
      name: TEXT,
      displayname: TEXT,
      description: TEXT,
      type: INT,
      logicalentityname: TEXT,
      customapiid: LOOKUP,
    },
    relationships: {
      CustomAPIId: {
        schemaName: 'customapi_customapiresponseproperty',
        entity: 'customapi',
        from: 'customapiid',
        to: 'customapiid',
        many: false,
      },
    },
  },
};

function seed(store) {
  for (const [logical, def] of Object.entries(SEEDED)) {
    // An existing mapping is kept as it is, so a mapping without dataverseOnly is never flipped or overwritten.
    store.state.mappings[logical] ??= {
      logicalName: logical,
      entitySet: def.set,
      idColumn: def.id,
      nameColumn: 'name',
      userConfigured: true,
      dataverseOnly: true,
      fields: field(def.fields),
      relationships: def.relationships ?? {},
    };
    store.state.tables[logical] ??= [];
  }
}

// Only a collection-bound action names its entity set in the reader error.
const payloadError = (detail, context, reader) =>
  new DataError(
    `Error identified in Payload provided by the user for Entity :'${context.target?.id ? '' : (context.target?.mapping?.entitySet ?? '')}', For more information on this error please follow this help link https://go.microsoft.com/fwlink/?linkid=2195293  ---->  InnerException : Microsoft.OData.ODataException: ${detail}`,
    400,
    'InvalidRequest',
    { innerCode: '0x80048d19', dataverseReaderTarget: 'operation', ...(reader ? { dataverseReader: reader } : {}) },
  );
const literal = (value) => (value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value));

// The typed value of a literal, or undefined when it does not convert. The strings 'true' and 'false' convert to Boolean.
function typedValue(type, value) {
  if (type === 'Boolean' && (value === 'true' || value === 'false')) return value === 'true';
  return CHECKS[type]?.(value) ? value : undefined;
}

// Native names the first element of a string array that is not a string.
function conversionFailure(type, value, context, property) {
  const array = type === 'StringArray' && Array.isArray(value);
  const shown = array ? value.find((item) => !CHECKS.String(item)) : value;
  const expected = array ? 'Edm.String' : EDM[type];
  if (context.method === 'POST' && context.dataverseHttpReader?.hasJsonBody === true) {
    const key = array ? String(value.findIndex((item) => !CHECKS.String(item))) : property;
    const cause = dataverseScalarCause(shown, expected, {
      ieee754Compatible: context.dataverseHttpReader.ieee754Compatible,
      numericLexeme: context.dataverseHttpReader.numberLexemeFor?.(key, shown),
    });
    if (cause) return cause;
  }
  return `Cannot convert the literal '${literal(shown)}' to the expected type '${expected}'.`;
}

function assignMissingParameter(typed, parameter, type, row, context, value, absent) {
  // A required function parameter given as null reaches the message, which lacks the field (live cov-operations
  // custom-function-null-literal); one the URL does not name finds no resource.
  if (!parameter.isoptional && row.isfunction && value === null)
    throw requiredField(parameter.uniquename, row.uniquename);
  // On a collection the path does not parse (live cov4-operations 1797644103755
  // r4-collection-bound-custom-function.missing-required).
  if (!parameter.isoptional && row.isfunction && row.bindingtype === 2)
    throw new DataError('Bad Request - Error in query syntax.', 400, 'InvalidRequest', {
      innerCode: '0x80060888',
      route: true,
    });
  if (!parameter.isoptional && row.isfunction) throw notFound(row.uniquename);
  // An action body names every required parameter: the reader lists all it misses, whatever their types; a null
  // required string is refused as it is read; with no body the message finds the field missing (live cov3-operations-defs
  // 1797639826792 r3-temp-custom-api-required-parameters and its .no-body, .string-only and .string-null steps).
  const json = context.method === 'POST' && context.dataverseHttpReader?.hasJsonBody === true;
  if (!parameter.isoptional && json && value === undefined)
    throw payloadError(
      `One or more parameters of the operation '${row.uniquename}' are missing from the request payload. The missing parameters are: ${absent.join(',')}.`,
      context,
      { position: 'operation', reason: 'missing-parameter' },
    );
  if (!parameter.isoptional && json && type === 'String')
    throw payloadError(
      `A null value was found for the property named '${parameter.uniquename}', which has the expected type 'Edm.String[Nullable=False]'. The expected type 'Edm.String[Nullable=False]' does not allow null values.`,
      context,
      { position: 'operation', reason: 'null-value' },
    );
  if (!parameter.isoptional) throw requiredField(parameter.uniquename, row.uniquename);
  typed[parameter.uniquename] = INPUT_DEFAULTS[type] ?? null;
}

function checkParameterNames(input, params, row, context) {
  // An SDK or SOAP request (it has no HTTP payload) carries the bound record as its Target beside the parameters.
  const boundRequest = Boolean(context.target) && !context.payload;
  for (const name of Object.keys(input)) {
    if (params.some((p) => p.uniquename === name) || (boundRequest && name === 'Target')) continue;
    if (row.isfunction) throw notFound(row.uniquename);
    throw payloadError(
      `The parameter '${name}' in the request payload is not a valid parameter for the operation '${row.uniquename}'.`,
      context,
    );
  }
}

// The body of an action, its values converted to the declared parameter types as it is read.
function actionInput(row, params, c, now) {
  if (!c.payload || !c.dataverseHttpReader) return c.body ?? {};
  const reader = createPayloadReader(null, {
    set: c.route.kind === 'boundAction' ? payloadEntitySet(c.method, c.route) : '',
    ieee754Compatible: c.dataverseHttpReader.ieee754Compatible,
    now,
  });
  const specs = params.map((p) => {
    const type = typeOf(p.type);
    const collection = type === 'StringArray';
    return { name: p.uniquename, type: collection ? 'String' : EDM[type]?.slice('Edm.'.length), collection };
  });
  // A decimal keeps the scale it was written with, also when a handler returns it.
  const decimals = new Set(specs.filter((spec) => spec.type === 'Decimal').map((spec) => spec.name));
  c.decimalScales = new Map(
    (c.payload.root?.properties ?? [])
      .filter(([name, node]) => decimals.has(name) && node.type === 'number' && /^-?\d+\.0+$/.test(node.text))
      .map(([, node]) => [Number(node.text), node.text]),
  );
  return reader.parameters(c.payload, row.uniquename, specs);
}

// The type the URI parser gives an inline literal: a quoted string, a Boolean, the smallest integer type that holds the
// number, or Single for a fraction Single holds exactly (Double otherwise); undefined for anything else.
function inlineLiteralType(raw) {
  if (/^'(?:[^']|'')*'$/.test(raw)) return 'Edm.String';
  if (raw === 'true' || raw === 'false') return 'Edm.Boolean';
  if (/^-?\d+$/.test(raw)) {
    const value = BigInt(raw);
    if (value >= -(2n ** 31n) && value < 2n ** 31n) return 'Edm.Int32';
    return value >= -(2n ** 63n) && value < 2n ** 63n ? 'Edm.Int64' : 'Edm.Decimal';
  }
  if (/^-?\d+\.\d+$/.test(raw)) return Math.fround(Number(raw)) === Number(raw) ? 'Edm.Single' : 'Edm.Double';
  return undefined;
}
// The literal types each parameter type takes; another one is refused (live cov2-operations custom-function-*).
const LITERAL_TARGETS = {
  'Edm.String': new Set(['Edm.String']),
  'Edm.Boolean': new Set(['Edm.Boolean']),
  'Edm.Int32': new Set(['Edm.Int32']),
};
const ENTITY_TYPES = new Set(['Entity', 'EntityReference']);
// A string where an action body expects an entity is read as an entity URL; one that names no resource fails to parse,
// in the service as every such body value does (live cov2-operations-defs temp-custom-api-wrong-reference-shapes:
// "Ref":"not-an-object", open4 GrantAccess.targetText).
const unparsedEntityUrl = (value) =>
  new DataError(
    `URL was not parsed due to an ODataUnrecognizedPathException. Resource not found for the segment '${value.split(/[/(?]/)[0]}' provided in the URL.`,
    400,
    'InvalidRequest',
    { innerCode: '0x80060888' },
  );
// The inline literals of a function call, in the order the URL names them, refused when their type does not convert.
function assertInlineLiterals(params, paramsText) {
  for (const piece of splitTopLevel(String(paramsText ?? ''))) {
    const eq = piece.indexOf('=');
    const parameter = eq < 0 ? undefined : params.find((p) => p.uniquename === piece.slice(0, eq).trim());
    const target = parameter && EDM[typeOf(parameter.type)];
    const source = target && inlineLiteralType(piece.slice(eq + 1).trim());
    if (source && LITERAL_TARGETS[target] && !LITERAL_TARGETS[target].has(source))
      throw new DataError(
        `Expression of type '${source}' cannot be converted to type '${target}'.`,
        400,
        'InvalidRequest',
        {
          innerCode: '0x80060888',
          route: true,
        },
      );
  }
}

// Parameter values come from the URL for functions and the JSON body for actions. Returns the typed values by name.
function checkParameters(store, row, c) {
  const params = parametersOf(store, row);
  if (row.isfunction && !row.bindingtype)
    assertAliasesGiven(row.uniquename, c.route?.candidate?.params ?? c.route?.params, c.url?.searchParams);
  if (row.isfunction) assertInlineLiterals(params, c.route?.candidate?.params ?? c.route?.params);
  const input = c.method === 'POST' ? actionInput(row, params, c, stampMs(store, store.clock)) : (c.params ?? {});
  checkParameterNames(input, params, row, c);
  const typed = {};
  const absent = params.filter((p) => !p.isoptional && input[p.uniquename] === undefined).map((p) => p.uniquename);
  for (const p of params) {
    const type = typeOf(p.type),
      value = input[p.uniquename];
    if (value === undefined || value === null) {
      // A function's URL must name every required parameter; without one native finds no resource (404 0x80060888).
      // Optional arguments are always present. Native value types receive
      // their CLR default; reference-based SDK types receive null. Input
      // DateTime.MinValue has Unspecified Kind, independent of response defaults
      // (a custom API recorded 2026-12-22 and 2026-12-23, two runs each, and the arguments of a custom process action
      // recorded 2026-12-23, two runs, all through the Web API and SOAP).
      assignMissingParameter(typed, p, type, row, c, value, absent);
      continue;
    }
    const converted = typedValue(type, value);
    if (converted === undefined) throw unconvertedParameter(row, c, p, type, value);
    // A JSON body with a collection of no rows is refused (recorded 2026-12-23, two runs); SOAP was not recorded.
    if (type === 'EntityCollection' && c.payload && !value.length)
      throw new DataError('Custom state is not set for entity type crmbaseentity.', 400, 'InvalidRequest', {
        innerCode: '0x80040216',
      });
    typed[p.uniquename] = converted;
  }
  return typed;
}
// The error for a parameter value its type cannot hold.
function unconvertedParameter(row, c, p, type, value) {
  if (c.method === 'POST' && typeof value === 'string' && ENTITY_TYPES.has(type)) return unparsedEntityUrl(value);
  if (row.isfunction && typeof value === 'string' && EDM[type] === 'Edm.Int32')
    return new DataError(
      "Expression of type 'Edm.String' cannot be converted to type 'Edm.Int32'.",
      400,
      'InvalidRequest',
      {
        innerCode: '0x80060888',
        route: true,
      },
    );
  return payloadError(conversionFailure(type, value, c, p.uniquename), c);
}

const NAVIGATION_TYPES = new Set(['Entity', 'EntityCollection', 'EntityReference']);
// The serializer writes the structural properties, then the navigation ones, each in their order (live cov4-operations
// 1797644103755 r4-custom-api-csdl.call-csdl).
const structuralFirst = (properties) => [
  ...properties.filter((p) => !NAVIGATION_TYPES.has(typeOf(p.type))),
  ...properties.filter((p) => NAVIGATION_TYPES.has(typeOf(p.type))),
];

const isReference = (value) => isObject(value) && Boolean(value.logical_name);
const rowTypeOf = (value) => ({ '@odata.type': `#Microsoft.Dynamics.CRM.${value.logical_name}` });
const rowKeyOf = (store, value) => ({
  [store.state.mappings[value.logical_name]?.idColumn ?? `${value.logical_name}id`]: value.id ?? INPUT_DEFAULTS.Guid,
});
// The Web API has no EntityReference: it answers the row with nothing but its key, never looked up, and names the table
// only where the property does not declare it (recorded 2026-12-22).
const referencedRow = (store, property, value) => ({
  ...(key(property.logicalentityname) === key(value.logical_name) ? {} : rowTypeOf(value)),
  ...rowKeyOf(store, value),
});

// A lone reference answers as that row. Full metadata adds its table, its address, which has no service root, and the type of
// its key (recorded 2026-12-22, two runs).
function loneReference(store, c, property, value) {
  const set = store.state.mappings[value.logical_name]?.entitySet ?? `${value.logical_name}s`;
  const context = { '@odata.context': contextUrl(c.origin, c.version, `${set}/$entity`) };
  if (!fullMetadata(c)) return { ...context, ...referencedRow(store, property, value) };
  const [[column, id]] = Object.entries(rowKeyOf(store, value));
  const type = `Microsoft.Dynamics.CRM.${value.logical_name}`;
  return {
    ...context,
    '@odata.type': `#${type}`,
    '@odata.id': `${set}(${id})`,
    '@odata.editLink': `${set}(${id})/${type}`,
    [`${column}@odata.type`]: '#Guid',
    [column]: id,
  };
}

// Full metadata states the type of a list (recorded 2026-12-24).
const LIST_TYPES = {
  StringArray: '#Collection(String)',
  EntityCollection: '#Collection(Microsoft.Dynamics.CRM.crmbaseentity)',
};
// One output among several. One that the handler leaves out or sets to null is the native default (recorded 2026-12-24).
function namedOutput(store, c, property, value, sdkValue) {
  const type = typeOf(property.type);
  if (value == null) return httpOutputDefault(type);
  if (type === 'EntityReference' && isReference(value)) return referencedRow(store, property, value);
  if (sdkValue?.$type === 'Entity') return entityOutputs(store, c).nested(sdkValue, property.logicalentityname);
  if (sdkValue?.$type === 'EntityCollection') return entityOutputs(store, c).rows(sdkValue);
  return httpOutputValue(type, value, c.decimalScales);
}

// `outputs` are the values by name, `sdkValues` the same ones as the SDK types that the handler set.
function responseBody(store, c, row, properties, outputs, sdkValues) {
  const single = properties.length === 1 && SINGLE.has(typeOf(properties[0].type)) ? properties[0] : null;
  if (single) {
    const value = outputs[single.uniquename];
    if (typeOf(single.type) === 'EntityReference' && isReference(value)) return loneReference(store, c, single, value);
    const sdkValue = sdkValues[single.uniquename];
    if (sdkValue?.$type === 'EntityCollection') return entityOutputs(store, c).loneList(sdkValue);
    if (sdkValue?.$type === 'Entity') return entityOutputs(store, c).lone(sdkValue, single.logicalentityname);
    // A lone EntityCollection left without a value answers no body (live cov5-operations 1797647698206
    // r5-custom-api-csdl-accept-xml.call.lone-collection: 204), nor does a lone Entity (live cov2-operations-defs
    // temp-custom-api-lone-entity-response) or a lone EntityReference (recorded 2026-12-22).
    return null;
  }
  return {
    '@odata.context': contextUrl(c.origin, c.version, `Microsoft.Dynamics.CRM.${row.uniquename}Response`),
    ...Object.fromEntries(
      structuralFirst(properties).flatMap((p) => [
        ...(fullMetadata(c) && LIST_TYPES[typeOf(p.type)]
          ? [[`${p.uniquename}@odata.type`, LIST_TYPES[typeOf(p.type)]]]
          : []),
        [p.uniquename, namedOutput(store, c, p, outputs[p.uniquename], sdkValues[p.uniquename])],
      ]),
    ),
  };
}

// An entity among the outputs of a background operation: its type and the columns it carries. One without an id has no key.
const backgroundRow = (store, value) => {
  const table = String(value['@odata.type'] ?? '').replace(/^#?(?:Microsoft\.Dynamics\.CRM\.)?/, '');
  const column = store.state.mappings[table]?.idColumn ?? `${table}id`;
  const columns = { ...value };
  delete columns['@odata.type'];
  if (columns[column] === INPUT_DEFAULTS.Guid) delete columns[column];
  return { ...(table ? rowTypeOf({ logical_name: table }) : {}), ...columns };
};
// A background operation keeps its outputs by name and in their own order, a lone one too. A reference is its type and key,
// whether or not the property declares the table (recorded 2026-12-23, two runs).
const backgroundOutputs = (store, c, properties, outputs) =>
  Object.fromEntries(
    properties.map((p) => {
      const type = typeOf(p.type);
      const value = outputs[p.uniquename] ?? null;
      if (type === 'EntityReference' && isReference(value))
        return [p.uniquename, { ...rowTypeOf(value), ...rowKeyOf(store, value) }];
      if (type === 'Entity' && isObject(value)) return [p.uniquename, backgroundRow(store, value)];
      return [p.uniquename, httpOutputValue(type, value, c.decimalScales)];
    }),
  );

// Runs the trusted handler as one store transaction in the change slot: a throw or a timeout rolls its writes back.
// The invocation lifetime fences late SDK/API continuations after completion or
// timeout. JavaScript cannot preempt arbitrary trusted code or external I/O.
function mainInvocationContext(execution, api, ctx) {
  return {
    ...ctx,
    api: execution.exposed(api),
    caller: cloneStateData(ctx.caller),
    ...(ctx.target ? { target: { ...ctx.target, row: cloneStateData(ctx.target.row) } } : {}),
  };
}
async function runHandler(api, handler, ctx, plugin, timeoutMs, contextOf) {
  api.store.ensureReadSnapshot();
  const depth = nextOperationDepth(api.store);
  const started = performance.now(),
    startedAt = new Date(stampMs(api.store, api.store.clock)).toISOString();
  let failure;
  const atomic = api.runAtomic ?? ((fn) => api.store.transact(fn));
  const bounded = () => {
    const execution = pluginExecutionLifetime(api.store, depth, contextOf ? () => contextOf(depth) : undefined);
    let timer;
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { timedOut: true })), timeoutMs);
    });
    return Promise.race([
      Promise.resolve().then(() =>
        execution.run(() =>
          Promise.resolve(handler(mainInvocationContext(execution, api, ctx))).then((value) =>
            execution.snapshot(value),
          ),
        ),
      ),
      limit,
    ]).finally(() => {
      execution.close();
      clearTimeout(timer);
    });
  };
  try {
    // Called inside an open transaction (a flow run's Dataverse action, a changeset): the handler joins it instead of
    // queueing a transaction behind its own caller. ponytail: a throw then leaves its partial writes to the caller's
    // rollback; a savepoint in DataStore would roll back just the handler.
    if (api.store.inTransaction?.()) return await bounded();
    return await api.change(() => atomic(bounded));
  } catch (error) {
    failure = error.code === 'LocalPluginDepth' ? error : pluginFailure(error, plugin, timeoutMs);
    throw failure;
  } finally {
    recordPluginTrace(api.store, {
      typeName: qualifiedTypeName(api.store, { typeName: plugin.type, assemblyId: plugin.assemblyId }),
      messageName: plugin.name,
      entity: ctx.target?.logicalName ?? 'none',
      depth,
      traces: plugin.traces,
      started,
      startedAt,
      error: failure,
      ...plugin.traceIds?.(),
    });
  }
}

// A custom API whose plugintypeid names a plug-in type with a pluginTypes handler runs that handler as its main operation.
// A customApis entry for the API wins. The plug-in's name for messages is the type's typename.
function typeRegistration(store, row, pluginTypes) {
  const typeId = row.plugintypeid?.id ?? row.plugintypeid;
  if (!typeId) return undefined;
  const type = store.tableRows('plugintype').find((item) => key(item.plugintypeid) === key(typeId));
  const handler = type && pluginTypes.get(type.typename);
  return handler ? { handler, pluginType: type.typename } : undefined;
}

// The assembly of the plug-in type a custom API names: the trace row's typename is assembly-qualified (qualifiedTypeName).
function typeAssemblyId(store, row) {
  const typeId = row.plugintypeid?.id ?? row.plugintypeid;
  const type = typeId ? store.tableRows('plugintype').find((item) => key(item.plugintypeid) === key(typeId)) : null;
  return type?.pluginassemblyid?.id ?? type?.pluginassemblyid ?? null;
}

// Without a descriptor, a plug-in type in an assembly with uploaded content runs those bytes, as a registered step does
// (plugin-uploaded.mjs, user decision C08).
function clrRegistration(store, row, options) {
  const id = key(row.customapiid).replace(/[{}]/g, '');
  const descriptor = options.pluginRuntimes?.get(id);
  const typeId = row.plugintypeid?.id ?? row.plugintypeid;
  const uploaded = !descriptor && typeId ? uploadedAssemblyOfType(store, typeId) : null;
  // uploadedAssemblies placeholder (catalogue or project): the main operation does not run uploaded bytes and answers
  // as a custom API without a plug-in type does, with its registered steps and no output values of its own.
  if (uploaded && options.uploadedAssemblies === 'placeholder') return { id, placeholder: true };
  if (!descriptor && !uploaded) return null;
  const type = store.tableRows('plugintype').find((entry) => key(entry.plugintypeid) === key(typeId));
  if (!uploaded && (!type || descriptor.typeName !== type.typename))
    return { id, reason: 'The trusted main-operation runtime does not match the exported plug-in type.' };
  const messageIds = new Set(
    store
      .tableRows('sdkmessage')
      .filter((entry) => entry.name === row.uniquename)
      .map((entry) => key(entry.sdkmessageid)),
  );
  const steps = store
    .tableRows('sdkmessageprocessingstep')
    .filter(
      (entry) =>
        Number(entry.stage) === 30 &&
        messageIds.has(key(entry.sdkmessageid?.id ?? entry.sdkmessageid)) &&
        key(entry.plugintypeid?.id ?? entry.plugintypeid ?? entry.eventhandler?.id ?? entry.eventhandler) ===
          key(typeId),
    );
  if (uploaded)
    return {
      id,
      type,
      uploaded: {
        id,
        uploadedAssemblyId: key(uploaded.pluginassemblyid),
        typeName: type.typename,
        assemblyName: uploaded.name,
      },
      // The platform creates the main operation's step; without that row the local step id derives from the API id.
      step:
        steps.length === 1
          ? steps[0]
          : {
              sdkmessageprocessingstepid: uuidV5(id, 'customapi:main-operation'),
              name: `CustomApi '${row.uniquename}' implementation`,
            },
    };
  const context = descriptor.context;
  const witnessed =
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(context?.mainOperationStepId ?? '') &&
    typeof context.mainOperationStepEvidence === 'string' &&
    context.mainOperationStepEvidence.trim() &&
    context.mainOperationStepEvidence.length <= 2048;
  let step = null;
  if (steps.length === 1) step = steps[0];
  else if (witnessed)
    step = {
      sdkmessageprocessingstepid: context.mainOperationStepId,
      name: `CustomApi '${row.uniquename}' implementation`,
    };
  return {
    id,
    descriptor,
    type,
    step,
    ...(!step
      ? {
          reason:
            'The original main-operation context requires its exported internal step or an evidence-qualified mainOperationStepId.',
        }
      : {}),
  };
}

function runHandlerSync(api, handler, ctx, plugin, contextOf) {
  api.store.ensureReadSnapshot();
  const depth = nextOperationDepth(api.store);
  const execution = pluginExecutionLifetime(api.store, depth, contextOf ? () => contextOf(depth) : undefined);
  const started = performance.now(),
    startedAt = new Date(stampMs(api.store, api.store.clock)).toISOString();
  let failure;
  try {
    const answer = execution.run(() => handler(mainInvocationContext(execution, api, ctx)));
    if (answer?.then) {
      Promise.resolve(answer).catch(() => {});
      throw new DataError(
        'A synchronous SDK custom API requires a synchronous main-operation handler.',
        501,
        'SdkAsyncPreOperationUnsupported',
      );
    }
    return execution.snapshot(answer);
  } catch (error) {
    failure = ['SdkAsyncPreOperationUnsupported', 'LocalPluginDepth'].includes(error.code)
      ? error
      : pluginFailure(error, plugin, 0);
    throw failure;
  } finally {
    execution.close();
    recordPluginTrace(api.store, {
      typeName: qualifiedTypeName(api.store, { typeName: plugin.type, assemblyId: plugin.assemblyId }),
      messageName: plugin.name,
      entity: ctx.target?.logicalName ?? 'none',
      depth,
      traces: plugin.traces,
      started,
      startedAt,
      error: failure,
      ...plugin.traceIds?.(),
    });
  }
}

function driveMessageSync(iterator) {
  let next = iterator.next();
  while (!next.done) {
    if (next.value?.then) {
      Promise.resolve(next.value).catch(() => {});
      next = iterator.throw(
        new DataError(
          'A synchronous SDK custom API encountered an asynchronous provider.',
          501,
          'SdkAsyncPreOperationUnsupported',
        ),
      );
    } else next = iterator.next(next.value);
  }
  return next.value;
}

async function driveMessageAsync(iterator) {
  let next = iterator.next();
  while (!next.done) {
    let answer;
    try {
      answer = await next.value;
    } catch (error) {
      next = iterator.throw(error);
      continue;
    }
    next = iterator.next(answer);
  }
  return next.value;
}

// One custom-api span per invocation (docs/design/tracing.md): the handler's trace lines are its events, and its writes nest
// under it; the inputs and outputs are captured only at level full.
function tracedInvocation(api, name, c, run) {
  const traces = api.store.traces;
  if (!traces?.enabled) return run(null);
  return traces.wrap(
    {
      kind: 'custom-api',
      name,
      module: 'customapi',
      operation: 'action',
      entity: c.target?.mapping?.logicalName ?? null,
      recordId: c.target?.id == null ? null : String(c.target.id),
    },
    run,
  );
}

function invoke(api, name, c, options) {
  return tracedInvocation(api, name, c, (span) => {
    const execute = () => driveMessageAsync(invokeSteps(api, name, c, options, false, span));
    if (api.store.inTransaction?.()) return execute();
    // The request's own atomic boundary: PreValidation still runs outside the transaction (native customApi,
    // customApiNested, webApiNamed: a top-level stage-10 context reports IsInTransaction false, 20/30/40 true).
    const atomic = api.runAtomic ?? ((fn) => api.store.transact(fn));
    return api.change(() => atomic(execute, { pluginVisible: false }));
  });
}

const lacksExecutePrivilege = (api, user, row) =>
  Boolean(row?.executeprivilegename) && !api.principals.privileges(user).has(row.executeprivilegename);

/** The privilege that a custom API asks of a user who lacks it, or null. */
export function missingExecutePrivilege(api, user, name) {
  const row = apiNamed(api.store, name);
  return lacksExecutePrivilege(api, user, row) ? row.executeprivilegename : null;
}

// What runs the main operation of a custom API: a pack handler, the handler of its plug-in type or its original plug-in.
function mainOperationOf(store, row, options, handlers, pluginTypes) {
  const registration = handlers.get(key(row.uniquename)) ?? typeRegistration(store, row, pluginTypes);
  const original = !registration && !fxIdOf(row) ? clrRegistration(store, row, options) : null;
  if (
    row.plugintypeid &&
    !registration &&
    !fxIdOf(row) &&
    !original?.descriptor &&
    !original?.uploaded &&
    !original?.placeholder
  )
    throw new DataError(
      `Custom API '${row.uniquename}' names an original main-operation plug-in with no trusted local implementation.`,
      501,
      'LocalPluginMainOperationUnavailable',
    );
  if (original?.descriptor && !original.step)
    throw new DataError(original.reason, 501, 'LocalPluginMainContextUnavailable');
  return { registration, original };
}

function resolveApiInvocation(api, name, c, options, handlers, pluginTypes) {
  const { store } = api;
  const row = apiNamed(store, name);
  if (!row) throw notFound(name);
  if (c.method !== (row.isfunction ? 'GET' : 'POST'))
    throw new DataError(`No HTTP resource was found that matches the request URI '${c.url}'.`, 404, 'NotFound', {
      innerCode: '',
      route: true,
    });
  if (lacksExecutePrivilege(api, c.user, row))
    throw api.principals.deniedError(c.user, row.executeprivilegename, row.boundentitylogicalname ?? row.uniquename);
  const inputs = checkParameters(store, row, c);
  const properties = propertiesOf(store, row);
  if (!properties.length && row.isfunction) throw notFound(name);
  const { registration, original } = mainOperationOf(store, row, options, handlers, pluginTypes);
  return { row, inputs, properties, registration, original };
}

function resolveBoundMessageTarget({ row, messageParameters, entity, c, store, identity, api, ctx }) {
  if (row.bindingtype !== 1) return;
  const reference = messageParameters.inputParameters.values.Target;
  if (reference?.$type !== 'EntityReference' || reference.logicalName !== entity || !GUID_RE.test(reference.id ?? ''))
    throw new DataError(
      'A bound custom API must retain a valid Target reference to its declared table.',
      400,
      'InvalidRequest',
      { innerCode: '0x80040203' },
    );
  if (sameId(reference.id, c.target?.id)) return;
  const mapping = store.resolveMapping(entity);
  const targetRow = store.get(entity, reference.id, identity, { skipPluginRead: true });
  if (!targetRow)
    throw new DataError(`${entity} With Id = ${reference.id} Does Not Exist`, 404, 'NotFound', {
      innerCode: '0x80040217',
    });
  if (c.backendPrincipal) authorizeGrant(store, c.backendPrincipal, entity, 'read', targetRow);
  else api.principals.authorize?.({ user: c.user, entity, operation: 'read', row: targetRow, mapping });
  c.target = { mapping, id: reference.id, row: targetRow };
  ctx.target = { logicalName: entity, id: reference.id, row: targetRow };
}

// The runtimes a map holds under other ids: the ones that stay in use while the runtime under `id` is released.
const runtimesExcept = (runtimes, id) => [...runtimes].filter(([key]) => key !== id).map(([, runtime]) => runtime);

function* resolveClrMainRuntime(store, api, options, original, synchronous) {
  let runtime = options.runtimes.get(original.id);
  if (original.uploaded)
    runtime = uploadedClrRuntime({
      store,
      item: original.uploaded,
      runtimes: options.runtimes,
      uploads: store.pluginPipeline?.clrUploads,
      diagnostic: api.diagnostic,
    });
  else if (runtime?.descriptor !== original.descriptor) {
    // Runtimes are prepared when the registration changes (prepareCustomApiRuntimes); a synchronous call cannot await one.
    if (synchronous) {
      const failure = options.preparationFailures?.get(original.id);
      throw new DataError(
        failure
          ? `The explicitly trusted custom API main-operation runtime could not be prepared: ${failure.message}`
          : 'The explicitly trusted custom API main-operation runtime is still being prepared for its registration change.',
        failure?.status ?? 501,
        failure?.code ?? 'LocalPluginClrUnavailable',
        failure ? { cause: failure.message } : undefined,
      );
    }
    const previous = runtime;
    runtime = yield (options.prepareRuntime ?? prepareClrRuntime)(original.descriptor);
    // The new runtime is live too: a shared preparer returns it on the replaced runtime's directory.
    // The request does not wait for the replaced directory's removal: the runtime map owns it (plugin-clr.mjs
    // settleClrReleases), and the map owner's close awaits it.
    if (previous)
      releaseClrRuntime(previous, {
        liveRuntimes: [runtime, ...runtimesExcept(options.runtimes, original.id)],
        diagnostic: api.diagnostic,
        owner: options.runtimes,
      });
    options.runtimes.set(original.id, runtime);
    options.mainRuntimeIds.add(original.id);
  }
  return runtime;
}

function* executeClrMainOperation({
  synchronous,
  runtime,
  store,
  step,
  entity,
  operation,
  record,
  frame,
  plugin,
  api,
  timeoutMs,
  depth,
  started,
  startedAt,
}) {
  let answer, failure;
  try {
    answer = yield executeClrPlugin(
      runtime,
      clrContext({ runtime, store, step, entity, operation, stage: 30, target: {}, record, frame, depth }),
      {
        store,
        assemblyId: plugin.assemblyId,
        awaitIo: !synchronous,
        diagnostic: (entry) => {
          if (entry.code === 'PLUGIN_CLR_TRACE') plugin.traces.push(String(entry.message));
          api.diagnostic?.(entry);
        },
      },
    );
  } catch (error) {
    const source = error.details?.sourceException;
    failure =
      source?.type?.startsWith('System.ServiceModel.FaultException') && error.details?.innerCode
        ? error
        : pluginFailure(
            {
              message: error.message,
              ...(source?.type === 'Microsoft.Xrm.Sdk.InvalidPluginExecutionException'
                ? { pluginFault: 'InvalidPluginExecutionException', errorCode: source.errorCode }
                : {}),
              ...(error.code === 'LocalPluginTimeout' ? { timedOut: true } : {}),
            },
            plugin,
            timeoutMs,
          );
    throw failure;
  } finally {
    // The main operation is constructed with null configuration (native), so the trace row carries none.
    recordPluginTrace(store, {
      typeName: qualifiedTypeName(store, { typeName: plugin.type, assemblyId: plugin.assemblyId }),
      stepId: step.id,
      messageName: plugin.name,
      entity,
      depth,
      traces: plugin.traces,
      started,
      startedAt,
      error: failure,
      ...plugin.traceIds(),
    });
  }
  return answer;
}

function* runCustomApiMainOperation({
  registration,
  synchronous,
  api,
  ctx,
  plugin,
  contextOf,
  timeoutMs,
  row,
  original,
  properties,
  c,
  originalOutputs,
  designer,
  portalCall,
}) {
  let mainOutputs = {};
  if (registration)
    mainOutputs =
      (synchronous
        ? runHandlerSync(api, registration.handler, ctx, plugin, contextOf)
        : yield runHandler(api, registration.handler, ctx, plugin, timeoutMs, contextOf)
      )?.outputs ?? {};
  else if (fxIdOf(row))
    mainOutputs = synchronous
      ? fxOutputsSync(api, row, ctx.inputs, properties, c, contextOf)
      : yield fxOutputs(api, row, ctx.inputs, properties, c, contextOf, timeoutMs);
  else if (original?.descriptor || original?.uploaded) mainOutputs = yield* originalOutputs();
  else if (designer)
    mainOutputs = yield* awaitPluginIo(
      designer.run({ inputs: ctx.inputs, user: c.user, caller: c.caller ?? c.user, portalCall }),
    );
  return mainOutputs;
}

function customApiHandlerKind(registration, row, original) {
  if (registration) return 'handler';
  if (fxIdOf(row)) return 'powerfx';
  if (original?.descriptor || original?.uploaded) return 'clr';
  return 'none';
}

function finalizeCustomApiResponse({
  store,
  row,
  properties,
  messageParameters,
  frame,
  record,
  entity,
  operation,
  identity,
  c,
  ctx,
  customApi,
  span,
}) {
  const outputs = pluginMessageValues(messageParameters.outputParameters, store);
  const sdkOutputs = {
    $type: 'ParameterCollection',
    values: {
      ...Object.fromEntries(properties.map((spec) => [spec.uniquename, null])),
      ...messageParameters.outputParameters.values,
    },
  };
  if (frame) {
    store.pluginFrames ??= new WeakMap();
    store.pluginFrames.set(record, frame);
  }
  store.recordCommittedEvent(entity, operation, record, [], {
    customApi,
    target: {},
    identity,
    messageEvent: true,
    bypassCustomAsync: c.bypassCustomAsync === true,
    bypassStepIds: c.bypassStepIds,
  });
  // The flow trigger "When an action is performed" is a business event of
  // the committed action: a committed event (operation 'action') that the flow-trigger commit stager (flow-triggers.mjs) turns
  // into a durable job, so an action inside a changeset that rolls back never starts a flow. Outside a transaction the event
  // commits in its own one, which saves nothing unless a job was staged.
  if (!row.isfunction)
    store.recordCommittedEvent('', 'action', {}, [], {
      message: row.uniquename,
      table: row.bindingtype ? row.boundentitylogicalname : null,
      inputs: ctx.inputs,
      outputs,
    });
  span?.output(() => ({ inputs: ctx.inputs, outputs }));
  // Assumed: an action with no response properties returns 204.
  const sdkValues = messageParameters.outputParameters.values;
  let body = null;
  let unwritable;
  try {
    if (properties.length) body = responseBody(store, c, row, properties, outputs, sdkValues);
  } catch (error) {
    if (!(error instanceof DataError)) throw error;
    unwritable = error;
  }
  const response = body ? { status: 200, body } : { status: 204 };
  Object.defineProperties(response, {
    sdkOutputs: { value: sdkOutputs },
    backgroundOutputs: { get: () => backgroundOutputs(store, c, properties, outputs) },
    // Whether the body holds a row below another output, which the Web API cannot write with full metadata.
    nestsRow: {
      value:
        properties.length > 1 &&
        properties.some((p) => isReference(outputs[p.uniquename]) || holdsRows(sdkValues[p.uniquename])),
    },
    // Why the Web API cannot write the outputs. The operation has run by then, and the SDK answers them.
    unwritable: { value: unwritable },
  });
  return response;
}

function portalCaller(store, c) {
  const parentContext = store.pluginParentContext ?? pluginInvocationSdkParent(store);
  const isPortalsClientCall = !parentContext && c.portalContactId != null;
  const portalsContactId =
    isPortalsClientCall && GUID_RE.test(c.portalContactId) ? c.portalContactId : INPUT_DEFAULTS.Guid;
  const portalCall = isPortalsClientCall ? { contactId: portalsContactId, callerUserId: c.user.systemuserid } : null;
  return { parentContext, isPortalsClientCall, portalsContactId, portalCall };
}

// A custom process action's designer steps are its native main operation (dataverse-workflows.mjs runs them). When one is
// outside the interpreted subset, none runs: the main operation is empty and the call reports why.
function designerSteps({ api, options, row, handler, properties, target, synchronous }) {
  if (handler || !row.hasSteps) return null;
  const steps = options.processActionSteps?.({
    workflowId: row.customapiid,
    specs: parametersOf(api.store, row),
    outputs: properties,
    target,
    synchronous,
  });
  if (steps?.run) return steps;
  const reason = steps?.unsupported ? ` ${steps.unsupported}` : '';
  api.diagnostic?.({
    code: 'CUSTOM_PROCESS_ACTION_STEPS_SKIPPED',
    severity: 'warning',
    message: `The designer steps of the custom process action ${row.uniquename} are not run; its plug-in steps are.${reason} Register a pack customApis handler of that name to model them.`,
  });
  return null;
}

function* invokeSteps(api, name, c, options, synchronous = false, span = null) {
  const { handlers, pluginTypes = new Map(), timeoutMs: limit } = options;
  const { store } = api;
  // The limit may be a function, read per call: the admin Environment settings change it while the simulator runs.
  const timeoutMs = typeof limit === 'function' ? limit() : limit;
  const prepared = preparedInvocations.get(c);
  preparedInvocations.delete(c);
  const { row, inputs, properties, registration, original } =
    prepared ?? resolveApiInvocation(api, name, c, options, handlers, pluginTypes);
  span?.set({
    isFunction: row.isfunction === true,
    bindingType: Number(row.bindingtype ?? 0),
    handler: customApiHandlerKind(registration, row, original),
  });
  // The plug-in's type (the custom API name when the pack names none) and the trace lines its handler writes; it runs as
  // the main operation (stage 30) at the main operation's depth (its fault identity, D-R3-19).
  const assemblyId = typeAssemblyId(store, row);
  const plugin = {
    name: row.uniquename,
    id: row.customapiid,
    type: registration?.pluginType ?? original?.type?.typename ?? row.uniquename,
    assemblyId,
    assembly: pluginAssemblyName(store, { assemblyId }),
    traces: [],
    stage: 30,
    depth: pluginExecutionDepth() + 1,
    // The request identity the main operation's context carries (read when its trace row is written).
    traceIds: () => ({ requestId: frame?.requestId, correlationId: frame?.correlationId }),
  };
  // Typed inputs, the bound target (entity or collection) and the caller. Without a pack handler the outputs are the defaults.
  const { parentContext, isPortalsClientCall, portalsContactId, portalCall } = portalCaller(store, c);
  const ctx = {
    name: row.uniquename,
    inputs,
    api,
    origin: c.origin,
    version: c.version,
    caller: c.caller,
    isPortalsClientCall,
    portalsContactId,
    target: c.target && { logicalName: c.target.mapping?.logicalName, id: c.target.id, row: c.target.row },
    trace: (text) => {
      plugin.traces.push(String(text));
      span?.event('trace', { message: String(text) });
    },
  };
  const entity = row.bindingtype ? row.boundentitylogicalname : 'none',
    operation = row.uniquename.toLowerCase(),
    customApi = {
      name: row.uniquename,
      bindingType: row.bindingtype ?? 0,
      allowedCustomProcessingStepType: row.allowedcustomprocessingsteptype ?? 0,
      isFunction: row.isfunction === true,
      parameters: parametersOf(store, row),
      properties,
    },
    record = c.target?.row ? cloneStateData(c.target.row) : {},
    identity = c.identity ?? { id: c.user?.systemuserid ?? null, admin: true },
    messageParameters = {
      inputParameters: pluginMessageParameters(store, customApi.parameters, inputs),
      outputParameters: { $type: 'ParameterCollection', values: {} },
    };
  if (row.bindingtype === 1 && c.target)
    messageParameters.inputParameters.values.Target = {
      $type: 'EntityReference',
      logicalName: entity,
      id: c.target.id,
      name: null,
      // A row addressed by its alternate key keeps it (recorded native webApiNamed).
      ...(c.target.keyAttributes ? { keyAttributes: structuredClone(c.target.keyAttributes) } : {}),
    };
  if (c.sdkFromSandbox) messageParameters.inputParameters.values.FromSandbox = true;
  Object.assign(messageParameters.inputParameters.values, structuredClone(c.systemParameters ?? {}));
  const inherited = store.pluginInTransaction;
  const requestTag = store.pluginSdkTag;
  if (requestTag !== undefined) messageParameters.inputParameters.values.tag = requestTag;
  const acceptLanguage = c.headers?.get?.('accept-language') ?? c.headers?.['accept-language'] ?? '';
  let frame = {
      requestTag,
      operationDepth: nextOperationDepth(store),
      suppliedRequestId: store.pluginRequestId,
      sharedVariables: {
        $type: 'ParameterCollection',
        values: {
          ...(store.pluginODataChangeset && !parentContext
            ? { IsODataTransaction: true, ODataChangesetRequestCount: store.pluginODataChangeset.requestCount }
            : {}),
          AcceptLang: String(acceptLanguage),
          IsAutoTransact: true,
          ...(requestTag === undefined ? {} : { tag: requestTag }),
        },
      },
    },
    mainFrame = false;
  plugin.depth = frame.operationDepth;
  const contextOf = (depth) => {
    frame ??= {};
    const executionUser = c.user?.systemuserid ?? identity.systemUserId ?? identity.id;
    const primary = entity === 'none' ? null : store.resolveMapping(entity).idColumn;
    frame.correlationId ??= parentContext?.values?.CorrelationId?.value ?? store.ids.uuid();
    initializePluginOperation(frame, store, parentContext, { requestId: c.requestId });
    return {
      $type: 'ExecutionContext',
      values: {
        MessageName: row.uniquename,
        PrimaryEntityName: entity,
        ...(entity === 'none' ? { SecondaryEntityName: 'none' } : {}),
        PrimaryEntityId: {
          $type: 'Guid',
          value: primary
            ? (record[primary] ?? '00000000-0000-0000-0000-000000000000')
            : '00000000-0000-0000-0000-000000000000',
        },
        Stage: 30,
        Mode: 0,
        Depth: depth,
        IsInTransaction: store.pluginInTransaction === true,
        IsolationMode: 2,
        UserId: { $type: 'Guid', value: executionUser },
        InitiatingUserId: parentContext?.values?.InitiatingUserId ?? { $type: 'Guid', value: executionUser },
        IsPortalsClientCall: isPortalsClientCall,
        PortalsContactId: { $type: 'Guid', value: portalsContactId },
        CorrelationId: { $type: 'Guid', value: frame.correlationId },
        OperationId: { $type: 'Guid', value: frame.operationId },
        RequestId: { $type: 'Guid', value: frame.requestId },
        OperationCreatedOn: structuredClone(frame.createdOnWire),
        InputParameters: messageParameters.inputParameters,
        OutputParameters: messageParameters.outputParameters,
        SharedVariables: frame.sharedVariables,
        ParentContext: parentContext,
        PreEntityImages: { $type: 'EntityImageCollection', values: {} },
        PostEntityImages: { $type: 'EntityImageCollection', values: {} },
        ...(store.state.dataverse?.organizationId
          ? { OrganizationId: { $type: 'Guid', value: store.state.dataverse.organizationId } }
          : {}),
      },
    };
  };
  const phase = function* (stage) {
    if (stage !== 10) store.pluginInTransaction = true;
    if (
      store.pluginPipeline &&
      store.pluginPipelineActive({
        entity,
        operation,
        bypassCustomPlugins: c.bypassCustomPlugins,
        bypassStepIds: c.bypassStepIds,
      })
    )
      frame = yield store.pluginPipeline({
        store,
        entity,
        operation,
        stage,
        record,
        identity,
        changedAttributes: [],
        bypassStepIds: c.bypassStepIds,
        bypassCustomPlugins: c.bypassCustomPlugins === true,
        customApi,
        inheritedPortalCall: portalCall,
        messageParameters,
        ...((stage === 10 && frame) || (mainFrame && stage === 40) ? { initialFrame: frame } : {}),
        awaitIo: !synchronous,
      });
  };
  try {
    yield* phase(10);
    yield* phase(20);
    const current = pluginMessageValues(messageParameters.inputParameters, store);
    ctx.inputs = Object.fromEntries(customApi.parameters.map((spec) => [spec.uniquename, current[spec.uniquename]]));
    resolveBoundMessageTarget({ row, messageParameters, entity, c, store, identity, api, ctx });
    const originalOutputs = function* () {
      const runtime = yield* resolveClrMainRuntime(store, api, options, original, synchronous);
      frame ??= {};
      frame.customApi = customApi;
      // Stage 30 can be the only registered plug-in. No earlier step need have initialized these fields.
      if (portalCall) {
        frame.portalRequest = true;
        frame.portalContactId = portalsContactId;
      }
      // The main operation reports its request's caller facts, such as the user agent (native customApi stage 30).
      frame.callerIdentity ??= identity;
      frame.inputParameters = messageParameters.inputParameters;
      frame.outputParameters = messageParameters.outputParameters;
      const assemblyId = original.type.pluginassemblyid?.id ?? original.type.pluginassemblyid;
      const assembly = store
        .tableRows('pluginassembly')
        .find((entry) => key(entry.pluginassemblyid) === key(assemblyId));
      const step = {
        id: original.step.sdkmessageprocessingstepid,
        name: original.step.name ?? `CustomApi '${row.uniquename}' implementation`,
        typeName: original.type.typename,
        assemblyName: assembly?.name,
        contract: { mode: 0 },
        images: [],
      };
      const depth = nextOperationDepth(store),
        started = performance.now(),
        startedAt = new Date(stampMs(store, store.clock)).toISOString();
      const answer = yield* executeClrMainOperation({
        synchronous,
        runtime,
        store,
        step,
        entity,
        operation,
        record,
        frame,
        plugin,
        api,
        timeoutMs,
        depth,
        started,
        startedAt,
      });
      frame.inputParameters = messageParameters.inputParameters = answer.inputParameters;
      frame.outputParameters = messageParameters.outputParameters = answer.outputParameters;
      frame.sharedVariables = canonicalTagVariables(answer.sharedVariables, frame.requestTag);
      mainFrame = true;
      return pluginMessageValues(answer.outputParameters, store);
    };
    const mainOutputs = yield* runCustomApiMainOperation({
      registration,
      synchronous,
      api,
      ctx,
      plugin,
      contextOf,
      timeoutMs,
      row,
      properties,
      c,
      original,
      originalOutputs,
      designer: designerSteps({
        api,
        options,
        row,
        handler: registration,
        properties,
        target: ctx.target ?? null,
        synchronous,
      }),
      portalCall,
    });
    // Native MainOperation and synchronous PostOperation contain only authored
    // outputs. Missing declared properties are materialized by the response
    // boundary after all synchronous handlers, never inside the pipeline.
    if (!mainFrame)
      messageParameters.outputParameters = {
        $type: 'ParameterCollection',
        values: {
          ...messageParameters.outputParameters.values,
          ...pluginMessageParameters(store, properties, mainOutputs).values,
        },
      };
    yield* phase(40);
    return finalizeCustomApiResponse({
      store,
      row,
      properties,
      messageParameters,
      frame,
      record,
      entity,
      operation,
      identity,
      c,
      ctx,
      customApi,
      span,
    });
  } catch (error) {
    store.markPluginTransactionFailure?.(error);
    throw error;
  } finally {
    store.pluginInTransaction = inherited;
  }
}

// The export key rule of the names $metadata carries: a unique name, and a logical name when the row has one.
const EXPORT_KEY = /^[a-z][a-z0-9_.{}!]*$/i;
const hasExportKeys = (row, logical = null) =>
  EXPORT_KEY.test(row.uniquename ?? '') && (logical === null || !row[logical] || EXPORT_KEY.test(row[logical]));

// The facets the service writes on a parameter or return type: Nullable="false" when it must have a value, Unicode on
// strings and Scale on decimals, in that order (live cov5-operations 1797647698206 r5-custom-api-csdl-accept-xml).
function typeFacets(edm, { required = false } = {}) {
  let facets = required ? ' Nullable="false"' : '';
  if (edm === 'Edm.String' || edm === 'Collection(Edm.String)') facets += ' Unicode="false"';
  else if (edm === 'Edm.Decimal') facets += ' Scale="Variable"';
  return `Type="${xmlEscapeAttribute(edm)}"${facets}`;
}
const OPTIONAL_PARAMETER = '<Annotation Term="Org.OData.Core.V1.OptionalParameter" />';
// A function's optional parameter carries the OptionalParameter annotation; an action's does not.
function parameterCsdl(row, p) {
  const head = `<Parameter Name="${xmlEscapeAttribute(p.uniquename)}" ${typeFacets(edmOf(p), { required: !p.isoptional })}`;
  return row.isfunction && p.isoptional ? `${head}>${OPTIONAL_PARAMETER}</Parameter>` : `${head} />`;
}
// Entity and EntityReference properties are navigation properties that always have a value; an EntityCollection is one too.
function responsePropertyCsdl(p) {
  const type = typeOf(p.type);
  const name = xmlEscapeAttribute(p.uniquename);
  const edm = xmlEscapeAttribute(edmOf(p));
  if (type === 'EntityCollection') return `<NavigationProperty Name="${name}" Type="${edm}" />`;
  if (ENTITY_TYPES.has(type)) return `<NavigationProperty Name="${name}" Type="${edm}" Nullable="false" />`;
  return `<Property Name="${name}" Type="${edm}" />`;
}

// CSDL for one API and its container import; '' when it is left out (private, or a function with no response, which is
// invalid CSDL). Private APIs are left out (live cov5-operations 1797647698206: neither private API is in the document). A
// stored row whose names are not export keys (imported state) is left out, and so is each parameter or property like that.
// Every name written is XML-escaped.
function csdlOf(store, name) {
  const row = apiNamed(store, name);
  if (!row || row.isprivate || !hasExportKeys(row, 'boundentitylogicalname')) return '';
  const properties = propertiesOf(store, row).filter((p) => hasExportKeys(p, 'logicalentityname'));
  if (row.isfunction && !properties.length) return '';
  const single = properties.length === 1 && SINGLE.has(typeOf(properties[0].type)) ? properties[0] : null;
  const complex = properties.length > 0 && !single;
  let returns = null;
  if (single) returns = edmOf(single);
  else if (complex) returns = `mscrm.${row.uniquename}Response`;
  const L = xmlEscapeAttribute(row.boundentitylogicalname);
  let bound = '';
  if (row.bindingtype === 1) bound = `<Parameter Name="entity" Type="mscrm.${L}" Nullable="false" />`;
  else if (row.bindingtype === 2)
    bound = `<Parameter Name="entityset" Type="Collection(mscrm.${L})" Nullable="false" />`;
  const params = parametersOf(store, row)
    .filter((p) => hasExportKeys(p, 'logicalentityname'))
    .map((p) => parameterCsdl(row, p))
    .join('');
  const complexType = complex
    ? `<ComplexType Name="${xmlEscapeAttribute(row.uniquename)}Response">${properties.map(responsePropertyCsdl).join('')}</ComplexType>`
    : '';
  const element = row.isfunction ? 'Function' : 'Action';
  const unique = xmlEscapeAttribute(row.uniquename);
  const attr = row.bindingtype ? ' IsBound="true"' : '';
  const returnType = returns ? `<ReturnType ${typeFacets(returns, { required: true })} />` : '';
  // An unbound API is imported under the full namespace, a function without IncludeInServiceDocument.
  const imported = row.bindingtype
    ? ''
    : `<${element}Import Name="${unique}" ${element}="Microsoft.Dynamics.CRM.${unique}" />`;
  return `${complexType}<${element} Name="${unique}"${attr}>${bound}${params}${returnType}</${element}>${imported}`;
}

// The fxexpression row a custom API names (customapi.fxexpressionid), or null.
const fxIdOf = (row) => row?.fxexpressionid?.id ?? row?.fxexpressionid ?? null;
const fxExpressionOf = (store, id) => store.tableRows('fxexpression').find((r) => sameId(r.fxexpressionid, id)) ?? null;
const evaluatorMissing = (what) =>
  new DataError(
    `${what} is a Power Fx expression and the Power Fx engine is disabled; enable it or register a pack powerFx adapter.`,
    501,
    'PowerFxEvaluatorMissing',
  );
// An evaluator answers: the core engine or a pack adapter (canvas-power-fx.mjs available); only the disabled engine does not.
const fxAvailable = (powerFx) => Boolean(powerFx && (powerFx.available ?? powerFx.registered));
const fxSynchronous = (powerFx) =>
  powerFx.describe?.().operations?.some((item) => item.name === 'evaluateSync' && item.level === 'behaviour') === true;
// A Power Fx error value (Error(), division by zero...) answers the plug-in fault envelope with its message. A refused
// data-source write (a privilege or validation refusal behind the error value) answers that refusal itself: power-fx.mjs
// runtimeError returns the data source's DataError, the same envelope the Web API gives.
// Assumed: native answers a Function's or plug-in's Power Fx error as an InvalidPluginExecutionException (0x80040265).
const fxFailure = (error, plugin) =>
  error?.code === 'PowerFxError'
    ? pluginFailure({ pluginFault: 'InvalidPluginExecutionException', message: error.message }, plugin, TIMEOUT_MS)
    : error;

// The public caller description is informational. Authorization keeps using
// dataverseHost's original caller closure, while its principal and bound-row
// views must not alias a committed graph captured before an isolated operation.
function copyCallerInformation(value, caller, execution, seen) {
  if (typeof value === 'function') return execution.exposed(value);
  if (!value || typeof value !== 'object') return value;
  if (value === caller.api) return execution.exposed(value);
  if (seen.has(value)) return seen.get(value);
  if (value instanceof URL) return new URL(value);
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return cloneStateData(value);
  return copyCallerObject(value, prototype, caller, execution, seen);
}

function copyCallerObject(value, prototype, caller, execution, seen) {
  const copy = Array.isArray(value) ? new Array(value.length) : Object.create(prototype);
  seen.set(value, copy);
  for (const key of Reflect.ownKeys(value)) {
    if (Array.isArray(value) && key === 'length') continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    copyCallerDescriptor(descriptor, value, caller, execution, seen);
    Object.defineProperty(copy, key, descriptor);
  }
  return copy;
}

function copyCallerDescriptor(descriptor, value, caller, execution, seen) {
  if (Object.hasOwn(descriptor, 'value')) {
    descriptor.value =
      typeof descriptor.value === 'function'
        ? execution.exposed(descriptor.value.bind(value))
        : copyCallerInformation(descriptor.value, caller, execution, seen);
  } else {
    if (descriptor.get) descriptor.get = execution.exposed(descriptor.get.bind(value));
    if (descriptor.set) descriptor.set = execution.exposed(descriptor.set.bind(value));
  }
}

function exposeFxCaller(execution, host, { scopedPrincipal = false } = {}) {
  const caller = host.caller;
  if (!caller) return;
  host.caller = copyCallerInformation(caller, caller, execution, new WeakMap());
  // Automated record-hook adapters already expose principal rows as scoped
  // handles, unlike a custom API's passive caller information.
  if (scopedPrincipal)
    for (const key of ['user', 'caller']) if (host.caller[key]) host.caller[key] = execution.exposed(host.caller[key]);
  // Bound Fx rows retain their existing scoped-handle contract, but the
  // guarded row itself must first be detached from the request's graph.
  if (host.caller.target?.row) host.caller.target.row = execution.exposed(host.caller.target.row);
}

// A Function's outputs: the expression evaluated with the typed inputs, its { value } record mapped onto the response
// properties. The function reads and writes tables (Collect,
// Patch, Filter, LookUp) as the caller, in the transaction context: a synchronous evaluation runs as one atomic unit
// (api.runAtomic), so an error value after a write leaves no row behind. An entity-bound function's target is ThisRecord.
function fxInvocation(api, row, inputs, c, contextOf, synchronous = false) {
  const powerFx = api.providers?.powerFx;
  if (!fxAvailable(powerFx)) throw evaluatorMissing(`Custom API '${row.uniquename}'`);
  if (synchronous && !fxSynchronous(powerFx))
    throw new DataError(
      'A synchronous SDK custom API requires a synchronous Power Fx evaluator.',
      501,
      'SdkAsyncPreOperationUnsupported',
    );
  const expression = fxExpressionOf(api.store, fxIdOf(row));
  if (!expression?.expression)
    throw new DataError(
      `The fxexpression of custom API '${row.uniquename}' does not exist or has no expression.`,
      404,
      'PowerFxExpressionMissing',
    );
  const plugin = { name: row.uniquename, id: row.customapiid, type: row.uniquename, traces: [] };
  const depth = nextOperationDepth(api.store),
    execution = pluginExecutionLifetime(api.store, depth, contextOf ? () => contextOf(depth) : undefined);
  const host = {
    ...dataverseHost(api, { c, assertActive: execution.assertActive }),
    trace: (text) => plugin.traces.push(String(text)),
  };
  exposeFxCaller(execution, host);
  if (c.target?.row && c.target.mapping) host.scope = host.record(c.target.mapping.logicalName, c.target.row);
  const options = { values: { ...inputs }, principal: c.user?.systemuserid ?? null, host };
  return { powerFx, expression, plugin, options, execution };
}
async function fxOutputs(api, row, inputs, properties, c, contextOf, timeoutMs) {
  const { powerFx, expression, plugin, options, execution } = fxInvocation(api, row, inputs, c, contextOf);
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { timedOut: true })), timeoutMs);
  });
  let value;
  try {
    ({ value } = await Promise.race([
      execution.run(() =>
        fxSynchronous(powerFx)
          ? (api.runAtomic ?? ((fn) => fn()))(() => powerFx.evaluateSync(expression.expression, options))
          : powerFx.evaluate(expression.expression, options),
      ),
      limit,
    ]));
  } catch (error) {
    throw error?.timedOut ? pluginFailure(error, plugin, timeoutMs) : fxFailure(error, plugin);
  } finally {
    clearTimeout(timer);
    execution.close();
  }
  if (isObject(value)) return value;
  // Assumed: a scalar result fills a lone response property.
  return properties.length === 1 ? { [properties[0].uniquename]: value } : {};
}

function fxOutputsSync(api, row, inputs, properties, c, contextOf) {
  const { powerFx, expression, plugin, options, execution } = fxInvocation(api, row, inputs, c, contextOf, true);
  try {
    const result = execution.run(() => powerFx.evaluateSync(expression.expression, options));
    if (result?.then) {
      Promise.resolve(result).catch(() => {});
      throw new DataError(
        'The synchronous Power Fx provider returned a promise.',
        501,
        'SdkAsyncPreOperationUnsupported',
      );
    }
    if (isObject(result.value)) return result.value;
    if (properties.length === 1) return { [properties[0].uniquename]: result.value };
    return {};
  } catch (error) {
    throw fxFailure(error, plugin);
  } finally {
    execution.close();
  }
}

// The plug-in runs as the calling user, so its changes to the target pass the caller's column security; a secured column
// the caller may not write fails the write with the column-security refusal.
// Assumed: the expression runs through the caller's organization service, so column security applies to the target changes.
function assertColumnWrites(api, c, mapping, operation, existing, columns) {
  const fls = api.fieldSecurity;
  const user = c.user ?? (c.userId != null ? api.principals.byId?.(c.userId) : null);
  if (!fls?.canWrite || !user) return;
  const recordId = existing?.[mapping.idColumn];
  for (const column of columns) {
    if (fls.canWrite(user, mapping.logicalName, column, operation, recordId)) continue;
    throw denied(operation, user, column, mapping.logicalName);
  }
}

// Automated low-code plug-ins: active fxexpression rows with a message and a table, not the expression of a custom API.
const AUTOMATED = new Set(['create', 'update', 'delete']);
function fxLogic(store, row) {
  return {
    ...row,
    id: row.sdkmessageprocessingstepid,
    bypassOwnership:
      projectOwnership(store.observed?.businessLogicOwnership, key(row.fxexpressionid)) ?? row.bypassOwnership,
  };
}
function automatedOf(store) {
  const functions = new Set(
    store
      .tableRows('customapi')
      .map((row) => key(fxIdOf(row)).replace(/[{}]/g, ''))
      .filter(Boolean),
  );
  return store
    .tableRows('fxexpression')
    .filter(
      (row) =>
        AUTOMATED.has(key(row.messagename)) &&
        row.entitylogicalname &&
        Number(row.statecode ?? 0) === 0 &&
        !functions.has(key(row.fxexpressionid).replace(/[{}]/g, '')),
    );
}

// beforeWrite: each automated plug-in of this table and message, in uniquename order. Synchronous (no promise) when the
// table has none, when no evaluator is registered (the write is refused) and when the adapter evaluates synchronously
// (evaluateSync at behaviour), so a synchronous SDK write runs the plug-ins inline; only an async-only adapter answers a
// promise, which a synchronous SDK write refuses (dataverse-records.mjs drive: SdkAsyncPreOperationUnsupported).
function runAutomated(api, reported, c, mapping, { operation, data, existing }) {
  let message = operation;
  if (operation === 'upsert') message = existing ? 'update' : 'create';
  if (!AUTOMATED.has(message) || !api.store.tableRows('fxexpression', { readOnly: true }).length) return undefined;
  const steps = automatedOf(api.store)
    .filter((row) => key(row.messagename) === message && key(row.entitylogicalname) === key(mapping.logicalName))
    .filter((row) => !pluginStepBypassed(fxLogic(api.store, row), c, api.diagnostic))
    .sort((a, b) => String(a.uniquename ?? a.name).localeCompare(String(b.uniquename ?? b.name)));
  if (!steps.length) return undefined;
  const powerFx = api.providers?.powerFx;
  if (!fxAvailable(powerFx)) {
    // The write would store a row the plug-in changes natively: refused, never stored unchanged.
    const name = steps[0].uniquename ?? steps[0].name ?? steps[0].fxexpressionid;
    if (!reported.has(key(name))) {
      reported.add(key(name));
      api.diagnostic?.({
        code: 'POWERFX_AUTOMATED_NOT_EVALUATED',
        severity: 'warning',
        table: mapping.logicalName,
        operation: message,
        expression: name,
        message: `Automated low-code plug-in '${name}' (${message} of ${mapping.logicalName}) was not evaluated: the Power Fx engine is disabled; the write answers 501 PowerFxEvaluatorMissing.`,
      });
    }
    throw evaluatorMissing(`Automated low-code plug-in '${name}'`);
  }
  const principal = c.user?.systemuserid ?? null;
  // ThisRecord is the row as written; Set on its columns changes the target (columns act as global variables), an Error()
  // refuses the write with its message. A pack adapter's { value } record also changes
  // the target columns (the adapter contract).
  const run = (step, evaluated) => {
    const execution = pluginExecutionLifetime(api.store, pluginInvocationDepth(api.store), undefined, {
      recordHook: true,
    });
    const host = dataverseHost(api, { c, assertActive: execution.assertActive });
    exposeFxCaller(execution, host, { scopedPrincipal: true });
    const plugin = {
      name: step.uniquename ?? step.name,
      id: step.fxexpressionid,
      type: step.uniquename ?? step.name,
      traces: [],
    };
    // Every column of the target is in ThisRecord (blank when unset), so Set reaches a column the payload does not name.
    const blank = Object.fromEntries(host.columns(mapping.logicalName).map((column) => [column, null]));
    const before = cloneStateData({ ...blank, ...existing, ...data });
    const scope = host.record(mapping.logicalName, before);
    const options = {
      values: { ThisRecord: before },
      principal,
      host: { ...host, scope, trace: (text) => plugin.traces.push(String(text)) },
    };
    const finish = (result) => {
      if (message === 'delete' || !data) return;
      const changes = changedColumns(host, mapping.logicalName, host.record(mapping.logicalName, before), scope);
      assertColumnWrites(api, c, mapping, message, existing, Object.keys(changes));
      Object.assign(data, changes);
      if (powerFx.registered && isObject(result.value)) Object.assign(data, execution.snapshot(result.value));
    };
    const complete = (answer) => {
      try {
        return execution.run(() => {
          execution.assertActive();
          return finish(answer);
        });
      } finally {
        execution.close();
      }
    };
    try {
      const result = execution.run(() => evaluated(step.expression, options));
      if (typeof result?.then !== 'function') return complete(result);
      return result.then(complete, (error) => {
        execution.close('refused');
        throw fxFailure(error, plugin);
      });
    } catch (error) {
      execution.close('refused');
      throw fxFailure(error, plugin);
    }
  };
  if (fxSynchronous(powerFx)) {
    for (const step of steps) run(step, (text, options) => powerFx.evaluateSync(text, options));
    return undefined;
  }
  return (async () => {
    for (const step of steps) await run(step, (text, options) => powerFx.evaluate(text, options));
  })();
}

/**
 * Capability record of the Power Fx-backed operations this store holds: one operation per Function (custom API with an
 * fxexpressionid) and per automated low-code plug-in, at behaviour when an evaluator answers (the core engine or a pack
 * adapter), else (the engine disabled) contract.
 */
export function describeCustomApis(api) {
  const store = api?.store;
  const registered = fxAvailable(api?.providers?.powerFx);
  const level = registered ? 'behaviour' : 'contract';
  const functions = store
    ? store
        .tableRows('customapi')
        .filter((row) => fxIdOf(row))
        .map((row) => ({ name: `function:${row.uniquename}`, level }))
    : [];
  const automated = store
    ? automatedOf(store).map((row) => ({
        name: `automated:${row.uniquename ?? row.name}`,
        level,
        bypassOwnership: pluginBypassOwnership(fxLogic(store, row)),
      }))
    : [];
  const configured = store && executionConfigurations.get(store);
  const messages = store
    ? store
        .tableRows('customapi')
        .filter((row) => !fxIdOf(row))
        .map((row) => {
          const runtime = configured && clrRegistration(store, row, configured);
          const available =
            !row.plugintypeid ||
            Boolean(
              configured?.handlers.get(key(row.uniquename)) ??
              typeRegistration(store, row, configured?.pluginTypes ?? new Map()),
            ) ||
            Boolean(runtime?.uploaded) ||
            Boolean(
              runtime?.descriptor &&
              runtime.step &&
              configured.runtimes.get(runtime.id)?.descriptor === runtime.descriptor,
            );
          return {
            name: `customapi:${row.uniquename}`,
            level: available ? 'behaviour' : 'contract',
            ...(available
              ? {}
              : {
                  reason:
                    runtime?.reason ??
                    (runtime?.descriptor
                      ? 'The explicitly trusted original main-operation runtime awaits local verification.'
                      : 'The exported main-operation plug-in has no trusted local implementation.'),
                }),
            extensionSteps: Number(row.allowedcustomprocessingsteptype ?? 0),
          };
        })
    : [];
  return {
    name: 'dataverse-customapi',
    version: 1,
    kind: 'dataverse-extension',
    level:
      messages.some((entry) => entry.level !== 'behaviour') || (!registered && functions.length + automated.length)
        ? 'contract'
        : 'behaviour',
    operations: [{ name: 'customApi', level: 'behaviour' }, ...messages, ...functions, ...automated],
    requires: ['provider:powerFx'],
    principal: 'caller',
    stateOwner: 'store',
    lifecycle: 'per-request',
    seams: {
      bypassOwnership: automated.map(({ name, bypassOwnership: { kind, qualification, reason } }) => ({
        name,
        kind,
        qualification,
        ...(reason ? { reason } : {}),
      })),
    },
  };
}

/**
 * Preflight provider rows (capability-report.mjs buildPreflightReport providers): none while an evaluator answers (the core
 * engine or a pack adapter); with the engine disabled, power-fx:evaluator missing once per Power Fx-backed operation.
 */
export function powerFxRequirements(store, powerFx) {
  const configured = executionConfigurations.get(store);
  const missing = store.tableRows('customapi').flatMap((row) => {
    if (
      !row.plugintypeid ||
      fxIdOf(row) ||
      configured?.handlers.get(key(row.uniquename)) ||
      typeRegistration(store, row, configured?.pluginTypes ?? new Map())
    )
      return [];
    const runtime = clrRegistration(store, row, configured ?? {});
    if (runtime?.uploaded) return [];
    if (runtime?.step && runtime.descriptor && configured?.runtimes.get(runtime.id)?.descriptor === runtime.descriptor)
      return [];
    return [
      {
        id: `custom-api:main:${row.uniquename}`,
        reachable: false,
        message:
          runtime?.reason ??
          `Custom API '${row.uniquename}' requires a verified trusted local implementation of its exported main-operation plug-in.`,
      },
    ];
  });
  if (fxAvailable(powerFx)) return missing;
  const of = (what) => ({
    id: 'power-fx:evaluator',
    reachable: false,
    message: `Required by ${what}; the Power Fx engine is disabled.`,
  });
  return [
    ...missing,
    ...store
      .tableRows('customapi')
      .filter((row) => fxIdOf(row))
      .map((row) => of(`Function (custom API) ${row.uniquename}`)),
    ...automatedOf(store).map((row) => of(`automated low-code plug-in ${row.uniquename ?? row.name}`)),
  ];
}

function isConfiguredApiRuntime(row, options, store) {
  return options.handlers.has(key(row.uniquename)) || typeRegistration(store, row, options.pluginTypes) || fxIdOf(row);
}

function isCurrentMainRuntime(options, original, refresh) {
  return !refresh && options.runtimes.get(original.id)?.descriptor === original.descriptor;
}

function activeMainRuntimes(api, options) {
  const active = new Map();
  for (const row of api.store.tableRows('customapi')) {
    if (isConfiguredApiRuntime(row, options, api.store)) continue;
    const original = clrRegistration(api.store, row, options);
    if (original?.descriptor && original.step) active.set(original.id, { ...original, name: row.uniquename });
  }
  return active;
}

function operationOf(api, row, options) {
  const name = row.uniquename;
  return {
    name,
    kind: row.isfunction ? 'function' : 'action',
    binding: BINDINGS[row.bindingtype],
    entity: row.bindingtype ? row.boundentitylogicalname : undefined,
    // A bound function, like a bound action, runs with the reference of a row that does not exist (live cov3-operations-defs
    // 1797639826792 r3-temp-custom-api-bound-function-on-probe.missing-row: 200, Reply null).
    acceptsTargetReference: row.bindingtype === 1,
    handle: (c) => {
      api.store.noteOutsideEffect?.({ projectCode: true });
      return invoke(api, name, c, options);
    },
    // Resolves and validates the request (name, method, privilege, parameters) before it is queued in the background, so
    // a refused request is refused at once with no background operation (live cov11-cross 1797705353232
    // cross.respond-async-invalid-parameters: each invalid body answers as its twin without Prefer: respond-async).
    prepare: (c) => {
      preparedInvocations.set(
        c,
        resolveApiInvocation(api, name, c, options, options.handlers, options.pluginTypes ?? new Map()),
      );
    },
    // A getter, so the CSDL follows response properties and parameters added after registration.
    get csdl() {
      return csdlOf(api.store, name);
    },
  };
}

/**
 * The message entry for callers outside the Web API (the flow Dataverse connector's PerformBoundAction and
 * PerformUnboundAction): store.recordPipeline.executeMessageInternal({ principal, name, target: { entity, id } | null,
 * parameters }) -> { statusCode, body }. Runs the registered operation (a custom API, a Function, a built-in or pack
 * message) exactly as its Web API route: an action takes parameters as its body, a function (when no action has the name)
 * as its parameters. principal is a local backend profile: with explicit grants it needs an execute grant naming the message
 * ({ message, operations: ['execute'] }, else 403 LocalBackendPermissionDenied) and a bound call its read grant on the
 * target row; for a profile of a Dataverse user (dataverseSecurity) that user's security roles decide both. The operation
 * then runs as the profile's systemuser (never SYSTEM: a profile whose userId has no systemuser
 * answers 403 LocalBackendIdentityRequired), so execute privileges and the
 * writes inside it follow that user. The body drops its @odata.context. Unknown names answer 404 0x80060888.
 */
function resolveInternalMessageTarget(store, principal, target) {
  let binding = 'unbound',
    entity,
    row = null,
    mapping = null;
  if (target) {
    mapping = store.resolveMapping(target.entity);
    entity = mapping.logicalName;
    if (target.id == null) binding = 'collection';
    else {
      binding = 'entity';
      row = store.tableRows(entity).find((item) => sameId(item[mapping.idColumn], target.id)) ?? null;
      if (!row) throw new DataError(`${entity} With Id = ${target.id} Does Not Exist`, 404, 'NotFound');
      authorizeGrant(store, principal, entity, 'read', row);
    }
  }
  return { binding, entity, row, mapping };
}

// A pack handler without a definition looks like a broken one, so the refusal says what is missing.
function unknownMessage(store, message) {
  const error = notFound(message);
  if (executionConfigurations.get(store)?.handlers.has(key(message)))
    error.message += ` A data pack has a customApis handler of that name, but neither a Solution nor a customapi row defines the custom API.`;
  return error;
}

// The registered operation of a message: an action, else a function of the name.
const registeredMessage = ({ registry }, { name, binding, entity }) =>
  registry.find({ name, kind: 'action', binding, entity }) ??
  registry.find({ name, kind: 'function', binding, entity });

/**
 * The error of a message that nothing handles, as its run fails with it, or null: no operation has the name (404), or the
 * custom API has no local implementation (501). `entity` is the table of a bound action.
 */
export function unhandledMessage(api, { name, entity }) {
  const { store } = api;
  if (!registeredMessage(api, { name, binding: entity ? 'entity' : 'unbound', entity }))
    return unknownMessage(store, name);
  const row = apiNamed(store, name);
  const options = executionConfigurations.get(store);
  if (!row || !options) return null;
  try {
    mainOperationOf(store, row, options, options.handlers, options.pluginTypes);
    return null;
  } catch (error) {
    if (error instanceof DataError) return error;
    throw error;
  }
}

function internalMessageContext(api, { principal, name, target = null, parameters = {} } = {}) {
  validateServiceProfile(principal);
  authorizeMessage(principal, name);
  // The registry holds bare names.
  const message = messageName(name);
  const { store } = api;
  const { binding, entity, row, mapping } = resolveInternalMessageTarget(store, principal, target);
  const op = registeredMessage(api, { name: message, binding, entity });
  if (!op) throw unknownMessage(store, message);
  const user = api.principals?.byId?.(principal.userId) ?? null;
  if (!user)
    throw new DataError(
      'The flow profile names no systemuser; bound and unbound actions run as that user, never as SYSTEM.',
      403,
      'LocalBackendIdentityRequired',
    );
  const action = op.kind === 'action',
    origin = 'http://localhost';
  const url = new URL(`${origin}/api/data/v9.2/${message}`);
  let bindingTarget;
  if (binding === 'entity') bindingTarget = { mapping, id: row[mapping.idColumn], row };
  else if (binding === 'collection') bindingTarget = { mapping };
  const context = {
    method: action ? 'POST' : 'GET',
    url,
    origin,
    version: 'v9.2',
    prefer: {},
    headers: {},
    body: action ? { ...parameters } : undefined,
    params: action ? {} : { ...parameters },
    user,
    caller: null,
    identity: { id: principal.userId, admin: true },
    requestId: null,
    api,
    backendPrincipal: principal,
    target: bindingTarget,
  };
  // The message is one span named by it (D-R3-8, as a Web API message call): the bound record, the systemuser it runs as
  // (the actor stays the caller's, a flow for a flow action), the parameters and the answer at level full. A custom API's own
  // span and the writes it makes nest under it.
  const span = {
    kind: action ? 'action' : 'function',
    name: entity ? `${message} ${entity}` : message,
    module: 'dataverse',
    operation: message,
    entity: entity ?? null,
    recordId: row ? String(row[mapping.idColumn]) : null,
    attributes: { message, binding, caller: 'internal', systemUserId: user.systemuserid ?? null },
    input: () => ({ parameters }),
  };
  return { op, context, span };
}

function tracedMessage(api, spec, run) {
  const traces = api.store.traces;
  if (!traces?.enabled) return run();
  return traces.wrap(spec, (span) => {
    const done = (answer) => {
      span.set({ statusCode: answer?.status ?? 204 });
      span.output(() => answer?.body ?? null);
      return answer;
    };
    const answer = run();
    return typeof answer?.then === 'function' ? answer.then(done) : done(answer);
  });
}

async function executeMessageInternal(api, request) {
  const { op, context, span } = internalMessageContext(api, request);
  // A message can take the call of a connector and refuse any other (RetrieveEnvironmentVariableSecretValue).
  context.connectorCall = true;
  context.bypassStepIds = request.bypassStepIds;
  context.bypassCustomPlugins = request.bypassCustomPlugins === true;
  context.bypassCustomAsync = request.bypassCustomAsync === true;
  context.systemParameters = request.systemParameters;
  const result = await tracedMessage(api, span, () => op.handle(context));
  if (!result) return { statusCode: 204, body: {} };
  if (result.unwritable) throw result.unwritable;
  const body =
    result.body !== null && typeof result.body === 'object' && !Buffer.isBuffer(result.body)
      ? Object.fromEntries(Object.entries(result.body).filter(([key]) => key !== '@odata.context'))
      : (result.body ?? {});
  return { statusCode: result.status ?? 200, body };
}

function executeSdkMessageInternal(api, request, options, synchronous) {
  const parameters =
    request.parameters?.$type === 'ParameterCollection'
      ? pluginMessageValues(request.parameters, api.store)
      : request.parameters;
  const { op, context, span } = internalMessageContext(api, { ...request, parameters });
  context.bypassCustomPlugins = request.bypassCustomPlugins === true;
  context.bypassCustomAsync = request.bypassCustomAsync === true;
  context.bypassStepIds = request.bypassStepIds;
  context.systemParameters = request.systemParameters;
  context.sdkFromSandbox = request.sdkFromSandbox === true;
  if (!apiNamed(api.store, op.name))
    throw new DataError('This message has no synchronous SDK execution adapter.', 501, 'LocalPluginSdkUnsupported');
  const drive = synchronous ? driveMessageSync : driveMessageAsync;
  const result = tracedMessage(api, span, () =>
    tracedInvocation(api, op.name, context, (invocation) =>
      drive(invokeSteps(api, op.name, context, options, synchronous, invocation)),
    ),
  );
  const answer = (value) => ({ statusCode: value.status, body: value.body ?? {}, outputs: value.sdkOutputs });
  return synchronous ? answer(result) : result.then(answer);
}

export function prepareCustomApiRuntimes(api, { refresh = false } = {}) {
  const options = executionConfigurations.get(api.store);
  if (!options) return Promise.resolve();
  // One pass at a time: two overlapping passes would prepare the same runtime twice and leak one host.
  options.preparing = (options.preparing ?? Promise.resolve())
    .catch(() => {})
    .then(() => prepareRuntimesPass(api, options, refresh));
  return options.preparing;
}

async function prepareRuntimesPass(api, options, refresh) {
  options.preparationFailures ??= new Map();
  const active = activeMainRuntimes(api, options);
  for (const id of options.mainRuntimeIds) {
    if (active.has(id)) continue;
    const runtime = options.runtimes.get(id);
    if (runtime)
      releaseClrRuntime(runtime, {
        liveRuntimes: runtimesExcept(options.runtimes, id),
        diagnostic: api.diagnostic,
        owner: options.runtimes,
      });
    options.runtimes.delete(id);
    options.mainRuntimeIds.delete(id);
    options.preparationFailures.delete(id);
  }
  for (const original of active.values()) {
    options.mainRuntimeIds.add(original.id);
    if (isCurrentMainRuntime(options, original, refresh)) continue;
    try {
      const previous = options.runtimes.get(original.id);
      if (previous)
        releaseClrRuntime(previous, {
          liveRuntimes: runtimesExcept(options.runtimes, original.id),
          diagnostic: api.diagnostic,
          owner: options.runtimes,
        });
      options.runtimes.delete(original.id);
      options.runtimes.set(original.id, await (options.prepareRuntime ?? prepareClrRuntime)(original.descriptor));
      options.preparationFailures.delete(original.id);
    } catch (error) {
      options.preparationFailures.set(original.id, error);
      api.diagnostic?.({
        code: 'PLUGIN_CLR_PREPARATION_FAILED',
        customApi: original.name,
        message: buildFailureNote(error),
      });
    }
  }
}

/**
 * Trusted pack handlers: a pack's `customApis` maps a custom API's unique name to `async (ctx) => ({ outputs })`, or to
 * { handler, pluginType } where pluginType is the full name of the provisioned plug-in type (named in plug-in messages;
 * the custom API name stands in when it is absent). ctx has name, inputs (typed by parameter; an optional one that the
 * caller leaves out holds the default of its type or null), target ({ logicalName, id, row } when bound), caller,
 * isPortalsClientCall, portalsContactId (empty GUID without a signed-in visitor), origin, version, api and trace(text),
 * which records a plug-in trace line. Throw { pluginFault: 'InvalidPluginExecutionException', message, errorCode? } for a
 * plug-in fault; any other throw is unhandled. Returns Map(lowercase unique name -> { handler, pluginType }).
 */
export function customApiHandlers(packs = []) {
  return new Map(
    [...collectPackExport(packs, 'customApis')].map(([name, { value }]) => [
      name,
      typeof value === 'function'
        ? { handler: value, pluginType: null }
        : { handler: value.handler, pluginType: value.pluginType ?? null },
    ]),
  );
}

const EXPORT_KEY_COMPONENT = new Map([
  ['customapi', 'CustomAPI'],
  ['customapirequestparameter', 'CustomAPIRequestParameter'],
  ['customapiresponseproperty', 'CustomAPIResponseProperty'],
]);
const LOGICAL_NAME_OF = new Map([
  ['customapi', 'boundentitylogicalname'],
  ['customapirequestparameter', 'logicalentityname'],
]);
// Where a unique name must be unique: its table, its key column, and whether it is unique within one API (scoped) or across APIs.
const UNIQUE_NAME_SCOPE = new Map([
  ['customapi', { table: 'customapi', id: 'customapiid', scoped: false }],
  [
    'customapirequestparameter',
    { table: 'customapirequestparameter', id: 'customapirequestparameterid', scoped: true },
  ],
  [
    'customapiresponseproperty',
    { table: 'customapiresponseproperty', id: 'customapiresponsepropertyid', scoped: true },
  ],
]);
const PARENT_BIND = 'CustomAPIId@odata.bind';
// The id inside the trailing parentheses of a bind path such as /customapis(<id>), or null.
function boundParentId(bind) {
  const text = String(bind);
  if (!text.endsWith(')')) return null;
  const body = text.slice(0, -1);
  const open = body.indexOf('(', body.lastIndexOf(')') + 1);
  return open < 0 ? null : body.slice(open + 1);
}
// The id of the API a parameter or property belongs to: its customapiid, or the id in its CustomAPIId@odata.bind path.
const parentIdOf = (candidate) => candidate.customapiid ?? boundParentId(candidate[PARENT_BIND] ?? '');

function exportKeyFailure(attribute, component) {
  return new DataError(
    `Export key attribute {0} for component {1} must begin with a letter and only consist of alpha-numeric and _.{}! characters.\r\nData[0] = "${attribute}"\r\nData[1] = "${component}"`,
    400,
    'InvalidRequest',
    { innerCode: '0x800608ab' },
  );
}

// Refuses a write whose unique name, or logical name, is not an export key. A name is checked when the write creates the row or gives the name.
function checkExportKeys(mapping, creating, info, candidate) {
  const component = EXPORT_KEY_COMPONENT.get(mapping.logicalName);
  if (!component) return;
  const written = (attribute) => creating || Object.hasOwn(info.data ?? {}, attribute);
  if (written('uniquename') && !EXPORT_KEY.test(candidate.uniquename ?? ''))
    throw exportKeyFailure('uniquename', component);
  const logical = LOGICAL_NAME_OF.get(mapping.logicalName);
  if (logical && written(logical) && candidate[logical] && !EXPORT_KEY.test(candidate[logical]))
    throw exportKeyFailure(logical, component);
}

// Columns an update leaves as they are, with no error (live cov4-operations 1797644103755 r4-custom-api-immutable-columns:
// each PATCH answers 204 and the next read and call show the created value).
const IMMUTABLE_COLUMNS = new Map([
  ['customapi', ['uniquename', 'isfunction', 'bindingtype', 'boundentitylogicalname']],
  ['customapirequestparameter', ['type', 'isoptional']],
]);
function dropImmutableColumns(mapping, data) {
  for (const column of IMMUTABLE_COLUMNS.get(mapping.logicalName) ?? []) if (data) delete data[column];
}

// A unique name is unique without regard to case: among the custom APIs, and among the parameters or properties of one API.
// The API's own row is not a duplicate of itself.
function checkDuplicateNames(store, mapping, creating, info, candidate) {
  const scope = UNIQUE_NAME_SCOPE.get(mapping.logicalName);
  if (!scope || !(creating || Object.hasOwn(info.data ?? {}, 'uniquename'))) return;
  const name = key(candidate.uniquename);
  const parent = scope.scoped ? parentIdOf(candidate) : null;
  const taken = store
    .tableRows(scope.table)
    .some(
      (row) =>
        !sameId(row[scope.id], info.existing?.[scope.id]) &&
        (!scope.scoped || sameId(row.customapiid, parent)) &&
        key(row.uniquename) === name,
    );
  if (!taken) return;
  // The name is the database key of the row, with the API for a parameter or property (probe NP-9; live cov4-operations
  // 1797644103755 r4-custom-api-definition-create-refusals.duplicate-parameter).
  const keyText = scope.scoped ? `${candidate.uniquename},customapiid: ${parent}` : candidate.uniquename;
  throw new DataError(
    `Cannot complete the creation of ${EXPORT_KEY_COMPONENT.get(mapping.logicalName)} because it violates a database constraint. The violation happens on the key uniquename: ${keyText}. Please delete the existing record or use update.`,
    400,
    'InvalidRequest',
    { innerCode: '0x80072013' },
  );
}

const automatedHooks = new WeakSet();
const MAIN_OPERATION_TABLES = new Set(['customapi', 'plugintype', 'pluginassembly', 'sdkmessageprocessingstep']);
/**
 * Seeds the customapi tables and supplies their current operation definitions to
 * the canonical registry. Row edits, signatures and deletions are visible on its
 * next read. A registry without setProvider is instead synced on each data revision.
 * Returns { sync, ready }; await ready to persist the seed.
 * options: handlers (from customApiHandlers), pluginTypes (the pack pluginTypes handlers keyed by typename) and timeoutMs (the plug-in limit, default 2 minutes).
 */
// seed runs now, so the mappings are in memory for the caller; ready persists them in a store transaction.
export function install(api, options = {}) {
  const { store, registry } = api;
  const previous = executionConfigurations.get(store);
  const resolved = {
    handlers: options.handlers ?? new Map(),
    pluginTypes: options.pluginTypes ?? new Map(),
    timeoutMs: options.timeoutMs ?? TIMEOUT_MS,
    pluginRuntimes: options.pluginRuntimes ?? new Map(),
    runtimes: options.runtimes ?? previous?.runtimes ?? new Map(),
    mainRuntimeIds: previous?.mainRuntimeIds ?? new Set(),
    prepareRuntime: options.prepareRuntime,
    processActionSteps: options.processActionSteps,
    preparing: previous?.preparing,
    // Read from the caller's options when a main operation runs (organization-host passes the catalogue or project value).
    get uploadedAssemblies() {
      return options.uploadedAssemblies ?? 'clr';
    },
  };
  executionConfigurations.set(store, resolved);
  seed(store);
  const ready = api
    .change(() => store.transact(() => seed(store)))
    .then(async () => {
      if (previous && previous.runtimes !== resolved.runtimes) {
        for (const id of previous.mainRuntimeIds) {
          const runtime = previous.runtimes.get(id);
          // The removal is owned by the runtime map now in use; its owner's close awaits it.
          if (runtime)
            releaseClrRuntime(runtime, {
              liveRuntimes: [...resolved.runtimes.values()],
              diagnostic: api.diagnostic,
              owner: resolved.runtimes,
            });
          previous.runtimes.delete(id);
        }
        resolved.mainRuntimeIds.clear();
      }
      await prepareCustomApiRuntimes(api);
    });
  if (api.records) {
    api.records.executeMessageInternal = (request) => executeMessageInternal(api, request);
    api.records.executeMessageSyncInternal = (request) => executeSdkMessageInternal(api, request, resolved, true);
    api.records.executeSdkMessageAsyncInternal = (request) => executeSdkMessageInternal(api, request, resolved, false);
  }
  // Automated low-code plug-ins: one beforeWrite hook per hook list (install runs again on reset).
  if (api.recordHooks && !automatedHooks.has(api.recordHooks)) {
    automatedHooks.add(api.recordHooks);
    const reported = new Set();
    api.recordHooks.add(
      'beforeWrite',
      (_context, mapping, info) => {
        const creating = info.operation === 'create' || (info.operation === 'upsert' && !info.existing);
        if (!creating) dropImmutableColumns(mapping, info.data);
        const candidate = { ...info.existing, ...info.data };
        checkExportKeys(mapping, creating, info, candidate);
        checkDuplicateNames(store, mapping, creating, info, candidate);
        // A response property is checked the same way (live cov2-operations-defs setup.api.pqwp_tmpapicolf0d2ff.out.Rows).
        if (
          mapping.logicalName === 'customapirequestparameter' ||
          mapping.logicalName === 'customapiresponseproperty'
        ) {
          if (
            (creating ||
              Object.hasOwn(info.data ?? {}, 'logicalentityname') ||
              Object.hasOwn(info.data ?? {}, 'type')) &&
            candidate.logicalentityname &&
            ![3, 5].includes(Number(candidate.type))
          )
            throw new DataError(
              'EntityLogicalName is valid only for Entity or EntityReference types',
              400,
              'InvalidRequest',
              {
                innerCode: '0x80040265',
              },
            );
          return;
        }
        if (mapping.logicalName !== 'customapi') return;
        if (
          (creating ||
            Object.hasOwn(info.data ?? {}, 'bindingtype') ||
            Object.hasOwn(info.data ?? {}, 'boundentitylogicalname')) &&
          Number(candidate.bindingtype ?? 0) !== 0 &&
          !candidate.boundentitylogicalname
        )
          throw new DataError('BoundEntityLogicalName is required.', 400, 'InvalidRequest', {
            innerCode: '0x80040265',
          });
        if (creating && info.data?.description == null)
          throw new DataError(
            "Attribute 'description' cannot be NULL. Source: RequiredFieldValidator.ValidateForCreate, Context: Field is null during Create operation",
            400,
            'InvalidRequest',
            {
              innerCode: '0x80040200',
              cdsAnnotations: {
                'Microsoft.PowerApps.CDS.ErrorDetails.ApiExceptionMessageName': 'RequiredFieldMissing',
                'Microsoft.PowerApps.CDS.ErrorDetails.ApiExceptionCategory': 'ClientError',
              },
            },
          );
      },
      'dataverse-customapi (required metadata)',
    );
    api.recordHooks.add(
      'beforeWrite',
      (c, mapping, info) => runAutomated(api, reported, c, mapping, info),
      'dataverse-customapi (automated low-code plug-ins)',
    );
    // A main operation registered or changed at runtime is prepared with the write, so its first call may be a plug-in's
    // synchronous SDK Execute (native catchCoded: the API's first touch is the caught SDK call).
    api.recordHooks.add(
      'afterWrite',
      (_c, mapping) => (MAIN_OPERATION_TABLES.has(mapping.logicalName) ? prepareCustomApiRuntimes(api) : undefined),
      'dataverse-customapi (main-operation runtimes)',
    );
  }
  if (registry.setProvider) {
    registry.setProvider('dataverse-customapi', () =>
      customMessageRows(store).map((row) => operationOf(api, row, resolved)),
    );
    return { sync: () => {}, ready };
  }
  let seen = null;
  const sync = () => {
    const revision = store.dataRevision();
    if (revision === seen) return;
    seen = revision;
    for (const row of customMessageRows(store))
      if (!registry.has(row.uniquename)) registry.register(operationOf(api, row, resolved));
  };
  sync();
  return { sync, ready };
}
