import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { isEntryPoint } from '../lense/entry-point.mjs';
import { answerHelp } from './script-help.mjs';

const workflows = [
  ['ci.yml', 'CI gate'],
  ['security.yml', 'Security gate'],
  ['sonarqube.yml', 'Sonar gate', 'SonarQube analysis and quality gate'],
];

function passedJob(jobs, name, sha) {
  const matches = jobs.filter((job) => job.name === name);
  const [job] = matches;
  return matches.length === 1 && job.head_sha === sha && job.status === 'completed' && job.conclusion === 'success';
}

function greenMainRun(readApi, subject, [workflow, gate, previousGate]) {
  const { repository, repositoryId, sha } = subject;
  const prefix = `repos/${repository}/actions`;
  const { workflow_runs: runs } = readApi(
    `${prefix}/workflows/${workflow}/runs?branch=main&event=push&head_sha=${sha}&per_page=100`,
  );
  const run = runs
    .filter(
      (candidate) =>
        candidate.path === `.github/workflows/${workflow}` &&
        candidate.repository?.id === repositoryId &&
        candidate.head_repository?.id === repositoryId &&
        candidate.head_branch === 'main' &&
        candidate.head_sha === sha &&
        candidate.event === 'push' &&
        Number.isSafeInteger(candidate.id) &&
        Number.isSafeInteger(candidate.run_number),
    )
    // A new run supersedes previous evidence even while queued or after a failure.
    .sort((a, b) => b.run_number - a.run_number)[0];
  if (run?.status !== 'completed' || run.conclusion !== 'success')
    throw new Error(`Wait for the latest ${workflow} push run on main to succeed for ${sha}, then rerun Release.`);

  const { jobs } = readApi(`${prefix}/runs/${run.id}/jobs?per_page=100`);
  const gateName = previousGate && !jobs.some((job) => job.name === gate) ? previousGate : gate;
  if (!passedJob(jobs, gateName, sha))
    throw new Error(`Run ${run.id} must report a successful ${gateName} for ${sha}. Rerun the full workflow on main.`);
  return { run, jobs };
}

export function qualifyMainRelease(readApi, { repository, repositoryId, sha }) {
  if (
    typeof sha !== 'string' ||
    !/^[a-f0-9]{40}$/.test(sha) ||
    typeof repository !== 'string' ||
    !/^[\w.-]+\/[\w.-]+$/.test(repository) ||
    !Number.isSafeInteger(repositoryId) ||
    repositoryId <= 0
  )
    throw new Error('Expected an exact release SHA and GitHub repository identity.');

  const subject = { repository, repositoryId, sha };
  const [{ run: ci, jobs }] = workflows.map((workflow) => greenMainRun(readApi, subject, workflow));
  const evidence = { runId: ci.id, artifactId: '' };
  if (!passedJob(jobs, 'Package smoke test', sha)) return evidence;

  const { artifacts } = readApi(`repos/${repository}/actions/runs/${ci.id}/artifacts?name=package&per_page=100`);
  const available = artifacts.filter((artifact) => artifact.name === 'package' && artifact.expired === false);
  if (!available.length) return evidence;
  const [archive] = available;
  const source = archive.workflow_run;
  if (
    available.length !== 1 ||
    !Number.isSafeInteger(archive.id) ||
    source?.id !== ci.id ||
    source.repository_id !== repositoryId ||
    source.head_repository_id !== repositoryId ||
    source.head_branch !== 'main' ||
    source.head_sha !== sha
  )
    throw new Error(`Cannot verify the package artifact in CI run ${ci.id}.`);
  return { ...evidence, artifactId: archive.id };
}

if (isEntryPoint(import.meta.url)) {
  answerHelp(process.argv.slice(2), {
    name: 'release-gates',
    usage: `Usage: node scripts/release-gates.mjs
Verifies the tagged commit's main-branch CI, Security and Sonar runs and writes the tested package artifact IDs to
GITHUB_OUTPUT. Takes no options.`,
  });
  try {
    const { GITHUB_OUTPUT, GITHUB_REPOSITORY, GITHUB_REPOSITORY_ID, SOURCE_SHA } = process.env;
    const readApi = (endpoint) =>
      JSON.parse(
        /* NOSONAR */ execFileSync('gh', ['api', '--method', 'GET', endpoint], {
          encoding: 'utf8',
          timeout: 30_000,
          windowsHide: true,
        }),
      );
    const { runId, artifactId } = qualifyMainRelease(readApi, {
      repository: GITHUB_REPOSITORY,
      repositoryId: Number(GITHUB_REPOSITORY_ID),
      sha: SOURCE_SHA,
    });
    fs.appendFileSync(GITHUB_OUTPUT, `run_id=${runId}\nartifact_id=${artifactId}\n`);
    console.log(
      artifactId
        ? `Reusing package artifact ${artifactId} from successful main CI run ${runId}.`
        : `Main CI run ${runId} is green. Run package validation and smoke to produce a release archive.`,
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
