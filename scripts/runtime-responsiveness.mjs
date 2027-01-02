// The client needs its own event loop to measure a server that may be busy building a catalogue.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CHILD_HANG_GUARD_MS } from './smoke-process.mjs';
import { performanceFixture } from '../mirage/test/runtime-performance-fixture.mjs';

const shape = { fieldsPerTable: 16, formsPerTable: 4, viewsPerTable: 4 };

export async function serveFixture(tables) {
  const disconnected = once(process, 'disconnect');
  const { createSimulator } = await import('../mirage/server.mjs');
  const fixture = await performanceFixture({
    tables,
    columns: shape.fieldsPerTable,
    formsPerTable: shape.formsPerTable,
    viewsPerTable: shape.viewsPerTable,
    records: tables,
    temporaryRoot: process.cwd(),
  });
  const server = await createSimulator({
    runtime: { kind: 'model-driven' },
    simulation: { level: 'dry-run' },
    solutionRoots: fixture.solutionRoots,
    watch: false,
    port: 0,
    dataverse: { enabled: false },
    modelDriven: { trustedExtensions: false },
  });
  try {
    if (process.connected) process.send(Number(new URL(server.url).port));
    await disconnected;
  } finally {
    await server.close();
  }
}

async function timedRead(url, timeout, catalogue = false) {
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeout), redirect: 'error' });
    if (!response.ok) throw new Error(`${url.pathname} returned ${response.status}`);
    const payload = await response.json();
    return { status: response.status, ms: elapsed(), ...(catalogue && { tables: payload.tables }) };
  } catch (error) {
    if (error.name !== 'TimeoutError' || catalogue) throw error;
    return { error: error.name, ms: elapsed() };
  }
}

async function sample(port, count, { heartbeatBudgetMs = 1000, catalogueBudgetMs = 60000 }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid loopback server port.');
  const origin = `http://127.0.0.1:${port}`;
  const status = () => timedRead(new URL('/_sim/api/status', origin), heartbeatBudgetMs);
  // A fixed sampling offset makes successive measurements comparable. A fast read may finish before the sample.
  const [catalogue, concurrentStatus] = await Promise.all([
    timedRead(new URL('/_apps/api', origin), catalogueBudgetMs, true),
    delay(100).then(status),
  ]);
  const idleStatus = await status();
  if (idleStatus.error) throw new Error('Idle status request timed out.');
  for (let index = 0; index < count; index++) {
    const table = catalogue.tables[`x_scale${index}`];
    if (
      Object.keys(table?.fields ?? {}).filter((key) => /^x_value\d+$/.test(key)).length !== shape.fieldsPerTable ||
      table.forms.length !== shape.formsPerTable ||
      table.views.length !== shape.viewsPerTable
    )
      throw new Error(`Incomplete fields, forms or views for table ${index}.`);
  }
  return {
    syntheticTables: count,
    ...shape,
    watch: false,
    catalogue: { ...catalogue, tables: Object.keys(catalogue.tables).length },
    concurrentStatus,
    idleStatus,
  };
}

async function isolatedSample(count, cwd, options) {
  const server = fork(new URL('./runtime-performance.mjs', import.meta.url), ['--worker', String(count)], {
    cwd,
    execArgv: ['--max-old-space-size=512'],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    windowsHide: true,
  });
  const closed = once(server, 'exit');
  const startupGuard = setTimeout(() => server.kill('SIGKILL'), CHILD_HANG_GUARD_MS);
  let result;
  try {
    const [port] = await Promise.race([
      once(server, 'message'),
      closed.then(([code, signal]) => {
        throw new Error(`Server stopped before startup (${signal ?? code}).`);
      }),
    ]);
    clearTimeout(startupGuard);
    result = await sample(port, count, options);
  } finally {
    clearTimeout(startupGuard);
    if (server.connected) server.disconnect();
    const guard = setTimeout(() => server.kill('SIGKILL'), 5000);
    try {
      await closed;
    } finally {
      clearTimeout(guard);
    }
  }
  const [code, signal] = await closed;
  if (code !== 0) throw new Error(`Server failed during measurement (${signal ?? code}).`);
  return result;
}

export async function measureResponsiveness(options) {
  const samples = [];
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'paqvilo-responsiveness-'));
  try {
    for (const count of options.scales) samples.push(await isolatedSample(count, cwd, options));
    return { version: 1, syntheticOnly: true, sourceMutations: false, samples };
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
}
