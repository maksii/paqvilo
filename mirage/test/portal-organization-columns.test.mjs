// @test-kind contract: a Power Pages runtime stores the columns of every Solution table for its organization (mirage/docs/dataverse-api.md), whether or not a site setting enables the portal Web API of the table. The Solution, portal and rows are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { assemblyXml, packSiteSimulator, pluginId, stepXml } from './plugin-fixture.mjs';
import { tokenFor } from './support/dataverse-fixtures.mjs';
import { writeGeneratedSolution } from './support/generated-solution.mjs';
import { inventedSecret } from './support/signed-in-dataverse.mjs';

const APP = '60000000-0000-4000-8000-000000000001',
  SECRET = 'MIRAGE_PORTAL_ORGANIZATION_COLUMNS_SECRET',
  ROW = '44444444-4444-4444-8444-444444444601';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const attribute = ([name, type, extra = '']) =>
  `<attribute PhysicalName="${name}"><Type>${type}</Type><Name>${name}</Name><LogicalName>${name}</LogicalName>${extra}</attribute>`;
const option = (value, label) =>
  `<option value="${value}"><labels><label description="${label}" languagecode="1033" /></labels></option>`;
const columns = [
  ['contoso_internalid', 'primarykey'],
  ['contoso_name', 'nvarchar', '<MaxLength>20</MaxLength>'],
  ['contoso_blob', 'file', '<MaxValue>1024</MaxValue>'],
  ['contoso_photo', 'image', '<MaxValue>10240</MaxValue>'],
  [
    'contoso_kind',
    'picklist',
    `<optionset Name="contoso_kind"><OptionSetType>picklist</OptionSetType><options>${option(1, 'Small')}${option(2, 'Large')}</options></optionset>`,
  ],
];
const entityXml = (list) =>
  `<Entity><Name>contoso_internal</Name><EntityInfo><entity Name="contoso_internal"><EntitySetName>contoso_internals</EntitySetName><PrimaryIdAttribute>contoso_internalid</PrimaryIdAttribute><PrimaryNameAttribute>contoso_name</PrimaryNameAttribute><OwnershipTypeMask>UserOwned</OwnershipTypeMask><attributes>${list.map(attribute).join('')}</attributes></entity></EntityInfo></Entity>`;
const ENTITY = 'solution/Entities/contoso_Internal/Entity.xml';

async function folder(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'portal-organization-columns-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}
/**
 * A portal without Web API settings over the invented Solution. handler runs after an account is created. `restarts`
 * keeps the state in dir/state.json, for the test that starts the portal again over it.
 */
async function site(t, dir, { handler, enabled = true, restarts = false } = {}) {
  inventedSecret(t, SECRET);
  const hook = `paqvilo.test.portal-organization-columns.${path.basename(dir)}`;
  globalThis[Symbol.for(hook)] = handler ?? (() => {});
  t.after(() => delete globalThis[Symbol.for(hook)]);
  const files = {
    'portal/website.yml': 'adx_websiteid: contoso-site\nadx_name: Contoso',
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>ContosoInternal</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    [ENTITY]: entityXml(columns),
    'solution/PluginAssemblies/Invented.WidgetRules/Invented.WidgetRules.xml': assemblyXml,
    [`solution/SdkMessageProcessingSteps/${pluginId(3)}.xml`]: stepXml(3, { entity: 'account', stage: 40 }),
    'pack.mjs': `export default { id: 'contoso-internal', name: 'Contoso', description: 'Invented', matches: () => true,
      presets: () => ({}), pluginSteps: { '${pluginId(3)}': (context) => globalThis[Symbol.for('${hook}')](context) } };\n`,
  };
  const app = await packSiteSimulator(dir, files, 'contoso-internal', {
    port: 0,
    dataverse: enabled
      ? {
          enabled,
          port: 0,
          applications: [
            { appId: APP, displayName: 'Client', secretEnvironmentVariable: SECRET, roles: ['System Administrator'] },
          ],
        }
      : { enabled },
    ...(restarts ? { stateFile: path.join(dir, 'state.json') } : {}),
  });
  ownedFixture(t).add(() => app.close());
  const authorization = enabled ? `Bearer ${await tokenFor(app.dataverse, APP, SECRET)}` : null;
  const send = async (method, suffix, body, headers = {}) => {
    const json = body !== undefined && !Buffer.isBuffer(body);
    const response = await fetch(`${app.dataverse.origin}/api/data/v9.2/${suffix}`, {
      method,
      headers: { authorization, ...(json ? { 'content-type': 'application/json' } : {}), ...headers },
      body: json ? JSON.stringify(body) : body,
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    return { status: response.status, bytes, text: bytes.toString() };
  };
  const upload = (column, bytes, name) =>
    send('PATCH', `contoso_internals(${ROW})/${column}`, bytes, {
      'content-type': 'application/octet-stream',
      'x-ms-file-name': name,
    });
  return { app, send, upload };
}
const create = async (send, values = {}) => {
  const answer = await send('POST', 'contoso_internals', { contoso_internalid: ROW, contoso_name: 'One', ...values });
  assert.equal(answer.status, 204, answer.text);
};

test('the Organization Web API stores files, images and choices of a table that the portal does not serve', async (t) => {
  const { app, send, upload } = await site(t, await folder(t));
  await create(send, { contoso_kind: 2 });
  assert.equal((await upload('contoso_blob', Buffer.from('hello'), 'ok.txt')).status, 204);
  const file = await send('GET', `contoso_internals(${ROW})/contoso_blob/$value`);
  assert.deepEqual([file.status, file.text], [200, 'hello']);
  assert.equal((await upload('contoso_photo', PNG, 'photo.png')).status, 204);
  assert.equal((await send('GET', `contoso_internals(${ROW})/contoso_photo/$value`)).status, 200);

  // The export's sizes and choices count as well.
  const large = await upload('contoso_blob', Buffer.alloc(1024 * 1024 + 1), 'large.bin');
  assert.equal(large.status, 400, large.text);
  const update = (values) => send('PATCH', `contoso_internals(${ROW})`, values);
  assert.equal((await update({ contoso_name: 'x'.repeat(21) })).status, 400);
  const annotated = await send('GET', `contoso_internals(${ROW})?$select=contoso_kind`, undefined, {
    prefer: 'odata.include-annotations="*"',
  });
  assert.equal(JSON.parse(annotated.text)['contoso_kind@OData.Community.Display.V1.FormattedValue'], 'Large');

  const portal = await fetch(`${app.url}/_api/contoso_internals`, { headers: { accept: 'application/json' } });
  assert.equal(portal.status, 404);
  assert.equal((await portal.json()).error.code, '9004010C', 'the portal Web API of the table stays off');
});

for (const enabled of [true, false])
  test(`a plug-in handler uploads to such a table with the Organization Web API ${enabled ? 'on' : 'off'}`, async (t) => {
    let read;
    const { app } = await site(t, await folder(t), {
      enabled,
      handler({ organizationService }) {
        const service = organizationService(null);
        const id = service.create('contoso_internal', { contoso_name: 'From a plug-in' });
        service.uploadFile('contoso_internal', id, 'contoso_blob', 'ok.txt', Buffer.from('hello'));
        read = service.downloadFile('contoso_internal', id, 'contoso_blob');
      },
    });
    const response = await fetch(`${app.url}/_sim/api/records/account`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
      body: JSON.stringify({ name: 'Contoso' }),
    });
    assert.ok(response.ok, await response.text());
    assert.equal(Buffer.from(read.bytes).toString(), 'hello');
  });

test('a reload and a restart follow the columns of the Solution', async (t) => {
  const dir = await folder(t);
  const { app, send, upload } = await site(t, dir, { restarts: true });
  await create(send);
  assert.equal((await upload('contoso_scan', Buffer.from('x'), 'scan.txt')).status, 400);
  await fs.writeFile(
    path.join(dir, ENTITY),
    entityXml([...columns, ['contoso_scan', 'file', '<MaxValue>1</MaxValue>']]),
  );
  const reloaded = await fetch(`${app.url}/_sim/api/reload`, { method: 'POST', headers: { 'x-sim-csrf': app.csrf } });
  assert.equal(reloaded.status, 200, await reloaded.text());
  assert.equal((await upload('contoso_scan', Buffer.from('x'), 'scan.txt')).status, 204);
  assert.equal((await upload('contoso_scan', Buffer.alloc(1025), 'scan.txt')).status, 400);
  await app.close();

  // The next start reads the export without the column again; the stored columns follow it.
  const again = await site(t, dir, { restarts: true });
  const fields = again.app.store.state.mappings.contoso_internal.fieldMetadata;
  assert.deepEqual(Object.keys(fields).sort(), columns.map(([name]) => name).sort());
  assert.equal((await again.send('GET', `contoso_internals(${ROW})?$select=contoso_name`)).status, 200);
});

test('each table of a large Solution has its own columns, and no other table has any', async (t) => {
  const dir = await folder(t);
  await writeGeneratedSolution(path.join(dir, 'solution'), { tables: 150, columns: 20 });
  const { app } = await site(t, dir);
  const mappings = () => app.store.state.mappings;
  // The generated Solution also names the workflow table, as the target of a lookup.
  const expected = [...Array.from({ length: 150 }, (_, n) => `x_item${n}`), 'contoso_internal', 'workflow'].sort();
  const described = Object.keys(mappings()).filter((name) => mappings()[name].fieldMetadata);
  assert.deepEqual(described.sort(), expected);
  assert.ok(Object.keys(mappings()).length > expected.length, 'standard tables have none');
  const counts = expected.map((name) => Object.keys(mappings()[name].fieldMetadata).length);
  assert.equal(
    counts.reduce((sum, count) => sum + count, 0),
    150 * 22 + 1 + columns.length + counts.at(expected.indexOf('workflow')),
  );
});
