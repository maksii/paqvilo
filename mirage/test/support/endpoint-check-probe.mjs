import { DataStore, emptyState } from '../../lib/data.mjs';
import { install as installRegistration } from '../../lib/dataverse-plugin-registration.mjs';

/**
 * Calls TriggerServiceEndpointCheck with `row` as the endpoint row of its bound target. Each call installs the
 * registration over an empty store of its own.
 */
export async function probeServiceEndpoint(row) {
  const operations = [];
  await installRegistration({
    store: new DataStore({ state: emptyState() }),
    recordHooks: { add() {} },
    registry: { register: (operation) => operations.push(operation) },
    principals: {},
    // The registration seed makes its ids from the organization id.
    settings: { organizationId: '6f1d7c1e-2b3a-4c5d-8e9f-0a1b2c3d4e5f' },
  });
  const check = operations.find((operation) => operation.name === 'TriggerServiceEndpointCheck');
  return check.handle({ target: { id: 'row', row }, body: {}, user: { systemuserid: 'x' } });
}
