// @test-kind contract: the file operations of declarative rules (secondary uploadFile and deleteFile, mirage/docs/data-packs.md) over the native file store
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimulator } from '../api.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const CONTACT = 'c0c00000-0000-4000-8000-000000000001';
const STORED = 'c0c00000-0000-4000-8000-000000000003';
const self = { contoso_reportid: '$record.contoso_reportid' };

async function site(t, secondary, rule = {}) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'rule-files-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const files = {
    'website.yml': 'adx_websiteid: contoso-site\nadx_name: Contoso reports',
    'Editor.webrole.yml': 'adx_webroleid: editor-role\nadx_name: Editor',
    'Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    'Enabled.sitesetting.yml': 'adx_sitesettingid: s1\nadx_name: Webapi/contoso_report/enabled\nadx_value: "true"',
    'Fields.sitesetting.yml':
      'adx_sitesettingid: s2\nadx_name: Webapi/contoso_report/fields\nadx_value: "contoso_reportid,contoso_name,contoso_document"',
  };
  for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(dir, name), text);
  const app = await createSimulator({
    sourceDir: dir,
    stateFile: path.join(dir, 'state.json'),
    watch: false,
    port: 0,
    dataverse: { enabled: true, port: 0 },
    initial: {
      version: 1,
      mappings: {
        contoso_report: {
          entitySet: 'contoso_reports',
          idColumn: 'contoso_reportid',
          nameColumn: 'contoso_name',
          fields: {
            contoso_name: { dataverseType: 'nvarchar' },
            contoso_document: { dataverseType: 'file', MaxSizeInKB: 1 },
            contoso_document_name: { dataverseType: 'nvarchar' },
          },
        },
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
      },
      tables: {
        contoso_report: [{ contoso_reportid: STORED, contoso_name: 'Stored' }],
        contact: [{ contactid: CONTACT, fullname: 'Ada Contoso' }],
      },
      permissions: [
        {
          id: 'reports',
          entity: 'contoso_report',
          scope: 'global',
          operations: ['read', 'create', 'update', 'delete'],
          roles: ['Editor'],
        },
      ],
      plugins: [{ id: 'documents', entity: 'contoso_report', operations: ['create'], secondary, ...rule }],
      settings: { permissionMode: 'enforce' },
    },
  });
  ownedFixture(t).add(() => app.close());
  const call = (method, suffix, body) =>
    fetch(`${app.url}/_api/${suffix}`, {
      method,
      headers: {
        ...signInHeaders(app, CONTACT, { roles: ['Editor'] }),
        __RequestVerificationToken: app.csrf,
        'content-type': 'application/json',
      },
      body: body && JSON.stringify(body),
    });
  const create = (name) => call('POST', 'contoso_reports', { contoso_name: name });
  const report = (name) => app.store.tableRows('contoso_report').find((row) => row.contoso_name === name);
  const read = async (id) => {
    const response = await call('GET', `contoso_reports(${id})/contoso_document/$value`);
    return [response.status, await response.text()];
  };
  return { app, call, create, report, read };
}
const upload = (more) => ({
  entity: 'contoso_report',
  operation: 'uploadFile',
  column: 'contoso_document',
  match: self,
  fileName: { op: 'concat', args: ['$record.contoso_name', '.txt'] },
  ...more,
});

test('a rule writes generated content into a file column that the Web API downloads', async (t) => {
  const { create, report, read } = await site(t, [
    upload({ content: { op: 'concat', args: ['hello ', '$record.contoso_name'] }, contentType: 'text/plain' }),
    upload({
      match: { contoso_reportid: STORED },
      fileName: 'stored.bin',
      contentBase64: Buffer.from('bytes').toString('base64'),
    }),
  ]);
  const created = await create('Quarterly');
  assert.equal(created.status, 204, await created.text());
  const row = report('Quarterly');
  assert.equal(row.contoso_document_name, 'Quarterly.txt');
  assert.deepEqual(await read(row.contoso_reportid), [200, 'hello Quarterly']);
  assert.deepEqual(await read(STORED), [200, 'bytes']);
});

test('a rule clears a file column, and a refused upload rolls the write back', async (t) => {
  const { app, call, create, report, read } = await site(t, [
    upload({ match: { contoso_reportid: STORED }, content: 'old' }),
  ]);
  assert.equal((await create('First')).status, 204);
  assert.deepEqual(await read(STORED), [200, 'old']);
  await app.store.transact(() => {
    app.store.state.plugins[0].secondary = [
      { ...upload({ match: { contoso_reportid: STORED } }), operation: 'deleteFile', fileName: undefined },
    ];
  });
  assert.equal((await create('Second')).status, 204);
  assert.equal(report('Stored').contoso_document ?? null, null);
  await app.store.transact(() => {
    app.store.state.plugins[0].secondary = [upload({ content: 'x'.repeat(1025) })];
  });
  const refused = await create('Large');
  assert.ok(refused.status >= 400, 'larger than the column allows');
  assert.equal(report('Large'), undefined);
  assert.equal(Object.keys(app.store.state.dataverse?.files ?? {}).length, 0);
  assert.equal((await call('GET', `contoso_reports(${STORED})`)).status, 200);
});

test('a delayed rule uploads after the write has committed', async (t) => {
  const { app, create, report, read } = await site(t, [upload({ content: 'later' })], { after: { delayMs: 0 } });
  assert.equal((await create('Delayed')).status, 204);
  const deadline = Date.now() + 30_000;
  while (!report('Delayed').contoso_document && Date.now() < deadline) await app.settle();
  assert.deepEqual(await read(report('Delayed').contoso_reportid), [200, 'later']);
});

test('an incomplete file operation is refused when the rules load', async (t) => {
  for (const [action, message] of [
    [{ ...upload({ content: 'a' }), match: undefined }, /uploadFile requires match and column/],
    [{ ...upload({ content: 'a' }), column: undefined }, /uploadFile requires match and column/],
    [upload({}), /one of content and contentBase64/],
    [upload({ content: 'a', contentBase64: 'YQ==' }), /one of content and contentBase64/],
    [{ ...upload({ content: 'a' }), operation: 'downloadFile' }, /uploadFile\/deleteFile operation/],
  ])
    await assert.rejects(site(t, [action]), message);
});
