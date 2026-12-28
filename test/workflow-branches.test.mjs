// @test-kind tooling: required workflows retain their triggers and test-kind dependency ordering.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import YAML from 'yaml';
import { GUIDE_TESTS } from '../scripts/ci.mjs';

test('required workflows run for pull requests to main and the release branch', () => {
  for (const name of ['ci', 'security']) {
    const workflow = YAML.parse(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
    for (const branch of ['main', '0.9.9'])
      assert.ok(workflow.on.pull_request.branches.includes(branch), `${name} must run for PRs to ${branch}`);
  }
});

test('change scope checks test kinds with Node built-ins and installs no dependencies', () => {
  const workflow = YAML.parse(readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  const steps = workflow.jobs.changes.steps;
  const setup = steps.findIndex((step) => step.uses?.startsWith('actions/setup-node@'));
  const check = steps.findIndex((step) => step.run === 'node scripts/check-test-tags.mjs --event');
  assert.ok(setup >= 0 && setup < check, 'the checker runs after Node is set up');
  assert.equal(
    steps.some((step) => /\bnpm (?:ci|install)\b/.test(step.run ?? '')),
    false,
    'the checker imports only Node built-ins and the parity library, so the changes job installs nothing',
  );
});

test('PRs outside the Lense suite still check documented commands, configuration samples and release site changes', () => {
  const workflow = (name) =>
    YAML.parse(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
  const pages = workflow('pages');
  const ci = workflow('ci');
  const checks = ci.jobs.checks.steps;
  const siteTests = 'node --test test/site-build.test.mjs test/site-guide-script.test.mjs';
  const outsideLense = "github.event_name == 'pull_request' && needs.changes.outputs.lense != 'true'";
  assert.ok(ci.on.pull_request.branches.includes('1.0.0'));
  assert.equal(
    checks.find((step) => step.run === siteTests)?.if,
    outsideLense +
      " && needs.changes.outputs.site == 'true' && (github.base_ref != 'main' || github.event.action == 'edited')",
  );
  for (const file of ['cli-docs', 'config-schemas', 'settings-contracts'])
    assert.ok(GUIDE_TESTS.includes(`test/${file}.test.mjs`), file);
  assert.equal(
    checks.find((step) => step.run === `node --test ${GUIDE_TESTS.join(' ')}`)?.if,
    outsideLense + " && needs.changes.outputs.quality == 'true'",
  );
  assert.ok(pages.on.pull_request.branches.includes('main'));
  assert.ok(pages.jobs.build.steps.some((step) => step.run === siteTests));
  assert.equal(pages.jobs.deploy.if, "github.event_name != 'pull_request' && github.ref == 'refs/heads/main'");
});
