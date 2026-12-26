import { canonicalNumber } from './exact-json.mjs';

// JSON object member order is immaterial. Arrays, nulls and absent fields are distinct.
const byKey = ([a], [b]) => {
  if (a === b) return 0;
  return a < b ? -1 : 1;
};
// The page and the runtime keep the same number in different forms, so a number is compared by its value.
const stable = (value) =>
  JSON.stringify(value, function (key, item) {
    const number = canonicalNumber(this[key]);
    if (number !== null) return { $number: number };
    return item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(byKey))
      : item;
  });
const same = (a, b) => a === b || stable(a) === stable(b);

// The server locates the page and the editor locates the row using the same linked identity.
const recordKey = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
export function linkedRecord(mapping, id, partition) {
  const target = recordKey(id);
  return (row) =>
    recordKey(row[mapping.idColumn] ?? row.id) === target &&
    (mapping.tableType !== 'Elastic' || (row.partitionid ?? null) === partition);
}

// The store reads an ISO date-time without a zone as UTC. Date.parse would use the editor's local zone.
function scheduledTime(value) {
  if (typeof value !== 'string') return Number.NaN;
  const text = value.trim();
  return Date.parse(/[T ]/i.test(text) && !/(?:Z|[+-]\d\d:?\d\d)$/i.test(text) ? text + 'Z' : text);
}

// A binding writes the underlying lookup (and potentially its partition), and changing state
// may assign a default status. Include these implicit writes in comparison and recovery.
function affectedFields(mapping, key, patch, ...rows) {
  if (key === 'statecode' && mapping.stateStatusDefaults) return [key, 'statuscode'];
  // stampActivityUpdate moves the opposite endpoint when a single appointment edit crosses it.
  // Recovery needs both snapshots because a competing edit can introduce or remove the crossing.
  if (mapping.logicalName === 'appointment') {
    if (
      key === 'scheduledstart' &&
      !Object.hasOwn(patch, 'scheduledend') &&
      rows.some((row) => scheduledTime(patch.scheduledstart) > scheduledTime(row.scheduledend))
    )
      return [key, 'scheduledend'];
    if (
      key === 'scheduledend' &&
      !Object.hasOwn(patch, 'scheduledstart') &&
      rows.some((row) => scheduledTime(patch.scheduledend) < scheduledTime(row.scheduledstart))
    )
      return [key, 'scheduledstart'];
  }
  if (!key.endsWith('@odata.bind')) return [key];
  const navigation = key.slice(0, -11);
  const field = mapping.relationships?.[navigation]?.from ?? navigation;
  return [field, field + 'pid'];
}

// Fingerprint only the original values touched by the patch. Send a fixed-size header even for
// large records, without exposing field contents in URLs or headers. Both hosts check it at commit.
export async function recordBaseline(mapping, row, patch) {
  const fields = Object.keys(patch).flatMap((key) => affectedFields(mapping, key, patch, row));
  const before = Object.fromEntries(fields.map((key) => [key, Object.hasOwn(row, key) ? [row[key]] : []]));
  const partition = mapping.tableType === 'Elastic' ? [row.partitionid] : [];
  const bytes = new TextEncoder().encode(stable([mapping.idColumn, row[mapping.idColumn], partition, before]));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function recordChanges({ original, mapping }, draft) {
  const { idColumn } = mapping;
  if (!same(draft[idColumn], original[idColumn]))
    throw new Error('Keep ' + idColumn + ' unchanged. It identifies this record.');
  if (mapping.tableType === 'Elastic' && (draft.partitionid ?? null) !== (original.partitionid ?? null))
    throw new Error('Keep partitionid unchanged. It identifies the partition of this record.');
  const missing = Object.keys(original).filter((key) => !Object.hasOwn(draft, key));
  if (missing.length)
    throw new Error('Restore the omitted fields (' + missing.join(', ') + '). Set a field to null to clear its value.');
  const changed = Object.entries(draft).filter(
    ([key, value]) => !Object.hasOwn(original, key) || !same(value, original[key]),
  );
  if (!changed.length) throw new Error('No fields changed. Edit a value or select Cancel.');
  const patch = Object.fromEntries(changed);
  if (mapping.logicalName === 'appointment' && Object.hasOwn(patch, 'scheduleddurationminutes'))
    throw new Error(
      'Keep scheduleddurationminutes unchanged. Edit scheduledstart or scheduledend to change the duration.',
    );
  for (const key of ['modifiedon', 'versionnumber']) {
    if (Object.hasOwn(patch, key)) throw new Error('Keep ' + key + ' unchanged. The simulator manages this value.');
  }
  return patch;
}

export function conflictingFields({ mapping, original }, latest, patch) {
  const fields = new Set();
  const keys = [];
  for (const key of Object.keys(patch)) {
    const changed = affectedFields(mapping, key, patch, original, latest).filter(
      (field) => !same(original[field], latest[field]),
    );
    if (changed.length) keys.push(key);
    for (const field of changed) fields.add(field);
  }
  return { keys, fields: [...fields] };
}
