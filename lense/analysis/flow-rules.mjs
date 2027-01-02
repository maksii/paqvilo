// Source diagnostics only: no provider, workflow, project module or external reference is executed.
import YAML from '../yaml-lazy.mjs';
import { propertyKey } from '../../mirage/lib/flow-property-names.mjs';
import { expressionSegments, inspectFlowExpressions } from './flow-source-expressions.mjs';
import { inspectConnectorSource } from './flow-source-connectors.mjs';
import { inspectMcpTools } from './flow-source-mcp.mjs';
import {
  credentialForm,
  holdsCredential,
  isCredentialMember,
  isQueryCredential,
  literalCredential,
  namesCredential,
  shownName,
} from './credentials.mjs';
import { unencryptedTarget } from './flow-source-common.mjs';
import { structuredLocator } from './structured-location.mjs';

const wdl = 'https://learn.microsoft.com/en-us/azure/logic-apps/workflow-definition-language-schema';
const flowGuidance = 'https://learn.microsoft.com/power-automate/guidance/coding-guidelines/';
const connectorGuidance = 'https://learn.microsoft.com/en-us/connectors/custom-connectors/define-openapi-definition';
const rule = (id, title, severity, category, message, remediation, options = {}) => {
  const { reference = wdl, confidence = 'high' } = typeof options === 'string' ? { reference: options } : options;
  return { id, title, severity, category, confidence, message, remediation, references: [reference] };
};
export const flowRules = [
  rule(
    'FLOW-SOURCE-001',
    'Unreadable flow definition',
    'error',
    'reliability',
    'A recognized workflow source cannot be parsed as its declared JSON or YAML format.',
    'Correct the source syntax and rerun analysis; parser messages and source values are deliberately withheld.',
  ),
  rule(
    'FLOW-SOURCE-002',
    'Unresolved flow source shape',
    'hint',
    'compatibility',
    'A workflow source does not expose a supported definition shape in this file.',
    'Supply the exported definition or review the source format; this file was not certified by structural flow checks.',
  ),
  rule(
    'FLOW-DEF-001',
    'Invalid definition collections',
    'error',
    'reliability',
    'A workflow definition has invalid or missing trigger/action collections.',
    'Use object-valued triggers and actions in the exported Workflow Definition Language definition.',
  ),
  rule(
    'FLOW-DEF-002',
    'Invalid action or trigger declaration',
    'error',
    'reliability',
    'An action or trigger declaration lacks a nonempty string type or has an invalid structural member.',
    'Correct the declaration and its object-valued nested action collections before deployment.',
  ),
  rule(
    'FLOW-GRAPH-001',
    'Invalid action dependency',
    'error',
    'reliability',
    'An action runAfter entry references an absent sibling or an invalid completion status.',
    'Reference existing actions in the same scope and documented completion statuses.',
  ),
  rule(
    'FLOW-GRAPH-002',
    'Cyclic action dependencies',
    'error',
    'reliability',
    'A workflow action scope contains a cycle in its runAfter dependency graph.',
    'Remove the circular dependency and explicitly order actions within their scope.',
  ),
  rule(
    'FLOW-CONNECTION-001',
    'Incomplete connector host',
    'error',
    'reliability',
    'An OpenApiConnection action or trigger has an incomplete host declaration.',
    'Restore its exported apiId, operationId and connectionName host fields.',
  ),
  rule(
    'FLOW-CONNECTION-002',
    'Unresolved connection binding',
    'warning',
    'reliability',
    'A connector host name is not present in the supplied document connection references.',
    'Reconcile the exported connection-reference key and its environment-specific deployment binding; a partial export may omit it.',
    'https://learn.microsoft.com/power-apps/maker/data-platform/create-connection-reference',
  ),
  rule(
    'FLOW-CONNECTION-003',
    'Invoker binding needs API-trigger review',
    'hint',
    'compatibility',
    'An HTTP-triggered flow includes an Invoker connection binding.',
    'Verify the actual caller token contract; API/service invocations may require a deliberately configured Embedded binding.',
    { reference: 'https://learn.microsoft.com/power-automate/service-principal-support', confidence: 'medium' },
  ),
  rule(
    'FLOW-CONNECTION-004',
    'Connector body key shape needs review',
    'hint',
    'compatibility',
    'An OpenApiConnection input uses a nested body object or an OData binding-suffixed parameter.',
    'Compare exact parameter keys with the connector operation metadata; many Power Automate operations use slash-path parameters.',
    { reference: connectorGuidance, confidence: 'medium' },
  ),
  rule(
    'FLOW-SEC-001',
    'Unencrypted literal HTTP target',
    'warning',
    'security',
    'An HTTP action uses a literal non-loopback unencrypted target.',
    'Use an authenticated HTTPS endpoint or document and verify the intentional transport boundary.',
    'https://learn.microsoft.com/power-automate/guidance/coding-guidelines/secure-data-used-in-cloud-flows',
  ),
  rule(
    'FLOW-SEC-002',
    'Literal credential input',
    'warning',
    'security',
    'An action input contains a literal credential-bearing header or property.',
    'Replace the literal with an appropriate secret/environment binding and review secure input/output logging; no value is printed.',
    'https://learn.microsoft.com/power-automate/guidance/coding-guidelines/use-secure-inputs-outputs-triggers',
  ),
  rule(
    'FLOW-SEC-003',
    'Credential input logging needs review',
    'warning',
    'security',
    'A credential-bearing dynamic action input has no explicit secure-input logging declaration.',
    'Review secure inputs and outputs and the secret provider; source inspection cannot establish runtime redaction.',
    {
      reference:
        'https://learn.microsoft.com/power-automate/guidance/coding-guidelines/use-secure-inputs-outputs-triggers',
      confidence: 'medium',
    },
  ),
  rule(
    'FLOW-SEC-004',
    'HTTP trigger authorization needs verification',
    'hint',
    'security',
    'An HTTP request trigger requires separate verification of its effective authorization posture.',
    'Verify Entra/SAS/caller restrictions on the target service; an exported definition alone does not prove anonymous access.',
    {
      reference: 'https://learn.microsoft.com/power-automate/guidance/coding-guidelines/understand-access-to-flows',
      confidence: 'medium',
    },
  ),
  rule(
    'FLOW-SEC-005',
    'Literal credential outside the action inputs',
    'warning',
    'security',
    'A flow contains a literal credential in a parameter, a tracked property or a connection reference.',
    'Take the value from a secret store or a secure input and rotate a real exposed secret; tracked properties are also written to the run history. No value is printed.',
    'https://learn.microsoft.com/power-automate/guidance/coding-guidelines/use-secure-inputs-outputs-triggers',
  ),
  rule(
    'FLOW-PERF-001',
    'Flow complexity review',
    'hint',
    'maintainability',
    'The workflow exceeds the review heuristic of fifty actions or four nested action levels.',
    'Review decomposition, observability and child-flow boundaries; these numbers are review heuristics, not platform limits.',
    { reference: flowGuidance, confidence: 'medium' },
  ),
  rule(
    'FLOW-PERF-002',
    'HTTP retry behavior needs review',
    'hint',
    'reliability',
    'An HTTP action has no explicit retry policy in the supplied source.',
    'Review the platform default and operation idempotency before choosing a retry policy; omission does not mean retries are disabled.',
    {
      reference: 'https://learn.microsoft.com/power-automate/guidance/coding-guidelines/error-handling',
      confidence: 'medium',
    },
  ),
  rule(
    'FLOW-PERF-003',
    'Loop concurrency needs review',
    'hint',
    'performance',
    'A Foreach action relies on implicit concurrency behavior.',
    'Review ordering, shared variable writes, request limits and desired concurrency before changing the setting.',
    {
      reference: 'https://learn.microsoft.com/power-automate/guidance/coding-guidelines/implement-parallel-execution',
      confidence: 'medium',
    },
  ),
  rule(
    'FLOW-EXPR-001',
    'Unbalanced expression structure',
    'error',
    'reliability',
    'A workflow expression contains an unmatched quote, bracket or parenthesis.',
    'Correct the expression delimiters; expression values are deliberately omitted from diagnostics.',
  ),
  rule(
    'FLOW-EXPR-002',
    'Unresolved action expression reference',
    'warning',
    'reliability',
    'A literal action reference in a workflow expression is not present in the supplied definition.',
    'Check the action name (its letter case matters only for items()) and scope; source analysis cannot validate dynamic action references.',
  ),
  rule(
    'FLOW-EXPR-003',
    'Escaped expression stays text',
    'hint',
    'reliability',
    'An action input starts with @@item(, @@body( or @@outputs(. The doubled @ is an escape: the flow writes this text literally, with one @ removed, and does not evaluate it.',
    'To evaluate the expression, start it with a single @ (in the designer, enter it as an expression). Keep @@ only when the literal text is intended.',
    { confidence: 'medium' },
  ),
  rule(
    'FLOW-SOURCE-003',
    'Workflow analysis budget reached',
    'hint',
    'reliability',
    'A workflow source exceeds a bounded structural-analysis budget.',
    'Split or inspect the source with appropriate tooling and retain its incomplete coverage status.',
  ),
  rule(
    'CONN-SOURCE-001',
    'Invalid connector document',
    'error',
    'reliability',
    'A recognized connector source has invalid JSON or OpenAPI paths/operation structure.',
    'Correct the local OpenAPI structure and rerun the connector-specific checks.',
    connectorGuidance,
  ),
  rule(
    'CONN-SOURCE-002',
    'Connector source shape unresolved',
    'hint',
    'compatibility',
    'A recognized connector source cannot be fully interpreted by the supplied source adapter.',
    'Supply a supported bundled OpenAPI definition and retain the unresolved coverage; valid unsupported source is not a syntax error.',
    connectorGuidance,
  ),
  rule(
    'CONN-OP-001',
    'Duplicate operation identity',
    'error',
    'reliability',
    'An OpenAPI document declares a duplicate operationId.',
    'Assign unique operation identifiers and update their dependent references.',
    connectorGuidance,
  ),
  rule(
    'CONN-OP-002',
    'Missing operation identity',
    'hint',
    'compatibility',
    'An OpenAPI operation lacks a usable operationId.',
    'Declare a stable operation identifier before binding the operation to a Power Platform connector.',
    connectorGuidance,
  ),
  rule(
    'CONN-REF-001',
    'Unresolved local schema reference',
    'error',
    'reliability',
    'An OpenAPI local JSON pointer cannot be resolved in the same document.',
    'Correct its fragment encoding and target; recursive schema references are permitted and are not expanded.',
    connectorGuidance,
  ),
  rule(
    'CONN-REF-002',
    'Context-dependent connector reference not inspected',
    'hint',
    'compatibility',
    'An OpenAPI reference depends on an external resource, named anchor or dynamic context that this adapter does not resolve.',
    'Supply reviewed reference context or separately validate external/anchor resolution with provenance; a valid unsupported reference is not malformed.',
    connectorGuidance,
  ),
  rule(
    'CONN-SEC-001',
    'Undefined security scheme',
    'error',
    'security',
    'An OpenAPI security requirement names a scheme absent from the same document.',
    'Declare the referenced security scheme or correct the requirement name.',
    connectorGuidance,
  ),
  rule(
    'CONN-SEC-002',
    'Explicit public operation',
    'hint',
    'security',
    'An OpenAPI operation explicitly disables inherited authentication.',
    'Verify that public access is intentional and enforce server-side authorization for protected operations.',
    { reference: connectorGuidance, confidence: 'medium' },
  ),
  rule(
    'CONN-SEC-003',
    'Unencrypted connector server',
    'warning',
    'security',
    'An OpenAPI document explicitly advertises a non-loopback HTTP server or an HTTP-only scheme.',
    'Use HTTPS or document and validate the intended local/network transport boundary.',
    connectorGuidance,
  ),
  rule(
    'CONN-PARAM-001',
    'Optional path parameter',
    'error',
    'reliability',
    'An OpenAPI path parameter is explicitly optional.',
    'Declare path parameters required and keep optional values in the query or body.',
    connectorGuidance,
  ),
  rule(
    'MCP-SOURCE-001',
    'Invalid tool registration source',
    'error',
    'reliability',
    'A tool registration sidecar cannot be parsed as JSON.',
    'Correct the JSON registration source; no module is imported or executed.',
    'https://modelcontextprotocol.io/specification/2025-06-18/server/tools',
  ),
  rule(
    'MCP-META-001',
    'Incomplete codeful tool registration',
    'warning',
    'reliability',
    'A codeful tool sidecar has invalid identity, annotations or object-root schema declarations.',
    'Restore its name, description, four boolean annotations, and object-root input and output schemas.',
    'https://github.com/microsoft/power-platform-skills/tree/2eb182a8b7a2faa65bb2363139763291c920fbf3/plugins/mcp-apps',
  ),
  rule(
    'MCP-SOURCE-002',
    'Tool registration host unresolved',
    'hint',
    'compatibility',
    'A tool sidecar does not expose the expected codeful-tool registration shape.',
    'Select the actual host contract and validate its metadata; another valid tool format is not a malformed MCP registration.',
    'https://modelcontextprotocol.io/specification/2025-06-18/server/tools',
  ),
  rule(
    'MCP-META-002',
    'Conflicting tool annotations',
    'warning',
    'security',
    'A tool declares both read-only and destructive behavior.',
    'Reconcile the hints with the implementation and enforce authorization in the tool host; annotations are not security controls.',
    'https://modelcontextprotocol.io/specification/2025-06-18/server/tools',
  ),
  rule(
    'MCP-META-003',
    'Tool host boundary needs review',
    'hint',
    'compatibility',
    'A codeful tool declares an open-world capability unlike the constrained generated runtime.',
    'Verify the actual host contract and network boundary rather than treating a registration hint as runtime enforcement.',
    {
      reference:
        'https://github.com/microsoft/power-platform-skills/tree/2eb182a8b7a2faa65bb2363139763291c920fbf3/plugins/mcp-apps',
      confidence: 'medium',
    },
  ),
  rule(
    'MCP-PAIR-001',
    'Tool implementation not supplied',
    'hint',
    'reliability',
    'A codeful tool registration has no matching supplied JavaScript sidecar.',
    'Supply the same-root matching tool implementation or retain the incomplete paired-source coverage; no code is loaded.',
    'https://github.com/microsoft/power-platform-skills/tree/2eb182a8b7a2faa65bb2363139763291c920fbf3/plugins/mcp-apps',
  ),
  rule(
    'MCP-SCHEMA-001',
    'Unsatisfiable closed input schema',
    'error',
    'reliability',
    'A closed object schema requires a property that its own property declarations cannot admit.',
    'Align required properties with the closed input schema or deliberately permit the additional property.',
    'https://json-schema.org/understanding-json-schema/reference/object',
  ),
  rule(
    'MCP-SCHEMA-002',
    'Private result channel needs review',
    'hint',
    'security',
    'A model-visible output schema declares a private metadata channel.',
    'Verify that private widget data stays in the host metadata channel and is not accidentally included in model-visible structured content.',
    {
      reference:
        'https://github.com/microsoft/power-platform-skills/tree/2eb182a8b7a2faa65bb2363139763291c920fbf3/plugins/mcp-apps',
      confidence: 'medium',
    },
  ),
];

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = (value) => typeof value === 'string' && value.trim() !== '';
const flowPath =
  /(?:^|\/)(?:workflows|modernflows)\/|(?:^|\/)(?:flow|workflow|definition)(?:\.[^.]+)?\.json$|\.flow\.json$/i;
const connectorPaths = [
  /(?:^|\/)(?:connectors|customconnectors)\//i,
  /(?:^|\/)(?:apiDefinition|openapi|swagger)(?:\.swagger)?\.(?:json|ya?ml)$/i,
  /\.swagger\.(?:json|ya?ml)$/i,
];
const jsonFile = /\.json$/i;
const sourceAt = (entry) => ({ ...entry, exactLocation: false });
// Run-after statuses compare case-insensitively: platform-activated cloud flow definitions carry upper-case
// statuses ("SUCCEEDED") beside the documented Pascal-case spelling.
const status = new Set(['succeeded', 'failed', 'skipped', 'timedout']);
const actionLimit = 10000;
const nodeLimit = 100000;
const unresolvedSource = Symbol('unresolved source conversion');

function yamlData(document, entry, emit, ruleId) {
  try {
    return document.toJS({ maxAliasCount: 0 });
  } catch {
    emit(ruleId === 'CONN-SOURCE-001' ? 'CONN-SOURCE-002' : 'FLOW-SOURCE-002', sourceAt(entry));
    return unresolvedSource;
  }
}

function parseSource(entry, emit, ruleId = 'FLOW-SOURCE-001') {
  try {
    if (jsonFile.test(entry.file)) return JSON.parse(entry.text);
    const document = YAML.parseDocument(entry.text, { uniqueKeys: true });
    if (document.errors.length) throw new Error('YAML syntax');
    if (document.warnings.length) {
      emit(ruleId === 'CONN-SOURCE-001' ? 'CONN-SOURCE-002' : 'FLOW-SOURCE-002', sourceAt(entry));
      return unresolvedSource;
    }
    return yamlData(document, entry, emit, ruleId);
  } catch {
    emit(ruleId, sourceAt(entry));
    return undefined;
  }
}

function unwrapFlow(document) {
  for (let depth = 0; depth < 64 && object(document); depth++) {
    const client = Object.entries(document).find(([key]) => key.toLowerCase() === 'clientdata')?.[1];
    if (typeof client === 'string') {
      document = JSON.parse(client);
      continue;
    }
    if (object(client)) {
      document = client;
      continue;
    }
    const definition = document.properties?.definition ?? document.definition ?? document;
    if (!object(definition) || (!Object.hasOwn(definition, 'triggers') && !Object.hasOwn(definition, 'actions')))
      return null;
    return { definition, references: document.properties?.connectionReferences ?? document.connectionReferences };
  }
  return null;
}

function invalidAfter(action, actions) {
  if (action.runAfter === undefined) return false;
  if (!object(action.runAfter)) return true;
  return Object.entries(action.runAfter).some(
    ([name, states]) =>
      propertyKey(actions, name) === undefined ||
      !Array.isArray(states) ||
      states.length === 0 ||
      states.some((value) => typeof value !== 'string' || !status.has(value.toLowerCase())),
  );
}

function dependencyGraph(actions) {
  const degree = new Map(Object.keys(actions).map((name) => [name, 0]));
  const next = new Map();
  for (const [name, action] of Object.entries(actions)) {
    for (const key of Object.keys(object(action?.runAfter) ? action.runAfter : {})) {
      const parent = propertyKey(actions, key);
      if (parent === undefined) continue;
      degree.set(name, degree.get(name) + 1);
      if (!next.has(parent)) next.set(parent, []);
      next.get(parent).push(name);
    }
  }
  return { degree, next };
}

function cyclic(actions) {
  const { degree, next } = dependencyGraph(actions);
  const queue = [...degree].filter(([, value]) => value === 0).map(([name]) => name);
  for (const parent of queue) {
    for (const name of next.get(parent) ?? []) {
      degree.set(name, degree.get(name) - 1);
      if (degree.get(name) === 0) queue.push(name);
    }
  }
  return queue.length !== degree.size;
}

// A deployment expression can supply a single declaration, a control branch or its action collection.
function deferredStructure(value, { arm, emit, limited }, locate) {
  if (!arm || !armExpression(value)) return false;
  const source = locate();
  emit('FLOW-SOURCE-002', source);
  limited.push({ file: source.file, reason: 'flow-definition-unrecognized' });
  return true;
}

function nestedScopes(action, context) {
  const { emit, at } = context;
  const scopes = [];
  const collect = (owner, required, locate) => {
    if (deferredStructure(owner, context, locate)) return;
    if (Object.hasOwn(owner ?? {}, 'actions')) scopes.push({ owner, actions: owner.actions });
    else if (required) emit('FLOW-DEF-002', locate(), 'actions');
  };
  collect(action, ['Scope', 'Foreach', 'Until', 'If'].includes(action.type), () => at(action, 'actions'));
  if (Object.hasOwn(action, 'else')) collect(action.else, action.type === 'If', () => at(action, 'else'));
  if (Object.hasOwn(action, 'default')) collect(action.default, action.type === 'Switch', () => at(action, 'default'));
  if (deferredStructure(action.cases, context, () => at(action, 'cases'))) return scopes;
  if (object(action.cases)) {
    for (const [name, branch] of Object.entries(action.cases))
      collect(branch, action.type === 'Switch', () => at(action.cases, name));
  } else if (action.type === 'Switch') emit('FLOW-DEF-002', at(action, 'cases'), 'actions');
  return scopes;
}

function connectorHost(action, references, emit, at) {
  if (!['OpenApiConnection', 'OpenApiConnectionWebhook'].includes(action.type)) return;
  const host = action.inputs?.host;
  if (!object(host) || !['apiId', 'operationId', 'connectionName'].every((key) => nonempty(host[key]))) {
    emit('FLOW-CONNECTION-001', object(action.inputs) ? at(action.inputs, 'host') : at(action, 'inputs'), 'host');
    return;
  }
  if (object(references) && !Object.hasOwn(references, host.connectionName))
    emit('FLOW-CONNECTION-002', at(host, 'connectionName'), 'connectionReferences');
  const parameters = action.inputs?.parameters;
  if (
    object(parameters) &&
    (object(parameters.body) || Object.keys(parameters).some((key) => key.endsWith('@odata.bind')))
  )
    emit('FLOW-CONNECTION-004', at(action.inputs, 'parameters'), 'parameters');
}

const armExpression = (value) =>
  typeof value === 'string' && value.startsWith('[') && !value.startsWith('[[') && value.endsWith(']');

const escapedExpression = /^@@(?:item|body|outputs)\s*\(/i;
const guid = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i;

const AZURE_KEY_HEADER = /^(?:x-functions-key|ocp-apim-subscription-key)$/i;
const AUTHENTICATION_SECRET = /^(?:password|pfx|secret|value)$/i;

/** The HTTP requests that an action or a trigger describes. */
function requestsOf({ type, inputs }) {
  if (type === 'Http') return [inputs];
  return type === 'HttpWebhook' ? [inputs?.subscribe, inputs?.unsubscribe] : [];
}

/** Whether the place of an input in a request says that its literal is a credential, beyond the names that count everywhere. */
const isRequestCredential = (action, owner, key, value) =>
  requestsOf(action).some((request) => {
    if (owner === request?.headers) return /^cookie$/i.test(key);
    if (owner === request?.queries) return isQueryCredential(key, value);
    return owner === request?.authentication && AUTHENTICATION_SECRET.test(key);
  });

/** The inputs in which the words of a name count, below them too: what an action sends, and the variables that it sets. */
function namedInputs(action) {
  const { type, inputs } = action;
  if (/^(?:Initialize|Set|AppendToArray|AppendToString)Variable$/i.test(type)) return [inputs];
  if (/^(?:OpenApiConnection|ApiConnection)/i.test(type))
    return [inputs?.parameters, inputs?.body, inputs?.headers, inputs?.queries];
  const sent = type === 'Workflow' ? [inputs] : requestsOf(action);
  return sent.flatMap((request) => [request?.body, request?.headers]);
}

// A value with any expression segment, including interpolation inside a larger string, is dynamic.
const isDynamic = (value, arm) => expressionSegments(value).length > 0 || (arm && armExpression(value));

/** The form of a literal under a credential name, else of a text that is a credential itself, as in an expression. */
const literalForm = (value, named, arm) =>
  isDynamic(value, arm) ? credentialForm(value) : literalCredential(value, named);

/** A finding about a literal credential names the flow, the place and the form, and nothing of the value. */
function emitCredential(ruleId, { emit, at, flow }, { owner, key, field, place, form }) {
  const source = at(owner, key);
  // Without a position of its own, the place tells the findings of one file apart.
  const identity = source.exactLocation === false ? { identity: [place] } : undefined;
  emit(ruleId, source, field, undefined, `Flow '${flow}', ${place}: ${form}.`, identity);
}

function credentialInputs(action, label, context) {
  const { emit, at, arm } = context;
  const scopes = namedInputs(action).filter((value) => value !== null && typeof value === 'object');
  for (const member of memberStrings(action, 'inputs', { scopes })) {
    const { owner, key, path, value, listed } = member;
    const azureHeader = action.type === 'Http' && owner === action.inputs.headers && AZURE_KEY_HEADER.test(key);
    const named = azureHeader || (!Array.isArray(owner) && isCredentialMember(key));
    const form = literalForm(value, named || member.named || isRequestCredential(action, owner, key, value), arm);
    if (form)
      emitCredential('FLOW-SEC-002', context, { owner, key, field: 'inputs', place: `${label}, input ${path}`, form });
    // A connector parameter with a path has no finding about its logging.
    if (!named || listed || String(key).includes('/') || !isDynamic(value, arm)) continue;
    const secured = action.runtimeConfiguration?.secureData?.properties;
    if (!Array.isArray(secured) || !secured.includes('inputs'))
      emit('FLOW-SEC-003', at(action, 'runtimeConfiguration'), 'runtimeConfiguration');
  }
}

/** Reports the literal credentials below a member that is no action input. */
function credentialMembers(owner, key, { field, place, named = false }, context) {
  for (const member of memberStrings(owner, key, { scopes: [owner], named })) {
    const form = literalForm(member.value, member.named, context.arm);
    if (form) emitCredential('FLOW-SEC-005', context, { ...member, field, place: `${place} ${member.path}`, form });
  }
}

const objectMembers = (value) => Object.entries(object(value) ? value : {}).filter(([, member]) => object(member));

/** The places of a flow outside its actions that hold literals: parameter defaults and values, and connection references. */
function credentialSettings(document, { definition, references }, context) {
  const inspect = (parameter, key, name, named) =>
    credentialMembers(
      parameter,
      key,
      { field: 'parameters', place: `parameter '${shownName(name)}',`, named },
      context,
    );
  for (const [name, parameter] of objectMembers(definition.parameters)) {
    const secure = /^secure(?:string|object)$/i.test(parameter.type);
    const schemaName = String(parameter.metadata?.schemaName ?? '');
    inspect(parameter, 'defaultValue', name, secure || namesCredential(name) || namesCredential(schemaName));
  }
  // The values that a Logic App resource gives to its own parameters.
  const values = context.arm ? document.properties?.parameters : undefined;
  for (const [name, parameter] of objectMembers(values)) inspect(parameter, 'value', name, namesCredential(name));
  for (const [name] of objectMembers(references))
    credentialMembers(references, name, { field: 'connectionReferences', place: 'connection reference' }, context);
}

// The flow as its export names it, else its file name without the Solution's trailing id.
function flowName(document, entry) {
  const named = document.properties?.displayName ?? document.name;
  if (nonempty(named) && !armExpression(named) && !guid.test(named)) return shownName(named);
  const file = entry.file
    .split('/')
    .at(-1)
    .replace(/\.[^.]*$/, '');
  return shownName(file.replace(new RegExp(`-${guid.source}$`, 'i'), ''));
}

// Every string of a member such as an action's inputs, in maps and arrays too, with its path below the owner. `listed` says
// that an array is on the path, and `named` that a name on it says that the string is a credential: a list takes that from
// its own name, and below the `scopes` every member does, where also the words of a name count.
function* memberStrings(container, name, { scopes = [], named = false } = {}) {
  const pending = [
    {
      owner: container,
      key: name,
      path: shownName(name),
      depth: 0,
      listed: false,
      scoped: scopes.includes(container),
      named,
    },
  ];
  for (let count = 0; pending.length && count < nodeLimit; count++) {
    const { owner, key, path, depth, ...above } = pending.pop();
    const value = owner[key];
    if (typeof value === 'string') yield { owner, key, path, value, listed: above.listed, named: above.named };
    if (value === null || typeof value !== 'object' || depth >= 64) continue;
    const listed = Array.isArray(value);
    const scoped = above.scoped || scopes.includes(value);
    const isNamed = (member) => {
      if (scoped) return holdsCredential(value, member, above.named);
      return listed ? above.named : isCredentialMember(member);
    };
    for (const member of Object.keys(value).reverse())
      pending.push({
        owner: value,
        key: listed ? Number(member) : member,
        path: listed ? `${path}[${member}]` : `${path}.${shownName(member)}`,
        depth: depth + 1,
        listed: above.listed || listed,
        scoped,
        named: isNamed(member),
      });
  }
}

function escapedInputs(action, name, { flow, emit, at }) {
  for (const { owner, key, path, value } of memberStrings(action, 'inputs')) {
    if (!escapedExpression.test(value)) continue;
    const detail = `Flow '${flow}', action '${shownName(name)}', input ${path}.`;
    emit('FLOW-EXPR-003', at(owner, key), `actions.${shownName(name)}.${path}`, undefined, detail);
  }
}

// `here()` is the location of the action itself: its member in the enclosing scope or trigger map.
function inspectAction(action, label, context, here) {
  const { references, emit, at } = context;
  if (deferredStructure(action, context, here)) return false;
  if (!object(action) || !nonempty(action.type)) {
    emit('FLOW-DEF-002', here(), 'type');
    return false;
  }
  connectorHost(action, references, emit, at);
  credentialInputs(action, label, context);
  credentialMembers(action, 'trackedProperties', { field: 'trackedProperties', place: `${label},` }, context);
  if (action.type === 'Http') {
    if (unencryptedTarget(action.inputs?.uri)) emit('FLOW-SEC-001', at(action.inputs, 'uri'), 'uri');
    if (!Object.hasOwn(action.inputs ?? {}, 'retryPolicy'))
      emit('FLOW-PERF-002', at(action.inputs, 'retryPolicy'), 'retryPolicy');
  }
  if (action.type === 'Foreach' && !Object.hasOwn(action.runtimeConfiguration ?? {}, 'concurrency'))
    emit('FLOW-PERF-003', at(action, 'runtimeConfiguration'), 'runtimeConfiguration');
  return true;
}

// Solution exports use runtimeSource; older exports use source.
function invokerReference(value) {
  return String(value?.runtimeSource ?? value?.source).toLowerCase() === 'invoker';
}

function inspectTriggers(definition, context) {
  const { references, emit, at } = context;
  for (const [name, trigger] of Object.entries(definition.triggers)) {
    inspectAction(trigger, `trigger '${shownName(name)}'`, context, () => at(definition.triggers, name));
    if (trigger?.type !== 'Request' || trigger.kind !== 'Http') continue;
    emit('FLOW-SEC-004', at(definition.triggers, name), 'triggers');
    const invoker = object(references)
      ? Object.entries(references).find(([, value]) => invokerReference(value))
      : undefined;
    if (invoker) emit('FLOW-CONNECTION-003', at(references, invoker[0]), 'connectionReferences');
  }
}

function inspectActionScope(actions, names, context) {
  const { emit, at } = context,
    children = [];
  if (cyclic(actions)) emit('FLOW-GRAPH-002', at(actions), 'runAfter');
  for (const [name, action] of Object.entries(actions)) {
    names.add(name);
    if (!inspectAction(action, `action '${shownName(name)}'`, context, () => at(actions, name))) continue;
    escapedInputs(action, name, context);
    if (invalidAfter(action, actions)) emit('FLOW-GRAPH-001', at(action, 'runAfter'), 'runAfter');
    children.push(...nestedScopes(action, context));
  }
  return children;
}

function collectActions(definition, source, context) {
  const { emit, limited, at, budget } = context;
  const pending = [{ owner: definition, actions: definition.actions, depth: 0 }],
    names = new Set();
  let count = 0,
    maxDepth = 0;
  while (pending.length) {
    const { owner, actions, depth } = pending.pop();
    if (deferredStructure(actions, context, () => at(owner, 'actions'))) continue;
    if (!object(actions)) {
      emit('FLOW-DEF-002', at(owner, 'actions'), 'actions');
      continue;
    }
    const size = Object.keys(actions).length;
    if (depth > 64 || size > budget.actions) {
      emit('FLOW-SOURCE-003', source);
      limited.push({ file: source.file, reason: 'flow-action-budget' });
      break;
    }
    maxDepth = Math.max(maxDepth, depth);
    count += size;
    budget.actions -= size;
    for (const child of inspectActionScope(actions, names, context)) pending.push({ ...child, depth: depth + 1 });
  }
  if (count > 50 || maxDepth > 4) emit('FLOW-PERF-001', at(definition, 'actions'), 'actions');
  return names;
}

const isLogicApp = (resource) =>
  typeof resource?.type === 'string' && resource.type.toLowerCase() === 'microsoft.logic/workflows';

// ARM deployment expressions are resolved by Azure. Only inspect the inline workflow and its own parameters, never those
// of the template.
function inlineWorkflow(resource, context) {
  const definition = resource.properties?.definition;
  if (!object(definition)) return null;
  const inline = { ...definition };
  for (const key of ['triggers', 'actions']) {
    if (deferredStructure(definition[key], context, () => context.at(definition, key))) inline[key] = {};
  }
  return {
    definition: inline,
    partial: inline.triggers !== definition.triggers || inline.actions !== definition.actions,
  };
}

function inspectFlow(document, entry, context) {
  const { emit, limited, at, budget } = context;
  const arm = isLogicApp(document);
  let flow;
  try {
    flow = arm ? inlineWorkflow(document, { ...context, arm }) : unwrapFlow(document);
  } catch {
    emit('FLOW-SOURCE-001', sourceAt(entry));
    limited.push({ file: entry.file, reason: 'source-syntax-invalid' });
    return false;
  }
  if (!flow) {
    emit('FLOW-SOURCE-002', arm ? at(document.properties ?? document, 'definition') : sourceAt(entry));
    limited.push({ file: entry.file, reason: 'flow-definition-unrecognized' });
    return false;
  }
  const { definition, references } = flow,
    source = sourceAt(entry);
  const workflow = { ...context, references, arm, flow: flowName(document, entry) };
  credentialSettings(document, flow, workflow);
  if (!object(definition.triggers) || !object(definition.actions)) {
    emit('FLOW-DEF-001', arm ? at(document.properties, 'definition') : source);
    // Triggers or actions that are there in another form were not read.
    if ([definition.triggers, definition.actions].some((value) => value !== undefined && !object(value)))
      limited.push({ file: entry.file, reason: 'flow-definition-unrecognized' });
    return !flow.partial;
  }
  inspectTriggers(definition, workflow);
  const names = collectActions(definition, source, workflow);
  inspectFlowExpressions(definition, names, source, emit, limited, at, budget);
  return !flow.partial;
}

function sourceKind(entry) {
  const name = entry.relativeFile ?? entry.file;
  if (connectorPaths.some((pattern) => pattern.test(name))) return 'connectors';
  return flowPath.test(name) ? 'flows' : null;
}

function readCandidate(entry, kind, emit) {
  if (kind) return parseSource(entry, emit, kind === 'connectors' ? 'CONN-SOURCE-001' : 'FLOW-SOURCE-001');
  try {
    return JSON.parse(entry.text);
  } catch {
    return undefined;
  }
}

const connectorDocument = (document) =>
  object(document) && (document.swagger === '2.0' || typeof document.openapi === 'string');
function definitionShape(value) {
  if (!object(value)) return false;
  if (Object.hasOwn(value, 'triggers') && Object.hasOwn(value, 'actions')) return true;
  return typeof value.$schema === 'string' && value.$schema.includes('/workflowdefinition.json');
}
function flowDocument(document) {
  if (!object(document)) return false;
  return [document.definition, document.properties?.definition, document].some(definitionShape);
}

function workflowSources(document, kind) {
  if (isLogicApp(document) || flowDocument(document)) return [document];
  const resources = document?.resources;
  if (Array.isArray(resources) || object(resources)) {
    const workflows = Object.values(resources).filter(isLogicApp);
    if (workflows.length) return workflows;
  }
  return kind === 'flows' ? [document] : [];
}

function inspectWorkflows(sources, entry, emit, coverage, at) {
  coverage.sourceKinds.set(entry.file, 'flows');
  // Definitions have independent action namespaces but share the file's inspection ceilings.
  const budget = { actions: actionLimit, nodes: nodeLimit };
  for (const document of sources) {
    if (isLogicApp(document) && --budget.nodes < 0) {
      emit('FLOW-SOURCE-003', sourceAt(entry));
      coverage.limited.push({ file: entry.file, reason: 'flow-resource-budget' });
      break;
    }
    if (inspectFlow(document, entry, { emit, at, limited: coverage.limited, budget })) coverage.flows++;
  }
}

function analyzeEntry(entry, emit, coverage) {
  const kind = sourceKind(entry);
  if (!/\.(?:json|ya?ml)$/i.test(entry.file) || (!kind && !jsonFile.test(entry.file))) return;
  if (kind) coverage.sourceKinds.set(entry.file, kind);
  const document = readCandidate(entry, kind, emit);
  if (document === unresolvedSource) {
    coverage.limited.push({ file: entry.file, reason: 'source-yaml-conversion-unresolved' });
    return;
  }
  if (document === undefined) {
    if (kind) coverage.limited.push({ file: entry.file, reason: 'source-syntax-invalid' });
    return;
  }
  const at = structuredLocator(entry, document);
  if (connectorDocument(document)) {
    coverage.sourceKinds.set(entry.file, 'connectors');
    coverage.files++;
    coverage.connectors++;
    inspectConnectorSource(document, sourceAt(entry), emit, coverage.limited, at);
    return;
  }
  const workflows = workflowSources(document, kind);
  if (workflows.length) inspectWorkflows(workflows, entry, emit, coverage, at);
  else if (kind === 'connectors') {
    emit('CONN-SOURCE-002', sourceAt(entry));
    coverage.limited.push({ file: entry.file, reason: 'connector-definition-unrecognized' });
  }
}

/** Pure review of bounded, already-confined source entries. */
export function analyzeFlows(entries, emit) {
  const coverage = {
    files: 0,
    flows: 0,
    connectors: 0,
    limited: [],
    sourceKinds: new Map(),
    notPerformed: [
      'flow-execution',
      'effective-flow-authorization',
      'connection-health',
      'external-openapi-reference-fetch',
      'openapi-anchor-and-dynamic-reference-resolution',
      'full-openapi-json-schema-validation',
      'connector-runtime-operation-validation',
      'complete-wdl-type-checking',
    ],
  };
  for (const entry of entries) analyzeEntry(entry, emit, coverage);
  coverage.mcpTools = inspectMcpTools(entries, emit);
  coverage.files += coverage.mcpTools.files;
  coverage.limited.push(...coverage.mcpTools.limited);
  coverage.notPerformed.push('mcp-tool-execution', 'mcp-implementation-dataflow', 'mcp-host-authorization');
  for (const entry of entries) if (entry.file.endsWith('.tool.json')) coverage.sourceKinds.set(entry.file, 'mcp-apps');
  coverage.domains = ['flows', 'connectors', 'mcp-apps'].map((domain) => {
    const files = new Set([...coverage.sourceKinds].filter(([, kind]) => kind === domain).map(([file]) => file));
    const limitations = coverage.limited.filter((item) => files.has(item.file));
    const recognized = domain === 'mcp-apps' ? coverage.mcpTools.tools : coverage[domain];
    return { domain, files: files.size, recognized, complete: limitations.length === 0, limitations };
  });
  coverage.complete = coverage.domains.every((domain) => domain.complete);
  coverage.files = coverage.sourceKinds.size;
  delete coverage.sourceKinds;
  return coverage;
}
