// Record lookups used by the store, alternate keys and portal presentation. A named column wins over a path.
export const formattedAnnotation = '@OData.Community.Display.V1.FormattedValue';
export const lookupAnnotation = '@Microsoft.Dynamics.CRM.lookuplogicalname';
/** The table a stored reference names, in either spelling the store reads. */
export const referenceTable = (value) => value?.logical_name ?? value?.logicalName;

export const ownMember = (value, key) => (value != null && Object.hasOwn(value, key) ? value[key] : undefined);
export const scalar = (value) => (value && typeof value === 'object' ? (value.id ?? value.value ?? value) : value);
export const field = (row, name) => {
  if (Object.hasOwn(row, name)) return row[name];
  if (name.startsWith('_') && name.endsWith('_value')) return scalar(row[name.slice(1, -6)]);
  return name.split('/').reduce((v, k) => v?.[k], row);
};
