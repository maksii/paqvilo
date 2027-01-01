// @test-kind tooling: check:pr qualification of GitHub's effective PR head, merge state and gate results.
import test from 'node:test';
import assert from 'node:assert/strict';
import { qualifyPullRequest } from '../scripts/pr-readiness.mjs';

const head = 'a'.repeat(40);
const passed = (workflowName, name) => ({
  __typename: 'CheckRun',
  workflowName,
  name,
  status: 'COMPLETED',
  conclusion: 'SUCCESS',
});
// The analysis of each language, then the two jobs that run the JavaScript queries.
const codeql = [
  ...['actions', 'csharp', 'javascript-typescript'].map((language) => passed('Security', `CodeQL (${language})`)),
  ...['listed', 'remaining'].map((queries) => passed('Security', `CodeQL JavaScript (${queries} queries)`)),
];
const gates = [passed('CI', 'CI gate'), passed('Security', 'Security gate')];
const ready = {
  headRefOid: head,
  isDraft: false,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  statusCheckRollup: [...gates, ...codeql],
};

test('every PR requires both workflow gates, each Security CodeQL language and both JavaScript query jobs', () => {
  const check = (statusCheckRollup) => qualifyPullRequest({ ...ready, statusCheckRollup }, head);
  assert.equal(check([...gates, passed('', 'CodeQL')]).ok, false, 'the aggregate cannot replace the three languages');
  assert.deepEqual(
    codeql.map((run) => run.name),
    [
      'CodeQL (actions)',
      'CodeQL (csharp)',
      'CodeQL (javascript-typescript)',
      'CodeQL JavaScript (listed queries)',
      'CodeQL JavaScript (remaining queries)',
    ],
  );
  for (const required of ready.statusCheckRollup) {
    const others = ready.statusCheckRollup.filter((run) => run !== required);
    for (const replacement of [
      [],
      [{ ...required, workflowName: 'Other' }],
      [{ ...required, name: `${required.name} (preview)` }],
      [{ __typename: 'StatusContext', context: required.name, state: 'SUCCESS' }],
      [{ ...required, conclusion: 'SKIPPED' }],
      [{ ...required, conclusion: 'NEUTRAL' }],
    ]) {
      const report = check([...others, ...replacement]);
      assert.equal(report.ok, false, JSON.stringify({ required, replacement }));
      assert.equal(report.reasons.length, 1);
      assert.ok(report.reasons[0].includes(required.name));
    }
  }
});

test('fork, Dependabot and documentation PRs can skip optional jobs with all required checks present', () => {
  const optional = [
    passed('Security', 'Dependency review'),
    passed('SonarQube', 'Sonar gate'),
    passed('CI', 'Browser tests'),
  ].map((run) => ({ ...run, conclusion: 'SKIPPED' }));
  const statusCheckRollup = [...ready.statusCheckRollup, ...optional];
  assert.equal(qualifyPullRequest({ ...ready, statusCheckRollup }, head).ok, true);
});

test('successful historical jobs cannot qualify a blocked PR', () => {
  const report = qualifyPullRequest({ ...ready, mergeStateStatus: 'BLOCKED' }, head);
  assert.equal(report.ok, false);
  assert.deepEqual(report.reasons, ['GitHub merge state is BLOCKED.']);
});

test('readiness requires the pushed head, effective merge state and completed gates', () => {
  assert.equal(qualifyPullRequest(ready, head).ok, true);
  assert.equal(
    qualifyPullRequest(
      { ...ready, statusCheckRollup: [...ready.statusCheckRollup, { __typename: 'StatusContext', state: 'SUCCESS' }] },
      head,
    ).ok,
    true,
    'a completed commit status has no check-run status field',
  );
  for (const state of [
    {
      ...ready,
      statusCheckRollup: [gates[0], { ...gates[1], conclusion: 'FAILURE' }, ...codeql],
    },
    { ...ready, headRefOid: 'b'.repeat(40) },
    { ...ready, mergeStateStatus: 'UNKNOWN' },
    { ...ready, mergeable: 'CONFLICTING' },
    { ...ready, isDraft: true },
    { ...ready, statusCheckRollup: [] },
    { ...ready, statusCheckRollup: [gates[0], ...codeql] },
    {
      ...ready,
      statusCheckRollup: [...ready.statusCheckRollup, { __typename: 'CheckRun', name: 'Tests', status: 'IN_PROGRESS' }],
    },
    { ...ready, statusCheckRollup: [...ready.statusCheckRollup, { __typename: 'StatusContext', state: 'PENDING' }] },
  ])
    assert.equal(qualifyPullRequest(state, head).ok, false, JSON.stringify(state));
  assert.equal(qualifyPullRequest(ready, null).ok, false);
});

test('a failed result for a required gate cannot be hidden by a successful result with the same name', () => {
  const conflict = {
    ...ready,
    statusCheckRollup: [...ready.statusCheckRollup, { ...gates[0], conclusion: 'FAILURE' }],
  };
  const result = qualifyPullRequest(conflict, head);
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((reason) => reason.includes('CI gate')));
});

test('an expected commit status is still pending', () => {
  const pending = {
    ...ready,
    statusCheckRollup: [...ready.statusCheckRollup, { __typename: 'StatusContext', state: 'EXPECTED' }],
  };
  assert.equal(qualifyPullRequest(pending, head).ok, false);
});

test('successful required gates cannot hide another failed or cancelled check on the same head', () => {
  for (const conclusion of ['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', null]) {
    const report = qualifyPullRequest(
      {
        ...ready,
        statusCheckRollup: [
          ...ready.statusCheckRollup,
          {
            __typename: 'CheckRun',
            name: 'Additional browser runner',
            status: 'COMPLETED',
            conclusion,
          },
        ],
      },
      head,
    );
    assert.equal(report.ok, false, String(conclusion));
    assert.ok(
      report.reasons.some((reason) => reason.includes('unsuccessful')),
      String(conclusion),
    );
  }
  for (const state of ['FAILURE', 'ERROR'])
    assert.equal(
      qualifyPullRequest(
        {
          ...ready,
          statusCheckRollup: [
            ...ready.statusCheckRollup,
            { __typename: 'StatusContext', context: 'External validation', state },
          ],
        },
        head,
      ).ok,
      false,
      state,
    );
  for (const conclusion of ['SUCCESS', 'NEUTRAL', 'SKIPPED'])
    assert.equal(
      qualifyPullRequest(
        {
          ...ready,
          statusCheckRollup: [
            ...ready.statusCheckRollup,
            { __typename: 'CheckRun', name: 'Inapplicable optional job', status: 'COMPLETED', conclusion },
          ],
        },
        head,
      ).ok,
      true,
      conclusion,
    );
});

const timedRun = (name, conclusion, startedAt, workflowName = 'CI') => ({
  __typename: 'CheckRun',
  name,
  status: 'COMPLETED',
  conclusion,
  startedAt,
  workflowName,
});

test('a successful CodeQL rerun supersedes an earlier failure but cannot hide a newer skip or a pending rerun', () => {
  const [actions, ...otherLanguages] = codeql;
  const earlier = { ...actions, startedAt: '2026-11-01T10:00:00Z' };
  const later = { ...actions, startedAt: '2026-11-01T10:10:00Z' };
  const check = (...runs) =>
    qualifyPullRequest({ ...ready, statusCheckRollup: [...gates, ...otherLanguages, ...runs] }, head);
  assert.equal(check(later, { ...earlier, conclusion: 'FAILURE' }).ok, true);
  assert.equal(check(earlier, { ...later, conclusion: 'SKIPPED' }).ok, false);
  assert.equal(check(earlier, { ...later, status: 'QUEUED', conclusion: null }).ok, false);
  assert.equal(check(later, { ...later, conclusion: 'NEUTRAL' }).ok, false);
});

test('a newer run of the same check on the same head supersedes its cancelled or failed earlier runs', () => {
  const superseded = {
    ...ready,
    statusCheckRollup: [
      timedRun('Unit tests', 'CANCELLED', '2026-11-01T10:00:00Z'),
      timedRun('CI gate', 'FAILURE', '2026-11-01T10:01:00Z'),
      timedRun('Unit tests', 'SUCCESS', '2026-11-01T10:01:00Z'),
      timedRun('CI gate', 'SUCCESS', '2026-11-01T10:20:00Z'),
      ...codeql,
      timedRun('Security gate', 'SUCCESS', '2026-11-01T10:05:00Z', 'Security'),
    ],
  };
  assert.equal(qualifyPullRequest(superseded, head).ok, true);
  const newerStatusContext = {
    ...ready,
    statusCheckRollup: [
      ...ready.statusCheckRollup,
      {
        __typename: 'StatusContext',
        context: 'External validation',
        state: 'FAILURE',
        createdAt: '2026-11-01T10:00:00Z',
      },
      {
        __typename: 'StatusContext',
        context: 'External validation',
        state: 'SUCCESS',
        createdAt: '2026-11-01T10:30:00Z',
      },
    ],
  };
  assert.equal(qualifyPullRequest(newerStatusContext, head).ok, true);
});

test('an older success cannot hide a newer failure of a required gate on the same head', () => {
  const reversed = {
    ...ready,
    statusCheckRollup: [
      timedRun('CI gate', 'SUCCESS', '2026-11-01T10:01:00Z'),
      timedRun('CI gate', 'FAILURE', '2026-11-01T10:20:00Z'),
      ...codeql,
      timedRun('Security gate', 'SUCCESS', '2026-11-01T10:05:00Z', 'Security'),
    ],
  };
  const result = qualifyPullRequest(reversed, head);
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((reason) => reason.includes('CI gate')));
});

test('a newer run still in progress keeps the check pending instead of trusting its older success', () => {
  const rerunning = {
    ...ready,
    statusCheckRollup: [
      timedRun('CI gate', 'SUCCESS', '2026-11-01T10:01:00Z'),
      {
        __typename: 'CheckRun',
        name: 'CI gate',
        status: 'IN_PROGRESS',
        conclusion: null,
        startedAt: '2026-11-01T10:30:00Z',
        workflowName: 'CI',
      },
      ...codeql,
      timedRun('Security gate', 'SUCCESS', '2026-11-01T10:05:00Z', 'Security'),
    ],
  };
  const result = qualifyPullRequest(rerunning, head);
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((reason) => reason.includes('CI gate')));
});

test('a same-named check from another workflow is not superseded and its failure still blocks', () => {
  const otherWorkflow = {
    ...ready,
    statusCheckRollup: [
      ...ready.statusCheckRollup,
      timedRun('Build', 'FAILURE', '2026-11-01T10:00:00Z', 'CI'),
      timedRun('Build', 'SUCCESS', '2026-11-01T10:05:00Z', 'Release'),
    ],
  };
  const result = qualifyPullRequest(otherWorkflow, head);
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((reason) => reason.includes('Build')));
});

test('a queued rerun with the placeholder start time cannot be hidden by an older success', () => {
  const queued = {
    ...ready,
    statusCheckRollup: [
      timedRun('CI gate', 'SUCCESS', '2026-11-01T10:01:00Z'),
      {
        __typename: 'CheckRun',
        name: 'CI gate',
        status: 'QUEUED',
        conclusion: null,
        startedAt: '0001-01-01T00:00:00Z',
        workflowName: 'CI',
      },
      ...codeql,
      timedRun('Security gate', 'SUCCESS', '2026-11-01T10:05:00Z', 'Security'),
    ],
  };
  const result = qualifyPullRequest(queued, head);
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((reason) => reason.includes('CI gate')));
});

test('an in-progress rerun keeps the check pending whatever its start time relative to an older success', () => {
  const rerunning = {
    ...ready,
    statusCheckRollup: [
      timedRun('CI gate', 'SUCCESS', '2026-11-01T10:20:00Z'),
      {
        __typename: 'CheckRun',
        name: 'CI gate',
        status: 'IN_PROGRESS',
        conclusion: null,
        startedAt: '2026-11-01T09:00:00Z',
        workflowName: 'CI',
      },
      ...codeql,
      timedRun('Security gate', 'SUCCESS', '2026-11-01T10:05:00Z', 'Security'),
    ],
  };
  const result = qualifyPullRequest(rerunning, head);
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((reason) => reason.includes('CI gate')));
});

test('a pending status context keeps its check blocked whatever its creation time relative to a success', () => {
  const pendingContext = {
    ...ready,
    statusCheckRollup: [
      ...ready.statusCheckRollup,
      {
        __typename: 'StatusContext',
        context: 'External validation',
        state: 'SUCCESS',
        createdAt: '2026-11-01T10:30:00Z',
      },
      {
        __typename: 'StatusContext',
        context: 'External validation',
        state: 'PENDING',
        createdAt: '2026-11-01T10:00:00Z',
      },
    ],
  };
  const result = qualifyPullRequest(pendingContext, head);
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((reason) => reason.includes('checks have not completed')));
});

const inRun = (runId, check) => ({ ...check, detailsUrl: `https://github.com/o/r/actions/runs/${runId}/job/7` });
const template = 'Unit tests (Node 24, ${{ matrix.suite }})';
const placeholder = inRun(1, timedRun(template, 'CANCELLED', '2026-11-01T10:00:00Z'));
const securityGate = inRun(9, timedRun('Security gate', 'SUCCESS', '2026-11-01T10:05:00Z', 'Security'));
const laterRun = [
  inRun(2, timedRun('Unit tests (Node 24, lense)', 'SUCCESS', '2026-11-01T10:01:00Z')),
  inRun(2, timedRun('CI gate', 'SUCCESS', '2026-11-01T10:05:00Z')),
];

test('a matrix job cancelled before its matrix was evaluated is replaced by a newer run of its workflow', () => {
  const report = qualifyPullRequest(
    { ...ready, statusCheckRollup: [placeholder, ...laterRun, securityGate, ...codeql] },
    head,
  );
  assert.deepEqual(report.reasons, []);
  assert.equal(report.ok, true);
});

test('a newer run of the same workflow still in progress keeps the replaced matrix job pending, not failed', () => {
  const running = laterRun.map((check) => ({ ...check, status: 'IN_PROGRESS', conclusion: null }));
  const report = qualifyPullRequest(
    { ...ready, statusCheckRollup: [placeholder, ...running, securityGate, ...codeql] },
    head,
  );
  assert.equal(report.ok, false);
  assert.ok(!report.reasons.some((reason) => reason.includes('unsuccessful')));
  assert.ok(report.reasons.some((reason) => reason.includes('checks have not completed')));
});

test('an unevaluated matrix job still blocks unless a newer run of the same workflow reports', () => {
  const sameRunGate = inRun(1, timedRun('CI gate', 'SUCCESS', '2026-11-01T10:00:30Z'));
  const cases = {
    'only another workflow has a newer run': [
      placeholder,
      sameRunGate,
      securityGate,
      inRun(5, timedRun('Lint', 'SUCCESS', '2026-11-01T10:06:00Z', 'Lint')),
    ],
    'the placeholder failed instead of being cancelled': [
      { ...placeholder, conclusion: 'FAILURE' },
      ...laterRun,
      securityGate,
    ],
    'the placeholder names no run': [{ ...placeholder, detailsUrl: undefined }, ...laterRun, securityGate],
    'the newer check names no run': [
      placeholder,
      sameRunGate,
      securityGate,
      timedRun('Unit tests (Node 24, lense)', 'SUCCESS', '2026-11-01T10:01:00Z'),
    ],
    'the newer check belongs to the same run': [
      placeholder,
      sameRunGate,
      securityGate,
      inRun(1, timedRun('Unit tests (Node 24, lense)', 'SUCCESS', '2026-11-01T10:01:00Z')),
    ],
  };
  for (const [label, statusCheckRollup] of Object.entries(cases)) {
    const report = qualifyPullRequest({ ...ready, statusCheckRollup: [...statusCheckRollup, ...codeql] }, head);
    assert.equal(report.ok, false, label);
    assert.ok(
      report.reasons.some((reason) => reason.includes('unsuccessful')),
      label,
    );
  }
});

test('a completed run with a timestamp before 2000 counts as newest and its failure still blocks', () => {
  const implausibleTime = {
    ...ready,
    statusCheckRollup: [
      ...ready.statusCheckRollup,
      timedRun('Build', 'SUCCESS', '2026-11-01T10:05:00Z', 'CI'),
      timedRun('Build', 'FAILURE', '1999-12-31T23:59:59Z', 'CI'),
    ],
  };
  const result = qualifyPullRequest(implausibleTime, head);
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((reason) => reason.includes('Build')));
});

test('a later run that skips a job cannot hide the failure of an earlier run that did the job', () => {
  const sonar = (name, conclusion, startedAt) => timedRun(name, conclusion, startedAt, 'SonarQube');
  const analysis = 'SonarQube analysis and quality gate';
  const check = (...runs) =>
    qualifyPullRequest({ ...ready, statusCheckRollup: [...ready.statusCheckRollup, ...runs] }, head);
  // The pull request run of the head fails its analysis; a push run of the same commit that analyses nothing comes
  // later, with the scan skipped and a gate that passed.
  const failedAnalysis = [
    sonar(analysis, 'FAILURE', '2026-11-01T10:40:00Z'),
    sonar('Sonar gate', 'FAILURE', '2026-11-01T10:41:00Z'),
  ];
  const skippingRun = [
    sonar(analysis, 'SKIPPED', '2026-11-01T11:00:00Z'),
    sonar('Sonar gate', 'SUCCESS', '2026-11-01T11:01:00Z'),
  ];
  const hidden = check(...failedAnalysis, ...skippingRun);
  assert.equal(hidden.ok, false);
  assert.deepEqual(hidden.reasons, [`1 checks are unsuccessful: ${analysis}.`]);
  for (const conclusion of ['TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED'])
    assert.equal(check(sonar(analysis, conclusion, '2026-11-01T10:40:00Z'), ...skippingRun).ok, false, conclusion);
  // The order of the entries does not matter, and an older failure than the newest verdict stays superseded.
  assert.equal(check(...skippingRun, ...failedAnalysis).ok, false);
  const rerun = [
    sonar(analysis, 'SUCCESS', '2026-11-01T10:50:00Z'),
    sonar('Sonar gate', 'SUCCESS', '2026-11-01T10:51:00Z'),
  ];
  assert.equal(check(...failedAnalysis, ...rerun, ...skippingRun).ok, true);
  assert.equal(check(...failedAnalysis, ...skippingRun, sonar(analysis, 'SUCCESS', '2026-11-01T11:30:00Z')).ok, true);
  // A skip after a success, after a cancelled job or alone hides nothing.
  assert.equal(check(...rerun, ...skippingRun).ok, true);
  assert.equal(check(sonar(analysis, 'CANCELLED', '2026-11-01T10:40:00Z'), ...skippingRun).ok, true);
  assert.equal(check(...skippingRun).ok, true);
  // A job that is still running in a later run is the newest, as before.
  const running = { ...sonar(analysis, null, '2026-11-01T11:30:00Z'), status: 'IN_PROGRESS' };
  assert.deepEqual(check(...failedAnalysis, ...skippingRun, running).reasons, ['1 checks have not completed.']);
});
