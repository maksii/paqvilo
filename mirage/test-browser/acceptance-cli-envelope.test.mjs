// @test-kind contract: docs/cli.md (output and exit status): `mirage acceptance` prints `schemaVersion` and an `ok` that says what its exit status says.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { answerAcceptanceStateStub, loopbackServer } from './shared-browser.mjs';

const cli = fileURLToPath(new URL('../../bin/paqvilo.mjs', import.meta.url));

test('acceptance prints a passed and a failed run with the envelope', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-acceptance-cli-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const { origin } = await loopbackServer(t, (req, res) => {
    if (answerAcceptanceStateStub(new URL(req.url, 'http://fixture').pathname, res)) return;
    res.setHeader('content-type', 'text/html');
    res.end('<h1>Contoso</h1>');
  });
  const run = async (heading) => {
    const plan = path.join(directory, 'plan.json');
    const steps = [
      { action: 'navigate', path: '/' },
      { action: 'text', selector: 'h1', value: heading, timeout: 1000 },
    ];
    await fs.writeFile(plan, JSON.stringify([{ name: 'Home', steps }]));
    return new Promise((resolve) => {
      execFile(
        process.execPath,
        [cli, 'mirage', 'acceptance', '--local', origin, '--plan', plan, '--output', path.join(directory, 'evidence')],
        { cwd: directory, encoding: 'utf8', windowsHide: true },
        (error, stdout, stderr) => {
          assert.ok(stdout, stderr);
          resolve({ status: error ? error.code : 0, document: JSON.parse(stdout) });
        },
      );
    });
  };
  for (const [heading, status] of [
    ['Contoso', 0],
    ['Another heading', 1],
  ]) {
    const result = await run(heading);
    assert.equal(result.status, status, JSON.stringify(result.document.flows));
    assert.deepEqual([result.document.schemaVersion, result.document.ok], [1, status === 0]);
    assert.equal(result.document.flows.length, 1);
  }
});
