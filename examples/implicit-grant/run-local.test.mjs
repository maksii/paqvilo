// @test-kind contract: the standalone launcher gives the installer remedy when Azure Functions Core Tools is missing.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const launcher = fileURLToPath(new URL('./run-local.mjs', import.meta.url));
const exec = promisify(execFile);

test('local preflight reports a missing Core Tools executable', async () => {
  await assert.rejects(
    exec(process.execPath, [launcher, '--check'], {
      env: {
        ...process.env,
        IMPLICIT_GRANT_FUNC: path.join(path.dirname(launcher), 'no-such-core-tools-executable'),
      },
      timeout: 30_000,
      windowsHide: true,
    }),
    (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /Install Azure Functions Core Tools v4 or set IMPLICIT_GRANT_FUNC/);
      assert.doesNotMatch(error.stdout, /Ready:/);
      return true;
    },
  );
});
