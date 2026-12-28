// The platform's managed properties (ManagedPropertyDefinitions, type ManagedPropertyMetadata). They are organization
// metadata no export holds: state.dataverse.managedProperties carries the organization's list as the service answers it;
// without one the platform's own properties answer, with their ids, names, types and error codes and without label text.
// Evidence: live open43 managed.*, open42 miss.managed.*.
import { DataError } from './data-error.mjs';

// [MetadataId, LogicalName, ManagedPropertyType, Operation, IsGlobalForOperation, EvaluationPriority, IsPrivate, ErrorCode,
// EnablesEntityName, EnablesAttributeName, major and minor IntroducedVersion], in the order the service lists them.
// prettier-ignore
const PLATFORM_ROWS = [
  ['e2548abc-1b4a-11df-988f-00155da18b00', 'iscustomizable', 'Operation', 'Update', false, 'High', false, -2147160026, null, null, '5.0'],
  ['496fcd98-4140-41d0-9d34-05172956e730', 'ismappable', 'Custom', 'None', false, 'None', true, -2147160026, null, null, '5.0'],
  ['6c7a47b7-ec23-4f18-93e1-0c31d4797e3d', 'canmodifyduplicatedetectionsettings', 'Attribute', 'Update', false, 'Normal', true, -2147160026, 'Entity', 'isduplicatechecksupported', '5.0'],
  ['01deee0d-008d-40f8-9d63-1c948b9e3364', 'canmodifyauditsettings', 'Attribute', 'Update', false, 'Normal', true, -2147160026, 'Entity', 'isauditenabled', '5.0'],
  ['bff66cd3-dd4a-4180-9861-1f6692875e91', 'canchangetrackingbeenabled', 'Attribute', 'Update', false, 'Normal', false, -2147160026, 'Entity', 'changetrackingenabled', '7.1'],
  ['edc08a28-8864-4aa1-a415-31d0d3903ffb', 'canmodifymobileclientoffline', 'Attribute', 'Update', false, 'Normal', true, -2147160026, 'Entity', 'isofflineinmobileclient', '8.0'],
  ['8232fcd0-e8d9-424f-96e8-395bcde37b18', 'canmodifyglobalfiltersettings', 'Attribute', 'Update', false, 'Normal', true, -2147160026, 'Attribute', 'isglobalfilterenabled', '8.0'],
  ['057b1f73-06c0-4801-a87a-4073d21502e9', 'canbeprimaryentityinrelationship', 'Custom', 'None', false, 'None', true, -2147160026, null, null, '5.0'],
  ['2476126e-2702-414d-bb41-441e2de128bc', 'isrenameable', 'Custom', 'Update', false, 'Normal', false, -2147160026, null, null, '5.0'],
  ['6ff7258c-ba1c-4502-b0c0-480741053a8d', 'canmodifymobileclientvisibility', 'Attribute', 'Update', false, 'Normal', true, -2147160026, 'Entity', 'isvisibleinmobileclient', '6.0'],
  ['118d0670-c89b-477e-b870-4bf73906801a', 'canberelatedentityinrelationship', 'Custom', 'None', false, 'None', true, -2147160026, null, null, '5.0'],
  ['4a715477-77b1-4417-bd56-4c5c69414f59', 'iscustomizableanddeletable', 'Operation', 'UpdateDelete', false, 'High', false, -2147160026, null, null, '5.0'],
  ['3168e1a8-e874-4e08-b189-4e8e2c7d8a14', 'canmodifymobileclientreadonly', 'Attribute', 'Update', false, 'Normal', true, -2147160026, 'Entity', 'isreadonlyinmobileclient', '6.0'],
  ['20c7f17e-341c-4232-8450-557d187bd38f', 'canenablesynctoexternalsearchindex', 'Attribute', 'Update', false, 'Normal', false, -2147160026, 'Entity', 'synctoexternalsearchindex', '8.0'],
  ['261c6e52-5d07-4e9c-8b08-59efc1ab0da5', 'canmodifyrequirementlevelsettings', 'CustomEvaluator', 'Update', false, 'Normal', false, -2147160026, 'Attribute', 'attributerequiredlevelid', '5.0'],
  ['cda3a9b5-a16c-430d-abd0-5cc326dafdc8', 'canchangehierarchicalsettings', 'Attribute', 'Update', false, 'Normal', true, -2147160026, 'EntityRelationship', 'ishierarchical', '7.0'],
  ['86201634-e01e-40db-985c-60d9bc07a1e4', 'canbeinmanytomany', 'Custom', 'None', false, 'None', true, -2147160026, null, null, '5.0'],
  ['3219be23-b863-4aa9-b62e-64d9cc13fb83', 'canchangehierarchicalrelationship', 'Custom', 'Update', false, 'Normal', false, -2147160026, null, null, '7.0'],
  ['d97ca9c6-015c-4455-af1e-6541c10ae985', 'canoptimisticconcurrencyberequired', 'Attribute', 'None', false, 'Normal', true, -2147160026, 'Entity', 'isoptimisticconcurrencyrequired', '7.1'],
  ['672a6998-24ff-461a-8e2a-67249d91e08d', 'canmodifybehavior', 'Attribute', 'Update', false, 'Normal', false, -2147160026, 'Attribute', 'behavior', '7.1'],
  ['08b74d63-44df-4e48-9dcf-686f7c017e6a', 'cancreateforms', 'Custom', 'None', false, 'None', false, -2147160026, null, null, '5.0'],
  ['0c05a4a0-129e-4956-95db-70859d8cae1e', 'cancreateviews', 'Custom', 'None', false, 'None', false, -2147160026, null, null, '5.0'],
  ['39285938-20f2-45f5-9197-7d2d1cc8bc0e', 'canmodifymobilevisibility', 'Attribute', 'Update', false, 'Normal', true, -2147160026, 'Entity', 'isvisibleinmobile', '5.0'],
  ['a65a629c-476e-11df-82c0-8000600fe800', 'cancreateoptionvalue', 'Custom', 'None', false, 'None', false, -2147160026, null, null, '5.0'],
  ['17cf0770-3c53-11df-8e7b-8000600fe800', 'ismanaged', 'CustomEvaluator', 'UpdateDelete', true, 'Essential', true, 0, null, null, '5.0'],
  ['17cf0773-3c53-11df-8e7b-8000600fe800', 'isparentmanaged', 'CustomEvaluator', 'Create', true, 'Essential', true, 0, null, null, '5.0'],
  ['b053fc67-6668-4b6c-91da-8bcb11bae043', 'canmodifysearchsettings', 'CustomEvaluator', 'Update', false, 'Normal', true, -2147160026, 'Attribute', 'displaymask', '5.0'],
  ['b95f4150-064a-4abf-a418-9258faefde92', 'cancreatecharts', 'Custom', 'None', false, 'None', false, -2147160026, null, null, '5.0'],
  ['be2c0ba2-ee01-40d9-9725-9fff491f0cce', 'cancreateattributes', 'Custom', 'None', false, 'None', true, -2147160026, null, null, '5.0'],
  ['d09eab33-4f8a-4d65-8dd5-a3ccdd63df7e', 'canmodifyattributeauditsettings', 'Attribute', 'Update', false, 'Normal', true, -2147160026, 'Attribute', 'isauditenabled', '5.0'],
  ['111de884-8406-4306-b1ed-a6aa983ce60b', 'canmodifyqueuesettings', 'Attribute', 'Update', false, 'Normal', true, -2147160026, 'Entity', 'iscollaboration', '5.0'],
  ['008a6c98-0b82-497a-9067-b0789e529b14', 'canmodifymailmergesettings', 'Attribute', 'Update', false, 'Normal', true, -2147160026, 'Entity', 'ismailmergeenabled', '5.0'],
  ['ff0bbc8c-f0ea-41ef-bbfc-b3ea6dc64189', 'canmodifyconnectionsettings', 'Attribute', 'Update', false, 'Normal', true, -2147160026, 'Entity', 'isconnectionsenabled', '5.0'],
  ['c3f4aa69-d21b-41c0-8a27-b6af6a73df8c', 'canexternalchannelsbeenabled', 'Attribute', 'Update', false, 'Normal', true, -2147160026, 'Entity', 'isenabledforexternalchannels', '8.0'],
  ['78ef5e87-a229-493f-b097-d930e9ac7d4f', 'canmodifyissortablesettings', 'Attribute', 'Update', false, 'Normal', true, -2147160026, 'Attribute', 'issortableenabled', '8.0'],
  ['cde148d5-c962-4f16-93bb-e99e5a5814d1', 'iscomponentdeletionenabled', 'CustomEvaluator', 'Delete', true, 'Normal', false, -2147160014, null, null, '5.0'],
  ['168e143e-3de9-11df-875a-f4ce462d9b5d', 'isparentcustomizable', 'Custom', 'Create', false, 'High', false, 0, null, null, '5.0'],
  ['168e1447-3de9-11df-875a-f4ce462d9b5d', 'iscomponentcreationenabled', 'Custom', 'Create', false, 'High', false, 0, null, null, '5.0'],
  ['c5e80593-49c1-11df-8935-f4ce462d9b5d', 'isentityrelationshipcustomizable', 'Custom', 'None', false, 'None', false, -2147160026, null, null, '5.0'],
  ['d7574e6f-69d2-11df-a50e-f4ce462d9b5d', 'ishidden', 'Custom', 'None', false, 'None', true, 0, null, null, '5.0'],
  ['d7574e82-69d2-11df-a50e-f4ce462d9b5d', 'canbedeleted', 'Custom', 'None', false, 'None', false, 0, null, null, '5.0'],
  ['28e52031-7354-11df-a688-f4ce462d9b5d', 'canmodifyadditionalsettings', 'CustomEvaluator', 'Update', false, 'Normal', false, -2147160026, null, null, '5.0'],
  ['e93a5429-df16-4ed8-8f1c-fc0b0df8d939', 'canoptimisticconcurrencybeenabled', 'Attribute', 'None', false, 'Normal', true, -2147160026, 'Entity', 'isoptimisticconcurrencyenabled', '7.1'],
];
const COLUMNS = [
  'MetadataId',
  'LogicalName',
  'ManagedPropertyType',
  'Operation',
  'IsGlobalForOperation',
  'EvaluationPriority',
  'IsPrivate',
  'ErrorCode',
  'EnablesEntityName',
  'EnablesAttributeName',
  'IntroducedVersion',
];
const noLabel = () => ({ LocalizedLabels: [], UserLocalizedLabel: null });
const platformRow = (row) => ({
  ...Object.fromEntries(COLUMNS.map((name, index) => [name, row[index]])),
  IntroducedVersion: `${row.at(-1)}.0.0`,
  HasChanged: null,
  DisplayName: noLabel(),
  Description: noLabel(),
});

/** The managed properties of the organization: its list (state.dataverse.managedProperties), else the platform's. */
export const managedPropertyDefinitions = (held) => (Array.isArray(held) ? held : PLATFORM_ROWS.map(platformRow));

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const missing = (message) =>
  new DataError(message, 400, 'InvalidRequest', {
    innerCode: '0x8004024a',
    nosniff: true,
    repeatRequestId: true,
    platformName: 'MetadataNotFound',
    service: 'Microsoft.Crm.Sdk.Metadata.MetadataServiceProvider',
    serviceMessage: 'RetrieveManagedProperty',
  });

/**
 * The managed property a key names: a bare id, or a name that matches LogicalName exactly. A `MetadataId=` key is read as a
 * name too (live open43 managed.key.metadataId, .upper).
 */
export function managedPropertyOf(items, key) {
  const text = String(key).trim();
  if (GUID.test(text)) {
    const found = items.find((item) => String(item.MetadataId).toLowerCase() === text.toLowerCase());
    if (found) return found;
    throw missing(`The managed property with ManagedPropertyId = '${text}' was not found in the MetadataCache.`);
  }
  const name = text.replace(/^\s*\w+\s*=\s*/, '').replace(/^'(.*)'$/, '$1');
  const found = items.find((item) => item.LogicalName === name);
  if (found) return found;
  throw missing(`The managed property with a name = '${name}' was not found in the MetadataCache.`);
}
