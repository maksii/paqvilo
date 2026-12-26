// @test-kind observation: dec17-portal scope-item-contact-parent-ab-1797636566155 (paqvilo-developer webapi-contract-parity): a FetchXML outer link into contact, which the site does not enable for the Web API, answered 200 while the caller could read contact and 403 90040120 once it could not; a keyed $expand into contact answered 403 90040101 for its column and 403 90040120 without the read grant; invented schema and data, not a replay case
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPortalSite } from './portal-webapi-site-fixture.mjs';

const G = (n) => `0dec1900-0000-4000-8000-${String(n).padStart(12, '0')}`;
// x_note is enabled; contact is not enabled for the Web API at all.
const SETTINGS = { 'Webapi/x_note/enabled': 'true', 'Webapi/x_note/fields': 'x_name,x_person' };
const state = (contactRead) => ({
  mappings: {
    contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
    x_note: {
      entitySet: 'x_notes',
      idColumn: 'x_noteid',
      nameColumn: 'x_name',
      fields: {
        x_name: { dataverseType: 'nvarchar', maxLength: 100 },
        x_person: { dataverseType: 'lookup', targets: ['contact'] },
      },
      relationships: { x_person: { entity: 'contact', from: 'x_person', to: 'contactid', many: false } },
    },
  },
  tables: {
    contact: [{ contactid: G(99), fullname: 'Persona' }],
    x_note: [{ x_noteid: G(1), x_name: 'Note', x_person: G(99) }],
  },
  permissions: [
    { id: 'notes', entity: 'x_note', scope: 'global', roles: ['Member'], operations: ['read'] },
    ...(contactRead
      ? [{ id: 'people', entity: 'contact', scope: 'global', roles: ['Member'], operations: ['read'] }]
      : []),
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
const start = (t, contactRead) =>
  startPortalSite(t, { settings: SETTINGS, initial: state(contactRead), name: 'unenabled-link' });
const fetchXml = (link) =>
  '/_api/x_notes?fetchXml=' +
  encodeURIComponent(
    `<fetch><entity name="x_note"><attribute name="x_name"/><link-entity name="contact" from="contactid" to="x_person" link-type="outer" alias="c">${link}</link-entity></entity></fetch>`,
  );
const expandPerson = `/_api/x_notes(${G(1)})?$select=x_name&$expand=x_person($select=fullname)`;

test('a FetchXML link that selects no column joins a table not enabled for the Web API', async (t) => {
  const call = await start(t, true);
  const joined = await call(fetchXml(''));
  assert.equal(joined.status, 200);
  assert.deepEqual(
    joined.json.value.map((row) => row.x_name),
    ['Note'],
  );
  // A column of that table is still refused, and the link still needs the read grant.
  assert.notEqual((await call(fetchXml('<attribute name="fullname"/>'))).status, 200);
  const denied = await start(t, false);
  const refused = await denied(fetchXml(''));
  assert.equal(refused.status, 403);
  assert.equal(refused.json?.error?.code, '90040120');
});

test('a keyed expansion into a table not enabled names its column, or its missing read grant first', async (t) => {
  const granted = await start(t, true);
  const column = await granted(expandPerson);
  assert.equal(column.status, 403);
  assert.equal(column.json?.error?.code, '90040101');
  const denied = await start(t, false);
  const grant = await denied(expandPerson);
  assert.equal(grant.status, 403);
  assert.equal(grant.json?.error?.code, '90040120');
});
