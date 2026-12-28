# Contributing to Paqvilo

Reproducible bug reports, documentation fixes and reusable platform fixes are welcome. For portal development with
Paqvilo, use the [getting started guide](docs/getting-started.md); this guide covers work on the toolkit checkout. AI
agents also follow [AGENTS.md](AGENTS.md).

## Set up

| Tool          | Version                                                          | Pinned in                                                |
| ------------- | ---------------------------------------------------------------- | -------------------------------------------------------- |
| Node.js       | 26.15.1                                                          | `.node-version`, `package.json`                          |
| npm           | 12.2.3                                                           | `packageManager`                                         |
| .NET SDK      | 11.0.100, or a later 11.0.1xx patch (`rollForward: latestPatch`) | `global.json`                                            |
| Python        | 3.15 (Mirage TLS tests and the Python SDK gate)                  | `mirage/test-sdk/python-dataverse/requirements.lock.txt` |
| Also required | Git, OpenSSL (bundled with Git for Windows), Edge on Windows     |                                                          |

Check `node --version` and `npm --version` before cloning. The Node.js installer can bundle an older npm. If so,
run `npm install --global npm@12.2.3 --ignore-scripts --no-audit --no-fund` outside the checkout, then verify
`npm --version` again. The repository checks both versions before any npm script runs.

```sh
git clone https://github.com/maksii/paqvilo.git
cd paqvilo
npm run setup:repo
```

On Windows, use a short checkout path such as `D:\src\paqvilo` if Git reports `Filename too long` for the
example portal. A failed checkout can leave tracked files missing.

`setup:repo` runs `npm run ci:prepare -- --quality` to install the toolkit, Mirage, the three npm SDK clients and the
examples. The project example links to this checkout without a lockfile. Use `npm run ci:sdk:prepare` for the
Python and .NET fixtures. Setup also primes the offline package-smoke cache (`npm run cache:package`) and
configures or verifies the tracked Git hooks (`npm run hooks:install`). `npm run setup` runs only
the dependency bootstrap that the published package also uses. In PowerShell, call `npm.cmd` when passing script
arguments after `--`.

Mirage unit lanes fail when Python or OpenSSL is missing. On Linux, CI installs matching Chromium with
`node node_modules/playwright-core/cli.js install --with-deps chromium`.
The macOS WebKit and Firefox rendering lanes run the Chromium loopback cases for Lense's panel, X-ray and setup UI:
install the browsers with `node node_modules/playwright-core/cli.js install webkit firefox`, then run
`npm run test:lense:webkit` or `npm run test:lense:firefox`. `npm run probe:lense:bidi` and
`npm run probe:lense:firefox-transport` probe the installed Firefox and Safari over WebDriver BiDi; Safari needs
**Allow remote automation and external agents** in its Developer settings, and `LENSE_FIREFOX_BINARY` selects another
Firefox binary.

## Commits and pull requests

- Use [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/): `<type>[(scope)][!]: <description>`, for
  example `fix(lense): preserve language identity` or `feat(mirage)!: change session contract`. Separate a body or
  footer from the subject with a blank line; mark breaking changes with `!` or a `BREAKING CHANGE:` footer.
- PRs are squash-merged with the PR title as the commit subject, so the title follows the same convention
  (`PR_TITLE="<title>" npm run check:contribution`).
- Never bypass hooks with `--no-verify`; a push that skipped them reaches CI unvalidated.
- Every test you add or change declares its kind: see [test kinds](docs/test-kinds.md).
- A runtime change needs relevant regressions and a passing `npm run validate`. Tests use invented schemas and
  identities; browser tests use synthetic loopback fixtures, never a live portal.
- For documentation-only changes, the hooks below suffice. Check that examples still match the CLI.
  `npm run release:check` checks section links from guides and GitHub Pages against Markdown headings in your
  checkout offline.
- For a bug report, include the toolkit version, export format, command, expected behaviour and redacted diagnostics. A
  minimal invented fixture is more useful than a private portal export. Report a vulnerability privately as
  the [security policy](https://github.com/maksii/paqvilo/blob/main/SECURITY.md)
  describes, not in a public issue.

## Checks

| Command                                     | Runs                                                                                                |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `npm run format`                            | Prettier, writing each changed file atomically (temporary files under `.paqvilo/format/`)           |
| `npm run quality`                           | `format:check`, `lint` (ESLint, no warnings), `check:workflows`, `review:code`                      |
| `npm run check`                             | `node --check` on every first-party module, then `check:boundary` (`scripts/project-boundary.mjs`)  |
| `npm run check:workflows`                   | actionlint 1.7.12 and ShellCheck 0.12.0 over the workflows and Git hooks                            |
| `npm run review:code`                       | Generated watcher drift, then dead-code and duplication review ([code review](docs/code-review.md)) |
| `npm run check:sonar-rules -- --base <rev>` | Local approximation of the SonarQube rule profile on changed files                                  |
| `npm run check:test-tags -- <files>`        | Test-kind tags ([test kinds](docs/test-kinds.md))                                                   |
| `npm run release:check`                     | Lockfile sync, package allowlist, documentation links and editor tasks                              |
| `npm run audit:dependencies`                | `npm audit` for each project in `scripts/audit-dependencies.mjs`                                    |
| `npm test`, `npm run test:browser`          | Lense unit and browser suites; Mirage has its own under `mirage/`                                   |
| `npm run ci:verify`                         | Lanes selected from the diff against `origin/main` (`--base <ref>` to change it)                    |
| `npm run validate`                          | `ci:verify --full` runs all local lanes fresh for this platform                                     |
| `npm run check:pr -- --pr <n>`              | GitHub's effective merge state of a pushed PR                                                       |

`check:workflows` downloads its pinned tools for Windows x64, Linux x64/arm64 and macOS x64/arm64 from the GitHub
releases API (other platforms stop with a message); `node scripts/check-workflows.mjs --provision` only downloads and
verifies them. When `GITHUB_TOKEN` or `GH_TOKEN` is set, it is sent to `api.github.com` only, and a request refused with
401 is repeated once without it.

## Git hooks

**Linked worktrees.** Git normally shares repository configuration across worktrees. The relative path `.githooks`
uses each checkout's wrappers. If setup finds an absolute path to this or the primary checkout's `.githooks`, it
compares the three wrappers with this checkout's copies and checks the applicable POSIX execute bits where available.
It leaves the setting alone. Filesystem ACLs and mount restrictions can still prevent Git from executing the hooks.
For a mismatch, run `git config --show-origin --get-all core.hooksPath` and compare the wrappers. If you manage the
shared setting and want per-checkout wrappers, coordinate with other worktrees before running
`git config --local core.hooksPath .githooks`. Keep any custom hooks and integrate the tracked checks with them.

| Hook         | Runs                                                                                                                                                                               |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pre-commit` | In a snapshot of the index: `check-test-tags --staged`, then `quality`, `release:check` and `site:build` as the staged paths require. Unstaged edits cannot make staged code pass. |
| `commit-msg` | `scripts/conventional-commit.mjs`                                                                                                                                                  |
| `pre-push`   | Scoped `ci:verify` for branch pushes and `release:check` for a matching release tag. Requires a clean index and worktree at the pushed commit.                                     |

## Local validation

**Single-branch clones.** The hook normally compares against `origin/main`. Even full local runs need a common
ancestor for test kinds and Sonar rules. If the remote has `main`, fetch the tracking ref explicitly. A plain
`git fetch origin main` may update only `FETCH_HEAD` in these clones.

```sh
git fetch origin refs/heads/main:refs/remotes/origin/main
git merge-base origin/main HEAD
```

If a shallow clone still has no common ancestor, deepen the history of both branches before retrying.

**Feature PRs into a release branch.** Set GitHub CLI's PR base once per topic branch. For example, on a branch
created from `1.0.0`, run these commands before the first push. Replace `my-topic` with your current branch name.

```sh
git fetch origin refs/heads/1.0.0:refs/remotes/origin/1.0.0
git config --local branch.my-topic.gh-merge-base 1.0.0
```

This also sets the default base for `gh pr create`. Update the setting if you retarget the PR. A single push of the
current topic to the same branch name compares the entire PR with the merge base of `origin/1.0.0`. The hook prints
the selected commit. The target must match the package version and have a unique merge base different from HEAD.
Otherwise the usual `origin/main` comparison applies. Pushing the release line itself still checks it against main.
For explicit local verification use `npm run ci:verify -- --base origin/1.0.0`. A push already runs its own scoped
checks, so a separate verification command is optional for tooling changes.

On a fork, the hook compares against local `origin` tracking refs. Confirm that they represent the target before
configuring a release base. If the target is on a separate `upstream` remote, fetch that branch and use
`npm run ci:verify -- --base upstream/1.0.0` for the explicit comparison. The hook does not fetch or update your fork.
If your fork lacks the comparison branches, you can clone the upstream repository as `origin` and push the topic
to your fork as a separate remote. Manual verification leaves the hook's base selection unchanged.

`ci:verify` selects suites with the same classifier as GitHub (`.github/scripts/change-scope.mjs`). Shared configuration,
runtime dependencies, build and unknown paths select every suite. Isolated Lense overlay changes select Lense and
standalone Dataverse SDK fixture changes select Mirage and the SDK gates. When Git shows that only the root package
version changed consistently across the manifest and both lockfiles, the package boundary check verifies the result.
For changes confined to Git hooks, CI or release policy and their contract tests, the push hook runs the policy tests
and static checks locally. Hosted CI exercises the affected application lanes.
`--full` prepares the fixtures for your platform, runs all local suites, checks dependencies and registry signatures,
smoke-tests the package and builds the site. Hosted CI runs `ci.mjs verify --suite <suite> --unit|--browser`
per job. The macOS rendering jobs run separately. See `node scripts/ci.mjs --help` for the local options.

**Parallelism.** Local validation prepares once, then runs its independent steps (each lane, each quality script,
`check`, `release:check`, package smoke, site build) concurrently, each to its end, so one pass reports every failure.
By default one step runs per four CPUs and per 4 GiB of memory. Set `git config paqvilo.ci.jobs <n>` or
`PAQ_CI_JOBS=<n>`; `1` streams serial output. Parallel steps log to `.paqvilo/ci/runs/<run>/logs/<step>.log`, and a
failed step's log tail is printed. Hosted CI runs one step at a time.

The commit hook selects scripts from staged paths and release metadata. Each push checks suite dependencies
against the current checkout. Only tests comparing several changes against a fixed checkout share a dependency
index. The commit hook runs up to two independent quality checks together. One job, custom quality commands or
additional npm lifecycle hooks keep the serial chain.

Local Lense and Mirage browser lanes run two test files at once. With at least four CPUs and 8 GiB of free
memory per lane they can run two fixture processes per file. An inherited `PAQ_TEST_PROCESS_SLOTS` limit still
caps them. Hosted Mirage browser shards use the same calculation for their two concurrent files, including the
Sonar coverage jobs. An explicit fixture budget takes precedence in a standalone shard.

**Receipts.** A successful run writes a receipt for the source tree, toolchain and platform. A later scoped pre-push of
the same clean tree can reuse it. A scoped receipt also matches the comparison commit, suites, repeat count and
tests selected for repeats. An explicit scoped run with local CodeQL covers the equivalent push. A push alone
cannot qualify an explicit CodeQL run. Reusing a full pass for a different range reruns test kinds and applicable
Sonar rules. A scoped run after a full pass also runs outstanding changed-test repeats. A Lense unit pass can cover
the policy tests when the unit command includes every policy file. Single lanes and hosted runs never write local
receipts. Dependency changes refresh audits and signatures before reuse. `--full` always runs fresh, and
starting any validation revokes the previous receipt, so a failed rerun never leaves a qualifying pass. A `--full` run
can qualify a fully staged tree before you split it into commits: worktree files must match the index and no non-ignored
file may be untracked; the final clean `HEAD` tree must then match the receipt. A local pass qualifies that tree on that
platform only; confirm hosted checks on the final pushed commit separately.

**Workspace lease.** Validation and dependency preparation hold an exclusive lease (`.paqvilo/ci/workspace.lock`); a
second independent run in the same checkout fails before changing dependencies. A lease left by a killed run is taken
over once neither its owner nor any of its worker processes runs; while a worker still runs it is refused, so stop those
processes before deleting the lock by hand. A new run also ends lane process trees that an earlier run of the checkout
left running and names each one. CI state must be physical directories inside the checkout. Do not edit tracked files
while a push validates: a changed tree fails the run.

When a checkout is busy, use `git worktree list` to locate it and check the reported PID. Wait for the owner and
workers to exit, then retry. A separate linked checkout with its own dependencies can validate independently.
If the record is incomplete, inspect the processes first and retain the lock until you can rule out live workers.
For missing local CodeQL tools, verify `gh auth status` and access to the repository's code-scanning alerts.
The normal scoped push uses hosted Security and does not need a local CodeQL installation.

**What local validation adds to the hosted lanes:**

- **CodeQL.** Scoped pre-push runs leave the scan to the hosted Security workflow. Explicit local source validation
  and `--full` run the same `security-extended` analysis for every language through `scripts/codeql.mjs`, using the
  bundle pinned by the workflow's `codeql-action`, downloaded once (digest-verified) into the main checkout's
  `.paqvilo/tools/`. It needs the GitHub CLI signed in. Results are matched by fingerprint against alerts dismissed on
  `main` and open PRs; any other result fails, as `Security gate` would. Runs are kept under
  `.paqvilo/ci/codeql-runs/<run>/`. It runs alone before the other steps. For a machine with enough available RAM,
  set `PAQ_CODEQL_THREADS` and `PAQ_CODEQL_RAM_MIB` to tune the local scan. Threads default to `0` for all available
  cores. A negative value leaves that many cores unused. RAM defaults to the CodeQL CLI's automatic limit.
  The run report records both values. These settings preserve the language and query suites.
  Concurrent worktrees share the machine. The exclusive CodeQL step only pauses lanes in its own checkout.
  Before starting another full run, check the active runs' `report.json` files and available memory. Divide
  available CPUs across simultaneous scans with `PAQ_CODEQL_THREADS` in each shell. For example, on a 20-CPU
  machine with three scans, six threads each leave two CPUs for other work. `PAQ_CI_JOBS` controls the other
  validation steps and does not limit CodeQL. `PAQ_CODEQL_RAM_MIB` applies to analysis, not database creation
  or the entire process tree. If scans compete for memory, stagger them before adding another scan.
  For a single scan on a 20-CPU workstation with ample free memory, try `PAQ_CODEQL_THREADS=12` and
  `PAQ_CODEQL_RAM_MIB=32768` in that shell. Compare the per-language times in `report.json` and the eviction
  rounds at the end of `db-javascript-typescript/log/execute-queries-*.log` on similar changes. Leave room for
  the OS and other checkouts. A larger analysis budget can slow a machine under memory pressure.
- **SonarQube rules.** `scripts/sonar-rules.mjs` runs the eslint-plugin-sonarjs recommended rules on changed source and
  test files (untracked included), each rule only on the scope (`Main` or `Tests`) its SonarJS metadata declares, plus
  the unicorn, typed and parameter-count rules that matched server findings on sources. It fails only on findings the
  change adds (a moved line is not new). Data-flow rules stay server-only; the hosted gate is authoritative. The rule
  that requires an assertion in every test follows a helper only when it is a function declaration in the same file.
  Justify a deliberate finding with `// NOSONAR: <reason>` on its line.
- **Test kinds.** `check-test-tags.mjs` compares committed `HEAD` with the selected merge base. By default this is
  the merge base with `origin/main`. An explicit `--base` or the release PR hook can change the comparison.
- **Browser channels.** On Windows every browser lane runs in Chromium and Edge, as the hosted Windows matrix does.
- **Runner environment.** Windows lanes see `TEMP` through an 8.3 short alias, as hosted runners do
  (`C:\Users\RUNNER~1\…`); compare physical paths. The package smoke starts from an empty npm cache, so every offline
  install must be primed by `cache:package`. Tests may not assume ignored folders such as `.paqvilo/` exist. Unit lanes
  run under `NODE_V8_COVERAGE`, as the hosted SonarQube lanes do, writing to a directory under `.paqvilo/ci/runs/<run>/`
  that is removed when the command ends (allow about 2 GB of free disk).
- **Changed tests.** Scoped validation reruns changed Lense and Mirage test files from unpushed commits twice more after
  their unit and Chromium browser lanes pass (not example tests or Edge lanes, and not with `--full`). Set
  `git config paqvilo.ci.repeat <n>` or `PAQ_CI_REPEAT=<n>`; `0` turns it off.

**Downloaded fixtures.** `ci:prepare` for Mirage unit tests downloads public MIT-licensed ecosystem exports from GitHub
archives at pinned commits, verifies each SHA-256 and extracts only the needed subtrees into ignored
`.paqvilo/ci/ecosystem/`; `ci:verify` sets `PAQ_TEST_ECOSYSTEM_FIXTURES` for `mirage/test/short-key-fixtures.test.mjs`.
A direct `npm --prefix mirage test` without it skips those checks. CI preparation may read registry metadata for the
example project's exact dependency pins (it has no lockfile); the example install and package smoke stay offline.
`npm run ci:sdk:prepare` prepares the SDK client fixtures and `npm run ci:sdk` runs them; on Windows and Linux the
ServiceClient gate needs loopback port 80 free.

### Dependency audit

`npm run audit:dependencies` runs one fresh `npm audit --json` per entry in `auditedProjects` in
`scripts/audit-dependencies.mjs`, one at a time. Before the root audit, `package-lock.json` must equal
`paqvilo-lock.json` byte for byte. `scripts/audit-process.mjs` supervises the pinned npm over a private IPC channel:
start-up, each synchronous metadata load, each pending I/O operation, idle gaps and exit are limited to 60 seconds each,
and each project's audit to `(1 + A + E) × 60` seconds, where `A` is the advisory count and `E` the number of reachable
installed dependency edges, fixed when the audit starts; npm output cannot extend a limit. A failed or stalled audit is
terminated and fails; audits are never retried, served from a cache or fixed automatically.

**Time-limited risk acceptance.** An advisory without an official fix can be accepted for a limited time in
`scripts/dependency-risk-acceptance.json`. With `{}` every finding fails the audit. The only other valid content is
one complete entry. It names the advisory, the owner's approval, expiry and affected projects. It pins their manifests,
lockfiles, the affected development dependency graph and the normalized audit report (only the `fixAvailable` package
name and version are normalized, because npm chooses them nondeterministically). While it applies, each covered project prints `<advisory>: TEMPORARY
RISK ACCEPTANCE (not fixed)` with the approval date and expiry, and each accepted finding keeps its severity, marked
`temporarily risk accepted (not fixed)`. A project outside the scope, any changed pin, an extra advisory or node, or a
production dependency edge makes the acceptance not applicable, and the audit prints why and fails. At expiry (checked
against the current clock, which cannot be overridden) the same findings fail the audit. A report with no findings from
the unchanged pinned inputs also fails, so the entry is re-evaluated rather than left behind. Only the repository owner
approves an acceptance; never regenerate the pins to make a changed report pass, and replace the entry with `{}` when
an official fix is available, the advisory is withdrawn or a pinned input changes.

## Project boundary

- Reusable source-overlay behaviour belongs in `lense/`; rendering, platform semantics and simulation in `mirage/`.
  `test/` and `test-browser/` cover Lense and integration; `mirage/test/` and `mirage/test-browser/` cover Mirage.
- Customer data, portal extracts, environment catalogues, personas, generators, acceptance runners and business evidence
  belong in a separate project; see [project extensions](docs/project-extensions.md).
- `schemas/*.schema.json` are generated. After a change to a setting (`mirage/lib/config-keys.mjs` or its parser), describe
  its value in `scripts/config-schema-shapes.mjs`, add a sample to `test/helpers/setting-samples.mjs` and run
  `node scripts/config-schemas.mjs`; `test/config-schemas.test.mjs` compares the schemas with the parsers.
- The release allowlist (`scripts/release-check.mjs`) and `scripts/project-boundary.mjs` protect the package and the
  tracked tree. Add reusable tools to `package.json` and the allowlist together. Never add automatic project-pack
  discovery or a business-name condition to core. Platform behaviour an export cannot reveal is a per-site `observed`
  setting with evidence.
- A behaviour recorded on all recorded sites becomes the default of Mirage at once, without a setting. Add an `observed`
  setting only when two recorded sites differ, and write in the guide what makes them differ, or that it is not known. If
  the export shows the reason, read it from there instead. When no recorded site shows a value any more, remove its
  behaviour, move the setting to `WITHOUT_EFFECT` (`mirage/lib/observed-settings.mjs`), so that an existing configuration
  starts and is told to delete the line, and name it in the release notes. A changed default goes into `DEFAULTS` there.
- Do not commit personal configuration, session discovery, tokens, browser cookies or live captures.
- Original Paqvilo code is AGPL-3.0-only; third-party assets keep their own terms and notices.

## Continuous integration

| Workflow                                                                                 | Runs on                                                                | Required gate   |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | --------------- |
| [CI](https://github.com/maksii/paqvilo/blob/main/.github/workflows/ci.yml)               | Pushes to `main`, PRs to `main`, `0.9.9`, `1.0.0` and `1.0.1`, release | `CI gate`       |
| [Security](https://github.com/maksii/paqvilo/blob/main/.github/workflows/security.yml)   | Same pushes and PRs; weekly                                            | `Security gate` |
| [SonarQube](https://github.com/maksii/paqvilo/blob/main/.github/workflows/sonarqube.yml) | Pushes and eligible PRs to `main`, `0.9.9`, `1.0.0` and `1.0.1`        | none            |
| [Pages](https://github.com/maksii/paqvilo/blob/main/.github/workflows/pages.yml)         | Site changes on pushes and PRs to `main`, manual dispatch              | none            |
| [Release](https://github.com/maksii/paqvilo/blob/main/.github/workflows/release.yml)     | `v*` tags except previews; manual dispatch                             | none            |
| [Docker image](https://github.com/maksii/paqvilo/blob/main/.github/workflows/docker.yml) | Image changes on `main` pushes and eligible PRs, release, dispatch     | none            |

- PR runs select Lense, Mirage and example suites from the complete merge-base-to-head diff and literal import consumers.
  Pushes to `main` use the pushed range. Manual runs and preview releases run all suites and package smoke. Stable
  and prerelease tags require successful hosted gates on the exact tagged `main` commit.
- Lanes: Ubuntu 26.04 and Windows 2025 unit lanes, browser lanes on Linux Chromium, Windows Chromium and Windows Edge
  (`PAQ_CI_BROWSER`), Lense rendering lanes on macOS WebKit and Firefox when Lense changes, the SDK client gates on both
  platforms when Mirage or shared code changes, and the package smoke.
  Long suites are split into `--shard <index>/<total>` jobs; the gate requires every shard. Mirage and example lanes
  install the .NET SDK from `global.json`.
- Documentation changes keep quality and applicable release checks. A guide that a test reads can also select its
  runtime suite. For PRs that omit the Lense suite, the static job checks the CLI commands and configuration samples
  of all guides, as a scoped local run does when a guide changed, and runs the site and guide tests for release-branch
  site changes. On PRs to `main`, Pages covers those site tests.
  Editing a PR's title, base or description reruns CI. The required `CI gate` name stays the same
  and accepts only successes or intended skips. Never use CI skip tokens to bypass required gates.
- Security runs CodeQL (`security-extended`) for `actions`, `csharp` and `javascript-typescript` on every PR, including
  documentation-only ones, and dependency review (moderate or higher fails) when dependencies change.
- Fork PRs still need `CI gate` and `Security gate`. A maintainer may need to approve the workflow run.
  Repository secrets are unavailable to forks, so the SonarQube workflow skips its jobs. To check the upstream PR
  from a fork, run `npm run check:pr -- --repo maksii/paqvilo --pr <number>` at the pushed commit.
- On eligible PRs, SonarQube collects every coverage shard for changes that affect analysis. `Sonar gate` also reports success for
  a verified version-only or documentation change with no analysis inputs affected. On analysis failures the last
  step prints the failed conditions, new-code issues and hotspots.
- Before reporting a PR green, run `npm run check:pr -- --pr <number>` with the GitHub CLI signed in. It requires the PR
  head to equal your checked-out `HEAD`, both gates and all three Security CodeQL jobs to pass, no pending or failed
  checks, and merge state `CLEAN`. A matrix job cancelled by an edit right after a push counts as replaced once a
  newer run of that workflow reports on the head.

### Docker image

The workflow builds `browser` and `slim` on amd64 and arm64, and `msedge` on amd64 only. Each build runs
`node scripts/docker-smoke.mjs --image <reference> --variant <variant>` ([Docker](docs/docker.md)).
Pull requests, pushes to `main` and release dry runs build and test the images without publishing them.
After npm publication, Release publishes `ghcr.io/maksii/paqvilo`
with an SBOM, provenance and a GitHub attestation. Stable releases get the version, minor line and `latest`
(for example `1.0.0`, `1.0` and `latest`). Prereleases and previews get the version and their npm dist-tag.
For an image of any branch, run the workflow on that branch (`gh workflow run docker.yml --ref <branch>`): it pushes
`branch-<name>` and `sha-<12>` tags. Tags are planned by `scripts/docker-image.mjs`.

Repository settings, CodeQL triage and publishing: [repository maintenance](docs/repository-admin.md). Pre-merge
packages: [branch packages](docs/branch-packages.md). Toolchain pins: [toolchain versions](docs/dependency-upgrades.md).
