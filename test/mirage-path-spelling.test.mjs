// @test-kind contract: a second start reuses the runtime however a Windows path of the catalogue is spelled.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { workspace } from './mirage-stop-workspace.mjs';

const otherDrive = (file) => (file[0] === file[0].toLowerCase() ? file[0].toUpperCase() : file[0].toLowerCase());

test(
  'a second start under another letter case of the catalogue path reuses the running Mirage',
  { skip: process.platform === 'win32' ? false : 'Windows paths ignore letter case' },
  async (t) => {
    const { directory, defaults, start, run } = await workspace(t);
    const config = path.join(directory, 'catalogue.json');
    await fs.writeFile(
      config,
      JSON.stringify({
        sourceRoot: defaults,
        sites: {
          portal: { source: 'portal', environments: { dev: 'https://test.invalid' }, mirage: { port: 0 } },
        },
      }),
    );
    const target = (file) => ['--config', file, '--site', 'portal'];
    const first = await start(target(config));
    for (const spelling of [otherDrive(config) + config.slice(1), config.toLowerCase()]) {
      const again = await start(target(spelling));
      assert.equal(again.pid, first.pid, spelling);
      assert.equal(again.started, false, spelling);
    }
    assert.equal((await run(['mirage', 'stop', ...target(config)])).status, 0);
  },
);
