// @test-kind observation: recorded on a hosted environment (2026-12-24, two runs): a role that was just created has nine privileges, all Global; a role of a plug-in and a restart were not recorded
import test from 'node:test';
import assert from 'node:assert/strict';
import { pluginCatalogue } from '../lib/exported-plugins.mjs';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { accessApplication, startOrderAccess, startOrderPeople } from './support/order-access.mjs';

const NEW_ROLE = [
  ...['prvCreateSharePointData', 'prvReadSharePointData', 'prvWriteSharePointData', 'prvReadSharePointDocument'],
  ...['prvReadPluginAssembly', 'prvReadPluginType', 'prvReadSdkMessage', 'prvReadSdkMessageProcessingStep'],
  'prvReadSdkMessageProcessingStepImage',
]
  .map((name) => `${name} Global`)
  .sort();
const grantsOf = async (call, id) => {
  const { body } = await call('admin', 'GET', `RetrieveRolePrivilegesRole(RoleId=${id})`);
  return body.RolePrivileges.map(({ PrivilegeName, Depth }) => `${PrivilegeName} ${Depth}`).sort();
};

test('a new role has the nine privileges of the platform, and a restart gives back none that a person took out', async () => {
  const org = await startOrderPeople(['admin']);
  let saved, id;
  try {
    id = await org.role('Contoso Clerk', 'Basic', { rights: ['Read'] });
    assert.deepEqual(await grantsOf(org.call, id), [...NEW_ROLE, 'prvReadx_order Basic'].sort());
    const [{ privilegeid }] = (
      await org.must('GET', "privileges?$select=privilegeid&$filter=name eq 'prvReadSharePointDocument'")
    ).value;
    await org.must('POST', `roles(${id})/Microsoft.Dynamics.CRM.RemovePrivilegeRole`, { Privilege: { privilegeid } });
    saved = structuredClone(org.store.state);
  } finally {
    await org.close();
  }
  const again = await startOrderAccess([accessApplication(0, 'admin', ['System Administrator'])], {}, { saved });
  try {
    const left = NEW_ROLE.filter((name) => !name.startsWith('prvReadSharePointDocument '));
    assert.deepEqual(await grantsOf(again.call, id), [...left, 'prvReadx_order Basic'].sort());
  } finally {
    await again.close();
  }
});

// @test-kind contract: the guide's rule of a new role (Solution roles and profiles): a role that a plug-in creates is a new role too
test('a role that a plug-in creates has them too', async () => {
  const org = await startOrderPeople(['admin']);
  const id = '66666666-6666-4666-8666-000000000501';
  const businessunitid = { id: org.root, logical_name: 'businessunit' };
  const step = {
    ...{ id: '66666666-6666-4666-8666-000000000500', name: 'Create a role', entity: 'x_order', message: 'Create' },
    ...{ stage: 40, enabled: true, rank: 1, mode: 0, typeName: 'Contoso.Roles', assemblyId: 'contoso' },
    ...{ supportedDeployment: 0, filteringAttributes: [], images: [] },
  };
  const handlers = new Map([
    [step.id, ({ service }) => void service.create('role', { roleid: id, name: 'Contoso Added', businessunitid })],
  ]);
  const plugins = { steps: [step] };
  const items = pluginCatalogue({ plugins, handlers, overrides: {}, uploadedAssemblies: 'placeholder' });
  const backend = await createOrganizationBackend({ store: org.store, handlers, items: () => items });
  try {
    await org.must('POST', 'x_orders', { x_name: 'One' });
    assert.deepEqual(await grantsOf(org.call, id), NEW_ROLE);
  } finally {
    await backend.close();
    await org.close();
  }
});
