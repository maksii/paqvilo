// Prints how often each function of mirage/lib ran, counted by the engine, as JSON { cold, warm }: from the start of a
// flow-write-site.mjs through two runs of its flow, and in the run after them. `cloned` is the number of objects that
// native clones made in that last run, and `written` the bytes it added to the state files. A process of its own, as the counters belong to the process. Arguments: a folder, the size as JSON.
import fs from 'node:fs/promises';
import { Session } from 'node:inspector/promises';
import { flowWriteSite, WRITES } from './flow-write-site.mjs';

const [root, size] = process.argv.slice(2);
const session = new Session();
session.connect();
await session.post('Profiler.enable');
await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: false });
// The calls since the last count.
const counted = async () => {
  const { result } = await session.post('Profiler.takePreciseCoverage');
  const calls = {};
  for (const { url, functions } of result) {
    const file = /\/mirage\/(?:lib\/)?([\w-]+)\.mjs$/.exec(url)?.[1];
    if (!file) continue;
    for (const { functionName, ranges } of functions)
      if (functionName) calls[`${file} ${functionName}`] = (calls[`${file} ${functionName}`] ?? 0) + ranges[0].count;
  }
  return calls;
};
let cloned = 0;
const nativeClone = globalThis.structuredClone;
globalThis.structuredClone = (value, options) => {
  const copy = nativeClone(value, options);
  for (const open = [copy]; open.length;) {
    const item = open.pop();
    if (item === null || typeof item !== 'object') continue;
    cloned++;
    open.push(...Object.values(item));
  }
  return copy;
};
const { file } = JSON.parse(size);
const bytes = async () => {
  if (!file) return 0;
  const found = await fs.readdir(root + '/state', { recursive: true, withFileTypes: true });
  const sizes = found.filter((entry) => entry.isFile()).map((entry) => fs.stat(`${entry.parentPath}/${entry.name}`));
  return (await Promise.all(sizes)).reduce((sum, { size }) => sum + size, 0);
};
const site = await flowWriteSite(root, JSON.parse(size));
const added = [await site.order(), await site.order()];
const cold = await counted(),
  saved = await bytes();
cloned = 0;
added.push(await site.order());
const warm = await counted(),
  copied = cloned,
  written = (await bytes()) - saved;
session.disconnect();
await site.app.close();
if (added.some((count) => count !== WRITES)) throw new Error(`The flow added ${added} rows.`);
process.stdout.write(JSON.stringify({ cold, warm, cloned: copied, written }));
