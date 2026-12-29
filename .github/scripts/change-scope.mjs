import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isEntryPoint } from '../../lense/entry-point.mjs';
import { baseVersion } from '../../scripts/release-version.mjs';

const toolkitRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const releaseMetadataFiles = ['package.json', 'package-lock.json', 'paqvilo-lock.json'];
const sdkFixture =
  /^mirage\/test-sdk\/(?:azure-clients|cert-auth|dynamics-web-api|functions-worker|python-dataverse|serviceclient|tds|webapi-samples)\//;
const dependencyFile =
  /(?:^|\/)(?:package(?:-lock)?\.json|(?:npm-shrinkwrap|paqvilo-lock)\.json|packages\.lock\.json|requirements\.lock\.txt|[^/]+\.(?:cs|fs|vb|pcf|cds)proj)$/;
const documentationPaths = /^(?:docs\/|mirage\/docs\/|examples\/)/;
const topLevelDocumentation = new Set([
  'README.md',
  'AGENTS.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'CODE_OF_CONDUCT.md',
  'mirage/README.md',
  'LICENSE',
  'NOTICE',
]);
export const validationPolicyTests = [
  'test/ci-receipts.test.mjs',
  'test/ci-release-branch.test.mjs',
  'test/contribution-gates.test.mjs',
  'test/docker-workflow.test.mjs',
  'test/entry-point.test.mjs',
  'test/init-release.test.mjs',
  'test/local-validation-parity.test.mjs',
  'test/preview-release.test.mjs',
  'test/public-api.test.mjs',
  'test/release.test.mjs',
  'test/script-help.test.mjs',
  'test/verify-sonar-branch.test.mjs',
  'test/verify-sonar-sharding.test.mjs',
  'test/workflow-npm-bootstrap.test.mjs',
];
const validationPolicyFiles = new Set([
  '.github/scripts/change-scope.mjs',
  '.github/workflows/ci.yml',
  '.github/workflows/docker.yml',
  '.github/workflows/release.yml',
  '.github/workflows/sonarqube.yml',
  'scripts/ci.mjs',
  'scripts/git-hooks.mjs',
  'scripts/release-check.mjs',
  'scripts/release-gates.mjs',
  'scripts/release-version.mjs',
  'test/fixtures/public-api.json',
  ...validationPolicyTests,
]);
const sourceRoots = [
  'bin',
  'lense',
  'mirage',
  'prism',
  'test',
  'test-browser',
  'examples/project',
  'examples/company-operations',
  'examples/implicit-grant',
];
const secondary =
  /^(?:docs\/|site\/|mirage\/(?:README\.md$|docs\/)|examples\/(?:project|company-operations)\/(?:[^/]+\/)*README\.md$|(?:README\.md|AGENTS\.md|CONTRIBUTING\.md|SECURITY\.md|CODE_OF_CONDUCT\.md|LICENSE|NOTICE)$|\.github\/(?:ISSUE_TEMPLATE\/|DISCUSSION_TEMPLATE\/|PULL_REQUEST_TEMPLATE\.md$|CODEOWNERS$|release\.yml$|workflows\/pages\.yml$))/; // NOSONAR: regex kept: a rewrite would change matches or captures
// These files execute only inside the Lense overlay. The development CLI imports them to
// launch an overlay from Mirage, but that import does not make them simulation runtime code.
const overlayPresentation = new Set([
  'lense/panel-ui.mjs',
  'lense/model-driven-actions-ui.mjs',
  'lense/model-driven-inspector-ui.mjs',
  'lense/xray-ui.mjs',
]);

function indexSourceFile(file, root, add, resolveSelf, templates) {
  const consumer = path.relative(root, file).replaceAll('\\', '/');
  const source = fs.readFileSync(file, 'utf8');
  for (const match of source.matchAll(
    /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g,
  )) {
    const resolved = resolveSelf(match[1]);
    if (resolved) add(resolved, consumer);
  }
  // A bare './' or '../' is usually a URL, not a reference to every sibling file.
  for (const match of source.matchAll(/(['"`])(\.\.?\/(?:\.\.\/)*[^'"`$\n./][^'"`$\n]*)\1/g))
    add(path.resolve(path.dirname(file), match[2]), consumer);
  for (const match of source.matchAll(/`(\.\.?\/[^`$\n]*\/)\$\{[^}`]*\}([^`$/\n]*)`/g)) {
    const directory = path.relative(root, path.resolve(path.dirname(file), match[1])).replaceAll('\\', '/');
    if (!directory.startsWith('../')) templates.push({ directory, suffix: match[2], consumer });
  }
}

function visitSources(directory, root, add, resolveSelf, templates) {
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || ['node_modules', '.git', '.paqvilo', 'bin', 'obj', 'out'].includes(entry.name))
      continue;
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) visitSources(file, root, add, resolveSelf, templates);
    else if (/\.[cm]?js$/.test(entry.name)) indexSourceFile(file, root, add, resolveSelf, templates);
  }
}

// Literal references only expand a suite selection; they never authorize skipping an unknown path.
// Tests and package self-imports are included so a cross-tool integration test selects its suite too.
// Besides imports, any quoted relative path counts: tests read documents and fixtures and spawn
// CLIs through `new URL('../x', import.meta.url)`, and a directory reference covers its contents.
// A template such as `../mirage/${tool}.mjs` references every matching file in that directory.
export function dependencyConsumers(root = toolkitRoot) {
  const reverse = new Map();
  const templates = [];
  const pkg = fs.existsSync(path.join(root, 'package.json'))
    ? JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
    : {};
  const add = (dependency, consumer) => {
    const name = path.relative(root, dependency).replaceAll('\\', '/');
    if (name.startsWith('../') || path.isAbsolute(name)) return;
    if (!reverse.has(name)) reverse.set(name, new Set());
    reverse.get(name).add(consumer);
  };
  function resolveSelf(specifier) {
    if (!specifier.startsWith(`${pkg.name}/`)) return null;
    const key = `.${specifier.slice(pkg.name.length)}`;
    // A conditional entry names the module as its default beside the type declarations.
    const entry = pkg.exports?.[key];
    const exact = entry?.default ?? entry;
    if (typeof exact === 'string') return path.resolve(root, exact);
    for (const [pattern, target] of Object.entries(pkg.exports ?? {})) {
      if (!pattern.endsWith('/*') || typeof target !== 'string' || !key.startsWith(pattern.slice(0, -1))) continue;
      return path.resolve(
        root,
        target.replaceAll('*', () => key.slice(pattern.length - 1)),
      );
    }
    return null;
  }
  for (const directory of sourceRoots) visitSources(path.join(root, directory), root, add, resolveSelf, templates);
  return {
    // A changed file is consumed through its own path, any referenced ancestor directory or a template.
    get(file) {
      const consumers = new Set(reverse.get(file));
      for (let parent = path.posix.dirname(file); parent !== '.'; parent = path.posix.dirname(parent))
        for (const consumer of reverse.get(parent) ?? []) consumers.add(consumer);
      for (const { directory, suffix, consumer } of templates)
        if (path.posix.dirname(file) === directory && file.endsWith(suffix)) consumers.add(consumer);
      return consumers;
    },
  };
}

function initialScope() {
  return {
    runtime: false,
    package: false,
    dependencies: false,
    quality: false,
    lense: false,
    mirage: false,
    examples: false,
    smoke: false,
    site: false,
    full: false,
    sdk: false,
    versionOnly: false,
    localCodeql: false,
    sonar: false,
    policyOnly: false,
    guides: false,
    // Required code-scanning comparisons need the same configurations as main,
    // including PRs that change only documentation or one source language.
    codeql: true,
    languages: JSON.stringify(['actions', 'csharp', 'javascript-typescript']),
  };
}

function expandChange(file, scope, reverse) {
  const pending = [file],
    seen = new Set();
  while (pending.length) {
    const current = pending.pop();
    if (seen.has(current)) continue;
    seen.add(current);
    if (/^(?:lense|test|test-browser)\//.test(current)) scope.lense = true;
    if (current.startsWith('mirage/')) scope.mirage = true;
    if (current.startsWith('examples/')) scope.examples = true;
    // Mirage and both example browser scripts load this bootstrap via npm commands outside the import graph.
    if (current === 'test/browser-bootstrap.mjs') scope.mirage = scope.examples = true;
    for (const consumer of reverse.get(current) ?? []) pending.push(consumer);
  }
}

function setInitialChangeFlags(files, scope) {
  scope.guides = files.some((file) => file.endsWith('.md'));
  scope.package = files.some((file) => !/^(?:site\/|\.github\/|SECURITY\.md$|CODE_OF_CONDUCT\.md$)/.test(file));
  scope.dependencies = files.some((file) => dependencyFile.test(file));
  scope.site = files.some((file) =>
    /^(?:site\/|docs\/assets\/|scripts\/build-site\.mjs$|\.github\/workflows\/pages\.yml$)/.test(file),
  );
  scope.smoke = files.some((file) =>
    /^(?:bin\/|test\/public-api-contract\.mjs$|lense\/(?:api|cli|project-scaffold|project-editor)\.mjs$|mirage\/(?:api|cli|acceptance-api|testing|fixtures|packs)\.mjs$)/.test(
      file,
    ),
  );
}

function classifyOneChange(file, scope, getReverse) {
  if (secondary.test(file)) {
    // A document that a test reads, such as a settings table, still selects that suite.
    if (!getReverse().get(file).size) return;
    scope.runtime = true;
    expandChange(file, scope, getReverse());
    return;
  }
  scope.runtime = true;
  if (overlayPresentation.has(file)) {
    scope.lense = true;
    return;
  }
  if (sdkFixture.test(file)) {
    expandChange(file, scope, getReverse());
    return;
  }
  if (/^(?:lense|test|test-browser|mirage)\//.test(file) && !/(?:^|\/)package(?:-lock)?\.json$/.test(file)) {
    expandChange(file, scope, getReverse());
    // These browser modules are also served through URL mappings, not only filesystem imports.
    if (/^(?:lense\/setup\/|mirage\/admin\/)/.test(file)) scope.lense = scope.mirage = true;
    // The Lense suite compares every public declaration with its module. It finds them through package.json exports,
    // so no import names them.
    if (/\.d\.[cm]?ts$/.test(file)) scope.lense = true;
  } else {
    // Dependencies, templates, build/workflow changes and new paths remain shared until classified.
    scope.lense = scope.mirage = scope.examples = scope.smoke = true;
  }
}

function affectsSonar(file) {
  if (topLevelDocumentation.has(file) || /^(?:docs\/assets|site\/media)\//.test(file)) return false;
  return !(file.endsWith('.md') && documentationPaths.test(file));
}

function releaseMetadata(root, revision) {
  const run = (args) =>
    /* NOSONAR */ spawnSync('git', ['--no-optional-locks', ...args], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
    });
  const tree = run(['ls-tree', revision, '--', ...releaseMetadataFiles]);
  if (
    tree.status !== 0 ||
    tree.stdout
      .trim()
      .split('\n')
      .filter((line) => line.startsWith('100644 blob ')).length !== 3
  )
    return null;
  const metadata = releaseMetadataFiles.map((file) => {
    const result = run(['show', `${revision}:${file}`]);
    return result.status === 0 ? JSON.parse(result.stdout) : null;
  });
  const version = metadata[0]?.version;
  baseVersion(version);
  if (
    !metadata.every((document) => document?.name === 'paqvilo' && document.version === version) ||
    !metadata.slice(1).every((lock) => lock.packages?.['']?.version === version)
  )
    return null;
  for (const document of metadata) delete document.version;
  for (const lock of metadata.slice(1)) delete lock.packages[''].version;
  return { version, metadata };
}

function changedReleaseMetadataOnly(files, { root, base, head }) {
  if (!base || !head || !releaseMetadataFiles.every((file) => files.includes(file))) return false;
  try {
    const before = releaseMetadata(root, base);
    const after = releaseMetadata(root, head);
    return Boolean(
      before && after && before.version !== after.version && isDeepStrictEqual(before.metadata, after.metadata),
    );
  } catch {
    // Missing or malformed evidence keeps the normal dependency and runtime checks.
    return false;
  }
}

// The commit hook only needs path flags and version evidence. Suite consumers cannot change its script list.
function changeInputs(files, { root = toolkitRoot, revisionRoot = root, full = false, base, head } = {}) {
  const scope = initialScope();
  setInitialChangeFlags(files, scope);
  if (!full && changedReleaseMetadataOnly(files, { root: revisionRoot, base, head })) {
    files = files.filter((file) => !releaseMetadataFiles.includes(file));
    scope.versionOnly = files.length === 0;
    setInitialChangeFlags(files, scope);
    scope.package = true;
  }
  scope.quality = files.length > 0;
  if (full) {
    for (const name of [
      'runtime',
      'package',
      'dependencies',
      'quality',
      'lense',
      'mirage',
      'examples',
      'smoke',
      'site',
      'full',
    ])
      scope[name] = true;
  }
  return { files, scope };
}

// Reuse the index only for a batch of questions about one fixed checkout. Each classification gets fresh flags.
export function createChangeClassifier({ ...options } = {}) {
  let reverse;
  const getReverse = () => (reverse ??= dependencyConsumers(options.root));
  return (files) => classifyInputs(changeInputs(files, options), getReverse);
}

export function classifyChanges(files, options) {
  return createChangeClassifier(options)(files);
}

function classifyInputs({ files, scope }, getReverse) {
  for (const file of files) classifyOneChange(file, scope, getReverse);
  if (files.some((file) => dependencyFile.test(file) && !sdkFixture.test(file)))
    scope.lense = scope.mirage = scope.examples = scope.smoke = scope.runtime = true;
  scope.sdk = scope.full || scope.mirage;
  scope.localCodeql = scope.runtime;
  scope.sonar = scope.runtime || files.some(affectsSonar);
  scope.policyOnly =
    !scope.full &&
    files.some((file) => validationPolicyFiles.has(file)) &&
    files.every(
      (file) => validationPolicyFiles.has(file) || file === 'CONTRIBUTING.md' || file === 'docs/repository-admin.md',
    );
  return scope;
}

export function suitesForScope(scope) {
  return ['lense', 'mirage', 'examples'].filter((suite) => scope[suite]);
}

// CI splits the longest suites into node:test file shards (ci.mjs --shard); together the shards
// run every file once, and the CI gate requires every leg. Local validation runs whole suites.
// Lense stays whole: one long file (mirage-stop-scope) bounds its wall time either way.
const SHARDS = { unit: { mirage: 3 }, browser: { mirage: 2 } };
export function ciLanes(kind, suites) {
  return suites.flatMap((suite) => {
    const total = SHARDS[kind][suite] ?? 1;
    if (total === 1) return [{ suite }];
    return Array.from({ length: total }, (_, index) => ({ suite, shard: `${index + 1}/${total}` }));
  });
}

export function browserLanes(suites) {
  return ciLanes('browser', suites).flatMap((lane) => [
    { ...lane, os: 'ubuntu-26.04', channel: 'chromium' },
    { ...lane, os: 'windows-2025', channel: 'chromium' },
    { ...lane, os: 'windows-2025', channel: 'msedge' },
  ]);
}

export function preCommitScripts(files, options) {
  const { scope } = changeInputs(files, options);
  return [
    ...(scope.quality ? ['quality'] : []),
    ...(scope.package ? ['release:check'] : []),
    ...(scope.site ? ['site:build'] : []),
  ];
}

export function classificationBase(root, base, head) {
  const mergeBase = /* NOSONAR */ spawnSync('git', ['--no-optional-locks', 'merge-base', '--', base, head], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  });
  return mergeBase.status === 0 ? mergeBase.stdout.trim() : undefined;
}

export function githubScope(event, eventName, env = process.env, root = toolkitRoot) {
  if (env.VALIDATE_PACKAGE_ONLY === 'true') return { ...initialScope(), package: true, smoke: true };
  const full = env.VALIDATE_ALL === 'true' || eventName === 'workflow_dispatch' || eventName === 'schedule';
  if (full) return classifyChanges([], { root, full: true });
  const base = event.pull_request?.base.sha ?? event.before;
  const head = event.pull_request?.head.sha ?? env.GITHUB_SHA;
  if (!base || /^0+$/.test(base) || !head) return classifyChanges([], { root, full: true });
  const revisions = event.pull_request ? [`${base}...${head}`] : [base, head];
  const diff = spawnSync(
    'git', // NOSONAR: fixed tool name resolved through PATH by developer tooling
    ['--no-optional-locks', 'diff', '--name-only', '--no-renames', '-z', ...revisions, '--'],
    {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  if (diff.status !== 0) throw new Error('Cannot determine changed files; refusing to skip validation.');
  const comparisonBase = event.pull_request ? classificationBase(root, base, head) : base;
  return classifyChanges(diff.stdout.split('\0').filter(Boolean), { root, base: comparisonBase, head });
}

if (isEntryPoint(import.meta.url)) {
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const scope = githubScope(event, process.env.GITHUB_EVENT_NAME, process.env, process.cwd());
  const suites = suitesForScope(scope);
  const outputs = {
    ...scope,
    suites: JSON.stringify(suites.length ? suites : ['none']),
    units: JSON.stringify(suites.length ? ciLanes('unit', suites) : [{ suite: 'none' }]),
    browsers: JSON.stringify(
      suites.length ? browserLanes(suites) : [{ suite: 'none', os: 'ubuntu-26.04', channel: 'chromium' }],
    ),
  };
  fs.appendFileSync(
    process.env.GITHUB_OUTPUT,
    Object.entries(outputs)
      .map(([key, value]) => `${key}=${value}\n`)
      .join(''),
  );
  console.log(JSON.stringify(scope));
}
