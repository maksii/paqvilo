// @test-kind contract: the pack contract of docs/project-extensions.md
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { addonHandlers } from '../lib/dataverse-addon-common.mjs';
import { sourceOrganizationExtensions } from '../lib/source-organization-extensions.mjs';

test('a handler for a message that never calls one is reported at start', async () => {
  const found = [];
  const answer = async () => undefined;
  // Merge and SendEmail run their own behaviour; SetProcess is internal-only and RunDesktopFlow reads the handler itself.
  const names = ['Merge', 'SendEmail', 'SetProcess', 'RunDesktopFlow'];
  const extensions = await sourceOrganizationExtensions({
    addonHandlers: addonHandlers([
      { id: 'contoso-pack', dataverseMessages: Object.fromEntries(names.map((name) => [name, answer])) },
    ]),
    diagnostic: (entry) => found.push(entry),
  });
  const api = await startDataverseApi({
    store: await new DataStore({ state: emptyState() }).init(),
    settings: dataverseSettings({ enabled: true }),
    log: () => {},
    extensions,
  });
  await api.close();
  const unused = found.filter((entry) => entry.code === 'PACK_MESSAGE_HANDLER_UNUSED');
  assert.deepEqual(
    unused.map(({ severity, pack, operation }) => [severity, pack, operation]),
    [
      ['warning', 'contoso-pack', 'Merge'],
      ['warning', 'contoso-pack', 'SendEmail'],
    ],
  );
  assert.match(unused[0].message, /Data pack contoso-pack: the dataverseMessages handler for Merge is never called\./);
});
