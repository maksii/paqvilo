// Approximates the SonarQube rule profile for a change before it is pushed. Every JavaScript source and test file that
// differs between the merge base and the working tree (untracked files included) is linted with the
// eslint-plugin-sonarjs recommended rules whose SonarJS scope covers it: the scope each rule declares in the package's
// generated metadata (Main for sources, Tests for test files, All for both), as the server applies a rule only to the
// files of its scope. Sources also get the eslint-plugin-unicorn rules, a `typeof` check for S7764, the parameter limit
// of S107, the typed promise, optional-chain and startsWith/endsWith rules that matched server findings on sources,
// the array callback references of S7727, the re-exports of S7763 name by name and the cognitive complexity of S3776 as
// the server counts it. Only findings that exist in the current version alone are reported; the base version (the
// renamed-from path for a rename) is linted only when the current version has findings. A finding is keyed by its rule
// and the trimmed text of its line, so a moved line is not new.
// A line carrying NOSONAR is skipped, as the server skips it. Rules that need the server's data-flow analysis have no
// ESLint counterpart and stay server-only.
// The findings of the 'tests' and 'main' profiles, for current and base versions alike, are kept by a digest of the
// text under the repository's ignored .paqvilo/sonar-rules/: their rules read the file and the dependency manifests
// above it, nothing else. The typed rules read other files' types, so both versions are linted on every run.
// The 'promises' profile is a guard of this repository and no server rule: SonarQube has no counterpart for it. It
// reports every promise a changed test file starts and drops (@typescript-eslint/no-floating-promises), on changed and
// unchanged lines alike and whatever the base version held: a dropped promise that rejects fails no test. A promise is
// kept by `await`, `return`, a rejection handler (`.catch(handler)`, the second argument of `.then`) or, for a
// deliberate one, `void` with a comment that says why; `.then(handler)` alone still drops the promise it returns, and
// NOSONAR does not apply. Test helpers count as test files, and so does every *.test.mjs, *.test.cjs and *.test.js file
// that the server analyses as a source: it keeps the server's rules for sources, and its dropped promises are the
// guard's findings, not the typed profile's. Only the findings of the guard's rule count: a file that does not parse
// is a finding of the profile that lints it. The rule sees a promise where the checker knows the type: those of this
// repository's code and of packages with types, not those of Node.js modules (their types are not installed), except
// `rejects` and `doesNotReject` of node:assert, which the guard declares itself. So the declarations of node:test are
// not reported (they are named as safe calls for a checkout that has the types), and neither is a subtest (`t.test`)
// that is not awaited, which the runner waits for. Only changed files are read: when a function of a source becomes
// asynchronous, its calls in unchanged test files are not checked.
// The test files are checked in programs of their own, one for at most 200 files. More than 100 files are checked on
// threads with a heap limit of 2,560 MiB each, and no more programs run at once than keep those limits together within
// three quarters of the machine's memory (two on a machine with 8 GiB; a machine with less than one such limit to give
// runs one program with what it has).
//   node scripts/sonar-rules.mjs [--base <rev>]   the repository of the working directory against <rev> (merge base;
//                                                 default origin/main)
//   PAQ_SONAR_RULES_THREADS=<n>                   lint threads; default four per PAQ_TEST_PROCESS_SLOTS (the share
//                                                 of a validation step), else one per CPU, eight at most
//   NODE_OPTIONS=--max-old-space-size=<MiB>       the heap limit of every thread, in place of the limit above
//   PAQ_TEST_SONAR_RULES_MEMORY_MIB=<n>           for tests: stands for the machine's memory
import { isEntryPoint } from '../lense/entry-point.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { availableParallelism, totalmem } from 'node:os';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { debuglog } from 'node:util';
import { spawnSync } from 'node:child_process';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { ESLint } from 'eslint';
import sonarjs from 'eslint-plugin-sonarjs';
import unicorn from 'eslint-plugin-unicorn';
import ts from 'typescript';
import tseslint from 'typescript-eslint';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// NODE_DEBUG=paqvilo-sonar-rules reports on stderr how many versions each profile linted, kept and on how many threads.
const debug = debuglog('paqvilo-sonar-rules');
const seconds = (start) => `${((performance.now() - start) / 1000).toFixed(1)} s`;
const require = createRequire(import.meta.url);
const SCRIPT = /\.(?:mjs|cjs|js)$/;
const UNICORN_RULES = [
  'no-useless-spread',
  'prefer-string-raw',
  'prefer-set-has',
  'prefer-number-properties',
  'prefer-array-find',
  'prefer-dom-node-dataset',
  'catch-error-name',
  'prefer-top-level-await',
  'prefer-global-this',
  'prefer-includes',
  'prefer-array-some', // S7754
  'prefer-code-point', // S7758
  'no-object-as-default-parameter', // S7737
  'prefer-class-fields', // S7757
  'prefer-math-trunc', // S7767
  'prefer-structured-clone', // S7784
  'no-thenable', // S7739
  'prefer-single-call', // S7778
  'no-single-promise-in-promise-methods', // S7738
  'consistent-date-clone', // S7719
  'prefer-math-min-max', // S7766
  'no-this-assignment', // S7740
];

/**
 * S7727 is unicorn/no-array-callback-reference as the server narrows it. Of the findings of that rule the server keeps
 * those where its type checker sees an array receive a callback with more than one parameter, or one whose call
 * signature it does not know. It knows none for an imported function: both findings it reported in this repository
 * pass an imported function of one parameter (`mine.map(recordKey)`), and no function of one parameter that the
 * file itself declares was reported. So an imported callback is kept whatever its parameters.
 */
const arrayCallbackReference = {
  meta: unicorn.rules['no-array-callback-reference'].meta,
  create(context) {
    const { sourceCode } = context;
    const { program, esTreeNodeToTSNodeMap } = sourceCode.parserServices;
    const checker = program.getTypeChecker();
    const typeOf = (node) => checker.getTypeAtLocation(esTreeNodeToTSNodeMap.get(node));
    const isArray = (type) => {
      const constrained = checker.getBaseConstraintOfType(type) ?? type;
      const parts = constrained.isUnion() ? constrained.types : [constrained];
      return parts.every((part) => checker.isArrayType(part) || checker.isTupleType(part));
    };
    const imported = (node) => {
      if (node.type !== 'Identifier') return false;
      for (let scope = sourceCode.getScope(node); scope; scope = scope.upper) {
        const variable = scope.set.get(node.name);
        if (variable) return variable.defs.some((definition) => definition.type === 'ImportBinding');
      }
      return false;
    };
    const kept = (callback) => {
      const call = callback.parent;
      if (call?.type !== 'CallExpression' || call.callee.type !== 'MemberExpression') return false;
      if (!isArray(typeOf(call.callee.object))) return false;
      if (imported(callback)) return true;
      const signatures = typeOf(callback).getCallSignatures();
      return !signatures.length || signatures.some((signature) => signature.parameters.length > 1);
    };
    const report = (finding) => {
      if (!finding.node || kept(finding.node)) context.report(finding);
    };
    return unicorn.rules['no-array-callback-reference'].create(Object.create(context, { report: { value: report } }));
  },
};

/**
 * S7763 is unicorn/prefer-export-from as the server applies it: name by name. Told to leave used variables alone, the
 * plugin leaves a whole import declaration alone when the file uses one of its names; the server reported a name that
 * is only exported again beside one that is used (`export { used, onlyExportedAgain }`). So the plugin, told to leave
 * used variables alone, is shown the names of an import declaration one at a time: its own test of a declaration
 * whose every reference is an export, applied to one name. `rule` is the plugin's rule.
 */
export function exportFrom(rule = unicorn.rules['prefer-export-from']) {
  return {
    meta: rule.meta,
    create(context) {
      const { sourceCode } = context;
      // The source as the plugin reads it: an import declaration declares the one name that is shown.
      let shown;
      const oneName = Object.create(sourceCode, {
        getDeclaredVariables: {
          value(node) {
            const variables = sourceCode.getDeclaredVariables(node);
            return node.type === 'ImportDeclaration' ? variables.filter((variable) => variable === shown) : variables;
          },
        },
      });
      const checking = rule.create(
        Object.create(context, {
          options: { value: [{ checkUsedVariables: false }] },
          sourceCode: { value: oneName },
          report: { value: (finding) => context.report(finding) },
        }),
      );
      if (!checking['Program:exit']) throw new Error('unicorn/prefer-export-from no longer reports as the file ends.');
      return {
        ...checking,
        'Program:exit'(program) {
          for (const node of program.body)
            if (node.type === 'ImportDeclaration')
              for (shown of sourceCode.getDeclaredVariables(node)) checking['Program:exit'](program);
        },
      };
    },
  };
}

/**
 * S3776 as the server counts it. On the server a function that is a branch of a conditional expression raises the
 * nesting of the function around it for the rest of that function: each `if` that is no `else if`, loop, `switch`,
 * `catch` and conditional expression after it counts one more. The server reported a function at 20 with
 * `+2 (incl. 1 for nesting)` on a loop directly in its body, after `flag ? () => true : other`; the plugin, which keeps
 * a function node from changing the count of the function around it, counts 14 there. The count of the plugin is taken
 * at a limit of 0, and what the server adds is added to it. That one finding is the evidence: where the server comes to
 * count as the plugin does, this reports a function the server accepts, and the addition is removed here. `rule` is the
 * plugin's rule.
 */
const COGNITIVE_LIMIT = 15;
const NESTED_STRUCTURES = [
  'ForStatement',
  'ForInStatement',
  'ForOfStatement',
  'DoWhileStatement',
  'WhileStatement',
  'SwitchStatement',
  'CatchClause',
  'ConditionalExpression',
];
export function cognitiveComplexity(rule = sonarjs.rules['cognitive-complexity']) {
  return { meta: rule.meta, create };
  function create(context) {
    let counted;
    const counting = rule.create(
      Object.create(context, { options: { value: [0] }, report: { value: (finding) => (counted = finding) } }),
    );
    // Per function around the node: how far its nesting is raised, and what that added to its structures so far.
    const functions = [];
    const structure = () => {
      const around = functions.at(-1);
      if (around) around.added += around.raised;
    };
    const added = {
      ':function'(node) {
        const { parent } = node;
        if (parent.type === 'ConditionalExpression' && parent.test !== node && functions.length)
          functions.at(-1).raised++;
        functions.push({ raised: 0, added: 0 });
      },
      IfStatement(node) {
        if (node.parent.type !== 'IfStatement' || node.parent.alternate !== node) structure();
      },
      ...Object.fromEntries(NESTED_STRUCTURES.map((type) => [type, structure])),
    };
    const missing = [...Object.keys(added), ':function:exit'].filter((selector) => !counting[selector]);
    if (missing.length) throw new Error(`sonarjs/cognitive-complexity no longer listens to ${missing.join(', ')}.`);
    return {
      ...Object.fromEntries(
        Object.entries(counting).map(([selector, count]) => [
          selector,
          (node) => {
            count(node);
            added[selector]?.(node);
          },
        ]),
      ),
      ':function:exit'(node) {
        counted = undefined;
        counting[':function:exit'](node);
        const amount = (counted?.data.complexityAmount ?? 0) + functions.pop().added;
        if (amount > COGNITIVE_LIMIT)
          context.report({
            loc: counted.loc,
            message: `Refactor this function to reduce its Cognitive Complexity from ${amount} to the ${COGNITIVE_LIMIT} allowed.`,
          });
      },
    };
  }
}

/** The SonarJS key (S<number>) of a sonarjs rule, from its documentation link; undefined for other plugins. */
const sonarKey = (name) =>
  name.startsWith('sonarjs/')
    ? /\/(S\d+)\//.exec(sonarjs.rules[name.slice('sonarjs/'.length)]?.meta?.docs?.url ?? '')?.[1]
    : undefined;

/**
 * The recommended sonarjs rules whose SonarJS scope covers `scope` ('Main' or 'Tests'). `typed` selects only the rules that
 * declare a need for type information (true), as most report nothing without it, or only the others (false).
 */
function sonarjsRules(scope, typed) {
  return Object.fromEntries(
    Object.entries(sonarjs.configs.recommended.rules).filter(([name]) => {
      const key = sonarKey(name);
      if (!key) throw new Error(`No SonarJS rule key for ${name}.`);
      const declared = require(`eslint-plugin-sonarjs/cjs/${key}/generated-meta.js`).scope;
      if (!['Main', 'Tests', 'All'].includes(declared)) throw new Error(`Unknown scope ${declared} of ${name}.`);
      const needsTypes = Boolean(sonarjs.rules[name.slice('sonarjs/'.length)].meta.docs.requiresTypeChecking);
      return (typed === undefined || needsTypes === typed) && (declared === scope || declared === 'All');
    }),
  );
}

/** The test inclusions, exclusions and ignored rule/file pairs of sonar-project.properties. */
function sonarScope() {
  const text = fs.readFileSync(path.join(root, 'sonar-project.properties'), 'utf8').replaceAll(/\\\r?\n\s*/g, '');
  const value = (key) =>
    text
      .split(/\r?\n/)
      .find((line) => line.startsWith(`${key}=`))
      ?.slice(key.length + 1) ?? '';
  const list = (key) =>
    value(key)
      .split(',')
      .map((glob) => glob.trim())
      .filter(Boolean);
  const criteria = 'sonar.issue.ignore.multicriteria';
  return {
    tests: list('sonar.test.inclusions'),
    exclusions: list('sonar.exclusions'),
    ignored: list(criteria).map((id) => ({
      rule: value(`${criteria}.${id}.ruleKey`).replace(/^javascript:/, ''),
      resource: value(`${criteria}.${id}.resourceKey`),
    })),
  };
}

function git(cwd, args, { allowFailure = false } = {}) {
  /* NOSONAR */ const result = spawnSync('git', ['--no-optional-locks', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.status === 0) return result.stdout;
  if (allowFailure) return null;
  throw new Error(`git ${args.join(' ')} failed: ${(result.stderr || result.error?.message || '').trim()}`);
}

/** The texts of `<rev>:<path>` objects, read by one git cat-file process; null for an object that does not exist. */
function baseTexts(cwd, objects) {
  if (!objects.length) return [];
  /* NOSONAR */ const result = spawnSync('git', ['--no-optional-locks', 'cat-file', '--batch'], {
    cwd,
    input: objects.join('\n') + '\n',
    windowsHide: true,
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(`git cat-file failed: ${String(result.stderr).trim()}`);
  const output = result.stdout;
  let offset = 0;
  return objects.map(() => {
    const end = output.indexOf(10, offset);
    const header = output.toString('utf8', offset, end).split(' ');
    offset = end + 1;
    if (header[1] !== 'blob') return null;
    const size = Number(header[2]);
    offset += size + 1;
    return output.toString('utf8', offset - size - 1, offset - 1);
  });
}

/** Changed paths against the merge base, each with the path it had there: renames keep their history. */
function changedPaths(cwd, mergeBase) {
  const fields = git(cwd, ['diff', '--name-status', '-M', '--diff-filter=AMR', '-z', mergeBase, '--']).split('\0');
  const paths = new Map();
  for (let index = 0; index < fields.length - 1;) {
    const status = fields[index];
    if (status.startsWith('R')) {
      paths.set(fields[index + 2], fields[index + 1]);
      index += 3;
    } else {
      paths.set(fields[index + 1], status === 'A' ? null : fields[index + 1]);
      index += 2;
    }
  }
  for (const file of git(cwd, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean))
    paths.set(file, null);
  return paths;
}

const TYPED_SETTINGS = path.join(root, 'scripts/sonar-rules.tsconfig.json');
// Directory depths a changed file may sit at, for the typed rules' default project (typescript-eslint refuses `**`).
const DEPTHS = Array.from({ length: 12 }, (_, depth) => `${'*/'.repeat(depth)}*.{mjs,cjs,js}`);

const PROMISE_RULE = '@typescript-eslint/no-floating-promises';
// The calls of node:test that declare a test or a suite return a promise the runner keeps.
const TEST_DECLARATIONS = {
  from: 'package',
  package: 'node:test',
  name: ['test', 'it', 'describe', 'suite', 'skip', 'todo', 'only'],
};

/**
 * ESLint options of one rule profile: 'tests', 'main', 'typed' or 'promises'. Lint workers read them from this module.
 * `concurrency` is the number of ESLint worker threads for the current versions, or 'off'. `program` is the TypeScript
 * program that holds the files of the 'promises' profile.
 */
function lintOptions(cwd, profile, concurrency = 'off', program = undefined) {
  const rules = {
    tests: () => sonarjsRules('Tests'),
    main: () => ({
      ...sonarjsRules('Main', false),
      ...Object.fromEntries(UNICORN_RULES.map((rule) => [`unicorn/${rule}`, 'error'])),
      'unicorn/prefer-export-from': 'error', // S7763, name by name (exportFrom)
      'unicorn/prefer-number-properties': ['error', { checkInfinity: false, checkNaN: true }], // S7773
      // S7721 reports function declarations and expressions only: the server left every arrow function alone.
      'unicorn/consistent-function-scoping': ['error', { checkArrowFunctions: false }],
      'max-params': ['error', 7], // S107
      'no-lonely-if': 'error', // S6660
      'no-extend-native': 'error', // S6643
      'no-sequences': 'error', // S878
      'prefer-spread': 'error', // S6666
      // unicorn/prefer-global-this leaves `typeof window` alone; SonarQube S7764 reports it.
      // ponytail: selector is scope-blind (a local named window/self/global is reported too); a scope-aware rule if that ever happens.
      'no-restricted-syntax': [
        'error',
        {
          selector: "UnaryExpression[operator='typeof'] > Identifier.argument[name=/^(?:window|self|global)$/]",
          message: 'S7764: prefer `globalThis.window` (or `self`, `global`) over a bare `typeof` of the global.',
        },
      ],
    }),
    typed: () => ({
      ...sonarjsRules('Main', true),
      [PROMISE_RULE]: 'error',
      '@typescript-eslint/await-thenable': 'error', // S4123
      '@typescript-eslint/prefer-optional-chain': 'error',
      '@typescript-eslint/prefer-string-starts-ends-with': 'error', // S6557
      'paqvilo/no-array-callback-reference': 'error', // S7727
    }),
    promises: () => ({
      [PROMISE_RULE]: ['error', { allowForKnownSafeCalls: [TEST_DECLARATIONS] }],
    }),
  }[profile]();
  const typedParser = (parserOptions) => ({
    parser: tseslint.parser,
    parserOptions: { ...parserOptions, tsconfigRootDir: cwd },
  });
  return {
    cwd,
    overrideConfigFile: true,
    warnIgnored: false,
    concurrency,
    overrideConfig: [
      {
        files: ['**/*.mjs', '**/*.cjs', '**/*.js'],
        // The server does not read eslint-disable comments.
        linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'off' },
        languageOptions: {
          ecmaVersion: 'latest',
          sourceType: 'module',
          ...(profile === 'typed' &&
            typedParser({
              projectService: {
                // The compiler settings of a changed file that no tsconfig.json covers.
                defaultProject: TYPED_SETTINGS,
                allowDefaultProject: DEPTHS,
                maximumDefaultProjectFileMatchCount_THIS_WILL_SLOW_DOWN_LINTING: Number.MAX_SAFE_INTEGER,
              },
            })),
          ...(profile === 'promises' && typedParser({ programs: [program] })),
        },
        plugins: {
          sonarjs: { ...sonarjs, rules: { ...sonarjs.rules, 'cognitive-complexity': cognitiveComplexity() } },
          unicorn: { ...unicorn, rules: { ...unicorn.rules, 'prefer-export-from': exportFrom() } },
          '@typescript-eslint': tseslint.plugin,
          paqvilo: { rules: { 'no-array-callback-reference': arrayCallbackReference } },
        },
        rules,
      },
      // S2187 applies to test cases only, not to their helpers, so the plugin's recommended rules leave it out.
      ...(profile === 'tests'
        ? [{ files: ['**/*.test.{mjs,cjs,js}'], rules: { 'sonarjs/no-empty-test-file': 'error' } }]
        : []),
    ],
  };
}

const query = new URL(import.meta.url).searchParams;
const profile = query.get('profile');
export default profile ? lintOptions(process.cwd(), profile, Number(query.get('concurrency')) || 'off') : null;

// Without its rule id a message is the inline-configuration notice; a parse failure is kept.
const reported = (messages) => messages.filter((message) => message.ruleId || message.fatal);
/** The reported findings of a lint result with what this script reads of each: all that is kept of a version. */
const brief = (messages) =>
  reported(messages).map(({ ruleId, line, message, fatal }) =>
    fatal ? { ruleId, line, message, fatal } : { ruleId, line, message },
  );

// One ESLint worker per fifty current files of the typed profile, as ESLint's own "auto" setting counts them, and one
// thread per twenty-five texts of a file-local profile: a thread first loads the plugins. A typed base version costs
// a type check, so a typed base thread pays from about eight files.
const FILES_PER_LINT_THREAD = 50;
const TEXTS_PER_THREAD = 25;
const TYPED_BASES_PER_THREAD = 8;
// A typed base thread first opens the base versions before its own; opening one costs about OPEN_SHARE of linting it
// (0.31 s against 0.56 s here), so a fourth thread gains nothing.
const OPEN_SHARE = 0.55;
const MOST_TYPED_BASE_THREADS = 3;
// A thread of the typed profile holds about 1.4 GiB.
const MOST_THREADS = 8;

/**
 * Threads this run may use: PAQ_SONAR_RULES_THREADS, else four per PAQ_TEST_PROCESS_SLOTS (validation gives a step
 * four CPUs per slot), else one per CPU; never more than the CPUs or MOST_THREADS unless set explicitly.
 */
export function threadBudget(env = process.env, cpus = availableParallelism()) {
  const positive = (value) => /^[1-9]\d*$/.test(value ?? '');
  if (env.PAQ_SONAR_RULES_THREADS !== undefined) {
    if (!positive(env.PAQ_SONAR_RULES_THREADS)) throw new Error('PAQ_SONAR_RULES_THREADS must be a positive integer.');
    return Number(env.PAQ_SONAR_RULES_THREADS);
  }
  const given = positive(env.PAQ_TEST_PROCESS_SLOTS) ? 4 * Number(env.PAQ_TEST_PROCESS_SLOTS) : cpus;
  return Math.max(1, Math.min(given, cpus, MOST_THREADS));
}

/** Threads for `count` files at `perThread` files each, within `budget`; 0 means the calling thread lints them. */
export function threadCount(count, perThread, budget) {
  const threads = Math.min(budget, Math.ceil(count / perThread));
  return threads > 1 ? threads : 0;
}

/**
 * Where each of `threads` typed base threads stops in a sequence of `count` base versions. A thread opens everything
 * before its own files, so each later thread gets fewer: the shares fall by the cost of an open, and the threads end
 * together. Every thread gets at least one file.
 */
export function typedBaseEnds(count, threads) {
  const weights = Array.from({ length: threads }, (_, slot) => (1 - OPEN_SHARE) ** slot);
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const ends = [];
  let share = 0;
  for (const [slot, weight] of weights.entries()) {
    share += weight;
    const least = (ends.at(-1) ?? 0) + 1,
      most = count - (threads - 1 - slot);
    ends.push(slot === threads - 1 ? count : Math.max(least, Math.min(most, Math.round((count * share) / total))));
  }
  return ends;
}

const CACHED_PROFILES = new Set(['tests', 'main']);
const MANIFESTS = ['package.json', 'deno.json', 'deno.jsonc', 'pnpm-workspace.yaml'];
// Entries of earlier runs are kept up to this many; beyond it only the entries this run read or wrote stay.
const MOST_CACHED = 20_000;

function readOrAbsent(file) {
  try {
    return fs.readFileSync(file);
  } catch {
    return 'absent';
  }
}

/** Identifies what a finding of a cached profile depends on besides its file: this script, the rule sets of the
 * cached profiles, the installed linter, parsers and plugins, and the Node.js that runs them (rules ask it for its
 * built-in modules). The parameters are the inputs, for the test that each of them changes the key. */
export function ruleSetKey({
  read = readOrAbsent,
  runtime = [process.version, process.platform, process.arch],
  ruleSets = (name) => lintOptions('', name).overrideConfig,
} = {}) {
  const hash = createHash('sha256');
  const add = (value) => hash.update(value).update('\0');
  add(read(fileURLToPath(import.meta.url)));
  add(read(path.join(root, 'package-lock.json')));
  for (const name of ['eslint', 'espree', 'eslint-plugin-sonarjs', 'eslint-plugin-unicorn', 'typescript-eslint'])
    add(read(path.join(root, 'node_modules', name, 'package.json')));
  for (const value of runtime) add(value);
  for (const name of CACHED_PROFILES)
    add(
      JSON.stringify(
        ruleSets(name).map(({ files, linterOptions, languageOptions, rules }) => ({
          files,
          linterOptions,
          languageOptions,
          rules,
        })),
      ),
    );
  return hash.digest('hex');
}

/**
 * The findings of the file-local profiles kept under `cwd`/.paqvilo/sonar-rules, when Git ignores that directory
 * there (a repository that does not ignore it gets no record). An entry is keyed by the profile, the path the text is
 * linted under, a digest of the text (what a blob id is to Git) and the dependency manifests in the directories above
 * the path, which some rules read. A missing, unreadable or malformed record, or one of another rule set, holds
 * nothing; an entry that is not a list of findings is a miss.
 */
export function findingCache(cwd) {
  const file = path.join(cwd, '.paqvilo', 'sonar-rules', 'findings.json');
  const enabled = git(cwd, ['check-ignore', '-q', path.dirname(file)], { allowFailure: true }) !== null;
  const rules = enabled ? ruleSetKey() : '';
  let stored = {};
  if (enabled) {
    try {
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (
        record?.rules === rules &&
        record.entries &&
        typeof record.entries === 'object' &&
        !Array.isArray(record.entries)
      )
        stored = record.entries;
    } catch {
      // No record, or an unreadable one: every version is linted.
    }
  }
  const manifests = new Map();
  /** Digest of the dependency manifests in `directory` and every directory above it. */
  const manifestsAbove = (directory) => {
    if (manifests.has(directory)) return manifests.get(directory);
    const hash = createHash('sha256');
    for (const name of MANIFESTS) {
      try {
        hash
          .update(name)
          .update('\0')
          .update(fs.readFileSync(path.join(directory, name)))
          .update('\0');
      } catch {
        // Not in this directory.
      }
    }
    const parent = path.dirname(directory);
    if (parent !== directory) hash.update(manifestsAbove(parent));
    const digest = hash.digest('hex');
    manifests.set(directory, digest);
    return digest;
  };
  const key = (name, { file: relative, absolute, text }) =>
    createHash('sha256')
      .update([name, relative, manifestsAbove(path.dirname(absolute)), ''].join('\0'))
      .update(text)
      .digest('hex');
  const valid = (entry) =>
    Array.isArray(entry) &&
    entry.every(
      (finding) =>
        finding &&
        typeof finding === 'object' &&
        (finding.ruleId == null || typeof finding.ruleId === 'string') &&
        Number.isInteger(finding.line) &&
        typeof finding.message === 'string',
    );
  const used = {};
  let changed = false;
  return {
    /** The kept findings of `item` ({ file, absolute, text }) under profile `name`, or undefined. */
    get(name, item) {
      if (!enabled) return undefined;
      const id = key(name, item);
      if (!Object.hasOwn(stored, id) || !valid(stored[id])) return undefined;
      used[id] = stored[id];
      return stored[id];
    },
    set(name, item, findings) {
      if (!enabled) return;
      used[key(name, item)] = findings;
      changed = true;
    },
    /** Writes the record through a temporary file; a record that cannot be written only costs the next run its time. */
    save() {
      if (!changed) return;
      const entries = Object.keys(stored).length > MOST_CACHED ? used : { ...stored, ...used };
      const temporary = `${file}.${process.pid}.tmp`;
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(temporary, JSON.stringify({ rules, entries }));
        fs.renameSync(temporary, file);
      } catch (error) {
        fs.rmSync(temporary, { force: true });
        console.error(`sonar-rules: findings were not kept (${error.code ?? error.message}).`);
      }
    },
  };
}

const LINT_JOB = 'paqviloSonarLintJob';

/**
 * The error of a lint thread of the profile `name` as it is reported. One that ran out of memory says at which limit
 * (`heap` MiB, or that of the process without one) and what to set; any other error is passed on as it is.
 */
export function threadFailure(error, name, heap = undefined) {
  if (error.code !== 'ERR_WORKER_OUT_OF_MEMORY') return error;
  const limit = heap ? `its heap limit of ${heap} MiB` : 'the heap limit of the process';
  return new Error(
    `A lint thread of the ${name} profile ran out of memory at ${limit}. ` +
      'Give every thread a larger heap with NODE_OPTIONS=--max-old-space-size=<MiB>.',
    { cause: error },
  );
}

/**
 * Runs `job` on a lint thread of this module and passes `receive` each message it posts before it is done. `heap` is
 * the limit of the thread's heap in MiB; without it the thread has the limit Node.js gives the process. Either is
 * replaced by --max-old-space-size, which a thread that ran out of memory asks for.
 */
function lintThread(job, receive, heap = undefined) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(fileURLToPath(import.meta.url), {
      workerData: { [LINT_JOB]: job },
      ...(heap && { resourceLimits: { maxOldGenerationSizeMb: heap } }),
    });
    let done = false;
    worker.on('message', (message) => {
      if (message.done) {
        done = true;
        // The project service may keep the thread alive.
        worker.terminate().then(resolve, reject);
      } else receive(message);
    });
    worker.on('error', (error) => reject(threadFailure(error, job.name, heap)));
    worker.on('exit', (code) => {
      if (!done) reject(new Error(`A lint thread of the ${job.name} profile ended early (${code}).`));
    });
  });
}

/**
 * Lints `items` ({ absolute, text }) with profile `name` on `threads` threads of this module and returns their brief
 * findings in order. `ordered` is for the base versions of the typed profile: its project service keeps every text it
 * was given, so a later file is checked against the base versions of the earlier ones. Each such thread takes a
 * stretch of the sequence and first opens every text before it, without running a rule, in the order the calling
 * thread would have linted them.
 */
async function lintOnThreads(name, cwd, items, threads, ordered) {
  const ends = ordered ? typedBaseEnds(items.length, threads) : [];
  const findings = new Array(items.length);
  await Promise.all(
    Array.from({ length: threads }, (_, slot) => {
      const numbered = items.map(({ absolute, text }, index) => ({ index, absolute, text, lint: true }));
      const sequence = ordered
        ? numbered.slice(0, ends[slot]).map((entry) => ({ ...entry, lint: entry.index >= (ends[slot - 1] ?? 0) }))
        : numbered.filter(({ index }) => index % threads === slot);
      return lintThread({ name, cwd, sequence }, (message) => (findings[message.index] = message.findings));
    }),
  );
  const missing = items.findIndex((_item, index) => findings[index] === undefined);
  if (missing !== -1) throw new Error(`No findings for ${items[missing].absolute}.`);
  return findings;
}

// An ignored path (a tracked node_modules file) has no result, as it has none from lintFiles.
const textFindings = async (eslint, text, absolute) =>
  brief((await eslint.lintText(text, { filePath: absolute }))[0]?.messages ?? []);

/** A lint thread: lints its own texts of the sequence and only opens the others (typed base versions), in order. */
async function lintSequence({ name, cwd, sequence }) {
  const options = lintOptions(cwd, name);
  const eslint = new ESLint(options);
  const opener = new ESLint({
    ...options,
    overrideConfig: options.overrideConfig.map((entry) => ({ ...entry, rules: {} })),
  });
  for (const { index, absolute, text, lint } of sequence) {
    const findings = await textFindings(lint ? eslint : opener, text, absolute);
    if (lint) parentPort.postMessage({ index, findings });
  }
  parentPort.postMessage({ done: true });
}

// A program checks at most this many test files. With this repository's test files the thread of a program of 50 ran
// out of memory at a heap limit of 1,024 MiB, one of 100 at 1,280 and one of 200 at 1,536, and each passed with 256 MiB
// more: most of the heap is the sources the files import, which every program reads again, so 200 files took 6 s in
// one program and 10 s in two.
const TEST_FILES_PER_PROGRAM = 200;
// The heap limit of a program's thread, 768 MiB above the limit a program of 200 files passed at. Without it Node.js
// gives the thread the limit of the process, about 2 GiB on a machine with less than 15 GiB of memory.
const PROGRAM_HEAP_MIB = 2560;
// The part of the machine's memory that the heap limits of the programs running at once may add up to.
const PROGRAM_MEMORY_SHARE = 0.75;
// A further program on a thread of its own pays from about a hundred files: each program first reads the sources its
// files import (one program took 3.7 s for 100 files and 6.5 s for 200; two took as long as one for 82). The calling
// thread, whose heap limit is that of the process, runs one program of at most as many files.
const TEST_FILES_PER_THREAD = 100;

/**
 * What the programs get of a machine with `memory` bytes. `heap` is the heap limit of a program's thread in MiB:
 * PROGRAM_HEAP_MIB, or the programs' share of the memory where that is less. `atOnce` is how many programs run at
 * once: one per thread of the budget while their heap limits together stay within that share, and one at least.
 */
export function programLimits(threads, memory = totalmem()) {
  const share = Math.max(1, Math.floor((memory * PROGRAM_MEMORY_SHARE) / 2 ** 20));
  const heap = Math.min(PROGRAM_HEAP_MIB, share);
  return { heap, atOnce: Math.min(threads, Math.floor(share / heap)) };
}

// What the 'promises' profile is told of node:assert, whose types are not installed: its two assertions that return a
// promise. The checker knows no other member. The file exists in the programs only.
const ASSERT_TYPES = path.join(root, 'scripts', 'sonar-rules.assert.d.ts');
const ASSERT_DECLARATIONS = `declare module 'node:assert' {
  interface Assert {
    rejects(...values: unknown[]): Promise<void>;
    doesNotReject(...values: unknown[]): Promise<void>;
    strict: Assert;
    [member: string]: any;
  }
  const assert: Assert;
  export default assert;
  export const rejects: Assert['rejects'];
  export const doesNotReject: Assert['doesNotReject'];
  export const strict: Assert;
}
declare module 'node:assert/strict' {
  export * from 'node:assert';
  export { default } from 'node:assert';
}
`;

/**
 * The dropped promises of the 'promises' profile in `files` (absolute paths), in order: one program checks them all.
 * Only the findings of its rule count: a file that does not parse is a finding of the profile that lints it.
 */
async function programFindings(cwd, files) {
  const settings = JSON.parse(fs.readFileSync(TYPED_SETTINGS, 'utf8')).compilerOptions;
  const { options, errors } = ts.convertCompilerOptionsFromJson(settings, root);
  if (errors.length)
    throw new Error(`${TYPED_SETTINGS}: ${ts.flattenDiagnosticMessageText(errors[0].messageText, ' ')}`);
  const host = ts.createCompilerHost(options);
  const read = host.getSourceFile;
  host.getSourceFile = (name, version, ...rest) =>
    path.resolve(name) === ASSERT_TYPES
      ? ts.createSourceFile(name, ASSERT_DECLARATIONS, version)
      : read(name, version, ...rest);
  const program = ts.createProgram({ rootNames: [...files, ASSERT_TYPES], options, host });
  const eslint = new ESLint(lintOptions(cwd, 'promises', 'off', program));
  const linted = new Map((await eslint.lintFiles(files)).map((lint) => [lint.filePath, lint.messages]));
  return files.map((file) => brief(linted.get(file) ?? []).filter(({ ruleId }) => ruleId === PROMISE_RULE));
}

/**
 * Every promise the changed test files `selected` start and drop, in whole files: a guard, no server rule, so nothing
 * of the base version is taken off. The files are dealt in path order to programs, one per TEST_FILES_PER_THREAD files
 * while more may run at once and enough for TEST_FILES_PER_PROGRAM. One program of at most TEST_FILES_PER_THREAD files
 * runs here; any other runs on a thread with a heap limit of `heap` MiB, `atOnce` at a time (see programLimits).
 */
async function promiseFindings(selected, { cwd, atOnce, heap }) {
  const start = performance.now();
  const files = selected.map(({ absolute }) => absolute);
  const programs = Math.max(
    Math.ceil(files.length / TEST_FILES_PER_PROGRAM),
    threadCount(files.length, TEST_FILES_PER_THREAD, atOnce) || 1,
  );
  const size = Math.ceil(files.length / programs);
  const parts = Array.from({ length: programs }, (_, part) => files.slice(part * size, (part + 1) * size)).filter(
    (part) => part.length,
  );
  const pool = files.length > TEST_FILES_PER_THREAD ? Math.min(atOnce, parts.length) : 0;
  const findings = new Array(parts.length);
  if (pool) {
    let next = 0;
    const take = async () => {
      while (next < parts.length) {
        const part = next++;
        await lintThread(
          { name: 'promises', cwd, files: parts[part] },
          (message) => (findings[part] = message.findings),
          heap,
        );
        if (!findings[part]) throw new Error(`No findings for the test files from ${parts[part][0]}.`);
      }
    };
    await Promise.all(Array.from({ length: pool }, take));
  } else findings[0] = await programFindings(cwd, files);
  debug(
    'promises: %d whole test files in %d program(s) on %d thread(s) in %s',
    files.length,
    parts.length,
    pool || 1,
    seconds(start),
  );
  return findings
    .flat()
    .flatMap((list, index) =>
      list.map(({ ruleId, line, message }) => ({ file: selected[index].file, line, rule: ruleId, message })),
    );
}

/** Findings in `after` that `before` does not have, matched by rule and trimmed line text. */
function newFindings(beforeMessages, before, afterMessages, after) {
  const key = (message, lines) => `${message.ruleId}|${(lines[message.line - 1] ?? '').trim()}`;
  const beforeLines = (before ?? '').split(/\r?\n/),
    afterLines = after.split(/\r?\n/);
  const old = new Map();
  for (const message of beforeMessages) {
    const id = key(message, beforeLines);
    old.set(id, (old.get(id) ?? 0) + 1);
  }
  return afterMessages.filter((message) => {
    if ((afterLines[message.line - 1] ?? '').includes('NOSONAR')) return false;
    const id = key(message, afterLines),
      left = old.get(id) ?? 0;
    if (left) old.set(id, left - 1);
    return !left;
  });
}

/** The changed JavaScript files of `cwd` against `mergeBase` that SonarQube analyses, with both versions' text. */
function changedFiles(cwd, mergeBase, scope) {
  const matches = (file, globs) => globs.some((glob) => path.matchesGlob(file, glob));
  const changed = [...changedPaths(cwd, mergeBase)]
    .filter(([file]) => SCRIPT.test(file))
    .map(([file, previous]) => ({ file, previous, test: matches(file, scope.tests) }))
    .filter(({ file, test }) => test || !matches(file, scope.exclusions));
  const bases = baseTexts(
    cwd,
    changed.filter(({ previous }) => previous).map(({ previous }) => `${mergeBase}:${previous}`),
  );
  const files = [];
  for (const { file, previous, test } of changed) {
    const after = fs.readFileSync(path.join(cwd, file), 'utf8');
    const before = previous ? bases.shift() : null;
    // A rename or mode change with the same content adds nothing.
    if (before !== after) files.push({ file, test, before, after, absolute: path.join(cwd, file) });
  }
  return files.sort((a, b) => a.file.localeCompare(b.file, 'en'));
}

/**
 * The brief findings of the `kind` ('current' or 'base') versions `items` ({ file, absolute, text }), in order: the
 * kept ones of a file-local profile, and a lint of every other text on this thread (`eslint()`) or on lint threads.
 */
async function versionFindings(name, kind, items, { cwd, threads, cache, eslint }) {
  const cached = CACHED_PROFILES.has(name);
  const ordered = !cached;
  const start = performance.now();
  const findings = items.map((item) => (cached ? cache.get(name, item) : undefined));
  const missing = [...findings.keys()].filter((index) => findings[index] === undefined);
  const pool = ordered
    ? threadCount(missing.length, TYPED_BASES_PER_THREAD, Math.min(threads, MOST_TYPED_BASE_THREADS))
    : threadCount(missing.length, TEXTS_PER_THREAD, threads);
  const texts = missing.map((index) => items[index]);
  const linted = [];
  if (pool) linted.push(...(await lintOnThreads(name, cwd, texts, pool, ordered)));
  else for (const { text, absolute } of texts) linted.push(await textFindings(eslint(), text, absolute));
  for (const [position, index] of missing.entries()) {
    findings[index] = linted[position];
    if (cached) cache.set(name, items[index], linted[position]);
  }
  debug(
    '%s: %d %s versions kept, %d linted on %d thread(s) in %s',
    name,
    items.length - missing.length,
    kind,
    missing.length,
    pool || 1,
    seconds(start),
  );
  return findings;
}

/** The brief findings of the current versions of the typed profile, linted from disk by ESLint's own worker threads. */
async function typedCurrentFindings(name, selected, threads) {
  const concurrency = threadCount(selected.length, FILES_PER_LINT_THREAD, threads) || 'off';
  const start = performance.now();
  const eslint = await ESLint.fromOptionsModule(
    new URL(`?profile=${name}&concurrency=${concurrency}`, import.meta.url),
  );
  const linted = new Map(
    (await eslint.lintFiles(selected.map(({ absolute }) => absolute))).map((lint) => [lint.filePath, lint.messages]),
  );
  debug('%s: %d current versions with ESLint concurrency %s in %s', name, selected.length, concurrency, seconds(start));
  return { eslint, current: selected.map(({ absolute }) => brief(linted.get(absolute) ?? [])) };
}

/** The new findings of one rule profile in `selected`; a base version is linted only when its file has findings. */
async function profileFindings(name, selected, scope, { cwd, threads, cache }) {
  let eslint, current;
  const options = { cwd, threads, cache, eslint: () => (eslint ??= new ESLint(lintOptions(cwd, name))) };
  if (CACHED_PROFILES.has(name)) {
    const texts = selected.map(({ file, absolute, after }) => ({ file, absolute, text: after }));
    current = await versionFindings(name, 'current', texts, options);
  } else ({ eslint, current } = await typedCurrentFindings(name, selected, threads));
  const found = [];
  for (const [index, item] of selected.entries()) {
    // A rule the project ignores on this file (sonar.issue.ignore.multicriteria) is not reported.
    const messages = current[index].filter(
      ({ ruleId }) =>
        !scope.ignored.some(
          ({ rule, resource }) => rule === sonarKey(ruleId ?? '') && path.matchesGlob(item.file, resource),
        ),
    );
    if (messages.length) found.push({ ...item, messages });
  }
  const based = found.filter(({ before }) => before != null);
  const texts = based.map(({ file, absolute, before }) => ({ file, absolute, text: before }));
  const old = new Map((await versionFindings(name, 'base', texts, options)).map((list, index) => [based[index], list]));
  const result = [];
  for (const item of found)
    for (const { ruleId, line, message } of newFindings(old.get(item) ?? [], item.before, item.messages, item.after))
      result.push({ file: item.file, line, rule: ruleId ?? 'parse', message });
  return result;
}

// A test file by its name, in whichever scope sonar-project.properties puts it.
const TEST_FILE = /\.test\.(?:mjs|cjs|js)$/;

/** The changed JavaScript files of `cwd` against the merge base of `base` and HEAD, with their new findings and the
 * `dropped` promises of the changed test files. Run it once per process: typescript-eslint keeps the first project
 * service of a thread. */
async function sonarRuleFindings({ cwd, base = 'origin/main' }) {
  const mergeBase = git(cwd, ['merge-base', base, 'HEAD']).trim();
  const scope = sonarScope();
  const files = changedFiles(cwd, mergeBase, scope);
  const tests = files.filter(({ test }) => test),
    sources = files.filter(({ test }) => !test);
  // The guard also takes a test file that the server analyses as a source.
  const guarded = files.filter(({ file, test }) => test || TEST_FILE.test(file));
  const guardedFiles = new Set(guarded.map(({ file }) => file));
  const threads = threadBudget();
  const memory = Number(process.env.PAQ_TEST_SONAR_RULES_MEMORY_MIB) * 2 ** 20 || totalmem();
  const options = { cwd, threads, ...programLimits(threads, memory), cache: findingCache(cwd) };
  // Before the typed profile, whose project service stays on this thread: a program can go once its files are checked.
  const dropped = guarded.length ? await promiseFindings(guarded, options) : [];
  const result = [...dropped];
  for (const [name, selected] of [
    ['tests', tests],
    ['main', sources],
    ['typed', sources],
  ]) {
    if (!selected.length) continue;
    const found = await profileFindings(name, selected, scope, options);
    // The dropped promises of a guarded file are the guard's findings: those of the typed profile are among them.
    result.push(...found.filter(({ file, rule }) => rule !== PROMISE_RULE || !guardedFiles.has(file)));
  }
  options.cache.save();
  result.sort((a, b) => a.file.localeCompare(b.file, 'en') || a.line - b.line);
  return { files: files.length, findings: result, dropped: dropped.length };
}

async function main(args) {
  if (args[0] === '--help' || args[0] === '-h') {
    console.log(`Usage: node scripts/sonar-rules.mjs [--base <rev>]
  --base <rev>   lint the JavaScript files that differ between the merge base with <rev> and the working tree
                 (untracked files included) of the working directory's repository; default origin/main
  --help         print this help
Reports new findings of the local SonarQube rule approximation and every promise a changed test file starts and
drops; exits 1 when there are any.`);
    return 0;
  }
  if (args.length && args[0] !== '--base') {
    console.error(`sonar-rules: unknown option ${args[0]} (see --help).`);
    return 2;
  }
  if (args.length && args.length !== 2) {
    console.error('Use: node scripts/sonar-rules.mjs [--base <rev>] (see --help)');
    return 2;
  }
  const report = await sonarRuleFindings({ cwd: process.cwd(), base: args[1] });
  for (const { file, line, rule, message } of report.findings) console.log(`${file}:${line} ${rule} ${message}`);
  const added = report.findings.length - report.dropped;
  console.log(
    `${report.files} changed JavaScript file(s); ${added} new finding(s) of the local SonarQube rule approximation, ${report.dropped} dropped promise(s) in changed test files.`,
  );
  if (added) console.log('Fix each finding, or justify a deliberate one with `// NOSONAR: <reason>` on its line.');
  if (report.dropped)
    console.log(
      'In a test file, await or return each promise, or mark a deliberate one with `void` and a comment that says why (no NOSONAR).',
    );
  return report.findings.length ? 1 : 0;
}

// A lint thread of this module carries its job. The options module instances that ESLint imports carry a profile and
// never run the command.
const lintJob = isMainThread ? undefined : workerData?.[LINT_JOB];
if (lintJob?.files) {
  parentPort.postMessage({ findings: await programFindings(lintJob.cwd, lintJob.files) });
  parentPort.postMessage({ done: true });
} else if (lintJob) await lintSequence(lintJob);
else if (!profile && isMainThread && isEntryPoint(import.meta.url))
  process.exitCode = await main(process.argv.slice(2));
