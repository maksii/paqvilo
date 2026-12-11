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
  assert.equal(publish.if, 'inputs.publish == true');
});
