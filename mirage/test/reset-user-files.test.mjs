// @test-kind contract: a reset of a closed state keeps the files of the users it keeps, as the reset of a running runtime does (mirage/docs/state-storage.md, "Reset a state")
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSimulator, resetState } from '../api.mjs';
import { readStateFile } from '../lib/state-storage.mjs';
import { ownedClose } from '../testing/owned-fixture.mjs';
import { smallPortal } from '../../test/helpers/small-portal.mjs';
import { withTestSigningKey } from './support/simulator-signing-key.mjs';

const APP = '99999999-9999-4999-8999-999999999999';
const USER = 'e0000000-0000-4000-8000-000000000001';
const SECRET = 'X_RESET_USER_FILES_SECRET';
process.env[SECRET] = 'invented-loopback-secret';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
// Where the runtime keeps the contents: in its default storage, in a folder of its own, and in a further storage.
const STORAGES = {
  'the default storage': {},
  'a configured folder': { storage: { local: { kind: 'local-disk', root: 'files' } } },
  'a further storage': { storage: { second: { kind: 'local-disk' } }, routes: { dataverseFiles: 'second' } },
};

/** A closed state with a user whose picture was set through the Web API. */
async function pictured(t, providers = {}) {
  const portal = smallPortal(t);
  const stateFile = portal.file('data/state.json');
  const start = async () => {
    const app = await createSimulator(
      withTestSigningKey({
        sourceDir: portal.file('portal'),
        stateFile,
        providers,
        port: 0,
        watch: false,
        dataverse: {
          enabled: true,
          tls: false,
          tds: { enabled: false },
          applications: [
            {
              appId: APP,
              displayName: 'x_client',
              secretEnvironmentVariable: SECRET,
              roles: ['System Administrator'],
            },
          ],
        },
      }),
    );
    ownedClose(t, app);
    const { authority, origin } = app.dataverse;
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: APP,
      client_secret: process.env[SECRET],
      scope: `${origin}/.default`,
    });
    const token = await (await fetch(`${authority}/oauth2/v2.0/token`, { method: 'POST', body })).json();
    const call = (method, route, row) =>
      fetch(`${origin}/api/data/v9.2/${route}`, {
        method,
        headers: { authorization: `Bearer ${token.access_token}`, 'content-type': 'application/json' },
        body: row && JSON.stringify(row),
      });
    return { app, call };
  };
  const { app, call } = await start();
  const created = await call('POST', 'systemusers', { systemuserid: USER, fullname: 'x_Ann', domainname: 'x_ann' });
  assert.equal(created.status, 204, await created.text());
  const set = await call('PATCH', `systemusers(${USER})`, { entityimage: PNG });
  assert.equal(set.status, 204, await set.text());
  await app.close();
  const [entry] = Object.values((await readStateFile(stateFile)).dataverse.files);
  assert.ok(entry.key && entry.data == null, 'the contents are in the storage, not in the state');
  return { ...portal, stateFile, start };
}

async function assertPicture({ call }) {
  const answer = await call('GET', `systemusers(${USER})/entityimage/$value`);
  assert.equal(answer.status, 200);
  assert.ok((await answer.bytes()).length > 0);
  const row = await (await call('GET', `systemusers(${USER})?$select=entityimage`)).json();
  assert.ok(row.entityimage);
}

for (const [place, providers] of Object.entries(STORAGES))
  test(`the picture of a user in ${place} is there after a reset of the closed state`, async (t) => {
    const { stateFile, start } = await pictured(t, providers);
    const storageRoots = providers.storage?.local ? ['files'] : [];
    const planned = await resetState({ stateFile, storageRoots, dryRun: true });
    const done = await resetState({ stateFile, storageRoots });
    assert.deepEqual({ ...done, dryRun: true }, planned);
    // A second reset before the next start finds only the note.
    await resetState({ stateFile, storageRoots });
    const again = await start();
    await assertPicture(again);
    const [entry] = Object.values(again.app.store.state.dataverse.files);
    assert.ok(entry.key && entry.data == null, 'the contents are in the storage again');
    await again.app.close();
    await assertPicture(await start());
  });

test('a picture whose contents were missing before the reset keeps its entry, and the reset goes on', async (t) => {
  const { stateFile, file } = await pictured(t);
  await fs.rm(file('data/blobs/objects'), { recursive: true });
  const [before] = Object.values((await readStateFile(stateFile)).dataverse.files);
  await resetState({ stateFile });
  const note = JSON.parse(await fs.readFile(`${stateFile}.reset.json`, 'utf8'));
  assert.deepEqual(Object.values(note.dataverse.files), [before]);
});

test('a damaged storage index is refused before anything of the state goes', async (t) => {
  const { stateFile, file } = await pictured(t);
  const index = file('data/blobs/index.json');
  await fs.writeFile(index, '{"version":');
  const folder = path.dirname(stateFile);
  const files = (await fs.readdir(folder, { recursive: true })).toSorted();
  const state = await fs.readFile(stateFile);
  for (const dryRun of [true, false])
    await assert.rejects(resetState({ stateFile, dryRun }), (error) => {
      assert.equal(error.code, 'StateFileInvalid');
      assert.ok(error.message.includes(index), error.message);
      return true;
    });
  assert.deepEqual((await fs.readdir(folder, { recursive: true })).toSorted(), files);
  assert.deepEqual(await fs.readFile(stateFile), state);
  await fs.rm(index);
  await resetState({ stateFile });
});
