// Organization services independent of HTTP, portal rendering and transport authentication.
import { randomUUID } from 'node:crypto';
import {
  createPrincipals,
  ensureSecurityModel,
  refreshSolutionSecurity,
  seedMappings as seedSecurityMappings,
  stampSeededOwnership,
  uuidV5,
} from './dataverse-security.mjs';
import { apiRelationships, applyCustomColumns, restoreApiRelationships } from './dataverse-custom-columns.mjs';
import { isRemovedMapping } from './solution-data.mjs';
import { createMetadataService, objectTypeCode as typeCodeOf } from './dataverse-metadata.mjs';
import { bindGlobalMetadataEpoch, globalMetadataVersion } from './metadata-version.mjs';
import { createChangeLog } from './dataverse-changes.mjs';
import { hashSecret, verifySecret } from './dataverse-auth.mjs';
import { seedManagedIdentityMapping, seedManagedIdentityRows } from './dataverse-managed-identity.mjs';
import { pagedRecordsOf } from './record-tables.mjs';
import { completeMembershipMappings } from './site-tables.mjs';
import { untrackedEntries } from './state-tracking.mjs';
import { identityOf } from './object-identity.mjs';
import { createOperationRegistry } from './dataverse-operations.mjs';
import { createServiceProtection } from './dataverse-limits.mjs';
import { mergedGlobalOptionSets, fieldsWithStandard } from './dataverse-standard.mjs';
import { contextUrl } from './dataverse-odata.mjs';
import { DataError } from './data-error.mjs';
import { readDefinitions } from './dataverse-definition-privileges.mjs';
import { EXTENSIONS } from './dataverse-extensions.mjs';
import { besideWaitingStep, ownsChange, runOwned, runAtomic } from './dataverse-transaction-context.mjs';
import { clockFunction, realNow, storeScheduler, systemClock, systemIds, tokenNow } from './runtime-clock.mjs';
import { collectPackExport } from './pack-exports.mjs';
import { currentMetadataDocument } from './dataverse-metadata-document.mjs';
import { createCounters } from './runtime-counters.mjs';
import {
  QUEUE_MESSAGE_MAPPING,
  QUEUE_MESSAGE_TABLE,
  QUEUE_SEQUENCE_MAPPING,
  QUEUE_SEQUENCE_TABLE,
} from './message-bus.mjs';
import {
  QUEUE_RULE_MAPPING,
  QUEUE_RULE_TABLE,
  QUEUE_SESSION_MAPPING,
  QUEUE_SESSION_TABLE,
} from './message-bus-sessions.mjs';
import { OUTBOX_MAPPING, OUTBOX_TABLE } from './outbox.mjs';
import { FLOW_RUN_TABLE } from './flow-runs.mjs';

const ZERO_GUID = '00000000-0000-0000-0000-000000000000';
// The organization's internal tables (the one registration seam): table -> its own mapping, or null for a standard table
// whose mapping the standard metadata supplies. The organization composes them in its startup transaction, before any
// simulation level captures the schema, so the first message, outbox capture or flow run writes rows, never the schema.
// Async operations (asyncoperation) are a seeded security-model table already.
const INTERNAL_TABLE_MAPPINGS = Object.freeze({
  [QUEUE_MESSAGE_TABLE]: QUEUE_MESSAGE_MAPPING,
  [QUEUE_SEQUENCE_TABLE]: QUEUE_SEQUENCE_MAPPING,
  [QUEUE_SESSION_TABLE]: QUEUE_SESSION_MAPPING,
  [QUEUE_RULE_TABLE]: QUEUE_RULE_MAPPING,
  [OUTBOX_TABLE]: OUTBOX_MAPPING,
  [FLOW_RUN_TABLE]: null,
});
/** The internal table names, for the persistence layer (runtime-owned rows at every simulation level). */
export const INTERNAL_TABLES = Object.freeze(Object.keys(INTERNAL_TABLE_MAPPINGS));
function composeInternalTables(store) {
  for (const [table, mapping] of Object.entries(INTERNAL_TABLE_MAPPINGS)) {
    if (mapping) store.state.mappings[table] ??= structuredClone(mapping);
    store.state.tables[table] ??= [];
  }
}
const DATAVERSE_NAMESPACE = uuidV5('6ba7b811-9dad-11d1-80b4-00c04fd430c8', 'paqvilo-dataverse');
// The origin of the organization's SOAP endpoints: a Dataverse host <name>.<region>.dynamics.com serves them on
// <name>.api.<region>.dynamics.com (live operations-functions RetrieveCurrentOrganization.success); any other origin
// serves them itself.
export function organizationServiceOrigin(origin) {
  const match = /^(https:\/\/[^./]+)\.((?!api\.)[^/]+\.dynamics\.com)$/i.exec(String(origin));
  return match ? `${match[1]}.api.${match[2]}` : origin;
}

export const dataverseOrganizationId = (settings) =>
  (settings.organizationId ?? uuidV5(DATAVERSE_NAMESPACE, `${settings.uniqueName}:organization`)).toLowerCase();
function seedRegistrations(store, settings, ids, clock) {
  const dv = (store.state.dataverse ??= {});
  Object.assign(dv, {
    tenantId: ids.tenantId,
    organizationId: ids.organizationId,
    uniqueName: settings.uniqueName,
    friendlyName: settings.friendlyName,
    version: settings.version,
    environmentId: ids.environmentId,
    datacenterId: ZERO_GUID,
    geo: 'NA',
  });
  dv.applications ??= [];
  for (const app of settings.applications ?? []) {
    const registration = {
      publicClient: app.publicClient ?? false,
      redirectUris: app.redirectUris ?? [],
      spaRedirectUris: app.spaRedirectUris ?? [],
      // Stored as configured (short names); dataverse-settings grantAllowed maps them at the token endpoint.
      allowedGrants: app.allowedGrants,
      federatedCredentials: app.federatedCredentials ?? [],
    };
    let entry = dv.applications.find((item) => String(item.appId).toLowerCase() === app.appId);
    if (!entry) {
      entry = {
        appId: app.appId,
        displayName: app.displayName,
        createdOn: new Date(clock()).toISOString(),
        secrets: [],
        certificates: [],
        ...registration,
      };
      dv.applications.push(entry);
    } else Object.assign(entry, registration);
    entry.secrets ??= [];
    const secret = app.secretEnvironmentVariable ? process.env[app.secretEnvironmentVariable] : undefined;
    if (!secret) continue;
    const existing = entry.secrets.find((item) => verifySecret(secret, item));
    // A three-character hint would disclose a short local fixture credential, including on a reseed.
    const hint = secret.length > 3 ? secret.slice(0, 3) : null;
    if (!existing) entry.secrets.push({ id: randomUUID(), ...hashSecret(secret), hint, expiresOn: null });
    else if (existing.hint === secret) existing.hint = null;
  }
}

/**
 * The configured applications that no client can sign in with: the environment variable that holds their secret is not set,
 * and they have no other credential (a stored secret or certificate, a federated credential, a public client). Each item
 * names the application and the variable, never a value.
 */
export function unsetApplicationSecrets(settings, dataverse) {
  if (!settings.enabled) return [];
  return (settings.applications ?? [])
    .filter((app) => {
      const variable = app.secretEnvironmentVariable;
      if (!variable || process.env[variable] || app.publicClient) return false;
      const stored = (dataverse?.applications ?? []).find((item) => String(item.appId).toLowerCase() === app.appId);
      return ![app.federatedCredentials, stored?.federatedCredentials, stored?.secrets, stored?.certificates].some(
        (credentials) => credentials?.length,
      );
    })
    .map(({ appId, displayName, secretEnvironmentVariable }) => ({
      code: 'DATAVERSE_APPLICATION_SECRET_UNSET',
      severity: 'warning',
      appId,
      secretEnvironmentVariable,
      message: `Dataverse application '${displayName}' (${appId}) has no client secret: the environment variable ${secretEnvironmentVariable} is not set. Set it before the start, or its token requests are refused.`,
    }));
}

// The providers object: every key present, each a provider or null.
const PROVIDER_KEYS = [
  'storage',
  'messaging',
  'azureEndpoints',
  'outbox',
  'connectors',
  'secrets',
  'serviceFixtures',
  'powerFx',
  'localServices',
];
const providersOf = (providers = {}) =>
  Object.freeze(Object.fromEntries(PROVIDER_KEYS.map((key) => [key, providers?.[key] ?? null])));

/** The diagnostic sink extensions get. While held (install, reseed), repeated `*_NOT_SIMULATED` diagnostics of one code
 * become one summary with the tables they name; other diagnostics pass straight through. */
function extensionDiagnostics(forward) {
  let held = null;
  const sink = (entry) => {
    if (held && String(entry?.code ?? '').endsWith('_NOT_SIMULATED')) {
      held.set(entry.code, [...(held.get(entry.code) ?? []), entry]);
      return;
    }
    forward(entry);
  };
  sink.hold = () => {
    held ??= new Map();
  };
  sink.flush = () => {
    const groups = held;
    held = null;
    for (const [code, entries] of groups ?? []) {
      if (entries.length === 1) {
        forward(entries[0]);
        continue;
      }
      const tables = [
        ...new Set(entries.map((entry) => entry.table ?? entry.entity ?? entry.logicalName).filter(Boolean)),
      ].sort(/* NOSONAR: preserve default string coercion */);
      const tableScope = tables.length ? ` for ${tables.length} tables` : '';
      forward({
        code,
        severity: entries[0].severity ?? 'info',
        count: entries.length,
        tables,
        message: `${entries.length} ${code} diagnostics${tableScope}; the first: ${entries[0].message ?? code}`,
      });
    }
  };
  return sink;
}

function maxRowVersion(state) {
  let max = 0;
  for (const [, rows] of untrackedEntries(state.tables ?? {})) {
    const stored = pagedRecordsOf(rows);
    if (stored) {
      max = Math.max(max, stored.maximumVersion());
      continue;
    }
    for (const row of Array.isArray(rows) ? rows : []) {
      const version = Number(row?.versionnumber);
      if (Number.isSafeInteger(version) && version > max) max = version;
    }
  }
  return max;
}

// A table that the Solutions no longer define is the platform's again. Takes the mappings their removal left out of the
// state while the platform seeds its own. Answers what ends that: a table the platform has none for gets its mapping back.
function setRemovedMappingsAside(state) {
  const removed = Object.entries(state.mappings ?? {}).filter(([, mapping]) => isRemovedMapping(mapping));
  const created = removed.length ? apiRelationships(state.mappings) : [];
  for (const [logical] of removed) delete state.mappings[logical];
  return () => {
    for (const [logical, mapping] of removed) {
      state.mappings[logical] ??= mapping;
      // A column that a data pack declared stays with the platform's own ones.
      if (mapping.fields) state.mappings[logical].fields = { ...mapping.fields, ...state.mappings[logical].fields };
    }
    // The columns and relationships the metadata API added to such a table belong to the mapping it has now.
    if (removed.length) applyCustomColumns(state);
    restoreApiRelationships(state.mappings, created);
  };
}

export async function createOrganizationRuntime(options) {
  let organization;
  try {
    // All registration/security/extension seeders join this private startup
    // transaction. Otherwise each installer clones and checkpoints the complete
    // business dataset, even during an unchanged-state restart. No listener is
    // published until this commits; failed composition restores the old state.
    const compose = async () => (organization = await composeOrganizationRuntime(options));
    const composed = options.initializing
      ? await options.store.initialize(compose, { deferSave: options.deferSave })
      : await options.store.transact(compose, { isolated: true, cloneResult: false, skipSaveIfUnchanged: true });
    // Saved work never starts inside the composition: its save lets jobs run before the caller's steps and runners exist.
    // A runtime host passes `resume: false` and resumes at the end of its own start.
    if (options.resume !== false) composed.resume();
    return composed;
  } catch (error) {
    if (organization) await organization.close().catch(() => {});
    else {
      const pending = pendingSchedulers.get(options.store);
      pendingSchedulers.delete(options.store);
      if (pending) releaseOrganizationScheduler(pending);
    }
    throw error;
  }
}

// Schedulers an organization opened, with the number of open organizations using each (composeOrganizationRuntime).
const organizationSchedulers = new WeakMap();
// Schedulers opened by a composition that has not returned yet (store → scheduler), released if that composition throws.
const pendingSchedulers = new WeakMap();
const releaseOrganizationScheduler = (scheduler) => {
  const users = organizationSchedulers.get(scheduler) - 1;
  organizationSchedulers.set(scheduler, users);
  if (!users) scheduler.close();
};

async function composeOrganizationRuntime({
  store,
  settings,
  change = (fn) => fn(),
  schema = () => null,
  metadataFields = () => undefined,
  metadataSnapshot,
  reloadSources = async () => {},
  readMetadata = (fn) => fn(),
  sourcesKey = null,
  clock: clockOption,
  ids: idsOption,
  scheduler: schedulerOption,
  records = null,
  log = () => {},
  extensions = EXTENSIONS,
  providers = null,
  packs = [],
  secrets = undefined,
  diagnostic = () => {},
}) {
  // One clock, id and scheduler source (runtime-clock.mjs) for the store and the API: an option replaces the store's default,
  // otherwise the store's own drives the API too.
  const { clock, tokenClock, elapsedClock, ids, scheduler, ownsScheduler } = configureOrganizationRuntime(
    store,
    clockOption,
    idsOption,
    schedulerOption,
  );
  // Standard table columns under the Solution's own fields; the records and TDS layers both read this.
  const solutionFields = metadataFields;
  metadataFields = (logical) => fieldsWithStandard(store, logical, solutionFields(logical));
  const tenantId = (settings.tenantId ?? uuidV5(DATAVERSE_NAMESPACE, `${settings.uniqueName}:tenant`)).toLowerCase();
  const organizationId = dataverseOrganizationId(settings);
  const environmentId = settings.environmentId ?? `Default-${tenantId}`;

  const securitySettings = organizationSecuritySettings(settings, organizationId, tenantId);
  const registerApplications = () =>
    store.transact(() => {
      seedRegistrations(store, settings, { tenantId, organizationId, environmentId }, clock);
      seedManagedIdentityRows(store, {
        tenantId,
        identities: [...(settings.managedIdentities ?? []), ...(store.state.dataverse.managedIdentities ?? [])],
      });
    });
  // Seeded rows get the creator and owner columns a create records (stampSeededOwnership), once SYSTEM exists.
  const stampSeededRows = () => stampSeededOwnership(store, securitySettings, { schema });
  const seedSecurity = async () => {
    const seeded = await withSeededOrganization(store, organizationId, () =>
      ensureSecurityModel(store, securitySettings, { schema }),
    );
    await stampSeededRows();
    return seeded;
  };
  const restoreRemovedMappings = setRemovedMappingsAside(store.state);
  await change(registerApplications);
  const unsetSecrets = () => unsetApplicationSecrets(settings, store.state.dataverse);
  for (const finding of unsetSecrets()) diagnostic(finding);
  await change(() => store.transact(() => composeInternalTables(store)));
  await change(seedSecurity);
  // Record writes from inside a $batch skip `change` (see inBatch); other record writes use the caller's change.
  // The slot owner is marked (runOwned), so a nested recordChange from inside the slot (a message handler called by a flow
  // run, a plug-in writing through the SDK) joins it instead of waiting on itself.
  // A request that arrives while a CLR step waits for its service does not take the slot: the step's write holds it.
  const recordChange = (fn) => {
    if (ownsChange()) return fn();
    const owned = () => runOwned(fn);
    return besideWaitingStep(store, owned) ?? change(owned);
  };

  // The exported type code of a table, else the stable local one.
  const tableTypeCode = (logical) =>
    store.state.mappings[logical]?.dataverseMetadata?.ObjectTypeCode ?? typeCodeOf(logical);
  const principals = createPrincipals(store, { organizationId, tenantId, objectTypeCode: tableTypeCode, schema });
  // Extension operations (dataverse-operations.mjs) answer before the built-in functions and actions.
  const operations = createOperationRegistry({ store });
  const stateKey = (revision = store.dataRevision()) =>
    `${revision}|${identityOf(store.state)}|${Object.keys(store.state.mappings).length}`;
  /**
   * A key for what a read of the organization can depend on besides the clock: every commit, and what the host names of its
   * sources and operation modes. A transaction that is open elsewhere does not change it, and its changes are not committed
   * yet, so nothing read beside it may be kept (store.transactionPending). null inside a transaction, which reads its own
   * changes, and for a host that names no sources.
   */
  const readRevision = (revision) =>
    sourcesKey && !store.inTransaction() ? `${stateKey(revision)}|${sourcesRevision()}` : null;
  // The part of that key which no commit brings: the sources and the operation modes.
  const sourcesRevision = () => `${identityOf(schema())}|${sourcesKey().map(identityOf).join('.')}`;
  // The same for what is read of the definitions alone, which a write of business rows leaves as they are.
  const definitionsRevision = () => readRevision(store.definitionsRevision());
  const metadata = createMetadataService({
    organizationId,
    clock,
    observedMetadataVersion: () => store.observed?.webApiGlobalMetadataVersion,
    lcid: settings.localeId,
    schema,
    // Private provider rows are composed before metadata capture, but are not organization entities.
    // Keep standard internal tables (the null registrations) visible through their normal metadata.
    mappings: () =>
      Object.fromEntries(
        Object.entries(store.state.mappings).filter(
          ([name]) => !(Object.hasOwn(INTERNAL_TABLE_MAPPINGS, name) && INTERNAL_TABLE_MAPPINGS[name]),
        ),
      ),
    mapping: (logical) => {
      if (Object.hasOwn(INTERNAL_TABLE_MAPPINGS, logical) && INTERNAL_TABLE_MAPPINGS[logical]) return null;
      return Object.hasOwn(store.state.mappings, logical) ? store.state.mappings[logical] : null;
    },
    virtualTables: () => store.virtualTables?.() ?? {},
    globalOptionSets: () => mergedGlobalOptionSets(store.state),
    managedProperties: () => store.state.dataverse?.managedProperties,
    deletedChoices: () => store.state.dataverse?.deletedChoices ?? [],
    changeLog: () => store.state.dataverse?.metadataLog ?? [],
    extraCsdl: () => operations.csdlFragments(),
    // Commits advance dataRevision; a replaced state or a table added outside a commit changes the other parts.
    // A replaced state (restore, reset) never reuses a cached derivation: its object has another number.
    revision: () => stateKey(),
    definitionsRevision,
    settled: () => !store.transactionPending(),
  });
  // One change log per API: the record handlers read it, a rolled-back changeset rewinds it and a reset expires its tokens.
  const changes = createChangeLog(store, { clock });
  const { createRecordHandlers, createRecordHooks } = await import('./dataverse-records.mjs');
  const recordHooks = createRecordHooks();
  // fieldSecurity is read per request: the fls extension sets api.fieldSecurity when it installs, after the handlers exist.
  const recordHandlers =
    records ??
    createRecordHandlers({
      store,
      change: recordChange,
      principals,
      metadata,
      metadataFields,
      objectTypeCode: tableTypeCode,
      clock,
      changes,
      hooks: recordHooks,
      fieldSecurity: () => api.fieldSecurity,
      definitionsRevision,
    });

  // Extensions get the registry, the routes and the api object; security is re-seeded after they install, so tables
  // they seed get privileges and role grants (seedSecurity is idempotent).
  const routes = [];
  // Shared by the HTTP router and the TDS endpoint, so both admit requests against the same windows. They count in the
  // time that passes on the computer: a client waits out its Retry-After there, also while the server time stands still.
  const limits = createServiceProtection({ ...settings.serviceProtection, clock: elapsedClock });
  const api = {
    store,
    change: recordChange,
    registry: operations,
    principals,
    metadata,
    metadataFields,
    metadataSnapshot,
    reloadSources,
    readMetadata,
    readRevision: () => readRevision(),
    sourcesRevision,
    records: recordHandlers,
    recordHooks,
    settings,
    schema,
    changes,
    clock,
    ids,
    scheduler,
    limits,
    // What the extensions start again after a restart (resume below).
    savedWork: [],
    tdsPort: null,
    log,
    addRoute: (match, handler, { anonymous = false } = {}) => {
      routes.push({ match, handler, anonymous });
    },
    // A changeset or a SOAP transaction runs fn as one unit against this api's store and change log (see runAtomic).
    runAtomic: (fn, options) => runAtomic(api, fn, options),
    dataRevision: () => store.dataRevision?.(),
    // Host providers (organization-host.mjs) and the runtime's packs, set before any extension installs.
    // An explicit `secrets` resolver option wins over providers.secrets; api.secrets stays its alias for the message handlers.
    providers: providersOf(secrets === undefined ? providers : { ...providers, secrets }),
    packs,
    packExport: (name) => collectPackExport(packs, name),
    diagnostic: extensionDiagnostics(diagnostic),
  };
  api.secrets = api.providers.secrets;
  // The plug-in SDK bridge holds only the store; it reaches the organization's message services (metadata, version) through
  // the store's record entries (plugin-sdk-messages.mjs organizationApiOf).
  Object.defineProperty(recordHandlers, 'organizationApi', { value: api, configurable: true });
  // Metadata functions over the metadata service's response builders.
  const metadataFunction = (name, respond, csdl) =>
    operations.register({
      name,
      kind: 'function',
      binding: 'unbound',
      csdl,
      handle: (c) => {
        const response = readDefinitions({ principals }, c.user, 'EntityDefinitions', () => respond(c.params));
        // A table looked up by its MetadataId alone names the id and the metadata version.
        if (!response && name === 'RetrieveEntity' && c.params?.LogicalName == null)
          throw new DataError(
            `Could not find an entity with name  and id ${c.params?.MetadataId} (${globalMetadataVersion(store)}).`,
            404,
            'NotFound',
            { innerCode: '0x80040217' },
          );
        if (!response) throw new DataError(`${name} does not find the requested metadata.`, 404, 'NotFound');
        return {
          status: 200,
          body: {
            '@odata.context': contextUrl(c.origin, c.version, `Microsoft.Dynamics.CRM.${name}Response`),
            ...response,
          },
        };
      },
    });
  // The response property types (ComplexEntityMetadata, ComplexAttributeMetadata) are assumed; the EntityFilters flags are
  // Edm.Int32 here, not the mscrm enum.
  metadataFunction(
    'RetrieveEntity',
    (p) => metadata.httpEntityResponse(p.LogicalName ?? p.MetadataId ?? null, p.EntityFilters ?? null),
    `<ComplexType Name="RetrieveEntityResponse">
  <Property Name="EntityMetadata" Type="mscrm.ComplexEntityMetadata" />
</ComplexType>
<Function Name="RetrieveEntity">
  <Parameter Name="EntityFilters" Type="Edm.Int32" />
  <Parameter Name="LogicalName" Type="Edm.String" />
  <Parameter Name="MetadataId" Type="Edm.Guid" />
  <Parameter Name="RetrieveAsIfPublished" Type="Edm.Boolean" />
  <ReturnType Type="mscrm.RetrieveEntityResponse" Nullable="false" />
</Function>`,
  );
  // The organization's own table definitions (dataverseMetadataDocument.entityDefinitions) answer RetrieveAllEntities while
  // the organization is at the document's metadata version and the filter asks for no collection: each in the member order
  // of the function's answer, its collections empty (live operations-functions RetrieveAllEntities.success).
  const suppliedEntities = (filters) => {
    const current = currentMetadataDocument(api.metadataDocument, metadata.etag());
    const [own] = metadata.entities();
    if (!current?.entityDefinitions || !own) return null;
    const template = metadata.httpEntityResponse(own.LogicalName, filters)?.EntityMetadata;
    if (!template || Object.values(template).some((value) => Array.isArray(value) && value.length)) return null;
    return current.entityDefinitions.map((definition) =>
      Object.fromEntries(
        Object.entries(template).map(([name, value]) => [name, Array.isArray(value) ? [] : (definition[name] ?? null)]),
      ),
    );
  };
  metadataFunction(
    'RetrieveAllEntities',
    (p) => ({
      Timestamp: String(globalMetadataVersion(store)),
      EntityMetadata:
        suppliedEntities(p.EntityFilters ?? null) ??
        metadata
          .entities()
          .map((e) => metadata.httpEntityResponse(e.LogicalName, p.EntityFilters ?? null).EntityMetadata),
    }),
    `<ComplexType Name="RetrieveAllEntitiesResponse"><Property Name="EntityMetadata" Type="Collection(mscrm.ComplexEntityMetadata)" /><Property Name="Timestamp" Type="Edm.String" /></ComplexType>
<Function Name="RetrieveAllEntities"><Parameter Name="EntityFilters" Type="Edm.Int32" /><Parameter Name="RetrieveAsIfPublished" Type="Edm.Boolean" /><ReturnType Type="mscrm.RetrieveAllEntitiesResponse" Nullable="false" /></Function>`,
  );
  metadataFunction(
    'RetrieveAttribute',
    (p) => metadata.retrieveAttributeResponse(p.EntityLogicalName ?? null, p.LogicalName ?? p.MetadataId ?? null),
    `<ComplexType Name="RetrieveAttributeResponse">
  <Property Name="AttributeMetadata" Type="mscrm.ComplexAttributeMetadata" />
</ComplexType>
<Function Name="RetrieveAttribute">
  <Parameter Name="EntityLogicalName" Type="Edm.String" />
  <Parameter Name="LogicalName" Type="Edm.String" />
  <Parameter Name="MetadataId" Type="Edm.Guid" />
  <ReturnType Type="mscrm.RetrieveAttributeResponse" Nullable="false" />
</Function>`,
  );
  const installed = [];
  let closed;
  const close = () =>
    (closed ??= (async () => {
      const results = await Promise.allSettled(
        installed.map((extension) => Promise.resolve().then(() => extension.close?.(api))),
      );
      try {
        await recordHandlers.close?.();
      } finally {
        changes.close();
        if (ownsScheduler) releaseOrganizationScheduler(scheduler);
      }
      const failures = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
      if (failures.length) throw new AggregateError(failures, 'Organization extension cleanup failed.');
    })());
  // What the organization and its extensions add to the mappings that an import of the Solutions replaced or removed.
  // `state` can be a state that is not in force yet.
  const seedMappings = (state) => {
    const store = { state };
    const restore = setRemovedMappingsAside(state);
    completeMembershipMappings(state);
    seedManagedIdentityMapping(store);
    seedSecurityMappings(store);
    const view = Object.create(api, { store: { value: store } });
    for (const extension of extensions) extension.seedMappings?.(view);
    restore();
  };
  try {
    api.diagnostic.hold();
    for (const extension of extensions) {
      if (typeof extension?.install !== 'function')
        throw new Error('A Dataverse API extension needs an install(api) function.');
      // An installer may allocate resources before it fails. Give it the same
      // cleanup opportunity as successfully installed extensions.
      installed.push(extension);
      // The runtime's diagnostic sink; pack overrides and providers come from api.packExport / api.providers.
      await extension.install(api, { diagnostic: api.diagnostic });
    }
    api.diagnostic.flush();
    restoreRemovedMappings();
    if (extensions.length) await change(seedSecurity);
  } catch (error) {
    await close().catch((error_) => log('organization-cleanup', error_));
    throw error;
  }
  // The organization the seeded organization row carries (settings.organizationId is null at runtime).
  const organizationRow = store
    .tableRows('organization')
    .find((row) => String(row.organizationid).toLowerCase() === organizationId);
  api.settings = { ...settings, organizationId: organizationRow?.organizationid ?? organizationId };
  // Some facts name components by the organization's id (the managed flags of dataverse-metadata-tables.mjs).
  seedMappings(store.state);
  // Query hierarchy operators resolve through the hierarchy module when it is installed: Dataverse callers through their
  // principal context (dataverse-principal-context.mjs), every other caller through the host query scope
  // (dataverse-conditions.mjs runWithQueryResolvers); the module then reports its query operators at behaviour.
  if (api.hierarchy?.resolve) {
    store.hierarchyResolver = (table, id, mode, trees) => api.hierarchy.resolve(table, id, mode, trees);
    api.hierarchyQueryWired = true;
  }
  // Plug-in SDK values type the platform columns a Solution export omits (createdon, transactioncurrencyid,
  // exchangerate, <money>_base) from the organization's attribute metadata.
  store.platformFields = (logical) => metadata.recordFields(logical, { includeNonOData: true });
  // The options of a global choice only a Solution source declares.
  store.platformOptions = (name) =>
    metadata.globalOptionSet(name)?.Options?.map((option) => ({
      value: option.Value,
      label: option.Label?.UserLocalizedLabel?.Label,
    }));
  // The platform's error texts name a table's object type code (data.mjs restrictedDeleteError); the store has no
  // metadata of its own, so the organization's metadata service answers it.
  store.objectTypeCode = (logical) => metadata.objectTypeCode(logical);
  // The organization's row-version counter starts above every stored row version, so the first write through the pipeline
  // (nextRowVersion) never stamps a row with a version at or below the one it carries (a seeded or restored state).
  // The change log goes on from there: a delete that finds the counter moved since the log began takes no version of its own,
  // and a token issued before it would hide it.
  await store.flushCommittedEvents?.();
  store.state.rowVersion = Math.max(Number(store.state.rowVersion ?? 0), maxRowVersion(store.state));
  changes.rewind?.(store.state.rowVersion);
  metadata.captureObservedVersion();
  bindGlobalMetadataEpoch(store, () =>
    store.observed?.webApiGlobalMetadataVersion == null ? undefined : metadata.etag().slice(1, -1),
  );
  const seedAgain = async () => {
    await registerApplications();
    await store.transact(() => composeInternalTables(store), { cloneResult: false });
    // As at a start: the extensions derive the ids of their rows from the organization row.
    await seedSecurity();
    api.diagnostic.hold();
    try {
      for (const extension of extensions) await extension.reset?.(api);
    } finally {
      api.diagnostic.flush();
    }
    await seedSecurity();
    store.state.rowVersion = maxRowVersion(store.state);
  };
  // The rows seeded again are no changes, and a token issued before them no longer names anything.
  const expireChanges = async () => {
    await store.flushCommittedEvents?.();
    changes.reset();
  };
  pendingSchedulers.delete(store);

  return {
    api,
    providers: api.providers,
    extensions,
    packs,
    packExport: api.packExport,
    store,
    settings,
    change,
    principals,
    metadata,
    records: recordHandlers,
    registry: operations,
    changes,
    routes,
    limits,
    clock,
    tokenClock,
    elapsedClock,
    ids,
    scheduler,
    tenantId,
    organizationId,
    environmentId,
    requests: () => [],
    unsetSecrets,
    /** Starts the jobs an earlier process saved: committed jobs, then the asynchronous service's own. */
    resume() {
      store.committedJobs?.resume();
      for (const start of api.savedWork.splice(0)) start();
    },
    runOwned,
    runAtomic: (fn, options) => runAtomic(api, fn, options),
    read: (fn) =>
      store.transact(fn, { nested: true, skipSaveIfUnchanged: true, cloneResult: false, lazyReadSnapshot: true }),
    // A preset applied to a running organization (its rows bypass the create pipeline).
    stampSeededRows,
    // Gives tables that were declared after the start their privileges and role grants.
    seedTables: () => change(seedSecurity),
    // Every host calls it after it applied the Solution data, before that state is compared or saved.
    seedMappings,
    // The security parts of the Solution sources that a reload brings into force, in its transaction.
    refreshSecurity: (source) => refreshSolutionSecurity(store, organizationId, source),
    // What a replaced state lacks, for a caller that replaces it in the same transaction and calls expireChanges() after.
    seedAgain,
    expireChanges,
    reseed: async () => {
      await store.transact(seedAgain, { isolated: true, cloneResult: false });
      await expireChanges();
    },
    close,
  };
}

// A seeded organization row (an initial state or a data pack) keeps its columns; the security model adds the columns it lacks.
async function withSeededOrganization(store, organizationId, seed) {
  const rows = store.tableRows('organization');
  const index = rows.findIndex((row) => String(row.organizationid).toLowerCase() === organizationId);
  const seeded = index < 0 ? undefined : rows.splice(index, 1)[0];
  try {
    return await seed();
  } finally {
    if (seeded) {
      const at = rows.findIndex((row) => String(row.organizationid).toLowerCase() === organizationId);
      if (at < 0) rows.splice(index, 0, seeded);
      else rows.splice(at, 1, Object.assign(rows[at], seeded));
    }
  }
}

function configureOrganizationRuntime(store, clockOption, idsOption, schedulerOption) {
  if (clockOption && (!store.clock || store.clock === systemClock))
    store.clock = typeof clockOption === 'function' ? { now: clockOption } : clockOption;
  const clock = clockOption ? clockFunction(clockOption) : () => (store.clock ?? systemClock).now(),
    tokenClock = () => tokenNow(clockOption || store.clock || systemClock),
    elapsedClock = () => realNow(clockOption || store.clock || systemClock);
  if (idsOption && (!store.ids || store.ids === systemIds)) store.ids = idsOption;
  const ids = idsOption ?? store.ids ?? systemIds;
  // Organizations own the scheduler only when one of them opened it (no backend or caller supplied one): the last of them
  // closes it, so organizations hosted without a backend leave no timers. A backend-owned scheduler stays open for the backend.
  const previousScheduler = store.scheduler;
  const scheduler = storeScheduler(store, schedulerOption ?? null, { reopen: true });
  // Activity counters (runtime-counters.mjs) for the /_sim/ dashboard: one set per store, kept across organization restarts.
  store.counters ??= createCounters();
  if (!schedulerOption && scheduler !== previousScheduler) organizationSchedulers.set(scheduler, 0);
  const ownsScheduler = organizationSchedulers.has(scheduler);
  if (ownsScheduler) {
    organizationSchedulers.set(scheduler, organizationSchedulers.get(scheduler) + 1);
    pendingSchedulers.set(store, scheduler);
  }
  return { clock, tokenClock, elapsedClock, ids, scheduler, ownsScheduler };
}

function organizationSecuritySettings(settings, organizationId, tenantId) {
  const applications = settings.applications ?? [];
  return {
    organizationId,
    tenantId,
    uniqueName: settings.uniqueName,
    friendlyName: settings.friendlyName,
    version: settings.version,
    auditing: settings.auditing,
    duplicateDetection: settings.duplicateDetection,
    currencyCode: settings.currencyCode,
    currencySymbol: settings.currencySymbol,
    localeId: settings.localeId,
    // A managed identity is an application user too: its token's appid is the clientId, and its roles are the user's roles.
    applications: [
      ...applications.map((app) => ({ appId: app.appId, displayName: app.displayName, roles: app.roles ?? [] })),
      ...(settings.managedIdentities ?? []).map((identity) => ({
        appId: identity.clientId,
        displayName: identity.displayName,
        roles: identity.roles ?? [],
      })),
    ],
    // Settings rows use domainname/fullname; the security model reads upn/displayName.
    users: (settings.users ?? []).map((user) => ({
      objectId: user.objectId,
      upn: user.domainname,
      displayName: user.fullname,
      roles: user.roles,
    })),
  };
}
