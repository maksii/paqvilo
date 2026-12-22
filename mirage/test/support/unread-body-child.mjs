// Sends downloads that fail after the blob was found, collects garbage and prints the answers: storage-unread-body.test.mjs
// runs it with --expose-gc. An open file left behind ends this process with an error.
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startEndpoints } from './azure-endpoints.mjs';

const directory = await mkdtemp(path.join(os.tmpdir(), 'unread-body-child-'));
const cleanups = [];
const context = { after: (fn) => cleanups.push(fn) };
const { blob, account, store } = await startEndpoints(context, { stateDirectory: directory });
await blob('PUT', '/docs?restype=container');
await blob('PUT', '/docs/a.bin', { headers: { 'x-ms-blob-type': 'BlockBlob' }, body: Buffer.alloc(5 * 1024 * 1024) });
const checked = { 'x-ms-range': 'bytes=0-5242879', 'x-ms-range-get-content-md5': 'true' };
const refused = (await blob('GET', '/docs/a.bin', { headers: checked })).status;
const entry = store.state.simulator.azureBlobs[`${account}/docs`].blobs['a.bin'];
entry.metadata = { note: 'a\nb' }; // Node refuses to send a header with a line break
const unwritable = (await blob('GET', '/docs/a.bin')).status;
entry.metadata = {};
for (let i = 0; i < 20; i++) {
  globalThis.gc();
  await delay(20);
}
const after = (await blob('GET', '/docs/a.bin')).status;
for (const cleanup of cleanups) await cleanup();
await rm(directory, { recursive: true, force: true });
console.log(JSON.stringify({ refused, unwritable: unwritable !== 200, after }));
