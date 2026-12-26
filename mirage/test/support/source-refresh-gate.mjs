// Controlled gates for a workflow or record action that overlaps a source publication, so the overlap is deterministic
// instead of timed: the publication is held until the server has admitted the action, or the action is held after its
// first write until a reload has read the sources.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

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

/**
 * `app.reload()` starts while the action that `start()` sends is writing: the action is held after its first `write`
 * ([object, method name]) until the reload has read the source file `sourcePath`. Answers the action's response once
 * both have finished.
 */
export async function reloadDuringAction(t, { app, sourcePath, start, write: [records, name] }) {
  const wrote = Promise.withResolvers(),
    read = Promise.withResolvers(),
    release = Promise.withResolvers();
  t.signal.addEventListener('abort', release.resolve, { once: true });
  const write = records[name].bind(records);
  const held = t.mock.method(records, name, async (...args) => {
    const result = await write(...args);
    wrote.resolve();
    await release.promise;
    return result;
  });
  const stat = fs.stat;
  const seen = t.mock.method(fs, 'stat', (file, ...rest) => {
    if (path.resolve(String(file)).toLowerCase() === sourcePath.toLowerCase()) read.resolve();
    return stat.call(fs, file, ...rest);
  });
  const pending = start();
  let reload;
  try {
    await Promise.race([
      wrote.promise,
      pending.then((response) => assert.fail(`The action never entered its write (HTTP ${response.status})`)),
    ]);
    reload = app.reload();
    await Promise.race([read.promise, reload.then(() => assert.fail(`The reload never read ${sourcePath}`))]);
  } finally {
    release.resolve();
  }
  const response = await pending;
  await reload;
  seen.mock.restore();
  held.mock.restore();
  return response;
}
