// The designer's own markup for the steps of a classic workflow or custom process action, as classic-workflow-xaml.mjs reads it.
const q = (text) => text.replaceAll('"', '&quot;');
/** An entity variable: `scope` is Input or Created. */
export const entity = (scope, key) => q(`[${scope}Entities("${key}")]`);
/** Builds the created entity of `table` that a later step fills and writes. */
export const newEntity = (table) =>
  `<Assign To="${entity('Created', `${table}#Temp`)}" Value="${q(`[New Entity("${table}")]`)}" />`;

/** A step that builds `table`, sets `column` from the variable or argument `value` and writes it. */
export const write = (kind, table, column, value) => `<Sequence DisplayName="${kind}Step1">
  ${newEntity(table)}
  ${kind === 'Update' ? `<Assign To="${q(`[CreatedEntities("${table}#Temp").Id]`)}" Value="${q('[InputEntities("primaryEntity").Id]')}" />` : ''}
  <mxswa:SetEntityProperty Attribute="${column}" Entity="${entity('Created', `${table}#Temp`)}" EntityName="${table}" Value="[${value}]" />
  <mxswa:${kind}Entity DisplayName="${kind}Step1" Entity="${entity('Created', `${table}#Temp`)}" EntityName="${table}" />
</Sequence>`;
