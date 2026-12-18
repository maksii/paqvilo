// @test-kind observation: dec17-portal lab-more runs a and b (paqvilo-developer webapi-contract-parity): an OData collection read of a table whose Parent-scope grant reaches its Contact-scope root through a many-to-many relationship answered 400 9004010D "Common Data Service error occurred." with cdscode 0x80040216 while the FetchXML read of the same table answered 200; the unreadable route /_api/pqgap-no-next-link answered 400 9004010A "An unexpected error occurred while processing the request"; invented schema and data, not a replay case
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const G = (n) => `0dec1800-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SETTINGS = {
  'Webapi/x_room/enabled': 'true',
  'Webapi/x_room/fields': 'x_name',
  'Webapi/x_club/enabled': 'true',
  'Webapi/x_club/fields': 'x_name',
  'Webapi/x_pass/enabled': 'true',
  'Webapi/x_pass/fields': 'x_name',
};
const text = { dataverseType: 'nvarchar', maxLength: 100 };
// Rooms belong to a club; a club reaches the member's passes through the many-to-many x_pass_clubs.
const state = () => ({
  mappings: {
    contact: { entitySet: 'contacts', idColumn: 'contactid' },
    x_pass: {
      entitySet: 'x_passes',
      idColumn: 'x_passid',
      fields: { x_name: text, x_holder: { dataverseType: 'lookup', targets: ['contact'] } },
    },
    x_pass_clubs: { entitySet: 'x_pass_clubsset', idColumn: 'x_pass_clubsid' },
    x_club: { entitySet: 'x_clubs', idColumn: 'x_clubid', nameColumn: 'x_name', fields: { x_name: text } },
    x_room: {
      entitySet: 'x_rooms',
      idColumn: 'x_roomid',
      nameColumn: 'x_name',
      fields: { x_name: text, x_club: { dataverseType: 'lookup', targets: ['x_club'] } },
      relationships: { x_club: { entity: 'x_club', from: 'x_club', to: 'x_clubid', many: false } },
    },
  },
  tables: {
    contact: [{ contactid: G(99) }],
    x_pass: [{ x_passid: G(1), x_name: 'Pass', x_holder: G(99) }],
    x_pass_clubs: [{ x_pass_clubsid: G(2), x_clubid: G(11), x_passid: G(1) }],
    x_club: [{ x_clubid: G(11), x_name: 'Club' }],
    x_room: [{ x_roomid: G(21), x_name: 'Room', x_club: G(11) }],
  },
  permissions: [
    { id: 'passes', entity: 'x_pass', scope: 'contact', field: 'x_holder', roles: ['Member'], operations: ['read'] },
    {
      id: 'clubs',
      entity: 'x_club',
      scope: 'parent',
      parentPermissionId: 'passes',
      relationship: {
        entity: 'x_pass',
        from: 'x_clubid',
        to: 'x_passid',
        intersect: { entity: 'x_pass_clubs', from: 'x_clubid', to: 'x_passid' },
      },
      roles: ['Member'],
      operations: ['read'],
    },
    {
      id: 'rooms',
      entity: 'x_room',
      scope: 'parent',
      parentPermissionId: 'clubs',
      relationship: { entity: 'x_club', from: 'x_club', to: 'x_clubid' },
      roles: ['Member'],
      operations: ['read'],
    },
  ],
  settings: { permissionMode: 'enforce' },
  simulator: {
    mode: 'local',
    pageMode: 'local',
    identityScope: 'configured',
    identity: { id: G(99), contactId: G(99), roles: ['Member'] },
    live: {},
    endpoints: [],
  },
});
const settingsYaml = Object.entries(SETTINGS)
  .map(([name, value]) => `- adx_name: ${name}\n  adx_value: '${value}'`)
  .join('\n');

function parseJson(body) {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

async function start(t, observed) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-m2m-chain-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.writeFile(path.join(directory, 'website.yml'), 'adx_websiteid: site\nadx_name: m2m chain\n');
  await fs.writeFile(path.join(directory, 'sitesetting.yml'), settingsYaml);
  const app = await createSimulator({ sourceDir: directory, initial: state(), watch: false, observed });
  ownedFixture(t).add(() => app.close());
  return async (route) => {
    const response = await fetch(app.url + route, { headers: { Accept: 'application/json' } });
    const body = await response.text();
    return { status: response.status, json: parseJson(body) };
  };
}
const fetchXml = encodeURIComponent('<fetch><entity name="x_room"><attribute name="x_name"/></entity></fetch>');

test('webApiManyToManyParentChain unexpected-error refuses the OData read and keeps the FetchXML read', async (t) => {
  const call = await start(t, { webApiManyToManyParentChain: 'unexpected-error', evidence: 'Invented observation' });
  const odata = await call('/_api/x_rooms?$select=x_name');
  assert.equal(odata.status, 400);
  assert.deepEqual(odata.json?.error, {
    code: '9004010D',
    message: 'Common Data Service error occurred.',
    cdscode: '0x80040216',
  });
  const fetched = await call('/_api/x_rooms?fetchXml=' + fetchXml);
  assert.equal(fetched.status, 200);
  assert.deepEqual(
    fetched.json.value.map((row) => row.x_name),
    ['Room'],
  );
  // The grant that is the many-to-many step is refused too; the Contact-scope root is not.
  assert.equal((await call('/_api/x_clubs?$select=x_name')).status, 400);
  const passes = await call('/_api/x_passes?$select=x_name');
  assert.equal(passes.status, 200);
  assert.equal(passes.json.value.length, 1);
});

test('by default the OData read of the same chain answers its rows', async (t) => {
  const call = await start(t, null);
  const odata = await call('/_api/x_rooms?$select=x_name');
  assert.equal(odata.status, 200);
  assert.deepEqual(
    odata.json.value.map((row) => row.x_name),
    ['Room'],
  );
});

test('a first route segment that is no identifier is an unreadable request', async (t) => {
  const call = await start(t, null);
  const answer = await call('/_api/x-rooms-not-a-set');
  assert.equal(answer.status, 400);
  assert.deepEqual(answer.json?.error, {
    code: '9004010A',
    message: 'An unexpected error occurred while processing the request',
  });
});
