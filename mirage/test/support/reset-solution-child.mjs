// Starts a portal over a generated Solution, resets it and prints the answer's status and the megabytes of heap it held
// before: state-reset.test.mjs runs it with --expose-gc in a heap of less than twice that size.
import path from 'node:path';
import { createSimulator } from '../../server.mjs';
import { writeGeneratedSolution } from './generated-solution.mjs';

const [sourceDir, stateFile] = process.argv.slice(2);
const root = path.dirname(stateFile);
await writeGeneratedSolution(path.join(root, 'solution'), {
  workflows: 200,
  forms: 400,
  views: 400,
  tables: 100,
  columns: 50,
});
const preset = (id) => ({ name: id, description: id, load: () => ({ mappings: {}, tables: { x_item1: [] } }) });
const pack = {
  id: 'contoso',
  name: 'Contoso',
  description: 'Invented',
  matches: () => true,
  presets: () => Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`p${index}`, preset(`p${index}`)])),
};
const runtime = await createSimulator({
  sourceDir,
  solutionRoots: [path.join(root, 'solution')],
  packs: [pack],
  projectRoot: root,
  stateFile,
  port: 0,
  watch: false,
  dataverse: { enabled: true, tls: false, tds: { enabled: false } },
});
await runtime.settle?.();
globalThis.gc();
const steadyMb = process.memoryUsage().heapUsed / 2 ** 20;
const response = await fetch(`${runtime.url}/_sim/api/reset?summary=1`, {
  method: 'POST',
  headers: { 'x-sim-csrf': runtime.csrf },
});
await response.arrayBuffer();
process.stdout.write(JSON.stringify({ status: response.status, steadyMb }));
await runtime.close();
