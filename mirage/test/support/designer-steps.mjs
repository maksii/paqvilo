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

const OUTPUT_TYPES = {
  string: ['x:String', 'System.String, mscorlib', (name) => `${name}.ToString()`],
  boolean: ['x:Boolean', 'System.Boolean, mscorlib', (name) => `CBool(${name})`],
  integer: ['x:Int32', 'System.Int32, mscorlib', (name) => `CInt(${name})`],
  datetime: ['s:DateTime', 'System.DateTime, mscorlib', (name) => `CDate(${name})`],
  decimal: ['x:Decimal', 'System.Decimal, mscorlib', (name) => `DirectCast(${name},System.Decimal)`],
  reference: [
    'mxs:EntityReference',
    'Microsoft.Xrm.Sdk.EntityReference, Microsoft.Xrm.Sdk',
    (name) => `DirectCast(${name}, Microsoft.Xrm.Sdk.EntityReference)`,
  ],
};
/**
 * The step "Assign value to output argument" with the number `n`: sets the argument `output` of `type` from the argument
 * `argument`, or from `column` of the row that the argument `row` names in `table`.
 */
export function assignOutput(n, output, type, { argument, row, table, column }) {
  const [xamlType, typeName, cast] = OUTPUT_TYPES[type];
  const value = `AssignOutputArgumentStep${n}_1`;
  const read = `AssignOutputArgumentStep${n}_2`;
  const target = `<InArgument x:TypeArguments="s:Type"KEY><mxswa:ReferenceLiteral x:TypeArguments="s:Type" Value="${xamlType}" /></InArgument>`;
  const get = `<mxswa:GetEntityProperty Attribute="${column}" Entity="${entity('Input', `${row}#${table}`)}" EntityName="${table}" Value="[${read}]"><mxswa:GetEntityProperty.TargetType>${target.replace('KEY', '')}</mxswa:GetEntityProperty.TargetType></mxswa:GetEntityProperty>`;
  return `<Sequence DisplayName="AssignOutputArgumentStep${n}: Set ${output}">
  <Sequence.Variables>
    <Variable x:TypeArguments="x:Object" Name="${value}" />
    <Variable x:TypeArguments="x:Object" Name="${read}" />
    <Variable x:TypeArguments="x:String" Default="${typeName}, Version=4.0.0.0, Culture=neutral" Name="TypeName" />
  </Sequence.Variables>
  ${row ? get : ''}
  <mxswa:ActivityReference AssemblyQualifiedName="Microsoft.Crm.Workflow.Activities.EvaluateExpression, Microsoft.Crm.Workflow, Version=9.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35" DisplayName="EvaluateExpression"><mxswa:ActivityReference.Arguments>
    <InArgument x:TypeArguments="x:String" x:Key="ExpressionOperator">SelectFirstNonNull</InArgument>
    <InArgument x:TypeArguments="s:Object[]" x:Key="Parameters">[New Object() { ${row ? read : argument} }]</InArgument>
    ${target.replace('KEY', ' x:Key="TargetType"')}
    <OutArgument x:TypeArguments="x:Object" x:Key="Result">[${value}]</OutArgument>
  </mxswa:ActivityReference.Arguments></mxswa:ActivityReference>
  <Assign x:TypeArguments="${xamlType}" To="[${output}]" Value="[${cast(value)}]" />
</Sequence>`;
}
