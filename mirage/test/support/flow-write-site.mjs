// An invented organization whose flow answers a new x_order with ten new x_line rows, each followed by a list of them, in
// the size a test asks for: tables, views and active flows that this flow has nothing to do with.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSimulator } from '../../api.mjs';
import { fillSections } from './state-sections.mjs';

const OWNER = '7a5e0000-0000-4000-8000-000000000021',
  API = '/providers/Microsoft.PowerApps/apis/shared_commondataserviceforapps';
export const FLOW = '7a5e0000-0000-4000-8000-000000000022';
export const WRITES = 10;
const guid = (n) => `7a5e0001-0000-4000-8000-${String(n).padStart(12, '0')}`;
const call = (operationId, parameters) => ({ host: { apiId: API, connectionName: 'shared', operationId }, parameters });

const definition = (table) => ({
  properties: {
    definition: {
      triggers: {
        Added: {
          type: 'OpenApiConnectionWebhook',
          inputs: call('SubscribeWebhookTrigger', {
            'subscriptionRequest/message': 1,
            'subscriptionRequest/entityname': table,
            'subscriptionRequest/scope': 4,
          }),
        },
      },
      actions: {
        Each: {
          type: 'Foreach',
          foreach: `@range(1,${WRITES})`,
          runAfter: {},
          runtimeConfiguration: { concurrency: { repetitions: 1 } },
          actions: {
            Add: {
              type: 'OpenApiConnection',
              runAfter: {},
              inputs: call('CreateRecord', { entityName: 'x_lines', 'item/x_name': 'Line @{item()}' }),
            },
            Read: {
              type: 'OpenApiConnection',
              runAfter: { Add: ['Succeeded'] },
              inputs: call('ListRecords', { entityName: 'x_lines', $top: 1 }),
            },
          },
        },
      },
    },
  },
});

const column = (type, name, rest = '') =>
  `<attribute PhysicalName="${name}"><Type>${type}</Type><Name>${name}</Name><LogicalName>${name}</LogicalName>${rest}</attribute>`;
const text = (name, rest = '') => column('nvarchar', name, `<MaxLength>100</MaxLength>${rest}`);
export const entityXml = (name, columns = []) =>
  `<Entity><Name LocalizedName="${name}" OriginalName="${name}">${name}</Name><EntityInfo><entity Name="${name}"><EntitySetName>${name}s</EntitySetName><attributes>${column('primarykey', `${name}id`)}${text('x_name', '<DisplayMask>PrimaryName</DisplayMask>')}${columns.map((each) => text(each)).join('')}</attributes></entity></EntityInfo></Entity>`;
const viewXml = (table, id) =>
  `<savedqueries><savedquery><savedqueryid>{${id}}</savedqueryid><LocalizedNames><LocalizedName description="View" languagecode="1033" /></LocalizedNames><querytype>0</querytype><fetchxml><fetch><entity name="${table}"><attribute name="x_name" /></entity></fetch></fetchxml></savedquery></savedqueries>`;
export const workflowFiles = (name, id, table) => ({
  [`solution/Workflows/${name}.json`]: JSON.stringify(definition(table)),
  [`solution/Workflows/${name}.json.data.xml`]: `<Workflow WorkflowId="{${id}}" Name="${name}" Category="5" StateCode="1" JsonFileName="/Workflows/${name}.json" />`,
});

/**
 * `root` is an empty folder, `columns` further text columns of x_line, `later` the ids of flows that a test adds while the
 * organization runs, which get the mode and identity of the first one, `sections` how much the parts of the state without
 * rows hold (state-sections.mjs) and `file` whether the state is saved. Answers
 * { app, order(), lines(), write(files) }: order() creates an x_order and answers how many lines its flows added.
 */
export async function flowWriteSite(
  root,
  { tables = 0, views = 0, flows = 0, columns = [], later = [], sections = 0, file = false } = {},
) {
  const running = [FLOW, ...later];
  const names = Array.from({ length: tables }, (_, index) => `x_other${index}`);
  const files = {
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>Invented</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    ...workflowFiles('Lines', FLOW, 'x_order'),
    'portal/website.yml': `adx_websiteid: ${guid(1)}\nadx_name: Invented`,
    'solution/Entities/x_order/Entity.xml': entityXml('x_order'),
    'solution/Entities/x_line/Entity.xml': entityXml('x_line', columns),
  };
  for (const [index, name] of names.entries()) {
    files[`solution/Entities/${name}/Entity.xml`] = entityXml(name, ['x_a', 'x_b']);
    for (let view = 0; view < views; view++) {
      const id = guid(100000 + index * 100 + view);
      files[`solution/Entities/${name}/SavedQueries/{${id}}.xml`] = viewXml(name, id);
    }
    if (index < flows) Object.assign(files, workflowFiles(`Other${index}`, guid(200000 + index), name));
  }
  const write = async (written) => {
    for (const [name, content] of Object.entries(written)) {
      await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await fs.writeFile(path.join(root, name), content);
    }
  };
  await write(files);
  const app = await createSimulator({
    sourceDir: path.join(root, 'portal'),
    solutionRoots: [path.join(root, 'solution')],
    projectRoot: root,
    ...(file ? { stateFile: path.join(root, 'state', 'state.json') } : {}),
    port: 0,
    watch: false,
    dataverse: { enabled: true, tls: false, tds: { enabled: false } },
    log: () => {},
    packs: [
      {
        id: 'x',
        name: 'x',
        description: 'x',
        matches: () => true,
        presets: () => ({}),
        operationDefaults: Object.fromEntries(running.map((id) => [`cloud-flow:${id}`, { mode: 'exported' }])),
        flowIdentities: Object.fromEntries(
          running.map((id) => [
            id,
            {
              userId: OWNER,
              evidence: 'invented',
              grants: [
                { entity: 'x_order', operations: ['read'] },
                { entity: 'x_line', operations: ['create', 'read'] },
              ],
            },
          ]),
        ),
      },
    ],
    initial: {
      version: 1,
      permissions: [],
      plugins: [],
      // A table that only its mapping declares.
      mappings: {
        x_memo: {
          logicalName: 'x_memo',
          entitySet: 'x_memos',
          idColumn: 'x_memoid',
          nameColumn: 'x_name',
          fields: { x_name: { type: 'string' }, x_a: { type: 'string' } },
        },
      },
      settings: {},
      tables: {
        x_order: [],
        x_line: [],
        x_memo: [],
        systemuser: [{ systemuserid: OWNER, fullname: 'Flow owner', isdisabled: false }],
        ...Object.fromEntries(names.map((name) => [name, []])),
      },
    },
  });
  if (sections) await app.store.transact(() => fillSections(app.store.state, sections));
  const lines = () => app.store.snapshot({ tables: ['x_line'] }).tables.x_line ?? [];
  return {
    app,
    lines,
    write,
    async order() {
      const before = lines().length;
      await app.store.create('x_order', { x_name: 'One' }, { admin: true });
      await app.settle();
      return lines().length - before;
    },
  };
}
