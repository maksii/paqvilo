// Git source profiles select an existing local checkout. Neither the branch name nor any
// other user value is interpreted as a revision, option or command.
import fs from 'node:fs';
import path from 'node:path';
import { readSourceGit } from './git.mjs';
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
