// An invented unpacked Solution of any size: tables, main forms, views and classic workflow definitions. The first table
// has a lookup whose targets include `workflow`, so workflow rows take part in the rollup membership checks.
import fs from 'node:fs/promises';
import path from 'node:path';

const guid = (kind, number) => `c0c0c0c0-0000-4000-8${kind}-${String(number).padStart(12, '0')}`;
const names = (tag, value) => `<LocalizedNames><${tag} description="${value}" languagecode="1033"/></LocalizedNames>`;
const attribute = (name, type, extra = '') =>
  `<attribute PhysicalName="${name}"><Name>${name}</Name><LogicalName>${name}</LogicalName><Type>${type}</Type>${extra}</attribute>`;

const entityXml = (table, columns) =>
  `<Entity><Name>${table}</Name><EntityInfo><entity Name="${table}"><EntitySetName>${table}s</EntitySetName><PrimaryIdAttribute>${table}id</PrimaryIdAttribute><PrimaryNameAttribute>x_name</PrimaryNameAttribute><attributes>${[
    attribute(`${table}id`, 'primarykey'),
    attribute('x_name', 'nvarchar', '<MaxLength>200</MaxLength>'),
    ...columns,
  ].join('')}</attributes></entity></EntityInfo></Entity>`;
const formXml = (id, index, fields) =>
  `<forms><systemform><formid>{${id}}</formid><FormActivationState>1</FormActivationState><form><tabs><tab name="general" id="{${guid('300', index)}}"><labels><label description="General" languagecode="1033"/></labels><columns><column width="100%"><sections><section name="main"><labels><label description="Main" languagecode="1033"/></labels><rows>${Array.from(
    { length: fields },
    (_, n) =>
      `<row><cell id="{${guid('301', index * 100 + n)}}"><labels><label description="Column ${n}" languagecode="1033"/></labels><control id="x_col${n}" datafieldname="x_col${n}"/></cell></row>`,
  ).join(
    '',
  )}</rows></section></sections></column></columns></tab></tabs></form>${names('LocalizedName', `Form ${index}`)}</systemform></forms>`;
const viewXml = (id, table, index) =>
  `<savedqueries><savedquery><savedqueryid>{${id}}</savedqueryid><querytype>0</querytype><fetchxml><fetch><entity name="${table}"><attribute name="x_name"/><order attribute="x_name"/></entity></fetch></fetchxml><layoutxml><grid name="resultset"><row name="result" id="${table}id"><cell name="x_name" width="200"/></row></grid></layoutxml>${names('LocalizedName', `View ${index}`)}</savedquery></savedqueries>`;
const workflowXml = (id, table, index) =>
  `<Workflow WorkflowId="{${id}}" Name="Invented workflow ${index}"><Type>1</Type><Category>0</Category><Mode>0</Mode><OnDemand>1</OnDemand><PrimaryEntity>${table}</PrimaryEntity><StateCode>1</StateCode></Workflow>`;
const lookupXml = (name, table, target) =>
  `<EntityRelationships><EntityRelationship Name="${name}"><EntityRelationshipType>OneToMany</EntityRelationshipType><ReferencingEntityName>${table}</ReferencingEntityName><ReferencedEntityName>${target}</ReferencedEntityName><ReferencingAttributeName>x_sourceid</ReferencingAttributeName></EntityRelationship></EntityRelationships>`;

/** Writes the Solution into `folder` and returns it. */
export async function writeGeneratedSolution(
  folder,
  { tables = 4, columns = 6, forms = 4, views = 4, workflows = 4 } = {},
) {
  const files = new Map();
  const table = (index) => `x_item${index % tables}`;
  files.set(
    'Other/Solution.xml',
    `<ImportExportXml><SolutionManifest><UniqueName>ContosoGenerated</UniqueName>${names('LocalizedName', 'Contoso generated')}<Version>1.0.0.0</Version><Managed>0</Managed><Publisher><UniqueName>Contoso</UniqueName>${names('LocalizedName', 'Contoso')}<CustomizationPrefix>x</CustomizationPrefix><CustomizationOptionValuePrefix>10000</CustomizationOptionValuePrefix></Publisher><RootComponents>${Array.from({ length: tables }, (_, n) => `<RootComponent type="1" schemaName="x_item${n}" behavior="0"/>`).join('')}</RootComponents></SolutionManifest></ImportExportXml>`,
  );
  for (let n = 0; n < tables; n++)
    files.set(
      `Entities/x_item${n}/Entity.xml`,
      entityXml(`x_item${n}`, [
        ...Array.from({ length: columns }, (_, c) => attribute(`x_col${c}`, 'nvarchar', '<MaxLength>200</MaxLength>')),
        ...(n === 0 ? [attribute('x_sourceid', 'lookup')] : []),
      ]),
    );
  for (const target of ['workflow', 'x_item1'])
    files.set(`Other/Relationships/x_item0_${target}.xml`, lookupXml(`x_item0_${target}`, 'x_item0', target));
  for (let n = 0; n < forms; n++)
    files.set(`Entities/${table(n)}/FormXml/main/{${guid('100', n)}}.xml`, formXml(guid('100', n), n, columns));
  for (let n = 0; n < views; n++)
    files.set(`Entities/${table(n)}/SavedQueries/{${guid('200', n)}}.xml`, viewXml(guid('200', n), table(n), n));
  for (let n = 0; n < workflows; n++)
    files.set(`Workflows/Invented${n}.xaml.data.xml`, workflowXml(guid('400', n), table(n), n));
  for (const [name, content] of files) {
    const file = path.join(folder, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
  return folder;
}
