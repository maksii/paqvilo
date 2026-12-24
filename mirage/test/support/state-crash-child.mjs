// Runs jobs against a journaled state file until it is killed: state-crash.test.mjs. Each acknowledged save is one line on
// stdout with how it was saved, written before the next job starts. A job changes a row, adds one, advances a section member and, every
// third time, waits for a service that commits a row of its own first.
import fs from 'node:fs';
import { DataStore } from '../../lib/data.mjs';

const [file] = process.argv.slice(2);
const store = await new DataStore({ file, persistence: { journalThresholdBytes: 0, compactionIdleMs: 0 } }).init();
const body = 'x'.repeat(400 * 1024);

function work(number) {
  store.state.tables.job[0] = { jobid: 'current', number, body };
  store.insertRow('done', store.tableRows('done'), { doneid: `d${number}`, number });
  store.state.dataverse.sequences.job = number;
}
async function waiting(number) {
  const entered = Promise.withResolvers(),
    served = Promise.withResolvers();
  const outer = store.transact(
    async () => {
      work(number);
      store.isolatePluginTransaction();
      entered.resolve();
      await served.promise;
    },
    { tracked: true },
  );
  await entered.promise;
  // Outside the job's async context, as a request of the service is.
  await store.tryPluginCallback(() =>
    store.insertRow('service', store.tableRows('service'), { serviceid: `s${number}` }),
  );
  served.resolve();
  await outer;
}

for (let number = store.state.dataverse.sequences.job + 1; ; number++) {
  if (number % 3) await store.transact(() => work(number), { tracked: true });
  else await waiting(number);
  fs.writeSync(1, `${number} ${store.lastSave.mode}\n`);
  // Idle moments let a compaction start, which the next job then interrupts.
  if (number % 5 === 0) await new Promise((resolve) => setTimeout(resolve, 5));
}
