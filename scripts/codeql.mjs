// Local CodeQL gate: the CLI bundle, security-extended suites and code scanning configuration the Security workflow
// runs, over the validated tree as CI checks it out, failing on every result GitHub has not dismissed.
import { isEntryPoint } from '../lense/entry-point.mjs';
import { processTable } from '../lense/process-tree.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { classifyChanges } from '../.github/scripts/change-scope.mjs';
import { assertOwnedCiState } from './ci-workspace-lease.mjs';
import { childEnd } from './smoke-process.mjs';
import { createWorkFolder, endWorkFolder, sweepWorkFolders } from './work-folders.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// The bundle github/codeql-action@<action> installs (its src/defaults.json), with the release asset digests.
export const CODEQL_BUNDLE = {
  action: '536ab0cf61cdc964bbc218ac93b5274e7c297b2c',
  version: '2.27.7',
  assets: {
    win32: ['codeql-bundle-win64.tar.gz', '567208220678647fa65691b3b697beea6d942c3c751bb3719575a36222929c56'],
    linux: ['codeql-bundle-linux64.tar.gz', '3305b7323394d5a0e31b1804bdb6869ecb79417d14b8a7d1ae66e5fdc347ff60'],
    darwin: ['codeql-bundle-osx64.tar.gz', '28d9d65c3f477c859927e6c1cc6b52ae9c8939b310876ab130e862634cdff4ad'],
  },
};

export const codeqlLanguages = () => JSON.parse(classifyChanges([]).languages);
export const securitySuite = (language) => {
  const pack = language === 'javascript-typescript' ? 'javascript' : language;
  return `codeql/${pack}-queries:codeql-suites/${pack}-security-extended.qls`;
};
// The code scanning configuration file of the analysis of a language, as a repository path. A language without an
// entry is analysed without one, as in the Security workflow.
export const CODEQL_CONFIG = { 'javascript-typescript': '.github/codeql/javascript.yml' };
export const codeqlConfig = (language) => CODEQL_CONFIG[language] ?? null;
// The Security workflow runs the analysis of such a language as two jobs. Each job has the configuration above with
// a query filter added: the `listed` file selects the queries it lists and the `remaining` file every other query
// of the suite. This scan runs the suite whole, in one analysis; test/codeql-query-split.test.mjs pins that the two
// jobs together run exactly the queries of this scan, each once.
export const CODEQL_QUERY_SPLIT = {
  'javascript-typescript': {
    listed: '.github/codeql/javascript-listed.yml',
    remaining: '.github/codeql/javascript-remaining.yml',
  },
};
// The options that decide a result besides the analysed files; the commands below pass exactly these.
const CREATE_OPTIONS = ['--build-mode=none'];
const ANALYZE_OPTIONS = ['--expect-discarded-cache', '--format=sarif-latest'];
// The languages whose result the exported tree, the bundle and those options decide alone. C# is extracted without a
// build: what it finds also depends on the installed .NET SDK, on the NuGet packages it can restore at that moment and
// on MSBuild files outside the exported tree, none of which a key can name. It is analysed in every scan.
const REUSED_LANGUAGES = new Set(['actions', 'javascript-typescript']);
// The language whose analysis takes most of a scan: minutes, against seconds for the others. Its database creation and
// analysis run beside the database creation of the other languages (see languagePlan).
const LARGE_LANGUAGE = 'javascript-typescript';
// The languages whose extractor writes into the tree it reads: C# restores NuGet packages into the obj folders of its
// projects. No other database is created while one of these is: its extractor could read such a file half written.
const SOURCE_WRITERS = new Set(['csharp']);

/** The run folders this script creates in .paqvilo/ci/codeql-runs, and the script a process that owns one runs. */
export const CODEQL_RUNS = { prefix: 'run-', scripts: ['codeql.mjs'] };

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const literalPattern = (text) => text.replace(/[.+?^${}()|[\]\\]/g, String.raw`\$&`);

/** The files a `paths-ignore` list of a code scanning configuration leaves out, for the two entry forms CodeQL
 * was observed to apply as modelled here: a file or folder path from the repository root, and a name pattern below
 * any folder (such as that for `*.test.*` files). An entry of another form leaves out nothing here. */
export function configIgnores(entries) {
  const matchers = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (typeof entry !== 'string') continue;
    if (/^[\w.-]+(?:\/[\w.-]+)*$/.test(entry)) matchers.push((file) => file === entry || file.startsWith(`${entry}/`));
    else if (/^\*\*\/[\w.*-]+$/.test(entry)) {
      const name = new RegExp(`(?:^|/)${entry.slice(3).split('*').map(literalPattern).join('[^/]*')}$`);
      matchers.push((file) => name.test(file));
    }
  }
  return (file) => matchers.some((matches) => matches(file));
}

/** The exported files an analysis of a language can depend on, as one digest: every file except Markdown, which no
 * extractor reads, and what the language's configuration ignores. A file in doubt stays in, so it can only cost a
 * fresh analysis. */
function analysedFiles(source, language) {
  const config = codeqlConfig(language);
  let configuration = null,
    ignored = configIgnores([]);
  if (config) {
    try {
      configuration = fs.readFileSync(path.join(source, ...config.split('/')), 'utf8');
      ignored = configIgnores(YAML.parse(configuration)?.['paths-ignore']);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.name !== 'YAMLParseError') throw error;
    }
  }
  const hash = createHash('sha256');
  let files = 0;
  const visit = (directory, prefix) => {
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const file = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(absolute, file);
      else if (!/\.md$/i.test(file) && !ignored(file)) {
        const content = entry.isSymbolicLink() ? Buffer.from(fs.readlinkSync(absolute)) : fs.readFileSync(absolute);
        hash.update(`${file}\0${content.length}\0`).update(content);
        files += 1;
      }
    }
  };
  visit(source, '');
  return { configuration, files, digest: hash.digest('hex') };
}

/** Identifies one analysis of a language of REUSED_LANGUAGES with the pinned bundle by everything that decides its
 * result: analysed files, configuration, bundle, suite, options and platform. Threads and RAM do not change a result. */
function analysisKey(language, inputs, bundle, platform) {
  return sha256(
    JSON.stringify({
      // 2: results are kept only of scans by the pinned bundle. Earlier ones could come from a PAQ_CODEQL CLI.
      version: 2,
      language,
      platform,
      bundle: [bundle.version, bundle.assets?.[platform]?.[1] ?? null],
      suite: securitySuite(language),
      category: `/language:${language}`,
      create: CREATE_OPTIONS,
      analyze: ANALYZE_OPTIONS,
      configuration: inputs.configuration === null ? null : sha256(inputs.configuration),
      files: inputs.digest,
    }),
  );
}

/** The stored SARIF of an earlier complete analysis with this key; anything missing, unreadable or altered is no
 * stored result. */
function storedAnalysis(store, language, key) {
  try {
    const entry = JSON.parse(fs.readFileSync(path.join(store, `${key}.json`), 'utf8'));
    const text = fs.readFileSync(path.join(store, `${key}.sarif`), 'utf8');
    if (entry?.version !== 1 || entry.key !== key || entry.language !== language) return null;
    if (typeof entry.run !== 'string' || entry.sarifSha256 !== sha256(text)) return null;
    const sarif = JSON.parse(text);
    return Array.isArray(sarif?.runs) ? { entry, text, sarif } : null;
  } catch {
    return null;
  }
}

/** Publishes the SARIF first and its entry last: a reader accepts the pair only when the entry's digest matches. */
function storeAnalysis(store, entry, text) {
  for (const [name, contents] of [
    [`${entry.key}.sarif`, text],
    [`${entry.key}.json`, JSON.stringify({ ...entry, sarifSha256: sha256(text) }, null, 2) + '\n'],
  ]) {
    const temporary = path.join(store, `${name}.tmp-${randomUUID()}`);
    try {
      fs.writeFileSync(temporary, contents, { flag: 'wx' });
      fs.renameSync(temporary, path.join(store, name));
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
    ...options,
  });
  if (result.status !== 0)
    throw new Error(
      `${path.basename(command)} ${args[0]} failed: ${(result.stderr || result.error?.message || '').trim()}`,
    );
  return result.stdout;
}

/** Ends a command with the processes it started: the CLI runs its extractors and its evaluator as children. */
async function endCommandTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    // taskkill is addressed by its absolute path, so the stop does not depend on what PATH holds.
    const taskkill = path.join(process.env.SystemRoot ?? String.raw`C:\Windows`, 'System32', 'taskkill.exe');
    spawnSync(taskkill, ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
    return;
  }
  const tree = new Set([child.pid]);
  const table = await processTable();
  let size;
  do {
    size = tree.size;
    for (const row of table) if (tree.has(row.ppid)) tree.add(row.pid);
  } while (size !== tree.size);
  for (const pid of tree)
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      /* Ended meanwhile. */
    }
}

/**
 * Runs a command as `run` does and fails as it does, without blocking this process: the commands of two languages can
 * then run at once. Aborting `signal` ends the command with the processes it started, and the command fails.
 */
export async function runBeside(command, args, { signal, ...options } = {}) {
  let stdout = '',
    stderr = '';
  const failed = (reason) => new Error(`${path.basename(command)} ${args[0]} failed: ${(reason ?? '').trim()}`);
  let child;
  try {
    child = spawn(command, args, { cwd: root, windowsHide: true, ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    throw failed(error.message);
  }
  child.stdout?.setEncoding('utf8').on('data', (text) => (stdout += text));
  child.stderr?.setEncoding('utf8').on('data', (text) => (stderr += text));
  const end = () => {
    endCommandTree(child).catch(() => {});
  };
  if (signal?.aborted) end();
  else signal?.addEventListener('abort', end, { once: true });
  const { status, error } = await childEnd(child);
  signal?.removeEventListener('abort', end);
  if (status !== 0 || error) throw failed(stderr || error?.message);
  return stdout;
}

/**
 * How the analyses of a scan that have no stored result share its thread budget, or null when they run one after
 * another: with a budget of one thread, and when the large language or every other one has a stored result.
 *
 * Otherwise the database of the large language is created and analysed with one thread fewer, and that thread creates
 * the databases of the other languages meanwhile. Their analyses, seconds each, follow with the whole budget. So no
 * two analyses run at once: the memory limit, which the CLI applies to an analysis, is never divided, and the threads
 * handed out never exceed the budget. `threads` is the CLI's option: zero is every core, and a negative number leaves
 * that many unused.
 */
export function languagePlan(threads, fresh, cpus = availableParallelism()) {
  const others = fresh.filter((language) => language !== LARGE_LANGUAGE);
  const budget = threads > 0 ? threads : cpus + threads;
  if (budget < 2 || !others.length || others.length === fresh.length) return null;
  return { large: threads - 1, beside: 1 };
}

// Worktrees share one bundle: it lives beside the common Git directory, in the main checkout's ignored state.
function toolCache() {
  const common = run('git', ['--no-optional-locks', 'rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
  return path.join(path.dirname(common), '.paqvilo', 'tools', `codeql-${CODEQL_BUNDLE.version}`);
}

/** A completed bundle is immutable. Only its installer may replace incomplete
 * files, and another invocation waits without touching those files. */
export async function ensureCodeqlBundle({
  cache,
  digest,
  executable,
  install,
  wait = () => setTimeout(50),
  timeoutMs = 600000,
}) {
  const marker = path.join(cache, '.complete');
  const complete = () => {
    try {
      return fs.readFileSync(marker, 'utf8') === digest;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return false;
    }
  };
  if (complete()) return executable;
  fs.mkdirSync(cache, { recursive: true });
  const lock = path.join(cache, '.install.lock'),
    token = randomUUID(),
    deadline = Date.now() + timeoutMs;
  const lockAcquisition = acquireBundleInstallLock(lock, complete, deadline, wait);
  if (lockAcquisition === null) return executable;
  if (lockAcquisition !== true && !(await lockAcquisition)) return executable;
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, token }), { flag: 'wx' });
  let failure;
  try {
    if (!complete()) {
      // The cache is under this ESM checkout; bundle Node helpers are CommonJS.
      fs.writeFileSync(path.join(cache, 'package.json'), '{ "type": "commonjs" }\n');
      await install();
      fs.writeFileSync(marker, digest);
    }
  } catch (error) {
    failure = error;
  }
  releaseBundleInstallLock(lock, token, failure);
  if (failure) throw failure;
  return executable;
}

function acquireBundleInstallLock(lock, complete, deadline, wait) {
  if (complete()) return null;
  try {
    fs.mkdirSync(lock);
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (Date.now() >= deadline)
      throw new Error(
        `CodeQL bundle installation still owns ${lock}; inspect its installer before removing an abandoned lock.`,
        { cause: error },
      );
    return Promise.resolve(wait()).then(() => acquireBundleInstallLock(lock, complete, deadline, wait));
  }
}

function releaseBundleInstallLock(lock, token, failure) {
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8'));
    if (owner.token !== token) throw new Error('CodeQL installer ownership changed; retaining its lock.');
    fs.rmSync(lock, { recursive: true });
  } catch (error) {
    if (failure)
      throw new AggregateError(
        [failure, error],
        `${failure.message}; CodeQL installer cleanup failed: ${error.message}`,
        { cause: error },
      );
    throw error;
  }
}

const bundleExecutable = (cache, platform) =>
  path.join(cache, 'codeql', platform === 'win32' ? 'codeql.exe' : 'codeql');

/**
 * The CodeQL CLI a scan would run, when it is there already: the CLI PAQ_CODEQL names, or the pinned bundle an
 * earlier scan installed. Null otherwise; nothing is downloaded.
 */
export async function installedCodeql({ env = process.env, platform = process.platform } = {}) {
  if (env.PAQ_CODEQL) return codeqlExecutable({ env, platform });
  const asset = CODEQL_BUNDLE.assets[platform];
  if (!asset) return null;
  try {
    const cache = toolCache();
    return fs.readFileSync(path.join(cache, '.complete'), 'utf8') === asset[1]
      ? bundleExecutable(cache, platform)
      : null;
  } catch {
    // No Git checkout to hold the bundle, or no completed bundle in it.
    return null;
  }
}

export async function codeqlExecutable({ env = process.env, platform = process.platform } = {}) {
  if (env.PAQ_CODEQL) {
    const version = JSON.parse(run(env.PAQ_CODEQL, ['version', '--format=json'])).version;
    if (version !== CODEQL_BUNDLE.version)
      throw new Error(`PAQ_CODEQL is CodeQL ${version}; the Security workflow runs ${CODEQL_BUNDLE.version}.`);
    return env.PAQ_CODEQL;
  }
  const asset = CODEQL_BUNDLE.assets[platform];
  if (!asset)
    throw new Error(`No pinned CodeQL bundle for ${platform}; set PAQ_CODEQL to a ${CODEQL_BUNDLE.version} CLI.`);
  const cache = toolCache();
  const executable = bundleExecutable(cache, platform);
  return ensureCodeqlBundle({
    cache,
    executable,
    digest: asset[1],
    install: async () => {
      console.log(`[codeql] Downloading the pinned CodeQL ${CODEQL_BUNDLE.version} bundle once for every worktree.`);
      // Windows scanners can hold freshly extracted files, so serialize this
      // in-place installation instead of publishing a renamed bundle tree.
      fs.rmSync(path.join(cache, 'codeql'), { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
      const staging = fs.mkdtempSync(path.join(cache, '.download-'));
      try {
        run('gh', [
          'release',
          'download',
          `codeql-bundle-v${CODEQL_BUNDLE.version}`,
          '--repo',
          'github/codeql-action',
          '--pattern',
          asset[0],
          '--dir',
          staging,
        ]);
        const archive = path.join(staging, asset[0]);
        if ((await fileDigest(archive)) !== asset[1]) throw new Error('CodeQL bundle digest mismatch.');
        const tar =
          platform === 'win32'
            ? path.join(process.env.SystemRoot ?? String.raw`C:\Windows`, 'System32', 'tar.exe')
            : 'tar';
        run(tar, ['-xzf', archive, '-C', cache]);
      } finally {
        fs.rmSync(staging, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
      }
    },
  });
}

/** Readers see a complete immutable GitHub analysis, never a partially written
 * shared-cache file from a concurrent analysis. */
export function publishSarifCache(file, contents) {
  JSON.parse(contents);
  const temporary = `${file}.tmp-${randomUUID()}`;
  try {
    fs.writeFileSync(temporary, contents, { flag: 'wx' });
    try {
      fs.renameSync(temporary, file);
    } catch (error) {
      if (!['EEXIST', 'EPERM'].includes(error.code) || fs.readFileSync(file, 'utf8') !== contents) throw error;
    }
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

async function fileDigest(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

const resultKey = (rule, file, lineHash) => `${rule}\0${file}\0${lineHash}`;

function sarifResults(sarif) {
  return (sarif.runs ?? []).flatMap((entry) =>
    (entry.results ?? []).map((result) => {
      const location = result.locations?.[0]?.physicalLocation;
      return {
        rule: result.ruleId ?? result.rule?.id,
        file: location?.artifactLocation?.uri,
        line: location?.region?.startLine,
        column: location?.region?.startColumn,
        lineHash: result.partialFingerprints?.primaryLocationLineHash,
        message: result.message?.text ?? '',
      };
    }),
  );
}

/** Fingerprints of the analysis results that GitHub alerts on the same ref and commit record as dismissed. */
export function dismissedKeys(analysisSarif, alerts, commit) {
  const dismissed = alerts.filter(
    (alert) => alert.state === 'dismissed' && alert.most_recent_instance?.commit_sha === commit,
  );
  const keys = new Set();
  for (const result of sarifResults(analysisSarif)) {
    if (!result.lineHash) continue;
    const match = dismissed.some(({ rule, most_recent_instance: { location } }) => {
      return (
        rule.id === result.rule &&
        location.path === result.file &&
        location.start_line === result.line &&
        (location.start_column ?? 1) === (result.column ?? 1)
      );
    });
    if (match) keys.add(resultKey(result.rule, result.file, result.lineHash));
  }
  return keys;
}

/** Local results that would be open alerts: everything without a dismissed fingerprint. */
export function undismissedResults(localSarif, keys) {
  return sarifResults(localSarif).filter(
    (result) => !result.lineHash || !keys.has(resultKey(result.rule, result.file, result.lineHash)),
  );
}

function gh(endpoint, { accept, paginate = false } = {}) {
  const args = ['api', '--method', 'GET', endpoint, ...(accept ? ['-H', `Accept: ${accept}`] : [])];
  if (paginate) args.push('--paginate', '--slurp');
  const output = run('gh', args);
  return paginate ? JSON.parse(output).flat() : JSON.parse(output);
}

// Alert states are repository-wide; each ref's latest analyses supply the fingerprints for its dismissed alerts.
// Main and every open PR's merge ref cover dismissals made on the base, on a release PR and on this branch's PR.
function githubDismissals(cacheDirectory) {
  let repository;
  try {
    repository = run('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']).trim();
  } catch (error) {
    throw new Error(
      'The local CodeQL gate needs the GitHub CLI signed in to read dismissed alerts; run gh auth login.',
      { cause: error },
    );
  }
  const refs = [
    'refs/heads/main',
    ...gh(`repos/${repository}/pulls?state=open&per_page=100`, { paginate: true }).map(
      (pull) => `refs/pull/${pull.number}/merge`,
    ),
  ];
  const keys = new Set();
  for (const ref of refs) collectRefDismissals(repository, ref, cacheDirectory, keys);
  return keys;
}

function collectRefDismissals(repository, ref, cacheDirectory, keys) {
  const query = `ref=${encodeURIComponent(ref)}&tool_name=CodeQL&per_page=100`;
  const alerts = gh(`repos/${repository}/code-scanning/alerts?${query}&state=dismissed`, { paginate: true });
  if (!alerts.length) return;
  const latest = new Map();
  for (const analysis of gh(`repos/${repository}/code-scanning/analyses?${query}`, { paginate: true }))
    if (!latest.has(analysis.category)) latest.set(analysis.category, analysis); // Newest first.
  for (const analysis of latest.values()) {
    // An analysis never changes, so its SARIF is fetched once.
    const cached = path.join(cacheDirectory, `analysis-${analysis.id}.sarif`);
    let sarif;
    try {
      sarif = JSON.parse(fs.readFileSync(cached, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      const contents = run('gh', [
        'api',
        `repos/${repository}/code-scanning/analyses/${analysis.id}`,
        '-H',
        'Accept: application/sarif+json',
      ]);
      sarif = JSON.parse(contents);
      publishSarifCache(cached, contents);
    }
    for (const key of dismissedKeys(sarif, alerts, analysis.commit_sha)) keys.add(key);
  }
}

function codeqlResource(env, name, minimum, fallback) {
  const text = env[name];
  if (text === undefined) return fallback;
  const value = Number(text);
  if (!/^-?\d+$/.test(text) || !Number.isInteger(value) || value < minimum || value > 2147483647)
    throw new Error(`${name} must be an integer from ${minimum} through 2147483647.`);
  return value;
}

/**
 * The two steps of one language of a scan, and what they found. `begin` takes the stored result of the language, or
 * else creates its database and returns what `finish` needs to analyse it; a language with a stored result has none.
 * Both write the language's entry of the report, which lists the languages in their own order whichever begins first.
 * `context` is the scan's: its folder, CLI, memory limit, report, stored results and the signal that ends its commands.
 */
function languageSteps(context) {
  const { work, source, codeql, execute, keys, store, inputs, stored, manifest, save, log, ramMiB, signal } = context;
  const entries = new Map(),
    found = new Map();
  const timed = async (scan, field, args, options = {}) => {
    const phaseStarted = performance.now();
    try {
      await execute(codeql, args, { ...options, signal });
    } catch (error) {
      // The failure itself is reported once, by the scan; this names the language it belongs to.
      const outcome = signal.aborted ? 'ended with the failed scan' : 'failed';
      log(`[codeql] ${scan.language}: ${args[0]} ${args[1]} ${outcome}`);
      throw error;
    } finally {
      const finished = performance.now();
      scan.analysis[field] = finished - phaseStarted;
      scan.analysis.elapsedMs = finished - scan.started;
    }
  };
  const begin = async (language, threads) => {
    const database = path.join(work, `db-${language}`);
    const output = path.join(work, `${language}.sarif`);
    const analysis = {
      language,
      suite: securitySuite(language),
      category: `/language:${language}`,
      sarif: path.basename(output),
      status: 'creating',
    };
    // The configuration comes from the analysed tree, as the hosted checkout supplies it to the action.
    const config = codeqlConfig(language);
    if (config) analysis.config = config;
    // Only a language whose result is kept has inputs and a key (REUSED_LANGUAGES).
    if (inputs.has(language)) analysis.inputs = inputs.get(language);
    entries.set(language, analysis);
    manifest.analyses = manifest.languages.filter((name) => entries.has(name)).map((name) => entries.get(name));
    const scan = { language, analysis, database, output, started: performance.now() };
    const kept = stored.get(language);
    if (kept) {
      // The same matching as after a fresh analysis: a dismissal withdrawn since then fails this run.
      fs.writeFileSync(output, kept.text);
      const open = undismissedResults(kept.sarif, keys);
      analysis.reused = { run: kept.entry.run, completedAt: kept.entry.completedAt };
      analysis.status = 'complete';
      analysis.undismissed = open.length;
      analysis.elapsedMs = performance.now() - scan.started;
      save();
      log(
        `[codeql] ${language}: reused the analysis of ${kept.entry.run} (same analysed files, configuration and bundle): ${open.length} undismissed finding(s)`,
      );
      found.set(language, open);
      return null;
    }
    analysis.database = path.basename(database);
    save();
    await timed(
      scan,
      'createMs',
      [
        'database',
        'create',
        database,
        `--language=${language}`,
        ...CREATE_OPTIONS,
        `--source-root=${source}`,
        `--threads=${threads}`,
        '--overwrite',
        ...(config ? [`--codescanning-config=${path.join(source, ...config.split('/'))}`] : []),
      ],
      { cwd: source },
    );
    scan.created = performance.now();
    return scan;
  };
  const finish = async (scan, threads) => {
    const { language, analysis, database, output } = scan;
    // The elapsed time of a language is that of its commands, without a wait for its turn between them.
    scan.started += performance.now() - scan.created;
    analysis.status = 'analyzing';
    save();
    await timed(scan, 'analyzeMs', [
      'database',
      'analyze',
      database,
      securitySuite(language),
      // Each database serves one full scan, as in codeql-action's non-overlay-base runQueries.
      ...ANALYZE_OPTIONS,
      `--output=${output}`,
      `--sarif-category=/language:${language}`,
      `--threads=${threads}`,
      ...(ramMiB === null ? [] : [`--ram=${ramMiB}`]),
    ]);
    const sarif = fs.readFileSync(output, 'utf8');
    const open = undismissedResults(JSON.parse(sarif), keys);
    analysis.status = 'complete';
    analysis.undismissed = open.length;
    save();
    // Only an analysis that ran to its end is kept, whatever it found. A result that cannot be kept costs the
    // next run a fresh analysis, not this run its verdict.
    if (analysis.inputs)
      try {
        const entry = { version: 1, key: analysis.inputs.key, language, run: path.basename(work) };
        storeAnalysis(store, { ...entry, completedAt: new Date().toISOString() }, sarif);
      } catch (error) {
        log(`[codeql] ${language}: the result was not kept for reuse: ${error.message}`);
      }
    log(`[codeql] ${language}: ${open.length} undismissed finding(s) (${(analysis.elapsedMs / 1000).toFixed(1)} s)`);
    found.set(language, open);
  };
  return { begin, finish, findings: () => manifest.languages.flatMap((language) => found.get(language) ?? []) };
}

/**
 * Runs the steps of every language: one language after another, or as languagePlan shares the threads. A language
 * of SOURCE_WRITERS then begins only once the database of the large language exists. When a step fails, the commands
 * that still run are ended (`stop`), and the scan fails with that first failure once they have ended.
 */
async function scanLanguages(languages, stored, { threads, cpus }, { begin, finish }, stop) {
  const fresh = languages.filter((language) => !stored.get(language));
  const plan = languagePlan(threads, fresh, cpus);
  if (!plan) {
    for (const language of languages) {
      const scan = await begin(language, threads);
      if (scan) await finish(scan, threads);
    }
    return;
  }
  const created = Promise.withResolvers();
  const waiting = [],
    failures = [];
  const chain = (work) =>
    work().catch((error) => {
      failures.push(error);
      stop.abort();
    });
  await Promise.all([
    chain(async () => {
      let scan;
      try {
        scan = await begin(LARGE_LANGUAGE, plan.large);
      } catch (error) {
        // Before the languages that wait for this database are let go.
        stop.abort();
        throw error;
      } finally {
        created.resolve();
      }
      if (scan) await finish(scan, plan.large);
    }),
    chain(async () => {
      for (const language of languages.filter((name) => name !== LARGE_LANGUAGE)) {
        if (SOURCE_WRITERS.has(language) && fresh.includes(language)) await created.promise;
        if (stop.signal.aborted) return;
        const scan = await begin(language, plan.beside);
        if (scan) waiting.push(scan);
      }
    }),
  ]);
  if (failures.length) throw failures[0];
  // The analyses that waited for the large one: nothing else runs now, so each takes the whole budget.
  for (const scan of waiting) await finish(scan, threads);
}

/**
 * Exports the sources of a scan into `source` and records their tree in the report: the tree a caller's snapshot answers,
 * else the tracked content of the index, which must be the same tree after the export as before it.
 */
async function exportSources(manifest, { snapshot, execute, checkout, source }) {
  if (snapshot) {
    manifest.sourceTree = await snapshot(source);
    return;
  }
  // CI analyses only tracked content of one validated index, never local data.
  const tree = () => execute('git', ['--no-optional-locks', 'write-tree'], { cwd: checkout });
  manifest.sourceTree = String(await tree()).trim();
  await execute(
    'git',
    ['--no-optional-locks', 'checkout-index', '--all', `--prefix=${source.replaceAll('\\', '/')}/`],
    { cwd: checkout },
  );
  if (manifest.sourceTree !== String(await tree()).trim())
    throw new Error('The validated index changed while exporting CodeQL sources.');
}

/**
 * The analysed files and the key of each language whose result is kept (REUSED_LANGUAGES), from the exported tree; none
 * for a scan that keeps no results.
 */
function analysisInputs(store, source, bundle, platform) {
  const inputs = new Map(),
    digests = new Map();
  if (!store) return inputs;
  for (const language of codeqlLanguages().filter((name) => REUSED_LANGUAGES.has(name))) {
    // Languages without a configuration read the same files.
    const config = codeqlConfig(language);
    if (!digests.has(config)) digests.set(config, analysedFiles(source, language));
    const analysed = digests.get(config);
    inputs.set(language, { files: analysed.files, key: analysisKey(language, analysed, bundle, platform) });
  }
  return inputs;
}

/** The stored result of each language of a scan that reuses results and has the language's key, else null. */
function storedAnalyses(languages, inputs, store, reuse) {
  const stored = new Map();
  for (const language of languages) {
    const key = inputs.get(language)?.key;
    stored.set(language, reuse && key ? storedAnalysis(store, language, key) : null);
  }
  return stored;
}

export async function codeqlGate({
  checkout = root,
  env = process.env,
  executable = codeqlExecutable,
  execute = runBeside,
  dismissals = githubDismissals,
  snapshot,
  bundle = CODEQL_BUNDLE,
  platform = process.platform,
  log = console.log,
  report = console.error,
  owners = {},
  cpus = availableParallelism(),
} = {}) {
  const threads = codeqlResource(env, 'PAQ_CODEQL_THREADS', -2147483647, 0);
  const ramMiB = codeqlResource(env, 'PAQ_CODEQL_RAM_MIB', 1, null);
  if (!['0', '1', undefined].includes(env.PAQ_CODEQL_REUSE)) throw new Error('PAQ_CODEQL_REUSE must be 0 or 1.');
  // The hosted workflow analyses every commit itself; only local validation keeps and reuses results. The key names
  // the pinned bundle: a CLI given with PAQ_CODEQL has the bundle's version, but its query packs can be others, so its
  // results are neither kept nor taken from the bundle's.
  const keepResults = env.GITHUB_ACTIONS !== 'true' && !env.PAQ_CODEQL;
  const reuse = keepResults && env.PAQ_CODEQL_REUSE !== '0';
  // Legacy runners remove ci/codeql. A sibling run root survives those older
  // processes as well as concurrent invocations of this implementation.
  const state = assertOwnedCiState(checkout),
    parent = path.join(state, 'codeql-runs');
  fs.mkdirSync(parent, { recursive: true });
  if (path.relative(state, fs.realpathSync(parent)) !== 'codeql-runs')
    throw new Error('CodeQL run state must remain inside its checkout CI directory.');
  // The folder of a scan stays when the scan ends, for inspection: its report, SARIF files, databases and exported
  // source. A scan first removes the folders of the scans of this checkout that have ended, so one stays; the folder
  // of a scan that still runs is left alone (`owners` goes to work-folders.mjs).
  await sweepWorkFolders(parent, CODEQL_RUNS, { report: (text) => log(`[codeql] ${text}`), ...owners });
  const work = createWorkFolder(parent, CODEQL_RUNS.prefix);
  const source = path.join(work, 'source');
  fs.mkdirSync(source, { recursive: true });
  const manifest = {
    version: 1,
    startedAt: new Date().toISOString(),
    bundle: bundle.version,
    languages: codeqlLanguages(),
    resources: { threads, ramMiB },
    reuse,
    status: 'running',
    source: 'source',
    analyses: [],
  };
  const save = () => fs.writeFileSync(path.join(work, 'report.json'), JSON.stringify(manifest, null, 2) + '\n');
  log(`[codeql] Evidence: ${work}`);
  save();
  try {
    // The environment that decides whether results are kept also decides which CLI runs.
    const codeql = await executable({ env, platform });
    await exportSources(manifest, { snapshot, execute, checkout, source });
    save();
    const cacheDirectory = path.join(path.dirname(path.dirname(codeql)), 'analyses');
    fs.mkdirSync(cacheDirectory, { recursive: true });
    const keys = await dismissals(cacheDirectory); // NOSONAR: await kept: the value may be a thenable and timing matters
    // Results outlive their run folder and stay with this checkout. Every key is taken before a command runs, from
    // the tree as it was exported.
    const store = keepResults ? assertOwnedCiState(checkout, 'codeql-results') : null;
    const inputs = analysisInputs(store, source, bundle, platform);
    // A stored result is taken before a command runs: which languages are analysed decides how they share the scan.
    const stored = storedAnalyses(manifest.languages, inputs, store, reuse);
    const stop = new AbortController();
    const context = { work, source, codeql, execute, keys, store, inputs, stored, manifest, save, log, ramMiB };
    const steps = languageSteps({ ...context, signal: stop.signal });
    await scanLanguages(manifest.languages, stored, { threads, cpus }, steps, stop);
    const findings = steps.findings();
    for (const finding of findings)
      report(`${finding.file}:${finding.line}: ${finding.rule}: ${finding.message.split('\n')[0]}`);
    if (findings.length)
      throw new Error(
        `CodeQL reports ${findings.length} finding(s) that would block the Security gate. Fix them, or review and dismiss false positives on GitHub. SARIF: ${work}`,
      );
    manifest.status = 'complete';
    manifest.completedAt = new Date().toISOString();
    save();
    log('[codeql] No undismissed CodeQL findings.');
    return { work, manifest };
  } catch (error) {
    manifest.status = 'failed';
    manifest.completedAt = new Date().toISOString();
    manifest.failure = error.message;
    try {
      save();
    } catch (recordError) {
      throw new AggregateError(
        [error, recordError],
        `${error.message}; could not record CodeQL failure: ${recordError.message}. Evidence: ${work}`,
        { cause: recordError },
      );
    }
    throw new Error(`${error.message} CodeQL evidence: ${work}`, { cause: error });
  } finally {
    endWorkFolder(work);
  }
}

if (isEntryPoint(import.meta.url)) {
  const [arg] = process.argv.slice(2);
  if (arg === '--help' || arg === '-h') {
    console.log(`Usage: node scripts/codeql.mjs
Runs the pinned CodeQL CLI bundle (downloaded and verified on first use) with the security-extended suites of the
Security workflow over the validated tree, and fails on every result GitHub has not dismissed (reads the dismissals
with gh). The JavaScript analysis follows .github/codeql/javascript.yml of that tree, which leaves out test code.
The JavaScript and Actions analyses reuse the result of an earlier complete local analysis with the same analysed
files, configuration and bundle; C# is analysed every time. PAQ_CODEQL_REUSE=0 analyses every language again, and so
does PAQ_CODEQL (another CodeQL CLI of the pinned version), whose results are not kept. A scan works in
.paqvilo/ci/codeql-runs/<run>/ and leaves that folder (report.json, SARIF files, databases) for inspection; the next
scan first removes the folders of the scans that have ended. Takes no options; --help prints this help. See
CONTRIBUTING.md.`);
    process.exit(0);
  }
  if (arg) {
    console.error(`codeql: unknown option ${arg}; it takes no options (see --help).`);
    process.exit(1);
  }
  try {
    await codeqlGate();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
