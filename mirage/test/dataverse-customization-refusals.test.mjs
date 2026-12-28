// @test-kind observation: refusal texts and codes of the customization messages as one live organization answered them (single capture)
import test from 'node:test';
import assert from 'node:assert/strict';
import { install } from '../lib/dataverse-customization-messages.mjs';

// The operations install registers over a store with two invented-content standard tables and an evidenced metadata version.
function operations() {
  const ops = [];
  const table = (logicalName, entitySet) => ({ logicalName, entitySet, idColumn: `${logicalName}id`, fields: {} });
  const store = {
    state: {
      mappings: {
        contoso_gadget: table('contoso_gadget', 'contoso_gadgets'),
        sitemap: table('sitemap', 'sitemaps'),
        customcontroldefaultconfig: table('customcontroldefaultconfig', 'customcontroldefaultconfigs'),
      },
      tables: {},
    },
    observed: { webApiGlobalMetadataVersion: '4242' },
  };
  install({ store, registry: { register: (op) => ops.push(op) } });
  const find = (name, entity) => ops.find((op) => op.name === name && (!entity || op.entity === entity));
  return { find };
}
const refusal = (status, innerCode, message) => (error) => {
  assert.equal(error.status, status);
  assert.equal(error.details?.innerCode, innerCode);
  assert.equal(error.message, message);
  return true;
};
const empty = (table, message) =>
  `The '${message}' method does not support entities of type '${table}'. MessageProcessorCache returned MessageProcessor.Empty. `;

test('RetrieveUnpublished and RetrieveUnpublishedMultiple refuse the tables the platform has no processor for', async () => {
  const { find } = operations();
  await assert.rejects(
    find('RetrieveUnpublished', 'sitemap').handle({ target: { id: 'x' } }),
    refusal(400, '0x80040800', empty('sitemap', 'RetrieveUnpublished')),
  );
  await assert.rejects(
    find('RetrieveUnpublishedMultiple', 'customcontroldefaultconfig').handle({}),
    refusal(400, '0x80040800', empty('customcontroldefaultconfig', 'RetrieveUnpublishedMultiple')),
  );
});

test('ValidateUnpublished refuses a Target of a table other than mobileofflineprofile', async () => {
  const Target = { '@odata.type': 'Microsoft.Dynamics.CRM.contoso_gadget', contoso_gadgetid: 'x' };
  await assert.rejects(
    operations().find('ValidateUnpublished').handle({ body: { Target } }),
    refusal(400, '0x80040800', empty('contoso_gadget', 'Validate')),
  );
});

test('IsComponentCustomizable refuses component type 0 and UpdateRibbonClientMetadata needs the jobs workload', async () => {
  const { find } = operations();
  await assert.rejects(
    find('IsComponentCustomizable').handle({
      params: { ComponentId: '11111111-1111-4111-8111-111111111111', ComponentType: 0 },
    }),
    refusal(400, '0x80040216', 'Invalid component type provided 0'),
  );
  await assert.rejects(
    find('UpdateRibbonClientMetadata').handle({}),
    refusal(400, '0x80040203', 'jobsWorkloadHandlerContext'),
  );
});

test('RetrieveEntityRibbon refuses an unknown table through the lazy metadata cache', async () => {
  await assert.rejects(
    operations()
      .find('RetrieveEntityRibbon')
      .handle({ params: { EntityName: 'contoso_absent', RibbonLocationFilter: 'Form' } }),
    refusal(
      400,
      '0x80041102',
      "The entity with a name = 'contoso_absent' with namemapping = 'Logical' was not found in the MetadataCache.LazyDynamicMetadataCache with version 4242 and timestamp 4242",
    ),
  );
});
