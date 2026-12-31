// One of every object with methods that take options, for the option tests: two small runtimes, and clients whose requests
// go to a double that records them.
import fs from 'node:fs';
import path from 'node:path';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { withoutToolkitEnvironment } from './fixture.mjs';
import { emptyFolder } from './public-calls.mjs';

/** `handles` by declared type as in HANDLES, and `sent`: the path of each request a client made. */
export async function publicHandles(t) {
  withoutToolkitEnvironment(t);
  const { createSimulator, DataStore } = await import('paqvilo/mirage');
  const { connectRuntime, createPortalSession, createScheduler } = await import('paqvilo/mirage/testing');
  const { AssetCache } = await import('paqvilo/mirage/acceptance');
  const { DataverseClient } = await import('paqvilo/dataverse');
  const dir = await emptyFolder(t);
  fs.mkdirSync(path.join(dir, 'portal'));
  fs.writeFileSync(
    path.join(dir, 'portal/website.yml'),
    'adx_name: Contoso\nadx_websiteid: 11111111-1111-4111-8111-111111111111\n',
  );
  // Their project folder is the empty one: the folder a test runs from is a checkout, with the developer's own .env.
  const start = async (options) => {
    const simulator = await createSimulator({ watch: false, port: 0, projectRoot: dir, ...options });
    ownedFixture(t).add(() => simulator.close());
    return simulator;
  };
  const portal = await start({ sourceDir: path.join(dir, 'portal') });
  const sent = [];
  const fetchImpl = async (url) => {
    const { pathname, search } = new URL(url);
    sent.push(pathname + search);
    // A stream that is open for ever would hold the call that reads it.
    const events = pathname === '/_sim/events';
    return new Response(events ? '' : '{"csrf":"invented"}', {
      headers: { 'content-type': events ? 'text/event-stream' : 'application/json' },
    });
  };
  const origin = 'http://127.0.0.1:1';
  const runtime = await connectRuntime({ origin, fetchImpl });
  const scheduler = createScheduler({ manual: true });
  ownedFixture(t).add(() => scheduler.close());
  return {
    sent,
    handles: {
      'Mirage.PowerPagesSimulator': portal,
      'Mirage.StandaloneSimulator': await start({ runtime: { kind: 'dataverse-api' } }),
      'Mirage.TraceMethods': portal.trace,
      'Mirage.DataStore': new DataStore(),
      'Mirage.Scheduler': scheduler,
      'Testing.RuntimeClient': runtime,
      'Testing.RemoteTraceMethods': runtime.trace,
      'Testing.PortalSession': await createPortalSession({ origin, fetchImpl }),
      'Acceptance.AssetCache': new AssetCache({ directory: path.join(dir, 'assets') }),
      'Dataverse.DataverseClient': new DataverseClient({
        environmentUrl: 'https://contoso.crm4.dynamics.com',
        token: () => 'invented',
        fetchImpl,
      }),
    },
  };
}
