// Started by paged-tables.test.mjs: hands a paged row or table to functions of the runtime that copy plain data, so the
// preloaded guard (paged-tables.mjs) has each kind of copy to report.
import { Worker } from 'node:worker_threads';
import { DataStore } from '../../lib/data.mjs';
import { recordPresetRules } from '../../lib/pack-rules.mjs';
import { mergeShellProfile } from '../../lib/shell-profile.mjs';
import { cloneStateData } from '../../lib/state-clone.mjs';

const store = await new DataStore().init();
store.state.tables.x_item = [{ x_itemid: '1', x_owner: { id: 'one' } }];
await store.transact(() => {});
const rows = store.state.tables.x_item;
// The digest of a pack rule is taken from a JSON copy.
const digest = (value) => recordPresetRules({}, 'x', { plugins: [{ id: 'x', value }] }, [{ x: {} }]);
const copies = {
  helper: () => cloneStateData(rows[0]),
  clone: () => mergeShellProfile({}, { row: rows[0] }),
  column: () => mergeShellProfile({}, { ...rows[0] }),
  json: () => digest(rows[0]),
  table: () => digest(rows),
  // Room for an empty worker, not for the modules of the runtime.
  worker: () => {
    const worker = new Worker(new URL('data:text/javascript,'), { resourceLimits: { maxOldGenerationSizeMb: 16 } });
    return new Promise((resolve, reject) => worker.once('error', reject).once('exit', resolve));
  },
};
try {
  await copies[process.argv[2]]();
} catch (error) {
  if (error.name !== 'DataCloneError') throw error;
}
store.close();
