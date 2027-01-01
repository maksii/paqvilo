// Runs existing suites, or the child paged-copies.mjs, in a process that keeps every table paged (paged-tables.mjs).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ownedFixture, makeTemporaryDirectory } from '../../testing/owned-fixture.mjs';
import { PROCESS_SLOTS } from '../process-slots.mjs';

const here = (name) => fileURLToPath(new URL('../' + name, import.meta.url));
const guard = new URL('paged-tables.mjs', import.meta.url).href;

/** The time one whole suite may take; the slowest one needs about two minutes on a busy machine without paging. */
export const SUITE_LIMIT = 600_000;

/** Runs `file` in a process that keeps every table paged; answers its exit code and output and what the guard saw. */
export async function paged(t, file, ...args) {
  const folder = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paged-tables-'));
  const owned = ownedFixture(t);
  owned.remove(() => fs.rm(folder, { recursive: true, force: true }));
  const report = path.join(folder, 'report.json');
  // A nested suite reports on its own standard output, not to the runner of this file.
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const child = spawn(process.execPath, ['--import', guard, here(file), ...args], {
    env: { ...env, PAQ_TEST_PAGED_REPORT: report },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  owned.add(() => child.kill());
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (text) => (output += text));
  const code = await new Promise((resolve, reject) => child.once('error', reject).once('close', resolve));
  return { code, output, ...JSON.parse(await fs.readFile(report, 'utf8')) };
}

/**
 * Runs existing suites, which also check what their area does. A suite named here must not keep a reference to a table or
 * a row from one request to the next: paging replaces the table.
 */
export async function checkPagedSuites(t, suites) {
  for (const suite of suites) {
    const run = await paged(t, `${suite}.test.mjs`);
    assert.deepEqual(run.violations, [], suite);
    assert.equal(run.code, 0, `${suite}\n${run.output}`);
    assert.ok(run.paged > 0, `${suite} paged no row`);
  }
}

/**
 * An area has a file of its own, paged-tables-<area>.test.mjs, with one test per suite: the runner spreads the files over
 * its own workers and over the shards of a lane. These are the options of the file's `describe`. The suites of an area
 * are independent processes, as the same files are in the run of the whole package, so as many run at once as the file
 * may run processes. Each test runs a whole suite in its own process, so its limit is the one of a suite (SUITE_LIMIT)
 * and not the one of a single test.
 */
export const PAGED_AREA = { concurrency: PROCESS_SLOTS };

/** The name of the test that runs one suite of `area` paged (checkPagedSuites). */
export const pagedSuiteTitle = (area, suite) =>
  `${area}, ${suite}: every table can be paged, and no paged row is copied as plain data`;
