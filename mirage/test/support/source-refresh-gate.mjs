// A controlled gate for a workflow or record action that overlaps a source publication: the publication is held until the
// server has admitted the action under the sources in force, so the overlap is deterministic instead of timed.
import assert from 'node:assert/strict';

/**
 * Starts `app.reload()`, holds its publication until the server has read the action request that `start()` sends, and
 * answers the action's response once the reload has finished. The action waits for the publication to finish.
 */
export async function actionDuringPublication(t, { app, start }) {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.signal.addEventListener('abort', release.resolve, { once: true });
  const transact = app.store.transact.bind(app.store);
  const held = t.mock.method(app.store, 'transact', async (work, options) => {
    if (options?.isolated) {
      entered.resolve();
      await release.promise;
    }
    return transact(work, options);
  });
  const reload = app.reload();
  let pending;
  try {
    await Promise.race([entered.promise, reload.then(() => assert.fail('The reload did not reach its publication.'))]);
    // The action's sources are admitted before its body is read.
    const read = new Promise((resolve) => {
      app.server.prependOnceListener('request', (request) => request.once('end', resolve));
    });
    pending = start();
    await Promise.race([
      read,
      pending.then((response) => assert.fail(`The action did not wait for the publication (HTTP ${response.status})`)),
    ]);
  } finally {
    release.resolve();
  }
  const response = await pending;
  await reload;
  held.mock.restore();
  return response;
}
