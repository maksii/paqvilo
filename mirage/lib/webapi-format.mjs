// Web API JSON shaping: lookup properties, formatted-value annotations and
// row versions, following the documented Dataverse/Power Pages responses
// (power-pages/configure/read-operations; data-platform/webapi/query/select-columns
// and fetchxml/select-columns).
import { mappedODataPropertyOrder, orderODataProperties } from './odata-property-order.mjs';
import { columnOptions } from './column-options.mjs';
import { fiscalGroupLabel } from './fiscal-calendar.mjs';
import { isElastic } from './dataverse-elastic.mjs';
import { isExactNumeric } from './exact-numeric.mjs';
import { compileFormattedTimeZone } from './formatted-time-zone.mjs';
import { pickLabel, translatedLabel } from './solution-xml.mjs';
import {
  ownerNavigation,
  standardFields,
  standardTableDef,
  unnamedLookup,
  unnavigatedLookup,
} from './dataverse-standard.mjs';
import {
  fieldKind,
  formattedValue,
  guidKey,
  isDateOnlyField,
  isoUtc,
  own,
  parseDateValue,
  primaryNameValue,
  scalar,
  linkedColumnName,
} from './dataverse-values.mjs';

// A row carries an ETag when its table has a row version: a standard table whose pinned definition lists no versionnumber
// column answers none (live cov6-operations 1797653526063 r6-key-index-job-read.failed and .active, asyncoperation; every
// recorded plugintracelog read; workflow and account, which list it, carry one).
const versioned = new Map();
function rowVersioned(mapping) {
  const logical = mapping?.logicalName;
  if (!versioned.has(logical)) {
    const definition = standardTableDef(logical);
    versioned.set(logical, !definition?.attributes || Object.hasOwn(definition.attributes, 'versionnumber'));
  }
  return versioned.get(logical);
}

export const FORMATTED = '@OData.Community.Display.V1.FormattedValue';
const ATTRIBUTE_NAME = '@OData.Community.Display.V1.AttributeName';
export const LOOKUP_LOGICAL = '@Microsoft.Dynamics.CRM.lookuplogicalname';
export const NAVIGATION = '@Microsoft.Dynamics.CRM.associatednavigationproperty';
const SYSTEM_DATES = new Set(['createdon', 'modifiedon', 'overriddencreatedon']);
const isPrivate = (key) => /^__sim/i.test(key);
const isLookupObject = (value) =>
  value && typeof value === 'object' && !Array.isArray(value) && own(value, 'id') && own(value, 'logical_name');
const isChoiceObject = (value) =>
  value && typeof value === 'object' && !Array.isArray(value) && own(value, 'value') && !own(value, 'id');
const rowKey = (value) => {
  const raw = scalar(value);
  return raw == null ? null : String(guidKey(raw) ?? raw).toLowerCase();
};

// Both Web API and connector responses fill in the owner navigation annotation. Owningteam is assumed null.
const OWNER_FIELDS = ['ownerid', 'owningbusinessunit'];
export function shapeOwnerAnnotations(formatted, logical) {
  for (const field of OWNER_FIELDS) {
    const key = `_${field}_value`;
    if (formatted[key] != null && formatted[`${key}${NAVIGATION}`] === undefined)
      formatted[`${key}${NAVIGATION}`] = field === 'ownerid' ? ownerNavigation(logical) : field;
  }
  delete formatted[`_owninguser_value${FORMATTED}`];
  delete formatted[`_owninguser_value${NAVIGATION}`];
}

/** The text of an amount in `currency`: its symbol and precision (the column keeps its own with PrecisionSource 0). */
export function statedMoneyText(value, definition, currency, settings = {}) {
  const precision =
    definition?.precisionSource === 0
      ? definition
      : { ...definition, precision: currency.currencyprecision ?? definition?.precision };
  const text = formattedValue(value, precision, {
    ...settings,
    currencySymbol: currency.currencysymbol ?? settings.currencySymbol,
  });
  return value.value?.startsWith?.('-') ? text.replace(/^([^\d-]*)-(.*)$/, '($1$2)') : text;
}

/** The wire text of a multi-select value stored as an array: the comma text the string-stored row keeps. */
export const multiChoiceText = (value) => value.join(',');

/**
 * Create a formatter bound to one request.
 * options: { store, identity, metadata(logical) -> fields, formatting }
 */
const CURRENCY_LOOKUP = '_transactioncurrencyid_value';
const fieldTypeOf = (field) => String(field?.dataverseType ?? field?.type ?? '').toLowerCase();
const tableNameColumn = (field) => String(field?.columnMetadata?.type ?? fieldTypeOf(field)) === 'entityname';
export function createWebApiFormatter({ store, identity: _identity = {}, metadata, formatting = {}, navigationOf }) {
  formatting = { ...formatting, timeZoneOffsetAt: compileFormattedTimeZone(formatting.formattedValueTimeZone) };
  // A choice column created through the metadata API or a Solution import keeps its labels in its option set facts, or
  // names a global set; its formatted value reads them there when the column has no options list of its own.
  const choiceOptionsOf = (field, type) => {
    const options = columnOptions(store, field);
    if (!Array.isArray(options)) return null;
    // Options parsed from a Solution file keep their labels per language; the formatted value uses the 1033 one.
    if (type !== 'bit')
      return options.map(({ value, label, labels }) => ({ value, label: label ?? pickLabel(labels) }));
    // A Yes/No option without a label of its own formats as Yes or No.
    return options.map(({ value, labels }) => ({ value, label: pickLabel(labels) })).filter((option) => option.label);
  };
  // The local rows of users and teams keep their choices as numbers; their labels are the platform's own.
  const choiceOf = (logical, attribute, field) => {
    if (field?.dataverseType !== 'int') return field;
    const standard = standardFields(logical)[attribute];
    return ['picklist', 'state', 'status'].includes(fieldTypeOf(standard))
      ? { ...standard, options: field.options ?? standard.options }
      : field;
  };
  const propertyOrders = new Map();
  const choiceDefinitions = new Map();
  const definition = (logical, attribute) => {
    const field = choiceOf(logical, attribute, store.fieldDefinition(logical, attribute, metadata));
    if (!field || Array.isArray(field.options)) return field;
    const type = String(field.dataverseType ?? field.type ?? '').toLowerCase();
    if (type !== 'picklist' && type !== 'multiselectpicklist' && type !== 'bit') return field;
    // One request formats many rows of the same column; resolve its options once.
    const key = `${logical}\u0000${attribute}`;
    if (!choiceDefinitions.has(key)) {
      const options = choiceOptionsOf(field, type);
      choiceDefinitions.set(key, options ? { ...field, options } : field);
    }
    return choiceDefinitions.get(key);
  };
  // A column that names a table formats as the table's display name (live cov2-cross cross.std-email-activityparties and
  // cov9-writes/1797673579065 writes.r9-attachment-create-with-body.read: activitytypecode and objecttypecode "Email").
  const tableLabel = (logical) => {
    let mapping = null;
    try {
      mapping = mappingFor(logical);
    } catch (error) {
      if (error.status !== 404 && error.code !== 'UnknownEntity') throw error;
    }
    const label = pickLabel(standardTableDef(logical)?.labels) ?? mapping?.label ?? undefined;
    return translatedLabel(label, mapping?.dataverseMetadata?.labels?.DisplayName);
  };
  const storedRows = new Map();
  // An elastic partition is case sensitive, even when the GUID is not.
  const indexKey = (mapping, key, partition) => (isElastic(mapping) ? JSON.stringify([key, partition ?? null]) : key);
  const storedRow = (mapping, id, partition = id?.partitionid) => {
    const key = rowKey(id);
    if (key == null) return null;
    // The store's primary-key index is keyed by ID alone. Elastic rows require the partition as well.
    // ponytail: those tables index every row once per request; upgrade: indexed lookup over virtual rows.
    const raw = scalar(id);
    const subset = typeof raw === 'string' && !isElastic(mapping) ? store.primaryKeySubset(mapping, [raw]) : null;
    if (subset) return subset.findLast((row) => rowKey(row[mapping.idColumn]) === key) ?? null;
    if (!storedRows.has(mapping.logicalName)) {
      const index = new Map();
      for (const row of store.tableRows(mapping.logicalName, { readOnly: true }))
        index.set(indexKey(mapping, rowKey(row[mapping.idColumn]), row.partitionid), row);
      storedRows.set(mapping.logicalName, index);
    }
    return storedRows.get(mapping.logicalName).get(indexKey(mapping, key, partition)) ?? null;
  };
  // FetchXML columns and expanded rows can resolve the same table repeatedly. A resolution
  // creates a new wrapper and can merge virtual relationships into a fresh object.
  const mappings = new Map();
  const mappingFor = (entity) => {
    if (!mappings.has(entity)) mappings.set(entity, store.resolveMapping(entity, { readOnly: true }));
    return mappings.get(entity);
  };
  const names = new Map();
  /**
   * Lookup FormattedValue is the lookup's own name column, so it is returned
   * even when the caller can't read the related table (the platform: anonymous
   * reference terms carry their list name although lists are denied).
   */
  const targetName = (logical, id, partition) => {
    const key = `${logical}\u0000${rowKey(id)}${partition == null ? '' : '\u0000' + partition}`;
    if (!names.has(key)) {
      let name;
      try {
        const mapping = mappingFor(logical);
        name = primaryNameValue(mapping, storedRow(mapping, id, partition));
      } catch (error) {
        if (error.status !== 404) throw error;
      }
      names.set(key, name);
    }
    return names.get(key);
  };
  // Store resolutions can share relationships even when their wrappers differ. Keep distinct
  // mappings separate and preserve declaration order for polymorphic lookup selection.
  const candidatesByRelationships = new WeakMap();
  const singleValued = ({ idColumn, relationships }, attribute) => {
    if (attribute === idColumn || !relationships) return [];
    let index = candidatesByRelationships.get(relationships);
    if (!index) {
      index = Map.groupBy(
        Object.keys(relationships).filter((key) => relationships[key].many === false),
        (key) => relationships[key].from,
      );
      candidatesByRelationships.set(relationships, index);
    }
    return index.get(attribute) ?? [];
  };
  /** Resolve the relationship behind a lookup column (polymorphic lookups by target). */
  const lookupOf = (mapping, attribute, value) => {
    const candidates = singleValued(mapping, attribute);
    const logical = isLookupObject(value) ? value.logical_name : null;
    const target = (key) => mappingFor(mapping.relationships[key].entity);
    let chosen = logical ? candidates.find((key) => target(key).logicalName === logical) : undefined;
    if (chosen == null && candidates.length > 1 && value != null)
      chosen = candidates.find((key) => storedRow(target(key), value));
    chosen ??= candidates[0];
    if (chosen != null) return { navigation: chosen, entity: target(chosen).logicalName };
    // A platform lookup that no relationship of the export declares.
    const platform = navigationOf?.(mapping, attribute);
    if (platform && !platform.many && !platform.principal && (!logical || logical === platform.entity))
      // The service names no navigation for the user and team lookups (createdby, modifiedby, owninguser).
      return {
        navigation: platform.entity === 'systemuser' || platform.entity === 'team' ? null : attribute,
        entity: platform.entity,
      };
    return untiedLookup(mapping, attribute, value, logical);
  };
  // A lookup no relationship ties to its table: the table its definition or its value names.
  const untiedLookup = (mapping, attribute, value, logical) => {
    const targets =
      definition(mapping.logicalName, attribute)?.targets ??
      standardTableDef(mapping.logicalName)?.attributes?.[attribute]?.targets;
    // A platform lookup to a table no store holds is navigated by its own name (live cov9-writes/1797673579065
    // writes.r9-attachment-create-with-body.read: _attachmentid_value navigates attachmentid to attachment).
    const single = Array.isArray(targets) && targets.length === 1 ? targets[0] : null;
    if (single && (!logical || logical === single) && !holdsTable(single))
      return { navigation: attribute, entity: single };
    if (logical) return { navigation: null, entity: logical };
    if (single) return { navigation: null, entity: single };
    // A lookup to several tables that no relationship declares names the one holding the row (live cov2-fetchxml
    // std.contact-customer-lookup: an owner).
    const holder = Array.isArray(targets) && value != null ? targets.find((entity) => holdsRow(entity, value)) : null;
    return holder ? { navigation: null, entity: holder } : null;
  };
  const holdsTable = (logical) => Object.hasOwn(store.state.mappings ?? {}, logical);
  const holdsRow = (logical, id) => {
    try {
      return storedRow(mappingFor(logical), id) != null;
    } catch (error) {
      if (error.status !== 404) throw error;
      return false;
    }
  };
  // A file or image column keeps its own name though a FileAttachment relationship carries it, empty too (dec17-portal
  // r7b-spare-zero-ab-1797670149150 zero-byte-upload:column listed.a and listed.b: "pqpcf_file": null; probe-fields-more
  // file-select-column: the column's id), as webapi-policy lookupColumn selects it. A uniqueidentifier column is a plain
  // property too (dataverse-values isLookupProperty; the candidates are indexed here).
  const isLookupColumn = (mapping, attribute, value) =>
    attribute !== mapping.idColumn &&
    !['file', 'image'].includes(fieldTypeOf(definition(mapping.logicalName, attribute))) &&
    (isLookupObject(value) ||
      (singleValued(mapping, attribute).length > 0 &&
        fieldKind(definition(mapping.logicalName, attribute)) !== 'guid') ||
      fieldKind(definition(mapping.logicalName, attribute)) === 'lookup');

  /** JSON value of a column: choices as numbers, lookups as ids, UTC instants. */
  const outputValue = (value, columnDefinition, key) => {
    if (value == null) return null;
    if (isExactNumeric(value)) return value;
    if (isChoiceObject(value)) return value.value;
    if (isLookupObject(value)) return value.id;
    const kind = fieldKind(columnDefinition);
    // A multi-select value stored as an array (a plug-in or SDK write) leaves as the stored comma string does.
    if (kind === 'multichoice' && Array.isArray(value)) return multiChoiceText(value);
    if (
      typeof value === 'string' &&
      (kind === 'datetime' || (!kind && (SYSTEM_DATES.has(key) || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value))))
    ) {
      const parsed = parseDateValue(value);
      if (parsed)
        // A date-only input literal does not change the column's behavior.
        // UserLocal columns with date display format still return an instant;
        // only metadata-declared DateOnly columns use a bare date here.
        return isDateOnlyField(columnDefinition) ? isoUtc(parsed.ms, { dateOnly: true }) : isoUtc(parsed.ms);
    }
    return value;
  };
  const formatted = (value, columnDefinition, key) => {
    if (value == null) return undefined;
    if (typeof value === 'string' && tableNameColumn(columnDefinition)) return tableLabel(value);
    if (isExactNumeric(value)) return formattedValue(value, columnDefinition, formatting);
    if (isChoiceObject(value)) return value.label ?? formattedValue(value.value, columnDefinition, formatting);
    if (fieldKind(columnDefinition)) return formattedValue(value, columnDefinition, formatting);
    if (typeof value === 'boolean') return value ? 'Yes' : 'No';
    if (typeof value === 'string' && (SYSTEM_DATES.has(key) || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)))
      return formattedValue(value, { dataverseType: 'datetime' }, formatting);
    return undefined;
  };

  /** Write one lookup value and its annotations into `out` under `key`. */
  const writeLookup = (out, mapping, attribute, value, key, { navigation = true, row } = {}) => {
    if (value == null || value === '') {
      out[key] = null;
      return;
    }
    const lookup = lookupOf(mapping, attribute, value);
    const id = scalar(value);
    let name;
    if (lookup && !unnamedLookup(mapping.logicalName, attribute, row)) {
      const fallbackName = isLookupObject(value) ? value.name : undefined;
      // Only the target name is shared. Each referring row has its own saved fallback.
      const partition = value?.partitionid ?? row?.[`${attribute}pid`];
      name = targetName(lookup.entity, id, partition) ?? fallbackName;
    }
    if (name != null) out[`${key}${FORMATTED}`] = name;
    if (navigation && lookup?.navigation && !unnavigatedLookup(mapping.logicalName, attribute, lookup.entity))
      out[`${key}${NAVIGATION}`] = lookup.navigation;
    if (lookup?.entity) out[`${key}${LOOKUP_LOGICAL}`] = lookup.entity;
    out[key] = id;
  };

  // The first related row of each expanded collection, over all rows of the answer: rows without any are skipped.
  const leadingRows = new WeakMap();
  const leadingRow = (spec, relationship, rows) => {
    if (!spec.select || relationship.intersect || !rows.length) return null;
    if (!leadingRows.has(spec.source)) leadingRows.set(spec.source, rows[0]);
    return leadingRows.get(spec.source);
  };
  const writeExpanded = (out, key, value, target, spec, { listed, relationship }) => {
    if (Array.isArray(value)) {
      const lead = leadingRow(spec, relationship, value);
      out[key] = value.map((item) => formatEntity(item, target, { etag: true, expand: spec.expand, listed, lead }));
    } else if (value == null) out[key] = null;
    else out[key] = formatEntity(value, target, { etag: spec.lookupEtag, expand: spec.expand });
  };

  // Portal file reads include the stored name alongside a selected file id, without changing $select or its context
  // (dec17-portal probe-fields-more-ab-1797630461873 file-select-column:select after.a/b). A single row leaves out the
  // name of an empty file (recorded live 2026-12-22, two equal runs). In a $select list `lead`, the first row, decides:
  // with a file there every row has the name, null for an empty file, else no row has it. The first related row of the
  // whole answer decides so for a collection in $expand (recorded 2026-12-24, two runs). Each page decides for itself, as
  // in the Dataverse Web API; a second page of the portal was not recorded. Not recorded either, and answered with null in
  // a list: a read without $select and the rows of a many-to-many relationship.
  const writeFileName = (out, stored, key, value, { listed, lead }) => {
    if (lead && lead[key] == null) return;
    const name = `${key}_name`;
    if (value == null && (listed || lead)) out[name] = null;
    if (value != null && stored?.[key] === value && typeof stored[name] === 'string') out[name] = stored[name];
  };

  const lookupSource = (stored, attribute, value) => {
    if (!stored || !own(stored, attribute)) return value;
    const saved = stored[attribute];
    if (!formatting.projectedLookups) return saved;
    // Selecting _column_value strips the reference type. Only restore it for the same projected ID.
    if (typeof value !== 'string' || !value || !isLookupObject(saved) || rowKey(value) !== rowKey(saved.id))
      return value;
    return { ...saved, id: value };
  };

  const formatEntityProperty = (out, key, value, mapping, stored, expanded, { listed = false, lead = null } = {}) => {
    const spec = expanded.get(key);
    const relationship = spec && (mapping.relationships?.[key] ?? navigationOf?.(mapping, key));
    if (relationship) {
      const target = mappingFor(relationship.entity);
      writeExpanded(out, key, value, target, spec, { listed, relationship });
      return;
    }
    const lookupProperty = /^_(.+)_value$/.exec(key);
    if (lookupProperty) {
      const attribute = lookupProperty[1];
      const source = lookupSource(stored, attribute, value);
      writeLookup(out, mapping, attribute, source ?? null, key, { row: stored });
      return;
    }
    if (isLookupColumn(mapping, key, value)) {
      writeLookup(out, mapping, key, value ?? null, `_${key}_value`);
      return;
    }
    const columnDefinition = definition(mapping.logicalName, key);
    const currency =
      formatting.rowCurrency && fieldKind(columnDefinition) === 'money' ? amountCurrency(mapping, key, stored) : null;
    const text = currency
      ? formattedValue(value, columnDefinition, { ...formatting, currencySymbol: currency.currencysymbol ?? '' })
      : formatted(value, columnDefinition, key);
    if (text != null) out[`${key}${FORMATTED}`] = text;
    out[key] = outputValue(value, columnDefinition, key);
    if (formatting.fileNames && fieldTypeOf(columnDefinition) === 'file')
      writeFileName(out, stored, key, value, { listed, lead });
  };

  // formatting.rowCurrency (the portal Web API): a money amount is stated in its row's transaction currency, and a row
  // whose money column is read answers that currency lookup too, selected or not (dec17-portal
  // r7-spare-config-ab-1797662242300 negative-money-formatted-value:read-patched and r7-config-probe:select, listed.a and
  // listed.b: "(₴1,234.50)" and _transactioncurrencyid_value with $select=pqpcf_name,pqpcf_money).
  const rowCurrency = (stored) => {
    const id = stored?.transactioncurrencyid == null ? null : rowKey(scalar(stored.transactioncurrencyid));
    if (id == null) return null;
    return store.tableRows('transactioncurrency').find((row) => rowKey(row.transactioncurrencyid) === id) ?? null;
  };
  // The `_base` companion of a money column is stated in the base currency (recorded 2026-12-24, one recording with two reads).
  const amountCurrency = (mapping, key, stored) => {
    const own = rowCurrency(stored);
    const companion =
      own &&
      key.endsWith('_base') &&
      fieldKind(definition(mapping.logicalName, key.slice(0, -'_base'.length))) === 'money';
    return companion ? formatting.baseCurrency() : own;
  };
  const writeRowCurrency = (out, mapping, stored) => {
    if (!formatting.rowCurrency || stored?.transactioncurrencyid == null) return;
    const money = Object.keys(out).some(
      (key) => !key.includes('@') && fieldKind(definition(mapping.logicalName, key)) === 'money',
    );
    if (!money) return;
    for (const key of Object.keys(out)) if (key.split('@')[0] === CURRENCY_LOOKUP) delete out[key];
    const currency = rowCurrency(stored);
    if (currency?.currencyname != null) out[`${CURRENCY_LOOKUP}${FORMATTED}`] = currency.currencyname;
    out[`${CURRENCY_LOOKUP}${NAVIGATION}`] = 'transactioncurrencyid';
    out[`${CURRENCY_LOOKUP}${LOOKUP_LOGICAL}`] = 'transactioncurrency';
    out[CURRENCY_LOOKUP] = rowKey(scalar(stored.transactioncurrencyid));
  };

  const fetchColumnInfo = (key, column, info) => {
    let entity = info.root,
      attribute = key;
    if (column) {
      entity = column.entity;
      attribute = column.attribute;
    } else if (key.includes('.')) {
      const alias = key.slice(0, key.indexOf('.'));
      entity = info.aliases[alias] ?? entity;
      attribute = linkedColumnName(key.slice(key.indexOf('.') + 1));
    }
    // A cross-applied lookup goes by its schema name and is no lookup of the row (live q17w p.linkup.94).
    const applied = column?.alias != null && key !== attribute;
    const rootColumn = !column?.aliased && !key.includes('.') && !applied;
    return { entity, attribute, rootColumn };
  };

  const writeFetchAggregate = (out, key, value, source, column, authored) => {
    // A Dataverse caller's aggregate is written with the column's own format: a double average with its precision, a
    // date as a date; a fiscal period or year as its name (live q17 p.aggregate.49, .53, .70, r.1.292).
    const ofColumn = !authored && source && /^(?:sum|avg|min|max)$/.test(column?.aggregate ?? '');
    const text = ofColumn && typeof value === 'string' && fieldKind(source) === 'datetime';
    const fiscal = authored ? undefined : fiscalGroupLabel(store, column?.dategrouping, value);
    if (fiscal !== undefined) out[`${key}${FORMATTED}`] = fiscal;
    else if ((isExactNumeric(value) && source) || (ofColumn && typeof value === 'number') || text)
      out[`${key}${FORMATTED}`] = formattedValue(value, source, formatting);
    else if (typeof value === 'number')
      out[`${key}${FORMATTED}`] = formattedValue(
        value,
        { dataverseType: Number.isInteger(value) ? 'int' : 'decimal' },
        formatting,
      );
  };

  // Whether a column is the generated label of a lookup, asked once per column of a page: the answer can scan its table.
  const lookupLabels = new WeakMap();
  const isLookupLabel = (info, mapping, attribute) => {
    const labels = lookupLabels.get(info),
      key = `${mapping.logicalName}\u0000${attribute}`;
    if (!labels.has(key)) labels.set(key, Boolean(store.fetchLookupDisplayField(mapping, attribute, metadata)));
    return labels.get(key);
  };
  const formatFetchValue = (out, key, value, column, info, authoredPortalFetchXml) => {
    const { entity, attribute, rootColumn } = fetchColumnInfo(key, column, info);
    if (!rootColumn) out[`${key}${ATTRIBUTE_NAME}`] = attribute;
    if (column?.aggregate || column?.dategrouping) {
      writeFetchAggregate(out, key, value, definition(entity, attribute), column, authoredPortalFetchXml);
      out[key] = value;
      return;
    }
    const mapping = mappingFor(entity);
    if (isLookupColumn(mapping, attribute, value)) {
      writeLookup(out, mapping, attribute, value, rootColumn ? `_${attribute}_value` : key, {
        navigation: rootColumn,
      });
      return;
    }
    // A generated lookup label is text even when the export has no field definition for it.
    const columnDefinition =
      definition(entity, attribute) ??
      (authoredPortalFetchXml && column && isLookupLabel(info, mapping, attribute)
        ? { dataverseType: 'nvarchar' }
        : undefined);
    const text = formatted(value, columnDefinition, attribute);
    if (text != null) out[`${key}${FORMATTED}`] = text;
    out[key] = outputValue(value, columnDefinition, attribute);
  };

  // The export of a site writes a relationship to web roles as a member of the record. An answer has that name only for the
  // rows of the relationship, when it expands it.
  const siteRelationships = (mapping) => store.virtualTables?.()?.relationships?.[mapping.logicalName] ?? {};

  /**
   * Format one OData entity. `projected` is the store projection (with
   * expanded navigation values); the stored row supplies lookups and version.
   * Expanded collections carry row ETags. On keyed reads only the first level of single-valued expansions carries
   * the related record's ETag (recorded live 2026-12-15 and 2026-12-22). `listed` marks a row of a list, or of a
   * collection expanded in one; `lead` is the row that decides whether the rows name their files (writeFileName).
   */
  function formatEntity(
    projected,
    mapping,
    { etag = true, expand = [], keyed = false, listed = false, lead = null } = {},
  ) {
    if (projected == null) return projected;
    const stored = storedRow(mapping, projected[mapping.idColumn], projected.partitionid);
    const out = {};
    if (etag && stored && rowVersioned(mapping)) out['@odata.etag'] = store.etag(stored);
    if (formatting.primaryKeyFirst && !isPrivate(mapping.idColumn) && own(projected, mapping.idColumn))
      formatEntityProperty(out, mapping.idColumn, projected[mapping.idColumn], mapping, stored, new Map());
    // Only navigation properties named in $expand are expanded entities; a
    // single-valued navigation may share its name with the lookup column.
    const expanded = new Map(
      (expand ?? []).map((spec) => [spec.navigation, { ...spec, source: spec, lookupEtag: keyed }]),
    );
    const relationships = siteRelationships(mapping);
    for (const key of Object.keys(projected)) {
      if (isPrivate(key) || key.includes('@')) continue;
      if (formatting.primaryKeyFirst && key === mapping.idColumn) continue;
      if (!expanded.has(key) && own(relationships, key)) continue;
      const value = projected[key];
      formatEntityProperty(out, key, value, mapping, stored, expanded, { listed, lead });
    }
    writeRowCurrency(out, mapping, stored);
    return orderEntity(out, mapping);
  }

  // A list expansion adds its inverse lookup after projection. Rank the completed row again.
  function orderEntity(out, mapping) {
    if (!formatting.primaryKeyFirst) return out;
    if (!propertyOrders.has(mapping)) propertyOrders.set(mapping, mappedODataPropertyOrder(mapping));
    return orderODataProperties(out, propertyOrders.get(mapping));
  }

  /**
   * Format one FetchXML row using the evaluator's column descriptors. FetchXML
   * Web API results omit null values; aliased and linked columns carry
   * AttributeName; only root lookups name their navigation property.
   */
  function formatFetchRow(row, info, { authoredPortalFetchXml = false } = {}) {
    if (!lookupLabels.has(info)) lookupLabels.set(info, new Map());
    const rootMapping = mappingFor(info.root);
    const out = {};
    if (!info.aggregate && row[info.idColumn] != null && rowVersioned(rootMapping)) {
      const stored = storedRow(rootMapping, row[info.idColumn], row.partitionid);
      if (stored) out['@odata.etag'] = store.etag(stored);
    }
    const byKey = new Map(info.columns.map((column) => [column.key, column]));
    const relationships = siteRelationships(rootMapping);
    for (const [key, value] of Object.entries(row)) {
      if (isPrivate(key) || key.includes('@') || value == null || value === '') continue;
      if (own(relationships, key)) continue;
      formatFetchValue(out, key, value, byKey.get(key), info, authoredPortalFetchXml);
    }
    return out;
  }

  /** One column's definition and the text of its values, for a caller that formats many rows of it. */
  const columnText = (logical, attribute) => {
    const columnDefinition = definition(logical, attribute);
    return { definition: columnDefinition, text: (value) => formatted(value, columnDefinition, attribute) };
  };

  return { formatEntity, formatFetchRow, storedRow, mappingFor, orderEntity, writeLookup, columnText };
}
