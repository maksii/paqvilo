# Working with Paqvilo

Follow the user's scope.

## Agent rules

1. **Understand first.** Inspect the relevant code, architecture, dependencies and repository conventions before
   editing.
2. **Verify assumptions.** Check source code, tests or official documentation. State any uncertainty that affects the
   implementation or the claims you can make about it.
3. **Plan proportionally.** For complex work, define acceptance criteria and outline a short plan. Handle trivial
   changes directly.
4. **Keep it simple.** Reuse existing solutions and choose the smallest complete implementation. Avoid speculative
   features, abstractions and dependencies.
5. **Make surgical changes.** Edit only what the task requires. Preserve existing behaviour, public interfaces and
   backward compatibility unless the user authorizes a change.
6. **Debug systematically.** Reproduce the failure, identify the root cause and add a regression test that exercises the
   failure mode. Fix the cause and avoid workarounds that hide symptoms.
7. **Prove correctness.** Run the relevant tests, lint and builds. Never weaken assertions, skip failing tests or claim
   success without verification.
8. **Delegate intelligently.** Parallelize independent work with clear ownership and expected outputs. Integrate the
   results, require independent review of complex changes and verify the combined result.
9. **Protect boundaries.** Validate untrusted inputs, keep secrets out of logs and commits, and obtain the user's
   approval before destructive or irreversible actions.
10. **Communicate efficiently.** Report what changed, what you verified and any remaining risks or blockers. Keep it
    concise and retain the technical details needed to verify or reproduce the result.

## Runtime boundaries

- `paqvilo lense` overlays local sources in a dedicated browser on a live portal; browser actions can affect live data.
  It does not deploy, upload, run PAC or execute Liquid/Dataverse locally.
- `paqvilo mirage` serves exported sources and simulated data on loopback, with `/_sim/` for administration.
- `paqvilo prism` runs original XrmToolBox tools through a Refract daemon it owns; a tool acts on the selected
  connection, which can be a live environment.
- No workflow grants permission to change live data, synchronize sources or deploy.

## Project boundary

- Keep reusable code in `lense/`, `mirage/` and `prism/`. Keep portal exports, organization-specific catalogue URLs and
  observations, business data, personas, generators and acceptance tests in a separate project.
- Register trusted external pack modules explicitly through `mirage.dataPacks` or project `dataPacks`.
- Tests in this repository use invented schemas and loopback fixtures only; project tests run in the project's own
  package. Follow [project extension guidance](docs/project-extensions.md).
- Do not hardcode business names, table prefixes or routes in core. Derive behaviour from source, Solution metadata,
  settings and data. Behaviour not derivable from an export is a per-site `observed` setting with evidence.
- Keep local state, browser discoveries and business evidence under ignored `.paqvilo/`; legacy local state must remain
  ignored.
- Discovery files contain bearer tokens: never print, copy, share or commit them.
- Reference reads are read-only, through the intended signed-in browser; redact query values and never store tokens.

## Inspect and validate

Run from the toolkit checkout with the Node.js version in `.node-version` and the npm version in `package.json` under
`packageManager`. The dependency check accepts the wider Node.js range supported by the published package.
Use Node commands for JSON (npm adds a preamble):

```sh
node scripts/ensure-dependencies.mjs --check --json --browser msedge
node bin/paqvilo.mjs lense list --config <catalogue> --json
node bin/paqvilo.mjs lense doctor --config <catalogue> --all --json
node bin/paqvilo.mjs lense resources --config <catalogue> --site <site> --env <env> --page <path> --json
node bin/paqvilo.mjs lense audit --config <catalogue> --all --strict --json
node bin/paqvilo.mjs mirage init --config <catalogue> --site <site>
node bin/paqvilo.mjs mirage dev --config <catalogue> --site <site>
```

- In Git Bash, set `MSYS_NO_PATHCONV=1` so a URL path such as `--page /` is not rewritten into a Windows path.
- Source bootstrap reads local directories; reference reads and cached assets are explicit separate operations.
- Every local runtime has its own session cookie; portal requests are anonymous until signed in through the local
  sign-in page, Tweaks, `/_sim/`, `simulator.signIn()` or [testing/session.mjs](mirage/testing/session.mjs).
- Select sources with `--repo` or `PAQVILO_REPO`. Configuration/evidence stay outside the portal checkout.
- Configured coverage is not proof of navigation. `--path` selects only the first tab; HEAD baselines are captured per
  activated target. Never infer a deployed commit. `agent status` `served` lists the files an opened page shows in
  another version than the baseline (the checkout is ahead of the portal or behind it) and the refs whose versions
  explain those pages: evidence about the pages opened, to pass to `--baseline`, not a deployment.
- Sign-in redirects are intermediate states. When authorized, use headed Edge and the intended connected work account;
  Windows SSO may finish automatically. Inspect the result and let the user handle credential/MFA challenges. Do not
  copy credentials between identities. REAL DATA targets still require authorization.
- The bounded Lense agent API supports sessions, status, pages, events, state, snapshots, screenshots and controlled
  navigation. Each API is origin-confined; stopping one owned target stops its shared owned browser. Attached browsers
  remain user-owned. Advance event cursors with `nextSequence` and inspect truncation.
- For authorized live debugging choose a free `--debug-port`, confirm it in status and connect with Playwright CDP.

## Edits and evidence

- Use discovered paths and fields with [lense/source-edit.mjs](lense/source-edit.mjs), preserving sibling JSON/XML/YAML
  fields and record/language identity. Offline resource IDs differ from browser page IDs.
- A save alone is not validation. `audit --all --strict` independently checks source coverage; accounted and mapped
  percentages do not prove browser application. Inspect applied resources, unmatched patches, needsDeploy, errors,
  requests and screenshots after refresh.
- `verify --signed-in` reuses the dev identity: close dev first, use `--headed` when sign-in may be needed and bound the
  wait with `--sign-in-timeout`. It edits a temporary copy. Inspect passes, coverage, skips, diagnostics, inlineBaseline
  and cleanup. Do not claim unobserved behaviour or a sign-in page as successful coverage.
- Runtime changes need relevant regressions. Run `npm run validate`. Do not run a private project's acceptance runners
  against live references unless authorized. Finish by stopping only sessions started for the task and checking the
  toolkit and affected project repositories.

## CI and pull requests

Commands, hooks and lanes are described in [CONTRIBUTING](CONTRIBUTING.md).

- For CI fixes, reproduce the failing operation and add a regression that exercises its failure mode.
- Report local results separately from hosted checks. A PR is green only when `npm run check:pr -- --pr <number>` passes
  on the final pushed head; `gh pr checks --required` and job results alone are not proof. Preserve every applicable
  lane and functional assertion, and keep the required `CI gate` name stable across PR events.
- Browser document load does not establish local interception readiness. Wait for observed local application before
  exercising post-startup edits, and cover edits during startup separately.
- Use controlled protocol or event gates to reproduce ordering failures instead of increasing sleeps or retrying until a
  test passes. The browser test bootstrap (`test/browser-bootstrap.mjs`) removes Playwright's default action,
  navigation, launch and connectOverCDP timeouts in every browser test process (the browser lanes and the processes they
  start); pass a timeout only on the step a test asserts.
- Every PR, documentation-only ones included, must report all three CodeQL configurations that `main` has; do not narrow
  the analysed languages ([repository maintenance](docs/repository-admin.md#security-alerts)).

## Test kinds

Every test you add or modify declares its kind with `// @test-kind <kind>: <reason>` (file-level in the first 40 lines,
or directly above a test to override it): `parity`, `observation`, `compatibility`, `unproven`, `contract`, `security`
or `tooling`. Definitions, syntax and evidence rules are in [docs/test-kinds.md](docs/test-kinds.md); pre-commit, local
validation and CI run `scripts/check-test-tags.mjs` on changed test files.

- `parity` assertions are replay cases: `scripts/parity-cases.mjs build` writes each case from two or more recorded
  oracle captures, and `mirage/test/parity-replay.test.mjs` replays them. A failing replay case means the code is wrong:
  fix the code.
- Never edit a case file by hand. A recorded case changes only through `build` with new captures and a revision
  (`--revise-change`, `--revise-evidence`) that appends a `history` entry. Never add a known gap for an already recorded
  case to make it pass: fix the code. Never retag or remove an existing parity test or case, except with an explicit
  user request naming the exact change, recorded as a retirement entry in `scripts/parity-retirements.json`.
- Hand-written tests cannot be newly tagged `parity`. Evidence linked by hand, or a single capture, is `observation`; a
  local model without proof is `unproven` and is never presented as parity.
- Agents may and should correct a `security` test without asking for approval when a live recording conclusively
  disproves its expected behaviour. Verify the same request, configuration, permissions and starting state. Confirm
  the exact response and independently check any claimed data change. Cite the redacted evidence, replace the false
  expectation with the precise observed result and retain every other protection. Run the relevant regressions.
- Obtain explicit human approval before changing the expected security behaviour only when the live evidence is
  missing, ambiguous or does not cover the proposed change. Documentation, a local result or a guess cannot establish
  live behaviour. A live response alone cannot establish what a separate local safeguard should permit. For tests
  also tagged `parity`, follow the recorded-case rules above.
- Do not tag a whole file `parity` because one test is; split or tag per test.
