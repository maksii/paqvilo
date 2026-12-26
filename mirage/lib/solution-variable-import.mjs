// The environment variables and connection references of an imported Solution archive as component rows, with the values and
// connections that the request gives for them (ComponentParameters).
import { DataError } from './data-error.mjs';
import { RECORD_COMPONENT_TYPE } from './solution-component-types.mjs';
import { solutionSeedRows } from './solution-data.mjs';
import { environmentVariableFacts } from './solution-schema.mjs';

const DEFINITION = 'environmentvariabledefinition';
const VALUE = 'environmentvariablevalue';
const REFERENCE = 'connectionreference';
const lower = (value) => String(value ?? '').toLowerCase();
const idOf = (value) => lower(value?.id ?? value).replace(/[{}]/g, '');
const bySchemaName = (documents, kind) =>
  Object.fromEntries(
    documents.flatMap((doc) =>
      (doc.facts[kind] ?? []).map((item) => [lower(item.schemaName), { ...item, source: doc.file }]),
    ),
  );

/** The definitions, the values and the connection references that the documents of an archive hold. */
export const archiveVariables = (documents) => ({
  definitions: bySchemaName(documents, 'envDefinitions'),
  values: bySchemaName(documents, 'envValues'),
  references: documents.flatMap((doc) => doc.facts.connectionReferences ?? []),
});

// ComponentParameters of an import, as Learn "Work with solutions by using the Dataverse SDK" and the ImportSolution reference
// describe them: entities that overwrite what the archive holds, "currently for environment variable values and connection
// references". A row of any other table is ignored, and so is a connection reference that nobody has. A value needs the
// schema name of a definition (all recorded 2026-12-24, two runs). The answers of `refused` are local.
const NAME_COLUMN = { [VALUE]: 'schemaname', [REFERENCE]: 'connectionreferencelogicalname' };
const refused = (message) => new DataError(`ComponentParameters: ${message}`, 400, 'InvalidRequest');

const namelessEntity = (table, column) =>
  table === VALUE
    ? new DataError(
        'Entity EnvironmentVariableValue does not contain key value for attribute environmentvariabledefinitionid.',
        405,
        'InvalidRequest',
        { innerCode: '0x8004023b' },
      )
    : refused(`a ${table} needs its ${column}.`);
const unresolvedDefinition = (schemaname) =>
  new DataError(
    'The solution import failed because some references included in the solution are not present in the organization. ' +
      `List of unresolved references: 'environmentvariabledefinitionid - <schemaname>${schemaname}</schemaname>'`,
    400,
    'InvalidRequest',
    { innerCode: '0x80072032' },
  );

/** The entities of ComponentParameters by table and by lower-cased name: a list, or the EntityCollection of the SDK. */
export function componentParameters(parameters) {
  const given = { [VALUE]: new Map(), [REFERENCE]: new Map() };
  const entities = parameters?.value ?? parameters ?? [];
  if (!Array.isArray(entities)) throw refused('a collection of entities is needed.');
  for (const entity of entities) {
    const table = lower(entity?.['@odata.type']).replace(/^#?(?:microsoft\.dynamics\.crm|mscrm)\./, '');
    if (!table) throw refused('an entity needs its @odata.type.');
    const column = NAME_COLUMN[table];
    if (!column) continue;
    if (typeof entity[column] !== 'string' || !entity[column].trim()) throw namelessEntity(table, column);
    given[table].set(lower(entity[column].trim()), entity);
  }
  return given;
}

// member: the archive holds it. A row that only the request names belongs to the organization, not to the solution, and stays
// managed or not. The import marks a member itself.
const component = (kind, id, row, { member = true, given = false } = {}) => ({
  kind,
  id,
  type: RECORD_COMPONENT_TYPE[kind],
  logical: kind,
  name: id,
  given,
  member,
  row: { ...row, [`${kind}id`]: id },
});

/**
 * The component rows of the connection references (applySolutionPayloads). A reference that the organization has keeps its row,
 * and its connection unless the request gives one.
 */
export function referenceComponents(store, { references }, given) {
  const present = new Map(
    store.tableRows(REFERENCE, { readOnly: true }).map((row) => [lower(row.connectionreferencelogicalname), row]),
  );
  const held = new Set(references.map(({ logicalName }) => lower(logicalName)));
  const connections = [...given[REFERENCE]]
    .filter(([name]) => held.has(name) || present.has(name))
    .map(([name, entity]) => ({
      logicalName: present.get(name)?.connectionreferencelogicalname ?? entity.connectionreferencelogicalname.trim(),
      connectionId: entity.connectionid || undefined,
      connectorId: entity.connectorid || undefined,
    }));
  const seeds = solutionSeedRows({ connectionReferences: references }, { connectionReferences: connections });
  return (seeds[REFERENCE] ?? []).map(({ connectionid, ...row }) => {
    const name = lower(row.connectionreferencelogicalname);
    const entity = given[REFERENCE].get(name);
    const displayname = entity?.connectionreferencedisplayname;
    const known = present.get(name);
    return component(
      REFERENCE,
      idOf(known?.connectionreferenceid ?? row.connectionreferenceid),
      {
        ...row,
        connectionid: connectionid ?? known?.connectionid ?? null,
        ismanaged: known?.ismanaged ?? false,
        ...(displayname ? { connectionreferencedisplayname: displayname } : {}),
      },
      { member: held.has(name), given: Boolean(entity) },
    );
  });
}

/**
 * The component rows of those variables (applySolutionPayloads). The file of a definition holds no id, and a definition has
 * one value: a row that the organization has for the schema name or the definition is the one an import changes. A value whose
 * definition is neither in the archive nor in the organization is left out. A value that the request gives replaces the one of
 * the archive and of the organization; the archive has to hold it to make it a member of the solution.
 */
export function variableComponents(store, { definitions, values: archived }, given, lcid) {
  const present = new Map(store.tableRows(DEFINITION, { readOnly: true }).map((row) => [lower(row.schemaname), row]));
  const values = { ...archived };
  for (const [name, { schemaname, value, environmentvariablevalueid }] of given[VALUE]) {
    if (!definitions[name] && !present.has(name)) throw unresolvedDefinition(schemaname.trim());
    if (value == null) continue;
    const valueId = environmentvariablevalueid ? { valueId: idOf(environmentvariablevalueid) } : {};
    values[name] = { ...archived[name], schemaName: schemaname, value: String(value), ...valueId };
  }
  const known = Object.fromEntries(
    Object.keys(values)
      .filter((name) => !definitions[name] && present.has(name))
      .map((name) => [name, { schemaName: present.get(name).schemaname, type: present.get(name).type }]),
  );
  const facts = environmentVariableFacts({ ...known, ...definitions }, values, [], lcid);
  const rows = solutionSeedRows({ environmentVariables: facts });
  const definitionId = (row) =>
    idOf(present.get(lower(row.schemaname))?.environmentvariabledefinitionid ?? row.environmentvariabledefinitionid);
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
      const name = lower(row.schemaname);
      return component(
        VALUE,
        id,
        { ...row, environmentvariabledefinitionid, ismanaged: held?.ismanaged ?? false },
        { member: Boolean(archived[name]), given: given[VALUE].get(name)?.value != null },
      );
    }),
  ];
}
