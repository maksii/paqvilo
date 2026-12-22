// Custom process actions: a workflow definition of category 3 is a message of its own, <publisher prefix>_<UniqueName>,
// bound to its primary table or, for `none`, unbound (https://learn.microsoft.com/power-apps/developer/data-platform/workflow-custom-actions).
// An action takes the invocation path of a custom API without a main-operation plug-in, so it is described here as a
// customapi row with its parameters and response properties. Nothing is stored: the workflow row stays the only source, and
// its activation, change or deletion shows on the next read.
import { parseSolutionXml } from './solution-xml.mjs';

const CATEGORY_ACTION = 3;
const DEFINITION = 1;
const ACTIVATED = 1;
const XAML_LIMIT = 1024 * 1024;
// The .NET types of an action's arguments, as customapirequestparameter.type codes.
const ARGUMENT_TYPES = new Map([
  ['Boolean', 0],
  ['DateTime', 1],
  ['Decimal', 2],
  ['Entity', 3],
  ['EntityCollection', 4],
  ['EntityReference', 5],
  ['Double', 6],
  ['Int32', 7],
  ['Money', 8],
  ['OptionSetValue', 9],
  ['String', 10],
  ['Guid', 12],
]);
const ARGUMENT = /^(In|Out|InOut)Argument\((?:\w+:)?(\w+)\)$/;
const localName = (name) => name.slice(name.indexOf(':') + 1);
const attribute = (node, name) => Object.entries(node.attrs).find(([key]) => localName(key) === name)?.[1];
const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
const EMPTY = { requestParameters: [], responseProperties: [], hasSteps: false };

// One x:Property of the XAML root as { input, spec }, or null for one that is no argument: the designer's entity
// dictionaries, and the argument marked as the target, which is the bound record.
function argumentOf(node) {
  const [, direction, type] = ARGUMENT.exec(String(attribute(node, 'Type') ?? '').replaceAll(' ', '')) ?? [];
  const uniquename = attribute(node, 'Name');
  if (!uniquename || !ARGUMENT_TYPES.has(type)) return null;
  // <x:Property.Attributes><mxsw:ArgumentRequiredAttribute Value="True" />…
  const settings = node.children.flatMap((item) => item.children);
  const setting = (name) => {
    const found = settings.find((item) => localName(item.name) === `Argument${name}Attribute`);
    return found && attribute(found, 'Value');
  };
  if (same(setting('Target'), 'true')) return null;
  return {
    input: setting('Direction') ? same(setting('Direction'), 'input') : direction !== 'Out',
    spec: {
      uniquename,
      type: ARGUMENT_TYPES.get(type),
      logicalentityname: setting('Entity') || null,
      isoptional: !same(setting('Required'), 'true'),
    },
  };
}

const named = (node, name) => node.children.filter((item) => localName(item.name) === name);
const argumentsOf = (root) =>
  named(root, 'Members')
    .flatMap((members) => named(members, 'Property'))
    .map(argumentOf)
    .filter(Boolean);

/** The input arguments of a parsed action that name a row, which its steps read as InputEntities("<argument>#<table>"). */
export const rowArgumentsOf = (root) =>
  argumentsOf(root)
    .filter(({ input, spec }) => input && spec.type === ARGUMENT_TYPES.get('EntityReference'))
    .map(({ spec }) => spec.uniquename);

function signatureOf(xaml) {
  if (typeof xaml !== 'string' || !xaml.trim() || xaml.length > XAML_LIMIT) return EMPTY;
  let root;
  try {
    root = parseSolutionXml(xaml.replace(/^\uFEFF/, ''));
  } catch {
    return EMPTY;
  }
  const found = argumentsOf(root);
  return {
    requestParameters: found.filter((item) => item.input).map((item) => item.spec),
    responseProperties: found.filter((item) => !item.input).map((item) => item.spec),
    hasSteps: named(root, 'Workflow').some((body) => body.children.some((item) => !item.name.includes('.'))),
  };
}

// The parsed signature of each XAML text the store's actions have. Keyed by the text, so a text is parsed once whichever
// definition holds it; the texts no definition holds any more go when they outnumber the current ones.
const signatures = new WeakMap();
function cachedSignature(store, xaml) {
  if (!signatures.has(store)) signatures.set(store, new Map());
  const cache = signatures.get(store);
  if (!cache.has(xaml)) cache.set(xaml, signatureOf(xaml));
  return cache.get(xaml);
}
function dropOldSignatures(store, definitions) {
  const cache = signatures.get(store);
  if (!cache || cache.size <= 2 * definitions.length) return;
  const current = new Set(definitions.map((row) => row.xaml));
  for (const xaml of cache.keys()) if (!current.has(xaml)) cache.delete(xaml);
}

/** The message name of an exported action, or null: its unique name with the prefix of the Solution's publisher. */
export const processActionMessage = (fact, publisherPrefix) =>
  fact.category === CATEGORY_ACTION && fact.uniquename && publisherPrefix
    ? `${publisherPrefix}_${fact.uniquename}`
    : null;

/**
 * The custom process actions of the organization, each as a customapi row that carries its requestParameters and
 * responseProperties; `hasSteps` says its XAML holds designer steps. Only activated ones unless `drafts`.
 */
export function processActionRows(store, { drafts = false } = {}) {
  const names = store.state.dataverse?.processActionMessages ?? {};
  const definitions = store
    .tableRows('workflow')
    .filter((row) => Number(row.category) === CATEGORY_ACTION && Number(row.type) === DEFINITION);
  dropOldSignatures(store, definitions);
  return definitions
    .filter((row) => drafts || Number(row.statecode) === ACTIVATED)
    .map((row) => {
      const table = same(row.primaryentity, 'none') ? null : row.primaryentity || null;
      return {
        customapiid: row.workflowid,
        // A definition created in the organization already carries its prefix.
        uniquename: names[String(row.workflowid).toLowerCase()] ?? row.uniquename,
        name: row.name ?? null,
        bindingtype: table ? 1 : 0,
        boundentitylogicalname: table,
        isfunction: false,
        isprivate: false,
        allowedcustomprocessingsteptype: 2,
        ...cachedSignature(store, row.xaml),
      };
    })
    .filter((row) => row.uniquename);
}

/** Every message the organization defines itself: its custom APIs, then its activated custom process actions. */
export const customMessageRows = (store) => [...store.tableRows('customapi'), ...processActionRows(store)];

const childrenOf = (store, table, row) => {
  const id = (value) => String(value?.id ?? value ?? '').replace(/[{}]/g, '');
  return store.tableRows(table).filter((item) => same(id(item.customapiid), id(row.customapiid)));
};
/** The request parameters and the response properties of a customMessageRows row. */
export const messageParametersOf = (store, row) =>
  row.requestParameters ?? childrenOf(store, 'customapirequestparameter', row);
export const messagePropertiesOf = (store, row) =>
  row.responseProperties ?? childrenOf(store, 'customapiresponseproperty', row);
