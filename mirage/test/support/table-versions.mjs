// Which versions of a table a store still holds. A committed isolated transaction replaces the array of every table that it
// changed; the store itself needs the newest one only. The garbage collector is exposed to the calling process alone.
import v8 from 'node:v8';
import vm from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';
import { untrackedMember } from '../../lib/state-tracking.mjs';

v8.setFlagsFromString('--expose-gc');
const collect = vm.runInNewContext('gc');

/** Collects until `done()` or for some seconds: work that is still ending (a socket, a timer) can hold an object a moment. */
export async function collected(done, attempts = 100) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    await delay(attempt ? 50 : 1); // a WeakRef keeps its object until the end of the job that read it
    collect();
    if (done()) return true;
  }
  return false;
}

/** How many objects are in memory after a collection. */
export async function objectsHeld() {
  await delay(1);
  return v8.queryObjects(Object, { format: 'count' });
}

/** Notes every committed version of `table`; `held()` collects and answers how many of them are still in memory. */
export function tableVersions(store, table) {
  const refs = [];
  const note = () => {
    const rows = untrackedMember(store.state.tables, table);
    if (refs.at(-1)?.deref() !== rows) refs.push(new WeakRef(rows));
  };
  note();
  return {
    note,
    get seen() {
      return refs.length;
    },
    async held() {
      note();
      const count = () => refs.filter((ref) => ref.deref()).length;
      await collected(() => count() === 1);
      return count();
    },
  };
}
