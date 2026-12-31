// Mirage as a Dataverse organization whose state is the same in every run: a fixed clock, sequential ids, no sources,
// and one application that is a System Administrator.
import { createSimulator } from '../../server.mjs';
import { fixedClock, sequentialIds } from '../../lib/runtime-clock.mjs';
import { ownedFixture } from '../../testing/owned-fixture.mjs';
import { clientCredentialsCall } from './web-api.mjs';

/**
 * Starts the organization, closed with the test `t`. `secretVariable` names the environment variable that holds the
 * secret of the application `appId`, which this sets. Resolves to `{ simulator, send }`: `send(method, route, body,
 * headers)` is a Web API request of the application.
 */
export async function seededOrganization(t, appId, secretVariable) {
  process.env[secretVariable] = 'invented';
  const simulator = await createSimulator({
    clock: fixedClock(),
    ids: sequentialIds(),
    port: 0,
    watch: false,
    runtime: { kind: 'dataverse-api' },
    dataverse: {
      enabled: true,
      port: 0,
      tls: false,
      tds: { enabled: false },
      applications: [
        {
          appId,
          displayName: 'Invented',
          secretEnvironmentVariable: secretVariable,
          roles: ['System Administrator'],
        },
      ],
    },
  });
  ownedFixture(t).add(() => simulator.close());
  const send = await clientCredentialsCall(simulator.dataverse, appId, 'invented');
  return { simulator, send };
}
