import { currentRequest } from './request-context.mjs';
import { systemIds } from './runtime-clock.mjs';
import { DataError } from './data-error.mjs';
import { uuidV5 } from './uuid-v5.mjs';
import { organizationPrincipalContext, STAFF_UNAVAILABLE_MESSAGE } from './dataverse-principal-context.mjs';
import { parseDataverseRoute, parsePrefer } from './dataverse-odata.mjs';
import { isSecuredField } from './dataverse-fls.mjs';
import { plainDataObject } from './state-clone.mjs';
import { immutableFieldRights } from './field-rights.mjs';

function recordCapabilityRights(permits, storage, id) {
  const canRead = permits('read'),
    canCreate = permits('create') && storage.create !== false;
  const canUpdate = permits('update') && (!id || canRead) && storage.update !== false;
  const canDelete = permits('delete') && (!id || canRead) && storage.delete !== false;
  return { canRead, canCreate, canUpdate, canDelete };
}

function fieldCapabilityRights({
  name,
  field,
  entity,
  id,
  user,
  canRead,
  canCreate,
  canUpdate,
  fieldRights,
  fls,
  metadata,
  store,
}) {
  const secured = isSecuredField(store.fieldDefinition?.(entity, name, metadata) ?? field);
  const read = canRead && (fieldRights ? fieldRights[name].read : fls?.canRead(user, entity, name, id) !== false);
  const create =
    canCreate &&
    !field.isPrimaryId &&
    (field.validForCreate ?? field.columnMetadata?.validForCreate) !== false &&
    (fieldRights ? fieldRights[name].create : fls?.canWrite(user, entity, name, 'create') !== false);
  const update =
    canUpdate &&
    !field.isPrimaryId &&
    (field.validForUpdate ?? field.columnMetadata?.validForUpdate) !== false &&
    (fieldRights ? fieldRights[name].update : fls?.canWrite(user, entity, name, 'update', id) !== false);
  return [secured, read, create, update];
}

function lookupWriteValue({ entity, id, name, value, field, mapping, store, storedRow }) {
  let targetEntity = value?.logical_name ?? value?.logicalName ?? value?.entity;
  const targetId = value?.id ?? value?.value ?? value;
  const targets = field.targets ?? [];
  targetEntity ??= targets.length === 1 ? targets[0] : undefined;
  if (!targetEntity && id && targetId) {
    const existing = storedRow(entity, mapping, id)?.[name];
    const same =
      String(existing?.id ?? '')
        .replace(/[{}]/g, '')
        .toLowerCase() === String(targetId).replace(/[{}]/g, '').toLowerCase();
    if (same) targetEntity = existing?.logical_name ?? existing?.logicalName ?? existing?.entity;
  }
  const target = targetEntity && store.resolveMapping(targetEntity);
  const navigation =
    Object.entries(mapping.relationships ?? {}).find(
      ([, relationship]) =>
        relationship.many === false &&
        relationship.from === name &&
        (!targetEntity || relationship.entity === targetEntity),
    )?.[0] ?? name;
  if (value == null || value === '') return { navigation, value: null };
  if (!target || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(String(targetId)))
    throw new DataError(
      `Choose a record${targets.length > 1 ? ' and its table' : ''} for ${name}.`,
      400,
      'InvalidLookup',
    );
  return { navigation, value: `/${target.entitySet}(${targetId})` };
}

/** Local administration uses the organization record pipeline, including its
 * validation, plug-ins, workflows, audit and optimistic concurrency. The host
 * supplies the principal and the outer serialized transaction; this adapter
 * neither authenticates portal visitors nor opens an HTTP connection. */
export function createModelDrivenRecordService({
  organization,
  store = organization?.store,
  records = organization?.records,
  principal = () => organization.principals.byId(uuidV5(organization.organizationId, 'systemuser:SYSTEM')),
  origin = () => 'http://organization.local', // NOSONAR: reserved or loopback placeholder host, not a real transport
  run = (fn) => organization.runOwned(() => organization.runAtomic(fn)),
}) {
  const read = (fn) =>
    organization?.read
      ? organization.read(fn)
      : store.transact(fn, { nested: true, skipSaveIfUnchanged: true, cloneResult: false, lazyReadSnapshot: true });
  const context = (options) => {
    const selected = options && Object.hasOwn(options, 'principalId');
    const user = selected ? organization?.principals.byId(options.principalId) : principal();
    // Revalidate after admission to the serialized store boundary: a queued
    // request must not retain interactive rights after this user is converted
    // to an application/noninteractive account.
    if (selected && (user?.applicationid || (user?.accessmode === 4 && options.kind !== 'local-admin')))
      throw new DataError(STAFF_UNAVAILABLE_MESSAGE, 401, 'StaffPrincipalUnavailable');
    return organizationPrincipalContext(store, user);
  };
  // Convert the canonical, already-authorized JSON projection to the shell's
  // field bindings. Never enrich it from raw table rows or undo FLS masking.
  const rowOf = (body) =>
    Object.fromEntries(
      Object.entries(body ?? {})
        .filter(([key]) => !key.startsWith('@odata.'))
        .map(([key, value]) => {
          const lookup = /^_(.+)_value(@.*)?$/.exec(key);
          return [lookup ? lookup[1] + (lookup[2] ?? '') : key, value];
        }),
    );
  const request = (method, entity, id, options = {}, body) => {
    const mapping = store.resolveMapping(entity),
      // The listener that received the read names its origin in the links it returns (options.origin), else the host's.
      url = new URL(`/api/data/v9.2/${mapping.entitySet}${id ? `(${id})` : ''}`, options.origin ?? origin()); // NOSONAR: template coercion is intentional
    if (options.fetchXml) url.searchParams.set('fetchXml', options.fetchXml);
    if (options.query) url.search = options.query;
    return records.handle({
      method,
      url,
      origin: url.origin,
      version: 'v9.2',
      route: parseDataverseRoute(url.pathname),
      prefer: parsePrefer(
        'return=representation,odata.include-annotations="*"' +
          (options.pageSize ? `,odata.maxpagesize=${options.pageSize}` : ''),
      ),
      headers: { ...(options.etag ? { 'if-match': options.etag } : {}) },
      body,
      ...context(options),
      requestId:
        currentRequest()?.requestId ?? currentRequest()?.correlationId ?? (organization?.ids ?? systemIds).uuid(),
    });
  };
  const get = (entity, id, options = {}) =>
    read(async () => {
      const response = await request('GET', entity, id, options);
      return { row: rowOf(response.body), etag: response.body?.['@odata.etag'] };
    });
  const retrieve = (entity, id, query, options = {}) =>
    read(async () => (await request('GET', entity, id, { ...options, query })).body);
  const query = (entity, fetchXml, options = {}) =>
    read(async () => {
      const response = await request('GET', entity, null, { ...options, fetchXml });
      return {
        rows: (response.body?.value ?? []).map(rowOf),
        total: response.body?.['@odata.count'] ?? -1,
        ...(response.body?.['@Microsoft.Dynamics.CRM.totalrecordcountlimitexceeded'] === true
          ? { totalLimitExceeded: true }
          : {}),
        more:
          response.body?.['@Microsoft.Dynamics.CRM.morerecords'] === true ||
          Boolean(response.body?.['@odata.nextLink']),
      };
    });
  // Reuse the organization's OData/FetchXML implementation for Solution code.
  // The shell's selected view must not narrow a script's table query.
  const list = (entity, query, options = {}) =>
    read(async () => {
      const response = await request('GET', entity, null, { ...options, query });
      return {
        entities: response.body?.value ?? [],
        ...(response.body?.['@odata.nextLink'] ? { nextLink: response.body['@odata.nextLink'] } : {}),
        ...(response.body?.['@Microsoft.Dynamics.CRM.fetchxmlpagingcookie']
          ? { fetchXmlPagingCookie: response.body['@Microsoft.Dynamics.CRM.fetchxmlpagingcookie'] }
          : {}),
      };
    });
  // The stored row with this exact id (case-insensitive), found through the store's primary-key index:
  // a grid page asks once per row, so a table scan per row would make the page O(pageSize x rows).
  const storedRow = (entity, mapping, id) => {
    const wanted = String(id).toLowerCase(),
      same = (row) => String(row[mapping.idColumn]).toLowerCase() === wanted,
      rows = store.tableRows(entity);
    const subset =
      typeof id === 'string' &&
      rows === store.state.tables?.[mapping.logicalName] &&
      typeof store.primaryKeySubset === 'function'
        ? store.primaryKeySubset(mapping, [id])
        : null;
    return subset ? subset.find(same) : rows.find(same);
  };
  const capabilities = (entity, options = {}, { id, fields = {}, compact = false } = {}) => {
    const { user } = context(options),
      mapping = store.resolveMapping(entity);
    // Values remain internal to authorization. Only rights for the requested
    // row leave this boundary, and every row right includes its read check.
    const row = id ? storedRow(entity, mapping, id) : undefined;
    const permits = (operation) => {
      try {
        organization.principals.authorize({
          user,
          entity,
          operation,
          mapping,
          // Whether the table offers a create: the owner of the new row is tested when it is created.
          ...(operation === 'create' ? { privilegeOnly: true } : { row }),
        });
        return !id || operation === 'create' || Boolean(row);
      } catch (error) {
        if ([401, 403, 404].includes(error.status)) return false;
        throw error;
      }
    };
    const storage = store.storageAdapter?.recordCapabilities?.(entity) ?? {};
    const { canRead, canCreate, canUpdate, canDelete } = recordCapabilityRights(permits, storage, id);
    const fls = organization.api.fieldSecurity;
    const names = Object.keys(fields);
    const fieldRights = names.length ? fls?.capabilities?.(user, entity, names, id, { compact: true }) : {};
    // Field security and the secured marker share a synchronous table read.
    // Resolving the whole imported definition again for every marker made a
    // wide catalogue allocate O(fields²) metadata. Never cache across calls.
    const metadataFields = typeof store.fieldDefinition === 'function' ? organization.api.metadataFields : undefined;
    const definitions =
      names.length && typeof metadataFields === 'function' ? metadataFields(mapping.logicalName ?? entity) : undefined;
    const metadata = typeof metadataFields === 'function' ? () => definitions : undefined;
    const projected = plainDataObject(),
      property = { value: undefined, writable: true, enumerable: true, configurable: true };
    for (const [name, field] of Object.entries(fields)) {
      const rights = fieldCapabilityRights({
        name,
        field,
        entity,
        id,
        user,
        canRead,
        canCreate,
        canUpdate,
        fieldRights,
        fls,
        metadata,
        store,
      });
      property.value = compact
        ? immutableFieldRights(...rights)
        : { secured: rights[0], read: rights[1], create: rights[2], update: rights[3] };
      Object.defineProperty(projected, name, property);
    }
    return {
      read: canRead,
      create: canCreate,
      update: canUpdate,
      delete: canDelete,
      ...(storage.reason ? { reason: storage.reason } : {}),
      fields: projected,
    };
  };

  const write = async ({ entity, id, values = {}, remove = false, etag, principalId, kind }) => {
    const mapping = store.resolveMapping(entity);
    const body = {};
    for (const [name, value] of Object.entries(values)) {
      const field = store.fieldDefinition(entity, name, organization?.api.metadataFields);
      if (!['lookup', 'customer', 'owner'].includes(String(field?.dataverseType ?? field?.type).toLowerCase())) {
        body[name] = value;
        continue;
      }
      const lookup = lookupWriteValue({ entity, id, name, value, field, mapping, store, storedRow });
      body[`${lookup.navigation}@odata.bind`] = lookup.value;
    }
    let method;
    if (remove) method = 'DELETE';
    else if (id) method = 'PATCH';
    else method = 'POST';
    const response = await run(() =>
      request(method, entity, id, { etag, ...(principalId === undefined ? {} : { principalId, kind }) }, body),
    );
    return remove
      ? { deleted: true }
      : {
          id: id ?? response.body?.[mapping.idColumn],
          row: rowOf(response.body),
          etag: response.body?.['@odata.etag'],
        };
  };

  // The service itself is callable as write().
  return Object.assign(write, { write, get, retrieve, query, list, capabilities });
}
