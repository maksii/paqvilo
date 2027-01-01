// Key Vault reference semantics for Secret environment variables (type 100000005), resolved locally.
// A Secret environment variable value is a reference, never the secret:
//   /subscriptions/{sub}/resourceGroups/{rg}/providers/Microsoft.KeyVault/vaults/{vault}/secrets/{name}[/{version}]
//   https://{vault}.vault.azure.net/secrets/{name}[/{version}]
// The project `secrets` config binds a normalised `${vault}/${name}` key to where the value lives at resolve time
// (an operating-system environment variable, or a DPAPI-protected blob). Values never live in config, state,
// diagnostics, errors or /_sim payloads; describe() reports status only. No Key Vault is contacted.
import { registerSettingParser } from './setting-parser-registry.mjs';
import { secretSettings, secretsSettingParser } from './secret-settings.mjs';
import { systemClock } from './runtime-clock.mjs';
import { parseSecretReference, SECRET_TYPE } from './secret-reference.mjs';

const DATA_SOURCE_TYPE = 100000004;
const KEY_VAULT_STORE = 0;
const lower = (value) => String(value ?? '').toLowerCase();

// The `secrets` contract lives in secret-settings.mjs, so the config-load path validates it without this module.
export { secretSettings, parseSecretReference };

// Windows DPAPI, loaded only when a protected secret is read (lense/dataverse/connection.mjs refuses other hosts).
const dpapi = {
  unprotect: async (blob) => (await import('../../lense/dataverse/connection.mjs')).protectSecret(blob, true),
};

/** Resolves Key Vault references from the `secrets` config. resolve() is the only place a value is read.
 * traces: the trace store (or a getter of it, read per call): each resolve() is a secret span with the key name, purpose,
 * principal and status only, never the value (docs/design/tracing.md). */
const spanStatusOf = (status) => {
  if (status === 'resolved') return 'ok';
  return status === 'denied' ? 'denied' : 'error';
};

export function createSecretResolver({
  secrets = {},
  env = process.env,
  protect = dpapi,
  clock = systemClock.now,
  diagnostic = () => {},
  traces = null,
} = {}) {
  const settings = secretSettings(secrets);
  const now = () => {
    const value = clock();
    return value instanceof Date ? value.getTime() : Number(value);
  };
  // The status every caller shares; principal and value checks belong to resolve(). expired: whether an expired secret is read.
  const inspect = (reference, { expired = false } = {}) => {
    const parsed = parseSecretReference(reference);
    if (!parsed) return { parsed, status: 'unbound', reason: 'The value is not a Key Vault secret reference.' };
    const entry = settings[parsed.key];
    if (!entry) return { parsed, status: 'unbound', reason: `No secrets entry binds ${parsed.key}.` };
    const version = parsed.version ?? entry.versions?.current ?? null;
    const base = { parsed, entry, version, expiresOn: entry.expiresOn ?? null };
    if (entry.disabled) return { ...base, status: 'disabled', reason: `Secret ${parsed.key} is disabled.` };
    if (!expired && entry.expiresOn && Date.parse(entry.expiresOn) <= now())
      return { ...base, status: 'expired', reason: `Secret ${parsed.key} expired on ${entry.expiresOn}.` };
    if (parsed.version && lower(parsed.version) !== lower(entry.versions?.current))
      return { ...base, status: 'missing', reason: `Secret ${parsed.key} has no version ${parsed.version}.` };
    if (entry.source === 'environment' && !env[entry.variable])
      return { ...base, status: 'missing', reason: `Environment variable ${entry.variable} is not set.` };
    return { ...base, status: 'available' };
  };
  const refuse = (state, purpose) => {
    diagnostic({
      code: `SECRET_${state.status.toUpperCase()}`,
      severity: 'warning',
      key: state.parsed?.key ?? null,
      purpose: purpose ?? null,
      message: state.reason,
    });
    return { status: state.status, reason: state.reason };
  };
  const traced = async (reference, options, read) => {
    const store = typeof traces === 'function' ? traces() : traces;
    if (!store?.enabled) return read();
    const parsed = parseSecretReference(reference),
      key = parsed?.key ?? null;
    // The vault and secret name of the reference (never its value): which secret was asked for, by whom, and the outcome.
    const span = store.start({
      kind: 'secret',
      name: `Secret ${key ?? 'reference'}`,
      module: 'secrets',
      operation: 'resolve',
      attributes: {
        key,
        vault: parsed?.vault ?? null,
        secretName: parsed?.name ?? null,
        version: parsed?.version ?? null,
        purpose: options.purpose ?? null,
        principalId: options.principalId ?? null,
      },
    });
    try {
      const answer = await read();
      span.end({
        status: spanStatusOf(answer.status),
        attributes: { status: answer.status, ...(answer.version ? { resolvedVersion: answer.version } : {}) },
        ...(answer.status === 'resolved'
          ? {}
          : { error: { code: `SECRET_${answer.status.toUpperCase()}`, message: answer.reason } }),
      });
      return answer;
    } catch (error) {
      span.fail(error);
      throw error;
    }
  };
  const resolver = {
    async resolve(reference, { principalId, purpose, expired } = {}) {
      const state = inspect(reference, { expired });
      if (state.status !== 'available') return refuse(state, purpose);
      // Fail closed: an entry without an allow list is denied to everyone.
      if (!principalId || !state.entry.allow.includes(lower(principalId)))
        return refuse(
          { ...state, status: 'denied', reason: `The principal is not allowed to read ${state.parsed.key}.` },
          purpose,
        );
      let value;
      if (state.entry.source === 'environment') value = env[state.entry.variable];
      else {
        try {
          value = await protect.unprotect(state.entry.protectedValue);
        } catch {
          value = undefined;
        }
        if (!value)
          return refuse(
            {
              ...state,
              status: 'missing',
              reason: `The protected value of ${state.parsed.key} could not be read (Windows DPAPI, same user).`,
            },
            purpose,
          );
      }
      return {
        status: 'resolved',
        value,
        version: state.version,
        ...(state.expiresOn ? { expiresOn: state.expiresOn } : {}),
      };
    },
    /** Status only, never the value. */
    describe(reference) {
      const state = inspect(reference);
      return {
        bound: Boolean(state.entry),
        status: state.status,
        version: state.version ?? null,
        expiresOn: state.expiresOn ?? null,
      };
    },
    keys: () => Object.keys(settings),
  };
  const resolve = resolver.resolve;
  resolver.resolve = (reference, options = {}) => traced(reference, options, () => resolve(reference, options));
  return resolver;
}

const rowsOf = (state, logical) => state?.tables?.[logical] ?? [];
const idOf = (value) => lower(value !== null && typeof value === 'object' ? (value.id ?? value.value) : value);

/** True when a definition holds secret material: the Secret type, or a value kept in a non-Key Vault secret store. */
export const isSecretDefinition = (row) =>
  Number(row?.type) === SECRET_TYPE || Number(row?.secretstore ?? KEY_VAULT_STORE) === 1;

/** Only recognised references are safe to show, even for values imported from old snapshots. */
export const secretReferenceOf = (definition, value) => {
  if (Number(definition.secretstore ?? KEY_VAULT_STORE) !== KEY_VAULT_STORE) return null;
  return parseSecretReference(value) ? value.trim() : null;
};

/**
 * The effective environment variables, keyed by lower-case schema name. Layers, lowest first: the definition default,
 * the value row (Solution value, already merged with profile, project and _sim/persona overrides by Solution seeding and
 * the _sim PUT), then `overrides` (one map, or a list of maps applied in order) for callers that hold unseeded layers.
 * Non-secret entries: { schemaName, id, type, value }. Secret entries: { schemaName, id, type, secret: true, reference }, where
 * reference is the Key Vault reference (null when the store holds the secret itself); resolve it with the resolver.
 */
export function effectiveEnvironmentVariables(state, { overrides = [] } = {}) {
  const layers = (Array.isArray(overrides) ? overrides : [overrides]).map(
    (layer) => new Map(Object.entries(layer ?? {}).map(([name, value]) => [lower(name), value])),
  );
  const values = rowsOf(state, 'environmentvariablevalue');
  const result = {};
  for (const definition of rowsOf(state, 'environmentvariabledefinition'))
    addEffectiveEnvironmentVariable(result, definition, values, layers);
  return result;
}

function addEffectiveEnvironmentVariable(result, definition, values, layers) {
  const schemaName = definition.schemaname ?? definition.schemaName;
  if (!schemaName) return;
  const id = idOf(definition.environmentvariabledefinitionid);
  const row = values.find(
    (v) => idOf(v.environmentvariabledefinitionid ?? v._environmentvariabledefinitionid_value) === id,
  );
  let value = row ? (row.value ?? null) : (definition.defaultvalue ?? null);
  for (const layer of layers) if (layer.has(lower(schemaName))) value = layer.get(lower(schemaName));
  const type = definition.type == null ? null : Number(definition.type);
  result[lower(schemaName)] = isSecretDefinition(definition)
    ? { schemaName, id, type, secret: true, reference: secretReferenceOf(definition, value) }
    : { schemaName, id, type, value: value == null ? null : String(value) };
}

/** The workerData.environmentVariables map for server logic: lower-case schema name → text, or { secret: true }. */
export function environmentVariablePayload(state, options) {
  return Object.fromEntries(
    Object.entries(effectiveEnvironmentVariables(state, options)).map(([name, entry]) => [
      name,
      entry.secret ? { secret: true } : entry.value,
    ]),
  );
}

function siteSettingVariable(target, byId, effective) {
  const id = idOf(target);
  const schema = lower(target?.schemaName ?? id);
  return byId.get(id) ?? (Object.hasOwn(effective, schema) ? effective[schema] : null);
}

/**
 * Site settings bound to environment variables (importer `settingEnvironmentVariables`: setting name → schema name or
 * definition id). Non-secret bindings take the effective value; Secret bindings resolve through the resolver as
 * `principalId` (the portal service principal) and stay unset when no resolver exists. `secretNames` lists the
 * settings that carry resolved secrets: callers must keep them out of /_sim payloads.
 */
export async function bindSiteSettings(
  settings,
  bindings,
  effective,
  { resolver = null, principalId = null, diagnostic = () => {} } = {},
) {
  const next = { ...settings },
    secretNames = [];
  const byId = new Map(
    Object.values(effective)
      .filter((entry) => entry.id)
      .map((entry) => [entry.id, entry]),
  );
  for (const [setting, target] of Object.entries(bindings ?? {})) {
    // An environment-sourced setting never uses a stale value from the Table source.
    delete next[setting];
    const entry = siteSettingVariable(target, byId, effective);
    if (!entry) {
      diagnostic({
        code: 'SITE_SETTING_ENVIRONMENT_VARIABLE_UNMATCHED',
        severity: 'warning',
        setting,
        message: `Site setting ${setting} names an environment variable that is not imported.`,
      });
      continue;
    }
    if (entry.type === DATA_SOURCE_TYPE) {
      diagnostic({
        code: 'SITE_SETTING_ENVIRONMENT_VARIABLE_UNSUPPORTED',
        severity: 'warning',
        setting,
        message: 'Power Pages site settings do not support Data source environment variables.',
      });
      continue;
    }
    if (!entry.secret) {
      if (entry.value !== null) next[setting] = entry.value;
      continue;
    }
    secretNames.push(setting);
    const answer = resolver
      ? await resolver.resolve(entry.reference, { principalId, purpose: `site-setting:${setting}` })
      : { status: 'unbound' };
    if (answer.status === 'resolved') next[setting] = answer.value;
    else {
      diagnostic({
        code: 'SITE_SETTING_SECRET_UNRESOLVED',
        severity: 'warning',
        setting,
        message: `Site setting ${setting} is bound to a Secret environment variable that is ${answer.status}.`,
      });
    }
  }
  return { settings: next, secretNames };
}

// The config-key registry validates `secrets` through this module once it is loaded; an absent key stays absent.
registerSettingParser('secrets', secretsSettingParser);
