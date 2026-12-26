// /_sim/api/environment administration shared by both hosts: environment variable definitions with their local values
// and secret reference status, local overrides (PATCH in bulk or PUT/DELETE by schema name) and the deployment profile
// selection (PUT /environment/profiles). A host passes `environment`; a piece it cannot serve answers { supported: false, reason }.
import { sameToken } from './admin-origin.mjs';
import { closeMatches } from './close-matches.mjs';
import { changeWithBody } from './http-body.mjs';
import { isSecretDefinition, parseSecretReference, secretReferenceOf } from './secret-resolver.mjs';
import { sourceRecordId } from './source-record-id.mjs';

const TABLES = { definition: 'environmentvariabledefinition', value: 'environmentvariablevalue' };
const ROUTE = /^\/(?:_sim|__sim)\/api(\/environment(?:\/.*)?)$/;
/** The /_sim/api prefixes this router answers (status `routes`). */
export const routes = Object.freeze(['/environment']);
const key = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
const lookupId = (value) => key(value && typeof value === 'object' ? (value.id ?? value.value) : value);
const fail = (message, status = 400, code = 'INVALID_REQUEST') => Object.assign(new Error(message), { status, code });
const mappingOf = (store, entity) => {
  try {
    return store.resolveMapping(entity);
  } catch {
    return null;
  }
};

/**
 * Environment variable definitions joined with their current local values. Secret rows never carry a value: a Key Vault
 * Secret shows its reference and the resolver's describe() status; a value kept in a secret store (secretstore 1) shows nothing.
 * secrets: the organization's secret resolver (api.secrets) or null.
 */
export function environmentVariableTable(store, { secrets = null } = {}) {
  const definitionMapping = mappingOf(store, TABLES.definition),
    valueMapping = mappingOf(store, TABLES.value);
  if (!definitionMapping) return { available: false, valuesMapped: Boolean(valueMapping), definitions: [] };
  const tables =
    store.snapshot({ tables: [definitionMapping.logicalName, ...(valueMapping ? [valueMapping.logicalName] : [])] })
      .tables ?? {};
  const values = valueMapping ? (tables[valueMapping.logicalName] ?? []) : [];
  const overrides = store.state.simulator?.environmentVariables ?? {};
  // Preserve the first matching value in either lookup representation without rescanning all values per definition.
  const byDefinition = new Map();
  for (const row of values) {
    for (const candidate of [row.environmentvariabledefinitionid, row._environmentvariabledefinitionid_value]) {
      const id = lookupId(candidate);
      if (id && !byDefinition.has(id)) byDefinition.set(id, row);
    }
  }
  return {
    available: true,
    valuesMapped: Boolean(valueMapping),
    definitions: (tables[definitionMapping.logicalName] ?? []).map((row) => {
      const definitionId = key(row[definitionMapping.idColumn]);
      const current = byDefinition.get(definitionId);
      const secret = isSecretDefinition(row);
      const candidate = current ? current.value : row.defaultvalue;
      const reference = secret ? secretReferenceOf(row, candidate) : null;
      return {
        id: definitionId,
        schemaName: row.schemaname ?? row.schemaName ?? null,
        displayName: row.displayname ?? row.displayName ?? row.schemaname ?? null,
        type: row.type ?? null,
        defaultValue: secret ? null : (row.defaultvalue ?? null),
        description: row.description ?? null,
        secret,
        valueId: current ? key(current[valueMapping.idColumn]) : null,
        ...(secret
          ? {
              reference,
              secretStatus: secrets
                ? secrets.describe(reference)
                : { bound: false, status: 'not-configured', version: null, expiresOn: null },
            }
          : { value: current?.value ?? null, effectiveValue: current?.value ?? row.defaultvalue ?? null }),
        overridden: Object.hasOwn(overrides, row.schemaname ?? row.schemaName ?? ''),
      };
    }),
  };
}

// Every unknown name at once, each with the definitions it was probably meant to name. Never a value.
function assertDefined(names, definitions, owner) {
  const missing = names.filter((name) => !definitions.has(name));
  if (!missing.length) return;
  const listed = missing.map((name) => {
    const matches = closeMatches(name, definitions.keys());
    const hint = matches.length ? ` (close matches: ${matches.join(', ')})` : '';
    return `'${name}'${owner(name)}${hint}`;
  });
  throw fail(
    `Environment variable definition not found: ${listed.join(', ')}. The selected Solutions must contain the definition.`,
    404,
  );
}

// A Secret definition holds a Key Vault reference, never the secret itself (the resolver reads the value at use).
function assertReference({ schemaName, secret }, value, owner) {
  if (secret && value !== null && !parseSecretReference(value))
    throw fail(
      `The Secret environment variable '${schemaName}'${owner(schemaName)} takes a Key Vault secret reference, not a plain value.`,
      400,
      'SecretValueNotAccepted',
    );
}

function writeValue(rows, valueMapping, definition, value) {
  const index = definition.valueId
    ? rows.findIndex((row) => key(row[valueMapping.idColumn]) === definition.valueId)
    : -1;
  if (value === null) {
    if (index >= 0) rows.splice(index, 1);
  } else if (index >= 0) rows[index] = { ...rows[index], value };
  // The id Solution seeding gives this definition's value, so re-seeding merges into this row instead of adding a second.
  else
    rows.push({
      [valueMapping.idColumn]: sourceRecordId(TABLES.value, definition.schemaName),
      schemaname: definition.schemaName,
      value,
      environmentvariabledefinitionid: definition.id,
    });
}

/**
 * Validate the whole edit against the current definitions before changing any rows. Re-run on the fresh snapshot
 * inside a portal rebase, or directly in the standalone store transaction. Keep overrides across Solution re-seeding.
 * `owner(name)` is what an error adds behind a name: who set it, when that is not the caller.
 */
export function applyEnvironmentOverrides(store, state, values, { baselineRows = [], owner = () => '' } = {}) {
  const entries = Object.entries(values);
  if (entries.some(([, value]) => value !== null && typeof value !== 'string'))
    throw fail('Environment variable values are text, or null to remove the local value.');
  const valueMapping = mappingOf(store, TABLES.value);
  const table = environmentVariableTable(store);
  if (!table.available || !valueMapping)
    throw fail(
      'Environment variable tables are not available in this runtime state.',
      409,
      'ENVIRONMENT_VARIABLES_UNAVAILABLE',
    );
  const definitions = new Map(table.definitions.map((item) => [item.schemaName, item]));
  assertDefined(Object.keys(values), definitions, owner);
  for (const [name, value] of entries) assertReference(definitions.get(name), value, owner);

  const rows = (state.tables[valueMapping.logicalName] ??= []);
  const baseline = new Map(baselineRows.map((row) => [row.schemaname, row.value]));
  const overrides = new Map(Object.entries(state.simulator.environmentVariables ?? {}));
  for (const [name, value] of entries) {
    if (value === null) overrides.delete(name);
    else overrides.set(name, value);
    writeValue(rows, valueMapping, definitions.get(name), value ?? baseline.get(name) ?? null);
  }
  state.simulator.environmentVariables = Object.fromEntries(overrides);
}

function batchValues({ values, ...extra }) {
  if (
    !values ||
    typeof values !== 'object' ||
    Array.isArray(values) ||
    !Object.keys(values).length ||
    Object.keys(extra).length
  )
    throw fail('Expected a non-empty values object keyed by environment variable schema name.');
  return values;
}

function decodeSchemaName(name) {
  try {
    return decodeURIComponent(name);
  } catch {
    throw fail('Administration identifier has invalid URL encoding.');
  }
}

export const NO_DEPLOYMENT_PROFILES = 'No deploymentProfiles are configured for this runtime.';
/** The 501 of a host that cannot select a deployment profile, with its reason. */
export const profilesUnavailable = (reason = 'This host does not switch deployment profiles.') =>
  fail(reason, 501, 'NotImplemented');

/**
 * environment: { definitions(), profiles(), setOverrides(values), selectProfile?(body) → summary,
 * selectProfileUnsupported?() → the reason a host without selectProfile gives, extra?() → host fields of GET /environment }.
 * profiles() may answer { supported: false, reason }; a missing selectProfile answers 501 `NotImplemented`.
 * Errors are thrown with { status, code } for the host's error handler. Resolves true when it answered.
 */
export function createEnvironmentRoutes({
  csrf,
  change,
  json,
  jsonObjectBody,
  jsonBody = jsonObjectBody,
  environment,
}) {
  return async (req, res, url) => {
    const match = ROUTE.exec(url.pathname);
    if (!match) return false;
    const relative = match[1],
      method = req.method;
    if (!['GET', 'HEAD'].includes(method)) {
      if (!sameToken(req.headers['x-sim-csrf'], csrf())) throw fail('Missing simulator CSRF token.', 403);
    }
    if (relative === '/environment' && method === 'GET') {
      json(res, 200, {
        ...(await environment.extra?.()),
        profileSelection: environment.profiles(),
        environmentVariables: environment.definitions(),
      });
      return true;
    }
    if (relative === '/environment/profiles' && method === 'PUT') {
      // A JSON object, or null, which removes the pin. Any other body is refused before the host says what it can do.
      const read = async () => {
        const body = await jsonBody(req);
        if (body !== null && (typeof body !== 'object' || Array.isArray(body)))
          throw fail('Request body must be a JSON object.');
        return body;
      };
      if (!environment.selectProfile) {
        await read();
        // Why this host cannot switch: its own reason, never the profile summary.
        throw profilesUnavailable(environment.selectProfileUnsupported?.());
      }
      await changeWithBody(change, read, async (readBody) =>
        json(res, 200, await environment.selectProfile(readBody())),
      );
      return true;
    }
    if (relative === '/environment/variables' && method === 'PATCH') {
      await changeWithBody(
        change,
        () => jsonObjectBody(req),
        async (readBody) => {
          await environment.setOverrides(batchValues(readBody()));
          json(res, 200, { environmentVariables: environment.definitions() });
        },
      );
      return true;
    }
    const variable = /^\/environment\/variables\/([^/]+)$/.exec(relative);
    if (variable && (method === 'PUT' || method === 'DELETE')) {
      const schemaName = decodeSchemaName(variable[1]);
      const read = async () => (method === 'DELETE' ? { value: null } : jsonObjectBody(req));
      await changeWithBody(change, read, async (readBody) => {
        const { value } = readBody();
        await environment.setOverrides({ [schemaName]: value });
        json(
          res,
          200,
          environment.definitions().definitions.find((item) => item.schemaName === schemaName),
        );
      });
      return true;
    }
    return false;
  };
}
