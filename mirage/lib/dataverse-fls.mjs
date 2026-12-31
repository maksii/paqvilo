// Simulated Dataverse column (field) security: field security profiles, field permissions, field sharing,
// the record hooks that null or refuse secured columns, and RetrievePrincipalAttributePrivileges.
import { DataError } from './data-error.mjs';
import { metadataComponentId, unreadableField } from './dataverse-metadata.mjs';
import { organizationRecord } from './organization-context.mjs';
import { onceReporter, withUnchangedMetadata } from './dataverse-addon-common.mjs';
import { inheritedNavigation, standardNavigation } from './dataverse-standard.mjs';
import { fieldKind } from './dataverse-values.mjs';
import { isExactNumeric } from './exact-numeric.mjs';
import { immutableColumnRights } from './field-rights.mjs';
import { plainDataObject } from './state-clone.mjs';
import { FORMATTED } from './webapi-format.mjs';

export const SYSTEM_ADMINISTRATOR_PROFILE_ID = '572329c1-a042-4e22-be47-367c6374ea45';
// field_security_permission_type: 0 Not Allowed, 4 Allowed.
const ALLOWED = 4;
const ADMIN_ROLE = 'System Administrator';
// Administrator-only columns: read null for every caller but a System Administrator (Learn: Tracing and logging, access to
// sensitive columns). Hidden from the other callers' reads exactly as a secured column is.
export const ADMIN_READ_COLUMNS = { plugintracelog: ['messageblock', 'configuration', 'secureconfiguration'] };
/**
 * A principal not yet created that will hold System Administrator (the portal's local application user, created on first
 * use): column security evaluates it as an administrator. Matched by reference only, so no data can claim it.
 */
export const SYSTEM_ADMINISTRATOR_STAND_IN = Object.freeze({ systemuserid: null });
const FLAGS = ['cancreate', 'canread', 'canupdate', 'canreadunmasked'];
// CanReadUnmasked: 1 One Record (Retrieve only), 3 All Records.
const UNMASK_ONE = 1,
  UNMASK_ALL = 3;
const defaultMaskView = () => ({ unmask: false, single: false });
// The columns a masking rule can be linked to: text, multi-line text and whole numbers (recorded 2026-12-22; Learn, "Create and
// manage masking rules": text and number). Money, decimal and float are refused.
const MASKABLE_KINDS = new Set(['string', 'integer', 'number']);
// The read inner code 0x8004f508 is a guess.
const INNER_CODE = { create: '0x8004f502', update: '0x8004f507', read: '0x8004f508' };

const BIND = '@odata.bind';

const TEXT = 'nvarchar',
  INT = 'int',
  BOOL = 'bit',
  LOOKUP = 'lookup',
  GUID = 'uniqueidentifier';
const nn = (target, from, to, via) => ({ entity: target, from, to, many: true, intersect: { entity: via, from, to } });
// Entity set names are guessed from the Web API plural convention.
const TABLE_DEFS = {
  fieldsecurityprofile: {
    set: 'fieldsecurityprofiles',
    id: 'fieldsecurityprofileid',
    name: 'name',
    fields: { fieldsecurityprofileid: GUID, name: TEXT },
    relationships: {
      systemuserprofiles_association: nn('systemuser', 'fieldsecurityprofileid', 'systemuserid', 'systemuserprofiles'),
      teamprofiles_association: nn('team', 'fieldsecurityprofileid', 'teamid', 'teamprofiles'),
    },
  },
  fieldpermission: {
    set: 'fieldpermissions',
    id: 'fieldpermissionid',
    fields: {
      fieldpermissionid: GUID,
      fieldsecurityprofileid: LOOKUP,
      entityname: TEXT,
      attributelogicalname: TEXT,
      cancreate: INT,
      canread: INT,
      canupdate: INT,
      canreadunmasked: INT,
    },
  },
  systemuserprofiles: {
    set: 'systemuserprofiles',
    id: 'systemuserprofileid',
    fields: { systemuserprofileid: GUID, systemuserid: LOOKUP, fieldsecurityprofileid: LOOKUP },
  },
  teamprofiles: {
    set: 'teamprofiles',
    id: 'teamprofileid',
    fields: { teamprofileid: GUID, teamid: LOOKUP, fieldsecurityprofileid: LOOKUP },
  },
  principalobjectattributeaccess: {
    set: 'principalobjectattributeaccesses',
    id: 'principalobjectattributeaccessid',
    fields: {
      principalobjectattributeaccessid: GUID,
      objectid: LOOKUP,
      attributeid: GUID,
      principalid: LOOKUP,
      readaccess: BOOL,
      updateaccess: BOOL,
    },
  },
};

const key = (value) => String(value ?? '').toLowerCase();
const same = (a, b) => key(a) === key(b);
const refId = (value) => (value !== null && typeof value === 'object' ? value.id : value) ?? undefined;
const rowsOf = (store, logical) => (store.state.tables[logical] ??= []);

function mappingFor(logical, def) {
  return {
    logicalName: logical,
    entitySet: def.set,
    idColumn: def.id,
    ...(def.name ? { nameColumn: def.name } : {}),
    userConfigured: true,
    // Seeded for the Dataverse API only: the portal Web API resolver ignores these sets.
    dataverseOnly: true,
    fields: Object.fromEntries(Object.entries(def.fields).map(([field, type]) => [field, { dataverseType: type }])),
    relationships: def.relationships ?? {},
  };
}

function seedMappings(store) {
  for (const [logical, def] of Object.entries(TABLE_DEFS)) {
    store.state.mappings[logical] ??= mappingFor(logical, def);
    rowsOf(store, logical);
  }
}

/** Seeds the field security tables and the System Administrator profile. Insert-only: an existing mapping or row is left alone. */
export function ensureFieldSecurity(store) {
  return store.transact(() => {
    seedMappings(store);
    const profiles = rowsOf(store, 'fieldsecurityprofile');
    if (!profiles.some((p) => same(p.fieldsecurityprofileid, SYSTEM_ADMINISTRATOR_PROFILE_ID))) {
      profiles.push({ fieldsecurityprofileid: SYSTEM_ADMINISTRATOR_PROFILE_ID, name: 'System Administrator' });
    }
  });
}

// IsSecured arrives as a bool, or as { Value } in the Web API; the dataverseMetadata flag overrides the columnMetadata one.
const flag = (value) => (value !== null && typeof value === 'object' ? value.Value === true : value === true);
export function isSecuredField(field) {
  return flag(
    field?.dataverseMetadata?.IsSecured ??
      field?.dataverseMetadata?.isSecured ??
      field?.columnMetadata?.IsSecured ??
      field?.columnMetadata?.isSecured ??
      field?.isSecured,
  );
}
/**
 * The keys of a column definition that the masked names of a projection depend on: what unreadableField, isSecuredField
 * and companionsOf (fieldKind) read of it.
 */
export const MASKING_FIELD_KEYS = Object.freeze([
  'validForRead',
  'dataverseMetadata',
  'columnMetadata',
  'dataverseType',
  'type',
  'options',
  'isSecured',
]);
const ownEnumerable = Object.prototype.propertyIsEnumerable;
const BASE_AMOUNT = '_base';
/**
 * Whether column security covers a column: its own setting, or that of the money column whose base amount it is. The base
 * amount is hidden with its money column although its metadata says it is not secured (recorded 2026-12-23, two runs).
 * definitionOf(name) returns the definition of a column of the same table.
 */
export function isCoveredBySecurity(definitionOf, name) {
  if (isSecuredField(definitionOf(name))) return true;
  if (!name.endsWith(BASE_AMOUNT)) return false;
  const amount = definitionOf(name.slice(0, -BASE_AMOUNT.length));
  return fieldKind(amount) === 'money' && isSecuredField(amount);
}
// A link-entity or aggregate alias prefixes both the key and the id column.
const idColumnOf = (mapping) => mapping.idColumn ?? `${mapping.logicalName}id`;
const idOf = (mapping, row, prefix = '') => row?.[`${prefix}${idColumnOf(mapping)}`];

// Recorded 2026-12-24 (two runs) for the create and the update of a secured lookup: 403 with these texts and inner codes. The
// read refusal and the AccessDenied code are a guess.
/** The column-security refusal of a write (also used by dataverse-customapi.mjs for low-code plug-in changes, and by dataverse-records.mjs for a link). */
export function denied(operation, user, name, entity) {
  const error = new DataError(deniedMessage(operation, user, name, entity), 403, 'AccessDenied', {
    innerCode: INNER_CODE[operation],
  });
  // What was refused, for a caller that names the column and the table in another way (a basic form).
  error.columnSecurity = { operation, user, column: name, entity };
  return error;
}
export const deniedMessage = (operation, user, name, entity) =>
  `Caller user with Id ${user.systemuserid} does not have ${operation} permissions to a ${name} secured field on entity ${entity}. The requested operation could not be completed.`;

export const LOOKUP_KINDS = new Set(['lookup', 'customer', 'owner']);
/**
 * The columns a write names: a bind by the lookup its navigation property sets, whatever that property is called. A create
 * that names a lookup as null sets nothing. linkedKeys: the keys that link the row to one the same request creates.
 */
export function writtenColumns(store, mapping, data, { create = false, linkedKeys, kindOf }) {
  const written = new Set();
  for (const [name, value] of Object.entries(data)) {
    if (linkedKeys?.has(name)) continue;
    const nav = name.endsWith(BIND) ? name.slice(0, -BIND.length) : null;
    const rel =
      nav === null
        ? null
        : (standardNavigation(store, mapping.logicalName, nav, mapping.relationships) ??
          inheritedNavigation(store, mapping.logicalName, nav));
    const column = rel?.many === false ? rel.from : (nav ?? name);
    if (create && value === null && (nav !== null || LOOKUP_KINDS.has(kindOf(column)))) continue;
    written.add(column);
  }
  return written;
}

// The type of a column as the platform names it in the refusal of a masking rule.
function platformType(field) {
  const kind = fieldKind(field);
  if (kind === 'double') return 'float';
  if (kind === 'choice' && Array.isArray(field.options)) return 'picklist';
  return key(field.dataverseType ?? field.type);
}
const cannotMask = (entity, name, field) =>
  `Attribute '${name}' of entity '${entity}' has type '${platformType(field)}' and cannot be associated with masking rule`;

/** A masked column used as an operand a read refuses: 0x80041155 CannotFilterOnMaskedAttribute. */
export function maskedOperand() {
  return new DataError(
    'Filtering on masked attributes without the read unmasked column permission is not allowed.',
    400,
    'InvalidRequest',
    { innerCode: '0x80041155' },
  );
}
/** A column no read returns (validForRead false) used as an operand: the unknown-property refusal an unknown column gets. */
export function unknownPropertyError(logical, name) {
  return new DataError(
    `Could not find a property named '${name}' on type 'Microsoft.Dynamics.CRM.${logical}'.`,
    400,
    'InvalidRequest',
    { innerCode: '0x80060888' },
  );
}

/**
 * The System Administrator rule: the stand-in, or a user holding the System Administrator role. Every column check shares it.
 * Whoever acts for an administrator (effectivePrincipal) has to be one too.
 */
export function isSystemAdministrator(principals, user) {
  if (user === SYSTEM_ADMINISTRATOR_STAND_IN) return true;
  if (!user || !principals.roles(user).some((r) => r.name === ADMIN_ROLE)) return false;
  return !user.impersonator || isSystemAdministrator(principals, user.impersonator);
}

// Aggregates that read only whether a value is present: masking keeps null as null, so they observe nothing of the clear value.
const PRESENCE_AGGREGATES = new Set(['count', 'countcolumn', '$count']);

function dropAnnotations(row, form) {
  for (const key of Object.keys(row)) if (key.startsWith(`${form}@`)) delete row[key];
}

// The columns Dataverse adds beside a file, image, money or lookup column. They tell of its value, so its security is
// theirs.
const COMPANIONS = {
  file: ['_name'],
  image: ['id', '_url', '_timestamp'],
  money: [BASE_AMOUNT],
  lookup: ['name', 'yominame'],
  customer: ['name', 'yominame', 'type'],
};
const companionsOf = (field, name) =>
  (COMPANIONS[fieldKind(field) === 'money' ? 'money' : key(field.dataverseType ?? field.type)] ?? []).map(
    (suffix) => name + suffix,
  );

// The names a column takes in a row: plain, its lookup form (_name_value) and its companions.
const formsOf = (prefix, name, companions = []) => [
  `${prefix}${name}`,
  `${prefix}_${name}_value`,
  ...companions.map((companion) => prefix + companion),
];

// Nulls a column under each of its names, with their annotations.
function nullColumn(row, forms) {
  for (const form of forms) {
    if (!Object.hasOwn(row, form)) continue;
    row[form] = null;
    dropAnnotations(row, form);
  }
}

/** Pure factory over a store and principals. `organizationId()` returns the organization GUID that derives the column MetadataIds. */
function createFieldSecurity({
  store,
  principals,
  organizationId,
  metadataFields = () => undefined,
  diagnostic = null,
}) {
  const reporter = onceReporter(diagnostic);
  const report = (entry) => reporter.report(entry, `${entry.code}\u0000${entry.table}\u0000${entry.column}`);
  const rows = (logical) => store.tableRows(logical);
  // Shares and reported privileges use the same MetadataId as EntityDefinitions, including imported columns.
  const attributeIdOf = (entity, name) =>
    metadataComponentId(organizationId(), 'attribute', entity, name, store.state.mappings);
  const isAdmin = (user) => isSystemAdministrator(principals, user);
  const mappingField = (mapping, name, source = metadataFields(mapping?.logicalName)) => ({
    ...source?.[name],
    ...mapping?.fieldMetadata?.[name],
    ...mapping?.fields?.[name],
  });
  // What mappingField holds under the keys that masking reads (MASKING_FIELD_KEYS), without the copy of the three
  // definitions: the value of the last of them that has the key, as a spread leaves it, also where that value is undefined.
  const maskingField = (mapping, name, source) => {
    const layers = [mapping?.fields?.[name], mapping?.fieldMetadata?.[name], source?.[name]];
    const field = {};
    for (const key of MASKING_FIELD_KEYS)
      for (const layer of layers)
        if (layer != null && ownEnumerable.call(layer, key)) {
          field[key] = layer[key];
          break;
        }
    return field;
  };
  // The column whose security governs a column: the file, image, money or lookup column of a companion, else the column
  // itself. A base amount that a definition secures by itself keeps its own.
  const governingColumn = (mapping, name, source) => {
    const owner = /^(.+?)(?:_name|yominame|name|type|id|_url|_timestamp|_base)$/.exec(name)?.[1];
    if (!owner || !companionsOf(mappingField(mapping, owner, source), owner).includes(name)) return name;
    return name.endsWith(BASE_AMOUNT) && isSecuredField(mappingField(mapping, name, source)) ? name : owner;
  };
  const namedFields = (mapping, source) => [
    ...new Set([
      ...Object.keys(source ?? {}),
      ...Object.keys(mapping?.fieldMetadata ?? {}),
      ...Object.keys(mapping?.fields ?? {}),
    ]),
  ];
  const securedNames = (mapping, source = metadataFields(mapping?.logicalName) ?? null) => {
    return namedFields(mapping, source).filter((name) => isSecuredField(mappingField(mapping, name, source)));
  };
  // A column no read of this caller returns: validForRead false (Learn: IsValidForRead False) hides it from every caller, the
  // administrator included, because only the platform reads its stored value (webhook dispatch, trace writer, import, export
  // read the store directly). An administrator-only column (ADMIN_READ_COLUMNS) hides from every caller but a System Administrator.
  // Returns 'unreadable', 'administrator' or null.
  function hiddenKind(user, logical, column, source) {
    const mapping = mappingOf(logical);
    if (!mapping) return null;
    source ??= metadataFields(mapping.logicalName) ?? null;
    if (unreadableField(mappingField(mapping, column, source))) return 'unreadable';
    const administratorOnly = ADMIN_READ_COLUMNS[mapping.logicalName]?.includes(column) === true;
    return administratorOnly && !isAdmin(user) ? 'administrator' : null;
  }
  const hiddenNames = (user, mapping, source = metadataFields(mapping.logicalName) ?? null) => {
    return namedFields(mapping, source).filter((name) => hiddenKind(user, mapping.logicalName, name, source) !== null);
  };
  // The column names a projection masks, resolved once per projection and shared by every row of it: what hiddenNames,
  // securedNames and the companions of their columns answer, from one look at each column (maskingField) instead of a
  // merged copy of its definitions for each of the three.
  const fieldNames = (user, mapping) => {
    const source = metadataFields(mapping.logicalName) ?? null,
      // hiddenKind reads the stored mapping of the name, and that mapping's own definitions when the name has none.
      stored = mappingOf(mapping.logicalName),
      storedSource = stored ? (source ?? metadataFields(stored.logicalName) ?? null) : null,
      shared =
        stored?.fields === mapping.fields && stored?.fieldMetadata === mapping.fieldMetadata && storedSource === source,
      administratorOnly = stored ? ADMIN_READ_COLUMNS[stored.logicalName] : null;
    const hidden = [],
      secured = [],
      fields = new Map();
    for (const name of namedFields(mapping, source)) {
      const field = maskingField(mapping, name, source);
      const isHidden =
        Boolean(stored) &&
        (unreadableField(shared ? field : maskingField(stored, name, storedSource)) ||
          (administratorOnly?.includes(name) === true && !isAdmin(user)));
      const isSecured = isSecuredField(field);
      if (isHidden) hidden.push(name);
      if (isSecured) secured.push(name);
      if (isHidden || isSecured) fields.set(name, field);
    }
    const companions = new Map([...hidden, ...secured].map((name) => [name, companionsOf(fields.get(name), name)]));
    return { hidden, secured, companions };
  };
  // The refusal a hidden column answers as an operand: the unknown-property refusal for validForRead false, 0x80041155 for an
  // administrator-only column the caller may not read. Null when the column is not hidden from the caller.
  const hiddenError = (user, logical, column) => {
    const kind = hiddenKind(user, logical, column);
    if (kind === null) return null;
    return kind === 'unreadable' ? unknownPropertyError(logical, column) : maskedOperand();
  };
  // A stored mapping keyed by its logical name may omit logicalName (a project-declared table); the masking rule, grant and
  // metadata lookups key on it, so it is always set here.
  const mappingOf = (logical) => {
    const mapping = store.state.mappings?.[logical];
    return mapping && !mapping.logicalName ? { ...mapping, logicalName: logical } : mapping;
  };
  const fieldOf = (logical, column) => mappingField(mappingOf(logical), column);
  // Primary name columns can't be secured (their
  // CanBeSecuredFor* are false, attribute-metadata.mjs). Metadata that secures one is refused when it loads, so a lookup's
  // formatted value and a Liquid `.name` never disagree with a masked column read.
  const assertSecurable = () => {
    for (const logical of Object.keys(store.state.mappings ?? {})) {
      const mapping = mappingOf(logical),
        name = mapping?.nameColumn;
      if (name && isSecuredField(mappingField(mapping, name))) {
        throw new DataError(
          `The primary name column ${name} of table ${logical} can't be secured.`,
          400,
          'InvalidRequest',
        ); // Native message text and code not known.
      }
    }
  };

  // The profiles a systemuser or team holds, and the principals a field share can name: the user (or team) and its teams.
  // A user reaches its own profiles and those of its teams.
  function scopeOf(kind, id) {
    const uid = key(id);
    const teams =
      kind === 'team'
        ? [uid]
        : rows('teammembership')
            .filter((m) => same(refId(m.systemuserid), uid))
            .map((m) => key(refId(m.teamid)));
    const profiles = new Set();
    if (kind !== 'team')
      for (const r of rows('systemuserprofiles'))
        if (same(refId(r.systemuserid), uid)) profiles.add(key(refId(r.fieldsecurityprofileid)));
    for (const r of rows('teamprofiles'))
      if (teams.some((t) => same(refId(r.teamid), t))) profiles.add(key(refId(r.fieldsecurityprofileid)));
    return { profiles, principals: kind === 'team' ? teams : [uid, ...teams] };
  }

  // Field permissions reachable through the profiles, max-merged per column ("entity.attribute").
  function grantsOf(profiles) {
    const out = new Map();
    for (const r of rows('fieldpermission')) {
      if (!profiles.has(key(refId(r.fieldsecurityprofileid)))) continue;
      const k = `${key(r.entityname)}.${key(r.attributelogicalname)}`;
      const cur = out.get(k) ?? {
        entity: key(r.entityname),
        name: key(r.attributelogicalname),
        cancreate: 0,
        canread: 0,
        canupdate: 0,
        canreadunmasked: 0,
      };
      for (const f of FLAGS) cur[f] = Math.max(cur[f], Number(r[f]) || 0);
      out.set(k, cur);
    }
    return out;
  }

  // Field sharing: a PrincipalObjectAttributeAccess row for this record and column, granted to one of the principals.
  // Assumed: a team's field share reaches its members through team membership.
  function sharedOf(principalIds, recordId, attributeId) {
    const out = { read: false, update: false };
    if (!recordId) return out;
    for (const r of rows('principalobjectattributeaccess')) {
      if (!same(refId(r.objectid), recordId) || !same(r.attributeid, attributeId)) continue;
      if (!principalIds.some((p) => same(refId(r.principalid), p))) continue;
      out.read ||= r.readaccess === true;
      out.update ||= r.updateaccess === true;
    }
    return out;
  }

  // A System Administrator passes every secured column (assumed); recordId is absent on create and on aggregates.
  // unmasked is the max-merged CanReadUnmasked (0 Not Allowed, 1 One Record, 3 All Records); a field share grants none.
  // A System Administrator may unmask every record, but still reads masked values until it asks.
  const accessOf = (user, entity, name, recordId) => accessFor(partiesOf(user), entity, name, recordId);

  /** The user, and whoever acts for the user, with what each may do by itself: a secured column needs both (assumed). */
  function partiesOf(user) {
    const { impersonator } = user;
    const others = impersonator ? partiesOf(impersonator) : [];
    if (isAdmin(impersonator ? { ...user, impersonator: undefined } : user))
      return [{ administrator: true }, ...others];
    const { profiles, principals: ids } = scopeOf('systemuser', user.systemuserid);
    return [{ administrator: false, grants: grantsOf(profiles), ids }, ...others];
  }
  function accessFor(parties, entity, name, recordId) {
    const out = { create: true, read: true, update: true, unmasked: UNMASK_ALL };
    for (const { administrator, grants, ids } of parties) {
      if (administrator) continue;
      const perm = grants.get(`${key(entity)}.${key(name)}`) ?? {};
      const shared = sharedOf(ids, recordId, attributeIdOf(entity, name));
      out.create &&= perm.cancreate === ALLOWED;
      out.read &&= perm.canread === ALLOWED || shared.read;
      out.update &&= perm.canupdate === ALLOWED || shared.update;
      out.unmasked = Math.min(out.unmasked, Number(perm.canreadunmasked) || 0);
    }
    return out;
  }

  // The masking rule of a column: attributemaskingrule (entityname, attributelogicalname) -> maskingrule
  // (regularexpression, maskedcharacter). null when the column has none. A pattern JS cannot compile is { error }.
  // ponytail: the .NET regular expression dialect is approximated by JS RegExp (unicode-less, global); a .NET-only
  // construct reports MASKING_RULE_UNSUPPORTED and the column reads null, never the clear value.
  const compiled = new Map();
  // Rules per column, memoised per data revision (a masking rule row edit is a committed data write); the row counts also
  // catch rule rows added inside the open transaction.
  let rules = { revision: /** @type {string | null} */ (null), byColumn: new Map() };
  function maskOf(entity, column) {
    const revision = `${store.dataRevision?.() ?? Math.random()}:${rows('attributemaskingrule').length}:${rows('maskingrule').length}`; // NOSONAR: pseudo-random value for simulation, not a secret
    if (rules.revision !== revision) rules = { revision, byColumn: new Map() };
    const id = `${key(entity)}\u0000${key(column)}`;
    if (!rules.byColumn.has(id)) rules.byColumn.set(id, ruleOf(entity, column));
    return rules.byColumn.get(id);
  }
  const ruleRowOf = (link) => rows('maskingrule').find((r) => same(r.maskingruleid, refId(link.maskingruleid)));
  // A link of a Solution whose rule is not known comes after one with its rule.
  function linkOf(entity, column) {
    const links = rows('attributemaskingrule').filter(
      (r) => same(r.entityname, entity) && same(r.attributelogicalname, column),
    );
    return links.find(ruleRowOf) ?? links[0];
  }
  const maskable = (field) => MASKABLE_KINDS.has(fieldKind(field) ?? 'string');
  function ruleOf(entity, column) {
    const link = linkOf(entity, column);
    if (!link) return null;
    // Data that no write checked (a seed, a data pack) can hold a link the platform refuses. The column stays masked.
    const field = fieldOf(entity, column);
    if (!maskable(field))
      report({
        code: 'MASKING_RULE_COLUMN_TYPE',
        table: entity,
        column,
        message: `${cannotMask(entity, column, field)}. Dataverse refuses this link; the column reads masked here.`,
      });
    const rule = ruleRowOf(link);
    if (!rule) return { error: 'The link has no masking rule.' };
    if (!rule.regularexpression) return { error: 'The masking rule has no regular expression.' };
    const pattern = String(rule.regularexpression);
    if (!compiled.has(pattern)) {
      try {
        compiled.set(pattern, { regex: new RegExp(pattern, 'g') });
      } catch (error) {
        compiled.set(pattern, { error: error.message });
      }
    }
    const { regex, error } = compiled.get(pattern);
    return error ? { error } : { regex, character: String(rule.maskedcharacter ?? '*') || '*' };
  }

  // The one unmask rule: UnMaskedData asked and CanReadUnmasked All Records, or One Record on a single-record read.
  const unmaskable = (access, view) =>
    view?.unmask === true &&
    (access.unmasked === UNMASK_ALL || (access.unmasked === UNMASK_ONE && view.single === true));

  // Each match of the rule's expression becomes one masked character.
  function maskedValue(entity, column, stored, access, view) {
    // Money and other exact numbers are objects; the rule reads their digits.
    const value = isExactNumeric(stored) ? stored.value : stored;
    if (value === null || value === undefined || typeof value === 'object') return stored;
    const rule = maskOf(entity, column);
    if (!rule || unmaskable(access, view)) return stored;
    if (rule.error) {
      report({
        code: 'MASKING_RULE_UNSUPPORTED',
        table: entity,
        column,
        message: `The masking rule of ${entity}.${column} cannot be evaluated (${rule.error}); the column reads as null.`,
      });
      return null;
    }
    return String(value).replace(rule.regex, () => rule.character);
  }

  // A catalogue asks for every field's three rights together. Resolve imported
  // metadata and staff grants once for this table, within the caller's serialized
  // read. Do not retain either across requests or security/source edits.
  function capabilities(user, logical, columns, recordId, { compact = false } = {}) {
    const mapping = mappingOf(logical);
    const source = metadataFields(mapping?.logicalName ?? logical) ?? null;
    let parties;
    const result = plainDataObject(),
      property = { value: undefined, writable: true, enumerable: true, configurable: true };
    const rights = (read, create, update) =>
      compact ? immutableColumnRights(read, create, update) : { read, create, update };
    for (const name of columns) {
      let access;
      const column = governingColumn(mapping, name, source);
      if (!isSecuredField(mappingField(mapping, column, source))) access = rights(true, true, true);
      else {
        parties ??= partiesOf(user);
        const { read, create, update } = accessFor(parties, logical, column, recordId);
        access = rights(read, create, update);
      }
      property.value = access;
      Object.defineProperty(result, name, property);
    }
    return result;
  }

  // Create checks cancreate; update checks canupdate or an update share on the record.
  function writable(user, logical, name, operation, recordId) {
    const access = accessOf(user, logical, name, recordId);
    return operation === 'create' ? access.create : access.update;
  }

  // Masks a secured column the user can read and answers whether they can; maskRow nulls one they cannot.
  // view ({ unmask, single, formatted }) is a read the caller receives: a readable column with a masking rule answers its masked value
  // unless the read asked UnMaskedData and CanReadUnmasked allows it (All Records, or One Record on a single-record read).
  // Without view (filter evaluation) a readable column keeps its stored value. formatted: the mask is the formatted value too,
  // as a direct Web API read answers it (recorded 2026-12-22); the other reads leave the formatted value out.
  // The aliased lookup form `prefix_name_value` is assumed.
  function maskReadable(user, mapping, row, prefix, view, recordId, name) {
    const access = accessOf(user, mapping.logicalName, name, recordId);
    if (!access.read) return false;
    const plain = `${prefix}${name}`;
    if (view && Object.hasOwn(row, plain)) {
      const masked = maskedValue(mapping.logicalName, name, row[plain], access, view);
      if (masked !== row[plain]) {
        const shown = view.formatted === true && Object.hasOwn(row, plain + FORMATTED);
        row[plain] = masked;
        if (shown && masked !== null) row[plain + FORMATTED] = masked;
        else dropAnnotations(row, plain);
      }
    }
    return true;
  }
  // Nulls each secured column the user cannot read, under each name it takes in the row (formsOf), with its annotations.
  // names: the fieldNames of the caller and mapping, passed in so a projection resolves them once for all its rows.
  function maskRow(user, mapping, row, prefix = '', view = null, names = fieldNames(user, mapping)) {
    const recordId = idOf(mapping, row, prefix);
    for (const name of names.hidden) nullColumn(row, formsOf(prefix, name, names.companions.get(name)));
    for (const name of names.secured) {
      const forms = formsOf(prefix, name, names.companions.get(name));
      if (!forms.some((form) => Object.hasOwn(row, form))) continue;
      if (!maskReadable(user, mapping, row, prefix, view, recordId, name)) nullColumn(row, forms);
    }
    return row;
  }
  const readsMask = (logical, column, access, view) => maskOf(logical, column) !== null && !unmaskable(access, view);
  // A column the caller may not use as an operand: a hidden one (hiddenKind), or a readable secured column with a masking rule
  // that the view does not unmask.
  const maskedFor = (user, logical, column, view = defaultMaskView(), recordId) => {
    if (hiddenKind(user, logical, column) !== null) return true;
    column = governingColumn(mappingOf(logical), column);
    if (!isSecuredField(fieldOf(logical, column))) return false;
    const access = accessOf(user, logical, column, recordId);
    return access.read && readsMask(logical, column, access, view);
  };
  // Whether Dataverse refuses a condition on the column: it has a masking rule and the caller lacks CanReadUnmasked All
  // Records, whether it reads the column masked or not at all (recorded 2026-12-24, two runs). UnMaskedData does not matter.
  const refusesCondition = (user, logical, named) => {
    const column = governingColumn(mappingOf(logical), named);
    return (
      isSecuredField(fieldOf(logical, column)) &&
      maskOf(logical, column) !== null &&
      accessOf(user, logical, column).unmasked !== UNMASK_ALL
    );
  };
  // The mask of a value that a query computes from the column (a group, an aggregate, a count), or null when the caller gets
  // it clear. The values of rows it cannot read are null before (rowMask), so what is left comes from rows it reads.
  const resultMask = (user, logical, named, view = defaultMaskView()) => {
    const column = governingColumn(mappingOf(logical), named);
    if (!isSecuredField(fieldOf(logical, column))) return null;
    const access = accessOf(user, logical, column);
    return readsMask(logical, column, access, view)
      ? (value) => maskedValue(logical, column, value, access, view)
      : null;
  };
  // assertAggregate for one secured column.
  function assertAggregable(user, logical, column, { view, answered, hiddenAsNull }) {
    const access = accessOf(user, logical, column);
    if (!access.read && !hiddenAsNull) throw denied('read', user, column, logical);
    // The maskedFor rule over the access just read.
    if (access.read && !answered && readsMask(logical, column, access, view)) throw maskedOperand();
  }
  // A condition through a relationship tells a caller who reads the column masked which stored value it holds.
  const reportTested = (table, logical, column) => {
    store.noteOutsideRead?.();
    diagnostic?.({
      code: 'MASKING_STORED_VALUE_TESTED',
      severity: 'warning',
      table,
      readTable: logical,
      path: column,
      message: `A $filter on ${table} tests ${column} of ${logical} through a relationship. Dataverse compares the stored value, also for a caller who reads the column masked, so the caller can find the value by guessing. Where that matters, take the read permission on the column away from the caller.`,
    });
  };
  return {
    capabilities,
    assertSecurable,
    maskedFor,
    refusesCondition,
    resultMask,
    reportTested,
    /** Whether no read of this caller returns the column at all (hiddenKind), masked or not. */
    hiddenFrom: (user, logical, column) => hiddenKind(user, logical, column) !== null,
    isAdministrator: isAdmin,
    /** Whether column security covers any column of a table, whoever asks. */
    hasSecuredColumn: (logical) => securedNames(mappingOf(logical)).length > 0,
    /**
     * Projection hook: a secured column the caller may not read becomes null and loses its annotations; a readable one with a
     * masking rule answers its masked value unless c.unmasked (UnMaskedData=true) and CanReadUnmasked allow the clear value.
     * single: a single-record read (Retrieve), which CanReadUnmasked One Record unmasks. masked: a row whose masks
     * UnMaskedData does not lift. resolved: see mask.
     */
    project(c, mapping, formatted, { prefix = '', single = false, masked = false, resolved = new Map() } = {}) {
      if (!resolved.has(mapping.logicalName)) resolved.set(mapping.logicalName, fieldNames(c.user, mapping));
      const names = resolved.get(mapping.logicalName);
      if (!names.secured.length && !names.hidden.length) return;
      const view = {
        unmask: c.unmasked === true && !masked,
        single: single === true,
        formatted: Boolean(c.dataverseHttpReader) && !c.portal,
      };
      for (const row of [].concat(formatted) /* NOSONAR: preserve concat spreadability semantics */)
        maskRow(c.user, mapping, row, prefix, view, names);
    },

    /**
     * Copy of a row with the secured columns the user cannot read nulled. Other modules' responses use it via api.fieldSecurity.
     * With view ({ unmask, single }) the copy is what the caller receives, masking rules applied; without it (filter evaluation)
     * readable columns keep their stored value. `resolved`, a Map one caller keeps for one read, makes the masked column names
     * of a table resolve once instead of once per row.
     */
    mask(user, logical, row, { prefix = '', view = null, resolved = new Map() } = {}) {
      const mapping = mappingOf(logical);
      const copy = { ...row };
      if (!mapping) return copy;
      if (!resolved.has(logical)) resolved.set(logical, fieldNames(user, mapping));
      return maskRow(user, mapping, copy, prefix, view, resolved.get(logical));
    },

    /**
     * mask over the rows of one table for one caller with the same options: the names resolve once for the batch (fieldNames, as
     * project does), and each returned row is what mask returns for that row. The rows keep their order.
     */
    maskAll(user, logical, rows, { prefix = '', view = null } = {}) {
      const mapping = mappingOf(logical);
      const names = mapping ? fieldNames(user, mapping) : null;
      return rows.map((row) => {
        const copy = { ...row };
        return mapping ? maskRow(user, mapping, copy, prefix, view, names) : copy;
      });
    },

    /** The value a caller receives for one readable column (masking rule applied per view); unreadable columns read null. */
    maskValue(user, logical, column, value, view, recordId) {
      if (hiddenKind(user, logical, column) !== null) return null;
      column = governingColumn(mappingOf(logical), column);
      if (!isSecuredField(fieldOf(logical, column))) return value;
      const access = accessOf(user, logical, column, recordId);
      return access.read ? maskedValue(logical, column, value, access, view) : null;
    },

    diagnostics: () => [...reporter.diagnostics],

    canRead(user, logical, column, recordId) {
      column = governingColumn(mappingOf(logical), column);
      return !isSecuredField(fieldOf(logical, column)) || accessOf(user, logical, column, recordId).read;
    },

    /** operation: 'create' or 'update'. */
    canWrite(user, logical, column, operation, recordId) {
      return !isSecuredField(fieldOf(logical, column)) || writable(user, logical, column, operation, recordId);
    },

    /**
     * Aggregates and groupings read the raw column. columns: names on mapping, or { logical, column, method } resolved through
     * navigation paths. A secured column the caller cannot read is refused (403); a masked one is refused as an operand (400
     * 0x80041155) for every method but a presence count, unless the reader masks the result itself (masksResult, with
     * resultMask). The others are not recorded and stay refused, since over the clear value they leak the same order and
     * equality a filter would. hiddenAsNull: the reader answers this aggregate over a column the caller cannot read, whose
     * rows it evaluates with rowMask: a value is null unless a field share reveals it on its row (recorded 2026-12-23, two
     * runs; with a masking rule, whose result is masked, 2026-12-24, two runs).
     */
    assertAggregate(c, mapping, columns = []) {
      const view = { unmask: c.unmasked === true, single: false };
      for (const item of columns) {
        const {
          logical = mapping.logicalName,
          column: named,
          method,
          masksResult = false,
          hiddenAsNull = false,
        } = typeof item === 'string' ? { column: item } : item;
        const hidden = hiddenError(c.user, logical, named);
        if (hidden) throw hidden;
        const owner = logical === mapping.logicalName ? mapping : mappingOf(logical);
        const column = governingColumn(owner, named);
        const field = mappingField(owner, column);
        if (!isSecuredField(field)) continue;
        const answered = PRESENCE_AGGREGATES.has(method) || masksResult;
        assertAggregable(c.user, logical, column, { view, answered, hiddenAsNull });
      }
    },

    /**
     * Query-context row mask for a table (store.queryContext backendRowsMask): null when the table has no secured column, else
     * a function returning a copy of a row with each secured column this user cannot read nulled. Readable columns keep their
     * stored value (masking applies to what the caller receives, not to evaluation). A secured lookup is one of them: a join,
     * an expansion or a navigation over it finds no row, from either side (recorded 2026-12-24, two runs). Its
     * `hiddenColumn(column)` tells a hidden column from a stored null: null for a column that is not secured, else (row) =>
     * whether this user cannot read it.
     */
    rowMask(user, logical) {
      const mapping = mappingOf(logical);
      if (!mapping) return null;
      const source = metadataFields(mapping.logicalName) ?? null;
      const secured = isAdmin(user) ? [] : securedNames(mapping);
      const hidden = new Set(hiddenNames(user, mapping));
      const names = [...new Set([...secured, ...hidden])];
      if (!names.length) return null;
      const columns = new Map(
        names.map((name) => [name, formsOf('', name, companionsOf(mappingField(mapping, name, source), name))]),
      );
      const readable = (name, row) => !hidden.has(name) && accessOf(user, logical, name, idOf(mapping, row)).read;
      const mask = (row) => {
        let copy = row;
        for (const [name, forms] of columns) {
          const stored = forms.filter((form) => row[form] != null);
          if (!stored.length || readable(name, row)) continue;
          if (copy === row) copy = { ...row };
          for (const form of stored) copy[form] = null;
        }
        return copy;
      };
      mask.hiddenColumn = (column) => {
        const name = names.find((candidate) => columns.get(candidate).includes(column));
        return name === undefined ? null : (row) => !readable(name, row);
      };
      return mask;
    },

    /**
     * Write hook: a write naming a secured column (plain or @odata.bind) needs the matching permission. A create that names a
     * lookup as null sets nothing and needs none (recorded 2026-12-24, two runs). linkedKeys: the keys of a create that link the
     * row to one the same request names or creates; they need the update permission (dataverse-records.mjs assertNestedLink), not this one.
     */
    beforeWrite(c, mapping, { operation, data = {}, existing, linkedKeys } = {}) {
      if (operation !== 'create' && operation !== 'update') return;
      const recordId = operation === 'update' ? (idOf(mapping, existing) ?? c.target?.id) : undefined;
      const secured = securedNames(mapping);
      if (!secured.length) return;
      const written = writtenColumns(store, mapping, data, {
        create: operation === 'create',
        linkedKeys,
        kindOf: (column) => fieldKind(mappingField(mapping, column)),
      });
      for (const name of secured) {
        if (!written.has(name)) continue;
        if (writable(c.user, mapping.logicalName, name, operation, recordId)) continue;
        throw denied(operation, c.user, name, mapping.logicalName);
      }
    },

    /** Refuses a second masking rule of a name (recorded 2026-12-24, one run; an update to a taken name is not recorded). */
    assertRuleName(mapping, { operation, data = {} } = {}) {
      if (operation !== 'create' || mapping.logicalName !== 'maskingrule' || !data.name) return;
      if (!store.tableRows('maskingrule', { readOnly: true }).some((row) => key(row.name) === key(data.name))) return;
      throw new DataError(
        `Cannot complete the creation of MaskingRule because it violates a database constraint. The violation happens on the key name: ${data.name}. Please delete the existing record or use update.`,
        400,
        'InvalidRequest',
        { innerCode: '0x80072013' },
      );
    },

    /**
     * Write hook of the masking tables (recorded 2026-12-22): a masking rule is linked to text and whole numbers only, and a
     * field permission sets canreadunmasked together with canread 4, on a column that has a masking rule.
     */
    assertMaskingWrite(mapping, { operation, data = {}, existing } = {}) {
      if (operation !== 'create' && operation !== 'update') return;
      const table = mapping.logicalName;
      if (table !== 'attributemaskingrule' && table !== 'fieldpermission') return;
      const row = { ...existing, ...data };
      const entity = key(row.entityname),
        column = key(row.attributelogicalname);
      if (table === 'attributemaskingrule') {
        const field = fieldOf(entity, column);
        if (!maskable(field))
          throw new DataError(cannotMask(entity, column, field), 400, 'InvalidRequest', { innerCode: '0x80040203' });
        return;
      }
      if (!Number(data.canreadunmasked)) return;
      // The rule is recorded, the code and text of this refusal are not: Learn's AttributePermissionIsInvalid.
      if (Number(data.canread) !== ALLOWED)
        throw new DataError(
          `Permission 'CanReadUnMasked' for field '${column}' with id=${attributeIdOf(entity, column)} is invalid because 'CanRead' is false.`,
          400,
          'InvalidRequest',
          { innerCode: '0x8004f50e' },
        );
      // The status and code are recorded, the text is not.
      if (!linkOf(entity, column))
        throw new DataError(`Column '${column}' of table '${entity}' has no masking rule.`, 404, 'NotFound', {
          innerCode: '0x80040217',
        });
    },

    /** RetrievePrincipalAttributePrivileges: the field permissions a systemuser or team holds through its profiles. */
    retrievePrivileges(kind, id) {
      const { profiles } = scopeOf(kind, id);
      return [...grantsOf(profiles).values()].map((g) => ({
        AttributeId: attributeIdOf(g.entity, g.name),
        CanCreate: g.cancreate,
        CanRead: g.canread,
        CanReadUnMasked: g.canreadunmasked,
        CanUpdate: g.canupdate,
      }));
    },
  };
}

/** Extension entry: seeds its tables, exposes api.fieldSecurity and registers the bound function and the project / beforeWrite hooks. */
export const fieldSecurity = {
  name: 'dataverse-fls',
  // Column security runs locally on every read projection, query path and write (mirage/test/dataverse-fls.test.mjs,
  // fls-paths-oracles.test.mjs, read-projection-fls.test.mjs). RetrievePrincipalAttributePrivileges answers the real
  // profile grants, but who may read another principal's privileges is an assumed rule: contract.
  describe() {
    return {
      name: 'dataverse-fls',
      version: 1,
      kind: 'dataverse-extension',
      level: 'behaviour',
      operations: [{ name: 'RetrievePrincipalAttributePrivileges', level: 'contract' }],
      requires: [],
      principal: 'caller',
      stateOwner: 'store',
      lifecycle: 'per-request',
    };
  },
  install(api) {
    const { store, principals } = api;
    // The organization GUID comes from the organization row: api.settings.organizationId is null at runtime.
    const fls = createFieldSecurity({
      store,
      principals,
      metadataFields: (logical) => api.metadataFields?.(logical),
      organizationId: () => organizationRecord(store)?.organizationid,
      diagnostic: api.diagnostic ?? null,
    });
    withUnchangedMetadata(api, () => fls.assertSecurable());
    api.fieldSecurity = {
      mask: fls.mask,
      maskAll: fls.maskAll,
      maskValue: fls.maskValue,
      maskedFor: fls.maskedFor,
      refusesCondition: fls.refusesCondition,
      resultMask: fls.resultMask,
      reportTested: fls.reportTested,
      hiddenFrom: fls.hiddenFrom,
      isAdministrator: fls.isAdministrator,
      hasSecuredColumn: fls.hasSecuredColumn,
      canRead: fls.canRead,
      canWrite: fls.canWrite,
      capabilities: fls.capabilities,
      assertAggregate: fls.assertAggregate,
      rowMask: fls.rowMask,
      maskedOperand,
      diagnostics: fls.diagnostics,
    };
    for (const entity of ['systemuser', 'team']) {
      api.registry.register({
        name: 'RetrievePrincipalAttributePrivileges',
        kind: 'function',
        binding: 'entity',
        entity,
        handle: (c) => {
          const kind = c.target.mapping.logicalName;
          // Assumed: reading another principal's field permissions needs read on that principal; a user reads its own.
          const own = kind === 'systemuser' && same(c.user?.systemuserid, c.target.id);
          if (!own) principals.authorize({ user: c.user, entity: kind, operation: 'read' });
          return { status: 200, body: { AttributePrivileges: fls.retrievePrivileges(kind, c.target.id) } };
        },
      });
    }
    api.recordHooks.add('project', (c, mapping, formatted, info = {}) =>
      fls.project(c, mapping, formatted, {
        single: info.single === true,
        masked: info.masked === true,
        resolved: info.maskNames,
      }),
    );
    api.recordHooks.add('beforeWrite', (c, mapping, change) => {
      fls.beforeWrite(c, mapping, change);
      fls.assertRuleName(mapping, change);
      fls.assertMaskingWrite(mapping, change);
    });
    // The API awaits install, so the seed is committed before the first request.
    return api.change(() => ensureFieldSecurity(store));
  },
  // Re-seeds through the store only: reset runs inside the server's change queue (see dataverse-extensions.mjs).
  reset(api) {
    return ensureFieldSecurity(api.store);
  },
  seedMappings: (api) => seedMappings(api.store),
};
