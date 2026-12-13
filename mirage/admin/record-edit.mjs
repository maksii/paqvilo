// JSON object member order is immaterial. Arrays, nulls and absent fields are distinct.
const byKey = ([a], [b]) => {
  if (a === b) return 0;
  return a < b ? -1 : 1;
};
const stable = (value) =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(byKey))
      : item,
  );
const same = (a, b) => a === b || stable(a) === stable(b);

// A binding writes the underlying lookup (and potentially its partition), and changing state
// may assign a default status. Include these implicit writes in comparison and recovery.
function affectedFields(mapping, key) {
  if (key === 'statecode' && mapping.stateStatusDefaults) return [key, 'statuscode'];
  if (!key.endsWith('@odata.bind')) return [key];
  const navigation = key.slice(0, -11);
  const field = mapping.relationships?.[navigation]?.from ?? navigation;
  return [field, field + 'pid'];
}

// Fingerprint only the original values touched by the patch. Send a fixed-size header even for
// large records, without exposing field contents in URLs or headers. Both hosts check it at commit.
export async function recordBaseline(mapping, row, patch) {
  const fields = Object.keys(patch).flatMap((key) => affectedFields(mapping, key));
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
  for (const key of ['modifiedon', 'versionnumber']) {
    if (Object.hasOwn(patch, key)) throw new Error('Keep ' + key + ' unchanged. The simulator manages this value.');
  }
  return patch;
}

export function conflictingFields({ mapping, original }, latest, patch) {
  const fields = new Set();
  const keys = [];
  for (const key of Object.keys(patch)) {
    const changed = affectedFields(mapping, key).filter((field) => !same(original[field], latest[field]));
    if (changed.length) keys.push(key);
    for (const field of changed) fields.add(field);
  }
  return { keys, fields: [...fields] };
}
