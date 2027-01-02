// What environment variables and site settings are used for: the names of the settings, fields and code variables that take
// a value from them. A value that fills an API key is a secret, whatever its own name is.
import fs from 'node:fs/promises';
import { sourceRecordId } from './source-record-id.mjs';

const lower = (value) => String(value ?? '').toLowerCase();
// A name in code or markup stands in quotes, or as the content of an element.
const NAMED = /["'`>]([^"'`<>\n]{1,256})(?=["'`<])/g;
// What the text before a name gives the value to: apiKey = ..., "ApiKey": ..., <ApiKey>.
const RECEIVER = /(?<![\w$.-])([\w$.-]{1,128})["']?\]?\s{0,8}(?:=(?![=>])|:|>)/g;
// The arguments of a call before a name: headers.append("x-api-key", ...).
const ARGUMENT = /[(,]\s{0,8}["'`]([\w$.-]{1,128})["'`]\s{0,8}(?=,)/g;
const MAX_STATEMENT = 300;

/** A collector: `add(name, use)` for known names only, and `uses`, the result by lower-case name. */
function collector(names) {
  const uses = new Map([...names].map((name) => [lower(name), new Set()]));
  return { uses, has: (name) => uses.has(lower(name)), add: (name, use) => uses.get(lower(name))?.add(String(use)) };
}

/** The uses in code or markup: what stands before the name in the same statement. */
function addTextUses({ has, add }, text) {
  for (const match of text.matchAll(NAMED)) {
    if (!has(match[1])) continue;
    const before = text.slice(Math.max(0, match.index - MAX_STATEMENT), match.index + 1);
    const statement = before.slice(Math.max(...[';', '\n', ','].map((end) => before.lastIndexOf(end))) + 1);
    for (const [, receiver] of statement.matchAll(RECEIVER)) add(match[1], receiver);
    const call = before.slice(Math.max(...[';', '\n'].map((end) => before.lastIndexOf(end))) + 1);
    for (const [, argument] of call.matchAll(ARGUMENT)) add(match[1], argument);
  }
}

/** The parameters of a flow that take their value from a variable: the name of the parameter to that of the variable. */
function flowParameters(definition) {
  const found = new Map();
  const visit = (value) => {
    if (!value || typeof value !== 'object') return;
    for (const [name, item] of Object.entries(value)) {
      if (typeof item?.metadata?.schemaName === 'string') found.set(lower(name), item.metadata.schemaName);
      visit(item);
    }
  };
  visit(definition);
  return found;
}

/** The uses in JSON: the field that holds the name, the field `name` beside it, and the action whose input it is. */
function addJsonUses(collected, root) {
  const parameters = flowParameters(root);
  const addText = (text, receivers) => {
    const names = [...`"${text}"`.matchAll(NAMED)].flatMap(([, name]) =>
      [name, parameters.get(lower(name)) ?? []].flat(),
    );
    for (const name of names) for (const receiver of receivers) collected.add(name, receiver);
    addTextUses(collected, text);
  };
  const visit = (value, receivers) => {
    if (typeof value === 'string') addText(value, receivers);
    if (!value || typeof value !== 'object') return;
    const named = typeof value.name === 'string' ? [value.name] : [];
    for (const [field, item] of Object.entries(value)) {
      const own = Array.isArray(value) ? receivers : [field, ...named];
      visit(item, field === 'inputs' ? [...own, ...receivers.slice(0, 1)] : own);
    }
  };
  visit(root, []);
}

/** The value of a text that is JSON, or undefined for code and markup. */
function jsonOf(text) {
  if (!/^\s*[[{]/.test(text)) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function addUses(collected, text) {
  if (typeof text !== 'string' || !text) return;
  const json = jsonOf(text);
  if (json === undefined) addTextUses(collected, text);
  else addJsonUses(collected, json);
}

/**
 * What each of `names` (variables and settings) is used for, as a map of the lower-case name to a set of names. `bindings`
 * are pairs of a setting and the variable that gives it its value, `texts` the code and configuration that can name them,
 * `secrets` the variables of the secret type, and `known` the uses that another call found. What a setting is used for
 * counts for its variable, and the other way round.
 */
export function valueUses(names, { bindings = [], texts = [], secrets = [], known = new Map() }) {
  const collected = collector([...names, ...bindings.flat(), ...secrets, ...known.keys()]);
  for (const [name, found] of known) for (const use of found) collected.add(name, use);
  for (const name of secrets) collected.add(name, 'secret');
  for (const text of texts) addUses(collected, text);
  const { uses } = collected;
  for (const [setting, variable] of bindings) uses.get(lower(variable)).add(setting);
  for (const [setting, variable] of bindings)
    for (const use of uses.get(lower(setting))) uses.get(lower(variable)).add(use);
  for (const [setting, variable] of bindings)
    for (const use of uses.get(lower(variable))) uses.get(lower(setting)).add(use);
  return uses;
}

/** The settings of an imported portal with the name of the variable that each takes its value from. */
export function boundPairs(boundSettings, variables) {
  const byId = new Map(variables.map((name) => [sourceRecordId('environmentvariabledefinition', name), name]));
  return Object.entries(boundSettings ?? {}).flatMap(([setting, target]) => {
    const { id, schemaName } = typeof target === 'string' ? { id: target } : target;
    const variable = byId.get(lower(id)) ?? schemaName ?? id;
    return variable ? [[setting, variable]] : [];
  });
}

/** The texts of an export and its Solutions in which a variable or a setting can be named. */
export async function usingTexts({ portal, layers = [] }) {
  const [{ portalTexts }, { importOperationWorkflows }, { importSolutionPlugins }, { stepConstructorSettings }] =
    await Promise.all([
      import('./undefined-bindings.mjs'),
      import('./exported-operations.mjs'),
      import('./solution-plugin-metadata.mjs'),
      import('./plugin-constructor-configuration.mjs'),
    ]);
  const flows = [...(await importOperationWorkflows(layers)).values()];
  const files = (portal?.serverLogics ?? []).flatMap(({ file }) => file ?? []);
  return [
    ...flows.map(({ definition }) => JSON.stringify(definition)),
    ...importSolutionPlugins(layers).steps.map((step) => stepConstructorSettings(step).unsecureConfiguration),
    ...(await Promise.all(files.map((file) => fs.readFile(file, 'utf8').catch(() => null)))),
    ...(portal ? [...portalTexts(portal)].map(([, , text]) => text) : []),
  ];
}
