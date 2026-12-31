import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { isEntryPoint } from '../lense/entry-point.mjs';
import { forwardTerminationSignals } from '../lense/signal-forwarding.mjs';
import { dependencyReadiness } from './ensure-dependencies.mjs';
import { answerHelp } from './script-help.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function git(args, { raw = false, allowFailure = false } = {}) {
  /* NOSONAR */ const result = spawnSync('git', ['--no-optional-locks', ...args], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
  });
  if (result.status !== 0) {
    if (allowFailure) return null;
    throw new Error(result.error?.message ?? result.stderr.trim());
  }
  return raw ? result.stdout : result.stdout.trim();
}

const hookNames = ['pre-commit', 'pre-push', 'commit-msg'];

export function executableHookMode({ mode, uid, gid }, user, groups) {
  if (user === 0) return Boolean(mode & 0o111);
  if (user === uid) return Boolean(mode & 0o100);
  return Boolean(mode & (groups.includes(gid) ? 0o010 : 0o001));
}

function readHook(file) {
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(descriptor);
    if (
      !stat.isFile() ||
      (process.platform !== 'win32' && !executableHookMode(stat, process.getuid(), process.getgroups()))
    )
      throw new Error(`Expected an executable hook file: ${file}`);
    return fs.readFileSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

export function checkAbsoluteHooks(directory, checkout, primary) {
  if (![checkout, primary].some((location) => path.relative(path.join(location, '.githooks'), directory) === ''))
    return false;
  for (const name of hookNames) {
    const configured = path.join(directory, name);
    if (!readHook(configured).equals(fs.readFileSync(path.join(checkout, '.githooks', name))))
      throw new Error(
        `The shared ${name} hook differs from this checkout. Review git config --show-origin --get core.hooksPath and the linked worktree guidance in CONTRIBUTING.md.`,
      );
  }
  console.log('Verified existing absolute toolkit hooks. Shared Git configuration left unchanged.');
  return true;
}

function install() {
  if (path.resolve(git(['rev-parse', '--show-toplevel'])) !== root)
    throw new Error('Install hooks from the toolkit checkout.');
  /* NOSONAR */ const current = spawnSync('git', ['--no-optional-locks', 'config', '-z', '--get', 'core.hooksPath'], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (current.status !== 0 && current.status !== 1) throw new Error('Cannot read the existing core.hooksPath.');
  const configured = current.stdout.replace(/\0$/, '');
  if (current.status === 0 && configured !== '.githooks') {
    const first = git(['worktree', 'list', '--porcelain', '-z'], { raw: true }).split('\0')[0];
    if (path.isAbsolute(configured) && checkAbsoluteHooks(configured, root, first.slice('worktree '.length))) return;
    throw new Error(
      'Existing custom core.hooksPath preserved. Review git config --show-origin --get core.hooksPath before installing.',
    );
  }
  for (const name of hookNames) fs.chmodSync(path.join(root, '.githooks', name), 0o755); // NOSONAR: executable hook files need the exec bit
  git(['config', '--local', 'core.hooksPath', '.githooks']);
  console.log('Installed local hooks: staged quality checks, scoped pre-push validation and Conventional Commits.');
}

// A fixture's package self-import must resolve to staged source, never to the original checkout.
// Independent registry dependencies may reuse their locked installed trees; local source links may not.
function linkLockedDependencies(directory, project) {
  const lockFile = path.join(directory, 'package-lock.json');
  if (!fs.existsSync(lockFile)) return;
  const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  for (const [name, entry] of Object.entries(lock.packages ?? {})) {
    if (!/^node_modules\/(?:@[^/]+\/)?[^/]+$/.test(name) || name === 'node_modules/paqvilo') continue;
    if (entry.link || entry.resolved?.startsWith('file:'))
      throw new Error('Unregistered local fixture dependency cannot enter staged validation.');
    const source = path.join(root, project, name);
    if (!fs.existsSync(source)) continue; // The resolver reports missing imports; optional platform packages may be absent.
    const installed = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
    if (installed.version !== entry.version)
      throw new Error('Fixture dependency differs from its staged lockfile; run ci:prepare.');
    const destination = path.join(directory, name);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.symlinkSync(source, destination, process.platform === 'win32' ? 'junction' : 'dir');
  }
}

function linkFixtureProject(snapshot, project) {
  const directory = path.join(snapshot, project);
  const manifestFile = path.join(directory, 'package.json');
  if (!fs.existsSync(manifestFile)) return;
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
  const modules = path.join(directory, 'node_modules');
  fs.mkdirSync(modules, { recursive: true });
  if (dependencies.paqvilo) {
    if (
      !dependencies.paqvilo.startsWith('file:') ||
      path.resolve(directory, dependencies.paqvilo.slice(5)) !== snapshot
    )
      throw new Error('Fixture paqvilo dependency must name the staged toolkit root.');
    fs.symlinkSync(snapshot, path.join(modules, 'paqvilo'), process.platform === 'win32' ? 'junction' : 'dir');
  }
  linkLockedDependencies(directory, project);
}

function linkFixtureDependencies(snapshot) {
  for (const project of [
    'examples/project',
    'examples/company-operations',
    'examples/implicit-grant/functions',
    'mirage/test-sdk/tds',
    'mirage/test-sdk/dynamics-web-api',
    'mirage/test-sdk/cert-auth',
  ])
    linkFixtureProject(snapshot, project);
}

// The checker runs from the staged snapshot, so an unstaged edit to the checker cannot change the staged result.
function checkStagedTags(snapshot) {
  const tags = spawnSync(process.execPath, [path.join(snapshot, 'scripts', 'check-test-tags.mjs'), '--staged'], {
    cwd: snapshot,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (tags.status !== 0) throw new Error('Staged validation failed (test kinds). Commit stopped.');
}

function prepareQualitySnapshot(snapshot) {
  for (const directory of ['', 'mirage']) {
    const source = path.join(root, directory, 'node_modules');
    if (fs.existsSync(source))
      fs.symlinkSync(
        source,
        path.join(snapshot, directory, 'node_modules'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
  }
  linkFixtureDependencies(snapshot);
  const ready = dependencyReadiness(snapshot);
  if (!ready.ready) throw new Error(`${ready.reason} Stage consistent manifests, then run npm run setup.`);
}

function clearGitEnvironment(env) {
  for (const name of Object.keys(env)) if (name.startsWith('GIT_')) delete env[name];
}

export async function runStagedScript(snapshot, npmCli, script, env) {
  const child = spawn(process.execPath, [npmCli, 'run', script], {
    cwd: snapshot,
    env,
    stdio: 'inherit',
    windowsHide: true,
  });
  const stopForwarding = forwardTerminationSignals(child);
  try {
    const [status] = await once(child, 'close');
    if (status !== 0) throw new Error(`Staged validation failed (${script}). Commit stopped.`);
  } finally {
    stopForwarding();
  }
}

// Only these read-only checks are independent. Leave custom commands and npm lifecycle ordering to npm.
const qualityChecks = {
  'format:check': 'node scripts/format.mjs --check',
  lint: 'eslint --config eslint.config.mjs . --max-warnings=0 --concurrency 4',
  'check:workflows': 'node scripts/check-workflows.mjs',
  'review:code': 'node scripts/generate-compat-watchers.mjs --check && node scripts/code-review.mjs --check',
};

export async function runStagedQuality(snapshot, env, run) {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(snapshot, 'package.json'), 'utf8'));
  const checks = Object.keys(qualityChecks);
  if (
    scripts?.quality !== checks.map((name) => `npm run ${name}`).join(' && ') ||
    checks.some((name) => scripts[name] !== qualityChecks[name]) ||
    ['quality', ...checks].some((name) => scripts[`pre${name}`] || scripts[`post${name}`])
  )
    return run('quality');
  const { validationJobs, runStepBatches } = await import(pathToFileURL(path.join(snapshot, 'scripts', 'ci.mjs')).href);
  if (validationJobs(env) < 2) return run('quality');
  // Stop scheduling on failure, but drain the other worker before deleting its snapshot.
  let failure;
  await runStepBatches(checks, 2, async (name) => {
    if (failure) return;
    try {
      await run(name);
    } catch (error) {
      failure ??= error;
    }
  });
  if (failure) throw failure;
}

/**
 * True when the receipt of a full validation proves the hook's `scripts` for the staged tree (fullPassCovers in
 * scripts/ci.mjs). The working tree must equal the index and hold no untracked file: only then are this checkout's
 * scripts, which read the receipt, the staged ones, and an unstaged edit cannot make staged code pass. Whatever
 * cannot be read or loaded proves nothing, and the checks run.
 */
export async function provenByFullPass(
  stagedTree,
  scripts,
  { readGit = git, load = () => import(pathToFileURL(path.join(root, 'scripts', 'ci.mjs')).href) } = {},
) {
  if (!scripts.length) return false;
  if (readGit(['diff', '--no-ext-diff', '--quiet', '--'], { allowFailure: true }) === null) return false;
  if (readGit(['ls-files', '--others', '--exclude-standard', '-z'], { raw: true, allowFailure: true }) !== '')
    return false;
  try {
    const { fullPassCovers } = await load();
    return (await fullPassCovers(stagedTree, scripts)) === true;
  } catch {
    return false;
  }
}

// Export the index instead of testing unstaged edits. Never stash or mutate contributor files.
async function preCommit() {
  const stagedTree = git(['write-tree']);
  const files = git(['diff', '--cached', '--name-only', '--no-renames', '-z', '--'], { raw: true })
    .split('\0')
    .filter(Boolean);
  const parent = path.join(root, '.paqvilo', 'hooks');
  fs.mkdirSync(parent, { recursive: true });
  const snapshot = fs.mkdtempSync(path.join(parent, 'staged-'));
  try {
    git(['checkout-index', '--all', `--prefix=${snapshot.replaceAll('\\', '/')}/`]);
    // Gate selection must use the same staged sources as the checks themselves.
    const { preCommitScripts } = await import(
      pathToFileURL(path.join(snapshot, '.github', 'scripts', 'change-scope.mjs')).href
    );
    const selected = preCommitScripts(files, { base: 'HEAD', head: stagedTree, revisionRoot: root });
    console.log(`Staged validation: ${selected.join(', ') || 'no applicable checks'}.`);
    // Changed test files declare their kind; parity assertions change only with recorded proof (docs/test-kinds.md).
    checkStagedTags(snapshot);
    const proven = await provenByFullPass(stagedTree, selected);
    if (proven)
      console.log(`Not run again: the full validation of this tree (${stagedTree}) passed ${selected.join(', ')}.`);
    const scripts = proven ? [] : selected;
    if (scripts.includes('quality')) prepareQualitySnapshot(snapshot);
    const npmCli = process.env.npm_execpath;
    if (scripts.length && (!npmCli || !fs.existsSync(npmCli)))
      throw new Error('Run this hook through npm run hooks:check.');
    // Git's hook environment otherwise leaks the original index into synthetic test repositories.
    const env = { ...process.env };
    env.PAQVILO_TOOL_CACHE = path.join(root, '.paqvilo', 'tools');
    clearGitEnvironment(env);
    const run = (script) => runStagedScript(snapshot, npmCli, script, env);
    for (const script of scripts) {
      if (script === 'quality') await runStagedQuality(snapshot, env, run);
      else await run(script);
    }
    if (git(['write-tree']) !== stagedTree)
      throw new Error('The staged index changed during validation. Review the index and commit again.');
  } finally {
    // Only remove the owned snapshot; rm does not follow the node_modules junctions.
    fs.rmSync(snapshot, { recursive: true, force: true });
  }
}

// An annotated tag names a tag object, so the commit it qualifies is the one the tag object peels to.
function pushedCommit(oid) {
  return git(['rev-parse', '--verify', '--quiet', `${oid}^{commit}`], { allowFailure: true });
}

// Every pushed ref must peel to the checked-out commit; a deletion (all-zero object id) is skipped.
function assertPushedCommitsMatchHead(updates, head) {
  for (const line of updates) {
    const [, localOid] = line.split(' ');
    const commit = pushedCommit(localOid);
    if (commit === null)
      throw new Error(
        `Pre-push validation can only qualify the checked-out commit. ${localOid} does not peel to a commit.`,
      );
    if (commit !== head)
      throw new Error(
        'Pre-push validation can only qualify the checked-out commit. Check out each branch before pushing it.',
      );
  }
}

// GitHub CLI's explicit PR base survives push -u, unlike the upstream. Never infer a target from
// ancestry alone. Pin the comparison so a concurrent fetch cannot move it between checks.
export function releasePrBase(updates, head, version, readGit = git) {
  if (updates.length !== 1 || !/^\d+\.\d+\.\d+$/.test(version)) return;
  const [local, , remote] = updates[0].split(' ');
  if (!remote.startsWith('refs/heads/') || (local !== remote && local !== 'HEAD')) return;
  const branch = remote.slice('refs/heads/'.length);
  if (/^\d+\.\d+\.\d+$/.test(branch) || readGit(['symbolic-ref', '-q', 'HEAD'], { allowFailure: true }) !== remote)
    return;
  const target = readGit(['config', '--get', `branch.${branch}.gh-merge-base`], { allowFailure: true });
  if (target !== version) return;
  const base = readGit(['merge-base', '--all', `refs/remotes/origin/${target}`, head], { allowFailure: true });
  if (!base || base.includes('\n') || base === head) return;
  console.log(`Pre-push PR base: origin/${target} (merge base ${base}).`);
  return base;
}

function pushValidationArguments(updates, head) {
  const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  const releaseTag = typeof version === 'string' && !version.includes('-preview.') ? `refs/tags/v${version}` : null;
  const isRelease = (line) => {
    const [localRef, , remoteRef] = line.split(' ');
    return localRef === releaseTag && remoteRef === releaseTag;
  };
  // Hosted Release verifies the exact commit's main-branch gates before publication.
  if (updates.every(isRelease)) return ['run', 'release:check'];

  const args = ['run', 'ci:verify', '--', '--pre-push'];
  const main = updates.find((line) => line.split(' ')[2] === 'refs/heads/main');
  if (!main) {
    const base = releasePrBase(updates, head, version);
    return base ? [...args, '--base', base] : args;
  }
  const previous = main.split(' ')[3];
  const range = git(['merge-base', '--is-ancestor', previous, head], { allowFailure: true }) === null;
  return range ? [...args, '--full'] : [...args, '--base', previous];
}

function prePush() {
  const head = git(['rev-parse', 'HEAD']);
  const updates = fs
    .readFileSync(0, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .filter((line) => !/^0+$/.test(line.split(' ')[1]));
  assertPushedCommitsMatchHead(updates, head);
  if (!updates.length) return;
  if (git(['status', '--porcelain']))
    throw new Error(
      'Pre-push validation requires a clean worktree and index; the pushed HEAD must be the verified source tree.',
    );
  const npmCli = process.env.npm_execpath;
  if (!npmCli || !fs.existsSync(npmCli)) throw new Error('Run this hook through npm run hooks:push.');
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith('GIT_')) delete env[name];
  const result = spawnSync(process.execPath, [npmCli, ...pushValidationArguments(updates, head)], {
    cwd: root,
    env,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error(result.error?.message ?? 'Pre-push validation failed. Push stopped.');
}

if (isEntryPoint(import.meta.url)) {
  answerHelp(process.argv.slice(2), {
    name: 'git-hooks',
    usage: `Usage: node scripts/git-hooks.mjs install|pre-commit|pre-push
  install      configures .githooks or verifies an existing shared toolkit hook directory
  pre-commit   checks the staged snapshot: test kinds and the quality scripts its change scope selects
  pre-push     runs scoped validation, or release:check for a matching release tag, on a clean worktree
Checks may need network access for tool and dependency downloads. Dependency changes also trigger npm registry
audits during pre-push validation. Takes no options. See CONTRIBUTING.md.`,
  });
  try {
    if (process.argv[2] === 'install') install();
    else if (process.argv[2] === 'pre-commit') await preCommit();
    else if (process.argv[2] === 'pre-push') prePush();
    else throw new Error('Use install, pre-commit or pre-push.');
  } catch (error) {
    console.error(`Git hook: ${error.message}`);
    process.exitCode = 1;
  }
}
