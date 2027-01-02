// A transaction that holds a row while its step waits, and the requests that wait for that row.
import { signInHeaders } from '../../testing/session.mjs';
import { simulatorFixture } from '../fixtures/source-site.mjs';

const id = (n) => '00300000-0000-4000-8000-' + String(n).padStart(12, '0');
export const HELD_TASK = id(20);

/** A transaction that writes a row with `write` and whose step then waits until `release` is called, and runs `after`. */
export async function heldRow(store, write, after = () => {}) {
  const waiting = Promise.withResolvers(),
    step = Promise.withResolvers();
  const run = store.transact(
    async () => {
      await write();
      store.isolatePluginTransaction();
      waiting.resolve();
      await step.promise;
      await after();
    },
    { incremental: true },
  );
  run.catch(() => {});
  await waiting.promise;
  return { run, release: step.resolve };
}

/** Resolves once `count` requests wait for a row, named (claimRow) or changed already (waitForChangedRow). */
export function waiters(t, store, count = 1) {
  const reached = Promise.withResolvers();
  let left = count;
  for (const name of ['claimRow', 'waitForChangedRow']) {
    const wait = store[name];
    t.mock.method(store, name, function (...row) {
      const held = wait.apply(this, row);
      if (held && --left === 0) reached.resolve();
      return held;
    });
  }
  return reached.promise;
}

/**
 * A portal with one task: the step of the PATCH `first`, which names it "Second", holds its row until `release` is called
 * and then runs `afterStep(store)`. `patch(body)` sends another PATCH of that task and answers [status, text].
 */
export async function portalWithHeldTask(t, { afterStep = () => {}, observed } = {}) {
  const setting = (name, value) => `- adx_name: Webapi/x_task/${name}\n  adx_value: "${value}"`;
  const app = await simulatorFixture(t, {
    prefix: 'paqvilo-same-row-',
    watch: false,
    observed,
    files: {
      'website.yml': `adx_websiteid: ${id(1)}\nadx_name: Contoso`,
      'webrole.yml': `- adx_webroleid: ${id(3)}\n  adx_name: Editor`,
      'home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /',
      'sitesetting.yml': [setting('enabled', 'true'), setting('fields', 'x_name,x_note')].join('\n'),
    },
    initial: {
      mappings: {
        x_task: {
          logicalName: 'x_task',
          entitySet: 'x_tasks',
          idColumn: 'x_taskid',
          nameColumn: 'x_name',
          fields: { x_name: { dataverseType: 'nvarchar' }, x_note: { dataverseType: 'nvarchar' } },
        },
      },
      tables: {
        contact: [{ contactid: id(2), fullname: 'Visitor' }],
        x_task: [{ x_taskid: HELD_TASK, x_name: 'First', x_note: 'none' }],
      },
      permissions: [
        { id: 'task', entity: 'x_task', scope: 'global', roles: ['Editor'], operations: ['read', 'update', 'create'] },
      ],
      settings: { permissionMode: 'enforce' },
      simulator: { permissionSource: 'configured' },
    },
  });
  const headers = {
    ...signInHeaders(app, id(2), { roles: ['Editor'] }),
    'content-type': 'application/json',
    __RequestVerificationToken: app.portalToken,
  };
  const patch = async (body) => {
    const init = { method: 'PATCH', headers, body: JSON.stringify(body) };
    const answer = await fetch(`${app.url}/_api/x_tasks(${HELD_TASK})`, init);
    return [answer.status, await answer.text()];
  };
  const waiting = Promise.withResolvers(),
    service = Promise.withResolvers();
  let steps = 0;
  app.store.setPluginPipeline(
    async (context) => {
      if (context.stage !== 40 || ++steps > 1) return;
      app.store.isolatePluginTransaction();
      waiting.resolve();
      await service.promise;
      await afterStep(app.store);
    },
    (context) => context.operation === 'update' && context.entity === 'x_task',
  );
  const first = patch({ x_name: 'Second' });
  await waiting.promise;
  return { app, patch, first, release: service.resolve };
}
