// A local Functions host over an invented project folder whose worker is the Node one of functions-fake-worker.mjs.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFunctionsHost } from '../../lib/functions-host.mjs';
import { startFunctionsWorker } from '../../lib/functions-worker.mjs';
import { makeTemporaryDirectory } from '../../testing/owned-fixture.mjs';

export const fake = fileURLToPath(new URL('./functions-fake-worker.mjs', import.meta.url));

const running = new Map();
/** Has the folder of `project` removed only after this host or worker, which runs in it, has closed. */
export const runsIn = (directory, service) => running.set(directory, service);

/** Writes a project folder; the host that runs in it closes before the folder is removed. */
export async function project(t, files = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-functions-test-'));
  // Hooks run in the order they are added: the host, whose worker runs in the folder, closes first.
  t.after(async () => {
    try {
      await running.get(directory)?.close();
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
  const all = {
    'worker.config.json': JSON.stringify({
      description: { language: 'dotnet-isolated', defaultExecutablePath: 'dotnet', defaultWorkerPath: 'Contoso.dll' },
    }),
    'host.json': '{ "version": "2.0" }',
    'local.settings.json': `{
      // Core Tools accepts comments and trailing commas.
      "Values": { "Topic": "topic", "Schedule": "0 0 * * * *", "Bus": "https://not-a-comment.example.test", },
      "Host": { "CORS": "https://contoso.example.test" }
    }`,
    ...files,
  };
  for (const [name, text] of Object.entries(all)) await fs.writeFile(path.join(directory, name), text);
  return directory;
}

/** Starts the host. → { host, lines, launched, call(method, path, body, headers), log(), drain() } */
export async function start(t, { files, env, ...options } = {}) {
  const lines = [];
  const app = await project(t, files);
  let launched;
  const host = await startFunctionsHost({
    app,
    env: { ...process.env, PORT: '1', MIRAGE_CSRF: 'page-secret', DOTNET_STARTUP_HOOKS: 'first', ...env },
    prepareHook: () => ({ file: 'second', dotnet: 'dotnet' }),
    startWorker(worker) {
      const launch = { ...worker.launch, command: process.execPath, args: [fake] };
      const endpoint = (uri) => {
        const added = worker.endpoint(uri);
        launched = { ...worker.launch, env: { ...worker.launch.env, ...added } };
        return added;
      };
      return startFunctionsWorker({ ...worker, launch, endpoint });
    },
    log: (level, text) => lines.push(`${level} ${text}`),
    ...options,
  });
  runsIn(app, host);
  const call = async (method, at, body, headers) => {
    const response = await fetch(host.origin + at, { method, body, headers });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, json: () => JSON.parse(text) };
  };
  return {
    host,
    lines,
    launched,
    call,
    log: async () => (await call('GET', '/api/log')).json(),
    drain: async () => (await call('POST', '/admin/drain')).json(),
  };
}
