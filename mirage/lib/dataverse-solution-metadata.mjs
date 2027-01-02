import { untracked, untrackedMember } from './state-tracking.mjs';
import { identityOf } from './object-identity.mjs';
import { createHash } from 'node:crypto';
import { editedChoices, withEditedOptions } from './column-options.mjs';
import { isProjectedColumn } from './model-driven-storage.mjs';
import { isDeepStrictEqual } from 'node:util';
import { AsyncLocalStorage } from 'node:async_hooks';
import { classifySolutionPath } from './solution-documents.mjs';
import { parseSchemaDocument, buildSolutionSchema, tableFields } from './solution-schema.mjs';
import { parseSolutionXml, descendants, pickLabel, translatedLabel } from './solution-xml.mjs';

const id = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
const COMPONENT_IDS = {
  systemform: 'formid',
  savedquery: 'savedqueryid',
  appmodule: 'appmoduleid',
  sitemap: 'sitemapid',
};
const mergeRows = (base, incoming) => [
  ...new Map(
    [...base, ...incoming].map((row) => [row.uniqueName ?? `${row.entity ?? ''}/${row.id}`, structuredClone(row)]),
  ).values(),
];
const metadataXml = (name) => {
  const parts = String(name).toLowerCase().split('/');
  const file = parts.at(-1);
  if (file === 'customizations.xml' || file === 'solution.xml') return true;
  if (!file.endsWith('.xml')) return false;
  return parts
    .slice(0, -1)
    .some(
      (part) =>
        part === 'entities' ||
        part === 'appmodules' ||
        part === 'appmodulesitemaps' ||
        part === 'optionsets' ||
        part === 'relationships',
    );
};
// Most component values are scalar strings, including potentially large XML.
// Compare those values directly instead of serializing their contents on every
// record-field lookup. Snapshot small structured values too so in-place edits
// cannot reuse a stale catalogue simply because the row identity stayed equal.
const stampedValue = (value) => (value !== null && typeof value === 'object' ? JSON.stringify(value) : value);
const rowStamp = (row) => {
  const keys = Object.keys(row),
    values = [],
    types = [];
  for (const key of keys) {
    const value = row[key];
    values.push(stampedValue(value));
    types.push(typeof value);
  }
  return { keys, values, types };
};
const rowMatches = (row, stamp) => {
  if (!stamp) return false;
  const keys = Object.keys(row);
  if (keys.length !== stamp.keys.length) return false;
  for (let field = 0; field < keys.length; field++) {
    if (keys[field] !== stamp.keys[field]) return false;
    const value = row[keys[field]];
    if (typeof value !== stamp.types[field] || !Object.is(stampedValue(value), stamp.values[field])) return false;
    // A cloned row holds equal but distinct strings; keep the current one, so the next comparison is by identity.
    if (typeof value === 'string') stamp.values[field] = value;
  }
  return true;
};
const rowsMatch = (rows, stamps) =>
  Boolean(stamps && rows.length === stamps.length && rows.every((row, index) => rowMatches(row, stamps[index])));
const presenceStamp = (value) => new Set(Object.keys(value ?? {}).filter((key) => value[key]));
const presenceMatches = (value, stamp) => {
  let count = 0;
  for (const key of Object.keys(value ?? {}))
    if (value[key]) {
      if (!stamp?.has(key)) return false;
      count++;
    }
  return count === stamp?.size;
};
const mappingStamps = (mappings) => {
  const stamps = new Map();
  for (const name of Object.keys(mappings ?? {})) {
    const mapping = mappings[name],
      fields = new Map();
    for (const field of Object.keys(mapping.fields ?? {}))
      if (mapping.fields[field]?.columnMetadata) fields.set(field, rowStamp(mapping.fields[field]));
    if (mapping.dataverseMetadata || fields.size)
      stamps.set(name, { metadata: stampedValue(mapping.dataverseMetadata), fields });
  }
  return stamps;
};
const mappingFieldCount = (mapping, stamp) => {
  let fields = 0;
  for (const field of Object.keys(mapping.fields ?? {}))
    if (mapping.fields[field]?.columnMetadata) {
      if (!rowMatches(mapping.fields[field], stamp?.fields.get(field))) return -1;
      fields++;
    }
  return fields;
};
const mappingMatches = (mapping, stamp) => {
  const fields = mapping ? mappingFieldCount(mapping, stamp) : 0;
  if (fields < 0) return false;
  if (!mapping?.dataverseMetadata && !fields) return !stamp;
  return stamp?.fields.size === fields && Object.is(stampedValue(mapping.dataverseMetadata), stamp.metadata);
};
// `reached`: the only mappings that can differ from the stamps (reachedSince); null compares every one.
const mappingsMatch = (mappings, stamps, reached) => {
  if (!stamps) return false;
  if (reached) return [...reached].every((name) => mappingMatches(untrackedMember(mappings, name), stamps.get(name)));
  const plain = untracked(mappings),
    names = Object.keys(plain ?? {});
  return (
    names.every((name) => mappingMatches(plain[name], stamps.get(name))) &&
    [...stamps.keys()].every((name) => Object.hasOwn(plain, name))
  );
};
/**
 * What a memo compares inside a write transaction: a function that answers the names of the members of `tables` or
 * `mappings` that can differ since the memo's own full comparison under the same tracking (`tracked`), or null when
 * everything has to be compared. `tracker` is the store's StateTracker of the running transaction. A memo that compared
 * the committed definitions the transaction began on (`definitions`, DataStore#definitionsKey) knows what it did not reach.
 */
const reachedSince = (tracker, { tracked, definitions }, state) =>
  tracker &&
  (tracker.id === tracked || (definitions !== null && tracker.began === definitions)) &&
  tracker.covers(state)
    ? (key) => tracker.reached(key)
    : () => null;
const NO_LAYERS = Object.freeze([]);
const layerFields = ['id', 'ownerSolutionId', 'uniqueName', 'solutionVersion', 'managed'];
const layerStamp = (layer) => ({
  values: layerFields.map((key) => layer[key]),
  entries: (layer.entries ?? []).map(rowStamp),
});
const layerMatches = (layer, stamp) =>
  Boolean(
    stamp &&
    layerFields.every((key, index) => Object.is(layer[key], stamp.values[index])) &&
    rowsMatch(layer.entries ?? [], stamp.entries),
  );
// The column facts a mapping field supplies: its columnMetadata, or for a field the mapping declares only by type the
// minimal facts of that type. A column the solution already declares keeps the solution's definition. The
// portal projection (model-driven-storage.mjs) can store a copy of an earlier one, so its columns count by their type only.
const mappingFacts = (field, solutionField) => {
  const projected = isProjectedColumn(field);
  if (field?.columnMetadata && !projected) return field.columnMetadata;
  if (solutionField || !field?.dataverseType) return null;
  return { type: String(field.dataverseType).toLowerCase(), ...(projected ? { projected } : {}) };
};
const mappingFieldFacts = (base, name, mapping) =>
  Object.entries(mapping?.fields ?? {}).some(([attribute, field]) =>
    mappingFacts(field, base.entities?.[name]?.fields?.[attribute]),
  );
// Whether a base entity's mapping carries Dataverse metadata, or types a column the solution does not declare.
const hasBaseMappingMetadata = (base, mappings) =>
  Object.keys(base.entities ?? {}).some((name) => {
    const mapping = mappings?.[name];
    return Boolean(mapping) && (Boolean(mapping.dataverseMetadata) || mappingFieldFacts(base, name, mapping));
  });
// Object spread already detached scalar fields. Preserve native cloning for nested values, symbols and functions.
function needsClone(field) {
  for (const name of Object.keys(field)) {
    const value = field[name];
    if (value !== null && ['object', 'symbol', 'function'].includes(typeof value)) return true;
  }
  return Object.getOwnPropertySymbols(field).length > 0;
}
// The columns of a table only a mapping declares: each field that carries column facts or a type.
const mappedFields = (mapping, lcid) => {
  const fields = {};
  for (const [attribute, field] of Object.entries(mapping.fields ?? {})) {
    const facts = mappingFacts(field, undefined);
    if (!facts) continue;
    const { type: metadataType, ...properties } = facts; // NOSONAR: binding is excluded from the rest object or is a placeholder
    const projected = {
      ...field,
      ...properties,
      name: attribute,
      label: pickLabel(properties.labels, lcid) ?? field.label ?? attribute,
    };
    fields[attribute] = needsClone(projected) ? structuredClone(projected) : projected;
  }
  return fields;
};
/** The metadata with each table that only a mapping declares listed by its mapped columns; the metadata itself when there is none. */
function withMappedTables(metadata, mappings) {
  const lcid = metadata.lcid ?? 1033;
  const tables = Object.entries(mappings ?? {}).filter(
    ([name, mapping]) => !metadata.entities?.[name] && mappingFieldFacts(metadata, name, mapping),
  );
  if (!tables.length) return metadata;
  const entities = Object.fromEntries(
    tables.map(([name, mapping]) => [name, { entity: name, fields: mappedFields(mapping, lcid) }]),
  );
  return { ...metadata, entities: { ...metadata.entities, ...entities } };
}
// Ends the keys of one field in the field reads of a mapping; no attribute or key is this value.
const FIELD_END = Symbol('field end');
// The field reads of a mapping, in one list: per field its name, the field object, each own key and its value in order
// (mappedFields spreads the whole field), then FIELD_END. A writer that adds, removes, replaces or reorders a field, or
// changes any of its keys in place, makes the reads differ.
const fieldReads = (mapping) => {
  const reads = [];
  for (const [attribute, field] of Object.entries(mapping?.fields ?? {})) {
    reads.push(attribute, field);
    if (field && typeof field === 'object') for (const [key, value] of Object.entries(field)) reads.push(key, value);
    reads.push(FIELD_END);
  }
  return reads;
};
// Whether `for in` names exactly the own enumerable keys of a value, in the order of Object.keys: a plain object.
const plainObject = (value) => {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};
// Whether a field still reads as recorded from `at` on (after its name): the index after its FIELD_END, or -1. The
// comparison builds nothing: an unchanged state is the common case and is compared on every metadata read of a write.
function fieldReadsAt(reads, at, field) {
  if (!Object.is(reads[at++], field)) return -1;
  if (plainObject(field)) {
    for (const key in field) {
      if (reads[at] !== key || !Object.is(reads[at + 1], field[key])) return -1;
      at += 2;
    }
  } else if (field && typeof field === 'object')
    for (const key of Object.keys(field)) {
      if (reads[at] !== key || !Object.is(reads[at + 1], field[key])) return -1;
      at += 2;
    }
  return reads[at] === FIELD_END ? at + 1 : -1;
}
// Whether a field still reads as recorded from `at` on, its name first: the index after its FIELD_END, or -1.
const namedFieldReadsAt = (reads, at, attribute, field) =>
  reads[at] === attribute ? fieldReadsAt(reads, at + 1, field) : -1;
// Whether one mapping still has the recorded field reads (fieldReads).
const mappingReadsAs = (reads, mapping) => {
  if (!reads) return false;
  const fields = mapping?.fields ?? {};
  let at = 0;
  if (plainObject(fields)) {
    for (const attribute in fields) {
      at = namedFieldReadsAt(reads, at, attribute, fields[attribute]);
      if (at < 0) return false;
    }
  } else
    for (const attribute of Object.keys(fields)) {
      at = namedFieldReadsAt(reads, at, attribute, fields[attribute]);
      if (at < 0) return false;
    }
  return at === reads.length;
};
// Whether two values that are deeply equal also list their keys in the same order, at every depth. isDeepStrictEqual
// does not compare it, and the mapped tables keep the order of the columns and of each column's members.
const sameKeyOrder = (one, other) => {
  if (one === null || typeof one !== 'object' || other === null || typeof other !== 'object') return true;
  const keys = Object.keys(one),
    others = Object.keys(other);
  if (keys.length !== others.length) return false;
  for (let at = 0; at < keys.length; at++)
    if (keys[at] !== others[at] || !sameKeyOrder(one[keys[at]], other[keys[at]])) return false;
  return true;
};
// Whether the mappings are named in the order of the memo's own (`names`): the mapped tables are listed in it.
const sameNames = (names, kept) => {
  if (names.length !== kept.length) return false;
  for (let at = 0; at < names.length; at++) if (names[at] !== kept[at]) return false;
  return true;
};
// Whether the memo's value still holds for one mapping. A transaction with a private working copy (a changeset) replaces a
// mapping it takes by an equal copy: the memo then goes on with the copy instead of building every table again.
const mappingUnchanged = (last, metadata, name, mapping) => {
  const previous = last.mappings[name];
  if (!mapping || !previous) return mapping === previous;
  const declared = Boolean(metadata.entities?.[name]);
  if (!declared && !mappingReadsAs(last.tables[name], previous)) return false;
  if (previous === mapping) return true;
  if (!declared) {
    if (!isDeepStrictEqual(previous.fields, mapping.fields) || !sameKeyOrder(previous.fields, mapping.fields))
      return false;
    last.tables[name] = fieldReads(mapping);
  }
  last.mappings[name] = mapping;
  return true;
};
const mappingsUnchanged = (last, metadata, mappings) => {
  const names = Object.keys(mappings ?? {});
  return sameNames(names, last.names) && names.every((name) => mappingUnchanged(last, metadata, name, mappings[name]));
};
// The field reads of each table only a mapping declares, keyed by table name.
const mappedTableReads = (metadata, mappings) =>
  Object.fromEntries(
    Object.entries(mappings ?? {})
      .filter(([name]) => !metadata.entities?.[name])
      .map(([name, mapping]) => [name, fieldReads(mapping)]),
  );
/**
 * One memo of withMappedTables. While the revision function returns a value that is unchanged, and the metadata and the
 * state are the objects of the previous call, the previous value is returned without reading any mapping. Otherwise the
 * memo compares the mappings, the fields the mapped tables read and the metadata log, and rebuilds only when one
 * differs, also when only the order of the mappings, of the fields or of a field's members does. A null revision
 * means the store cannot vouch for its content, so every call takes the comparison, except
 * inside one read epoch of the overlay (readEpoch, the overlay's readEpochToken): the overlay retains its first
 * projection for the whole epoch, and so does this memo, so a bulk reader inside a transaction (an extension install
 * that reads the columns of every table) compares the mappings once, not once per table. The metadata is the overlay's
 * result, which keeps its identity across ordinary record writes. `tracker` answers the store's StateTracker: under one
 * tracking only the mappings the transaction reached are compared again. `definitions` answers the key of the committed
 * definitions (DataStore#definitionsKey) or null: while it is the one of the last comparison nothing is compared.
 */
export function createMappedTables({ revision, readEpoch, tracker, definitions } = {}) {
  let last = null;
  return (metadata, state) => {
    const committed = definitions?.() ?? null,
      current = committed ?? revision?.() ?? null,
      stateId = identityOf(state);
    if (current !== null && last?.metadata === metadata && last.state === stateId && last.revision === current)
      return last.value;
    const epoch = readEpoch?.() ?? null;
    if (epoch !== null && last?.epoch === epoch && last.metadata === metadata && last.state === stateId)
      return last.value;
    const seq = untrackedMember(state.dataverse, 'metadataLog')?.at(-1)?.seq ?? 0,
      tracking = tracker?.() ?? null;
    const unchanged = () => {
      if (last?.metadata !== metadata || last.seq !== seq) return false;
      const reached = reachedSince(tracking, last, state)('mappings');
      if (!reached) return mappingsUnchanged(last, metadata, untracked(state.mappings));
      // A mapping that was removed and added again is a reached one that reads as before, at another place.
      if (reached.size && !sameNames(Object.keys(state.mappings), last.names)) return false;
      return [...reached].every((name) =>
        mappingUnchanged(last, metadata, name, untrackedMember(state.mappings, name)),
      );
    };
    if (!unchanged()) {
      const mappings = untracked(state.mappings); // read only: no mapping counts as taken by the transaction
      last = {
        metadata,
        seq,
        mappings: { ...mappings },
        names: Object.keys(mappings ?? {}),
        tables: mappedTableReads(metadata, mappings),
        value: withMappedTables(metadata, mappings),
        definitions: null,
      };
    }
    if (committed !== null) last.definitions = committed;
    last.tracked = tracking?.covers(state) ? tracking.id : null;
    last.state = stateId;
    last.revision = current;
    last.epoch = epoch;
    return last.value;
  };
}

/**
 * The effective metadata for work between requests (a reload of portal content). `read()` compares every form, view and
 * Solution component of the state with its last result, so its cost grows with the Solutions; `current(base)` keeps the
 * value while nothing was committed. Work that commits only tables `read` does not use carries the value over its own
 * commit: `const carry = carrier()` before it, `carry()` after it.
 */
export function createCommittedMetadata({ store, read }) {
  let last = null;
  // `store.revision` counts commits. `dataRevision` also follows the site tables, which `read` does not use and which
  // differ for every candidate of a reload.
  const valid = (base) =>
    last !== null && last.base === base && last.state === identityOf(store.state) && last.revision === store.revision;
  return {
    current(base) {
      // The state of an open transaction has no revision yet.
      if (store.inTransaction()) return read();
      if (!valid(base)) last = { base, state: identityOf(store.state), revision: store.revision, value: read() };
      return last.value;
    },
    carrier() {
      const kept = valid(last?.base) ? last : null;
      return () => {
        if (kept && kept === last) last = { ...kept, revision: store.revision };
      };
    },
  };
}

/** Build one host-local overlay, never write exported files or run imported code.
 * Parsed documents are cached by immutable asset digest. Normal business-record
 * writes do not decode or parse ZIP payloads again. appsOf is the model-driven
 * catalogue's source parser, supplied by the host to keep this adapter acyclic.
 * tracker answers the store's StateTracker: inside a write transaction only the forms, views, apps and mappings it
 * reached are compared again with the last result, not the whole catalogue at every metadata read.
 * definitions answers the key of the committed definitions (DataStore#definitionsKey), or null inside a transaction and
 * for a state it does not name: the metadata is resolved once per key, and a transaction that began on that key only
 * compares what it reached. onFullComparison is called when a transaction found nothing to begin on and compared everything:
 * the host then reads the metadata once on the committed state (DataStore#whenSettled). */
export function createSolutionMetadataOverlay({
  appsOf = () => [],
  parseDocument = parseSchemaDocument,
  tracker = () => null,
  definitions = () => null,
  onFullComparison = () => {},
} = {}) {
  const parsed = new Map();
  const readEpoch = new AsyncLocalStorage();
  let previousBase, previousKey, previousRows, previousInputs, previous, previousTracked, previousSources, mappingProbe;
  // The key of the committed definitions that `previous` was compared with, and the last answer for such a key.
  let previousDefinitions = null,
    settled = null;
  // Whether a base entity's mapping carries Dataverse metadata, rescanned only when the base,
  // the mapping set or its size, or the metadata log changes. Metadata writers log every
  // column/table change; a solution import adds a layer, which takes the full path below.
  const baseMappingMetadata = (base, state) => {
    const mappings = state.mappings,
      size = Object.keys(mappings ?? {}).length,
      seq = untrackedMember(state.dataverse, 'metadataLog')?.at(-1)?.seq ?? 0;
    if (
      mappingProbe?.base !== base ||
      mappingProbe.mappings !== mappings ||
      mappingProbe.size !== size ||
      mappingProbe.seq !== seq
    )
      mappingProbe = { base, mappings, size, seq, value: hasBaseMappingMetadata(base, untracked(mappings)) };
    return mappingProbe.value;
  };
  /* NOSONAR */ const resolve = (base = {}, state = {}) => {
    const epoch = readEpoch.getStore();
    const reusable = epoch && !epoch.closed && epoch.valid();
    if (epoch && !reusable) epoch.resolved = false;
    if (reusable && epoch.revision) {
      const revision = epoch.revision();
      if (epoch.lastRevision !== revision) epoch.resolved = false;
      epoch.lastRevision = revision;
    }
    if (reusable && epoch.resolved && epoch.base === base && epoch.state === identityOf(state)) return epoch.value;
    const committed = definitions(state) ?? null,
      seq = untrackedMember(state.dataverse, 'metadataLog')?.at(-1)?.seq ?? 0,
      size = Object.keys(state.mappings ?? {}).length;
    const finish = (value) => {
      if (committed !== null) settled = { key: committed, base, seq, size, value };
      if (reusable) {
        epoch.resolved = true;
        epoch.base = base;
        epoch.state = identityOf(state);
        epoch.value = value;
        epoch.token = {};
      }
      return value;
    };
    if (
      committed !== null &&
      settled?.key === committed &&
      settled.base === base &&
      settled.seq === seq &&
      settled.size === size
    )
      return finish(settled.value);
    const layers = untrackedMember(state.dataverse, 'solutionAssets')?.layers ?? NO_LAYERS;
    const baseline = untrackedMember(state.dataverse, 'sourceSolutionComponents')?.baseline;
    const payloads = untrackedMember(state.dataverse, 'solutionPayloads');
    const tracking = tracker() ?? null;
    const reached = reachedSince(tracking, { tracked: previousTracked, definitions: previousDefinitions }, state);
    const reachedTables = reached('tables');
    // Under one tracking the imported layers, the source baseline and the payloads are the compared ones while they are the
    // same objects: their writers replace them (dataverse-solution-assets, -source-components, -solution-components).
    const sameSources = Boolean(
      reachedTables &&
      previousBase === base &&
      previousSources?.layers === layers &&
      previousSources.baseline === baseline &&
      previousSources.payloads === payloads,
    );
    if (
      !(sameSources && previousSources.present) &&
      !layers.length &&
      !Object.keys(baseline ?? {}).length &&
      !Object.keys(state.dataverse?.editedOptions ?? {}).length &&
      !editedChoices(state).length &&
      !baseMappingMetadata(base, state)
    )
      return finish(base);
    // Reading the forms, views and mappings hands none out (state-tracking.mjs): the transaction does not take them.
    const compared = () => {
      if (committed === null && !reachedTables) onFullComparison();
      previousTracked = tracking?.covers(state) ? tracking.id : null;
      if (committed !== null) previousDefinitions = committed;
      if (sameSources) return;
      previousSources = {
        layers,
        baseline,
        payloads,
        present: layers.length > 0 || Object.keys(baseline ?? {}).length > 0,
      };
    };
    const rows = Object.fromEntries(
      ['systemform', 'savedquery', 'appmodule', 'sitemap'].map((table) => [
        table,
        untrackedMember(state.tables, table) ?? [],
      ]),
    );
    const key = [layers.map((layer) => [layer.id, layer.ownerSolutionId]), seq];
    // Unchanged reads compare against the retained snapshot directly. Rebuilding
    // a nested [key,type,value] tree for every component inflated first-use GC
    // and retained memory even though a read epoch bounds the number of scans.
    if (
      previousBase === base &&
      isDeepStrictEqual(previousKey, key) &&
      Object.entries(rows).every(
        ([table, values]) => reachedTables?.has(table) === false || rowsMatch(values, previousRows?.[table]),
      ) &&
      mappingsMatch(state.mappings, previousInputs?.mappings, reached('mappings')) &&
      (sameSources ||
        (presenceMatches(baseline, previousInputs?.baseline) &&
          presenceMatches(payloads, previousInputs?.payloads) &&
          layers.length === previousInputs?.layers.length &&
          layers.every((layer, index) => layerMatches(layer, previousInputs.layers[index]))))
    ) {
      compared();
      return finish(previous);
    }
    const mappings = untracked(state.mappings);
    const rowStamps = Object.fromEntries(Object.entries(rows).map(([table, values]) => [table, values.map(rowStamp)]));
    const inputs = {
      mappings: mappingStamps(mappings),
      baseline: presenceStamp(baseline),
      payloads: presenceStamp(payloads),
      layers: layers.map(layerStamp),
    };
    const active = new Set(layers.map((layer) => layer.id));
    for (const digest of parsed.keys()) if (!active.has(digest)) parsed.delete(digest);
    const scan = {
      inputs: [],
      diagnostics: [],
      order: 'explicit',
      layers: layers.map((layer, index) => {
        if (!layerMatches(layer, previousInputs?.layers[index])) parsed.delete(layer.id);
        let documents = parsed.get(layer.id);
        if (!documents) {
          documents = layer.entries
            .filter((entry) => metadataXml(entry.name))
            .map((entry) => {
              const bytes = Buffer.from(entry.content, 'base64');
              if (bytes.length !== entry.bytes || createHash('sha256').update(bytes).digest('hex') !== entry.sha256)
                throw new Error('Persisted solution asset integrity failed.');
              const info = classifySolutionPath(entry.name) ?? {};
              return {
                file: `solution-state:${layer.id}/${entry.name}`,
                kind: info.kind ?? 'xml',
                facts: parseDocument(bytes.toString('utf8'), { ...info, name: entry.name }),
                hash: entry.sha256,
              };
            });
          parsed.set(layer.id, documents);
        }
        return {
          index,
          name: layer.uniqueName,
          input: `solution-state:${layer.ownerSolutionId}`,
          type: 'state',
          files: [],
          documents,
          solution: {
            uniqueName: layer.uniqueName,
            version: layer.solutionVersion,
            managed: layer.managed ? '1' : '0',
          },
        };
      }),
    };
    const schema = buildSolutionSchema(scan, { lcid: base.lcid ?? 1033 });
    const entities = { ...base.entities };
    for (const [name, table] of Object.entries(schema.tables)) {
      if (!table.layers?.length) continue;
      entities[name] = {
        ...entities[name],
        entity: name,
        fields: tableFields(schema, name),
        sources: table.sources,
        entitySet: table.entitySet,
        ownership: table.ownership,
        tableType: table.tableType,
        dataSourceId: table.dataSourceId,
        dataProviderId: table.dataProviderId,
        changeTrackingEnabled: table.changeTrackingEnabled,
        isOptimisticConcurrencyEnabled: table.isOptimisticConcurrencyEnabled,
        label: pickLabel(table.labels, base.lcid),
        collectionLabel: pickLabel(table.collectionLabels, base.lcid),
        primaryIdAttribute: table.primaryIdAttribute,
        primaryNameAttribute: table.primaryNameAttribute,
        schemaComplete: table.schemaComplete,
        completeness: table.completeness,
      };
      const mapping = mappings?.[name];
      for (const [attribute, field] of Object.entries(mapping?.fields ?? {})) {
        const facts = mappingFacts(field, entities[name].fields[attribute]);
        if (!facts) continue;
        const { type: metadataType, ...properties } = facts; // NOSONAR: binding is excluded from the rest object or is a placeholder
        entities[name].fields[attribute] = {
          ...entities[name].fields[attribute],
          ...field,
          ...properties,
          name: attribute,
          label:
            pickLabel(facts.labels, base.lcid) ?? entities[name].fields[attribute]?.label ?? field.label ?? attribute,
        };
      }
      const dm = mapping?.dataverseMetadata;
      if (dm)
        Object.assign(entities[name], {
          label: translatedLabel(entities[name].label, dm.labels?.DisplayName, base.lcid),
          collectionLabel: translatedLabel(entities[name].collectionLabel, dm.labels?.DisplayCollectionName, base.lcid),
        });
    }
    const choices = editedChoices(state);
    for (const [name, entity] of Object.entries(entities)) {
      const mapping = mappings?.[name];
      if (!mapping) continue;
      const next = (entities[name] = { ...entity, fields: { ...entity.fields } });
      for (const [attribute, field] of Object.entries(mapping.fields ?? {})) {
        const facts = mappingFacts(field, next.fields[attribute]);
        if (!facts) continue;
        const { type: metadataType, ...properties } = facts; // NOSONAR: binding is excluded from the rest object or is a placeholder
        next.fields[attribute] = structuredClone({
          ...next.fields[attribute],
          ...field,
          ...properties,
          name: attribute,
          label: pickLabel(properties.labels, base.lcid) ?? next.fields[attribute]?.label ?? field.label ?? attribute,
          ...(!isDeepStrictEqual(facts, base.entities?.[name]?.fields?.[attribute]?.columnMetadata)
            ? { sourceOriginVerified: false }
            : {}),
        });
      }
      for (const [attribute, field] of Object.entries(next.fields)) {
        const edited = withEditedOptions(mapping, attribute, field, choices);
        if (edited !== field) next.fields[attribute] = { ...edited, sourceOriginVerified: false };
      }
      const translations = mapping.dataverseMetadata?.labels;
      next.label = translatedLabel(next.label, translations?.DisplayName, base.lcid);
      next.collectionLabel = translatedLabel(next.collectionLabel, translations?.DisplayCollectionName, base.lcid);
      const original = base.entities?.[name];
      if (
        original &&
        (next.label !== original.label ||
          next.collectionLabel !== original.collectionLabel ||
          !isDeepStrictEqual(
            Object.keys(next.fields).sort(/* NOSONAR: preserve default string coercion */),
            Object.keys(original.fields ?? {}).sort(/* NOSONAR: preserve default string coercion */),
          ) ||
          Object.values(next.fields).some((field) => field.sourceOriginVerified === false))
      )
        next.sourceOriginVerified = false;
    }
    const components = scan.layers.flatMap((layer) =>
      layer.documents.map((document) => document.facts.appComponents ?? {}),
    );
    const rowIds = Object.fromEntries(
      Object.entries(rows).map(([table, values]) => [
        table,
        new Set(values.map((row) => id(row[COMPONENT_IDS[table]]))),
      ]),
    );
    const present = (table, componentId) =>
      (!state.dataverse?.solutionPayloads?.[componentId] &&
        !state.dataverse?.sourceSolutionComponents?.baseline?.[`${table}/${componentId}`]) ||
      rowIds[table].has(componentId);
    const localized = (component) => ({
      ...component,
      name: pickLabel(component.nameLabels, base.lcid) ?? component.name,
    });
    const forms = mergeRows(
      base.forms ?? [],
      components.flatMap((component) => component.forms ?? []).map(localized),
    ).filter((form) => present('systemform', form.id));
    const views = mergeRows(
      base.views ?? [],
      components.flatMap((component) => component.views ?? []).map(localized),
    ).filter((view) => present('savedquery', view.id));
    const firstById = (values) => {
      const byId = new Map();
      for (const value of values) if (!byId.has(value.id)) byId.set(value.id, value);
      return byId;
    };
    const formsById = firstById(forms),
      viewsById = firstById(views);
    // Current metadata rows take precedence over their original import payload.
    for (const row of rows.systemform) {
      const form = formsById.get(id(row.formid));
      if (form) {
        const { formxml, name, type, formactivationstate } = row;
        if (
          (formxml != null && formxml !== form.xml) ||
          (name != null && name !== form.name) ||
          // A systemform without a <type> imports as type 2 (lib/dataverse-solution-components.mjs): that row type is
          // the import's own, not a change of the exported form.
          (type != null && type !== (form.systemFormType ?? 2))
        )
          form.sourceOriginVerified = false;
        Object.assign(form, {
          name: name ?? form.name,
          xml: formxml ?? form.xml,
          active: formactivationstate !== 0,
          systemFormType: type ?? form.systemFormType,
        });
      }
    }
    for (const row of rows.savedquery) {
      const view = viewsById.get(id(row.savedqueryid));
      if (!view) continue;
      const { fetchxml, name, querytype, isdefault, layoutxml } = row;
      if (
        (fetchxml != null && fetchxml !== view.fetchXml) ||
        (name != null && name !== view.name) ||
        (querytype != null && querytype !== view.queryType)
      )
        view.sourceOriginVerified = false;
      Object.assign(view, {
        name: name ?? view.name,
        fetchXml: fetchxml ?? view.fetchXml,
        queryType: querytype ?? view.queryType,
        isDefault: isdefault ?? view.isDefault,
      });
      if (layoutxml) {
        const fields = descendants(parseSolutionXml(layoutxml), 'cell')
          .filter((cell) => cell.attrs.ishidden !== '1')
          .map((cell) => ({
            name: cell.attrs.name,
            width: Number(cell.attrs.width) || 180,
            // The same layout flags the exported view keeps (solution-metadata.mjs parseViewDocument).
            ...(cell.attrs.width == null ? { widthless: true } : {}),
            ...(cell.attrs.disableSorting === '1' ? { sortDisabled: true } : {}),
          }));
        if (!isDeepStrictEqual(fields, view.fields)) view.sourceOriginVerified = false;
        view.fields = fields;
      }
    }
    const appDocuments = [];
    for (const row of rows.appmodule)
      if (row.appmodulexml)
        appDocuments.push({
          file: `solution-row:appmodule/${id(row.appmoduleid)}`,
          facts: parseDocument(row.appmodulexml),
        });
    for (const row of rows.sitemap)
      if (row.sitemapxml) {
        const facts = parseDocument(row.sitemapxml);
        for (const map of facts.appMaps ?? []) {
          map.appId ||= id(row.appmoduleid);
          map.uniqueName ||= row.appmoduleuniquename;
        }
        appDocuments.push({ file: `solution-row:sitemap/${id(row.sitemapid)}`, facts });
      }
    const explicitMaps = [...scan.layers.flatMap((layer) => layer.documents), ...appDocuments].flatMap(
      (document) => document.facts.appMaps ?? [],
    );
    const apps = [];
    for (const source of [
      ...(base.modelDrivenApps ?? []),
      ...appsOf({ ...scan, layers: [...scan.layers, { documents: appDocuments }] }, { lcid: base.lcid ?? 1033 }),
    ]) {
      if (!present('appmodule', source.id)) continue;
      const index = apps.findIndex(
        (app) => (source.id && app.id === source.id) || (source.uniqueName && app.uniqueName === source.uniqueName),
      );
      const next = structuredClone(source);
      if (index < 0) apps.push(next);
      else {
        const explicitNavigation =
          explicitMaps.some((map) => map.uniqueName === next.uniqueName || (map.appId && map.appId === next.id)) ||
          rows.appmodule.some(
            (row) => id(row.appmoduleid) === next.id && /<SiteMap(?:\s|>)/i.test(row.appmodulexml ?? ''),
          );
        if (!next.navigation?.length && !explicitNavigation)
          next.navigation = structuredClone(apps[index].navigation ?? []);
        // Mirrored component rows are reparsed under synthetic identities. A
        // byte-independent parsed equality proves an unchanged local mapping;
        // edited navigation keeps its synthetic origin and cannot open a file
        // merely because the same app ID exists in an export.
        if (isDeepStrictEqual(next.navigation, apps[index].navigation)) {
          next.navigationIdentityFile = apps[index].navigationIdentityFile;
          next.navigationSourceFile = apps[index].navigationSourceFile;
        }
        if (!next.dashboards?.length) next.dashboards = structuredClone(apps[index].dashboards ?? []);
        // Mobile offline profiles come from Solution component files the overlay does not reparse (model-driven/offline.mjs).
        if (!next.offlineProfiles?.length) next.offlineProfiles = structuredClone(apps[index].offlineProfiles ?? []);
        apps[index] = next;
      }
    }
    for (const app of apps) {
      const row = rows.appmodule.find((row) => id(row.appmoduleid) === app.id || row.uniquename === app.uniqueName);
      if (row) Object.assign(app, { name: row.name ?? app.name, uniqueName: row.uniquename ?? app.uniqueName });
    }
    previousDefinitions = null;
    compared();
    previousBase = base;
    previousKey = key;
    previousRows = rowStamps;
    previousInputs = inputs;
    previous = {
      ...base,
      entities,
      forms,
      views,
      modelDrivenApps: apps,
      layers: [...(base.layers ?? []), ...schema.layers],
      importedSchema: schema,
    };
    return finish(previous);
  };
  // Hosts use this only for a read-only catalogue projection, inside their
  // serialized store read. Retain that projection's first metadata snapshot
  // across cooperative yields; the next request always establishes a new epoch.
  // Staff grants and field permissions remain live checks, never epoch-cached.
  return Object.assign(resolve, {
    // The identity of the projection the current read epoch retains: a new object each time the epoch resolves, null
    // outside an epoch or before its first resolve. Read it after resolving, in the same turn.
    readEpochToken: () => {
      const epoch = readEpoch.getStore();
      return epoch && !epoch.closed && epoch.resolved ? epoch.token : null;
    },
    withReadEpoch: (fn, options = {}) => {
      const { valid = () => true, revision, unchanged = false } = options;
      const inherited = readEpoch.getStore();
      if (inherited && !inherited.closed && (inherited.unchanged || !Object.keys(options).length)) return fn();
      const parent = inherited && !inherited.closed ? inherited : null;
      // Explicit nested boundaries may narrow validity or change the revision
      // source. Never let an outer snapshot bypass either restriction, or reuse
      // its pre-boundary projection after an inner write.
      if (parent) parent.resolved = false;
      // `unchanged`: fn may write rows, and writes no form, view, mapping or solution component. Its one projection then
      // serves every row, also inside the epoch of a request, which ends with the first write of a transaction.
      const epoch = unchanged
        ? { resolved: false, unchanged, valid: () => true }
        : {
            resolved: false,
            valid: () => (!parent || parent.valid()) && valid(),
            revision:
              parent?.revision || revision ? () => JSON.stringify([parent?.revision?.(), revision?.()]) : undefined,
          };
      const close = () => {
        epoch.closed = true;
        epoch.base = epoch.value = undefined;
        if (parent) parent.resolved = false;
      };
      return readEpoch.run(epoch, () => {
        try {
          const result = fn();
          if (result && typeof result.then === 'function') return Promise.resolve(result).finally(close);
          close();
          return result;
        } catch (error) {
          close();
          throw error;
        }
      });
    },
  });
}
