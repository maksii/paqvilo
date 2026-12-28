// The local authority sees these credentials only while their companion group is running. The registration,
// grants and roles still come from the seeded organization. Neither secret nor hash enters the store.
import { hashSecret, newClientSecret } from './dataverse-auth.mjs';
import { companionRedactions } from './companion-redaction.mjs';

const temporary = new WeakMap();

export function companionApplications(organization, registrations) {
  const active = temporary.get(organization);
  if (!active) return registrations;
  return registrations.map((app) => {
    const secrets = active.get(app.appId.toLowerCase());
    return secrets ? { ...app, secrets: [...(app.secrets ?? []), ...secrets] } : app;
  });
}

function provision(organization, appId, revocations) {
  const secret = newClientSecret();
  const entry = { ...hashSecret(secret), expiresOn: null };
  const active = temporary.get(organization) ?? new Map();
  const secrets = active.get(appId) ?? new Set();
  secrets.add(entry);
  active.set(appId, secrets);
  temporary.set(organization, active);
  revocations.push(() => {
    secrets.delete(entry);
    if (!secrets.size) active.delete(appId);
    if (!active.size) temporary.delete(organization);
  });
  return secret;
}

function managedIdentityVariables(service, managedIdentity) {
  if (!service.managedIdentity) return {};
  if (!managedIdentity) throw new Error('Companion managedIdentity requires the local Dataverse API listener.');
  return managedIdentity.processEnv(service.managedIdentity);
}

export function companionCredentials(service, { dataverse, applications, managedIdentity }, revocations) {
  if (service.entraAuthority && !dataverse)
    throw new Error('Companion entraAuthority requires the local Dataverse API listener.');
  const identity = managedIdentityVariables(service, managedIdentity);
  if (!service.clientId) return identity;
  const app = applications.find((candidate) => candidate.appId === service.clientId.toLowerCase());
  if (!app || app.publicClient) throw new Error('Companion clientId requires a seeded local confidential application.');
  // A generated secret is known to this runtime alone, and the authority that has to check it is another one.
  if (!app.secretEnvironmentVariable && dataverse.trustedAuthority)
    throw new Error(
      `Companion clientId ${app.appId} needs secretEnvironmentVariable: its tokens come from the authority of another runtime.`,
    );
  const secret = app.secretEnvironmentVariable
    ? process.env[app.secretEnvironmentVariable]
    : provision(dataverse.organization, app.appId, revocations);
  if (!secret)
    throw new Error(
      `The environment variable ${app.secretEnvironmentVariable} (secretEnvironmentVariable of the local application ${app.appId}) is not set.`,
    );
  return { ...identity, MIRAGE_CLIENT_ID: app.appId, MIRAGE_CLIENT_SECRET: secret };
}

export const secretMarker = '[companion secret]';

// Keep the binding outside the store, including in-memory snapshots. Only expand a selected value after
// Dataverse authorization, field projection and SDK tracing, on its way to the trusted local CLR process.
const readers = new WeakMap();

export function companionReader(scope) {
  return readers.get(scope);
}

function bindEntity(row, values) {
  if (row?.logicalName !== 'environmentvariablevalue' || row.attributes?.value !== secretMarker) return row;
  const value = values.get(row.id?.toLowerCase());
  return value === undefined ? row : { ...row, attributes: { ...row.attributes, value } };
}

function bindRead(result, values) {
  if (result?.$type === 'Entity') return bindEntity(result, values);
  if (result?.$type === 'EntityCollection')
    return { ...result, entities: result.entities.map((row) => bindEntity(row, values)) };
  return result;
}

function sdkValue(message, result, values, names) {
  if (['Retrieve', 'RetrieveMultiple'].includes(message.method)) return bindRead(result, values);
  if (message.method !== 'Execute' || !result?.results) return result;
  const request = message.arguments[0];
  const results = { ...result.results };
  if (request.requestName === 'RetrieveEnvironmentVariableValue' && results.Value === secretMarker) {
    const name = request.parameters.values.DefinitionSchemaName;
    results.Value = names.get(name.toLowerCase()) ?? secretMarker;
  } else if (['Retrieve', 'RetrieveMultiple'].includes(request.requestName)) {
    const field = request.requestName === 'Retrieve' ? 'Entity' : 'EntityCollection';
    results[field] = bindRead(results[field], values);
  } else return result;
  return { ...result, results };
}

// Only traverse the payloads of typed SDK objects. A configured test secret can be a substring of a
// protocol identifier (e.g. "id" in Guid), column name, request type or invocation ID.
const sdkPayload = new Set([
  'attributes',
  'keyAttributes',
  'formattedValues',
  'entities',
  'parameters',
  'values',
  'members',
  'results',
  'message',
  'traceText',
  'errorDetails',
]);
function redactText(text, secrets, transient) {
  // Keep the marker out of subsequent matches. A process credential cannot contain NUL, but SDK text can.
  if (text.includes('\0'))
    return text
      .split('\0')
      .map((part) => redactText(part, secrets, transient))
      .join('\0');
  if (transient) for (const item of transient) text = text.replaceAll(item, '[companion value]');
  for (const secret of secrets) text = text.replaceAll(secret, '\0');
  return text.replaceAll('\0', secretMarker);
}
function redact(value, secrets, transient) {
  if (typeof value === 'string') return redactText(value, secrets, transient);
  if (!value || typeof value !== 'object') return value;
  for (const key of Object.keys(value)) {
    if (!transient && value.$type && !sdkPayload.has(key)) continue;
    value[key] = redact(value[key], secrets, transient);
  }
  return value;
}

// A plug-in might echo a credential through ITracingService, an exception or an SDK write. Scrub the
// inbound packet before any of those routes can forward a value to the store or diagnostics.
function redactPacket(packet, secrets, transient) {
  for (const field of ['message', 'exceptionDetails'])
    if (Object.hasOwn(packet, field)) packet[field] = redact(packet[field], secrets, transient);
  for (const field of ['target', 'inputParameters', 'outputParameters', 'sharedVariables'])
    if (Object.hasOwn(packet, field)) packet[field] = redact(packet[field], secrets);
  if (packet.kind === 'rpc') {
    const request = packet.method === 'Execute' ? packet.arguments[0]?.requestName : packet.method;
    if (!['Retrieve', 'RetrieveMultiple', 'RetrieveEnvironmentVariableValue'].includes(request))
      redact(packet.arguments, secrets);
  }
  return packet;
}

export function bindCompanionCredentials(scope, bindings, definitions, apps = []) {
  const values = new Map(),
    names = new Map(),
    credentials = [],
    temporaryValues = [];
  for (const { schemaName, valueId } of definitions) {
    const binding = bindings.get(schemaName);
    if (!binding || !valueId) continue;
    values.set(valueId.toLowerCase(), binding.value);
    names.set(schemaName.toLowerCase(), binding.value);
    credentials.push(binding.secret);
  }
  for (const {
    devServer: { env },
  } of apps) {
    credentials.push(
      env.MIRAGE_CLIENT_SECRET,
      env.MIRAGE_CSRF,
      env.IDENTITY_HEADER,
      env.MIRAGE_AZURE_STORAGE_CONNECTION_STRING,
      env.MIRAGE_SERVICEBUS_CONNECTION_STRING,
    );
    temporaryValues.push(
      env.MIRAGE_AUTHORITY_URL,
      env.MIRAGE_DATAVERSE_ORIGIN,
      env.MIRAGE_COMPANION_ORIGIN,
      env.MIRAGE_TENANT_ID,
      env.MIRAGE_CLIENT_ID,
    );
  }
  const secrets = companionRedactions(credentials);
  const transient = companionRedactions(temporaryValues);
  readers.set(scope, {
    revoke() {
      values.clear();
      names.clear();
    },
    sdkValue: (message, result) => sdkValue(message, result, values, names),
    redact: (message) => redactPacket(message, secrets, transient),
    traceInput: (args) => redact(structuredClone(args), secrets, transient),
  });
}
