import { standardFieldDefinition } from './dataverse-standard.mjs';
import { isExactNumeric } from './exact-numeric.mjs';
import { dateTimeBehavior } from './dataverse-values.mjs';
import { imageAttributes, isPrivateRowColumn } from './plugin-images.mjs';
import { pipelineFormattedValues } from './plugin-formatted-values.mjs';
import { sdkReadColumns } from './plugin-sdk-query.mjs';
import {
  canonicalSdkId as canon,
  sdkGuidPattern as uuid,
  typedSdkValue as typed,
  unsupportedSdk,
} from './plugin-sdk-values.mjs';
import { cloneStateData } from './state-clone.mjs';

// The stored row of a mapping whose primary key is `id` (case- and brace-insensitive), through the store's row index.
const storedRowById = (store, mapping, id, partitionId) => {
  const rows = store.tableRows(mapping.logicalName, { readOnly: true });
  return rows[store.rowIndex(mapping, rows, canon(id), { partitionId })];
};
/* NOSONAR */ export function recordToSdkEntity(store, entity, row, columns) {
  if (columns === undefined) columns = { allColumns: true };
  const mapping = store.resolveMapping(entity),
    attributes = {},
    formattedValues = {};
  let platform;
  const platformField = (name) => {
    platform ??= store.platformFields?.(mapping.logicalName) ?? {};
    return platform[name];
  };
  const reference = (logicalName, id, suppliedName, partitionId, key) => {
    let target;
    try {
      target = store.resolveMapping(logicalName, { readOnly: true });
    } catch (error) {
      if (error.code !== 'UnknownEntity') throw error;
    }
    const primaryName =
        target &&
        (target.nameColumn ??
          target.primaryNameColumn ??
          Object.entries(target.fields ?? target.fieldMetadata ?? {}).find(
            ([, definition]) => definition.isPrimaryName,
          )?.[0]),
      record = primaryName ? storedRowById(store, target, id, partitionId) : null,
      name = suppliedName ?? record?.[primaryName] ?? null;
    // A message Target's references carry no resolved names (native Create/Update Targets: Name null), unless the
    // Target also carries the lookup's yominame (Assign's ownerid and owneridyominame); retrieved rows and images name them.
    const namedTarget = key != null && Object.hasOwn(row ?? {}, key + 'yominame') && row[key + 'yominame'] != null;
    return { $type: 'EntityReference', logicalName, id, name: columns.target && !namedTarget ? null : name };
  };
  for (const [key, value] of Object.entries(row ?? {})) {
    if (isPrivateRowColumn(key)) continue;
    if (!columns.allColumns && !(columns.columns ?? []).includes(key)) continue;
    // Native plug-in entities carry the row version only as Entity.RowVersion: all-column and Target/image projections
    // omit the versionnumber attribute; an explicit ColumnSet that names it keeps it.
    if (key === 'versionnumber' && (columns.allColumns || columns.target || columns.image)) continue;
    // An image omits a column the table marks unreadable (native mergeAccount images: no isprivate; Targets keep it).
    if (
      columns.image &&
      (standardFieldDefinition(store, mapping.logicalName, key) ?? store.fieldDefinition(mapping.logicalName, key))
        ?.validForRead === false
    )
      continue;
    if (value == null) {
      attributes[key] = null;
      continue;
    }
    // Platform columns a Solution export omits (createdon, transactioncurrencyid, exchangerate, <money>_base)
    // are typed from the organization's attribute metadata.
    let field = store.fieldDefinition(mapping.logicalName, key);
    if (field == null) field = platformField(key);
    field ??= {};
    const type = String(field.dataverseType ?? field.type ?? '').toLowerCase();
    if (value && typeof value === 'object' && value.id && value.logical_name)
      attributes[key] = reference(value.logical_name, value.id, value.name, value.partitionid ?? row[`${key}pid`], key);
    else if (
      Array.isArray(value) &&
      (type === 'partylist' || (type === '' && value.length > 0 && value.every((item) => item?.partyid)))
    )
      // A party list in a Target is an Entity[] of activityparty entities (hosted F2 basic form Create Target).
      attributes[key] = {
        $type: 'SdkArray',
        elementType: 'Entity',
        values: value.map((party) =>
          recordToSdkEntity(store, 'activityparty', party, { allColumns: true, target: true }),
        ),
      };
    else if (['lookup', 'customer', 'owner'].includes(type) && typeof value === 'string') {
      // A thin mapping field ({ dataverseType } only, a standard table's stand-in) takes its targets from the
      // organization's attribute metadata (account masterid: account, native mergeAccount read-back).
      let targets = field.targets;
      if (targets == null) targets = platformField(key)?.targets;
      if (targets === undefined && type === 'lookup') {
        const relationships = Object.values(mapping.relationships ?? {}).filter(
          (relationship) => relationship?.many === false && canon(relationship.from) === canon(key),
        );
        const declared = [];
        for (const relationship of relationships) {
          let related;
          try {
            related = store.resolveMapping(relationship.entity);
          } catch (error) {
            if (error.code !== 'UnknownEntity') throw error;
          }
          if (!related || canon(relationship.to) !== canon(related.idColumn)) {
            declared.push(null);
            break;
          }
          declared.push(related.logicalName);
        }
        targets = declared.includes(null) ? [] : [...new Set(declared)];
      }
      // A polymorphic lookup (customer, owner, regarding) stored as a bare GUID names its table in the row's type
      // column (<column>type, as owneridtype); without one the target stays ambiguous (never guessed from row presence).
      const companion = row[key + 'type'];
      if (uuid.test(value) && typeof companion === 'string' && !(Array.isArray(targets) && targets.length === 1)) {
        let known = null;
        try {
          known = store.resolveMapping(companion);
        } catch (error) {
          if (error.code !== 'UnknownEntity') throw error;
        }
        if (known && (!targets?.length || targets.includes(known.logicalName))) targets = [known.logicalName];
      }
      if (
        !uuid.test(value) ||
        !Array.isArray(targets) ||
        targets.length !== 1 ||
        typeof targets[0] !== 'string' ||
        !/^[a-z]\w*$/i.test(targets[0])
      )
        unsupportedSdk('SDK lookup GUID requires one exact source-declared target table.');
      attributes[key] = reference(targets[0], canon(value), undefined, row[`${key}pid`], key);
    } else if (['money', 'decimal'].includes(type)) {
      let text = String(value?.value ?? value);
      // A stored decimal (an image row, or a value only the platform writes) carries its storage scale: ten
      // places, or the column's precision when larger (native images: 1.5000000000; exchangerate 1.000000000000).
      const scale = Math.max(10, Number.isInteger(field.precision) ? field.precision : 0),
        match = /^-?\d+(?:\.(\d*))?$/.exec(text);
      if (type === 'decimal' && (columns.image || field.validForCreate === false) && match)
        text = (match[1] === undefined ? text + '.' : text) + '0'.repeat(Math.max(0, scale - (match[1] ?? '').length));
      attributes[key] = typed(type === 'money' ? 'Money' : 'Decimal', text);
    } else if (type === 'bigint') attributes[key] = typed('Int64', String(value?.value ?? value));
    else if (['double', 'float'].includes(type)) {
      const raw = isExactNumeric(value) ? value.value : value;
      let number = Number.NaN;
      if (typeof raw === 'number') number = raw;
      else if (typeof raw === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw))
        number = Number(raw);
      if (!Number.isFinite(number)) unsupportedSdk('SDK Double requires a finite numeric source value.');
      attributes[key] = typed('Double', String(number));
    } else if (['choice', 'picklist', 'state', 'status', 'optionset'].includes(type)) {
      const option = value?.value ?? value;
      attributes[key] = typed('OptionSetValue', option);
      const label = value?.label ?? field.options?.find((entry) => Number(entry.value) === Number(option))?.label;
      if (typeof label === 'string') formattedValues[key] = label;
    } else if (type === 'multiselectpicklist') {
      const parsed =
        typeof value === 'string' && /^\s*\[/.test(value)
          ? (() => {
              try {
                return JSON.parse(value).map((item) =>
                  item && typeof item === 'object' ? (item.Value ?? item.value) : item,
                );
              } catch {
                return null;
              }
            })()
          : value;
      let values = null;
      if (Array.isArray(parsed)) values = parsed;
      else if (typeof parsed === 'string') values = parsed.split(',').filter((part) => part.trim() !== '');
      if (!values) unsupportedSdk('SDK choices require stored option values.');
      attributes[key] = {
        $type: 'OptionSetValueCollection',
        values: values.map((item) => {
          const raw = item?.value ?? item;
          let number = Number.NaN;
          if (typeof raw === 'number') number = raw;
          else if (typeof raw === 'string' && /^[+-]?\d+$/.test(raw.trim())) number = Number(raw.trim());
          if (!Number.isInteger(number) || number < -2147483648 || number > 2147483647)
            unsupportedSdk('SDK choices require Int32 option values.');
          return typed('OptionSetValue', number);
        }),
      };
    } else if (['datetime', 'date'].includes(type))
      // DateOnly and TimeZoneIndependent values carry no time zone: their SDK DateTime kind is Unspecified. Only the
      // Create/CreateMultiple PreValidation Target (columns.submitted) keeps a TimeZoneIndependent value as sent.
      attributes[key] = typed(
        'DateTime',
        typeof value === 'string' &&
          (dateTimeBehavior(field) === 'dateonly' ||
            (dateTimeBehavior(field) === 'timezoneindependent' && !columns.submitted))
          ? value.replace(/(?:Z|[+-]\d{2}:\d{2})$/i, '')
          : value,
      );
    // A Target shows an uploaded file by its id (recorded 2026-12-24, two runs).
    else if (type === 'uniqueidentifier' || key === mapping.idColumn || (type === 'file' && columns.target))
      attributes[key] = typed('Guid', value);
    else attributes[key] = cloneStateData(value);
    if (attributes[key]?.$type === 'EntityReference' && typeof attributes[key].name === 'string')
      formattedValues[key] = attributes[key].name;
  }
  // An image carries the phonetic-name companion of a lookup whose metadata declares one
  // (native images: createdbyyominame, owneridyominame), valued from the referenced row.
  // A lookup without a name companion (owninguser, owningteam) is unnamed in an image.
  if (columns.image)
    for (const [key, value] of Object.entries(attributes)) {
      const companion = `${key}yominame`,
        declared = (name) => store.fieldDefinition(mapping.logicalName, name) ?? platformField(name);
      if (value?.$type !== 'EntityReference') continue;
      if (store.platformFields && !declared(`${key}name`)) {
        value.name = null;
        delete formattedValues[key];
      }
      if (Object.hasOwn(attributes, companion) || !declared(companion)) continue;
      if (!columns.allColumns && !(columns.columns ?? []).includes(companion)) continue;
      let related;
      try {
        related = store.resolveMapping(value.logicalName);
      } catch (error) {
        if (error.code !== 'UnknownEntity') throw error;
      }
      const source = related && storedRowById(store, related, value.id, row?.[`${key}pid`]);
      const yomi = source?.yomifullname ?? value.name;
      if (yomi != null) attributes[companion] = yomi;
    }
  const id = row?.[mapping.idColumn] ?? '00000000-0000-0000-0000-000000000000',
    versionColumn = mapping.sdkRowVersionColumn;
  const sourceVersion = versionColumn && storedRowById(store, mapping, id, row?.partitionid)?.[versionColumn];
  const rowVersion = sourceVersion == null ? null : String(sourceVersion?.value ?? sourceVersion);
  if (rowVersion !== null && !/^\d+$/.test(rowVersion))
    unsupportedSdk('Source SDK RowVersion column requires an unsigned integral value.');
  return {
    $type: 'Entity',
    logicalName: mapping.logicalName,
    id,
    attributes,
    ...(versionColumn ? { rowVersion } : {}),
    // A message Target carries formatted values only once PostOperation runs (native PreValidation/PreOperation: none).
    ...(Object.keys(formattedValues).length && !(columns.target && !columns.postOperation) ? { formattedValues } : {}),
  };
}
export function recordToSdkReadEntity(store, entity, row, columns) {
  // A Web API projection names a lookup _<column>_value; the SDK attribute is the column itself.
  const physical = (name) => /^_(.+)_value$/.exec(name)?.[1] ?? name;
  const present = Object.fromEntries(
    Object.entries(row ?? {})
      .filter(([, value]) => value != null)
      .map(([name, value]) => [physical(name), value]),
  );
  if (Array.isArray(columns?.columns)) columns = { ...columns, columns: columns.columns.map(physical) };
  // Image-only facts (storage-scale decimals, phonetic companions) are not applied: the corpus proves them for
  // pre/post images, not for SDK Retrieve results.
  const result = recordToSdkEntity(store, entity, present, sdkReadColumns(store, entity, columns));
  // A retrieved Dataverse row reports its stored row version as Entity.RowVersion (native Retrieve/RetrieveMultiple).
  if (result.rowVersion == null && store.platformFields) {
    const mapping = store.resolveMapping(entity),
      stored = storedRowById(store, mapping, result.id, row?.partitionid)?.versionnumber;
    const version = stored == null ? null : String(stored?.value ?? stored);
    if (version !== null && /^\d+$/.test(version)) result.rowVersion = version;
  }
  return result;
}

/** A registered image of a row as a step receives it, with the formatted values of formatUserId. */
export function pluginImage(store, entity, row, registration, formatUserId) {
  if (!row) return null;
  /* NOSONAR */ const { formattedValues: _, ...value } = recordToSdkEntity(store, entity, imageAttributes(row), {
    // PreBusinessEntity names its attributes exactly, also none.
    allColumns: !registration.exact && !registration.attributes?.length,
    columns: registration.attributes ?? [],
    image: true,
  });
  const formattedValues = pipelineFormattedValues(store, entity, value, {
    userId: formatUserId,
    retrieved: true,
    currencyId: row.transactioncurrencyid,
  });
  return Object.keys(formattedValues).length ? { ...value, formattedValues } : value;
}
