// The local Functions host as the command of a companion service, with the Node worker of functions-fake-worker.mjs.
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { startFunctionsHost } from '../../lib/functions-host.mjs';
import { startFunctionsWorker } from '../../lib/functions-worker.mjs';

const fake = fileURLToPath(new URL('./functions-fake-worker.mjs', import.meta.url));
const host = await startFunctionsHost({
  app: process.argv[2],
  port: Number(process.env.PORT),
  prepareHook: () => ({ file: 'hook', dotnet: 'dotnet' }),
  startWorker: (worker) =>
    startFunctionsWorker({ ...worker, launch: { ...worker.launch, command: process.execPath, args: [fake] } }),
});
process.once('SIGTERM', () => host.close().then(() => process.exit(0)));
