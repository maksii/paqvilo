// Prints, as JSON, how many bytes of heap each of two persona copies holds and how many bytes their state file has, for a
// state of `rows` rows in which hardly two rows have the same columns. A process of its own, with --expose-gc.
// Arguments: an empty folder, the number of rows.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSimulator } from '../../api.mjs';

const [root, count] = process.argv.slice(2);
const guid = (n) => `7a5e0003-0000-4000-8000-${String(n).padStart(12, '0')}`;
// A repeatable sequence (mulberry32).
let seed = 7;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
  return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
};
const row = (n) => {
  const made = { x_orderid: guid(n), x_name: `Order ${n}`, x_note: `Note ${n} `.repeat(40) };
  for (let column = 0; column < 60; column++) if (random() < 0.6) made[`x_column${column}`] = column % 2 ? null : n;
  for (let column = 0; column < 6; column++) if (random() < 0.6) made[`x_lookup${column}`] = guid(n * 7 + column);
  return made;
};
await fs.mkdir(path.join(root, 'portal'));
await fs.writeFile(path.join(root, 'portal', 'website.yml'), `adx_websiteid: ${guid(1)}\nadx_name: Invented`);
const options = {
  sourceDir: path.join(root, 'portal'),
  projectRoot: root,
  stateFile: path.join(root, 'state', 'state.json'),
  port: 0,
  watch: false,
  log: () => {},
};
const first = await createSimulator({
  ...options,
  initial: {
    version: 1,
    mappings: {
      x_order: { logicalName: 'x_order', entitySet: 'x_orders', idColumn: 'x_orderid', nameColumn: 'x_name' },
    },
    tables: {
      x_order: Array.from({ length: Number(count) }, (_, n) => row(n)),
      contact: [{ contactid: guid(1), fullname: 'Invented Person', statecode: 0 }],
    },
    personaCatalog: {
      version: 1,
      groups: [{ id: 'g', label: 'G' }],
      personas: [{ key: 'person', contactId: guid(1), label: 'Person', group: 'g', context: 'ctx' }],
      contexts: [{ id: 'ctx', label: 'Ctx' }],
    },
  },
});
await first.close();
// The usual start: the state comes from its file.
const app = await createSimulator(options);
const launch = async (instanceKey) => {
  const response = await fetch(`${app.url}/_sim/api/personas/launch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
    body: JSON.stringify({ personaKey: 'person', instanceKey }),
  });
  if (!response.ok) throw new Error(await response.text());
};
const settled = async () => {
  for (let turn = 0; turn < 4; turn++) {
    await new Promise((resolve) => setImmediate(resolve));
    globalThis.gc();
  }
  return process.memoryUsage().heapUsed;
};
const heap = [await settled()];
for (const key of ['one', 'two']) {
  await launch(key);
  heap.push(await settled());
}
const { size } = await fs.stat(options.stateFile);
console.log(JSON.stringify({ state: size, copies: [heap[1] - heap[0], heap[2] - heap[1]] }));
await app.close();
