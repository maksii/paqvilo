// The YAML library, loaded with its first use. A module that imports this one costs its importers nothing until it
// parses or writes YAML: the library is 72 modules, and many processes import a module that can read YAML without
// reading any.
//
// The default export has the members of `import YAML from 'yaml'`. Each one is read from the library at every use, so
// it is the library's own value (its classes are the classes its documents are built from: `instanceof YAML.Pair` and
// `new YAML.Document()` behave as with the library imported directly), and a member that a test replaces on the library
// is the one that is called here. Reading the first member loads the library. It is the copy that a module of the
// toolkit gets with a static `import 'yaml'`: both resolve the package from the toolkit's folder, and Node keeps one
// instance of its CommonJS build.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// Every export of the library (test/lense-imports.test.mjs compares the list with the library).
const NAMES = [
  'Alias',
  'CST',
  'Composer',
  'Document',
  'Lexer',
  'LineCounter',
  'Pair',
  'Parser',
  'Scalar',
  'Schema',
  'YAMLError',
  'YAMLMap',
  'YAMLParseError',
  'YAMLSeq',
  'YAMLWarning',
  'isAlias',
  'isCollection',
  'isDocument',
  'isMap',
  'isNode',
  'isPair',
  'isScalar',
  'isSeq',
  'parse',
  'parseAllDocuments',
  'parseDocument',
  'stringify',
  'visit',
  'visitAsync',
];

let library;
const load = () => (library ??= require('yaml'));
const YAML = {};
for (const name of NAMES)
  Object.defineProperty(YAML, name, {
    enumerable: true,
    get: () => load()[name],
    set: (value) => {
      load()[name] = value;
    },
  });
Object.freeze(YAML);

export default YAML;

// The functions that modules import by name. Each calls the library's function of that name; the classes have no such
// export, because a class must be the library's own: read it from the default export.
export const isAlias = (node) => load().isAlias(node);
export const isMap = (node) => load().isMap(node);
export const isScalar = (node) => load().isScalar(node);
export const isSeq = (node) => load().isSeq(node);
export const parseDocument = (source, options) => load().parseDocument(source, options);
