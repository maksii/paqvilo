// Which .cs files a plug-in project compiles, as far as its files tell without running MSBuild. The project is read with the
// Directory.Build.props and .targets above it and the files they import. A file is `yes`, `no`, or `maybe` when a condition
// or a value that only a build knows decides about it. No target runs and nothing is written.
import fs from 'node:fs';
import path from 'node:path';
import { parseSolutionXml } from './solution-xml.mjs';

const MAX_PROJECT_BYTES = 4 * 1024 * 1024;
const MAX_IMPORTS = 200;
const slashes = (text) => text.replaceAll('\\', '/');
const unresolved = (text) => /[$@%]\(/.test(text);
const own = Object.hasOwn;

/** The bytes of a file of at most `limit` bytes. Size and content come from one open file, also when another one replaces it. */
export function readBounded(file, limit) {
  const opened = fs.openSync(file, 'r');
  try {
    if (fs.fstatSync(opened).size > limit) throw new Error(`${file} is larger than ${limit} bytes`);
    return fs.readFileSync(opened);
  } finally {
    fs.closeSync(opened);
  }
}

function readXml(file) {
  return parseSolutionXml(
    readBounded(file, MAX_PROJECT_BYTES)
      .toString('utf8')
      .replace(/^\uFEFF/, ''),
    { recover: true },
  );
}

function fileAbove(name, folder) {
  for (let current = path.resolve(folder); ; current = path.dirname(current)) {
    const file = path.join(current, name);
    if (fs.existsSync(file)) return file;
    if (path.dirname(current) === current) return null;
  }
}

// `**/` matches any folders, `*` and `?` stay inside one. MSBuild ignores case.
const GLOB = { '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' };
function glob(pattern) {
  const text = pattern.replace(/\*\*\/|\*\*|[*?]|[\\^$.+()[\]{}|]/g, (part) =>
    own(GLOB, part) ? GLOB[part] : `\\${part}`,
  );
  const expression = new RegExp(`^${text}$`, 'i');
  return (file) => expression.test(slashes(file));
}
// `../Common/**/*.cs` compiles files below `../Common`.
const fixedPart = (item) => {
  const parts = item.split('/');
  const pattern = parts.findIndex((part) => /[*?]/.test(part));
  return pattern < 0 ? item : [...parts.slice(0, pattern), ''].join('/');
};

// The parts of the .NET SDK and of Visual Studio that every project imports. They add no source of the project.
const TOOLSET = /^\$\((?:MSBuild(?:Tools|Bin|SDKs|Extensions|FrameworkTools)\w*|VSToolsPath|VCTargetsPath)\)/i;
const FILE_ABOVE = /^\$\(\[MSBuild\]::GetPathOfFileAbove\(([^,()]*)(?:,(.*))?\)\)$/i;
const argumentOf = (text) => text?.trim().replaceAll(/^'|'$/g, '');
const EXISTS = /^(!?)\s*exists\s*\(\s*'([^']*)'\s*\)$/i;
const COMPARISON = /^'([^']*)'\s*([!=]=)\s*'([^']*)'$/;

class Evaluation {
  constructor(file) {
    this.file = file;
    this.folder = path.dirname(file);
    this.properties = new Map(); // lower-case name -> value, or null when only a build knows it
    this.names = [path.basename(file, path.extname(file))];
    this.pending = []; // item groups, evaluated once every property is known
    this.items = []; // Compile operations in the order MSBuild applies them
    this.references = [];
    this.shared = []; // the folders of .projitems files that list no item
    this.open = null; // an import that could not be read: it may take sources away
    this.complete = true; // false when a reference cannot be followed
    this.imported = new Set();
    this.sdk = false;
  }

  expand(text, from) {
    const builtIn = {
      msbuildthisfiledirectory: path.dirname(from) + '/',
      msbuildthisfile: path.basename(from),
      msbuildprojectdirectory: this.folder,
      msbuildprojectname: path.basename(this.file, path.extname(this.file)),
      msbuildprojectfile: path.basename(this.file),
    };
    return slashes(text.trim())
      .replace(/\$\((\w+)\)/g, (token, name) => {
        const key = name.toLowerCase();
        return slashes(builtIn[key] ?? this.properties.get(key) ?? token);
      })
      .replace(/%([\da-f]{2})/gi, (_token, hex) => String.fromCodePoint(Number.parseInt(hex, 16)));
  }

  /** true, false, or null when only a build can tell. */
  condition(text, from, property) {
    const condition = text?.trim();
    if (!condition) return true;
    const exists = EXISTS.exec(condition);
    if (exists) {
      const file = this.expand(exists[2], from);
      if (unresolved(file) || (!path.isAbsolute(file) && path.dirname(from) !== this.folder)) return null;
      return fs.existsSync(path.resolve(this.folder, file)) !== (exists[1] === '!');
    }
    const comparison = COMPARISON.exec(condition);
    if (!comparison) return null;
    const [, left, operator, right] = comparison;
    // `<X Condition="'$(X)' == ''">` is the default of a property nothing has set.
    const ownDefault = operator === '==' && !right && left.toLowerCase() === `$(${property?.toLowerCase()})`;
    if (ownDefault && !this.properties.has(property.toLowerCase())) return true;
    const [a, b] = [left, right].map((side) => this.expand(side, from).toLowerCase());
    return unresolved(a) || unresolved(b) ? null : (a === b) === (operator === '==');
  }

  setProperty(node, from, maybe) {
    const holds = this.condition(node.attrs.Condition, from, node.name);
    if (holds === false) return;
    const key = node.name.toLowerCase();
    const value = this.expand(node.text, from);
    const certain = holds && !maybe;
    if (key === 'assemblyname' && value) this.names = certain ? [value] : [...this.names, value];
    // `$(DefaultItemExcludes);Samples/**` extends a value the SDK sets.
    const known = key === 'defaultitemexcludes' ? value.replaceAll(/\$\(DefaultItemExcludes\)/gi, '') : value;
    if (!certain && this.properties.get(key) === known) return;
    this.properties.set(key, certain && !unresolved(known) ? known : null);
  }

  importFile(node, from, maybe) {
    if (node.attrs.Sdk) {
      this.sdk = true;
      return;
    }
    const text = String(node.attrs.Project ?? '').trim();
    if (TOOLSET.test(text)) return;
    const above = FILE_ABOVE.exec(text);
    const start = above && this.expand(argumentOf(above[2]) || '$(MSBuildThisFileDirectory)', from);
    const target = above && !unresolved(start) ? fileAbove(argumentOf(above[1]), start) : this.expand(text, from);
    if (above && !target) return;
    if (/\.projitems$/i.test(target)) return this.importShared(target, from, maybe);
    if (unresolved(target) || /[*?]/.test(target)) this.open ??= text;
    else this.readImport(path.resolve(path.dirname(from), target), text, maybe);
  }

  // A shared project (.projitems) names its files, or compiles the files beside it.
  importShared(target, from, maybe) {
    if (unresolved(target)) {
      this.complete = false;
      return;
    }
    const file = path.resolve(path.dirname(from), target),
      before = this.items.length;
    if (fs.existsSync(file)) this.readImport(file, target, maybe);
    if (this.items.length === before) this.shared.push({ folder: path.dirname(file), maybe });
  }

  readImport(file, text, maybe) {
    if (this.imported.has(file)) return;
    this.imported.add(file);
    try {
      if (this.imported.size > MAX_IMPORTS) throw new Error('too many imports');
      this.visitAll(readXml(file).children, file, maybe);
    } catch {
      this.open ??= text;
    }
  }

  addItem(node, from, maybe) {
    const list = (attribute) =>
      String(node.attrs[attribute] ?? '')
        .split(';')
        .map((item) => this.expand(item, from))
        .filter(Boolean);
    if (node.name === 'ProjectReference') {
      const paths = list('Include');
      if (paths.some(unresolved)) this.complete = false;
      this.references.push(...paths.map((item) => ({ file: path.resolve(this.folder, item), maybe })));
      return;
    }
    const include = list('Include');
    if (include.some((item) => item.includes('$('))) this.complete = false;
    if (include.length) this.items.push({ kind: 'include', patterns: include, exclude: list('Exclude'), maybe });
    const remove = list('Remove');
    if (remove.length) this.items.push({ kind: 'remove', patterns: remove, exclude: [], maybe });
  }

  // MSBuild evaluates every property before the first item, so item groups wait.
  visitAll(nodes, from, maybe = false) {
    for (const node of nodes) this.visit(node, from, maybe);
  }

  visit(node, from, inherited) {
    if (node.name === 'ItemGroup') {
      this.pending.push({ node, from, maybe: inherited });
      return;
    }
    if (node.name === 'Target') {
      const groups = node.children.filter(({ name }) => name === 'ItemGroup');
      return this.visitAll(groups, from, true);
    }
    const holds = this.condition(node.attrs.Condition, from);
    if (holds === false) return;
    const maybe = inherited || holds === null || ['When', 'Otherwise'].includes(node.name);
    if (node.name === 'PropertyGroup') for (const property of node.children) this.setProperty(property, from, maybe);
    else if (node.name === 'Import') this.importFile(node, from, maybe);
    else this.visitAll(node.children, from, maybe);
  }

  addItems({ node, from, maybe }) {
    for (const item of [node, ...node.children.filter(({ name }) => /^(?:Compile|ProjectReference)$/.test(name))]) {
      const holds = this.condition(item.attrs.Condition, from);
      if (item === node && holds === false) return;
      if (item === node) maybe ||= holds === null;
      else if (holds !== false) this.addItem(item, from, maybe || holds === null);
    }
  }

  run() {
    const { attrs: project, children: nodes } = readXml(this.file);
    const imports = nodes.filter(({ name }) => name === 'Import').map(({ attrs }) => String(attrs.Project ?? ''));
    this.sdk = Boolean(project.Sdk) || nodes.some(({ name, attrs }) => name === 'Sdk' || attrs.Sdk);
    const directory = (file, marker) => {
      const found = this.sdk || imports.some((item) => marker.test(item)) ? fileAbove(file, this.folder) : null;
      if (found) this.readImport(found, file, false);
    };
    directory('Directory.Build.props', /Microsoft\.Common\.props/i);
    // The SDK adds its default files after these props: a Remove in them takes nothing away.
    this.pending.push(null);
    this.visitAll(nodes, this.file);
    directory('Directory.Build.targets', /Microsoft\.(?:CSharp|Common)\.targets/i);
    for (const group of this.pending) {
      if (group) this.addItems(group);
      else this.items.push({ kind: 'default' });
    }
    return this;
  }
}

const settingOf = (properties, name) => {
  if (!properties.has(name)) return 'yes';
  const value = properties.get(name);
  if (value === null) return 'maybe';
  return value.toLowerCase() === 'false' ? 'no' : 'yes';
};
// The weaker of two answers.
const both = (left, right) => ['no', 'maybe', 'yes'].find((state) => state === left || state === right);

function defaultState({ sdk, properties, items }) {
  // A project without the SDK lists its files. One that lists none is read as an SDK project.
  if (!sdk && items.some(({ kind }) => kind === 'include')) return 'no';
  return both(settingOf(properties, 'enabledefaultitems'), settingOf(properties, 'enabledefaultcompileitems'));
}

function matcher(folder, patterns) {
  const known = patterns.filter((item) => !unresolved(item)).map((item) => glob(slashes(path.resolve(folder, item))));
  const open = known.length < patterns.length;
  return (file) => {
    if (known.some((matches) => matches(file))) return 'yes';
    return open ? 'maybe' : 'no';
  };
}

/** `state(file, isDefault)`: whether the project compiles the file. `isDefault` marks a candidate of the default pattern. */
function compiledState(evaluation) {
  const { folder, properties, items, open } = evaluation;
  const initial = defaultState(evaluation);
  const excludes = properties.get('defaultitemexcludes');
  const patternsOf = (text) =>
    text
      .split(';')
      .map((item) => item.trim())
      .filter(Boolean);
  const excluded = excludes === null ? () => 'maybe' : matcher(folder, patternsOf(excludes ?? ''));
  const less = { no: 'yes', maybe: 'maybe', yes: 'no' };
  const defaultFile = (file, state, isDefault) => (isDefault ? both(initial, less[excluded(file)]) : state);
  const operations = items.map(({ kind, patterns, exclude, maybe }) => {
    if (kind === 'default') return defaultFile;
    const matches = matcher(folder, patterns),
      without = matcher(folder, exclude);
    const target = kind === 'include' ? 'yes' : 'no';
    return (file, state) => {
      const hit = both(matches(file), less[without(file)]);
      if (hit === 'no' || state === target) return state;
      return hit === 'yes' && !maybe ? target : 'maybe';
    };
  });
  return (file, isDefault) => {
    let state = 'no';
    for (const operation of operations) state = operation(file, state, isDefault);
    return open ? both(state, 'maybe') : state;
  };
}

/**
 * `{ file, folder, names, references: [{ file, maybe }], links: [path], shared: [{ folder, maybe }], state, complete }`.
 * `links` are the files and folders outside the default pattern that an item names.
 */
export function readPluginProject(file) {
  const evaluation = new Evaluation(file).run();
  const { folder, items, shared, complete, references } = evaluation;
  return {
    file,
    folder,
    names: [...new Set(evaluation.names)],
    references,
    links: items
      .filter(({ kind }) => kind === 'include')
      .flatMap(({ patterns }) => patterns.filter((item) => !unresolved(item)))
      .map((item) => path.resolve(folder, fixedPart(item))),
    shared,
    state: compiledState(evaluation),
    complete,
  };
}
