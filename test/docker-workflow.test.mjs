// @test-kind tooling: Docker scope avoids redundant version-only builds while retaining image smoke and publication lanes.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';
import { VARIANTS } from '../scripts/docker-image.mjs';

const workflow = parse(readFileSync(new URL('../.github/workflows/docker.yml', import.meta.url), 'utf8'));

test('ordinary Docker events require a version-only decision from the shared classifier', () => {
  const { changes, build } = workflow.jobs;
  const paths = workflow.on.pull_request.paths;
  assert.deepEqual(workflow.on.push.paths, paths);
  for (const file of [
    'Dockerfile',
    '.dockerignore',
    'docker/**',
    'lense/entry-point.mjs',
    'lense/process-identity.mjs',
    'scripts/docker-image.mjs',
    'scripts/docker-smoke.mjs',
    'scripts/release-version.mjs',
    'package.json',
    'package-lock.json',
    'paqvilo-lock.json',
    '.node-version',
    '.npmrc',
    '.github/scripts/change-scope.mjs',
    '.github/workflows/docker.yml',
  ]) {
    assert.ok(paths.includes(file), file);
  }
  assert.equal(changes.if, "inputs.ref == '' && (github.event_name == 'push' || github.event_name == 'pull_request')");
  assert.equal(changes.steps[0].with['fetch-depth'], 0);
  assert.equal(changes.steps[0].with['persist-credentials'], false);
  assert.equal(changes.outputs.version_only, '${{ steps.scope.outputs.versionOnly }}');
  assert.equal(changes.steps.find((step) => step.id === 'scope').run, 'node .github/scripts/change-scope.mjs');
  const requireDecision = changes.steps.at(-1);
  assert.equal(
    requireDecision.if,
    "steps.scope.outputs.versionOnly != 'true' && steps.scope.outputs.versionOnly != 'false'",
  );
  assert.equal(requireDecision.run, 'exit 1');
  assert.equal(build.needs, 'changes');
  assert.match(build.if, /needs\.changes\.result == 'success' && needs\.changes\.outputs\.version_only == 'false'/);
});

test('reusable and manual Docker builds still smoke every supported variant before publication', () => {
  const { build, publish } = workflow.jobs;
  assert.match(
    build.if,
    /needs\.changes\.result == 'skipped' && \(inputs\.ref != '' \|\| github\.event_name == 'workflow_dispatch'\)/,
  );
  assert.equal(workflow.on.workflow_call.inputs.ref.required, true);
  assert.equal(build.steps[0].with.ref, '${{ inputs.ref || github.sha }}');
  assert.deepEqual(
    build.strategy.matrix.include.map(({ variant, arch }) => [variant, `linux/${arch}`]),
    Object.entries(VARIANTS).flatMap(([variant, { platforms }]) => platforms.map((platform) => [variant, platform])),
  );
  const smoke = build.steps.findIndex((step) => step.run?.startsWith('node scripts/docker-smoke.mjs '));
  const push = build.steps.findIndex((step) => step.id === 'push');
  assert.ok(smoke >= 0 && smoke < push);
  assert.equal(publish.needs, 'build');
  assert.equal(publish.if, "!cancelled() && needs.build.result == 'success' && inputs.publish == true");
});

// These two jobs follow an intentional skip further up the chain. Without an explicit status check GitHub adds
// success(). Read the actual conjunctions from YAML, rejecting any clause outside these two guards.
function runsAfterSkip(job, { cancelled = false, publish = false, results }) {
  const clauses = job.if?.split(' && ') ?? [];
  if (!clauses.includes('!cancelled()')) return false;
  const checks = new Map([
    ['!cancelled()', !cancelled],
    ['inputs.publish == true', publish],
    ...Object.entries(results).map(([name, result]) => [`needs.${name}.result == 'success'`, result === 'success']),
  ]);
  return clauses.every((clause) => {
    assert.ok(checks.has(clause), clause);
    return checks.get(clause);
  });
}

test('reusing the gated main archive still builds the image after successful npm publication or dry run', () => {
  const { image } = parse(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')).jobs;
  assert.deepEqual(image.needs, ['plan', 'publish']);
  const results = { plan: 'success', publish: 'success' };
  assert.equal(runsAfterSkip(image, { results }), true);
  assert.equal(runsAfterSkip(image, { results, cancelled: true }), false);
  for (const job of image.needs)
    for (const result of ['failure', 'cancelled', 'skipped'])
      assert.equal(runsAfterSkip(image, { results: { ...results, [job]: result } }), false, job + ' ' + result);
});

test('skipping Docker change classification permits publishing only successful builds on request', () => {
  const { publish } = workflow.jobs;
  const results = { build: 'success' };
  assert.equal(runsAfterSkip(publish, { results, publish: true }), true);
  assert.equal(runsAfterSkip(publish, { results, publish: false }), false);
  assert.equal(runsAfterSkip(publish, { results, publish: true, cancelled: true }), false);
  for (const build of ['failure', 'cancelled', 'skipped'])
    assert.equal(runsAfterSkip(publish, { results: { build }, publish: true }), false, build);
});
