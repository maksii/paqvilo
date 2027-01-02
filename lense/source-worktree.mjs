// Git source profiles select an existing local checkout. Neither the branch name nor any
// other user value is interpreted as a revision, option or command.
import fs from 'node:fs';
import path from 'node:path';
import { gitMarkerExists, readSourceGit } from './git.mjs';
import { realLocalPath } from './local-file.mjs';

const same = (left, right) => path.relative(left, right) === '';
function insideCheckout(base, child, original) {
  const relative = path.relative(base, child);
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) return false;
  // A link can jump straight to a directory beneath a nested checkout or .git.
  // Normal path components have already had their parents checked.
  const stop = same(child, original) ? path.dirname(child) : base;
  for (let at = child; !same(at, stop); at = path.dirname(at))
    if (path.basename(at).toLowerCase() === '.git' || fs.existsSync(path.join(at, '.git'))) return false;
  return true;
}

function directory(value, label) {
  if (!fs.statSync(value, { throwIfNoEntry: false })?.isDirectory())
    throw new Error(label + ': missing directory ' + value);
  return realLocalPath(value);
}

/** Check existing ancestors even if the component itself is not there yet. */
export function containedSourcePath(root, relative, label = 'Source') {
  const base = directory(root, label);
  const parts = relative.split(/[\\/]/).filter((part) => part && part !== '.');
  if (
    path.win32.isAbsolute(relative) ||
    relative.includes(':') ||
    parts.some((part) => part === '..' || part.toLowerCase() === '.git')
  )
    throw new Error(label + ' must be a relative path inside its selected worktree.');
  let file = base;
  for (const part of parts) {
    file = path.join(file, part);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) continue;
    const real = realLocalPath(file);
    if (!insideCheckout(base, real, file))
      throw new Error(label + ' leaves its selected worktree or enters another checkout.');
    file = real;
  }
  return file;
}

function checkout(folder, label, exact) {
  const fields = readSourceGit(folder, label, 'roots').trimEnd().split(/\r?\n/);
  if (fields.length !== 2) throw new Error(label + ': invalid Git worktree path.');
  const top = directory(fields[0], label);
  if (exact && !same(folder, top)) throw new Error(label + ': expected a worktree root at ' + folder);
  return { top, common: realLocalPath(fields[1]) };
}

function worktreeRecord(repo, branch, pinned, label) {
  const listing = readSourceGit(repo, label, 'worktrees');
  const matches = [];
  for (const record of listing.split('\0\0')) {
    if (!record) continue;
    const fields = record.split('\0');
    const root = fields[0].slice('worktree '.length);
    if (pinned && !same(root, pinned)) continue;
    const ref = fields.find((field) => field.startsWith('branch refs/heads/'));
    if (branch && ref !== 'branch refs/heads/' + branch) continue;
    if (!ref) throw new Error(label + ': detached worktree at ' + root + '. Select a local branch.');
    matches.push({ root, branch: ref.slice('branch refs/heads/'.length), commit: fields[1].slice('HEAD '.length) });
  }
  if (!matches.length)
    throw new Error(
      label + ': no matching worktree in this repository' + (branch ? ' for local branch ' + branch : '') + '.',
    );
  if (matches.length !== 1) throw new Error(label + ': multiple worktrees match this branch. Specify worktree.');
  return matches[0];
}

function dirtyState(root, label, record) {
  const status = readSourceGit(root, label, 'status').split('\0');
  if (!status.includes('# branch.head ' + record.branch) || !status.includes('# branch.oid ' + record.commit))
    throw new Error(label + ': worktree has no commit or changed branch during source selection.');
  return status.some((field) => field && !field.startsWith('# '));
}

/** Resolve the branch in the anchor repository, then check the actual worktree again.
 * A stale registration or another clone at that path cannot stand in for the selected source. */
export function resolveSourceWorktree(spec, { configDir, sourceRoot, label = 'Source' }) {
  const repo = directory(spec.repo ? path.resolve(configDir, spec.repo) : sourceRoot, label);
  const anchor = checkout(repo, label, Boolean(spec.repo));
  const pinned = spec.worktree ? directory(path.resolve(configDir, spec.worktree), label) : null;
  const record = worktreeRecord(repo, spec.branch, pinned ?? (spec.branch ? null : anchor.top), label);
  const selected = directory(record.root, label);
  if (!same(selected, anchor.top) && !same(checkout(selected, label, true).common, anchor.common))
    throw new Error(label + ': worktree belongs to another repository.');
  const root = directory(containedSourcePath(selected, path.relative(anchor.top, repo), label), label);
  const dirty = dirtyState(selected, label, record);
  return { repo, root, branch: record.branch, commit: record.commit, dirty };
}

// A configuration in a linked Git worktree names its sources relative to itself, so it finds none that lie beside, or
// ignored inside, the main checkout. This names the corresponding path there, and uses it only when `worktreeSources` says so.

/** The values of `worktreeSources`: only the configured paths, or those of the main checkout for the ones that are missing. */
const WORKTREE_SOURCES = Object.freeze(['own', 'main-checkout']);

export function worktreeSources(value, label = 'worktreeSources') {
  if (value === undefined || value === null || value === '') return 'own';
  if (!WORKTREE_SOURCES.includes(value))
    throw new Error(`${label} must be ${WORKTREE_SOURCES.join(' or ')}, not ${JSON.stringify(value)}`);
  return value;
}

/** The folder of the main checkout that corresponds to `configDir`; null unless `configDir` lies in a linked worktree. */
function mainConfigDirectory(configDir) {
  if (!gitMarkerExists(configDir)) return null;
  try {
    const [top] = readSourceGit(configDir, 'Configuration', 'roots').trimEnd().split(/\r?\n/);
    // Git lists the main checkout first. A bare repository has no files there.
    const [first] = readSourceGit(configDir, 'Configuration', 'worktrees').split('\0\0');
    const [main, ...facts] = first.split('\0');
    if (facts.includes('bare') || !main.startsWith('worktree ')) return null;
    const mainRoot = main.slice('worktree '.length);
    const inside = path.relative(fs.realpathSync.native(top), fs.realpathSync.native(configDir));
    return path.relative(top, mainRoot) === '' ? null : path.join(mainRoot, inside);
  } catch {
    return null;
  }
}

/**
 * The existing path in the main checkout that corresponds to `target`, a path that the configuration in `configDir` names
 * and that does not exist; null when there is none. Git is only read.
 */
function mainCheckoutPath(configDir, target) {
  if (fs.existsSync(target)) return null;
  const main = mainConfigDirectory(configDir);
  if (!main) return null;
  const corresponding = path.resolve(main, path.relative(configDir, target));
  return fs.existsSync(corresponding) ? corresponding : null;
}

/** The sentence that an error about the missing `target` ends with; empty when the main checkout does not have it either. */
export function mainCheckoutHint(configDir, target, setting) {
  const found = mainCheckoutPath(configDir, target);
  if (!found) return '';
  return (
    `. This configuration is in a linked Git worktree, and the main checkout has it at "${found}": ` +
    `point ${setting} there, or set worktreeSources: main-checkout (PAQVILO_WORKTREE_SOURCES) to use the sources of the main checkout`
  );
}

/** Finds the sources of one configuration: `find(target)` is `target`, or its counterpart when that is chosen and exists. */
export function sourceFinder(configDir, choice) {
  const used = [];
  return {
    /** `{ from, to }` of every path that the main checkout answers. */
    used,
    find(target) {
      if (choice !== 'main-checkout') return target;
      const found = mainCheckoutPath(configDir, target);
      if (!found) return target;
      if (!used.some(({ from }) => from === target)) used.push({ from: target, to: found });
      return found;
    },
  };
}

/** The finding of a report about a source that comes from the main checkout. */
export const mainCheckoutFinding = (used) => ({
  code: 'MAIN_CHECKOUT_SOURCE',
  severity: 'info',
  file: used.to,
  message: mainCheckoutText(used),
});

/** What a report says about a source that comes from the main checkout. */
export const mainCheckoutText = ({ from, to }) =>
  `${from} does not exist in this worktree: ${to} of the main checkout is used (worktreeSources).`;

/** The value that applies: `PAQVILO_WORKTREE_SOURCES` of `values`, else the `configured` one. */
export const chosenWorktreeSources = (values, configured) =>
  values.PAQVILO_WORKTREE_SOURCES
    ? worktreeSources(values.PAQVILO_WORKTREE_SOURCES, 'PAQVILO_WORKTREE_SOURCES')
    : worktreeSources(configured);
