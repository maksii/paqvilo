// What the source says about the options of the public functions: the names that each check lists, and the names that
// the function reads. The option tests compare both, so neither depends on the text of a refusal.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'espree';
import { sourceFiles } from './source-files.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const FUNCTION = /Function/;

// Follow options forwarded to other modules or passed through a spread. The optional third field is the parameter index.
const READERS = {
  'createPersonaBrowserContext(browser, options)': [['mirage/testing/runtime.mjs', 'launchPersonaSession']],
  'loadDevTargets(options)': [
    ['lense/config.mjs', 'loadCatalogue'],
    ['lense/config.mjs', 'resolveDevTargets', 1],
  ],
  'loadDevTargets(options, env, resolution)': [['lense/config.mjs', 'resolveDevTargets', 2]],
  'createSimulator(options)': [
    ['mirage/server.mjs', 'createPowerPagesSimulator'],
    ['mirage/lib/standalone-runtime.mjs', 'createStandaloneRuntime'],
  ],
  'preflight(options)': [
    ['mirage/lib/preflight.mjs', 'composePreflight'],
    ['mirage/lib/preflight.mjs', 'describeConfiguration'],
  ],
};

function visit(node, enter, ancestors = []) {
  enter(node, ancestors);
  const inside = [...ancestors, node];
  for (const child of Object.values(node).flat()) if (typeof child?.type === 'string') visit(child, enter, inside);
}

const modules = new Map();
function moduleOf(file) {
  if (modules.has(file)) return modules.get(file);
  const text = fs.readFileSync(file, 'utf8').replace(/^#!/, '//');
  const ast = parse(text, { ecmaVersion: 'latest', sourceType: 'module', range: true });
  const module = { file, text, ast, constants: new Map(), functions: new Map(), imports: new Map() };
  for (const statement of ast.body) {
    const declaration = statement.declaration ?? statement;
    if (declaration.type === 'FunctionDeclaration') module.functions.set(declaration.id.name, declaration);
    for (const { id, init } of declaration.declarations ?? []) if (id.name && init) module.constants.set(id.name, init);
    if (statement.type === 'ImportDeclaration' && statement.source.value.startsWith('.'))
      for (const { local, imported } of statement.specifiers)
        module.imports.set(local.name, [statement.source.value, imported?.name]);
  }
  modules.set(file, module);
  return module;
}

/** The value of a list as the module builds it, from its own constants and what it imports. */
async function evaluate(module, node) {
  const names = new Set();
  visit(node, ({ type, name }) => type === 'Identifier' && names.add(name));
  const scope = {};
  for (const name of names) {
    if (module.constants.has(name)) scope[name] = await evaluate(module, module.constants.get(name));
    else if (module.imports.has(name)) {
      const [specifier, exported] = module.imports.get(name);
      scope[name] = (await import(new URL(specifier, pathToFileURL(module.file))))[exported];
    }
  }
  return vm.runInNewContext(`(${module.text.slice(...node.range)})`, scope);
}

const patternOf = (parameter) => (parameter?.type === 'AssignmentPattern' ? parameter.left : parameter);
const keysOf = (pattern) =>
  pattern.properties
    .filter((item) => item.type === 'Property' && !item.computed)
    .map(({ key }) => key.name ?? key.value);
const holds = (node, name) => (node?.type === 'LogicalExpression' ? holds(node.left, name) : node?.name === name);

/** The names that a function reads from the parameter at `index`, also through functions of its module. */
function namesRead(module, declaration, index, seen = new Set()) {
  if (seen.has(declaration)) return [];
  seen.add(declaration);
  const parameter = patternOf(declaration.params[index]);
  if (parameter?.type === 'ObjectPattern') return keysOf(parameter);
  const { name } = parameter ?? {};
  const read = [];
  visit(declaration.body, (node) => {
    if (node.type === 'MemberExpression' && !node.computed && node.object.name === name) read.push(node.property.name);
    if (node.type === 'VariableDeclarator' && node.id.type === 'ObjectPattern' && holds(node.init, name))
      read.push(...keysOf(node.id));
    if (node.type !== 'CallExpression' || !module.functions.has(node.callee.name)) return;
    const at = node.arguments.findIndex((argument) => argument.name === name);
    if (at !== -1) read.push(...namesRead(module, module.functions.get(node.callee.name), at, seen));
  });
  return read;
}

/** The options argument of the function around a check, which may be the rest of a destructured parameter. */
function checkedParameter(ancestors, name) {
  const declaration = ancestors.findLast(({ type }) => FUNCTION.test(type));
  const index = declaration.params
    .map(patternOf)
    .findIndex((parameter) =>
      parameter.type === 'ObjectPattern'
        ? parameter.properties.some((item) => item.type === 'RestElement' && item.argument.name === name)
        : parameter.name === name,
    );
  return { declaration, index, rest: patternOf(declaration.params[index])?.type === 'ObjectPattern' };
}

function callText(module, node, ancestors) {
  if (typeof node.value === 'string') return node.value;
  let init = module.constants.get(node.name);
  for (const scope of ancestors.filter(({ type }) => FUNCTION.test(type)))
    visit(scope, ({ type, id, init: value }) => {
      if (type === 'VariableDeclarator' && id.name === node.name) init = value;
    });
  return init?.value;
}

const checkedFiles = (folder) =>
  sourceFiles(folder, ['mjs']).filter((file) =>
    /assertKnownOptions\b[^;]*known-options\.mjs/.test(fs.readFileSync(file, 'utf8')),
  );

async function readOptionLists() {
  const lists = new Map();
  for (const file of ['mirage', 'lense'].flatMap(checkedFiles)) {
    const module = moduleOf(file);
    const checks = [];
    visit(module.ast, (node, ancestors) => {
      if (node.type === 'CallExpression' && node.callee.name === 'assertKnownOptions') checks.push([node, ancestors]);
    });
    for (const [{ arguments: values }, ancestors] of checks) {
      const call = callText(module, values[0], ancestors);
      // The entries of additionalPortals have a call text of their own; the check of a parity plan names no call.
      if (!call?.includes('(')) continue;
      const { declaration, index, rest } = checkedParameter(ancestors, values[1].name ?? values[1].left?.name);
      const read = namesRead(module, declaration, index);
      for (const [reader, name, parameter = 0] of READERS[call] ?? []) {
        const host = moduleOf(path.join(root, reader));
        read.push(...namesRead(host, host.functions.get(name), parameter));
      }
      lists.set(
        call,
        Object.freeze({
          accepted: Object.freeze([...(await evaluate(module, values[2]))]),
          read: Object.freeze([...new Set(read)]),
          complete: rest,
        }),
      );
    }
  }
  return lists;
}

let known;
/**
 * By call, as in public-calls.mjs: `accepted` the names that its check lists, `read` the names that the function reads,
 * and `complete` when the function names every option it takes, so that a listed name it does not read is a mistake.
 *
 * The sources are read once per process and every caller gets the same lists: their entries are frozen, so a caller
 * that sorts or changes one copies it first.
 */
export function optionLists() {
  return (known ??= readOptionLists());
}
