// @test-kind tooling: the ecosystem checks of short-key-fixtures.test.mjs assert what the pinned copies hold, so they read only the folder PAQ_TEST_ECOSYSTEM_FIXTURES names and skip without it
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// hang guard only: a blocked synchronous child cannot be ended by the test runner
const CLI_HANG_GUARD_MS = 170_000;

test('without PAQ_TEST_ECOSYSTEM_FIXTURES every ecosystem check skips, whatever checkout the machine has', () => {
  // A developer's own clone under .paqvilo/ecosystem is at whatever commit it was made: no pinned count holds for it.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key !== 'PAQ_TEST_ECOSYSTEM_FIXTURES' && key !== 'NODE_TEST_CONTEXT'),
  );
  const file = fileURLToPath(new URL('./short-key-fixtures.test.mjs', import.meta.url));
  const result = spawnSync(process.execPath, ['--test-reporter=tap', file], {
    env,
    encoding: 'utf8',
    timeout: CLI_HANG_GUARD_MS,
    windowsHide: true,
  });
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 0, output);
  const count = (name) => Number(new RegExp(`^# ${name} (\\d+)$`, 'm').exec(result.stdout)?.[1]);
  assert.deepEqual(
    { tests: count('tests'), skipped: count('skipped'), pass: count('pass'), fail: count('fail') },
    { tests: 3, skipped: 3, pass: 0, fail: 0 },
    output,
  );
  assert.equal(result.stdout.match(/# SKIP PAQ_TEST_ECOSYSTEM_FIXTURES is not set/g)?.length, 3, output);
});
