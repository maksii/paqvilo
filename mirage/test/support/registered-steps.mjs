// A contract module fixture whose steps and images are registered through the Web API and run by one JavaScript handler that
// records what each step sees.
import { contractModuleFixture } from '../contract-module-fixture.mjs';
import { ownedFixture } from '../../testing/owned-fixture.mjs';
import { overlayRegisteredSteps } from '../../lib/dataverse-plugin-registration.mjs';
import { pluginCatalogue } from '../../lib/exported-plugins.mjs';
import { createOrganizationBackend } from '../../lib/organization-backend.mjs';
import { handleSoap } from '../../lib/dataverse-soap.mjs';

const ASSEMBLY = '40000000-0000-4000-8000-0000000000b1',
  TYPE = '50000000-0000-4000-8000-0000000000b1',
  TYPE_NAME = 'Contoso.Recorder';

const FACTS = [
  ...['MessageName', 'PrimaryEntityName', 'Stage', 'Mode', 'Depth', 'IsInTransaction', 'InputParameters'],
  ...['OutputParameters', 'PreEntityImages', 'PostEntityImages', 'ParentContext'],
];
const factsOf = (context) => structuredClone(Object.fromEntries(FACTS.map((name) => [name, context[name]])));

/**
 * `mappings` are the tables; `run(context)` is what a step does after it is recorded. Answers the fixture with `step(message, table, stage, mode)`, `image(stepId, type, property,
 * attributes)` (both answer the response), `events()` (what the steps have seen since the last call) and `soap(bodyText)`.
 */
export async function registeredSteps(t, { mappings, run = () => {} }) {
  const f = await contractModuleFixture(t, {
    mappings,
    tables: {
      pluginassembly: [{ pluginassemblyid: ASSEMBLY, name: 'Contoso.Plugins', version: '1.0.0.0' }],
      plugintype: [{ plugintypeid: TYPE, typename: TYPE_NAME, pluginassemblyid: ASSEMBLY }],
    },
    extension: { name: 'registered-steps', install() {} },
  });
  const seen = [];
  const handlers = new Map([
    [
      TYPE_NAME,
      ({ context }) => {
        seen.push(factsOf(context));
        run(context);
      },
    ],
  ]);
  const items = () =>
    pluginCatalogue({ plugins: overlayRegisteredSteps({ assemblies: [], types: [], steps: [] }, f.store), handlers });
  const backend = await createOrganizationBackend({ store: f.store, items, handlers });
  ownedFixture(t).add(() => backend.close());

  const rowOf = (table, matches) => f.store.tableRows(table).find(matches);
  const step = (message, table, stage, mode = 0) => {
    const { sdkmessageid } = rowOf('sdkmessage', (row) => row.name === message);
    const filter = rowOf(
      'sdkmessagefilter',
      (row) => row.sdkmessageid === sdkmessageid && row.primaryobjecttypecode === table,
    );
    return f.request('POST', '/sdkmessageprocessingsteps', {
      ...{ name: `${message} ${stage}/${mode}`, stage, mode, rank: 1 },
      'sdkmessageid@odata.bind': `/sdkmessages(${sdkmessageid})`,
      ...(table && { 'sdkmessagefilterid@odata.bind': `/sdkmessagefilters(${filter.sdkmessagefilterid})` }),
      'eventhandler_plugintype@odata.bind': `/plugintypes(${TYPE})`,
    });
  };
  const image = (stepId, imagetype, messagepropertyname, attributes) =>
    f.request('POST', '/sdkmessageprocessingstepimages', {
      ...{ name: `image${imagetype}`, entityalias: `image${imagetype}`, imagetype, messagepropertyname, attributes },
      'sdkmessageprocessingstepid@odata.bind': `/sdkmessageprocessingsteps(${stepId})`,
    });
  const caller = f.store.tableRows('systemuser').find((user) => user.applicationid);
  const soap = (bodyText) =>
    handleSoap(
      {
        ...{ method: 'POST', headers: {}, user: caller, caller, origin: f.server.origin, version: 'v9.2', bodyText },
        identity: { admin: true, id: caller.systemuserid, systemUserId: caller.systemuserid },
      },
      f.api,
    );
  return { ...f, backend, step, image, soap, events: () => seen.splice(0) };
}
