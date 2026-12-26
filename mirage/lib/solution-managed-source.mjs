// The column `ismanaged` of the rows that a Solution source defines: true when a managed Solution among the sources has the
// component, as after an import (dataverse-solution-components.mjs), else false.

/** Whether a layer of the sources, scanned or of a schema, is a managed Solution. */
export const isManagedLayer = (layer) =>
  ['1', 'true'].includes(String(layer?.solution?.managed ?? layer?.managed ?? '').toLowerCase());

/** The mark of a fact that `layer` brings over the `earlier` fact of the same component; nothing for an unmanaged one. */
export const managedMark = (layer, earlier) => (isManagedLayer(layer) || earlier?.managed ? { managed: true } : {});
