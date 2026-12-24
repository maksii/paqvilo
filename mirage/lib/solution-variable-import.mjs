// The environment variables of an imported Solution archive as component rows.
import { RECORD_COMPONENT_TYPE } from './dataverse-metadata-relationships.mjs';
import { solutionSeedRows } from './solution-data.mjs';
import { environmentVariableFacts } from './solution-schema.mjs';

const DEFINITION = 'environmentvariabledefinition';
const VALUE = 'environmentvariablevalue';
const lower = (value) => String(value ?? '').toLowerCase();
const idOf = (value) => lower(value?.id ?? value).replace(/[{}]/g, '');
const bySchemaName = (documents, kind) =>
  Object.fromEntries(
    documents.flatMap((doc) =>
      (doc.facts[kind] ?? []).map((item) => [lower(item.schemaName), { ...item, source: doc.file }]),
    ),
  );

/** The definitions and values that the documents of an archive hold. */
export const archiveVariables = (documents) => ({
  definitions: bySchemaName(documents, 'envDefinitions'),
  values: bySchemaName(documents, 'envValues'),
});

/**
 * The component rows of those variables (applySolutionPayloads). The file of a definition holds no id, and a definition has
 * one value: a row that the organization has for the schema name or the definition is the one an import changes. A value whose
 * definition is neither in the archive nor in the organization is left out.
 */
export function variableComponents(store, { definitions, values }, lcid) {
  const present = new Map(store.tableRows(DEFINITION, { readOnly: true }).map((row) => [lower(row.schemaname), row]));
  const known = Object.fromEntries(
    Object.keys(values)
      .filter((name) => !definitions[name] && present.has(name))
      .map((name) => [name, { schemaName: present.get(name).schemaname, type: present.get(name).type }]),
  );
  const facts = environmentVariableFacts({ ...known, ...definitions }, values, [], lcid);
  const rows = solutionSeedRows({ environmentVariables: facts });
  const definitionId = (row) =>
    idOf(present.get(lower(row.schemaname))?.environmentvariabledefinitionid ?? row.environmentvariabledefinitionid);
  const component = (kind, id, row) => ({
    kind,
    id,
    type: RECORD_COMPONENT_TYPE[kind],
    logical: kind,
    name: id,
    row: { ...row, [`${kind}id`]: id },
  });
  const valueRows = store.tableRows(VALUE, { readOnly: true });
  return [
    ...(rows[DEFINITION] ?? [])
      .filter((row) => definitions[lower(row.schemaname)])
      .map((row) => component(DEFINITION, definitionId(row), row)),
    ...(rows[VALUE] ?? []).map((row) => {
      const environmentvariabledefinitionid = definitionId(row);
      const held = valueRows.find(
        (item) => idOf(item.environmentvariabledefinitionid) === environmentvariabledefinitionid,
      );
      const id = idOf(held?.environmentvariablevalueid ?? row.environmentvariablevalueid);
      return component(VALUE, id, { ...row, environmentvariabledefinitionid });
    }),
  ];
}
