import fs from 'node:fs';
import { pluginSteps } from './dataverse-plugins.mjs';
const tables = JSON.parse(fs.readFileSync(new URL('./fixtures.json', import.meta.url), 'utf8'));
const mappings = {
  account: { entitySet: 'accounts', inferred: true, idColumn: 'accountid' },
  contact: { entitySet: 'contacts', inferred: true, idColumn: 'contactid' },
  annotation: { entitySet: 'annotations', inferred: true, idColumn: 'annotationid' },
  transactioncurrency: { entitySet: 'transactioncurrencies', inferred: true, idColumn: 'transactioncurrencyid' },
};
// Permissions come from the portal. Only the team preset adds editors beyond the first contact.
const permissions = [];
const editorRole = ({ contactid }) => ({ contactId: contactid, roles: ['Workspace Editors'] });
const personaRoles = [editorRole(tables.contact[0])];
const team = tables.contact.slice(2, 12);
// Explicit local model of Dataverse's contact display-name calculation.
const plugins = [
  {
    id: 'demo-contact-name',
    entity: 'contact',
    operations: ['create', 'update'],
    set: { fullname: { op: 'concat', args: ['$record.firstname', ' ', '$record.lastname'] } },
  },
];
const workspace = {
  mappings,
  tables,
  permissions,
  plugins,
  personaRoles,
  permissionSource: 'exported',
  settings: { permissionMode: 'enforce' },
};

// Each contact uses a separate portal session and edits only the account it just created.
function officeRun(editors, interval) {
  return async ({ actor, wait, progress }) => {
    let completed = 0;
    const total = editors.length * 2;
    await Promise.all(
      editors.map(async ({ contactid, fullname, telephone1 }, index) => {
        const client = actor(contactid);
        const response = await client.post('/_api/accounts', { name: 'Office of ' + fullname });
        const id = response.headers.get('entityid');
        if (!id) throw new Error('Account creation returned no ID.');
        progress(++completed, total, fullname + ' created an account.');
        // Stagger the updates so another visitor can follow the changes or edit alongside the team.
        await wait((index + 1) * interval);
        await client.patch(`/_api/accounts(${id})`, { telephone1 });
        progress(++completed, total, fullname + ' added a phone number.');
      }),
    );
  };
}
// Local simulation configuration; never part of the deployable portal export.
const entraSettings = {
  'Authentication/Registration/ExternalLoginEnabled': 'True',
  'Authentication/Registration/AzureADLoginEnabled': 'True',
  'Authentication/OpenIdConnect/AzureAD/Caption': 'Demo Microsoft Entra',
  'Authentication/OpenIdConnect/AzureAD/ClientId': 'paqvilo-demo-local',
  'Authentication/OpenIdConnect/AzureAD/ExternalLogoutEnabled': 'True',
};
export default {
  id: 'example',
  name: 'Paqvilo demo',
  description: 'Invented accounts, related contacts and attachments',
  matches: ({ portal }) => portal?.website?.name === 'Paqvilo demo',
  scenes: {
    solo: {
      name: 'One editor',
      description:
        'Use the default demo or empty workspace. Alex Example 01 creates an account and adds a phone number.',
      run: officeRun([tables.contact[0]], 2_000),
    },
    'busy-office': {
      name: 'Busy office',
      description:
        'Apply Team account workspace (example-team) first. Ten editors create accounts in parallel and add phone numbers over 40 seconds.',
      run: officeRun(team, 4_000),
    },
  },
  presets: () => ({
    'example-demo': {
      ...workspace,
      name: 'Populated account workspace',
      description: '12 accounts, 24 contacts and two notes; editor and reader access',
    },
    'example-empty': {
      ...workspace,
      name: 'Empty account workspace',
      description: 'No accounts or notes; editor and reader remain available for local sign-in',
      tables: {
        ...tables,
        account: [],
        annotation: [],
        contact: tables.contact.slice(0, 2).map(({ parentcustomerid, _parentcustomerid_value, ...contact }) => contact),
      },
    },
    'example-team': {
      ...workspace,
      name: 'Team account workspace',
      description: 'The populated workspace with ten additional editors for the Busy office scene.',
      personaRoles: [...personaRoles, ...team.map(editorRole)],
    },
  }),
  generators: {},
  personas: [],
  plugins: [],
  pluginSteps,
  configurationPresets: [
    {
      id: 'example-entra',
      name: 'Simulated Microsoft Entra sign-in',
      description:
        'Enable the loopback identity provider using invented contacts. Source exports stay unchanged. Use Source defaults to reset.',
      portalOverrides: { settings: entraSettings },
    },
  ],
  personaCatalog: {
    version: 1,
    groups: [
      {
        id: 'operators',
        label: 'Demo operators',
        subgroups: [
          { id: 'edit', label: 'Editor' },
          { id: 'read', label: 'Reader' },
        ],
      },
    ],
    personas: [
      {
        key: 'editor',
        contactId: tables.contact[0].contactid,
        label: tables.contact[0].fullname,
        group: 'operators',
        subgroup: 'edit',
        tags: ['edit', 'crud'],
        description: 'Edit accounts, contacts and notes. Permissions come from the exported Workspace Editors role.',
      },
      {
        key: 'reader',
        contactId: tables.contact[1].contactid,
        label: tables.contact[1].fullname,
        group: 'operators',
        subgroup: 'read',
        tags: ['read-only'],
        description: 'Read accounts, contacts and notes. Writes are denied by exported table permissions.',
      },
    ],
    contexts: [
      {
        id: 'entra',
        label: 'Simulated Entra sandbox',
        portalOverrides: { settings: entraSettings },
        browser: { viewport: { width: 1280, height: 900 } },
      },
    ],
    scenarios: [
      {
        id: 'entra-editor',
        label: 'Entra · editor',
        group: 'operators',
        persona: 'editor',
        context: 'entra',
        startPath: '/',
      },
      {
        id: 'entra-reader',
        label: 'Entra · reader',
        group: 'operators',
        persona: 'reader',
        context: 'entra',
        startPath: '/',
      },
    ],
  },
  serverLogics: {
    'paqvilo-estimate': ({ runExportedServerLogic }) => runExportedServerLogic(),
    'paqvilo-account-summary': ({ runExportedServerLogic }) => runExportedServerLogic(),
  },
  cloudFlows: { 'Example Location': ({ runExportedCloudFlow }) => runExportedCloudFlow() },
};
