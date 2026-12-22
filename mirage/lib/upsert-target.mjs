// The row an SDK Upsert Target names by its key attributes and its Id together, over SOAP and through a plug-in's
// IOrganizationService (recorded 2026-12-22, two runs). The key decides: its row is changed, whichever row the Id names. An
// Id that names a row while the key names none, and a key that names a row while the Id names none, are refused; when both
// name none, the row is created with that Id.
import { DataError } from './data-error.mjs';
import { missingKeyError } from './entity-reference.mjs';

const EMPTY = '00000000-0000-0000-0000-000000000000';
const DEFAULT_LANGUAGE = 1033;

/** The columns of an alternate key. */
export const columnsOfKey = (key) => key.attributes ?? key.keyAttributes ?? [];

/** The label of a column or a key in the organization's language, else in any; undefined without one. */
export const displayLabel = (store, definition) =>
  definition?.labels?.[store.state.settings?.languageCode ?? DEFAULT_LANGUAGE] ??
  definition?.label ??
  Object.values(definition?.labels ?? {})[0];

/** The label of an alternate key: the mapping's, for a key made through the metadata API, else the Solution's. */
export const keyLabel = (store, mapping, key) =>
  displayLabel(store, key) ??
  displayLabel(
    store,
    store.recordPipeline?.organizationApi?.schema?.()?.tables?.[mapping.logicalName]?.keys?.[key?.name],
  );

/** The refusal of a value an alternate key already holds. It names the key and its columns as the organization labels them. */
export function duplicateKeyError(keyName, columns) {
  return new DataError(
    `Entity Key ${keyName} violated. A record with the same value for ${columns.join(', ')} already exists. A duplicate record cannot be created. Select one or more unique values and try again.`,
    412,
    'DuplicateRecord',
    { innerCode: '0x80060892', keyName, columns },
  );
}

/** The refusal of an Upsert whose Id and key values do not go together, or null. `keyRow` is the row the key names. */
export function upsertRefusal(store, mapping, { id, key, keyRow, definitionOf }) {
  if (!id || id === EMPTY) return null;
  const idRow = store.get(mapping.logicalName, id, { admin: true }, { skipPluginRead: true });
  if (Boolean(idRow) === Boolean(keyRow)) return null;
  if (idRow) return missingKeyError(mapping, key);
  const names = Object.keys(key);
  const declared = (mapping.alternateKeys ?? []).find((item) => {
    const columns = columnsOfKey(item);
    return columns.length === names.length && columns.every((name) => names.includes(name));
  });
  return duplicateKeyError(
    (declared && keyLabel(store, mapping, declared)) ?? declared?.name ?? names.join('_'),
    (declared ? columnsOfKey(declared) : names).map((name) => displayLabel(store, definitionOf(name)) ?? name),
  );
}
