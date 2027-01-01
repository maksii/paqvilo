// @test-kind observation: organization rows of the direct Dataverse Web API as live reads recorded 2026-12 show them (open24 star.010 and star.017, open23 expand.024; cited per test), over loopback HTTP with an invented registered $metadata document and invented counter columns
// The organization's registered $metadata document decides the columns of an organization row: a counter column its own
// rows hold although the document does not declare it, a column only a whole expansion writes, and the settings Mirage
// keeps on the row that are no columns of it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { emptyState } from '../lib/data.mjs';
import { validateDataverseMetadataDocument } from '../lib/dataverse-metadata-document.mjs';
import { signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000c7';
// Not a PAQVILO_ name: it is set for the whole file, and the toolkit refuses unknown PAQVILO_ settings in a spawned CLI.
const SECRET = `PAQ_TEST_REGRESSIONS_ORGANIZATION_SECRET_${process.pid}`;
const ORG = '20000000-0000-4000-8000-0000000000c7';
const DOCUMENT =
  '<?xml version="1.0" encoding="utf-8"?><edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">' +
  '<edmx:DataServices><Schema Namespace="Microsoft.Dynamics.CRM">' +
  '<EntityType Name="crmbaseentity" Abstract="true" />' +
  '<EntityType Name="organization" BaseType="Microsoft.Dynamics.CRM.crmbaseentity"><Key><PropertyRef Name="organizationid" /></Key>' +
  '<Property Name="name" Type="Edm.String" /><Property Name="organizationid" Type="Edm.Guid" />' +
  '<Property Name="localeid" Type="Edm.Int32" /></EntityType>' +
  '<EntityContainer Name="System"><EntitySet Name="organizations" EntityType="Microsoft.Dynamics.CRM.organization" />' +
  '</EntityContainer></Schema></edmx:DataServices></edmx:Edmx>';

async function start(t, { document = true } = {}) {
  const state = emptyState();
  state.tables.organization = [{ organizationid: ORG, name: 'Invented', localeid: 1033, x_counter: 7 }];
  const metadataDocument = document
    ? validateDataverseMetadataDocument({
        version: 1,
        evidence: 'Invented document',
        metadataVersion: '1',
        sha256: createHash('sha256').update(DOCUMENT).digest('hex'),
        document: DOCUMENT,
        // The organization's own rows hold an undeclared counter; below an expansion it writes a column more.
        rowPropertyOrders: { organization: ['organizationid', 'x_counter', 'name'] },
        expandedPropertyOrders: { organization: ['uniquename', 'organizationid'] },
      })
    : null;
  const { api, store, token } = await signedInDataverse(t, {
    app: APP,
    secret: SECRET,
    state,
    settings: { organizationId: ORG },
    metadataDocument,
  });
  const get = async (path) => {
    const response = await fetch(`${api.origin}/api/data/v9.2/${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    return { status: response.status, json: await response.json() };
  };
  return { get, store };
}

const columns = (row) => Object.keys(row).filter((key) => !key.startsWith('@'));

// Live open24 star.010: an organization row holds number counters its document does not declare, where its own rows put
// them; a column Mirage's catalogue has and the document leaves out is not written.
test('an organization read writes its undeclared counter in place and only the columns the document names', async (t) => {
  const { get } = await start(t);
  for (const path of ['organizations', `organizations(${ORG})`]) {
    const answer = await get(path);
    assert.equal(answer.status, 200, path);
    const row = answer.json.value?.[0] ?? answer.json;
    assert.deepEqual(columns(row), ['organizationid', 'x_counter', 'name', 'localeid'], path);
    assert.equal(row.x_counter, 7, path);
  }
  // A named $select writes the named columns and the key alone.
  assert.deepEqual(columns((await get(`organizations(${ORG})?$select=name`)).json), ['organizationid', 'name']);
});

// Live open24 star.010: below an expansion an organization row has more columns than in its own read, in the order the
// organization writes them there.
test('an expanded organization read whole writes the columns and order of an expanded row', async (t) => {
  const { get } = await start(t);
  const answer = await get('teams?$select=name&$top=1&$expand=organizationid');
  assert.equal(answer.status, 200);
  const { organizationid: organization } = answer.json.value[0];
  assert.deepEqual(columns(organization), ['uniquename', 'organizationid', 'name', 'localeid', 'x_counter']);
  assert.equal(organization.uniquename, 'orgsim');
  assert.equal(organization.organizationid, ORG);
  // Its own read leaves the expanded-only column out.
  assert.equal(Object.hasOwn((await get(`organizations(${ORG})`)).json, 'uniquename'), false);
});

// Live open23 expand.024: an expanded organization has no hierarchy security setting columns either.
test('an expanded organization has no hierarchy security setting columns', async (t) => {
  const { get, store } = await start(t, { document: false });
  assert.ok(Object.hasOwn(store.state.tables.organization[0], 'hierarchysecuritydepth'));
  for (const path of [
    'teams?$select=name&$top=1&$expand=organizationid',
    'teams?$top=1&$expand=organizationid($select=*)',
  ]) {
    const answer = await get(path);
    assert.equal(answer.status, 200, path);
    const { organizationid: organization } = answer.json.value[0];
    assert.equal(organization.organizationid, ORG, path);
    for (const name of ['hierarchysecurityenabled', 'hierarchysecuritydepth'])
      assert.equal(Object.hasOwn(organization, name), false, `${path} ${name}`);
  }
});

// Live open24 star.017: an expanded organization is no value column, so an organization-owned row read whole beside it
// still names its organization in _organizationid_value.
test('a row read whole beside its expanded organization keeps _organizationid_value', async (t) => {
  const { get } = await start(t);
  const answer = await get('teams?$top=1&$expand=organizationid($select=name)');
  assert.equal(answer.status, 200);
  const [team] = answer.json.value;
  assert.equal(team._organizationid_value, ORG);
  assert.deepEqual(team.organizationid, { organizationid: ORG, name: 'Invented' });
});
