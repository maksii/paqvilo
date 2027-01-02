// The rows a cloud flow gets from the Dataverse connector and from its row trigger: an organization whose table is created
// through the metadata Web API, with synchronous plug-in steps on its Create message, and the recorded flow, started by a row
// that the Web API creates. The capture converter uses projectRun below, so both sides read a run the same way.
//   { lane: 'rows', definition, trigger, parent, steps, formattedValueTimeZone, userTimeZoneCode }
//     trigger  the row that starts the flow; parent the row its lookup names
//     steps    what the synchronous steps of Create write: { stage, values }. Stage 20 sets the values in the target, stage 40
//              updates the created row as SYSTEM
//     userTimeZoneCode  the time zone in the settings of the user who owns the flow and writes the rows
import { DataStore, emptyState } from '../../lib/data.mjs';
import { startDataverseApi } from '../../lib/dataverse-api.mjs';
import { createOrganizationRuntime } from '../../lib/dataverse-organization.mjs';
import { dataverseSettings } from '../../lib/dataverse-settings.mjs';
import { pluginCatalogue } from '../../lib/exported-plugins.mjs';
import { createHostFlowRuns } from '../../lib/flow-runs.mjs';
import { operationCatalogue } from '../../lib/operation-catalogue.mjs';
import { createOrganizationBackend } from '../../lib/organization-backend.mjs';
import { sourceOrganizationExtensions } from '../../lib/source-organization-extensions.mjs';
import { accessToken, testSigningKey } from '../support/signed-in-dataverse.mjs';
import { upstreamId } from './upstream-fixture-site.mjs';

const TABLE = 'ctso_f',
  ID = `${TABLE}id`,
  FLOW = upstreamId(9950),
  APP = upstreamId(9951),
  SECRET = 'PAQVILO_REPLAY_FLOW_ROWS_SECRET',
  // The history of a local run keeps the answers of its connector actions only. An action after the recorded ones stores the
  // trigger body and the values of the Compose actions in a table of its own.
  LOG = 'ctso_log';

const FORMATTED = '@OData.Community.Display.V1.FormattedValue';

/**
 * A run as { trigger, actions: { <name>: { statusCode, body } } }, where a Compose has its value. The organization's address and the ids and names it gave to
 * its rows, user and business unit are replaced by the part they play: an id that plays another part than recorded differs.
 */
export function projectRun({ trigger, actions }) {
  const added = actions.Add.body,
    origin = added['@odata.context'].split('/api/data/')[0],
    names = new Map([
      [added['_createdby_value' + FORMATTED], '<user name>'],
      [added['_owningbusinessunit_value' + FORMATTED], '<business unit name>'],
    ]),
    ids = new Map();
  for (const [id, part] of [
    [trigger[ID], '<trigger row>'],
    [added[ID], '<added row>'],
    [actions.Upsert_new.body[ID], '<upserted row>'],
    [trigger._createdby_value, '<user>'],
    [trigger._owningbusinessunit_value, '<business unit>'],
    [added._modifiedby_value, '<SYSTEM>'],
  ])
    if (!ids.has(id)) ids.set(id, part);
  const project = (value) => {
    if (typeof value !== 'string') return value;
    if (names.has(value)) return names.get(value);
    return value
      .replaceAll(origin, '<organization>')
      .replaceAll(/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/g, (id) => ids.get(id) ?? id);
  };
  const row = (body) => Object.fromEntries(Object.entries(body).map(([key, value]) => [key, project(value)]));
  return {
    trigger: row(trigger),
    actions: Object.fromEntries(
      Object.entries(actions).map(([name, outputs]) => [
        name,
        outputs?.body ? { statusCode: outputs.statusCode, body: row(outputs.body) } : project(outputs),
      ]),
    ),
  };
}

const TYPE = 'Microsoft.Dynamics.CRM.';
const label = (text) => ({ LocalizedLabels: [{ Label: text, LanguageCode: 1033 }] });
const column = (kind, name, more = {}) => ({
  '@odata.type': `${TYPE}${kind}AttributeMetadata`,
  AttributeType: kind,
  AttributeTypeName: { Value: `${kind}Type` },
  SchemaName: name,
  DisplayName: label(name),
  RequiredLevel: { Value: 'None', CanBeChanged: true },
  ...more,
});
const text = (name, more) => column('String', name, { MaxLength: 200, FormatName: { Value: 'Text' }, ...more });
const options = (values) => values.map(([Value, name]) => ({ Value, Label: label(name) }));
// The recorded table: user-owned, one column of each kind and a lookup to itself.
const ENTITY = {
  '@odata.type': `${TYPE}EntityMetadata`,
  SchemaName: TABLE,
  DisplayName: label('Invented row'),
  DisplayCollectionName: label('Invented rows'),
  OwnershipType: 'UserOwned',
  IsActivity: false,
  HasActivities: false,
  HasNotes: false,
  Attributes: [
    text('ctso_name', { IsPrimaryName: true }),
    text('ctso_pre'),
    text('ctso_post'),
    text('ctso_blank'),
    column('Integer', 'ctso_n', { MinValue: -100000, MaxValue: 100000, Format: 'None' }),
    column('Boolean', 'ctso_flag', {
      DefaultValue: false,
      OptionSet: {
        '@odata.type': `${TYPE}BooleanOptionSetMetadata`,
        OptionSetType: 'Boolean',
        TrueOption: options([[1, 'Yes']])[0],
        FalseOption: options([[0, 'No']])[0],
      },
    }),
    column('DateTime', 'ctso_at', { Format: 'DateAndTime' }),
    column('Picklist', 'ctso_kind', {
      OptionSet: {
        '@odata.type': `${TYPE}OptionSetMetadata`,
        IsGlobal: false,
        OptionSetType: 'Picklist',
        Options: options([
          [1, 'Open'],
          [2, 'Closed'],
        ]),
      },
    }),
  ],
};
const LOG_ENTITY = {
  ...ENTITY,
  SchemaName: LOG,
  DisplayName: label('Invented log'),
  DisplayCollectionName: label('Invented logs'),
  Attributes: [text('ctso_name', { IsPrimaryName: true }), column('Memo', 'ctso_text', { MaxLength: 100000 })],
};
const composes = (definition) =>
  Object.keys(definition.actions).filter((name) => definition.actions[name].type === 'Compose');
/** The recorded definition with the action that stores its trigger body and the values of its Compose actions. */
function logged(definition) {
  const { inputs } = definition.actions.Add,
    values = ["triggerOutputs()?['body']", ...composes(definition).map((name) => `outputs('${name}')`)];
  const log = {
    type: 'OpenApiConnection',
    inputs: {
      ...inputs,
      parameters: { entityName: `${LOG}s`, 'item/ctso_text': `@string(createArray(${values.join(',')}))` },
    },
    runAfter: Object.fromEntries(Object.keys(definition.actions).map((name) => [name, ['Succeeded']])),
  };
  return { ...definition, actions: { ...definition.actions, Log: log } };
}
const RELATIONSHIP = {
  '@odata.type': `${TYPE}OneToManyRelationshipMetadata`,
  SchemaName: 'ctso_up_ctso_f',
  ReferencedEntity: TABLE,
  ReferencedAttribute: ID,
  ReferencingEntity: TABLE,
  Lookup: {
    '@odata.type': `${TYPE}LookupAttributeMetadata`,
    AttributeType: 'Lookup',
    AttributeTypeName: { Value: 'LookupType' },
    SchemaName: 'ctso_Up',
    DisplayName: label('Up'),
    RequiredLevel: { Value: 'None', CanBeChanged: true },
  },
};

// The plug-in steps, whose handlers write what the case in `current` says.
function createSteps(current) {
  const steps = [20, 40].map((stage) => ({
    id: upstreamId(9900 + stage),
    name: `Invented Create ${stage}`,
    entity: TABLE,
    message: 'Create',
    stage,
    enabled: true,
    rank: 1,
    mode: 0,
    typeName: `Contoso.Create${stage}`,
    assemblyId: 'contoso',
    supportedDeployment: 0,
    filteringAttributes: [],
    images: [],
  }));
  const values = (stage) => current.steps.find((step) => step.stage === stage)?.values;
  const handlers = new Map([
    ['Contoso.Create20', () => ({ target: { ...values(20) } })],
    [
      'Contoso.Create40',
      ({ record, organizationService }) => {
        if (values(40)) organizationService(null).update(TABLE, record[ID], values(40));
      },
    ],
  ]);
  return {
    handlers,
    items: () => pluginCatalogue({ plugins: { steps }, handlers, overrides: {}, uploadedAssemblies: 'placeholder' }),
  };
}

/** One organization for a case file. */
export async function openFlowRowsReplay() {
  const opened = [],
    current = { steps: [] },
    secret = process.env[SECRET];
  const close = async () => {
    while (opened.length) await opened.pop().close();
    if (secret === undefined) delete process.env[SECRET];
    else process.env[SECRET] = secret;
  };
  const open = (host) => {
    opened.push(host);
    return host;
  };
  try {
    process.env[SECRET] = 'Invented secret';
    const store = await new DataStore({ state: emptyState() }).init(),
      organization = open(
        await createOrganizationRuntime({
          store,
          extensions: await sourceOrganizationExtensions(),
          settings: dataverseSettings({
            enabled: true,
            applications: [
              {
                appId: APP,
                displayName: 'Invented client',
                secretEnvironmentVariable: SECRET,
                roles: ['System Administrator'],
              },
            ],
          }),
        }),
      ),
      transport = open(await startDataverseApi({ organization, signingKey: testSigningKey() })),
      token = await accessToken(transport, APP, SECRET);
    const send = async (route, body, method = 'POST') => {
      const response = await fetch(`${transport.origin}/api/data/v9.2/${route}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(`${route}: ${response.status} ${await response.text()}`);
    };
    await send('EntityDefinitions', ENTITY);
    await send('RelationshipDefinitions', RELATIONSHIP);
    await send('EntityDefinitions', LOG_ENTITY);
    const workflow = { name: 'Invented flow', file: '/invented/flow.json', active: true, definition: null },
      workflows = new Map([[FLOW, workflow]]),
      { systemuserid: userId } = store.tableRows('systemuser').find((user) => user.applicationid === APP),
      identities = new Map([
        [
          FLOW,
          {
            userId,
            evidence: 'Invented flow owner',
            grants: [
              { entity: TABLE, operations: ['read', 'create', 'update'] },
              { entity: LOG, operations: ['create'] },
            ],
          },
        ],
      ]),
      runs = open(createHostFlowRuns({ store, flowOf: () => null }));
    runs.attach({ store });
    const backend = open(
      await createOrganizationBackend({
        store,
        ...createSteps(current),
        diagnostic: () => {},
        operations: () => operationCatalogue({ portal: {}, workflows, handlers: { flowIdentities: identities } }),
        workflows: () => workflows,
        identities: () => identities,
      }),
    );
    return {
      async run({ definition, trigger, parent, steps, formattedValueTimeZone, userTimeZoneCode }) {
        store.state.settings = { ...store.state.settings, formattedValueTimeZone };
        await send(`usersettingscollection(${userId})`, { timezonecode: userTimeZoneCode }, 'PATCH');
        current.steps = [];
        if (!store.tableRows(TABLE).some((row) => row[ID] === parent[ID])) await send(`${TABLE}s`, parent);
        current.steps = steps;
        workflow.definition = { properties: { definition: logged(definition), connectionReferences: {} } };
        const before = new Set(runs.list({}).map(({ id }) => id));
        await send(`${TABLE}s`, trigger);
        await backend.settle();
        const started = runs.list({}).filter(({ id }) => !before.has(id));
        if (started.length !== 1) throw new Error(`The row started ${started.length} runs of the flow.`);
        const { status, journal, errorMessage } = runs.get(started[0].id);
        if (status !== 'Succeeded') throw new Error(`The run ended ${status}: ${errorMessage}`);
        const [body, ...values] = JSON.parse(store.tableRows(LOG).at(-1).ctso_text),
          composed = composes(definition);
        return projectRun({
          trigger: body,
          actions: Object.fromEntries(
            Object.keys(definition.actions).map((name) => [
              name,
              composed.includes(name) ? values[composed.indexOf(name)] : journal[name].outputs,
            ]),
          ),
        });
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
