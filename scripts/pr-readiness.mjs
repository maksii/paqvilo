// Read-only verification of GitHub's effective PR state, not historical job success.
import { isEntryPoint } from '../lense/entry-point.mjs';
import { spawnSync } from 'node:child_process';
import { parseOptions } from '../lense/cli-options.mjs';
import { answerHelp } from './script-help.mjs';

function checkKey(check) {
  return check.__typename === 'StatusContext'
    ? JSON.stringify(['status', check.context ?? ''])
    : JSON.stringify(['run', check.workflowName ?? '', check.name ?? '']);
}

const TERMINAL_STATUS_STATES = new Set(['SUCCESS', 'FAILURE', 'ERROR']);
// Verify the expected matrix independently of the workflow's own scope and aggregate result.
const REQUIRED_RUNS = [
  ['CI', 'CI gate'],
  ['Security', 'Security gate'],
  ['Security', 'CodeQL (actions)'],
  ['Security', 'CodeQL (csharp)'],
  ['Security', 'CodeQL (javascript-typescript)'],
];
// GitHub reports queued runs with a 0001-01-01 start time; no real run starts before this instant.
const EARLIEST_REPORTED_TIME = Date.parse('2000-01-01T00:00:00Z');

function isSettled(check) {
  return check.__typename === 'StatusContext' ? TERMINAL_STATUS_STATES.has(check.state) : check.status === 'COMPLETED';
}

// An unsettled entry or one without a plausible timestamp counts as the newest, so a queued or running rerun
// cannot be hidden by an older result.
function checkTime(check) {
  const time = Date.parse(check.__typename === 'StatusContext' ? check.createdAt : check.startedAt);
  if (!isSettled(check) || Number.isNaN(time) || time < EARLIEST_REPORTED_TIME) return Number.POSITIVE_INFINITY;
  return time;
}

// Keeps the newest result of each check in each workflow; a rerun or a later push supersedes older results.
function newestChecks(checks) {
  return [...Map.groupBy(checks, checkKey).values()].flatMap((group) => {
    const newest = Math.max(...group.map(checkTime));
    return group.filter((check) => checkTime(check) === newest);
  });
}

function runId(check) {
  return /\/actions\/runs\/(\d+)\//.exec(check.detailsUrl ?? '')?.[1];
}

function isMatrixPlaceholder(check) {
  const cancelled = check.status === 'COMPLETED' && check.conclusion === 'CANCELLED';
  return (
    check.__typename === 'CheckRun' && cancelled && (check.name ?? '').includes('${{') && runId(check) !== undefined
  );
}

// A job cancelled before GitHub evaluated its matrix keeps its name template, which is never reported again,
// so only a newer run of the same workflow can replace it.
function isReplacedPlaceholder(check, checks) {
  if (!isMatrixPlaceholder(check)) return false;
  return checks.some(
    (other) =>
      other.__typename === 'CheckRun' &&
      other.workflowName === check.workflowName &&
      runId(other) !== undefined &&
      runId(other) !== runId(check) &&
      checkTime(other) > checkTime(check),
  );
}

export function qualifyPullRequest(pr, expectedHead) {
  const rollup = pr.statusCheckRollup ?? [];
  const checks = newestChecks(rollup).filter((check) => !isReplacedPlaceholder(check, rollup));
  const reasons = [];
  if (!expectedHead || pr.headRefOid !== expectedHead) reasons.push('The PR head differs from the checked-out commit.');
  if (pr.isDraft) reasons.push('The PR is a draft.');
  if (pr.mergeable !== 'MERGEABLE') reasons.push(`Mergeability is ${pr.mergeable ?? 'UNKNOWN'}.`);
  if (pr.mergeStateStatus !== 'CLEAN') reasons.push(`GitHub merge state is ${pr.mergeStateStatus ?? 'UNKNOWN'}.`);
  for (const [workflow, name] of REQUIRED_RUNS) {
    const results = checks.filter(
      (check) => check.__typename === 'CheckRun' && check.workflowName === workflow && check.name === name,
    );
    if (!results.length || results.some((check) => check.status !== 'COMPLETED' || check.conclusion !== 'SUCCESS'))
      reasons.push(`${workflow} / ${name} has no unambiguous successful result for this PR head.`);
  }
  const pending = checks.filter((check) => !isSettled(check));
  if (pending.length) reasons.push(`${pending.length} checks have not completed.`);
  const failed = checks.filter((check) =>
    check.__typename === 'StatusContext'
      ? ['FAILURE', 'ERROR'].includes(check.state)
      : check.status === 'COMPLETED' && !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(check.conclusion),
  );
  if (failed.length)
    reasons.push(
      `${failed.length} checks are unsuccessful: ${failed.map((check) => check.name ?? check.context ?? 'unnamed check').join(', ')}.`,
    );
  return {
    schemaVersion: 1,
    ok: reasons.length === 0,
    url: pr.url,
    head: pr.headRefOid,
    mergeState: pr.mergeStateStatus,
    reasons,
  };
}

function command(program, args) {
  const result = spawnSync(program, args, { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  if (result.status !== 0) throw new Error(result.error?.message || result.stderr.trim() || `${program} failed.`);
  return result.stdout.trim();
}

if (isEntryPoint(import.meta.url)) {
  answerHelp(process.argv.slice(2), {
    name: 'pr-readiness',
    options: ['--pr', '--repo'],
    usage: `Usage: npm run check:pr -- [--pr <number>] [--repo <owner/name>]
Checks that a pull request is ready to merge. Its head must match the local HEAD, both gates and all three Security
CodeQL jobs must pass, no check may be pending or failed and GitHub's merge state must be CLEAN.
Reads git and the PR through gh (contacts GitHub). Writes nothing.
  --pr <number>         the pull request (default: the PR of the current branch)
  --repo <owner/name>   the repository (default: gh's repository)
Prints a JSON report; exits 1 when the PR is not ready.`,
  });
  try {
    const { values } = parseOptions({ options: { pr: { type: 'string' }, repo: { type: 'string' } }, strict: true });
    const head = command('git', ['--no-optional-locks', 'rev-parse', 'HEAD']);
    const pr = JSON.parse(
      command('gh', [
        'pr',
        'view',
        ...(values.pr ? [values.pr] : []),
        ...(values.repo ? ['--repo', values.repo] : []),
        '--json',
        'url,headRefOid,isDraft,mergeable,mergeStateStatus,statusCheckRollup',
      ]),
    );
    const report = qualifyPullRequest(pr, head);
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.ok ? 0 : 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
