// @test-kind observation: sdkmessage rows read from a hosted Dataverse environment, recorded 2026-12-22, two runs
// The recorded ids and columns of platform messages, and the role requests that are no message. Invented steps only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { contractModuleFixture } from './contract-module-fixture.mjs';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { EXTENSION as REGISTRATION } from '../lib/dataverse-plugin-registration.mjs';
import { uuidV5 } from '../lib/dataverse-security.mjs';
import { importSolutionPlugins } from '../lib/solution-plugin-metadata.mjs';
import { parsePluginDocument } from '../lib/solution-plugin-document.mjs';
import { pluginCatalogue } from '../lib/exported-plugins.mjs';
import { pluginUnsupported } from '../lib/plugin-message-admission.mjs';

const ROLE = '60000000-0000-4000-8000-0000000000a1';
const TYPE = '50000000-0000-4000-8000-0000000000a1';
const ASSEMBLY = '40000000-0000-4000-8000-0000000000a1';
const suffix = '-ea3e-db11-86a7-000a3a5473e8';
const RECORDED = {
  AddMembers: [`88bdbb1b${suffix}`, true, 0, 'None'],
  RemoveMembers: [`e9bdbb1b${suffix}`, true, 0, 'None'],
  Route: [`13bebb1b${suffix}`, true, 2, 'Queued'],
  Handle: [`c6bdbb1b${suffix}`, true, 2, 'Queued'],
  AddPrivileges: [`89bdbb1b${suffix}`, true, 0, 'None'],
  RemovePrivilege: [`eabdbb1b${suffix}`, true, 0, 'None'],
  ReplacePrivileges: [`f0bdbb1b${suffix}`, true, 0, 'None'],
  AssignUserRoles: [`8dbdbb1b${suffix}`, true, 0, 'None'],
  RemoveUserRoles: [`eebdbb1b${suffix}`, true, 0, 'None'],
  Book: [`8ebdbb1b${suffix}`, false, 0, 'Schedule'],
  Reschedule: [`f1bdbb1b${suffix}`, false, 0, 'Schedule'],
  AddToQueue: ['364af1c9-8436-4bf6-8952-82615b072380', true, 2, 'AddToQueue'],
  DeleteOpenInstances: ['92a2b665-f36d-4ebd-b5e7-6e6fa8b2aa36', true, 2, 'RecurringSeries'],
};
const ROLE_REQUESTS = ['AddPrivilegesRole', 'RemovePrivilegeRole', 'ReplacePrivilegesRole'];
const fixture = (t) =>
  contractModuleFixture(t, {
    tables: {
      pluginassembly: [{ pluginassemblyid: ASSEMBLY, name: 'Invented.Parity', version: '1.0.0.0' }],
      plugintype: [{ plugintypeid: TYPE, typename: 'Invented.Recorder', pluginassemblyid: ASSEMBLY }],
    },
    extension: { name: 'invented-none', install() {} },
  });

test('the messages have their recorded ids and columns', async (t) => {
  const { request, json } = await fixture(t);
  const select = 'name,sdkmessageid,autotransact,availability,categoryname,isvalidforexecuteasync';
  const { value } = await json(await request('GET', `/sdkmessages?$select=${select}`), 200);
  for (const [name, expected] of Object.entries(RECORDED)) {
    const rows = value.filter((row) => row.name === name);
    assert.deepEqual(
      rows.map((row) => [row.sdkmessageid, row.autotransact, row.availability, row.categoryname]),
      [expected],
      name,
    );
    assert.equal(rows[0].isvalidforexecuteasync, null);
  }
  assert.deepEqual(
    value.filter((row) => ROLE_REQUESTS.includes(row.name)),
    [],
  );
});

// @test-kind observation: sdkmessage rows read from a hosted Dataverse environment, recorded 2026-12-23, two runs
test('the queue, e-mail, sharing and Replicate messages have their recorded ids and columns', async (t) => {
  const { request, json } = await fixture(t);
  const select = 'name,sdkmessageid,categoryname,isprivate,availability,autotransact,workflowsdkstepenabled';
  const { value } = await json(await request('GET', `/sdkmessages?$select=${select}`), 200);
  // Name, id, category, private, availability, auto-transaction, step in a workflow.
  const recorded = [
    ['Send', `18bebb1b${suffix}`, 'None', false, 2, true, false],
    ['SendFromTemplate', '345bfa4a-2e0e-4d23-bb92-075beefb954f', 'SendFromTemplate', false, 0, true, false],
    ['SetParent', `1abebb1b${suffix}`, 'None', false, 0, true, false],
    ['SetBusiness', `19bebb1b${suffix}`, 'None', false, 0, false, false],
    ['ReplicateCreate', '9f593457-5dad-42ea-bcb4-11c1504e665a', 'Create', false, 2, true, false],
    ['PickFromQueue', '7459db03-bcf8-4faf-ba2a-b9f088c4bac4', 'None', false, 2, true, false],
    ['CreateException', '81a1eff7-3bc4-4e09-b630-63b130c853b0', 'RecurringInstance', false, 2, true, false],
    ['AddUserToRecordTeam', 'b7cf3b38-f366-4b5f-ab3f-2810f9d987ec', 'None', false, 0, true, true],
    ['RemoveUserFromRecordTeam', 'cdb816ac-8b9f-406f-98d9-07c5740146c0', 'None', false, 0, true, true],
    ['AddToQueue', RECORDED.AddToQueue[0], 'AddToQueue', false, 2, true, true],
    ['Create', `9ebdbb1b${suffix}`, 'Create', false, 2, true, false],
    ['Assign', `8cbdbb1b${suffix}`, 'Owned', false, 0, true, false],
    ['WhoAmI', `26bebb1b${suffix}`, 'None', false, 2, false, false],
  ];
  for (const expected of recorded)
    assert.deepEqual(
      value
        .filter((row) => row.name === expected[0])
        .map((row) => [
          ...[row.name, row.sdkmessageid, row.categoryname, row.isprivate],
          ...[row.availability, row.autotransact, row.workflowsdkstepenabled],
        ]),
      [expected],
    );
});

// @test-kind contract: a step file names its message by id; the platform's ids are the same in every organization
test('an exported step on the recorded id of Send runs on Send', () => {
  const xml = `<SdkMessageProcessingStep SdkMessageProcessingStepId="{30000000-0000-4000-8000-000000000001}"><Name>Invented step</Name><SdkMessageId>{18bebb1b${suffix}}</SdkMessageId><PluginTypeName>Invented.Recorder</PluginTypeName><PrimaryEntity>email</PrimaryEntity><Stage>20</Stage><Mode>0</Mode></SdkMessageProcessingStep>`;
  const { steps } = importSolutionPlugins([
    { documents: [{ file: '/invented/step.xml', facts: { plugins: parsePluginDocument(xml) } }] },
  ]);
  assert.deepEqual(
    steps.map((item) => [item.message, item.messageEvidence]),
    [['Send', 'platform-sdk-message']],
  );
});

const step = (message, more = {}) => ({
  id: '30000000-0000-4000-8000-000000000001',
  name: 'Invented step',
  enabled: true,
  message,
  stage: 20,
  rank: 1,
  mode: 0,
  supportedDeployment: 0,
  filteringAttributes: [],
  images: [],
  typeName: 'Invented.Recorder',
  assemblyId: 'invented',
  unfiltered: true,
  ...more,
});

// @test-kind unproven: the step runs under the message that the sdkmessage table has; the pipeline of the role messages was not recorded
test('AddPrivilegesRole runs the steps of AddPrivileges, and a step that names the request says so', async (t) => {
  const f = await fixture(t);
  const seen = [];
  const handlers = new Map([['Invented.Recorder', ({ context }) => void seen.push(context.MessageName)]]);
  const items = pluginCatalogue({ plugins: { steps: [step('AddPrivileges')] }, handlers });
  const backend = await createOrganizationBackend({ store: f.store, items: () => items, handlers });
  ownedFixture(t).add(() => backend.close());
  f.store.state.tables.role.push({ roleid: ROLE, name: 'Invented role' });
  const answer = await f.request('POST', `/roles(${ROLE})/Microsoft.Dynamics.CRM.AddPrivilegesRole`, {
    Privileges: [],
  });
  assert(answer.status < 300, await answer.text());
  assert.deepEqual(seen, ['AddPrivileges']);
  for (const name of ROLE_REQUESTS) assert.match(pluginUnsupported(step(name)), new RegExp(`'${name}' is a request`));
  assert.equal(pluginUnsupported(step('AddPrivileges')), null);
});

// @test-kind contract: the ids are Paqvilo's own; no message of a hosted organization has one of them
test('a row of a data pack that names a local message id is refused with the recorded one', async (t) => {
  const f = await fixture(t);
  const namespace = uuidV5('6ba7b811-9dad-11d1-80b4-00c04fd430c8', 'paqvilo-dataverse');
  const rowsOf = (table) => (f.store.state.tables[table] ??= []);
  const step = { sdkmessageprocessingstepid: '30000000-0000-4000-8000-000000000001', name: 'Invented step' };
  for (const [named, name, current] of [
    ['AddMembers', 'AddMembers', RECORDED.AddMembers[0]],
    ['AddPrivilegesRole', 'AddPrivileges', RECORDED.AddPrivileges[0]],
    ['Send', 'Send', `18bebb1b${suffix}`],
  ]) {
    const local = uuidV5(namespace, `sdkmessage:${named}`);
    for (const [table, row, label] of [
      ['sdkmessage', { sdkmessageid: local, name: named }, `The SDK message '${named}'`],
      ['sdkmessageprocessingstep', { ...step, sdkmessageid: local }, "The plug-in step 'Invented step'"],
      ['sdkmessageprocessingstep', { ...step, sdkmessageid: { id: local.toUpperCase() } }, "The plug-in step 'Inv"],
    ]) {
      await f.store.transact(() => f.store.insertRow(table, rowsOf(table), row));
      await assert.rejects(
        async () => REGISTRATION.reset(f.api),
        (error) => {
          assert.equal(error.code, 'SdkMessageIdReplaced');
          assert.ok(error.message.startsWith(label), error.message);
          for (const part of [local, current, `'${name}'`]) assert.ok(error.message.includes(part), error.message);
          return true;
        },
      );
      await f.store.transact(() => f.store.removeRow(table, rowsOf(table), rowsOf(table).length - 1));
    }
  }
  await REGISTRATION.reset(f.api);
});
