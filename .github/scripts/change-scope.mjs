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
      const folder = path.posix.dirname(file);
      for (let parent = folder; parent !== '.'; parent = path.posix.dirname(parent))
        for (const consumer of reverse.get(parent) ?? []) consumers.add(consumer);
      for (const { directory, suffix, consumer } of templates)
        if (folder === directory && file.endsWith(suffix)) consumers.add(consumer);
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

function expandChange(file, scope, reverse, seen) {
  const pending = [file];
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

// Dependencies, templates, build/workflow changes and unknown paths select every suite.
function sharedChange(file) {
  if (sdkFixture.test(file)) return false;
  return dependencyFile.test(file) || (!secondary.test(file) && !/^(?:lense|test|test-browser|mirage)\//.test(file));
}

function classifyOneChange(file, scope, getReverse, seen) {
  // A document that a test reads, such as a settings table, still selects that suite.
  const isSecondary = secondary.test(file);
  if (isSecondary && !getReverse().get(file).size) return;
  scope.runtime = true;
  if (overlayPresentation.has(file)) {
    scope.lense = true;
    return;
  }
  expandChange(file, scope, getReverse(), seen);
  if (isSecondary || sdkFixture.test(file)) return;
  // These browser modules are also served through URL mappings, not only filesystem imports.
  if (/^(?:lense\/setup\/|mirage\/admin\/)/.test(file)) scope.lense = scope.mirage = true;
  // The Lense suite compares every public declaration with its module. It finds them through package.json exports,
  // so no import names them.
  if (/\.d\.[cm]?ts$/.test(file)) scope.lense = true;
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
  if (files.some(sharedChange)) {
    scope.lense = scope.mirage = scope.examples = scope.smoke = scope.runtime = true;
  } else {
    // Consumers only add suites. Visit each once per range and stop when all three are selected.
    const seen = new Set();
    for (const file of files) {
      if (scope.lense && scope.mirage && scope.examples) break;
      classifyOneChange(file, scope, getReverse, seen);
    }
  }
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

// Long suites run as node:test file shards (ci.mjs --shard): together the shards of a lane run every file once, and the
// gate of each workflow requires every leg. Each target has its own counts: Windows and Edge run the same files more
// slowly than Linux Chromium, and coverage slows the SonarQube lanes. The hosted counts are sized for the account's
// limit of concurrent jobs, which CI, SonarQube, Security and Docker share when one push starts them together: a job
// takes about twelve minutes, and a further shard of a lane makes more jobs wait for a runner than it shortens. A job
// spends less than an eighth of its time on set-up, so fewer, longer jobs cost no more runner time. shardFiles in
// scripts/ci.mjs levels the shards of a lane with the seconds recorded for each file (scripts/shard-weights.json); a
// shard cannot be shorter than its longest file.
const SHARDS = {
  unit: {
    // Full local validation (scripts/ci.mjs) runs several lanes at once on one machine: its shards are sized so that
    // the workers finish together, not for a runner. A hosted count does not change this split.
    local: { lense: 3, mirage: 6 },
    'ubuntu-26.04': { mirage: 5 },
    'windows-2025': { lense: 2, mirage: 6 },
    // The SonarQube coverage lanes, on Linux under Node coverage.
    coverage: { lense: 2, mirage: 6 },
  },
  browser: {
    local: { lense: 2, mirage: 3 },
    'ubuntu-26.04/chromium': { mirage: 2 },
    'windows-2025/chromium': { mirage: 2 },
    'windows-2025/msedge': { lense: 2, mirage: 3 },
    coverage: { mirage: 2 },
  },
};
const BROWSER_RUNNERS = [
  ['ubuntu-26.04', 'chromium'],
  ['windows-2025', 'chromium'],
  ['windows-2025', 'msedge'],
];

/**
 * The lanes of the suites for one target: `local` (the default), `coverage`, a hosted runner image for unit lanes or
 * `<image>/<channel>` for browser lanes. A whole suite is one lane without a shard.
 */
export function ciLanes(kind, suites, target = 'local') {
  const counts = SHARDS[kind]?.[target];
  if (!counts) throw new Error(`No ${kind} lanes are defined for ${target}.`);
  return suites.flatMap((suite) => {
    const total = counts[suite] ?? 1;
    if (total === 1) return [{ suite }];
    return Array.from({ length: total }, (_, index) => ({ suite, shard: `${index + 1}/${total}` }));
  });
}

/** Every hosted browser lane: each suite runs completely on Linux Chromium, Windows Chromium and Windows Edge. */
export function browserLanes(suites) {
  return suites.flatMap((suite) =>
    BROWSER_RUNNERS.flatMap(([os, channel]) =>
      ciLanes('browser', [suite], `${os}/${channel}`).map((lane) => ({ ...lane, os, channel })),
    ),
  );
}

/** The SonarQube coverage matrix: every suite's unit and browser lane with the artifact its report is uploaded as. */
export function coverageLanes(suites = ['lense', 'mirage', 'examples']) {
  return suites.flatMap((suite) =>
    ['unit', 'browser'].flatMap((lane) =>
      ciLanes(lane, [suite], 'coverage').map(({ shard = '' }) => {
        const part = shard ? `-${shard.replace('/', '-of-')}` : '';
        return { suite, lane, shard, artifact: `${suite}-${lane}${part}` };
      }),
    ),
  );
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

const SONAR_WORKFLOW = '.github/workflows/sonarqube.yml';

/** The base branches whose pull requests start a workflow: the `on.pull_request.branches` list in its text. */
export function pullRequestBases(workflow) {
  const lines = workflow.split(/\r?\n/);
  const bases = [];
  let listed = false;
  for (const line of lines.slice(lines.indexOf('  pull_request:') + 1 || lines.length)) {
    if (/^ {0,3}\S/.test(line)) break;
    if (/^ {4}\S/.test(line)) listed = line.trimEnd() === '    branches:';
    const item = /^ {6}- (['"]?)(\S+)\1\s*$/.exec(line);
    if (listed && item) bases.push(item[2]);
  }
  return bases;
}

const MERGEABILITY_ATTEMPTS = 6;

/** Pull request `number` as GitHub answers it once it has decided whether the branches conflict, or at the last attempt. */
async function decidedPullRequest(request, repository, number, pause) {
  let pull;
  for (let attempt = 0; attempt < MERGEABILITY_ATTEMPTS; attempt++) {
    if (attempt) await pause();
    pull = await request(`/repos/${repository}/pulls/${number}`);
    if (typeof pull.mergeable === 'boolean') break;
  }
  return pull;
}

/**
 * The number of the open pull request whose SonarQube run is expected to analyse the pushed commit, if there is one.
 * That run scans the pull request's source branch at its head, which is the branch analysis of the push run. Only a
 * pull request that starts that run and analyses counts: from this repository, open at the pushed commit, into a base
 * branch of the workflow, without merge conflicts and with changes SonarQube analyses. This is an expectation, not a
 * result: what the run did is read by pullRequestAnalysis. The default branch is always analysed by its own push run,
 * which the release gates require. `request` answers a GitHub REST path with its parsed JSON.
 */
export async function analysingPullRequest({
  event,
  eventName,
  env = process.env,
  root = toolkitRoot,
  request,
  pause = () => new Promise((resolve) => setTimeout(resolve, 3000)),
}) {
  const repository = env.GITHUB_REPOSITORY;
  const branch = env.GITHUB_REF_NAME;
  const sha = env.GITHUB_SHA;
  if (eventName !== 'push' || !repository || !branch || !sha || env.GITHUB_REF !== `refs/heads/${branch}`) return;
  if (branch === 'main' || branch === event.repository?.default_branch) return;
  // The workflow starts no analysis for a pull request that Dependabot updates.
  if (env.GITHUB_ACTOR === 'dependabot[bot]') return;
  const bases = pullRequestBases(fs.readFileSync(path.join(root, SONAR_WORKFLOW), 'utf8'));
  const head = encodeURIComponent(`${repository.split('/')[0]}:${branch}`);
  const pulls = await request(`/repos/${repository}/pulls?state=open&head=${head}&per_page=100`);
  for (const listed of pulls) {
    const candidate =
      listed.head?.repo?.full_name === repository &&
      listed.head.ref === branch &&
      listed.head.sha === sha &&
      bases.includes(listed.base?.ref);
    if (!candidate) continue;
    // GitHub starts no pull request run while the branches conflict, and decides that some time after a push.
    const pull = await decidedPullRequest(request, repository, listed.number, pause);
    if (pull.state !== 'open' || pull.mergeable !== true || pull.head?.sha !== sha || !pull.base?.sha) continue;
    const scope = githubScope(
      { pull_request: { base: { sha: pull.base.sha }, head: { sha } } },
      'pull_request',
      env,
      root,
    );
    if (scope.sonar) return pull.number;
  }
}

/**
 * The jobs of the SonarQube workflow whose success in a pull request run is the analysis of the run's head: both
 * scans, and the gate, which also requires every coverage lane.
 */
export const PULL_REQUEST_ANALYSIS_JOBS = Object.freeze([
  'SonarQube full-source branch analysis',
  'SonarQube analysis and quality gate',
  'Sonar gate',
]);
const UNSUCCESSFUL_RUNS = new Set(['failure', 'timed_out', 'startup_failure']);
// Of several runs for one commit, the state that tells most counts.
const TELLS_MORE = { none: 0, failed: 1, running: 2 };

/**
 * What the pull request runs of the SonarQube workflow say about one commit of a branch of this repository:
 * - `passed`: a run for exactly that head ended, and each of its analysis jobs succeeded;
 * - `running`: no run passed and one has not ended (queued, waiting, in progress, or being run again);
 * - `failed`: no run passed or is running, and one ended without success;
 * - `none`: nothing analysed the commit. There is no run (`absent`), or every run was cancelled or skipped, or a
 *   successful run had nothing to analyse.
 * A cancelled run and a run for another head, another branch or a fork never count as an analysis. `run` is the id of
 * the run the state comes from.
 */
export async function pullRequestAnalysis({ repository, branch, sha, request }) {
  const workflow = path.basename(SONAR_WORKFLOW);
  const listed = await request(
    `/repos/${repository}/actions/workflows/${workflow}/runs?event=pull_request&head_sha=${sha}&per_page=100`,
  );
  const runs = listed?.workflow_runs;
  if (!Array.isArray(runs) || listed.total_count !== runs.length)
    throw new Error('GitHub did not list every pull request run of the commit');
  const own = runs.filter(
    (run) =>
      Number.isSafeInteger(run?.id) &&
      run.path === SONAR_WORKFLOW &&
      run.event === 'pull_request' &&
      run.head_sha === sha &&
      run.head_branch === branch &&
      run.head_repository?.full_name === repository,
  );
  let found = { state: 'none', absent: own.length === 0 };
  for (const run of own) {
    let state = 'none';
    if (run.status !== 'completed') state = 'running';
    else if (UNSUCCESSFUL_RUNS.has(run.conclusion)) state = 'failed';
    else if (run.conclusion === 'success') {
      // The jobs of the latest attempt. A run that had nothing to analyse succeeds with its scans skipped.
      const { jobs } = await request(`/repos/${repository}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`);
      if (!Array.isArray(jobs)) throw new Error('GitHub did not list the jobs of the pull request run');
      const analysed = PULL_REQUEST_ANALYSIS_JOBS.every((name) => {
        const named = jobs.filter((job) => job?.name === name);
        const [job] = named;
        return named.length === 1 && job.head_sha === sha && job.status === 'completed' && job.conclusion === 'success';
      });
      if (analysed) return { state: 'passed', run: run.id };
    }
    if (TELLS_MORE[state] > TELLS_MORE[found.state]) found = { state, run: run.id };
  }
  return found;
}

const RUN_POLL_MS = 30_000;
// In polls. GitHub starts a pull request run within five minutes of the push. A run that waits behind another run of
// its pull request ends within five and a half hours, which the timeout of the scope job leaves room for.
const RUN_APPEARS_WITHIN = 10;
const RUN_ENDS_WITHIN = 660;
const UNANSWERED_POLLS = 5;

/** The run a wait follows from now on; `running` is told of it when the wait did not follow it before. */
function followedRun(followed, run, running) {
  if (followed !== run) running(run);
  return run;
}

/** Whether a poll without a run ends the wait: a followed run is gone, a run analysed nothing, or none appeared in time. */
const endsWithoutAnalysis = (answer, followed, poll, appears) =>
  followed !== undefined || !answer.absent || poll + 1 >= appears;

/**
 * Waits until the pull request runs of the SonarQube workflow have a result for the commit, and answers it:
 * `passed` or `failed` as pullRequestAnalysis says; `none` when no run appeared in time, or a run that was there
 * was cancelled or analysed nothing; `unfinished` when a run is still running at the end of the wait. A run that
 * replaces a cancelled one for the same head is waited for like the first. `running` is told the id of each run the
 * wait begins to follow. A question GitHub does not answer is asked again at the next poll; the last of
 * UNANSWERED_POLLS in a row is thrown.
 */
export async function awaitedPullRequestAnalysis({
  repository,
  branch,
  sha,
  request,
  pause = () => new Promise((resolve) => setTimeout(resolve, RUN_POLL_MS)),
  appears = RUN_APPEARS_WITHIN,
  ends = RUN_ENDS_WITHIN,
  running = () => {},
}) {
  let followed;
  let unanswered = 0;
  for (let poll = 0; poll < ends; poll++) {
    if (poll) await pause();
    let answer;
    try {
      answer = await pullRequestAnalysis({ repository, branch, sha, request });
    } catch (error) {
      unanswered += 1;
      if (unanswered === UNANSWERED_POLLS) throw error;
      continue;
    }
    unanswered = 0;
    if (answer.state === 'passed' || answer.state === 'failed') return answer;
    if (answer.state === 'running') followed = followedRun(followed, answer.run, running);
    else if (endsWithoutAnalysis(answer, followed, poll, appears)) return { state: 'none' };
  }
  return { state: 'unfinished', run: followed };
}

async function githubRequest(pathname, env = process.env) {
  const response = await fetch(`${env.GITHUB_API_URL || 'https://api.github.com'}${pathname}`, {
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${env.OPEN_PULL_REQUESTS_TOKEN}`,
      'x-github-api-version': '2022-11-28',
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`GitHub answered HTTP ${response.status}`);
  return response.json();
}

/**
 * The scope of a push run of the SonarQube workflow, which passes the token on pushes only. The run repeats no
 * analysis that a pull request run of the same commit passed: it waits for that run, and its gate then reports that
 * analysis. It fails when that analysis failed or has not ended, and analyses the commit itself when no pull request
 * run did (none started, it was cancelled, or it analysed nothing) and in any doubt.
 */
async function withoutRepeatedAnalysis(scope, event) {
  const env = process.env;
  if (!scope.sonar || !env.OPEN_PULL_REQUESTS_TOKEN) return scope;
  const link = (run) => `${env.GITHUB_SERVER_URL || 'https://github.com'}/${env.GITHUB_REPOSITORY}/actions/runs/${run}`;
  let result;
  try {
    const number = await analysingPullRequest({
      event,
      eventName: env.GITHUB_EVENT_NAME,
      root: process.cwd(),
      request: githubRequest,
    });
    if (number === undefined) return scope;
    console.error(`[sonar] Pull request #${number} starts a run of this workflow that analyses this commit.`);
    result = await awaitedPullRequestAnalysis({
      repository: env.GITHUB_REPOSITORY,
      branch: env.GITHUB_REF_NAME,
      sha: env.GITHUB_SHA,
      request: githubRequest,
      running: (run) => console.error(`[sonar] Waiting for ${link(run)}.`),
    });
  } catch (error) {
    console.error(
      `[sonar] Could not learn whether a pull request run analyses this commit: ${error.message}. This run analyses it.`,
    );
    return scope;
  }
  if (result.state === 'passed') {
    console.error(
      `[sonar] ${link(result.run)} analysed this commit and its branch and passed; this run repeats nothing.`,
    );
    return { ...scope, sonar: false };
  }
  if (result.state === 'failed')
    throw new Error(`The pull request run ${link(result.run)} analysed this commit and did not pass.`);
  if (result.state === 'unfinished')
    throw new Error(`The pull request run ${link(result.run)} that analyses this commit has not ended.`);
  console.error('[sonar] No pull request run analysed this commit; this run analyses it.');
  return scope;
}

async function writeGithubScope() {
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const scope = await withoutRepeatedAnalysis(
    githubScope(event, process.env.GITHUB_EVENT_NAME, process.env, process.cwd()),
    event,
  );
  const suites = suitesForScope(scope);
  const outputs = {
    ...scope,
    suites: JSON.stringify(suites.length ? suites : ['none']),
    units_linux: JSON.stringify(suites.length ? ciLanes('unit', suites, 'ubuntu-26.04') : [{ suite: 'none' }]),
    units_windows: JSON.stringify(suites.length ? ciLanes('unit', suites, 'windows-2025') : [{ suite: 'none' }]),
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

if (isEntryPoint(import.meta.url)) {
  try {
    await writeGithubScope();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
