// Which .cs files a plug-in project compiles, as far as its files tell without running MSBuild. The project is read with the
// Directory.Build.props and .targets above it and the files they import. A file is `yes`, `no`, or `maybe` when a condition
// or a value that only a build knows decides about it. No target runs and nothing is written.
import fs from 'node:fs';
import path from 'node:path';
import { parseSolutionXml } from './solution-xml.mjs';

const MAX_PROJECT_BYTES = 4 * 1024 * 1024;
const MAX_IMPORTS = 200;
/** The code of the error for a path outside the folder that a build may read. */
export const OUTSIDE_ROOT = 'OUTSIDE_ROOT';
const slashes = (text) => text.replaceAll('\\', '/');
const unresolved = (text) => /[$@%]\(/.test(text);
const own = Object.hasOwn;
/** Whether `file` is `folder` or lies below it. */
export const inside = (folder, file) =>
  file === folder || file.startsWith(folder.endsWith(path.sep) ? folder : folder + path.sep);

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

/** The nearest folder at or above `folder`, up to `root` if given, with a solution file of Visual Studio, or null. */
function solutionAbove(folder, root) {
  for (let current = folder; ; current = path.dirname(current)) {
    try {
      if (fs.readdirSync(current).some((name) => /\.slnx?$/i.test(name))) return current;
    } catch {
      return null; // A folder above that cannot be listed.
    }
    if (path.dirname(current) === current || current === root) return null;
  }
}

// `**/` matches any folders, `*` and `?` stay inside one. MSBuild ignores case.
const GLOB = { '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' };
/** `(file) => boolean` for an absolute pattern with `/`. */
export function glob(pattern) {
  const text = pattern.replace(/\*\*\/|\*\*|[*?]|[\\^$.+()[\]{}|]/g, (part) =>
    own(GLOB, part) ? GLOB[part] : `\\${part}`,
  );
  const expression = new RegExp(`^${text}$`, 'i');
  return (file) => expression.test(slashes(file));
}
// `../Common/**/*.cs` compiles files below `../Common`.
export const fixedPart = (item) => {
  const parts = item.split('/');
  const pattern = parts.findIndex((part) => /[*?]/.test(part));
  return pattern < 0 ? item : [...parts.slice(0, pattern), ''].join('/');
};

// The parts of the .NET SDK and of Visual Studio that every project imports. They add no source of the project.
const TOOLSET = /^\$\((?:MSBuild(?:Tools|Bin|SDKs|Extensions|FrameworkTools)\w*|VSToolsPath|VCTargetsPath)\)/i;
const FILE_ABOVE = /^\$\(\[MSBuild\]::GetPathOfFileAbove\(([^,()]*)(?:,(.*))?\)\)$/i;
const argumentOf = (text) => text?.trim().replaceAll(/^'|'$/g, '');
const NAMES_FILE =
  /^(?:HintPath|AssemblyOriginatorKeyFile|ApplicationIcon|ApplicationManifest|Win32Resource|CodeAnalysisRuleSet)$/;
const SOLUTION_FOLDER = /\$\(SolutionDir\)/i;
const EVENT = /^P(?:re|ost)BuildEvent$/;
// What a build writes, or takes from another item, is no input of its own.
const BUILD_OUTPUT = /[@%]\(|^\$\((?:OutDir|OutputPath|TargetDir|TargetPath|\w*IntermediateOutputPath)\)/i;
const EXISTS = /^(!?)\s*exists\s*\(\s*'([^']*)'\s*\)$/i;
const COMPARISON = /^'([^']*)'\s*([!=]=)\s*'([^']*)'$/;

class Evaluation {
  constructor(file, { root, confine = () => {} } = {}) {
    this.file = file;
    this.root = root;
    this.confine = confine;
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
    this.named = []; // every file that an item or a property names, for a build that must know all its inputs
    this.documents = []; // the project and its imports: `{ nodes, from }`
    this.sdk = false;
  }

  noteNames(nodes, from) {
    for (const { name, text, attrs, children } of nodes) {
      if (NAMES_FILE.test(name) && text.trim()) this.named.push({ text, from });
      for (const item of String(attrs.Include ?? '').split(';')) if (item.trim()) this.named.push({ text: item, from });
      this.noteNames(children, from);
    }
  }

  // Visual Studio sets SolutionDir; a build of the project alone has to find it (plugin-assembly-build.mjs passes it on).
  get solutionFolder() {
    this.solution ??= { folder: solutionAbove(this.folder, this.root) };
    return this.solution.folder;
  }

  /** Every element of the project and its imports, with the file it stands in: `{ node, from }`. */
  *elements() {
    const pending = this.documents.map(({ nodes, from }) => ({ nodes, from }));
    while (pending.length) {
      const { nodes, from } = pending.pop();
      for (const node of nodes) {
        yield { node, from };
        pending.push({ nodes: node.children, from });
      }
    }
  }

  /**
   * Every place at which a path in these files puts the package folder `name` (`Sample.Sdk.1.2.0`): `{ folder, hint }`,
   * where `hint` marks a HintPath.
   */
  packagePlaces(name) {
    const segment = name.replaceAll('.', String.raw`\.`);
    // A path in a command can stand unquoted between other words.
    const [inPath, inCommand] = ['', String.raw`\s`].map(
      (space) => new RegExp(String.raw`([^'"<>;|=${space}]*[\\/]${segment})(?=[\\/])`, 'gi'),
    );
    const pathsIn = (node) => [
      ...node.text.matchAll(EVENT.test(node.name) ? inCommand : inPath),
      ...Object.entries(node.attrs).flatMap(([key, value]) => [
        ...String(value).matchAll(key === 'Command' ? inCommand : inPath),
      ]),
    ];
    const places = [];
    for (const { node, from } of this.elements()) {
      const base = node.name === 'Import' ? path.dirname(from) : this.folder;
      for (const [, found] of pathsIn(node)) {
        const place = this.expand(found, from);
        if (!unresolved(place)) places.push({ folder: path.resolve(base, place), hint: node.name === 'HintPath' });
      }
    }
    return places;
  }

  /** What explains a failed build: the build events, the key file that is missing and the missing files of HintPaths. */
  buildFacts() {
    const events = new Set(),
      hints = new Set();
    let keyFile = null;
    for (const { node, from } of this.elements()) {
      const value = node.text.trim();
      if (EVENT.test(node.name) && value) events.add(node.name);
      if (!value || !['HintPath', 'AssemblyOriginatorKeyFile'].includes(node.name)) continue;
      const named = this.expand(value, from);
      const file = path.resolve(this.folder, named);
      if (unresolved(named) || fs.existsSync(file)) continue;
      if (node.name === 'HintPath') hints.add(file);
      else keyFile = file;
    }
    return { events: [...events], hints: [...hints], keyFile };
  }

  /** The folder of the solution when these files use `$(SolutionDir)`, else null. */
  usedSolutionFolder() {
    for (const { node } of this.elements())
      if ([node.text, ...Object.values(node.attrs)].some((text) => SOLUTION_FOLDER.test(text)))
        return this.solutionFolder;
    return null;
  }

  expand(text, from) {
    const solution = SOLUTION_FOLDER.test(text) ? this.solutionFolder : null;
    const builtIn = {
      ...(solution && { solutiondir: solution + '/' }),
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
    this.confine(file);
    this.imported.add(file);
    try {
      if (this.imported.size > MAX_IMPORTS) throw new Error('too many imports');
      const { children } = readXml(file);
      this.documents.push({ nodes: children, from: file });
      this.noteNames(children, file);
      this.visitAll(children, file, maybe);
    } catch (error) {
      // An import inside this one can be refused.
      if (error.code === OUTSIDE_ROOT) throw error;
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
    this.documents.push({ nodes, from: this.file });
    this.noteNames(nodes, this.file);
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
function compiledState(evaluation, { holds }) {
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
  const defaultFile = (file, state, isDefault) =>
    isDefault && !holds(file) ? both(initial, less[excluded(file)]) : state;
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

/** The existing paths a project names, its patterns, and whether it names one that only a build can resolve. */
function namedPaths(evaluation) {
  const paths = new Set(),
    patterns = [];
  let open = false;
  for (const { text, from } of evaluation.named) {
    const name = evaluation.expand(text, from);
    if (TOOLSET.test(name) || BUILD_OUTPUT.test(name)) continue;
    if (unresolved(name)) open = true;
    else {
      const fixed = path.resolve(evaluation.folder, fixedPart(name));
      paths.add(fixed);
      if (/[*?]/.test(name))
        patterns.push({ folder: fixed, matches: glob(slashes(path.resolve(evaluation.folder, name))) });
    }
  }
  return { paths: [...paths].filter((file) => fs.existsSync(file)), patterns, open };
}

/**
 * What the default patterns of a project leave out: every dot folder, and its own output folders, which are `obj`, and `bin`
 * or what the project sets instead (https://learn.microsoft.com/dotnet/core/project-sdk/overview#default-includes-and-excludes).
 * With a value that only a build knows, `bin` can hold sources. `folder(path)` answers for one folder, `holds(file)` for a
 * file at any depth below one, and `output(file)` for the output folders alone.
 */
function leftOut({ folder, properties }) {
  const base = properties.has('baseoutputpath') ? properties.get('baseoutputpath') : 'bin';
  // MSBuild ignores case.
  const outputs = [base, properties.get('baseintermediateoutputpath'), 'obj']
    .filter(Boolean)
    .map((name) => path.resolve(folder, name).toLowerCase())
    .filter((name) => name !== folder.toLowerCase() && inside(folder.toLowerCase(), name));
  const inOutput = (file) => outputs.some((output) => inside(output, file.toLowerCase()));
  const inDotFolder = (below) => inside(folder, below) && /[\\/]\./.test(below.slice(folder.length));
  // The files of one folder come one after another, and there can be thousands.
  let last = { folder: null, answer: false };
  return {
    folder: (file) => path.basename(file).startsWith('.') || inOutput(file),
    output: inOutput,
    holds(file) {
      const parent = path.dirname(file);
      if (parent !== last.folder) last = { folder: parent, answer: inDotFolder(parent) || inOutput(parent) };
      return last.answer;
    },
  };
}

/** Whether a `Compile` pattern or path of the project can name a file below a folder. */
function compileReach({ folder, items }) {
  const included = items
    .filter(({ kind }) => kind === 'include')
    .flatMap(({ patterns }) => patterns.filter((item) => !unresolved(item)))
    .map((item) => ({ from: path.resolve(folder, fixedPart(item)), deep: item.slice(fixedPart(item).length) }));
  // `*.cs` stays in its folder; `**/*.cs` and `*/x.cs` do not.
  return (target) =>
    included.some(({ from, deep }) => inside(target, from) || (/\/|\*\*/.test(deep) && inside(from, target)));
}

/**
 * `{ file, folder, names, references: [{ file, maybe }], links: [path], shared: [{ folder, maybe }], state, complete }`.
 * `links` are the files and folders outside the default pattern that an item names.
 * `sdk`, `framework` (`TargetFrameworkVersion`, or null), `frameworks` (`TargetFrameworks`, or null) and `inputs()` serve a build: `inputs()` gives
 * `{ files, patterns: [{ folder, matches(file) }], certain }`, the imported and named paths, the patterns of all items, and
 * whether they are all known. `packagePlaces`, `buildFacts` and `solutionFolder` (`usedSolutionFolder`) serve a build too. `leavesOut` is `leftOut`, `reaches(folder)` is `compileReach`.
 * With `root`, no folder above it is searched for a solution file; `confine(file)` may refuse an import before it is read.
 */
export function readPluginProject(file, limits) {
  const evaluation = new Evaluation(file, limits).run();
  const { folder, items, shared, complete, references } = evaluation;
  const leavesOut = leftOut(evaluation);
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
    state: compiledState(evaluation, leavesOut),
    complete,
    sdk: evaluation.sdk,
    framework: evaluation.properties.get('targetframeworkversion') ?? null,
    frameworks: evaluation.properties.get('targetframeworks') ?? null,
    hints: evaluation.named.map(({ text }) => slashes(text.trim())).filter((text) => /\.dll$/i.test(text)),
    packagePlaces: (name) => evaluation.packagePlaces(name),
    buildFacts: () => evaluation.buildFacts(),
    solutionFolder: () => evaluation.usedSolutionFolder(),
    leavesOut,
    reaches: compileReach(evaluation),
    inputs() {
      const { paths, patterns, open } = namedPaths(evaluation);
      return { files: [...evaluation.imported, ...paths], patterns, certain: !open && !evaluation.open };
    },
  };
}
