// @test-kind contract: what the platform extensions add to a table mapping stays when the Solutions are imported again
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createSimulator } from '../api.mjs';
import { zipOf } from '../lib/dataverse-solutions.mjs';
import { ownedFixture, makeTemporaryDirectory, removeFixtureDirectory } from '../testing/owned-fixture.mjs';

const APP = '22222222-2222-4222-8222-222222222229';
const SECRET = 'PAQVILO_MAPPING_FACTS_SECRET';
const PORTAL = {
  'portal/website.yml': 'adx_name: Contoso\nadx_websiteid: 11111111-1111-4111-8111-111111111111\n',
  'portal/web-pages/Home.webpage.yml':
    'adx_isroot: true\nadx_name: Home\nadx_partialurl: /\nadx_webpageid: 44444444-4444-4444-8444-444444444444\n',
};
const attribute = (name, type) =>
  `<attribute PhysicalName="${name}"><Type>${type}</Type><Name>${name.toLowerCase()}</Name><LogicalName>${name.toLowerCase()}</LogicalName></attribute>`;
const table = (name, attributes, rest = '') =>
  `<Entity><Name>${name}</Name><EntityInfo><entity Name="${name}"><attributes>${attributes}</attributes>${rest}</entity></EntityInfo></Entity>`;
const CODE_KEY =
  '<EntityKeys><EntityKey><Name>x_CodeKey</Name><LogicalName>x_codekey</LogicalName><EntityKeyAttributes><AttributeName>x_code</AttributeName></EntityKeyAttributes></EntityKey></EntityKeys>';
const item = ({ lookups = [], rest = '' } = {}) =>
  table(
    'x_Item',
    attribute('x_ItemId', 'primarykey') +
      attribute('x_Name', 'nvarchar') +
      attribute('x_Code', 'nvarchar') +
      lookups.map((name) => attribute(name, 'lookup')).join(''),
    `<EntitySetName>x_items</EntitySetName>${rest}`,
  );
const relationships = (tables) =>
  `<EntityRelationships>${tables
    .map(
      (name) =>
        `<EntityRelationship Name="x_${name}_item"><EntityRelationshipType>OneToMany</EntityRelationshipType><ReferencingEntityName>x_Item</ReferencingEntityName><ReferencedEntityName>${name}</ReferencedEntityName><ReferencingAttributeName>x_${name}</ReferencingAttributeName></EntityRelationship>`,
    )
    .join('')}</EntityRelationships>`;
const SOLUTION = {
  'solution/Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  'solution/environmentvariabledefinitions/x_url/environmentvariabledefinition.xml':
    '<environmentvariabledefinition schemaname="x_url"><isrequired>0</isrequired><type>100000000</type></environmentvariabledefinition>',
  // Document management: the import adds x_Item_SharePointDocuments to the platform table sharepointdocument.
  'solution/Entities/x_Item/Entity.xml': item({
    rest: '<IsDocumentManagementEnabled>1</IsDocumentManagementEnabled>',
  }),
};

async function project(t, files = {}) {
  const owner = ownedFixture(t);
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mapping-facts-'));
  owner.remove(() => removeFixtureDirectory(root));
  process.env[SECRET] = 'local-test-secret';
  const write = async (entries) => {
    for (const [name, text] of Object.entries(entries)) {
      await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await fs.writeFile(path.join(root, name), text);
    }
  };
  await write({ ...PORTAL, ...SOLUTION, ...files });
  const stateFile = path.join(root, 'state', 'state.json');
  const start = async ({ standalone = false, ...options } = {}) => {
    const sim = await createSimulator({
      ...(standalone ? { runtime: { kind: 'dataverse-api' } } : { sourceDir: path.join(root, 'portal') }),
      solutionRoots: [path.join(root, 'solution')],
      projectRoot: root,
      stateFile,
      port: 0,
      watch: false,
      dataverse: {
        enabled: true,
        port: 0,
        applications: [
          { appId: APP, displayName: 'A', secretEnvironmentVariable: SECRET, roles: ['System Administrator'] },
        ],
      },
      ...options,
    });
    owner.add(() => sim.close());
    return sim;
  };
  return { root, stateFile, write, start };
}

const mappingsOf = (sim) => JSON.parse(JSON.stringify(sim.store.state.mappings));
async function admin(sim, method, route, body) {
  const response = await fetch(`${sim.url}/_sim/api${route}`, {
    method,
    headers: { 'x-sim-csrf': sim.csrf, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text);
}
const setUrl = (sim, value) => admin(sim, 'PATCH', '/environment/variables', { values: { x_url: value } });
async function organization(sim, method, route, body) {
  const { origin, authority } = sim.dataverse;
  const token = await fetch(`${authority}/oauth2/v2.0/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: APP,
      client_secret: process.env[SECRET],
      scope: `${origin}/.default`,
    }),
  }).then((response) => response.json());
  const response = await fetch(`${origin}/api/data/v9.2/${route}`, {
    method,
    headers: { authorization: `Bearer ${token.access_token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : null };
}
const documentTable = async (sim) => {
  const definition = "EntityDefinitions(LogicalName='sharepointdocument')";
  const { json } = await organization(sim, 'GET', `${definition}?$select=PrimaryNameAttribute`);
  const columns = await organization(sim, 'GET', `${definition}/Attributes?$select=LogicalName`);
  return [json.PrimaryNameAttribute, columns.json.value.length];
};
const DOCUMENT_TABLE = ['fullname', 68];
// A dry run refuses a real schema change, and the table stays as it was.
async function assertSchemaRefused(sim) {
  const created = await organization(sim, 'POST', "EntityDefinitions(LogicalName='x_item')/Attributes", {
    '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata',
    SchemaName: 'new_Later',
    MaxLength: 20,
    RequiredLevel: { Value: 'None' },
    DisplayName: { LocalizedLabels: [{ Label: 'Later', LanguageCode: 1033 }] },
  });
  assert.equal(created.status, 403, JSON.stringify(created.json));
  assert.match(created.json.error.message, /Schema changes require deep simulation/);
  assert.equal(sim.store.state.mappings.x_item.fields?.new_later, undefined);
}

// Every table that the organization and its extensions seed, once named by a relationship of the Solution only and once
// defined by the Solution with some of its columns: a new extension that seeds a mapping is covered without a change here.
async function everyPlatformTable(t, defined) {
  const site = await project(t);
  const plain = await site.start({ stateFile: undefined });
  const columns = Object.fromEntries(
    Object.entries(mappingsOf(plain)).map(([name, mapping]) => [name, Object.keys(mapping.fields ?? {})]),
  );
  await plain.close();
  // The site's own tables are projected from the export, not seeded.
  const names = Object.keys(columns).filter((name) => name !== 'x_item' && !name.startsWith('adx_'));
  assert.ok(names.includes('sharepointdocument') && names.includes('asyncoperation') && names.includes('entity'));
  if (defined)
    await site.write(
      Object.fromEntries(
        names.map((name) => [
          `solution/Entities/${name}/Entity.xml`,
          table(name, ['x_extra', ...columns[name].slice(-3)].map((column) => attribute(column, 'nvarchar')).join('')),
        ]),
      ),
    );
  else
    await site.write({
      'solution/Other/Relationships.xml': relationships(names),
      'solution/Entities/x_Item/Entity.xml': item({
        lookups: names.map((name) => `x_${name}`),
        rest: '<IsDocumentManagementEnabled>1</IsDocumentManagementEnabled>',
      }),
    });
  return site;
}

for (const defined of [false, true])
  test(`every way to import the Solutions again keeps the platform tables they ${defined ? 'define' : 'name in a relationship'}`, async (t) => {
    const site = await everyPlatformTable(t, defined);
    let sim = await site.start();
    const started = mappingsOf(sim);
    const steps = {
      reload: () => admin(sim, 'POST', '/reload'),
      variables: () => setUrl(sim, 'https://contoso.example/one'),
      preset: () => sim.applyPreset('empty-local'),
      import: async () => admin(sim, 'POST', '/state/import', await admin(sim, 'GET', '/state/export')),
      'import without mappings': async () => {
        const { mappings: _mappings, ...state } = await admin(sim, 'GET', '/state/export');
        await admin(sim, 'POST', '/state/import', state);
      },
      reset: () => admin(sim, 'POST', '/reset'),
      restart: async () => {
        await sim.close();
        sim = await site.start();
      },
    };
    for (const [name, run] of Object.entries(steps)) {
      await run();
      assert.deepEqual(mappingsOf(sim), started, name);
    }
    await sim.close();

    const alone = await site.start({ standalone: true, stateFile: undefined });
    const seeded = mappingsOf(alone);
    await alone.reload();
    assert.deepEqual(mappingsOf(alone), seeded, 'standalone reload');
  });

test('a second site of the organization keeps the document table at its start, its reload and a changed variable', async (t) => {
  const site = await project(t, {
    'second/website.yml': 'adx_name: Contoso Partners\nadx_websiteid: 11111111-1111-4111-8111-111111111112\n',
    'second/web-pages/Home.webpage.yml':
      'adx_isroot: true\nadx_name: Home\nadx_partialurl: /\nadx_webpageid: 44444444-4444-4444-8444-444444444445\n',
  });
  const sim = await site.start({
    simulation: { level: 'dry-run' },
    additionalPortals: [{ sourceDir: path.join(site.root, 'second'), port: 0 }],
  });
  const [second] = sim.additionalPortals;
  assert.deepEqual(await documentTable(sim), DOCUMENT_TABLE);
  const started = mappingsOf(sim);
  for (const portal of [second, sim]) {
    await admin(portal, 'POST', '/reload');
    assert.deepEqual(mappingsOf(sim), started, 'reload');
    await setUrl(portal, `https://contoso.example/${portal === sim}`);
    assert.deepEqual(mappingsOf(sim), started, 'variables');
  }
  await assertSchemaRefused(sim);
});

test('a dry run starts a companion with environment variables and still refuses a schema change', async (t) => {
  const site = await project(t, {
    'worker.mjs':
      "import http from 'node:http';\nhttp.createServer((q, r) => r.end('ok')).listen(process.env.PORT, '127.0.0.1');\n",
  });
  const sim = await site.start({
    simulation: { level: 'dry-run' },
    startupProfile: {
      companionServices: [
        {
          name: 'worker',
          command: ['node', 'worker.mjs'],
          cwd: '.',
          port: 0,
          environmentVariables: { x_url: '${origin}/api' },
        },
      ],
    },
  });
  assert.deepEqual(await documentTable(sim), DOCUMENT_TABLE);
  await assertSchemaRefused(sim);
  await admin(sim, 'POST', '/reload');
  assert.deepEqual(await documentTable(sim), DOCUMENT_TABLE);
  await assertSchemaRefused(sim);
});

for (const standalone of [false, true]) {
  const host = standalone ? 'standalone' : 'portal';

  test(`${host}: a changed Solution file that the watcher reports keeps the document table`, async (t) => {
    const site = await project(t);
    const sim = await site.start({ standalone, watch: true });
    assert.deepEqual(await documentTable(sim), DOCUMENT_TABLE);
    await site.write({
      'solution/Entities/x_Item/Entity.xml': item({
        lookups: ['x_added'],
        rest: '<IsDocumentManagementEnabled>1</IsDocumentManagementEnabled>',
      }),
    });
    const added = () => sim.store.state.mappings.x_item.fieldMetadata?.x_added;
    for (let attempt = 0; !added() && attempt < 400; attempt++) await new Promise((done) => setTimeout(done, 25));
    assert.ok(added(), 'the edit was reloaded');
    assert.deepEqual(await documentTable(sim), DOCUMENT_TABLE);
  });

  test(`${host}: a dry run accepts a changed environment variable and still refuses a schema change`, async (t) => {
    const site = await project(t);
    const sim = await site.start({ standalone, simulation: { level: 'dry-run' } });
    await setUrl(sim, 'https://contoso.example/two');
    assert.deepEqual(await documentTable(sim), DOCUMENT_TABLE);
    await assertSchemaRefused(sim);
    if (standalone) return;
    await sim.applyPreset('empty-local');
    assert.deepEqual(await documentTable(sim), DOCUMENT_TABLE);
    await assertSchemaRefused(sim);
  });

  test(`${host}: a reload of unchanged sources does not write the state`, async (t) => {
    const site = await project(t);
    const sim = await site.start({ standalone });
    const written = async () => (await fs.stat(site.stateFile, { bigint: true })).mtimeNs;
    const before = await written();
    await sim.reload();
    assert.equal(await written(), before);
    // A changed source is saved.
    await site.write({
      'solution/Entities/x_Item/Entity.xml': item({ rest: CODE_KEY }),
    });
    await sim.reload();
    assert.notEqual(await written(), before);
  });

  test(`${host}: a table that the Solutions no longer define is the platform's again`, async (t) => {
    const site = await project(t, { 'solution/Other/Relationships.xml': relationships([]) });
    // systemuserroles, queuemembership and lead are seeded outside the standard tables.
    const names = ['annotation', 'sharepointdocument', 'systemuserroles', 'queuemembership', 'lead'];
    const only = (sim) => Object.fromEntries(names.map((name) => [name, mappingsOf(sim)[name]]));
    const without = {
      'solution/Other/Relationships.xml': relationships([]),
      'solution/Entities/x_Item/Entity.xml': item(),
    };
    const named = {
      'solution/Other/Relationships.xml': relationships(names),
      'solution/Entities/x_Item/Entity.xml': item({ lookups: names.map((name) => `x_${name}`) }),
    };
    await site.write(without);
    let sim = await site.start({ standalone });
    const platform = only(sim);
    await site.write(named);
    await sim.reload();
    assert.ok(sim.store.state.mappings.annotation.relationships.x_annotation_item);
    await site.write(without);
    await sim.reload();
    assert.deepEqual(only(sim), platform, 'reload');
    await site.write(named);
    await sim.reload();
    await sim.close();
    await site.write(without);
    sim = await site.start({ standalone });
    assert.deepEqual(only(sim), platform, 'restart');
  });

  test(`${host}: a reload keeps a failed alternate key`, async (t) => {
    const site = await project(t);
    const sim = await site.start({ standalone });
    for (const x_code of ['A', 'A']) assert.equal((await organization(sim, 'POST', 'x_items', { x_code })).status, 204);
    const status = () => sim.store.state.mappings.x_item.alternateKeys.map((key) => key.indexStatus);
    await site.write({ 'solution/Entities/x_Item/Entity.xml': item({ rest: CODE_KEY }) });
    await sim.reload();
    assert.deepEqual(status(), ['Failed'], 'a key the reload adds is checked as at a start');
    await sim.reload();
    assert.deepEqual(status(), ['Failed']);
  });

  test(`${host}: a reload and a restart keep a table managed that a managed solution holds`, async (t) => {
    // An imported component needs a publisher prefix of two characters.
    const part = table('fx_Part', attribute('fx_PartId', 'primarykey') + attribute('fx_Name', 'nvarchar'));
    const site = await project(t, { 'solution/Entities/fx_Part/Entity.xml': part });
    let sim = await site.start({ standalone });
    const managed = async () =>
      (await organization(sim, 'GET', "EntityDefinitions(LogicalName='fx_part')?$select=IsManaged")).json.IsManaged;
    assert.equal(await managed(), false);
    const archive = zipOf([
      {
        name: 'solution.xml',
        data: Buffer.from(
          '<ImportExportXml><SolutionManifest><UniqueName>ContosoParts</UniqueName><Version>1.0.0.0</Version><Managed>1</Managed><Publisher><UniqueName>contoso</UniqueName><CustomizationPrefix>fx</CustomizationPrefix></Publisher></SolutionManifest></ImportExportXml>',
        ),
      },
      {
        name: 'customizations.xml',
        data: Buffer.from(`<ImportExportXml><Entities>${part}</Entities></ImportExportXml>`),
      },
      { name: '[Content_Types].xml', data: Buffer.from('<Types />') },
    ]);
    const imported = await organization(sim, 'POST', 'ImportSolution', {
      OverwriteUnmanagedCustomizations: false,
      PublishWorkflows: false,
      CustomizationFile: archive.toString('base64'),
      ImportJobId: randomUUID(),
    });
    assert.equal(imported.status, 204, JSON.stringify(imported.json));
    assert.equal(await managed(), true);
    await sim.reload();
    assert.equal(await managed(), true, 'reload');
    await sim.close();
    sim = await site.start({ standalone });
    assert.equal(await managed(), true, 'restart');
  });
}
