// @test-kind contract: a Solution source with a manifest is listed as solution, publisher and solutioncomponent rows, shaped as ImportSolution records them, so solution-centric clients (Power Platform ToolBox tools) see the loaded organization's solutions.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const MANIFEST = `<ImportExportXml><SolutionManifest><UniqueName>InventedTools</UniqueName>
<LocalizedNames><LocalizedName description="Invented tools" languagecode="1033" /></LocalizedNames>
<Version>2.1.0.0</Version><Managed>0</Managed>
<Publisher><UniqueName>InventedPublisher</UniqueName>
<LocalizedNames><LocalizedName description="Invented publisher" languagecode="1033" /></LocalizedNames>
<CustomizationPrefix>x</CustomizationPrefix><CustomizationOptionValuePrefix>12345</CustomizationOptionValuePrefix></Publisher>
<RootComponents><RootComponent type="1" schemaName="x_item" behavior="0" /><RootComponent type="1" schemaName="x_missing" behavior="0" /></RootComponents>
</SolutionManifest></ImportExportXml>`;
const ENTITY =
  '<Entity><Name>x_item</Name><EntityInfo><entity Name="x_item"><EntitySetName>x_items</EntitySetName><PrimaryIdAttribute>x_itemid</PrimaryIdAttribute><PrimaryNameAttribute>x_name</PrimaryNameAttribute><attributes><attribute PhysicalName="x_itemid"><Name>x_itemid</Name><Type>primarykey</Type></attribute><attribute PhysicalName="x_name"><Name>x_name</Name><Type>nvarchar</Type></attribute></attributes></entity></EntityInfo></Entity>';

async function sources(t, files) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-source-solutions-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const roots = [];
  for (const [folder, entries] of Object.entries(files)) {
    roots.push(path.join(root, folder));
    for (const [relative, content] of Object.entries(entries)) {
      const file = path.join(root, folder, relative);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, content);
    }
  }
  return { root, roots };
}

async function start(t, { root, roots }) {
  const sim = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    solutionRoots: roots,
    stateFile: path.join(root, 'must-not-be-written.json'),
    projectRoot: root,
    watch: false,
    simulation: { level: 'dry-run' },
    dataverse: { enabled: true, tls: false, tds: { enabled: false } },
  });
  ownedFixture(t).add(() => sim.close());
  const status = await (await fetch(`${sim.url}/_sim/api/status`)).json();
  const registered = await (
    await fetch(`${sim.url}/_sim/api/dataverse/applications`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': status.csrf },
      body: JSON.stringify({ displayName: 'Invented client', roles: ['System Administrator'] }),
    })
  ).json();
  const { origin, tenantId } = status.dataverse;
  const token = (
    await (
      await fetch(`${origin}/${tenantId}/oauth2/v2.0/token`, {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: registered.appId,
          client_secret: registered.secret,
          scope: `${origin}/.default`,
        }),
      })
    ).json()
  ).access_token;
  const get = async (query) => {
    const response = await fetch(`${origin}/api/data/v9.2/${query}`, { headers: { authorization: `Bearer ${token}` } });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return JSON.parse(text);
  };
  return { sim, get };
}

test('a Solution source is listed with its publisher and root tables, under stable ids', async (t) => {
  const files = { solution: { 'Other/Solution.xml': MANIFEST, 'Entities/x_item/Entity.xml': ENTITY } };
  const fixture = await sources(t, files);
  const { sim, get } = await start(t, fixture);

  const listed = await get(
    "solutions?$select=uniquename,friendlyname,version,ismanaged,isvisible&$filter=isvisible eq true and uniquename eq 'InventedTools'&$expand=publisherid($select=uniquename,friendlyname,customizationprefix,customizationoptionvalueprefix)",
  );
  assert.equal(listed.value.length, 1);
  const [solution] = listed.value;
  assert.deepEqual(
    {
      friendlyname: solution.friendlyname,
      version: solution.version,
      ismanaged: solution.ismanaged,
      isvisible: solution.isvisible,
    },
    { friendlyname: 'Invented tools', version: '2.1.0.0', ismanaged: false, isvisible: true },
  );
  assert.deepEqual(
    {
      uniquename: solution.publisherid.uniquename,
      friendlyname: solution.publisherid.friendlyname,
      customizationprefix: solution.publisherid.customizationprefix,
      customizationoptionvalueprefix: solution.publisherid.customizationoptionvalueprefix,
    },
    {
      uniquename: 'InventedPublisher',
      friendlyname: 'Invented publisher',
      customizationprefix: 'x',
      customizationoptionvalueprefix: 12345,
    },
  );

  // The root table is a component whose objectid is the table's MetadataId; a root component the source lacks is not.
  const components = await get(
    `solutioncomponents?$select=objectid,componenttype&$filter=_solutionid_value eq ${solution.solutionid}`,
  );
  const table = await get("EntityDefinitions(LogicalName='x_item')?$select=MetadataId");
  assert.deepEqual(
    components.value.map((row) => [row.componenttype, row.objectid]),
    [[1, table.MetadataId]],
  );

  // A second runtime over the same sources lists the same rows.
  await sim.close();
  const again = await start(t, fixture);
  const relisted = await again.get("solutions?$select=solutionid&$filter=uniquename eq 'InventedTools'");
  assert.equal(relisted.value[0].solutionid, solution.solutionid);
  const publishers = await again.get("publishers?$select=publisherid&$filter=uniquename eq 'InventedPublisher'");
  assert.equal(publishers.value.length, 1);
});

test('a folder without a Solution manifest adds no solution row', async (t) => {
  const fixture = await sources(t, { loose: { 'Entities/x_item/Entity.xml': ENTITY } });
  const { get } = await start(t, fixture);
  const listed = await get('solutions?$select=uniquename&$filter=isvisible eq true');
  assert.deepEqual(listed.value, []);
});
