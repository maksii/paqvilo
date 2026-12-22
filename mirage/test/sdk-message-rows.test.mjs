// @test-kind observation: sdkmessage rows read from a hosted Dataverse environment, recorded 2026-12-22, two runs
// The recorded ids and columns of platform messages, and the role requests that are no message. Invented steps only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { contractModuleFixture } from './contract-module-fixture.mjs';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { EXTENSION as REGISTRATION } from '../lib/dataverse-plugin-registration.mjs';
import { uuidV5 } from '../lib/dataverse-security.mjs';
import { pluginCatalogue, pluginUnsupported } from '../lib/exported-plugins.mjs';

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

// @test-kind contract: a saved state of an earlier release keeps its registered steps when a message takes its recorded id
test('a saved step on a local message id moves to the recorded message', async (t) => {
  const f = await fixture(t);
  const namespace = uuidV5('6ba7b811-9dad-11d1-80b4-00c04fd430c8', 'paqvilo-dataverse');
  const steps = [
    ['AddMembers', 'AddMembers'],
    ['AddPrivilegesRole', 'AddPrivileges'],
  ].map(([saved, name], index) => ({
    id: `30000000-0000-4000-8000-00000000000${index + 1}`,
    old: uuidV5(namespace, `sdkmessage:${saved}`),
    saved,
    name,
  }));
  const { tables } = f.store.state;
  await f.store.transact(() => {
    for (const { id, old, saved } of steps) {
      f.store.insertRow('sdkmessage', tables.sdkmessage, { sdkmessageid: old, name: saved });
      f.store.insertRow('sdkmessageprocessingstep', (tables.sdkmessageprocessingstep ??= []), {
        sdkmessageprocessingstepid: id,
        name: saved,
        sdkmessageid: old,
      });
    }
  });
  await REGISTRATION.reset(f.api);
  for (const { id, old, name } of steps) {
    const saved = tables.sdkmessageprocessingstep.find((row) => row.sdkmessageprocessingstepid === id);
    assert.equal(saved.sdkmessageid, RECORDED[name][0]);
    assert.equal(tables.sdkmessage.filter((row) => row.name === name).length, 1);
    assert.equal(
      tables.sdkmessage.some((row) => row.sdkmessageid === old),
      false,
    );
  }
});
