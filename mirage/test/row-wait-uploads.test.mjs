// @test-kind contract: a portal upload that waits for a row which another request holds does what the same upload does without the wait
import test from 'node:test';
import assert from 'node:assert/strict';
import { signInHeaders } from '../testing/session.mjs';
import { simulatorFixture } from './fixtures/source-site.mjs';
import { heldRow, waiters } from './support/held-row.mjs';

const id = (n) => '00600000-0000-4000-8000-' + String(n).padStart(12, '0');
const [DOCUMENT, VISITOR, MEMBER] = [1, 2, 3].map(id);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const COLUMNS = {
  x_file: { fileName: 'a.txt', bytes: (text) => Buffer.from(text), read: '/x_file/$value' },
  x_photo: {
    fileName: 'a.png',
    bytes: (text) => Buffer.concat([PNG_SIGNATURE, Buffer.from(text)]),
    read: '/x_photo/$value?size=full',
  },
};

/** A portal with one document; `call` sends a request of its signed-in visitor to that row. */
async function documentSite(t) {
  const setting = (name, value) => `- adx_name: Webapi/x_document/${name}\n  adx_value: "${value}"`;
  const app = await simulatorFixture(t, {
    prefix: 'paqvilo-row-wait-uploads-',
    port: 0,
    watch: false,
    files: {
      'website.yml': `adx_websiteid: ${id(9)}\nadx_name: Contoso`,
      'webrole.yml': `- adx_webroleid: ${MEMBER}\n  adx_name: Member`,
      'home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
      'sitesetting.yml': [setting('enabled', 'true'), setting('fields', 'x_name,x_file,x_photo')].join('\n'),
    },
    initial: {
      version: 1,
      mappings: {
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
        x_document: {
          entitySet: 'x_documents',
          idColumn: 'x_documentid',
          nameColumn: 'x_name',
          fields: {
            x_name: { dataverseType: 'nvarchar' },
            x_file: { dataverseType: 'file' },
            x_photo: { dataverseType: 'image', canStoreFullImage: true },
          },
        },
      },
      tables: {
        contact: [{ contactid: VISITOR, fullname: 'Visitor', statecode: 0 }],
        x_document: [{ x_documentid: DOCUMENT, x_name: 'First' }],
      },
      permissions: [
        { id: 'document', entity: 'x_document', scope: 'global', roles: ['Member'], operations: ['read', 'update'] },
      ],
      settings: { permissionMode: 'enforce' },
      simulator: { permissionSource: 'configured', contactRoles: [{ contactId: VISITOR, roleId: MEMBER }] },
    },
  });
  const session = { ...signInHeaders(app, VISITOR), __RequestVerificationToken: app.portalToken };
  const call = async (method, route, body, headers = {}) => {
    const init = { method, body, headers: { ...session, ...headers } };
    const answer = await fetch(`${app.url}/_api/x_documents(${DOCUMENT})${route}`, init);
    return { status: answer.status, bytes: Buffer.from(await answer.arrayBuffer()) };
  };
  return { app, call };
}

for (const [column, { fileName, bytes, read }] of Object.entries(COLUMNS))
  for (const method of ['PUT', 'PATCH'])
    test(`${method} of the bytes of ${column} stores them after a wait for the row`, async (t) => {
      const { app, call } = await documentSite(t);
      const upload = (text) =>
        call(method, `/${column}`, bytes(text), {
          'content-type': 'application/octet-stream',
          'x-ms-file-name': fileName,
        });
      const free = await upload('without a wait');
      assert.equal(free.status, 204, free.bytes.toString());
      const { run, release } = await heldRow(app.store, () =>
        app.store.updateRecordAsync('x_document', DOCUMENT, { x_name: 'Held' }, { admin: true }),
      );
      const waits = waiters(t, app.store).then(() => 'waits');
      const sent = upload('after a wait');
      assert.equal(await Promise.race([waits, sent.then(({ status }) => status)]), 'waits');
      release();
      await run;
      const answer = await sent;
      assert.equal(answer.status, free.status, answer.bytes.toString());
      assert.deepEqual((await call('GET', read)).bytes, bytes('after a wait'));
      assert.equal(JSON.parse((await call('GET', '?$select=x_name')).bytes).x_name, 'Held');
    });
