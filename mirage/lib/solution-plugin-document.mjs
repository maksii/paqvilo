import { describedIn, parseSolutionXml } from './solution-xml.mjs';
import { requiredArgument } from './required-argument.mjs';
import { recordStepConstructorSettings } from './plugin-constructor-configuration.mjs';

const canonical = (value) =>
  String(value ?? '')
    .trim()
    .replace(/[{}]/g, '')
    .toLowerCase();
export { canonical as canonicalPluginKey };
const nodes = (node, name) => {
  if (!node) return [];
  return [
    ...(node.name?.toLowerCase() === name.toLowerCase() ? [node] : []),
    ...(node.children ?? []).flatMap((child) => nodes(child, name)),
  ];
};
const child = (node, name) => node?.children?.find((item) => item.name.toLowerCase() === name.toLowerCase());
const attr = (node, name) =>
  node?.attrs?.[Object.keys(node.attrs ?? {}).find((key) => key.toLowerCase() === name.toLowerCase())];
const text = (node, name) => child(node, name)?.text.trim();
const value = (node, name) => text(node, name) || attr(node, name);
// The class alone, also when a file writes the assembly-qualified name.
const typeNameOf = (type) => (value(type, 'TypeName') || value(type, 'Name') || '').split(',')[0].trim();
const lookupId = (node, name) => canonical(value(node, name) || text(child(node, name), name));
const lookupName = (node, name) => text(child(node, name), 'Name');
function numeric(value) {
  if (value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isInteger(number) ? number : null;
}

function pluginStepEventHandlerOnly(step, serviceEndpointId, handlerType, handlerId) {
  return (
    !serviceEndpointId &&
    !lookupId(step, 'PluginTypeId') &&
    !value(step, 'PluginTypeName') &&
    !lookupName(step, 'EventHandler') &&
    !['4602', 'plugintype'].includes(handlerType) &&
    Boolean(handlerId)
  );
}

function pluginStepImages(step) {
  return nodes(step, 'SdkMessageProcessingStepImage').map((image) => ({
    name: value(image, 'Name') || '',
    alias: value(image, 'EntityAlias') || '',
    type: numeric(value(image, 'ImageType')),
    ...(value(image, 'MessagePropertyName') ? { messagePropertyName: value(image, 'MessagePropertyName') } : {}),
    attributes: String(value(image, 'Attributes') ?? '')
      .split(',')
      .map(canonical)
      .filter(Boolean),
  }));
}

function pluginStepConfiguration(step) {
  return child(step, 'Configuration') || attr(step, 'Configuration') !== undefined
    ? { unsecureConfiguration: child(step, 'Configuration')?.text ?? attr(step, 'Configuration') }
    : {};
}

function pluginStepFact(step) {
  const id = canonical(value(step, 'SdkMessageProcessingStepId'));
  if (!id) return null;
  const filter = child(step, 'SdkMessageFilterId');
  const primary = canonical(
    value(step, 'PrimaryEntity') ||
      value(step, 'PrimaryEntityName') ||
      value(step, 'PrimaryEntityTypeCode') ||
      value(step, 'PrimaryObjectTypeCode') ||
      value(filter, 'PrimaryObjectTypeCode'),
  );
  const messageFilterId = lookupId(step, 'SdkMessageFilterId') || null;
  const unfiltered =
    (primary === 'none' ||
      Boolean(filter && !messageFilterId && !(filter.text ?? '').trim() && !filter.children?.length)) &&
    !messageFilterId;
  // EventHandler is polymorphic (sdkmessageprocessingstep.eventhandler targets plugintype or serviceendpoint). A service
  // endpoint handler is named by ServiceEndpointId or by EventHandlerTypeCode 4618 (serviceendpoint); an EventHandler with no
  // plug-in type facts is resolved by importSolutionPlugins. The exported element names of a service endpoint step are a guess.
  const handlerType = String(value(step, 'EventHandlerTypeCode') ?? '')
    .trim()
    .toLowerCase();
  const handlerId = lookupId(step, 'EventHandler') || null;
  const serviceEndpointId =
    lookupId(step, 'ServiceEndpointId') ||
    (['4618', 'serviceendpoint'].includes(handlerType) ? handlerId : null) ||
    null;
  return recordStepConstructorSettings(
    {
      id,
      name: value(step, 'Name') || id,
      ...describedIn(step),
      typeId: lookupId(step, 'PluginTypeId') || (serviceEndpointId ? null : handlerId),
      serviceEndpointId,
      eventHandlerOnly: pluginStepEventHandlerOnly(step, serviceEndpointId, handlerType, handlerId),
      typeName:
        value(step, 'PluginTypeName') || lookupName(step, 'PluginTypeId') || lookupName(step, 'EventHandler') || null,
      messageId: lookupId(step, 'SdkMessageId') || null,
      message: value(step, 'SdkMessageName') || lookupName(step, 'SdkMessageId') || value(step, 'MessageName') || null,
      entity: primary && primary !== 'none' ? primary : null,
      messageFilterId,
      unfiltered,
      stage: numeric(value(step, 'Stage')),
      rank: numeric(value(step, 'Rank')),
      mode: numeric(value(step, 'Mode')),
      supportedDeployment: numeric(value(step, 'SupportedDeployment')),
      ...(numeric(value(step, 'CustomizationLevel')) != null
        ? { customizationLevel: numeric(value(step, 'CustomizationLevel')) }
        : {}),
      enabled: numeric(value(step, 'StateCode') ?? '0') === 0,
      // Verbatim tokens (native refuses a padded one, and the row keeps the Solution's case); the runtime matcher canonicalises.
      filteringAttributes: String(value(step, 'FilteringAttributes') ?? '')
        .split(',')
        .filter((item) => item !== ''),
      impersonatingUserId: lookupId(step, 'ImpersonatingUserId') || null,
      ...(lookupId(step, 'SdkMessageProcessingStepSecureConfigId')
        ? { secureConfigurationId: lookupId(step, 'SdkMessageProcessingStepSecureConfigId') }
        : {}),
      images: pluginStepImages(step),
    },
    pluginStepConfiguration(step),
  );
}

// An activated classic custom process action (workflow Category 3) defines its own SDK message: the Workflow file names its
// SdkMessageId and UniqueName, and the message is <publisher prefix>_<UniqueName>, so its name is completed per layer.
function customProcessActionMessage(root) {
  if (root.name !== 'Workflow' || numeric(value(root, 'Category')) !== 3) return null;
  const id = canonical(value(root, 'SdkMessageId')),
    uniqueName = value(root, 'UniqueName');
  if (!id || !uniqueName) return null;
  return { id, name: null, customProcessAction: { uniqueName, primaryEntity: value(root, 'PrimaryEntity') ?? null } };
}

function pluginMessageFacts(root) {
  const messages = [],
    messageFilters = [];
  for (const message of nodes(root, 'SdkMessage')) {
    const id = canonical(value(message, 'SdkMessageId')),
      name = value(message, 'Name');
    const availability = numeric(value(message, 'Availability'));
    if (id && name) messages.push({ id, name, ...([0, 1, 2].includes(availability) ? { availability } : {}) });
  }
  const processAction = customProcessActionMessage(root);
  if (processAction) messages.push(processAction);
  for (const filter of nodes(root, 'SdkMessageFilter')) {
    const id = canonical(value(filter, 'SdkMessageFilterId')),
      messageId = lookupId(filter, 'SdkMessageId'),
      entity = canonical(value(filter, 'PrimaryObjectTypeCode')),
      availability = numeric(value(filter, 'Availability'));
    if (id && messageId && entity && [0, 1, 2].includes(availability))
      messageFilters.push({ id, messageId, entity, availability });
  }
  return { messages, messageFilters };
}

function pluginAssemblyFacts(root) {
  const assemblies = [],
    types = [];
  for (const assembly of nodes(root, 'PluginAssembly')) {
    const id = canonical(value(assembly, 'PluginAssemblyId'));
    if (!id) continue;
    const fullName = value(assembly, 'FullName') ?? null;
    assemblies.push({
      id,
      name: value(assembly, 'Name') ?? fullName?.split(',')[0].trim() ?? '',
      fullName,
      version: value(assembly, 'Version') ?? /(?:^|,)\s*Version=([^,]+)/i.exec(fullName ?? '')?.[1] ?? null,
      isolationMode: numeric(value(assembly, 'IsolationMode')),
      sourceType: numeric(value(assembly, 'SourceType')),
      binaryPath: value(assembly, 'FileName') ?? null,
      ...describedIn(assembly),
    });
    for (const type of nodes(assembly, 'PluginType')) {
      const typeId = canonical(value(type, 'PluginTypeId'));
      if (typeId)
        types.push({
          id: typeId,
          assemblyId: id,
          name: typeNameOf(type),
          friendlyName: value(type, 'FriendlyName') ?? null,
        });
    }
  }
  return { assemblies, types };
}

function appendRootPluginTypes(root, types) {
  for (const type of nodes(root, 'PluginType')) {
    const id = canonical(value(type, 'PluginTypeId'));
    if (id && !types.some((item) => item.id === id))
      types.push({
        id,
        assemblyId: lookupId(type, 'PluginAssemblyId') || null,
        name: typeNameOf(type),
        friendlyName: value(type, 'FriendlyName') ?? null,
      });
  }
}

/** Facts only. Configuration values are not indexed or exposed; DLLs and .NET code are never read or executed. */
export function parsePluginDocument(
  xml = requiredArgument('parsePluginDocument(xml)', 'the text of an exported plug-in XML document'),
) {
  return pluginDocumentFacts(parseSolutionXml(xml));
}

export function pluginDocumentFacts(root) {
  const { messages, messageFilters } = pluginMessageFacts(root);
  const { assemblies, types } = pluginAssemblyFacts(root),
    steps = [];
  appendRootPluginTypes(root, types);
  for (const step of nodes(root, 'SdkMessageProcessingStep')) {
    const fact = pluginStepFact(step);
    if (fact) steps.push(fact);
  }
  return { assemblies, types, steps, messages, ...(messageFilters.length ? { messageFilters } : {}) };
}
