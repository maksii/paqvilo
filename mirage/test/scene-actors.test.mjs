// @test-kind contract+security: concurrent pack actors use separate local portal sessions and retain only their permitted writes across a restart.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createSimulator } from '../api.mjs';
import { ownedClose } from '../testing/owned-fixture.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { sourceFixture } from './fixtures/source-site.mjs';

const id = (n) => `45000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const visitors = Array.from({ length: 10 }, (_, i) => id(i + 1));
const editor = id(11);
const roleId = id(20);
const tasks = '/_api/x_tasks';
const listing = tasks + '?$select=x_taskid,x_name';
const task = (key) => `${tasks}(${key})`;

async function site(t, run, options = {}) {
  const { root, sourceDir } = await sourceFixture(t, {
    prefix: 'scene-actors-',
    subdirectory: 'portal',
    files: {
      'website.yml': `adx_websiteid: ${id(21)}\nadx_name: Invented`,
      'webrole.yml': `- adx_webroleid: ${roleId}\n  adx_name: Member`,
      'sitesetting.yml':
        '- adx_name: Webapi/x_task/enabled\n  adx_value: true\n- adx_name: Webapi/x_task/fields\n  adx_value: x_taskid,x_name,x_contact',
    },
  });
  const contacts = [...visitors, editor];
  const initial = {
    version: 1,
    settings: { permissionMode: 'enforce', associationPermissions: 'enforce' },
    simulator: { permissionSource: 'configured', contactRoles: contacts.map((contactId) => ({ contactId, roleId })) },
    mappings: {
      contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
      x_task: {
        entitySet: 'x_tasks',
        idColumn: 'x_taskid',
        nameColumn: 'x_name',
        fields: { x_name: { dataverseType: 'nvarchar' }, x_contact: { dataverseType: 'lookup', targets: ['contact'] } },
        relationships: { x_contact: { entity: 'contact', from: 'x_contact', to: 'contactid', many: false } },
      },
    },
    tables: {
      contact: contacts.map((contactid, i) => ({ contactid, fullname: `Visitor ${i}`, statecode: 0 })),
      x_task: [{ x_taskid: id(22), x_name: 'Draft', x_contact: { id: editor, logical_name: 'contact' } }],
    },
    permissions: [
      { id: 'self', entity: 'contact', scope: 'self', roles: ['Member'], operations: ['read', 'append', 'appendTo'] },
      {
        id: 'own',
        entity: 'x_task',
        scope: 'contact',
        field: 'x_contact',
        roles: ['Member'],
        operations: ['read', 'create', 'update', 'append', 'appendTo'],
      },
    ],
  };
  const packs = [
    {
      id: 'activity',
      name: 'Activity',
      description: 'Local visitors',
      matches: () => true,
      scenes: { busy: { name: 'Busy', run } },
    },
  ];
  const settings = { sourceDir, stateFile: path.join(root, 'state.json'), port: 0, watch: false, packs, ...options };
  return async (seed = false) => ownedClose(t, await createSimulator({ ...settings, ...(seed && { initial }) }));
}

test('actors stay on the local API if the portal switches mode after a scene starts', async (t) => {
  let calls = 0;
  const liveBridge = {
    origin: 'https://example.invalid',
    configure() {},
    status: () => ({ connected: true, liveWrites: 'enabled' }),
    close() {},
    request() {
      calls++;
      throw new Error('Unexpected bridge call');
    },
  };
  const ready = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const open = await site(
    t,
    async ({ actor }) => {
      ready.resolve(actor(editor));
      await finish.promise;
    },
    { liveBridge, allowLiveWrites: true },
  );
  const app = await open(true);
  app.scenes.start('busy');
  const user = await ready.promise;
  try {
    assert.equal(app.pendingWork().scenes, 1);
    await onlyTask(await user.get(listing), id(22), 'Draft');
    app.store.state.simulator.mode = 'live';
    await assert.rejects(user.get(listing), { status: 409 });
    await assert.rejects(user.patch(task(id(22)), { x_name: 'Changed' }), { status: 409 });
    assert.equal(calls, 0);
  } finally {
    finish.resolve();
  }
  await nextTurn();
  assert.equal(app.pendingWork().scenes, 0);
});

async function onlyTask(response, key, name) {
  assert.equal(response.status, 200);
  const { value } = await response.json();
  assert.deepEqual(
    value.map(({ x_taskid, x_name }) => [x_taskid, x_name]),
    [[key, name]],
  );
}

test('ten actors edit their own tasks alongside a portal visitor and committed changes survive stop and restart', async (t) => {
  const created = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const edited = Promise.withResolvers();
  const restarted = Promise.withResolvers();
  let keys, firstActor;
  const open = await site(t, async ({ actor, progress, signal }) => {
    // The controller keeps handler errors private. Surface any failed assertion at the current gate.
    let pending = keys ? restarted : created;
    try {
      const clients = visitors.map((contactId) => actor(contactId));
      if (keys) {
        await Promise.all(
          clients.map(async (client, i) => {
            await onlyTask(await client.get(listing), keys[i], `Edited ${i}`);
            await client.patch(task(keys[i]), { x_name: `Restarted ${i}` });
          }),
        );
        restarted.resolve();
        return;
      }
      firstActor = clients[0];
      keys = await Promise.all(
        clients.map(async (client, i) => {
          const response = await client.post(tasks, {
            x_name: `New ${i}`,
            'x_contact@odata.bind': `/contacts(${visitors[i]})`,
          });
          assert.equal(response.status, 204);
          return response.headers.get('entityid');
        }),
      );
      assert.equal(new Set(keys).size, clients.length);
      progress(keys.length, 2 * keys.length);
      const stopped = once(signal, 'abort');
      created.resolve();
      pending = edited;
      await Promise.race([resume.promise, stopped]);
      if (signal.aborted) return;
      await Promise.all(
        clients.map(async (client, i) => {
          await onlyTask(await client.get(listing), keys[i], `New ${i}`);
          await client.patch(task(keys[i]), { x_name: `Edited ${i}` });
          const refused = await client.fetch(task(keys[(i + 1) % keys.length]), {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ x_name: 'Wrong visitor' }),
          });
          assert.equal(refused.status, 403);
          assert.equal((await refused.json()).error.code, '90040102');
        }),
      );
      edited.resolve(signal);
      await stopped;
    } catch (error) {
      pending.reject(error);
      throw error;
    }
  });
  const app = await open(true);
  const current = () => app.scenes.list().scenes[0].run;
  const headers = signInHeaders(app, editor);
  const { runId } = app.scenes.start('busy').scene.run;
  await created.promise;
  assert.equal(current().completed, visitors.length);
  const response = await fetch(app.url + task(id(22)), {
    method: 'PATCH',
    headers: { ...headers, 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
    body: JSON.stringify({ x_name: 'Interactive' }),
  });
  assert.equal(response.status, 204);
  resume.resolve();
  const signal = await edited.promise;
  app.scenes.stop('busy', runId);
  assert.equal(signal.aborted, true);
  await nextTurn();
  assert.equal(current().status, 'stopped');
  await assert.rejects(firstActor.patch(task(keys[0]), { x_name: 'Stale' }), { name: 'AbortError' });
  assert.notEqual(app.scenes.start('busy').scene.run.runId, runId);
  await restarted.promise;
  await nextTurn();
  assert.equal(current().status, 'completed');
  await onlyTask(await fetch(app.url + listing, { headers }), id(22), 'Interactive');
  await app.close();

  const restored = await open();
  assert.equal(restored.scenes.list().scenes[0].run, null);
  assert.equal(restored.store.tableRows('x_task').length, visitors.length + 1);
  for (const [i, contact] of [...visitors, editor].entries()) {
    const response = await fetch(restored.url + listing, { headers: signInHeaders(restored, contact) });
    await onlyTask(response, keys[i] ?? id(22), contact === editor ? 'Interactive' : `Restarted ${i}`);
  }
});
