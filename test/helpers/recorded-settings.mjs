// The settings that a start records for its runtime, for a test that writes an ownership record itself.
import { miragePaths, ownedSessions, start } from '../../lense/commands/mirage.mjs';
import { tempDir } from '../fixture.mjs';
import fs from 'node:fs/promises';
import { ownedFixture } from '../../mirage/testing/owned-fixture.mjs';
import { runtimeHost } from './mirage-in-process.mjs';

/** What a start of `cfg` on requested port 0 records as `identity.settings`, taken from a start of a runtime double. */
export async function recordedSettings(t, cfg) {
  const stateDir = await tempDir('paq-recorded-settings-');
  ownedFixture(t).remove(() => fs.rm(stateDir, { recursive: true, force: true }));
  const paths = miragePaths({ stateDir });
  await start({ ...cfg, stateDir }, { port: '0' }, { paths, ...runtimeHost(t) });
  const [{ identity }] = await ownedSessions(paths);
  return identity.settings;
}
